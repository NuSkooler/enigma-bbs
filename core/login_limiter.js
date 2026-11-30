'use strict';

//
//  Limits on password checks (#1224).
//
//  Two parts:
//
//  - A per-address budget (users.failedLogin.perAddress per
//    perAddressWindowMinutes, a token bucket). Each password check takes a
//    token when it begins (beforeCheck()); the token comes back if the login
//    succeeds, or the attempt is given up on before its password is hashed
//    (its caller went, or the gate was too busy), and only that one. Once an
//    address has run its budget down, its next checks wait before they run:
//    1, 2, 4, then 5 s each, and one at a time: an address over its budget
//    has at most one check under way (waiting, queued or hashing); the rest
//    queue behind it, in order. Nothing is refused because of the address.
//    The wait comes before the user name is looked up, so it says nothing
//    about the name.
//
//    A shared address is never slowed: loopback, anything in trustedProxies
//    (by default loopback and the private ranges, where a same-host proxy,
//    a tunnel or a container gateway shows up), and a missing address or
//    one that is not an IP address. It may stand for many callers.
//
//  - A board-wide gate on password hashing (withHashSlot()): at most a few
//    PBKDF2 derivations at once (see gateSize()), so logins can not fill the
//    libuv thread pool that fs, zlib and DNS share. Further derivations queue
//    in two tiers: checks from addresses within their budget (and shared
//    ones, and everything that is not a login) first. Every Tier2Every-th
//    slot goes to the second tier while both wait, so it always progresses.
//    Each tier has a cap of its own (MaxQueued, MaxQueuedOverBudget); past
//    it, a new derivation in that tier fails at once (Errors.Busy). A full
//    second tier never refuses the first.
//
//  The two are tied by an AsyncLocalStorage: beforeCheck() calls back inside
//  a store holding the attempt (its tier, and whether its caller is gone),
//  and withHashSlot() reads it, so a derivation a login makes on the way
//  need not be told.
//
//  In memory only; a restart forgets the budgets. The account lock (stored)
//  is the long-term limit.
//

const net = require('net');
const os = require('os');
const { AsyncLocalStorage, AsyncResource } = require('node:async_hooks');
const { performance } = require('node:perf_hooks');

const { Errors, ErrorReasons } = require('./enig_error.js');
const { isTrustedProxy, unmapIPv4 } = require('./client_address.js');

//  read through the module each time: tests swap config.get and the logger
const Config = () => require('./config.js').get();
const Log = () => require('./logger.js').log;

const DefaultPerAddress = 10;
const DefaultWindowMinutes = 10;

//  the waits, in order, once an address has no whole token left
const WaitStepsMs = [1000, 2000, 4000, 5000];

const MaxEntries = 10000;
const MaxWarned = 256;
const SweepIntervalMs = 60 * 1000;

//  derivations waiting in the gate: first tier (and those of no login), and
//  second; an over-budget address has at most one in the second at a time
const MaxQueued = 256;
const MaxQueuedOverBudget = 64;
const Tier2Every = 4;

//  an over-budget address's check that never finishes (a bug) lets the next
//  one through after this long, so its queue can never stall for good
const MaxLaneHoldMs = 60 * 1000;

const Tier = {
    WithinBudget: 0,
    OverBudget: 1,
};

//  monotonic: a wall clock stepped back would refill buckets wrongly
const monotonicNow = () => performance.now();
let now = monotonicNow;
//  a wait never keeps the process alive
const defaultTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return timer;
};
let setTimer = defaultTimer;

//  key -> { tokens, updatedAt }
const entries = new Map();
//  keys warned about in their current over-budget episode
const warned = new Set();
let lastSweep = 0;
//  key -> { active, waiting: [ { attempt, start } ] }: over-budget checks,
//  one at a time per address
const lanes = new Map();

const storage = new AsyncLocalStorage();

//  ── Addresses ───────────────────────────────────────────────────────────

const NAT64Prefix = '0064:ff9b:0000:0000:0000:0000';

