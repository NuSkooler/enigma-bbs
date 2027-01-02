'use strict';

const { EventEmitter } = require('events');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const zlib = require('zlib');

const { FrameParser, buildCommandFrame, buildDataFrame, EOF_FRAME } = require('./frame');
const { Commands, CommandNames, Opts } = require('./commands');
const { generateChallenge, computeResponse, verifyResponse } = require('./cram');
const { plainFileName } = require('./file_name');
const Log = require('../logger').log;

const BINKP_VER = '1.1';
const SEND_CHUNK_SIZE = 4096;
const SESSION_TIMEOUT_MS = 300_000; // 5 min

//  How long an aborted session waits for the peer to close after our M_BSY
//  before the socket is destroyed.
const ABORT_CLOSE_GRACE_MS = 1000;

//  Every session whose socket has not closed yet. See abortAll().
const liveSessions = new Set();

//  Runaway guard only, not part of the protocol. A batch carrying nothing but
//  the two M_EOBs always ends the session, so this can only be reached by a
//  peer that keeps talking; better to hang up than to loop forever.
const MAX_BATCHES = 16;

// Extensions that are already compressed — don't waste CPU trying to GZ them.
// Arcmail day-of-week bundles (*.mo0, *.tu1, etc.) are also pre-compressed.
const ALREADY_COMPRESSED_RE = /\.(zip|arc|arj|lzh|lha|gz|bz2|zst|pk[34]|zoo)$/i;
const ARCMAIL_RE = /\.(su|mo|tu|we|th|fr|sa)[0-9a-z]$/i;

function _isCompressed(filename) {
    return ALREADY_COMPRESSED_RE.test(filename) || ARCMAIL_RE.test(filename);
}

//
//  Delete or truncate a file we have sent, as its flow file asked.
//
//  |checkTarget|, when given, is BsoSpool's classification of the file, run
//  again here: the directory structure may have changed while the file was
//  on the wire. unlink() never follows a final symlink, so a delete only ever
//  removes the entry named.
//
async function deleteSentFile(filePath, checkTarget) {
    if (checkTarget) {
        const classified = await checkTarget();
        if (!classified || !classified.allowed) {
            Log.warn(
                { path: filePath },
                '[BinkP] Sent file is no longer inside the mail directories; leaving it in place'
            );
            return;
        }
    }
    await fsp.unlink(filePath);
}

//
//  Truncation is opened without following a final symlink and without
//  O_TRUNC, so the file that is truncated is the one checked: the open file's
//  inode has to be the one at the classified real path. O_NONBLOCK keeps a
//  FIFO swapped in under the name from stalling the session. Neither flag
//  exists on Windows, where the fallback is a plain open.
//
async function truncateSentFile(filePath, checkTarget) {
    const flags =
        fs.constants.O_WRONLY |
        (fs.constants.O_NOFOLLOW || 0) |
        (fs.constants.O_NONBLOCK || 0);

    const handle = await fsp.open(filePath, flags);
    try {
        const stat = await handle.stat();
        if (!stat.isFile()) {
            throw new Error('not a regular file');
        }

        if (checkTarget) {
            const classified = await checkTarget();
            const real =
                classified && classified.allowed
                    ? await fsp.stat(classified.realPath).catch(() => null)
                    : null;
            if (!real || real.ino !== stat.ino || real.dev !== stat.dev) {
                Log.warn(
                    { path: filePath },
                    '[BinkP] Sent file is no longer inside the mail directories; leaving it in place'
                );
                return;
            }
        }

        await handle.truncate(0);
    } finally {
        await handle.close();
    }
}

//
//  BinkpSession — implements BinkP 1.1 as both answering and originating node.
//
//  opts:
//    role         : 'answering' | 'originating'
//    addresses    : string[]   — our 5D FTN addresses ('zone:net/node@domain')
//    systemName   : string
//    sysopName    : string
//    location     : string
//    mailerVer    : string     — e.g. 'ENiGMA/0.4.0'
//    getPassword  : (remoteAddrs: string[]) => string|string[]|null
//                             — called once remote addresses are known. An
//                               array lists the distinct passwords configured
//                               for those addresses; more than one means they
//                               disagree, and an answering session refuses.
//    sendIfPwd    : boolean    — refuse to send files on non-secure sessions
//    tempDir      : string     — directory for inbound temp files
//    hasFile      : (name, size, timestamp) => boolean
//                             — return true to skip (M_GOT) a duplicate inbound file
//
//  Events emitted:
//    'addresses'      (addrs: string[])                — remote's M_ADR received
//    'authenticated'  (isSecure, addresses: string[])  — auth complete; |addresses|
//                                                        are the remote's addresses
//                                                        this session may carry mail for
//    'incoming-file'  (name, size, timestamp)          — inbound transfer started (M_FILE received)
//    'file-received'  (name, size, timestamp, tempPath) — inbound file ready
//    'file-abandoned' (name, size, timestamp)          — inbound file over without
//                                                        being handed on: postponed
//                                                        (M_SKIP), asked for again
//                                                        in the clear (NZ), or the
//                                                        session was torn down.
//                                                        Every 'incoming-file' is
//                                                        followed by exactly one
//                                                        'file-received' or
//                                                        'file-abandoned'.
//    'file-sent'      (name, size, timestamp)          — outbound file acknowledged
//                                                        (M_GOT; also when the remote
//                                                        M_GOTs a file before we have
//                                                        finished sending it)
//    'file-skipped'   (name, size, timestamp)          — remote sent M_SKIP
//    'busy'           (reason: string)                 — remote sent M_BSY
//    'session-end'    ()                               — clean finish
//    'disconnect'     ()                               — socket closed mid-session
//    'error'          (err)                            — fatal error
//
//  The |name| on the two inbound events is always a plain file name: escapes
//  decoded, no path components (see file_name.js). A file whose name does
//  not reduce to one is answered with M_GOT and never reaches a listener.
//
//  API:
//    queueFile(filePath, name, size, timestamp, disposition, guard)
//      disposition: 'delete' | 'truncate' | 'keep'
//      guard: { allowed, checkTarget, stillLocked } as decided by BsoSpool.
//        A delete or truncate happens only with allowed === true; without a
//        guard the file is sent and left as it is.
//        checkTarget(): re-classifies the file just before it is deleted or
//        truncated; see core/bso_flow_paths.js.
//        stillLocked(): false once the .bsy covering the file is no longer
//        held; the file is then left in place.
//    start()
//
class BinkpSession extends EventEmitter {
    constructor(socket, opts) {
        super();
        this._socket = socket;
        this._opts = opts;

        this._parser = new FrameParser();
        this._state = 'handshake'; // 'handshake' | 'transfer' | 'done'
        this._authState = 'P_NULL'; // 'P_NULL' | 'P_SECURE' | 'P_NONSECURE'

        // Handshake tracking
        this._cramChallenge = null; // hex: challenge we issued (answering)
        this._remoteCramChallenge = null; // hex: challenge from answering side
        this._gotRemoteADR = false;
        this._sentPwd = false;
        this._remoteAddresses = [];
        //  The remote addresses this session may carry mail for. Empty until
        //  authentication completes. See _authenticatedAddresses().
        this._authAddresses = [];
        this._remoteOpts = new Set();

        // Negotiated capabilities
        this._useNR = false;
        this._useND = false;
        this._useGZ = false;
        this._useEXTCMD = false;
        //  Set by an NZ on M_GET: compression stays off for the session,
        //  whatever OPT the remote sends after it (#1261).
        this._nzForced = false;

        // Transfer state
        this._sendQueue = []; // { name, path, size, timestamp, disposition }
        this._currentSend = null; // { name, path, size, timestamp, disposition, offset, nrPending, readStream }
        this._currentRecv = null; // { name, size, timestamp, tempPath, bytesReceived, writeStream }
        //  Set when we have answered an NR-mode M_FILE (offset -1) with
        //  M_GET and are waiting for the sender to re-announce the file.
        this._pendingOffsetReq = null; // { name, size, timestamp, useGZ }
        this._pendingGots = new Map(); // `name\0size\0ts` → { name, path, size, timestamp, disposition }
        //  Cleanup side effects -- the unlink or truncate of a file the
        //  remote has acknowledged, or the unlink of an abandoned inbound
        //  temp file -- still in flight. The session is not done until these
        //  land: 'session-end' is what callers act on, and what the process
        //  may exit after. A sent packet still on disk is picked up by the
        //  next outbound scan and delivered a second time.
        this._pendingDispositions = new Set();
        //  Files we have already asked to have resent uncompressed, so a
        //  second failure falls through to M_SKIP instead of looping.
        this._nzRequested = new Set();

        //  Inbound temp files we own. Added when we start writing one and
        //  removed on successful M_GOT — anything left here at _destroy()
        //  time is a partial that the peer dropped on us.
        this._inboundTempPaths = new Set();

        //  Every receive that has not yet answered for itself: added when it
        //  begins, removed when it is acknowledged (M_GOT), postponed or
        //  given up on (M_SKIP, an NZ request) -- the same places that set
        //  its |_settled| flag. |_currentRecv| is only the newest of them: a
        //  compressed file is still being flushed when the next M_FILE
        //  replaces it there, and a batch must not close, nor the next one
        //  open, while that older file's M_GOT is still to come (#1043).
        //  The current receive, when there is one, is always in here too.
        this._unsettledRecvs = new Set();
        //  Set once _destroy has run; nothing inbound is handed on after it.
        this._destroyed = false;

        this._localEOBSent = false;
        this._localEOB = false;
        this._remoteEOB = false;

        //  binkp/1.1 batches. |_batchMsgCount| counts command frames both
        //  sent and received since the batch began, which is what decides
        //  whether another one follows -- see _onBatchComplete.
        this._batchMsgCount = 0;
        this._batchesDone = 0;
        this._remoteVer = null; // { major, minor } from the remote's VER

        this._sendHeld = false;
        this._timeoutHandle = null;
        this._batchEndPending = false;
        this._waitingForClose = false;
        this._eobHold = 0; // >0 means an async handler (e.g. FREQ) needs more time before M_EOB
        this._authHold = null; // see holdAuth()
        this._heldFrames = null; // frames received while an M_PWD answer is held

        // Pause the socket so no data is consumed until start() is called.
        // This prevents frame processing before the application has finished
        // setting up event listeners and queuing initial files.
        socket.pause();
        socket.on('data', chunk => this._parser.push(chunk));
        socket.on('error', err => this._onSocketError(err));
        socket.on('close', () => {
            liveSessions.delete(this);
            this._onSocketClose();
        });
        this._parser.on('frame', frame => this._onFrame(frame));
        if (!socket.destroyed) {
            liveSessions.add(this);
        }
    }

