/* jslint node: true */
'use strict';

//  ENiGMA½
const ANSIEscapeParser = require('./ansi_escape_parser.js').ANSIEscapeParser;
const ANSI = require('./ansi_term.js');
const {
    splitTextAtTerms,
    renderStringLength,
    stripTerminalControls,
} = require('./string_util.js');

//
//  Renders |input| (ANSI) to lines of text. |cb| is called once: with the
//  text, or with the error if anything in the rendering throws. Whatever
//  |cb| itself throws is not ours, and is not caught.
//
//  The input is often text from elsewhere (message bodies, file
//  descriptions), so by default control sequences the canvas cannot replay
//  are removed before it is drawn (they would otherwise land in the canvas
//  as characters and reach the terminal as they are), and the lines it
//  produces are checked again: they hold only text, SGR and SyncTERM font
//  selection. |options.stripControls| false leaves the input as it is.
//
//  With rows: 'auto', the canvas grows with the art, but never to more rows
//  than the input has characters plus one screen (see autoRowLimit()).
//
module.exports = function ansiPrep(input, options, cb) {
    let called = false;

    const once = (err, out) => {
        if (called) {
            return undefined;
        }
        called = true;
        return cb(err, out);
    };

    try {
        return prep(input, options, once);
    } catch (e) {
        if (called) {
            throw e;
        }
        return once(e);
    }
};

const EMPTY_CELL = Object.freeze({});

//  The parser's ceiling: 0x3FFF rows, or the input's line feeds plus one
//  screen if that is more (a long plain body). Below it, no more rows than
//  the input has characters, plus one screen. Nothing shows on a row unless
//  an input character put it there, and a line feed, the cheapest way to
//  start a row, is one character; so real art and text never need more,
//  and a cursor jump past it (ESC[99999;1H) is held at it just as a jump
//  past the terminal's last row is held there on screen.
const AUTO_ROWS_MAX = 0x3fff;

function autoRowLimit(input, termHeight) {
    const lineFeeds = (input.match(/\n/g) || []).length;
    return Math.min(
        Math.max(AUTO_ROWS_MAX, lineFeeds + termHeight),
        input.length + termHeight
    );
}