//  An IPv6 address -> its 8 groups, each 4 hex digits; null if not IPv6
function expandIPv6(address) {
    if (6 !== net.isIP(address)) {
        return null;
    }

    let s = address.toLowerCase();
    //  a trailing dotted quad is two groups
    const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
    if (v4) {
        const b = v4[1].split('.').map(n => parseInt(n, 10));
        s =
            s.slice(0, -v4[1].length) +
            ((b[0] << 8) | b[1]).toString(16) +
            ':' +
            ((b[2] << 8) | b[3]).toString(16);
    }

    const halves = s.split('::');
    const head = halves[0] ? halves[0].split(':') : [];
    const tail = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
    const fill = new Array(8 - head.length - tail.length).fill('0');
    return [...head, ...fill, ...tail].map(g => g.padStart(4, '0'));
}

function groupsToIPv4(hi, lo) {
    const a = parseInt(hi, 16);
    const b = parseInt(lo, 16);
    return [a >> 8, a & 0xff, b >> 8, b & 0xff].join('.');
}

//
//  The address as compared and classified: zone id gone, and an IPv4
//  address carried in IPv6 as IPv4, however it is written: IPv4-mapped
//  (::ffff:a.b.c.d, ::ffff:102:304, 0:0:0:0:0:ffff:...) and the old
//  IPv4-compatible form (::a.b.c.d). :: and ::1 stay as they are.
//
function cleanAddress(address) {
    if ('string' !== typeof address) {
        return null;
    }
    const s = unmapIPv4(address.trim().replace(/%.*$/, ''));
    const family = net.isIP(s);
    if (6 !== family) {
        return family ? s : null;
    }
    const groups = expandIPv6(s);
    if (groups.slice(0, 5).every(g => '0000' === g)) {
        if ('ffff' === groups[5]) {
            return groupsToIPv4(groups[6], groups[7]);
        }
        if ('0000' === groups[5] && '0000' !== groups[6]) {
            return groupsToIPv4(groups[6], groups[7]);
        }
    }
    return s;
}

//
//  The budget key for |address|, or null when it is not an IP address.
//  IPv4 is itself. IPv6 is its /64 (a subscriber normally holds a whole one),
//  except NAT64 (64:ff9b::/96), which is the IPv4 address it carries.
//
function addressKey(address) {
    const clean = cleanAddress(address);
    if (!clean) {
        return null;
    }
    if (4 === net.isIP(clean)) {
        return clean;
    }

    const groups = expandIPv6(clean);
    if (groups.slice(0, 6).join(':') === NAT64Prefix) {
        return groupsToIPv4(groups[6], groups[7]);
    }
    //  :: (and ::1, though loopback is never keyed) is itself, not the
    //  0::/64 every other address with a zero prefix would share
    if (groups.slice(0, 7).every(g => '0000' === g)) {
        return `${groups.join(':')}/128`;
    }
    return `${groups.slice(0, 4).join(':')}::/64`;
}

function isLoopback(clean) {
    if (4 === net.isIP(clean)) {
        return clean.startsWith('127.');
    }
    const groups = expandIPv6(clean);
    return groups.slice(0, 7).every(g => '0000' === g) && '0001' === groups[7];
}

//
//  Is |address| shared (never slowed)? Loopback, trustedProxies, and
//  anything that is not an IP address.
//
function isSharedAddress(address) {
    const clean = cleanAddress(address);
    if (!clean) {
        return true;
    }
    return isLoopback(clean) || isTrustedProxy(clean);
}

//  ── The per-address budget ──────────────────────────────────────────────

//  The configured budget, read per call (config hot-reloads); null when off
function _limits() {
    let failedLogin;
    try {
        failedLogin = Config().users.failedLogin || {};
    } catch {
        failedLogin = {};
    }

    let perAddress = failedLogin.perAddress;
    if (undefined === perAddress) {
        perAddress = DefaultPerAddress;
    }
    if (
        'number' !== typeof perAddress ||
        !Number.isFinite(perAddress) ||
        perAddress < 1
    ) {
        return null;
    }

    let windowMinutes = failedLogin.perAddressWindowMinutes;
    if (
        'number' !== typeof windowMinutes ||
        !Number.isFinite(windowMinutes) ||
        windowMinutes <= 0
    ) {
        windowMinutes = DefaultWindowMinutes;
    }

    return { perAddress, windowMinutes, perMs: perAddress / (windowMinutes * 60000) };
}

