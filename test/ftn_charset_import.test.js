'use strict';

//
//  FTN import: the character set of a message body (#1298).
//
//  The packet tests here go through the real read path -- Packet.read() on a
//  whole packet, parsePacketMessages(), processMessageBody() -- where the
//  body arrives as binary-parser's plain Array with its closing NUL, not as a
//  ready-made Buffer. Every fixture is synthetic.
//

const { strict: assert } = require('assert');
const iconv = require('iconv-lite');

const loggerModule = require('../core/logger.js');
if (!loggerModule.log) {
    loggerModule.log = { warn() {}, info() {}, debug() {}, trace() {}, error() {} };
}

const { PacketHeader, Packet } = require('../core/ftn_mail_packet.js');
const ftnUtil = require('../core/ftn_util.js');
const { getUtf8Profile, decodeUtf8WithFallback } = require('../core/string_util.js');
const Message = require('../core/message.js');

const SOH = '\x01';
const CR = '\r';
const EOF_MARKER = 0x1a;

const latin1 = s => Buffer.from(s, 'latin1');
const utf8 = s => Buffer.from(s, 'utf8');
const cp437 = s => iconv.encode(s, 'cp437');

//
//  An EchoMail body: AREA line, kludge lines, the text (a Buffer), then tear
//  line, origin, SEEN-BY and PATH -- unless |tail| is false (a NetMail with
//  nothing after its text).
//
function echoBody(kludges, text, { tail = true, area = 'TEST' } = {}) {
    const head =
        (area ? `AREA:${area}${CR}` : '') + kludges.map(k => `${SOH}${k}${CR}`).join('');
    const parts = [latin1(head), text];
    if (tail) {
        parts.push(
            latin1(
                `${CR}--- Test 1.0${CR} * Origin: Test (1:218/701)${CR}SEEN-BY: 218/700 701${CR}${SOH}PATH: 218/701${CR}`
            )
        );
    }
    return Buffer.concat(parts);
}

//  One packed message: fixed header, 20 byte date, names and subject, body, NUL
function packedMessage(body, { subject = 'Test subject' } = {}) {
    const head = Buffer.alloc(14);
    head.writeUInt16LE(2, 0); //  messageType
    head.writeUInt16LE(701, 2); //  orig node
    head.writeUInt16LE(700, 4); //  dest node
    head.writeUInt16LE(218, 6); //  orig net
    head.writeUInt16LE(218, 8); //  dest net
    head.writeUInt16LE(0, 10); //  attributes
    head.writeUInt16LE(0, 12); //  cost

    const date = Buffer.alloc(20);
    date.write('08 Dec 26  12:00:00', 'ascii');

    return Buffer.concat([
        head,
        date,
        latin1(`All\x00Someone\x00${subject}\x00`),
        body,
        Buffer.from([0x00]),
    ]);
}

function packetOf(bodies) {
    const header = new PacketHeader('1:218/701', '1:218/700', '2+');
    return Buffer.concat([
        new Packet().getPacketHeaderBuffer(header),
        ...bodies.map(b => packedMessage(b)),
        Buffer.from([0x00, 0x00]), //  end of messages
    ]);
}

function readPacket(buffer) {
    return new Promise((resolve, reject) => {
        const messages = [];
        new Packet().read(
            buffer,
            (what, data, next) => {
                if ('message' === what) {
                    messages.push(data);
                }
                next(null);
            },
            err => (err ? reject(err) : resolve(messages))
        );
    });
}

async function importBody(body) {
    const [msg] = await readPacket(packetOf([body]));
    assert.ok(msg, 'the message should have been read');
    return msg;
}

async function importText(kludges, text, opts) {
    return importBody(echoBody(kludges, text, opts));
}

const explicitEncoding = msg => msg.meta.System.explicit_encoding;

// -------------------------------------------------------------------------
// string_util: UTF-8 helpers
// -------------------------------------------------------------------------

describe('string_util — UTF-8 profile and decoding with a fallback (#1298)', () => {
    it('counts well-formed sequences and ill-formed bytes', () => {
        assert.deepEqual(getUtf8Profile(utf8('plain')), {
            highBytes: 0,
            sequences: 0,
            illFormed: 0,
        });
        assert.deepEqual(getUtf8Profile(utf8('café ’')), {
            highBytes: 5,
            sequences: 2,
            illFormed: 0,
        });
        //  CP437 "─┐" happens to be well-formed; "──" is not
        assert.deepEqual(getUtf8Profile(Buffer.from([0xc4, 0xbf, 0xc4, 0xc4])), {
            highBytes: 4,
            sequences: 1,
            illFormed: 2,
        });
    });

    it('rejects overlong forms, surrogates and code points past U+10FFFF', () => {
        for (const bytes of [
            [0xc0, 0xaf], //  overlong '/'
            [0xe0, 0x80, 0xaf], //  overlong
            [0xed, 0xa0, 0x80], //  U+D800
            [0xf4, 0x90, 0x80, 0x80], //  U+110000
            [0xe2, 0x82], //  cut short
        ]) {
            const p = getUtf8Profile(Buffer.from(bytes));
            assert.equal(p.sequences, 0, Buffer.from(bytes).toString('hex'));
            assert.equal(p.illFormed, p.highBytes, Buffer.from(bytes).toString('hex'));
        }
    });

    it('decodes stray bytes in the fallback encoding, the rest as UTF-8', () => {
        const buf = Buffer.concat([
            utf8('a’b'),
            Buffer.from([0x82]),
            utf8('c'),
            Buffer.from([0xe2, 0x95]),
        ]);
        assert.equal(decodeUtf8WithFallback(buf, 'cp437'), 'a’béc' + 'Γò');
        assert.equal(
            decodeUtf8WithFallback(buf, 'cp850'),
            'a’b' +
                iconv.decode(Buffer.from([0x82]), 'cp850') +
                'c' +
                iconv.decode(Buffer.from([0xe2, 0x95]), 'cp850')
        );
    });
});

// -------------------------------------------------------------------------
// ftn_util: the CHRS table and the decision
// -------------------------------------------------------------------------

describe('ftn_util — CHRS identifiers (#1298)', () => {
    const IDENTIFIERS = [
        'ASCII',
        'DUTCH',
        'FINNISH',
        'FRENCH',
        'CANADIAN',
        'GERMAN',
        'ITALIAN',
        'NORWEIG',
        'PORTU',
        'SPANISH',
        'SWEDISH',
        'SWISS',
        'UK',
        'ISO-10',
        'CP437',
        'CP850',
        'CP852',
        'CP866',
        'CP848',
        'CP1250',
        'CP1251',
        'CP1252',
        'CP10000',
        'LATIN-1',
        'LATIN-2',
        'LATIN-5',
        'LATIN-9',
        'UTF-8',
        'UTF8',
        'IBMPC',
        '+7_FIDO',
        '+7',
        'MAC',
    ];

    it('maps every identifier in the table to an encoding that can be decoded', () => {
        for (const id of IDENTIFIERS) {
            const enc = ftnUtil.getEncodingFromCharacterSetIdentifier(`${id} 2`);
            assert.ok(enc, `${id} should map to an encoding`);
            assert.ok(iconv.encodingExists(enc), `${id} -> ${enc} should be decodable`);
        }
    });

    it('reads IBMPC as CP437, as GoldED and Mystic write it', () => {
        assert.equal(ftnUtil.getEncodingFromCharacterSetIdentifier('IBMPC 2'), 'cp437');
    });

    it('reads SPANISH as the 7-bit ISO-646 set it is', () => {
        assert.equal(ftnUtil.getEncodingFromCharacterSetIdentifier('SPANISH 1'), 'ascii');
    });

    it('takes the identifier with or without a level, in any case', () => {
        for (const v of ['UTF-8 4', 'UTF-8', 'utf-8 4', 'UTF8', 'utf8 4']) {
            assert.equal(ftnUtil.getEncodingFromCharacterSetIdentifier(v), 'utf8', v);
        }
        assert.equal(
            ftnUtil.getEncodingFromCharacterSetIdentifier('latin-1 2'),
            'iso-8859-1'
        );
        assert.equal(
            ftnUtil.getEncodingFromCharacterSetIdentifier('KOI8-R 2'),
            undefined
        );
    });

    it('writes the FTS-5003 identifier for every code page it can decode', () => {
        const expected = {
            cp437: 'CP437 2',
            cp850: 'CP850 2',
            cp852: 'CP852 2',
            cp866: 'CP866 2',
            cp1250: 'CP1250 2',
            cp1251: 'CP1251 2',
            cp1252: 'CP1252 2',
            cp1125: 'CP848 2',
            macroman: 'CP10000 2',
            'iso-8859-1': 'LATIN-1 2',
            'iso-8859-2': 'LATIN-2 2',
            'iso-8859-9': 'LATIN-5 2',
            'iso-8859-15': 'LATIN-9 2',
            utf8: 'UTF-8 4',
            ascii: 'ASCII 1',
        };
        for (const [enc, chrs] of Object.entries(expected)) {
            assert.equal(ftnUtil.getCharacterSetIdentifierByEncoding(enc), chrs, enc);
            //  and back again
            assert.equal(
                ftnUtil.getEncodingFromCharacterSetIdentifier(chrs),
                'macroman' === enc ? 'macroman' : enc,
                chrs
            );
        }
    });
});

