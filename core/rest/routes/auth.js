'use strict';

const {
    jsonResponse,
    problemDetail,
    applyCorsHeaders,
    parseJsonBody,
    respondBodyError,
    API_BASE,
} = require('../util');

const { issueTokenPair, rotateRefreshToken, revokeRefreshToken } = require('../auth');

const User = require('../../user');
const UserProps = require('../../user_property');
const { ErrorReasons } = require('../../enig_error');
const { verifyFactor2_OTP } = require('../../user_2fa_otp');
const Config = require('../../config').get;
const { isTooLarge } = require('../../http_body');

const crypto = require('crypto');

const ROUTE_BASE = `${API_BASE}/auth`;
const LEGACY_REFRESH_COOKIE_PATH = `${ROUTE_BASE}/refresh`;
const REFRESH_COOKIE_ATTRIBUTES = 'HttpOnly; Secure; SameSite=Strict';

//  Rate limit: 10 requests per 15 minutes per IP on login. The code step of
//  a 2FA login (/auth/login/otp) has its own bucket with the same budget, so
//  a 2FA login does not spend two slots of the password's; guessing codes is
//  bounded per account as well (see OTP_FAILURES_LIMIT below).
const LOGIN_RATE = { windowMs: 15 * 60 * 1000, maxRequests: 10 };

//
//  The two-step login of an account with a second factor (2FA/OTP): a right
//  password gets a challenge, which /auth/login/otp exchanges, with a code,
//  for the tokens. A challenge is bound to the account, lasts a few minutes,
//  is used once and allows users.failedLogin.disconnect wrong codes (3 when
//  that is 0), as a terminal session does before it hangs up. Kept in
//  memory: a restart drops the logins under way, which start again from the
//  password.
//
//  At most OTP_CHALLENGES_PER_USER live challenges per account: minting
//  another drops that account's oldest, so one account (whose password is
//  known) can not push everyone else's pending logins out of the store.
//  OTP_CHALLENGES_MAX stays as a backstop for the store as a whole.
//
const OTP_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const OTP_CHALLENGES_MAX = 1000;
const OTP_CHALLENGES_PER_USER = 3;
const otpChallenges = new Map();

//
//  Wrong codes per account, whatever users.failedLogin.lockAccount says
//  (with 0 a wrong code is otherwise bounded only by the per-address rate
//  limit, which a caller with many addresses gets around). Once an account
//  has OTP_FAILURES_LIMIT wrong codes within OTP_FAILURES_WINDOW_MS of its
//  first, its code step is refused for the rest of that window, a right code
//  included, with the answer an expired challenge gets. A login that
//  succeeds clears the count. 10 in 15 minutes is the per-address login
//  budget again: room for a user who mistypes, and at most 960 guesses a day
//  at a six digit code. Kept in memory, bounded and swept as the challenges
//  are.
//
const OTP_FAILURES_LIMIT = 10;
const OTP_FAILURES_WINDOW_MS = 15 * 60 * 1000;
const OTP_FAILURES_MAX = 1000;
const otpFailures = new Map(); //  userId -> { count, windowEnd }

function otpAttemptsAllowed() {
    const disconnect = Config()?.users?.failedLogin?.disconnect;
    return Number.isInteger(disconnect) && disconnect > 0 ? disconnect : 3;
}

function sweepOtpChallenges(now) {
    for (const [id, entry] of otpChallenges) {
        if (entry.expiresAt <= now) {
            otpChallenges.delete(id);
        }
    }
    //  still full: the oldest go first (a Map keeps insertion order)
    for (const id of otpChallenges.keys()) {
        if (otpChallenges.size < OTP_CHALLENGES_MAX) {
            break;
        }
        otpChallenges.delete(id);
    }
}

//  Stores |entry| as |id|, dropping the oldest of the account's other
//  challenges beyond OTP_CHALLENGES_PER_USER
function storeOtpChallenge(id, entry) {
    const others = [];
    for (const [otherId, other] of otpChallenges) {
        if (otherId !== id && other.userId === entry.userId) {
            others.push([otherId, other.expiresAt]);
        }
    }
    others.sort((a, b) => a[1] - b[1]);
    while (others.length >= OTP_CHALLENGES_PER_USER) {
        otpChallenges.delete(others.shift()[0]);
    }
    otpChallenges.set(id, entry);
}

function createOtpChallenge(userId, refund) {
    const now = Date.now();
    sweepOtpChallenges(now);
    const id = crypto.randomBytes(32).toString('base64url');
    storeOtpChallenge(id, {
        userId,
        refund,
        expiresAt: now + OTP_CHALLENGE_TTL_MS,
        attemptsLeft: otpAttemptsAllowed(),
    });
    return id;
}

