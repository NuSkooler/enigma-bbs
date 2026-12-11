'use strict';

//
//  Account secrets (password-derived key and salt, 2FA secret and backup
//  codes, reset token, private signing key) must stay out of the log and out
//  of any serialized User.
//

const { strict: assert } = require('assert');
const bunyan = require('bunyan');

const UserProps = require('../core/user_property.js');
const User = require('../core/user.js');
const Log = require('../core/logger.js');
const WebLog = require('../core/web_log.js');

const SecretValues = {
    [UserProps.PassPbkdf2Salt]: 'salt-5f0c2a9e7d1b',
    [UserProps.PassPbkdf2Dk]: 'dk-9a8b7c6d5e4f3a2b1c0d',
    [UserProps.AuthFactor2OTPSecret]: 'OTPSECRETJBSWY3DPEHPK3PXP',
    [UserProps.AuthFactor2OTPBackupCodes]: JSON.stringify(['backup-1111', 'backup-2222']),
    [UserProps.EmailPwResetToken]: 'resettoken-0123456789abcdef',
    //  newlines and a quote, as a value the old regex could not get past
    [UserProps.PrivateActivityPubSigningKey]:
        '-----BEGIN PRIVATE KEY-----\nprivkey-"quoted"-body\n-----END PRIVATE KEY-----',
};

//  the strings that must not appear anywhere in a serialized form
const SecretNeedles = [
    'salt-5f0c2a9e7d1b',
    'dk-9a8b7c6d5e4f3a2b1c0d',
    'OTPSECRETJBSWY3DPEHPK3PXP',
    'backup-1111',
    'backup-2222',
    'resettoken-0123456789abcdef',
    'privkey-',
];

function assertNoSecrets(text, what) {
    for (const needle of SecretNeedles) {
        assert.ok(!text.includes(needle), `${what} contains "${needle}": ${text}`);
    }
}

function makeUser(userId = 9001) {
    const user = new User();
    user.userId = userId;
    user.username = 'secretkeeper';
    user.properties = Object.assign(
        {
            [UserProps.RealName]: 'Keeper Of Secrets',
            [UserProps.LoginCount]: '9',
            [UserProps.PassHashParams]: JSON.stringify(User.PBKDF2),
        },
        SecretValues
    );
    return user;
}

//  a logger as Log.init() makes one, writing lines to |lines|
function makeCapturingLogger(lines) {
    return Log.createLogger({
        name: 'test',
        level: 'trace',
        serializers: Log.standardSerializers(),
        streams: [{ level: 'trace', stream: { write: line => lines.push(line) } }],
    });
}

//
//  A fresh copy of |modulePath|, its module-level logger forwarding to
//  |getTarget()|. Modules capture the logger when loaded, and other test
//  files replace logger.log for good, so a test that reads what a module logs
//  loads its own copy; the cached one is put back for everyone else. It is
//  loaded the usual way first, so the modules it requires are cached with
//  the usual logger and only the copy gets the forwarding one.
//
function loadWithLogger(modulePath, getTarget) {
    const loggerModule = require('../core/logger.js');
    const resolved = require.resolve(modulePath);
    require(resolved);
    const savedLog = loggerModule.log;
    const savedModule = require.cache[resolved];
    const forward = {};
    ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].forEach(level => {
        forward[level] = (...args) => {
            const target = getTarget();
            return target && target[level](...args);
        };
    });
    forward.child = () => forward;

    loggerModule.log = forward;
    delete require.cache[resolved];
    try {
        return require(resolved);
    } finally {
        loggerModule.log = savedLog;
        if (savedModule) {
            require.cache[resolved] = savedModule;
        } else {
            delete require.cache[resolved];
        }
    }
}

