'use strict';

const { strict: assert } = require('assert');
const fs = require('fs');
const path = require('path');

//
//  Quoting non-Latin plain text: CJK prose with and without spaces, mixed
//  CJK and ASCII, full-width punctuation, emoji (ZWJ sequences, skin tones),
//  Cyrillic, Greek, Hebrew, Arabic, Thai and decomposed combining marks.
//
//  The expected lines in the fixture were captured by running getQuoteLines()
//  before #1273 changed how pre-formatted lines are detected and handled, and
//  are never written by hand: a change to quoting must leave them as they are.
//  Each sample is quoted as one long line, as a paragraph split over two
//  lines, and as an existing quote ("XY> "), at 40 and 79 columns, with and
//  without the sender's quote prefix.
//
//  Each case is also checked to keep every character of the text (white
//  space and quote prefixes aside), to never leave half a surrogate pair and
//  to fit in its columns.
//

const Baseline = JSON.parse(
    fs.readFileSync(
        path.join(__dirname, 'fixtures', 'message_quote_unicode', 'baseline.json'),
        'utf8'
    )
);

let Message;
let renderStringLength;

//  The characters of |lines| other than white space, quote prefixes
//  (" BA> ", "XY> ") left out, counted
function charCounts(lines) {
    const counts = new Map();
    lines.forEach(line => {
        const text = line.replace(/^ ?BA> /, '').replace(/^ ?XY> /, '');
        for (const ch of text.replace(/\s+/g, '')) {
            counts.set(ch, (counts.get(ch) || 0) + 1);
        }
    });
    return [...counts.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

const LONE_SURROGATE_RE =
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function quote(body, extra) {
    const message = new Message({ fromUserName: 'Bryan Ashby', message: body });
    let result;
    message.getQuoteLines(
        Object.assign({ termWidth: 80, termHeight: 25 }, extra),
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

describe('Message.getQuoteLines: Unicode plain text baselines', () => {
    before(() => {
        Message = require('../core/message.js');
        ({ renderStringLength } = require('../core/string_util.js'));
    });

    Baseline.cases.forEach(c => {
        it(c.name, () => {
            const lines = quote(c.body, c.options);
            assert.deepEqual(lines, c.expected);
        });

        it(`${c.name}: keeps every character, never half a surrogate pair, fits`, () => {
            const lines = quote(c.body, c.options);
            assert.deepEqual(charCounts(lines), charCounts(c.body.split('\n')));
            lines.forEach(line => assert.ok(!LONE_SURROGATE_RE.test(line), line));
            lines.forEach(line =>
                assert.ok(renderStringLength(line) <= c.options.cols, line)
            );
        });
    });
});
