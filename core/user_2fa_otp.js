/* jslint node: true */
'use strict';

//  ENiGMA½
const UserProps = require('./user_property.js');
const { Errors, ErrorReasons } = require('./enig_error.js');
const User = require('./user.js');
const {
    completeLogin,
    dropSupersededUser,
    transformFactor2Error,
} = require('./user_login.js');
const Config = require('./config.js').get;

//  deps
const _ = require('lodash');
const crypto = require('crypto');
const qrGen = require('qrcode-generator');

exports.prepareOTP = prepareOTP;
exports.createBackupCodes = createBackupCodes;
exports.createQRCode = createQRCode;
exports.base32Encode = base32Encode;
exports.secretForApp = secretForApp;
exports.otpauthUri = otpauthUri;
exports.otpFromType = otpFromType;
exports.loginFactor2_OTP = loginFactor2_OTP;
exports.verifyFactor2_OTP = verifyFactor2_OTP;
exports.totpTimeStepOf = totpTimeStepOf;
exports.hotpCounterOf = hotpCounterOf;

const OTPTypes = (exports.OTPTypes = {
    RFC6238_TOTP: 'rfc6238_TOTP', //  Time-Based, SHA-256
    RFC4266_HOTP: 'rfc4266_HOTP', //  HMAC-Based (counter), SHA-256
    GoogleAuthenticator: 'googleAuth', //  Google Authenticator is basically TOTP + quirks
});

const Base32Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

//  logged when it is up (this module can load before it)
function logWarn(obj, msg) {
    const log = require('./logger.js').log;
    if (log) {
        log.warn(obj, msg);
    }
}

//
//  otplib 13, loaded on first use: modules that only need OTPTypes (config
//  checks, oputil) load this one without it. Its TOTP and HOTP packages,
//  with Node.js's own crypto (@otplib/plugin-crypto-node), as the board
//  used with otplib 11. Not the 'otplib' package: it loads ES modules
//  (@noble/hashes, @scure/base), which require() takes only from Node.js
//  22.12, and this board runs on any 22.
//
//  otplib refuses keys shorter than 16 bytes by default (RFC 4226's
//  recommendation). The board never has: a googleAuth secret of 16 base32
//  characters is 10 bytes, and an HOTP secret is its text as bytes. Every
//  secret an enrollment has must keep working, so any length is taken, as
//  it always was.
//
let otplib;
function otplibModule() {
    if (!otplib) {
        otplib = {
            totp: require('@otplib/totp'),
            hotp: require('@otplib/hotp'),
            crypto: require('@otplib/plugin-crypto-node').crypto,
            guardrails: require('@otplib/core').createGuardrails({
                MIN_SECRET_BYTES: 1,
                MAX_SECRET_BYTES: Number.MAX_SAFE_INTEGER,
            }),
        };
    }
    return otplib;
}

//
//  Each type known. The secret stored is text: base32 for googleAuth, used
//  as ASCII bytes for the others. Codes are 6 digits, and time-based ones
//  for 30 seconds: the defaults every app assumes.
//
const OTPSpecs = {
    //  a key shorter than the hash (32 bytes) is padded (see padKey())
    [OTPTypes.RFC6238_TOTP]: { algorithm: 'sha256', timeBased: true, padTo: 32 },
    //  never padded
    [OTPTypes.RFC4266_HOTP]: { algorithm: 'sha256', timeBased: false },
    //  SHA-1, a base32 secret; a key under 10 bytes is padded to 20
    [OTPTypes.GoogleAuthenticator]: {
        algorithm: 'sha1',
        timeBased: true,
        base32Secret: true,
        padTo: 20,
    },
};

//
//  The one-time password handling for |otpType|, or undefined for a type
//  that is not one of OTPTypes. The functions below take it; it has the
//  type's settings, and generate() for a code: generate(secret) for a
//  time-based type (now), generate(secret, counter) for HOTP.
//
function otpFromType(otpType) {
    if (
        'string' !== typeof otpType ||
        !Object.prototype.hasOwnProperty.call(OTPSpecs, otpType)
    ) {
        return;
    }

    try {
        otplibModule();
    } catch (e) {
        //  no OTP type works, so every 2FA login fails: say why
        logWarn({ error: e.message }, 'Failed to load the one-time password library');
        return;
    }

    const otp = Object.assign(
        { type: otpType, digits: 6, period: 30 },
        OTPSpecs[otpType]
    );
    otp.generate = (secret, counter) => generateCode(otp, secret, counter);
    otp.generateSecret = () => generateSecret(otp);
    return otp;
}

