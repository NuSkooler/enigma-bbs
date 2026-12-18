/* jslint node: true */
'use strict';

//  ENiGMA½
const Events = require('./events.js');
const AchievementTypes = require('./achievement_types.js');
const Config = require('./config.js').get;
const ConfigLoader = require('./config_loader');
const { getConfigPath } = require('./config_util');

//  Where the achievements file is: read when it is needed, not through the
//  Config captured above, which is bound to whatever config.js exported when
//  this module was first required. config_util.getConfigPath() does the same.
const systemConfig = () => require('./config.js').get();
const UserDb = require('./database.js').dbs.user;
const { getISOTimestampString, coerceToText } = require('./database.js');
const UserInterruptQueue = require('./user_interrupt_queue.js');
const { InterruptType } = UserInterruptQueue;
const { getConnectionByUserId } = require('./client_connections.js');
const UserProps = require('./user_property.js');
const { Errors, ErrorReasons } = require('./enig_error.js');
const Theme = require('./theme.js'); //  getThemeArt() looked up when called
const { pipeToAnsi, stripMciColorCodes } = require('./color_codes.js');
const { stripTerminalControls } = require('./string_util.js');
const stringFormat = require('./string_format.js');
const StatLog = require('./stat_log.js');
const Log = require('./logger.js').log;

//  deps
const _ = require('lodash');
const async = require('async');
const moment = require('moment');

//  Fixed set of keys produced by getFormatObject(). Used to build the
//  SGR-wrapping regex once at module load rather than on every display call.
const FORMAT_VAR_KEYS = [
    'userName',
    'userRealName',
    'userLocation',
    'userAffils',
    'nodeId',
    'title',
    'points',
    'achievedValue',
    'matchField',
    'matchValue',
    'timestamp',
    'boardName',
];
//  String.prototype.replace() resets lastIndex before each call, so a
//  module-level regex with the /g flag is safe to reuse across invocations.
const FORMAT_VAR_RE = new RegExp(`{(${FORMAT_VAR_KEYS.join('|')})([^}]*)}`, 'g');

//  What a theme may override per tier; see getThemedMatchDetails()
const THEME_OVERRIDE_FIELDS = ['title', 'text', 'globalText', 'dateTimeFormat'];

exports.getAchievementsEarnedByUser = getAchievementsEarnedByUser;

class Achievement {
    constructor(data) {
        this.data = data;

        //  achievements are retroactive by default
        this.data.retroactive = _.get(this.data, 'retroactive', true);
    }

    static factory(data) {
        if (!data) {
            return;
        }
        let achievement;
        switch (data.type) {
            case Achievement.Types.UserStatSet:
            case Achievement.Types.UserStatInc:
            case Achievement.Types.UserStatIncNewVal:
                achievement = new UserStatAchievement(data);
                break;

            default:
                return;
        }

        if (achievement.isValid()) {
            return achievement;
        }
    }

    static get Types() {
        return AchievementTypes;
    }

    isValid() {
        switch (this.data.type) {
            case Achievement.Types.UserStatSet:
            case Achievement.Types.UserStatInc:
            case Achievement.Types.UserStatIncNewVal:
                if (!_.isString(this.data.statName)) {
                    return false;
                }
                if (!_.isObject(this.data.match)) {
                    return false;
                }
                break;

            default:
                return false;
        }
        return true;
    }

    getMatchDetails(/*matchAgainst*/) {}

    isValidMatchDetails(details) {
        if (
            !details ||
            !_.isString(details.title) ||
            !_.isString(details.text) ||
            !_.isNumber(details.points)
        ) {
            return false;
        }
        return _.isString(details.globalText) || !details.globalText;
    }
}

class UserStatAchievement extends Achievement {
    constructor(data) {
        super(data);

        //  sort match keys for quick match lookup
        this.matchKeys = Object.keys(this.data.match || {})
            .map(k => parseInt(k))
            .sort((a, b) => b - a);
    }

    isValid() {
        if (!super.isValid()) {
            return false;
        }
        return !Object.keys(this.data.match).some(k => !parseInt(k));
    }

