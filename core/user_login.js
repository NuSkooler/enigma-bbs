/* jslint node: true */
'use strict';

//  ENiGMA½
const { setClientTheme, getPreLoginThemeId } = require('./theme.js');
const clientConnections = require('./client_connections.js').clientConnections;
const StatLog = require('./stat_log.js');
const logger = require('./logger.js');
const Events = require('./events.js');
const Config = require('./config.js').get;
const { Errors, ErrorReasons, ErrorCodes } = require('./enig_error.js');
const UserProps = require('./user_property.js');
const SysProps = require('./system_property.js');
const SystemLogKeys = require('./system_log.js');
const User = require('./user.js');
const {
    getMessageConferenceByTag,
    getMessageAreaByTag,
    getSuitableMessageConfAndAreaTags,
} = require('./message_area.js');
const { getFileAreaByTag, getDefaultFileAreaTag } = require('./file_base_area.js');

//  deps
const async = require('async');
const _ = require('lodash');
const assert = require('assert');
const moment = require('moment');

exports.userLogin = userLogin;
exports.checkSSHPubKey = checkSSHPubKey;
exports.recordLogin = recordLogin;
exports.completeLogin = completeLogin;
exports.dropSupersededUser = dropSupersededUser;
exports.transformLoginError = transformLoginError;
exports.transformFactor2Error = transformFactor2Error;

