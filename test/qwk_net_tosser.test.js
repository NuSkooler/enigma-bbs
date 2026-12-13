'use strict';

const { strict: assert } = require('assert');
const fs = require('fs');
const os = require('os');
const paths = require('path');
const moment = require('moment');
const Database = require('better-sqlite3');

const ArchiveUtil = require('../core/archive_util.js');
const { startFakeFtpServer } = require('./helpers/fake_ftp_server.js');
const configModule = require('../core/config.js');

//
//  The QWK network node tosser with a directory transport (#32): a hub's
//  packet (VERT.QWK) in the inbound directory is tossed into the mapped
//  areas; new local messages go out in VERT.REP in the outbound directory.
//
//  Packets here are directories: the archiver is stubbed to copy files, so
//  no zip is needed and the tests look at exactly what would be packed.
//

const BlockSize = 128;
const QWKLF = 0xe3;
const pad = (value, length) => `${value}`.padEnd(length).substr(0, length);

//  a message as a hub writes it into MESSAGES.DAT
const qwkMessage = ({
    num,
    conf,
    status = ' ',
    to = 'All',
    from = 'Mickey',
    subject = 'Hello',
    date = '12-09-2614:30',
    kludges = [],
    text = 'Hello from the hub.',
    replyTo = 0,
}) => {
    const body = [...kludges, ...text.split('\n')].join('\n') + '\n';
    const encoded = Buffer.from(
        body.replace(/\n/g, String.fromCharCode(QWKLF)),
        'latin1'
    );
    const textBlocks = Math.ceil(encoded.length / BlockSize) || 1;
    const header = Buffer.alloc(BlockSize, 0x20);
    header.write(status, 0, 'ascii');
    header.write(pad(num, 7), 1, 'ascii');
    header.write(pad(date, 13), 8, 'ascii');
    header.write(pad(to, 25), 21, 'ascii');
    header.write(pad(from, 25), 46, 'ascii');
    header.write(pad(subject, 25), 71, 'ascii');
    header.write(pad('', 12), 96, 'ascii');
    header.write(pad(replyTo, 8), 108, 'ascii');
    header.write(pad(textBlocks + 1, 6), 116, 'ascii');
    header.writeUInt8(0xe1, 122);
    header.writeUInt16LE(conf, 123);
    const blocks = Buffer.alloc(textBlocks * BlockSize, 0x20);
    encoded.copy(blocks);
    return Buffer.concat([header, blocks]);
};

const controlDat = () =>
    [
        'Vertrauen',
        'Los Angeles, CA',
        '000-000-0000',
        'Digital Man, Sysop',
        '00000,VERT',
        '12-10-2026,10:00:00',
        'SEALINK',
        '',
        '0',
        '0',
        '1',
        '2001',
        'General',
        '2002',
        'Advertisements',
        '',
    ].join('\r\n');

//  a hub packet directory: |dir|/|name| holding MESSAGES.DAT and CONTROL.DAT
const writeHubPacket = (dir, name, messages, headersDat = null) => {
    const packet = paths.join(dir, name);
    fs.mkdirSync(packet);
    fs.writeFileSync(
        paths.join(packet, 'MESSAGES.DAT'),
        Buffer.concat([Buffer.alloc(BlockSize, 0x20), ...messages.map(qwkMessage)])
    );
    fs.writeFileSync(paths.join(packet, 'CONTROL.DAT'), controlDat());
    if (headersDat) {
        fs.writeFileSync(paths.join(packet, 'HEADERS.DAT'), headersDat);
    }
    return packet;
};

const makeConfig = root => ({
    debug: { assertsEnabled: false },
    general: { boardName: 'Sea Link' },
    messageConferences: {
        dove: {
            name: 'DOVE-Net',
            desc: 'DOVE-Net',
            areas: {
                dove_gen: { name: 'General', desc: 'General' },
                dove_ads: { name: 'Ads', desc: 'Ads' },
                local_only: { name: 'Local', desc: 'Local' },
            },
        },
    },
    messageNetworks: {
        qwk: {
            areas: {
                dove_gen: { conference: 2001 },
                dove_ads: { conference: 2002 },
            },
        },
    },
    scannerTossers: {
        qwk_net: {
            paths: {
                inbound: paths.join(root, 'in'),
                outbound: paths.join(root, 'out'),
                reject: paths.join(root, 'reject'),
            },
            schedule: {},
            hubs: { VERT: { qwkId: 'SEALINK', domain: 'sealink.example' } },
        },
    },
});

