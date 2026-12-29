'use strict';

//
//  NetMail in transit (#1463).
//
//  A NetMail that arrives for another system is passed on when a nodes{}
//  entry says `routeNetMail: true`: for a point of ours when the entry is the
//  point's, for anyone else when the entry is the sending node's and that
//  node is authenticated (its packetPassword, or the secure inbound).
//
//  Packets go through the real importMessagesFromPacketFile into an in-memory
//  message base and a temporary outbound, and what is checked is what a
//  downstream system would get: the packet in the outbound, read back with
//  the packet parser.
//

const { strict: assert } = require('assert');
const fs = require('fs');
const os = require('os');
const paths = require('path');
const Database = require('better-sqlite3');

const configModule = require('../core/config.js');
const loggerModule = require('../core/logger.js');

const LOCAL = { zone: 21, net: 1, node: 121, point: 0 };
const HUB = { zone: 21, net: 1, node: 100, point: 0 };
const POINT = { zone: 21, net: 1, node: 121, point: 1 }; //  routeNetMail, no password
const POINT_PW = { zone: 21, net: 1, node: 121, point: 2 }; //  routeNetMail + packetPassword
const POINT_PLAIN = { zone: 21, net: 1, node: 121, point: 3 }; //  no routeNetMail
const HUB_PASSWORD = 'SeCrEt';
const POINT_PASSWORD = 'PoInT';

const Attr = { Private: 0x0001, Crash: 0x0002, InTransit: 0x0020, Local: 0x0100 };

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
                },
                packetMsgEncoding: 'utf8',
                nodes: {
                    '21:1/100': { packetType: '2+', packetPassword: HUB_PASSWORD },
                    '21:1/121.1': { packetType: '2+', routeNetMail: true },
                    '21:1/121.2': {
                        packetType: '2+',
                        routeNetMail: true,
                        packetPassword: POINT_PASSWORD,
                    },
                    '21:1/121.3': { packetType: '2+' },
                },
                netMail: {
                    routes: {
                        '21:*': { address: '21:1/100' },
                        '21:1/121.1': { address: '21:1/121.1' },
                        '21:1/121.2': { address: '21:1/121.2' },
                        '21:1/121.3': { address: '21:1/121.3' },
                    },
                },
            },
        },
        messageNetworks: {
            ftn: {
                networks: { fsxnet: { localAddress: '21:1/121', defaultZone: 21 } },
                areas: {},
            },
        },
    };
}

const addr4D = a => `${a.zone}:${a.net}/${a.node}${a.point ? `.${a.point}` : ''}`;
const addr3D = a => `${a.zone}:${a.net}/${a.node}`;

