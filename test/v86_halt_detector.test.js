'use strict';

const { strict: assert } = require('assert');

const { HaltDetector } = require('../core/v86_door/halt_detector.js');

//  feed samples, returning the index of the first sample that reports a halt
//  (or -1)
function firstHalt(detector, samples) {
    for (let i = 0; i < samples.length; i++) {
        if (detector.sample(samples[i])) {
            return i;
        }
    }
    return -1;
}

describe('v86 HaltDetector', () => {
    it('does not report a halt before the guest has booted', () => {
        const d = new HaltDetector({ ticksRequired: 3 });
        //  the counter reads 0 until the emulator has loaded
        assert.equal(firstHalt(d, [0, 0, 0, 0, 0, 500, 500, 500, 500]), -1);
    });

    it('reports a halt after ticksRequired samples without progress', () => {
        const d = new HaltDetector({ ticksRequired: 3 });
        //  index 2 is the first repeat: halted on the third repeat
        assert.equal(firstHalt(d, [2e6, 3e6, 3e6, 3e6, 3e6, 3e6]), 4);
    });

    it('does not report a guest that keeps moving, however slowly', () => {
        const d = new HaltDetector({ ticksRequired: 3 });
        //  an idle guest in STI; HLT only runs the timer interrupt
        const samples = [];
        for (let i = 0; i < 100; i++) {
            samples.push(5_000_000 + i * 7000);
        }
        assert.equal(firstHalt(d, samples), -1);
    });

    it('starts counting again after progress', () => {
        const d = new HaltDetector({ ticksRequired: 3 });
        assert.equal(firstHalt(d, [2e6, 2e6, 2e6, 4e6, 4e6, 4e6]), -1);
        assert.equal(d.sample(4e6), true);
    });

    it('still detects a halt after the 32-bit counter wrapped below the boot gate', () => {
        const d = new HaltDetector({ ticksRequired: 3 });
        assert.equal(firstHalt(d, [3e9, 4.2e9, 500, 500, 500, 500]), 5);
    });

    it('honours a lower ticksRequired set mid-run', () => {
        const d = new HaltDetector({ ticksRequired: 3 });
        assert.equal(firstHalt(d, [2e6, 3e6, 3e6]), -1);
        d.ticksRequired = 2;
        assert.equal(d.sample(3e6), true);
    });
});
