'use strict';

const { strict: assert } = require('assert');
const fs = require('fs');
const os = require('os');
const paths = require('path');
const moment = require('moment');

const ArchiveUtil = require('../core/archive_util.js');
const configModule = require('../core/config.js');
const Message = require('../core/message.js');

//
//  The writer calls StatLog.init(), which needs a system database. Other
//  suites reload modules, so the stat_log the writer holds is not reliably
//  the one this file would get at load: both are loaded afresh, stubbed, and
//  what other suites had loaded is put back afterwards.
//
const privateModules = ['../core/stat_log.js', '../core/qwk_mail_packet.js'].map(m =>
    require.resolve(m)
);
let savedModules;
let QWKPacketWriter;
let QWKPacketReader;
let utcOffsetMinutesToSMBTZ;

describe('QWK reply packet writer and @TZ export', () => {
    before(() => {
        savedModules = {};
        privateModules.forEach(m => {
            savedModules[m] = require.cache[m];
            delete require.cache[m];
        });
        const StatLog = require('../core/stat_log.js');
        StatLog.init = cb => cb(null);
        ({
            QWKPacketWriter,
            QWKPacketReader,
            utcOffsetMinutesToSMBTZ,
        } = require('../core/qwk_mail_packet.js'));
    });

    after(() =>
        privateModules.forEach(m => {
            if (savedModules[m]) {
                require.cache[m] = savedModules[m];
            } else {
                delete require.cache[m];
            }
        })
    );

    //
    //  A reply packet (.REP), as a QWK network node sends its hub: VERT.REP
    //  holding VERT.MSG, whose first block is the hub's ID and whose headers
    //  carry the conference number. Reference: http://wiki.synchro.net/ref:qwk
    //
    const BlockSize = 128;

    const makeConfig = () => ({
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
    });

    const makeMessage = ({
        messageId = 42,
        areaTag = 'dove_gen',
        subject = 'Hello DOVE-Net',
        body = 'First line.\r\nSecond line.',
        when = '2026-12-10T18:30:00+01:00',
    } = {}) => {
        const message = new Message({
            areaTag,
            toUserName: 'All',
            fromUserName: 'Guido',
            subject,
            message: body,
            modTimestamp: moment.parseZone(when),
        });
        message.messageId = messageId;
        message.messageUuid = `00000000-0000-5000-8000-${String(messageId).padStart(12, '0')}`;
        return message;
    };

    //
    //  Write a packet with the archiver stubbed: the "archive" is a directory
    //  holding the files the writer handed over.
    //
    const writePacket = (options, appends, cb) => {
        const outDir = fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-rep-out-'));
        const realGetInstance = ArchiveUtil.getInstance;
        ArchiveUtil.getInstance = () => ({
            compressTo: (format, packetPath, files, workDir, done) => {
                fs.mkdirSync(packetPath);
                files.forEach(f =>
                    fs.copyFileSync(paths.join(workDir, f), paths.join(packetPath, f))
                );
                done(null);
            },
        });

        const writer = new QWKPacketWriter(
            Object.assign({ mode: QWKPacketWriter.Modes.Reply, bbsID: 'VERT' }, options)
        );
        const warnings = [];
        const results = [];
        let packet;
        writer.on('warning', w => warnings.push(w));
        writer.on('packet', p => (packet = p));
        writer.on('error', err => {
            ArchiveUtil.getInstance = realGetInstance;
            cb(err);
        });
        writer.on('finished', () => {
            ArchiveUtil.getInstance = realGetInstance;
            cb(null, { outDir, packet, warnings, results });
        });
        writer.on('ready', () => {
            appends.forEach(([message, extra]) =>
                results.push(writer.appendMessage(message, extra))
            );
            writer.finish(outDir);
        });
        writer.init();
    };

    const readPacket = (packetDir, cb) => {
        const realGetInstance = ArchiveUtil.getInstance;
        ArchiveUtil.getInstance = () => ({
            detectType: (path, done) => done(null, 'application/zip'),
            extractTo: (path, destDir, type, done) => {
                fs.readdirSync(packetDir).forEach(f =>
                    fs.copyFileSync(paths.join(packetDir, f), paths.join(destDir, f))
                );
                done(null);
            },
        });
        const reader = new QWKPacketReader(packetDir, {
            mode: QWKPacketReader.Modes.REP,
        });
        const messages = [];
        reader.on('message', m => messages.push(m));
        reader.on('error', err => {
            ArchiveUtil.getInstance = realGetInstance;
            cb(err);
        });
        reader.on('done', () => {
            ArchiveUtil.getInstance = realGetInstance;
            cb(null, messages);
        });
        reader.read();
    };

    describe('QWK reply packet (.REP) writer', () => {
        let previousConfig;
        const outDirs = [];

        before(() => {
            previousConfig = configModule._pushTestConfig(makeConfig());
        });

        after(() => {
            configModule._popTestConfig(previousConfig);
            outDirs.forEach(d => fs.rmSync(d, { recursive: true, force: true }));
        });

        const write = (options, appends, cb) =>
            writePacket(options, appends, (err, out) => {
                if (err) {
                    throw err; //  reported by mocha as this test's failure
                }
                outDirs.push(out.outDir);
                cb(null, out);
            });

        it('is VERT.REP holding VERT.MSG and HEADERS.DAT, nothing for a reader', done => {
            write({}, [[makeMessage()]], (err, { packet, results }) => {
                assert.equal(err, null);
                assert.deepEqual(results, [true]);
                assert.equal(paths.basename(packet.path), 'VERT.REP');
                assert.deepEqual(fs.readdirSync(packet.path).sort(), [
                    'VERT.MSG',
                    'headers.dat',
                ]);
                done();
            });
        });

        it('writes the QWK-IDs in upper case, whatever case they were given in', done => {
            write(
                { bbsID: ' vert ', systemID: 'sealink' },
                [[makeMessage()]],
                (err, { packet }) => {
                    assert.equal(err, null);
                    assert.equal(paths.basename(packet.path), 'VERT.REP');
                    const msg = fs.readFileSync(paths.join(packet.path, 'VERT.MSG'));
                    assert.equal(
                        msg.subarray(0, BlockSize).toString('ascii'),
                        'VERT'.padEnd(BlockSize)
                    );
                    const headers = fs.readFileSync(
                        paths.join(packet.path, 'headers.dat'),
                        'utf8'
                    );
                    assert.match(headers, /ExportedFrom: SEALINK /);
                    done();
                }
            );
        });

        it('takes the next free name when VERT.REP is already there', done => {
            write({}, [[makeMessage()]], (err, first) => {
                assert.equal(err, null);
                //  a second packet into the same directory
                const realGetInstance = ArchiveUtil.getInstance;
                ArchiveUtil.getInstance = () => ({
                    compressTo: (format, packetPath, files, workDir, cb) => {
                        fs.mkdirSync(packetPath);
                        cb(null);
                    },
                });
                const writer = new QWKPacketWriter({
                    mode: QWKPacketWriter.Modes.Reply,
                    bbsID: 'VERT',
                });
                writer.on('packet', p => {
                    ArchiveUtil.getInstance = realGetInstance;
                    assert.equal(paths.basename(p.path), 'VERT.RE1');
                    done();
                });
                writer.on('ready', () => writer.finish(first.outDir));
                writer.init();
            });
        });

        it('starts VERT.MSG with the hub ID, and puts the conference in each header', done => {
            write({}, [[makeMessage()]], (err, { packet }) => {
                assert.equal(err, null);
                const msg = fs.readFileSync(paths.join(packet.path, 'VERT.MSG'));
                assert.equal(msg.length % BlockSize, 0);
                assert.equal(
                    msg.subarray(0, BlockSize).toString('ascii'),
                    'VERT'.padEnd(BlockSize)
                );

                const header = msg.subarray(BlockSize, 2 * BlockSize);
                assert.equal(header.toString('ascii', 0, 1), ' '); //  public
                assert.equal(header.toString('ascii', 1, 8), '2001   '); //  conference, not 42
                assert.equal(header.toString('ascii', 8, 21), '12-10-2618:30');
                assert.equal(header.toString('ascii', 21, 46).trim(), 'All');
                assert.equal(header.toString('ascii', 46, 71).trim(), 'Guido');
                assert.equal(header.toString('ascii', 71, 96).trim(), 'Hello DOVE-Net');
                assert.equal(header.toString('ascii', 108, 116).trim(), '0'); //  answers nothing
                assert.equal(header.readUInt16LE(123), 2001);
                assert.equal(header.readUInt16LE(125), 1);
                assert.equal(
                    Number(header.toString('ascii', 116, 122)) * BlockSize + BlockSize,
                    msg.length
                );
                done();
            });
        });

        it('writes @MSGID, @REPLY and @TZ, and no @VIA', done => {
            const replyTo = {
                messageId: '<675AB1C2.1234.dove-gen@vert.synchro.net>',
                num: 1234,
            };
            write(
                { systemDomain: 'sealink.example' },
                [[makeMessage(), { replyTo }]],
                (err, { packet }) => {
                    assert.equal(err, null);
                    const msg = fs.readFileSync(paths.join(packet.path, 'VERT.MSG'));
                    const header = msg.subarray(BlockSize, 2 * BlockSize);
                    assert.equal(header.toString('ascii', 108, 116).trim(), '1234');

                    const lines = msg
                        .subarray(2 * BlockSize)
                        .toString('latin1')
                        .split('\xe3');
                    assert.deepEqual(lines.slice(0, 5), [
                        `@MSGID: <42.00000000-0000-5000-8000-000000000042@sealink.example>`,
                        `@REPLY: ${replyTo.messageId}`,
                        '@TZ: 103C',
                        'First line.',
                        'Second line.',
                    ]);
                    assert.ok(!lines.some(l => l.startsWith('@VIA')));
                    done();
                }
            );
        });

        it('gives the conference number in HEADERS.DAT, and In-Reply-To', done => {
            const replyTo = { messageId: '<1.2@vert>', num: 7 };
            write(
                { systemID: 'SEALINK' },
                [[makeMessage(), { replyTo }]],
                (err, { packet }) => {
                    assert.equal(err, null);
                    const headers = fs.readFileSync(
                        paths.join(packet.path, 'headers.dat'),
                        'latin1'
                    );
                    assert.match(headers, /^\[80\]\r\n/);
                    assert.match(headers, /\r\nConference: 2001\r\n/);
                    assert.match(headers, /\r\nIn-Reply-To: <1\.2@vert>\r\n/);
                    assert.match(headers, /\r\nExportedFrom: SEALINK dove_gen 42\r\n/);
                    assert.match(
                        headers,
                        /\r\nWhenWritten: 20261210183000\+0100 103C\r\n/
                    );
                    done();
                }
            );
        });

        it('leaves ExportedFrom out when this system has no QWK-ID: VERT is the hub', done => {
            write({}, [[makeMessage()]], (err, { packet }) => {
                assert.equal(err, null);
                const headers = fs.readFileSync(
                    paths.join(packet.path, 'headers.dat'),
                    'latin1'
                );
                assert.doesNotMatch(headers, /ExportedFrom/);
                assert.doesNotMatch(headers, /undefined/);
                done();
            });
        });

        it('skips an area with no conference configured', done => {
            write(
                {},
                [
                    [makeMessage({ areaTag: 'local_only' })],
                    [makeMessage({ messageId: 43 })],
                ],
                (err, { packet, results, warnings }) => {
                    assert.equal(err, null);
                    assert.deepEqual(results, [false, true]);
                    assert.ok(warnings.some(w => /local_only/.test(w.message)));
                    const msg = fs.readFileSync(paths.join(packet.path, 'VERT.MSG'));
                    assert.equal(
                        msg.subarray(BlockSize, 2 * BlockSize).readUInt16LE(123),
                        2001
                    );
                    done();
                }
            );
        });

        it('reads back as a reply packet: conference, names, text and kludges', done => {
            const long = makeMessage({
                messageId: 44,
                areaTag: 'dove_ads',
                subject: 'A subject that is longer than twenty-five characters',
                body: 'Selling a modem.',
            });
            write({}, [[makeMessage()], [long]], (err, { packet }) => {
                assert.equal(err, null);
                readPacket(packet.path, (err2, messages) => {
                    assert.equal(err2, null);
                    assert.equal(messages.length, 2);
                    //  from HEADERS.DAT, as text; the import takes it with parseInt()
                    assert.equal(Number(messages[0].meta.QwkProperty.qwk_conf_num), 2001);
                    assert.equal(Number(messages[1].meta.QwkProperty.qwk_conf_num), 2002);
                    assert.equal(messages[0].fromUserName, 'Guido');
                    assert.equal(messages[0].subject, 'Hello DOVE-Net');
                    assert.match(messages[0].message, /First line\.\r?\nSecond line\./);
                    assert.equal(
                        messages[0].meta.QwkKludge['@MSGID'],
                        '<42.00000000-0000-5000-8000-000000000042@enigma-bbs>'
                    );
                    assert.equal(messages[1].subject, long.subject);
                    done();
                });
            });
        });
    });

    describe('QWK export: the @TZ written', () => {
        it('names the zone when Synchronet has a name for it', () => {
            assert.equal(utcOffsetMinutesToSMBTZ(60), '103C'); //  Berlin
            //  one of the codes for -5:00 (US Eastern, Central daylight, Bogota)
            assert.ok(['412C', 'C168', '212C'].includes(utcOffsetMinutesToSMBTZ(-300)));
            assert.equal(utcOffsetMinutesToSMBTZ(345), '1159'); //  Kathmandu
            assert.equal(utcOffsetMinutesToSMBTZ(0), '1000'); //  London
        });

        it('otherwise writes the offset as signed minutes, never "undefined"', () => {
            assert.equal(utcOffsetMinutesToSMBTZ(-150), 'ff6a'); //  Newfoundland, daylight
            assert.equal(utcOffsetMinutesToSMBTZ(825), '0339'); //  Chatham, daylight
            assert.equal(utcOffsetMinutesToSMBTZ(-270), 'fef2');
        });

        it('WhenWritten has a zone code for an offset with no name too', () => {
            const writer = new QWKPacketWriter();
            assert.equal(
                writer._makeSynchronetTimestamp(
                    moment.parseZone('2026-07-01T10:00:00+13:45')
                ),
                '20260701100000+1345 0339'
            );
        });
    });
});
