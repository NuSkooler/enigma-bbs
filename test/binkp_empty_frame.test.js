'use strict';

//
//  The empty data frame (SIZE 0) -- issue #1479.
//
//  FTS-1026 sec. 2.2: an empty data frame "is obsolete and SHOULD NOT be used
//  in future implementations", and a receiver must drop one. ENiGMA used to
//  write one after every file it sent, which some mailers (clrghouz) did not
//  expect. A file now ends with its last data frame. The only empty frame
//  left is the sole frame of a transfer with no data in it -- a 0-byte file,
//  or a resend from its last byte -- which is exactly what binkd sends there
//  and what binkd's receiver needs to complete the file.
//
//  ENiGMA 0.7.0 and earlier still send the old frame, so the receiving half
//  of this file checks that a file ending with one is still taken whole.
//

const { strict: assert } = require('assert');
const net = require('net');
const fsp = require('fs/promises');

const { BinkpSession } = require('../core/binkp/session');
const { FrameParser } = require('../core/binkp/frame');
const { Commands } = require('../core/binkp/commands');
const {
    makeScriptedPair,
    runSession,
    makeTempFile,
    removeTempFiles,
    TEMP_DIR,
} = require('./binkp_peer.js');

after(removeTempFiles);

//  Compresses well, and runs to several 4 KiB send chunks in the clear.
const BODY = 'ENiGMA-BinkP-empty-frame-'.repeat(400);

//  Every frame the session puts on the wire, in order, from the receiving
//  end's parser: { cmd, arg } for a command, { size } for a data frame.
function tapWire(parser) {
    const frames = [];
    parser.on('frame', f =>
        frames.push(
            'data' === f.type ? { size: f.data.length } : { cmd: f.cmd, arg: f.arg }
        )
    );
    return frames;
}

//  The data frames sent after each M_FILE, as { header, offset, gz, sizes }.
function transfers(frames) {
    const out = [];
    for (const f of frames) {
        if (Commands.M_FILE === f.cmd) {
            const parts = f.arg.split(' ');
            out.push({
                header: f.arg,
                offset: parseInt(parts[3], 10),
                gz: parts.slice(4).includes('GZ'),
                sizes: [],
            });
        } else if (undefined !== f.size && out.length) {
            out[out.length - 1].sizes.push(f.size);
        }
    }
    return out;
}

function emptyFrames(frames) {
    return frames.filter(f => 0 === f.size).length;
}

//  What the session acknowledged to a scripted peer that sent to it.
function gotNames(peer) {
    return peer.framesIn
        .filter(f => f.cmd === Commands.M_GOT)
        .map(f => f.arg.split(' ')[0]);
}

//  Originate to the binkd-shaped scripted peer with |files| queued, and hand
//  back the peer and every frame the session sent it.
async function sendTo(files, peerOpts = {}, sessionOpts = {}) {
    const { session, peer } = await makeScriptedPair(peerOpts, sessionOpts);
    const frames = tapWire(peer.parser);
    const acked = [];
    session.on('file-sent', name => acked.push(name));
    for (const f of files) {
        session.queueFile(f.filePath, f.name, f.size, f.timestamp, 'keep');
    }
    await runSession(session);
    return { peer, frames, acked };
}

// ── Sending ───────────────────────────────────────────────────────────────────

