'use strict';

const { strict: assert } = require('assert');
const fs = require('fs');

const { Commands } = require('../core/binkp/commands');
const {
    makeScriptedPair,
    runSession,
    makeTempFile,
    removeTempFiles,
} = require('./binkp_peer.js');

after(removeTempFiles);

//
//  binkd confirms its options (M_NUL "OPT ...") before M_OK; clrghouz, the
//  mailer fsxNet's hubs run, confirms them *after* M_OK. The originating side
//  used to apply the remote's options only when M_OK arrived, so an OPT that
//  followed it was recorded and never applied: the GZ token on the M_FILE
//  that came next was ignored, the compressed stream was taken for the plain
//  file, and the session waited for bytes that never came until the
//  five-minute timeout. The deadline here is short: the failure is a hang.
//
const DEADLINE_MS = 3000;

function withDeadline(promise, what, ms = DEADLINE_MS) {
    let timer;
    const deadline = new Promise((resolve, reject) => {
        timer = setTimeout(
            () => reject(new Error(`${what}: still open after ${ms}ms`)),
            ms
        );
    });
    return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

describe('BinkpSession — options confirmed after M_OK (clrghouz)', function () {
    this.timeout(DEADLINE_MS + 5000);

    const packed = Buffer.from('ENiGMA-BinkP-clrghouz-'.repeat(1024));

    async function receive(peerOpts) {
        const file = {
            name: '0010d00a.pkt',
            size: packed.length,
            timestamp: 1700000000,
            data: packed,
            gzContainer: 'zlib',
            ...peerOpts.file,
        };
        const { session, peer } = await makeScriptedPair({
            opts: ['NR', 'MB', 'EXTCMD', 'NZ', 'GZ'],
            optsAfterOk: true,
            filesToSend: [file],
            ...peerOpts.peer,
        });
        let received = null;
        session.on('file-received', (name, size, ts, p) => {
            received = { name, data: fs.readFileSync(p) };
            fs.unlink(p, () => {});
        });
        try {
            await withDeadline(runSession(session), 'session');
        } catch (err) {
            session._destroy();
            throw err;
        }
        assert.ok(received, 'no file was received');
        assert.equal(received.name, file.name);
        assert.deepEqual(received.data, packed, 'the compressed file came back wrong');
        return { session, peer };
    }

    it('still accepts a compressed file offered after the late OPT', async () => {
        const { session } = await receive({});
        assert.equal(session._useEXTCMD, true, 'EXTCMD was not applied');
        assert.equal(session._useGZ, true, 'GZ was not applied');
    });

    it('still accepts it in NR mode, as clrghouz offers it', async () => {
        const { session } = await receive({ file: { nr: true } });
        assert.equal(session._useNR, true, 'NR was not applied');
    });
});

//
//  #1261: follow-ups to the above. Options confirmed after M_OK are applied as
//  they arrive, which made three things reachable: an OPT repeating GZ after
//  the remote asked for NZ, a VER in the transfer phase, and an OPT that
//  arrives after our first file has gone out.
//
describe('BinkpSession — options and VER after M_OK (#1261)', function () {
    this.timeout(DEADLINE_MS + 5000);

    const COMPRESSIBLE = 'ENiGMA-BinkP-1261-'.repeat(512);

    async function run(session) {
        try {
            await withDeadline(runSession(session), 'session');
        } catch (err) {
            session._destroy();
            throw err;
        }
    }

    it('an OPT repeating GZ after an NZ does not turn compression back on', async () => {
        const first = await makeTempFile(COMPRESSIBLE);
        const second = await makeTempFile(COMPRESSIBLE);

        let session;
        let completions = 0;
        const pair = await makeScriptedPair({
            opts: ['EXTCMD', 'GZ'],
            onComplete: peer => {
                ++completions;
                if (1 === completions) {
                    //  NZ, and then the options again, GZ included
                    setImmediate(() => peer._send(Commands.M_NUL, 'OPT EXTCMD GZ'));
                    return 'get-nz';
                }
                if (2 === completions) {
                    //  The first file again, in the clear. Only now offer
                    //  the next: the repeated OPT has been read by then.
                    session.queueFile(
                        second.filePath,
                        second.name,
                        second.size,
                        second.timestamp,
                        'keep'
                    );
                    session.releaseEOB();
                }
                return 'got';
            },
        });
        session = pair.session;
        const peer = pair.peer;
        session.holdEOB();
        session.queueFile(
            first.filePath,
            first.name,
            first.size,
            first.timestamp,
            'keep'
        );

        await run(session);

        assert.ok(peer.fileHeaders(first.name)[0].gz, 'the first offer was compressed');
        const headers = peer.fileHeaders(second.name);
        assert.equal(headers.length, 1, 'the second file was offered once');
        assert.equal(headers[0].gz, false, 'the second file went out compressed');
        assert.equal(session._useGZ, false);
        assert.equal(
            peer.received[peer.received.length - 1].data.toString(),
            COMPRESSIBLE
        );
    });

    it('keeps the first VER; a later one does not change the batch decision', async () => {
        const f = await makeTempFile(COMPRESSIBLE);
        const { session, peer } = await makeScriptedPair({
            protocolVer: '1.1',
            afterOk: p => p._send(Commands.M_NUL, 'VER oldmailer/0.1 binkp/1.0'),
        });
        session.queueFile(f.filePath, f.name, f.size, f.timestamp, 'keep');

        await run(session);

        assert.deepEqual(session._remoteVer, { major: 1, minor: 1 });
        //  binkp/1.1: a batch that carried a file is followed by another
        assert.ok(
            peer.batches.length >= 2,
            `expected a second batch, got ${JSON.stringify(peer.batches)}`
        );
        assert.equal(peer.received[0].data.toString(), COMPRESSIBLE);
    });

    it('a first VER without a binkp version does not stop a later one being read', async () => {
        const f = await makeTempFile(COMPRESSIBLE);
        const { session, peer } = await makeScriptedPair({
            verText: 'oldmailer/1.0',
            afterOk: p => p._send(Commands.M_NUL, 'VER binkd/1.1 binkp/1.1'),
        });
        session.queueFile(f.filePath, f.name, f.size, f.timestamp, 'keep');

        await run(session);

        assert.deepEqual(session._remoteVer, { major: 1, minor: 1 });
        assert.ok(
            peer.batches.length >= 2,
            `expected a second batch, got ${JSON.stringify(peer.batches)}`
        );
    });

    //  Known gap, pinned: the first file is already on its way when an OPT
    //  arriving in a read of its own after M_OK is applied, so it goes out
    //  plain, at offset 0, without the NR the OPT asks for. Valid binkp; the
    //  session completes and the OPT applies from then on.
    it('sends the first file plain when the NR OPT arrives after M_OK on its own', async () => {
        const f = await makeTempFile(COMPRESSIBLE);
        const { session, peer } = await makeScriptedPair({
            opts: ['NR', 'EXTCMD'],
            optsAfterOk: true,
            optsAfterOkDelayMs: 50,
        });
        //  the file may well be done before the OPT arrives: stay until it has
        session.holdEOB();
        session.queueFile(f.filePath, f.name, f.size, f.timestamp, 'keep');
        const release = setInterval(() => {
            if (session._useNR) {
                clearInterval(release);
                session.releaseEOB();
            }
        }, 5);

        try {
            await run(session);
        } finally {
            clearInterval(release);
        }

        const headers = peer.fileHeaders(f.name);
        assert.deepEqual(
            headers.map(h => h.offset),
            [0],
            'offered once, in plain mode'
        );
        assert.equal(peer.received[0].data.toString(), COMPRESSIBLE);
        assert.equal(session._useNR, true, 'the late OPT was applied');
    });
});
