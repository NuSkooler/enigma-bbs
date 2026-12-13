/* jslint node: true */
'use strict';

//
//  A small FTP client (RFC 959): log in, then fetch or send whole files in
//  binary, over passive mode data connections. Enough for exchanging mail
//  packets with a hub (QWK networks: core/scanner_tossers/qwk_net.js), and
//  nothing more: no directory listings, no active mode.
//
//  With |tls|, explicit FTPS (RFC 4217): AUTH TLS before logging in, then
//  PBSZ 0 and PROT P, so that the password, the commands and every data
//  connection are encrypted. The server's certificate must be valid for
//  |tlsServerName| (default: |host|), unless |tlsAllowInvalidCertificate|.
//
//      const client = new FTPClient({ host, port, username, password });
//      await client.connect();
//      await client.download('VERT.QWK', '/path/to/VERT.QWK.part');
//      await client.upload('/path/to/VERT.REP', 'VERT.REP');
//      await client.quit();
//
//  A reply the server gives as an error rejects with an Error carrying
//  |ftpCode|: 550 for a file that is not there, for instance.
//
//  The data connection goes to the address the control connection reached,
//  whatever address the PASV reply names: a server behind NAT often names a
//  private one, and following it blindly would let a server point us
//  anywhere. Reusing the address, rather than the host name, keeps it on
//  the same server when the name has several (round-robin DNS).
//
//  A broken or hostile server cannot wear the board down: lines, replies
//  (in lines and in bytes) and unclaimed replies are capped, every command
//  has a deadline for its whole reply (not just for silence), and every
//  transfer has a deadline and, for a download, a size cap. Past any of
//  them the connection is dropped and the call rejects. A reply no command
//  asked for is dropped before the next command, so it cannot be taken for
//  that command's answer; one saying the server is closing (421) ends the
//  session. What a server says only reaches an error message cut short.
//
//  Plain FTP, without |tls|, is not encrypted: the password and the files
//  travel in clear.
//

const net = require('net');
const tls = require('tls');
const fs = require('fs');

const DefaultTimeoutMs = 60 * 1000;
const DefaultTransferTimeoutMs = 15 * 60 * 1000;
const MaxLineLength = 8 * 1024; //  RFC 959 replies are short lines
const MaxReplyLines = 1000; //  a long multi-line welcome banner fits
const MaxReplyBytes = 64 * 1024; //  a whole reply, all its lines
const MaxQueuedReplies = 16; //  replies no command was waiting for
const MaxQuotedLength = 200; //  of a server's text in an error message

//
//  |text| from the server, short enough for an error message and the log,
//  and on one line: control characters (CR, LF, ESC, C1 ...) become spaces
//
function quoted(text) {
    // eslint-disable-next-line no-control-regex
    const s = String(text).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
    return s.length > MaxQuotedLength ? `${s.slice(0, MaxQuotedLength)}...` : s;
}

class FTPError extends Error {
    constructor(message, ftpCode) {
        super(message);
        this.name = 'FTPError';
        this.ftpCode = ftpCode;
    }
}

//
//  A connection error with a message that says something. When a host name
//  has several addresses and the connection to each one fails, Node gives an
//  AggregateError whose message is empty: the reasons are in its |errors|
//  ("connect ECONNREFUSED 192.0.2.1:21", one per address).
//
function socketError(err, what) {
    if (err && err.message) {
        return err;
    }
    const reasons = ((err && err.errors) || [])
        .map(e => e.message || e.code)
        .filter(Boolean);
    const detail = reasons.length
        ? reasons.join('; ')
        : (err && err.code) || 'unknown error';
    const wrapped = new FTPError(`${what} failed: ${detail}`);
    wrapped.code = err && err.code;
    wrapped.cause = err;
    return wrapped;
}

class FTPClient {
    constructor({
        host,
        port = 21,
        username = 'anonymous',
        password = '',
        timeoutMs = DefaultTimeoutMs, //  silence on a connection
        commandTimeoutMs = timeoutMs, //  a command's whole reply
        transferTimeoutMs = DefaultTransferTimeoutMs, //  a whole transfer
        maxDownloadBytes = 0, //  0: no cap
        tls = false, //  explicit FTPS
        tlsServerName = null, //  the name the certificate must carry
        tlsAllowInvalidCertificate = false,
        tlsCA = null, //  trusted certificates beyond the system's (tests)
    } = {}) {
        this.options = {
            host,
            port,
            username,
            password,
            timeoutMs,
            commandTimeoutMs,
            transferTimeoutMs,
            maxDownloadBytes,
            tls,
            tlsServerName,
            tlsAllowInvalidCertificate,
            tlsCA,
        };
        this.buffer = '';
        this.pending = null; //  { resolve, reject }
        this.replies = []; //  replies that came with no one waiting
        this.socket = null;
        this.dataSockets = new Set();
    }

