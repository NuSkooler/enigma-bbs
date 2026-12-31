/* jslint node: true */
'use strict';

//  ENiGMA½
const PluginModule = require('./plugin_module.js').PluginModule;
const configModule = require('./config.js');
const logger = require('./logger.js');
const Events = require('./events.js');
const SysProps = require('./system_property.js');
const { Errors } = require('./enig_error.js');

const _ = require('lodash');
const later = require('@breejs/later');
const path = require('path');
const pty = require('node-pty');
const sane = require('sane');
const moment = require('moment');
const paths = require('path');
const fse = require('fs-extra');
const os = require('os');

//
//  Both read late: config.js replaces |get| once the config is loaded (and
//  tests replace it again), and logger.log is set by Log.init() at runtime.
//
const Config = () => configModule.get();
const Log = () => logger.log;

//
//  StatLog is NOT required at module scope: stat_log.js captures
//  database.js's dbs.system when it loads, so it must not load before
//  initializeDatabases(). See EventSchedulerModule.prototype._statLog().
//

exports.getModule = EventSchedulerModule;
exports.EventSchedulerModule = EventSchedulerModule; //  allow for loadAndStart
exports.getInstance = getInstance;

exports.moduleInfo = {
    name: 'Event Scheduler',
    desc: 'Support for scheduling arbritary events',
    author: 'NuSkooler',
};

const SCHEDULE_REGEXP = /(?:^|or )?(@watch:)([^\0]+)?$/;
const ACTION_REGEXP = /@(method|execute):([^\0]+)?$/;

//  What runNow() can answer
const RunStatus = {
    Started: 'started',
    AlreadyRunning: 'alreadyRunning',
    Unknown: 'unknown',
    Disabled: 'disabled',
};
exports.RunStatus = RunStatus;

//  What stop() can answer
const StopStatus = {
    Killed: 'killed',
    Abandoned: 'abandoned',
    NotRunning: 'notRunning',
    Unknown: 'unknown',
};
exports.StopStatus = StopStatus;

//  @execute output kept for lastRun.outputTail
const OUTPUT_TAIL_LINES = 20;
//  ...and a bound on the raw buffer, for output that never sends a newline
const OUTPUT_TAIL_MAX_CHARS = 8192;

//  The longest delay setTimeout takes; above it the callback runs after 1 ms
const MAX_TIMEOUT_MS = 2147483647;

//  An @execute that ignores the hangup sent on timeout gets SIGKILL this much later
const EXECUTE_KILL_GRACE_MS = 5000;

//  The entry keys that make up an event; a reload re-arms an event when any
//  of them changes. (enabled is handled on its own: false removes the event.)
const CONFIG_KEYS = [
    'schedule',
    'action',
    'args',
    'timeout',
    'desc',
    'confirm',
    'manual',
];

//  The running instance, set once startup() succeeds; see getInstance()
let instance = null;

function getInstance() {
    return instance;
}

function lastRunStatName(eventName) {
    return `${SysProps.TaskLastRunPrefix}${eventName}`;
}

//
//  Terminal output reduced to plain text: escape sequences (CSI, OSC and
//  two byte ESC forms) and other control characters go, tabs and line
//  breaks stay. A script's colour codes are of no use in a status display
//  and some of them would move the reader's cursor.
//
//  eslint-disable-next-line no-control-regex
const ESCAPE_SEQUENCE_REGEXP =
    /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-Z\\-_])/g;
//  eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REGEXP = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

function plainText(s) {
    return s.replace(ESCAPE_SEQUENCE_REGEXP, '').replace(CONTROL_CHAR_REGEXP, '');
}

//
//  Keeps the last OUTPUT_TAIL_LINES lines of a process's output
//
class OutputTail {
    constructor() {
        this.buffer = '';
    }

    append(data) {
        this.buffer += data;
        if (this.buffer.length > OUTPUT_TAIL_MAX_CHARS) {
            this.buffer = this.buffer.slice(-OUTPUT_TAIL_MAX_CHARS);
        }
    }

    toString() {
        const lines = plainText(this.buffer).split(/\r\n|\r|\n/);
        while (lines.length > 0 && '' === lines[lines.length - 1].trim()) {
            lines.pop();
        }
        return lines.slice(-OUTPUT_TAIL_LINES).join('\n');
    }
}

//  "byUser" is a name for logs and display; accept a User as well
function userName(byUser) {
    if (!byUser) {
        return null;
    }
    if (_.isString(byUser)) {
        return byUser;
    }
    return byUser.username || String(byUser);
}