function _refill(entry, limits) {
    const t = now();
    const elapsed = Math.max(0, t - entry.updatedAt);
    entry.tokens = Math.min(limits.perAddress, entry.tokens + elapsed * limits.perMs);
    entry.updatedAt = t;
}

function _forget(key) {
    entries.delete(key);
    warned.delete(key);
}

//  Drop entries that have refilled: a new one starts full. At most once a minute.
function _sweep(limits) {
    const t = now();
    if (t - lastSweep < SweepIntervalMs) {
        return;
    }
    lastSweep = t;
    for (const [key, entry] of entries) {
        _refill(entry, limits);
        if (entry.tokens >= limits.perAddress) {
            _forget(key);
        }
    }
}

//  The wait for a check that begins with |tokens| left (before its own)
function waitMsFor(tokens) {
    if (tokens >= 1) {
        return 0;
    }
    //  a whole token short: the first step; a part of one counts as whole
    const step = Math.max(1, Math.min(WaitStepsMs.length, Math.ceil(1 - tokens)));
    return WaitStepsMs[step - 1];
}

function _warnOverBudget(key, address, limits) {
    if (warned.has(key) || warned.size >= MaxWarned) {
        return;
    }
    warned.add(key);
    address = cleanAddress(address) || address; //  '::ffff:a.b.c.d' as 'a.b.c.d'

    const log = Log();
    if (log) {
        log.warn(
            {
                ip: address,
                key,
                perAddress: limits.perAddress,
                windowMinutes: limits.windowMinutes,
            },
            `Failed logins from ${address} are over the per-address limit; its further ` +
                'login attempts wait up to 5 s before they are checked (never refused). ' +
                'If this is a proxy or tunnel in front of the board, add it to ' +
                'trustedProxies; note that the same list decides whose X-Forwarded-For ' +
                'is believed where a server has proxied set'
        );
    }
}

//
//  Take a token from |key|'s budget: { before, taken }, the tokens it had
//  before and how much was taken (less than one, or none, at the floor:
//  a refund gives back only that)
//
function _charge(key, address, limits) {
    let entry = entries.get(key);
    if (entry) {
        _refill(entry, limits);
        entries.delete(key); //  re-inserted below: the Map stays in touch order
    } else {
        entry = { tokens: limits.perAddress, updatedAt: now() };
        if (entries.size >= MaxEntries) {
            _forget(entries.keys().next().value);
        }
    }

    const before = entry.tokens;
    //  the debt is capped, so an address recovers in time; at minus the
    //  budget, but always deep enough to reach the longest wait
    const floor = -Math.max(limits.perAddress, WaitStepsMs.length);
    entry.tokens = Math.max(floor, entry.tokens - 1);
    entries.set(key, entry);

    if (entry.tokens < 1) {
        _warnOverBudget(key, address, limits);
    }
    return { before, taken: before - entry.tokens };
}

//  Give |amount| back to |key| (never above the budget)
function _refund(key, amount) {
    const entry = entries.get(key);
    if (!entry) {
        return; //  full already
    }
    const limits = _limits();
    if (!limits) {
        return _forget(key);
    }
    _refill(entry, limits);
    entry.tokens = Math.min(limits.perAddress, entry.tokens + amount);
    if (entry.tokens >= limits.perAddress) {
        _forget(key);
    }
}

//  ── One over-budget check at a time per address ─────────────────────────

//  |attempt| is |key|'s current over-budget check, or waits its turn
function _laneEnter(key, attempt, start) {
    let lane = lanes.get(key);
    if (!lane) {
        lane = { active: null, waiting: [], holdTimer: null };
        lanes.set(key, lane);
    }
    if (lane.active) {
        lane.waiting.push({ attempt, start });
        return;
    }
    _laneActivate(key, lane, attempt, start);
}

function _laneActivate(key, lane, attempt, start) {
    lane.active = attempt;
    lane.holdTimer = setTimeout(() => _laneLeave(key, attempt), MaxLaneHoldMs);
    lane.holdTimer.unref();
    start();
}

