'use strict';

const net = require('net');
const tls = require('tls');

//
//  Just enough of an FTP server for the client's tests: one user, files in
//  memory, passive mode only. PASV names a private address on purpose: the
//  client must connect to the control host instead.
//
//      const server = await startFakeFtpServer({ username, password, files });
//      server.port; server.files (name -> Buffer); server.commands; server.close()
//
//  |server.hooks.set(VERB, (arg, { send, control, data }) => ...)| plays a
//  broken or hostile server: it answers that command instead (|data| is the
//  promise of the last PASV's data socket). Set or delete one at any time.
//
//  |tls: { key, cert, require }| adds explicit FTPS: AUTH TLS, PBSZ, PROT.
//  With |require|, USER before AUTH TLS is refused. |server.dataEncrypted|
//  says, per data connection, whether it was.
//
function startFakeFtpServer({
    username = 'USER',
    password = 'secret',
    files = {},
    tls: tlsOptions = null,
} = {}) {
    const state = {
        files: Object.assign({}, files),
        commands: [],
        sockets: new Set(),
        hooks: new Map(),
        dataEncrypted: [],
    };

    const server = net.createServer(control => {
        state.sockets.add(control);
        control.on('close', () => state.sockets.delete(control));
        control.on('error', () => null);
        let user = null;
        let loggedIn = false;
        let data = null; //  Promise of the data socket of the last PASV
        let buffer = '';
        let out = control; //  the TLS socket after AUTH TLS
        let secured = false;
        let protect = false; //  PROT P
        const send = line => out.write(`${line}\r\n`);

        send('220-Fake FTP for tests');
        send('220 Ready');

        const onData = chunk => {
            buffer += chunk.toString('latin1');
            let nl;
            while (-1 !== (nl = buffer.indexOf('\n'))) {
                const line = buffer.slice(0, nl).replace(/\r$/, '');
                buffer = buffer.slice(nl + 1);
                handle(line);
            }
        };
        control.on('data', onData);

        const handle = line => {
            const [verb, ...rest] = line.split(' ');
            const arg = rest.join(' ');
            state.commands.push('PASS' === verb.toUpperCase() ? 'PASS ****' : line);
            //  the verb comes off the wire: match it against the hooks the
            //  test set, never look a hook up by it
            const wanted = verb.toUpperCase();
            for (const [name, hook] of state.hooks) {
                if (name === wanted) {
                    return hook(arg, { send, control, data });
                }
            }
            switch (verb.toUpperCase()) {
                case 'AUTH': {
                    if (!tlsOptions || 'TLS' !== arg.toUpperCase()) {
                        return send('502 Not implemented');
                    }
                    send('234 Ready to start TLS');
                    control.removeListener('data', onData);
                    const secure = new tls.TLSSocket(control, {
                        isServer: true,
                        secureContext: tls.createSecureContext({
                            key: tlsOptions.key,
                            cert: tlsOptions.cert,
                        }),
                    });
                    secure.on('error', () => null);
                    secure.on('data', onData);
                    secure.once('secure', () => (secured = true));
                    out = secure;
                    return;
                }
                case 'PBSZ':
                    return send('200 PBSZ=0');
                case 'PROT':
                    protect = 'P' === arg.toUpperCase();
                    return send(`200 Protection level ${arg}`);
                case 'USER':
                    if (tlsOptions && tlsOptions.require && !secured) {
                        return send('530 TLS required');
                    }
                    user = arg;
                    return send('331 Password needed');
                case 'PASS':
                    if (user === username && arg === password) {
                        loggedIn = true;
                        send('230-Welcome!');
                        return send('230 Logged in');
                    }
                    return send('530 Login incorrect');
                case 'TYPE':
                    return send('200 Binary');
                case 'PASV': {
                    if (!loggedIn) return send('530 Not logged in');
                    const encrypted = protect && tlsOptions;
                    const dataServer = encrypted
                        ? tls.createServer({ key: tlsOptions.key, cert: tlsOptions.cert })
                        : net.createServer();
                    dataServer.on('tlsClientError', () => null);
                    data = new Promise(resolve =>
                        dataServer.once(
                            encrypted ? 'secureConnection' : 'connection',
                            socket => {
                                state.dataEncrypted.push(Boolean(socket.encrypted));
                                state.sockets.add(socket);
                                socket.on('close', () => state.sockets.delete(socket));
                                //  a client that drops a transfer resets it
                                socket.on('error', () => null);
                                dataServer.close();
                                resolve(socket);
                            }
                        )
                    );
                    dataServer.listen(0, '127.0.0.1', () => {
                        const p = dataServer.address().port;
                        send(`227 Entering Passive Mode (10,9,8,7,${p >> 8},${p & 255})`);
                    });
                    return;
                }
                case 'RETR': {
                    const content = state.files[arg];
                    if (!content) {
                        return send(`550 ${arg}: no such file`);
                    }
                    send('150 Opening BINARY mode data connection');
                    return data.then(socket => {
                        socket.end(content, () => send('226 Transfer complete'));
                    });
                }
                case 'STOR':
                    send('150 Ready to receive');
                    return data.then(socket => {
                        const chunks = [];
                        socket.on('data', c => chunks.push(c));
                        socket.on('end', () => {
                            state.files[arg] = Buffer.concat(chunks);
                            send('226 Upload complete');
                        });
                    });
                case 'QUIT':
                    send('221 Bye');
                    return out.end();
                default:
                    return send('502 Not implemented');
            }
        };
    });

    return new Promise(resolve =>
        server.listen(0, '127.0.0.1', () =>
            resolve(
                Object.assign(state, {
                    port: server.address().port,
                    close: () =>
                        new Promise(done => {
                            state.sockets.forEach(s => s.destroy());
                            server.close(() => done());
                        }),
                })
            )
        )
    );
}

module.exports = { startFakeFtpServer };
