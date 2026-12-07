'use strict';

const { strict: assert } = require('assert');

const {
    charDisplayWidth,
    strDisplayWidth,
    renderStringLength,
    ansiRenderStringLength,
    renderSplitPos,
    stripAllControlCodes,
    stripAnsiControlCodes,
    stylizeString,
} = require('../core/string_util.js');

// ─── charDisplayWidth ─────────────────────────────────────────────────────────

describe('charDisplayWidth', () => {
    it('returns 1 for ASCII letters', () => {
        assert.equal(charDisplayWidth('A'), 1);
        assert.equal(charDisplayWidth('z'), 1);
    });

    it('returns 1 for ASCII digits and punctuation', () => {
        assert.equal(charDisplayWidth('0'), 1);
        assert.equal(charDisplayWidth('!'), 1);
        assert.equal(charDisplayWidth(' '), 1);
    });

    it('returns 2 for CJK unified ideographs', () => {
        assert.equal(charDisplayWidth('一'), 2); // U+4E00
        assert.equal(charDisplayWidth('日'), 2); // U+65E5
        assert.equal(charDisplayWidth('中'), 2); // U+4E2D
    });

    it('returns 2 for Hangul syllables', () => {
        assert.equal(charDisplayWidth('가'), 2); // U+AC00
        assert.equal(charDisplayWidth('힣'), 2); // U+D7A3
    });

    it('returns 2 for Hiragana', () => {
        assert.equal(charDisplayWidth('あ'), 2); // U+3042
        assert.equal(charDisplayWidth('の'), 2); // U+306E
    });

    it('returns 2 for Katakana', () => {
        assert.equal(charDisplayWidth('ア'), 2); // U+30A2
        assert.equal(charDisplayWidth('テ'), 2); // U+30C6
    });

    it('returns 2 for fullwidth ASCII forms', () => {
        assert.equal(charDisplayWidth('Ａ'), 2); // U+FF21 fullwidth A
        assert.equal(charDisplayWidth('１'), 2); // U+FF11 fullwidth 1
    });

    it('returns 1 for halfwidth Katakana', () => {
        assert.equal(charDisplayWidth('ｦ'), 1); // U+FF66 halfwidth
        assert.equal(charDisplayWidth('ｱ'), 1); // U+FF71 halfwidth
    });

    it('returns 0 for combining diacritical marks', () => {
        assert.equal(charDisplayWidth('\u0301'), 0); // combining acute accent
        assert.equal(charDisplayWidth('\u0300'), 0); // combining grave accent
    });

    it('returns 0 for NUL', () => {
        assert.equal(charDisplayWidth('\0'), 0);
    });
});

// ─── strDisplayWidth ──────────────────────────────────────────────────────────

describe('strDisplayWidth', () => {
    it('empty string is 0', () => {
        assert.equal(strDisplayWidth(''), 0);
    });

    it('pure ASCII string equals its length', () => {
        assert.equal(strDisplayWidth('hello'), 5);
        assert.equal(strDisplayWidth('abc'), 3);
    });

    it('CJK string is twice the character count', () => {
        assert.equal(strDisplayWidth('日本'), 4);
        assert.equal(strDisplayWidth('한국어'), 6);
    });

    it('mixed ASCII and CJK accumulates correctly', () => {
        assert.equal(strDisplayWidth('A日B'), 4); // 1+2+1
        assert.equal(strDisplayWidth('AB日本CD'), 8); // 1+1+2+2+1+1
    });

    it('combining marks contribute 0', () => {
        // 'e' + combining acute = 1 display col
        assert.equal(strDisplayWidth('e\u0301'), 1);
    });
});

// ─── renderStringLength — wide char awareness ─────────────────────────────────