//  |attempt| is done (or gone): the next of |key|'s checks, if any, starts
function _laneLeave(key, attempt) {
    const lane = lanes.get(key);
    if (!lane) {
        return;
    }
    if (lane.active !== attempt) {
        //  finished while it still waited its turn
        lane.waiting = lane.waiting.filter(w => w.attempt !== attempt);
    } else {
        clearTimeout(lane.holdTimer);
        lane.active = null;
        lane.holdTimer = null;
        const next = lane.waiting.shift();
        if (next) {
            return _laneActivate(key, lane, next.attempt, next.start);
        }
    }
    if (!lane.active && 0 === lane.waiting.length) {
        lanes.delete(key);
    }
}

function _callerGoneError() {
    return Errors.General(
        'The caller went away before the password was checked',
        ErrorReasons.ClientEnded
    );
}

//
//  Begin a password check from |address|. Takes a token from the address's
//  budget; over budget, waits its turn behind the address's other checks,
//  then waits; then calls cb(null, attempt) inside the attempt's store (see
//  withHashSlot()). If |isCallerGone()| is true when its turn comes or
//  after the wait, the token is given back and cb gets a ClientEnded error.
//
//  |attempt.succeeded()| gives the token back, once the password has
//  checked out. withHashSlot() gives it back too for a derivation it drops
//  (the caller went, or the gate was too busy), from here, so the budget
//  can not tell one derivation in an attempt from another (see the note at
//  fetchUserId in User.authenticateFactor1() on unknown user names).
//  |attempt.finish()| ends the attempt: the address's next check may go,
//  and a derivation made later in its store (a hash upgrade after the
//  login) is not treated as part of it. The caller must finish() every
//  attempt it is given. Each may be called any number of times; only the
//  first counts.
//
function beforeCheck(address, { isCallerGone } = {}, cb) {
    const limits = _limits();
    const key = isSharedAddress(address) ? null : addressKey(address);

    let waitMs = 0;
    let taken = 0;
    if (limits && key) {
        _sweep(limits);
        const charge = _charge(key, address, limits);
        waitMs = waitMsFor(charge.before);
        taken = charge.taken;
    }

    let refunded = false;
    const refund = () => {
        if (taken > 0 && !refunded) {
            refunded = true;
            _refund(key, taken);
        }
    };

    const inLane = waitMs > 0;
    const attempt = {
        key,
        tier: inLane ? Tier.OverBudget : Tier.WithinBudget,
        finished: false,
        isCallerGone: () => 'function' === typeof isCallerGone && !!isCallerGone(),
        succeeded: refund,
        finish: () => {
            if (attempt.finished) {
                return;
            }
            attempt.finished = true;
            if (inLane) {
                _laneLeave(key, attempt);
            }
        },
    };

    //  bound: these run later, from timers or another check's finish(), and
    //  must see this caller's context, not that one's
    const go = AsyncResource.bind(() => {
        if (attempt.isCallerGone()) {
            refund();
            attempt.finish();
            return cb(_callerGoneError());
        }
        return storage.run(attempt, () => cb(null, attempt));
    });

    const start = AsyncResource.bind(() => {
        if (waitMs > 0 && !attempt.isCallerGone()) {
            const log = Log();
            if (log) {
                log.debug(
                    { ip: address, waitMs },
                    'Login attempt waits: over the per-address limit'
                );
            }
            return setTimer(go, waitMs);
        }
        return process.nextTick(go);
    });

    if (inLane) {
        return _laneEnter(key, attempt, start);
    }
    return start();
}

//  ── The board-wide hash gate ────────────────────────────────────────────

//
//  How many derivations may run at once: half the libuv pool, and one fewer
//  than the CPUs, at least one. |env| and |cpus| for tests.
//
function gateSize(env = process.env, cpus = undefined) {
    const pool = parseInt(env.UV_THREADPOOL_SIZE, 10) || 4;
    if (undefined === cpus) {
        cpus =
            'function' === typeof os.availableParallelism
                ? os.availableParallelism()
                : os.cpus().length;
    }
    return Math.max(1, Math.min(Math.floor(pool / 2), cpus - 1));
}

let slots = gateSize();
let running = 0;
const queues = [[], []]; //  by Tier
let tier1Picks = 0; //  first-tier picks while the second waited

function _queued() {
    return queues[0].length + queues[1].length;
}

//  The current login attempt's store, unless it has finished
function _liveAttempt() {
    const attempt = storage.getStore();
    return attempt && !attempt.finished ? attempt : null;
}