    //
    //  End the session now because this system is stopping: M_BSY |reason|
    //  ("try again later", which is what a restart is; binkd counts M_ERR
    //  against the node instead), then close. The close goes the usual way --
    //  'disconnect', or 'session-end' if nothing was outstanding -- so whatever
    //  is attached releases the session's locks as on any other drop. A peer
    //  that does not close its side is cut off after ABORT_CLOSE_GRACE_MS.
    //
    abort(reason) {
        if (this._aborted || this._socket.destroyed) {
            return;
        }
        this._aborted = true;
        //  Whatever goes wrong from here on is part of closing, not news to
        //  whoever was listening.
        this.on('error', () => {});
        //  A socket that never connected, or has lost its connection, has
        //  nothing to say goodbye on.
        const readyState = this._socket.readyState;
        const connected =
            this._socket.writable &&
            (undefined === readyState ||
                'open' === readyState ||
                'writeOnly' === readyState);
        if (!connected) {
            this._destroy(false);
            return;
        }
        if (this._state !== 'done') {
            Log.info({ reason }, '[BinkP] Ending session: sending M_BSY');
            try {
                this._sendCmd(Commands.M_BSY, reason);
            } catch (err) {
                //  closing anyway
            }
        }
        this._destroy(true);
        const timer = setTimeout(() => {
            if (!this._socket.destroyed) {
                this._socket.destroy();
            }
        }, ABORT_CLOSE_GRACE_MS);
        timer.unref();
        this._socket.once('close', () => clearTimeout(timer));
    }

    //  abort() every live session. Returns how many there were.
    static abortAll(reason) {
        const sessions = Array.from(liveSessions);
        sessions.forEach(session => session.abort(reason));
        return sessions.length;
    }

    //  Sessions whose socket has not closed yet.
    static liveCount() {
        return liveSessions.size;
    }

    queueFile(filePath, name, size, timestamp, disposition, guard = null) {
        this._sendQueue.push({
            path: filePath,
            name,
            size,
            timestamp,
            disposition,
            guard,
        });
    }

    // Pause outbound file sending until releaseSend() is called.
    // Use this on answering sessions when you need to load outbound files
    // asynchronously after receiving the remote's M_ADR.
    holdSend() {
        this._sendHeld = true;
    }

    releaseSend() {
        if (!this._sendHeld) return;
        this._sendHeld = false;
        if (this._state === 'transfer' && !this._currentSend && !this._localEOBSent) {
            setImmediate(() => this._sendNext());
        }
    }

    start() {
        if (this._aborted) {
            return; //  ended (abort()) before it started
        }
        this._socket.resume();
        this._resetTimeout();
        if (this._opts.role === 'answering') {
            this._sendAnsweringBanner();
        } else {
            this._sendOriginatingBanner();
        }
    }

    // ── Banner / handshake ──────────────────────────────────────────────────

    _sendAnsweringBanner() {
        // CRAM challenge MUST be the very first frame sent by the answering side
        this._cramChallenge = generateChallenge().toString('hex');
        this._sendCmd(Commands.M_NUL, `OPT CRAM-MD5-${this._cramChallenge}`);
        this._sendInfoFrames();
    }

    _sendOriginatingBanner() {
        this._sendInfoFrames();
        // M_PWD is deferred until we receive M_ADR from the answering side
    }

    _sendInfoFrames() {
        const {
            systemName = 'ENiGMA BBS',
            sysopName = 'SysOp',
            location = 'Unknown',
            mailerVer = 'ENiGMA/0.4.0',
            addresses = [],
        } = this._opts;

        this._sendCmd(Commands.M_NUL, `SYS ${systemName}`);
        this._sendCmd(Commands.M_NUL, `ZYZ ${sysopName}`);
        this._sendCmd(Commands.M_NUL, `LOC ${location}`);
        this._sendCmd(Commands.M_NUL, `NDL 115200,TCP,BINKP`);
        this._sendCmd(Commands.M_NUL, `TIME ${new Date().toUTCString()}`);
        this._sendCmd(Commands.M_NUL, `VER ${mailerVer} binkp/${BINKP_VER}`);
        this._sendCmd(Commands.M_ADR, addresses.join(' '));
    }

    _sendPwd() {
        if (this._sentPwd) return;
        this._sentPwd = true;

        const caps = [Opts.NDA, Opts.EXTCMD];
        if (this._gzAllowed()) {
            caps.splice(1, 0, Opts.GZ);
        }
        //  NR is a request that the *remote* send to us in NR mode, not an
        //  advert that we understand it (FTS-1028). It costs a round trip
        //  per file and the spec is explicit that it "degrades performance
        //  over regular quality connections and it should be used only if
        //  absolutely necessary", so it stays off unless a node opts in.
        //  Answering an inbound OPT NR is unconditional -- see _onPwd.
        if (this._wantNR()) {
            caps.unshift(Opts.NR);
        }
        this._sendCmd(Commands.M_NUL, `OPT ${caps.join(' ')}`);

        const password = this._lookupPassword();

        if (this._remoteCramChallenge && password) {
            const response = computeResponse(password, this._remoteCramChallenge);
            this._sendCmd(Commands.M_PWD, `CRAM-MD5-${response}`);
        } else {
            this._sendCmd(Commands.M_PWD, password || '-');
        }
    }

    //  Should we ask the remote to send to us in NR mode? |requestNR| is a
    //  boolean or a predicate over the remote's addresses, so the answering
    //  side can decide per node once M_ADR has arrived.
    _wantNR() {
        const requestNR = this._opts.requestNR;
        if (typeof requestNR === 'function') {
            return true === requestNR(this._remoteAddresses);
        }
        return true === requestNR;
    }

    //  May we compress for this peer? |gz| is a boolean or a predicate over
    //  the remote's addresses; absent means yes. Switching it off for a node
    //  neither advertises GZ nor compresses to it — an escape hatch for a
    //  peer whose decompressor we cannot fix.
    _gzAllowed() {
        const gz = this._opts.gz;
        if (undefined === gz || null === gz) {
            return true;
        }
        if (typeof gz === 'function') {
            return false !== gz(this._remoteAddresses);
        }
        return false !== gz;
    }

    _lookupPassword() {
        return this._expectedPassword().password;
    }

    //
    //  The password configured for |addrs| (default: every address the remote
    //  presented), as { password, inconsistent }. |inconsistent| is set when
    //  the addresses carry different passwords: no single M_PWD can match
    //  them all, so binkd refuses such a caller with "Bad password".
    //
    _expectedPassword(addrs = this._remoteAddresses) {
        const raw =
            typeof this._opts.getPassword === 'function'
                ? this._opts.getPassword(addrs)
                : this._opts.password;
        if (Array.isArray(raw)) {
            const distinct = Array.from(new Set(raw.filter(Boolean)));
            return {
                password: distinct.length === 1 ? distinct[0] : null,
                inconsistent: distinct.length > 1,
            };
        }
        return { password: raw || null, inconsistent: false };
    }

    //  Whether a session password is configured for |addr|, one of the
    //  addresses the remote presented.
    hasPasswordFor(addr) {
        const { password, inconsistent } = this._expectedPassword([addr]);
        return Boolean(password) || inconsistent;
    }

    //
    //  The remote addresses this session may carry mail for, once it has
    //  authenticated. A secure session covers every address presented -- the
    //  password matched each one that has a password. A non-secure session
    //  covers only addresses with no password configured. The answering side
    //  never reaches a non-secure session with a passworded address in it
    //  (_onPwd refuses first), so the filter only holds that line again.
    //
    _authenticatedAddresses(isSecure) {
        if (isSecure || typeof this._opts.getPassword !== 'function') {
            return this._remoteAddresses.slice();
        }
        return this._remoteAddresses.filter(a => {
            const { password, inconsistent } = this._expectedPassword([a]);
            return !password && !inconsistent;
        });
    }

    //
    //  The remote presented an address we hold a password for, and its M_PWD
    //  does not match. binkd answers M_ERR "Bad password" and ends the session
    //  before any transfer (protocol.c PWD()); do the same. Nothing is queued
    //  or offered: the transfer phase is never entered.
    //
    _refuseAuth(why) {
        Log.warn(
            {
                remoteAddresses: this._remoteAddresses,
                peer: this._socket.remoteAddress,
                why,
            },
            '[BinkP] Password does not match the one configured for the presented address; refusing session'
        );
        this._state = 'done';
        if (this._timeoutHandle) clearTimeout(this._timeoutHandle);
        this._sendCmd(Commands.M_ERR, 'Bad password');
        //  Graceful, so the M_ERR reaches the remote before the close.
        this._destroy(true);
        this.emit('error', new Error('Bad password'));
    }

    // ── Frame dispatch ──────────────────────────────────────────────────────

    _onFrame(frame) {
        this._resetTimeout();

        //  Arrived behind an M_PWD whose answer is held (holdAuth()): kept,
        //  in order, for after it is answered.
        if (this._heldFrames) {
            this._heldFrames.push(frame);
            return;
        }

        if (frame.type === 'data') {
            return this._onDataFrame(frame.data);
        }

        const { cmd, arg } = frame;

        if (this._state === 'handshake') {
            this._onHandshakeCommand(cmd, arg);
        } else if (this._state === 'transfer') {
            ++this._batchMsgCount;
            this._onTransferCommand(cmd, arg);
        }
    }

