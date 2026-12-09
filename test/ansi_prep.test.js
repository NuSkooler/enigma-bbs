'use strict';

const { strict: assert } = require('assert');

const ansiPrep = require('../core/ansi_prep.js');
const { ANSIEscapeParser } = require('../core/ansi_escape_parser.js');
const { parserThrowsOn } = require('./helpers/parser_throws.js');

// ─── Helper ───────────────────────────────────────────────────────────────────

//  Wrap callback-style ansiPrep in a Promise.
function prep(input, options = {}) {
    return new Promise((resolve, reject) => {
        ansiPrep(input, { ...options }, (err, out) => (err ? reject(err) : resolve(out)));
    });
}

// ─── Basic behaviour ──────────────────────────────────────────────────────────

describe('ansiPrep', () => {
    describe('basic behaviour', () => {
        it('returns empty string for null input', async () => {
            assert.strictEqual(await prep(null), '');
        });

        it('returns empty string for empty string input', async () => {
            assert.strictEqual(await prep(''), '');
        });

        it('passes plain text through (asciiMode, no fill)', async () => {
            const out = await prep('Hello', {
                cols: 80,
                rows: 1,
                fillLines: false,
                asciiMode: true,
                forceLineTerm: true,
            });
            assert.strictEqual(out, 'Hello\r\n');
        });

        it('fillLines pads a short content row to cols width', async () => {
            const out = await prep('Hi', {
                cols: 5,
                rows: 1,
                fillLines: true,
                asciiMode: true,
                forceLineTerm: true,
            });
            //  'Hi' + 3 padding spaces + line term
            assert.strictEqual(out, 'Hi   \r\n');
        });

        it('multi-row output preserves row order', async () => {
            const out = await prep('foo\r\nbar\r\nbaz', {
                cols: 80,
                rows: 3,
                fillLines: false,
                asciiMode: true,
                forceLineTerm: true,
            });
            const lines = out.split('\r\n').filter(l => l.length > 0);
            assert.deepEqual(lines, ['foo', 'bar', 'baz']);
        });
    });

    // ─── Bug B1 — getLastPopulatedColumn col-0 check ──────────────────────────

    describe('B1 fix — empty rows produce no spurious space character', () => {
        it('blank line between two content rows emits only \\r\\n', async () => {
            //  Before the fix, getLastPopulatedColumn() returned 0 for an
            //  entirely empty row (loop condition `> 0` never tested col 0).
            //  The output loop then ran once and emitted a space character.
            //  After the fix it returns -1, the loop is skipped, and the blank
            //  row contributes only the line terminator.
            const out = await prep('Hi\r\n\r\nBye', {
                cols: 10,
                rows: 3,
                fillLines: false,
                asciiMode: true,
                forceLineTerm: true,
            });

            const lines = out.split('\r\n');
            //  lines[0] = 'Hi', lines[1] = blank row, lines[2] = 'Bye'
            assert.strictEqual(lines[0], 'Hi', 'row 0 content correct');
            assert.strictEqual(lines[1], '', 'blank row must be empty, not a space');
            assert.strictEqual(lines[2], 'Bye', 'row 2 content correct');
        });

        it('multiple consecutive blank rows each emit only \\r\\n', async () => {
            const out = await prep('A\r\n\r\n\r\nB', {
                cols: 10,
                rows: 4,
                fillLines: false,
                asciiMode: true,
                forceLineTerm: true,
            });
            const lines = out.split('\r\n');
            assert.strictEqual(lines[1], '', 'first blank row is empty');
            assert.strictEqual(lines[2], '', 'second blank row is empty');
        });
    });

    // ─── Bug B2 — state.lastSgr not updated for out-of-bounds SGR ─────────────

    describe('B2 fix — out-of-bounds SGR carries to subsequent rows', () => {
        //  B2 is subtle: when an SGR escape arrives at col >= cols, the deferred
        //  `state.sgr` path still delivers it to the first character of the next
        //  non-empty row.  The bug manifests when the row immediately following
        //  the out-of-bounds SGR is empty — `state.lastSgr` stays stale, so the
        //  row after that picks up the wrong `initialSgr` for its background fill.
        //
        //  The test below exercises this scenario (OOB SGR → empty row → content
        //  row) and checks that the content row's output begins with an escape
        //  sequence, confirming `initialSgr` was correctly propagated.

        it('content after OOB SGR + empty row starts with an SGR escape', async () => {
            //  cols=5: "AAAAA" fills cols 0-4; \x1b[7m arrives at col 5 (OOB).
            //  Row 1 is empty (no literals).  Row 2 has "B".
            //  With the B2 fix, state.lastSgr is updated for the OOB SGR, so
            //  state.initialSgr propagates through the empty row and canvas[2][0]
            //  gets a non-null initialSgr → output for row 2 starts with \x1b.
            const out = await prep('AAAAA\x1b[7m\r\n\r\nB', {
                cols: 5,
                rows: 3,
                fillLines: false,
                asciiMode: false,
                forceLineTerm: true,
            });

            const lines = out.split('\r\n');
            //  Row 2 should start with an escape sequence (initialSgr applied).
            assert.ok(lines[2].startsWith('\x1b'), 'row 2 starts with SGR escape');
        });
    });

    describe('a rendering that throws', () => {
        it('calls back with the error, once, and does not throw', () => {
            const restore = parserThrowsOn(ANSIEscapeParser, 'm');
            const calls = [];
            try {
                assert.doesNotThrow(() =>
                    ansiPrep('a\x1b[1mb', { cols: 80, rows: 'auto' }, (err, out) =>
                        calls.push([err, out])
                    )
                );
            } finally {
                restore();
            }
            assert.equal(calls.length, 1);
            assert.ok(calls[0][0] instanceof Error);
            assert.equal(calls[0][1], undefined);
        });

        it('a callback that throws is not called again, and its error is not swallowed', () => {
            let calls = 0;
            assert.throws(
                () =>
                    ansiPrep('plain', { cols: 80, rows: 'auto' }, () => {
                        calls += 1;
                        throw new Error('from the callback');
                    }),
                /from the callback/
            );
            assert.equal(calls, 1);
        });
    });

    describe('control sequences the canvas cannot replay (#1248)', () => {
        const ESC = String.fromCharCode(0x1b);
        const CSI = `${ESC}[`;
        const BEL = String.fromCharCode(0x07);
        const FF = String.fromCharCode(0x0c);
        const AUTO = {
            termWidth: 80,
            termHeight: 25,
            cols: 40,
            rows: 'auto',
            forceLineTerm: true,
        };

        /* eslint-disable no-control-regex */
        const leftOver = out =>
            out
                .replace(/\x1b\[[0-9;]*m/g, '')
                .replace(/\x1b\[[0-9;]* D/g, '')
                .match(/[\x00\x07\x08\x0b\x0c\x1a\x1b\x80-\x9f]/g);
        /* eslint-enable no-control-regex */

        const residue = {
            RIS: `${ESC}c`,
            OSC: `${ESC}]0;title${BEL}`,
            DECALN: `${ESC}#8`,
            'DA2 query': `${CSI}>0c`,
            DECSTBM: `${CSI}5;10r`,
            DECSCUSR: `${CSI}1 q`,
            VPA: `${CSI}5d`,
            FF,
            BEL,
            BS: String.fromCharCode(0x08),
            'C1 CSI': `${String.fromCharCode(0x9b)}2J`,
        };
        for (const [name, seq] of Object.entries(residue)) {
            it(`does not pass ${name} through to its output`, async () => {
                const out = await prep(`${CSI}1;31mred${seq} after`, { ...AUTO });
                assert.equal(leftOver(out), null, JSON.stringify(out));
                assert.ok(out.includes('red'), 'text kept');
                assert.ok(out.includes(' after'), 'text after kept');
                assert.ok(out.includes(`${CSI}1;31m`), 'colour kept');
            });
        }

        it('keeps SyncTERM font selection', async () => {
            const out = await prep(`${CSI}0;40 Dart`, { ...AUTO });
            assert.ok(out.includes(`${CSI}0;40 D`), JSON.stringify(out));
        });

        it('drops SyncTERM font selection from ASCII output (asciiMode)', async () => {
            const out = await prep(`${CSI}0;40 Dart`, { ...AUTO, asciiMode: true });
            assert.ok(!out.includes(ESC), JSON.stringify(out));
            assert.ok(out.startsWith('art'), JSON.stringify(out));
        });

        it('leaves its input as it is with stripControls: false', async () => {
            const out = await prep(`red${ESC}c after`, { ...AUTO, stripControls: false });
            assert.ok(out.includes(`${ESC}c`));
        });

        it('does not take a cursor jump far past the input as rows', async () => {
            const input = `a${CSI}99999;1Hb`;
            const out = await prep(input, { ...AUTO });
            const rows = out.split('\r\n').length - 1;
            assert.ok(rows <= input.length + 25, `${rows} rows`);
            assert.ok(out.includes('b'));
        });

        it('still renders every row of a long message', async () => {
            const lines = Array.from(
                { length: 3000 },
                (_, n) => `${CSI}1;3${n % 8}mline ${n}`
            );
            const out = await prep(lines.join('\r\n'), { ...AUTO, cols: 79 });
            const rows = out.split('\r\n');
            assert.equal(rows.length - 1, 3000);
            assert.ok(rows[2999].includes('line 2999'));
        });

        it('renders a run of 20000 line feeds quickly', async () => {
            const start = Date.now();
            const out = await prep('top' + '\n'.repeat(20000) + 'bottom', { ...AUTO });
            const rows = out.split('\r\n');
            assert.equal(rows.length - 1, 20001);
            assert.ok(rows[20000].includes('bottom'));
            assert.ok(Date.now() - start < 2000);
        });

        it('keeps every line of a body longer than 0x3fff lines', async () => {
            const lines = Array.from({ length: 20000 }, (_, n) => `line ${n + 1}`);
            const out = await prep(lines.join('\r\n'), { ...AUTO, cols: 79 });
            const rows = out.split('\r\n');
            assert.equal(rows.length - 1, 20000);
            assert.ok(rows[16383].includes('line 16384'));
            assert.ok(rows[19999].includes('line 20000'));
        });

        it('keeps every row of a long body whose lines wrap', async () => {
            const lines = Array.from({ length: 20000 }, (_, n) =>
                `line ${n + 1} `.padEnd(100, '.')
            );
            const out = await prep(lines.join('\r\n'), { ...AUTO, cols: 80 });
            const rows = out.split('\r\n');
            assert.equal(rows.length - 1, 40000);
            assert.ok(rows[39998].includes('line 20000'));
        });

        it('never fails and never lets a control through, on random input', () => {
            let seed = 1248;
            const rand = () =>
                (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
            const alphabet = [
                ESC,
                ESC,
                CSI,
                CSI,
                `${ESC}]`,
                '[',
                ';',
                '?',
                '=',
                ' ',
                '#',
                '(',
            ]
                .concat([
                    '0',
                    '1',
                    '9',
                    '25',
                    '999',
                    '99999',
                    'm',
                    'A',
                    'B',
                    'C',
                    'D',
                    'H',
                    'J',
                ])
                .concat([
                    'K',
                    's',
                    'u',
                    't',
                    'd',
                    'q',
                    'c',
                    '7',
                    '8',
                    'M',
                    'E',
                    '\r',
                    '\n',
                    '\t',
                ])
                .concat([BEL, FF, String.fromCharCode(0x1a), String.fromCharCode(0x7f)])
                .concat([
                    String.fromCharCode(0x9b),
                    String.fromCharCode(0x10),
                    'a',
                    'é',
                    '█',
                ])
                .concat(['%VM1', '|07', `${ESC}\\`]);
            const optionSets = [
                { ...AUTO },
                { termWidth: 80, termHeight: 25, cols: 20, rows: 5 },
                {
                    termWidth: 80,
                    termHeight: 25,
                    cols: 80,
                    rows: 'auto',
                    exportMode: true,
                    fillLines: false,
                },
                {
                    termWidth: 80,
                    termHeight: 25,
                    cols: 80,
                    rows: 'auto',
                    asciiMode: true,
                },
            ];
            for (let i = 0; i < 3000; ++i) {
                let s = '';
                const len = 1 + Math.floor(rand() * 16);
                for (let j = 0; j < len; ++j) {
                    s += alphabet[Math.floor(rand() * alphabet.length)];
                }
                for (const opts of optionSets) {
                    let result;
                    ansiPrep(s, { ...opts }, (err, out) => (result = { err, out }));
                    assert.ok(result, `no callback for ${JSON.stringify(s)}`);
                    assert.equal(
                        result.err,
                        null,
                        `${result.err} for ${JSON.stringify(s)}`
                    );
                    let out = result.out;
                    if (opts.exportMode) {
                        out = out.replace(/\x1b\[A\x1b\[[0-9]+C/g, ''); // eslint-disable-line no-control-regex
                    }
                    assert.equal(
                        leftOver(out),
                        null,
                        `${JSON.stringify(s)} -> ${JSON.stringify(out)}`
                    );
                }
            }
        });
    });
});

describe('ansiPrep: export mode ends every row (#1269)', () => {
    const ESC = String.fromCharCode(0x1b);
    const run = (input, options) => {
        let result;
        ansiPrep(input, options, (err, out) => (result = { err, out }));
        assert.ok(result, 'called back');
        assert.ifError(result.err);
        return result.out;
    };
    const EXPORT = { cols: 80, rows: 'auto', exportMode: true };

    it('gives the same text with or without forceLineTerm', () => {
        const input = `${ESC}[1;33m${'word '.repeat(60)}${ESC}[0m\r\nnext line`;
        assert.equal(
            run(input, { ...EXPORT }),
            run(input, { ...EXPORT, forceLineTerm: true })
        );
    });

    it('a long run with no line ends exports quickly', function () {
        this.timeout(10000);
        const input = ESC.repeat(400 * 1024);
        const start = Date.now();
        run(input, { ...EXPORT, stripControls: false });
        //  took several seconds before, from the export wrap rescanning one long line
        assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms`);
    });
});
