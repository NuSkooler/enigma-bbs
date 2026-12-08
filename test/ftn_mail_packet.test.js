'use strict';

const { strict: assert } = require('assert');
const moment = require('moment');
const iconv = require('iconv-lite');
const fs = require('fs');
const os = require('os');
const paths = require('path');

//  Mock the logger before loading any module that uses it
const loggerModule = require('../core/logger.js');
if (!loggerModule.log) {
    loggerModule.log = { warn() {}, info() {}, debug() {}, trace() {}, error() {} };
}

const { PacketHeader, Packet } = require('../core/ftn_mail_packet.js');

// -------------------------------------------------------------------------
// PacketHeader — month field (Bug 1)
// -------------------------------------------------------------------------

describe('PacketHeader.created — month is 0-based on wire (FTS-0001.016)', () => {
    it('stores month 0-based when setting created (January = 0)', () => {
        const ph = new PacketHeader();
        ph.created = moment({ year: 2024, month: 0, date: 1 }); // January
        assert.equal(
            ph.month,
            0,
            `expected month=0 on wire for January, got ${ph.month}`
        );
    });

    it('stores month 0-based when setting created (December = 11)', () => {
        const ph = new PacketHeader();
        ph.created = moment({ year: 2024, month: 11, date: 15 }); // December
        assert.equal(
            ph.month,
            11,
            `expected month=11 on wire for December, got ${ph.month}`
        );
    });

    it('round-trips: setting then reading created preserves month', () => {
        for (let m = 0; m < 12; m++) {
            const ph = new PacketHeader();
            const original = moment({
                year: 2024,
                month: m,
                date: 1,
                hour: 12,
                minute: 0,
                second: 0,
            });
            ph.created = original;
            const readBack = ph.created;
            assert.equal(
                readBack.month(),
                m,
                `month ${m} round-trip failed: got ${readBack.month()}`
            );
        }
    });

    it('packet reader preserves month: wire value 3 → April (month 3)', () => {
        const ph = new PacketHeader();
        //  Simulate what the binary parser populates (raw wire values)
        ph.year = 2024;
        ph.month = 3; //  April on wire (0-based)
        ph.day = 15;
        ph.hour = 10;
        ph.minute = 30;
        ph.second = 0;
        const created = ph.created;
        assert.equal(created.month(), 3, `expected April (3), got ${created.month()}`);
    });
});

// -------------------------------------------------------------------------
// PacketHeader.origAddress — FSC-0048 point encoding (Issue 4)
// -------------------------------------------------------------------------

describe('PacketHeader.origAddress — FSC-0048 point encoding', () => {
    it('non-point address: origNet = net, auxNet = 0', () => {
        const ph = new PacketHeader();
        ph.origAddress = { node: 1, net: 104, zone: 1, point: 0 };
        assert.equal(ph.origNet, 104);
        assert.equal(ph.auxNet, 0);
    });

    it('point address: origNet = 0xFFFF, auxNet = real net', () => {
        const ph = new PacketHeader();
        ph.origAddress = { node: 1, net: 104, zone: 1, point: 5 };
        assert.equal(ph.origNet, 0xffff, `expected 0xFFFF for point, got ${ph.origNet}`);
        assert.equal(ph.auxNet, 104, `expected auxNet=104, got ${ph.auxNet}`);
    });

    it('origAddress getter restores real net from auxNet when point is set', () => {
        const ph = new PacketHeader();
        ph.origAddress = { node: 1, net: 104, zone: 1, point: 5 };
        const readBack = ph.origAddress;
        assert.equal(readBack.net, 104);
        assert.equal(readBack.node, 1);
    });
});

// -------------------------------------------------------------------------
// Packet.getPacketHeaderBuffer — prodRevLo/Hi byte order (Bug 2)
// -------------------------------------------------------------------------

describe('getPacketHeaderBuffer — prodRevLo at offset 25, prodRevHi at offset 43', () => {
    it('writes prodRevLo at offset 25 and prodRevHi at offset 43', () => {
        const ph = new PacketHeader();
        ph.prodRevLo = 0xab;
        ph.prodRevHi = 0xcd;
        const buf = new Packet().getPacketHeaderBuffer(ph);
        assert.equal(
            buf[25],
            0xab,
            `offset 25 should be prodRevLo (0xAB), got 0x${buf[25].toString(16)}`
        );
        assert.equal(
            buf[43],
            0xcd,
            `offset 43 should be prodRevHi (0xCD), got 0x${buf[43].toString(16)}`
        );
    });

    it('writePacketHeader produces the same buffer as getPacketHeaderBuffer', () => {
        const ph = new PacketHeader();
        ph.prodRevLo = 0x12;
        ph.prodRevHi = 0x34;
        const pkt = new Packet();
        const directBuf = pkt.getPacketHeaderBuffer(ph);
        const chunks = [];
        const fakeWs = { write: chunk => chunks.push(chunk) };
        pkt.writePacketHeader(ph, fakeWs);
        assert.equal(chunks.length, 1);
        assert.ok(
            directBuf.equals(chunks[0]),
            'writePacketHeader should produce same buffer as getPacketHeaderBuffer'
        );
    });
});