//
//  A listener that throws must not take the run with it: from the start of
//  a run it would leave the event marked running for good.
//
function emitTaskEvent(eventName, payload) {
    try {
        Events.emit(eventName, payload);
    } catch (e) {
        Log().warn(
            { eventName: payload.name, error: errorText(e) },
            'A system event listener failed on a scheduled event'
        );
    }
}

//  'SIGHUP' for 1, and so on; a number with no name stays a number
function signalName(signal) {
    if (_.isString(signal)) {
        return signal;
    }
    const name = _.findKey(os.constants.signals, n => n === signal);
    return name || signal;
}

function errorText(err) {
    if (!err) {
        return null;
    }
    return err.message || String(err);
}

class ScheduledEvent {
    constructor(events, name) {
        this.name = name;
        this.applyEntry(events[name]);

        //  state
        this.running = false;
        this.startedAt = null;
        this.lastRun = null;
        this.runCount = 0;
        //  the run in progress: { handle, overdueSince, stop(err, stoppedBy) }
        this.currentRun = null;
        //  gone from the config (or disabled) while running: listed until the
        //  run finishes, then dropped; see EventSchedulerModule.reload()
        this.removed = false;
        //  what _arm() set up: { active, timer, watcher, watcherReady }
        this.arming = null;
    }

    //
    //  Everything taken from the config entry. A reload that changes the entry
    //  calls this again on the same object, so the run state above -- a run
    //  in progress, lastRun, runCount -- carries over.
    //
    applyEntry(entry) {
        this.isEntryObject = _.isPlainObject(entry);
        this.entry = this.isEntryObject ? entry : {};

        this.scheduleText = this.entry.schedule;
        this.actionText = this.entry.action;
        this.schedule = this.parseScheduleString(this.scheduleText);
        this.action = this.parseActionSpec(this.actionText);
        if (this.action) {
            this.action.args = this.entry.args || [];
        }

        this.desc =
            _.isString(this.entry.desc) && this.entry.desc ? this.entry.desc : this.name;
        this.confirm = true === this.entry.confirm;
        this.manual = false !== this.entry.manual;
        this.enabled = false !== this.entry.enabled;
        this.timeout =
            _.isFinite(this.entry.timeout) && this.entry.timeout > 0
                ? Math.min(this.entry.timeout, MAX_TIMEOUT_MS)
                : 0;

        //  what a reload compares to tell a changed entry from an unchanged one
        this.configKey = _.cloneDeep(_.pick(this.entry, CONFIG_KEYS));
    }

    sameConfig(other) {
        return _.isEqual(this.configKey, other.configKey);
    }

    get watchFile() {
        return (this.schedule && this.schedule.watchFile) || null;
    }

    get hasSchedule() {
        return !!(this.schedule && (this.schedule.sched || this.schedule.watchFile));
    }

    get isManualOnly() {
        return !this.hasSchedule;
    }

    get isValid() {
        if (!this.isEntryObject || !this.action) {
            return false;
        }

        if ('method' === this.action.type && !this.action.location) {
            return false;
        }

        //
        //  No schedule makes an event manual-only, but a schedule that is
        //  there and does not parse is a mistake: quietly turning it into a
        //  manual-only event would hide it.
        //
        const scheduleGiven =
            undefined !== this.scheduleText &&
            null !== this.scheduleText &&
            '' !== this.scheduleText;
        if (scheduleGiven && !this.hasSchedule) {
            return false;
        }

        return true;
    }

    nextRun() {
        if (!this.schedule || !this.schedule.sched) {
            return null;
        }
        //
        //  The way later.setTimeout() picks it: next(1) may be the start of
        //  the period we are already in ('every 1 hours' gives the top of the
        //  current hour), so take the second occurrence when the first is
        //  not at least a second away.
        //
        const now = Date.now();
        const next = later.schedule(this.schedule.sched).next(2, new Date(now));
        if (!Array.isArray(next) || !(next[0] instanceof Date)) {
            return null;
        }
        if (next[0].getTime() - now < 1000) {
            return next[1] instanceof Date ? next[1] : null;
        }
        return next[0];
    }

    parseScheduleString(schedStr) {
        if (!_.isString(schedStr) || !schedStr) {
            return false;
        }

        let schedule = {};

        const m = SCHEDULE_REGEXP.exec(schedStr);
        if (m) {
            schedStr = schedStr.substr(0, m.index).trim();

            if ('@watch:' === m[1]) {
                schedule.watchFile = m[2];
            }
        }

        if (schedStr.length > 0) {
            const sched = later.parse.text(schedStr);
            if (-1 === sched.error) {
                schedule.sched = sched;
            }
        }

        //  return undefined if we couldn't parse out anything useful
        if (!_.isEmpty(schedule)) {
            return schedule;
        }
    }