describe('ftn_util — getMessageBodyEncoding() (#1298)', () => {
    const decide = (bytes, chrs) =>
        ftnUtil.getMessageBodyEncoding(Buffer.from(bytes), chrs);

    it('a body without high bytes keeps its declaration, CP437 without one', () => {
        assert.deepEqual(decide(latin1('hello'), 'LATIN-1 2'), {
            encoding: 'iso-8859-1',
            declared: 'iso-8859-1',
            reason: 'ascii',
        });
        assert.equal(decide(latin1('hello')).encoding, 'cp437');
        assert.equal(decide(latin1('hello'), 'UTF-8 4').encoding, 'utf8');
    });

    it('valid UTF-8 is UTF-8, whatever was declared', () => {
        for (const chrs of [
            undefined,
            'CP437 2',
            'IBMPC 2',
            'ASCII 1',
            'CP850 2',
            'LATIN-1 2',
            'CP866 2',
        ]) {
            const c = decide(utf8('naïve ’quote’'), chrs);
            assert.equal(c.encoding, 'utf8', String(chrs));
            assert.equal(c.reason, 'utf8', String(chrs));
            assert.equal(c.fallback, undefined);
        }
        assert.equal(decide(utf8('naïve'), 'UTF-8 4').reason, 'declared');
    });

    it('nearly all UTF-8: UTF-8 with the declared legacy code page for stray bytes', () => {
        //  20 sequences, and a cut one: two stray bytes
        const body = Buffer.concat([utf8('═'.repeat(20)), Buffer.from([0xe2, 0x95])]);
        assert.deepEqual(decide(body), {
            encoding: 'utf8',
            declared: undefined,
            reason: 'mostly-utf8',
            fallback: 'cp437',
        });
        assert.equal(decide(body, 'CP850 2').fallback, 'cp850');
        assert.equal(decide(body, 'UTF-8 4').fallback, 'cp437');
    });

    it('too few sequences, or too many stray bytes, is not "nearly all UTF-8"', () => {
        //  7 sequences and a stray byte
        assert.equal(
            decide(Buffer.concat([utf8('’'.repeat(7)), Buffer.from([0x82])])).encoding,
            'cp437'
        );
        //  8 sequences and 2 stray bytes: 80%
        assert.equal(
            decide(Buffer.concat([utf8('’'.repeat(8)), Buffer.from([0x82, 0x82])]))
                .encoding,
            'cp437'
        );
    });

    it('declared UTF-8 that is not falls back to CP437', () => {
        const c = decide(cp437('╔══╗ ■'), 'UTF-8 4');
        assert.equal(c.encoding, 'cp437');
        assert.equal(c.reason, 'declared-utf8-invalid');
    });

    it('a 7-bit declaration on a body with high bytes counts as none', () => {
        for (const chrs of ['ASCII 1', 'SWEDISH 1', 'UK 1']) {
            const c = decide(cp437('Hé'), chrs);
            assert.equal(c.encoding, 'cp437', chrs);
            assert.equal(c.reason, 'default', chrs);
        }
    });

    it('an unknown declaration counts as none', () => {
        const c = decide(latin1('caf\xe9'), 'KOI8-R 2');
        assert.equal(c.encoding, 'cp437');
        assert.equal(c.declared, undefined);
    });

    it('the first of several declarations counts', () => {
        assert.equal(
            decide(latin1('caf\xe9'), ['LATIN-1 2', 'CP866 2']).encoding,
            'iso-8859-1'
        );
        assert.equal(
            decide(latin1('caf\xe9'), ['KOI8-R 2', 'LATIN-1 2']).encoding,
            'cp437'
        );
    });

    it('CP437 art declared in a code page without box drawing is CP437', () => {
        const art = cp437('┌───┐');
        for (const chrs of [
            'LATIN-1 2',
            'LATIN-2 2',
            'LATIN-9 2',
            'CP1252 2',
            'CP10000 2',
        ]) {
            const c = decide(art, chrs);
            assert.equal(c.encoding, 'cp437', chrs);
            assert.equal(c.reason, 'cp437-art', chrs);
        }
        //  code pages that draw these boxes where CP437 does keep their declaration
        assert.equal(decide(art, 'CP866 2').encoding, 'cp866');
        assert.equal(decide(art, 'CP850 2').encoding, 'cp850');
        assert.equal(decide(art, 'CP852 2').encoding, 'cp852');
        //  nor does CP1251, whose capitals are there
        assert.equal(decide(art, 'CP1251 2').encoding, 'cp1251');
        //  two in a row is not a run
        assert.equal(
            decide(latin1('\xc4\xc4 und \xdf'), 'LATIN-1 2').encoding,
            'iso-8859-1'
        );
    });

    it('CP437 art with a few pairs that look like UTF-8 stays CP437', () => {
        //  "─┐" (C4 BF) and "├│" (C3 B3) are well-formed UTF-8 on their own
        const art = cp437('╔══════╗\r║ ─┐ ├│ ║\r╚══════╝');
        const c = decide(art);
        assert.equal(c.encoding, 'cp437');
        assert.equal(c.reason, 'default');
    });

    it('decodeMessageBody() follows the choice', () => {
        const body = Buffer.concat([utf8('’'.repeat(9)), Buffer.from([0x82])]);
        assert.equal(ftnUtil.decodeMessageBody(body, decide(body)), '’'.repeat(9) + 'é');
        assert.equal(
            ftnUtil.decodeMessageBody(latin1('caf\xe9'), { encoding: 'iso-8859-1' }),
            'café'
        );
    });
});

// -------------------------------------------------------------------------
// Import: CHRS through the real packet path
// -------------------------------------------------------------------------

describe('FTN import — the CHRS kludge (#1298)', () => {
    //  bytes that are not UTF-8 and read differently in every code page below
    const LEGACY_BYTES = Buffer.from([0x41, 0xe9, 0x20, 0xa4, 0x20, 0xf1, 0x20, 0x8e]);

    it('decodes a body declared CHRS: UTF-8 4 as UTF-8', async () => {
        const msg = await importText(['CHRS: UTF-8 4'], utf8('café, it’s'));
        assert.equal(msg.message, 'café, it’s');
        assert.equal(msg.meta.FtnKludge.CHRS, 'UTF-8 4');
        assert.equal(explicitEncoding(msg), undefined);
    });

    for (const [chrs, enc] of [
        ['CP437 2', 'cp437'],
        ['CP850 2', 'cp850'],
        ['CP852 2', 'cp852'],
        ['CP866 2', 'cp866'],
        ['CP848 2', 'cp1125'],
        ['CP1250 2', 'cp1250'],
        ['CP1251 2', 'cp1251'],
        ['CP1252 2', 'cp1252'],
        ['CP10000 2', 'macroman'],
        ['LATIN-1 2', 'iso-8859-1'],
        ['LATIN-2 2', 'iso-8859-2'],
        ['LATIN-5 2', 'iso-8859-9'],
        ['LATIN-9 2', 'iso-8859-15'],
        ['IBMPC 2', 'cp437'],
        ['+7_FIDO 2', 'cp866'],
        ['MAC 2', 'macroman'],
    ]) {
        it(`decodes a body declared CHRS: ${chrs} as ${enc}`, async () => {
            //  0x8E is a control code in ISO-8859-x (see the C1 tests)
            const bytes = enc.startsWith('iso-8859-')
                ? LEGACY_BYTES.subarray(0, LEGACY_BYTES.length - 2)
                : LEGACY_BYTES;
            const msg = await importText([`CHRS: ${chrs}`], bytes);
            let expected = iconv.decode(bytes, enc);
            if ('cp437' === enc || 'cp850' === enc) {
                expected = expected.replace(/\xec/g, '');
            }
            assert.equal(msg.message, expected);
            assert.equal(explicitEncoding(msg), undefined);
        });
    }

    for (const line of [
        'CHRS:LATIN-1 2',
        'chrs: latin-1 2',
        'CHRS: LATIN-1',
        'CHRS: LATIN-1 2   ',
        'CHRS :  LATIN-1 2',
    ]) {
        it(`reads the kludge written as "${line}"`, async () => {
            const msg = await importText([line], latin1('caf\xe9'));
            assert.equal(msg.message, 'café');
        });
    }

    it('reads CHRS on any kludge line, not only the first', async () => {
        const msg = await importText(
            [
                'MSGID: 1:218/701 12345678',
                'PID: Test 1.0',
                'TZUTC: 0100',
                'CHRS: LATIN-1 2',
            ],
            latin1('caf\xe9')
        );
        assert.equal(msg.message, 'café');
    });

    it('reads a CHRS line at the very end of the body, with no CR after it', async () => {
        const body = Buffer.concat([
            latin1(`AREA:TEST${CR}`),
            latin1('caf\xe9'),
            latin1(`${CR}${SOH}CHRS: LATIN-1 2`),
        ]);
        const msg = await importBody(body);
        assert.equal(msg.message, 'café');
    });

    it('goes by the first of two CHRS lines, the one that is stored', async () => {
        const msg = await importText(
            ['CHRS: LATIN-1 2', 'CHRS: CP866 2'],
            latin1('caf\xe9')
        );
        assert.equal(msg.message, 'café');
        assert.equal(msg.meta.FtnKludge.CHRS, 'LATIN-1 2');
    });

    it('reads CHARSET, the older name, when there is no CHRS', async () => {
        const msg = await importText(['CHARSET: LATIN-1'], latin1('caf\xe9'));
        assert.equal(msg.message, 'café');
        //  export reads CHRS only, so it is told
        assert.equal(explicitEncoding(msg), 'iso-8859-1');
    });

    it('decodes CP437 for an unknown CHRS, as it always has', async () => {
        const msg = await importText(['CHRS: KOI8-R 2'], latin1('caf\xe9'));
        assert.equal(msg.message, iconv.decode(latin1('caf\xe9'), 'cp437'));
    });

    it('decodes CP437 for a 7-bit declaration on a body with high bytes', async () => {
        const msg = await importText(['CHRS: ASCII 1'], cp437('Héllo ░▒▓'));
        assert.equal(msg.message, 'Héllo ░▒▓');
        //  export would otherwise write it as ASCII
        assert.equal(explicitEncoding(msg), 'cp437');
    });
});

