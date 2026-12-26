'use strict';

//  ENiGMA½
const { View } = require('./view.js');
const miscUtil = require('./misc_util.js');
const { pipeToAnsi } = require('./color_codes.js');
const formatString = require('./string_format');
const {
    renderStringLength,
    renderCut,
    stripRowControls,
    stripRowFields,
    stylizeString,
    stripAllControlCodes,
} = require('./string_util.js');
const FrameClock = require('./frame_clock.js');
const {
    DEFAULT_FRAME_INTERVAL_MS,
    clientAnimates,
    frameClockFor,
    parseMs,
} = require('./animation_config.js');

//  deps
const assert = require('assert');
const _ = require('lodash');

//  An item is drawn on one row: TAB and line breaks become spaces
// eslint-disable-next-line no-control-regex
const LINE_CONTROLS = /[\t\r\n]/g;

const lineText = text => (_.isString(text) ? text.replace(LINE_CONTROLS, ' ') : text);

//  Item text drawn as it is: it may come from elsewhere (a subject, a user or
//  file name), so once its pipe codes are rendered (with |pipeClient|, unless
//  |disablePipe|) it keeps colour and cursor forward (kept inside the view
//  when drawn), nothing else that moves the cursor; links only for a
//  |linkClient| that draws them (see stripRowControls())
function itemDisplayText(text, pipeClient, disablePipe, linkClient) {
    const line = lineText(text);
    let rendered = line;
    if (!disablePipe) {
        try {
            rendered = pipeToAnsi(line, pipeClient);
        } catch (e) {
            rendered = line;
        }
    }
    return stripRowControls(rendered, linkClient);
}

//  Items are drawn already rendered: only ANSI escapes are codes.
const ANSI_ONLY = { dialect: 'ansi' };

//
//  Animated focused items (focusItemFrames)
//
//      focusItemFrames: [ "|15> {text}", "|11>> {text}", "|03>>>{text}" ]
//      focusItemFrameInterval: 120         //  ms each frame shows (default 100)
//      focusItemFrameDurations: [ 400 ]    //  per frame; frameInterval for the rest
//      focusItemFrameMode: loop            //  loop | pingpong
//
//  Each frame is a format used exactly as focusItemFormat is (the item's
//  members as tokens, pipe codes, padded to the item's width), for string
//  items too ({text}). Only the focused item animates, and only while the
//  view has focus: the cycle starts at frame 0 on setFocus(true) and each
//  time the focused index changes (that draw is immediate: navigation
//  never waits for a tick), and stops on blur and destroy(). Each tick
//  reads the focused index and the visible window again and draws only
//  the focused item, only if it is on screen, through the client's frame
//  clock (core/frame_clock.js): covers, pauseWhenInactive and the cursor
//  restore are as for %AV.
//
//  Not animating -- the view is blurred, animations are off (system
//  switch, the menu's config.animations: false), the session is not plain
//  ANSI -- the focused item shows one static format: focusItemFormat if
//  set, else frame 0. Nothing ticks.
//
//  A frame is drawn no wider than the view (cut at its right edge); the
//  layouts that size items (HM slots, FM columns) make room for the
//  widest frame. Changing the items (setItems(), removeItem(), a sort)
//  drops the cached frames and starts the cycle again at frame 0 with the
//  next draw of the focused item; an empty list ticks nothing. Animations
//  switched off while one runs stop at its next tick.
//
//  Per-item focusItems win: with both set, focusItems are drawn and the
//  frames are ignored (warned once). The subclass draws; it opts in with
//  focusItemFramesSupported() (VM, HM, FM, SM; not TM or TableView).
//
const FOCUS_FRAME_MODES = ['loop', 'pingpong'];

