'use strict';

//  Note: ../core/config.js is patched in test/setup.js (Mocha --require).
//
//  #1248: text set into a MultiLineEditTextView (message bodies, file
//  descriptions) reaches the terminal with only text and colour left.

const { strict: assert } = require('assert');

const { MultiLineEditTextView } = require('../core/multi_line_edit_text_view.js');
const { ANSIEscapeParser } = require('../core/ansi_escape_parser.js');
const { parserThrowsOn } = require('./helpers/parser_throws.js');

const ch = code => String.fromCharCode(code);
const ESC = ch(0x1b);
const CSI = `${ESC}[`;
const BEL = ch(0x07);
const FF = ch(0x0c);

function makeClient(supports = () => false) {
    const writes = [];
    const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };
    return {
        writes,
        log,
        term: {
            termWidth: 80,
            termHeight: 25,
            outputEncoding: 'cp437',
            write: s => writes.push(String(s)),
            rawWrite: s => writes.push(String(s)),
        },
        terminalSupports: supports,
    };
}

function makeView(mode = 'preview', { width = 70, height = 20, supports } = {}) {
    const client = makeClient(supports);
    const view = new MultiLineEditTextView({
        client,
        mode,
        dimens: { width, height },
        position: { row: 1, col: 1 },
    });
    return { view, client };
}

function drawn(view, client) {
    client.writes.length = 0;
    view.redraw();
    return client.writes.join('');
}