// -------------------------------------------------------------------------
// Import: the CODEPAGE kludge that refines CHRS: IBMPC (FTS-5003)
// -------------------------------------------------------------------------

describe('FTN import — CODEPAGE with CHRS: IBMPC (#1307)', () => {
    const russian = 'Привет, мир';

    it('decodes in the code page CODEPAGE names, and records it', async () => {
        const msg = await importText(
            ['CHRS: IBMPC 2', 'CODEPAGE: 866'],
            iconv.encode(russian, 'cp866')
        );
        assert.equal(msg.message, russian);
        assert.equal(explicitEncoding(msg), 'cp866');
    });

    it('takes CODEPAGE before or after CHRS, with or without a CP prefix', async () => {
        const msg = await importText(
            ['CODEPAGE: CP866', 'CHRS: IBMPC 2'],
            iconv.encode(russian, 'cp866')
        );
        assert.equal(msg.message, russian);
    });

    it('records UTF-8 for a code page FTS-5003 has no name for', async () => {
        const greek = 'Καλημέρα';
        const msg = await importText(
            ['CHRS: IBMPC 2', 'CODEPAGE: 737'],
            iconv.encode(greek, 'cp737')
        );
        assert.equal(msg.message, greek);
        assert.equal(explicitEncoding(msg), 'utf8');
    });

    it('records nothing when CODEPAGE says 437', async () => {
        const msg = await importText(['CHRS: IBMPC 2', 'CODEPAGE: 437'], cp437('Héllo'));
        assert.equal(msg.message, 'Héllo');
        assert.equal(explicitEncoding(msg), undefined);
    });

    it('keeps CP437 for a CODEPAGE that is unknown', async () => {
        const msg = await importText(
            ['CHRS: IBMPC 2', 'CODEPAGE: 99999'],
            cp437('Héllo')
        );
        assert.equal(msg.message, 'Héllo');
        assert.equal(explicitEncoding(msg), undefined);
    });

    it('does not override a CHRS that names its own code page', async () => {
        const msg = await importText(['CHRS: CP437 2', 'CODEPAGE: 866'], cp437('Héllo'));
        assert.equal(msg.message, 'Héllo');
    });
});

// -------------------------------------------------------------------------
// Import: declarations that do not match the text
// -------------------------------------------------------------------------

describe('FTN import — mailers that declare one thing and send another (#1298)', () => {
    const TEXT = 'naïve “quotes” – 25°C ½';

    for (const chrs of ['CP437 2', 'IBMPC 2', 'ASCII 1', 'CP850 2', 'LATIN-1 2']) {
        it(`decodes UTF-8 declared as ${chrs} as UTF-8, and records it`, async () => {
            const msg = await importText([`CHRS: ${chrs}`], utf8(TEXT));
            assert.equal(msg.message, TEXT);
            assert.equal(msg.meta.FtnKludge.CHRS, chrs);
            assert.equal(explicitEncoding(msg), 'utf8');
        });
    }

    it('decodes UTF-8 with no CHRS at all as UTF-8, and records it', async () => {
        const msg = await importText(['MSGID: 1:218/701 1'], utf8(TEXT));
        assert.equal(msg.message, TEXT);
        assert.equal(explicitEncoding(msg), 'utf8');
    });

    it('decodes CP437 art declared UTF-8 (older Synchronet) as CP437, and records it', async () => {
        const art = cp437(' ■ Synchronet ■ Test BBS\r┌──────┐\r│ ▄▀▄▀ │\r└──────┘');
        const msg = await importText(['CHRS: UTF-8 4'], art);
        assert.equal(
            msg.message,
            ' ■ Synchronet ■ Test BBS\n┌──────┐\n│ ▄▀▄▀ │\n└──────┘'
        );
        assert.equal(explicitEncoding(msg), 'cp437');
    });

    it('keeps the CP437 reading of Latin-1 declared UTF-8: it cannot be told apart', async () => {
        const msg = await importText(['CHRS: UTF-8 4'], latin1('escribi\xf3:'));
        assert.equal(msg.message, iconv.decode(latin1('escribi\xf3:'), 'cp437'));
        assert.equal(explicitEncoding(msg), 'cp437');
    });

    it('decodes CP437 art declared LATIN-1 as CP437 (box drawing runs), and records it', async () => {
        const art = cp437('┌───┐\r│ ∙ │\r└───┘');
        const msg = await importText(['CHRS: LATIN-1 2'], art);
        assert.equal(msg.message, '┌───┐\n│ ∙ │\n└───┘');
        assert.equal(explicitEncoding(msg), 'cp437');
    });

    it('decodes text that is nearly all UTF-8 (sequences cut at a line wrap) as UTF-8', async () => {
        //  each line ends in the first two bytes of a "═" cut off by the wrap
        const line = Buffer.concat([
            utf8('╔' + '═'.repeat(19)),
            Buffer.from([0xe2, 0x95]),
        ]);
        const body = Buffer.concat([
            line,
            latin1(CR),
            utf8('║ text ║'),
            latin1(CR),
            line,
        ]);
        const msg = await importText([], body);
        const cut = iconv.decode(Buffer.from([0xe2, 0x95]), 'cp437');
        assert.equal(
            msg.message,
            `╔${'═'.repeat(19)}${cut}\n║ text ║\n╔${'═'.repeat(19)}${cut}`
        );
        assert.equal(explicitEncoding(msg), 'utf8');
    });

    it('keeps CP437 art that holds a few UTF-8-looking pairs as CP437', async () => {
        const art = '╔══════╗\r║ ─┐ ├│ ║\r╚══════╝';
        const msg = await importText([], cp437(art));
        assert.equal(msg.message, art.replace(/\r/g, '\n'));
        assert.equal(explicitEncoding(msg), undefined);
    });

    it('keeps ANSI art in CP437 as it was', async () => {
        const art = '\x1b[1;34m▄▄▄\x1b[0m░▒▓\x1b[2J██';
        const msg = await importText([], cp437(art));
        assert.equal(msg.message, art);
        assert.equal(explicitEncoding(msg), undefined);
    });

    it('decodes ANSI with UTF-8 text as UTF-8', async () => {
        const art = '\x1b[1;34m▄▄▄\x1b[0m “hi”';
        const msg = await importText([], utf8(art));
        assert.equal(msg.message, art);
    });

    it('decodes a body with no CHRS that is not UTF-8 as CP437, as it always has', async () => {
        for (const bytes of [
            latin1('caf\xe9 na\xefve'),
            iconv.encode('Привет', 'cp866'),
        ]) {
            const msg = await importText([], bytes);
            assert.equal(msg.message, iconv.decode(bytes, 'cp437'));
            assert.equal(explicitEncoding(msg), undefined);
        }
    });

    it('records nothing for a correctly declared body or one without high bytes', async () => {
        for (const [kludges, text] of [
            [['CHRS: CP437 2'], cp437('░▒▓ é')],
            [['CHRS: LATIN-1 2'], latin1('caf\xe9')],
            [['CHRS: UTF-8 4'], utf8('café')],
            [['CHRS: UTF-8 4'], latin1('plain')],
            [['CHRS: LATIN-1 2'], latin1('plain')],
            [[], latin1('plain')],
        ]) {
            const msg = await importText(kludges, text);
            assert.equal(explicitEncoding(msg), undefined, kludges.join());
        }
    });
});

