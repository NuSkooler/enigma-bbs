/* jslint node: true */
'use strict';

//  ENiGMA½
const Config = require('./config.js').get;
const Log = require('./logger.js').log;
const { getMessageAreaByTag, getMessageConferenceByTag } = require('./message_area.js');
const clientConnections = require('./client_connections.js');
const StatLog = require('./stat_log.js');
const FileBaseFilters = require('./file_base_filter.js');
const { formatByteSize } = require('./string_util.js');
const ANSI = require('./ansi_term.js');
const PipeCodes = require('./pipe_codes.js');
const UserProps = require('./user_property.js');
const UserTime = require('./user_time.js');
const SysProps = require('./system_property.js');
const SysLogKeys = require('./system_log.js');
const ActivityPubSettings = require('./activitypub/settings');
const { userNameToSubject } = require('./activitypub/util');
const { getServer } = require('./listening_server');

//  deps
const { getShortVersion, getGitRevision } = require('./version.js');
const os = require('os');
const _ = require('lodash');
const stringFormat = require('./string_format');
const moment = require('moment');
const async = require('async');

exports.getPredefinedMCIValue = getPredefinedMCIValue;
exports.getPredefinedMCIFormatObject = getPredefinedMCIFormatObject;
exports.formatThemeText = formatThemeText;
exports.init = init;

function init(cb) {
    async.series(
        [
            callback => {
                return setNextRandomRumor(callback);
            },
            callback => {
                //  by fetching a memory or load we'll force a refresh now
                StatLog.getSystemStat(SysProps.SystemMemoryStats);
                return callback(null);
            },
        ],
        err => {
            return cb(err);
        }
    );
}

//  :TODO: move this to stat_log.js like system memory is handled
function setNextRandomRumor(cb) {
    StatLog.getSystemLogEntries(
        SysLogKeys.UserAddedRumorz,
        StatLog.Order.Random,
        1,
        (err, entry) => {
            if (entry) {
                entry = entry[0];
            }
            const randRumor = entry && entry.log_value ? entry.log_value : '';
            StatLog.setNonPersistentSystemStat(SysProps.NextRandomRumor, randRumor);
            if (cb) {
                return cb(null);
            }
        }
    );
}

function getUserRatio(client, propA, propB) {
    const a = StatLog.getUserStatNum(client.user, propA);
    const b = StatLog.getUserStatNum(client.user, propB);
    const ratio = ~~((a / b) * 100);
    return `${ratio}%`;
}

function userStatAsString(client, statName, defaultValue) {
    return (StatLog.getUserStat(client.user, statName) || defaultValue).toLocaleString();
}

