/* jslint node: true */
'use strict';

//  enigma-bbs
const MenuModule = require('./menu_module.js').MenuModule;
//  Late bound as in dropfile.js and message_area.js: configModule.get is
//  replaced by the Config bootstrapper, so capturing it here would freeze
//  whichever getter was installed at require time.
const configModule = require('./config.js');
const Config = (...args) => configModule.get(...args);
const stringFormat = require('./string_format.js');
const Errors = require('./enig_error.js').Errors;
const DownloadQueue = require('./download_queue.js');
const StatLog = require('./stat_log.js');
const FileEntry = require('./file_entry.js');
const {
    moveFileWithCollisionHandling,
    clampImplausibleFileTime,
    checkRecvFileName,
} = require('./file_util.js');
const Log = require('./logger.js').log;
const Events = require('./events.js');
const UploadTempDir = require('./upload_temp_dir.js');
const UserProps = require('./user_property.js');
const { filterHidden } = require('./file_base_visibility.js');
const UserTime = require('./user_time.js');
const SysProps = require('./system_property.js');
const { TelnetSocket } = require('telnet-socket');
const {
    isTelnetBasedClient,
    escapeIacs,
    createIacDeEscaper,
    applyTransportFlags,
} = require('./telnet_iac.js');
const {
    hasControlChar,
    parseDszLog,
    receivedFilesFromEntries,
    confirmReceivedFiles,
    buildProtocolEnv,
} = require('./dszlog.js');

//  deps
const async = require('async');
const _ = require('lodash');
const pty = require('node-pty');
const TempTmp = require('temptmp');
const paths = require('path');
const fs = require('graceful-fs');
const crypto = require('crypto');

//  some consts
const SYSTEM_EOL = require('os').EOL;
const TEMP_SUFFIX = 'enigtf-'; //  temp CWD/etc.

//  A protocol program that ignores the hangup sent when its caller
//  disconnects gets SIGKILL this much later, as an @execute does on timeout
//  (see event_scheduler.js)
const PROTOCOL_KILL_GRACE_MS = 5000;

//
//  When a protocol program fails while its caller is still connected, the
//  caller's side of the transfer may not know: a ZModem sender keeps
//  sending (#1403). Before the menu gets its input back the caller is sent
//  the abort sequence sz/rz and sexyz use -- eight CANs, then, on an ANSI
//  terminal, eight backspaces to move back over them should the terminal
//  not be in a transfer and show them (the next screen draws over them) --
//  and whatever still arrives is discarded until the line has been quiet
//  for ABORT_DRAIN_QUIET_MS, or ABORT_DRAIN_MAX_MS has passed whatever the
//  caller does. PETSCII and ATASCII terminals get the CANs alone: 0x08
//  means something else to them (on a Commodore it locks the case).
//
const TRANSFER_ABORT_CANS = Buffer.from('\x18\x18\x18\x18\x18\x18\x18\x18', 'binary');
const TRANSFER_ABORT_SEQUENCE = Buffer.concat([
    TRANSFER_ABORT_CANS,
    Buffer.from('\x08\x08\x08\x08\x08\x08\x08\x08', 'binary'),
]);
const ABORT_DRAIN_QUIET_MS = 1000;
const ABORT_DRAIN_MAX_MS = 30000;

//  Is |evt| (a ClientDisconnected) about |client|, whose session's
//  uniqueId was |uniqueId| when the watch began?
function isDisconnectOf(evt, client, uniqueId) {
    const evtClient = _.get(evt, 'client');
    return (
        evtClient === client ||
        (!_.isNil(uniqueId) && uniqueId === _.get(evtClient, 'session.uniqueId'))
    );
}

//  'SIGHUP' for 1, and so on; a number with no name stays a number
const signalName = signal =>
    _.findKey(require('os').constants.signals, n => n === signal) || signal;

//
//  A received file keeps the modification time its sender gave it, and the
//  sender controls that: a ZModem sender put 10 May 2446 there (#1129). An
//  implausible one -- before 1980, or more than a day ahead -- becomes the
//  time the file was received, before the upload module, the scanner or
//  anything else sees it. A plausible one is left alone. Never fails the
//  upload; see clampImplausibleFileTime() in file_util.js.
//
function clampReceivedFileTimes(filePaths, log, cb) {
    const now = new Date();
    async.each(
        filePaths || [],
        (filePath, next) => {
            clampImplausibleFileTime(filePath, { now, log }, () => next(null));
        },
        () => cb(null)
    );
}

/*
    Notes
    -----------------------------------------------------------------------------

    See core/config.js for external protocol configuration


    Resources
    -----------------------------------------------------------------------------

    ZModem
        * http://gallium.inria.fr/~doligez/zmodem/zmodem.txt
        * https://github.com/protomouse/synchronet/blob/master/src/sbbs3/zmodem.c

*/

exports.moduleInfo = {
    name: 'Transfer file',
    desc: 'Sends or receives a file(s)',
    author: 'NuSkooler',
};

