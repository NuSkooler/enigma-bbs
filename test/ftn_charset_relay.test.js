'use strict';

//
//  EchoMail relay of imported messages keeps their text as it arrived (#1298).
//
//  A message is imported through the real packet path, stored, relayed to
//  two uplinks -- one that gets CP437 by default, one that gets UTF-8 -- and
//  the packets each was given are read back. Every fixture is synthetic.
//

const { strict: assert } = require('assert');
const fsp = require('fs/promises');
const path = require('path');
const iconv = require('iconv-lite');

const { createHarness } = require('./ftn_export_harness.js');

const SOH = '\x01';
const CR = '\r';

const U1 = 218 * 0x10000 + 701; //  node encoding cp437
const U2 = 218 * 0x10000 + 702; //  node encoding utf8

describe('ftn_bso — relay of imported mail in its own encoding (#1298)', function () {
    this.timeout(20000);

    const h = createHarness();
    before(() => h.setup('ftncharset'));
    after(() => h.teardown());

    const latin1 = s => Buffer.from(s, 'latin1');
    const cp437 = s => iconv.encode(s, 'cp437');
    const utf8 = s => Buffer.from(s, 'utf8');

    function packet(subject, kludges, text) {
        const { PacketHeader, Packet } = require('../core/ftn_mail_packet.js');
        const head = Buffer.alloc(14);
        head.writeUInt16LE(2, 0);
        head.writeUInt16LE(704, 2);
        head.writeUInt16LE(700, 4);
        head.writeUInt16LE(218, 6);
        head.writeUInt16LE(218, 8);
        const date = Buffer.alloc(20);
        date.write('08 Dec 26  12:00:00', 'ascii');
        const body = Buffer.concat([
            latin1(`AREA:RELAY_A${CR}` + kludges.map(k => `${SOH}${k}${CR}`).join('')),
            text,
            latin1(
                `${CR}--- Test 1.0${CR} * Origin: Peer (1:218/704)${CR}SEEN-BY: 218/704${CR}`
            ),
        ]);
        return Buffer.concat([
            new Packet().getPacketHeaderBuffer(
                new PacketHeader('1:218/704', '1:218/700', '2+')
            ),
            head,
            date,
            latin1(`All\x00Peer\x00${subject}\x00`),
            body,
            Buffer.from([0x00, 0x00, 0x00]),
        ]);
    }

    function readPacket(buffer) {
        const { Packet } = require('../core/ftn_mail_packet.js');
        return new Promise((resolve, reject) => {
            const out = { header: null, messages: [] };
            new Packet().read(
                buffer,
                (what, data, next) => {
                    if ('header' === what) {
                        out.header = data;
                    } else if ('message' === what) {
                        out.messages.push(data);
                    }
                    next(null);
                },
                err => (err ? reject(err) : resolve(out))
            );
        });
    }

    //  Import as the tosser does, then store as an imported relay_a message
    async function importAndStore(subject, kludges, text) {
        const { messages } = await readPacket(packet(subject, kludges, text));
        const parsed = messages[0];
        const message = new h.Message({
            areaTag: 'relay_a',
            toUserName: parsed.toUserName,
            fromUserName: parsed.fromUserName,
            subject: parsed.subject,
            message: parsed.message,
            modTimestamp: parsed.modTimestamp,
            meta: parsed.meta,
        });
        message.meta.System.state_flags0 = h.Message.StateFlags0.Imported.toString();
        message.meta.FtnProperty.ftn_orig_network = 218;
        message.meta.FtnProperty.ftn_orig_node = 704;
        message.meta.FtnProperty.ftn_seen_by = ['218/704'];
        await new Promise((resolve, reject) =>
            message.persist(err => (err ? reject(err) : resolve()))
        );
        return parsed;
    }

    //  { <dest net/node>: { <subject>: { message, raw } } }
    async function delivered() {
        const out = {};
        async function walk(dir) {
            for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
                const p = path.join(dir, e.name);
                if (e.isDirectory()) {
                    await walk(p);
                } else if (/\.pkt$/i.test(e.name)) {
                    const raw = await fsp.readFile(p);
                    const { header, messages } = await readPacket(raw);
                    const dest = header.destNet * 0x10000 + header.destNode;
                    for (const m of messages) {
                        (out[dest] = out[dest] || {})[m.subject] = { message: m, raw };
                    }
                }
            }
        }
        await walk(path.join(h.root, 'outbound'));
        return out;
    }

    const TEXT = 'it’s 25°C – “quoted”';
    const ART = '■ Synchronet ■\r┌──────┐\r└──────┘';
    //  CP1252 punctuation in a body declared ISO-8859-1
    const WINDOWS_TEXT = 'Wait\x85 the caf\xe9 is \x93open\x94, it\x92s fine';
    const STORED_TEXT = 'Hola se\u00f1or \u2591\u2592';
    let got;
    let imported = {};

    before(async () => {
        const mod = h.makeModule();
        //  relay starts from where an area is when first seen
        await h.addImported({ areaTag: 'relay_a', msgId: '1:218/701 00000001' });
        await h.runRelay(mod);

        imported.declaredCp437 = await importAndStore(
            'utf8 declared cp437',
            ['MSGID: 1:218/704 00000011', 'CHRS: CP437 2'],
            utf8(TEXT)
        );
        imported.declaredUtf8 = await importAndStore(
            'utf8 declared utf8',
            ['MSGID: 1:218/704 00000012', 'CHRS: UTF-8 4'],
            utf8(TEXT)
        );
        imported.artDeclaredUtf8 = await importAndStore(
            'cp437 declared utf8',
            ['MSGID: 1:218/704 00000013', 'CHRS: UTF-8 4'],
            cp437(ART)
        );
        imported.latin1 = await importAndStore(
            'latin-1',
            ['MSGID: 1:218/704 00000014', 'CHRS: LATIN-1 2'],
            latin1('caf\xe9 na\xefve')
        );
        imported.windowsDeclaredLatin1 = await importAndStore(
            'cp1252 declared latin-1',
            ['MSGID: 1:218/704 00000015', 'CHRS: LATIN-1 2'],
            latin1(WINDOWS_TEXT)
        );

        //  stored before #1298: decoded as CP437 under a 7-bit declaration,
        //  with nothing recorded
        const stored = new h.Message({
            areaTag: 'relay_a',
            toUserName: 'All',
            fromUserName: 'Peer',
            subject: 'stored spanish',
            message: STORED_TEXT,
            modTimestamp: imported.latin1.modTimestamp,
            meta: {
                FtnKludge: { MSGID: '1:218/704 00000016', CHRS: 'SPANISH 1' },
                FtnProperty: {
                    ftn_orig_network: 218,
                    ftn_orig_node: 704,
                    ftn_seen_by: ['218/704'],
                },
                System: {
                    state_flags0: h.Message.StateFlags0.Imported.toString(),
                },
            },
        });
        await new Promise((resolve, reject) =>
            stored.persist(err => (err ? reject(err) : resolve()))
        );

        const { err } = await h.runRelay(mod);
        assert.ifError(err);
        got = await delivered();
    });

    it('relays to both uplinks', () => {
        assert.ok(got[U1], 'the CP437 uplink got packets');
        assert.ok(got[U2], 'the UTF-8 uplink got packets');
    });

    it('writes UTF-8 that arrived under a CP437 declaration as UTF-8, with a CHRS that says so', () => {
        assert.equal(imported.declaredCp437.message, TEXT);
        for (const dest of [U1, U2]) {
            const m = got[dest]['utf8 declared cp437'];
            assert.equal(m.message.meta.FtnKludge.CHRS, 'UTF-8 4', `to ${dest}`);
            assert.equal(m.message.message, TEXT, `to ${dest}`);
            assert.ok(m.raw.includes(utf8(TEXT)), `to ${dest}: the original bytes`);
        }
    });

    it('relays a correctly declared UTF-8 message once encoded, not twice', () => {
        //  a UTF-8 body read as CP437 and written out as UTF-8 again
        const twice = utf8(iconv.decode(utf8(TEXT), 'cp437'));
        for (const dest of [U1, U2]) {
            const m = got[dest]['utf8 declared utf8'];
            assert.equal(m.message.meta.FtnKludge.CHRS, 'UTF-8 4', `to ${dest}`);
            assert.equal(m.message.message, TEXT, `to ${dest}`);
            assert.ok(m.raw.includes(utf8(TEXT)), `to ${dest}: the original bytes`);
            assert.ok(!m.raw.includes(twice), `to ${dest}: not encoded twice`);
        }
    });

    it('writes CP437 art that arrived declared UTF-8 as CP437, with a CHRS that says so', () => {
        for (const dest of [U1, U2]) {
            const m = got[dest]['cp437 declared utf8'];
            assert.equal(m.message.meta.FtnKludge.CHRS, 'CP437 2', `to ${dest}`);
            assert.equal(m.message.message, ART.replace(/\r/g, '\n'), `to ${dest}`);
            for (const line of ART.split('\r')) {
                assert.ok(m.raw.includes(cp437(line)), `to ${dest}: the original bytes`);
            }
        }
    });

    it('writes a correctly declared LATIN-1 message as LATIN-1, with its FTS-5003 name', () => {
        for (const dest of [U1, U2]) {
            const m = got[dest]['latin-1'];
            assert.equal(m.message.meta.FtnKludge.CHRS, 'LATIN-1 2', `to ${dest}`);
            assert.equal(m.message.message, 'café naïve', `to ${dest}`);
            assert.ok(
                m.raw.includes(latin1('caf\xe9 na\xefve')),
                `to ${dest}: the original bytes`
            );
        }
    });

    it('writes CP1252 that arrived declared LATIN-1 as CP1252, with a CHRS that says so', () => {
        assert.equal(
            imported.windowsDeclaredLatin1.message,
            'Wait… the café is “open”, it’s fine'
        );
        for (const dest of [U1, U2]) {
            const m = got[dest]['cp1252 declared latin-1'];
            assert.equal(m.message.meta.FtnKludge.CHRS, 'CP1252 2', `to ${dest}`);
            assert.equal(
                m.message.message,
                'Wait… the café is “open”, it’s fine',
                `to ${dest}`
            );
            assert.ok(
                m.raw.includes(latin1(WINDOWS_TEXT)),
                `to ${dest}: the original bytes`
            );
        }
    });

    it('writes a stored message under a 7-bit CHRS with other characters as CP437, not "?"', () => {
        for (const dest of [U1, U2]) {
            const m = got[dest]['stored spanish'];
            assert.equal(m.message.meta.FtnKludge.CHRS, 'CP437 2', `to ${dest}`);
            assert.equal(m.message.message, STORED_TEXT, `to ${dest}`);
            assert.ok(m.raw.includes(cp437(STORED_TEXT)), `to ${dest}: CP437 bytes`);
        }
    });

    it('stores the encoding a message arrived in when it is not the declared one', () => {
        const rows = h.db
            .prepare(
                `SELECT m.subject, mm.meta_value FROM message m JOIN message_meta mm
                ON mm.message_id = m.message_id
                WHERE mm.meta_category = 'System' AND mm.meta_name = 'explicit_encoding'
                ORDER BY m.subject`
            )
            .all();
        assert.deepEqual(rows, [
            { subject: 'cp1252 declared latin-1', meta_value: 'cp1252' },
            { subject: 'cp437 declared utf8', meta_value: 'cp437' },
            { subject: 'utf8 declared cp437', meta_value: 'utf8' },
        ]);
    });
});
