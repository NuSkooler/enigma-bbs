/* jslint node: true */
'use strict';

//  ENiGMA½
const { charDisplayWidth, strDisplayWidth } = require('./display_width.js');
const PipeCodes = require('./pipe_codes.js');

//  deps
const iconv = require('iconv-lite');
const _ = require('lodash');

//
//  Characters that draw nothing yet change how text around them reads:
//  format characters (U+202E RIGHT-TO-LEFT OVERRIDE makes "EVIL<RLO>txt.exe"
//  show as "EVILexe.txt"; zero widths) and the Unicode line and paragraph
//  separators. Text from outside that reaches an operator or an entry drops
//  them, alongside control characters.
//
const INVISIBLE_FORMAT_CHARS = /[\p{Cf}\p{Zl}\p{Zp}]/u;
const INVISIBLE_FORMAT_CHARS_ALL = /[\p{Cf}\p{Zl}\p{Zp}]/gu;

function hasInvisibleFormatChars(s) {
    return INVISIBLE_FORMAT_CHARS.test(String(s));
}

function replaceInvisibleFormatChars(s, replacement = '') {
    return String(s).replace(INVISIBLE_FORMAT_CHARS_ALL, replacement);
}

exports.stylizeString = stylizeString;
exports.hasInvisibleFormatChars = hasInvisibleFormatChars;
exports.replaceInvisibleFormatChars = replaceInvisibleFormatChars;
exports.stylizePlainText = stylizePlainText;
exports.stylizePlainTextPieces = stylizePlainTextPieces;
exports.pad = pad;
exports.insert = insert;
exports.replaceAt = replaceAt;
exports.isPrintable = isPrintable;
exports.containsNonLatinCodepoints = containsNonLatinCodepoints;
exports.stripAllLineFeeds = stripAllLineFeeds;
exports.debugEscapedString = debugEscapedString;
exports.stringFromNullTermBuffer = stringFromNullTermBuffer;
exports.stringToNullTermBuffer = stringToNullTermBuffer;
exports.getUtf8Profile = getUtf8Profile;
exports.decodeUtf8WithFallback = decodeUtf8WithFallback;
exports.getCodePageHighHalf = getCodePageHighHalf;
exports.charDisplayWidth = charDisplayWidth;
exports.strDisplayWidth = strDisplayWidth;
exports.renderSubstr = renderSubstr;
exports.renderFirstChar = renderFirstChar;
exports.renderTruncate = renderTruncate;
exports.renderStringLength = renderStringLength;
exports.ansiRenderStringLength = ansiRenderStringLength;
exports.renderSplitPos = renderSplitPos;
exports.formatByteSizeAbbr = formatByteSizeAbbr;
exports.formatByteSize = formatByteSize;
exports.formatCountAbbr = formatCountAbbr;
exports.formatCount = formatCount;
exports.stripAnsiControlCodes = stripAnsiControlCodes;
exports.stripAllControlCodes = stripAllControlCodes;
exports.stripTerminalControls = stripTerminalControls;
exports.stripRowControls = stripRowControls;
exports.stripRowFields = stripRowFields;
exports.stripWrapControls = stripWrapControls;
exports.clampCursorForward = clampCursorForward;
exports.renderCut = renderCut;
exports.stripEditControls = stripEditControls;
exports.isAnsi = isAnsi;
exports.isAnsiLine = isAnsiLine;
exports.isFormattedLine = isFormattedLine;
exports.formattedLineKind = formattedLineKind;
exports.renderCrop = renderCrop;
exports.splitTextAtTerms = splitTextAtTerms;
exports.wildcardMatch = wildcardMatch;
exports.extractUrls = extractUrls;

//  :TODO: create Unicode version of this
const VOWELS = ['a', 'e', 'i', 'o', 'u', 'A', 'E', 'I', 'O', 'U'];

const SIMPLE_ELITE_MAP = {
    a: '4',
    e: '3',
    i: '1',
    o: '0',
    s: '5',
    t: '7',
};

//
//  |s| in a text style (upper, lower, title, l33t, ...). Only the text is
//  styled: pipe codes and ANSI escapes are left as they are, so 'upper' no
//  longer turns an SGR's 'm' into 'M', nor 'lower' |UN into |un.
//
function stylizeString(s, style) {
    if (!s) {
        return '';
    }
    if (!style || 'normal' === style || 'N' === style) {
        return s;
    }
    if (-1 === s.indexOf('|') && -1 === s.indexOf('\x1b')) {
        return styleText(s, style); //  no codes: the common case
    }
    return stylizeCodedString(s, style);
}

//
//  stylizeString() for text that holds no codes, such as text already
//  rendered and stripped: a '|' or ESC in it is a character like any other.
//
function stylizePlainText(s, style) {
    return s ? styleText(s, style) : '';
}

//
//  stylizePlainText(), one piece per UTF-16 unit of |s|: pieces[i] is what
//  s[i] becomes, so a caller that keeps something per character (a colour)
//  can carry it over when a style changes the text's length. 'upper' turns
//  'ß' into 'SS', 'lower' turns 'İ' into two units, 'small i' turns 'ﬁ'
//  into 'Fi'. A surrogate pair is styled as one character: its piece is on its
//  first unit and the second unit's piece is ''.
//
//  pieces.join('') is stylizePlainText(s, style) for every style but
//  'mixed', which is random each call; its pieces still line up with |s|.
//  'title' and 'first lower' work on the words of the whole string, as
//  stylizePlainText() does, so a word split across colour changes
//  ('|11s|03mash') is still one word.
//
function stylizePlainTextPieces(s, style) {
    if (!s) {
        return [];
    }

    const toUpper = t => t.toUpperCase();
    const toLower = t => t.toLowerCase();

    switch (style) {
        case 'upper':
        case 'U':
            return caseMappedPieces(s, toUpper);

        case 'lower':
        case 'l':
            return caseMappedPieces(s, toLower);

        case 'title':
        case 'T':
            return wordPieces(s, toUpper, toLower);

        case 'first lower':
        case 'f':
            return wordPieces(s, toLower, toUpper);

        //  styleText() goes one UTF-16 unit at a time for these: so do they
        case 'small vowels':
        case 'v':
            return s
                .split('')
                .map(c => (-1 !== VOWELS.indexOf(c) ? c.toLowerCase() : c.toUpperCase()));

        case 'big vowels':
        case 'V':
            return s
                .split('')
                .map(c => (-1 !== VOWELS.indexOf(c) ? c.toUpperCase() : c.toLowerCase()));

        case 'small i':
        case 'i':
            return caseMappedPieces(s, t => t.toUpperCase().replace(/I/g, 'i'));

        case 'mixed':
        case 'M':
            return s
                .split('')
                .map(c => (Math.random() < 0.5 ? c.toUpperCase() : c.toLowerCase()));

        case 'l33t':
        case '3':
            return s.split('').map(c => SIMPLE_ELITE_MAP[c.toLowerCase()] || c);
    }

    return s.split(''); //  normal, or a style styleText() does not know
}

//
//  |map| (a case mapping) applied to |s|, one piece per UTF-16 unit as for
//  stylizePlainTextPieces(). Each character is mapped on its own, which
//  gives every piece its length; the text then comes from mapping the whole
//  string, cut to those lengths, so that a mapping that depends on context
//  (lowercase final sigma, 'ΟΔΟΣ' to 'οδος') still comes out as it does for
//  the whole string.
//
function caseMappedPieces(s, map) {
    const pieces = new Array(s.length).fill('');
    let total = 0;
    for (let i = 0; i < s.length;) {
        const ch = String.fromCodePoint(s.codePointAt(i));
        pieces[i] = map(ch);
        total += pieces[i].length;
        i += ch.length;
    }

    const whole = map(s);
    if (whole.length === total) {
        let at = 0;
        for (let i = 0; i < pieces.length; ++i) {
            const len = pieces[i].length;
            pieces[i] = whole.slice(at, at + len);
            at += len;
        }
    }
    return pieces;
}

//  'title' / 'first lower' pieces: as styleText(), each /\w\S*/ word over
//  the whole string has its first character mapped with |first| and the
//  rest with |rest|; anything between words is left alone
function wordPieces(s, first, rest) {
    const pieces = s.split('');
    const re = /\w\S*/g;
    let m;
    while (null !== (m = re.exec(s))) {
        //  \w is ASCII, so the first character is one unit
        pieces[m.index] = first(m[0].charAt(0));
        caseMappedPieces(m[0].slice(1), rest).forEach((p, i) => {
            pieces[m.index + 1 + i] = p;
        });
    }
    return pieces;
}

//  Apart from stylizeString() so that its common case allocates no closure
function stylizeCodedString(s, style) {
    return PipeCodes.mapText(s, t => styleText(t, style));
}

