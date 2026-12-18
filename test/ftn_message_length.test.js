'use strict';

//
//  An inbound packet message whose body is longer than
//  scannerTossers.ftn_bso.maxMessageLength is not imported (#1293). It is
//  logged and passed over, and the rest of the packet imports as usual: the
//  parser finds the end of the long body without taking it in and carries on
//  with the next message.
//

const { strict: assert } = require('assert');
const fs = require('fs');
const os = require('os');
const paths = require('path');

const { PacketHeader, Packet } = require('../core/ftn_mail_packet.js');
const loggerModule = require('../core/logger.js');

const NUL = String.fromCharCode(0);
const CR = String.fromCharCode(0x0d);
const SOH = String.fromCharCode(0x01);

let FtnBso;

//  AREA line, a MSGID kludge and some text: what the length is measured on
function makeBody(text) {
    return `AREA:FSX_GEN${CR}${SOH}MSGID: 21:1/100 0000abcd${CR}${text}${CR}`;
}

function packedMessage(subject, body) {
    const head = Buffer.alloc(14);
    head.writeUInt16LE(2, 0); //  messageType
    head.writeUInt16LE(100, 2);
    head.writeUInt16LE(121, 4);
    head.writeUInt16LE(1, 6);
    head.writeUInt16LE(1, 8);

    const date = Buffer.alloc(20);
    date.write(`07 Oct 26  02:30:00${NUL}`, 'ascii');

    const strings = Buffer.from(
        `All${NUL}Someone${NUL}${subject}${NUL}${body}${NUL}`,
        'ascii'
    );
    return Buffer.concat([head, date, strings]);
}

function packetBuffer(messages, { endMarker = true } = {}) {
    const ph = new PacketHeader();
    ph.origAddress = { zone: 21, net: 1, node: 100, point: 0 };
    ph.destAddress = { zone: 21, net: 1, node: 121, point: 0 };

    return Buffer.concat([
        new Packet().getPacketHeaderBuffer(ph),
        ...messages.map(m => packedMessage(m.subject, m.body)),
        endMarker ? Buffer.from([0x00, 0x00]) : Buffer.alloc(0),
    ]);
}

const SHORT_A = { subject: 'First', body: makeBody('Short one.') };
const LONG = { subject: 'Long', body: makeBody('x'.repeat(20000)) };
const SHORT_B = { subject: 'Third', body: makeBody('Short two.') };
const CAP = 16384; //  the smallest limit the tosser takes as meant

describe('FTN packet parser — maxMessageLength', () => {
    function parse(buffer, options) {
        const entries = [];
        return new Promise((resolve, reject) => {
            new Packet(options).read(
                buffer,
                (entryType, entryData, next) => {
                    entries.push({ entryType, entryData });
                    return next(null);
                },
                err => (err ? reject(err) : resolve(entries))
            );
        });
    }

    it('passes over a longer body and parses the messages after it', async () => {
        const entries = await parse(packetBuffer([SHORT_A, LONG, SHORT_B]), {
            maxMessageLength: CAP,
        });

        assert.deepEqual(
            entries.map(e => e.entryType),
            ['header', 'message', 'skippedMessage', 'message']
        );
        assert.deepEqual(
            entries.filter(e => 'message' === e.entryType).map(e => e.entryData.subject),
            ['First', 'Third']
        );
        //  the body as it has always come out: its text, then the NUL
        assert.match(entries[3].entryData.message, /^Short two\.\n/);

        const skipped = entries[2].entryData;
        assert.equal(skipped.reason, 'tooLong');
        assert.equal(skipped.subject, 'Long');
        assert.equal(skipped.fromUserName, 'Someone');
        assert.equal(skipped.toUserName, 'All');
        assert.equal(skipped.area, 'FSX_GEN');
        assert.equal(skipped.msgId, '21:1/100 0000abcd');
        assert.equal(skipped.bodyLength, Buffer.byteLength(LONG.body));
        assert.equal(skipped.maxMessageLength, CAP);
    });

    it('passes over a longer body that is the last in the packet', async () => {
        const entries = await parse(packetBuffer([SHORT_A, LONG]), {
            maxMessageLength: CAP,
        });
        assert.deepEqual(
            entries.map(e => e.entryType),
            ['header', 'message', 'skippedMessage']
        );
    });

    it('takes a body exactly at the limit', async () => {
        const body = makeBody('y'.repeat(100));
        const entries = await parse(packetBuffer([{ subject: 'At cap', body }]), {
            maxMessageLength: Buffer.byteLength(body),
        });
        assert.deepEqual(
            entries.map(e => e.entryType),
            ['header', 'message']
        );
        assert.match(entries[1].entryData.message, /^y{100}\n/);
    });

    it('has no limit unless one is given', async () => {
        const entries = await parse(packetBuffer([SHORT_A, LONG, SHORT_B]));
        assert.deepEqual(
            entries.map(e => e.entryType),
            ['header', 'message', 'message', 'message']
        );
    });

    it('hands on the last message of a packet with no end marker', async () => {
        const entries = await parse(
            packetBuffer([SHORT_A, SHORT_B], { endMarker: false })
        );
        assert.deepEqual(
            entries.filter(e => 'message' === e.entryType).map(e => e.entryData.subject),
            ['First', 'Third']
        );
    });

    it('still refuses a packet whose last body has no terminating NUL', async () => {
        const full = packetBuffer([SHORT_A]);
        //  drop the body's NUL and the end marker after it
        await assert.rejects(
            parse(full.subarray(0, full.length - 3), { maxMessageLength: CAP }),
            /no terminating NUL/
        );
    });
});

