'use strict';

//
//  Golden vectors for core/user_2fa_otp.js: fixed secrets and times in, the
//  exact codes, app secrets and otpauth:// URIs out, as the board has made
//  and accepted them since enrollments began. An authenticator already set
//  up makes these codes; the board must go on accepting exactly them, and
//  nothing more, whatever one-time password library is underneath. Never
//  change a value here to make a test pass.
//
//  Codes for the RFC test keys match RFC 4226 / RFC 6238 Appendix B (the
//  low six digits): 287082 (SHA-1, T=59), 119246 (SHA-256, T=59), and so on.
//

const { strict: assert } = require('assert');
const crypto = require('crypto');

//  the time the module sees, through Date.now()
const realNow = Date.now;
function atMs(ms, fn) {
    Date.now = () => ms;
    try {
        return fn();
    } finally {
        Date.now = realNow;
    }
}
//  a quarter second in, so nothing rests on a whole second
const at = (seconds, fn) => atMs(seconds * 1000 + 250, fn);

const Times = [59, 1111111109, 1111111111, 1234567890, 2000000000, 1797120017];

//  base32 secrets, as googleAuth stores them (20 bytes, 32 characters, made
//  by the board; the others are what other secrets look like)
const GoogleAuth = {
    //  10 bytes
    JBSWY3DPEHPK3PXP: {
        codes: {
            59: '996554',
            1111111109: '071271',
            1111111111: '358462',
            1234567890: '742275',
            1797120017: '590881',
            2000000000: '890699',
        },
    },
    //  the RFC 6238 SHA-1 key, '12345678901234567890'
    GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ: {
        codes: {
            59: '287082',
            1111111109: '081804',
            1111111111: '050471',
            1234567890: '005924',
            1797120017: '683450',
            2000000000: '279037',
        },
    },
    //  20 base64 characters, as the board makes them
    KNAXI5LSMRQXSMRSMVVGQ5LOOJ2W4ZDF: {
        codes: {
            59: '414761',
            1111111109: '077399',
            1111111111: '057102',
            1234567890: '828827',
            1797120017: '600627',
            2000000000: '570052',
        },
    },
    //  lower case reads as upper case
    gezdgnbvgy3tqojqgezdgnbvgy3tqojq: {
        codes: {
            59: '287082',
            1111111109: '081804',
            1111111111: '050471',
            1234567890: '005924',
            1797120017: '683450',
            2000000000: '279037',
        },
    },
    //  '=' padding is the end of the secret
    'JBSWY3DPEHPK3PXP====': {
        codes: {
            59: '996554',
            1111111109: '071271',
            1111111111: '358462',
            1234567890: '742275',
            1797120017: '590881',
            2000000000: '890699',
        },
    },
    //  an odd length: the bits that make no whole byte are dropped
    JBSWY3DPEHPK3PX: {
        codes: {
            59: '168059',
            1111111109: '393783',
            1111111111: '691038',
            1234567890: '865301',
            1797120017: '297574',
            2000000000: '559346',
        },
    },
    //  9 bytes, padded; 10 bytes ('abcdefghij'), not
    MFRGGZDFMZTWQ2I: {
        codes: {
            59: '404053',
            1111111109: '559505',
            1111111111: '123553',
            1234567890: '413990',
            1797120017: '812920',
            2000000000: '460789',
        },
    },
    MFRGGZDFMZTWQ2LK: {
        codes: {
            59: '765705',
            1111111109: '319116',
            1111111111: '100631',
            1234567890: '434900',
            1797120017: '681107',
            2000000000: '443123',
        },
    },
    //  one character: no whole byte, so an empty key
    A: {
        codes: {
            59: '812658',
            1111111109: '743009',
            1111111111: '762433',
            1234567890: '712049',
            1797120017: '219849',
            2000000000: '543824',
        },
    },
    //  6 bytes ('foobar'): padded as the board always has
    MZXW6YTBOI: {
        codes: {
            59: '668466',
            1111111109: '189896',
            1111111111: '689918',
            1234567890: '986280',
            1797120017: '113913',
            2000000000: '352939',
        },
    },
};

