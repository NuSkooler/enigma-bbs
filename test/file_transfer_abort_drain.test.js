'use strict';

const { strict: assert } = require('assert');
const fs = require('fs');
const os = require('os');
const paths = require('path');

const pty = require('node-pty');
const Events = require('../core/events.js');
const FileTransferModule = require('../core/file_transfer.js').getModule;

//
//  #1403: a protocol program that fails while its caller is still connected
//  leaves the caller's side of the transfer running. An uploading sender
//  keeps sending, and that must not reach the menu (or, over Telnet, end the
//  session). The caller is sent the abort sequence, and input is discarded
//  until it has been quiet for a while, before the menu gets it back.
//

const DisconnectEvent = Events.getSystemEvents().ClientDisconnected;

const ABORT_SEQUENCE = Buffer.concat([Buffer.alloc(8, 0x18), Buffer.alloc(8, 0x08)]);

//  a protocol program whose exit the test decides
function makeFakeProc() {
    const proc = {
        pid: 4242,
        written: [],
        kill: () => {},
        write: data => proc.written.push(data),
        onData: handler => {
            proc.dataHandler = handler;
        },
        onExit: handler => {
            proc.exit = (exitCode, signal = 0) => handler({ exitCode, signal });
        },
        removeAllListeners: () => {},
    };
    return proc;
}

//
//  A client whose input can be fed: |send()| goes to whichever data handler
//  is installed. |events| records, in order, what the transfer did to it.
//
function makeClient(uniqueId) {
    const noop = () => {};
    const client = {
        session: { uniqueId },
        user: { username: 'tester' },
        events: [],
        written: [],
        menuInput: [],
        debugLogs: [],
        dataPassthrough: false,
        term: {
            termWidth: 80,
            termHeight: 25,
            passThroughWrite: data => {
                client.written.push(Buffer.from(data));
                client.events.push('write');
            },
        },
        setTemporaryDirectDataHandler: handler => {
            client.dataPassthrough = true;
            client.handler = handler;
            client.events.push('temporary');
        },
        restoreDataHandler: () => {
            client.dataPassthrough = false;
            client.handler = data => client.menuInput.push(data);
            client.events.push('restore');
        },
        send: data => client.handler(data),
        explicitActivityTimeUpdate: noop,
        log: {
            warn: noop,
            info: noop,
            trace: noop,
            error: noop,
            debug: (obj, msg) => client.debugLogs.push({ obj, msg }),
        },
    };
    client.handler = data => client.menuInput.push(data);
    return client;
}