//
//  Skipped items
//
//      skipEmptyItems: true                //  blank items are separator lines
//      items: [ "Doors", "", { text: "-- chat --", selectable: false }, "Quit" ]
//
//  Focus movement (cursor keys, Page Up / Down, Home / End), the initial
//  focus, focusItemIndex and hot keys pass over an item that has
//  `selectable: false` and, with skipEmptyItems, one whose text is blank
//  once its colour codes are gone: a separator line drawn as an item of
//  its own. The text is the one drawn: for items given as objects, the
//  result of itemFormat. Movement wraps as it does for any item. If every item is
//  skipped, focus stays where it is and Enter submits nothing. The
//  subclass moves the focus; it opts in with skipItemsSupported() (VM,
//  HM). Neither option set (the default): every item can be focused, as
//  before.
//
const isBlankItemText = text =>
    null == text || '' === stripAllControlCodes(String(text)).trim();

class MenuView extends View {
    constructor(options) {
        options.acceptsFocus = miscUtil.valueWithDefault(options.acceptsFocus, true);
        options.acceptsInput = miscUtil.valueWithDefault(options.acceptsInput, true);

        super(options);

        this.disablePipe = options.disablePipe || false;
        this.skipEmptyItems = true === options.skipEmptyItems;

        if (options.items) {
            this.setItems(options.items);
        } else {
            this.items = [];
        }

        this.renderCache = {};

        this.caseInsensitiveHotKeys = miscUtil.valueWithDefault(
            options.caseInsensitiveHotKeys,
            true
        );

        this.setHotKeys(options.hotKeys);

        this.focusedItemIndex = options.focusedItemIndex || 0;
        this.focusedItemIndex =
            this.items.length > this.focusedItemIndex ? this.focusedItemIndex : 0;
        this._skipFocusedItem();

        this.itemSpacing = _.isNumber(options.itemSpacing) ? options.itemSpacing : 0;
        this.itemHorizSpacing = _.isNumber(options.itemHorizSpacing)
            ? options.itemHorizSpacing
            : 0;

        //  :TODO: probably just replace this with owner draw / pipe codes / etc. more control, less specialization
        this.focusPrefix = options.focusPrefix || '';
        this.focusSuffix = options.focusSuffix || '';

        this.fillChar = miscUtil.valueWithDefault(options.fillChar, ' ').substr(0, 1);

        this.focusItemFrames = null; //  formats, or null: not set
        this.focusItemFrameInterval = DEFAULT_FRAME_INTERVAL_MS;
        this.focusItemFrameDurations = null;
        this.focusItemFrameMode = 'loop';
        this._focusFramesOn = false; //  focused, may animate: frames are drawn
        this._focusFrame = 0; //  the frame showing
        this._focusFrameDir = 1; //  pingpong
        this._focusFrameItem = null; //  the item index the cycle is on
        this._focusFrameWarned = {};
    }

    hasFocusItems() {
        return this.focusItems !== undefined;
    }

    //  ── Animated focused items ───────────────────────────────────────────────

    //  Subclasses that draw focusItemFrames say so
    focusItemFramesSupported() {
        return false;
    }

    //  True if the focused item is drawn from focusItemFrames (animated, or
    //  their static format)
    hasFocusItemFrames() {
        return (
            null !== this.focusItemFrames &&
            !this.hasFocusItems() &&
            this.focusItemFramesSupported()
        );
    }

    //  The format the focused item is drawn with now
    focusItemFrameFormat() {
        if (this._focusFramesOn) {
            return this.focusItemFrames[this._focusFrame] || this.focusItemFrames[0];
        }
        return this.focusItemFormat || this.focusItemFrames[0];
    }

    //  Every format the focused item may be drawn with (for a fixed width)
    focusItemFrameFormats() {
        const formats = this.focusItemFrames.slice();
        if (this.focusItemFormat) {
            formats.push(this.focusItemFormat);
        }
        return formats;
    }

