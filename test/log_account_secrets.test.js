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

//  a bunyan logger as Log.init() makes one, writing lines to |lines|
function makeCapturingLogger(lines) {
    return bunyan.createLogger({
        name: 'test',
        level: 'trace',
        serializers: Log.standardSerializers(),
        streams: [{ level: 'trace', stream: { write: line => lines.push(line) } }],
    });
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
    });

    //
    //  The achievement listener logged the whole stat event, and so the User
    //  in it, when it failed -- as it does for a user with no live client.
    //  achievement.js captures the logger when it is loaded, and other test
    //  files replace logger.log for good, so a fresh copy is loaded here with
    //  a logger this test owns.
    //
    describe('achievement stat event warning', function () {
        const loggerModule = require('../core/logger.js');
        const achievementPath = require.resolve('../core/achievement.js');

        let target; //  where the fresh copy's log calls go
        let Achievements;

        before(() => {
            const savedLog = loggerModule.log;
            const savedModule = require.cache[achievementPath];
            const forward = {};
            ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].forEach(level => {
                forward[level] = (...args) => target && target[level](...args);
            });
            forward.child = () => forward;

            loggerModule.log = forward;
            delete require.cache[achievementPath];
            try {
                Achievements = require(achievementPath).Achievements;
            } finally {
                loggerModule.log = savedLog;
                if (savedModule) {
                    require.cache[achievementPath] = savedModule;
                } else {
                    delete require.cache[achievementPath];
                }
            }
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
            //  not earned yet; the chain goes on to look for the user's client
            instance.loadAchievementHitCount = (user, tag, field, cb) => cb(null, 0);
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
            assertNoSecrets(JSON.stringify(fields), 'achievement warning');
        });

        it('the written log line for a user with no live client has no secret', async () => {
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
});
