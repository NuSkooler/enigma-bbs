'use strict';

//
//  The SSH server logs the algorithms each key exchange settles on ('SSH
//  handshake', rekeys included), and which algorithm list had nothing in
//  common when one fails ('SSH handshake failed'), so legacy algorithms can be
//  pruned knowing who uses them.
//

const { strict: assert } = require('assert');
const _ = require('lodash');
const ssh2 = require('ssh2');

const configModule = require('../core/config.js');
const configDefault = require('../core/config_default.js');

//
//  ssh2's generateKeyPairSync() now and then writes a key it cannot read
//  back: those are thrown away for another (see ssh_pubkey_auth.test.js).
//
function generateKeys(type, opts) {
    for (let tries = 0; tries < 50; ++tries) {
        const keys = ssh2.utils.generateKeyPairSync(type, opts);
        const pub = ssh2.utils.parseKey(keys.public);
        const priv = ssh2.utils.parseKey(keys.private);
        if (
            !(pub instanceof Error) &&
            !(priv instanceof Error) &&
            pub.getPublicSSH().equals(priv.getPublicSSH())
        ) {
            return keys;
        }
    }
    throw new Error(`could not generate a usable ${type} key`);
}

function makeLog() {
    const entries = [];
    const log = { entries, fields: {}, child: () => log };
    ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].forEach(level => {
        log[level] = (obj, msg) => {
            entries.push({ level, obj, msg: 'string' === typeof obj ? obj : msg });
            return true;
        };
    });
    return log;
}

//  resolves once |pred| holds, polling briefly; rejects after |ms|
function waitFor(pred, ms = 5000) {
    const start = Date.now();
    return new Promise((resolve, reject) => {
        const check = () => {
            if (pred()) {
                return resolve();
            }
            if (Date.now() - start > ms) {
                return reject(new Error('timed out waiting'));
            }
            setTimeout(check, 10);
        };
        check();
    });
}

const SampleNegotiated = {
    kex: 'curve25519-sha256',
    serverHostKey: 'ssh-ed25519',
    cs: { cipher: 'aes128-ctr', mac: 'hmac-sha2-256', compress: 'none', lang: '' },
    sc: { cipher: 'aes256-ctr', mac: 'hmac-sha2-512', compress: 'none', lang: '' },
};

const SampleHeader = {
    identRaw: 'SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13',
    versions: { protocol: '2.0', software: 'OpenSSH_9.6p1' },
    comments: 'Ubuntu-3ubuntu13',
};

