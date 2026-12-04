'use strict';

const { strict: assert } = require('assert');

describe('NNTP authentication', function () {
    let NNTPServer;
    let User;
    let origFactor1;

    const logStub = () => {
        const calls = [];
        const l = {};
        for (const lvl of ['trace', 'debug', 'info', 'warn', 'error', 'fatal']) {
            l[lvl] = (obj, msg) => calls.push({ lvl, obj, msg });
        }
        l.calls = calls;
        return l;
    };

    before(function () {
        //  lazy: loading nntp.js pulls in config/db modules. Evict first so
        //  nntp.js and this test share one User class whatever ran before us.
        for (const m of ['../core/servers/content/nntp.js', '../core/user.js']) {
            delete require.cache[require.resolve(m)];
        }
        NNTPServer = require('../core/servers/content/nntp.js').NNTPServer;
        User = require('../core/user.js');
        origFactor1 = User.prototype.authenticateFactor1;
    });

    after(function () {
        for (const m of ['../core/servers/content/nntp.js', '../core/user.js']) {
            delete require.cache[require.resolve(m)];
        }
    });

    afterEach(function () {
        User.prototype.authenticateFactor1 = origFactor1;
    });

    const makeServer = () => {
        const log = logStub();
        return {
            log,
            _address: NNTPServer.prototype._address,
            _authenticate: NNTPServer.prototype._authenticate,
        };
    };

    const makeSession = () => ({
        authinfo_user: 'someone',
        authinfo_pass: 'secret',
        in_stream: { remoteAddress: '127.0.0.1' },
    });

    const stubFactor1 = (err, authenticated) => {
        User.prototype.authenticateFactor1 = function (info, cb) {
            this.authenticated = authenticated;
            return cb(err);
        };
    };

    describe('the per-address limit (#1224)', function () {
        it('passes the raw socket address, and whether the caller is gone', async function () {
            let info;
            User.prototype.authenticateFactor1 = function (authInfo, cb) {
                info = authInfo;
                this.authenticated = true;
                return cb(null);
            };
            const server = makeServer();
            const session = makeSession();
            session.in_stream.remoteAddress = '::ffff:203.0.113.5';
            session.out_stream = { writable: true };
            await server._authenticate(session);
            assert.equal(info.remoteAddress, '::ffff:203.0.113.5');
            assert.equal(info.isCallerGone(), false);
            session.out_stream.writable = false;
            assert.equal(info.isCallerGone(), true);
        });

        it('answers a Busy check as any failed login', async function () {
            const { Errors } = require('../core/enig_error.js');
            stubFactor1(Errors.Busy('busy'), false);
            const server = makeServer();
            assert.equal(await server._authenticate(makeSession()), false);
        });
    });

    it('accepts a user who passed factor 1 and needs no second factor', async function () {
        stubFactor1(null, true);
        const server = makeServer();
        const session = makeSession();
        assert.equal(await server._authenticate(session), true);
        assert.ok(session.authUser);
    });

    it('refuses login for an account with 2-factor authentication enabled', async function () {
        stubFactor1(null, false);
        const server = makeServer();
        const session = makeSession();
        assert.equal(await server._authenticate(session), false);
        assert.equal(session.authUser, undefined);
        const info = server.log.calls.find(
            c => c.lvl === 'info' && /2-factor/.test(c.msg)
        );
        assert.ok(info, 'operator-facing reason is logged');
    });

    it('refuses login when factor 1 fails', async function () {
        stubFactor1(new Error('bad password'), false);
        const server = makeServer();
        const session = makeSession();
        assert.equal(await server._authenticate(session), false);
        assert.equal(session.authUser, undefined);
    });
});

//
//  The real check (#1224): a right password for an account with a second
//  factor is refused (NNTP can not ask for the code) as a wrong one is, so
//  it must cost the address the same; the token comes back only for a
//  login accepted.
//
describe('NNTP authentication and the per-address budget', function () {
    this.timeout(20000); //  PBKDF2

    const Database = require('better-sqlite3');
    const _ = require('lodash');
    const configModule = require('../core/config.js');
    const configDefault = require('../core/config_default.js');
    const dbModule = require('../core/database.js');
    const Events = require('../core/events.js');
    const LoginLimiter = require('../core/login_limiter.js');

    const FreshPaths = [
        '../core/stat_log.js',
        '../core/user_group.js',
        '../core/user.js',
        '../core/servers/content/nntp.js',
    ].map(p => require.resolve(p));

    let saved;
    let previousConfig;
    let db;
    let User;
    let NNTPServer;

    before(done => {
        previousConfig = configModule._pushTestConfig(
            _.merge(configDefault(), {
                debug: { assertsEnabled: false },
                users: { failedLogin: { disconnect: 0, lockAccount: 0, perAddress: 2 } },
            })
        );
        db = new Database(':memory:');
        db.exec(`
            CREATE TABLE user (id INTEGER PRIMARY KEY, user_name VARCHAR NOT NULL, UNIQUE(user_name));
            CREATE TABLE user_property (user_id INTEGER NOT NULL, prop_name VARCHAR NOT NULL,
                prop_value VARCHAR, UNIQUE(user_id, prop_name));
            CREATE TABLE user_group_member (group_name VARCHAR NOT NULL, user_id INTEGER NOT NULL,
                UNIQUE(group_name, user_id));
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
        NNTPServer = require(FreshPaths[3]).NNTPServer;

        User.generatePasswordDerivedKeyAndSalt('right-pass', (err, info) => {
            if (err) {
                return done(err);
            }
            const stmt = db.prepare(
                'INSERT INTO user_property (user_id, prop_name, prop_value) VALUES (?, ?, ?)'
            );
            for (const [name, otp] of [
                ['plain', null],
                ['otpuser', 'googleAuth'],
            ]) {
                const id = db
                    .prepare('INSERT INTO user (user_name) VALUES (?)')
                    .run(name).lastInsertRowid;
                stmt.run(id, 'account_status', '2');
                stmt.run(id, 'pw_pbkdf2_salt', info.salt);
                stmt.run(id, 'pw_pbkdf2_dk', info.dk);
                stmt.run(id, 'pw_hash_params', JSON.stringify(User.PBKDF2));
                if (otp) {
                    stmt.run(id, 'auth_factor2_otp', otp);
                }
            }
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
        LoginLimiter._reset();
        db.close();
    });

    async function attempt(username, password, address) {
        const quiet = () => {};
        const server = {
            log: { trace: quiet, debug: quiet, info: quiet, warn: quiet, error: quiet },
            _address: NNTPServer.prototype._address,
            _authenticate: NNTPServer.prototype._authenticate,
        };
        const accepted = await server._authenticate({
            authinfo_user: username,
            authinfo_pass: password,
            in_stream: { remoteAddress: address },
        });
        const entry = LoginLimiter._state().entries.get(address);
        return {
            accepted,
            tokens: entry ? Math.round(entry.tokens * 100) / 100 : 'full',
        };
    }

    it('a 2FA account’s right password costs what a wrong one does', async () => {
        LoginLimiter._reset();
        const right = await attempt('otpuser', 'right-pass', '203.0.113.90');
        const wrong = await attempt('otpuser', 'wrong', '203.0.113.91');
        assert.deepEqual(right, { accepted: false, tokens: 1 });
        assert.deepEqual(right, wrong);
    });

    it('a login accepted gives its token back', async () => {
        LoginLimiter._reset();
        assert.deepEqual(await attempt('plain', 'right-pass', '203.0.113.92'), {
            accepted: true,
            tokens: 'full',
        });
    });
});
