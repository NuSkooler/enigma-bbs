'use strict';

const { strict: assert } = require('assert');

//
//  #1273: how quoting a plain text message treats pre-formatted lines.
//
//  - box drawing, block and geometric characters (what CP437 art decodes
//    to) mark a line pre-formatted; accented Latin-1 letters do not, so
//    accented prose is reflowed like any other
//  - only real codes count as codes: combining marks, Thai vowel marks and
//    emoji sequences (zero width joiner, variation selector) are prose
//  - an overlong art, column or coded line is cut to what fits on screen:
//    codes take no room and are never split, nor is a character
//  - indented prose wraps with its indent rather than being cut
//

let Message;
let formattedLineKind;
let isFormattedLine;
let renderCrop;
let renderStringLength;

function quote(body, extra = {}) {
    const message = new Message({ fromUserName: 'Bryan Ashby', message: body });
    let result;
    message.getQuoteLines(
        Object.assign({ termWidth: 80, termHeight: 25, cols: 60 }, extra),
        (err, quoteLines, focusQuoteLines, replyIsAnsi) => {
            assert.ifError(err);
            result = { lines: quoteLines, focus: focusQuoteLines, isAnsi: replyIsAnsi };
        }
    );
    assert.ok(result); //  the plain text path calls back synchronously
    return result.lines;
}

