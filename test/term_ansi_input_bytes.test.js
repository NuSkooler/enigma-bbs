'use strict';

//
//  The ANSI input decoder reads the bytes it is given and leaves them as they
//  were (#1391). The same Buffer goes on to every other 'data' listener on the
//  connection -- a door reading client.term.output -- so a decoder that wrote
//  to it changed what they were typed.
//
//  A chunk that is one byte above 0x7F is read as ESC + (byte - 0x80), a meta
//  key, as it always has been; only the writing back is gone.
//

const { strict: assert } = require('assert');

const AnsiInput = require('../core/term/ansi/input_decoder.js');

const host = { isNixTerm: () => false, reportError: () => {} };

function events(decodeFn, data) {
    const out = [];
    decodeFn(data, host, (name, ...args) => {
        if ('key press' === name) {
            const [ch, key] = args;
            out.push([name, ch, key ? { ...key } : undefined]);
        } else {
            out.push([name, ...args]);
        }
    });
    return out;
}

describe('ANSI input decoder: the bytes given are not changed', () => {
    it('decode(): every lone high byte is left as it was', () => {
        for (let b = 0x80; b <= 0xff; b++) {
            const data = Buffer.from([b]);
            events(AnsiInput.decode, data);
            assert.equal(data[0], b, `byte 0x${b.toString(16)} was changed`);
        }
    });

    it('decode(): a lone high byte is still ESC + (byte - 0x80)', () => {
        for (let b = 0x80; b <= 0xff; b++) {
            //  the two-byte form, which never took the lone-byte path
            const expected = events(AnsiInput.decode, Buffer.from([0x1b, b - 0x80]));
            const actual = events(AnsiInput.decode, Buffer.from([b]));
            assert.deepEqual(actual, expected, `byte 0x${b.toString(16)}`);
        }
    });

    it('decode(): a few of them, as they have always been reported', () => {
        const keyOf = b => events(AnsiInput.decode, Buffer.from([b]));
        //  0xE1: ESC a, meta + a
        assert.deepEqual(keyOf(0xe1), [
            [
                'key press',
                undefined,
                {
                    seq: '\x1ba',
                    name: 'meta + a',
                    ctrl: false,
                    meta: true,
                    shift: false,
                },
            ],
        ]);
        //  0x9B: ESC ESC, meta + escape
        assert.equal(keyOf(0x9b)[0][2].name, 'meta + escape');
        //  0x81: ESC ^A -- nothing a key table knows
        assert.deepEqual(keyOf(0x81), []);
    });

    it('a connection decoder leaves its chunks as they were', () => {
        const decoder = AnsiInput.createAnsiInputDecoder();
        try {
            const chunks = [[0x94], [0x81], [0xc3], [0xb6], [0x41, 0x94], [0x1b, 0x5b]];
            for (const bytes of chunks) {
                const data = Buffer.from(bytes);
                decoder.decode(data, host, () => {});
                assert.deepEqual([...data], bytes);
            }
        } finally {
            decoder.dispose();
        }
    });
});