function sweepOtpFailures(now) {
    for (const [userId, entry] of otpFailures) {
        if (entry.windowEnd <= now) {
            otpFailures.delete(userId);
        }
    }
    //  still full: the oldest go first, those not refused yet before those
    //  that are, so that filling the map does not lift a refusal early
    for (const refusedToo of [false, true]) {
        for (const [userId, entry] of otpFailures) {
            if (otpFailures.size < OTP_FAILURES_MAX) {
                return;
            }
            if (refusedToo || entry.count < OTP_FAILURES_LIMIT) {
                otpFailures.delete(userId);
            }
        }
    }
}

function otpFailuresEntry(userId, now) {
    const entry = otpFailures.get(userId);
    if (entry && entry.windowEnd <= now) {
        otpFailures.delete(userId);
        return undefined;
    }
    return entry;
}

function isOtpRefused(userId) {
    const entry = otpFailuresEntry(userId, Date.now());
    return !!entry && entry.count >= OTP_FAILURES_LIMIT;
}

//
//  Counted before the code is checked, as if it were wrong, so attempts made
//  at once (with several challenges) can not all slip in under the limit;
//  |how| then settles it: 'right' clears the count, 'other' (refused for
//  another reason than the code) takes the attempt back, and a wrong code
//  stays counted.
//
function countOtpAttempt(userId) {
    const now = Date.now();
    let entry = otpFailuresEntry(userId, now);
    if (!entry) {
        sweepOtpFailures(now);
        entry = { count: 0, windowEnd: now + OTP_FAILURES_WINDOW_MS };
        otpFailures.set(userId, entry);
    }
    entry.count += 1;

    //  settled once: a second call (a callback called twice) does nothing
    let settled = false;
    return how => {
        if (settled) {
            return;
        }
        settled = true;
        if ('right' === how) {
            otpFailures.delete(userId);
        } else if ('other' === how && otpFailures.get(userId) === entry) {
            entry.count = Math.max(0, entry.count - 1);
        }
    };
}

//  Taken out while its code is checked: a second request with the same
//  challenge meanwhile finds none, so two codes never race for one login
function takeOtpChallenge(id) {
    const entry = 'string' === typeof id ? otpChallenges.get(id) : undefined;
    if (!entry) {
        return null;
    }
    otpChallenges.delete(id);
    return entry.expiresAt > Date.now() ? entry : null;
}

function otpRequired(resp, challenge, expiresAt, detail) {
    return jsonResponse(resp, 401, {
        type: `${API_BASE}/errors/otp-required`,
        title: 'Second Factor Required',
        status: 401,
        detail: detail || 'A one-time password (2FA/OTP) is required',
        otpRequired: true,
        challenge,
        expiresIn: Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000)),
    });
}

function badCredentials(resp) {
    return problemDetail(resp, 401, 'Authentication Failed', 'Invalid credentials');
}

function issueSession(resp, user, log, refund, how) {
    issueTokenPair(user.userId, user.username, user.groups || [], (err, tokens) => {
        if (err) {
            log.error({ err }, 'Failed to issue token pair');
            return problemDetail(
                resp,
                500,
                'Internal Server Error',
                'Failed to create session'
            );
        }

        //  Refresh token goes in an HttpOnly cookie; access token in response body
        setRefreshCookie(resp, tokens);
        if ('function' === typeof refund) {
            refund();
        }

        log.info({ userId: user.userId, username: user.username }, how);

        return jsonResponse(resp, 200, {
            accessToken: tokens.accessToken,
            tokenType: 'Bearer',
            expiresIn: tokens.expiresIn,
        });
    });
}

function expiredRefreshCookie(path) {
    return `enigma_refresh=; ${REFRESH_COOKIE_ATTRIBUTES}; Path=${path}; Max-Age=0`;
}

function setRefreshCookie(resp, tokens) {
    const expires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toUTCString();
    resp.setHeader('Set-Cookie', [
        expiredRefreshCookie(LEGACY_REFRESH_COOKIE_PATH),
        `enigma_refresh=${tokens.refreshToken}; ${REFRESH_COOKIE_ATTRIBUTES}; Path=${ROUTE_BASE}; Expires=${expires}`,
    ]);
}

function clearRefreshCookies(resp) {
    resp.setHeader('Set-Cookie', [
        expiredRefreshCookie(LEGACY_REFRESH_COOKIE_PATH),
        expiredRefreshCookie(ROUTE_BASE),
    ]);
}