    parseActionSpec(actionSpec) {
        if (_.isString(actionSpec) && actionSpec) {
            if ('@' === actionSpec[0]) {
                const m = ACTION_REGEXP.exec(actionSpec);
                if (m) {
                    if (m[2].indexOf(':') > -1) {
                        const parts = m[2].split(':');
                        return {
                            type: m[1],
                            location: parts[0],
                            what: parts[1],
                        };
                    } else {
                        return {
                            type: m[1],
                            what: m[2],
                        };
                    }
                }
            } else {
                return {
                    type: 'execute',
                    what: actionSpec,
                };
            }
        }
    }

    //
    //  Starts the action; |cb(err)| is called when it completes. |run|
    //  collects what the action reports beyond success or failure (exitCode,
    //  output). Returns { killable, exited, abort() }: for a running @execute,
    //  abort() hangs up on the process (SIGKILL after a grace period), which
    //  then exits and calls |cb|. A @method cannot be stopped.
    //
    executeAction(run, cb) {
        const handle = { killable: false, exited: false, abort: () => {} };

        if ('method' === this.action.type) {
            const modulePath = path.join(__dirname, '../', this.action.location); //  enigma-bbs base + supplied location (path/file.js')
            try {
                const methodModule = require(modulePath);
                const method = methodModule[this.action.what];
                if (!_.isFunction(method)) {
                    throw Errors.DoesNotExist(
                        `No method "${this.action.what}" in ${this.action.location}`
                    );
                }
                //
                //  A method may call back (err, output): a string |output|
                //  is kept like an @execute's output (lastRun.outputTail),
                //  e.g. a run summary for the WFC task detail.
                //
                method(this.action.args, (err, output) => {
                    if (_.isString(output) && output) {
                        run.output = new OutputTail();
                        run.output.append(output);
                    }
                    return cb(err || null);
                });
            } catch (e) {
                cb(e);
            }
            return handle;
        }

        //  'execute'
        const opts = {
            //  :TODO: cwd
            name: this.name,
            cols: 80,
            rows: 24,
            env: process.env,
        };

        let proc;
        try {
            proc = pty.spawn(this.action.what, this.action.args, opts);
        } catch (e) {
            cb(e);
            return handle;
        }

        run.output = new OutputTail();
        let exited = false;

        proc.onData(data => run.output.append(data));

        proc.onExit(exitEvent => {
            exited = true;
            handle.exited = true;
            //
            //  node-pty reports a process ended by a signal as exitCode 0
            //  plus the signal's number. It did not exit with 0, so record
            //  no exit code (as Node's child_process does) and the signal.
            //
            let err = null;
            if (exitEvent.signal) {
                run.exitCode = null;
                run.signal = signalName(exitEvent.signal);
                err = Errors.ExternalProcess(`Killed by signal ${run.signal}`);
            } else {
                run.exitCode = exitEvent.exitCode;
                if (exitEvent.exitCode) {
                    err = Errors.ExternalProcess(`Exit code ${exitEvent.exitCode}`);
                }
            }
            //  node-pty often reports the exit from inside its native callback,
            //  where Node drops an exception (DEP0168) rather than raising it:
            //  one thrown by |cb| or what it calls would vanish, and the run
            //  would never finish. Report the exit from a fresh turn instead.
            setImmediate(() => cb(err));
        });

        handle.killable = true;
        handle.abort = () => {
            try {
                proc.kill();
            } catch (e) {
                //  already gone
            }

            const killTimer = setTimeout(() => {
                if (!exited) {
                    try {
                        proc.kill('SIGKILL');
                    } catch (e) {
                        //  already gone
                    }
                }
            }, EXECUTE_KILL_GRACE_MS);
            killTimer.unref();
        };

        return handle;
    }
}

function EventSchedulerModule(options) {
    PluginModule.call(this, options);

    const config = Config();
    if (_.has(config, 'eventScheduler')) {
        this.moduleConfig = config.eventScheduler;
    }

    //  tests supply their own; otherwise stat_log.js is required on first use
    this.statLog = options && options.statLog;

    //  name -> ScheduledEvent; valid, enabled entries only
    this.events = new Map();
    //  names of entries with enabled: false
    this.disabledEvents = new Set();
}