describe('QWK network node tosser (qwk_net)', () => {
    const privateModules = [
        '../core/message.js',
        '../core/message_area.js',
        '../core/stat_log.js',
        '../core/qwk_mail_packet.js',
        '../core/scanner_tossers/qwk_net.js',
    ].map(m => require.resolve(m));

    let savedModules;
    let previousConfig;
    let prevMessageDb;
    let db;
    let root;
    let Message;
    let QWKPacketReader;
    let tosser;
    let realGetInstance;
    let User;
    let savedUser;

    const inbound = () => paths.join(root, 'in');
    const outbound = () => paths.join(root, 'out');

    before(() => {
        realGetInstance = ArchiveUtil.getInstance;
        root = fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-qwknet-'));
        previousConfig = configModule._pushTestConfig(makeConfig(root));

        const dbModule = require('../core/database.js');
        prevMessageDb = dbModule.dbs.message;
        db = new Database(':memory:');
        dbModule.initMessageDatabase(db);
        dbModule.dbs.message = db;

        savedModules = {};
        privateModules.forEach(m => {
            savedModules[m] = require.cache[m];
            delete require.cache[m];
        });
        const StatLog = require('../core/stat_log.js');
        StatLog.init = cb => cb(null);
        StatLog.getSystemStat = () => 'SysOp';
        Message = require('../core/message.js');
        ({ QWKPacketReader } = require('../core/qwk_mail_packet.js'));
        //  the user base is not what is under test: Guido (7) is local, and
        //  user 1 is the sysop
        User = require('../core/user.js');
        savedUser = {
            getUserIdAndNameByLookup: User.getUserIdAndNameByLookup,
            getUserName: User.getUserName,
        };
        User.getUserIdAndNameByLookup = (name, cb) =>
            'guido' === String(name).toLowerCase()
                ? cb(null, 7, 'Guido')
                : cb(new Error('no such user'));
        User.getUserName = (id, cb) =>
            1 === id ? cb(null, 'Sysop') : cb(new Error('no such user'));
        const { getModule } = require('../core/scanner_tossers/qwk_net.js');
        tosser = new getModule();

        //  "archives" are directories
        ArchiveUtil.getInstance = () => ({
            detectType: (path, done) => done(null, 'application/zip'),
            extractTo: (path, destDir, type, done) => {
                if (!fs.existsSync(path) || !fs.statSync(path).isDirectory()) {
                    return done(new Error('not an archive'));
                }
                fs.readdirSync(path).forEach(f =>
                    fs.copyFileSync(paths.join(path, f), paths.join(destDir, f))
                );
                done(null);
            },
            compressTo: (format, packetPath, files, workDir, done) => {
                fs.mkdirSync(packetPath);
                files.forEach(f =>
                    fs.copyFileSync(paths.join(workDir, f), paths.join(packetPath, f))
                );
                done(null);
            },
        });
    });

    after(done => {
        if (savedUser) {
            Object.assign(User, savedUser);
        }
        if (realGetInstance) {
            ArchiveUtil.getInstance = realGetInstance;
        }
        const shutdown = tosser ? cb => tosser.shutdown(cb) : cb => cb();
        shutdown(() => {
            configModule._popTestConfig(previousConfig);
            require('../core/database.js').dbs.message = prevMessageDb;
            db.close();
            privateModules.forEach(m => {
                if (savedModules[m]) {
                    require.cache[m] = savedModules[m];
                } else {
                    delete require.cache[m];
                }
            });
            fs.rmSync(root, { recursive: true, force: true });
            done();
        });
    });

    const rows = sql => db.prepare(sql).all();
    const meta = (messageId, category, name) =>
        db
            .prepare(
                'SELECT meta_value AS v FROM message_meta WHERE message_id = ? AND meta_category = ? AND meta_name = ?'
            )
            .get(messageId, category, name)?.v;

    const persist = fields =>
        new Promise((resolve, reject) => {
            const message = new Message(
                Object.assign(
                    {
                        toUserName: 'All',
                        fromUserName: 'Guido',
                        modTimestamp: moment.parseZone('2026-12-10T19:00:00+01:00'),
                    },
                    fields
                )
            );
            message.persist((err, id) => (err ? reject(err) : resolve(id)));
        });

    const importNow = () =>
        new Promise((resolve, reject) =>
            tosser.importNow((err, r) => (err ? reject(err) : resolve(r)))
        );
    const exportNow = () =>
        new Promise((resolve, reject) =>
            tosser.exportNow((err, r) => (err ? reject(err) : resolve(r)))
        );

    const hubMessages = [
        {
            num: 101,
            conf: 2001,
            subject: 'Welcome',
            kludges: ['@MSGID: <6757A1B2.101.dove-gen@vert.synchro.net>', '@TZ: c1e0'],
            text: 'First post.',
        },
        {
            num: 102,
            conf: 2002,
            subject: 'BBS ad',
            kludges: ['@MSGID: <6757A1B2.102.dove-ads@vert.synchro.net>'],
            text: 'Call my board.',
        },
        { num: 103, conf: 2099, subject: 'Unmapped', text: 'Nobody here.' },
        {
            num: 104,
            conf: 2001,
            status: '+',
            to: 'Guido',
            subject: 'Psst',
            text: 'Private.',
        },
        {
            num: 105,
            conf: 2001,
            subject: 'Went round',
            kludges: ['@VIA: VERT/SEALINK', '@MSGID: <x.105@elsewhere>'],
            text: 'Back again.',
        },
    ];

    it('does nothing and fails nothing when no hub is configured', done => {
        const conf = configModule.get();
        const hubs = conf.scannerTossers.qwk_net.hubs;
        conf.scannerTossers.qwk_net.hubs = {};
        const idle = new (require('../core/scanner_tossers/qwk_net.js').getModule)();
        idle.startup(err => {
            const configured = idle.isConfigured();
            conf.scannerTossers.qwk_net.hubs = hubs;
            assert.equal(err, null);
            assert.equal(configured, false);
            idle.shutdown(done);
        });
    });

    it('starts up, making its directories', done => {
        tosser.startup(err => {
            assert.equal(err, null);
            ['in', 'out', 'reject'].forEach(d =>
                assert.ok(fs.existsSync(paths.join(root, d)))
            );
            done();
        });
    });

    it('tosses a hub packet into the mapped areas, and removes it', async () => {
        writeHubPacket(inbound(), 'VERT.QWK', hubMessages);
        const { results } = await importNow();
        assert.equal(results.length, 1);
        assert.deepEqual(
            {
                imported: results[0].imported,
                unmapped: results[0].unmapped,
                private: results[0].private,
                loop: results[0].loop,
                duplicate: results[0].duplicate,
                failed: results[0].failed,
            },
            { imported: 2, unmapped: 1, private: 1, loop: 1, duplicate: 0, failed: 0 }
        );
        assert.ok(!fs.existsSync(paths.join(inbound(), 'VERT.QWK')));

        const stored = rows(
            "SELECT message_id, area_tag, subject FROM message WHERE area_tag <> 'private_mail' ORDER BY message_id"
        );
        assert.deepEqual(
            stored.map(r => [r.area_tag, r.subject]),
            [
                ['dove_gen', 'Welcome'],
                ['dove_ads', 'BBS ad'],
            ]
        );
        const welcome = stored[0].message_id;
        assert.equal(meta(welcome, 'System', 'state_flags0'), '1'); //  Imported
        assert.equal(meta(welcome, 'System', 'external_flavor'), 'qwk');
        assert.equal(
            meta(welcome, 'QwkKludge', '@MSGID'),
            '<6757A1B2.101.dove-gen@vert.synchro.net>'
        );
        assert.equal(meta(welcome, 'QwkProperty', 'qwk_msg_num'), '101');
    });

    it('delivers private mail to the local user it names', () => {
        const row = rows(
            "SELECT message_id, to_user_name FROM message WHERE area_tag = 'private_mail' AND subject = 'Psst'"
        )[0];
        assert.equal(row.to_user_name, 'Guido');
        assert.equal(meta(row.message_id, 'System', 'local_to_user_id'), '7');
        assert.equal(meta(row.message_id, 'System', 'remote_from_user'), 'Mickey@VERT');
        //  shown with the hub, so it never looks like a local user's
        assert.equal(
            rows(
                `SELECT from_user_name AS f FROM message WHERE message_id = ${row.message_id}`
            )[0].f,
            'Mickey@VERT'
        );
    });

    it('delivers private mail for no local user (the node QWK-ID) to the sysop', async () => {
        writeHubPacket(inbound(), 'VERT.QWK', [
            {
                num: 0,
                conf: 0,
                status: '+',
                to: 'SEALINK',
                from: 'SBBS',
                subject: 'REP packet',
                text: 'Your reply packet was imported.',
            },
        ]);
        const { results } = await importNow();
        assert.equal(results[0].private, 1);
        const row = rows(
            "SELECT message_id, area_tag, to_user_name FROM message WHERE subject = 'REP packet'"
        )[0];
        assert.equal(row.area_tag, 'private_mail');
        assert.equal(row.to_user_name, 'Sysop');
        assert.equal(meta(row.message_id, 'System', 'local_to_user_id'), '1');
        assert.equal(meta(row.message_id, 'QwkProperty', 'qwk_to_name'), 'SEALINK');
        assert.equal(meta(row.message_id, 'System', 'remote_from_user'), 'SBBS@VERT');
    });

    it('skips what it has already, by Message-ID, whatever packet it comes in', async () => {
        writeHubPacket(inbound(), 'VERT.QWK', hubMessages.slice(0, 2));
        const { results } = await importNow();
        assert.equal(results[0].imported, 0);
        assert.equal(results[0].duplicate, 2);
        assert.equal(
            rows("SELECT 1 FROM message WHERE area_tag <> 'private_mail'").length,
            2
        );
    });

    it('counts what it tosses in the system stats, private mail aside', async () => {
        const StatLog = require('../core/stat_log.js');
        const before = parseInt(StatLog.systemStats.message_post_total_count || 0, 10);
        const today = parseInt(StatLog.systemStats.message_post_today || 0, 10);
        writeHubPacket(inbound(), 'VERT.QWK', [
            {
                num: 151,
                conf: 2001,
                subject: 'Counted',
                kludges: ['@MSGID: <6757A1B2.151.dove-gen@vert.synchro.net>'],
                text: 'One.',
            },
            {
                num: 152,
                conf: 2001,
                status: '+',
                to: 'Guido',
                subject: 'Not counted',
                text: 'Two.',
            },
        ]);
        await importNow();
        assert.equal(
            parseInt(StatLog.systemStats.message_post_total_count, 10),
            before + 1
        );
        assert.equal(parseInt(StatLog.systemStats.message_post_today, 10), today + 1);
    });

    it('moves a packet it cannot read to the reject directory', async () => {
        fs.writeFileSync(paths.join(inbound(), 'VERT.QW1'), 'not a packet');
        const { results } = await importNow();
        assert.equal(results.length, 1);
        assert.ok(results[0].error);
        assert.ok(!fs.existsSync(paths.join(inbound(), 'VERT.QW1')));
        assert.equal(
            fs
                .readdirSync(paths.join(root, 'reject'))
                .filter(f => f.startsWith('VERT.QW1.')).length,
            1
        );
    });

    it('leaves alone files that are not this hub packets', async () => {
        fs.writeFileSync(paths.join(inbound(), 'OTHER.QWK'), 'x');
        const { results } = await importNow();
        assert.equal(results.length, 0);
        assert.ok(fs.existsSync(paths.join(inbound(), 'OTHER.QWK')));
        fs.unlinkSync(paths.join(inbound(), 'OTHER.QWK'));
    });

    it('starts exporting from now: history already in an area is not sent', async () => {
        const { results } = await exportNow();
        assert.equal(results[0].exported, 0);
        assert.equal(fs.readdirSync(outbound()).length, 0);
        const marks = rows(
            "SELECT area_tag, message_id FROM message_area_last_scan WHERE scan_toss = 'qwk_net:VERT' ORDER BY area_tag"
        );
        assert.deepEqual(
            marks.map(m => m.area_tag),
            ['dove_ads', 'dove_gen']
        );
    });

    it('sends new local posts in VERT.REP, replies naming what they answer', async () => {
        const welcome = rows(
            "SELECT message_id FROM message WHERE subject = 'Welcome'"
        )[0].message_id;
        await persist({ areaTag: 'dove_gen', subject: 'New topic', message: 'Hi all.' });
        await persist({
            areaTag: 'dove_gen',
            subject: 'Re: Welcome',
            message: 'Thanks!',
            replyToMsgId: welcome,
        });
        await persist({ areaTag: 'local_only', subject: 'Not networked', message: 'x' });

        const { results } = await exportNow();
        assert.equal(results[0].exported, 2);
        const rep = paths.join(outbound(), 'VERT.REP');
        assert.ok(fs.existsSync(rep));
        assert.deepEqual(fs.readdirSync(rep).sort(), ['VERT.MSG', 'headers.dat']);
        //  the temporary directory is gone
        assert.deepEqual(fs.readdirSync(outbound()), ['VERT.REP']);

        const messages = await new Promise((resolve, reject) => {
            const reader = new QWKPacketReader(rep, { mode: QWKPacketReader.Modes.REP });
            const got = [];
            reader.on('message', m => got.push(m));
            reader.on('error', reject);
            reader.on('done', () => resolve(got));
            reader.read();
        });
        assert.deepEqual(
            messages.map(m => m.subject),
            ['New topic', 'Re: Welcome']
        );
        messages.forEach(m =>
            assert.equal(Number(m.meta.QwkProperty.qwk_conf_num), 2001)
        );
        assert.match(messages[0].meta.QwkKludge['@MSGID'], /@sealink\.example>$/);
        assert.equal(
            messages[1].meta.QwkKludge['@REPLY'],
            '<6757A1B2.101.dove-gen@vert.synchro.net>'
        );

        //  the header's reply-to number is the hub's number for that message
        const msg = fs.readFileSync(paths.join(rep, 'VERT.MSG'));
        const replyHeader = (() => {
            let off = BlockSize;
            const headers = [];
            while (off < msg.length) {
                headers.push(msg.subarray(off, off + BlockSize));
                off += Number(msg.toString('ascii', off + 116, off + 122)) * BlockSize;
            }
            return headers[1];
        })();
        assert.equal(replyHeader.toString('ascii', 108, 116).trim(), '101');
    });

    it('waits while the last VERT.REP has not gone, then sends nothing twice', async () => {
        await persist({ areaTag: 'dove_ads', subject: 'Selling', message: 'A modem.' });
        let { results } = await exportNow();
        assert.equal(results[0].waiting, true);
        assert.equal(results[0].exported, 0);

        //  the transport takes it
        fs.rmSync(paths.join(outbound(), 'VERT.REP'), { recursive: true });
        ({ results } = await exportNow());
        assert.equal(results[0].exported, 1);

        fs.rmSync(paths.join(outbound(), 'VERT.REP'), { recursive: true });
        ({ results } = await exportNow());
        assert.equal(results[0].exported, 0);
        assert.equal(fs.readdirSync(outbound()).length, 0);
    });

    describe('threads', () => {
        const idOf = subject =>
            rows(`SELECT message_id FROM message WHERE subject = '${subject}'`)[0]
                .message_id;
        const parentOf = subject =>
            rows(
                `SELECT reply_to_message_id AS p FROM message WHERE subject = '${subject}'`
            )[0].p;

        it('links a reply by the hub number of what it answers, in the same packet', async () => {
            writeHubPacket(inbound(), 'VERT.QWK', [
                { num: 301, conf: 2001, subject: 'Thread start', text: 'Question?' },
                {
                    num: 302,
                    conf: 2001,
                    subject: 'Re: Thread start',
                    replyTo: 301,
                    text: 'Answer.',
                },
            ]);
            await importNow();
            assert.equal(parentOf('Re: Thread start'), idOf('Thread start'));
        });

        it('links a reply that came before what it answers, once that arrives', async () => {
            writeHubPacket(inbound(), 'VERT.QWK', [
                {
                    num: 312,
                    conf: 2002,
                    subject: 'Re: Early bird',
                    replyTo: 311,
                    text: 'Me first.',
                },
            ]);
            await importNow();
            assert.ok(!parentOf('Re: Early bird'));
            writeHubPacket(inbound(), 'VERT.QWK', [
                { num: 311, conf: 2002, subject: 'Early bird', text: 'The start.' },
            ]);
            await importNow();
            assert.equal(parentOf('Re: Early bird'), idOf('Early bird'));
        });

        it('links a reply by @REPLY to a message from an earlier packet', async () => {
            writeHubPacket(inbound(), 'VERT.QWK', [
                {
                    num: 321,
                    conf: 2001,
                    subject: 'Re: Welcome',
                    kludges: [
                        '@MSGID: <6757A1B2.321.dove-gen@vert.synchro.net>',
                        '@REPLY: <6757A1B2.101.dove-gen@vert.synchro.net>',
                    ],
                    text: 'Nice to be here.',
                },
            ]);
            await importNow();
            assert.equal(parentOf('Re: Welcome'), idOf('Welcome'));
        });

        it('takes Message-ID and In-Reply-To from HEADERS.DAT', async () => {
            writeHubPacket(
                inbound(),
                'VERT.QWK',
                [
                    {
                        num: 331,
                        conf: 2001,
                        subject: 'Re: New topic?',
                        text: 'Via headers.',
                    },
                ],
                [
                    '[80]',
                    //  (a section without Utf8 needs #1348)
                    'Utf8: false',
                    'Message-ID: <6757A1B2.331.dove-gen@vert.synchro.net>',
                    'In-Reply-To: <6757A1B2.101.dove-gen@vert.synchro.net>',
                    '',
                ].join('\r\n')
            );
            await importNow();
            const id = idOf('Re: New topic?');
            assert.equal(
                meta(id, 'QwkKludge', '@MSGID'),
                '<6757A1B2.331.dove-gen@vert.synchro.net>'
            );
            assert.equal(
                meta(id, 'QwkKludge', '@REPLY'),
                '<6757A1B2.101.dove-gen@vert.synchro.net>'
            );
            assert.equal(parentOf('Re: New topic?'), idOf('Welcome'));
        });
    });

    it('never sends back what it imported', async () => {
        writeHubPacket(inbound(), 'VERT.QWK', [
            {
                num: 201,
                conf: 2001,
                subject: 'Fresh from the hub',
                kludges: ['@MSGID: <6757A1B2.201.dove-gen@vert.synchro.net>'],
                text: 'Hello again.',
            },
        ]);
        const { results: imported } = await importNow();
        assert.equal(imported[0].imported, 1);
        const { results } = await exportNow();
        assert.equal(results[0].exported, 0);
    });

    describe('export, alongside other networks and failures', () => {
        const rep = () => paths.join(outbound(), 'VERT.REP');
        const sent = () =>
            new Promise((resolve, reject) => {
                const reader = new QWKPacketReader(rep(), {
                    mode: QWKPacketReader.Modes.REP,
                });
                const got = [];
                reader.on('message', m => got.push(m));
                reader.on('error', reject);
                reader.on('done', () => {
                    fs.rmSync(rep(), { recursive: true });
                    resolve(got);
                });
                reader.read();
            });
        const exported = async () => {
            await exportNow();
            return fs.existsSync(rep()) ? (await sent()).map(m => m.subject) : [];
        };

        it('sends a local post that another network has already sent', async () => {
            //  ftn_bso's Exported, and the ActivityPub tosser's own bit
            await persist({
                areaTag: 'dove_gen',
                subject: 'Also an echo',
                message: 'x',
                meta: { System: { state_flags0: String(Message.StateFlags0.Exported) } },
            });
            await persist({
                areaTag: 'dove_gen',
                subject: 'Also federated',
                message: 'x',
                meta: {
                    System: {
                        state_flags0: String(Message.StateFlags0.ActivityPubExported),
                    },
                },
            });
            await persist({
                areaTag: 'dove_gen',
                subject: 'Imported elsewhere',
                message: 'x',
                meta: {
                    System: {
                        state_flags0: String(
                            Message.StateFlags0.Imported | Message.StateFlags0.Exported
                        ),
                    },
                },
            });
            assert.deepEqual(await exported(), ['Also an echo', 'Also federated']);
        });

        it('sends a message that could not be added with the next export, and those after it in order', async () => {
            const a = await persist({ areaTag: 'dove_gen', subject: 'A', message: 'x' });
            const b = await persist({ areaTag: 'dove_gen', subject: 'B', message: 'x' });
            await persist({ areaTag: 'dove_gen', subject: 'C', message: 'x' });
            await persist({ areaTag: 'dove_ads', subject: 'D', message: 'x' });
            const real = tosser._appendForExport;
            let failB = true;
            tosser._appendForExport = (writer, id, cb) =>
                id === b && failB
                    ? ((failB = false), cb(false))
                    : real.call(tosser, writer, id, cb);
            try {
                //  B fails: C waits with it, the other area goes on
                assert.deepEqual(await exported(), ['A', 'D']);
                assert.deepEqual(await exported(), ['B', 'C']);
                assert.deepEqual(await exported(), []);
            } finally {
                tosser._appendForExport = real;
            }
            assert.ok(a < b);
        });

        it('gives up on a message that never goes, so that its area moves on', async () => {
            const e = await persist({ areaTag: 'dove_gen', subject: 'E', message: 'x' });
            await persist({ areaTag: 'dove_gen', subject: 'F', message: 'x' });
            const real = tosser._appendForExport;
            tosser._appendForExport = (writer, id, cb) =>
                id === e ? cb(false) : real.call(tosser, writer, id, cb);
            try {
                assert.deepEqual(await exported(), []);
                assert.deepEqual(await exported(), []);
                assert.deepEqual(await exported(), ['F']);
                assert.deepEqual(await exported(), []);
            } finally {
                tosser._appendForExport = real;
            }
        });

        it('leaves no copy behind and moves no watermark when VERT.REP cannot be written', async () => {
            await persist({ areaTag: 'dove_gen', subject: 'Retried', message: 'x' });
            //  the module's own fs: the copy in outbound is renamed VERT.REP
            const gfs = require('graceful-fs');
            const realRename = gfs.renameSync;
            gfs.renameSync = () => {
                const err = new Error('EPERM: operation not permitted');
                err.code = 'EPERM';
                throw err;
            };
            let first;
            try {
                first = await exportNow();
            } finally {
                gfs.renameSync = realRename;
            }
            assert.match(first.results[0].error, /EPERM/);
            assert.deepEqual(fs.readdirSync(outbound()), []);
            assert.deepEqual(await exported(), ['Retried']);
        });

        it('never renames over a VERT.REP that appeared during the export', async () => {
            await persist({ areaTag: 'dove_gen', subject: 'Later', message: 'x' });
            const real = tosser._appendForExport;
            tosser._appendForExport = (writer, messageId, cb) => {
                //  another writer, while this export runs
                fs.writeFileSync(rep(), 'theirs');
                return real.call(tosser, writer, messageId, cb);
            };
            let first;
            try {
                first = await exportNow();
            } finally {
                tosser._appendForExport = real;
            }
            assert.match(first.results[0].error, /appeared during the export/);
            assert.equal(fs.readFileSync(rep(), 'utf8'), 'theirs');
            assert.deepEqual(fs.readdirSync(outbound()), ['VERT.REP']);
            fs.unlinkSync(rep());
            //  the watermark stayed: the message goes in the next one
            assert.deepEqual(await exported(), ['Later']);
        });

        it('removes copies an unfinished export left, but not one still being made', async () => {
            fs.mkdirSync(outbound(), { recursive: true });
            const stale = paths.join(outbound(), '.VERT.REP.0000-stale.part');
            const fresh = paths.join(outbound(), '.VERT.REP.0000-fresh.part');
            fs.writeFileSync(stale, 'x');
            fs.writeFileSync(fresh, 'x');
            const old = (Date.now() - tosser.exportTimeoutMs - 60000) / 1000;
            fs.utimesSync(stale, old, old);
            try {
                await persist({ areaTag: 'dove_gen', subject: 'Swept', message: 'x' });
                assert.deepEqual(await exported(), ['Swept']);
                assert.equal(fs.existsSync(stale), false);
                assert.equal(fs.existsSync(fresh), true);
            } finally {
                fs.rmSync(fresh, { force: true });
            }
        });

        it('runs one export at a time, whoever asks', async () => {
            await persist({ areaTag: 'dove_gen', subject: 'G', message: 'x' });
            const real = tosser._exportHub;
            let running = 0;
            let most = 0;
            tosser._exportHub = (hubId, cb) => {
                running += 1;
                most = Math.max(most, running);
                real.call(tosser, hubId, (err, summary) => {
                    running -= 1;
                    cb(err, summary);
                });
            };
            try {
                const one = new Promise(r => tosser.exportHub('VERT', (...a) => r(a)));
                const two = new Promise(r => tosser.exportHub('VERT', (...a) => r(a)));
                const [[err1, s1], [err2, s2]] = await Promise.all([one, two]);
                assert.equal(err1, null);
                assert.equal(err2, null);
                assert.equal(most, 1);
                //  the first wrote it, the second found it waiting to go
                assert.equal(s1.exported, 1);
                assert.equal(s2.waiting, true);
            } finally {
                tosser._exportHub = real;
            }
            assert.deepEqual(
                (await sent()).map(m => m.subject),
                ['G']
            );
        });

        it('follows an export asked for while one runs with another', async () => {
            await persist({ areaTag: 'dove_ads', subject: 'H', message: 'x' });
            const first = exportNow();
            const second = await exportNow();
            assert.equal(second.ran, false);
            await first;
            fs.rmSync(rep(), { recursive: true });
            await persist({ areaTag: 'dove_ads', subject: 'I', message: 'x' });
            //  the run that follows picks I up, without the schedule
            await new Promise(r => setTimeout(r, 200));
            assert.deepEqual(
                (await sent()).map(m => m.subject),
                ['I']
            );
        });

        it('links the hub reply to a post written here', async () => {
            await persist({
                areaTag: 'dove_gen',
                subject: 'Ours',
                message: 'Asked here.',
            });
            const [ours] = await (async () => {
                await exportNow();
                return sent();
            })();
            const ourId = ours.meta.QwkKludge['@MSGID'];
            assert.match(ourId, /^<\d+\.[0-9a-f-]{36}@sealink\.example>$/);
            writeHubPacket(inbound(), 'VERT.QWK', [
                {
                    num: 501,
                    conf: 2001,
                    subject: 'Re: Ours',
                    kludges: [
                        '@MSGID: <6757A1B2.501.dove-gen@vert.synchro.net>',
                        `@REPLY: ${ourId}`,
                    ],
                    text: 'Answered there.',
                },
            ]);
            await importNow();
            const parent = rows(
                "SELECT reply_to_message_id AS p FROM message WHERE subject = 'Re: Ours'"
            )[0].p;
            const ourRow = rows(
                "SELECT message_id FROM message WHERE subject = 'Ours'"
            )[0];
            assert.equal(parent, ourRow.message_id);
        });

        it('keeps a packet whose messages could not all be stored, in reject', async () => {
            const real = tosser._persistImported;
            tosser._persistImported = (message, cb) =>
                'Breaks' === message.subject
                    ? cb(new Error('database is locked'))
                    : real.call(tosser, message, cb);
            writeHubPacket(inbound(), 'VERT.QWK', [
                {
                    num: 601,
                    conf: 2001,
                    subject: 'Fine',
                    kludges: ['@MSGID: <6757A1B2.601.dove-gen@vert.synchro.net>'],
                    text: 'ok',
                },
                {
                    num: 602,
                    conf: 2001,
                    subject: 'Breaks',
                    kludges: ['@MSGID: <6757A1B2.602.dove-gen@vert.synchro.net>'],
                    text: 'not ok',
                },
            ]);
            let results;
            try {
                ({ results } = await importNow());
            } finally {
                tosser._persistImported = real;
            }
            assert.equal(results[0].imported, 1);
            assert.equal(results[0].failed, 1);
            assert.deepEqual(fs.readdirSync(inbound()), []);
            const kept = fs
                .readdirSync(paths.join(root, 'reject'))
                .filter(f => f.startsWith('VERT.QWK.'));
            assert.equal(kept.length, 1);

            //  tossed again, it adds only what was missing
            const again = paths.join(inbound(), 'VERT.QWK');
            fs.renameSync(paths.join(root, 'reject', kept[0]), again);
            ({ results } = await importNow());
            assert.equal(results[0].imported, 1);
            assert.equal(results[0].duplicate, 1);
            assert.equal(results[0].failed, 0);
        });
    });

    //
    //  The module's own transport: export, send VERT.REP, fetch VERT.QWK,
    //  toss. Packets travel as files here, so the stub archiver packs the
    //  files of a packet into one (JSON, name -> base64) for this part.
    //
    describe('nothing stops the export queue', () => {
        const qwk = () => configModule.get().messageNetworks.qwk;
        const hubs = () => configModule.get().scannerTossers.qwk_net.hubs;

        it('one export that throws fails alone; the next ones run', async () => {
            const real = tosser._exportHub;
            tosser._exportHub = () => {
                throw new TypeError('hub.toUpperCase is not a function');
            };
            let first;
            try {
                first = await exportNow();
            } finally {
                tosser._exportHub = real;
            }
            assert.equal(first.ran, true);
            assert.match(first.results[0].error, /toUpperCase/);
            const next = await exportNow();
            assert.equal(next.ran, true);
            assert.ok(!next.results[0].error);
        });

        it('an export that never calls back is given up on, and the queue goes on', async () => {
            const real = tosser._exportHub;
            tosser.exportTimeoutMs = 200;
            tosser._exportHub = () => null; //  a writer that never says ready
            let first;
            try {
                first = await exportNow();
            } finally {
                tosser._exportHub = real;
                tosser.exportTimeoutMs = 10 * 60 * 1000;
            }
            assert.match(first.results[0].error, /not done within/);
            const next = await exportNow();
            assert.ok(!next.results[0].error);
        });

        it('takes a hub written as a number in an area, rather than throw', () => {
            qwk().areas.dove_gen.hub = 1337;
            try {
                assert.deepEqual(
                    [...tosser.areaConferences('VERT').keys()],
                    ['dove_ads']
                );
            } finally {
                delete qwk().areas.dove_gen.hub;
            }
            qwk().areas.dove_gen.hub = 'vert';
            try {
                assert.deepEqual([...tosser.areaConferences('VERT').keys()].sort(), [
                    'dove_ads',
                    'dove_gen',
                ]);
            } finally {
                delete qwk().areas.dove_gen.hub;
            }
        });

        it('leaves out a hub whose key is not a QWK-ID: it never names a path', () => {
            hubs()['../ETC'] = { qwkId: 'SEALINK' };
            hubs()['1337'] = { qwkId: 'SEALINK' };
            hubs()['TOOLONGID'] = { qwkId: 'SEALINK' };
            try {
                assert.deepEqual(tosser.hubIds(), ['VERT']);
                assert.deepEqual(tosser.invalidHubIds().sort(), [
                    '../ETC',
                    '1337',
                    'TOOLONGID',
                ]);
            } finally {
                delete hubs()['../ETC'];
                delete hubs()['1337'];
                delete hubs()['TOOLONGID'];
            }
        });

        it('leaves out a hub key that differs from another only in case', () => {
            //  both would write VERT.REP, and share one watermark
            hubs().vert = { qwkId: 'OTHER' };
            try {
                assert.deepEqual(tosser.hubIds(), ['VERT']);
                assert.deepEqual(tosser.duplicateHubIds(), ['vert']);
                assert.deepEqual(tosser.invalidHubIds(), []);
            } finally {
                delete hubs().vert;
            }
        });
    });

    describe('FTP poll', () => {
        let server;
        let dirArchiver;

        const pack = files =>
            Buffer.from(
                JSON.stringify(
                    Object.fromEntries(
                        Object.entries(files).map(([k, v]) => [k, v.toString('base64')])
                    )
                )
            );
        const unpack = buf =>
            Object.fromEntries(
                Object.entries(JSON.parse(buf.toString())).map(([k, v]) => [
                    k,
                    Buffer.from(v, 'base64'),
                ])
            );
        const hubPacket = messages => {
            const tmp = fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-qwknet-pkt-'));
            const dir = writeHubPacket(tmp, 'VERT.QWK', messages);
            const files = Object.fromEntries(
                fs.readdirSync(dir).map(f => [f, fs.readFileSync(paths.join(dir, f))])
            );
            fs.rmSync(tmp, { recursive: true, force: true });
            return pack(files);
        };
        const hub = () => configModule.get().scannerTossers.qwk_net.hubs.VERT;
        const pollNow = () =>
            new Promise((resolve, reject) =>
                tosser.pollNow((err, r) => (err ? reject(err) : resolve(r)))
            );

        before(async () => {
            server = await startFakeFtpServer({
                username: 'SEALINK',
                password: 'secret',
            });
            hub().ftp = { host: '127.0.0.1', port: server.port, password: 'secret' };
            dirArchiver = ArchiveUtil.getInstance;
            ArchiveUtil.getInstance = () => ({
                detectType: (path, done) => done(null, 'application/zip'),
                extractTo: (path, destDir, type, done) => {
                    try {
                        Object.entries(unpack(fs.readFileSync(path))).forEach(([f, b]) =>
                            fs.writeFileSync(paths.join(destDir, f), b)
                        );
                    } catch (e) {
                        return done(e);
                    }
                    done(null);
                },
                compressTo: (format, packetPath, files, workDir, done) => {
                    fs.writeFileSync(
                        packetPath,
                        pack(
                            Object.fromEntries(
                                files.map(f => [
                                    f,
                                    fs.readFileSync(paths.join(workDir, f)),
                                ])
                            )
                        )
                    );
                    done(null);
                },
            });
        });

        after(async () => {
            ArchiveUtil.getInstance = dirArchiver;
            delete hub().ftp;
            await server.close();
        });

        const waitMs = ms => new Promise(r => setTimeout(r, ms));
        const until = async (test, ms = 3000) => {
            const giveUp = Date.now() + ms;
            while (!test()) {
                if (Date.now() > giveUp) {
                    throw new Error('waited too long');
                }
                await waitMs(10);
            }
        };
        //  the subjects of these tests in a reply packet the hub received
        const subjectsSent = () => {
            const packet = server.files['VERT.REP'];
            delete server.files['VERT.REP'];
            if (!packet) {
                return [];
            }
            const text = unpack(packet)['VERT.MSG'].toString('latin1');
            return ['Slow one', 'Next one', 'Never sent'].filter(s => text.includes(s));
        };
        //  holdNext(): the next message an export adds waits in |held| until
        //  called, so that a test can say when that export goes on
        let held = [];
        let hold = false;
        let realAppend;
        const holdNext = () => (hold = true);
        beforeEach(() => {
            held = [];
            hold = false;
            realAppend = tosser._appendForExport;
            tosser._appendForExport = (writer, id, cb) => {
                if (hold) {
                    hold = false;
                    return held.push(() => realAppend.call(tosser, writer, id, cb));
                }
                return realAppend.call(tosser, writer, id, cb);
            };
        });
        afterEach(() => {
            tosser._appendForExport = realAppend;
            held.forEach(go => go());
        });

        it('sends VERT.REP, fetches VERT.QWK and tosses it', async () => {
            await persist({
                areaTag: 'dove_ads',
                subject: 'Over FTP',
                message: 'Sent by poll.',
            });
            server.files['VERT.QWK'] = hubPacket([
                {
                    num: 401,
                    conf: 2001,
                    subject: 'From the hub by FTP',
                    kludges: ['@MSGID: <6757A1B2.401.dove-gen@vert.synchro.net>'],
                    text: 'Fetched.',
                },
            ]);

            const { results } = await pollNow();
            assert.equal(results.length, 1);
            assert.equal(results[0].error, undefined);
            assert.ok(results[0].sent > 0);
            assert.ok(results[0].received > 0);

            //  the hub has our reply packet, and we have none left
            const rep = unpack(server.files['VERT.REP']);
            assert.ok(rep['VERT.MSG']);
            assert.equal(rep['VERT.MSG'].subarray(0, 4).toString(), 'VERT');
            assert.deepEqual(fs.readdirSync(outbound()), []);

            //  and its packet is tossed: nothing left in inbound, not even a part
            assert.deepEqual(fs.readdirSync(inbound()), []);
            assert.equal(
                rows("SELECT 1 FROM message WHERE subject = 'From the hub by FTP'")
                    .length,
                1
            );
            assert.deepEqual(server.commands.slice(0, 3), [
                'USER SEALINK',
                'PASS ****',
                'TYPE I',
            ]);
            assert.ok(server.commands.includes('STOR VERT.REP'));
            assert.ok(server.commands.includes('RETR VERT.QWK'));
        });

        it('takes a 550 to RETR as nothing new at the hub', async () => {
            delete server.files['VERT.QWK'];
            const { results } = await pollNow();
            assert.equal(results[0].error, undefined);
            assert.equal(results[0].received, 0);
            assert.deepEqual(fs.readdirSync(inbound()), []);
        });

        it('keeps VERT.REP for the next poll when the hub cannot be reached', async () => {
            await persist({ areaTag: 'dove_ads', subject: 'Not yet', message: 'Waits.' });
            hub().ftp.password = 'wrong';
            const { results } = await pollNow();
            hub().ftp.password = 'secret';
            assert.match(results[0].error, /530|Login/);
            assert.deepEqual(fs.readdirSync(outbound()), ['VERT.REP']);

            //  the next poll sends it
            delete server.files['VERT.REP'];
            const again = await pollNow();
            assert.equal(again.results[0].error, undefined);
            assert.ok(server.files['VERT.REP']);
            assert.deepEqual(fs.readdirSync(outbound()), []);
        });

        it('lets a scheduled export and a poll run at the same moment', async () => {
            await persist({ areaTag: 'dove_ads', subject: 'Same minute', message: 'x' });
            delete server.files['VERT.REP'];
            const [poll, exp] = await Promise.all([pollNow(), exportNow()]);
            assert.equal(poll.results[0].error, undefined);
            exp.results.forEach(r => assert.ok(!r.error));
            //  one packet, and it went
            assert.ok(server.files['VERT.REP']);
            assert.deepEqual(
                fs.readdirSync(outbound()).filter(f => f.startsWith('.')),
                []
            );
        });

        it('drops a poll that takes too long, and the next one still runs', async () => {
            server.hooks.set('RETR', (arg, { send }) =>
                send('150 Here it comes, one day')
            );
            hub().ftp.pollTimeoutSeconds = 0.5;
            try {
                const started = Date.now();
                const { results } = await pollNow();
                assert.match(results[0].error, /not done within/);
                assert.ok(Date.now() - started < 5000);
                assert.deepEqual(fs.readdirSync(inbound()), []);
            } finally {
                server.hooks.delete('RETR');
                delete hub().ftp.pollTimeoutSeconds;
            }
            const { ran, results } = await pollNow();
            assert.equal(ran, true);
            assert.equal(results[0].error, undefined);
        });

        it('fetches nothing while every inbound name is taken: the hub keeps its packet', async () => {
            server.files['VERT.QWK'] = hubPacket(hubMessages);
            const names = [
                'VERT.QWK',
                ...Array.from({ length: 9 }, (_, i) => `VERT.QW${i + 1}`),
                ...Array.from({ length: 90 }, (_, i) => `VERT.Q${i + 10}`),
            ];
            names.forEach(n => fs.writeFileSync(paths.join(inbound(), n), 'waiting'));
            const commandsBefore = server.commands.length;
            try {
                await assert.rejects(
                    tosser.pollHub('VERT'),
                    /100 packets from VERT are waiting/
                );
                assert.ok(
                    !server.commands.slice(commandsBefore).some(c => /^RETR/.test(c))
                );
                assert.ok(server.files['VERT.QWK']);
            } finally {
                names.forEach(n => fs.rmSync(paths.join(inbound(), n), { force: true }));
                delete server.files['VERT.QWK'];
            }
        });

        it('a shutdown ends a poll under way, and nothing starts until the next startup', async () => {
            server.hooks.set('RETR', (arg, { send }) =>
                send('150 Here it comes, one day')
            );
            try {
                const started = Date.now();
                const polling = tosser.pollHub('VERT');
                await new Promise(r => setTimeout(r, 300));
                await new Promise(r => tosser.shutdown(r));
                await assert.rejects(polling, /shutting down/);
                assert.ok(Date.now() - started < 5000);
                assert.equal((await pollNow()).ran, false);
                assert.equal((await exportNow()).ran, false);
                assert.equal((await importNow()).ran, false);
            } finally {
                server.hooks.delete('RETR');
                await new Promise((resolve, reject) =>
                    tosser.startup(err => (err ? reject(err) : resolve()))
                );
            }
            assert.equal((await pollNow()).ran, true);
        });

        it('an export given up on changes nothing when it ends after the next ones', async () => {
            delete server.files['VERT.REP'];
            await persist({ areaTag: 'dove_ads', subject: 'Slow one', message: 'x' });
            const sent = [];
            holdNext();
            tosser.exportTimeoutMs = 200;
            try {
                const given = await exportNow();
                assert.match(given.results[0].error, /not done within/);
            } finally {
                tosser.exportTimeoutMs = 10 * 60 * 1000;
            }
            //  the next poll exports the same message again, and sends it
            await pollNow();
            sent.push(subjectsSent());

            //  the one given up on goes on while another export is under way
            await persist({ areaTag: 'dove_ads', subject: 'Next one', message: 'x' });
            holdNext();
            const next = exportNow();
            await until(() => 2 === held.length);
            held.shift()();
            await waitMs(300);
            held.shift()();
            const { results } = await next;
            assert.ok(!results[0].error, results[0].error);
            await pollNow();
            sent.push(subjectsSent());
            await pollNow();
            sent.push(subjectsSent());

            //  each went once, and the export left nothing behind
            assert.deepEqual(sent, [['Slow one'], ['Next one'], []]);
            assert.deepEqual(fs.readdirSync(outbound()), []);
            await until(
                () =>
                    !fs
                        .readdirSync(os.tmpdir())
                        .some(f => f.startsWith(`enigqwknet-${process.pid}`))
            );
        });

        it('a shutdown while a poll exports ends it before it connects', async () => {
            delete server.files['VERT.REP'];
            await persist({ areaTag: 'dove_ads', subject: 'Never sent', message: 'x' });
            const commandsBefore = server.commands.length;
            holdNext();
            try {
                const polling = pollNow();
                await until(() => 1 === held.length);
                await new Promise(r => tosser.shutdown(r));
                held.shift()();
                const { results } = await polling;
                assert.match(results[0].error, /shutting down/);
                assert.equal(server.commands.length, commandsBefore);
                assert.deepEqual(fs.readdirSync(outbound()), []);
            } finally {
                await new Promise((resolve, reject) =>
                    tosser.startup(err => (err ? reject(err) : resolve()))
                );
            }
            //  it goes with the next poll
            await pollNow();
            assert.deepEqual(subjectsSent(), ['Never sent']);
        });

        it('a shutdown during the poll of one hub polls no other', async () => {
            const hubs = configModule.get().scannerTossers.qwk_net.hubs;
            hubs.ZZZ = {
                qwkId: 'SEALINK',
                ftp: { host: '127.0.0.1', port: server.port, password: 'secret' },
            };
            server.hooks.set('RETR', (arg, { send }) =>
                send('150 Here it comes, one day')
            );
            const commandsBefore = server.commands.length;
            try {
                const polling = pollNow();
                await until(() =>
                    server.commands.slice(commandsBefore).includes('RETR VERT.QWK')
                );
                await new Promise(r => tosser.shutdown(r));
                const commandsAtShutdown = server.commands.length;
                const { results } = await polling;
                assert.deepEqual(
                    results.map(r => r.hubId),
                    ['VERT']
                );
                assert.deepEqual(server.commands.slice(commandsAtShutdown), []);
            } finally {
                server.hooks.delete('RETR');
                delete hubs.ZZZ;
                await new Promise((resolve, reject) =>
                    tosser.startup(err => (err ? reject(err) : resolve()))
                );
            }
        });

        it('a shutdown ends a QUIT the hub never answers', async () => {
            server.hooks.set('QUIT', () => null);
            hub().ftp.timeoutSeconds = 3;
            const commandsBefore = server.commands.length;
            try {
                const polling = pollNow();
                await until(() => server.commands.slice(commandsBefore).includes('QUIT'));
                const started = Date.now();
                await new Promise(r => tosser.shutdown(r));
                await polling;
                assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
            } finally {
                server.hooks.delete('QUIT');
                delete hub().ftp.timeoutSeconds;
                await new Promise((resolve, reject) =>
                    tosser.startup(err => (err ? reject(err) : resolve()))
                );
            }
        });

        it('refuses to poll when tls is set but is not true or false', async () => {
            const commandsBefore = server.commands.length;
            for (const [key, value] of [
                ['tls', 'true'],
                ['tls', 'yes'],
                ['tlsAllowInvalidCertificate', 'false'],
            ]) {
                hub().ftp[key] = value;
                try {
                    const { results } = await pollNow();
                    assert.match(
                        results[0].error,
                        new RegExp(`ftp.${key} for VERT must be true or false`)
                    );
                } finally {
                    delete hub().ftp[key];
                }
            }
            //  nothing went to the hub, the password least of all
            assert.equal(server.commands.length, commandsBefore);
        });

        it('polls over FTPS when the hub has tls', async () => {
            const { key, cert } = require('./helpers/ftps_test_cert.js');
            const tlsServer = await startFakeFtpServer({
                username: 'SEALINK',
                password: 'secret',
                tls: {
                    key,
                    cert,
                    require: true,
                },
            });
            const plainFtp = hub().ftp;
            //  the test certificate is self-signed
            hub().ftp = Object.assign({}, plainFtp, {
                port: tlsServer.port,
                tls: true,
                tlsAllowInvalidCertificate: true,
            });
            try {
                await persist({
                    areaTag: 'dove_ads',
                    subject: 'Encrypted',
                    message: 'x',
                });
                tlsServer.files['VERT.QWK'] = hubPacket([
                    {
                        num: 701,
                        conf: 2001,
                        subject: 'Came encrypted',
                        kludges: ['@MSGID: <6757A1B2.701.dove-gen@vert.synchro.net>'],
                        text: 'Over TLS.',
                    },
                ]);
                const { results } = await pollNow();
                assert.ok(!results[0].error, results[0].error);
                assert.ok(results[0].sent > 0);
                assert.ok(results[0].received > 0);
                assert.equal(tlsServer.commands[0], 'AUTH TLS');
                assert.deepEqual(tlsServer.dataEncrypted, [true, true]);
                assert.equal(
                    rows("SELECT 1 FROM message WHERE subject = 'Came encrypted'").length,
                    1
                );
            } finally {
                hub().ftp = plainFtp;
                await tlsServer.close();
            }
        });

        it('refuses a packet larger than the cap, leaving no part behind', async () => {
            server.files['VERT.QWK'] = Buffer.alloc(300 * 1024, 7);
            hub().ftp.maxPacketMegabytes = 0.1;
            try {
                const { results } = await pollNow();
                assert.match(results[0].error, /larger than/);
                assert.deepEqual(fs.readdirSync(inbound()), []);
            } finally {
                delete hub().ftp.maxPacketMegabytes;
                delete server.files['VERT.QWK'];
            }
        });
    });
});