    _onHandshakeCommand(cmd, arg) {
        switch (cmd) {
            case Commands.M_NUL:
                return this._onNul(arg);
            case Commands.M_ADR:
                return this._onAdr(arg);
            case Commands.M_PWD:
                return this._onPwd(arg);
            case Commands.M_OK:
                return this._onOk(arg);
            case Commands.M_ERR:
                return this._onRemoteErr(arg);
            case Commands.M_BSY:
                return this._onBsy(arg);
            default:
                Log.debug(
                    { cmd: CommandNames[cmd] || cmd },
                    '[BinkP] Unexpected command during handshake'
                );
        }
    }

    _onTransferCommand(cmd, arg) {
        switch (cmd) {
            case Commands.M_NUL:
                //  Mostly informational here, but a late "OPT ..." still
                //  counts: clrghouz confirms its options after M_OK. See
                //  _applyRemoteOpts().
                return this._onNul(arg);
            case Commands.M_FILE:
                return this._onFile(arg);
            case Commands.M_GOT:
                return this._onGot(arg);
            case Commands.M_GET:
                return this._onGet(arg);
            case Commands.M_EOB:
                return this._onEob();
            case Commands.M_SKIP:
                return this._onSkip(arg);
            case Commands.M_ERR:
                return this._onRemoteErr(arg);
            case Commands.M_BSY:
                return this._onBsy(arg);
            default:
                Log.debug(
                    { cmd: CommandNames[cmd] || cmd },
                    '[BinkP] Unexpected command during transfer'
                );
        }
    }

    // ── Handshake command handlers ──────────────────────────────────────────

    _onNul(arg) {
        const spaceIdx = arg.indexOf(' ');
        const keyword = spaceIdx < 0 ? arg : arg.slice(0, spaceIdx);
        const value = spaceIdx < 0 ? '' : arg.slice(spaceIdx + 1);

        if (keyword !== 'OPT') {
            if ('VER' === keyword) {
                //  The first VER naming a binkp version is kept, as the first
                //  M_ADR is (_onAdr): it decides whether another batch
                //  follows, and a later one must not change that mid-session
                //  (#1261). One without a version says nothing, and does not
                //  stop a later one from being read.
                //  e.g. "binkd/1.1a-115/Linux binkp/1.1"
                const m = /binkp\/(\d+)\.(\d+)/i.exec(value);
                if (m && this._remoteVer) {
                    Log.debug(
                        { ver: value, kept: this._remoteVer },
                        '[BinkP] Ignoring a repeated VER'
                    );
                    return;
                }
                if (m) {
                    this._remoteVer = {
                        major: parseInt(m[1], 10),
                        minor: parseInt(m[2], 10),
                    };
                }
            }
            return;
        }

        for (const token of value.split(/\s+/)) {
            if (token.startsWith('CRAM-MD5-')) {
                // Only valid as the very first frame from the answering side.
                // We gate on !_gotRemoteADR: if we've already seen M_ADR, the CRAM
                // window has closed and we must fall back to plaintext.
                if (this._opts.role === 'originating' && !this._gotRemoteADR) {
                    this._remoteCramChallenge = token.slice('CRAM-MD5-'.length);
                }
            } else {
                this._remoteOpts.add(token);
            }
        }

        //  Options confirmed after M_OK (see _applyRemoteOpts)
        if (this._opts.role === 'originating' && 'P_NULL' !== this._authState) {
            this._applyRemoteOpts();
        }
    }

    _onAdr(arg) {
        //  The addresses are those of the first M_ADR. The password check,
        //  the addresses the session covers, and the .bsy locks taken for
        //  them (core/binkp/bso_spool.js) all go by that list; a later M_ADR
        //  changing it would leave them disagreeing.
        if (this._gotRemoteADR) {
            Log.info(
                { presented: this._remoteAddresses, ignored: arg },
                '[BinkP] Remote sent M_ADR again; keeping the addresses it presented first'
            );
            return;
        }
        this._remoteAddresses = arg.split(/\s+/).filter(Boolean);
        this._gotRemoteADR = true;
        this.emit('addresses', this._remoteAddresses);

        if (this._opts.role === 'originating' && !this._sentPwd) {
            this._sendPwd();
        }
    }

    _onPwd(arg) {
        if (this._opts.role !== 'answering') {
            Log.warn('[BinkP] Received M_PWD as originating side — ignoring');
            return;
        }

        //  See holdAuth(). Answered once the hold settles, unless the
        //  session was ended meanwhile (M_BSY). Frames the caller sent after
        //  M_PWD without waiting for M_OK are held meanwhile and handled
        //  afterwards, in order, as they would have been without the hold;
        //  on a session ended meanwhile they are dropped.
        if (this._authHold) {
            if (this._heldFrames) {
                return; //  a second M_PWD while the first is held
            }
            this._heldFrames = [];
            this._authHold.then(() => {
                const held = this._heldFrames;
                this._heldFrames = null;
                if (this._socket.destroyed || 'handshake' !== this._state) {
                    return;
                }
                this._answerPwd(arg);
                for (const frame of held) {
                    if (this._socket.destroyed) break;
                    this._onFrame(frame);
                }
            });
            return;
        }
        this._answerPwd(arg);
    }

    //
    //  Answering side: do not answer M_PWD -- no M_OK, no 'authenticated',
    //  nothing queued or received -- until |promise| settles. Used while the
    //  presented addresses' .bsy locks are taken, so a busy session's M_BSY
    //  always goes out before any M_OK.
    //
    holdAuth(promise) {
        this._authHold = Promise.resolve(promise).then(
            () => {},
            () => {}
        );
    }

    _answerPwd(arg) {
        const { password, inconsistent } = this._expectedPassword();
        if (inconsistent) {
            return this._refuseAuth('presented addresses have different passwords');
        }

        let isSecure = false;

        if (arg.startsWith('CRAM-MD5-') && this._cramChallenge && password) {
            isSecure = verifyResponse(
                password,
                this._cramChallenge,
                arg.slice('CRAM-MD5-'.length)
            );
        } else if (password) {
            isSecure = arg === password;
        }

        //  A password is configured and the remote did not give it: refuse,
        //  as binkd does. With no password configured for any presented
        //  address the session is non-secure, which is not an error.
        if (password && !isSecure) {
            return this._refuseAuth(
                arg.startsWith('CRAM-MD5-') ? 'CRAM-MD5 response' : 'plain password'
            );
        }

        this._authState = isSecure ? 'P_SECURE' : 'P_NONSECURE';
        this._authAddresses = this._authenticatedAddresses(isSecure);

        const confirmedOpts = [];
        //  FTS-1028: "If remote sends the M_NUL \"OPT NR\" frame, a mailer
        //  MUST send files in NR mode if it supports this." The frame is a
        //  request that *we* send in NR mode -- not a capability advert --
        //  so echoing it back is both the acknowledgement and our own
        //  request, and is only correct when we actually want NR inbound.
        if (this._remoteOpts.has(Opts.NR)) {
            this._useNR = true;
        }
        if (this._wantNR()) {
            confirmedOpts.push(Opts.NR);
        }
        // Prefer NDA (asymmetric) over ND; either means we wait for M_GOT before disposing
        if (this._remoteOpts.has(Opts.NDA)) {
            confirmedOpts.push(Opts.NDA);
            this._useND = true;
        } else if (this._remoteOpts.has(Opts.ND)) {
            confirmedOpts.push(Opts.ND);
            this._useND = true;
        }
        // GZ requires EXTCMD — only enable both together
        if (this._remoteOpts.has(Opts.EXTCMD)) {
            confirmedOpts.push(Opts.EXTCMD);
            this._useEXTCMD = true;
            if (this._remoteOpts.has(Opts.GZ) && this._gzAllowed()) {
                confirmedOpts.push(Opts.GZ);
                this._useGZ = true;
            }
        }

        if (confirmedOpts.length > 0) {
            this._sendCmd(Commands.M_NUL, `OPT ${confirmedOpts.join(' ')}`);
        }

        this._sendCmd(Commands.M_OK, isSecure ? 'secure' : 'non-secure');
        this.emit('authenticated', isSecure, this._authAddresses.slice());
        this._enterTransfer();
    }

    _onOk(arg) {
        const isSecure = arg.trim() === 'secure';
        this._authState = isSecure ? 'P_SECURE' : 'P_NONSECURE';
        //  We dialled this node and know who it is meant to be; the session
        //  covers every address it presented. binkd keeps going here too,
        //  with a warning, when it sent a password and the answer comes back
        //  non-secure (protocol.c OK()). We stay non-secure, so whatever it
        //  sends lands in the non-secure inbound.
        this._authAddresses = this._remoteAddresses.slice();
        if (!isSecure && this._lookupPassword()) {
            Log.warn(
                { remoteAddresses: this._remoteAddresses },
                '[BinkP] Remote answered non-secure although we sent a password'
            );
        }

        // Answering side confirms opts in M_NUL before M_OK; pick up what they confirmed
        this._applyRemoteOpts();

        this.emit('authenticated', isSecure, this._authAddresses.slice());
        this._enterTransfer();
    }

