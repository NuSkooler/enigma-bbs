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
//    has one check under way (waiting, queued or hashing) and the rest
//    queue behind it, in order, each for at most MaxLaneWaitMs before it
//    goes ahead alongside. So with many connections an address can still
//    have many checks under way: about one per connection every 35 s,
//    across accounts (each locks after lockAccount; the gate below caps
//    the hashing). Nothing is refused because of the address; the gate
//    may answer Busy under a flood.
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
//    The first tier takes addresses in turn (round robin), and derivations
//    of no address (a signup, a shared address) every other turn. Each
//    tier has a cap of its own (MaxQueued, MaxQueuedOverBudget). A full
//    second tier answers Busy to the arriving derivation, and never
//    refuses the first. A full first tier answers Busy to the newest of
//    the address with the most queued (or of no address, when those hold
//    more than half and the arrival's address has none queued). That is
//    fair while fewer than MaxQueued addresses each have a check queued;
//    past that, every address has one, and each newcomer pushes out the
//    latest arrival: those queued first keep their turn, the rest churn.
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

const { Errors, ErrorCodes, ErrorReasons } = require('./enig_error.js');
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
//  second. An over-budget address usually has one in the second, but more
//  once its checks have waited their turn MaxLaneWaitMs and gone ahead.
const MaxQueued = 256;
const MaxQueuedOverBudget = 64;
const Tier2Every = 4;

//  an over-budget address's check that never finishes (a bug) lets the next
//  one through after this long, so its queue can never stall for good
const MaxLaneHoldMs = 60 * 1000;

//  A check waits its turn behind its address's others for at most this long,
//  then goes ahead alongside them (its own wait still comes first): however
//  many checks an attacker sharing the address (CGNAT, a proxy not in
//  trustedProxies) has queued, a caller is answered within about 35 s.
const MaxLaneWaitMs = 30 * 1000;

//  A lane's spent places are dropped once there are more than this many and
//  they are over half its queue.
const LaneCompactAfter = 64;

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
//  for the lane's own timers (MaxLaneWaitMs); separate, so tests that make
//  waits instant do not also make every check skip its turn
let setLaneTimer = defaultTimer;
let clearLaneTimer = timer => clearTimeout(timer);

//  key -> { tokens, updatedAt }
const entries = new Map();
//  keys warned about in their current over-budget episode
const warned = new Set();
let lastSweep = 0;
//  key -> lane (see _laneEnter()): over-budget checks, one at a time per
//  address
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
                addressKey: key, //  not |key|: the log masks a field by that name
                perAddress: limits.perAddress,
                windowMinutes: limits.windowMinutes,
            },
            `Failed logins from ${address} are over the per-address limit; its further ` +
                'login attempts wait up to 5 s before they are checked, one at a time ' +
                '(never refused because of the address). ' +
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

//
//  A lane: |key|'s current over-budget check (active) and those waiting
//  their turn, in order (queue, from head). A waiter that leaves early (it
//  went ahead, or finished) is marked and skipped when its turn comes, so
//  no step costs more than the waiters it passes over.
//

//  |attempt| is |key|'s current over-budget check, or waits its turn
function _laneEnter(key, attempt, start) {
    let lane = lanes.get(key);
    if (!lane) {
        lane = { active: null, queue: [], head: 0, live: 0, holdTimer: null };
        lanes.set(key, lane);
    }
    if (lane.active) {
        const waiter = { attempt, start, lane, escapeTimer: null, left: false };
        attempt.laneWaiter = waiter;
        //  waited its turn too long: it goes ahead alongside the others
        waiter.escapeTimer = setLaneTimer(() => {
            waiter.escapeTimer = null;
            if (waiter.left) {
                return;
            }
            _laneDropWaiter(key, lane, waiter);
            return start();
        }, MaxLaneWaitMs);
        lane.queue.push(waiter);
        lane.live += 1;
        return;
    }
    _laneActivate(key, lane, attempt);
    return start();
}

