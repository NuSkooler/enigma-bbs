'use strict';

const { strict: assert } = require('assert');
const events = require('events');

const configModule = require('../core/config.js');
const { View } = require('../core/view.js');
const { Client } = require('../core/client.js');
const { ViewController } = require('../core/view_controller.js');
const { EditTextView } = require('../core/edit_text_view.js');
const { TickerView } = require('../core/ticker_view.js');
const { MultiLineEditTextView } = require('../core/multi_line_edit_text_view.js');
const { HorizontalMenuView } = require('../core/horizontal_menu_view.js');
const { VerticalMenuView } = require('../core/vertical_menu_view.js');
const FormState = require('../core/form_state.js');
const { TextView } = require('../core/text_view.js');
const { Errors, ErrorReasons } = require('../core/enig_error.js');
const { validateMessageSubject } = require('../core/system_view_validate.js');
const fs = require('fs');

//
//  The full screen editor and the form states (F3b). The header, body and
//  footer forms that lose the keys but stay on screen are deactivated (their
//  views, listeners and timers kept), and the forms drawn over and shown
//  again later (the footers that take turns below the body, the quote
//  builder, the body under the quote builder) are covered. Before, every
//  one of them was torn down (setFocus(false) / detachClientEvents()): a
//  ticker or a status bar timer in the header or a footer stopped for good
//  at the first change of focus.
//
//  Each flow is driven by keys where the stock menu binds one, and checks
//  that a key reaches only the form that has the focus, that every
//  listener fires once however often the flow repeats, and that a covered
//  form draws nothing in the background.
//

const MENU_CONFIG = {
    debug: { assertsEnabled: false },
    menus: { cls: false },
    general: { boardName: 'Test' },
    messageConferences: { local: { areas: { general: {} } } },
};

const HEADER_TICKER = '\x1b[2;60H';
const FOOTER_TICKER = '\x1b[24;60H';
const BODY_TICKER = '\x1b[10;60H';

const ESC = { name: 'escape' };
const CTRL = name => ({ name: `ctrl + ${name}` });

function makeClient() {
    const client = new events.EventEmitter();
    client.log = {};
    ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].forEach(level => {
        client.log[level] = () => {};
    });
    const term = { termWidth: 80, termHeight: 25, out: [] };
    term.write = (s, convertLf, cb) => {
        term.out.push(String(s));
        if (typeof convertLf === 'function') {
            convertLf();
        } else if (typeof cb === 'function') {
            cb();
        }
    };
    term.rawWrite = s => term.out.push(String(s));
    term.beginWrite = () => {};
    term.commitWrite = () => {};
    term.since = n => term.out.slice(n).join('');
    client.term = term;
    client.captureInput = Client.prototype.captureInput;
    client.releaseInput = Client.prototype.releaseInput;
    client.hasInputCapture = Client.prototype.hasInputCapture;
    client.waitForKeyPress = Client.prototype.waitForKeyPress;
    return client;
}

//  Interval timers fired by hand
function captureTimers() {
    const timers = [];
    const saved = {
        setInterval: global.setInterval,
        clearInterval: global.clearInterval,
    };
    global.setInterval = fn => {
        timers.push(fn);
        return timers.length;
    };
    global.clearInterval = id => {
        if (id) {
            timers[id - 1] = null;
        }
    };
    return {
        fireAll() {
            timers.slice().forEach(fn => fn && fn());
        },
        live() {
            return timers.filter(Boolean).length;
        },
        restore() {
            Object.assign(global, saved);
        },
    };
}

function key(client, ch, k) {
    client.emit('key press', ch, k);
}

function type(client, s) {
    for (const ch of s) {
        key(client, ch, undefined);
    }
}

function ticker(client, row, id = 9) {
    return new TickerView({
        client,
        id,
        position: { row, col: 60 },
        dimens: { width: 8, height: 1 },
        text: 'NEWS -- FILES -- DOORS',
        motion: 'left',
        holdTicks: 1,
    });
}

function form(client, views, actionKeys) {
    const vc = new ViewController({ client, detached: true });
    views.forEach(v => vc.addView(v));
    vc.setViewOrder();
    if (actionKeys) {
        vc.mapActionKeys(actionKeys, 'form');
    }
    return vc;
}

function method(name) {
    return `@method:${name}`;
}