    getMatchDetails(matchValue) {
        let ret = [];
        let matchField = this.matchKeys.find(v => matchValue >= v);
        if (matchField) {
            const match = this.data.match[matchField];
            matchField = parseInt(matchField);
            if (this.isValidMatchDetails(match) && !isNaN(matchField)) {
                ret = [match, matchField, matchValue];
            }
        }
        return ret;
    }
}

class Achievements {
    constructor(events) {
        this.events = events;
        this.enabled = false;
    }

    getAchievementByTag(tag) {
        return this.config.get().achievements[tag];
    }

    isEnabled() {
        return this.enabled;
    }

    init(cb) {
        const configPath = this._getConfigPath();
        if (!configPath) {
            Log.info('Achievements are not configured');
            return cb(null);
        }

        const configLoaded = () => {
            if (true !== this.config.get().enabled) {
                Log.info('Achievements are not enabled');
                this.enabled = false;
                this._statNameIndex = new Map();
                this.stopMonitoringUserStatEvents();
            } else {
                Log.info('Achievements are enabled');
                this.enabled = true;
                this._buildAchievementIndex();
                this.monitorUserStatEvents();
            }
        };

        this.config = new ConfigLoader({
            //
            //  Advisory only, exactly as for config.hjson: a problem here is
            //  reported and the file is still applied. ConfigLoader guards
            //  both calls, so nothing in this can stop a load or a reload.
            //
            validator: (userConfig, mergedConfig) => {
                const { isEnabled } = require('./config/report.js');
                //  general.configValidation governs every file, not just its own
                if (!isEnabled(Config())) {
                    return [];
                }

                const { validateConfig } = require('./config/validate.js');
                const {
                    buildAchievementSchema,
                } = require('./config/achievement_schema.js');

                return validateConfig(userConfig, mergedConfig, buildAchievementSchema());
            },
            //
            //  Always the log: unlike config.hjson this is read well after
            //  Log.init(), so there is no reason to interleave with the
            //  startup banner.
            //
            onValidation: issues => {
                require('./config/report.js').reportIssues(issues, {
                    source: 'achievements.hjson',
                    logOnly: true,
                });
            },
            onReload: err => {
                if (!err) {
                    configLoaded();
                }
            },
        });

        this.config.init(configPath, err => {
            if (err && 'ENOENT' === err.code && configPath === err.configPath) {
                //
                //  Not an error worth failing over -- achievements just stay
                //  off, as they always did here -- but say which file and why
                //  it was looked for there. Since #927 a relative name such as
                //  the default "achievements.hjson" resolves beside
                //  config.hjson, so a --config board that used to find the
                //  install's copy no longer does. Logger looked up now, not at
                //  load time.
                //
                require('./logger.js').log.warn(
                    {
                        path: configPath,
                        achievementFile: _.get(systemConfig(), 'general.achievementFile'),
                        configDir: _.get(systemConfig(), 'paths.config'),
                    },
                    'Achievements file not found; achievements are disabled. A relative achievementFile resolves against paths.config (by default the directory holding config.hjson)'
                );
                return cb(null);
            }

            if (err) {
                return cb(err);
            }

            configLoaded();
            return cb(null);
        });
    }

    _getConfigPath() {
        const path = _.get(systemConfig(), 'general.achievementFile');
        if (!path) {
            return;
        }
        return getConfigPath(path); //  qualify
    }

    //  Build a statName → [achievementTag, ...] index from the current config.
    //  Called at startup and on every config reload so the hot-path event
    //  handler pays only a Map.get() instead of a full _.pickBy() scan.
    _buildAchievementIndex() {
        this._statNameIndex = new Map();
        const achievements = _.get(this.config.get(), 'achievements', {});
        const acceptedTypes = [
            Achievement.Types.UserStatSet,
            Achievement.Types.UserStatInc,
            Achievement.Types.UserStatIncNewVal,
        ];
        Object.entries(achievements).forEach(([tag, achievement]) => {
            if (false === achievement.enabled) {
                return;
            }
            if (!acceptedTypes.includes(achievement.type)) {
                return;
            }
            if (!achievement.statName) {
                return;
            }
            const existing = this._statNameIndex.get(achievement.statName) || [];
            existing.push(tag);
            this._statNameIndex.set(achievement.statName, existing);
        });
    }