//
//  |options|: authType and ctx (SSH), and isAbandoned(): when it returns true
//  once the credentials have checked out, the caller has given up on this
//  login, which is then not one (ClientEnded, as for a connection that
//  ended). Callers that do not pass it are unaffected.
//
//  isSuperseded() (the terminal's menus): like isAbandoned(), but looked at
//  before the check fills in the User, which another login now owns: the
//  User is left alone, not reset (#1288). It is also the token by which a
//  User that was filled in belongs to this login (see dropSupersededUser()).
//
function userLogin(client, username, password, options, cb) {
    if (!cb && _.isFunction(options)) {
        cb = options;
        options = {};
    }

    //  a login this one sets aside may never answer: its User goes first
    dropSupersededUser(client);

    if (isBannedUsername(client, username, cb)) {
        return;
    }

    const authInfo = {
        username,
        password,
    };

    authInfo.type = options.authType || User.AuthFactor1Types.Password;
    authInfo.pubKey = options.ctx;
    authInfo.isSuperseded = options.isSuperseded;

    //  the per-address limit on password checks (see core/login_limiter.js):
    //  whose budget this is, and whether anyone still waits for the answer
    authInfo.remoteAddress = client.remoteAddress;
    authInfo.isCallerGone = () =>
        true === client.clientEnded ||
        (_.isFunction(options.isAbandoned) && true === options.isAbandoned()) ||
        (_.isFunction(options.isSuperseded) && true === options.isSuperseded());

    //  the User this login is for; see the check after authentication
    const loginUser = client.user;

    //
    //  The client as it is before this login, put back if the login fails
    //  once the credentials have checked out (see resetLogin()). The theme
    //  id is read now, before authentication fills in the User. A 2FA login
    //  still waiting for its second factor has kept its own: the client as
    //  it was before that one.
    //
    const entryPreLogin = client.preLoginState || {
        themeId: _.get(loginUser, ['properties', UserProps.ThemeId]),
    };

    loginUser.authenticateFactor1(authInfo, err => {
        //
        //  The connection can end while authentication is under way (the
        //  caller hangs up, the SSH login timeout fires). There is nobody to
        //  log in, and the client is no longer tracked: stop here, before
        //  any of the login's side effects. Callers treat ClientEnded as
        //  "do nothing more".
        //
        if (client.clientEnded) {
            return cb(abandonLogin(client, username, err));
        }

        //
        //  Given up on before the password was checked, as the caller had
        //  moved on (see authInfo.isCallerGone): no attempt, so not a failed
        //  one either.
        //
        if (err && ErrorReasons.ClientEnded === err.reasonCode) {
            return cb(
                abandonLogin(
                    client,
                    username,
                    err,
                    _.isFunction(options.isSuperseded) && options.isSuperseded()
                        ? 'Login abandoned: another login took over from this one'
                        : 'Login abandoned: the client moved on before its password was checked'
                )
            );
        }

        //
        //  Too many password checks were waiting board-wide to queue this
        //  one: answered as a failed login, but none was attempted, so it
        //  counts toward neither users.failedLogin.disconnect nor the lock.
        //
        if (err && ErrorCodes.Busy === err.code) {
            client.log.warn(
                { username, ip: client.remoteAddress },
                'Login not checked: too many password checks waiting'
            );
            return cb(err);
        }

        if (err) {
            return cb(transformLoginError(err, client, username));
        }

        //
        //  Nor is there anyone to log in if the connection was refused while
        //  authentication was under way: the SSH server refuses a login for
        //  the account's state and gives the client a fresh User (see
        //  refuseLogin() in core/servers/login/ssh.js), and a request the
        //  client abandoned can still be checking a password meanwhile. Its
        //  success is not a login, and none of a login's side effects run.
        //  A failure above is counted as any is.
        //
        if (client.user !== loginUser || client.refused) {
            return cb(
                abandonLogin(
                    client,
                    username,
                    null,
                    'Login abandoned: the connection was refused during login'
                )
            );
        }

        //  set aside since the password checked out: leave the client to
        //  the other login, and skip the setup (#1288)
        if (_.isFunction(options.isSuperseded) && options.isSuperseded()) {
            return cb(supersededLogin(client));
        }

        //
        //  From here on the login can still fail (see resetLogin()): the
        //  client is put back as it was before it. A state another login
        //  kept meanwhile (one waiting for its second factor) is the
        //  earlier one, and is kept. resetLogin() and completeLogin() both
        //  remove it, so it never outlives the login it is for.
        //
        client.preLoginState = client.preLoginState || entryPreLogin;

        //
        //  Nor if the caller gave up on this login for another (the SSH
        //  server answers one request at a time, and a keyboard-interactive
        //  request can be replaced while its password is checked; see
        //  options.isAbandoned in core/servers/login/ssh.js). The User the
        //  check filled in goes back to nobody (see resetLogin()). A failure
        //  above is counted as any is.
        //
        if (_.isFunction(options.isAbandoned) && options.isAbandoned()) {
            resetLogin(client, loginUser);
            return cb(
                abandonLogin(
                    client,
                    username,
                    null,
                    'Login abandoned: the client sent another request during login',
                    'warn'
                )
            );
        }

        const user = client.user;

        //
        //  Ensure this user is not already logged in.
        //
        const existingClientConnection = clientConnections.find(cc => {
            return (
                user !== cc.user && //  not current connection
                user.userId === cc.user.userId
            ); //  ...but same user
        });

        if (existingClientConnection) {
            client.log.warn(
                {
                    existingNodeId: existingClientConnection.node,
                    username: user.username,
                    userId: user.userId,
                },
                `User "${user.username}" already logged in on node ${existingClientConnection.node}`
            );

            //  the caller is nobody again, here as on SSH (see refuseLogin()
            //  in core/servers/login/ssh.js), before being shown why (#1252)
            const err = Errors.BadLogin(
                `User ${user.username} already logged in.`,
                ErrorReasons.AlreadyLoggedIn
            );
            resetLogin(client, user);
            return cb(err);
        }

        //  User's unique session identifier is the same as the connection itself
        user.sessionId = client.session.uniqueId; //  convenience

        postLoginPrep(client, options, err => {
            //  set aside during the setup: the User may be the other login's,
            //  so it is not made the client's (#1288)
            if (_.isFunction(options.isSuperseded) && options.isSuperseded()) {
                return cb(supersededLogin(client));
            }

            if (err) {
                return cb(
                    failLogin(
                        client,
                        user,
                        err,
                        'Login setup failed; the login is not completed'
                    )
                );
            }

            //
            //  2FA pending: the login is recorded once the second factor
            //  checks out (see loginFactor2_OTP()), but UserLogin is sent
            //  now, at the end of the first, and the client is the user's
            //  (their theme for the prompt, and so on), as it always has
            //  been. What that replaces is kept, to put back if recording
            //  the login fails after the second factor (#1253). The failed
            //  login attempts on the connection keep counting until the
            //  login completes (see completeLogin(); #1274), and second
            //  factor failures are counted on their own (see
            //  transformFactor2Error()).
            //
            if (!user.authenticated) {
                //  as kept above, unless another login has since removed it
                const preLogin = client.preLoginState || entryPreLogin;
                client.preLoginState = preLogin;
                //  a login still waiting made the client the user's before:
                //  its logger stays the one to put back
                if (!preLogin.applied) {
                    preLogin.applied = { log: client.log };
                }
                applyLogin(client, user);
                Events.emit(Events.getSystemEvents().UserLogin, { user });
                delete user.loginToken; //  waits for its code: this step is done
                return cb(null);
            }

            return completeLogin(client, options, err => {
                if (err) {
                    return cb(err);
                }

                //
                //  only once the login is set up and recorded: the client is
                //  the user's (#1253), and listeners (WFC, the user event
                //  log) see a real login
                //
                applyLogin(client, user);
                Events.emit(Events.getSystemEvents().UserLogin, { user });
                return cb(null);
            });
        });
    });
}

