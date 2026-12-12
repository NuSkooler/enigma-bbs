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
const { FTPClient } = require('../ftp_client.js');

//  deps
const _ = require('lodash');
const async = require('async');
const fs = require('graceful-fs');
const fse = require('fs-extra');
const paths = require('path');
const later = require('@breejs/later');
const sane = require('sane');

exports.moduleInfo = {
    name: 'QWK Network',
    desc: 'QWK network node: imports hub packets, exports reply packets',
    author: 'NuSkooler',
};

const SCHEDULE_REGEXP = /(?:^|or )?(@watch:|@immediate)([^\0]+)?$/;

//  message_area_last_scan.scan_toss, one export watermark per hub
const scanTossKey = hubId => `qwk_net:${hubId.toUpperCase()}`;

//  VERT.QWK, VERT.QW1 ... VERT.Q99, in any case
const packetNameRegExp = hubId =>
    new RegExp(`^${_.escapeRegExp(hubId)}\\.(?:qwk|qw[0-9]|q[0-9]{2})$`, 'i');

const ExportTempDirName = '.qwk_net_tmp';

//  QWK header status of a private message: unread or read, or a comment to
//  the sysop (ref:qwk)
const PrivateStatuses = new Set(['+', '*', '~', '`']);
const ImmediateExportDelayMs = 5000;

