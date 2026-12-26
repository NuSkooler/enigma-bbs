'use strict';

const net = require('net');
const tls = require('tls');
const os = require('os');
const path = require('path');
const fsp = require('fs/promises');
const _ = require('lodash');
const later = require('@breejs/later');
const async = require('async');

const Log = require('../logger.js').log;
const Events = require('../events.js');
const configModule = require('../config.js');
const Address = require('../ftn_address.js');
const { MessageScanTossModule } = require('../msg_scan_toss_module.js');
const { BinkpSession } = require('../binkp/session.js');
const { attachSpoolToSession } = require('../binkp/bso_spool.js');
const bsoLock = require('../bso_lock.js');
//  called through the module object so a test can stand in for it
const caller = require('../binkp/caller.js');
const {
    localAddresses,
    addressKey,
    findBestNodeMatch,
    buildSpool,
    sessionInfo,
} = require('../binkp/util.js');
const { FreqResolver, attachFreqToSession } = require('../binkp/freq.js');

const Config = () => configModule.get();

//  Crashmail debounce window: when ftn_bso emits NewOutboundBSO, wait briefly
//  before dialing so back-to-back exports of multiple messages to the same
//  node coalesce into a single session. Tunable via
//  scannerTossers.ftn_bso.binkp.crashmailDebounceMs.
const DEFAULT_CRASHMAIL_DEBOUNCE_MS = 500;

//  Settings baked into a socket at listen() time. Unlike everything else in
//  the binkp block, these cannot be picked up by re-reading config: applying
//  them means tearing down and rebinding a listener, potentially under live
//  sessions. A reload that touches them is reported instead.
const LISTENER_BOUND_KEYS = [
    'inbound.enabled',
    'inbound.port',
    'inbound.address',
    'inbound.tls.enabled',
    'inbound.tls.port',
    'inbound.tls.certFile',
    'inbound.tls.keyFile',
];

//  Inbound temp file (binkp_in_*.dt) startup-sweep age threshold. Anything
//  older than this in tempDir at startup is treated as a leaked partial from
//  a prior crashed session and removed. Tunable via
//  scannerTossers.ftn_bso.binkp.inboundTempMaxAgeMs.
const DEFAULT_INBOUND_TEMP_MAX_AGE_MS = 60 * 60 * 1000;
const INBOUND_TEMP_PATTERN = /^binkp_in_.*\.dt$/i;

//  How long shutdown() waits for live sessions to end and their .bsy locks to
//  be released. Part of the system's 15 s shutdown budget (core/bbs.js); a
//  lock still held when the process exits is removed on exit by
//  core/bso_lock.js.
const SHUTDOWN_SESSIONS_MAX_MS = 4000;

//  Only an unset port takes the default. A port of 0 is kept, and as with any
//  listen(0) the OS picks a free port (mostly useful for tests); the
//  "listening" log line reports the port actually bound.
//
//  Anything else must be a whole number from 0 to 65535 (a number, or a string
//  of digits). Otherwise this throws: listen() throws synchronously on a bad
//  port instead of emitting 'error', so a bad one is caught here, before
//  anything is started.
function listenPort(configured, defaultPort) {
    if (undefined === configured || null === configured || '' === configured) {
        return defaultPort;
    }
    const port =
        'string' === typeof configured && /^\s*\d+\s*$/.test(configured)
            ? parseInt(configured, 10)
            : configured;
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(
            `Invalid port ${JSON.stringify(configured)}; ` +
                'it must be a whole number from 0 to 65535'
        );
    }
    return port;
}

exports.moduleInfo = {
    name: 'BinkP',
    desc: 'BinkP FidoNet Mail Exchange',
    author: 'NuSkooler',
    packageName: 'codes.l33t.enigma.binkp',
};