    loadAchievementHitCount(user, achievementTag, field, cb) {
        //
        //  |match| is VARCHAR and record() stores it as text ('7'). A JS number
        //  is bound as REAL, which the column's TEXT affinity turns into '7.0',
        //  so binding |field| as it comes never matched an earned tier.
        //
        //  |cb| is called outside the try: an exception thrown further down the
        //  (synchronous) chain it starts would otherwise be caught here and
        //  passed to the same callback a second time.
        //
        let row;
        try {
            row = UserDb.prepare(
                `SELECT COUNT() AS count
                FROM user_achievement
                WHERE user_id = ? AND achievement_tag = ? AND match = ?;`
            ).get(user.userId, achievementTag, String(field));
        } catch (err) {
            return cb(err);
        }
        return cb(null, row ? row.count : 0);
    }

    //  Returns a Set of already-earned match values (integers) for a given
    //  user/achievementTag pair — one query instead of N per retroactive tier.
    loadEarnedMatchFields(user, achievementTag, cb) {
        //  |cb| outside the try, as in loadAchievementHitCount()
        let rows;
        try {
            rows = UserDb.prepare(
                `SELECT match FROM user_achievement
                WHERE user_id = ? AND achievement_tag = ?;`
            ).all(user.userId, achievementTag);
        } catch (err) {
            return cb(err);
        }
        return cb(null, new Set(rows.map(r => parseInt(r.match))));
    }

    record(info, localInterruptItem, cb) {
        const cleanTitle = stripMciColorCodes(localInterruptItem.title);
        const cleanText = stripMciColorCodes(localInterruptItem.achievText);

        //
        //  The session's user when there is one, so its in-memory totals move
        //  with the stored ones; otherwise the user the stat event was for. A
        //  stat can change after its caller has gone -- a door's run time is
        //  counted as the door exits, which may be on dropped carrier -- and
        //  that achievement is still earned. See getConnectionForAchievement().
        //
        const user = info.client ? info.client.user : info.user;

        const recordData = [
            user.userId,
            info.achievementTag,
            getISOTimestampString(info.timestamp),
            coerceToText(info.matchField),
            cleanTitle,
            cleanText,
            info.details.points,
        ];

        const events = this.events;

        try {
            const info2 = UserDb.prepare(
                `INSERT OR IGNORE INTO user_achievement (user_id, achievement_tag, timestamp, match, title, text, points)
                VALUES (?, ?, ?, ?, ?, ?, ?);`
            ).run(recordData);

            //  0 changes means the UNIQUE constraint fired - already earned; skip stats/display
            if (0 === info2.changes) {
                return cb(
                    Errors.General('Achievement already acquired', ErrorReasons.TooMany)
                );
            }
        } catch (err) {
            return cb(err);
        }

        StatLog.incrementUserStat(user, UserProps.AchievementTotalCount, 1);
        StatLog.incrementUserStat(
            user,
            UserProps.AchievementTotalPoints,
            info.details.points
        );

        //
        //  Earning an achievement was previously recorded only in the
        //  user_achievement table and the UserAchievementEarned event -- no
        //  Log.* call anywhere -- so it was invisible in the rotating log and
        //  in both WFC log views. `info` matches "User X logged in" and the
        //  other per-user milestones already at that level; drop the whole
        //  category with logging.rotatingFile.level if it is too chatty.
        //
        //  This is also what makes the WFC's `log` notification sink real: the
        //  line is written here for every op, not only one sitting at the WFC.
        //
        Log.info(
            {
                userName: info.user.username,
                userId: info.user.userId,
                nodeId: _.get(info, 'client.node'),
                achievementTag: info.achievementTag,
                points: info.details.points,
                title: cleanTitle,
            },
            `User "${info.user.username}" earned achievement "${cleanTitle}"`
        );

