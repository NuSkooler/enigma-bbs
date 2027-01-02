/* jslint node: true */
'use strict';

//
//  %RESCAN to the AreaFix robot (#752): a linked node asks for the latest
//  messages of an area again.
//
//  The first part is core/ftn_areafix.js on its own: the spellings of the
//  request, and what is answered and handed back to be sent. The second is
//  the tosser: which messages go, that they go to the node that asked and
//  nobody else, each marked RESCANNED (FSC-0057), and that no watermark
//  moves for them. The last is the other side: mail that arrives marked
//  RESCANNED is read as such and not passed on.
//
//  (ftn_areafix_rescan.test.js is the rescan this board asks of its uplink.)
//

const { strict: assert } = require('assert');
const fs = require('fs');
const os = require('os');
const paths = require('path');
const Database = require('better-sqlite3');

const configModule = require('../core/config.js');
const loggerModule = require('../core/logger.js');
const { Errors } = require('../core/enig_error.js');
const links = require('../core/ftn_area_links.js');
const areaFix = require('../core/ftn_areafix.js');

const LOCAL = { zone: 21, net: 1, node: 121, point: 0 };
const HUB = { zone: 21, net: 1, node: 100, point: 0 };
const NODE = { zone: 21, net: 1, node: 200, point: 0 }; //  may send requests
const POINT = { zone: 21, net: 1, node: 121, point: 2 }; //  may send requests
const NODE_PASSWORD = 'FiXpAsS';

const Attr = { Private: 0x0001, Local: 0x0100 };

const RELOADED = [
    '../core/message.js',
    '../core/ftn_mail_packet.js',
    '../core/scanner_tossers/ftn_bso.js',
];

const AREAS = () => ({
    fsx_gen: {
        network: 'fsxnet',
        tag: 'FSX_GEN',
        uplinks: ['21:1/100'],
        relay: true,
        areaFix: true,
    },
    fsx_bbs: {
        network: 'fsxnet',
        tag: 'FSX_BBS',
        uplinks: ['21:1/100', '21:1/200'],
        relay: true,
        areaFix: true,
    },
    //  no link of its own: local posts only, until somebody subscribes
    fsx_local: { network: 'fsxnet', tag: 'FSX_LOCAL', relay: true, areaFix: true },
    //  offered by the network's default
    fsx_net: { network: 'fsxnet', tag: 'FSX_NET', uplinks: ['21:1/100'], relay: true },
    //  not offered: the area says no, or has no relay
    fsx_closed: {
        network: 'fsxnet',
        tag: 'FSX_CLOSED',
        uplinks: ['21:1/100'],
        relay: true,
        areaFix: false,
    },
    fsx_norelay: {
        network: 'fsxnet',
        tag: 'FSX_NORELAY',
        uplinks: ['21:1/100'],
        areaFix: true,
    },
    //  another network's
    oth_gen: {
        network: 'othernet',
        tag: 'OTH_GEN',
        uplinks: ['99:1/1'],
        relay: true,
        areaFix: true,
    },
});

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
                packetTargetByteSize: 256000,
                //  rescans are off until the sysop sets a number
                areaFix: { rescanMaxMessages: 200 },
                nodes: {
                    '21:1/100': { packetType: '2+' },
                    '21:1/200': { packetType: '2+', areaFixPassword: NODE_PASSWORD },
                    '21:1/121.2': { packetType: '2+', areaFixPassword: NODE_PASSWORD },
                    '21:1/300': { packetType: '2+' },
                    //  a pattern with a password speaks for nobody
                    '21:5/*': { packetType: '2+', areaFixPassword: NODE_PASSWORD },
                },
                //  a catch-all: an answer must not follow it
                netMail: { routes: { '21:*': { address: '21:1/100' } } },
            },
        },
        messageNetworks: {
            ftn: {
                networks: {
                    fsxnet: { localAddress: '21:1/121', defaultZone: 21, areaFix: true },
                    othernet: { localAddress: '99:1/5', defaultZone: 99 },
                },
                areas: AREAS(),
            },
        },
    };
}

const addr4D = a => `${a.zone}:${a.net}/${a.node}${a.point ? `.${a.point}` : ''}`;
const addr3D = a => `${a.zone}:${a.net}/${a.node}`;

describe('ftn_areafix — reading a rescan request (#752)', () => {
    const parse = body => areaFix.parseRequest(body).commands;
    const brief = commands =>
        commands.map(c =>
            [
                c.type,
                c.tag,
                c.rescan ? 'R' : undefined,
                undefined !== c.count ? c.count : undefined,
            ]
                .filter(p => undefined !== p)
                .join(' ')
        );

    it('reads %RESCAN alone, with an area, and with how many', () => {
        assert.deepEqual(
            brief(
                parse(
                    '%RESCAN\r%rescan FSX_GEN\r%RESCAN FSX_GEN 50\r%RESCAN FSX_GEN R=7\r'
                )
            ),
            ['rescan', 'rescan FSX_GEN', 'rescan FSX_GEN 50', 'rescan FSX_GEN 7']
        );
    });

    it('reads the FSC-0057 spellings: an add or an update with ,R', () => {
        assert.deepEqual(
            brief(
                parse(
                    '+FSX_GEN,R\r+FSX_BBS, R=50\rFSX_NET,r=5\r%+FSX_LOCAL,R\r=FSX_GEN,R=20\r=FSX_BBS, R\r'
                )
            ),
            [
                'add FSX_GEN R',
                'add FSX_BBS R 50',
                'add FSX_NET R 5',
                'add FSX_LOCAL R',
                'rescan FSX_GEN 20',
                'rescan FSX_BBS',
            ]
        );
    });

    it('takes a count that is no count as none given', () => {
        assert.deepEqual(
            brief(parse('%RESCAN FSX_GEN lots\r%RESCAN FSX_GEN 0\r+FSX_GEN,R=0\r')),
            ['rescan FSX_GEN', 'rescan FSX_GEN', 'add FSX_GEN R']
        );
    });

    it('does not take a wildcard, nor a removal, with a rescan', () => {
        const commands = parse('%RESCAN FSX_*\r=FSX_?,R\r+FSX_*,R\r-FSX_GEN,R\r');
        assert.deepEqual(
            commands.map(c => c.type),
            ['unknown', 'unknown', 'unknown', 'remove']
        );
        assert.ok(commands.slice(0, 3).every(c => c.wildcard));
        //  a removal is read as before: its first word is the tag
        assert.equal(commands[3].tag, 'FSX_GEN,R');
    });

    it('leaves a comma that is not a rescan where it was', () => {
        assert.deepEqual(brief(parse('+FSX_GEN,S\r+FSX_GEN,R=x\r')), [
            'add FSX_GEN,S',
            'add FSX_GEN,R=x',
        ]);
    });
});

