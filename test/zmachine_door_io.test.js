'use strict';

//
//  The Z-Machine door's terminal I/O (#1391): what reaches the wire for game
//  output, and what reaches the VM for what the caller types. Each session
//  here has a real ClientTerminal and emulation (ANSI CP437, ANSI UTF-8,
//  PETSCII, ATASCII, ANSI + RIP). Except for the echo regression, the worker
//  is faked, as in zmachine_door.test.js.
//
//  'today' pins behaviour that existed before #1391 and must not change.
//
const { strict: assert } = require('assert');
const { EventEmitter, on } = require('events');
const os = require('os');
const fs = require('fs');
const path = require('path');

const ZMachineDoorModule = require('../core/zmachine_door/zmachine_door.js').getModule;
const DoorUtil = require('../core/door_util.js');
const Events = require('../core/events.js');
const { ClientTerminal } = require('../core/client_term.js');
const { selectClientEmulation, attachRipLayer } = require('../core/term/select.js');

const ClientDisconnected = Events.getSystemEvents().ClientDisconnected;

const ESC = '\x1b';

const quietLog = () => {
    const at = () => () => {};
    return {
        trace: at(),
        debug: at(),
        info: at(),
        warn: at(),
        error: at(),
        fatal: at(),
        child() {
            return this;
        },
    };
};

//  The socket: bytes written to it are kept; 'data' on it is the caller typing
function makeSocket() {
    const socket = new EventEmitter();
    socket.writable = true;
    socket.written = [];
    socket.write = (data, cb) => {
        socket.written.push(Buffer.from(data));
        if (cb) {
            cb(null);
        }
        return true;
    };
    return socket;
}

let sessionSeq = 0;

//  |kind|: 'cp437', 'utf8', 'petscii', 'atascii' or 'rip' (ANSI CP437 + RIP)
function ioClient(kind, { rows = 25 } = {}) {
    const socket = makeSocket();
    const term = new ClientTerminal(socket);
    const client = new EventEmitter();
    client.term = term;
    client.log = quietLog();
    client.session = { uniqueId: `zm-io-session-${sessionSeq++}` };
    client.node = 1;
    client.user = { getProperty: () => undefined };
    client.menuStack = { prev: () => {} };
    client.socket = socket;

    if ('petscii' === kind || 'atascii' === kind) {
        selectClientEmulation(client, {
            firstMenu: 'telnetConnected',
            listener: { name: kind, emulation: kind },
        });
        term.termWidth = 40;
        term.termHeight = rows;
        term.emulation.probes.forEach(probe => probe.run(client, () => {}));
    } else {
        term.outputEncoding = 'utf8' === kind ? 'utf8' : 'cp437';
        term.termWidth = 80;
        term.termHeight = rows;
        if ('rip' === kind) {
            attachRipLayer(client, { source: 'termType' });
        }
    }
    return client;
}

//  terminate() gives 'exit' (code 1), as a real worker does
class FakeWorker extends EventEmitter {
    constructor(workerData) {
        super();
        this.workerData = workerData;
        this.posted = [];
        this.exited = false;
    }
    postMessage(msg) {
        this.posted.push(msg);
    }
    terminate() {
        if (!this.exited) {
            this.exited = true;
            setImmediate(() => this.emit('exit', 1));
        }
        return Promise.resolve(1);
    }
}