        events.emit(Events.getSystemEvents().UserAchievementEarned, {
            user,
            achievementTag: info.achievementTag,
            points: info.details.points,
            title: cleanTitle,
            text: cleanText,
        });

        return cb(null);
    }

    display(info, interruptItems, cb) {
        //  nobody to show it to when the earner has already gone
        if (interruptItems.local && info.client) {
            UserInterruptQueue.queue(interruptItems.local, { clients: info.client });
        }

        //  everyone else online still hears of it, as they would have a moment
        //  earlier; |omit| of nothing omits nobody
        if (interruptItems.global) {
            UserInterruptQueue.queue(interruptItems.global, { omit: info.client });
        }

        return cb(null);
    }

    recordAndDisplayAchievement(info, cb) {
        async.waterfall(
            [
                callback => {
                    return this.createAchievementInterruptItems(info, callback);
                },
                (interruptItems, callback) => {
                    this.record(info, interruptItems.local, err => {
                        return callback(err, interruptItems);
                    });
                },
                (interruptItems, callback) => {
                    return this.display(info, interruptItems, callback);
                },
            ],
            err => {
                return cb(err);
            }
        );
    }

    monitorUserStatEvents() {
        if (this.userStatEventListeners) {
            return; //  already listening
        }

        const listenEvents = [
            Events.getSystemEvents().UserStatSet,
            Events.getSystemEvents().UserStatIncrement,
        ];

        this.userStatEventListeners = this.events.addMultipleEventListener(
            listenEvents,
            userStatEvent => {
                if (
                    [
                        UserProps.AchievementTotalCount,
                        UserProps.AchievementTotalPoints,
                    ].includes(userStatEvent.statName)
                ) {
                    return;
                }

                if (
                    !_.isNumber(userStatEvent.statValue) &&
                    !_.isNumber(userStatEvent.statIncrementBy)
                ) {
                    return;
                }

                //  O(1) lookup via pre-built index rather than O(N) pickBy scan
                const achievementTags =
                    (this._statNameIndex || new Map()).get(userStatEvent.statName) || [];

                if (0 === achievementTags.length) {
                    return;
                }

                async.eachSeries(
                    achievementTags,
                    (achievementTag, nextAchievementTag) => {
                        const achievement = Achievement.factory(
                            this.getAchievementByTag(achievementTag)
                        );
                        if (!achievement) {
                            return nextAchievementTag(null);
                        }

                        const statValue = parseInt(
                            [
                                Achievement.Types.UserStatSet,
                                Achievement.Types.UserStatIncNewVal,
                            ].includes(achievement.data.type)
                                ? userStatEvent.statValue
                                : userStatEvent.statIncrementBy
                        );
                        if (isNaN(statValue)) {
                            return nextAchievementTag(null);
                        }

                        const [details, matchField, matchValue] =
                            achievement.getMatchDetails(statValue);
                        if (!details) {
                            return nextAchievementTag(null);
                        }

                        async.waterfall(
                            [
                                callback => {
                                    this.loadAchievementHitCount(
                                        userStatEvent.user,
                                        achievementTag,
                                        matchField,
                                        (err, count) => {
                                            if (err) {
                                                return callback(err);
                                            }
                                            return callback(
                                                count > 0
                                                    ? Errors.General(
                                                          'Achievement already acquired',
                                                          ErrorReasons.TooMany
                                                      )
                                                    : null
                                            );
                                        }
                                    );
                                },
                                callback => {
                                    //  null when the caller has already gone
                                    const client = this.getConnectionForAchievement(
                                        userStatEvent,
                                        achievementTag
                                    );

                                    const info = {
                                        achievementTag,
                                        achievement,
                                        details,
                                        client,
                                        matchField, //  match - may be in odd format
                                        matchValue, //  actual value
                                        achievedValue: matchField, //  achievement value met
                                        user: userStatEvent.user,
                                        timestamp: moment(),
                                    };

                                    const achievementsInfo = [info];
                                    return callback(null, achievementsInfo, info);
                                },
                                (achievementsInfo, basicInfo, callback) => {
                                    if (true !== achievement.data.retroactive) {
                                        return callback(null, achievementsInfo);
                                    }

                                    const index = achievement.matchKeys.findIndex(
                                        v => v < matchField
                                    );
                                    if (
                                        -1 === index ||
                                        !Array.isArray(achievement.matchKeys)
                                    ) {
                                        return callback(null, achievementsInfo);
                                    }

                                    //  For userStat, any lesser match keys(values) are also met. Example:
                                    //  matchKeys: [ 500, 200, 100, 20, 10, 2 ]
                                    //                    ^---- we met here
                                    //                         ^------------^ retroactive range
                                    //
                                    //  Single query fetches all already-earned tiers so we can
                                    //  filter client-side rather than issuing N separate queries.
                                    this.loadEarnedMatchFields(
                                        userStatEvent.user,
                                        achievementTag,
                                        (err, earnedFields) => {
                                            if (err) {
                                                return callback(err);
                                            }

                                            achievement.matchKeys
                                                .slice(index)
                                                .forEach(k => {
                                                    const [det, fld, val] =
                                                        achievement.getMatchDetails(k);
                                                    if (!det || earnedFields.has(fld)) {
                                                        return;
                                                    }
                                                    achievementsInfo.push(
                                                        Object.assign({}, basicInfo, {
                                                            details: det,
                                                            matchField: fld,
                                                            achievedValue: fld,
                                                            matchValue: val,
                                                        })
                                                    );
                                                });

                                            return callback(null, achievementsInfo);
                                        }
                                    );
                                },
                                (achievementsInfo, callback) => {
                                    //  reverse achievementsInfo so we display smallest > largest
                                    achievementsInfo.reverse();

                                    async.eachSeries(
                                        achievementsInfo,
                                        (achInfo, nextAchInfo) => {
                                            return this.recordAndDisplayAchievement(
                                                achInfo,
                                                err => {
                                                    //  TooMany means this tier was already in the DB
                                                    //  (race condition or retroactive overlap) — skip
                                                    //  it and continue processing the rest of the batch.
                                                    if (
                                                        err &&
                                                        ErrorReasons.TooMany ===
                                                            err.reasonCode
                                                    ) {
                                                        return nextAchInfo(null);
                                                    }
                                                    return nextAchInfo(err);
                                                }
                                            );
                                        },
                                        err => {
                                            return callback(err);
                                        }
                                    );
                                },
                            ],
                            err => {
                                if (err && ErrorReasons.TooMany !== err.reasonCode) {
                                    //  identifiers only: keep account secrets out of the log
                                    Log.warn(
                                        {
                                            error: err.message,
                                            userId: userStatEvent.user?.userId,
                                            username: userStatEvent.user?.username,
                                            statName: userStatEvent.statName,
                                            statValue: userStatEvent.statValue,
                                            statIncrementBy:
                                                userStatEvent.statIncrementBy,
                                        },
                                        'Error handling achievement for user stat event'
                                    );
                                }
                                return nextAchievementTag(null); //  always try the next, regardless
                            }
                        );
                    }
                );
            }
        );
    }