//
//  An editor (edit mode, as messageBaseNewPost) with the stock forms, built
//  from views rather than art. A ticker sits in the header, one in the
//  editor footer (where %SB1 with a refreshInterval would draw) and one in
//  the body form. Art display is stubbed: the forms already exist, so
//  prepViewControllerWithArt() refocuses them, as it does on every footer
//  switch after the first.
//
function makeEditor(FullScreenEditorModule, { mode = 'edit' } = {}) {
    const client = makeClient();
    const inst = new FullScreenEditorModule({
        menuName: 'fseTest',
        menuConfig: {
            config: {
                art: {
                    header: 'H',
                    body: 'B',
                    footerEditor: 'FE',
                    footerEditorMenu: 'FEM',
                    footerView: 'FV',
                    footerFind: 'FF',
                    help: 'HELP',
                    quote: 'Q',
                },
                editorMode: mode,
                editorType: 'area',
            },
        },
        client,
    });
    client.currentMenuModule = inst;
    inst.header = { height: 4 };
    inst.body = { height: 18 };
    inst.isReady = true;

    const v = {
        headerTicker: ticker(client, 2),
        to: new EditTextView({
            client,
            id: 2,
            position: { row: 2, col: 10 },
            dimens: { width: 30 },
            maxLength: 30,
        }),
        subject: new EditTextView({
            client,
            id: 3,
            position: { row: 3, col: 10 },
            dimens: { width: 30 },
            maxLength: 30,
        }),
        message: new MultiLineEditTextView({
            client,
            id: 1,
            position: { row: 5, col: 1 },
            dimens: { width: 50, height: 10 },
            mode: 'edit',
        }),
        bodyTicker: ticker(client, 10),
        footerTicker: ticker(client, 24),
        menu: new HorizontalMenuView({
            client,
            id: 1,
            position: { row: 23, col: 1 },
            items: ['save', 'discard', 'help', 'upload'],
        }),
        viewMenu: new HorizontalMenuView({
            client,
            id: 1,
            position: { row: 23, col: 1 },
            items: ['prev', 'next', 'reply', 'quit', 'help'],
        }),
        find: new EditTextView({
            client,
            id: 1,
            position: { row: 23, col: 10 },
            dimens: { width: 20 },
            maxLength: 20,
        }),
        quotedMsg: new MultiLineEditTextView({
            client,
            id: 1,
            position: { row: 5, col: 1 },
            dimens: { width: 50, height: 5 },
            mode: 'preview',
        }),
        quoteLines: new VerticalMenuView({
            client,
            id: 3,
            position: { row: 12, col: 1 },
            dimens: { width: 50, height: 5 },
            items: [],
        }),
    };
    v.to.submit = false;
    v.subject.submit = true;

    const vcs = inst.viewControllers;
    vcs.header = form(
        client,
        [v.headerTicker, v.to, v.subject],
        [{ keys: ['escape'], action: method('headerEscapePressed') }]
    );
    vcs.header.on('submit', () => inst.menuMethods.headerSubmit({}, {}, () => {}));
    vcs.body = form(
        client,
        [v.message, v.bodyTicker],
        [
            { keys: ['escape'], action: method('editModeEscPressed') },
            { keys: ['ctrl + o'], action: method('editModeQuickHelp') },
            { keys: ['ctrl + f'], action: method('editModeFind') },
            { keys: ['ctrl + a'], action: method('editModeChangeSubject') },
        ]
    );
    vcs.footerEditor = form(client, [v.footerTicker]);
    vcs.footerEditorMenu = form(
        client,
        [v.menu],
        [
            { keys: ['escape'], action: method('editModeEscPressed') },
            { keys: ['?'], action: method('editModeMenuHelp') },
        ]
    );
    vcs.footerView = form(
        client,
        [v.viewMenu],
        [
            { keys: ['ctrl + f'], action: method('viewModeFind') },
            { keys: ['?'], action: method('viewModeMenuHelp') },
        ]
    );
    vcs.footerFind = form(
        client,
        [v.find],
        [{ keys: ['escape'], action: method('footerFindCancel') }]
    );
    vcs.quoteBuilder = form(
        client,
        [v.quotedMsg, v.quoteLines],
        [{ keys: ['escape'], action: method('quoteBuilderEscPressed') }]
    );
    vcs.footerFind.on('submit', fd =>
        inst.menuMethods.footerFindSubmit(fd, {}, () => {})
    );

    //  every form drawn once, as the art loads them
    Object.values(vcs).forEach(vc => vc.redrawAll());
    if ('edit' === mode) {
        //  only the footer shown takes part, as switchFooter() leaves it
        vcs.footerEditor.attachClientEvents();
    }

    //  art is not read: the forms exist, so they are refocused
    inst.displayAsset = (art, opts, cb) => cb(null, { height: 4, mciMap: {} });
    inst.prepViewControllerWithArt = (name, formId, opts, cb) =>
        inst.prepViewController(name, formId, {}, cb);

    inst.replyToMessage = {
        fromUserName: 'someone',
        modTimestamp: new Date(),
        getQuoteLines(opts, cb) {
            return cb(null, ['> one', '> two'], ['> one', '> two'], false);
        },
    };

    //  edit-position / text-edit-mode handler runs
    inst.positionUpdates = 0;
    const origUpdatePos = inst.updateEditModePosition.bind(inst);
    inst.updateEditModePosition = pos => {
        ++inst.positionUpdates;
        return origUpdatePos(pos);
    };

    inst.setInitialFooterMode();
    return { client, inst, v, vcs };
}

function keyListeners(client) {
    return client.listeners('key press').length;
}

//  forms with a key listener now
function attachedForms(vcs) {
    return Object.keys(vcs)
        .filter(name => vcs[name].attached)
        .sort();
}

function stubThemeArt(theme) {
    const saved = theme.displayThemeArt;
    theme.displayThemeArt = (opts, cb) => cb(null, { mciMap: {}, height: 10 });
    return () => {
        theme.displayThemeArt = saved;
    };
}

