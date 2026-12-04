/* jslint node: true */
'use strict';

//  ENiGMA½
const { MenuModule } = require('./menu_module.js');
//  read on each use rather than captured, so tests can swap the config
const configModule = require('./config.js');
const Config = () => configModule.get();
const Events = require('./events.js');
const { getActiveConnections, AllConnections } = require('./client_connections.js');
const stringFormat = require('./string_format.js');

const { pipeToAnsi } = require('./color_codes.js');
const ansi = require('./ansi_term.js');
const SysopChat = require('./sysop_chat.js');
const Message = require('./message.js');
const User = require('./user.js');
const { InterruptType } = require('./user_interrupt_queue.js');
const {
    parseCommandTemplate,
    substituteArgv,
    sanitizeTokenValue,
    capCodePoints,
} = require('./command_template.js');

//  deps
const _ = require('lodash');
const async = require('async');
const { execFile } = require('child_process');
const moment = require('moment');

exports.moduleInfo = {
    name: 'Page Sysop',
    desc: 'Allow users to page the sysop for chat',
    author: 'NuSkooler',
    packageName: 'codes.l33t.enigma.page_sysop',
};

//  Per-user cooldown tracking (resets on process restart — intentional)
const pageCooldowns = new Map(); // userId -> timestamp (ms)

//  A page message is at most this many code points, whatever the theme's
//  maxLength allows to be typed.
const MaxPageMessageLength = 256;
const MaxPageUserNameLength = 128;
const MaxPageSessionIdLength = 128;

const PageAlertCommandTimeoutMs = 30 * 1000;
const PageAlertCommandMaxBuffer = 64 * 1024;
const MaxCachedPageAlertTemplates = 16;

//  sysopChat.pageAlertCommand state: templates parsed so far (and whether a
//  refused one has been logged), and whether a command is still running.
const pageAlertCommandState = {
    templates: new Map(), //  template -> { parsed, logged }
    running: null, //  the run in progress, if any
};

function getPageAlertTemplate(template) {
    let entry = pageAlertCommandState.templates.get(template);
    if (!entry) {
        if (pageAlertCommandState.templates.size >= MaxCachedPageAlertTemplates) {
            pageAlertCommandState.templates.clear();
        }
        entry = { parsed: parseCommandTemplate(template), logged: false };
        pageAlertCommandState.templates.set(template, entry);
    }
    return entry;
}

//
//  Run sysopChat.pageAlertCommand for a page. |page| is
//  { userName, nodeId, message, sessionId }. Never throws; |cb|, if given, is
//  called once with (err, result) when the command has finished, was refused
//  or was skipped -- tests use it.
//
//  The command never goes through a shell: the template is split into argv
//  first and each argument gets the tokens substituted on its own. The page's
//  details are also in ENIG_PAGE_USERNAME, ENIG_PAGE_MESSAGE, ENIG_PAGE_NODE
//  and ENIG_PAGE_SESSION, which is what a script should read.
//
function runPageAlertCommand(template, page, log, cb) {
    let called = false;
    const done = (err, result) => {
        if (cb && !called) {
            called = true;
            cb(err, result);
        }
    };

    //  the outcome when nothing is run; reported outside the try below
    let outcome;
    try {
        const entry = getPageAlertTemplate(template);
        if (!entry.parsed.argv) {
            if (!entry.logged) {
                entry.logged = true;
                const advice = entry.parsed.shellSyntax
                    ? ': point it at a script that reads ENIG_PAGE_USERNAME, ENIG_PAGE_MESSAGE, ENIG_PAGE_NODE and ENIG_PAGE_SESSION'
                    : '';
                log.error(
                    { pageAlertCommand: template, reason: entry.parsed.reason },
                    `sysopChat.pageAlertCommand will not be run: ${entry.parsed.reason}${advice}`
                );
            }
            outcome = { refused: entry.parsed.reason };
        } else if (pageAlertCommandState.running) {
            log.debug(
                { pageAlertCommand: template },
                'Previous sysop page alert command is still running; skipping'
            );
            outcome = { skipped: true };
        } else {
            startPageAlertCommand(template, entry.parsed.argv, page, log, done);
        }
    } catch (e) {
        //  the error's text can quote the arguments, and so the message
        log.warn(
            { pageAlertCommand: template, code: e.code, name: e.name },
            'Sysop page alert command could not be started'
        );
        log.debug({ error: e.message }, 'Sysop page alert command start error');
        outcome = { error: e };
    }

    if (outcome) {
        return outcome.error ? done(outcome.error) : done(null, outcome);
    }
}