    //
    //  Apply the options the answering side has confirmed so far. binkd sends
    //  its M_NUL OPT before M_OK, but not every mailer does: clrghouz sends
    //  "OPT NR MB EXTCMD ... GZ" *after* M_OK. Options confirmed before M_OK
    //  are applied from _onOk(); any confirmed afterwards are applied from
    //  _onNul() as they arrive, so a GZ token on the M_FILE that follows is
    //  honoured. Without that the compressed stream was taken for the plain
    //  file and the session waited for bytes that never came, until timeout.
    //
    //  Known gap (#1261): a file we have already started to send when a late
    //  OPT arrives -- usually our first -- goes out as it was offered, in
    //  plain mode at offset 0, without the NR or GZ the OPT asks for. That
    //  is valid binkp and the remote takes it; waiting for a late OPT before
    //  the first send would delay every session with a peer that sends none.
    //
    _applyRemoteOpts() {
        if (this._remoteOpts.has(Opts.NR)) {
            this._useNR = true;
        }
        if (this._remoteOpts.has(Opts.NDA) || this._remoteOpts.has(Opts.ND)) {
            this._useND = true;
        }
        if (this._remoteOpts.has(Opts.EXTCMD)) {
            this._useEXTCMD = true;
            //  Not after an NZ: the remote asked us to stop compressing, and
            //  an OPT repeating GZ later does not take that back.
            if (this._remoteOpts.has(Opts.GZ) && this._gzAllowed() && !this._nzForced) {
                this._useGZ = true;
            }
        }
    }

    _onRemoteErr(arg) {
        Log.warn({ reason: arg }, '[BinkP] Remote sent M_ERR');
        this.emit('error', new Error(`Remote error: ${arg}`));
        this._destroy();
    }

    _onBsy(arg) {
        Log.info({ reason: arg }, '[BinkP] Remote busy');
        this.emit('busy', arg);
        this._destroy();
    }

    // ── Transfer phase ──────────────────────────────────────────────────────

    _enterTransfer() {
        this._state = 'transfer';
        if (!this._sendHeld) {
            setImmediate(() => this._sendNext());
        }
    }

    _sendNext() {
        if (this._state !== 'transfer' || this._currentSend) return;

        if (this._localEOBSent) {
            //  M_EOB is already out, so nothing further will be offered this
            //  batch — but state can still settle after it (a late M_GOT
            //  clearing the last pending file, or an M_SKIP dropping the
            //  send in flight). Re-test for completion instead of just
            //  returning, or the batch reaches a finished state with nobody
            //  left to notice and the session hangs to its timeout.
            this._checkDone();
            return;
        }

        //  Nothing goes out before authentication has completed.
        if ('P_NULL' === this._authState) {
            return;
        }

        const canSend = !this._opts.sendIfPwd || this._authState === 'P_SECURE';

        if (!canSend || this._sendQueue.length === 0) {
            //  An async handler (e.g. FREQ resolver) holds M_EOB while it
            //  resolves files. Don't send M_EOB until the hold is released.
            if (this._eobHold > 0) return;
            //  Answering side defers M_EOB until the remote has sent its M_EOB.
            //  This gives async handlers time to process inbound files (e.g.
            //  .req FREQ requests) and queue responses before M_EOB goes out.
            //  _onEob will call _sendNext() again once _remoteEOB becomes true.
            if (this._opts.role === 'answering' && !this._remoteEOB) return;
            //  Every file sent must be acknowledged first, as binkd does. Each
            //  M_GOT, M_SKIP or M_GET for one calls _sendNext() again.
            if (this._pendingGots.size > 0) return;
            this._localEOBSent = true;
            this._localEOB = true;
            this._sendCmd(Commands.M_EOB, '');
            this._checkDone();
            return;
        }

        const file = this._sendQueue.shift();
        const useGZ = this._sendCompressed(file);
        this._currentSend = {
            ...file,
            offset: 0,
            nrPending: this._useNR,
            useGZ,
            readStream: null,
        };

        //  NR mode: offer the file with an offset of -1 and let the remote
        //  name the offset it wants (FTS-1028 sec. 2). _onGet resumes from there.
        this._sendFileHeader(this._useNR ? -1 : 0);

        if (!this._useNR) {
            this._pumpFile();
        }
        // else: wait for M_GET from remote before pumping
    }

    //
    //  GZ only when both sides negotiated EXTCMD+GZ and the file isn't
    //  already compressed (arcmail bundles, zips, etc.).
    //
    //  Nor when it is empty. A 0-byte file is sent as one empty data frame,
    //  the way binkd sends it (see _pumpFile), and every receiver finishes it
    //  on that frame. Compressed, it would be a few bytes of deflate framing
    //  that decompress to nothing: an ENiGMA receiver (0.7.0 too) counts the
    //  decompressed bytes to know a file is over, so it would wait for the
    //  next M_FILE or M_EOB, and we hold M_EOB back until the file is
    //  acknowledged.
    //
    _sendCompressed(file) {
        return (
            this._useGZ && this._useEXTCMD && file.size > 0 && !_isCompressed(file.name)
        );
    }

    //
    //  Emit M_FILE for the current send at |offset|.
    //
    //  M_FILE is the only thing that opens a file on the receiving side --
    //  FTS-1026: "Until the next M_FILE command is received, all data frames
    //  must carry data from this file" -- and a receiver that has answered
    //  with M_GET has already torn its inbound state down (binkd closes the
    //  file and zeroes its receive struct the moment it sends M_GET). So
    //  every start *or restart* of a transfer must be preceded by a fresh
    //  M_FILE, which FTS-1026 spells out under M_GET: "proceed with
    //  transmission of the file requested starting with an appropriate
    //  M_FILE".
    //
    _sendFileHeader(offset) {
        const cs = this._currentSend;
        if (!cs) return;
        // Append GZ token only when EXTCMD is active — old implementations
        // without EXTCMD concatenate extra tokens into the filename.
        const gzToken = cs.useGZ ? ' GZ' : '';
        this._sendCmd(
            Commands.M_FILE,
            `${cs.name} ${cs.size} ${cs.timestamp} ${offset}${gzToken}`
        );
    }

    //  Tear down whatever is feeding an in-flight send. Safe when nothing is
    //  in flight: an NR-mode send sits with a null readStream while it waits
    //  for M_GET. Listeners come off first so a destroy can't re-enter
    //  _sendNext through the 'error'/'end' handlers _pumpFile installed.
    _teardownSendStreams(cs) {
        if (!cs) return;
        if (cs.drainHandler) {
            this._socket.removeListener('drain', cs.drainHandler);
            cs.drainHandler = null;
        }
        for (const key of ['deflateStream', 'readStream']) {
            const stream = cs[key];
            if (!stream) continue;
            stream.removeAllListeners();
            stream.on('error', () => {});
            stream.destroy();
            cs[key] = null;
        }
    }

    _pumpFile() {
        const cs = this._currentSend;
        if (!cs || this._state !== 'transfer') return;

        const rs = fs.createReadStream(cs.path, {
            start: cs.offset,
            highWaterMark: SEND_CHUNK_SIZE,
        });
        cs.readStream = rs;

        const onSendError = err => {
            Log.warn(
                { name: cs.name, error: err.message },
                '[BinkP] Error reading outbound file'
            );
            this._sendCmd(Commands.M_SKIP, `${cs.name} ${cs.size} ${cs.timestamp}`);
            this._currentSend = null;
            setImmediate(() => this._sendNext());
        };

        //  FTS-1026 sec. 2.2: an empty data frame is obsolete and SHOULD NOT
        //  be sent, so a file ends with its last data frame -- the receiver
        //  knows from the size in M_FILE -- and nothing follows it. Some
        //  mailers do not expect one (#1479).
        //
        //  The one exception is a transfer with no data in it at all: a 0-byte
        //  file, or a resend from its last byte. Its only frame is an empty
        //  one, which is what binkd sends (send_block reads min(blksize,
        //  size - offset) = 0 bytes and still writes the block header). binkd
        //  completes a file only on a data frame, and on the next M_FILE or
        //  M_EOB rejects one it has no bytes of as an empty partial. ENiGMA
        //  receivers, 0.7.0 and earlier included, finish a 0-byte file on it.
        let sentData = false;

        const onAllDataSent = () => {
            cs.drainHandler = null;
            if (!sentData) {
                this._socket.write(EOF_FRAME);
            }
            const key = `${cs.name}\0${cs.size}\0${cs.timestamp}`;
            this._pendingGots.set(key, {
                name: cs.name,
                path: cs.path,
                size: cs.size,
                timestamp: cs.timestamp,
                disposition: cs.disposition,
                guard: cs.guard,
            });
            this._currentSend = null;
            setImmediate(() => this._sendNext());
        };

        const sendChunk = (source, chunk) => {
            //  An empty chunk must never become an empty data frame. Neither
            //  fs nor zlib emits one today; this keeps it that way.
            if (chunk.length === 0) {
                return;
            }
            sentData = true;
            source.pause();
            const ok = this._socket.write(buildDataFrame(chunk));
            if (ok) {
                source.resume();
                return;
            }
            //  Backpressure: wait for the socket to drain before reading on.
            //  The handler is parked on |cs| so _teardownSendStreams can take
            //  it off again — an M_GET or M_SKIP can retire this send while a
            //  chunk is still waiting, and a stale listener would otherwise
            //  sit on the socket resuming a stream nobody is reading.
            const onDrain = () => {
                cs.drainHandler = null;
                source.resume();
            };
            cs.drainHandler = onDrain;
            this._socket.once('drain', onDrain);
        };

        if (!cs.useGZ) {
            rs.on('data', chunk => sendChunk(rs, chunk));
            rs.on('end', onAllDataSent);
            rs.on('error', onSendError);
            return;
        }

        //  GZ path: drive the compressor explicitly rather than via pipe,
        //  keeping the same pause/resume back-pressure pattern on the output.
        //
        //  createDeflate, not createGzip: FTS-1029 specifies zlib's own
        //  compress()/compress2(), i.e. the RFC 1950 container -- two header
        //  bytes and an Adler-32 tail. gzip (RFC 1952) wraps the same deflate
        //  payload in a different header, and a decoder expecting one rejects
        //  the other outright. binkd calls deflateInit()/inflateInit(), which
        //  is RFC 1950, and answers a gzip header with Z_DATA_ERROR (-3).
        const gz = zlib.createDeflate();
        cs.deflateStream = gz; // stored so _destroy can clean it up

        gz.on('data', chunk => sendChunk(gz, chunk));
        gz.on('end', onAllDataSent);
        gz.on('error', onSendError);

        rs.on('data', chunk => {
            rs.pause();
            const ok = gz.write(chunk);
            if (ok) {
                rs.resume();
            } else {
                gz.once('drain', () => rs.resume());
            }
        });
        rs.on('end', () => gz.end());
        rs.on('error', onSendError);
    }

