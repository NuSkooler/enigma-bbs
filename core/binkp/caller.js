'use strict';

const net = require('net');
const tls = require('tls');
const fsp = require('fs/promises');
const os = require('os');
const _ = require('lodash');

const Log = require('../logger.js').log;
const Events = require('../events.js');
const configModule = require('../config.js');
const Address = require('../ftn_address.js');
const { BinkpSession } = require('./session.js');
const { attachSpoolToSession } = require('./bso_spool.js');
const {
    localAddresses,
    sessionInfo,
    addressKey,
    findBestNodeMatch,
    buildSpool,
} = require('./util.js');

const Config = () => configModule.get();

const CONNECT_TIMEOUT_MS = 30_000;

// ── Helpers ───────────────────────────────────────────────────────────────────

// Returns the most-specific node config entry whose pattern matches |addr|.
// Specificity is by Address#getMatchScore — concrete-and-matching parts beat
// wildcards — so a "21:1/100" override always wins over a "21:*" catch-all
// regardless of HJSON insertion order.
function nodeConfigFor(addr) {
    const nodes = _.get(Config(), 'scannerTossers.ftn_bso.binkp.nodes', {});
    return findBestNodeMatch(nodes, addr);
}

//  Set while the system is stopping: no new call is started. See setStopping().
let stopping = false;

//  Stop (true) or allow again (false) dialing out. BinkpModule.shutdown() sets
//  it so a poll in progress does not go on to its next node.
function setStopping(value) {
    stopping = Boolean(value);
}

// ── callNode ──────────────────────────────────────────────────────────────────

// Dial a single remote node and run a BinkP session as the originating side.
// Returns a Promise that resolves when the session completes cleanly or
// rejects on connection/protocol error.
async function callNode(addr, nodeConf, spool) {
    const addrStr = addr.toString();
    const host = nodeConf.host;
    const port = nodeConf.port || 24554;

    // Validate + build TLS options before acquiring the lock so a bad config
    // fails fast without leaving a dangling .bsy file.
    const tlsOpts = await _buildTlsOpts(nodeConf);

    //  Every .bsy covering the node's flow files (BsoSpool.lockPathsForNode()).
    const lock = spool.newLockSet();
    const locked = await spool
        .lockNode(addr, lock, { createDirs: true })
        .catch(() => false);
    if (!locked) {
        Log.info({ addr: addrStr }, '[BinkP/Caller] Node already in session, skipping');
        return;
    }
    if (stopping) {
        await lock.close();
        return;
    }
    Log.debug({ addr: addrStr, locks: lock.paths }, '[BinkP/Caller] Holding .bsy locks');

    //  Set once the spool is attached; settled before the lock goes.
    let disposeMap = null;

    try {
        //  Through the module object so a test can stand in for it.
        const socket = await module.exports._connect(host, port, tlsOpts);
        if (stopping) {
            //  The system started stopping while this call was connecting:
            //  hang up before starting a session; the finally releases.
            socket.destroy();
            Log.info(
                { addr: addrStr },
                '[BinkP/Caller] Stopping; not starting the session'
            );
            return;
        }

        const session = new BinkpSession(socket, {
            role: 'originating',
            ...sessionInfo(Config()),
            addresses: localAddresses(Config()),
            getPassword: () => nodeConf.sessionPassword || null,
            //  Opt-in per node: OPT NR asks the remote to hand us files an
            //  offset at a time, which costs a round trip per file. Worth it
            //  on a link that keeps dropping mid-transfer, not otherwise --
            //  see FTS-1028.
            requestNR: true === nodeConf.requestNR,
            //  Opt out of compression for a peer whose decompressor cannot be
            //  fixed. Absent means on.
            gz: false !== nodeConf.gz,
            tempDir: _.get(Config(), 'scannerTossers.ftn_bso.binkp.tempDir', os.tmpdir()),
        });

        let filesReceived = 0;
        session.on('file-received', () => {
            filesReceived++;
        });

        //  Attach the terminal-state listeners BEFORE any awaits that follow
        //  session construction. The session's socket events ('error',
        //  'close') can fire promptly on a remote drop — even before
        //  start() is called — and BinkpSession turns them into 'error' /
        //  'disconnect' emits. A listener attached after the await would
        //  miss them and the promise would hang until SESSION_TIMEOUT_MS.
        const sessionResult = new Promise((resolve, reject) => {
            session.on('session-end', resolve);
            session.on('error', reject);
            session.on('busy', reason => reject(new Error(`Remote busy: ${reason}`)));
            //  Remote dropped mid-flight: BinkpSession emits 'disconnect'
            //  (not 'error') from _onSocketClose. Treat as a session error
            //  so the caller advances rather than waiting on the 5-min
            //  session timeout.
            session.on('disconnect', () => reject(new Error('Remote disconnected')));
        });
        //  Acknowledge the rejection up-front: if the remote drops between
        //  here and `await sessionResult` below (e.g. during the awaited
        //  attachSpoolToSession), the rejection still settles cleanly into
        //  our await. Without this, Node logs a noisy "unhandled-rejection
        //  → handled asynchronously" pair for every aborted-on-connect peer.
        sessionResult.catch(() => {});

        disposeMap = await attachSpoolToSession(session, spool, [addr], { lock });
        session.start();

        await sessionResult;

        if (filesReceived > 0) {
            Events.emit(Events.getSystemEvents().NewInboundBSO);
        }

        Log.info({ addr: addrStr, host, port }, '[BinkP/Caller] Session complete');
    } finally {
        //  Marking what was sent can still be rewriting a flow file; it was
        //  started under this lock and has to finish under it.
        if (disposeMap) {
            await disposeMap.settle();
        }
        const paths = lock.paths;
        await lock.close();
        Log.debug({ addr: addrStr, locks: paths }, '[BinkP/Caller] Released .bsy locks');
    }
}

