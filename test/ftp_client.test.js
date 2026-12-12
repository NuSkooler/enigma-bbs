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
});
