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

    const lockedProps = () => ({
        [UserProps.AccountStatus]: String(User.AccountStatus.locked),
        [UserProps.AccountLockedTs]: new Date().toISOString(),
        [UserProps.AccountLockedPrevStatus]: String(User.AccountStatus.active),
    });

    it('an unknown name: one token, one (stand-in) derivation through the gate (#1179)', async () => {
        const remoteAddress = '203.0.113.14';
        const { err } = await login('no-such-user', 'wrong-pass', { remoteAddress });
        assert.equal(err.code, ErrorCodes.DoesNotExist);
        assert.equal(tokensOf(remoteAddress), 1);
        assert.equal(derivations, 1);
        assert.equal(gated, 1);
    });

    it('a locked account: a token, one (stand-in) derivation through the gate (#1179)', async () => {
        const { username } = addUser(lockedProps());
        const remoteAddress = '203.0.113.15';
        const { err } = await login(username, RightPass, { remoteAddress });
        assert.equal(err.reasonCode, ErrorReasons.Locked);
        assert.equal(tokensOf(remoteAddress), 1);
        assert.equal(derivations, 1);
        assert.equal(gated, 1);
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

        //  an account hashed with User.LegacyPBKDF2, no PassHashParams
        async function addLegacyUser() {
            const salt = crypto.randomBytes(32).toString('hex');
            const dk = await new Promise((resolve, reject) =>
                User.generatePasswordDerivedKey(
                    RightPass,
                    salt,
                    User.LegacyPBKDF2,
                    (e, d) => (e ? reject(e) : resolve(d))
                )
            );
            const user = addUser({
                [UserProps.PassPbkdf2Salt]: salt,
                [UserProps.PassPbkdf2Dk]: dk,
            });
            db.prepare(
                'DELETE FROM user_property WHERE user_id = ? AND prop_name = ?'
            ).run(user.userId, UserProps.PassHashParams);
            return user;
        }

        it('a legacy hash, wrong password: its check and the stand-in in one pass of the gate', async () => {
            const { username, userId } = await addLegacyUser();
            gated = 0;
            derivations = 0;
            const remoteAddress = '203.0.113.50';
            const { err } = await login(username, 'wrong-pass', { remoteAddress });
            assert.equal(err.message, Errors.AccessDenied('Invalid password').message);
            assert.equal(gated, 1, 'one pass of the gate');
            assert.equal(derivations, 2, 'its own check, then the stand-in');
            assert.equal(tokensOf(remoteAddress), 1);
            assert.equal(failedCount(userId), 1);
            assert.equal(LoginLimiter._state().running, 0);
        });

        it('a legacy hash, wrong password, queued ahead of others: answered before any of them', async () => {
            //
            //  Given back between its check and the stand-in, the slot would
            //  go to those queued meanwhile, and the stand-in wait behind
            //  them all: under load a far slower answer than any other
            //  refusal. One slot: the order the answers come in shows it.
            //
            const { username } = await addLegacyUser();
            LoginLimiter._setSlots(1);
            const release = hold(1);
            const settle = async () => {
                for (let i = 0; i < 5; ++i) {
                    await new Promise(resolve => setImmediate(resolve));
                }
            };
            const answered = [];
            const probe = login(username, 'wrong-pass', {
                remoteAddress: '203.0.113.51',
            }).then(r => answered.push('probe') && r);
            await settle();
            const fillers = [];
            for (let i = 0; i < 8; ++i) {
                fillers.push(
                    login('no-such-user', 'wrong-pass', {
                        remoteAddress: `203.0.113.${60 + i}`,
                    }).then(r => answered.push(`filler${i}`) && r)
                );
            }
            await settle();
            assert.equal(LoginLimiter._state().firstTier.length, 9, 'all queued');
            release();
            const { err } = await probe;
            await Promise.all(fillers);
            assert.equal(err.message, Errors.AccessDenied('Invalid password').message);
            assert.equal(answered[0], 'probe');
            assert.equal(answered.length, 9);
        });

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
        //  A password login refused before its check (an unknown name, a
        //  locked account) makes a stand-in derivation (#1179), within the
        //  attempt: when the gate gives up on it, the gate's error is the
        //  answer and the token comes back, as for a wrong password.
        //
        const Refusals = {
            'an unknown name': () => 'no-such-user',
            'a locked account': () => addUser(lockedProps()).username,
        };
        Object.entries(Refusals).forEach(([refusalName, refusedName]) =>
            describe(`${refusalName}, against a wrong password`, () => {
                it('a full queue answers Busy for both, token back for both', async () => {
                    const { username, userId } = addUser();
                    const refused = refusedName();
                    LoginLimiter._setSlots(1);
                    const address = '203.0.113.30';
                    const release = await floodFrom(address);
                    const before = tokensOf(address);
                    const real = await login(username, 'wrong-pass', {
                        remoteAddress: address,
                    });
                    const afterReal = tokensOf(address);
                    const other = await login(refused, 'wrong-pass', {
                        remoteAddress: address,
                    });
                    assert.equal(real.err.code, Errors.Busy().code);
                    assert.equal(other.err.code, Errors.Busy().code);
                    assert.equal(afterReal, before, 'real: token back');
                    assert.equal(tokensOf(address), before, `${refusalName}: token back`);
                    assert.equal(failedCount(userId), 0);
                    release();
                });

                it('a caller gone while queued: ClientEnded for both', async () => {
                    const { username } = addUser();
                    const results = [];
                    for (const [name, remoteAddress] of [
                        [username, '203.0.113.32'],
                        [refusedName(), '203.0.113.33'],
                    ]) {
                        LoginLimiter._setSlots(1);
                        const release = hold(1);
                        let gone = false;
                        const pending = login(name, 'wrong-pass', {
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
                    const refused = refusedName();
                    const run = async (name, remoteAddress) => {
                        waits.length = 0;
                        const before = derivations;
                        const beforeGated = gated;
                        for (let i = 0; i < 4; ++i) {
                            await login(name, 'wrong-pass', { remoteAddress });
                        }
                        return {
                            waits: waits.slice(),
                            derivations: derivations - before,
                            gated: gated - beforeGated,
                        };
                    };
                    const real = await run(username, '203.0.113.34');
                    const other = await run(refused, '203.0.113.35');
                    assert.deepEqual(other, real);
                    assert.equal(real.derivations, 4);
                    assert.equal(real.gated, 4);
                });
            })
        );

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
