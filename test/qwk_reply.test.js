'use strict';

const { strict: assert } = require('assert');
const fs = require('fs');
const os = require('os');
const paths = require('path');

const ArchiveUtil = require('../core/archive_util.js');
const configModule = require('../core/config.js');
const {
    QWKPacketReader,
    buildConferenceMap,
    smbTZToUTCOffsetMinutes,
} = require('../core/qwk_mail_packet.js');

//
//  A QWK reply packet: a single file named for the BBS it is going to,
//  holding 128 byte blocks -- one packet ID block, then a header block and
//  its text blocks per message.
//
//  Reference: https://web.archive.org/web/20241218182857/http://fileformats.archiveteam.org/wiki/QWK
//
const BlockSize = 128;
const QWKLF = 0xe3; //  what a line ending becomes inside a block

const pad = (value, length) => `${value}`.padEnd(length).substr(0, length);

const messageHeader = ({
    confNumber,
    to = 'SYSOP',
    from = 'ANNE',
    subject = 'Re: testing',
    blocks = 2,
    replyToNum = 0,
    timestamp = '01-01-2601:00',
}) => {
    const b = Buffer.alloc(BlockSize, 0x20);
    b.write(' ', 0, 'ascii'); //  status: public
    b.write(pad(confNumber, 7), 1, 'ascii'); //  a reply names its conference here
    b.write(pad(timestamp, 13), 8, 'ascii');
    b.write(pad(to, 25), 21, 'ascii');
    b.write(pad(from, 25), 46, 'ascii');
    b.write(pad(subject, 25), 71, 'ascii');
    b.write(pad('', 12), 96, 'ascii'); //  password
    b.write(pad(replyToNum, 8), 108, 'ascii');
    b.write(pad(blocks, 6), 116, 'ascii'); //  counting this header
    b.writeUInt8(0xe1, 122); //  active
    b.writeUInt16LE(confNumber, 123);
    return b;
};

const textBlocks = (text, encoding = 'ascii') => {
    const encoded = Buffer.from(
        text.replace(/\n/g, String.fromCharCode(QWKLF)),
        encoding
    );
    const blocks = Math.ceil(encoded.length / BlockSize) || 1;
    const b = Buffer.alloc(blocks * BlockSize, 0x20);
    encoded.copy(b);
    return b;
};

//
//  The reader opens an archive; these tests hand it the members directly, so
//  what is under test is the parsing rather than the archiver.
//
const readReplyPacket = (members, cb) => {
    const sourceDir = fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-qwkrep-'));
    Object.keys(members).forEach(name =>
        fs.writeFileSync(paths.join(sourceDir, name), members[name])
    );

    const realGetInstance = ArchiveUtil.getInstance;
    ArchiveUtil.getInstance = () => ({
        detectType: (path, done) => done(null, 'application/zip'),
        extractTo: (path, destDir, type, done) => {
            fs.readdirSync(sourceDir).forEach(f =>
                fs.copyFileSync(paths.join(sourceDir, f), paths.join(destDir, f))
            );
            done(null);
        },
    });

    const reader = new QWKPacketReader(sourceDir, {
        mode: QWKPacketReader.Modes.REP,
    });

    const messages = [];
    reader.on('message', message => messages.push(message));
    reader.on('error', err => {
        ArchiveUtil.getInstance = realGetInstance;
        fs.rmSync(sourceDir, { recursive: true, force: true });
        cb(err);
    });
    reader.on('done', () => {
        ArchiveUtil.getInstance = realGetInstance;
        fs.rmSync(sourceDir, { recursive: true, force: true });
        cb(null, messages);
    });

    reader.read();
};

describe('QWK reply packets', () => {
    //
    //  A reply packet is written by the reader, which has nothing to say
    //  about the BBS it is going to, so it carries no CONTROL.DAT. Requiring
    //  one rejected every reply packet that has ever been written.
    //
    it('reads a reply packet, which carries no CONTROL.DAT', done => {
        readReplyPacket(
            {
                'ENIGMA.MSG': Buffer.concat([
                    Buffer.alloc(BlockSize, 0x20), //  packet ID block
                    messageHeader({ confNumber: 1000 }),
                    textBlocks('A reply typed offline.'),
                ]),
            },
            (err, messages) => {
                assert.equal(err, null);
                assert.equal(messages.length, 1);
                assert.equal(messages[0].fromUserName, 'ANNE');
                assert.equal(messages[0].toUserName, 'SYSOP');
                assert.equal(messages[0].subject, 'Re: testing');
                assert.match(messages[0].message, /A reply typed offline\./);
                assert.equal(messages[0].meta.QwkProperty.qwk_conf_num, 1000);
                done();
            }
        );
    });

    //
    //  The file is named for the host, so its name is whatever ID that board
    //  chose. Matching a fixed name found the messages in no real packet.
    //
    it('finds the messages file whatever the host is called', done => {
        readReplyPacket(
            {
                'SOMEBBS.MSG': Buffer.concat([
                    Buffer.alloc(BlockSize, 0x20),
                    messageHeader({ confNumber: 1007 }),
                    textBlocks('From a board with another name.'),
                ]),
            },
            (err, messages) => {
                assert.equal(err, null);
                assert.equal(messages.length, 1);
                assert.equal(messages[0].meta.QwkProperty.qwk_conf_num, 1007);
                done();
            }
        );
    });

    it('reads every message in the packet', done => {
        readReplyPacket(
            {
                'ENIGMA.MSG': Buffer.concat([
                    Buffer.alloc(BlockSize, 0x20),
                    messageHeader({ confNumber: 1000, subject: 'First' }),
                    textBlocks('One.'),
                    messageHeader({ confNumber: 1001, subject: 'Second' }),
                    textBlocks('Two.'),
                ]),
            },
            (err, messages) => {
                assert.equal(err, null);
                assert.deepEqual(
                    messages.map(m => m.subject),
                    ['First', 'Second']
                );
                assert.deepEqual(
                    messages.map(m => m.meta.QwkProperty.qwk_conf_num),
                    [1000, 1001]
                );
                done();
            }
        );
    });
});