//  convienence static method for direct load + start
EventSchedulerModule.loadAndStart = function (cb) {
    const loadModuleEx = require('./module_util.js').loadModuleEx;

    const loadOpts = {
        name: path.basename(__filename, '.js'),
        path: __dirname,
    };

    loadModuleEx(loadOpts, (err, mod) => {
        if (err) {
            return cb(err);
        }

        const modInst = new mod.getModule();
        modInst.startup(err => {
            if (!err) {
                instance = modInst;
            }
            return cb(err, modInst);
        });
    });
};

EventSchedulerModule.prototype._statLog = function () {
    if (!this.statLog) {
        this.statLog = require('./stat_log.js');
    }
    return this.statLog;
};

EventSchedulerModule.prototype.startup = function (cb) {
    const { candidates, disabled } = this._parseEvents(
        _.get(this.moduleConfig, 'events')
    );

    this.events = new Map();
    this.disabledEvents = disabled;

    candidates.forEach(schedEvent => {
        this.events.set(schedEvent.name, schedEvent);
        this._loadLastRun(schedEvent);
        this._arm(schedEvent, { initialWatchRun: true });
    });

    //  so a forgotten 'schedule' stays visible
    const manualOnly = [...this.events.values()]
        .filter(e => e.isManualOnly)
        .map(e => e.name);
    if (manualOnly.length > 0) {
        Log().info(
            { events: manualOnly },
            `Manual-only scheduled events (no schedule, run on demand): ${manualOnly.join(
                ', '
            )}`
        );
    }

    //  config.hjson edits re-arm the events; see reload()
    this.isShutDown = false;
    this._stopConfigListener();
    this._configChangedListener = () => this.reload();
    Events.on(Events.getSystemEvents().ConfigChanged, this._configChangedListener);

    cb(null);
};

EventSchedulerModule.prototype.shutdown = function (cb) {
    this.isShutDown = true; //  a ConfigChanged already being emitted still calls reload()
    this._stopConfigListener();

    //  timers and @watch watchers; a run in progress is left to finish
    this.events.forEach(schedEvent => this._disarm(schedEvent));

    if (instance === this) {
        instance = null;
    }

    cb(null);
};

EventSchedulerModule.prototype._stopConfigListener = function () {
    if (this._configChangedListener) {
        Events.removeListener(
            Events.getSystemEvents().ConfigChanged,
            this._configChangedListener
        );
        this._configChangedListener = null;
    }
};

//
//  An eventScheduler.events object read into the events that can be armed,
//  name -> ScheduledEvent, and the names of the disabled entries. Invalid
//  entries are logged and left out.
//
EventSchedulerModule.prototype._parseEvents = function (eventsConfig) {
    const candidates = new Map();
    const disabled = new Set();

    if (!_.isPlainObject(eventsConfig)) {
        return { candidates, disabled };
    }

    Object.keys(eventsConfig).forEach(name => {
        const schedEvent = new ScheduledEvent(eventsConfig, name);

        if (!schedEvent.enabled) {
            disabled.add(name);
            Log().debug({ eventName: name }, 'Scheduled event disabled');
            return;
        }

        if (!schedEvent.isValid) {
            Log().warn({ eventName: name }, 'Invalid scheduled event entry');
            return;
        }

        candidates.set(name, schedEvent);
    });

    return { candidates, disabled };
};