    //
    //  The session of the user a stat event is for, or null if there is none.
    //
    //  None is normal, not an error: a stat can change after its caller has
    //  disconnected. A door's run time is counted as the door exits, and that
    //  is just as likely to be on dropped carrier as on a clean exit, so the
    //  session is already gone. Such an achievement is recorded all the same,
    //  with its points and its UserAchievementEarned event; only the pop-up,
    //  which needs a session to be shown on, is left out, and its text is
    //  formatted as it is for a session whose theme has no helpers, in the
    //  achievements file's own words: there is no theme to override them.
    //
    getConnectionForAchievement(userStatEvent, achievementTag) {
        const userId = _.get(userStatEvent, 'user.userId');
        const client = getConnectionByUserId(userId) || null;
        if (!client) {
            Log.debug(
                { userId, achievementTag, statName: userStatEvent.statName },
                'No session for user; recording achievement without displaying it'
            );
        }
        return client;
    }

    stopMonitoringUserStatEvents() {
        if (this.userStatEventListeners) {
            this.events.removeMultipleEventListener(this.userStatEventListeners);
            delete this.userStatEventListeners;
        }
    }

    getFormatObject(info) {
        return {
            userName: info.user.username,
            userRealName: info.user.realName(false) || 'N/A',
            userLocation: info.user.properties[UserProps.Location] || 'N/A',
            userAffils: info.user.properties[UserProps.Affiliations] || 'N/A',
            //  no node once the caller has gone; see getConnectionForAchievement()
            nodeId: _.get(info, 'client.node', 'N/A'),
            title: info.details.title,
            points: info.details.points,
            achievedValue: info.achievedValue,
            matchField: info.matchField,
            matchValue: info.matchValue,
            timestamp: moment(info.timestamp).format(info.dateTimeFormat),
            boardName: Config().general.boardName,
        };
    }