//
//  Only the tear line at the end of the text is the tear line: a "--- " line
//  anywhere else is text, and the text after it is kept (#1270).
//
describe('QWK import: tear line and origin', () => {
    const readOne = (text, cb) => {
        const body = textBlocks(text);
        readReplyPacket(
            {
                'ENIGMA.MSG': Buffer.concat([
                    Buffer.alloc(BlockSize, 0x20),
                    messageHeader({
                        confNumber: 1000,
                        blocks: 1 + body.length / BlockSize,
                    }),
                    body,
                ]),
            },
            (err, messages) => {
                assert.equal(err, null);
                assert.equal(messages.length, 1);
                return cb(messages[0]);
            }
        );
    };
    const ORIGIN = ' * Origin: Some BBS (1:2/3)';

    it('keeps a "--- " divider and the text after it', done => {
        readOne('Line one\n--- snip ---\nLine after the divider\nLast line', msg => {
            assert.equal(
                msg.message,
                'Line one\n--- snip ---\nLine after the divider\nLast line'
            );
            assert.equal(msg.meta.FtnProperty, undefined);
            done();
        });
    });

    it('keeps a divider, and takes the tear line and origin at the end', done => {
        readOne(`Before\n--- Part two\nAfter\n--- MultiMail\n${ORIGIN}`, msg => {
            assert.equal(
                msg.message,
                `Before\n--- Part two\nAfter\r\n--- MultiMail\r\n${ORIGIN}\r\n`
            );
            assert.equal(msg.meta.FtnProperty.ftn_tear_line, '--- MultiMail');
            assert.equal(msg.meta.FtnProperty.ftn_origin, ORIGIN);
            done();
        });
    });

    it('a "--- " line with text after it and an origin: all of the text is kept', done => {
        readOne(`Hello\n--- not the end\nWorld\n${ORIGIN}`, msg => {
            assert.equal(msg.message, `Hello\n--- not the end\nWorld\r\n${ORIGIN}\r\n`);
            assert.equal(msg.meta.FtnProperty.ftn_tear_line, undefined);
            done();
        });
    });

    it('reads an ordinary message with a tear line and origin as before', done => {
        readOne(`Hello\n\n--- MultiMail\n${ORIGIN}`, msg => {
            assert.equal(msg.message, `Hello\n\r\n--- MultiMail\r\n${ORIGIN}\r\n`);
            assert.equal(msg.meta.FtnProperty.ftn_tear_line, '--- MultiMail');
            done();
        });
    });

    it('a tear line with no origin as before; a bare "---" stays in the text', done => {
        readOne('Hello\n--- MultiMail', msg => {
            assert.equal(msg.message, 'Hello\r\n--- MultiMail\r\n');
            readOne(`Hello\n---\n${ORIGIN}`, bare => {
                assert.equal(bare.message, `Hello\n---\r\n${ORIGIN}\r\n`);
                assert.equal(bare.meta.FtnProperty.ftn_tear_line, undefined);
                done();
            });
        });
    });
});