// -------------------------------------------------------------------------
// processMessageBody — kludge line parsing
// -------------------------------------------------------------------------

function makeMessageBody(lines) {
    //  FTN message body: lines joined by CR (0x0D), null-terminated, encoded CP437
    const text = lines.join('\r') + '\r\0';
    return iconv.encode(text, 'CP437');
}

function processBody(buf) {
    return new Promise((resolve, _reject) => {
        new Packet().processMessageBody(buf, data => {
            resolve(data);
        });
    });
}

// -------------------------------------------------------------------------
// Packet header origin -> message meta
// -------------------------------------------------------------------------

describe('parsePacketMessages — packet header origin recorded on the message', () => {
    //
    //  A packed message: fixed header fields, a 20 byte date, then four
    //  null terminated strings. See MessageHeaderParser.
    //
    function packedMessage() {
        const head = Buffer.alloc(14);
        head.writeUInt16LE(2, 0); //  messageType
        head.writeUInt16LE(700, 2); //  ftn_msg_orig_node
        head.writeUInt16LE(100, 4); //  ftn_msg_dest_node
        head.writeUInt16LE(218, 6); //  ftn_msg_orig_net
        head.writeUInt16LE(218, 8); //  ftn_msg_dest_net
        head.writeUInt16LE(0, 10); //  ftn_attr_flags
        head.writeUInt16LE(0, 12); //  ftn_cost

        const date = Buffer.alloc(20);
        date.write('01 Jan 26  00:00:00\x00', 'ascii');

        const strings = Buffer.from('All\x00Someone\x00Subject\x00Body\r\x00', 'ascii');

        //  The trailing 0x0000 is the packet's end-of-messages marker, and it
        //  is not optional here: parsePacketMessages only hands a message to
        //  the iterator when there is more buffer after it, so without the
        //  terminator the message is parsed and silently never emitted.
        const terminator = Buffer.from([0x00, 0x00]);
        return Buffer.concat([head, date, strings, terminator]);
    }

    function headerFor(version, origPoint) {
        const ph = new PacketHeader();
        ph.version = version;
        ph.origNode = 700;
        ph.destNode = 100;
        ph.origNet = 218;
        ph.destNet = 218;
        ph.origPoint = origPoint;
        return ph;
    }

    function firstMessage(header) {
        return new Promise((resolve, reject) => {
            let seen = null;
            new Packet().parsePacketMessages(
                header,
                packedMessage(),
                (what, msg, next) => {
                    if ('message' === what) {
                        seen = msg;
                    }
                    next(null);
                },
                err => (err ? reject(err) : resolve(seen))
            );
        });
    }

    it('records ftn_orig_point from a type 2+ packet', async () => {
        //  Without this a point's mail reads as coming from its boss -- the two
        //  share net and node, and the point number is the only thing telling
        //  them apart. EchoMail relay needs it to avoid handing a point back
        //  the message it just sent.
        const msg = await firstMessage(headerFor('2+', 1));
        assert.equal(msg.meta.FtnProperty.ftn_orig_point, 1);
    });

    it('records ftn_orig_point from a type 2.2 packet', async () => {
        const msg = await firstMessage(headerFor('2.2', 3));
        assert.equal(msg.meta.FtnProperty.ftn_orig_point, 3);
    });

    it('ignores the point field on a plain type-2 packet', async () => {
        //  origPoint is a fill field there, so a stray value would make the
        //  message look like it came from a point that does not exist -- and
        //  the origin would then stop being recognised at all.
        const msg = await firstMessage(headerFor('2', 7));
        assert.equal(msg.meta.FtnProperty.ftn_orig_point, undefined);
    });

    it('omits the point entirely when the packet carries none', async () => {
        const msg = await firstMessage(headerFor('2+', 0));
        assert.equal(msg.meta.FtnProperty.ftn_orig_point, undefined);
    });

    it('always records the header origin node and net', async () => {
        const msg = await firstMessage(headerFor('2+', 1));
        assert.equal(msg.meta.FtnProperty.ftn_orig_node, 700);
        assert.equal(msg.meta.FtnProperty.ftn_orig_network, 218);
    });
});