//
//  Sets up |schedEvent|'s schedule timer and @watch watcher. Everything it
//  sets up hangs off one |arming| object, and every callback checks that it
//  is still active, so nothing of an event that has since been disarmed --
//  a pending exists() check, a watcher still starting up -- can run it.
//
//  |initialWatchRun|: run it now if its watch file is already there, as at
//  startup (the file may have arrived while nothing was watching).
//
EventSchedulerModule.prototype._arm = function (schedEvent, { initialWatchRun }) {
    this._disarm(schedEvent);

    const next = schedEvent.nextRun();
    Log().debug(
        {
            eventName: schedEvent.name,
            schedule: schedEvent.scheduleText,
            action: schedEvent.action,
            next: next ? moment(next).format('ddd, MMM Do, YYYY @ h:m:ss a') : 'N/A',
        },
        'Scheduled event loaded'
    );

    if (schedEvent.isManualOnly) {
        if (!schedEvent.manual) {
            Log().warn(
                { eventName: schedEvent.name },
                'Scheduled event has no schedule and manual: false, so it can never run'
            );
        }
        return; //  listed and runnable, never armed
    }

    const arming = { active: true, timer: null, watcher: null, watcherReady: false };
    schedEvent.arming = arming;

    if (schedEvent.schedule.sched) {
        arming.timer = later.setInterval(() => {
            if (arming.active) {
                this._runEvent(schedEvent, { reason: 'Schedule' });
            }
        }, schedEvent.schedule.sched);
    }

    const watchFile = schedEvent.watchFile;
    if (!watchFile) {
        return;
    }

    let watcher;
    try {
        watcher = sane(paths.dirname(watchFile), {
            glob: `**/${paths.basename(watchFile)}`,
        });
    } catch (e) {
        //  e.g. the directory does not exist; its timer, if any, still runs
        Log().warn(
            { eventName: schedEvent.name, watchFile, error: e.message },
            'Cannot watch the file of a scheduled event'
        );
        return;
    }
    arming.watcher = watcher;

    watcher.on('error', err => {
        Log().warn(
            { eventName: schedEvent.name, watchFile, error: errorText(err) },
            'Error watching the file of a scheduled event'
        );
    });

    //
    //  A sane watcher closed before it is ready keeps walking the tree
    //  and watching the directories it finds, so _disarm() leaves one
    //  that is still starting up to close itself here.
    //
    watcher.on('ready', () => {
        arming.watcherReady = true;
        if (!arming.active) {
            watcher.close();
        }
    });

    ['change', 'add', 'delete'].forEach(event => {
        watcher.on(event, (fileName, fileRoot) => {
            const eventPath = paths.join(fileRoot, fileName);
            if (arming.active && watchFile === eventPath) {
                this._runEvent(schedEvent, {
                    reason: `Watch file: ${eventPath}`,
                    watch: true,
                });
            }
        });
    });

    if (initialWatchRun) {
        fse.exists(watchFile, exists => {
            if (exists && arming.active) {
                this._runEvent(schedEvent, {
                    reason: `Watch file: ${watchFile}`,
                    watch: true,
                });
            }
        });
    }
};

//  Clears |schedEvent|'s timer and closes its watcher; a run is left alone
EventSchedulerModule.prototype._disarm = function (schedEvent) {
    const arming = schedEvent.arming;
    if (!arming) {
        return;
    }
    schedEvent.arming = null;
    arming.active = false;

    if (arming.timer) {
        arming.timer.clear();
        arming.timer = null;
    }

    if (arming.watcher) {
        //  one still starting up closes itself once ready; see _arm()
        if (arming.watcherReady) {
            arming.watcher.close();
        }
        arming.watcher = null;
    }
};

//
//  Brings the running scheduler in line with |config|'s eventScheduler.events
//  (by default the current config; called on ConfigChanged):
//
//    added       armed as at startup
//    removed     disarmed (as is one now enabled: false, or now invalid)
//    changed     any of CONFIG_KEYS differs: disarmed and armed afresh
//    unchanged   left alone
//
//  A run in progress is never interrupted. It finishes under the settings it
//  started with, records its lastRun and emits TaskFinished as usual, and
//  stop() still works on it. A changed event's next run uses the new
//  settings. A removed event that is running stays in the list, marked
//  removed: true, until its run finishes; then it is dropped.
//
//  The event objects are kept across a reload and only their config is
//  replaced, so lastRun, runCount and the run in progress carry over.
//
//  Synchronous throughout, so two reloads can never interleave; each disarms
//  before it arms, so nothing is armed twice.
//
//  Returns { added, removed, changed }, names in each.
//
EventSchedulerModule.prototype.reload = function (config) {
    if (this.isShutDown) {
        return { added: [], removed: [], changed: [] };
    }

    config = config || Config();
    this.moduleConfig = _.get(config, 'eventScheduler');

    const { candidates, disabled } = this._parseEvents(
        _.get(this.moduleConfig, 'events')
    );

    const added = [];
    const removed = [];
    const changed = [];

    this.events.forEach((schedEvent, name) => {
        if (schedEvent.removed || candidates.has(name)) {
            return;
        }

        this._disarm(schedEvent);
        if (schedEvent.running) {
            schedEvent.removed = true; //  dropped when the run finishes
        } else {
            this.events.delete(name);
        }
        removed.push(name);
    });

    const reconcile = (candidate, name) => {
        const schedEvent = this.events.get(name);

        if (!schedEvent) {
            this.events.set(name, candidate);
            this._loadLastRun(candidate);
            this._arm(candidate, { initialWatchRun: true });
            added.push(name);
            return;
        }

        if (schedEvent.removed) {
            //  back again while its old run is still going
            schedEvent.removed = false;
            schedEvent.applyEntry(candidate.entry);
            this._arm(schedEvent, { initialWatchRun: true });
            added.push(name);
            return;
        }

        if (schedEvent.sameConfig(candidate)) {
            return;
        }

        const prevWatchFile = schedEvent.watchFile;
        schedEvent.applyEntry(candidate.entry);
        //  a new watch file may already be there; the same one was handled
        this._arm(schedEvent, {
            initialWatchRun: schedEvent.watchFile !== prevWatchFile,
        });
        changed.push(name);
    };

    //  one entry that fails to arm must not leave the rest unarmed
    candidates.forEach((candidate, name) => {
        try {
            reconcile(candidate, name);
        } catch (e) {
            Log().warn(
                { eventName: name, error: errorText(e) },
                'Failed to arm a scheduled event on reload'
            );
        }
    });

    this.disabledEvents = disabled;

    const result = { added, removed, changed };
    if (0 === added.length + removed.length + changed.length) {
        return result;
    }

    const parts = [];
    if (added.length > 0) {
        parts.push(`added ${added.join(', ')}`);
    }
    if (removed.length > 0) {
        parts.push(`removed ${removed.join(', ')}`);
    }
    if (changed.length > 0) {
        parts.push(`changed ${changed.join(', ')}`);
    }
    Log().info(result, `Scheduled events reloaded: ${parts.join('; ')}`);

    emitTaskEvent(Events.getSystemEvents().TasksReloaded, result);

    return result;
};

