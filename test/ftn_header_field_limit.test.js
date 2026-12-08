'use strict';

//
//  A packed message's to, from and subject fields end at a NUL, within 36
//  bytes for the names and 72 for the subject, the NUL included
//  (FTS-0001.016). A field with no NUL within that many bytes is rejected,
//  as it always was, and the parser stops looking at that point instead of
//  reading on to the end of the packet (#1299).
//

const { strict: assert } = require('assert');
const fs = require('fs');
const os = require('os');
const paths = require('path');

const { PacketHeader, Packet } = require('../core/ftn_mail_packet.js');
const loggerModule = require('../core/logger.js');

const NUL = String.fromCharCode(0);
const CR = String.fromCharCode(0x0d);

let FtnBso;

function fixedHeader() {
    const head = Buffer.alloc(14);
    head.writeUInt16LE(2, 0); //  messageType
    head.writeUInt16LE(100, 2);
    head.writeUInt16LE(121, 4);
    head.writeUInt16LE(1, 6);
    head.writeUInt16LE(1, 8);

    const date = Buffer.alloc(20);
    date.write(`07 Oct 26  02:30:00${NUL}`, 'ascii');
    return Buffer.concat([head, date]);
}

//  A well formed message; |fields| are raw strings, NULs added here
function packedMessage({
    to = 'All',
    from = 'Someone',
    subject = 'Subject',
    text = 'Hello.',
} = {}) {
    return Buffer.concat([
        fixedHeader(),
        Buffer.from(
            `${to}${NUL}${from}${NUL}${subject}${NUL}AREA:FSX_GEN${CR}${text}${CR}${NUL}`,
            'latin1'
        ),
    ]);
}

//
//  A message whose |field| has no NUL: the fields before it are whole, and
//  |tail| (bytes with no NUL) runs on from where the field starts.
//
function unterminated(field, tail) {
    const before = {
        toUserName: '',
        fromUserName: `All${NUL}`,
        subject: `All${NUL}Someone${NUL}`,
    }[field];
    return Buffer.concat([fixedHeader(), Buffer.from(before, 'latin1'), tail]);
}

function packetHeaderBuffer() {
    const ph = new PacketHeader();
    ph.origAddress = { zone: 21, net: 1, node: 100, point: 0 };
    ph.destAddress = { zone: 21, net: 1, node: 121, point: 0 };
    return new Packet().getPacketHeaderBuffer(ph);
}

function packetBuffer(messages, { endMarker = true } = {}) {
    return Buffer.concat([
        packetHeaderBuffer(),
        ...messages,
        endMarker ? Buffer.from([0x00, 0x00]) : Buffer.alloc(0),
    ]);
}

function parse(buffer) {
    const entries = [];
    return new Promise((resolve, reject) => {
        new Packet().read(
            buffer,
            (entryType, entryData, next) => {
                entries.push({ entryType, entryData });
                return next(null);
            },
            err => (err ? reject(err) : resolve(entries))
        );
    });
}

const FIELDS = ['toUserName', 'fromUserName', 'subject'];
const MAX = { toUserName: 36, fromUserName: 36, subject: 72 };
const OVER_LIMIT = field => new RegExp(`${field} field must be ${MAX[field]} bytes max`);

const textTail = length => Buffer.alloc(length, 'x');

