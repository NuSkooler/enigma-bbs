'use strict';

const { strict: assert } = require('assert');
const events = require('events');

const { ViewController } = require('../core/view_controller.js');
const { EditTextView } = require('../core/edit_text_view.js');

//
//  addView() on an attached form left the view without the form's 'action'
//  listener: Enter did not submit and focus did not move on (#1146).
//
function makeClient() {
    const log = {};
    ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].forEach(level => {
        log[level] = () => {};
    });

    const client = new events.EventEmitter();
    client.log = log;
    client.currentMenuModule = { menuName: 'someMenu', menuConfig: {} };
    client.term = new Proxy(
        { termHeight: 25, termWidth: 80, termType: 'ansi' },
        { get: (t, p) => (p in t ? t[p] : () => {}) }
    );
    return client;
}

function makeField(client, id) {
    return new EditTextView({
        client,
        id,
        position: { row: id, col: 1 },
        dimens: { width: 20 },
        maxLength: 20,
        acceptsFocus: true,
        acceptsInput: true,
    });
}

function makeForm(options) {
    const client = makeClient();
    const vc = new ViewController(Object.assign({ client }, options));
    const fields = [1, 2].map(id => makeField(client, id));
    fields.forEach(field => vc.addView(field));
    return { vc, fields };
}

const listeners = (vc, view) =>
    view.listeners('action').filter(l => l === vc.viewActionListener).length;

describe('ViewController: addView() on an attached form', () => {
    it('submits the form on accept', () => {
        const { vc, fields } = makeForm();
        fields[0].submit = true;
        vc.switchFocus(1);
        let submits = 0;
        vc.on('submit', () => ++submits);

        fields[0].emit('action', 'accept');

        assert.equal(submits, 1);
    });

    it('moves focus on next', () => {
        const { vc, fields } = makeForm();
        vc.setViewOrder();
        vc.switchFocus(1);

        fields[0].emit('action', 'next');

        assert.equal(vc.getFocusedView().id, 2);
    });

    it('has one listener when the caller already added it', () => {
        const { vc } = makeForm();
        const view = makeField(vc.client, 3);
        view.on('action', vc.viewActionListener);

        vc.addView(view);

        assert.equal(listeners(vc, view), 1);
    });

    it('has one listener when the form is attached later', () => {
        const { vc, fields } = makeForm({ detached: true });
        assert.equal(listeners(vc, fields[0]), 0);

        vc.attachClientEvents();

        assert.equal(listeners(vc, fields[0]), 1);
    });

    it('adds none to a form that takes no input', () => {
        const { vc, fields } = makeForm({ noInput: true });

        assert.equal(listeners(vc, fields[0]), 0);
    });
});