describe('renderStringLength — wide characters', () => {
    it('pure ASCII is unchanged', () => {
        assert.equal(renderStringLength('hello'), 5);
    });

    it('CJK characters count as 2 columns each', () => {
        assert.equal(renderStringLength('日本語'), 6);
    });

    it('mixed ASCII and CJK', () => {
        assert.equal(renderStringLength('AB日CD'), 6); // 1+1+2+1+1
    });

    it('pipe codes are stripped; wide chars behind them counted correctly', () => {
        assert.equal(renderStringLength('|07日本'), 4);
        assert.equal(renderStringLength('|07ABC|02日'), 5); // 3 + 2
    });

    it('pipe codes at end of string', () => {
        assert.equal(renderStringLength('日|07'), 2);
    });

    it('ANSI ESC[NC cursor-forward contributes its explicit count, not display width', () => {
        const esc = '\x1b[5C'; // forward 5
        assert.equal(renderStringLength(esc), 5);
        assert.equal(renderStringLength('AB' + esc + '日'), 2 + 5 + 2); // 9
    });

    it('empty string is 0', () => {
        assert.equal(renderStringLength(''), 0);
    });
});

// ─── ansiRenderStringLength — wide char awareness ────────────────────────────

describe('ansiRenderStringLength — wide characters', () => {
    it('CJK characters count as 2 columns each', () => {
        assert.equal(ansiRenderStringLength('日本'), 4);
    });

    it('pipe codes are NOT stripped (no pipe support in this variant)', () => {
        // |07 counts as 3 literal chars
        assert.equal(ansiRenderStringLength('|07'), 3);
    });

    it('ANSI escapes stripped, wide chars counted', () => {
        const sgr = '\x1b[32m';
        assert.equal(ansiRenderStringLength(sgr + '日'), 2);
    });
});

// ─── renderSplitPos ───────────────────────────────────────────────────────────

describe('renderSplitPos', () => {
    //  Helper: returns a string split at width and the remainder
    function splitAt(str, width, pipe = false) {
        const pos = renderSplitPos(str, width, pipe);
        return [str.slice(0, pos), str.slice(pos)];
    }

    it('splits pure ASCII at exact width', () => {
        const [left, right] = splitAt('ABCDE', 3, false);
        assert.equal(left, 'ABC');
        assert.equal(right, 'DE');
    });

    it('returns full length when string fits within width', () => {
        assert.equal(renderSplitPos('ABC', 10, false), 3);
    });

    it('returns 0 for width 0', () => {
        assert.equal(renderSplitPos('ABC', 0, false), 0);
    });

    it('empty string always returns 0', () => {
        assert.equal(renderSplitPos('', 5, false), 0);
    });

    it('snaps before a wide char that would straddle the boundary', () => {
        // 'AB日C': A(1)+B(1)+日(2)+C(1) — at width 3, 日 would overshoot
        assert.equal(renderSplitPos('AB日C', 3, false), 2); // snap before 日
    });

    it('includes a wide char that fits exactly', () => {
        // 'AB日C' at width 4: A+B+日 = 4 → string index 3 (after 日, which is 1 JS char)
        assert.equal(renderSplitPos('AB日C', 4, false), 3);
    });

    it('includes multiple wide chars that fit', () => {
        // '日本語' at width 4: 日(2)+本(2) = 4 → string index 2
        assert.equal(renderSplitPos('日本語', 4, false), 2);
    });

    it('snaps before second wide char when only one fits', () => {
        // '日本語' at width 3: 日(2)=2, adding 本 would give 4 > 3 → snap after 日 = index 1
        assert.equal(renderSplitPos('日本語', 3, false), 1);
    });

    it('snaps before first wide char at width 1', () => {
        // width 1 cannot fit 日(2) → index 0
        assert.equal(renderSplitPos('日本', 1, false), 0);
    });

    it('strips ANSI escape sequences (pipeCodeSupport=false)', () => {
        const sgr = '\x1b[32m';
        // sgr(0) + 'AB'(2) + '日'(2) = 4 visible cols
        assert.equal(renderSplitPos(sgr + 'AB日C', 4, false), sgr.length + 3);
    });

    it('strips pipe codes when pipeCodeSupport=true', () => {
        // '|07AB日C': |07(0 vis) + A(1) + B(1) + 日(2) + C(1)
        // at width 4: |07 + A + B + 日 = 4 vis → index = 3 + 3 = 6
        assert.equal(renderSplitPos('|07AB日C', 4, true), 6);
    });

    it('snaps before wide char even with leading pipe code (pipeCodeSupport=true)', () => {
        // '|07AB日': snap at width 3 → |07(0)+A(1)+B(1) = 2 vis → snap before 日
        // string index = 3 (pipe code) + 2 (AB) = 5
        assert.equal(renderSplitPos('|07AB日', 3, true), 5);
    });

    it('ANSI cursor-forward contributes its count to width', () => {
        const fwd3 = '\x1b[3C'; // cursor forward 3
        // fwd3(+3 vis) + 'AB'(+2 vis) = 5 vis; at width 4 → snap after fwd3+A = 4 vis
        const pos = renderSplitPos(fwd3 + 'AB', 4, false);
        assert.equal(pos, fwd3.length + 1); // fwd3 chars + 'A'
    });
});