//  for tests
exports._otpChallenges = otpChallenges;
exports._otpFailures = otpFailures;
exports._OTP_FAILURES_LIMIT = OTP_FAILURES_LIMIT;
exports._OTP_CHALLENGES_PER_USER = OTP_CHALLENGES_PER_USER;
exports._countOtpAttempt = countOtpAttempt;

exports.register = function register(webServer, log) {
    webServer.addRoute({
        method: 'POST',
        path: new RegExp(`^${ROUTE_BASE}/login(?:[?#]|$)`),
        handler: (req, resp) => _loginHandler(req, resp, webServer, log),
    });

    webServer.addRoute({
        method: 'POST',
        path: new RegExp(`^${ROUTE_BASE}/login/otp(?:[?#]|$)`),
        handler: (req, resp) => _loginOtpHandler(req, resp, webServer, log),
    });

    webServer.addRoute({
        method: 'POST',
        path: new RegExp(`^${ROUTE_BASE}/refresh(?:[?#]|$)`),
        handler: (req, resp) => _refreshHandler(req, resp, log),
    });

    webServer.addRoute({
        method: 'POST',
        path: new RegExp(`^${ROUTE_BASE}/logout(?:[?#]|$)`),
        handler: (req, resp) => _logoutHandler(req, resp, log),
    });
};

function _loginHandler(req, resp, webServer, log) {
    applyCorsHeaders(req, resp);

    if (!webServer.checkRateLimit(req, resp, 'rest:login', LOGIN_RATE)) {
        return;
    }

    parseJsonBody(req, (err, body) => {
        if (err && isTooLarge(err)) {
            return respondBodyError(resp, err);
        }
        //  strings only: anything else is not a user name or a password
        if (
            err ||
            !body?.username ||
            !body?.password ||
            'string' !== typeof body.username ||
            'string' !== typeof body.password
        ) {
            return problemDetail(
                resp,
                400,
                'Bad Request',
                'username and password are required'
            );
        }

        const { username, password } = body;

        //
        //  Straight to the check, as for the other servers: a name that does
        //  not exist is looked up there, after the per-address wait
        //  (core/login_limiter.js), and answered as a wrong password is. A
        //  lookup here first would answer it without either.
        //
        const user = new User();
        const authInfo = {
            username,
            password,
            remoteAddress: webServer.getClientAddress(req),
            isCallerGone: () => !!req.socket && true === req.socket.destroyed,
            //  the address's token comes back only for a login answered 200
            //  (see below), and for a 2FA account once its code checks out
            //  (see _loginOtpHandler()): the password alone is not a login
            deferRefund: true,
        };
        user.authenticateFactor1(authInfo, authErr => {
            if (authErr) {
                log.info({ username }, 'REST API login failed');
                return badCredentials(resp);
            }

            //
            //  A right password for an account with a second factor: no
            //  tokens yet, a challenge to send back with the code instead.
            //
            if (!user.authenticated) {
                if (
                    User.AuthFactors.Factor1 !== user.authFactor ||
                    !user.getProperty(UserProps.AuthFactor2OTP)
                ) {
                    log.info({ username }, 'REST API login failed');
                    return badCredentials(resp);
                }
                const challenge = createOtpChallenge(user.userId, authInfo.refundAttempt);
                log.info(
                    { userId: user.userId, username: user.username },
                    'REST API login waiting for its second factor (2FA/OTP)'
                );
                return otpRequired(
                    resp,
                    challenge,
                    otpChallenges.get(challenge).expiresAt
                );
            }

            return issueSession(
                resp,
                user,
                log,
                authInfo.refundAttempt,
                'REST API login success'
            );
        });
    });
}

