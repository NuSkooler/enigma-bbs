/* jslint node: true */
'use strict';

//  ENiGMA½
const UserProps = require('./user_property.js');
const { Errors, ErrorReasons } = require('./enig_error.js');
const User = require('./user.js');
const { completeLogin, transformFactor2Error } = require('./user_login.js');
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

//  How to make the one-time-password module for each type known
const OTPFactories = {
    [OTPTypes.RFC6238_TOTP]: () => {
        const totp = require('otplib/totp');
        totp.options = { crypto, algorithm: 'sha256' };
        return totp;
    },
    [OTPTypes.RFC4266_HOTP]: () => {
        const hotp = require('otplib/hotp');
        hotp.options = { crypto, algorithm: 'sha256' };
        return hotp;
    },
    [OTPTypes.GoogleAuthenticator]: () => {
        const googleAuth = require('otplib/authenticator');
        googleAuth.options = { crypto };
        return googleAuth;
    },
};

//  The module for |otpType|, or undefined for a type that is not one of OTPTypes
function otpFromType(otpType) {
    if (
        'string' !== typeof otpType ||
        !Object.prototype.hasOwnProperty.call(OTPFactories, otpType)
    ) {
        return;
    }

    try {
        return OTPFactories[otpType]();
    } catch (e) {
        //  nothing
    }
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
    if ('function' !== typeof otp.checkDelta) {
        return null;
    }
    const nowSeconds = Math.floor(Date.now() / 1000);
    let delta;
    try {
        otp.options = { epoch: nowSeconds };
        delta = otp.checkDelta(token, secret);
    } finally {
        otp.options = { epoch: null };
    }
    if (!Number.isInteger(delta)) {
        return null;
    }
    return Math.floor(nowSeconds / otp.optionsAll.step) + delta;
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
    if ('function' === typeof otp.checkDelta) {
        return null;
    }
    for (let counter = next; counter <= next + HotpLookAhead; ++counter) {
        if (otp.check(token, secret, counter)) {
            return counter;
        }
    }
    return null;
}

//
//  The latest time step a code can be accepted for now: the current one,
//  plus the steps ahead the verify window allows (a number, or [past,
//  future]).
//
function latestTotpTimeStep(otp) {
    const { step, window } = otp.optionsAll;
    const ahead = Array.isArray(window) ? window[1] : window;
    return Math.floor(Date.now() / 1000 / step) + (parseInt(ahead, 10) || 0);
}

const Base32Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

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

//  An authenticator module (googleAuth) has keyuri() and takes base32 secrets
function isAuthenticator(otp) {
    return 'function' === typeof otp.keyuri;
}

//
//  The secret as an authenticator app wants it typed in. googleAuth secrets
//  already are base32. The TOTP and HOTP secrets are random text that is
//  used as bytes, so they are written as the base32 of those very bytes: the
//  ones otplib feeds to the HMAC, padded as it does. Only for display: the
//  secret that is stored and checked is unchanged.
//
function secretForApp(otp, secret) {
    if (isAuthenticator(otp)) {
        return secret;
    }
    const opts = otp.optionsAll;
    return base32Encode(opts.createHmacSecret(secret, opts));
}

//
//  The otpauth:// URI for |secret| (Key Uri Format). For TOTP and HOTP it is
//  built here, as otplib 11 has keyuri() on authenticator only. |counter| is
//  the next counter expected, for HOTP.
//
//  Kept short, as a longer URI means a taller QR code and a terminal has few
//  rows: the issuer goes in the issuer parameter only (the label prefix is
//  optional), and digits and period only when they are not the defaults (6,
//  30) every app assumes. The algorithm is always given, as it is not SHA-1.
//
function otpauthUri(otp, username, issuer, secret, counter) {
    if (isAuthenticator(otp)) {
        return otp.keyuri(username, issuer, secret);
    }

    const opts = otp.optionsAll;
    const isTotp = 'function' === typeof otp.checkDelta;
    const params = [
        `secret=${secretForApp(otp, secret)}`,
        `issuer=${encodeURIComponent(issuer)}`,
        `algorithm=${String(opts.algorithm).toUpperCase().replace('-', '')}`,
    ];
    if (6 !== opts.digits) {
        params.push(`digits=${opts.digits}`);
    }
    if (isTotp) {
        if (30 !== opts.step) {
            params.push(`period=${opts.step}`);
        }
    } else {
        params.push(`counter=${parseInt(counter, 10) || 0}`);
    }
    return `otpauth://${isTotp ? 'totp' : 'hotp'}/${encodeURIComponent(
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

    const secret =
        OTPTypes.GoogleAuthenticator === otpType
            ? otp.generateSecret()
            : crypto.randomBytes(64).toString('base64').substr(0, 32);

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
        if ('function' !== typeof otp.checkDelta) {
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
function loginFactor2_OTP(client, token, cb) {
    const user = client.user;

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

    const allowLogin = () => {
        user.clearFailedLogins(err => {
            if (err) {
                client.log.warn({ error: err.message }, 'Failed to unlock account');
            }
            //  another code completed the login meanwhile (or it failed,
            //  and the User was reset): this one is not a second login
            if (!awaitingFactor2()) {
                return cb(notAwaiting());
            }
            user.authFactor = User.AuthFactors.Factor2;
            user.authenticated = true;
            //  UserLogin went out at the end of factor 1 (see userLogin());
            //  if recording the login fails, the User is reset (#1182)
            return completeLogin(client, cb);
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
