'use strict';

const { strict: assert } = require('assert');

//
//  #1266: quoting a plain text message in the full screen editor reflows its
//  prose, and joined lines that are not prose into it: a tear line with no
//  text ("--- ") and the origin line below it, existing quote lines (which
//  lost their prefix), signatures and list items. Blank lines came out in
//  the wrong place or doubled.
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
        it('leaves out a tear line with no text and the origin below it', () => {
            //  as imported from FTN: the paragraph, a blank line, "--- ", origin
            const body =
                'This is a paragraph\nacross two lines.\n\n' +
                '\r\n--- \r\n * Origin: Postbus 7 (21:1/146)\r\n';
            assert.deepEqual(quote(body), [' BA> This is a paragraph across two lines.']);
        });

        it('does not join a tear line straight below the text into it', () => {
            const body = 'The last line of text\n--- \r\n * Origin: Some BBS (1:2/3)\r\n';
            assert.deepEqual(quote(body), [' BA> The last line of text']);
        });

        it('leaves out a bare "---" tear line and its origin', () => {
            const body = 'Some text here\nmore text\n---\n * Origin: Bare BBS (1:2/3)\n';
            assert.deepEqual(quote(body), [' BA> Some text here more text']);
        });

        it('leaves out an origin line at the end with no tear line', () => {
            const body = 'Some text here\nmore text\n * Origin: No Tear BBS (1:2/3)\n';
            assert.deepEqual(quote(body), [' BA> Some text here more text']);
        });

        it('adds no blank lines where the tear line was', () => {
            const body =
                'Hello there.\n\n\r\n--- Mystic BBS v1.12\r\n * Origin: Some BBS (1:2/3)\r\n';
            assert.deepEqual(quote(body), [' BA> Hello there.']);
        });

        it('adds no blank line ahead of the text when the tear line follows it', () => {
            const body = 'Hello there.\n--- GoldED+/LNX 1.1.5\n * Origin: Z (2:3/4)\n';
            assert.deepEqual(quote(body), [' BA> Hello there.']);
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
            ]);
        });
    });
});
