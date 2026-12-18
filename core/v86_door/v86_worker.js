/* jslint node: true */
'use strict';

/**
 * v86_worker.js
 *
 * Worker thread that runs a v86 x86 emulator instance for a single DOS door session.
 * Spawned by v86_door.js via worker_threads. Communicates with the main thread via
 * MessagePort for I/O and lifecycle events.
 *
 * workerData shape:
 * {
 *   imageSab:     SharedArrayBuffer - door disk image (hda / C:), shared across sessions
 *   floppyBuffer: Buffer   - 1.44MB FAT12 floppy image with drop file (fda / A:)
 *   memoryMb:     number   - guest RAM in MB (default 64)
 *   biosPath:     string   - path to SeaBIOS image
 *   vgaBiosPath:  string   - path to VGA BIOS image
 * }
 *
 * MessagePort protocol (worker → parent):
 *   { type: 'ready' }                      - emulator loaded, serial I/O active
 *   { type: 'output', data: Buffer }        - bytes from COM1 (serial0-output-byte)
 *   { type: 'stopped', elapsed: number }   - emulator halted, worker will exit
 *   { type: 'error', message: string }     - fatal error before ready
 *
 * MessagePort protocol (parent → worker):
 *   { type: 'input', data: Buffer }        - bytes to send to COM1
 *   { type: 'carrier', present: boolean }  - raise or drop DCD on COM1 (the caller hung
 *                                            up); once dropped, no more output is sent
 *   { type: 'stop' }                       - request clean shutdown
 */

const { isMainThread, workerData, parentPort } = require('worker_threads');

//  module_util.js' initializeModules() require()s every *.js under core/
//  to look for an optional moduleInitialize export. Without this guard the
//  top-level worker setup below would run in the main thread, where
//  workerData / parentPort are null, and crash with a TypeError.
if (isMainThread) {
    return;
}

// v86's Ba() helper checks `buffer instanceof ArrayBuffer`. SharedArrayBuffer is not
// a subtype of ArrayBuffer in JS, so SAB-backed hda buffers fail that check.
// Patch Symbol.hasInstance before requiring v86 so both types pass.
Object.defineProperty(ArrayBuffer, Symbol.hasInstance, {
    value(v) {
        return (
            v !== null &&
            typeof v === 'object' &&
            (v.constructor === ArrayBuffer || v.constructor === SharedArrayBuffer)
        );
    },
    configurable: true,
    writable: true,
});

const { readFileSync } = require('fs');
const { HaltDetector } = require('./halt_detector.js');

const t0 = Date.now();

// ─── Load BIOS files ──────────────────────────────────────────────────────────

let biosBuffer;
let vgaBiosBuffer;
try {
    biosBuffer = readFileSync(workerData.biosPath);
    vgaBiosBuffer = readFileSync(workerData.vgaBiosPath);
} catch (err) {
    parentPort.postMessage({
        type: 'error',
        message: `Cannot read BIOS: ${err.message}`,
    });
    process.exit(1);
}

// ─── Start emulator ───────────────────────────────────────────────────────────

let V86;
let v86WasmPath;
try {
    ({ V86 } = require('v86'));
    // Resolve the WASM file relative to the v86 package — not relative to CWD
    v86WasmPath = require('path').join(
        require('path').dirname(require.resolve('v86')),
        'v86.wasm'
    );
} catch (err) {
    parentPort.postMessage({ type: 'error', message: `Cannot load v86: ${err.message}` });
    process.exit(1);
}

const memoryMb = workerData.memoryMb || 64;

const floppyBuf = workerData.floppyBuffer;

const emulator = new V86({
    wasm_path: v86WasmPath,
    bios: {
        buffer: biosBuffer.buffer.slice(
            biosBuffer.byteOffset,
            biosBuffer.byteOffset + biosBuffer.byteLength
        ),
    },
    vga_bios: {
        buffer: vgaBiosBuffer.buffer.slice(
            vgaBiosBuffer.byteOffset,
            vgaBiosBuffer.byteOffset + vgaBiosBuffer.byteLength
        ),
    },

    // HDD: door image (C: in FreeDOS) backed by SharedArrayBuffer shared across all
    // concurrent sessions for this image. Writes go directly into the SAB; the parent
    // thread serializes flushing the SAB back to disk after each session ends.
    // Note: cross-instance write races are possible (Option A — see v86_door.js).
    hda: {
        buffer: workerData.imageSab,
        async: false,
    },

    // Floppy: per-session drop file image (A: in FreeDOS) — omitted when no drop file
    ...(floppyBuf.byteLength > 0
        ? {
              fda: {
                  buffer: floppyBuf.buffer.slice(
                      floppyBuf.byteOffset,
                      floppyBuf.byteOffset + floppyBuf.byteLength
                  ),
                  async: false,
              },
          }
        : {}),

    // Boot from HDD first. Without this, v86 defaults to floppy-first (boot_order 801)
    // when fda is set. Our FAT12 floppy has a valid 0x55AA boot signature (written by fatfs)
    // but no bootable code — the CPU would execute garbage and hang.
    boot_order: 786,

    memory_size: memoryMb * 1024 * 1024,
    vga_memory_size: 2 * 1024 * 1024,

    screen_dummy: true,
    autostart: true,
    disable_keyboard: true,
    disable_mouse: true,
});

