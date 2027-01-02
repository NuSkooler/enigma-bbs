'use strict';

//
//  The PING robot (FTS-5001 5.10, #1469).
//
//  First what core/ftn_ping.js says on its own: what a PING is, the text of
//  the answers, the limit per origin address. Then the tosser: packets go
//  through the real import into an in-memory message base and a temporary
//  outbound, and what is checked is what the other systems would get.
//

const { strict: assert } = require('assert');
const fs = require('fs');
const os = require('os');
const paths = require('path');
const Database = require('better-sqlite3');

const configModule = require('../core/config.js');
const loggerModule = require('../core/logger.js');
const { Errors } = require('../core/enig_error.js');
const ftnPing = require('../core/ftn_ping.js');

const LOCAL = { zone: 21, net: 1, node: 121, point: 0 };
const LOCAL_OTHER = { zone: 99, net: 1, node: 5, point: 0 }; //  a network the robot is off for
const HUB = { zone: 21, net: 1, node: 100, point: 0 };
const HUB_OTHER = { zone: 99, net: 1, node: 1, point: 0 };
const POINT = { zone: 21, net: 1, node: 121, point: 1 }; //  routeNetMail: true
const DOWNLINK_POINT = { zone: 21, net: 5, node: 10, point: 2 }; //  of a downlink with routeNetMail
const ELSEWHERE = { zone: 21, net: 4, node: 106, point: 0 };
const ELSEWHERE_2 = { zone: 21, net: 4, node: 107, point: 0 };
const ELSEWHERE_OTHER = { zone: 99, net: 3, node: 30, point: 0 };
const HUB_PASSWORD = 'SeCrEt';

const Attr = {
    Private: 0x0001,
    InTransit: 0x0020,
    Local: 0x0100,
};

const PACKET_HEADER_SIZE = 58;

const RELOADED = [
    '../core/message.js',
    '../core/ftn_mail_packet.js',
    '../core/scanner_tossers/ftn_bso.js',
];

function makeConfig(root) {
    return {
        debug: { assertsEnabled: false },
        menus: { cls: false },
        general: { boardName: 'Test BBS' },
        scannerTossers: {
            ftn_bso: {
                paths: {
                    outbound: paths.join(root, 'outbound'),
                    inbound: paths.join(root, 'ftn_in'),
                    secInbound: paths.join(root, 'ftn_secin'),
                    reject: paths.join(root, 'reject'),
                },
                packetMsgEncoding: 'utf8',
                nodes: {
                    '21:1/100': { packetType: '2+', packetPassword: HUB_PASSWORD },
                    '21:1/121.1': { packetType: '2+', routeNetMail: true },
                    '21:5/*': { packetType: '2+', routeNetMail: true },
                    '99:1/1': { packetType: '2+', routeNetMail: true },
                },
                netMail: {
                    routes: {
                        '21:*': { address: '21:1/100' },
                        '99:*': { address: '99:1/1' },
                    },
                },
                //  on for fsxnet, off for othernet; no limit unless a test
                //  sets one
                ping: { networks: ['FsxNet'], minIntervalSeconds: 0 },
            },
        },
        messageNetworks: {
            ftn: {
                networks: {
                    fsxnet: { localAddress: '21:1/121', defaultZone: 21 },
                    othernet: { localAddress: '99:1/5', defaultZone: 99 },
                },
                areas: {},
            },
        },
    };
}

const addr4D = a => `${a.zone}:${a.net}/${a.node}${a.point ? `.${a.point}` : ''}`;
const addr3D = a => `${a.zone}:${a.net}/${a.node}`;

