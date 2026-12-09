'use strict';

const { strict: assert } = require('assert');

const { ANSIEscapeParser } = require('../core/ansi_escape_parser.js');
const ansiPrep = require('../core/ansi_prep.js');

//
//  ANSIEscapeParser: the two character escapes (ESC 7, ESC 8, ESC D, ESC E,
//  ESC H, ESC M), restoring a cursor position that was never saved, and the
//  ESC [ E / ESC [ F line movements must not throw; and a seeded fuzz of
//  the parser and ansiPrep(), which must never throw either.
//

const ESC = '\x1b';

function run(input, options) {
    const parser = new ANSIEscapeParser(
        Object.assign({ termWidth: 80, termHeight: 25 }, options)
    );
    const out = [];
    ['literal', 'position update', 'scroll'].forEach(name => {
        parser.on(name, (...args) => out.push([name, ...args]));
    });
    parser.parse(input);
    return { parser, out };
}

const ofType = (out, name) => out.filter(e => name === e[0]).map(e => e.slice(1));

describe('ANSIEscapeParser two character escapes', () => {
    it('ESC 7 / ESC 8 save and restore like ESC [ s / ESC [ u', () => {
        const a = run(`${ESC}[5;10H${ESC}7${ESC}[2;3H${ESC}8`);
        const b = run(`${ESC}[5;10H${ESC}[s${ESC}[2;3H${ESC}[u`);
        assert.equal(a.parser.row, 5);
        assert.equal(a.parser.column, 10);
        assert.deepEqual(a.out, b.out);
    });

    it('ESC 8 / ESC [ u with nothing saved do nothing', () => {
        [`${ESC}8`, `${ESC}[u`].forEach(seq => {
            const { parser, out } = run(`${ESC}[4;6H${seq}`);
            assert.equal(parser.row, 4);
            assert.equal(parser.column, 6);
            assert.deepEqual(ofType(out, 'position update'), [[4, 6]]);
        });
    });

    it('a saved position stays saved: a second restore returns to it again', () => {
        const { parser } = run(`${ESC}[3;3H${ESC}7${ESC}[9;9H${ESC}8${ESC}[7;7H${ESC}8`);
        assert.equal(parser.row, 3);
        assert.equal(parser.column, 3);
    });

    it('ESC D scrolls up one line, like ESC [ S', () => {
        const { out, parser } = run(`${ESC}D`);
        assert.deepEqual(ofType(out, 'scroll'), [[1]]);
        assert.equal(parser.row, 1);
    });

    it('ESC M scrolls down one line, like ESC [ T', () => {
        const { out } = run(`${ESC}M`);
        assert.deepEqual(ofType(out, 'scroll'), [[-1]]);
    });

    it('ESC H (set tab stop) is consumed and draws nothing', () => {
        const { out, parser } = run(`a${ESC}[2;7H${ESC}Hb`);
        assert.deepEqual(ofType(out, 'literal'), [['a'], ['b']]);
        assert.equal(parser.row, 2);
    });

    it('ESC E moves to the first column of the next line, like ESC [ E', () => {
        const a = run(`${ESC}[3;4H${ESC}E`);
        const b = run(`${ESC}[3;4H${ESC}[E`);
        assert.equal(a.parser.row, 4);
        assert.equal(a.parser.column, 1);
        assert.deepEqual(a.out, b.out);
    });

    it('other two character escapes are not sequences and do not throw', () => {
        [`${ESC}Z`, `${ESC}c`, `${ESC}=`].forEach(seq => {
            const { out } = run(`${ESC}[2;2H${seq}`);
            assert.equal(ofType(out, 'scroll').length, 0);
        });
    });
});

