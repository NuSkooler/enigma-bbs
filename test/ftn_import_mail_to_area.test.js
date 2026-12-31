'use strict';

//
//  importMailToArea, for real.
//
//  The two suites that reach it -- ftn_bso_packet_import.test.js and
//  ftn_auto_area_scan.test.js -- stub it out, so the decisions it makes about
//  every imported FTN message had no test: refusing a MSGID already in the
//  base, resolving REPLY to the message it answers, and where a NetMail is
//  delivered. These run packets through importMessagesFromPacketFile into an
//  in-memory message base with the real schema, and read back what landed.
//
//  The packet password is checked one step earlier, against the packet
//  header (validatePacketHeader), before any message reaches
//  importMailToArea; it is tested here because it gates this path.
//

const { strict: assert } = require('assert');
const fs = require('fs');
const os = require('os');
const paths = require('path');
const Database = require('better-sqlite3');
const moment = require('moment');

const configModule = require('../core/config.js');
const loggerModule = require('../core/logger.js');
const { Errors } = require('../core/enig_error.js');

const LOCAL = { zone: 21, net: 1, node: 121, point: 0 };
const HUB = { zone: 21, net: 1, node: 100, point: 0 };
const ELSEWHERE = { zone: 21, net: 1, node: 999, point: 0 };
const HUB_PASSWORD = 'SeCrEt';

const Attr = { Private: 0x0001 };

const RELOADED = [
    '../core/message.js',
    '../core/ftn_mail_packet.js',
    '../core/scanner_tossers/ftn_bso.js',
];

function makeConfig() {
    return {
        debug: { assertsEnabled: false },
        menus: { cls: false },
        general: { boardName: 'Test BBS' },
        scannerTossers: {
            ftn_bso: {
                nodes: {
                    '21:1/100': { packetType: '2+', packetPassword: HUB_PASSWORD },
                },
            },
        },
        messageNetworks: {
            ftn: {
                networks: { fsxnet: { localAddress: '21:1/121', defaultZone: 21 } },
                areas: {
                    fsx_gen: { network: 'fsxnet', tag: 'FSX_GEN', uplinks: ['21:1/100'] },
                },
            },
        },
    };
}

//  One packed message (FTS-0001 "packed message"): header, date, the three
//  NUL-terminated strings, then the body with its kludges.
//  |date| is the 20 byte date field, NUL padded ('' leaves it all NULs).
function packedMessage({
    to = 'All',
    from = 'Someone',
    subject,
    body,
    attr = 0,
    date = '07 Oct 26  02:30:00',
}) {
    const head = Buffer.alloc(14);
    head.writeUInt16LE(2, 0); //  messageType
    head.writeUInt16LE(HUB.node, 2);
    head.writeUInt16LE(LOCAL.node, 4);
    head.writeUInt16LE(HUB.net, 6);
    head.writeUInt16LE(LOCAL.net, 8);
    head.writeUInt16LE(attr, 10);

    const dateField = Buffer.alloc(20);
    dateField.write(date, 'ascii');

    const strings = Buffer.from(
        `${to}\x00${from}\x00${subject}\x00${body}\x00`,
        'latin1'
    );
    return Buffer.concat([head, dateField, strings]);
}

