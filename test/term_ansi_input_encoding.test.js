'use strict';

//
//  Input is decoded in the session's encoding (#1394): a CP437 terminal can
//  type an accented character, and a UTF-8 character split across two reads is
//  still that character.
//

const { strict: assert } = require('assert');

const AnsiInput = require('../core/term/ansi/input_decoder.js');
require('../core/client.js'); //  loaded here, as the first load is slow for a hook

const HOLD_MS = 5;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

//  A decoder for one connection. |keys| has [ch, key name] of each key press,
//  |events| the names of anything else
function makeDecoder(encoding) {
    const decoder = AnsiInput.createAnsiInputDecoder({ csiHoldMs: HOLD_MS });
    const host = { isNixTerm: () => false, encoding: () => encoding };
    const keys = [];
    const events = [];
    const emit = (name, ...args) => {
        if ('key press' === name) {
            const [ch, key] = args;
            keys.push([ch, key ? key.name : undefined]);
        } else {
            events.push([name, ...args]);
        }
    };
    const send = (...bytes) => decoder.decode(Buffer.from(bytes.flat()), host, emit);
    return { decoder, keys, events, send };
}

const typed = keys => keys.map(([ch]) => ch).join('');
const bytesOf = str => [...Buffer.from(str, 'utf8')];

describe('ANSI input decoder: the encoding of the session', () => {
    describe('CP437', () => {
        it('a character above 0x7F on its own is the character typed', () => {
            const { keys, send } = makeDecoder('cp437');
            send(0x81);
            send(0x82);
            send(0xa4);
            send(0xe1);
            assert.deepEqual(keys, [
                ['ü', undefined],
                ['é', undefined],
                ['ñ', undefined],
                ['ß', undefined],
            ]);
        });

        it('every byte above 0x7F gives one character, alone or with others', () => {
            for (let b = 0x80; b <= 0xff; b++) {
                const { keys, send } = makeDecoder('cp437');
                send(b);
                send(0x31, b, 0x31);
                assert.equal(keys.length, 4, `byte 0x${b.toString(16)}`);
                const [[ch]] = keys;
                assert.equal(typed(keys), `${ch}1${ch}1`);
                assert.ok(ch.charCodeAt(0) > 0x7f && '\ufffd' !== ch);
            }
        });

        it('characters among others', () => {
            const { keys, send } = makeDecoder('cp437');
            send(0x54, 0x81, 0x72);
            assert.equal(typed(keys), 'Tür');
        });

        it('nothing is held: bytes that would start a UTF-8 character come at once', () => {
            const { keys, send } = makeDecoder('cp437');
            send(0xc3);
            assert.equal(typed(keys), '├');
        });

        it('Alt sent as ESC and the key is still a meta key', () => {
            const { keys, send } = makeDecoder('cp437');
            send(0x1b, 0x61);
            assert.deepEqual(keys, [[undefined, 'meta + a']]);
        });

        it('arrow keys and replies decode with characters around them', () => {
            const { keys, events, send } = makeDecoder('cp437');
            send(0x81, bytesOf('\x1b[A'), 0x82, bytesOf('\x1b[24;80R'), 0x81);
            assert.deepEqual(keys, [
                ['ü', undefined],
                [undefined, 'up arrow'],
                ['é', undefined],
                ['ü', undefined],
            ]);
            assert.deepEqual(events, [['cursor position report', [24, 80]]]);
        });

        it('a reply split across reads is whole after a character', () => {
            const { keys, events, send } = makeDecoder('cp437');
            send(0x81, bytesOf('\x1b[24;'));
            send(bytesOf('80R'));
            assert.equal(typed(keys), 'ü');
            assert.deepEqual(events, [['cursor position report', [24, 80]]]);
        });
    });

    it('another encoding is read by its own table', () => {
        const { keys, send } = makeDecoder('cp866');
        send(0x84);
        send(0xa0);
        assert.equal(typed(keys), 'Да');
    });

    describe('UTF-8', () => {
        for (const str of ['ü', '€', 'xü', '€y', 'aé€b']) {
            it(`${str}: whole at every split`, () => {
                const bytes = bytesOf(str);
                for (let at = 1; at < bytes.length; ++at) {
                    const { keys, send } = makeDecoder('utf8');
                    send(bytes.slice(0, at));
                    send(bytes.slice(at));
                    assert.equal(typed(keys), str, `split at ${at}`);
                }
            });

            it(`${str}: whole when it comes a byte at a time`, () => {
                const { keys, send } = makeDecoder('utf8');
                bytesOf(str).forEach(byte => send(byte));
                assert.equal(typed(keys), str);
            });
        }

        it('what comes before a split character is not held with it', () => {
            const { keys, send } = makeDecoder('utf8');
            send(0x61, 0xc3);
            assert.equal(typed(keys), 'a');
        });

        it('a byte above 0x7F that nothing follows is a meta key, a little later', async () => {
            const { keys, send } = makeDecoder('utf8');
            send(0xe1);
            assert.deepEqual(keys, []);
            await sleep(HOLD_MS * 10);
            assert.deepEqual(keys, [[undefined, 'meta + a']]);
        });

        it('... and before the next key when that comes first', () => {
            const { keys, send } = makeDecoder('utf8');
            send(0xe1);
            send(0x62);
            assert.deepEqual(keys, [
                [undefined, 'meta + a'],
                ['b', 'b'],
            ]);
        });

        it('a byte that starts no character is a meta key at once', () => {
            const { keys, send } = makeDecoder('utf8');
            send(0xc1);
            send(0xf8);
            assert.deepEqual(keys, [
                [undefined, 'meta + shift + a'],
                [undefined, 'meta + x'],
            ]);
        });

        it('the start of a character typed with others is not a meta key', async () => {
            const { keys, send } = makeDecoder('utf8');
            send(0x61, 0xe1);
            await sleep(HOLD_MS * 10);
            assert.equal(typed(keys), 'a\ufffd');
        });

        it('dispose() while holding: nothing is emitted, ever', async () => {
            const { decoder, keys, send } = makeDecoder('utf8');
            send(0xc3);
            decoder.dispose();
            await sleep(HOLD_MS * 10);
            assert.deepEqual(keys, []);
        });
    });
});