//
//  The client becomes the user's: their theme and a logger tagged with their
//  name. Not before the login can no longer fail, unless a second factor is
//  still to come (see resetLogin()). The failed login attempts on the
//  connection start again only once the login completes (see
//  completeLogin()).
//
function applyLogin(client, user) {
    //  update client logger with addition of username
    client.log = logger.log.child({
        nodeId: client.log.fields.nodeId,
        sessionId: client.log.fields.sessionId,
        username: user.username,
    });

    client.log.info(`User "${user.username}" successfully logged in`);

    setClientTheme(client, user.properties[UserProps.ThemeId]);
}

//
//  A banned username gets a BadLogin, slowly, to slow repeated attempts.
//  Returns true if |username| is banned; |cb| is then called later.
//
function isBannedUsername(client, username, cb) {
    if (!Config().users.badUserNames.includes(username.toLowerCase())) {
        return false;
    }

    client.log.info(
        { username, ip: client.remoteAddress },
        `Attempt to login with banned username "${username}"`
    );

    setTimeout(() => {
        if (client.clientEnded) {
            return cb(abandonLogin(client, username));
        }
        return cb(Errors.BadLogin('Disallowed username', ErrorReasons.NotAllowed));
    }, 2000);
    return true;
}

//
//  An SSH client asking whether a public key would be accepted, before it
//  signs with it (see User.checkSSHPubKey()). Not a login: there are none of
//  userLogin()'s side effects, and the account itself (disabled, locked, and
//  so on) is not looked at until the client has proved it holds the key.
//  Errors are as userLogin()'s, so its callers can handle both alike. A key
//  that does not match counts toward users.failedLogin.disconnect, as any
//  failed attempt on the connection does, but not toward locking the account.
//
function checkSSHPubKey(client, username, pubKey, cb) {
    if (isBannedUsername(client, username, cb)) {
        return;
    }

    client.user.checkSSHPubKey(username, _.get(pubKey, 'key'), err => {
        if (client.clientEnded) {
            return cb(abandonLogin(client, username, err));
        }

        if (err) {
            return cb(transformLoginError(err, client, username));
        }

        return cb(null);
    });
}

function abandonLogin(
    client,
    username,
    authErr,
    why = 'Login abandoned: the connection ended during login',
    level = 'info'
) {
    client.log[level](
        {
            username,
            ip: client.remoteAddress,
            authResult: authErr ? authErr.message : 'authenticated',
        },
        why
    );
    return Errors.General('The connection ended during login', ErrorReasons.ClientEnded);
}

//
//  A login whose credentials checked out but that went wrong after (its
//  setup or recording it failed, a database write, say) is not a login. The
//  client is put back as it was before it (see resetLogin()), and |err| is
//  passed on unchanged (#1182).
//
function failLogin(client, user, err, why) {
    client.log.warn({ error: err.message, username: user.username }, why);
    resetLogin(client, user);
    return err;
}

