'use strict';

const { strict: assert } = require('assert');

const { stripTerminalControls: strip } = require('../core/string_util.js');

//  Control characters are built here, never written raw into the file
const ch = code => String.fromCharCode(code);
const ESC = ch(0x1b);
const CSI = `${ESC}[`;
const BEL = ch(0x07);
const BS = ch(0x08);
const VT = ch(0x0b);
const FF = ch(0x0c);
const NUL = ch(0x00);
const CAN = ch(0x18);
const SUB = ch(0x1a);
const DEL = ch(0x7f);
const ST = `${ESC}\\`;
const C1_ST = ch(0x9c);

const CANVAS = { mode: 'canvas' };

//  ansi.osc8Hyperlink(url, text)
const link = (url, text) => `${ESC}]8;;${url}${ST}${text}${ESC}]8;;${ST}`;

//  ─── an independent statement of what may be left ──────────────────────────

const SGR_ALLOWED = v =>
    (v >= 0 && v <= 9) ||
    (v >= 21 && v <= 49) ||
    (v >= 90 && v <= 97) ||
    (v >= 100 && v <= 107);

function sgrParamsAllowed(params) {
    const parts = params.split(';').map(p => (p.length > 3 ? -1 : Number(p || 0)));
    for (let k = 0; k < parts.length; ++k) {
        const v = parts[k];
        if (38 === v || 48 === v) {
            const byte = x => undefined !== x && x >= 0 && x <= 255;
            if (5 === parts[k + 1] && byte(parts[k + 2])) {
                k += 2;
                continue;
            }
            if (2 === parts[k + 1] && [2, 3, 4].every(o => byte(parts[k + o]))) {
                k += 4;
                continue;
            }
            return false;
        }
        if (!SGR_ALLOWED(v)) {
            return false;
        }
    }
    return true;
}