describe('FTN packet parser — to, from and subject field limits', () => {
    it('imports fields that use every byte they may (NUL included)', async () => {
        const to = 'T'.repeat(35);
        const from = 'F'.repeat(35);
        //  71 bytes, ending in a CP437 byte (0x82, an e with an acute accent)
        const subject = `${'S'.repeat(67)}caf${String.fromCharCode(0x82)}`;

        const entries = await parse(
            packetBuffer([packedMessage({ to, from, subject }), packedMessage()])
        );
        const messages = entries.filter(e => 'message' === e.entryType);
        assert.equal(messages.length, 2);
        assert.equal(messages[0].entryData.toUserName, to);
        assert.equal(messages[0].entryData.fromUserName, from);
        assert.equal(
            messages[0].entryData.subject,
            `${'S'.repeat(67)}caf${String.fromCharCode(0xe9)}`
        );
        assert.match(messages[0].entryData.message, /^Hello\.\n/);
        assert.equal(messages[1].entryData.subject, 'Subject');
    });

    it('imports empty fields', async () => {
        const entries = await parse(
            packetBuffer([packedMessage({ to: '', from: '', subject: '' })])
        );
        const messages = entries.filter(e => 'message' === e.entryType);
        assert.equal(messages.length, 1);
        assert.equal(messages[0].entryData.toUserName, '');
        assert.equal(messages[0].entryData.fromUserName, '');
        assert.equal(messages[0].entryData.subject, '');
    });

    it('refuses a packet with a field one byte over, as it always has', async () => {
        for (const field of FIELDS) {
            const over = 'O'.repeat(MAX[field]); //  its NUL makes it one over
            const key = { toUserName: 'to', fromUserName: 'from', subject: 'subject' }[
                field
            ];
            await assert.rejects(
                parse(packetBuffer([packedMessage(), packedMessage({ [key]: over })])),
                OVER_LIMIT(field),
                field
            );
        }
    });

    for (const field of FIELDS) {
        describe(`an unterminated ${field}`, () => {
            //  far more than any field, but no NUL in it
            const tail = textTail(64 * 1024);

            it('refuses the packet when it is the first message', async () => {
                await assert.rejects(
                    parse(
                        packetBuffer([
                            unterminated(field, tail),
                            packedMessage(),
                            packedMessage(),
                        ])
                    ),
                    OVER_LIMIT(field)
                );
            });

            it('refuses the packet when it is a middle message', async () => {
                await assert.rejects(
                    parse(
                        packetBuffer([
                            packedMessage(),
                            unterminated(field, tail),
                            packedMessage(),
                        ])
                    ),
                    OVER_LIMIT(field)
                );
            });

            it('refuses the packet when it is the last message', async () => {
                await assert.rejects(
                    parse(
                        packetBuffer(
                            [packedMessage(), packedMessage(), unterminated(field, tail)],
                            { endMarker: false }
                        )
                    ),
                    OVER_LIMIT(field)
                );
            });

            it('refuses the packet when the packet ends inside the field', async () => {
                await assert.rejects(
                    parse(
                        packetBuffer(
                            [packedMessage(), unterminated(field, textTail(5))],
                            { endMarker: false }
                        )
                    ),
                    new RegExp(`${field} field has no terminating NUL`)
                );
            });
        });
    }

    it('stops at the field limit in a large packet', async () => {
        const buffer = packetBuffer(
            [packedMessage(), unterminated('toUserName', textTail(16 * 1024 * 1024))],
            { endMarker: false }
        );

        const started = process.hrtime.bigint();
        await assert.rejects(parse(buffer), OVER_LIMIT('toUserName'));
        const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
        assert.ok(elapsedMs < 250, `took ${elapsedMs.toFixed(0)} ms`);
    });
});

describe('FTN BSO packet import — unterminated header field', () => {
    before(() => {
        FtnBso = require('../core/scanner_tossers/ftn_bso.js');
    });

    let dir;
    let imported;
    let origWarn;
    let inst;
    let rejectDir;

    beforeEach(() => {
        dir = fs.mkdtempSync(paths.join(os.tmpdir(), 'ftn-hdr-field-'));
        rejectDir = paths.join(dir, 'reject');
        fs.mkdirSync(rejectDir);
        imported = [];

        origWarn = loggerModule.log.warn;
        loggerModule.log.warn = () => {};

        inst = new FtnBso.getModule();
        inst.moduleConfig = { paths: { reject: rejectDir } };
        inst.getNetworkNameByAddress = () => 'fsxnet';
        inst.getNodeConfigByAddress = () => null;
        inst.getLocalAreaTagByFtnAreaTag = () => 'fsx_gen';
        inst.appendTearAndOrigin = () => {};
        inst.importMailToArea = (config, header, message, cb) => {
            imported.push(message);
            return cb(null);
        };
    });

    afterEach(() => {
        loggerModule.log.warn = origWarn;
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('imports nothing from it and keeps it in the reject directory', async () => {
        const inbound = paths.join(dir, 'inbound');
        fs.mkdirSync(inbound);
        const bad = packetBuffer(
            [
                packedMessage({ subject: 'First' }),
                unterminated('subject', textTail(64 * 1024)),
            ],
            { endMarker: false }
        );
        fs.writeFileSync(paths.join(inbound, 'abcd0001.pkt'), bad);
        fs.writeFileSync(
            paths.join(inbound, 'abcd0002.pkt'),
            packetBuffer([packedMessage({ subject: 'Good' })])
        );

        const err = await new Promise(resolve =>
            inst.importPacketFilesFromDirectory(inbound, '', null, resolve)
        );
        assert.ok(!err, err && err.message);

        assert.deepEqual(
            imported.map(m => m.subject),
            ['Good']
        );
        assert.deepEqual(fs.readdirSync(inbound), []);

        const kept = fs.readdirSync(rejectDir);
        assert.equal(kept.length, 1, kept.join(', '));
        assert.match(kept[0], /^reject-pkt--.*-abcd0001\.pkt$/);
        assert.deepEqual(fs.readFileSync(paths.join(rejectDir, kept[0])), bad);
    });
});