// ─── stripAllControlCodes ─────────────────────────────────────────────────────

describe('stripAllControlCodes', () => {
    it('strips ANSI escape sequences', () => {
        assert.equal(stripAllControlCodes('hi \x1b[1;32mgreen\x1b[0m'), 'hi green');
    });

    it('strips pipe and MCI codes', () => {
        assert.equal(stripAllControlCodes('|07hi |UN there'), 'hi  there');
    });

    it('strips both families together', () => {
        assert.equal(
            stripAllControlCodes('hi \x1b[1;32mgreen\x1b[0m |07pipe'),
            'hi green pipe'
        );
    });

    it('leaves plain text alone', () => {
        assert.equal(stripAllControlCodes('Hello world'), 'Hello world');
        assert.equal(stripAllControlCodes('bryan@l33t.codes'), 'bryan@l33t.codes');
    });

    it('handles empty and nullish input', () => {
        assert.equal(stripAllControlCodes(''), '');
        assert.equal(stripAllControlCodes(null), '');
        assert.equal(stripAllControlCodes(undefined), '');
    });

    //
    //  The reason this helper iterates rather than stripping once in a fixed
    //  order: each family can split the other, and removing one repairs the
    //  other. A single pass leaks whichever it ran first. See issue #226.
    //
    describe('interleaved sequences (why a single pass is not enough)', () => {
        it('a pipe code splitting an ANSI sequence leaves no ESC', () => {
            assert.equal(stripAllControlCodes('\x1b[1|07m'), '');
            assert.equal(stripAllControlCodes('\x1b[|07m'), '');
        });

        it('an ANSI sequence splitting a pipe code leaves no pipe code', () => {
            assert.equal(stripAllControlCodes('|0\x1b[0m7'), '');
            assert.equal(stripAllControlCodes('a|\x1b[0m07b'), 'ab');
        });

        it('converges on nested interleaving', () => {
            assert.equal(stripAllControlCodes('\x1b[0m|0\x1b[0m7'), '');
        });
    });

    //
    //  "||" is left alone on purpose. Message bodies render through
    //  controlCodesToAnsi(), which emits both pipes; collapsing here would make
    //  exported text disagree with what the user actually saw on the terminal.
    //
    it('does not collapse "||" to a single pipe', () => {
        assert.equal(stripAllControlCodes('a||b'), 'a||b');
        assert.equal(stripAllControlCodes('if (a || b) {'), 'if (a || b) {');
        assert.equal(stripAllControlCodes('a||||b'), 'a||||b');
    });

    it('never leaves an ESC behind, even for an unterminated sequence', () => {
        for (const input of [
            '\x1b[1;32',
            'a\x1bb',
            '\x1b',
            '\x1b]0;title\x07after',
            '\x1b(0lqk\x1b(B',
        ]) {
            assert.ok(
                !stripAllControlCodes(input).includes('\x1b'),
                `ESC survived: ${JSON.stringify(input)}`
            );
        }
    });

    describe('options', () => {
        it('ansi:false keeps ANSI but still strips pipe codes', () => {
            assert.equal(
                stripAllControlCodes('\x1b[1;32mx\x1b[0m |07p', { ansi: false }),
                '\x1b[1;32mx\x1b[0m p'
            );
        });

        it('pipe:false keeps pipe codes but still strips ANSI', () => {
            assert.equal(
                stripAllControlCodes('\x1b[1;32mx\x1b[0m |07p', { pipe: false }),
                'x |07p'
            );
        });

        it('allowAnsiClean keeps colour sequences for terminal-side callers', () => {
            assert.equal(
                stripAllControlCodes('\x1b[1;32mx\x1b[2J |07p', {
                    allowAnsiClean: true,
                }),
                '\x1b[1;32mx p'
            );
        });
    });
});