describe('parsePacketMessages — header fields holding message text', () => {
    //
    //  Modelled on a real fsxNet packet whose header fields held fragments of
    //  message text. Byte for byte it parses, so only the content gives it away.
    //
    function packedMessage(toUserName, fromUserName, subject) {
        const head = Buffer.alloc(14);
        head.writeUInt16LE(2, 0); //  messageType
        head.writeUInt16LE(100, 2);
        head.writeUInt16LE(121, 4);
        head.writeUInt16LE(1, 6);
        head.writeUInt16LE(1, 8);

        const date = Buffer.alloc(20);
        date.write('00  00  00:00:00\x00', 'ascii');

        const strings = Buffer.from(
            `${toUserName}\x00${fromUserName}\x00${subject}\x00AREA:FSX_GEN\rBody\r\x00`,
            'ascii'
        );
        return Buffer.concat([head, date, strings, Buffer.from([0x00, 0x00])]);
    }

    function parse(buf) {
        return new Promise(resolve => {
            const seen = [];
            new Packet().parsePacketMessages(
                new PacketHeader(),
                buf,
                (what, msg, next) => {
                    seen.push(msg);
                    next(null);
                },
                err => resolve({ err, seen })
            );
        });
    }

    it('rejects a line break in toUserName', async () => {
        const { err, seen } = await parse(
            packedMessage('77\r\nTo: Richard H', 'Someone', 'Subject')
        );
        assert.match(err.message, /toUserName field contains a line break/);
        assert.equal(seen.length, 0);
    });

    it('rejects a line break in fromUserName', async () => {
        const { err } = await parse(
            packedMessage('All', '\r\n#194179 reply to #193982\r\nFm:', 'Subject')
        );
        assert.match(err.message, /fromUserName field contains a line break/);
    });

    it('rejects a line break in subject', async () => {
        const { err } = await parse(packedMessage('All', 'Someone', 'one\rtwo'));
        assert.match(err.message, /subject field contains a line break/);
    });

    it('accepts ordinary header fields', async () => {
        const { err, seen } = await parse(packedMessage('All', 'Someone', 'Subject'));
        assert.equal(err, null);
        assert.equal(seen.length, 1);
    });
});

describe('parsePacketMessages — message framing', () => {
    function packedMessage(date, toUserName) {
        const head = Buffer.alloc(14);
        head.writeUInt16LE(2, 0); //  messageType

        //  the date field is always 20 bytes, whatever the date string's length
        const dateField = Buffer.alloc(20);
        dateField.write(date, 'ascii');

        const strings = Buffer.from(
            `${toUserName}\x00Someone\x00Subject\x00AREA:TEST\rBody\r\x00`,
            'ascii'
        );
        return Buffer.concat([head, dateField, strings]);
    }

    function parse(buf) {
        return new Promise(resolve => {
            const seen = [];
            new Packet().parsePacketMessages(
                new PacketHeader(),
                buf,
                (what, msg, next) => {
                    seen.push(msg.toUserName);
                    next(null);
                },
                err => resolve({ err, seen })
            );
        });
    }

    const END = Buffer.from([0x00, 0x00]);

    it('finds the next message after a short date', async () => {
        //  the offset to the next message was once taken from the decoded date
        //  string, so anything under 19 characters landed short of it
        const { err, seen } = await parse(
            Buffer.concat([
                packedMessage('00  00  00:00:00', 'First'),
                packedMessage('07 Oct 26  02:30:00', 'Second'),
                END,
            ])
        );
        assert.equal(err, null);
        assert.deepEqual(seen, ['First', 'Second']);
    });

    it('finds the next message after a date filling all 20 bytes', async () => {
        const { err, seen } = await parse(
            Buffer.concat([
                packedMessage('Wed  7 Oct 26 02:30x', 'First'),
                packedMessage('07 Oct 26  02:30:00', 'Second'),
                END,
            ])
        );
        assert.equal(err, null);
        assert.deepEqual(seen, ['First', 'Second']);
    });

    it('ignores padding after the end marker', async () => {
        for (const pad of [
            Buffer.alloc(16, 0x00),
            Buffer.alloc(16, 0x1a),
            Buffer.from('junk'),
        ]) {
            const { err, seen } = await parse(
                Buffer.concat([packedMessage('07 Oct 26  02:30:00', 'First'), END, pad])
            );
            assert.equal(err, null, `padding ${pad.toString('hex')}`);
            assert.deepEqual(seen, ['First']);
        }
    });

    it('treats padding in place of the end marker as the end', async () => {
        const { err, seen } = await parse(
            Buffer.concat([
                packedMessage('07 Oct 26  02:30:00', 'First'),
                Buffer.from([0x1a]),
            ])
        );
        assert.equal(err, null);
        assert.deepEqual(seen, ['First']);
    });
});