//  Sweep |tempDir| for inbound temp files (binkp_in_*.dt) older than
//  |maxAgeMs|. Returns the count reaped. Missing tempDir resolves as 0.
async function reapInboundTemps(tempDir, maxAgeMs) {
    let entries;
    try {
        entries = await fsp.readdir(tempDir);
    } catch (err) {
        if (err.code === 'ENOENT') return 0;
        throw err;
    }
    const cutoff = Date.now() - maxAgeMs;
    let reaped = 0;
    for (const name of entries) {
        if (!INBOUND_TEMP_PATTERN.test(name)) continue;
        const filePath = path.join(tempDir, name);
        try {
            const stat = await fsp.stat(filePath);
            if (stat.mtimeMs > cutoff) continue;
            await fsp.unlink(filePath);
            reaped++;
        } catch (err) {
            if (err.code !== 'ENOENT') {
                Log.warn(
                    { path: filePath, error: err.message },
                    '[BinkP] Could not reap inbound temp file'
                );
            }
        }
    }
    return reaped;
}

exports.reapInboundTemps = reapInboundTemps;

exports.getModule = class BinkpModule extends MessageScanTossModule {
    constructor() {
        super();
        this._server = null;
        this._tlsServer = null;
        this._pullTimer = null;
        this._crashmailTimer = null;
        this._crashmailPending = new Map(); // zone:net/node -> Address
        //  A hold flavour event arrived in the current window; see
        //  _startCrashmailListener().
        this._crashmailHoldSeen = false;
        this._crashmailListener = null;
        this._configChangedListener = null;
        this._listenerConfig = null; // boot-time LISTENER_BOUND_KEYS snapshot
        this._pullSchedule = null;
        this._pulling = false; // a pull cycle is running
        this._pullRequestListener = null;
        this._stopping = false;
    }

    startup(cb) {
        this._stopping = false;
        caller.setStopping(false);

        const ftnBsoCfg = _.get(Config(), 'scannerTossers.ftn_bso');
        if (!ftnBsoCfg) {
            return cb(null);
        }

        const binkpCfg = _.get(ftnBsoCfg, 'binkp', {});

        async.series(
            [
                callback => this._reapStaleLocks(callback),
                callback => this._reapInboundTemps(binkpCfg, callback),
                callback => this._startInbound(binkpCfg, callback),
                callback => this._startPullSchedule(binkpCfg, callback),
                callback => this._startCrashmailListener(callback),
                callback => this._startPullRequestListener(callback),
                callback => this._startConfigWatch(binkpCfg, callback),
            ],
            cb
        );
    }

    //
    //  Stop accepting and dialing, end live sessions (M_BSY), and wait -- at
    //  most SHUTDOWN_SESSIONS_MAX_MS -- for their .bsy locks to be released.
    //
    shutdown(cb) {
        this._stopping = true;
        caller.setStopping(true);
        if (this._pullTimer) {
            this._pullTimer.clear();
            this._pullTimer = null;
        }
        if (this._crashmailTimer) {
            clearTimeout(this._crashmailTimer);
            this._crashmailTimer = null;
        }
        this._crashmailPending.clear();
        this._crashmailHoldSeen = false;
        if (this._configChangedListener) {
            Events.removeListener(
                Events.getSystemEvents().ConfigChanged,
                this._configChangedListener
            );
            this._configChangedListener = null;
        }
        if (this._crashmailListener) {
            Events.removeListener(
                Events.getSystemEvents().NewOutboundBSO,
                this._crashmailListener
            );
            this._crashmailListener = null;
        }
        if (this._pullRequestListener) {
            Events.removeListener(
                Events.getSystemEvents().BinkpPullRequested,
                this._pullRequestListener
            );
            this._pullRequestListener = null;
        }

        //  A server's close() only calls back once every connection it
        //  accepted has ended, so both are closed first and the sessions ended
        //  after; waiting on the first would wait out a live session.
        const closed = [this._server, this._tlsServer]
            .filter(Boolean)
            .map(server => new Promise(resolve => server.close(() => resolve())));
        this._server = null;
        this._tlsServer = null;

        const aborted = BinkpSession.abortAll('Shutting down');
        if (aborted > 0) {
            Log.info({ sessions: aborted }, '[BinkP] Ending live sessions for shutdown');
        }

        const deadline = Date.now() + SHUTDOWN_SESSIONS_MAX_MS;
        let timer;
        const timedOut = new Promise(resolve => {
            timer = setTimeout(() => resolve(false), SHUTDOWN_SESSIONS_MAX_MS);
        });
        const settled = Promise.all(closed).then(() =>
            bsoLock.whenNoneHeld(Math.max(0, deadline - Date.now()))
        );

        Promise.race([settled, timedOut])
            .then(released => {
                clearTimeout(timer);
                if (!released) {
                    Log.warn(
                        {
                            sessions: BinkpSession.liveCount(),
                            locks: bsoLock.heldCount(),
                            maxMs: SHUTDOWN_SESSIONS_MAX_MS,
                        },
                        '[BinkP] Sessions or .bsy locks still open at shutdown; they are released on exit'
                    );
                }
            })
            .catch(() => clearTimeout(timer))
            .then(() => cb(null));
    }

    // ── Private ──────────────────────────────────────────────────────────────

    //  Sweep orphaned .bsy locks left by a prior crashed run before we start
    //  anything that depends on them. Runs unconditionally — outbound sessions
    //  acquire locks too, so this matters even when inbound is disabled.
    _reapStaleLocks(cb) {
        buildSpool(Config())
            .reapStaleLocks()
            .then(reaped => {
                if (reaped > 0) {
                    Log.info({ reaped }, '[BinkP] Reaped stale .bsy locks at startup');
                }
                return cb(null);
            })
            .catch(err => {
                Log.warn(
                    { error: err.message },
                    '[BinkP] Stale-lock sweep failed; continuing'
                );
                return cb(null);
            });
    }

    //  Sweep leaked inbound temp files (binkp_in_*.dt) from |tempDir|. The
    //  in-session finalizer in BinkpSession._destroy unlinks any temps it owns
    //  on error/disconnect, but a hard process kill leaves them behind. This
    //  startup sweep is the safety net.
    _reapInboundTemps(binkpCfg, cb) {
        const tempDir = _.get(binkpCfg, 'tempDir', os.tmpdir());
        const maxAgeMs = _.get(
            binkpCfg,
            'inboundTempMaxAgeMs',
            DEFAULT_INBOUND_TEMP_MAX_AGE_MS
        );
        reapInboundTemps(tempDir, maxAgeMs)
            .then(reaped => {
                if (reaped > 0) {
                    Log.info(
                        { reaped, tempDir },
                        '[BinkP] Reaped leaked inbound temp files at startup'
                    );
                }
                return cb(null);
            })
            .catch(err => {
                Log.warn(
                    { tempDir, error: err.message },
                    '[BinkP] Inbound temp sweep failed; continuing'
                );
                return cb(null);
            });
    }

    _startInbound(binkpCfg, cb) {
        const inbound = _.get(binkpCfg, 'inbound', {});
        if (!inbound.enabled) return cb(null);

        const bindAddress = inbound.address || '0.0.0.0';

        //  Only the binding itself is fixed for the life of the socket.
        //  Everything a session reads is resolved per connection in
        //  _handleConnection() so a config reload applies without a restart.
        this._server = net.createServer(socket => {
            this._handleConnection(socket);
        });
        this._server.on('error', err => {
            Log.error({ error: err.message }, '[BinkP] Server error');
        });

        //  Both ports are checked before anything starts, so a bad one never
        //  leaves the other listener running.
        const tlsCfg = inbound.tls;
        const tlsEnabled = tlsCfg && tlsCfg.enabled;
        let plainPort;
        let tlsPort;
        try {
            plainPort = listenPort(inbound.port, 24554);
            tlsPort = tlsEnabled ? listenPort(tlsCfg.port, 24555) : undefined;
        } catch (err) {
            Log.error(
                { error: err.message },
                '[BinkP] Could not start the inbound server; BinkP inbound is off'
            );
            this._server = null;
            return cb(err);
        }

        //  A listen that fails (the port is in use, say) only emits 'error',
        //  and the callback given to listen() is then never called: startup
        //  must fail rather than wait for it forever. Whatever did start is
        //  closed, since a module whose startup failed is never shut down.
        const listen = (server, port, onListening, done) => {
            const failed = err => {
                server.removeListener('listening', listening);
                Log.error(
                    { port, address: bindAddress, error: err.message },
                    '[BinkP] Could not start the inbound server'
                );
                [this._server, this._tlsServer]
                    .filter(s => s && s.listening)
                    .forEach(s => s.close());
                this._server = null;
                this._tlsServer = null;
                return done(err);
            };
            const listening = () => {
                server.removeListener('error', failed);
                onListening();
            };
            server.once('error', failed);
            try {
                server.listen(port, bindAddress, listening);
            } catch (err) {
                //  listen() throws, rather than emitting 'error', for an
                //  argument it rejects.
                failed(err);
            }
        };

        const startPlain = done => {
            listen(
                this._server,
                plainPort,
                () => {
                    Log.info(
                        { port: this._server.address().port, address: bindAddress },
                        '[BinkP] Inbound server listening'
                    );
                    done(null);
                },
                done
            );
        };

        if (!tlsEnabled) {
            return startPlain(cb);
        }

        // TLS inbound: read cert + key then spin up a second server on tlsCfg.port
        if (!tlsCfg.certFile || !tlsCfg.keyFile) {
            return cb(
                new Error('[BinkP] inbound.tls.enabled requires certFile and keyFile')
            );
        }

        Promise.all([fsp.readFile(tlsCfg.certFile), fsp.readFile(tlsCfg.keyFile)])
            .then(([cert, key]) => {
                this._tlsServer = tls.createServer({ cert, key }, socket => {
                    this._handleConnection(socket);
                });
                this._tlsServer.on('error', err => {
                    Log.error({ error: err.message }, '[BinkP] TLS server error');
                });

                listen(
                    this._tlsServer,
                    tlsPort,
                    () => {
                        Log.info(
                            {
                                port: this._tlsServer.address().port,
                                address: bindAddress,
                            },
                            '[BinkP] Inbound TLS server listening'
                        );
                        startPlain(cb);
                    },
                    cb
                );
            })
            .catch(err => {
                Log.error(
                    { error: err.message },
                    '[BinkP] Failed to start TLS server; check certFile/keyFile'
                );
                cb(err);
            });
    }

    //
    //  Periodic pull cycle: dial every configured peer regardless of
    //  whether we have outbound mail for them, so quiet nodes' echo mail
    //  flows in. A node opts out by setting `pull: false` in its config
    //  block (rare; use only for write-only peers).
    //
    //  This is intentionally separate from the crashmail listener: that
    //  one fires within hundreds of milliseconds when ftn_bso queues
    //  outbound; this one is the heartbeat that keeps incoming mail
    //  flowing during quiet stretches.
    //
    _startPullSchedule(binkpCfg, cb) {
        const scheduleStr = binkpCfg.pullSchedule;
        if (!scheduleStr) {
            Log.debug('[BinkP] No pullSchedule configured; pull cycle disabled');
            return cb(null);
        }

        const sched = later.parse.text(scheduleStr);
        if (sched.error !== -1) {
            Log.warn(
                { schedule: scheduleStr, errorIdx: sched.error },
                '[BinkP] Invalid pullSchedule expression; pull cycle disabled'
            );
            return cb(null);
        }

        this._pullTimer = later.setInterval(() => {
            this._runPullCycle(
                '[BinkP] Scheduled pull cycle starting',
                { scheduled: true },
                () => {}
            );
        }, sched);

        Log.debug({ schedule: scheduleStr }, '[BinkP] Pull schedule set');
        return cb(null);
    }

    //
    //  Crashmail (event-driven, no schedule): when ftn_bso writes a flow
    //  file via flowFileAppendRefs, it emits NewOutboundBSO with the
    //  destination address. We coalesce events that fire within
    //  |crashmailDebounceMs| (default 500 ms) so a multi-message export to
    //  the same peer turns into one session, not N. After the debounce
    //  window elapses, dial whatever set of addresses accumulated.
    //
    _startCrashmailListener(cb) {
        this._crashmailListener = ({ address, hold } = {}) => {
            //  Drop malformed events: a crashmail entry with an undefined
            //  net/node would dedupe to "0:undefined/0" and corrupt the
            //  pending map. Trust ftn_bso to emit valid Address instances
            //  but validate defensively — this listener can be bound to
            //  any future emitter.
            if (!address || typeof address.isValid !== 'function' || !address.isValid()) {
                return;
            }
            //  Held mail (.hlo) waits for the node to call us; it is sent then,
            //  or in a session started for another reason (#1106). So the
            //  node is not dialled for it as such: the dispatch still runs,
            //  and pollNodes() dials it only if it has mail of another
            //  flavour waiting (getNodesWithPendingMail()), such as a .cut
            //  left by an earlier call that failed.
            if (true === hold) {
                this._crashmailHoldSeen = true;
            } else {
                this._crashmailPending.set(addressKey(address), address);
            }

            if (this._crashmailTimer) return; // window already open

            //  Read per burst so a reload retunes the coalescing window
            const debounceMs = _.get(
                Config(),
                'scannerTossers.ftn_bso.binkp.crashmailDebounceMs',
                DEFAULT_CRASHMAIL_DEBOUNCE_MS
            );
            this._crashmailTimer = setTimeout(() => {
                this._crashmailTimer = null;
                const addrs = Array.from(this._crashmailPending.values());
                const holdSeen = this._crashmailHoldSeen;
                this._crashmailPending.clear();
                this._crashmailHoldSeen = false;
                if (addrs.length === 0 && !holdSeen) return;
                Log.info(
                    {
                        count: addrs.length,
                        addrs: addrs.map(a => a.toString()),
                        ...(holdSeen ? { holdQueued: true } : {}),
                    },
                    '[BinkP] Crashmail dispatch'
                );
                caller.pollNodes(addrs, () => {});
            }, debounceMs);
        };

        Events.addListener(
            Events.getSystemEvents().NewOutboundBSO,
            this._crashmailListener
        );
        return cb(null);
    }

    //
    //  The pull cycle, on demand: the binkpPullNow task (and the BinkP poll
    //  menu module) emit BinkpPullRequested with { reason, callback }. Works
    //  whether or not a pullSchedule is set.
    //
    _startPullRequestListener(cb) {
        this._pullRequestListener = ({ reason, callback } = {}) => {
            const done = _.isFunction(callback) ? callback : () => {};
            this._runPullCycle(
                reason || '[BinkP] Requested pull cycle starting',
                { scheduled: false },
                done
            );
        };

        Events.addListener(
            Events.getSystemEvents().BinkpPullRequested,
            this._pullRequestListener
        );
        return cb(null);
    }

    //
    //  One pull cycle: dial every node _pullAddresses() selects, plus any with
    //  mail waiting (pollNodes adds those). Both the schedule and a request
    //  come through here, so they dial the same set. |cb(err, { ran, message })|
    //  is called once every call has ended, or at once when nothing is done:
    //  a cycle already running is not started twice. A node already in a
    //  session (crashmail, an inbound call) is skipped by its .bsy lock.
    //  |scheduled| runs say why they did nothing at debug, not every time at
    //  info: the default pullSchedule fires on boards with no FTN set up.
    //
    _runPullCycle(reason, { scheduled = false } = {}, cb) {
        const quietLog = scheduled ? Log.debug.bind(Log) : Log.info.bind(Log);

        if (!caller.isPollConfigured(Config())) {
            const message =
                'FTN is not configured (no outbound path or networks); nothing to pull';
            quietLog(`[BinkP] ${message}`);
            return cb(null, { ran: false, message });
        }

        if (this._pulling) {
            const message = 'A pull cycle is already running; not starting another';
            quietLog(`[BinkP] ${message}`);
            return cb(null, { ran: false, message });
        }

        const addrs = this._pullAddresses();
        if (0 === addrs.length) {
            quietLog(
                '[BinkP] No nodes to pull from in binkp.nodes; dialing only nodes with mail waiting'
            );
        }

        this._pulling = true;
        Log.info({ count: addrs.length, addrs: addrs.map(a => a.toString()) }, reason);
        let finished = false;
        const finish = err => {
            if (finished) return;
            finished = true;
            this._pulling = false;
            if (err) {
                Log.warn({ error: err.message }, '[BinkP] Pull cycle failed');
                return cb(err);
            }
            quietLog({ count: addrs.length }, '[BinkP] Pull cycle finished');
            return cb(null, { ran: true, message: 'Pull cycle complete' });
        };

        //  pollNodes is async: a throw it does not catch would otherwise
        //  leave _pulling set, and no pull cycle would run again
        Promise.resolve(caller.pollNodes(addrs, finish)).catch(finish);
    }

    //
    //  config.hjson is hot-reloadable. Almost everything this module needs is
    //  read at the point of use -- per inbound connection, per poll, per
    //  crashmail burst -- so a reload applies on its own. Two things can't
    //  work that way and are reconciled here:
    //
    //    * the pull schedule, which is compiled into a timer -> rebuild it
    //    * the inbound listener bindings, which are baked into a socket ->
    //      report that a restart is needed rather than silently ignoring them
    //
    _startConfigWatch(binkpCfg, cb) {
        this._listenerConfig = this._listenerSnapshot(binkpCfg);
        this._pullSchedule = binkpCfg.pullSchedule;

        this._configChangedListener = () => this._applyConfigChange();
        Events.addListener(
            Events.getSystemEvents().ConfigChanged,
            this._configChangedListener
        );
        return cb(null);
    }

    _listenerSnapshot(binkpCfg) {
        return LISTENER_BOUND_KEYS.reduce((snapshot, key) => {
            snapshot[key] = _.get(binkpCfg, key);
            return snapshot;
        }, {});
    }

    _applyConfigChange() {
        const binkpCfg = _.get(Config(), 'scannerTossers.ftn_bso.binkp', {});

        if (binkpCfg.pullSchedule !== this._pullSchedule) {
            this._pullSchedule = binkpCfg.pullSchedule;
            if (this._pullTimer) {
                this._pullTimer.clear();
                this._pullTimer = null;
            }
            //  _startPullSchedule logs the outcome, including a disabled or
            //  unparsable schedule, and never errors
            this._startPullSchedule(binkpCfg, () => {});
            Log.info(
                { schedule: binkpCfg.pullSchedule || null },
                '[BinkP] Pull schedule reloaded'
            );
        }

        //  Compared against the boot-time snapshot rather than the previous
        //  reload: the mismatch stands until the BBS is restarted, so it is
        //  still worth saying on a later reload.
        const current = this._listenerSnapshot(binkpCfg);
        const changed = LISTENER_BOUND_KEYS.filter(
            key => !_.isEqual(current[key], this._listenerConfig[key])
        );
        if (changed.length > 0) {
            Log.warn(
                { changed },
                '[BinkP] Inbound listener settings changed; restart required for them to take effect'
            );
        }
    }

    //  Build the list of addresses for a pull cycle: every entry in
    //  binkp.nodes whose pattern parses as a concrete address (not a
    //  wildcard) and whose config doesn't set `pull: false`.
    //  |binkpCfg| defaults to the live config; pass one explicitly only to
    //  evaluate a set of nodes other than what is currently configured.
    _pullAddresses(binkpCfg) {
        binkpCfg = binkpCfg || _.get(Config(), 'scannerTossers.ftn_bso.binkp', {});
        const nodes = binkpCfg.nodes || {};
        const out = [];
        for (const [pattern, conf] of Object.entries(nodes)) {
            if (conf && conf.pull === false) continue;
            const addr = Address.fromString(pattern);
            if (!addr || !addr.isValid()) {
                Log.debug(
                    { pattern },
                    '[BinkP] Skipping non-concrete node pattern in pull cycle'
                );
                continue;
            }
            out.push(addr);
        }
        return out;
    }

    async _handleConnection(socket) {
        const remote = `${socket.remoteAddress}:${socket.remotePort}`;
        if (this._stopping) {
            //  Accepted just before the listener closed.
            socket.destroy();
            return;
        }
        Log.info({ remote }, '[BinkP] Inbound connection');

        //  Resolved per connection, not per process: config.hjson is
        //  hot-reloadable and a session opened after a reload must honour the
        //  new spool paths, local addresses, node passwords and FREQ config.
        //  Read once here so the values can't shift mid-session.
        const config = Config();
        const binkpCfg = _.get(config, 'scannerTossers.ftn_bso.binkp', {});
        const spool = buildSpool(config);
        const addresses = localAddresses(config);
        const tempDir = _.get(binkpCfg, 'tempDir', os.tmpdir());

        const session = new BinkpSession(socket, {
            role: 'answering',
            ...sessionInfo(config),
            addresses,
            getPassword: remoteAddrs => this._lookupPassword(binkpCfg.nodes, remoteAddrs),
            //  Resolved lazily: the node is not known until M_ADR arrives,
            //  and the OPT frame that carries NR goes out after that.
            requestNR: remoteAddrs => this._lookupRequestNR(binkpCfg.nodes, remoteAddrs),
            gz: remoteAddrs => this._lookupNodeGz(binkpCfg.nodes, remoteAddrs),
            tempDir,
        });

        //  Wire FREQ handler if configured. attachFreqToSession registers both
        //  'incoming-file' (holdEOB) and 'file-received' (resolve + releaseEOB)
        //  listeners. Must be done before other 'file-received' listeners so
        //  readReqFileSync runs while the temp file is still in place.
        const freqCfg = _.get(binkpCfg, 'freq');
        if (freqCfg && freqCfg.enabled !== false) {
            const resolver = new FreqResolver(freqCfg);
            attachFreqToSession(session, resolver, {
                requirePwd: freqCfg.requirePwd || false,
                isSecure: () => session.isSecure(),
            });
        }

        let filesReceived = 0;

        session.on('file-received', () => {
            filesReceived++;
        });

        //  The .bsy locks for the presented addresses (FTS-5005.003 §5.1) are
        //  taken, checked for busy, and released by attachSpoolToSession().

        session.on('session-end', () => {
            Log.info({ remote }, '[BinkP] Session complete');
            if (filesReceived > 0) {
                Events.emit(Events.getSystemEvents().NewInboundBSO);
            }
        });

        session.on('error', err => {
            Log.warn({ remote, error: err.message }, '[BinkP] Session error');
        });

        socket.on('error', err => {
            if (err.code !== 'ECONNRESET') {
                Log.warn({ remote, error: err.message }, '[BinkP] Socket error');
            }
        });

        await attachSpoolToSession(session, spool, null);
        session.start();
    }

    //  Compression is on unless a matching node turns it off. Only an
    //  explicit gz:false counts, so an unrelated wildcard entry cannot
    //  silently disable it for everyone.
    _lookupNodeGz(nodes, remoteAddrStrings) {
        if (_.isEmpty(nodes)) return true;
        for (const addrStr of remoteAddrStrings || []) {
            const addr = Address.fromString(addrStr);
            if (!addr || !addr.isValid()) continue;
            const nodeConf = findBestNodeMatch(nodes, addr);
            if (nodeConf && false === nodeConf.gz) return false;
        }
        return true;
    }

    //  Does any of the remote's addresses match a node configured with
    //  |requestNR|? See the FTS-1028 note in core/binkp/caller.js.
    _lookupRequestNR(nodes, remoteAddrStrings) {
        if (_.isEmpty(nodes)) return false;
        for (const addrStr of remoteAddrStrings || []) {
            const addr = Address.fromString(addrStr);
            if (!addr || !addr.isValid()) continue;
            const nodeConf = findBestNodeMatch(nodes, addr);
            if (nodeConf && true === nodeConf.requestNR) return true;
        }
        return false;
    }

    //
    //  The distinct session passwords configured for the presented addresses.
    //  Every one is returned, not just the first: an M_PWD has to match each
    //  passworded address, so addresses that disagree mean the session is
    //  refused (BinkpSession._expectedPassword), as binkd does.
    //
    _lookupPassword(nodes, remoteAddrStrings) {
        if (_.isEmpty(nodes)) return [];
        const passwords = new Set();
        for (const addrStr of remoteAddrStrings || []) {
            const addr = Address.fromString(addrStr);
            if (!addr || !addr.isValid()) continue;
            //  findBestNodeMatch picks the most-specific pattern match so a
            //  per-node override always wins over a catch-all wildcard.
            const nodeConf = findBestNodeMatch(nodes, addr);
            if (nodeConf && nodeConf.sessionPassword) {
                passwords.add(nodeConf.sessionPassword);
            }
        }
        return Array.from(passwords);
    }
};
