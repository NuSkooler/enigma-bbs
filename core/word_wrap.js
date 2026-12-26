/* jslint node: true */
'use strict';

const { renderStringLength, ansiRenderStringLength } = require('./string_util');
const PipeCodes = require('./pipe_codes.js');

//  deps
const assert = require('assert');
const _ = require('lodash');

exports.wordWrapText = wordWrapText;

//  Where a line may break. Each is kept where it falls within a line and
//  dropped where the line breaks at it. Line terminators among them are
//  never drawn: they are dropped wherever they are. Tabs are handled on
//  their own (see below). The no-break spaces (U+00A0, U+2007, U+202F) are
//  left out on purpose: they are part of the word they hold together. At the
//  end of the text they hold nothing together, and are spaces like the rest.
const SPACE_CHARS = [
    ' ',
    '\f',
    '\n',
    '\r',
    '\v',
    '\u1680',
    '\u2000',
    '\u2001',
    '\u2002',
    '\u2003',
    '\u2004',
    '\u2005',
    '\u2006',
    '\u2008',
    '\u2009',
    '\u200a',
    '\u200b',
    '\u2028',
    '\u2029',
    '\u205f',
    '\u3000',
];

const BREAK_SPACES = SPACE_CHARS.join('');
const ALL_SPACES = `${BREAK_SPACES}\u00a0\u2007\u202f`;