    //  |format| filled from |item| and rendered: what a complex item draws.
    //  The item's fields may come from elsewhere (subjects, names), so each
    //  is cleaned before it is filled in (a sequence begun in one cannot
    //  take the format's text up to the next with it) and the result is
    //  cleaned as itemDisplayText() cleans item text. The item itself is
    //  left as it is: callers read its fields back.
    renderItemFormat(format, item) {
        return itemDisplayText(
            formatString(format, stripRowFields(item, this.client)),
            undefined,
            false,
            this.client
        );
    }

    //  |text| (drawn already) in |style|: a style that changes it (upper
    //  case, l33t) can leave a kept link's text unlike its address, so a
    //  changed result is cleaned again
    styledItemText(text, style) {
        const styled = stylizeString(text, style);
        return styled === text ? text : this.cleanRowText(styled);
    }

    //  An item's own text where it is drawn as it is (no item format: a
    //  toggle, or an item with no focus text of its own). A complex item's
    //  text is the caller's, stored as given; it is cleaned here, where it
    //  is drawn. A string item's text is clean already (setItems()).
    drawnItemText(item) {
        const text = item ? item.text : '';
        return this.cleanRowText(lineText(null == text ? '' : String(text)));
    }

    //  |item| rendered with |format| (default: the one drawn now)
    renderFocusItemFrame(item, format = this.focusItemFrameFormat()) {
        return this.renderItemFormat(format, item);
    }

    //  The widest of every format |item| may show while focused
    focusItemFrameWidth(item) {
        return this.focusItemFrameFormats().reduce(
            (w, format) =>
                Math.max(
                    w,
                    renderStringLength(this.renderFocusItemFrame(item, format), ANSI_ONLY)
                ),
            0
        );
    }

    //  A rendered frame cut to |width| columns: one wider than the view
    //  would leave its tail past the view's edge, which nothing covers
    clipFocusItemFrame(text, width) {
        if (!(width > 0) || renderStringLength(text, ANSI_ONLY) <= width) {
            return text;
        }
        return this.cleanRowText(renderCut(text, width));
    }

    //  The render cache slot for |index|: one per frame for the focused item
    //  while it animates. Drawing the focused item at an index the cycle is
    //  not on (navigation) starts the cycle again from frame 0.
    _renderCacheSlot(index, focusItem) {
        if (!focusItem) {
            return 'standard';
        }
        if (!this._focusFramesOn || !this.hasFocusItemFrames()) {
            return 'focus';
        }
        if (index !== this._focusFrameItem) {
            this._restartFocusFrames(index);
        }
        return `focus#${this._focusFrame}`;
    }

    //  The focused index was set or moved, perhaps with no draw (a hot key
    //  in HM or FM; an FM move whose redraw left the item out): moved off
    //  the item the cycle is on, the next draw of the focused item starts
    //  at frame 0 -- even back at the same index
    _focusFrameIndexSet() {
        if (this._focusFramesOn && this.focusedItemIndex !== this._focusFrameItem) {
            this._focusFrameItem = null;
            this._focusFrame = 0;
            this._focusFrameDir = 1;
        }
    }

    //
    //  The items changed (setItems(), removeItem(), a sort). With frames,
    //  nothing cached is kept (a cached frame may be another item's now),
    //  and the cycle stops until the focused item is drawn again, which
    //  starts it at frame 0 (_renderCacheSlot()): the new content never
    //  shows mid-cycle, and an emptied list ticks nothing. Views without
    //  frames: untouched.
    //
    _focusFrameItemsChanged() {
        if (!this.focusItemFrames || !this.hasFocusItemFrames()) {
            return;
        }
        this.invalidateRenderCache();
        if (this._focusFramesOn) {
            this._focusFrameItem = null;
            this._focusFrame = 0;
            this._focusFrameDir = 1;
            FrameClock.unregister(this);
        }
    }

    //  The subclass's check, each tick: is item |index| on screen now, drawn
    //  as the focused item?
    isFocusItemFrameVisible() {
        return false;
    }