exports.getModule = class TransferFileModule extends MenuModule {
    constructor(options) {
        super(options);

        this.config = this.menuConfig.config || {};

        //
        //  Most options can be set via extraArgs or the config block. Each key
        //  is resolved on its own: extraArgs wins when it defines that key,
        //  otherwise the config block applies. (extraArgs are routinely
        //  unrelated -- e.g. { command: 'D' } from a menu prompt -- or partial.)
        //
        const config = Config();
        const extraArgs = options.extraArgs || {};
        const pick = key => (_.isNil(extraArgs[key]) ? this.config[key] : extraArgs[key]);

        const protocol = pick('protocol');
        if (protocol) {
            this.protocolConfig = config.fileTransferProtocols[protocol];
        }

        this.direction = pick('direction');
        this.sendQueue = pick('sendQueue');
        this.recvDirectory = pick('recvDirectory');

        //
        //  A non-batch upload's file name, typed by the caller: the upload menu
        //  has checked it already, and it is checked again here, as it is
        //  passed to the protocol program. One that cannot be used fails the
        //  transfer (see prepAndBuildRecvArgs()) rather than make it a batch.
        //
        const recvFileName = pick('recvFileName');
        if (!_.isNil(recvFileName) && '' !== recvFileName) {
            const check = checkRecvFileName(recvFileName, this.recvDirectory);
            if (check.error) {
                this.recvFileNameError = check.error;
            } else {
                this.recvFileName = check.fileName;
            }
        }

        this.protocolConfig =
            this.protocolConfig || config.fileTransferProtocols.zmodem8kSz; //  try for *something*
        this.direction = this.direction || 'send';
        this.sendQueue = this.sendQueue || [];

        //  Ensure sendQueue is an array of objects that contain at least a 'path' member
        this.sendQueue = this.sendQueue.map(item => {
            if (_.isString(item)) {
                return { path: item };
            } else {
                return item;
            }
        });

        this.sentFileIds = [];

        //
        //  This transfer's own temp files. temptmp tracks paths by session
        //  ID, and cleanup() removes every path under that ID -- so a shared
        //  ID would have whichever transfer finishes first delete the others'
        //  temp files while they are still in use.
        //
        this.temptmp = TempTmp.createTrackedSession(
            `transfer_file_${crypto.randomUUID()}`
        );
    }

    isSending() {
        return 'send' === this.direction;
    }

    //
    //  The last look before anything is sent (#291): an entry a rescan marked
    //  infected after it was queued -- or after the queue was handed here --
    //  is dropped from the send queue. Nothing left is an error.
    //
    withholdHiddenEntries(cb) {
        const queued = this.sendQueue;
        try {
            this.sendQueue = filterHidden(this.client, queued);
        } catch (e) {
            //  can't tell what is infected: send nothing
            return cb(e);
        }

        if (this.sendQueue.length === queued.length) {
            return cb(null);
        }

        this.client.log.info(
            { fileIds: _.difference(queued, this.sendQueue).map(i => i.fileId) },
            'Not sending queued files; the entries are marked infected'
        );

        return cb(
            0 === this.sendQueue.length
                ? Errors.DoesNotExist('No files left to send')
                : null
        );
    }

    restorePipeAfterExternalProc() {
        if (!this.pipeRestored) {
            this.pipeRestored = true;

            this.client.restoreDataHandler();
        }
    }

    sendFiles(cb) {
        //  assume *sending* can always batch
        //  :TODO: Look into this further
        const allFiles = this.sendQueue.map(f => f.path);
        this.executeExternalProtocolHandlerForSend(allFiles, err => {
            if (err) {
                this.client.log.warn(
                    { files: allFiles, error: err.message },
                    'Error sending file(s)'
                );
            } else {
                const sentFiles = [];
                this.sendQueue.forEach(f => {
                    f.sent = true;
                    sentFiles.push(f.path);
                });

                this.client.log.info(
                    { sentFiles: sentFiles },
                    `User "${this.client.user.username}" downloaded ${sentFiles.length} file(s)`
                );
            }
            return cb(err);
        });
    }

    /*
    sendFiles(cb) {
        //  :TODO: built in/native protocol support

        if(this.protocolConfig.external.supportsBatch) {
            const allFiles = this.sendQueue.map(f => f.path);
            this.executeExternalProtocolHandlerForSend(allFiles, err => {
                if(err) {
                    this.client.log.warn( { files : allFiles, error : err.message }, 'Error sending file(s)' );
                } else {
                    const sentFiles = [];
                    this.sendQueue.forEach(f => {
                        f.sent = true;
                        sentFiles.push(f.path);

                    });

                    this.client.log.info( { sentFiles : sentFiles }, `Successfully sent ${sentFiles.length} file(s)` );
                }
                return cb(err);
            });
        } else {
            //  :TODO: we need to prompt between entries such that users can prepare their clients
            async.eachSeries(this.sendQueue, (queueItem, next) => {
                this.executeExternalProtocolHandlerForSend(queueItem.path, err => {
                    if(err) {
                        this.client.log.warn( { file : queueItem.path, error : err.message }, 'Error sending file' );
                    } else {
                        queueItem.sent = true;

                        this.client.log.info( { sentFile : queueItem.path }, 'Successfully sent file' );
                    }
                    return next(err);
                });
            }, err => {
                return cb(err);
            });
        }
    }
    */

    moveFileWithCollisionHandling(src, dst, cb) {
        //  Delegate to the shared util — same collision-rename semantics,
        //  but routes through safeMoveFile so CIFS/SMB targets that fail
        //  utimens with EPERM still get the file delivered via stream copy.
        return moveFileWithCollisionHandling(src, dst, cb);
    }

    recvFiles(cb) {
        //  every way out with files goes through here; see clampReceivedFileTimes()
        const done = err => {
            if (err) {
                return cb(err);
            }
            return clampReceivedFileTimes(this.recvFilePaths, this.client.log, cb);
        };

        this.executeExternalProtocolHandlerForRecv((err, exitInfo, dszLogText) => {
            if (err) {
                return this.salvageReceivedFiles(err, exitInfo, dszLogText, done);
            }

            if (_.isString(dszLogText)) {
                this.client.log.debug(
                    { dszLog: parseDszLog(dszLogText) },
                    'Protocol DSZLOG after a clean exit'
                );
            }

            this.recvFilePaths = [];

            if (this.recvFileName) {
                //
                //  file name specified - we expect a single file in |this.recvDirectory|
                //  by the name of |this.recvFileName|
                //
                const recvFullPath = paths.join(this.recvDirectory, this.recvFileName);
                fs.stat(recvFullPath, (err, stats) => {
                    if (err) {
                        return done(err);
                    }

                    if (!stats.isFile()) {
                        return done(
                            Errors.Invalid('Expected file entry in recv directory')
                        );
                    }

                    this.recvFilePaths.push(recvFullPath);
                    return done(null);
                });
            } else {
                //
                //  Blind Upload (recv): files in |this.recvDirectory| should be named appropriately already
                //
                fs.readdir(this.recvDirectory, (err, files) => {
                    if (err) {
                        return done(err);
                    }

                    //  stat each to grab files only; lstat, so a link is not
                    //  taken for the file it points to (the DSZLOG path checks
                    //  the same way)
                    async.each(
                        files,
                        (fileName, nextFile) => {
                            const recvFullPath = paths.join(this.recvDirectory, fileName);

                            fs.lstat(recvFullPath, (err, stats) => {
                                if (err) {
                                    this.client.log.warn('Failed to stat file', {
                                        path: recvFullPath,
                                    });
                                    return nextFile(null); //  just try the next one
                                }

                                if (stats.isFile()) {
                                    this.recvFilePaths.push(recvFullPath);
                                }

                                return nextFile(null);
                            });
                        },
                        () => {
                            return done(null);
                        }
                    );
                });
            }
        });
    }

    //
    //  The protocol program exited non-zero. That covers the whole session,
    //  not each file: a sender that botches the end of a batch -- VTX's YModem
    //  sends CAN where the end-of-batch block belongs (#914) -- fails the run
    //  after every file has been received and saved. If the protocol wrote a
    //  DSZLOG, keep the files it confirms, and only those: anything else in
    //  |recvDirectory| may be a partial file. See core/dszlog.js.
    //
    //  The names in the log are the sender's, written unescaped, so a name
    //  with a newline in it can forge a line. Nothing is kept from a log with
    //  a line that does not parse, or from a receive directory holding a name
    //  with a control character in it.
    //
    salvageReceivedFiles(err, exitInfo, dszLogText, cb) {
        if (!_.isString(dszLogText) || 'EBADEXIT' !== err.reasonCode) {
            return cb(err);
        }

        const logInfo = {
            cmd: exitInfo && exitInfo.cmd,
            exitCode: exitInfo && exitInfo.exitCode,
            signal: exitInfo && exitInfo.signal,
        };

        const { entries, malformed } = parseDszLog(dszLogText);
        if (malformed.length > 0) {
            this.client.log.warn(
                Object.assign(logInfo, { malformed }),
                'Protocol failed and its DSZLOG has lines that do not parse; not trusting it'
            );
            return cb(err);
        }

        fs.readdir(this.recvDirectory, (readErr, dirNames) => {
            if (readErr) {
                this.client.log.warn(
                    Object.assign(logInfo, { error: readErr.message }),
                    'Protocol failed and its receive directory cannot be read'
                );
                return cb(err);
            }

            const suspectNames = dirNames.filter(hasControlChar);
            if (suspectNames.length > 0) {
                this.client.log.warn(
                    Object.assign(logInfo, { suspectNames }),
                    'Protocol failed and a received file name has control characters; not trusting its DSZLOG'
                );
                return cb(err);
            }

            const { received, rejected } = receivedFilesFromEntries(
                entries,
                this.recvDirectory
            );

            //  non-batch: the one file we asked for, or nothing
            let candidates = received;
            if (this.recvFileName) {
                const expectedPath = paths.resolve(this.recvDirectory, this.recvFileName);
                candidates = received.filter(c => c.path === expectedPath);
            }

            confirmReceivedFiles(candidates, (_err, result) => {
                logInfo.notConfirmed = rejected.concat(result.rejected);

                if (0 === result.confirmed.length) {
                    this.client.log.warn(
                        Object.assign(logInfo, { dszLog: entries }),
                        'Protocol failed and its DSZLOG confirms no received files'
                    );
                    return cb(err);
                }

                this.recvFilePaths = result.confirmed;

                this.client.log.warn(
                    Object.assign(logInfo, { files: result.confirmed }),
                    `Protocol ${
                        logInfo.signal
                            ? `was killed by ${signalName(logInfo.signal)}`
                            : `exited with code ${logInfo.exitCode}`
                    }, but its DSZLOG confirms ${result.confirmed.length} file(s) received; keeping them`
                );
                return cb(null);
            });
        });
    }

    //
    //  A per-transfer DSZLOG for protocols that declare |dszLog|. Its own
    //  tracked temptmp session, so it is removed as soon as it has been read.
    //  Calls back (null, { path, session }), or (null, null) if there is to
    //  be no log; failing to make one only costs the salvage, so it never
    //  fails the transfer.
    //
    createDszLog(cb) {
        if (!this.protocolConfig.external.dszLog) {
            return cb(null, null);
        }

        const session = TempTmp.createTrackedSession(
            `transfer_file_dszlog_${crypto.randomUUID()}`
        );
        session.open({ prefix: TEMP_SUFFIX, suffix: '.dszlog' }, (err, tempFileInfo) => {
            if (err) {
                this.client.log.warn(
                    { error: err.message },
                    'Failed to create DSZLOG; continuing without it'
                );
                session.cleanup();
                return cb(null, null);
            }

            fs.close(tempFileInfo.fd, () => {
                return cb(null, { path: tempFileInfo.path, session });
            });
        });
    }

    //  Read and remove a DSZLOG. Calls back with its text, or null.
    consumeDszLog(dszLog, cb) {
        if (!dszLog) {
            return cb(null);
        }

        fs.readFile(dszLog.path, 'utf8', (err, text) => {
            if (err) {
                this.client.log.warn(
                    { path: dszLog.path, error: err.message },
                    'Failed to read DSZLOG'
                );
            }

            dszLog.session.cleanup();
            return cb(err ? null : text);
        });
    }

    pathWithTerminatingSeparator(path) {
        if (path && paths.sep !== path.charAt(path.length - 1)) {
            path = path + paths.sep;
        }
        return path;
    }

    prepAndBuildSendArgs(filePaths, cb) {
        const externalArgs = this.protocolConfig.external['sendArgs'];
        const temptmp = this.temptmp;

        async.waterfall(
            [
                function getTempFileListPath(callback) {
                    const hasFileList = externalArgs.find(
                        ea => ea.indexOf('{fileListPath}') > -1
                    );
                    if (!hasFileList) {
                        return callback(null, null);
                    }

                    temptmp.open(
                        { prefix: TEMP_SUFFIX, suffix: '.txt' },
                        (err, tempFileInfo) => {
                            if (err) {
                                return callback(err); //  failed to create it
                            }

                            fs.write(tempFileInfo.fd, filePaths.join(SYSTEM_EOL), err => {
                                if (err) {
                                    return callback(err);
                                }
                                fs.close(tempFileInfo.fd, err => {
                                    return callback(err, tempFileInfo.path);
                                });
                            });
                        }
                    );
                },
                function createArgs(tempFileListPath, callback) {
                    //  initial args: ignore {filePaths} as we must break that into it's own sep array items
                    const args = externalArgs.map(arg => {
                        return '{filePaths}' === arg
                            ? arg
                            : stringFormat(arg, {
                                  fileListPath: tempFileListPath || '',
                              });
                    });

                    const filePathsPos = args.indexOf('{filePaths}');
                    if (filePathsPos > -1) {
                        //  replace {filePaths} with 0:n individual entries in |args|
                        args.splice.apply(args, [filePathsPos, 1].concat(filePaths));
                    }

                    return callback(null, args);
                },
            ],
            (err, args) => {
                return cb(err, args);
            }
        );
    }

    prepAndBuildRecvArgs(cb) {
        if (this.recvFileNameError) {
            return cb(this.recvFileNameError);
        }

        const argsKey = this.recvFileName ? 'recvArgsNonBatch' : 'recvArgs';
        const externalArgs = this.protocolConfig.external[argsKey];
        const args = externalArgs.map(arg =>
            stringFormat(arg, {
                uploadDir: this.recvDirectory,
                fileName: this.recvFileName || '',
            })
        );

        return cb(null, args);
    }

    //
    //  |options.env|: the environment for the protocol program; node-pty's
    //  default (process.env) if absent.
    //
    //  Calls back (err, { cmd, exitCode, signal }).
    //
    executeExternalProtocolHandler(args, options, cb) {
        if (!cb && 'function' === typeof options) {
            cb = options;
            options = {};
        }

        const external = this.protocolConfig.external;
        const cmd = external[`${this.direction}Cmd`];

        //  support for handlers that need IACs taken care of over Telnet/etc.
        const configProcessIACs = external.processIACs || external.escapeTelnet; //  deprecated name

        if (!this.client || typeof this.client !== 'object') {
            Log.warn('Invalid client object in file transfer');
            return cb(new Error('Invalid client object'));
        }

        //
        //  Only Telnet-based transports (Telnet, WebSocket) escape IACs; over SSH
        //  0xFF is ordinary data and touching it corrupts the stream. The transforms
        //  themselves live in telnet_iac.js so they can be unit tested -- nothing
        //  here is reachable from a test, since this method spawns a pty.
        //
        const isTelnetBased = isTelnetBasedClient(this.client);
        //  coerced: the SEXYZ protocols configure neither flag, and an undefined
        //  here drops the field out of the diagnostic log entirely rather than
        //  recording it as false
        const processIACs = !!(configProcessIACs && isTelnetBased);

        //
        //  Stateful by necessity: an escaped pair can straddle two chunks, and the
        //  de-escaper holds the undecided byte until the next one arrives. The
        //  previous inline version searched each chunk on its own and let split
        //  pairs through doubled, which is what broke large transfers.
        //
        const iacDeEscaper = processIACs ? createIacDeEscaper() : null;

        //
        //  Handlers that do their own Telnet framing -- sexyz -- take the
        //  transport from their arguments, and the shipped lists say `-telnet`
        //  for everyone. Correct it to match how this caller actually connected,
        //  or an SSH transfer never starts. See telnet_iac.js.
        //
        const originalArgs = args;
        args = applyTransportFlags(args, isTelnetBased);
        if (args !== originalArgs) {
            this.client.log.debug(
                { from: originalArgs, to: args, isTelnetBased },
                'Adjusted transfer protocol transport flag'
            );
        }

        this.client.log.debug(
            {
                cmd: cmd,
                args: args,
                tempDir: this.recvDirectory,
                direction: this.direction,
                processIACs: processIACs,
                isTelnetBased: isTelnetBased,
                clientType: this.client.constructor.name,
                hasTelnetSocket: this.client.socket instanceof TelnetSocket,
                hasBannerMethod: typeof this.client.banner === 'function',
            },
            'Executing external protocol'
        );

        const spawnOpts = {
            cols: this.client.term.termWidth,
            rows: this.client.term.termHeight,
            cwd: this.recvDirectory,
            encoding: null, //  don't bork our data!
        };

        if (options.env) {
            spawnOpts.env = options.env;
        }

        //
        //  The caller may have hung up while the transfer was being set up.
        //  Their ClientDisconnected has already been and gone, so nothing
        //  would ever kill a program started now.
        //
        //  Called back on a later tick, as every other outcome is: a caller
        //  may run the whole rest of the transfer from this callback, and
        //  must not find itself still inside whatever try it called us from.
        //
        if (this.client.clientEnded) {
            return setImmediate(() =>
                cb(
                    Errors.UnexpectedState(
                        'Caller disconnected before the transfer started',
                        'EDISCONNECTED'
                    )
                )
            );
        }

        const externalProc = pty.spawn(cmd, args, spawnOpts);
        const hangupWatch = this.killProtocolOnHangup(externalProc, cmd);

        let dataHits = 0;
        const updateActivity = () => {
            if (0 === dataHits++ % 4) {
                this.client.explicitActivityTimeUpdate();
            }
        };

        this.client.setTemporaryDirectDataHandler(data => {
            updateActivity();

            //  needed for things like sz/rz
            if (iacDeEscaper) {
                const deEscaped = iacDeEscaper.transform(data);
                if (deEscaped.length) {
                    externalProc.write(deEscaped);
                }
            } else {
                externalProc.write(data);
            }
        });

        externalProc.onData(data => {
            //  nobody is there to read it
            if (hangupWatch.hungUp) {
                return;
            }

            updateActivity();

            //  needed for things like sz/rz
            this.client.term.passThroughWrite(processIACs ? escapeIacs(data) : data);
        });

        externalProc.onExit(exitEvent => {
            const { exitCode, signal } = exitEvent;
            hangupWatch.stop();

            //
            //  A still-pending IAC means the client's stream ended mid-sequence: a
            //  lone 0xFF is either half of an escaped pair or the start of a
            //  command, so it is never a complete message on its own. The byte is
            //  of no use to a process that has already exited, but it is worth
            //  recording -- it points at a truncated transfer rather than a clean one.
            //
            if (iacDeEscaper && iacDeEscaper.hasPendingIac) {
                iacDeEscaper.flush();
                this.client.log.debug(
                    { cmd: cmd },
                    'Transfer stream ended on an incomplete IAC sequence'
                );
            }

            this.client.log.debug(
                { cmd: cmd, args: args, exitCode, signal },
                'Process exited'
            );

            externalProc.removeAllListeners();

            //
            //  node-pty reports a process ended by a signal as exitCode 0 plus
            //  the signal's number. That is not a clean exit: a program killed
            //  mid-transfer -- by us on a hangup, or by anyone else -- must not
            //  mark its files sent, nor credit whatever partial files are in
            //  the receive directory. Same reason code as a non-zero exit, so a
            //  receive still keeps what its DSZLOG confirms.
            //
            //  lrzsz catches the hangup and exits 129 instead: either way it is
            //  noted that the caller had gone.
            //
            let reason = null;
            if (signal) {
                reason = `Process killed by ${signalName(signal)}`;
            } else if (exitCode) {
                reason = `Process exited with exit code ${exitCode}`;
            }

            let err = null;
            if (reason) {
                if (hangupWatch.hungUp) {
                    reason += ' after the caller disconnected';
                }
                err = Errors.ExternalProcess(reason, 'EBADEXIT');
            }

            const exitInfo = { cmd, exitCode, signal };

            //  node-pty often reports the exit from inside its native callback,
            //  where Node drops an exception (DEP0168) rather than raising it:
            //  one thrown by |cb| or what it calls would vanish, and the caller
            //  would never hear back. Report the exit from a fresh turn instead.
            setImmediate(() => {
                //
                //  A failure the caller is still connected for: their side may
                //  still be sending, so the menu does not get its input back --
                //  and nothing that follows gets to take it over -- until that
                //  has stopped. See drainCallerAfterFailedTransfer().
                //
                const callerConnected = !hangupWatch.hungUp && !this.client.clientEnded;
                if (err && callerConnected && !this.pipeRestored) {
                    return this.drainCallerAfterFailedTransfer(cmd, reason, () =>
                        cb(err, exitInfo)
                    );
                }

                this.restorePipeAfterExternalProc();
                return cb(err, exitInfo);
            });
        });
    }

    //
    //  The protocol program has failed, but the caller has not hung up. Their
    //  side of the transfer may not know (#1403): an uploading ZModem sender
    //  keeps sending, and with the normal data handler back that goes to the
    //  menu as typed keys -- or, over Telnet and WebSocket, ends the session
    //  as soon as one piece is bigger than telnet-socket will buffer.
    //
    //  So tell the caller's side the transfer is over, with the abort
    //  sequence sz/rz and sexyz use, and keep the connection in passthrough,
    //  throwing input away, until it has been quiet for a while (or the cap
    //  is reached, so a caller who never stops cannot hold the node here).
    //  Then restore the normal data handler and call back -- only then, so
    //  whatever runs next does not install its own handler only to have it
    //  replaced. A hang-up ends the drain at once.
    //
    //  |abortDrainQuietMs| and |abortDrainMaxMs| on the module override the
    //  defaults; they are for tests.
    //
    drainCallerAfterFailedTransfer(cmd, reason, cb) {
        const client = this.client;
        const quietMs = this.abortDrainQuietMs || ABORT_DRAIN_QUIET_MS;
        const maxMs = this.abortDrainMaxMs || ABORT_DRAIN_MAX_MS;
        const disconnectEvent = Events.getSystemEvents().ClientDisconnected;
        const uniqueId = _.get(client, 'session.uniqueId');
        const startedAt = Date.now();

        let lastInputAt = startedAt;
        let discardedBytes = 0;
        let quietTimer = null;
        let capTimer = null;
        let finished = false;

        const finish = how => {
            if (finished) {
                return;
            }
            finished = true;

            clearTimeout(quietTimer);
            clearTimeout(capTimer);
            Events.removeListener(disconnectEvent, onDisconnect);

            client.log.debug(
                {
                    cmd,
                    discardedBytes,
                    durationMs: Date.now() - startedAt,
                    capReached: 'cap' === how,
                    hungUp: 'hangup' === how,
                },
                'Finished discarding input after a failed transfer'
            );

            this.restorePipeAfterExternalProc();
            return cb();
        };

        const onDisconnect = evt => {
            if (isDisconnectOf(evt, client, uniqueId)) {
                return finish('hangup');
            }
        };

        //  re-armed for whatever is left of the quiet period, rather than
        //  restarted on every piece of input
        const armQuietTimer = delayMs => {
            quietTimer = setTimeout(() => {
                const sinceInput = Date.now() - lastInputAt;
                if (sinceInput >= quietMs) {
                    return finish('quiet');
                }
                return armQuietTimer(quietMs - sinceInput);
            }, delayMs);
            quietTimer.unref();
        };

        client.log.debug(
            { cmd, reason, quietMs, maxMs },
            'Transfer failed with the caller connected; aborting their side and discarding input'
        );

        Events.on(disconnectEvent, onDisconnect);

        //  passthrough stays on: telnet-socket neither parses nor buffers this
        client.setTemporaryDirectDataHandler(data => {
            lastInputAt = Date.now();
            discardedBytes += data.length;
        });

        //  no 0xFF in it, so the same over Telnet with or without IAC escaping
        const isAnsi = 'ansi' === _.get(client, 'term.emulation.name', 'ansi');
        client.term.passThroughWrite(
            isAnsi ? TRANSFER_ABORT_SEQUENCE : TRANSFER_ABORT_CANS
        );

        armQuietTimer(quietMs);
        capTimer = setTimeout(() => finish('cap'), maxMs);
        capTimer.unref();
    }

    //
    //  Kill |externalProc| if this caller hangs up while it runs: otherwise a
    //  protocol program keeps going until its own timeout, which can be long,
    //  writing to nobody -- and an upload's receive directory waits for it.
    //  A program that ignores the hangup gets SIGKILL after a grace period.
    //
    //  ClientDisconnected rather than the client's own 'end' or 'close':
    //  removeClient() raises it exactly once for every disconnect, whatever
    //  the transport or the cause (including a kick or a shutdown, which do
    //  not wait on the socket), whereas the transports emit 'end' and 'close'
    //  differently. It is the same event door.js kills a door on.
    //
    //  Every node's hang-up raises it, so this listens -- with on(), not
    //  once() -- until the program exits, ignoring other callers.
    //
    //  Returns { hungUp, stop() }. stop() must be called when the program
    //  exits; it removes the listener and any pending SIGKILL.
    //
    killProtocolOnHangup(externalProc, cmd) {
        const disconnectEvent = Events.getSystemEvents().ClientDisconnected;
        const client = this.client;
        const uniqueId = _.get(client, 'session.uniqueId');
        const graceMs = this.protocolKillGraceMs || PROTOCOL_KILL_GRACE_MS;
        let killTimer = null;

        const watch = {
            hungUp: false,
            stop: () => {
                Events.removeListener(disconnectEvent, onDisconnect);
                if (killTimer) {
                    clearTimeout(killTimer);
                    killTimer = null;
                }
            },
        };

        const onDisconnect = evt => {
            if (!isDisconnectOf(evt, client, uniqueId)) {
                return;
            }

            Events.removeListener(disconnectEvent, onDisconnect);
            watch.hungUp = true;
            this.callerHungUp = true;

            client.log.info(
                { cmd, pid: externalProc.pid },
                'Caller disconnected during a transfer; killing the protocol program'
            );

            //  SIGHUP; on Windows, node-pty's agent ends the process outright
            externalProc.kill();

            //
            //  No escalation on Windows: node-pty throws for any signal there
            //  ("Signals not supported on windows."), possibly later rather
            //  than from the call, so it cannot be caught here -- and the
            //  kill() above has already done the job.
            //
            if ('win32' === process.platform) {
                return;
            }

            killTimer = setTimeout(() => {
                killTimer = null;
                client.log.warn(
                    { cmd, pid: externalProc.pid, graceMs },
                    'Protocol program ignored the hangup; sending SIGKILL'
                );
                externalProc.kill('SIGKILL');
            }, graceMs);
            killTimer.unref();
        };

        Events.on(disconnectEvent, onDisconnect);
        return watch;
    }

    executeExternalProtocolHandlerForSend(filePaths, cb) {
        if (!Array.isArray(filePaths)) {
            filePaths = [filePaths];
        }

        this.prepAndBuildSendArgs(filePaths, (err, args) => {
            if (err) {
                return cb(err);
            }

            this.executeExternalProtocolHandler(args, err => {
                return cb(err);
            });
        });
    }

    //
    //  Calls back (err, exitInfo, dszLogText); |dszLogText| is null unless the
    //  protocol declares |dszLog| and its log could be read.
    //
    executeExternalProtocolHandlerForRecv(cb) {
        this.prepAndBuildRecvArgs((err, args) => {
            if (err) {
                return cb(err);
            }

            this.createDszLog((err, dszLog) => {
                const options = dszLog
                    ? { env: buildProtocolEnv(process.env, dszLog.path) }
                    : {};

                //
                //  A protocol program that cannot be spawned at all throws
                //  (node-pty). We are inside an async callback here, so a
                //  rethrow would skip the caller's try/catch -- and with it the
                //  free time release -- and land in the process-level handler.
                //  Hand it back as an ordinary transfer error instead, without
                //  the log left behind.
                //
                try {
                    this.executeExternalProtocolHandler(
                        args,
                        options,
                        (err, exitInfo) => {
                            this.consumeDszLog(dszLog, dszLogText => {
                                return cb(err, exitInfo, dszLogText);
                            });
                        }
                    );
                } catch (e) {
                    if (dszLog) {
                        dszLog.session.cleanup();
                    }
                    return cb(e);
                }
            });
        });
    }

    getMenuResult() {
        if (this.isSending()) {
            return { sentFileIds: this.sentFileIds };
        } else {
            return { recvFilePaths: this.recvFilePaths };
        }
    }

    //
    //  An upload costs the caller nothing from their daily time budget.
    //
    //  Every package in the prior art survey either makes uploads free or
    //  credits them back while charging downloads; Synchronet inverts its own
    //  flag name so that free is the default. The caller is doing the board a
    //  favour, and charging them for it is the one thing nobody does.
    //
    //  The depth is released on the error path too: leaving it raised would
    //  make the rest of the session free.
    //
    recvFilesFreeOfCharge(cb) {
        this.client.beginFreeTime();

        //
        //  Released exactly once, however recvFiles() ends -- including if it
        //  throws before it ever calls back, which it can:
        //  prepAndBuildRecvArgs() maps over protocolConfig.external.recvArgs
        //  or recvArgsNonBatch, and a protocol defines only the one it is
        //  capable of. The protocol *selector* filters on exactly that, so
        //  the normal upload path cannot pair them wrongly; a menu that sets
        //  |protocol| or |recvFileName| in config, bypassing the selector,
        //  can.
        //
        //  Cheap either way, and the consequence of getting it wrong is not:
        //  a depth left raised bills the rest of the session nothing.
        //
        //  Once, because a protocol handler that called back twice would
        //  otherwise release a free-time depth belonging to whatever wrapped
        //  this.
        //
        let released = false;
        const release = () => {
            if (!released) {
                released = true;
                this.client.endFreeTime();
            }
        };

        try {
            this.recvFiles(err => {
                release();
                return cb(err);
            });
        } catch (e) {
            release();
            throw e;
        }
    }

    //
    //  Total bytes queued for sending. Items from the download queue carry
    //  |byteSize|; anything else is a path we have to stat, the same
    //  fallback updateSendStats() uses.
    //
    sendQueueByteSize(cb) {
        let totalBytes = 0;

        async.each(
            this.sendQueue,
            (queueItem, next) => {
                if (_.isNumber(queueItem.byteSize)) {
                    totalBytes += queueItem.byteSize;
                    return next(null);
                }

                fs.stat(queueItem.path, (err, stats) => {
                    if (!err) {
                        totalBytes += stats.size;
                    }
                    return next(null);
                });
            },
            () => {
                return cb(totalBytes);
            }
        );
    }

    //
    //  Refuse a download the caller cannot finish in the time they have
    //  left today. Calls back with Errors.AccessDenied to abort, or null to
    //  proceed.
    //
    //  Forgiving by construction: an unlimited or exempt user is never
    //  checked, the assumed rate is optimistic so the estimate under-states
    //  the time, and a queue we cannot size at all goes through.
    //
    checkSendTimeRemaining(cb) {
        const timeLeft = UserTime.getTimeLeftMinutes(this.client);
        if (null === timeLeft) {
            return cb(null); //  nothing is metered for this user
        }

        const cps = parseInt(_.get(Config(), 'fileBase.estimatedTransferCps'), 10);
        if (isNaN(cps) || cps <= 0) {
            return cb(null); //  check disabled
        }

        this.sendQueueByteSize(totalBytes => {
            //  a queue we could not size at all comes back as 0 bytes, which
            //  costs 0 minutes and is therefore allowed -- deliberately
            const needMinutes = Math.ceil(totalBytes / cps / 60);
            if (needMinutes <= timeLeft) {
                return cb(null);
            }

            this.client.log.info(
                { totalBytes, needMinutes, timeLeft },
                'Not enough time remaining to start download'
            );

            this.client.term.write(
                `\nThis download needs about ${needMinutes} minute(s) and you have ${timeLeft}.\n` +
                    `Try again tomorrow, or download fewer files.\n`
            );

            return this.pausePrompt(() => {
                return cb(Errors.AccessDenied('Not enough time remaining to download'));
            });
        });
    }

    updateSendStats(cb) {
        let downloadBytes = 0;
        let downloadCount = 0;
        let fileIds = [];

        async.each(
            this.sendQueue,
            (queueItem, next) => {
                if (!queueItem.sent) {
                    return next(null);
                }

                if (queueItem.fileId) {
                    fileIds.push(queueItem.fileId);
                }

                if (_.isNumber(queueItem.byteSize)) {
                    downloadCount += 1;
                    downloadBytes += queueItem.byteSize;
                    return next(null);
                }

                //  we just have a path - figure it out
                fs.stat(queueItem.path, (err, stats) => {
                    if (err) {
                        this.client.log.warn(
                            { error: err.message, path: queueItem.path },
                            'File stat failed'
                        );
                    } else {
                        downloadCount += 1;
                        downloadBytes += stats.size;
                    }

                    return next(null);
                });
            },
            () => {
                //  All stats/meta currently updated via fire & forget - if this is ever a issue, we can wait for callbacks
                StatLog.incrementUserStat(
                    this.client.user,
                    UserProps.FileDlTotalCount,
                    downloadCount
                );
                StatLog.incrementUserStat(
                    this.client.user,
                    UserProps.FileDlTotalBytes,
                    downloadBytes
                );

                StatLog.updateUserUlDlRatio(this.client.user);

                StatLog.incrementSystemStat(SysProps.FileDlTotalCount, downloadCount);
                StatLog.incrementSystemStat(SysProps.FileDlTotalBytes, downloadBytes);

                fileIds.forEach(fileId => {
                    FileEntry.incrementAndPersistMetaValue(fileId, 'dl_count', 1);
                });

                return cb(null);
            }
        );
    }

    updateRecvStats(cb) {
        let uploadBytes = 0;
        let uploadCount = 0;

        async.each(
            this.recvFilePaths,
            (filePath, next) => {
                //  we just have a path - figure it out
                fs.stat(filePath, (err, stats) => {
                    if (err) {
                        this.client.log.warn(
                            { error: err.message, path: filePath },
                            'File stat failed'
                        );
                    } else {
                        uploadCount += 1;
                        uploadBytes += stats.size;
                    }

                    return next(null);
                });
            },
            () => {
                StatLog.incrementUserStat(
                    this.client.user,
                    UserProps.FileUlTotalCount,
                    uploadCount
                );
                StatLog.incrementUserStat(
                    this.client.user,
                    UserProps.FileUlTotalBytes,
                    uploadBytes
                );

                StatLog.updateUserUlDlRatio(this.client.user);

                StatLog.incrementSystemStat(SysProps.FileUlTotalCount, uploadCount);
                StatLog.incrementSystemStat(SysProps.FileUlTotalBytes, uploadBytes);

                return cb(null);
            }
        );
    }

    cleanupTempFiles() {
        this.temptmp.cleanup(paths => {
            Log.debug(
                { paths: paths, sessionId: this.temptmp.sessionId },
                'Temporary files cleaned up'
            );
        });
    }

    initSequence() {
        const self = this;

        //  :TODO: break this up to send|recv

        async.series(
            [
                function validateConfig(callback) {
                    if (self.isSending()) {
                        if (!Array.isArray(self.sendQueue)) {
                            self.sendQueue = [self.sendQueue];
                        }
                    }

                    return callback(null);
                },
                function withholdHiddenEntries(callback) {
                    if (!self.isSending()) {
                        return callback(null);
                    }
                    return self.withholdHiddenEntries(callback);
                },
                function validateTimeRemaining(callback) {
                    //
                    //  Refuse to *start* a download the caller has no time to
                    //  finish, rather than letting the time-up kick sever it
                    //  mid-flight and leave them a partial file and nothing to
                    //  show for the minutes. PCBoard and Maximus both do this;
                    //  Wildcat!, which does not, documents the complaints.
                    //
                    //  Uploads are never checked: they do not cost time.
                    //
                    if (!self.isSending()) {
                        return callback(null);
                    }

                    return self.checkSendTimeRemaining(callback);
                },
                function transferFiles(callback) {
                    if (self.isSending()) {
                        self.sendFiles(err => {
                            if (err) {
                                return callback(err);
                            }

                            const sentFileIds = [];
                            self.sendQueue.forEach(queueItem => {
                                if (queueItem.sent && queueItem.fileId) {
                                    sentFileIds.push(queueItem.fileId);
                                }
                            });

                            if (sentFileIds.length > 0) {
                                //  remove items we sent from the D/L queue
                                const dlQueue = new DownloadQueue(self.client);
                                const dlFileEntries = dlQueue.removeItems(sentFileIds);

                                //  fire event for downloaded entries
                                Events.emit(Events.getSystemEvents().UserDownload, {
                                    user: self.client.user,
                                    files: dlFileEntries,
                                });

                                self.sentFileIds = sentFileIds;
                            }

                            return callback(null);
                        });
                    } else {
                        //  an upload's receive directory stays put until this is done,
                        //  even if the caller disconnects
                        UploadTempDir.transferStarted(self.client, self.recvDirectory);
                        self.recvFilesFreeOfCharge(err => {
                            return callback(err);
                        });
                    }
                },
                function updateUserAndSystemStats(callback) {
                    if (self.isSending()) {
                        //  a download cut off by a hang-up fails above, and
                        //  never gets here
                        return self.updateSendStats(callback);
                    }

                    //
                    //  A caller who hung up during an upload is never
                    //  credited for it, even for files its DSZLOG confirms:
                    //  the upload module that would add them to the file
                    //  base never runs, and the receive directory is removed
                    //  with them in it.
                    //
                    if (self.callerHungUp || self.client.clientEnded) {
                        self.client.log.info(
                            { files: self.recvFilePaths },
                            'Caller disconnected during the upload; not crediting it'
                        );
                        return callback(null);
                    }

                    return self.updateRecvStats(callback);
                },
            ],
            err => {
                if (err) {
                    self.client.log.warn({ error: err.message }, 'File transfer error');
                }

                //  even when the transfer failed, so nothing is left behind
                self.cleanupTempFiles();
                UploadTempDir.transferFinished(self.client, self.recvDirectory);

                return self.prevMenu();
            }
        );
    }
};
