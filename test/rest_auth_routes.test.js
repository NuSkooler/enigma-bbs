'use strict';

const { strict: assert } = require('assert');
const Database = require('better-sqlite3');
const { EventEmitter } = require('events');
const configModule = require('../core/config');
const { applyUserSchema, applySystemSchema } = require('./helpers/rest_auth_schema');

const dbModule = require('../core/database');
const { Errors } = require('../core/enig_error');

const API_BASE = '/_enig/api/v1';
const AUTH_PATH = `${API_BASE}/auth`;
const LEGACY_PATH = `${AUTH_PATH}/refresh`;

// A small cookie jar implementing RFC 6265 path matching. Fixtures never
// contain real credentials. Route handlers use the real token store in an
// in-memory database; only login account authentication is stubbed.
class CookieJar {
    constructor() {
        this.cookies = new Map();
    }

    apply(resp) {
        const cookies = resp.headers['Set-Cookie'] || [];
        for (const header of Array.isArray(cookies) ? cookies : [cookies]) {
            const [pair, ...attributes] = header.split('; ');
            const separator = pair.indexOf('=');
            const name = pair.slice(0, separator);
            const value = pair.slice(separator + 1);
            const path = attributes.find(a => a.startsWith('Path=')).slice(5);
            const key = `${name}:${path}`;
            if (attributes.includes('Max-Age=0')) {
                this.cookies.delete(key);
            } else {
                this.cookies.set(key, { name, value, path });
            }
        }
    }

    header(requestPath) {
        return [...this.cookies.values()]
            .filter(
                cookie =>
                    requestPath === cookie.path ||
                    (requestPath.startsWith(cookie.path) &&
                        (cookie.path.endsWith('/') ||
                            requestPath[cookie.path.length] === '/'))
            )
            .sort((a, b) => b.path.length - a.path.length)
            .map(cookie => `${cookie.name}=${cookie.value}`)
            .join('; ');
    }
}

let auth;
let User;
let userDb;
let testUserId;

function makeRoutes(webServerOverrides = {}) {
    const routes = [];
    const errors = [];
    const warnings = [];
    require('../core/rest/routes/auth').register(
        {
            addRoute(route) {
                routes.push(route);
            },
            checkRateLimit() {
                return true;
            },
            getClientAddress(req) {
                return req.socket && req.socket.remoteAddress;
            },
            ...webServerOverrides,
        },
        {
            info() {},
            warn(...args) {
                warnings.push(args);
            },
            error(...args) {
                errors.push(args);
            },
        }
    );
    const jar = new CookieJar();
    return {
        jar,
        errors,
        warnings,
        tokens: {
            get size() {
                return userDb
                    .prepare(
                        'SELECT count(*) AS count FROM api_refresh_tokens WHERE revoked = 0'
                    )
                    .get().count;
            },
        },
        failRevocation() {
            userDb.exec(`CREATE TRIGGER fail_revocation BEFORE UPDATE ON api_refresh_tokens
                BEGIN SELECT RAISE(ABORT, 'Fixture storage failure'); END`);
        },
        request(action, body = { username: 'fixture', password: 'fixture' }) {
            return new Promise((resolve, reject) => {
                const url = `${AUTH_PATH}/${action}`;
                const resp = {
                    headers: {},
                    setHeader(name, value) {
                        this.headers[name] = value;
                    },
                    writeHead(status, headers) {
                        this.status = status;
                        Object.assign(this.headers, headers);
                    },
                    end(body) {
                        this.body = body;
                        jar.apply(this);
                        resolve(this);
                    },
                };
                const req = new EventEmitter();
                req.url = url;
                req.headers = { cookie: jar.header(url) };
                try {
                    routes.find(r => r.path.test(url)).handler(req, resp);
                    req.emit('data', JSON.stringify(body));
                    req.emit('end');
                } catch (err) {
                    reject(err);
                }
            });
        },
        seedLegacy() {
            auth.issueTokenPair(testUserId, 'fixture', [], (err, tokens) => {
                assert.ifError(err);
                jar.apply({
                    headers: {
                        'Set-Cookie': `enigma_refresh=${tokens.refreshToken}; Path=${LEGACY_PATH}`,
                    },
                });
            });
        },
    };
}