    //  Focus gained or lost (or the frames changed): animate or not
    _updateFocusFrames() {
        const on =
            !!this.hasFocus &&
            this.hasFocusItemFrames() &&
            !View.isDestroyed(this) &&
            clientAnimates(this.client);
        if (!on) {
            if (this._focusFramesOn) {
                this._stopFocusFrames();
            }
            return;
        }
        this._focusFramesOn = true;
        this._restartFocusFrames(this.focusedItemIndex);
    }

    _stopFocusFrames() {
        this._focusFramesOn = false;
        this._focusFrame = 0;
        this._focusFrameDir = 1;
        this._focusFrameItem = null;
        FrameClock.unregister(this);
    }

    //  The cycle from frame 0 at item |index|; on the clock if there is
    //  more than one frame and something to show
    _restartFocusFrames(index) {
        this._focusFrameItem = index;
        this._focusFrame = 0;
        this._focusFrameDir = 1;
        if (this.focusItemFrames.length < 2 || !this.items || 0 === this.items.length) {
            FrameClock.unregister(this);
            return;
        }
        frameClockFor(this.client).register(this, {
            tick: () => this._tickFocusFrames(),
            interval: this.focusItemFrameInterval,
            delay: this._focusFrameWait(0),
        });
    }

    //  ms frame |i| shows for (the clock applies the floor)
    _focusFrameWait(i) {
        const d = this.focusItemFrameDurations && this.focusItemFrameDurations[i];
        return Number.isFinite(d) && d >= 0 ? d : this.focusItemFrameInterval;
    }

    _advanceFocusFrame() {
        const n = this.focusItemFrames.length;
        const i = this._focusFrame;
        if ('pingpong' === this.focusItemFrameMode) {
            if (i + this._focusFrameDir < 0 || i + this._focusFrameDir >= n) {
                this._focusFrameDir = -this._focusFrameDir;
            }
            this._focusFrame = Math.min(Math.max(i + this._focusFrameDir, 0), n - 1);
        } else {
            this._focusFrame = (i + 1) % n;
        }
    }

    //  The clock's tick: the next frame of the focused item, drawn if it is
    //  on screen. The index and window are read now, never kept from an
    //  earlier tick: a key handler's redraw always finishes before a tick.
    _tickFocusFrames() {
        if (
            View.isDestroyed(this) ||
            !this._focusFramesOn ||
            !this.hasFocusItemFrames() ||
            this.focusItemFrames.length < 2 ||
            !this.items ||
            0 === this.items.length
        ) {
            return { stop: true };
        }
        const index = this.focusedItemIndex;
        if (!clientAnimates(this.client)) {
            //  switched off since focus (a config reload, the menu's
            //  config.animations): the static format, drawn once
            this._focusFramesOn = false;
            this._focusFrame = 0;
            this._focusFrameDir = 1;
            this._focusFrameItem = null;
            if (!this.isFocusItemFrameVisible(index)) {
                return { stop: true };
            }
            return {
                draw: () => {
                    if (
                        index === this.focusedItemIndex &&
                        this.isFocusItemFrameVisible(index)
                    ) {
                        this.drawItem(index);
                    }
                },
                stop: true,
            };
        }
        if (index !== this._focusFrameItem) {
            //  moved without a draw of the new item: start it at frame 0
            this._focusFrameItem = index;
            this._focusFrame = 0;
            this._focusFrameDir = 1;
        } else {
            this._advanceFocusFrame();
        }
        if (!this.isFocusItemFrameVisible(index)) {
            //  not on screen (an HM item past the terminal, an FM item on
            //  another page, a layout waiting for its redraw): stop, rather
            //  than wake for nothing; the next draw of the focused item
            //  starts the cycle again at frame 0 (_renderCacheSlot())
            this._focusFrameItem = null;
            this._focusFrame = 0;
            this._focusFrameDir = 1;
            return { stop: true };
        }
        const next = this._focusFrameWait(this._focusFrame);
        return {
            draw: () => {
                if (
                    index === this.focusedItemIndex &&
                    this.isFocusItemFrameVisible(index)
                ) {
                    this.drawItem(index);
                }
            },
            next,
        };
    }