describe('client input: the encoding of the session', () => {
    //  these read the config they were first required with
    const FreshModules = ['../core/client_term.js', '../core/client.js'].map(path =>
        require.resolve(path)
    );
    let client;
    let previousConfig;
    let savedModules;

    before(() => {
        const configModule = require('../core/config.js');
        previousConfig = configModule._pushTestConfig(
            Object.assign({}, configModule.get(), {
                term: {},
                logging: { traceUserKeyboardInput: false },
            })
        );
        savedModules = FreshModules.map(path => [path, require.cache[path]]);
        FreshModules.forEach(path => delete require.cache[path]);

        const { Client } = require('../core/client.js');
        const { ClientTerminal } = require('../core/client_term.js');
        client = new Client();
        client.term = new ClientTerminal(null);
    });

    after(() => {
        const Events = require('../core/events.js');
        if (client) {
            Events.removeListener(
                Events.getSystemEvents().ThemeChanged,
                client.themeChangedListener
            );
        }
        (savedModules || []).forEach(([path, cached]) => {
            if (cached) {
                require.cache[path] = cached;
            } else {
                delete require.cache[path];
            }
        });
        require('../core/config.js')._popTestConfig(previousConfig);
    });

    it('is the one output is sent in, also when that changes', () => {
        const chars = [];
        client.on('key press', ch => chars.push(ch));

        client.term.outputEncoding = 'cp437';
        client.emit('data', Buffer.from([0x81]));
        client.term.outputEncoding = 'utf8';
        client.emit('data', Buffer.from([0xc3]));
        client.emit('data', Buffer.from([0xbc]));

        assert.deepEqual(chars, ['ü', 'ü']);
    });
});