// -------------------------------------------------------------------------
// Import: soft carriage returns
// -------------------------------------------------------------------------

describe('FTN import — 0x8D and "ì" (#1298)', () => {
    it('drops the soft CR (0x8D) in CP437 text, as it always has', async () => {
        const msg = await importText(['CHRS: CP437 2'], Buffer.from([0x61, 0x8d, 0x62]));
        assert.equal(msg.message, 'ab');
    });

    it('drops the soft CR in CP850 text', async () => {
        const msg = await importText(
            ['CHRS: CP850 2'],
            Buffer.from([0x61, 0x8d, 0x62, 0x82])
        );
        assert.equal(msg.message, 'abé');
    });

    it('keeps 0x8D in CP866 text, where it is the letter "Н"', async () => {
        const msg = await importText(
            ['CHRS: CP866 2'],
            iconv.encode('Нет Ноль', 'cp866')
        );
        assert.equal(msg.message, 'Нет Ноль');
    });

    it('keeps "ì" in Latin-1 text', async () => {
        const msg = await importText(['CHRS: LATIN-1 2'], latin1('cos\xec'));
        assert.equal(msg.message, 'così');
    });

    it('keeps "ì" in UTF-8 text', async () => {
        const msg = await importText(['CHRS: UTF-8 4'], utf8('così, più'));
        assert.equal(msg.message, 'così, più');
    });

    it('keeps UTF-8 characters with a 0x8D byte in them', async () => {
        //  "č" is C4 8D, "э" is D1 8D
        const msg = await importText([], utf8('čaj э'));
        assert.equal(msg.message, 'čaj э');
    });
});

// -------------------------------------------------------------------------
// Import: SAUCE
// -------------------------------------------------------------------------

describe('FTN import — SAUCE trailers (#1298)', () => {
    //  A SAUCE record with no NUL byte in it, so that it can travel whole. A
    //  comment count of zero is a NUL, so a whole one always has comments.
    function sauceRecord(commentLines = 1) {
        const rec = Buffer.alloc(128, 0x20);
        rec.write('SAUCE00', 0, 'latin1');
        rec.write('Test Art', 7, 'latin1');
        rec.write('Artist', 42, 'latin1');
        rec.write('Group', 62, 'latin1');
        rec.write('20261208', 82, 'latin1');
        rec.writeUInt32LE(0x01010101, 90); //  FileSize
        rec[94] = 1; //  DataType: character
        rec[95] = 1; //  FileType: ANSi
        rec.writeUInt16LE(0x0101, 96); //  TInfo1
        rec.writeUInt16LE(0x0119, 98); //  TInfo2: height
        rec.writeUInt16LE(0x0101, 100);
        rec.writeUInt16LE(0x0101, 102);
        rec[104] = commentLines;
        rec[105] = 1; //  TFlags: iCE colour
        return rec;
    }

    function comntBlock(lines) {
        return Buffer.concat([latin1('COMNT'), Buffer.alloc(64 * lines, 0x43)]);
    }

    const ART = cp437('\x1b[0;1m▄▀▄ art ▀▄▀\x1b[0m');
    const eof = Buffer.from([EOF_MARKER]);

    it('cuts a whole SAUCE record and keeps the tear line and origin after it', async () => {
        const msg = await importText(
            [],
            Buffer.concat([ART, eof, comntBlock(1), sauceRecord()])
        );
        assert.equal(msg.message, '\x1b[0;1m▄▀▄ art ▀▄▀\x1b[0m');
        assert.equal(msg.meta.FtnProperty.ftn_tear_line, '--- Test 1.0');
        assert.equal(msg.meta.FtnProperty.ftn_origin, ' * Origin: Test (1:218/701)');
    });

    it('cuts a SAUCE record with a COMNT block of several lines', async () => {
        const msg = await importText(
            [],
            Buffer.concat([ART, eof, comntBlock(3), sauceRecord(3)])
        );
        assert.equal(msg.message, '\x1b[0;1m▄▀▄ art ▀▄▀\x1b[0m');
    });

    it('cuts a record cut short at its first NUL, the form packets carry', async () => {
        //  everything from FileSize on is lost when the record's first NUL
        //  ends it; the mailer goes on with the next line
        const cutRecord = sauceRecord().subarray(0, 90);
        const msg = await importText([], Buffer.concat([ART, eof, cutRecord]));
        assert.equal(msg.message, '\x1b[0;1m▄▀▄ art ▀▄▀\x1b[0m');
        assert.equal(msg.meta.FtnProperty.ftn_tear_line, '--- Test 1.0');
    });

    it('cuts a short record with a COMNT block in front of it', async () => {
        const msg = await importText(
            [],
            Buffer.concat([ART, eof, comntBlock(2), sauceRecord(2).subarray(0, 60)])
        );
        assert.equal(msg.message, '\x1b[0;1m▄▀▄ art ▀▄▀\x1b[0m');
    });

    it('keeps text that follows a trailer', async () => {
        const second = cp437('\x1b[1;31m▓▓ more art ▓▓');
        const msg = await importText(
            [],
            Buffer.concat([
                ART,
                eof,
                sauceRecord().subarray(0, 90),
                latin1(CR),
                second,
                eof,
                comntBlock(1),
                sauceRecord(),
            ])
        );
        assert.equal(
            msg.message,
            '\x1b[0;1m▄▀▄ art ▀▄▀\x1b[0m\n\x1b[1;31m▓▓ more art ▓▓'
        );
    });

    it('keeps a 0x1A with no SAUCE after it, as it always has', async () => {
        const msg = await importText([], Buffer.concat([ART, eof]));
        assert.equal(msg.message, '\x1b[0;1m▄▀▄ art ▀▄▀\x1b[0m\x1a');
    });

    it('keeps "SAUCE00" written in the text', async () => {
        const msg = await importText(
            [],
            latin1('Look for SAUCE00 at the end of the file.')
        );
        assert.equal(msg.message, 'Look for SAUCE00 at the end of the file.');
    });

    //
    //  "SAUCE00" followed, at the offset of a record's DataType (94), by a
    //  kludge's ^A -- a valid DataType -- and enough bytes for a whole record
    //  after it. Only a lead-in (the EOF marker, or it and a COMNT block)
    //  makes it a trailer; without one, nothing may be cut.
    //
    const DATA_TYPE_OFFSET = 94;
    const TAIL = `${CR}--- Test 1.0${CR} * Origin: Test (1:218/701)${CR}SEEN-BY: 218/700 701${CR}`;
    const LONG_PATH = `${SOH}PATH: 218/701 218/702 218/703 218/704 218/705 218/706${CR}`;

    //  |head| + filler + |tail| + |kludges|, the first kludge's ^A at the
    //  DataType offset from the "SAUCE00" in |head|
    function withKludgeAtDataType(head, tail, kludges) {
        const fill =
            DATA_TYPE_OFFSET - (head.length - head.indexOf('SAUCE00')) - tail.length;
        assert.ok(fill >= 0);
        const body = latin1(head + 'x'.repeat(fill) + tail + kludges);
        const at = body.indexOf('SAUCE00');
        assert.equal(body[at + DATA_TYPE_OFFSET], 0x01);
        assert.ok(body.length >= at + 128, 'room for a whole record');
        return { body, fill };
    }

    it('keeps the end of an EchoMail that mentions SAUCE00 before a kludge', async () => {
        const head = `AREA:TEST${CR}${SOH}MSGID: 1:218/701 abcdef02${CR}It starts with SAUCE00 `;
        const { body, fill } = withKludgeAtDataType(head, TAIL, LONG_PATH);
        const msg = await importBody(body);
        assert.equal(msg.message, `It starts with SAUCE00 ${'x'.repeat(fill)}`);
        assert.equal(msg.meta.FtnProperty.ftn_tear_line, '--- Test 1.0');
        assert.equal(msg.meta.FtnProperty.ftn_origin, ' * Origin: Test (1:218/701)');
        assert.deepEqual(msg.meta.FtnProperty.ftn_seen_by, ['218/700 701']);
        assert.deepEqual(msg.meta.FtnKludge.PATH, [LONG_PATH.slice(7, -1)]);
        assert.equal(msg.meta.FtnKludge.MSGID, '1:218/701 abcdef02');
    });

    it('keeps the Via lines of a NetMail that mentions SAUCE00 near its end', async () => {
        const via = [
            'Via 1:218/701 @20261208.120000.UTC Test 1.0',
            'Via 1:218/700 @20261208.120100.UTC Test 1.0',
        ];
        const head = `${SOH}INTL 1:218/700 1:218/701${CR}Look for SAUCE00 `;
        const { body, fill } = withKludgeAtDataType(
            head,
            `${CR}${CR}Thanks${CR}`,
            via.map(v => `${SOH}${v}${CR}`).join('')
        );
        const msg = await importBody(body);
        assert.equal(msg.message, `Look for SAUCE00 ${'x'.repeat(fill)}\n\nThanks\n`);
        assert.deepEqual(
            msg.meta.FtnKludge.Via,
            via.map(v => v.slice(4))
        );
    });

    it('cuts a record cut short behind the EOF marker to its line, whatever follows', async () => {
        //  behind a lead-in, but the comment count of a whole record cannot
        //  match: cut to the end of the line, the tail kept
        const { body } = withKludgeAtDataType(
            `${String.fromCharCode(EOF_MARKER)}SAUCE00Test Art`,
            TAIL,
            LONG_PATH
        );
        const msg = await importText([], Buffer.concat([ART, body]), { tail: false });
        assert.equal(msg.message, '\x1b[0;1m▄▀▄ art ▀▄▀\x1b[0m');
        assert.equal(msg.meta.FtnProperty.ftn_tear_line, '--- Test 1.0');
        assert.equal(msg.meta.FtnProperty.ftn_origin, ' * Origin: Test (1:218/701)');
        assert.deepEqual(msg.meta.FtnKludge.PATH, [LONG_PATH.slice(7, -1)]);
        assert.equal(msg.sauce, undefined);
    });

    it('decodes UTF-8 art by its text, the record left out', async () => {
        //  the record's own high bytes would otherwise make the body invalid UTF-8
        const rec = sauceRecord();
        rec.writeUInt32LE(0xa1b2c3d4, 90);
        const msg = await importText(
            [],
            Buffer.concat([utf8('▄▀▄ “art”'), eof, comntBlock(1), rec])
        );
        assert.equal(msg.message, '▄▀▄ “art”');
    });
});