    //  ── control connection ─────────────────────────────────────────────

    connect() {
        return new Promise((resolve, reject) => {
            const socket = net.connect({
                host: this.options.host,
                port: this.options.port,
            });
            this._attachControl(socket);

            socket.once('connect', async () => {
                //  the data connections go to this very address
                this.remoteAddress = socket.remoteAddress;
                try {
                    await this._expect(this._reply(), [220]);
                    if (this.options.tls) {
                        await this._startTls();
                    }
                    const user = await this.command(`USER ${this.options.username}`);
                    if (331 === user.code || 332 === user.code) {
                        await this._expect(
                            this.command(`PASS ${this.options.password}`),
                            [230, 202]
                        );
                    } else if (230 !== user.code) {
                        throw new FTPError(
                            `Login refused: ${user.code} ${quoted(user.text)}`,
                            user.code
                        );
                    }
                    if (this.options.tls) {
                        //  data connections encrypted too (RFC 4217 section 9)
                        await this._expect(this.command('PBSZ 0'), [200]);
                        await this._expect(this.command('PROT P'), [200]);
                    }
                    await this._expect(this.command('TYPE I'), [200]);
                    return resolve(this);
                } catch (err) {
                    this.close();
                    return reject(err);
                }
            });
            socket.once('error', err =>
                reject(socketError(err, 'FTP control connection'))
            );
            //  closed without an error (abort() or close() before the
            //  connection was up): settled all the same
            socket.once('close', () =>
                reject(this.failure || new FTPError('FTP control connection closed'))
            );
        });
    }

    //  |socket| as the control connection; replaces the one before
    _attachControl(socket) {
        if (this._detachControl) {
            this._detachControl();
        }
        const handlers = {
            data: data => this._onData(data),
            timeout: () => {
                const err = new FTPError('FTP control connection timed out');
                this._fail(err);
                socket.destroy(err);
            },
            error: err => this._fail(socketError(err, 'FTP control connection')),
            close: () => this._fail(new FTPError('FTP control connection closed')),
        };
        this.socket = socket;
        socket.setEncoding('latin1');
        socket.setTimeout(this.options.timeoutMs);
        Object.entries(handlers).forEach(([event, fn]) => socket.on(event, fn));
        this._detachControl = () => {
            Object.entries(handlers).forEach(([event, fn]) =>
                socket.removeListener(event, fn)
            );
            this._detachControl = null;
        };
    }

    //  options for tls.connect() over |socket|, checking the certificate
    _tlsOptions(socket) {
        const name = this.options.tlsServerName || this.options.host;
        const options = {
            socket,
            host: name, //  what the certificate is checked against
            //  only a real true turns the check off
            rejectUnauthorized: true !== this.options.tlsAllowInvalidCertificate,
        };
        if (!net.isIP(name)) {
            options.servername = name; //  SNI
        }
        if (this.options.tlsCA) {
            options.ca = this.options.tlsCA;
        }
        return options;
    }

    //
    //  AUTH TLS, then the control connection goes on encrypted. Anything the
    //  server sent after the 234, before the handshake, fails the
    //  connection: read as it is, it would be taken for the answers to the
    //  encrypted commands (USER, PASS ...), which anyone on the path could
    //  have added (STARTTLS command injection, CVE-2011-0411 and kin).
    //
    async _startTls() {
        await this._expect(this.command('AUTH TLS'), [234]);
        if ('' !== this.buffer || this.replies.length > 0 || this.multiline) {
            throw new FTPError(
                'The FTP server sent more after 234 to AUTH TLS, before the TLS handshake; connection dropped'
            );
        }
        const plain = this.socket;
        this._detachControl();
        plain.setTimeout(0);
        const secure = await new Promise((resolve, reject) => {
            let secure = null;
            const settle = (err, value) => {
                clearTimeout(timer);
                this._abortHandshake = null;
                if (err) {
                    if (secure) {
                        secure.destroy();
                    }
                    return reject(err);
                }
                return resolve(value);
            };
            const timer = setTimeout(
                () => settle(new FTPError('FTP TLS handshake timed out')),
                this.options.commandTimeoutMs
            );
            //  abort() (a poll deadline, say) ends the handshake at once
            this._abortHandshake = err => settle(err);
            secure = tls.connect(this._tlsOptions(plain), () => {
                secure.removeListener('error', onError);
                settle(null, secure);
            });
            const onError = err => {
                const wrapped = new FTPError(`FTP TLS handshake failed: ${err.message}`);
                wrapped.code = err.code;
                settle(wrapped);
            };
            secure.once('error', onError);
        });
        this._attachControl(secure);
    }

