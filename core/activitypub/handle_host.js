'use strict';

const { domainToASCII, domainToUnicode } = require('url');

const encodedLabel = /(?:^|\.)xn--/i;

//  Only display a decoded label if we can verify it uses a single script.
//  Start with the Unicode TR39 recommended scripts; unknowns stay in ASCII.
//  Armenian is left out: labels such as օօօ or ոսս read as Latin.
const singleScripts = (
    'Latin Cyrillic Greek Han Hangul Hiragana Katakana Bopomofo Arabic Hebrew ' +
    'Bengali Devanagari Ethiopic Georgian Gujarati Gurmukhi Kannada ' +
    'Khmer Lao Malayalam Myanmar Oriya Sinhala Tamil Telugu Thaana Thai Tibetan'
)
    .split(' ')
    .map(script => new RegExp(`^\\p{Script=${script}}+$`, 'u'));

//  A single script can still spell a Latin lookalike, e.g. Cyrillic аррӏе.
const latinLookalikes = /^[аысԁеԍһіюкјӏморԗԛѕтџԝхуъьҽпгѵѡαικνρυωηοτχ]+$/u;

function safeLabel(label) {
    const letters = label.replace(/[\p{Decimal_Number}-]/gu, '');
    return !latinLookalikes.test(letters) && singleScripts.some(re => re.test(letters));
}

//  Node can leave an invalid A-label unchanged instead of returning an empty
//  string. Only use a punycode host if every such label decodes and round-trips.
module.exports = function handleHost(hostname, asciiOnly = false) {
    const ascii = domainToASCII(hostname);
    if (!ascii || ascii.startsWith('.') || ascii.includes('..')) {
        return null;
    }
    if (!encodedLabel.test(ascii)) {
        return ascii;
    }
    const unicode = domainToUnicode(ascii);
    if (!unicode || encodedLabel.test(unicode) || domainToASCII(unicode) !== ascii) {
        return null;
    }
    if (asciiOnly) {
        return ascii;
    }

    const labels = ascii.split('.');
    const decoded = unicode.split('.');
    for (let i = 0; i < labels.length; ++i) {
        if (labels[i] !== decoded[i] && safeLabel(decoded[i])) {
            labels[i] = decoded[i];
        }
    }
    return labels.join('.');
};