function styleText(s, style) {
    var len = s.length;
    var c;
    var i;

    switch (style) {
        //  None/normal
        case 'normal':
        case 'N':
            return s;

        //  UPPERCASE
        case 'upper':
        case 'U':
            return s.toUpperCase();

        //  lowercase
        case 'lower':
        case 'l':
            return s.toLowerCase();

        //  Title Case
        case 'title':
        case 'T':
            return s.replace(/\w\S*/g, function onProperCaseChar(t) {
                return t.charAt(0).toUpperCase() + t.substr(1).toLowerCase();
            });

        //  fIRST lOWER
        case 'first lower':
        case 'f':
            return s.replace(/\w\S*/g, function onFirstLowerChar(t) {
                return t.charAt(0).toLowerCase() + t.substr(1).toUpperCase();
            });

        //  SMaLL VoWeLS
        case 'small vowels':
        case 'v': {
            const parts = new Array(len);
            for (i = 0; i < len; ++i) {
                c = s[i];
                parts[i] = -1 !== VOWELS.indexOf(c) ? c.toLowerCase() : c.toUpperCase();
            }
            return parts.join('');
        }

        //  bIg vOwELS
        case 'big vowels':
        case 'V': {
            const parts = new Array(len);
            for (i = 0; i < len; ++i) {
                c = s[i];
                parts[i] = -1 !== VOWELS.indexOf(c) ? c.toUpperCase() : c.toLowerCase();
            }
            return parts.join('');
        }

        //  Small i's: DEMENTiA
        case 'small i':
        case 'i':
            return s.toUpperCase().replace(/I/g, 'i');

        //  mIxeD CaSE (random upper/lower)
        case 'mixed':
        case 'M': {
            const parts = new Array(len);
            for (i = 0; i < len; i++) {
                parts[i] = Math.random() < 0.5 ? s[i].toUpperCase() : s[i].toLowerCase();
            }
            return parts.join('');
        }

        //  l337 5p34k
        case 'l33t':
        case '3': {
            const parts = new Array(len);
            for (i = 0; i < len; ++i) {
                c = SIMPLE_ELITE_MAP[s[i].toLowerCase()];
                parts[i] = c || s[i];
            }
            return parts.join('');
        }
    }

    return s;
}

//
//  useRenderLen: true (the default) measures |s| as pipeToAnsi() draws it;
//  false uses s.length; a number is a width the caller has already measured;
//  an object is renderStringLength() opts, e.g. { dialect: 'ansi' } for text
//  that has already been rendered.
//
function pad(s, len, padChar, justify, stringSGR, padSGR, useRenderLen = true) {
    len = len || 0;
    padChar = padChar || ' ';
    justify = justify || 'left';
    stringSGR = stringSGR || '';
    padSGR = padSGR || '';

    let renderLen;
    if ('number' === typeof useRenderLen) {
        renderLen = useRenderLen;
    } else if (_.isObject(useRenderLen)) {
        renderLen = renderStringLength(s, useRenderLen);
    } else {
        renderLen = useRenderLen ? renderStringLength(s) : s.length;
    }
    const padLen = len > renderLen ? len - renderLen : 0;

    switch (justify) {
        case 'L':
        case 'left':
            s = `${stringSGR}${s}${padSGR}${padChar.repeat(padLen)}`;
            break;

        case 'C':
        case 'center':
        case 'both':
            {
                const right = Math.ceil(padLen / 2);
                const left = padLen - right;
                s = `${padSGR}${padChar.repeat(
                    left
                )}${stringSGR}${s}${padSGR}${padChar.repeat(right)}`;
            }
            break;

        case 'R':
        case 'right':
            s = `${padSGR}${padChar.repeat(padLen)}${stringSGR}${s}`;
            break;

        default:
            break;
    }

    return stringSGR + s;
}

function insert(s, index, substr) {
    return `${s.slice(0, index)}${substr}${s.slice(index)}`;
}

function replaceAt(s, n, t) {
    return s.substring(0, n) + t + s.substring(n + 1);
}

const RE_NON_PRINTABLE =
    /[\0-\x1F\x7F-\x9F\xAD\u0378\u0379\u037F-\u0383\u038B\u038D\u03A2\u0528-\u0530\u0557\u0558\u0560\u0588\u058B-\u058E\u0590\u05C8-\u05CF\u05EB-\u05EF\u05F5-\u0605\u061C\u061D\u06DD\u070E\u070F\u074B\u074C\u07B2-\u07BF\u07FB-\u07FF\u082E\u082F\u083F\u085C\u085D\u085F-\u089F\u08A1\u08AD-\u08E3\u08FF\u0978\u0980\u0984\u098D\u098E\u0991\u0992\u09A9\u09B1\u09B3-\u09B5\u09BA\u09BB\u09C5\u09C6\u09C9\u09CA\u09CF-\u09D6\u09D8-\u09DB\u09DE\u09E4\u09E5\u09FC-\u0A00\u0A04\u0A0B-\u0A0E\u0A11\u0A12\u0A29\u0A31\u0A34\u0A37\u0A3A\u0A3B\u0A3D\u0A43-\u0A46\u0A49\u0A4A\u0A4E-\u0A50\u0A52-\u0A58\u0A5D\u0A5F-\u0A65\u0A76-\u0A80\u0A84\u0A8E\u0A92\u0AA9\u0AB1\u0AB4\u0ABA\u0ABB\u0AC6\u0ACA\u0ACE\u0ACF\u0AD1-\u0ADF\u0AE4\u0AE5\u0AF2-\u0B00\u0B04\u0B0D\u0B0E\u0B11\u0B12\u0B29\u0B31\u0B34\u0B3A\u0B3B\u0B45\u0B46\u0B49\u0B4A\u0B4E-\u0B55\u0B58-\u0B5B\u0B5E\u0B64\u0B65\u0B78-\u0B81\u0B84\u0B8B-\u0B8D\u0B91\u0B96-\u0B98\u0B9B\u0B9D\u0BA0-\u0BA2\u0BA5-\u0BA7\u0BAB-\u0BAD\u0BBA-\u0BBD\u0BC3-\u0BC5\u0BC9\u0BCE\u0BCF\u0BD1-\u0BD6\u0BD8-\u0BE5\u0BFB-\u0C00\u0C04\u0C0D\u0C11\u0C29\u0C34\u0C3A-\u0C3C\u0C45\u0C49\u0C4E-\u0C54\u0C57\u0C5A-\u0C5F\u0C64\u0C65\u0C70-\u0C77\u0C80\u0C81\u0C84\u0C8D\u0C91\u0CA9\u0CB4\u0CBA\u0CBB\u0CC5\u0CC9\u0CCE-\u0CD4\u0CD7-\u0CDD\u0CDF\u0CE4\u0CE5\u0CF0\u0CF3-\u0D01\u0D04\u0D0D\u0D11\u0D3B\u0D3C\u0D45\u0D49\u0D4F-\u0D56\u0D58-\u0D5F\u0D64\u0D65\u0D76-\u0D78\u0D80\u0D81\u0D84\u0D97-\u0D99\u0DB2\u0DBC\u0DBE\u0DBF\u0DC7-\u0DC9\u0DCB-\u0DCE\u0DD5\u0DD7\u0DE0-\u0DF1\u0DF5-\u0E00\u0E3B-\u0E3E\u0E5C-\u0E80\u0E83\u0E85\u0E86\u0E89\u0E8B\u0E8C\u0E8E-\u0E93\u0E98\u0EA0\u0EA4\u0EA6\u0EA8\u0EA9\u0EAC\u0EBA\u0EBE\u0EBF\u0EC5\u0EC7\u0ECE\u0ECF\u0EDA\u0EDB\u0EE0-\u0EFF\u0F48\u0F6D-\u0F70\u0F98\u0FBD\u0FCD\u0FDB-\u0FFF\u10C6\u10C8-\u10CC\u10CE\u10CF\u1249\u124E\u124F\u1257\u1259\u125E\u125F\u1289\u128E\u128F\u12B1\u12B6\u12B7\u12BF\u12C1\u12C6\u12C7\u12D7\u1311\u1316\u1317\u135B\u135C\u137D-\u137F\u139A-\u139F\u13F5-\u13FF\u169D-\u169F\u16F1-\u16FF\u170D\u1715-\u171F\u1737-\u173F\u1754-\u175F\u176D\u1771\u1774-\u177F\u17DE\u17DF\u17EA-\u17EF\u17FA-\u17FF\u180F\u181A-\u181F\u1878-\u187F\u18AB-\u18AF\u18F6-\u18FF\u191D-\u191F\u192C-\u192F\u193C-\u193F\u1941-\u1943\u196E\u196F\u1975-\u197F\u19AC-\u19AF\u19CA-\u19CF\u19DB-\u19DD\u1A1C\u1A1D\u1A5F\u1A7D\u1A7E\u1A8A-\u1A8F\u1A9A-\u1A9F\u1AAE-\u1AFF\u1B4C-\u1B4F\u1B7D-\u1B7F\u1BF4-\u1BFB\u1C38-\u1C3A\u1C4A-\u1C4C\u1C80-\u1CBF\u1CC8-\u1CCF\u1CF7-\u1CFF\u1DE7-\u1DFB\u1F16\u1F17\u1F1E\u1F1F\u1F46\u1F47\u1F4E\u1F4F\u1F58\u1F5A\u1F5C\u1F5E\u1F7E\u1F7F\u1FB5\u1FC5\u1FD4\u1FD5\u1FDC\u1FF0\u1FF1\u1FF5\u1FFF\u200B-\u200F\u202A-\u202E\u2060-\u206F\u2072\u2073\u208F\u209D-\u209F\u20BB-\u20CF\u20F1-\u20FF\u218A-\u218F\u23F4-\u23FF\u2427-\u243F\u244B-\u245F\u2700\u2B4D-\u2B4F\u2B5A-\u2BFF\u2C2F\u2C5F\u2CF4-\u2CF8\u2D26\u2D28-\u2D2C\u2D2E\u2D2F\u2D68-\u2D6E\u2D71-\u2D7E\u2D97-\u2D9F\u2DA7\u2DAF\u2DB7\u2DBF\u2DC7\u2DCF\u2DD7\u2DDF\u2E3C-\u2E7F\u2E9A\u2EF4-\u2EFF\u2FD6-\u2FEF\u2FFC-\u2FFF\u3040\u3097\u3098\u3100-\u3104\u312E-\u3130\u318F\u31BB-\u31BF\u31E4-\u31EF\u321F\u32FF\u4DB6-\u4DBF\u9FCD-\u9FFF\uA48D-\uA48F\uA4C7-\uA4CF\uA62C-\uA63F\uA698-\uA69E\uA6F8-\uA6FF\uA78F\uA794-\uA79F\uA7AB-\uA7F7\uA82C-\uA82F\uA83A-\uA83F\uA878-\uA87F\uA8C5-\uA8CD\uA8DA-\uA8DF\uA8FC-\uA8FF\uA954-\uA95E\uA97D-\uA97F\uA9CE\uA9DA-\uA9DD\uA9E0-\uA9FF\uAA37-\uAA3F\uAA4E\uAA4F\uAA5A\uAA5B\uAA7C-\uAA7F\uAAC3-\uAADA\uAAF7-\uAB00\uAB07\uAB08\uAB0F\uAB10\uAB17-\uAB1F\uAB27\uAB2F-\uABBF\uABEE\uABEF\uABFA-\uABFF\uD7A4-\uD7AF\uD7C7-\uD7CA\uD7FC-\uF8FF\uFA6E\uFA6F\uFADA-\uFAFF\uFB07-\uFB12\uFB18-\uFB1C\uFB37\uFB3D\uFB3F\uFB42\uFB45\uFBC2-\uFBD2\uFD40-\uFD4F\uFD90\uFD91\uFDC8-\uFDEF\uFDFE\uFDFF\uFE1A-\uFE1F\uFE27-\uFE2F\uFE53\uFE67\uFE6C-\uFE6F\uFE75\uFEFD-\uFF00\uFFBF-\uFFC1\uFFC8\uFFC9\uFFD0\uFFD1\uFFD8\uFFD9\uFFDD-\uFFDF\uFFE7\uFFEF-\uFFFB\uFFFE\uFFFF]/; //  eslint-disable-line no-control-regex, no-misleading-character-class