// ── pollNodes ─────────────────────────────────────────────────────────────────

// Dial each node in |forceAddrs| plus every node the spool reports as having
// pending outbound mail. The two sets are unioned and de-duplicated by
// zone:net/node before dialing — so the same hub never gets called twice in a
// single pass even if it appears in both.
//
// |forceAddrs| accepts either Address instances or address strings ("21:1/100",
// "700:100/0"); strings are parsed via Address.fromString().
//
// Callers:
//   - scanner_tossers/binkp.js periodic pull schedule: passes every configured
//     node to keep quiet peers' echo mail flowing in.
//   - scanner_tossers/binkp.js NewOutboundBSO listener (crashmail): passes the
//     single just-queued destination so we ship within hundreds of milliseconds.
//   - the same pull cycle on demand (the binkpPullNow scheduler task, and the
//     binkp/binkp_poll_module.js menu module), via a BinkpPullRequested event.
async function pollNodes(forceAddrs, cb) {
    const config = Config();

    if (!isPollConfigured(config)) {
        Log.debug('[BinkP/Caller] Not configured, skipping poll');
        return cb(null);
    }

    const spool = buildSpool(config);

    let pendingAddrs;
    try {
        pendingAddrs = await spool.getNodesWithPendingMail();
    } catch (err) {
        Log.warn({ error: err.message }, '[BinkP/Caller] Error scanning outbound spool');
        return cb(err);
    }

    //  Union pending + caller-supplied force addrs, deduped by zone:net/node.
    //  Address instances pass through untouched; strings are parsed (and
    //  dropped if invalid).
    const addrsByKey = new Map();
    const seen = addr => {
        const key = addressKey(addr);
        if (!addrsByKey.has(key)) {
            addrsByKey.set(key, addr);
        }
    };
    for (const a of pendingAddrs) seen(a);
    for (const a of forceAddrs || []) {
        const addr = a instanceof Address ? a : Address.fromString(String(a));
        if (addr && addr.isValid()) seen(addr);
    }
    const addrs = Array.from(addrsByKey.values());

    for (const addr of addrs) {
        if (stopping) {
            Log.info('[BinkP/Caller] Stopping; not dialing the remaining nodes');
            break;
        }
        const nodeConf = nodeConfigFor(addr);
        if (!nodeConf || !nodeConf.host) {
            Log.debug(
                { addr: addr.toString() },
                '[BinkP/Caller] No host configured, skipping'
            );
            continue;
        }

        try {
            await callNode(addr, nodeConf, spool);
        } catch (err) {
            Log.warn(
                { addr: addr.toString(), error: err.message },
                '[BinkP/Caller] Call failed'
            );
        }
    }

    return cb(null);
}

//  Is there anything for pollNodes() to do with |config|: an outbound spool
//  and at least one FTN network.
function isPollConfigured(config) {
    return (
        _.isString(_.get(config, 'scannerTossers.ftn_bso.paths.outbound')) &&
        !_.isEmpty(_.get(config, 'messageNetworks.ftn.networks'))
    );
}

// ── Private ───────────────────────────────────────────────────────────────────

//  Build a tls.connect() options object from the per-node config.
//  Returns null when TLS is not requested.
//  Throws with a descriptive message when TLS is enabled but no trust option
//  is set — we refuse to silently open a connection that looks secure but
//  provides no protection against MITM.
async function _buildTlsOpts(nodeConf) {
    if (!nodeConf.tls) return null;

    const hasTrust =
        nodeConf.tlsAllowSelfSigned || nodeConf.tlsFingerprint || nodeConf.tlsCertFile;
    if (!hasTrust) {
        throw new Error(
            `TLS enabled for ${nodeConf.host} but no trust option configured. ` +
                `Set one of: tlsAllowSelfSigned, tlsFingerprint, or tlsCertFile.`
        );
    }

    const opts = {};

    if (nodeConf.tlsAllowSelfSigned) {
        opts.rejectUnauthorized = false;
        opts.checkServerIdentity = () => {};
    } else if (nodeConf.tlsFingerprint) {
        const expected = nodeConf.tlsFingerprint;
        opts.rejectUnauthorized = false; // we enforce trust via fingerprint
        opts.checkServerIdentity = (hostname, cert) => {
            const got = cert.fingerprint256 || cert.fingerprint;
            if (got !== expected) {
                return new Error(
                    `TLS fingerprint mismatch for ${hostname}: expected ${expected}, got ${got}`
                );
            }
        };
    } else {
        // tlsCertFile: trust a specific CA / self-signed cert
        opts.ca = await fsp.readFile(nodeConf.tlsCertFile);
    }

    return opts;
}

function _connect(host, port, tlsOpts) {
    return new Promise((resolve, reject) => {
        const socket = tlsOpts
            ? tls.connect({ ...tlsOpts, host, port })
            : net.createConnection({ host, port });

        //  TLS handshake completes on 'secureConnect'; plain TCP uses 'connect'.
        const connectEvent = tlsOpts ? 'secureConnect' : 'connect';

        const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error(`Connection to ${host}:${port} timed out`));
        }, CONNECT_TIMEOUT_MS);

        socket.once(connectEvent, () => {
            clearTimeout(timer);
            resolve(socket);
        });

        socket.once('error', err => {
            clearTimeout(timer);
            reject(err);
        });
    });
}

module.exports = { callNode, pollNodes, isPollConfigured, setStopping, _connect };
