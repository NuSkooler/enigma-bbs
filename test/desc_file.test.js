'use strict';

//
//  A description file (FILE_ID.DIZ, README, .NFO) that ends in a SAUCE record
//  is stored without it: the record, its COMNT block, and the 0x1A EOF marker
//  in front of them (#1109). The cut is made on the raw bytes, at the offset
//  the record gives; a 0x1A with no record behind it is the CP437 right arrow
//  glyph, and is text.
//

const { strict: assert } = require('assert');
const iconv = require('iconv-lite');

const { sliceBeforeSauce, decodeDescFile } = require('../core/desc_file.js');
const { sauceTrailerOffset, readSAUCE } = require('../core/sauce.js');

const EOF = Buffer.from([0x1a]);

//
//  A 128 byte SAUCE record, as an ANSI art pack writes it: Character/ANSi, an
//  80x26 canvas and 'IBM VGA'. FileSize holds a 0x1A and a 0x0C (form feed,
//  which clears a SyncTERM screen), and TInfo2 is 26, i.e. 0x1A: in the field
//  reports on #1109 a backwards search for the marker cut inside the record.
//
function sauceRecord({ comments = 0 } = {}) {
    const rec = Buffer.alloc(128, 0);
    rec.write('SAUCE00', 0, 'latin1');
    rec.write('A Title'.padEnd(35, ' '), 7, 'latin1');
    rec.write('An Artist'.padEnd(20, ' '), 42, 'latin1');
    rec.write('A Group'.padEnd(20, ' '), 62, 'latin1');
    rec.write('20240316', 82, 'latin1');
    rec.writeUInt32LE(0x00000c1a, 90); //  FileSize: 1A 0C 00 00
    rec[94] = 1; //  DataType: Character
    rec[95] = 1; //  FileType: ANSi
    rec.writeUInt16LE(80, 96); //  TInfo1: width
    rec.writeUInt16LE(26, 98); //  TInfo2: height, 0x1A
    rec[104] = comments;
    rec.write('IBM VGA', 106, 'latin1'); //  TInfoS
    return rec;
}

//  A COMNT block of |lines| 64 byte lines
function comntBlock(lines) {
    const block = Buffer.alloc(5 + lines * 64, 0x20);
    block.write('COMNT', 0, 'latin1');
    block.write('A comment line', 5, 'latin1');
    return block;
}

//  CP437 text: shade and block characters, as a DIZ draws them
const text = Buffer.from([
    ...Buffer.from('Short from the DIZ\r\n', 'latin1'),
    0xb0,
    0xb1,
    0xb2,
    0xdb,
    0xdc,
    0xdf,
    ...Buffer.from('\r\n', 'latin1'),
]);