function isPrintable(s) {
    //
    //  See the following:
    //      https://mathiasbynens.be/notes/javascript-unicode
    //      http://stackoverflow.com/questions/11598786/how-to-replace-non-printable-unicode-characters-javascript
    //      http://stackoverflow.com/questions/12052825/regular-expression-for-all-printable-characters-in-javascript
    //
    //  :TODO: Probably need somthing better here.
    return !RE_NON_PRINTABLE.test(s);
}

const NonLatinCodePointsRegExp = /[^\u0000-\u00ff]/; //  eslint-disable-line no-control-regex

function containsNonLatinCodepoints(s) {
    if (!s.length) {
        return false;
    }

    if (s.charCodeAt(0) > 255) {
        return true;
    }

    return NonLatinCodePointsRegExp.test(s);
}

function stripAllLineFeeds(s) {
    return s.replace(/\r?\n|[\r\u2028\u2029]/g, '');
}

function debugEscapedString(s) {
    return JSON.stringify(s).slice(1, -1);
}

function stringFromNullTermBuffer(buf, encoding) {
    let nullPos = buf.indexOf(0x00);
    if (-1 === nullPos) {
        nullPos = buf.length;
    }

    return iconv.decode(buf.slice(0, nullPos), encoding || 'utf-8');
}

//
//  Length of the UTF-8 sequence that starts at |buf[i]|: 1 for a byte below
//  0x80, 2 to 4 for a well-formed multi-byte sequence (RFC 3629: no overlong
//  forms, no surrogates, nothing past U+10FFFF), or 0 when the byte does not
//  start one.
//
function utf8SequenceLength(buf, i) {
    const lead = buf[i];
    if (lead < 0x80) {
        return 1;
    }

    let trailing;
    let codePoint;
    let lowest;
    if (lead >= 0xc2 && lead <= 0xdf) {
        trailing = 1;
        codePoint = lead & 0x1f;
        lowest = 0x80;
    } else if (lead >= 0xe0 && lead <= 0xef) {
        trailing = 2;
        codePoint = lead & 0x0f;
        lowest = 0x800;
    } else if (lead >= 0xf0 && lead <= 0xf4) {
        trailing = 3;
        codePoint = lead & 0x07;
        lowest = 0x10000;
    } else {
        return 0;
    }

    for (let n = 1; n <= trailing; ++n) {
        const next = buf[i + n];
        if (undefined === next || 0x80 !== (next & 0xc0)) {
            return 0;
        }
        codePoint = (codePoint << 6) | (next & 0x3f);
    }

    if (
        codePoint < lowest ||
        codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
        return 0;
    }

    return trailing + 1;
}

//
//  How |buf| reads as UTF-8:
//
//  * highBytes  - bytes 0x80 and up
//  * sequences  - well-formed multi-byte sequences
//  * illFormed  - high bytes that are part of no well-formed sequence
//
//  A buffer with high bytes and no ill-formed ones is valid UTF-8. Text in a
//  legacy code page is rarely that, but it often holds a few pairs that happen
//  to be well-formed (CP437 "─┐" is C4 BF), so only the whole buffer says much.
//
//  |onSequence|, when given, is called as (codePoint, start, length) for each
//  well-formed multi-byte sequence, so a caller can look at what it decodes to.
//
function getUtf8Profile(buf, onSequence) {
    const profile = { highBytes: 0, sequences: 0, illFormed: 0 };
    for (let i = 0; i < buf.length;) {
        if (buf[i] < 0x80) {
            i += 1;
            continue;
        }

        const len = utf8SequenceLength(buf, i);
        if (len > 1) {
            profile.highBytes += len;
            profile.sequences += 1;
            if (onSequence) {
                onSequence(buf.toString('utf8', i, i + len).codePointAt(0), i, len);
            }
            i += len;
        } else {
            profile.highBytes += 1;
            profile.illFormed += 1;
            i += 1;
        }
    }
    return profile;
}

//
//  What bytes 0x80-0xFF of the single-byte |encoding| decode to: an array of
//  128 characters, the first for 0x80.
//
const highHalfCache = new Map();

function getCodePageHighHalf(encoding) {
    let chars = highHalfCache.get(encoding);
    if (!chars) {
        const bytes = Buffer.alloc(0x80);
        for (let b = 0; b < 0x80; ++b) {
            bytes[b] = 0x80 + b;
        }
        chars = Array.from(iconv.decode(bytes, encoding));
        highHalfCache.set(encoding, chars);
    }
    return chars;
}

//
//  Decode |buf| as UTF-8, except that a byte which is part of no well-formed
//  sequence is decoded on its own as |fallbackEncoding| rather than becoming
//  U+FFFD. For text that is UTF-8 but for a few stray bytes: a sequence cut in
//  two by a line wrap, or a line pasted in from a legacy code page.
//
//  |fallbackEncoding| must be a single-byte one (a code page).
//
function decodeUtf8WithFallback(buf, fallbackEncoding) {
    const fallback = getCodePageHighHalf(fallbackEncoding);
    let decoded = '';
    let runStart = 0; //  start of the current well-formed run
    for (let i = 0; i < buf.length;) {
        const len = utf8SequenceLength(buf, i);
        if (0 === len) {
            //  only a high byte starts no sequence
            decoded += buf.toString('utf8', runStart, i);
            decoded += fallback[buf[i] - 0x80];
            i += 1;
            runStart = i;
        } else {
            i += len;
        }
    }
    return decoded + buf.toString('utf8', runStart);
}

function stringToNullTermBuffer(s, options = { encoding: 'utf8', maxBufLen: -1 }) {
    let buf = iconv.encode(`${s}\0`, options.encoding).slice(0, options.maxBufLen);
    buf[buf.length - 1] = '\0'; //  make abs sure we null term even if truncated
    return buf;
}

const ANSI_ONLY = { dialect: 'ansi' };

//
//  Similar to substr() but works with ANSI/Pipe code strings: |start| and
//  |length| are display cells, codes before the window are kept so the colour
//  in effect carries into it. See PipeCodes.substr(). opts: { dialect, client }
//  as for renderStringLength().
//
function renderSubstr(str, start, length, opts) {
    //  shortcut for empty strings
    if (0 === str.length) {
        return str;
    }

    return PipeCodes.substr(str, start, length || undefined, opts);
}

//
//  The first character of |s| as it is drawn, with any codes in front of it:
//  a fill or progress bar character. A wide character is kept, where a cut
//  to one column would leave nothing.
//
function renderFirstChar(s) {
    const one = renderSubstr(s, 0, 1);
    return !s || renderStringLength(one) > 0 ? one : renderSubstr(s, 0, 2);
}

const DefaultTruncateLen = 30;
const DefaultTruncateOmission = '...';

