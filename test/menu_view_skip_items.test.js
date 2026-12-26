'use strict';

const { strict: assert } = require('assert');

const { VerticalMenuView } = require('../core/vertical_menu_view.js');
const { HorizontalMenuView } = require('../core/horizontal_menu_view.js');
const { FullMenuView } = require('../core/full_menu_view.js');

//
//  Skipped menu items: `selectable: false`, and blank items with
//  skipEmptyItems (separator lines, as in a box ported from Mystic). Focus
//  movement, the initial focus, focusItemIndex and hot keys pass over them;
//  with nothing to focus, nothing moves and Enter submits nothing. Without
//  either option every item is focused, as before.
//

function makeClient() {
    return {
        term: {
            termWidth: 80,
            termHeight: 25,
            write: () => {},
            rawWrite: () => {},
        },
        log: { warn: () => {}, debug: () => {}, trace: () => {} },
    };
}

function makeView(ViewClass, items, opts = {}, props = {}) {
    const view = new ViewClass(
        Object.assign(
            {
                client: makeClient(),
                id: 1,
                position: { row: 1, col: 1 },
                dimens: { width: 40, height: 5 },
            },
            opts
        )
    );

    //  as a menu's MCI config does: properties one by one, then the draw
    Object.keys(props).forEach(name => view.setPropertyValue(name, props[name]));
    view.setPropertyValue('items', items);
    view.redraw();

    return view;
}

const vm = (items, props = {}, opts = {}) =>
    makeView(
        VerticalMenuView,
        items,
        opts,
        Object.assign({ skipEmptyItems: true }, props)
    );

//  Indexes visited by calling |method| |n| times
function walk(view, method, n) {
    const seen = [];
    for (let i = 0; i < n; ++i) {
        view[method]();
        seen.push(view.focusedItemIndex);
    }
    return seen;
}

//  The Doors box: 1 BBSLink, 2 Door Party, a separator, Q
const DOORS = ['1- BBSLink', '2- Door Party', '', 'Q- return to menu'];