//
//  The second step of a 2FA login: { challenge, otp } as /auth/login gave
//  the challenge, and a one-time password or a backup code. Under its own
//  per-address rate limit, with the budget of /auth/login's. A wrong code
//  counts as a failed login does (it may lock the account), and gets the
//  challenge back while it has attempts left; then, or once it has expired,
//  or once the account has run out of wrong codes for now (see
//  OTP_FAILURES_LIMIT), the login starts again from the password.
//
function _loginOtpHandler(req, resp, webServer, log) {
    applyCorsHeaders(req, resp);

    if (!webServer.checkRateLimit(req, resp, 'rest:login:otp', LOGIN_RATE)) {
        return;
    }

    parseJsonBody(req, (err, body) => {
        if (err && isTooLarge(err)) {
            return respondBodyError(resp, err);
        }
        //  a code that is blank once trimmed is malformed, not a wrong code
        if (
            err ||
            !body?.challenge ||
            'string' !== typeof body.challenge ||
            'string' !== typeof body.otp ||
            !body.otp.trim()
        ) {
            return problemDetail(
                resp,
                400,
                'Bad Request',
                'challenge and otp are required'
            );
        }

        const expired = () =>
            problemDetail(
                resp,
                401,
                'Authentication Failed',
                'Invalid or expired challenge: log in again'
            );

        const challenge = body.challenge;
        const entry = takeOtpChallenge(challenge);
        if (!entry) {
            return expired();
        }

        //  out of wrong codes for now: no code is checked, the right one
        //  neither, and the challenge (already taken out) is dropped
        if (isOtpRefused(entry.userId)) {
            log.info(
                { userId: entry.userId },
                'REST API login refused: too many wrong second factor (2FA/OTP) codes'
            );
            return expired();
        }
        const settleAttempt = countOtpAttempt(entry.userId);

        //  the account as stored now: backup codes, lock and status included
        User.getUser(entry.userId, (getErr, user) => {
            if (getErr || !user) {
                settleAttempt('other');
                log.warn(
                    { userId: entry.userId, error: getErr?.message },
                    'REST API login: could not load the account for its second factor'
                );
                return badCredentials(resp);
            }

            //  a token that looks like a code, as the terminal takes it
            const otp = body.otp.trim();

            verifyFactor2_OTP(user, otp, log, (verifyErr, wasRefused, codeWasWrong) => {
                if (!verifyErr) {
                    settleAttempt('right');
                    return user.clearFailedLogins(clearErr => {
                        if (clearErr) {
                            log.warn(
                                { error: clearErr.message },
                                'Failed to unlock account'
                            );
                        }
                        return issueSession(
                            resp,
                            user,
                            log,
                            entry.refund,
                            'REST API login success (2FA/OTP)'
                        );
                    });
                }

                log.info(
                    { userId: user.userId, username: user.username },
                    'REST API login failed: second factor (2FA/OTP) refused'
                );

                //  a code checked and wrong counts, even one that locked the
                //  account; only a plain wrong code keeps the challenge
                settleAttempt(codeWasWrong ? 'wrong' : 'other');
                const wrongCode =
                    wasRefused && ErrorReasons.Invalid2FA === verifyErr.reasonCode;
                entry.attemptsLeft -= 1;
                if (
                    wrongCode &&
                    entry.attemptsLeft > 0 &&
                    entry.expiresAt > Date.now() &&
                    !isOtpRefused(entry.userId)
                ) {
                    storeOtpChallenge(challenge, entry);
                    return otpRequired(
                        resp,
                        challenge,
                        entry.expiresAt,
                        verifyErr.otpCodeAlreadyUsed
                            ? verifyErr.otpCounterBased
                                ? 'That code was already used; use the next one from your authenticator'
                                : 'That code was already used; wait for the next one'
                            : 'Invalid one-time password'
                    );
                }

                //  this wrong code used up the account's allowance: answered
                //  as every refusal after it is
                if (codeWasWrong && isOtpRefused(entry.userId)) {
                    return expired();
                }

                //  locked, disabled, out of attempts, or no second factor
                //  any more: the login starts again from the password
                return badCredentials(resp);
            });
        });
    });
}

function _refreshHandler(req, resp, _log) {
    applyCorsHeaders(req, resp);

    const cookie = req.headers['cookie'] || '';
    const match = /enigma_refresh=([^;]+)/.exec(cookie);
    if (!match) {
        return problemDetail(resp, 401, 'Missing Refresh Token');
    }

    rotateRefreshToken(match[1], (err, tokens) => {
        if (err) {
            return problemDetail(resp, 401, 'Invalid Refresh Token', err.message);
        }

        setRefreshCookie(resp, tokens);

        return jsonResponse(resp, 200, {
            accessToken: tokens.accessToken,
            tokenType: 'Bearer',
            expiresIn: tokens.expiresIn,
        });
    });
}

function _logoutHandler(req, resp, log) {
    applyCorsHeaders(req, resp);

    const cookie = req.headers['cookie'] || '';
    const match = /enigma_refresh=([^;]+)/.exec(cookie);

    if (!match) {
        clearRefreshCookies(resp);
        resp.writeHead(204);
        return resp.end();
    }

    revokeRefreshToken(match[1], err => {
        if (err) {
            log.error({ err }, 'Failed to revoke refresh token');
            return problemDetail(
                resp,
                500,
                'Internal Server Error',
                'Failed to end session'
            );
        }
        clearRefreshCookies(resp);
        resp.writeHead(204);
        return resp.end();
    });
}