function _pick() {
    const [first, second] = queues;
    if (second.length > 0 && (0 === first.length || tier1Picks >= Tier2Every - 1)) {
        tier1Picks = 0;
        return second.shift();
    }
    if (second.length > 0) {
        tier1Picks += 1;
    }
    return first.shift();
}

function _start(job) {
    running += 1;

    let released = false;
    const release = () => {
        if (released) {
            return false;
        }
        released = true;
        running -= 1;
        _pump();
        return true;
    };

    try {
        job.derive((err, result) => {
            if (release()) {
                return job.cb(err, result);
            }
        });
    } catch (e) {
        //  thrown before calling back (bad input to pbkdf2, say): the slot
        //  is given back all the same. Thrown from job.cb is not ours.
        if (!release()) {
            throw e;
        }
        process.nextTick(() => job.cb(e));
    }
}

//  Drop the queued derivations whose callers have gone (see _pump())
function _purgeGone() {
    for (let tier = 0; tier < queues.length; ++tier) {
        queues[tier] = queues[tier].filter(job => {
            if (job.attempt && job.attempt.isCallerGone()) {
                _dropGone(job);
                return false;
            }
            return true;
        });
    }
}

//  nobody waits for this one any more: no hashing, and its attempt's
//  token back, as for a caller gone after the wait
function _dropGone(job) {
    job.attempt.succeeded();
    process.nextTick(() => job.cb(_callerGoneError()));
}

function _pump() {
    while (running < slots && _queued() > 0) {
        const job = _pick();
        if (job.attempt && job.attempt.isCallerGone()) {
            _dropGone(job);
            continue;
        }
        _start(job);
    }
}

//
//  Run |derive(done)| within the board-wide gate; cb(err, result) with what
//  it called back with. A derivation inside a login attempt's store (see
//  beforeCheck()) takes that attempt's tier and is dropped (ClientEnded) if
//  its caller has gone by the time a slot is free. With its tier's queue
//  full (once the gone are dropped), cb gets Errors.Busy at once, and the
//  attempt's token back. derive and cb run in the caller's async context,
//  whichever derivation's end they are started from.
//
function withHashSlot(derive, cb) {
    const attempt = _liveAttempt();
    const job = {
        derive: AsyncResource.bind(derive),
        cb: AsyncResource.bind(cb),
        tier: attempt ? attempt.tier : Tier.WithinBudget,
        attempt,
    };

    if (running < slots && 0 === _queued()) {
        return _start(job);
    }

    const cap = Tier.OverBudget === job.tier ? MaxQueuedOverBudget : MaxQueued;
    if (queues[job.tier].length >= cap) {
        _purgeGone();
    }
    if (queues[job.tier].length >= cap) {
        if (job.attempt) {
            job.attempt.succeeded();
        }
        return process.nextTick(() =>
            job.cb(Errors.Busy('Too many password checks waiting; try again later'))
        );
    }

    queues[job.tier].push(job);
}

//  True for the errors a check gives up with without hashing
function isGateError(err) {
    return (
        !!err &&
        (Errors.Busy().code === err.code || ErrorReasons.ClientEnded === err.reasonCode)
    );
}

module.exports = {
    beforeCheck,
    withHashSlot,
    isGateError,
    addressKey,
    isSharedAddress,
    waitMsFor,
    gateSize,
    Tier,
    WaitStepsMs,
    MaxEntries,
    MaxQueued,
    MaxQueuedOverBudget,
    Tier2Every,

    //  for tests: a stand-in clock and timer, the gate size, forgetting all state
    _setClock: fn => {
        now = fn || monotonicNow;
    },
    _setTimer: fn => {
        setTimer = fn || defaultTimer;
    },
    _setSlots: n => {
        slots = undefined === n ? gateSize() : n;
    },
    _reset: () => {
        entries.clear();
        warned.clear();
        lastSweep = 0;
        queues[0].length = 0;
        queues[1].length = 0;
        running = 0;
        tier1Picks = 0;
        lanes.forEach(lane => clearTimeout(lane.holdTimer));
        lanes.clear();
    },
    _state: () => ({ entries, warned, running, queues, slots, lanes }),
};