describe('Description files and SAUCE (#1109)', () => {
    describe('sauceTrailerOffset()', () => {
        it('is null without a record', () => {
            assert.equal(sauceTrailerOffset(text), null);
            assert.equal(sauceTrailerOffset(Buffer.alloc(0)), null);
        });

        it('is the start of the record', () => {
            const data = Buffer.concat([text, EOF, sauceRecord()]);
            assert.equal(sauceTrailerOffset(data), text.length + 1);
        });

        it('is the start of the COMNT block when the record counts comments', () => {
            const data = Buffer.concat([
                text,
                EOF,
                comntBlock(2),
                sauceRecord({ comments: 2 }),
            ]);
            assert.equal(sauceTrailerOffset(data), text.length + 1);
        });

        it('is the start of the record when the COMNT block is not where the count says', () => {
            const data = Buffer.concat([text, EOF, sauceRecord({ comments: 3 })]);
            assert.equal(sauceTrailerOffset(data), text.length + 1);
        });
    });

    describe('sliceBeforeSauce()', () => {
        it('cuts nothing without a record, even at a 0x1A in the text', () => {
            const data = Buffer.concat([
                Buffer.from('line one\r\n', 'latin1'),
                EOF,
                Buffer.from('line two\r\n', 'latin1'),
            ]);
            assert.deepEqual(sliceBeforeSauce(data), data);

            const trailing = Buffer.concat([text, EOF]);
            assert.deepEqual(sliceBeforeSauce(trailing), trailing);
        });

        it('keeps a file with no marker and no record whole', () => {
            assert.deepEqual(sliceBeforeSauce(text), text);
        });

        it('cuts at the 0x1A before the record, not at one inside it', () => {
            const record = sauceRecord();
            assert.ok(record.includes(0x1a), 'the record holds a 0x1A');
            const data = Buffer.concat([text, EOF, record]);
            assert.deepEqual(sliceBeforeSauce(data), text);
        });

        it('cuts before the COMNT block', () => {
            const data = Buffer.concat([
                text,
                EOF,
                comntBlock(2),
                sauceRecord({ comments: 2 }),
            ]);
            assert.deepEqual(sliceBeforeSauce(data), text);
        });

        it('cuts a COMNT block further back than two records', () => {
            const data = Buffer.concat([
                text,
                EOF,
                comntBlock(8),
                sauceRecord({ comments: 8 }),
            ]);
            assert.ok(data.length - text.length > 256);
            assert.deepEqual(sliceBeforeSauce(data), text);
        });

        it('cuts at the record when no 0x1A precedes it', () => {
            const data = Buffer.concat([text, sauceRecord()]);
            assert.deepEqual(sliceBeforeSauce(data), text);
        });

        it('cuts at the COMNT block when no 0x1A precedes it', () => {
            const data = Buffer.concat([
                text,
                comntBlock(1),
                sauceRecord({ comments: 1 }),
            ]);
            assert.deepEqual(sliceBeforeSauce(data), text);
        });

        it('drops only the one 0x1A before the record', () => {
            const arrows = Buffer.concat([text, EOF]); //  ends in a right arrow glyph
            const data = Buffer.concat([arrows, EOF, sauceRecord()]);
            assert.deepEqual(sliceBeforeSauce(data), arrows);
        });

        it('leaves nothing of a buffer that is only a record', () => {
            assert.equal(sliceBeforeSauce(sauceRecord()).length, 0);
            assert.equal(sliceBeforeSauce(Buffer.concat([EOF, sauceRecord()])).length, 0);
        });

        it('cuts a short file at its first byte', () => {
            const data = Buffer.concat([Buffer.from('x'), EOF, sauceRecord()]);
            assert.deepEqual(sliceBeforeSauce(data), Buffer.from('x'));
        });
    });

    describe('decodeDescFile()', () => {
        it('decodes the CP437 block characters', () => {
            assert.equal(decodeDescFile(text), 'Short from the DIZ\r\n░▒▓█▄▀\r\n');
        });

        it('leaves nothing of the record in the description', () => {
            const data = Buffer.concat([text, EOF, sauceRecord()]);
            const desc = decodeDescFile(data);
            assert.equal(desc, iconv.decode(text, 'cp437'));
            ['SAUCE00', 'A Title', 'IBM VGA', '\0', '\x1a', '\x0c'].forEach(s => {
                assert.ok(!desc.includes(s), JSON.stringify(s));
            });
        });

        it('keeps a right arrow with no record behind it', () => {
            const data = Buffer.concat([text, EOF, Buffer.from('more', 'latin1')]);
            assert.equal(decodeDescFile(data), iconv.decode(data, 'cp437'));
        });

        it('is an empty description for a file that is only a record', () => {
            assert.equal(decodeDescFile(sauceRecord()), '');
        });
    });

    it('the test record is one readSAUCE() accepts', done => {
        readSAUCE(Buffer.concat([text, EOF, sauceRecord()]), (err, sauce) => {
            assert.ifError(err);
            assert.equal(sauce.title, 'A Title');
            assert.equal(sauce.tinfo2, 26);
            return done();
        });
    });
});