    //
    //  Sends |line| and resolves with the reply { code, text }. Replies that
    //  came with no command waiting are dropped first, so none is taken for
    //  this one's; a 421 among them (the server is closing) ends the session.
    //
    command(line) {
        if (!this.socket || this.socket.destroyed) {
            return Promise.reject(this.failure || new FTPError('Not connected'));
        }
        const unclaimed = this.replies;
        this.replies = [];
        const closing = unclaimed.find(r => 421 === r.code);
        if (closing) {
            const err = new FTPError(
                `The FTP server is closing the connection: ${quoted(closing.text)}`,
                421
            );
            this.abort(err);
            return Promise.reject(err);
        }
        const reply = this._reply();
        this.socket.write(`${line}\r\n`, 'latin1');
        return reply;
    }

    quit() {
        if (!this.socket || this.socket.destroyed) {
            return Promise.resolve();
        }
        return this.command('QUIT')
            .catch(() => null)
            .then(() => this.close());
    }

    close() {
        this.dataSockets.forEach(s => s.destroy());
        if (this.socket && !this.socket.destroyed) {
            this.socket.destroy();
        }
    }

    //  drops the connection: what is waiting, and any transfer, rejects with |err|
    abort(err) {
        this.failure = this.failure || err; //  for the next command, if none waits
        if (this._abortHandshake) {
            this._abortHandshake(err);
        }
        this._fail(err);
        this.dataSockets.forEach(s => s.destroy(err));
        this.close();
    }

    //
    //  The next reply. Past |timeoutMs| without a whole one, the connection
    //  is dropped: a server that sends a byte now and then never lets the
    //  idle timeout fire, and after a missing reply the next would be
    //  taken for the wrong command anyway.
    //
    _reply(timeoutMs = this.options.commandTimeoutMs) {
        if (this.replies.length > 0) {
            return Promise.resolve(this.replies.shift());
        }
        return new Promise((resolve, reject) => {
            const timer = timeoutMs
                ? setTimeout(
                      () =>
                          this.abort(
                              new FTPError(
                                  `No reply from the FTP server within ${Math.round(
                                      timeoutMs / 1000
                                  )} seconds`
                              )
                          ),
                      timeoutMs
                  )
                : null;
            const done = fn => value => {
                clearTimeout(timer);
                return fn(value);
            };
            this.pending = { resolve: done(resolve), reject: done(reject) };
        });
    }

    async _expect(replyPromise, codes) {
        const reply = await replyPromise;
        if (!codes.includes(reply.code)) {
            throw new FTPError(
                `Unexpected FTP reply: ${reply.code} ${quoted(reply.text)}`,
                reply.code
            );
        }
        return reply;
    }

    _fail(err) {
        const pending = this.pending;
        this.pending = null;
        if (pending) {
            pending.reject(err);
        }
    }

    //
    //  Replies are "ddd text" lines, or a "ddd-" line, more lines, and a
    //  last "ddd text" with the same code (RFC 959 4.2).
    //
    _onData(data) {
        this.buffer += data;
        let nl;
        while (-1 !== (nl = this.buffer.indexOf('\n'))) {
            const line = this.buffer.slice(0, nl).replace(/\r$/, '');
            this.buffer = this.buffer.slice(nl + 1);
            if (line.length > MaxLineLength) {
                return this._protocolError(`a reply line longer than ${MaxLineLength}`);
            }
            this._onLine(line);
            if (!this.socket || this.socket.destroyed) {
                return;
            }
        }
        if (this.buffer.length > MaxLineLength) {
            return this._protocolError(`a reply line longer than ${MaxLineLength}`);
        }
    }

    _protocolError(what) {
        this.buffer = '';
        this.multiline = null;
        this.abort(new FTPError(`The FTP server sent ${what}; connection dropped`));
    }