//
//  Runs |name| now, through the same path and overlap guard as a scheduled
//  run. Returns synchronously; the run itself completes later (see the
//  TaskStarted / TaskFinished system events, or listTasks()).
//
//  options: { reason, byUser }
//
EventSchedulerModule.prototype.runNow = function (name, options) {
    options = options || {};

    if (this.disabledEvents.has(name)) {
        return RunStatus.Disabled;
    }

    const schedEvent = this.events.get(name);
    if (!schedEvent) {
        return RunStatus.Unknown;
    }

    if (!schedEvent.manual) {
        return RunStatus.Disabled; //  manual: false -- not for running by hand
    }

    return this._runEvent(schedEvent, {
        reason: options.reason || 'Manual',
        byUser: userName(options.byUser),
        manual: true,
    });
};

//
//  Stops |name|'s run in progress, for an operator. Returns synchronously:
//
//    killed      an @execute process was hung up on (SIGKILL after a grace
//                period); the run finishes, failed, when it exits
//    abandoned   a @method cannot be stopped, so its run is finished now,
//                failed, and the event may run again; the method may well
//                still be working in the background, and whatever it
//                reports later is ignored
//    notRunning  nothing to stop
//    unknown     no such event (or a disabled one)
//
//  options: { byUser }
//
EventSchedulerModule.prototype.stop = function (name, options) {
    options = options || {};

    const schedEvent = this.events.get(name);
    if (!schedEvent) {
        return StopStatus.Unknown;
    }

    const current = schedEvent.currentRun;
    if (!schedEvent.running || !current) {
        return StopStatus.NotRunning;
    }

    const byUser = userName(options.byUser);
    const who = byUser || 'an operator';
    const killing = current.handle && current.handle.killable;

    Log().warn(
        {
            eventName: name,
            byUser,
            startedAt: schedEvent.startedAt,
            overdueSince: current.overdueSince,
        },
        killing
            ? `Stopping scheduled event "${name}" (killing its process)`
            : `Abandoning scheduled event "${name}": it cannot be stopped, and may still be running`
    );

    if (killing) {
        current.kill(`stopped by ${who}`, byUser);
        return StopStatus.Killed;
    }

    current.abandon(`abandoned by ${who}`, byUser);
    return StopStatus.Abandoned;
};

