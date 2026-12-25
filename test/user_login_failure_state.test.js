'use strict';

//
//  A login whose credentials check out but that is then not one leaves the
//  client as it was before it:
//
//  - refused as already logged in on another node: on the telnet/menu path
//    the client's User stayed filled in and authenticated while the caller
//    was shown the "already logged in" menu. It is now reset in place, as
//    for a failed setup (#1182), so the client's ACS stays on it (#1252).
//
//  - any failure after the credentials checked out (already logged in, its
//    setup or recording it failed): the client kept the user's theme, a
//    logger tagged with their name, and a failed login attempt count that
//    had started again. These are now applied once the login has completed;
//    a 2FA login, which applies them at the end of its first factor as it
//    always has, has them put back if recording it fails after the second
//    (#1253).
//

const { strict: assert } = require('assert');
const Module = require('module');

const User = require('../core/user.js');
const ACS = require('../core/acs.js');
const UserProps = require('../core/user_property.js');
const { ErrorReasons } = require('../core/enig_error.js');
const ConfigLoader = require('../core/config_loader.js');

const PreLoginThemeId = 'pre_login_theme';
const UserThemeId = 'users_theme';
//  theme.getPreLoginThemeId()'s answer, as prepareClient() chooses it
const PreLoginRuleThemeId = 'pre_login_rule_theme';

//
//  The available themes, as the theme manager keeps them: a ConfigLoader per
//  theme, whose get() is the theme's current contents. setClientTheme()
//  stores the loader, not the contents.
//
const availableThemes = new Map();
function themeConfig(themeId) {
    if (!availableThemes.has(themeId)) {
        const loader = new ConfigLoader({ hotReload: false });
        loader.current = { info: { themeId } };
        availableThemes.set(themeId, loader);
    }
    return availableThemes.get(themeId);
}

//  as setClientTheme() does, on the theme given
function setTheme(client, themeId) {
    client.currentTheme = themeConfig(themeId);
}

//
//  client.currentTheme as a real Client has it (see core/client.js): it
//  reads the theme's contents, and a value set is kept as the theme itself
//
function withThemeAccessor(client) {
    client.currentThemeConfig = themeConfig(PreLoginThemeId);
    Object.defineProperty(client, 'currentTheme', {
        get: () => client.currentThemeConfig.get(),
        set: theme => {
            client.currentThemeConfig = theme;
        },
    });
    return client;
}

function makeLog(fields = {}) {
    const log = { fields, child: childFields => makeLog(childFields) };
    ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].forEach(level => {
        log[level] = () => true;
    });
    return log;
}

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