function toNumberWithCommas(x) {
    return x.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function userStatAsCountString(client, statName, defaultValue) {
    const value = StatLog.getUserStatNum(client.user, statName) || defaultValue;
    return toNumberWithCommas(value);
}

//  as core/theme.js, for a session still on the placeholder theme, which has
//  no helpers (a pre-login screen can show these codes)
const DefaultMrcActivityIndicators = [' ', '░', '▒', '▓'];

function themeIndicators(client, helperName, defaultIndicators) {
    const helper = _.get(client, ['currentTheme', 'helpers', helperName]);
    const indicators = _.isFunction(helper) ? helper() : null;
    return Array.isArray(indicators) && indicators.length
        ? indicators
        : defaultIndicators;
}

function getMrcNetworkStats() {
    return StatLog.getSystemStat(SysProps.MrcNetworkStats) || null;
}

//  String(), not toLocaleString(), as NT and TU: "1,234" reaches {MU} as text
function mrcNetworkStat(name) {
    const stats = getMrcNetworkStats();
    return stats ? String(stats[name]) : '';
}

// lazy cache
let cachedWebServer;
function getWebServer() {
    if (undefined === cachedWebServer) {
        cachedWebServer = getServer('codes.l33t.enigma.web.server');
    }
    return cachedWebServer ? cachedWebServer.instance : null;
}

const PREDEFINED_MCI_GENERATORS = {
    //
    //  Board
    //
    BN: function boardName() {
        return Config().general.boardName;
    },

    //  ENiGMA
    //  X.Y.Z only: callers are told no more than that (see version.js)
    VL: function versionLabel() {
        return 'ENiGMA½ v' + getShortVersion();
    },
    VN: function version() {
        return getShortVersion();
    },
    //  the commit (abc1234[-dirty]), '' if unknown: for the sysop's screens
    VR: function versionRevision() {
        return getGitRevision();
    },

    //  +op info
    SN: function opUserName() {
        return StatLog.getSystemStat(SysProps.SysOpUsername);
    },
    SR: function opRealName() {
        return StatLog.getSystemStat(SysProps.SysOpRealName);
    },
    SL: function opLocation() {
        return StatLog.getSystemStat(SysProps.SysOpLocation);
    },
    SA: function opAffils() {
        return StatLog.getSystemStat(SysProps.SysOpAffiliations);
    },
    SS: function opSex() {
        return StatLog.getSystemStat(SysProps.SysOpSex);
    },
    SE: function opEmail() {
        return StatLog.getSystemStat(SysProps.SysOpEmailAddress);
    },

    //
    //  Current user / session
    //
    UN: function userName(client) {
        return client.user.username;
    },
    UI: function userId(client) {
        return client.user.userId.toString();
    },
    UG: function groups(client) {
        return Object.values(client.user.groups).join(', ');
    },
    UR: function realName(client) {
        return userStatAsString(client, UserProps.RealName, '');
    },
    AS: function activityPubSubjectName(client) {
        const activityPubSettings = ActivityPubSettings.fromUser(client.user);
        if (!activityPubSettings.enabled) {
            return '(disabled)';
        }
        const webServer = getWebServer();
        if (!webServer) {
            return 'N/A';
        }
        return userNameToSubject(client.user.username);
    },
    LO: function location(client) {
        return userStatAsString(client, UserProps.Location, '');
    },
    UA: function age(client) {
        return client.user.getAge().toString();
    },
    BD: function birthdate(client) {
        //  iNiQUiTY
        return moment(client.user.properties[UserProps.Birthdate]).format(
            client.currentTheme.helpers.getDateFormat()
        );
    },
    US: function sex(client) {
        return userStatAsString(client, UserProps.Sex, '');
    },
    UE: function emailAddress(client) {
        return userStatAsString(client, UserProps.EmailAddress, '');
    },
    UW: function webAddress(client) {
        return userStatAsString(client, UserProps.WebAddress, '');
    },
    UF: function affils(client) {
        return userStatAsString(client, UserProps.Affiliations, '');
    },
    UT: function themeName(client) {
        return _.get(
            client,
            'currentTheme.info.name',
            userStatAsString(client, UserProps.ThemeId, '')
        );
    },
    UD: function themeId(client) {
        //
        //  The user's theme property; but when that theme is for another
        //  terminal emulation, the theme this session was given in its place
        //  (#593). On an ANSI-only board, always the property.
        //
        const theme = require('./theme.js');
        const savedThemeId = _.get(client, ['user', 'properties', UserProps.ThemeId]);
        if (!theme.isThemeCompatible(savedThemeId, theme.getSessionEmulation(client))) {
            const sessionThemeId = _.get(client, 'currentTheme.info.themeId');
            if (_.isString(sessionThemeId)) {
                return sessionThemeId;
            }
        }
        return userStatAsString(client, UserProps.ThemeId, '');
    },
    UC: function loginCount(client) {
        return userStatAsCountString(client, UserProps.LoginCount, 0);
    },
    ND: function connectedNode(client) {
        return client.node.toString();
    },
    IP: function clientIpAddress(client) {
        return client.friendlyRemoteAddress();
    },
    ST: function serverName(client) {
        return client.session.serverName;
    },
    FN: function activeFileBaseFilterName(client) {
        const activeFilter = FileBaseFilters.getActiveFilter(client);
        return activeFilter ? activeFilter.name : '(Unknown)';
    },
    DN: function userNumDownloads(client) {
        return userStatAsCountString(client, UserProps.FileDlTotalCount, 0);
    }, //  Obv/2
    DK: function userByteDownload(client) {
        //  Obv/2 uses DK=downloaded Kbytes
        const byteSize = StatLog.getUserStatNum(client.user, UserProps.FileDlTotalBytes);
        return formatByteSize(byteSize, true); //  true=withAbbr
    },
    UP: function userNumUploads(client) {
        return userStatAsCountString(client, UserProps.FileUlTotalCount, 0);
    }, //  Obv/2
    UK: function userByteUpload(client) {
        //  Obv/2 uses UK=uploaded Kbytes
        const byteSize = StatLog.getUserStatNum(client.user, UserProps.FileUlTotalBytes);
        return formatByteSize(byteSize, true); //  true=withAbbr
    },
    NR: function userUpDownRatio(client) {
        //  Obv/2
        return getUserRatio(
            client,
            UserProps.FileUlTotalCount,
            UserProps.FileDlTotalCount
        );
    },
    KR: function userUpDownByteRatio(client) {
        //  Obv/2 uses KR=upload/download Kbyte ratio
        return getUserRatio(
            client,
            UserProps.FileUlTotalBytes,
            UserProps.FileDlTotalBytes
        );
    },

    MS: function accountCreated(client) {
        return moment(client.user.properties[UserProps.AccountCreated]).format(
            client.currentTheme.helpers.getDateFormat()
        );
    },
    PS: function userPostCount(client) {
        return userStatAsCountString(client, UserProps.MessagePostCount, 0);
    },
    PC: function userPostCallRatio(client) {
        return getUserRatio(client, UserProps.MessagePostCount, UserProps.LoginCount);
    },

    MD: function currentMenuDescription(client) {
        return _.has(client, 'currentMenuModule.menuConfig.desc')
            ? client.currentMenuModule.menuConfig.desc
            : '';
    },

    MA: function messageAreaName(client) {
        const area = getMessageAreaByTag(
            client.user.properties[UserProps.MessageAreaTag]
        );
        return area ? area.name : '';
    },
    MC: function messageConfName(client) {
        const conf = getMessageConferenceByTag(
            client.user.properties[UserProps.MessageConfTag]
        );
        return conf ? conf.name : '';
    },
    ML: function messageAreaDescription(client) {
        const area = getMessageAreaByTag(
            client.user.properties[UserProps.MessageAreaTag]
        );
        return area ? area.desc : '';
    },
    CM: function messageConfDescription(client) {
        const conf = getMessageConferenceByTag(
            client.user.properties[UserProps.MessageConfTag]
        );
        return conf ? conf.desc : '';
    },

    SH: function termHeight(client) {
        return client.term.termHeight.toString();
    },
    SW: function termWidth(client) {
        return client.term.termWidth.toString();
    },

    AC: function achievementCount(client) {
        return userStatAsCountString(client, UserProps.AchievementTotalCount, 0);
    },
    AP: function achievementPoints(client) {
        return userStatAsCountString(client, UserProps.AchievementTotalPoints, 0);
    },

    DR: function doorRuns(client) {
        return userStatAsCountString(client, UserProps.DoorRunTotalCount, 0);
    },
    DM: function doorFriendlyRunTime(client) {
        const minutes = client.user.properties[UserProps.DoorRunTotalMinutes] || 0;
        return moment.duration(minutes, 'minutes').humanize();
    },
    TO: function friendlyTotalTimeOnSystem(client) {
        const minutes = client.user.properties[UserProps.MinutesOnlineTotalCount] || 0;
        return moment.duration(minutes, 'minutes').humanize();
    },

    //
    //  Today's time budget. TR and TA render users.unlimitedTimeText when no
    //  limit applies; TD is always a real figure, since usage is tracked even
    //  for a user nothing meters.
    //
    TR: function timeRemainingToday(client) {
        const minutes = UserTime.getTimeLeftMinutes(client);
        return null === minutes ? UserTime.unlimitedTimeText() : minutes.toString();
    },
    TA: function timeAllowedToday(client) {
        const minutes = UserTime.getAllowedMinutesToday(client);
        return null === minutes ? UserTime.unlimitedTimeText() : minutes.toString();
    },
    TD: function timeUsedToday(client) {
        return UserTime.getTimeUsedTodayMinutes(client.user).toString();
    },
    NM: function userNewMessagesAddressedToCount(client) {
        return StatLog.getUserStatNumByClient(
            client,
            UserProps.NewAddressedToMessageCount
        ).toString();
    },
    NP: function userNewPrivateMailCount(client) {
        return StatLog.getUserStatNumByClient(
            client,
            UserProps.NewPrivateMailCount
        ).toString();
    },
    //
    //  New as new_scan and msg_list count it: after the lastread pointer,
    //  raised to the user's new scan floor. See getMessageAreaStats().
    //
    NA: function userNewMessagesInCurrentAreaCount(client) {
        return StatLog.getUserStatNumByClient(
            client,
            UserProps.NewMessageCountCurrentArea
        ).toString();
    },
    NC: function userNewMessagesInCurrentConfCount(client) {
        return StatLog.getUserStatNumByClient(
            client,
            UserProps.NewMessageCountCurrentConf
        ).toString();
    },
    NS: function userNewMessagesInNewScanAreasCount(client) {
        return StatLog.getUserStatNumByClient(
            client,
            UserProps.NewMessageCountNewScan
        ).toString();
    },
    AT: function userCurrentAreaMessageCount(client) {
        return StatLog.getUserStatNumByClient(
            client,
            UserProps.MessageCountCurrentArea
        ).toString();
    },
    IA: function userStatusAvailableIndicator(client) {
        const indicators = client.currentTheme.helpers.getStatusAvailIndicators();
        return client.user.isAvailable() ? indicators[0] || 'Y' : indicators[1] || 'N';
    },
    IV: function userStatusVisibleIndicator(client) {
        const indicators = client.currentTheme.helpers.getStatusVisibleIndicators();
        return client.user.isVisible() ? indicators[0] || 'Y' : indicators[1] || 'N';
    },

    //
    //  Date/Time
    //
    DT: function date(client) {
        return moment().format(client.currentTheme.helpers.getDateFormat());
    },
    CT: function time(client) {
        return moment().format(client.currentTheme.helpers.getTimeFormat());
    },

    //
    //  OS/System Info
    //
    //  https://github.com/nodejs/node-v0.x-archive/issues/25769
    //
    OS: function operatingSystem() {
        return (
            {
                linux: 'Linux',
                darwin: 'OS X',
                win32: 'Windows',
                sunos: 'SunOS',
                freebsd: 'FreeBSD',
                android: 'Android',
                openbsd: 'OpenBSD',
                aix: 'IBM AIX',
            }[os.platform()] || os.type()
        );
    },

    OA: function systemArchitecture() {
        return os.arch();
    },

    SC: function systemCpuModel() {
        //
        //  Clean up CPU strings a bit for better display
        //
        return os
            .cpus()[0]
            .model.replace(/\(R\)|\(TM\)|processor|CPU/gi, '')
            .replace(/\s+(?= )/g, '')
            .trim();
    },

    MB: function totalMemoryBytes() {
        const stats = StatLog.getSystemStat(SysProps.SystemMemoryStats) || {
            totalBytes: 0,
        };
        return formatByteSize(stats.totalBytes, true); //  true=withAbbr
    },
    MF: function totalMemoryFreeBytes() {
        const stats = StatLog.getSystemStat(SysProps.SystemMemoryStats) || {
            freeBytes: 0,
        };
        return formatByteSize(stats.freeBytes, true); //  true=withAbbr
    },
    LA: function systemLoadAverage() {
        const stats = StatLog.getSystemStat(SysProps.SystemLoadStats) || { average: 0.0 };
        return stats.average.toLocaleString();
    },
    CL: function systemCurrentLoad() {
        const stats = StatLog.getSystemStat(SysProps.SystemLoadStats) || { current: 0 };
        return `${stats.current}%`;
    },
    UU: function systemUptime() {
        return moment.duration(process.uptime(), 'seconds').humanize();
    },
    NV: function nodeVersion() {
        return process.version;
    },
    AN: function activeNodes() {
        return clientConnections
            .getActiveConnections(clientConnections.UserVisibleConnections)
            .length.toString();
    },

    TC: function totalCalls() {
        return StatLog.getSystemStat(SysProps.LoginCount).toLocaleString();
    },
    TT: function totalCallsToday() {
        return StatLog.getSystemStat(SysProps.LoginsToday).toLocaleString();
    },

    PI: function processBytesIngress() {
        const stats = StatLog.getSystemStat(SysProps.ProcessTrafficStats) || {
            ingress: 0,
        };
        return stats.ingress.toLocaleString();
    },
    PE: function processBytesEgress() {
        const stats = StatLog.getSystemStat(SysProps.ProcessTrafficStats) || {
            egress: 0,
        };
        return stats.egress.toLocaleString();
    },

    RR: function randomRumor() {
        //  start the process of picking another random one
        setNextRandomRumor();

        return StatLog.getSystemStat('random_rumor');
    },

    //
    //  System File Base, Up/Download Info
    //
    SD: function systemNumDownloads() {
        return StatLog.getFriendlySystemStat(SysProps.FileDlTotalCount, 0);
    },
    SO: function systemByteDownload() {
        const byteSize = StatLog.getSystemStatNum(SysProps.FileDlTotalBytes);
        return formatByteSize(byteSize, true); //  true=withAbbr
    },
    SU: function systemNumUploads() {
        return StatLog.getFriendlySystemStat(SysProps.FileUlTotalCount, 0);
    },
    SP: function systemByteUpload() {
        const byteSize = StatLog.getSystemStatNum(SysProps.FileUlTotalBytes);
        return formatByteSize(byteSize, true); //  true=withAbbr
    },
    TF: function totalFilesOnSystem() {
        const areaStats = StatLog.getSystemStat(SysProps.FileBaseAreaStats);
        return _.get(areaStats, 'totalFiles', 0).toLocaleString();
    },
    TB: function totalBytesOnSystem() {
        const areaStats = StatLog.getSystemStat(SysProps.FileBaseAreaStats);
        const totalBytes = parseInt(_.get(areaStats, 'totalBytes', 0));
        return formatByteSize(totalBytes, true); //  true=withAbbr
    },
    PT: function messagesPostedToday() {
        //  Obv/2
        return StatLog.getFriendlySystemStat(SysProps.MessagesToday, 0);
    },
    TP: function totalMessagesOnSystem() {
        //  Obv/2
        return StatLog.getFriendlySystemStat(SysProps.MessageTotalCount, 0);
    },
    FT: function totalUploadsToday() {
        //  Obv/2
        return StatLog.getFriendlySystemStat(SysProps.FileUlTodayCount, 0);
    },
    FB: function totalUploadBytesToday() {
        const byteSize = StatLog.getSystemStatNum(SysProps.FileUlTodayBytes);
        return formatByteSize(byteSize, true); //  true=withAbbr
    },
    DD: function totalDownloadsToday() {
        //  iNiQUiTY
        return StatLog.getFriendlySystemStat(SysProps.FileDlTodayCount, 0);
    },
    DB: function totalDownloadBytesToday() {
        const byteSize = StatLog.getSystemStatNum(SysProps.FileDlTodayBytes);
        return formatByteSize(byteSize, true); //  true=withAbbr
    },
    NT: function totalNewUsersToday() {
        // Obv/2
        //  NT, TU: String(), not toLocaleString(); "1,234" reaches {TU} as text
        return String(StatLog.getSystemStatNum(SysProps.NewUsersTodayCount));
    },

    //  :TODO: TZ - Average *system* post/call ratio (iNiQUiTY)

    TU: function totalSystemUsers() {
        return String(StatLog.getSystemStatNum(SysProps.TotalUserCount) || 1);
    },

    LC: function lastCallerUserName() {
        //  Obv/2
        const lastLogin = StatLog.getSystemStat(SysProps.LastLogin) || {};
        return lastLogin.userName || 'N/A';
    },
    LD: function lastCallerDate(client) {
        const lastLogin = StatLog.getSystemStat(SysProps.LastLogin) || {};
        if (!lastLogin.timestamp) {
            return 'N/A';
        }
        return lastLogin.timestamp.format(client.currentTheme.helpers.getDateFormat());
    },
    LT: function lastCallerTime(client) {
        const lastLogin = StatLog.getSystemStat(SysProps.LastLogin) || {};
        if (!lastLogin.timestamp) {
            return 'N/A';
        }
        return lastLogin.timestamp.format(client.currentTheme.helpers.getTimeFormat());
    },

    //
    //  MRC network, as the MRC server last told the multiplexer (see
    //  core/servers/chat/mrc_multiplexer.js). The numbers are empty while
    //  the board is not connected to MRC.
    //
    MO: function mrcNetworkStatus(client) {
        const indicators = themeIndicators(client, 'getMrcStatusIndicators', []);
        return getMrcNetworkStats()
            ? indicators[0] || 'Online'
            : indicators[1] || 'Offline';
    },
    MN: function mrcBoardCount() {
        return mrcNetworkStat('boardCount');
    },
    MR: function mrcRoomCount() {
        return mrcNetworkStat('roomCount');
    },
    MU: function mrcUserCount() {
        return mrcNetworkStat('userCount');
    },
    MV: function mrcActivityLevel() {
        return mrcNetworkStat('activityLevel');
    },
    MI: function mrcActivityIndicator(client) {
        const stats = getMrcNetworkStats();
        if (!stats) {
            return '';
        }
        //  a level past the last indicator shows the last one
        const indicators = themeIndicators(
            client,
            'getMrcActivityIndicators',
            DefaultMrcActivityIndicators
        );
        return String(
            indicators[Math.min(stats.activityLevel, indicators.length - 1)] || ''
        );
    },

    //
    //  Special handling for XY
    //
    XY: function xyHack() {
        return; /* nothing */
    },

    //
    //  Various movement by N
    //
    CF: function cursorForwardBy(client, n = 1) {
        return ANSI.forward(n);
    },
    CB: function cursorBackBy(client, n = 1) {
        return ANSI.back(n);
    },
    CU: function cursorUpBy(client, n = 1) {
        return ANSI.up(n);
    },
    CD: function cursorDownBy(client, n = 1) {
        return ANSI.down(n);
    },
};

//  Pipe-coded MCI (|UN, |CF05, ...) resolves through here; pipe_codes.js does
//  not require this module, so it is told instead.
PipeCodes.setMciResolver(
    getPredefinedMCIValue,
    new Set(Object.keys(PREDEFINED_MCI_GENERATORS))
);

function getPredefinedMCIValue(client, code, extra) {
    if (!client || !code) {
        return;
    }

    const generator = PREDEFINED_MCI_GENERATORS[code];

    if (generator) {
        let value;
        try {
            value = generator(client, extra);
        } catch (e) {
            Log.error(
                { code: code, exception: e.message },
                `Failed generating predefined MCI value (${code})`
            );
        }

        return value;
    }
}

function getPredefinedMCIFormatObject(client, text) {
    const re = /\{([A-Z]{2})(?:[!:][^}]+)?\}/g;
    let m;
    const formatObj = {};
    while ((m = re.exec(text))) {
        const v = getPredefinedMCIValue(client, m[1]);
        if (v) {
            if (!isNaN(v)) {
                formatObj[m[1]] = parseInt(v);
            } else {
                formatObj[m[1]] = v;
            }
        }
    }

    return _.isEmpty(formatObj) ? null : formatObj;
}

function formatThemeText(client, format, fields) {
    const values = Object.create(fields || null);
    const predefined = getPredefinedMCIFormatObject(client, format);
    _.forEach(predefined, (value, code) => {
        if (undefined === _.get(fields, code)) {
            values[code] = value;
        }
    });
    return stringFormat(format, values, { client, literalValues: true });
}