describe('REST auth routes: refresh cookie lifecycle', () => {
    let originalUserDb, originalSystemDb, originalFactor1, originalConfig;

    beforeEach(() => {
        originalConfig = configModule._pushTestConfig({
            debug: { assertsEnabled: false },
        });
        originalUserDb = dbModule.dbs.user;
        originalSystemDb = dbModule.dbs.system;
        userDb = new Database(':memory:');
        userDb.pragma('foreign_keys = ON');
        dbModule.dbs.user = userDb;
        dbModule.dbs.system = new Database(':memory:');
        applyUserSchema(userDb);
        applySystemSchema(dbModule.dbs.system);
        testUserId = userDb
            .prepare("INSERT INTO user (user_name) VALUES ('fixture')")
            .run().lastInsertRowid;
        userDb
            .prepare(
                "INSERT INTO user_property (user_id, prop_name, prop_value) VALUES (?, 'account_status', '2')"
            )
            .run(testUserId);
        for (const path of [
            '../core/user_group',
            '../core/user',
            '../core/user_login',
            '../core/user_2fa_otp',
            '../core/rest/auth',
            '../core/rest/routes/auth',
            '../core/rest/util',
        ]) {
            delete require.cache[require.resolve(path)];
        }
        auth = require('../core/rest/auth');
        User = require('../core/user');
        //  the login route checks with a new User: its check stands in
        originalFactor1 = User.prototype.authenticateFactor1;
        User.prototype.authenticateFactor1 = function (_info, next) {
            this.userId = testUserId;
            this.username = 'fixture';
            this.groups = [];
            this.authenticated = true;
            next(null);
        };
    });

    afterEach(() => {
        configModule._popTestConfig(originalConfig);
        if (User) User.prototype.authenticateFactor1 = originalFactor1;
        if (userDb?.open) userDb.close();
        if (dbModule.dbs.system !== originalSystemDb) dbModule.dbs.system.close();
        dbModule.dbs.user = originalUserDb;
        dbModule.dbs.system = originalSystemDb;
        for (const path of [
            '../core/user_group',
            '../core/user',
            '../core/user_login',
            '../core/user_2fa_otp',
            '../core/rest/auth',
            '../core/rest/routes/auth',
            '../core/rest/util',
        ]) {
            delete require.cache[require.resolve(path)];
        }
    });
    it('checks the password with the client address the web server works out (#1224)', async () => {
        const ctx = makeRoutes({ getClientAddress: () => '198.51.100.7' });
        let info;
        User.prototype.authenticateFactor1 = (authInfo, next) => {
            info = authInfo;
            next(Errors.Busy('busy'));
        };
        const resp = await ctx.request('login');
        assert.equal(info.remoteAddress, '198.51.100.7');
        assert.equal(info.isCallerGone(), false);
        assert.equal(resp.status, 401, 'Busy is answered as any failed login');
    });

    //
    //  The real check, on the real lookup (#1224): an unknown name is not
    //  answered before the per-address wait, nor without spending a token.
    //
    it('answers an unknown name as a wrong password, wait and budget alike (#1224)', async () => {
        const LoginLimiter = require('../core/login_limiter');
        const configDefault = require('../core/config_default');
        Object.assign(configModule.get(), { users: configDefault().users });
        configModule.get().users.failedLogin.perAddress = 2;
        User.prototype.authenticateFactor1 = originalFactor1;

        const info = await new Promise((resolve, reject) =>
            User.generatePasswordDerivedKeyAndSalt('right-pass', (err, i) =>
                err ? reject(err) : resolve(i)
            )
        );
        const stmt = userDb.prepare(
            'INSERT INTO user_property (user_id, prop_name, prop_value) VALUES (?, ?, ?)'
        );
        stmt.run(testUserId, 'pw_pbkdf2_salt', info.salt);
        stmt.run(testUserId, 'pw_pbkdf2_dk', info.dk);
        stmt.run(testUserId, 'pw_hash_params', JSON.stringify(User.PBKDF2));

        const waits = [];
        LoginLimiter._reset();
        LoginLimiter._setTimer((fn, ms) => {
            waits.push(ms);
            return setImmediate(fn);
        });
        try {
            const run = async (username, address) => {
                waits.length = 0;
                const ctx = makeRoutes({ getClientAddress: () => address });
                const statuses = [];
                for (let i = 0; i < 4; ++i) {
                    statuses.push(
                        (await ctx.request('login', { username, password: 'wrong' }))
                            .status
                    );
                }
                const entry = LoginLimiter._state().entries.get(address);
                //  to the hundredth: the real clock refills a little meanwhile
                const tokens = entry && Math.round(entry.tokens * 100) / 100;
                return { statuses, waits: waits.slice(), tokens };
            };
            const real = await run('fixture', '203.0.113.60');
            const unknown = await run('nobody-by-this-name', '203.0.113.61');
            assert.deepEqual(real.statuses, [401, 401, 401, 401]);
            assert.deepEqual(real.waits, [1000, 2000]);
            assert.equal(real.tokens, -2);
            assert.deepEqual(unknown, real);

            //  and the right password still logs in
            const ok = await makeRoutes({
                getClientAddress: () => '203.0.113.62',
            }).request('login', { username: 'fixture', password: 'right-pass' });
            assert.equal(ok.status, 200);
        } finally {
            LoginLimiter._setTimer(null);
            LoginLimiter._reset();
        }
    });

    //
    //  A right password for an account with a second factor is not a login
    //  yet (it gets a challenge for the code, see the 2FA tests below), so it
    //  costs what a wrong one does: the token comes back only for a login
    //  answered 200 (#1224).
    //
    it('gives the token back for a 200 only, not for a 2FA account’s right password', async () => {
        const LoginLimiter = require('../core/login_limiter');
        const configDefault = require('../core/config_default');
        Object.assign(configModule.get(), { users: configDefault().users });
        configModule.get().users.failedLogin.perAddress = 2;
        User.prototype.authenticateFactor1 = originalFactor1;

        const info = await new Promise((resolve, reject) =>
            User.generatePasswordDerivedKeyAndSalt('right-pass', (err, i) =>
                err ? reject(err) : resolve(i)
            )
        );
        const otpUserId = userDb
            .prepare("INSERT INTO user (user_name) VALUES ('otpuser')")
            .run().lastInsertRowid;
        const stmt = userDb.prepare(
            'INSERT INTO user_property (user_id, prop_name, prop_value) VALUES (?, ?, ?)'
        );
        for (const id of [testUserId, otpUserId]) {
            stmt.run(id, 'pw_pbkdf2_salt', info.salt);
            stmt.run(id, 'pw_pbkdf2_dk', info.dk);
            stmt.run(id, 'pw_hash_params', JSON.stringify(User.PBKDF2));
        }
        stmt.run(otpUserId, 'account_status', '2');
        stmt.run(otpUserId, 'auth_factor2_otp', 'googleAuth');

        LoginLimiter._reset();
        try {
            const attempt = async (username, password, address) => {
                const resp = await makeRoutes({
                    getClientAddress: () => address,
                }).request('login', { username, password });
                const entry = LoginLimiter._state().entries.get(address);
                return {
                    status: resp.status,
                    tokens: entry ? Math.round(entry.tokens * 100) / 100 : 'full',
                };
            };
            const otpRight = await attempt('otpuser', 'right-pass', '203.0.113.80');
            const otpWrong = await attempt('otpuser', 'wrong', '203.0.113.81');
            assert.deepEqual(otpRight, { status: 401, tokens: 1 });
            assert.deepEqual(otpRight, otpWrong);
            assert.deepEqual(await attempt('fixture', 'right-pass', '203.0.113.82'), {
                status: 200,
                tokens: 'full',
            });
        } finally {
            LoginLimiter._reset();
        }
    });

    it('refuses a login whose user name or password is not a string', async () => {
        const ctx = makeRoutes();
        let looked = false;
        User.prototype.authenticateFactor1 = () => (looked = true);
        for (const body of [
            { username: 'fixture', password: { old: 'a', new: 'b' } },
            { username: 'fixture', password: ['fixture'] },
            { username: { $ne: 1 }, password: 'fixture' },
        ]) {
            assert.equal((await ctx.request('login', body)).status, 400);
        }
        assert.equal(looked, false, 'no login was attempted');
    });

    it('revokes and clears the login session on logout', async () => {
        const ctx = makeRoutes();
        assert.equal((await ctx.request('login')).status, 200);
        const logout = await ctx.request('logout');
        assert.equal(logout.status, 204);
        assert.equal(logout.body, undefined);
        assert.equal(ctx.tokens.size, 0);
        assert.equal(ctx.jar.cookies.size, 0);
    });

    it('revokes the rotated session on logout', async () => {
        const ctx = makeRoutes();
        await ctx.request('login');
        assert.equal((await ctx.request('refresh')).status, 200);
        const logout = await ctx.request('logout');
        assert.equal(logout.status, 204);
        assert.equal(logout.body, undefined);
        assert.equal(ctx.tokens.size, 0);
        assert.equal(ctx.jar.cookies.size, 0);
        assert.equal((await ctx.request('refresh')).status, 401);
    });

    it('migrates a legacy cookie on refresh and logs the new session out', async () => {
        const ctx = makeRoutes();
        ctx.seedLegacy();
        assert.equal((await ctx.request('refresh')).status, 200);
        assert.equal(ctx.jar.cookies.has(`enigma_refresh:${LEGACY_PATH}`), false);
        assert.equal(ctx.jar.cookies.has(`enigma_refresh:${AUTH_PATH}`), true);
        await ctx.request('logout');
        assert.equal(ctx.tokens.size, 0);
        assert.equal(ctx.jar.cookies.size, 0);
    });

    it('expires a legacy cookie when logging in again', async () => {
        const ctx = makeRoutes();
        ctx.seedLegacy();
        await ctx.request('login');
        assert.equal(ctx.jar.cookies.has(`enigma_refresh:${LEGACY_PATH}`), false);
        assert.equal(ctx.jar.cookies.size, 1);
    });

    it('clears both cookie paths on logout, including without a matching cookie', async () => {
        const ctx = makeRoutes();
        ctx.seedLegacy();
        const resp = await ctx.request('logout');
        assert.equal(resp.status, 204);
        assert.equal(ctx.jar.cookies.size, 0);
        assert.equal((await ctx.request('logout')).status, 204);
    });

    it('preserves HttpOnly, Secure and SameSite=Strict on issued and rotated cookies', async () => {
        const ctx = makeRoutes();
        for (const action of ['login', 'refresh']) {
            const value = (await ctx.request(action)).headers['Set-Cookie'];
            const headers = Array.isArray(value) ? value : [value];
            const issued = headers.find(header => !header.includes('Max-Age=0'));
            assert.ok(issued.includes(`Path=${AUTH_PATH};`));
            for (const attribute of [
                'HttpOnly',
                'Secure',
                'SameSite=Strict',
                'Expires=',
            ]) {
                assert.ok(issued.includes(attribute));
            }
        }
    });

    it('does not claim successful logout when token revocation fails', async () => {
        const ctx = makeRoutes();
        await ctx.request('login');
        ctx.failRevocation();
        const resp = await ctx.request('logout');
        assert.equal(resp.status, 500);
        assert.equal(JSON.parse(resp.body).detail, 'Failed to end session');
        assert.equal(resp.headers['Set-Cookie'], undefined);
        assert.equal(ctx.tokens.size, 1);
        assert.equal(ctx.jar.cookies.size, 1);
        const [fields, message] = ctx.errors[0];
        assert.equal(fields.err.message, 'Fixture storage failure');
        assert.equal(message, 'Failed to revoke refresh token');
    });
    describe('two-step login of a 2FA account', () => {
        let otp;
        let secret;
        let otpUserId;
        const BACKUP = 'bakid-gofus';

        const prop = name =>
            userDb
                .prepare(
                    'SELECT prop_value AS v FROM user_property WHERE user_id = ? AND prop_name = ?'
                )
                .get(otpUserId, name)?.v;

        const json = resp => JSON.parse(resp.body);

        //
        //  A code is valid for its 30 second time step only, and a test
        //  can spend a few seconds hashing passwords between making a code
        //  and the last use of it. Each test starts one second into a time
        //  step (the clock is shifted back, never forward, and still runs),
        //  so that it does not cross into the next step on a slow machine.
        //
        const realDateNow = Date.now;
        beforeEach(() => {
            const now = realDateNow();
            const offset = Math.floor(now / 30000) * 30000 + 1000 - now;
            Date.now = () => realDateNow() + offset;
        });

        afterEach(() => {
            Date.now = realDateNow;
        });

        beforeEach(async () => {
            const configDefault = require('../core/config_default');
            Object.assign(configModule.get(), {
                users: configDefault().users,
                general: { boardName: 'Fixture BBS' },
            });
            User.prototype.authenticateFactor1 = originalFactor1;
            otp = require('../core/user_2fa_otp').otpFromType('googleAuth');
            secret = otp.generateSecret();

            const info = await new Promise((resolve, reject) =>
                User.generatePasswordDerivedKeyAndSalt('right-pass', (err, i) =>
                    err ? reject(err) : resolve(i)
                )
            );
            otpUserId = userDb
                .prepare("INSERT INTO user (user_name) VALUES ('otpuser')")
                .run().lastInsertRowid;
            const stmt = userDb.prepare(
                'INSERT INTO user_property (user_id, prop_name, prop_value) VALUES (?, ?, ?)'
            );
            stmt.run(otpUserId, 'pw_pbkdf2_salt', info.salt);
            stmt.run(otpUserId, 'pw_pbkdf2_dk', info.dk);
            stmt.run(otpUserId, 'pw_hash_params', JSON.stringify(User.PBKDF2));
            stmt.run(otpUserId, 'account_status', '2');
            stmt.run(otpUserId, 'auth_factor2_otp', 'googleAuth');
            stmt.run(otpUserId, 'auth_factor2_otp_secret', secret);
            stmt.run(otpUserId, 'auth_factor2_otp_backup', JSON.stringify([BACKUP]));
        });

        const loginStep1 = ctx =>
            ctx.request('login', { username: 'otpuser', password: 'right-pass' });

        it('answers a right password with a challenge, and no session', async () => {
            const ctx = makeRoutes();
            const resp = await loginStep1(ctx);
            assert.equal(resp.status, 401);
            const body = json(resp);
            assert.equal(body.otpRequired, true);
            assert.equal(typeof body.challenge, 'string');
            assert.ok(body.challenge.length >= 40);
            assert.ok(body.expiresIn > 0 && body.expiresIn <= 300);
            assert.equal(body.accessToken, undefined);
            assert.equal(ctx.jar.cookies.size, 0);
            assert.equal(ctx.tokens.size, 0);
        });

        it('answers a wrong password as before: no challenge', async () => {
            const resp = await makeRoutes().request('login', {
                username: 'otpuser',
                password: 'wrong',
            });
            assert.equal(resp.status, 401);
            assert.equal(json(resp).otpRequired, undefined);
            assert.equal(json(resp).challenge, undefined);
            assert.equal(json(resp).detail, 'Invalid credentials');
        });

        it('logs in with the challenge and a right code, once', async () => {
            const ctx = makeRoutes();
            const { challenge } = json(await loginStep1(ctx));
            const resp = await ctx.request('login/otp', {
                challenge,
                otp: otp.generate(secret),
            });
            assert.equal(resp.status, 200);
            assert.equal(json(resp).tokenType, 'Bearer');
            assert.ok(json(resp).accessToken);
            assert.equal(ctx.tokens.size, 1);
            assert.equal(ctx.jar.cookies.size, 1);

            //  used: the same challenge again is refused
            const again = await ctx.request('login/otp', {
                challenge,
                otp: otp.generate(secret),
            });
            assert.equal(again.status, 401);
            assert.equal(json(again).otpRequired, undefined);
            assert.equal(ctx.tokens.size, 1);
        });

        //
        //  RFC 6238 section 5.2: a time-based code is good once, not for
        //  the rest of its time step (#1346)
        //
        it('takes a right code once: a second login with it is refused and counted', async () => {
            const code = otp.generate(secret);
            const stepBefore = Math.floor(Date.now() / 30000);

            const first = makeRoutes();
            let { challenge } = json(await loginStep1(first));
            const ok = await first.request('login/otp', { challenge, otp: code });
            assert.equal(ok.status, 200);
            const stored = Number(prop('auth_factor2_otp_last_step'));
            assert.ok(stored >= stepBefore && stored <= Math.floor(Date.now() / 30000));

            //  another login, with the password again and the same code
            const second = makeRoutes();
            ({ challenge } = json(await loginStep1(second)));
            const replay = await second.request('login/otp', { challenge, otp: code });
            assert.equal(replay.status, 401);
            assert.equal(json(replay).otpRequired, true, 'a wrong code, with tries left');
            //  the caller has the password: it is told the code was used
            assert.equal(
                json(replay).detail,
                'That code was already used; wait for the next one'
            );
            assert.equal(json(replay).accessToken, undefined);
            assert.equal(prop('failed_login_attempts'), '1');
        });

        it('takes the code of a later time step after an earlier one', async () => {
            const realNow = Date.now;
            try {
                const ctx = makeRoutes();
                let { challenge } = json(await loginStep1(ctx));
                let resp = await ctx.request('login/otp', {
                    challenge,
                    otp: otp.generate(secret),
                });
                assert.equal(resp.status, 200);
                const firstStep = Number(prop('auth_factor2_otp_last_step'));

                Date.now = () => realNow() + 30000;
                ({ challenge } = json(await loginStep1(ctx)));
                resp = await ctx.request('login/otp', {
                    challenge,
                    otp: otp.generate(secret),
                });
                assert.equal(resp.status, 200);
                assert.equal(Number(prop('auth_factor2_otp_last_step')), firstStep + 1);
            } finally {
                Date.now = realNow;
            }
        });

        it('User.claimTotpTimeStep(): only a later step than the last one is taken', () => {
            assert.equal(User.claimTotpTimeStep(otpUserId, 100), true);
            assert.equal(User.claimTotpTimeStep(otpUserId, 100), false);
            assert.equal(User.claimTotpTimeStep(otpUserId, 99), false);
            assert.equal(User.claimTotpTimeStep(otpUserId, 101), true);
            assert.equal(prop('auth_factor2_otp_last_step'), '101');
            //  compared as numbers: as text, "999" would come after "1000"
            assert.equal(User.claimTotpTimeStep(otpUserId, 1000), true);
            assert.equal(User.claimTotpTimeStep(otpUserId, 999), false);
            assert.equal(User.loadTotpTimeStep(otpUserId), 1000);
        });

        it('User.claimTotpTimeStep(): a stored NULL is no step, not a lock on every code', () => {
            userDb
                .prepare(
                    "INSERT INTO user_property (user_id, prop_name, prop_value) VALUES (?, 'auth_factor2_otp_last_step', NULL)"
                )
                .run(otpUserId);
            assert.equal(User.loadTotpTimeStep(otpUserId), null);
            assert.equal(User.claimTotpTimeStep(otpUserId, 5), true);
            assert.equal(prop('auth_factor2_otp_last_step'), '5');
        });

        it('says a wrong code is wrong, not used', async () => {
            const ctx = makeRoutes();
            const { challenge } = json(await loginStep1(ctx));
            const resp = await ctx.request('login/otp', { challenge, otp: '000000' });
            assert.equal(resp.status, 401);
            assert.equal(json(resp).detail, 'Invalid one-time password');
        });

        //
        //  The clock ran fast when a code was accepted, and was set back
        //  since: every right code is for a step before the one stored.
        //  Refused, but not counted, or nine of them lock the account.
        //
        it('refuses a right code while the last step is ahead of the clock, without counting it', async () => {
            const ahead = Math.floor(Date.now() / 30000) + 120; //  an hour ahead
            userDb
                .prepare(
                    "INSERT INTO user_property (user_id, prop_name, prop_value) VALUES (?, 'auth_factor2_otp_last_step', ?)"
                )
                .run(otpUserId, String(ahead));
            const failedBefore = prop('failed_login_attempts');

            const ctx = makeRoutes();
            let { challenge } = json(await loginStep1(ctx));
            for (let i = 0; i < 10; i++) {
                const resp = await ctx.request('login/otp', {
                    challenge,
                    otp: otp.generate(secret),
                });
                assert.equal(resp.status, 401);
                assert.equal(json(resp).accessToken, undefined);
                if (!json(resp).otpRequired) {
                    //  the challenge's own tries are used up: a new one
                    ({ challenge } = json(await loginStep1(ctx)));
                } else {
                    challenge = json(resp).challenge;
                }
            }
            assert.equal(prop('failed_login_attempts'), failedBefore, 'not counted');
            assert.equal(prop('account_status'), '2', 'not locked');
            assert.equal(prop('auth_factor2_otp_last_step'), String(ahead));
            assert.ok(
                ctx.warnings.some(([, msg]) => /ahead of the server clock/.test(msg)),
                'the sysop is told why'
            );

            //  a backup code still logs in
            ({ challenge } = json(await loginStep1(ctx)));
            const ok = await ctx.request('login/otp', { challenge, otp: BACKUP });
            assert.equal(ok.status, 200);
        });

        it('counts a used code as before when the last step is not ahead of the clock', async () => {
            const now = Math.floor(Date.now() / 30000);
            userDb
                .prepare(
                    "INSERT INTO user_property (user_id, prop_name, prop_value) VALUES (?, 'auth_factor2_otp_last_step', ?)"
                )
                .run(otpUserId, String(now));
            const ctx = makeRoutes();
            const { challenge } = json(await loginStep1(ctx));
            const resp = await ctx.request('login/otp', {
                challenge,
                otp: otp.generate(secret),
            });
            assert.equal(resp.status, 401);
            assert.equal(prop('failed_login_attempts'), '1');
        });

        //
        //  The 2FA registration page: the code that confirms the new secret
        //  is used, and a step kept for an old secret goes (#1346)
        //
        describe('2FA registration page', () => {
            let registerModule;
            let listening;
            let originalGetServer;

            beforeEach(() => {
                listening = require('../core/listening_server.js');
                originalGetServer = listening.getServer;
                listening.getServer = () => ({
                    instance: {
                        checkRateLimit: () => true,
                        //  the stock page, filled in by the module
                        routeTemplateFilePage: (tpl, fill, resp) =>
                            fill(
                                require('fs').readFileSync(
                                    require('path').join(
                                        __dirname,
                                        '../www/otp_register.template.html'
                                    ),
                                    'utf8'
                                ),
                                (err, page) => resp.end(page)
                            ),
                        accessDenied: resp => {
                            resp.statusCode = 401;
                            resp.end('');
                        },
                        respondWithError: (resp, code) => {
                            resp.statusCode = code;
                            resp.end('');
                        },
                    },
                });
                for (const path of [
                    '../core/web_util.js', //  holds the config getter it was loaded with
                    '../core/user_temp_token.js',
                    '../core/user_2fa_otp_web_register.js',
                ]) {
                    delete require.cache[require.resolve(path)];
                }
                registerModule = require('../core/user_2fa_otp_web_register.js');
            });

            afterEach(() => {
                listening.getServer = originalGetServer;
                delete require.cache[
                    require.resolve('../core/user_2fa_otp_web_register.js')
                ];
            });

            const post = (fields, token) =>
                new Promise(resolve => {
                    userDb
                        .prepare(
                            "INSERT OR REPLACE INTO user_temporary_token (user_id, token, token_type, timestamp) VALUES (?, ?, 'auth_factor2_otp_register', datetime('now'))"
                        )
                        .run(otpUserId, token);
                    const { Readable } = require('stream');
                    const req = Readable.from([
                        Buffer.from(
                            require('querystring').stringify({ token, ...fields })
                        ),
                    ]);
                    req.headers = {};
                    req.socket = { remoteAddress: '127.0.0.1' };
                    const resp = {
                        statusCode: 200,
                        writeHead(code) {
                            this.statusCode = code;
                        },
                        setHeader() {},
                        end(body) {
                            resolve({
                                status: this.statusCode,
                                body: String(body || ''),
                            });
                        },
                    };
                    registerModule.routeRegisterPost(req, resp);
                });

            const get = (otpType, token) =>
                new Promise(resolve => {
                    userDb
                        .prepare(
                            "INSERT OR REPLACE INTO user_temporary_token (user_id, token, token_type, timestamp) VALUES (?, ?, 'auth_factor2_otp_register', datetime('now'))"
                        )
                        .run(otpUserId, token);
                    const req = {
                        url: `/_enig/2fa/enable_2fa_otp?token=${token}&otpType=${otpType}`,
                        headers: {},
                        socket: { remoteAddress: '127.0.0.1' },
                    };
                    const resp = {
                        statusCode: 200,
                        setHeader() {},
                        end(body) {
                            resolve({
                                status: this.statusCode,
                                body: String(body || ''),
                            });
                        },
                    };
                    registerModule.routeRegisterGet(req, resp);
                });

            it("stores the confirming code's step: it cannot also log in", async () => {
                const newSecret = otp.generateSecret();
                const code = otp.generate(newSecret);
                const stepBefore = Math.floor(Date.now() / 30000);
                const reg = await post(
                    { otpType: 'googleAuth', otp: code, secret: newSecret },
                    'f00d'
                );
                assert.equal(reg.status, 200);
                assert.equal(prop('auth_factor2_otp_secret'), newSecret);
                const stored = Number(prop('auth_factor2_otp_last_step'));
                assert.ok(
                    stored >= stepBefore && stored <= Math.floor(Date.now() / 30000)
                );

                const ctx = makeRoutes();
                const { challenge } = json(await loginStep1(ctx));
                const replay = await ctx.request('login/otp', { challenge, otp: code });
                assert.equal(replay.status, 401);
                assert.equal(json(replay).accessToken, undefined);
            });

            //
            //  #1368: the page shows the secret as an app takes it (base32),
            //  and the form still posts, and the board stores, the raw one
            //
            it('shows the base32 secret and posts the raw one for a TOTP/HOTP enrollment', async () => {
                const conf = configModule.get();
                const contentServersBefore = conf.contentServers;
                conf.contentServers = { web: { overrideUrlPrefix: 'http://bbs.test' } };
                try {
                    for (const type of ['rfc6238_TOTP', 'rfc4266_HOTP', 'googleAuth']) {
                        const page = (await get(type, 'p4ge' + type.length)).body;
                        const shown = /<b>([^<]*)<\/b>/.exec(page)[1];
                        const posted = /value="([^"]*)" name="secret"/.exec(page)[1];
                        assert.match(shown, /^[A-Z2-7]+$/, `${type} shows base32`);
                        assert.ok(!page.includes('%SECRET'), 'no token left unreplaced');
                        if ('googleAuth' === type) {
                            assert.equal(shown, posted);
                        } else {
                            assert.notEqual(shown, posted);
                            assert.equal(
                                shown,
                                require('../core/user_2fa_otp').base32Encode(
                                    Buffer.from(posted, 'ascii')
                                )
                            );
                        }
                        assert.match(page, /<img src="data:image/);
                    }

                    //  what the form posts is what is stored and checked
                    const hotp =
                        require('../core/user_2fa_otp').otpFromType('rfc4266_HOTP');
                    const newSecret = 'counter-based-secret-0123456789ab';
                    const reg = await post(
                        {
                            otpType: 'rfc4266_HOTP',
                            otp: hotp.generate(newSecret, 0),
                            secret: newSecret,
                        },
                        'ba5e32'
                    );
                    assert.equal(reg.status, 200);
                    assert.equal(prop('auth_factor2_otp_secret'), newSecret);
                } finally {
                    conf.contentServers = contentServersBefore;
                }
            });

            it('logs in an enrollment made before #1368 (raw secret stored) with an app code', async () => {
                const stored = 'oldEnrollmentSecret0123456789AbC';
                const key = Buffer.from(stored, 'ascii');
                const crypto = require('crypto');
                const msg = Buffer.alloc(8);
                msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
                const h = crypto.createHmac('sha256', key).update(msg).digest();
                const off = h[h.length - 1] & 0xf;
                const code = String(
                    (((h[off] & 0x7f) << 24) |
                        (h[off + 1] << 16) |
                        (h[off + 2] << 8) |
                        h[off + 3]) %
                        1000000
                ).padStart(6, '0');
                userDb
                    .prepare(
                        "UPDATE user_property SET prop_value = ? WHERE user_id = ? AND prop_name = 'auth_factor2_otp_secret'"
                    )
                    .run(stored, otpUserId);
                userDb
                    .prepare(
                        "UPDATE user_property SET prop_value = 'rfc6238_TOTP' WHERE user_id = ? AND prop_name = 'auth_factor2_otp'"
                    )
                    .run(otpUserId);

                const ctx = makeRoutes();
                const { challenge } = json(await loginStep1(ctx));
                const ok = await ctx.request('login/otp', { challenge, otp: code });
                assert.equal(ok.status, 200);
                assert.ok(json(ok).accessToken);
            });

            it('replaces a step kept for the old secret, even a later one', async () => {
                const ahead = Math.floor(Date.now() / 30000) + 120;
                userDb
                    .prepare(
                        "INSERT INTO user_property (user_id, prop_name, prop_value) VALUES (?, 'auth_factor2_otp_last_step', ?)"
                    )
                    .run(otpUserId, String(ahead));
                const newSecret = otp.generateSecret();
                const reg = await post(
                    {
                        otpType: 'googleAuth',
                        otp: otp.generate(newSecret),
                        secret: newSecret,
                    },
                    'beef'
                );
                assert.equal(reg.status, 200);
                assert.ok(Number(prop('auth_factor2_otp_last_step')) < ahead);
            });

            it('confirms a counter-based (HOTP) secret, and expects the code after it', async () => {
                const hotp = require('../core/user_2fa_otp').otpFromType('rfc4266_HOTP');
                const newSecret = 'counter-based-secret-0123456789ab';
                userDb
                    .prepare(
                        "INSERT INTO user_property (user_id, prop_name, prop_value) VALUES (?, 'auth_factor2_otp_last_step', '12345')"
                    )
                    .run(otpUserId);

                //  the authenticator was pressed once before, to look
                const reg = await post(
                    {
                        otpType: 'rfc4266_HOTP',
                        otp: hotp.generate(newSecret, 1),
                        secret: newSecret,
                    },
                    'a11ce'
                );
                assert.equal(reg.status, 200);
                assert.equal(prop('auth_factor2_otp'), 'rfc4266_HOTP');
                assert.equal(prop('auth_factor2_otp_counter'), '2');
                assert.equal(prop('auth_factor2_otp_last_step'), undefined);

                const ctx = makeRoutes();
                let { challenge } = json(await loginStep1(ctx));
                const used = await ctx.request('login/otp', {
                    challenge,
                    otp: hotp.generate(newSecret, 1),
                });
                assert.equal(used.status, 401);
                ({ challenge } = json(await loginStep1(ctx)));
                const ok = await ctx.request('login/otp', {
                    challenge,
                    otp: hotp.generate(newSecret, 2),
                });
                assert.equal(ok.status, 200);
            });

            it('confirms a counter-based (HOTP) secret on the code for counter 0, and expects 1', async () => {
                const hotp = require('../core/user_2fa_otp').otpFromType('rfc4266_HOTP');
                const newSecret = 'counter-based-secret-0123456789ab';
                const reg = await post(
                    {
                        otpType: 'rfc4266_HOTP',
                        otp: hotp.generate(newSecret, 0),
                        secret: newSecret,
                    },
                    'a11c0'
                );
                assert.equal(reg.status, 200);
                assert.equal(prop('auth_factor2_otp_counter'), '1');

                //  the code just confirmed is used, the next one is not
                const ctx = makeRoutes();
                let { challenge } = json(await loginStep1(ctx));
                const used = await ctx.request('login/otp', {
                    challenge,
                    otp: hotp.generate(newSecret, 0),
                });
                assert.equal(used.status, 401);
                ({ challenge } = json(await loginStep1(ctx)));
                const ok = await ctx.request('login/otp', {
                    challenge,
                    otp: hotp.generate(newSecret, 1),
                });
                assert.equal(ok.status, 200);
            });

            it('drops a counter kept for an old secret when a time-based one is confirmed', async () => {
                userDb
                    .prepare(
                        "INSERT INTO user_property (user_id, prop_name, prop_value) VALUES (?, 'auth_factor2_otp_counter', '9')"
                    )
                    .run(otpUserId);
                const newSecret = otp.generateSecret();
                const reg = await post(
                    {
                        otpType: 'googleAuth',
                        otp: otp.generate(newSecret),
                        secret: newSecret,
                    },
                    'b0b'
                );
                assert.equal(reg.status, 200);
                assert.equal(prop('auth_factor2_otp_counter'), undefined);
            });

            //
            //  A type that is not one of the known ones (a name every object
            //  has, say) is refused, as a missing one is
            //
            for (const bogus of ['constructor', 'toString', 'valueOf', '__proto__']) {
                it(`refuses the unknown OTP type "${bogus}" on the page and the form`, async () => {
                    const newSecret = otp.generateSecret();
                    const reg = await post(
                        {
                            otpType: bogus,
                            otp: otp.generate(newSecret),
                            secret: newSecret,
                        },
                        'bad0'
                    );
                    assert.equal(reg.status, 400);
                    assert.equal(prop('auth_factor2_otp_secret'), secret);
                    assert.equal(prop('auth_factor2_otp'), 'googleAuth');

                    const page = await get(bogus, 'bad1');
                    assert.equal(page.status, 401);
                });
            }

            it('refuses a wrong confirming code and stores nothing', async () => {
                const newSecret = otp.generateSecret();
                const reg = await post(
                    { otpType: 'googleAuth', otp: '000000', secret: newSecret },
                    'cafe'
                );
                assert.notEqual(reg.status, 200);
                assert.equal(prop('auth_factor2_otp_secret'), secret);
                assert.equal(prop('auth_factor2_otp_last_step'), undefined);
            });
        });

        //
        //  Counter-based (HOTP) codes (#1356): each press of the authenticator
        //  makes the code for the next counter, so the server keeps the next
        //  counter it expects and looks a few ahead of it.
        //
        describe('counter-based (HOTP) codes', () => {
            let hotp;
            let hotpSecret;
            const { HotpLookAhead } = require('../core/user_2fa_otp');

            beforeEach(() => {
                hotp = require('../core/user_2fa_otp').otpFromType('rfc4266_HOTP');
                hotpSecret = require('crypto')
                    .randomBytes(64)
                    .toString('base64')
                    .substr(0, 32);
                userDb
                    .prepare(
                        "UPDATE user_property SET prop_value = ? WHERE user_id = ? AND prop_name = 'auth_factor2_otp'"
                    )
                    .run('rfc4266_HOTP', otpUserId);
                userDb
                    .prepare(
                        "UPDATE user_property SET prop_value = ? WHERE user_id = ? AND prop_name = 'auth_factor2_otp_secret'"
                    )
                    .run(hotpSecret, otpUserId);
            });

            const loginWith = async code => {
                const ctx = makeRoutes();
                const { challenge } = json(await loginStep1(ctx));
                return ctx.request('login/otp', { challenge, otp: code });
            };

            it('logs in with the first code, and expects the next one after it', async () => {
                const resp = await loginWith(hotp.generate(hotpSecret, 0));
                assert.equal(resp.status, 200);
                assert.ok(json(resp).accessToken);
                assert.equal(prop('auth_factor2_otp_counter'), '1');

                const next = await loginWith(hotp.generate(hotpSecret, 1));
                assert.equal(next.status, 200);
                assert.equal(prop('auth_factor2_otp_counter'), '2');
            });

            it('takes a code made a few presses ahead, and none before it from then on', async () => {
                const ahead = await loginWith(hotp.generate(hotpSecret, 3));
                assert.equal(ahead.status, 200);
                assert.equal(prop('auth_factor2_otp_counter'), '4');

                for (const skipped of [0, 2, 3]) {
                    const resp = await loginWith(hotp.generate(hotpSecret, skipped));
                    assert.equal(resp.status, 401, `counter ${skipped}`);
                    assert.equal(json(resp).accessToken, undefined);
                }
                assert.equal(prop('auth_factor2_otp_counter'), '4');
            });

            it('takes a code once: the same code again is refused and counted', async () => {
                const code = hotp.generate(hotpSecret, 0);
                assert.equal((await loginWith(code)).status, 200);

                const replay = await loginWith(code);
                assert.equal(replay.status, 401);
                assert.equal(
                    json(replay).otpRequired,
                    true,
                    'a wrong code, with tries left'
                );
                assert.equal(json(replay).accessToken, undefined);
                assert.equal(prop('failed_login_attempts'), '1');
            });

            it(`looks ${HotpLookAhead} counters ahead, and no further`, async () => {
                const tooFar = await loginWith(
                    hotp.generate(hotpSecret, HotpLookAhead + 1)
                );
                assert.equal(tooFar.status, 401);
                assert.equal(prop('auth_factor2_otp_counter'), undefined);

                const edge = await loginWith(hotp.generate(hotpSecret, HotpLookAhead));
                assert.equal(edge.status, 200);
                assert.equal(prop('auth_factor2_otp_counter'), String(HotpLookAhead + 1));
            });

            it('starts from the counter stored, and is not fooled by one that is not a number', async () => {
                userDb
                    .prepare(
                        "INSERT INTO user_property (user_id, prop_name, prop_value) VALUES (?, 'auth_factor2_otp_counter', ?)"
                    )
                    .run(otpUserId, '40');
                assert.equal(
                    (await loginWith(hotp.generate(hotpSecret, 39))).status,
                    401
                );
                assert.equal(
                    (await loginWith(hotp.generate(hotpSecret, 41))).status,
                    200
                );
                assert.equal(prop('auth_factor2_otp_counter'), '42');

                userDb
                    .prepare(
                        "UPDATE user_property SET prop_value = 'junk' WHERE user_id = ? AND prop_name = 'auth_factor2_otp_counter'"
                    )
                    .run(otpUserId);
                assert.equal(User.loadHotpCounter(otpUserId), 0);
                assert.equal((await loginWith(hotp.generate(hotpSecret, 0))).status, 200);
                assert.equal(prop('auth_factor2_otp_counter'), '1');
            });

            it('answers a code another login took first as used, counted, and leaves the counter', async () => {
                //  the counter is read as 0, then another login claims 5 before this one claims 1
                const realLoad = User.loadHotpCounter;
                User.loadHotpCounter = userId => {
                    const seen = realLoad.call(User, userId);
                    User.claimHotpCounter(userId, 5);
                    return seen;
                };
                let resp;
                try {
                    resp = await loginWith(hotp.generate(hotpSecret, 0));
                } finally {
                    User.loadHotpCounter = realLoad;
                }
                assert.equal(resp.status, 401);
                assert.equal(
                    json(resp).otpRequired,
                    true,
                    'a wrong code, with tries left'
                );
                //  a counter-based code has no next time step to wait for
                assert.equal(
                    json(resp).detail,
                    'That code was already used; use the next one from your authenticator'
                );
                assert.equal(json(resp).accessToken, undefined);
                assert.equal(prop('failed_login_attempts'), '1');
                assert.equal(prop('auth_factor2_otp_counter'), '5');
            });

            it('User.claimHotpCounter(): only a counter past the one stored is taken', () => {
                assert.equal(User.loadHotpCounter(otpUserId), 0);
                assert.equal(User.claimHotpCounter(otpUserId, 5), true);
                assert.equal(User.claimHotpCounter(otpUserId, 5), false);
                assert.equal(User.claimHotpCounter(otpUserId, 3), false);
                assert.equal(User.claimHotpCounter(otpUserId, 6), true);
                //  compared as numbers
                assert.equal(User.claimHotpCounter(otpUserId, 10), true);
                assert.equal(User.claimHotpCounter(otpUserId, 9), false);
                assert.equal(User.loadHotpCounter(otpUserId), 10);
            });

            it('leaves the time step alone, and a time-based login the counter', async () => {
                userDb
                    .prepare(
                        "INSERT INTO user_property (user_id, prop_name, prop_value) VALUES (?, 'auth_factor2_otp_last_step', '7')"
                    )
                    .run(otpUserId);
                assert.equal((await loginWith(hotp.generate(hotpSecret, 0))).status, 200);
                assert.equal(prop('auth_factor2_otp_last_step'), '7');
                assert.equal(prop('auth_factor2_otp_counter'), '1');

                //  and the other way: a time-based login leaves a counter alone
                const setProp = (name, value) =>
                    userDb
                        .prepare(
                            'UPDATE user_property SET prop_value = ? WHERE user_id = ? AND prop_name = ?'
                        )
                        .run(value, otpUserId, name);
                setProp('auth_factor2_otp', 'googleAuth');
                setProp('auth_factor2_otp_secret', secret);
                setProp('auth_factor2_otp_counter', '7');
                userDb
                    .prepare(
                        "DELETE FROM user_property WHERE user_id = ? AND prop_name = 'auth_factor2_otp_last_step'"
                    )
                    .run(otpUserId);
                assert.equal((await loginWith(otp.generate(secret))).status, 200);
                assert.equal(prop('auth_factor2_otp_counter'), '7');
                assert.ok(Number(prop('auth_factor2_otp_last_step')) > 0);
            });
        });

        it('refuses a login whose stored OTP type is not a known one', async () => {
            const setType = userDb.prepare(
                "UPDATE user_property SET prop_value = ? WHERE user_id = ? AND prop_name = 'auth_factor2_otp'"
            );
            const { prop_value: storedType } = userDb
                .prepare(
                    "SELECT prop_value FROM user_property WHERE user_id = ? AND prop_name = 'auth_factor2_otp'"
                )
                .get(otpUserId);
            setType.run('constructor', otpUserId);
            try {
                const ctx = makeRoutes();
                const step1 = await loginStep1(ctx);
                if (200 !== step1.status || !json(step1).challenge) {
                    assert.notEqual(step1.status, 200);
                    assert.equal(json(step1).accessToken, undefined);
                    return;
                }
                const resp = await ctx.request('login/otp', {
                    challenge: json(step1).challenge,
                    otp: otp.generate(secret),
                });
                assert.notEqual(resp.status, 200);
                assert.equal(json(resp).accessToken, undefined);
            } finally {
                setType.run(storedType, otpUserId);
            }
        });

        //
        //  Turning 2FA off, or enrolling again, drops what was kept for the
        //  old secret: the time step and the counter
        //
        describe('removing what is kept for a secret', () => {
            const keepSteps = () => {
                const stmt = userDb.prepare(
                    'INSERT INTO user_property (user_id, prop_name, prop_value) VALUES (?, ?, ?)'
                );
                stmt.run(otpUserId, 'auth_factor2_otp_last_step', '5');
                stmt.run(otpUserId, 'auth_factor2_otp_counter', '9');
            };

            const loadUser = () =>
                new Promise((resolve, reject) =>
                    User.getUser(otpUserId, (err, u) => (err ? reject(err) : resolve(u)))
                );

            //  runs oputil's "user ..." command with oputil's own startup stubbed out
            const runOputil = args =>
                new Promise(resolve => {
                    const common = require('../core/oputil/oputil_common.js');
                    const userPath = require.resolve('../core/oputil/oputil_user.js');
                    const realInit = common.initConfigAndDatabases;
                    const cached = require.cache[userPath];
                    common.initConfigAndDatabases = cb => cb(null);
                    delete require.cache[userPath];
                    const oputilUser = require(userPath);
                    common.initConfigAndDatabases = realInit;
                    require.cache[userPath] = cached;
                    if (!cached) {
                        delete require.cache[userPath];
                    }

                    const realInfo = console.info;
                    const realError = console.error;
                    const savedArgs = common.argv._;
                    const done = () => {
                        console.info = realInfo;
                        console.error = realError;
                        common.argv._ = savedArgs;
                        resolve();
                    };
                    console.info = line => {
                        if (/disabled for|Backup codes/.test(String(line))) {
                            done();
                        }
                    };
                    console.error = done;
                    common.argv._ = ['user', '2fa-otp', 'otpuser', ...args];
                    oputilUser.handleUserCommand();
                });

            it('is done by oputil user 2fa-otp ... disable', async () => {
                keepSteps();
                await runOputil(['disable']);
                assert.equal(prop('auth_factor2_otp'), undefined);
                assert.equal(prop('auth_factor2_otp_last_step'), undefined);
                assert.equal(prop('auth_factor2_otp_counter'), undefined);
            });

            it('is done by oputil user 2fa-otp ... for a new secret', async () => {
                keepSteps();
                await runOputil(['hotp']);
                assert.equal(prop('auth_factor2_otp'), 'rfc4266_HOTP');
                assert.notEqual(prop('auth_factor2_otp_secret'), secret);
                assert.equal(prop('auth_factor2_otp_last_step'), undefined);
                assert.equal(prop('auth_factor2_otp_counter'), undefined);
            });

            it('is done by the 2FA configuration module turning it off', async () => {
                keepSteps();
                const { getModule } = require('../core/user_2fa_otp_config.js');
                const user = await loadUser();
                const fake = Object.create(getModule.prototype);
                fake.client = { user };
                fake.getStatusText = () => 'disabled';
                fake.displayDetails = (info, cb) => cb(null);
                await new Promise((resolve, reject) =>
                    fake.saveChangesDisable(err => (err ? reject(err) : resolve()))
                );
                assert.equal(prop('auth_factor2_otp'), undefined);
                assert.equal(prop('auth_factor2_otp_last_step'), undefined);
                assert.equal(prop('auth_factor2_otp_counter'), undefined);
            });
        });

        it('takes a backup code once, and uses it up', async () => {
            const ctx = makeRoutes();
            let { challenge } = json(await loginStep1(ctx));
            const ok = await ctx.request('login/otp', { challenge, otp: BACKUP });
            assert.equal(ok.status, 200);
            assert.deepEqual(JSON.parse(prop('auth_factor2_otp_backup')), []);

            ({ challenge } = json(await loginStep1(ctx)));
            const reused = await ctx.request('login/otp', { challenge, otp: BACKUP });
            assert.equal(reused.status, 401);
            assert.equal(json(reused).otpRequired, true, 'a wrong code, with tries left');
        });

        it('counts a wrong code as a failed login, and clears the count on success', async () => {
            const ctx = makeRoutes();
            const { challenge } = json(await loginStep1(ctx));
            const wrong = await ctx.request('login/otp', { challenge, otp: '000000' });
            assert.equal(wrong.status, 401);
            assert.equal(json(wrong).otpRequired, true);
            assert.equal(json(wrong).challenge, challenge);
            assert.equal(json(wrong).detail, 'Invalid one-time password');
            assert.equal(prop('failed_login_attempts'), '1');

            const ok = await ctx.request('login/otp', {
                challenge,
                otp: otp.generate(secret),
            });
            assert.equal(ok.status, 200);
            assert.ok([undefined, null, '0'].includes(prop('failed_login_attempts')));
        });

        it('drops the challenge after users.failedLogin.disconnect wrong codes', async () => {
            configModule.get().users.failedLogin.disconnect = 2;
            const ctx = makeRoutes();
            const { challenge } = json(await loginStep1(ctx));
            const first = await ctx.request('login/otp', { challenge, otp: '000000' });
            assert.equal(json(first).otpRequired, true);
            const second = await ctx.request('login/otp', { challenge, otp: '000000' });
            assert.equal(second.status, 401);
            assert.equal(json(second).otpRequired, undefined);
            //  the right code no longer helps: back to the password
            const late = await ctx.request('login/otp', {
                challenge,
                otp: otp.generate(secret),
            });
            assert.equal(late.status, 401);
            assert.equal(ctx.tokens.size, 0);
        });

        it('refuses a right code once the account is locked or disabled', async () => {
            const setStatus = status => {
                userDb
                    .prepare(
                        "UPDATE user_property SET prop_value = ? WHERE user_id = ? AND prop_name = 'account_status'"
                    )
                    .run(status, otpUserId);
                userDb
                    .prepare(
                        "INSERT OR REPLACE INTO user_property (user_id, prop_name, prop_value) VALUES (?, 'account_locked_timestamp', ?)"
                    )
                    .run(otpUserId, new Date().toISOString());
            };
            for (const status of [
                String(User.AccountStatus.locked),
                String(User.AccountStatus.disabled),
            ]) {
                setStatus(String(User.AccountStatus.active));
                const ctx = makeRoutes();
                const { challenge } = json(await loginStep1(ctx));
                setStatus(status);
                const resp = await ctx.request('login/otp', {
                    challenge,
                    otp: otp.generate(secret),
                });
                assert.equal(resp.status, 401, `status ${status}`);
                assert.equal(json(resp).otpRequired, undefined);
                assert.equal(ctx.tokens.size, 0);
            }
        });

        it('refuses an expired or unknown challenge', async () => {
            const ctx = makeRoutes();
            const { challenge } = json(await loginStep1(ctx));
            const routes = require('../core/rest/routes/auth');
            routes._otpChallenges.get(challenge).expiresAt = Date.now() - 1;
            for (const c of [challenge, 'not-a-challenge']) {
                const resp = await ctx.request('login/otp', {
                    challenge: c,
                    otp: otp.generate(secret),
                });
                assert.equal(resp.status, 401);
                assert.match(json(resp).detail, /log in again/);
            }
            assert.equal(ctx.tokens.size, 0);
        });

        it('refuses a body without a string challenge and code', async () => {
            const ctx = makeRoutes();
            for (const body of [
                {},
                { challenge: 'x' },
                { otp: '123456' },
                { challenge: ['x'], otp: '123456' },
                { challenge: 'x', otp: 123456 },
            ]) {
                assert.equal((await ctx.request('login/otp', body)).status, 400);
            }
        });

        it('keeps at most 3 challenges per account, dropping its oldest', async () => {
            const routes = require('../core/rest/routes/auth');
            //  another 2FA account, with a login of its own under way
            const otherId = userDb
                .prepare("INSERT INTO user (user_name) VALUES ('otpother')")
                .run().lastInsertRowid;
            userDb
                .prepare(
                    `INSERT INTO user_property (user_id, prop_name, prop_value)
                        SELECT ?, prop_name, prop_value FROM user_property WHERE user_id = ?`
                )
                .run(otherId, otpUserId);
            const ctx = makeRoutes();
            const other = json(
                await ctx.request('login', {
                    username: 'otpother',
                    password: 'right-pass',
                })
            ).challenge;

            const mine = [];
            for (let i = 0; i < 4; ++i) {
                mine.push(json(await loginStep1(ctx)).challenge);
            }
            const live = [...routes._otpChallenges.values()];
            assert.equal(live.filter(e => e.userId === otpUserId).length, 3);
            assert.equal(routes._otpChallenges.has(mine[0]), false, 'the oldest went');
            for (const c of mine.slice(1)) {
                assert.ok(routes._otpChallenges.has(c));
            }

            const dropped = await ctx.request('login/otp', {
                challenge: mine[0],
                otp: otp.generate(secret),
            });
            assert.equal(dropped.status, 401);
            assert.match(json(dropped).detail, /log in again/);

            //  the other account's login was left alone
            const ok = await ctx.request('login/otp', {
                challenge: other,
                otp: otp.generate(secret),
            });
            assert.equal(ok.status, 200);
            assert.equal(
                (
                    await ctx.request('login/otp', {
                        challenge: mine[3],
                        otp: otp.generate(secret),
                    })
                ).status,
                200
            );
        });

        it('refuses an account’s codes for a while after 10 wrong ones, whatever lockAccount says', async () => {
            const routes = require('../core/rest/routes/auth');
            const limit = routes._OTP_FAILURES_LIMIT;
            assert.equal(limit, 10);
            configModule.get().users.failedLogin.lockAccount = 0;
            configModule.get().users.failedLogin.disconnect = 0; //  3 per challenge
            const ctx = makeRoutes();

            //  wrong codes over several challenges, as many as there are
            let challenge;
            let last;
            for (let wrong = 0; wrong < limit; ++wrong) {
                if (!challenge) {
                    ({ challenge } = json(await loginStep1(ctx)));
                }
                last = await ctx.request('login/otp', { challenge, otp: '000000' });
                assert.equal(last.status, 401);
                if (!json(last).otpRequired) {
                    challenge = undefined;
                }
            }
            //  the last one is answered as an expired challenge, and drops it
            assert.equal(json(last).otpRequired, undefined);
            assert.match(json(last).detail, /log in again/);
            assert.equal(routes._otpFailures.get(otpUserId).count, limit);
            assert.equal(prop('account_status'), String(User.AccountStatus.active));

            //  now even the right code is refused, and its challenge dropped
            ({ challenge } = json(await loginStep1(ctx)));
            const refused = await ctx.request('login/otp', {
                challenge,
                otp: otp.generate(secret),
            });
            assert.equal(refused.status, 401);
            assert.equal(json(refused).otpRequired, undefined);
            assert.match(json(refused).detail, /log in again/);
            assert.equal(routes._otpChallenges.has(challenge), false);
            assert.equal(routes._otpFailures.get(otpUserId).count, limit, 'not counted');
            assert.equal(ctx.tokens.size, 0);

            //  once the window is over, the right code logs in and clears the count
            routes._otpFailures.get(otpUserId).windowEnd = Date.now() - 1;
            ({ challenge } = json(await loginStep1(ctx)));
            const wrong = await ctx.request('login/otp', { challenge, otp: '000000' });
            assert.equal(json(wrong).otpRequired, true);
            assert.equal(routes._otpFailures.get(otpUserId).count, 1, 'a new window');
            const ok = await ctx.request('login/otp', {
                challenge,
                otp: otp.generate(secret),
            });
            assert.equal(ok.status, 200);
            assert.equal(routes._otpFailures.has(otpUserId), false);
        });

        it('counts a wrong code that locks the account toward the per-account limit', async () => {
            const routes = require('../core/rest/routes/auth');
            configModule.get().users.failedLogin.lockAccount = 2;
            configModule.get().users.failedLogin.disconnect = 0; //  3 per challenge
            const ctx = makeRoutes();

            const { challenge } = json(await loginStep1(ctx));
            const first = await ctx.request('login/otp', { challenge, otp: '000000' });
            assert.equal(json(first).otpRequired, true);
            //  this one locks the account: answered as the lock, still counted
            const second = await ctx.request('login/otp', { challenge, otp: '000000' });
            assert.equal(second.status, 401);
            assert.equal(json(second).otpRequired, undefined);
            assert.equal(prop('account_status'), String(User.AccountStatus.locked));
            assert.equal(routes._otpFailures.get(otpUserId).count, 2);
        });

        it('settles an attempt once, however often it is called', () => {
            const routes = require('../core/rest/routes/auth');
            const userId = 999999;
            routes._otpFailures.delete(userId);
            const settle = routes._countOtpAttempt(userId);
            settle('wrong');
            settle('other'); //  a second callback must not take the count back
            assert.equal(routes._otpFailures.get(userId).count, 1);
            const again = routes._countOtpAttempt(userId);
            again('right');
            again('other');
            assert.equal(routes._otpFailures.has(userId), false);
            routes._otpFailures.delete(userId);
        });

        it('gives the code step its own rate limit bucket, with the login’s budget', async () => {
            const calls = [];
            const ctx = makeRoutes({
                checkRateLimit(_req, _resp, key, opts) {
                    calls.push({ key, opts });
                    return true;
                },
            });
            const { challenge } = json(await loginStep1(ctx));
            await ctx.request('login/otp', { challenge, otp: otp.generate(secret) });
            assert.deepEqual(
                calls.map(c => c.key),
                ['rest:login', 'rest:login:otp']
            );
            assert.deepEqual(calls[1].opts, calls[0].opts);
            assert.deepEqual(calls[0].opts, {
                windowMs: 15 * 60 * 1000,
                maxRequests: 10,
            });
        });

        it('refuses a code that is blank once trimmed as malformed, not as a wrong code', async () => {
            const routes = require('../core/rest/routes/auth');
            const ctx = makeRoutes();
            const { challenge } = json(await loginStep1(ctx));
            for (const code of ['', '   ', '\t\n']) {
                const resp = await ctx.request('login/otp', { challenge, otp: code });
                assert.equal(resp.status, 400);
            }
            assert.equal(prop('failed_login_attempts'), undefined);
            assert.equal(routes._otpFailures.has(otpUserId), false);
            //  the challenge was not touched
            assert.equal(routes._otpChallenges.get(challenge).attemptsLeft, 3);
            const ok = await ctx.request('login/otp', {
                challenge,
                otp: ` ${otp.generate(secret)} `,
            });
            assert.equal(ok.status, 200);
        });

        it('gives the address token back only once the code checks out', async () => {
            const LoginLimiter = require('../core/login_limiter');
            configModule.get().users.failedLogin.perAddress = 2;
            LoginLimiter._reset();
            try {
                const address = '203.0.113.90';
                const ctx = makeRoutes({ getClientAddress: () => address });
                const tokens = () => {
                    const entry = LoginLimiter._state().entries.get(address);
                    return entry ? Math.round(entry.tokens * 100) / 100 : 'full';
                };
                const { challenge } = json(await loginStep1(ctx));
                assert.equal(tokens(), 1);
                await ctx.request('login/otp', { challenge, otp: otp.generate(secret) });
                assert.equal(tokens(), 'full');
            } finally {
                LoginLimiter._reset();
            }
        });
    });
});