// -------------------------------------------------------------------------
// Import: how the body ends
// -------------------------------------------------------------------------

describe('FTN import — body terminators (#1298)', () => {
    it('leaves the closing NUL out of a NetMail text with nothing after it', async () => {
        const msg = await importText([], latin1(`Hello${CR}World${CR}`), {
            tail: false,
            area: null,
        });
        assert.equal(msg.message, 'Hello\nWorld\n');
    });

    it('keeps the last line of a body with no CR before the NUL', async () => {
        const msg = await importText([], latin1('Hello'), { tail: false, area: null });
        assert.equal(msg.message, 'Hello');
    });

    it('reads an empty body', async () => {
        const msg = await importBody(Buffer.alloc(0));
        assert.equal(msg.message, '');
    });

    it('reads a body of kludges alone', async () => {
        const msg = await importBody(
            latin1(`${SOH}MSGID: 1:218/701 1${CR}${SOH}CHRS: UTF-8 4${CR}`)
        );
        assert.equal(msg.message, '');
        assert.equal(msg.meta.FtnKludge.MSGID, '1:218/701 1');
    });

    it('reads CR LF line ends as CR', async () => {
        const cr = await importText([], utf8('One’\rTwo'));
        const crlf = await importText([], utf8('One’\r\nTwo'));
        assert.equal(cr.message, 'One’\nTwo');
        assert.equal(crlf.message, cr.message);
    });

    it('reads several messages from one packet, each in its own encoding', async () => {
        const msgs = await readPacket(
            packetOf([
                echoBody(['CHRS: LATIN-1 2'], latin1('caf\xe9')),
                echoBody([], utf8('café')),
                echoBody(['CHRS: CP437 2'], cp437('café ░')),
            ])
        );
        assert.deepEqual(
            msgs.map(m => m.message),
            ['café', 'café', 'café ░']
        );
    });
});

// -------------------------------------------------------------------------
// Message UUIDs
// -------------------------------------------------------------------------

describe('FTN import — message UUIDs that must not change (#1298)', () => {
    //  captured from the import as it was before #1298
    const uuidOf = msg =>
        Message.createMessageUUID('TEST', msg.modTimestamp, msg.subject, msg.message);

    it('an ASCII body keeps its UUID', async () => {
        const msg = await importText(
            ['MSGID: 1:218/701 abcdef01', 'CHRS: UTF-8 4'],
            latin1(`Plain text.${CR}Second line.`)
        );
        assert.equal(uuidOf(msg), 'ee630aa8-f990-576b-a817-821110d98290');
    });

    it('a CP437 body declared CP437 keeps its UUID', async () => {
        const msg = await importText(['CHRS: CP437 2'], cp437('Box ░▒▓ ─┐ café ■'));
        assert.equal(uuidOf(msg), '7db898fe-1951-5fe3-8031-518221064ae4');
    });

    it('a CP437 body with no CHRS keeps its UUID', async () => {
        const msg = await importText([], cp437('╔═╗ art ║ ü'));
        assert.equal(uuidOf(msg), '6e7cadad-93dc-5451-8766-7082061bbb82');
    });

    //  The one that does change: a NetMail with nothing after its text kept
    //  the body's closing NUL at its end (see "body terminators" above). The
    //  same NetMail tossed again no longer matches by UUID; by MSGID it does.
    it('a NetMail with nothing after its text gets the UUID of its text without the NUL', async () => {
        const msg = await importText(
            ['MSGID: 1:218/701 abcdef03'],
            latin1(`Hello${CR}World${CR}`),
            { tail: false, area: null }
        );
        assert.equal(msg.message, 'Hello\nWorld\n');
        assert.equal(uuidOf(msg), '5e6f2cc1-fedf-5cbb-9070-4622adba0e53');
    });
});

// -------------------------------------------------------------------------
// Export reads what import recorded
// -------------------------------------------------------------------------

describe('FTN import — QWK export of an imported message (#1298)', () => {
    it('writes UTF-8 for a message that arrived UTF-8 under a CP437 declaration', async () => {
        const { QWKPacketWriter } = require('../core/qwk_mail_packet.js');
        const msg = await importText(['CHRS: CP437 2'], utf8('it’s “fine”'));
        const writer = new QWKPacketWriter();
        assert.equal(writer._getEncoding(msg), 'utf8');
    });

    it('writes CP437 for CP437 art that arrived declared UTF-8', async () => {
        const { QWKPacketWriter } = require('../core/qwk_mail_packet.js');
        const msg = await importText(['CHRS: UTF-8 4'], cp437('■ ┌──┐'));
        const writer = new QWKPacketWriter();
        assert.equal(writer._getEncoding(msg), 'cp437');
    });
});

// -------------------------------------------------------------------------
// Thin evidence: a short legacy body that happens to be valid UTF-8
// -------------------------------------------------------------------------

