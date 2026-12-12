'use strict';

const net = require('net');

//
//  Just enough of an FTP server for the client's tests: one user, files in
//  memory, passive mode only. PASV names a private address on purpose: the
//  client must connect to the control host instead.
//
//      const server = await startFakeFtpServer({ username, password, files });
//      server.port; server.files (name -> Buffer); server.commands; server.close()
//
//  |server.hooks[VERB](arg, { send, control, data })| plays a broken or
//  hostile server: it answers that command instead (|data| is the promise
//  of the last PASV's data socket). Set it on |server.hooks| at any time.
//
function startFakeFtpServer({ username = 'USER', password = 'secret', files = {} } = {}) {
    const state = {
        files: Object.assign({}, files),
        commands: [],
        sockets: new Set(),
        hooks: Object.create(null),
    };

    const server = net.createServer(control => {
        state.sockets.add(control);
        control.on('close', () => state.sockets.delete(control));
        control.on('error', () => null);
        let user = null;
        let loggedIn = false;
        let data = null; //  Promise of the data socket of the last PASV
        let buffer = '';
        const send = line => control.write(`${line}\r\n`);

        send('220-Fake FTP for tests');
        send('220 Ready');

        control.on('data', chunk => {
            buffer += chunk.toString('latin1');
            let nl;
            while (-1 !== (nl = buffer.indexOf('\n'))) {
                const line = buffer.slice(0, nl).replace(/\r$/, '');
                buffer = buffer.slice(nl + 1);
                handle(line);
            }
        });

        const handle = line => {
            const [verb, ...rest] = line.split(' ');
            const arg = rest.join(' ');
            state.commands.push('PASS' === verb.toUpperCase() ? 'PASS ****' : line);
            //  only a hook the test set: the verb comes off the wire
            const name = verb.toUpperCase();
            const hook = Object.prototype.hasOwnProperty.call(state.hooks, name)
                ? state.hooks[name]
                : null;
            if ('function' === typeof hook) {
                return hook(arg, { send, control, data });
            }
            switch (verb.toUpperCase()) {
                case 'USER':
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
                    const dataServer = net.createServer();
                    data = new Promise(resolve =>
                        dataServer.once('connection', socket => {
                            state.sockets.add(socket);
                            socket.on('close', () => state.sockets.delete(socket));
                            //  a client that drops a transfer resets it
                            socket.on('error', () => null);
                            dataServer.close();
                            resolve(socket);
                        })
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
                    return control.end();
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
