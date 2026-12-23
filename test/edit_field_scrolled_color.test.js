'use strict';

const { strict: assert } = require('assert');

const { EditTextView } = require('../core/edit_text_view.js');

//
//  A live colour input line that scrolls: a |## code that has left the
//  window on the left still colours the text drawn after it (#1055).
//

//  a terminal that keeps the SGR state each character was drawn in
function makeClient() {
    const term = { termWidth: 80, termHeight: 25, col: 1, sgr: [], cells: new Map() };
    term.write = term.rawWrite = s => {
        const re = /\x1b\[([0-9;?]*)([A-Za-z])|([^\x1b])/g;
        let m;
        while ((m = re.exec(String(s)))) {
            if ('H' === m[2]) {
                term.col = parseInt(m[1].split(';')[1], 10) || 1;
            } else if ('m' === m[2]) {
                for (const p of m[1].split(';').map(Number)) {
                    term.sgr = 0 === p ? [] : [...term.sgr, p];
                }
            } else if (m[3]) {
                const fg = term.sgr.filter(p => p >= 30 && p <= 37).pop();
                const bold = term.sgr.includes(1);
                term.cells.set(term.col++, { ch: m[3], fg, bold });
            }
        }
    };
    return {
        term,
        user: { username: 'Sysop' },
        log: { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} },
    };
}

describe('a scrolled live colour input line keeps its colour', function () {
    let SysopChat;
    let savedTimeout;

    before(function () {
        SysopChat = require('../core/sysop_chat.js').getModule;
    });

    beforeEach(function () {
        savedTimeout = {
            setTimeout: global.setTimeout,
            clearTimeout: global.clearTimeout,
        };
        global.setTimeout = () => 0;
        global.clearTimeout = () => {};
    });
    afterEach(function () {
        global.setTimeout = savedTimeout.setTimeout;
        global.clearTimeout = savedTimeout.clearTimeout;
    });

    function type(text) {
        const client = makeClient();
        const input = new EditTextView({
            client,
            id: 2,
            position: { row: 22, col: 1 },
            dimens: { width: 20 },
            maxLength: 200,
        });
        const mod = Object.create(SysopChat.prototype);
        mod.client = client;
        mod.config = {};
        mod._enableLiveColorOnInput(input);
        input.setFocus(true);
        for (const ch of text) {
            input.onKeyPress(ch);
        }
        return { input, term: client.term };
    }

    //  the first cell of the window, after a write and after a full redraw
    function check(text) {
        const red = type('|12x').term.cells.get(1);
        const { input, term } = type(text);
        for (const draw of [() => {}, () => input.redraw()]) {
            draw();
            const { fg, bold } = term.cells.get(1);
            assert.deepEqual({ fg, bold }, { fg: red.fg, bold: red.bold });
        }
    }

    it('when the code has scrolled out on the left', function () {
        check('|12hello world, this is a long line');
    });

    it('when an earlier colour was replaced before the window', function () {
        check('|10ab|12hello world, this is a long line');
    });

    it('without live colour, the code stays text', function () {
        const input = new EditTextView({
            client: makeClient(),
            id: 2,
            position: { row: 22, col: 1 },
            dimens: { width: 6 },
            maxLength: 200,
        });
        input.setFocus(true);
        for (const ch of '|12abcdefgh') {
            input.onKeyPress(ch);
        }
        assert.equal(input._codesBefore('|12abcdefgh', 5), '');
    });

    //  an ordinary live colour field, not sysop chat
    it('in a live colour field with no prefix', function () {
        const client = makeClient();
        const input = new EditTextView({
            client,
            id: 2,
            position: { row: 22, col: 1 },
            dimens: { width: 20 },
            maxLength: 200,
        });
        input.itemFormat = '{text}';
        input.setFocus(true);
        for (const ch of '|12hello world, this is a long line') {
            input.onKeyPress(ch);
        }
        const red = type('|12x').term.cells.get(1);
        input.redraw();
        const { fg, bold } = client.term.cells.get(1);
        assert.deepEqual({ fg, bold }, { fg: red.fg, bold: red.bold });
    });
});