describe('FTN import — a few UTF-8-looking bytes are not enough (#1298)', () => {
    //  Before #1298 every body was read as CP437. Where the bytes say little,
    //  that (or the declared code page) still wins.
    for (const [name, kludges, text, encoding] of [
        [
            'CP437 blocks "█▓" declared CP437',
            ['CHRS: CP437 2'],
            cp437('Cool █▓ logo'),
            'cp437',
        ],
        ['a CP437 corner "─┐" with no CHRS', [], cp437('see you ─┐'), 'cp437'],
        ['CP437 corners "╔╗" and "╚╝" with no CHRS', [], cp437(`╔╗${CR}╚╝`), 'cp437'],
        ['CP437 blocks and shades with no CHRS', [], cp437('█░█░█▒▄▓'), 'cp437'],
        ['CP437 shades declared IBMPC', ['CHRS: IBMPC 2'], cp437('▌░ menu ▌░'), 'cp437'],
        [
            'many CP437 block pairs with no CHRS',
            [],
            cp437('▀░▀░▀░▀░▀░▀░▀░▀░▀░▀░ █'),
            'cp437',
        ],
        [
            'CP866 "сад" declared CP866',
            ['CHRS: CP866 2'],
            iconv.encode('сад', 'cp866'),
            'cp866',
        ],
        [
            'CP866 "там" declared CP866',
            ['CHRS: CP866 2'],
            iconv.encode('там', 'cp866'),
            'cp866',
        ],
        ['a single UTF-8 sequence under CP850', ['CHRS: CP850 2'], utf8('it’s'), 'cp850'],
    ]) {
        it(`reads ${name} as ${encoding}`, async () => {
            const msg = await importText(kludges, text);
            const expected = iconv.decode(text, encoding).replace(/\r/g, '\n');
            assert.equal(msg.message, expected);
        });
    }

    for (const [name, kludges, text] of [
        ['one accented letter with no CHRS', [], 'café'],
        ['two sequences under CP850', ['CHRS: CP850 2'], 'it’s “so”'],
        ['a superscript', [], 'x⁰'],
        ['a blank Braille pattern used as a spacer', [], 'a⠀b'],
        ['a replacement character from an earlier conversion', [], 'caf�'],
        ['a halfwidth square', [], '￭ item'],
        ['© and a stray C1 control', [], '© 2026\u0099'],
        ['Cyrillic', [], 'Привет'],
        ['Greek', [], 'Γειά'],
        ['an emoji', [], 'ok 🙂'],
        ['Romanian', [], 'Bună ziua, ști'],
        ['Polish', [], 'Zażółć'],
    ]) {
        it(`still reads ${name} as UTF-8`, async () => {
            const msg = await importText(kludges, utf8(text));
            assert.equal(msg.message, text);
        });
    }

    it('reads plenty of UTF-8 as UTF-8 even when it is not all text it knows', async () => {
        const text = '日本語のテキスト'; //  8 sequences
        const msg = await importText([], utf8(text));
        assert.equal(msg.message, text);
    });

    it('needs more UTF-8 under a legacy declaration before it overrides it', async () => {
        const few = utf8('日本語のテキスト'); //  8 sequences
        assert.equal(
            (await importText(['CHRS: CP850 2'], few)).message,
            iconv.decode(few, 'cp850')
        );
        const more = '日本語のテキストです。日本語のテキストです。';
        assert.equal((await importText(['CHRS: CP850 2'], utf8(more))).message, more);
    });
});

// -------------------------------------------------------------------------
// CP437 art and CP437 text under a Latin declaration
// -------------------------------------------------------------------------

describe('FTN import — CP437 under a Latin declaration (#1298)', () => {
    for (const [chrs, art] of [
        ['LATIN-1 2', `┌──┐${CR}│hi│${CR}└──┘`],
        ['LATIN-1 2', '▄▀▄▀ hi ▀▄▀▄'],
        ['LATIN-1 2', `│ a │ b │${CR}├───┼──┤`],
        ['CP1252 2', '░▒▓█ x █▓▒░'],
        ['CP850 2', `▐█▌ logo ▐█▌${CR}▀▀ ▄▄`],
        ['CP850 2', `╒═╕${CR}│x│${CR}╘═╛`],
        ['CP852 2', `╒═╕${CR}│x│${CR}╘═╛`],
        ['LATIN-2 2', '▄▀▄▀ hi ▀▄▀▄'],
        ['CP10000 2', '░▒▓█ x █▓▒░'],
    ]) {
        it(`reads CP437 art "${art.split(CR)[0]}" declared ${chrs} as CP437, and records it`, async () => {
            const msg = await importText([`CHRS: ${chrs}`], cp437(art));
            assert.equal(msg.message, art.replace(/\r/g, '\n'));
            assert.equal(explicitEncoding(msg), 'cp437');
        });
    }

    it('keeps a capitalised headline in LATIN-2 text as LATIN-2', async () => {
        //  "ŘÍ" and "ŮŇ" are CP437 box pairs too, but the text around them is Czech
        const text = 'PŘÍLIŠ ŽLUŤOUČKÝ KŮŇ\rPříliš žluťoučký kůň úpěl ďábelské ódy.';
        const msg = await importText(
            ['CHRS: LATIN-2 2'],
            iconv.encode(text, 'iso-8859-2')
        );
        assert.equal(msg.message, text.replace(/\r/g, '\n'));
        assert.equal(explicitEncoding(msg), undefined);
    });

    it('keeps capitals in CP1251 text as CP1251', async () => {
        const text = 'ВНИМАНИЕ! ПРИВЕТ ВСЕМ';
        const msg = await importText(['CHRS: CP1251 2'], iconv.encode(text, 'cp1251'));
        assert.equal(msg.message, text);
        assert.equal(explicitEncoding(msg), undefined);
    });

    it('reads CP437 letters declared LATIN-1 (control codes there) as CP437, and records it', async () => {
        const text = 'Grüße aus Köln, schön';
        const msg = await importText(['CHRS: LATIN-1 2'], cp437(text));
        assert.equal(msg.message, text);
        assert.equal(explicitEncoding(msg), 'cp437');
    });

    it('reads a CP437 "à" standing alone declared LATIN-1 as CP437', async () => {
        const msg = await importText(['CHRS: LATIN-1 2'], cp437('Il est à Paris'));
        assert.equal(msg.message, 'Il est à Paris');
    });

    it('reads CP1252 punctuation declared LATIN-1 as CP1252, one line, and records it', async () => {
        const msg = await importText(
            ['CHRS: LATIN-1 2'],
            latin1(
                'Wait\x85 the caf\xe9 is \x93open\x94, it\x92s fine \x96 really\x97yes.'
            )
        );
        assert.equal(msg.message, 'Wait… the café is “open”, it’s fine – really—yes.');
        assert.equal(explicitEncoding(msg), 'cp1252');
    });

    it('reads CP1250 punctuation declared LATIN-2 as CP1250 when the letters agree', async () => {
        //  ó, ę and ń are the same byte in both; ą and ś are not
        const same = iconv.encode('„nie” – mówię, idę', 'cp1250');
        assert.equal(
            (await importText(['CHRS: LATIN-2 2'], same)).message,
            iconv.decode(same, 'cp437')
        ); //  „ (0x84) is no punctuation of the three: CP437
        const quoted = iconv.encode('“nie” – mówię, idę', 'cp1250');
        const msg = await importText(['CHRS: LATIN-2 2'], quoted);
        assert.equal(msg.message, '“nie” – mówię, idę');
        assert.equal(explicitEncoding(msg), 'cp1250');
        const differs = iconv.encode('“tak” – ąę', 'cp1250');
        assert.equal(
            (await importText(['CHRS: LATIN-2 2'], differs)).message,
            iconv.decode(differs, 'cp437')
        );
    });

    it('reads CP1254 punctuation declared LATIN-5 as CP1254, and has it go out as UTF-8', async () => {
        //  FTS-5003 has no name for CP1254: what export writes is UTF-8
        const text = '“Günaydın” – çok güzel';
        const msg = await importText(['CHRS: LATIN-5 2'], iconv.encode(text, 'cp1254'));
        assert.equal(msg.message, text);
        assert.equal(explicitEncoding(msg), 'utf8');
        assert.equal(ftnUtil.hasCharacterSetIdentifier('cp1254'), false);
    });

    it('reads a byte CP1252 does not define, declared LATIN-1, as CP437', async () => {
        const msg = await importText(['CHRS: LATIN-1 2'], latin1('f\x81r caf\xe9'));
        assert.equal(msg.message, iconv.decode(latin1('f\x81r caf\xe9'), 'cp437'));
    });
});

// -------------------------------------------------------------------------
// Text in the code page it declares reads as it always should have
// -------------------------------------------------------------------------