//
//  A login that is not to be one, once its credentials checked out (already
//  logged in elsewhere, or see failLogin()). The User goes back to nobody,
//  in place, so the client and its ACS stay in step (#1182, #1252), with the
//  theme id it had before the login. If the client was already made the
//  user's (a 2FA login, at the end of its first factor; see applyLogin()),
//  its theme and logger are put back too (#1253). The failed login attempts
//  on the connection (both counts; see transformFactor2Error()), those from
//  before the login and any since, are kept: they are cleared only once a
//  login completes (#1274).
//
//  The theme is set again from that id, as before the login (see
//  prepareClient() in core/login_server_module.js), not from a copy of
//  client.currentTheme: that reads the theme's current contents, not the
//  theme itself (see Client), and a theme reloaded or disabled meanwhile is
//  then resolved as it is now. A login that started before the client had
//  a theme (SSH, where the connection is accepted only once the login
//  checks out) has the id prepareClient() then chose, or if it has not run
//  yet, none: the client gets the pre-login theme as prepareClient()
//  chooses it (#1277).
//
function resetLogin(client, user) {
    const preLogin = client.preLoginState || {};
    delete client.preLoginState;

    user.reset();
    if (!_.isUndefined(preLogin.themeId)) {
        user.properties[UserProps.ThemeId] = preLogin.themeId;
    }

    const applied = preLogin.applied;
    if (applied) {
        client.log = applied.log;
        if (_.isUndefined(preLogin.themeId)) {
            user.properties[UserProps.ThemeId] = getPreLoginThemeId(client);
        }
        setClientTheme(client, user.properties[UserProps.ThemeId]);
    }
}

//
//  recordLogin() for a login that is now authenticated (the password, or the
//  second factor of a 2FA login). If recording it fails, the login is not one
//  (see failLogin()).
//
//  |options.isSuperseded|: as for userLogin(), looked at once the login is
//  recorded, whether or not that worked.
//
function completeLogin(client, options, cb) {
    //  |options| may be left out: completeLogin(client, cb)
    if (!cb && _.isFunction(options)) {
        cb = options;
        options = {};
    }
    options = options || {};

    const user = client.user;
    recordLogin(client, err => {
        //  another login took over meanwhile: what is on the client is its own
        if (_.isFunction(options.isSuperseded) && options.isSuperseded()) {
            return cb(supersededLogin(client));
        }
        if (err) {
            return cb(
                failLogin(
                    client,
                    user,
                    err,
                    'Recording the login failed; the login is not completed'
                )
            );
        }
        //  the login can no longer fail: nothing to put back, and the
        //  failed login attempts on the connection start again (#1274)
        delete user.loginToken;
        delete client.preLoginState;
        delete client.sessionFailedLoginAttempts;
        delete client.sessionFailedFactor2Attempts;
        return cb(null);
    });
}

//
//  A User belongs to the login step that authenticated it until that step is
//  done: User.loginToken is the step's isSuperseded(). Once another step has
//  taken over, what is on the client is not a login, and goes back to nobody
//  (#1429). A User without a token (a step that is done left it, one waiting
//  for its second factor, say) or with that of the step now under way is
//  left alone.
//
function dropSupersededUser(client) {
    const isSuperseded = client.user.loginToken;
    if (_.isFunction(isSuperseded) && isSuperseded()) {
        resetLogin(client, client.user);
    }
}

//  The answer of a login step that was set aside
function supersededLogin(client) {
    dropSupersededUser(client);
    return Errors.General('Superseded by another login', ErrorReasons.ClientEnded);
}

