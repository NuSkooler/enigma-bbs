'use strict';

//
//  SSH public key authentication, through a real ssh2 handshake against the
//  SSH server's authentication handler, userLogin() and User (on an in-memory
//  user database).
//
//  A publickey request without a signature only asks whether a key would do:
//  it is answered from the stored key alone, with none of a login's side
//  effects. A request with a signature is a login only once the signature has
//  been verified with the offered key, and that key is the user's.
//

const { strict: assert } = require('assert');
const Module = require('module');
const Database = require('better-sqlite3');
const _ = require('lodash');
const ssh2 = require('ssh2');
const { generateKeys } = require('./helpers/ssh_keys.js');

const configModule = require('../core/config.js');
const configDefault = require('../core/config_default.js');
const dbModule = require('../core/database.js');
const Events = require('../core/events.js');

//
//  These capture the user database, Config or their siblings at first
//  require, so they are loaded fresh against this file's database and config,
//  and put back afterwards: other test files keep the copies they have.
//
//  stat_log.js too: other test files replace its methods (and leave them
//  replaced), and User counts failed logins with it.
//
const FreshPaths = [
    '../core/user_group.js',
    '../core/user.js',
    '../core/user_login.js',
    '../core/servers/login/ssh.js',
    '../core/stat_log.js',
].map(p => require.resolve(p));
const UserLoginPath = FreshPaths[2];

function makeLog() {
    const entries = [];
    const log = { entries, fields: {}, child: () => log };
    ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].forEach(level => {
        log[level] = (obj, msg) => {
            entries.push({ level, obj, msg: 'string' === typeof obj ? obj : msg });
            return true;
        };
    });
    return log;
}

//  what a login does, recorded instead of done (see userLoginStubs)
const statCalls = [];
const themeCalls = [];
const clientConnections = [];

const recordStat =
    name =>
    (...args) => {
        statCalls.push(name);
        const cb = args[args.length - 1];
        if ('function' === typeof cb) {
            return cb(null);
        }
    };

//  userLogin()'s collaborators, other than User
const userLoginStubs = {
    './theme.js': { setClientTheme: () => themeCalls.push('setClientTheme') },
    './client_connections.js': { clientConnections },
    './logger.js': { log: { child: () => makeLog() } },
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
        setUserStat: recordStat('setUserStat'),
        incrementUserStat: recordStat('incrementUserStat'),
        incrementSystemStat: recordStat('incrementSystemStat'),
        incrementNonPersistentSystemStat: recordStat('incrementNonPersistentSystemStat'),
        setNonPersistentSystemStat: recordStat('setNonPersistentSystemStat'),
        appendSystemLogEntry: recordStat('appendSystemLogEntry'),
        now: new Date().toISOString(),
        KeepType: { Max: 'max' },
    },
};

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

