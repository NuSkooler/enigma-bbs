/* jslint node: true */
'use strict';

//  ENiGMA½
const { removeClient } = require('./client_connections.js');
const ansiNormal = require('./ansi_term.js').normal;
const { userLogin } = require('./user_login.js');
const messageArea = require('./message_area.js');
const { ErrorReasons } = require('./enig_error.js');
const UserProps = require('./user_property.js');
const { loginFactor2_OTP } = require('./user_2fa_otp.js');
const UserTime = require('./user_time.js');
const UserPreference = require('./user_preference.js');
const Config = require('./config.js').get;

//  deps
const _ = require('lodash');
const iconv = require('iconv-lite');

exports.login = login;
exports.enterOrKick = enterOrKick; //  exported for test; see user_time_enforcement.test.js
exports.login2FA_OTP = login2FA_OTP;
exports.setClientEncoding = setClientEncoding;
exports.logoff = logoff;
exports.prevMenu = prevMenu;
exports.nextMenu = nextMenu;
exports.prevConf = prevConf;
exports.nextConf = nextConf;
exports.prevArea = prevArea;
exports.nextArea = nextArea;
exports.sendForgotPasswordEmail = sendForgotPasswordEmail;
exports.optimizeDatabases = optimizeDatabases;
exports.setUserPreference = setUserPreference;

const handleAuthFailures = (callingMenu, err, cb) => {
    //  the caller has gone (logged by userLogin()); there is nobody to answer
    if (ErrorReasons.ClientEnded === err.reasonCode) {
        return cb(null);
    }

    //  already logged in with this user?
    if (
        ErrorReasons.AlreadyLoggedIn === err.reasonCode &&
        _.has(callingMenu, 'menuConfig.config.tooNodeMenu')
    ) {
        return callingMenu.gotoMenu(callingMenu.menuConfig.config.tooNodeMenu, cb);
    }

    //  banned username results in disconnect
    if (ErrorReasons.NotAllowed === err.reasonCode) {
        return logoff(callingMenu, {}, {}, cb);
    }

    const ReasonsMenus = [
        ErrorReasons.TooMany,
        ErrorReasons.Disabled,
        ErrorReasons.Inactive,
        ErrorReasons.Locked,
    ];
    if (ReasonsMenus.includes(err.reasonCode)) {
        const menu = _.get(callingMenu, [
            'menuConfig',
            'config',
            err.reasonCode.toLowerCase(),
        ]);
        return menu ? callingMenu.gotoMenu(menu, cb) : logoff(callingMenu, {}, {}, cb);
    }

    //  Other error
    return callingMenu.prevMenu(cb);
};

//  Menu methods are invoked through the menu dispatcher with a cb that closes
//  out the action. A few call sites have historically dropped that cb (e.g.
//  abracadabra.autoNextMenu()), and an unguarded cb(err) here used to take
//  down the whole BBS for everyone. Normalising cb at the entry of each
//  exported method makes the body safe without scattering if (cb) checks.
//
//  A user whose daily allowance is already spent never reaches the session:
//  admitSession() emits 'time up' and the kick handler takes it from there.
//
function enterOrKick(callingMenu, cb) {
    if (!UserTime.admitSession(callingMenu.client)) {
        return cb(null);
    }
    return callingMenu.nextMenu(cb);
}

//
//  One login step (the password, or a 2FA login's second factor) at a time
//  on a client (#1276). A step submitted while another is still under way
//  on the same client is ignored, as on SSH (see loginOnce in
//  core/servers/login/ssh.js): with two at once, the one that answers last
//  could fail after the other had completed, and reset the User it had
//  logged in, or both could complete and the login be recorded twice. Nor
//  is either taken once the login has completed. The client is released as
//  soon as its step answers, whatever the answer (a failure, a connection
//  that ended), or if starting it throws, before the caller is sent on.
//
//  A step that never answers (something it calls throws later on, and the
//  exception is only logged) must not keep the caller from logging in on
//  that connection. The hold is therefore only for the menu that started
//  the step, and for at most loginInFlightMaxMs(): a step from another menu
//  (the caller has moved on), or one submitted after that, goes ahead. The
//  step it replaces is superseded: it is not to touch the connection's User
//  from then on (#1288), and if it had authenticated that User already, the
//  User goes back to nobody (#1429).
//  Until then the menu that started it is held as its own form is (see
//  ViewController.handleActionWrapper()).
//
const loginsInFlight = new WeakMap(); //  client -> { menu, startedAt }

