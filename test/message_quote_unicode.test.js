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

const Baseline = JSON.parse(
    fs.readFileSync(
        path.join(__dirname, 'fixtures', 'message_quote_unicode', 'baseline.json'),
        'utf8'
    )
);

let Message;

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
    });

    Baseline.cases.forEach(c => {
        it(c.name, () => {
            assert.deepEqual(quote(c.body, c.options), c.expected);
        });
    });
});
