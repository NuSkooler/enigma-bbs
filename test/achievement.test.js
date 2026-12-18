'use strict';

const { strict: assert } = require('assert');
const Database = require('better-sqlite3');

//
//  Config mock — must be in place before requiring any module that captures
//  Config.get at load time.
//
const configModule = require('../core/config.js');
const TEST_CONFIG = {
    debug: { assertsEnabled: false },
    general: { boardName: 'TestBoard' },
};
configModule.get = () => TEST_CONFIG;

//
//  In-memory DB injection — must happen before requiring achievement.js, which
//  captures `UserDb = require('./database.js').dbs.user` at load time.
//
const dbModule = require('../core/database.js');
const _testDb = new Database(':memory:');
_testDb.pragma('foreign_keys = ON');
dbModule.dbs.user = _testDb;

//  Stub StatLog.incrementUserStat to avoid triggering the real Events system
//  (which is not initialized in tests).  The stub still updates the user's
//  in-memory properties so assertions about AchievementTotalCount/Points work.
const StatLog = require('../core/stat_log.js');
StatLog.incrementUserStat = (user, statName, incrementBy = 1, cb) => {
    const current = user.getPropertyAsNumber(statName) || 0;
    user.persistProperty(statName, current + incrementBy, cb);
};

//  Modules under test — loaded after Config mock and DB are in place.
const {
    Achievement,
    UserStatAchievement,
    Achievements,
} = require('../core/achievement.js');

// ─── schema ──────────────────────────────────────────────────────────────────