describe('processMessageBody — kludge line parsing', () => {
    it('parses a standard Via kludge (mixed case)', async () => {
        const buf = makeMessageBody(['\x01Via 2:123/456.0 19960101.120000 ENiGMA 0.0']);
        const data = await processBody(buf);
        assert.ok(data.kludgeLines['Via'], 'Via kludge should be stored under "Via" key');
    });

    it('parses Via kludge regardless of input case (VIA, via)', async () => {
        for (const prefix of ['Via', 'VIA', 'via']) {
            const buf = makeMessageBody([`\x01${prefix} 2:123/456.0 testval`]);
            const data = await processBody(buf);
            assert.ok(
                data.kludgeLines['Via'],
                `"${prefix}" should be normalized to "Via" key, got keys: ${Object.keys(
                    data.kludgeLines
                ).join(', ')}`
            );
        }
    });

    it('parses AREA: line without ^A prefix', async () => {
        const buf = makeMessageBody(['AREA:MYECHO', 'Hello World']);
        const data = await processBody(buf);
        assert.equal(data.area, 'MYECHO');
    });

    it('parses AREA: line WITH ^A prefix (some implementations use this)', async () => {
        const buf = makeMessageBody(['\x01AREA:MYECHO', 'Hello World']);
        const data = await processBody(buf);
        assert.equal(
            data.area,
            'MYECHO',
            `^AAREA: should populate area, got: "${data.area}"`
        );
    });

    it('^AAREA: does not leak into kludgeLines', async () => {
        const buf = makeMessageBody(['\x01AREA:MYECHO', 'Hello World']);
        const data = await processBody(buf);
        assert.ok(!data.kludgeLines['AREA'], 'AREA should not appear in kludgeLines');
    });

    it('parses INTL kludge (no colon separator)', async () => {
        const buf = makeMessageBody(['\x01INTL 1:200/7 1:104/1']);
        const data = await processBody(buf);
        assert.ok(data.kludgeLines['INTL'], 'INTL kludge should be parsed');
    });

    it('parses regular colon-separated kludge', async () => {
        const buf = makeMessageBody(['\x01MSGID: 1:104/1 abcdef12']);
        const data = await processBody(buf);
        assert.equal(data.kludgeLines['MSGID'], '1:104/1 abcdef12');
    });

    it('parses SEEN-BY lines', async () => {
        const buf = makeMessageBody([
            'AREA:TEST',
            'Hello',
            'SEEN-BY: 104/1 501',
            'SEEN-BY: 200/7',
        ]);
        const data = await processBody(buf);
        assert.equal(data.seenBy.length, 2);
        assert.equal(data.seenBy[0], '104/1 501');
        assert.equal(data.seenBy[1], '200/7');
    });

    it('preserves regular message lines', async () => {
        const buf = makeMessageBody(['Hello World', 'Line two']);
        const data = await processBody(buf);
        assert.ok(data.message.includes('Hello World'));
        assert.ok(data.message.includes('Line two'));
    });
});

// -------------------------------------------------------------------------
// processMessageBody — only the tear line at the end of the text is the
// tear line, and AREA: only counts first (#1270)
// -------------------------------------------------------------------------