/* eslint-disable no-control-regex */
const SGR_RE = /\x1b\[([0-9;]*)m/g;
const CANVAS_RE = /\x1b\[[0-9;?=]*[ABCDEFGfHJKLMsSTuUYZt@PXhlnp]|\x1b[78DEHM]/g;
const PABLODRAW_RE = /\x1b\[[01];([0-9]{1,3});([0-9]{1,3});([0-9]{1,3})t/g;
const FONT_RE = /\x1b\[[0-9;]* D/g;
const OSC8_RE =
    /\x1b\]8;;(https?:\/\/[\x21-\x7e]+)\x1b\\([^\x00-\x1f\x7f-\x9f]+)\x1b\]8;;\x1b\\/gi;
const NEVER_RE = /[\x00\x07\x08\x0b\x0c\x1a\x1b\x80-\x9f]/;
const LINE_RE = /[\t\r\n]/;
/* eslint-enable no-control-regex */

//  Throws unless |out| holds nothing but what |opts| allows
function assertInvariant(out, opts = {}, input = '') {
    const canvas = 'canvas' === opts.mode;
    const fontSelect = undefined === opts.fontSelect ? canvas : opts.fontSelect;
    let rest = out;
    if (opts.hyperlinks) {
        rest = rest.replace(OSC8_RE, (m, url, text) => {
            assert.ok(url.startsWith(text), `link text ${JSON.stringify(m)}`);
            return text;
        });
    }
    if (fontSelect) {
        rest = rest.replace(FONT_RE, '');
    }
    if (canvas) {
        rest = rest.replace(CANVAS_RE, '');
    }
    if (opts.pablodraw24bit && !canvas) {
        rest = rest.replace(PABLODRAW_RE, (m, r, g, b) => {
            assert.ok(
                [r, g, b].every(v => Number(v) <= 255),
                `24-bit ${JSON.stringify(m)}`
            );
            return '';
        });
    }
    rest = rest.replace(SGR_RE, (m, params) => {
        assert.ok(
            sgrParamsAllowed(params),
            `SGR ${JSON.stringify(m)} from ${JSON.stringify(input)}`
        );
        return '';
    });
    assert.ok(
        !NEVER_RE.test(rest),
        `left over in ${JSON.stringify(out)} from ${JSON.stringify(input)}`
    );
    if (opts.singleLine) {
        assert.ok(!LINE_RE.test(out), `line structure in ${JSON.stringify(out)}`);
    }
}

describe('stripTerminalControls()', () => {
    describe('text', () => {
        it('returns text with nothing to remove as the same string', () => {
            const s = 'Hello |07world\twith\r\ntabs, ' + ch(0x10) + ' glyphs and é█';
            assert.strictEqual(strip(s), s);
        });

        it('takes null and undefined as empty, and other values as strings', () => {
            assert.strictEqual(strip(null), '');
            assert.strictEqual(strip(undefined), '');
            assert.strictEqual(strip(42), '42');
        });

        it('keeps every CP437 glyph position below 0x20, and 0x7F', () => {
            const glyphs = [1, 2, 3, 4, 5, 6, 0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x14]
                .concat([0x15, 0x16, 0x17, 0x18, 0x19, 0x1c, 0x1d, 0x1e, 0x1f, 0x7f])
                .map(ch)
                .join('');
            assert.strictEqual(strip(`a${glyphs}b`), `a${glyphs}b`);
            assert.strictEqual(strip(`a${glyphs}${FF}b`), `a${glyphs}b`);
        });

        it('keeps wide characters, surrogate pairs, lone surrogates and U+2028', () => {
            const s = `漢字 😀 ${ch(0xd800)} ${ch(0xdc00)} a${ch(0x2028)}b ${FF}`;
            assert.strictEqual(strip(s), s.slice(0, -1));
        });

        it('removes NUL, BEL, BS, VT and FF, and SUB alone', () => {
            assert.strictEqual(
                strip(`a${NUL}b${BEL}c${BS}d${VT}e${FF}f${SUB}g`),
                'abcdefg'
            );
        });

        it('keeps TAB, CR and LF', () => {
            assert.strictEqual(strip(`a\tb\r\nc\nd\re${FF}`), 'a\tb\r\nc\nd\re');
        });
    });

    describe('the sequences in #1248', () => {
        const removed = {
            'DL ESC[M': `${CSI}M`,
            'ED ESC[2J': `${CSI}2J`,
            'cursor home ESC[H': `${CSI}H`,
            'scroll ESC[S': `${CSI}5S`,
            'scroll ESC[T': `${CSI}T`,
            'window ESC[t': `${CSI}8;1;1t`,
            'ECH ESC[X': `${CSI}5X`,
            'VPA ESC[d': `${CSI}3d`,
            'IND ESC D': `${ESC}D`,
            'RIS ESC c': `${ESC}c`,
            DECSTBM: `${CSI}5;10r`,
            'alternate screen': `${CSI}?1049h`,
            'DA2 query': `${CSI}>0c`,
            'DECSCUSR (intermediate)': `${CSI}1 q`,
            'soft reset ESC[!p': `${CSI}!p`,
            'DECALN ESC # 8': `${ESC}#8`,
            'charset ESC ( 0': `${ESC}(0`,
            'DECID ESC Z': `${ESC}Z`,
            'C1 CSI': `${ch(0x9b)}2J`,
            'C1 NEL': ch(0x85),
            'C1 RI': ch(0x8d),
            'SGR with a private marker': `${CSI}?1m`,
            'SGR with sub-parameters': `${CSI}38:2::1:2:3m`,
        };
        for (const [name, seq] of Object.entries(removed)) {
            it(`removes ${name} whole`, () => {
                assert.strictEqual(strip(`a${seq}b`), 'ab');
            });
        }

        it('removes the RIPscrip query ESC[! at the end of the text', () => {
            assert.strictEqual(strip(`a${CSI}!`), 'a');
            //  ESC[!b would not be kept: the line break runs and 'b' shows
            assert.strictEqual(strip(`a${CSI}!\r\nb`), 'a\r\nb');
            assert.strictEqual(strip(`a${CSI}!\r\n${CSI}1mb`), `a\r\n${CSI}1mb`);
        });

        it('keeps a colour sequence', () => {
            assert.strictEqual(strip(`${CSI}0;36mcyan`), `${CSI}0;36mcyan`);
        });

        it('removes every two character escape in sgr mode', () => {
            for (const c of '78DEHMcZ=>NO\\') {
                assert.strictEqual(strip(`a${ESC}${c}b`), 'ab', c);
            }
        });
    });

    describe('control strings', () => {
        const kinds = { OSC: ']', DCS: 'P', SOS: 'X', PM: '^', APC: '_' };
        for (const [name, intro] of Object.entries(kinds)) {
            it(`removes ${name} ended by BEL, ST or C1 ST`, () => {
                for (const end of [BEL, ST, C1_ST]) {
                    assert.strictEqual(strip(`a${ESC}${intro}0;x y${end}b`), 'ab');
                }
            });

            it(`removes an unterminated ${name} to the end of the line only`, () => {
                assert.strictEqual(strip(`a${ESC}${intro}0;title\r\nnext`), 'a\r\nnext');
                assert.strictEqual(strip(`a${ESC}${intro}0;title\nnext`), 'a\nnext');
                assert.strictEqual(strip(`a${ESC}${intro}0;title`), 'a');
            });
        }

        it('removes C1 introduced strings', () => {
            for (const code of [0x90, 0x98, 0x9d, 0x9e, 0x9f]) {
                assert.strictEqual(strip(`a${ch(code)}0;t${C1_ST}b`), 'ab');
            }
        });

        it('ends a string at CAN or SUB, which are removed too', () => {
            assert.strictEqual(strip(`a${ESC}]0;t${CAN}b`), 'ab');
            assert.strictEqual(strip(`a${ESC}]0;t${SUB}b`), 'ab');
        });

        it('ends a string at an ESC that is not ST, which starts a sequence', () => {
            assert.strictEqual(strip(`a${ESC}]0;t${CSI}2Jb`), 'ab');
            assert.strictEqual(strip(`a${ESC}]0;t${CSI}1mb`), `a${CSI}1mb`);
        });
    });

    describe('malformed sequences', () => {
        it('runs a line break inside a CSI that is not kept, and shows what follows', () => {
            //  ESC[12b would not be kept: the line break is, and 'b' shows
            assert.strictEqual(strip(`a${CSI}12\r\nbc`), 'a\r\nbc');
            assert.strictEqual(strip(`a${CSI}12${FF}bc`), 'abc');
        });

        it('drops a CSI cut short by ESC, which starts a new sequence', () => {
            assert.strictEqual(strip(`a${CSI}12${CSI}2Jb`), 'ab');
            assert.strictEqual(strip(`a${CSI}12${CSI}1mb`), `a${CSI}1mb`);
        });

        it('drops a CSI cancelled by CAN or SUB', () => {
            assert.strictEqual(strip(`a${CSI}2${CAN}Jb`), 'aJb');
            assert.strictEqual(strip(`a${CSI}2${SUB}Jb`), 'aJb');
        });

        it('drops a CSI cut short by a character above 0x7F, which is kept', () => {
            assert.strictEqual(strip(`a${CSI}2éJ`), 'aéJ');
        });

        it('drops an unterminated CSI at the end', () => {
            assert.strictEqual(strip(`a${CSI}1;3`), 'a');
            assert.strictEqual(strip(`a${CSI}`), 'a');
        });

        it('drops a lone ESC at the end, before a control or a high character', () => {
            assert.strictEqual(strip(`a${ESC}`), 'a');
            assert.strictEqual(strip(`a${ESC}\r\nb`), 'a\r\nb');
            assert.strictEqual(strip(`a${ESC}éb`), 'aéb');
        });

        it('drops the first of two ESCs, and the sequence after them', () => {
            assert.strictEqual(strip(`a${ESC}${CSI}2Jb`), 'ab');
            assert.strictEqual(strip(`a${ESC}${ESC}${ESC}cb`), 'ab');
        });

        it('ignores DEL inside a sequence, as terminals do', () => {
            assert.strictEqual(strip(`a${ESC}${DEL}[2Jb`), 'ab');
            assert.strictEqual(strip(`a${CSI}2${DEL}Jb`), 'ab');
            assert.strictEqual(strip(`a${ESC}(${DEL}0b`), 'ab');
            //  rebuilt without the DEL
            assert.strictEqual(strip(`a${CSI}1${DEL}mb`), `a${CSI}1mb`);
        });

        it('drops an nF escape cut short by a C0 control, a high character or the end', () => {
            assert.strictEqual(strip(`a${ESC}(\n0`), 'a\n0');
            assert.strictEqual(strip(`a${ESC}#${FF}8`), 'a8');
            assert.strictEqual(strip(`a${ESC}(é`), 'aé');
            assert.strictEqual(strip(`a${ESC}(`), 'a');
            assert.strictEqual(strip(`a${ESC}( ${CSI}2Jb`), 'ab');
        });

        it('drops a CSI with a parameter after an intermediate, through its final', () => {
            assert.strictEqual(strip(`a${CSI}1 1mb`), 'ab');
            assert.strictEqual(strip(`a${CSI}0 1;2 Db`, CANVAS), 'ab');
        });

        it('drops a CSI whose parameters run past 128 characters', () => {
            const long = '1;'.repeat(70) + '1';
            assert.strictEqual(strip(`a${CSI}${long}mb`), 'ab');
            assert.strictEqual(strip(`a${CSI}${long}Hb`, CANVAS), 'ab');
        });
    });

    describe('SGR allow-list', () => {
        const kept = ['0', '', '1', '5', '7', '9', '22', '27', '30', '37', '39', '40']
            .concat(['47', '49', '90', '97', '100', '107', '0;1;31;44', '01;031'])
            .concat(['38;5;0', '38;5;255', '48;5;17', '38;2;0;128;255', '48;2;1;2;3']);
        for (const p of kept) {
            it(`keeps ESC[${p}m as it is`, () => {
                assert.strictEqual(strip(`${CSI}${p}mx`), `${CSI}${p}mx`);
            });
        }

        it('drops the parameters that are not allowed and keeps the rest', () => {
            assert.strictEqual(strip(`${CSI}1;10;31mx`), `${CSI}1;31mx`);
            assert.strictEqual(strip(`${CSI}11;5;12mx`), `${CSI}5mx`);
            assert.strictEqual(strip(`${CSI}53;31;73mx`), `${CSI}31mx`);
        });

        it('drops a sequence with nothing allowed in it', () => {
            for (const p of [
                '10',
                '11',
                '12',
                '10;11;12',
                '51',
                '65',
                '73',
                '99',
                '1000',
            ]) {
                assert.strictEqual(strip(`a${CSI}${p}mb`), 'ab', p);
            }
        });

        it('drops a malformed extended colour and everything after it', () => {
            assert.strictEqual(strip(`${CSI}1;38;5;300;31mx`), `${CSI}1mx`);
            assert.strictEqual(strip(`${CSI}1;38;5mx`), `${CSI}1mx`);
            assert.strictEqual(strip(`${CSI}1;48;2;1;2mx`), `${CSI}1mx`);
            assert.strictEqual(strip(`${CSI}38;7;1mx`), 'x');
            assert.strictEqual(strip(`${CSI}38;2;1;2;3;1mx`), `${CSI}38;2;1;2;3;1mx`);
        });
    });

    describe('cursor forward', () => {
        it('becomes spaces', () => {
            assert.strictEqual(strip(`a${CSI}Cb`), 'a b');
            assert.strictEqual(strip(`a${CSI}0Cb`), 'a b');
            assert.strictEqual(strip(`a${CSI}5Cb`), 'a     b');
        });

        it('is capped at maxCufSpaces (80 by default)', () => {
            assert.strictEqual(strip(`${CSI}80C`), ' '.repeat(80));
            assert.strictEqual(strip(`${CSI}81C`), ' '.repeat(80));
            assert.strictEqual(strip(`${CSI}999C`), ' '.repeat(80));
            assert.strictEqual(strip(`${CSI}99999999999999999999C`), ' '.repeat(80));
            assert.strictEqual(
                strip(`${CSI}300C`, { maxCufSpaces: 255 }),
                ' '.repeat(255)
            );
            assert.strictEqual(strip(`${CSI}9C`, { maxCufSpaces: 3 }), '   ');
            assert.strictEqual(strip(`a${CSI}9Cb`, { maxCufSpaces: 0 }), 'ab');
        });

        it('adds at most 2000 + 2 * input length spaces in all, then one per sequence', () => {
            //  500 characters: a budget of 3000; 37 full ones fit (2960), the
            //  38th would not, so it and the 62 after it are one space each
            const input = `${CSI}80C`.repeat(100);
            const out = strip(input);
            assert.strictEqual(out, ' '.repeat(37 * 80 + 63));
            //  text between them is kept as it is
            const mixed = `${CSI}80Cx`.repeat(1000);
            const outMixed = strip(mixed);
            assert.strictEqual(outMixed.replace(/ /g, ''), 'x'.repeat(1000));
            //  6000 characters: 14000 spaces of budget, then one per sequence
            assert.strictEqual(outMixed.length, 14000 + (1000 - 175) + 1000);
        });

        it('never reaches the budget in the art shipped with ENiGMA', () => {
            const fs = require('fs');
            const paths = require('path');
            const iconv = require('iconv-lite');
            const walk = (dir, acc) => {
                for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
                    const p = paths.join(dir, e.name);
                    if (e.isDirectory()) {
                        walk(p, acc);
                    } else if (/\.(ans|asc|diz|nfo)$/i.test(e.name)) {
                        acc.push(p);
                    }
                }
                return acc;
            };
            const files = walk(paths.join(__dirname, '..', 'art'), []);
            assert.ok(files.length > 50);
            for (const file of files) {
                const text = iconv.decode(fs.readFileSync(file), 'cp437');
                let wanted = 0;
                for (const m of text.matchAll(/\x1b\[([0-9]*)C/g)) {
                    // eslint-disable-line no-control-regex
                    wanted += Math.min(Number(m[1]) || 1, 80);
                }
                //  what the cursor forwards ask for fits in the budget, so
                //  each became its full run of spaces
                assert.ok(wanted <= 2000 + 2 * text.length, file);
                const spacesIn = (text.match(/ /g) || []).length;
                const spacesOut = (strip(text).match(/ /g) || []).length;
                assert.strictEqual(spacesOut - spacesIn, wanted, file);
            }
        });

        it('with anything but digits is removed', () => {
            assert.strictEqual(strip(`a${CSI}1;5Cb`), 'ab');
            assert.strictEqual(strip(`a${CSI}?5Cb`), 'ab');
        });
    });

    describe('SyncTERM font selection', () => {
        const font = `${CSI}0;40 D`;

        it('is removed in sgr mode', () => {
            assert.strictEqual(strip(`a${font}b`), 'ab');
        });

        it('is kept in canvas mode, and with fontSelect', () => {
            assert.strictEqual(strip(`a${font}b`, CANVAS), `a${font}b`);
            assert.strictEqual(strip(`a${font}b`, { fontSelect: true }), `a${font}b`);
            assert.strictEqual(
                strip(`a${font}b`, { mode: 'canvas', fontSelect: false }),
                'ab'
            );
        });

        it('is only the space-D form', () => {
            assert.strictEqual(strip(`a${CSI}0;40 Eb`, CANVAS), 'ab');
            assert.strictEqual(strip(`a${CSI}0;40!Db`, CANVAS), 'ab');
            assert.strictEqual(strip(`a${CSI}0;40  Db`, CANVAS), 'ab');
        });
    });

    describe('a CSI split by a line break (#1248 round 2)', () => {
        const CR = '\r';
        const LF = '\n';

        it('keeps the colour, after the line break (sgr mode)', () => {
            assert.strictEqual(strip(`a${CSI}1;31${LF}mred`), `a${LF}${CSI}1;31mred`);
            assert.strictEqual(
                strip(`a${CSI}0;1;3${CR}${LF}7mwhite`),
                `a${CR}${LF}${CSI}0;1;37mwhite`
            );
        });

        it('keeps the colour, after the line break (canvas mode)', () => {
            assert.strictEqual(
                strip(`a${CSI}1;31${LF}mred`, CANVAS),
                `a${LF}${CSI}1;31mred`
            );
            assert.strictEqual(
                strip(`a${CSI}0;1;3${CR}${LF}7mwhite`, CANVAS),
                `a${CR}${LF}${CSI}0;1;37mwhite`
            );
        });

        it('takes several breaks inside one sequence', () => {
            assert.strictEqual(
                strip(`a${CSI}1${CR}${LF};3${LF}1${CR}mred`),
                `a${CR}${LF}${LF}${CR}${CSI}1;31mred`
            );
            assert.strictEqual(
                strip(`a${CSI}${LF}${LF}${LF}mx`, CANVAS),
                `a${LF}${LF}${LF}${CSI}mx`
            );
        });

        it('drops what came before the break of a sequence that is not kept, and shows the rest', () => {
            assert.strictEqual(strip(`a${CSI}2${CR}${LF}Jb`), `a${CR}${LF}Jb`);
            assert.strictEqual(strip(`a${CSI}8;1${LF};1tb`), `a${LF};1tb`);
            assert.strictEqual(strip(`a${CSI}5${LF}db`, CANVAS), `a${LF}db`);
            assert.strictEqual(strip(`a${CSI}?10${LF}49hb`), `a${LF}49hb`);
            //  an SGR with nothing allow-listed in it is not kept either
            assert.strictEqual(strip(`a${CSI}99${LF}mb`), `a${LF}mb`);
            //  C1 CSI is never kept
            assert.strictEqual(strip(`a${ch(0x9b)}1${LF}mb`), `a${LF}mb`);
        });

        it('keeps the break when the sequence is cut short or never ends', () => {
            assert.strictEqual(strip(`a${CSI}1;3${LF}${CSI}32mb`), `a${LF}${CSI}32mb`);
            assert.strictEqual(strip(`a${CSI}1;3${LF}éb`), `a${LF}éb`);
            assert.strictEqual(strip(`a${CSI}1;3${LF}`), `a${LF}`);
            //  CAN is a glyph position again once the sequence is given up
            assert.strictEqual(strip(`a${CSI}1;3${LF}${CAN}b`), `a${LF}${CAN}b`);
        });

        it('drops the other C0 controls inside a sequence and carries on', () => {
            assert.strictEqual(
                strip(`a${CSI}1${BEL};3${BS}1${FF}mred`),
                `a${CSI}1;31mred`
            );
            assert.strictEqual(strip(`a${CSI}1${ch(0x10)}mx`), `a${CSI}1mx`);
            assert.strictEqual(strip(`a${CSI}1${NUL}${VT}mx`, CANVAS), `a${CSI}1mx`);
        });

        it('writes a TAB inside a sequence before it, as a space in singleLine', () => {
            assert.strictEqual(strip(`a${CSI}1\tmx`), `a\t${CSI}1mx`);
            assert.strictEqual(
                strip(`a${CSI}1\tmx`, { singleLine: true }),
                `a ${CSI}1mx`
            );
        });

        it('in singleLine mode removes the break and keeps the colour', () => {
            assert.strictEqual(
                strip(`a${CSI}1;31${CR}${LF}mred`, { singleLine: true }),
                `a${CSI}1;31mred`
            );
        });

        it('renders the colour of the Xibalba census shapes through ansiPrep', done => {
            const ansiPrep = require('../core/ansi_prep.js');
            //  as ark_b0tz posts have them: an SGR wrapped at the line break
            const input = `${CSI}0;1;33mtop${CSI}1;3${LF}4mblue`;
            ansiPrep(
                input,
                {
                    termWidth: 80,
                    termHeight: 25,
                    cols: 40,
                    rows: 'auto',
                    forceLineTerm: true,
                },
                (err, out) => {
                    assert.ifError(err);
                    const second = out.split('\r\n')[1];
                    assert.ok(second.includes('blue'), JSON.stringify(out));
                    assert.ok(/\x1b\[[0-9;]*34m/.test(second), JSON.stringify(second)); // eslint-disable-line no-control-regex
                    assert.ok(
                        second.replace(SGR_RE, '').startsWith('blue'),
                        'no stray parameter text'
                    );
                    return done();
                }
            );
        });
    });

    describe('a split CSI is read whole only when it is kept (#1248 round 4)', () => {
        const CR = '\r';
        const LF = '\n';
        const SINGLE = { singleLine: true };

        it('renders the one census colour split by LF, in both modes', () => {
            for (const opts of [{}, CANVAS]) {
                assert.strictEqual(
                    strip(`top${CSI}1;3${LF}4mblue`, opts),
                    `top${LF}${CSI}1;34mblue`
                );
            }
            assert.strictEqual(
                strip(`top${CSI}1;3${LF}4mblue`, SINGLE),
                `top${CSI}1;34mblue`
            );
        });

        it('shows the letter after the break in the census shapes', () => {
            //  ESC[1;3 LF S... and the like: canvas S (14), M (6), T (1), t (1)
            for (const final of ['S', 'M', 'T', 't']) {
                assert.strictEqual(
                    strip(`a${CSI}1;3${LF}${final}ysop`, CANVAS),
                    `a${LF}${final}ysop`,
                    final
                );
            }
            //  sgr mode: t (7), | (2), R, [, \\ (1 each)
            for (const final of ['t', '|', 'R', '[', '\\']) {
                assert.strictEqual(
                    strip(`a${CSI}0${CR}${final}he`),
                    `a${CR}${final}he`,
                    final
                );
                assert.strictEqual(
                    strip(`a${CSI}0${CR}${final}he`, { pablodraw24bit: true }),
                    `a${CR}${final}he`,
                    final
                );
            }
            assert.strictEqual(strip(`a${CSI}0${CR}the`, CANVAS), `a${CR}the`);
        });

        it('shows what follows the first break when several are inside a sequence', () => {
            assert.strictEqual(
                strip(`a${CSI}1${CR}${LF};3${LF}Sysop`),
                `a${CR}${LF};3${LF}Sysop`
            );
            assert.strictEqual(
                strip(`a${CSI}1${CR}${LF};3${LF}Sysop`, CANVAS),
                `a${CR}${LF};3${LF}Sysop`
            );
            assert.strictEqual(
                strip(`a${CSI}1${CR}${LF};3${LF}Sysop`, SINGLE),
                'a;3Sysop'
            );
            //  and reads it whole when it is kept
            assert.strictEqual(
                strip(`a${CSI}1${CR}${LF};3${LF}1mred`, SINGLE),
                `a${CSI}1;31mred`
            );
        });

        it('goes on from the first C0 control, whatever it is', () => {
            assert.strictEqual(strip(`a${CSI}1;3${BEL}${LF}Sy`), `a${LF}Sy`);
            assert.strictEqual(strip(`a${CSI}1;3\tSy`), 'a\tSy');
            assert.strictEqual(strip(`a${CSI}1;3\tSy`, SINGLE), 'a Sy');
            //  a glyph position is text again
            assert.strictEqual(strip(`a${CSI}1;3${ch(0x10)}Sy`), `a${ch(0x10)}Sy`);
        });

        it('shows the text after the break when the sequence is cut short (#1248 round 5)', () => {
            for (const opts of [{}, CANVAS]) {
                //  a character >= 0x80
                assert.strictEqual(
                    strip(`${CSI}0${LF}2024-12-06 été`, opts),
                    `${LF}2024-12-06 été`
                );
                //  the end of the input
                assert.strictEqual(strip(`${CSI}0${LF}12 34 56`, opts), `${LF}12 34 56`);
                //  ESC
                assert.strictEqual(
                    strip(`a${CSI}1;3${LF}4;5${CSI}0mb`, opts),
                    `a${LF}4;5${CSI}0mb`
                );
                assert.strictEqual(
                    strip(`a${CSI}1;3${LF}${CSI}32mb`, opts),
                    `a${LF}${CSI}32mb`
                );
                //  CAN
                assert.strictEqual(
                    strip(`a${CSI}0${LF}12${CAN}b`, opts),
                    `a${LF}12${CAN}b`
                );
            }
            //  SUB: dropped; in canvas mode the input ends there, after the text
            assert.strictEqual(strip(`a${CSI}0${LF}12${SUB}b`), `a${LF}12b`);
            assert.strictEqual(strip(`a${CSI}0${LF}12${SUB}b`, CANVAS), `a${LF}12`);
            //  singleLine
            assert.strictEqual(strip(`${CSI}0${LF}12 34 56`, SINGLE), '12 34 56');
            assert.strictEqual(strip(`a${CSI}1;3${LF}${CSI}32mb`, SINGLE), `a${CSI}32mb`);
            //  without a break, a cut-short fragment is dropped as before
            assert.strictEqual(strip(`a${CSI}12${CSI}1mb`), `a${CSI}1mb`);
            assert.strictEqual(strip(`a${CSI}12éb`), 'aéb');
            assert.strictEqual(strip(`a${CSI}12`), 'a');
        });

        it('sgr mode: a cursor forward split by a break is not read whole', () => {
            assert.strictEqual(strip(`a${CSI}5${LF}Cars`), `a${LF}Cars`);
        });

        it('canvas mode: a cursor sequence split by a break is not read whole', () => {
            //  as Xibalba has it: ESC[0, LF, 'S' then punctuation is text,
            //  not a scroll
            assert.strictEqual(strip(`a${CSI}0${LF}S) b`, CANVAS), `a${LF}S) b`);
            assert.strictEqual(strip(`a${CSI}${LF}S: b`, CANVAS), `a${LF}S: b`);
            for (const seq of [
                '5\nCb',
                '10;\n5Hb',
                '0\nKb',
                '\nsb',
                '2\nMb',
                '?25\nhb',
            ]) {
                const [before, after] = seq.split('\n');
                assert.strictEqual(
                    strip(`a${CSI}${before}${LF}${after}`, CANVAS),
                    `a${LF}${after}`
                );
            }
            //  whole, the canvas keeps them as before
            assert.strictEqual(strip(`a${CSI}0Sb`, CANVAS), `a${CSI}0Sb`);
            assert.strictEqual(strip(`a${CSI}5Cb`, CANVAS), `a${CSI}5Cb`);
        });

        it('reads font selection whole where it is kept', () => {
            assert.strictEqual(
                strip(`a${CSI}0;3${LF}9 Db`, CANVAS),
                `a${LF}${CSI}0;39 Db`
            );
            assert.strictEqual(strip(`a${CSI}0;3${LF}9 Db`), `a${LF}9 Db`);
            assert.strictEqual(
                strip(`a${CSI}0;3${LF}9 Db`, { fontSelect: true }),
                `a${LF}${CSI}0;39 Db`
            );
        });

        it('reads at most 256 past the first C0 control', () => {
            const near = LF.repeat(255);
            assert.strictEqual(strip(`a${CSI}1${near}mb`), `a${near}${CSI}1mb`);
            const far = LF.repeat(300);
            assert.strictEqual(strip(`a${CSI}1${far}mb`), `a${far}mb`);
        });

        it('through ansiPrep, the letter after the break is on the canvas', done => {
            const ansiPrep = require('../core/ansi_prep.js');
            ansiPrep(
                `${CSI}0;1;33mtop${CSI}1;3${LF}Sysop`,
                {
                    termWidth: 80,
                    termHeight: 25,
                    cols: 40,
                    rows: 'auto',
                    forceLineTerm: true,
                },
                (err, out) => {
                    assert.ifError(err);
                    const second = out.split('\r\n')[1];
                    assert.ok(
                        second.replace(SGR_RE, '').startsWith('Sysop'),
                        JSON.stringify(out)
                    );
                    return done();
                }
            );
        });
    });

    describe('PabloDraw 24-bit colour (ESC [ 0|1 ; r ; g ; b t)', () => {
        const PD = { pablodraw24bit: true };

        it('is kept when well formed, for a terminal that draws it', () => {
            for (const p of ['0;0;0;0', '1;255;255;255', '1;10;128;3', '0;01;002;255']) {
                assert.strictEqual(strip(`a${CSI}${p}tb`, PD), `a${CSI}${p}tb`, p);
                assert.strictEqual(
                    strip(`a${CSI}${p}tb`, { ...PD, singleLine: true }),
                    `a${CSI}${p}tb`,
                    p
                );
            }
        });

        it('is dropped by default (a terminal not known to draw it)', () => {
            for (const p of ['0;0;0;0', '1;255;255;255', '1;10;128;3']) {
                assert.strictEqual(strip(`a${CSI}${p}tb`), 'ab', p);
                assert.strictEqual(
                    strip(`a${CSI}${p}tb`, { pablodraw24bit: false }),
                    'ab'
                );
            }
        });

        it('is rejoined across a line break only when it is kept', () => {
            assert.strictEqual(
                strip(`a${CSI}1;255;0;\r\n0tb`, PD),
                `a\r\n${CSI}1;255;0;0tb`
            );
            assert.strictEqual(strip(`a${CSI}1;255;0;\r\n0tb`), 'a\r\n0tb');
            //  the census shape: ESC[0, a break, then text starting with 't'
            assert.strictEqual(strip(`a${CSI}0\rthe`, PD), 'a\rthe');
        });

        it('is dropped when malformed, whatever the terminal', () => {
            for (const p of [
                '2;1;2;3',
                '1;256;0;0',
                '1;0;0',
                '1;0;0;0;0',
                '1;;0;0',
                '1;1000;0;0',
                '?1;1;1;1',
            ]) {
                assert.strictEqual(strip(`a${CSI}${p}tb`, PD), 'ab', p);
            }
            assert.strictEqual(strip(`a${CSI}1;1;1 1tb`, PD), 'ab');
        });

        it('does not keep window operations', () => {
            for (const p of ['8;1;1', '8;25;80', '14', '18', '21', '22;0', '9;1', '']) {
                assert.strictEqual(strip(`a${CSI}${p}tb`, PD), 'ab', p);
            }
        });

        it('in canvas mode is passed to the parser, and ansiPrep lets nothing through', done => {
            assert.strictEqual(strip(`a${CSI}1;1;2;3tb`, CANVAS), `a${CSI}1;1;2;3tb`);
            const ansiPrep = require('../core/ansi_prep.js');
            ansiPrep(
                `${CSI}1;31mred${CSI}1;10;20;30tx${CSI}8;1;1ty`,
                {
                    termWidth: 80,
                    termHeight: 25,
                    cols: 40,
                    rows: 'auto',
                    forceLineTerm: true,
                },
                (err, out) => {
                    assert.ifError(err);
                    assertInvariant(out, { fontSelect: true }, 'ansiPrep');
                    assert.strictEqual(out.replace(SGR_RE, '').trimEnd(), 'redxy');
                    return done();
                }
            );
        });
    });

    describe('canvas mode', () => {
        it('keeps what ANSIEscapeParser replays onto its canvas', () => {
            const kept = [`${CSI}10;20H`, `${CSI}2J`, `${CSI}K`, `${CSI}5C`, `${CSI}3A`]
                .concat([
                    `${CSI}s`,
                    `${CSI}u`,
                    `${CSI}?25l`,
                    `${CSI}=255h`,
                    `${CSI}0;1;2;3t`,
                ])
                .concat([
                    `${ESC}7`,
                    `${ESC}8`,
                    `${ESC}D`,
                    `${ESC}E`,
                    `${ESC}H`,
                    `${ESC}M`,
                ]);
            for (const seq of kept) {
                assert.strictEqual(
                    strip(`a${seq}b`, CANVAS),
                    `a${seq}b`,
                    JSON.stringify(seq)
                );
            }
        });

        it('removes what the parser would leave in the canvas as characters', () => {
            const removed = [
                `${CSI}5d`,
                `${ESC}c`,
                `${ESC}]0;t${BEL}`,
                `${ESC}#8`,
            ].concat([`${CSI}5;10r`, `${CSI}>0c`, `${CSI}1 q`, `${ch(0x9b)}2J`, FF, BEL]);
            for (const seq of removed) {
                assert.strictEqual(strip(`a${seq}b`, CANVAS), 'ab', JSON.stringify(seq));
            }
        });

        it('stops at SUB, where the parser stops', () => {
            assert.strictEqual(strip(`art${SUB}SAUCE00`, CANVAS), 'art');
            assert.strictEqual(strip(`art${CSI}1;3${SUB}SAUCE00`, CANVAS), 'art');
            assert.strictEqual(strip(`art${ESC}]0;t${SUB}SAUCE00`, CANVAS), 'art');
        });

        it('keeps exactly the CSI finals the parser acts on', () => {
            const { ANSIEscapeParser } = require('../core/ansi_escape_parser.js');
            for (let code = 0x40; code <= 0x7e; ++code) {
                const seq = `${CSI}1${ch(code)}`;
                const parser = new ANSIEscapeParser({ termHeight: 25, termWidth: 80 });
                let acted = false;
                parser.on('control', () => (acted = true));
                parser.parse(`a${seq}b`);
                const kept = strip(`a${seq}b`, CANVAS) === `a${seq}b`;
                assert.strictEqual(kept, acted, JSON.stringify(seq));
            }
        });
    });

    describe('cursorForward: move', () => {
        const M = { singleLine: true, maxCufSpaces: 99, cursorForward: 'move' };
        const {
            stripRowControls,
            clampCursorForward,
        } = require('../core/string_util.js');

        it('keeps cursor forward as a move, capped; other cursor moves go', () => {
            assert.strictEqual(strip(`a${CSI}3Cb`, M), `a${CSI}3Cb`);
            assert.strictEqual(strip(`a${CSI}Cb${CSI}0Cc`, M), `a${CSI}1Cb${CSI}1Cc`);
            assert.strictEqual(strip(`a${CSI}500Cb`, M), `a${CSI}99Cb`);
            assert.strictEqual(strip(`a${CSI}2Ab${CSI}3Dc${CSI}4Bd`, M), 'abcd');
            assert.strictEqual(stripRowControls(`a${CSI}3Cb`), `a${CSI}3Cb`);
            //  idempotent
            const once = strip(`a${CSI}500Cb${CSI}Cc`, M);
            assert.strictEqual(strip(once, M), once);
        });

        it('the per-call budget holds for moves too', () => {
            const out = strip(`${CSI}99C`.repeat(5000), M);
            const total = [...out.matchAll(/\x1b\[(\d+)C/g)].reduce(
                (t, m) => t + +m[1],
                0
            );
            assert.ok(total <= 2000 + 2 * 5 * 5000 + 5000, String(total));
        });

        it('spaces stay the default (multi-line views, direct writes)', () => {
            assert.strictEqual(strip(`a${CSI}3Cb`), 'a   b');
            assert.strictEqual(strip(`a${CSI}3Cb`, { singleLine: true }), 'a   b');
        });

        it('clampCursorForward(): no move past the width; text left alone', () => {
            assert.strictEqual(
                clampCursorForward(`ab${CSI}10Ccd${CSI}5Ce`, 8),
                `ab${CSI}6Ccde`
            );
            assert.strictEqual(clampCursorForward(`ab${CSI}10Ccd`, 20), `ab${CSI}10Ccd`);
            assert.strictEqual(clampCursorForward(`abcdefgh${CSI}3Cx`, 5), 'abcdefghx');
            assert.strictEqual(
                clampCursorForward(`${CSI}1;31mab${CSI}Cc`, 2),
                `${CSI}1;31mabc`
            );
            assert.strictEqual(clampCursorForward('plain', 2), 'plain');
            assert.strictEqual(clampCursorForward(`a${CSI}5C`, undefined), `a${CSI}5C`);
            //  a row that starts past the edge: no move
            assert.strictEqual(clampCursorForward(`a${CSI}5Cb`, -3), 'ab');
        });
    });

    describe('singleLine', () => {
        it('removes CR and LF and turns TAB into a space', () => {
            assert.strictEqual(strip('a\r\nb\nc\rd\te', { singleLine: true }), 'abcd e');
        });

        it('cleans the rest as in sgr mode', () => {
            assert.strictEqual(
                strip(`Re: hi${CSI}2J${ESC}]0;t${BEL}${FF}${CSI}1mx`, {
                    singleLine: true,
                }),
                `Re: hi${CSI}1mx`
            );
        });

        it('removes only the introducer of an unterminated string', () => {
            //  the rest of a view's row (the board's own columns) stays
            const S = { singleLine: true };
            assert.strictEqual(strip(`a${ESC}]0;t\r\nb`, S), 'a0;tb');
            assert.strictEqual(strip(`subj${ESC}]x      from`, S), 'subjx      from');
            assert.strictEqual(strip(`subj\x90abc  from`, S), 'subjabc  from');
            assert.strictEqual(strip(`subj${ESC}Pq  from`, S), 'subjq  from');
            //  terminated, or cut by another escape: removed as before
            assert.strictEqual(strip(`a${ESC}]0;t${BEL}b`, S), 'ab');
            assert.strictEqual(strip(`a${ESC}]0;t${CSI}31mb`, S), `a${CSI}31mb`);
            //  several introducers: each unterminated one goes alone; after
            //  a line break a string can be terminated again
            assert.strictEqual(strip('\x9da\x9db\x90c', S), 'abc');
            assert.strictEqual(strip('\x9da\r\n\x9db', S), 'ab');
            assert.strictEqual(strip(`\x9da\n\x9db${BEL}c`, S), 'ac');
            assert.strictEqual(strip(`\x9da\x9db${BEL}c`, S), 'c');
            //  multi-line mode: to the end of the line, as before
            assert.strictEqual(strip(`a${ESC}]0;t\r\nb`), 'a\r\nb');
        });
    });

    describe('hyperlinks', () => {
        const H = { hyperlinks: true };
        const url = 'https://example.com/file.zip';

        it('are removed by default, leaving their text', () => {
            assert.strictEqual(strip(link(url, url)), url);
        });

        it('keep the form ansi.osc8Hyperlink() writes, text equal to the address', () => {
            const ansi = require('../core/ansi_term.js');
            assert.strictEqual(strip(ansi.osc8Hyperlink(url, url), H), link(url, url));
            assert.strictEqual(
                strip(`a ${link(url, url)} b`, H),
                `a ${link(url, url)} b`
            );
        });

        it('keep a link whose text is the start of the address', () => {
            const text = 'https://example.com/';
            assert.strictEqual(strip(link(url, text), H), link(url, text));
            assert.strictEqual(
                strip(link('HTTP://X.ORG/a', 'HTTP://X.ORG/'), H),
                link('HTTP://X.ORG/a', 'HTTP://X.ORG/')
            );
        });

        it('drop a link whose text stops before the end of the host', () => {
            //  what is shown names another host than the link goes to
            for (const [u, text] of [
                ['https://bank.example.net/', 'https://bank.example'],
                ['https://bank.example/x', 'https://bank.example'],
                ['https://bank.example:8443/', 'https://bank.example'],
                ['https://bank.example', 'https://bank.ex'],
            ]) {
                assert.strictEqual(strip(link(u, text), H), text, u);
            }
        });

        it('drop a link whose text is not the address', () => {
            assert.strictEqual(strip(link(url, 'click here'), H), 'click here');
            assert.strictEqual(
                strip(link(url, 'https://example.org'), H),
                'https://example.org'
            );
        });

        it('drop schemes other than http and https', () => {
            for (const u of [
                'javascript:alert(1)',
                'file:///etc/passwd',
                'ftp://x/y',
                'ssh://x',
            ]) {
                assert.strictEqual(strip(link(u, u), H), u);
            }
        });

        it('drop the BEL form, parameters, and unclosed or mismatched links', () => {
            const belForm = `${ESC}]8;;${url}${BEL}${url}${ESC}]8;;${BEL}`;
            assert.strictEqual(strip(belForm, H), url);
            const withId = `${ESC}]8;id=1;${url}${ST}${url}${ESC}]8;;${ST}`;
            assert.strictEqual(strip(withId, H), url);
            assert.strictEqual(strip(`${ESC}]8;;${url}${ST}${url}`, H), url);
            assert.strictEqual(
                strip(`${ESC}]8;;${url}${ST}${url}${ESC}]8;;x${ST}`, H),
                url
            );
            assert.strictEqual(strip(link(`${url} x`, url), H), url); //  a space in the address
        });

        it('drop a link with control characters in its text or address', () => {
            assert.strictEqual(strip(link(url, `https:${CSI}2J`), H), 'https:');
            assert.strictEqual(strip(link(url, `https:${FF}`), H), 'https:');
            assert.strictEqual(
                strip(`${ESC}]8;;https://a${BEL}b${ST}x${ESC}]8;;${ST}`, H),
                'bx'
            );
        });

        it('drop a nested link but keep the outer text', () => {
            const nested = `${ESC}]8;;${url}${ST}https://${link(url, url)}${ESC}]8;;${ST}`;
            assertInvariant(strip(nested, H), H, nested);
        });
    });

    describe('properties', () => {
        //  deterministic generator (LCG)
        function rng(seed) {
            let x = seed;
            return () => (x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
        }

        const ALPHABET = [ESC, ESC, `${ESC}[`, `${ESC}]`, `${ESC}]8;;`, '8;;http://x/']
            .concat(['[', ']', 'P', 'X', '^', '_', '\\', ';', ':', '<', '=', '>', '?'])
            .concat([
                '0',
                '1',
                '2',
                '5',
                '38',
                '48',
                '255',
                '999',
                'm',
                'C',
                'D',
                'H',
                'J',
            ])
            .concat([
                'd',
                'q',
                'c',
                't',
                '7',
                '8',
                'M',
                'E',
                ' ',
                '#',
                '(',
                '!',
                '$',
                DEL,
            ])
            .concat([
                BEL,
                CAN,
                SUB,
                NUL,
                BS,
                VT,
                FF,
                '\t',
                '\r',
                '\n',
                ch(0x01),
                ch(0x0e),
            ])
            .concat([
                ch(0x10),
                ch(0x1f),
                ch(0x9b),
                ch(0x9c),
                ch(0x9d),
                ch(0x85),
                ch(0x90),
            ])
            .concat([ch(0x2028), ch(0xd800), ch(0xdc00), 'a', 'é', '█', 'http://x/']);

        const OPTION_SETS = [
            {},
            CANVAS,
            { singleLine: true },
            { hyperlinks: true },
            { fontSelect: true },
            { pablodraw24bit: true },
            { mode: 'canvas', hyperlinks: true, singleLine: true },
        ];

        it('meets the output contract and is idempotent on random input', () => {
            const rand = rng(1248);
            for (let i = 0; i < 10000; ++i) {
                let s = '';
                const len = 1 + Math.floor(rand() * 24);
                for (let j = 0; j < len; ++j) {
                    s += ALPHABET[Math.floor(rand() * ALPHABET.length)];
                }
                for (const opts of OPTION_SETS) {
                    const out = strip(s, opts);
                    assertInvariant(out, opts, s);
                    assert.strictEqual(
                        strip(out, opts),
                        out,
                        `not idempotent: ${JSON.stringify(s)}`
                    );
                }
            }
        });

        it('is linear: 1 MB inputs in under 500 ms each (tens of ms on a dev box)', () => {
            const MB = 1024 * 1024;
            const inputs = {
                'ESC run': ESC.repeat(MB),
                'ESC [ run': `${ESC}[`.repeat(MB / 2),
                'unterminated OSC': `${ESC}]0;` + 'x'.repeat(MB),
                'OSC 8 openers': `${ESC}]8;;http://x/`.repeat(MB / 16),
                'OSC 8 links': link('http://x/y', 'http://x').repeat(MB / 32),
                'long SGR': `${CSI}${'1;'.repeat(MB / 2)}m`,
                'SGR and text': `${CSI}1;31mab`.repeat(MB / 9),
                'C1 CSI run': ch(0x9b).repeat(MB),
                //  unterminated strings: single-line mode removes only the
                //  introducer and reads on, so each is met again and again
                'C1 OSC run': ch(0x9d).repeat(MB),
                'C1 OSC and text': `${ch(0x9d)}abc `.repeat(MB / 5),
                'C1 DCS, SOS, PM, APC run':
                    `${ch(0x90)}${ch(0x98)}${ch(0x9e)}${ch(0x9f)}`.repeat(MB / 4),
                'ESC ] run': `${ESC}]`.repeat(MB / 2),
                'ESC P and text': `${ESC}Pabc `.repeat(MB / 6),
                'parameters after intermediates': `${CSI} 1`.repeat(MB / 4),
                'line breaks inside one CSI': `${CSI}1` + '\r\n'.repeat(MB / 2) + 'm',
                'CSI split by line breaks': `${CSI}1;3\n1m`.repeat(MB / 8),
                'split CSIs not kept': `${CSI}1;3\nSysop `.repeat(MB / 12),
                'split CSIs read to the limit': (
                    `${CSI}1` +
                    '\n'.repeat(255) +
                    'S'
                ).repeat(MB / 259),
                'split CSIs past the limit': (`${CSI}1` + '\n'.repeat(300) + 'm').repeat(
                    MB / 304
                ),
                'parameters and line breaks alternating':
                    `${CSI}` + '\n1'.repeat(MB / 2) + 'm',
                'cursor forward run': `${CSI}80C`.repeat(MB / 5),
                'plain text': 'abcdefgh'.repeat(MB / 8),
                'mixed controls': `ab${FF}${BEL}cd\r\n`.repeat(MB / 8),
            };
            for (const [name, input] of Object.entries(inputs)) {
                for (const opts of [
                    {},
                    CANVAS,
                    { hyperlinks: true },
                    { singleLine: true },
                    { singleLine: true, hyperlinks: true },
                ]) {
                    const start = process.hrtime.bigint();
                    strip(input, opts);
                    const ms = Number(process.hrtime.bigint() - start) / 1e6;
                    assert.ok(ms < 500, `${name} ${JSON.stringify(opts)}: ${ms} ms`);
                }
            }
        });
    });
});
