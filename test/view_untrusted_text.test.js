'use strict';

//
//  Single-row and list views draw text that may come from elsewhere (FTN,
//  QWK, NNTP and ActivityPub subjects, user and file names): once its pipe
//  codes are rendered, only text and colour reach the terminal (#1248).
//

const { strict: assert } = require('assert');

const { TextView } = require('../core/text_view.js');
const { EditTextView } = require('../core/edit_text_view.js');
const { MaskEditTextView } = require('../core/mask_edit_text_view.js');
const { VerticalMenuView } = require('../core/vertical_menu_view.js');
const { HorizontalMenuView } = require('../core/horizontal_menu_view.js');
const { FullMenuView } = require('../core/full_menu_view.js');
const { SpinnerMenuView } = require('../core/spinner_menu_view.js');
const { TableView } = require('../core/table_view.js');
const { StatusBarView } = require('../core/status_bar_view.js');
const { TickerView } = require('../core/ticker_view.js');
const { formatThemeText } = require('../core/predefined_mci.js');
const UserProps = require('../core/user_property.js');
const { ToggleMenuView } = require('../core/toggle_menu_view.js');

const ESC = '\x1b';
const CSI = `${ESC}[`;
const BEL = '\x07';

//  One of each kind: DL, ED, SU, window op, ECH, VPA, IND, RIS, BS, VT, FF,
//  BEL, OSC, C1 CSI, alternate screen, DECALN, and a colour (kept)
const HOSTILE =
    `A${CSI}MB${CSI}2JC${CSI}5SD${CSI}8;1;1tE${CSI}5XF${CSI}3dG${ESC}DH${ESC}cI` +
    `\x08J\x0bK\x0cL${BEL}M${ESC}]0;t${BEL}N\x9b2JO${CSI}?1049hP${ESC}#8Q${CSI}1;31mR`;
const HOSTILE_TEXT = 'ABCDEFGHIJKLMNOPQR';

//  |links|: a terminal that draws OSC 8 hyperlinks
function makeClient(termWidth = 80, { links = false } = {}) {
    const writes = [];
    return {
        terminalSupports: q => links && 'osc8_hyperlink' === q,
        term: {
            termWidth,
            termHeight: 25,
            outputEncoding: 'cp437',
            write: s => writes.push(String(s)),
            rawWrite: s => writes.push(String(s)),
        },
        log: {
            trace() {},
            debug() {},
            info() {},
            warn() {},
            error() {},
            fatal() {},
        },
        writes,
    };
}