//  the view's own writes are cursor positioning (ESC[r;cH), showing and
//  hiding the cursor, and SGR; nothing else may start with ESC, and no other
//  control may appear
function assertOnlyTextAndColour(out) {
    /* eslint-disable no-control-regex */
    const rest = out
        .replace(/\x1b\[[0-9]+;[0-9]+H/g, '')
        .replace(/\x1b\[\?25[hl]/g, '')
        .replace(/\x1b\[[0-9;]*m/g, '');
    const bad = rest.match(/[\x00\x07\x08\x0b\x0c\x1a\x1b\x80-\x9f]/g);
    /* eslint-enable no-control-regex */
    assert.equal(bad, null, JSON.stringify(out));
}

//  the two descriptions in #1248, built to their shape
const MML = 'FT145 MLO0L8d#.>L16d#<L32d#P32>L16d#L8c#<L8d#.>L16d#<L32d#P32>';
const BADAPPLE = `${MML.repeat(9)}${CSI}M${MML.repeat(9)}`;
const BLNDR = `blender demo pack 2023${FF}SAUCE00blndr2023c`;

describe('MultiLineEditTextView: text from elsewhere (#1248)', () => {
    it('setText() does not pass a line delete on (badapple.zip)', () => {
        const { view, client } = makeView();
        view.setText(BADAPPLE, { scrollMode: 'top' });
        const out = drawn(view, client);
        assert.ok(!out.includes(`${CSI}M`));
        assertOnlyTextAndColour(out);
        assert.equal(
            view.getData().replace(/\s/g, ''),
            MML.repeat(18).replace(/\s/g, '')
        );
    });

    it('setText() does not pass a form feed on (blndr2023c.zip)', () => {
        const { view, client } = makeView();
        view.setText(BLNDR, { scrollMode: 'top' });
        const out = drawn(view, client);
        assert.ok(!out.includes(FF));
        assert.ok(out.includes('blender demo pack 2023'));
    });

    it('setText() keeps colour and tabs, and keeps cursor forward as spaces', () => {
        const { view, client } = makeView();
        view.setText(`${CSI}1;36mcyan${CSI}0m\tx${CSI}3Cy${CSI}5S${CSI}8;1;1t${CSI}2J`, {
            scrollMode: 'top',
        });
        const out = drawn(view, client);
        assertOnlyTextAndColour(out);
        assert.ok(out.includes(`${CSI}1;36mcyan`));
        assert.ok(view.getData().includes('x   y'));
    });

    it('setText() keeps a colour split by a line break, as a terminal does', () => {
        const { view, client } = makeView();
        view.setText(`${CSI}0;1;33mtop${CSI}1;3\n4mblue`, { scrollMode: 'top' });
        const out = drawn(view, client);
        assertOnlyTextAndColour(out);
        assert.ok(out.includes(`${CSI}1;34mblue`), JSON.stringify(out));
        assert.equal(view.getData(), `${CSI}0;1;33mtop\r\n${CSI}1;34mblue`);
    });

    it('addText() cleans the same way', () => {
        const { view, client } = makeView();
        view.addText(`one${CSI}M${FF}${BEL}`);
        view.addText(`two${ESC}]0;title${BEL}${ESC}c${CSI}1;31mred`);
        const out = drawn(view, client);
        assertOnlyTextAndColour(out);
        assert.ok(out.includes('one') && out.includes('two'));
        assert.ok(out.includes(`${CSI}1;31mred`));
    });

    it('setAnsi() does not pass on what the canvas cannot replay', done => {
        const { view, client } = makeView();
        const input =
            `${CSI}1;31mred ${CSI}32mgreen ${CSI}33myellow ${CSI}34mblue` +
            `${ESC}c${ESC}]0;t${BEL}${FF}${CSI}5d${CSI}>0c${CSI}5;10r end`;
        view.setAnsi(input, { prepped: false, forceLineTerm: true }, err => {
            assert.ifError(err);
            const out = drawn(view, client);
            assertOnlyTextAndColour(out);
            for (const c of ['31m', '32m', '33m', '34m']) {
                assert.ok(out.includes(c), c);
            }
            assert.ok(out.includes('end'));
            done();
        });
    });

    it('setAnsi() cleans text given as prepped', done => {
        const { view, client } = makeView();
        const prepped = `${CSI}0;1;31mquoted${CSI}2J${FF}\r\n${ESC}]0;t${BEL}line 2\r\n`;
        view.setAnsi(prepped, { prepped: true }, () => {
            const out = drawn(view, client);
            assertOnlyTextAndColour(out);
            assert.ok(out.includes('quoted') && out.includes('line 2'));
            done();
        });
    });

    it('setAnsi() cleans the text it falls back to when rendering fails', done => {
        const { view, client } = makeView();
        const restore = parserThrowsOn(ANSIEscapeParser, 'm');
        try {
            view.setAnsi(
                `${CSI}1mbold${CSI}2J${CSI}10;10H${ESC}c`,
                { prepped: false },
                () => {
                    const out = drawn(view, client);
                    assertOnlyTextAndColour(out);
                    assert.ok(out.includes('bold'));
                    done();
                }
            );
        } finally {
            restore();
        }
    });

    it('setAnsi() keeps SyncTERM font selection', done => {
        const { view } = makeView();
        view.setAnsi(`${CSI}0;40 Dart`, { prepped: false }, () => {
            assert.ok(view.getData().includes(`${CSI}0;40 D`));
            done();
        });
    });

    describe("PabloDraw 24-bit colour follows the client's terminal", () => {
        const PD = `${CSI}1;255;128;0t`;
        const pd = q => 'pablodraw_24bit' === q;

        it('setText() and addText() keep it for a terminal that draws it', () => {
            const { view } = makeView('preview', { supports: pd });
            view.setText(`a${PD}b`);
            assert.equal(view.getData(), `a${PD}b`);
            view.addText(`c${PD}d`);
            assert.ok(view.getData().endsWith(`c${PD}d`), JSON.stringify(view.getData()));
        });

        it('setText() and addText() drop it for any other terminal', () => {
            const { view } = makeView();
            view.setText(`a${PD}b`);
            assert.equal(view.getData(), 'ab');
            view.addText(`c${PD}d`);
            assert.ok(view.getData().endsWith('cd'), JSON.stringify(view.getData()));
        });

        it('setAnsi() with prepped text follows the terminal too', done => {
            const { view } = makeView('preview', { supports: pd });
            view.setAnsi(`a${PD}b`, { prepped: true }, () => {
                assert.equal(view.getData(), `a${PD}b`);
                const { view: other } = makeView();
                other.setAnsi(`a${PD}b`, { prepped: true }, () => {
                    assert.equal(other.getData(), 'ab');
                    done();
                });
            });
        });

        it('a malformed form is dropped whatever the terminal', () => {
            const { view } = makeView('preview', { supports: pd });
            view.setText(`a${CSI}1;256;0;0tb${CSI}8;25;80tc`);
            assert.equal(view.getData(), 'abc');
        });
    });

    describe('what the user types', () => {
        const TYPED = 'Hi |07there|15, ' + ch(0x10) + ' arrows ' + ch(0x11) + ' é';

        it('goes into the buffer as typed, and round-trips through setText()', () => {
            const { view } = makeView('edit');
            view.setText('', { scrollMode: 'top' });
            for (const c of TYPED) {
                view.keyPressCharacter(c);
            }
            view.keyPressTab();
            view.keyPressCharacter('x');
            view.keyPressLineFeed();
            view.keyPressCharacter('y');

            const typed = view.getData();
            assert.ok(typed.startsWith(TYPED), JSON.stringify(typed));

            const { view: again } = makeView('edit');
            again.setText(typed, { scrollMode: 'top' });
            assert.equal(again.getData(), typed);
        });
    });
});
