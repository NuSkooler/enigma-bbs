'use strict';

const { domainToASCII, domainToUnicode } = require('url');

const encodedLabel = /(?:^|\.)xn--/i;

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
    return asciiOnly ? ascii : unicode;
};