function renderTruncate(str, options) {
    if ('string' !== typeof str) {
        return ''; //  as before: a number or other non-string truncates to ''
    }
    //  shortcut for empty strings
    if (0 === str.length) {
        return str;
    }

    options = options || {};
    options.length = options.length || DefaultTruncateLen;
    options.omission = _.isString(options.omission)
        ? options.omission
        : DefaultTruncateOmission;

    return PipeCodes.truncate(str, options);
}

//
//  Method to return the "rendered" length (display columns) of a string
//  carrying Pipe and ANSI codes, measured the way pipeToAnsi() draws it:
//  "||" is one column, an MCI or |C[FBUD]## code that will not resolve shows
//  literally and counts as such, and ANSI ESC[<N>C moves forward <N>.
//
//  opts (optional): { dialect, client } -- pass the client the text will be
//  rendered with so MCI codes measure as their values. dialect 'ansi' is
//  ansiRenderStringLength(). See pipe_codes.js.
//
function renderStringLength(s, opts) {
    if ('string' !== typeof s) {
        //  as before: no length (a number, null) measures 0
        return s && s.length > 0 ? PipeCodes.width(String(s), opts) : 0;
    }
    return PipeCodes.width(s, opts);
}

//  Like renderStringLength() but ANSI only (no pipe codes accounted for)
function ansiRenderStringLength(s) {
    return PipeCodes.width(s, ANSI_ONLY);
}

//
//  Returns the string index at which |width| display columns have been consumed,
//  skipping ANSI escape sequences and (when pipeCodeSupport is true) pipe
//  codes transparently. pipeCodeSupport may also be an opts object for
//  renderStringLength(), e.g. { dialect: 'color' } for editor text.
//
//  Wide characters (display width 2) that would straddle the boundary snap the
//  split point to just before that character — a wide char is never split.
//
//  This is the counterpart to renderStringLength and replaces the private
//  _splitPos in line_buffer.js.
//
function renderSplitPos(str, width, pipeCodeSupport = true) {
    const opts = _.isObject(pipeCodeSupport)
        ? pipeCodeSupport
        : pipeCodeSupport
          ? undefined
          : ANSI_ONLY;
    return PipeCodes.splitPos(str, width, opts);
}

const BYTE_SIZE_ABBRS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB']; //  :)

function formatByteSizeAbbr(byteSize) {
    if (0 === byteSize) {
        return BYTE_SIZE_ABBRS[0]; //  B
    }

    return BYTE_SIZE_ABBRS[Math.floor(Math.log(byteSize) / Math.log(1024))];
}

function formatByteSize(byteSize, withAbbr = false, decimals = 2) {
    const i = 0 === byteSize ? byteSize : Math.floor(Math.log(byteSize) / Math.log(1024));
    let result = parseFloat((byteSize / Math.pow(1024, i)).toFixed(decimals)).toString();
    if (withAbbr) {
        result += ` ${BYTE_SIZE_ABBRS[i]}`;
    }
    return result;
}

const COUNT_ABBRS = ['', 'K', 'M', 'B', 'T', 'P', 'E', 'Z', 'Y'];

function formatCountAbbr(count) {
    if (count < 1000) {
        return '';
    }

    return COUNT_ABBRS[Math.floor(Math.log(count) / Math.log(1000))];
}

function formatCount(count, withAbbr = false, decimals = 2) {
    const i = 0 === count ? count : Math.floor(Math.log(count) / Math.log(1000));
    let result = parseFloat((count / Math.pow(1000, i)).toFixed(decimals));
    if (withAbbr) {
        result += `${COUNT_ABBRS[i]}`;
    }
    return result;
}

//  :TODO: See notes in word_wrap.js about need to consolidate the various ANSI related RegExp's
//
//  A whole CSI sequence (ECMA-48): parameter bytes 0x30-0x3F (digits, ';',
//  ':', and the private markers '<' '=' '>' '?'), intermediate bytes
//  0x20-0x2F, and any final byte 0x40-0x7E. Group 1 is the parameters, group
//  2 the final byte.
//
const REGEXP_ANSI_CONTROL_CODES = /\x1b\[([\x30-\x3f]*)[\x20-\x2f]*([\x40-\x7e])/g; //  eslint-disable-line no-control-regex
const REGEXP_PLAIN_PARAMS = /^[0-9;]*$/;
const ANSI_OPCODES_ALLOWED_CLEAN = [
    //'A', 'B', //  up, down
    //'C', 'D', //  right, left
    'm', //  color
];

function stripAnsiControlCodes(input, options) {
    let m;
    let pos;
    const parts = [];

    options = options || {};

    REGEXP_ANSI_CONTROL_CODES.lastIndex = 0; //  we recycle the regex; reset

    //
    //  Loop through |input| adding only allowed ESC
    //  sequences and literals to |parts|
    //
    do {
        pos = REGEXP_ANSI_CONTROL_CODES.lastIndex;
        m = REGEXP_ANSI_CONTROL_CODES.exec(input);

        if (m) {
            if (m.index > pos) {
                parts.push(input.slice(pos, m.index));
            }

            if (options.all) {
                continue;
            }

            //  only a plain one: digits and ';', no private marker and no
            //  intermediate (ESC[>4;2m and ESC[1 m are not colour)
            if (
                ANSI_OPCODES_ALLOWED_CLEAN.indexOf(m[2]) > -1 &&
                REGEXP_PLAIN_PARAMS.test(m[1]) &&
                m[0].length === m[1].length + 3
            ) {
                parts.push(m[0]);
            }
        }
    } while (0 !== REGEXP_ANSI_CONTROL_CODES.lastIndex);

    //  remainder
    if (pos < input.length) {
        parts.push(input.slice(pos));
    }

    return parts.join('');
}

//
//  Renegade/ENiGMA pipe & MCI codes, e.g. "|07" or "|UN", as message bodies
//  read them: the grammar controlCodesToAnsi() renders with (core/fse.js), so
//  the cleaned text matches what the user saw. Codes it consumes go; what it
//  shows literally stays -- an unknown |XY, and "||" (the body grammar has no
//  pipe escape, so both pipes show). Only pipe codes: the PCBoard/WWIV/CNET
//  families are left alone here.
//
const EXPORT_PIPE_STRIP = { dialect: 'body', legacy: false };

//  Stripping is iterated to a fixed point; this only bounds pathological input.
const MAX_CONTROL_CODE_STRIP_PASSES = 8;

//
//  Strip every control-code family we understand from |input|, returning text
//  safe to hand to a consumer that cannot render any of them -- NNTP, Gopher,
//  e-mail, ActivityPub, a JSON API.
//
//  options:
//    ansi           (default true)  strip ANSI escape sequences
//    pipe           (default true)  strip Renegade/ENiGMA pipe & MCI codes
//                                   (|07, known |UN; |CF05 -> spaces)
//    allowAnsiClean (default false) keep ANSI_OPCODES_ALLOWED_CLEAN sequences.
//                                   Terminal-side only; no external consumer
//                                   wants colour escapes left behind.
//
//  A single pass in either order is not enough, because each family can hide
//  the other: "\x1b[1|07m" splits an SGR with a pipe code, so stripping ANSI
//  first matches nothing and leaves a live ESC once the pipe code goes;
//  "|0\x1b[0m7" splits a pipe code with an SGR, which fails the other way
//  round. Removing one family repairs the other, so iterate until stable --
//  in practice two or three passes. Pipe codes go first in each pass: '|' is
//  a CSI final byte (any of 0x40-0x7E is), so stripping ANSI first would take
//  "\x1b[1|" for a whole sequence and leave "07m" behind as text.
//
function stripAllControlCodes(input, options) {
    if (!input) {
        return '';
    }

    options = options || {};

    const wantAnsi = false !== options.ansi;
    const wantPipe = false !== options.pipe;
    const allowAnsiClean = true === options.allowAnsiClean;

    let result = input;

    for (let pass = 0; pass < MAX_CONTROL_CODE_STRIP_PASSES; ++pass) {
        const previous = result;

        if (wantPipe) {
            result = PipeCodes.strip(result, EXPORT_PIPE_STRIP);
        }

        if (wantAnsi) {
            result = stripAnsiControlCodes(result, { all: !allowAnsiClean });
        }

        if (result === previous) {
            break;
        }
    }

    //
    //  Belt and braces: an unterminated sequence ("\x1b[1;32" at the end of a
    //  truncated body) matches no rule above and would otherwise ship a live
    //  ESC -- which is exactly the failure this helper exists to prevent, and
    //  which HTML-encodes to a visible "&#27;" rather than to nothing. Drop any
    //  ESC still standing. Only the ESC byte itself goes, so at worst a lone
    //  CP437 0x1B glyph is lost from text that is being flattened anyway.
    //
    if (wantAnsi && !allowAnsiClean) {
        result = result.replace(/\x1b/g, ''); //  eslint-disable-line no-control-regex
    }

    return result;
}

//
//  stripTerminalControls(): text that did not come from this board (message
//  bodies, file descriptions) on its way to a terminal. Removes everything
//  that would move the cursor, change the screen or make the terminal answer,
//  and keeps what is text: printable characters, the CP437 glyph positions
//  below 0x20 (and 0x7F) that art draws with, TAB/CR/LF, and allow-listed SGR
//  colour sequences.
//
//  options:
//    mode          'sgr' (default): drawn row by row as it is.
//                  'canvas': input to ansiPrep(). Also keeps the cursor
//                  sequences ANSIEscapeParser replays onto its canvas (so
//                  they never reach the terminal), and stops at SUB, where
//                  the parser stops.
//    singleLine    (false) CR and LF are removed, a TAB becomes a space;
//                  of an unterminated OSC, DCS, SOS, PM or APC only the
//                  introducer is removed (the text after it stays).
//    hyperlinks    (false) keep an OSC 8 hyperlink in the form
//                  ansi.osc8Hyperlink() writes, when its scheme is http(s)
//                  and the link shows where it goes: its text is the
//                  address, or the start of it (a view cut it to width)
//                  through at least the '/' after the host. That is the
//                  board's own link (a download link); one that shows
//                  anything else is not kept, its text stays.
//    maxCufSpaces  (80) sgr mode: cursor forward (ESC [ n C) becomes n
//                  spaces, at most this many (a terminal stops the cursor
//                  at its right margin). In all, cursor forward adds at
//                  most 2000 + 2 * input length spaces per call; after
//                  that each one is a single space.
//    cursorForward ('spaces') sgr mode, 'move': cursor forward stays a
//                  move, ESC [ n C with n as many as the spaces it would
//                  have become (same cap, same budget), so the cursor skips
//                  over what is on screen. For a single-row view, which
//                  also keeps each move inside its width (see
//                  clampCursorForward()).
//    fontSelect    keep SyncTERM font selection (ESC [ n ; n SP D). Default:
//                  on in canvas mode, off in sgr mode.
//    pablodraw24bit (false) sgr mode: keep PabloDraw's 24-bit colour,
//                  ESC [ 0|1 ; r ; g ; b t. Only for a terminal that draws
//                  it (client.terminalSupports('pablodraw_24bit')): to
//                  others it is a window operation.
//
//  One forward pass, linear in the input. Nothing of a removed sequence is
//  left behind. Input with nothing to remove is returned as it is.
//
const TC_ESC = 0x1b;
const TC_SUB = 0x1a;
const TC_CAN = 0x18;
const TC_DEL = 0x7f;

//  what GROUND does with each C0 control; 0: removed (NUL, BEL, BS, VT, FF)
const TC_KEEP = 1;
const TC_LINE = 2; //  CR, LF
const TC_TAB = 3;
const TC_C0_ACTION = new Uint8Array(32);
[0x01, 0x02, 0x03, 0x04, 0x05, 0x06].forEach(c => (TC_C0_ACTION[c] = TC_KEEP));
for (let c = 0x0e; c <= 0x19; ++c) {
    TC_C0_ACTION[c] = TC_KEEP; //  CP437 glyphs (core/cp437.js BBS_GLYPHS)
}
[0x1c, 0x1d, 0x1e, 0x1f].forEach(c => (TC_C0_ACTION[c] = TC_KEEP));
TC_C0_ACTION[0x09] = TC_TAB;
TC_C0_ACTION[0x0a] = TC_LINE;
TC_C0_ACTION[0x0d] = TC_LINE;

//  The CSI final bytes ANSIEscapeParser acts on (its ESCAPE_SEQUENCE_RE_SOURCE;
//  'm' and 'C' are handled on their own). Kept in canvas mode only.
const TC_CANVAS_CSI_FINALS = new Uint8Array(128);
for (const ch of 'ABDEFGfHJKLMsSTuUYZt@PXhlnp') {
    TC_CANVAS_CSI_FINALS[ch.charCodeAt(0)] = 1;
}
//  the two character escapes it acts on: ESC 7 8 D E H M
const TC_CANVAS_ESC_FINALS = new Uint8Array(128);
for (const ch of '78DEHM') {
    TC_CANVAS_ESC_FINALS[ch.charCodeAt(0)] = 1;
}

const TC_MAX_PARAMS = 128;
//  how far past a C0 control inside a CSI the sequence is read
const TC_MAX_SPLIT = 256;
const TC_CUF_BUDGET_BASE = 2000;
const TC_CUF_BUDGET_PER_CHAR = 2;
const TC_MAX_INTERMEDIATES = 4;

/* eslint-disable no-control-regex */
const TC_FAST_PATH = /[\x00\x07\x08\x0b\x0c\x1a\x1b\x80-\x9f]/;
const TC_FAST_PATH_SINGLE_LINE = /[\x00\x07-\x0d\x1a\x1b\x80-\x9f]/;
//  ansi.osc8Hyperlink(url, text): ESC ] 8 ; ; url ESC \ text ESC ] 8 ; ; ESC \
const TC_OSC8 = /\x1b\]8;;([\x21-\x7e]+)\x1b\\([^\x00-\x1f\x7f-\x9f]+)\x1b\]8;;\x1b\\/y;
/* eslint-enable no-control-regex */
const TC_OSC8_SCHEME = /^https?:\/\//i;