describe('ftn_areafix — answering a rescan request (#752)', () => {
    let systemDb;
    let msgDb;
    let config;

    beforeEach(() => {
        systemDb = new Database(':memory:');
        links.createTable(systemDb);
        msgDb = new Database(':memory:');
        require('../core/database.js').initMessageDatabase(msgDb);
        config = makeConfig('/nowhere');
    });

    afterEach(() => {
        systemDb.close();
        msgDb.close();
    });

    const run = (body, options = {}) => {
        const address = options.address || '21:1/300';
        const rescan = 'rescan' in options ? options.rescan : { max: 200 };
        const { commands, tooMany } = areaFix.parseRequest(body);
        return areaFix.processRequest(
            {
                config,
                networkName: 'fsxnet',
                address,
                commands,
                tooMany,
                addedBy: 'test',
                rescan,
            },
            { db: systemDb, msgDb }
        );
    };

    it('notes a rescan of an area the node is linked to, with the most it may have', () => {
        const result = run('%RESCAN FSX_BBS\r', { address: '21:1/200' });
        assert.deepEqual(result.rescans, [{ tag: 'FSX_BBS', count: 200 }]);
        assert.deepEqual(result.lines, [
            'FSX_BBS: up to 200 of its latest message(s) will be sent again',
        ]);
        assert.equal(result.refused, 0);
    });

    it('takes the count asked for, and no more than the most', () => {
        assert.deepEqual(run('%RESCAN fsx_bbs 50\r', { address: '21:1/200' }).rescans, [
            { tag: 'FSX_BBS', count: 50 },
        ]);
        assert.deepEqual(run('%RESCAN FSX_BBS 5000\r', { address: '21:1/200' }).rescans, [
            { tag: 'FSX_BBS', count: 200 },
        ]);
    });

    it('refuses an area the node is not linked to, and one that is not offered', () => {
        const result = run('%RESCAN FSX_GEN\r%RESCAN FSX_CLOSED\r%RESCAN NOPE\r');
        assert.deepEqual(result.lines, [
            'FSX_GEN: not linked, so nothing to send again',
            'FSX_CLOSED: no such area here',
            'NOPE: no such area here',
        ]);
        assert.deepEqual(result.rescans, []);
        assert.equal(result.refused, 3);
    });

    it('subscribes and rescans with +AREA,R', () => {
        const result = run('+FSX_GEN,R=10\r');
        assert.deepEqual(result.added, ['FSX_GEN']);
        assert.deepEqual(result.rescans, [{ tag: 'FSX_GEN', count: 10 }]);
        assert.deepEqual(result.lines, [
            'FSX_GEN: subscribed',
            'FSX_GEN: up to 10 of its latest message(s) will be sent again',
        ]);
    });

    it('rescans with +AREA,R when the node was linked already', () => {
        const result = run('+FSX_BBS,R\r', { address: '21:1/200' });
        assert.deepEqual(result.added, []);
        assert.deepEqual(result.rescans, [{ tag: 'FSX_BBS', count: 200 }]);
    });

    it('rescans nothing for an add that was refused', () => {
        const result = run('+NOPE,R\r');
        assert.deepEqual(result.lines, ['NOPE: no such area here']);
        assert.deepEqual(result.rescans, []);
    });

    it('takes a bare %RESCAN for the areas this request subscribed to', () => {
        const result = run('+FSX_GEN\r+FSX_BBS\r+FSX_NET\r%RESCAN\r', {
            address: '21:1/200',
        });
        //  FSX_BBS was linked before: it is not of this request
        assert.deepEqual(result.rescans, [
            { tag: 'FSX_GEN', count: 200 },
            { tag: 'FSX_NET', count: 200 },
        ]);
    });

    it('says so when a bare %RESCAN has nothing to go by', () => {
        const result = run('%RESCAN\r', { address: '21:1/200' });
        assert.deepEqual(result.rescans, []);
        assert.equal(result.refused, 1);
        assert.match(result.lines[0], /^%RESCAN: no area was subscribed in this request/);
    });

    it('sends an area once, however often it is asked for', () => {
        const result = run('+FSX_GEN,R=10\r%RESCAN FSX_GEN 50\r%RESCAN\r');
        assert.deepEqual(result.rescans, [{ tag: 'FSX_GEN', count: 10 }]);
        assert.equal(result.lines.length, 2);
    });

    it('answers as not supported when rescans are off', () => {
        for (const rescan of [undefined, { max: 0 }, { max: -5 }, { max: 'x' }]) {
            const result = run('%RESCAN FSX_BBS\r', { address: '21:1/200', rescan });
            assert.deepEqual(result.lines, ['FSX_BBS: rescans are not supported here']);
            assert.deepEqual(result.rescans, []);
            assert.equal(result.refused, 1);
        }
    });

    it('still subscribes when the rescan that came with it is refused', () => {
        const result = run('+FSX_GEN,R\r', {
            rescan: { max: 200, refusal: 'ask again in 5' },
        });
        assert.deepEqual(result.added, ['FSX_GEN']);
        assert.deepEqual(result.rescans, []);
        assert.deepEqual(result.lines, [
            'FSX_GEN: subscribed',
            'FSX_GEN: no rescan, ask again in 5',
        ]);
    });

    it('sends one request no more than maxPerRequest, all its areas together', () => {
        const result = run('+FSX_GEN,R=150\r+FSX_NET,R=150\r+FSX_LOCAL,R\r%QUERY\r', {
            rescan: { max: 200, maxPerRequest: 250 },
        });
        //  the area that reaches the limit gets what is left of it
        assert.deepEqual(result.rescans, [
            { tag: 'FSX_GEN', count: 150 },
            { tag: 'FSX_NET', count: 100 },
        ]);
        //  the one after it is refused for now, and subscribed all the same
        assert.deepEqual(result.added, ['FSX_GEN', 'FSX_NET', 'FSX_LOCAL']);
        assert.equal(result.refused, 1);
        assert.ok(
            result.lines.includes(
                'FSX_LOCAL: no rescan now, one request is sent 250 message(s) at most; ask for this area again later'
            )
        );
        assert.ok(
            result.lines.includes(
                'FSX_NET: up to 100 of its latest message(s) will be sent again'
            )
        );
    });

    it('counts an area asked for twice once against maxPerRequest', () => {
        const result = run('+FSX_GEN,R=100\r%RESCAN FSX_GEN 100\r+FSX_NET,R=100\r', {
            rescan: { max: 200, maxPerRequest: 200 },
        });
        assert.deepEqual(result.rescans, [
            { tag: 'FSX_GEN', count: 100 },
            { tag: 'FSX_NET', count: 100 },
        ]);
        assert.equal(result.refused, 0);
    });

    it('has no limit for the request with maxPerRequest 0, or without one', () => {
        for (const rescan of [{ max: 200, maxPerRequest: 0 }, { max: 200 }]) {
            systemDb.exec('DELETE FROM ftn_area_subscription;');
            const result = run('+FSX_GEN,R\r+FSX_NET,R\r+FSX_LOCAL,R\r', { rescan });
            assert.deepEqual(
                result.rescans.map(r => r.count),
                [200, 200, 200]
            );
        }
    });

    it('tells of rescans in the help', () => {
        const help = run('%HELP\r').lines.join('\n');
        assert.match(help, /%RESCAN AREA \[n\]/);
        assert.match(help, /\+AREA,R=n/);
        assert.doesNotMatch(help, /%RESCAN are not supported/);
    });
});