describe('ftn_ping — what a PING is and what the answers say', () => {
    it('knows the name whatever its case, and nothing like it', () => {
        for (const name of ['PING', 'ping', ' Ping ']) {
            assert.ok(ftnPing.isPingName(name), name);
        }
        for (const name of ['PINGER', 'PONG', 'P ING', '', undefined, null]) {
            assert.ok(!ftnPing.isPingName(name), String(name));
        }
    });

    it('is off for every network until one is named', () => {
        assert.deepEqual(ftnPing.readConfig(undefined), {
            networks: [],
            fromName: '',
            minIntervalSeconds: ftnPing.DefaultMinIntervalSeconds,
            maxAnswers: ftnPing.DefaultMaxAnswers,
        });
        assert.ok(!ftnPing.isEnabledFor(undefined, 'fidonet'));
        assert.ok(!ftnPing.isEnabledFor({ networks: [] }, 'fidonet'));
        assert.ok(!ftnPing.isEnabledFor({ networks: 'fidonet' }, 'fidonet'));
        assert.ok(ftnPing.isEnabledFor({ networks: ['FidoNet'] }, 'fidonet'));
        assert.ok(!ftnPing.isEnabledFor({ networks: ['fidonet'] }, 'fsxnet'));
        assert.ok(!ftnPing.isEnabledFor({ networks: ['fidonet'] }, undefined));
    });

    it('reads the limit: the default for what is not a number, 0 for no limit', () => {
        const seconds = v =>
            ftnPing.readConfig({ minIntervalSeconds: v }).minIntervalSeconds;
        assert.equal(seconds(0), 0);
        assert.equal(seconds(300), 300);
        assert.equal(seconds('120'), 120);
        assert.equal(seconds(-1), ftnPing.DefaultMinIntervalSeconds);
        assert.equal(seconds('soon'), ftnPing.DefaultMinIntervalSeconds);
    });

    it('never answers as PING', () => {
        assert.equal(
            ftnPing.answerFromName({ fromName: 'Route Check' }, 'Op'),
            'Route Check'
        );
        assert.equal(ftnPing.answerFromName({}, 'Op'), 'Op');
        assert.equal(ftnPing.answerFromName({ fromName: 'PING' }, 'Op'), 'Op');
        assert.equal(ftnPing.answerFromName({ fromName: ' ping ' }, 'Ping'), 'SysOp');
        assert.equal(ftnPing.answerFromName(undefined, undefined), 'SysOp');
        assert.equal(
            ftnPing.answerFromName({ fromName: 'x'.repeat(60) }, 'Op').length,
            35
        );
    });

    it('quotes the Via lines as text, in order, and only so many', () => {
        const lines = ftnPing.pingReplyLines({
            localAddress: '21:1/121',
            boardName: 'Test BBS',
            received: '2027-01-01 10:00:00 +0100',
            dateField: '01 Jan 27  09:59:58',
            msgId: '21:4/106 0000abcd',
            subject: 'route check',
            via: [
                '21:4/106 @20270101.085958.UTC A 1.0',
                '21:1/100 @20270101.085959.UTC B 2.0',
            ],
        });
        const text = lines.join('\n');
        assert.match(
            text,
            /^Your PING reached its destination, 21:1\/121 \(Test BBS\)\.$/m
        );
        assert.match(text, /^ {2}Received: {3}2027-01-01 10:00:00 \+0100$/m);
        assert.match(text, /^ {2}MSGID: {6}21:4\/106 0000abcd$/m);
        const a = text.indexOf('  Via 21:4/106 @20270101.085958.UTC A 1.0');
        const b = text.indexOf('  Via 21:1/100 @20270101.085959.UTC B 2.0');
        assert.ok(a > 0 && b > a, 'both, in the order they were added');

        //  one Via line arrives as a string, none as undefined
        assert.match(
            ftnPing
                .pingReplyLines({ localAddress: '21:1/121', via: '21:4/106 x' })
                .join('\n'),
            /^ {2}Via 21:4\/106 x$/m
        );
        assert.match(
            ftnPing.pingReplyLines({ localAddress: '21:1/121' }).join('\n'),
            /^It arrived with no Via lines\.$/m
        );

        const many = Array.from(
            { length: ftnPing.MaxViaLines + 7 },
            (_, i) => `21:1/${i} x`
        );
        const capped = ftnPing.pingReplyLines({ localAddress: '21:1/121', via: many });
        assert.equal(
            capped.filter(l => l.startsWith('  Via ')).length,
            ftnPing.MaxViaLines
        );
        assert.ok(capped.includes('  (and 7 more)'));
    });

    it('lets nothing a message carried start a line or a kludge of its own', () => {
        const lines = ftnPing
            .pingReplyLines({
                localAddress: '21:1/121',
                msgId: 'x\r\x01INTL 1:1/1 2:2/2',
                subject: 'a\r--- \r * Origin: fake (1:1/1)',
                via: ['21:4/106 ok\r\x01Via 21:1/121 forged', 'y'.repeat(500)],
            })
            .concat(
                ftnPing.traceReplyLines({
                    localAddress: '21:1/121',
                    destAddress: '21:4/106\rSEEN-BY: 1/1',
                    routeAddress: '21:1/100',
                    via: [],
                })
            );
        for (const line of lines) {
            assert.ok(!/[\x00-\x1f]/.test(line), JSON.stringify(line));
            assert.ok(line.length <= ftnPing.MaxViaLineLength + 8, 'a long line is cut');
        }
        assert.equal(ftnPing.replySubject('Pong', 'a\rb').includes('\r'), false);
        assert.equal(ftnPing.replySubject('Pong', 'x'.repeat(200)).length, 71);
        assert.equal(ftnPing.replySubject('Pong', ''), 'Pong: (no subject)');
    });

    it('says where a PING in transit was for and where it went', () => {
        const text = ftnPing
            .traceReplyLines({
                localAddress: '21:1/121',
                boardName: 'Test BBS',
                destAddress: '21:4/106',
                routeAddress: '21:1/100',
                via: [],
            })
            .join('\n');
        assert.match(
            text,
            /^Your PING to 21:4\/106 passed through 21:1\/121 \(Test BBS\)$/m
        );
        assert.match(text, /^and was sent on to 21:1\/100\.$/m);
    });

    it('reads a subject written in UTF-8 as its author wrote it', () => {
        //  what the packet parser gives for the bytes of "caffè ☺"
        const iconv = require('iconv-lite');
        const asRead = iconv.decode(Buffer.from('caff\u00e8 \u263a', 'utf8'), 'cp437');
        assert.notEqual(asRead, 'caff\u00e8 \u263a');
        assert.equal(ftnPing.subjectAsWritten(asRead, 'UTF-8 4'), 'caff\u00e8 \u263a');
        assert.equal(ftnPing.subjectAsWritten(asRead, ['utf-8 4']), 'caff\u00e8 \u263a');
        //  left alone when the message does not say UTF-8, or is not
        assert.equal(ftnPing.subjectAsWritten(asRead, 'CP437 2'), asRead);
        assert.equal(ftnPing.subjectAsWritten(asRead, undefined), asRead);
        assert.equal(ftnPing.subjectAsWritten('caff\u00e8', 'UTF-8 4'), 'caff\u00e8');
        assert.equal(ftnPing.subjectAsWritten('plain', 'UTF-8 4'), 'plain');
        assert.equal(ftnPing.subjectAsWritten(undefined, 'UTF-8 4'), '');
    });

    it('answers only an address a node can have', () => {
        const ok = a => ftnPing.isAnswerableAddress(a);
        assert.ok(ok({ zone: 21, net: 4, node: 106 }));
        assert.ok(ok({ zone: 21, net: 4, node: 106, point: 0 }));
        assert.ok(ok({ zone: 21, net: 4, node: 106, point: 32767 }));
        assert.ok(!ok({ zone: 21, net: 4, node: 106, point: 32768 }));
        assert.ok(!ok({ zone: 21, net: 4, node: 106, point: 1e20 }));
        assert.ok(!ok({ zone: 21, net: 4, node: 106, point: -1 }));
        assert.ok(!ok({ zone: 21, net: 4, node: 106, point: 1.5 }));
        assert.ok(!ok({ zone: 0, net: 4, node: 106 }));
        assert.ok(!ok({ net: 4, node: 106 }), 'no zone');
        assert.ok(!ok({ zone: 21, net: 70000, node: 106 }));
        assert.ok(!ok({ zone: 21, net: 4, node: NaN }));
        assert.ok(!ok(undefined));
    });

    it('reads the budget: the default for what is not a count, 0 for none', () => {
        const max = v => ftnPing.readConfig({ maxAnswers: v }).maxAnswers;
        assert.equal(max(undefined), ftnPing.DefaultMaxAnswers);
        assert.equal(max(0), 0);
        assert.equal(max(25), 25);
        assert.equal(max(-1), ftnPing.DefaultMaxAnswers);
        assert.equal(max(2.5), ftnPing.DefaultMaxAnswers);
        assert.equal(max('many'), ftnPing.DefaultMaxAnswers);
    });

    describe('the limits', () => {
        //  ask, and count it when it may be answered: what the tosser does
        //  around a send that works
        const take = (limiter, key, seconds, now, maxAnswers = 0) => {
            if (limiter.refusal(key, seconds, maxAnswers, now)) {
                return false;
            }
            limiter.charge(key, seconds, now);
            return true;
        };

        it('counts a node whatever its point and however its address is written', () => {
            const Address = require('../core/ftn_address.js');
            const keys = [
                '21:4/106',
                '21:4/106.1',
                '21:4/106.2',
                '21:4/106@fsxnet',
                '21:4/106.7@othername',
            ].map(a => ftnPing.limiterKeyOf(Address.fromString(a)));
            assert.deepEqual([...new Set(keys)], ['21:4/106']);
            assert.notEqual(
                ftnPing.limiterKeyOf(Address.fromString('21:4/107')),
                '21:4/106'
            );
            assert.notEqual(
                ftnPing.limiterKeyOf(Address.fromString('22:4/106')),
                '21:4/106'
            );
        });

        it('answers a node once in the window, and again after it', () => {
            const limiter = new ftnPing.AnswerLimiter();
            assert.ok(take(limiter, '21:4/106', 60, 1000000));
            assert.ok(!take(limiter, '21:4/106', 60, 1000000 + 59999));
            assert.ok(take(limiter, '21:4/106', 60, 1000000 + 60000));
            assert.ok(!take(limiter, '21:4/106', 60, 1000000 + 60001));
        });

        it('counts each node on its own', () => {
            const limiter = new ftnPing.AnswerLimiter();
            assert.ok(take(limiter, '21:4/106', 60, 5000));
            assert.ok(take(limiter, '21:4/107', 60, 5000));
            assert.ok(!take(limiter, '21:4/107', 60, 5001));
        });

        it('asking does not count: only charge() does', () => {
            const limiter = new ftnPing.AnswerLimiter();
            assert.equal(limiter.refusal('21:4/106', 60, 0, 0), undefined);
            assert.equal(limiter.refusal('21:4/106', 60, 0, 1), undefined);
            limiter.charge('21:4/106', 60, 1);
            assert.match(
                limiter.refusal('21:4/106', 60, 0, 2),
                /21:4\/106 was answered less than 60 second\(s\) ago/
            );
        });

        it('a refused one does not push the window on', () => {
            const limiter = new ftnPing.AnswerLimiter();
            assert.ok(take(limiter, '21:4/106', 60, 0));
            assert.ok(!take(limiter, '21:4/106', 60, 59000));
            assert.ok(take(limiter, '21:4/106', 60, 60000));
        });

        it('sends only so many answers in the window, whoever they are for', () => {
            const limiter = new ftnPing.AnswerLimiter();
            assert.ok(take(limiter, '1:1/1', 60, 1000, 3));
            assert.ok(take(limiter, '1:1/2', 60, 2000, 3));
            assert.ok(take(limiter, '1:1/3', 60, 3000, 3));
            assert.match(
                limiter.refusal('1:1/4', 60, 3, 4000),
                /3 answer\(s\) were sent in the last 60 second\(s\)/
            );
            //  the first has left the window: room for one
            assert.ok(take(limiter, '1:1/4', 60, 61000, 3));
            assert.ok(!take(limiter, '1:1/5', 60, 61001, 3));
            //  0: no limit on the total
            assert.ok(take(limiter, '1:1/5', 60, 61001, 0));
        });

        it('has no limit of either kind at 0 seconds', () => {
            const limiter = new ftnPing.AnswerLimiter();
            for (let i = 0; i < 5; ++i) {
                assert.ok(take(limiter, '21:4/106', 0, 1, 2));
            }
            assert.equal(limiter.last.size, 0, 'and remembers nobody');
            assert.equal(limiter.sent.length, 0);
        });

        it('remembers only so many nodes, and answers nobody new past that', () => {
            const limiter = new ftnPing.AnswerLimiter(3);
            assert.ok(take(limiter, '1:1/1', 60, 1000));
            assert.ok(take(limiter, '1:1/2', 60, 2000));
            assert.ok(take(limiter, '1:1/3', 60, 3000));
            assert.ok(!take(limiter, '1:1/4', 60, 4000), 'full: nobody new');
            assert.equal(limiter.last.size, 3);
            //  the first has aged out by now: room again
            assert.ok(take(limiter, '1:1/4', 60, 61000));
            assert.ok(limiter.last.size <= 3);
        });

        it('is not fooled by a clock that went back', () => {
            const limiter = new ftnPing.AnswerLimiter();
            assert.ok(take(limiter, '21:4/106', 60, 100000, 1));
            assert.ok(take(limiter, '21:4/106', 60, 50000, 1));
        });
    });
});

