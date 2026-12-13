/* jslint node: true */
'use strict';

//
//  QWK network node (#32): exchanges mail with one or more QWK network hubs,
//  such as DOVE-Net's Vertrauen, through two directories. Moving the packets
//  between those directories and the hub is left to a transport outside
//  this module (an FTP script, say), as BinkP once was for FTN.
//
//  - Import: a hub's packet, VERT.QWK (or VERT.QW1 ... as named when more
//    than one waits), found in |paths.inbound|, is read and tossed into the
//    areas mapped to its conferences, then removed; one that cannot be read
//    goes to |paths.reject|.
//  - Export: new local messages in the areas mapped to a hub are written to
//    a reply packet, VERT.REP, in |paths.outbound|, for the transport to
//    send. While one is still there, waiting to go, nothing is added: the
//    next export waits for it.
//
//  Configuration:
//
//      scannerTossers: {
//          qwk_net: {
//              paths: { inbound, outbound, reject },
//              schedule: {
//                  import: 'every 1 hours',        //  or '@watch:/path/VERT.QWK'
//                  export: 'every 1 hours',        //  '... or @immediate' too
//                  poll: 'every 3 hours',          //  with an ftp hub: see below
//              },
//              hubs: {
//                  VERT: {                         //  the hub's QWK-ID
//                      qwkId: 'MYBBS',             //  this board's QWK-ID there
//                      ftp: {                      //  optional: the module's own transport
//                          host: 'dove.synchro.net',
//                          password: '@file:/path/to/secret',
//                      },                          //  username: the QWK-ID; port: 21
//                  },
//              },
//
//  With |ftp| set, a poll exports, sends VERT.REP if there is one, fetches
//  VERT.QWK if the hub has one, and tosses it: what Mystic's QWKPOLL did.
//  With |ftp.tls|, explicit FTPS: everything encrypted, the certificate
//  checked against |ftp.tlsServerName| (default the host). Without it, plain
//  FTP: the password and the packets travel unencrypted. A poll has
//  a deadline (|ftp.pollTimeoutSeconds|, 30 minutes) and a packet a size
//  cap (|ftp.maxPacketMegabytes|, 50).
//          },
//      },
//      messageNetworks: {
//          qwk: {
//              areas: {
//                  dove_gen: { conference: 2001 }, //  hub: 'VERT' if more than one
//              },
//          },
//      },
//
//  See http://wiki.synchro.net/ref:qwk and ref:qwknet.
//

//  ENiGMA½
const { MessageScanTossModule } = require('../msg_scan_toss_module.js');
const Config = require('../config.js').get;
const logger = require('../logger.js');
const Message = require('../message.js');
const User = require('../user.js');
const msgDb = require('../database.js').dbs.message;
const { isDuplicateKeyError } = require('../database.js');
const { QWKPacketReader, QWKPacketWriter } = require('../qwk_mail_packet.js');
const { FTPClient, FTPError } = require('../ftp_client.js');
const { parseScanTossSchedule, watchScheduleFile } = require('../scan_toss_schedule.js');
const StatLog = require('../stat_log.js');
const SysProps = require('../system_property.js');

//  deps
const _ = require('lodash');
const async = require('async');
const fs = require('graceful-fs');
const fse = require('fs-extra');
const paths = require('path');
const later = require('@breejs/later');
const temptmp = require('temptmp');
const { randomUUID } = require('crypto');

exports.moduleInfo = {
    name: 'QWK Network',
    desc: 'QWK network node: imports hub packets, exports reply packets',
    author: 'NuSkooler',
};

//  message_area_last_scan.scan_toss, one export watermark per hub
const scanTossKey = hubId => `qwk_net:${hubId.toUpperCase()}`;

//  VERT.QWK, VERT.QW1 ... VERT.Q99, in any case
const packetNameRegExp = hubId =>
    new RegExp(`^${_.escapeRegExp(hubId)}\\.(?:qwk|qw[0-9]|q[0-9]{2})$`, 'i');

//  QWK header status of a private message: unread or read, or a comment to
//  the sysop (ref:qwk)
const PrivateStatuses = new Set(['+', '*', '~', '`']);
const ImmediateExportDelayMs = 5000;
//  a message that cannot be added to a reply packet is tried this many
//  exports, holding back its area's later messages, then given up on
const MaxExportAttempts = 3;
const DefaultPollTimeoutSeconds = 30 * 60;
const DefaultMaxPacketMegabytes = 50;
//  an export that has not called back by then lets the next one run
const ExportTimeoutMs = 10 * 60 * 1000;

//
//  A hub key is its QWK-ID, and names files (VERT.QWK, VERT.REP) here and at
//  the hub: up to eight letters and digits, starting with a letter. One that
//  is not is left out, so it can never name a path outside the directories.
//
const HubIdRegExp = /^[A-Za-z][A-Za-z0-9]{0,7}$/;

//  the names a hub's packets take in |paths.inbound|, in the order tried
const InboundPacketExts = [
    'QWK',
    ...Array.from({ length: 9 }, (_, i) => `QW${i + 1}`),
    ...Array.from({ length: 90 }, (_, i) => `Q${i + 10}`),
];

//  the identifier QWKPacketWriter.makeMessageIdentifier() gives a message
//  written here: <message_id.message_uuid@domain>
const OwnMessageIdRegExp =
    /^<(\d+)\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})@[^>]+>$/i;