    //
    //  M_GET: the remote wants us to (re)start a file at a given offset. In
    //  NR mode this is the answer to the -1 we offered; outside it, it is a
    //  resume request for a partial the remote already holds.
    //
    _onGet(arg) {
        const parts = arg.split(' ');
        if (parts.length < 4) {
            Log.warn({ arg }, '[BinkP] Malformed M_GET');
            return;
        }

        const [name, sizeStr, tsStr, offsetStr] = parts;
        const offset = parseInt(offsetStr, 10);
        if (!Number.isFinite(offset) || offset < 0) {
            Log.warn({ arg }, '[BinkP] M_GET with an unusable offset');
            return;
        }

        //  FTS-1029: an NZ token on M_GET asks us to switch compression off
        //  and resend. Treat it as final for the session rather than for the
        //  one file — a peer that could not decompress this will not manage
        //  the next one either.
        if (this._useEXTCMD && parts.slice(4).includes('NZ')) {
            if (this._useGZ) {
                Log.info({ name }, '[BinkP] Remote asked for uncompressed transfer (NZ)');
            }
            this._useGZ = false;
            this._nzForced = true;
            if (this._currentSend) {
                this._currentSend.useGZ = false;
            }
        }

        if (this._currentSend && this._currentSend.name === name) {
            return this._restartSend(offset);
        }

        //  FTS-1026 also requires us to recognise an M_GET naming "a file
        //  that have been transmitted, but we are still waiting an M_GOT
        //  acknowledge for it" -- the race the spec calls out, where we
        //  finish a file and move on to the next before its M_GET lands.
        //  Dropping it strands the remote until a session timeout.
        const pending = this._takePendingGot(name, sizeStr, tsStr);
        if (!pending) {
            Log.warn({ name }, '[BinkP] M_GET for unknown or inactive file');
            return;
        }

        //  Anything in flight goes back to the head of the queue so it is
        //  re-offered once the re-requested file has been dealt with.
        if (this._currentSend) {
            const displaced = this._currentSend;
            this._teardownSendStreams(displaced);
            this._sendQueue.unshift({
                path: displaced.path,
                name: displaced.name,
                size: displaced.size,
                timestamp: displaced.timestamp,
                disposition: displaced.disposition,
                guard: displaced.guard,
            });
        }

        this._currentSend = {
            ...pending,
            offset: 0,
            nrPending: false,
            useGZ: this._sendCompressed(pending),
            readStream: null,
        };
        this._restartSend(offset);
    }

    //  Seek the current send to |offset| and (re)start it, announcing the
    //  new position with an M_FILE first -- see _sendFileHeader.
    _restartSend(offset) {
        const cs = this._currentSend;
        if (!cs) return;

        this._teardownSendStreams(cs);

        if (offset > cs.size) {
            //  Past EOF. binkd answers this with M_ERR and drops the
            //  session; clamping costs nothing, keeps the batch alive and
            //  still leaves the file with us until the remote acknowledges.
            Log.warn(
                { name: cs.name, offset, size: cs.size },
                '[BinkP] M_GET offset past end of file; clamping'
            );
            offset = cs.size;
        }

        cs.offset = offset;
        cs.nrPending = false;
        this._sendFileHeader(offset);
        this._pumpFile();
    }

    //  Takes the file a reply is for off the list of those awaiting M_GOT.
    //  Some mailers echo a normalised timestamp back at us, so a reply that
    //  names no file exactly is for the one sent with that name and size, if
    //  there is only one.
    _takePendingGot(name, sizeStr, tsStr) {
        let key = `${name}\0${sizeStr}\0${tsStr}`;
        if (!this._pendingGots.has(key)) {
            const fits = f => f.name === name && String(f.size) === sizeStr;
            const unsent = [this._currentSend, ...this._sendQueue];
            if (unsent.some(f => f && fits(f) && String(f.timestamp) === tsStr)) {
                return;
            }
            const sent = [...this._pendingGots].filter(([, f]) => fits(f));
            if (sent.length !== 1) {
                return;
            }
            key = sent[0][0];
        }
        const pending = this._pendingGots.get(key);
        this._pendingGots.delete(key);
        return pending;
    }

    _onGot(arg) {
        const parts = arg.split(' ');
        if (parts.length < 3) return;
        const [name, sizeStr, tsStr] = parts;

        const pending = this._takePendingGot(name, sizeStr, tsStr);
        if (pending) {
            this._applyDisposition(pending);
            this.emit('file-sent', pending.name, pending.size, pending.timestamp);
            this._sendNext();
            return;
        }

        // Destructive skip: remote M_GOT'd a file we haven't finished sending yet
        const queueIdx = this._sendQueue.findIndex(
            f =>
                f.name === name &&
                String(f.size) === sizeStr &&
                String(f.timestamp) === tsStr
        );
        if (queueIdx >= 0) {
            const [skipped] = this._sendQueue.splice(queueIdx, 1);
            Log.debug({ name }, '[BinkP] Destructive skip via M_GOT (queued file)');
            this._finishSkipped(skipped);
            this._checkDone();
            return;
        }

        if (
            this._currentSend &&
            this._currentSend.name === name &&
            String(this._currentSend.size) === sizeStr
        ) {
            const skipped = this._currentSend;
            Log.debug({ name }, '[BinkP] Destructive skip via M_GOT (active send)');
            this._teardownSendStreams(skipped);
            this._currentSend = null;
            this._finishSkipped(skipped);
            setImmediate(() => this._sendNext());
        }
    }

    //
    //  A destructive skip is an acknowledgement: the remote says it holds the
    //  file, so we are done with it exactly as after a full send. That means
    //  the disposition and 'file-sent' both, or the flow file line is never
    //  marked and the file is offered again next session -- or, for a '^'
    //  line, deleted with its line left pointing at nothing.
    //
    //  The event carries the file as we queued it, not the M_GOT arguments:
    //  the active-send match above does not compare timestamps, and listeners
    //  key on name, size and timestamp together.
    //
    _finishSkipped(file) {
        this._applyDisposition(file);
        this.emit('file-sent', file.name, file.size, file.timestamp);
    }

    _applyDisposition(file) {
        if (file.disposition !== 'delete' && file.disposition !== 'truncate') {
            return;
        }

        //  Only what BsoSpool explicitly allowed. A file queued without that
        //  decision -- or outside the mail directories, which the spool has
        //  already logged -- is sent and kept.
        const guard = file.guard || {};
        if (true !== guard.allowed) {
            Log.debug(
                { path: file.path, disposition: file.disposition },
                '[BinkP] Leaving sent file in place'
            );
            return;
        }

        //  The .bsy covering it was lost (removed, or reaped and taken by
        //  another holder) while the session ran: someone else may be sending
        //  this file, and its flow file line cannot be marked. Keep it; it is
        //  sent again next session.
        if ('function' === typeof guard.stillLocked && !guard.stillLocked()) {
            Log.warn(
                { path: file.path, disposition: file.disposition },
                '[BinkP] Lock covering the sent file is no longer held; leaving the file in place'
            );
            return;
        }

        let work;
        if (file.disposition === 'delete') {
            work = deleteSentFile(file.path, guard.checkTarget).catch(err =>
                Log.warn(
                    { path: file.path, error: err.message },
                    '[BinkP] Could not delete sent file'
                )
            );
        } else {
            work = truncateSentFile(file.path, guard.checkTarget).catch(err =>
                Log.warn(
                    { path: file.path, error: err.message },
                    '[BinkP] Could not truncate sent file'
                )
            );
        }

        //  Not awaited here -- the protocol must keep moving -- but tracked so
        //  the session can settle it before ending. Already .catch()'d above,
        //  so it always resolves and can never wedge _finishSession().
        if (work) {
            this._pendingDispositions.add(work);
            work.finally(() => this._pendingDispositions.delete(work));
        }
    }