describe('Account secrets out of serialized users and logs', function () {
    it('lists the secret properties once, without adding to the property names', () => {
        assert.deepEqual(
            [...UserProps.SecretProperties].sort(),
            Object.keys(SecretValues).sort()
        );
        assert.ok(!Object.values(UserProps).some(v => Array.isArray(v)));
        assert.ok(Object.isFrozen(UserProps.SecretProperties));
    });

    describe('User.toJSON()', function () {
        it('JSON.stringify(user) carries no secret', () => {
            const user = makeUser();
            const json = JSON.stringify(user);
            assertNoSecrets(json, 'JSON.stringify(user)');

            const parsed = JSON.parse(json);
            assert.equal(parsed.userId, 9001);
            assert.equal(parsed.username, 'secretkeeper');
            assert.equal(parsed.properties[UserProps.RealName], 'Keeper Of Secrets');
            assert.ok(parsed.properties[UserProps.PassHashParams]);
            for (const name of UserProps.SecretProperties) {
                assert.ok(!(name in parsed.properties), `${name} serialized`);
            }
        });

        it('leaves the user itself as it was', () => {
            const user = makeUser();
            JSON.stringify(user);
            assert.equal(
                user.getProperty(UserProps.PassPbkdf2Dk),
                SecretValues[UserProps.PassPbkdf2Dk]
            );
            assert.equal(
                user.getProperty(UserProps.AuthFactor2OTPSecret),
                SecretValues[UserProps.AuthFactor2OTPSecret]
            );
        });

        it('keeps fields set on the user later', () => {
            const user = makeUser();
            user.authenticated = true;
            assert.equal(JSON.parse(JSON.stringify(user)).authenticated, true);
        });
    });

    describe('Log.hideSensitive()', function () {
        it('masks string secrets at any depth', () => {
            const out = Log.hideSensitive({
                nested: {
                    deeper: { [UserProps.PassPbkdf2Dk]: 'dk-9a8b7c6d5e4f3a2b1c0d' },
                },
                [UserProps.AuthFactor2OTPSecret]: 'OTPSECRETJBSWY3DPEHPK3PXP',
                [UserProps.PrivateActivityPubSigningKey]:
                    SecretValues[UserProps.PrivateActivityPubSigningKey],
            });
            assertNoSecrets(JSON.stringify(out), 'hideSensitive()');
            assert.equal(out.nested.deeper[UserProps.PassPbkdf2Dk], '********');
            assert.equal(out[UserProps.AuthFactor2OTPSecret], '********');
        });

        it('masks array secrets (backup codes)', () => {
            const out = Log.hideSensitive({
                [UserProps.AuthFactor2OTPBackupCodes]: ['backup-1111', 'backup-2222'],
            });
            assert.equal(out[UserProps.AuthFactor2OTPBackupCodes], '********');
        });

        it('masks the secrets of a plain properties object', () => {
            const out = Log.hideSensitive({ properties: makeUser().properties });
            assertNoSecrets(JSON.stringify(out), 'hideSensitive(properties)');
            assert.equal(out.properties[UserProps.RealName], 'Keeper Of Secrets');
        });

        it('still masks typed passwords and codes, and walks into a key press', () => {
            const out = Log.hideSensitive({
                password: 'hunter2',
                passwordConfirm: 'hunter2',
                authCode: '123456',
                key: { name: 'enter' },
                username: 'secretkeeper',
                empty: { password: '' },
            });
            assert.equal(out.password, '********');
            assert.equal(out.passwordConfirm, '********');
            assert.equal(out.authCode, '********');
            assert.deepEqual(out.key, { name: 'enter' });
            assert.equal(out.username, 'secretkeeper');
            assert.equal(out.empty.password, '');
        });

        it('masks names without regard to case, and any name with password in it', () => {
            const out = Log.hideSensitive({
                Password: 'hunter2',
                newPassword: 'hunter3',
                OLDPASSWORD: 'hunter4',
                AuthCode: '123456',
                Token: 'tok-abc',
                OTP: '654321',
                SysCode: 'SYSCODE-1',
                schemecode: 'SCHEME-1',
                passwordMin: 6,
                username: 'secretkeeper',
            });
            for (const name of [
                'Password',
                'newPassword',
                'OLDPASSWORD',
                'AuthCode',
                'Token',
                'OTP',
                'SysCode',
                'schemecode',
                'passwordMin',
            ]) {
                assert.equal(out[name], '********', name);
            }
            assert.equal(out.username, 'secretkeeper');
        });

        it('masks a Buffer, Map or other non-plain value under a secret name', () => {
            const out = Log.hideSensitive({
                password: Buffer.from('hunter2'),
                token: new Map([['code', '123456']]),
                nested: { authCode: new Uint8Array([1, 2, 3]) },
                key: { name: 'enter' },
            });
            assert.equal(out.password, '********');
            assert.equal(out.token, '********');
            assert.equal(out.nested.authCode, '********');
            assert.deepEqual(out.key, { name: 'enter' });
            assert.ok(!JSON.stringify(out).includes('104')); //  'h' of hunter2
        });

        it('masks the 2FA login form token, in formData and extraArgs', () => {
            const lines = [];
            makeCapturingLogger(lines).trace(
                {
                    formData: { id: 0, submitId: 1, value: { token: '424242' } },
                    extraArgs: { token: '434343', next: 'mainMenu' },
                },
                'Form submit'
            );
            assert.equal(lines.length, 1);
            assert.ok(!lines[0].includes('424242'), lines[0]);
            assert.ok(!lines[0].includes('434343'), lines[0]);
            assert.ok(lines[0].includes('mainMenu'));
        });

        it('masks door credentials in a { config } log field', () => {
            const lines = [];
            makeCapturingLogger(lines).trace(
                {
                    config: {
                        sysCode: 'SYSCODE-1111',
                        authCode: 'AUTHCODE-2222',
                        schemeCode: 'SCHEME-3333',
                        password: 'doorparty-4444',
                        door: 'tw',
                    },
                },
                'door config'
            );
            assert.equal(lines.length, 1);
            for (const needle of [
                'SYSCODE-1111',
                'AUTHCODE-2222',
                'SCHEME-3333',
                'doorparty-4444',
            ]) {
                assert.ok(!lines[0].includes(needle), lines[0]);
            }
            assert.ok(lines[0].includes('"door":"tw"'));
        });

        it('a { user } log field through the standard serializers has no secret', () => {
            const lines = [];
            const user = makeUser();
            makeCapturingLogger(lines).info(
                { user, properties: user.properties },
                'user line'
            );
            assert.equal(lines.length, 1);
            assertNoSecrets(lines[0], 'log line');
            assert.ok(lines[0].includes('secretkeeper'));
        });
    });

    describe('web log requests', function () {
        it('drops credential headers and masks a link token', () => {
            const out = WebLog.serializeRequest({
                connection: { remoteAddress: '127.0.0.1', remotePort: 1234 },
                method: 'GET',
                url: '/_enig/sec/reset_password?token=resettoken-0123456789abcdef',
                headers: {
                    host: 'bbs.example',
                    authorization: 'Bearer abc.def',
                    cookie: 'enig_session=s3ss10n',
                },
            });
            assert.equal(out.url, '/_enig/sec/reset_password?token=********');
            assert.deepEqual(out.headers, { host: 'bbs.example' });
        });

        it('masks a link token in every header, and drops proxy-authorization', () => {
            const token = 'resettoken-0123456789abcdef';
            const out = WebLog.serializeRequest({
                connection: { remoteAddress: '127.0.0.1', remotePort: 1234 },
                method: 'POST',
                url: '/_enig/sec/reset_password',
                headers: {
                    host: 'bbs.example',
                    referer: `https://bbs.example/_enig/sec/reset_password?token=${token}`,
                    'x-original-uri': `/_enig/sec/reset_password?a=1&token=${token}#top`,
                    'x-forwarded-uri': `/_enig/sec/otp_register?token=${token}`,
                    'x-original-url': `/_enig/sec/otp_register?TOKEN=${token}`,
                    'x-rewrite-url': [`/x?token=${token}`],
                    'proxy-authorization': 'Basic dXNlcjpwYXNz',
                    'user-agent': 'test-agent',
                },
            });
            assert.ok(!JSON.stringify(out).includes(token), JSON.stringify(out));
            assert.equal(
                out.headers.referer,
                'https://bbs.example/_enig/sec/reset_password?token=********'
            );
            assert.equal(
                out.headers['x-original-uri'],
                '/_enig/sec/reset_password?a=1&token=********#top'
            );
            assert.ok(!('proxy-authorization' in out.headers));
            assert.equal(out.headers['user-agent'], 'test-agent');
        });

        it('the websocket trace leaves out every credential header', () => {
            assert.deepEqual([...WebLog.CredentialHeaders].sort(), [
                'authorization',
                'cookie',
                'proxy-authorization',
            ]);
            const src = require('fs').readFileSync(
                require.resolve('../core/servers/login/websocket.js'),
                'utf8'
            );
            assert.ok(src.includes('_.omit(req.headers, WebLog.CredentialHeaders)'));
        });

        it('the token pages ask the browser not to send a referrer', () => {
            const fs = require('fs');
            const path = require('path');
            for (const name of [
                'reset_password.template.html',
                'otp_register.template.html',
            ]) {
                const html = fs.readFileSync(
                    path.join(__dirname, '..', 'www', name),
                    'utf8'
                );
                assert.ok(
                    /<meta name="referrer" content="no-referrer">/.test(html),
                    name
                );
            }
        });
    });

    //
    //  The achievement listener logged the whole stat event, and so the User
    //  in it, when it failed. Here the hit count lookup, the first step, fails.
    //  achievement.js captures the logger when it is loaded, and other test
    //  files replace logger.log for good, so a fresh copy is loaded here with
    //  a logger this test owns.
    //
    describe('achievement stat event warning', function () {
        let target; //  where the fresh copy's log calls go
        let Achievements;

        before(() => {
            Achievements = loadWithLogger(
                '../core/achievement.js',
                () => target
            ).Achievements;
        });

        after(() => {
            target = undefined;
        });

        function listeningAchievements() {
            let listener;
            const events = {
                addMultipleEventListener: (_names, l) => {
                    listener = l;
                    return [];
                },
                removeMultipleEventListener: () => {},
                emit: () => {},
            };
            const instance = new Achievements(events);
            instance.config = {
                get: () => ({
                    enabled: true,
                    achievements: {
                        user_login_count: {
                            type: 'userStatSet',
                            statName: UserProps.LoginCount,
                            retroactive: false,
                            match: {
                                2: { title: 'Return Caller', text: 'x', points: 5 },
                            },
                        },
                    },
                }),
            };
            //  the first step fails, and the chain ends in the warning
            instance.loadAchievementHitCount = (user, tag, field, cb) =>
                cb(new Error('hit count lookup failed'));
            instance._buildAchievementIndex();
            instance.monitorUserStatEvents();
            return event => listener(event, 'UserStatSet');
        }

        const settle = () => new Promise(resolve => setTimeout(resolve, 20));

        it('logs identifiers only', async () => {
            const calls = [];
            target = {
                trace() {},
                debug() {},
                info() {},
                error() {},
                fatal() {},
                warn: (...args) => calls.push(args),
            };

            const emit = listeningAchievements();
            emit({ user: makeUser(9002), statName: UserProps.LoginCount, statValue: 2 });
            await settle();

            assert.equal(calls.length, 1, 'the failure is logged');
            const [fields, msg] = calls[0];
            assert.equal(msg, 'Error handling achievement for user stat event');
            assert.deepEqual(Object.keys(fields).sort(), [
                'error',
                'statIncrementBy',
                'statName',
                'statValue',
                'userId',
                'username',
            ]);
            assert.equal(fields.userId, 9002);
            assert.equal(fields.username, 'secretkeeper');
            assert.equal(fields.statName, UserProps.LoginCount);
            assert.equal(fields.statValue, 2);
            assert.equal(fields.error, 'hit count lookup failed');
            assertNoSecrets(JSON.stringify(fields), 'achievement warning');
        });

        it('the written log line for a failed hit count lookup has no secret', async () => {
            const lines = [];
            target = makeCapturingLogger(lines);

            const emit = listeningAchievements();
            emit({ user: makeUser(9003), statName: UserProps.LoginCount, statValue: 2 });
            await settle();

            const warning = lines.find(l =>
                l.includes('Error handling achievement for user stat event')
            );
            assert.ok(warning, `no warning written: ${lines.join('')}`);
            assert.ok(warning.includes('"userId":9003'));
            for (const line of lines) {
                assertNoSecrets(line, 'achievement log line');
            }
        });
    });
    describe('MRC password commands', function () {
        let mrc;
        before(() => {
            mrc = require('../core/mrc.js');
        });

        it('masks the argument of a password command', () => {
            assert.equal(
                mrc.maskPasswordCommand('IDENTIFY hunter2'),
                'IDENTIFY ********'
            );
            assert.equal(
                mrc.maskPasswordCommand('REGISTER hunter2 me@x'),
                'REGISTER ********'
            );
            assert.equal(mrc.maskPasswordCommand('ROOMPASS s3cr3t'), 'ROOMPASS ********');
            assert.equal(
                mrc.maskPasswordCommand('UPDATE password hunter2'),
                'UPDATE password ********'
            );
            assert.equal(
                mrc.maskPasswordCommand('identify hunter2'),
                'identify ********'
            );
            //  leading blanks (/quote with two spaces) still masked
            assert.equal(
                mrc.maskPasswordCommand('  identify hunter2'),
                'identify ********'
            );
            assert.equal(mrc.maskPasswordCommand('UPDATE site x'), 'UPDATE site x');
            assert.equal(mrc.maskPasswordCommand('IAMHERE'), 'IAMHERE');
        });

        it('sendServerMessage() logs the verb only, and still sends the password', () => {
            const logged = [];
            const sent = [];
            const fake = {
                state: { room: 'lobby' },
                log: { debug: (...args) => logged.push(args) },
                sendMessageToMultiplexer: (...args) => sent.push(args),
            };
            mrc.getModule.prototype.sendServerMessage.call(fake, 'IDENTIFY hunter2');
            mrc.getModule.prototype.sendServerMessage.call(
                fake,
                'UPDATE password hunter3'
            );

            assert.equal(logged.length, 2);
            assert.ok(!JSON.stringify(logged).includes('hunter'), JSON.stringify(logged));
            assert.equal(logged[0][0].command, 'IDENTIFY ********');
            assert.equal(sent[0][3], 'IDENTIFY hunter2');
            assert.equal(sent[1][3], 'UPDATE password hunter3');
        });

        it('the multiplexer logs no message body when a client message fails', () => {
            const configModule = require('../core/config.js');
            const previousConfig = configModule._pushTestConfig({
                general: { boardName: 'testbbs', prettyBoardName: '|08XXXXX' },
                chatServers: { mrc: { enabled: true } },
            });
            const logged = [];
            const target = {
                trace() {},
                info() {},
                warn() {},
                error() {},
                fatal() {},
                debug: (...args) => logged.push(args),
            };
            try {
                const { getModule } = loadWithLogger(
                    '../core/servers/chat/mrc_multiplexer.js',
                    () => target
                );
                const mux = new getModule();
                mux.sendToMrcServer = () => {
                    throw new Error('send failed');
                };
                mux.receiveFromClient(
                    { username: 'keeper' },
                    JSON.stringify({
                        from_user: 'keeper',
                        from_room: 'lobby',
                        to_user: 'SERVER',
                        to_site: '',
                        to_room: 'lobby',
                        body: 'IDENTIFY hunter2',
                    })
                );
            } finally {
                configModule._popTestConfig(previousConfig);
            }

            const entry = logged.find(
                ([, msg]) => msg === 'Dodgy message received from client'
            );
            assert.ok(entry, JSON.stringify(logged));
            assert.ok(!JSON.stringify(entry).includes('hunter2'), JSON.stringify(entry));
            assert.equal(entry[0].toUser, 'SERVER');
            assert.equal(entry[0].room, 'lobby');
            assert.equal(entry[0].user, 'keeper');
        });
    });

    describe('menu load trace', function () {
        it("does not log a door menu's config", done => {
            const lines = [];
            let logger = makeCapturingLogger(lines);
            const { loadMenu } = loadWithLogger('../core/menu_util.js', () => logger);

            const client = {
                currentTheme: {
                    menus: {
                        doorBBSLinkTest: {
                            desc: 'BBSLink test',
                            module: 'bbs_link',
                            config: {
                                sysCode: 'SYSCODE-1111',
                                authCode: 'AUTHCODE-2222',
                                schemeCode: 'SCHEME-3333',
                                door: 'tw',
                            },
                        },
                    },
                },
                log: logger,
            };

            loadMenu({ name: 'doorBBSLinkTest', client }, () => {
                logger = undefined;
                const trace = lines.find(l =>
                    l.includes('Creating menu module instance')
                );
                assert.ok(trace, `no trace written: ${lines.join('')}`);
                assert.ok(!('config' in JSON.parse(trace)), trace);
                assert.ok(trace.includes('doorBBSLinkTest'));
                assert.ok(trace.includes('bbs_link'));
                for (const line of lines) {
                    for (const needle of [
                        'SYSCODE-1111',
                        'AUTHCODE-2222',
                        'SCHEME-3333',
                    ]) {
                        assert.ok(!line.includes(needle), line);
                    }
                }
                return done();
            });
        });
    });

    describe('Top X', function () {
        it('refuses a secret user property', () => {
            const { isListableUserProp } = require('../core/top_x.js');
            for (const name of UserProps.SecretProperties) {
                assert.equal(isListableUserProp(name), false, name);
            }
            assert.equal(isListableUserProp(UserProps.LoginCount), true);
            assert.equal(isListableUserProp('not_a_property'), false);
        });
    });

    describe('FTN request subjects', function () {
        it('subjectForLog() leaves out the subject of a request to a robot', () => {
            const { subjectForLog } = require('../core/ftn_util.js');
            for (const name of [
                'AreaFix',
                'areafix',
                'FILEFIX',
                'AreaMgr',
                ' FileMgr ',
                'AllFix',
            ]) {
                assert.equal(subjectForLog(name, 'reqpass-777'), undefined, name);
            }
            assert.equal(subjectForLog('Bob Smith', 'Hello there'), 'Hello there');
            assert.equal(subjectForLog(undefined, 'Hello there'), 'Hello there');
        });

        it('an exported NetMail is logged without its subject, whatever the robot', done => {
            const lines = [];
            let logger = makeCapturingLogger(lines);
            const { getModule } = loadWithLogger(
                '../core/scanner_tossers/ftn_bso.js',
                () => logger
            );
            const record = getModule.prototype.record;
            const fake = {
                exportImmediate: true,
                hasValidConfiguration: () => true,
                isNetMailMessage: () => true,
                exportingStart: () => true,
                exportingEnd: cb => cb(),
                exportNetMailMessagesToUplinks: (uuids, cb) => cb(null),
            };

            record.call(fake, {
                messageUuid: 'b0c5e3c6-0000-4000-8000-000000000001',
                toUserName: 'AreaFix',
                subject: 'reqpass-777',
            });
            //  a robot under another name (a configured rescanTo, say)
            record.call(fake, {
                messageUuid: 'b0c5e3c6-0000-4000-8000-000000000003',
                toUserName: 'SQAFIX',
                subject: 'rescanpass-888',
            });
            setImmediate(() => {
                logger = undefined;
                const exported = lines.filter(l => l.includes('Message exported'));
                assert.equal(exported.length, 2, lines.join(''));
                assert.ok(!exported[0].includes('reqpass-777'), exported[0]);
                assert.ok(exported[0].includes('000000000001'), exported[0]);
                assert.ok(!exported[1].includes('rescanpass-888'), exported[1]);
                assert.ok(exported[1].includes('000000000003'), exported[1]);
                return done();
            });
        });
    });
});