describe('ftn_bso — importMailToArea', function () {
    this.timeout(10000);

    let FtnPacket;
    let tmpDir;
    let testDb;
    let prevConfig;
    let prevMessageDb;
    let prevLog;
    let Message;
    let User;
    let getModule;
    let logged;
    let savedUser;
    let users; //  user_name (lower case) -> { id, name }

    before(() => {
        tmpDir = fs.mkdtempSync(paths.join(os.tmpdir(), 'enigma_ftnimport_'));
        prevConfig = configModule._pushTestConfig(makeConfig());

        //  message.js captures dbs.message at load, and ftn_mail_packet.js
        //  (which builds the parsed messages) and ftn_bso.js capture the
        //  Message class: the database goes in first, then all three are
        //  reloaded in that order (and dropped again in after()).
        const dbModule = require('../core/database.js');
        prevMessageDb = dbModule.dbs.message;
        testDb = new Database(':memory:');
        testDb.pragma('foreign_keys = ON');
        dbModule.initMessageDatabase(testDb);
        dbModule.dbs.message = testDb;

        //  every level: bunyan's live on the prototype, which Object.assign
        //  does not copy
        logged = [];
        prevLog = loggerModule.log;
        const collect =
            level =>
            (...a) =>
                logged.push({ level, a });
        loggerModule.log = Object.assign({}, prevLog, {
            trace: () => {},
            debug: () => {},
            info: collect('info'),
            warn: collect('warn'),
            error: collect('error'),
            child: () => loggerModule.log,
        });

        RELOADED.forEach(m => delete require.cache[require.resolve(m)]);
        Message = require('../core/message.js');
        FtnPacket = require('../core/ftn_mail_packet.js');
        ({ getModule } = require('../core/scanner_tossers/ftn_bso.js'));

        //  The user database is not what is under test: answer the two
        //  lookups NetMail delivery makes from a table here.
        User = require('../core/user.js');
        savedUser = {
            getUserIdAndNameByLookup: User.getUserIdAndNameByLookup,
            getUserName: User.getUserName,
        };
        User.getUserIdAndNameByLookup = (lookup, cb) => {
            const u = users[String(lookup).toLowerCase()];
            //  as the real lookups answer for a name they do not find
            return u
                ? cb(null, u.id, u.name)
                : cb(Errors.DoesNotExist(`No user "${lookup}"`));
        };
        User.getUserName = (userId, cb) => {
            const u = Object.values(users).find(x => x.id === userId);
            return u ? cb(null, u.name) : cb(new Error('No matching user ID'));
        };
    });

    after(() => {
        Object.assign(User, savedUser);
        configModule._popTestConfig(prevConfig);
        loggerModule.log = prevLog;
        RELOADED.forEach(m => delete require.cache[require.resolve(m)]);
        require('../core/database.js').dbs.message = prevMessageDb;
        testDb.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    let mod;
    let seq = 0;

    beforeEach(() => {
        logged.length = 0;
        testDb.exec('DELETE FROM message_meta; DELETE FROM message;');
        users = {
            sysop: { id: User.RootUserID, name: 'SysOp' },
            'nigel reed': { id: 7, name: 'Nigel Reed' },
        };
        mod = new getModule();
        mod.moduleConfig = makeConfig().scannerTossers.ftn_bso;
    });

    //  Subjects double as identities: the message UUID is derived from area,
    //  timestamp, subject and body, so fixtures must differ in one of them.
    function subject(label) {
        return `${label} ${++seq}`;
    }

    function writePacket(messages, { password = HUB_PASSWORD, dest = LOCAL } = {}) {
        const ph = new FtnPacket.PacketHeader(HUB, dest, '2+');
        ph.password = password;
        const packetPath = paths.join(tmpDir, `p${++seq}.pkt`);
        fs.writeFileSync(
            packetPath,
            Buffer.concat([
                new FtnPacket.Packet().getPacketHeaderBuffer(ph),
                ...messages.map(packedMessage),
                Buffer.from([0x00, 0x00]),
            ])
        );
        return packetPath;
    }

    function importPacket(packetPath) {
        return new Promise(resolve =>
            mod.importMessagesFromPacketFile(packetPath, '', err => resolve(err))
        );
    }

    function echo(label, kludges = '') {
        const s = subject(label);
        return { subject: s, body: `AREA:FSX_GEN\r${kludges}Body of ${s}\r` };
    }

    function netmail(label, { to = 'Nigel Reed', intl = true, kludges = '' } = {}) {
        const s = subject(label);
        const intlLine = intl ? '\x01INTL 21:1/121 21:1/100\r' : '';
        return {
            to,
            subject: s,
            attr: Attr.Private,
            body: `${intlLine}${kludges}Body of ${s}\r`,
        };
    }

    function stored(subjectText) {
        const row = testDb
            .prepare('SELECT * FROM message WHERE subject = ?;')
            .get(subjectText);
        if (!row) {
            return undefined;
        }
        const meta = {};
        testDb
            .prepare(
                'SELECT meta_category, meta_name, meta_value FROM message_meta WHERE message_id = ?;'
            )
            .all(row.message_id)
            .forEach(m => {
                meta[`${m.meta_category}.${m.meta_name}`] = m.meta_value;
            });
        return Object.assign(row, { meta });
    }

    function messageCount() {
        return testDb.prepare('SELECT COUNT(*) AS n FROM message;').get().n;
    }

    // ─── EchoMail ────────────────────────────────────────────────────────────

    it('imports EchoMail into the mapped area, flagged Imported', async () => {
        const m = echo('echo', '\x01MSGID: 21:1/100 0000aaaa\r');
        const err = await importPacket(writePacket([m]));
        assert.ok(!err, err && err.message);

        const row = stored(m.subject);
        assert.ok(row, 'the message should be in the base');
        assert.equal(row.area_tag, 'fsx_gen');
        assert.equal(row.meta['FtnKludge.MSGID'], '21:1/100 0000aaaa');
        assert.equal(
            row.meta['System.state_flags0'],
            String(Message.StateFlags0.Imported)
        );
        assert.equal(row.meta['System.external_flavor'], Message.AddressFlavor.FTN);
    });

    it('refuses a MSGID already in the base (DUPE_MSGID)', async () => {
        const first = echo('original', '\x01MSGID: 21:1/100 0000bbbb\r');
        assert.ok(!(await importPacket(writePacket([first]))));

        //  Different subject and body, so not a UUID collision: only the
        //  MSGID says it is the same message.
        const again = echo('resent', '\x01MSGID: 21:1/100 0000bbbb\r');
        const err = await importPacket(writePacket([again]));

        assert.ok(!err, 'a duplicate is skipped, not a packet failure');
        assert.ok(stored(first.subject));
        assert.equal(
            stored(again.subject),
            undefined,
            'the duplicate must not be stored'
        );
        assert.equal(messageCount(), 1);
        assert.ok(
            logged.some(
                l => 'info' === l.level && /Skipping duplicate message/.test(l.a[1])
            ),
            'and it is counted as a duplicate'
        );
    });

    it('reports a duplicate MSGID with the DUPE_MSGID code', async () => {
        //  importPacketEntries treats DUPE_MSGID and a UUID constraint alike;
        //  call importMailToArea directly to see which one it was.
        const first = echo('code original', '\x01MSGID: 21:1/100 0000cccc\r');
        assert.ok(!(await importPacket(writePacket([first]))));

        const message = new Message({
            toUserName: 'All',
            fromUserName: 'Someone',
            subject: subject('code dupe'),
            message: 'a different body',
        });
        message.meta.FtnProperty = {
            ftn_dest_network: LOCAL.net,
            ftn_dest_node: LOCAL.node,
            ftn_area: 'FSX_GEN',
        };
        message.meta.FtnKludge = { MSGID: '21:1/100 0000cccc' };

        const err = await new Promise(resolve =>
            mod.importMailToArea({ localAreaTag: 'fsx_gen' }, {}, message, resolve)
        );
        assert.ok(err);
        assert.equal(err.code, 'DUPE_MSGID');
    });

    it('imports a message with no MSGID without a dupe check', async () => {
        const a = echo('no msgid a');
        const b = echo('no msgid b');
        assert.ok(!(await importPacket(writePacket([a, b]))));
        assert.equal(messageCount(), 2);
    });

    it('skips a message with no MSGID that is already stored, and imports the rest', async () => {
        //  No MSGID, so only the message UUID (area, date, subject, body) says
        //  it is the same message: better-sqlite3 reports that as
        //  SQLITE_CONSTRAINT_UNIQUE, which used to fail the whole packet.
        const first = echo('already here');
        assert.ok(!(await importPacket(writePacket([first]))));

        const fresh = echo('new one');
        logged.length = 0;
        const err = await importPacket(writePacket([first, fresh]));

        assert.ok(!err, err && `the packet must not be rejected: ${err.message}`);
        assert.ok(stored(fresh.subject), 'the message after the duplicate imports');
        assert.equal(messageCount(), 2);
        assert.ok(
            logged.some(
                l => 'info' === l.level && /Skipping duplicate message/.test(l.a[1])
            ),
            'the duplicate is counted as a duplicate'
        );
        assert.ok(
            logged.some(
                l =>
                    'info' === l.level &&
                    /imported with 1 new message\(s\), 1 duplicate\(s\) skipped/.test(
                        l.a[1]
                    )
            ),
            'and the packet reports it so'
        );
    });

    it('rejects a packet whose message fails to store for another constraint', async () => {
        //  NOT NULL and the like mean the message was not stored: a failure,
        //  not a duplicate to skip
        const rejectDir = paths.join(tmpDir, `reject${++seq}`);
        const inbound = paths.join(tmpDir, `inbound${seq}`);
        fs.mkdirSync(inbound);
        mod.moduleConfig = Object.assign(makeConfig().scannerTossers.ftn_bso, {
            paths: { reject: rejectDir },
        });
        fs.renameSync(writePacket([echo('not stored')]), paths.join(inbound, 'a.pkt'));

        const origPersist = Message.prototype.persist;
        Message.prototype.persist = function (cb) {
            const err = new Error('NOT NULL constraint failed: message.subject');
            err.code = 'SQLITE_CONSTRAINT_NOTNULL';
            return cb(err);
        };
        try {
            await new Promise(resolve =>
                mod.importPacketFilesFromDirectory(inbound, '', null, resolve)
            );
        } finally {
            Message.prototype.persist = origPersist;
        }

        assert.ok(
            !logged.some(l => /Skipping duplicate message/.test(l.a[1])),
            'not counted as a duplicate'
        );
        assert.ok(
            logged.some(l => 'warn' === l.level && /reported 1 error/.test(l.a[1])),
            'reported as a failure'
        );
        assert.deepEqual(
            fs.readdirSync(rejectDir).map(f => f.replace(/--.*-a\.pkt$/, '')),
            ['reject-pkt'],
            'and the packet is rejected'
        );
    });

    it('counts a message in the system stats only once it is stored', async () => {
        const StatLog = require('../core/stat_log.js');
        const origIncrement = StatLog.incrementNonPersistentSystemStat;
        const counted = [];
        StatLog.incrementNonPersistentSystemStat = name => counted.push(name);
        try {
            const msg = echo('counted once'); //  no MSGID: a dupe by UUID
            assert.ok(!(await importPacket(writePacket([msg]))));
            assert.ok(!(await importPacket(writePacket([msg]))));
        } finally {
            StatLog.incrementNonPersistentSystemStat = origIncrement;
        }

        assert.equal(messageCount(), 1);
        assert.equal(counted.length, 2, counted.join(', ')); //  total + today, once
    });

    it('tosses a kept toolong copy again once the limit is raised (#1293)', async () => {
        const rejectDir = paths.join(tmpDir, `reject${++seq}`);
        const inbound = paths.join(tmpDir, `inbound${seq}`);
        fs.mkdirSync(rejectDir);
        fs.mkdirSync(inbound);
        mod.moduleConfig = Object.assign(makeConfig().scannerTossers.ftn_bso, {
            paths: { reject: rejectDir },
            maxMessageLength: 16384,
        });

        const long = echo('long', '\x01MSGID: 21:1/100 0000dd01\r');
        long.body += `${'x'.repeat(20000)}\r`;
        const others = [
            echo('with msgid', '\x01MSGID: 21:1/100 0000dd02\r'),
            echo('without msgid'), //  a duplicate by its message UUID alone
            netmail('netmail with msgid', { kludges: '\x01MSGID: 21:1/100 0000dd03\r' }),
            netmail('netmail without msgid'),
        ];
        fs.renameSync(
            writePacket([others[0], others[1], long, others[2], others[3]]),
            paths.join(inbound, 'abcd0001.pkt')
        );

        const toss = () =>
            new Promise(resolve =>
                mod.importPacketFilesFromDirectory(inbound, '', null, resolve)
            );

        //  first toss: everything but the long message, and a copy kept
        let err = await toss();
        assert.ok(!err, err && err.message);
        assert.equal(messageCount(), 4);
        assert.equal(stored(long.subject), undefined);
        assert.deepEqual(fs.readdirSync(inbound), []);
        const kept = fs.readdirSync(rejectDir);
        assert.equal(kept.length, 1, kept.join(', '));
        assert.match(kept[0], /^toolong-pkt--/);

        //  the sysop raises the limit and puts the copy back in the inbound
        mod.moduleConfig.maxMessageLength = 1024 * 1024;
        fs.renameSync(paths.join(rejectDir, kept[0]), paths.join(inbound, kept[0]));
        logged.length = 0;

        err = await toss();
        assert.ok(!err, err && err.message);
        assert.equal(messageCount(), 5, 'only the long message is new');
        assert.ok(stored(long.subject));
        assert.ok(
            logged.some(
                l =>
                    'info' === l.level &&
                    /imported with 1 new message\(s\), 4 duplicate\(s\) skipped/.test(
                        l.a[1]
                    )
            ),
            'the rest are counted as duplicates'
        );
        assert.deepEqual(fs.readdirSync(rejectDir), [], 'nothing rejected or kept');
        assert.deepEqual(fs.readdirSync(inbound), []);
    });

    // ─── Message UUIDs and the date field (#1300) ────────────────────────────

    //  A date field that neither the FTN formats nor Date.parse() can read
    const UNREADABLE_DATE = '?? ??? ??  ??:??:??';

    //  Runs |fn| with moment() -- the import time an unreadable date falls
    //  back to -- reading as |ms|
    async function atTime(ms, fn) {
        const origNow = moment.now;
        moment.now = () => ms;
        try {
            return await fn();
        } finally {
            moment.now = origNow;
        }
    }

    function storedUuid(subjectText) {
        const row = stored(subjectText);
        return row && row.message_uuid;
    }

    it('keeps the message UUID of a message whose date reads (#1300)', async () => {
        //  Message UUIDs drive duplicate detection and NNTP article mapping:
        //  these are the UUIDs such messages have always had.
        const pinned = [
            {
                subject: 'Pinned FTN date',
                body: 'AREA:FSX_GEN\rBody of a pinned message\r',
                date: '07 Oct 26  02:30:00',
                uuid: '418924cc-e97c-5ed5-bcd4-081a0e477ffe',
            },
            {
                //  not an FTN format, read by the Date.parse() fallback
                subject: 'Pinned other date',
                body: 'AREA:FSX_GEN\rBody of another pinned message\r',
                date: '7 Oct 2026 02:30',
                uuid: '581101a4-8beb-5bbb-a1bd-561971015439',
            },
        ];
        const err = await importPacket(writePacket(pinned));
        assert.ok(!err, err && err.message);

        for (const p of pinned) {
            assert.equal(storedUuid(p.subject), p.uuid, p.subject);
        }
    });

    it('stores a message with an unreadable date and no MSGID once, however often it is tossed (#1300)', async () => {
        const firstToss = Date.UTC(2026, 11, 8, 12, 0, 0);
        for (const date of [UNREADABLE_DATE, '']) {
            const m = Object.assign(echo('unreadable date'), { date });

            let err = await atTime(firstToss, () => importPacket(writePacket([m])));
            assert.ok(!err, err && err.message);

            //  the stored date is still the time it was first tossed
            const row = stored(m.subject);
            assert.ok(row, `stored (date field "${date}")`);
            assert.equal(moment(row.modified_timestamp).valueOf(), firstToss);

            //  from a second link, an hour later, or tossed again
            logged.length = 0;
            err = await atTime(firstToss + 60 * 60 * 1000, () =>
                importPacket(writePacket([m]))
            );
            assert.ok(!err, err && err.message);
            assert.equal(
                testDb
                    .prepare('SELECT COUNT(*) AS n FROM message WHERE subject = ?;')
                    .get(m.subject).n,
                1,
                `stored once (date field "${date}")`
            );
            assert.ok(
                logged.some(
                    l => 'info' === l.level && /Skipping duplicate message/.test(l.a[1])
                ),
                'the second copy is counted as a duplicate'
            );
        }
    });

    it('gives different messages with unreadable dates their own UUIDs (#1300)', async () => {
        //  the same unreadable date on two messages
        const a = Object.assign(echo('same date a'), { date: UNREADABLE_DATE });
        const b = Object.assign(echo('same date b'), { date: UNREADABLE_DATE });

        //  the same subject and text under two different unreadable dates
        const s = subject('two dates');
        const body = `AREA:FSX_GEN\rBody of ${s}\r`;
        const c = { subject: s, body, date: UNREADABLE_DATE };
        const d = { subject: s, body, date: '!! !!! !!  !!:!!:!!' };

        const err = await atTime(Date.UTC(2026, 11, 8, 12, 0, 0), () =>
            importPacket(writePacket([a, b, c, d]))
        );
        assert.ok(!err, err && err.message);
        assert.equal(messageCount(), 4);
        assert.equal(
            new Set(testDb.prepare('SELECT message_uuid FROM message;').pluck().all())
                .size,
            4
        );
    });

    it('resolves a REPLY kludge to the message it answers', async () => {
        const original = echo('question', '\x01MSGID: 21:1/100 0000dddd\r');
        const reply = echo(
            'answer',
            '\x01MSGID: 21:1/100 0000eeee\r\x01REPLY: 21:1/100 0000dddd\r'
        );
        //  separate packets in order, and in one packet: both must resolve
        assert.ok(!(await importPacket(writePacket([original]))));
        assert.ok(!(await importPacket(writePacket([reply]))));

        assert.equal(
            stored(reply.subject).reply_to_message_id,
            stored(original.subject).message_id
        );
    });

    it('resolves a REPLY to a message earlier in the same packet', async () => {
        const original = echo('same packet q', '\x01MSGID: 21:1/100 0000f001\r');
        const reply = echo('same packet a', '\x01REPLY: 21:1/100 0000f001\r');
        assert.ok(!(await importPacket(writePacket([original, reply]))));

        assert.equal(
            stored(reply.subject).reply_to_message_id,
            stored(original.subject).message_id
        );
    });

    it('leaves a REPLY it cannot resolve as no reply', async () => {
        const reply = echo('orphan', '\x01REPLY: 21:1/100 0badf00d\r');
        assert.ok(!(await importPacket(writePacket([reply]))));
        assert.equal(stored(reply.subject).reply_to_message_id, 0);
        assert.equal(stored(reply.subject).meta['FtnKludge.REPLY'], '21:1/100 0badf00d');
    });

    it('does not guess when a REPLY matches more than one message', async () => {
        //  Two messages already carrying the same MSGID (allowDupes, or an
        //  older import): the reply is stored but linked to neither.
        for (const label of ['twin 1', 'twin 2']) {
            const message = new Message({
                areaTag: 'fsx_gen',
                toUserName: 'All',
                fromUserName: 'x',
                subject: subject(label),
                message: 'twin',
            });
            message.meta.FtnKludge = { MSGID: '21:1/100 00007777' };
            await new Promise((resolve, reject) =>
                message.persist(err => (err ? reject(err) : resolve()))
            );
        }

        const reply = echo('ambiguous', '\x01REPLY: 21:1/100 00007777\r');
        assert.ok(!(await importPacket(writePacket([reply]))));
        assert.equal(stored(reply.subject).reply_to_message_id, 0);
        assert.ok(
            logged.some(l => 'warn' === l.level && /2:n MSGIDs/.test(l.a[1])),
            'and says why'
        );
    });

    // ─── where it is addressed ──────────────────────────────────────────────

    it('refuses a packet that is not addressed to us', async () => {
        const m = echo('misrouted');
        const err = await importPacket(writePacket([m], { dest: ELSEWHERE }));
        assert.ok(err);
        assert.match(err.message, /No local configuration for packet addressed to/);
        assert.equal(messageCount(), 0);
    });

    it('refuses a message whose destination is not one of ours', async () => {
        //  The packet header check above runs first on the packet path; this
        //  is importMailToArea's own check, which reads the same address as
        //  recorded on the message.
        const message = new Message({
            toUserName: 'Nigel Reed',
            fromUserName: 'Someone',
            subject: subject('not for us'),
            message: 'body',
        });
        message.meta.FtnProperty = {
            ftn_dest_network: ELSEWHERE.net,
            ftn_dest_node: ELSEWHERE.node,
            ftn_attr_flags: Attr.Private,
        };
        message.meta.FtnKludge = { INTL: '21:1/999 21:1/100' };

        const err = await new Promise(resolve =>
            mod.importMailToArea(
                { localAreaTag: Message.WellKnownAreaTags.Private },
                {},
                message,
                resolve
            )
        );
        assert.ok(err);
        assert.match(err.message, /destination is not us/);
        assert.equal(messageCount(), 0);
    });

    // ─── NetMail delivery ───────────────────────────────────────────────────

    it('delivers NetMail to the local user it names', async () => {
        const m = netmail('for nigel', { to: 'nigel reed' });
        const err = await importPacket(writePacket([m]));
        assert.ok(!err, err && err.message);

        const row = stored(m.subject);
        assert.equal(row.area_tag, Message.WellKnownAreaTags.Private);
        assert.equal(row.meta['System.local_to_user_id'], '7');
        assert.equal(row.meta['System.remote_from_user'], '21:1/100');
        assert.equal(row.to_user_name, 'nigel reed', 'the name is kept as addressed');
    });

    it('records a point origin from FMPT', async () => {
        const m = netmail('from a point', { kludges: '\x01FMPT 3\r' });
        assert.ok(!(await importPacket(writePacket([m]))));
        assert.equal(stored(m.subject).meta['System.remote_from_user'], '21:1/100.3');
    });

    it('refuses NetMail without an INTL line', async () => {
        const m = netmail('no intl', { intl: false });
        const err = await importPacket(writePacket([m]));
        assert.ok(err);
        assert.match(err.message, /without valid INTL/);
        assert.equal(messageCount(), 0);
    });

    //  #1468: it used to fail the packet, and take the messages after it
    //  with it. See ftn_netmail_transit.test.js for the rest of the packet.
    it('does not deliver NetMail for a user that does not exist', async () => {
        const m = netmail('nobody', { to: 'No Such Person' });
        const err = await importPacket(writePacket([m]));
        assert.ok(!err, err && err.message);
        assert.equal(messageCount(), 0);
        assert.ok(
            logged.some(
                l =>
                    'warn' === l.level &&
                    /NetMail for "No Such Person" not delivered/.test(l.a[1])
            )
        );
    });

    it('delivers NetMail addressed only to our FTN address to the SysOp', async () => {
        const m = netmail('to an address', { to: '21:1/121' });

        let err;
        let thrown;
        try {
            err = await importPacket(writePacket([m]));
        } catch (e) {
            thrown = e;
        }
        assert.ok(!thrown, thrown && thrown.message);
        assert.ok(!err, err && err.message);

        const row = stored(m.subject);
        assert.ok(row, 'the message should be in the base');
        assert.equal(row.meta['System.local_to_user_id'], String(User.RootUserID));
        assert.equal(row.to_user_name, 'SysOp');
    });

    // ─── packet password ────────────────────────────────────────────────────

    it('refuses a packet without the password configured for its sender', async () => {
        const m = echo('bad password');
        const err = await importPacket(writePacket([m], { password: 'WRONG' }));
        assert.ok(err);
        assert.match(err.message, /password mismatch/);
        assert.equal(messageCount(), 0);
        assert.ok(
            logged.some(l => 'warn' === l.level && /password mismatch/.test(l.a[1]))
        );
    });

    it('refuses a packet with no password when one is configured', async () => {
        const err = await importPacket(
            writePacket([echo('no password')], { password: '' })
        );
        assert.ok(err);
        assert.equal(messageCount(), 0);
    });

    it('compares the packet password without regard to case', async () => {
        const m = echo('case password');
        const err = await importPacket(
            writePacket([m], { password: HUB_PASSWORD.toLowerCase() })
        );
        assert.ok(!err, err && err.message);
        assert.ok(stored(m.subject));
    });
});