    _warnFocusFrames(key, obj, msg) {
        if (this._focusFrameWarned[key]) {
            return;
        }
        this._focusFrameWarned[key] = true;
        const log = this.client && this.client.log;
        if (log && _.isFunction(log.warn)) {
            log.warn(
                Object.assign(
                    {
                        viewId: this.id,
                        menuName: _.get(this.client, 'currentMenuModule.menuName'),
                    },
                    obj
                ),
                msg
            );
        }
    }

    _setFocusItemFrames(value) {
        let frames = null;
        if (Array.isArray(value)) {
            frames = value.filter(f => _.isString(f));
            if (frames.length !== value.length) {
                this._warnFocusFrames(
                    'frames',
                    { focusItemFrames: value },
                    '"focusItemFrames" holds something that is not a format string; ignored'
                );
            }
        } else if (_.isString(value)) {
            frames = [value];
        } else if (undefined !== value && null !== value && false !== value) {
            this._warnFocusFrames(
                'frames',
                { focusItemFrames: value },
                '"focusItemFrames" is not a list of formats; ignored'
            );
        }
        this.focusItemFrames = frames && frames.length > 0 ? frames : null;
        if (this.focusItemFrames && !this.focusItemFramesSupported()) {
            this._warnFocusFrames(
                'unsupported',
                {},
                '"focusItemFrames" is not supported by this view; ignored'
            );
        }
    }

    //  With per-item focusItems as well, focusItems are drawn (warned once)
    _checkFocusFramesAndItems() {
        if (
            null !== this.focusItemFrames &&
            this.hasFocusItems() &&
            this.focusItemFramesSupported()
        ) {
            this._warnFocusFrames(
                'focusItems',
                {},
                '"focusItemFrames" and "focusItems" are both set; focusItems are drawn, the frames ignored'
            );
        }
    }

    setFocus(focused) {
        super.setFocus(focused);

        //  nothing to do (nor undo) for a view without frames: as before
        if (this._focusFramesOn || this.hasFocusItemFrames()) {
            this._updateFocusFrames();
        }
    }

    //  ── Skipped items ────────────────────────────────────────────────────────

    //  Subclasses that move the focus past skipped items say so
    skipItemsSupported() {
        return false;
    }

    //  True if focus passes over item |index| (see Skipped items, above)
    isItemSkipped(index) {
        const item = this.items[index];
        if (!item || !this.skipItemsSupported()) {
            return false;
        }
        if (false === item.selectable) {
            return true;
        }
        return this.skipEmptyItems && isBlankItemText(this._skipTestText(item));
    }

    //  What the blank test looks at: the text the item is drawn with. A
    //  complex item is drawn from its fields through itemFormat and may
    //  have no `text` at all ({ userName, ts } with "{userName}").
    _skipTestText(item) {
        return this.complexItems && this.itemFormat
            ? this.renderItemFormat(this.itemFormat, item)
            : item.text;
    }

    hasSkippedItems() {
        if (!this.skipItemsSupported() || (!this.skipEmptyItems && !this.complexItems)) {
            return false; //  string items with no skipEmptyItems: none, quickly
        }
        return this.items.some((item, i) => this.isItemSkipped(i));
    }

    _isFocusable(index) {
        return !!this.items[index] && !this.isItemSkipped(index);
    }

    //  The first item at or after |from| focus can land on; -1 if none
    _firstFocusable(from = 0) {
        for (let i = Math.max(0, from); i < this.items.length; ++i) {
            if (this._isFocusable(i)) {
                return i;
            }
        }
        return -1;
    }

    //  The last item at or before |from| focus can land on; -1 if none
    _lastFocusable(from = this.items.length - 1) {
        for (let i = Math.min(from, this.items.length - 1); i >= 0; --i) {
            if (this._isFocusable(i)) {
                return i;
            }
        }
        return -1;
    }