//
//  Plain snapshot rows, one per event that may be run by hand (manual: false
//  entries are left out). Safe to keep: nothing in a row is live state.
//
//  options: { all } -- true includes the manual: false entries, e.g. to count
//  what is running.
//
//  A row with removed: true is an event a reload took away while it was
//  running; it is listed until that run finishes.
//
EventSchedulerModule.prototype.listTasks = function (options) {
    const all = !!(options && options.all);
    return [...this.events.values()]
        .filter(e => all || e.manual)
        .map(e => {
            const current = e.running ? e.currentRun : null;
            const overdueSince = (current && current.overdueSince) || null;
            let stopAction = null;
            if (current) {
                stopAction =
                    current.handle && current.handle.killable ? 'kill' : 'abandon';
            }

            return {
                name: e.name,
                desc: e.desc,
                schedule: _.isString(e.scheduleText) ? e.scheduleText : null,
                watchFile: (e.schedule && e.schedule.watchFile) || null,
                manualOnly: e.isManualOnly,
                nextRun: e.removed ? null : e.nextRun(),
                actionType: e.action.type,
                action: e.actionText,
                args: _.clone(e.action.args),
                running: e.running,
                startedAt: e.startedAt,
                overdue: !!overdueSince,
                overdueSince,
                stopAction,
                lastRun: e.lastRun ? _.clone(e.lastRun) : null,
                runCount: e.runCount,
                confirm: e.confirm,
                timeout: e.timeout || null,
                manual: e.manual,
                removed: e.removed,
            };
        });
};

//
//  The one path every run takes, scheduled or not.
//
//  options: { reason, byUser, manual, watch }
//
EventSchedulerModule.prototype._runEvent = function (schedEvent, options) {
    const { reason, byUser = null, manual = false, watch = false } = options;
    const name = schedEvent.name;

    if (schedEvent.running) {
        const logFields = {
            eventName: name,
            reason,
            startedAt: schedEvent.startedAt,
        };
        if (schedEvent.currentRun && schedEvent.currentRun.overdueSince) {
            logFields.overdueSince = schedEvent.currentRun.overdueSince;
        }
        const message = 'Scheduled event is still running; not starting it again';

        //
        //  A timed run that finds the last one still going is worth an info
        //  line: an event that is slow or hung otherwise just stops happening.
        //  A watch file can fire many times while a run is busy with it, so
        //  those are debug.
        //
        if (manual || watch) {
            Log().debug(logFields, message);
        } else {
            Log().info(logFields, message);
        }
        return RunStatus.AlreadyRunning;
    }

    //  a reload may change the event while it runs; this run keeps these
    const { desc, timeout } = schedEvent;

    const start = new Date();
    schedEvent.running = true;
    schedEvent.startedAt = start;
    schedEvent.runCount += 1;

    const run = { exitCode: null, signal: null, output: null };

    //
    //  What this run's finish depends on beyond the action's own result.
    //  It lives in this closure, so a late callback from an abandoned run can
    //  never touch the state of a newer one.
    //
    const current = {
        handle: null,
        overdueSince: null,
        //  set when the run is being killed: the error it finishes with once
        //  the process exits, whatever the exit looks like
        forcedError: null,
        stoppedBy: null,
    };
    schedEvent.currentRun = current;

    const startFields = { eventName: name, reason, action: schedEvent.action };
    if (manual) {
        startFields.byUser = byUser;
    }
    Log().info(
        startFields,
        manual
            ? `Running event "${name}" by hand${byUser ? ` (${byUser})` : ''}...`
            : `Running scheduled event "${name}"...`
    );

    let done = false;
    let timer = null;

    const finish = err => {
        if (done) {
            //  e.g. a @method calling back after it was abandoned, or twice
            Log().debug(
                { eventName: name, error: errorText(err) },
                'Scheduled event completed after it had already finished; ignored'
            );
            return;
        }
        done = true;

        if (timer) {
            clearTimeout(timer);
            timer = null;
        }

        if (current.forcedError) {
            err = new Error(current.forcedError);
        }

        const end = new Date();
        const lastRun = {
            start,
            end,
            durationMs: end - start,
            ok: !err,
            error: errorText(err),
            reason,
            exitCode: run.exitCode,
            signal: run.signal,
            outputTail: run.output ? run.output.toString() : null,
            byUser,
            overdue: !!current.overdueSince,
            stoppedBy: current.stoppedBy,
        };

        schedEvent.running = false;
        schedEvent.startedAt = null;
        schedEvent.lastRun = lastRun;
        if (schedEvent.currentRun === current) {
            schedEvent.currentRun = null;
        }

        //  taken out of the config while this run was going: gone now
        if (schedEvent.removed && this.events.get(name) === schedEvent) {
            this.events.delete(name);
        }

        const endFields = {
            eventName: name,
            reason,
            durationMs: lastRun.durationMs,
        };
        if (byUser) {
            endFields.byUser = byUser;
        }
        if (null !== run.exitCode) {
            endFields.exitCode = run.exitCode;
        }
        if (run.signal) {
            endFields.signal = run.signal;
        }
        if (lastRun.overdue) {
            endFields.overdue = true;
            endFields.timeoutMs = timeout;
        }
        if (lastRun.stoppedBy) {
            endFields.stoppedBy = lastRun.stoppedBy;
        }

        if (err) {
            endFields.error = lastRun.error;
            Log().warn(endFields, `Scheduled event "${name}" failed`);
        } else {
            Log().info(endFields, `Scheduled event "${name}" finished`);
        }

        this._persistLastRun(schedEvent);

        emitTaskEvent(Events.getSystemEvents().TaskFinished, {
            name,
            desc,
            reason,
            byUser,
            ok: lastRun.ok,
            error: lastRun.error,
            durationMs: lastRun.durationMs,
            overdue: lastRun.overdue,
            stoppedBy: lastRun.stoppedBy,
            exitCode: lastRun.exitCode,
            signal: lastRun.signal,
            outputTail: lastRun.outputTail,
        });
    };

    //  Hang up on an @execute; the run finishes with |error| once it exits
    current.kill = (error, stoppedBy) => {
        //  once the program has exited, the run finishes with its own result
        if (done || (current.handle && current.handle.exited)) {
            return;
        }
        if (!current.forcedError) {
            current.forcedError = error;
            current.stoppedBy = stoppedBy || null;
        }
        current.handle.abort();
    };

    //  Give up on a @method now; what it reports later is ignored
    current.abandon = (error, stoppedBy) => {
        if (done) {
            return;
        }
        current.forcedError = error;
        current.stoppedBy = stoppedBy || null;
        finish(null);
    };

    //  Emitted once stop() can act on the run; a listener may stop it here
    emitTaskEvent(Events.getSystemEvents().TaskStarted, {
        name,
        desc,
        reason,
        byUser,
    });
    if (done) {
        return;
    }

    try {
        current.handle = schedEvent.executeAction(run, finish);
    } catch (e) {
        finish(e);
    }

    if (!done && timeout) {
        timer = setTimeout(() => {
            timer = null;
            if (done) {
                return;
            }

            current.overdueSince = new Date();
            const killing = current.handle && current.handle.killable;

            Log().warn(
                {
                    eventName: name,
                    reason,
                    byUser,
                    timeoutMs: timeout,
                    startedAt: start,
                },
                killing
                    ? `Scheduled event "${name}" exceeded its timeout of ${timeout} ms; killing it`
                    : `Scheduled event "${name}" exceeded its timeout of ${timeout} ms and is still running`
            );

            emitTaskEvent(Events.getSystemEvents().TaskOverdue, {
                name,
                desc,
                reason,
                byUser,
                timeoutMs: timeout,
                startedAt: start,
            });

            //
            //  A process can be ended, so it is, and its exit frees the event.
            //  A @method cannot: the event stays running, and so blocked,
            //  until it calls back or an operator abandons it (stop()).
            //
            if (killing) {
                current.kill('timed out');
            }
        }, timeout);
        timer.unref();
    }

    return RunStatus.Started;
};

