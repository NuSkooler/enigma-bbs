'use strict';

//
//  contentServers.nntp.maxLineLength: the longest line, in bytes and not
//  counting its CRLF, the NNTP server accepts from a client. A longer line
//  closes the connection, whether or not its line break has arrived yet.
//
//  The session also stops taking lines while its replies wait to be sent
//  (the client is not reading them) or many commands wait to run, and takes
//  them again once those are done.
//
//  These run a real NNTPServer on a loopback port and talk to it over a
//  socket, as a newsreader would.
//

const { strict: assert } = require('assert');
const net = require('net');

describe('NNTP input: line length, and reading while replies wait', function () {
    this.timeout(10000);

    const configModule = require('../core/config.js');
    const loggerModule = require('../core/logger.js');
    const NNTPPath = require.resolve('../core/servers/content/nntp.js');

    const cfg = {
        debug: { assertsEnabled: false },
        menus: { cls: false },
        general: { boardName: 'TestBoard' },
        contentServers: { nntp: {} },
    };

    const logCalls = [];
    let logHook = null; //  called on each log call, as it is made
    const log = {};
    for (const lvl of ['trace', 'debug', 'info', 'warn', 'error', 'fatal']) {
        log[lvl] = (obj, msg) => {
            logCalls.push({ lvl, obj, msg });
            if (logHook) {
                logHook(lvl, obj, msg);
            }
        };
    }
    log.child = () => log;

    let NNTPServer;
    let previousConfig;
    let previousLog;
    let previousModule;
    let servers = [];
    let sockets = [];

    //  anything thrown past the session would land here (mocha also fails
    //  a test on it; this makes the check explicit)
    const uncaught = [];
    const onUncaught = err => uncaught.push(err);

    before(function () {
        //  nntp.js captures Config and the logger when it is loaded
        previousConfig = configModule._pushTestConfig(cfg);
        previousLog = loggerModule.log;
        loggerModule.log = log;
        previousModule = require.cache[NNTPPath];
        delete require.cache[NNTPPath];
        NNTPServer = require(NNTPPath).NNTPServer;
        process.on('uncaughtException', onUncaught);
    });

    after(function () {
        process.removeListener('uncaughtException', onUncaught);
        if (previousModule) {
            require.cache[NNTPPath] = previousModule;
        } else {
            delete require.cache[NNTPPath];
        }
        loggerModule.log = previousLog;
        configModule._popTestConfig(previousConfig);
    });

    beforeEach(function () {
        logCalls.length = 0;
        delete cfg.contentServers.nntp.maxLineLength;
        delete cfg.contentServers.nntp.idleTimeoutSeconds;
        logHook = null;
    });

    afterEach(async function () {
        sockets.forEach(s => s.destroy());
        sockets = [];
        await Promise.all(servers.map(s => s.close()));
        servers = [];
    });

    const warnings = () => logCalls.filter(c => 'warn' === c.lvl);

    //  lets the close settle on both ends, then checks nothing was thrown
    async function assertNothingThrown() {
        await new Promise(res => setTimeout(res, 50));
        assert.deepEqual(uncaught, []);
    }

    //
    //  The stock session, recording the lines it acted on and each time its
    //  line reader was paused. |record.count| counts every line; the first
    //  1000 are kept in |record.lines|.
    //
    function recordingSession() {
        const record = { count: 0, lines: [], holds: 0, sessions: [] };
        const Base = require('nntp-server').Session;

        class RecordingSession extends Base {
            constructor(server, stream) {
                super(server, stream);
                record.sessions.push(this);
                const pause = this.lines.pause;
                this.lines.pause = (...args) => {
                    record.holds += 1;
                    return pause.apply(this.lines, args);
                };
            }

            parse(data) {
                record.count += 1;
                if (record.lines.length < 1000) {
                    record.lines.push(data);
                }
                return super.parse(data);
            }

            static create(server, stream) {
                return new RecordingSession(server, stream);
            }
        }

        return { RecordingSession, record };
    }

    //  XBIG: a command answering with |lines| lines of 100 bytes (about 3 MB
    //  by default), numbered by run
    function bigReply(lines = 30000) {
        const big = { runs: 0, lines };
        big.command = {
            head: 'XBIG',
            validate: /^XBIG$/i,
            run() {
                big.runs += 1;
                const reply = [`224 reply ${big.runs}`];
                for (let i = 0; i < lines; ++i) {
                    reply.push('x'.repeat(100));
                }
                reply.push('.');
                return reply;
            },
        };
        return big;
    }

    async function startServer(maxLineLength, session, commands) {
        if (undefined !== maxLineLength) {
            cfg.contentServers.nntp.maxLineLength = maxLineLength;
        }
        const options = { secure: false };
        if (session) {
            options.session = session;
        }
        if (commands) {
            options.commands = Object.assign(
                {},
                require('nntp-server').commands,
                commands
            );
        }
        const server = new NNTPServer(options, 'NNTP');
        await server.listen('nntp://127.0.0.1:0');
        servers.push(server);
        return server;
    }

    const sleep = ms => new Promise(res => setTimeout(res, ms));

    async function until(condition, ms, what) {
        const end = Date.now() + ms;
        while (!condition()) {
            if (Date.now() > end) {
                throw new Error(`timed out waiting for ${what}`);
            }
            await sleep(20);
        }
    }

    //  A newsreader-ish client: reads the server's replies line by line.
    function connect(server) {
        return new Promise((resolve, reject) => {
            const socket = net.connect(server.server.address().port, '127.0.0.1');
            sockets.push(socket);

            const client = {
                socket,
                lines: [],
                replyCount: 0, //  every reply line received
                keepLines: true, //  false: count reply lines only
                waiters: [],
                closed: false,
                error: null,
            };

            let buffer = '';
            const wake = () => {
                client.waiters = client.waiters.filter(w => !w());
            };

            socket.setEncoding('utf8');
            socket.on('data', data => {
                buffer += data;
                const parts = buffer.split('\r\n');
                buffer = parts.pop();
                client.replyCount += parts.length;
                if (client.keepLines) {
                    client.lines.push(...parts);
                }
                wake();
            });
            socket.on('error', err => {
                //  writing to a connection the server closed
                client.error = err;
            });
            socket.on('close', () => {
                client.closed = true;
                wake();
            });

            //  waits for the next reply line matching |re|
            client.expect = re =>
                new Promise((res, rej) => {
                    const check = () => {
                        const i = client.lines.findIndex(l => re.test(l));
                        if (i !== -1) {
                            const line = client.lines[i];
                            client.lines.splice(0, i + 1);
                            res(line);
                            return true;
                        }
                        if (client.closed) {
                            rej(new Error(`connection closed waiting for ${re}`));
                            return true;
                        }
                        return false;
                    };
                    if (!check()) {
                        client.waiters.push(check);
                    }
                });

            //  waits for |count| more reply lines matching |re|
            client.expectCount = async (re, count) => {
                for (let i = 0; i < count; ++i) {
                    await client.expect(re);
                }
            };

            client.whenClosed = () =>
                new Promise(res => {
                    const check = () => {
                        if (client.closed) {
                            res();
                            return true;
                        }
                        return false;
                    };
                    if (!check()) {
                        client.waiters.push(check);
                    }
                });

            socket.once('connect', () => {
                client.expect(/^201 /).then(() => resolve(client), reject);
            });
            socket.once('error', reject);
        });
    }

    describe('a line longer than the limit', function () {
        it('closes the connection when no line break arrives', async function () {
            const server = await startServer(1024);
            const client = await connect(server);

            client.socket.write('A'.repeat(1025));
            await client.whenClosed();
            await assertNothingThrown();

            const warned = warnings();
            assert.equal(warned.length, 1);
            assert.equal(warned[0].obj.ip, '127.0.0.1');
            assert.equal(warned[0].obj.maxLineLength, 1024);
        });

        it('closes the connection when the line arrives in many pieces, and warns once', async function () {
            const server = await startServer(4096);
            const client = await connect(server);

            //  keep sending well past the limit; the server stops reading
            for (let i = 0; i < 64 && !client.closed; ++i) {
                client.socket.write('B'.repeat(256));
                await new Promise(res => setImmediate(res));
            }
            await client.whenClosed();
            await assertNothingThrown();

            assert.equal(warnings().length, 1);
        });

        it('acts on neither a whole line longer than the limit nor what follows it', async function () {
            const { RecordingSession, record } = recordingSession();
            const server = await startServer(1024, RecordingSession);
            const client = await connect(server);

            client.socket.write('DATE\r\n');
            await client.expect(/^111 /);

            //  one write: the long line and a command after it
            client.socket.write(`${'C'.repeat(1025)}\r\nDATE\r\n`);
            await client.whenClosed();
            await assertNothingThrown();

            assert.deepEqual(record.lines, ['DATE']);
            assert.equal(warnings().length, 1);
            assert.equal(client.lines.length, 0, 'nothing more was answered');
        });

        it('uses 16 KiB when maxLineLength is not set', async function () {
            const server = await startServer();
            assert.equal(server.maxLineLength, 16384);
            const client = await connect(server);

            client.socket.write('D'.repeat(16385));
            await client.whenClosed();
            await assertNothingThrown();

            assert.equal(warnings().length, 1);
            assert.equal(warnings()[0].obj.maxLineLength, 16384);
        });
    });

    describe('lines within the limit', function () {
        it('answers a line of exactly the limit, its CRLF split over two writes', async function () {
            const server = await startServer(1024);
            const client = await connect(server);

            client.socket.write(`${'E'.repeat(1024)}\r`);
            await new Promise(res => setTimeout(res, 50));
            client.socket.write('\n');
            await client.expect(/^500 /);

            client.socket.write('DATE\r\n');
            await client.expect(/^111 /);

            assert.equal(client.closed, false);
            assert.deepEqual(warnings(), []);
        });

        it('answers a line just under the default limit', async function () {
            const server = await startServer();
            const client = await connect(server);

            client.socket.write(`${'F'.repeat(16383)}\r\n`);
            await client.expect(/^500 /);

            client.socket.write('DATE\r\n');
            await client.expect(/^111 /);

            assert.deepEqual(warnings(), []);
        });

        it('runs a normal session, many ordinary lines far past the limit in all', async function () {
            const server = await startServer(1024);
            const client = await connect(server);

            client.socket.write('CAPABILITIES\r\n');
            await client.expect(/^101 /);
            await client.expect(/^\.$/);

            //  an article's worth of ordinary lines, sent at once: the
            //  stock session answers each as an unknown command
            const article = [
                'From: someone@example.com',
                'Newsgroups: test.group',
                'Subject: a test',
                '',
            ];
            for (let i = 0; i < 400; ++i) {
                article.push(
                    `line ${i} of an ordinary article body, about seventy bytes long.`
                );
            }
            article.push('.');
            client.socket.write(article.map(l => `${l}\r\n`).join(''));
            await client.expectCount(/^500 /, article.length);

            client.socket.write('DATE\r\n');
            await client.expect(/^111 /);

            client.socket.write('QUIT\r\n');
            await client.expect(/^205 /);
            await client.whenClosed();

            assert.deepEqual(warnings(), []);
        });
    });

    describe('replies waiting to be sent', function () {
        it('stops taking lines while the client does not read, and takes them again once it does', async function () {
            this.timeout(30000);

            const { RecordingSession, record } = recordingSession();
            const server = await startServer(undefined, RecordingSession);
            const client = await connect(server);
            client.keepLines = false;
            client.replyCount = 0;

            //  half a million empty lines, each answered with a 500; the
            //  client reads none of the answers for now
            const total = 512 * 1024;
            client.socket.pause();
            client.socket.write(Buffer.alloc(total, 0x0a));

            await sleep(500);
            const taken = record.count;
            await sleep(300);
            assert.equal(record.count, taken, 'lines are still being taken');
            assert.ok(taken < total, `took ${taken} of ${total} lines`);
            assert.ok(record.holds > 0);

            client.socket.resume();
            await until(() => client.replyCount >= total, 25000, 'every reply');

            assert.equal(record.count, total);
            assert.equal(client.replyCount, total);
            assert.equal(client.closed, false);

            client.keepLines = true;
            client.socket.write('DATE\r\n');
            await client.expect(/^111 /);
            assert.deepEqual(warnings(), []);
            await assertNothingThrown();
        });

        it('runs no more commands while a large reply waits for the client, and answers all, in order, once it reads', async function () {
            this.timeout(30000);

            const big = bigReply();
            const { RecordingSession, record } = recordingSession();
            const server = await startServer(undefined, RecordingSession, {
                XBIG: big.command,
            });
            const client = await connect(server);
            client.keepLines = false;

            //  status lines only; the bodies are counted
            const statuses = [];
            let bodyLines = 0;
            let partial = '';
            client.socket.on('data', data => {
                partial += data;
                const parts = partial.split('\r\n');
                partial = parts.pop();
                for (const line of parts) {
                    if (/^\d{3} /.test(line)) {
                        statuses.push(line);
                    } else if (line !== '.') {
                        bodyLines += 1;
                    }
                }
            });

            const count = 20;
            client.socket.pause();
            client.socket.write('XBIG\r\n'.repeat(count));

            await sleep(500);
            const ran = big.runs;
            await sleep(300);
            assert.equal(big.runs, ran, 'commands are still being run');
            assert.ok(ran >= 1 && ran <= 2, `${ran} commands ran`);
            assert.equal(record.count, count, 'every line was taken');

            client.socket.resume();
            await until(() => statuses.length >= count, 25000, 'every reply');
            await until(() => bodyLines >= count * 30000, 5000, 'every reply body');

            assert.deepEqual(
                statuses,
                Array.from({ length: count }, (_, i) => `224 reply ${i + 1}`)
            );
            assert.equal(bodyLines, count * 30000);
            assert.equal(big.runs, count);
            assert.equal(client.closed, false);
            assert.deepEqual(warnings(), []);
        });

        it('answers a few hundred pipelined commands, in order, to a client reading slowly', async function () {
            const { RecordingSession, record } = recordingSession();
            const server = await startServer(undefined, RecordingSession);
            const client = await connect(server);

            //  reads a little, then waits, then reads again
            client.socket.on('data', () => {
                client.socket.pause();
                setTimeout(() => client.socket.resume(), 2);
            });

            const commands = ['DATE', 'HELP', 'CAPABILITIES'];
            const expected = { DATE: /^111 /, HELP: /^100 /, CAPABILITIES: /^101 / };
            const sent = [];
            for (let i = 0; i < 300; ++i) {
                sent.push(commands[i % commands.length]);
            }
            client.socket.write(sent.map(c => `${c}\r\n`).join(''));

            for (const command of sent) {
                const status = await client.expect(/^\d{3} /);
                assert.match(status, expected[command]);
            }

            assert.equal(record.count, sent.length);
            //  more commands arrived at once than are queued: reading was held
            assert.ok(record.holds > 0);
            assert.equal(client.closed, false);
            assert.deepEqual(warnings(), []);
        });
    });

    describe('idle connections', function () {
        //  short enough for a test; the configured value is at least 180
        const IdleSeconds = 0.3;

        const infos = () => logCalls.filter(c => 'info' === c.lvl && /idle/.test(c.msg));

        async function idleServer(seconds = IdleSeconds, replyLines = undefined) {
            const big = bigReply(replyLines);
            const { RecordingSession, record } = recordingSession();
            const server = await startServer(undefined, RecordingSession, {
                XBIG: big.command,
            });
            server.idleTimeoutSeconds = seconds;
            return { server, record };
        }

        it('closes a connection where the client sends nothing', async function () {
            const { server } = await idleServer();
            const client = await connect(server);
            const start = Date.now();

            await client.whenClosed();
            const elapsed = Date.now() - start;
            assert.ok(elapsed >= 250 && elapsed < 2000, `closed after ${elapsed} ms`);

            await assertNothingThrown();
            assert.equal(infos().length, 1);
            assert.equal(infos()[0].obj.ip, '127.0.0.1');
            assert.equal(infos()[0].obj.idleTimeoutSeconds, IdleSeconds);
        });

        it('keeps a connection where the client sends a command now and then', async function () {
            const { server } = await idleServer();
            const client = await connect(server);

            for (let i = 0; i < 8; ++i) {
                await sleep(150);
                client.socket.write('DATE\r\n');
                await client.expect(/^111 /);
            }
            assert.equal(client.closed, false);
            assert.deepEqual(infos(), []);

            //  then quiet: closed
            await client.whenClosed();
            assert.equal(infos().length, 1);
        });

        it('keeps a connection where the client reads a long reply slowly', async function () {
            //  15 MB: more than the kernel buffers on both ends take in, so
            //  the server is still sending long after the timeout.
            //  "Progress" is a write to the connection completing, and TCP
            //  flow control can hold one back for a few hundred ms even
            //  while the client reads, so this one uses a whole second.
            const replyLines = 150000;
            const seconds = 1;
            const { server, record } = await idleServer(seconds, replyLines);
            const client = await connect(server);
            client.keepLines = false;

            //  Those buffers do take in the last few MB of the reply long
            //  before this client reads them, and the server is then rightly
            //  idle. So: the connection may be closed only once the whole
            //  reply has been handed to it.
            const replyBytes =
                '224 reply 1\r\n'.length + replyLines * 102 + '.\r\n'.length;
            let closedEarly = null;
            logHook = (lvl, obj, msg) => {
                if ('info' === lvl && /idle/.test(msg)) {
                    const socket = record.sessions[0].in_stream;
                    const greeting = '201 Server ready - No posting allowed\r\n'.length;
                    if (
                        socket.writableLength > 0 ||
                        socket.bytesWritten < greeting + replyBytes
                    ) {
                        closedEarly = {
                            bytesWritten: socket.bytesWritten,
                            writableLength: socket.writableLength,
                        };
                    }
                }
            };

            let received = 0;
            let tail = '';
            client.socket.on('data', data => {
                received += data.length;
                tail = (tail + data).slice(-5);

                //  reads a little, then waits for less than the timeout
                client.socket.pause();
                setTimeout(() => client.socket.resume(), 10);
            });
            const done = () => tail.endsWith('\r\n.\r\n');

            const start = Date.now();
            client.socket.write('XBIG\r\n');
            await until(() => done() || client.closed, 25000, 'the whole reply');
            const elapsed = Date.now() - start;

            assert.equal(done(), true, `closed after ${received} bytes`);
            assert.equal(closedEarly, null, JSON.stringify(closedEarly));
            assert.ok(elapsed > 2 * seconds * 1000, `read in ${elapsed} ms`);
        });

        it('closes a connection where a reply waits and the client sends but does not read', async function () {
            const { server, record } = await idleServer();
            const client = await connect(server);

            //  a long reply waiting, not read; a command now and then
            client.socket.pause();
            client.socket.write('XBIG\r\n');
            const timer = setInterval(() => {
                if (!client.socket.destroyed) {
                    client.socket.write('DATE\r\n');
                }
            }, 100);

            try {
                const socket = () => record.sessions[0].in_stream;
                await until(() => socket().destroyed, 5000, 'the connection closed');
            } finally {
                clearInterval(timer);
            }

            await assertNothingThrown();
            assert.equal(infos().length, 1);
            assert.equal(infos()[0].obj.replyWaiting, true);
        });

        it('closes a connection where the client has stopped sending and does not read', async function () {
            const { server, record } = await idleServer();
            const client = await connect(server);

            //  a long reply waiting, then the client's half of the
            //  connection closed, and nothing read
            client.socket.pause();
            client.socket.end('XBIG\r\n');

            const socket = () => record.sessions[0].in_stream;
            await until(() => socket().destroyed, 5000, 'the connection closed');
            await assertNothingThrown();
            //  Windows may close such a connection itself, before the server's check
            if ('win32' !== process.platform) {
                assert.equal(infos().length, 1);
            }
        });

        it('lets go of closed connections at the next check, with one timer per server', async function () {
            //  long enough that the one connection kept open meanwhile stays
            const { server, record } = await idleServer(5);
            const kept = await connect(server);

            //  open and close a few hundred connections, each once it has its session
            const count = 300;
            for (let i = 0; i < count;) {
                const batch = [];
                for (let j = 0; j < 50; ++j, ++i) {
                    batch.push(
                        new Promise(resolve => {
                            const socket = net.connect(
                                server.server.address().port,
                                '127.0.0.1'
                            );
                            socket.on('error', () => {});
                            socket.once('data', () => socket.destroy());
                            socket.once('close', resolve);
                        })
                    );
                }
                await Promise.all(batch);
            }
            assert.equal(record.sessions.length, count + 1);
            //  the server's one sweep, which does not keep the process up
            assert.ok(server.idleSweep);
            assert.equal(server.idleSweep.hasRef(), false);

            //  one check later (every 1.25 s here), only the open one is held
            await sleep(1500);
            assert.equal(server.idleConnections.size, 1);

            kept.socket.destroy();
            await sleep(1500);
            assert.equal(server.idleConnections.size, 0);
            assert.equal(server.idleSweep, null, 'the sweep stops with nothing to watch');
            assert.deepEqual(infos(), []);
        });

        it('does not count a change of the system clock as idle time', async function () {
            const { server } = await idleServer(1);
            const client = await connect(server);
            await sleep(300); //  a check after the greeting was sent

            const realNow = Date.now;
            Date.now = () => realNow() + 24 * 60 * 60 * 1000; //  a day ahead
            try {
                await sleep(500);
            } finally {
                Date.now = realNow;
            }

            assert.equal(client.closed, false);
            assert.deepEqual(infos(), []);
        });

        it('still closes idle connections after the server stops listening', async function () {
            const { server } = await idleServer();
            const client = await connect(server);

            //  resolves once the open connections have closed
            const closed = server.close();
            await client.whenClosed();
            await closed;
            assert.equal(infos().length, 1);
            assert.equal(server.idleConnections.size, 0);
        });

        it('closes an idle connection even when logging it fails', async function () {
            const { server, record } = await idleServer();
            await connect(server);

            //  sweep by hand, with a log that throws (one sweep first
            //  notes the greeting sent)
            server._stopIdleSweep();
            server._sweepIdleConnections();
            await sleep(IdleSeconds * 1000 + 50);
            server.log = Object.assign({}, server.log, {
                info() {
                    throw new Error('log sink failed');
                },
            });
            assert.throws(() => server._sweepIdleConnections(), /log sink failed/);
            assert.equal(record.sessions[0].in_stream.destroyed, true);
        });

        it('never closes an idle connection when the timeout is 0', async function () {
            const { server } = await idleServer(0);
            const client = await connect(server);

            await sleep(1000);
            assert.equal(client.closed, false);
            assert.deepEqual(infos(), []);
        });
    });

    describe('posting', function () {
        let nntp;
        let origImport;
        let imported;

        let PostingSession;

        before(function () {
            nntp = require(NNTPPath);
            origImport = nntp.NNTPServer._importMessage;

            //  the POST session, logged in
            PostingSession = class extends nntp.ProxySession {
                constructor(server, stream) {
                    super(server, stream);
                    this.authenticated = true;
                    this.authUser = { username: 'poster' };
                }

                static create(server, stream) {
                    return new PostingSession(server, stream);
                }
            };
        });

        after(function () {
            nntp.NNTPServer._importMessage = origImport;
        });

        beforeEach(function () {
            imported = [];
            //  stored after a moment, as the database would
            nntp.NNTPServer._importMessage = (session, lines, cb) => {
                imported.push(lines);
                setTimeout(() => cb(null), 20);
            };
        });

        async function postingServer() {
            const server = new NNTPServer(
                {
                    secure: false,
                    session: PostingSession,
                    commands: Object.assign({}, require('nntp-server').commands, {
                        POST: nntp.PostCommand,
                    }),
                },
                'NNTP'
            );
            await server.listen('nntp://127.0.0.1:0');
            servers.push(server);
            return server;
        }

        const article = bodyLines => [
            'From: poster@example.com',
            'Newsgroups: test.group',
            'Subject: a test',
            '',
            ...Array.from({ length: bodyLines }, (_, i) => `body line ${i}`),
            '.',
        ];

        it('takes pipelined commands, an article and the commands after it, and stores the article once', async function () {
            const server = await postingServer();
            const client = await connect(server);

            client.socket.write('DATE\r\n'.repeat(100) + 'POST\r\n');
            await client.expectCount(/^111 /, 100);
            await client.expect(/^340 /);

            client.socket.write(
                [...article(200), 'DATE', 'DATE', 'QUIT'].map(l => `${l}\r\n`).join('')
            );
            await client.expect(/^240 /);
            await client.expectCount(/^111 /, 2);
            await client.expect(/^205 /);

            assert.equal(imported.length, 1);
            assert.deepEqual(warnings(), []);
        });

        it('answers 441 to an article longer than maxArticleLength, and goes on', async function () {
            cfg.contentServers.nntp.maxArticleLength = 16384;
            try {
                const server = await postingServer();
                const client = await connect(server);

                client.socket.write('POST\r\n');
                await client.expect(/^340 /);
                client.socket.write(
                    article(2000)
                        .map(l => `${l}\r\n`)
                        .join('')
                );
                await client.expect(/^441 /);

                client.socket.write('DATE\r\n');
                await client.expect(/^111 /);
                assert.equal(imported.length, 0);
                assert.equal(client.closed, false);
            } finally {
                delete cfg.contentServers.nntp.maxArticleLength;
            }
        });
    });

    describe('NNTPS connections that do not complete the TLS handshake', function () {
        //  No certificate: no handshake can complete, which is all these need.
        async function tlsServer(tlsOptions) {
            const server = new NNTPServer({ secure: true, tls: tlsOptions }, 'NNTPS');
            await server.listen('nntps://127.0.0.1:0');
            servers.push(server);
            return server;
        }

        function rawConnect(server) {
            const socket = net.connect(server.server.address().port, '127.0.0.1');
            sockets.push(socket);
            socket.on('error', () => {});
            socket.resume();
            return new Promise(resolve => {
                const start = Date.now();
                socket.on('close', () => resolve(Date.now() - start));
            });
        }

        it('gives the handshake 30 seconds unless told otherwise', async function () {
            assert.equal((await tlsServer({})).options.tls.handshakeTimeout, 30000);
            assert.equal(
                (await tlsServer({ handshakeTimeout: 5000 })).options.tls
                    .handshakeTimeout,
                5000
            );
        });

        it('closes a connection that sends nothing once the handshake times out', async function () {
            const server = await tlsServer({ handshakeTimeout: 300 });
            const elapsed = await rawConnect(server);
            assert.ok(elapsed >= 250 && elapsed < 3000, `closed after ${elapsed} ms`);
            await assertNothingThrown();
        });

        it('closes a connection that sends something other than TLS', async function () {
            const server = await tlsServer({ handshakeTimeout: 5000 });
            const closed = rawConnect(server);
            sockets[sockets.length - 1].write('DATE\r\n');
            const elapsed = await closed;
            assert.ok(elapsed < 3000, `closed after ${elapsed} ms`);
            await assertNothingThrown();
        });
    });

    describe('contentServers.nntp.idleTimeoutSeconds', function () {
        it('is used as configured', async function () {
            cfg.contentServers.nntp.idleTimeoutSeconds = 900;
            assert.equal((await startServer()).idleTimeoutSeconds, 900);
            cfg.contentServers.nntp.idleTimeoutSeconds = 180;
            assert.equal((await startServer()).idleTimeoutSeconds, 180);
            cfg.contentServers.nntp.idleTimeoutSeconds = 0;
            assert.equal((await startServer()).idleTimeoutSeconds, 0);
            assert.deepEqual(warnings(), []);
        });

        it('is 600 when not set', async function () {
            assert.equal((await startServer()).idleTimeoutSeconds, 600);
            assert.deepEqual(warnings(), []);
        });

        it('is lowered to 2147483 (the longest timer Node keeps), with a warning, above that', async function () {
            cfg.contentServers.nntp.idleTimeoutSeconds = 2147483;
            assert.equal((await startServer()).idleTimeoutSeconds, 2147483);
            assert.deepEqual(warnings(), []);

            cfg.contentServers.nntp.idleTimeoutSeconds = 2147484;
            assert.equal((await startServer()).idleTimeoutSeconds, 2147483);
            assert.equal(warnings().length, 1);
            assert.match(warnings()[0].msg, /idleTimeoutSeconds/);
        });

        for (const value of [179, 1, -1]) {
            it(`is raised to 180, with a warning, for ${value}`, async function () {
                cfg.contentServers.nntp.idleTimeoutSeconds = value;
                assert.equal((await startServer()).idleTimeoutSeconds, 180);
                assert.equal(warnings().length, 1);
                assert.match(warnings()[0].msg, /idleTimeoutSeconds/);
            });
        }

        for (const value of ['600', null, NaN, Infinity, false]) {
            it(`falls back to 600, with a warning, for ${String(value)} (${typeof value})`, async function () {
                cfg.contentServers.nntp.idleTimeoutSeconds = value;
                assert.equal((await startServer()).idleTimeoutSeconds, 600);
                assert.equal(warnings().length, 1);
                assert.match(warnings()[0].msg, /idleTimeoutSeconds/);
            });
        }
    });

    describe('contentServers.nntp.maxLineLength', function () {
        it('is used as configured', async function () {
            assert.equal((await startServer(2048)).maxLineLength, 2048);
            assert.equal((await startServer(1024)).maxLineLength, 1024);
            assert.equal((await startServer(65536)).maxLineLength, 65536);
            assert.equal((await startServer(4096.5)).maxLineLength, 4096);
            assert.deepEqual(warnings(), []);
        });

        for (const value of [1023, 0, -1]) {
            it(`is raised to 1024, with a warning, for ${String(value)}`, async function () {
                const server = await startServer(value);
                assert.equal(server.maxLineLength, 1024);
                const warned = warnings();
                assert.equal(warned.length, 1);
                assert.match(warned[0].msg, /maxLineLength/);
            });
        }

        for (const value of ['65536', 'big', null, NaN, Infinity, -Infinity, true]) {
            it(`falls back to 16 KiB, with a warning, for ${String(value)} (${typeof value})`, async function () {
                const server = await startServer(value);
                assert.equal(server.maxLineLength, 16384);
                const warned = warnings();
                assert.equal(warned.length, 1);
                assert.match(warned[0].msg, /maxLineLength/);
            });
        }
    });
});