describe('SSH public key authentication', function () {
    this.timeout(15000);

    let saved;
    let previousConfig;
    let config;
    let db;
    let User;
    let UserProps;
    let ssh;
    let server;
    let port;
    let serverClients;
    const emitted = [];
    //  the address new connections come from, as the login server would set
    //  it (none in this harness otherwise: shared, never slowed; #1224)
    let connectAddress;

    before(done => {
        config = _.merge(configDefault(), {
            debug: { assertsEnabled: false },
            menus: { cls: false },
            users: {
                failedLogin: { disconnect: 0, lockAccount: 0 },
            },
            loginServers: { ssh: { loginTimeoutSeconds: 0 } },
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

        //  the login event, and the stat increment events a failed login makes
        Events.emit = (name, payload) => {
            emitted.push({ name, payload });
            return true;
        };

        const originalLoad = Module._load;
        Module._load = function (request, parent, isMain) {
            if (
                parent &&
                parent.filename === UserLoginPath &&
                Object.prototype.hasOwnProperty.call(userLoginStubs, request)
            ) {
                return userLoginStubs[request];
            }
            return originalLoad(request, parent, isMain);
        };
        try {
            require(FreshPaths[4]);
            require(FreshPaths[0]);
            User = require(FreshPaths[1]);
            require(FreshPaths[2]);
            ssh = require(FreshPaths[3]);
        } finally {
            Module._load = originalLoad;
        }
        UserProps = require('../core/user_property.js');

        serverClients = [];
        server = new ssh2.Server({
            hostKeys: [generateKeys('ed25519').private],
        });
        server.on('connection', (conn, info) => {
            const client = new ssh.SSHClient(conn, info);
            client.log = makeLog();
            //  a login that goes through gives the client another log
            client.connectLog = client.log;
            //  the server side of the connection, to hand requests to
            client.serverConn = conn;
            client.session = { id: 1, uniqueId: `session-${serverClients.length}` };
            //  the fresh User, on this file's database
            client.user = new User();
            //  for the User it was made for, as the real ACS is: a client
            //  whose User is replaced without it no longer matches
            client.acs = {
                subject: { client, user: client.user },
                hasMessageConfRead: () => true,
                hasMessageAreaRead: () => true,
                hasFileAreaRead: () => true,
            };
            client.on('end', () => client.end());
            if (connectAddress) {
                client.remoteAddress = connectAddress;
            }
            serverClients.push(client);
        });
        server.listen(0, '127.0.0.1', () => {
            port = server.address().port;
            return done();
        });
    });

    after(done => {
        serverClients.forEach(c => c.end());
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
        server.close(() => {
            db.close();
            return done();
        });
    });

    beforeEach(() => {
        statCalls.length = 0;
        themeCalls.length = 0;
        emitted.length = 0;
        clientConnections.length = 0;
    });

    let userSeq = 0;

    //  a user with |keyType|'s key registered (none: no key), and |props|
    function addUser({ keyType = 'ed25519', bits, props = {} } = {}) {
        const username = `pkuser${++userSeq}`;
        const keys =
            'none' === keyType ? null : generateKeys(keyType, bits ? { bits } : {});
        const info = db.prepare('INSERT INTO user (user_name) VALUES (?)').run(username);
        const userId = info.lastInsertRowid;
        const allProps = Object.assign(
            { [UserProps.AccountStatus]: String(User.AccountStatus.active) },
            keys ? { [UserProps.SSHPubKey]: keys.public } : {},
            props
        );
        const stmt = db.prepare(
            'INSERT INTO user_property (user_id, prop_name, prop_value) VALUES (?, ?, ?)'
        );
        _.each(allProps, (value, name) => stmt.run(userId, name, value));
        db.prepare(
            'INSERT INTO user_group_member (group_name, user_id) VALUES (?, ?)'
        ).run('users', userId);
        return {
            username,
            userId: Number(userId),
            key: keys && ssh2.utils.parseKey(keys.private),
        };
    }

    function getProp(userId, name) {
        const row = db
            .prepare(
                'SELECT prop_value FROM user_property WHERE user_id = ? AND prop_name = ?'
            )
            .get(userId, name);
        return row ? row.prop_value : undefined;
    }

    //
    //  Connect as |username| with |key| (a parsed private key), and see how
    //  far it gets. |mode|:
    //
    //  - 'normal': as ssh2's client does it, a query, then a signed request
    //  - 'junkNoQuery': no query; a signed request with a junk signature
    //  - 'junkAfterQuery': a query, then a signed request with a junk signature
    //  - 'signedNoQuery': no query; a signed request with a good signature
    //  - 'queryOnly': a query, and a disconnect once it is answered
    //
    //  |algo|: [ key algorithm, hash ] to put in the request and sign with.
    //  |offer|: a key whose public half goes in the request instead of |key|'s
    //  (|key| still signs). |junk|: the junk signature.
    //
    function connect({
        username,
        key,
        mode = 'normal',
        algo,
        offer,
        junk = Buffer.alloc(64, 0x41),
    }) {
        const result = { ready: false, pkOk: false, signedSent: false };
        const sshClient = new ssh2.Client();
        let authAsked = false;

        const patchProtocol = proto => {
            const authPK = proto.authPK.bind(proto);
            proto.authPK = (user, pubKey, keyAlgo, cbSign) => {
                if ('function' === typeof keyAlgo) {
                    cbSign = keyAlgo;
                    keyAlgo = undefined;
                }

                let hash;
                if (algo) {
                    [keyAlgo, hash] = algo;
                }
                if (offer) {
                    pubKey = offer;
                }
                const sign = (buf, cb) => cb(key.sign(buf, hash));
                const junkSign = (buf, cb) => cb(junk);

                if (cbSign) {
                    //  the query was answered PK_OK
                    result.pkOk = true;
                    if ('queryOnly' === mode) {
                        return sshClient.end();
                    }
                    result.signedSent = true;
                    return authPK(
                        user,
                        pubKey,
                        keyAlgo,
                        'junkAfterQuery' === mode
                            ? junkSign
                            : algo || offer
                              ? sign
                              : cbSign
                    );
                }

                switch (mode) {
                    case 'junkNoQuery':
                        result.signedSent = true;
                        return authPK(user, pubKey, keyAlgo, junkSign);
                    case 'signedNoQuery':
                        result.signedSent = true;
                        return authPK(user, pubKey, keyAlgo, sign);
                    default:
                        return authPK(user, pubKey, keyAlgo);
                }
            };
        };

        return new Promise(resolve => {
            const startedAt = Date.now();
            let done = false;
            const finish = () => {
                if (done) {
                    return;
                }
                done = true;
                result.elapsedMs = Date.now() - startedAt;
                result.serverClient = serverClients[serverClients.length - 1];
                return resolve(result);
            };
            sshClient.on('ready', () => {
                result.ready = true;
                sshClient.end();
            });
            sshClient.on('error', err => (result.error = err.message));
            sshClient.on('close', finish);
            sshClient.connect({
                host: '127.0.0.1',
                port,
                username,
                readyTimeout: 10000,
                authHandler: (methodsLeft, partial, cb) => {
                    if (authAsked) {
                        return cb(false);
                    }
                    authAsked = true;
                    patchProtocol(sshClient._protocol);
                    return cb({ type: 'publickey', username, key });
                },
            });
        });
    }

    const loginEvents = () =>
        emitted.filter(e => e.name === Events.getSystemEvents().UserLogin);

    //  the client's ACS is for the client's User (see refuseLogin(), User.reset())
    function assertAcsInStep(result) {
        assert.equal(
            result.serverClient.acs.subject.user,
            result.serverClient.user,
            'the ACS is for the client User'
        );
    }

    function assertLoggedIn(result, user) {
        assertAcsInStep(result);
        assert.equal(result.ready, true, `logged in (${result.error})`);
        assert.equal(result.serverClient.user.userId, user.userId);
        assert.equal(result.serverClient.user.isAuthenticated(), true);
        assert.equal(loginEvents().length, 1, 'one login event');
        assert.ok(statCalls.includes('incrementSystemStat'), 'the login is recorded');
    }

    function assertNoLogin(result) {
        assertAcsInStep(result);
        assert.equal(result.ready, false, 'not logged in');
        assert.equal(result.serverClient.user.isAuthenticated(), false);
        assert.equal(result.serverClient.user.userId, 0);
        assert.equal(loginEvents().length, 0, 'no login event');
        assert.deepEqual(statCalls, [], 'no login recorded');
        assert.deepEqual(themeCalls, [], 'no theme set');
    }

    //  what userLogin() logged for a refused login, if anything
    const failedLoginReasons = result =>
        result.serverClient.log.entries
            .filter(e => 'warn' === e.level && /Failed login attempt/.test(e.msg))
            .map(e => e.obj.reason);

    describe('a signature that does not verify', () => {
        it('is refused when the client did not ask about the key first', async () => {
            const user = addUser();
            const result = await connect({ ...user, mode: 'junkNoQuery' });
            assert.equal(result.signedSent, true);
            assertNoLogin(result);
        });

        it('is refused after the key was accepted in a query', async () => {
            const user = addUser();
            const result = await connect({ ...user, mode: 'junkAfterQuery' });
            assert.equal(result.pkOk, true, 'the query is answered PK_OK');
            assert.equal(result.signedSent, true);
            assertNoLogin(result);
        });

        it('is refused slowly, as before', async () => {
            const user = addUser();
            const result = await connect({ ...user, mode: 'junkNoQuery' });
            assert.ok(result.elapsedMs >= 1900, `${result.elapsedMs}ms`);
        });

        it('says nothing about the account it was for', async () => {
            const user = addUser({
                props: { [UserProps.AccountStatus]: String(User.AccountStatus.disabled) },
            });
            const result = await connect({ ...user, mode: 'junkNoQuery' });
            assertNoLogin(result);
            assert.deepEqual(failedLoginReasons(result), []);
        });
    });

    describe('a good signature with the registered key', () => {
        it('logs in with an ed25519 key', async () => {
            const user = addUser();
            const result = await connect(user);
            assert.equal(result.pkOk, true);
            assertLoggedIn(result, user);
        });

        [256, 384, 521].forEach(bits => {
            it(`logs in with an ECDSA P-${bits} key`, async () => {
                const user = addUser({ keyType: 'ecdsa', bits });
                assertLoggedIn(await connect(user), user);
            });
        });

        [
            ['rsa-sha2-256', 'sha256'],
            ['rsa-sha2-512', 'sha512'],
            ['ssh-rsa', 'sha1'],
        ].forEach(algo => {
            it(`logs in with an RSA key signing with ${algo[0]}`, async () => {
                const user = addUser({ keyType: 'rsa', bits: 2048 });
                const result = await connect({ ...user, algo });
                assert.equal(result.pkOk, true);
                assertLoggedIn(result, user);
            });
        });

        it('logs in without asking about the key first', async () => {
            const user = addUser();
            const result = await connect({ ...user, mode: 'signedNoQuery' });
            assert.equal(result.pkOk, false, 'no query was made');
            assertLoggedIn(result, user);
        });

        it('clears failed login attempts once logged in', async () => {
            const user = addUser({ props: { [UserProps.FailedLoginAttempts]: '2' } });
            assertLoggedIn(await connect(user), user);
            assert.equal(getProp(user.userId, UserProps.FailedLoginAttempts), undefined);
        });
    });

    describe('a key that is not registered', () => {
        it('is refused in a query', async () => {
            const user = addUser();
            const other = ssh2.utils.parseKey(generateKeys('ed25519').private);
            const result = await connect({ ...user, key: other, mode: 'queryOnly' });
            assert.equal(result.pkOk, false);
            assertNoLogin(result);
            //  a failed attempt for the connection, not toward the lock
            assert.equal(result.serverClient.sessionFailedLoginAttempts, 1);
            assert.equal(getProp(user.userId, UserProps.FailedLoginAttempts), undefined);
        });

        it('is refused with a good signature made with it', async () => {
            const user = addUser();
            const other = ssh2.utils.parseKey(generateKeys('ed25519').private);
            const result = await connect({ ...user, key: other, mode: 'signedNoQuery' });
            assertNoLogin(result);
        });

        it('is refused for a user with no key', async () => {
            const user = addUser({ keyType: 'none' });
            const key = ssh2.utils.parseKey(generateKeys('ed25519').private);
            assertNoLogin(await connect({ ...user, key }));
        });

        it('is refused, not thrown on, when an RSA key of another size', async () => {
            const user = addUser({ keyType: 'rsa', bits: 2048 });
            const other = ssh2.utils.parseKey(
                generateKeys('rsa', { bits: 3072 }).private
            );
            const result = await connect({ ...user, key: other, mode: 'queryOnly' });
            assert.equal(result.pkOk, false);
            assertNoLogin(result);
            //  an ordinary refusal, not a dropped connection
            assert.match(String(result.error), /authentication methods failed/);
            assert.equal(result.serverClient.sessionFailedLoginAttempts, 1);
        });

        it('is refused for a user that does not exist', async () => {
            const key = ssh2.utils.parseKey(generateKeys('ed25519').private);
            const result = await connect({ username: 'nobody', key, mode: 'queryOnly' });
            assert.equal(result.pkOk, false);
            assertNoLogin(result);
        });
    });

    describe('a query alone', () => {
        it('is answered PK_OK with none of a login side effects', async () => {
            const user = addUser({ props: { [UserProps.FailedLoginAttempts]: '2' } });
            const result = await connect({ ...user, mode: 'queryOnly' });
            assert.equal(result.pkOk, true);
            await tick(50);
            assertNoLogin(result);
            //  not reset, as a login would
            assert.equal(getProp(user.userId, UserProps.FailedLoginAttempts), '2');
            assert.equal(getProp(user.userId, UserProps.LastLoginTs), undefined);
        });

        it('does not unlock a locked account due for auto unlock', async () => {
            const lockedTs = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
            const user = addUser({
                props: {
                    [UserProps.AccountStatus]: String(User.AccountStatus.locked),
                    [UserProps.AccountLockedTs]: lockedTs,
                    [UserProps.AccountLockedPrevStatus]: String(
                        User.AccountStatus.active
                    ),
                },
            });
            const result = await connect({ ...user, mode: 'queryOnly' });
            assert.equal(result.pkOk, true);
            await tick(50);
            assertNoLogin(result);
            assert.equal(
                getProp(user.userId, UserProps.AccountStatus),
                String(User.AccountStatus.locked)
            );
        });
    });

    describe('account status', () => {
        const statuses = [
            ['disabled', /Account disabled/],
            ['inactive', /Account inactive/],
            ['locked', /Account is locked/],
        ];

        statuses.forEach(([status, reason]) => {
            it(`a ${status} account is not looked at in a query`, async () => {
                const user = addUser({
                    props: {
                        [UserProps.AccountStatus]: String(User.AccountStatus[status]),
                        [UserProps.AccountLockedTs]: new Date().toISOString(),
                    },
                });
                const result = await connect({ ...user, mode: 'queryOnly' });
                assert.equal(result.pkOk, true);
                assertNoLogin(result);
                assert.deepEqual(failedLoginReasons(result), []);
            });

            it(`a ${status} account is refused after a good signature`, async () => {
                const user = addUser({
                    props: {
                        [UserProps.AccountStatus]: String(User.AccountStatus[status]),
                        [UserProps.AccountLockedTs]: new Date().toISOString(),
                    },
                });
                const result = await connect(user);
                assert.equal(result.pkOk, true);
                assertNoLogin(result);
                const reasons = failedLoginReasons(result);
                assert.equal(reasons.length, 1, JSON.stringify(reasons));
                assert.match(reasons[0], reason);
            });
        });

        it('a user already logged in is refused after a good signature, not in a query', async () => {
            const user = addUser();
            clientConnections.push({ user: { userId: user.userId }, node: 2 });

            const query = await connect({ ...user, mode: 'queryOnly' });
            assert.equal(query.pkOk, true);
            assertNoLogin(query);

            const login = await connect(user);
            assert.equal(login.ready, false);
            assert.ok(
                login.serverClient.log.entries.some(e => /already logged in/.test(e.msg)),
                'refused as already logged in'
            );
            assert.equal(loginEvents().length, 0);
        });
    });

    //
    //  #1081: a login refused for the account's state is shown, as a busy
    //  board is, through keyboard-interactive with no prompts. A client that
    //  logged in with a key is sent there to see it.
    //
    describe('an account refused after a good signature, as a client sees it (#1081)', () => {
        //  a publickey login (query, then signature) and, where the server
        //  steers it there, keyboard-interactive
        function connectThenKeyboard({ username, key }) {
            const result = { ready: false, methodsLeft: [], shown: [] };
            const sshClient = new ssh2.Client();
            let step = 0;
            return new Promise(resolve => {
                const startedAt = Date.now();
                sshClient.on('ready', () => {
                    result.ready = true;
                    sshClient.end();
                });
                sshClient.on('error', err => (result.error = err.message));
                sshClient.on('close', () => {
                    result.elapsedMs = Date.now() - startedAt;
                    result.serverClient = serverClients[serverClients.length - 1];
                    resolve(result);
                });
                sshClient.connect({
                    host: '127.0.0.1',
                    port,
                    username,
                    readyTimeout: 10000,
                    authHandler: (methodsLeft, partial, cb) => {
                        step += 1;
                        if (1 === step) {
                            return cb({ type: 'publickey', username, key });
                        }
                        result.methodsLeft.push(methodsLeft);
                        if (
                            2 === step &&
                            (methodsLeft || []).includes('keyboard-interactive')
                        ) {
                            //  ssh2's client answers a request with no prompts
                            //  itself, without showing it: what the server
                            //  sent is taken from the protocol
                            const handlers = sshClient._protocol._handlers;
                            const infoRequest = handlers.USERAUTH_INFO_REQUEST;
                            handlers.USERAUTH_INFO_REQUEST = (
                                p,
                                name,
                                instructions,
                                prompts
                            ) => {
                                result.shown.push({ name, instructions, prompts });
                                return infoRequest(p, name, instructions, prompts);
                            };
                            return cb({
                                type: 'keyboard-interactive',
                                username,
                                //  a password prompt: no attempt is made
                                prompt: () => sshClient.end(),
                            });
                        }
                        return cb(false);
                    },
                });
            });
        }

        [
            ['disabled', 'is disabled.'],
            ['inactive', 'is waiting for +op activation.'],
            ['locked', 'is locked.'],
        ].forEach(([status, says]) => {
            it(`${status}: the reason, with no prompt, then the end`, async () => {
                const user = addUser({
                    props: {
                        [UserProps.AccountStatus]: String(User.AccountStatus[status]),
                        [UserProps.AccountLockedTs]: new Date().toISOString(),
                    },
                });
                const result = await connectThenKeyboard(user);
                assertNoLogin(result);
                assert.deepEqual(result.methodsLeft[0], ['keyboard-interactive']);
                assert.equal(result.shown.length, 1, JSON.stringify(result.shown));
                assert.equal(result.shown[0].instructions, `${user.username} ${says}`);
                assert.deepEqual(result.shown[0].prompts, []);
                if ('locked' === status) {
                    assert.ok(result.elapsedMs >= 1900, `${result.elapsedMs}ms`);
                }
            });
        });

        it('a key that is not registered: no reason shown, all methods offered', async () => {
            const user = addUser({
                props: {
                    [UserProps.AccountStatus]: String(User.AccountStatus.disabled),
                },
            });
            const result = await connectThenKeyboard({ ...user, key: newKey() });
            assertNoLogin(result);
            assert.deepEqual([...result.methodsLeft[0]].sort(), [
                'keyboard-interactive',
                'password',
                'publickey',
            ]);
            //  keyboard-interactive asks for a password, as for any account
            assert.equal(result.shown.length, 1);
            assert.equal(result.shown[0].prompts.length, 1);
            assert.match(result.shown[0].prompts[0].prompt, /password/);
            assert.ok(!/disabled/.test(result.shown[0].instructions || ''));
        });
    });

    const newKey = (type = 'ed25519', bits) =>
        ssh2.utils.parseKey(generateKeys(type, bits ? { bits } : {}).private);

    //
    //  A disabled or inactive account is answered before the password or key
    //  is looked at: the same whether or not it is right.
    //
    describe('a disabled or inactive account, by password', () => {
        const RightPass = 'right-pass';
        let passProps;
        let derives;
        let standIns;
        let savedDerive;

        before(done => {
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

        beforeEach(() => {
            derives = 0;
            standIns = 0;
            savedDerive = User.generatePasswordDerivedKey;
            User.generatePasswordDerivedKey = (...args) => {
                //  apart: the stand-in a password login refused before its
                //  check derives, so it takes as long (#1179)
                if (User.unknownUserSalt() === args[1]) {
                    ++standIns;
                } else {
                    ++derives;
                }
                return savedDerive.apply(User, args);
            };
        });

        afterEach(() => {
            User.generatePasswordDerivedKey = savedDerive;
        });

        //
        //  Log in as |username| with |password| by |method|, and see what the
        //  client is told: |methodsLeft| at each failure, |shown| (each
        //  keyboard-interactive request: its instructions and prompts) and
        //  |serverClosed| (the server ended the connection rather than
        //  waiting for another try). As OpenSSH does, a client steered to
        //  keyboard-interactive goes there (#1081); asked for a password
        //  again, it gives up.
        //
        function passwordLogin({ username, password, method }) {
            return new Promise(resolve => {
                const out = { ready: false, methodsLeft: [], shown: [] };
                const sshClient = new ssh2.Client();
                let step = 0;
                let closed = false;
                let passwordPrompts = 0;

                const giveUpUnlessClosed = after => {
                    setTimeout(() => {
                        if (!closed) {
                            out.serverClosed = false;
                            after();
                        }
                    }, 500);
                };

                const keyboard = () => {
                    //  ssh2's client answers a request with no prompts itself,
                    //  without showing it: what the server sent is taken
                    //  from the protocol
                    const handlers = sshClient._protocol._handlers;
                    const infoRequest = handlers.USERAUTH_INFO_REQUEST;
                    handlers.USERAUTH_INFO_REQUEST = (p, name, instructions, prompts) => {
                        out.shown.push({
                            instructions,
                            prompts: (prompts || []).map(pr => pr.prompt),
                        });
                        return infoRequest(p, name, instructions, prompts);
                    };
                    return {
                        type: 'keyboard-interactive',
                        username,
                        prompt: (name, instructions, lang, prompts, finish) => {
                            //  only the login itself answers the password
                            if (
                                'keyboard-interactive' === method &&
                                0 === passwordPrompts++
                            ) {
                                return finish([password]);
                            }
                            giveUpUnlessClosed(() => sshClient.end());
                        },
                    };
                };

                sshClient.on('ready', () => {
                    out.ready = true;
                    sshClient.end();
                });
                sshClient.on('error', err => (out.error = err.message));
                sshClient.on('close', () => {
                    closed = true;
                    if (undefined === out.serverClosed) {
                        out.serverClosed = true;
                    }
                    out.serverClient = serverClients[serverClients.length - 1];
                    resolve(out);
                });
                sshClient.connect({
                    host: '127.0.0.1',
                    port,
                    username,
                    readyTimeout: 10000,
                    authHandler: (methodsLeft, partial, cb) => {
                        step += 1;
                        if (1 === step) {
                            return cb(
                                'password' === method
                                    ? { type: 'password', username, password }
                                    : keyboard()
                            );
                        }
                        out.methodsLeft.push(methodsLeft);
                        if (
                            2 === step &&
                            'password' === method &&
                            _.isEqual(methodsLeft, ['keyboard-interactive'])
                        ) {
                            return cb(keyboard());
                        }
                        //  (the handler must return nothing: ssh2 takes a
                        //  value returned as the next method to try)
                        giveUpUnlessClosed(() => cb(false));
                        return;
                    },
                });
            });
        }

        //  what the client could tell apart
        const outcome = r => ({
            ready: r.ready,
            methodsLeft: r.methodsLeft,
            shown: r.shown.map(sh => ({
                instructions: (sh.instructions || '').replace(/pkuser\d+/g, 'USER'),
                prompts: sh.prompts.map(pr => pr.replace(/pkuser\d+/g, 'USER')),
            })),
            serverClosed: r.serverClosed,
        });

        ['disabled', 'inactive'].forEach(status => {
            ['password', 'keyboard-interactive'].forEach(method => {
                it(`${status}, ${method}: the right and a wrong password get the same answer, unchecked`, async () => {
                    const user = addUser({
                        keyType: 'none',
                        props: Object.assign(
                            {
                                [UserProps.AccountStatus]: String(
                                    User.AccountStatus[status]
                                ),
                            },
                            passProps
                        ),
                    });
                    const right = await passwordLogin({
                        ...user,
                        password: RightPass,
                        method,
                    });
                    const wrong = await passwordLogin({
                        ...user,
                        password: 'wrong-pass',
                        method,
                    });
                    assertNoLogin(right);
                    assertNoLogin(wrong);
                    assert.deepEqual(outcome(wrong), outcome(right));
                    assert.equal(right.serverClosed, true, 'the connection is ended');
                    //  the reason, as a keyboard-interactive request with no
                    //  prompts (#1081)
                    const refusal = right.shown[right.shown.length - 1];
                    assert.match(
                        refusal.instructions,
                        'disabled' === status ? /is disabled/ : /activation/
                    );
                    assert.deepEqual(refusal.prompts, []);
                    assert.equal(derives, 0, 'no password was checked');
                    assert.equal(standIns, 2, 'one stand-in each');
                    assert.equal(
                        getProp(user.userId, UserProps.FailedLoginAttempts),
                        undefined
                    );
                });
            });
        });

        it('an active account: a wrong password is a plain failure, as before', async () => {
            const user = addUser({ keyType: 'none', props: passProps });
            const wrong = await passwordLogin({
                ...user,
                password: 'wrong-pass',
                method: 'password',
            });
            assertNoLogin(wrong);
            assert.equal(wrong.methodsLeft.length, 1);
            assert.ok(wrong.methodsLeft[0].includes('password'));
            assert.equal(wrong.serverClosed, false);
            assert.equal(derives, 1);
            assert.equal(standIns, 0);
            assert.equal(getProp(user.userId, UserProps.FailedLoginAttempts), '1');
        });

        it('a good signature with a key that is not the user, on a disabled account, gets the status answer', async () => {
            const user = addUser({
                props: { [UserProps.AccountStatus]: String(User.AccountStatus.disabled) },
            });
            const result = await connect({
                username: user.username,
                key: newKey(),
                mode: 'signedNoQuery',
            });
            assert.equal(result.signedSent, true);
            assertNoLogin(result);
            const reasons = failedLoginReasons(result);
            assert.equal(reasons.length, 1, JSON.stringify(reasons));
            assert.match(reasons[0], /Account disabled/);
        });
    });

    describe('a good signature made with another key', () => {
        it('is refused with the user key offered and no query', async () => {
            const user = addUser();
            const result = await connect({
                username: user.username,
                key: newKey(),
                offer: user.key,
                mode: 'signedNoQuery',
            });
            assert.equal(result.signedSent, true);
            assertNoLogin(result);
        });

        it('is refused with the user key offered after a query', async () => {
            const user = addUser();
            const result = await connect({
                username: user.username,
                key: newKey(),
                offer: user.key,
            });
            assert.equal(result.pkOk, true, 'the user key is answered PK_OK');
            assert.equal(result.signedSent, true);
            assertNoLogin(result);
        });

        it('is refused for an RSA key offered with another RSA key signing', async () => {
            const user = addUser({ keyType: 'rsa', bits: 2048 });
            const result = await connect({
                username: user.username,
                key: newKey('rsa', 2048),
                offer: user.key,
                algo: ['rsa-sha2-256', 'sha256'],
            });
            assert.equal(result.pkOk, true);
            assertNoLogin(result);
        });
    });

    describe('a junk signature for other key types', () => {
        [
            ['RSA', { keyType: 'rsa', bits: 2048 }, Buffer.alloc(256, 0x41)],
            ['RSA (short)', { keyType: 'rsa', bits: 2048 }, Buffer.alloc(64, 0x41)],
            //  ssh2 itself ends the connection for this one: junk does not
            //  decode as an ECDSA signature
            ['ECDSA', { keyType: 'ecdsa', bits: 256 }, Buffer.alloc(64, 0x41)],
        ].forEach(([label, keyOpts, junk]) => {
            it(`is refused for a registered ${label} key, without a query`, async () => {
                const user = addUser(keyOpts);
                const result = await connect({ ...user, mode: 'junkNoQuery', junk });
                assert.equal(result.signedSent, true);
                assertNoLogin(result);
            });

            it(`is refused for a registered ${label} key, after a query`, async () => {
                const user = addUser(keyOpts);
                const algo =
                    'rsa' === keyOpts.keyType ? ['rsa-sha2-256', 'sha256'] : undefined;
                const result = await connect({
                    ...user,
                    mode: 'junkAfterQuery',
                    junk,
                    algo,
                });
                assert.equal(result.pkOk, true);
                assertNoLogin(result);
            });
        });
    });

    describe('an RSA signature made with another hash than the request names', () => {
        [
            ['rsa-sha2-512', 'sha256'],
            ['rsa-sha2-256', 'sha512'],
            ['rsa-sha2-256', 'sha1'],
            ['ssh-rsa', 'sha256'],
        ].forEach(algo => {
            it(`is refused: ${algo[0]} named, signed with ${algo[1]}`, async () => {
                const user = addUser({ keyType: 'rsa', bits: 2048 });
                const result = await connect({ ...user, algo, mode: 'signedNoQuery' });
                assert.equal(result.signedSent, true);
                assertNoLogin(result);
            });
        });
    });

    describe('a key blob that is not what the request says', () => {
        it('is refused when the request names another key type', async () => {
            //  the user's ECDSA key, in a request that says ssh-ed25519
            const user = addUser({ keyType: 'ecdsa', bits: 256 });
            const result = await connect({
                ...user,
                algo: ['ssh-ed25519', undefined],
                mode: 'signedNoQuery',
            });
            assert.equal(result.signedSent, true);
            assertNoLogin(result);
        });
    });

    describe('failedLogin.disconnect', () => {
        let savedDisconnect;
        before(() => {
            savedDisconnect = config.users.failedLogin.disconnect;
            config.users.failedLogin.disconnect = 3;
        });
        after(() => {
            config.users.failedLogin.disconnect = savedDisconnect;
        });

        //  as a client (an ssh-agent, say) offering several keys in turn does
        function connectWithKeys(username, keys) {
            return new Promise(resolve => {
                const result = { ready: false };
                const sshClient = new ssh2.Client();
                sshClient.on('ready', () => {
                    result.ready = true;
                    sshClient.end();
                });
                sshClient.on('error', err => (result.error = err.message));
                sshClient.on('close', () => {
                    result.serverClient = serverClients[serverClients.length - 1];
                    return resolve(result);
                });
                sshClient.connect({
                    host: '127.0.0.1',
                    port,
                    username,
                    readyTimeout: 10000,
                    authHandler: keys.map(key => ({ type: 'publickey', username, key })),
                });
            });
        }

        it('with 3, two keys that are not registered and then the right one logs in', async () => {
            const user = addUser();
            const result = await connectWithKeys(user.username, [
                newKey(),
                newKey(),
                user.key,
            ]);
            assertLoggedIn(result, user);
            //  a login clears them
            assert.equal(getProp(user.userId, UserProps.FailedLoginAttempts), undefined);
        });

        it('with 3, three keys that are not registered end the connection first', async () => {
            const user = addUser();
            const result = await connectWithKeys(user.username, [
                newKey(),
                newKey(),
                newKey(),
                user.key,
            ]);
            assertNoLogin(result);
            assert.equal(result.serverClient.sessionFailedLoginAttempts, 3);
            assert.equal(getProp(user.userId, UserProps.FailedLoginAttempts), undefined);
        });

        it('with 3, and lockAccount 3, four agent keys never lock the account', async () => {
            const savedLock = config.users.failedLogin.lockAccount;
            config.users.failedLogin.lockAccount = 3;
            try {
                const user = addUser();
                for (let i = 0; i < 4; ++i) {
                    const result = await connectWithKeys(user.username, [
                        newKey(),
                        newKey(),
                        newKey(),
                        user.key,
                    ]);
                    assert.equal(result.ready, false);
                }
                assert.equal(
                    getProp(user.userId, UserProps.AccountStatus),
                    String(User.AccountStatus.active)
                );
                //  with fewer keys loaded, the user gets in
                assertLoggedIn(
                    await connectWithKeys(user.username, [newKey(), user.key]),
                    user
                );
            } finally {
                config.users.failedLogin.lockAccount = savedLock;
            }
        });
    });

    describe('failedLogin.lockAccount', () => {
        let savedLock;
        before(() => {
            savedLock = config.users.failedLogin.lockAccount;
            config.users.failedLogin.lockAccount = 3;
        });
        after(() => {
            config.users.failedLogin.lockAccount = savedLock;
        });

        it('with 3, keys refused in queries do not count toward it', async () => {
            const user = addUser();
            for (let i = 0; i < 3; ++i) {
                const result = await connect({
                    ...user,
                    key: newKey(),
                    mode: 'queryOnly',
                });
                assert.equal(result.pkOk, false);
            }
            assert.equal(
                getProp(user.userId, UserProps.AccountStatus),
                String(User.AccountStatus.active)
            );
            assert.equal(getProp(user.userId, UserProps.FailedLoginAttempts), undefined);
            assertLoggedIn(await connect(user), user);
        });

        //  a client that signs with each key it has without asking first
        //  (paramiko, say): like a refused query, toward disconnect only
        it('with 3, good signatures with a key that is not registered do not count toward it', async () => {
            const user = addUser();
            for (let i = 0; i < 3; ++i) {
                const result = await connect({
                    ...user,
                    key: newKey(),
                    mode: 'signedNoQuery',
                });
                assert.equal(result.serverClient.sessionFailedLoginAttempts, 1);
            }
            assert.equal(
                getProp(user.userId, UserProps.AccountStatus),
                String(User.AccountStatus.active)
            );
            assert.equal(getProp(user.userId, UserProps.FailedLoginAttempts), undefined);
            assertLoggedIn(await connect(user), user);
        });

        it('while locked, the right key and another key get the same answer', async () => {
            const user = addUser({
                props: {
                    [UserProps.AccountStatus]: String(User.AccountStatus.locked),
                    [UserProps.AccountLockedPrevStatus]: String(
                        User.AccountStatus.active
                    ),
                    [UserProps.AccountLockedTs]: new Date().toISOString(),
                },
            });
            const right = await connect({ ...user, mode: 'signedNoQuery' });
            const other = await connect({
                ...user,
                key: newKey(),
                mode: 'signedNoQuery',
            });
            for (const result of [right, other]) {
                assertNoLogin(result);
                assert.deepEqual(failedLoginReasons(result), [
                    'Access denied: Account is locked',
                ]);
                assert.ok(result.elapsedMs >= 1900, `${result.elapsedMs}ms`);
            }
            assert.equal(right.error, other.error);
        });
    });

    describe('a password change request', () => {
        it('is refused, not thrown on, and not counted', async () => {
            const user = addUser();
            const result = await new Promise(resolve => {
                const out = { ready: false };
                const sshClient = new ssh2.Client();
                let asked = false;
                sshClient.on('ready', () => {
                    out.ready = true;
                    sshClient.end();
                });
                sshClient.on('error', err => (out.error = err.message));
                sshClient.on('close', () => {
                    out.serverClient = serverClients[serverClients.length - 1];
                    resolve(out);
                });
                sshClient.connect({
                    host: '127.0.0.1',
                    port,
                    username: user.username,
                    readyTimeout: 10000,
                    authHandler: (methodsLeft, partial, cb) => {
                        if (asked) {
                            return cb(false);
                        }
                        asked = true;
                        //  old and new passwords (RFC 4252 section 8)
                        const proto = sshClient._protocol;
                        const authPassword = proto.authPassword.bind(proto);
                        proto.authPassword = (name, password) =>
                            authPassword(name, password, 'a-new-password');
                        return cb({
                            type: 'password',
                            username: user.username,
                            password: 'old',
                        });
                    },
                });
            });
            assertNoLogin(result);
            assert.match(String(result.error), /authentication methods failed/);
            assert.equal(result.serverClient.sessionFailedLoginAttempts, undefined);
            assert.ok(
                !result.serverClient.log.entries.some(e =>
                    /SSH connection error/.test(e.msg)
                ),
                'no connection error'
            );
        });
    });

    //
    //  #1081: a locked account's answer waits SlowRefusalMs, but the
    //  connection is refused at once. A client that answers the password
    //  prompt and then sends another request (ssh2 aborts the first and
    //  hands over the second while the first is still being checked) gets
    //  the refusal for it, not a login attempt.
    //
    //  That the abandoned request is then not answered cannot be seen from
    //  here: the answer would be message 60, which a client reads according
    //  to its current request, and ssh2 drops it for a 'none' request. See
    //  test/login_servers.test.js for that part.
    //
    describe('a request sent while a locked account answer waits (#1081)', () => {
        it('is refused, with no second login attempt', async () => {
            const user = addUser({
                props: {
                    [UserProps.AccountStatus]: String(User.AccountStatus.locked),
                    [UserProps.AccountLockedTs]: new Date().toISOString(),
                },
            });
            const result = await new Promise(resolve => {
                const out = { ready: false, infoRequests: [], methodsLeft: [] };
                const sshClient = new ssh2.Client();
                let step = 0;
                sshClient.on('ready', () => {
                    out.ready = true;
                    sshClient.end();
                });
                sshClient.on('error', err => (out.error = err.message));
                sshClient.on('close', () => {
                    out.serverClient = serverClients[serverClients.length - 1];
                    resolve(out);
                });
                sshClient.connect({
                    host: '127.0.0.1',
                    port,
                    username: user.username,
                    readyTimeout: 10000,
                    authHandler: (methodsLeft, partial, cb) => {
                        step += 1;
                        if (1 === step) {
                            const handlers = sshClient._protocol._handlers;
                            const infoRequest = handlers.USERAUTH_INFO_REQUEST;
                            handlers.USERAUTH_INFO_REQUEST = (
                                p,
                                name,
                                instr,
                                prompts
                            ) => {
                                out.infoRequests.push({ instr, prompts });
                                return infoRequest(p, name, instr, prompts);
                            };
                            return cb({
                                type: 'keyboard-interactive',
                                username: user.username,
                                prompt: (name, instr, lang, prompts, finish) => {
                                    finish(['a-password']);
                                    //  once the server has decided (the lock
                                    //  is checked first, well before 2 s),
                                    //  another request
                                    setTimeout(
                                        () => sshClient._protocol.authNone(user.username),
                                        300
                                    );
                                },
                            });
                        }
                        //  the answer to the second request; wait past
                        //  SlowRefusalMs to see whether the first is answered
                        out.methodsLeft.push(methodsLeft);
                        setTimeout(() => cb(false), 2500);
                    },
                });
            });
            assertNoLogin(result);
            //  refused: steered to keyboard-interactive to be shown why, where
            //  a request that is not refused gets every method
            assert.deepEqual(result.methodsLeft, [['keyboard-interactive']]);
            assert.equal(result.infoRequests.length, 1, 'the password prompt');
            assert.equal(result.infoRequests[0].prompts.length, 1);
            //  one login attempt: the first request's; locked is not counted
            assert.deepEqual(
                result.serverClient.log.entries
                    .filter(e => /Failed login attempt/.test(e.msg))
                    .map(e => e.obj.reason),
                ['Access denied: Account is locked']
            );
        });
    });

    //
    //  One login at a time per connection (RFC 4252 section 5). ssh2 hands
    //  over a request that comes after a keyboard-interactive answer at
    //  once, while that answer's password may still be checked: the SSH
    //  server holds it until the login in flight is done.
    //
    describe('one login at a time per connection', () => {
        const RightPass = 'right-pass';
        let passProps;
        let track;
        let saved;
        let derive;

        before(done => {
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

        beforeEach(() => {
            //
            //  started: logins (authenticateFactor1() calls). derived:
            //  passwords actually hashed. A login replaced before its
            //  password is hashed is given up on as no attempt, and counts
            //  as no failure; whether that happens depends on how the
            //  client's packets arrive (one read or several, #1323), so
            //  failures are compared with |derived|, not |started|.
            //  onDerive(password), when set, is called as a password's
            //  derivation is asked for, the login well under way.
            //
            track = {
                started: 0,
                inFlight: 0,
                maxInFlight: 0,
                derived: 0,
                onDerive: null,
            };
            saved = {
                authenticateFactor1: User.prototype.authenticateFactor1,
                derive: User.generatePasswordDerivedKey,
                disconnect: config.users.failedLogin.disconnect,
            };
            derive = saved.derive;
            User.generatePasswordDerivedKey = function (password, salt, options, cb) {
                if ('function' === typeof options) {
                    cb = options;
                    options = User.PBKDF2;
                }
                if (track.onDerive) {
                    track.onDerive(password);
                }
                return derive.call(User, password, salt, options, (err, dk) => {
                    if (!err) {
                        track.derived += 1;
                    }
                    return cb(err, dk);
                });
            };
            User.prototype.authenticateFactor1 = function (authInfo, cb) {
                track.started += 1;
                track.inFlight += 1;
                track.maxInFlight = Math.max(track.maxInFlight, track.inFlight);
                return saved.authenticateFactor1.call(this, authInfo, err => {
                    track.inFlight -= 1;
                    return cb(err);
                });
            };
        });

        afterEach(() => {
            User.prototype.authenticateFactor1 = saved.authenticateFactor1;
            User.generatePasswordDerivedKey = saved.derive;
            config.users.failedLogin.disconnect = saved.disconnect;
        });

        //  the right password's check takes |ms| longer
        const slowRightPassword = ms => {
            derive = function (...args) {
                if (RightPass === args[0]) {
                    return setTimeout(() => saved.derive.apply(User, args), ms);
                }
                return saved.derive.apply(User, args);
            };
        };

        const passwordUser = () => addUser({ keyType: 'none', props: passProps });

        //
        //  keyboard-interactive, the client driven by |onPrompt(n, finish,
        //  proto)| for the server's n-th password prompt (1 based)
        //
        function keyboardLogin(username, onPrompt) {
            return new Promise(resolve => {
                const out = { ready: false, prompts: 0 };
                const sshClient = new ssh2.Client();
                let asked = false;
                sshClient.on('ready', () => {
                    out.ready = true;
                    sshClient.end();
                });
                sshClient.on('error', err => (out.error = err.message));
                sshClient.on('close', () => {
                    out.serverClient = serverClients[serverClients.length - 1];
                    resolve(out);
                });
                sshClient.connect({
                    host: '127.0.0.1',
                    port,
                    username,
                    readyTimeout: 10000,
                    authHandler: (methodsLeft, partial, cb) => {
                        if (asked) {
                            return cb(false);
                        }
                        asked = true;
                        return cb({
                            type: 'keyboard-interactive',
                            username,
                            prompt: (name, instructions, lang, prompts, finish) => {
                                out.prompts += 1;
                                if (0 === prompts.length) {
                                    return finish([]);
                                }
                                return onPrompt(
                                    out.prompts,
                                    finish,
                                    sshClient._protocol,
                                    sshClient
                                );
                            },
                        });
                    },
                });
            });
        }

        it('a right password replaced by another request is no login; the held request is answered after it', async () => {
            const user = passwordUser();
            slowRightPassword(300);
            const result = await keyboardLogin(user.username, (n, finish, proto) => {
                if (1 === n) {
                    //  another request once the password is being checked:
                    //  ssh2 drops the first. Sent from the check itself, so
                    //  it comes during it however the packets are framed
                    //  (#1323)
                    track.onDerive = () => {
                        track.onDerive = null;
                        proto.authKeyboard(user.username);
                    };
                }
                finish([RightPass]);
            });
            //  the held request, asked for its password, logs in as any
            assertLoggedIn(result, user);
            assert.equal(result.prompts, 2);
            assert.equal(track.started, 2);
            assert.equal(track.derived, 2, 'both passwords checked');
            assert.equal(track.maxInFlight, 1, 'one login at a time');
            assert.equal(loginEvents().length, 1, 'the second request only');
            //  the first: given up on, as nobody
            assert.ok(
                result.serverClient.connectLog.entries.some(
                    e =>
                        'warn' === e.level &&
                        /another request during login/.test(e.msg) &&
                        user.username === e.obj.username &&
                        //  (no address in this harness)
                        'ip' in e.obj
                ),
                'logged at warn'
            );
        });

        it('a right password replaced in the same read is never checked; the held request is answered after it', async () => {
            const user = passwordUser();
            const result = await keyboardLogin(
                user.username,
                (n, finish, proto, sshClient) => {
                    if (1 !== n) {
                        return finish([RightPass]);
                    }
                    //  the answer and another request in one write, so the
                    //  server reads them together, as it can on any
                    //  connection (#1323): the request comes before the
                    //  password is hashed
                    sshClient._sock.cork();
                    finish([RightPass]);
                    proto.authKeyboard(user.username);
                    process.nextTick(() => sshClient._sock.uncork());
                }
            );
            assertLoggedIn(result, user);
            assert.equal(result.prompts, 2);
            assert.equal(track.derived, 1, 'the held request only');
            assert.equal(track.maxInFlight, 1, 'one login at a time');
            assert.equal(loginEvents().length, 1, 'the second request only');
            assert.ok(
                result.serverClient.connectLog.entries.some(e =>
                    /moved on before its password was checked/.test(e.msg)
                ),
                'logged'
            );
        });

        describe('the per-address limit (#1224)', () => {
            const LoginLimiter = require('../core/login_limiter.js');
            let waits;
            let savedFailedLogin;

            beforeEach(() => {
                LoginLimiter._reset();
                waits = [];
                //  waits a tenth as long, and recorded
                LoginLimiter._setTimer((fn, ms) => {
                    waits.push(ms);
                    return setTimeout(fn, ms / 10);
                });
                savedFailedLogin = Object.assign({}, config.users.failedLogin);
                config.users.failedLogin.perAddress = 1;
                config.users.failedLogin.disconnect = 0;
            });

            afterEach(() => {
                connectAddress = undefined;
                config.users.failedLogin = savedFailedLogin;
                LoginLimiter._setTimer(null);
                LoginLimiter._reset();
            });

            it('a keyboard-interactive request sent during the wait is held, then answered', async () => {
                connectAddress = '203.0.113.40';
                const user = passwordUser();
                const result = await keyboardLogin(
                    user.username,
                    (n, finish, proto, sshClient) => {
                        if (1 === n) {
                            return finish(['wrong-pass']); //  the free one
                        }
                        if (2 === n) {
                            finish(['wrong-pass']); //  waits 1 s (100 ms here)
                            //  meanwhile, another request: the one waiting is
                            //  given up on, unhashed
                            return setTimeout(
                                () => proto.authKeyboard(user.username),
                                30
                            );
                        }
                        //  the held request, asked for its password
                        finish([RightPass]);
                        return sshClient;
                    }
                );
                assertLoggedIn(result, user);
                assert.equal(result.prompts, 3);
                assert.equal(track.maxInFlight, 1, 'one login at a time');
                assert.equal(track.started, 3);
                assert.deepEqual(
                    waits,
                    [1000, 1000],
                    'the given-up one gave its token back'
                );
            });

            it('reconnecting does not reset the budget', async () => {
                connectAddress = '203.0.113.41';
                const user = passwordUser();
                const twoWrong = () =>
                    keyboardLogin(user.username, (n, finish, proto, sshClient) => {
                        if (n <= 2) {
                            return finish(['wrong-pass']);
                        }
                        return sshClient.end();
                    });
                await twoWrong();
                assert.deepEqual(waits, [1000]);
                await twoWrong();
                assert.deepEqual(waits, [1000, 2000, 4000]);
                assert.equal(getProp(user.userId, UserProps.FailedLoginAttempts), '4');
            });

            it('a loopback connection is never slowed', async () => {
                connectAddress = '127.0.0.1';
                const user = passwordUser();
                await keyboardLogin(user.username, (n, finish, proto, sshClient) => {
                    if (n <= 4) {
                        return finish(['wrong-pass']);
                    }
                    return sshClient.end();
                });
                assert.deepEqual(waits, []);
            });
        });

        it('failedLogin.disconnect: no request in the slow refusal wait starts a login', async () => {
            config.users.failedLogin.disconnect = 3;
            const user = passwordUser();
            const result = await keyboardLogin(user.username, (n, finish, proto) => {
                finish(['wrong-pass']);
                if (3 === n) {
                    //  the third failure ends the connection, 2 s later: in
                    //  that time, the right password, two ways
                    setTimeout(() => {
                        proto.authKeyboard(user.username);
                        proto.authInfoRes([RightPass]);
                        proto.authPassword(user.username, RightPass);
                    }, 400);
                }
            });
            assertNoLogin(result);
            assert.equal(track.started, 3, 'exactly disconnect logins');
            assert.equal(getProp(user.userId, UserProps.FailedLoginAttempts), '3');
        });

        it('failedLogin.disconnect: pipelined keyboard-interactive answers are checked one at a time', async () => {
            config.users.failedLogin.disconnect = 3;
            const user = passwordUser();
            const result = await keyboardLogin(user.username, (n, finish, proto) => {
                finish(['wrong-pass']);
                if (1 === n) {
                    for (let i = 0; i < 7; ++i) {
                        proto.authKeyboard(user.username);
                        proto.authInfoRes(['wrong-pass']);
                    }
                }
            });
            assertNoLogin(result);
            assert.equal(track.maxInFlight, 1, 'one login at a time');
            //  a login replaced before its password was hashed is no
            //  attempt (that depends on how the answers arrive, #1323)
            assert.ok(
                track.derived >= 1 && track.derived <= 3,
                `${track.derived} passwords checked`
            );
            //  each one checked counted, the replaced ones too
            assert.equal(
                getProp(user.userId, UserProps.FailedLoginAttempts),
                String(track.derived)
            );
        });

        it('failedLogin.disconnect: pipelined password requests stop at the one that ends the connection', async () => {
            config.users.failedLogin.disconnect = 3;
            const user = passwordUser();
            const result = await new Promise(resolve => {
                const out = { ready: false };
                const sshClient = new ssh2.Client();
                let asked = false;
                sshClient.on('ready', () => {
                    out.ready = true;
                    sshClient.end();
                });
                sshClient.on('error', err => (out.error = err.message));
                sshClient.on('close', () => {
                    out.serverClient = serverClients[serverClients.length - 1];
                    resolve(out);
                });
                sshClient.connect({
                    host: '127.0.0.1',
                    port,
                    username: user.username,
                    readyTimeout: 10000,
                    authHandler: (methodsLeft, partial, cb) => {
                        if (asked) {
                            return; //  the pipelined ones are answered first
                        }
                        asked = true;
                        const proto = sshClient._protocol;
                        for (let i = 0; i < 5; ++i) {
                            proto.authPassword(user.username, 'wrong-pass');
                        }
                        return cb({
                            type: 'password',
                            username: user.username,
                            password: 'wrong-pass',
                        });
                    },
                });
            });
            assertNoLogin(result);
            assert.equal(track.started, 3, 'none after the third');
        });

        //  run |fn| with uncaught exceptions recorded instead of reported
        async function catchingUncaught(fn) {
            const uncaught = [];
            const listeners = process.listeners('uncaughtException');
            process.removeAllListeners('uncaughtException');
            process.on('uncaughtException', e => uncaught.push(e.message));
            try {
                return { result: await fn(), uncaught };
            } finally {
                process.removeAllListeners('uncaughtException');
                listeners.forEach(l => process.on('uncaughtException', l));
            }
        }

        it('a publickey query held behind a keyboard-interactive answer: the connection is ended, nothing is thrown', async () => {
            const user = addUser({ props: passProps });
            const startedAt = Date.now();
            const { result, uncaught } = await catchingUncaught(() =>
                keyboardLogin(user.username, (n, finish, proto, sshClient) => {
                    finish(['wrong-pass']);
                    if (1 === n) {
                        //  at once, a query for the user's own key
                        proto.authPK(user.username, user.key);
                        setTimeout(() => sshClient.end(), 4000);
                    }
                })
            );
            assert.deepEqual(uncaught, []);
            assertNoLogin(result);
            assert.ok(Date.now() - startedAt < 3000, 'ended by the server');
            assert.equal(track.started, 1);
            assert.ok(
                result.serverClient.connectLog.entries.some(
                    e => 'warn' === e.level && /could not be sent/.test(e.msg)
                ),
                'logged'
            );
        });

        it('a keyboard-interactive request replaced while its retry prompt is made is not prompted again', async () => {
            const user = passwordUser();
            const theme = require('../core/theme.js');
            const getThemeArt = theme.getThemeArt;
            let sshClientRef;
            //  the retry prompt's art is read slowly: meanwhile the client
            //  sends another request
            theme.getThemeArt = (opts, cb) => {
                if ('SSHPMPT.ASC' !== opts.name) {
                    return getThemeArt.call(theme, opts, cb);
                }
                setImmediate(() => {
                    sshClientRef._protocol.authNone(user.username);
                    setTimeout(() => cb(new Error('no art')), 200);
                });
            };
            let result;
            try {
                result = await keyboardLogin(
                    user.username,
                    (n, finish, proto, sshClient) => {
                        sshClientRef = sshClient;
                        finish(['wrong-pass']);
                    }
                );
            } finally {
                theme.getThemeArt = getThemeArt;
            }
            assertNoLogin(result);
            assert.equal(result.prompts, 1, 'no prompt for the replaced request');
            assert.equal(track.started, 1);
        });

        it('a request replaced once its login went through: the login stands, the connection is ended', async () => {
            const user = passwordUser();
            let held;
            //  the replacing request comes during the login's own steps,
            //  after userLogin() last looked (its already connected check
            //  reads every connection's user)
            clientConnections.push({
                get user() {
                    if (!held) {
                        held = {
                            method: 'none',
                            username: user.username,
                            answers: 0,
                            reject: () => (held.answers += 1),
                            accept: () => (held.answers += 1),
                            prompt: () => (held.answers += 1),
                        };
                        serverClients[serverClients.length - 1].serverConn.emit(
                            'authentication',
                            held
                        );
                    }
                    return { userId: -1 };
                },
            });
            const result = await keyboardLogin(user.username, (n, finish) =>
                finish([RightPass])
            );
            assert.equal(result.ready, false, 'not let in');
            assert.ok(held, 'the request came');
            assert.equal(held.answers, 0, 'the held request is not answered');
            assert.equal(loginEvents().length, 1, 'the login went through');
            assertAcsInStep(result);
            assert.ok(
                result.serverClient.log.entries.some(e =>
                    /Login completed for a request the client had replaced/.test(e.msg)
                ),
                'logged'
            );
        });
    });

    describe('a keyboard-interactive prompt the client abandons', () => {
        it('is no login attempt, and is not counted', async () => {
            //  a user with a password, so that a login attempt would count
            const info = await new Promise((resolve, reject) =>
                User.generatePasswordDerivedKeyAndSalt('a-password', (err, i) =>
                    err ? reject(err) : resolve(i)
                )
            );
            const user = addUser({
                props: {
                    [UserProps.PassPbkdf2Salt]: info.salt,
                    [UserProps.PassPbkdf2Dk]: info.dk,
                    [UserProps.PassHashParams]: JSON.stringify(User.PBKDF2),
                },
            });
            const result = await new Promise(resolve => {
                const out = { ready: false };
                const sshClient = new ssh2.Client();
                let asked = false;
                sshClient.on('ready', () => {
                    out.ready = true;
                    sshClient.end();
                });
                sshClient.on('error', err => (out.error = err.message));
                sshClient.on('close', () => {
                    out.serverClient = serverClients[serverClients.length - 1];
                    resolve(out);
                });
                sshClient.connect({
                    host: '127.0.0.1',
                    port,
                    username: user.username,
                    readyTimeout: 10000,
                    authHandler: (methodsLeft, partial, cb) => {
                        if (asked) {
                            return cb(false);
                        }
                        asked = true;
                        return cb({
                            type: 'keyboard-interactive',
                            username: user.username,
                            //  asked for the password: another request instead
                            prompt: () => {
                                sshClient._protocol.authNone(user.username);
                                setTimeout(() => sshClient.end(), 300);
                            },
                        });
                    },
                });
            });
            //  any login attempt would have finished by now
            await tick(500);
            assertNoLogin(result);
            assert.equal(result.serverClient.sessionFailedLoginAttempts, undefined);
            assert.equal(getProp(user.userId, UserProps.FailedLoginAttempts), undefined);
        });
    });

    describe('SSHClient.isPubKeyBlobFor()', () => {
        const blobWith = (algo, rest) => {
            const name = Buffer.from(algo);
            const len = Buffer.alloc(4);
            len.writeUInt32BE(name.length);
            return Buffer.concat([len, name, rest]);
        };

        [
            ['ssh-ed25519', () => newKey()],
            ['ecdsa-sha2-nistp256', () => newKey('ecdsa', 256)],
            ['ecdsa-sha2-nistp384', () => newKey('ecdsa', 384)],
            ['ecdsa-sha2-nistp521', () => newKey('ecdsa', 521)],
            ['ssh-rsa', () => newKey('rsa', 2048)],
        ].forEach(([algo, make]) => {
            it(`is true for a ${algo} key`, () => {
                const key = make();
                assert.equal(key.type, algo);
                assert.equal(
                    ssh.SSHClient.isPubKeyBlobFor(key.getPublicSSH(), algo),
                    true
                );
            });
        });

        it('is false for a blob of another key type', () => {
            const blob = newKey('ecdsa', 256).getPublicSSH();
            assert.equal(ssh.SSHClient.isPubKeyBlobFor(blob, 'ssh-ed25519'), false);
            assert.equal(
                ssh.SSHClient.isPubKeyBlobFor(blob, 'ecdsa-sha2-nistp384'),
                false
            );
        });

        it('is false for malformed blobs', () => {
            const isFor = ssh.SSHClient.isPubKeyBlobFor;
            assert.equal(isFor(Buffer.alloc(0), 'ssh-ed25519'), false);
            assert.equal(isFor(Buffer.from([0, 0, 0]), 'ssh-ed25519'), false);
            //  a length past the end
            assert.equal(isFor(Buffer.from([0, 0, 0, 0xff, 0x73]), 'ssh-ed25519'), false);
            //  the type and nothing after it
            assert.equal(
                isFor(blobWith('ssh-ed25519', Buffer.alloc(0)), 'ssh-ed25519'),
                false
            );
            //  a text format
            const pem = Buffer.from(
                `-----BEGIN OPENSSH PRIVATE KEY-----\n${'A'.repeat(34000)}\n` +
                    '-----END OPENSSH PRIVATE KEY-----'
            );
            assert.equal(isFor(pem, 'ssh-ed25519'), false);
            assert.equal(
                isFor(blobWith('ssh-ed25519', Buffer.alloc(8)), undefined),
                false
            );
            assert.equal(isFor('ssh-ed25519', 'ssh-ed25519'), false);
        });

        it('is false, quickly, for an oversized blob that is otherwise well formed', () => {
            const big = blobWith('ssh-ed25519', Buffer.alloc(64 * 1024, 0x41));
            const startedAt = process.hrtime.bigint();
            assert.equal(ssh.SSHClient.isPubKeyBlobFor(big, 'ssh-ed25519'), false);
            const ctx = {
                key: { algo: 'ssh-ed25519', data: big },
                blob: big,
                signature: big,
            };
            assert.equal(ssh.SSHClient.isValidPubKeySignature(ctx), false);
            const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
            assert.ok(ms < 20, `${ms}ms`);
        });

        it('keeps garbage away from the key parser', () => {
            const parseKey = ssh2.utils.parseKey;
            let parsed = 0;
            ssh2.utils.parseKey = (...args) => {
                parsed += 1;
                return parseKey(...args);
            };
            try {
                [
                    Buffer.from('-----BEGIN RSA PRIVATE KEY-----\n' + 'A'.repeat(34000)),
                    blobWith('ssh-rsa', Buffer.alloc(32, 0x41)),
                    blobWith('ssh-ed25519', Buffer.alloc(20 * 1024, 0x41)),
                ].forEach(data => {
                    const ctx = {
                        key: { algo: 'ssh-ed25519', data },
                        blob: Buffer.alloc(8),
                        signature: Buffer.alloc(64),
                    };
                    assert.equal(ssh.SSHClient.isValidPubKeySignature(ctx), false);
                });
            } finally {
                ssh2.utils.parseKey = parseKey;
            }
            assert.equal(parsed, 0);
        });
    });

    describe('SSHClient.isValidPubKeySignature()', () => {
        const keys = generateKeys('ed25519');
        const priv = ssh2.utils.parseKey(keys.private);
        const blob = Buffer.from('session id and request');
        const ctxFor = (signature, extra = {}) =>
            Object.assign(
                {
                    key: { algo: 'ssh-ed25519', data: priv.getPublicSSH() },
                    blob,
                    signature,
                },
                extra
            );

        it('is true for a good signature', () => {
            assert.equal(
                ssh.SSHClient.isValidPubKeySignature(ctxFor(priv.sign(blob))),
                true
            );
        });

        it('is false where verify() returns an Error, not false', () => {
            const ctx = ctxFor(priv.sign(blob), { hashAlgo: 'no-such-hash' });
            //  ed25519 ignores the hash; an RSA key does not
            const rsa = ssh2.utils.parseKey(generateKeys('rsa', { bits: 2048 }).private);
            ctx.key = { algo: 'ssh-rsa', data: rsa.getPublicSSH() };
            ctx.signature = rsa.sign(blob, 'sha256');
            assert.ok(rsa.verify(blob, ctx.signature, ctx.hashAlgo) instanceof Error);
            assert.equal(ssh.SSHClient.isValidPubKeySignature(ctx), false);
        });

        it('is false for a key that is not what the request says it is', () => {
            const ctx = ctxFor(priv.sign(blob));
            ctx.key.algo = 'ssh-rsa';
            assert.equal(ssh.SSHClient.isValidPubKeySignature(ctx), false);
        });

        it('is false for missing or malformed parts', () => {
            const good = priv.sign(blob);
            assert.equal(ssh.SSHClient.isValidPubKeySignature(ctxFor(undefined)), false);
            assert.equal(
                ssh.SSHClient.isValidPubKeySignature(ctxFor(good, { blob: undefined })),
                false
            );
            assert.equal(
                ssh.SSHClient.isValidPubKeySignature(
                    ctxFor(good, { key: { algo: 'ssh-ed25519', data: Buffer.from('x') } })
                ),
                false
            );
            assert.equal(ssh.SSHClient.isValidPubKeySignature({}), false);
        });
    });
});