    //
    //  The theme an achievement is shown in, or undefined with no session to
    //  show it on: the user's theme, looked up as the login will apply it
    //  when it has not yet (#1326), and so the same theme as the client's
    //  once it has. See createAchievementInterruptItems().
    //
    getThemeFor(client) {
        if (!client) {
            return undefined;
        }
        return Theme.getUserTheme(client) || client.currentTheme;
    }

    //
    //  |details| (a tier from achievements.hjson) with |theme|'s overrides
    //  for it applied, from the theme's
    //  customization.achievements.overrides.<tag>.match.<tier>: so a theme
    //  can carry the words, and the way it writes dates, in its own language.
    //
    //  Only those: title, text, globalText and dateTimeFormat. Points are the
    //  score and the same in every theme, art is already looked up in the
    //  theme, and the rest stays the achievements file's. A globalText
    //  override replaces an announcement the file has; it does not add one
    //  where the file has none. A dateTimeFormat override beats the file's,
    //  the tier's or the achievement's (see createAchievementInterruptItems()).
    //  A value that is not a string, or is empty or only spaces, is ignored:
    //  an override rewords a tier, it cannot blank its title or text, or
    //  silence its announcement.
    //
    //  Tier keys are strings in HJSON; |matchField| is the number the tier
    //  was parsed to, so the theme's key is the one achievements.hjson uses.
    //
    //  Returns |details| itself when nothing applies, else a copy: the
    //  achievements file's own tier is never changed.
    //
    getThemedMatchDetails(details, theme, achievementTag, matchField) {
        const overrides = _.get(theme, [
            'achievements',
            'overrides',
            achievementTag,
            'match',
            String(matchField),
        ]);
        if (!_.isObject(overrides)) {
            return details;
        }

        let themed = details;
        THEME_OVERRIDE_FIELDS.forEach(field => {
            const value = overrides[field];
            if (!_.isString(value) || !value.trim()) {
                return;
            }
            if ('globalText' === field && !details.globalText) {
                return;
            }
            if (themed === details) {
                themed = Object.assign({}, details);
            }
            themed[field] = value;
        });
        return themed;
    }

    //  |formatObj| is optional; if provided it is reused instead of calling
    //  getFormatObject() again (avoids redundant property reads per display).
    getFormattedTextFor(info, textType, defaultSgr = '|07', formatObj = null) {
        //  createAchievementInterruptItems() has looked the theme up already
        const theme = 'theme' in info ? info.theme : this.getThemeFor(info.client);
        const themeDefaults = _.get(theme, 'achievements.defaults') || {};
        const textTypeSgr = themeDefaults[`${textType}SGR`] || defaultSgr;

        if (!formatObj) {
            formatObj = this.getFormatObject(info);
        }

        const wrap = input => {
            //  FORMAT_VAR_RE is a module-level constant; replace() resets lastIndex
            //  automatically before each call so it is safe to reuse with /g.
            return input.replace(FORMAT_VAR_RE, (m, formatVar, formatOpts) => {
                const varSgr = themeDefaults[`${formatVar}SGR`] || textTypeSgr;
                let r = `${varSgr}{${formatVar}`;
                if (formatOpts) {
                    r += formatOpts;
                }
                return `${r}}${textTypeSgr}`;
            });
        };

        return stringFormat(`${textTypeSgr}${wrap(info.details[textType])}`, formatObj);
    }