describe('userLogin(): a login that fails once the credentials check out (#1252, #1253)', () => {
    let loginModule;
    let userLogin;
    let loginFactor2_OTP;
    let systemMenuLogin;
    let systemMenuOTP;
    let Client;
    const realClients = [];
    const connections = [];
    let persistErr;
    let statErr;
    let recorded;
    let themeSetWhenRecorded;
    let loginsRecorded; //  the system login count, once per recorded login
    let failRecordingNo; //  the recorded login (1, 2, ...) whose count fails

    const loginModulePath = require.resolve('../core/user_login.js');
    const otpModulePath = require.resolve('../core/user_2fa_otp.js');
    const smmPath = require.resolve('../core/system_menu_method.js');

    //  recordLogin()'s writes; |statErr| makes the system login count fail,
    //  as does |failRecordingNo| for that one recorded login
    const stat =
        (fails = false) =>
        (...args) => {
            recorded = true;
            let err = null;
            if (fails) {
                ++loginsRecorded;
                if (statErr) {
                    err = statErr;
                } else if (failRecordingNo === loginsRecorded) {
                    err = new Error('SQLITE_IOERR');
                }
            }
            const cb = args[args.length - 1];
            if ('function' === typeof cb) {
                return cb(err);
            }
        };

    const STUBS = {
        './theme.js': {
            setClientTheme: (client, themeId) => {
                themeSetWhenRecorded = recorded;
                setTheme(client, themeId);
            },
            getPreLoginThemeId: client => {
                assert.ok(client.user, 'asked for a client');
                return PreLoginRuleThemeId;
            },
        },
        //  read once, as user_login.js loads
        './client_connections.js': { clientConnections: connections },
        './logger.js': { log: { child: fields => makeLog(fields) } },
        './events.js': {
            getSystemEvents: () => ({ UserLogin: 'user login' }),
            emit: () => {},
        },
        './user.js': { AuthFactor1Types: { Password: 'password' } },
        //  postLoginPrep() moves the caller to a suitable area (the stored
        //  one is not configured), which is a write; |persistErr| fails it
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
            setUserStat: stat(),
            incrementUserStat: stat(),
            incrementSystemStat: stat(true),
            incrementNonPersistentSystemStat: stat(),
            setNonPersistentSystemStat: stat(),
            appendSystemLogEntry: stat(),
            now: new Date().toISOString(),
            KeepType: { Max: 'max' },
        },
        './config.js': {
            get: () => ({
                users: { badUserNames: [], failedLogin: { disconnect: 5 } },
                statLog: { systemEvents: { loginHistoryMax: 10 } },
            }),
        },
    };

    before(() => {
        loginModule = loadWithStubs(loginModulePath, STUBS);
        userLogin = loginModule.userLogin;
        loginFactor2_OTP = loadWithStubs(otpModulePath, {
            './user.js': {
                AuthFactors: User.AuthFactors,
                refreshLockProperties: (userId, props) => props,
                //  no database here: every time step is new
                claimTotpTimeStep: () => true,
                accountStatusError: () => null,
                loadLockProperties: () => ({}),
            },
            './config.js': STUBS['./config.js'],
            './user_login.js': loginModule,
        }).loginFactor2_OTP;
        const smm = loadWithStubs(smmPath, {
            './user_login.js': loginModule,
            './user_2fa_otp.js': { loginFactor2_OTP },
            //  no daily time limit: a completed login goes on to nextMenu
            './user_time.js': { admitSession: () => true },
        });
        systemMenuLogin = smm.login;
        systemMenuOTP = smm.login2FA_OTP;
        Client = require('../core/client.js').Client;
    });

    afterEach(() => {
        const Events = require('../core/events.js');
        realClients
            .splice(0)
            .forEach(client =>
                Events.removeListener(
                    Events.getSystemEvents().ThemeChanged,
                    client.themeChangedListener
                )
            );
    });

    beforeEach(() => {
        connections.length = 0;
        persistErr = null;
        statErr = null;
        recorded = false;
        themeSetWhenRecorded = null;
        loginsRecorded = 0;
        failRecordingNo = 0;
    });

    //
    //  A client before login, with a real User and ACS on it, two failed
    //  login attempts already, and the pre-login theme. |twoFactor|: the
    //  password checks out, and a second factor is to come. Whose password
    //  checks out is |state.identity|, which a test can change between
    //  logins on the same client.
    //
    //  |realClient|: on a real Client (core/client.js), not a mock of one
    function makeClient({ twoFactor = false, realClient = false } = {}) {
        const identity = {
            userId: 42,
            username: 'somebody',
            themeId: UserThemeId,
            twoFactor,
        };
        const fields = {
            log: makeLog({ nodeId: 1, sessionId: 'session-1' }),
            session: { uniqueId: 'session-1' },
            remoteAddress: '192.0.2.20',
            sessionFailedLoginAttempts: 2,
        };
        let client;
        if (realClient) {
            client = Object.assign(new Client(), fields);
            realClients.push(client);
            setTheme(client, PreLoginThemeId);
        } else {
            client = withThemeAccessor(
                Object.assign(
                    {
                        clientEnded: false,
                        friendlyRemoteAddress: () => '192.0.2.20',
                    },
                    fields
                )
            );
        }

        const user = new User();
        user.properties[UserProps.ThemeId] = PreLoginThemeId;
        user.authenticateFactor1 = (authInfo, cb) => {
            user.userId = identity.userId;
            user.username = identity.username;
            user.properties = {
                [UserProps.ThemeId]: identity.themeId,
                [UserProps.MessageConfTag]: 'gone',
                [UserProps.MessageAreaTag]: 'gone_too',
            };
            user.authFactor = User.AuthFactors.Factor1;
            if (identity.twoFactor) {
                delete user.authenticated;
            } else {
                user.authenticated = true;
            }
            return setImmediate(() => cb(null));
        };
        user.persistProperties = (props, cb) => {
            if (persistErr) {
                return cb(persistErr);
            }
            Object.assign(user.properties, props);
            return cb(null);
        };
        user.clearFailedLogins = cb => cb(null);
        //  a wrong second factor; see loginFactor2_OTP()
        user.processFailedLogin = (userId, cb) => cb(null);

        client.user = user;
        client.acs = new ACS({ client, user });
        client.acs.hasMessageConfRead = () => true;
        client.acs.hasMessageAreaRead = () => true;
        client.acs.hasFileAreaRead = () => true;

        return {
            identity,
            client,
            user,
            acs: client.acs,
            log: client.log,
            theme: client.currentTheme,
        };
    }

    function login(client) {
        return new Promise(resolve =>
            userLogin(client, 'somebody', 'secret', err => resolve(err))
        );
    }

    //  the login form submitted, as system_menu_method.login is called
    function menuLogin(callingMenu, username = 'somebody') {
        return new Promise(resolve =>
            systemMenuLogin(
                callingMenu,
                { value: { username, password: 'secret' } },
                {},
                resolve
            )
        );
    }

    //  the next password check fails, as for a wrong password
    function wrongPassword(user) {
        const authenticateFactor1 = user.authenticateFactor1;
        user.authenticateFactor1 = (authInfo, cb) => {
            user.authenticateFactor1 = authenticateFactor1;
            return setImmediate(() => cb(new Error('Invalid password')));
        };
    }

    //  somebody (user 42, unless |userId|) on another node
    function alreadyOnline(userId = 42) {
        connections.push({ node: 2, user: { userId } });
    }

    //
    //  the client as it was before the login; |failedLoginAttempts|: the
    //  two from before it, plus any counted since; |failedFactor2Attempts|:
    //  wrong second factors counted (see transformFactor2Error()), none
    //  unless given
    //
    function assertAsBefore(state, failedLoginAttempts = 2, failedFactor2Attempts) {
        const { client, user, acs, log, theme } = state;
        assert.equal(client.currentTheme, theme, 'the pre-login theme');
        assert.equal(client.log, log, 'the pre-login logger');
        assert.equal(
            client.sessionFailedLoginAttempts,
            failedLoginAttempts,
            'the count kept'
        );
        assert.equal(
            client.sessionFailedFactor2Attempts,
            failedFactor2Attempts,
            'the second factor count kept'
        );
        assert.equal(client.user, user, 'the same User');
        assert.equal(client.acs, acs, 'the same ACS');
        assert.equal(client.acs.subject.user, client.user, 'the ACS is on that User');
        assert.equal(user.userId, 0);
        assert.equal(user.username, '');
        assert.equal(user.isAuthenticated(), false);
        assert.equal(user.authFactor, User.AuthFactors.None);
        assert.equal(user.sessionId, undefined);
        assert.deepEqual(user.properties, { [UserProps.ThemeId]: PreLoginThemeId });
        assert.equal(client.preLoginState, undefined, 'nothing left over');
    }

    //
    //  The second factor: a right code, unless |right| is false (a wrong
    //  one, refused and counted). The user's secret is made on first use.
    //
    function secondFactor(client, right = true) {
        const token = otpToken(client, right);
        return new Promise(resolve => loginFactor2_OTP(client, token, resolve));
    }

    function otpToken(client, right = true) {
        //  googleAuth: base32 secret, SHA-1, 30 seconds, 6 digits; here the
        //  RFC 6238 test key, '12345678901234567890'
        const totp = require('@otplib/totp');
        const { crypto } = require('@otplib/plugin-crypto-node');
        const props = client.user.properties;
        if (!props[UserProps.AuthFactor2OTPSecret]) {
            Object.assign(props, {
                [UserProps.AuthFactor2OTP]: 'googleAuth',
                [UserProps.AuthFactor2OTPSecret]: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
            });
        }
        return right
            ? totp.generateSync({
                  secret: new Uint8Array(Buffer.from('12345678901234567890')),
                  crypto,
              })
            : 'not-a-code';
    }

    describe('already logged in on another node (#1252)', () => {
        it('the menu path: the "already logged in" menu is shown to nobody', async () => {
            const state = makeClient();
            alreadyOnline();

            let atTooNodeMenu;
            const calls = [];
            const callingMenu = {
                client: state.client,
                menuConfig: { config: { tooNodeMenu: 'loginTooNode' } },
                gotoMenu: (name, cb) => {
                    calls.push(name);
                    atTooNodeMenu = {
                        user: state.client.user,
                        userId: state.client.user.userId,
                        authenticated: state.client.user.isAuthenticated(),
                        acsUser: state.client.acs.subject.user,
                    };
                    return cb(null);
                },
                prevMenu: cb => calls.push('prevMenu') && cb(null),
                nextMenu: cb => calls.push('nextMenu') && cb(null),
            };

            const err = await menuLogin(callingMenu);
            assert.ifError(err);
            assert.deepEqual(calls, ['loginTooNode']);
            assert.equal(atTooNodeMenu.user, state.user, 'the same User');
            assert.equal(atTooNodeMenu.userId, 0);
            assert.equal(atTooNodeMenu.authenticated, false);
            assert.equal(atTooNodeMenu.acsUser, state.user, 'the ACS on that User');
            assertAsBefore(state);
        });

        it('the error, and the client as it was before the login', async () => {
            const state = makeClient();
            alreadyOnline();
            const err = await login(state.client);
            assert.equal(err.reasonCode, ErrorReasons.AlreadyLoggedIn);
            assert.equal(recorded, false, 'not recorded');
            assertAsBefore(state);
        });
    });

    describe("the client is the user's only once the login has completed (#1253)", () => {
        it('setup fails: the pre-login theme, logger and failed attempt count', async () => {
            persistErr = new Error('SQLITE_FULL');
            const state = makeClient();
            const err = await login(state.client);
            assert.equal(err, persistErr);
            assertAsBefore(state);
        });

        it('recording the login fails: the pre-login theme, logger and failed attempt count', async () => {
            statErr = new Error('SQLITE_IOERR');
            const state = makeClient();
            const err = await login(state.client);
            assert.equal(err, statErr);
            assertAsBefore(state);
        });

        it("a login that completes: the user's theme, logger and count, set once it is recorded", async () => {
            const state = makeClient();
            const err = await login(state.client);
            assert.ifError(err);
            assert.equal(themeSetWhenRecorded, true, 'the theme set once recorded');
            assert.equal(state.client.currentTheme.info.themeId, UserThemeId);
            assert.notEqual(state.client.log, state.log);
            assert.equal(state.client.log.fields.username, 'somebody');
            assert.equal(state.client.sessionFailedLoginAttempts, undefined);
            assert.equal(state.client.preLoginState, undefined);
            assert.equal(state.user.userId, 42);
        });

        describe('a 2FA login', () => {
            it('recording fails after the second factor: put back as before the login', async () => {
                const state = makeClient({ twoFactor: true });
                const err = await login(state.client);
                assert.ifError(err);

                //  the end of the first factor, as always: the user's theme
                //  for the prompt and their logger; the count goes on (#1274)
                assert.equal(state.client.currentTheme.info.themeId, UserThemeId);
                assert.equal(state.client.log.fields.username, 'somebody');
                assert.equal(state.client.sessionFailedLoginAttempts, 2);

                statErr = new Error('SQLITE_IOERR');
                const err2 = await secondFactor(state.client);
                assert.equal(err2, statErr);
                assertAsBefore(state);
            });

            //
            //  client.currentTheme reads the theme's contents; setting it
            //  keeps the value as the theme itself. Put back from a copy of
            //  what it read, every later read of it throws.
            //
            it('on a real Client: the theme put back can still be read, and reloaded', async () => {
                const state = makeClient({ twoFactor: true, realClient: true });
                assert.ifError(await login(state.client));
                assert.equal(state.client.currentTheme.info.themeId, UserThemeId);

                statErr = new Error('SQLITE_IOERR');
                assert.equal(await secondFactor(state.client), statErr);

                assert.equal(
                    state.client.currentThemeConfig,
                    themeConfig(PreLoginThemeId)
                );
                assert.equal(state.client.currentTheme.info.themeId, PreLoginThemeId);

                //  a theme reloaded: the client's listener reads it too, and
                //  takes the reloaded theme from the available ones
                const Events = require('../core/events.js');
                const theme = require('../core/theme.js');
                const getAvailableThemes = theme.getAvailableThemes;
                theme.getAvailableThemes = () => availableThemes;
                try {
                    assert.doesNotThrow(() =>
                        Events.emit(Events.getSystemEvents().ThemeChanged, {
                            themeId: PreLoginThemeId,
                        })
                    );
                } finally {
                    theme.getAvailableThemes = getAvailableThemes;
                }
                assert.equal(state.client.currentTheme.info.themeId, PreLoginThemeId);
            });

            it('failed attempts since the first factor are kept, on top of those before', async () => {
                const state = makeClient({ twoFactor: true });
                assert.ifError(await login(state.client));

                //  a wrong code, counted (see transformFactor2Error())
                const wrong = await secondFactor(state.client, false);
                assert.equal(wrong.reasonCode, ErrorReasons.Invalid2FA);

                statErr = new Error('SQLITE_IOERR');
                const err2 = await secondFactor(state.client);
                assert.equal(err2, statErr);
                assert.equal(state.client.sessionFailedLoginAttempts, 2);
                assert.equal(state.client.sessionFailedFactor2Attempts, 1);
                assert.equal(state.client.currentTheme, state.theme);
                assert.equal(state.client.log, state.log);
            });
        });
    });

    //
    //  A 2FA login made the client the user's at the end of its first
    //  factor (see applyLogin()). Until it completes, what that replaced is
    //  kept: a later login on the same client that fails puts back the
    //  client from before the first one.
    //
    describe('a 2FA login left at its first factor', () => {
        //  as a 2FA user: the client is theirs, waiting for the code
        async function pendingSecondFactor() {
            const state = makeClient({ twoFactor: true });
            assert.ifError(await login(state.client));
            assert.equal(state.client.currentTheme.info.themeId, UserThemeId);
            assert.equal(state.client.log.fields.username, 'somebody');
            //  the two from before the login still count (#1274)
            assert.equal(state.client.sessionFailedLoginAttempts, 2);
            return state;
        }

        //  the caller then logs in as another user, who has no 2FA
        function asAnotherUser(state) {
            Object.assign(state.identity, {
                userId: 43,
                username: 'another',
                themeId: 'another_theme',
                twoFactor: false,
            });
        }

        [
            {
                what: 'already logged in',
                arrange: () => alreadyOnline(43),
                check: err => assert.equal(err.reasonCode, ErrorReasons.AlreadyLoggedIn),
            },
            {
                what: 'its setup fails',
                arrange: () => (persistErr = new Error('SQLITE_FULL')),
                check: err => assert.equal(err, persistErr),
            },
        ].forEach(({ what, arrange, check }) => {
            it(`a wrong code, then another user's login that fails (${what}): as before the first login`, async () => {
                const state = await pendingSecondFactor();

                const wrong = await secondFactor(state.client, false);
                assert.equal(wrong.reasonCode, ErrorReasons.Invalid2FA);
                assert.equal(state.client.sessionFailedFactor2Attempts, 1, 'counted');

                asAnotherUser(state);
                arrange();
                check(await login(state.client));

                //  the two from before the first login, and the wrong code
                assertAsBefore(state, 2, 1);
            });
        });

        it('a 2FA user refused as already logged in at the first factor: as before the login', async () => {
            const state = makeClient({ twoFactor: true });
            alreadyOnline();
            const err = await login(state.client);
            assert.equal(err.reasonCode, ErrorReasons.AlreadyLoggedIn);
            assertAsBefore(state);
        });

        it('logging in again, now already logged in elsewhere: as before the first login', async () => {
            const state = await pendingSecondFactor();
            alreadyOnline();
            const err = await login(state.client);
            assert.equal(err.reasonCode, ErrorReasons.AlreadyLoggedIn);
            assertAsBefore(state);
        });

        it('a wrong code twice, then the first factor again: the count is exact once put back', async () => {
            const state = await pendingSecondFactor();
            for (let n = 0; n < 2; ++n) {
                const wrong = await secondFactor(state.client, false);
                assert.equal(wrong.reasonCode, ErrorReasons.Invalid2FA);
            }
            //  the two from before the login; the two wrong codes
            assert.equal(state.client.sessionFailedLoginAttempts, 2);
            assert.equal(state.client.sessionFailedFactor2Attempts, 2);

            //  the password again: neither count is cleared (#1274)
            assert.ifError(await login(state.client));
            assert.equal(state.client.sessionFailedLoginAttempts, 2);
            assert.equal(state.client.sessionFailedFactor2Attempts, 2);

            statErr = new Error('SQLITE_IOERR');
            assert.equal(await secondFactor(state.client), statErr);

            //  the two from before the first login, and the two wrong codes
            assertAsBefore(state, 2, 2);
        });

        //
        //  Two logins on one client, the first still checking its password
        //  while the second (a 2FA user) passes its first factor. The first
        //  then fails: what the second kept is what is put back.
        //
        it('a login that started first and fails last: the state the 2FA login kept is put back', async () => {
            const state = makeClient({ twoFactor: true });
            const user = state.user;
            const authenticateFactor1 = user.authenticateFactor1;

            let release;
            user.authenticateFactor1 = (authInfo, cb) => {
                release = () => {
                    user.userId = 43;
                    user.username = 'another';
                    user.properties = { [UserProps.ThemeId]: 'another_theme' };
                    user.authFactor = User.AuthFactors.Factor1;
                    user.authenticated = true;
                    return cb(null);
                };
            };
            const first = login(state.client);

            user.authenticateFactor1 = authenticateFactor1;
            assert.ifError(await login(state.client));
            assert.equal(state.client.currentTheme.info.themeId, UserThemeId);

            alreadyOnline(43);
            release();
            assert.equal((await first).reasonCode, ErrorReasons.AlreadyLoggedIn);
            assertAsBefore(state);
        });

        it('two wrong codes, then the right one: the login completes, the count starts again', async () => {
            const state = await pendingSecondFactor();
            for (let n = 0; n < 2; ++n) {
                const wrong = await secondFactor(state.client, false);
                assert.equal(wrong.reasonCode, ErrorReasons.Invalid2FA);
            }

            assert.ifError(await secondFactor(state.client));
            assert.equal(state.user.userId, 42);
            assert.equal(state.user.isAuthenticated(), true);
            assert.equal(state.user.authFactor, User.AuthFactors.Factor2);
            assert.equal(state.client.currentTheme.info.themeId, UserThemeId);
            assert.equal(state.client.log.fields.username, 'somebody');
            //  the login has completed: both counts start again (#1274)
            assert.equal(state.client.sessionFailedLoginAttempts, undefined);
            assert.equal(state.client.sessionFailedFactor2Attempts, undefined);
            assert.equal(state.client.preLoginState, undefined);
        });
    });

    //
    //  One menu login at a time on a client: a second submitted while one
    //  is under way is ignored, and the client is released however the
    //  login ends, so the caller can always log in again (#1276).
    //
    describe('menu login: one login at a time on a client (#1276)', () => {
        //  the login menu; |calls| records where the caller is sent
        function loginMenu(client) {
            const calls = [];
            return {
                calls,
                callingMenu: {
                    client,
                    menuConfig: { config: { tooNodeMenu: 'loginTooNode' } },
                    gotoMenu: (name, cb) => calls.push(name) && cb(null),
                    prevMenu: cb => calls.push('prevMenu') && cb(null),
                    nextMenu: cb => calls.push('nextMenu') && cb(null),
                },
            };
        }

        //  the password check counted, and held until release() while
        //  |checks.hold|
        function countChecks(user, { hold = false } = {}) {
            const authenticateFactor1 = user.authenticateFactor1;
            const checks = { count: 0, release: null, hold };
            user.authenticateFactor1 = (authInfo, cb) => {
                ++checks.count;
                if (!checks.hold) {
                    return authenticateFactor1.call(user, authInfo, cb);
                }
                checks.release = () => authenticateFactor1.call(user, authInfo, cb);
            };
            return checks;
        }

        it('a second login while one is under way is ignored; the first completes', async () => {
            const state = makeClient();
            const { calls, callingMenu } = loginMenu(state.client);
            const checks = countChecks(state.user, { hold: true });

            const first = menuLogin(callingMenu);
            assert.ifError(await menuLogin(callingMenu));
            assert.equal(checks.count, 1, 'the second login did not start');
            assert.deepEqual(calls, [], 'nor sent the caller anywhere');

            checks.release();
            assert.ifError(await first);
            assert.deepEqual(calls, ['nextMenu']);
            assert.equal(state.user.userId, 42);
            assert.equal(state.user.isAuthenticated(), true);
        });

        //
        //  The case reported: two logins at once, the one that started
        //  first fails at setup after the other has completed. Without the
        //  guard the completed login's User went back to nobody.
        //
        it('a login completed meanwhile is not reset by one that started first and fails', async () => {
            const state = makeClient();
            const { calls, callingMenu } = loginMenu(state.client);
            const authenticateFactor1 = state.user.authenticateFactor1;
            const checks = countChecks(state.user, { hold: true });

            const first = menuLogin(callingMenu);
            state.user.authenticateFactor1 = authenticateFactor1;
            const second = await menuLogin(callingMenu);
            assert.ifError(second);

            persistErr = new Error('SQLITE_FULL');
            checks.release();
            assert.ifError(await first);
            //  only the first ran: its failure sends the caller back, and
            //  no login completed for it to undo
            assert.deepEqual(calls, ['prevMenu']);
            assertAsBefore(state);
        });

        it('a wrong password, then the right one: the second login goes through', async () => {
            const state = makeClient();
            const { calls, callingMenu } = loginMenu(state.client);

            wrongPassword(state.user);
            assert.ifError(await menuLogin(callingMenu));
            assert.deepEqual(calls, ['prevMenu']);
            assert.equal(state.client.sessionFailedLoginAttempts, 3);

            assert.ifError(await menuLogin(callingMenu));
            assert.deepEqual(calls, ['prevMenu', 'nextMenu']);
            assert.equal(state.user.userId, 42);
            assert.equal(state.client.sessionFailedLoginAttempts, undefined);
        });

        [
            {
                what: 'already logged in',
                arrange: () => alreadyOnline(),
                sentTo: 'loginTooNode',
            },
            {
                what: 'its setup fails',
                arrange: () => (persistErr = new Error('SQLITE_FULL')),
                sentTo: 'prevMenu',
            },
            {
                what: 'recording it fails',
                arrange: () => (statErr = new Error('SQLITE_IOERR')),
                sentTo: 'prevMenu',
            },
        ].forEach(({ what, arrange, sentTo }) => {
            it(`a login that fails (${what}), then another: the second goes through`, async () => {
                const state = makeClient();
                const { calls, callingMenu } = loginMenu(state.client);

                arrange();
                assert.ifError(await menuLogin(callingMenu));
                assert.deepEqual(calls, [sentTo]);

                connections.length = 0;
                persistErr = null;
                statErr = null;
                assert.ifError(await menuLogin(callingMenu));
                assert.deepEqual(calls, [sentTo, 'nextMenu']);
                assert.equal(state.user.isAuthenticated(), true);
            });
        });

        it('the connection ends during a login: the client is not held', async () => {
            const state = makeClient();
            const { calls, callingMenu } = loginMenu(state.client);
            const checks = countChecks(state.user, { hold: true });

            const first = menuLogin(callingMenu);
            state.client.clientEnded = true;
            checks.release();
            assert.ifError(await first);
            assert.deepEqual(calls, [], 'nobody to send anywhere');

            //  the same client object asked again (as a test can): it is
            //  free, and the login runs
            state.client.clientEnded = false;
            checks.hold = false;
            assert.ifError(await menuLogin(callingMenu));
            assert.equal(checks.count, 2);
            assert.deepEqual(calls, ['nextMenu']);
        });

        it('a login that throws as it starts: the client is not held', async () => {
            const state = makeClient();
            const { calls, callingMenu } = loginMenu(state.client);

            //  no user name in the form: userLogin() throws at once
            assert.throws(() =>
                systemMenuLogin(callingMenu, { value: {} }, {}, () => {})
            );

            assert.ifError(await menuLogin(callingMenu));
            assert.deepEqual(calls, ['nextMenu']);
            assert.equal(state.user.userId, 42);
        });

        //
        //  Something the login calls throws later on (here the already
        //  logged in check; a mod's UserLogin listener could): the login
        //  never answers, and the exception is only logged. The caller can
        //  still log in from another menu at once, and from the same one
        //  once the hold has run out.
        //
        describe('a login that never answers', () => {
            //  the next login throws in the already logged in check, which
            //  runs after the password check, outside the menu method
            async function loginThatThrowsLater(callingMenu) {
                const find = connections.find;
                connections.find = () => {
                    connections.find = find;
                    throw new Error('thrown later');
                };
                const handlers = process.listeners('uncaughtException');
                process.removeAllListeners('uncaughtException');
                try {
                    const thrown = await new Promise(resolve => {
                        process.once('uncaughtException', resolve);
                        systemMenuLogin(
                            callingMenu,
                            { value: { username: 'somebody', password: 'secret' } },
                            {},
                            () => resolve(new Error('answered'))
                        );
                    });
                    assert.equal(thrown.message, 'thrown later');
                } finally {
                    connections.find = find;
                    process.removeAllListeners('uncaughtException');
                    handlers.forEach(h => process.on('uncaughtException', h));
                }
            }

            //  a login that is ignored calls back at once, having done nothing
            async function ignored(callingMenu, calls, checks) {
                const before = checks.count;
                assert.ifError(await menuLogin(callingMenu));
                assert.equal(checks.count, before, 'not started');
                assert.deepEqual(calls, []);
            }

            it('from another menu: the login goes ahead', async () => {
                const state = makeClient();
                const first = loginMenu(state.client);
                await loginThatThrowsLater(first.callingMenu);

                const next = loginMenu(state.client);
                assert.ifError(await menuLogin(next.callingMenu));
                assert.deepEqual(next.calls, ['nextMenu']);
                assert.equal(state.user.isAuthenticated(), true);
            });

            it('from the same menu: ignored until the hold runs out, then it goes ahead', async () => {
                const state = makeClient();
                const { calls, callingMenu } = loginMenu(state.client);
                await loginThatThrowsLater(callingMenu);
                const checks = countChecks(state.user);

                const now = Date.now;
                try {
                    const startedAt = now();
                    //  just under the hold (the SSH login timeout, 120 s
                    //  by default), then just over it
                    Date.now = () => startedAt + 119 * 1000;
                    await ignored(callingMenu, calls, checks);

                    Date.now = () => startedAt + 121 * 1000;
                    assert.ifError(await menuLogin(callingMenu));
                } finally {
                    Date.now = now;
                }
                assert.equal(checks.count, 1);
                assert.deepEqual(calls, ['nextMenu']);
                assert.equal(state.user.isAuthenticated(), true);
            });

            it('an earlier login answering late does not end the hold of the one that went ahead', async () => {
                const state = makeClient();
                const releases = [];
                const authenticateFactor1 = state.user.authenticateFactor1;
                state.user.authenticateFactor1 = (authInfo, cb) =>
                    releases.push(() =>
                        authenticateFactor1.call(state.user, authInfo, cb)
                    );

                const one = loginMenu(state.client);
                const two = loginMenu(state.client);
                const first = menuLogin(one.callingMenu);
                const second = menuLogin(two.callingMenu); //  goes ahead
                assert.equal(releases.length, 2);

                //  the first answers: set aside, so its menu goes nowhere,
                //  not even for a user already logged in
                alreadyOnline();
                releases[0]();
                assert.ifError(await first);
                assert.deepEqual(one.calls, []);
                connections.length = 0;

                //  the second still holds its menu
                const checks = countChecks(state.user);
                await ignored(two.callingMenu, two.calls, checks);

                releases[1]();
                assert.ifError(await second);
                assert.deepEqual(two.calls, ['nextMenu']);
            });
        });

        it('logins on different clients are not held up by each other', async () => {
            const one = makeClient();
            const two = makeClient();
            two.identity.userId = 43;
            const oneMenu = loginMenu(one.client);
            const twoMenu = loginMenu(two.client);
            const checks = countChecks(one.user, { hold: true });

            const first = menuLogin(oneMenu.callingMenu);
            assert.ifError(await menuLogin(twoMenu.callingMenu));
            assert.deepEqual(twoMenu.calls, ['nextMenu']);

            checks.release();
            assert.ifError(await first);
            assert.deepEqual(oneMenu.calls, ['nextMenu']);
        });
    });

    //
    //  An SSH client before the login: a 2FA user, with a new User (no
    //  theme id), as the SSH client has before the login
    //
    function sshClient() {
        const state = makeClient({ twoFactor: true });
        delete state.user.properties[UserProps.ThemeId];
        return state;
    }

    //
    //  prepareClient() once the connection is accepted, with theme.preLogin
    //  "*": its random pick, which the login under way is given to put back
    //  (see LoginServerModule.prepareClient()). The theme ids it sets the
    //  client to are added to |setThemeIds|, if given.
    //
    const RandomPickThemeId = 'random_pick';
    function prepareClient(client, setThemeIds = []) {
        const LoginServerModule = require('../core/login_server_module.js');
        const theme = require('../core/theme.js');
        const saved = {
            getPreLoginThemeId: theme.getPreLoginThemeId,
            setClientTheme: theme.setClientTheme,
        };
        theme.getPreLoginThemeId = () => RandomPickThemeId;
        theme.setClientTheme = (c, themeId) => {
            setThemeIds.push(themeId);
            setTheme(c, themeId);
        };
        try {
            new LoginServerModule().prepareClient(client, err => assert.ifError(err));
        } finally {
            Object.assign(theme, saved);
        }
    }

    //
    //  On SSH the login runs before the connection is accepted, so before
    //  prepareClient() gives the client its pre-login theme: the theme id
    //  kept to put back is undefined. A 2FA login that fails after the
    //  second factor then gets the pre-login theme as prepareClient()
    //  chooses it, not the emulation's default (#1277).
    //
    describe('SSH: a login that started before the client had a theme (#1277)', () => {
        it('recording fails after the second factor: the pre-login theme picked, not the default', async () => {
            const state = sshClient();
            assert.ifError(await login(state.client));
            prepareClient(state.client);
            //  the user's theme until then (#1287)
            assert.equal(state.client.currentTheme.info.themeId, UserThemeId);

            statErr = new Error('SQLITE_IOERR');
            assert.equal(await secondFactor(state.client), statErr);

            //  the theme picked then, not another (PreLoginRuleThemeId)
            assert.equal(state.client.currentTheme.info.themeId, RandomPickThemeId);
            assert.deepEqual(state.user.properties, {
                [UserProps.ThemeId]: RandomPickThemeId,
            });
            assert.equal(state.user.userId, 0);
            assert.equal(state.client.log, state.log, 'the pre-login logger');
        });

        it('before the client was themed at all (no prepareClient yet): the pre-login theme', async () => {
            const state = sshClient();
            assert.ifError(await login(state.client));

            //  another login on the client that fails, before the
            //  connection is accepted
            alreadyOnline();
            const err = await login(state.client);
            assert.equal(err.reasonCode, ErrorReasons.AlreadyLoggedIn);
            assert.equal(state.client.currentTheme.info.themeId, PreLoginRuleThemeId);
            assert.equal(state.user.properties[UserProps.ThemeId], PreLoginRuleThemeId);
        });

        it('a refusal before anything was applied: the User keeps no theme id, as before', async () => {
            const state = makeClient();
            delete state.user.properties[UserProps.ThemeId];
            alreadyOnline();
            const err = await login(state.client);
            assert.equal(err.reasonCode, ErrorReasons.AlreadyLoggedIn);
            assert.deepEqual(state.user.properties, {});
            assert.equal(state.client.currentTheme, state.theme, 'theme untouched');
        });

        it('a pre-login theme id that was kept is still the one put back', async () => {
            const state = makeClient({ twoFactor: true });
            assert.ifError(await login(state.client));
            statErr = new Error('SQLITE_IOERR');
            assert.equal(await secondFactor(state.client), statErr);
            assert.equal(state.client.currentTheme.info.themeId, PreLoginThemeId);
        });
    });

    //
    //  On SSH a 2FA login's first factor is checked before the connection is
    //  accepted, and made the client the user's (see applyLogin()).
    //  prepareClient() then left the client on the pre-login theme, and
    //  wrote that over the user's theme id, for the one-time password
    //  prompt and the whole session after it. It now leaves both alone: the
    //  caller is in their own theme, as on telnet (#1287).
    //
    describe("SSH: a 2FA login is in the user's theme (#1287)", () => {
        it("the connection accepted at the first factor: the user's theme, their id kept", async () => {
            const state = sshClient();
            assert.ifError(await login(state.client));
            const setThemeIds = [];
            prepareClient(state.client, setThemeIds);

            assert.equal(state.client.currentTheme.info.themeId, UserThemeId);
            assert.equal(state.user.properties[UserProps.ThemeId], UserThemeId);
            //  set again from their id, now that the emulation is settled
            assert.deepEqual(setThemeIds, [UserThemeId]);
            //  what a failure would put back (#1277)
            assert.equal(state.client.preLoginState.themeId, RandomPickThemeId);
        });

        it("the right code: the session goes on in the user's theme", async () => {
            const state = sshClient();
            assert.ifError(await login(state.client));
            prepareClient(state.client);

            assert.equal(await secondFactor(state.client), null);
            assert.equal(state.user.isAuthenticated(), true);
            assert.equal(state.client.currentTheme.info.themeId, UserThemeId);
            assert.equal(state.user.properties[UserProps.ThemeId], UserThemeId);
            assert.equal(state.client.preLoginState, undefined, 'nothing left over');
        });

        it("a wrong code, then the right one: the user's theme throughout", async () => {
            const state = sshClient();
            assert.ifError(await login(state.client));
            prepareClient(state.client);

            assert.ok(await secondFactor(state.client, false), 'a wrong code is refused');
            assert.equal(state.client.currentTheme.info.themeId, UserThemeId);
            assert.equal(state.user.properties[UserProps.ThemeId], UserThemeId);

            assert.equal(await secondFactor(state.client), null);
            assert.equal(state.client.currentTheme.info.themeId, UserThemeId);
            assert.equal(state.user.properties[UserProps.ThemeId], UserThemeId);
        });

        it('a password login (no second factor): prepareClient() leaves the client alone', async () => {
            const state = makeClient();
            delete state.user.properties[UserProps.ThemeId];
            assert.ifError(await login(state.client));
            const setThemeIds = [];
            prepareClient(state.client, setThemeIds);
            assert.deepEqual(setThemeIds, []);
            assert.equal(state.client.currentTheme.info.themeId, UserThemeId);
        });

        //
        //  The login set the user's theme while the session was still ANSI;
        //  the session turned out to be PETSCII or ATASCII once 'ready'
        //  settled it. Their theme is set again for that emulation, from
        //  their id, which is left as it is (#1297).
        //
        ['petscii', 'atascii'].forEach(emulation => {
            it(`a password login, then the session is ${emulation.toUpperCase()}: the user's theme set again for it`, async () => {
                const state = makeClient();
                delete state.user.properties[UserProps.ThemeId];
                assert.ifError(await login(state.client));
                state.client.term = { emulation: { name: emulation } };
                const setThemeIds = [];
                prepareClient(state.client, setThemeIds);
                assert.deepEqual(setThemeIds, [UserThemeId]);
                assert.equal(state.user.properties[UserProps.ThemeId], UserThemeId);
                assert.equal(state.client.preLoginState, undefined, 'nothing left over');
            });
        });
    });

    //
    //  A 2FA login's first factor does not clear the failed login attempts
    //  on the connection; only a login that completes does. A caller who can
    //  get back to the login prompt from the one-time password prompt (a
    //  custom menu) cannot restart the count with their own password. Wrong
    //  second factors are counted on their own, against the same limit, so
    //  the failures before the first factor do not use up its tries (#1274).
    //
    describe('the failed attempt count across a pending 2FA login (#1274)', () => {
        //  an SSH client offering a key that is not the user's
        function wrongKey(client) {
            client.user.checkSSHPubKey = (username, key, cb) =>
                setImmediate(() => cb(new Error('Invalid public key')));
            return new Promise(resolve =>
                loginModule.checkSSHPubKey(client, 'somebody', { key: {} }, resolve)
            );
        }

        it('their own first factor between wrong passwords: users.failedLogin.disconnect is reached', async () => {
            //  two failed attempts already; disconnect is at 5
            const state = makeClient({ twoFactor: true });
            let last;
            for (let n = 0; n < 3; ++n) {
                assert.ifError(await login(state.client));
                wrongPassword(state.user);
                last = await login(state.client);
            }
            assert.equal(last.reasonCode, ErrorReasons.TooMany);
            assert.equal(state.client.sessionFailedLoginAttempts, 5);
        });

        it('key failures, the first factor, then one wrong code: a wrong code, not too many', async () => {
            //  two failed attempts already, and two keys refused: one short
            //  of disconnect (5)
            const state = makeClient({ twoFactor: true });
            for (let n = 0; n < 2; ++n) {
                assert.ok(await wrongKey(state.client));
            }
            assert.equal(state.client.sessionFailedLoginAttempts, 4);

            assert.ifError(await login(state.client));
            const wrong = await secondFactor(state.client, false);
            assert.equal(wrong.reasonCode, ErrorReasons.Invalid2FA);
            assert.equal(state.client.sessionFailedFactor2Attempts, 1);

            assert.ifError(await secondFactor(state.client));
            assert.equal(state.user.isAuthenticated(), true);
        });

        it('wrong codes up to users.failedLogin.disconnect: too many', async () => {
            const state = makeClient({ twoFactor: true });
            assert.ifError(await login(state.client));
            const reasons = [];
            for (let n = 0; n < 5; ++n) {
                reasons.push((await secondFactor(state.client, false)).reasonCode);
            }
            assert.deepEqual(reasons, [
                ErrorReasons.Invalid2FA,
                ErrorReasons.Invalid2FA,
                ErrorReasons.Invalid2FA,
                ErrorReasons.Invalid2FA,
                ErrorReasons.TooMany,
            ]);
            //  the password count is its own
            assert.equal(state.client.sessionFailedLoginAttempts, 2);
        });

        it('wrong codes, the first factor again, more wrong codes: the count goes on', async () => {
            const state = makeClient({ twoFactor: true });
            const reasons = [];
            for (let n = 0; n < 5; ++n) {
                assert.ifError(await login(state.client));
                reasons.push((await secondFactor(state.client, false)).reasonCode);
            }
            assert.equal(reasons[4], ErrorReasons.TooMany);
            assert.equal(state.client.sessionFailedFactor2Attempts, 5);
        });

        it('a login that completes clears both counts', async () => {
            const state = makeClient({ twoFactor: true });
            assert.ok(await wrongKey(state.client));
            assert.ifError(await login(state.client));
            assert.ok(await secondFactor(state.client, false));
            assert.equal(state.client.sessionFailedLoginAttempts, 3);
            assert.equal(state.client.sessionFailedFactor2Attempts, 1);

            assert.ifError(await secondFactor(state.client));
            assert.equal(state.client.sessionFailedLoginAttempts, undefined);
            assert.equal(state.client.sessionFailedFactor2Attempts, undefined);
        });

        it('failures before the first factor still count after it', async () => {
            const state = makeClient({ twoFactor: true });
            assert.ifError(await login(state.client));
            assert.equal(state.client.sessionFailedLoginAttempts, 2);
            assert.notEqual(state.client.preLoginState, undefined, 'still pending');
        });

        it('a password login that completes starts the count again', async () => {
            const state = makeClient();
            assert.ifError(await login(state.client));
            assert.equal(state.client.sessionFailedLoginAttempts, undefined);
        });
    });

    //
    //  The second factor is taken once: not twice at once, and not again
    //  once the login has completed. The menu method shares the password's
    //  hold on the client (#1276), and loginFactor2_OTP() refuses a code
    //  unless a login is waiting for its second factor.
    //
    describe('the second factor, once (#1276)', () => {
        function otpMenu(client) {
            const calls = [];
            return {
                calls,
                callingMenu: {
                    client,
                    menuConfig: { config: {} },
                    gotoMenu: (name, cb) => calls.push(name) && cb(null),
                    prevMenu: cb => calls.push('prevMenu') && cb(null),
                    nextMenu: cb => calls.push('nextMenu') && cb(null),
                },
            };
        }

        function menuOTP(callingMenu, token) {
            return new Promise(resolve =>
                systemMenuOTP(callingMenu, { value: { token } }, {}, resolve)
            );
        }

        //  the account write after a right code takes a while, as a
        //  database write does
        function slowUnlock(user) {
            user.clearFailedLogins = cb => setImmediate(() => cb(null));
        }

        async function pending() {
            const state = makeClient({ twoFactor: true });
            assert.ifError(await login(state.client));
            slowUnlock(state.user);
            return state;
        }

        it('menu: two right codes at once: one login, recorded once', async () => {
            const state = await pending();
            const { calls, callingMenu } = otpMenu(state.client);
            const token = otpToken(state.client);
            const results = await Promise.all([
                menuOTP(callingMenu, token),
                menuOTP(callingMenu, token),
            ]);
            results.forEach(err => assert.ifError(err));
            assert.deepEqual(calls, ['nextMenu']);
            assert.equal(loginsRecorded, 1);
            assert.equal(state.user.isAuthenticated(), true);
        });

        it('menu: a right code submitted again once the login completed: ignored', async () => {
            const state = await pending();
            const { calls, callingMenu } = otpMenu(state.client);
            assert.ifError(await menuOTP(callingMenu, otpToken(state.client)));
            assert.ifError(await menuOTP(callingMenu, otpToken(state.client)));
            assert.deepEqual(calls, ['nextMenu']);
            assert.equal(loginsRecorded, 1);
        });

        it('menu: a password login once the login completed: ignored', async () => {
            const state = await pending();
            const { calls, callingMenu } = otpMenu(state.client);
            assert.ifError(await menuOTP(callingMenu, otpToken(state.client)));

            let checked = false;
            state.user.authenticateFactor1 = (authInfo, cb) => {
                checked = true;
                return cb(null);
            };
            assert.ifError(await menuLogin(callingMenu));
            assert.equal(checked, false, 'no password check');
            assert.deepEqual(calls, ['nextMenu']);
            assert.equal(state.user.userId, 42);
            assert.equal(loginsRecorded, 1);
        });

        it('menu: a wrong code, then the right one: the second goes through', async () => {
            const state = await pending();
            const { calls, callingMenu } = otpMenu(state.client);
            assert.ifError(await menuOTP(callingMenu, otpToken(state.client, false)));
            assert.deepEqual(calls, ['prevMenu']);
            assert.ifError(await menuOTP(callingMenu, otpToken(state.client)));
            assert.deepEqual(calls, ['prevMenu', 'nextMenu']);
        });

        it('two right codes at once: one completes, the other is refused, recorded once', async () => {
            const state = await pending();
            const token = otpToken(state.client);
            const results = await Promise.all([
                new Promise(resolve => loginFactor2_OTP(state.client, token, resolve)),
                new Promise(resolve => loginFactor2_OTP(state.client, token, resolve)),
            ]);
            assert.ifError(results[0]);
            assert.ok(results[1], 'the second refused');
            assert.notEqual(results[1].reasonCode, ErrorReasons.TooMany);
            assert.equal(
                state.client.sessionFailedFactor2Attempts,
                undefined,
                'not counted'
            );
            assert.equal(loginsRecorded, 1);
        });

        it('two right codes at once, recording the second would fail: the login stands', async () => {
            const state = await pending();
            failRecordingNo = 2;
            const token = otpToken(state.client);
            const results = await Promise.all([
                new Promise(resolve => loginFactor2_OTP(state.client, token, resolve)),
                new Promise(resolve => loginFactor2_OTP(state.client, token, resolve)),
            ]);
            assert.ifError(results[0]);
            assert.equal(state.user.userId, 42);
            assert.equal(state.user.isAuthenticated(), true);
            assert.equal(state.client.currentTheme.info.themeId, UserThemeId);
        });

        it('a right code is not taken for another account the User switched to meanwhile', async () => {
            const state = await pending();
            const token = otpToken(state.client);
            //  while the account write after the right code is under way,
            //  another login leaves the User at its first factor as account 99
            state.user.clearFailedLogins = cb =>
                setImmediate(() => {
                    state.user.userId = 99;
                    return cb(null);
                });
            const err = await new Promise(resolve =>
                loginFactor2_OTP(state.client, token, resolve)
            );
            assert.ok(err, 'refused');
            assert.notEqual(state.user.isAuthenticated(), true);
            assert.equal(loginsRecorded, 0);
        });

        it('a right code once the login completed: refused, not recorded again', async () => {
            const state = await pending();
            assert.ifError(await secondFactor(state.client));
            const again = await secondFactor(state.client);
            assert.ok(again, 'refused');
            assert.equal(loginsRecorded, 1);
            assert.equal(state.user.isAuthenticated(), true);
            assert.equal(
                state.client.sessionFailedFactor2Attempts,
                undefined,
                'not counted'
            );
        });
    });
});