describe('processMessageBody — tear line and AREA: placement (#1270)', () => {
    const ORIGIN = ' * Origin: Some BBS (1:2/3)';
    //  the NUL that ends a packed message; with no origin or SEEN-BY to end
    //  the text, it lands in the body, as it always has
    const NUL = String.fromCharCode(0);

    it('keeps a "--- " divider in the text, in its place', async () => {
        const data = await processBody(
            makeMessageBody([
                'AREA:TEST',
                'Before',
                '--- snip ---',
                'After',
                '--- Mystic BBS v1.12',
                ORIGIN,
                'SEEN-BY: 2/3',
            ])
        );
        assert.equal(data.message, 'Before\n--- snip ---\nAfter');
        assert.equal(data.tearLine, '--- Mystic BBS v1.12');
        assert.equal(data.originLine, ORIGIN);
    });

    it('keeps every earlier "--- " line, not only the last', async () => {
        const data = await processBody(
            makeMessageBody([
                'Part one',
                '--- Part two',
                'More',
                '--- Part three',
                'Last',
                '--- ENiGMA',
                ORIGIN,
            ])
        );
        assert.equal(data.message, 'Part one\n--- Part two\nMore\n--- Part three\nLast');
        assert.equal(data.tearLine, '--- ENiGMA');
    });

    it('a "--- " line followed by more text is text, with no tear line at the end', async () => {
        const data = await processBody(
            makeMessageBody(['Hello', '--- Part two', 'More text', ORIGIN])
        );
        assert.equal(data.message, 'Hello\n--- Part two\nMore text');
        assert.equal(data.tearLine, undefined);
        assert.equal(data.originLine, ORIGIN);
    });

    it('a divider stays with CR LF line ends too', async () => {
        const buf = iconv.encode(
            ['Before', '--- snip ---', 'After', '--- ENiGMA', ORIGIN].join('\r') +
                '\r\n\0',
            'CP437'
        );
        const data = await processBody(buf);
        assert.equal(data.message, 'Before\n--- snip ---\nAfter');
        assert.equal(data.tearLine, '--- ENiGMA');
    });

    it('takes AREA: only from the first line; a later one is text', async () => {
        const data = await processBody(
            makeMessageBody(['AREA:REAL', 'Quoting a packet:', 'AREA:OTHER', 'Done'])
        );
        assert.equal(data.area, 'REAL');
        assert.equal(data.message, `Quoting a packet:\nAREA:OTHER\nDone\n${NUL}`);
    });

    it('falls back to the first AREA: line in the text when none comes first', async () => {
        //  not to spec, but such a packet imported before and still does
        const data = await processBody(
            makeMessageBody(['Hello', 'AREA:TEST', 'World', 'AREA:OTHER', ORIGIN])
        );
        assert.equal(data.area, 'TEST');
        assert.equal(data.message, 'Hello\nWorld\nAREA:OTHER');
    });

    it('a message with a leading AREA: keeps a later AREA: line as text', async () => {
        const data = await processBody(
            makeMessageBody(['AREA:TEST', 'Hello', 'AREA:OTHER', ORIGIN])
        );
        assert.equal(data.area, 'TEST');
        assert.equal(data.message, 'Hello\nAREA:OTHER');
    });

    it('still takes AREA: after leading kludge lines', async () => {
        const data = await processBody(
            makeMessageBody(['\x01MSGID: 1:2/3 12345678', 'AREA:TEST', 'Hello'])
        );
        assert.equal(data.area, 'TEST');
        assert.equal(data.message, `Hello\n${NUL}`);
    });

    it('takes the tear line at the end, with or without text after "---"', async () => {
        for (const tear of ['--- ', '--- Mystic BBS v1.12']) {
            const data = await processBody(makeMessageBody(['Hello', tear, ORIGIN]));
            assert.equal(data.message, 'Hello', JSON.stringify(tear));
            assert.equal(data.tearLine, tear);
        }
    });

    it('leaves a bare "---" in the text, as before', async () => {
        const data = await processBody(makeMessageBody(['Hello', '---', ORIGIN]));
        assert.equal(data.message, 'Hello\n---');
        assert.equal(data.tearLine, undefined);
    });

    it('leaves a bare "---" and the tagline after it in the text, in order', async () => {
        const data = await processBody(
            makeMessageBody(['Hello', '---', ' Synchronet tagline', ORIGIN])
        );
        assert.equal(data.message, 'Hello\n---\n Synchronet tagline');
        assert.equal(data.tearLine, undefined);
        assert.equal(data.originLine, ORIGIN);
    });

    it('no tear line and no origin: the text is untouched', async () => {
        const data = await processBody(makeMessageBody(['Hello', 'World']));
        assert.equal(data.message, `Hello\nWorld\n${NUL}`);
        assert.equal(data.tearLine, undefined);
        assert.equal(data.originLine, undefined);
    });

    it('a tear line with no origin after it (NetMail)', async () => {
        const data = await processBody(
            makeMessageBody(['Hello', '--- ENiGMA', '\x01Via 1:2/3 20260101.000000'])
        );
        assert.equal(data.message, `Hello\n${NUL}`);
        assert.equal(data.tearLine, '--- ENiGMA');

        const bare = await processBody(makeMessageBody(['Hello', '--- ENiGMA']));
        assert.equal(bare.message, `Hello\n${NUL}`);
        assert.equal(bare.tearLine, '--- ENiGMA');
    });

    it('an origin with no tear line', async () => {
        const data = await processBody(
            makeMessageBody(['Hello', '--- not the end', 'World', ORIGIN])
        );
        assert.equal(data.message, 'Hello\n--- not the end\nWorld');
        assert.equal(data.tearLine, undefined);
        assert.equal(data.originLine, ORIGIN);
    });

    it('a tear line with text after it, then a line before the origin, is text', async () => {
        //  only a bare "---" takes a tagline after it
        const data = await processBody(
            makeMessageBody(['Hello', '--- Tear', 'A tagline', ORIGIN])
        );
        assert.equal(data.message, 'Hello\n--- Tear\nA tagline');
        assert.equal(data.tearLine, undefined);
    });

    it('of two tear lines in a row at the end, the last is the tear line', async () => {
        const data = await processBody(
            makeMessageBody(['Hello', '--- A', '--- B', ORIGIN])
        );
        assert.equal(data.message, 'Hello\n--- A');
        assert.equal(data.tearLine, '--- B');
    });

    it('a message carrying a second trailer reads as it did before', async () => {
        //  what a relaying system that adds its own tear and origin sends
        const data = await processBody(
            makeMessageBody([
                'Hello',
                '--- Original',
                ' * Origin: First BBS (1:2/3)',
                '--- Relay',
                ' * Origin: Relay BBS (1:2/4)',
                'SEEN-BY: 2/3 4',
                '\x01PATH: 2/3 4',
            ])
        );
        assert.equal(data.message, 'Hello');
        assert.equal(data.tearLine, '--- Relay');
        assert.equal(data.originLine, ' * Origin: Relay BBS (1:2/4)');
    });
});