    //  One step from |from| in |dir| (1 or -1), wrapping at the ends, past
    //  skipped items: the item the cursor keys move to. Bounded by the item
    //  count, so a list with nothing to focus gives -1 rather than looping.
    _stepFocusable(from, dir) {
        const count = this.items.length;
        for (let step = 1; step <= count; ++step) {
            const i = (((from + dir * step) % count) + count) % count;
            if (this._isFocusable(i)) {
                return i;
            }
        }
        return -1;
    }

    //  The focused item, if skipped, moves to the next one that is not (a
    //  leading separator), else to the one before (a trailing one). With
    //  nothing to focus, or nothing skipped, it stays.
    _skipFocusedItem() {
        if (!this.hasSkippedItems() || this._isFocusable(this.focusedItemIndex)) {
            return;
        }
        let index = this._firstFocusable(this.focusedItemIndex);
        if (-1 === index) {
            index = this._lastFocusable(this.focusedItemIndex);
        }
        if (-1 !== index) {
            this.focusedItemIndex = index;
        }
    }

    //  hot keys that point at a skipped item are ignored
    getHotKeyItemIndex(ch) {
        if (ch && this.hotKeys) {
            const keyIndex =
                this.hotKeys[this.caseInsensitiveHotKeys ? ch.toLowerCase() : ch];
            if (_.isNumber(keyIndex) && !this.isItemSkipped(keyIndex)) {
                return keyIndex;
            }
        }
        return -1;
    }

    emitIndexUpdate() {
        this._focusFrameIndexSet();
        this.emit('index update', this.focusedItemIndex);
    }

    setTextOverflow(overflow) {
        this.textOverflow = overflow;
        this.invalidateRenderCache();
    }

    hasTextOverflow() {
        return this.textOverflow != undefined;
    }

    setItems(items) {
        if (Array.isArray(items)) {
            this.sorted = false;
            this.renderCache = {};

            //
            //  Items can be an array of strings or an array of objects.
            //
            //  In the case of objects, items are considered complex and
            //  may have one or more members that can later be formatted
            //  against. The default member is 'text'. The member 'data'
            //  may be overridden to provide a form value other than the
            //  item's index.
            //
            //  Items can be formatted with 'itemFormat' and 'focusItemFormat'
            //
            //  A string item's text is rendered and cleaned here; a complex
            //  item is kept as given (its fields are read back) and cleaned
            //  where it is drawn (renderItemFormat(), drawnItemText()).
            this.items = items.map(item => {
                if (_.isString(item)) {
                    return {
                        text: itemDisplayText(
                            item,
                            this.client,
                            this.disablePipe,
                            this.client
                        ),
                    };
                }
                this.complexItems = true;
                return Object.assign({}, { text: '' }, item);
            });

            if (this.complexItems) {
                this.itemFormat = this.itemFormat || '{text}';
            }

            this._skipFocusedItem();

            this.invalidateRenderCache();
            this._focusFrameItemsChanged();
        }
    }

    getRenderCacheItem(index, focusItem = false) {
        //  first, even on a miss: it may start the focus frames again
        const slot = this._renderCacheSlot(index, focusItem);
        const item = this.renderCache[index];
        return item && item[slot];
    }

    removeRenderCacheItem(index) {
        delete this.renderCache[index];
    }

    setRenderCacheItem(index, rendered, focusItem = false) {
        this.renderCache[index] = this.renderCache[index] || {};
        this.renderCache[index][this._renderCacheSlot(index, focusItem)] = rendered;
    }

    invalidateRenderCache() {
        this.renderCache = {};
    }

