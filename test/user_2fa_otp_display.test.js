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

//
//  Reads a QR code drawn with half-block characters (createASCII) back into
//  its text, as a phone's camera would: light blocks on a dark terminal
//
function decodeTerminalQR(text) {
    const jsQR = require('jsqr');
    const lines = text.split(/\r?\n/);
    const cols = Math.max(...lines.map(l => [...l].length));
    const scale = 4; //  pixels a module
    const pad = 4; //  modules of dark terminal around it
    const width = (cols + pad * 2) * scale;
    const height = (lines.length * 2 + pad * 2) * scale;
    const px = new Uint8ClampedArray(width * height * 4);
    for (let i = 3; i < px.length; i += 4) {
        px[i] = 255;
    }
    const module = (x, y, light) => {
        if (!light) {
            return;
        }
        for (let dy = 0; dy < scale; dy++) {
            for (let dx = 0; dx < scale; dx++) {
                const i = (((y + pad) * scale + dy) * width + (x + pad) * scale + dx) * 4;
                px[i] = px[i + 1] = px[i + 2] = 255;
            }
        }
    };
    lines.forEach((line, row) =>
        [...line].forEach((ch, col) => {
            module(col, row * 2, '\u2588' === ch || '\u2580' === ch);
            module(col, row * 2 + 1, '\u2588' === ch || '\u2584' === ch);
        })
    );
    const read = jsQR(px, width, height, { inversionAttempts: 'attemptBoth' });
    return read ? read.data : null;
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
            assert.ok(uri.startsWith('otpauth://totp/some%20user?'));
            const q = paramsOf(uri);
            assert.equal(q.get('algorithm'), 'SHA256');
            //  the defaults (6 digits, 30 seconds) are left to the app: a
            //  shorter URI, a smaller QR code
            assert.equal(q.get('digits'), null);
            assert.equal(q.get('period'), null);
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
            assert.ok(uri.startsWith('otpauth://hotp/some%20user?'));
            const q = paramsOf(uri);
            assert.equal(q.get('algorithm'), 'SHA256');
            assert.equal(q.get('counter'), '0');
            assert.equal(q.get('digits'), null);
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

        it('escapes the account in the label and the issuer parameter', () => {
            const otp = otpMod.otpFromType('rfc6238_TOTP');
            const uri = otpMod.otpauthUri(otp, 'a:b&c', 'My BBS: #1', secret);
            assert.ok(uri.startsWith('otpauth://totp/a%3Ab%26c?'));
            assert.equal(paramsOf(uri).get('issuer'), 'My BBS: #1');
        });

        it('gives digits and period when they are not the defaults', () => {
            const otp = otpMod.otpFromType('rfc6238_TOTP');
            const optionsAll = Object.assign({}, otp.optionsAll, { digits: 8, step: 60 });
            const q = paramsOf(
                otpMod.otpauthUri(
                    Object.create(otp, { optionsAll: { value: optionsAll } }),
                    'u',
                    'B',
                    secret
                )
            );
            assert.equal(q.get('digits'), '8');
            assert.equal(q.get('period'), '60');
        });

        it('puts the base32 secret in its own alphanumeric QR segment', () => {
            const added = [];
            //  capture what goes in, without changing the library
            require('qrcode-generator');
            const mod = require.cache[require.resolve('qrcode-generator')];
            const orig = mod.exports;
            mod.exports = function (...args) {
                const q = orig(...args);
                const addData = q.addData;
                q.addData = (data, mode) => {
                    added.push([data, mode]);
                    return addData.call(q, data, mode);
                };
                return q;
            };
            try {
                delete require.cache[require.resolve('../core/user_2fa_otp.js')];
                const fresh = require('../core/user_2fa_otp.js');
                const otp = fresh.otpFromType('rfc4266_HOTP');
                const qr = fresh.createQRCode(otp, { username: 'u', counter: 3 }, secret);
                assert.ok(qr, 'a QR code was made');
                const app = fresh.secretForApp(otp, secret);
                assert.deepEqual(
                    added.map(([, mode]) => mode),
                    [undefined, 'Alphanumeric', undefined]
                );
                assert.equal(added[1][0], app);
                assert.equal(
                    added.map(([data]) => data).join(''),
                    fresh.otpauthUri(otp, 'u', 'Test BBS', secret, 3)
                );
            } finally {
                mod.exports = orig;
            }
        });
    });

    describe('the QR code reads back as the URI', () => {
        //  long and short names, as the code grows with them
        const boards = ['X', 'Test BBS', 'A Thirty Character Board Name!'];
        const users = ['bob', 'sixteen_chars_xx'];
        for (const type of ['rfc6238_TOTP', 'rfc4266_HOTP', 'googleAuth']) {
            it(`${type}: a scanner reads exactly the otpauth:// URI`, () => {
                const Config = require('../core/config.js');
                const conf = Config.get();
                const otp = otpMod.otpFromType(type);
                const secret =
                    'googleAuth' === type
                        ? otp.generateSecret()
                        : 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFi';
                for (const boardName of boards) {
                    conf.general.boardName = boardName;
                    for (const username of users) {
                        const qr = otpMod.createQRCode(
                            otp,
                            { username, qrType: 'ascii', counter: 4242 },
                            secret
                        );
                        assert.ok(qr, `a QR code for ${boardName} / ${username}`);
                        assert.equal(
                            decodeTerminalQR(qr),
                            otpMod.otpauthUri(otp, username, boardName, secret, 4242),
                            `${boardName} / ${username}`
                        );
                    }
                }
            });
        }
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

    describe('the 2FA screen in the BBS', () => {
        const UserProps = require('../core/user_property.js');
        const secret = 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFi';

        //  the module, loaded again after this test's core/user_2fa_otp.js
        let ConfigModule;
        beforeEach(() => {
            delete require.cache[require.resolve('../core/user_2fa_otp_config.js')];
            ConfigModule = require('../core/user_2fa_otp_config.js').getModule;
        });
        afterEach(() => {
            delete require.cache[require.resolve('../core/user_2fa_otp_config.js')];
        });

        //  what a menu shows: the module's own methods on a stand-in instance
        function show(method, otpType, termHeight, counter) {
            const props = {
                [UserProps.AuthFactor2OTP]: otpType,
                [UserProps.AuthFactor2OTPSecret]: secret,
                [UserProps.AuthFactor2OTPCounter]: counter,
            };
            const mod = Object.create(ConfigModule.prototype);
            mod.config = {};
            mod.client = {
                user: { username: 'some user', getProperty: p => props[p] },
                term: { termHeight },
            };
            let shown;
            mod.displayDetails = (details, cb) => {
                shown = details;
                return cb(null);
            };
            mod[method](() => {});
            return shown;
        }

        const qrRows = shown => shown.split('\r\n').length;
        const tooTall = /too tall for your terminal/;

        for (const type of ['rfc6238_TOTP', 'rfc4266_HOTP', 'googleAuth']) {
            it(`${type}: shows the QR code when it fits, the pause prompt too`, () => {
                const shown = show('showQRCode', type, 25, '0');
                assert.doesNotMatch(shown, tooTall);
                assert.match(shown, /[\u2580\u2584\u2588]/);
                assert.ok(qrRows(shown) + 1 <= 25, `${qrRows(shown)} rows`);
            });
        }

        it('shows the secret instead when the QR code would not fit', () => {
            const shown = show('showQRCode', 'rfc6238_TOTP', 20, '0');
            assert.match(shown, tooTall);
            assert.doesNotMatch(shown, /[\u2580\u2584\u2588]/);
            const otp = otpMod.otpFromType('rfc6238_TOTP');
            assert.ok(shown.includes(otpMod.secretForApp(otp, secret)));
        });

        it('HOTP: the secret comes with the counter to start from', () => {
            const shown = show('showQRCode', 'rfc4266_HOTP', 20, '7');
            assert.match(shown, tooTall);
            assert.match(shown, /Counter: 7$/);
            assert.match(show('showSecret', 'rfc4266_HOTP', 25, '7'), /Counter: 7$/);
            assert.doesNotMatch(show('showSecret', 'rfc6238_TOTP', 25, '7'), /Counter/);
        });

        it('an unknown terminal height still gets the QR code', () => {
            assert.doesNotMatch(
                show('showQRCode', 'rfc6238_TOTP', undefined, '0'),
                tooTall
            );
            assert.doesNotMatch(show('showQRCode', 'rfc6238_TOTP', 0, '0'), tooTall);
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
