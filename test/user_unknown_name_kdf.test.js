'use strict';

//
//  A password login for a user name that does not exist derives a key all
//  the same (PBKDF2 with the current parameters and a fixed dummy salt), so
//  it is answered in about the time a wrong password for a real account
//  takes: the answer time no longer tells whether an account exists (#1179).
//  So does one for an account refused by its status (locked, disabled,
//  inactive) before its password is checked: REST answers every failure
//  alike, and a fast one would mark the name as taken. The answer itself is
//  unchanged. An SSH key login has no PBKDF2 for a real account either, so it
//  does none. The stand-in goes through the board-wide hash gate within the
//  login's attempt (core/login_limiter.js), and takes a token from the
//  address's budget, as a wrong password does.
//
//  Through User.authenticateFactor1() on an in-memory user database; the
//  modules that capture it and Config at first require are loaded afresh.
//

const { strict: assert } = require('assert');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const _ = require('lodash');

const configModule = require('../core/config.js');
const configDefault = require('../core/config_default.js');
const dbModule = require('../core/database.js');
const Events = require('../core/events.js');
const UserProps = require('../core/user_property.js');
const LoginLimiter = require('../core/login_limiter.js');
const { Errors, ErrorCodes, ErrorReasons } = require('../core/enig_error.js');

const FreshPaths = [
    '../core/stat_log.js',
    '../core/user_group.js',
    '../core/user.js',
].map(p => require.resolve(p));

