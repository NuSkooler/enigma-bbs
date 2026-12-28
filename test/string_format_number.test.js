'use strict';

//
//  stringFormat() number formatting: precision without a type, as in the
//  message list columns of luciano_blocktronics ({msgNum:<4.4}).
//

const { strict: assert } = require('assert');

const stringFormat = require('../core/string_format.js');

describe('stringFormat() numbers', () => {
    const fmt = (spec, n) => stringFormat(spec, { n });

    [
        ['{n:<4.4}', 42, '42  '],
        ['{n:>4.4}', 42, '  42'],
        ['{n:<4.4}', 9999, '9999'],
        ['{n:<4.4}', 12345, '12345'],
        ['{n:>4.4}', 123456, '123456'],
        ['{n:>8.4}', -12345, '  -12345'],
        ['{n:,.4}', 1234567, '1,234,567'],
    ].forEach(([spec, n, expected]) => {
        it(`precision without a type keeps every digit of an integer: ${spec} ${n}`, () => {
            assert.equal(fmt(spec, n), expected);
        });
    });

    it('precision without a type still limits a fraction', () => {
        assert.equal(fmt('{n:.4}', 3.14159), '3.142');
        assert.equal(fmt('{n:>6.2}', 0.125), '  0.13');
    });

    it('an explicit "g" still rounds to significant digits', () => {
        assert.equal(fmt('{n:.4g}', 12345), '12350');
    });
});
