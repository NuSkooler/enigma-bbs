'use strict';

const { strict: assert } = require('assert');
const fs = require('fs');
const os = require('os');
const paths = require('path');

const { FTPClient } = require('../core/ftp_client.js');
const { startFakeFtpServer } = require('./helpers/fake_ftp_server.js');

describe('FTP client', () => {
    let server;
    let dir;

    beforeEach(async () => {
        dir = fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-ftp-'));
        server = await startFakeFtpServer({
            username: 'MYBBS',
            password: 'secret',
            files: {
                'VERT.QWK': Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xe3, 0x00, 0xff]),
            },
        });
    });

    afterEach(async () => {
        await server.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const connect = (password = 'secret') =>
        new FTPClient({
            host: '127.0.0.1',
            port: server.port,
            username: 'MYBBS',
            password,
            timeoutMs: 5000,
        }).connect();

    it('logs in through multi-line replies, and sets binary', async () => {
        const client = await connect();
        await client.quit();
        assert.deepEqual(server.commands, ['USER MYBBS', 'PASS ****', 'TYPE I', 'QUIT']);
    });

    it('refuses a wrong password', async () => {
        await assert.rejects(connect('wrong'), err => {
            assert.equal(err.ftpCode, 530);
            return true;
        });
    });

    it('fetches a file byte for byte, over the control host whatever PASV names', async () => {
        const client = await connect();
        const local = paths.join(dir, 'VERT.QWK.part');
        const bytes = await client.download('VERT.QWK', local);
        await client.quit();
        assert.equal(bytes, 7);
        assert.deepEqual(fs.readFileSync(local), server.files['VERT.QWK']);
    });

    it('says 550 for a file that is not there, and stays usable', async () => {
        const client = await connect();
        await assert.rejects(client.download('NONE.QWK', paths.join(dir, 'x')), err => {
            assert.equal(err.ftpCode, 550);
            return true;
        });
        //  the next transfer on the same connection still works
        const bytes = await client.download('VERT.QWK', paths.join(dir, 'y'));
        assert.equal(bytes, 7);
        await client.quit();
    });

    it('sends a file byte for byte', async () => {
        const local = paths.join(dir, 'VERT.REP');
        const content = Buffer.alloc(70000, 0xe3); //  more than one chunk
        content.write('VERT', 0);
        fs.writeFileSync(local, content);
        const client = await connect();
        const bytes = await client.upload(local, 'VERT.REP');
        await client.quit();
        assert.equal(bytes, content.length);
        assert.deepEqual(server.files['VERT.REP'], content);
    });

    it('fails, rather than hangs, when the server goes away', async () => {
        const client = await connect();
        server.sockets.forEach(s => s.destroy());
        await assert.rejects(client.download('VERT.QWK', paths.join(dir, 'z')));
        client.close();
    });

    //
    //  A host name with several addresses, none answering: Node gives an
    //  AggregateError with an empty message (it went to the log as "").
    //
    it('says why, when every address of the host refuses the connection', async () => {
        const net = require('net');
        const closed = await new Promise(resolve => {
            const s = net.createServer().listen(0, '127.0.0.1', () => {
                const { port } = s.address();
                s.close(() => resolve(port));
            });
        });
        const realConnect = net.connect;
        net.connect = options =>
            realConnect(
                Object.assign({}, options, {
                    lookup: (host, opts, cb) =>
                        opts && opts.all
                            ? cb(null, [
                                  { address: '127.0.0.1', family: 4 },
                                  { address: '127.0.0.2', family: 4 },
                              ])
                            : cb(null, '127.0.0.1', 4),
                })
            );
        try {
            await assert.rejects(
                new FTPClient({
                    host: 'hub.example',
                    port: closed,
                    timeoutMs: 5000,
                }).connect(),
                err => {
                    assert.match(err.message, /^FTP control connection failed: /);
                    assert.match(err.message, /ECONNREFUSED 127\.0\.0\.1/);
                    assert.match(err.message, /ECONNREFUSED 127\.0\.0\.2/);
                    assert.equal(err.code, 'ECONNREFUSED');
                    return true;
                }
            );
        } finally {
            net.connect = realConnect;
        }
    });
    describe('a broken or hostile server', () => {
        const net = require('net');

        //  a control connection that answers with |onLine(socket)| on login
        const rawServer = greet =>
            new Promise(resolve => {
                const sockets = new Set();
                const srv = net.createServer(socket => {
                    sockets.add(socket);
                    socket.on('error', () => null);
                    greet(socket);
                });
                srv.listen(0, '127.0.0.1', () =>
                    resolve({
                        port: srv.address().port,
                        close: () =>
                            new Promise(done => {
                                sockets.forEach(s => s.destroy());
                                srv.close(() => done());
                            }),
                    })
                );
            });
        let unhandled;
        const onUnhandled = err => unhandled.push(err);
        beforeEach(() => {
            unhandled = [];
            process.on('unhandledRejection', onUnhandled);
        });
        afterEach(() => process.removeListener('unhandledRejection', onUnhandled));

        const rejectsWith = async (promise, re) => {
            await assert.rejects(promise, err => {
                assert.match(err.message, re);
                return true;
            });
            //  a turn for any stray rejection to show up
            await new Promise(r => setTimeout(r, 50));
            assert.deepEqual(unhandled, []);
        };

        it('drops a server that never ends a line', async () => {
            const raw = await rawServer(s => s.write('220' + 'x'.repeat(20000)));
            try {
                await rejectsWith(
                    new FTPClient({ host: '127.0.0.1', port: raw.port }).connect(),
                    /longer than 8192/
                );
            } finally {
                await raw.close();
            }
        });

        it('drops a multi-line reply that never ends', async () => {
            const raw = await rawServer(s => {
                const t = setInterval(() => {
                    if (s.destroyed) return clearInterval(t);
                    s.write('220-more\r\n'.repeat(200));
                }, 5);
            });
            try {
                await rejectsWith(
                    new FTPClient({ host: '127.0.0.1', port: raw.port }).connect(),
                    /more than 1000 lines/
                );
            } finally {
                await raw.close();
            }
        });

        it('drops a pile of replies nobody asked for', async () => {
            const raw = await rawServer(s =>
                s.write('220 hi\r\n' + '200 ok\r\n'.repeat(50))
            );
            try {
                await rejectsWith(
                    new FTPClient({ host: '127.0.0.1', port: raw.port }).connect(),
                    /replies no command asked for/
                );
            } finally {
                await raw.close();
            }
        });

        it('gives a command a deadline, even if the server sends a byte now and then', async () => {
            const raw = await rawServer(s => {
                const t = setInterval(() => {
                    if (s.destroyed) return clearInterval(t);
                    s.write('2');
                }, 50);
            });
            try {
                const started = Date.now();
                await rejectsWith(
                    new FTPClient({
                        host: '127.0.0.1',
                        port: raw.port,
                        timeoutMs: 5000,
                        commandTimeoutMs: 300,
                    }).connect(),
                    /No reply from the FTP server within/
                );
                assert.ok(Date.now() - started < 3000);
            } finally {
                await raw.close();
            }
        });

        it('aborts a download larger than the cap', async () => {
            server.files['BIG.QWK'] = Buffer.alloc(200000, 1);
            const client = await new FTPClient({
                host: '127.0.0.1',
                port: server.port,
                username: 'MYBBS',
                password: 'secret',
                maxDownloadBytes: 1000,
            }).connect();
            await rejectsWith(
                client.download('BIG.QWK', paths.join(dir, 'big.part')),
                /larger than 1000 bytes/
            );
            client.close();
        });

        it('gives a transfer a deadline', async () => {
            server.hooks.set('RETR', (arg, { send }) =>
                send('150 Here it comes, one day')
            );
            const client = await new FTPClient({
                host: '127.0.0.1',
                port: server.port,
                username: 'MYBBS',
                password: 'secret',
                transferTimeoutMs: 300,
            }).connect();
            await rejectsWith(
                client.download('VERT.QWK', paths.join(dir, 'slow.part')),
                /not done within/
            );
            client.close();
        });

        it('fails cleanly when the data connection is reset before the RETR reply', async () => {
            server.hooks.set('RETR', (arg, { send, data }) =>
                data.then(socket => {
                    socket.resetAndDestroy();
                    setTimeout(() => send('150 Opening'), 50);
                    setTimeout(() => send('426 Connection closed'), 100);
                })
            );
            const client = await connect();
            await rejectsWith(
                client.download('VERT.QWK', paths.join(dir, 'reset.part')),
                /ECONNRESET|data connection|426/
            );
            client.close();
        });

        it('opens the local file only once there is one to fetch: a missing directory fails the download, not the board', async () => {
            const missing = paths.join(dir, 'gone', 'VERT.QWK.part');
            const client = await connect();
            //  nothing to fetch: a plain 550, and no file was tried
            await assert.rejects(client.download('NOPE.QWK', missing), err => {
                assert.equal(err.ftpCode, 550);
                return true;
            });
            await rejectsWith(client.download('VERT.QWK', missing), /ENOENT/);
            client.close();
        });

        it('settles connect() when it is aborted before the connection is up', async () => {
            const client = new FTPClient({ host: '127.0.0.1', port: server.port });
            const connecting = client.connect();
            client.abort(new Error('QWK poll not done within 1 seconds'));
            await rejectsWith(connecting, /not done within 1 seconds/);
        });

        it('caps a whole reply at 64 KB', async () => {
            const raw = await rawServer(s =>
                s.write(`${'220-'.padEnd(4000, 'x')}\r\n`.repeat(20) + '220 hi\r\n')
            );
            try {
                await rejectsWith(
                    new FTPClient({ host: '127.0.0.1', port: raw.port }).connect(),
                    /a reply of more than 65536 bytes/
                );
            } finally {
                await raw.close();
            }
        });

        it('quotes only the start of what the server says in an error', async () => {
            const raw = await rawServer(s => {
                s.write('220 hi\r\n');
                s.once('data', () => s.write(`530 ${'x'.repeat(7000)}\r\n`));
            });
            try {
                await assert.rejects(
                    new FTPClient({ host: '127.0.0.1', port: raw.port }).connect(),
                    err => {
                        assert.match(err.message, /^Login refused: 530 x+\.\.\.$/);
                        assert.ok(err.message.length < 300, `${err.message.length}`);
                        return true;
                    }
                );
            } finally {
                await raw.close();
            }
        });

        it('quotes what the server says on one line, without control characters', async () => {
            const raw = await rawServer(s => {
                s.write('220 hi\r\n');
                s.once('data', () =>
                    //  latin1, as the client reads it: \x9b is a C1 control (CSI)
                    s.write(
                        Buffer.from(
                            '530-Go\taway\r\n530 for\x07good\x1b[2J\x7f\x9b1m\r\n',
                            'latin1'
                        )
                    )
                );
            });
            try {
                await assert.rejects(
                    new FTPClient({ host: '127.0.0.1', port: raw.port }).connect(),
                    err => {
                        assert.equal(
                            err.message,
                            'Login refused: 530 Go away 530 for good [2J  1m'
                        );
                        return true;
                    }
                );
            } finally {
                await raw.close();
            }
        });

        it('ends a transfer when the control connection drops', async () => {
            server.hooks.set('RETR', (arg, { send, control, data }) => {
                send('150 Opening');
                data.then(socket => {
                    socket.write(Buffer.alloc(1000, 1));
                    setTimeout(() => control.destroy(), 50);
                });
            });
            const client = await new FTPClient({
                host: '127.0.0.1',
                port: server.port,
                username: 'MYBBS',
                password: 'secret',
                transferTimeoutMs: 20000,
            }).connect();
            const started = Date.now();
            await rejectsWith(
                client.download('VERT.QWK', paths.join(dir, 'cut.part')),
                /control connection closed/
            );
            assert.ok(Date.now() - started < 3000);
        });

        it('drops a reply no command asked for, rather than take it for the next one', async () => {
            server.hooks.set('TYPE', (arg, { send }) => {
                send('200 Binary it is');
                send('200 And another thing');
            });
            const client = await connect();
            //  it came while nothing was asked: before the next command
            await new Promise(r => setTimeout(r, 100));
            const local = paths.join(dir, 'VERT.QWK.part');
            assert.equal(await client.download('VERT.QWK', local), 7);
            await client.quit();
        });

        it('ends the session on a 421 no command asked for', async () => {
            server.hooks.set('TYPE', (arg, { send }) => {
                send('200 Binary it is');
                send('421 Going down for maintenance');
            });
            const client = await connect();
            //  it came while nothing was asked: before the next command
            await new Promise(r => setTimeout(r, 100));
            await rejectsWith(
                client.download('VERT.QWK', paths.join(dir, 'x.part')),
                /closing the connection: Going down for maintenance/
            );
        });

        it('says so when PASV names no valid port', async () => {
            server.hooks.set('PASV', (arg, { send }) =>
                send('227 Entering Passive Mode (10,9,8,7,999,999)')
            );
            const client = await connect();
            await rejectsWith(
                client.download('VERT.QWK', paths.join(dir, 'pasv.part')),
                /PASV reply names no valid port/
            );
            await client.quit();
        });
    });
    //  Explicit FTPS, with a self-signed test certificate (see the helper)
    describe('FTPS (AUTH TLS)', () => {
        const { key, cert } = require('./helpers/ftps_test_cert.js');
        let tlsServer;

        beforeEach(async () => {
            tlsServer = await startFakeFtpServer({
                username: 'MYBBS',
                password: 'secret',
                files: { 'VERT.QWK': Buffer.alloc(100000, 0x42) },
                tls: { key, cert, require: true },
            });
        });
        afterEach(() => tlsServer.close());

        const client = (options = {}) =>
            new FTPClient(
                Object.assign(
                    {
                        host: '127.0.0.1',
                        port: tlsServer.port,
                        username: 'MYBBS',
                        password: 'secret',
                        timeoutMs: 5000,
                        tls: true,
                        tlsCA: cert,
                    },
                    options
                )
            );

        it('logs in encrypted, and encrypts every data connection', async () => {
            const c = await client().connect();
            const local = paths.join(dir, 'VERT.QWK.part');
            assert.equal(await c.download('VERT.QWK', local), 100000);
            assert.deepEqual(fs.readFileSync(local), tlsServer.files['VERT.QWK']);

            const rep = paths.join(dir, 'VERT.REP');
            fs.writeFileSync(rep, Buffer.alloc(70000, 0xe3));
            assert.equal(await c.upload(rep, 'VERT.REP'), 70000);
            await c.quit();
            assert.deepEqual(tlsServer.files['VERT.REP'], fs.readFileSync(rep));

            assert.deepEqual(tlsServer.commands.slice(0, 6), [
                'AUTH TLS',
                'USER MYBBS',
                'PASS ****',
                'PBSZ 0',
                'PROT P',
                'TYPE I',
            ]);
            assert.deepEqual(tlsServer.dataEncrypted, [true, true]);
        });

        it('checks the certificate against tlsServerName, before sending the password', async () => {
            await assert.rejects(
                client({ tlsServerName: 'dove.example' }).connect(),
                err => {
                    assert.match(err.message, /^FTP TLS handshake failed: /);
                    assert.equal(err.code, 'ERR_TLS_CERT_ALTNAME_INVALID');
                    return true;
                }
            );
            assert.deepEqual(tlsServer.commands, ['AUTH TLS']);
        });

        it('takes a name the certificate carries, other than the host', async () => {
            const c = await client({ tlsServerName: 'ftps.test' }).connect();
            await c.quit();
        });

        it('refuses a certificate it does not trust, unless told to allow it', async () => {
            await assert.rejects(client({ tlsCA: null }).connect(), err => {
                assert.match(err.message, /^FTP TLS handshake failed: /);
                return true;
            });
            assert.ok(!tlsServer.commands.some(c => c.startsWith('USER')));

            const c = await client({
                tlsCA: null,
                tlsAllowInvalidCertificate: true,
            }).connect();
            await c.download('VERT.QWK', paths.join(dir, 'any.part'));
            await c.quit();
            assert.deepEqual(tlsServer.dataEncrypted, [true]);
        });

        it('drops a server that sends more after the 234, before the handshake (STARTTLS injection)', async () => {
            //  in one write: as one on the path would append it to the 234
            tlsServer.hooks.set('AUTH', (arg, { control }) =>
                control.write('234 Go ahead\r\n331 Password please\r\n230 Logged in\r\n')
            );
            await assert.rejects(client().connect(), err => {
                assert.match(err.message, /sent more after 234 to AUTH TLS/);
                return true;
            });
            assert.deepEqual(tlsServer.commands, ['AUTH TLS']);
        });

        it('ends a TLS handshake that never finishes as soon as it is aborted', async () => {
            //  a 234, then silence: the handshake waits on the server
            const net = require('net');
            const sockets = new Set();
            const silent = net.createServer(socket => {
                sockets.add(socket);
                socket.on('error', () => null);
                socket.write('220 hi\r\n');
                socket.once('data', () => socket.write('234 Go ahead\r\n'));
            });
            await new Promise(r => silent.listen(0, '127.0.0.1', r));
            try {
                const c = client({
                    port: silent.address().port,
                    commandTimeoutMs: 20000,
                });
                const started = Date.now();
                const connecting = c.connect();
                setTimeout(
                    () => c.abort(new Error('QWK poll not done within 1 seconds')),
                    300
                );
                await assert.rejects(connecting, /QWK poll not done within 1 seconds/);
                assert.ok(Date.now() - started < 3000);
            } finally {
                sockets.forEach(s => s.destroy());
                await new Promise(r => silent.close(r));
            }
        });

        it('only a real true allows any certificate: "true" in quotes does not', async () => {
            await assert.rejects(
                client({ tlsCA: null, tlsAllowInvalidCertificate: 'true' }).connect(),
                /FTP TLS handshake failed: self-signed certificate/
            );
        });

        it('never falls back to plain FTP when the server has no AUTH TLS', async () => {
            const plain = await startFakeFtpServer({
                username: 'MYBBS',
                password: 'secret',
            });
            try {
                await assert.rejects(
                    client({ port: plain.port }).connect(),
                    err => 502 === err.ftpCode
                );
                assert.deepEqual(plain.commands, ['AUTH TLS']);
            } finally {
                await plain.close();
            }
        });

        it('keeps the size cap over TLS', async () => {
            const c = await client({ maxDownloadBytes: 1000 }).connect();
            await assert.rejects(
                c.download('VERT.QWK', paths.join(dir, 'big.part')),
                /larger than 1000 bytes/
            );
            c.close();
        });
    });
});