describe('ftn_bso — %RESCAN to the AreaFix robot (#752)', function () {
    this.timeout(10000);

    let FtnPacket;
    let root;
    let testDb;
    let systemDb;
    let prevConfig;
    let prevMessageDb;
    let prevSystemDb;
    let prevLog;
    let User;
    let getModule;
    let logged;
    let savedUser;
    let config;

    before(() => {
        root = fs.mkdtempSync(paths.join(os.tmpdir(), 'enigma_areafix_rescan_'));
        config = makeConfig(root);
        prevConfig = configModule._pushTestConfig(config);

        const dbModule = require('../core/database.js');
        prevMessageDb = dbModule.dbs.message;
        prevSystemDb = dbModule.dbs.system;
        testDb = new Database(':memory:');
        testDb.pragma('foreign_keys = ON');
        dbModule.initMessageDatabase(testDb);
        dbModule.dbs.message = testDb;
        systemDb = new Database(':memory:');
        links.createTable(systemDb);
        dbModule.dbs.system = systemDb;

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

        //  one local user, the sysop; nobody is called AreaFix
        User = require('../core/user.js');
        savedUser = {
            getUserIdAndNameByLookup: User.getUserIdAndNameByLookup,
            getUserName: User.getUserName,
        };
        User.getUserIdAndNameByLookup = (lookup, cb) =>
            'sysop' === String(lookup).toLowerCase()
                ? cb(null, User.RootUserID, 'SysOp')
                : cb(Errors.DoesNotExist(`No user "${lookup}"`));
        User.getUserName = (userId, cb) => cb(null, 'SysOp');
    });

    after(() => {
        Object.assign(User, savedUser);
        configModule._popTestConfig(prevConfig);
        loggerModule.log = prevLog;
        RELOADED.forEach(m => delete require.cache[require.resolve(m)]);
        const dbModule = require('../core/database.js');
        dbModule.dbs.message = prevMessageDb;
        dbModule.dbs.system = prevSystemDb;
        testDb.close();
        systemDb.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    let mod;
    let seq = 0;

    beforeEach(() => {
        logged.length = 0;
        testDb.exec(
            'DELETE FROM message_meta; DELETE FROM message; DELETE FROM message_area_last_scan;'
        );
        systemDb.exec('DELETE FROM ftn_area_subscription;');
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
        //  the configuration as it was: a test may have changed it, or
        //  added a key (areaFix, maxMessageLength) the fresh one has not
        config.scannerTossers.ftn_bso = makeConfig(root).scannerTossers.ftn_bso;
        config.messageNetworks = makeConfig(root).messageNetworks;
        mod = new getModule();
        mod.moduleConfig = config.scannerTossers.ftn_bso;
        mod.exportTempDir = paths.join(root, 'temp');
        mod.importTempDir = paths.join(root, 'imptemp');
    });

    //  A request from |from|, or any NetMail for this system
    function netmail({
        from = NODE,
        to = LOCAL,
        toName = 'AreaFix',
        fromName = 'Remote Sysop',
        subject = NODE_PASSWORD,
        text = '+FSX_GEN\r',
    } = {}) {
        ++seq;
        let top = `\x01INTL ${addr3D(to)} ${addr3D(from)}\r`;
        if (from.point) {
            top += `\x01FMPT ${from.point}\r`;
        }
        top += `\x01MSGID: ${addr4D(from)} ${(0x2000 + seq).toString(16)}\r`;
        return {
            from,
            to,
            toName,
            fromName,
            subject,
            date: '07 Oct 26  02:30:00',
            body: Buffer.from(
                `${top}${text}--- SomeEditor 1.0\r * Origin: Somewhere (${addr4D(from)})\r`,
                'latin1'
            ),
            attr: Attr.Private | Attr.Local,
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
    function writePacket(sender, messages, password = '', dir = root) {
        const ph = new FtnPacket.PacketHeader(sender, LOCAL, '2+');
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
    function importPacket(packetPath, inboundType = 'secInbound') {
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

    const lastArg = l => String(l.a[l.a.length - 1]);
    const warnings = re => logged.filter(l => 'warn' === l.level && re.test(lastArg(l)));
    const stored = () =>
        testDb
            .prepare(
                'SELECT message_id, to_user_name, from_user_name, subject, message FROM message ORDER BY message_id;'
            )
            .all();
    const replies = () => stored().filter(m => 'AreaFix' === m.from_user_name);
    const notices = () => stored().filter(m => /^AreaFix request from/.test(m.subject));
    const subscribed = () =>
        links.listSubscriptions({}, systemDb).map(s => `${s.areaTag} ${s.address}`);
    const request = async (options, { sender, inboundType } = {}) => {
        const m = netmail(options);
        return importPacket(writePacket(sender || m.from, [m]), inboundType);
    };

    //  ── what is in the message base ──────────────────────────────────────

    let fixtureSeq = 0;
    const addMeta = (messageId, rows) => {
        const stmt = testDb.prepare(
            `INSERT INTO message_meta (message_id, meta_category, meta_name, meta_value)
             VALUES (?, ?, ?, ?);`
        );
        rows.forEach(([category, name, value]) =>
            stmt.run(messageId, category, name, String(value))
        );
    };

    async function addMessage(areaTag, fromUserName) {
        const Message = require('../core/message.js');
        const seq = ++fixtureSeq;
        const message = new Message({
            areaTag,
            toUserName: 'All',
            fromUserName,
            subject: `msg ${seq}`,
            message: `body ${seq}`,
        });
        await new Promise((resolve, reject) =>
            message.persist(err => (err ? reject(err) : resolve()))
        );
        return message;
    }

    //  as the tosser leaves a message it imported from |origin|
    async function addImported(areaTag = 'fsx_gen', origin = HUB, extraMeta = []) {
        const Message = require('../core/message.js');
        const message = await addMessage(areaTag, 'Upstream');
        addMeta(
            message.messageId,
            [
                ['System', 'state_flags0', Message.StateFlags0.Imported],
                ['FtnProperty', 'ftn_orig_network', origin.net],
                ['FtnProperty', 'ftn_orig_node', origin.node],
                ['FtnProperty', 'ftn_seen_by', `${origin.net}/${origin.node}`],
                ['FtnKludge', 'MSGID', `21:1/999 ${(0x5000 + fixtureSeq).toString(16)}`],
                ['FtnKludge', 'PATH', `${origin.net}/${origin.node}`],
            ].concat(extraMeta)
        );
        return message;
    }

    //  a message a user posted here, and the export scan sent on
    async function addExported(areaTag = 'fsx_gen') {
        const Message = require('../core/message.js');
        const message = await addMessage(areaTag, 'Local User');
        addMeta(message.messageId, [
            ['System', 'state_flags0', Message.StateFlags0.Exported],
            ['FtnKludge', 'MSGID', `21:1/121 ${(0x6000 + fixtureSeq).toString(16)}`],
        ]);
        return message;
    }

    //  a message a user posted here that no scan has seen yet
    const addUnexported = (areaTag = 'fsx_gen') => addMessage(areaTag, 'Local User');

    //  ── what was put in the outbound ─────────────────────────────────────

    const outboundPackets = () =>
        filesUnder(paths.join(root, 'outbound')).filter(p => /\.pkt$/i.test(p));

    function readPacket(packetPath) {
        return new Promise((resolve, reject) => {
            const out = { header: null, messages: [] };
            new FtnPacket.Packet().read(
                packetPath,
                (entryType, entryData, next) => {
                    if ('header' === entryType) {
                        out.header = entryData;
                    } else if ('message' === entryType) {
                        out.messages.push(entryData);
                    }
                    return next(null);
                },
                err => (err ? reject(err) : resolve(out))
            );
        });
    }

    //  every EchoMail message in the outbound, in the order it was written
    async function sentEchoMail({ sorted = true } = {}) {
        const sent = [];
        for (const packetPath of outboundPackets().sort()) {
            const { header, messages } = await readPacket(packetPath);
            messages
                .filter(m => m.meta.FtnProperty.ftn_area)
                .forEach(m =>
                    sent.push({
                        to: `${header.destZone}:${header.destNet}/${header.destNode}${
                            header.destPoint ? `.${header.destPoint}` : ''
                        }`,
                        area: m.meta.FtnProperty.ftn_area,
                        subject: m.subject,
                        kludges: m.meta.FtnKludge,
                        seenBy: m.meta.FtnProperty.ftn_seen_by,
                        text: m.message,
                    })
                );
        }
        return sorted
            ? sent.sort((a, b) => Number(a.subject.slice(4)) - Number(b.subject.slice(4)))
            : sent;
    }

    const infos = re => logged.filter(l => 'info' === l.level && re.test(lastArg(l)));
    const lastScans = () =>
        testDb
            .prepare(
                'SELECT scan_toss, area_tag, message_id FROM message_area_last_scan ORDER BY 1, 2;'
            )
            .all();
    const pendingRows = () =>
        testDb
            .prepare(
                `SELECT COUNT(*) AS n FROM message_meta
                WHERE meta_category = 'System' AND meta_name = 'ftn_export_pending';`
            )
            .get().n;

    it('sends the latest messages of the area again, to the node that asked', async () => {
        const all = [];
        for (let i = 0; i < 5; ++i) {
            all.push(await addImported());
        }
        const { err, stats } = await request({ text: '+FSX_GEN,R=3\r' });

        assert.ok(!err, err && err.message);
        assert.equal(stats.areaFixCount, 1);

        //  one packet, read in the order it was written
        assert.equal(outboundPackets().length, 1);
        const sent = await sentEchoMail({ sorted: false });
        assert.deepEqual(
            sent.map(m => m.subject),
            all.slice(2).map(m => m.subject),
            'the last three, oldest first'
        );
        assert.ok(sent.every(m => '21:1/200' === m.to));
        assert.ok(sent.every(m => 'FSX_GEN' === m.area));

        const [reply] = replies();
        assert.match(
            reply.message,
            /FSX_GEN: subscribed\r\nFSX_GEN: up to 3 of its latest message\(s\) will be sent again/
        );
        const [sentLine] = infos(/^AreaFix rescan sent$/);
        assert.deepEqual(sentLine.a[0].areas, ['FSX_GEN']);
        assert.equal(sentLine.a[0].messages, 3);
    });

    it('marks each one RESCANNED, with the address it is sent again from', async () => {
        await addImported();
        await addExported();
        await request({ text: '+FSX_GEN,R\r' });

        const sent = await sentEchoMail();
        assert.equal(sent.length, 2);
        sent.forEach(m => assert.equal(m.kludges.RESCANNED, '21:1/121'));

        //  as the line FSC-0057 gives: no colon after the name
        const raw = Buffer.concat(
            outboundPackets().map(p => fs.readFileSync(p))
        ).toString('latin1');
        assert.equal(raw.split('\x01RESCANNED 21:1/121\r').length - 1, 2);
        assert.ok(!raw.includes('RESCANNED:'));
    });

    it('sends imported mail as it is relayed, and our own as it was exported', async () => {
        const imported = await addImported();
        const ours = await addExported();
        await request({ text: '+FSX_GEN,R\r' });

        const [relayed, local] = await sentEchoMail();
        assert.equal(relayed.subject, imported.subject);
        assert.equal(local.subject, ours.subject);

        //  the MSGID each already had, not a new one
        assert.match(relayed.kludges.MSGID, /^21:1\/999 /);
        assert.match(local.kludges.MSGID, /^21:1\/121 /);
        //  the path it came by, with us added
        assert.deepEqual([].concat(relayed.kludges.PATH), ['1/100 1/121']);
        //  and the node in SEEN-BY, so it does not send it back
        assert.ok([].concat(relayed.seenBy).join(' ').includes('200'));
        //  our origin line on our own post, and none added to the other
        const raw = Buffer.concat(
            outboundPackets().map(p => fs.readFileSync(p))
        ).toString('latin1');
        assert.equal(raw.split(' * Origin: ').length - 1, 1);
    });

    it('sends to nobody else: the hub and the other links get nothing', async () => {
        await addImported('fsx_bbs');
        await addExported('fsx_bbs');
        //  the node is one of the uplinks the sysop wrote for FSX_BBS
        await request({ text: '%RESCAN FSX_BBS\r' });

        const sent = await sentEchoMail();
        assert.equal(sent.length, 2);
        assert.deepEqual([...new Set(sent.map(m => m.to))], ['21:1/200']);
    });

    it('leaves out what the node sent us itself', async () => {
        const fromHub = await addImported('fsx_bbs', HUB);
        await addImported('fsx_bbs', NODE);
        await request({ text: '%RESCAN FSX_BBS\r' });

        assert.deepEqual(
            (await sentEchoMail()).map(m => m.subject),
            [fromHub.subject]
        );
    });

    it('leaves out a post no scan has exported yet: the export scan has it', async () => {
        const exported = await addExported('fsx_bbs');
        await addUnexported('fsx_bbs');
        await request({ text: '%RESCAN FSX_BBS\r' });

        assert.deepEqual(
            (await sentEchoMail()).map(m => m.subject),
            [exported.subject]
        );
    });

    it('leaves out imported mail above the relay watermark: the relay pass has it', async () => {
        const below = await addImported('fsx_bbs');
        testDb
            .prepare(
                `INSERT INTO message_area_last_scan (scan_toss, area_tag, message_id)
                VALUES (?, 'fsx_bbs', ?);`
            )
            .run(links.relayScanToss('21:1/200'), below.messageId);
        await addImported('fsx_bbs');
        const oursAbove = await addExported('fsx_bbs');
        await request({ text: '%RESCAN FSX_BBS\r' });

        //  our own post is not the relay's to send: it goes
        assert.deepEqual(
            (await sentEchoMail()).map(m => m.subject),
            [below.subject, oursAbove.subject]
        );
    });

    it('leaves out a post the node is still owed: the export scan sends it again', async () => {
        const sentBefore = await addExported('fsx_bbs');
        const owed = await addExported('fsx_bbs');
        addMeta(owed.messageId, [['System', 'ftn_export_pending', '21:1/200']]);
        //  owed to somebody else is no reason to leave it out
        addMeta(sentBefore.messageId, [['System', 'ftn_export_pending', '21:1/100']]);
        await request({ text: '%RESCAN FSX_BBS\r' });

        assert.deepEqual(
            (await sentEchoMail()).map(m => m.subject),
            [sentBefore.subject]
        );
    });

    it('moves no watermark and leaves nothing owed; marks what it sent as exported', async () => {
        const Message = require('../core/message.js');
        const imported = await addImported('fsx_bbs');
        await addExported('fsx_bbs');
        const before = lastScans();
        const owedBefore = pendingRows();
        await request({ text: '%RESCAN FSX_BBS\r' });

        assert.equal((await sentEchoMail()).length, 2);
        assert.deepEqual(lastScans(), before);
        assert.equal(pendingRows(), owedBefore);
        //  what any export writes: the relayed message now reads as exported
        const flags = testDb
            .prepare(
                `SELECT MAX(CAST(meta_value AS INTEGER)) AS flags FROM message_meta
                WHERE message_id = ? AND meta_category = 'System'
                  AND meta_name = 'state_flags0';`
            )
            .get(imported.messageId).flags;
        assert.equal(flags & Message.StateFlags0.Exported, Message.StateFlags0.Exported);
    });

    it('sends several areas in one export, each with its own count', async () => {
        for (let i = 0; i < 3; ++i) {
            await addImported('fsx_gen');
            await addImported('fsx_net');
        }
        await request({ text: '+FSX_GEN,R=1\r+FSX_NET,R=2\r' });

        const sent = await sentEchoMail();
        assert.deepEqual(sent.map(m => m.area).sort(), ['FSX_GEN', 'FSX_NET', 'FSX_NET']);
        assert.equal(infos(/^AreaFix rescan sent$/).length, 1);
    });

    it('sends no more than areaFix.rescanMaxMessages of an area', async () => {
        config.scannerTossers.ftn_bso.areaFix = { rescanMaxMessages: 2 };
        for (let i = 0; i < 4; ++i) {
            await addImported();
        }
        await request({ text: '+FSX_GEN,R=100\r' });
        assert.equal((await sentEchoMail()).length, 2);
        assert.match(replies()[0].message, /up to 2 of its latest/);
    });

    it('answers as not supported, and sends nothing, with rescanMaxMessages 0', async () => {
        config.scannerTossers.ftn_bso.areaFix = { rescanMaxMessages: 0 };
        await addImported();
        await request({ text: '+FSX_GEN,R\r' });

        assert.deepEqual(subscribed(), ['FSX_GEN 21:1/200']);
        assert.match(replies()[0].message, /FSX_GEN: rescans are not supported here/);
        assert.deepEqual(await sentEchoMail(), []);
    });

    it('is off until the sysop sets rescanMaxMessages', async () => {
        delete config.scannerTossers.ftn_bso.areaFix;
        await addImported();
        await request({ text: '+FSX_GEN,R\r' });

        assert.equal(mod.getAreaFixConfig().rescanMaxMessages, 0);
        assert.deepEqual(subscribed(), ['FSX_GEN 21:1/200']);
        assert.match(replies()[0].message, /FSX_GEN: rescans are not supported here/);
        assert.deepEqual(await sentEchoMail(), []);

        //  and the configuration a board starts from says the same
        const defaults = require('../core/config_default.js')();
        assert.equal(defaults.scannerTossers.ftn_bso.areaFix.rescanMaxMessages, 0);
        assert.equal(
            defaults.scannerTossers.ftn_bso.areaFix.rescanMaxMessagesPerRequest,
            areaFix.DefaultRescanMaxMessagesPerRequest
        );
    });

    it('sends one request no more than areaFix.rescanMaxMessagesPerRequest', async () => {
        config.scannerTossers.ftn_bso.areaFix.rescanMaxMessagesPerRequest = 3;
        for (let i = 0; i < 4; ++i) {
            await addImported('fsx_gen');
            await addImported('fsx_net');
            await addImported('fsx_bbs');
        }
        await request({ text: '+FSX_GEN,R=2\r+FSX_NET,R=2\r%RESCAN FSX_BBS\r' });

        const sent = await sentEchoMail();
        assert.deepEqual(sent.map(m => m.area).sort(), ['FSX_GEN', 'FSX_GEN', 'FSX_NET']);
        const [reply] = replies();
        assert.match(reply.message, /FSX_NET: up to 1 of its latest/);
        assert.match(
            reply.message,
            /FSX_BBS: no rescan now, one request is sent 3 message\(s\) at most/
        );
    });

    it('takes 1000 for a request when the sysop set none, and 0 as no limit', () => {
        assert.equal(mod.getAreaFixConfig().rescanMaxMessagesPerRequest, 1000);
        config.scannerTossers.ftn_bso.areaFix.rescanMaxMessagesPerRequest = 0;
        assert.equal(mod.getAreaFixConfig().rescanMaxMessagesPerRequest, 0);
    });

    it('sends what arrived marked RESCANNED even above the relay watermark: the relay pass never does', async () => {
        const below = await addImported('fsx_bbs');
        testDb
            .prepare(
                `INSERT INTO message_area_last_scan (scan_toss, area_tag, message_id)
                VALUES (?, 'fsx_bbs', ?);`
            )
            .run(links.relayScanToss('21:1/200'), below.messageId);
        //  old mail the board's own uplink sent again, and new mail
        const old = await addImported('fsx_bbs', HUB, [
            ['FtnKludge', 'RESCANNED', '21:1/100'],
        ]);
        await addImported('fsx_bbs');
        await request({ text: '%RESCAN FSX_BBS\r' });

        const sent = await sentEchoMail();
        assert.deepEqual(
            sent.map(m => m.subject),
            [below.subject, old.subject]
        );
        //  marked as sent again by us, not by where it came from
        sent.forEach(m => assert.equal(m.kludges.RESCANNED, '21:1/121'));
    });

    it('sends a node that gets bundles one bundle, whatever the areas', async () => {
        config.scannerTossers.ftn_bso.nodes['21:1/200'].archiveType = 'zip';
        const bundled = [];
        mod.archUtil = {
            haveArchiver: type => 'zip' === type,
            //  stands in for the archiver: the bundle lists what it was given
            compressTo: (type, bundlePath, files, workDir, cb) => {
                bundled.push({ type, files: files.slice() });
                fs.writeFile(bundlePath, files.join('\n'), cb);
            },
        };
        //  imported mail and our own posts are two packets: one bundle still
        await addImported('fsx_gen');
        await addExported('fsx_gen');
        await addImported('fsx_net');
        await addImported('fsx_bbs');
        const { err } = await request({
            text: '+FSX_GEN,R\r+FSX_NET,R\r%RESCAN FSX_BBS\r',
        });

        assert.ok(!err, err && err.message);
        assert.equal(bundled.length, 1, 'the archiver ran once');
        assert.equal(bundled[0].type, 'zip');
        assert.equal(bundled[0].files.length, 2, 'relayed mail and our own');
        assert.deepEqual(outboundPackets(), [], 'no loose packet beside it');
        const bundles = filesUnder(paths.join(root, 'outbound')).filter(p =>
            /\.(mo|tu|we|th|fr|sa|su)[0-9a-z]$/i.test(p)
        );
        assert.equal(bundles.length, 1);
        assert.equal(infos(/^AreaFix rescan sent$/)[0].a[0].messages, 4);
    });

    it('sends nothing of an area the node is not linked to, whoever asks', () => {
        //  collectAreaFixRescan() looks the link up itself: what it is
        //  handed is not taken on trust
        return (async () => {
            await addImported('fsx_gen');
            const linked = await addImported('fsx_bbs');
            const Address = require('../core/ftn_address.js');
            const { destinations, items, areasSent } = mod.collectAreaFixRescan(
                'fsxnet',
                Address.fromString('21:1/200'),
                [
                    { tag: 'FSX_GEN', count: 5 },
                    { tag: 'FSX_BBS', count: 5 },
                ]
            );
            assert.deepEqual(areasSent, ['FSX_BBS']);
            assert.deepEqual(
                items.map(i => i.uuid),
                [linked.messageUuid]
            );
            assert.ok(destinations.every(d => '21:1/200' === String(d.uplink)));
        })();
    });

    it('says so when there is nothing to send again', async () => {
        await request({ text: '+FSX_GEN,R\r' });
        assert.deepEqual(outboundPackets(), []);
        assert.equal(infos(/^AreaFix rescan: nothing to send again$/).length, 1);
    });

    it('tells the sysop what was asked for again', async () => {
        await addImported('fsx_bbs');
        await request({ text: '%RESCAN FSX_BBS 5\r' });
        const [notice] = notices();
        assert.match(notice.message, /asked for the last 5 message\(s\) of FSX_BBS/);
    });

    describe('one request with rescans per node in rescanMinIntervalMinutes', () => {
        it('refuses the second, says when to ask again, and sends nothing for it', async () => {
            await addImported('fsx_bbs');
            await request({ text: '%RESCAN FSX_BBS\r' });
            assert.equal((await sentEchoMail()).length, 1);

            await request({ text: '%RESCAN FSX_BBS\r+FSX_GEN,R\r' });
            const second = replies()[1].message;
            assert.match(
                second,
                /FSX_BBS: no rescan, one request with rescans is taken every 120 minute\(s\); ask again in 120/
            );
            //  the subscription that came with it is carried out all the same
            assert.match(second, /FSX_GEN: subscribed/);
            assert.deepEqual(subscribed(), ['FSX_GEN 21:1/200']);
            assert.equal((await sentEchoMail()).length, 1, 'nothing more was sent');
        });

        it('does not count a request that asked for none, nor one that was refused them all', async () => {
            await addImported('fsx_bbs');
            await request({ text: '%LIST\r%RESCAN FSX_GEN\r' }); //  not linked: refused
            await request({ text: '%RESCAN FSX_BBS\r' });
            assert.equal((await sentEchoMail()).length, 1);
        });

        it('does not count a request that had nothing sent: an empty area', async () => {
            await request({ text: '%RESCAN FSX_BBS\r' });
            assert.deepEqual(outboundPackets(), []);
            assert.equal(mod.areaFixRescanRefusal('21:1/200'), null);

            await addImported('fsx_bbs');
            await request({ text: '%RESCAN FSX_BBS\r' });
            assert.equal((await sentEchoMail()).length, 1);
            assert.doesNotMatch(replies()[1].message, /no rescan/);
            //  this one did
            assert.match(mod.areaFixRescanRefusal('21:1/200'), /ask again in 120$/);
        });

        it('does not count an area subscribed with a rescan and left again in the same request', async () => {
            await addImported('fsx_gen');
            await addImported('fsx_bbs');
            const { err } = await request({ text: '+FSX_GEN,R\r-FSX_GEN\r' });

            assert.ok(!err, err && err.message);
            assert.deepEqual(subscribed(), []);
            assert.deepEqual(outboundPackets(), []);
            assert.deepEqual(warnings(/rescan/i), []);
            assert.equal(infos(/^AreaFix rescan: nothing to send again$/).length, 1);

            await request({ text: '%RESCAN FSX_BBS\r' });
            assert.equal((await sentEchoMail()).length, 1);
        });

        it('keeps nodes apart', async () => {
            await addImported('fsx_bbs');
            await request({ text: '%RESCAN FSX_BBS\r' });
            await request({ from: POINT, text: '+FSX_BBS,R\r' });

            assert.deepEqual([...new Set((await sentEchoMail()).map(m => m.to))].sort(), [
                '21:1/121.2',
                '21:1/200',
            ]);
        });

        it('takes the next once the time has passed', () => {
            const t0 = 1000000;
            mod.noteAreaFixRescan('21:1/200', t0);
            assert.match(
                mod.areaFixRescanRefusal('21:1/200', t0 + 119 * 60000),
                /ask again in 1$/
            );
            assert.equal(mod.areaFixRescanRefusal('21:1/200', t0 + 120 * 60000), null);
            assert.equal(mod.areaFixRescanRefusal('21:1/300', t0), null);
        });

        it('forgets the nodes whose wait is over', () => {
            mod.noteAreaFixRescan('21:1/200', 0);
            mod.noteAreaFixRescan('21:1/300', 121 * 60000);
            assert.deepEqual([...mod._areaFixRescanAt.keys()], ['21:1/300']);
        });

        it('has no wait with rescanMinIntervalMinutes 0', async () => {
            config.scannerTossers.ftn_bso.areaFix.rescanMinIntervalMinutes = 0;
            await addImported('fsx_bbs');
            await request({ text: '%RESCAN FSX_BBS\r' });
            await request({ text: '%RESCAN FSX_BBS\r' });
            assert.equal((await sentEchoMail()).length, 2);
        });
    });

    describe('a rescan that goes wrong', () => {
        it('is logged, and the request is answered and the packet imported all the same', async () => {
            await addImported('fsx_bbs');
            mod.collectAreaFixRescan = () => {
                throw new Error('database is locked');
            };
            const { err, stats } = await request({ text: '%RESCAN FSX_BBS\r' });

            assert.ok(!err, err && err.message);
            assert.equal(stats.areaFixCount, 1);
            assert.equal(replies().length, 1);
            assert.equal(warnings(/^AreaFix rescan could not be prepared$/).length, 1);
        });

        it('calls back once when the export throws', async () => {
            await addImported('fsx_bbs');
            mod.exportEchoMailToDestinations = () => {
                throw new Error('disk full');
            };
            const { err } = await request({ text: '%RESCAN FSX_BBS\r' });
            assert.ok(!err, err && err.message);
            assert.equal(warnings(/^AreaFix rescan failed$/).length, 1);
        });

        it('says so when the node could not be sent to, and does not try again', async () => {
            await addImported('fsx_bbs');
            const real = mod.exportEchoMailToDestinations;
            mod.exportEchoMailToDestinations = (destinations, items, cb) => {
                destinations.forEach(d => {
                    d.error = new Error('no room');
                });
                return cb(null, destinations);
            };
            await request({ text: '%RESCAN FSX_BBS\r' });
            mod.exportEchoMailToDestinations = real;

            assert.equal(
                warnings(/^AreaFix rescan incomplete; it is not tried again$/).length,
                1
            );
            assert.equal(pendingRows(), 0);
        });
    });

    describe('mail that arrives marked RESCANNED', () => {
        it('is read with its address, colon and all', async () => {
            const packetPath = paths.join(root, 'rescanned.pkt');
            const ph = new FtnPacket.PacketHeader(HUB, LOCAL, '2+');
            const m = netmail({
                from: HUB,
                toName: 'All',
                text: 'old mail\r',
            });
            m.body = Buffer.from(
                'AREA:FSX_GEN\r\x01MSGID: 21:1/100 0000abcd\r\x01RESCANNED 21:1/100@fsxnet\r' +
                    'old mail\r--- X\r * Origin: Hub (21:1/100)\rSEEN-BY: 1/100\r\x01PATH: 1/100\r',
                'latin1'
            );
            m.attr = 0;
            fs.writeFileSync(
                packetPath,
                Buffer.concat([
                    new FtnPacket.Packet().getPacketHeaderBuffer(ph),
                    packedMessage(m),
                    Buffer.from([0x00, 0x00]),
                ])
            );

            const { messages } = await readPacket(packetPath);
            assert.equal(messages[0].meta.FtnKludge.RESCANNED, '21:1/100@fsxnet');
            assert.equal(messages[0].meta.FtnKludge.MSGID, '21:1/100 0000abcd');
            assert.ok(
                Object.keys(messages[0].meta.FtnKludge).every(k => !/^RESCANNED./.test(k))
            );
        });

        it('is not passed on by the relay', async () => {
            //  the first pass only sets each link's watermark
            await addImported('fsx_bbs');
            await new Promise(resolve => mod.performEchoMailRelayExport(resolve));
            assert.deepEqual(outboundPackets(), []);

            const fresh = await addImported('fsx_bbs');
            await addImported('fsx_bbs', HUB, [['FtnKludge', 'RESCANNED', '21:1/100']]);
            const err = await new Promise(resolve =>
                mod.performEchoMailRelayExport(resolve)
            );

            assert.ok(!err, err && err.message);
            assert.deepEqual(
                (await sentEchoMail()).map(m => m.subject),
                [fresh.subject]
            );
        });
    });
});