// ─── stripAnsiControlCodes: every CSI final byte (#1248) ─────────────────────

describe('stripAnsiControlCodes — any CSI', () => {
    const CSI = '\x1b[';

    it('removes CSI sequences with any final byte, keeping colour', () => {
        for (const seq of ['5S', '2T', '5X', '3d', '8;1;1t', '2J', 'M', '5;10r', '!p']) {
            assert.equal(
                stripAnsiControlCodes(`a${CSI}1;31mb${CSI}${seq}c`),
                `a${CSI}1;31mbc`,
                seq
            );
        }
    });

    it('removes sequences with intermediates and private markers whole', () => {
        for (const seq of ['0;40 D', '1 q', '>0c', '=5h', '?1049h', '<1;2;3M']) {
            assert.equal(stripAnsiControlCodes(`a${CSI}${seq}b`), 'ab', seq);
        }
    });

    it('keeps only plain SGR: no private marker, sub-parameter or intermediate', () => {
        for (const seq of ['>4;2m', '?1m', '=5m', '1 m', '38:2::1:2:3m', '0;1!m']) {
            assert.equal(stripAnsiControlCodes(`a${CSI}${seq}b`), 'ab', seq);
        }
        for (const seq of ['m', '0m', '1;31;44m', '38;5;196m']) {
            assert.equal(stripAnsiControlCodes(`a${CSI}${seq}b`), `a${CSI}${seq}b`, seq);
        }
    });

    it('all: true removes colour too', () => {
        assert.equal(
            stripAnsiControlCodes(`a${CSI}1;31mb${CSI}5Sc`, { all: true }),
            'abc'
        );
    });

    it('stripAllControlCodes() leaves nothing of them behind', () => {
        assert.equal(stripAllControlCodes(`x ${CSI}5Sy${CSI}8;1;1t${CSI}=5h z`), 'x y z');
    });
});

// ─── stylizeString ────────────────────────────────────────────────────────────

describe('stylizeString', () => {
    const SGR = '\x1b[22;37m';

    it('styles the text and leaves ANSI escapes alone', () => {
        assert.equal(stylizeString(`${SGR}hi`, 'upper'), `${SGR}HI`);
        assert.equal(
            stylizeString(`\x1b[1;32mHI\x1b[0m`, 'lower'),
            '\x1b[1;32mhi\x1b[0m'
        );
    });

    it('leaves pipe codes alone', () => {
        assert.equal(stylizeString('|UN Bob', 'lower'), '|UN bob');
        assert.equal(stylizeString('|15test', 'l33t'), '|157357');
        assert.equal(stylizeString('|cf ok', 'upper'), '|CF OK'); //  lower case is text
    });

    it('a word split by a code is still one word', () => {
        assert.equal(
            stylizeString('|15hello |07wor|08ld', 'title'),
            '|15Hello |07Wor|08ld'
        );
        assert.equal(stylizeString('he|07LLO', 'first lower'), 'hE|07LLO');
    });

    it('styles each run alone when the style changes the length', () => {
        assert.equal(stylizeString('|15straße|07x', 'upper'), '|15STRASSE|07X');
    });

    it('plain text is styled as before', () => {
        assert.equal(stylizeString('Hello World', 'upper'), 'HELLO WORLD');
        assert.equal(stylizeString('hello world', 'title'), 'Hello World');
        assert.equal(stylizeString('Hello', 'normal'), 'Hello');
        assert.equal(stylizeString('Hello', 'nope'), 'Hello');
        assert.equal(stylizeString('', 'upper'), '');
    });
});