/* eslint-disable no-control-regex */
//  What a view writes for itself: cursor position, colour, cursor shown or
//  hidden, erase to the end of the line
const VIEW_OWN = /\x1b\[\d+;\d+H|\x1b\[[0-9;]*m|\x1b\[\?25[hl]|\x1b\[[0-2]?K/g;
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
/* eslint-enable no-control-regex */

//  Everything |client| was sent, less what the view writes for itself: no
//  control character may be left
function assertOnlyText(client, label) {
    const rest = client.writes.join('').replace(VIEW_OWN, '');
    const m = CONTROL.exec(rest);
    assert.equal(
        m,
        null,
        `${label}: control ${m && JSON.stringify(m[0])} in ${JSON.stringify(rest)}`
    );
    return rest;
}

const drawn = client => client.writes.join('').replace(VIEW_OWN, '');

describe('Views: text from elsewhere (#1248)', function () {
    describe('TextView', function () {
        function makeTextView(width = 60, opts = {}) {
            const client = makeClient();
            const view = new TextView(
                Object.assign(
                    {
                        client,
                        id: 1,
                        position: { row: 1, col: 1 },
                        dimens: { width },
                    },
                    opts
                )
            );
            client.writes.length = 0;
            return { client, view };
        }

        it('draws only the text and colour of the hostile string', function () {
            const { client, view } = makeTextView();
            view.setText(HOSTILE);
            const rest = assertOnlyText(client, 'TextView');
            assert.ok(rest.includes(HOSTILE_TEXT), rest);
            assert.ok(client.writes.join('').includes(`${CSI}1;31mR`));
        });

        it('a cursor code in the text does not move the cursor', function () {
            const { client, view } = makeTextView();
            view.setText('|CU05x');
            assert.ok(!client.writes.join('').includes(`${CSI}5A`));
            assert.ok(drawn(client).startsWith('x'));
        });

        it('a cursor forward code stays a move', function () {
            const { client, view } = makeTextView();
            view.setText('a|CF03b');
            assert.ok(client.writes.join('').includes(`a${CSI}3Cb`), drawn(client));
        });

        it('a cursor forward in text from elsewhere stops at the right edge', function () {
            const { client, view } = makeTextView(10);
            view.setText('ab|CF99cd');
            const all = client.writes.join('');
            assert.ok(all.includes(`ab${CSI}8C`), JSON.stringify(all));
            assert.ok(!all.includes(`${CSI}99C`), JSON.stringify(all));
            //  focused without horizScroll: nothing cuts the text, the
            //  move is still kept inside the view
            const fixed = makeTextView(10, { horizScroll: false });
            fixed.view.setText('ab|CF09cd|CF09ef');
            fixed.view.setFocus(true);
            fixed.client.writes.length = 0;
            fixed.view.redraw();
            const out = fixed.client.writes.join('');
            const n = [...out.matchAll(/\x1b\[(\d+)C/g)].map(m => +m[1]);
            assert.deepEqual(n, [8], JSON.stringify(out));
        });

        it('a cursor forward across a width cut is shortened', function () {
            const { client, view } = makeTextView(6);
            view.setText('ab|CF09cd');
            assert.ok(client.writes.join('').includes(`ab${CSI}4C`), drawn(client));
            const strUtil = require('../core/string_util.js');
            assert.equal(strUtil.renderCut(`ab${CSI}9Ccd`, 6), `ab${CSI}4C`);
            assert.equal(strUtil.renderCut(`ab${CSI}9Ccd`, 2), 'ab');
            assert.equal(
                strUtil.renderSubstr(`ab${CSI}9Ccd`, 4, 4, { dialect: 'ansi' }),
                `${CSI}4C`
            );
        });

        it('a TAB is a space', function () {
            const { view } = makeTextView();
            view.setText('a\tb');
            assert.equal(view.getData(), 'a b');
        });
    });

    describe('EditTextView', function () {
        it('a reply subject set into the field keeps no controls', function () {
            const client = makeClient();
            const view = new EditTextView({
                client,
                id: 1,
                position: { row: 1, col: 1 },
                dimens: { width: 70 },
                maxLength: 200,
            });
            client.writes.length = 0;
            view.setText(`RE: ${HOSTILE}`);
            assert.ok(!CONTROL.test(view.getData().replace(VIEW_OWN, '')));
            assert.ok(view.getData().replace(VIEW_OWN, '').includes(HOSTILE_TEXT));
            assertOnlyText(client, 'EditTextView');
        });
    });

    describe('EditTextView: plain text only', function () {
        it('holds no escape, colour included, and a cut leaves no part of one', function () {
            const client = makeClient();
            const view = new EditTextView({
                client,
                id: 1,
                position: { row: 1, col: 1 },
                dimens: { width: 30 },
                maxLength: 6,
            });
            view.setText(`RE: ${CSI}1;31mhello`);
            assert.equal(view.getData(), 'RE: he');
            view.setText(`ab${CSI}31mcd`);
            assert.ok(!view.getData().includes(ESC));
        });

        it('a mask field takes a value with colour in it as its text', function () {
            const client = makeClient();
            const view = new MaskEditTextView({
                client,
                id: 1,
                position: { row: 1, col: 1 },
                maskPattern: '####',
            });
            view.setText(`${CSI}31m1990`);
            assert.equal(view.getData(), '1990');
        });
    });

    describe('MaskEditTextView', function () {
        it('an any-character slot takes no VT or FF', function () {
            const client = makeClient();
            const view = new MaskEditTextView({
                client,
                id: 1,
                position: { row: 1, col: 1 },
                maskPattern: '&&&&&',
            });
            view.setText('a\x0bb\x0cc');
            assert.equal(view.getData(), 'abc');
        });
    });

    describe('menus', function () {
        function makeMenu(Cls, opts = {}) {
            const client = makeClient();
            const { itemFormat, focusItemFormat } = opts;
            delete opts.itemFormat;
            delete opts.focusItemFormat;
            const view = new Cls(
                Object.assign(
                    {
                        client,
                        id: 1,
                        position: { row: 2, col: 1 },
                        dimens: { width: 60, height: 3 },
                    },
                    opts
                )
            );
            if (itemFormat) {
                view.setPropertyValue('itemFormat', itemFormat);
            }
            if (focusItemFormat) {
                view.setPropertyValue('focusItemFormat', focusItemFormat);
            }
            return { client, view };
        }

        for (const Cls of [VerticalMenuView, HorizontalMenuView, FullMenuView]) {
            it(`${Cls.name}: string items draw only text and colour`, function () {
                const { client, view } = makeMenu(Cls);
                view.setItems([HOSTILE, 'two']);
                client.writes.length = 0;
                view.redraw();
                const rest = assertOnlyText(client, Cls.name);
                assert.ok(rest.includes(HOSTILE_TEXT), rest);
            });

            it(`${Cls.name}: complex items draw only text and colour`, function () {
                const { client, view } = makeMenu(Cls, {
                    itemFormat: '{subject} {fileName}',
                    focusItemFormat: '|15{subject} {fileName}',
                });
                const items = [
                    { subject: HOSTILE, fileName: 'X\r\nY\tZ' },
                    { subject: 'plain', fileName: 'f.zip' },
                ];
                view.setItems(items);
                client.writes.length = 0;
                view.redraw();
                const rest = assertOnlyText(client, Cls.name);
                assert.ok(rest.includes(HOSTILE_TEXT), rest);
                //  the item objects are the caller's: unchanged
                assert.equal(view.getItem(0).subject, HOSTILE);
                assert.equal(view.getItem(0).fileName, 'X\r\nY\tZ');
            });
        }

        it('VerticalMenuView: a line break or TAB in an item is a space', function () {
            const { client, view } = makeMenu(VerticalMenuView, {
                itemFormat: '{text}',
            });
            view.setItems([{ text: 'ab\r\ncd\tef' }]);
            client.writes.length = 0;
            view.redraw();
            assert.ok(drawn(client).includes('ab  cd ef'), drawn(client));
        });

        //  no width (0: a %TL or %HM from art without one): the room left
        //  on the terminal row
        it('views with no width keep the move, inside the terminal row', function () {
            const tl = makeClient();
            const text = new TextView({
                client: tl,
                id: 1,
                position: { row: 2, col: 10 },
            });
            assert.equal(text.dimens.width, 0);
            text.setText('Node|CF031 of|CF025');
            assert.ok(tl.writes.join('').includes(`Node${CSI}3C1 of${CSI}2C5`));

            const edge = makeClient();
            const near = new TextView({
                client: edge,
                id: 1,
                position: { row: 2, col: 75 },
            });
            near.setText('a|CF20b'); //  its default maxLength (termWidth - col) cuts it
            const nearOut = edge.writes.join('');
            assert.ok(nearOut.includes(`a${CSI}4C`), JSON.stringify(nearOut));
            assert.ok(!nearOut.includes(`${CSI}20C`), JSON.stringify(nearOut));

            const hm = makeClient();
            const menu = new HorizontalMenuView({
                client: hm,
                id: 1,
                position: { row: 2, col: 10 },
            });
            menu.setItems(['Yes|CF03!', 'No']);
            menu.setFocus(true);
            hm.writes.length = 0;
            menu.redraw();
            assert.ok(
                hm.writes.join('').includes(`Yes${CSI}3C!`),
                JSON.stringify(hm.writes)
            );

            const sb = makeClient();
            const status = new StatusBarView({
                client: sb,
                id: 1,
                position: { row: 2, col: 10 },
                text: '',
                refreshInterval: 0,
            });
            status.setText('a|CF03b');
            assert.ok(
                sb.writes.join('').includes(`a${CSI}3Cb`),
                JSON.stringify(sb.writes)
            );
        });

        for (const Cls of [
            VerticalMenuView,
            HorizontalMenuView,
            SpinnerMenuView,
            FullMenuView,
        ]) {
            it(`${Cls.name}: a focus item frame keeps its move inside the view`, function () {
                const { client, view } = makeMenu(Cls, {
                    position: { row: 2, col: 10 },
                    dimens: { width: 12, height: 2 },
                    itemFormat: '{text}',
                });
                view.setPropertyValue('focusItemFrames', ['[{text}]', '<{text}>']);
                view.setItems([{ text: `ab${CSI}60Ccd` }, { text: 'x' }]);
                view.setFocus(true);
                client.writes.length = 0;
                view.redraw();
                const all = client.writes.join('');
                const furthest = furthestMove(all);
                assert.ok(furthest <= 22, `${furthest}: ${JSON.stringify(all)}`);
                view.destroy && view.destroy();
            });
        }

        it('HorizontalMenuView: an item laid out past the right edge gets no move', function () {
            const { client, view } = makeMenu(HorizontalMenuView, {
                position: { row: 2, col: 30 },
                dimens: { width: 8, height: 1 },
            });
            view.setItems(['abcdefghij', 'x|CF20y']);
            client.writes.length = 0;
            view.redraw();
            const all = client.writes.join('');
            assert.ok(!/\x1b\[\d+C/.test(all), JSON.stringify(all));
        });

        it('VerticalMenuView: cursor up goes, cursor forward stays a move', function () {
            const { client, view } = makeMenu(VerticalMenuView);
            view.setItems(['|CU03up', 'a|CF03b']);
            client.writes.length = 0;
            view.redraw();
            const all = client.writes.join('');
            assert.ok(!all.includes(`${CSI}3A`), all);
            assert.ok(all.includes(`a${CSI}3Cb`), all);
        });

        //  the furthest column a cursor forward in |out| takes the cursor to
        //  (1-based; just past a view's last column is its edge)
        function furthestMove(out) {
            const re =
                /\x1b\[(\d+);(\d+)H|\x1b\[(\d*)C|\x1b\[[0-9;?]*[A-Za-z]|([^\x1b])/g;
            let col = 1;
            let furthest = 0;
            let m;
            while ((m = re.exec(out))) {
                if (undefined !== m[2]) {
                    col = +m[2];
                } else if (undefined !== m[3]) {
                    col += '' === m[3] ? 1 : +m[3];
                    furthest = Math.max(furthest, col);
                } else if (undefined !== m[4]) {
                    col += 1;
                }
            }
            return furthest;
        }

        for (const Cls of [
            VerticalMenuView,
            HorizontalMenuView,
            SpinnerMenuView,
            FullMenuView,
        ]) {
            for (const col of [1, 30]) {
                it(`${Cls.name} at column ${col}: a cursor forward stops at the view's right edge`, function () {
                    const { client, view } = makeMenu(Cls, {
                        position: { row: 2, col },
                        dimens: { width: 12, height: 2 },
                    });
                    view.setItems(['ab|CF99cd', 'x|CF05y']);
                    view.setFocus(true);
                    client.writes.length = 0;
                    view.redraw();
                    const all = client.writes.join('');
                    const furthest = furthestMove(all);
                    assert.ok(furthest > 0, JSON.stringify(all));
                    assert.ok(
                        furthest <= col + 12,
                        `${furthest}: ${JSON.stringify(all)}`
                    );
                });
            }
        }

        it('a focus item frame renders only text and colour', function () {
            const { view } = makeMenu(VerticalMenuView, { itemFormat: '{subject}' });
            view.setItems([{ subject: HOSTILE }]);
            const frame = view.renderFocusItemFrame(view.getItem(0), '|15{subject}');
            assert.ok(!CONTROL.test(frame.replace(VIEW_OWN, '')), JSON.stringify(frame));
            assert.ok(frame.replace(VIEW_OWN, '').includes(HOSTILE_TEXT));
        });

        it('SpinnerMenuView: complex items draw only text and colour', function () {
            const { client, view } = makeMenu(SpinnerMenuView, {
                dimens: { width: 60, height: 1 },
                itemFormat: '{subject}',
            });
            view.setItems([{ subject: HOSTILE }]);
            client.writes.length = 0;
            view.redraw();
            const rest = assertOnlyText(client, 'SpinnerMenuView');
            assert.ok(rest.includes(HOSTILE_TEXT), rest);
        });

        it('ToggleMenuView: object items with their own text draw only text', function () {
            const { client, view } = makeMenu(ToggleMenuView, {
                dimens: { width: 30, height: 1 },
            });
            view.setItems([{ text: `A${CSI}2JB${CSI}5A` }, { text: 'two' }]);
            client.writes.length = 0;
            view.redraw();
            const rest = assertOnlyText(client, 'ToggleMenuView');
            assert.ok(rest.includes('AB'), rest);
            //  the stored item is the caller's
            assert.equal(view.getItem(0).text, `A${CSI}2JB${CSI}5A`);
        });

        for (const Cls of [VerticalMenuView, HorizontalMenuView, FullMenuView]) {
            it(`${Cls.name}: an object item with no focus text draws only text`, function () {
                const { client, view } = makeMenu(Cls);
                view.setItems([{ text: 'one' }, { text: `A${CSI}2JB${ESC}]0;t${BEL}C` }]);
                view.setFocusItems(['ONE']); //  fewer than the items
                view.setFocus(true);
                view.setFocusItemIndex(1);
                client.writes.length = 0;
                view.redraw();
                const rest = assertOnlyText(client, Cls.name);
                assert.ok(rest.includes('ABC'), rest);
            });
        }

        it("drawnItemText(): an item's own text as one clean row", function () {
            const { view } = makeMenu(VerticalMenuView);
            assert.equal(
                view.drawnItemText({ text: `a\tb\r\nc${CSI}2Jd${CSI}31me` }),
                `a b  cd${CSI}31me`
            );
            assert.equal(view.drawnItemText({ text: 5 }), '5');
            assert.equal(view.drawnItemText({}), '');
            assert.equal(view.drawnItemText(undefined), '');
        });

        //  a string begun in one field, ended in a later one: the format's
        //  own text between them stays
        const SPAN_ITEM = { subject: `${ESC}]0;`, from: `bob${BEL}`, n: 7 };
        for (const Cls of [VerticalMenuView, HorizontalMenuView, SpinnerMenuView]) {
            it(`${Cls.name}: a sequence begun in one field takes none of the format`, function () {
                const { client, view } = makeMenu(Cls, {
                    itemFormat: '{subject} by {from} #{n}',
                });
                view.setItems([Object.assign({}, SPAN_ITEM)]);
                client.writes.length = 0;
                view.redraw();
                const rest = assertOnlyText(client, Cls.name);
                assert.ok(rest.includes('0; by bob #7'), rest);
                assert.equal(view.items[0].subject, SPAN_ITEM.subject, 'stored as given');
            });
        }

        it('setFocusItems: draws only text and colour', function () {
            const { client, view } = makeMenu(VerticalMenuView);
            view.setItems(['one']);
            view.setFocusItems([HOSTILE]);
            view.setFocus(true);
            client.writes.length = 0;
            view.redraw();
            assertOnlyText(client, 'focusItems');
        });
    });

    describe('TableView', function () {
        it('cells and the header draw only text and colour', function () {
            const client = makeClient();
            const view = new TableView({
                client,
                id: 1,
                position: { row: 1, col: 1 },
                dimens: { width: 70, height: 4 },
                header: true,
                columns: {
                    subject: { width: 40, pipeCodes: true, label: `Subj${CSI}2J` },
                    from: { width: 20, format: '{from}' },
                },
            });
            view.setItems([{ subject: HOSTILE, from: `x${CSI}5Ay` }]);
            client.writes.length = 0;
            view.redraw();
            const rest = assertOnlyText(client, 'TableView');
            assert.ok(rest.includes('Subj'), rest);
            assert.ok(rest.includes('xy'), rest);
        });
    });

    describe('cursor forward in tables and the ticker', function () {
        const moves = out => [...out.matchAll(/\x1b\[(\d+)C/g)].map(m => +m[1]);

        it('TableView: a cell keeps the move, cut to the cell', function () {
            const client = makeClient();
            const view = new TableView({
                client,
                id: 1,
                position: { row: 1, col: 1 },
                dimens: { width: 30, height: 2 },
                columns: { subject: { width: 8, pipeCodes: true }, from: { width: 6 } },
            });
            view.setItems([{ subject: 'ab|CF99cd', from: 'bob' }]);
            client.writes.length = 0;
            view.redraw();
            const all = client.writes.join('');
            assert.ok(all.includes(`ab${CSI}6C`), JSON.stringify(all));
            assert.deepEqual(moves(all), [6]);
        });

        it('TableView: a wrapped cell gets spaces (the wrap counts characters)', function () {
            const client = makeClient();
            const view = new TableView({
                client,
                id: 1,
                position: { row: 1, col: 1 },
                dimens: { width: 30, height: 3 },
                columns: { subject: { width: 8, maxLines: 2, pipeCodes: true } },
            });
            view.setItems([{ subject: 'ab|CF03cd' }]);
            client.writes.length = 0;
            view.redraw();
            const all = client.writes.join('');
            assert.deepEqual(moves(all), []);
            assert.ok(drawn(client).includes('ab   cd'), drawn(client));
        });

        it('TableView: a row format keeps the move inside the view', function () {
            const client = makeClient();
            const view = new TableView({
                client,
                id: 1,
                position: { row: 1, col: 1 },
                dimens: { width: 10, height: 2 },
                itemFormat: '{subject}',
            });
            view.setItems([{ subject: 'ab|CF99cd' }]);
            client.writes.length = 0;
            view.redraw();
            moves(client.writes.join('')).forEach(n => assert.ok(n <= 8));
        });

        //  a ticker scrolls: nothing would erase the cells a move skipped,
        //  so cursor forward is the spaces it moves over, in every motion
        for (const motion of ['left', 'right', 'bounce', 'reveal', 'typewriter']) {
            it(`TickerView (${motion}): a cursor forward is spaces, so nothing smears`, function () {
                const client = makeClient();
                const view = new TickerView({
                    client,
                    id: 1,
                    position: { row: 1, col: 1 },
                    dimens: { width: 10, height: 1 },
                    text: '',
                    motion,
                });
                view.setText('ab|CF03cd');
                client.writes.length = 0;
                view.redraw();
                for (let k = 0; k < 8; ++k) {
                    view._advanceMotion();
                    const frame = view._nextFrame();
                    if (frame) {
                        view._drawFrame(frame);
                    }
                }
                const all = client.writes.join('');
                assert.deepEqual(moves(all), [], JSON.stringify(all));
                view.destroy && view.destroy();
            });
        }

        it('TickerView: the cursor forward columns are spaces in the text', function () {
            const view = Object.create(TickerView.prototype);
            assert.equal(view._parseRendered(`ab${CSI}3Ccd`).plain, 'ab   cd');
        });
    });

    describe('TableView formats', function () {
        const SPAN_ITEM = { subject: `${ESC}]0;`, from: `bob${BEL}`, n: 7 };

        it('a column format: a sequence begun in one field takes none of it', function () {
            const client = makeClient();
            const view = new TableView({
                client,
                id: 1,
                position: { row: 1, col: 1 },
                dimens: { width: 50, height: 2 },
                columns: {
                    subject: { width: 30, format: '{value} by {from} #{n}' },
                },
            });
            view.setItems([Object.assign({}, SPAN_ITEM)]);
            client.writes.length = 0;
            view.redraw();
            const rest = assertOnlyText(client, 'column format');
            assert.ok(rest.includes('0; by bob #7'), rest);
        });

        it('a row format: a sequence begun in one field takes none of it', function () {
            const client = makeClient();
            const view = new TableView({
                client,
                id: 1,
                position: { row: 1, col: 1 },
                dimens: { width: 50, height: 2 },
                itemFormat: '{subject} by {from} #{n}',
            });
            view.setItems([Object.assign({}, SPAN_ITEM)]);
            client.writes.length = 0;
            view.redraw();
            const rest = assertOnlyText(client, 'row format');
            assert.ok(rest.includes('0; by bob #7'), rest);
        });
    });

    describe('custom info views (MenuModule)', function () {
        let MenuModule;
        let MultiLineEditTextView;
        before(() => {
            ({ MenuModule } = require('../core/menu_module.js'));
            ({ MultiLineEditTextView } = require('../core/multi_line_edit_text_view.js'));
        });

        it('a sequence begun in one field takes none of the info format', function () {
            const client = makeClient();
            const view = new TextView({
                client,
                id: 10,
                position: { row: 1, col: 1 },
                dimens: { width: 60 },
            });
            view.infoFormat = '{subject} posted by {from} in {area}';
            const mod = Object.create(MenuModule.prototype);
            mod.client = client;
            mod.getCustomViewsWithFilter = () => [view];
            const fmtObj = {
                subject: `Hi${ESC}]`,
                from: `mallory${BEL}`,
                area: 'General',
            };
            mod.updateCustomViewTextsWithFilter('main', 10, fmtObj);
            assert.equal(view.getData(), 'Hi posted by mallory in General');
            assert.equal(fmtObj.subject, `Hi${ESC}]`, 'the fields are left as they are');
        });

        it('a multi-line view: fields cleaned with their line breaks, none taking the format', function () {
            const client = makeClient();
            const view = new MultiLineEditTextView({
                client,
                id: 10,
                position: { row: 1, col: 1 },
                dimens: { width: 60, height: 5 },
                mode: 'preview',
            });
            view.infoFormat = '{subject}Ahoy by {from}';
            const mod = Object.create(MenuModule.prototype);
            mod.client = client;
            mod.getCustomViewsWithFilter = () => [view];
            mod.repositionCursorToFocusedView = () => {};
            const fmtObj = { subject: `Hi${CSI}`, from: `mal\r\nlory${CSI}31m!` };
            mod.updateCustomViewTextsWithFilter('main', 10, fmtObj);
            assert.equal(view.getData(), `HiAhoy by mal\r\nlory${CSI}31m!`);
            assert.equal(fmtObj.subject, `Hi${CSI}`, 'the fields are left as they are');
        });
    });

    describe('stripRowFields()', function () {
        const { stripRowFields } = require('../core/string_util.js');

        it('returns the object itself when nothing needs cleaning', function () {
            const obj = { a: 'x', n: 1, d: new Date(0) };
            assert.equal(stripRowFields(obj), obj);
        });

        it('cleans own string fields into a copy, same prototype, the object unchanged', function () {
            class Item {
                constructor() {
                    this.subject = `a${CSI}2Jb\r\nc`;
                    this.n = 5;
                }
                m() {
                    return 'm';
                }
            }
            const item = new Item();
            const out = stripRowFields(item);
            assert.ok(out instanceof Item);
            assert.equal(out.subject, 'ab  c');
            assert.equal(out.n, 5);
            assert.equal(out.m(), 'm');
            assert.equal(item.subject, `a${CSI}2Jb\r\nc`);
            assert.equal(
                stripRowFields(item, null, { lineSpaces: false }).subject,
                'abc'
            );
        });

        it('multiLine: cleaned with the given options, line breaks and TABs kept', function () {
            const out = stripRowFields(
                { a: `l1\r\n\tl2${CSI}2J${CSI}31m.${CSI}` },
                null,
                { multiLine: {} }
            );
            assert.equal(out.a, `l1\r\n\tl2${CSI}31m.`);
        });

        it('an object with internal slots (a Date) is returned as it is', function () {
            const d = new Date(0);
            d.label = `x${BEL}`;
            assert.equal(stripRowFields(d), d);
        });

        it('an own key over a getter-only prototype accessor', function () {
            class P {
                get text() {
                    return 'proto';
                }
            }
            const obj = Object.create(P.prototype);
            Object.defineProperty(obj, 'text', { value: `own${BEL}`, enumerable: true });
            assert.equal(stripRowFields(obj).text, 'own');
        });

        it('an own getter: not called until read, then once, its value cleaned', function () {
            let calls = 0;
            const obj = {
                get subject() {
                    ++calls;
                    return `s${BEL}`;
                },
                b: 'x',
            };
            const out = stripRowFields(obj);
            assert.equal(calls, 0);
            assert.equal(out.subject, 's');
            assert.equal(out.subject, 's');
            assert.equal(calls, 1);
        });

        it('a throwing getter: nothing thrown until it is read, as with the object', function () {
            const obj = {
                text: `ok${BEL}`,
                get bad() {
                    throw new Error('boom');
                },
            };
            const out = stripRowFields(obj);
            assert.equal(out.text, 'ok');
            assert.throws(() => out.bad, /boom/);
        });

        it('an array stays an array; frozen and null-prototype objects are copied', function () {
            const arr = stripRowFields([`a${BEL}`, 'b']);
            assert.ok(Array.isArray(arr));
            assert.deepEqual(arr, ['a', 'b']);
            assert.equal(arr.length, 2);
            assert.equal(stripRowFields(Object.freeze({ a: `${BEL}a` })).a, 'a');
            const bare = Object.create(null);
            bare.a = `${BEL}z`;
            const out = stripRowFields(bare);
            assert.equal(out.a, 'z');
            assert.equal(Object.getPrototypeOf(out), null);
        });
    });

    describe('StatusBarView', function () {
        it('text and panels draw only text and colour', function () {
            const client = makeClient();
            const view = new StatusBarView({
                client,
                id: 1,
                position: { row: 1, col: 1 },
                dimens: { width: 70, height: 1 },
                text: '',
                refreshInterval: 0,
            });
            view.setText(HOSTILE);
            assertOnlyText(client, 'single');

            const c2 = makeClient();
            const panels = new StatusBarView({
                client: c2,
                id: 2,
                position: { row: 1, col: 1 },
                dimens: { width: 70, height: 1 },
                panels: [{ name: 'a', width: 60 }],
            });
            c2.writes.length = 0;
            panels.setPanel('a', HOSTILE);
            assertOnlyText(c2, 'panel');
        });
    });

    describe('TickerView', function () {
        it('draws only text and colour', function () {
            const client = makeClient();
            const view = new TickerView({
                client,
                id: 1,
                position: { row: 1, col: 1 },
                dimens: { width: 40, height: 1 },
                text: '',
                motion: 'none',
            });
            view.setText(`x${ESC}]0;t${BEL}y\x0cz`);
            client.writes.length = 0;
            view.redraw();
            assertOnlyText(client, 'ticker');
            //  colour parameters as other views keep them
            view.setText(`a${CSI}1;53mb${CSI}11mc`);
            client.writes.length = 0;
            view.redraw();
            const all = client.writes.join('');
            assert.ok(
                !all.includes('53') && !all.includes(`${CSI}11m`),
                JSON.stringify(all)
            );
            assert.ok(all.includes(`${CSI}1m`), JSON.stringify(all));
            view.destroy && view.destroy();
        });

        it('an SGR with no kept parameter leaves the colour before it', function () {
            const view = Object.create(TickerView.prototype);
            const red = `${CSI}31m`;
            assert.deepEqual(view._parseRendered(`${red}a${CSI}53mb`).colors, [red, red]);
            //  nothing kept at all: no colour
            assert.deepEqual(view._parseRendered(`a${CSI}53mb`).colors, []);
        });
    });

    describe("the board's own hyperlinks", function () {
        const { osc8Hyperlink } = require('../core/ansi_term.js');
        const strUtil = require('../core/string_util.js');
        const CLOSE = `${ESC}]8;;${ESC}\\`;
        const SHORT = 'https://bbs.example/f/abc';
        const LONG = 'https://bbs.example/_f/abcdefghijklmnopqrstuvwxyz0123456789';
        //  its first 20 columns name another host than the one it links to
        const EVIL = 'https://bbs.good.net.evil.io/abcdefghijklmnopqrstuvwxyz';
        const LINKS = { links: true };

        //  every OSC 8 link opened in |out| is closed before anything else
        //  is drawn after it, and shows (the start of) its own address
        //  through its host
        function assertLinksClosedAndHonest(out) {
            const re = new RegExp(`${ESC}\\]8;[^;]*;([^${ESC}]*)${ESC}\\\\`, 'g');
            let open = null;
            let shown = '';
            let m;
            let last = 0;
            while ((m = re.exec(out))) {
                if (open !== null) {
                    shown += out.slice(last, m.index).replace(VIEW_OWN, '');
                }
                if (m[1]) {
                    assert.equal(
                        open,
                        null,
                        `link opened inside a link: ${JSON.stringify(out)}`
                    );
                    open = m[1];
                    shown = '';
                } else if (open !== null) {
                    assert.ok(
                        open.startsWith(shown),
                        `${JSON.stringify(shown)} for ${open}`
                    );
                    const hostEnd = open.indexOf('/', open.indexOf('//') + 2);
                    assert.ok(
                        shown === open || shown.length > hostEnd,
                        `${JSON.stringify(shown)} stops before the host of ${open}`
                    );
                    open = null;
                }
                last = re.lastIndex;
            }
            assert.equal(open, null, `link left open: ${JSON.stringify(out)}`);
        }

        function listRow(webDlLink, clientOpts = LINKS) {
            const client = makeClient(80, clientOpts);
            const view = new VerticalMenuView({
                client,
                id: 1,
                position: { row: 1, col: 1 },
                dimens: { width: 70, height: 2 },
            });
            //  as the shipped web download queue draws it
            view.setPropertyValue('itemFormat', '{webDlLink:<36.35} {fileName}');
            view.setItems([{ webDlLink, fileName: 'f.zip' }]);
            client.writes.length = 0;
            view.redraw();
            return client.writes.join('');
        }

        function textView(width, clientOpts = LINKS, opts = {}) {
            const client = makeClient(80, clientOpts);
            const view = new TextView(
                Object.assign(
                    { client, id: 1, position: { row: 1, col: 1 }, dimens: { width } },
                    opts
                )
            );
            client.writes.length = 0;
            return { client, view };
        }

        it('a link that fits is drawn whole, and the row goes on after it', function () {
            const out = listRow(osc8Hyperlink(SHORT, SHORT));
            assert.ok(out.includes(osc8Hyperlink(SHORT, SHORT)), JSON.stringify(out));
            assert.ok(out.includes(`${' '.repeat(36 - SHORT.length)} f.zip`), out);
        });

        it('a link cut to width keeps its address and is closed where cut', function () {
            const out = listRow(osc8Hyperlink(LONG, LONG));
            const shown = LONG.slice(0, 35);
            assert.ok(
                out.includes(`${ESC}]8;;${LONG}${ESC}\\${shown}${CLOSE}  f.zip`),
                JSON.stringify(out)
            );
        });

        it('a terminal that does not draw links gets the text only', function () {
            const out = listRow(osc8Hyperlink(SHORT, SHORT), {});
            assert.ok(!out.includes(`${ESC}]`), JSON.stringify(out));
            assert.ok(out.includes(`${SHORT}${' '.repeat(36 - SHORT.length)} f.zip`));
            const { client, view } = textView(40, {});
            view.setText(osc8Hyperlink(SHORT, SHORT));
            assert.ok(!client.writes.join('').includes(`${ESC}]`));
        });

        it('measures, cuts and truncates the text of a link, not the sequence', function () {
            const link = osc8Hyperlink(LONG, LONG);
            assert.equal(strUtil.renderStringLength(link), LONG.length);
            assert.equal(
                strUtil.renderSubstr(link, 0, 10),
                `${ESC}]8;;${LONG}${ESC}\\${LONG.slice(0, 10)}${CLOSE}`
            );
            assert.equal(
                strUtil.renderTruncate(link, { length: 13 }),
                `${ESC}]8;;${LONG}${ESC}\\${LONG.slice(0, 10)}${CLOSE}...`
            );
            assert.equal(strUtil.renderSubstr(link, 0, 200), link);
            assert.equal(
                strUtil.renderCut(`ab${link}cd`, 12),
                `ab${ESC}]8;;${LONG}${ESC}\\${LONG.slice(0, 10)}${CLOSE}`
            );
        });

        it('a TextView keeps the link when its width shows the host', function () {
            const { client, view } = textView(25);
            view.setText(osc8Hyperlink(LONG, LONG));
            const out = client.writes.join('');
            assert.ok(
                out.includes(`${ESC}]8;;${LONG}${ESC}\\${LONG.slice(0, 25)}${CLOSE}`),
                JSON.stringify(out)
            );
        });

        it('a TextView narrower than the host shows the text, not the link', function () {
            for (const opts of [{}, { maxLength: 20 }]) {
                const { client, view } = textView(opts.maxLength ? 60 : 20, LINKS, opts);
                view.setText(osc8Hyperlink(EVIL, EVIL));
                const out = client.writes.join('');
                assert.ok(!out.includes(`${ESC}]8`), JSON.stringify(out));
                assert.ok(drawn(client).startsWith(EVIL.slice(0, 20)));
            }
        });

        it('a horizontally scrolled TextView shows no link for a slice', function () {
            const { client, view } = textView(20, LINKS, { horizScroll: true });
            view.setText(osc8Hyperlink(LONG, LONG), false);
            view.setFocus(true);
            const out = client.writes.join('');
            assert.ok(!out.includes(`${ESC}]8;;${LONG}`), JSON.stringify(out));
            assertLinksClosedAndHonest(out);
        });

        it('a row clipped at the terminal edge closes or drops its link', function () {
            for (const link of [osc8Hyperlink(LONG, LONG), osc8Hyperlink(EVIL, EVIL)]) {
                const client = makeClient(30, LINKS);
                const view = new VerticalMenuView({
                    client,
                    id: 1,
                    position: { row: 1, col: 1 },
                    dimens: { width: 70, height: 2 },
                });
                view.setItems([`see ${link} ok`, 'two']);
                client.writes.length = 0;
                view.redraw();
                assertLinksClosedAndHonest(client.writes.join(''));
            }
        });

        it('a focus item frame cut to the view closes or drops its link', function () {
            const client = makeClient(80, LINKS);
            const view = new VerticalMenuView({
                client,
                id: 1,
                position: { row: 1, col: 1 },
                dimens: { width: 20, height: 2 },
            });
            const frame = view.clipFocusItemFrame(`x ${osc8Hyperlink(EVIL, EVIL)} y`, 20);
            assertLinksClosedAndHonest(frame);
            assert.ok(!frame.includes(EVIL + ESC), JSON.stringify(frame));
        });

        it('table cells: cut, wrapped and clipped rows close or drop their links', function () {
            for (const cfg of [
                { width: 20, maxLines: 3, pipeCodes: true },
                { width: 20, pipeCodes: true },
                { width: 20, pipeCodes: true, textOverflow: '...' },
                { width: 60, pipeCodes: true },
            ]) {
                const client = makeClient(80, LINKS);
                const view = new TableView({
                    client,
                    id: 1,
                    position: { row: 1, col: 1 },
                    dimens: { width: 50, height: 6 },
                    columns: { subject: cfg, from: { width: 10 } },
                });
                view.setItems([
                    { subject: `see ${osc8Hyperlink(EVIL, EVIL)} ok`, from: 'bob' },
                    { subject: `see ${osc8Hyperlink(LONG, LONG)} ok`, from: 'al' },
                ]);
                client.writes.length = 0;
                view.redraw();
                assertLinksClosedAndHonest(client.writes.join(''));
            }
        });

        it("a text style that changes a link's text drops the link, keeps the text", function () {
            const L = osc8Hyperlink(SHORT, SHORT);
            for (const Cls of [
                VerticalMenuView,
                HorizontalMenuView,
                SpinnerMenuView,
                FullMenuView,
                ToggleMenuView,
            ]) {
                for (const style of ['upper', 'l33t', 'title', 'normal']) {
                    const client = makeClient(80, LINKS);
                    const view = new Cls({
                        client,
                        id: 1,
                        position: { row: 1, col: 1 },
                        dimens: { width: 60, height: 3 },
                        textStyle: style,
                        focusTextStyle: style,
                    });
                    view.setItems([L, 'b']);
                    client.writes.length = 0;
                    view.redraw();
                    const out = client.writes.join('');
                    assertLinksClosedAndHonest(out);
                    assert.equal(
                        out.includes(`${ESC}]8;;${SHORT}`),
                        'normal' === style,
                        `${Cls.name} ${style}: ${JSON.stringify(out)}`
                    );
                    view.destroy && view.destroy();
                }
            }
            for (const style of ['upper', 'normal']) {
                const client = makeClient(80, LINKS);
                const view = new TableView({
                    client,
                    id: 1,
                    position: { row: 1, col: 1 },
                    dimens: { width: 60, height: 2 },
                    textStyle: style,
                    focusTextStyle: style,
                });
                view.setItems([L]);
                client.writes.length = 0;
                view.redraw();
                const out = client.writes.join('');
                assertLinksClosedAndHonest(out);
                assert.equal(out.includes(`${ESC}]8;;${SHORT}`), 'normal' === style, out);
            }
        });

        it('a link in an item field is kept for a terminal that draws links', function () {
            const out = listRow(osc8Hyperlink(SHORT, SHORT));
            assert.ok(out.includes(osc8Hyperlink(SHORT, SHORT)), JSON.stringify(out));
        });

        it('a link whose text is not its own address is removed, its text kept', function () {
            const { client, view } = textView(40);
            view.setText(`see ${osc8Hyperlink('https://other.example/', 'click here')}`);
            const out = client.writes.join('');
            assert.ok(!out.includes(`${ESC}]8`), JSON.stringify(out));
            assert.ok(drawn(client).includes('see click here'));
        });

        it('a C1 byte ends a link sequence for the measure as it does for the cleaner', function () {
            const fmt = require('../core/string_format.js');
            const X = `${ESC}]8;;${SHORT}\x9cVISIBLE-TEXT-THAT-IS-LONG${ESC}\\`;
            const row = strUtil.stripRowControls(fmt('{s:<10.10}|next', { s: X }));
            assert.ok(strUtil.renderStringLength(row) <= 15, JSON.stringify(row));
        });
    });

    describe('predefined tokens in text from elsewhere (#1268)', function () {
        const SUBJECT = 'Hi {UN}';
        let MenuModule;
        let MCIViewFactory;
        before(() => {
            ({ MenuModule } = require('../core/menu_module.js'));
            ({ MCIViewFactory } = require('../core/mci_view_factory.js'));
        });

        function userClient(username = 'viewer') {
            return Object.assign(makeClient(), { user: { username } });
        }

        function viewOptions(client) {
            return {
                client,
                id: 10,
                position: { row: 1, col: 1 },
                dimens: { width: 60, height: 1 },
            };
        }

        function menuWith(client, view) {
            const mod = Object.create(MenuModule.prototype);
            mod.client = client;
            mod.viewControllers = { main: { getView: () => view } };
            mod.getCustomViewsWithFilter = () => [view];
            return mod;
        }

        it('TextView expands its own text and leaves literal text', function () {
            const view = new TextView(viewOptions(userClient()));
            view.setText(SUBJECT);
            assert.equal(view.getData(), 'Hi viewer');
            view.setText(SUBJECT, false, { literal: true });
            assert.equal(view.getData(), SUBJECT);
        });

        for (const Type of [TextView, TickerView, StatusBarView]) {
            it(`${Type.name}: values filled into its own {XX} tokens are literal`, function () {
                const client = userClient();
                const view = new Type(
                    Object.assign(viewOptions(client), {
                        motion: 'none',
                        text: '',
                        refreshInterval: 0,
                    })
                );
                for (const [text, location, expected] of [
                    ['at {LO}', 'x |UN y', 'at x |UN y'],
                    ['{LO}UN', 'x|', 'x|UN'],
                ]) {
                    client.user.properties = { [UserProps.Location]: location };
                    client.user.getProperty = name => client.user.properties[name];
                    client.writes.length = 0;
                    view.setText(text);
                    const shown =
                        Type === TickerView
                            ? view._plainText
                            : Type === TextView
                              ? view.getData()
                              : drawn(client);
                    assert.ok(shown.includes(expected), JSON.stringify(shown));
                    assert.ok(!shown.includes('viewer'), JSON.stringify(shown));
                }
                view.destroy && view.destroy();
            });
        }

        it('TickerView leaves literal text', function () {
            const view = new TickerView(
                Object.assign(viewOptions(userClient()), { motion: 'none' })
            );
            view.setText(SUBJECT, false, { literal: true });
            assert.equal(view.getText(), SUBJECT);
            view.destroy && view.destroy();
        });

        for (const Type of [TextView, TickerView]) {
            it(`${Type.name}: info format tokens are expanded, field values are not`, function () {
                const client = userClient();
                const view = new Type(
                    Object.assign(viewOptions(client), { motion: 'none' })
                );
                view.infoFormat = '{UN}: {subject}';
                menuWith(client, view).updateCustomViewTextsWithFilter('main', 10, {
                    subject: SUBJECT,
                });
                const shown = Type === TickerView ? view.getText() : view.getData();
                assert.equal(shown, `viewer: ${SUBJECT}`);
                view.destroy && view.destroy();
            });
        }

        for (const Type of [TextView, TickerView]) {
            it(`${Type.name}: literal text expands no pipe MCI and keeps its colour`, function () {
                const view = new Type(
                    Object.assign(viewOptions(userClient()), { motion: 'none' })
                );
                view.setText('|12Hi |UN |LC', false, { literal: true });
                const shown = Type === TickerView ? view._plainText : view.getData();
                assert.ok(shown.endsWith('Hi |UN |LC'), JSON.stringify(shown));
                assert.ok(!shown.includes('viewer'), JSON.stringify(shown));
                assert.ok(!shown.includes('|12'), JSON.stringify(shown));
                view.destroy && view.destroy();
            });
        }

        for (const Type of [TextView, TickerView]) {
            it(`${Type.name}: a code split by a line feed is not joined`, function () {
                const view = new Type(
                    Object.assign(viewOptions(userClient()), { motion: 'none' })
                );
                for (const text of ['Hi |\nUN', 'Hi |U\nN', 'Hi |\u2028UN']) {
                    view.setText(text, false, { literal: true });
                    const shown = Type === TickerView ? view._plainText : view.getData();
                    assert.equal(shown, 'Hi |UN', JSON.stringify(text));
                }
                view.destroy && view.destroy();
            });
        }

        it('field values do not join into a code', function () {
            const client = userClient();
            const view = new TextView(viewOptions(client));
            for (const [infoFormat, values] of [
                ['{a}{b}', { a: 'Hi |', b: 'UN' }],
                ['{a}{b}', { a: 'Hi |U', b: 'N' }],
                ['{a}UN', { a: 'Hi |' }],
            ]) {
                view.infoFormat = infoFormat;
                menuWith(client, view).updateCustomViewTextsWithFilter(
                    'main',
                    10,
                    values
                );
                assert.equal(view.getData(), 'Hi |UN', infoFormat);
            }
        });

        it('a field value does not complete a code begun in the format', function () {
            const client = userClient();
            for (const [format, values, expected] of [
                ['|{a}', { a: 'UN' }, '|UN'],
                ['|U{a}', { a: 'N' }, '|UN'],
                ['|{a}{b}', { a: 'U', b: 'N' }, '|UN'],
                ['|{a}', { a: '05x' }, '|05x'],
                ['|{a}', { a: 5 }, '|5'],
                ['|0{a}', { a: 5 }, '|05'],
                ['||{a}', { a: 'UN' }, '|UN'],
                ['|||{a}', { a: 'UN' }, '||UN'],
                ['{a}|{b}', { a: 'x|', b: 'UN' }, 'x||UN'],
                //  intended: an empty value leaves the format's own '|' and 'UN'
                //  to join
                ['|{a}UN', { a: '' }, 'viewer'],
                ['{a:|>3}', { a: 'UN' }, '|UN'],
                ['{a:|>4}', { a: 'UN' }, '|UN'],
                ['{a:|^4}', { a: 'UN' }, '|UN|'],
                ['{a:|>2}', { a: 5 }, '|5'],
                ['|UN{a}', { a: 'x' }, 'viewerx'],
            ]) {
                const view = new TextView(viewOptions(client));
                view.setText(formatThemeText(client, format, values), false, {
                    formatted: true,
                });
                assert.equal(view.getData(), expected, format);
            }
        });

        it('a colour in a field value after a lone pipe stays a colour', function () {
            const client = userClient();
            assert.equal(formatThemeText(client, '|{a}', { a: '|05x' }), '|||05x');
        });

        it('info format MCI codes are expanded, those in field values are not', function () {
            const client = userClient();
            const view = new TextView(viewOptions(client));
            view.infoFormat = '|UN: {subject:<8}.';
            menuWith(client, view).updateCustomViewTextsWithFilter('main', 10, {
                subject: 'Hi |UN',
            });
            assert.equal(view.getData(), 'viewer: Hi |UN  .');
        });

        it('a multi line view given pipe text gets field values with MCI escaped', function () {
            const {
                MultiLineEditTextView,
            } = require('../core/multi_line_edit_text_view.js');
            const view = Object.create(MultiLineEditTextView.prototype);
            let given;
            view._terminalControlOptions = () => ({});
            view.setPipeText = text => (given = text);
            view.infoFormat = '{subject}';
            menuWith(userClient(), view).updateCustomViewTextsWithFilter(
                'main',
                10,
                { subject: '|07Hi |UN' },
                { pipeSupport: true }
            );
            assert.equal(given, '|07Hi ||UN');
        });

        it('a field named like a token wins over the token', function () {
            const client = userClient();
            const view = new TextView(viewOptions(client));
            view.infoFormat = '{UN:<4}|';
            menuWith(client, view).updateCustomViewTextsWithFilter('main', 10, {
                UN: '{UN}',
            });
            assert.equal(view.getData(), '{UN}|');
        });

        it('setViewText can pass a value as literal text', function () {
            const client = userClient();
            const view = new TextView(viewOptions(client));
            menuWith(client, view).setViewText('main', 10, SUBJECT, false, {
                literal: true,
            });
            assert.equal(view.getData(), SUBJECT);
        });

        it('the value of a predefined MCI code is literal', function () {
            const client = userClient('a{UN}b');
            const view = new MCIViewFactory(client).createFromMCI({
                code: 'UN',
                id: 1,
                position: [1, 1],
                args: [],
            });
            assert.equal(view.getData(), 'a{UN}b');
        });
    });
});