    _onLine(line) {
        if (this.multiline) {
            if (this.multiline.lines.length >= MaxReplyLines) {
                return this._protocolError(`a reply of more than ${MaxReplyLines} lines`);
            }
            this.multiline.bytes += line.length + 1;
            if (this.multiline.bytes > MaxReplyBytes) {
                return this._protocolError(`a reply of more than ${MaxReplyBytes} bytes`);
            }
            this.multiline.lines.push(line);
            if (line.startsWith(`${this.multiline.code} `)) {
                const { code, lines } = this.multiline;
                this.multiline = null;
                return this._deliver({ code, text: lines.join('\n') });
            }
            return;
        }
        const m = /^(\d{3})([ -])(.*)$/.exec(line);
        if (!m) {
            return; //  not a reply line
        }
        const code = parseInt(m[1], 10);
        if ('-' === m[2]) {
            this.multiline = { code: m[1], lines: [m[3]], bytes: line.length + 1 };
            return;
        }
        return this._deliver({ code, text: m[3] });
    }

    _deliver(reply) {
        reply.code = parseInt(reply.code, 10);
        const pending = this.pending;
        if (pending) {
            this.pending = null;
            return pending.resolve(reply);
        }
        if (this.replies.length >= MaxQueuedReplies) {
            return this._protocolError(
                `more than ${MaxQueuedReplies} replies no command asked for`
            );
        }
        this.replies.push(reply);
    }

    _pauseControlTimeout() {
        if (this.socket) {
            this.socket.setTimeout(0);
        }
    }

    _resumeControlTimeout() {
        if (this.socket && !this.socket.destroyed) {
            this.socket.setTimeout(this.options.timeoutMs);
        }
    }

    //  ── data connections ───────────────────────────────────────────────

    //  the port of a passive data connection, on the control host
    async _passive() {
        const reply = await this._expect(this.command('PASV'), [227]);
        const m = /(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)/.exec(reply.text);
        if (!m) {
            throw new FTPError(
                `Cannot read PASV reply: ${quoted(reply.text)}`,
                reply.code
            );
        }
        const [hi, lo] = [parseInt(m[5], 10), parseInt(m[6], 10)];
        const port = hi * 256 + lo;
        if (hi > 255 || lo > 255 || port < 1) {
            throw new FTPError(
                `PASV reply names no valid port: ${quoted(reply.text)}`,
                reply.code
            );
        }
        return port;
    }

    _openData(port) {
        return new Promise((resolve, reject) => {
            const data = net.connect({
                host: this.remoteAddress || this.options.host,
                port,
            });
            this.dataSockets.add(data);
            data.once('close', () => this.dataSockets.delete(data));
            data.setTimeout(this.options.timeoutMs);
            data.once('connect', () => {
                if (!this.options.tls) {
                    return resolve(data);
                }
                //  PROT P: encrypted too, resuming the control connection's
                //  session, which servers may require. Not waiting for the
                //  handshake: a server may only start it once RETR/STOR is in.
                data.setTimeout(0);
                const secure = tls.connect(
                    Object.assign(this._tlsOptions(data), {
                        session: this.socket.getSession && this.socket.getSession(),
                    })
                );
                this.dataSockets.add(secure);
                secure.once('close', () => this.dataSockets.delete(secure));
                secure.setTimeout(this.options.timeoutMs);
                secure.on('timeout', () =>
                    secure.destroy(new FTPError('FTP data connection timed out'))
                );
                //  reported by the transfer, which listens from now on
                secure.on('error', () => null);
                return resolve(secure);
            });
            data.once('error', err => reject(socketError(err, 'FTP data connection')));
            data.on('timeout', () =>
                data.destroy(new FTPError('FTP data connection timed out'))
            );
        });
    }