function _laneActivate(key, lane, attempt) {
    lane.active = attempt;
    lane.holdTimer = setLaneTimer(() => _laneLeave(key, attempt), MaxLaneHoldMs);
}

function _laneDropWaiter(key, lane, waiter) {
    waiter.left = true;
    clearLaneTimer(waiter.escapeTimer);
    waiter.escapeTimer = null;
    lane.live -= 1;
    _laneTidy(key, lane);
}

function _laneTidy(key, lane) {
    if (!lane.active && 0 === lane.live && lanes.get(key) === lane) {
        lanes.delete(key);
    }
}

//  the next waiter still waiting, or null; what it passes over is let go
function _laneNext(lane) {
    while (lane.head < lane.queue.length) {
        const waiter = lane.queue[lane.head];
        lane.queue[lane.head] = null;
        lane.head += 1;
        if (lane.head > LaneCompactAfter && lane.head * 2 > lane.queue.length) {
            //  past half: drop the spent slots before the head
            lane.queue = lane.queue.slice(lane.head);
            lane.head = 0;
        }
        if (!waiter.left) {
            return waiter;
        }
    }
    lane.queue = [];
    lane.head = 0;
    return null;
}

//  |attempt| is done (or gone): the next of |key|'s checks, if any, starts
function _laneLeave(key, attempt) {
    const lane = lanes.get(key);
    if (!lane) {
        return;
    }
    if (lane.active !== attempt) {
        //  finished while it still waited its turn (or after going ahead)
        const waiter = attempt.laneWaiter;
        if (waiter && !waiter.left) {
            _laneDropWaiter(key, waiter.lane, waiter);
        }
        return;
    }
    clearLaneTimer(lane.holdTimer);
    lane.active = null;
    lane.holdTimer = null;
    const next = _laneNext(lane);
    if (next) {
        next.left = true;
        clearLaneTimer(next.escapeTimer);
        next.escapeTimer = null;
        lane.live -= 1;
        _laneActivate(key, lane, next.attempt);
        //  not from inside this check's finish(): whatever the next one
        //  does (or throws) is not this caller's
        return process.nextTick(next.start);
    }
    _laneTidy(key, lane);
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
//  can not tell one derivation in an attempt from another (see
//  standInDerivation in User.authenticateFactor1(), for unknown user names
//  and accounts refused by their status).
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
            if (attempt.holder) {
                attempt.holder.attempt = null;
                attempt.holder = null;
            }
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
        //  the store holds the attempt through a holder, emptied when it
        //  finishes: whatever the caller starts from here (a session) keeps
        //  the store, and must not keep the attempt, nor what its closures
        //  reach (the login's password among them)
        const holder = { attempt };
        attempt.holder = holder;
        return storage.run(holder, () => cb(null, attempt));
    });

    //  whatever goes wrong starting it is this attempt's, not the caller's
    //  that let it go (see _laneLeave())
    const start = AsyncResource.bind(() => {
        try {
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
        } catch (e) {
            refund();
            attempt.finish();
            return cb(e);
        }
    });

    if (inLane) {
        return _laneEnter(key, attempt, start);
    }
    return start();
}

//  ── The board-wide hash gate ────────────────────────────────────────────

//
//  The libuv thread pool's size, as libuv works it out from
//  UV_THREADPOOL_SIZE: 4 when unset; otherwise the number it starts with
//  (atoi(): 0 for none), at least 1 and at most 1024. A negative number
//  wraps around (it is unsigned there), so is 1024.
//
function poolSize(value) {
    if (undefined === value || null === value) {
        return 4;
    }
    let n = parseInt(String(value), 10);
    if (Number.isNaN(n)) {
        n = 0;
    }
    if (n < 0) {
        return 1024;
    }
    return Math.min(1024, Math.max(1, n));
}

//
//  How many derivations may run at once: half the libuv pool, and one fewer
//  than the CPUs, at least one. |env| and |cpus| for tests.
//
function gateSize(env = process.env, cpus = undefined) {
    const pool = poolSize(env.UV_THREADPOOL_SIZE);
    if (undefined === cpus) {
        cpus =
            'function' === typeof os.availableParallelism
                ? os.availableParallelism()
                : os.cpus().length;
    }
    return Math.max(1, Math.min(Math.floor(pool / 2), cpus - 1));
}