function applySchema(db, done) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS user (
            id      INTEGER PRIMARY KEY
        );

        CREATE TABLE IF NOT EXISTS user_achievement (
            user_id             INTEGER NOT NULL,
            achievement_tag     VARCHAR NOT NULL,
            timestamp           DATETIME NOT NULL,
            match               VARCHAR NOT NULL,
            title               VARCHAR NOT NULL,
            text                TEXT NOT NULL,
            points              INTEGER NOT NULL,
            UNIQUE(user_id, achievement_tag, match),
            FOREIGN KEY(user_id) REFERENCES user(id) ON DELETE CASCADE
        );
    `);

    //  seed stub user rows so FK checks pass (userId values used by makeUser())
    const insertUser = db.prepare('INSERT OR IGNORE INTO user (id) VALUES (?)');
    for (let id = 1; id <= 50; id++) {
        insertUser.run(id);
    }

    return done(null);
}

// ─── helpers ─────────────────────────────────────────────────────────────────

//  Minimal mock events — achievements instance uses addMultipleEventListener
//  at startup; we skip that in unit tests by never calling monitorUserStatEvents.
const mockEvents = {
    addMultipleEventListener: () => ({}),
    removeMultipleEventListener: () => {},
    emit: () => {},
};

//  Fake user with just enough interface to satisfy record() and StatLog paths.
function makeUser(userId = 1) {
    const props = {};
    return {
        userId,
        username: 'testuser',
        getPropertyAsNumber: name => props[name] || 0,
        persistProperty: (name, value, cb) => {
            props[name] = value;
            if (cb) {
                cb(null);
            }
        },
        //  used by getFormatObject
        realName: () => 'Test User',
        properties: {},
    };
}

//  Minimal fake client wrapping a user.
function makeClient(user) {
    return {
        node: 1,
        user,
        currentTheme: {
            achievements: { defaults: {} },
            helpers: { getDateTimeFormat: () => 'YYYY-MM-DD' },
        },
    };
}

//  Build an Achievements instance with an inline config, no file I/O.
function makeAchievements(achievementsConfig = {}) {
    const instance = new Achievements(mockEvents);
    instance.config = {
        get: () =>
            Object.assign({}, TEST_CONFIG, {
                enabled: true,
                achievements: achievementsConfig,
            }),
    };
    instance._statNameIndex = new Map();
    return instance;
}

//  Minimal valid achievement detail block.
function makeDetails(overrides = {}) {
    return Object.assign(
        { title: 'Test Title', text: 'Test text', points: 10 },
        overrides
    );
}

//  Minimal valid achievement data for a userStatSet achievement.
function makeAchievementData(overrides = {}) {
    return Object.assign(
        {
            type: 'userStatSet',
            statName: 'login_count',
            match: {
                2: makeDetails({ title: 'Return Caller', points: 5 }),
                10: makeDetails({ title: 'Curious Caller', points: 10 }),
                50: makeDetails({ title: 'Regular', points: 25 }),
            },
        },
        overrides
    );
}

//  Minimal info object for record() calls.
function makeRecordInfo(user, overrides = {}) {
    const client = makeClient(user);
    return Object.assign(
        {
            client,
            user,
            achievementTag: 'user_login_count',
            achievement: Achievement.factory(makeAchievementData()),
            matchField: 2,
            matchValue: 2,
            achievedValue: 2,
            details: makeDetails({ title: 'Return Caller', points: 5 }),
            timestamp: new Date(),
        },
        overrides
    );
}

//  Minimal interrupt item for record().
function makeInterruptItem(overrides = {}) {
    return Object.assign({ title: 'Return Caller', achievText: 'Test text' }, overrides);
}

// ─── Achievement.factory() ────────────────────────────────────────────────────

describe('Achievement.factory()', function () {
    it('returns undefined for null data', () => {
        assert.equal(Achievement.factory(null), undefined);
    });

    it('returns undefined for undefined data', () => {
        assert.equal(Achievement.factory(undefined), undefined);
    });

    it('returns undefined for unknown type', () => {
        assert.equal(Achievement.factory({ type: 'unknownType' }), undefined);
    });

    it('returns a UserStatAchievement for userStatSet', () => {
        const a = Achievement.factory(makeAchievementData({ type: 'userStatSet' }));
        assert.ok(a instanceof UserStatAchievement);
    });

    it('returns a UserStatAchievement for userStatInc', () => {
        const a = Achievement.factory(makeAchievementData({ type: 'userStatInc' }));
        assert.ok(a instanceof UserStatAchievement);
    });

    it('returns a UserStatAchievement for userStatIncNewVal', () => {
        const a = Achievement.factory(makeAchievementData({ type: 'userStatIncNewVal' }));
        assert.ok(a instanceof UserStatAchievement);
    });

    it('returns undefined when statName is missing', () => {
        const data = makeAchievementData();
        delete data.statName;
        assert.equal(Achievement.factory(data), undefined);
    });

    it('returns undefined when match is missing', () => {
        const data = makeAchievementData();
        delete data.match;
        assert.equal(Achievement.factory(data), undefined);
    });

    it('defaults retroactive to true when not specified', () => {
        const a = Achievement.factory(makeAchievementData());
        assert.equal(a.data.retroactive, true);
    });

    it('respects retroactive: false when set', () => {
        const a = Achievement.factory(makeAchievementData({ retroactive: false }));
        assert.equal(a.data.retroactive, false);
    });
});

// ─── Achievement.isValidMatchDetails() ───────────────────────────────────────

describe('Achievement.isValidMatchDetails()', function () {
    let a;
    before(() => {
        a = Achievement.factory(makeAchievementData());
    });

    it('returns true for a fully valid details block', () => {
        assert.ok(a.isValidMatchDetails(makeDetails()));
    });

    it('returns false for null', () => {
        assert.ok(!a.isValidMatchDetails(null));
    });

    it('returns false when title is missing', () => {
        const d = makeDetails();
        delete d.title;
        assert.ok(!a.isValidMatchDetails(d));
    });

    it('returns false when title is not a string', () => {
        assert.ok(!a.isValidMatchDetails(makeDetails({ title: 42 })));
    });

    it('returns false when text is missing', () => {
        const d = makeDetails();
        delete d.text;
        assert.ok(!a.isValidMatchDetails(d));
    });

    it('returns false when points is missing', () => {
        const d = makeDetails();
        delete d.points;
        assert.ok(!a.isValidMatchDetails(d));
    });

    it('returns false when points is a string', () => {
        assert.ok(!a.isValidMatchDetails(makeDetails({ points: '10' })));
    });

    it('returns true when globalText is a string', () => {
        assert.ok(
            a.isValidMatchDetails(makeDetails({ globalText: 'Hello {userName}!' }))
        );
    });

    it('returns false when globalText is a number', () => {
        assert.ok(!a.isValidMatchDetails(makeDetails({ globalText: 123 })));
    });
});

// ─── UserStatAchievement.getMatchDetails() ───────────────────────────────────

describe('UserStatAchievement.getMatchDetails()', function () {
    let a;
    before(() => {
        //  matchKeys will be sorted [50, 10, 2]
        a = Achievement.factory(makeAchievementData());
    });

    it('returns empty array when value is below the lowest threshold', () => {
        const [details] = a.getMatchDetails(1);
        assert.equal(details, undefined);
    });

    it('returns the matching tier for an exact threshold hit', () => {
        const [details, matchField, matchValue] = a.getMatchDetails(2);
        assert.equal(details.title, 'Return Caller');
        assert.equal(matchField, 2);
        assert.equal(matchValue, 2);
    });

    it('returns the highest tier not exceeding the value (greatest-not-exceeding)', () => {
        //  value=7 is above 2 but below 10 → should match tier 2
        const [details, matchField] = a.getMatchDetails(7);
        assert.equal(matchField, 2);
        assert.equal(details.title, 'Return Caller');
    });

    it('returns the correct tier when hitting a higher threshold exactly', () => {
        const [details, matchField] = a.getMatchDetails(10);
        assert.equal(matchField, 10);
        assert.equal(details.title, 'Curious Caller');
    });

    it('returns the highest tier when value exceeds all thresholds', () => {
        const [details, matchField] = a.getMatchDetails(999);
        assert.equal(matchField, 50);
        assert.equal(details.title, 'Regular');
    });

    it('matchKeys are sorted descending', () => {
        assert.deepEqual(a.matchKeys, [50, 10, 2]);
    });

    it('returns empty array when the matching entry has invalid details', () => {
        const badData = makeAchievementData({
            match: {
                5: { title: 'No Text or Points' }, //  missing text + points
            },
        });
        const bad = Achievement.factory(badData);
        //  factory returns undefined since isValid() passes but getMatchDetails
        //  will return [] because isValidMatchDetails rejects it
        if (!bad) {
            return; //  factory may reject — either outcome is acceptable
        }
        const [details] = bad.getMatchDetails(5);
        assert.equal(details, undefined);
    });
});

// ─── UserStatAchievement.isValid() ───────────────────────────────────────────

describe('UserStatAchievement.isValid()', function () {
    it('returns true for a well-formed achievement', () => {
        const a = new UserStatAchievement(makeAchievementData());
        assert.ok(a.isValid());
    });

    it('returns false when a match key is non-numeric', () => {
        const data = makeAchievementData({
            match: {
                notAnumber: makeDetails(),
                10: makeDetails(),
            },
        });
        const a = new UserStatAchievement(data);
        assert.ok(!a.isValid());
    });
});

// ─── Achievements._buildAchievementIndex() ───────────────────────────────────

describe('Achievements._buildAchievementIndex()', function () {
    it('indexes enabled achievements by statName', () => {
        const instance = makeAchievements({
            login_ach: makeAchievementData({ statName: 'login_count' }),
            post_ach: makeAchievementData({ statName: 'post_count' }),
        });
        instance._buildAchievementIndex();

        assert.deepEqual(instance._statNameIndex.get('login_count'), ['login_ach']);
        assert.deepEqual(instance._statNameIndex.get('post_count'), ['post_ach']);
    });

    it('groups multiple achievements sharing a statName', () => {
        const instance = makeAchievements({
            login_ach_a: makeAchievementData({ statName: 'login_count' }),
            login_ach_b: makeAchievementData({ statName: 'login_count' }),
        });
        instance._buildAchievementIndex();

        const tags = instance._statNameIndex.get('login_count');
        assert.ok(Array.isArray(tags));
        assert.equal(tags.length, 2);
        assert.ok(tags.includes('login_ach_a'));
        assert.ok(tags.includes('login_ach_b'));
    });

    it('excludes explicitly disabled achievements', () => {
        const instance = makeAchievements({
            login_ach: Object.assign(makeAchievementData({ statName: 'login_count' }), {
                enabled: false,
            }),
        });
        instance._buildAchievementIndex();

        assert.equal(instance._statNameIndex.get('login_count'), undefined);
    });

    it('returns undefined for stats with no matching achievements', () => {
        const instance = makeAchievements({
            login_ach: makeAchievementData({ statName: 'login_count' }),
        });
        instance._buildAchievementIndex();

        assert.equal(instance._statNameIndex.get('post_count'), undefined);
    });

    it('rebuilds cleanly on second call (config reload)', () => {
        const instance = makeAchievements({
            login_ach: makeAchievementData({ statName: 'login_count' }),
        });
        instance._buildAchievementIndex();
        assert.ok(instance._statNameIndex.has('login_count'));

        //  Simulate reload with different config
        instance.config = {
            get: () =>
                Object.assign({}, TEST_CONFIG, {
                    enabled: true,
                    achievements: {
                        post_ach: makeAchievementData({ statName: 'post_count' }),
                    },
                }),
        };
        instance._buildAchievementIndex();

        assert.equal(instance._statNameIndex.get('login_count'), undefined);
        assert.deepEqual(instance._statNameIndex.get('post_count'), ['post_ach']);
    });
});

// ─── Achievements.record() and loadEarnedMatchFields() ───────────────────────
//  These tests require the in-memory database.

describe('Achievements.record()', function () {
    before(done => applySchema(_testDb, done));
    beforeEach(done => {
        _testDb.exec('DELETE FROM user_achievement;');
        done();
    });

    it('inserts the achievement and calls back with no error on first insert', done => {
        const user = makeUser(1);
        const instance = makeAchievements();
        const info = makeRecordInfo(user);
        const item = makeInterruptItem();

        instance.record(info, item, err => {
            assert.ifError(err);
            done();
        });
    });

    it('returns TooMany error on duplicate insert (same user/tag/match)', done => {
        const user = makeUser(2);
        const instance = makeAchievements();
        const info = makeRecordInfo(user);
        const item = makeInterruptItem();

        instance.record(info, item, err => {
            assert.ifError(err);
            //  second insert for same user/tag/match
            instance.record(info, item, err2 => {
                assert.ok(err2, 'expected an error on second insert');
                assert.equal(err2.reasonCode, 'TOOMANY');
                done();
            });
        });
    });

    it('does not inflate stats on duplicate insert', done => {
        const user = makeUser(3);
        const instance = makeAchievements();
        const info = makeRecordInfo(user);
        const item = makeInterruptItem();

        instance.record(info, item, err => {
            assert.ifError(err);
            const countAfterFirst = user.getPropertyAsNumber('achievement_total_count');

            instance.record(info, item, () => {
                const countAfterSecond = user.getPropertyAsNumber(
                    'achievement_total_count'
                );
                assert.equal(
                    countAfterSecond,
                    countAfterFirst,
                    'count must not grow on duplicate'
                );
                done();
            });
        });
    });

    it('increments AchievementTotalPoints by the details.points value', done => {
        const user = makeUser(4);
        const instance = makeAchievements();
        const info = makeRecordInfo(user, {
            details: makeDetails({ title: 'T', text: 'x', points: 17 }),
        });
        const item = makeInterruptItem();

        instance.record(info, item, err => {
            assert.ifError(err);
            const pts = user.getPropertyAsNumber('achievement_total_points');
            assert.equal(pts, 17);
            done();
        });
    });

    it('two different users can earn the same achievement independently', done => {
        const userA = makeUser(10);
        const userB = makeUser(11);
        const instance = makeAchievements();
        const item = makeInterruptItem();

        instance.record(makeRecordInfo(userA), item, errA => {
            assert.ifError(errA);
            instance.record(makeRecordInfo(userB), item, errB => {
                assert.ifError(errB);
                done();
            });
        });
    });

    it('same user can earn different match tiers of the same achievement', done => {
        const user = makeUser(12);
        const instance = makeAchievements();
        const item = makeInterruptItem();

        const infoTier2 = makeRecordInfo(user, { matchField: 2 });
        const infoTier10 = makeRecordInfo(user, {
            matchField: 10,
            details: makeDetails({ title: 'Curious Caller', points: 10 }),
        });

        instance.record(infoTier2, item, err => {
            assert.ifError(err);
            instance.record(infoTier10, item, err2 => {
                assert.ifError(err2);
                done();
            });
        });
    });
});

// ─── Achievements.loadEarnedMatchFields() ────────────────────────────────────

describe('Achievements.loadEarnedMatchFields()', function () {
    before(done => applySchema(_testDb, done));
    beforeEach(done => {
        _testDb.exec('DELETE FROM user_achievement;');
        done();
    });

    it('returns an empty Set when no records exist for the user/tag', done => {
        const user = makeUser(20);
        const instance = makeAchievements();

        instance.loadEarnedMatchFields(user, 'user_login_count', (err, fields) => {
            assert.ifError(err);
            assert.ok(fields instanceof Set);
            assert.equal(fields.size, 0);
            done();
        });
    });

    it('returns a Set containing the earned match values as integers', done => {
        const user = makeUser(21);
        const instance = makeAchievements();
        const item = makeInterruptItem();

        const info2 = makeRecordInfo(user, { matchField: 2 });
        const info10 = makeRecordInfo(user, {
            matchField: 10,
            details: makeDetails({ title: 'Curious', points: 10 }),
        });

        instance.record(info2, item, err => {
            assert.ifError(err);
            instance.record(info10, item, err2 => {
                assert.ifError(err2);
                instance.loadEarnedMatchFields(
                    user,
                    'user_login_count',
                    (err3, fields) => {
                        assert.ifError(err3);
                        assert.ok(fields.has(2), 'should contain match=2');
                        assert.ok(fields.has(10), 'should contain match=10');
                        assert.equal(fields.size, 2);
                        done();
                    }
                );
            });
        });
    });

    it('isolates records by achievement tag', done => {
        const user = makeUser(22);
        const instance = makeAchievements();
        const item = makeInterruptItem();

        const infoLogin = makeRecordInfo(user, {
            achievementTag: 'user_login_count',
            matchField: 5,
        });
        const infoPost = makeRecordInfo(user, {
            achievementTag: 'user_post_count',
            matchField: 5,
        });

        instance.record(infoLogin, item, err => {
            assert.ifError(err);
            instance.record(infoPost, item, err2 => {
                assert.ifError(err2);
                instance.loadEarnedMatchFields(
                    user,
                    'user_post_count',
                    (err3, fields) => {
                        assert.ifError(err3);
                        assert.ok(fields.has(5));
                        assert.equal(fields.size, 1, 'only the post_count tag record');
                        done();
                    }
                );
            });
        });
    });

    it('isolates records by user ID', done => {
        const userA = makeUser(30);
        const userB = makeUser(31);
        const instance = makeAchievements();
        const item = makeInterruptItem();

        instance.record(makeRecordInfo(userA, { matchField: 2 }), item, err => {
            assert.ifError(err);
            instance.loadEarnedMatchFields(userB, 'user_login_count', (err2, fields) => {
                assert.ifError(err2);
                assert.equal(fields.size, 0, 'userB should see no records');
                done();
            });
        });
    });
});

// ─── Achievements.getAchievementsEarnedByUser() ──────────────────────────────

describe('Achievements.getAchievementsEarnedByUser()', function () {
    before(done => applySchema(_testDb, done));
    beforeEach(done => {
        _testDb.exec('DELETE FROM user_achievement;');
        done();
    });

    function makeInstanceWithConfig() {
        return makeAchievements({
            user_login_count: makeAchievementData({
                type: 'userStatSet',
                statName: 'login_count',
            }),
        });
    }

    it('returns an empty array for a user with no achievements', done => {
        const instance = makeInstanceWithConfig();
        instance.getAchievementsEarnedByUser(99, (err, earned) => {
            assert.ifError(err);
            assert.deepEqual(earned, []);
            done();
        });
    });

    it('returns earned achievements with correct fields', done => {
        const user = makeUser(40);
        const instance = makeInstanceWithConfig();
        const item = makeInterruptItem();

        instance.record(makeRecordInfo(user), item, err => {
            assert.ifError(err);
            instance.getAchievementsEarnedByUser(user.userId, (err2, earned) => {
                assert.ifError(err2);
                assert.equal(earned.length, 1);
                const a = earned[0];
                assert.equal(a.achievementTag, 'user_login_count');
                assert.equal(a.title, 'Return Caller');
                assert.equal(a.points, 5);
                assert.ok(a.timestamp);
                done();
            });
        });
    });

    it('populates statName for userStatSet achievements', done => {
        const user = makeUser(41);
        const instance = makeInstanceWithConfig();
        const item = makeInterruptItem();

        instance.record(makeRecordInfo(user), item, err => {
            assert.ifError(err);
            instance.getAchievementsEarnedByUser(user.userId, (err2, earned) => {
                assert.ifError(err2);
                assert.equal(earned.length, 1);
                assert.equal(earned[0].statName, 'login_count');
                done();
            });
        });
    });

    it('filters out rows whose achievement tag no longer exists in config', done => {
        const user = makeUser(42);
        //  Record against a tag that exists
        const instance = makeInstanceWithConfig();
        const item = makeInterruptItem();

        instance.record(makeRecordInfo(user), item, err => {
            assert.ifError(err);

            //  Now use an instance with an empty config (tag removed)
            const instanceNoConfig = makeAchievements({});
            instanceNoConfig.getAchievementsEarnedByUser(user.userId, (err2, earned) => {
                assert.ifError(err2);
                assert.deepEqual(earned, [], 'removed-tag rows should be filtered out');
                done();
            });
        });
    });

    it('returns multiple achievements for the same user', done => {
        const user = makeUser(43);
        const instance = makeInstanceWithConfig();

        const info2 = makeRecordInfo(user, {
            matchField: 2,
            details: makeDetails({ title: 'Return Caller', points: 5 }),
        });
        const info10 = makeRecordInfo(user, {
            matchField: 10,
            details: makeDetails({ title: 'Curious Caller', points: 10 }),
        });

        //  The interrupt item title is what record() stores in the DB.
        instance.record(info2, makeInterruptItem({ title: 'Return Caller' }), err => {
            assert.ifError(err);
            instance.record(
                info10,
                makeInterruptItem({ title: 'Curious Caller' }),
                err2 => {
                    assert.ifError(err2);
                    instance.getAchievementsEarnedByUser(user.userId, (err3, earned) => {
                        assert.ifError(err3);
                        assert.equal(earned.length, 2);
                        const titles = new Set(earned.map(a => a.title));
                        assert.ok(titles.has('Return Caller'));
                        assert.ok(titles.has('Curious Caller'));
                        done();
                    });
                }
            );
        });
    });
});

// ─── achievements earned at login (#1311) ────────────────────────────────────
//
//  recordLogin() writes the login stats before applyLogin() gives the client
//  the user's theme, so an achievement earned by logging in finds the client
//  on the pre-theme placeholder from client.js, which has no helpers. That
//  threw in createAchievementInterruptItems(); the try/catch around the
//  callback in loadAchievementHitCount() then called the same callback again,
//  and the achievement was neither recorded nor shown. And the "already
//  earned" check bound the tier as a number against a VARCHAR column, so it
//  never found one, and every login went down that path again.
//

//  the client as it is during recordLogin(): placeholder theme, no helpers
function makeLoginClient(user, queued) {
    return {
        node: 1,
        user,
        currentTheme: { info: { name: 'N/A', description: 'None' } },
        interruptQueue: { queueItem: item => queued.push(item) },
    };
}

function makeLoginUser(userId) {
    const user = makeUser(userId);
    user.isAuthenticated = () => true;
    user.isVisible = () => true;
    user.isAvailable = () => true;
    return user;
}

describe('Achievements earned at login, before the theme is applied (#1311)', function () {
    const ClientConnections = require('../core/client_connections.js');
    const Events = require('../core/events.js');
    const Theme = require('../core/theme.js');

    let rejections;
    const onRejection = reason => rejections.push(reason);

    //  A ThemeManager another test file left installed must not supply the
    //  user's theme here: each test sets the lookup it wants (#1326).
    const realGetUserTheme = Theme.getUserTheme;

    before(done => applySchema(_testDb, done));
    beforeEach(() => {
        _testDb.exec('DELETE FROM user_achievement;');
        rejections = [];
        process.on('unhandledRejection', onRejection);
        Theme.getUserTheme = () => undefined;
    });
    afterEach(() => {
        Theme.getUserTheme = realGetUserTheme;
        process.removeListener('unhandledRejection', onRejection);
        ClientConnections.clientConnections.length = 0;
    });

    //  an instance listening for stat events, with the listener handed back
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
            get: () =>
                Object.assign({}, TEST_CONFIG, {
                    enabled: true,
                    achievements: { user_login_count: makeAchievementData() },
                }),
        };
        instance._buildAchievementIndex();
        instance.monitorUserStatEvents();
        return { instance, emit: e => listener(e, Events.getSystemEvents().UserStatSet) };
    }

    //  the listener's chain runs in async.eachSeries; let it settle
    const settle = () => new Promise(resolve => setTimeout(resolve, 20));

    const earned = userId =>
        _testDb
            .prepare(
                'SELECT match FROM user_achievement WHERE user_id = ? ORDER BY CAST(match AS INTEGER);'
            )
            .all(userId)
            .map(r => r.match);

    it('records and shows a tier reached at login', async () => {
        const user = makeLoginUser(30);
        const queued = [];
        ClientConnections.clientConnections.push(makeLoginClient(user, queued));
        const { emit } = listeningAchievements();

        emit({ user, statName: 'login_count', statValue: 10 });
        await settle();

        assert.deepEqual(rejections, []);
        //  10 and, retroactively, 2
        assert.deepEqual(earned(30), ['2', '10']);
        assert.equal(queued.length, 2);
    });

    it('formats the timestamp with the board format when the theme has no helpers', done => {
        const user = makeLoginUser(31);
        const instance = makeAchievements();
        const info = makeRecordInfo(user, {
            client: makeLoginClient(user, []),
        });
        instance.createAchievementInterruptItems(info, (err, items) => {
            assert.ifError(err);
            assert.equal(info.dateTimeFormat, 'MM/DD/YYYY h:mm a');
            assert.ok(items.local, 'a local interrupt item is built');
            done();
        });
    });

    it("formats the timestamp with the user's theme while the login is applied (#1326)", done => {
        Theme.getUserTheme = () => ({
            helpers: { getDateTimeFormat: () => 'DD.MM.YYYY HH:mm' },
        });
        const user = makeLoginUser(34);
        const instance = makeAchievements();
        const info = makeRecordInfo(user, {
            client: makeLoginClient(user, []),
        });
        instance.createAchievementInterruptItems(info, err => {
            assert.ifError(err);
            assert.equal(info.dateTimeFormat, 'DD.MM.YYYY HH:mm');
            done();
        });
    });

    it("still uses the theme's format once the theme is applied", done => {
        const user = makeLoginUser(32);
        const instance = makeAchievements();
        const info = makeRecordInfo(user);
        instance.createAchievementInterruptItems(info, err => {
            assert.ifError(err);
            assert.equal(info.dateTimeFormat, 'YYYY-MM-DD');
            done();
        });
    });

    it('finds a tier record() stored, so an earned tier is not processed again', async () => {
        const user = makeLoginUser(33);
        const queued = [];
        ClientConnections.clientConnections.push(makeLoginClient(user, queued));
        const { instance, emit } = listeningAchievements();

        emit({ user, statName: 'login_count', statValue: 10 });
        await settle();
        assert.equal(queued.length, 2);

        await new Promise((resolve, reject) =>
            instance.loadAchievementHitCount(
                user,
                'user_login_count',
                10,
                (err, count) => (err ? reject(err) : resolve(assert.equal(count, 1)))
            )
        );

        //  the next login (same tier): stopped at the earned check, nothing re-run
        let created = 0;
        const realCreate = instance.createAchievementInterruptItems;
        instance.createAchievementInterruptItems = function (...args) {
            created += 1;
            return realCreate.apply(this, args);
        };
        emit({ user, statName: 'login_count', statValue: 11 });
        await settle();

        assert.equal(created, 0);
        assert.equal(queued.length, 2);
        assert.deepEqual(rejections, []);
    });

    for (const fn of ['loadAchievementHitCount', 'loadEarnedMatchFields']) {
        it(`${fn}() does not call back twice when its callback throws`, () => {
            const instance = makeAchievements();
            const user = makeUser(34);
            const args =
                'loadAchievementHitCount' === fn ? [user, 'tag', 2] : [user, 'tag'];
            let calls = 0;
            assert.throws(
                () =>
                    instance[fn](...args, () => {
                        calls += 1;
                        throw new Error('thrown further down the chain');
                    }),
                /thrown further down the chain/
            );
            assert.equal(calls, 1);
        });
    }
});

// ─── achievements earned after the caller has gone ───────────────────────────
//
//  A stat can change after its caller has disconnected: a door's run time is
//  counted as the door exits, which on dropped carrier is after the session
//  has been removed. The listener used to stop when it found no session for
//  the user, so the achievement and its points were never recorded. It is now
//  recorded as usual; only the pop-up, which needs a session, is left out.
//

describe('Achievements earned after the caller has disconnected', function () {
    const ClientConnections = require('../core/client_connections.js');
    const Events = require('../core/events.js');
    const Theme = require('../core/theme.js');
    const UserInterruptQueue = require('../core/user_interrupt_queue.js');
    const UserProps = require('../core/user_property.js');
    const Log = require('../core/logger.js').log;

    const realGetUserTheme = Theme.getUserTheme;
    const realQueue = UserInterruptQueue.queue;
    const realWarn = Log.warn;

    let rejections;
    let queueCalls;
    let warnings;
    const onRejection = reason => rejections.push(reason);

    before(done => applySchema(_testDb, done));
    beforeEach(() => {
        _testDb.exec('DELETE FROM user_achievement;');
        ClientConnections.clientConnections.length = 0;
        rejections = [];
        queueCalls = [];
        warnings = [];
        process.on('unhandledRejection', onRejection);
        Theme.getUserTheme = () => undefined;
        //  what the caller asked for: queue() fills in |opts.clients| itself
        UserInterruptQueue.queue = function (item, opts) {
            queueCalls.push({ item, clients: opts ? opts.clients : undefined });
            return realQueue.call(this, item, opts);
        };
        Log.warn = (...args) => warnings.push(args);
    });
    afterEach(() => {
        Theme.getUserTheme = realGetUserTheme;
        UserInterruptQueue.queue = realQueue;
        Log.warn = realWarn;
        process.removeListener('unhandledRejection', onRejection);
        ClientConnections.clientConnections.length = 0;
    });

    //  a door minutes achievement; tier 10 has text for everyone else
    function doorAchievementData() {
        return {
            type: 'userStatIncNewVal',
            statName: 'door_run_total_minutes',
            match: {
                5: makeDetails({ title: 'Door Dabbler', points: 5 }),
                10: makeDetails({
                    title: 'Door Regular',
                    text: '{userName} on node {nodeId} at {timestamp}',
                    globalText: '{userName} is a door regular',
                    points: 10,
                }),
            },
        };
    }

    //  an instance listening for stat events, with the listener and the
    //  events it emitted handed back
    function listeningAchievements() {
        let listener;
        const emitted = [];
        const events = {
            addMultipleEventListener: (_names, l) => {
                listener = l;
                return [];
            },
            removeMultipleEventListener: () => {},
            emit: (name, e) => emitted.push({ name, e }),
        };
        const instance = new Achievements(events);
        instance.config = {
            get: () =>
                Object.assign({}, TEST_CONFIG, {
                    enabled: true,
                    achievements: { door_minutes: doorAchievementData() },
                }),
        };
        instance._buildAchievementIndex();
        instance.monitorUserStatEvents();
        return {
            instance,
            emitted,
            emit: e => listener(e, Events.getSystemEvents().UserStatIncrement),
        };
    }

    const settle = () => new Promise(resolve => setTimeout(resolve, 20));

    const earnedRows = userId =>
        _testDb
            .prepare(
                'SELECT match, title, text, points FROM user_achievement WHERE user_id = ? ORDER BY CAST(match AS INTEGER);'
            )
            .all(userId);

    //  the event trackDoorRunEnd() raises, for a user with no session
    const doorMinutesEvent = (user, total) => ({
        user,
        statName: 'door_run_total_minutes',
        statValue: total,
        statIncrementBy: total,
    });

    it('records the achievement and its points with no session for the user', async () => {
        const user = makeLoginUser(40);
        const { emitted, emit } = listeningAchievements();

        emit(doorMinutesEvent(user, 12));
        await settle();

        assert.deepEqual(rejections, []);
        const rows = earnedRows(40);
        //  10 and, retroactively, 5
        assert.deepEqual(
            rows.map(r => r.match),
            ['5', '10']
        );
        assert.equal(user.getPropertyAsNumber(UserProps.AchievementTotalCount), 2);
        assert.equal(user.getPropertyAsNumber(UserProps.AchievementTotalPoints), 15);

        const earnedEvents = emitted.filter(
            ({ name }) => Events.getSystemEvents().UserAchievementEarned === name
        );
        assert.deepEqual(
            earnedEvents.map(({ e }) => e.achievementTag),
            ['door_minutes', 'door_minutes']
        );
        assert.ok(earnedEvents.every(({ e }) => user === e.user));
    });

    it('formats the stored text without a theme or a node', async () => {
        const user = makeLoginUser(41);
        const { emit } = listeningAchievements();

        emit(doorMinutesEvent(user, 10));
        await settle();

        const tier = earnedRows(41).find(r => '10' === r.match);
        assert.ok(tier, 'tier 10 recorded');
        //  board format for the timestamp; no node to name
        assert.match(tier.text, /^testuser on node N\/A at \d\d\/\d\d\/\d{4} /);
    });

    it('queues no interrupt and warns of nothing', async () => {
        const user = makeLoginUser(42);
        const { emit } = listeningAchievements();

        emit(doorMinutesEvent(user, 12));
        await settle();

        assert.equal(earnedRows(42).length, 2);
        //  nothing for the earner's session, which is gone
        assert.equal(queueCalls.filter(c => c.clients).length, 0, 'no local interrupt');
        //  and the global item had nobody else online to go to
        assert.equal(ClientConnections.getActiveConnections().length, 0);
        assert.deepEqual(warnings, []);
        assert.deepEqual(rejections, []);
    });

    it('still tells everyone else online, as it would have a moment earlier', async () => {
        const user = makeLoginUser(43);
        const otherQueued = [];
        ClientConnections.clientConnections.push(
            makeLoginClient(makeLoginUser(44), otherQueued)
        );
        const { emit } = listeningAchievements();

        emit(doorMinutesEvent(user, 10));
        await settle();

        assert.equal(earnedRows(43).length, 2);
        //  only tier 10 has global text
        assert.equal(otherQueued.length, 1);
        assert.equal(
            otherQueued[0].type,
            UserInterruptQueue.InterruptType.AchievementGlobal
        );
        assert.equal(otherQueued[0].from.userId, 43);
        assert.equal(otherQueued[0].from.nodeId, undefined);
        assert.deepEqual(warnings, []);
    });

    it('does not record the same tier twice once the caller is gone', async () => {
        const user = makeLoginUser(45);
        const { emit } = listeningAchievements();

        emit(doorMinutesEvent(user, 10));
        await settle();
        emit(doorMinutesEvent(user, 11));
        await settle();

        assert.equal(earnedRows(45).length, 2);
        assert.equal(user.getPropertyAsNumber(UserProps.AchievementTotalCount), 2);
        assert.deepEqual(warnings, []);
    });

    it('record() and createAchievementInterruptItems() take a null client', done => {
        const user = makeUser(46);
        const instance = makeAchievements();
        //  art configured: there is no session to look it up for
        const info = makeRecordInfo(user, {
            client: null,
            details: makeDetails({
                title: 'Return Caller',
                points: 5,
                globalText: '{userName} came back',
                art: { localHeader: 'some_header', globalHeader: 'some_header' },
            }),
        });

        instance.createAchievementInterruptItems(info, (err, items) => {
            assert.ifError(err);
            assert.equal(info.dateTimeFormat, 'MM/DD/YYYY h:mm a');
            assert.ok(items.local && items.global);
            assert.equal(items.local.contents, undefined);
            instance.record(info, items.local, err => {
                assert.ifError(err);
                assert.equal(earnedRows(46).length, 1);
                instance.display(info, items, err => {
                    assert.ifError(err);
                    //  only the global item, addressed to everyone else
                    assert.equal(queueCalls.length, 1);
                    assert.equal(queueCalls[0].item, items.global);
                    assert.equal(queueCalls[0].clients, undefined);
                    done();
                });
            });
        });
    });
});

// ─── theme overrides (#1390) ─────────────────────────────────────────────────
//
//  theme.hjson's customization.achievements.overrides.<tag>.match.<tier> may
//  replace a tier's title, text and globalText, so a theme can carry them in
//  its own language. They come from the same theme as achievements.defaults
//  and the date format: the user's, as the login will apply it.
//

describe('Achievements: theme overrides (#1390)', function () {
    const Theme = require('../core/theme.js');
    const { stripMciColorCodes } = require('../core/color_codes.js');

    const realGetUserTheme = Theme.getUserTheme;

    before(done => applySchema(_testDb, done));
    beforeEach(() => {
        _testDb.exec('DELETE FROM user_achievement;');
        //  the session's own theme unless a test says otherwise
        Theme.getUserTheme = () => undefined;
    });
    afterEach(() => {
        Theme.getUserTheme = realGetUserTheme;
    });

    //  user_login_count, tier 2, with a global announcement
    const fileDetails = () =>
        makeDetails({
            title: 'Return Caller',
            text: 'You are a {title}!',
            globalText: '{userName} came back',
            points: 5,
        });

    //  a session whose theme has |achievements| (or none at all)
    function infoWithTheme(userId, achievements, overrides = {}) {
        const user = makeUser(userId);
        const client = makeClient(user);
        if (undefined === achievements) {
            delete client.currentTheme.achievements;
        } else {
            client.currentTheme.achievements = achievements;
        }
        return makeRecordInfo(
            user,
            Object.assign({ client, details: fileDetails() }, overrides)
        );
    }

    //  the interrupt items, with colour codes taken out
    function build(info, cb) {
        makeAchievements().createAchievementInterruptItems(info, (err, items) => {
            if (err) {
                return cb(err);
            }
            const clean = item =>
                item && {
                    title: stripMciColorCodes(item.title),
                    text: stripMciColorCodes(item.achievText),
                };
            return cb(null, { local: clean(items.local), global: clean(items.global) });
        });
    }

    const germanTier2 = {
        title: 'Wiederkehrer',
        text: 'Du bist ein {title}!',
        globalText: '{userName} ist zurück',
    };

    it("uses the achievements file's words when the theme has no overrides", done => {
        const info = infoWithTheme(60, { defaults: {} });
        build(info, (err, items) => {
            assert.ifError(err);
            assert.equal(items.local.title, 'Return Caller');
            assert.equal(items.local.text, 'You are a Return Caller!');
            assert.equal(items.global.text, 'testuser came back');
            done();
        });
    });

    it('uses the theme title and text for the tier, matching the HJSON string key', done => {
        const info = infoWithTheme(61, {
            defaults: {},
            overrides: {
                user_login_count: {
                    match: { 2: { title: germanTier2.title, text: germanTier2.text } },
                },
            },
        });
        assert.equal(typeof info.matchField, 'number');
        build(info, (err, items) => {
            assert.ifError(err);
            assert.equal(items.local.title, 'Wiederkehrer');
            //  {title} in the text is the theme's title too
            assert.equal(items.local.text, 'Du bist ein Wiederkehrer!');
            //  not overridden: the file's
            assert.equal(items.global.text, 'testuser came back');
            assert.equal(items.global.title, 'Wiederkehrer');
            //  the points stay the file's
            assert.equal(info.details.points, 5);
            done();
        });
    });

    it('records the words the user was shown', done => {
        const info = infoWithTheme(49, {
            overrides: { user_login_count: { match: { 2: germanTier2 } } },
        });
        const instance = makeAchievements();
        instance.createAchievementInterruptItems(info, (err, items) => {
            assert.ifError(err);
            instance.record(info, items.local, err => {
                assert.ifError(err);
                const row = _testDb
                    .prepare(
                        'SELECT title, text, points FROM user_achievement WHERE user_id = ?;'
                    )
                    .get(49);
                assert.deepEqual(
                    { ...row },
                    {
                        title: 'Wiederkehrer',
                        text: 'Du bist ein Wiederkehrer!',
                        points: 5,
                    }
                );
                done();
            });
        });
    });

    it('uses the theme globalText for the announcement to everyone else', done => {
        const info = infoWithTheme(63, {
            overrides: { user_login_count: { match: { 2: germanTier2 } } },
        });
        build(info, (err, items) => {
            assert.ifError(err);
            assert.equal(items.global.text, 'testuser ist zurück');
            done();
        });
    });

    it('does not add an announcement the achievements file does not have', done => {
        const details = fileDetails();
        delete details.globalText;
        const info = infoWithTheme(
            64,
            { overrides: { user_login_count: { match: { 2: germanTier2 } } } },
            { details }
        );
        build(info, (err, items) => {
            assert.ifError(err);
            assert.equal(items.local.title, 'Wiederkehrer');
            assert.equal(items.global, undefined);
            done();
        });
    });

    it('leaves a tier the theme does not override alone', done => {
        const info = infoWithTheme(65, {
            overrides: {
                //  another tier, and another achievement's tier 2
                user_login_count: { match: { 10: germanTier2 } },
                user_post_count: { match: { 2: germanTier2 } },
            },
        });
        build(info, (err, items) => {
            assert.ifError(err);
            assert.equal(items.local.title, 'Return Caller');
            assert.equal(items.global.text, 'testuser came back');
            done();
        });
    });

    it('works with a theme that has no achievements block', done => {
        const info = infoWithTheme(66, undefined);
        build(info, (err, items) => {
            assert.ifError(err);
            assert.equal(items.local.title, 'Return Caller');
            assert.equal(items.local.text, 'You are a Return Caller!');
            done();
        });
    });

    it('ignores an override that is not a string, and an empty match entry', done => {
        const info = infoWithTheme(67, {
            overrides: {
                user_login_count: {
                    match: { 2: { title: 42, text: { de: 'nein' } } },
                },
            },
        });
        build(info, (err, items) => {
            assert.ifError(err);
            assert.equal(items.local.title, 'Return Caller');
            assert.equal(items.local.text, 'You are a Return Caller!');
            done();
        });
    });

    it("never changes the achievements file's own tier", () => {
        const details = fileDetails();
        const theme = {
            achievements: { overrides: { tag: { match: { 2: germanTier2 } } } },
        };
        const instance = makeAchievements();
        const themed = instance.getThemedMatchDetails(details, theme, 'tag', 2);
        assert.equal(themed.title, 'Wiederkehrer');
        assert.equal(details.title, 'Return Caller');
        //  nothing to apply: the same object back
        assert.equal(instance.getThemedMatchDetails(details, theme, 'tag', 10), details);
        assert.equal(
            instance.getThemedMatchDetails(details, undefined, 'tag', 2),
            details
        );
    });

    it("comes from the user's theme while the login is applied, with its defaults (#1326)", done => {
        //  the session is still on the pre-login theme, English
        const info = infoWithTheme(68, {
            defaults: { titleSGR: '|09' },
            overrides: {
                user_login_count: { match: { 2: { title: 'Old Theme Title' } } },
            },
        });
        //  the user's own theme, German, which the login is about to apply
        Theme.getUserTheme = () => ({
            helpers: { getDateTimeFormat: () => 'DD.MM.YYYY' },
            achievements: {
                defaults: { titleSGR: '|14' },
                overrides: { user_login_count: { match: { 2: germanTier2 } } },
            },
        });
        makeAchievements().createAchievementInterruptItems(info, (err, items) => {
            assert.ifError(err);
            assert.equal(items.local.title, '|14Wiederkehrer');
            assert.equal(info.dateTimeFormat, 'DD.MM.YYYY');
            done();
        });
    });

    it('ignores an empty or whitespace-only override', done => {
        const info = infoWithTheme(70, {
            overrides: {
                user_login_count: {
                    match: { 2: { title: '', text: '   ', globalText: '' } },
                },
            },
        });
        build(info, (err, items) => {
            assert.ifError(err);
            assert.equal(items.local.title, 'Return Caller');
            assert.equal(items.local.text, 'You are a Return Caller!');
            //  the announcement is still made, in the file's words
            assert.ok(items.global, 'global item still built');
            assert.equal(items.global.text, 'testuser came back');
            done();
        });
    });

    //  An instance listening for stat events, as the #1311 tests use, with
    //  what it emits collected
    function listeningAchievements() {
        const Events = require('../core/events.js');
        let listener;
        const emitted = [];
        const events = {
            addMultipleEventListener: (_names, l) => {
                listener = l;
                return [];
            },
            removeMultipleEventListener: () => {},
            emit: (name, data) => emitted.push({ name, data }),
        };
        const instance = new Achievements(events);
        instance.config = {
            get: () =>
                Object.assign({}, TEST_CONFIG, {
                    enabled: true,
                    achievements: { user_login_count: makeAchievementData() },
                }),
        };
        instance._buildAchievementIndex();
        instance.monitorUserStatEvents();
        return {
            emitted,
            emit: e => listener(e, Events.getSystemEvents().UserStatSet),
        };
    }

    const settle = () => new Promise(resolve => setTimeout(resolve, 20));

    it('gives each tier of a retroactive award its own words', async () => {
        const ClientConnections = require('../core/client_connections.js');
        const user = makeLoginUser(48);
        const queued = [];
        const client = makeLoginClient(user, queued);
        client.currentTheme = {
            achievements: {
                overrides: {
                    user_login_count: {
                        match: {
                            2: { title: 'Wiederkehrer', text: 'Zweimal da' },
                            10: { title: 'Neugieriger Anrufer', text: 'Zehnmal da' },
                        },
                    },
                },
            },
        };
        ClientConnections.clientConnections.push(client);
        try {
            const { emitted, emit } = listeningAchievements();
            //  10 and, retroactively, 2
            emit({ user, statName: 'login_count', statValue: 10 });
            await settle();

            assert.deepEqual(
                queued.map(item => [
                    stripMciColorCodes(item.title),
                    stripMciColorCodes(item.achievText),
                ]),
                [
                    ['Wiederkehrer', 'Zweimal da'],
                    ['Neugieriger Anrufer', 'Zehnmal da'],
                ]
            );
            const rows = _testDb
                .prepare(
                    'SELECT match, title, text FROM user_achievement WHERE user_id = ? ORDER BY CAST(match AS INTEGER);'
                )
                .all(48)
                .map(r => ({ ...r }));
            assert.deepEqual(rows, [
                { match: '2', title: 'Wiederkehrer', text: 'Zweimal da' },
                { match: '10', title: 'Neugieriger Anrufer', text: 'Zehnmal da' },
            ]);
            const Events = require('../core/events.js');
            assert.deepEqual(
                emitted
                    .filter(
                        ({ name }) =>
                            Events.getSystemEvents().UserAchievementEarned === name
                    )
                    .map(({ data }) => data.title),
                ['Wiederkehrer', 'Neugieriger Anrufer']
            );
        } finally {
            ClientConnections.clientConnections.length = 0;
        }
    });

    it("comes from the user's saved theme when the session is on another", done => {
        //  Theme.getUserTheme() as the #1326 tests stub it: resolved from the
        //  user's saved theme id, never from currentTheme. (Its real
        //  resolution is covered in theme_emulation.test.js.)
        const UserProps = require('../core/user_property.js');
        const themes = {
            german: {
                achievements: {
                    overrides: { user_login_count: { match: { 2: germanTier2 } } },
                },
            },
        };
        Theme.getUserTheme = client => themes[client.user.properties[UserProps.ThemeId]];

        //  the session is on an English theme with its own override
        const info = infoWithTheme(71, {
            overrides: {
                user_login_count: { match: { 2: { title: 'Session Theme Title' } } },
            },
        });
        info.user.properties[UserProps.ThemeId] = 'german';
        assert.notEqual(info.client.currentTheme, themes.german);

        build(info, (err, items) => {
            assert.ifError(err);
            assert.equal(items.local.title, 'Wiederkehrer');
            assert.equal(items.global.text, 'testuser ist zurück');
            done();
        });
    });

    describe('dateTimeFormat', function () {
        const ts = new Date(Date.UTC(2026, 11, 18, 13, 5));

        //  the file sets a format on the tier and the whole achievement;
        //  the session's theme helpers give 'YYYY-MM-DD' (makeClient())
        function infoWithFormats(userId, tierOverride) {
            const details = Object.assign(fileDetails(), {
                text: 'on {timestamp}',
                dateTimeFormat: 'MM/DD/YYYY',
            });
            const overrides =
                undefined === tierOverride
                    ? undefined
                    : { user_login_count: { match: { 2: tierOverride } } };
            return infoWithTheme(
                userId,
                { overrides },
                {
                    details,
                    timestamp: ts,
                    achievement: Achievement.factory(
                        makeAchievementData({ dateTimeFormat: 'YYYY/MM/DD' })
                    ),
                }
            );
        }

        it("wins over the file's tier and achievement formats", done => {
            const info = infoWithFormats(72, { dateTimeFormat: 'DD.MM.YYYY' });
            build(info, (err, items) => {
                assert.ifError(err);
                assert.equal(info.dateTimeFormat, 'DD.MM.YYYY');
                //  13:05 UTC: the 18th in any zone a test runs in
                assert.equal(items.local.text, 'on 18.12.2026');
                //  the words are the file's: only the format was overridden
                assert.equal(items.local.title, 'Return Caller');
                done();
            });
        });

        it('wins over the achievement-wide format when the tier has none', done => {
            const info = infoWithFormats(73, { dateTimeFormat: 'DD.MM.YYYY' });
            delete info.details.dateTimeFormat;
            build(info, err => {
                assert.ifError(err);
                assert.equal(info.dateTimeFormat, 'DD.MM.YYYY');
                done();
            });
        });

        it('ignores a blank override', done => {
            const info = infoWithFormats(74, { dateTimeFormat: '  ' });
            build(info, err => {
                assert.ifError(err);
                assert.equal(info.dateTimeFormat, 'MM/DD/YYYY');
                done();
            });
        });

        it("leaves the file's format with no override", done => {
            const info = infoWithFormats(75, undefined);
            build(info, err => {
                assert.ifError(err);
                assert.equal(info.dateTimeFormat, 'MM/DD/YYYY');
                done();
            });
        });

        it("beats the theme's own format when the file sets none", done => {
            const info = infoWithTheme(76, {
                overrides: {
                    user_login_count: { match: { 2: { dateTimeFormat: 'DD.MM.YYYY' } } },
                },
            });
            build(info, err => {
                assert.ifError(err);
                assert.equal(info.dateTimeFormat, 'DD.MM.YYYY');
                done();
            });
        });

        it("uses the theme's own format with no override and none in the file", done => {
            const info = infoWithTheme(77, {});
            build(info, err => {
                assert.ifError(err);
                assert.equal(info.dateTimeFormat, 'YYYY-MM-DD');
                done();
            });
        });
    });

    it('uses no overrides with no session to take a theme from', done => {
        const info = infoWithTheme(69, {}, { client: null });
        build(info, (err, items) => {
            assert.ifError(err);
            assert.equal(items.local.title, 'Return Caller');
            done();
        });
    });
});
