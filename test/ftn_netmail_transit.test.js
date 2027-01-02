'use strict';

//
//  NetMail in transit (#1463).
//
//  A NetMail that arrives for another system is passed on when a nodes{}
//  entry has `routeNetMail`: the entry of the node it is for (a point of ours,
//  a downlink), or else the entry of the node that sent the packet. `true`
//  takes it from any inbound; "secure" only from an authenticated node (its
//  packetPassword, or the secure inbound). What is neither for us nor passed
//  on is refused, one message at a time, and never stored.
//
//  Packets go through the real import into an in-memory message base and a
//  temporary outbound, and what is checked is what a downstream system would
//  get: the packet in the outbound, byte for byte and read back with the
//  packet parser.
//

const { strict: assert } = require('assert');
const fs = require('fs');
const os = require('os');
const paths = require('path');
const Database = require('better-sqlite3');

const configModule = require('../core/config.js');
const loggerModule = require('../core/logger.js');
const { Errors } = require('../core/enig_error.js');

const LOCAL = { zone: 21, net: 1, node: 121, point: 0 };
const HUB = { zone: 21, net: 1, node: 100, point: 0 };
const POINT = { zone: 21, net: 1, node: 121, point: 1 }; //  routeNetMail: true
const POINT_PW = { zone: 21, net: 1, node: 121, point: 2 }; //  "secure" + packetPassword
const POINT_PLAIN = { zone: 21, net: 1, node: 121, point: 3 }; //  no routeNetMail
const POINT_SECURE = { zone: 21, net: 1, node: 121, point: 4 }; //  "secure", no password
const ELSEWHERE = { zone: 21, net: 4, node: 106, point: 0 };
const HUB_PASSWORD = 'SeCrEt';
const POINT_PASSWORD = 'PoInT';