exports.getModule = class QWKNetScannerTosser extends MessageScanTossModule {
    constructor() {
        super();
        this.timers = [];
        this.watchers = [];
    }

    //  read when used: the logger is set up after this module is loaded
    get log() {
        return logger.log;
    }

    get moduleConfig() {
        return _.get(Config(), 'scannerTossers.qwk_net', {});
    }

    hubIds() {
        return Object.keys(this.moduleConfig.hubs || {});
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
            const hub = _.get(area, 'hub');
            const forHub = hub ? hub.toUpperCase() === hubId.toUpperCase() : onlyHub;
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

    shutdown(cb) {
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
        if (!_.isString(schedStr) || !schedStr.trim()) {
            return;
        }
        const schedule = {};
        const m = SCHEDULE_REGEXP.exec(schedStr);
        if (m) {
            schedStr = schedStr.substr(0, m.index).trim();
            if ('@watch:' === m[1]) {
                schedule.watchFile = m[2];
            } else {
                schedule.immediate = true;
            }
        }
        if (schedStr.length > 0) {
            const sched = later.parse.text(schedStr);
            if (-1 === sched.error) {
                schedule.sched = sched;
            } else {
                this.log.warn({ schedule: schedStr }, 'Schedule not understood; ignored');
            }
        }
        return _.isEmpty(schedule) ? undefined : schedule;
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
            const watcher = sane(paths.dirname(watchFile), {
                glob: `**/${paths.basename(watchFile)}`,
            });
            ['change', 'add'].forEach(event =>
                watcher.on(event, (fileName, fileRoot) => {
                    if (paths.join(fileRoot, fileName) === watchFile) {
                        run();
                    }
                })
            );
            this.watchers.push(watcher);
            fs.access(watchFile, fs.constants.R_OK, err => {
                if (!err) {
                    run();
                }
            });
        }
    }

    //  ── Import ──────────────────────────────────────────────────────────

    //  one run at a time; |cb| gets a summary per packet
    importNow(cb = () => {}) {
        if (this.importing) {
            return cb(null, { ran: false });
        }
        this.importing = true;
        this.importPackets((err, results) => {
            this.importing = false;
            if (err) {
                this.log.warn({ error: err.message }, 'QWK import failed');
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
    //  QwkProperty.qwk_to_name, and the sender as <name>@<hub>.
    //
    _deliverPrivate(message, hubId, cb) {
        const addressedTo = message.toUserName;
        const deliver = (userId, userName) => {
            message.areaTag = Message.WellKnownAreaTags.Private;
            message.meta.System = message.meta.System || {};
            message.meta.System[Message.SystemMetaNames.LocalToUserID] = String(userId);
            message.meta.System[Message.SystemMetaNames.RemoteFromUser] =
                `${message.fromUserName}@${hubId.toUpperCase()}`;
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
    _findParent(message) {
        const areaTag = message.areaTag;
        const reply = _.get(message, ['meta', 'QwkKludge', '@REPLY']);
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
        if (this.polling) {
            return cb(null, { ran: false });
        }
        this.polling = true;
        const hubs = this.hubIds().filter(hubId =>
            _.get(this.hubConfig(hubId), 'ftp.host')
        );
        const results = [];
        async.eachSeries(
            hubs,
            (hubId, next) =>
                this.pollHub(hubId)
                    .then(summary => results.push(Object.assign({ hubId }, summary)))
                    .catch(err => {
                        this.log.warn(
                            { hubId, error: err.message, code: err.code },
                            'QWK poll failed'
                        );
                        results.push({ hubId, error: err.message });
                    })
                    .then(() => next()),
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

        await new Promise(resolve => this.exportHub(hubId, () => resolve()));

        const client = new FTPClient({
            host: ftp.host,
            port: ftp.port || 21,
            username: ftp.username || hub.qwkId,
            password: ftp.password || '',
            timeoutMs: (ftp.timeoutSeconds || 60) * 1000,
        });
        await client.connect();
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
            await fse.move(partPath, this._freeInboundName(name));
            this.log.info({ hubId, bytes: summary.received }, 'QWK packet received');
            return summary;
        } finally {
            await client.quit();
        }
    }

    //  VERT.QWK, or VERT.QW1 ... when one is still waiting to be tossed
    _freeInboundName(name) {
        const inbound = this.moduleConfig.paths.inbound;
        const exts = ['QWK', ...Array.from({ length: 9 }, (_, i) => `QW${i + 1}`)];
        for (const ext of exts) {
            const candidate = paths.join(inbound, `${name}.${ext}`);
            if (!fs.existsSync(candidate)) {
                return candidate;
            }
        }
        return paths.join(inbound, `${name}.Q${(Date.now() % 90) + 10}`);
    }

    //  ── Export ──────────────────────────────────────────────────────────

    exportNow(cb = () => {}) {
        if (this.exporting) {
            return cb(null, { ran: false });
        }
        this.exporting = true;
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
    //  The messages of |areaTag| to send |hubId|: written here (no
    //  state_flags0: nothing imported, by this module or any other), newer
    //  than the watermark. An area never exported before starts from now,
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
                    )
                ORDER BY message_id;`
            )
            .all(areaTag, lastScanId)
            .map(r => r.message_id);
    }

    exportHub(hubId, cb) {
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
        const tempDir = paths.join(outbound, ExportTempDirName);
        let writer;
        let packetPath;
        let written = 0;

        async.series(
            [
                callback => fse.emptyDir(tempDir, callback),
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
                    writer.on('warning', w =>
                        this.log.info({ hubId, warning: w.message }, 'QWK export warning')
                    );
                    writer.once('ready', () => callback(null));
                    writer.once('error', callback);
                    writer.init();
                },
                callback => {
                    async.eachSeries(
                        pending,
                        ({ ids }, nextArea) =>
                            async.eachSeries(
                                ids,
                                (messageId, nextMessage) =>
                                    this._appendForExport(writer, messageId, ok => {
                                        written += ok ? 1 : 0;
                                        return nextMessage();
                                    }),
                                () => nextArea()
                            ),
                        () => callback(null)
                    );
                },
                callback => {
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
                    //  in one step, so the transport never sees half a packet
                    fs.rename(packetPath, repPath, callback);
                },
            ],
            err => {
                if (err) {
                    //  watermarks stay: the same messages go in the next one
                    fse.remove(tempDir, () => cb(err));
                    return;
                }
                try {
                    pending.forEach(({ areaTag, ids }) =>
                        this.setLastScanId(hubId, areaTag, ids[ids.length - 1])
                    );
                } catch (e) {
                    return cb(e);
                }
                fse.remove(tempDir, () => {
                    if (written > 0) {
                        this.log.info(
                            { hubId, packet: repPath, exported: written },
                            'QWK reply packet written'
                        );
                    }
                    return cb(null, {
                        exported: written,
                        packet: packetPath ? repPath : null,
                    });
                });
            }
        );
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
