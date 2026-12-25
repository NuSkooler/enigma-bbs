'use strict';

//
//  The import watchdog (issue #1102), as ftn_export_watchdog.test.js is for
//  the export: a toss that runs past it cannot be interrupted, so it is
//  reported and another does not start over the same inbound directories.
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
    let mod;

    before(() => h.setup('ftnimportwatchdog'));
    after(async () => {
        await new Promise(resolve => mod.shutdown(resolve));
        await h.teardown();
    });

    it('a second toss does not start while the first runs past the watchdog', async () => {
        mod = h.makeModule();
        mod.importWatchdogMs = WATCHDOG_MS;

        //  A toss that runs until the test lets it end
        const running = [];
        mod.maybeAutoCreateAreas = cb => running.push(cb);
        mod.importFromDirectory = (type, dir, cb) => cb(null);
        mod.sweepTransitFiles = cb => cb(null);

        await new Promise((resolve, reject) =>
            mod.startup(err => (err ? reject(err) : resolve()))
        );
        const trigger = () => Events.emit(SystemEvents.NewInboundBSO);

        trigger();
        await wait(WATCHDOG_MS * 5);
        trigger();
        assert.equal(running.length, 1, 'the second toss is turned away');
        assert.ok(
            h.logged.some(l => 'error' === l.level && /still running/.test(l.a[1])),
            'the long toss is reported'
        );

        running[0]();
        for (let i = 0; i < 100 && running.length < 2; ++i) {
            await wait(5);
            trigger();
        }
        assert.equal(running.length, 2, 'a toss can start once the first has ended');
        running[1]();
        await wait(WATCHDOG_MS);
    });
});
