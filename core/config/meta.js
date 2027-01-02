/* jslint node: true */
'use strict';

//
//  Sparse metadata for the configuration schema.
//
//  core/config_default.js already supplies shape, type and default for most of
//  the tree, mechanically and with no chance of drifting. This file adds only
//  what a default *value* cannot tell us:
//
//    * |openMap|: the keys here are sysop data -- area tags, network names,
//      node addresses -- not setting names. An unrecognised key in one of
//      these is content, never a typo, and must not be reported.
//
//    * Paths the code reads that config_default.js never declares. Without an
//      entry, a perfectly legitimate setting reads as an unknown key. These
//      are not optional polish; see the plan's §0.2.
//
//    * |type| for a node whose default is null, {} or [] and so carries no
//      type at all. Inference deliberately gives up on those rather than
//      guessing; declaring a type here restores checking.
//
//    * |description| / |enum| / |min| / |max| / |integer| (a whole number)
//      for settings a human has to reason about. Sparse by design and grown over time -- see the plan.
//
//    * |pattern| (a JavaScript / JSON Schema regular expression, as a string)
//      for a string with a fixed form, and |patternHint| saying that form in
//      words, for the message when a value does not match.
//
//  Keys are dotted paths. A "*" segment matches exactly one open map key, so
//  "messageConferences.*.areas" describes the areas block of every conference.
//
//  Everything here is optional: a node with no entry still gets shape, type
//  and default from config_default.js. Nothing in this file is required for
//  the schema to build.
//

//  Every server that binds reads this the same way; unset means all
//  interfaces.
const BIND_ADDRESS = {
    type: 'string',
    description: 'Interface to bind to. Unset binds every interface.',
};

//  Every port in the tree means the same thing and has the same bounds.
//  Non-privileged ports are the norm here: the documented pattern is to run
//  unprivileged and NAT or forward the well-known port to it.
const PORT = { type: 'number', min: 1, max: 65535 };

//
//  A QWK-ID names the packets (ID.QWK, ID.REP, ID.MSG) and opens the messages
//  file, so it has to be one offline readers and hubs accept: up to eight
//  letters and digits, starting with a letter. Either case: it is written in
//  upper case.
//
const QWK_ID = {
    type: 'string',
    pattern: '^[A-Za-z][A-Za-z0-9]{0,7}$',
    patternHint: '1-8 letters and digits, starting with a letter',
    description:
        "This board's QWK-ID: names its QWK packets and the messages file in them. 1-8 letters and digits, starting with a letter.",
};

const port = description => Object.assign({ description }, PORT);

//
//  Values copied from code rather than referenced, because meta.js is loaded
//  on the configuration path and requiring the modules that own these would
//  drag otplib and friends into it. test/config_meta.test.js asserts each of
//  these still matches its source, so a copy cannot drift unnoticed.
//
const OTP_METHODS = ['googleAuth', 'rfc6238_TOTP', 'rfc4266_HOTP']; //  user_2fa_otp.js
const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal']; //  bunyan