//
//  Synchronet's @TZ kludge names the zone of the writer's clock, which is what
//  the header's date is in: the same clock time is read in that zone. Any
//  zone smb_tzutc() understands is read, in either case, including the signed
//  minutes current Synchronet writes.
//
describe('QWK import: the @TZ kludge', () => {
    it('decodes Synchronet zones as smb_tzutc() does', () => {
        assert.equal(smbTZToUTCOffsetMinutes('412C'), -300); //  US Eastern
        assert.equal(smbTZToUTCOffsetMinutes('412c'), -300); //  as Synchronet writes it
        assert.equal(smbTZToUTCOffsetMinutes('C12C'), -240); //  US Eastern, daylight
        assert.equal(smbTZToUTCOffsetMinutes('C1E0'), -420); //  US Pacific, daylight
        assert.equal(smbTZToUTCOffsetMinutes('103C'), 60); //  Berlin
        assert.equal(smbTZToUTCOffsetMinutes('903c'), 120); //  Berlin, daylight
        assert.equal(smbTZToUTCOffsetMinutes('114A'), 330); //  Bombay
        assert.equal(smbTZToUTCOffsetMinutes('21E0'), -480); //  Vancouver
        assert.equal(smbTZToUTCOffsetMinutes('fed4'), -300); //  signed minutes
        assert.equal(smbTZToUTCOffsetMinutes('003c'), 60);
        assert.equal(smbTZToUTCOffsetMinutes('0'), 0);
        assert.equal(smbTZToUTCOffsetMinutes('xyz'), null);
        assert.equal(smbTZToUTCOffsetMinutes(''), null);
        assert.equal(smbTZToUTCOffsetMinutes(undefined), null);
    });

    const readWithTZ = (tz, cb) => {
        readReplyPacket(
            {
                'ENIGMA.MSG': Buffer.concat([
                    Buffer.alloc(BlockSize, 0x20),
                    messageHeader({ confNumber: 1000, timestamp: '03-04-2605:06' }),
                    textBlocks(`@TZ: ${tz}\nHello.`),
                ]),
            },
            (err, messages) => {
                assert.equal(err, null);
                assert.equal(messages.length, 1);
                assert.equal(messages[0].meta.QwkKludge['@TZ'], tz);
                return cb(messages[0].modTimestamp);
            }
        );
    };

    it('reads the header time as the clock time in that zone', done => {
        readWithTZ('412c', ts => {
            assert.equal(ts.format('YYYY-MM-DD HH:mm Z'), '2026-03-04 05:06 -05:00');
            assert.equal(ts.toISOString(), '2026-03-04T10:06:00.000Z');
            done();
        });
    });

    it('with a signed-minutes zone too', done => {
        readWithTZ('fed4', ts => {
            assert.equal(ts.toISOString(), '2026-03-04T10:06:00.000Z');
            done();
        });
    });

    it('east of UTC, with daylight time', done => {
        readWithTZ('903C', ts => {
            assert.equal(ts.format('YYYY-MM-DD HH:mm Z'), '2026-03-04 05:06 +02:00');
            assert.equal(ts.toISOString(), '2026-03-04T03:06:00.000Z');
            done();
        });
    });

    it('a zone that cannot be read leaves the time as it was', done => {
        readWithTZ('nope', ts => {
            assert.equal(ts.format('YYYY-MM-DD HH:mm'), '2026-03-04 05:06');
            done();
        });
    });
});

//
//  HEADERS.DAT has one section per message; Utf8 is one of its keys, and a
//  section need not carry it.
//
describe('QWK import: HEADERS.DAT', () => {
    const withHeaders = (headersDat, text, encoding, cb) => {
        const body = textBlocks(text, encoding);
        readReplyPacket(
            {
                'ENIGMA.MSG': Buffer.concat([
                    Buffer.alloc(BlockSize, 0x20),
                    messageHeader({
                        confNumber: 1000,
                        blocks: 1 + body.length / BlockSize,
                    }),
                    body,
                ]),
                'HEADERS.DAT': headersDat,
            },
            cb
        );
    };

    it('reads a message whose section has no Utf8 key', done => {
        withHeaders(
            '[80]\r\nSender = ANNE\r\n',
            'Plain text.',
            'ascii',
            (err, messages) => {
                assert.equal(err, null);
                assert.equal(messages.length, 1);
                assert.match(messages[0].message, /Plain text\./);
                done();
            }
        );
    });

    it('reads the text as UTF-8 when the section says Utf8 = true', done => {
        withHeaders(
            '[80]\r\nUtf8 = true\r\n',
            'Caf\u00e9 \u2014 ok',
            'utf8',
            (err, messages) => {
                assert.equal(err, null);
                assert.match(messages[0].message, /Caf\u00e9 \u2014 ok/);
                done();
            }
        );
    });
});

//
//  A reply names a conference number and nothing else, so an import has to
//  reproduce the numbering the export used to find its way back to an area.
//
describe('QWK conference numbering', () => {
    let previousConfig;

    afterEach(() => configModule._popTestConfig(previousConfig));

    it('numbers unconfigured areas from 1000', () => {
        previousConfig = configModule._pushTestConfig({});

        const map = buildConferenceMap(['general', 'another_area']);
        assert.equal(map.general, 1000);
        assert.equal(map.another_area, 1001);
    });

    it('uses the conference the sysop pinned, and steps around it', () => {
        previousConfig = configModule._pushTestConfig({
            messageNetworks: {
                qwk: {
                    areas: {
                        another_area: { conference: 1000 },
                    },
                },
            },
        });

        const map = buildConferenceMap(['general', 'another_area']);
        assert.equal(map.another_area, 1000);
        assert.equal(map.general, 1001);
    });

    //  Network mode: an area with no conference configured is not exported
    it('maps only configured areas when not numbering automatically', () => {
        previousConfig = configModule._pushTestConfig({
            messageNetworks: {
                qwk: {
                    areas: {
                        general: { conference: 5 },
                    },
                },
            },
        });

        const map = buildConferenceMap(['general', 'another_area'], {
            autoNumber: false,
        });
        assert.deepEqual(map, { general: 5 });
    });
});
