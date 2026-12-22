'use strict';

const { strict: assert } = require('assert');

const { EditTextView } = require('../core/edit_text_view.js');

//
//  The input line cuts text to its maxLength. A completion that does not
//  fit was stored short, so the nick was cut off and the next Tab, which
//  compares the line with the full completion, started over (#1035).
//
describe('MRC Tab completion near the input maximum length', () => {
    let mrcModule;
    before(() => {
        mrcModule = require('../core/mrc.js').getModule;
    });

    function setup(nicks, typed) {
        const client = {
            term: { write() {}, rawWrite() {}, termWidth: 80, termHeight: 25 },
            log: { trace() {}, debug() {}, warn() {}, info() {} },
        };
        const input = new EditTextView({
            client,
            id: 2,
            position: { row: 20, col: 1 },
            dimens: { width: 70 },
            maxLength: 20,
        });
        input.setText(typed, false);

        const chatLog = [];
        const mrc = Object.create(mrcModule.prototype);
        mrc.state = { nicks, alias: 'me', tabMatches: [], tabIndex: -1 };
        mrc.viewControllers = { mrcChat: { getView: () => input } };
        mrc.setViewText = (form, id, text) => input.setText(text, false);
        mrc.addMessageToChatLog = line => chatLog.push(line);
        return { mrc, input, chatLog };
    }

    it('cycles through the nicks that fit', () => {
        const { mrc, input } = setup(['alexander', 'alice', 'al'], 'xxxxxxxxxxx al');

        mrc.tabComplete();
        assert.equal(input.getData(), 'xxxxxxxxxxx alice ');
        mrc.tabComplete();
        assert.equal(input.getData(), 'xxxxxxxxxxx al ');
        mrc.tabComplete();
        assert.equal(input.getData(), 'xxxxxxxxxxx alice ');
    });

    it('leaves the line alone when no matching nick fits', () => {
        const { mrc, input, chatLog } = setup(['alice'], 'xxxxxxxxxxxxxxx al');

        mrc.tabComplete();
        mrc.tabComplete();

        assert.equal(input.getData(), 'xxxxxxxxxxxxxxx al');
        assert.deepEqual(chatLog, []);
    });
});
