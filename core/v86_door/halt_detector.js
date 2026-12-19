/* jslint node: true */
'use strict';

/**
 * halt_detector.js
 *
 * Decides from periodic samples of v86's instruction counter whether the guest
 * CPU has stopped for good. Used by v86_worker.js as a fallback to v86's
 * 'cpu-event-halt' event, which fires on CLI; HLT.
 *
 * A live guest nearly always advances the counter: DOS waiting at a prompt
 * busy-polls, and a guest idling in STI; HLT still runs the timer interrupt
 * (18.2 Hz under DOS). The exception is a guest idling in STI; HLT with the
 * timer interrupt masked, waiting for another one: so the caller picks how
 * long a still counter must last (ticksRequired).
 *
 * The poll only starts counting once the guest has run minInstructions; a
 * guest that stops before that is left to 'cpu-event-halt' and the door's
 * start timeout.
 *
 * The counter is a 32-bit value that wraps every few seconds at full speed, so
 * the "has booted" gate is latched rather than tested against each sample.
 */

const DEFAULT_MIN_INSTRUCTIONS = 1_000_000;

class HaltDetector {
    //  ticksRequired: consecutive samples without progress before the guest
    //  counts as halted
    constructor({ ticksRequired, minInstructions = DEFAULT_MIN_INSTRUCTIONS }) {
        this.ticksRequired = ticksRequired;
        this.minInstructions = minInstructions;
        this.lastCount = null;
        this.ticks = 0;
        this.booted = false;
    }

    //  Returns true once the counter has not moved for ticksRequired samples
    //  in a row after the guest booted.
    sample(count) {
        if (count > this.minInstructions) {
            this.booted = true;
        }
        if (this.booted && count === this.lastCount) {
            this.ticks++;
        } else {
            this.ticks = 0;
        }
        this.lastCount = count;
        return this.ticks >= this.ticksRequired;
    }
}

module.exports = { HaltDetector };