function postLoginPrep(client, options, cb) {
    async.series(
        [
            callback => {
                //
                //  User may (no longer) have read (view) rights to their current
                //  message, conferences and/or areas. Move them out if so. An
                //  area that is not configured (removed, its conference
                //  removed, or none at all) is no read either (#1141).
                //
                const confTag = client.user.getProperty(UserProps.MessageConfTag);
                const conf = getMessageConferenceByTag(confTag) || {};
                const area = getMessageAreaByTag(
                    client.user.getProperty(UserProps.MessageAreaTag),
                    confTag
                );

                if (
                    !area ||
                    !client.acs.hasMessageConfRead(conf) ||
                    !client.acs.hasMessageAreaRead(area)
                ) {
                    //  move them out of both area and possibly conf to something suitable, hopefully.
                    const [newConfTag, newAreaTag] =
                        getSuitableMessageConfAndAreaTags(client);
                    //  nothing better found (no area at all, nothing readable)
                    if (
                        newConfTag === (confTag || '') &&
                        newAreaTag ===
                            (client.user.getProperty(UserProps.MessageAreaTag) || '')
                    ) {
                        return callback(null);
                    }
                    client.user.persistProperties(
                        {
                            [UserProps.MessageConfTag]: newConfTag,
                            [UserProps.MessageAreaTag]: newAreaTag,
                        },
                        err => {
                            return callback(err);
                        }
                    );
                } else {
                    return callback(null);
                }
            },
            callback => {
                //  set aside meanwhile: the User is the other login's, or nobody
                if (_.isFunction(options.isSuperseded) && options.isSuperseded()) {
                    return callback(supersededLogin(client));
                }

                //  Likewise for file areas
                const area =
                    getFileAreaByTag(client.user.getProperty(UserProps.FileAreaTag)) ||
                    {};
                if (!client.acs.hasFileAreaRead(area)) {
                    const areaTag = getDefaultFileAreaTag(client) || '';
                    client.user.persistProperty(UserProps.FileAreaTag, areaTag, err => {
                        return callback(err);
                    });
                } else {
                    return callback(null);
                }
            },
        ],
        err => {
            return cb(err);
        }
    );
}

const DateFormat = 'YYYY-MM-DD'; //  matches LoginStreakLastDate's convention

//  Given the user's stored streak state and the current moment, compute the new
//  streak day count and the date string to store.
//  Returns [newStreakDays, newStreakLastDate] — unchanged when the streak has
//  already been credited today.
//
//  The run is measured in whole calendar days against the day the streak was
//  last credited. Measuring against the previous login instead means a caller
//  who connects twice in a day moves the goalposts on themselves: the second
//  login becomes the reference, and the next day's login is "too soon" to count.
//  That is the same thing as saying the more often you call, the less likely the
//  streak is to advance -- the opposite of what it is for.
//
function computeLoginStreak(user, now) {
    const currentDays = user.getPropertyAsNumber(UserProps.LoginStreakDays) || 0;
    const lastDateStr = user.getProperty(UserProps.LoginStreakLastDate) || '';
    const todayStr = now.format(DateFormat);

    const lastDate = lastDateStr ? moment(lastDateStr, DateFormat, true) : null;
    if (!lastDate || !lastDate.isValid()) {
        //  nothing credited yet, or a stored date we cannot read
        return [1, todayStr];
    }

    const daysSince = now.clone().startOf('day').diff(lastDate.startOf('day'), 'days');

    if (daysSince <= 0) {
        //  already credited today; a clock that moved backwards lands here too,
        //  where leaving the streak alone is the safe answer
        return [currentDays, lastDateStr];
    }

    if (1 === daysSince) {
        return [currentDays + 1, todayStr];
    }

    //  a day was missed -- start the run again at today
    return [1, todayStr];
}

