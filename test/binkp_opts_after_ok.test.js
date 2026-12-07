'use strict';

const { strict: assert } = require('assert');
const fs = require('fs');

const { makeScriptedPair, runSession, removeTempFiles } = require('./binkp_peer.js');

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