    _onFile(arg) {
        const parts = arg.split(' ');
        if (parts.length < 4) {
            Log.warn({ arg }, '[BinkP] Malformed M_FILE');
            return;
        }

        //  Remote started a new batch after we both exchanged M_EOB.
        //  Reset our EOB state and re-enter the send loop so we'll send
        //  our own M_EOB for this batch (even if we have nothing to send).
        if (this._localEOB && this._remoteEOB) {
            this._localEOB = false;
            this._localEOBSent = false;
            this._remoteEOB = false;
            this._waitingForClose = false;
            setImmediate(() => this._sendNext());
        }

        //  Any M_FILE supersedes an outstanding offset request, whether it
        //  is the re-announcement we asked for or the sender moving on.
        this._pendingOffsetReq = null;

        //  ...and ends whatever file was being received, before we decide
        //  anything about this one. It has to happen on every path out of
        //  here, not just the one that starts a new receive: a duplicate we
        //  answer with M_GOT, or an offset request we answer with M_GET,
        //  would otherwise leave the previous file open, and a sender that
        //  pipelines has this file's data frames already on the wire behind
        //  the M_FILE. They would be fed to the previous file's stream.
        this._closeOutstandingReceive();

        //  |wireName| is the name as the sender wrote it, and is what every
        //  reply about this file must carry -- the sender matches on it.
        //  |name| is the same name reduced to a plain file name, and is the
        //  only form handed on to anything that might use it as a path.
        const [wireName, sizeStr, tsStr, offsetStr] = parts;
        const size = parseInt(sizeStr, 10);
        const timestamp = parseInt(tsStr, 10);
        const offset = parseInt(offsetStr, 10);

        // Extra tokens (e.g. GZ) are only valid when EXTCMD was negotiated —
        // without it, old implementations concatenate them into the filename.
        //  The token is explicit per file, so honour it whenever extended
        //  commands are in play and let the container sniffing sort the rest
        //  out. binkd does the same. The EXTCMD gate stays because without
        //  it an old implementation folds extra tokens into the filename.
        const useGZ = this._useEXTCMD && parts.slice(4).includes('GZ');

        //
        //  A name that is not a plain file name cannot be stored under the
        //  name the sender gave it, now or in any later session. M_SKIP would
        //  have the sender offer it again every time, so answer with M_GOT,
        //  the destructive skip binkd uses for files it never wants, and say
        //  so in the log. Checked before anything else, so the offset
        //  handling below and the 'incoming-file' listeners never see it.
        //  Any data already on the wire behind the M_FILE is dropped by
        //  _onDataFrame, which has no receive to give it to.
        //
        const name = plainFileName(wireName);
        if (null === name) {
            Log.warn(
                { name: wireName, size, remoteAddresses: this._remoteAddresses },
                '[BinkP] Inbound file name is not a plain file name; not accepting the file'
            );
            this._sendCmd(Commands.M_GOT, `${wireName} ${size} ${timestamp}`);
            return;
        }

        // Duplicate detection
        if (
            typeof this._opts.hasFile === 'function' &&
            this._opts.hasFile(name, size, timestamp)
        ) {
            this._sendCmd(Commands.M_GOT, `${wireName} ${size} ${timestamp}`);
            return;
        }

        //  NR mode: the sender offered -1 and wants us to name the offset
        //  (FTS-1028 sec. 2). Answer with M_GET and stop here — nothing is
        //  being received yet. The transfer only begins when the sender
        //  re-announces the file with an M_FILE carrying the real offset,
        //  which FTS-1026 requires of it under M_GET. Building the receive
        //  now would build it twice and fire 'incoming-file' twice with it.
        if (offset === -1) {
            // :TODO: check for existing partial file and respond with its size
            this._pendingOffsetReq = { name, wireName, size, timestamp, useGZ };
            this._sendCmd(Commands.M_GET, `${wireName} ${size} ${timestamp} 0`);
            return;
        }

        //
        //  A sender resuming a file offers the offset it is resuming from, and
        //  FTS-1026 allows it to do so unprompted. We keep no inbound partials
        //  -- _destroy unlinks everything in _inboundTempPaths -- so there is
        //  never anything here to resume against, and accepting the offer would
        //  write the remainder from the start of a fresh file while waiting for
        //  |size| bytes that are not coming.
        //
        //  Zero is always where we are, so say so and wait for the
        //  re-announcement, which FTS-1026 requires of the sender under M_GET.
        //  This is the shape binkd's start_file_recv uses when the offered
        //  offset does not match where its own file is.
        //
        if (offset > 0) {
            //  Unlike the NR case, this sender has already put the remainder
            //  on the wire. Those bytes are in flight behind our M_GET and are
            //  not an answer to it, so _onDataFrame must not adopt them -- doing
            //  so writes the remainder as though it were the whole file, which
            //  is the bug being fixed. Wait for the re-announcement.
            this._pendingOffsetReq = {
                name,
                wireName,
                size,
                timestamp,
                useGZ,
                awaitReannounce: true,
            };
            this._sendCmd(Commands.M_GET, `${wireName} ${size} ${timestamp} 0`);
            return;
        }

        this._beginReceive({ name, wireName, size, timestamp, useGZ });
    }

    //
    //  Set up inbound state for one file and tell listeners about it.
    //
    //  'incoming-file' must fire exactly once per received file: the FREQ
    //  handler pairs it with holdEOB() and releases on 'file-received', so a
    //  second emit for the same file pins the hold above zero and the batch
    //  never sends M_EOB.
    //
    _beginReceive({ name, wireName = name, size, timestamp, useGZ }) {
        this._pendingOffsetReq = null;

        const tempPath = path.join(
            this._opts.tempDir || os.tmpdir(),
            `binkp_in_${Date.now()}_${Math.random().toString(36).slice(2)}.dt`
        );

        this._currentRecv = {
            name,
            wireName,
            size,
            timestamp,
            tempPath,
            bytesReceived: 0,
            useGZ,
            writeStream: null,
            // GZ: collect raw compressed wire-bytes; decompress all at once on EOF
            compressedChunks: useGZ ? [] : null,
        };
        this._unsettledRecvs.add(this._currentRecv);

        //  Notify listeners that an inbound transfer is starting. The FREQ
        //  handler uses this to call holdEOB() before the async file write
        //  completes — earlier than the 'file-received' event.
        this.emit('incoming-file', name, size, timestamp);
    }

    //
    //  FTS-1026: "Until the next M_FILE command is received, all data frames
    //  must carry data from this file". So an M_FILE -- or an M_EOB -- is the
    //  sender telling us the previous file is over, whether or not it also
    //  sent a zero-length data frame. binkd never sends one.
    //
    _closeOutstandingReceive() {
        const cr = this._currentRecv;
        if (!cr || cr._finalizing) return;
        if (cr.inflate) {
            //  Decompression is async, so the byte count is not final yet;
            //  ending the inflate stream settles it and finish() checks.
            return this._finalizeReceive(cr);
        }
        if (cr.bytesReceived >= cr.size) {
            return this._finalizeReceive(cr);
        }
        this._postponeReceive(
            cr,
            '[BinkP] Inbound file ended short; leaving it with the sender'
        );
    }

    //
    //  Give up on an inbound file without claiming it. Silence would strand
    //  the sender: it is waiting on an M_GOT that is never coming and will
    //  sit there to its own timeout. M_SKIP is the FTS-1026 answer -- a
    //  non-destructive postpone that leaves the file with the sender for
    //  another session and lets this batch finish -- and is what
    //  _onInflateError already does when it gives up on a file.
    //
    _postponeReceive(cr, why, err) {
        Log.warn(
            {
                name: cr.name,
                got: cr.bytesReceived,
                want: cr.size,
                ...(err ? { error: err.message } : {}),
            },
            why
        );
        this._abandonReceive(cr);
        this._sendCmd(Commands.M_SKIP, `${cr.wireName} ${cr.size} ${cr.timestamp}`);
        this._checkDone();
    }

    _onDataFrame(data) {
        //  A sender that answers our M_GET with data but no fresh M_FILE is
        //  not following FTS-1026, but the bytes are on the wire and
        //  discarding them would hang the batch. Adopt the outstanding
        //  offset request as the active receive instead.
        //
        //  Except when we asked in order to refuse a resume offer: there the
        //  sender had already begun sending the remainder before it saw our
        //  M_GET, so these bytes are the tail of the old stream rather than an
        //  answer, and adopting them would assemble a partial file under the
        //  full file's name. Drop them and wait for the re-announcement, which
        //  FTS-1026 requires of the sender.
        if (!this._currentRecv && this._pendingOffsetReq) {
            if (this._pendingOffsetReq.awaitReannounce) {
                return;
            }
            this._beginReceive(this._pendingOffsetReq);
        }

        const cr = this._currentRecv;

        if (!cr) {
            // Zero-length frame with no active receive can happen if sender
            // is in NR mode and we already sent M_GOT for this file
            return;
        }

        //  Already over: an M_FILE ended it and we are only waiting on the
        //  flush, which for a compressed file is asynchronous. Anything still
        //  arriving belongs to a file we are not receiving -- a duplicate we
        //  answered with M_GOT, say, whose data a pipelining sender had
        //  already put on the wire. Writing it here would append one file's
        //  bytes to another's stream. binkd discards data blocks that arrive
        //  with no file open in exactly the same way.
        if (cr._finalizing) {
            return;
        }

        if (data.length === 0) {
            //  Empty frame. FTS-1026 calls it obsolete, but 0.7.0 and earlier
            //  ENiGMA senders write one after every file, and binkd and we
            //  send one as the only frame of a 0-byte file. Either way the
            //  file is over. One that trails a file already ended on its size
            //  was dropped above, by the _finalizing or no-receive check; one
            //  that beats the decompressor to the end of a GZ file ends it
            //  here, and finish() still checks the size.
            this._finalizeReceive();
            return;
        }

        if (!cr.writeStream) {
            cr.writeStream = fs.createWriteStream(cr.tempPath);
            //  A write error (a full disk, say) means the file is not stored.
            //  Postpone it: M_GOT would let the sender apply its disposition
            //  to a file we do not have, and a compressed file waits on a
            //  'finish' that never comes after an error (#1090).
            //
            //  Once the session is torn down or the receive settled, there is
            //  nothing left to answer: _destroy and _abandonReceive destroy
            //  this stream, which can surface as an async
            //  ERR_STREAM_DESTROYED. The listener stays so that it never
            //  bubbles to uncaughtException.
            //
            cr.writeStream.on('error', err => {
                if (this._destroyed || cr._settled) {
                    return;
                }
                this._postponeReceive(
                    cr,
                    '[BinkP] Could not write inbound file; leaving it with the sender',
                    err
                );
            });

            if (cr.useGZ) {
                //  createUnzip rather than createInflate: it sniffs the
                //  header and takes either container. Correct senders use
                //  RFC 1950, but ENiGMA itself sent RFC 1952 until this was
                //  fixed, and the GZ option carries no version to tell them
                //  apart -- so accepting both is what keeps a mixed-version
                //  network working while operators upgrade.
                cr.inflate = zlib.createUnzip();
                cr.inflate.on('error', err => this._onInflateError(cr, err));
                cr.inflate.pipe(cr.writeStream);

                //  Count what comes *out* of the decompressor, so the GZ path
                //  finishes on the declared size the same way the clear one
                //  does. |cr| is captured rather than read back off the
                //  session: zlib is async, so by the time these land the
                //  batch may already have moved on to another file.
                cr.inflate.on('data', chunk => {
                    cr.bytesReceived += chunk.length;
                    if (cr.bytesReceived >= cr.size) {
                        this._finalizeReceive(cr);
                    }
                });
            }

            this._inboundTempPaths.add(cr.tempPath);
        }

        if (cr.useGZ) {
            //  GZ: the wire carries compressed bytes whose count has nothing
            //  to do with the declared (uncompressed) size, so the chunk goes
            //  through whole — capping it here would truncate the stream.
            //  Finalizing is driven by the decompressed count instead; see
            //  the 'data' handler above.
            cr.inflate.write(data);
        } else {
            //  Non-GZ: cap to declared size and finalize early if we've
            //  received exactly the right number of bytes.
            const needed = cr.size - cr.bytesReceived;
            const slice = needed < data.length ? data.slice(0, needed) : data;
            cr.bytesReceived += slice.length;
            cr.writeStream.write(slice);
            if (cr.bytesReceived >= cr.size) {
                this._finalizeReceive();
            }
        }
    }