describe('Menu views: skipped items', () => {
    describe('VerticalMenuView with skipEmptyItems', () => {
        it('down and up pass over a separator, and wrap', () => {
            const view = vm(DOORS);
            assert.equal(view.focusedItemIndex, 0);
            assert.deepEqual(walk(view, 'focusNext', 4), [1, 3, 0, 1]);
            assert.deepEqual(walk(view, 'focusPrevious', 4), [0, 3, 1, 0]);
        });

        it('a separator made of colour codes and spaces is blank too', () => {
            const view = vm(['One', '|08   ', 'Two']);
            view.focusNext();
            assert.equal(view.focusedItemIndex, 2);
        });

        it('a leading separator is never the first focus', () => {
            const view = vm(['', '', 'One', 'Two']);
            assert.equal(view.focusedItemIndex, 2);
            //  and stays on screen: the window starts at the top
            assert.equal(view.viewWindow.top, 0);
        });

        it('the option set after the items moves the focus as well', () => {
            const view = makeView(VerticalMenuView, ['', 'One', 'Two']);
            assert.equal(view.focusedItemIndex, 0);
            view.setPropertyValue('skipEmptyItems', true);
            assert.equal(view.focusedItemIndex, 1);
        });

        it('focusItemIndex on a separator moves to the next item, or the one before at the end', () => {
            const view = vm(DOORS);
            view.setPropertyValue('focusItemIndex', 2);
            assert.equal(view.focusedItemIndex, 3);

            const trailing = vm(['One', 'Two', '']);
            trailing.setPropertyValue('focusItemIndex', 2);
            assert.equal(trailing.focusedItemIndex, 1);
        });

        it('setFocusItemIndex() on a separator moves to the next item', () => {
            const view = vm(DOORS);
            view.setFocusItemIndex(2);
            assert.equal(view.focusedItemIndex, 3);
        });

        it('Home and End land on the first and last item, past separators', () => {
            const view = vm(['', 'One', 'Two', '', 'Three', '']);
            view.focusLast();
            assert.equal(view.focusedItemIndex, 4);
            view.focusFirst();
            assert.equal(view.focusedItemIndex, 1);
        });

        it('Page Down and Page Up pass over a separator and wrap at the ends', () => {
            //  5 rows: a page is 5 items
            const items = ['A', 'B', 'C', 'D', 'E', '', 'F', 'G', 'H', 'I', '', ''];
            const view = vm(items);
            view.focusNextPageItem(); //  0 + 5 = 5, a separator: on to 6
            assert.equal(view.focusedItemIndex, 6);
            view.focusNextPageItem(); //  11 is past the last item: back to 9
            assert.equal(view.focusedItemIndex, 9);
            view.focusNextPageItem(); //  at the last item: wraps to the top
            assert.equal(view.focusedItemIndex, 0);

            view.focusPreviousPageItem(); //  at the first item: wraps to the bottom
            assert.equal(view.focusedItemIndex, 9);
            view.focusPreviousPageItem(); //  9 - 5 = 4
            assert.equal(view.focusedItemIndex, 4);
            view.setFocusItemIndex(6);
            view.focusPreviousPageItem(); //  6 - 5 = 1
            assert.equal(view.focusedItemIndex, 1);
        });

        it('a page move onto a separator goes back when nothing follows it', () => {
            const view = vm(['A', 'B', 'C', 'D', 'E', 'F', '', '']);
            view.focusNextPageItem(); //  5 is F
            assert.equal(view.focusedItemIndex, 5);
            view.setFocusItemIndex(1);
            view.focusNextPageItem(); //  6 and 7 are separators: back to F
            assert.equal(view.focusedItemIndex, 5);
        });

        it('scrolling keeps the focused item in the window', () => {
            const items = ['A', 'B', 'C', 'D', '', 'E', 'F', 'G', '', 'H'];
            const view = vm(items, { focusItemAtTop: false });
            for (let i = 0; i < 20; ++i) {
                const forward = i < 10;
                view[forward ? 'focusNext' : 'focusPrevious']();
                const { top, bottom } = view.viewWindow;
                assert.ok(
                    view.focusedItemIndex >= top && view.focusedItemIndex <= bottom,
                    `focus ${view.focusedItemIndex} outside ${top}..${bottom}`
                );
                assert.ok('' !== items[view.focusedItemIndex]);
            }
        });

        it('scrolling up onto an item brings the separator above it into view', () => {
            const items = ['A', '', 'B', 'C', 'D', 'E', 'F'];
            const view = vm(items, { focusItemAtTop: false });
            walk(view, 'focusNext', 5); //  down to F: window 2..6
            assert.equal(view.focusedItemIndex, 6);
            assert.equal(view.viewWindow.top, 2);
            walk(view, 'focusPrevious', 4); //  E D C B: B is at the top
            assert.equal(view.focusedItemIndex, 2);
            assert.deepEqual(view.viewWindow, { top: 1, bottom: 5 });
        });

        it('hot keys that point at a separator are ignored', () => {
            const view = vm(DOORS, { hotKeys: { 1: 0, 2: 1, X: 2, Q: 3 } });
            assert.equal(view.getHotKeyItemIndex('x'), -1);
            assert.equal(view.getHotKeyItemIndex('q'), 3);
        });

        it('emits an index update only for the item it lands on', () => {
            const view = vm(DOORS);
            const updates = [];
            view.on('index update', index => updates.push(index));
            walk(view, 'focusNext', 3);
            assert.deepEqual(updates, [1, 3, 0]);
        });

        it('items with selectable: false are skipped without the option', () => {
            const view = makeView(VerticalMenuView, [
                { text: '-- Doors --', selectable: false },
                { text: 'BBSLink', data: 'bbslink' },
                { text: 'Door Party', data: 'doorparty' },
            ]);
            assert.equal(view.focusedItemIndex, 1);
            assert.deepEqual(walk(view, 'focusNext', 2), [2, 1]);
            assert.equal(view.getData(), 'bbslink');
        });
    });

    describe('items given as objects, drawn through itemFormat', () => {
        //  as a module's list: fields of its own, and no `text`
        const USERS = [
            { userName: 'alice', ts: '10:00' },
            { userName: '', ts: '' },
            { userName: 'bob', ts: '10:05' },
        ];

        it('an item is blank when what itemFormat draws is blank', () => {
            const view = vm(USERS, { itemFormat: '{userName}' });
            assert.equal(view.isItemSkipped(0), false);
            assert.equal(view.isItemSkipped(1), true);
            assert.equal(view.isItemSkipped(2), false);
            assert.equal(view.focusedItemIndex, 0);
            assert.deepEqual(walk(view, 'focusNext', 3), [2, 0, 2]);
            assert.deepEqual(walk(view, 'focusPrevious', 2), [0, 2]);
        });

        it('a format with fixed text leaves nothing blank', () => {
            const view = vm(USERS, { itemFormat: '{userName} at {ts}' });
            assert.deepEqual(walk(view, 'focusNext', 3), [1, 2, 0]);
        });

        it('takes an itemFormat set after the items', () => {
            const view = vm(USERS);
            //  drawn as "{text}" until then: every item is blank
            assert.equal(view.isItemSkipped(0), true);
            view.setPropertyValue('itemFormat', '{userName}');
            assert.equal(view.isItemSkipped(0), false);
            assert.deepEqual(walk(view, 'focusNext', 2), [2, 0]);
        });

        it('a `text` member still counts when it is what is drawn', () => {
            const view = vm([{ text: 'Doors' }, { text: '|08 ' }, { text: 'Quit' }]);
            assert.deepEqual(walk(view, 'focusNext', 2), [2, 0]);
        });

        it('the horizontal menu does the same', () => {
            const view = makeView(
                HorizontalMenuView,
                USERS,
                {},
                { skipEmptyItems: true, itemFormat: '{userName}' }
            );
            assert.deepEqual(walk(view, 'focusNext', 2), [2, 0]);
        });
    });

    describe('every item skipped', () => {
        it('nothing moves, nothing loops, no index update', () => {
            const view = vm(['', '', '']);
            let updates = 0;
            view.on('index update', () => ++updates);
            [
                'focusNext',
                'focusPrevious',
                'focusNextPageItem',
                'focusPreviousPageItem',
                'focusFirst',
                'focusLast',
            ].forEach(method => {
                view[method]();
                assert.equal(view.focusedItemIndex, 0, method);
            });
            assert.equal(updates, 0);
        });

        it('Enter submits nothing', () => {
            const view = vm(['', '']);
            view.setFocus(true);
            const actions = [];
            const keys = [];
            view.on('action', action => actions.push(action));
            view.on('key press', (ch, key) => keys.push(key.name));
            view.onKeyPress('\r', { name: 'return' });
            assert.deepEqual(actions, []);
            assert.deepEqual(keys, ['return']);
        });

        it('Enter on a real item still submits', () => {
            const view = vm(DOORS);
            view.setFocus(true);
            const actions = [];
            view.on('action', action => actions.push(action));
            view.onKeyPress('\r', { name: 'return' });
            assert.deepEqual(actions, ['accept']);
        });
    });

    describe('without the option (the default)', () => {
        it('a blank item is focused as before', () => {
            const view = makeView(VerticalMenuView, DOORS);
            assert.deepEqual(walk(view, 'focusNext', 4), [1, 2, 3, 0]);
            assert.deepEqual(walk(view, 'focusPrevious', 2), [3, 2]);
            view.focusLast();
            assert.equal(view.focusedItemIndex, 3);
            view.setPropertyValue('focusItemIndex', 2);
            assert.equal(view.focusedItemIndex, 2);
            view.setPropertyValue('hotKeys', { X: 2 });
            assert.equal(view.getHotKeyItemIndex('x'), 2);
        });

        it('scrolls one row at a time and wraps as before', () => {
            const items = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
            const view = makeView(VerticalMenuView, items, {}, { focusItemAtTop: false });
            walk(view, 'focusNext', 5);
            assert.deepEqual(view.viewWindow, { top: 1, bottom: 5 });
            walk(view, 'focusNext', 2); //  G, then wraps to A
            assert.equal(view.focusedItemIndex, 0);
            assert.deepEqual(view.viewWindow, { top: 0, bottom: 4 });
            view.focusPrevious(); //  wraps to G
            assert.equal(view.focusedItemIndex, 6);
            assert.deepEqual(view.viewWindow, { top: 2, bottom: 6 });
        });

        it('a full menu view ignores skipEmptyItems', () => {
            const view = makeView(FullMenuView, DOORS, {}, { skipEmptyItems: true });
            assert.equal(view.isItemSkipped(2), false);
            assert.deepEqual(walk(view, 'focusNext', 3), [1, 2, 3]);
        });
    });

    describe('HorizontalMenuView with skipEmptyItems', () => {
        const hm = items =>
            makeView(
                HorizontalMenuView,
                items,
                { dimens: { width: 70, height: 1 } },
                { skipEmptyItems: true }
            );

        it('left and right pass over a separator, and wrap', () => {
            const view = hm(['', 'Yes', '', 'No', '']);
            assert.equal(view.focusedItemIndex, 1);
            assert.deepEqual(walk(view, 'focusNext', 3), [3, 1, 3]);
            assert.deepEqual(walk(view, 'focusPrevious', 2), [1, 3]);
        });

        it('every item skipped: nothing moves', () => {
            const view = hm(['', '']);
            assert.deepEqual(walk(view, 'focusNext', 3), [0, 0, 0]);
            assert.deepEqual(walk(view, 'focusPrevious', 3), [0, 0, 0]);
        });
    });
});