const Attr = {
    Private: 0x0001,
    Crash: 0x0002,
    FileAttached: 0x0010,
    InTransit: 0x0020,
    Local: 0x0100,
    FileRequest: 0x0800,
    ReturnReceiptRequest: 0x1000,
    FileUpdateRequest: 0x8000,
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
                    '21:1/121.2': {
                        packetType: '2+',
                        routeNetMail: 'secure',
                        packetPassword: POINT_PASSWORD,
                    },
                    '21:1/121.3': { packetType: '2+' },
                    '21:1/121.4': { packetType: '2+', routeNetMail: 'secure' },
                    //  a wildcard entry speaks for every node it matches
                    '21:5/*': { packetType: '2+', routeNetMail: true },
                    '21:6/*': { packetType: '2+', routeNetMail: 'secure' },
                },
                //  nothing but the catch-all: the points are reached at
                //  their own nodes{} entries
                netMail: { routes: { '21:*': { address: '21:1/100' } } },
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
        mod = new getModule();
        mod.moduleConfig = makeConfig(root).scannerTossers.ftn_bso;
        mod.exportTempDir = paths.join(root, 'temp');
        mod.importTempDir = paths.join(root, 'imptemp');
    });

    //  One message from |from| to |to| (final addresses), as |from|'s own
    //  software would write it. |body| replaces the text between the kludges
    //  and the tear line; a Buffer is taken as it is.
    function netmail(
        label,
        { from, to = ELSEWHERE, toName = 'Somebody', attr, body, kludges = '', date } = {}
    ) {
        const subject = `${label} ${++seq}`;
        let top = `\x01INTL ${addr3D(to)} ${addr3D(from)}\r`;
        if (from.point) {
            top += `\x01FMPT ${from.point}\r`;
        }
        if (to.point) {
            top += `\x01TOPT ${to.point}\r`;
        }
        top += `\x01MSGID: ${addr4D(from)} ${(0x1000 + seq).toString(16)}\r${kludges}`;
        const tail = `--- SomeEditor 1.0\r * Origin: Somewhere (${addr4D(from)})\r`;
        const text = undefined === body ? `Body of ${subject}\r` : body;
        return {
            from,
            to,
            toName,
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
            Buffer.from(`${m.toName}\x00Writer\x00${m.subject}\x00`, 'latin1'),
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

    // ─── from a point, to the world ──────────────────────────────────────────

    it('passes on NetMail from a node with routeNetMail: true, from any inbound', async () => {
        const m = netmail('to the world', { from: POINT });
        const { err, stats } = await importPacket(writePacket(POINT, [m]), 'inbound');
        assert.ok(!err, err && err.message);
        assert.equal(stats.transitCount, 1);

        assert.equal(messageCount(), 0, 'a message in transit is not stored');

        const out = await readOutbound();
        assert.equal(out.length, 1, 'one packet in the outbound');
        const [{ header, messages, packed }] = out;

        //  the packet goes to the hub, with the hub's password...
        assert.equal(header.destAddress.net, HUB.net);
        assert.equal(header.destAddress.node, HUB.node);
        assert.equal(header.origAddress.node, LOCAL.node);
        assert.equal(header.password, HUB_PASSWORD);

        //  ...and the message is still the point's, for the same destination
        assertPassedOnUnchanged(packed, m, IN_TRANSIT);
        assert.equal(messages.length, 1);
        const got = messages[0];
        assert.equal(got.subject, m.subject);
        assert.equal(got.fromUserName, 'Writer');
        assert.equal(got.toUserName, 'Somebody');
        assert.equal(got.meta.FtnProperty.ftn_msg_orig_node, POINT.node);
        assert.equal(got.meta.FtnProperty.ftn_msg_orig_net, POINT.net);
        assert.equal(got.meta.FtnProperty.ftn_msg_dest_node, ELSEWHERE.node);
        assert.equal(got.meta.FtnProperty.ftn_msg_dest_net, ELSEWHERE.net);
        assert.equal(got.meta.FtnKludge.INTL, `${addr3D(ELSEWHERE)} ${addr3D(POINT)}`);
        assert.equal(String(got.meta.FtnKludge.FMPT), '1');
        assert.equal(got.meta.FtnKludge.MSGID, m.msgId);
        assert.equal([].concat(got.meta.FtnKludge.Via || []).length, 1);
    });

    it('"secure": passes on what came with the node\'s packetPassword', async () => {
        const m = netmail('with password', { from: POINT_PW });
        const { err } = await importPacket(
            writePacket(POINT_PW, [m], POINT_PASSWORD),
            'inbound'
        );
        assert.ok(!err, err && err.message);

        const out = await readOutbound();
        assert.equal(out.length, 1);
        assertPassedOnUnchanged(out[0].packed, m, IN_TRANSIT);
        assert.equal(messageCount(), 0);
    });

    it('"secure": passes on what came through the secure inbound', async () => {
        const m = netmail('secure session', { from: POINT_SECURE });
        const { err } = await importPacket(writePacket(POINT_SECURE, [m]), 'secInbound');
        assert.ok(!err, err && err.message);

        const out = await readOutbound();
        assert.equal(out.length, 1);
        assertPassedOnUnchanged(out[0].packed, m, IN_TRANSIT);
        assert.equal(messageCount(), 0);
    });

    it('"secure": refuses what came through the unprotected inbound without a packetPassword', async () => {
        //  to a name a local user has: it must not end up in that mailbox
        const m = netmail('unauthenticated', { from: POINT_SECURE, toName: 'SysOp' });
        const { err, stats } = await importPacket(
            writePacket(POINT_SECURE, [m]),
            'inbound'
        );

        assert.ok(!err, 'the packet itself is fine');
        assert.equal(stats.notPassedOnCount, 1);
        assert.equal(outboundPackets().length, 0, 'nothing is passed on');
        assert.equal(messageCount(), 0, 'and nothing is stored');

        const [w] = warnings(/not passed on/);
        assert.ok(w, 'the log says so');
        assert.match(
            lastArg(w),
            /needs a password-protected session or a packetPassword/
        );
        assert.equal(w.a[0].sender, addr4D(POINT_SECURE));
        assert.equal(w.a[0].dest, addr3D(ELSEWHERE));
        assert.equal(w.a[0].MSGID, m.msgId);
    });

    it('knows the point when its packet keeps origNet and leaves auxNet at 0', async () => {
        //  FSC-0048 lets a point hide its net (origNet -1, real net in
        //  auxNet); FidoMail for one writes the net in origNet and 0 in auxNet
        const m = netmail('plain origNet', { from: POINT });
        const packetPath = writePacket(POINT, [m]);
        const raw = fs.readFileSync(packetPath);
        raw.writeUInt16LE(POINT.net, 20); //  origNet
        raw.writeUInt16LE(0, 38); //  auxNet
        fs.writeFileSync(packetPath, raw);

        const { err } = await importPacket(packetPath);
        assert.ok(!err, err && err.message);

        assert.equal(messageCount(), 0);
        const out = await readOutbound();
        assert.equal(out.length, 1);
        assert.equal(out[0].messages[0].subject, m.subject);
    });

    it('takes routeNetMail from a wildcard entry for every node it matches', async () => {
        const downlink = { zone: 21, net: 5, node: 7, point: 0 };
        const m = netmail('wildcard', { from: downlink });
        const { err } = await importPacket(writePacket(downlink, [m]));
        assert.ok(!err, err && err.message);
        assert.equal((await readOutbound()).length, 1);
    });

    // ─── from the world, to a downlink ───────────────────────────────────────

    it('passes NetMail for a downlink with routeNetMail straight to it', async () => {
        //  a reply coming back from the hub, which has no routeNetMail, with
        //  only the catch-all route to the hub configured
        const downlink = { zone: 21, net: 5, node: 10, point: 0 };
        const m = netmail('reply for the downlink', { from: ELSEWHERE, to: downlink });
        const { err, stats } = await importPacket(writePacket(HUB, [m], HUB_PASSWORD));
        assert.ok(!err, err && err.message);
        assert.equal(stats.notPassedOnCount, 0);
        assert.equal(messageCount(), 0);

        const out = await readOutbound();
        assert.equal(out.length, 1);
        assert.equal(out[0].header.destAddress.net, downlink.net);
        assert.equal(out[0].header.destAddress.node, downlink.node);
        assertPassedOnUnchanged(out[0].packed, m, IN_TRANSIT);
    });

    it("hands NetMail for a downlink's point to its boss node", async () => {
        //  21:5/10 does not poll for a flow file of its point: the message
        //  goes to the boss, which delivers it on by its TOPT
        const boss = { zone: 21, net: 5, node: 10, point: 0 };
        const itsPoint = { zone: 21, net: 5, node: 10, point: 2 };
        const m = netmail('for the point of a downlink', {
            from: ELSEWHERE,
            to: itsPoint,
        });
        const { err, stats } = await importPacket(writePacket(HUB, [m], HUB_PASSWORD));
        assert.ok(!err, err && err.message);
        assert.equal(stats.notPassedOnCount, 0);
        assert.equal(messageCount(), 0);

        const out = await readOutbound();
        assert.equal(out.length, 1);
        assert.equal(out[0].header.destAddress.net, boss.net);
        assert.equal(out[0].header.destAddress.node, boss.node);
        assert.equal(Number(out[0].header.destAddress.point) || 0, 0);
        assert.ok(
            !outboundFiles().some(f => /\.pnt/i.test(f)),
            `nothing filed for the point itself: ${outboundFiles().join(', ')}`
        );
        //  byte for byte, so the TOPT is the one it came with
        assertPassedOnUnchanged(out[0].packed, m, IN_TRANSIT);
        assert.match(out[0].packed.toString('latin1'), /\x01TOPT 2\r/);

        const flows = outboundFiles().filter(f => /\.[a-z]lo$/i.test(f));
        assert.equal(flows.length, 1);
        assert.match(paths.basename(flows[0]), /^0005000a\./i);
    });

    it('"secure" on a downlink: only an authenticated node may send it NetMail', async () => {
        const downlink = { zone: 21, net: 6, node: 10, point: 0 };
        const stranger = { zone: 21, net: 9, node: 9, point: 0 };
        const m = netmail('for the secure downlink', { from: stranger, to: downlink });

        const refused = await importPacket(writePacket(stranger, [m]), 'inbound');
        assert.ok(!refused.err, refused.err && refused.err.message);
        assert.equal(refused.stats.notPassedOnCount, 1);
        assert.equal(outboundPackets().length, 0);

        //  the hub has a packetPassword
        const taken = await importPacket(writePacket(HUB, [m], HUB_PASSWORD));
        assert.ok(!taken.err, taken.err && taken.err.message);
        const out = await readOutbound();
        assert.equal(out.length, 1);
        assert.equal(out[0].header.destAddress.net, downlink.net);
    });

    it('a "secure" destination is not opened by a sender with routeNetMail: true', async () => {
        const downlink = { zone: 21, net: 6, node: 10, point: 0 };
        const m = netmail('point to secure downlink', { from: POINT, to: downlink });
        const { err, stats } = await importPacket(writePacket(POINT, [m]), 'inbound');
        assert.ok(!err, err && err.message);
        assert.equal(stats.notPassedOnCount, 1);
        assert.equal(outboundPackets().length, 0);
    });

    // ─── for another system, and not passed on ───────────────────────────────

    it('refuses NetMail for another system from a node without routeNetMail', async () => {
        //  it used to be stored for the local user of the same name
        const m = netmail('not allowed', { from: POINT_PLAIN, toName: 'SysOp' });
        const { err, stats } = await importPacket(
            writePacket(POINT_PLAIN, [m]),
            'secInbound'
        );

        assert.ok(!err, err && err.message);
        assert.equal(stats.notPassedOnCount, 1);
        assert.equal(outboundPackets().length, 0);
        assert.equal(messageCount(), 0, 'not delivered to a local user');
        assert.ok(warned(/not passed on: it is for another system/));
    });

    it('refuses what the hub sends for a third system', async () => {
        const m = netmail('misrouted', { from: HUB, toName: 'SysOp' });
        const { err } = await importPacket(writePacket(HUB, [m], HUB_PASSWORD));

        assert.ok(!err, err && err.message);
        assert.equal(outboundPackets().length, 0);
        assert.equal(messageCount(), 0);
    });

    // ─── from the world, to a point ──────────────────────────────────────────

    it('passes NetMail for a point with routeNetMail straight to that point', async () => {
        //  from the hub, with only the catch-all route to the hub configured:
        //  the point is reached at its own nodes{} entry all the same
        const m = netmail('for the point', {
            from: ELSEWHERE,
            to: POINT,
            toName: 'Point Op',
        });
        const { err } = await importPacket(writePacket(HUB, [m], HUB_PASSWORD));
        assert.ok(!err, err && err.message);

        assert.equal(messageCount(), 0, 'not delivered to a local user');

        const out = await readOutbound();
        assert.equal(out.length, 1);
        const [{ header, messages, file, packed }] = out;
        assert.equal(header.destAddress.node, POINT.node);
        assert.equal(header.destAddress.point, POINT.point);
        assert.ok(
            outboundFiles().some(f => /\.pnt[\\/][^\\/]+\.[a-z]lo$/i.test(f)),
            `flow file for the point: ${outboundFiles().join(', ')} (${file})`
        );

        assertPassedOnUnchanged(packed, m, IN_TRANSIT);
        assert.equal(messages[0].toUserName, 'Point Op');
        assert.equal(String(messages[0].meta.FtnKludge.TOPT), '1');
    });

    it('takes NetMail for a point from anyone when its entry says true', async () => {
        const stranger = { zone: 21, net: 9, node: 9, point: 0 };
        const m = netmail('from a stranger', { from: stranger, to: POINT });
        const { err } = await importPacket(writePacket(stranger, [m]), 'inbound');
        assert.ok(!err, err && err.message);
        assert.equal((await readOutbound()).length, 1);
    });

    it('"secure" on a point: only an authenticated node may send it NetMail', async () => {
        const stranger = { zone: 21, net: 9, node: 9, point: 0 };
        const refused = netmail('stranger to secure point', {
            from: stranger,
            to: POINT_SECURE,
            toName: 'SysOp',
        });
        let { err, stats } = await importPacket(
            writePacket(stranger, [refused]),
            'inbound'
        );
        assert.ok(!err, err && err.message);
        assert.equal(stats.notPassedOnCount, 1);
        assert.equal(outboundPackets().length, 0);
        assert.equal(messageCount(), 0);

        const passed = netmail('hub to secure point', {
            from: ELSEWHERE,
            to: POINT_SECURE,
        });
        ({ err, stats } = await importPacket(
            writePacket(HUB, [passed], HUB_PASSWORD),
            'inbound'
        ));
        assert.ok(!err, err && err.message);
        assert.equal(stats.transitCount, 1);
        const out = await readOutbound();
        assert.equal(out.length, 1);
        assert.equal(out[0].header.destAddress.point, POINT_SECURE.point);
    });

    it('still delivers NetMail for a point without routeNetMail to the local user', async () => {
        const m = netmail('for a plain point', {
            from: ELSEWHERE,
            to: POINT_PLAIN,
            toName: 'SysOp',
        });
        const { err } = await importPacket(writePacket(HUB, [m], HUB_PASSWORD));
        assert.ok(!err, err && err.message);

        assert.equal(messageCount(), 1, 'stored, as before');
        assert.equal(outboundPackets().length, 0);
    });

    it('still delivers NetMail for this system to the local user', async () => {
        const m = netmail('for the board', { from: POINT, to: LOCAL, toName: 'SysOp' });
        const { err } = await importPacket(writePacket(POINT, [m]));
        assert.ok(!err, err && err.message);

        assert.equal(messageCount(), 1);
        assert.equal(outboundPackets().length, 0);
    });

    it('passes NetMail from one point on to another', async () => {
        const m = netmail('point to point', { from: POINT_PW, to: POINT });
        const { err } = await importPacket(writePacket(POINT_PW, [m], POINT_PASSWORD));
        assert.ok(!err, err && err.message);

        const out = await readOutbound();
        assert.equal(out.length, 1);
        assert.equal(out[0].header.destAddress.point, POINT.point);
    });

    it('reads the destination from the header and TOPT when there is no INTL', async () => {
        const m = netmail('no intl', { from: ELSEWHERE, to: POINT });
        const intl = Buffer.from(`\x01INTL ${addr3D(POINT)} ${addr3D(ELSEWHERE)}\r`);
        assert.ok(m.body.subarray(0, intl.length).equals(intl));
        m.body = m.body.subarray(intl.length);
        const { err } = await importPacket(writePacket(HUB, [m], HUB_PASSWORD));
        assert.ok(!err, err && err.message);

        const out = await readOutbound();
        assert.equal(out.length, 1);
        assert.equal(out[0].header.destAddress.point, POINT.point);
    });

    // ─── one message does not fail the packet ────────────────────────────────

    it('handles a packet with mail for the board and mail in transit', async () => {
        const local = netmail('mixed local', { from: POINT, to: LOCAL, toName: 'SysOp' });
        const transit = netmail('mixed transit', { from: POINT });
        const { err } = await importPacket(writePacket(POINT, [local, transit]));
        assert.ok(!err, err && err.message);

        assert.equal(messageCount(), 1, 'the local one is stored');
        const out = await readOutbound();
        assert.equal(out.length, 1, 'the other one is passed on');
        assert.equal(out[0].messages[0].subject, transit.subject);
        assert.ok(
            logged.some(
                l =>
                    'info' === l.level &&
                    /1 NetMail in transit passed on/.test(lastArg(l))
            ),
            'and the import summary counts it'
        );
    });

    it('goes on with the packet after a message it cannot pass on, and keeps a copy', async () => {
        const inbound = paths.join(root, 'ftn_in');
        const noRoute = { zone: 99, net: 1, node: 1, point: 0 };
        const first = netmail('goes out', { from: POINT });
        const second = netmail('no route', { from: POINT, to: noRoute });
        const third = netmail('for the sysop', {
            from: POINT,
            to: LOCAL,
            toName: 'SysOp',
        });
        writePacket(POINT, [first, second, third], '', inbound);

        await new Promise(resolve =>
            mod.importPacketFilesFromDirectory(
                inbound,
                '',
                null,
                { inboundType: 'inbound' },
                resolve
            )
        );

        const out = await readOutbound();
        assert.equal(out.length, 1, 'the first message is passed on');
        assert.equal(out[0].messages[0].subject, first.subject);
        assert.equal(messageCount(), 1, "the SysOp's message is stored");

        const [w] = warnings(/^NetMail for 99:1\/1 not passed on/);
        assert.ok(w, 'the one in between is reported');
        assert.equal(w.a[0].MSGID, second.msgId);
        assert.equal(w.a[0].sender, addr4D(POINT));

        assert.equal(fs.readdirSync(inbound).length, 0, 'the packet is done with');
        const kept = fs.readdirSync(paths.join(root, 'reject'));
        assert.equal(kept.length, 1, 'and a copy is kept for the operator');
        assert.match(kept[0], /^notpassedon-pkt--/);
    });

    it('leaves no packet in the outbound that its flow file could not take', async () => {
        const append = mod.flowFileAppendRefs;
        mod.flowFileAppendRefs = (flowFile, refs, directive, addr, cb) =>
            cb(new Error('flow file busy'));
        let result;
        try {
            result = await importPacket(
                writePacket(POINT, [netmail('not referenced', { from: POINT })]),
                'inbound'
            );
        } finally {
            mod.flowFileAppendRefs = append;
        }
        assert.ok(!result.err, result.err && result.err.message);
        assert.equal(result.stats.transitCount, 0);
        assert.ok(warned(/not passed on: flow file busy/));
        assert.deepEqual(outboundPackets(), []);
    });

    it('does not pass on a message that has already been through this system', async () => {
        const m = netmail('loop', { from: POINT });
        m.body = Buffer.concat([
            m.body,
            Buffer.from('\x01Via 21:1/121 @20261007.023000.UTC ENiGMA1/2 0.7.0\r'),
        ]);
        const { err, stats } = await importPacket(writePacket(POINT, [m]));

        assert.ok(!err, err && err.message);
        assert.equal(stats.notPassedOnCount, 1);
        assert.ok(warned(/already been through this system/));
        assert.equal(outboundPackets().length, 0);
        assert.equal(messageCount(), 0);
    });

    it('does not send a message back to the node it came from', async () => {
        //  the hub may route through us, and 21:* goes to... the hub
        mod.moduleConfig.nodes['21:1/100'].routeNetMail = true;
        const m = netmail('ping pong', { from: HUB });
        const { err, stats } = await importPacket(writePacket(HUB, [m], HUB_PASSWORD));

        assert.ok(!err, err && err.message);
        assert.equal(stats.notPassedOnCount, 1);
        assert.ok(warned(/would go back to 21:1\/100/));
        assert.equal(outboundPackets().length, 0);
    });

    it('gives each message in transit a packet of its own', async () => {
        const batch = [];
        for (let i = 0; i < 40; ++i) {
            batch.push(netmail(`batch ${i}`, { from: POINT }));
        }
        const { err, stats } = await importPacket(writePacket(POINT, batch));
        assert.ok(!err, err && err.message);
        assert.equal(stats.transitCount, 40);

        const out = await readOutbound();
        assert.equal(out.length, 40);
        assert.deepEqual(
            out.map(o => o.messages[0].subject).sort(),
            batch.map(m => m.subject).sort()
        );
    });

    // ─── the message stays its author's ──────────────────────────────────────

    it('keeps the Via lines already there and adds its own last', async () => {
        const m = netmail('with via', { from: POINT });
        m.body = Buffer.concat([
            m.body,
            Buffer.from('\x01Via 21:1/121.1 @20261007.023000.UTC PointSoft 1.0\r'),
        ]);
        const { err } = await importPacket(writePacket(POINT, [m]));
        assert.ok(!err, err && err.message);

        const [{ messages, packed }] = await readOutbound();
        assertPassedOnUnchanged(packed, m, IN_TRANSIT);
        const via = [].concat(messages[0].meta.FtnKludge.Via);
        assert.equal(via.length, 2);
        assert.ok(via[0].startsWith('21:1/121.1 '), via[0]);
        assert.ok(/^21:1\/121(@\S+)? /.test(via[1]), via[1]);
    });

    it('ends the last line before its Via when the message does not', async () => {
        const m = netmail('no final CR', { from: POINT });
        m.body = m.body.subarray(0, m.body.length - 1);
        const { err } = await importPacket(writePacket(POINT, [m]));
        assert.ok(!err, err && err.message);

        const [{ packed }] = await readOutbound();
        const sent = packedMessage(m);
        const before = Buffer.from(packed.subarray(0, sent.length - 1));
        before.writeUInt16LE(m.attr, 10);
        assert.ok(before.equals(sent.subarray(0, -1)));
        assert.equal(
            packed.subarray(sent.length - 1, sent.length + 5).toString('latin1'),
            '\r\x01Via '
        );
    });

    it('writes real seconds in the Via timestamp (FTS-4009)', () => {
        const ftnUtil = require('../core/ftn_util.js');
        const realNow = Date.now;
        Date.now = () => Date.UTC(2026, 11, 29, 17, 41, 10, 123);
        try {
            assert.match(
                ftnUtil.getVia('21:1/121'),
                /^21:1\/121(@\S+)? @20261229\.174110\.1230\.UTC ENiGMA1\/2 /
            );
        } finally {
            Date.now = realNow;
        }
    });

    it('drops the flags of the last hop and keeps the receipt requests', async () => {
        const m = netmail('crash', {
            from: POINT,
            attr: Attr.Private | Attr.Local | Attr.Crash | Attr.ReturnReceiptRequest,
        });
        const { err } = await importPacket(writePacket(POINT, [m]));
        assert.ok(!err, err && err.message);

        const [{ packed }] = await readOutbound();
        assertPassedOnUnchanged(packed, m, IN_TRANSIT | Attr.ReturnReceiptRequest);
    });

    it('clears file attach and file request flags: the file does not travel', async () => {
        const m = netmail('attach', {
            from: POINT,
            attr:
                Attr.Private |
                Attr.FileAttached |
                Attr.FileRequest |
                Attr.FileUpdateRequest,
        });
        m.subject = 'C:\\OUT\\SECRET.ZIP';
        const { err } = await importPacket(writePacket(POINT, [m]));
        assert.ok(!err, err && err.message);

        const [{ packed, messages }] = await readOutbound();
        assertPassedOnUnchanged(packed, m, IN_TRANSIT);
        assert.equal(messages[0].subject, 'C:\\OUT\\SECRET.ZIP');
        assert.ok(warned(/File attach\/request of in-transit NetMail not forwarded/));
    });

    //  The importer reads text by what it looks like, not only by what CHRS
    //  says; a message in transit must not be written back by either.
    const CHARSET_CASES = [
        {
            name: 'UTF-8 Cyrillic declared as IBMPC',
            chrs: 'IBMPC 2',
            text: Buffer.from('Привет, как дела\r', 'utf8'),
        },
        {
            name: 'UTF-8 with an emoji declared as CP437',
            chrs: 'CP437 2',
            text: Buffer.from('Caf\u00e9 \u{1F600} time\r', 'utf8'),
        },
        {
            name: 'CP437 box drawing declared as LATIN-1',
            chrs: 'LATIN-1 2',
            text: Buffer.from([
                0xc9, 0xcd, 0xcd, 0xbb, 0x0d, 0xc8, 0xcd, 0xcd, 0xbc, 0x0d,
            ]),
        },
        {
            name: 'CP866 declared as CP866',
            chrs: 'CP866 2',
            text: Buffer.from([0x8f, 0xe0, 0xa8, 0xa2, 0xa5, 0xe2, 0x0d]),
        },
        {
            name: 'bytes that are no valid text in any declared set',
            chrs: 'UTF-8 4',
            text: Buffer.from([0xff, 0xfe, 0x80, 0x81, 0xc3, 0x0d]),
        },
    ];

    for (const c of CHARSET_CASES) {
        it(`passes the text on byte for byte: ${c.name}`, async () => {
            const m = netmail('charset', {
                from: POINT,
                kludges: `\x01CHRS: ${c.chrs}\r`,
                body: c.text,
            });
            const { err } = await importPacket(writePacket(POINT, [m]));
            assert.ok(!err, err && err.message);

            const [{ packed }] = await readOutbound();
            assertPassedOnUnchanged(packed, m, IN_TRANSIT);
        });
    }

    it('leaves kludges, an unreadable date and blank lines as they arrived', async () => {
        const m = netmail('as it was', {
            from: POINT,
            //  FSC-0053 FLAGS has no colon; a kludge nobody knows; lower case
            kludges: '\x01FLAGS DIR IMM\r\x01UNKNOWN thing\r\x01tzutc: 0100\r',
            body: 'First line\r\rAfter a blank line\r\r\r\r',
            date: 'not a date at all',
        });
        const { err } = await importPacket(writePacket(POINT, [m]));
        assert.ok(!err, err && err.message);

        const [{ packed }] = await readOutbound();
        assertPassedOnUnchanged(packed, m, IN_TRANSIT);
        const text = packed.toString('latin1');
        assert.ok(text.includes('\x01FLAGS DIR IMM\r'));
        assert.ok(text.includes('After a blank line\r\r\r\r--- SomeEditor'));
        assert.equal(packed.subarray(14, 31).toString('latin1'), 'not a date at all');
    });

    // ─── both inbounds in one pass ───────────────────────────────────────────

    it('judges each packet by the inbound it came through, in one import pass', async () => {
        //  the same node, "secure" without a packetPassword, in both inbounds
        const insecure = netmail('through the unprotected inbound', {
            from: POINT_SECURE,
        });
        const secure = netmail('through the secure inbound', { from: POINT_SECURE });
        for (let i = 0; i < 5; ++i) {
            writePacket(POINT_SECURE, [insecure], '', paths.join(root, 'ftn_in'));
            writePacket(POINT_SECURE, [secure], '', paths.join(root, 'ftn_secin'));
        }

        mod.hasValidConfiguration = () => true;
        mod.maybeAutoCreateAreas = cb => cb(null);

        await new Promise((resolve, reject) =>
            mod.performImport(err => (err ? reject(err) : resolve()))
        );

        const out = await readOutbound();
        assert.equal(out.length, 5, 'only what came through the secure inbound');
        for (const o of out) {
            assert.equal(o.messages[0].subject, secure.subject);
        }
        assert.equal(warnings(/^NetMail for .* not passed on/).length, 5);
        assert.equal(messageCount(), 0);
    });

    // ─── bundles ─────────────────────────────────────────────────────────────

    it('does not toss what a failed extraction left behind with the next bundle', async () => {
        //  A bundle in the unprotected inbound gives up a packet and then
        //  fails; the next bundle, in the secure inbound, extracts cleanly.
        //  The first packet must not be tossed as if it had come through the
        //  secure inbound.
        const insecure = netmail('left behind by a failed extraction', {
            from: POINT_SECURE,
        });
        const secure = netmail('from the secure bundle', { from: POINT_SECURE });
        const staging = fs.mkdtempSync(paths.join(root, 'staging-'));
        const leftBehind = writePacket(POINT_SECURE, [insecure], '', staging);
        const good = writePacket(POINT_SECURE, [secure], '', staging);

        fs.writeFileSync(paths.join(root, 'ftn_in', '0000aaaa.mo0'), 'bad');
        fs.writeFileSync(paths.join(root, 'ftn_secin', '0000bbbb.mo0'), 'good');

        mod.hasValidConfiguration = () => true;
        mod.maybeAutoCreateAreas = cb => cb(null);
        const extractDirs = [];
        mod.archUtil = {
            detectType: (path, cb) => cb(null, 'zip'),
            extractTo: (archivePath, extractDir, archName, cb) => {
                extractDirs.push(extractDir);
                if (/0000aaaa/.test(archivePath)) {
                    fs.copyFileSync(leftBehind, paths.join(extractDir, 'left.pkt'));
                    return cb(new Error('archive is damaged'));
                }
                fs.copyFileSync(good, paths.join(extractDir, 'good.pkt'));
                return cb(null);
            },
        };

        await new Promise((resolve, reject) =>
            mod.performImport(err => (err ? reject(err) : resolve()))
        );

        const out = await readOutbound();
        assert.equal(out.length, 1, 'only the packet of the secure bundle');
        assert.equal(out[0].messages[0].subject, secure.subject);
        assert.equal(messageCount(), 0);

        assert.equal(extractDirs.length, 2);
        assert.notEqual(extractDirs[0], extractDirs[1], 'a directory per bundle');
        assert.deepEqual(fs.readdirSync(mod.importTempDir), [], 'nothing left behind');
    });

    it('keeps a bundle whose import reports an error', async () => {
        //  a directory or archive step failing, not a packet being refused:
        //  the packets not tossed yet must not be lost with the bundle
        const bundle = paths.join(root, 'ftn_secin', '0000cccc.mo0');
        fs.writeFileSync(bundle, 'bundle');

        mod.hasValidConfiguration = () => true;
        mod.maybeAutoCreateAreas = cb => cb(null);
        mod.archUtil = {
            detectType: (path, cb) => cb(null, 'zip'),
            extractTo: (archivePath, extractDir, archName, cb) => cb(null),
        };
        const importPacketFiles = mod.importPacketFilesFromDirectory;
        mod.importPacketFilesFromDirectory = (dir, password, tic, opts, cb) =>
            dir.startsWith(mod.importTempDir)
                ? cb(new Error('cannot read the directory'))
                : importPacketFiles(dir, password, tic, opts, cb);

        await new Promise((resolve, reject) =>
            mod.performImport(err => (err ? reject(err) : resolve()))
        );

        assert.ok(!fs.existsSync(bundle), 'out of the inbound');
        const rejected = filesUnder(paths.join(root, 'reject'));
        assert.equal(
            rejected.filter(f => /0000cccc\.mo0/i.test(f)).length,
            1,
            `the bundle is kept as a reject: ${rejected.join(', ')}`
        );
        assert.deepEqual(fs.readdirSync(mod.importTempDir), [], 'nothing left behind');
    });

    // ─── for this system, for a name nobody here has (#1468) ─────────────────

    describe('NetMail for a user that does not exist (#1468)', () => {
        const subjects = () =>
            testDb
                .prepare('SELECT subject FROM message ORDER BY message_id;')
                .all()
                .map(r => r.subject);

        const forUs = (label, toName, from = ELSEWHERE) =>
            netmail(label, { from, to: LOCAL, toName });

        const noAddressee = () => warnings(/not delivered: no user or netMail alias/);

        async function runImport() {
            mod.hasValidConfiguration = () => true;
            mod.maybeAutoCreateAreas = cb => cb(null);
            await new Promise((resolve, reject) =>
                mod.performImport(err => (err ? reject(err) : resolve()))
            );
        }

        const rejected = () =>
            filesUnder(paths.join(root, 'reject')).map(f => paths.basename(f));

        it('costs only that message, not the rest of the packet', async () => {
            const first = forUs('first good', 'SysOp');
            const ping = forUs('for a robot', 'PING');
            const last = forUs('last good', 'SysOp');

            const { err, stats } = await importPacket(
                writePacket(HUB, [first, ping, last], HUB_PASSWORD)
            );

            assert.ok(!err, err && err.message);
            assert.deepEqual(subjects(), [first.subject, last.subject]);
            assert.equal(stats.noAddresseeCount, 1);
            assert.equal(stats.notPassedOnCount, 0);
            assert.deepEqual(stats.areaFail, {});
            assert.equal(outboundFiles().length, 0, 'nothing is sent back');
        });

        it('warns once, naming the message', async () => {
            const ping = forUs('for a robot', 'PING');
            await importPacket(writePacket(HUB, [ping], HUB_PASSWORD));

            const said = noAddressee();
            assert.equal(said.length, 1);
            const fields = said[0].a[0];
            assert.equal(fields.sender, '21:1/100');
            assert.equal(fields.from, '21:4/106');
            assert.equal(fields.dest, '21:1/121');
            assert.equal(fields.to, 'PING');
            assert.equal(fields.MSGID, ping.msgId);
            assert.match(lastArg(said[0]), /^NetMail for "PING" not delivered/);
            assert.ok(
                !warned(/import reported \d+ error/),
                'the packet itself did not fail'
            );
        });

        it('does not let a hostile name into the log as it is', async () => {
            const long = forUs('long name', `${'A'.repeat(30)}\x1b[2J`);
            await importPacket(writePacket(HUB, [long], HUB_PASSWORD));

            const said = noAddressee();
            assert.equal(said.length, 1);
            assert.ok(!/\x1b/.test(JSON.stringify(said[0].a)), 'no control characters');
        });

        it('still delivers a name that netMail.aliases maps to a user', async () => {
            const config = configModule.get();
            config.messageNetworks.ftn.netMail = { aliases: { ping: 'SysOp' } };
            try {
                const ping = forUs('aliased', 'PING');
                const { err, stats } = await importPacket(
                    writePacket(HUB, [ping], HUB_PASSWORD)
                );
                assert.ok(!err, err && err.message);
                assert.equal(stats.noAddresseeCount, 0);
                assert.deepEqual(subjects(), [ping.subject]);
                assert.deepEqual(noAddressee(), []);
            } finally {
                delete config.messageNetworks.ftn.netMail;
            }
        });

        it('still gives the sysop a NetMail addressed to an FTN address', async () => {
            const m = forUs('to an address', '21:1/121');
            const { err, stats } = await importPacket(
                writePacket(HUB, [m], HUB_PASSWORD)
            );
            assert.ok(!err, err && err.message);
            assert.equal(stats.noAddresseeCount, 0);
            assert.deepEqual(subjects(), [m.subject]);
        });

        it('fails the packet when the lookup itself fails', async () => {
            //  a locked user database says nothing about who exists
            const first = forUs('first good', 'SysOp');
            const busy = forUs('lookup fails', 'Locked Out');

            const { err, stats } = await importPacket(
                writePacket(HUB, [first, busy], HUB_PASSWORD)
            );

            assert.ok(err, 'the packet fails');
            assert.equal(err.code, 'SQLITE_BUSY');
            assert.equal(stats.noAddresseeCount, 0);
            assert.equal(stats.areaFail.private_mail, 1);
            assert.deepEqual(noAddressee(), []);
            assert.ok(warned(/import reported 1 error/));
        });

        it('keeps a copy of the packet, under its own name, and imports the others', async () => {
            const first = forUs('first good', 'SysOp');
            const ping = forUs('for a robot', 'PING');
            const last = forUs('last good', 'SysOp');
            const other = forUs('other packet', 'SysOp');
            const secin = paths.join(root, 'ftn_secin');
            writePacket(HUB, [first, ping, last], HUB_PASSWORD, secin);
            writePacket(HUB, [other], HUB_PASSWORD, secin);

            await runImport();

            assert.deepEqual(
                subjects().sort(),
                [first.subject, last.subject, other.subject].sort()
            );
            assert.deepEqual(fs.readdirSync(secin), [], 'the inbound is empty');
            const kept = rejected();
            assert.equal(kept.length, 1, kept.join(', '));
            assert.match(kept[0], /^noaddressee-pkt--/);
            assert.ok(warned(/had 1 NetMail for an unknown user; kept a copy at/));
        });

        it('delivers it from the kept copy once the name exists', async () => {
            const first = forUs('first good', 'SysOp');
            const ping = forUs('for a robot', 'PING');
            const secin = paths.join(root, 'ftn_secin');
            writePacket(HUB, [first, ping], HUB_PASSWORD, secin);
            await runImport();
            assert.deepEqual(subjects(), [first.subject]);

            //  the operator adds the alias and tosses the copy again
            const config = configModule.get();
            config.messageNetworks.ftn.netMail = { aliases: { ping: 'SysOp' } };
            try {
                const [copy] = filesUnder(paths.join(root, 'reject'));
                fs.renameSync(copy, paths.join(secin, 'again.pkt'));
                await runImport();

                assert.deepEqual(subjects(), [first.subject, ping.subject]);
                assert.deepEqual(rejected(), [], 'no second copy: nothing was left out');
            } finally {
                delete config.messageNetworks.ftn.netMail;
            }
        });

        it('keeps one copy for each reason when a packet has both', async () => {
            const ping = forUs('for a robot', 'PING');
            const elsewhere = netmail('for another system', { from: ELSEWHERE });
            const secin = paths.join(root, 'ftn_secin');
            writePacket(HUB, [ping, elsewhere], HUB_PASSWORD, secin);

            await runImport();

            assert.deepEqual(
                rejected()
                    .map(f => f.split('--')[0])
                    .sort(),
                ['noaddressee-pkt', 'notpassedon-pkt']
            );
            assert.deepEqual(subjects(), []);
        });
    });
});