describe('BinkpSession — no empty data frame after a file (#1479)', function () {
    this.timeout(10000);

    it('ends a clear file with its last data frame', async () => {
        const f = await makeTempFile(BODY);
        const { peer, frames, acked } = await sendTo([f]);

        const [t] = transfers(frames);
        assert.ok(t.sizes.length > 1, 'several data frames');
        assert.equal(emptyFrames(frames), 0, 'no data frame with SIZE 0');
        assert.equal(
            t.sizes.reduce((a, b) => a + b, 0),
            f.size,
            'the data frames carry the file and nothing else'
        );
        assert.equal(peer.received[0].data.toString(), BODY);
        assert.deepEqual(acked, [f.name]);
    });

    it('ends a GZ file with its last data frame', async () => {
        const f = await makeTempFile(BODY);
        const { peer, frames, acked } = await sendTo([f], { opts: ['EXTCMD', 'GZ'] });

        assert.ok(peer.received[0].gz, 'sent compressed');
        assert.equal(emptyFrames(frames), 0, 'no data frame with SIZE 0');
        assert.equal(peer.received[0].data.toString(), BODY);
        assert.deepEqual(acked, [f.name]);
    });

    it('sends none anywhere in a batch of clear and GZ files', async () => {
        const files = [
            await makeTempFile(BODY),
            await makeTempFile('already packed', '.zip'),
            await makeTempFile(`${BODY}-2`),
        ];
        const { peer, frames, acked } = await sendTo(files, { opts: ['EXTCMD', 'GZ'] });

        assert.deepEqual(
            peer.received.map(r => r.gz),
            [true, false, true],
            'both shapes are in the batch'
        );
        assert.equal(emptyFrames(frames), 0, 'no data frame with SIZE 0');
        assert.deepEqual(
            acked,
            files.map(f => f.name)
        );
    });

    it('sends none when resending a file the remote asked for again', async () => {
        const f = await makeTempFile(BODY);
        let asked = false;
        const { peer, frames, acked } = await sendTo([f], {
            opts: ['EXTCMD', 'GZ'],
            onComplete: () => {
                if (asked) {
                    return 'got';
                }
                asked = true;
                return 'get';
            },
        });

        assert.equal(transfers(frames).length, 2, 'offered, then re-announced');
        assert.equal(emptyFrames(frames), 0, 'no data frame with SIZE 0');
        assert.equal(peer.received.length, 2);
        assert.equal(peer.received[1].data.toString(), BODY);
        assert.deepEqual(acked, [f.name]);
    });

    it('sends none in NR mode, resuming from the offset the remote names', async () => {
        const f = await makeTempFile(BODY);
        const half = Math.floor(f.size / 2);
        const { peer, frames, acked } = await sendTo([f], {
            opts: ['NR'],
            getOffset: () => half,
        });

        const [offer, resume] = transfers(frames);
        assert.equal(offer.offset, -1, 'offered the NR way');
        assert.deepEqual(offer.sizes, [], 'nothing sent before the M_GET');
        assert.equal(resume.offset, half);
        assert.equal(emptyFrames(frames), 0, 'no data frame with SIZE 0');
        assert.equal(peer.received[0].data.toString(), BODY.slice(half));
        assert.deepEqual(acked, [f.name]);
    });

    //
    //  The exception, and the reason it is one: binkd's send_block writes a
    //  block header even for a 0-byte read, so this is the shape binkd puts
    //  on the wire, and binkd completes a file only on a data frame -- with
    //  nothing to receive, it would reject the file as an empty partial at
    //  the next M_FILE or M_EOB. It is never compressed: deflate framing
    //  around nothing gives an ENiGMA receiver no decompressed byte to finish
    //  on (see _sendCompressed).
    //
    it('sends a 0-byte file uncompressed, as one empty frame, the way binkd does', async () => {
        const f = await makeTempFile('');
        const { peer, frames, acked } = await sendTo([f], { opts: ['EXTCMD', 'GZ'] });

        const [t] = transfers(frames);
        assert.ok(!t.gz, 'announced without GZ');
        assert.deepEqual(t.sizes, [0], 'its only data frame is an empty one');
        assert.equal(peer.received[0].data.length, 0);
        assert.deepEqual(acked, [f.name]);
    });

    it('resends from the last byte as one empty frame', async () => {
        const f = await makeTempFile(BODY);
        const { frames, acked } = await sendTo([f], {
            opts: ['NR'],
            getOffset: (name, size) => size,
        });

        const [, resume] = transfers(frames);
        assert.deepEqual(resume.sizes, [0]);
        assert.deepEqual(acked, [f.name]);
    });
});

// ── Sending to ENiGMA's own receiver ──────────────────────────────────────────