describe('ftn_bso — the PING robot (#1469)', function () {
    this.timeout(10000);

    let FtnPacket;
    let root;
    let testDb;
    let prevConfig;
    let prevMessageDb;
    let prevLog;
    let User;
    let getModule;
    let logged;
    let savedUser;
    let config;

    before(() => {
        root = fs.mkdtempSync(paths.join(os.tmpdir(), 'enigma_ftnping_'));
        config = makeConfig(root);
        prevConfig = configModule._pushTestConfig(config);

        const dbModule = require('../core/database.js');
        prevMessageDb = dbModule.dbs.message;
        testDb = new Database(':memory:');
        testDb.pragma('foreign_keys = ON');
        dbModule.initMessageDatabase(testDb);
        dbModule.dbs.message = testDb;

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
        require('../core/message.js');
        FtnPacket = require('../core/ftn_mail_packet.js');
        ({ getModule } = require('../core/scanner_tossers/ftn_bso.js'));

        //  one local user, the sysop
        User = require('../core/user.js');
        savedUser = {
            getUserIdAndNameByLookup: User.getUserIdAndNameByLookup,
            getUserName: User.getUserName,
        };
        //  as the real lookups do: Errors.DoesNotExist for a name they do
        //  not find, the database's own error when the lookup fails
        User.getUserIdAndNameByLookup = (lookup, cb) => {
            const name = String(lookup).toLowerCase();
            if ('sysop' === name) {
                return cb(null, User.RootUserID, 'SysOp');
            }
            if ('locked out' === name) {
                return cb(
                    Object.assign(new Error('database is locked'), {
                        code: 'SQLITE_BUSY',
                    })
                );
            }
            return cb(Errors.DoesNotExist(`No user "${lookup}"`));
        };
        User.getUserName = (userId, cb) => cb(null, 'SysOp');
    });

    after(() => {
        Object.assign(User, savedUser);
        configModule._popTestConfig(prevConfig);
        loggerModule.log = prevLog;
        RELOADED.forEach(m => delete require.cache[require.resolve(m)]);
        require('../core/database.js').dbs.message = prevMessageDb;
        testDb.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    let mod;
    let seq = 0;

    beforeEach(() => {
        logged.length = 0;
        testDb.exec('DELETE FROM message_meta; DELETE FROM message;');
        for (const d of [
            'outbound',
            'ftn_in',
            'ftn_secin',
            'reject',
            'temp',
            'imptemp',
        ]) {
            fs.rmSync(paths.join(root, d), { recursive: true, force: true });
            fs.mkdirSync(paths.join(root, d), { recursive: true });
        }
        //  the configuration as it was: a test may have changed it
        config.scannerTossers.ftn_bso = makeConfig(root).scannerTossers.ftn_bso;
        config.messageNetworks = makeConfig(root).messageNetworks;
        mod = new getModule();
        mod.moduleConfig = config.scannerTossers.ftn_bso;
        mod.exportTempDir = paths.join(root, 'temp');
        mod.importTempDir = paths.join(root, 'imptemp');
    });

    //  One message from |from| to |to| (final addresses), as |from|'s own
    //  software would write it. |body| replaces the text between the kludges
    //  and the tear line; a Buffer is taken as it is.
    function netmail(
        label,
        {
            from,
            to = LOCAL,
            toName = 'PING',
            fromName = 'Writer',
            attr,
            body,
            kludges = '',
            tail: after = '',
            date,
            intl = true,
            intlFrom,
        } = {}
    ) {
        const subject = `${label} ${++seq}`;
        //  |intlFrom|: the origin as the INTL line spells it
        let top = intl ? `\x01INTL ${addr3D(to)} ${intlFrom || addr3D(from)}\r` : '';
        if (from.point) {
            top += `\x01FMPT ${from.point}\r`;
        }
        if (to.point) {
            top += `\x01TOPT ${to.point}\r`;
        }
        top += `\x01MSGID: ${addr4D(from)} ${(0x1000 + seq).toString(16)}\r${kludges}`;
        const tail = `--- SomeEditor 1.0\r * Origin: Somewhere (${addr4D(from)})\r${after}`;
        const text = undefined === body ? `Body of ${subject}\r` : body;
        return {
            from,
            to,
            toName,
            fromName,
            subject,
            date: date || '07 Oct 26  02:30:00',
            msgId: `${addr4D(from)} ${(0x1000 + seq).toString(16)}`,
            body: Buffer.concat([
                Buffer.from(top, 'latin1'),
                Buffer.isBuffer(text) ? text : Buffer.from(text, 'latin1'),
                Buffer.from(tail, 'latin1'),
            ]),
            attr: undefined === attr ? Attr.Private | Attr.Local : attr,
        };
    }

    //  FTS-0001 packed message, NUL at the end included
    function packedMessage(m) {
        const head = Buffer.alloc(14);
        head.writeUInt16LE(2, 0);
        head.writeUInt16LE(m.from.node, 2);
        head.writeUInt16LE(m.to.node, 4);
        head.writeUInt16LE(m.from.net, 6);
        head.writeUInt16LE(m.to.net, 8);
        head.writeUInt16LE(m.attr, 10);
        const dateField = Buffer.alloc(20);
        dateField.write(m.date, 'latin1');
        return Buffer.concat([
            head,
            dateField,
            Buffer.from(`${m.toName}\x00${m.fromName}\x00${m.subject}\x00`, 'latin1'),
            m.body,
            Buffer.from([0x00]),
        ]);
    }

    //  A packet from |sender| to this system holding |messages|
    function writePacket(sender, messages, password = '', dir = root, dest = LOCAL) {
        const ph = new FtnPacket.PacketHeader(sender, dest, '2+');
        ph.password = password;
        const packetPath = paths.join(dir, `p${++seq}.pkt`);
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

    //  resolves to { err, stats }
    function importPacket(packetPath, inboundType = 'inbound') {
        return new Promise(resolve =>
            mod.importMessagesFromPacketFile(
                packetPath,
                '',
                { inboundType },
                (err, stats) => resolve({ err, stats })
            )
        );
    }

    function filesUnder(dir) {
        const out = [];
        const walk = d => {
            for (const e of fs.readdirSync(d, { withFileTypes: true })) {
                const p = paths.join(d, e.name);
                if (e.isDirectory()) {
                    walk(p);
                } else {
                    out.push(p);
                }
            }
        };
        walk(dir);
        return out;
    }

    const outboundFiles = () => filesUnder(paths.join(root, 'outbound'));
    const outboundPackets = () => outboundFiles().filter(f => /\.pkt$/i.test(f));

    //  The packets in the outbound: [{ file, header, messages, raw, packed }],
    //  |packed| being the one packed message without its closing NUL
    async function readOutbound() {
        const result = [];
        for (const file of outboundPackets()) {
            const raw = fs.readFileSync(file);
            const entry = {
                file,
                header: null,
                messages: [],
                raw,
                packed: raw.subarray(PACKET_HEADER_SIZE, raw.length - 3),
            };
            assert.deepEqual([...raw.subarray(raw.length - 3)], [0, 0, 0]);
            await new Promise((resolve, reject) =>
                new FtnPacket.Packet({ keepTearAndOrigin: true }).read(
                    file,
                    (type, data, next) => {
                        if ('header' === type) {
                            entry.header = data;
                        } else if ('message' === type) {
                            entry.messages.push(data);
                        }
                        return next(null);
                    },
                    err => (err ? reject(err) : resolve())
                )
            );
            result.push(entry);
        }
        return result;
    }

    //
    //  What must have left for |m|: its packed message, with nothing changed
    //  but the attribute word, and one Via line of ours after it.
    //
    function assertPassedOnUnchanged(packed, m, expectedAttr) {
        const sent = packedMessage(m);
        const original = sent.subarray(0, sent.length - 1); //  without the NUL
        const text = packed.toString('latin1');
        const viaAt = text.lastIndexOf('\x01Via ');
        assert.ok(viaAt >= original.length, 'our Via comes after everything else');
        assert.match(
            text.slice(viaAt),
            /^\x01Via 21:1\/121(@\S+)? @\d{8}\.\d{6}\.\d{4}\.UTC ENiGMA1\/2 \S+\r$/
        );

        const before = Buffer.from(packed.subarray(0, viaAt));
        assert.equal(before.readUInt16LE(10), expectedAttr, 'attribute word');
        before.writeUInt16LE(m.attr, 10);
        assert.ok(
            before.equals(original),
            `message changed on its way through:\n${original.toString('latin1')}\n---\n${before.toString('latin1')}`
        );
    }

    const messageCount = () =>
        testDb.prepare('SELECT COUNT(*) AS n FROM message;').get().n;

    const lastArg = l => String(l.a[l.a.length - 1]);
    const warned = re => logged.some(l => 'warn' === l.level && re.test(lastArg(l)));
    const warnings = re => logged.filter(l => 'warn' === l.level && re.test(lastArg(l)));

    const IN_TRANSIT = Attr.Private | Attr.InTransit;

    const infos = re => logged.filter(l => 'info' === l.level && re.test(lastArg(l)));
    const VIA_1 = '21:4/106 @20270101.085958.UTC SomeTosser 1.0';
    const VIA_2 = '21:1/100 @20270101.085959.UTC HubTosser 2.0';
    const viaKludges = lines => lines.map(l => `\x01Via ${l}\r`).join('');

    //  the packets in the outbound for |node| (an address), read back
    async function packetsFor(node) {
        return (await readOutbound()).filter(
            p =>
                p.header.destAddress.net === node.net &&
                p.header.destAddress.node === node.node &&
                (Number(p.header.destAddress.point) || 0) === (node.point || 0)
        );
    }

    const setPing = ping => {
        config.scannerTossers.ftn_bso.ping = ping;
        mod.moduleConfig = config.scannerTossers.ftn_bso;
    };

    // ─── PING: a message for this system ─────────────────────────────────────

    it('answers a PING for this system to its author, with the Via lines it carried', async () => {
        const m = netmail('route check', {
            from: ELSEWHERE,
            fromName: 'Remote Sysop',
            tail: viaKludges([VIA_1, VIA_2]),
        });
        const { err, stats } = await importPacket(writePacket(HUB, [m], HUB_PASSWORD));
        assert.ok(!err, err && err.message);
        assert.equal(stats.pingCount, 1);
        assert.equal(stats.noAddresseeCount, 0, 'not taken for mail to an unknown user');
        assert.equal(messageCount(), 0, 'neither the PING nor the answer is stored');

        const out = await readOutbound();
        assert.equal(out.length, 1, 'one packet: the answer');
        const [{ header, messages }] = out;

        //  through netMail.routes: to the hub, with its password
        assert.equal(header.destAddress.net, HUB.net);
        assert.equal(header.destAddress.node, HUB.node);
        assert.equal(header.password, HUB_PASSWORD);

        assert.equal(messages.length, 1);
        const a = messages[0];
        assert.equal(a.toUserName, 'Remote Sysop');
        assert.equal(a.fromUserName, 'SysOp');
        assert.equal(a.subject, `Pong: ${m.subject}`);
        assert.equal(a.meta.FtnKludge.INTL, `${addr3D(ELSEWHERE)} ${addr3D(LOCAL)}`);
        assert.equal(a.meta.FtnProperty.ftn_msg_dest_node, ELSEWHERE.node);
        assert.equal(a.meta.FtnProperty.ftn_msg_dest_net, ELSEWHERE.net);
        assert.equal(a.meta.FtnProperty.ftn_msg_orig_node, LOCAL.node);
        assert.equal(a.meta.FtnKludge.REPLY, m.msgId);
        assert.match(a.meta.FtnKludge.MSGID, /^21:1\/121(@\S+)? [0-9a-f]{8}$/);
        assert.ok(
            a.meta.FtnProperty.ftn_attr_flags & Attr.Private,
            'the answer is a NetMail'
        );

        //  the Via lines are in the text, and are not kludges of the answer
        assert.ok(a.message.includes(`  Via ${VIA_1}`));
        assert.ok(a.message.includes(`  Via ${VIA_2}`));
        assert.ok(a.message.indexOf(VIA_1) < a.message.indexOf(VIA_2));
        assert.equal([].concat(a.meta.FtnKludge.Via || []).length, 0);
        assert.match(
            a.message,
            /Your PING reached its destination, 21:1\/121 \(Test BBS\)\./
        );
        assert.ok(a.message.includes(m.msgId));
        assert.ok(a.message.includes('2026-10-07 02:30:00'), 'the date it carried');

        assert.equal(infos(/^PING answered$/).length, 1);
    });

    it('knows the name in any case', async () => {
        const m = netmail('lower case', { from: ELSEWHERE, toName: 'ping' });
        const { stats } = await importPacket(writePacket(HUB, [m], HUB_PASSWORD));
        assert.equal(stats.pingCount, 1);
        assert.equal((await readOutbound()).length, 1);
    });

    it('is off until a network is named: a PING is then mail for nobody here (#1468)', async () => {
        setPing({ networks: [] });
        const m = netmail('robot off', { from: ELSEWHERE });
        const { err, stats } = await importPacket(writePacket(HUB, [m], HUB_PASSWORD));
        assert.ok(!err, err && err.message);
        assert.equal(stats.pingCount, 0);
        assert.equal(stats.noAddresseeCount, 1);
        assert.equal(outboundPackets().length, 0, 'nothing is sent back');
        assert.equal(messageCount(), 0);
    });

    it('is off with no ping configuration at all', async () => {
        delete config.scannerTossers.ftn_bso.ping;
        const m = netmail('no key', { from: ELSEWHERE });
        const { stats } = await importPacket(writePacket(HUB, [m], HUB_PASSWORD));
        assert.equal(stats.pingCount, 0);
        assert.equal(stats.noAddresseeCount, 1);
        assert.equal(outboundPackets().length, 0);
    });

    it('answers only in the networks named: a PING to our address in another is left alone', async () => {
        const m = netmail('other network', { from: ELSEWHERE_OTHER, to: LOCAL_OTHER });
        const { err, stats } = await importPacket(
            writePacket(HUB_OTHER, [m], '', root, LOCAL_OTHER)
        );
        assert.ok(!err, err && err.message);
        assert.equal(stats.pingCount, 0);
        assert.equal(stats.noAddresseeCount, 1);
        assert.equal(outboundPackets().length, 0);

        //  and is answered there once that network is named too
        setPing({ networks: ['fsxnet', 'othernet'], minIntervalSeconds: 0 });
        const again = netmail('other network, on', {
            from: ELSEWHERE_OTHER,
            to: LOCAL_OTHER,
        });
        const second = await importPacket(
            writePacket(HUB_OTHER, [again], '', root, LOCAL_OTHER)
        );
        assert.equal(second.stats.pingCount, 1);
        const out = await packetsFor(HUB_OTHER);
        assert.equal(out.length, 1);
        assert.equal(
            out[0].messages[0].meta.FtnKludge.INTL,
            `${addr3D(ELSEWHERE_OTHER)} ${addr3D(LOCAL_OTHER)}`,
            'from our address in that network'
        );
    });

    it('does not answer in another network than the PING came in on', async () => {
        //  to our fsxnet address, from an address of othernet: the answer
        //  would leave in othernet, from our address there
        for (const networks of [['fsxnet'], ['fsxnet', 'othernet']]) {
            logged.length = 0;
            setPing({ networks, minIntervalSeconds: 0 });
            const m = netmail('claims another network', { from: ELSEWHERE_OTHER });
            const { err, stats } = await importPacket(
                writePacket(HUB, [m], HUB_PASSWORD)
            );
            assert.ok(!err, err && err.message);
            assert.equal(stats.pingCount, 1, 'taken, and dropped');
            assert.deepEqual(outboundFiles(), [], `no answer (${networks})`);
            assert.equal(
                warnings(/would leave in network "othernet", not in "fsxnet"/).length,
                1
            );
        }
        assert.equal(messageCount(), 0);
    });

    it('does not report a PING in transit in another network than it left in', async () => {
        for (const networks of [['fsxnet'], ['fsxnet', 'othernet']]) {
            logged.length = 0;
            fs.rmSync(paths.join(root, 'outbound'), { recursive: true, force: true });
            setPing({ networks, minIntervalSeconds: 0 });
            //  from our point towards fsxnet, claiming an origin in othernet
            const m = netmail('transit, claims another network', {
                from: ELSEWHERE_OTHER,
                to: ELSEWHERE,
            });
            const { err, stats } = await importPacket(writePacket(POINT, [m]));
            assert.ok(!err, err && err.message);
            assert.equal(stats.transitCount, 1, 'passed on all the same');
            assert.equal(stats.traceCount, 0);
            const out = await readOutbound();
            assert.equal(out.length, 1, `the PING itself and no notice (${networks})`);
            assert.equal(out[0].header.destAddress.zone, HUB.zone);
            assert.equal(
                warnings(/would leave in network "othernet", not in "fsxnet"/).length,
                1
            );
        }
    });

    it('writes the subject of a UTF-8 PING as its author wrote it', async () => {
        const m = netmail('utf8', {
            from: ELSEWHERE,
            kludges: '\x01CHRS: UTF-8 4\r',
        });
        //  the subject field holds UTF-8 bytes, as the text does
        m.subject = Buffer.from('caff\u00e8 \u263a route', 'utf8').toString('latin1');
        await importPacket(writePacket(HUB, [m], HUB_PASSWORD));
        const [{ messages }] = await readOutbound();
        assert.match(messages[0].message, /^ {2}Subject: {4}caff\u00e8 \u263a route$/m);
    });

    it('leaves PING to a user that netMail.aliases gives the name to', async () => {
        config.messageNetworks.ftn.netMail = { aliases: { ping: 'SysOp' } };
        const m = netmail('for the sysop', { from: ELSEWHERE });
        const { err, stats } = await importPacket(writePacket(HUB, [m], HUB_PASSWORD));
        assert.ok(!err, err && err.message);
        assert.equal(stats.pingCount, 0);
        assert.equal(messageCount(), 1, 'delivered as mail');
        assert.equal(outboundPackets().length, 0);
    });

    it('leaves PING to a user that an alias of the name to itself gives it to', async () => {
        const lookup = User.getUserIdAndNameByLookup;
        User.getUserIdAndNameByLookup = (name, cb) =>
            'ping' === String(name).toLowerCase()
                ? cb(null, 2, 'Ping')
                : lookup(name, cb);
        try {
            for (const aliases of [{ ping: 'ping' }, { PING: 'Ping' }]) {
                testDb.exec('DELETE FROM message_meta; DELETE FROM message;');
                config.messageNetworks.ftn.netMail = { aliases };
                const m = netmail('for the user Ping', { from: ELSEWHERE });
                const { err, stats } = await importPacket(
                    writePacket(HUB, [m], HUB_PASSWORD)
                );
                const which = JSON.stringify(aliases);
                assert.ok(!err, `${which}: ${err && err.message}`);
                assert.equal(stats.pingCount, 0, which);
                assert.equal(messageCount(), 1, `${which}: delivered as mail`);
                assert.equal(outboundPackets().length, 0, which);
            }
        } finally {
            User.getUserIdAndNameByLookup = lookup;
        }
    });

    it('answers as the configured name, and never as PING', async () => {
        setPing({ networks: ['fsxnet'], minIntervalSeconds: 0, fromName: 'Route Check' });
        await importPacket(
            writePacket(HUB, [netmail('named', { from: ELSEWHERE })], HUB_PASSWORD)
        );
        setPing({ networks: ['fsxnet'], minIntervalSeconds: 0, fromName: 'Ping' });
        await importPacket(
            writePacket(HUB, [netmail('as ping', { from: ELSEWHERE })], HUB_PASSWORD)
        );
        const names = (await readOutbound()).map(p => p.messages[0].fromUserName).sort();
        assert.deepEqual(names, ['Route Check', 'SysOp']);
    });

    // ─── who is not answered ─────────────────────────────────────────────────

    const notAnsweredCases = [
        [
            'an author called PING',
            () => netmail('from ping', { from: ELSEWHERE, fromName: 'Ping' }),
            /its author is called PING/,
        ],
        [
            'an AreaFix robot',
            () => netmail('from areafix', { from: ELSEWHERE, fromName: 'AreaFix' }),
            /it is from a robot/,
        ],
        [
            'a message that has been through this system',
            () =>
                netmail('looped', {
                    from: ELSEWHERE,
                    tail: viaKludges([
                        VIA_1,
                        '21:1/121 @20270101.090000.UTC ENiGMA1/2 x',
                    ]),
                }),
            /already been through this system/,
        ],
        [
            'a message that says it is from this system',
            () => netmail('from us', { from: LOCAL }),
            /it says it is from this system/,
        ],
        [
            'a message that does not say where it is from',
            () => netmail('no intl', { from: ELSEWHERE, intl: false }),
            /does not say where it is from/,
        ],
    ];

    for (const [who, make, reason] of notAnsweredCases) {
        it(`does not answer ${who}, and does not store it either`, async () => {
            const m = make();
            const { err, stats } = await importPacket(
                writePacket(HUB, [m], HUB_PASSWORD)
            );
            assert.ok(!err, err && err.message);
            assert.equal(stats.pingCount, 1, 'taken by the robot');
            assert.equal(stats.noAddresseeCount, 0);
            assert.equal(outboundPackets().length, 0, 'no answer');
            assert.equal(messageCount(), 0);
            assert.ok(
                logged.some(l => reason.test(lastArg(l))),
                'the log says why'
            );
        });
    }

    it('does not answer an author it has no route to', async () => {
        const unknown = { zone: 7, net: 1, node: 1, point: 0 };
        const m = netmail('no route', { from: unknown });
        const { err, stats } = await importPacket(writePacket(HUB, [m], HUB_PASSWORD));
        assert.ok(!err, 'the packet is fine');
        assert.equal(stats.pingCount, 1);
        assert.equal(outboundPackets().length, 0);
        assert.equal(messageCount(), 0);
        assert.ok(warned(/^PING not answered: /));
    });

    it('a PING that is not answered does not cost the rest of the packet', async () => {
        const bad = netmail('from ping', { from: ELSEWHERE, fromName: 'PING' });
        const mail = netmail('for the sysop', { from: ELSEWHERE, toName: 'SysOp' });
        const good = netmail('answer me', { from: ELSEWHERE_2 });
        const { err, stats } = await importPacket(
            writePacket(HUB, [bad, mail, good], HUB_PASSWORD)
        );
        assert.ok(!err, err && err.message);
        assert.equal(stats.pingCount, 2);
        assert.equal(messageCount(), 1, 'the mail between them is delivered');
        const out = await readOutbound();
        assert.equal(out.length, 1);
        assert.equal(out[0].messages[0].subject, `Pong: ${good.subject}`);
    });

    // ─── the limit per origin address ────────────────────────────────────────

    it('answers one origin address once in the window, and says what it dropped', async () => {
        setPing({ networks: ['fsxnet'], minIntervalSeconds: 600 });
        const first = netmail('one', { from: ELSEWHERE });
        const second = netmail('two', { from: ELSEWHERE });
        const other = netmail('three', { from: ELSEWHERE_2 });
        const { err, stats } = await importPacket(
            writePacket(HUB, [first, second, other], HUB_PASSWORD)
        );
        assert.ok(!err, err && err.message);
        assert.equal(stats.pingCount, 3, 'all three are taken, none stored');
        assert.equal(messageCount(), 0);

        const subjects = (await readOutbound()).map(p => p.messages[0].subject).sort();
        assert.deepEqual(subjects, [`Pong: ${first.subject}`, `Pong: ${other.subject}`]);

        const [w] = warnings(/^PING not answered: /);
        assert.ok(w, 'the dropped one is logged');
        assert.match(lastArg(w), /21:4\/106 was answered less than 600 second\(s\) ago/);
        assert.equal(w.a[0].MSGID, second.msgId);

        //  a later packet in the same window: still dropped
        const third = netmail('four', { from: ELSEWHERE });
        await importPacket(writePacket(HUB, [third], HUB_PASSWORD));
        assert.equal((await readOutbound()).length, 2);
    });

    it('counts a node once, whatever point or domain the PINGs claim', async () => {
        setPing({ networks: ['fsxnet'], minIntervalSeconds: 600 });
        const spelt = [
            netmail('plain', { from: ELSEWHERE }),
            netmail('point 1', { from: Object.assign({}, ELSEWHERE, { point: 1 }) }),
            netmail('point 2', { from: Object.assign({}, ELSEWHERE, { point: 2 }) }),
            netmail('domain a', { from: ELSEWHERE, intlFrom: '21:4/106@a' }),
            netmail('domain b', { from: ELSEWHERE, intlFrom: '21:4/106@b' }),
            netmail('point 3', { from: Object.assign({}, ELSEWHERE, { point: 3 }) }),
        ];
        const { err, stats } = await importPacket(writePacket(HUB, spelt, HUB_PASSWORD));
        assert.ok(!err, err && err.message);
        assert.equal(stats.pingCount, 6);
        const out = await readOutbound();
        assert.equal(out.length, 1, 'one answer to 21:4/106, not one for each spelling');
        assert.equal(out[0].messages[0].subject, `Pong: ${spelt[0].subject}`);
        assert.equal(warnings(/21:4\/106 was answered less than 600/).length, 5);
    });

    it('does not answer a point number no node can have', async () => {
        for (const fmpt of ['99999999999999999999', '40000', '-3']) {
            const m = netmail('absurd', {
                from: ELSEWHERE,
                kludges: `\x01FMPT ${fmpt}\r`,
            });
            const { err, stats } = await importPacket(
                writePacket(HUB, [m], HUB_PASSWORD)
            );
            assert.ok(!err, err && err.message);
            assert.equal(stats.pingCount, 1, fmpt);
        }
        assert.deepEqual(outboundFiles(), []);
        assert.equal(messageCount(), 0);
    });

    it('sends only so many answers in the window, however many origins are named', async () => {
        setPing({ networks: ['fsxnet'], minIntervalSeconds: 600, maxAnswers: 3 });
        const many = Array.from({ length: 12 }, (_, i) =>
            netmail(`forged ${i}`, {
                from: { zone: 21, net: 9, node: 100 + i, point: 0 },
            })
        );
        const { err, stats } = await importPacket(writePacket(HUB, many, HUB_PASSWORD));
        assert.ok(!err, err && err.message);
        assert.equal(stats.pingCount, 12);
        assert.equal((await readOutbound()).length, 3);
        assert.equal(
            warnings(/3 answer\(s\) were sent in the last 600 second\(s\)/).length,
            9
        );
    });

    it('has a budget by default', async () => {
        setPing({ networks: ['fsxnet'] });
        const many = Array.from({ length: ftnPing.DefaultMaxAnswers + 4 }, (_, i) =>
            netmail(`forged ${i}`, {
                from: { zone: 21, net: 9, node: 300 + i, point: 0 },
            })
        );
        await importPacket(writePacket(HUB, many, HUB_PASSWORD));
        assert.equal((await readOutbound()).length, ftnPing.DefaultMaxAnswers);
    });

    it('minIntervalSeconds: 0 turns every limit off', async () => {
        setPing({ networks: ['fsxnet'], minIntervalSeconds: 0, maxAnswers: 2 });
        const many = Array.from({ length: 5 }, (_, i) =>
            netmail(`unlimited ${i}`, { from: ELSEWHERE })
        );
        await importPacket(writePacket(HUB, many, HUB_PASSWORD));
        assert.equal((await readOutbound()).length, 5);
    });

    it('an answer that could not be sent does not count, and leaves nothing behind', async () => {
        setPing({ networks: ['fsxnet'], minIntervalSeconds: 600, maxAnswers: 1 });
        //  the outbound is a file: the answer cannot be written under it
        fs.rmSync(paths.join(root, 'outbound'), { recursive: true, force: true });
        fs.writeFileSync(paths.join(root, 'outbound'), 'in the way');
        const failed = netmail('no outbound', { from: ELSEWHERE });
        const first = await importPacket(writePacket(HUB, [failed], HUB_PASSWORD));
        fs.rmSync(paths.join(root, 'outbound'), { force: true });
        fs.mkdirSync(paths.join(root, 'outbound'), { recursive: true });

        assert.ok(!first.err, first.err && first.err.message);
        assert.equal(first.stats.pingCount, 1);
        assert.equal(warnings(/Failed to send the answer to a PING/).length, 1);
        assert.deepEqual(
            filesUnder(paths.join(root, 'temp')),
            [],
            'no packet left in temp'
        );

        //  the same node, and the whole budget, are still there to answer
        const asked = netmail('now it works', { from: ELSEWHERE });
        await importPacket(writePacket(HUB, [asked], HUB_PASSWORD));
        const out = await readOutbound();
        assert.equal(out.length, 1);
        assert.equal(out[0].messages[0].subject, `Pong: ${asked.subject}`);
    });

    it('removes the packet of an answer that could not be queued', async () => {
        const queue = mod.queueNetMailPacket;
        mod.queueNetMailPacket = (exportOpts, cb) => cb(new Error('no room'));
        const { err } = await importPacket(
            writePacket(HUB, [netmail('not queued', { from: ELSEWHERE })], HUB_PASSWORD)
        );
        mod.queueNetMailPacket = queue;
        assert.ok(!err, err && err.message);
        assert.equal(warnings(/Failed to send the answer to a PING/).length, 1);
        assert.deepEqual(filesUnder(paths.join(root, 'temp')), []);
        assert.deepEqual(outboundFiles(), []);
    });

    it('goes on with the packet when answering throws', async () => {
        for (const broken of [
            'prepareMessage',
            'pingNotAnsweredReason',
            'getPingLimiter',
        ]) {
            logged.length = 0;
            const original = mod[broken];
            mod[broken] = () => {
                throw new Error(`${broken} failed`);
            };
            const { err, stats } = await importPacket(
                writePacket(
                    HUB,
                    [
                        netmail(broken, { from: ELSEWHERE }),
                        netmail(`${broken} mail`, { from: ELSEWHERE, toName: 'SysOp' }),
                    ],
                    HUB_PASSWORD
                )
            );
            mod[broken] = original;
            assert.ok(!err, `${broken}: ${err && err.message}`);
            assert.equal(stats.pingCount, 1, broken);
            assert.equal(
                stats.areaSuccess.private_mail,
                1,
                `${broken}: the next one is in`
            );
            assert.ok(warned(/Failed to send the answer to a PING/), broken);
        }
        assert.deepEqual(outboundFiles(), []);
    });

    it('goes on with the packet when a later step of the answer throws, and counts nothing', async () => {
        setPing({ networks: ['fsxnet'], minIntervalSeconds: 600, maxAnswers: 1 });
        for (const broken of ['writeTransitNetMailPacket', 'queueNetMailPacket']) {
            logged.length = 0;
            const original = mod[broken];
            mod[broken] = () => {
                throw new Error(`${broken} failed`);
            };
            let result;
            try {
                result = await importPacket(
                    writePacket(
                        HUB,
                        [
                            netmail(broken, { from: ELSEWHERE }),
                            netmail(`${broken} mail`, {
                                from: ELSEWHERE,
                                toName: 'SysOp',
                            }),
                        ],
                        HUB_PASSWORD
                    )
                );
            } finally {
                mod[broken] = original;
            }
            const { err, stats } = result;
            assert.ok(!err, `${broken}: ${err && err.message}`);
            assert.equal(stats.pingCount, 1, broken);
            assert.equal(
                stats.areaSuccess.private_mail,
                1,
                `${broken}: the next one is in`
            );
            assert.equal(
                warnings(/Failed to send the answer to a PING/).length,
                1,
                broken
            );
            assert.deepEqual(filesUnder(paths.join(root, 'temp')), [], broken);
            assert.deepEqual(outboundFiles(), [], broken);
        }

        //  neither failure was charged: the node and the budget are there
        const asked = netmail('now it works', { from: ELSEWHERE });
        await importPacket(writePacket(HUB, [asked], HUB_PASSWORD));
        const out = await readOutbound();
        assert.equal(out.length, 1);
        assert.equal(out[0].messages[0].subject, `Pong: ${asked.subject}`);
    });

    it('removes an answer moved to the outbound that its flow file could not take', async () => {
        setPing({ networks: ['fsxnet'], minIntervalSeconds: 600, maxAnswers: 1 });
        const append = mod.flowFileAppendRefs;
        mod.flowFileAppendRefs = (flowFile, refs, directive, addr, cb) =>
            cb(new Error('flow file busy'));
        let result;
        try {
            result = await importPacket(
                writePacket(
                    HUB,
                    [
                        netmail('not referenced', { from: ELSEWHERE }),
                        netmail('mail after it', { from: ELSEWHERE, toName: 'SysOp' }),
                    ],
                    HUB_PASSWORD
                )
            );
        } finally {
            mod.flowFileAppendRefs = append;
        }
        const { err, stats } = result;
        assert.ok(!err, err && err.message);
        assert.equal(stats.pingCount, 1);
        assert.equal(stats.areaSuccess.private_mail, 1, 'the next one is in');
        assert.equal(warnings(/Failed to send the answer to a PING/).length, 1);
        assert.deepEqual(outboundPackets(), [], 'no packet left in the outbound');
        assert.deepEqual(filesUnder(paths.join(root, 'temp')), []);

        //  and it was not charged
        const asked = netmail('now it works', { from: ELSEWHERE });
        await importPacket(writePacket(HUB, [asked], HUB_PASSWORD));
        const out = await readOutbound();
        assert.equal(out.length, 1);
        assert.equal(out[0].messages[0].subject, `Pong: ${asked.subject}`);
    });

    it('a PING refused for another reason does not count against the node', async () => {
        setPing({ networks: ['fsxnet'], minIntervalSeconds: 600 });
        const refused = netmail('from ping', { from: ELSEWHERE, fromName: 'PING' });
        const asked = netmail('real one', { from: ELSEWHERE });
        await importPacket(writePacket(HUB, [refused, asked], HUB_PASSWORD));
        const out = await readOutbound();
        assert.equal(out.length, 1);
        assert.equal(out[0].messages[0].subject, `Pong: ${asked.subject}`);
    });

    // ─── TRACE: a PING passing through ───────────────────────────────────────

    it('passes a PING in transit on unaltered and tells its author it passed', async () => {
        const m = netmail('through here', {
            from: POINT,
            to: ELSEWHERE,
            fromName: 'Point Sysop',
        });
        const { err, stats } = await importPacket(writePacket(POINT, [m]), 'inbound');
        assert.ok(!err, err && err.message);
        assert.equal(stats.transitCount, 1);
        assert.equal(stats.traceCount, 1);
        assert.equal(stats.pingCount, 0);
        assert.equal(messageCount(), 0);

        assert.equal((await readOutbound()).length, 2, 'the PING and the notice');

        //  the PING itself: to the hub, byte for byte, with our Via
        const [onward] = await packetsFor(HUB);
        assert.ok(onward);
        assertPassedOnUnchanged(onward.packed, m, IN_TRANSIT);
        assert.equal(onward.messages[0].toUserName, 'PING');

        //  the notice: straight to the point, not to the hub the catch-all
        //  route names
        const [notice] = await packetsFor(POINT);
        assert.ok(notice, "the notice is in the point's own outbound");
        const n = notice.messages[0];
        assert.equal(n.toUserName, 'Point Sysop');
        assert.equal(n.fromUserName, 'SysOp');
        assert.equal(n.subject, `Trace: ${m.subject}`);
        assert.equal(n.meta.FtnKludge.INTL, `${addr3D(POINT)} ${addr3D(LOCAL)}`);
        assert.equal(String(n.meta.FtnKludge.TOPT), '1');
        assert.equal(n.meta.FtnKludge.REPLY, m.msgId);
        assert.match(
            n.message,
            /Your PING to 21:4\/106 passed through 21:1\/121 \(Test BBS\)\r?\nand was sent on to 21:1\/100\./
        );
        assert.match(n.message, /It arrived with no Via lines\./);
    });

    it("reports a PING for a downlink's point to an author reached through the routes", async () => {
        //  from the world to the point of a downlink: the PING goes to the
        //  point's boss, the notice to the hub for its author
        const m = netmail('to a point', {
            from: ELSEWHERE,
            to: DOWNLINK_POINT,
            tail: viaKludges([VIA_1]),
        });
        const { err, stats } = await importPacket(writePacket(HUB, [m], HUB_PASSWORD));
        assert.ok(!err, err && err.message);
        assert.equal(stats.transitCount, 1);
        assert.equal(stats.traceCount, 1);

        const boss = { zone: 21, net: 5, node: 10, point: 0 };
        const [onward] = await packetsFor(boss);
        assert.ok(onward, 'the PING is at the boss node');
        assertPassedOnUnchanged(onward.packed, m, IN_TRANSIT);

        const [notice] = await packetsFor(HUB);
        assert.ok(notice);
        const n = notice.messages[0];
        assert.equal(n.meta.FtnKludge.INTL, `${addr3D(ELSEWHERE)} ${addr3D(LOCAL)}`);
        assert.match(n.message, /Your PING to 21:5\/10\.2 passed through 21:1\/121/);
        assert.match(n.message, /and was sent on to 21:5\/10\./);
        assert.ok(n.message.includes(`  Via ${VIA_1}`));
    });

    it("hands the notice for a downlink's point to its boss node", async () => {
        const m = netmail('from a point of a downlink', {
            from: DOWNLINK_POINT,
            to: ELSEWHERE,
        });
        const boss = { zone: 21, net: 5, node: 10, point: 0 };
        const { err, stats } = await importPacket(writePacket(boss, [m]));
        assert.ok(!err, err && err.message);
        assert.equal(stats.traceCount, 1);

        const [notice] = await packetsFor(boss);
        assert.ok(notice, 'the boss collects it');
        const n = notice.messages[0];
        assert.equal(n.meta.FtnKludge.INTL, `21:5/10 ${addr3D(LOCAL)}`);
        assert.equal(String(n.meta.FtnKludge.TOPT), '2');
    });

    it('passes a PING on without a word where the robot is off', async () => {
        setPing({ networks: ['othernet'], minIntervalSeconds: 0 });
        const m = netmail('quiet', { from: POINT, to: ELSEWHERE });
        const { err, stats } = await importPacket(writePacket(POINT, [m]));
        assert.ok(!err, err && err.message);
        assert.equal(stats.transitCount, 1);
        assert.equal(stats.traceCount, 0);
        const out = await readOutbound();
        assert.equal(out.length, 1, 'only the PING');
        assertPassedOnUnchanged(out[0].packed, m, IN_TRANSIT);
    });

    it('does not report what is not a PING', async () => {
        const m = netmail('ordinary', { from: POINT, to: ELSEWHERE, toName: 'Somebody' });
        const { stats } = await importPacket(writePacket(POINT, [m]));
        assert.equal(stats.transitCount, 1);
        assert.equal(stats.traceCount, 0);
        assert.equal((await readOutbound()).length, 1);
    });

    it('does not report a PING it did not pass on', async () => {
        //  from the hub, which has no routeNetMail, for another system
        const m = netmail('refused', { from: ELSEWHERE_2, to: ELSEWHERE });
        const { err, stats } = await importPacket(writePacket(HUB, [m], HUB_PASSWORD));
        assert.ok(!err, err && err.message);
        assert.equal(stats.notPassedOnCount, 1);
        assert.equal(stats.traceCount, 0);
        assert.equal(outboundPackets().length, 0);
    });

    it('passes on a PING from an author called PING, and tells nobody', async () => {
        const m = netmail('robot to robot', {
            from: POINT,
            to: ELSEWHERE,
            fromName: 'PING',
        });
        const { stats } = await importPacket(writePacket(POINT, [m]));
        assert.equal(stats.transitCount, 1, 'it is still passed on');
        assert.equal(stats.traceCount, 0);
        const out = await readOutbound();
        assert.equal(out.length, 1);
        assertPassedOnUnchanged(out[0].packed, m, IN_TRANSIT);
    });

    it('counts PING and TRACE answers against the same limit', async () => {
        setPing({ networks: ['fsxnet'], minIntervalSeconds: 600 });
        const here = netmail('to us', { from: POINT });
        const through = netmail('through us', { from: POINT, to: ELSEWHERE });
        const { err, stats } = await importPacket(writePacket(POINT, [here, through]));
        assert.ok(!err, err && err.message);
        assert.equal(stats.pingCount, 1);
        assert.equal(stats.transitCount, 1, 'the second still goes on');
        assert.equal(stats.traceCount, 0, 'but its author was answered a moment ago');
        assert.equal((await packetsFor(POINT)).length, 1, 'one answer');
        assert.equal((await packetsFor(HUB)).length, 1, 'and the PING passed on');
        assert.ok(warned(/^PING in transit not answered: /));
    });

    it('says in the summary line what the robot did', async () => {
        const here = netmail('to us', { from: POINT });
        const through = netmail('through us', { from: POINT, to: ELSEWHERE });
        await importPacket(writePacket(POINT, [here, through]));
        const [line] = infos(/imported with/);
        assert.match(
            lastArg(line),
            /1 PING\(s\) handled, 1 PING\(s\) in transit reported/
        );
    });
});