// -------------------------------------------------------------------------
// FTN export, then import: the same text back, and one tear line (#1270)
// -------------------------------------------------------------------------

describe('FTN export and re-import of a body with a "--- " line (#1270)', () => {
    const Message = require('../core/message.js');
    const ORIGIN = ' * Origin: Some BBS (1:2/3)';

    function exportThenImport(body, keepTearAndOrigin, tearLine = '--- ENiGMA') {
        const message = {
            toUserName: 'All',
            fromUserName: 'Someone',
            subject: 'Dividers',
            message: body,
            modTimestamp: moment(),
            meta: {
                FtnProperty: {
                    ftn_orig_node: 3,
                    ftn_dest_node: 4,
                    ftn_orig_network: 2,
                    ftn_dest_network: 2,
                    ftn_attr_flags: 0,
                    ftn_cost: 0,
                    ftn_area: 'TEST',
                    ftn_tear_line: tearLine,
                    ftn_origin: ORIGIN,
                    ftn_seen_by: ['2/3 4'],
                },
                FtnKludge: { MSGID: '1:2/3 12345678', PATH: '2/3' },
            },
        };
        if (!tearLine) {
            delete message.meta.FtnProperty.ftn_tear_line;
        }
        return new Promise((resolve, reject) => {
            new Packet().getMessageEntryBuffer(
                message,
                { encoding: 'cp437' },
                (err, entry) => {
                    if (err) {
                        return reject(err);
                    }
                    const header = new PacketHeader();
                    header.version = '2+';
                    let seen = null;
                    new Packet({ keepTearAndOrigin }).parsePacketMessages(
                        header,
                        Buffer.concat([entry, Buffer.from([0x00, 0x00])]),
                        (what, msg, next) => {
                            if ('message' === what) {
                                seen = msg;
                            }
                            next(null);
                        },
                        err => (err ? reject(err) : resolve(seen))
                    );
                }
            );
        });
    }

    it('gives back the same text, with the tear line and origin in meta', async () => {
        const body = 'Line 1\n--- snip ---\nLine 2\n--- Part two\nLine 3';
        const msg = await exportThenImport(body, false);
        assert.equal(msg.message, body);
        assert.equal(msg.meta.FtnProperty.ftn_tear_line, '--- ENiGMA');
        assert.equal(msg.meta.FtnProperty.ftn_origin, ORIGIN);
        assert.equal(msg.meta.FtnProperty.ftn_area, 'TEST');
    });

    it('keeps the tear line and origin at the end, where the reader finds them', async () => {
        const body = 'Line 1\n--- snip ---\nLine 2';
        const msg = await exportThenImport(body, true);
        assert.equal(msg.message, `${body}\r\n--- ENiGMA\r\n${ORIGIN}\r\n`);
        assert.equal(
            Message.getTearLinePosition(msg.message),
            msg.message.indexOf('--- ENiGMA')
        );
    });

    //  an origin with no tear line used to be joined onto the last line of
    //  the text, where the reader does not find it
    it('puts an origin with no tear line on a line of its own', async () => {
        const body = 'Line 1\n--- not the end\nLine 2';
        const msg = await exportThenImport(body, true, null);
        assert.equal(msg.message, `${body}\r\n${ORIGIN}\r\n`);
        assert.equal(msg.meta.FtnProperty.ftn_tear_line, undefined);
    });

    it('BSO import puts an origin with no tear line on a line of its own', async () => {
        const body = 'Line 1\n--- not the end\nLine 2';
        const msg = await exportThenImport(body, false, null);
        assert.equal(msg.message, body);

        //  required here: loading the tosser at file load would capture config
        const { getModule } = require('../core/scanner_tossers/ftn_bso.js');
        new getModule().appendTearAndOrigin(msg);
        assert.equal(msg.message, `${body}\r\n${ORIGIN}\r\n`);

        //  with a tear line, as before
        const withTear = await exportThenImport(body, false);
        new getModule().appendTearAndOrigin(withTear);
        assert.equal(withTear.message, `${body}\r\n--- ENiGMA\r\n${ORIGIN}\r\n`);
    });
});