    createAchievementInterruptItems(info, cb) {
        //
        //  Login stats are recorded before the user's theme is applied
        //  (completeLogin() runs ahead of applyLogin(), #1263), so an
        //  achievement earned by logging in finds the client still on the
        //  pre-login theme, or on the pre-theme placeholder, which has no
        //  helpers. The format is the user's theme's, looked up as the login
        //  will apply it (#1326), and the same theme as the client's once it
        //  has. The board's format is the last resort, as it is for the theme
        //  helper itself.
        //
        //  With no session at all (see getConnectionForAchievement()) there is
        //  no theme to ask, and the board's format is used.
        //
        //  Everything else the theme gives an achievement comes from that
        //  same theme: its colours and formats (achievements.defaults) and
        //  the title, text and date format it overrides for this tier
        //  (achievements.overrides, #1390).
        //
        //  The date format, most specific first: the tier's (the theme's
        //  override for it, else the file's), the achievement's in the file,
        //  then the theme's own. A theme overrides an achievement-wide format
        //  tier by tier; there is no achievement-wide override.
        //
        //  The announcement to everyone else online (globalText) is built
        //  here, once, and so in the earner's theme, as its globalFormat and
        //  art always were; it is not rebuilt in each recipient's theme.
        //
        info.theme = this.getThemeFor(info.client);
        info.details = this.getThemedMatchDetails(
            info.details,
            info.theme,
            info.achievementTag,
            info.matchField
        );

        const themeHelpers = _.get(info.theme, 'helpers');
        info.dateTimeFormat =
            info.details.dateTimeFormat ||
            info.achievement.data.dateTimeFormat ||
            (themeHelpers
                ? themeHelpers.getDateTimeFormat()
                : _.get(Config(), 'theme.dateTimeFormat.short') || 'MM/DD/YYYY h:mm a');

        //  Compute once; pass through to avoid redundant property reads.
        const formatObj = this.getFormatObject(info);

        const title = this.getFormattedTextFor(info, 'title', '|07', formatObj);
        const text = this.getFormattedTextFor(info, 'text', '|07', formatObj);

        let globalText;
        if (info.details.globalText) {
            globalText = this.getFormattedTextFor(info, 'globalText', '|07', formatObj);
        }

        const getArt = (name, callback) => {
            //
            //  Most specific first: the tier, then the achievement, then the
            //  file's own top level. |info.achievement| is an Achievement, so
            //  its configuration is under .data -- reading the instance itself
            //  meant the middle tier silently never matched.
            //
            const spec =
                _.get(info.details, `art.${name}`) ||
                _.get(info.achievement, `data.art.${name}`) ||
                _.get(this.config.get(), `art.${name}`);
            //  art is the theme's, and there is no session to say which theme
            if (!spec || !info.client) {
                return callback(null);
            }
            const getArtOpts = {
                name: spec,
                client: info.client,
                random: false,
            };
            Theme.getThemeArt(getArtOpts, (err, artInfo) => {
                //  ignore errors
                return callback(artInfo ? artInfo.data : null);
            });
        };

        const interruptItems = {};
        let itemTypes = ['local'];
        if (globalText) {
            itemTypes.push('global');
        }

        async.each(
            itemTypes,
            (itemType, nextItemType) => {
                async.waterfall(
                    [
                        callback => {
                            getArt(`${itemType}Header`, headerArt => {
                                return callback(null, headerArt);
                            });
                        },
                        (headerArt, callback) => {
                            getArt(`${itemType}Footer`, footerArt => {
                                return callback(null, headerArt, footerArt);
                            });
                        },
                        (headerArt, footerArt, callback) => {
                            const itemText = 'global' === itemType ? globalText : text;
                            interruptItems[itemType] = {
                                type:
                                    'global' === itemType
                                        ? InterruptType.AchievementGlobal
                                        : InterruptType.Achievement,
                                //  Who earned it: the ticker and log sinks format
                                //  on this rather than re-parsing |text|. Reads
                                //  info.user / info.client.node as
                                //  getFormatObject() does -- the user is always
                                //  set on this path, including retroactive tiers,
                                //  which Object.assign from the same basicInfo;
                                //  the client is not once the caller has gone,
                                //  and there is then no node.
                                from: {
                                    userName: info.user.username,
                                    userId: info.user.userId,
                                    nodeId: _.get(info, 'client.node'),
                                },
                                achievementTag: info.achievementTag,
                                points: _.get(info, 'details.points', 0),
                                title,
                                achievText: itemText,
                                text: `${title}\r\n${itemText}`,
                                pause: true,
                            };
                            if (headerArt || footerArt) {
                                const themeDefaults =
                                    _.get(info.theme, 'achievements.defaults') || {};
                                const defaultContentsFormat = '{title}\r\n{message}';
                                const contentsFormat =
                                    'global' === itemType
                                        ? themeDefaults.globalFormat ||
                                          defaultContentsFormat
                                        : themeDefaults.format || defaultContentsFormat;

                                //  Reuse the pre-computed formatObj; override title (needs
                                //  '' defaultSgr for art context) and add message.
                                const artFormatObj = Object.assign({}, formatObj, {
                                    title: this.getFormattedTextFor(
                                        info,
                                        'title',
                                        '',
                                        formatObj
                                    ),
                                    message: itemText,
                                });

                                //  the art is the theme's; the text carries
                                //  user names and locations
                                const contents = stripTerminalControls(
                                    pipeToAnsi(stringFormat(contentsFormat, artFormatObj))
                                );

                                interruptItems[itemType].contents = `${
                                    headerArt || ''
                                }\r\n${contents}\r\n${footerArt || ''}`;
                            }
                            return callback(null);
                        },
                    ],
                    err => {
                        return nextItemType(err);
                    }
                );
            },
            err => {
                return cb(err, interruptItems);
            }
        );
    }

