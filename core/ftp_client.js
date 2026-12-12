/* jslint node: true */
'use strict';

//
//  A small FTP client (RFC 959): log in, then fetch or send whole files in
//  binary, over passive mode data connections. Enough for exchanging mail
//  packets with a hub (QWK networks: core/scanner_tossers/qwk_net.js), and
//  nothing more: no directory listings, no active mode, no TLS yet.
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
//  The data connection goes to the host of the control connection, whatever
//  address the PASV reply names: a server behind NAT often names a private
//  one, and following it blindly would let a server point us anywhere.
//

const net = require('net');
const fs = require('fs');

const DefaultTimeoutMs = 60 * 1000;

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
        timeoutMs = DefaultTimeoutMs,
    } = {}) {
        this.options = { host, port, username, password, timeoutMs };
        this.buffer = '';
        this.pending = null; //  { resolve, reject, lines }
        this.replies = []; //  replies that came with no one waiting
        this.socket = null;
    }

    //  ── control connection ─────────────────────────────────────────────

    connect() {
        return new Promise((resolve, reject) => {
            const socket = net.connect({
                host: this.options.host,
                port: this.options.port,
            });
            this.socket = socket;
            socket.setEncoding('latin1');
            socket.setTimeout(this.options.timeoutMs);
            socket.on('data', data => this._onData(data));
            socket.on('timeout', () => {
                const err = new FTPError('FTP control connection timed out');
                this._fail(err);
                socket.destroy(err);
            });
            socket.on('error', err =>
                this._fail(socketError(err, 'FTP control connection'))
            );
            socket.on('close', () =>
                this._fail(new FTPError('FTP control connection closed'))
            );

            socket.once('connect', async () => {
                try {
                    await this._expect(this._reply(), [220]);
                    const user = await this.command(`USER ${this.options.username}`);
                    if (331 === user.code || 332 === user.code) {
                        await this._expect(
                            this.command(`PASS ${this.options.password}`),
                            [230, 202]
                        );
                    } else if (230 !== user.code) {
                        throw new FTPError(`Login refused: ${user.text}`, user.code);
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
        });
    }

    //  sends |line| and resolves with the reply { code, text }
    command(line) {
        if (!this.socket || this.socket.destroyed) {
            return Promise.reject(new FTPError('Not connected'));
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
        if (this.socket && !this.socket.destroyed) {
            this.socket.destroy();
        }
    }

    _reply() {
        if (this.replies.length > 0) {
            return Promise.resolve(this.replies.shift());
        }
        return new Promise((resolve, reject) => {
            this.pending = { resolve, reject };
        });
    }

    async _expect(replyPromise, codes) {
        const reply = await replyPromise;
        if (!codes.includes(reply.code)) {
            throw new FTPError(
                `Unexpected FTP reply: ${reply.code} ${reply.text}`,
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
            this._onLine(line);
        }
    }

    _onLine(line) {
        if (this.multiline) {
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
            this.multiline = { code: m[1], lines: [m[3]] };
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
            throw new FTPError(`Cannot read PASV reply: ${reply.text}`, reply.code);
        }
        return parseInt(m[5], 10) * 256 + parseInt(m[6], 10);
    }

    _openData(port) {
        return new Promise((resolve, reject) => {
            const data = net.connect({ host: this.options.host, port });
            data.setTimeout(this.options.timeoutMs);
            data.once('connect', () => resolve(data));
            data.once('error', err => reject(socketError(err, 'FTP data connection')));
            data.on('timeout', () =>
                data.destroy(new FTPError('FTP data connection timed out'))
            );
        });
    }

    //
    //  Fetches |remoteName| into |localPath|: resolves with the bytes
    //  written once the server has confirmed the transfer (226/250). The
    //  local file may be incomplete if it rejects: write to a temporary name.
    //
    async download(remoteName, localPath) {
        const port = await this._passive();
        const data = await this._openData(port);
        const file = fs.createWriteStream(localPath);
        let bytes = 0;
        data.on('data', chunk => (bytes += chunk.length));
        const received = new Promise((resolve, reject) => {
            data.pipe(file);
            file.once('finish', resolve);
            file.once('error', reject);
            data.once('error', reject);
        });

        let start;
        try {
            start = await this.command(`RETR ${remoteName}`);
        } catch (err) {
            data.destroy();
            file.destroy();
            throw err;
        }
        if (125 !== start.code && 150 !== start.code) {
            data.destroy();
            file.destroy();
            throw new FTPError(
                `RETR ${remoteName}: ${start.code} ${start.text}`,
                start.code
            );
        }
        //  the control connection is quiet while the data flows: its idle
        //  timeout waits until the data is in, the data connection has its own
        const done = this._reply();
        done.catch(() => null);
        this._pauseControlTimeout();
        try {
            await received;
        } finally {
            this._resumeControlTimeout();
        }
        const end = await done;
        if (226 !== end.code && 250 !== end.code) {
            throw new FTPError(`RETR ${remoteName}: ${end.code} ${end.text}`, end.code);
        }
        return bytes;
    }

    //  Sends |localPath| as |remoteName|; resolves with the bytes sent.
    async upload(localPath, remoteName) {
        const size = fs.statSync(localPath).size;
        const port = await this._passive();
        const data = await this._openData(port);

        let start;
        try {
            start = await this.command(`STOR ${remoteName}`);
        } catch (err) {
            data.destroy();
            throw err;
        }
        if (125 !== start.code && 150 !== start.code) {
            data.destroy();
            throw new FTPError(
                `STOR ${remoteName}: ${start.code} ${start.text}`,
                start.code
            );
        }
        const reply = this._reply();
        reply.catch(() => null);
        this._pauseControlTimeout();
        try {
            await new Promise((resolve, reject) => {
                const file = fs.createReadStream(localPath);
                file.once('error', reject);
                data.once('error', reject);
                data.once('finish', resolve);
                file.pipe(data);
            });
        } finally {
            this._resumeControlTimeout();
        }
        const done = await reply;
        if (226 !== done.code && 250 !== done.code) {
            throw new FTPError(
                `STOR ${remoteName}: ${done.code} ${done.text}`,
                done.code
            );
        }
        return size;
    }
}

module.exports = { FTPClient, FTPError };
