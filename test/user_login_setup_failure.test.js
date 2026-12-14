'use strict';

//
//  userLogin() sent UserLogin before postLoginPrep() ran. When the setup
//  failed (a database write, say), the caller was told the login failed,
//  but UserLogin had already gone out and the client's User stayed filled
//  in. Now UserLogin goes out only once the setup succeeds, and a failed
//  setup leaves the same User reset in place (#1182).
//
//  Recording the login (recordLogin()) is part of it too: for a login that
//  is complete at the password, UserLogin goes out only once the login is
//  recorded, and a failure there resets the User as well. A 2FA login sends
//  UserLogin at the end of the first factor, as it always has, and a failure
//  recording it once the second factor checks out resets the User.
//

const { strict: assert } = require('assert');
const Module = require('module');

const UserProps = require('../core/user_property.js');

//  as User.AuthFactors
const AuthFactors = { None: 0, Factor1: 1, Factor2: 2 };

function makeLog() {
    const log = { fields: {}, child: () => log };
    ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].forEach(level => {
        log[level] = () => true;
    });
    return log;
}

describe('userLogin(): a login whose setup fails (#1182)', () => {
    let userLogin;
    let loginFactor2_OTP;
    let emitted;
    let persistErr;
    let statErr;
    let statCalls;
    const loginModulePath = require.resolve('../core/user_login.js');
    const otpModulePath = require.resolve('../core/user_2fa_otp.js');

    //  recordLogin()'s writes; |statErr| makes the system login count fail
    const stat =
        (name, fails) =>
        (...args) => {
            statCalls.push(name);
            const cb = args[args.length - 1];
            if ('function' === typeof cb) {
                return cb(fails && statErr ? statErr : null);
            }
        };

    //  postLoginPrep() moves the caller to a suitable area (the stored one is
    //  not configured), which is a write; |persistErr| makes it fail
    const STUBS = {
        './theme.js': {
            setClientTheme: () => {},
            //  a 2FA reset with no theme id kept (#1277)
            getPreLoginThemeId: () => 'pre_login_theme',
        },
        './client_connections.js': { clientConnections: [] },
        './logger.js': { log: { child: () => makeLog() } },
        './events.js': {
            getSystemEvents: () => ({ UserLogin: 'user login' }),
            emit: (name, info) => emitted.push({ name, info }),
        },
        './user.js': { AuthFactor1Types: { Password: 'password' } },
        './message_area.js': {
            getMessageConferenceByTag: () => ({}),
            getMessageAreaByTag: () => null,
            getSuitableMessageConfAndAreaTags: () => ['local', 'local_general'],
        },
        './file_base_area.js': {
            getFileAreaByTag: () => ({}),
            getDefaultFileAreaTag: () => '',
        },
        './stat_log.js': {
            setUserStat: stat('setUserStat'),
            incrementUserStat: stat('incrementUserStat'),
            incrementSystemStat: stat('incrementSystemStat', true),
            incrementNonPersistentSystemStat: stat('incrementNonPersistentSystemStat'),
            setNonPersistentSystemStat: stat('setNonPersistentSystemStat'),
            appendSystemLogEntry: stat('appendSystemLogEntry'),
            now: new Date().toISOString(),
            KeepType: { Max: 'max' },
        },
        './config.js': {
            get: () => ({
                users: { badUserNames: [], failedLogin: { disconnect: 3 } },
                statLog: { systemEvents: { loginHistoryMax: 10 } },
            }),
        },
    };

    //  user_2fa_otp.js: the account checks pass; the login module is the one
    //  loaded above, with its stubs
    let loginModule;
    const OTP_STUBS = {
        './user.js': {
            AuthFactors,
            refreshLockProperties: (userId, props) => props,
            accountStatusError: () => null,
            //  no database here: every time step is new
            claimTotpTimeStep: () => true,
        },
        './config.js': STUBS['./config.js'],
    };

    //  loads |path| with |stubs| for the requires made from it, and puts back
    //  the module cache entry it replaces, so other test files keep theirs
    function loadWithStubs(path, stubs) {
        const originalLoad = Module._load;
        Module._load = function (request, parent, isMain) {
            const fromModule = parent && parent.filename && parent.filename === path;
            if (fromModule && Object.prototype.hasOwnProperty.call(stubs, request)) {
                return stubs[request];
            }
            return originalLoad(request, parent, isMain);
        };

        const savedCacheEntry = require.cache[path];
        delete require.cache[path];
        try {
            return require(path);
        } finally {
            Module._load = originalLoad;
            if (savedCacheEntry) {
                require.cache[path] = savedCacheEntry;
            } else {
                delete require.cache[path];
            }
        }
    }

    before(() => {
        loginModule = loadWithStubs(loginModulePath, STUBS);
        userLogin = loginModule.userLogin;
        OTP_STUBS['./user_login.js'] = loginModule;
        loginFactor2_OTP = loadWithStubs(otpModulePath, OTP_STUBS).loginFactor2_OTP;
    });

    beforeEach(() => {
        emitted = [];
        persistErr = null;
        statErr = null;
        statCalls = [];
    });

    //
    //  |complete|: authenticated at the end of factor 1 (no 2FA), so the
    //  login is recorded (recordLogin()). Otherwise a 2FA user, and
    //  recordLogin() waits for the second factor.
    //
    function makeClient({ complete = false } = {}) {
        const client = {
            clientEnded: false,
            log: makeLog(),
            session: { uniqueId: 'session-1' },
            remoteAddress: '192.0.2.20',
            acs: {
                hasMessageConfRead: () => true,
                hasMessageAreaRead: () => true,
                hasFileAreaRead: () => true,
            },
        };
        const user = {
            userId: 0,
            properties: {},
            resets: 0,
            getProperty: name => user.properties[name],
            persistProperties: (props, cb) => {
                if (persistErr) {
                    return cb(persistErr);
                }
                Object.assign(user.properties, props);
                return cb(null);
            },
            getPropertyAsNumber: name => parseInt(user.properties[name], 10),
            clearFailedLogins: cb => cb(null),
            authenticateFactor1: (authInfo, cb) => {
                user.userId = 42;
                user.username = 'somebody';
                user.authFactor = AuthFactors.Factor1;
                if (complete) {
                    user.authenticated = true;
                }
                return setImmediate(() => cb(null));
            },
            reset: () => {
                ++user.resets;
                user.userId = 0;
                user.username = '';
                user.properties = {};
                user.authFactor = AuthFactors.None;
                delete user.authenticated;
                delete user.sessionId;
            },
        };
        client.user = user;
        return client;
    }

    function login(options) {
        const client = makeClient(options);
        const user = client.user;
        return new Promise(resolve =>
            userLogin(client, 'somebody', 'secret', err => resolve({ err, client, user }))
        );
    }

    function assertResetToNobody(client, user) {
        assert.equal(client.user, user, 'the same User, reset in place');
        assert.equal(user.resets, 1);
        assert.equal(user.userId, 0);
        assert.equal(user.username, '');
        assert.equal(user.sessionId, undefined);
        assert.equal(user.authenticated, undefined);
    }

    //  the second factor, with a right code
    function factor2(client) {
        //  googleAuth: base32 secret, SHA-1, 30 seconds, 6 digits; here the
        //  RFC 6238 test key, '12345678901234567890'
        const totp = require('@otplib/totp');
        const { crypto } = require('@otplib/plugin-crypto-node');
        const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
        const code = totp.generateSync({
            secret: new Uint8Array(Buffer.from('12345678901234567890')),
            crypto,
        });
        Object.assign(client.user.properties, {
            [UserProps.AuthFactor2OTP]: 'googleAuth',
            [UserProps.AuthFactor2OTPSecret]: secret,
        });
        return new Promise(resolve => loginFactor2_OTP(client, code, resolve));
    }

    it('sends no UserLogin, and leaves the same User reset to nobody', async () => {
        persistErr = new Error('SQLITE_FULL');
        const { err, client, user } = await login();
        assert.equal(err, persistErr);
        assert.deepEqual(emitted, []);
        assertResetToNobody(client, user);
    });

    it('a login whose setup succeeds sends UserLogin once, with the user', async () => {
        const { err, user } = await login();
        assert.ifError(err);
        assert.equal(emitted.length, 1);
        assert.equal(emitted[0].name, 'user login');
        assert.equal(emitted[0].info.user, user);
        assert.equal(user.userId, 42);
        assert.equal(user.resets, 0);
    });

    describe('recording the login', () => {
        it('fails after a setup that succeeded: no UserLogin, and the same User reset', async () => {
            statErr = new Error('SQLITE_IOERR');
            const { err, client, user } = await login({ complete: true });
            assert.equal(err, statErr, 'the error passed on unchanged');
            assert.deepEqual(emitted, [], 'no UserLogin');
            assertResetToNobody(client, user);
        });

        it('every write runs before the User is reset, not after it', async () => {
            statErr = new Error('SQLITE_IOERR');
            let writesAfterReset = 0;
            const client = makeClient({ complete: true });
            const user = client.user;
            const reset = user.reset;
            user.reset = () => {
                reset();
                const count = statCalls.length;
                setImmediate(() => (writesAfterReset = statCalls.length - count));
            };
            await new Promise(resolve =>
                userLogin(client, 'somebody', 'secret', resolve)
            );
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(user.resets, 1);
            assert.equal(writesAfterReset, 0);
            //  the failing system count is the first write; the rest still ran
            assert.ok(statCalls.includes('appendSystemLogEntry'));
        });

        it('succeeds: UserLogin once, after the login is recorded', async () => {
            let recordedWhenSent;
            const { err, user } = await new Promise(resolve => {
                const client = makeClient({ complete: true });
                const user = client.user;
                const emit = STUBS['./events.js'].emit;
                STUBS['./events.js'].emit = (name, info) => {
                    recordedWhenSent = statCalls.includes('appendSystemLogEntry');
                    return emit(name, info);
                };
                userLogin(client, 'somebody', 'secret', err => {
                    STUBS['./events.js'].emit = emit;
                    resolve({ err, user });
                });
            });
            assert.ifError(err);
            assert.equal(emitted.length, 1);
            assert.equal(emitted[0].name, 'user login');
            assert.equal(emitted[0].info.user, user);
            assert.equal(recordedWhenSent, true, 'sent once recorded');
            assert.equal(user.userId, 42);
            assert.equal(user.authenticated, true);
            assert.equal(user.resets, 0);
        });

        it('a 2FA login: UserLogin once, at the end of factor 1, and not again once recorded', async () => {
            const { err, client, user } = await login();
            assert.ifError(err);
            assert.equal(emitted.length, 1, 'sent at the end of factor 1');
            assert.deepEqual(statCalls, [], 'not recorded before the second factor');

            const err2 = await factor2(client);
            assert.ifError(err2);
            assert.equal(emitted.length, 1, 'not sent again');
            assert.ok(statCalls.length > 0, 'recorded');
            assert.equal(user.authFactor, AuthFactors.Factor2);
            assert.equal(user.authenticated, true);
            assert.equal(user.resets, 0);
        });

        it('a 2FA login whose recording fails after the second factor: the same User reset', async () => {
            const { err, client, user } = await login();
            assert.ifError(err);

            statErr = new Error('SQLITE_IOERR');
            const err2 = await factor2(client);
            assert.equal(err2, statErr, 'the error passed on unchanged');
            assert.equal(emitted.length, 1, 'only the one at the end of factor 1');
            assertResetToNobody(client, user);
            assert.equal(user.authFactor, AuthFactors.None);
        });
    });
});