    //
    //  Inbound decompression failed. The bytes are unrecoverable, but the
    //  file need not be: FTS-1029 lets a receiver switch compression off
    //  mid-session by answering with an M_GET carrying an NZ token, asking
    //  for the file again in the clear. Without that the batch simply stops
    //  — we never send M_GOT, the sender waits out its timeout, and the mail
    //  comes back on every poll from then on with nothing to show why.
    //
    _onInflateError(cr, err) {
        //  Settled means acknowledged, postponed or already torn down --
        //  there is nothing left to answer for. What this must NOT do is
        //  bail because |cr| is no longer the current receive: decompression
        //  is asynchronous, so a batch moves on to the next file long before
        //  a failure on this one surfaces, and returning here would leave the
        //  sender waiting on an M_GOT that is never coming. Nor may it bail
        //  on _finalizing -- a corrupt stream raises its error during
        //  inflate.end(), which is exactly when the NZ recovery is needed.
        if (cr._settled) {
            return;
        }

        Log.warn(
            { name: cr.name, error: err.message },
            '[BinkP] Inbound decompression failed'
        );

        this._abandonReceive(cr);

        const key = `${cr.wireName}\0${cr.size}\0${cr.timestamp}`;
        if (this._useEXTCMD && !this._nzRequested.has(key)) {
            this._nzRequested.add(key);
            Log.info(
                { name: cr.name },
                '[BinkP] Requesting an uncompressed retransmit (NZ)'
            );
            this._sendCmd(
                Commands.M_GET,
                `${cr.wireName} ${cr.size} ${cr.timestamp} 0 NZ`
            );
            return;
        }

        //  Nothing further to try: either the peer has no EXTCMD to carry the
        //  token, or the clear retransmit failed too. A non-destructive skip
        //  leaves the file with the sender for another session and lets this
        //  batch finish rather than hang.
        this._sendCmd(Commands.M_SKIP, `${cr.wireName} ${cr.size} ${cr.timestamp}`);
        this._checkDone();
    }

    //  Drop a partial receive and everything holding on to it.
    _abandonReceive(cr) {
        cr._settled = true;
        this._unsettledRecvs.delete(cr);
        for (const key of ['inflate', 'writeStream']) {
            const stream = cr[key];
            if (!stream) continue;
            stream.removeAllListeners();
            stream.on('error', () => {});
            stream.destroy();
            cr[key] = null;
        }
        //  Only if it is still ours to clear. Tearing one receive down says
        //  nothing about whichever file the batch has moved on to, and
        //  clearing that one strands every frame still arriving for it.
        if (this._currentRecv === cr) {
            this._currentRecv = null;
        }
        this._inboundTempPaths.delete(cr.tempPath);
        const cleanup = fsp.unlink(cr.tempPath).catch(err => {
            if ('ENOENT' !== err.code) {
                Log.warn(
                    { path: cr.tempPath, error: err.message },
                    '[BinkP] Could not remove abandoned inbound temp file'
                );
            }
        });
        //  Tracked like a sent-file disposition: the session must not report
        //  itself finished while an abandoned temp file is still on disk.
        this._pendingDispositions.add(cleanup);
        cleanup.finally(() => this._pendingDispositions.delete(cleanup));
        this._emitAbandoned(cr);
    }

    //
    //  Tell listeners an inbound file is over without having been handed on.
    //  Each 'incoming-file' is answered by exactly one 'file-received' or
    //  'file-abandoned', so a listener that took something on the first (the
    //  FREQ handler's M_EOB hold) can always give it back (#1090).
    //
    _emitAbandoned(cr) {
        if (cr._ended) {
            return;
        }
        cr._ended = true;
        this.emit('file-abandoned', cr.name, cr.size, cr.timestamp);
    }

    _finalizeReceive(cr = this._currentRecv) {
        if (!cr || cr._finalizing) return;
        cr._finalizing = true;
        //  Do NOT clear this._currentRecv yet. _checkDone must not consider
        //  the receive complete until finish() has sent M_GOT. If M_EOB
        //  arrives while we are waiting for the async writeStream flush, a
        //  premature _checkDone would close the session before M_GOT is sent
        //  and the client would wait forever.

        //  File handed off to the listener; ownership of the temp file
        //  passes to whatever moves it into the inbound spool. Drop our
        //  tracking entry so _destroy() doesn't unlink it from under
        //  the consumer.
        const handOff = () => {
            //  Torn down by _destroy while the flush or the truncate was in
            //  flight: the session is over and the temp file already gone.
            //  Settled: a write error postponed it meanwhile, and one file
            //  gets one answer.
            if (this._destroyed || cr._settled) {
                return;
            }
            cr._settled = true;
            cr._ended = true;
            this._unsettledRecvs.delete(cr);
            this._inboundTempPaths.delete(cr.tempPath);
            this._sendCmd(Commands.M_GOT, `${cr.wireName} ${cr.size} ${cr.timestamp}`);
            this.emit('file-received', cr.name, cr.size, cr.timestamp, cr.tempPath);
            this._checkDone();
        };

        const finish = err => {
            //  Destroying a write stream still calls the callback given to
            //  its end(), with ERR_STREAM_DESTROYED, so a clear file being
            //  flushed when the session is torn down lands here anyway.
            //  Settled: the write stream's 'error' handler has already
            //  postponed it, and end() calls back with that same error.
            if (this._destroyed || cr._settled) {
                return;
            }
            //  The flush failed: the file is not stored (#1090).
            if (err) {
                return this._postponeReceive(
                    cr,
                    '[BinkP] Could not write inbound file; leaving it with the sender',
                    err
                );
            }
            if (this._currentRecv === cr) {
                this._currentRecv = null;
            }
            //  Short of the size the sender announced: something ended the
            //  transfer early. M_GOT would tell the sender we hold a good
            //  copy and let it apply its disposition, so stay quiet and let
            //  it offer the file again next session.
            if (cr.bytesReceived < cr.size) {
                this._postponeReceive(
                    cr,
                    '[BinkP] Inbound file ended short; leaving it with the sender'
                );
                return;
            }

            //  Longer than announced. The clear path never gets here -- it
            //  caps each chunk against the declared size -- but a compressed
            //  stream is only measurable once decompressed, by which point
            //  the surplus is already on disk. Cut it back so both paths
            //  hand on exactly the file the sender described. (binkd instead
            //  treats a surplus as fatal and drops the session.)
            if (cr.bytesReceived > cr.size) {
                Log.warn(
                    { name: cr.name, got: cr.bytesReceived, want: cr.size },
                    '[BinkP] Inbound file longer than announced; truncating'
                );
                //  Only the truncate's own failure postpones the file: once
                //  handOff() has sent M_GOT the file is the consumer's, and
                //  postponing it then would unlink it and send M_SKIP too.
                return fsp.truncate(cr.tempPath, cr.size).then(
                    () => handOff(),
                    err => {
                        Log.warn(
                            { name: cr.name, error: err.message },
                            '[BinkP] Could not truncate oversized inbound file'
                        );
                        if (this._destroyed || cr._settled) {
                            return;
                        }
                        this._postponeReceive(
                            cr,
                            '[BinkP] Oversized inbound file left with the sender'
                        );
                    }
                );
            }

            handOff();
        };

        if (cr.inflate) {
            // Wait for the writeStream to finish draining all decompressed bytes
            // before calling finish. The decompressor's 'finish' (writable side)
            // precedes the piped writeStream 'finish'; listen on writeStream.
            cr.writeStream.once('finish', finish);
            cr.inflate.end();
        } else if (cr.writeStream) {
            cr.writeStream.end(finish);
        } else {
            // Zero-byte file — writeStream was never opened
            this._inboundTempPaths.add(cr.tempPath);
            fsp.writeFile(cr.tempPath, Buffer.alloc(0)).then(
                () => {
                    //  _destroy unlinked the temp files while this was in
                    //  flight, possibly before it created this one (#1090).
                    if (this._destroyed) {
                        fsp.unlink(cr.tempPath).catch(() => {});
                        return;
                    }
                    finish();
                },
                err => {
                    if (this._destroyed) {
                        return;
                    }
                    //  Not stored, so not acknowledged either: postpone it,
                    //  which also settles it so the batch can close (#1090).
                    this._postponeReceive(
                        cr,
                        '[BinkP] Could not write empty inbound file; leaving it with the sender',
                        err
                    );
                }
            );
        }
    }

    _onEob() {
        this._remoteEOB = true;
        this._closeOutstandingReceive();
        //  The remote is done sending; anything we asked an offset for is
        //  not coming this session.
        this._pendingOffsetReq = null;
        this._checkDone();
        //  Answering side defers M_EOB until _remoteEOB is true. Now that
        //  it is, unblock the send loop so M_EOB (or queued FREQ files) go out.
        if (this._opts.role === 'answering' && !this._localEOBSent) {
            setImmediate(() => this._sendNext());
        }
    }