function startPageAlertCommand(template, templateArgv, page, log, done) {
    const values = {
        userName: sanitizeTokenValue(page.userName, MaxPageUserNameLength),
        nodeId: sanitizeTokenValue(page.nodeId, 16),
        message: sanitizeTokenValue(page.message, MaxPageMessageLength),
        sessionId: sanitizeTokenValue(page.sessionId, MaxPageSessionIdLength),
    };

    const argv = substituteArgv(templateArgv, {
        userName: values.userName,
        //  a number still takes number format specs, e.g. {nodeId:03}
        nodeId: Number.isFinite(page.nodeId) ? page.nodeId : values.nodeId,
        message: values.message,
    });

    const env = Object.assign({}, process.env, {
        ENIG_PAGE_USERNAME: values.userName,
        ENIG_PAGE_MESSAGE: values.message,
        ENIG_PAGE_NODE: values.nodeId,
        ENIG_PAGE_SESSION: values.sessionId,
    });

    //  The guard is released when the program exits, not when execFile's
    //  callback runs: that waits for stdout/stderr to close, which a
    //  background process the program left behind can hold open.
    const run = {};
    const release = () => {
        if (pageAlertCommandState.running === run) {
            pageAlertCommandState.running = null;
        }
    };
    pageAlertCommandState.running = run;
    let child;
    try {
        child = execFile(
            argv[0],
            argv.slice(1),
            {
                env,
                windowsHide: true,
                timeout: PageAlertCommandTimeoutMs,
                killSignal: 'SIGKILL',
                maxBuffer: PageAlertCommandMaxBuffer,
            },
            (err, stdout, stderr) => {
                release(); //  also covers a program that never started
                if (err) {
                    //  the template is the sysop's; the arguments and
                    //  output may carry the user's message: debug only
                    log.warn(
                        {
                            pageAlertCommand: template,
                            code: err.code,
                            signal: err.signal,
                            killed: err.killed,
                        },
                        'Sysop page alert command failed'
                    );
                    log.debug(
                        { stderr: String(stderr || '').slice(0, 512) },
                        'Sysop page alert command output'
                    );
                }
                return done(err || null, { argv });
            }
        );
    } catch (e) {
        release();
        throw e;
    }

    child.once('exit', release);

    //  nothing is ever written to it: a program reading stdin gets EOF
    //  rather than waiting until the timeout
    if (child.stdin) {
        child.stdin.on('error', () => {});
        child.stdin.end();
    }
}

exports.runPageAlertCommand = runPageAlertCommand;
exports.MaxPageMessageLength = MaxPageMessageLength;

const FormIds = {
    main: 0,
    mailConfirm: 1,
};

const MciViewIds = {
    main: {
        message: 1, //  ET1 — optional page reason
        customRangeStart: 10,
    },
    mailConfirm: {
        confirm: 1, //  TM1 — yes/no hotkey prompt
    },
};

