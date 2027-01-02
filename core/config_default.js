const paths = require('path');

module.exports = () => {
    return {
        general: {
            boardName: 'Another Fine ENiGMA½ BBS',
            prettyBoardName: '|08A|07nother |07F|08ine |07E|08NiGMA|07½ B|08BS',
            telnetHostname: '',
            sshHostname: '',
            website: 'https://enigma-bbs.github.io',
            description: 'An ENiGMA½ BBS',

            //  :TODO: closedSystem prob belongs under users{}?
            closedSystem: false, //  is the system closed to new users?

            menuFile: 'menu.hjson', //  'oputil.js config new' will set this appropriately in config.hjson; may be full path
            achievementFile: 'achievements.hjson',
            maxConnections: 0, //  0 or less means 'unlimited'

            //  BCP 47 language tag for the board, e.g. 'en-US', 'de', 'ru'.
            //  Reported to doors that ask what language the caller reads;
            //  ENiGMA½ itself is not translated.
            language: 'en-US',

            //
            //  Report configuration problems -- unrecognised keys, values of
            //  the wrong type -- at startup and on hot reload. Set to 'off'
            //  to stay silent; './oputil.js config validate' still works
            //  either way. Nothing here ever refuses to boot, so there is
            //  deliberately no 'strict'.
            //
            configValidation: 'warn', //  'warn' | 'off'
        },

        term: {
            // checkUtf8Encoding requires the use of cursor position reports, which are not supported on all terminals.
            // Using this with a terminal that does not support cursor position reports results in a 2 second delay
            // during the connect process, but provides better autoconfiguration of utf-8
            checkUtf8Encoding: true,

            // Checking the ANSI home position also requires the use of cursor position reports, which are not
            // supported on all terminals. Using this with a terminal that does not support cursor position reports
            // results in a 3 second delay during the connect process, but works around positioning problems with
            // non-standard terminals.
            checkAnsiHomePosition: true,

            // List of terms that should be assumed to use cp437 encoding
            cp437TermList: [
                'ansi',
                'pcansi',
                'pc-ansi',
                'ansi-bbs',
                'qansi',
                'scoansi',
                'syncterm',
                'ansi-256color',
                'ansi-256color-rgb',
            ],
            // List of terms that should be assumed to use utf8 encoding
            utf8TermList: [
                'xterm',
                'linux',
                'screen',
                'dumb',
                'rxvt',
                'konsole',
                'gnome',
                'x11 terminal emulator',
            ],

            // Force all connections to a specific output encoding regardless of terminal
            // type detection.  Useful for UTF-8-only BBS environments where all users
            // connect with modern terminals (e.g. a Japanese/CJK BBS).
            // Valid values: 'utf8' | 'cp437' | null (default: null — auto-detect)
            forceOutputEncoding: null,

            // Opt-in: attempt to detect UTF-8 capability for terminals that
            // self-identify as CP437 types (e.g. ansi, syncterm, pcansi).
            // Uses the same CPR-based cursor-advance technique as checkUtf8Encoding
            // but upgrades rather than downgrades.  A 2s timeout per stage applies.
            // Requires the terminal to respond to ANSI cursor position reports.
            // Default: false (opt-in — enable only if your user base warrants it)
            probeUtf8Encoding: false,
        },

        users: {
            usernameMin: 2,
            usernameMax: 16, //  Note that FidoNet wants 36 max
            usernamePattern: '^(?!-)[A-Za-z0-9~!@#$%^&*()\\-\\_+ .]+$',

            passwordMin: 6,
            passwordMax: 128,

            //
            //  The bad password list is a text file containing a password per line.
            //  Entries in this list are not allowed to be used on the system as they
            //  are known to be too common.
            //
            //  A great resource can be found at https://github.com/danielmiessler/SecLists
            //
            //  Current list source: https://raw.githubusercontent.com/danielmiessler/SecLists/master/Passwords/Common-Credentials/probable-v2_top-12000.txt
            //
            badPassFile: paths.join(__dirname, '../misc/bad_passwords.txt'),

            realNameMax: 32,
            locationMax: 32,
            affilsMax: 32,
            emailMax: 255,
            webMax: 255,

            requireActivation: false, //  require SysOp activation? false = auto-activate

            groups: ['users', 'sysops'], //  built in groups
            defaultGroups: ['users'], //  default groups new users belong to

            newUserNames: ['new', 'apply'], //  Names reserved for applying

            badUserNames: [
                'sysop',
                'admin',
                'administrator',
                'root',
                'all',
                'areamgr',
                'filemgr',
                'filefix',
                'areafix',
                'allfix',
                'server',
                'client',
                'notme',
                'public',
            ],

            preAuthIdleLogoutSeconds: 60 * 3, //  3m
            idleLogoutSeconds: 60 * 6, //  6m

            //
            //  Daily time budget, in minutes. Ordered; the first entry whose
            //  |acs| matches wins, and an entry with no |acs| at all is the
            //  catch-all default. No match => unlimited, as does a
            //  |minutesPerDay| of 0.
            //
            //  Empty as shipped, so every user is unlimited until a sysop
            //  opts in. Root and members of the "sysops" group are always
            //  exempt and cannot be metered.
            //
            //  timeLimits: [
            //      { acs: "GM[vip]", minutesPerDay: 240 }
            //      { acs: "GM[users]", minutesPerDay: 90 }
            //      { minutesPerDay: 30 }
            //  ]
            //
            timeLimits: [],

            //  Rendered by the TR and TA MCI codes when no limit applies
            unlimitedTimeText: 'Unlimited',

            failedLogin: {
                disconnect: 3, //  0=disabled
                lockAccount: 9, //  0=disabled; Mark user status as "locked" if >= N
                autoUnlockMinutes: 60 * 6, //  0=disabled; Auto unlock after N minutes.

                //  Failed logins one address may make (telnet, SSH, the web
                //  terminal, NNTP, REST) per perAddressWindowMinutes before
                //  its further password checks wait, up to 5 seconds each.
                //  Never refused because of the address. Loopback and
                //  trustedProxies addresses are never slowed. 0=disabled.
                perAddress: 10,
                perAddressWindowMinutes: 10,
            },
            unlockAtEmailPwReset: true, //  if true, password reset via email will unlock locked accounts

            twoFactorAuth: {
                method: 'googleAuth',

                otp: {
                    registerEmailText: paths.join(
                        __dirname,
                        '../misc/otp_register_email.template.txt'
                    ),
                    registerEmailHtml: paths.join(
                        __dirname,
                        '../misc/otp_register_email.template.html'
                    ),
                    registerPageTemplate: paths.join(
                        __dirname,
                        '../www/otp_register.template.html'
                    ),
                },
            },

            // path to avatar generation parts
            avatars: {
                storagePath: paths.join(__dirname, '../userdata/avatars/'),
                spritesPath: paths.join(__dirname, '../misc/avatar-sprites/'),
            },

            // See also ./core/activitypub/settings.js
            activityPub: {
                enabled: false, // ActivityPub enabled for this user?
                manuallyApproveFollowers: false,
                hideSocialGraph: false,
                showRealName: true,
            },
        },

        theme: {
            default: 'luciano_blocktronics',
            preLogin: 'luciano_blocktronics',

            passwordChar: '*',
            dateFormat: {
                short: 'MM/DD/YYYY',
                long: 'ddd, MMMM Do, YYYY',
            },
            timeFormat: {
                short: 'h:mm a',
            },
            dateTimeFormat: {
                short: 'MM/DD/YYYY h:mm a',
                long: 'ddd, MMMM Do, YYYY, h:mm a',
            },

            //
            //  Shown as a user's daily time budget runs down; see
            //  users.timeLimits. "{minutes}" is the number remaining and
            //  "{plural}" is "s" unless that number is 1. A theme may
            //  override this via customization.defaults.timeWarningText.
            //  Set it to "" to turn the warnings off; the kick at zero still
            //  happens.
            //
            timeWarningText:
                '|12Time warning: |15{minutes} minute{plural}|12 remaining today.|00',
        },

        menus: {
            cls: true, //  Clear screen before each menu by default?

            //  Animation views (%AV) and animated focused menu items
            //  (focusItemFrames). |enabled| false turns them off
            //  everywhere; a menu's own config.animations: false turns off
            //  just that menu. Off: each shows its first frame, never ticks.
            animations: {
                enabled: true,
                //  no animation frame is drawn sooner than this after the last
                minFrameIntervalMs: 50,
            },
        },

        doors: {
            //  Stop reading a door's output while its caller is this far
            //  behind, so a fast door (a sixel game, say) runs at the caller's
            //  pace instead of queueing everything in memory.
            outputBackpressure: {
                enabled: true,
                highWaterBytes: 256 * 1024,
                lowWaterBytes: 64 * 1024,
            },

            //  Amiga doors (core/amiga_door/): booted-machine snapshots kept
            //  in memory, about 1.5 MB each, one per door image and machine
            //  configuration. A door without one boots (well under a second)
            //  instead of restoring (tens of milliseconds). 0 disables.
            amiga: {
                snapshotCacheEntries: 4,
            },
        },

        paths: {
            config: paths.join(__dirname, './../config/'),
            security: paths.join(__dirname, './../config/security'), //  certs, keys, etc.
            mods: paths.join(__dirname, './../mods/'),
            loginServers: paths.join(__dirname, './servers/login/'),
            contentServers: paths.join(__dirname, './servers/content/'),
            webHandlers: paths.join(__dirname, './servers/content/web_handlers'),
            chatServers: paths.join(__dirname, './servers/chat/'),

            scannerTossers: paths.join(__dirname, './scanner_tossers/'),
            mailers: paths.join(__dirname, './mailers/'),

            art: paths.join(__dirname, './../art/general/'),
            themes: paths.join(__dirname, './../art/themes/'),
            logs: paths.join(__dirname, './../logs/'),
            db: paths.join(__dirname, './../db/'),
            modsDb: paths.join(__dirname, './../db/mods/'),
            dropFiles: paths.join(__dirname, './../drop/'), //  + "/node<x>/
            misc: paths.join(__dirname, './../misc/'),
            emailInbound: paths.join(__dirname, './../mail/email/'),
        },

        //
        //  Reverse proxies (nginx, Caddy, Traefik, ...) whose X-Forwarded-For
        //  and X-Real-IP headers are believed, as IP addresses or CIDRs. Used
        //  by the web server and the WebSocket login server to find a client's
        //  real address. Requests from anywhere else use the connecting
        //  address and their forwarded headers are ignored.
        //
        //  The default covers a proxy on the same host, in another container
        //  or on the LAN. Setting this replaces the list: keep the entries
        //  you still need.
        //
        trustedProxies: [
            '127.0.0.0/8',
            '::1/128',
            '10.0.0.0/8',
            '172.16.0.0/12',
            '192.168.0.0/16',
            'fc00::/7',
        ],

        loginServers: {
            telnet: {
                port: 8888,
                enabled: true,
                firstMenu: 'telnetConnected',
            },
            ssh: {
                port: 8889,
                enabled: false, //  default to false as PK/pass in config.hjson are required
                //
                //  To enable SSH, perform the following steps:
                //
                //  1 - Generate a Private Key (PK):
                //  Currently ENiGMA 1/2 requires a PKCS#1 PEM formatted PK.
                //  For information on generating a key, see:
                //  https://enigma-bbs.github.io/servers/loginservers/ssh/#generate-a-ssh-private-key
                //
                //  2 - Set 'privateKeyPass' to the password you used in step #1
                //
                //  3 - Finally, set 'enabled' to 'true'
                //
                //  Additional reading:
                //  - https://enigma-bbs.github.io/servers/loginservers/ssh/
                //
                privateKeyPem: paths.join(
                    __dirname,
                    './../config/security/ssh_private_key.pem'
                ),
                firstMenu: 'sshConnected',
                firstMenuNewUser: 'sshConnectedNewUser',

                //
                //  How long a connection may take to get from connecting to the
                //  shell (key exchange, then authentication, password typing included),
                //  in seconds, after which it is disconnected. Until it gets there it
                //  holds a node, and the idle timeout does not apply yet. The same
                //  default as OpenSSH's LoginGraceTime. 0 disables the limit.
                //
                loginTimeoutSeconds: 120,

                //
                //  SSH clients whose reported terminal size cannot be believed, matched
                //  against the full client identification string, case-insensitively.
                //
                //  Stock cryptlib hardcodes the pty-req as "xterm" 80x48 with no way for
                //  the application to override it (upstream 3.4.9.3, session/ssh2_msgcli.c),
                //  so NetRunner reports 80x48 whatever its real window is. Skipping it lets
                //  the ANSI CPR query (which these clients answer correctly) find the
                //  actual size, and failing that the usual 80x25 assumption applies.
                //
                //  Match exactly, never as a substring: Synchronet's cryptlib fork patches
                //  the terminal attributes in and was measured reporting the actual size, but
                //  it identifies as "SSH-2.0-cryptlib(SBBS)" (SyncTERM 1.9rc4) or
                //  "SSH-2.0-SyncTERM_<version>" (newer). A substring match on "cryptlib"
                //  would sweep every SyncTERM user in with NetRunner.
                //
                untrustedTermSizeClients: ['SSH-2.0-cryptlib'],

                //
                //  SSH details that can affect security. Stronger ciphers are better for example,
                //  but terminals such as SyncTERM require KEX diffie-hellman-group14-sha1,
                //  cipher 3des-cbc, etc.
                //
                //  See https://github.com/mscdex/ssh2-streams for the full list of supported
                //  algorithms.
                //
                algorithms: {
                    kex: [
                        'curve25519-sha256',
                        'curve25519-sha256@libssh.org',
                        'ecdh-sha2-nistp256',
                        'ecdh-sha2-nistp384',
                        'ecdh-sha2-nistp521',
                        'diffie-hellman-group14-sha1',
                        'diffie-hellman-group1-sha1',
                        'curve25519-sha256',
                        'curve25519-sha256@libssh.org',
                        'ecdh-sha2-nistp256',
                        'ecdh-sha2-nistp384',
                        'ecdh-sha2-nistp521',
                    ],
                    cipher: [
                        'aes128-ctr',
                        'aes192-ctr',
                        'aes256-ctr',
                        'aes128-gcm',
                        'aes128-gcm@openssh.com',
                        'aes256-gcm',
                        'aes256-gcm@openssh.com',
                        'aes256-cbc',
                        'aes192-cbc',
                        'aes128-cbc',
                        '3des-cbc',
                    ],
                    hmac: [
                        'hmac-sha2-256',
                        'hmac-sha2-512',
                        'hmac-sha1',
                        'hmac-md5',
                        'hmac-sha2-256-96',
                        'hmac-sha2-512-96',
                        'hmac-ripemd160',
                        'hmac-sha1-96',
                        'hmac-md5-96',
                    ],
                    //  note that we disable compression by default due to issues with many clients. YMMV.
                    compress: ['none'],
                },
            },
            webSocket: {
                ws: {
                    //  non-secure ws://
                    enabled: false,
                    port: 8810,
                },
                wss: {
                    //  secure ws://
                    //  must provide valid certPem and keyPem
                    enabled: false,
                    port: 8811,
                    certPem: paths.join(__dirname, './../config/https_cert.pem'),
                    keyPem: paths.join(__dirname, './../config/https_cert_key.pem'),
                },
            },
        },

        contentServers: {
            web: {
                domain: 'another-fine-enigma-bbs.org',

                staticRoot: paths.join(__dirname, './../www'),

                //  Behind a reverse proxy: take a visitor's address from the
                //  X-Forwarded-For / X-Real-IP headers sent by proxies in
                //  trustedProxies, so rate limits are per visitor. The proxy
                //  must set X-Forwarded-For itself.
                proxied: false,

                // Logging block works the same way the system logger does
                logging: {
                    rotatingFile: {
                        level: 'info',
                        type: 'rotating-file',
                        fileName: 'enigma-bbs.web.log',
                        period: '1d',
                        count: 3,
                    },
                },

                handlers: {
                    systemGeneral: {
                        enabled: false,
                    },
                    nodeInfo2: {
                        enabled: false,
                    },
                    webFinger: {
                        enabled: false,
                        profileTemplate: '',
                    },
                    activityPub: {
                        enabled: false,
                        selfTemplate: '',
                        allowInsecureHttp: false, // set true only for local dev/test (no TLS)
                        maxInboxBodyBytes: 1048576, // 1 MiB; ActivityPub activities are JSON
                        maxResponseBodyBytes: 524288, // 512 KiB; remote actor/note fetch responses
                        //  inbox-triggered fetches: fail fast past these (#966)
                        outboundFetchLimits: {
                            perHostConcurrency: 4,
                            perHostPerMinute: 60,
                            globalConcurrency: 32,
                            globalPerMinute: 600,
                        },
                        //  IPv4/IPv6 CIDRs outbound requests may reach despite
                        //  being private, e.g. a fediverse server on your own
                        //  network (#966). Link-local, unspecified, multicast
                        //  and IPv6 transition addresses stay refused regardless.
                        allowedPrivateAddresses: [],
                    },
                },

                resetPassword: {
                    //
                    //  The following templates have these variables available to them:
                    //
                    //  * %BOARDNAME%       : Name of BBS
                    //  * %USERNAME%        : Username of whom to reset password
                    //  * %TOKEN%           : Reset token
                    //  * %RESET_URL%       : In case of email, the link to follow for reset. In case of landing page,
                    //                        URL to POST submit reset form.

                    //  templates for pw reset *email*
                    resetPassEmailText: paths.join(
                        __dirname,
                        '../misc/reset_password_email.template.txt'
                    ), //  plain text version
                    resetPassEmailHtml: paths.join(
                        __dirname,
                        '../misc/reset_password_email.template.html'
                    ), //  HTML version

                    //  tempalte for pw reset *landing page*
                    //
                    resetPageTemplate: paths.join(
                        __dirname,
                        './../www/reset_password.template.html'
                    ),

                    //  how long (in minutes) a password reset token remains valid
                    tokenTtlMinutes: 60,
                },

                //
                //  enig-term, the browser terminal, at /_enig/ws-term/. Off until
                //  the operator copies enig-term's dist/ into |root|: the route
                //  answers only while |root| holds an index.html. See the
                //  enig-term page in the docs.
                //
                wsTerm: {
                    //  where enig-term's files are installed; must not be under
                    //  staticRoot, or they are served twice
                    root: paths.join(__dirname, './../ws-term'),

                    //  public wss:// URL the page connects to, e.g.
                    //  'wss://bbs.example.com:44512'. Needed when a TLS proxy
                    //  publishes a different port than ENiGMA½ listens on. When
                    //  empty, it is built from |domain| and
                    //  loginServers.webSocket.wss
                    endpoint: '',

                    //  merged into the generated config.json as-is; see the
                    //  enig-term docs for its options
                    client: {},
                },

                //  per-IP rate limits for sensitive web endpoints
                rateLimits: {
                    pwResetGet: { windowMs: 10 * 60 * 1000, maxRequests: 10 },
                    pwResetPost: { windowMs: 10 * 60 * 1000, maxRequests: 5 },
                    otpRegGet: { windowMs: 10 * 60 * 1000, maxRequests: 10 },
                    otpRegPost: { windowMs: 10 * 60 * 1000, maxRequests: 5 },
                },

                http: {
                    enabled: false,
                    port: 8080,
                },
                https: {
                    enabled: false,
                    port: 8443,
                    certPem: paths.join(__dirname, './../config/https_cert.pem'),
                    keyPem: paths.join(__dirname, './../config/https_cert_key.pem'),
                },
            },

            gopher: {
                enabled: false,
                port: 8070,
                publicHostname: 'another-fine-enigma-bbs.org',
                publicPort: 8070, //  adjust if behind NAT/etc.
                staticRoot: paths.join(__dirname, './../gopher'),

                //
                //  Set messageConferences{} to maps of confTag -> [ areaTag1, areaTag2, ... ]
                //  to export message confs/areas
                //
            },

            nntp: {
                //  internal caching of groups, message lists, etc.
                cache: {
                    maxItems: 200,
                    maxAge: 1000 * 30, //  30s
                },

                //
                //  Set publicMessageConferences{} to a map of confTag -> [ areaTag1, areaTag2, ... ]
                //  in order to export *public* conf/areas that are available to anonymous
                //  NNTP users. Other conf/areas: Standard ACS rules apply.
                //
                publicMessageConferences: {},

                //
                //  With allowPosts, the longest article, in bytes and headers
                //  included, a POST may send. A longer one is read to its end
                //  but not posted: the client gets a 441 answer.
                //
                //  Set to 0 for no limit. A value below 16384 (16 KiB) is taken
                //  as a mistake (64 meant as KB, say): a warning is logged and
                //  the default is used.
                //
                maxArticleLength: 1024 * 1024, //  1 MiB

                //
                //  The longest line, in bytes, accepted from a client; a longer
                //  line closes the connection. A value below 1024 is raised
                //  to 1024.
                //
                maxLineLength: 16384,

                //
                //  Seconds after which a connection that has sent nothing and
                //  taken nothing is closed, as is one that has taken nothing of
                //  a waiting reply for that long. 0 never closes it. 180 (3
                //  minutes) to 2147483; a value outside that is raised or
                //  lowered to it.
                //
                idleTimeoutSeconds: 600,

                nntp: {
                    enabled: false,
                    port: 8119,
                },

                nntps: {
                    enabled: false,
                    port: 8563,
                    certPem: paths.join(__dirname, './../config/nntps_cert.pem'),
                    keyPem: paths.join(__dirname, './../config/nntps_key.pem'),
                },
            },
        },

        chatServers: {
            mrc: {
                enabled: false,
                serverHostname: 'mrc.bottomlessabyss.net',
                serverPort: 5000,
                serverSslPort: 5001,
                useSsl: false,
                //  with useSsl, the server's certificate must be valid for serverHostname
                verifyCertificate: true,
                retryDelay: 10000,
                multiplexerPort: 5000,
                //  how often to ask the MRC server for its network statistics
                //  (the MRC MCI codes); 0 = never
                statsIntervalSeconds: 60,
            },
        },

        sysopChat: {
            //  Minimum minutes a user must wait between pages to the sysop
            pageCooldownMinutes: 5,

            //  Controls what happens on the sysop's machine when a page arrives.
            //  'bel'     — send BEL (\x07) to all online sysop terminals (default)
            //  'none'    — silent; no alert at all
            //  'command' — run pageAlertCommand (see below) instead of BEL
            pageAlert: 'bel',

            //  Command run when pageAlert is 'command'. It is NOT run through a
            //  shell: the line is split into a program and its arguments
            //  (blanks separate them; '...' and "..." quote), and shell syntax
            //  -- pipes, redirects, $VAR, `...` -- is refused with a logged
            //  error. Tokens {userName}, {nodeId} and {message} may be used in
            //  arguments (never as the program). The page's details are also
            //  in the environment as ENIG_PAGE_USERNAME, ENIG_PAGE_MESSAGE,
            //  ENIG_PAGE_NODE and ENIG_PAGE_SESSION; a script reading those is
            //  the recommended form.
            //  Example: '/path/to/page-alert.sh'
            //  Example: 'notify-send -- "Page from {userName}" "{message}"'
            pageAlertCommand: '',
        },

        // General ActivityPub integration configuration
        activityPub: {
            // by default, don't include auto-signatures in AP outgoing
            autoSignatures: false,

            // Mimics Mastodon max 500 characters for *outgoing* Notes
            // (messages destined for ActivityPub); This is a soft limit;
            // Implementations including Mastodon should still display
            // longer messages, but this keeps us as a "good citizen"
            maxMessageLength: 500,

            // Maintenance limits for the sharedInbox collection.
            // Both limits are applied on each scheduled run (every 24 hours).
            sharedInbox: {
                maxAgeDays: 90, // remove entries older than this
                maxCount: 10000, // keep only the N most-recent entries
            },
        },

        infoExtractUtils: {
            Exiftool2Desc: {
                cmd: `${__dirname}/../util/exiftool2desc.js`, //  ensure chmod +x
            },
            Exiftool: {
                cmd: 'exiftool',
                args: [
                    '-charset',
                    'utf8',
                    '{filePath}',
                    //  exclude the following:
                    '--directory',
                    '--filepermissions',
                    '--exiftoolversion',
                    '--filename',
                    '--filesize',
                    '--filemodifydate',
                    '--fileaccessdate',
                    '--fileinodechangedate',
                    '--createdate',
                    '--modifydate',
                    '--metadatadate',
                    '--xmptoolkit',
                ],
            },
            XDMS2Desc: {
                //  https://manpages.ubuntu.com/manpages/noble/man1/xdms.1.html
                cmd: 'xdms',
                args: ['d', '{filePath}'],
            },
            XDMS2LongDesc: {
                //  https://manpages.ubuntu.com/manpages/noble/man1/xdms.1.html
                cmd: 'xdms',
                args: ['f', '{filePath}'],
            },
        },

        fileTypes: {
            //
            //  File types explicitly known to the system. Here we can configure
            //  information extraction, archive treatment, etc.
            //
            //  MIME types can be found in mime-db: https://github.com/jshttp/mime-db
            //
            //  Resources for signature/magic bytes:
            //  * http://www.garykessler.net/library/file_sigs.html
            //
            //
            //  :TODO: text/x-ansi -> SAUCE extraction for .ans uploads
            //  :TODO: textual : bool -- if text, we can view.
            //  :TODO: asText : { cmd, args[] } -> viewable text

            //
            //  Audio
            //
            'audio/mpeg': {
                desc: 'MP3 Audio',
                shortDescUtil: 'Exiftool2Desc',
                longDescUtil: 'Exiftool',
            },
            'application/pdf': {
                desc: 'Adobe PDF',
                shortDescUtil: 'Exiftool2Desc',
                longDescUtil: 'Exiftool',
            },
            //
            //  Video
            //
            'video/mp4': {
                desc: 'MPEG Video',
                shortDescUtil: 'Exiftool2Desc',
                longDescUtil: 'Exiftool',
            },
            'video/x-matroska': {
                desc: 'Matroska Video',
                shortDescUtil: 'Exiftool2Desc',
                longDescUtil: 'Exiftool',
            },
            'video/x-msvideo': {
                desc: 'Audio Video Interleave',
                shortDescUtil: 'Exiftool2Desc',
                longDescUtil: 'Exiftool',
            },
            //
            //  Images
            //
            'image/jpeg': {
                desc: 'JPEG Image',
                shortDescUtil: 'Exiftool2Desc',
                longDescUtil: 'Exiftool',
            },
            'image/png': {
                desc: 'Portable Network Graphic Image',
                shortDescUtil: 'Exiftool2Desc',
                longDescUtil: 'Exiftool',
            },
            'image/gif': {
                desc: 'Graphics Interchange Format Image',
                shortDescUtil: 'Exiftool2Desc',
                longDescUtil: 'Exiftool',
            },
            'image/webp': {
                desc: 'WebP Image',
                shortDescUtil: 'Exiftool2Desc',
                longDescUtil: 'Exiftool',
            },
            //
            //  Archives
            //
            'application/zip': {
                desc: 'ZIP Archive',
                sig: '504b0304',
                offset: 0,
                archiveHandler: 'InfoZip',
            },
            /*
            'application/x-cbr' : {
                desc            : 'Comic Book Archive',
                sig             : '504b0304',
            },
            */
            'application/x-arj': {
                desc: 'ARJ Archive',
                sig: '60ea',
                offset: 0,
                archiveHandler: 'Arj',
            },
            'application/x-rar-compressed': {
                desc: 'RAR Archive',
                sig: '526172211a07',
                offset: 0,
                archiveHandler: 'Rar',
            },
            'application/gzip': {
                desc: 'Gzip Archive',
                sig: '1f8b',
                offset: 0,
                archiveHandler: 'TarGz',
            },
            //  :TODO: application/x-bzip
            'application/x-bzip2': {
                desc: 'BZip2 Archive',
                sig: '425a68',
                offset: 0,
                archiveHandler: '7Zip',
            },
            'application/x-lzh-compressed': {
                desc: 'LHArc Archive',
                sig: ['2d6c68', '2d6c7a'], //  -lh?- or LArc's -lz?-
                offset: 2,
                archiveHandler: 'Lha',
            },
            'application/x-lzx': {
                desc: 'LZX Archive',
                sig: '4c5a5800',
                offset: 0,
                archiveHandler: 'Lzx', //  unarc reads these too; see the Archivers docs
            },
            'application/x-7z-compressed': {
                desc: '7-Zip Archive',
                sig: '377abcaf271c',
                offset: 0,
                archiveHandler: '7Zip',
            },
            'application/x-tar': {
                desc: 'Tape Archive',
                sig: '7573746172', //  ustar
                offset: 257,
                archiveHandler: 'TarGz',
            },

            //
            //  Handled by unarc -- see archives.archivers.Unarc
            //
            'application/x-arc': {
                desc: 'ARC Archive',
                //  0x1a then a method: ARC 1-9, PAK 10-11
                sig: [
                    '1a01',
                    '1a02',
                    '1a03',
                    '1a04',
                    '1a05',
                    '1a06',
                    '1a07',
                    '1a08',
                    '1a09',
                    '1a0a',
                    '1a0b',
                ],
                offset: 0,
                archiveHandler: 'Unarc',
            },
            'application/x-zoo': {
                desc: 'Zoo Archive',
                sig: '5a4f4f20', //  "ZOO "
                offset: 0,
                archiveHandler: 'Unarc',
            },
            'application/x-ace-compressed': {
                desc: 'ACE Archive',
                sig: '2a2a4143452a2a', //  **ACE**
                offset: 7,
                archiveHandler: 'Unarc',
            },
            'application/x-sqz': {
                desc: 'Squeeze It Archive',
                sig: '484c53515a', //  HLSQZ
                offset: 0,
                archiveHandler: 'Unarc',
            },
            'application/x-uc2': {
                desc: 'UltraCompressor II Archive',
                sig: ['5543321a', '554532'], //  UC2^Z, or UE2 when encrypted
                offset: 0,
                archiveHandler: 'Unarc',
            },
            'application/x-compress': {
                desc: 'Unix Compressed File',
                sig: '1f9d',
                offset: 0,
                archiveHandler: 'Unarc',
            },
            'application/x-xz': {
                desc: 'XZ Compressed File',
                sig: 'fd377a585a00',
                offset: 0,
                archiveHandler: 'Unarc',
            },
            'application/zstd': {
                desc: 'Zstandard Compressed File',
                sig: '28b52ffd',
                offset: 0,
                archiveHandler: 'Unarc',
            },
            'application/vnd.ms-cab-compressed': {
                desc: 'Microsoft Cabinet',
                sig: '4d534346', //  MSCF
                offset: 0,
                archiveHandler: 'Unarc',
            },
            'application/x-t64': {
                desc: 'C64 Tape Image',
                sig: ['433634532074617065', '4336342074617065'], //  "C64S tape", "C64 tape"
                offset: 0,
                archiveHandler: 'Unarc',
            },
            //
            //  No fixed signature: taken from the extension when no signature
            //  matches, and unarc decides when listing whether the file really is one
            //
            'application/x-lnx': {
                desc: 'C64 Lynx Archive',
                ext: '.lnx',
                archiveHandler: 'Unarc',
            },
            'application/x-d64': {
                desc: 'C64 1541 Disk Image',
                ext: '.d64',
                archiveHandler: 'Unarc',
            },

            //
            //  Generics that need further mapping
            //
            'application/octet-stream': [
                {
                    desc: 'Amiga DISKMASHER',
                    sig: '444d5321', //  DMS!
                    ext: '.dms',
                    //  lists the files on the disk, and its attached FILE_ID.DIZ
                    archiveHandler: 'Unarc',
                    //  used when unarc cannot list it
                    shortDescUtil: 'XDMS2Desc',
                    longDescUtil: 'XDMS2LongDesc',
                },
                {
                    desc: 'SIO2PC Atari Disk Image',
                    sig: '9602', //  16bit sum of "NICKATARI"
                    ext: '.atr',
                    archiveHandler: 'Atr', //  unarc reads these too; see the Archivers docs
                },
            ],
        },

        archives: {
            archivers: {
                '7Zip': {
                    //  p7zip package
                    //
                    //  '-pno-password': an encrypted archive or entry fails
                    //  instead of asking for a password nobody can type; '-y'
                    //  answers the other questions
                    //
                    compress: {
                        cmd: '7za',
                        args: ['a', '-tzip', '{archivePath}', '{fileList}'],
                    },
                    decompress: {
                        cmd: '7za',
                        args: [
                            'e',
                            '-y',
                            '-pno-password',
                            '-o{extractPath}',
                            '{archivePath}',
                        ], //  :TODO: should be 'x'?
                    },
                    list: {
                        cmd: '7za',
                        args: ['l', '-pno-password', '{archivePath}'],
                        //  Compressed is blank for all but the first entry of a
                        //  solid block, so match its fixed-width column, not digits
                        entryMatch:
                            '^[0-9]{4}-[0-9]{2}-[0-9]{2}\\s[0-9]{2}:[0-9]{2}:[0-9]{2}\\s[A-Za-z\\.]{5}\\s+([0-9]+) [ 0-9]{12}  ([^\\r\\n]+)$',
                    },
                    extract: {
                        cmd: '7za',
                        //  '--': no switches past here. A leading '@' is refused by
                        //  isSafeMemberArg() in archive_util.js, not by this
                        args: [
                            'e',
                            '-y',
                            '-pno-password',
                            '-o{extractPath}',
                            '--',
                            '{archivePath}',
                            '{fileList}',
                        ],
                    },
                },

                InfoZip: {
                    //
                    //  '-P no-password': an encrypted entry is skipped instead of
                    //  asking for a password nobody can type; '-n' never
                    //  overwrites, so never asks to
                    //
                    compress: {
                        cmd: 'zip',
                        args: ['{archivePath}', '{fileList}'],
                    },
                    decompress: {
                        cmd: 'unzip',
                        args: [
                            '-n',
                            '-P',
                            'no-password',
                            '{archivePath}',
                            '-d',
                            '{extractPath}',
                        ],
                    },
                    list: {
                        cmd: 'unzip',
                        args: ['-l', '{archivePath}'],
                        //  Annoyingly, dates can be in YYYY-MM-DD or MM-DD-YYYY format
                        entryMatch:
                            '^\\s*([0-9]+)\\s+[0-9]{2,4}-[0-9]{2}-[0-9]{2,4}\\s+[0-9]{2}:[0-9]{2}\\s+([^\\r\\n]+)$',
                    },
                    extract: {
                        cmd: 'unzip',
                        //  no '--': unzip takes it for a name (past the archive it
                        //  reads names, bar -x and -d)
                        args: [
                            '-n',
                            '-P',
                            'no-password',
                            '{archivePath}',
                            '{fileList}',
                            '-d',
                            '{extractPath}',
                        ],
                    },
                },

                Lha: {
                    //
                    //  'lha' command can be obtained from:
                    //  * apt-get: lhasa
                    //
                    //  (compress not currently supported)
                    //
                    decompress: {
                        cmd: 'lha',
                        args: ['-efw={extractPath}', '{archivePath}'],
                    },
                    list: {
                        cmd: 'lha',
                        args: ['-l', '{archivePath}'],
                        entryMatch:
                            '^[\\[a-z\\]]+(?:\\s+[0-9]+\\s+[0-9]+|\\s+)([0-9]+)\\s+[0-9]{2}\\.[0-9]\\%\\s+[A-Za-z]{3}\\s+[0-9]{1,2}\\s+[0-9]{4}\\s+([^\\r\\n]+)$',
                    },
                    extract: {
                        cmd: 'lha',
                        //  no '--': lhasa reads options from its first argument only,
                        //  and would take '--' for a name
                        args: ['-efw={extractPath}', '{archivePath}', '{fileList}'],
                    },
                },

                Lzx: {
                    //
                    //  'unlzx' command can be obtained from:
                    //  * Debian based: https://launchpad.net/~rzr/+archive/ubuntu/ppa/+build/2486127 (amd64/x86_64)
                    //  * RedHat: https://fedora.pkgs.org/28/rpm-sphere/unlzx-1.1-4.1.x86_64.rpm.html
                    //  * Source: http://xavprods.free.fr/lzx/
                    //
                    decompress: {
                        cmd: 'unlzx',
                        //  unzlx doesn't have a output dir option, but we'll cwd to the temp output dir first
                        args: ['-x', '{archivePath}'],
                    },
                    list: {
                        cmd: 'unlzx',
                        args: ['-v', '{archivePath}'],
                        entryMatch:
                            '^\\s+([0-9]+)\\s+[^\\s]+\\s+[0-9]{2}:[0-9]{2}:[0-9]{2}\\s+[0-9]{1,2}-[a-z]{3}-[0-9]{4}\\s+[a-z\\-]+\\s+\\"([^"]+)\\"$',
                    },
                },

                Arj: {
                    //
                    //  'arj' command can be obtained from:
                    //  * apt-get: arj
                    //
                    decompress: {
                        cmd: 'arj',
                        args: ['x', '{archivePath}', '{extractPath}'],
                    },
                    list: {
                        cmd: 'arj',
                        args: ['l', '{archivePath}'],
                        entryMatch:
                            '^([^\\s]+)\\s+([0-9]+)\\s+[0-9]+\\s[0-9\\.]+\\s+[0-9]{2}\\-[0-9]{2}\\-[0-9]{2}\\s[0-9]{2}\\:[0-9]{2}\\:[0-9]{2}\\s+(?:[^\\r\\n]+)$',
                        entryGroupOrder: {
                            //  defaults to { byteSize : 1, fileName : 2 }
                            fileName: 1,
                            byteSize: 2,
                        },
                    },
                    extract: {
                        cmd: 'arj',
                        //  '--': no switches past here
                        args: ['e', '--', '{archivePath}', '{extractPath}', '{fileList}'],
                    },
                },

                Rar: {
                    decompress: {
                        cmd: 'unrar',
                        args: ['x', '{archivePath}', '{extractPath}'],
                    },
                    list: {
                        cmd: 'unrar',
                        args: ['l', '{archivePath}'],
                        entryMatch:
                            '^\\s+[\\.A-Z]+\\s+([\\d]+)\\s{2}[0-9]{2,4}\\-[0-9]{2}\\-[0-9]{2}\\s[0-9]{2}\\:[0-9]{2}\\s{2}([^\\r\\n]+)$',
                    },
                    extract: {
                        cmd: 'unrar',
                        //  '--': no switches past here (a leading '@' is refused by isSafeMemberArg())
                        args: ['e', '--', '{archivePath}', '{extractPath}', '{fileList}'],
                    },
                },

                TarGz: {
                    decompress: {
                        cmd: 'tar',
                        args: [
                            '-xf',
                            '{archivePath}',
                            '-C',
                            '{extractPath}',
                            '--strip-components=1',
                        ],
                    },
                    list: {
                        cmd: 'tar',
                        args: ['-tvf', '{archivePath}'],
                        entryMatch:
                            '^[drwx\\-]{10}\\s[A-Za-z0-9\\/]+\\s+([0-9]+)\\s[0-9]{4}\\-[0-9]{2}\\-[0-9]{2}\\s[0-9]{2}\\:[0-9]{2}\\s([^\\r\\n]+)$',
                    },
                    extract: {
                        cmd: 'tar',
                        //  '--': no options past here
                        args: [
                            '-xvf',
                            '{archivePath}',
                            '-C',
                            '{extractPath}',
                            '--',
                            '{fileList}',
                        ],
                    },
                },

                Atr: {
                    decompress: {
                        cmd: 'atr',
                        args: ['{archivePath}', 'x', '-a', '-o', '{extractPath}'],
                    },
                    list: {
                        cmd: 'atr',
                        args: ['{archivePath}', 'ls', '-la1'],
                        entryMatch:
                            '^[rwxs-]{5}\\s+([0-9]+)\\s\\([0-9\\s]+\\)\\s([^\\r\\n\\s]*)(?:[^\\r\\n]+)?$',
                    },
                    extract: {
                        cmd: 'atr',
                        //  note: -l converts Atari 0x9b line feeds to 0x0a; not ideal if we're dealing with a binary of course.
                        args: [
                            '{archivePath}',
                            'x',
                            '-a',
                            '-l',
                            '-o',
                            '{extractPath}',
                            '{fileList}',
                        ],
                    },
                },

                Unarc: {
                    //
                    //  'unarc' reads ARC, PAK, ZOO, ACE, SQZ, UC2, HA, HYP and
                    //  more, as well as ZIP, RAR, 7z, ARJ and LHA:
                    //  * https://github.com/mkrueger/unarc-rs
                    //  * cargo install unarc-cli
                    //
                    //  (compress not supported)
                    //
                    decompress: {
                        cmd: 'unarc',
                        args: ['extract', '-o', '{extractPath}', '--', '{archivePath}'],
                    },
                    list: {
                        cmd: 'unarc',
                        args: ['list', '--json', '{archivePath}'],
                        outputFormat: 'json',
                    },
                    extract: {
                        cmd: 'unarc',
                        args: [
                            'extract',
                            '-o',
                            '{extractPath}',
                            '--',
                            '{archivePath}',
                            '{fileList}',
                        ],
                    },
                },
            },
        },

        fileTransferProtocols: {
            //
            //  See http://www.synchro.net/docs/sexyz.txt for information on SEXYZ
            //
            zmodem8kSexyz: {
                name: 'ZModem 8k (SEXYZ)',
                type: 'external',
                sort: 1,
                external: {
                    //  :TODO: Look into shipping sexyz binaries or at least hosting them somewhere for common systems
                    //  Upstream ships Win32 builds and C source only; on *nix it is built
                    //  from source. See http://wiki.synchro.net/util:sexyz. The Docker
                    //  image ships one built for each platform it publishes (amd64, arm64
                    //  and arm/v7); see docker/sexyz/build.sh.
                    sendCmd: 'sexyz',
                    sendArgs: ['-telnet', '-8', 'sz', '@{fileListPath}'],
                    recvCmd: 'sexyz',
                    recvArgs: ['-telnet', '-8', 'rz', '{uploadDir}'],
                    recvArgsNonBatch: ['-telnet', '-8', 'rz', '{fileName}'],
                    //  sexyz writes a DSZLOG: lets an upload that ends badly
                    //  keep the files it did receive (see dszLog in the docs)
                    dszLog: true,
                },
            },

            xmodemSexyz: {
                name: 'XModem (SEXYZ)',
                type: 'external',
                sort: 3,
                external: {
                    sendCmd: 'sexyz',
                    sendArgs: ['-telnet', 'sX', '@{fileListPath}'],
                    recvCmd: 'sexyz',
                    recvArgsNonBatch: ['-telnet', 'rC', '{fileName}'],
                    dszLog: true,
                },
            },

            ymodemSexyz: {
                name: 'YModem (SEXYZ)',
                type: 'external',
                sort: 4,
                external: {
                    sendCmd: 'sexyz',
                    sendArgs: ['-telnet', 'sY', '@{fileListPath}'],
                    recvCmd: 'sexyz',
                    recvArgs: ['-telnet', 'ry', '{uploadDir}'],
                    dszLog: true,
                },
            },

            zmodem8kSz: {
                name: 'ZModem 8k',
                type: 'external',
                sort: 2,
                external: {
                    sendCmd: 'sz', //  Avail on Debian/Ubuntu based systems as the package "lrzsz"
                    sendArgs: [
                        //  :TODO: try -q
                        '--zmodem',
                        '--try-8k',
                        '--binary',
                        '--restricted',
                        '{filePaths}',
                    ],
                    recvCmd: 'rz', //  Avail on Debian/Ubuntu based systems as the package "lrzsz"
                    recvArgs: [
                        '--zmodem',
                        '--binary',
                        '--restricted',
                        '--keep-uppercase', //  dumps to CWD which is set to {uploadDir}
                    ],
                    processIACs: true, // escape/de-escape IACs (0xff)
                },
            },
        },

        messageAreaDefaults: {
            //
            //  The following can be override per-area as well
            //
            maxMessages: 1024, //  0 = unlimited
            maxAgeDays: 0, //  0 = unlimited
        },

        messageConferences: {
            system_internal: {
                name: 'System Internal',
                desc: 'Built in conference for private messages, bulletins, etc.',

                areas: {
                    private_mail: {
                        name: 'Private Mail',
                        desc: 'Private user to user mail/email',
                        maxExternalSentAgeDays: 30, //  max external "outbox" item age
                    },

                    local_bulletin: {
                        name: 'System Bulletins',
                        desc: 'Bulletin messages for all users',
                    },
                },
            },

            activitypub_internal: {
                name: 'ActivityPub',
                desc: 'Public ActivityPub messages',

                acs: {
                    read: 'GM[users]SE[activitypub]AE1',
                },

                //  ActivityPub messages are reached via the dedicated AP UI
                //  and via newscan, never the regular conf/area browse list.
                hideFromBrowse: true,

                areas: {
                    activitypub_shared: {
                        name: 'ActivityPub Public',
                        desc: 'Public inbox for ActivityPub',
                        alwaysExportExternal: true,
                        subjectOptional: true,
                        addressFlavor: 'activitypub',
                        maxAgeDays: 365,
                        maxMessages: 10000,
                    },
                },
            },
        },

        email: {
            outbound: {
                //  When set, outbound mail From is built per-user as
                //  "UserName" <sanitized@fromDomain>. Unset falls back to defaultFrom.
                fromDomain: null,
                //  Character used to replace invalid local-part characters
                //  when deriving the local-part from a BBS username.
                usernameReplaceChar: '_',
            },
            inbound: {
                enabled: false,
                imap: {
                    port: 993,
                    secure: true,
                    pollIntervalMs: 5 * 60 * 1000, //  5 minutes; 0 = use IMAP IDLE
                    maxMessagesPerRun: 50,
                },
            },
        },

        scannerTossers: {
            ftn_bso: {
                paths: {
                    outbound: paths.join(__dirname, './../mail/ftn_out/'),
                    inbound: paths.join(__dirname, './../mail/ftn_in/'),
                    secInbound: paths.join(__dirname, './../mail/ftn_secin/'),
                    reject: paths.join(__dirname, './../mail/reject/'), //  bad pkt, bundles, TIC attachments that fail any check, etc.
                    //  Payloads for passthrough (transit) file echoes: carried
                    //  for downlinks, never stored in the local file base, and
                    //  swept once no flow file references them. See #753.
                    ticTransit: paths.join(__dirname, './../mail/ftn_tic_transit/'),
                    //outboundNetMail   : paths.join(__dirname, './../mail/ftn_netmail_out/'),
                    //  set 'retain' to a valid path to keep good pkt files
                },

                //
                //  Packet and (ArcMail) bundle target sizes are just that: targets.
                //  Actual sizes may be slightly larger when we must place a full
                //  PKT contents *somewhere*
                //
                //
                //  How long to wait for a flow file's FTS-5005 .bsy lock
                //  before giving up and deferring the queue to a later pass.
                //
                //  A flow file must not be modified while its .bsy exists
                //  (FTS-5005.003 §5.1), and that lock is held for the length of
                //  a mail session -- by our own BinkP mailer and by external
                //  ones such as binkd alike. Contention is normally momentary;
                //  raise this on a busy hub with long sessions, where the
                //  alternative is a "Flow file busy" warning and the outbound
                //  waiting for the next export cycle.
                //
                flowLockTimeoutMs: 5000,

                //
                //  The longest message body, in bytes, accepted from an inbound
                //  packet. A longer message is not imported: it is logged at
                //  warn level (packet, area, from, to, subject, size), the rest
                //  of the packet imports as usual, and a copy of the packet is
                //  kept in |paths.reject| (toolong-pkt--...) to toss again once
                //  the limit is raised. The default is far above real mail,
                //  nodelists posted as text included.
                //
                //  Set to 0 for no limit. A value below 16384 (16 KiB) is taken
                //  as a mistake (64 meant as KB, say): a warning is logged and
                //  the default is used.
                //
                maxMessageLength: 1024 * 1024, //  1 MiB

                packetTargetByteSize: 512000, //  512k, before placing messages in a new pkt
                bundleTargetByteSize: 2048000, //  2M, before creating another archive
                packetMsgEncoding: 'cp437', //  default packet encoding. Override per node if desired.
                packetAnsiMsgEncoding: 'cp437', //  packet encoding for *ANSI ART* messages

                //
                //  The AreaFix robot for message areas: a linked node adds
                //  and removes its own subscription to the board's echo
                //  areas by NetMail. Nothing here switches it on. It is in
                //  use once a node may send requests, and offers only the
                //  areas that say so:
                //
                //      scannerTossers.ftn_bso.nodes."21:1/200": {
                //          areaFixPassword: "secret"   //  an entry for that exact address
                //      }
                //      messageNetworks.ftn.areas.<areaTag>: {
                //          areaFix: true               //  offered; needs relay: true as well
                //      }
                //      messageNetworks.ftn.networks.<name>: {
                //          areaFix: true               //  the default for that network's areas
                //      }
                //
                areaFix: {
                    //  requests are taken from the secure inbound only
                    //  (|secInbound| path, a password-protected session)
                    secureInOnly: true,
                    //  commands read from one request; the rest is refused
                    maxRequestLines: 100,
                    //  the names a request is addressed to
                    names: ['AreaFix', 'AreaMgr'],
                    //
                    //  %RESCAN: a node asks for the latest messages of an
                    //  area it is linked to again. They go to that node
                    //  alone, each with a RESCANNED kludge (FSC-0057).
                    //
                    //  Off until |rescanMaxMessages| is a number above 0.
                    //
                    //  the most messages of one area that are sent again;
                    //  0 answers every rescan as not supported
                    rescanMaxMessages: 0,
                    //  the most messages of all the areas one request
                    //  names, together; the areas past it are refused and
                    //  can be asked for again later. 0 is no such limit
                    rescanMaxMessagesPerRequest: 1000,
                    //  one request with rescans is honoured per node in
                    //  this many minutes (a rescan is a bundle of its own,
                    //  and a node has 36 bundle names a day); 0 is no wait
                    rescanMinIntervalMinutes: 120,
                },

                //
                //  The PING robot (FTS-5001, "Robot flags"). Off unless a
                //  network is named in |networks|. In those networks:
                //
                //  * a NetMail for "PING" that is for this system is
                //    answered to its author with when it arrived and the
                //    Via lines it carried (PING);
                //  * one that is passed on to another system (nodes{}
                //    |routeNetMail|) goes on as any other, and its author
                //    is told it passed (TRACE).
                //
                //  Neither the PING nor the answer is put in the message
                //  base. A board that turns this on can ask for the PING
                //  flag in its nodelist entry. A user called "Ping" no
                //  longer gets NetMail in those networks, unless
                //  messageNetworks.ftn.netMail.aliases gives the name
                //  back: { ping: "Ping" }.
                //
                ping: {
                    //  the networks the robot is on for, by their names
                    //  in messageNetworks.ftn.networks: [ 'fidonet' ]
                    networks: [],
                    //  the name the answers are from; the sysop's when
                    //  empty. Never "PING".
                    fromName: '',
                    //  one origin node (its points and every way to write
                    //  its address count as that node) is answered at most
                    //  once in this many seconds, PING and TRACE together;
                    //  what arrives sooner is logged and dropped.
                    //  0 turns off every limit, |maxAnswers| included.
                    minIntervalSeconds: 60,
                    //  and at most this many answers are sent to everybody
                    //  together in that time, in every network together: a
                    //  burst of forged PINGs can use it up for everyone for
                    //  one window, and answers past it are dropped, not
                    //  delayed. 0: no limit on the total.
                    maxAnswers: 10,
                },

                tic: {
                    secureInOnly: true, //  only bring in from secure inbound (|secInbound| path, password protected)
                    uploadBy: 'ENiGMA TIC', //  default upload by username (override @ network)
                    allowReplace: false, //  use "Replaces" TIC field
                    descPriority: 'diz', //  May be diz=.DIZ/etc., or tic=from TIC Ldesc

                    //
                    //  A TIC and the file it announces often arrive in separate
                    //  mailer sessions, minutes or hours apart. A TIC whose file
                    //  is not here yet -- or is still being written -- is kept and
                    //  retried on later import passes instead of being rejected,
                    //  for at most this long. Age is measured from the TIC's own
                    //  mtime, i.e. when the mailer delivered it.
                    //
                    //  Set to 0 to hold indefinitely.
                    //
                    holdMaxAgeMs: 48 * 60 * 60 * 1000, //  48 hours

                    //
                    //  ── Forwarding to downlinks ──────────────────────────
                    //
                    //  Declare downlinks per area under |ticAreas|; these are
                    //  the defaults for how the outgoing TIC is written. Each
                    //  may be overridden per node under nodes.<addr>.tic.
                    //

                    //  Case of generated .tic filenames, to match |fileCase|
                    //  conventions elsewhere in the outbound.
                    fileCase: 'lower',

                    //  Emit "Lfile" (long file names). FSC-0087 marks the
                    //  equivalent "Fullname" as not-passed-through and HTick
                    //  emits neither, so an HTick hub silently drops long
                    //  names; Mystic and Synchronet keep them. Turn off only
                    //  for a peer you know cannot cope.
                    longNames: true,

                    //  Pass keywords we do not recognise through unchanged.
                    //  Both FTS-5006 and FSC-0087 require this. HTick links
                    //  running "FileFixFSC87Subset off" abandon a whole TIC
                    //  over an unknown keyword -- set false for such a peer.
                    passUnknownKeywords: true,

                    //  Pass a "Sha256" line through. Off by default: it is in
                    //  neither specification and in no other implementation,
                    //  so to every other peer it is an unknown keyword.
                    sha256: false,

                    //  Ship the file with no companion TIC (HTick's "noTIC").
                    noTic: false,

                    //  Dimensions to write addresses in. Some older processors
                    //  are not 5D aware; Synchronet's TickIT strips the domain
                    //  unconditionally for this reason.
                    addressDimensions: '4D',

                    //
                    //  Require the sending node to be an |uplinks| entry of the
                    //  area it announces into, on *import* as well as when
                    //  forwarding.
                    //
                    //  Off by default because it changes existing behaviour:
                    //  authentication is not area-scoped, so today any node in
                    //  nodes{} may announce a file into any area you carry, and
                    //  no existing configuration says who is entitled to what.
                    //  Turning it on requires an |uplinks| list on every area
                    //  you import -- which a forwarding hub already has.
                    //
                    //  While it is off, startup reports which areas would stop
                    //  importing if you enabled it, so the change can be
                    //  planned rather than discovered.
                    //
                    requireAreaAuthorization: false,

                    //  Forward even when the sending node has no |password|
                    //  configured, i.e. was never actually authenticated.
                    //  Importing such a TIC only affects your own file base;
                    //  forwarding makes third parties receive traffic your
                    //  Path and Seenby lines vouch for. Leave this off and
                    //  configure a password per node.
                    allowUnverifiedForward: false,
                },

                //
                //  BinkP mail exchange. Uses the same |paths| block above for the BSO spool.
                //
                binkp: {
                    inbound: {
                        enabled: false,
                        port: 24554,
                        address: '0.0.0.0',

                        //  Optional TLS listener (binkps, port 24555).
                        //  Requires a certificate and private key. Both plain
                        //  and TLS listeners run simultaneously when enabled.
                        //
                        //  tls: {
                        //      enabled: true
                        //      port: 24555
                        //      certFile: "/path/to/binkp.crt"
                        //      keyFile:  "/path/to/binkp.key"
                        //  }
                    },

                    //  What a session tells the other side about this system
                    //  (the SYS, ZYZ and LOC lines of the BinkP banner). Left
                    //  out, SYS is the board name (general.boardName), ZYZ
                    //  the sysop's user name, and LOC is not filled in: the
                    //  real name and location of the sysop's user record are
                    //  only sent if written here. Sent as plain ASCII,
                    //  without colour codes, at most 64 characters each.
                    //
                    //  systemName: "My BBS"
                    //  sysopName: "Jane Doe"
                    //  location: "Somewhere, Earth"

                    //  Pull cycle: dial every configured peer on this schedule
                    //  regardless of whether we have outbound mail for them.
                    //  Keeps echo mail flowing in from quiet hubs that wait for
                    //  the spoke (us) to call. Any later.js text expression.
                    //  Set to null/empty to disable the pull cycle entirely
                    //  (the BBS will then only dial peers when ftn_bso queues
                    //  outbound — see "Crashmail" below).
                    pullSchedule: 'every 15 minutes',

                    //
                    //  Crashmail: when ftn_bso writes a flow file via
                    //  flowFileAppendRefs (i.e. a message has been queued for a
                    //  remote peer), the BinkP module dials that peer right
                    //  away via the NewOutboundBSO system event. Back-to-back
                    //  exports for the same peer are coalesced into a single
                    //  session by waiting |crashmailDebounceMs| before dialing
                    //  (default 500 ms). Lower it to ship faster at the cost
                    //  of more sessions per burst; raise it if you batch a lot.
                    //
                    crashmailDebounceMs: 500,

                    //
                    //  Stale .bsy lock reaper. When the BBS crashes mid-session
                    //  the per-node .bsy lock isn't released and that node is
                    //  un-pollable until the file is removed. On startup (and
                    //  whenever taking a lock finds one already there) we
                    //  treat any .bsy untouched for longer than this as
                    //  orphaned and unlink it. ENiGMA's own locks are touched
                    //  while held, and are reaped sooner once their process is
                    //  gone: see core/bso_lock.js.
                    //
                    //  Default: 30 minutes (6× the internal session timeout of
                    //  5 minutes). If you ever raise the session timeout, raise
                    //  this in proportion.
                    //
                    staleLockMaxAgeMs: 30 * 60 * 1000,

                    //
                    //  How often to repeat the warning about a queued file
                    //  that no longer exists on disk. The reference cannot be
                    //  sent and will not fix itself, so this is a standing
                    //  fault rather than an event -- saying it once per
                    //  process meant it scrolled away and the node quietly
                    //  never got its file. See "oputil bso status".
                    //
                    //  Default: 1 hour. Raise it if a known-dangling
                    //  reference you have not dealt with yet is noisy.
                    //
                    flowRefWarnRepeatMs: 60 * 60 * 1000,

                    //
                    //  Extra directories in which a flow file's '^' (delete
                    //  after sending), '-' and '#' (truncate) are carried out.
                    //
                    //  Those happen by default only inside the mail
                    //  directories: the outbound directories, |inbound|,
                    //  |secInbound| and |ticTransit|. A file elsewhere is
                    //  still sent, but left in place, with a warning. List
                    //  a directory here when other software sharing the
                    //  outbound queues attachments from it that should be
                    //  removed once sent, e.g. a separate tosser's inbound.
                    //
                    //  A file in ENiGMA's configuration, security, database
                    //  or log directories is never sent from a flow file or
                    //  disposed in, listed here or not.
                    //
                    flowDispositionRoots: [],

                    //
                    //  Inbound temp file sweep. Inbound files are buffered as
                    //  binkp_in_*.dt under |tempDir| (defaults to OS temp) and
                    //  renamed into the inbound spool on successful receipt.
                    //  If a peer drops mid-transfer the partial is leaked; the
                    //  in-session finalizer cleans up most cases, this startup
                    //  sweep catches anything left after a hard process kill.
                    //  Default: 1 hour (well above any legitimate session).
                    //
                    inboundTempMaxAgeMs: 60 * 60 * 1000,

                    //
                    //  FREQ (File REQuest) — serve files to requesting nodes.
                    //
                    //  When a remote node sends a .req file listing names it wants,
                    //  ENiGMA resolves each name and serves the files back in the
                    //  same BinkP session.  Resolution order:
                    //    1. magic  — explicit name → path map (path may be a glob)
                    //    2. areas  — ENiGMA file base areas (ideal for TIC-imported files)
                    //    3. dirs   — plain filesystem directories
                    //
                    //  freq: {
                    //      enabled   : true
                    //
                    //      //  magic — map a well-known magic name to a file path or glob.
                    //      //  Lookup is case-insensitive.  When the path contains wildcards
                    //      //  (*, ?) the newest matching file is returned automatically.
                    //      //
                    //      //  magic: {
                    //      //      NODELIST: "/path/to/nodelists/NODELIST.*"
                    //      //      ALLFIX:   "/path/to/allfix/ALLFIX.NA"
                    //      //  }
                    //
                    //      //  areas — ENiGMA file base area tags to search.  This is the
                    //      //  preferred option when files arrive via TIC file echoes: TIC
                    //      //  processing imports each file into a file base area, and the
                    //      //  FREQ resolver queries that area by name (exact match first,
                    //      //  then prefix — e.g. "NODELIST" matches "NODELIST.365").
                    //      //  The newest file by upload timestamp wins.
                    //      //
                    //      //  areas: [
                    //      //      { areaTag: "nodelists" }
                    //      //  ]
                    //
                    //      //  dirs — list of directories scanned for files by name.
                    //      //  Useful for files managed outside the file base.
                    //      //  Exact filename match is tried first; if not found, a prefix
                    //      //  match is tried (e.g. "NODELIST" matches "NODELIST.365") and
                    //      //  the newest file by mtime wins.
                    //      //
                    //      //  dirs: [ "/path/to/freq-files" ]
                    //
                    //      maxFiles  : 10      //  cap on files returned per session
                    //      requirePwd: false   //  if true, only honour FREQs from password-authenticated sessions
                    //  }
                    //
                    //  Per-node configuration, keyed by FTN address.
                    //
                    //  host               : Hostname/IP for outbound calls (required to call a node).
                    //  port               : TCP port for outbound calls (default: 24554).
                    //  sessionPassword    : CRAM-MD5 session password (distinct from FTN packet password).
                    //  pull               : Set false to exclude this node from the periodic pull cycle.
                    //                       Crashmail (event-driven dialing on outbound) still applies.
                    //                       Default: true.
                    //  gz                 : Set false to neither offer nor use GZ compression with
                    //                       this node. Useful for a peer whose decompressor cannot
                    //                       be fixed. Only an explicit false disables it.
                    //                       Default: true.
                    //  requestNR          : Ask this node to send files to us in NR (non-reliable) mode,
                    //                       settling the resume offset before any data moves. Costs a
                    //                       round trip per file; FTS-1028 says to use it only when a
                    //                       link drops often enough to make it worthwhile.
                    //                       Honouring a peer that asks *us* is unconditional and needs
                    //                       no setting here. Default: false.
                    //
                    //  TLS outbound (binkps) — exactly one trust option is required when tls:true:
                    //  tls                : true to connect via TLS (binkps, typically port 24555).
                    //  tlsAllowSelfSigned : true — accept any certificate (no MITM protection).
                    //  tlsFingerprint     : "SHA256:AA:BB:..." — pin to a specific certificate fingerprint.
                    //  tlsCertFile        : "/path/to/ca.pem" — trust a specific CA or self-signed cert.
                    //
                    //  nodes: {
                    //      "1:218/700": {
                    //          host: "bbs.example.com"
                    //          port: 24555
                    //          sessionPassword: "s3cr3t"
                    //          tls: true
                    //          tlsAllowSelfSigned: true
                    //      }
                    //  }
                },
            },

            //
            //  QWK network node (core/scanner_tossers/qwk_net.js): a hub's
            //  packets (VERT.QWK) are read from |inbound|, reply packets
            //  (VERT.REP) are left in |outbound|; something else moves them
            //  to and from the hub. Not in use until |hubs| has one.
            //
            qwk_net: {
                paths: {
                    inbound: paths.join(__dirname, './../mail/qwk_in/'),
                    outbound: paths.join(__dirname, './../mail/qwk_out/'),
                    reject: paths.join(__dirname, './../mail/qwk_reject/'),
                },
                schedule: {
                    //  e.g. 'every 1 hours', or '@watch:/path/to/qwk_in/VERT.QWK'
                    import: null,
                    //  e.g. 'every 1 hours', optionally 'or @immediate'
                    export: null,
                    //  e.g. 'every 3 hours': export, then send and fetch
                    //  packets over FTP for the hubs that have |ftp|
                    poll: null,
                },
                //  hub QWK-ID -> { qwkId, domain, archiveFormat, qwke, headersDat, ftp }
                hubs: {},
            },
        },

        fileBase: {
            //  areas with an explicit |storageDir| will be stored relative to |areaStoragePrefix|:
            areaStoragePrefix: paths.join(__dirname, './../file_base/'),

            maxDescFileByteSize: 471859, //  ~1/4 MB
            maxDescLongFileByteSize: 524288, //  1/2 MB

            //
            //  Bytes per second assumed when deciding whether a download fits
            //  in what is left of the caller's daily time budget. Nothing in
            //  ENiGMA½ measures the real rate, so this is an assumption, and
            //  it is deliberately an optimistic one: over-stating the rate
            //  under-states the time, so a marginal download is allowed
            //  rather than refused. Lower it if your callers are on slow
            //  links and you would rather they were told up front.
            //
            //  0 disables the check. It never applies to a user with no
            //  limit, and it can only ever refuse to *start* a transfer --
            //  nothing is interrupted part way through.
            //
            estimatedTransferCps: 115200 / 8, //  14400 bytes/sec

            fileNamePatterns: {
                //  These are NOT case sensitive
                //  FILE_ID.DIZ - https://en.wikipedia.org/wiki/FILE_ID.DIZ
                //  Some groups include a FILE_ID.ANS. We try to use that over FILE_ID.DIZ if available.
                //  '\\.' reaches the RegExp as '\.', a literal dot. Unescaped, '.NFO'
                //  matched Amiga '.info' icon files, which most Amiga archives hold.
                desc: [
                    '^.*FILE_ID\\.ANS$',
                    '^.*FILE_ID\\.DIZ$',
                    '^.*DESC\\.SDI$',
                    '^.*DESCRIPT\\.ION$',
                    '^.*FILE\\.DES$',
                    '^.*FILE\\.SDI$',
                    '^.*DISK\\.ID$',
                ],

                //  common README filename - https://en.wikipedia.org/wiki/README
                descLong: [
                    '^[^/]*\\.NFO$',
                    '^.*README\\.1ST$',
                    '^.*README\\.NOW$',
                    '^.*README\\.TXT$',
                    '^.*READ\\.ME$',
                    '^.*README$',
                    '^.*README\\.md$',
                    '^RELEASE-INFO\\.ASC$',
                ],
            },

            yearEstPatterns: [
                //
                //  Patterns should produce the year in the first submatch.
                //  The extracted year may be YY or YYYY
                //
                '\\b((?:[1-2][0-9][0-9]{2}))[\\-\\/\\.][0-3]?[0-9][\\-\\/\\.][0-3]?[0-9]\\b', //  yyyy-mm-dd, yyyy/mm/dd, ...
                '\\b[0-3]?[0-9][\\-\\/\\.][0-3]?[0-9][\\-\\/\\.]((?:[1-2][0-9][0-9]{2}))\\b', //  mm/dd/yyyy, mm.dd.yyyy, ...
                '\\b((?:[1789][0-9]))[\\-\\/\\.][0-3]?[0-9][\\-\\/\\.][0-3]?[0-9]\\b', //  yy-mm-dd, yy-mm-dd, ...
                '\\b[0-3]?[0-9][\\-\\/\\.][0-3]?[0-9][\\-\\/\\.]((?:[1789][0-9]))\\b', //  mm-dd-yy, mm/dd/yy, ...
                //'\\b((?:[1-2][0-9][0-9]{2}))[\\-\\/\\.][0-3]?[0-9][\\-\\/\\.][0-3]?[0-9]|[0-3]?[0-9][\\-\\/\\.][0-3]?[0-9][\\-\\/\\.]((?:[0-9]{2})?[0-9]{2})\\b', //  yyyy-mm-dd, m/d/yyyy, mm-dd-yyyy, etc.
                //"\\b('[1789][0-9])\\b",   //  eslint-disable-line quotes
                '\\b[0-3]?[0-9][\\-\\/\\.](?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|january|february|march|april|may|june|july|august|september|october|november|december)[\\-\\/\\.]((?:[0-9]{2})?[0-9]{2})\\b',
                '\\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|january|february|march|april|may|june|july|august|september|october|november|december),?\\s[0-9]+(?:st|nd|rd|th)?,?\\s((?:[0-9]{2})?[0-9]{2})\\b', //  November 29th, 1997
                '\\(((?:19|20)[0-9]{2})\\)', //  (19xx) or (20xx) -- with parens -- do this before 19xx 20xx such that this has priority
                '\\b((?:19|20)[0-9]{2})\\b', //  simple 19xx or 20xx with word boundaries
                "\\b'([17-9][0-9])\\b", //  '95, '17, ...
                //  :TODO: DD/MMM/YY, DD/MMMM/YY, DD/MMM/YYYY, etc.
            ],

            web: {
                //  if you change the /_f/ prefix here, ensure something
                //  non-colliding with other routes is utilized
                path: '/_f/',
                //  a query string is allowed, and ignored: shared links come
                //  back with tracking parameters such as ?fbclid= appended
                routePath: '^/_f/[a-zA-Z0-9]+(\\?.*)?$',
                expireMinutes: 1440, //  1 day
            },

            //
            //  File scanning (virus scanning) of untrusted files -- uploads,
            //  TIC imports -- before anything looks inside them. Off by
            //  default. See core/file_scanner.js.
            //
            scanning: {
                enabled: false,

                //  What happens to a file a scanner finds something in:
                //  'quarantine' or 'delete'. A file held because a scanner
                //  failed is always quarantined, never deleted.
                failAction: 'quarantine',

                //  Relative paths are relative to |areaStoragePrefix|.
                quarantinePath: '.quarantine',

                //  Who gets the private mail about a rejected file
                notifyUserIds: [1],

                //  Renamed DOS style in quarantine: .exe -> .ex_
                defangExtensions: [
                    'exe',
                    'com',
                    'bat',
                    'cmd',
                    'scr',
                    'pif',
                    'ps1',
                    'vbs',
                    'js',
                    'sh',
                ],

                //
                //  Run in order. Each entry: { scanner, sources, fileTypes,
                //  timeout, onError, ... scanner specific options }.
                //
                scanners: [],

                //  Most scanners running at once, across every source; the
                //  rest wait their turn. A scanner's timeout starts when it
                //  does.
                maxConcurrent: 2,

                //  Longest a file waits for a free scanner before that is a
                //  scanner error (onError applies). 0 waits as long as it takes.
                maxQueueWaitMs: 600000, //  10 minutes

                //  Hide entries a rescan marked infected (scan_result=infected)
                //  from users: not listed, found, queued, sent or served, and
                //  asked for directly they do not exist. Applies whether or not
                //  scanning is enabled. oputil fb mark-safe or removing the
                //  entry is how one comes back or goes away.
                hideInfected: true,

                //  Who still sees (flagged) and can download hidden infected
                //  entries
                infectedVisibleAcs: 'GM[sysops]|ID1',
            },

            //
            //  File area storage location tag/value pairs.
            //  Non-absolute paths are relative to |areaStoragePrefix|.
            //
            storageTags: {
                sys_msg_attach: 'sys_msg_attach',
                sys_temp_download: 'sys_temp_download',
            },

            areas: {
                system_message_attachment: {
                    name: 'System Message Attachments',
                    desc: 'File attachments to messages',
                    storageTags: ['sys_msg_attach'],
                },

                system_temporary_download: {
                    name: 'System Temporary Downloads',
                    desc: 'Temporary downloadables',
                    storageTags: ['sys_temp_download'],
                },
            },
        },

        eventScheduler: {
            //
            //  Each entry: { schedule, action, args, desc, confirm, manual,
            //  enabled, timeout }. Only |action| is required; an entry with no
            //  |schedule| is manual-only: listed and runnable on demand (e.g.
            //  from the WFC), never run on its own. See event-scheduler.md.
            //
            events: {
                dailyMaintenance: {
                    desc: "Daily maintenance (resets today's stats)",
                    schedule: 'at 11:59pm',
                    action: '@method:core/misc_scheduled_events.js:dailyMaintenanceScheduledEvent',
                    confirm: true, //  run by hand, it zeroes today's counters
                },
                trimMessageAreas: {
                    desc: 'Trim message areas',
                    //  may optionally use [or ]@watch:/path/to/file
                    schedule: 'every 24 hours',

                    //  action:
                    //  - @method:path/to/module.js:theMethodName
                    //    (path is relative to ENiGMA base dir)
                    //
                    //  - @execute:/path/to/something/executable.sh
                    //
                    action: '@method:core/message_area.js:trimMessageAreasScheduledEvent',
                    confirm: true, //  deletes messages
                },

                nntpMaintenance: {
                    desc: 'NNTP maintenance',
                    schedule: 'every 12 hours', //  should generally be < trimMessageAreas interval
                    action: '@method:core/servers/content/nntp.js:performMaintenanceTask',
                },

                updateFileAreaStats: {
                    desc: 'Update file area stats',
                    schedule: 'every 1 hours',
                    action: '@method:core/file_base_area.js:updateAreaStatsScheduledEvent',
                },

                //
                //  Reads the newest nodelist of each FTN network from the
                //  file areas named in that network's |nodelist| block:
                //
                //      messageNetworks.ftn.networks.<name>.nodelist: {
                //          areas: [ "fsx_node" ]       //  file area tags
                //          fileNames: [ "FSXNET.*" ]   //  DOS wildcards
                //      }
                //
                //  With no network configuring one it does nothing, and with
                //  nothing new in those areas it opens no file.
                //  A list is used within the hour of its TIC arriving.
                //  args: [ "--force" ] re-reads every list.
                //
                compileFtnNodelists: {
                    desc: 'Compile FTN nodelists from the file areas',
                    schedule: 'every 1 hours',
                    action: '@method:core/ftn_nodelist.js:compileNodelistsScheduledEvent',
                },

                forgotPasswordMaintenance: {
                    desc: 'Expire password reset tokens',
                    schedule: 'every 24 hours',
                    action: '@method:core/web_password_reset.js:performMaintenanceTask',
                    args: ['24 hours'], //  items older than this will be removed
                },

                twoFactorRegisterTokenMaintenance: {
                    desc: 'Expire 2FA registration tokens',
                    schedule: 'every 24 hours',
                    action: '@method:core/user_temp_token.js:temporaryTokenMaintenanceTask',
                    args: [
                        'auth_factor2_otp_register',
                        '24 hours', //  expire time
                    ],
                },

                //  Removes old Actor records
                activityPubActorCacheMaintenance: {
                    desc: 'Trim ActivityPub actor cache',
                    schedule: 'every 24 hours',
                    action: '@method:/core/activitypub/actor.js:actorCacheMaintenanceTask',
                },

                //  Trims sharedInbox by age (default 90 days) and count (default 10000)
                activityPubSharedInboxMaintenance: {
                    desc: 'Trim ActivityPub shared inbox',
                    schedule: 'every 24 hours',
                    action: '@method:/core/activitypub/collection.js:sharedInboxMaintenanceTask',
                },

                //
                //  Manual-only tasks: no schedule. Add one in your config.hjson
                //  to also run any of these on its own, e.g.
                //  backupDatabases: { schedule: 'at 4:00 am' }
                //
                optimizeDatabases: {
                    desc: 'Optimize databases',
                    action: '@method:core/database.js:scheduledEventOptimizeDatabases',
                },

                //  Folds each database's -wal file back in and truncates it
                checkpointDatabases: {
                    desc: 'Checkpoint database WAL files',
                    action: '@method:core/database.js:scheduledEventCheckpointDatabases',
                },

                //  Copies the core databases into <paths.db>/backup/<UTC timestamp>/
                //  while the BBS keeps running; args: [ <sets to keep, default 3> ]
                backupDatabases: {
                    desc: 'Back up databases',
                    action: '@method:core/database.js:scheduledEventBackupDatabases',
                },

                //  Asks the FTN BSO scanner/tosser to import & toss its inbound now
                tossInboundNow: {
                    desc: 'Toss inbound FTN mail now',
                    action: '@method:core/misc_scheduled_events.js:tossInboundNowScheduledEvent',
                },

                //  Asks the FTN BSO scanner/tosser to scan & export outbound now
                exportOutboundNow: {
                    desc: 'Export outbound FTN mail now',
                    action: '@method:core/misc_scheduled_events.js:exportOutboundNowScheduledEvent',
                },

                //  Runs the native BinkP mailer's pull cycle now: dials every
                //  node binkp.pullSchedule would, plus any with mail waiting
                binkpPullNow: {
                    desc: 'BinkP pull from all nodes now',
                    action: '@method:core/misc_scheduled_events.js:binkpPullNowScheduledEvent',
                },

                //  Rescans the file base with the file scanners (fileBase.scanning)
                //  and reports what it finds; it never moves or removes anything.
                //  Refuses to run until scanning is set up. Give it a schedule
                //  and/or args in your config.hjson, e.g.
                //  rescanFileBase: { schedule: 'at 5:00 am on Sun', args: [ { olderThanDays: 6 } ] }
                //  args: [ { areas, olderThanDays, maxFiles, dryRun } ]; see file-scanning.md
                rescanFileBase: {
                    desc: 'Rescan the file base for viruses (report only)',
                    action: '@method:core/file_base_rescan.js:rescanFileBaseScheduledEvent',
                },

                //
                //  Enable the following entry in your config.hjson to periodically create/update
                //  DESCRIPT.ION files for your file base
                //
                /*
                updateDescriptIonFiles : {
                    schedule    : 'on the last day of the week',
                    action      : '@method:core/file_base_list_export.js:updateFileBaseDescFilesScheduledEvent',
                }
                */
            },
        },

        logging: {
            rotatingFile: {
                //  set to 'disabled' or false to disable
                type: 'rotating-file',
                fileName: 'enigma-bbs.log',
                period: '1d',
                count: 3,
                level: 'debug',
            },

            //  Log every key a user presses -- passwords included -- at
            //  'trace' (rotatingFile.level must be 'trace' too). For chasing
            //  an input problem only: turn it off again and remove the log.
            traceUserKeyboardInput: false,

            //  :TODO: syslog - https://github.com/mcavage/node-bunyan-syslog
        },

        debug: {
            assertsEnabled: false,
        },

        statLog: {
            systemEvents: {
                loginHistoryMax: -1, //  set to -1 for forever
            },
        },
    };
};
