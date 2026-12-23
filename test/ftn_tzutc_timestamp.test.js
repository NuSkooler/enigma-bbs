'use strict';

//
//  A message's TZUTC kludge and the moment it was written.
//
//  The packed DateTime field is the writer's wall clock; TZUTC (FTS-4008)
//  says which zone that clock was in. The imported timestamp must be that
//  wall time in that zone -- the same instant whatever zone the importing
//  host runs in. Run this file under several TZ values to see it.
//

const { strict: assert } = require('assert');
const fs = require('fs');
const os = require('os');
const paths = require('path');

const { PacketHeader, Packet } = require('../core/ftn_mail_packet.js');
const Message = require('../core/message.js');

const LOCAL = { zone: 21, net: 3, node: 176, point: 0 };
const REMOTE = { zone: 21, net: 3, node: 100, point: 0 };

let packetSeq = 0;

function packedMessage({ dateTime, kludges }) {
    const head = Buffer.alloc(14);
    head.writeUInt16LE(2, 0); //  messageType
    head.writeUInt16LE(REMOTE.node, 2);
    head.writeUInt16LE(LOCAL.node, 4);
    head.writeUInt16LE(REMOTE.net, 6);
    head.writeUInt16LE(LOCAL.net, 8);
    head.writeUInt16LE(0, 10);

    const date = Buffer.alloc(20);
    date.write(`${dateTime}\x00`, 'ascii');

    const body =
        `AREA:FSX_TST\r${kludges.map(k => `\x01${k}\r`).join('')}Hello\r` +
        '--- test\r * Origin: test (21:3/100)\rSEEN-BY: 3/100 176\r\x01PATH: 3/100\r';

    const strings = Buffer.from(`All\x00Someone\x00Subject\x00${body}\x00`, 'binary');
    return Buffer.concat([head, date, strings]);
}

function readMessage(dir, message) {
    const ph = new PacketHeader();
    ph.origAddress = REMOTE;
    ph.destAddress = LOCAL;

    const packetPath = paths.join(dir, `tz${++packetSeq}.pkt`);
    fs.writeFileSync(
        packetPath,
        Buffer.concat([
            new Packet().getPacketHeaderBuffer(ph),
            packedMessage(message),
            Buffer.from([0x00, 0x00]),
        ])
    );

    return new Promise((resolve, reject) => {
        let found;
        new Packet().read(
            packetPath,
            (entryType, entryData, next) => {
                if ('message' === entryType) {
                    found = entryData;
                }
                return next(null);
            },
            err => (err ? reject(err) : resolve(found))
        );
    });
}

describe('FTN packets — TZUTC and the message timestamp', () => {
    let dir;

    beforeEach(() => {
        dir = fs.mkdtempSync(paths.join(os.tmpdir(), 'ftn-tzutc-'));
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('a positive TZUTC keeps the wall time and gives the right instant', async () => {
        const msg = await readMessage(dir, {
            dateTime: '22 Dec 26  19:30:03',
            kludges: ['TZUTC: 1100'],
        });

        assert.equal(
            msg.modTimestamp.format('DD MMM YY HH:mm:ss Z'),
            '22 Dec 26 19:30:03 +11:00'
        );
        assert.equal(msg.modTimestamp.toISOString(), '2026-12-22T08:30:03.000Z');
    });

    it('a negative TZUTC keeps the wall time and gives the right instant', async () => {
        const msg = await readMessage(dir, {
            dateTime: '22 Dec 26  03:30:16',
            kludges: ['TZUTC: -0500'],
        });

        assert.equal(
            msg.modTimestamp.format('DD MMM YY HH:mm:ss Z'),
            '22 Dec 26 03:30:16 -05:00'
        );
        assert.equal(msg.modTimestamp.toISOString(), '2026-12-22T08:30:16.000Z');
    });

    it('TZUTCINFO is read the same way', async () => {
        const msg = await readMessage(dir, {
            dateTime: '22 Dec 26  14:00:16',
            kludges: ['TZUTCINFO: 0530'],
        });

        assert.equal(msg.modTimestamp.toISOString(), '2026-12-22T08:30:16.000Z');
    });

    it('a wall time in the host DST gap keeps its wall time and kludge zone', async () => {
        const savedTz = process.env.TZ;
        try {
            process.env.TZ = 'America/Denver';
            const msg = await readMessage(dir, {
                dateTime: '08 Mar 26  02:30:00',
                kludges: ['TZUTC: 1100'],
            });

            assert.equal(
                msg.modTimestamp.format('DD MMM YY HH:mm:ss Z'),
                '08 Mar 26 02:30:00 +11:00'
            );
            assert.equal(msg.modTimestamp.toISOString(), '2026-03-07T15:30:00.000Z');
        } finally {
            if (undefined === savedTz) {
                delete process.env.TZ;
            } else {
                process.env.TZ = savedTz;
            }
        }
    });

    it('the UUID is built from the date as written, whatever the host zone', async () => {
        const msg = await readMessage(dir, {
            dateTime: '22 Dec 26  19:30:03',
            kludges: ['TZUTC: 1100'],
        });

        assert.equal(
            Message.createMessageUUID('FSX_TST', msg.modTimestamp, 'Subject', 'Hello'),
            Message.createMessageUUID(
                'FSX_TST',
                '22 Dec 26  19:30:03',
                'Subject',
                'Hello'
            )
        );
    });

    it('without a kludge the wall time is read as local time, as before', async () => {
        const msg = await readMessage(dir, {
            dateTime: '22 Dec 26  09:30:11',
            kludges: [],
        });

        assert.equal(msg.modTimestamp.format('DD MMM YY HH:mm:ss'), '22 Dec 26 09:30:11');
        assert.equal(
            msg.modTimestamp.utcOffset(),
            new Date(2026, 11, 22, 9, 30, 11).getTimezoneOffset() * -1
        );
    });
});