//  An OSC 8 link the board writes shows its own address, |text| === |uri|.
//  A view's width can cut that text (PipeCodes.substr() closes the link
//  where it cuts), so the start of the address is taken too, but only once
//  the whole host is shown: 'https://bbs.example' is no link to
//  'https://bbs.example.net/'. |uri| has passed TC_OSC8_SCHEME.
function tcLinkShowsAddress(uri, text) {
    if (text === uri) {
        return true;
    }
    if (!uri.startsWith(text)) {
        return false;
    }
    const hostEnd = uri.indexOf('/', uri.indexOf('//') + 2);
    return hostEnd >= 0 && text.length > hostEnd;
}
const TC_SGR_PARAMS = /^[0-9;]*$/;
const TC_DIGITS = /^[0-9]*$/;
const TC_CANVAS_PARAMS = /^[0-9;?=]*$/;

//  -1 for anything that is not a plain number of up to three digits
function tcSgrValue(p) {
    if (undefined === p || p.length > 3) {
        return -1;
    }
    return '' === p ? 0 : parseInt(p, 10);
}

function tcSgrAllowed(v) {
    return (
        (v >= 0 && v <= 9) ||
        (v >= 21 && v <= 49) ||
        (v >= 90 && v <= 97) ||
        (v >= 100 && v <= 107)
    );
}

function tcByte(p) {
    const v = tcSgrValue(p);
    return v >= 0 && v <= 255;
}

//  PabloDraw's 24-bit colour, ESC [ 0|1 ; r ; g ; b t (0 background, 1
//  foreground). Any other CSI ending in 't' (window operations) is not this.
const TC_PABLODRAW_COLOUR = /^[01];([0-9]{1,3});([0-9]{1,3});([0-9]{1,3})$/;

function tcPabloDrawColour(params) {
    const m = TC_PABLODRAW_COLOUR.exec(params);
    return null !== m && m[1] <= 255 && m[2] <= 255 && m[3] <= 255;
}

//  SGR parameters with only the allow-listed ones left: the same string when
//  every one is allowed, null when none is
function tcFilterSgr(params) {
    const parts = params.split(';');
    const kept = [];

    for (let k = 0; k < parts.length; ++k) {
        const v = tcSgrValue(parts[k]);
        if (38 === v || 48 === v) {
            const form = tcSgrValue(parts[k + 1]);
            if (5 === form && tcByte(parts[k + 2])) {
                kept.push(parts[k], parts[k + 1], parts[k + 2]);
                k += 2;
                continue;
            }
            if (
                2 === form &&
                tcByte(parts[k + 2]) &&
                tcByte(parts[k + 3]) &&
                tcByte(parts[k + 4])
            ) {
                kept.push(...parts.slice(k, k + 5));
                k += 4;
                continue;
            }
            //  terminals disagree on how much of a malformed extended colour
            //  they read: nothing from here on is kept
            break;
        }
        if (tcSgrAllowed(v)) {
            kept.push(parts[k]);
        }
    }

    if (kept.length === parts.length) {
        return params;
    }
    return kept.length > 0 ? kept.join(';') : null;
}

