'use strict';

const { strict: assert } = require('assert');

const { EditTextView } = require('../core/edit_text_view');

//
//  Issue #1056: in sysop chat's input line the cursor jumped right while
//  moving left through a colour code that had collapsed (drawn as its colour,
//  not as typed). The patched _repositionCursor() measures the text before the
//  cursor with PipeCodes.width(); a cursor inside a complete |## code cut the
//  code in two, and the part before the cut ('|0') measured as literal text
//  although the code as drawn takes no columns.
//
//  A field of the issue's repro: prefix '> ' (two columns) on a view at
//  column 3, so a display column of n is screen column 5 + n.
//

const FIELD_COL = 3;
const PREFIX_COLS = 2;
const SCREEN_OF = n => FIELD_COL + PREFIX_COLS + n;

function makeClient() {
    const term = {
        termWidth: 80,
        termHeight: 25,
        cursor: { row: 1, col: 1 },
        sgr: '',
        cells: new Map(),
    };
    const consume = s => {
        s = Buffer.isBuffer(s) ? s.toString('latin1') : String(s);
        let i = 0;
        while (i < s.length) {
            if ('\x1b' === s[i] && '[' === s[i + 1]) {
                let j = i + 2;
                while (j < s.length && /[0-9;?]/.test(s[j])) {
                    ++j;
                }
                if ('H' === s[j]) {
                    const [row, col] = s.slice(i + 2, j).split(';');
                    term.cursor = {
                        row: parseInt(row, 10) || 1,
                        col: parseInt(col, 10) || 1,
                    };
                } else if ('m' === s[j]) {
                    term.sgr = s.slice(i, j + 1);
                }
                i = j + 1;
                continue;
            }
            term.cells.set(`${term.cursor.row},${term.cursor.col}`, s[i]);
            ++term.cursor.col;
            ++i;
        }
    };
    term.write = consume;
    term.rawWrite = consume;
    return {
        term,
        user: { username: 'Sysop' },
        log: { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} },
    };
}

//  setTimeout stand-in: the editors' 300 ms collapse runs on '<tick>' only
function fakeTimers() {
    const pending = new Map();
    let next = 1;
    const saved = { setTimeout: global.setTimeout, clearTimeout: global.clearTimeout };
    global.setTimeout = fn => {
        pending.set(next, fn);
        return next++;
    };
    global.clearTimeout = id => pending.delete(id);
    return {
        tick() {
            const fns = [...pending.values()];
            pending.clear();
            fns.forEach(fn => fn());
        },
        restore() {
            global.setTimeout = saved.setTimeout;
            global.clearTimeout = saved.clearTimeout;
        },
    };
}

describe('sysop chat: the cursor inside a collapsed colour code (#1056)', function () {
    let SysopChat;
    let timers;

    before(function () {
        SysopChat = require('../core/sysop_chat').getModule;
    });

    beforeEach(function () {
        timers = fakeTimers();
    });

    afterEach(function () {
        timers.tick();
        timers.restore();
    });

    function makeInput({ width = 20, prefixFormat = '> ' } = {}) {
        const client = makeClient();
        const input = new EditTextView({
            client,
            id: 2,
            position: { row: 22, col: FIELD_COL },
            dimens: { width, height: 1 },
            maxLength: 200,
        });
        input.prefixFormat = prefixFormat;
        const module = { client, config: {} };
        SysopChat.prototype._enableLiveColorOnInput.call(module, input);
        input.setFocus(true);
        return { client, input, term: client.term };
    }

    function type(input, text) {
        for (const ch of text) {
            input.onKeyPress(ch);
        }
    }

    function left(input, times = 1) {
        for (let n = 0; n < times; ++n) {
            input.onKeyPress(null, { name: 'left arrow' });
        }
    }

    //  Pressing Left from the end; what the terminal cursor ends up at each
    //  step, as field column and as screen column
    function walkLeft(input, term, text, times) {
        type(input, text);
        timers.tick(); //  the code collapses, as it does after a pause
        const got = [];
        for (let n = 0; n <= times; ++n) {
            if (n > 0) {
                left(input);
            }
            got.push({
                pos: input.cursorPos.col,
                fieldCol: term.cursor.col - FIELD_COL,
                screenCol: term.cursor.col,
            });
        }
        return got;
    }

    it('stays on the code where the code is drawn, at every step', function () {
        const { input, term } = makeInput();
        const got = walkLeft(input, term, 'ab|07cd', 6);

        //  Buffer 'ab|07cd' collapsed is four columns: a b c d. The code takes
        //  none, so every buffer position inside it (3, 4) and at its end (5)
        //  is between 'b' and 'c'; positions 6 and 1 are after 'c' and after
        //  'a'. That is EditTextView's own mapping (its _bufferToDisplayCol(),
        //  which places the same cursor correctly).
        const want = [
            { pos: 7, fieldCol: 2 + 4, screenCol: SCREEN_OF(4) },
            { pos: 6, fieldCol: 2 + 3, screenCol: SCREEN_OF(3) },
            { pos: 5, fieldCol: 2 + 2, screenCol: SCREEN_OF(2) },
            { pos: 4, fieldCol: 2 + 2, screenCol: SCREEN_OF(2) },
            { pos: 3, fieldCol: 2 + 2, screenCol: SCREEN_OF(2) },
            { pos: 2, fieldCol: 2 + 2, screenCol: SCREEN_OF(2) },
            { pos: 1, fieldCol: 2 + 1, screenCol: SCREEN_OF(1) },
        ];
        assert.deepEqual(got, want);
    });

    it("agrees with EditTextView's own display column", function () {
        const { input, term } = makeInput();
        const got = walkLeft(input, term, 'ab|07cd', 6);
        for (const step of got) {
            assert.equal(
                step.fieldCol,
                input._prefixW + input._bufferToDisplayCol(step.pos),
                `buffer position ${step.pos}`
            );
        }
    });

    it('measures a code still being typed as typed', function () {
        //  No second digit yet: '|0' is text, drawn as typed, so the cursor
        //  walks through it column by column
        const { input, term } = makeInput();
        const got = walkLeft(input, term, 'ab|0', 3);
        assert.deepEqual(
            got.map(step => [step.pos, step.fieldCol]),
            [
                [4, 2 + 4],
                [3, 2 + 3],
                [2, 2 + 2],
                [1, 2 + 1],
            ]
        );
    });

    it('follows the code as it expands and collapses', function () {
        const { input, term } = makeInput();
        type(input, 'ab|07');
        //  Just typed: shown as typed (three columns, 'ab|07' is five)
        assert.equal(term.cursor.col, SCREEN_OF(2 + 3), 'expanded');

        //  Moving away collapses it: the next move sees no code at all
        left(input);
        assert.equal(
            term.cursor.col,
            SCREEN_OF(2),
            'collapsed: the code takes no columns'
        );

        left(input, 2);
        assert.equal(term.cursor.col, SCREEN_OF(2), 'inside the collapsed code');
    });

    it('does not scroll a short line with the cursor inside a code', function () {
        const { input } = makeInput();
        type(input, 'ab|07cd');
        timers.tick();
        for (let n = 0; n < 6; ++n) {
            left(input);
            assert.equal(
                input._scrollOffset,
                0,
                `buffer position ${input.cursorPos.col}`
            );
        }
    });
});