//
//  Longer than a login can take: the SSH login timeout
//  (loginServers.ssh.loginTimeoutSeconds), at least LoginInFlightMinMs.
//
const LoginInFlightMinMs = 60 * 1000;
const LoginInFlightDefaultMs = 120 * 1000; //  SSH's default login timeout

function loginInFlightMaxMs() {
    const seconds = _.get(Config(), 'loginServers.ssh.loginTimeoutSeconds');
    const ms =
        _.isFinite(seconds) && seconds > 0 ? seconds * 1000 : LoginInFlightDefaultMs;
    return Math.max(ms, LoginInFlightMinMs);
}

//
//  Starts a login on |callingMenu|'s client: returns |end|, which ends it,
//  and |isSuperseded|, true once another login has taken the client over, or
//  null if another login holds the client.
//
function beginLogin(callingMenu) {
    const client = callingMenu.client;
    const now = Date.now();
    const held = loginsInFlight.get(client);
    if (held) {
        const heldMs = now - held.startedAt;
        if (held.menu === callingMenu && heldMs < loginInFlightMaxMs()) {
            return null;
        }
        client.log.warn(
            { heldMs, sameMenu: held.menu === callingMenu },
            'An earlier login on this connection never answered; going ahead'
        );
    }

    const login = { menu: callingMenu, startedAt: now };
    loginsInFlight.set(client, login);
    const isSuperseded = () => loginsInFlight.get(client) !== login;
    return {
        isSuperseded,
        end: () => {
            //  not a later login's hold (see above)
            if (!isSuperseded()) {
                loginsInFlight.delete(client);
            }
        },
    };
}

//
//  The clients whose login completed through loginStep(). Only those: a
//  User can be left authenticated by a login that did not complete (one
//  that threw after the password checked out), and that must not keep the
//  caller from logging in.
//
const loginsCompleted = new WeakSet();

//
//  Runs a login step, |step(done, isSuperseded)|, on |callingMenu|'s client unless the
//  login has completed or another step holds the client, and sends the
//  caller on from its answer.
//
function loginStep(callingMenu, cb, step) {
    const client = callingMenu.client;

    if (loginsCompleted.has(client) && client.user.isAuthenticated()) {
        client.log.info('Login ignored: this connection is already logged in');
        return cb(null);
    }

    const attempt = beginLogin(callingMenu);
    if (!attempt) {
        client.log.info('Login ignored: another login is under way on this connection');
        return cb(null);
    }

    try {
        step(err => {
            attempt.end();

            if (err) {
                return handleAuthFailures(callingMenu, err, cb);
            }

            //  the password of a 2FA login is not yet a completed login
            if (client.user.isAuthenticated()) {
                loginsCompleted.add(client);
            }

            //  success!
            return enterOrKick(callingMenu, cb);
        }, attempt.isSuperseded);
    } catch (e) {
        attempt.end();
        throw e;
    }
}

function login(callingMenu, formData, extraArgs, cb) {
    cb = cb || _.noop;
    return loginStep(callingMenu, cb, (done, isSuperseded) =>
        userLogin(
            callingMenu.client,
            formData.value.username,
            formData.value.password,
            { isSuperseded },
            done
        )
    );
}

function login2FA_OTP(callingMenu, formData, extraArgs, cb) {
    cb = cb || _.noop;
    return loginStep(callingMenu, cb, (done, isSuperseded) =>
        loginFactor2_OTP(callingMenu.client, formData.value.token, { isSuperseded }, done)
    );
}