    //
    //  M_SKIP: FTS-1026 non-destructive skip — "the remote should postpone
    //  sending the file until next session". The file stays on disk (no
    //  disposition is applied), but we have to stop tracking it: a skipped
    //  file left in _currentSend stalls the send loop, and one left in
    //  _pendingGots blocks _checkDone. Either way the batch hangs until a
    //  session timeout, which is the same failure NR mode used to produce.
    //
    _onSkip(arg) {
        const parts = arg.split(' ');
        if (parts.length < 3) return;
        const [name, sizeStr, tsStr] = parts;

        const skipped = () => {
            this.emit('file-skipped', name, parseInt(sizeStr, 10), parseInt(tsStr, 10));
        };

        if (this._takePendingGot(name, sizeStr, tsStr)) {
            Log.debug({ name }, '[BinkP] M_SKIP for a file awaiting M_GOT');
            skipped();
            this._sendNext();
            return;
        }

        const queueIdx = this._sendQueue.findIndex(
            f =>
                f.name === name &&
                String(f.size) === sizeStr &&
                String(f.timestamp) === tsStr
        );
        if (queueIdx >= 0) {
            this._sendQueue.splice(queueIdx, 1);
            Log.debug({ name }, '[BinkP] M_SKIP for a queued file');
            skipped();
            this._checkDone();
            return;
        }

        //  Name + size only, matching _onGot's active-send check: some
        //  mailers echo a normalised timestamp back at us.
        if (
            this._currentSend &&
            this._currentSend.name === name &&
            String(this._currentSend.size) === sizeStr
        ) {
            Log.debug({ name }, '[BinkP] M_SKIP for the file in flight');
            this._teardownSendStreams(this._currentSend);
            this._currentSend = null;
            skipped();
            setImmediate(() => this._sendNext());
            return;
        }

        skipped();
    }

    _checkDone() {
        if (
            this._localEOB &&
            this._remoteEOB &&
            this._pendingGots.size === 0 &&
            !this._currentSend &&
            !this._currentRecv &&
            this._unsettledRecvs.size === 0
        ) {
            this._onBatchComplete();
        }
    }

    //  Called when both sides have exchanged M_EOB and all transfers are settled.
    //  If opts.onBatchEnd is provided, call it so the application can queue files
    //  for another batch (e.g. FREQ responses). If new files were queued, reset
    //  EOB state and restart sending; otherwise end the session.
    _onBatchComplete() {
        if (this._batchEndPending) return;
        this._batchEndPending = true;

        const hook = this._opts.onBatchEnd;

        //  Snapshot queue depth before calling the hook so we can detect
        //  whether the hook itself added files (vs. pre-existing unsent ones).
        const queueBefore = this._sendQueue.length;

        const afterHook = () => {
            this._batchEndPending = false;
            ++this._batchesDone;

            //  Hook added files — start another batch to carry them.
            if (this._sendQueue.length > queueBefore) {
                return this._startNextBatch();
            }

            //  binkp/1.1 batching: a batch that carried more than the two
            //  M_EOBs is followed by another, and only an empty batch ends
            //  the session. Skipping that leaves a 1.1 peer waiting for an
            //  M_EOB that never comes — binkd sits until its own timeout and
            //  books the session as failed even though the mail arrived,
            //  while we hold the node's lock for the duration and skip any
            //  crashmail for it in the meantime.
            //
            //  Both sides count every command frame, sent and received, so
            //  they arrive at the same total and reach the same decision.
            if (this._shouldStartAnotherBatch()) {
                return this._startNextBatch();
            }

            if (this._opts.role === 'originating') {
                //  Originating side controls session lifetime: nothing left →
                //  close the connection.
                this._finishSession();
            } else {
                //  Answering side never closes proactively. Wait for the
                //  originating node to close; _onSocketClose handles cleanup.
                this._waitingForClose = true;
            }
        };

        if (!hook) {
            afterHook();
            return;
        }

        Promise.resolve(hook(this))
            .then(afterHook)
            .catch(err => {
                Log.warn(
                    { error: err.message },
                    '[BinkP] onBatchEnd hook error; ending session'
                );
                this._batchEndPending = false;
                this._finishSession();
            });
    }

    //  Another batch follows unless this one was empty. Gated on the remote
    //  actually speaking binkp/1.1: a 1.0 peer closes after the first batch,
    //  so offering it a second one would strand us.
    _shouldStartAnotherBatch() {
        if (this._batchMsgCount <= 2) {
            return false; //  our M_EOB and theirs, nothing else
        }
        if (this._batchesDone >= MAX_BATCHES) {
            Log.warn(
                { batches: this._batchesDone },
                '[BinkP] Batch limit reached; ending session'
            );
            return false;
        }
        const ver = this._remoteVer;
        return !!ver && ver.major * 100 + ver.minor > 100;
    }

    _startNextBatch() {
        this._batchMsgCount = 0;
        this._localEOB = false;
        this._localEOBSent = false;
        this._remoteEOB = false;
        this._waitingForClose = false;
        setImmediate(() => this._sendNext());
    }

    _finishSession() {
        if (this._state === 'done') return;
        this._state = 'done';
        if (this._timeoutHandle) clearTimeout(this._timeoutHandle);

        //  |_state| is already 'done', so nothing re-enters while we wait for
        //  the sent files to actually be gone (see |_pendingDispositions|).
        const pending = Array.from(this._pendingDispositions);
        if (0 === pending.length) {
            return this._emitSessionEnd();
        }

        Promise.all(pending).then(() => this._emitSessionEnd());
    }

    _emitSessionEnd() {
        this.emit('session-end');
        setImmediate(() => this._destroy(true));
    }

    // ── Utility ─────────────────────────────────────────────────────────────

    _sendCmd(cmd, arg) {
        if (this._state === 'transfer') {
            ++this._batchMsgCount;
        }
        if (!this._socket.destroyed) {
            this._socket.write(buildCommandFrame(cmd, arg));
        }
    }

    isSecure() {
        return this._authState === 'P_SECURE';
    }

    //  Increment the M_EOB hold counter. While held > 0, _sendNext will not
    //  send M_EOB even when the send queue drains. Call releaseEOB() when done.
    holdEOB() {
        this._eobHold++;
    }

    //  Decrement the hold counter. When it reaches 0, resume _sendNext so
    //  M_EOB (or newly queued files) can be processed.
    releaseEOB() {
        this._eobHold = Math.max(0, this._eobHold - 1);
        if (this._eobHold === 0 && this._state === 'transfer' && !this._destroyed) {
            setImmediate(() => this._sendNext());
        }
    }

    sendError(msg) {
        Log.warn({ msg }, '[BinkP] Sending M_ERR');
        this._sendCmd(Commands.M_ERR, msg);
        this._destroy();
    }

    sendBusy(msg) {
        Log.info({ msg }, '[BinkP] Sending M_BSY');
        this._sendCmd(Commands.M_BSY, msg);
        this._destroy();
    }

    _resetTimeout() {
        if (this._timeoutHandle) clearTimeout(this._timeoutHandle);
        this._timeoutHandle = setTimeout(() => {
            Log.warn('[BinkP] Session timeout');
            this.sendError('Session timeout');
        }, SESSION_TIMEOUT_MS);
    }

    _destroy(graceful = false) {
        this._destroyed = true;
        if (this._timeoutHandle) clearTimeout(this._timeoutHandle);
        if (this._currentSend?.deflateStream) {
            this._currentSend.deflateStream.destroy();
        }
        if (this._currentSend?.readStream) {
            this._currentSend.readStream.destroy();
        }
        //  Every receive still open, not just the current one: an older
        //  compressed file still being flushed would otherwise go on to
        //  send M_GOT and emit 'file-received' for a temp file unlinked
        //  just below. They stay in |_unsettledRecvs| -- none of them was
        //  answered for -- so _onSocketClose still sees what was in flight.
        for (const cr of this._unsettledRecvs) {
            for (const key of ['inflate', 'writeStream']) {
                const stream = cr[key];
                if (!stream) continue;
                stream.removeAllListeners();
                stream.on('error', () => {});
                stream.destroy();
            }
            this._emitAbandoned(cr);
        }
        //  Unlink any inbound temp files we never finished receiving. The
        //  set is empty in the happy path; entries here mean the peer
        //  dropped mid-transfer.
        for (const tempPath of this._inboundTempPaths) {
            fsp.unlink(tempPath).catch(err => {
                if (err.code !== 'ENOENT') {
                    Log.warn(
                        { path: tempPath, error: err.message },
                        '[BinkP] Could not remove orphaned inbound temp file'
                    );
                }
            });
        }
        this._inboundTempPaths.clear();
        if (!graceful) {
            //  Destroyed below, so it is not live, whenever 'close' arrives.
            liveSessions.delete(this);
        }
        if (!this._socket.destroyed) {
            if (graceful) {
                //  Graceful FIN: peer reads all buffered data (including any
                //  in-flight M_EOB) before the connection closes. allowHalfOpen
                //  defaults to false so the peer will reciprocate automatically.
                this._socket.end();
            } else {
                this._socket.destroy();
            }
        }
    }

    _onSocketError(err) {
        Log.warn({ error: err.message }, '[BinkP] Socket error');
        this.emit('error', err);
        this._destroy();
    }

    _onSocketClose() {
        if (this._state !== 'done') {
            //  Either the answering side was explicitly waiting for the
            //  originating node to close (_waitingForClose), OR both sides
            //  completed M_EOB exchange with nothing pending (cleanEnd) — the
            //  latter catches the race where socket close arrives before
            //  _waitingForClose is set.
            //  A receive is "done enough" for a clean end if it's in the
            //  finalizing state: EOF was received and we're just waiting for
            //  the async writeStream flush. The file was fully transferred.
            //  Every receive still open counts, not just the current one.
            const recvDone = Array.from(this._unsettledRecvs).every(cr => cr._finalizing);
            //  A close between batches counts too: the peer decided the
            //  session was over one batch sooner than we did, and with
            //  nothing outstanding there is nothing to report.
            const settled = (this._localEOB && this._remoteEOB) || this._batchesDone > 0;
            const cleanEnd =
                settled && this._pendingGots.size === 0 && !this._currentSend && recvDone;

            if (this._waitingForClose || cleanEnd) {
                this._finishSession();
            } else {
                this.emit('disconnect');
            }
        }
    }
}

module.exports = { BinkpSession };