function stripTerminalControls(input, options = {}) {
    if (null === input || undefined === input) {
        return '';
    }
    const s = 'string' === typeof input ? input : String(input);

    const canvas = 'canvas' === options.mode;
    const singleLine = true === options.singleLine;
    const hyperlinks = true === options.hyperlinks;
    const fontSelect =
        undefined === options.fontSelect ? canvas : true === options.fontSelect;
    const pablodraw24bit = true === options.pablodraw24bit;
    const maxCufSpaces =
        Number.isInteger(options.maxCufSpaces) && options.maxCufSpaces >= 0
            ? options.maxCufSpaces
            : 80;
    const cufMove = 'move' === options.cursorForward;

    if (!(singleLine ? TC_FAST_PATH_SINGLE_LINE : TC_FAST_PATH).test(s)) {
        return s;
    }

    const n = s.length;
    let out = '';
    let runStart = 0; //  start of the run of plain text not yet copied
    let i = 0;
    let stopped = false; //  canvas mode, SUB: nothing after it
    const sgrCache = new Map();
    //  Spaces cursor forward may add in all: real art stays well under it
    //  (the densest shipped piece adds 1.92 per input character); past it,
    //  each cursor forward is one space, so the output stays near the
    //  input's size
    let cufBudget = TC_CUF_BUDGET_BASE + TC_CUF_BUDGET_PER_CHAR * n;

    //  CAN or SUB inside a sequence: cancels it (and is not shown); in canvas
    //  mode SUB also ends the input
    const cancel = c => {
        if (TC_SUB === c && canvas) {
            stopped = true;
        }
    };

    //  CSI: |j| is the index after the introducer. Returns where GROUND goes
    //  on. |escIntroduced| false: C1 CSI (0x9B), which is never kept.
    //
    //  A C0 control inside the sequence is executed by a terminal, which
    //  then carries on with the sequence (a colour split by a line break,
    //  as an FTN message wrapped mid-sequence has it, still applies). Here
    //  the sequence is read on to its final byte, and:
    //    - if it is one that is kept (see rejoins()), CR and LF (and TAB)
    //      are written out first, as GROUND writes them, the other C0
    //      controls are dropped, and the sequence follows the line break
    //      whole, so in canvas mode the parser sees a proper one;
    //    - otherwise what came before the first C0 control is dropped and
    //      GROUND goes on from that control: the text after the break,
    //      final byte included, is shown as text. A terminal would read
    //      the first character after the break as the end of a sequence it
    //      then ignores; a letter lost from the text is worse.
    //  Cut short (ESC, a character >= 0x80, CAN, SUB, the end of the
    //  input) after a C0 control, it is not kept either: GROUND goes on
    //  from that control, and the text after the break shows. Read on at
    //  most TC_MAX_SPLIT past the first C0 control (further than that, it
    //  is not kept), so GROUND reads no part of the input more than twice.
    const csi = (j, escIntroduced) => {
        const start = j;
        let firstExec = -1; //  index of the first C0 control met
        let paramCount = 0;
        let intermediateStart = -1; //  index of the first intermediate
        let intermediateCount = 0;
        //  Once a DEL or C0 has been met between its bytes, the parameters
        //  and intermediates are collected as they come (both are capped)
        //  rather than sliced out at the end
        let params = null;
        let intermediates = null;
        //  CR, LF, TAB met inside the sequence: runs of them as they stand
        //  in the input [runFrom, runTo), and the pieces before that
        let runFrom = -1;
        let runTo = -1;
        let pieces = null;
        let ignore = !escIntroduced;

        const execute = (j, text) => {
            if (undefined === text && runTo === j) {
                runTo = j + 1; //  extends the run
                return;
            }
            if (runFrom >= 0) {
                (pieces || (pieces = [])).push(s.slice(runFrom, runTo));
            }
            if (undefined === text) {
                runFrom = j;
                runTo = j + 1;
            } else {
                runFrom = runTo = -1;
                (pieces || (pieces = [])).push(text);
            }
        };
        const executed = () => {
            const run = runFrom >= 0 ? s.slice(runFrom, runTo) : '';
            return null === pieces ? run : pieces.join('') + run;
        };

        const collectFrom = j => {
            if (null === params) {
                const paramEnd = intermediateStart < 0 ? j : intermediateStart;
                params = s.slice(start, paramEnd);
                intermediates = s.slice(paramEnd, j);
            }
        };

        for (; j < n; ++j) {
            if (firstExec >= 0 && j - firstExec > TC_MAX_SPLIT) {
                return firstExec;
            }
            const c = s.charCodeAt(j);
            if (c >= 0x30 && c <= 0x3f) {
                if (intermediateCount > 0 || ++paramCount > TC_MAX_PARAMS) {
                    ignore = true; //  a parameter after an intermediate, or too long
                } else if (null !== params) {
                    params += s[j];
                }
            } else if (c >= 0x20 && c <= 0x2f) {
                if (0 === intermediateCount++) {
                    intermediateStart = j;
                }
                if (intermediateCount > TC_MAX_INTERMEDIATES) {
                    ignore = true;
                } else if (null !== intermediates) {
                    intermediates += s[j];
                }
            } else if (c >= 0x40 && c <= 0x7e) {
                if (firstExec < 0) {
                    if (!ignore) {
                        collectFrom(j);
                        out += csiFinal(params, intermediates, s[j]);
                    }
                    return j + 1;
                }
                if (!ignore && rejoins(intermediates, s[j])) {
                    const kept = csiFinal(params, intermediates, s[j]);
                    if ('' !== kept) {
                        out += executed() + kept;
                        return j + 1;
                    }
                }
                return firstExec;
            } else if (TC_DEL === c) {
                collectFrom(j); //  ignored inside a sequence, as terminals do
            } else if (TC_CAN === c || TC_SUB === c) {
                if (firstExec >= 0) {
                    return firstExec;
                }
                cancel(c);
                return j + 1;
            } else if (c < 0x20 && TC_ESC !== c) {
                collectFrom(j);
                if (firstExec < 0) {
                    firstExec = j;
                }
                const action = TC_C0_ACTION[c];
                if (TC_LINE === action) {
                    if (!singleLine) {
                        execute(j);
                    }
                } else if (TC_TAB === action) {
                    execute(j, singleLine ? ' ' : undefined);
                }
                //  anything else (BEL, BS, FF, the glyph positions, ...) is
                //  not drawn mid-sequence: dropped
            } else {
                //  ESC, or a character >= 0x80: the sequence is cut short, and
                //  that character is looked at again on its own
                return firstExec >= 0 ? firstExec : j;
            }
        }
        return firstExec >= 0 ? firstExec : n;
    };

    //  Whether a sequence split by a C0 control is read whole (when
    //  csiFinal() also keeps it): colour (SGR, and PabloDraw's 24-bit
    //  colour where allowed) and font selection, in both modes. Not cursor
    //  sequences, even those the canvas keeps: their finals are capital
    //  letters, as the first letter of a line so often is, and in real
    //  messages a split one is text after a colour cut short (ESC [ 0, LF,
    //  'S' then punctuation), not a scroll.
    const rejoins = (intermediates, final) =>
        '' !== intermediates || 'm' === final || ('t' === final && !canvas);

    const csiFinal = (params, intermediates, final) => {
        if ('' === intermediates) {
            if ('m' === final && TC_SGR_PARAMS.test(params)) {
                //  art repeats the same few colour sequences many times
                let sgr = sgrCache.get(params);
                if (undefined === sgr) {
                    const kept = tcFilterSgr(params);
                    sgr = null === kept ? '' : `\x1b[${kept}m`;
                    sgrCache.set(params, sgr);
                }
                return sgr;
            }
            if ('C' === final && TC_DIGITS.test(params)) {
                if (canvas) {
                    return `\x1b[${params}C`;
                }
                const count =
                    params.length > 6 ? maxCufSpaces : parseInt(params, 10) || 1;
                let spaces = Math.min(count, maxCufSpaces);
                if (spaces > cufBudget) {
                    spaces = Math.min(spaces, 1);
                    cufBudget = 0;
                } else {
                    cufBudget -= spaces;
                }
                if (cufMove) {
                    return spaces > 0 ? `\x1b[${spaces}C` : '';
                }
                return ' '.repeat(spaces);
            }
            if ('t' === final && pablodraw24bit && !canvas && tcPabloDrawColour(params)) {
                return `\x1b[${params}t`;
            }
            const code = final.charCodeAt(0);
            if (canvas && TC_CANVAS_CSI_FINALS[code] && TC_CANVAS_PARAMS.test(params)) {
                return `\x1b[${params}${final}`;
            }
            return '';
        }
        if (fontSelect && ' ' === intermediates && 'D' === final) {
            if (TC_SGR_PARAMS.test(params)) {
                return `\x1b[${params} D`;
            }
        }
        return '';
    };

    //  OSC, DCS, SOS, PM, APC: |j| is the index after the introducer
    //  Unterminated (a line break or the end of the input before its end):
    //  removed to the end of the line, as a terminal swallows it; in
    //  singleLine mode, where the line is a view's row and what follows may
    //  be the board's own columns, only the introducer is removed.
    //
    //  In singleLine mode GROUND then reads on from just after the
    //  introducer, and may meet another one before the place the scan
    //  stopped. A scan from there would cross the same characters, none of
    //  them an end, so it is unterminated too: |unterminatedTo| (where the
    //  last unterminated scan stopped) answers that at once, and each part
    //  of the input is scanned once however many introducers it holds.
    let unterminatedTo = -1;
    const controlString = j => {
        const start = j;
        if (j <= unterminatedTo) {
            return start; //  singleLine only: unterminatedTo is set there
        }
        for (; j < n; ++j) {
            const c = s.charCodeAt(j);
            if (0x07 === c || 0x9c === c) {
                return j + 1; //  BEL, ST
            }
            if (TC_ESC === c) {
                //  ESC \ is ST; any other ESC ends the string and starts
                //  a sequence of its own
                return 0x5c === s.charCodeAt(j + 1) ? j + 2 : j;
            }
            if (TC_CAN === c || TC_SUB === c) {
                cancel(c);
                return j + 1;
            }
            if (0x0a === c || 0x0d === c) {
                if (singleLine) {
                    unterminatedTo = j;
                    return start; //  unterminated
                }
                return j;
            }
        }
        if (singleLine) {
            unterminatedTo = n;
            return start;
        }
        return n;
    };

    //  ESC: |j| is the index of the ESC. Returns where GROUND goes on.
    const escape = j => {
        let esc = j;
        for (++j; j < n; ++j) {
            const c = s.charCodeAt(j);
            if (TC_DEL === c) {
                continue;
            }
            if (TC_ESC === c) {
                esc = j; //  ESC ESC: the first one goes
                continue;
            }
            if (TC_CAN === c || TC_SUB === c) {
                cancel(c);
                return j + 1;
            }
            if (c < 0x20 || c >= 0x80) {
                return j; //  the ESC alone goes
            }
            if (0x5b === c) {
                return csi(j + 1, true); //  [
            }
            if (0x5d === c) {
                //  ]
                if (hyperlinks && esc === j - 1) {
                    TC_OSC8.lastIndex = esc;
                    const m = TC_OSC8.exec(s);
                    if (
                        m &&
                        TC_OSC8_SCHEME.test(m[1]) &&
                        tcLinkShowsAddress(m[1], m[2])
                    ) {
                        out += m[0];
                        return esc + m[0].length;
                    }
                }
                return controlString(j + 1);
            }
            if (0x50 === c || 0x58 === c || 0x5e === c || 0x5f === c) {
                return controlString(j + 1); //  P X ^ _
            }
            if (c <= 0x2f) {
                return nF(j + 1); //  intermediates
            }
            //  0x30-0x7E: a two character escape
            if (canvas && TC_CANVAS_ESC_FINALS[c]) {
                out += `\x1b${s[j]}`;
            }
            return j + 1;
        }
        return n;
    };

    //  ESC, intermediates, final 0x30-0x7E (charset designation, ESC # 8, ...)
    const nF = j => {
        for (; j < n; ++j) {
            const c = s.charCodeAt(j);
            if ((c >= 0x20 && c <= 0x2f) || TC_DEL === c) {
                continue;
            }
            if (c >= 0x30 && c <= 0x7e) {
                return j + 1;
            }
            if (TC_CAN === c || TC_SUB === c) {
                cancel(c);
                return j + 1;
            }
            return j;
        }
        return n;
    };

    while (i < n) {
        const c = s.charCodeAt(i);

        if ((c >= 0x20 && c <= 0x7f) || c >= 0xa0) {
            ++i;
            continue;
        }

        if (c < 0x20) {
            const action = TC_C0_ACTION[c];
            if (TC_KEEP === action) {
                ++i;
                continue;
            }
            if (!singleLine && (TC_LINE === action || TC_TAB === action)) {
                ++i;
                continue;
            }
        }

        //  something to act on: copy the text before it
        if (i > runStart) {
            out += s.slice(runStart, i);
        }

        if (TC_ESC === c) {
            i = escape(i);
        } else if (0x9b === c) {
            i = csi(i + 1, false);
        } else if (0x90 === c || 0x98 === c || 0x9d === c || 0x9e === c || 0x9f === c) {
            i = controlString(i + 1);
        } else if (TC_SUB === c) {
            cancel(c);
            ++i;
        } else if (singleLine && 0x09 === c) {
            out += ' ';
            ++i;
        } else {
            ++i; //  NUL, BEL, BS, VT, FF, other C1; CR and LF in singleLine
        }

        if (stopped) {
            return out;
        }
        runStart = i;
    }

    if (runStart < n) {
        out += runStart > 0 ? s.slice(runStart) : s;
    }

    return out;
}

