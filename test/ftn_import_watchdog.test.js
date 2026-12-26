'use strict';

//
//  The import watchdog (issue #1102), as ftn_export_watchdog.test.js is for
//  the export: a toss that runs past it cannot be interrupted, so it is
//  reported and another does not start over the same inbound directories.
//
//  A trigger that arrives while a toss runs is not lost: one more toss runs
//  when it ends, however many triggers arrived, and none after shutdown.
//

const { strict: assert } = require('assert');

const Events = require('../core/events.js');
const SystemEvents = require('../core/system_events.js');
const { createHarness } = require('./ftn_export_harness.js');

const WATCHDOG_MS = 20;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

describe('ftn_bso — import watchdog (#1102)', function () {
    this.timeout(10000);

    const h = createHarness();
    const modules = [];

    before(() => h.setup('ftnimportwatchdog'));
    after(async () => {
        for (const mod of modules) {
            if (!mod.shuttingDown) {
                await new Promise(resolve => mod.shutdown(resolve));
            }
        }
        await h.teardown();
    });

    //  A started module whose tosses each run until the test ends them:
    //  |running| holds the callback of every toss started so far.
    async function startModule() {
        const mod = h.makeModule();
        modules.push(mod);
        mod.importWatchdogMs = WATCHDOG_MS;

        const running = [];
        mod.maybeAutoCreateAreas = cb => running.push(cb);
        mod.importFromDirectory = (type, dir, cb) => cb(null);
        mod.sweepTransitFiles = cb => cb(null);

        await new Promise((resolve, reject) =>
            mod.startup(err => (err ? reject(err) : resolve()))
        );
        return { mod, running };
    }

    const trigger = () => Events.emit(SystemEvents.NewInboundBSO);

    //  Every test starts its own module, and each listens for the same event:
    //  shut the last one down before starting the next.
    afterEach(async () => {
        const mod = modules[modules.length - 1];
        if (mod && !mod.shuttingDown) {
            await new Promise(resolve => mod.shutdown(resolve));
        }
    });

    async function waitForTosses(running, count) {
        for (let i = 0; i < 100 && running.length < count; ++i) {
            await wait(5);
        }
    }

    it('a second toss does not start while the first runs past the watchdog', async () => {
        const { running } = await startModule();

        trigger();
        await wait(WATCHDOG_MS * 5);
        trigger();
        assert.equal(running.length, 1, 'the second toss is turned away');
        assert.ok(
            h.logged.some(l => 'error' === l.level && /still running/.test(l.a[1])),
            'the long toss is reported'
        );

        running[0]();
        await waitForTosses(running, 2);
        assert.equal(running.length, 2, 'a toss starts once the first has ended');
        running[1]();
        await wait(WATCHDOG_MS);
        assert.equal(running.length, 2, 'and no more than one');
    });

    it('many triggers during a toss give exactly one more toss, with no new trigger', async () => {
        const { running } = await startModule();

        trigger();
        for (let i = 0; i < 5; ++i) {
            trigger();
        }
        assert.equal(running.length, 1);

        running[0]();
        await waitForTosses(running, 2);
        assert.equal(running.length, 2, 'the toss runs again for what arrived');

        running[1]();
        await wait(WATCHDOG_MS * 2);
        assert.equal(running.length, 2, 'one follow-up, not one per trigger');
    });

    it('a toss with no trigger during it is not followed by another', async () => {
        const { running } = await startModule();

        trigger();
        assert.equal(running.length, 1);
        running[0]();
        await wait(WATCHDOG_MS * 2);
        assert.equal(running.length, 1);
    });

    it('no follow-up toss starts after shutdown', async () => {
        const { mod, running } = await startModule();

        trigger();
        trigger();
        assert.equal(running.length, 1);

        await new Promise(resolve => mod.shutdown(resolve));
        running[0]();
        await wait(WATCHDOG_MS * 2);
        assert.equal(
            running.length,
            1,
            'the toss asked for before shutdown does not run'
        );
    });
});
