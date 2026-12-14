'use strict';

//
//  What a TOTP/HOTP enrollment shows (#1368): the QR code and the secret an
//  app is given. The stored secret and the way codes are checked are
//  unchanged, so an enrollment made before still logs in.
//

const { strict: assert } = require('assert');
const crypto = require('crypto');

const Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Decode(str) {
    let bits = 0;
    let value = 0;
    const out = [];
    for (const c of str) {
        const idx = Alphabet.indexOf(c);
        assert.ok(idx >= 0, `base32 character ${c}`);
        value = (value << 5) | idx;
        bits += 5;
        if (bits >= 8) {
            out.push((value >>> (bits - 8)) & 0xff);
            bits -= 8;
            value &= (1 << bits) - 1;
        }
    }
    return Buffer.from(out);
}

//  RFC 4226 / 6238 as an app does it, from the key bytes alone
function appCode(key, counter, algorithm = 'sha256', digits = 6) {
    const msg = Buffer.alloc(8);
    msg.writeBigUInt64BE(BigInt(counter));
    const h = crypto.createHmac(algorithm, key).update(msg).digest();
    const off = h[h.length - 1] & 0xf;
    const bin =
        ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
    return String(bin % 10 ** digits).padStart(digits, '0');
}

describe('2FA OTP enrollment display (#1368)', () => {
    let otpMod;
    let Config;

    //  core/user_2fa_otp.js keeps the config getter it was loaded with, and
    //  other suites swap config.get for mocks (some return a new object on
    //  every call): give it a getter of this test's own, and load it again
    //  so it takes that one
    let getBefore;
    beforeEach(() => {
        Config = require('../core/config.js');
        getBefore = Config.get;
        const conf = Object.assign({}, getBefore(), {
            general: Object.assign({}, getBefore()?.general, { boardName: 'Test BBS' }),
        });
        Config.get = () => conf;
        delete require.cache[require.resolve('../core/user_2fa_otp.js')];
        otpMod = require('../core/user_2fa_otp.js');
    });
    afterEach(() => {
        Config.get = getBefore;
        delete require.cache[require.resolve('../core/user_2fa_otp.js')];
    });

    const uriOf = (type, secret, counter) => {
        const otp = otpMod.otpFromType(type);
        return otpMod.otpauthUri(otp, 'some user', 'Test BBS', secret, counter);
    };
    const paramsOf = uri => new URL(uri).searchParams;

    it('encodes base32 as RFC 4648 (test vectors)', () => {
        const enc = s => otpMod.base32Encode(Buffer.from(s, 'ascii'));
        assert.equal(enc(''), '');
        assert.equal(enc('f'), 'MY');
        assert.equal(enc('fo'), 'MZXQ');
        assert.equal(enc('foo'), 'MZXW6');
        assert.equal(enc('foob'), 'MZXW6YQ');
        assert.equal(enc('fooba'), 'MZXW6YTB');
        assert.equal(enc('foobar'), 'MZXW6YTBOI');
    });

    describe('prepareOTP', () => {
        for (const type of ['rfc6238_TOTP', 'rfc4266_HOTP']) {
            it(`${type}: makes a QR code and a base32 secret for the app`, done => {
                otpMod.prepareOTP(
                    type,
                    { username: 'bob', qrType: 'ascii' },
                    (err, info) => {
                        assert.ifError(err);
                        assert.ok(info.qr.length > 0, 'QR code made');
                        assert.match(info.secretForApp, /^[A-Z2-7]+$/);
                        assert.deepEqual(
                            base32Decode(info.secretForApp),
                            Buffer.from(info.secret, 'ascii')
                        );
                        done();
                    }
                );
            });
        }
    });

    describe('simulated app', () => {
        const secret = 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFi'; //  32 base64-ish chars, as stored

        it('rfc6238_TOTP: an app given the URI makes codes the board accepts', () => {
            const otp = otpMod.otpFromType('rfc6238_TOTP');
            const uri = uriOf('rfc6238_TOTP', secret);
            assert.ok(uri.startsWith('otpauth://totp/Test%20BBS:some%20user?'));
            const q = paramsOf(uri);
            assert.equal(q.get('algorithm'), 'SHA256');
            assert.equal(q.get('digits'), '6');
            assert.equal(q.get('period'), '30');
            assert.equal(q.get('issuer'), 'Test BBS');

            const key = base32Decode(q.get('secret'));
            assert.deepEqual(key, Buffer.from(secret, 'ascii'));

            const nowSeconds = Math.floor(Date.now() / 1000);
            const code = appCode(key, Math.floor(nowSeconds / 30));
            assert.equal(code, otp.generate(secret));
            assert.ok(
                null !== otpMod.totpTimeStepOf(otp, code, secret),
                'the board verifies the app code'
            );
        });

        it('rfc4266_HOTP: an app given the URI makes codes the board accepts', () => {
            const otp = otpMod.otpFromType('rfc4266_HOTP');
            const uri = uriOf('rfc4266_HOTP', secret, 0);
            assert.ok(uri.startsWith('otpauth://hotp/Test%20BBS:some%20user?'));
            const q = paramsOf(uri);
            assert.equal(q.get('algorithm'), 'SHA256');
            assert.equal(q.get('counter'), '0');
            assert.equal(q.get('period'), null);

            const key = base32Decode(q.get('secret'));
            assert.deepEqual(key, Buffer.from(secret, 'ascii'));

            for (const counter of [0, 3, 10]) {
                const code = appCode(key, counter);
                assert.equal(otpMod.hotpCounterOf(otp, code, secret, 0), counter);
            }
        });

        it('rfc4266_HOTP: carries the counter the board expects next', () => {
            assert.equal(paramsOf(uriOf('rfc4266_HOTP', secret, 7)).get('counter'), '7');
        });

        it('a short secret is padded as the board pads it, and the app gets those bytes', () => {
            const short = 'shortsecret';
            const otp = otpMod.otpFromType('rfc6238_TOTP');
            const key = base32Decode(
                paramsOf(uriOf('rfc6238_TOTP', short)).get('secret')
            );
            const code = appCode(key, Math.floor(Date.now() / 30000));
            assert.equal(code, otp.generate(short));
        });

        it('escapes the issuer and account in the label and the issuer parameter', () => {
            const otp = otpMod.otpFromType('rfc6238_TOTP');
            const uri = otpMod.otpauthUri(otp, 'a:b&c', 'My BBS: #1', secret);
            assert.ok(uri.startsWith('otpauth://totp/My%20BBS%3A%20%231:a%3Ab%26c?'));
            assert.equal(paramsOf(uri).get('issuer'), 'My BBS: #1');
        });
    });

    describe('googleAuth is unchanged', () => {
        it('uses authenticator.keyuri() and the secret as is', () => {
            const otp = otpMod.otpFromType('googleAuth');
            const secret = otp.generateSecret();
            assert.equal(
                otpMod.otpauthUri(otp, 'some user', 'Test BBS', secret),
                otp.keyuri('some user', 'Test BBS', secret)
            );
            assert.equal(otpMod.secretForApp(otp, secret), secret);
        });
    });

    describe('an enrollment made before the change', () => {
        it('still verifies: the stored secret is used as before', () => {
            //  a code made the way the board made it before: secret as ASCII bytes
            const stored = 'oldEnrollmentSecret0123456789AbC';
            const hotp = otpMod.otpFromType('rfc4266_HOTP');
            const key = Buffer.from(stored, 'ascii');
            assert.equal(hotp.generate(stored, 4), appCode(key, 4));
            assert.equal(otpMod.hotpCounterOf(hotp, appCode(key, 4), stored, 2), 4);

            const totp = otpMod.otpFromType('rfc6238_TOTP');
            const code = appCode(key, Math.floor(Date.now() / 30000));
            assert.ok(null !== otpMod.totpTimeStepOf(totp, code, stored));
        });
    });
});