//
//  The same refusal with the real password check (User.authenticateFactor1()
//  on an in-memory user database), which fills in the User from the stored
//  account: the refused account's theme id, groups and the rest do not stay
//  on the client's User; only the theme id it had before the login does.
//
describe('userLogin() with the real password check: a refused login keeps nothing of the account (#1252)', function () {
    this.timeout(15000);

    const Database = require('better-sqlite3');
    const configModule = require('../core/config.js');
    const configDefault = require('../core/config_default.js');
    const dbModule = require('../core/database.js');

    const FreshPaths = ['../core/user_group.js', '../core/user.js'].map(p =>
        require.resolve(p)
    );
    const loginModulePath = require.resolve('../core/user_login.js');
    const connections = [];
    const Password = 'right-pass';

    let saved;
    let previousConfig;
    let db;
    let FreshUser;
    let userLogin;
    let account;

    before(done => {
        previousConfig = configModule._pushTestConfig(
            Object.assign(configDefault(), {
                debug: { assertsEnabled: false },
            })
        );
        const config = configModule.get();
        config.users.failedLogin.disconnect = 0;
        config.users.failedLogin.lockAccount = 0;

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
        };
        dbModule.dbs.user = db;
        FreshPaths.forEach(p => delete require.cache[p]);
        require(FreshPaths[0]);
        FreshUser = require(FreshPaths[1]);

        const noop = () => {};
        const stat = (...args) => {
            const cb = args[args.length - 1];
            if ('function' === typeof cb) {
                return cb(null);
            }
        };
        userLogin = loadWithStubs(loginModulePath, {
            './theme.js': {
                setClientTheme: setTheme,
            },
            './client_connections.js': { clientConnections: connections },
            './logger.js': { log: { child: fields => makeLog(fields) } },
            './events.js': {
                getSystemEvents: () => ({ UserLogin: 'user login' }),
                emit: noop,
            },
            './message_area.js': {
                getMessageConferenceByTag: () => ({}),
                getMessageAreaByTag: () => ({}),
                getSuitableMessageConfAndAreaTags: () => [],
            },
            './file_base_area.js': {
                getFileAreaByTag: () => ({}),
                getDefaultFileAreaTag: () => '',
            },
            './stat_log.js': {
                setUserStat: stat,
                incrementUserStat: stat,
                incrementSystemStat: stat,
                incrementNonPersistentSystemStat: stat,
                setNonPersistentSystemStat: stat,
                appendSystemLogEntry: stat,
                now: new Date().toISOString(),
                KeepType: { Max: 'max' },
            },
        }).userLogin;

        FreshUser.generatePasswordDerivedKeyAndSalt(Password, (err, info) => {
            if (err) {
                return done(err);
            }
            const username = 'refused_user';
            const userId = Number(
                db.prepare('INSERT INTO user (user_name) VALUES (?)').run(username)
                    .lastInsertRowid
            );
            const stmt = db.prepare(
                'INSERT INTO user_property (user_id, prop_name, prop_value) VALUES (?, ?, ?)'
            );
            Object.entries({
                [UserProps.AccountStatus]: String(FreshUser.AccountStatus.active),
                [UserProps.PassPbkdf2Salt]: info.salt,
                [UserProps.PassPbkdf2Dk]: info.dk,
                [UserProps.PassHashParams]: JSON.stringify(FreshUser.PBKDF2),
                [UserProps.ThemeId]: UserThemeId,
            }).forEach(([name, value]) => stmt.run(userId, name, value));
            db.prepare(
                'INSERT INTO user_group_member (group_name, user_id) VALUES (?, ?)'
            ).run('users', userId);
            account = { userId, username };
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
        configModule._popTestConfig(previousConfig);
        db.close();
    });

    it('already logged in: the User is nobody, with only the pre-login theme id', async () => {
        const client = {
            clientEnded: false,
            log: makeLog({ nodeId: 1, sessionId: 'session-1' }),
            session: { uniqueId: 'session-1' },
            remoteAddress: '192.0.2.21',
            friendlyRemoteAddress: () => '192.0.2.21',
        };
        withThemeAccessor(client);
        const user = new FreshUser();
        user.properties[UserProps.ThemeId] = PreLoginThemeId;
        client.user = user;
        client.acs = new ACS({ client, user });

        connections.length = 0;
        connections.push({ node: 2, user: { userId: account.userId } });

        //  the password checks out: the User is filled in from the account
        let filledIn;
        const authenticateFactor1 = user.authenticateFactor1;
        user.authenticateFactor1 = (authInfo, cb) =>
            authenticateFactor1.call(user, authInfo, err => {
                filledIn = {
                    userId: user.userId,
                    themeId: user.properties[UserProps.ThemeId],
                    groups: user.groups.slice(),
                };
                return cb(err);
            });

        const err = await new Promise(resolve =>
            userLogin(client, account.username, Password, resolve)
        );
        assert.equal(err.reasonCode, ErrorReasons.AlreadyLoggedIn);
        assert.deepEqual(filledIn, {
            userId: account.userId,
            themeId: UserThemeId,
            groups: ['users'],
        });

        assert.equal(client.user, user, 'the same User');
        assert.equal(client.acs.subject.user, user, 'the ACS on that User');
        assert.equal(user.userId, 0);
        assert.equal(user.username, '');
        assert.equal(user.isAuthenticated(), false);
        assert.deepEqual(user.groups, []);
        assert.deepEqual(user.properties, { [UserProps.ThemeId]: PreLoginThemeId });
        assert.equal(client.currentTheme.info.themeId, PreLoginThemeId);
    });
});