    setSort(sort) {
        if (this.sorted || !Array.isArray(this.items) || 0 === this.items.length) {
            return;
        }

        const key = true === sort ? 'text' : sort;
        if ('text' !== sort && !this.complexItems) {
            return; //  need a valid sort key
        }

        this.items.sort((a, b) => {
            const a1 = a[key];
            const b1 = b[key];
            if (!a1) {
                return -1;
            }
            if (!b1) {
                return 1;
            }
            return a1.localeCompare(b1, undefined, {
                sensitivity: 'base',
                numeric: true,
            });
        });

        this.sorted = true;
        this._skipFocusedItem();
        //  cached by index, and the items moved
        this.invalidateRenderCache();
        this._focusFrameItemsChanged();
    }

    removeItem(index) {
        this.sorted = false;
        this.items.splice(index, 1);

        if (this.focusItems) {
            this.focusItems.splice(index, 1);
        }

        if (this.focusedItemIndex >= index) {
            this.focusedItemIndex = Math.max(this.focusedItemIndex - 1, 0);
        }
        this._skipFocusedItem();

        //  the whole cache: the entries after |index| moved down one, so
        //  each would draw the item that used to be there (#1160)
        this.invalidateRenderCache();
        this._focusFrameItemsChanged();

        this.positionCacheExpired = true;
    }

    getCount() {
        return this.items.length;
    }

    getItems() {
        if (this.complexItems) {
            return this.items;
        }

        return this.items.map(item => item.text);
    }

    getItem(index) {
        if (index < 0 || index > this.items.length - 1) {
            return null;
        }

        if (this.complexItems) {
            return this.items[index];
        }

        return this.items[index].text;
    }

    focusNext() {
        this.emitIndexUpdate();
    }

    focusPrevious() {
        this.emitIndexUpdate();
    }

    focusNextPageItem() {
        this.emitIndexUpdate();
    }

    focusPreviousPageItem() {
        this.emitIndexUpdate();
    }

    focusFirst() {
        this.emitIndexUpdate();
    }

    focusLast() {
        this.emitIndexUpdate();
    }

    //  Clamp to a valid index; an empty list has none, so park at 0 where
    //  getItem() and the draw paths already no-op.
    setFocusItemIndex(index) {
        this.focusedItemIndex = this.items.length
            ? Math.min(Math.max(index, 0), this.items.length - 1)
            : 0;
        this._skipFocusedItem();
        this._focusFrameIndexSet();
    }

    getFocusItemIndex() {
        return this.focusedItemIndex;
    }

    onKeyPress(ch, key) {
        const itemIndex = this.getHotKeyItemIndex(ch);
        if (itemIndex >= 0) {
            this.setFocusItemIndex(itemIndex);

            if (true === this.hotKeySubmit) {
                this.emit('action', 'accept');
            }
        }

        //  focus is on a skipped item only when every item is skipped:
        //  there is nothing to select, so Enter submits nothing
        if (
            key &&
            this.isItemSkipped(this.focusedItemIndex) &&
            this.isKeyMapped('accept', key.name)
        ) {
            return this.emit('key press', ch, key);
        }

        super.onKeyPress(ch, key);
    }

    setFocusItems(items) {
        if (items) {
            this.focusItems = [];
            items.forEach(itemText => {
                const text = itemDisplayText(
                    itemText,
                    this.client,
                    this.disablePipe,
                    this.client
                );
                this.focusItems.push({ text });
            });
        }
    }

    setItemSpacing(itemSpacing) {
        itemSpacing = parseInt(itemSpacing);
        assert(_.isNumber(itemSpacing));

        this.itemSpacing = itemSpacing;
        this.positionCacheExpired = true;
    }

    setItemHorizSpacing(itemHorizSpacing) {
        itemHorizSpacing = parseInt(itemHorizSpacing);
        assert(_.isNumber(itemHorizSpacing));

        this.itemHorizSpacing = itemHorizSpacing;
        this.positionCacheExpired = true;
    }