//  the key a derivation queues under in the first tier: its address's, or
//  one for every derivation with none (no login, a shared address)
const NoAddressKey = Symbol('no address');

//
//  The first tier: a queue per address key, served in turn (round robin),
//  so many addresses within their budget share it fairly (see the top). The
//  derivations of no address (signups, password changes, logins through a
//  shared address: perhaps a whole proxied board) are served on every other
//  pick while they have any, not once a round.
//
class FairQueue {
    constructor() {
        this.byKey = new Map(); //  insertion order is the turn order
        this.noAddress = [];
        this.length = 0;
        this.lastWasNoAddress = false;
    }

    push(job) {
        if (NoAddressKey === job.key) {
            this.noAddress.push(job);
        } else {
            let queue = this.byKey.get(job.key);
            if (!queue) {
                queue = [];
                this.byKey.set(job.key, queue);
            }
            queue.push(job);
        }
        this.length += 1;
    }

    //  no address every other pick; else the next key's oldest, that key
    //  then going to the back of the turn
    shift() {
        if (
            this.noAddress.length > 0 &&
            (!this.lastWasNoAddress || 0 === this.byKey.size)
        ) {
            this.lastWasNoAddress = true;
            this.length -= 1;
            return this.noAddress.shift();
        }
        const first = this.byKey.entries().next();
        if (first.done) {
            return undefined;
        }
        this.lastWasNoAddress = false;
        const [key, queue] = first.value;
        const job = queue.shift();
        this.byKey.delete(key);
        if (queue.length > 0) {
            this.byKey.set(key, queue);
        }
        this.length -= 1;
        return job;
    }

    countOf(key) {
        if (NoAddressKey === key) {
            return this.noAddress.length;
        }
        const queue = this.byKey.get(key);
        return queue ? queue.length : 0;
    }

    //  the address key with the most queued (never NoAddressKey), or null;
    //  of several, the one latest in the turn order, so a newcomer does not
    //  push out the address whose turn is next
    largestAddressKey() {
        let largest = null;
        let most = 0;
        for (const [key, queue] of this.byKey) {
            if (queue.length >= most && queue.length > 0) {
                largest = key;
                most = queue.length;
            }
        }
        return largest;
    }

    popNewest(key) {
        this.length -= 1;
        if (NoAddressKey === key) {
            return this.noAddress.pop();
        }
        const queue = this.byKey.get(key);
        const job = queue.pop();
        if (0 === queue.length) {
            this.byKey.delete(key);
        }
        return job;
    }

    //  remove (and return) the jobs |pred| is true for
    removeWhere(pred) {
        const removed = [];
        const keep = queue => queue.filter(job => !pred(job) || !removed.push(job));
        for (const [key, queue] of this.byKey) {
            const kept = keep(queue);
            if (0 === kept.length) {
                this.byKey.delete(key);
            } else {
                this.byKey.set(key, kept);
            }
        }
        this.noAddress = keep(this.noAddress);
        this.length -= removed.length;
        return removed;
    }

    toArray() {
        return [].concat(this.noAddress, ...this.byKey.values());
    }

    clear() {
        this.byKey.clear();
        this.noAddress = [];
        this.length = 0;
        this.lastWasNoAddress = false;
    }
}

let slots = gateSize();
let running = 0;
const firstTier = new FairQueue();
let secondTier = [];
let tier1Picks = 0; //  first-tier picks while the second waited

function _queued() {
    return firstTier.length + secondTier.length;
}

//  The current login attempt, unless it has finished
function _liveAttempt() {
    const holder = storage.getStore();
    const attempt = holder && holder.attempt;
    return attempt && !attempt.finished ? attempt : null;
}