//  rfc6238_TOTP: the stored text used as ASCII bytes, padded for SHA-256
const Totp = {
    //  the RFC 6238 SHA-256 key: 32 bytes, used as is
    '12345678901234567890123456789012': {
        app: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA',
        codes: {
            59: '119246',
            1111111109: '084774',
            1111111111: '062674',
            1234567890: '819424',
            1797120017: '634258',
            2000000000: '698825',
        },
    },
    //  32 base64 characters, as the board makes them
    Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFi: {
        app: 'LJWTS5SZNVDHSWLNIY3GGWCWGRGVISL2JZCFKMSOPJTTKTKHIZUQ',
        codes: {
            59: '755560',
            1111111109: '657775',
            1111111111: '027986',
            1234567890: '068438',
            1797120017: '843888',
            2000000000: '232381',
        },
    },
    //  11 bytes, repeated out to 32
    shortsecret: {
        app: 'ONUG64TUONSWG4TFORZWQ33SORZWKY3SMV2HG2DPOJ2HGZLDOJSQ',
        codes: {
            59: '603704',
            1111111109: '019670',
            1111111111: '974776',
            1234567890: '468581',
            1797120017: '826439',
            2000000000: '485435',
        },
    },
    //  1 byte: repeated 31 times, so 31 bytes
    x: {
        app: 'PB4HQ6DYPB4HQ6DYPB4HQ6DYPB4HQ6DYPB4HQ6DYPB4HQ6DYPA',
        codes: {
            59: '710819',
            1111111109: '761699',
            1111111111: '730626',
            1234567890: '852749',
            1797120017: '586200',
            2000000000: '721836',
        },
    },
    //  31 bytes: repeated once, so still 31 bytes
    '0123456789012345678901234567890': {
        app: 'GAYTEMZUGU3DOOBZGAYTEMZUGU3DOOBZGAYTEMZUGU3DOOBZGA',
        codes: {
            59: '431945',
            1111111109: '996065',
            1111111111: '001342',
            1234567890: '510251',
            1797120017: '368618',
            2000000000: '774282',
        },
    },
    //  40 bytes: longer than 32, used as is
    'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/Qq': {
        app: 'IFREGZCFMZDWQSLKJNWE23SPOBIXEU3UKV3FO6CZPIYDCMRTGQ2TMNZYHEVS6ULR',
        codes: {
            59: '028047',
            1111111109: '441615',
            1111111111: '436434',
            1234567890: '580390',
            1797120017: '401591',
            2000000000: '704421',
        },
    },
};

//  rfc4266_HOTP: the stored text used as ASCII bytes, never padded; codes
//  for counters 0 through 12
const Hotp = {
    Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFi: {
        app: 'LJWTS5SZNVDHSWLNIY3GGWCWGRGVISL2JZCFKMSOPJTTKTKHIZUQ',
        codes: [
            '460173',
            '755560',
            '084605',
            '900451',
            '824053',
            '621278',
            '387045',
            '649600',
            '873040',
            '300234',
            '524212',
            '226347',
            '096326',
        ],
    },
    //  the RFC 4226 key, here with SHA-256
    '12345678901234567890': {
        app: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
        codes: [
            '875740',
            '247374',
            '254785',
            '496144',
            '480556',
            '697997',
            '191609',
            '579288',
            '895912',
            '184989',
            '586609',
            '771515',
            '360470',
        ],
    },
    //  11 bytes
    shortsecret: {
        app: 'ONUG64TUONSWG4TFOQ',
        codes: [
            '829827',
            '865186',
            '196056',
            '686078',
            '297849',
            '699235',
            '235331',
            '980166',
            '602999',
            '738070',
            '615909',
            '385212',
            '718180',
        ],
    },
};

const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');

