'use strict';

const { strict: assert } = require('assert');

const { wordWrapText } = require('../core/word_wrap.js');
const { renderStringLength } = require('../core/string_util.js');

describe('wordWrapText', () => {
    it('wraps words at the width', () => {
        const { wrapped } = wordWrapText('the quick brown fox jumps over the lazy dog', {
            width: 15,
        });
        assert.deepEqual(wrapped, ['the quick brown', 'fox jumps over', 'the lazy dog']);
    });

    it('breaks a word too long for the width', () => {
        const { wrapped } = wordWrapText('abcdefghijklmnopqrstuvwxyz', { width: 10 });
        assert.deepEqual(wrapped, ['abcdefghij', 'klmnopqrst', 'uvwxyz']);
    });

    it('breaks wide characters by columns, starting on the first line', () => {
        const { wrapped } = wordWrapText('日本語日本語日本語日本語', {
            width: 10,
            pipeCodeSupport: true,
        });
        assert.deepEqual(wrapped, ['日本語日本', '語日本語日', '本語']);
        wrapped.forEach(l => assert.ok(renderStringLength(l) <= 10, l));
    });

    it('puts a character wider than the width on its own line, with no blank line', () => {
        const { wrapped } = wordWrapText('日本語', { width: 1, pipeCodeSupport: true });
        assert.deepEqual(wrapped, ['日', '本', '語']);
    });

    it('never breaks a surrogate pair', () => {
        //  Each emoji is two UTF-16 code units and two columns
        const { wrapped } = wordWrapText('😀😀😀😀😀😀', {
            width: 5,
            pipeCodeSupport: true,
        });
        assert.deepEqual(wrapped, ['😀😀', '😀😀', '😀😀']);
    });

    it('never breaks a grapheme cluster', () => {
        const flags = '🇯🇵🇰🇷🇺🇸';
        assert.deepEqual(
            wordWrapText(flags, { width: 6, pipeCodeSupport: true }).wrapped,
            ['🇯🇵', '🇰🇷', '🇺🇸']
        );

        const thumbs = '👍🏽👍🏽👍🏽';
        assert.deepEqual(
            wordWrapText(thumbs, { width: 6, pipeCodeSupport: true }).wrapped,
            ['👍🏽', '👍🏽', '👍🏽']
        );

        const accented = 'e\u0301'.repeat(12);
        assert.deepEqual(wordWrapText(accented, { width: 10 }).wrapped, [
            'e\u0301'.repeat(10),
            'e\u0301'.repeat(2),
        ]);
    });

    it('keeps a word with a colour code in it together', () => {
        const { wrapped } = wordWrapText('|07The quick brown fox |12jumps|07. Next', {
            width: 26,
            pipeCodeSupport: true,
        });
        assert.deepEqual(wrapped, ['|07The quick brown fox |12jumps|07.', '|07Next']);
    });

    it('breaks a long word with a colour code in it at the full width', () => {
        const { wrapped } = wordWrapText('|12aaaaaaaa|07bbbbbbbbbbbb', {
            width: 10,
            pipeCodeSupport: true,
        });
        assert.deepEqual(wrapped, ['|12aaaaaaaa|07bb', '|07bbbbbbbbbb']);
    });

    it('keeps a pipe code whole where wide characters are broken', () => {
        const { wrapped } = wordWrapText('日本語日本語|12日本語', {
            width: 10,
            pipeCodeSupport: true,
        });
        assert.deepEqual(wrapped, ['日本語日本', '語|12日本語']);
        wrapped.forEach(l => assert.ok(renderStringLength(l) <= 10, l));
    });

    describe('spaces where a line breaks (#1374)', () => {
        const ESC = '\x1b';
        const wrap = (text, opts) => wordWrapText(text, opts).wrapped;

        it('a word that fills the width leaves no line of just a space', () => {
            assert.deepEqual(wrap('abcd efgh ijkl', { width: 4 }), [
                'abcd',
                'efgh',
                'ijkl',
            ]);
        });

        it('text that fits exactly is not wrapped a word early', () => {
            assert.deepEqual(wrap('the quick brown fox jumps', { width: 9 }), [
                'the quick',
                'brown fox',
                'jumps',
            ]);
        });

        it('wraps at width 1', () => {
            assert.deepEqual(wrap('a b c', { width: 1 }), ['a', 'b', 'c']);
            assert.deepEqual(wrap('ab c', { width: 1 }), ['a', 'b', 'c']);
        });

        it('drops a run of spaces at a break, and keeps one within a line', () => {
            assert.deepEqual(wrap('abc   def', { width: 4 }), ['abc', 'def']);
            assert.deepEqual(wrap('a   b', { width: 10 }), ['a   b']);
            assert.deepEqual(wrap('a  b  c', { width: 4 }), ['a  b', 'c']);
        });

        it('keeps spaces at the end of the text only if they fit', () => {
            assert.deepEqual(wrap('ab  ', { width: 4 }), ['ab  ']);
            assert.deepEqual(wrap('ab  ', { width: 3 }), ['ab']);
            assert.deepEqual(wrap('abc def  ', { width: 7 }), ['abc def']);
        });

        it('keeps an indent at the start of the text', () => {
            assert.deepEqual(wrap('  indent me please', { width: 8 }), [
                '  indent',
                'me',
                'please',
            ]);
            assert.deepEqual(wrap('   ', { width: 2 }), ['  ', ' ']);
        });

        it('wraps empty text to one empty line', () => {
            assert.deepEqual(wrap('', { width: 4 }), ['']);
        });

        it('breaks at pipe codes next to a space, carrying the colour', () => {
            assert.deepEqual(
                wrap('|07abcd |12efgh', { width: 4, pipeCodeSupport: true }),
                ['|07abcd', '|07|12efgh']
            );
            //  codes alone after the spaces: on the line, not one of their own
            assert.deepEqual(
                wrap('hello world |07 again', { width: 11, pipeCodeSupport: true }),
                ['hello world|07', '|07again']
            );
        });

        it('breaks at an ESC sequence next to a space', () => {
            assert.deepEqual(wrap(`abcd ${ESC}[1mefgh`, { width: 4 }), [
                'abcd',
                `${ESC}[1mefgh`,
            ]);
            assert.deepEqual(wrap(`abcd${ESC}[0m efgh`, { width: 4 }), [
                `abcd${ESC}[0m`,
                'efgh',
            ]);
        });

        it('treats an ideographic space as a space', () => {
            const opts = { width: 6, pipeCodeSupport: true };
            assert.deepEqual(wrap('日本語\u3000日本語', opts), ['日本語', '日本語']);
            assert.deepEqual(wrap('日本語\u3000日本語', { ...opts, width: 14 }), [
                '日本語\u3000日本語',
            ]);
        });

        it('keeps other spaces it breaks at (em space, zero width space)', () => {
            //  these were dropped from the text before
            assert.deepEqual(wrap('a\u2003b c', { width: 10 }), ['a\u2003b c']);
            assert.deepEqual(wrap('a\u200bb c', { width: 10 }), ['a\u200bb c']);
            assert.deepEqual(wrap('abcd\u2003efgh', { width: 4 }), ['abcd', 'efgh']);
        });

        it('does not break at a no-break space', () => {
            //  no-break space, figure space, narrow no-break space
            ['\u00a0', '\u2007', '\u202f'].forEach(nbsp => {
                assert.deepEqual(wrap(`Total 10${nbsp}km`, { width: 8 }), [
                    'Total',
                    `10${nbsp}km`,
                ]);
                assert.deepEqual(wrap(`a${nbsp}b c`, { width: 10 }), [`a${nbsp}b c`]);
                //  part of the word, so a word too long for the width keeps it
                assert.deepEqual(wrap(`abcd${nbsp}efgh`, { width: 4 }), [
                    'abcd',
                    `${nbsp}efg`,
                    'h',
                ]);
            });
        });

        it('treats no-break spaces at the end of the text as trailing spaces (#1383)', () => {
            ['\u00a0', '\u2007', '\u202f'].forEach(nbsp => {
                //  dropped if they do not fit
                assert.deepEqual(wrap(`hello world${nbsp}`, { width: 11 }), [
                    'hello world',
                ]);
                assert.deepEqual(wrap(`abcd${nbsp}`, { width: 4 }), ['abcd']);
                //  mixed with other spaces and line terminators
                assert.deepEqual(wrap(`abcd${nbsp} ${nbsp}`, { width: 4 }), ['abcd']);
                assert.deepEqual(wrap(`abcd ${nbsp}\r\n`, { width: 4 }), ['abcd']);
                //  kept if they fit
                assert.deepEqual(wrap(`ab ${nbsp}`, { width: 4 }), [`ab ${nbsp}`]);
                assert.deepEqual(wrap(`ab${nbsp}\r\n`, { width: 4 }), [`ab${nbsp}`]);
                //  nothing else in the text: an indent, as with other spaces
                assert.deepEqual(wrap(nbsp.repeat(3), { width: 2 }), [
                    nbsp.repeat(2),
                    nbsp,
                ]);
            });
        });

        it('does not break at a Mongolian vowel separator, which is not a space', () => {
            assert.deepEqual(wrap('ab cd\u180eef', { width: 5 }), ['ab', 'cd\u180eef']);
        });

        it('drops line terminators, breaking there if it must', () => {
            assert.deepEqual(wrap('aaaa\nbbbb', { width: 6 }), ['aaaa', 'bbbb']);
            assert.deepEqual(wrap('abc\r\n', { width: 6 }), ['abc']);
        });

        it('leaves tabs as they were: a tab is part of the word before it', () => {
            assert.deepEqual(wrap('a\tb', { width: 10 }), ['a   b']);
            assert.deepEqual(wrap('aaa\tbbb', { width: 6 }), ['aaa ', 'bbb']);
        });

        it('wraps text with no spaces as before (CJK, full-width, Thai, RTL, emoji, marks)', () => {
            const cases = [
                [
                    '我们的电子公告板系统已经运行了很多年，每天都有新的用户',
                    15,
                    [
                        '我们的电子公告',
                        '板系统已经运行',
                        '了很多年，每天',
                        '都有新的用户',
                    ],
                ],
                [
                    'ＡＢＣＤＥＦＧ！ＨＩＪＫ（ＬＭ）',
                    7,
                    ['ＡＢＣ', 'ＤＥＦ', 'Ｇ！Ｈ', 'ＩＪＫ', '（ＬＭ', '）'],
                ],
                [
                    'เราใช้ระบบกระดานข่าวนี้มาหลายปีแล้ว',
                    10,
                    ['เราใช้ระบบก', 'ระดานข่าวนี้ม', 'าหลายปีแล้ว'],
                ],
                ['שלוםעולם', 3, ['שלו', 'םעו', 'לם']],
                [
                    '👨\u200d👩\u200d👧\u200d👦🐈\u200d⬛🐈\u200d⬛',
                    4,
                    ['👨\u200d👩\u200d👧\u200d👦', '🐈\u200d⬛', '🐈\u200d⬛'],
                ],
                ['Cafe\u0301\u0301xe\u0301', 3, ['Caf', 'e\u0301\u0301xe\u0301']],
            ];
            cases.forEach(([text, width, expected]) => {
                [true, false].forEach(pipeCodeSupport => {
                    assert.deepEqual(wrap(text, { width, pipeCodeSupport }), expected);
                });
            });
        });

        it('keeps every character but the spaces it breaks at, within the width', () => {
            const texts = [
                'the quick brown fox jumps over the lazy dog',
                'ENiGMA BBS は Node.js で書かれた掲示板ソフトです。Telnet と SSH に対応',
                'Great to see everyone here 👋🏽 the whole family 👨\u200d👩\u200d👧\u200d👦 joined in 🎉',
                'Café society, résumé writing and the naïve exécution of a long line',
                'אנחנו משתמשים במערכת הלוח הזאת כבר שנים רבות וכל ערב',
                'نحن نستخدم نظام لوحة الإعلانات هذا منذ سنوات عديدة',
                'เราใช้ระบบกระดานข่าวนี้มาหลายปีแล้ว ทุกคืนเราอ่านข้อความใหม่',
                '우리는 오래된 게시판 시스템을 아직도 사용하고 있습니다',
                '日本語\u3000日本語\u3000日本語\u3000ＡＢＣ\u3000ＤＥＦ',
                '|07The quick |12brown|07 fox   jumps  over',
                'a  b   c    d     e',
            ];
            const isSpace = c => /^[ \u3000]$/.test(c);
            texts.forEach(text => {
                for (let width = 1; width <= 40; ++width) {
                    const lines = wrap(text, { width, pipeCodeSupport: true });
                    const kept = s =>
                        Array.from(s.replace(/\|[0-9]{2}/g, ''))
                            .filter(c => !isSpace(c))
                            .join('');
                    assert.equal(kept(lines.join('')), kept(text), `${width}: ${text}`);
                    lines.forEach((line, i) => {
                        const shown = line.replace(/^(\|[0-9]{2})+/, '');
                        const graphemes = Array.from(
                            new Intl.Segmenter(undefined, {
                                granularity: 'grapheme',
                            }).segment(shown)
                        );
                        //  a single cluster wider than the width has a line of its own
                        if (graphemes.length > 1) {
                            assert.ok(
                                renderStringLength(line) <= width,
                                `${width}: ${line}`
                            );
                        }
                        if (i > 0) {
                            assert.ok(!isSpace(shown.charAt(0)), `${width}: "${line}"`);
                        }
                        if (i < lines.length - 1) {
                            assert.ok(!isSpace(line.slice(-1)), `${width}: "${line}"`);
                        }
                    });
                }
            });
        });
    });

    it("reports each line's length as shown, trailing spaces included", () => {
        const { ansiRenderStringLength } = require('../core/string_util.js');
        ['ab ', 'ab   ', '   ', 'abcd efgh ', 'the quick brown fox ', '日本 語 '].forEach(
            text => {
                [3, 5, 9, 20].forEach(width => {
                    const { wrapped, renderLen } = wordWrapText(text, { width });
                    assert.deepEqual(
                        renderLen,
                        wrapped.map(l => ansiRenderStringLength(l)),
                        `${width}: "${text}"`
                    );
                });
            }
        );
    });
});