exports.getModule = class PageSysopModule extends MenuModule {
    constructor(options) {
        super(options);

        this.config = Object.assign({}, _.get(options, 'menuConfig.config'), {
            extraArgs: options.extraArgs,
        });

        this.menuMethods = {
            sendPage: (formData, _extraArgs, cb) => this.sendPage(formData, cb),
            confirmSendMail: (formData, _extraArgs, cb) =>
                this._confirmSendMail(formData, cb),
        };
    }

    initSequence() {
        //  MenuModule.enter() drains before calling us; see wfc.js.
        async.series(
            [callback => this.beforeArt(callback), callback => this._initMain(callback)],
            () => this.finishedLoading()
        );
    }

    _initMain(cb) {
        const cooldownMs =
            _.get(Config(), 'sysopChat.pageCooldownMinutes', 5) * 60 * 1000;
        const lastPage = pageCooldowns.get(this.client.user.userId);

        if (lastPage && Date.now() - lastPage < cooldownMs) {
            //  Rate limited — show art (or fallback text) then exit
            const remainingMinutes = Math.ceil(
                (cooldownMs - (Date.now() - lastPage)) / 60000
            );
            const fallback =
                this.config.rateLimitText ||
                `|08You may only page the sysop once every |15${remainingMinutes}|08 minute(s). Please try again later.|07`;
            return this._showArtAndExit(
                this.config.rateLimitArt || 'PAGESYPLM',
                fallback,
                cb
            );
        }

        //  Remove stale view controllers from any prior visit so
        //  displayArtAndPrepViewController reinitializes them cleanly.
        this.removeViewController('main');
        this.removeViewController('mailConfirm');

        //  Skip the message-input form entirely if no sysop is available —
        //  go straight to the "send as mail?" offer.
        if (!this._isSysopAvailable()) {
            this._pendingMessage = '';
            return this._offerSendAsMail(cb);
        }

        return async.series(
            [
                callback =>
                    this.displayArtAndPrepViewController(
                        'main',
                        FormIds.main,
                        { clearScreen: true },
                        callback
                    ),
                callback =>
                    this.validateMCIByViewIds(
                        'main',
                        [MciViewIds.main.message],
                        callback
                    ),
                callback => {
                    const inputView = this.getView('main', MciViewIds.main.message);
                    if (inputView) {
                        this.viewControllers.main.setFocus(inputView);
                    }
                    return callback(null);
                },
            ],
            cb
        );
    }

    _isSysopAvailable() {
        return getActiveConnections(AllConnections).some(
            c =>
                c.user.isAuthenticated() &&
                c.user.isGroupMember('sysops') &&
                c.user.isAvailable()
        );
    }

    _showArtAndExit(artSpec, fallbackText, cb) {
        //  the page form (if up) takes no more keys: one typed while the
        //  art loads, or the one ending the pause, would be echoed into
        //  ET1 over the art (#1138)
        this.removeViewController('main');

        this.displayAsset(artSpec, { clearScreen: true }, err => {
            if (err && fallbackText) {
                this.client.term.write(
                    ansi.resetScreen() + pipeToAnsi(fallbackText, this.client) + '\r\n',
                    false
                );
            }
            this.pausePrompt({ row: this.client.term.termHeight }, () =>
                this.prevMenu(cb)
            );
        });
    }

    sendPage(formData, cb) {
        const message = capCodePoints(
            String(_.get(formData, 'value.message', '') || '').trim(),
            MaxPageMessageLength
        );

        if (!this._isSysopAvailable()) {
            //  Sysop not available — stash the typed message and offer to send as mail
            this._pendingMessage = message;
            return this._offerSendAsMail(cb);
        }

        //  Create the pending session
        const sessionId = SysopChat.createSession(this.client, message);

        //  Record cooldown
        pageCooldowns.set(this.client.user.userId, Date.now());

        //  Emit system event
        Events.emit(Events.getSystemEvents().UserPagedSysop, {
            user: this.client.user,
            nodeId: this.client.node,
            sessionId,
            message,
        });

        this.client.log.info({ message }, `Sysop paged: "${message}"`);

        //  Notify all online sysops. Anyone at the WFC routes this by type
        //  rather than having it painted over their dashboard.
        this._notifySysops(sessionId, message);

        //  Show confirmation art then return
        return this._showArtAndExit(this.config.pageSentArt || 'PAGESYSPOK', {}, cb);
    }

    //  Show combined "not available + send as mail?" art (form 1).
    _offerSendAsMail(cb) {
        //  The sysop may have gone away while the page was typed: the page
        //  form must not stay attached under the offer, or it takes the
        //  keys too and one Enter submits both forms (#1138)
        this.removeViewController('main');

        return this.displayArtAndPrepViewController(
            'mailConfirm',
            FormIds.mailConfirm,
            { clearScreen: true },
            cb
        );
    }

    _confirmSendMail(formData, cb) {
        const choice = _.get(formData, 'value.confirm', 1);
        if (choice !== 0) {
            //  User declined — just exit
            return this.prevMenu(cb);
        }

        //  Build a Message pre-addressed to the sysop (userId 1). The To
        //  text is shown in the editor and checked by its validator, and is
        //  what the saved mail shows: by default it is the root user's actual
        //  username. A literal 'Sysop' there fails the To validator on a
        //  board with no such account.
        return this._getSysopUserName(sysopUserName => {
            //  left (hung up) while the name was looked up: go nowhere
            if (this.hasLeftMenu()) {
                return cb(null);
            }

            const subject = this.config.mailSubject || 'Page from {userName}';
            const body = this._pendingMessage || '';

            const msg = new Message({
                areaTag: Message.WellKnownAreaTags.Private,
                toUserName: sysopUserName,
                fromUserName: this.client.user.username,
                subject: stringFormat(subject, {
                    userName: this.client.user.username,
                }),
                message: body,
                modTimestamp: moment(),
            });
            msg.setLocalFromUserId(this.client.user.userId);
            msg.setLocalToUserId(User.RootUserID);

            const mailMenuName =
                this.config.mailMenuName || 'privateMailMenuCreateMessage';
            return this.gotoMenu(
                mailMenuName,
                {
                    extraArgs: {
                        messageAreaTag: Message.WellKnownAreaTags.Private,
                        toUserId: User.RootUserID,
                        message: msg,
                    },
                },
                cb
            );
        });
    }

    //  The name the "send as mail" To shows: config.sysopUserName when the
    //  sysop set one, else the root user's username ('Sysop' if that lookup
    //  fails). The mail goes to the root user either way (toUserId).
    _getSysopUserName(cb) {
        if (this.config.sysopUserName) {
            return cb(this.config.sysopUserName);
        }

        return User.getUserName(User.RootUserID, (err, userName) => {
            if (err || !userName) {
                this.client.log.warn(
                    { error: err ? err.message : 'empty username' },
                    'Could not look up the root user name for page sysop mail; using "Sysop"'
                );
                return cb('Sysop');
            }
            return cb(userName);
        });
    }

    _notifySysops(sessionId, message) {
        const user = this.client.user;
        const nodeId = this.client.node;

        const sysopClients = getActiveConnections(AllConnections).filter(
            c => c.user.isAuthenticated() && c.user.isGroupMember('sysops')
        );

        if (sysopClients.length === 0) {
            return;
        }

        const notifyFormat =
            this.config.notifyFormat ||
            '|10Page |07from |15{userName} |08(node {nodeId})|07\r\n' +
                '|07{message}\r\n' +
                '|08Visit WFC and press |07B|08 on the node to respond.|07';

        const notifyText = stringFormat(notifyFormat, {
            userName: user.username,
            nodeId,
            message: message || '(no message)',
            sessionId,
        });

        const pageAlert = _.get(Config(), 'sysopChat.pageAlert', 'bel');

        if (pageAlert === 'command') {
            const alertCmd = _.get(Config(), 'sysopChat.pageAlertCommand', '');
            if (alertCmd) {
                //  never throws: the sysop notifications below always go out
                runPageAlertCommand(
                    alertCmd,
                    {
                        userName: user.username,
                        nodeId,
                        message: message || '',
                        sessionId,
                    },
                    require('./logger.js').log
                );
            }
        }

        sysopClients.forEach(c => {
            //  BEL — only when pageAlert is 'bel' (default)
            if (pageAlert === 'bel') {
                c.term.rawWrite('\x07');
            }

            //  Queue unconditionally. A sysop at the WFC routes this by type
            //  -- SysopPage defaults to no sink there because the UserPagedSysop
            //  event already puts it in pendingPages -- so the old
            //  `instanceof WfcModule` exception is no longer needed here.
            c.interruptQueue.queueItem({
                type: InterruptType.SysopPage,
                from: {
                    userName: user.username,
                    userId: user.userId,
                    nodeId,
                },
                sessionId,
                text: notifyText,
                pause: true,
            });
        });
    }
};
