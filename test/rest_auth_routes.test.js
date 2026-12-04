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
            error(...args) {
                errors.push(args);
            },
        }
    );
    const jar = new CookieJar();
    return {
        jar,
        errors,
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
    //  A right password for an account with a second factor gets the 401 a
    //  wrong one gets (REST can not ask for the code), so it must cost the
    //  same: the token comes back only for a login answered 200 (#1224).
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
});