function _pick() {
    if (
        secondTier.length > 0 &&
        (0 === firstTier.length || tier1Picks >= Tier2Every - 1)
    ) {
        tier1Picks = 0;
        return secondTier.shift();
    }
    if (secondTier.length > 0) {
        tier1Picks += 1;
    }
    return firstTier.shift();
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
    const isGone = job => !!job.attempt && job.attempt.isCallerGone();
    firstTier.removeWhere(isGone).forEach(_dropGone);
    secondTier = secondTier.filter(job => !isGone(job) || void _dropGone(job));
}

//  too much waiting: Busy for |job|, and its attempt's token back
//  (recorded on the attempt, as is a drop: authenticateFactor1() answers
//  with it, whatever the derivation's caller made of it)
function _refuseBusy(job) {
    const err = Errors.Busy('Too many password checks waiting; try again later');
    if (job.attempt) {
        job.attempt.succeeded();
        job.attempt.gateError = err;
    }
    process.nextTick(() => job.cb(err));
}

//
//  Queue |job| in the first tier. When it is full, the newest job of the
//  address with the most queued gives way (Busy), unless that is |job|'s
//  own address (then |job| does). Derivations of no address (signups, a
//  shared address) never give way to an address with more queued, except
//  while they hold more than half the tier: then a new one of them is
//  refused, and an address with nothing queued takes the newest one's place.
//
function _queueFirstTier(job) {
    if (firstTier.length >= MaxQueued) {
        _purgeGone();
    }
    if (firstTier.length >= MaxQueued) {
        if (
            NoAddressKey !== job.key &&
            0 === firstTier.countOf(job.key) &&
            firstTier.countOf(NoAddressKey) > MaxQueued / 2
        ) {
            _refuseBusy(firstTier.popNewest(NoAddressKey));
            return firstTier.push(job);
        }
        if (NoAddressKey === job.key && firstTier.countOf(NoAddressKey) > MaxQueued / 2) {
            return _refuseBusy(job);
        }
        const largest = firstTier.largestAddressKey();
        const own = firstTier.countOf(job.key);
        const ownLoses =
            null === largest ||
            (NoAddressKey !== job.key && own >= firstTier.countOf(largest));
        if (ownLoses) {
            return _refuseBusy(job);
        }
        _refuseBusy(firstTier.popNewest(largest));
    }
    firstTier.push(job);
}

//  nobody waits for this one any more: no hashing, and its attempt's
//  token back, as for a caller gone after the wait
function _dropGone(job) {
    const err = _callerGoneError();
    job.attempt.succeeded();
    job.attempt.gateError = err;
    process.nextTick(() => job.cb(err));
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
        key: (attempt && attempt.key) || NoAddressKey,
        attempt,
    };

    if (running < slots && 0 === _queued()) {
        return _start(job);
    }

    if (Tier.WithinBudget === job.tier) {
        return _queueFirstTier(job);
    }

    if (secondTier.length >= MaxQueuedOverBudget) {
        _purgeGone();
    }
    if (secondTier.length >= MaxQueuedOverBudget) {
        return _refuseBusy(job);
    }
    secondTier.push(job);
}

//  True for the errors a check gives up with without hashing
function isGateError(err) {
    return (
        !!err &&
        (ErrorCodes.Busy === err.code || ErrorReasons.ClientEnded === err.reasonCode)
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
    poolSize,
    Tier,
    MaxLaneWaitMs,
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
    _setLaneTimer: (fn, clearFn) => {
        setLaneTimer = fn || defaultTimer;
        clearLaneTimer = clearFn || (timer => clearTimeout(timer));
    },
    _setSlots: n => {
        slots = undefined === n ? gateSize() : n;
    },
    _reset: () => {
        entries.clear();
        warned.clear();
        lastSweep = 0;
        firstTier.clear();
        secondTier = [];
        running = 0;
        tier1Picks = 0;
        lanes.forEach(lane => {
            clearLaneTimer(lane.holdTimer);
            lane.queue.forEach(w => w && clearLaneTimer(w.escapeTimer));
        });
        lanes.clear();
    },
    _state: () => ({
        entries,
        warned,
        running,
        queues: [firstTier.toArray(), secondTier],
        firstTier,
        slots,
        lanes,
    }),
};