describe('a password login refused before its check (#1179)', function () {
    this.timeout(20000); //  PBKDF2

    let saved;
    let previousConfig;
    let db;
    let User;
    let realDerive;
    let realWithHashSlot;
    let derived = [];
    let gated = 0;
    let passProps;

    before(done => {
        previousConfig = configModule._pushTestConfig(
            _.merge(configDefault(), {
                debug: { assertsEnabled: false },
                users: { failedLogin: { disconnect: 0, lockAccount: 0 } },
            })
        );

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

        realDerive = User.generatePasswordDerivedKey;
        User.generatePasswordDerivedKey = (password, salt, options, cb) => {
            //  options left out (a callback in their place) mean User.PBKDF2
            derived.push({
                password,
                salt,
                options: 'function' === typeof options ? User.PBKDF2 : options,
            });
            return realDerive(password, salt, options, cb);
        };

        User.generatePasswordDerivedKeyAndSalt('right-pass', (err, info) => {
            if (err) {
                return done(err);
            }
            passProps = {
                [UserProps.PassPbkdf2Salt]: info.salt,
                [UserProps.PassPbkdf2Dk]: info.dk,
                [UserProps.PassHashParams]: JSON.stringify(User.PBKDF2),
            };
            addUser('known', { [UserProps.AccountStatus]: User.AccountStatus.active });
            addUser('locked', {
                [UserProps.AccountStatus]: User.AccountStatus.locked,
                [UserProps.AccountLockedTs]: new Date().toISOString(),
                [UserProps.AccountLockedPrevStatus]: User.AccountStatus.active,
            });
            addUser('disabled', {
                [UserProps.AccountStatus]: User.AccountStatus.disabled,
            });
            addUser('inactive', {
                [UserProps.AccountStatus]: User.AccountStatus.inactive,
            });
            return done();
        });
    });

    beforeEach(() => {
        derived = [];
        gated = 0;
        LoginLimiter._reset();
        realWithHashSlot = LoginLimiter.withHashSlot;
        LoginLimiter.withHashSlot = (...args) => {
            gated += 1;
            return realWithHashSlot(...args);
        };
    });

    afterEach(() => {
        LoginLimiter.withHashSlot = realWithHashSlot;
        LoginLimiter._reset();
    });

    after(() => {
        User.generatePasswordDerivedKey = realDerive;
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

    //  the answer to a wrong password
    const InvalidPassword = Errors.AccessDenied('Invalid password').message;

    function addUser(username, props, base = passProps) {
        const userId = Number(
            db.prepare('INSERT INTO user (user_name) VALUES (?)').run(username)
                .lastInsertRowid
        );
        const stmt = db.prepare(
            'INSERT INTO user_property (user_id, prop_name, prop_value) VALUES (?, ?, ?)'
        );
        _.each(Object.assign({}, base, props), (value, name) =>
            stmt.run(userId, name, String(value))
        );
        return userId;
    }

    const getProps = username => {
        const rows = db
            .prepare(
                `SELECT prop_name, prop_value FROM user_property
                 WHERE user_id = (SELECT id FROM user WHERE user_name = ?)`
            )
            .all(username);
        return _.fromPairs(rows.map(r => [r.prop_name, r.prop_value]));
    };

    const tokensOf = address => {
        const entry = LoginLimiter._state().entries.get(LoginLimiter.addressKey(address));
        return entry ? Math.round(entry.tokens * 100) / 100 : 'full';
    };

    const sshKeyLogin = username =>
        login({
            username,
            type: User.AuthFactor1Types.SSHPubKey,
            pubKey: { key: 'ssh-ed25519 AAAA' },
        });

    function login(authInfo) {
        return new Promise(resolve => {
            new User().authenticateFactor1(
                Object.assign({ type: User.AuthFactor1Types.Password }, authInfo),
                err => resolve(err)
            );
        });
    }

    it('derives one key with the current parameters, and still says it does not exist', async () => {
        const err = await login({ username: 'nobody', password: 'guess' });
        assert.ok(err);
        assert.equal(err.code, ErrorCodes.DoesNotExist);
        assert.equal(derived.length, 1);
        assert.equal(derived[0].password, 'guess');
        assert.deepEqual(derived[0].options, User.PBKDF2);
        assert.equal(derived[0].salt.length, User.PBKDF2.saltLen * 2, 'hex');
    });

    it('derives within the hash gate, and takes a token as a wrong password does', async () => {
        const unknownAt = '203.0.113.40';
        const wrongAt = '203.0.113.41';
        await login({ username: 'nobody', password: 'guess', remoteAddress: unknownAt });
        assert.equal(gated, 1, 'through the gate');
        assert.equal(derived.length, 1);
        await login({ username: 'known', password: 'wrong', remoteAddress: wrongAt });
        assert.equal(gated, 2);
        assert.notEqual(tokensOf(unknownAt), 'full');
        assert.equal(tokensOf(unknownAt), tokensOf(wrongAt));
    });

    it('uses the same dummy salt every time', async () => {
        await login({ username: 'nobody', password: 'a' });
        await login({ username: 'someone-else', password: 'b' });
        assert.equal(derived.length, 2);
        assert.equal(derived[0].salt, derived[1].salt);
        assert.equal(derived[0].salt, User.unknownUserSalt());
    });

    it('derives as many keys as a wrong password for a real account', async () => {
        await login({ username: 'known', password: 'wrong-pass' });
        const known = derived.length;
        derived = [];
        await login({ username: 'nobody', password: 'wrong-pass' });
        assert.equal(known, 1);
        assert.equal(derived.length, known);
    });

    it('derives nothing for an SSH key login', async () => {
        const err = await sshKeyLogin('nobody');
        assert.equal(err.code, ErrorCodes.DoesNotExist);
        assert.equal(derived.length, 0);
        assert.equal(gated, 0);
    });

    [
        ['locked', ErrorReasons.Locked],
        ['disabled', ErrorReasons.Disabled],
        ['inactive', ErrorReasons.Inactive],
    ].forEach(([username, reason]) => {
        describe(`an account that is ${username}`, () => {
            it('derives one stand-in key per password login, and answers with its status as before', async () => {
                const expected = User.accountStatusError(getProps(username));
                for (const password of ['right-pass', 'wrong-pass']) {
                    derived = [];
                    gated = 0;
                    const err = await login({ username, password });
                    assert.equal(err.reasonCode, reason);
                    assert.equal(err.message, expected.message);
                    assert.equal(err.code, expected.code);
                    assert.equal(derived.length, 1, password);
                    assert.equal(gated, 1, `${password}: through the gate`);
                    assert.equal(derived[0].password, password);
                    assert.equal(derived[0].salt, User.unknownUserSalt());
                    assert.deepEqual(derived[0].options, User.PBKDF2);
                }
            });

            it('takes a token as a wrong password does', async () => {
                const statusAt = '203.0.113.42';
                const wrongAt = '203.0.113.43';
                await login({
                    username,
                    password: 'right-pass',
                    remoteAddress: statusAt,
                });
                await login({
                    username: 'known',
                    password: 'wrong',
                    remoteAddress: wrongAt,
                });
                assert.notEqual(tokensOf(statusAt), 'full');
                assert.equal(tokensOf(statusAt), tokensOf(wrongAt));
            });

            it('derives nothing for an SSH key login, with the same answer', async () => {
                const passwordErr = await login({ username, password: 'right-pass' });
                derived = [];
                gated = 0;
                const err = await sshKeyLogin(username);
                assert.equal(err.reasonCode, reason);
                assert.equal(err.message, passwordErr.message);
                assert.equal(derived.length, 0);
                assert.equal(gated, 0);
            });
        });
    });

    //
    //  A wrong password for an account whose hash is not at the current
    //  parameters (a legacy one: far cheaper) also pays for a stand-in at
    //  the current ones, or its fast answer marks the account.
    //
    describe('an account with a legacy password hash', () => {
        let seq = 0;

        //  hashed with User.LegacyPBKDF2, and no PassHashParams
        const addLegacyUser = () =>
            new Promise((resolve, reject) => {
                const salt = crypto.randomBytes(32).toString('hex');
                realDerive('right-pass', salt, User.LegacyPBKDF2, (err, dk) => {
                    if (err) {
                        return reject(err);
                    }
                    const username = `legacy${++seq}`;
                    const userId = addUser(
                        username,
                        {
                            [UserProps.AccountStatus]: User.AccountStatus.active,
                            [UserProps.PassPbkdf2Salt]: salt,
                            [UserProps.PassPbkdf2Dk]: dk,
                        },
                        {}
                    );
                    return resolve({ username, userId, dk });
                });
            });

        //
        //  Its check and the stand-in run in one slot of the gate, below
        //  User.generatePasswordDerivedKey(): what PBKDF2 itself is asked
        //  for (the password decoded, and the parameters)
        //
        let pbkdf2Calls;
        let realPbkdf2;
        const params = o => _.pick(o, ['iterations', 'keyLen', 'digest']);

        beforeEach(() => {
            pbkdf2Calls = [];
            realPbkdf2 = crypto.pbkdf2;
            crypto.pbkdf2 = (password, salt, iterations, keyLen, digest, cb) => {
                pbkdf2Calls.push({
                    password: Buffer.from(password, 'hex').toString(),
                    salt,
                    iterations,
                    keyLen,
                    digest,
                });
                return realPbkdf2(password, salt, iterations, keyLen, digest, cb);
            };
        });

        afterEach(() => {
            crypto.pbkdf2 = realPbkdf2;
        });

        it('a wrong password: its own check, then one derivation at the current parameters, in one pass of the gate', async () => {
            const { username } = await addLegacyUser();
            pbkdf2Calls = [];
            gated = 0;
            const err = await login({ username, password: 'wrong-pass' });
            assert.equal(err.code, ErrorCodes.AccessDenied);
            assert.equal(err.message, InvalidPassword);
            assert.equal(pbkdf2Calls.length, 2);
            assert.deepEqual(
                params(pbkdf2Calls[0]),
                params(User.LegacyPBKDF2),
                'its own check'
            );
            assert.deepEqual(params(pbkdf2Calls[1]), params(User.PBKDF2), 'the stand-in');
            assert.equal(pbkdf2Calls[1].salt, User.unknownUserSalt());
            assert.equal(pbkdf2Calls[1].password, 'wrong-pass');
            assert.equal(gated, 1, 'one pass of the gate');
            //  counted once
            assert.equal(getProps(username)[UserProps.FailedLoginAttempts], '1');
        });

        it('the right password logs in as before, with no stand-in, and is rehashed', async () => {
            const { username, dk } = await addLegacyUser();
            pbkdf2Calls = [];
            gated = 0;
            const user = new User();
            const err = await new Promise(resolve =>
                user.authenticateFactor1(
                    {
                        username,
                        password: 'right-pass',
                        type: User.AuthFactor1Types.Password,
                    },
                    resolve
                )
            );
            assert.ifError(err);
            assert.equal(user.authenticated, true);
            assert.equal(pbkdf2Calls.length, 1);
            assert.deepEqual(params(pbkdf2Calls[0]), params(User.LegacyPBKDF2));
            assert.equal(gated, 1);

            //  the upgrade runs in the background
            for (let i = 0; i < 100; ++i) {
                if (getProps(username)[UserProps.PassHashParams]) {
                    break;
                }
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            const props = getProps(username);
            assert.deepEqual(JSON.parse(props[UserProps.PassHashParams]), User.PBKDF2);
            assert.notEqual(props[UserProps.PassPbkdf2Dk], dk);
            assert.equal(pbkdf2Calls.length, 2, 'the rehash');
            assert.deepEqual(params(pbkdf2Calls[1]), params(User.PBKDF2));
            assert.notEqual(pbkdf2Calls[1].salt, User.unknownUserSalt());

            //  and the right password still works, against the new hash
            pbkdf2Calls = [];
            assert.ifError(await login({ username, password: 'right-pass' }));
            assert.equal(pbkdf2Calls.length, 1);
            assert.deepEqual(params(pbkdf2Calls[0]), params(User.PBKDF2));
        });
    });

    //
    //  Nothing to check a password against, or no password to check: refused
    //  as a wrong password is, after a stand-in, and counted as one (they
    //  threw inside the gate, and answered at once).
    //
    describe('unusable input', () => {
        it('an account with no salt or no key: a wrong password', async () => {
            for (const missing of [UserProps.PassPbkdf2Salt, UserProps.PassPbkdf2Dk]) {
                const username = `missing-${missing}`;
                addUser(
                    username,
                    { [UserProps.AccountStatus]: User.AccountStatus.active },
                    _.omit(passProps, missing)
                );
                derived = [];
                gated = 0;
                const err = await login({ username, password: 'right-pass' });
                assert.equal(err.code, ErrorCodes.AccessDenied, missing);
                assert.equal(err.message, InvalidPassword);
                assert.equal(derived.length, 1);
                assert.equal(derived[0].salt, User.unknownUserSalt());
                assert.deepEqual(derived[0].options, User.PBKDF2);
                assert.equal(gated, 1);
                assert.equal(getProps(username)[UserProps.FailedLoginAttempts], '1');
            }
        });

        it('a password that is not a string: a wrong password', async () => {
            const username = 'nonstring';
            addUser(username, { [UserProps.AccountStatus]: User.AccountStatus.active });
            let count = 0;
            for (const password of [undefined, null, 12345, {}, ['right-pass']]) {
                derived = [];
                gated = 0;
                const err = await login({ username, password });
                assert.equal(err.code, ErrorCodes.AccessDenied, String(password));
                assert.equal(err.message, InvalidPassword);
                assert.equal(derived.length, 1);
                assert.equal(derived[0].password, '', 'the stand-in derives from ""');
                assert.equal(derived[0].salt, User.unknownUserSalt());
                assert.equal(gated, 1);
                assert.equal(
                    getProps(username)[UserProps.FailedLoginAttempts],
                    String(++count)
                );
            }
        });

        it('an unknown name with a password that is not a string: one stand-in', async () => {
            const err = await login({ username: 'nobody', password: 12345 });
            assert.equal(err.code, ErrorCodes.DoesNotExist);
            assert.equal(derived.length, 1);
            assert.equal(derived[0].password, '');
        });
    });
});