describe('FTN import — correctly declared text stays as declared (#1298)', () => {
    const SENTENCES = {
        German: 'Grüße aus Köln: schöne Straßen, große Brücken, Äpfel und Öl.',
        French: "À bientôt, garçon ! Ça coûte très cher, déjà. Où est l'hôtel ?",
        Spanish: '¿Qué tal, señor? Mañana vamos, ¡olé! El año próximo.',
        Polish: 'Zażółć gęślą jaźń. Łódź, Śląsk i Kraków.',
        Czech: 'Příliš žluťoučký kůň úpěl ďábelské ódy.',
        Russian: 'Привет! Как дела? Всё хорошо, спасибо. Ещё чаю?',
    };

    for (const [language, chrs, encoding] of [
        ['German', 'LATIN-1 2', 'iso-8859-1'],
        ['German', 'CP1252 2', 'cp1252'],
        ['German', 'CP850 2', 'cp850'],
        ['German', 'CP437 2', 'cp437'],
        ['French', 'LATIN-1 2', 'iso-8859-1'],
        ['French', 'CP1252 2', 'cp1252'],
        ['French', 'CP850 2', 'cp850'],
        ['Spanish', 'LATIN-1 2', 'iso-8859-1'],
        ['Spanish', 'LATIN-9 2', 'iso-8859-15'],
        ['Spanish', 'CP850 2', 'cp850'],
        ['Polish', 'CP852 2', 'cp852'],
        ['Polish', 'LATIN-2 2', 'iso-8859-2'],
        ['Polish', 'CP1250 2', 'cp1250'],
        ['Czech', 'CP852 2', 'cp852'],
        ['Czech', 'LATIN-2 2', 'iso-8859-2'],
        ['Czech', 'CP1250 2', 'cp1250'],
        ['Russian', 'CP866 2', 'cp866'],
        ['Russian', 'CP1251 2', 'cp1251'],
        ['Russian', '+7_FIDO 2', 'cp866'],
    ]) {
        it(`reads ${language} declared ${chrs}`, async () => {
            const text = SENTENCES[language];
            const bytes = iconv.encode(text, encoding);
            assert.equal(
                iconv.decode(bytes, encoding),
                text,
                'the page has every letter'
            );
            const msg = await importText([`CHRS: ${chrs}`], bytes);
            assert.equal(msg.message, text);
            assert.equal(explicitEncoding(msg), undefined);
        });
    }

    it('reads Ukrainian declared CP848 with its own letters', async () => {
        const text = 'Ґанок, їжак, Євген, Іван';
        const bytes = iconv.encode(text, 'cp1125');
        assert.deepEqual([...bytes.subarray(0, 1)], [0xf2], 'Ґ is 0xF2 in CP848');
        const msg = await importText(['CHRS: CP848 2'], bytes);
        assert.equal(msg.message, text);
    });
});

// -------------------------------------------------------------------------
// Export of messages stored before #1298
// -------------------------------------------------------------------------

describe('ftn_util — export encoding for a stored CHRS (#1298)', () => {
    const stored = (text, chrs) =>
        new Message({
            areaTag: 'test',
            toUserName: 'All',
            fromUserName: 'Someone',
            subject: 'Test subject',
            message: text,
            meta: { FtnKludge: { CHRS: chrs } },
        });

    it('writes CP437, not "?", for other characters under a 7-bit CHRS', () => {
        for (const chrs of ['SPANISH 1', 'ASCII 1', 'FRENCH 1']) {
            const msg = stored('Hola señor ░▒', chrs);
            assert.equal(
                ftnUtil.getExportEncodingFromCharacterSet(chrs, msg),
                'cp437',
                chrs
            );
        }
    });

    it('writes UTF-8 for characters CP437 does not have under a 7-bit CHRS', () => {
        const msg = stored('Привет', 'ASCII 1');
        assert.equal(ftnUtil.getExportEncodingFromCharacterSet('ASCII 1', msg), 'utf8');
    });

    it('keeps a 7-bit CHRS for 7-bit text, and any other CHRS as it is', () => {
        assert.equal(
            ftnUtil.getExportEncodingFromCharacterSet(
                'ASCII 1',
                stored('plain', 'ASCII 1')
            ),
            'ascii'
        );
        assert.equal(
            ftnUtil.getExportEncodingFromCharacterSet(
                'LATIN-1 2',
                stored('café', 'LATIN-1 2')
            ),
            'iso-8859-1'
        );
    });

    it('QWK export writes CP437 for a stored message under a 7-bit CHRS', () => {
        const { QWKPacketWriter } = require('../core/qwk_mail_packet.js');
        const writer = new QWKPacketWriter();
        assert.equal(writer._getEncoding(stored('Hola señor ░▒', 'SPANISH 1')), 'cp437');
    });
});

// -------------------------------------------------------------------------
// Bodies built to be slow to read
// -------------------------------------------------------------------------

describe('FTN import — large bodies read in linear time (#1298)', function () {
    //  Each of these took seconds to minutes before the scans were made
    //  linear; the bound is generous so that a slow machine passes.
    this.timeout(30000);
    const BOUND_MS = 3000;

    function timeBody(body) {
        const start = process.hrtime.bigint();
        let result;
        new Packet().processMessageBody(
            Buffer.concat([body, Buffer.from([0x00])]),
            data => {
                result = data;
            }
        );
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        assert.ok(result, 'processMessageBody() called back');
        return ms;
    }

    const repeat = (s, bytes) => {
        const unit = latin1(s);
        return Buffer.alloc(Math.floor(bytes / unit.length) * unit.length, unit);
    };
    const SIZE = 4 * 1024 * 1024;

    for (const [name, make] of [
        [
            'a CHRS kludge line of spaces',
            () => latin1(`${SOH}CHRS:x${' '.repeat(SIZE)}y${CR}hi${CR}`),
        ],
        ['repeated EOF + SAUCE00 + CR', () => repeat('\x1aSAUCE00\r', SIZE)],
        ['repeated EOF + SAUCE00', () => repeat('\x1aSAUCE00', SIZE)],
        ['repeated bare SAUCE00', () => repeat('SAUCE00', SIZE)],
        [
            'a COMNT block then repeated SAUCE00',
            () => Buffer.concat([latin1('\x1aCOMNT'), repeat('SAUCE00 ', SIZE)]),
        ],
        ['repeated EOF + COMNT', () => repeat('\x1aCOMNT', SIZE)],
        [
            'nearly all UTF-8 with stray bytes',
            () => repeat('\xc3\xa9\xc3\xa9\xc3\xa9\xc3\xa9\xe9 ', SIZE),
        ],
        [
            'CP437 box pairs declared LATIN-1',
            () =>
                Buffer.concat([
                    latin1(`${SOH}CHRS: LATIN-1 2${CR}`),
                    repeat('\xc4\xbf a ', SIZE),
                ]),
        ],
        [
            'CP1252 punctuation declared LATIN-1',
            () =>
                Buffer.concat([
                    latin1(`${SOH}CHRS: LATIN-1 2${CR}`),
                    repeat('wait\x85 caf\xe9 ', SIZE),
                ]),
        ],
        ['repeated kludge lines', () => repeat(`${SOH}CHRS: X${CR}`, SIZE)],
    ]) {
        it(`reads 4 MB of ${name} in a few seconds at most`, () => {
            const ms = timeBody(make());
            assert.ok(ms < BOUND_MS, `${ms.toFixed(0)} ms`);
        });
    }
});

// -------------------------------------------------------------------------
// Round 3 (#1298): what the final review found
// -------------------------------------------------------------------------

describe('FTN import — LATIN-1 text with no bytes in 0x80-0x9F stays LATIN-1 (#1298)', () => {
    for (const [name, text] of [
        ['an acute accent as an apostrophe', 'I don\xb4t know, caf\xe9 est\xe1 aqu\xed'],
        ['a Catalan middle dot', 'la col\xb7lecci\xf3 \xe9s bona'],
        ['a no-break space between words', 'New\xa0York est\xe1 lejos'],
        ['a soft hyphen inside a word', 'Donau\xaddampf f\xfcr Gr\xfc\xdfe'],
        ['a pound sign inside a word', 'only \xa3s and p\xe9nce'],
    ]) {
        it(`reads ${name} as LATIN-1, and records nothing`, async () => {
            const msg = await importText(['CHRS: LATIN-1 2'], latin1(text));
            assert.equal(msg.message, text);
            assert.equal(explicitEncoding(msg), undefined);
        });
    }
});

describe('FTN import — correctly declared UTF-8 in any script (#1298)', () => {
    for (const [script, text] of [
        ['Arabic', 'مرحبا بالعالم، شكرا جزيلا على الرسالة'],
        ['Persian', 'سلام دنیا، خیلی ممنون از شما'],
        ['Armenian', 'Բարեւ աշխարհ, շնորհակալություն'],
        ['Hebrew', 'שלום עולם, תודה רבה'],
        ['Greek', 'Καλημέρα κόσμε, ευχαριστώ πολύ'],
        ['Cyrillic', 'Сәлем әлем, рақмет үлкен қала'],
        ['CJK', '日本語のテストです。よろしく'],
        ['Vietnamese', 'Xin chào thế giới, cảm ơn bạn rất nhiều'],
    ]) {
        it(`reads ${script} declared UTF-8 as UTF-8`, async () => {
            const msg = await importText(['CHRS: UTF-8 4'], utf8(text));
            assert.equal(msg.message, text);
            assert.equal(explicitEncoding(msg), undefined);
        });
    }

    it('still reads a few CP437 box pairs declared UTF-8 as CP437', async () => {
        const art = cp437('█▓ ▀░');
        const msg = await importText(['CHRS: UTF-8 4'], art);
        assert.equal(msg.message, '█▓ ▀░');
        assert.equal(explicitEncoding(msg), 'cp437');
    });
});