function recordLogin(client, cb) {
    assert(client.user.authenticated); //  don't get in situations where this isn't true

    const user = client.user;
    const loginTimestamp = StatLog.now;
    const previousLoginTimestamp = user.getProperty(UserProps.LastLoginTs);

    //  Compute before the parallel block writes LoginStreakLastDate back.
    const now = moment();
    const [newStreakDays, newStreakLastDate] = computeLoginStreak(user, now);

    //
    //  Every write runs to its end before |cb| is called, a failed one
    //  included, and the first error is then passed on: a caller that resets
    //  the User on failure (see completeLogin()) must not do so while writes
    //  for it are still to run, which would then land on nobody (user 0).
    //
    async.parallel(
        [
            callback => {
                StatLog.incrementNonPersistentSystemStat(SysProps.LoginsToday, 1);
                return StatLog.incrementSystemStat(SysProps.LoginCount, 1, callback);
            },
            callback => {
                return StatLog.setUserStat(
                    user,
                    UserProps.LastLoginTs,
                    loginTimestamp,
                    callback
                );
            },
            callback => {
                if (previousLoginTimestamp) {
                    return StatLog.setUserStat(
                        user,
                        UserProps.PrevLoginTs,
                        previousLoginTimestamp,
                        callback
                    );
                }
                return callback(null);
            },
            callback => {
                return StatLog.incrementUserStat(user, UserProps.LoginCount, 1, callback);
            },
            callback => {
                const created = user.getProperty(UserProps.AccountCreated);
                if (created) {
                    const daysOld = moment().diff(moment(created), 'days');
                    return StatLog.setUserStat(
                        user,
                        UserProps.AccountDaysOld,
                        daysOld,
                        callback
                    );
                }
                return callback(null);
            },
            callback => {
                return StatLog.setUserStat(
                    user,
                    UserProps.LoginStreakDays,
                    newStreakDays,
                    callback
                );
            },
            callback => {
                if (newStreakLastDate) {
                    return StatLog.setUserStat(
                        user,
                        UserProps.LoginStreakLastDate,
                        newStreakLastDate,
                        callback
                    );
                }
                return callback(null);
            },
            callback => {
                const loginHistoryMax = Config().statLog.systemEvents.loginHistoryMax;
                const historyItem = JSON.stringify({
                    userId: user.userId,
                    sessionId: user.sessionId,
                });

                return StatLog.appendSystemLogEntry(
                    SystemLogKeys.UserLoginHistory,
                    historyItem,
                    loginHistoryMax,
                    StatLog.KeepType.Max,
                    callback
                );
            },
            callback => {
                //  Update live last login information which includes additional
                //  (pre-resolved) information such as user name/etc.
                const lastLogin = {
                    userId: user.userId,
                    sessionId: user.sessionId,
                    userName: user.username,
                    realName: user.getProperty(UserProps.RealName),
                    affiliation: user.getProperty(UserProps.Affiliations),
                    emailAddress: user.getProperty(UserProps.EmailAddress),
                    sex: user.getProperty(UserProps.Sex),
                    location: user.getProperty(UserProps.Location),
                    timestamp: moment(loginTimestamp),
                };

                StatLog.setNonPersistentSystemStat(SysProps.LastLogin, lastLogin);
                return callback(null);
            },
        ].map(task => async.reflect(task)),
        (_err, results) => {
            const failed = results.find(r => r && r.error);
            return cb(failed ? failed.error : null);
        }
    );
}

exports.computeLoginStreak = computeLoginStreak;

//
//  A failed login attempt: counted on the connection, and once there are
//  users.failedLogin.disconnect of them, answered as too many. A password or
//  public key that fails is counted here; a second factor that fails, on a
//  count of its own (transformFactor2Error()), against the same limit. So
//  the password and key failures before a 2FA login's first factor checks
//  out (an SSH client offering keys that are not the user's, say) do not
//  use up its second factor's tries, and neither count starts again before
//  a login completes (see completeLogin(); #1274).
//
function transformLoginError(err, client, username) {
    return countFailedLogin(err, client, username, 'sessionFailedLoginAttempts');
}

function transformFactor2Error(err, client, username) {
    return countFailedLogin(err, client, username, 'sessionFailedFactor2Attempts');
}

function countFailedLogin(err, client, username, countProp) {
    client[countProp] = _.get(client, countProp, 0) + 1;
    const disconnect = Config().users.failedLogin.disconnect;
    if (disconnect > 0 && client[countProp] >= disconnect) {
        err = Errors.BadLogin('To many failed login attempts', ErrorReasons.TooMany);
    }

    client.log.warn(
        { username, ip: client.remoteAddress, reason: err.message },
        `Failed login attempt for user "${username}", ${client.friendlyRemoteAddress()}`
    );
    return err;
}
