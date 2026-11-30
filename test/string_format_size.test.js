'use strict';

//
//  stringFormat() byte size transforms, including the whole-number ones the
//  WFC's total files line uses (16 / 137 MB).
//

const { strict: assert } = require('assert');

const stringFormat = require('../core/string_format.js');

const MB = 1024 * 1024;
const GB = 1024 * MB;

describe('stringFormat() byte sizes', () => {
    const fmt = (spec, n) => stringFormat(spec, { n });

    it('sizeWithAbbr / sizeWithoutAbbr keep two decimals', () => {
        assert.equal(fmt('{n!sizeWithAbbr}', 137.09 * MB), '137.09 MB');
        assert.equal(fmt('{n!sizeWithoutAbbr}', 137.09 * MB), '137.09');
    });

    [
        [0, '0', 'B'],
        [512, '512', 'B'],
        [1536, '2', 'KB'],
        [137.09 * MB, '137', 'MB'],
        [137.5 * MB, '138', 'MB'],
        [999 * GB, '999', 'GB'],
    ].forEach(([bytes, whole, abbr]) => {
        it(`sizeWholeWithAbbr / sizeWholeWithoutAbbr: ${bytes} -> ${whole} ${abbr}`, () => {
            assert.equal(fmt('{n!sizeWholeWithoutAbbr}', bytes), whole);
            assert.equal(fmt('{n!sizeWholeWithAbbr}', bytes), `${whole} ${abbr}`);
            assert.equal(fmt('{n!sizeAbbr}', bytes), abbr);
        });
    });

    it('the WFC total files format (luciano_blocktronics mainInfoFormat25)', () => {
        const spec =
            '{totalFiles} / {totalFileBytes!sizeWholeWithoutAbbr} {totalFileBytes!sizeAbbr}';
        assert.equal(
            stringFormat(spec, { totalFiles: 16, totalFileBytes: 137.09 * MB }),
            '16 / 137 MB'
        );
    });
});