function prep(input, options, cb) {
    if (!input) {
        return cb(null, '');
    }

    const stripControls = false !== options.stripControls;
    if (stripControls) {
        input = stripTerminalControls(input, { mode: 'canvas' });
        if (!input) {
            return cb(null, '');
        }
    }

    options.termWidth = options.termWidth || 80;
    options.termHeight = options.termHeight || 25;
    options.cols = options.cols || options.termWidth || 80;
    options.rows = options.rows || options.termHeight || 'auto';
    options.startCol = options.startCol || 1;
    options.exportMode = options.exportMode || false;
    //  Export always ends each canvas row with a line terminator: its wrap
    //  then works on one row at a time. Without them a long run of input is
    //  one line, which the export wrap rescans for every chunk it cuts
    //  (#1269). The only caller (FTN export) already asks for them.
    if (options.exportMode) {
        options.forceLineTerm = true;
    }
    options.fillLines = options.fillLines ?? true;
    options.indent = options.indent || 0;

    //  in auto we start out at 25 rows, but can always expand for more.
    //  A row is an array of cells, made when something is written to them:
    //  rows the cursor only passes through cost next to nothing.
    const canvas = Array.from(
        { length: 'auto' === options.rows ? 25 : options.rows },
        () => []
    );
    //  When rows='auto' the canvas expands dynamically, so give the parser a
    //  termHeight well past the real terminal height to prevent it from
    //  capping/clamping the cursor row there.  All art past row termHeight
    //  would otherwise be collapsed onto the last visible row, producing a
    //  scrambled "mash" at the bottom of any art taller than the connected
    //  terminal window.
    const parserTermHeight =
        'auto' === options.rows
            ? autoRowLimit(input, options.termHeight)
            : options.termHeight;

    const parser = new ANSIEscapeParser({
        termHeight: parserTermHeight,
        termWidth: options.termWidth,
    });

    const state = {
        row: 0,
        col: 0,
    };

    let lastRow = 0;

    //  Ensure canvas[row] exists and that the canvas remains dense (no holes).
    //  Holes would turn into undefined entries after slice() and crash the render
    //  loop.  Because we always fill contiguously from canvas.length upward,
    //  canvas.length always points at the first potential hole.
    function ensureRow(row) {
        if (canvas[row]) {
            return;
        }
        for (let r = canvas.length; r <= row; r++) {
            canvas[r] = [];
        }
    }

    //  the cell at |row|, |col| (which exists), made if need be
    function cellAt(row, col) {
        const cells = canvas[row];
        return cells[col] || (cells[col] = {});
    }

    parser.on('position update', (row, col) => {
        state.row = row - 1;
        state.col = col - 1;

        //  Ensure the row exists even when only visited by a cursor movement
        //  (no literal or SGR may ever land here).  This prevents sparse-array
        //  holes from crashing the render loop.
        ensureRow(state.row);

        if (0 === state.col) {
            state.initialSgr = state.lastSgr;
            //  Write initialSgr directly onto the canvas cell so it is captured
            //  even when no character is written at col 0 (B2: color bleed fix).
            //  A cell not made yet has none, so it is only made for one.
            if (canvas[state.row][0] || state.initialSgr) {
                cellAt(state.row, 0).initialSgr = state.initialSgr;
            }
        }

        lastRow = Math.max(state.row, lastRow);
    });

    parser.on('literal', literal => {
        //
        //  CR/LF are handled for 'position update'; we don't need the chars themselves
        //
        literal = literal.replace(/\r?\n|[\r\u2028\u2029]/g, '');

        for (let c of literal) {
            if (
                state.col < options.cols &&
                ('auto' === options.rows || state.row < options.rows)
            ) {
                ensureRow(state.row);

                const cell = cellAt(state.row, state.col);
                cell.char = c;

                if (state.sgr) {
                    cell.sgr = { ...state.sgr };
                    state.lastSgr = cell.sgr;
                    state.sgr = null;
                }
            }

            state.col += 1;
        }
    });

    parser.on('sgr update', sgr => {
        //  When rows is fixed, ignore SGRs that land past the canvas boundary —
        //  do not create overflow rows that would bleed into the output slice.
        //  Always snapshot the SGR object — the parser emits its live
        //  graphicRendition reference, which is mutated in-place by every
        //  subsequent SGR event.  Storing the raw reference means state.lastSgr
        //  (and any canvas cell that aliased it) silently changes under us,
        //  corrupting initialSgr for the next row (B6 fix).
        const sgrSnap = { ...sgr };

        if ('auto' !== options.rows && state.row >= options.rows) {
            state.sgr = sgrSnap;
            state.lastSgr = sgrSnap; //  keep lastSgr current for next row's initialSgr
            return;
        }

        ensureRow(state.row);

        if (state.col < options.cols) {
            cellAt(state.row, state.col).sgr = sgrSnap;
            state.lastSgr = sgrSnap;
        } else {
            state.sgr = sgrSnap;
            state.lastSgr = sgrSnap; //  keep lastSgr current for next row's initialSgr
        }
    });

    function getLastPopulatedColumn(row) {
        let col = row.length;
        while (--col >= 0) {
            const cell = row[col];
            if (cell && (cell.char || cell.sgr)) {
                return col;
            }
        }
        return -1; //  completely empty row
    }

    parser.on('complete', () => {
        const lines = [];
        let sgr;

        canvas.slice(0, lastRow + 1).forEach(row => {
            const lastCol = getLastPopulatedColumn(row) + 1;

            let i;
            let line = options.indent
                ? lines.length > 0
                    ? ' '.repeat(options.indent)
                    : ''
                : '';

            for (i = 0; i < lastCol; ++i) {
                const col = row[i] || EMPTY_CELL;

                sgr =
                    !options.asciiMode && 0 === i
                        ? col.initialSgr
                            ? ANSI.getSGRFromGraphicRendition(col.initialSgr)
                            : ''
                        : '';

                if (!options.asciiMode && col.sgr) {
                    sgr += ANSI.getSGRFromGraphicRendition(col.sgr);
                }

                line += `${sgr}${col.char || ' '}`;
            }

            //  Only emit blackBG + fill when fillLines is active.  Emitting
            //  blackBG unconditionally (even with fillLines=false) would change
            //  terminal state after every row and bleed into the next row's SGR.
            if (i < options.cols && options.fillLines) {
                line += options.asciiMode ? '' : ANSI.blackBG();
                line += ' '.repeat(options.cols - i);
            }

            if (options.startCol + i < options.termWidth || options.forceLineTerm) {
                line += '\r\n';
            }

            lines.push(line);
        });

        let output = lines.join('');

        //  The canvas emits only text, its own SGR and CRLF, and characters
        //  it was given; this makes that the contract rather than a property
        //  of the parser, and closes a font selection the canvas edge cut in
        //  two (whose remains would read the next row as parameters).
        //  Before export mode adds its own cursor movement. ASCII output
        //  (asciiMode: no SGR either) keeps no font selection.
        if (stripControls) {
            output = stripTerminalControls(output, { fontSelect: !options.asciiMode });
        }

        if (options.exportMode) {
            //
            //  Export mode post-processing:
            //
            //  * Hard-wrap ALL lines at <= 79 *characters* (not visible columns).
            //    When a line must wrap early, prefix the continuation with
            //    ESC[A ESC[<N>C to return to the correct render column.
            //
            //  * :TODO: Replace runs of spaces with ESC[<N>C to compress the output.
            //
            //  :TODO: Ideally this would be integrated into the canvas render loop
            //         above, but the current approach is correct and good enough.
            //
            const MAX_CHARS = 79 - 8; //  79 max, − 8 for the ESC sequences we may prefix
            let exportOutput = '';

            let m;
            let afterSeq;
            let wantMore;
            let renderStart;

            //  Compile the regexp once for the entire export pass.
            const ANSI_REGEXP = ANSI.getFullMatchRegExp();

            splitTextAtTerms(output).forEach(fullLine => {
                renderStart = 0;

                while (fullLine.length > 0) {
                    let splitAt;
                    ANSI_REGEXP.lastIndex = 0; //  reset for each slice of fullLine
                    wantMore = true;

                    while ((m = ANSI_REGEXP.exec(fullLine))) {
                        afterSeq = m.index + m[0].length;

                        if (afterSeq < MAX_CHARS) {
                            //  after current seq
                            splitAt = afterSeq;
                        } else {
                            if (m.index < MAX_CHARS) {
                                //  before last found seq
                                splitAt = m.index;
                                wantMore = false; //  can't eat up any more
                            }

                            break; //  seq's beyond this point are >= MAX_CHARS
                        }
                    }

                    if (splitAt) {
                        if (wantMore) {
                            splitAt = Math.min(fullLine.length, MAX_CHARS - 1);
                        }
                    } else {
                        splitAt = Math.min(fullLine.length, MAX_CHARS - 1);
                    }

                    const part = fullLine.slice(0, splitAt);
                    fullLine = fullLine.slice(splitAt);
                    //  Measured in the UI dialect on purpose. What counts is
                    //  what the receiving system draws, and receivers differ:
                    //  Renegade-family ones draw |07 as colour (0 columns, as
                    //  here) but have no '||' escape, so a line holding '||'
                    //  continues a column early per pair there. It is export
                    //  only and the receivers vary, so it stays as it is
                    //  (pinned in pipe_codes_output_pins.test.js).
                    renderStart += renderStringLength(part);
                    exportOutput += `${part}\r\n`;

                    if (fullLine.length > 0) {
                        //  more to go for this visual line: go up and reposition
                        //  at the correct render column to continue drawing
                        exportOutput += `${ANSI.up()}${ANSI.right(renderStart)}`;
                    }
                    //  last chunk: \r\n already advanced past the visual line,
                    //  no up() — that would mis-position the start of the next line
                }
            });

            return cb(null, exportOutput);
        }

        return cb(null, output);
    });

    parser.parse(input);
}