describe('SSH handshake logging', function () {
    let previousConfig;
    let ssh;

    before(() => {
        previousConfig = configModule._pushTestConfig(
            _.merge(configDefault(), {
                loginServers: { ssh: { loginTimeoutSeconds: 0 } },
            })
        );
        ssh = require('../core/servers/login/ssh.js');
    });

    after(() => {
        configModule._popTestConfig(previousConfig);
    });

    describe('handshakeLogFields()', () => {
        it('flattens what was negotiated, with the client ident', () => {
            assert.deepEqual(
                ssh.handshakeLogFields(SampleNegotiated, SampleHeader, false),
                {
                    rekey: false,
                    kex: 'curve25519-sha256',
                    hostKey: 'ssh-ed25519',
                    cipherCS: 'aes128-ctr',
                    cipherSC: 'aes256-ctr',
                    macCS: 'hmac-sha2-256',
                    macSC: 'hmac-sha2-512',
                    compressCS: 'none',
                    compressSC: 'none',
                    identRaw: 'SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13',
                    software: 'OpenSSH_9.6p1',
                }
            );
        });

        it('flags a rekey', () => {
            assert.equal(
                ssh.handshakeLogFields(SampleNegotiated, SampleHeader, true).rekey,
                true
            );
        });

        it('names the MAC of an AEAD cipher <implicit>, not an empty string', () => {
            const fields = ssh.handshakeLogFields(
                {
                    ...SampleNegotiated,
                    cs: { cipher: 'aes128-gcm@openssh.com', mac: '', compress: 'none' },
                    sc: { cipher: 'aes128-gcm@openssh.com', mac: '', compress: 'none' },
                },
                SampleHeader,
                false
            );
            assert.equal(fields.macCS, '<implicit>');
            assert.equal(fields.macSC, '<implicit>');
        });

        it('copes with anything missing', () => {
            const fields = ssh.handshakeLogFields(undefined, undefined);
            assert.equal(fields.rekey, false);
            [
                'kex',
                'hostKey',
                'cipherCS',
                'cipherSC',
                'macCS',
                'macSC',
                'compressCS',
                'compressSC',
                'identRaw',
                'software',
            ].forEach(name => assert.equal(fields[name], undefined, name));

            const partial = ssh.handshakeLogFields(
                { kex: 'diffie-hellman-group14-sha1', cs: {} },
                { identRaw: 'SSH-2.0-odd' },
                false
            );
            assert.equal(partial.kex, 'diffie-hellman-group14-sha1');
            assert.equal(partial.macCS, undefined);
            assert.equal(partial.identRaw, 'SSH-2.0-odd');
            assert.equal(partial.software, undefined);
        });
    });

    describe('handshakeFailureCategory()', () => {
        const handshakeError = message => {
            const err = new Error(message);
            err.level = 'handshake';
            return err;
        };

        it('names the list that had nothing in common', () => {
            [
                ['no matching key exchange algorithm', 'kex'],
                ['no matching host key format', 'hostKey'],
                ['no matching C->S cipher', 'cipherCS'],
                ['no matching S->C cipher', 'cipherSC'],
                ['no matching C->S MAC', 'macCS'],
                ['no matching S->C MAC', 'macSC'],
                ['no matching C->S compression', 'compressCS'],
                ['no matching S->C compression', 'compressSC'],
            ].forEach(([what, category]) => {
                assert.equal(
                    ssh.handshakeFailureCategory(
                        handshakeError(`Handshake failed: ${what}`)
                    ),
                    category,
                    what
                );
            });
        });

        it("calls another handshake failure 'other'", () => {
            assert.equal(
                ssh.handshakeFailureCategory(
                    handshakeError('Handshake failed: signature verification failed')
                ),
                'other'
            );
        });

        it('leaves errors that are not handshake failures alone', () => {
            assert.equal(
                ssh.handshakeFailureCategory(new Error('read ECONNRESET')),
                null
            );
            const disconnect = new Error('no matching cipher found');
            disconnect.code = 3;
            assert.equal(ssh.handshakeFailureCategory(disconnect), null);
            assert.equal(ssh.handshakeFailureCategory(undefined), null);
        });
    });

    //
    //  A real ssh2 server, with the SSH server's algorithm lists and SSHClient
    //  on each connection as createServer() has it, and a real ssh2 client.
    //
    describe('over a real connection', function () {
        this.timeout(10000);

        const hostKey = generateKeys('ecdsa', { bits: 256 }).private;
        const servers = [];
        const serverClients = [];

        //  a server with |algorithms| (the SSH server's own by default)
        function startServer(algorithms) {
            const server = new ssh2.Server({
                hostKeys: [hostKey],
                algorithms: algorithms || configModule.get().loginServers.ssh.algorithms,
            });
            server.on('connection', (conn, info) => {
                const client = new ssh.SSHClient(conn, info);
                client.log = makeLog();
                //  the server side of the connection, to rekey from
                client.serverConn = conn;
                client.remoteAddress = '::ffff:127.0.0.1';
                client.on('end', () => client.end());
                serverClients.push(client);
            });
            servers.push(server);
            return new Promise(resolve =>
                server.listen(0, '127.0.0.1', () => resolve(server.address().port))
            );
        }

        //  a client that connects and stays connected until ended
        function connectClient(port, algorithms) {
            const conn = new ssh2.Client();
            const result = { conn, error: null, handshakes: 0 };
            conn.on('error', err => {
                result.error = err;
            });
            conn.on('handshake', () => ++result.handshakes);
            conn.connect({
                host: '127.0.0.1',
                port,
                username: 'nobody',
                password: 'unused',
                algorithms,
                readyTimeout: 5000,
            });
            return result;
        }

        const entries = (client, msg) =>
            client ? client.log.entries.filter(e => e.msg === msg) : [];

        afterEach(() => {
            serverClients.forEach(c => c.end());
            serverClients.length = 0;
        });

        after(() => {
            servers.forEach(s => s.close());
        });

        it('logs the first exchange, and a rekey distinctly', async () => {
            const port = await startServer();
            const result = connectClient(port);

            await waitFor(() => entries(serverClients[0], 'SSH handshake').length === 1);
            const client = serverClients[0];
            const first = entries(client, 'SSH handshake')[0];
            assert.equal(first.level, 'info');
            assert.equal(first.obj.rekey, false);
            assert.equal(first.obj.hostKey, 'ecdsa-sha2-nistp256');
            assert.ok(
                configModule
                    .get()
                    .loginServers.ssh.algorithms.kex.includes(first.obj.kex),
                first.obj.kex
            );
            assert.ok(/^SSH-2\.0-ssh2js/.test(first.obj.identRaw), first.obj.identRaw);
            assert.ok(/^ssh2js/.test(first.obj.software), first.obj.software);
            assert.equal(first.obj.compressCS, 'none');
            assert.equal(first.obj.compressSC, 'none');
            assert.equal(first.obj.remoteAddress, '127.0.0.1');

            //  ssh2's client has no public rekey(); the server side starts one
            await waitFor(() => result.handshakes === 1);
            client.serverConn.rekey();
            await waitFor(() => entries(client, 'SSH handshake').length === 2);
            const second = entries(client, 'SSH handshake')[1];
            assert.equal(second.obj.rekey, true);
            assert.equal(second.obj.kex, first.obj.kex);

            assert.equal(entries(client, 'SSH handshake failed').length, 0);
            result.conn.end();
        });

        it('logs the MAC with a cipher that needs one, and <implicit> with GCM', async () => {
            const port = await startServer();

            connectClient(port, {
                cipher: ['aes128-ctr'],
                hmac: ['hmac-sha2-256'],
            });
            await waitFor(() => entries(serverClients[0], 'SSH handshake').length === 1);
            const ctr = entries(serverClients[0], 'SSH handshake')[0].obj;
            assert.equal(ctr.cipherCS, 'aes128-ctr');
            assert.equal(ctr.cipherSC, 'aes128-ctr');
            assert.equal(ctr.macCS, 'hmac-sha2-256');
            assert.equal(ctr.macSC, 'hmac-sha2-256');

            connectClient(port, { cipher: ['aes128-gcm@openssh.com'] });
            await waitFor(() => entries(serverClients[1], 'SSH handshake').length === 1);
            const gcm = entries(serverClients[1], 'SSH handshake')[0].obj;
            assert.equal(gcm.cipherCS, 'aes128-gcm@openssh.com');
            assert.equal(gcm.macCS, '<implicit>');
            assert.equal(gcm.macSC, '<implicit>');
        });

        it('warns which list had nothing in common, once', async () => {
            const port = await startServer({
                cipher: ['aes128-ctr'],
                kex: ['curve25519-sha256'],
            });

            const noCipher = connectClient(port, { cipher: ['aes256-gcm@openssh.com'] });
            await waitFor(
                () => entries(serverClients[0], 'SSH handshake failed').length === 1
            );
            const cipherWarn = entries(serverClients[0], 'SSH handshake failed')[0];
            assert.equal(cipherWarn.level, 'warn');
            assert.equal(cipherWarn.obj.category, 'cipherCS');
            assert.equal(
                cipherWarn.obj.error,
                'Handshake failed: no matching C->S cipher'
            );
            assert.ok(/^ssh2js/.test(cipherWarn.obj.software));
            assert.ok(/^SSH-2\.0-ssh2js/.test(cipherWarn.obj.identRaw));
            assert.equal(cipherWarn.obj.remoteAddress, '127.0.0.1');
            //  not logged a second time as a generic connection error
            assert.equal(entries(serverClients[0], 'SSH connection error').length, 0);
            assert.equal(entries(serverClients[0], 'SSH handshake').length, 0);
            await waitFor(() => null !== noCipher.error);

            const noKex = connectClient(port, { kex: ['ecdh-sha2-nistp256'] });
            await waitFor(
                () => entries(serverClients[1], 'SSH handshake failed').length === 1
            );
            assert.equal(
                entries(serverClients[1], 'SSH handshake failed')[0].obj.category,
                'kex'
            );
            await waitFor(() => null !== noKex.error);
        });
    });
});