    //
    //  Runs one transfer over |data|, started with |startLine| (RETR/STOR).
    //  Once the server has said 150, |pipe(fail)| opens the local file,
    //  connects the streams and resolves once the data is all through;
    //  |cleanup| destroys the local file stream, if there is one.
    //  resolves with the server's final reply. Past the transfer deadline,
    //  or on any failure, both streams are destroyed and the connection is
    //  dropped: the server's state is unknown by then.
    //
    async _transfer(data, startLine, pipe, cleanup) {
        let settled = false;
        let resolveFlow;
        let rejectFlow;
        const flowed = new Promise((resolve, reject) => {
            resolveFlow = resolve;
            rejectFlow = reject;
        });
        flowed.catch(() => null); //  awaited below; never unhandled
        const fail = err => {
            if (settled) {
                return;
            }
            settled = true;
            data.destroy();
            cleanup();
            rejectFlow(err);
        };
        //  an error before the streams are connected is kept for then
        let dataError = null;
        data.on('error', err => (dataError = dataError || err));

        let start;
        try {
            start = await this.command(startLine);
        } catch (err) {
            fail(err);
            throw err;
        }
        if (125 !== start.code && 150 !== start.code) {
            const err = new FTPError(
                `${startLine}: ${start.code} ${quoted(start.text)}`,
                start.code
            );
            fail(err);
            throw err;
        }

        //  reset or closed while the command was on its way
        if (data.destroyed && !data.readableEnded) {
            fail(
                dataError
                    ? socketError(dataError, 'FTP data connection')
                    : new FTPError('FTP data connection closed before the transfer')
            );
        } else {
            pipe(fail).then(() => {
                if (!settled) {
                    settled = true;
                    resolveFlow();
                }
            }, fail);
        }

        const { transferTimeoutMs } = this.options;
        const timer = setTimeout(
            () =>
                fail(
                    new FTPError(
                        `${startLine}: not done within ${Math.round(
                            transferTimeoutMs / 1000
                        )} seconds; transfer aborted`
                    )
                ),
            transferTimeoutMs
        );
        //  the control connection is quiet while the data flows: its idle
        //  timeout waits until the data is through, the transfer has its own
        //  and a control connection gone (or the deadline) ends the transfer
        //  too: its result could not be confirmed any more
        const done = this._reply(transferTimeoutMs);
        done.catch(err => fail(err));
        this._pauseControlTimeout();
        try {
            await flowed;
        } catch (err) {
            this.close();
            throw err;
        } finally {
            clearTimeout(timer);
            this._resumeControlTimeout();
        }
        const end = await done;
        if (226 !== end.code && 250 !== end.code) {
            throw new FTPError(`${startLine}: ${end.code} ${quoted(end.text)}`, end.code);
        }
        return end;
    }

    //
    //  Fetches |remoteName| into |localPath|: resolves with the bytes
    //  written once the server has confirmed the transfer (226/250). The
    //  local file may be incomplete if it rejects: write to a temporary name.
    //  More than |maxDownloadBytes| aborts the transfer.
    //
    async download(remoteName, localPath) {
        const port = await this._passive();
        const data = await this._openData(port);
        const { maxDownloadBytes } = this.options;
        let bytes = 0;
        let file = null;
        await this._transfer(
            data,
            `RETR ${remoteName}`,
            fail =>
                new Promise((resolve, reject) => {
                    //  only once the server has it to send, and listened to
                    //  from the start: a local directory gone or read-only
                    //  fails the transfer, not the board
                    file = fs.createWriteStream(localPath);
                    file.once('error', reject);
                    data.on('data', chunk => {
                        bytes += chunk.length;
                        if (maxDownloadBytes && bytes > maxDownloadBytes) {
                            fail(
                                new FTPError(
                                    `RETR ${remoteName}: larger than ${maxDownloadBytes} bytes; transfer aborted`
                                )
                            );
                        }
                    });
                    data.once('error', err =>
                        reject(socketError(err, 'FTP data connection'))
                    );
                    data.once('close', () => {
                        if (!data.readableEnded) {
                            reject(
                                new FTPError(
                                    'FTP data connection closed before the end of the file'
                                )
                            );
                        }
                    });
                    file.once('finish', resolve);
                    data.pipe(file);
                }),
            () => file && file.destroy()
        );
        return bytes;
    }

    //  Sends |localPath| as |remoteName|; resolves with the bytes sent.
    async upload(localPath, remoteName) {
        const size = fs.statSync(localPath).size;
        const port = await this._passive();
        const data = await this._openData(port);
        let file = null;
        await this._transfer(
            data,
            `STOR ${remoteName}`,
            () =>
                new Promise((resolve, reject) => {
                    file = fs.createReadStream(localPath);
                    file.once('error', reject);
                    data.once('error', err =>
                        reject(socketError(err, 'FTP data connection'))
                    );
                    data.once('close', () => {
                        if (!data.writableFinished) {
                            reject(
                                new FTPError(
                                    'FTP data connection closed before the file was sent'
                                )
                            );
                        }
                    });
                    data.once('finish', resolve);
                    file.pipe(data);
                }),
            () => file && file.destroy()
        );
        return size;
    }
}

module.exports = { FTPClient, FTPError };