function logoff(callingMenu, formData, extraArgs, cb) {
    cb = cb || _.noop;
    //
    //  Simple logoff. Note that recording of @ logoff properties/stats
    //  occurs elsewhere!
    //
    const client = callingMenu.client;

    //
    //  The line noise below is random bytes read as the terminal's encoding.
    //  An emulation with an encoding of its own (PETSCII) has a name iconv
    //  does not know; its noise is read as CP437 and translated like any
    //  other output.
    //
    const noiseEncoding = iconv.encodingExists(client.term.outputEncoding)
        ? client.term.outputEncoding
        : 'cp437';

    setTimeout(() => {
        //
        //  For giggles...
        //
        client.term.write(
            ansiNormal() +
                '\n' +
                iconv.decode(
                    require('crypto').randomBytes(Math.floor(Math.random() * 65) + 20),
                    noiseEncoding
                ) +
                'NO CARRIER',
            null,
            () => {
                //  after data is written, disconnect & remove the client
                removeClient(client);
                return cb(null);
            }
        );
    }, 500);
}

function prevMenu(callingMenu, formData, extraArgs, cb) {
    cb = cb || _.noop;
    //  :TODO: this is a pretty big hack -- need the whole key map concep there like other places
    if (formData.key && 'return' === formData.key.name) {
        callingMenu.submitFormData = formData;
    }

    callingMenu.prevMenu(err => {
        if (err) {
            callingMenu.client.log.error(
                { error: err.message },
                'Error attempting to fallback!'
            );
        }
        return cb(err);
    });
}

function nextMenu(callingMenu, formData, extraArgs, cb) {
    cb = cb || _.noop;
    callingMenu.nextMenu(err => {
        if (err) {
            callingMenu.client.log.error(
                { error: err.message },
                'Error attempting to go to next menu!'
            );
        }
        return cb(err);
    });
}

//  :TODO: need redrawMenu() and MenuModule.redraw()
function reloadMenu(menu, cb) {
    return menu.reload(cb);
}

function prevConf(callingMenu, formData, extraArgs, cb) {
    cb = cb || _.noop;
    const confs = messageArea.getSortedAvailMessageConferences(callingMenu.client);
    const currIndex =
        confs.findIndex(
            e =>
                e.confTag === callingMenu.client.user.properties[UserProps.MessageConfTag]
        ) || confs.length;

    messageArea.changeMessageConference(
        callingMenu.client,
        confs[currIndex - 1].confTag,
        err => {
            if (err) {
                return cb(err); //  logged within changeMessageConference()
            }

            return reloadMenu(callingMenu, cb);
        }
    );
}

function nextConf(callingMenu, formData, extraArgs, cb) {
    cb = cb || _.noop;
    const confs = messageArea.getSortedAvailMessageConferences(callingMenu.client);
    let currIndex = confs.findIndex(
        e => e.confTag === callingMenu.client.user.properties[UserProps.MessageConfTag]
    );

    if (currIndex === confs.length - 1) {
        currIndex = -1;
    }

    messageArea.changeMessageConference(
        callingMenu.client,
        confs[currIndex + 1].confTag,
        err => {
            if (err) {
                return cb(err); //  logged within changeMessageConference()
            }

            return reloadMenu(callingMenu, cb);
        }
    );
}

function prevArea(callingMenu, formData, extraArgs, cb) {
    cb = cb || _.noop;
    const areas = messageArea.getSortedAvailMessageAreasByConfTag(
        callingMenu.client.user.properties[UserProps.MessageConfTag]
    );
    const currIndex =
        areas.findIndex(
            e =>
                e.areaTag === callingMenu.client.user.properties[UserProps.MessageAreaTag]
        ) || areas.length;

    messageArea.changeMessageArea(
        callingMenu.client,
        areas[currIndex - 1].areaTag,
        err => {
            if (err) {
                return cb(err); //  logged within changeMessageArea()
            }

            return reloadMenu(callingMenu, cb);
        }
    );
}