describe('ANSIEscapeParser restoring a position that scrolled away', () => {
    it('puts the cursor on the first row and does not scroll', () => {
        //  the save is on row 2; ESC [ 10 B scrolls the screen 7 rows
        const { parser, out } = run(`${ESC}[2;1H${ESC}7${ESC}[10B${ESC}8`, {
            termHeight: 5,
        });
        assert.deepEqual(ofType(out, 'scroll'), [[7]]);
        assert.equal(parser.row, 1);
        assert.equal(parser.column, 1);
    });

    it('a saved position that is still on the screen is restored as it was', () => {
        const { parser, out } = run(`${ESC}[4;6H${ESC}7${ESC}[3B${ESC}8`, {
            termHeight: 5,
        });
        assert.deepEqual(ofType(out, 'scroll'), [[2]]);
        assert.equal(parser.row, 2);
        assert.equal(parser.column, 6);
    });

    it('ESC [ 0 ; 0 H is the first row and column, and does not scroll', () => {
        const { parser, out } = run(`${ESC}[3;3H${ESC}[0;0H`);
        assert.deepEqual(ofType(out, 'scroll'), []);
        assert.equal(parser.row, 1);
        assert.equal(parser.column, 1);
    });
});

describe('ANSIEscapeParser ESC [ E / ESC [ F', () => {
    it('E moves down by the count, to the first column', () => {
        const { parser } = run(`${ESC}[2;5H${ESC}[3E`);
        assert.equal(parser.row, 5);
        assert.equal(parser.column, 1);
    });

    it('E at the bottom scrolls by what did not fit, and stays on the last row', () => {
        const { parser, out } = run(`${ESC}[24;1H${ESC}[3E`);
        assert.deepEqual(ofType(out, 'scroll'), [[2]]);
        assert.equal(parser.row, 25);
    });

    it('F moves up by the count, to the first column', () => {
        const { parser } = run(`${ESC}[10;5H${ESC}[3F`);
        assert.equal(parser.row, 7);
        assert.equal(parser.column, 1);
    });

    it('F at the top scrolls by what did not fit, and stays on the first row', () => {
        const { parser, out } = run(`${ESC}[2;1H${ESC}[4F`);
        assert.deepEqual(ofType(out, 'scroll'), [[-3]]);
        assert.equal(parser.row, 1);
    });
});

//  Deterministic PRNG (mulberry32)
function prng(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const FUZZ_ALPHABET = [
    ESC,
    ESC,
    ESC,
    `${ESC}[`,
    `${ESC}[`,
    '[',
    ...'0123456789',
    '25',
    '99999',
    ';',
    ';',
    '?',
    ...'<=>:',
    ...' #(!$',
    ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
    ...'abcdefghijklmnopqrstuvwxyz',
    ...'X^_]P\\',
    '\x7f',
    '\t',
    '\r',
    '\n',
    '\x07',
    '\x00',
    '\x01',
    '\x08',
    '\x0c',
    '\x1a',
    '\x9b',
    '|07',
    '%VM1',
    'é',
    '█',
    'č',
    ' ',
    '😀',
    '\ud800', //  lone high surrogate
    '\udc00', //  lone low surrogate
];

describe('ANSI escape parsing fuzz', function () {
    this.timeout(10000);

    const COUNT = 4000;

    function sequences() {
        const rnd = prng(0x1248);
        const list = [];
        for (let i = 0; i < COUNT; ++i) {
            const len = 1 + Math.floor(rnd() * 14);
            let s = '';
            for (let j = 0; j < len; ++j) {
                s += FUZZ_ALPHABET[Math.floor(rnd() * FUZZ_ALPHABET.length)];
            }
            list.push(s);
        }
        return list;
    }

    it('ANSIEscapeParser.parse() does not throw', () => {
        sequences().forEach(s => {
            assert.doesNotThrow(
                () => new ANSIEscapeParser({ termWidth: 80, termHeight: 25 }).parse(s),
                `parse() threw for ${JSON.stringify(s)}`
            );
        });
    });

    it('ansiPrep() does not throw and calls back', () => {
        sequences().forEach(s => {
            let called = false;
            assert.doesNotThrow(
                () =>
                    ansiPrep(
                        s,
                        { termWidth: 80, termHeight: 25, cols: 80, rows: 'auto' },
                        () => {
                            called = true;
                        }
                    ),
                `ansiPrep() threw for ${JSON.stringify(s)}`
            );
            assert(called, `ansiPrep() did not call back for ${JSON.stringify(s)}`);
        });
    });
});