describe('FTN import — bytes the declared Windows code page does not have (#1298)', () => {
    it('reads CP437 text declared CP1252 as CP437 (0x81 and 0x90 are not CP1252), and records it', async () => {
        const text = 'Grüße aus Köln, École';
        const msg = await importText(['CHRS: CP1252 2'], cp437(text));
        assert.equal(msg.message, text);
        assert.equal(explicitEncoding(msg), 'cp437');
    });

    it('reads CP437 text declared CP1250 as CP437 when it holds 0x81', async () => {
        const text = 'Grüße, Karel';
        const msg = await importText(['CHRS: CP1250 2'], cp437(text));
        assert.equal(msg.message, text);
    });

    it('reads CP437 text declared CP1251 as CP437 when it holds 0x98', async () => {
        const text = 'ÿes, sir'; //  ÿ is 0x98 in CP437
        const msg = await importText(['CHRS: CP1251 2'], cp437(text));
        assert.equal(msg.message, text);
    });

    it('keeps CP1252 text declared CP1252, punctuation and all', async () => {
        const text = 'It’s “fine” – café Šimon €5';
        const msg = await importText(['CHRS: CP1252 2'], iconv.encode(text, 'cp1252'));
        assert.equal(msg.message, text);
        assert.equal(explicitEncoding(msg), undefined);
    });
});

describe('FTN import — Windows text declared ISO-8859-x (#1298)', () => {
    for (const [name, text] of [
        ['an ellipsis at the start of a word', 'well …and then café'],
        ['a euro sign', 'costs 100 € at café'],
        ['a dash between spaces', 'yes — no café'],
        ['a pair of double quotes', 'a “quoted” café'],
        ['an apostrophe inside a word', 'it’s the café'],
        ['an em dash with no spaces, and quotes', 'wait— what? “café”'],
        ['an em dash between words, and a euro sign', 'yes—no café, 5 €'],
        ['an ellipsis after a space, and quotes', 'well …and then a “quoted” café'],
        ['an ellipsis at the start of a line, and quotes', '…and then a “quoted” café'],
    ]) {
        it(`reads CP1252 with ${name} declared LATIN-1 as CP1252`, async () => {
            const msg = await importText(
                ['CHRS: LATIN-1 2'],
                iconv.encode(text, 'cp1252')
            );
            assert.equal(msg.message, text);
            assert.equal(explicitEncoding(msg), 'cp1252');
        });
    }

    it('reads Czech in CP1250 declared LATIN-2 as CP1250 (š ž ť at 0x9A 0x9E 0x9D)', async () => {
        const text = 'Ještě štěstí, že příliš žluťoučký kůň';
        const msg = await importText(['CHRS: LATIN-2 2'], iconv.encode(text, 'cp1250'));
        assert.equal(msg.message, text);
        assert.equal(explicitEncoding(msg), 'cp1250');
    });

    it('reads Polish in CP1250 declared LATIN-2 as CP1250 (ś ź at 0x9C 0x9F)', async () => {
        const text = 'Świat, źródło i ślub';
        const msg = await importText(['CHRS: LATIN-2 2'], iconv.encode(text, 'cp1250'));
        assert.equal(msg.message, text);
    });

    it('keeps a CP437 "Über" declared LATIN-2 as CP437: a letter alone is not enough', async () => {
        const msg = await importText(['CHRS: LATIN-2 2'], cp437('Über alles'));
        assert.equal(msg.message, 'Über alles');
    });

    it('keeps tripled Cyrillic capitals in CP1251 text as CP1251', async () => {
        const text = 'Привет, мир! СССР… ЫЫЫ, как дела? «Да» – №5';
        const msg = await importText(['CHRS: CP1251 2'], iconv.encode(text, 'cp1251'));
        assert.equal(msg.message, text);
        assert.equal(explicitEncoding(msg), undefined);
    });
});

describe('FTN import — SAUCE cut short in a body with LF line ends (#1298)', () => {
    it('cuts the record to the LF and keeps the tear line and origin', async () => {
        const record =
            '\x1aSAUCE00' +
            'My Title'.padEnd(35) +
            'Author'.padEnd(20) +
            'Group'.padEnd(20) +
            '20261208\xd0\x07';
        const body = latin1(
            `AREA:TEST\nart line\n${record}\n--- Test 1.0\n * Origin: Test (1:218/701)\nSEEN-BY: 218/700 701\n`
        );
        const msg = await importBody(body);
        assert.equal(msg.message, 'art line\n');
        assert.equal(msg.meta.FtnProperty.ftn_tear_line, '--- Test 1.0');
        assert.equal(msg.meta.FtnProperty.ftn_origin, ' * Origin: Test (1:218/701)');
        assert.deepEqual(msg.meta.FtnProperty.ftn_seen_by, ['218/700 701']);
    });
});

describe('FTN import — a CHRS kludge padded with spaces (#1298)', () => {
    it('reads the value however many spaces stand before it', async () => {
        const msg = await importBody(
            Buffer.concat([
                latin1(`AREA:TEST${CR}${SOH}CHRS:${' '.repeat(200)}CP866 2${CR}`),
                iconv.encode('Привет', 'cp866'),
            ])
        );
        assert.equal(msg.message, 'Привет');
    });
});

describe('ftn_util — CHRS identifiers written are the ones FTS-5003 lists (#1298)', () => {
    it('names no encoding FTS-5003 does not', () => {
        for (const enc of ['cp1254', 'koi8-r', 'cp1253']) {
            assert.equal(ftnUtil.hasCharacterSetIdentifier(enc), false, enc);
        }
        for (const enc of ['cp437', 'cp1125', 'cp1250', 'iso-8859-15', 'utf8']) {
            assert.equal(ftnUtil.hasCharacterSetIdentifier(enc), true, enc);
        }
    });
});

// -------------------------------------------------------------------------
// Round 4 (#1298): CP437 text declared ISO-8859-x
// -------------------------------------------------------------------------

describe('FTN import — CP437 text declared ISO-8859-x stays CP437 (#1298)', () => {
    for (const [name, chrs, text] of [
        ['Spanish ñ and í inside words', 'LATIN-1 2', 'El niño y la señora'],
        [
            'Spanish with á at a word end',
            'LATIN-1 2',
            'Mañana será el día del niño, señor',
        ],
        [
            'Italian à at word ends',
            'LATIN-1 2',
            'Grandi novità in arrivo nella nostra città',
        ],
        ['Italian ù at word ends', 'LATIN-1 2', 'Non ne posso più di questo menù'],
        ['French à and ù at word ends', 'LATIN-1 2', 'Voilà, je suis là où tu veux'],
        ['a German ö ending a word', 'LATIN-1 2', 'Die Bö kam schnell'],
        ['Italian under LATIN-9', 'LATIN-9 2', 'novità in città'],
        [
            'French à after an apostrophe and between hyphens',
            'LATIN-1 2',
            "Jusqu'à demain, c'est-à-dire vis-à-vis",
        ],
    ]) {
        it(`reads ${name} (${chrs}) as CP437`, async () => {
            const msg = await importText([`CHRS: ${chrs}`], cp437(text));
            assert.equal(msg.message, text);
            assert.equal(explicitEncoding(msg), 'cp437');
        });
    }

    it('keeps a LATIN-2 letter between ASCII letters as LATIN-2 (Ł is 0xA3 there)', async () => {
        const text = 'BiaŁystok i Ľubica';
        const msg = await importText(
            ['CHRS: LATIN-2 2'],
            iconv.encode(text, 'iso-8859-2')
        );
        assert.equal(msg.message, text);
    });

    it('reads a lone "…" after a word declared LATIN-1 as CP437, as before', async () => {
        //  it could be a CP437 à just as well
        const bytes = iconv.encode('well… maybe', 'cp1252');
        const msg = await importText(['CHRS: LATIN-1 2'], bytes);
        assert.equal(msg.message, iconv.decode(bytes, 'cp437'));
    });
});

describe('FTN import — CP437 art declared UTF-8 with no stray byte (#1298)', () => {
    for (const art of ['▀░▀░▀░▀░▀░▀░▀░▀░', '█▓ menu █▓ █▒ ▀░ ▀▓ ▌░ ═╗ ─┐ x']) {
        it(`reads "${art.slice(0, 8)}" declared UTF-8 as CP437`, async () => {
            const msg = await importText(['CHRS: UTF-8 4'], cp437(art));
            assert.equal(msg.message, art);
            assert.equal(explicitEncoding(msg), 'cp437');
        });
    }
});