//
//  Text a view draws in one row (TextView, menu items, TableView cells, the
//  status bar), once its pipe codes are rendered: it may hold text from
//  elsewhere (a subject, a user or file name), and the view itself
//  positions every row. Colour stays; TAB becomes a space, a line break is
//  removed; cursor forward stays a move of up to the 99 columns |CF99 moves
//  (the view keeps it inside its row: see clampCursorForward()).
//  The board's own OSC 8 hyperlinks (a download link) are kept when
//  |client| draws them (terminalSupports('osc8_hyperlink'), as the board
//  asks before writing one); otherwise, or with no client, a link is
//  removed and its text stays. Anything else that would move the cursor or
//  change the screen is removed.
//
//  It is the last step: a view that cuts text it cleaned (to its width, to
//  the terminal's edge) cleans the cut again, as a link cut short of its
//  host no longer shows where it goes. Cleaning what is clean changes
//  nothing.
//
const TC_ROW_OPTIONS = Object.freeze({
    singleLine: true,
    hyperlinks: false,
    maxCufSpaces: 99,
    cursorForward: 'move',
});
const TC_ROW_OPTIONS_LINKS = Object.freeze(
    Object.assign({}, TC_ROW_OPTIONS, { hyperlinks: true })
);
//  for text a view word-wraps: the wrap counts characters, so cursor
//  forward is the spaces it moves over, and links go (a wrap would cut one)
const TC_WRAP_OPTIONS = Object.freeze(
    Object.assign({}, TC_ROW_OPTIONS, { cursorForward: 'spaces' })
);

function clientDrawsLinks(client) {
    return !!(
        client &&
        'function' === typeof client.terminalSupports &&
        client.terminalSupports('osc8_hyperlink')
    );
}

function stripRowControls(s, client) {
    return stripTerminalControls(
        s,
        clientDrawsLinks(client) ? TC_ROW_OPTIONS_LINKS : TC_ROW_OPTIONS
    );
}

function stripWrapControls(s) {
    return stripTerminalControls(s, TC_WRAP_OPTIONS);
}

//
//  |str| (rendered, cleaned) drawn in a row |width| columns wide: each
//  cursor forward is shortened to what is left of the row, or removed when
//  nothing is, so none moves the cursor past the row's right edge (the
//  board's own |CF## skips over art inside the view; one in text from
//  elsewhere stays inside its field). Text is not cut: that is the view's.
//
// eslint-disable-next-line no-control-regex
const TC_CUF_SEQ = /\x1b\[(\d*)C/g;
const TC_ANSI_ONLY = { dialect: 'ansi' };

function clampCursorForward(str, width) {
    if (
        'string' !== typeof str ||
        -1 === str.indexOf('C') ||
        -1 === str.indexOf('\x1b[')
    ) {
        return str;
    }
    if ('number' !== typeof width || Number.isNaN(width)) {
        return str; //  no width known: nothing to keep it inside
    }
    const limit = Math.max(0, width); //  past the edge already: no move at all
    let out = '';
    let last = 0;
    let col = 0;
    let m;
    TC_CUF_SEQ.lastIndex = 0;
    while ((m = TC_CUF_SEQ.exec(str))) {
        const before = str.slice(last, m.index);
        col += renderStringLength(before, TC_ANSI_ONLY);
        //  as measured: ESC [ C is one column, ESC [ 0 C none
        const n = '' === m[1] ? 1 : parseInt(m[1], 10);
        const keep = Math.max(0, Math.min(n, limit - col));
        out += before + (keep > 0 ? `\x1b[${keep}C` : '');
        col += keep;
        last = TC_CUF_SEQ.lastIndex;
    }
    if (0 === last) {
        return str;
    }
    out += str.slice(last);
    return out === str ? str : out;
}

//
//  The fields a row format (a menu's itemFormat, a table's column format, a
//  custom view's info format) is filled from, each cleaned as
//  stripRowControls() cleans the row. Cleaning the row only after it is
//  formatted lets a sequence begun in one field run on to an end in a
//  later one and take the board's text in between with it (" by {from} ").
//
//  Only |obj|'s own string fields are cleaned (a dotted path's value is
//  left to the row). |obj| itself is never changed: when a field needs
//  cleaning a copy is returned, built from |obj|'s own property
//  descriptors (same prototype; an array stays an array), so nothing is
//  assigned through a setter. An own getter is not called here: the copy's
//  getter calls it when the format reads it, once, and cleans what it
//  returns.
//
//  |options.lineSpaces| (true): TAB and line breaks become spaces first, as
//  in a menu or table row; false: left to stripRowControls(), which removes
//  line breaks, as a TextView does.
//  |options.multiLine|: the stripTerminalControls() options of a multi-line
//  view the text goes to (its _terminalControlOptions()); each field is
//  cleaned with them instead, keeping its line breaks and TABs.
//
// eslint-disable-next-line no-control-regex
const TC_ROW_LINE = /[\t\r\n]/g;

function stripRowFields(obj, client, options) {
    if (!obj || 'object' !== typeof obj) {
        return obj;
    }
    //  a copy cannot carry internal slots (a Date's time, a Map's entries):
    //  such an object is left to the row's cleaning
    if (
        !Array.isArray(obj) &&
        '[object Object]' !== Object.prototype.toString.call(obj)
    ) {
        return obj;
    }
    const lineSpaces = !(options && false === options.lineSpaces);
    const multiLine = options && options.multiLine;
    const clean = value => {
        if ('string' !== typeof value) {
            return value;
        }
        if (multiLine) {
            return stripTerminalControls(value, multiLine);
        }
        return stripRowControls(
            lineSpaces ? value.replace(TC_ROW_LINE, ' ') : value,
            client
        );
    };

    const descriptors = Object.getOwnPropertyDescriptors(obj);
    let changed = false;
    for (const key of Object.keys(descriptors)) {
        const d = descriptors[key];
        if ('function' === typeof d.get) {
            const get = d.get;
            let read = false;
            let value;
            descriptors[key] = {
                get: () => {
                    if (!read) {
                        value = clean(get.call(obj)); //  throws as |obj| would
                        read = true;
                    }
                    return value;
                },
                enumerable: d.enumerable,
                configurable: true,
            };
            changed = true;
        } else if ('string' === typeof d.value) {
            const value = clean(d.value);
            if (value !== d.value) {
                descriptors[key] = {
                    value,
                    writable: true,
                    enumerable: d.enumerable,
                    configurable: true,
                };
                changed = true;
            }
        }
    }
    if (!changed) {
        return obj;
    }
    if (Array.isArray(obj)) {
        const out = Object.defineProperties([], descriptors);
        if (Object.getPrototypeOf(obj) !== Array.prototype) {
            Object.setPrototypeOf(out, Object.getPrototypeOf(obj));
        }
        return out;
    }
    return Object.create(Object.getPrototypeOf(obj), descriptors);
}

//
//  |str| (rendered: only ANSI escapes are codes) cut to |width| columns, as
//  str.slice(0, renderSplitPos(str, width, false)) cuts it, except that an
//  OSC 8 link the cut lands in is closed. Pass the result through
//  stripRowControls() again: what is left of the link text may no longer
//  show its address.
//
// eslint-disable-next-line no-control-regex
const TC_OSC8_OPEN_AT = /\x1b\]8;[^;\x00-\x1f\x7f-\x9f]*;([^\x00-\x1f\x7f-\x9f]*)/y;
const TC_OSC8_CLOSE = '\x1b]8;;\x1b\\';