//  The characters of |lines| other than white space, " BA> " prefixes left
//  out, counted
function charCounts(lines) {
    const counts = new Map();
    lines.forEach(line => {
        for (const ch of line.replace(/^ BA> /, '').replace(/\s+/g, '')) {
            counts.set(ch, (counts.get(ch) || 0) + 1);
        }
    });
    return [...counts.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

const BODY = { dialect: 'body' };
const PREFIX = ' BA> ';

describe('Message.getQuoteLines: pre-formatted plain text lines (#1273)', () => {
    before(() => {
        Message = require('../core/message.js');
        ({
            formattedLineKind,
            isFormattedLine,
            renderCrop,
            renderStringLength,
        } = require('../core/string_util.js'));
    });

    describe('formattedLineKind()', () => {
        it('takes accented Latin-1 prose and symbols as prose', () => {
            assert.equal(formattedLineKind('Café crème brûlée, Über naïve façade'), null);
            assert.equal(formattedLineKind('Half ½, copyright ©, plus or minus ±'), null);
        });

        it('takes zero width characters as prose, not as codes', () => {
            assert.equal(formattedLineKind('Café résumé'), null);
            assert.equal(formattedLineKind('สวัสดีครับ ทุกคน'), null);
            assert.equal(
                formattedLineKind('family \u{1F468}‍\u{1F469}‍\u{1F467} ok'),
                null
            );
            assert.equal(formattedLineKind('heart ❤️ here'), null);
        });

        it('takes box drawing, block and geometric characters as art', () => {
            assert.equal(formattedLineKind('┌──────┐'), 'art');
            assert.equal(formattedLineKind('────────────'), 'art');
            assert.equal(formattedLineKind('text ▀▄█▌▐░▒▓ text'), 'art');
            assert.equal(formattedLineKind('■■■■■■'), 'art');
            assert.equal(formattedLineKind('▲▼ up and down'), 'art');
            assert.equal(formattedLineKind('──── Heading ────'), 'art');
            assert.equal(formattedLineKind('│ boxed text │'), 'art');
            assert.equal(formattedLineKind('└ text'), 'art');
            assert.equal(formattedLineKind('text ┘'), 'art');
            assert.equal(formattedLineKind('└──┘'), 'art');
        });

        it('takes one bullet or box character on its own in prose as prose', () => {
            assert.equal(formattedLineKind('■ item ● item ◆'), null);
            assert.equal(
                formattedLineKind('The notes say ► new editor, ► new quoting'),
                null
            );
            assert.equal(formattedLineKind('word ─ word'), null);
            assert.equal(formattedLineKind('    ► an indented bullet item'), 'indent');
        });

        it('takes control characters, inner tabs and inner space runs as art', () => {
            assert.equal(formattedLineKind('a\tb'), 'art');
            assert.equal(formattedLineKind('next\u0085line'), 'art');
            assert.equal(formattedLineKind('Name     Value'), 'art');
            assert.equal(formattedLineKind('    Name     Value'), 'art');
        });

        it('takes indented prose as indented', () => {
            assert.equal(formattedLineKind('    indented text'), 'indent');
            assert.equal(formattedLineKind('\tindented text'), 'indent');
            assert.equal(formattedLineKind('  two spaces is prose'), null);
            assert.equal(formattedLineKind('trailing spaces are not a run    '), null);
        });

        it('takes lines with pipe, ANSI and legacy codes as coded', () => {
            assert.equal(formattedLineKind('|07hello'), 'codes');
            assert.equal(formattedLineKind('|32hello'), 'codes');
            assert.equal(formattedLineKind('\x1b[1mhello'), 'codes');
            assert.equal(formattedLineKind('@X1Fhello'), 'codes');
            assert.equal(formattedLineKind('@01@hello'), 'codes');
            assert.equal(formattedLineKind('    |07indented and coded'), 'art');
        });

        it('takes malformed and partial pipe codes as prose, as before', () => {
            [
                '|0 x',
                '|9z x',
                '|',
                'a | b',
                'x|',
                '|7',
                'a||b',
                '@Xzz',
                '|UN hi',
                '|CF05x',
            ].forEach(s => {
                assert.equal(formattedLineKind(s), null, s);
                assert.equal(isFormattedLine(s), false, s);
            });
        });
    });

    describe('renderCrop()', () => {
        it('leaves text that fits as it is', () => {
            assert.equal(renderCrop('|07abc', 3, BODY), '|07abc');
        });

        it('takes no room for codes and never splits one', () => {
            assert.equal(renderCrop('ab|07cdef', 3, BODY), 'ab|07c');
            assert.equal(renderCrop('|14abcdef', 2, BODY), '|14ab');
            assert.equal(renderCrop('\x1b[1mabcdef', 2, BODY), '\x1b[1mab');
        });

        it('leaves out a wide character that does not fit, whole', () => {
            assert.equal(renderCrop('ab中文', 3, BODY), 'ab');
            assert.equal(renderCrop('ab中文', 4, BODY), 'ab中');
        });

        it('never splits a surrogate pair, combining sequence or emoji sequence', () => {
            assert.equal(renderCrop('a\u{1F600}b', 2, BODY), 'a');
            assert.equal(renderCrop('abécd', 3, BODY), 'abé');
            assert.equal(renderCrop('a\u{1F468}‍\u{1F469}‍\u{1F467}b', 4, BODY), 'a');
        });
    });

    describe('accented prose', () => {
        it('is joined and rewrapped with its paragraph', () => {
            const body =
                'Café au lait with crème brûlée is what we had\n' +
                'that evening at the naïve little bistro. Über good.';
            assert.deepEqual(quote(body, { cols: 40 }), [
                ' BA> Café au lait with crème brûlée is',
                ' BA> what we had that evening at the',
                ' BA> naïve little bistro. Über good.',
            ]);
        });
    });

    describe('box art and separators', () => {
        it('stay on their own lines and are not joined', () => {
            const body = 'Some text\n┌──────────┐\n│ a box    │\n└──────────┘\nMore text';
            assert.deepEqual(quote(body, { cols: 40 }), [
                ' BA> Some text',
                ' BA> ┌──────────┐',
                ' BA> │ a box    │',
                ' BA> └──────────┘',
                ' BA> More text',
            ]);
        });

        it('keeps runs of block characters and separators on their own lines', () => {
            const body = 'Some text\n■■■■■■\nmore text\n────────\nlast text';
            assert.deepEqual(quote(body, { cols: 40 }), [
                ' BA> Some text',
                ' BA> ■■■■■■',
                ' BA> more text',
                ' BA> ────────',
                ' BA> last text',
            ]);
        });

        it('crops an overlong bordered row by display width', () => {
            const body = '│ boxed text that goes on well past the edge of the quote │';
            const lines = quote(body, { cols: 30 });
            assert.deepEqual(lines, [' BA> │ boxed text that goes on']);
            assert.equal(renderStringLength(lines[0], BODY), 30);
            assert.deepEqual(quote('└──┘', { cols: 30 }), [' BA> └──┘']);
        });

        it('keeps a separator below prose off the paragraph', () => {
            const body = 'First paragraph text\n────────────────────\nnext text';
            assert.deepEqual(quote(body, { cols: 40 }), [
                ' BA> First paragraph text',
                ' BA> ────────────────────',
                ' BA> next text',
            ]);
        });

        it('crops an overlong separator to the width', () => {
            assert.deepEqual(quote('─'.repeat(70), { cols: 40 }), [
                PREFIX + '─'.repeat(35),
            ]);
        });

        it('crops an overlong column line to the width', () => {
            const body = 'Name      Value     Other     Again     More      Columns';
            assert.deepEqual(quote(body, { cols: 40 }), [
                ' BA> Name      Value     Other     Again',
            ]);
        });

        it('crops a line with pipe codes by what shows on screen', () => {
            const body = '|14┌─────────|07────────────────|15──────────────────┐';
            const lines = quote(body, { cols: 30 });
            assert.deepEqual(lines, [' BA> |14┌─────────|07───────────────']);
            assert.equal(renderStringLength(lines[0], BODY), 30);
        });

        it('crops art with wide characters, leaving one that does not fit out whole', () => {
            assert.deepEqual(
                quote('│ 中文中文中文中文中文中文中文中文 │', { cols: 20 }),
                [' BA> │ 中文中文中文']
            );
            assert.deepEqual(quote('│中文中文中文中文中文中文中文中文 │', { cols: 21 }), [
                ' BA> │中文中文中文中',
            ]);
        });

        it('counts a tab as the room it takes when cropping', () => {
            assert.deepEqual(quote('a\tb\t' + 'x'.repeat(40), { cols: 20 }), [
                ' BA> a   b   xxxxxxx',
            ]);
        });

        it('keeps a combining mark with its letter when cropping', () => {
            assert.deepEqual(quote('│ Café │ more │ and more │', { cols: 11 }), [
                ' BA> │ Café',
            ]);
        });
    });

    describe('one bullet or box character on its own in prose', () => {
        it('wraps a long line with bullets, every word kept', () => {
            const body =
                'The release notes say ► new editor, ► new quoting, ► faster ' +
                'scanning, and ► many other things that go past the edge';
            const lines = quote(body);
            assert.deepEqual(lines, [
                ' BA> The release notes say ► new editor, ► new quoting, ►',
                ' BA> faster scanning, and ► many other things that go past',
                ' BA> the edge',
            ]);
            assert.deepEqual(charCounts(lines), charCounts([body]));
        });

        it('wraps a long line with a marker, every word kept', () => {
            const body =
                'Notes: this has a ■ marker and then a very long tail of words ' +
                'that keeps going past the edge of the quote';
            const lines = quote(body);
            assert.ok(lines.length > 1);
            assert.deepEqual(charCounts(lines), charCounts([body]));
        });

        it('joins prose with a box character used as a dash into its paragraph', () => {
            assert.deepEqual(quote('first line of text\nword ─ word\nlast line'), [
                ' BA> first line of text word ─ word last line',
            ]);
        });
    });

    describe('indented prose', () => {
        it('quotes a short indented line as it is', () => {
            assert.deepEqual(quote('    short indented', { cols: 40 }), [
                ' BA>     short indented',
            ]);
        });

        it('wraps an overlong one with its indent, every word kept', () => {
            assert.deepEqual(
                quote('    indented text that is long and longer still', { cols: 20 }),
                [
                    ' BA>     indented',
                    ' BA>     text that',
                    ' BA>     is long and',
                    ' BA>     longer',
                    ' BA>     still',
                ]
            );
        });

        it('wraps without the indent when it leaves too little room (the #1273 example)', () => {
            //  was " BA>     i"
            assert.deepEqual(quote('    indented text that is long', { cols: 15 }), [
                ' BA> indented',
                ' BA> text that',
                ' BA> is long',
            ]);
        });

        it('keeps a deep indent on the first line only', () => {
            const body = ' '.repeat(28) + 'deeply indented words go here and on';
            assert.deepEqual(quote(body, { cols: 40 }), [
                ' BA> ' + ' '.repeat(28) + 'deeply',
                ' BA> indented words go here and on',
            ]);
        });

        it('wraps CJK in an indented line by display width', () => {
            const body =
                '    我们的电子公告板系统已经运行了很多年，每天都有新的用户加入讨论。';
            const lines = quote(body, { cols: 30 });
            assert.deepEqual(lines, [
                ' BA>     我们的电子公告板系统',
                ' BA>     已经运行了很多年，每',
                ' BA>     天都有新的用户加入讨',
                ' BA>     论。',
            ]);
            lines.forEach(l => assert.ok(renderStringLength(l) <= 30, l));
        });

        it('expands a tab indent when it wraps', () => {
            assert.deepEqual(
                quote('\tTab indented prose that goes on and on and on', { cols: 30 }),
                [
                    ' BA>     Tab indented prose',
                    ' BA>     that goes on and on',
                    ' BA>     and on',
                ]
            );
        });

        it('is never joined with the lines around it', () => {
            const body =
                'prose line\n    indented line that is long enough to wrap here\nmore prose';
            assert.deepEqual(quote(body, { cols: 30 }), [
                ' BA> prose line',
                ' BA>     indented line that is',
                ' BA>     long enough to wrap',
                ' BA>     here',
                ' BA> more prose',
            ]);
        });

        it('wraps an indented signature line too', () => {
            const body = 'Body\n-- \n    Signature indented line that is long enough';
            assert.deepEqual(quote(body, { cols: 30 }), [
                ' BA> Body',
                ' BA> -- ',
                ' BA>     Signature indented',
                ' BA>     line that is long',
                ' BA>     enough',
            ]);
        });
    });

    describe('coded prose', () => {
        it('is still joined into the paragraph it continues', () => {
            const body = 'Some prose here\n|03colored continuation of it\nand more';
            assert.deepEqual(quote(body), [
                ' BA> Some prose here |03colored continuation of it and more',
            ]);
        });

        it('with ANSI colour, is joined the same way', () => {
            const body = 'Some prose here\n\x1b[1mbold continuation\x1b[0m of it';
            assert.deepEqual(quote(body), [
                ' BA> Some prose here \x1b[1mbold continuation\x1b[0m of it',
            ]);
        });
    });

    describe('every word is kept', () => {
        const samples = [
            '    indented text that is long and goes on for quite a while yet, ' +
                'with a fairly_long_word_in_it and more words after',
            '\tTab indented, then words: alpha beta gamma delta epsilon zeta eta theta',
            ' '.repeat(30) + 'deeply indented words with a longishwordhere and more',
            '    我们的电子公告板系统已经运行了很多年，每天都有新的用户加入讨论。 and English',
            'Café au lait with crème brûlée is what we had that evening\n' +
                'at the naïve little bistro on the rue de la Paix. Über good, ça va.\n' +
                'Señor Muñoz and Ångström façade déjà vu: Ærø, Øresund, œuvre.',
        ];
        for (let cols = 12; cols <= 80; cols += 7) {
            it(`at a width of ${cols}`, () => {
                samples.forEach(body => {
                    assert.deepEqual(
                        charCounts(quote(body, { cols })),
                        charCounts(body.split('\n')),
                        body
                    );
                });
            });
        }
    });

    describe('paths that do not change', () => {
        //  expected lines captured from the code before #1273 (less the
        //  space where a line breaks, which #1374 drops)

        it("a caller's own quote prefix: everything wraps as before", () => {
            const opts = { cols: 30, quotePrefix: '> ' };
            assert.deepEqual(
                quote(
                    '┌──────────────────────────────────────┐\n' +
                        '│ a box with text inside it that is long │',
                    opts
                ),
                [
                    '> ┌───────────────────────────',
                    '> ───────────┐ │ a box with',
                    '> text inside it that is long',
                    '> │',
                ]
            );
            assert.deepEqual(
                quote('    indented text that is long and longer still here', opts),
                ['>     indented text that is', '> long and longer still here']
            );
        });

        it('an ANSI message', () => {
            const message = new Message({
                fromUserName: 'Bryan Ashby',
                message:
                    '\x1b[1mA\x1b[0m\x1b[2mB\x1b[0m\x1b[3mC\x1b[0m\x1b[4mD Café ─── \x1b[0m',
            });
            return new Promise((resolve, reject) => {
                message.getQuoteLines(
                    { termWidth: 80, termHeight: 25, cols: 40 },
                    (err, lines, focus, isAnsi) => {
                        try {
                            assert.ifError(err);
                            assert.equal(isAnsi, true);
                            assert.deepEqual(lines, [
                                '\x1b[1mA\x1b[2mB\x1b[0mC\x1b[4mD Café ─── \x1b[0m \x1b[40m' +
                                    ' '.repeat(25),
                                '\x1b[40m\x1b[0;39;49m',
                            ]);
                            assert.deepEqual(focus, [
                                '\x1b[1;39;49m>\x1b[1m\x1b[2mB\x1b[0mC\x1b[4mD Café ─── \x1b[0m \x1b[40m' +
                                    ' '.repeat(25),
                                '\x1b[1;39;49m>\x1b[40m',
                            ]);
                            resolve();
                        } catch (e) {
                            reject(e);
                        }
                    }
                );
            });
        });
    });
});