//
//  otplib 11's padding of a key shorter than |size| bytes, kept byte for
//  byte, as the apps enrolled were given these keys: the key repeated once
//  for each character it falls short by as text, then cut to |size| bytes.
//  |length| is that text's length: a character a byte for ASCII, two for
//  the hex that googleAuth keys were held in (so only a key under 10 bytes
//  is padded, to 20). So a 1 or 31 byte TOTP key comes out 31 bytes.
//
function padKey(key, size, length) {
    if (length >= size) {
        return key;
    }
    return Buffer.concat(new Array(size - length).fill(key)).subarray(0, size);
}

//
//  RFC 4648 base32 |str| to bytes, as otplib 11 read a googleAuth secret:
//  either case, up to any '=', bits that do not make a whole byte dropped.
//  Throws for a character that is not base32.
//
function base32Decode(str) {
    let bits = 0;
    let value = 0;
    const out = [];
    for (const c of str) {
        if ('=' === c) {
            break;
        }
        //  ASCII letters in either case; nothing else upper cased into one
        const idx = Base32Alphabet.indexOf(c >= 'a' && c <= 'z' ? c.toUpperCase() : c);
        if (idx < 0) {
            throw Errors.Invalid('Not a base32 secret');
        }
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

//  The HMAC key |secret| stands for, the bytes codes are made with
function keyOf(otp, secret) {
    if ('string' !== typeof secret || '' === secret) {
        throw Errors.Invalid('OTP secret is not text');
    }
    if (otp.base32Secret) {
        const key = base32Decode(secret);
        return otp.padTo ? padKey(key, otp.padTo, key.length * 2) : key;
    }
    const key = Buffer.from(secret, 'ascii');
    return otp.padTo ? padKey(key, otp.padTo, key.length) : key;
}

//
//  otplib's TOTP or HOTP package for |otp|, and the options its
//  generateSync() / verifySync() take for |secret|
//
function otplibFor(otp, secret) {
    let key = keyOf(otp, secret);
    if (0 === key.length) {
        //  (a googleAuth secret of one base32 character) otplib takes no
        //  empty key; HMAC pads a key with zero bytes, so this is the same
        key = Buffer.alloc(1);
    }
    const lib = otplibModule();
    const opts = {
        secret: new Uint8Array(key),
        algorithm: otp.algorithm,
        digits: otp.digits,
        crypto: lib.crypto,
        guardrails: lib.guardrails,
    };
    if (otp.timeBased) {
        opts.period = otp.period;
    }
    return { lib: otp.timeBased ? lib.totp : lib.hotp, opts };
}

//  The code for |secret| now (time-based), or for |counter| (HOTP)
function generateCode(otp, secret, counter) {
    const { lib, opts } = otplibFor(otp, secret);
    if (otp.timeBased) {
        opts.epoch = Math.floor(Date.now() / 1000);
    } else {
        opts.counter = counter;
    }
    return lib.generateSync(opts);
}

//
//  otplib's verifySync() of |token| for |secret|, with |options| (epoch,
//  counter, ...): its result if the code is right, else null. Synchronous,
//  so a caller can check and claim a code in one tick. Only the code's own
//  digits are taken, as ever (a number or anything else is taken as its
//  text); a secret that makes no key is no match.
//
function verifyCode(otp, token, secret, options) {
    const code = String(token);
    if (code.length !== otp.digits || !/^\d+$/.test(code)) {
        return null;
    }
    let key;
    try {
        key = otplibFor(otp, secret);
    } catch (e) {
        //  a secret that makes no key (not base32, empty): no code is its
        return null;
    }
    try {
        const result = key.lib.verifySync(
            Object.assign(key.opts, options, { token: code })
        );
        return result && result.valid ? result : null;
    } catch (e) {
        //  refused, but a fault here would refuse every code: say so
        logWarn({ error: e.message, otpType: otp.type }, 'OTP verification failed');
        return null;
    }
}

//
//  A new secret, as the board has always made them: for googleAuth, 20
//  random base64 characters as base32 (32 characters); for the others, 32
//  random base64 characters, used as bytes.
//
function generateSecret(otp) {
    if (otp.base32Secret) {
        return base32Encode(
            Buffer.from(crypto.randomBytes(20).toString('base64').slice(0, 20), 'ascii')
        );
    }
    return crypto.randomBytes(64).toString('base64').substr(0, 32);
}

function generateOTPBackupCode() {
    const consonants = 'bdfghjklmnprstvz'.split('');
    const vowels = 'aiou'.split('');

    const bits = [];
    const rng = crypto.randomBytes(4);

    for (let i = 0; i < rng.length / 2; ++i) {
        const n = rng.readUInt16BE(i * 2);

        const c1 = n & 0x0f;
        const v1 = (n >> 4) & 0x03;
        const c2 = (n >> 6) & 0x0f;
        const v2 = (n >> 10) & 0x03;
        const c3 = (n >> 12) & 0x0f;

        bits.push(
            [consonants[c1], vowels[v1], consonants[c2], vowels[v2], consonants[c3]].join(
                ''
            )
        );
    }

    return bits.join('-');
}

function createBackupCodes() {
    const codes = [...Array(6)].map(() => generateOTPBackupCode());
    return codes;
}

function validateAndConsumeBackupCode(user, token, cb) {
    try {
        //  none stored (or unreadable): no code matches
        let validCodes;
        try {
            validCodes = JSON.parse(
                user.getProperty(UserProps.AuthFactor2OTPBackupCodes) || '[]'
            );
        } catch (e) {
            validCodes = [];
        }
        if (!Array.isArray(validCodes)) {
            validCodes = [];
        }
        const matchingCode = validCodes.find(c => c === token);
        if (!matchingCode) {
            return cb(
                Errors.BadLogin('Invalid OTP value supplied', ErrorReasons.Invalid2FA)
            );
        }

        //  We're consuming a match - remove it from available backup codes
        validCodes = validCodes.filter(c => c !== matchingCode);
        validCodes = JSON.stringify(validCodes);
        user.persistProperty(UserProps.AuthFactor2OTPBackupCodes, validCodes, err => {
            return cb(err);
        });
    } catch (e) {
        return cb(e);
    }
}

//
//  The time step a time-based code (TOTP, Google Authenticator) was made
//  for, or null if it is not a code for this secret now. Read against one
//  fixed time, so the step found is the step checked. null as well for a
//  counter-based (HOTP) one, which has no time step.
//
function totpTimeStepOf(otp, token, secret) {
    if (!otp.timeBased) {
        return null;
    }
    //  the current time step only: no tolerance either way
    const result = verifyCode(otp, token, secret, {
        epoch: Math.floor(Date.now() / 1000),
        epochTolerance: 0,
    });
    return result ? result.timeStep : null;
}

//
//  How many counters past the next one expected a counter-based (HOTP) code
//  may be for. The authenticator moves its counter on every press, used or
//  not, so it runs ahead of the server; a code within this many is taken,
//  and the server catches up to it (RFC 4226 section 7.4). A code further
//  ahead is refused: resynchronize with a backup code and a new secret.
//
const HotpLookAhead = (exports.HotpLookAhead = 10);

//
//  The counter a counter-based (HOTP) code was made for, looking from
//  |next|, the next counter expected, through HotpLookAhead more; null if
//  it is not one of those. null as well for a time-based code.
//
function hotpCounterOf(otp, token, secret, next) {
    if (otp.timeBased) {
        return null;
    }
    const from = Number(next);
    if (!Number.isSafeInteger(from) || from < 0) {
        return null;
    }
    //  from |next| up, the first counter whose code it is
    const result = verifyCode(otp, token, secret, {
        counter: from,
        counterTolerance: [0, HotpLookAhead],
    });
    return result ? from + result.delta : null;
}

//
//  The latest time step a code can be accepted for now: the current one, as
//  no step ahead is (see totpTimeStepOf()).
//
function latestTotpTimeStep(otp) {
    return Math.floor(Date.now() / 1000 / otp.period);
}

//  RFC 4648 base32 of |buf|, upper case, without padding
function base32Encode(buf) {
    let bits = 0;
    let value = 0;
    let out = '';
    for (const byte of buf) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            out += Base32Alphabet[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
        value &= (1 << bits) - 1;
    }
    if (bits > 0) {
        out += Base32Alphabet[(value << (5 - bits)) & 31];
    }
    return out;
}

//
//  The secret as an authenticator app wants it typed in. googleAuth secrets
//  already are base32. The TOTP and HOTP secrets are random text that is
//  used as bytes, so they are written as the base32 of those very bytes: the
//  ones codes are made with, padded as they are (see keyOf()). Only for
//  display: the secret that is stored and checked is unchanged.
//
function secretForApp(otp, secret) {
    if (otp.base32Secret) {
        return secret;
    }
    return base32Encode(keyOf(otp, secret));
}

//
//  The otpauth:// URI for |secret| (Key Uri Format). |counter| is the next
//  counter expected, for HOTP.
//
//  googleAuth's is as it has always been: the issuer in the label as well,
//  nothing but the secret and the issuer as parameters.
//
//  For TOTP and HOTP it is kept short, as a longer URI means a taller QR
//  code and a terminal has few rows: the issuer goes in the issuer parameter
//  only (the label prefix is optional), and digits and period only when
//  they are not the defaults (6, 30) every app assumes. The algorithm is
//  always given, as it is not SHA-1.
//
//  Built here rather than with otplib's generateURI(), which writes neither
//  of these.
//
function otpauthUri(otp, username, issuer, secret, counter) {
    if (otp.base32Secret) {
        //  defaults for what is not given, as otplib 11's keyuri() had
        const service = encodeURIComponent(undefined === issuer ? 'service' : issuer);
        const account = encodeURIComponent(undefined === username ? 'user' : username);
        return `otpauth://totp/${service}:${account}?secret=${
            undefined === secret ? '' : secret
        }&issuer=${service}`;
    }

    const params = [
        `secret=${secretForApp(otp, secret)}`,
        `issuer=${encodeURIComponent(issuer)}`,
        `algorithm=${String(otp.algorithm).toUpperCase().replace('-', '')}`,
    ];
    if (6 !== otp.digits) {
        params.push(`digits=${otp.digits}`);
    }
    if (otp.timeBased) {
        if (30 !== otp.period) {
            params.push(`period=${otp.period}`);
        }
    } else {
        params.push(`counter=${parseInt(counter, 10) || 0}`);
    }
    return `otpauth://${otp.timeBased ? 'totp' : 'hotp'}/${encodeURIComponent(
        username
    )}?${params.join('&')}`;
}

//
//  Adds |uri| to |qrCode|, its base32 secret in QR alphanumeric mode: 5.5
//  bits a character rather than 8, for a smaller code, which matters most on
//  a terminal. The rest is bytes. Readers take mixed modes; the text they
//  read is the same.
//
function addUriData(qrCode, uri) {
    const m = /([?&]secret=)([A-Z2-7]+)(?=&|$)/.exec(uri);
    if (!m) {
        return qrCode.addData(uri);
    }
    const start = m.index + m[1].length;
    const end = start + m[2].length;
    qrCode.addData(uri.slice(0, start));
    qrCode.addData(m[2], 'Alphanumeric');
    if (end < uri.length) {
        qrCode.addData(uri.slice(end));
    }
}

//  options.counter: the next HOTP counter expected (default 0, a new secret)
function createQRCode(otp, options, secret) {
    try {
        const uri = otpauthUri(
            otp,
            options.username || 'user',
            Config().general.boardName,
            secret,
            options.counter
        );
        const qrCode = qrGen(0, 'L');
        addUriData(qrCode, uri);
        qrCode.make();

        options.qrType = options.qrType || 'ascii';
        return {
            ascii: qrCode.createASCII,
            data: qrCode.createDataURL,
            img: qrCode.createImgTag,
            svg: qrCode.createSvgTag,
        }[options.qrType](options.cellSize);
    } catch (e) {
        return '';
    }
}

function prepareOTP(otpType, options, cb) {
    if (!_.isFunction(cb)) {
        cb = options;
        options = {};
    }

    const otp = otpFromType(otpType);
    if (!otp) {
        return cb(Errors.Invalid(`Unknown OTP type: ${otpType}`));
    }

    const secret = otp.generateSecret();

    const qr = createQRCode(otp, options, secret);

    return cb(null, { secret, secretForApp: secretForApp(otp, secret), qr });
}

//
//  Checks |token|, a one-time password or one of the user's backup codes,
//  for |user|, a login waiting for its second factor: the code alone, with
//  no session around it, for any login that asks for one (the terminal's
//  loginFactor2_OTP() below, the REST API's two-step login).
//
//  As for a password (see User.authenticateFactor1()), the account is looked
//  at first: locked (another login, or this one, may have locked it since
//  the password was checked), disabled or inactive, it is refused whatever
//  the code, which is not checked, and the attempt is not counted. A wrong
//  code counts toward users.failedLogin.lockAccount (see
//  User.processFailedLogin()); the failure that sets the lock is answered
//  as the lock is, the same as the right code would be from then on. A
//  backup code that checks out is used up.
//
//  Calls back (null) for a code that checks out, leaving the rest of the
//  login (clearing the failed login count, User.clearFailedLogins()) to the
//  caller; (err, true) for a login refused, the account's status or a wrong
//  code, which the caller may count as its own failed attempt; (err) for
//  anything else (no OTP type or secret, the account could not be read).
//
function verifyFactor2_OTP(user, token, log, cb) {
    const refused = err => cb(err, true);
    //  a code was checked and was wrong (counted as a failed login), whatever
    //  |err| says: the failure may have locked the account
    const wrongCode = err => cb(err, true, true);

    //  the account as stored now
    const fresh = User.refreshLockProperties(user.userId, user.properties);
    if (fresh instanceof Error) {
        return cb(fresh);
    }
    const statusErr = User.accountStatusError(user.properties);
    if (statusErr) {
        return refused(statusErr);
    }

    const otpType = user.getProperty(UserProps.AuthFactor2OTP);
    const otp = otpFromType(otpType);

    if (!otp) {
        return cb(Errors.Invalid(`Unknown OTP type: ${otpType}`));
    }

    const secret = user.getProperty(UserProps.AuthFactor2OTPSecret);
    if (!secret) {
        return cb(Errors.Invalid('Missing OTP secret'));
    }

    //  counted as a failed login, which may lock the account
    const countWrongCode = err => {
        user.processFailedLogin(user.userId, persistErr => {
            if (persistErr) {
                log.warn(
                    { error: persistErr.message },
                    'Failed to persist failed login information'
                );
            }

            //  locked now (by this failure, or another login meanwhile)?
            const now = User.loadLockProperties(user.userId);
            if (!(now instanceof Error)) {
                const nowErr = User.accountStatusError(now);
                if (nowErr) {
                    return wrongCode(nowErr);
                }
            }
            return wrongCode(err);
        });
    };

    if ('string' === typeof token) {
        //
        //  A time-based code is good once: a code for a time step at or
        //  before the last one accepted is refused, even within its 30
        //  seconds (#1346). Refused as a wrong code: it may be a replay.
        //
        const step = totpTimeStepOf(otp, token, secret);
        if (null !== step) {
            let claimed;
            try {
                claimed = User.claimTotpTimeStep(user.userId, step);
            } catch (e) {
                return cb(e);
            }
            if (claimed) {
                user.properties[UserProps.AuthFactor2OTPLastStep] = String(step);
                return cb(null);
            }

            //
            //  The last step accepted is later than any code can be for now:
            //  the server's clock ran fast when it was accepted and has been
            //  corrected since. Every right code is refused until real time
            //  catches up, so it is not counted: counted, nine of them would
            //  lock the account. Backup codes still work.
            //
            let lastStep = null;
            try {
                lastStep = User.loadTotpTimeStep(user.userId);
            } catch (e) {
                return cb(e);
            }
            if (null !== lastStep && lastStep > latestTotpTimeStep(otp)) {
                log.warn(
                    {
                        username: user.username,
                        lastStep,
                        currentStep: latestTotpTimeStep(otp),
                    },
                    'OTP code refused, not counted: the last code accepted is ahead of the server clock (was the clock set back?)'
                );
                return refused(
                    Errors.BadLogin(
                        'OTP code refused: the server clock is behind the last code accepted',
                        ErrorReasons.Invalid2FA
                    )
                );
            }

            log.info(
                { username: user.username },
                'OTP code refused: already used for this time step'
            );
            const usedErr = Errors.BadLogin(
                'OTP code already used',
                ErrorReasons.Invalid2FA
            );
            //  right, but used: the caller may say so (it has the password)
            usedErr.otpCodeAlreadyUsed = true;
            return countWrongCode(usedErr);
        }

        //
        //  A counter-based (HOTP) code is good once too, and moves the
        //  counter on to the one after it: an earlier code, used or skipped,
        //  is refused from then on (RFC 4226 section 7.2). Claimed in one
        //  statement, as a time step is.
        //
        if (!otp.timeBased) {
            let counter;
            let claimed = false;
            try {
                counter = hotpCounterOf(
                    otp,
                    token,
                    secret,
                    User.loadHotpCounter(user.userId)
                );
                claimed =
                    null !== counter && User.claimHotpCounter(user.userId, counter + 1);
            } catch (e) {
                return cb(e);
            }
            if (claimed) {
                user.properties[UserProps.AuthFactor2OTPCounter] = String(counter + 1);
                return cb(null);
            }
            if (null !== counter) {
                //  another login took this code, or a later one, meanwhile
                log.info({ username: user.username }, 'OTP code refused: already used');
                const usedErr = Errors.BadLogin(
                    'OTP code already used',
                    ErrorReasons.Invalid2FA
                );
                usedErr.otpCodeAlreadyUsed = true;
                usedErr.otpCounterBased = true; //  no "next code" to wait for
                return countWrongCode(usedErr);
            }
        }
    }

    //  maybe they punched in a backup code?
    validateAndConsumeBackupCode(user, token, err => {
        if (!err) {
            return cb(null);
        }

        //  not a wrong code (the backup code could not be consumed, say)
        if (ErrorReasons.Invalid2FA !== err.reasonCode) {
            return refused(err);
        }

        return countWrongCode(err);
    });
}

//
//  The second factor of a terminal login: |token| is a one-time password, or
//  one of the user's backup codes, checked by verifyFactor2_OTP(). Once a
//  code checks out, the login is complete: the failed login count starts
//  again, and a lock that had run out is cleared.
//
function loginFactor2_OTP(client, token, options, cb) {
    if (!cb) {
        cb = options;
        options = {};
    }
    options = options || {};
    const user = client.user;

    //  a login this one sets aside is not one that waits for its code (#1429)
    dropSupersededUser(client);

    //
    //  Only for a login waiting for its second factor: not before the first,
    //  and not once the login has completed (a code submitted again, or two
    //  at once: see allowLogin() below). Refused, not counted as a failure.
    //
    //  Bound to the account the code was given for, so a User that another
    //  login switched meanwhile is never completed by this code.
    //
    const forUserId = user.userId;
    const awaitingFactor2 = () =>
        forUserId === user.userId &&
        User.AuthFactors.Factor1 === user.authFactor &&
        true !== user.authenticated;
    const notAwaiting = () =>
        Errors.AccessDenied('OTP requires a login waiting for its second factor');
    if (!awaitingFactor2()) {
        return cb(notAwaiting());
    }

    //  why the login must not go on, or null if it may
    const setAside = () => {
        //  another login owns this User now: leave it alone (#1288)
        if (_.isFunction(options.isSuperseded) && options.isSuperseded()) {
            return Errors.General(
                'Superseded by another login',
                ErrorReasons.ClientEnded
            );
        }
        //  another code completed the login meanwhile (or it failed, and the
        //  User was reset): this one is not a second login
        return awaitingFactor2() ? null : notAwaiting();
    };

    const allowLogin = () => {
        //  checked before the count is cleared too: |user| may be another
        //  account by now
        const before = setAside();
        if (before) {
            return cb(before);
        }

        user.clearFailedLogins(err => {
            if (err) {
                client.log.warn({ error: err.message }, 'Failed to unlock account');
            }
            const after = setAside();
            if (after) {
                return cb(after);
            }
            user.authFactor = User.AuthFactors.Factor2;
            user.authenticated = true;
            user.loginToken = options.isSuperseded; //  until completeLogin() is done
            //  UserLogin went out at the end of factor 1 (see userLogin());
            //  if recording the login fails, the User is reset (#1182)
            return completeLogin(client, options, cb);
        });
    };

    verifyFactor2_OTP(user, token, client.log, (err, wasRefused) => {
        if (!err) {
            return allowLogin();
        }
        //  counted on the second factor's own count (see transformFactor2Error())
        if (wasRefused) {
            return cb(transformFactor2Error(err, client, user.username));
        }
        return cb(err);
    });
}