// eslint-disable-next-line no-control-regex
const TC_CUF_AT = /\x1b\[(\d*)C/y;

function renderCut(str, width) {
    const pos = renderSplitPos(str, width, false);
    let out = str.slice(0, pos);
    if (pos < str.length) {
        //  a cursor forward that crosses the cut: shortened to what is left
        TC_CUF_AT.lastIndex = pos;
        if (TC_CUF_AT.test(str)) {
            const room = width - renderStringLength(out, TC_ANSI_ONLY);
            if (room > 0) {
                out += `\x1b[${room}C`;
            }
        }
        const at = out.lastIndexOf('\x1b]8;');
        if (at >= 0) {
            TC_OSC8_OPEN_AT.lastIndex = at;
            const m = TC_OSC8_OPEN_AT.exec(out);
            if (m && '' !== m[1]) {
                out += TC_OSC8_CLOSE;
            }
        }
    }
    return out;
}

//
//  Text set into a field the caller edits (an EditTextView, a mask field),
//  such as a reply's subject: plain text only. No escape is kept, colour
//  included, so the buffer never holds part of a sequence.
//
// eslint-disable-next-line no-control-regex
const TC_SGR_ANY = /\x1b\[[0-9;]*m/g;

function stripEditControls(s) {
    const clean = stripTerminalControls(s, { singleLine: true });
    return -1 === clean.indexOf('\x1b') ? clean : clean.replace(TC_SGR_ANY, '');
}

function isAnsiLine(line) {
    return isAnsi(line); // || renderStringLength(line) < line.length;
}

//
//  Returns true if the line is considered "formatted" (pre-formatted): it is
//  quoted on a line of its own rather than reflowed. See formattedLineKind().
//
//  message bodies are drawn by controlCodesToAnsi()
const BODY = { dialect: 'body' };

function isFormattedLine(line) {
    return null !== formattedLineKind(line);
}

//  Control characters: C0 (tab included) and C1. Accented Latin-1 letters
//  are prose.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1f\x80-\x9f]/;
//  The box drawing, block element and geometric shape characters CP437 art
//  decodes to make a line art when two or more are in a row (borders,
//  separators, shading, "■■■"), or when a box drawing or block character
//  starts or ends its text (a bordered row: "│ text │", "└ text"). One on
//  its own in prose (a bullet: ►, ■, ●; a dash: "word ─ word") does not.
const ART_RUN_RE = /[\u2500-\u25ff]{2,}/;
const ART_EDGE_RE = /^[\u2500-\u259f]|[\u2500-\u259f]$/;
const LEADING_WS_RE = /^[ \t]*/;
const SPACE_RUN_RE = / {3,}/;

//  |line| with its pipe, ANSI and (body dialect) legacy colour codes taken
//  out, or |line| itself if it has none: a code that draws as something other
//  than its own text. A code that shows literally (an MCI or cursor code with
//  no client to resolve it) is text, and so are characters that draw no width
//  of their own (combining marks, a zero width joiner).
function withoutBodyCodes(line) {
    // eslint-disable-next-line no-control-regex
    if (!/[|@\x1b\x03\x11\x19]/.test(line)) {
        return line;
    }
    let text = '';
    PipeCodes.walk(line, BODY, (type, start, end) => {
        const token = line.slice(start, end);
        if (PipeCodes.T.TEXT === type || PipeCodes.width(token, BODY) >= end - start) {
            text += token;
        }
    });
    return text;
}

//
//  Why a line is pre-formatted, or null if it is prose:
//
//  * 'indent'  prose that is pre-formatted only because it is indented: by a
//              tab, or by 3 or more spaces
//  * 'codes'   prose that is pre-formatted only because it has pipe, ANSI or
//              legacy colour codes
//  * 'art'     anything else: control characters, a tab after the text has
//              started, box drawing / block / geometric characters as above,
//              a run of 3 or more spaces inside the text (columns, ASCII
//              art), or codes on an indented line
//
function formattedLineKind(line) {
    const text = withoutBodyCodes(line).trimEnd();
    const hasCodes = text.length !== line.trimEnd().length;
    const lead = LEADING_WS_RE.exec(text)[0];
    const rest = text.slice(lead.length);

    if (
        CONTROL_CHARS_RE.test(rest) ||
        SPACE_RUN_RE.test(rest) ||
        ART_RUN_RE.test(rest) ||
        ART_EDGE_RE.test(rest)
    ) {
        return 'art';
    }

    const indented = lead.includes('\t') || lead.length >= 3;
    if (hasCodes) {
        return indented ? 'art' : 'codes';
    }
    return indented ? 'indent' : null;
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

//
//  |str| cut to at most |width| display columns, the way renderStringLength()
//  measures it with |opts|: codes are kept whole and take no room, and a
//  grapheme cluster (a surrogate pair, a letter and its combining marks, an
//  emoji sequence, a wide character) is never cut: one that does not fit is
//  left out whole. For text with pipe codes; renderCut() is for text that
//  has been rendered.
//
function renderCrop(str, width, opts) {
    if (renderStringLength(str, opts) <= width) {
        return str;
    }
    let pos = PipeCodes.splitPos(str, Math.max(width, 0), opts);
    for (const { index, segment } of GRAPHEMES.segment(str)) {
        const end = index + segment.length;
        if (end > pos) {
            if (index < pos) {
                //  inside a cluster: all of it if its other parts take no room
                pos = renderStringLength(str.slice(0, end), opts) <= width ? end : index;
            }
            break;
        }
    }
    return str.slice(0, pos);
}

const ANSI_DET_REGEXP = /(?:\x1b\x5b)[?=;0-9]*?[ABCDEFGHJKLMSTfhlmnprsu]/g; //  eslint-disable-line no-control-regex
const ANSI_DET_THRESHOLD = 4;

//  :TODO: rename to containsAnsi()
function isAnsi(input) {
    if (!input || 0 === input.length) {
        return false;
    }

    //  Use exec() with early exit once threshold is met
    ANSI_DET_REGEXP.lastIndex = 0;
    let count = 0;
    while (ANSI_DET_REGEXP.exec(input)) {
        if (++count >= ANSI_DET_THRESHOLD) {
            return true;
        }
    }
    return false;
}

function splitTextAtTerms(s) {
    return s.split(/\r\n|[\n\v\f\r\x85\u2028\u2029]/g);
}

const _wildcardCache = new Map();
const WILDCARD_CACHE_MAX = 64;

function wildcardMatch(input, rule) {
    let re = _wildcardCache.get(rule);
    if (!re) {
        const escapeRegex = s => s.replace(/([.*+?^=!:${}()|[\]/\\])/g, '\\$1');
        re = new RegExp('^' + rule.split('*').map(escapeRegex).join('.*') + '$');
        if (_wildcardCache.size >= WILDCARD_CACHE_MAX) {
            //  evict oldest entry
            _wildcardCache.delete(_wildcardCache.keys().next().value);
        }
        _wildcardCache.set(rule, re);
    }
    return re.test(input);
}

//  Matches URLs with common schemes.  Terminates at whitespace or shell-style
//  punctuation that is unlikely to be part of a URL.
//  mailto: uses a bare colon (no //); all others use ://
const URL_RE =
    /(?:(?:https?|ftps?|gopher|ssh|telnet):\/\/[^\s\x00-\x1f"'<>()[\],;]+|mailto:[^\s\x00-\x1f"'<>()[\],;]+)/g;

//  extractUrls(str) → [{ start, end, url }, ...]
//  Indices refer to positions in |str|.  Zero-allocation fast path when no
//  URLs are present (the regex is reset via lastIndex before each call).
function extractUrls(str) {
    const results = [];
    URL_RE.lastIndex = 0;
    let m;
    while ((m = URL_RE.exec(str)) !== null) {
        results.push({ start: m.index, end: m.index + m[0].length, url: m[0] });
    }
    return results;
}