describe('zmachine_door terminal I/O', () => {
    let tmpDir;
    let game;
    let doorSeq = 0;
    let savedTrackEnd;
    let running;

    before(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zm_io_test_'));
        game = path.join(tmpDir, 'game.z5');
        const header = Buffer.alloc(64);
        header[0] = 5;
        fs.writeFileSync(game, header);
    });

    after(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    beforeEach(() => {
        running = [];
        savedTrackEnd = DoorUtil.trackDoorRunEnd;
        DoorUtil.trackDoorRunEnd = () => {};
    });

    afterEach(() => {
        //  a hangup ends each run: no spinner timer or listener is left behind
        running.forEach(m => {
            m.client.term.output = null;
            Events.emit(ClientDisconnected, { client: m.client });
        });
        DoorUtil.trackDoorRunEnd = savedTrackEnd;
    });

    //  The door, started for |client|; the socket is cleared of what the door
    //  wrote before the game said anything (the loading spinner)
    function startDoor(client, { name, keepStart = false, story } = {}) {
        const m = new ZMachineDoorModule({
            menuConfig: {
                config: { name: name || `zmio${doorSeq++}`, game_path: story || game },
            },
            client,
        });
        m.prevMenu = () => {};
        m.pausePrompt = cb => cb();
        const newWorker = m._newWorker.bind(m);
        m._newWorker = workerData => {
            m.worker = story ? newWorker(workerData) : new FakeWorker(workerData);
            return m.worker;
        };
        m.initSequence();
        assert.ok(m.worker, 'worker started');
        running.push(m);
        if (!keepStart) {
            client.socket.written.length = 0;
        }
        return m;
    }

    const wire = client => Buffer.concat(client.socket.written);
    const clearWire = client => {
        client.socket.written.length = 0;
    };
    const output = (m, data) => m.worker.emit('message', { type: 'output', data });
    const type = (client, bytes) =>
        client.term.output.emit(
            'data',
            Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'latin1')
        );
    const inputMode = (m, mode) => m.worker.emit('message', { type: 'input_mode', mode });

    //  the first output erases the spinner line
    const SPINNER_ERASE = `\r${ESC}[K`;

    describe('today: output', () => {
        const TEXT = `West of House\nYou are standing in an open field.\n${ESC}[1m>${ESC}[0m `;
        const TEXT_CRLF = TEXT.replace(/\n/g, '\r\n');

        for (const kind of ['cp437', 'utf8', 'rip']) {
            it(`ASCII and SGR on an ANSI ${kind} session: as sent, LF made CRLF`, () => {
                const client = ioClient(kind);
                const m = startDoor(client);
                output(m, TEXT);
                assert.equal(wire(client).toString('latin1'), SPINNER_ERASE + TEXT_CRLF);
            });
        }

        it('a CRLF the game sent already is not doubled', () => {
            const client = ioClient('cp437');
            const m = startDoor(client);
            output(m, 'one\r\ntwo\n');
            assert.equal(
                wire(client).toString('latin1'),
                SPINNER_ERASE + 'one\r\ntwo\r\n'
            );
        });

        it('non-ASCII text on a UTF-8 session is UTF-8', () => {
            const client = ioClient('utf8');
            const m = startDoor(client);
            output(m, 'Hölle – “Küche” ✓ 🐉\n');
            assert.equal(
                wire(client).toString('hex'),
                Buffer.from(SPINNER_ERASE + 'Hölle – “Küche” ✓ 🐉\r\n', 'utf8').toString(
                    'hex'
                )
            );
        });

        it('ASCII, SGR and non-ASCII on a PETSCII session', () => {
            const client = ioClient('petscii');
            const m = startDoor(client);
            output(m, TEXT);
            output(m, '\nHölle\n');
            assert.equal(
                wire(client).toString('hex'),
                PETSCII_EXPECTED,
                wire(client).toString('hex')
            );
        });

        it('ASCII, SGR and non-ASCII on an ATASCII session', () => {
            const client = ioClient('atascii');
            const m = startDoor(client);
            output(m, TEXT);
            output(m, '\nHölle\n');
            assert.equal(
                wire(client).toString('hex'),
                ATASCII_EXPECTED,
                wire(client).toString('hex')
            );
        });

        it('a RIP session: game text goes through the RIP output filter', () => {
            const client = ioClient('rip');
            const m = startDoor(client);
            //  '!|' at a line start is a RIP command; the filter breaks it (NUL)
            output(m, 'x\n!|L00001111\n');
            assert.equal(
                wire(client).toString('latin1'),
                SPINNER_ERASE + 'x\r\n!\x00|L00001111\r\n'
            );
        });

        it('the spinner: a clear screen, then the loading line, then frames', async () => {
            const client = ioClient('cp437');
            startDoor(client, { name: 'Zork', keepStart: true });
            await new Promise(resolve => setTimeout(resolve, 170));
            assert.equal(
                wire(client).toString('latin1'),
                `${ESC}[0m${ESC}[2J${ESC}[H` +
                    '  Loading Zork... |' +
                    '\r  Loading Zork... /'
            );
        });

        it('MORE: a pause after a page, released by any key, which is not passed on', () => {
            const client = ioClient('utf8', { rows: 12 }); //  10 rows a page
            const m = startDoor(client);
            const lines = [];
            for (let i = 1; i <= 13; i++) {
                lines.push(`line ${i}\n`);
            }
            output(m, lines.join(''));
            const page = lines
                .slice(0, 10)
                .map(l => l.replace(/\n/g, '\r\n'))
                .join('');
            const MORE = `\r\n${ESC}[7m  -- More --  Press any key to continue  ${ESC}[0m`;
            assert.equal(wire(client).toString('latin1'), SPINNER_ERASE + page + MORE);

            clearWire(client);
            type(client, 'x');
            const CLEAR_MORE = `\r${ESC}[K${ESC}[1A${ESC}[K`;
            assert.equal(
                wire(client).toString('latin1'),
                CLEAR_MORE + 'line 11\r\nline 12\r\nline 13\r\n'
            );
            assert.deepEqual(m.worker.posted, [], 'the key is not passed on');
        });
    });

    it('echoes a command only while typing, even when the game prints it too (#1397)', async () => {
        //  A small V5 story for the real worker. Print the actual input buffer
        //  in cyan, then read and print a single key.
        const story = path.join(tmpDir, 'echo.z5');
        const data = Buffer.alloc(1024);
        const start = 0x300;
        data[0] = 5;
        data.writeUInt16BE(start, 0x04); //  high memory
        data.writeUInt16BE(start, 0x06); //  initial PC
        data.writeUInt16BE(0x280, 0x08); //  empty dictionary
        data.writeUInt16BE(0x280, 0x0e); //  static memory
        data.writeUInt16BE(data.length / 4, 0x1a);
        data[0x40] = 32; //  input buffer capacity
        const code = [
            'e57f3e', //  print_char '>'
            'e45f400000', //  aread $40 0 -> sp
            '1b0800', //  set_colour cyan current
            'fe5f4204', //  print_table $42 4
            'bb', //  new_line
            'f67f0100', //  read_char 1 -> sp
            'e5bf00', //  print_char sp
            'e45f400000', //  aread $40 0 -> sp
            'ba', //  quit
        ];
        data.write(code.join(''), start, 'hex');
        fs.writeFileSync(story, data);

        const client = ioClient('utf8');
        client.term.termWidth = 4; //  "look" fits only if Enter reset the column
        const { worker } = startDoor(client, { story });
        const prompt = async mode => {
            for await (const [msg] of on(worker, 'message', { close: ['exit'] })) {
                if (msg.type === 'error') assert.fail(msg.message);
                if (msg.type === 'input_mode') {
                    assert.equal(msg.mode, mode);
                    return;
                }
            }
            assert.fail(`worker exited before ${mode} input`);
        };

        await prompt('line');
        clearWire(client);
        type(client, 'lox\bok');
        assert.equal(wire(client).toString(), 'lox\b \bok');
        clearWire(client);
        type(client, '\r');
        await prompt('char');
        assert.equal(wire(client).toString(), `\r\n${ESC}[36mlook\r\n`);
        clearWire(client);
        type(client, 'y');
        await prompt('line');
        assert.equal(wire(client).toString(), 'y');
    });

    describe('today: line input (ASCII)', () => {
        for (const kind of ['cp437', 'utf8']) {
            it(`${kind}: typed text is echoed and sent as a line on CR`, () => {
                const client = ioClient(kind);
                const m = startDoor(client);
                type(client, 'open ');
                type(client, 'mailbox');
                assert.equal(wire(client).toString('latin1'), 'open mailbox');
                assert.deepEqual(m.worker.posted, []);
                type(client, '\r');
                assert.equal(wire(client).toString('latin1'), 'open mailbox\r\n');
                assert.deepEqual(m.worker.posted, [
                    { type: 'input', data: 'open mailbox\n' },
                ]);
            });

            it(`${kind}: BS and DEL erase one character each: BS SP BS`, () => {
                const client = ioClient(kind);
                const m = startDoor(client);
                type(client, 'lokk\x08\x7fok\r');
                assert.equal(
                    wire(client).toString('latin1'),
                    'lokk\x08 \x08\x08 \x08ok\r\n'
                );
                assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'look\n' }]);
            });
        }

        it('backspace on an empty line does nothing', () => {
            const client = ioClient('cp437');
            const m = startDoor(client);
            type(client, '\x08\x7f');
            assert.equal(wire(client).length, 0);
            assert.deepEqual(m.worker.posted, []);
        });

        it('CR LF, CR NUL and a lone LF each end one line', () => {
            const client = ioClient('cp437');
            const m = startDoor(client);
            type(client, 'a\r\nb\r\x00c\n');
            assert.deepEqual(m.worker.posted, [
                { type: 'input', data: 'a\n' },
                { type: 'input', data: 'b\n' },
                { type: 'input', data: 'c\n' },
            ]);
            assert.equal(wire(client).toString('latin1'), 'a\r\nb\r\nc\r\n');
        });

        it('CR and LF in separate packets are two lines (as today)', () => {
            const client = ioClient('cp437');
            const m = startDoor(client);
            type(client, 'a\r');
            type(client, '\n');
            assert.deepEqual(m.worker.posted, [
                { type: 'input', data: 'a\n' },
                { type: 'input', data: '\n' },
            ]);
        });

        it('C0 control bytes other than BS, CR and LF are dropped', () => {
            const client = ioClient('utf8');
            const m = startDoor(client);
            type(client, 'a\x01\x07\x09\x00b\r');
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'ab\n' }]);
            assert.equal(wire(client).toString('latin1'), 'ab\r\n');
        });

        it('a key that releases MORE is not added to the line', () => {
            const client = ioClient('cp437', { rows: 12 });
            const m = startDoor(client);
            output(m, 'x\n'.repeat(11));
            type(client, 'q');
            type(client, 'n\r');
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'n\n' }]);
        });
    });

    describe('today: char input (ASCII)', () => {
        for (const kind of ['cp437', 'utf8']) {
            it(`${kind}: each key is sent alone, with no echo`, () => {
                const client = ioClient(kind);
                const m = startDoor(client);
                inputMode(m, 'char');
                type(client, 'y');
                type(client, ' 1');
                type(client, '\r');
                assert.deepEqual(m.worker.posted, [
                    { type: 'char_input', key: 'y' },
                    { type: 'char_input', key: ' ' },
                    { type: 'char_input', key: '1' },
                    { type: 'char_input', key: '\r' },
                ]);
                assert.equal(wire(client).length, 0, 'no echo');
            });
        }

        it('the LF of a CR LF is not sent; BS and DEL are', () => {
            const client = ioClient('cp437');
            const m = startDoor(client);
            inputMode(m, 'char');
            type(client, '\r\n\x08\x7f');
            assert.deepEqual(m.worker.posted, [
                { type: 'char_input', key: '\r' },
                { type: 'char_input', key: '\x08' },
                { type: 'char_input', key: '\x7f' },
            ]);
        });

        it('back to line mode: a fresh line', () => {
            const client = ioClient('cp437');
            const m = startDoor(client);
            type(client, 'ab');
            inputMode(m, 'char');
            inputMode(m, 'line');
            type(client, 'c\r');
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'c\n' }]);
        });
    });
    describe('output in the session encoding (#1391)', () => {
        it('CP437: umlauts are CP437 bytes, not UTF-8', () => {
            const client = ioClient('cp437');
            const m = startDoor(client);
            output(m, 'Hölle\nÄÖÜäöüß é\n');
            assert.equal(
                wire(client).toString('hex'),
                Buffer.concat([
                    Buffer.from(SPINNER_ERASE, 'latin1'),
                    Buffer.from([0x48, 0x94, 0x6c, 0x6c, 0x65, 0x0d, 0x0a]),
                    Buffer.from([0x8e, 0x99, 0x9a, 0x84, 0x94, 0x81, 0xe1, 0x20, 0x82]),
                    Buffer.from([0x0d, 0x0a]),
                ]).toString('hex')
            );
        });

        it('CP437: a character CP437 lacks is what the codec makes it ("?")', () => {
            const client = ioClient('cp437');
            const m = startDoor(client);
            output(m, '“Küche” – € 🐉\n');
            //  one '?' per UTF-16 unit: the dragon is two
            assert.equal(
                wire(client).toString('latin1'),
                SPINNER_ERASE + '?K\x81che? ? ? ??\r\n'
            );
        });

        it('CP437: text around the MORE prompt is CP437; the prompt and its clearing are as before', () => {
            const client = ioClient('cp437', { rows: 12 });
            const m = startDoor(client);
            output(m, 'ü\n'.repeat(11));
            const MORE = `\r\n${ESC}[7m  -- More --  Press any key to continue  ${ESC}[0m`;
            assert.ok(
                wire(client)
                    .toString('latin1')
                    .endsWith('\x81\r\n' + MORE),
                JSON.stringify(wire(client).toString('latin1'))
            );
            clearWire(client);
            type(client, ' ');
            assert.equal(
                wire(client).toString('latin1'),
                `\r${ESC}[K${ESC}[1A${ESC}[K` + '\x81\r\n'
            );
        });

        it('CP437: a non-ASCII door name in the spinner frames', async () => {
            const client = ioClient('cp437');
            startDoor(client, { name: 'Höhle', keepStart: true });
            await new Promise(resolve => setTimeout(resolve, 170));
            assert.ok(
                wire(client).toString('latin1').endsWith('\r  Loading H\x94hle... /'),
                JSON.stringify(wire(client).toString('latin1'))
            );
        });

        it('UTF-8: a non-ASCII door name in the spinner frames is UTF-8', async () => {
            const client = ioClient('utf8');
            startDoor(client, { name: 'Höhle', keepStart: true });
            await new Promise(resolve => setTimeout(resolve, 170));
            assert.ok(
                wire(client).toString('utf8').endsWith('\r  Loading Höhle... /'),
                JSON.stringify(wire(client).toString('utf8'))
            );
        });
    });
    describe('input in the session encoding (#1391)', () => {
        it('CP437: 0x81 is typed as "ü", echoed as 0x81', () => {
            const client = ioClient('cp437');
            const m = startDoor(client);
            type(client, Buffer.from([0x54, 0x81, 0x72, 0x0d]));
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'Tür\n' }]);
            assert.equal(wire(client).toString('hex'), '5481720d0a');
        });

        it('CP437: the high half decodes by the stock table', () => {
            const client = ioClient('cp437');
            const m = startDoor(client);
            //  ö Ä ß é, then box drawing (printable, kept), then the line
            type(client, Buffer.from([0x94, 0x8e, 0xe1, 0x82, 0xc4, 0x0d]));
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'öÄßé─\n' }]);
        });

        it('UTF-8: "ü" split across two packets is one character', () => {
            const client = ioClient('utf8');
            const m = startDoor(client);
            type(client, Buffer.from([0x54, 0xc3]));
            type(client, Buffer.from([0xbc, 0x72, 0x0d]));
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'Tür\n' }]);
            assert.equal(wire(client).toString('utf8'), 'Tür\r\n');
        });

        it('UTF-8: bytes that do not decode are dropped, the ASCII after them kept', () => {
            const client = ioClient('utf8');
            const m = startDoor(client);
            type(client, Buffer.from([0x61, 0x81, 0xc3, 0x62, 0x0d]));
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'ab\n' }]);
        });

        for (const kind of ['cp437', 'utf8']) {
            it(`${kind}: arrow keys, F-keys and cursor reports are not typed`, () => {
                const client = ioClient(kind);
                const m = startDoor(client);
                type(client, 'go');
                type(client, `${ESC}[D${ESC}[A${ESC}OP${ESC}[24;80R${ESC}[1;5C`);
                type(client, ' n\r');
                assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'go n\n' }]);
                assert.equal(wire(client).toString('latin1'), 'go n\r\n');
            });
        }

        it('an escape sequence split across packets is still dropped', () => {
            const client = ioClient('cp437');
            const m = startDoor(client);
            type(client, `a${ESC}[`);
            type(client, '1;5');
            type(client, 'Cb\r');
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'ab\n' }]);
        });

        it('a lone ESC is dropped in line mode; the key after it is typed', () => {
            const client = ioClient('cp437');
            const m = startDoor(client);
            type(client, ESC);
            type(client, 'Open\r');
            type(client, `${ESC}x\r`);
            assert.deepEqual(m.worker.posted, [
                { type: 'input', data: 'Open\n' },
                { type: 'input', data: 'x\n' },
            ]);
        });

        it('a CR inside an unfinished sequence still ends the line', () => {
            const client = ioClient('cp437');
            const m = startDoor(client);
            type(client, `a${ESC}[1\r`);
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'a\n' }]);
        });

        it('CP437: backspace erases a whole umlaut: one BS SP BS', () => {
            const client = ioClient('cp437');
            const m = startDoor(client);
            type(client, Buffer.from([0x61, 0x81]));
            clearWire(client);
            type(client, '\x08');
            assert.equal(wire(client).toString('latin1'), '\x08 \x08');
            type(client, 'b\r');
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'ab\n' }]);
        });

        it('UTF-8: backspace erases a two-byte character: one BS SP BS', () => {
            const client = ioClient('utf8');
            const m = startDoor(client);
            type(client, Buffer.from('aü', 'utf8'));
            clearWire(client);
            type(client, '\x7f');
            assert.equal(wire(client).toString('latin1'), '\x08 \x08');
            type(client, '\r');
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'a\n' }]);
        });

        it('char mode: an umlaut is one key, in either encoding', () => {
            const cp = ioClient('cp437');
            const a = startDoor(cp);
            inputMode(a, 'char');
            type(cp, Buffer.from([0x81]));
            assert.deepEqual(a.worker.posted, [{ type: 'char_input', key: 'ü' }]);

            const u = ioClient('utf8');
            const b = startDoor(u);
            inputMode(b, 'char');
            type(u, Buffer.from([0xc3]));
            type(u, Buffer.from([0xbc]));
            assert.deepEqual(b.worker.posted, [{ type: 'char_input', key: 'ü' }]);
        });

        const named = name => ({ type: 'char_input', key: '', name });

        for (const kind of ['cp437', 'utf8']) {
            it(`${kind}: char mode: arrow keys are sent as named Glk keys`, () => {
                const client = ioClient(kind);
                const m = startDoor(client);
                inputMode(m, 'char');
                type(client, `${ESC}[A`);
                type(client, `${ESC}[B${ESC}[D`);
                type(client, `${ESC}OC`);
                assert.deepEqual(m.worker.posted, [
                    named('up'),
                    named('down'),
                    named('left'),
                    named('right'),
                ]);
                assert.equal(wire(client).length, 0, 'no echo');
            });
        }

        it('char mode: home, end, page keys, delete and F-keys are named too', () => {
            const client = ioClient('cp437');
            const m = startDoor(client);
            inputMode(m, 'char');
            type(client, `${ESC}[H${ESC}[F${ESC}[5~${ESC}[6~${ESC}[3~`);
            type(client, `${ESC}OP${ESC}[24~${ESC}[[A`);
            assert.deepEqual(m.worker.posted, [
                named('home'),
                named('end'),
                named('pageup'),
                named('pagedown'),
                named('delete'),
                named('func1'),
                named('func12'),
                named('func1'),
            ]);
        });

        it('char mode: keys and characters stay in the order typed', () => {
            const client = ioClient('utf8');
            const m = startDoor(client);
            inputMode(m, 'char');
            type(client, Buffer.from(`a${ESC}[Aü`, 'utf8'));
            assert.deepEqual(m.worker.posted, [
                { type: 'char_input', key: 'a' },
                named('up'),
                { type: 'char_input', key: 'ü' },
            ]);
        });

        it('char mode: a modified arrow, a cursor report: nothing; a lone ESC is sent', () => {
            const client = ioClient('cp437');
            const m = startDoor(client);
            inputMode(m, 'char');
            type(client, `${ESC}[1;5C${ESC}[24;80R`);
            type(client, ESC);
            assert.deepEqual(m.worker.posted, [{ type: 'char_input', key: ESC }]);
        });

        it('line mode: a named key is dropped, and releases MORE as any key does', () => {
            const client = ioClient('cp437', { rows: 12 });
            const m = startDoor(client);
            type(client, `a${ESC}[Ab\r`);
            output(m, 'x\n'.repeat(11));
            type(client, `${ESC}[A`); //  releases MORE
            type(client, 'c\r');
            assert.deepEqual(m.worker.posted, [
                { type: 'input', data: 'ab\n' },
                { type: 'input', data: 'c\n' },
            ]);
        });

        it('PETSCII and ATASCII: cursor keys in char mode are named keys', () => {
            const pet = ioClient('petscii');
            const p = startDoor(pet);
            inputMode(p, 'char');
            //  up, down, left, right, home; then a letter
            type(pet, Buffer.from([0x91, 0x11, 0x9d, 0x1d, 0x13, 0x41]));
            assert.deepEqual(p.worker.posted, [
                named('up'),
                named('down'),
                named('left'),
                named('right'),
                named('home'),
                { type: 'char_input', key: 'a' },
            ]);

            const ata = ioClient('atascii');
            const a = startDoor(ata);
            inputMode(a, 'char');
            //  up, down, left, right
            type(ata, Buffer.from([0x1c, 0x1d, 0x1e, 0x1f]));
            assert.deepEqual(a.worker.posted, [
                named('up'),
                named('down'),
                named('left'),
                named('right'),
            ]);
        });

        it('a key that releases MORE does not leave half a character behind', () => {
            const client = ioClient('utf8', { rows: 12 });
            const m = startDoor(client);
            output(m, 'x\n'.repeat(11));
            type(client, Buffer.from([0xc3])); //  releases MORE
            type(client, Buffer.from([0xbc, 0x61, 0x0d]));
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'a\n' }]);
        });

        it('ATASCII: Return (0x9B) ends the line; backspace (0x7E) erases', () => {
            const client = ioClient('atascii');
            const m = startDoor(client);
            type(client, Buffer.from([0x6c, 0x6f, 0x6f, 0x6f, 0x7e, 0x6b, 0x9b]));
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'look\n' }]);
            //  echo: 'looo', cursor left / space / cursor left, 'k', EOL
            assert.equal(wire(client).toString('hex'), '6c6f6f6f1e201e6b9b');
        });

        it('ATASCII: char mode Return is CR', () => {
            const client = ioClient('atascii');
            const m = startDoor(client);
            inputMode(m, 'char');
            type(client, Buffer.from([0x9b, 0x79]));
            assert.deepEqual(m.worker.posted, [
                { type: 'char_input', key: '\r' },
                { type: 'char_input', key: 'y' },
            ]);
        });

        it('PETSCII: delete (0x14) erases; letters are as the C64 types them', () => {
            const client = ioClient('petscii');
            const m = startDoor(client);
            //  unshifted L O O O, DEL, K, shifted N, Return
            type(
                client,
                Buffer.from([0x4c, 0x4f, 0x4f, 0x4f, 0x14, 0x4b, 0x20, 0xce, 0x0d])
            );
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'look N\n' }]);
            //  the erase is echoed as cursor left, space, cursor left
            assert.ok(
                wire(client).toString('hex').includes('9d209d'),
                wire(client).toString('hex')
            );
        });

        it('PETSCII: cursor keys are not typed', () => {
            const client = ioClient('petscii');
            const m = startDoor(client);
            type(client, Buffer.from([0x41, 0x1d, 0x91, 0x9d, 0x11, 0x42, 0x0d]));
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'ab\n' }]);
        });
    });
    describe('input: what reaches the door after the client decoder (#1391)', () => {
        //  As client.js does it: the session's own input decoder listens on
        //  the socket first, and is handed the same Buffer the door is
        function withClientDecoder(client) {
            const decoder = client.term.emulation.inputDecoder;
            client.term.output.on('data', data =>
                decoder.decode(data, { isNixTerm: () => false }, () => {})
            );
            return client;
        }

        //  one packet per byte, as a caller types
        const typeEach = (client, bytes) =>
            bytes.forEach(b => type(client, Buffer.from([b])));

        it('CP437, line mode: umlauts typed one key per packet', () => {
            const client = withClientDecoder(ioClient('cp437'));
            const m = startDoor(client);
            typeEach(client, [0x94, 0x66, 0x66, 0x6e, 0x65, 0x20, 0x4b, 0x81, 0x0d]);
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'öffne Kü\n' }]);
            assert.equal(wire(client).toString('hex'), '9466666e65204b810d0a');
        });

        it('CP437, char mode: an umlaut alone in its packet', () => {
            const client = withClientDecoder(ioClient('cp437'));
            const m = startDoor(client);
            inputMode(m, 'char');
            typeEach(client, [0x81, 0x94]);
            assert.deepEqual(m.worker.posted, [
                { type: 'char_input', key: 'ü' },
                { type: 'char_input', key: 'ö' },
            ]);
        });

        it('UTF-8, line and char mode: a character split across packets', () => {
            const client = withClientDecoder(ioClient('utf8'));
            const m = startDoor(client);
            typeEach(client, [0x4b, 0xc3, 0xbc, 0x0d]);
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'Kü\n' }]);
            m.worker.posted.length = 0;
            inputMode(m, 'char');
            typeEach(client, [0xc3, 0xb6]);
            assert.deepEqual(m.worker.posted, [{ type: 'char_input', key: 'ö' }]);
        });
    });

    describe('input: limits (#1391)', () => {
        it('a line holds at most 255 characters; more are neither kept nor echoed', () => {
            const client = ioClient('cp437');
            const m = startDoor(client);
            type(client, 'a'.repeat(300));
            assert.equal(wire(client).toString('latin1'), 'a'.repeat(255));
            type(client, '\x08b\r');
            assert.deepEqual(m.worker.posted, [
                { type: 'input', data: 'a'.repeat(254) + 'b\n' },
            ]);
        });

        it('a flood of characters and backspaces is quick', () => {
            const client = ioClient('utf8');
            const m = startDoor(client);
            const started = Date.now();
            type(client, Buffer.from('ü'.repeat(200000) + '\x7f'.repeat(200000), 'utf8'));
            type(client, 'x\r');
            assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'x\n' }]);
        });

        it('an endless escape sequence is dropped whole, and the line goes on', () => {
            const client = ioClient('cp437');
            const m = startDoor(client);
            type(client, `a${ESC}[` + '1;'.repeat(5000));
            type(client, '2Ab\r');
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'ab\n' }]);
            m.worker.posted.length = 0;
            inputMode(m, 'char');
            type(client, `${ESC}[` + '9'.repeat(100) + 'A');
            assert.deepEqual(m.worker.posted, [], 'no key for an overlong sequence');
        });

        it('char mode: characters beyond Latin-1 are sent as typed', () => {
            //  the VM asks for Unicode character input and maps to ZSCII
            const client = ioClient('utf8');
            const m = startDoor(client);
            inputMode(m, 'char');
            type(client, Buffer.from('œж', 'utf8'));
            assert.deepEqual(m.worker.posted, [
                { type: 'char_input', key: 'œ' },
                { type: 'char_input', key: 'ж' },
            ]);
        });

        it('a new ESC ends an overlong sequence: the next arrow key works', () => {
            const client = ioClient('cp437');
            const m = startDoor(client);
            inputMode(m, 'char');
            type(client, `${ESC}[` + '9'.repeat(100));
            type(client, `${ESC}[A`);
            assert.deepEqual(m.worker.posted, [
                { type: 'char_input', key: '', name: 'up' },
            ]);
        });
    });

    describe('input: the decoder around MORE and the end of a run (#1391)', () => {
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

        it('half an escape sequence typed before MORE does not leak after it', () => {
            const client = ioClient('cp437', { rows: 12 });
            const m = startDoor(client);
            type(client, `a${ESC}[`);
            output(m, 'x\n'.repeat(11));
            type(client, 'q'); //  releases MORE
            type(client, 'Ab\r');
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'aAb\n' }]);
        });

        it('half a UTF-8 character typed before MORE does not leak after it', () => {
            const client = ioClient('utf8', { rows: 12 });
            const m = startDoor(client);
            type(client, Buffer.from([0x61, 0xc3]));
            output(m, 'x\n'.repeat(11));
            type(client, 'q'); //  releases MORE
            type(client, Buffer.from([0xbc, 0x62, 0x0d]));
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'ab\n' }]);
        });

        it('ATASCII: an Escape pressed before MORE does not release it later', async () => {
            const client = ioClient('atascii', { rows: 12 });
            const m = startDoor(client);
            type(client, Buffer.from([0x1b])); //  held by the decoder's timer
            output(m, 'x\n'.repeat(11));
            clearWire(client);
            await sleep(250);
            assert.equal(wire(client).length, 0, 'MORE still up');
            type(client, Buffer.from([0x20])); //  a key pressed now releases it
            assert.ok(wire(client).length > 0);
            type(client, Buffer.from([0x61, 0x9b]));
            assert.deepEqual(m.worker.posted, [{ type: 'input', data: 'a\n' }]);
        });

        it('ATASCII: an Escape pending at the end of a run is never posted', async () => {
            const client = ioClient('atascii');
            const m = startDoor(client);
            const input = client.term.output;
            inputMode(m, 'char');
            type(client, Buffer.from([0x1b])); //  held by the decoder's timer
            client.term.output = null;
            Events.emit(ClientDisconnected, { client });
            await sleep(250);
            assert.deepEqual(m.worker.posted, []);
            assert.equal(input.listenerCount('data'), 0, 'no input listener left');
        });
    });

    describe('input: line ends on PETSCII and ATASCII (#1391)', () => {
        for (const kind of ['petscii', 'atascii']) {
            it(`${kind}: CR LF in one packet is one line each`, () => {
                const client = ioClient(kind);
                const m = startDoor(client);
                type(client, Buffer.from([0x31, 0x0d, 0x0a, 0x32, 0x0d, 0x0a]));
                assert.deepEqual(m.worker.posted, [
                    { type: 'input', data: '1\n' },
                    { type: 'input', data: '2\n' },
                ]);
            });

            it(`${kind}: CR NUL is one line`, () => {
                const client = ioClient(kind);
                const m = startDoor(client);
                type(client, Buffer.from([0x31, 0x0d, 0x00, 0x32, 0x0d]));
                assert.deepEqual(m.worker.posted, [
                    { type: 'input', data: '1\n' },
                    { type: 'input', data: '2\n' },
                ]);
            });

            it(`${kind}: a lone LF ends a line`, () => {
                const client = ioClient(kind);
                const m = startDoor(client);
                type(client, Buffer.from([0x31, 0x0a]));
                assert.deepEqual(m.worker.posted, [{ type: 'input', data: '1\n' }]);
            });
        }
    });
});

//  Today's wire bytes for the PETSCII and ATASCII output tests
const PETSCII_EXPECTED =
    '132020202020202020202020202020202020202020202020202020202020202020202020202020202091d7455354204f4620c84f5553450dd94f5520415245205354414e44494e4720494e20414e204f50454e204649454c442e0d053e9b200dc84f4c4c450d';
const ATASCII_EXPECTED =
    '9b1c202020202020202020202020202020202020202020202020202020202020202020202020202020201c57657374206f6620486f7573659b596f7520617265207374616e64696e6720696e20616e206f70656e206669656c642e9b3e209b486f6c6c659b';