describe('BinkpSession — files complete without the frame, ENiGMA to ENiGMA', function () {
    this.timeout(10000);

    //  An originating session sends |files| to an answering one; resolves
    //  with what the answering side received and the frames it was sent.
    function sendToEnigma(files, serverOpts = {}) {
        return new Promise((resolve, reject) => {
            const received = {};
            let frames;
            let ended = 0;
            const done = () => {
                if (2 === ++ended) {
                    resolve({ received, frames });
                }
            };
            const server = net.createServer(socket => {
                server.close();
                frames = tapWire(
                    (() => {
                        const p = new FrameParser();
                        socket.on('data', chunk => p.push(chunk));
                        return p;
                    })()
                );
                const answering = new BinkpSession(socket, {
                    role: 'answering',
                    addresses: ['1:1/1@testnet'],
                    systemName: 'Test Server',
                    tempDir: TEMP_DIR,
                    ...serverOpts,
                });
                answering.on('file-received', async (name, size, ts, p) => {
                    received[name] = p;
                });
                answering.on('session-end', done);
                answering.on('error', reject);
                answering.start();
            });
            server.on('error', reject);
            server.listen(0, '127.0.0.1', () => {
                const socket = net.createConnection(server.address().port, '127.0.0.1');
                socket.on('error', reject);
                socket.once('connect', () => {
                    const originating = new BinkpSession(socket, {
                        role: 'originating',
                        addresses: ['2:2/2@testnet'],
                        systemName: 'Test Client',
                        tempDir: TEMP_DIR,
                    });
                    for (const f of files) {
                        originating.queueFile(
                            f.filePath,
                            f.name,
                            f.size,
                            f.timestamp,
                            'keep'
                        );
                    }
                    originating.on('session-end', done);
                    originating.on('error', reject);
                    originating.start();
                });
            });
        });
    }

    async function assertBatch(serverOpts) {
        const contents = { clear: 'already packed', gz: BODY, empty: '' };
        const files = [
            await makeTempFile(contents.clear, '.zip'),
            await makeTempFile(contents.gz),
            //  last of the batch: M_EOB waits on its M_GOT, so it has to
            //  complete on its own
            await makeTempFile(contents.empty),
        ];
        const { received, frames } = await sendToEnigma(files, serverOpts);

        const sent = transfers(frames).filter(t => -1 !== t.offset);
        assert.deepEqual(
            sent.map(t => t.gz),
            [false, true, false],
            'clear, GZ and a 0-byte file'
        );
        assert.deepEqual(sent[2].sizes, [0], 'the 0-byte file is one empty frame');
        assert.equal(emptyFrames(frames), 1, 'and that is the only empty frame');

        const keys = Object.keys(contents);
        for (let i = 0; i < files.length; ++i) {
            const p = received[files[i].name];
            assert.ok(p, `${keys[i]} file received`);
            assert.equal((await fsp.readFile(p)).toString(), contents[keys[i]]);
            await fsp.unlink(p).catch(() => {});
        }
    }

    it('completes a batch of clear, GZ and 0-byte files', async () => {
        await assertBatch();
    });

    it('completes the same batch in NR mode, each file resent on M_GET', async () => {
        await assertBatch({ requestNR: true });
    });
});

// ── Receiving from an older sender ────────────────────────────────────────────

//
//  ENiGMA 0.7.0 and earlier end every file with an empty frame. Whether it
//  lands while the file is still open (clear: never, it has ended on its
//  size; GZ: perhaps, decompression is asynchronous) or after, the file must
//  come through whole and once, and the frame must not touch the next file.
//
describe('BinkpSession — receiving from a sender that ends files with an empty frame', function () {
    this.timeout(10000);

    async function receiveFrom(filesToSend, peerOpts = {}) {
        const paths = {};
        const { session, peer } = await makeScriptedPair({
            opts: ['EXTCMD', 'GZ'],
            eofFrame: true,
            filesToSend,
            ...peerOpts,
        });
        const received = [];
        session.on('file-received', (name, size, ts, p) => {
            received.push(name);
            paths[name] = p;
        });
        await runSession(session);

        const files = {};
        for (const [name, p] of Object.entries(paths)) {
            files[name] = (await fsp.readFile(p)).toString();
            await fsp.unlink(p).catch(() => {});
        }
        return { files, received, peer };
    }

    function file(name, body, gz) {
        const data = Buffer.from(body);
        return {
            name,
            size: data.length,
            timestamp: 1700000000,
            data,
            ...(gz ? { gzContainer: 'zlib' } : {}),
        };
    }

    it('takes a clear file whole', async () => {
        const { files, received, peer } = await receiveFrom([file('clear.pkt', BODY)]);
        assert.deepEqual(received, ['clear.pkt']);
        assert.equal(files['clear.pkt'], BODY);
        assert.deepEqual(gotNames(peer), ['clear.pkt']);
    });

    it('takes a GZ file whole', async () => {
        const { files, received, peer } = await receiveFrom([file('gz.pkt', BODY, true)]);
        assert.deepEqual(received, ['gz.pkt']);
        assert.equal(files['gz.pkt'], BODY);
        assert.deepEqual(gotNames(peer), ['gz.pkt']);
    });

    it('takes a 0-byte file', async () => {
        const { files, peer } = await receiveFrom([file('empty.pkt', '')]);
        assert.equal(files['empty.pkt'], '');
        assert.deepEqual(gotNames(peer), ['empty.pkt']);
    });

    for (const pipeline of [false, true]) {
        it(`keeps every file of a ${pipeline ? 'pipelined ' : ''}batch apart`, async () => {
            const batch = [
                file('one.pkt', `${BODY}-one`, true),
                file('two.pkt', `${BODY}-two`),
                file('three.pkt', '', false),
                file('four.pkt', `${BODY}-four`, true),
            ];
            const { files, received, peer } = await receiveFrom(batch, { pipeline });

            assert.deepEqual(received.slice().sort(), batch.map(f => f.name).sort());
            for (const f of batch) {
                assert.equal(files[f.name], f.data.toString(), `${f.name} intact`);
            }
            assert.deepEqual(gotNames(peer).sort(), batch.map(f => f.name).sort());
        });
    }
});
