'use strict';

const { strict: assert } = require('assert');

//
//  #1266: quoting a plain text message in the full screen editor reflows its
//  prose, and joined lines that are not prose into it: a tear line with no
//  text ("--- ") and the origin line below it, existing quote lines (which
//  lost their prefix), signatures and list items. Blank lines came out in
//  the wrong place or doubled. The trailer (tear line, tagline, origin) is
//  now quoted, each line on its own; it was mostly left out before.
//
//  getQuoteLines() is the real one; the quote prefix comes from the sender's
//  name ("Bryan Ashby" -> " BA> ").
//

let Message;

function quote(body, extra = {}) {
    const message = new Message({ fromUserName: 'Bryan Ashby', message: body });
    let result;
    message.getQuoteLines(
        Object.assign({ termWidth: 80, termHeight: 25, cols: 60 }, extra),
        (err, quoteLines, focusQuoteLines, replyIsAnsi) => {
            assert.ifError(err);
            assert.equal(replyIsAnsi, false);
            result = quoteLines;
        }
    );
    //  the plain text path calls back synchronously
    assert.ok(Array.isArray(result));
    return result;
}

describe('Message.getQuoteLines: plain text structure lines (#1266)', () => {
    before(() => {
        Message = require('../core/message.js');
    });

    describe('tear line and origin', () => {
        it('quotes a tear line with no text and the origin, each on its own line', () => {
            //  as imported from FTN: the paragraph, a blank line, "--- ", origin
            const body =
                'This is a paragraph\nacross two lines.\n' +
                '\r\n--- \r\n * Origin: Postbus 7 (21:1/146)\r\n';
            assert.deepEqual(quote(body), [
                ' BA> This is a paragraph across two lines.',
                ' BA> ',
                ' BA> ---',
                ' BA>  * Origin: Postbus 7 (21:1/146)',
            ]);
        });

        it('does not join a tear line straight below the text into it', () => {
            const body = 'The last line of text\n--- \r\n * Origin: Some BBS (1:2/3)\r\n';
            assert.deepEqual(quote(body), [
                ' BA> The last line of text',
                ' BA> ---',
                ' BA>  * Origin: Some BBS (1:2/3)',
            ]);
        });

        it('quotes a bare "---" tear line and its origin on their own lines', () => {
            const body = 'Some text here\nmore text\n---\n * Origin: Bare BBS (1:2/3)\n';
            assert.deepEqual(quote(body), [
                ' BA> Some text here more text',
                ' BA> ---',
                ' BA>  * Origin: Bare BBS (1:2/3)',
            ]);
        });

        it('quotes an origin line with no tear line on its own line', () => {
            const body = 'Some text here\nmore text\n * Origin: No Tear BBS (1:2/3)\n';
            assert.deepEqual(quote(body), [
                ' BA> Some text here more text',
                ' BA>  * Origin: No Tear BBS (1:2/3)',
            ]);
        });

        it('quotes a "--- text" tear line and origin, with the blank line between', () => {
            const body =
                'Hello there.\n\r\n--- Mystic BBS v1.12\r\n * Origin: Some BBS (1:2/3)\r\n';
            assert.deepEqual(quote(body), [
                ' BA> Hello there.',
                ' BA> ',
                ' BA> --- Mystic BBS v1.12',
                ' BA>  * Origin: Some BBS (1:2/3)',
            ]);
        });

        it('adds no blank line ahead of the text when the tear line follows it', () => {
            const body = 'Hello there.\n--- GoldED+/LNX 1.1.5\n * Origin: Z (2:3/4)\n';
            assert.deepEqual(quote(body), [
                ' BA> Hello there.',
                ' BA> --- GoldED+/LNX 1.1.5',
                ' BA>  * Origin: Z (2:3/4)',
            ]);
        });

        it('wraps a long origin line rather than cutting it', () => {
            const origin = ` * Origin: ${'Long Board Name '.repeat(4)}(21:1/100)`;
            const lines = quote(`Text\n--- \n${origin}\n`);
            assert.deepEqual(lines.slice(0, 2), [' BA> Text', ' BA> ---']);
            assert.ok(lines[2].startsWith(' BA>  * Origin: Long Board Name'));
            assert.equal(
                lines
                    .slice(2)
                    .map(l => l.slice(5))
                    .join('')
                    .replace(/\s+/g, ' '),
                origin.replace(/\s+/g, ' ')
            );
        });

        it('leaves SEEN-BY and kludge lines in the trailer out', () => {
            const kludge = String.fromCharCode(1) + 'PATH: 1/2';
            const body = `Text\n--- X\n * Origin: Y (1:2/3)\nSEEN-BY: 1/2 3/4\n${kludge}\n`;
            assert.deepEqual(quote(body), [
                ' BA> Text',
                ' BA> --- X',
                ' BA>  * Origin: Y (1:2/3)',
            ]);
        });

        it('keeps a "---" line in the middle of the message on its own line', () => {
            const body = 'Text\n---\nMore text after a divider\n';
            assert.deepEqual(quote(body), [
                ' BA> Text',
                ' BA> ---',
                ' BA> More text after a divider',
            ]);
        });

        it('keeps quoted tear and origin lines on their own lines, prefix and all', () => {
            const body =
                ' AB> --- Their tearline\n AB>  * Origin: Theirs (1:2/3)\nMy text\n';
            assert.deepEqual(quote(body), [
                ' BA> AB> --- Their tearline',
                ' BA> AB>  * Origin: Theirs (1:2/3)',
                ' BA> My text',
            ]);
        });
    });

    describe('existing quotes', () => {
        it('keeps the prefix on every line of an existing quote', () => {
            const body =
                ' AB> An existing quote, line one\n AB> and line two\n\nMy reply.\n';
            assert.deepEqual(quote(body), [
                ' BA> AB> An existing quote, line one',
                ' BA> AB> and line two',
                ' BA> ',
                ' BA> My reply.',
            ]);
        });

        it('keeps nested prefixes', () => {
            const body =
                ' CD> AB> Deep quote one\n CD> AB> deep quote two\n CD> Shallow quote\nNew text\n';
            assert.deepEqual(quote(body), [
                ' BA> CD> AB> Deep quote one',
                ' BA> CD> AB> deep quote two',
                ' BA> CD> Shallow quote',
                ' BA> New text',
            ]);
        });

        it('does not merge quotes without a leading space into the text', () => {
            const body = 'AB> initials, no space\n> internet style\n>> nested\nReply\n';
            assert.deepEqual(quote(body), [
                ' BA> AB> initials, no space',
                ' BA> > internet style',
                ' BA> >> nested',
                ' BA> Reply',
            ]);
        });

        it('wraps an overlong quote line with its own prefix, running on into the next', () => {
            const body =
                ' AB> one two three four five six seven eight nine ten eleven twelve\n' +
                ' AB> thirteen fourteen\n';
            assert.deepEqual(quote(body), [
                ' BA> AB> one two three four five six seven eight nine ten ',
                ' BA> AB> eleven twelve thirteen fourteen',
            ]);
        });

        it('does not put a quote prefix on the wrapped text above a quote', () => {
            const body =
                'Some leading text that is long enough to need wrapping when quoted\n' +
                ' AB> quoted right after\n';
            assert.deepEqual(quote(body), [
                ' BA> Some leading text that is long enough to need wrapping ',
                ' BA> when quoted',
                ' BA> AB> quoted right after',
            ]);
        });

        it('takes longer "word>" or "a_b>" starts of lines as prose', () => {
            const body = 'four> words here\na_b> and\nmore\n';
            assert.deepEqual(quote(body), [' BA> four> words here a_b> and more']);
        });

        it('takes initials of three as a quote', () => {
            assert.deepEqual(quote(' FJS> three initials\nReply\n'), [
                ' BA> FJS> three initials',
                ' BA> Reply',
            ]);
        });

        it('takes "x>5" at the start of a line as prose, not a quote', () => {
            const body = 'x>5 is\nclearly too big\n';
            assert.deepEqual(quote(body), [' BA> x>5 is clearly too big']);
        });
    });

    describe('other lines', () => {
        it('keeps the signature delimiter and signature lines on their own lines', () => {
            const body = 'Body line one\nline two\n\n-- \nBryan\nhttps://example.com\n';
            assert.deepEqual(quote(body), [
                ' BA> Body line one line two',
                ' BA> ',
                ' BA> -- ',
                ' BA> Bryan',
                ' BA> https://example.com',
            ]);
        });

        it('starts each list item on a new line', () => {
            const body = 'My list:\n- one\n- two that\n  continues\n1. numbered\n';
            assert.deepEqual(quote(body), [
                ' BA> My list:',
                ' BA> - one',
                ' BA> - two that   continues',
                ' BA> 1. numbered',
            ]);
        });

        it('takes a line of only spaces as a paragraph break, in place', () => {
            const body = 'Para one\n   \nPara two\n';
            assert.deepEqual(quote(body), [' BA> Para one', ' BA> ', ' BA> Para two']);
        });

        it('keeps one blank line for each blank line in the message', () => {
            const body = '\n\nPara one\n\n\nPara two\n\n';
            assert.deepEqual(quote(body), [
                ' BA> Para one',
                ' BA> ',
                ' BA> ',
                ' BA> Para two',
            ]);
        });

        it('adds no blank line after a pre-formatted line', () => {
            assert.deepEqual(quote('a\tb\tc\n'), [' BA> a\tb\tc']);
        });

        it('quotes CRLF and LF text the same', () => {
            const lf = 'Line one\nline two\n\nPara two\n * Origin: X (1:2/3)\n';
            assert.deepEqual(quote(lf.replace(/\n/g, '\r\n')), quote(lf));
            assert.deepEqual(quote(lf), [
                ' BA> Line one line two',
                ' BA> ',
                ' BA> Para two',
                ' BA>  * Origin: X (1:2/3)',
            ]);
        });

        it('still reflows the lines of a paragraph', () => {
            const body = 'Para one line a\npara one line b\n\nPara two\n';
            assert.deepEqual(quote(body), [
                ' BA> Para one line a para one line b',
                ' BA> ',
                ' BA> Para two',
            ]);
        });

        it('uses a given quote prefix the same way', () => {
            const body = '> quoted\nMy reply\n--- \n * Origin: X (1:2/3)\n';
            assert.deepEqual(quote(body, { quotePrefix: '> ' }), [
                '> > quoted',
                '> My reply',
                '> ---',
                '>  * Origin: X (1:2/3)',
            ]);
        });
    });

    describe('a tear line only at the end', () => {
        it('keeps the text after a "--- text" line in the middle of the message', () => {
            const body = 'a\n--- Foo\nb\n * Origin: x (1:2/3)\n';
            assert.deepEqual(quote(body), [
                ' BA> a',
                ' BA> --- Foo',
                ' BA> b',
                ' BA>  * Origin: x (1:2/3)',
            ]);
        });

        it('keeps the rest of a note after a "--- heading ---" line', () => {
            const body = 'Part one\n\n--- Part two ---\n\nMore text\n';
            assert.deepEqual(quote(body, { quotePrefix: '> ' }), [
                '> Part one',
                '> ',
                '> --- Part two ---',
                '> ',
                '> More text',
            ]);
        });

        it('keeps a markdown rule between lines of a note on its own line', () => {
            const body = 'Intro\n---\nMore text\n';
            assert.deepEqual(quote(body, { quotePrefix: '> ' }), [
                '> Intro',
                '> ---',
                '> More text',
            ]);
        });

        it('quotes a bare tear line and the tagline after it, each on its own line', () => {
            const tagline =
                ' ' +
                String.fromCharCode(0xfe) +
                ' Synchronet ' +
                String.fromCharCode(0xfe) +
                ' Vertrauen';
            const body = `Hi there\n---\n${tagline}\n`;
            assert.deepEqual(quote(body), [
                ' BA> Hi there',
                ' BA> ---',
                ` BA> ${tagline}`,
            ]);
        });

        it('finds the tear line for the reader only at the end', () => {
            const tail = '--- Mystic BBS v1.12\r\n * Origin: Some BBS (1:2/3)\r\n';
            assert.equal(Message.getTearLinePosition(`text\r\n${tail}`), 6);
            assert.equal(Message.getTearLinePosition('a\n--- Foo\nb\n'), -1);
            //  coloured trailer lines, as in an ANSI message
            const esc = String.fromCharCode(0x1b);
            assert.equal(
                Message.getTearLinePosition(
                    `a\n--- X\n${esc}[1;30m * Origin: Y (1:2/3)\n`
                ),
                2
            );
        });
    });

    describe('narrow quotes', () => {
        const words = 'hello world this is a longer paragraph of text';

        //  every word of |text| is in |lines|, in order, once prefixes are removed
        function assertAllWords(lines, prefixRe, text) {
            const got = lines
                .map(l => l.replace(prefixRe, ''))
                .join(' ')
                .split(/\s+/)
                .filter(w => w.length > 0);
            assert.deepEqual(
                got,
                text.split(/\s+/).filter(w => w.length > 0)
            );
        }

        for (const cols of [1, 5, 14]) {
            it(`keeps every word at a width of ${cols}`, () => {
                const lines = quote(words, { cols });
                assert.ok(lines.length > 1);
                assertAllWords(lines, /^ BA> /, words);
            });
        }

        it('keeps every word of a deeply nested quote', () => {
            //  14 levels: too little room to repeat the prefixes on each line
            const prefix = 'ABC> '.repeat(14);
            const lines = quote(` ${prefix}${words}\n`, { cols: 60 });
            assert.ok(lines.every(l => l.length <= 60));
            assertAllWords(lines, /^ BA> /, `${prefix}${words}`);
        });

        it('keeps every word with a long quote prefix', () => {
            const quotePrefix = 'a-very-long-quote-prefix-for-this-note> ';
            const lines = quote(words, { cols: 45, quotePrefix });
            assert.ok(lines.every(l => l.startsWith(quotePrefix)));
            assertAllWords(
                lines.map(l => l.slice(quotePrefix.length)),
                /^/,
                words
            );
        });
    });

    describe('other quoted lines', () => {
        it('keeps a quoted line with pipe codes off the line after it', () => {
            //  pre-formatted, as master had it: not run on into the next
            //  line; too long to fit, it wraps (nothing is cut)
            const body =
                ' AB> |14Yellow|07 and a lot more text after it, enough to wrap\n' +
                ' AB> next line\n';
            assert.deepEqual(quote(body), [
                ' BA> AB> |14Yellow|07 and a lot more text after it, enough ',
                ' BA> AB> to wrap',
                ' BA> AB> next line',
            ]);
        });

        it('keeps a short quoted line with pipe codes as it is', () => {
            const body = ' AB> |14Yellow|07   spaced\n AB> next line\n';
            assert.deepEqual(quote(body), [
                ' BA> AB> |14Yellow|07   spaced',
                ' BA> AB> next line',
            ]);
        });

        it('keeps a quoted line with a tab as it is', () => {
            assert.deepEqual(quote(' AB> a\tb\n'), [' BA> AB> a\tb']);
        });

        it('takes a lone CR as a line end', () => {
            //  reflowed like the same lines ended with LF
            assert.deepEqual(quote('Line one\rline two\n'), [' BA> Line one line two']);
        });

        it('quotes lone CR text as it does LF text, every word kept', () => {
            const lf =
                'alpha\nbeta gamma\ndelta\n\nMy list:\n- one\n- two\n AB> quoted\n';
            const cr = lf.replace(/\n/g, '\r');
            const lines = quote(cr);
            assert.deepEqual(lines, quote(lf));
            assert.deepEqual(lines, [
                ' BA> alpha beta gamma delta',
                ' BA> ',
                ' BA> My list:',
                ' BA> - one',
                ' BA> - two',
                ' BA> AB> quoted',
            ]);
            assert.ok(lines.every(l => !l.includes('\r')));
        });
    });

    describe('trailer line ends and edges', () => {
        const SUB = String.fromCharCode(0x1a);
        const tagline = ' ' + String.fromCharCode(0xfe) + ' Synchronet';

        it('finds a bare tear line and tagline in CR LF text for the reader', () => {
            assert.equal(Message.getTearLinePosition(`body\r\n---\r\n${tagline}\r\n`), 6);
            assert.equal(Message.getTearLinePosition(`body\n---\n${tagline}\n`), 5);
        });

        it('finds the tear line for the reader with a DOS end of file after it', () => {
            assert.equal(
                Message.getTearLinePosition(`a\r\n--- x\r\n * Origin: F\r\n${SUB}`),
                3
            );
        });

        it('quotes a trailer with lone CR line ends, each line on its own', () => {
            assert.deepEqual(quote('a b\r--- x\r * Origin: Foo\r'), [
                ' BA> a b',
                ' BA> --- x',
                ' BA>  * Origin: Foo',
            ]);
        });

        it('adds no blank line after the origin or for a DOS end of file', () => {
            const expected = [' BA> a', ' BA> --- x', ' BA>  * Origin: F'];
            assert.deepEqual(quote('a\n--- x\n * Origin: F\n\nSEEN-BY: 1/2'), expected);
            assert.deepEqual(quote(`a\r\n--- x\r\n * Origin: F\r\n${SUB}`), expected);
        });

        it('leaves the trailer out when quoting with no prefix', () => {
            const body = 'a\n--- x\n * Origin: F\n';
            assert.deepEqual(quote(body, { includePrefix: false }), ['a']);
            assert.deepEqual(quote(body, { quotePrefix: '' }), ['a']);
        });
    });
});