    getAchievementsEarnedByUser(userId, cb) {
        let rows;
        try {
            rows = UserDb.prepare(
                `SELECT achievement_tag, timestamp, match, title, text, points
                FROM user_achievement
                WHERE user_id = ?
                ORDER BY DATETIME(timestamp);`
            ).all(userId);
        } catch (err) {
            return cb(err);
        }

        const earned = rows
            .map(row => {
                const achievement = Achievement.factory(
                    this.getAchievementByTag(row.achievement_tag)
                );
                if (!achievement) {
                    return;
                }

                const earnedInfo = {
                    achievementTag: row.achievement_tag,
                    type: achievement.data.type,
                    retroactive: achievement.data.retroactive,
                    title: row.title,
                    text: row.text,
                    points: row.points,
                    timestamp: moment(row.timestamp),
                };

                switch (earnedInfo.type) {
                    case Achievement.Types.UserStatSet:
                    case Achievement.Types.UserStatInc:
                    case Achievement.Types.UserStatIncNewVal:
                        earnedInfo.statName = achievement.data.statName;
                        break;
                }

                return earnedInfo;
            })
            .filter(a => a); //  remove any empty records (ie: no achievement.hjson entry exists anymore).

        return cb(null, earned);
    }
}

let achievementsInstance;

function getAchievementsEarnedByUser(userId, cb) {
    if (!achievementsInstance) {
        return cb(Errors.UnexpectedState('Achievements not initialized'));
    }
    return achievementsInstance.getAchievementsEarnedByUser(userId, cb);
}

exports.moduleInitialize = (initInfo, cb) => {
    achievementsInstance = new Achievements(initInfo.events);
    achievementsInstance.init(err => {
        if (err) {
            return cb(err);
        }

        return cb(null);
    });
};

exports.Achievement = Achievement;
exports.UserStatAchievement = UserStatAchievement;
exports.Achievements = Achievements;