function makeTransfer(client, extra = {}) {
    const transfer = Object.create(FileTransferModule.prototype);
    return Object.assign(
        transfer,
        {
            client,
            direction: 'send',
            protocolConfig: {
                external: { sendCmd: 'fake-sz', sendArgs: ['{filePaths}'] },
            },
            recvDirectory: os.tmpdir(),
            sendQueue: [],
            abortDrainQuietMs: 60,
            abortDrainMaxMs: 2000,
        },
        extra
    );
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

//  the exit is handled a turn after node-pty reports it (#1473)
const exitHandled = () => new Promise(resolve => setImmediate(resolve));

const TimedOut = Symbol('timed out');
function withDeadline(promise, ms) {
    return Promise.race([
        promise,
        new Promise(resolve => setTimeout(() => resolve(TimedOut), ms).unref()),
    ]);
}

function abortWrites(client) {
    return client.written.filter(w => w.equals(ABORT_SEQUENCE)).length;
}

describe('File transfer: a failed transfer with the caller still connected (#1403)', function () {
    this.timeout(10000);

    let originalSpawn;
    let proc;

    beforeEach(() => {
        originalSpawn = pty.spawn;
        proc = makeFakeProc();
        pty.spawn = () => proc;
    });

    afterEach(() => {
        pty.spawn = originalSpawn;
    });

    //  starts a transfer; the promise resolves with its callback's arguments
    function start(transfer) {
        const client = transfer.client;
        return new Promise(resolve =>
            transfer.executeExternalProtocolHandler(['x'], {}, (err, exitInfo) => {
                client.events.push('callback');
                resolve({ err, exitInfo });
            })
        );
    }

    it('sends the caller the abort sequence, once', async () => {
        const client = makeClient('node1');
        const done = start(makeTransfer(client));

        proc.exit(1);
        const { err } = await done;

        assert.equal(err.reasonCode, 'EBADEXIT');
        assert.equal(abortWrites(client), 1, 'expected the abort sequence once');
        assert.equal(client.written.length, 1);
        assert.ok(
            !ABORT_SEQUENCE.includes(0xff),
            'the abort sequence must need no IAC escaping'
        );
    });

    it('sends a PETSCII or ATASCII terminal the CANs alone', async () => {
        for (const name of ['petscii', 'atascii']) {
            const client = makeClient('node1');
            client.term.emulation = { name };
            const done = start(makeTransfer(client));

            proc.exit(1);
            await done;

            assert.equal(client.written.length, 1, name);
            assert.deepEqual(client.written[0], Buffer.alloc(8, 0x18), name);
        }
    });

    it('discards what the caller still sends, and restores only once it stops', async () => {
        const client = makeClient('node1');
        //  a quiet period well beyond the gap between sends, so a slow
        //  runner pausing between two of them does not end the drain early
        const done = start(makeTransfer(client, { abortDrainQuietMs: 250 }));

        proc.exit(1);
        assert.ok(client.dataPassthrough, 'passthrough was turned off at the exit');
        assert.ok(!client.events.includes('restore'), 'restored at the exit');

        //  the sender keeps going for a while
        let lastSentAt;
        for (let i = 0; i < 5; ++i) {
            await sleep(25);
            client.send(Buffer.alloc(70000, 0x2a));
            lastSentAt = Date.now();
        }
        assert.ok(
            !client.events.includes('restore'),
            'restored while input was arriving'
        );

        await done;
        assert.ok(Date.now() - lastSentAt >= 240, 'restored before the line was quiet');
        assert.deepEqual(client.menuInput, [], 'the rest of the upload reached the menu');
        assert.deepEqual(proc.written, [], 'input went to the exited program');

        //  restored, then called back: nothing that runs next is clobbered
        assert.deepEqual(client.events.slice(-2), ['restore', 'callback']);
        assert.equal(client.events.filter(e => 'restore' === e).length, 1);

        //  and the menu has its input back
        client.send(Buffer.from('Q'));
        assert.deepEqual(client.menuInput, [Buffer.from('Q')]);

        const ended = client.debugLogs.find(l => /Finished discarding/.test(l.msg));
        assert.ok(ended, 'expected the end of the drain logged');
        assert.equal(ended.obj.discardedBytes, 5 * 70000);
        assert.equal(ended.obj.capReached, false);
        assert.ok(
            client.debugLogs.some(l => /aborting their side/.test(l.msg)),
            'expected the start of the drain logged'
        );
    });

    it('drains after a program killed by a signal, too', async () => {
        const client = makeClient('node1');
        const done = start(makeTransfer(client));

        proc.exit(0, os.constants.signals.SIGKILL);
        const { err } = await done;
        assert.equal(err.reasonCode, 'EBADEXIT');
        assert.equal(abortWrites(client), 1);
        assert.deepEqual(client.events, [
            'temporary',
            'temporary',
            'write',
            'restore',
            'callback',
        ]);
    });

    it('gives up waiting at the cap, however long the caller keeps sending', async () => {
        const client = makeClient('node1');
        const done = start(makeTransfer(client, { abortDrainMaxMs: 200 }));

        proc.exit(1);
        const startedAt = Date.now();
        const sender = setInterval(() => client.send(Buffer.from('zzzz')), 10);

        try {
            const result = await withDeadline(done, 2000);
            assert.notEqual(result, TimedOut, 'the cap did not end the drain');
            const took = Date.now() - startedAt;
            assert.ok(took >= 190 && took < 1000, `drain took ${took} ms`);
        } finally {
            clearInterval(sender);
        }

        const ended = client.debugLogs.find(l => /Finished discarding/.test(l.msg));
        assert.equal(ended.obj.capReached, true);
        assert.deepEqual(client.events.slice(-2), ['restore', 'callback']);
    });

    it('ends at once when the caller hangs up during it, leaving no timers', async () => {
        const baseline = Events.listenerCount(DisconnectEvent);
        const client = makeClient('node1');
        const transfer = makeTransfer(client, {
            abortDrainQuietMs: 5000,
            abortDrainMaxMs: 9000,
        });
        const done = start(transfer);

        //  every timer made from here on, and what became of it
        const realSetTimeout = global.setTimeout;
        const realClearTimeout = global.clearTimeout;
        const pending = new Set();
        global.setTimeout = (fn, ms, ...args) => {
            const t = realSetTimeout(
                (...a) => {
                    pending.delete(t);
                    fn(...a);
                },
                ms,
                ...args
            );
            pending.add(t);
            return t;
        };
        global.clearTimeout = t => {
            pending.delete(t);
            return realClearTimeout(t);
        };

        try {
            proc.exit(1);
            await exitHandled();
            assert.ok(pending.size > 0, 'expected the drain to set timers');
            assert.equal(Events.listenerCount(DisconnectEvent), baseline + 1);

            //  another node's hang-up is not this one's
            Events.emit(DisconnectEvent, {
                client: makeClient('node2'),
                connectionCount: 1,
            });
            assert.ok(!client.events.includes('callback'));

            const hungUpAt = Date.now();
            Events.emit(DisconnectEvent, { client, connectionCount: 0 });
            const { err } = await done;

            assert.ok(Date.now() - hungUpAt < 1000, 'waited out the quiet period');
            assert.equal(err.reasonCode, 'EBADEXIT');
            assert.equal(pending.size, 0, 'a drain timer was left running');
            assert.equal(Events.listenerCount(DisconnectEvent), baseline);
            assert.deepEqual(client.events.slice(-2), ['restore', 'callback']);

            const ended = client.debugLogs.find(l => /Finished discarding/.test(l.msg));
            assert.equal(ended.obj.hungUp, true);
        } finally {
            global.setTimeout = realSetTimeout;
            global.clearTimeout = realClearTimeout;
        }
    });

    it('restores and calls back at once for a clean exit, sending nothing', async () => {
        const client = makeClient('node1');
        const done = start(makeTransfer(client, { abortDrainQuietMs: 5000 }));

        proc.exit(0);
        //  as soon as the exit is handled, with no drain
        await exitHandled();
        assert.deepEqual(client.events, ['temporary', 'restore', 'callback']);

        const { err } = await done;
        assert.equal(err, null);
        assert.deepEqual(client.written, []);
    });

    it('restores and calls back at once when the caller hung up first', async () => {
        const baseline = Events.listenerCount(DisconnectEvent);
        const client = makeClient('node1');
        const done = start(makeTransfer(client, { abortDrainQuietMs: 5000 }));

        Events.emit(DisconnectEvent, { client, connectionCount: 0 });
        proc.exit(0, os.constants.signals.SIGHUP);
        await exitHandled();
        assert.deepEqual(client.events, ['temporary', 'restore', 'callback']);

        const { err } = await done;
        assert.match(err.message, /after the caller disconnected/);
        assert.deepEqual(client.written, []);
        assert.equal(Events.listenerCount(DisconnectEvent), baseline);
    });

    it('restores and calls back at once for a client already torn down', async () => {
        const client = makeClient('node1');
        const done = start(makeTransfer(client, { abortDrainQuietMs: 5000 }));

        client.clientEnded = true;
        proc.exit(1);
        await exitHandled();
        assert.deepEqual(client.events, ['temporary', 'restore', 'callback']);

        const { err } = await done;
        assert.equal(err.reasonCode, 'EBADEXIT');
        assert.deepEqual(client.written, []);
    });

    describe('an upload that fails part way', () => {
        let recvDir;

        beforeEach(() => {
            pty.spawn = originalSpawn;
            recvDir = fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-ft-drain-'));
        });

        afterEach(() => {
            fs.rmSync(recvDir, { recursive: true, force: true });
        });

        it('still keeps the files its DSZLOG confirms, after the drain', async () => {
            const script = [
                "const fs = require('fs');",
                "fs.writeFileSync('done.zip', Buffer.alloc(12));",
                'fs.appendFileSync(process.env.DSZLOG,',
                "  'R      12 115200 bps   12 cps   0 errors     0 1024 done.zip 0\\n');",
                "fs.writeFileSync('partial.zip', Buffer.alloc(5));",
                'process.exit(1);',
            ].join('\n');

            const client = makeClient('node1');
            const transfer = makeTransfer(client, {
                direction: 'recv',
                recvDirectory: recvDir,
                protocolConfig: {
                    external: {
                        recvCmd: process.execPath,
                        recvArgs: ['-e', script],
                        dszLog: true,
                    },
                },
            });

            const err = await withDeadline(
                new Promise(resolve => transfer.recvFiles(resolve)),
                5000
            );
            assert.notEqual(err, TimedOut);
            assert.equal(err, null, 'expected the DSZLOG salvage to keep done.zip');
            assert.deepEqual(transfer.recvFilePaths, [paths.join(recvDir, 'done.zip')]);
            assert.equal(abortWrites(client), 1);
            assert.ok(client.events.includes('restore'));
        });
    });
});