describe('FSE form states (F3b)', () => {
    let FullScreenEditorModule;
    let theme;
    let previousConfig;
    let timers;
    let restoreThemeArt;

    before(() => {
        previousConfig = configModule._pushTestConfig(MENU_CONFIG);
        ({ FullScreenEditorModule } = require('../core/fse.js'));
        theme = require('../core/theme.js');
    });
    after(() => {
        configModule._popTestConfig(previousConfig);
    });
    beforeEach(() => {
        timers = captureTimers();
        restoreThemeArt = stubThemeArt(theme);
    });
    afterEach(() => {
        timers.restore();
        restoreThemeArt();
    });

    function editor(opts) {
        return makeEditor(FullScreenEditorModule, opts);
    }

    //  header (To) has the keys, as a fresh compose starts
    function startCompose(ed) {
        ed.inst.switchToHeader();
        return ed;
    }

    //  body has the keys
    function toBody(ed) {
        ed.inst.switchToBody();
        return ed;
    }

    describe('header and body', () => {
        it('a fresh compose: keys reach the To field only; the body is inactive, not torn down', () => {
            const { client, v, vcs } = startCompose(editor());

            assert.deepEqual(attachedForms(vcs), ['footerEditor', 'header']);
            type(client, 'bob');
            assert.equal(v.to.getData(), 'bob');
            assert.equal(v.message.getData(), '');

            assert.ok(FormState.isFormInactive(vcs.body));
            assert.equal(View.isDestroyed(v.message), false);
            assert.equal(View.isDestroyed(v.bodyTicker), false);
        });

        it('header -> body: keys reach the body only; the header ticker keeps drawing', () => {
            const { client, v, vcs } = toBody(startCompose(editor()));

            assert.deepEqual(attachedForms(vcs), ['body', 'footerEditor']);
            type(client, 'hello');
            assert.equal(v.message.getData(), 'hello');
            assert.equal(v.to.getData(), '');
            assert.equal(v.message.hasFocus, true);
            assert.equal(View.getInputFocusView(client), v.message);

            //  inactive but on screen: it animates (it stopped for good before)
            assert.ok(FormState.isFormInactive(vcs.header));
            const n = client.term.out.length;
            timers.fireAll();
            assert.ok(client.term.since(n).includes(HEADER_TICKER), 'header ticker drew');
        });

        it('Ctrl-A: the subject takes the keys; Escape gives them back to the body', () => {
            const { client, v, vcs } = toBody(startCompose(editor()));
            type(client, 'x');

            key(client, undefined, CTRL('a'));
            assert.deepEqual(attachedForms(vcs), ['footerEditor', 'header']);
            assert.equal(v.subject.hasFocus, true);
            type(client, 'Subj');
            assert.equal(v.subject.getData(), 'Subj');
            assert.equal(v.message.getData(), 'x');

            key(client, undefined, ESC);
            assert.deepEqual(attachedForms(vcs), ['body', 'footerEditor']);
            type(client, 'y');
            assert.equal(v.message.getData(), 'xy');
            assert.equal(v.subject.getData(), 'Subj');
        });

        it('header <-> body cycles keep one listener of each kind, each firing once', () => {
            const { client, inst, v } = toBody(startCompose(editor()));
            const base = keyListeners(client);

            for (let i = 0; i < 4; ++i) {
                key(client, undefined, CTRL('a'));
                key(client, undefined, ESC);
            }

            assert.equal(keyListeners(client), base);
            [v.to, v.subject, v.message].forEach(view =>
                assert.equal(view.listenerCount('action'), 1, `view ${view.id}`)
            );
            assert.equal(v.message.listenerCount('edit position'), 1);
            assert.equal(v.message.listenerCount('text edit mode'), 1);

            inst.positionUpdates = 0;
            type(client, 'a');
            assert.equal(inst.positionUpdates, 1, 'edit position handled once per key');
            assert.equal(v.message.getData(), 'a');
        });
    });

    describe('Escape menu (switchFooter)', () => {
        it('Escape back: the menu is blurred before the editor footer art, which paints over it', () => {
            const { client, inst } = toBody(startCompose(editor()));
            const prep = inst.prepViewControllerWithArt;
            inst.prepViewControllerWithArt = (name, formId, opts, cb) => {
                client.term.rawWrite(`<<ART ${name}>>`);
                return prep(name, formId, opts, cb);
            };
            key(client, undefined, ESC); //  the menu
            const n = client.term.out.length;
            key(client, undefined, ESC); //  back to the editor
            const sent = client.term.since(n);
            const art = sent.indexOf('<<ART footerEditor>>');
            assert.ok(art >= 0, 'footer art drawn');
            assert.equal(
                sent.slice(art).includes(' upload '),
                false,
                'no menu item drawn after the footer art'
            );
        });

        it('a footer whose art fails: the footer that had the keys gets them back', () => {
            const { client, inst, v, vcs } = toBody(startCompose(editor()));
            key(client, undefined, ESC); //  the menu
            const prep = inst.prepViewControllerWithArt;
            inst.prepViewControllerWithArt = (name, formId, opts, cb) =>
                cb(new Error('no art'));
            inst.footerMode = 'editor';
            inst.switchFooter(() => {});
            assert.equal(vcs.footerEditorMenu.attached, true);
            assert.equal(FormState.getFormCoverToken(vcs.footerEditorMenu), null);
            assert.equal(View.getInputFocusView(client), v.menu);
            inst.prepViewControllerWithArt = prep;
        });

        it('Escape: the menu takes the keys; the editor footer is covered, the body inactive', () => {
            const { client, v, vcs } = toBody(startCompose(editor()));
            type(client, 'msg');

            key(client, undefined, ESC);
            assert.equal(vcs.footerEditorMenu.attached, true);
            assert.deepEqual(attachedForms(vcs), ['footerEditorMenu']);
            assert.ok(
                FormState.getFormCoverToken(vcs.footerEditor),
                'editor footer covered'
            );
            assert.ok(FormState.isFormInactive(vcs.body));
            assert.equal(View.getInputFocusView(client), v.menu);

            //  plain keys do not reach the body
            type(client, 'zz');
            assert.equal(v.message.getData(), 'msg');

            //  the covered footer draws nothing; the header still does
            const n = client.term.out.length;
            timers.fireAll();
            const sent = client.term.since(n);
            assert.ok(
                !sent.includes(FOOTER_TICKER),
                'covered footer ticker drew nothing'
            );
            assert.ok(sent.includes(HEADER_TICKER), 'header ticker drew');
        });

        it('Escape again: back to the body, the editor footer redrawn and ticking again', () => {
            const { client, v, vcs } = toBody(startCompose(editor()));
            key(client, undefined, ESC);
            timers.fireAll(); //  the footer ticker misses a draw

            const n = client.term.out.length;
            key(client, undefined, ESC);
            assert.deepEqual(attachedForms(vcs), ['body', 'footerEditor']);
            assert.ok(FormState.getFormCoverToken(vcs.footerEditorMenu), 'menu covered');
            assert.equal(FormState.getFormCoverToken(vcs.footerEditor), null);
            assert.ok(client.term.since(n).includes(FOOTER_TICKER), 'footer redrawn');

            type(client, 'ok');
            assert.equal(v.message.getData(), 'ok');
            assert.equal(v.message.hasFocus, true);
            assert.equal(View.getInputFocusView(client), v.message);

            const m = client.term.out.length;
            timers.fireAll();
            assert.ok(client.term.since(m).includes(FOOTER_TICKER), 'footer ticks again');
        });

        it('Escape menu cycles: no listener stacks; each fires once; keys to one form', () => {
            const { client, inst, v, vcs } = toBody(startCompose(editor()));
            const base = keyListeners(client);

            for (let i = 0; i < 5; ++i) {
                key(client, undefined, ESC);
                assert.deepEqual(attachedForms(vcs), ['footerEditorMenu']);
                key(client, undefined, ESC);
                assert.deepEqual(attachedForms(vcs), ['body', 'footerEditor']);
            }

            assert.equal(keyListeners(client), base);
            [v.message, v.menu].forEach(view =>
                assert.equal(view.listenerCount('action'), 1)
            );
            assert.equal(v.message.listenerCount('edit position'), 1);

            inst.positionUpdates = 0;
            type(client, 'q');
            assert.equal(inst.positionUpdates, 1);
            assert.equal(v.message.getData(), 'q');
            //  the timers: one per ticker, none restarted or leaked
            assert.equal(timers.live(), 3);
        });

        it('the menu (an HM1 key) gets its keys only while it is shown', () => {
            const { client, v } = toBody(startCompose(editor()));
            key(client, undefined, ESC);
            const before = v.menu.getData();
            key(client, undefined, { name: 'right arrow' });
            assert.notEqual(v.menu.getData(), before, 'menu moved');

            key(client, undefined, ESC); //  back to the body
            const shown = v.menu.getData();
            key(client, undefined, { name: 'right arrow' });
            assert.equal(v.menu.getData(), shown, 'hidden menu did not move');
        });
    });

    describe('find', () => {
        it('Ctrl-F: the find field takes the keys; cancel gives them back to the body', () => {
            const { client, v, vcs } = toBody(startCompose(editor()));
            type(client, 'needle in text');

            key(client, undefined, CTRL('f'));
            assert.deepEqual(attachedForms(vcs), ['footerFind']);
            assert.ok(FormState.getFormCoverToken(vcs.footerEditor));
            type(client, 'nee');
            assert.equal(v.find.getData(), 'nee');
            assert.equal(v.message.getData(), 'needle in text');

            key(client, undefined, ESC);
            assert.deepEqual(attachedForms(vcs), ['body', 'footerEditor']);
            assert.ok(FormState.getFormCoverToken(vcs.footerFind), 'find kept, covered');
            assert.equal(View.isDestroyed(v.find), false);
            assert.equal(View.getInputFocusView(client), v.message);
        });

        it('find cycles: one listener each; keys to one form', () => {
            const { client, v, vcs } = toBody(startCompose(editor()));
            const base = keyListeners(client);
            for (let i = 0; i < 4; ++i) {
                key(client, undefined, CTRL('f'));
                assert.deepEqual(attachedForms(vcs), ['footerFind']);
                key(client, undefined, ESC);
            }
            assert.equal(keyListeners(client), base);
            assert.equal(v.find.listenerCount('action'), 1);
            assert.equal(v.message.listenerCount('edit position'), 1);
            type(client, 'k');
            assert.equal(v.message.getData(), 'k');
            assert.equal(v.find.getData(), '');
        });
    });

    describe('quote builder', () => {
        function openQuote({ client, inst }) {
            key(client, undefined, ESC); //  the menu
            inst.menuMethods.editModeMenuQuote({}, {}, () => {});
        }

        it('the quote list takes the keys; body and menu covered, body ticker silent', () => {
            const ed = toBody(startCompose(editor()));
            const { client, v, vcs } = ed;
            type(client, 'm');
            openQuote(ed);

            assert.deepEqual(attachedForms(vcs), ['quoteBuilder']);
            assert.ok(FormState.getFormCoverToken(vcs.body), 'body covered');
            assert.ok(FormState.getFormCoverToken(vcs.footerEditorMenu), 'menu covered');
            assert.equal(View.getInputFocusView(client), v.quoteLines);

            type(client, 'abc');
            assert.equal(v.message.getData(), 'm');

            const n = client.term.out.length;
            timers.fireAll();
            const sent = client.term.since(n);
            assert.ok(!sent.includes(BODY_TICKER), 'body ticker under the quote builder');
            assert.ok(!sent.includes(FOOTER_TICKER));
            assert.ok(sent.includes(HEADER_TICKER), 'header still shown, still ticks');
        });

        it('Escape finishes: back to the body; the builder kept, covered', () => {
            const ed = toBody(startCompose(editor()));
            const { client, v, vcs } = ed;
            openQuote(ed);
            timers.fireAll();

            const n = client.term.out.length;
            key(client, undefined, ESC);
            assert.deepEqual(attachedForms(vcs), ['body', 'footerEditor']);
            assert.ok(FormState.getFormCoverToken(vcs.quoteBuilder));
            assert.equal(FormState.getFormCoverToken(vcs.body), null);
            assert.equal(View.isDestroyed(v.quoteLines), false);
            assert.ok(client.term.since(n).includes(BODY_TICKER), 'body ticker redrawn');

            type(client, 'z');
            assert.ok(v.message.getData().endsWith('z'));
            assert.equal(View.getInputFocusView(client), v.message);
        });

        it('quote builder cycles: listeners once each; keys to one form', () => {
            const ed = toBody(startCompose(editor()));
            const { client, v, vcs } = ed;
            const base = keyListeners(client);
            for (let i = 0; i < 3; ++i) {
                openQuote(ed);
                assert.deepEqual(attachedForms(vcs), ['quoteBuilder']);
                key(client, undefined, ESC);
                assert.deepEqual(attachedForms(vcs), ['body', 'footerEditor']);
            }
            assert.equal(keyListeners(client), base);
            [v.quoteLines, v.message, v.menu].forEach(view =>
                assert.equal(view.listenerCount('action'), 1)
            );
            assert.equal(v.message.listenerCount('edit position'), 1);
            assert.equal(timers.live(), 3);
        });
    });

    describe('help', () => {
        it('menu ? help: the dismissing key goes nowhere; the menu has the keys after', () => {
            const ed = toBody(startCompose(editor()));
            const { client, v, vcs } = ed;
            type(client, 'm');
            key(client, undefined, ESC);
            key(client, '?', undefined);

            //  under the help cover
            assert.ok(FormState.getFormCoverToken(vcs.footerEditorMenu));
            const n = client.term.out.length;
            timers.fireAll();
            assert.ok(
                !client.term.since(n).includes(HEADER_TICKER),
                'nothing under help'
            );

            key(client, 'x', undefined); //  dismiss
            assert.deepEqual(attachedForms(vcs), ['footerEditorMenu']);
            assert.equal(View.getInputFocusView(client), v.menu);
            assert.equal(v.message.getData(), 'm');
            assert.equal(v.menu.listenerCount('action'), 1);
        });

        it('Ctrl-O help from the body: the key is not typed; the body keeps the keys', () => {
            const { client, v, vcs } = toBody(startCompose(editor()));
            type(client, 'm');
            key(client, undefined, CTRL('o'));
            key(client, 'x', undefined); //  dismiss
            assert.equal(v.message.getData(), 'm');
            assert.deepEqual(attachedForms(vcs), ['body', 'footerEditor']);
            type(client, 'n');
            assert.equal(v.message.getData(), 'mn');
        });
    });

    describe('view mode', () => {
        function viewer() {
            const ed = editor({ mode: 'view' });
            ed.inst.switchToFooter();
            return ed;
        }

        it('the footer has the keys; header and body inactive, their tickers draw', () => {
            const { client, v, vcs } = viewer();
            assert.deepEqual(attachedForms(vcs), ['footerView']);
            assert.ok(FormState.isFormInactive(vcs.header));
            assert.ok(FormState.isFormInactive(vcs.body));
            const n = client.term.out.length;
            timers.fireAll();
            const sent = client.term.since(n);
            assert.ok(sent.includes(HEADER_TICKER));
            assert.ok(sent.includes(BODY_TICKER));
            assert.equal(View.getInputFocusView(client), v.viewMenu);
        });

        it('? help and back: the footer has the keys again, one listener', () => {
            const { client, v, vcs } = viewer();
            for (let i = 0; i < 3; ++i) {
                key(client, '?', undefined);
                key(client, 'x', undefined);
                assert.deepEqual(attachedForms(vcs), ['footerView']);
            }
            assert.equal(v.viewMenu.listenerCount('action'), 1);
            assert.equal(View.getInputFocusView(client), v.viewMenu);
        });

        it('Ctrl-F find and cancel: keys to the find field, then back to the footer', () => {
            const { client, v, vcs } = viewer();
            for (let i = 0; i < 3; ++i) {
                key(client, undefined, CTRL('f'));
                assert.deepEqual(attachedForms(vcs), ['footerFind']);
                assert.ok(FormState.getFormCoverToken(vcs.footerView));
                type(client, 'q');
                key(client, undefined, ESC);
                assert.deepEqual(attachedForms(vcs), ['footerView']);
                assert.ok(FormState.getFormCoverToken(vcs.footerFind));
            }
            assert.equal(v.viewMenu.listenerCount('action'), 1);
            assert.equal(v.find.listenerCount('action'), 1);
            assert.equal(View.getInputFocusView(client), v.viewMenu);
        });
    });

    //  Each of these left no form taking keys: the caller could only
    //  disconnect (#1151)
    describe('no form left without the keys (#1151)', () => {
        //  as stock ET3 (validate: validateNonEmpty)
        function nonEmpty(data, cb) {
            return cb(
                data && data.length > 0
                    ? null
                    : Errors.ValidationFailed(
                          'Field cannot be empty',
                          ErrorReasons.ValueTooShort
                      )
            );
        }

        function validated(ed) {
            ed.inst.messageAreaTag = 'general';
            ed.v.to.validate = nonEmpty;
            ed.v.subject.validate = nonEmpty;
            return ed;
        }

        it('Ctrl-A with the subject emptied: the subject takes the keys; Escape still works', () => {
            const ed = toBody(startCompose(validated(editor())));
            const { client, v, vcs } = ed;
            v.to.setText('bob');
            type(client, 'x');

            //  erase the subject, Escape back to the body (no check there)
            key(client, undefined, CTRL('a'));
            type(client, 'S');
            key(client, undefined, { name: 'backspace' });
            assert.equal(v.subject.getData(), '');
            key(client, undefined, ESC);
            assert.deepEqual(attachedForms(vcs), ['body', 'footerEditor']);

            key(client, undefined, CTRL('a'));
            assert.deepEqual(attachedForms(vcs), ['footerEditor', 'header']);
            assert.equal(View.getInputFocusView(client), v.subject);
            type(client, 'Hi');
            assert.equal(v.subject.getData(), 'Hi');
            assert.equal(v.message.getData(), 'x');

            //  Escape: back in the body, the subject as typed
            key(client, undefined, ESC);
            assert.deepEqual(attachedForms(vcs), ['body', 'footerEditor']);
            type(client, 'y');
            assert.equal(v.message.getData(), 'xy');
            assert.equal(v.subject.getData(), 'Hi');
        });

        it('Ctrl-A with To emptied and focused: the subject takes the keys', () => {
            const ed = toBody(startCompose(validated(editor())));
            const { client, v, vcs } = ed;
            assert.equal(vcs.header.focusedView, v.to);
            assert.equal(v.to.getData(), '');

            key(client, undefined, CTRL('a'));
            assert.deepEqual(attachedForms(vcs), ['footerEditor', 'header']);
            assert.equal(View.getInputFocusView(client), v.subject);
            assert.equal(v.to.hasFocus, false);
            type(client, 'Hi');
            assert.equal(v.subject.getData(), 'Hi');
        });

        it('Ctrl-A, then Enter on an empty subject: still checked, the subject keeps the keys', () => {
            const ed = toBody(startCompose(validated(editor())));
            const { client, v, vcs } = ed;
            v.to.setText('bob');
            key(client, undefined, CTRL('a'));
            key(client, '\r', { name: 'return' });
            assert.deepEqual(attachedForms(vcs), ['footerEditor', 'header']);
            assert.equal(View.getInputFocusView(client), v.subject);
            type(client, 'ok');
            assert.equal(v.subject.getData(), 'ok');
        });

        it('view mode find whose art fails: the footer gets its keys back', () => {
            const ed = editor({ mode: 'view' });
            const { client, inst, v, vcs } = ed;
            inst.switchToFooter();
            const prep = inst.prepViewControllerWithArt;
            inst.prepViewControllerWithArt = (name, formId, opts, cb) =>
                'footerFind' === name
                    ? cb(new Error('no art'))
                    : prep(name, formId, opts, cb);

            //  the footer row was erased before the art failed: its views
            //  are drawn again (the erase alone writes to that row too)
            let redraws = 0;
            const redrawAll = vcs.footerView.redrawAll.bind(vcs.footerView);
            vcs.footerView.redrawAll = () => {
                ++redraws;
                return redrawAll();
            };
            key(client, undefined, CTRL('f'));
            assert.equal(redraws, 1, 'footer views drawn again');
            assert.deepEqual(attachedForms(vcs), ['footerView']);
            assert.equal(View.getInputFocusView(client), v.viewMenu);
            assert.equal(inst.getFooterName(), 'footerView');
            const before = v.viewMenu.getData();
            key(client, undefined, { name: 'right arrow' });
            assert.notEqual(v.viewMenu.getData(), before, 'menu moved');

            //  ? help (needs the footer shown to be the view footer)
            key(client, '?', undefined);
            key(client, 'x', undefined);
            assert.deepEqual(attachedForms(vcs), ['footerView']);
        });

        it('edit mode find whose art fails: the body has the keys; Escape opens the menu', () => {
            const { client, inst, v, vcs } = toBody(startCompose(editor()));
            const prep = inst.prepViewControllerWithArt;
            inst.prepViewControllerWithArt = (name, formId, opts, cb) =>
                'footerFind' === name
                    ? cb(new Error('no art'))
                    : prep(name, formId, opts, cb);

            const mark = client.term.out.length;
            key(client, undefined, CTRL('f'));
            assert.ok(
                client.term.since(mark).includes(FOOTER_TICKER),
                'footer drawn again'
            );
            assert.deepEqual(attachedForms(vcs), ['body', 'footerEditor']);
            type(client, 'a');
            assert.equal(v.message.getData(), 'a');

            //  the footer shown is still the editor's: Escape is the menu
            key(client, undefined, ESC);
            assert.deepEqual(attachedForms(vcs), ['footerEditorMenu']);
        });

        it('find closed, the previous footer art fails: the body gets the keys', () => {
            const { client, inst, v, vcs } = toBody(startCompose(editor()));
            key(client, undefined, CTRL('f'));
            assert.deepEqual(attachedForms(vcs), ['footerFind']);
            const prep = inst.prepViewControllerWithArt;
            inst.prepViewControllerWithArt = (name, formId, opts, cb) =>
                'footerEditor' === name
                    ? cb(new Error('no art'))
                    : prep(name, formId, opts, cb);

            const mark = client.term.out.length;
            key(client, undefined, ESC);
            assert.ok(
                client.term.since(mark).includes(FOOTER_TICKER),
                'footer drawn again'
            );
            assert.ok(vcs.body.attached, 'body has the keys');
            assert.equal(vcs.footerFind.attached, false);
            assert.equal(View.getInputFocusView(client), v.message);
            type(client, 'a');
            assert.equal(v.message.getData(), 'a');
        });

        it('upload whose transfer menu cannot be opened: the menu gets its keys back', done => {
            const { client, inst, v, vcs } = toBody(startCompose(editor()));
            key(client, undefined, ESC); //  the menu
            inst.gotoMenu = (name, opts, cb) => cb(new Error('no such menu'));

            inst.menuMethods.editModeMenuUpload({}, {}, err => {
                try {
                    assert.ok(err, 'the error is passed on');
                    assert.deepEqual(attachedForms(vcs), ['footerEditorMenu']);
                    assert.equal(FormState.getFormCoverToken(vcs.footerEditorMenu), null);
                    assert.equal(View.getInputFocusView(client), v.menu);
                    const before = v.menu.getData();
                    key(client, undefined, { name: 'right arrow' });
                    assert.notEqual(v.menu.getData(), before, 'menu moved');
                    done();
                } catch (e) {
                    done(e);
                } finally {
                    if (inst._pendingTempUploadDir) {
                        fs.rmSync(inst._pendingTempUploadDir, {
                            recursive: true,
                            force: true,
                        });
                    }
                }
            });
        });

        it('menu ? help whose editor redraw fails: the menu gets its keys back', () => {
            const { client, inst, v, vcs } = toBody(startCompose(editor()));
            key(client, undefined, ESC); //  the menu
            key(client, '?', undefined);
            inst.displayAsset = (art, opts, cb) => cb(new Error('no art'));
            key(client, 'x', undefined); //  dismiss
            assert.deepEqual(attachedForms(vcs), ['footerEditorMenu']);
            assert.equal(View.getInputFocusView(client), v.menu);
        });

        it('quote builder that fails to open: back to the menu, which has the keys', () => {
            const ed = toBody(startCompose(editor()));
            const { client, inst, v, vcs } = ed;
            type(client, 'm');
            inst.replyToMessage.getQuoteLines = (opts, cb) => cb(new Error('no lines'));
            key(client, undefined, ESC); //  the menu
            inst.menuMethods.editModeMenuQuote({}, {}, () => {});

            assert.deepEqual(attachedForms(vcs), ['footerEditorMenu']);
            assert.equal(View.getInputFocusView(client), v.menu);
            assert.equal(FormState.getFormCoverToken(vcs.body), null, 'body uncovered');
            assert.ok(FormState.isFormInactive(vcs.body));

            //  Escape: back to the body
            key(client, undefined, ESC);
            assert.deepEqual(attachedForms(vcs), ['body', 'footerEditor']);
            type(client, 'n');
            assert.equal(v.message.getData(), 'mn');
        });
    });

    describe('retries after a failed open (#1151)', () => {
        it('quote builder whose form fails to load: the next open starts from scratch', () => {
            const ed = toBody(startCompose(editor()));
            const { client, inst, vcs } = ed;
            //  no ready-made form: it is built, and fails to load, each time
            vcs.quoteBuilder.destroy();
            delete vcs.quoteBuilder;
            let loads = 0;
            const saved = ViewController.prototype.loadFromMenuConfig;
            ViewController.prototype.loadFromMenuConfig = function (opts, cb) {
                ++loads;
                return cb(new Error('no form'));
            };
            const uncaught = [];
            const onUncaught = e => uncaught.push(e);
            process.on('uncaughtException', onUncaught);
            try {
                key(client, undefined, ESC); //  the menu
                for (let i = 1; i <= 2; ++i) {
                    inst.menuMethods.editModeMenuQuote({}, {}, () => {});
                    assert.equal(loads, i, 'loaded again, not reused');
                    assert.equal(vcs.quoteBuilder, undefined);
                    assert.deepEqual(attachedForms(vcs), ['footerEditorMenu']);
                }
            } finally {
                ViewController.prototype.loadFromMenuConfig = saved;
                process.removeListener('uncaughtException', onUncaught);
            }
            assert.deepEqual(uncaught, []);
        });

        it('Ctrl-A after an emptied subject was refused: the old error text is cleared', () => {
            const ed = toBody(startCompose(editor()));
            const { client, vcs } = ed;
            let cleared = 0;
            const getView = vcs.header.getView.bind(vcs.header);
            vcs.header.getView = id =>
                4 === id ? { clearText: () => ++cleared } : getView(id);

            key(client, undefined, CTRL('a'));
            assert.equal(cleared, 1);
        });
    });

    //
    //  Escape from the header goes to the body without validating, so a
    //  message could be saved with an empty subject or To (#1265).
    //
    describe('save with an empty header field (#1265)', () => {
        let areaConfig;
        let AreaPostFSEModule;

        before(() => {
            areaConfig = configModule._pushTestConfig(
                Object.assign({}, MENU_CONFIG, {
                    messageConferences: { c: { areas: { a: {} } } },
                })
            );
            AreaPostFSEModule = require('../core/msg_area_post_fse.js').getModule;
        });
        after(() => {
            configModule._popTestConfig(areaConfig);
        });

        const REQUIRED = 'Field cannot be empty';

        //  the stock validators of the header, and the message line
        function compose(opts) {
            const ed = makeEditor(AreaPostFSEModule, opts);
            const errMsg = new TextView({
                client: ed.client,
                id: 4,
                position: { row: 4, col: 10 },
                dimens: { width: 30 },
            });
            ed.vcs.header.addView(errMsg);
            ed.v.errMsg = errMsg;
            ed.v.to.validate = (data, cb) =>
                cb(
                    data && data.length > 0
                        ? null
                        : Errors.ValidationFailed(REQUIRED, ErrorReasons.ValueTooShort)
                );
            ed.v.subject.validate = validateMessageSubject;
            ed.inst.messageAreaTag = 'a';

            return ed;
        }

        function fill(v, to, subject) {
            v.to.setText(to);
            v.subject.setText(subject);
        }

        it('an empty subject: the save is refused, with the message shown and the subject focused', () => {
            const { client, inst, v, vcs } = toBody(startCompose(compose()));
            fill(v, 'All', '');
            v.message.setText('body text');

            //  Escape menu, then Save
            key(client, undefined, ESC);
            assert.equal(inst.footerMode, 'editorMenu');
            const calls = [];
            inst.getMessage = cb => {
                calls.push(1);
                return cb(new Error('stop here'));
            };
            let result;
            inst.menuMethods.editModeMenuSave({}, {}, (...a) => (result = a));

            assert.equal(calls.length, 0, 'nothing was built or saved');
            assert.deepEqual(result, [null], 'the editor stays open, no error');
            assert.ok(v.errMsg.getData().includes('Subject too short'));
            assert.equal(inst.footerMode, 'editor');
            assert.equal(v.subject.hasFocus, true);
            assert.deepEqual(attachedForms(vcs), ['footerEditor', 'header']);

            //  a key goes to the subject, and Escape returns to the body
            type(client, 'Hello');
            assert.equal(v.subject.getData(), 'Hello');
            assert.equal(v.message.getData(), 'body text');
            key(client, undefined, ESC);
            assert.deepEqual(attachedForms(vcs), ['body', 'footerEditor']);
        });

        it('Ctrl-S with an empty subject is refused the same way', () => {
            const { inst, v, vcs } = toBody(startCompose(compose()));
            fill(v, 'All', '');
            const calls = [];
            inst.getMessage = cb => {
                calls.push(1);
                return cb(new Error('stop here'));
            };
            inst.menuMethods.editModeQuickSave({}, {}, () => {});
            assert.equal(calls.length, 0);
            assert.equal(v.subject.hasFocus, true);
            assert.deepEqual(attachedForms(vcs), ['footerEditor', 'header']);
        });

        it('an empty To is refused, with To focused', () => {
            const { inst, v } = toBody(startCompose(compose()));
            fill(v, '', 'A subject');
            const calls = [];
            inst.getMessage = cb => {
                calls.push(1);
                return cb(new Error('stop here'));
            };
            inst.menuMethods.editModeMenuSave({}, {}, () => {});
            assert.equal(calls.length, 0);
            assert.ok(v.errMsg.getData().includes(REQUIRED));
            assert.equal(v.to.hasFocus, true);
        });

        it('the refusal does not depend on the validation listener', () => {
            const { inst, v } = toBody(startCompose(compose()));
            fill(v, 'All', '');
            delete inst.menuMethods.viewValidationListener;
            const calls = [];
            inst.getMessage = cb => {
                calls.push(1);
                return cb(new Error('stop here'));
            };
            let result;
            inst.menuMethods.editModeMenuSave({}, {}, (...a) => (result = a));
            assert.equal(calls.length, 0);
            assert.deepEqual(result, [null]);
            assert.equal(v.subject.hasFocus, true);
        });

        it('no editor footer to show: the save is refused and one form takes the keys', () => {
            const { client, inst, v, vcs } = toBody(startCompose(compose()));
            fill(v, 'All', '');
            key(client, undefined, ESC);
            inst.prepViewControllerWithArt = (name, formId, opts, cb) =>
                cb(new Error('no art'));
            const calls = [];
            inst.getMessage = cb => {
                calls.push(1);
                return cb(new Error('stop here'));
            };
            let result;
            inst.menuMethods.editModeMenuSave({}, {}, (...a) => (result = a));
            assert.equal(calls.length, 0);
            assert.deepEqual(result, [null]);
            assert.equal(attachedForms(vcs).length, 1, attachedForms(vcs).join());
            assert.equal(inst.footerMode, 'editorMenu', 'mode as before');
        });

        it('a recipient already resolved (toUserId): the To text is not looked up on save', () => {
            const { inst, v } = toBody(startCompose(compose()));
            inst.toUserId = 7;
            //  as a lookup of a renamed or deleted user would
            v.to.validate = (data, cb) =>
                cb(Errors.ValidationFailed('No such user', ErrorReasons.ValueInvalid));
            fill(v, 'Gone', 'A subject');
            const calls = [];
            inst.getMessage = cb => {
                calls.push(1);
                return cb(new Error('stop here'));
            };
            inst.menuMethods.editModeMenuSave({}, {}, () => {});
            assert.equal(calls.length, 1, 'goes on to build the message');

            //  an emptied To is still refused
            v.to.setText('');
            inst.menuMethods.editModeMenuSave({}, {}, () => {});
            assert.equal(calls.length, 1);
            assert.equal(v.to.hasFocus, true);
        });

        it('left during async header validation: nothing is saved', () => {
            const { inst, v, vcs } = toBody(startCompose(compose()));
            fill(v, 'All', 'A subject');
            vcs.header.validateView = (view, cb) => {
                inst.leave();
                return cb(null);
            };
            const calls = [];
            inst.getMessage = cb => {
                calls.push(1);
                return cb(new Error('stop here'));
            };
            inst.menuMethods.editModeMenuSave({}, {}, () => {});
            assert.equal(calls.length, 0, 'getMessage ran after the menu was left');
            assert.equal(v.errMsg.getData(), '', 'nothing written to the views');
        });

        it('left while the editor footer is shown: the header is not given the keys', () => {
            const { client, inst, v } = toBody(startCompose(compose()));
            fill(v, 'All', '');
            key(client, undefined, ESC);
            inst.prepViewControllerWithArt = (name, formId, opts, cb) => {
                inst.leave();
                return cb(null);
            };
            const calls = [];
            inst.getMessage = cb => {
                calls.push(1);
                return cb(new Error('stop here'));
            };
            inst.menuMethods.editModeMenuSave({}, {}, () => {});
            assert.equal(calls.length, 0);
            assert.ok(!inst._changingSubject, 'header focus was not set up');
        });

        it('a filled header: the save goes on to build the message', () => {
            const { inst, v } = toBody(startCompose(compose()));
            fill(v, 'All', 'A subject');
            const calls = [];
            inst.getMessage = cb => {
                calls.push(1);
                return cb(new Error('stop here'));
            };
            let result;
            inst.menuMethods.editModeMenuSave({}, {}, (...a) => (result = a));
            assert.equal(calls.length, 1);
            assert.equal(result[0].message, 'stop here');
            assert.equal(v.errMsg.getData(), 'stop here');
        });
    });

    describe('leave()', () => {
        it('destroys every form, the covered and inactive ones too', () => {
            const ed = toBody(startCompose(editor()));
            const { client, vcs } = ed;
            key(client, undefined, ESC);
            key(client, undefined, ESC);
            ed.inst.leave();
            Object.keys(vcs).forEach(name =>
                assert.ok(FormState.isFormDestroyed(vcs[name]), name)
            );
            assert.equal(timers.live(), 0, 'every ticker stopped');
            assert.equal(View.isBackgroundDrawSuspended(client), false);
        });
    });

    describe('MultiLineEditTextView blur', () => {
        it('a pending pipe code collapse is drawn at blur, not after the menu has the keys', () => {
            const { client, v } = toBody(startCompose(editor()));
            const saved = {
                setTimeout: global.setTimeout,
                clearTimeout: global.clearTimeout,
            };
            const pending = new Map();
            let next = 1;
            global.setTimeout = fn => {
                pending.set(next, fn);
                return next++;
            };
            global.clearTimeout = id => pending.delete(id);
            try {
                type(client, '|12x'); //  a code, then a key past it
                assert.equal(pending.size, 1, 'collapse scheduled');
                const n = client.term.out.length;
                key(client, undefined, ESC); //  the menu
                assert.equal(pending.size, 0, 'nothing left to fire later');
                assert.ok(
                    client.term.out.length > n,
                    'the row was collapsed (drawn) at blur'
                );
                assert.equal(v.message._pipeCodeExpanded, false);
            } finally {
                Object.assign(global, saved);
            }
            assert.equal(View.getInputFocusView(client), v.menu);
        });
    });
});