describe('ftn_bso — NetMail in transit (#1463)', function () {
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

    before(() => {
        root = fs.mkdtempSync(paths.join(os.tmpdir(), 'enigma_ftntransit_'));
        prevConfig = configModule._pushTestConfig(makeConfig(root));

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
        User.getUserIdAndNameByLookup = (lookup, cb) =>
            'sysop' === String(lookup).toLowerCase()
                ? cb(null, User.RootUserID, 'SysOp')
                : cb(new Error(`No user "${lookup}"`));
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
        for (const d of ['outbound', 'ftn_in', 'ftn_secin', 'temp']) {
            fs.rmSync(paths.join(root, d), { recursive: true, force: true });
            fs.mkdirSync(paths.join(root, d), { recursive: true });
        }
        mod = new getModule();
        mod.moduleConfig = makeConfig(root).scannerTossers.ftn_bso;
        mod.exportTempDir = paths.join(root, 'temp');
        mod.importInboundType = 'inbound';
    });

    //  One packed message from |from| to |to| (final addresses), as |from|'s
    //  own software would write it.
    function netmail(label, { from, to, toName = 'Somebody', extra = '', attr } = {}) {
        const subject = `${label} ${++seq}`;
        let body = `\x01INTL ${addr3D(to)} ${addr3D(from)}\r`;
        if (from.point) {
            body += `\x01FMPT ${from.point}\r`;
        }
        if (to.point) {
            body += `\x01TOPT ${to.point}\r`;
        }
        body += `\x01MSGID: ${addr4D(from)} ${(0x1000 + seq).toString(16)}\r`;
        body += `${extra}Body of ${subject}\r--- SomeEditor 1.0\r * Origin: Somewhere (${addr4D(from)})\r`;
        return {
            from,
            to,
            toName,
            subject,
            body,
            attr: undefined === attr ? Attr.Private | Attr.Local : attr,
        };
    }

    function packedMessage(m) {
        const head = Buffer.alloc(14);
        head.writeUInt16LE(2, 0);
        head.writeUInt16LE(m.from.node, 2);
        head.writeUInt16LE(m.to.node, 4);
        head.writeUInt16LE(m.from.net, 6);
        head.writeUInt16LE(m.to.net, 8);
        head.writeUInt16LE(m.attr, 10);
        const dateField = Buffer.alloc(20);
        dateField.write('07 Oct 26  02:30:00', 'ascii');
        return Buffer.concat([
            head,
            dateField,
            Buffer.from(
                `${m.toName}\x00Writer\x00${m.subject}\x00${m.body}\x00`,
                'latin1'
            ),
        ]);
    }

    //  A packet from |sender| to this system holding |messages|
    function writePacket(sender, messages, password = '') {
        const ph = new FtnPacket.PacketHeader(sender, LOCAL, '2+');
        ph.password = password;
        const packetPath = paths.join(root, `p${++seq}.pkt`);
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

    //  The packets in the outbound, parsed: [{ header, messages, raw }]
    async function readOutbound() {
        const result = [];
        for (const file of outboundPackets()) {
            const entry = {
                file,
                header: null,
                messages: [],
                raw: fs.readFileSync(file),
            };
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

    const messageCount = () =>
        testDb.prepare('SELECT COUNT(*) AS n FROM message;').get().n;

    const warned = re =>
        logged.some(l => 'warn' === l.level && re.test(String(l.a[l.a.length - 1])));

    // ─── from a point, to the world ──────────────────────────────────────────

    it('passes on NetMail from a point with routeNetMail and a packetPassword', async () => {
        const elsewhere = { zone: 21, net: 4, node: 106, point: 0 };
        const m = netmail('to the world', { from: POINT_PW, to: elsewhere });
        const err = await importPacket(writePacket(POINT_PW, [m], POINT_PASSWORD));
        assert.ok(!err, err && err.message);

        assert.equal(messageCount(), 0, 'a message in transit is not stored');

        const out = await readOutbound();
        assert.equal(out.length, 1, 'one packet in the outbound');
        const [{ header, messages, raw }] = out;

        //  the packet goes to the hub, with the hub's password...
        assert.equal(header.destAddress.net, HUB.net);
        assert.equal(header.destAddress.node, HUB.node);
        assert.equal(header.origAddress.node, LOCAL.node);
        assert.equal(header.password, HUB_PASSWORD);

        //  ...and the message is still the point's, for the same destination
        assert.equal(messages.length, 1);
        const got = messages[0];
        assert.equal(got.subject, m.subject);
        assert.equal(got.fromUserName, 'Writer');
        assert.equal(got.toUserName, 'Somebody');
        assert.equal(got.meta.FtnProperty.ftn_msg_orig_node, POINT_PW.node);
        assert.equal(got.meta.FtnProperty.ftn_msg_orig_net, POINT_PW.net);
        assert.equal(got.meta.FtnProperty.ftn_msg_dest_node, elsewhere.node);
        assert.equal(got.meta.FtnProperty.ftn_msg_dest_net, elsewhere.net);
        assert.equal(got.meta.FtnKludge.INTL, `${addr3D(elsewhere)} ${addr3D(POINT_PW)}`);
        assert.equal(String(got.meta.FtnKludge.FMPT), '2');
        assert.equal(
            got.meta.FtnKludge.MSGID,
            `${addr4D(POINT_PW)} ${(0x1000 + seq - 1).toString(16)}`
        );

        const flags = got.meta.FtnProperty.ftn_attr_flags;
        assert.ok(flags & Attr.Private, 'still private');
        assert.ok(flags & Attr.InTransit, 'marked in transit');
        assert.ok(!(flags & Attr.Local), 'no longer "from this system"');

        //  one tear line and one origin: the writer's, none of ours
        const text = raw.toString('latin1');
        assert.equal(text.split('\r--- ').length - 1, 1, 'one tear line');
        assert.equal(text.split(' * Origin: ').length - 1, 1, 'one origin line');
        assert.ok(text.includes(`* Origin: Somewhere (${addr4D(POINT_PW)})`));

        //  our Via, after the origin line
        const via = [].concat(got.meta.FtnKludge.Via || []);
        assert.equal(via.length, 1);
        assert.ok(via[0].startsWith('21:1/121'), via[0]);
        assert.ok(
            text.indexOf('\x01Via ') > text.indexOf(' * Origin: '),
            'Via closes the message'
        );
    });

    it('passes on NetMail from a point with routeNetMail that came in the secure inbound', async () => {
        mod.importInboundType = 'secInbound';
        const elsewhere = { zone: 21, net: 4, node: 106, point: 0 };
        const m = netmail('secure session', { from: POINT, to: elsewhere });
        const err = await importPacket(writePacket(POINT, [m]));
        assert.ok(!err, err && err.message);

        const out = await readOutbound();
        assert.equal(out.length, 1);
        assert.equal(out[0].messages[0].subject, m.subject);
        assert.equal(messageCount(), 0);
    });

    it('knows the point when its packet keeps origNet and leaves auxNet at 0', async () => {
        //  FSC-0048 lets a point hide its net (origNet -1, real net in
        //  auxNet); FidoMail for one writes the net in origNet and 0 in auxNet
        const elsewhere = { zone: 21, net: 4, node: 106, point: 0 };
        const m = netmail('plain origNet', { from: POINT, to: elsewhere });
        const packetPath = writePacket(POINT, [m]);
        const raw = fs.readFileSync(packetPath);
        raw.writeUInt16LE(POINT.net, 20); //  origNet
        raw.writeUInt16LE(0, 38); //  auxNet
        fs.writeFileSync(packetPath, raw);

        mod.importInboundType = 'secInbound';
        const err = await importPacket(packetPath);
        assert.ok(!err, err && err.message);

        assert.equal(messageCount(), 0);
        const out = await readOutbound();
        assert.equal(out.length, 1);
        assert.equal(out[0].messages[0].subject, m.subject);
    });

    it('refuses it from the unprotected inbound when the point has no packetPassword', async () => {
        const elsewhere = { zone: 21, net: 4, node: 106, point: 0 };
        const m = netmail('unauthenticated', { from: POINT, to: elsewhere });
        const err = await importPacket(writePacket(POINT, [m]));

        //  as before: taken for local mail, and there is no such local user
        assert.ok(err, 'the packet is refused, as before');
        assert.match(err.message, /Could not get local user ID/);
        assert.equal(outboundPackets().length, 0, 'nothing is passed on');
        assert.ok(warned(/NetMail in transit refused/), 'and the log says why');
    });

    it('refuses it from a node without routeNetMail, as before', async () => {
        mod.importInboundType = 'secInbound';
        const elsewhere = { zone: 21, net: 4, node: 106, point: 0 };
        const m = netmail('not allowed', { from: POINT_PLAIN, to: elsewhere });
        const err = await importPacket(writePacket(POINT_PLAIN, [m]));

        assert.ok(err);
        assert.match(err.message, /Could not get local user ID/);
        assert.equal(outboundPackets().length, 0);
        assert.ok(!warned(/NetMail in transit refused/), 'not a transit question at all');
    });

    it('does not pass on what the hub sends for a third system', async () => {
        const elsewhere = { zone: 21, net: 4, node: 106, point: 0 };
        const m = netmail('misrouted', { from: HUB, to: elsewhere });
        const err = await importPacket(writePacket(HUB, [m], HUB_PASSWORD));

        assert.ok(err);
        assert.match(err.message, /Could not get local user ID/);
        assert.equal(outboundPackets().length, 0);
    });

    // ─── from the world, to a point ──────────────────────────────────────────

    it('passes NetMail for a point with routeNetMail on to that point', async () => {
        const writer = { zone: 21, net: 4, node: 106, point: 0 };
        const m = netmail('for the point', {
            from: writer,
            to: POINT,
            toName: 'Point Op',
        });
        const err = await importPacket(writePacket(HUB, [m], HUB_PASSWORD));
        assert.ok(!err, err && err.message);

        assert.equal(messageCount(), 0, 'not delivered to a local user');

        const out = await readOutbound();
        assert.equal(out.length, 1);
        const [{ header, messages, file }] = out;
        assert.equal(header.destAddress.node, POINT.node);
        assert.equal(header.destAddress.point, POINT.point);
        assert.ok(
            outboundFiles().some(f => /\.pnt[\\/][^\\/]+\.[a-z]lo$/i.test(f)),
            `flow file for the point: ${outboundFiles().join(', ')} (${file})`
        );

        const got = messages[0];
        assert.equal(got.toUserName, 'Point Op');
        assert.equal(String(got.meta.FtnKludge.TOPT), '1');
        assert.equal(got.meta.FtnProperty.ftn_msg_orig_node, writer.node);
        assert.equal(got.meta.FtnProperty.ftn_msg_orig_net, writer.net);
    });

    it('still delivers NetMail for a point without routeNetMail to the local user', async () => {
        const writer = { zone: 21, net: 4, node: 106, point: 0 };
        const m = netmail('for a plain point', {
            from: writer,
            to: POINT_PLAIN,
            toName: 'SysOp',
        });
        const err = await importPacket(writePacket(HUB, [m], HUB_PASSWORD));
        assert.ok(!err, err && err.message);

        assert.equal(messageCount(), 1, 'stored, as before');
        assert.equal(outboundPackets().length, 0);
    });

    it('still delivers NetMail for this system to the local user', async () => {
        mod.importInboundType = 'secInbound';
        const m = netmail('for the board', { from: POINT, to: LOCAL, toName: 'SysOp' });
        const err = await importPacket(writePacket(POINT, [m]));
        assert.ok(!err, err && err.message);

        assert.equal(messageCount(), 1);
        assert.equal(outboundPackets().length, 0);
    });

    // ─── between points, mixed packets, loops ────────────────────────────────

    it('passes NetMail from one point on to another', async () => {
        const m = netmail('point to point', { from: POINT_PW, to: POINT });
        const err = await importPacket(writePacket(POINT_PW, [m], POINT_PASSWORD));
        assert.ok(!err, err && err.message);

        const out = await readOutbound();
        assert.equal(out.length, 1);
        assert.equal(out[0].header.destAddress.point, POINT.point);
    });

    it('handles a packet with mail for the board and mail in transit', async () => {
        const elsewhere = { zone: 21, net: 4, node: 106, point: 0 };
        const local = netmail('mixed local', {
            from: POINT_PW,
            to: LOCAL,
            toName: 'SysOp',
        });
        const transit = netmail('mixed transit', { from: POINT_PW, to: elsewhere });
        const err = await importPacket(
            writePacket(POINT_PW, [local, transit], POINT_PASSWORD)
        );
        assert.ok(!err, err && err.message);

        assert.equal(messageCount(), 1, 'the local one is stored');
        const out = await readOutbound();
        assert.equal(out.length, 1, 'the other one is passed on');
        assert.equal(out[0].messages[0].subject, transit.subject);
        assert.ok(
            logged.some(
                l => 'info' === l.level && /1 NetMail in transit passed on/.test(l.a[1])
            ),
            'and the import summary counts it'
        );
    });

    it('keeps the Via lines already there and adds its own last', async () => {
        const elsewhere = { zone: 21, net: 4, node: 106, point: 0 };
        const m = netmail('with via', { from: POINT_PW, to: elsewhere });
        m.body += '\x01Via 21:1/121.2 @20261007.023000.UTC PointSoft 1.0\r';
        const err = await importPacket(writePacket(POINT_PW, [m], POINT_PASSWORD));
        assert.ok(!err, err && err.message);

        const [{ messages }] = await readOutbound();
        const via = [].concat(messages[0].meta.FtnKludge.Via);
        assert.equal(via.length, 2);
        assert.ok(via[0].startsWith('21:1/121.2 '), via[0]);
        assert.ok(/^21:1\/121(@\S+)? /.test(via[1]), via[1]);
    });

    it('refuses a message that has already been through this system', async () => {
        const elsewhere = { zone: 21, net: 4, node: 106, point: 0 };
        const m = netmail('loop', { from: POINT_PW, to: elsewhere });
        m.body += '\x01Via 21:1/121 @20261007.023000.UTC ENiGMA1/2 0.7.0\r';
        const err = await importPacket(writePacket(POINT_PW, [m], POINT_PASSWORD));

        assert.ok(err);
        assert.match(err.message, /already been through this system/);
        assert.equal(outboundPackets().length, 0);
    });

    it('refuses to send a message back to the node it came from', async () => {
        //  for a third system, from the hub's own downlink that is routed
        //  through... the hub: 21:* goes to 21:1/100
        mod.moduleConfig.nodes['21:1/100'].routeNetMail = true;
        const elsewhere = { zone: 21, net: 4, node: 106, point: 0 };
        const m = netmail('ping pong', { from: HUB, to: elsewhere });
        const err = await importPacket(writePacket(HUB, [m], HUB_PASSWORD));

        assert.ok(err);
        assert.match(err.message, /would go back to/);
        assert.equal(outboundPackets().length, 0);
    });

    it('fails when there is no route for the destination', async () => {
        const otherZone = { zone: 99, net: 1, node: 1, point: 0 };
        const m = netmail('no route', { from: POINT_PW, to: otherZone });
        const err = await importPacket(writePacket(POINT_PW, [m], POINT_PASSWORD));

        assert.ok(err, 'the packet is kept for the operator');
        assert.equal(outboundPackets().length, 0);
        assert.equal(messageCount(), 0);
    });

    it('drops the Crash and Hold flags of the last hop', async () => {
        const elsewhere = { zone: 21, net: 4, node: 106, point: 0 };
        const m = netmail('crash', {
            from: POINT_PW,
            to: elsewhere,
            attr: Attr.Private | Attr.Local | Attr.Crash,
        });
        const err = await importPacket(writePacket(POINT_PW, [m], POINT_PASSWORD));
        assert.ok(!err, err && err.message);

        const [{ messages }] = await readOutbound();
        const flags = messages[0].meta.FtnProperty.ftn_attr_flags;
        assert.ok(!(flags & Attr.Crash));
        assert.ok(flags & Attr.InTransit);
    });

    it('reads the destination from the header and TOPT when there is no INTL', async () => {
        const writer = { zone: 21, net: 4, node: 106, point: 0 };
        const m = netmail('no intl', { from: writer, to: POINT });
        m.body = m.body.replace(/^\x01INTL [^\r]*\r/, '');
        const err = await importPacket(writePacket(HUB, [m], HUB_PASSWORD));
        assert.ok(!err, err && err.message);

        const out = await readOutbound();
        assert.equal(out.length, 1);
        assert.equal(out[0].header.destAddress.point, POINT.point);
    });
});
