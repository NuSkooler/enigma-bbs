'use strict';

//
//  #1224: the per-address budget on failed logins and the board-wide gate on
//  password hashing (core/login_limiter.js), on a stand-in clock and timer.
//  The wiring into User.authenticateFactor1() is tested in
//  login_limiter_auth.test.js.
//

const { strict: assert } = require('assert');

const configModule = require('../core/config.js');
const loggerModule = require('../core/logger.js');
const LoginLimiter = require('../core/login_limiter.js');
const { Errors, ErrorReasons } = require('../core/enig_error.js');

const Public = '203.0.113.9';

describe('login limiter (#1224)', function () {
    let clock;
    let savedConfig;
    let savedLog;
    let warns;
    let failedLogin;
    let trustedProxies;
    let timers;

    const minutes = n => n * 60 * 1000;
    const tick = () => new Promise(resolve => setImmediate(resolve));

    beforeEach(() => {
        clock = 1000000;
        LoginLimiter._setClock(() => clock);
        LoginLimiter._reset();

        //  a wait is recorded and runs at once, so tests read what it was
        timers = [];
        LoginLimiter._setTimer((fn, ms) => {
            timers.push(ms);
            return setImmediate(fn);
        });

        failedLogin = { perAddress: 10, perAddressWindowMinutes: 10 };
        trustedProxies = undefined; //  the default list
        savedConfig = configModule._pushTestConfig(null);
        configModule.get = () => {
            const config = { users: { failedLogin } };
            if (undefined !== trustedProxies) {
                config.trustedProxies = trustedProxies;
            } else {
                config.trustedProxies = [
                    '127.0.0.0/8',
                    '::1/128',
                    '10.0.0.0/8',
                    '172.16.0.0/12',
                    '192.168.0.0/16',
                    'fc00::/7',
                ];
            }
            return config;
        };

        warns = [];
        savedLog = loggerModule.log;
        loggerModule.log = {
            warn: (...args) => warns.push(args),
            debug: () => {},
            info: () => {},
        };
    });

    afterEach(() => {
        LoginLimiter._setClock(null);
        LoginLimiter._setTimer(null);
        LoginLimiter._setSlots();
        LoginLimiter._reset();
        configModule._popTestConfig(savedConfig);
        loggerModule.log = savedLog;
    });

    //  one check from |address|: resolves with { err, attempt, waitMs }
    function check(address, options = {}) {
        const before = timers.length;
        return new Promise(resolve => {
            LoginLimiter.beforeCheck(address, options, (err, attempt) => {
                const waitMs = timers.length > before ? timers[timers.length - 1] : 0;
                resolve({ err, attempt, waitMs });
            });
        });
    }

    //  a failed check: charged, then finished without a refund
    async function fail(address) {
        const result = await check(address);
        if (result.attempt) {
            result.attempt.finish();
        }
        return result.waitMs;
    }

    const tokensOf = address =>
        LoginLimiter._state().entries.get(LoginLimiter.addressKey(address));

    describe('the per-address budget', () => {
        it('lets 10 through, then waits 1, 2, 4, then 5 s', async () => {
            const waits = [];
            for (let i = 0; i < 16; ++i) {
                waits.push(await fail(Public));
            }
            assert.deepEqual(
                waits,
                [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1000, 2000, 4000, 5000, 5000, 5000]
            );
        });

        it('a part of a token refilled does not skip a step', async () => {
            for (let i = 0; i < 10; ++i) {
                await fail(Public);
            }
            clock += 1; //  a sliver of a token back
            assert.equal(await fail(Public), 1000);
            clock += 1;
            assert.equal(await fail(Public), 2000);
            for (const t of [0.5, 0, -0.5, -1, -2.5, -3, -9]) {
                assert.ok(LoginLimiter.waitMsFor(t) >= 1000, String(t));
            }
            assert.equal(LoginLimiter.waitMsFor(0.999), 1000);
            assert.equal(LoginLimiter.waitMsFor(-0.001), 2000);
            assert.equal(LoginLimiter.waitMsFor(-9), 5000);
            assert.equal(LoginLimiter.waitMsFor(1), 0);
        });

        it('shrinks the wait as the bucket refills, and forgets a full one', async () => {
            for (let i = 0; i < 14; ++i) {
                await fail(Public);
            }
            //  -4 tokens now; one a minute comes back
            clock += minutes(3);
            assert.equal(await fail(Public), 2000); //  -1 before this one
            clock += minutes(4);
            assert.equal(await fail(Public), 0); //  2 before this one
            clock += minutes(20);
            //  the sweep (at most once a minute) drops the refilled entry
            await check('198.51.100.1').then(r => r.attempt.finish());
            assert.equal(tokensOf(Public), undefined);
        });

        it('charges at check time: attempts in flight count', async () => {
            const pending = Array.from({ length: 14 }, () => check(Public));
            const first = await Promise.all(pending.slice(0, 10));
            assert.deepEqual(
                first.map(r => r.attempt.tier),
                new Array(10).fill(0)
            );
            //  none had finished when the later ones began: all four charged,
            //  each with the wait its place gives it
            const over = await pending[10];
            assert.equal(over.attempt.tier, 1);
            assert.deepEqual(timers, [1000]);
            first.forEach(r => r.attempt.finish());
            over.attempt.finish();
            for (const p of pending.slice(11)) {
                (await p).attempt.finish();
            }
            assert.deepEqual(timers, [1000, 2000, 4000, 5000]);
        });

        it('runs an over-budget address’s checks one at a time, in order', async () => {
            for (let i = 0; i < 10; ++i) {
                await fail(Public);
            }
            const started = [];
            const results = [];
            for (let i = 0; i < 3; ++i) {
                LoginLimiter.beforeCheck(Public, {}, (err, attempt) => {
                    started.push(i);
                    results[i] = attempt;
                });
            }
            await tick();
            await tick();
            assert.deepEqual(started, [0], 'the others wait their turn');
            assert.deepEqual(timers, [1000], 'and have not begun their wait');
            assert.equal(LoginLimiter._state().lanes.get(Public).live, 2);
            results[0].finish();
            results[0].finish(); //  once only
            await tick();
            await tick();
            assert.deepEqual(started, [0, 1]);
            results[1].finish();
            await tick();
            await tick();
            assert.deepEqual(started, [0, 1, 2]);
            results[2].finish();
            assert.deepEqual(timers, [1000, 2000, 4000]);
            assert.equal(LoginLimiter._state().lanes.size, 0, 'nothing left behind');
        });

        it('a check whose caller went while it waited its turn leaves unhashed, token back', async () => {
            for (let i = 0; i < 10; ++i) {
                await fail(Public);
            }
            const first = await check(Public);
            let gone = false;
            const second = check(Public, { isCallerGone: () => gone });
            const third = check(Public);
            gone = true;
            const before = tokensOf(Public).tokens;
            first.attempt.finish();
            const r2 = await second;
            assert.equal(r2.err.reasonCode, ErrorReasons.ClientEnded);
            assert.equal(r2.attempt, undefined);
            const r3 = await third;
            assert.ok(r3.attempt, 'the next one goes');
            //  the second's token back; it never waited
            assert.equal(Math.round((tokensOf(Public).tokens - before) * 100) / 100, 1);
            assert.deepEqual(timers, [1000, 4000], 'the third waits as charged');
            r3.attempt.finish();
            assert.equal(LoginLimiter._state().lanes.size, 0);
        });

        it('a caller behind 100 live checks from its address is answered within about 35 s', async () => {
            //  a stand-in clock and timers for the waits and the lane's own
            let virtual = 0;
            const pending = [];
            const schedule = (fn, ms) => {
                const t = { due: virtual + ms, fn };
                pending.push(t);
                return t;
            };
            const cancel = t => {
                const i = pending.indexOf(t);
                if (i >= 0) {
                    pending.splice(i, 1);
                }
            };
            LoginLimiter._setClock(() => clock + virtual);
            LoginLimiter._setTimer(schedule);
            LoginLimiter._setLaneTimer(schedule, cancel);
            try {
                const nat = '100.64.7.7';
                //  each attacker check is answered (finished) as soon as it runs
                for (let i = 0; i < 10 + 100; ++i) {
                    LoginLimiter.beforeCheck(nat, {}, (err, attempt) => attempt.finish());
                }
                let answeredAt = null;
                LoginLimiter.beforeCheck(nat, {}, (err, attempt) => {
                    answeredAt = virtual;
                    attempt.finish();
                });
                while (null === answeredAt && pending.length > 0) {
                    for (let i = 0; i < 3; ++i) {
                        await tick();
                    }
                    pending.sort((a, b) => a.due - b.due);
                    const next = pending.shift();
                    virtual = Math.max(virtual, next.due);
                    next.fn();
                    await tick();
                }
                assert.ok(null !== answeredAt, 'answered');
                assert.ok(answeredAt <= 35000, `answered after ${answeredAt} ms`);
            } finally {
                LoginLimiter._setLaneTimer(null);
            }
        });

        it('lets 30,000 waiters go ahead in linear time', async () => {
            const escapes = [];
            LoginLimiter._setLaneTimer((fn, ms) => {
                if (LoginLimiter.MaxLaneWaitMs === ms) {
                    escapes.push(fn);
                }
                return fn;
            });
            LoginLimiter._setTimer(() => ({})); //  the head never finishes its wait
            try {
                failedLogin.perAddress = 1;
                const callbacks = [];
                for (let i = 0; i < 30001; ++i) {
                    LoginLimiter.beforeCheck(Public, {}, () => callbacks.push(i));
                }
                const waiterEscapes = escapes;
                assert.equal(waiterEscapes.length, 29999);
                const t0 = Date.now();
                waiterEscapes.forEach(fn => fn());
                const ms = Date.now() - t0;
                assert.ok(ms < 5000, `${ms} ms`); //  linear: ~100 ms; quadratic was seconds
                assert.equal(LoginLimiter._state().lanes.get(Public).live, 0);
            } finally {
                LoginLimiter._setLaneTimer(null);
            }
        });

        it('drops the spent places from an address’s queue as it moves on', async () => {
            failedLogin.perAddress = 1;
            const attempts = [];
            for (let i = 0; i < 301; ++i) {
                LoginLimiter.beforeCheck(Public, {}, (err, attempt) =>
                    attempts.push(attempt)
                );
            }
            await tick();
            attempts.shift().finish(); //  the free one, not in the queue
            for (let i = 0; i < 200; ++i) {
                while (0 === attempts.length) {
                    await tick();
                }
                attempts.shift().finish();
            }
            const lane = LoginLimiter._state().lanes.get(Public);
            assert.ok(lane.queue.length - lane.head <= 100, 'what is left');
            assert.ok(lane.queue.length < 200, `${lane.queue.length} places held`);
            while (attempts.length > 0 || lane.live > 0) {
                await tick();
                attempts.splice(0).forEach(a => a.finish());
            }
        });

        it('a check that fails to start is answered with the error; the one that let it go is not', async () => {
            for (let i = 0; i < 10; ++i) {
                await fail(Public);
            }
            const first = await check(Public);
            const second = check(Public);
            const third = check(Public);
            LoginLimiter._setTimer(() => {
                LoginLimiter._setTimer((fn, ms) => {
                    timers.push(ms);
                    return setImmediate(fn);
                });
                throw new Error('timer broke');
            });
            assert.doesNotThrow(() => first.attempt.finish());
            const r2 = await second;
            assert.equal(r2.err.message, 'timer broke');
            const r3 = await third;
            assert.ok(r3.attempt, 'the lane moved on');
            r3.attempt.finish();
            assert.equal(LoginLimiter._state().lanes.size, 0);
        });

        it('a check that never finishes holds its address for at most a minute', async () => {
            for (let i = 0; i < 10; ++i) {
                await fail(Public);
            }
            //  through the lane's own (injectable) timer
            const holds = [];
            LoginLimiter._setLaneTimer((fn, ms) => {
                if (ms >= 60000) {
                    holds.push(fn);
                }
                return fn;
            });
            let next;
            try {
                await check(Public); //  never finished
                next = check(Public);
            } finally {
                LoginLimiter._setLaneTimer(null);
            }
            assert.equal(holds.length, 1);
            holds[0]();
            const r = await next;
            assert.ok(r.attempt);
            r.attempt.finish();
        });

        it('does not keep the process alive for a wait', async () => {
            for (let i = 0; i < 10; ++i) {
                await fail(Public);
            }
            LoginLimiter._setTimer(null); //  the real one
            const realSetTimeout = global.setTimeout;
            const unrefs = [];
            global.setTimeout = (fn, ms) => {
                const t = realSetTimeout(fn, 0);
                const unref = t.unref.bind(t);
                t.unref = () => {
                    unrefs.push(ms);
                    return unref();
                };
                return t;
            };
            let pending;
            try {
                pending = check(Public);
            } finally {
                global.setTimeout = realSetTimeout;
            }
            (await pending).attempt.finish();
            assert.ok(unrefs.includes(1000), `the wait is unref()d (${unrefs})`);
        });

        it('at the floor, a refund gives back only what the charge took', async () => {
            failedLogin.perAddress = 2;
            //  2 -> floor -4: the 7th charge and later take nothing
            for (let i = 0; i < 6; ++i) {
                await fail(Public);
            }
            assert.equal(tokensOf(Public).tokens, -4);
            const { attempt } = await check(Public);
            assert.equal(tokensOf(Public).tokens, -4);
            attempt.succeeded();
            attempt.finish();
            assert.equal(tokensOf(Public).tokens, -4, 'nothing to give back');
        });

        it('gives back only the attempt’s own token on success', async () => {
            for (let i = 0; i < 10; ++i) {
                await fail(Public);
            }
            const { attempt, waitMs } = await check(Public);
            assert.equal(waitMs, 1000);
            attempt.succeeded();
            attempt.succeeded(); //  once only
            attempt.finish();
            assert.ok(Math.abs(tokensOf(Public).tokens) < 0.01, 'back to 0, not full');
            assert.equal(await fail(Public), 1000);
        });

        it('a full bucket after a refund is forgotten', async () => {
            const { attempt } = await check(Public);
            attempt.succeeded();
            attempt.finish();
            assert.equal(tokensOf(Public), undefined);
        });

        it('perAddress 0 turns it off: no waits, nothing stored', async () => {
            failedLogin.perAddress = 0;
            for (let i = 0; i < 20; ++i) {
                assert.equal(await fail(Public), 0);
            }
            assert.equal(LoginLimiter._state().entries.size, 0);
        });

        it('reads the config on each check (hot reload)', async () => {
            failedLogin.perAddress = 2;
            assert.equal(await fail(Public), 0);
            assert.equal(await fail(Public), 0);
            assert.equal(await fail(Public), 1000);
            failedLogin.perAddress = 0;
            assert.equal(await fail(Public), 0);
        });

        it('a caller gone after the wait: ClientEnded, and its token back', async () => {
            for (let i = 0; i < 10; ++i) {
                await fail(Public);
            }
            let gone = false;
            const pending = check(Public, { isCallerGone: () => gone });
            gone = true; //  during the wait
            const { err, attempt, waitMs } = await pending;
            assert.equal(waitMs, 1000);
            assert.equal(attempt, undefined);
            assert.equal(err.reasonCode, ErrorReasons.ClientEnded);
            assert.ok(Math.abs(tokensOf(Public).tokens) < 0.01);
        });

        it('caps the entries; the one touched longest ago goes first', async () => {
            failedLogin.perAddress = 1000; //  no waits in the way
            await fail('198.51.100.1');
            for (let i = 0; i < LoginLimiter.MaxEntries - 1; ++i) {
                LoginLimiter.beforeCheck(
                    `10${i >> 16}.${(i >> 8) & 255}.${i & 255}.1`,
                    {},
                    () => {}
                );
            }
            await fail('198.51.100.1'); //  touched again: now the newest
            assert.equal(LoginLimiter._state().entries.size, LoginLimiter.MaxEntries);
            await fail('198.51.100.2');
            assert.equal(LoginLimiter._state().entries.size, LoginLimiter.MaxEntries);
            assert.ok(tokensOf('198.51.100.1'), 'kept');
            assert.equal(tokensOf('100.0.0.1'), undefined, 'the oldest evicted');
            //  the callbacks above run on the next tick; let them go
            await new Promise(resolve => setImmediate(resolve));
        });
    });

    describe('addresses', () => {
        it('keys IPv4-mapped IPv6 as IPv4', () => {
            assert.equal(LoginLimiter.addressKey('::ffff:1.2.3.4'), '1.2.3.4');
            assert.equal(LoginLimiter.addressKey('1.2.3.4'), '1.2.3.4');
        });

        it('keys IPv4 carried in IPv6 as IPv4, however it is written', () => {
            for (const a of [
                '::ffff:102:304',
                '0:0:0:0:0:ffff:1.2.3.4',
                '0:0:0:0:0:FFFF:0102:0304',
                '::1.2.3.4',
            ]) {
                assert.equal(LoginLimiter.addressKey(a), '1.2.3.4', a);
            }
            //  and classifies it so
            assert.ok(LoginLimiter.isSharedAddress('::ffff:7f00:1'), 'loopback');
            assert.ok(LoginLimiter.isSharedAddress('::ffff:a00:1'), 'in 10/8');
            assert.ok(!LoginLimiter.isSharedAddress('::ffff:cb00:7109'));
        });

        it('keys :: as itself, not as the zero /64', () => {
            const unspecified = LoginLimiter.addressKey('::');
            assert.equal(unspecified, '0000:0000:0000:0000:0000:0000:0000:0000/128');
            assert.notEqual(LoginLimiter.addressKey('::2:0:0:1'), unspecified);
            assert.notEqual(LoginLimiter.addressKey('::1.2.3.4'), unspecified);
        });

        it('keys IPv6 per /64, without the zone id', () => {
            const a = LoginLimiter.addressKey('2001:db8:1:2::1');
            assert.equal(a, '2001:0db8:0001:0002::/64');
            assert.equal(LoginLimiter.addressKey('2001:db8:1:2:ffff::9'), a);
            assert.notEqual(LoginLimiter.addressKey('2001:db8:1:3::1'), a);
            assert.equal(
                LoginLimiter.addressKey('fe80::1%eth0'),
                LoginLimiter.addressKey('fe80::2')
            );
        });

        it('keys NAT64 on the IPv4 address it carries', () => {
            assert.equal(LoginLimiter.addressKey('64:ff9b::203.0.113.9'), Public);
            assert.equal(LoginLimiter.addressKey('64:ff9b::cb00:7109'), Public);
        });

        it('has no key for a non-IP address', () => {
            assert.equal(LoginLimiter.addressKey('N/A'), null);
            assert.equal(LoginLimiter.addressKey(undefined), null);
        });

        it('treats loopback as shared even with an empty trustedProxies', () => {
            trustedProxies = [];
            assert.ok(LoginLimiter.isSharedAddress('127.0.0.1'));
            assert.ok(LoginLimiter.isSharedAddress('127.8.9.10'));
            assert.ok(LoginLimiter.isSharedAddress('::1'));
            assert.ok(LoginLimiter.isSharedAddress('::ffff:127.0.0.1'));
            assert.ok(!LoginLimiter.isSharedAddress('10.1.2.3'));
        });

        it('treats trustedProxies (default: private ranges) as shared', () => {
            assert.ok(LoginLimiter.isSharedAddress('10.1.2.3'));
            assert.ok(LoginLimiter.isSharedAddress('192.168.1.1'));
            assert.ok(LoginLimiter.isSharedAddress('fd00::5'));
            assert.ok(!LoginLimiter.isSharedAddress(Public));
            assert.ok(!LoginLimiter.isSharedAddress('2001:db8::1'));
        });

        it('treats a missing or non-IP address as shared', () => {
            assert.ok(LoginLimiter.isSharedAddress(undefined));
            assert.ok(LoginLimiter.isSharedAddress('N/A'));
            assert.ok(LoginLimiter.isSharedAddress(''));
        });

        it('never slows a shared address, nor stores it', async () => {
            for (const address of ['127.0.0.1', '10.0.0.5', 'N/A', undefined]) {
                for (let i = 0; i < 15; ++i) {
                    assert.equal(await fail(address), 0, String(address));
                }
            }
            assert.equal(LoginLimiter._state().entries.size, 0);
        });
    });

    describe('logging', () => {
        it('warns once per address per over-budget episode', async () => {
            for (let i = 0; i < 15; ++i) {
                await fail(Public);
            }
            assert.equal(warns.length, 1);
            assert.equal(warns[0][0].ip, Public);
            await fail('::ffff:198.51.100.77');
            failedLogin.perAddress = 1;
            await fail('::ffff:198.51.100.77');
            assert.equal(warns[1][0].ip, '198.51.100.77', 'unmapped');
            assert.ok(warns[1][1].includes('from 198.51.100.77 '));
            warns.splice(1);
            failedLogin.perAddress = 10;
            assert.ok(/trustedProxies/.test(warns[0][1]));
            assert.ok(
                /X-Forwarded-For/.test(warns[0][1]),
                'says what else the list decides'
            );

            //  recovered (dropped as full), then over again: a new episode
            clock += minutes(30);
            await fail('198.51.100.1'); //  sweeps
            for (let i = 0; i < 11; ++i) {
                await fail(Public);
            }
            assert.equal(warns.length, 2);
        });

        it('caps the addresses it remembers warning about', async () => {
            failedLogin.perAddress = 1;
            for (let i = 0; i < 300; ++i) {
                await fail(`198.51.${i >> 8}.${i & 255}`);
            }
            assert.equal(warns.length, 256);
        });
    });

    describe('the hash gate', () => {
        //  a derivation the test finishes by hand
        function job(log, name) {
            let finish;
            const started = new Promise(resolve => {
                LoginLimiter.withHashSlot(
                    done => {
                        log.push(`start ${name}`);
                        finish = done;
                        resolve();
                    },
                    (err, result) =>
                        log.push(err ? `error ${name}` : `done ${name} ${result}`)
                );
            });
            return { started, finish: (err, result) => finish(err, result || name) };
        }

        //  queue a derivation inside an attempt of |tier| (as authenticateFactor1 does)
        let nextAddress = 0;
        function inTier(tier, fn, isCallerGone) {
            failedLogin.perAddress = 1;
            const n = nextAddress++;
            const address = 1 === tier ? `198.51.${n >> 8}.${n & 255}` : null;
            return new Promise(resolve => {
                const go = () =>
                    LoginLimiter.beforeCheck(
                        address,
                        { isCallerGone },
                        (err, attempt) => {
                            assert.equal(attempt.tier, tier);
                            fn();
                            attempt.finish();
                            resolve();
                        }
                    );
                if (1 === tier) {
                    //  spend the address's one token first
                    LoginLimiter.beforeCheck(address, {}, (err, a) => {
                        a.finish();
                        go();
                    });
                } else {
                    go();
                }
            });
        }

        it('sizes itself from the libuv pool and the CPUs', () => {
            assert.equal(LoginLimiter.gateSize({}, 16), 2);
            assert.equal(LoginLimiter.gateSize({ UV_THREADPOOL_SIZE: '4' }, 16), 2);
            assert.equal(LoginLimiter.gateSize({ UV_THREADPOOL_SIZE: '1' }, 16), 1);
            assert.equal(LoginLimiter.gateSize({ UV_THREADPOOL_SIZE: '8' }, 16), 4);
            assert.equal(LoginLimiter.gateSize({ UV_THREADPOOL_SIZE: '8' }, 3), 2);
            assert.equal(LoginLimiter.gateSize({ UV_THREADPOOL_SIZE: '16' }, 1), 1);
        });

        it('reads UV_THREADPOOL_SIZE as libuv does', () => {
            const pool = LoginLimiter.poolSize;
            assert.equal(pool(undefined), 4);
            assert.equal(pool('8'), 8);
            assert.equal(pool(' 8'), 8);
            assert.equal(pool('8x'), 8);
            //  atoi(): 0 for nothing it can read, then at least 1
            assert.equal(pool('0'), 1);
            assert.equal(pool('x'), 1);
            assert.equal(pool(''), 1);
            //  at most 1024; a negative number wraps around (unsigned)
            assert.equal(pool('2000'), 1024);
            assert.equal(pool('-3'), 1024);
            assert.equal(LoginLimiter.gateSize({ UV_THREADPOOL_SIZE: '0' }, 16), 1);
            assert.equal(LoginLimiter.gateSize({ UV_THREADPOOL_SIZE: 'x' }, 16), 1);
            assert.equal(LoginLimiter.gateSize({ UV_THREADPOOL_SIZE: '99999' }, 16), 15);
        });

        it('runs at most |slots| at once; the rest wait their turn', async () => {
            LoginLimiter._setSlots(2);
            const log = [];
            const a = job(log, 'a');
            const b = job(log, 'b');
            const c = job(log, 'c');
            await a.started;
            await b.started;
            await tick();
            assert.deepEqual(log, ['start a', 'start b']);
            a.finish();
            await c.started;
            //  the freed slot is taken before a's caller hears back
            assert.deepEqual(log, ['start a', 'start b', 'start c', 'done a a']);
            b.finish();
            c.finish();
            assert.equal(LoginLimiter._state().running, 0);
        });

        it('runs an over-budget check after a within-budget one queued later', async () => {
            LoginLimiter._setSlots(1);
            const log = [];
            const first = job(log, 'first');
            await first.started;
            let over;
            let within;
            await inTier(1, () => {
                over = job(log, 'over');
            });
            await inTier(0, () => {
                within = job(log, 'within');
            });
            first.finish();
            await within.started;
            within.finish();
            await over.started;
            over.finish();
            assert.deepEqual(
                log.filter(l => l.startsWith('start')),
                ['start first', 'start within', 'start over']
            );
        });

        it('never starves the second tier while the first stays full', async () => {
            LoginLimiter._setSlots(1);
            const log = [];
            let running = job(log, 't1-0');
            await running.started;

            let over;
            await inTier(1, () => {
                over = job(log, 'over');
            });

            //  keep two first-tier jobs queued at all times
            let seq = 1;
            const pending = [];
            const topUp = async () => {
                while (pending.length < 2) {
                    const name = `t1-${seq++}`;
                    await inTier(0, () => pending.push({ name, j: job(log, name) }));
                }
            };
            await topUp();

            let overStarted = false;
            over.started.then(() => {
                overStarted = true;
            });

            for (let i = 0; i < 10 && !overStarted; ++i) {
                running.finish();
                await tick();
                await tick();
                if (overStarted) {
                    break;
                }
                const next = pending.shift();
                await next.j.started;
                running = next.j;
                await topUp();
            }

            assert.ok(overStarted, 'the second-tier job ran');
            const starts = log.filter(l => l.startsWith('start'));
            assert.ok(
                starts.indexOf('start over') <= LoginLimiter.Tier2Every,
                starts.join(', ')
            );
            over.finish();
            pending.forEach(p => p.j.started.then(() => p.j.finish()));
            for (let i = 0; i < 5; ++i) {
                await tick();
            }
        });

        //  a derivation that only says it ran, and ends when |release()| is called
        function held(log, name, releases) {
            return () =>
                LoginLimiter.withHashSlot(
                    done => {
                        log.push(`start ${name}`);
                        releases.push(done);
                    },
                    e =>
                        log.push(
                            e
                                ? `${e.code === Errors.Busy().code ? 'busy' : 'error'} ${name}`
                                : `done ${name}`
                        )
                );
        }

        async function drain(releases) {
            for (let i = 0; i < 1000 && releases.length > 0; ++i) {
                releases.shift()(null, Buffer.alloc(1));
                await tick();
            }
        }

        it('Busy past MaxQueued in the first tier, for that derivation only', async () => {
            LoginLimiter._setSlots(1);
            const log = [];
            const releases = [];
            held(log, 'running', releases)();
            for (let i = 0; i < LoginLimiter.MaxQueued; ++i) {
                held(log, `q${i}`, releases)();
            }
            held(log, 'extra', releases)();
            await tick();
            assert.ok(log.includes('busy extra'));
            assert.equal(log.filter(l => l.startsWith('busy')).length, 1);
            await drain(releases);
            assert.equal(LoginLimiter._state().running, 0);
            assert.equal(
                log.filter(l => l.startsWith('done')).length,
                1 + LoginLimiter.MaxQueued
            );
        });

        it('a full second tier answers Busy to the second tier only, token back', async () => {
            LoginLimiter._setSlots(1);
            const log = [];
            const releases = [];
            held(log, 'running', releases)();
            for (let i = 0; i < LoginLimiter.MaxQueuedOverBudget; ++i) {
                await inTier(1, held(log, `over${i}`, releases));
            }
            assert.equal(
                LoginLimiter._state().queues[1].length,
                LoginLimiter.MaxQueuedOverBudget
            );

            //  one more over budget: Busy, and its token back
            const n = nextAddress;
            await inTier(1, held(log, 'over-extra', releases));
            await tick();
            assert.ok(log.includes('busy over-extra'));
            const key = `198.51.${n >> 8}.${n & 255}`;
            const entry = LoginLimiter._state().entries.get(key);
            assert.ok(Math.abs(entry.tokens) < 0.01, 'only the first charge stands');

            //  within budget, and no login at all: admitted
            await inTier(0, held(log, 'within', releases));
            held(log, 'no-login', releases)();
            await tick();
            assert.ok(!log.includes('busy within'));
            assert.ok(!log.includes('busy no-login'));
            await drain(releases);
            assert.ok(log.includes('done within'));
            assert.ok(log.includes('done no-login'));
            assert.equal(LoginLimiter._state().running, 0);
        });

        it('300 parallel attempts from one address cannot make another get Busy', async () => {
            LoginLimiter._setSlots(2);
            const log = [];
            const releases = [];
            const attacker = '198.51.100.66';
            const attempts = [];
            for (let i = 0; i < 312; ++i) {
                LoginLimiter.beforeCheck(attacker, {}, (err, attempt) => {
                    attempts.push(attempt);
                    held(log, `a${i}`, releases)();
                });
            }
            for (let i = 0; i < 5; ++i) {
                await tick();
            }
            const { queues, lanes } = LoginLimiter._state();
            assert.ok(queues[1].length <= 1, `${queues[1].length} over budget queued`);
            assert.equal(lanes.get(attacker).live, 312 - 11);

            //  a clean address, and a signup's derivation
            LoginLimiter.beforeCheck('203.0.113.9', {}, (err, attempt) => {
                assert.ifError(err);
                assert.equal(attempt.tier, 0);
                held(log, 'clean', releases)();
                attempt.finish();
            });
            held(log, 'signup', releases)();
            await tick();
            await tick();
            assert.ok(
                !log.some(l => l.startsWith('busy')),
                log.filter(l => l.startsWith('busy')).join()
            );

            //  let the clean ones through, then forget the rest
            for (
                let i = 0;
                i < 40 && !(log.includes('done clean') && log.includes('done signup'));
                ++i
            ) {
                releases.shift()(null, Buffer.alloc(1));
                await tick();
            }
            assert.ok(log.includes('done clean'));
            assert.ok(log.includes('done signup'));
            attempts.forEach(a => a.finish());
        });

        it('a flood of addresses within budget can not keep out another, nor a signup', async () => {
            LoginLimiter._setSlots(1);
            const log = [];
            const releases = [];
            held(log, 'running', releases)();
            const attempts = [];
            const begin = (address, name) =>
                LoginLimiter.beforeCheck(address, {}, (err, attempt) => {
                    assert.equal(attempt.tier, 0);
                    attempts.push(attempt);
                    held(log, name, releases)();
                });
            //  26 /64s, 10 checks each: more than the first tier holds
            for (let a = 0; a < 26; ++a) {
                for (let i = 0; i < 10; ++i) {
                    begin(`2001:db8:0:${a.toString(16)}::1`, `flood${a}-${i}`);
                }
            }
            for (let i = 0; i < 5; ++i) {
                await tick();
            }
            begin('192.0.2.77', 'clean');
            held(log, 'signup', releases)();
            for (let i = 0; i < 5; ++i) {
                await tick();
            }
            const busy = log.filter(l => l.startsWith('busy'));
            assert.ok(busy.length > 0, 'the tier overflowed');
            assert.ok(
                busy.every(l => /^busy flood/.test(l)),
                `Busy only for the flood: ${busy.join(', ')}`
            );
            //  served in turn: they are not last in line either
            for (let i = 0; i < 60 && releases.length > 0; ++i) {
                releases.shift()(null, Buffer.alloc(1));
                await tick();
            }
            assert.ok(log.includes('done clean'), 'clean served within 60 slots');
            assert.ok(log.includes('done signup'), 'signup served within 60 slots');
            attempts.forEach(a => a.finish());
            await drain(releases);
        });

        it('serves derivations of no address every other pick, next to many addresses', async () => {
            LoginLimiter._setSlots(1);
            const log = [];
            const releases = [];
            const attempts = [];
            held(log, 'running', releases)();
            for (let a = 0; a < 100; ++a) {
                LoginLimiter.beforeCheck(
                    `198.51.${a >> 8}.${a & 255}`,
                    {},
                    (err, attempt) => {
                        attempts.push(attempt);
                        held(log, `keyed${a}`, releases)();
                    }
                );
            }
            await tick();
            await tick();
            for (let i = 0; i < 10; ++i) {
                held(log, `signup${i}`, releases)(); //  or a proxied login
            }
            for (let i = 0; i < 20; ++i) {
                releases.shift()(null, Buffer.alloc(1));
                await tick();
            }
            const signupsStarted = log.filter(l => /^start signup/.test(l)).length;
            assert.ok(signupsStarted >= 9, `${signupsStarted} of 10 served in 20 picks`);
            attempts.forEach(a => a.finish());
            await drain(releases);
        });

        it('a flood of no-address derivations can not keep out an address', async () => {
            LoginLimiter._setSlots(1);
            const log = [];
            const releases = [];
            held(log, 'running', releases)();
            for (let i = 0; i < LoginLimiter.MaxQueued; ++i) {
                held(log, `shared${i}`, releases)(); //  a flood through a shared address
            }
            let attempt;
            LoginLimiter.beforeCheck('192.0.2.77', {}, (err, a) => {
                attempt = a;
                held(log, 'clean', releases)();
            });
            for (let i = 0; i < 3; ++i) {
                await tick();
            }
            assert.ok(!log.includes('busy clean'), 'admitted');
            assert.deepEqual(
                log.filter(l => l.startsWith('busy')),
                [`busy shared${LoginLimiter.MaxQueued - 1}`],
                'the newest shared one gave way'
            );
            attempt.finish();
            await drain(releases);
            assert.ok(log.includes('done clean'));
        });

        it('past MaxQueued addresses, a newcomer pushes out the latest in turn, not the next', async () => {
            LoginLimiter._setSlots(1);
            const log = [];
            const releases = [];
            const attempts = [];
            held(log, 'running', releases)();
            const begin = (address, name) =>
                LoginLimiter.beforeCheck(address, {}, (err, attempt) => {
                    attempts.push(attempt);
                    held(log, name, releases)();
                });
            for (let a = 0; a < LoginLimiter.MaxQueued; ++a) {
                begin(`198.51.${a >> 8}.${a & 255}`, `k${a}`);
            }
            await tick();
            await tick();
            begin('192.0.2.77', 'newcomer');
            await tick();
            await tick();
            assert.deepEqual(
                log.filter(l => l.startsWith('busy')),
                [`busy k${LoginLimiter.MaxQueued - 1}`]
            );
            releases.shift()(null, Buffer.alloc(1));
            await tick();
            assert.ok(log.includes('start k0'), 'the next in turn still goes next');
            attempts.forEach(a => a.finish());
            await drain(releases);
        });

        it('a sustained no-address flood can not turn keyed logins away', async () => {
            //  one stand-in clock for the waits, the lane and the hashing
            let virtual = 0;
            let pending = [];
            const schedule = (fn, ms) => {
                const t = { due: virtual + ms, fn, dead: false };
                pending.push(t);
                return t;
            };
            const cancel = t => {
                if (t) {
                    t.dead = true;
                }
            };
            LoginLimiter._setClock(() => clock + virtual);
            LoginLimiter._setTimer(schedule);
            LoginLimiter._setLaneTimer(schedule, cancel);
            LoginLimiter._setSlots(2);
            const derive = done => schedule(() => done(null, Buffer.alloc(1)), 50); //  40/s
            try {
                const until = 30000;
                const flood = { hashed: 0, busy: 0 };
                const keyed = { hashed: 0, busy: 0 };
                //  ~10x what the gate serves, at times that are not multiples
                //  of the hash time
                const arrive = () => {
                    if (virtual < until) {
                        LoginLimiter.withHashSlot(
                            derive,
                            e => ++flood[e ? 'busy' : 'hashed']
                        );
                        schedule(arrive, 2.47);
                    }
                };
                let n = 0;
                const login = () => {
                    if (virtual < until) {
                        LoginLimiter.beforeCheck(
                            `192.0.2.${1 + (n++ % 5)}`,
                            {},
                            (err, attempt) =>
                                LoginLimiter.withHashSlot(derive, e => {
                                    ++keyed[e ? 'busy' : 'hashed'];
                                    attempt.finish();
                                })
                        );
                        schedule(login, 2013);
                    }
                };
                arrive();
                schedule(login, 1007);
                while (pending.length > 0 && virtual < until + 10000) {
                    await tick();
                    pending = pending.filter(t => !t.dead);
                    if (0 === pending.length) {
                        break;
                    }
                    let next = pending[0];
                    for (const t of pending) {
                        if (t.due < next.due) {
                            next = t;
                        }
                    }
                    next.dead = true;
                    virtual = Math.max(virtual, next.due);
                    next.fn();
                }
                await tick();
                assert.ok(keyed.hashed >= 14, JSON.stringify(keyed));
                assert.equal(keyed.busy, 0, 'no keyed login turned away');
                assert.ok(flood.busy > 0, 'the flood is what gave way');
            } finally {
                LoginLimiter._setLaneTimer(null);
            }
        });

        it('drops gone callers from a full queue before answering Busy', async () => {
            LoginLimiter._setSlots(1);
            const log = [];
            const releases = [];
            held(log, 'running', releases)();
            let gone = false;
            for (let i = 0; i < LoginLimiter.MaxQueued; ++i) {
                await inTier(0, held(log, `q${i}`, releases), () => gone);
            }
            gone = true;
            held(log, 'new', releases)();
            await tick();
            assert.ok(!log.includes('busy new'));
            assert.equal(
                log.filter(l => l.startsWith('error q')).length,
                LoginLimiter.MaxQueued
            );
            await drain(releases);
            assert.ok(log.includes('done new'));
        });

        it('runs a queued derivation and its callback in the caller’s own context', async () => {
            const { AsyncLocalStorage } = require('node:async_hooks');
            const als = new AsyncLocalStorage();
            LoginLimiter._setSlots(1);
            let finishA;
            const seen = {};
            als.run('a', () =>
                LoginLimiter.withHashSlot(
                    done => {
                        finishA = done;
                    },
                    () => {
                        seen.aCb = als.getStore();
                    }
                )
            );
            const bDone = new Promise(resolve =>
                als.run('b', () =>
                    LoginLimiter.withHashSlot(
                        done => {
                            seen.bDerive = als.getStore();
                            done(null, 'x');
                        },
                        () => {
                            seen.bCb = als.getStore();
                            resolve();
                        }
                    )
                )
            );
            //  a ends from a's context; b starts from inside it
            als.run('a', () => finishA(null, 'y'));
            await bDone;
            assert.deepEqual(seen, { aCb: 'a', bDerive: 'b', bCb: 'b' });
        });

        it('drops a check whose caller went while it waited, without hashing', async () => {
            LoginLimiter._setSlots(1);
            const log = [];
            const first = job(log, 'first');
            await first.started;
            let gone = false;
            let err;
            await inTier(
                0,
                () => {
                    LoginLimiter.withHashSlot(
                        () => log.push('start dropped'),
                        e => {
                            err = e;
                        }
                    );
                },
                () => gone
            );
            const next = job(log, 'next');
            gone = true;
            first.finish();
            await next.started;
            assert.ok(!log.includes('start dropped'));
            await tick();
            assert.equal(err.reasonCode, ErrorReasons.ClientEnded);
            next.finish();
        });

        it('gives the slot back once when a derivation throws', async () => {
            LoginLimiter._setSlots(1);
            const errs = [];
            LoginLimiter.withHashSlot(
                () => {
                    throw new TypeError('bad input');
                },
                e => errs.push(e)
            );
            assert.equal(LoginLimiter._state().running, 0);
            await tick();
            assert.equal(errs.length, 1);
            assert.equal(errs[0].message, 'bad input');

            //  and a derivation that calls back twice is let go once
            const log = [];
            let doneFn;
            LoginLimiter.withHashSlot(
                done => {
                    doneFn = done;
                },
                (e, r) => log.push(r)
            );
            doneFn(null, 'one');
            doneFn(null, 'two');
            assert.deepEqual(log, ['one']);
            assert.equal(LoginLimiter._state().running, 0);

            //  the gate still works
            const j = job(log, 'after');
            await j.started;
            j.finish();
            assert.equal(LoginLimiter._state().running, 0);
        });
    });
});