//
//  Every field of every record, on every stream: the log file (a rotating
//  file, made as Log.init() makes it) and a raw RingBuffer (as the WFC quick
//  log adds one), whatever a field is called and however deep the secret is.
//
describe('Log record masking, on every stream', function () {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const util = require('util');

    //  values that must not reach any output
    const Canaries = {
        deepPassword: 'canary-deep-password-1f2e',
        arrayToken: 'canary-array-token-3d4c',
        mixedSecret: 'canary-mixed-secret-5b6a',
        apiKey: 'canary-apikey-7980',
        authPass: 'canary-smtp-pass-a1b2',
        jwtSecret: 'canary-jwt-secret-c3d4',
        privateKeyPass: 'canary-ssh-passphrase-e5f6',
        bufferToken: 'canary-buffer-token-0a0b',
        cyclePassword: 'canary-cycle-password-1c1d',
        childToken: 'canary-child-token-2e2f',
        simpleChildOtp: 'canary-simple-child-otp-3a3b',
        doorKey: 'canary-bbslink-key-4c4d',
    };
    const AllNeedles = [...SecretNeedles, ...Object.values(Canaries)];

    //  harmless fields that must still come through as they are
    const Harmless = {
        username: 'secretkeeper',
        keyName: 'enter',
        passThrough: 'yes-pass-through',
        publicKey: 'ssh-ed25519 AAAAC3-public',
        keyword: 'Seenby',
        limitKey: 'pwResetGet',
        addressKey: '203.0.113.9',
        statusCode: 401,
    };

    function assertClean(text, what) {
        for (const needle of AllNeedles) {
            assert.ok(!text.includes(needle), `${what} contains "${needle}": ${text}`);
        }
        //  a Buffer would come out as bytes: no run of the canary's
        const bytes = Buffer.from(Canaries.bufferToken).toJSON().data.join(',');
        assert.ok(!text.includes(bytes), `${what} contains the Buffer's bytes`);
    }

    function cyclic() {
        const obj = { label: 'loop', password: Canaries.cyclePassword };
        obj.self = obj;
        obj.list = [obj];
        return obj;
    }

    //  one call that has every shape in it
    function logEverything(logger) {
        logger.info(
            {
                //  a whole user logged under a field name with no serializer
                userStatEvent: { user: makeUser(9100), statName: 'login_count' },
                deep: { a: { b: [{ c: { password: Canaries.deepPassword } }] } },
                list: [{ token: Canaries.arrayToken }, { harmless: Harmless.keyword }],
                PassWord: 'canary-not-listed-but-masked',
                SECRET: Canaries.mixedSecret,
                APIKEY: Canaries.apiKey,
                transport: {
                    host: 'smtp.example',
                    auth: { user: 'mailer', pass: Canaries.authPass },
                },
                restApi: { jwtSecret: Canaries.jwtSecret },
                ssh: { privateKeyPass: Canaries.privateKeyPass },
                frame: { token: Buffer.from(Canaries.bufferToken) },
                state: cyclic(),
                door: { key: Canaries.doorKey, door: 'lord' },
                harmless: Object.assign({}, Harmless),
                keyPress: { key: { name: 'enter' } },
            },
            'everything %s',
            'formatted'
        );
    }

    let tempDir;
    let savedLog;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'enig-logmask-'));
        savedLog = Log.log;
    });

    afterEach(() => {
        //  stop rotation timers before the files go
        if (Log.log && Array.isArray(Log.log.streams)) {
            Log.log.streams.forEach(s => {
                [s.stream, s.stream && s.stream.stream].forEach(rfs => {
                    if (rfs instanceof bunyan.RotatingFileStream) {
                        clearTimeout(rfs.timeout);
                    }
                });
            });
        }
        Log.log = savedLog;
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    //  a logger as Log.init() makes one, its rotating file in tempDir
    function makeFileLogger(rotatingFile = {}) {
        const filePath = path.join(tempDir, 'enigma-bbs.log');
        const logger = Log.createLogger({
            name: 'ENiGMA½',
            streams: [
                Object.assign(
                    {
                        type: 'rotating-file',
                        fileName: 'enigma-bbs.log',
                        path: filePath,
                        period: '1d',
                        count: 3,
                        level: 'trace',
                    },
                    rotatingFile
                ),
            ],
            serializers: Log.standardSerializers(),
        });
        Log.log = logger; //  for Log.flush(), addStream(), removeStream()
        return { logger, filePath };
    }

    const flushed = () => new Promise(resolve => Log.flush(resolve));

    function readLines(filePath) {
        return fs
            .readFileSync(filePath, 'utf8')
            .split('\n')
            .filter(l => l.length > 0);
    }

    function addRing(level = 'trace') {
        const ring = new bunyan.RingBuffer({ limit: 50 });
        Log.addStream({ name: 'wfc-ringbuffer', type: 'raw', level, stream: ring });
        return ring;
    }

    it('the log file has no secret, under any field name or depth', async () => {
        const { logger, filePath } = makeFileLogger();
        logEverything(logger);
        await flushed();

        const lines = readLines(filePath);
        assert.equal(lines.length, 1, lines.join('\n'));
        assertClean(lines[0], 'log file');

        const rec = JSON.parse(lines[0]);
        assert.equal(rec.msg, 'everything formatted');
        assert.deepEqual(rec.harmless, Harmless);
        assert.equal(rec.userStatEvent.user.username, 'secretkeeper');
        assert.equal(
            rec.userStatEvent.user.properties[UserProps.RealName],
            'Keeper Of Secrets'
        );
        assert.equal(rec.deep.a.b[0].c.password, '********');
        assert.equal(rec.list[0].token, '********');
        assert.equal(rec.list[1].harmless, 'Seenby');
        assert.equal(rec.PassWord, '********');
        assert.equal(rec.SECRET, '********');
        assert.equal(rec.APIKEY, '********');
        assert.equal(rec.transport.auth.user, 'mailer');
        assert.equal(rec.transport.auth.pass, '********');
        assert.equal(rec.transport.host, 'smtp.example');
        assert.equal(rec.restApi.jwtSecret, '********');
        assert.equal(rec.ssh.privateKeyPass, '********');
        assert.equal(rec.frame.token, '********');
        assert.equal(rec.door.key, '********');
        assert.equal(rec.door.door, 'lord');
        assert.deepEqual(rec.keyPress, { key: { name: 'enter' } });
        assert.equal(rec.state.label, 'loop');
        assert.equal(rec.state.password, '********');
        assert.equal(rec.state.self, '[Circular]');
        assert.equal(rec.name, 'ENiGMA½');
        assert.equal(rec.level, bunyan.INFO);
    });

    it('a raw RingBuffer stream, as the WFC adds one, gets masked records', async () => {
        const { logger, filePath } = makeFileLogger();
        const ring = addRing();
        logEverything(logger);
        logger.debug(
            { nodeId: 2, sessionId: 'abc', token: Canaries.arrayToken },
            'second'
        );
        await flushed();

        assert.equal(ring.records.length, 2);
        assertClean(JSON.stringify(ring.records), 'RingBuffer');
        assertClean(util.inspect(ring.records, { depth: null }), 'RingBuffer (inspect)');

        const [first, second] = ring.records;
        assert.ok(first.time instanceof Date, 'time is a Date, as bunyan gives it');
        assert.equal(first.msg, 'everything formatted');
        assert.deepEqual(first.harmless, Harmless);
        assert.equal(second.nodeId, 2);
        assert.equal(second.sessionId, 'abc');
        assert.equal(second.level, bunyan.DEBUG);
        assert.equal(second.token, '********');

        //  the file got the same, unaffected by the second stream
        const lines = readLines(filePath);
        assert.equal(lines.length, 2);
        lines.forEach(l => assertClean(l, 'log file'));
    });

    it('a child logger has its own fields masked too, simple or not', async () => {
        const { logger, filePath } = makeFileLogger();
        const ring = addRing();
        const child = logger.child({
            nodeId: 7,
            session: { token: Canaries.childToken, kind: 'telnet' },
        });
        const simple = child.child({ otp: Canaries.simpleChildOtp, module: 'MRC' }, true);
        child.info({ username: 'secretkeeper' }, 'child line');
        simple.warn({ user: makeUser(9101) }, 'simple child line');
        await flushed();

        const lines = readLines(filePath);
        assert.equal(lines.length, 2);
        lines.forEach(l => assertClean(l, 'child log file'));
        assertClean(JSON.stringify(ring.records), 'child RingBuffer');

        const [a, b] = lines.map(l => JSON.parse(l));
        assert.equal(a.nodeId, 7);
        assert.equal(a.session.kind, 'telnet');
        assert.equal(a.session.token, '********');
        assert.equal(b.module, 'MRC');
        assert.equal(b.otp, '********');
        assert.equal(b.user.username, 'secretkeeper');
    });

    it('a stream added to a logger directly is masked as well', async () => {
        const { logger } = makeFileLogger();
        const ring = new bunyan.RingBuffer({ limit: 5 });
        const text = [];
        logger.addStream({ type: 'raw', level: 'trace', stream: ring });
        logger.addStream({ level: 'trace', stream: { write: line => text.push(line) } });
        logEverything(logger);
        await flushed();

        assert.equal(ring.records.length, 1);
        assertClean(JSON.stringify(ring.records), 'direct RingBuffer');
        assert.equal(text.length, 1);
        assertClean(text[0], 'direct text stream');
        assert.ok(text[0].endsWith(os.EOL));
        assert.deepEqual(JSON.parse(text[0]).harmless, Harmless);
    });

    it('keeps levels, err stacks, and removes a RingBuffer by identity', async () => {
        const { logger, filePath } = makeFileLogger({ level: 'info' });
        const warnRing = addRing('warn');
        const otherRing = addRing('trace');

        logger.debug({ token: Canaries.arrayToken }, 'below the file level');
        logger.info('info line');
        const err = new Error('boom');
        err.password = Canaries.deepPassword; //  not picked by the err serializer
        logger.warn({ err, extra: { secret: Canaries.mixedSecret } }, 'warn line');
        logger.error(err); //  log.error(err) form

        Log.removeStream(warnRing);
        logger.error('after removal');
        await flushed();

        const lines = readLines(filePath).map(l => JSON.parse(l));
        assert.deepEqual(
            lines.map(l => l.msg),
            ['info line', 'warn line', 'boom', 'after removal']
        );
        assert.equal(lines[1].err.message, 'boom');
        assert.ok(lines[1].err.stack.includes('boom'));
        assert.equal(lines[1].extra.secret, '********');
        assert.ok(lines[2].err.stack.includes('boom'));
        assertClean(fs.readFileSync(filePath, 'utf8'), 'log file');

        assert.deepEqual(
            warnRing.records.map(r => r.msg),
            ['warn line', 'boom'],
            'the warn ring got warn and up, until removed'
        );
        assert.equal(otherRing.records.length, 5, 'the other ring is still attached');
        assert.equal(
            Log.log.streams.some(
                s => s.stream === warnRing || s.stream.stream === warnRing
            ),
            false
        );
        assert.equal(Log.log.streams.length, 2);
    });

    it('rotates the masked file as configured', async () => {
        //  a log file from before the last rotation time: bunyan rotates it
        //  as soon as the stream opens, as it does at startup
        const filePath = path.join(tempDir, 'enigma-bbs.log');
        fs.writeFileSync(filePath, '{"msg":"from yesterday"}\n');
        const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
        fs.utimesSync(filePath, old, old);

        const { logger } = makeFileLogger({ period: '1d', count: 2 });
        const rfs = Log.log.streams[0].stream.stream;
        assert.ok(rfs instanceof bunyan.RotatingFileStream);
        logger.info({ token: Canaries.arrayToken }, 'during rotation'); //  queued
        if (rfs.rotating) {
            await new Promise(resolve => rfs.once('drain', resolve));
        }
        logger.info({ password: Canaries.deepPassword }, 'after rotation');
        await flushed();

        assert.equal(
            fs.readFileSync(`${filePath}.0`, 'utf8'),
            '{"msg":"from yesterday"}\n'
        );
        const lines = readLines(filePath);
        assert.deepEqual(
            lines.map(l => JSON.parse(l).msg),
            ['during rotation', 'after rotation']
        );
        lines.forEach(l => assertClean(l, 'rotated log file'));
    });

    it('the web log masks every field too', async () => {
        const configModule = require('../core/config.js');
        const previous = configModule._pushTestConfig({
            paths: { logs: tempDir },
            contentServers: {
                web: {
                    logging: {
                        rotatingFile: {
                            level: 'trace',
                            type: 'rotating-file',
                            fileName: 'enigma-bbs.web.log',
                            period: '1d',
                            count: 3,
                        },
                    },
                },
            },
        });
        //  web_log.js captured config.js's get when it was loaded: a fresh
        //  copy sees the config pushed here; the cached one is put back
        const resolved = require.resolve('../core/web_log.js');
        const cached = require.cache[resolved];
        let webLog;
        try {
            delete require.cache[resolved];
            webLog = require(resolved).createWebLog();
        } finally {
            require.cache[resolved] = cached;
            configModule._popTestConfig(previous);
        }
        Log.log = webLog; //  for flush() and the timer cleanup

        webLog.child({ webHandler: 'RestApi' }).info(
            {
                req: {
                    connection: { remoteAddress: '127.0.0.1', remotePort: 1 },
                    method: 'POST',
                    url: `/api/v1/auth?token=${Canaries.arrayToken}`,
                    headers: { host: 'bbs.example', authorization: 'Bearer abc' },
                },
                body: { username: 'secretkeeper', password: Canaries.deepPassword },
                result: { apiKey: Canaries.apiKey, user: makeUser(9102) },
            },
            'web line'
        );
        await flushed();

        const text = fs.readFileSync(path.join(tempDir, 'enigma-bbs.web.log'), 'utf8');
        assertClean(text, 'web log');
        const rec = JSON.parse(text.trim());
        assert.equal(rec.body.username, 'secretkeeper');
        assert.equal(rec.body.password, '********');
        assert.equal(rec.result.apiKey, '********');
        assert.equal(rec.req.headers.host, 'bbs.example');
        assert.ok(!('authorization' in rec.req.headers));
        assert.equal(rec.webHandler, 'RestApi');
    });

    it('a record that cannot be serialized is replaced, not written raw', async () => {
        const { logger, filePath } = makeFileLogger();
        const ring = addRing();
        logger.info({ big: 10n, password: Canaries.deepPassword }, 'bigint line');
        await flushed();

        const text = fs.readFileSync(filePath, 'utf8');
        assertClean(text, 'log file');
        const rec = JSON.parse(text.trim());
        assert.equal(rec.msg, 'bigint line');
        assert.ok(/could not be serialized/.test(rec.logError), text);
        assertClean(JSON.stringify(ring.records), 'RingBuffer');
    });

    it('the WFC quick log adds and removes its RingBuffer through Log', () => {
        const src = fs.readFileSync(require.resolve('../core/wfc.js'), 'utf8');
        assert.ok(/Log\.addStream\(\{\s*name: 'wfc-ringbuffer'/.test(src));
        assert.ok(src.includes('Log.removeStream(this.logRingBuffer)'));
        assert.ok(!/Log\.log\.(addStream|streams)/.test(src));
        assert.ok(!/bunyan\.createLogger/.test(src));
    });

    it('masks the newer names, whole or in part, and leaves the renamed fields alone', () => {
        const out = Log.hideSensitive({
            pass: 'p1',
            Passphrase: 'p2',
            apikey: 'p3',
            secret: 'p4',
            clientSecret: 'p5',
            privateKey: 'p6',
            sshPrivateKeyPem: 'p7',
            harmless: Object.assign({}, Harmless),
        });
        for (const name of [
            'pass',
            'Passphrase',
            'apikey',
            'secret',
            'clientSecret',
            'privateKey',
            'sshPrivateKeyPem',
        ]) {
            assert.equal(out[name], '********', name);
        }
        assert.deepEqual(out.harmless, Harmless);
    });

    it('masks a plain object under a secret name whole; only a key press is walked', () => {
        const out = Log.hideSensitive({
            secret: { base32: 'p1' },
            privateKey: { pem: 'p2' },
            password: { a: 'p3' },
            otp: { code: 'p4' },
            key: { name: 'enter', ctrl: false },
            Key: { name: 'up' },
        });
        for (const name of ['secret', 'privateKey', 'password', 'otp']) {
            assert.equal(out[name], '********', name);
        }
        assert.deepEqual(out.key, { name: 'enter', ctrl: false });
        assert.deepEqual(out.Key, { name: 'up' });
    });

    it('masks other credential names: any *token*, api_key, authorization, cookie', () => {
        const names = [
            'resetToken',
            'accessToken',
            'session_token',
            'api_key',
            'private_key',
            'passwd',
            'Authorization',
            'cookie',
            'jwt',
            'backupCodes',
        ];
        const out = Log.hideSensitive(
            Object.fromEntries(names.map((name, i) => [name, `v${i}`]))
        );
        for (const name of names) {
            assert.equal(out[name], '********', name);
        }
    });

    it('refuses a stream that cannot be written to when it is added', () => {
        assert.throws(
            () =>
                Log.createLogger({
                    name: 'x',
                    streams: [{ type: 'stream', stream: {} }],
                }),
            TypeError
        );
        assert.throws(
            () => Log.createLogger({ name: 'x', streams: [{ type: 'raw', stream: {} }] }),
            TypeError
        );
    });

    it("the placeholder line does not quote the serialization error's message", async () => {
        const { logger, filePath } = makeFileLogger();
        const record = {};
        Object.defineProperty(record, 'boom', {
            enumerable: true,
            get() {
                throw new Error(Canaries.deepPassword);
            },
        });
        logger.info({ record }, 'throwing getter');
        await flushed();
        const text = fs.readFileSync(filePath, 'utf8');
        assertClean(text, 'log file');
        assert.ok(/could not be serialized \(Error\)/.test(text), text);
    });
});