EventSchedulerModule.prototype._persistLastRun = function (schedEvent) {
    const statName = lastRunStatName(schedEvent.name);
    try {
        this._statLog().setSystemStat(
            statName,
            JSON.stringify(schedEvent.lastRun),
            err => {
                if (err) {
                    Log().warn(
                        { eventName: schedEvent.name, error: err.message },
                        'Failed to save scheduled event last run'
                    );
                }
            }
        );
    } catch (e) {
        Log().warn(
            { eventName: schedEvent.name, error: e.message },
            'Failed to save scheduled event last run'
        );
    }
};

EventSchedulerModule.prototype._loadLastRun = function (schedEvent) {
    let raw;
    try {
        raw = this._statLog().getSystemStat(lastRunStatName(schedEvent.name));
    } catch (e) {
        return;
    }

    if (!raw) {
        return;
    }

    let lastRun;
    try {
        lastRun = _.isString(raw) ? JSON.parse(raw) : raw;
    } catch (e) {
        Log().debug(
            { eventName: schedEvent.name, error: e.message },
            'Ignoring unreadable scheduled event last run'
        );
        return;
    }

    if (!_.isPlainObject(lastRun)) {
        return;
    }

    ['start', 'end'].forEach(key => {
        if (lastRun[key]) {
            const d = new Date(lastRun[key]);
            lastRun[key] = isNaN(d.getTime()) ? null : d;
        }
    });

    schedEvent.lastRun = lastRun;
};
