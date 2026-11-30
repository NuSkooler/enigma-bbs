'use strict';

//
//  #1224: the per-address budget and the hash gate (core/login_limiter.js)
//  as User.authenticateFactor1() uses them. On an in-memory user database,
//  with user.js loaded afresh (it captures the database and Config), as in
//  user_lockout.test.js.
//

const { strict: assert } = require('assert');
const crypto = require('crypto');
const { performance } = require('perf_hooks');
const Database = require('better-sqlite3');
const _ = require('lodash');

const configModule = require('../core/config.js');
const configDefault = require('../core/config_default.js');
const dbModule = require('../core/database.js');
const Events = require('../core/events.js');
const UserProps = require('../core/user_property.js');
const LoginLimiter = require('../core/login_limiter.js');
const { Errors, ErrorReasons, ErrorCodes } = require('../core/enig_error.js');

const FreshPaths = [
    '../core/stat_log.js',
    '../core/user_group.js',
    '../core/user.js',
].map(p => require.resolve(p));

const RightPass = 'right-pass';

describe('login limiter in authenticateFactor1() (#1224)', function () {
    this.timeout(20000); //  PBKDF2

    let saved;
    let previousConfig;
    let config;
    let db;
    let User;
    let passProps;
    let order;
    let waits;
    let derivations;
    let gated;
    let realPbkdf2;
    let realWithHashSlot;
    let realGetUserIdAndName;

    before(done => {
        config = _.merge(configDefault(), {
            debug: { assertsEnabled: false },
            users: {
                failedLogin: {
                    disconnect: 0,
                    lockAccount: 50,
                    autoUnlockMinutes: 60,
                    perAddress: 2,
                    perAddressWindowMinutes: 10,
                },
            },
        });
        previousConfig = configModule._pushTestConfig(config);

        db = new Database(':memory:');
        db.exec(`
            CREATE TABLE user (
                id          INTEGER PRIMARY KEY,
                user_name   VARCHAR NOT NULL,
                UNIQUE(user_name)
            );
            CREATE TABLE user_property (
                user_id     INTEGER NOT NULL,
                prop_name   VARCHAR NOT NULL,
                prop_value  VARCHAR,
                UNIQUE(user_id, prop_name)
            );
            CREATE TABLE user_group_member (
                group_name  VARCHAR NOT NULL,
                user_id     INTEGER NOT NULL,
                UNIQUE(group_name, user_id)
            );
        `);

        saved = {
            modules: FreshPaths.map(p => require.cache[p]),
            userDb: dbModule.dbs.user,
            emit: Events.emit,
        };
        dbModule.dbs.user = db;
        FreshPaths.forEach(p => delete require.cache[p]);
        Events.emit = () => true;

        require(FreshPaths[0]);
        require(FreshPaths[1]);
        User = require(FreshPaths[2]);

        User.generatePasswordDerivedKeyAndSalt(RightPass, (err, info) => {
            if (err) {
                return done(err);
            }
            passProps = {
                [UserProps.PassPbkdf2Salt]: info.salt,
                [UserProps.PassPbkdf2Dk]: info.dk,
                [UserProps.PassHashParams]: JSON.stringify(User.PBKDF2),
            };
            return done();
        });
    });

    after(() => {
        FreshPaths.forEach((p, i) => {
            if (saved.modules[i]) {
                require.cache[p] = saved.modules[i];
            } else {
                delete require.cache[p];
            }
        });
        dbModule.dbs.user = saved.userDb;
        Events.emit = saved.emit;
        configModule._popTestConfig(previousConfig);
        db.close();
    });

    beforeEach(() => {
        LoginLimiter._reset();
        order = [];
        waits = [];
        derivations = 0;
        gated = 0;

        LoginLimiter._setTimer((fn, ms) => {
            order.push('wait');
            waits.push(ms);
            return setImmediate(fn);
        });

        realPbkdf2 = crypto.pbkdf2;
        crypto.pbkdf2 = (...args) => {
            derivations += 1;
            return realPbkdf2(...args);
        };
        realWithHashSlot = LoginLimiter.withHashSlot;
        LoginLimiter.withHashSlot = (...args) => {
            gated += 1;
            return realWithHashSlot(...args);
        };
        realGetUserIdAndName = User.getUserIdAndName;
        User.getUserIdAndName = (...args) => {
            order.push('lookup');
            return realGetUserIdAndName(...args);
        };
    });

    afterEach(() => {
        crypto.pbkdf2 = realPbkdf2;
        LoginLimiter.withHashSlot = realWithHashSlot;
        User.getUserIdAndName = realGetUserIdAndName;
        LoginLimiter._setTimer(null);
        LoginLimiter._setClock(null);
        LoginLimiter._setSlots();
        LoginLimiter._reset();
    });

    let userSeq = 0;
    function addUser(props = {}) {
        const username = `limituser${++userSeq}`;
        const userId = Number(
            db.prepare('INSERT INTO user (user_name) VALUES (?)').run(username)
                .lastInsertRowid
        );
        const stmt = db.prepare(
            'INSERT INTO user_property (user_id, prop_name, prop_value) VALUES (?, ?, ?)'
        );
        _.each(
            Object.assign(
                { [UserProps.AccountStatus]: String(User.AccountStatus.active) },
                passProps,
                props
            ),
            (value, name) => stmt.run(userId, name, String(value))
        );
        return { username, userId };
    }

    const failedCount = userId => {
        const row = db
            .prepare(
                'SELECT prop_value FROM user_property WHERE user_id = ? AND prop_name = ?'
            )
            .get(userId, UserProps.FailedLoginAttempts);
        return row ? parseInt(row.prop_value, 10) : 0;
    };

    function login(username, password, extra = {}) {
        return new Promise(resolve => {
            const user = new User();
            user.authenticateFactor1(
                Object.assign(
                    { username, password, type: User.AuthFactor1Types.Password },
                    extra
                ),
                err => resolve({ err, user })
            );
        });
    }

    const tokensOf = address => {
        const entry = LoginLimiter._state().entries.get(LoginLimiter.addressKey(address));
        return entry ? Math.round(entry.tokens * 100) / 100 : 'full';
    };

    it('waits before the user name is looked up', async () => {
        const remoteAddress = '203.0.113.10';
        await login('nobody-here', 'x', { remoteAddress });
        await login('nobody-here', 'x', { remoteAddress });
        order.length = 0;
        await login('nobody-here', 'x', { remoteAddress });
        assert.deepEqual(order, ['wait', 'lookup']);
    });

    it('waits the same for a real name as for an unknown one', async () => {
        const { username } = addUser();
        const run = async (name, remoteAddress) => {
            waits.length = 0;
            for (let i = 0; i < 5; ++i) {
                await login(name, 'wrong-pass', { remoteAddress });
            }
            return waits.slice();
        };
        const real = await run(username, '203.0.113.11');
        const unknown = await run('no-such-user', '203.0.113.12');
        assert.deepEqual(real, [1000, 2000, 4000]);
        assert.deepEqual(unknown, real);
    });

    it('a wrong password: one token, one derivation through the gate, one failure', async () => {
        const { username, userId } = addUser();
        const remoteAddress = '203.0.113.13';
        const { err } = await login(username, 'wrong-pass', { remoteAddress });
        assert.ok(err);
        assert.equal(tokensOf(remoteAddress), 1);
        assert.equal(derivations, 1);
        assert.equal(gated, 1);
        assert.equal(failedCount(userId), 1);
    });

    it('an unknown name: one token; every derivation it makes goes through the gate', async () => {
        const remoteAddress = '203.0.113.14';
        const { err } = await login('no-such-user', 'wrong-pass', { remoteAddress });
        assert.ok(err);
        assert.equal(tokensOf(remoteAddress), 1);
        //  whatever derivations it makes go through the gate
        assert.equal(gated, derivations);
    });

    it('a locked account: a token, no derivation', async () => {
        const { username } = addUser({
            [UserProps.AccountStatus]: String(User.AccountStatus.locked),
            [UserProps.AccountLockedTs]: new Date().toISOString(),
            [UserProps.AccountLockedPrevStatus]: String(User.AccountStatus.active),
        });
        const remoteAddress = '203.0.113.15';
        const { err } = await login(username, RightPass, { remoteAddress });
        assert.equal(err.reasonCode, ErrorReasons.Locked);
        assert.equal(tokensOf(remoteAddress), 1);
        assert.equal(derivations, 0);
    });

    it('the right password gives the token back', async () => {
        const { username, userId } = addUser();
        const remoteAddress = '203.0.113.16';
        await login(username, 'wrong-pass', { remoteAddress });
        const { err } = await login(username, RightPass, { remoteAddress });
        assert.ifError(err);
        assert.equal(tokensOf(remoteAddress), 1, 'only its own token');
        assert.equal(failedCount(userId), 0);
    });

    it('a right password refused as the account locked meanwhile costs what a wrong one does', async () => {
        const saved = config.users.failedLogin.lockAccount;
        config.users.failedLogin.lockAccount = 2;
        LoginLimiter._setSlots(1);
        try {
            const { username } = addUser();
            //  all three past the lock check before any is hashed; the second
            //  wrong one locks the account, then the right one is hashed
            let releaseFirst;
            realWithHashSlot(
                done => {
                    releaseFirst = done;
                },
                () => {}
            );
            const pending = [
                login(username, 'wrong-1', { remoteAddress: '203.0.113.70' }),
                login(username, 'wrong-2', { remoteAddress: '203.0.113.71' }),
                login(username, RightPass, { remoteAddress: '203.0.113.72' }),
            ];
            for (let i = 0; i < 5; ++i) {
                await new Promise(resolve => setImmediate(resolve));
            }
            releaseFirst(null, Buffer.alloc(1));
            const [, wrong2, right] = await Promise.all(pending);
            assert.equal(wrong2.err.reasonCode, ErrorReasons.Locked);
            assert.equal(right.err.reasonCode, ErrorReasons.Locked);
            assert.equal(tokensOf('203.0.113.72'), tokensOf('203.0.113.71'));
            assert.equal(tokensOf('203.0.113.72'), 1, 'spent, as a wrong one');
        } finally {
            config.users.failedLogin.lockAccount = saved;
        }
    });

    it('with deferRefund the token comes back only when the caller says so', async () => {
        const { username } = addUser();
        const check = (password, remoteAddress) => {
            const authInfo = {
                username,
                password,
                type: User.AuthFactor1Types.Password,
                remoteAddress,
                deferRefund: true,
            };
            return new Promise(resolve =>
                new User().authenticateFactor1(authInfo, err =>
                    resolve({ err, authInfo })
                )
            );
        };
        const right = await check(RightPass, '203.0.113.73');
        assert.ifError(right.err);
        assert.equal(tokensOf('203.0.113.73'), 1, 'not yet');
        right.authInfo.refundAttempt();
        assert.equal(tokensOf('203.0.113.73'), 'full');

        const wrong = await check('wrong-pass', '203.0.113.74');
        assert.ok(wrong.err);
        wrong.authInfo.refundAttempt(); //  nothing to give back for a refused one
        assert.equal(tokensOf('203.0.113.74'), 1);
    });

    it('nothing started from the login keeps its password reachable', async () => {
        const v8 = require('v8');
        const vm = require('vm');
        v8.setFlagsFromString('--expose-gc');
        const gc = vm.runInNewContext('gc');
        const { username } = addUser();
        let ref;
        const timers = [];
        await new Promise(resolve => {
            const authInfo = {
                username,
                password: `${RightPass}`,
                type: User.AuthFactor1Types.Password,
                remoteAddress: '203.0.113.75',
                isCallerGone: () => false,
            };
            ref = new WeakRef(authInfo);
            new User().authenticateFactor1(authInfo, () => {
                //  as a session does: something long-lived starts here
                const t = setInterval(() => {}, 1e6);
                t.unref();
                timers.push(t);
                resolve();
            });
        });
        for (let i = 0; i < 3; ++i) {
            await new Promise(resolve => setTimeout(resolve, 20));
            gc();
        }
        timers.forEach(t => clearInterval(t));
        assert.equal(ref.deref(), undefined, 'authInfo was collected');
    });

    it('an SSH key login neither waits nor takes a token', async () => {
        const { username } = addUser();
        const remoteAddress = '203.0.113.17';
        for (let i = 0; i < 5; ++i) {
            await login(username, undefined, {
                remoteAddress,
                type: User.AuthFactor1Types.SSHPubKey,
                pubKey: { key: { algo: 'ssh-ed25519', data: Buffer.from('nope') } },
            });
        }
        assert.equal(waits.length, 0);
        assert.equal(tokensOf(remoteAddress), 'full');
    });

    it('no remote address: shared, no wait, nothing stored', async () => {
        const { username } = addUser();
        for (let i = 0; i < 4; ++i) {
            const { err } = await login(username, 'wrong-pass');
            assert.ok(err);
        }
        assert.equal(waits.length, 0);
        assert.equal(LoginLimiter._state().entries.size, 0);
    });

    describe('when the gate gives up', () => {
        //  |n| derivations that hold their slot (or queue) until released
        function hold(n) {
            const releases = [];
            for (let i = 0; i < n; ++i) {
                realWithHashSlot(
                    done => releases.push(done),
                    () => {}
                );
            }
            return () => {
                //  each release starts the next held one, which adds itself
                for (let i = 0; i < releases.length; ++i) {
                    releases[i](null, Buffer.alloc(1));
                }
            };
        }

        //
        //  Fill the gate (one running, the first tier full) with derivations
        //  from |address| itself, within its budget: an arrival from it then
        //  has the most queued, and is the one turned away. Logins from it
        //  stay within budget until release().
        //
        async function floodFrom(address) {
            const saved = config.users.failedLogin.perAddress;
            config.users.failedLogin.perAddress = 1000;
            //  a still clock: such a budget refills fast, which would blur
            //  the token counts compared below
            const stillAt = performance.now();
            LoginLimiter._setClock(() => stillAt);
            const releases = [];
            for (let i = 0; i < 1 + LoginLimiter.MaxQueued; ++i) {
                await new Promise(resolve =>
                    LoginLimiter.beforeCheck(address, {}, (err, attempt) => {
                        realWithHashSlot(
                            done => releases.push(done),
                            () => {}
                        );
                        attempt.finish();
                        resolve();
                    })
                );
            }
            return () => {
                for (let i = 0; i < releases.length; ++i) {
                    releases[i](null, Buffer.alloc(1));
                }
                config.users.failedLogin.perAddress = saved;
                LoginLimiter._setClock(null);
            };
        }

        it('Busy: a normal failure, not counted toward the account lock', async () => {
            LoginLimiter._setSlots(1);
            const remoteAddress = '203.0.113.18';
            const release = await floodFrom(remoteAddress);
            const before = tokensOf(remoteAddress);
            const { username, userId } = addUser();
            const { err } = await login(username, RightPass, { remoteAddress });
            assert.equal(err.code, Errors.Busy().code);
            assert.equal(failedCount(userId), 0);
            assert.equal(tokensOf(remoteAddress), before, 'its token back');
            release();
            assert.equal(LoginLimiter._state().running, 0);
        });

        it('a caller gone while queued: dropped unhashed, token back, not counted', async () => {
            LoginLimiter._setSlots(1);
            const release = hold(1);
            const { username, userId } = addUser();
            const remoteAddress = '203.0.113.19';
            let gone = false;
            const pending = login(username, 'wrong-pass', {
                remoteAddress,
                isCallerGone: () => gone,
            });
            //  let it reach the queue
            for (let i = 0; i < 5; ++i) {
                await new Promise(resolve => setImmediate(resolve));
            }
            assert.equal(LoginLimiter._state().queues[0].length, 1);
            gone = true;
            const before = derivations;
            release();
            const { err } = await pending;
            assert.equal(err.reasonCode, ErrorReasons.ClientEnded);
            assert.equal(derivations, before);
            assert.equal(failedCount(userId), 0);
            assert.equal(tokensOf(remoteAddress), 'full');
        });

        //
        //  An unknown name with a stand-in derivation (as #1186 makes one),
        //  whether it passes the gate's errors on or not: the gate's error
        //  is the answer either way, so it answers as a real name does.
        //
        const StandInShapes = {
            'passing gate errors on': (e, err) => (LoginLimiter.isGateError(e) ? e : err),
            'swallowing them, () => callback(err)': (e, err) => err,
        };
        Object.entries(StandInShapes).forEach(([shapeName, shape]) =>
            describe(`with a stand-in derivation for an unknown name, ${shapeName}`, () => {
                let currentPassword;
                let stubbedLookup;

                beforeEach(() => {
                    stubbedLookup = User.getUserIdAndName;
                    User.getUserIdAndName = (name, cb) =>
                        stubbedLookup(name, (err, uid, un) => {
                            if (err) {
                                return User.generatePasswordDerivedKey(
                                    currentPassword,
                                    'unknown-user-salt',
                                    User.PBKDF2,
                                    e => cb(shape(e, err))
                                );
                            }
                            return cb(null, uid, un);
                        });
                });

                afterEach(() => {
                    User.getUserIdAndName = stubbedLookup;
                });

                const attemptAs = (username, extra) => {
                    currentPassword = 'wrong-pass';
                    return login(username, currentPassword, extra);
                };

                it('a full queue answers Busy for both, token back for both', async () => {
                    const { username, userId } = addUser();
                    LoginLimiter._setSlots(1);
                    const address = '203.0.113.30';
                    const release = await floodFrom(address);
                    const before = tokensOf(address);
                    const real = await attemptAs(username, { remoteAddress: address });
                    const afterReal = tokensOf(address);
                    const unknown = await attemptAs('no-such-user', {
                        remoteAddress: address,
                    });
                    assert.equal(real.err.code, Errors.Busy().code);
                    assert.equal(unknown.err.code, Errors.Busy().code);
                    assert.equal(afterReal, before, 'real: token back');
                    assert.equal(tokensOf(address), before, 'unknown: token back');
                    assert.equal(failedCount(userId), 0);
                    release();
                });

                it('a caller gone while queued: ClientEnded for both', async () => {
                    const { username } = addUser();
                    const results = [];
                    for (const [name, remoteAddress] of [
                        [username, '203.0.113.32'],
                        ['no-such-user', '203.0.113.33'],
                    ]) {
                        LoginLimiter._setSlots(1);
                        const release = hold(1);
                        let gone = false;
                        const pending = attemptAs(name, {
                            remoteAddress,
                            isCallerGone: () => gone,
                        });
                        for (let i = 0; i < 5; ++i) {
                            await new Promise(resolve => setImmediate(resolve));
                        }
                        gone = true;
                        release();
                        const { err } = await pending;
                        results.push([err.reasonCode, tokensOf(remoteAddress)]);
                    }
                    assert.deepEqual(results, [
                        [ErrorReasons.ClientEnded, 'full'],
                        [ErrorReasons.ClientEnded, 'full'],
                    ]);
                });

                it('otherwise one derivation each, and the same wait', async () => {
                    const { username } = addUser();
                    const run = async (name, remoteAddress) => {
                        waits.length = 0;
                        const before = derivations;
                        for (let i = 0; i < 4; ++i) {
                            await attemptAs(name, { remoteAddress });
                        }
                        return {
                            waits: waits.slice(),
                            derivations: derivations - before,
                        };
                    };
                    const real = await run(username, '203.0.113.34');
                    const unknown = await run('no-such-user', '203.0.113.35');
                    assert.deepEqual(unknown, real);
                    assert.equal(real.derivations, 4);
                });
            })
        );

        it('without a stand-in, an unknown name never reaches the gate (#1179)', async () => {
            const { username } = addUser();
            LoginLimiter._setSlots(1);
            const address = '203.0.113.36';
            const release = await floodFrom(address);
            const before = tokensOf(address);
            const real = await login(username, 'wrong-pass', { remoteAddress: address });
            const afterReal = tokensOf(address);
            const unknown = await login('no-such-user', 'wrong-pass', {
                remoteAddress: address,
            });
            const afterUnknown = tokensOf(address);
            release();
            //  the real name is turned away by the gate, token back; the
            //  unknown one is answered at once, as before this limiter,
            //  and its token is spent
            assert.equal(real.err.code, Errors.Busy().code);
            assert.equal(afterReal, before);
            assert.equal(unknown.err.code, ErrorCodes.DoesNotExist);
            assert.equal(afterUnknown, before - 1);
        });

        it('corrupt stored hash params: an error, and the slot is given back', async () => {
            const { username } = addUser({
                [UserProps.PassHashParams]: JSON.stringify({
                    iterations: 'many',
                    keyLen: 64,
                    digest: 'sha512',
                }),
            });
            const { err } = await login(username, RightPass, {
                remoteAddress: '203.0.113.20',
            });
            assert.ok(err instanceof Error);
            assert.equal(LoginLimiter._state().running, 0);

            const err2 = await new Promise(resolve =>
                User.generatePasswordDerivedKey(undefined, 'salt', User.PBKDF2, resolve)
            );
            assert.ok(err2 instanceof Error);
            assert.equal(LoginLimiter._state().running, 0);
        });
    });
});