exports.getModule = class QWKNetScannerTosser extends MessageScanTossModule {
    constructor() {
        super();
        this.timers = [];
        this.watchers = [];
        //  every export, scheduled or by a poll, runs after the one before:
        //  they share VERT.REP and the watermarks
        this.exportQueue = Promise.resolve();
        this.exportTimeoutMs = ExportTimeoutMs;
        this.activeExports = new Set(); //  the run state of exports under way
        this.exportAttempts = new Map(); //  messageId -> failed attempts
        this.activeClients = new Set(); //  FTP clients of polls under way
    }

    //  read when used: the logger is set up after this module is loaded
    get log() {
        return logger.log;
    }

    get moduleConfig() {
        return _.get(Config(), 'scannerTossers.qwk_net', {});
    }

    //
    //  The configured hubs whose key is a usable QWK-ID; see HubIdRegExp.
    //  Of keys that differ only in case (vert, VERT), the first is taken:
    //  they would share VERT.REP and the export watermark.
    //
    hubIds() {
        const seen = new Set();
        return Object.keys(this.moduleConfig.hubs || {}).filter(id => {
            if (!HubIdRegExp.test(id) || seen.has(id.toUpperCase())) {
                return false;
            }
            seen.add(id.toUpperCase());
            return true;
        });
    }

    invalidHubIds() {
        return Object.keys(this.moduleConfig.hubs || {}).filter(
            id => !HubIdRegExp.test(id)
        );
    }

    //  the keys left out of hubIds() for naming a hub another key names
    duplicateHubIds() {
        const taken = this.hubIds();
        return Object.keys(this.moduleConfig.hubs || {}).filter(
            id => HubIdRegExp.test(id) && !taken.includes(id)
        );
    }

    hubConfig(hubId) {
        return _.get(this.moduleConfig, ['hubs', hubId]);
    }

    //
    //  areaTag -> conference number for |hubId|: the areas configured in
    //  messageNetworks.qwk.areas whose hub is |hubId|, or that name no hub
    //  when there is only one.
    //
    areaConferences(hubId) {
        const areas = _.get(Config(), 'messageNetworks.qwk.areas', {});
        const onlyHub = 1 === this.hubIds().length;
        const map = new Map();
        Object.entries(areas).forEach(([areaTag, area]) => {
            const conference = parseInt(_.get(area, 'conference'), 10);
            if (!conference) {
                return;
            }
            //  HJSON reads an unquoted 1337 as a number
            const hub = _.get(area, 'hub');
            const forHub =
                undefined !== hub && null !== hub && '' !== hub
                    ? String(hub).toUpperCase() === hubId.toUpperCase()
                    : onlyHub;
            if (forHub && !Message.isPrivateAreaTag(areaTag)) {
                map.set(areaTag, conference);
            }
        });
        return map;
    }

    isConfigured() {
        const conf = this.moduleConfig;
        return (
            _.isString(_.get(conf, 'paths.inbound')) &&
            _.isString(_.get(conf, 'paths.outbound')) &&
            this.hubIds().length > 0
        );
    }

    startup(cb) {
        this.stopped = false;
        const invalid = this.invalidHubIds();
        if (invalid.length > 0) {
            this.log.warn(
                { hubs: invalid },
                'QWK hubs left out: a hub key must be its QWK-ID, 1-8 letters and digits starting with a letter'
            );
        }
        const duplicate = this.duplicateHubIds();
        if (duplicate.length > 0) {
            this.log.warn(
                { hubs: duplicate },
                'QWK hubs left out: another hub key names the same QWK-ID in another case'
            );
        }
        if (!this.isConfigured()) {
            return cb(null); //  not in use
        }

        const conf = this.moduleConfig;
        const dirs = [conf.paths.inbound, conf.paths.outbound, conf.paths.reject].filter(
            _.isString
        );
        async.each(
            dirs,
            (dir, next) => fse.mkdirs(dir, next),
            err => {
                if (err) {
                    this.log.warn({ error: err.message }, 'Could not create directories');
                    return cb(err);
                }

                this._setupSchedule('import', () => this.importNow());
                this._setupSchedule('export', () => this.exportNow());
                this._setupSchedule('poll', () => this.pollNow());

                this.log.info({ hubs: this.hubIds() }, 'QWK network node started');
                return cb(null);
            }
        );
    }

    //  stops the schedule, and any poll or export under way
    shutdown(cb) {
        this.stopped = true;
        this.activeClients.forEach(client =>
            client.abort(new FTPError('QWK network node shutting down'))
        );
        //  an export stays stopped after a startup that comes before it ends
        this.activeExports.forEach(run => (run.cancelled = true));
        this.timers.forEach(t => t.clear());
        this.timers = [];
        this.watchers.forEach(w => w.close());
        this.watchers = [];
        if (this.immediateTimer) {
            clearTimeout(this.immediateTimer);
            this.immediateTimer = null;
        }
        return cb(null);
    }

    //  a local post: exported at once with '@immediate', else on schedule
    record(message) {
        if (!this.exportImmediate || !this.isConfigured() || message.isPrivate()) {
            return;
        }
        const mapped = this.hubIds().some(hubId =>
            this.areaConferences(hubId).has(message.areaTag)
        );
        if (!mapped || this.immediateTimer) {
            return;
        }
        //  a moment's grace, so that several posts go in one packet
        this.immediateTimer = setTimeout(() => {
            this.immediateTimer = null;
            this.exportNow();
        }, ImmediateExportDelayMs);
    }

    parseScheduleString(schedStr) {
        return parseScanTossSchedule(schedStr, {
            onInvalid: text =>
                this.log.warn({ schedule: text }, 'Schedule not understood; ignored'),
        });
    }

    _setupSchedule(which, run) {
        const schedule = this.parseScheduleString(
            _.get(this.moduleConfig, ['schedule', which])
        );
        if (!schedule) {
            return;
        }
        if (schedule.sched) {
            this.timers.push(later.setInterval(run, schedule.sched));
        }
        if ('export' === which && schedule.immediate) {
            this.exportImmediate = true;
        }
        if ('import' === which && _.isString(schedule.watchFile)) {
            const watchFile = schedule.watchFile;
            this.watchers.push(watchScheduleFile(watchFile, () => run()));
            fs.access(watchFile, fs.constants.R_OK, err => {
                if (!err) {
                    run();
                }
            });
        }
    }

    //  ── Import ──────────────────────────────────────────────────────────

    //
    //  One run at a time; |cb| gets a summary per packet. A call while one
    //  runs gets { ran: false }, and another run follows that one, so a
    //  packet that came in meanwhile is not left waiting for the schedule.
    //
    importNow(cb = () => {}) {
        if (this.stopped) {
            return cb(null, { ran: false });
        }
        if (this.importing) {
            this.importAgain = true;
            return cb(null, { ran: false });
        }
        this.importing = true;
        this.importAgain = false;
        this.importPackets((err, results) => {
            this.importing = false;
            if (err) {
                this.log.warn({ error: err.message }, 'QWK import failed');
            }
            if (this.importAgain) {
                setImmediate(() => this.importNow());
            }
            return cb(err, { ran: true, results });
        });
    }

    importPackets(cb) {
        const inbound = this.moduleConfig.paths.inbound;
        fs.readdir(inbound, (err, files) => {
            if (err) {
                return cb(err);
            }

            //  [ { path, hubId, mtime } ] oldest first, so mail goes in in order
            const packets = [];
            this.hubIds().forEach(hubId => {
                const re = packetNameRegExp(hubId);
                files
                    .filter(f => re.test(f))
                    .forEach(f => {
                        const path = paths.join(inbound, f);
                        try {
                            packets.push({
                                path,
                                hubId,
                                mtime: fs.statSync(path).mtimeMs,
                            });
                        } catch (e) {
                            //  gone meanwhile
                        }
                    });
            });
            packets.sort((a, b) => a.mtime - b.mtime);

            const results = [];
            async.eachSeries(
                packets,
                (packet, next) => {
                    this.importPacket(packet.path, packet.hubId, (err, summary) => {
                        if (err) {
                            this.log.warn(
                                { packet: packet.path, error: err.message },
                                'QWK packet could not be imported; moved to reject'
                            );
                            return this._reject(packet.path, () => {
                                results.push({ path: packet.path, error: err.message });
                                return next(null);
                            });
                        }
                        results.push(Object.assign({ path: packet.path }, summary));
                        if (summary.failed > 0) {
                            //  not lost: tossed again, what is in already is
                            //  skipped as a duplicate
                            this.log.warn(
                                { packet: packet.path, failed: summary.failed },
                                'QWK packet had messages that could not be stored; moved to reject: move it back to inbound to toss it again'
                            );
                            return this._reject(packet.path, () => next(null));
                        }
                        fse.remove(packet.path, () => next(null));
                    });
                },
                () => cb(null, results)
            );
        });
    }

    _reject(path, cb) {
        const reject = this.moduleConfig.paths.reject;
        if (!_.isString(reject)) {
            return fs.rename(path, `${path}.bad`, () => cb());
        }
        const dest = paths.join(reject, `${paths.basename(path)}.${Date.now()}`);
        fse.move(path, dest, { overwrite: true }, () => cb());
    }

    //
    //  Tosses one hub packet. Calls back with an error only if the packet
    //  could not be read at all; messages that are skipped are counted.
    //
    importPacket(packetPath, hubId, cb) {
        const conferences = this.areaConferences(hubId);
        const areaForConference = new Map();
        conferences.forEach((conf, areaTag) => areaForConference.set(conf, areaTag));

        const qwkId = _.get(this.hubConfig(hubId), 'qwkId', '');
        const summary = {
            imported: 0,
            duplicate: 0,
            unmapped: 0,
            private: 0,
            loop: 0,
            failed: 0,
        };
        const unmappedConferences = new Set();

        const reader = new QWKPacketReader(packetPath, {
            mode: QWKPacketReader.Modes.QWK,
        });
        const messages = [];
        reader.on('message', message => messages.push(message));
        reader.on('warning', warning =>
            this.log.info(
                { packet: packetPath, warning: warning.message },
                'QWK packet warning'
            )
        );
        //  the reader ends with one or the other
        reader.once('error', err => cb(err));
        reader.once('done', () => {
            async.eachSeries(
                messages,
                (message, next) => {
                    const conf = parseInt(
                        _.get(message, 'meta.QwkProperty.qwk_conf_num'),
                        10
                    );

                    //  private mail: to the user it names, or the sysop
                    const status = _.get(message, 'meta.QwkProperty.qwk_msg_status');
                    if (!conf || PrivateStatuses.has(status)) {
                        return this._deliverPrivate(message, hubId, (err, outcome) => {
                            if (err) {
                                summary.failed += 1;
                                this.log.warn(
                                    { error: err.message },
                                    'QWK private message not delivered'
                                );
                            } else {
                                summary['imported' === outcome ? 'private' : outcome] +=
                                    1;
                            }
                            return next();
                        });
                    }

                    const areaTag = areaForConference.get(conf);
                    if (!areaTag) {
                        summary.unmapped += 1;
                        unmappedConferences.add(conf);
                        return next();
                    }

                    //  our own QWK-ID in the path: it went round (ref:qwknet)
                    const via = _.get(message, ['meta', 'QwkKludge', '@VIA']);
                    if (
                        qwkId &&
                        _.isString(via) &&
                        via
                            .replace(/^@VIA:\s*/i, '')
                            .split('/')
                            .some(id => id.trim().toUpperCase() === qwkId.toUpperCase())
                    ) {
                        summary.loop += 1;
                        return next();
                    }

                    message.areaTag = areaTag;
                    return this._persistImported(message, (err, outcome) => {
                        if (err) {
                            summary.failed += 1;
                            this.log.warn(
                                { areaTag, error: err.message },
                                'QWK message not imported'
                            );
                        } else {
                            summary[outcome] += 1;
                        }
                        return next();
                    });
                },
                () => {
                    if (unmappedConferences.size > 0) {
                        this.log.info(
                            { hubId, conferences: [...unmappedConferences] },
                            'QWK messages in conferences mapped to no area were skipped'
                        );
                    }
                    this.log.info(
                        Object.assign(
                            { hubId, packet: paths.basename(packetPath) },
                            summary
                        ),
                        'QWK packet imported'
                    );
                    return cb(null, summary);
                }
            );
        });
        reader.read();
    }

    //
    //  Private mail from the hub (conference 0, or a private status): to a
    //  local user of the name it is addressed to, else to the sysop -- a hub
    //  writes to the node's QWK-ID ("SEALINK"), for instance to say what it
    //  made of a reply packet. The name it was addressed to is kept in
    //  QwkProperty.qwk_to_name, and the sender is <name>@<hub>.
    //
    _deliverPrivate(message, hubId, cb) {
        const addressedTo = message.toUserName;
        const deliver = (userId, userName) => {
            message.areaTag = Message.WellKnownAreaTags.Private;
            message.meta.System = message.meta.System || {};
            message.meta.System[Message.SystemMetaNames.LocalToUserID] = String(userId);
            //  shown as from <name>@<hub>, so that mail from a name a local
            //  user also has (the sysop's, say) never looks local
            const remoteFrom = `${message.fromUserName}@${hubId.toUpperCase()}`;
            message.meta.System[Message.SystemMetaNames.RemoteFromUser] = remoteFrom;
            message.fromUserName = remoteFrom;
            message.meta.QwkProperty = message.meta.QwkProperty || {};
            message.meta.QwkProperty.qwk_to_name = addressedTo;
            message.toUserName = userName;
            return this._persistImported(message, cb);
        };

        User.getUserIdAndNameByLookup(addressedTo, (err, userId, userName) => {
            if (!err && userId) {
                return deliver(userId, userName);
            }
            User.getUserName(User.RootUserID, (err2, sysOpName) => {
                if (err2) {
                    return cb(err2);
                }
                this.log.info(
                    { to: addressedTo, from: message.fromUserName, hubId },
                    'QWK private message for no local user; delivered to the sysop'
                );
                return deliver(User.RootUserID, sysOpName);
            });
        });
    }

    //
    //  Skips a message whose Message-ID is already in the base, whichever
    //  area or packet it came in (as FTN import does with MSGID); then the
    //  message UUID catches a copy that carries none.
    //
    _persistImported(message, cb) {
        const msgId = _.get(message, ['meta', 'QwkKludge', '@MSGID']);
        const store = () => {
            message.meta.System = message.meta.System || {};
            message.meta.System[Message.SystemMetaNames.StateFlags0] = String(
                Message.StateFlags0.Imported
            );
            try {
                const parentId = this._findParent(message);
                if (parentId) {
                    message.replyToMsgId = parentId;
                }
            } catch (e) {
                this.log.warn({ error: e.message }, 'QWK import: reply not linked');
            }
            message.persist((err, messageId) => {
                if (err) {
                    return isDuplicateKeyError(err) ? cb(null, 'duplicate') : cb(err);
                }
                //  counted only once stored, as ftn_bso does
                if (!message.isPrivate()) {
                    StatLog.incrementNonPersistentSystemStat(
                        SysProps.MessageTotalCount,
                        1
                    );
                    StatLog.incrementNonPersistentSystemStat(SysProps.MessagesToday, 1);
                }
                try {
                    this._adoptReplies(message, messageId);
                } catch (e) {
                    this.log.warn({ error: e.message }, 'QWK import: replies not linked');
                }
                return cb(null, 'imported');
            });
        };

        if (!_.isString(msgId) || !msgId.trim()) {
            return store();
        }
        Message.getMessageIdsByMetaValue('QwkKludge', '@MSGID', msgId, (err, ids) => {
            if (err) {
                //  not shown to be new: not imported, as FTN does
                return cb(err);
            }
            if (ids && ids.length > 0) {
                return cb(null, 'duplicate');
            }
            return store();
        });
    }

    //
    //  The message |message| answers, in its own area: by Message-ID (@REPLY,
    //  or In-Reply-To in HEADERS.DAT) when it has one, else by the number the
    //  hub gave the message answered (the header's reply-to number), which
    //  is all a packet without Message-IDs carries. 0 if not here (yet).
    //
    //  A reply to a post written here names it by the identifier it was
    //  sent with, <message_id.message_uuid@domain>, which no meta holds:
    //  that one is found by its UUID.
    //
    _findParent(message) {
        const areaTag = message.areaTag;
        const reply = _.get(message, ['meta', 'QwkKludge', '@REPLY']);
        const own = _.isString(reply) && OwnMessageIdRegExp.exec(reply.trim());
        if (own) {
            const row = msgDb
                .prepare(
                    `SELECT message_id AS id FROM message
                    WHERE area_tag = ? AND message_uuid = ?;`
                )
                .get(areaTag, own[2].toLowerCase());
            if (row && row.id) {
                return row.id;
            }
        }
        if (_.isString(reply) && reply.trim()) {
            const row = msgDb
                .prepare(
                    `SELECT MAX(m.message_id) AS id FROM message m
                    JOIN message_meta mm ON mm.message_id = m.message_id
                    WHERE m.area_tag = ? AND mm.meta_category = 'QwkKludge'
                      AND mm.meta_name = '@MSGID' AND mm.meta_value = ?;`
                )
                .get(areaTag, reply.trim());
            if (row && row.id) {
                return row.id;
            }
        }
        const num = parseInt(_.get(message, 'meta.QwkProperty.qwk_in_reply_to_num'), 10);
        if (num > 0) {
            const row = msgDb
                .prepare(
                    `SELECT MAX(m.message_id) AS id FROM message m
                    JOIN message_meta mm ON mm.message_id = m.message_id
                    WHERE m.area_tag = ? AND mm.meta_category = 'QwkProperty'
                      AND mm.meta_name = 'qwk_msg_num' AND mm.meta_value = ?;`
                )
                .get(areaTag, String(num));
            if (row && row.id) {
                return row.id;
            }
        }
        return 0;
    }

    //
    //  Replies that came before |message| did (out of order, or in an
    //  earlier packet) and found no parent then: linked to it now.
    //
    _adoptReplies(message, messageId) {
        const areaTag = message.areaTag;
        const msgId = _.get(message, ['meta', 'QwkKludge', '@MSGID']);
        const num = _.get(message, 'meta.QwkProperty.qwk_msg_num');
        const adopt = (category, name, value) =>
            msgDb
                .prepare(
                    `UPDATE message SET reply_to_message_id = ?
                    WHERE area_tag = ? AND message_id <> ?
                      AND (reply_to_message_id IS NULL OR reply_to_message_id = 0)
                      AND message_id IN (
                        SELECT message_id FROM message_meta
                        WHERE meta_category = ? AND meta_name = ? AND meta_value = ?
                      );`
                )
                .run(messageId, areaTag, messageId, category, name, String(value));
        if (_.isString(msgId) && msgId.trim()) {
            adopt('QwkKludge', '@REPLY', msgId.trim());
        }
        if (parseInt(num, 10) > 0) {
            adopt('QwkProperty', 'qwk_in_reply_to_num', num);
        }
    }

    //  ── FTP transport ───────────────────────────────────────────────────

    //  one poll at a time, of every hub with |ftp|; |cb| gets a summary per hub
    pollNow(cb = () => {}) {
        if (this.polling || this.stopped) {
            return cb(null, { ran: false });
        }
        this.polling = true;
        const hubs = this.hubIds().filter(hubId =>
            _.get(this.hubConfig(hubId), 'ftp.host')
        );
        const results = [];
        async.eachSeries(
            hubs,
            (hubId, next) => {
                //  a shutdown between hubs ends the poll
                if (this.stopped) {
                    return next(true);
                }
                this.pollHub(hubId)
                    .then(summary => results.push(Object.assign({ hubId }, summary)))
                    .catch(err => {
                        this.log.warn(
                            { hubId, error: err.message, code: err.code },
                            'QWK poll failed'
                        );
                        results.push({ hubId, error: err.message });
                    })
                    .then(() => next());
            },
            () => {
                this.polling = false;
                //  toss what came in
                this.importNow(() => cb(null, { ran: true, results }));
            }
        );
    }

    //
    //  Export, send VERT.REP, fetch VERT.QWK. The reply packet is removed
    //  only once the hub has confirmed it; the hub's packet is fetched to a
    //  temporary name and renamed when complete, so the import never sees
    //  half of one. A 550 to RETR means the hub has nothing new.
    //
    async pollHub(hubId) {
        const hub = this.hubConfig(hubId) || {};
        const ftp = hub.ftp || {};
        const name = hubId.toUpperCase();
        const conf = this.moduleConfig;
        const repPath = paths.join(conf.paths.outbound, `${name}.REP`);
        const summary = { sent: 0, received: 0 };

        //
        //  A TLS switch that is not a real true or false ("true", yes in
        //  quotes) is refused rather than read as off: off would send the
        //  password in clear when the sysop meant to encrypt it.
        //
        ['tls', 'tlsAllowInvalidCertificate'].forEach(key => {
            if (undefined !== ftp[key] && 'boolean' !== typeof ftp[key]) {
                throw new Error(
                    `ftp.${key} for ${name} must be true or false, not ${JSON.stringify(
                        ftp[key]
                    )}; not polling`
                );
            }
        });

        await new Promise(resolve => this.exportHub(hubId, () => resolve()));
        if (this.stopped) {
            throw new FTPError('QWK network node shutting down');
        }

        //  a name for what comes in, before asking: the hub drops a packet
        //  once it has sent it, so there must be somewhere to put it
        const inboundPath = this._freeInboundName(name);
        if (!inboundPath) {
            throw new Error(
                `${InboundPacketExts.length} packets from ${name} are waiting in the inbound directory; not fetching another until they are tossed`
            );
        }

        const client = new FTPClient({
            host: ftp.host,
            port: ftp.port || 21,
            username: ftp.username || hub.qwkId,
            password: ftp.password || '',
            timeoutMs: (ftp.timeoutSeconds || 60) * 1000,
            maxDownloadBytes:
                (ftp.maxPacketMegabytes || DefaultMaxPacketMegabytes) * 1024 * 1024,
            tls: ftp.tls,
            tlsServerName: ftp.tlsServerName || null,
            tlsAllowInvalidCertificate: ftp.tlsAllowInvalidCertificate,
        });
        //  a server that keeps the poll going (slowly) cannot keep the next
        //  ones from running: past the deadline the connection is dropped
        const pollTimeoutSeconds = ftp.pollTimeoutSeconds || DefaultPollTimeoutSeconds;
        const deadline = setTimeout(
            () =>
                client.abort(
                    new FTPError(`QWK poll not done within ${pollTimeoutSeconds} seconds`)
                ),
            pollTimeoutSeconds * 1000
        );
        client.options.transferTimeoutMs = Math.min(
            client.options.transferTimeoutMs,
            pollTimeoutSeconds * 1000
        );
        this.activeClients.add(client);
        try {
            await client.connect();
        } catch (err) {
            clearTimeout(deadline);
            this.activeClients.delete(client);
            throw err;
        }
        try {
            if (fs.existsSync(repPath)) {
                summary.sent = await client.upload(repPath, `${name}.REP`);
                await fse.remove(repPath);
                this.log.info({ hubId, bytes: summary.sent }, 'QWK reply packet sent');
            }

            const partPath = paths.join(conf.paths.inbound, `.${name}.QWK.part`);
            try {
                summary.received = await client.download(`${name}.QWK`, partPath);
            } catch (err) {
                await fse.remove(partPath);
                if (550 === err.ftpCode) {
                    this.log.info({ hubId }, 'QWK poll: no new packet at the hub');
                    return summary;
                }
                throw err;
            }
            if (0 === summary.received) {
                await fse.remove(partPath);
                return summary;
            }
            await fse.move(partPath, inboundPath);
            this.log.info({ hubId, bytes: summary.received }, 'QWK packet received');
            return summary;
        } finally {
            clearTimeout(deadline);
            //  still abortable: a shutdown ends a QUIT the hub never answers
            try {
                await client.quit();
            } finally {
                this.activeClients.delete(client);
            }
        }
    }

    //
    //  VERT.QWK, or VERT.QW1 ... VERT.Q99 when one is still waiting to be
    //  tossed; null if all of them are. Only a poll adds to the directory,
    //  and one runs at a time, so a name free now is free once the packet
    //  is in.
    //
    _freeInboundName(name) {
        const inbound = this.moduleConfig.paths.inbound;
        for (const ext of InboundPacketExts) {
            const candidate = paths.join(inbound, `${name}.${ext}`);
            if (!fs.existsSync(candidate)) {
                return candidate;
            }
        }
        return null;
    }

    //  ── Export ──────────────────────────────────────────────────────────

    //
    //  Every hub. A call while one runs gets { ran: false }, and another run
    //  follows that one: a post made meanwhile ('@immediate') is not left
    //  waiting for the schedule.
    //
    exportNow(cb = () => {}) {
        if (this.stopped) {
            return cb(null, { ran: false });
        }
        if (this.exporting) {
            this.exportAgain = true;
            return cb(null, { ran: false });
        }
        this.exporting = true;
        this.exportAgain = false;
        const results = [];
        async.eachSeries(
            this.hubIds(),
            (hubId, next) =>
                this.exportHub(hubId, (err, summary) => {
                    if (err) {
                        this.log.warn({ hubId, error: err.message }, 'QWK export failed');
                    }
                    results.push(
                        Object.assign({ hubId, error: err && err.message }, summary)
                    );
                    return next(null);
                }),
            () => {
                this.exporting = false;
                if (this.exportAgain) {
                    setImmediate(() => this.exportNow());
                }
                return cb(null, { ran: true, results });
            }
        );
    }

    getLastScanId(hubId, areaTag) {
        const row = msgDb
            .prepare(
                `SELECT message_id FROM message_area_last_scan
                WHERE scan_toss = ? AND area_tag = ?;`
            )
            .get(scanTossKey(hubId), areaTag);
        return row ? row.message_id : null;
    }

    setLastScanId(hubId, areaTag, messageId) {
        msgDb
            .prepare(
                `REPLACE INTO message_area_last_scan (scan_toss, area_tag, message_id)
                VALUES (?, ?, ?);`
            )
            .run(scanTossKey(hubId), areaTag, messageId);
    }

    //
    //  The messages of |areaTag| to send |hubId|: written here (no Imported
    //  bit in state_flags0: nothing imported, by this module or any other),
    //  newer than the watermark. Other bits do not matter: a local post that
    //  ftn_bso (Exported) or the ActivityPub tosser has sent elsewhere still
    //  goes to the hub. An area never exported before starts from now,
    //  rather than sending the hub its whole history.
    //
    newLocalMessageIds(hubId, areaTag) {
        let lastScanId = this.getLastScanId(hubId, areaTag);
        if (null === lastScanId) {
            const row = msgDb
                .prepare(
                    `SELECT MAX(message_id) AS max_id FROM message WHERE area_tag = ?;`
                )
                .get(areaTag);
            lastScanId = (row && row.max_id) || 0;
            this.setLastScanId(hubId, areaTag, lastScanId);
            this.log.info(
                { hubId, areaTag, lastScanId },
                'QWK export: first scan of this area; starting from current mail'
            );
            return [];
        }
        return msgDb
            .prepare(
                `SELECT message_id FROM message m
                WHERE area_tag = ? AND message_id > ? AND
                    NOT EXISTS (
                        SELECT 1 FROM message_meta
                        WHERE message_id = m.message_id AND meta_category = 'System'
                          AND meta_name = 'state_flags0'
                          AND (CAST(meta_value AS INTEGER) & ${Message.StateFlags0.Imported}) <> 0
                    )
                ORDER BY message_id;`
            )
            .all(areaTag, lastScanId)
            .map(r => r.message_id);
    }

    //
    //  Queued after any export still running; see |exportQueue|. Nothing can
    //  stop the queue: a throw is |cb|'s error, and an export that has not
    //  called back within |exportTimeoutMs| gets one too and lets the next
    //  run. The one given up on is cancelled: it stops, changing nothing the
    //  next one could see (see _exportHub). |cb| is called once.
    //
    exportHub(hubId, cb) {
        const run = () =>
            new Promise(resolve => {
                //  set by the give-up timeout, and by a shutdown
                const state = { cancelled: false };
                this.activeExports.add(state);
                let called = false;
                const finish = (err, summary) => {
                    if (called) {
                        return;
                    }
                    called = true;
                    clearTimeout(timer);
                    this.activeExports.delete(state);
                    resolve();
                    return cb(err, summary);
                };
                const timer = setTimeout(() => {
                    state.cancelled = true;
                    finish(
                        new Error(
                            `QWK export not done within ${Math.round(
                                this.exportTimeoutMs / 1000
                            )} seconds`
                        )
                    );
                }, this.exportTimeoutMs);
                try {
                    this._exportHub(String(hubId), finish, state);
                } catch (err) {
                    finish(err);
                }
            });
        this.exportQueue = this.exportQueue.catch(() => null).then(run);
    }

    //
    //  Each export builds its packet in a temporary directory of its own,
    //  then copies it into |paths.outbound| under a hidden name and renames
    //  it VERT.REP there, so the transport never sees half a packet: the
    //  temporary directory can be on another file system, which a rename
    //  cannot cross.
    //
    //  A run that is cancelled (|run.cancelled|: given up on, or shutting
    //  down) stops at its next step, and in any case before VERT.REP and the
    //  watermarks, which go together: it changes nothing another run sees.
    //
    _exportHub(hubId, cb, run = { cancelled: false }) {
        const outbound = this.moduleConfig.paths.outbound;
        const repName = `${hubId.toUpperCase()}.REP`;
        const repPath = paths.join(outbound, repName);

        //  the last one has not gone yet: wait for it, rather than send two
        if (fs.existsSync(repPath)) {
            this.log.debug(
                { hubId, packet: repPath },
                'QWK reply packet still waiting to go'
            );
            return cb(null, { exported: 0, waiting: true });
        }

        //  copies left by a run that never finished (the board was killed
        //  between the copy and the rename): older than any run still going
        this._removeStaleParts(outbound, repName);

        const conferences = this.areaConferences(hubId);
        const pending = []; //  [ { areaTag, ids } ]
        try {
            conferences.forEach((conf, areaTag) => {
                const ids = this.newLocalMessageIds(hubId, areaTag);
                if (ids.length > 0) {
                    pending.push({ areaTag, ids });
                }
            });
        } catch (err) {
            return cb(err);
        }
        if (0 === pending.length) {
            return cb(null, { exported: 0 });
        }

        const hub = this.hubConfig(hubId) || {};
        //  unique: temptmp tracks, and cleans up, by session ID
        const temp = temptmp.createTrackedSession(`qwknetexport_${randomUUID()}`);
        let tempDir;
        let writer;
        let writerOpen = false; //  neither finished nor aborted yet
        let packetPath;
        let partPath; //  the copy in |outbound| until it is VERT.REP
        let written = 0;

        const isStopped = () => run.cancelled || this.stopped;
        const stoppedError = () =>
            new Error(
                this.stopped ? 'QWK network node shutting down' : 'QWK export cancelled'
            );

        //  a cancelled run, or a shutdown, stops an export between its steps
        const step = fn => callback =>
            isStopped() ? callback(stoppedError()) : fn(callback);

        async.series(
            [
                callback =>
                    temp.mkdir({ prefix: 'enigqwknet-' }, (err, dir) => {
                        tempDir = dir;
                        return callback(err);
                    }),
                callback => {
                    writer = new QWKPacketWriter({
                        mode: QWKPacketWriter.Modes.Reply,
                        bbsID: hubId.toUpperCase(),
                        systemID: hub.qwkId,
                        systemDomain:
                            hub.domain || (hub.qwkId || 'enigma-bbs').toLowerCase(),
                        archiveFormat: hub.archiveFormat || 'application/zip',
                        enableQWKE: true === hub.qwke,
                        enableHeadersExtension: false !== hub.headersDat,
                    });
                    writerOpen = true;
                    writer.on('warning', w =>
                        this.log.info({ hubId, warning: w.message }, 'QWK export warning')
                    );
                    writer.once('ready', () => callback(null));
                    writer.once('error', callback);
                    writer.init();
                },
                callback => {
                    //
                    //  An area's messages go in order, up to the first that
                    //  cannot be added: its watermark stops before that one,
                    //  so it is tried again with those after it by the next
                    //  export, rather than never sent. After MaxExportAttempts
                    //  it is given up on (and logged), so that one bad
                    //  message cannot hold up its area for good.
                    //
                    async.eachSeries(
                        pending,
                        (area, nextArea) => {
                            area.lastId = null; //  the watermark to set, if any
                            async.eachSeries(
                                area.ids,
                                (messageId, nextMessage) => {
                                    if (isStopped()) {
                                        return nextMessage(stoppedError());
                                    }
                                    this._appendForExport(writer, messageId, ok => {
                                        if (ok) {
                                            written += 1;
                                            this.exportAttempts.delete(messageId);
                                            area.lastId = messageId;
                                            return nextMessage();
                                        }
                                        const attempts =
                                            (this.exportAttempts.get(messageId) || 0) + 1;
                                        if (attempts >= MaxExportAttempts) {
                                            this.exportAttempts.delete(messageId);
                                            this.log.warn(
                                                {
                                                    hubId,
                                                    areaTag: area.areaTag,
                                                    messageId,
                                                    attempts,
                                                },
                                                'QWK export: message could not be added; given up on'
                                            );
                                            area.lastId = messageId;
                                            return nextMessage();
                                        }
                                        this.exportAttempts.set(messageId, attempts);
                                        this.log.info(
                                            {
                                                hubId,
                                                areaTag: area.areaTag,
                                                messageId,
                                                attempts,
                                            },
                                            "QWK export: message could not be added; it and the area's later messages wait for the next export"
                                        );
                                        return nextMessage(true); //  stop this area
                                    });
                                },
                                //  true stops only this area; an error, the export
                                stop => nextArea(stop instanceof Error ? stop : null)
                            );
                        },
                        err => callback(err || null)
                    );
                },
                callback => {
                    //  either way the writer closes its own files
                    writerOpen = false;
                    if (0 === written) {
                        writer.abort(() => callback(null));
                        return;
                    }
                    writer.removeAllListeners('error');
                    writer.once('packet', info => (packetPath = info.path));
                    writer.once('finished', () => callback(null));
                    writer.once('error', callback);
                    writer.finish(tempDir);
                },
                callback => {
                    if (!packetPath) {
                        return callback(null);
                    }
                    //  a name that neither the transport nor an import looks for
                    partPath = paths.join(outbound, `.${repName}.${randomUUID()}.part`);
                    fse.copy(
                        packetPath,
                        partPath,
                        { overwrite: false, errorOnExist: true },
                        callback
                    );
                },
            ].map(step),
            err => {
                const done = (err, summary) => {
                    //  don't wait on the cleanup: temptmp never calls back when a
                    //  delete fails (EBUSY on Windows), which would hang the caller
                    temp.cleanup();
                    if (!partPath) {
                        return cb(err, summary);
                    }
                    //  there only if it never became VERT.REP
                    fse.remove(partPath, () => cb(err, summary));
                };

                if (err) {
                    //  watermarks stay: the same messages go in the next one
                    if (writerOpen) {
                        writerOpen = false;
                        return writer.abort(() => done(err));
                    }
                    return done(err);
                }

                //
                //  The last check, then VERT.REP and the watermarks at once:
                //  nothing else runs in between, so a run cancelled by now
                //  leaves both alone, and one whose packet is VERT.REP has
                //  moved its watermarks. A failure of either undoes both.
                //
                if (isStopped()) {
                    return done(stoppedError());
                }
                try {
                    msgDb.transaction(() => {
                        pending
                            .filter(({ lastId }) => null !== lastId)
                            .forEach(({ areaTag, lastId }) =>
                                this.setLastScanId(hubId, areaTag, lastId)
                            );
                        if (partPath) {
                            //  never over one something else put there meanwhile
                            if (fs.existsSync(repPath)) {
                                throw new Error(
                                    `${repName} appeared during the export; it is left as it is, and these messages go in the next one`
                                );
                            }
                            fs.renameSync(partPath, repPath);
                            partPath = null;
                        }
                    })();
                } catch (e) {
                    if (packetPath && !partPath) {
                        //  renamed, but the watermarks could not be stored
                        this.log.warn(
                            { hubId, packet: repPath, error: e.message },
                            'QWK reply packet written, but its watermarks were not stored: its messages will be sent again in the next one'
                        );
                    }
                    return done(e);
                }
                if (written > 0) {
                    this.log.info(
                        { hubId, packet: repPath, exported: written },
                        'QWK reply packet written'
                    );
                }
                return done(null, {
                    exported: written,
                    packet: packetPath ? repPath : null,
                });
            }
        );
    }

    //  removes |outbound|'s .VERT.REP.*.part copies older than an export may run
    _removeStaleParts(outbound, repName) {
        const prefix = `.${repName}.`;
        let names;
        try {
            names = fs.readdirSync(outbound);
        } catch (e) {
            return; //  no outbound yet: the export makes it
        }
        const before = Date.now() - this.exportTimeoutMs;
        names
            .filter(name => name.startsWith(prefix) && name.endsWith('.part'))
            .forEach(name => {
                const path = paths.join(outbound, name);
                try {
                    if (fs.statSync(path).mtimeMs < before) {
                        fse.removeSync(path);
                        this.log.info(
                            { path },
                            'Removed a QWK reply packet copy left by an unfinished export'
                        );
                    }
                } catch (e) {
                    //  gone meanwhile
                }
            });
    }

    //
    //  Loads |messageId| and adds it to the packet, answering the message it
    //  replies to as the network knows that one: its Message-ID, and its
    //  number in the packet it came in.
    //
    _appendForExport(writer, messageId, cb) {
        const message = new Message();
        message.load({ messageId }, err => {
            if (err) {
                this.log.warn(
                    { messageId, error: err.message },
                    'QWK export: message not loaded'
                );
                return cb(false);
            }
            const append = replyTo => {
                let ok = false;
                try {
                    ok = writer.appendMessage(message, { replyTo });
                } catch (e) {
                    this.log.warn(
                        { messageId, error: e.message },
                        'QWK export: not written'
                    );
                }
                return cb(ok);
            };

            if (!message.replyToMsgId) {
                return append(null);
            }
            const parent = new Message();
            parent.load({ messageId: message.replyToMsgId }, perr => {
                if (perr) {
                    return append(null);
                }
                const fromNetwork = _.get(parent, ['meta', 'QwkKludge', '@MSGID']);
                return append({
                    messageId: fromNetwork || writer.makeMessageIdentifier(parent),
                    num: parseInt(_.get(parent, 'meta.QwkProperty.qwk_msg_num'), 10) || 0,
                });
            });
        });
    }
};
