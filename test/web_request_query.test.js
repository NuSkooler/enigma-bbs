'use strict';

//
//  getRequestQuery() reads a request URL's query string with the WHATWG URL
//  parser: url.parse() prints a deprecation warning (DEP0169) on Node.js 24
//  and later. The password reset and 2FA registration pages read their token
//  through it, so it gives what url.parse(url, true).query gave. The expected
//  values below are what url.parse() returns for each URL.
//

const { strict: assert } = require('assert');

const { getRequestQuery } = require('../core/web_util.js');

//  compare as plain objects: the query has no prototype, as before
const query = url => ({ ...getRequestQuery(url) });

describe('getRequestQuery()', function () {
    it('reads the parameters the reset and 2FA pages use', () => {
        assert.deepEqual(query('/reset_password?token=abc123'), { token: 'abc123' });
        assert.deepEqual(query('/enable_2fa_otp?otpType=googleAuth&token=t1'), {
            otpType: 'googleAuth',
            token: 't1',
        });
    });

    it('has no parameters without a query string', () => {
        assert.deepEqual(query('/reset_password'), {});
        assert.deepEqual(query('/reset_password?'), {});
        assert.equal(getRequestQuery('/reset_password').token, undefined);
    });

    it('gives an empty value for a name without one', () => {
        assert.deepEqual(query('/r?token='), { token: '' });
        assert.deepEqual(query('/r?token'), { token: '' });
    });

    it('gives a repeated parameter as an array of its values', () => {
        assert.deepEqual(query('/r?token=a&token=b'), { token: ['a', 'b'] });
        assert.deepEqual(query('/r?token=a&token=b&token=c'), {
            token: ['a', 'b', 'c'],
        });
    });

    it('decodes values and names', () => {
        assert.deepEqual(query('/r?token=a%20b'), { token: 'a b' });
        assert.deepEqual(query('/r?token=a+b'), { token: 'a b' });
        assert.deepEqual(query('/r?token=%2B'), { token: '+' });
        assert.deepEqual(query('/r?token=%E2%9C%93'), { token: '✓' });
        assert.deepEqual(query('/r?to%6Ben=x'), { token: 'x' });
        assert.deepEqual(query('/r?token=a=b'), { token: 'a=b' });
    });

    it('keeps a malformed escape as it is', () => {
        assert.deepEqual(query('/r?token=%'), { token: '%' });
        assert.deepEqual(query('/r?token=%zz'), { token: '%zz' });
    });

    it('ignores empty pairs and the fragment', () => {
        assert.deepEqual(query('/r?&&token=x&&'), { token: 'x' });
        assert.deepEqual(query('/r?token=x#frag'), { token: 'x' });
    });

    it('is case sensitive', () => {
        assert.deepEqual(query('/r?TOKEN=x'), { TOKEN: 'x' });
        assert.equal(getRequestQuery('/r?TOKEN=x').token, undefined);
    });

    it('has no prototype, so a parameter cannot shadow one', () => {
        const q = getRequestQuery('/r?__proto__=x&token=y');
        assert.equal(Object.getPrototypeOf(q), null);
        assert.equal(q.__proto__, 'x'); // eslint-disable-line no-proto
        assert.equal(q.token, 'y');
        assert.equal(getRequestQuery('/r').constructor, undefined);
    });

    it('reads the query of a path that starts with two slashes', () => {
        assert.deepEqual(query('//host/r?token=z'), { token: 'z' });
    });
});
