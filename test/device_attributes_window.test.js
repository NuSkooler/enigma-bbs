'use strict';

//
//  Device attributes replies (DA, CTDA) count only while terminal detection
//  is going on: from the connection until the connect probes are done
//  (#1248).
//

const { strict: assert } = require('assert');

const CTERM_DA = '\x1b[=67;84;101;114;109;1;332c'; //  SyncTERM 1.332
const ICY_DA = '\x1b[=73;99;121;84;101;114;109;48;46;56c'; //  any other known one

describe('Device attributes window (#1248)', function () {
    //  heavy modules are required here rather than at load: some test files
    //  evict core modules from require.cache when they load
    let ClientModule;
    let ClientTerminal;
    let Events;
    let Connect;

    before(() => {
        ClientModule = require('../core/client.js');
        ClientTerminal = require('../core/client_term.js').ClientTerminal;
        Events = require('../core/events.js');
        Connect = require('../core/connect.js');
    });

    let client;
    let logged;

    beforeEach(() => {
        client = new ClientModule.Client();
        client.term = new ClientTerminal(null);
        logged = [];
        const log = level => (obj, msg) => logged.push({ level, obj, msg });
        client.log = {
            trace: log('trace'),
            debug: log('debug'),
            info: log('info'),
            warn: log('warn'),
            error: log('error'),
        };
    });

    afterEach(() => {
        Events.removeListener(
            Events.getSystemEvents().ThemeChanged,
            client.themeChangedListener
        );
    });

    const send = s => client.emit('data', Buffer.from(s));

    function keys() {
        const out = [];
        client.on('key press', (ch, key) => out.push({ ch, key }));
        return out;
    }

    it('takes a DA reply during detection (one that comes late too), ignores one after', function () {
        const k = keys();
        //  late: after other replies, while a probe still waits
        send('\x1b[3;1R\x1b[1;1R');
        send(CTERM_DA);
        assert.equal(client.term.termClient, 'cterm');
        assert.equal(client.term.ctermVersion, '1.332');

        client.endTerminalDetection();
        const before = {
            termClient: client.term.termClient,
            termClientVersion: client.term.termClientVersion,
            ctermVersion: client.term.ctermVersion,
        };
        //  a reply that would name another terminal
        assert.equal(client.getTermClient(ICY_DA.slice(3, -1)), 'icy_term');
        send(ICY_DA);
        send(ICY_DA);
        assert.deepEqual(
            {
                termClient: client.term.termClient,
                termClientVersion: client.term.termClientVersion,
                ctermVersion: client.term.ctermVersion,
            },
            before
        );
        assert.deepEqual(k, [], 'the reply never reaches a menu as keys');
        const ignored = logged.filter(l => /ignored/.test(l.msg));
        assert.equal(ignored.length, 1);
        assert.equal(ignored[0].level, 'debug');
    });

    it('ignores a CTDA reply after detection: capabilities stay as they were', function () {
        const reported = [];
        client.on('cterm device attributes', caps => reported.push(caps));
        send('\x1b[<0;1;2;3c');
        assert.equal(reported.length, 1);
        client.endTerminalDetection();
        send('\x1b[<0;1;2;3;5;6;7c');
        assert.deepEqual(client.term.termCapabilities.ctda, [1, 2, 3]);
        assert.equal(client.term.termCapabilities.fontSelect, false);
        assert.equal(reported.length, 1);
    });

    it('takes the first reply of each kind after detection if none came during it, once', function () {
        client.endTerminalDetection();
        send(CTERM_DA); //  a slow terminal's answer
        assert.equal(client.term.termClient, 'cterm');
        send(ICY_DA); //  a second one is not taken
        assert.equal(client.term.termClient, 'cterm');

        send('\x1b[<0;1;2;3c');
        assert.deepEqual(client.term.termCapabilities.ctda, [1, 2, 3]);
        send('\x1b[<0;1;2;3;5;6;7c');
        assert.deepEqual(client.term.termCapabilities.ctda, [1, 2, 3]);
    });

    it('a DA reply naming no terminal we know, during detection, still counts as the one', function () {
        const k = keys();
        const termClient = client.term.termClient;
        send('\x1b[?64;1;2;6;9;15;18;21;22c'); //  an xterm's
        assert.equal(client.term.termClient, termClient);
        client.endTerminalDetection();
        send(CTERM_DA);
        assert.equal(client.term.termClient, termClient, 'no late reply taken');
        assert.deepEqual(k, []);
    });

    //  the late window is timed on process.hrtime.bigint(): |fn| gets
    //  advance(ms) to move that clock on
    function withClock(fn) {
        const realHrtime = process.hrtime.bigint;
        let now = realHrtime();
        process.hrtime.bigint = () => now;
        try {
            fn(ms => {
                now += BigInt(ms) * 1000000n;
            });
        } finally {
            process.hrtime.bigint = realHrtime;
        }
    }

    it('takes a late first reply only shortly after detection', function () {
        withClock(advance => {
            client.endTerminalDetection();
            advance(10 * 1000 + 1);
            send(CTERM_DA);
            send('\x1b[<0;1;2;3c');
            assert.notEqual(client.term.termClient, 'cterm');
            assert.equal(client.term.termCapabilities.ctda, undefined);
        });
    });

    it('ending detection again does not reopen the late window', function () {
        withClock(advance => {
            client.endTerminalDetection();
            advance(10 * 1000 + 1);
            client.endTerminalDetection();
            send(CTERM_DA);
            assert.notEqual(client.term.termClient, 'cterm');
        });
    });

    it('a late reply naming no terminal we know closes the late window for DA', function () {
        withClock(advance => {
            const termClient = client.term.termClient;
            client.endTerminalDetection();
            advance(100);
            send('\x1b[?64;1;2c'); //  an xterm's, late
            advance(100);
            send(CTERM_DA);
            assert.equal(client.term.termClient, termClient);
        });
    });

    it('the late window does not follow the system clock', function () {
        const realNow = Date.now;
        try {
            withClock(advance => {
                client.endTerminalDetection();
                advance(100);
                Date.now = () => realNow() + 60 * 60 * 1000; //  set an hour on
                send(CTERM_DA);
                assert.equal(client.term.termClient, 'cterm');
            });
        } finally {
            Date.now = realNow;
        }
    });

    it('connectEntry() ends detection only after the probes, before the first menu', function (done) {
        this.timeout(3000);
        const events = [];
        const fake = {
            term: {
                emulation: {
                    probes: [
                        {
                            name: 'slow',
                            run(c, cb) {
                                setTimeout(() => {
                                    events.push('probe done');
                                    cb(null);
                                }, 20);
                            },
                        },
                    ],
                },
                rawWrite() {},
                write() {},
                pipeWrite() {},
            },
            endTerminalDetection() {
                events.push('end detection');
            },
            menuStack: {
                goto(name) {
                    events.push(`goto ${name}`);
                    assert.deepEqual(events, [
                        'probe done',
                        'end detection',
                        'goto firstMenu',
                    ]);
                    done();
                },
            },
        };
        Connect.connectEntry(fake, 'firstMenu');
    });
});