    setPropertyValue(propName, value) {
        switch (propName) {
            case 'itemSpacing':
                this.setItemSpacing(value);
                break;
            case 'itemHorizSpacing':
                this.setItemHorizSpacing(value);
                break;
            case 'items':
                this.setItems(value);
                break;
            case 'focusItems':
                this.setFocusItems(value);
                //  with frames: they no longer draw the focused item
                if (null !== this.focusItemFrames) {
                    this._checkFocusFramesAndItems();
                    this.invalidateRenderCache();
                    this._updateFocusFrames();
                }
                break;
            case 'focusItemFrames':
                this._setFocusItemFrames(value);
                this._checkFocusFramesAndItems();
                this.invalidateRenderCache();
                if (this.hasFocus) {
                    this._updateFocusFrames();
                }
                break;
            case 'focusItemFrameInterval': {
                const ms = parseMs(value);
                if (undefined === ms) {
                    this.focusItemFrameInterval = DEFAULT_FRAME_INTERVAL_MS;
                } else if (Number.isNaN(ms)) {
                    this._warnFocusFrames(
                        'interval',
                        { focusItemFrameInterval: value },
                        `"focusItemFrameInterval" is not a number of ms >= 0; using ${this.focusItemFrameInterval}`
                    );
                } else {
                    this.focusItemFrameInterval = ms;
                }
                break;
            }
            case 'focusItemFrameDurations': {
                //  an entry not set, or not a duration: the interval
                const durations = Array.isArray(value) ? value.map(parseMs) : null;
                if (
                    (null === durations && undefined !== parseMs(value)) ||
                    (durations && durations.some(d => Number.isNaN(d)))
                ) {
                    this._warnFocusFrames(
                        'durations',
                        { focusItemFrameDurations: value },
                        '"focusItemFrameDurations" holds something that is not a number of ms >= 0; focusItemFrameInterval used for it'
                    );
                }
                this.focusItemFrameDurations = durations;
                break;
            }
            case 'focusItemFrameMode':
                if (FOCUS_FRAME_MODES.includes(value)) {
                    this.focusItemFrameMode = value;
                } else {
                    this._warnFocusFrames(
                        'mode',
                        { focusItemFrameMode: value },
                        `Unknown "focusItemFrameMode"; using "${this.focusItemFrameMode}"`
                    );
                }
                break;
            case 'hotKeys':
                this.setHotKeys(value);
                break;
            case 'textOverflow':
                this.setTextOverflow(value);
                break;
            case 'hotKeySubmit':
                this.hotKeySubmit = value;
                break;
            case 'justify':
                this.setJustify(value);
                break;
            case 'fillChar':
                this.setFillChar(value);
                break;
            case 'focusItemIndex':
                this.focusedItemIndex = value;
                this._skipFocusedItem();
                this.invalidateRenderCache();
                this._focusFrameIndexSet();
                break;

            case 'itemFormat':
            case 'focusItemFormat':
                this[propName] = value;
                //  which complex items are blank depends on itemFormat
                this._skipFocusedItem();
                this.invalidateRenderCache();
                break;

            case 'sort':
                this.setSort(value);
                break;

            case 'skipEmptyItems':
                this.skipEmptyItems = true === value;
                this._skipFocusedItem();
                this.invalidateRenderCache();
                break;
        }

        super.setPropertyValue(propName, value);
    }

    setFillChar(fillChar) {
        this.fillChar = miscUtil.valueWithDefault(fillChar, ' ').substr(0, 1);
        this.invalidateRenderCache();
    }

    setJustify(justify) {
        this.justify = justify;
        this.invalidateRenderCache();
        this.positionCacheExpired = true;
    }

    setHotKeys(hotKeys) {
        if (_.isObject(hotKeys)) {
            if (this.caseInsensitiveHotKeys) {
                this.hotKeys = {};
                for (const key in hotKeys) {
                    this.hotKeys[key.toLowerCase()] = hotKeys[key];
                }
            } else {
                this.hotKeys = hotKeys;
            }
        }
    }
}

exports.MenuView = MenuView;