// ─── Lifecycle ────────────────────────────────────────────────────────────────

//  DCD on COM1: up until the parent says the caller is gone. DSR and CTS stay
//  up regardless, as a modem that lost the line still has them.
let carrier = true;
let loaded = false;

emulator.add_listener('emulator-loaded', () => {
    loaded = true;
    // Assert DCD + DSR + CTS on COM1 so door games see a live connection
    emulator.serial_set_carrier_detect(0, carrier);
    emulator.serial_set_data_set_ready(0, true);
    emulator.serial_set_clear_to_send(0, true);
    parentPort.postMessage({ type: 'ready' });
});

// ─── Serial I/O ───────────────────────────────────────────────────────────────

// Buffer serial output and flush in batches — one postMessage per byte would
// generate hundreds of cross-thread messages per second during ANSI rendering.
let outputBuf = [];
let flushTimer = null;

emulator.add_listener('serial0-output-byte', byte => {
    if (!carrier) {
        return; //  no one to see it: the parent drops it anyway
    }
    outputBuf.push(byte);
    if (!flushTimer) {
        flushTimer = setTimeout(() => {
            parentPort.postMessage({ type: 'output', data: Buffer.from(outputBuf) });
            outputBuf = [];
            flushTimer = null;
        }, 5);
    }
});

parentPort.on('message', msg => {
    switch (msg.type) {
        case 'input':
            emulator.serial0_send(Buffer.from(msg.data).toString('binary'));
            break;

        case 'carrier':
            carrier = !!msg.present;
            if (loaded) {
                emulator.serial_set_carrier_detect(0, carrier);
            }
            if (!carrier) {
                //  the door should now save and exit, and FreeDOS power off:
                //  notice the halt sooner
                haltSoonerWithoutCarrier();
            }
            break;

        case 'stop':
            shutdown();
            break;

        default:
            break;
    }
});

// ─── Shutdown ────────────────────────────────────────────────────────────────

let shutdownStarted = false;

function shutdown() {
    if (shutdownStarted) return;
    shutdownStarted = true;
    emulator.stop();
    //  give the batched serial output (5 ms flush timer) time to reach the
    //  parent before 'stopped', and the emulator its next tick to stop
    setTimeout(() => {
        const elapsed = Date.now() - t0;
        parentPort.postMessage({ type: 'stopped', elapsed });
        process.exit(0);
    }, 500);
}

emulator.add_listener('emulator-stopped', () => {
    shutdown();
});

// Detect CPU halt: FDAPM POWEROFF ends in CLI; HLT (SeaBIOS's APM power off),
// which never fires 'emulator-stopped'. v86 sends 'cpu-event-halt' when HLT
// runs with interrupts off: with no NMI in v86 the guest can never resume, so
// end the session at once. (On the next turn of the event loop: the event is
// sent from inside the emulator's own step, which shutdown() then stops.)
emulator.add_listener('cpu-event-halt', () => {
    setImmediate(shutdown);
});

// Fallback: a guest that stops without that event leaves the instruction
// counter standing still. So can a live guest that waits in STI; HLT with the
// timer interrupt masked, for COM1 or the keyboard -- ending that would cut a
// caller off -- so with a caller on the line the fallback waits as long as it
// always has (10 s). Once the carrier is gone no one is waiting: 2 s.
const HALT_POLL_MS = 1000;
const HALT_TICKS_REQUIRED = 10; //  10 × 1s without progress
const HALT_TICKS_REQUIRED_NO_CARRIER = 2;

const haltDetector = new HaltDetector({ ticksRequired: HALT_TICKS_REQUIRED });

const haltTimer = setInterval(() => {
    if (haltDetector.sample(emulator.get_instruction_counter())) {
        clearInterval(haltTimer);
        shutdown();
    }
}, HALT_POLL_MS);

function haltSoonerWithoutCarrier() {
    haltDetector.ticksRequired = HALT_TICKS_REQUIRED_NO_CARRIER;
}