module.exports = {
    //  ── General ──────────────────────────────────────────────────────────
    'general.boardName': {
        type: 'string',
        description:
            'Name of the board. Also what FTN packets and NNTP responses identify this system as.',
    },
    'general.prettyBoardName': {
        type: 'string',
        description: 'Board name for display; may contain pipe colour codes.',
    },
    'general.telnetHostname': {
        type: 'string',
        description:
            'Hostname shown to users for telnet. Advertised only -- it does not affect what the server binds.',
    },
    'general.sshHostname': {
        type: 'string',
        description:
            'Hostname shown to users for SSH. Advertised only -- it does not affect what the server binds.',
    },
    'general.website': { type: 'string' },
    'general.description': {
        type: 'string',
        description: 'One line describing the board, used where a summary is wanted.',
    },
    'general.closedSystem': {
        type: 'boolean',
        description: 'Refuse new user applications.',
    },
    'general.menuFile': {
        type: 'string',
        description:
            'Menu configuration file. Relative names resolve against paths.config.',
    },
    'general.achievementFile': {
        type: 'string',
        description:
            'Achievement configuration file. Relative names resolve against paths.config.',
    },
    'general.maxConnections': {
        type: 'number',
        min: 0,
        description:
            'Simultaneous connections allowed across every login server. 0 for unlimited.',
    },
    'general.language': {
        type: 'string',
        description:
            "BCP 47 language tag for the board, e.g. 'en-US'. Reported to doors; ENiGMA½ itself is not translated.",
    },

    //  ── Terminal ─────────────────────────────────────────────────────────
    'term.checkUtf8Encoding': {
        type: 'boolean',
        description:
            'Detect UTF-8 by cursor position report. Costs a 2 second connect delay on terminals that do not answer.',
    },
    'term.checkAnsiHomePosition': {
        type: 'boolean',
        description:
            'Detect non-standard positioning by cursor position report. Costs a 3 second connect delay on terminals that do not answer.',
    },
    'term.cp437TermList': {
        type: 'array',
        items: { type: 'string' },
        description: 'Terminal types assumed to be CP437 without probing.',
    },
    'term.utf8TermList': {
        type: 'array',
        items: { type: 'string' },
        description: 'Terminal types assumed to be UTF-8 without probing.',
    },

    //  ── Menus ────────────────────────────────────────────────────────────
    'menus.animations.enabled': {
        type: 'boolean',
        description:
            "Animation views (%AV) animate. Off, each shows its first frame and never ticks. Off here is off everywhere; a menu's config.animations: false turns off just that menu.",
    },
    'menus.animations.minFrameIntervalMs': {
        type: 'number',
        min: 1,
        description: 'No animation frame is drawn sooner than this many ms after the last.',
    },

    //  ── Users ────────────────────────────────────────────────────────────
    'users.usernameMin': { type: 'number', min: 1 },
    'users.usernameMax': { type: 'number', min: 1 },
    'users.usernamePattern': {
        type: 'string',
        description: 'Regular expression, as a string, that a new user name must match. The default rejects a name that starts with a dash.',
    },
    'users.passwordMin': { type: 'number', min: 1 },
    'users.passwordMax': { type: 'number', min: 1 },
    'users.newUserNames': {
        type: 'array',
        items: { type: 'string' },
        description: 'Names that start the new user application instead of a login.',
    },
    'users.badUserNames': {
        type: 'array',
        items: { type: 'string' },
        description: 'Names nobody may apply for.',
    },
    'users.requireActivation': {
        type: 'boolean',
        description: 'New accounts stay inactive until the sysop activates them.',
    },
    'users.preAuthIdleLogoutSeconds': {
        type: 'number',
        min: 0,
        description: 'Idle timeout before login. 0 never disconnects.',
    },
    'users.idleLogoutSeconds': {
        type: 'number',
        min: 0,
        description: 'Idle timeout once logged in. 0 never disconnects.',
    },
    'doors.outputBackpressure.enabled': {
        type: 'boolean',
        description:
            "Pause reading a door's output while its caller is behind, so the door runs at the caller's pace.",
    },
    'doors.outputBackpressure.highWaterBytes': {
        type: 'number',
        min: 1,
        description:
            'Unsent bytes queued for the caller at which door output is paused. Must be greater than lowWaterBytes.',
    },
    'doors.outputBackpressure.lowWaterBytes': {
        type: 'number',
        min: 0,
        description: 'Unsent bytes queued for the caller at which door output resumes.',
    },
    'doors.amiga.snapshotCacheEntries': {
        type: 'number',
        integer: true,
        min: 0,
        max: 64,
        description:
            'Booted Amiga door snapshots kept in memory (about 1.5 MB each, one per door image and machine). 0 boots every session.',
    },
    //  The shipped default is [], which carries no item type of its own.
    'users.timeLimits': {
        type: 'array',
        items: { type: 'object' },
        description:
            'Daily time allowance bands, in minutes. Ordered; first ACS match wins, an entry with no acs is the default, and no match means unlimited.',
    },
    'users.unlimitedTimeText': {
        type: 'string',
        description: 'What the TR and TA MCI codes render when no limit applies.',
    },
    'users.failedLogin.disconnect': {
        type: 'number',
        min: 0,
        description: 'Failed attempts in one session before the connection is dropped. 0 never drops.',
    },
    'users.failedLogin.lockAccount': {
        type: 'number',
        min: 0,
        description: 'Failed attempts before the account is locked. 0 never locks.',
    },
    'users.failedLogin.autoUnlockMinutes': {
        type: 'number',
        min: 0,
        description: 'Unlock a locked account after this long. 0 requires the sysop to unlock it.',
    },
    'users.failedLogin.perAddress': {
        type: 'number',
        integer: true,
        min: 0,
        description:
            'Failed logins one address may make per perAddressWindowMinutes before its further password checks wait (up to 5 s each) before they run. Shared across telnet, SSH, the web terminal, NNTP and REST. Never refused because of the address; loopback and trustedProxies addresses are never slowed. 0 turns it off.',
    },
    'users.failedLogin.perAddressWindowMinutes': {
        type: 'number',
        integer: true,
        min: 1,
        description: 'The window for perAddress. The budget refills evenly over it.',
    },
    'users.unlockAtEmailPwReset': {
        type: 'boolean',
        description: 'A successful password reset by email also unlocks a locked account.',
    },
    'users.twoFactorAuth.method': {
        type: 'string',
        enum: OTP_METHODS,
        description: 'One time password scheme offered for two factor authentication.',
    },

    //  ── Theme ────────────────────────────────────────────────────────────
    //
    //  Both accept "*", which picks a random theme per user rather than naming
    //  one -- see core/nua.js and core/servers/login/login_server_module.js.
    //  Nothing here checks the id names a theme that exists; that needs the
    //  theme list, which loads later.
    //
    'theme.timeWarningText': {
        type: 'string',
        description:
            'Shown as a daily time budget runs down. "{minutes}" and "{plural}" are substituted; pipe codes are honoured. Empty means no warning.',
    },
    'theme.default': {
        type: 'string',
        description:
            'Theme for logged in users: a directory name under paths.themes, or "*" to pick one at random.',
    },
    'theme.preLogin': {
        type: 'string',
        description:
            'Theme used before login: a directory name under paths.themes, or "*" to pick one at random.',
    },
    //
    //  Per terminal emulation (#593): keyed by emulation name ("petscii",
    //  "atascii", ...), each entry overriding theme.default and/or
    //  theme.preLogin for sessions of that emulation. Absent from
    //  config_default.js on purpose; with no entry, theme.default and
    //  theme.preLogin apply as they always have. Either may be "*", which
    //  picks among that emulation's themes only. See core/theme.js.
    //
    'theme.emulations': {
        openMap: true,
        description:
            'Per terminal emulation theme.default and theme.preLogin overrides, keyed by emulation name.',
        value: {
            type: 'object',
            closedKeys: true,
            children: {
                default: {
                    type: 'string',
                    description:
                        'theme.default for this emulation: given to users who sign up on it, and used when a user\'s own theme is not for it. A theme ID, or "*" to pick one at random.',
                },
                preLogin: {
                    type: 'string',
                    description:
                        'theme.preLogin for this emulation: a theme ID, or "*" to pick one of its themes at random.',
                },
            },
        },
    },
    'theme.passwordChar': {
        type: 'string',
        description: 'Character echoed in place of a password.',
    },
    //
    //  Not in config_default.js: an array there would be merged with the
    //  sysop's, not replaced by it. Defaults are in core/theme.js.
    //
    'theme.mrcStatusIndicators': {
        type: 'array',
        description:
            'Two entries for the MO MCI code: connected to MRC, then not. A theme may override it in customization.defaults.',
    },
    'theme.mrcActivityIndicators': {
        type: 'array',
        description:
            'For the MI MCI code: one entry per MRC activity level, from 0 (none) up. A theme may override it in customization.defaults.',
    },

    //  ── Logging ──────────────────────────────────────────────────────────
    //  The rotatingFile block is handed to bunyan as a stream definition.
    'logging.rotatingFile.level': {
        type: 'string',
        enum: LOG_LEVELS,
        description: 'Lowest severity written to the log.',
    },
    'logging.rotatingFile.fileName': {
        type: 'string',
        description: 'Log file name, created under paths.logs.',
    },
    'logging.rotatingFile.period': {
        type: 'string',
        description: 'Rotation period, e.g. "1d" or "1w".',
    },
    'logging.rotatingFile.count': {
        type: 'number',
        min: 0,
        description: 'Rotated files to keep.',
    },
    'logging.traceUserKeyboardInput': {
        type: 'boolean',
        description:
            'Log every key a user presses at trace, passwords included. For debugging input only; never leave it on.',
    },
    'contentServers.web.logging.rotatingFile.level': {
        type: 'string',
        enum: LOG_LEVELS,
        description: 'Lowest severity written to the web server log.',
    },

    //  ── Paths ────────────────────────────────────────────────────────────
    'paths.config': {
        type: 'string',
        description:
            'Directory that relative file names in config.hjson (menuFile, achievementFile, offline mail bulletins) resolve against. Unset, it is the directory holding the loaded config.hjson -- where includes are read from too.',
    },

    //  ── Message area defaults ────────────────────────────────────────────
    'messageAreaDefaults.maxMessages': {
        type: 'number',
        min: 0,
        description:
            'Messages kept per area before the oldest are trimmed. 0 keeps everything.',
    },
    'messageAreaDefaults.maxAgeDays': {
        type: 'number',
        min: 0,
        description: 'Age at which messages are trimmed. 0 keeps everything.',
    },

    //  ── Stat log ─────────────────────────────────────────────────────────
    'statLog.systemEvents.loginHistoryMax': {
        type: 'number',
        min: -1,
        description: 'Login history entries kept. -1 keeps everything.',
    },

    //  ── Message conferences and areas ────────────────────────────────────
    //  Conference tags and area tags are chosen by the sysop.
    messageConferences: { openMap: true },
    'messageConferences.*.areas': { openMap: true },

    //  ── File base ────────────────────────────────────────────────────────
    'fileBase.estimatedTransferCps': {
        type: 'number',
        min: 0,
        description:
            'Assumed bytes/sec when checking a download against the time budget. Deliberately optimistic; 0 disables the check.',
    },
    'fileBase.storageTags': {
        openMap: true,
        value: { type: 'string' },
        description: 'Maps a storage tag to a directory holding that area\'s files.',
    },
    //
    //  The two areas shipped in config_default.js are exemplars, not a key
    //  list: a real area also carries acs, hashTags, sort and friends. The
    //  derived value shape therefore types the keys it knows and tolerates
    //  the rest.
    //
    'fileBase.areas': { openMap: true },
    'fileBase.areaStoragePrefix': {
        type: 'string',
        description: 'Directory a relative storage tag path is resolved against.',
    },
    'fileBase.scanning.enabled': {
        type: 'boolean',
        description:
            'Scan untrusted files (uploads, TIC imports) before anything looks inside them.',
    },
    'fileBase.scanning.failAction': {
        type: 'string',
        enum: ['quarantine', 'delete'],
        description:
            'What happens to a file a scanner finds something in. A file held because a scanner failed is always quarantined.',
    },
    'fileBase.scanning.quarantinePath': {
        type: 'string',
        description:
            'Where rejected files go, each with a JSON sidecar. Relative paths resolve against areaStoragePrefix.',
    },
    'fileBase.scanning.notifyUserIds': {
        type: 'array',
        items: { type: 'number' },
        description: 'User IDs sent a private message about rejected files.',
    },
    'fileBase.scanning.defangExtensions': {
        type: 'array',
        items: { type: 'string' },
        description:
            'Extensions renamed DOS style in quarantine (.exe becomes .ex_), without the dot.',
    },
    //
    //  The shipped default is [], which carries no item type of its own. An
    //  entry holds the chain keys (scanner, sources, fileTypes, timeout,
    //  onError) plus whatever its scanner takes, so the object stays open.
    //
    'fileBase.scanning.scanners': {
        type: 'array',
        items: { type: 'object' },
        description:
            'Scanners run in order: { scanner, sources, fileTypes, timeout, onError, ... }. The first to find something rejects the file.',
    },
    'fileBase.scanning.maxConcurrent': {
        type: 'number',
        min: 1,
        description:
            'Most file scanners running at once, across every source; the rest wait their turn.',
    },
    'fileBase.scanning.maxQueueWaitMs': {
        type: 'number',
        min: 0,
        description:
            'Longest a file waits for a free scanner before that counts as a scanner error (onError applies). 0 waits as long as it takes.',
    },
    'fileBase.scanning.hideInfected': {
        type: 'boolean',
        description:
            'Hide entries a rescan marked infected from users: not listed, found, queued, sent or served. Applies whether or not scanning is enabled.',
    },
    'fileBase.scanning.infectedVisibleAcs': {
        type: 'string',
        description:
            'ACS of users who still see, flagged, and can download entries hidden by hideInfected.',
    },
    'fileBase.web.expireMinutes': {
        type: 'number',
        min: 1,
        description: 'How long a generated web download link stays valid.',
    },

    //  ── Message networks ─────────────────────────────────────────────────
    //
    //  Absent from config_default.js in its entirety, so every level has to
    //  be declared. The key sets below are closed because they are short and
    //  fully enumerable from the code that reads them -- and because a typo
    //  in a network name is one of the failure modes this whole effort exists
    //  to catch.
    //
    messageNetworks: { type: 'object', closedKeys: true },
    'messageNetworks.originLine': {
        type: 'string',
        description: 'Origin line appended to exported FTN messages.',
    },
    'messageNetworks.ftn': { type: 'object', closedKeys: true },
    //
    //  A network's own keys (localAddress, defaultZone, autoAreas...) are
    //  read in several places and are not all declared here: the value shape
    //  types the keys it knows and tolerates the rest.
    //
    'messageNetworks.ftn.networks': {
        openMap: true,
        value: {
            type: 'object',
            closedKeys: false,
            children: {
                //
                //  Where the network's nodelist is found in the file base
                //  (core/ftn_nodelist.js). Optional: a network without it
                //  has no list compiled.
                //
                nodelist: {
                    type: 'object',
                    closedKeys: true,
                    description:
                        'Where the nodelist of this network is found in the file base. The newest list, by the date in its first line, is compiled by the compileFtnNodelists event. Both keys are needed.',
                    children: {
                        areas: {
                            type: 'array',
                            items: { type: 'string' },
                            description:
                                'File area tags to look for the nodelist in, usually the areas its TIC files are imported to.',
                        },
                        fileNames: {
                            type: 'array',
                            items: { type: 'string' },
                            description:
                                'Names of the nodelist files, with wildcards ("NODELIST.*"), matched against the name inside an archive too. Only files and archive members with these names are opened.',
                        },
                    },
                },
            },
        },
    },
    'messageNetworks.ftn.areas': { openMap: true },
    'messageNetworks.ftn.netMail': { type: 'object', closedKeys: true },
    'messageNetworks.ftn.netMail.aliases': { openMap: true },
    'messageNetworks.ftn.netMail.carbonCopy': {
        type: 'array',
        items: { type: 'object' },
        description:
            'Rules that send a copy of NetMail delivered to a local user on to another FTN address, such as a point of theirs: { to, copyTo, network, skipFrom }. "to" is the user name, "copyTo" an address NetMail can be sent to, "network" the network the mail came in on and the copy leaves in (by default the one "copyTo" is reached in), "skipFrom" the author names that are not copied (by default AreaFix, AreaMgr, FileFix and AllFix). Empty: no copies.',
    },
    'messageNetworks.ftn.areaFixStatusPhrases': { type: 'object' },
    'messageNetworks.qwk': { type: 'object', closedKeys: true },
    //
    //  areaTag -> its conference, and for a QWK network node the hub it is
    //  exchanged with. Open, as the Blue Wave areas are not: a key a sysop
    //  keeps here for a mod of their own is not an error.
    //
    'messageNetworks.qwk.areas': {
        openMap: true,
        value: {
            type: 'object',
            children: {
                conference: {
                    type: 'number',
                    integer: true,
                    min: 0,
                    description: 'QWK conference number of this area.',
                },
                hub: {
                    type: 'string',
                    description:
                        'QWK network: the hub (its QWK-ID, a key of scannerTossers.qwk_net.hubs) this area is exchanged with. Needed with more than one hub.',
                },
            },
        },
    },
    'messageNetworks.qwk.bbsID': QWK_ID,

    'messageNetworks.bluewave': { type: 'object', closedKeys: true },
    //
    //  A mistyped key here is silently ignored and the derived value used
    //  instead -- for 'echotag' that quietly changes what a reply routes by --
    //  so the value shape is closed even though the area tags above are not.
    //
    'messageNetworks.bluewave.areas': {
        openMap: true,
        value: {
            type: 'object',
            closedKeys: true,
            children: {
                number: { type: 'number' },
                echotag: { type: 'string' },
                title: { type: 'string' },
            },
        },
    },
    'messageNetworks.bluewave.bbsID': {
        type: 'string',
        description:
            'Packet ID: the 1-8 character root name every file in a Blue Wave packet shares.',
    },

    //  bulletins packed into every QWK and Blue Wave packet
    'messageNetworks.offlineMail': { type: 'object', closedKeys: true },
    'messageNetworks.offlineMail.hello': {
        type: 'string',
        description: 'Path to a welcome screen packed as HELLO. A relative path is taken from paths.config.',
    },
    'messageNetworks.offlineMail.news': {
        type: 'string',
        description: 'Path to a news bulletin packed as BBSNEWS. A relative path is taken from paths.config.',
    },
    'messageNetworks.offlineMail.goodbye': {
        type: 'string',
        description: 'Path to a logoff screen packed as GOODBYE. A relative path is taken from paths.config.',
    },
    'messageNetworks.offlineMail.bulletins': {
        type: 'array',
        items: { type: 'string' },
        description: 'Paths to further bulletins, packed as BLT-0.1, BLT-0.2, ... Relative paths are taken from paths.config.',
    },

    //  ── QWK network node ─────────────────────────────────────────────────
    'scannerTossers.qwk_net.schedule.import': {
        type: 'string',
        nullable: true,
        description: "When to toss hub packets: a schedule ('every 1 hours') and/or '@watch:PATH'.",
    },
    'scannerTossers.qwk_net.schedule.export': {
        type: 'string',
        nullable: true,
        description: "When to write reply packets: a schedule ('every 1 hours') and/or '@immediate'.",
    },
    'scannerTossers.qwk_net.schedule.poll': {
        type: 'string',
        nullable: true,
        description: "When to exchange packets over FTP with the hubs that have 'ftp' ('every 3 hours').",
    },
    'scannerTossers.qwk_net.hubs': {
        openMap: true,
        value: {
            type: 'object',
            closedKeys: true,
            children: {
                qwkId: Object.assign({}, QWK_ID, {
                    description:
                        "This board's QWK-ID on the hub (loop check, ExportedFrom, the FTP user name by default). 1-8 letters and digits, starting with a letter.",
                }),
                domain: {
                    type: 'string',
                    description: 'Domain for the Message-IDs of exported messages; default the QWK-ID.',
                },
                archiveFormat: { type: 'string' },
                qwke: { type: 'boolean' },
                headersDat: { type: 'boolean' },
                ftp: {
                    type: 'object',
                    closedKeys: true,
                    description:
                        'Exchange packets with the hub over FTP (passive, binary). Without tls, plain FTP: the password and the packets travel unencrypted.',
                    children: {
                        host: { type: 'string' },
                        port: { type: 'number' },
                        username: {
                            type: 'string',
                            description: 'Default: qwkId.',
                        },
                        password: {
                            type: 'string',
                            description: "Better as '@file:' or '@environment:' than in the file.",
                        },
                        timeoutSeconds: {
                            type: 'number',
                            min: 1,
                            description:
                                "Silence allowed on a connection, and the deadline of a command's reply. Default 60.",
                        },
                        pollTimeoutSeconds: {
                            type: 'number',
                            min: 1,
                            description:
                                'Deadline of a whole poll: past it the connection is dropped. Default 1800.',
                        },
                        maxPacketMegabytes: {
                            type: 'number',
                            min: 1,
                            description:
                                'Largest hub packet fetched; a larger one is aborted. Default 50.',
                        },
                        tls: {
                            type: 'boolean',
                            description:
                                'Explicit FTPS (AUTH TLS): the password, the commands and the packets encrypted. Default false.',
                        },
                        tlsServerName: {
                            type: 'string',
                            description:
                                "The name the hub's certificate must carry, when not the host's.",
                        },
                        tlsAllowInvalidCertificate: {
                            type: 'boolean',
                            description:
                                'Accept a certificate that cannot be verified (self-signed, expired, another name): encrypted, but anyone on the path can pose as the hub. Default false.',
                        },
                    },
                },
            },
        },
    },

    //  ── FTN BSO scanner/tosser ───────────────────────────────────────────
    'scannerTossers.ftn_bso.nodes': { openMap: true },
    //
    //  Unlike a file area, a ticAreas entry has a short, documented and
    //  fully enumerable key set -- filebase/tic-support.md lists
    //  it -- so this one really can be closed. That matters: 'storageTags'
    //  for 'storageTag', or 'hashTag' for 'hashTags', is silently ignored by
    //  the importer and the override simply never happens.
    //
    'scannerTossers.ftn_bso.ticAreas': {
        openMap: true,
        value: {
            type: 'object',
            closedKeys: true,
            //  a bare string is shorthand for { areaTag: <it> }
            scalarShorthand: true,
            children: {
                areaTag: { type: 'string' },
                storageTag: { type: 'string' },
                //  one or more; a comma separated string or an array
                hashTags: {},
                network: { type: 'string' },
                downlinks: {},
                uplinks: {},
                //
                //  Offered by the FileFix robot to the nodes of |network|
                //  (#752), which the entry then has to name. Left out, the
                //  network's own |fileFix| decides.
                //
                fileFix: {
                    type: 'boolean',
                    description:
                        'Offer this file echo to the nodes of its network through the FileFix robot.',
                },
                //
                //  Carry this echo for downlinks without storing it locally
                //  (#753). Required explicitly and never inferred from an
                //  absent areaTag: a ticAreas key is matched against
                //  fileBase.areas too, so such an entry may well be a working
                //  stored area that inference would turn into a deleting one.
                //
                passthrough: {
                    type: 'boolean',
                    description:
                        'Carry this echo in transit for downlinks rather than storing it in the local file base.',
                },

                //  FTS-5006 "Areadesc", written into a TIC we hatch (#751).
                //  Only ever originated -- a forwarded TIC carries whatever
                //  the hatching system wrote, passed through untouched.
                areaDesc: {
                    type: 'string',
                    description:
                        'Description of this file echo, written as "Areadesc" into TICs we hatch.',
                },
            },
        },
    },
    'scannerTossers.ftn_bso.netMail.routes': { openMap: true },
    'scannerTossers.ftn_bso.binkp.nodes': { openMap: true },
    'scannerTossers.ftn_bso.binkp.tempDir': { type: 'string' },
    //  not in config_default.js: left out, sessionInfo() in
    //  core/binkp/util.js falls back to the board and the sysop
    'scannerTossers.ftn_bso.binkp.systemName': {
        type: 'string',
        description:
            'System name sent to other nodes in the BinkP banner (SYS). Left out: general.boardName.',
    },
    'scannerTossers.ftn_bso.binkp.sysopName': {
        type: 'string',
        description:
            "Sysop name sent to other nodes in the BinkP banner (ZYZ). Left out: the sysop's user name.",
    },
    'scannerTossers.ftn_bso.binkp.location': {
        type: 'string',
        description:
            'Location sent to other nodes in the BinkP banner (LOC). Left out: none is sent.',
    },
    'scannerTossers.ftn_bso.binkp.flowDispositionRoots': {
        type: 'array',
        items: { type: 'string' },
        description:
            "Directories, besides the outbound, inbound and TIC transit directories, in which a flow file's '^', '-' and '#' entries are deleted or truncated after sending. Elsewhere the file is sent and left in place.",
    },
    //  null, false and '' all mean "no default network" -- every network gets
    //  its own suffixed directory and nothing lands in outbound/. See
    //  resolveDefaultNetworkName() in core/bso_util.js, which is explicit about
    //  it, and the BSO Import / Export docs, which document setting it to null.
    'scannerTossers.ftn_bso.defaultNetwork': {
        type: 'string',
        nullable: true,
        description:
            'Network whose outbound goes in the unsuffixed directory; null for none.',
    },
    'scannerTossers.ftn_bso.schedule': { type: 'object' },
    'scannerTossers.ftn_bso.packetTargetByteSize': {
        type: 'number',
        min: 1,
        description: 'Start a new packet once the current one passes this size.',
    },
    'scannerTossers.ftn_bso.bundleTargetByteSize': {
        type: 'number',
        min: 1,
        description: 'Start a new bundle once the current one passes this size.',
    },
    'scannerTossers.ftn_bso.maxMessageLength': {
        type: 'number',
        min: 0,
        integer: true,
        description:
            'Longest message body, in bytes, imported from a packet; longer ones are logged, skipped and the packet copied to the reject directory. 0 for no limit; values below 16384 are taken as a mistake and the default (1048576) is used.',
    },
    'scannerTossers.ftn_bso.packetMsgEncoding': {
        type: 'string',
        description: 'Encoding for exported message text, e.g. "cp437" or "utf8".',
    },
    'scannerTossers.ftn_bso.packetAnsiMsgEncoding': {
        type: 'string',
        description: 'Encoding for exported messages containing ANSI art.',
    },
    //  0 listens on any free port, as with listen(0); the "listening" log line
    //  shows the port picked (core/scanner_tossers/binkp.js)
    'scannerTossers.ftn_bso.binkp.inbound.port': Object.assign({}, PORT, {
        min: 0,
        description: 'Inbound BinkP port. 0 listens on any free port (for testing).',
    }),
    'scannerTossers.ftn_bso.binkp.inbound.enabled': {
        type: 'boolean',
        description: 'Listen for inbound BinkP sessions.',
    },
    //  The optional TLS (binkps) listener. config_default.js only has it as a
    //  comment, so every key the listener reads (core/scanner_tossers/binkp.js,
    //  LISTENER_BOUND_KEYS) is declared here. The port is 0-able like
    //  inbound.port and defaults to 24555 in code.
    //  closed: these are every key it reads, so a typo is reported
    'scannerTossers.ftn_bso.binkp.inbound.tls': { type: 'object', closedKeys: true },
    'scannerTossers.ftn_bso.binkp.inbound.tls.enabled': {
        type: 'boolean',
        description: 'Also listen for BinkP sessions over TLS (binkps).',
    },
    'scannerTossers.ftn_bso.binkp.inbound.tls.port': Object.assign({}, PORT, {
        min: 0,
        description:
            'Inbound BinkP TLS port; 24555 if unset. 0 listens on any free port (for testing).',
    }),
    'scannerTossers.ftn_bso.binkp.inbound.tls.certFile': {
        type: 'string',
        description: 'Path to the PEM certificate for the TLS listener.',
    },
    'scannerTossers.ftn_bso.binkp.inbound.tls.keyFile': {
        type: 'string',
        description: 'Path to the PEM private key for the TLS listener.',
    },
    //  null and '' both turn the pull cycle off: _startPullSchedule() in
    //  core/scanner_tossers/binkp.js starts nothing for a falsy schedule, and
    //  the BinkP docs document setting it to null
    'scannerTossers.ftn_bso.binkp.pullSchedule': {
        type: 'string',
        nullable: true,
        description:
            'When to poll uplinks for waiting mail, in the same syntax as eventScheduler; null or "" for never.',
    },

    //
    //  TIC. Every enum below is the full set the code recognises; see
    //  filebase/tic-support.md.
    //
    'scannerTossers.ftn_bso.tic.descPriority': {
        type: 'string',
        enum: ['diz', 'tic'],
        description:
            'Where a file description comes from: "diz" prefers a FILE_ID.DIZ inside the file, "tic" prefers the TIC\'s own Ldesc.',
    },
    'scannerTossers.ftn_bso.tic.fileCase': {
        type: 'string',
        enum: ['lower', 'upper'],
        description: 'Case of generated packet and bundle file names.',
    },
    'scannerTossers.ftn_bso.tic.addressDimensions': {
        type: 'string',
        enum: ['3D', '4D', '5D'],
        description:
            'Address form written into generated TICs. Seenby is always 4D regardless.',
    },
    'scannerTossers.ftn_bso.tic.secureInOnly': {
        type: 'boolean',
        description: 'Import only from the secure inbound, never the unsecure one.',
    },
    'scannerTossers.ftn_bso.tic.uploadBy': {
        type: 'string',
        description: 'Uploader name recorded against files imported from a TIC.',
    },
    'scannerTossers.ftn_bso.tic.allowReplace': {
        type: 'boolean',
        description: 'Honour a TIC\'s Replaces field and remove the file it names.',
    },
    'scannerTossers.ftn_bso.tic.holdMaxAgeMs': {
        type: 'number',
        min: 0,
        description:
            'How long a TIC whose file has not arrived is held before being rejected.',
    },
    'scannerTossers.ftn_bso.paths.retain': {
        type: 'string',
        description: 'Copy processed packets here; debugging aid.',
    },
    'scannerTossers.ftn_bso.paths.ticTransit': {
        type: 'string',
        description:
            'Payloads for passthrough file echoes, kept only while a downlink still owes them.',
    },

    //  ── Content servers ──────────────────────────────────────────────────
    //
    //  Handler names come from modules discovered on disk, so a mod may add
    //  its own -- see core/web_handler_module.js:17-18. The template's
    //  restApi block is one of these.
    //
    'contentServers.web.handlers': { openMap: true },

    //  activityPub's inbox-triggered fetch limits (#966); "*" because the
    //  handlers block is an open map. A rate is a bucket of that many
    //  tokens, one per fetch, so it may be fractional but below 1 would
    //  admit nothing.
    'contentServers.web.handlers.*.outboundFetchLimits.perHostConcurrency': {
        type: 'number',
        integer: true,
        min: 1,
        description:
            'Fetches from one remote host, triggered by inbox requests, that may run at once.',
    },
    'contentServers.web.handlers.*.outboundFetchLimits.perHostPerMinute': {
        type: 'number',
        min: 1,
        description:
            'Fetches from one remote host, triggered by inbox requests, allowed per minute.',
    },
    'contentServers.web.handlers.*.outboundFetchLimits.globalConcurrency': {
        type: 'number',
        integer: true,
        min: 1,
        description: 'Fetches triggered by inbox requests that may run at once, board wide.',
    },
    'contentServers.web.handlers.*.outboundFetchLimits.globalPerMinute': {
        type: 'number',
        min: 1,
        description: 'Fetches triggered by inbox requests allowed per minute, board wide.',
    },
    'contentServers.web.handlers.*.allowedPrivateAddresses': {
        type: 'array',
        items: { type: 'string' },
        description:
            'IPv4/IPv6 addresses or CIDRs that outbound ActivityPub requests may reach despite being private, e.g. a server on your own network. Link-local, unspecified, multicast and IPv6 transition addresses are never allowed.',
    },

    'contentServers.web.http.port': PORT,
    'contentServers.web.https.port': PORT,
    'contentServers.web.domain': {
        type: 'string',
        description: 'Domain this board is reached at; used to build links in email and on the web.',
    },
    'contentServers.web.tryFiles': {
        type: 'array',
        items: { type: 'string' },
        description:
            'File names tried, in order, when a request names a directory under staticRoot. Unset tries index.html, then index.htm.',
    },
    'contentServers.gopher.port': PORT,
    'contentServers.gopher.publicPort': port(
        'Port advertised in Gopher selectors, for when the board is reached through a forward.'
    ),
    'contentServers.gopher.publicHostname': {
        type: 'string',
        description: 'Hostname advertised in Gopher selectors.',
    },
    'contentServers.nntp.nntp.port': PORT,
    'contentServers.nntp.nntps.port': PORT,
    'contentServers.nntp.allowPosts': { type: 'boolean' },
    'contentServers.nntp.maxArticleLength': {
        type: 'number',
        min: 0,
        integer: true,
        description:
            'Longest article, in bytes with headers, a POST may send; longer ones get 441. 0 for no limit; values below 16384 are taken as a mistake and the default (1048576) is used.',
    },
    'contentServers.nntp.idleTimeoutSeconds': {
        type: 'number',
        min: 0,
        max: 2147483,
        description:
            'Seconds after which a connection that has sent nothing and taken nothing is closed; 0 never closes it. 180 to 2147483.',
    },
    'contentServers.nntp.maxLineLength': {
        type: 'number',
        integer: true,
        min: 1024,
        description:
            'Longest line, in bytes, accepted from a client; a longer line closes the connection.',
    },
    //
    //  Documented at config_default.js:435 as confTag -> [ areaTag, ... ].
    //  Its default is {}, so it is also one of the untyped nodes below.
    //
    'contentServers.nntp.publicMessageConferences': {
        openMap: true,
        value: { type: 'array', items: { type: 'string' } },
        description:
            'Conferences and areas exposed to anonymous NNTP users, as confTag -> [ areaTag, ... ].',
    },

    'contentServers.gopher.exposedConfAreas': { openMap: true },
    'contentServers.gopher.messageConferences': {
        openMap: true,
        description: 'Deprecated; use exposedConfAreas.',
    },

    'contentServers.web.proxied': {
        type: 'boolean',
        description:
            'Behind a reverse proxy: take visitor addresses (rate limits, logs) from forwarded headers sent by peers in trustedProxies.',
    },
    'contentServers.web.overrideUrlPrefix': {
        type: 'string',
        description: 'Replaces the derived scheme://host prefix in generated URLs.',
    },
    'contentServers.web.wsTerm.root': {
        type: 'string',
        description:
            'Directory enig-term is installed in. /_enig/ws-term/ answers only while it holds an index.html. Must not be under staticRoot.',
    },
    'contentServers.web.wsTerm.endpoint': {
        type: 'string',
        description:
            'Public wss:// URL enig-term connects to. Empty builds it from domain and loginServers.webSocket.wss.',
    },
    //  enig-term's own options, passed through into config.json untouched
    'contentServers.web.wsTerm.client': {
        openMap: true,
        description: 'Options merged into the generated enig-term config.json.',
    },
    //  The handler toggle lives under handlers.restApi; its settings live here
    'contentServers.web.restApi': { type: 'object' },
    'contentServers.web.restApi.corsAllowedOrigins': {
        type: 'array',
        items: { type: 'string' },
        description: 'Origins sent CORS headers; [] sends none, ["*"] allows any.',
    },
    'contentServers.web.restApi.jwtSecret': {
        type: 'string',
        description:
            'JWT signing secret; generated and stored in the database when omitted.',
    },
    //  per endpoint booleans: info, nodes, last-callers, stats
    'contentServers.web.restApi.system': { type: 'object', openMap: true },
    //  networks -> { include, exclude } glob lists
    'contentServers.web.restApi.messages.publicAccess': {
        type: 'object',
        openMap: true,
    },
    'contentServers.web.restApi.files.publicAccess': { type: 'object', openMap: true },

    //  ── Login servers ────────────────────────────────────────────────────
    'loginServers.telnet.port': PORT,
    'loginServers.telnet.enabled': { type: 'boolean' },
    'loginServers.telnet.firstMenu': {
        type: 'string',
        description: 'Menu entered on connect; must name an entry in menu.hjson.',
    },
    //
    //  Extra telnet ports, keyed by a name the operator picks (#593). Absent
    //  from config_default.js: no listeners unless configured. The entry key
    //  set is short and fully read by core/servers/login/telnet.js, so it is
    //  closed -- a misspelled "firstMenu" would otherwise silently send
    //  callers to the main first menu.
    //
    'loginServers.telnet.listeners': {
        openMap: true,
        description:
            'Additional telnet ports, keyed by listener name. Each may name its own emulation and first menu.',
        value: {
            type: 'object',
            closedKeys: true,
            children: {
                port: PORT,
                address: {
                    type: 'string',
                    description:
                        'Interface to bind to. Unset uses loginServers.telnet.address.',
                },
                emulation: {
                    type: 'string',
                    description:
                        'Terminal emulation for callers on this port: "ansi", "petscii", "atascii", or "rip" (ANSI with RIPscrip on top). Anything else falls back to ANSI.',
                },
                firstMenu: {
                    type: 'string',
                    description:
                        'Menu entered on connect to this port. Unset uses loginServers.telnet.firstMenu.',
                },
                enabled: {
                    type: 'boolean',
                    description: 'false leaves this listener out without removing it.',
                },
            },
        },
    },
    'loginServers.ssh.port': PORT,
    'loginServers.ssh.enabled': { type: 'boolean' },
    'loginServers.ssh.privateKeyPem': {
        type: 'string',
        description: 'Host key in traditional PEM form; a modern OpenSSH key will not load.',
    },
    'loginServers.ssh.firstMenu': {
        type: 'string',
        description: 'Menu entered on connect; must name an entry in menu.hjson.',
    },
    'loginServers.ssh.firstMenuNewUser': {
        type: 'string',
        description:
            'Menu entered when connecting as one of users.newUserNames; must name an entry in menu.hjson.',
    },
    'loginServers.ssh.loginTimeoutSeconds': {
        type: 'number',
        min: 0,
        //  the longest a Node timer can run, in whole seconds
        max: 2147483,
        description:
            'Seconds a connection may take from connecting to reaching the shell (key exchange and login) before it is disconnected. 0 disables; at most 2147483 (about 24.8 days).',
    },
    'loginServers.webSocket.ws.port': PORT,
    'loginServers.webSocket.wss.port': PORT,
    'loginServers.webSocket.proxied': {
        type: 'boolean',
        description:
            'Behind a reverse proxy: read forwarded headers (client address, X-Forwarded-Proto) from peers in trustedProxies.',
    },

    //  ── Reverse proxies ──────────────────────────────────────────────────
    'trustedProxies': {
        type: 'array',
        items: { type: 'string' },
        description:
            'Reverse proxies whose X-Forwarded-For / X-Real-IP headers are believed, as IP addresses or CIDRs. Replaces the default (loopback and private ranges) when set.',
    },
    'loginServers.ssh.privateKeyPass': { type: 'string' },

    //
    //  ── Bind addresses ───────────────────────────────────────────────────
    //
    //  Undefaulted because unset means "every interface", which is what most
    //  boards want. Only the servers below actually read it: NNTP listens via
    //  a URI and MRC does not bind at all, so an "address" under either of
    //  those really is inert and should keep being reported.
    //
    'loginServers.telnet.address': BIND_ADDRESS,
    'loginServers.ssh.address': BIND_ADDRESS,
    'loginServers.webSocket.ws.address': BIND_ADDRESS,
    'loginServers.webSocket.wss.address': BIND_ADDRESS,
    'contentServers.web.http.address': BIND_ADDRESS,
    'contentServers.web.https.address': BIND_ADDRESS,
    'contentServers.gopher.address': BIND_ADDRESS,

    //  ── Email ────────────────────────────────────────────────────────────
    //  Read but never defaulted; see core/email.js:17-23 and
    //  core/scanner_tossers/email.js:258-309.
    'email.transport': {
        type: 'object',
        description: 'nodemailer transport options.',
    },
    'email.defaultFrom': { type: 'string' },
    'email.inbound.imap.port': PORT,
    'email.inbound.imap.secure': {
        type: 'boolean',
        description: 'Connect with TLS from the start, as port 993 expects.',
    },
    'email.inbound.imap.pollIntervalMs': {
        type: 'number',
        min: 0,
        description: 'How often to poll for new mail. 0 uses IMAP IDLE instead of polling.',
    },
    'email.inbound.imap.maxMessagesPerRun': {
        type: 'number',
        min: 1,
        description: 'Messages processed per pass, so a large backlog cannot stall a run.',
    },
    'email.inbound.imap.host': { type: 'string' },
    'email.inbound.imap.user': { type: 'string' },
    'email.inbound.imap.password': { type: 'string' },
    'email.inbound.imap.processedFolder': { type: 'string' },
    'email.inbound.imap.failedFolder': { type: 'string' },

    //  ── Chat servers ─────────────────────────────────────────────────────
    //  Present in the config template but not in the defaults.
    'chatServers.mrc.serverPort': PORT,
    'chatServers.mrc.serverSslPort': PORT,
    'chatServers.mrc.multiplexerPort': port(
        'Local port the MRC multiplexer listens on for this board.'
    ),
    'chatServers.mrc.verifyCertificate': {
        type: 'boolean',
        description:
            'With useSsl, require a valid certificate for serverHostname. Turn off only for a private server you trust.',
    },
    'chatServers.mrc.statsIntervalSeconds': {
        type: 'number',
        integer: true,
        min: 0,
        description:
            'How often the multiplexer asks the MRC server for its network statistics, shown by the MRC MCI codes (MO, MN, MR, MU, MV, MI). 0 never asks; anything under 10 is taken as 10.',
    },
    'chatServers.mrc.infoDesc': { type: 'string' },
    'chatServers.mrc.infoSsh': { type: 'string' },
    'chatServers.mrc.infoSysop': { type: 'string' },
    'chatServers.mrc.infoTelnet': { type: 'string' },
    'chatServers.mrc.infoWeb': { type: 'string' },

    //  ── Sysop chat ───────────────────────────────────────────────────────
    'sysopChat.pageAlert': {
        type: 'string',
        enum: ['bel', 'none', 'command'],
        description:
            "What a page does on the sysop's side: BEL to sysop terminals, nothing, or run pageAlertCommand.",
    },
    'sysopChat.pageAlertCommand': {
        type: 'string',
        description:
            'Program and arguments run, without a shell, when pageAlert is command. Shell syntax is refused; a script reading the ENIG_PAGE_* environment variables is recommended.',
    },

    //  ── Miscellaneous open maps ──────────────────────────────────────────
    fileTypes: { openMap: true }, //  keyed by MIME type
    'archives.archivers': { openMap: true },
    'archives.archivers.*.list.outputFormat': {
        type: 'string',
        enum: ['json'],
        description:
            "'json' when list prints `unarc list --json` style output; entryMatch is then unused.",
    },
    fileTransferProtocols: { openMap: true },
    //
    //  The entry key set is short and documented (event-scheduler.md), so it
    //  is closed. That matters more now that 'schedule' is optional: a
    //  misspelled 'schedule' no longer makes the entry invalid, it quietly
    //  makes it a manual-only task that never runs on its own.
    //
    'eventScheduler.events': {
        openMap: true,
        value: {
            type: 'object',
            closedKeys: true,
            children: {
                schedule: {
                    type: 'string',
                    description:
                        'Later style schedule and/or @watch:/path. Omit for a manual-only task.',
                },
                action: {
                    type: 'string',
                    description: '@method:path/to/module.js:method or @execute:/path/to/binary',
                },
                args: { type: 'array' },
                desc: {
                    type: 'string',
                    description: 'Display name, e.g. in the WFC task list.',
                },
                confirm: {
                    type: 'boolean',
                    description: 'Ask before running this task by hand.',
                },
                manual: {
                    type: 'boolean',
                    description:
                        'false hides the task from the task list and refuses running it by hand; it still runs on its schedule.',
                },
                enabled: {
                    type: 'boolean',
                    description: 'false ignores the entry entirely, e.g. to switch off a default event.',
                },
                timeout: {
                    type: 'number',
                    min: 0,
                    description:
                        'Milliseconds before a run is overdue: an @execute is killed, a @method keeps its event blocked until it finishes. 0 or unset: no limit.',
                },
            },
        },
    },
    infoExtractUtils: { openMap: true },

    //  ── Untyped nodes (default is null / {} and tells us nothing) ────────
    //
    //  null is the documented "unset" sentinel for both of these, so it stays
    //  legal alongside the declared type -- see core/client_term.js:92 and
    //  core/scanner_tossers/email.js:172-173.
    //
    'term.forceOutputEncoding': {
        type: 'string',
        nullable: true,
        description: 'Force an output encoding rather than autodetecting; null to autodetect.',
    },
    'email.outbound.fromDomain': {
        type: 'string',
        nullable: true,
        description: 'Domain used for generated From addresses; null falls back to defaultFrom.',
    },

    //  ── Validation's own knob ────────────────────────────────────────────
    //  Two valued on purpose: nothing ever refuses to boot, so no 'strict'.
    'general.configValidation': {
        type: 'string',
        enum: ['warn', 'off'],
        description:
            'Report configuration problems at startup and on reload, or stay silent.',
    },

    //  ── Root ─────────────────────────────────────────────────────────────
    includes: {
        type: 'array',
        items: { type: 'string' },
        description: 'Additional hjson files merged into this configuration.',
    },
};
