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
            const results = await Promise.all(
                Array.from({ length: 14 }, () => check(Public))
            );
            //  none had finished when the later ones began
            assert.deepEqual(timers, [1000, 2000, 4000, 5000]);
            assert.deepEqual(
                results.map(r => r.attempt.tier),
                [...new Array(10).fill(0), 1, 1, 1, 1]
            );
            results.forEach(r => r.attempt.finish());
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
            const { err, attempt, waitMs } = await check(Public, {
                isCallerGone: () => true,
            });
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
        function inTier(tier, fn, isCallerGone) {
            failedLogin.perAddress = 1;
            const address =
                1 === tier ? `198.51.100.${Math.floor(Math.random() * 250)}` : null;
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

        const tick = () => new Promise(resolve => setImmediate(resolve));

        it('sizes itself from the libuv pool and the CPUs', () => {
            assert.equal(LoginLimiter.gateSize({}, 16), 2);
            assert.equal(LoginLimiter.gateSize({ UV_THREADPOOL_SIZE: '4' }, 16), 2);
            assert.equal(LoginLimiter.gateSize({ UV_THREADPOOL_SIZE: '1' }, 16), 1);
            assert.equal(LoginLimiter.gateSize({ UV_THREADPOOL_SIZE: '8' }, 16), 4);
            assert.equal(LoginLimiter.gateSize({ UV_THREADPOOL_SIZE: '8' }, 3), 2);
            assert.equal(LoginLimiter.gateSize({ UV_THREADPOOL_SIZE: '16' }, 1), 1);
            assert.equal(LoginLimiter.gateSize({ UV_THREADPOOL_SIZE: 'x' }, 16), 2);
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

        it('fails at once with Busy, for anyone, past MaxQueued waiting', async () => {
            LoginLimiter._setSlots(1);
            const log = [];
            const first = job(log, 'first');
            await first.started;
            const queued = [];
            for (let i = 0; i < LoginLimiter.MaxQueued; ++i) {
                queued.push(job(log, `q${i}`));
            }
            const err = await new Promise(resolve =>
                LoginLimiter.withHashSlot(
                    () => assert.fail('must not run'),
                    e => resolve(e)
                )
            );
            assert.equal(err.code, Errors.Busy().code);
            assert.ok(LoginLimiter.isGateError(err));
            assert.equal(err.ip, undefined);

            //  drain
            first.finish();
            for (const q of queued) {
                await q.started;
                q.finish();
            }
            assert.equal(LoginLimiter._state().running, 0);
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