describe('2FA OTP golden vectors', () => {
    let otpMod;
    let Config;
    let getBefore;

    //  createQRCode() reads the board name: a config of this test's own,
    //  and the module loaded again so it takes it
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
        Date.now = realNow;
        Config.get = getBefore;
        delete require.cache[require.resolve('../core/user_2fa_otp.js')];
    });

    const step = seconds => Math.floor(seconds / 30);

    describe('googleAuth (base32, SHA-1, 30 seconds, 6 digits)', () => {
        for (const [secret, v] of Object.entries(GoogleAuth)) {
            it(`${secret}: makes and accepts the same codes`, () => {
                const otp = otpMod.otpFromType('googleAuth');
                for (const t of Times) {
                    assert.equal(
                        at(t, () => otp.generate(secret)),
                        v.codes[t],
                        `code at ${t}`
                    );
                    assert.equal(
                        at(t, () => otpMod.totpTimeStepOf(otp, v.codes[t], secret)),
                        step(t),
                        `accepted at ${t}`
                    );
                }
            });

            it(`${secret}: the app gets the secret as is, in the same URI`, () => {
                const otp = otpMod.otpFromType('googleAuth');
                assert.equal(otpMod.secretForApp(otp, secret), secret);
                assert.equal(
                    otpMod.otpauthUri(otp, 'some user', 'Test BBS', secret),
                    `otpauth://totp/Test%20BBS:some%20user?secret=${secret}&issuer=Test%20BBS`
                );
            });
        }

        it('keyuri escapes the account and the issuer', () => {
            const otp = otpMod.otpFromType('googleAuth');
            assert.equal(
                otpMod.otpauthUri(
                    otp,
                    'a:b&c d',
                    'My BBS: #1',
                    'KNAXI5LSMRQXSMRSMVVGQ5LOOJ2W4ZDF'
                ),
                'otpauth://totp/My%20BBS%3A%20%231:a%3Ab%26c%20d?secret=KNAXI5LSMRQXSMRSMVVGQ5LOOJ2W4ZDF&issuer=My%20BBS%3A%20%231'
            );
        });
    });

    describe('rfc6238_TOTP (ASCII bytes padded to 32, SHA-256, 30 seconds)', () => {
        for (const [secret, v] of Object.entries(Totp)) {
            it(`${secret}: makes and accepts the same codes`, () => {
                const otp = otpMod.otpFromType('rfc6238_TOTP');
                for (const t of Times) {
                    assert.equal(
                        at(t, () => otp.generate(secret)),
                        v.codes[t],
                        `code at ${t}`
                    );
                    assert.equal(
                        at(t, () => otpMod.totpTimeStepOf(otp, v.codes[t], secret)),
                        step(t),
                        `accepted at ${t}`
                    );
                }
            });

            it(`${secret}: the app gets the padded key bytes in base32`, () => {
                const otp = otpMod.otpFromType('rfc6238_TOTP');
                assert.equal(otpMod.secretForApp(otp, secret), v.app);
                assert.equal(
                    otpMod.otpauthUri(otp, 'some user', 'Test BBS', secret),
                    `otpauth://totp/some%20user?secret=${v.app}&issuer=Test%20BBS&algorithm=SHA256`
                );
            });
        }

        it('escapes the account and the issuer, and leaves the label without the issuer', () => {
            const otp = otpMod.otpFromType('rfc6238_TOTP');
            assert.equal(
                otpMod.otpauthUri(otp, 'a:b&c d', 'My BBS: #1', 'shortsecret'),
                `otpauth://totp/a%3Ab%26c%20d?secret=${Totp.shortsecret.app}&issuer=My%20BBS%3A%20%231&algorithm=SHA256`
            );
        });
    });

    describe('time-based acceptance window (the current 30 seconds only)', () => {
        //  1111111110 starts a time step; 1111111109 ends the one before
        const cases = [
            ['googleAuth', 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', GoogleAuth],
            ['rfc6238_TOTP', 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFi', Totp],
            ['rfc6238_TOTP', 'shortsecret', Totp],
        ];
        for (const [type, secret, table] of cases) {
            it(`${type} ${secret}: a code is good for its own step, not the one before or after`, () => {
                const otp = otpMod.otpFromType(type);
                const code = table[secret].codes[1111111111];
                const earlier = table[secret].codes[1111111109];
                const stepOf = (ms, c) =>
                    atMs(ms, () => otpMod.totpTimeStepOf(otp, c, secret));

                assert.equal(stepOf(1111111110000, code), 37037037);
                assert.equal(stepOf(1111111139999, code), 37037037);
                assert.equal(stepOf(1111111109999, code), null, 'before its step');
                assert.equal(stepOf(1111111140000, code), null, 'after its step');

                assert.equal(stepOf(1111111109999, earlier), 37037036);
                assert.equal(stepOf(1111111110000, earlier), null, 'a step late');
                assert.equal(stepOf(1111111080000, earlier), 37037036);
                assert.equal(stepOf(1111111079999, earlier), null, 'a step early');
            });

            it(`${type} ${secret}: only the six digits themselves`, () => {
                const otp = otpMod.otpFromType(type);
                const code = table[secret].codes[1111111111];
                const stepOf = c =>
                    at(1111111111, () => otpMod.totpTimeStepOf(otp, c, secret));
                assert.equal(stepOf(code), 37037037);
                for (const bad of [
                    ` ${code}`,
                    `${code} `,
                    `${code}0`,
                    code.slice(1),
                    `${code}.0`,
                    `${code.slice(0, 3)} ${code.slice(3)}`,
                    '',
                    'abcdef',
                    String((parseInt(code, 10) + 1) % 1000000).padStart(6, '0'),
                ]) {
                    assert.equal(stepOf(bad), null, `'${bad}'`);
                }
            });
        }

        it('a code given as a number is its digits', () => {
            const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
            const otp = otpMod.otpFromType('googleAuth');
            at(59, () => {
                assert.equal(otpMod.totpTimeStepOf(otp, 287082, secret), 1);
            });
            //  a leading zero lost is a code too short
            at(1234567890, () => {
                assert.equal(otpMod.totpTimeStepOf(otp, 5924, secret), null);
                assert.equal(
                    otpMod.totpTimeStepOf(otp, '005924', secret),
                    step(1234567890)
                );
            });
        });

        it('no code is accepted for an empty secret, or a googleAuth one that is not base32', () => {
            for (const type of ['googleAuth', 'rfc6238_TOTP', 'rfc4266_HOTP']) {
                const otp = otpMod.otpFromType(type);
                assert.throws(() => otp.generate('', 0));
                //  the code an all-zero key makes
                const zeroKey = at(59, () =>
                    otpMod.otpFromType('googleAuth').generate('A')
                );
                at(59, () => {
                    assert.equal(otpMod.totpTimeStepOf(otp, zeroKey, ''), null, type);
                    assert.equal(otpMod.hotpCounterOf(otp, zeroKey, '', 0), null, type);
                });
            }
            const otp = otpMod.otpFromType('googleAuth');
            for (const secret of ['AB CD', 'CB--', '0u', 'JBSWY3DPEHPK3PX1']) {
                assert.throws(() => otp.generate(secret), secret);
                at(59, () => {
                    assert.equal(otpMod.totpTimeStepOf(otp, '000000', secret), null);
                });
            }
        });

        it('a code for one type is not accepted by another', () => {
            const secret = 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFi';
            const totpCode = Totp[secret].codes[1111111111];
            const hotp = otpMod.otpFromType('rfc4266_HOTP');
            const totp = otpMod.otpFromType('rfc6238_TOTP');
            at(1111111111, () => {
                //  a counter-based code has no time step, a time-based no counter
                assert.equal(otpMod.totpTimeStepOf(hotp, totpCode, secret), null);
                assert.equal(otpMod.hotpCounterOf(totp, totpCode, secret, 0), null);
            });
        });
    });

    describe('rfc4266_HOTP (ASCII bytes, SHA-256, counter)', () => {
        for (const [secret, v] of Object.entries(Hotp)) {
            it(`${secret}: makes the same codes for counters 0 through 12`, () => {
                const otp = otpMod.otpFromType('rfc4266_HOTP');
                v.codes.forEach((code, counter) => {
                    assert.equal(
                        otp.generate(secret, counter),
                        code,
                        `counter ${counter}`
                    );
                });
            });

            it(`${secret}: finds the counter within 10 after the next expected`, () => {
                const otp = otpMod.otpFromType('rfc4266_HOTP');
                const counterOf = (counter, next) =>
                    otpMod.hotpCounterOf(otp, v.codes[counter], secret, next);

                assert.equal(otpMod.HotpLookAhead, 10);
                for (let counter = 0; counter <= 10; ++counter) {
                    assert.equal(
                        counterOf(counter, 0),
                        counter,
                        `counter ${counter} from 0`
                    );
                }
                assert.equal(counterOf(11, 0), null, 'one past the look-ahead');
                assert.equal(counterOf(12, 0), null, 'two past the look-ahead');
                assert.equal(counterOf(12, 2), 12, 'the edge of the look-ahead from 2');
                assert.equal(counterOf(2, 2), 2, 'the next expected');
                assert.equal(counterOf(1, 2), null, 'behind the next expected');
                assert.equal(counterOf(0, 2), null, 'well behind');
                assert.equal(counterOf(5, 12), null, 'behind, used or skipped');
                assert.equal(counterOf(12, 12), 12);
                //  the counter is a number, however the next one was given
                assert.strictEqual(counterOf(3, '0'), 3);
                assert.equal(counterOf(3, -1), null, 'no counter is negative');
                assert.equal(counterOf(3, 'x'), null);
            });

            it(`${secret}: only the six digits themselves`, () => {
                const otp = otpMod.otpFromType('rfc4266_HOTP');
                const code = v.codes[3];
                assert.equal(otpMod.hotpCounterOf(otp, code, secret, 0), 3);
                for (const bad of [
                    ` ${code}`,
                    `${code} `,
                    `${code}0`,
                    code.slice(1),
                    '',
                ]) {
                    assert.equal(
                        otpMod.hotpCounterOf(otp, bad, secret, 0),
                        null,
                        `'${bad}'`
                    );
                }
            });

            it(`${secret}: the app gets the key bytes in base32, and the counter`, () => {
                const otp = otpMod.otpFromType('rfc4266_HOTP');
                assert.equal(otpMod.secretForApp(otp, secret), v.app);
                const uri = c =>
                    `otpauth://hotp/some%20user?secret=${v.app}&issuer=Test%20BBS&algorithm=SHA256&counter=${c}`;
                assert.equal(
                    otpMod.otpauthUri(otp, 'some user', 'Test BBS', secret, 0),
                    uri(0)
                );
                assert.equal(
                    otpMod.otpauthUri(otp, 'some user', 'Test BBS', secret, 7),
                    uri(7)
                );
                assert.equal(
                    otpMod.otpauthUri(otp, 'some user', 'Test BBS', secret),
                    uri(0)
                );
            });
        }
    });

    describe('QR codes', () => {
        //  a hash of the terminal QR code: any change to the URI changes it
        it('are drawn the same', () => {
            const secret = 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFi';
            assert.equal(
                sha256(
                    otpMod.createQRCode(
                        otpMod.otpFromType('rfc6238_TOTP'),
                        { username: 'bob' },
                        secret
                    )
                ),
                '8ffbe5dc6485dac72125ef374f33c0279bf7584afed4713d6dfdd9f6f603274a'
            );
            assert.equal(
                sha256(
                    otpMod.createQRCode(
                        otpMod.otpFromType('rfc4266_HOTP'),
                        { username: 'bob', counter: 5 },
                        secret
                    )
                ),
                'b58b0eba3fc40fe9f8b3b7305e0a2c607e74aafb507aefc41e61ff0d956c14c8'
            );
            assert.equal(
                sha256(
                    otpMod.createQRCode(
                        otpMod.otpFromType('googleAuth'),
                        { username: 'bob' },
                        'KNAXI5LSMRQXSMRSMVVGQ5LOOJ2W4ZDF'
                    )
                ),
                'c0beec82806fb8a5278086ec295b2c604a42c4c0e6ee7e4e1582e6b2a46f40b5'
            );
        });
    });

    describe('new secrets', () => {
        const Base64ish = /^[A-Za-z0-9+/]+$/;
        const base32Decode = str => {
            const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
            let bits = 0;
            let value = 0;
            const out = [];
            for (const c of str) {
                value = (value << 5) | alphabet.indexOf(c);
                bits += 5;
                if (bits >= 8) {
                    out.push((value >>> (bits - 8)) & 0xff);
                    bits -= 8;
                    value &= (1 << bits) - 1;
                }
            }
            return Buffer.from(out);
        };
        const prepare = type =>
            new Promise((resolve, reject) =>
                otpMod.prepareOTP(type, { username: 'bob' }, (err, info) =>
                    err ? reject(err) : resolve(info)
                )
            );

        it('googleAuth: 32 base32 characters, 20 base64 characters as bytes', async () => {
            for (let i = 0; i < 20; ++i) {
                const info = await prepare('googleAuth');
                assert.match(info.secret, /^[A-Z2-7]{32}$/);
                const bytes = base32Decode(info.secret);
                assert.equal(bytes.length, 20);
                assert.match(bytes.toString('ascii'), Base64ish);
                assert.equal(info.secretForApp, info.secret);
                assert.ok(info.qr.length > 0);
            }
        });

        for (const type of ['rfc6238_TOTP', 'rfc4266_HOTP']) {
            it(`${type}: 32 base64 characters, the app given their bytes`, async () => {
                for (let i = 0; i < 20; ++i) {
                    const info = await prepare(type);
                    assert.match(info.secret, /^[A-Za-z0-9+/]{32}$/);
                    assert.equal(
                        info.secretForApp,
                        otpMod.base32Encode(Buffer.from(info.secret, 'ascii'))
                    );
                    assert.ok(info.qr.length > 0);
                }
            });
        }

        it('and the codes for them are accepted', async () => {
            for (const type of ['googleAuth', 'rfc6238_TOTP']) {
                const { secret } = await prepare(type);
                const otp = otpMod.otpFromType(type);
                at(1797120017, () => {
                    assert.equal(
                        otpMod.totpTimeStepOf(otp, otp.generate(secret), secret),
                        step(1797120017)
                    );
                });
            }
            const { secret } = await prepare('rfc4266_HOTP');
            const otp = otpMod.otpFromType('rfc4266_HOTP');
            assert.equal(
                otpMod.hotpCounterOf(otp, otp.generate(secret, 4), secret, 0),
                4
            );
        });
    });
});
