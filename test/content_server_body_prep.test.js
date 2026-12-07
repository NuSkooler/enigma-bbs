'use strict';

//
//  Gopher and NNTP both flatten a message body for a reader that cannot render
//  anything the BBS draws with. Both route an ANSI body through AnsiPrep() and
//  everything else through a strip -- and AnsiPrep knows nothing about pipe
//  codes, so for a long time the ANSI branch published them verbatim.
//
//  isAnsi() trips at four escape sequences (ANSI_DET_THRESHOLD), which is to
//  say: every decorated message. These pin both branches.
//

const { strict: assert } = require('assert');

const configModule = require('../core/config.js');
configModule.get = () => ({
    debug: { assertsEnabled: false },
    menus: { cls: false },
    general: { boardName: 'TestBoard' },
    contentServers: { gopher: {}, nntp: {} },
});

const { isAnsi } = require('../core/string_util.js');
const GopherModule = require('../core/servers/content/gopher.js').getModule;

const ESC = '\x1b';

//  An ANSI post with a pipe-coded auto-signature appended -- what fse.js
//  actually produces, and the shape that used to leak.
const ANSI_BODY_WITH_PIPE_SIG =
    `${ESC}[0m${ESC}[1;36mCOOL ${ESC}[1;35mPOST${ESC}[0m\r\n` +
    'some text here\r\n' +
    '--- \r\n' +
    '|07SysOp|16 of |BN|15The Board|00\r\n';

const PLAIN_BODY_WITH_PIPE = 'hello |07there|00 friend';

describe('Gopher prepareMessageBody()', function () {
    //  The method is on the prototype and touches no connection state.
    const gopher = Object.create(GopherModule.prototype);

    function prep(body, cb) {
        gopher.prepareMessageBody(body, cb);
    }

    it('treats a decorated post as ANSI', () => {
        assert.equal(isAnsi(ANSI_BODY_WITH_PIPE_SIG), true);
    });

    it('strips pipe codes from an ANSI body (the AnsiPrep branch)', done => {
        prep(ANSI_BODY_WITH_PIPE_SIG, out => {
            assert.ok(
                !/\|[A-Z\d]{2}/.test(out),
                `pipe code survived: ${JSON.stringify(out)}`
            );
            done();
        });
    });

    it('keeps the surrounding text when stripping an ANSI body', done => {
        prep(ANSI_BODY_WITH_PIPE_SIG, out => {
            assert.ok(out.includes('COOL POST'), 'post text lost');
            assert.ok(out.includes('SysOp'), 'signature name lost');
            assert.ok(out.includes('The Board'), 'board name lost');
            done();
        });
    });

    it('leaves no ESC in an ANSI body', done => {
        prep(ANSI_BODY_WITH_PIPE_SIG, out => {
            assert.ok(!out.includes(ESC), 'ESC survived');
            done();
        });
    });

    it('strips pipe codes from a non-ANSI body', done => {
        prep(PLAIN_BODY_WITH_PIPE, out => {
            assert.ok(!/\|[A-Z\d]{2}/.test(out));
            assert.ok(out.includes('hello'));
            assert.ok(out.includes('there'));
            done();
        });
    });

    it('leaves "||" alone, matching what the terminal renders', done => {
        prep('if (a || b) {', out => {
            assert.ok(out.includes('a || b'), `got: ${JSON.stringify(out)}`);
            done();
        });
    });

    it('passes plain text through unchanged apart from wrapping', done => {
        prep('just a normal message', out => {
            assert.ok(out.includes('just a normal message'));
            done();
        });
    });
});

describe('NNTP prepareMessageBody()', function () {
    const { NNTPServer } = require('../core/servers/content/nntp.js');
    const nntp = Object.create(NNTPServer.prototype);

    //  NNTP sets message.preparedBody rather than handing the text back.
    function prep(body, cb) {
        const message = { message: body };
        nntp.prepareMessageBody(message, () => cb(message.preparedBody));
    }

    it('strips pipe codes from an ANSI body (the AnsiPrep branch)', done => {
        prep(ANSI_BODY_WITH_PIPE_SIG, out => {
            assert.ok(
                !/\|[A-Z\d]{2}/.test(out),
                `pipe code survived: ${JSON.stringify(out)}`
            );
            done();
        });
    });

    it('keeps the surrounding text when stripping an ANSI body', done => {
        prep(ANSI_BODY_WITH_PIPE_SIG, out => {
            assert.ok(out.includes('COOL POST'), 'post text lost');
            assert.ok(out.includes('SysOp'), 'signature name lost');
            assert.ok(out.includes('The Board'), 'board name lost');
            done();
        });
    });

    it('leaves no ESC in an ANSI body', done => {
        prep(ANSI_BODY_WITH_PIPE_SIG, out => {
            assert.ok(!out.includes(ESC), 'ESC survived');
            done();
        });
    });

    it('strips pipe codes from a non-ANSI body', done => {
        prep(PLAIN_BODY_WITH_PIPE, out => {
            assert.ok(!/\|[A-Z\d]{2}/.test(out));
            assert.ok(out.includes('hello'));
            assert.ok(out.includes('there'));
            done();
        });
    });

    it('leaves "||" alone, matching what the terminal renders', done => {
        prep('if (a || b) {', out => {
            assert.equal(out, 'if (a || b) {');
            done();
        });
    });
});

//
//  #1248: an ANSI body made of nothing but control sequences renders to '',
//  and a body whose rendering fails falls back to its text: neither may hand
//  the reader the body as it is (an OSC title would leave "]0;title" and a
//  BEL behind once its ESC goes).
//
describe('Gopher and NNTP: an ANSI body that renders to nothing, or fails (#1248)', function () {
    const { ANSIEscapeParser } = require('../core/ansi_escape_parser.js');
    const { parserThrowsOn } = require('./helpers/parser_throws.js');
    const { NNTPServer } = require('../core/servers/content/nntp.js');
    const gopher = Object.create(GopherModule.prototype);
    const nntp = Object.create(NNTPServer.prototype);

    const BEL = String.fromCharCode(7);
    const ONLY_CONTROLS = `${ESC}[1;5r`.repeat(4) + `${ESC}]0;title${BEL}`;
    const WITH_TEXT = `${ESC}[1mbold${ESC}[0m ${ESC}]0;title${BEL}${ESC}[2J${ESC}[1;1Hend`;

    const viaGopher = (body, cb) => gopher.prepareMessageBody(body, cb);
    const viaNntp = (body, cb) => {
        const message = { message: body };
        nntp.prepareMessageBody(message, () => cb(message.preparedBody));
    };

    for (const [name, via] of [
        ['Gopher', viaGopher],
        ['NNTP', viaNntp],
    ]) {
        it(`${name}: a body of only control sequences gives no text`, done => {
            assert.equal(isAnsi(ONLY_CONTROLS), true);
            via(ONLY_CONTROLS, out => {
                assert.ok(!out.includes('title'), JSON.stringify(out));
                assert.ok(!out.includes(BEL), JSON.stringify(out));
                assert.ok(!out.includes(']'), JSON.stringify(out));
                done();
            });
        });

        it(`${name}: a body whose rendering fails keeps its text, not its controls`, done => {
            const restore = parserThrowsOn(ANSIEscapeParser, 'm');
            via(WITH_TEXT, out => {
                restore();
                assert.ok(
                    out.includes('bold') && out.includes('end'),
                    JSON.stringify(out)
                );
                assert.ok(
                    !out.includes('title') && !out.includes(BEL),
                    JSON.stringify(out)
                );
                assert.ok(!out.includes(ESC), JSON.stringify(out));
                done();
            });
        });
    }
});