describe('FTN BSO packet import — maxMessageLength', () => {
    before(() => {
        FtnBso = require('../core/scanner_tossers/ftn_bso.js');
    });

    let dir;
    let imported;
    let warnings;
    let origWarn;
    let inst;
    let rejectDir;

    beforeEach(() => {
        dir = fs.mkdtempSync(paths.join(os.tmpdir(), 'ftn-msg-length-'));
        rejectDir = paths.join(dir, 'reject');
        fs.mkdirSync(rejectDir);
        imported = [];
        warnings = [];

        origWarn = loggerModule.log.warn;
        loggerModule.log.warn = (obj, msg) => warnings.push({ obj, msg });

        inst = new FtnBso.getModule();
        inst.moduleConfig = { maxMessageLength: CAP, paths: { reject: rejectDir } };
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

    function importPacket(messages, options) {
        const packetPath = paths.join(dir, 'abcd0001.pkt');
        fs.writeFileSync(packetPath, packetBuffer(messages, options));
        return new Promise(resolve => {
            inst.importMessagesFromPacketFile(packetPath, '', err => resolve(err));
        });
    }

    //  the tosser's own pass over an inbound directory, archiving included
    function importDirectory(packets) {
        const inbound = paths.join(dir, 'inbound');
        const buffers = {};
        fs.mkdirSync(inbound, { recursive: true });
        for (const [name, messages] of Object.entries(packets)) {
            buffers[name] = packetBuffer(messages);
            fs.writeFileSync(paths.join(inbound, name), buffers[name]);
        }
        return new Promise(resolve => {
            inst.importPacketFilesFromDirectory(inbound, '', null, err =>
                resolve({ err, inbound, buffers })
            );
        });
    }

    it('skips a longer message and imports the ones around it', async () => {
        const err = await importPacket([SHORT_A, LONG, SHORT_B]);
        assert.ok(!err, err && err.message);
        assert.deepEqual(
            imported.map(m => m.subject),
            ['First', 'Third']
        );

        const warning = warnings.find(w => /maxMessageLength/.test(w.msg));
        assert.ok(warning, 'expected a warning for the skipped message');
        assert.match(warning.msg, /abcd0001\.pkt/);
        assert.equal(warning.obj.areaTag, 'FSX_GEN');
        assert.equal(warning.obj.from, 'Someone');
        assert.equal(warning.obj.to, 'All');
        assert.equal(warning.obj.subject, 'Long');
        assert.equal(warning.obj.bodyLength, Buffer.byteLength(LONG.body));
        assert.equal(warning.obj.maxMessageLength, CAP);
        assert.equal(warning.obj.origin, '21:1/100');
    });

    it('imports a message exactly at the limit', async () => {
        const body = makeBody('y'.repeat(17000));
        inst.moduleConfig = { maxMessageLength: Buffer.byteLength(body) };
        const err = await importPacket([{ subject: 'At cap', body }]);
        assert.ok(!err, err && err.message);
        assert.deepEqual(
            imported.map(m => m.subject),
            ['At cap']
        );
    });

    it('imports everything when the limit is 0', async () => {
        inst.moduleConfig = { maxMessageLength: 0 };
        const err = await importPacket([SHORT_A, LONG, SHORT_B]);
        assert.ok(!err, err && err.message);
        assert.deepEqual(
            imported.map(m => m.subject),
            ['First', 'Long', 'Third']
        );
    });

    it('uses 1 MiB when the limit is not set or not a usable number', () => {
        for (const moduleConfig of [
            undefined,
            {},
            { maxMessageLength: -5 },
            { maxMessageLength: 'big' },
        ]) {
            inst.moduleConfig = moduleConfig;
            assert.equal(inst.getMaxMessageLength(), 1024 * 1024);
        }
        inst.moduleConfig = { maxMessageLength: 0 };
        assert.equal(inst.getMaxMessageLength(), 0);
    });

    it('takes a limit below 16 KiB as a mistake, warning once', () => {
        const mistakeWarnings = () =>
            warnings.filter(w => /taken as a mistake/.test(w.msg)).length;

        for (const value of [64, 0.5, 16383.9]) {
            inst.moduleConfig = { maxMessageLength: value };
            assert.equal(inst.getMaxMessageLength(), 1024 * 1024, `for ${value}`);
        }
        const warned = mistakeWarnings();
        assert.equal(warned, 3);

        inst.moduleConfig = { maxMessageLength: 64 };
        inst.getMaxMessageLength();
        inst.getMaxMessageLength();
        assert.equal(mistakeWarnings(), warned + 1, 'one warning for 64 again');
        inst.getMaxMessageLength();
        assert.equal(mistakeWarnings(), warned + 1);

        //  a change of value starts over: 64, 0, 64 warns again
        inst.moduleConfig = { maxMessageLength: 0 };
        assert.equal(inst.getMaxMessageLength(), 0);
        inst.moduleConfig = { maxMessageLength: 64 };
        inst.getMaxMessageLength();
        assert.equal(mistakeWarnings(), warned + 2, 'warned again after 0');

        inst.moduleConfig = { maxMessageLength: 16384.9 };
        assert.equal(inst.getMaxMessageLength(), 16384, 'fractions round down');
        inst.moduleConfig = { maxMessageLength: 65536 };
        assert.equal(inst.getMaxMessageLength(), 65536);
    });

    it('says which mistake it was: too small, or not a number', () => {
        inst.moduleConfig = { maxMessageLength: 100 };
        inst.getMaxMessageLength();
        inst.moduleConfig = { maxMessageLength: '1M' };
        inst.getMaxMessageLength();

        const messages = warnings
            .filter(w => /taken as a mistake/.test(w.msg))
            .map(w => w.msg);
        assert.equal(messages.length, 2);
        assert.match(messages[0], /of 100 is below 16384 bytes/);
        assert.match(messages[1], /of "1M" is not a number of bytes/);
    });

    it('says why when the copy of a packet cannot be kept', async () => {
        //  a reject "directory" under a plain file cannot be created
        const notADir = paths.join(dir, 'not-a-dir');
        fs.writeFileSync(notADir, '');
        inst.moduleConfig.paths.reject = paths.join(notADir, 'reject');

        const { err } = await importDirectory({ 'abcd0001.pkt': [SHORT_A, LONG] });
        assert.ok(!err, err && err.message);

        const warning = warnings.find(w => /could not keep a copy/.test(w.msg));
        assert.ok(warning, 'expected the failure to be logged');
        assert.match(warning.msg, /could not keep a copy: \S/);
        assert.ok(
            warning.obj.error && 'unknown' !== warning.obj.error,
            warning.obj.error
        );
    });

    it('imports the last message of a packet with no end marker', async () => {
        const err = await importPacket([SHORT_A, SHORT_B], { endMarker: false });
        assert.ok(!err, err && err.message);
        assert.deepEqual(
            imported.map(m => m.subject),
            ['First', 'Third']
        );
    });

    it('keeps a long AREA or MSGID short in the warning', async () => {
        const body =
            `AREA:${'A'.repeat(300)}${CR}${SOH}MSGID: ${'M'.repeat(300)}${CR}` +
            'z'.repeat(20000);
        await importPacket([{ subject: 'Long tags', body }]);
        const warning = warnings.find(w => /maxMessageLength/.test(w.msg));
        assert.ok(warning);
        assert.ok(warning.obj.areaTag.length <= 100, warning.obj.areaTag);
        assert.ok(warning.obj.msgId.length <= 100, warning.obj.msgId);
    });

    it('keeps a copy of a packet with a skipped message in the reject directory', async () => {
        const { err, inbound, buffers } = await importDirectory({
            'abcd0001.pkt': [SHORT_A, LONG, SHORT_B],
            'abcd0002.pkt': [SHORT_A, SHORT_B],
        });
        assert.ok(!err, err && err.message);

        //  both imported as usual and taken out of the inbound
        assert.equal(imported.length, 4);
        assert.deepEqual(fs.readdirSync(inbound), []);

        //  only the one with a skipped message is kept, byte for byte
        const kept = fs.readdirSync(rejectDir);
        assert.equal(kept.length, 1, kept.join(', '));
        assert.match(kept[0], /^toolong-pkt--.*-abcd0001\.pkt$/);
        assert.deepEqual(
            fs.readFileSync(paths.join(rejectDir, kept[0])),
            buffers['abcd0001.pkt']
        );

        const warning = warnings.find(w => /kept a copy/.test(w.msg));
        assert.ok(warning, 'expected the copy to be logged');
        assert.equal(warning.obj.archivePath, paths.join(rejectDir, kept[0]));
        assert.equal(warning.obj.count, 1);
    });

    it('creates no area for a skipped message in the unknown area scan', async () => {
        inst.getLocalAreaTagByFtnAreaTag = () => null;
        inst.validatePacketHeader = () => ({ networkName: 'fsxnet' });

        const packetPath = paths.join(dir, 'abcd0003.pkt');
        fs.writeFileSync(
            packetPath,
            packetBuffer([
                SHORT_A,
                { subject: 'Long', body: `AREA:LONG_ONLY${CR}${'x'.repeat(20000)}` },
            ])
        );

        const result = await new Promise(resolve =>
            inst.collectUnknownAreaTagsFromPacket(packetPath, (err, r) => resolve(r))
        );
        assert.deepEqual(result, { networkName: 'fsxnet', ftnTags: ['FSX_GEN'] });
    });
});