//  A tab, the spaces that end the text, or a run of break spaces. The
//  lookbehind tries each run for the end of the text once, not once per space.
const REGEXP_WORD_WRAP = new RegExp(
    `\t|(?<![${ALL_SPACES}])[${ALL_SPACES}]+$|[${BREAK_SPACES}]+`,
    'g'
);
const REGEXP_LINE_TERM = /[\n\r\u2028\u2029]/g;
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function wordWrapText(text, options) {
    assert(_.isObject(options));
    assert(_.isNumber(options.width));

    options.tabHandling = options.tabHandling || 'expand';
    options.tabWidth = options.tabWidth || 4;
    options.tabChar = options.tabChar || ' ';

    //  options.client: the client the wrapped text is rendered with, so MCI
    //  codes measure as their values
    //  (each distinct MCI code is resolved once for the whole wrap)
    //  options.pipeCodeSupport may also be an opts object for pipe_codes.js,
    //  e.g. { dialect: 'color' }
    const pipeOpts = _.isObject(options.pipeCodeSupport)
        ? options.pipeCodeSupport
        : undefined;
    const measure = options.client
        ? { ...pipeOpts, client: options.client, mciMemo: new Map() }
        : pipeOpts;
    const lenFunc = options.pipeCodeSupport
        ? s => renderStringLength(s, measure)
        : ansiRenderStringLength;

    //  ESC sequences and (with pipeCodeSupport) pipe codes are kept whole when
    //  a word is broken.
    //
    //  Its own ANSI grammar on purpose, not the pipe code tokenizer's: the
    //  shared ANSI regex accepts a digit as the final byte, so ESC[2S would
    //  scan as ESC[2 and the text 'S', and a word could break between them.
    //  Until that regex is fixed, this one keeps such escapes whole.
    //
    //  :TODO: Need to create ansi.getMatchRegex or something - this is used all over
    const REGEXP_CODE = /(\x1b\[[?=;0-9]*[ABCDEFGHJKLMSTfhlmnprsu])/; //  eslint-disable-line no-control-regex

    //  Like word.split(REGEXP_CODE): text at the even indexes, codes at the odd
    //  ones. With pipeCodeSupport the pipe code tokenizer finds the codes, so
    //  "||07" is a literal pipe and "07", not a pipe and a colour.
    function splitCodes(word) {
        if (!options.pipeCodeSupport) {
            return word.split(REGEXP_CODE);
        }
        const parts = [''];
        PipeCodes.walk(word, pipeOpts, (type, start, end) => {
            if (PipeCodes.T.TEXT === type) {
                parts[parts.length - 1] += word.slice(start, end);
            } else {
                parts.push(word.slice(start, end), '');
            }
        });
        return parts;
    }

    //
    //  Breaks a word into pieces of at most |width| columns. A piece ends
    //  between ESC sequences, pipe codes or grapheme clusters, never inside
    //  one: a surrogate pair, a flag, an emoji and its modifiers or a letter
    //  and its combining marks stay together. A single cluster wider than
    //  |width| gets a piece of its own. Line terminators are dropped.
    //
    function splitToWidth(word) {
        //  Most words fit: no need to segment them
        if (lenFunc(word) <= options.width) {
            return [word.replace(REGEXP_LINE_TERM, '')];
        }

        const pieces = [''];
        let pieceLen = 0;

        splitCodes(word).forEach((part, index) => {
            //  split() puts the captured codes at the odd indexes
            const tokens =
                index % 2
                    ? [part]
                    : Array.from(
                          GRAPHEMES.segment(part.replace(REGEXP_LINE_TERM, '')),
                          s => s.segment
                      );

            for (const token of tokens) {
                const tokenLen = lenFunc(token);
                if (pieceLen > 0 && pieceLen + tokenLen > options.width) {
                    pieces.push('');
                    pieceLen = 0;
                }
                pieces[pieces.length - 1] += token;
                pieceLen += tokenLen;
            }
        });

        return pieces;
    }

    let i = 0;
    let lastColorCode = '';
    //  Break spaces since the last word: drawn before the next word if it
    //  fits on the same line, dropped if the line breaks there
    let pending = '';
    let pendingLen = 0;
    const result = { wrapped: [''], renderLen: [0] };

    function expandTab(column) {
        const remainWidth = options.tabWidth - (column % options.tabWidth);
        return new Array(remainWidth).join(options.tabChar);
    }

    //  |word| (and the spaces before it) onto the line, or the next one
    function appendWord(word, wordStart) {
        splitToWidth(word).forEach(w => {
            const renderLen = lenFunc(w);
            const lineLen = result.renderLen[i];

            if (lineLen + pendingLen + renderLen <= options.width) {
                result.wrapped[i] += pending + w;
                result.renderLen[i] = lineLen + pendingLen + renderLen;
            } else if (0 === renderLen && pendingLen > 0) {
                //  Nothing drawn (codes only) after spaces that do not fit:
                //  not a line of its own. The spaces wait for the next word,
                //  which cannot fit after them either, so they are dropped
                //  at the break.
                result.wrapped[i] += w;
                return trackColor(w);
            } else if (lineLen > 0) {
                //  The line breaks here: the spaces before |w| are dropped
                if (0 === i) {
                    result.firstWrapRange = {
                        start: wordStart,
                        end: wordStart + w.length,
                    };
                }

                const prefix =
                    options.pipeCodeSupport && lastColorCode ? lastColorCode : '';
                result.wrapped[++i] = prefix + w;
                result.renderLen[i] = renderLen;
            } else {
                //  Nothing drawn on the line yet: a piece wider than the
                //  width (one wide cluster) still goes on it rather than
                //  leaving it blank, without the spaces before it
                result.wrapped[i] += w;
                result.renderLen[i] = renderLen;
            }

            pending = '';
            pendingLen = 0;
            trackColor(w);
        });
    }

    //  Track last active numeric pipe colour code so continuation lines
    //  inherit the correct colour when pipeCodeSupport is enabled.
    function trackColor(w) {
        if (options.pipeCodeSupport && -1 !== w.indexOf('|')) {
            PipeCodes.walk(w, pipeOpts, (type, start, end) => {
                if (PipeCodes.T.COLOR === type) {
                    lastColorCode = w.slice(start, end);
                }
            });
        }
    }

    //
    //  *   Spaces between words are kept as they are, but where a line
    //      breaks the spaces there are dropped: they neither count against
    //      the width nor end one line or start the next. Spaces at the very
    //      start of the text are an indent, and kept.
    //
    //  *   Tabs are treated as a word (as in Sublime Text 3), so, e.g.
    //      "\t" may resolve to "      " and must fit within the space.
    //
    //  *   If a word is ultimately too long to fit, break it up until it does.
    //
    let wordStart = 0;
    for (const m of text.matchAll(REGEXP_WORD_WRAP)) {
        const word = text.slice(wordStart, m.index);

        if ('\t' === m[0]) {
            let tabWord = word;
            if ('expand' === options.tabHandling) {
                //  Good info here: http://c-for-dummies.com/blog/?p=424
                tabWord +=
                    expandTab(lenFunc(result.wrapped[i]) + pendingLen + lenFunc(word)) +
                    options.tabChar;
            } else {
                tabWord += m[0];
            }
            appendWord(tabWord, wordStart);
        } else {
            const spaces = m[0].replace(REGEXP_LINE_TERM, '');
            if (0 === m.index) {
                appendWord(spaces, 0); //  an indent
            } else {
                if (word.length > 0) {
                    appendWord(word, wordStart);
                }
                pending += spaces;
                pendingLen = lenFunc(pending);
            }
        }

        wordStart = m.index + m[0].length;
    }

    const word = text.slice(wordStart);
    if (word.length > 0) {
        appendWord(word, wordStart);
    } else if (pending && result.renderLen[i] + pendingLen <= options.width) {
        result.wrapped[i] += pending; //  spaces that end the text, if they fit
        result.renderLen[i] += pendingLen;
    }

    return result;
}