function nextArea(callingMenu, formData, extraArgs, cb) {
    cb = cb || _.noop;
    const areas = messageArea.getSortedAvailMessageAreasByConfTag(
        callingMenu.client.user.properties[UserProps.MessageConfTag]
    );
    let currIndex = areas.findIndex(
        e => e.areaTag === callingMenu.client.user.properties[UserProps.MessageAreaTag]
    );

    if (currIndex === areas.length - 1) {
        currIndex = -1;
    }

    messageArea.changeMessageArea(
        callingMenu.client,
        areas[currIndex + 1].areaTag,
        err => {
            if (err) {
                return cb(err); //  logged within changeMessageArea()
            }

            return reloadMenu(callingMenu, cb);
        }
    );
}

function setClientEncoding(callingMenu, formData, extraArgs, cb) {
    cb = cb || _.noop;
    // TODO: Also add other encoding types
    const client = callingMenu.client;
    let encoding = formData.value.encoding;

    client.term.outputEncoding = encoding;

    return callingMenu.nextMenu(cb);
}

function sendForgotPasswordEmail(callingMenu, formData, extraArgs, cb) {
    cb = cb || _.noop;
    const username = formData.value.username || callingMenu.client.user.username;

    const WebPasswordReset = require('./web_password_reset.js').WebPasswordReset;

    WebPasswordReset.sendForgotPasswordEmail(username, err => {
        if (err) {
            callingMenu.client.log.warn(
                { err: err.message },
                'Failed sending forgot password email'
            );
        }

        if (extraArgs.next) {
            return callingMenu.gotoMenu(extraArgs.next, cb);
        }

        return logoff(callingMenu, formData, extraArgs, cb);
    });
}

function optimizeDatabases(callingMenu, formData, extraArgs, cb) {
    cb = cb || _.noop;
    const dbs = require('./database').dbs;
    const client = callingMenu.client;

    client.term.write('\r\n\r\n');

    Object.keys(dbs).forEach(dbName => {
        client.log.info({ dbName }, 'Optimizing database');

        client.term.write(`Optimizing ${dbName}. Please wait...\r\n`);

        //  https://www.sqlite.org/pragma.html#pragma_optimize
        try {
            dbs[dbName].pragma('optimize');
        } catch (err) {
            client.log.error(
                { error: err, dbName },
                'Error attempting to optimize database'
            );
        }
    });

    return callingMenu.prevMenu(cb);
}

//
//  Set (or clear) a user preference: a pref__<name> user property that menus
//  route on with PV[pref__<name>,<value>]. See user_preference.js.
//
//  extraArgs (menu configuration only; formData is never read):
//    pref    the property name; must match ^pref__[A-Za-z0-9\-_+]+$
//    value   the value; must match ^[A-Za-z0-9\-_+]+$ (an integer or boolean
//            is taken as its text). null removes the property, so the board
//            default (the entry without an acs) applies again.
//    next    optional menu to go to afterwards (a step in the menu history);
//            without it, back to the previous menu
//
//  Anything else is refused, nothing is written and the caller stays on the
//  menu. This method owns the warning: it calls back without an error, so
//  the dispatcher does not log the same refusal a second time.
//
function setUserPreference(callingMenu, formData, extraArgs, cb) {
    cb = cb || _.noop;
    const client = callingMenu.client;
    const { pref, value, next } = extraArgs || {};

    UserPreference.setUserPreference(client.user, pref, value, (err, stored) => {
        if (err) {
            client.log.warn(
                { error: err.message, pref, value },
                'User preference not set'
            );
            return cb(null);
        }

        client.log.debug({ pref, value: stored }, 'User preference set');

        if (undefined === next) {
            return callingMenu.prevMenu(cb);
        }

        if (!_.isString(next) || '' === next) {
            client.log.warn(
                { next },
                'Invalid "next" for setUserPreference: going to the previous menu'
            );
            return callingMenu.prevMenu(cb);
        }

        return callingMenu.gotoMenu(next, cb);
    });
}
