'use strict';

//  #1248: quote lines built from a message keep only text and colour, both
//  for a plain message (whose lines go to the quote builder's list as they
//  are) and for one whose ANSI renders to nothing.

const { strict: assert } = require('assert');

const ch = code => String.fromCharCode(code);
const ESC = ch(0x1b);
const CSI = `${ESC}[`;
const BEL = ch(0x07);
const FF = ch(0x0c);

/* eslint-disable no-control-regex */
const leftOver = lines =>
    lines
        .join('\n')
        .replace(/\x1b\[[0-9;]*m/g, '')
        .match(/[\x00\x07\x08\x0b\x0c\x1a\x1b\x80-\x9f]/g);
/* eslint-enable no-control-regex */

describe('Message.getQuoteLines(): control sequences (#1248)', () => {
    let Message;
    before(() => {
        Message = require('../core/message.js');
    });

    function quoteLines(body, cb) {
        const message = new Message({
            areaTag: 'general',
            toUserName: 'caller',
            fromUserName: 'Some One',
            subject: 'Hello',
            message: body,
        });
        message.getQuoteLines({ termWidth: 80, termHeight: 25, cols: 79 }, cb);
    }

    it('a plain message: the lines for the quote list carry no controls', done => {
        const body =
            `first line${FF}${CSI}2J${ESC}]0;title${BEL} end\r\n` +
            `second ${CSI}5S${CSI}8;1;1tline${ESC}c\r\n`;
        quoteLines(body, (err, lines, focusLines, isAnsi) => {
            assert.ifError(err);
            assert.equal(isAnsi, false);
            assert.equal(focusLines, null); //  the list shows these lines themselves
            assert.equal(leftOver(lines), null, JSON.stringify(lines));
            const text = lines.join('\n');
            assert.ok(text.includes('first line end'), JSON.stringify(lines));
            assert.ok(text.includes('second line'), JSON.stringify(lines));
            done();
        });
    });

    it('an ANSI message that renders to nothing is not quoted as it is', done => {
        //  isAnsi(), and nothing left once the controls are gone
        const body = `${CSI}1;5r`.repeat(4) + `${ESC}]0;title${BEL}`;
        quoteLines(body, (err, lines, focusLines, isAnsi) => {
            assert.ifError(err);
            assert.equal(isAnsi, true);
            assert.equal(leftOver(lines), null, JSON.stringify(lines));
            assert.equal(leftOver(focusLines), null, JSON.stringify(focusLines));
            assert.ok(!lines.join('').includes('title'));
            done();
        });
    });
});