// -------------------------------------------------------------------------
// Packet.read — malformed input must not drop the completion callback
//
// Regression guard for the FTN import hang: parsePacketHeader caught a parse
// failure but `return`ed the error object instead of invoking cb(), so a
// 0-byte / truncated .pkt (common inside real echomail bundles) wedged the
// entire tosser until the 5-minute watchdog fired. read() must ALWAYS invoke
// its completion callback — with an error — never hang.
// -------------------------------------------------------------------------

describe('Packet.read — malformed input invokes completion (never hangs)', () => {
    //  Reject fast so a dropped-callback regression fails loudly instead of
    //  stalling until the mocha suite timeout.
    const CALLBACK_DEADLINE_MS = 1500;

    function readInput(input) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(
                () =>
                    reject(
                        new Error(
                            'Packet.read never invoked its completion callback ' +
                                '(dropped callback / hang regression)'
                        )
                    ),
                CALLBACK_DEADLINE_MS
            );
            try {
                new Packet({ keepTearAndOrigin: false }).read(
                    input,
                    (entryType, entryData, next) => next(null),
                    err => {
                        clearTimeout(timer);
                        resolve(err);
                    }
                );
            } catch (e) {
                clearTimeout(timer);
                reject(e);
            }
        });
    }

    it('calls back with an error for an empty (0-byte) packet buffer', async () => {
        const err = await readInput(Buffer.alloc(0));
        assert.ok(err, 'expected an error, not a silent/undefined completion');
        assert.match(err.message, /packet header/i);
    });

    it('calls back with an error for a truncated packet buffer (shorter than header)', async () => {
        const err = await readInput(Buffer.alloc(10, 0));
        assert.ok(err, 'expected an error for a sub-header-length buffer');
        assert.match(err.message, /packet header/i);
    });

    it('calls back with an error for a 0-byte packet FILE (production repro)', async () => {
        const dir = fs.mkdtempSync(paths.join(os.tmpdir(), 'ftn-pkt-'));
        const emptyPkt = paths.join(dir, 'empty.pkt');
        fs.writeFileSync(emptyPkt, Buffer.alloc(0));
        try {
            const err = await readInput(emptyPkt);
            assert.ok(err, 'expected an error reading a 0-byte .pkt file');
            assert.match(err.message, /packet header/i);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

//  #1248: an ANSI body is rendered for export; one that renders to nothing,
//  or whose rendering fails, is not exported as it is
describe('FTN export of an ANSI body that renders to nothing, or fails (#1248)', () => {
    const { ANSIEscapeParser } = require('../core/ansi_escape_parser.js');
    const { parserThrowsOn } = require('./helpers/parser_throws.js');
    const ESC = String.fromCharCode(0x1b);
    const BEL = String.fromCharCode(0x07);

    function bodyOf(text, cb) {
        const message = {
            toUserName: 'All',
            fromUserName: 'Someone',
            subject: 'Art',
            message: text,
            modTimestamp: moment(),
            meta: {
                FtnProperty: {
                    ftn_orig_node: 1,
                    ftn_dest_node: 2,
                    ftn_orig_network: 3,
                    ftn_dest_network: 4,
                    ftn_attr_flags: 0,
                    ftn_cost: 0,
                },
                FtnKludge: {},
            },
        };
        new Packet().getMessageEntryBuffer(message, { encoding: 'cp437' }, (err, buf) => {
            assert.ifError(err);
            //  header (34) and three NUL terminated strings, then the body
            let at = 34;
            for (let i = 0; i < 3; ++i) {
                at = buf.indexOf(0, at) + 1;
            }
            return cb(iconv.decode(buf.slice(at, buf.length - 1), 'cp437'));
        });
    }

    it('a body of only control sequences exports no text', done => {
        bodyOf(`${ESC}[1;5r`.repeat(4) + `${ESC}]0;title${BEL}`, body => {
            assert.ok(!body.includes('title'), JSON.stringify(body));
            assert.ok(!body.includes(BEL) && !body.includes(ESC), JSON.stringify(body));
            done();
        });
    });

    it('a body whose rendering fails exports only what the canvas would take', done => {
        const restore = parserThrowsOn(ANSIEscapeParser, 'm');
        bodyOf(
            `${ESC}[1mbold ${ESC}[31mred ${ESC}]0;title${BEL}${ESC}c${ESC}[2J${ESC}[0mend`,
            body => {
                restore();
                assert.ok(
                    body.includes('bold') && body.includes('end'),
                    JSON.stringify(body)
                );
                assert.ok(
                    !body.includes('title') && !body.includes(BEL),
                    JSON.stringify(body)
                );
                assert.ok(!body.includes(`${ESC}c`), JSON.stringify(body));
                assert.ok(
                    body.includes(`${ESC}[1m`),
                    'colour kept for the receiving board'
                );
                done();
            }
        );
    });
});

// -------------------------------------------------------------------------

describe('packet body line ends are CR only (#1296)', () => {
    const TEAR = '--- ENiGMA';
    const ORIGIN = ' * Origin: Some BBS (1:2/3)';

    function bodyOf(text, extraProps = {}) {
        const message = {
            toUserName: 'All',
            fromUserName: 'Someone',
            subject: 'Line ends',
            message: text,
            modTimestamp: moment(),
            meta: {
                FtnProperty: {
                    ftn_orig_node: 3,
                    ftn_dest_node: 4,
                    ftn_orig_network: 2,
                    ftn_dest_network: 2,
                    ftn_attr_flags: 0,
                    ftn_cost: 0,
                    ftn_area: 'TEST',
                    ftn_tear_line: TEAR,
                    ftn_origin: ORIGIN,
                    ftn_seen_by: ['2/3 4'],
                    ...extraProps,
                },
                FtnKludge: { MSGID: '1:2/3 12345678', PATH: '2/3' },
            },
        };
        return new Promise((resolve, reject) =>
            new Packet().getMessageEntryBuffer(
                message,
                { encoding: 'cp437' },
                (err, entry) => {
                    if (err) {
                        return reject(err);
                    }
                    //  the body is the last NUL-terminated string of the entry
                    const text = entry.toString('latin1');
                    const start = text.indexOf('AREA:');
                    return resolve(text.slice(start, text.length - 1));
                }
            )
        );
    }

    it('sends an imported (bare LF) body with CR only', async () => {
        const body = await bodyOf('one\ntwo\nthree');
        assert.ok(!body.includes('\n'), 'no LF');
        assert.ok(body.includes('one\rtwo\rthree\r' + TEAR + '\r'));
    });

    it('sends a local (CRLF) body with CR only and no blank line before the tear line', async () => {
        const body = await bodyOf('one\r\ntwo\r\n');
        assert.ok(!body.includes('\n'), 'no LF');
        assert.ok(body.includes('one\rtwo\r' + TEAR + '\r'));
        assert.ok(!body.includes('\r\r'), 'no empty line');
    });

    it('keeps blank lines inside the text and all but the last line end', async () => {
        const body = await bodyOf('one\r\n\r\ntwo\r\n\r\n');
        assert.ok(body.includes('one\r\rtwo\r\r' + TEAR + '\r'));
        assert.ok(!body.includes('\n'));
    });

    it('does not add a line end to text without one', async () => {
        const body = await bodyOf('one');
        assert.ok(body.includes('one\r' + TEAR + '\r'));
    });

    it('ends ANSI rows with CR only and leaves the escape data alone', async () => {
        const wide = 'w'.repeat(100);
        const ansi = `\x1b[1;31mred\x1b[0m\r\n\x1b[34m${wide}\x1b[0m\r\n\x1b[32mgreen\x1b[0m\r\n`;
        const body = await bodyOf(ansi);
        assert.ok(!body.includes('\n'), 'no LF');
        assert.ok(body.includes('\x1b[1;31mred'));
        assert.ok(body.includes('\x1b[0;32mgreen'));
        assert.ok(/red[^\r]*\r/.test(body), 'rows end in CR');
        assert.ok(body.includes('\r\x1b[A\x1b['), 'continuation of the wide row');
        assert.ok(!body.includes('\r\r'), 'no stray CR or empty line');
    });

    it('sends a NetMail body (no tear line or origin) with CR only', async () => {
        const body = await bodyOf(
            'Your message could not be delivered.\r\n\r\nReason: none\r\n',
            { ftn_tear_line: undefined, ftn_origin: undefined }
        );
        assert.ok(!body.includes('\n'));
        assert.ok(
            body.includes('delivered.\r\rReason: none\r'),
            'blank line kept, no trailing one'
        );
    });
});
