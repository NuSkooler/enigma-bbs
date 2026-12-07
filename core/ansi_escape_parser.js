/* jslint node: true */
'use strict';

const miscUtil = require('./misc_util.js');
const ansi = require('./ansi_term.js');
const Log = require('./logger.js').log;

//  deps
const events = require('events');
const util = require('util');

exports.ANSIEscapeParser = ANSIEscapeParser;

const CR = 0x0d;
const LF = 0x0a;

//  The control sequences the parser acts on (and passes on)
const ESCAPE_SEQUENCE_RE_SOURCE =
    '(?:\\x1b)(?:(?:\\x5b([?=;0-9]*?)([ABCDEFGfHJKLmMsSTuUYZt@PXhlnpt]))|([78DEHM]))';

//
//  With |ripCommands| (.rip art only; see core/art.js), a RIPscrip command
//  line as well, as group 4: '!|', 0x01 '|' or 0x02 '|' at the start of a
//  line (the start of the art, or straight after a CR or LF), through the
//  line break that ends it. A line break after an odd number of backslashes
//  is a continuation, and the command carries on into the next line (pairs
//  of backslashes are escaped backslashes): SyncTERM's rule (ripper.c), and
//  IcyTerm's. The break that ends the command is CR LF, CR or LF, or the
//  end of the art (a lone backslash at the very end included).
//
//  A RIP terminal takes such a line, its line break included, as a command:
//  nothing of it is drawn as text, and the text cursor does not move (seen
//  in SyncTERM's ripper.c: the CR ends the command and the byte after it is
//  swallowed; IcyTerm's parser keeps both from its text parser). So the
//  parser passes it on whole as a 'rip' event and counts no columns or rows
//  for it, and MCI codes inside it are not looked for.
//
const RIP_COMMAND_RE_SOURCE =
    '((?<![^\\r\\n])[\\x21\\x01\\x02]\\|' +
    '(?:[^\\r\\n\\\\]|\\\\[^\\r\\n]|\\\\(?:\\r\\n|\\r|\\n)|\\\\$)*' +
    '(?:\\r\\n|\\r|\\n|$))';

function parseRegExp(ripCommands) {
    return new RegExp(
        ripCommands
            ? `${ESCAPE_SEQUENCE_RE_SOURCE}|${RIP_COMMAND_RE_SOURCE}`
            : ESCAPE_SEQUENCE_RE_SOURCE,
        'g'
    );
}

function ANSIEscapeParser(options) {
    var self = this;

    events.EventEmitter.call(this);

    this.column = 1;
    this.graphicRendition = {};

    options = miscUtil.valueWithDefault(options, {
        mciReplaceChar: '',
        termHeight: 25,
        termWidth: 80,
        trailingLF: 'default', //  default|omit|no|yes, ...
    });

    //  RIPscrip command lines are passed on as 'rip' events, taking no room
    //  on the screen: for .rip art only (see RIP_COMMAND_RE_SOURCE)
    this.ripCommands = true === options.ripCommands;

    this.parseState = {
        re: parseRegExp(this.ripCommands),
    };

    this.mciReplaceChar = miscUtil.valueWithDefault(options.mciReplaceChar, '');
    //  a size of 0 (or anything not positive) is no size: the default stands
    this.termHeight = options.termHeight > 0 ? options.termHeight : 25;
    this.termWidth = options.termWidth > 0 ? options.termWidth : 80;
    this.breakWidth = this.termWidth;
    // toNumber takes care of null, undefined etc as well.
    let artWidth = Number(options.artWidth);
    if (!Number.isNaN(artWidth) && artWidth > 0 && artWidth < this.breakWidth) {
        this.breakWidth = options.artWidth;
    }
    this.trailingLF = miscUtil.valueWithDefault(options.trailingLF, 'default');

    //
    //  |deferredWrap|: a character drawn in the last column leaves the
    //  cursor there, with a wrap pending, as a VT terminal's autowrap does;
    //  the wrap happens when the next character is drawn, and a CR, LF or
    //  cursor movement before that cancels it. So an exactly-full line
    //  ended with CRLF takes one row, not two. Off by default: art.display()
    //  keeps wrapping at once, as it always has. Used to draw art into a
    //  cell grid off screen (core/ansi_canvas.js).
    //
    this.deferredWrap = true === options.deferredWrap;
    this.wrapPending = false;

    //
    //  |extendedSgr|: SGR 38, 48 and 58 take their sub-parameters with them
    //  (5;n or 2;r;g;b), rather than those being read as attributes of their
    //  own (38;5;n as blink, and n as whatever it happens to be), and an
    //  'sgr unsupported' event (args) is emitted for them and for the
    //  aixterm bright colours 90-97 and 100-107 (90 is still taken as the
    //  foreground, as always). Off by default: art.display() reads SGR as it
    //  always has. Used by core/ansi_canvas.js.
    //
    this.extendedSgr = true === options.extendedSgr;

    this.row = Math.min(options?.startRow ?? 1, this.termHeight);

    self.moveCursor = function (cols, rows) {
        self.column += cols;
        self.row += rows;

        self.column = Math.max(self.column, 1);
        self.column = Math.min(self.column, self.termWidth); //  can't move past term width
        self.row = Math.max(self.row, 1);

        self.positionUpdated();
    };

    self.saveCursorPosition = function () {
        self.savedPosition = {
            row: self.row,
            column: self.column,
        };
    };

    self.restoreCursorPosition = function () {
        //  nothing saved: nothing to restore
        if (!self.savedPosition) {
            return;
        }

        //  The saved row can be off the screen: it scrolled away after the
        //  save (positionUpdated() moves it along). Restoring puts the cursor
        //  at the nearest place on the screen; it never scrolls.
        self.row = Math.min(Math.max(self.savedPosition.row, 1), self.termHeight);
        self.column = Math.min(Math.max(self.savedPosition.column, 1), self.termWidth);

        self.positionUpdated();
        //      self.rowUpdated();
    };

    self.clearScreen = function () {
        self.column = 1;
        self.row = 1;
        self.positionUpdated();
        self.emit('clear screen');
    };

    self.positionUpdated = function () {
        self.wrapPending = false;
        if (self.row > self.termHeight) {
            if (this.savedPosition) {
                this.savedPosition.row -= self.row - self.termHeight;
            }
            self.emit('scroll', self.row - self.termHeight);
            self.row = self.termHeight;
        } else if (self.row < 1) {
            if (this.savedPosition) {
                this.savedPosition.row -= self.row - 1;
            }
            self.emit('scroll', self.row - 1);
            self.row = 1;
        }
        self.emit('position update', self.row, self.column);
    };

    function literal(text) {
        const len = text.length;
        let pos = 0;
        let start = 0;
        let charCode;
        let lastCharCode;

        while (pos < len) {
            //  The whole code unit, not its low byte: decoded art (UTF-8)
            //  has characters such as U+010D or U+250A whose low byte is a
            //  CR or LF, and they are characters, not line breaks. CP437
            //  decoded art has none (no CP437 byte decodes to one).
            charCode = text.charCodeAt(pos);

            switch (charCode) {
                case CR:
                    self.emit('literal', text.slice(start, pos + 1));
                    start = pos + 1;

                    self.column = 1;

                    self.positionUpdated();
                    break;

                case LF:
                    //  Handle ANSI saved with UNIX-style LF's only
                    //  vs the CRLF pairs
                    if (lastCharCode !== CR) {
                        self.column = 1;
                    }

                    self.emit('literal', text.slice(start, pos + 1));
                    start = pos + 1;

                    self.row += 1;

                    self.positionUpdated();
                    break;

                default:
                    if (self.wrapPending) {
                        //  deferredWrap: the line was full; this character
                        //  starts the next one
                        if (pos > start) {
                            self.emit('literal', text.slice(start, pos));
                        }
                        start = pos;
                        if (self.breakWidth < self.termWidth) {
                            self.emit('literal', '\r\n');
                        }
                        self.column = 1;
                        self.row += 1;
                        self.positionUpdated();
                    }

                    if (self.column === self.breakWidth && self.deferredWrap) {
                        self.emit('literal', text.slice(start, pos + 1));
                        start = pos + 1;
                        self.wrapPending = true;
                    } else if (self.column === self.breakWidth) {
                        self.emit('literal', text.slice(start, pos + 1));
                        start = pos + 1;

                        // If we hit breakWidth before termWidth then we need to force the terminal to go to the next line.
                        if (self.column < self.termWidth) {
                            self.emit('literal', '\r\n');
                        }
                        self.column = 1;
                        self.row += 1;
                        self.positionUpdated();
                    } else {
                        self.column += 1;
                    }
                    break;
            }

            ++pos;
            lastCharCode = charCode;
        }

        //
        //  Finalize this chunk
        //
        if (self.column > self.breakWidth) {
            self.column = 1;
            self.row += 1;

            self.positionUpdated();
        }

        const rem = text.slice(start);
        if (rem) {
            self.emit('literal', rem);
        }
    }

    function parseMCI(buffer) {
        //  :TODO: move this to "constants" seciton @ top
        var mciRe = /%([A-Z]{2})([0-9]{1,2})?(?:\(([0-9A-Za-z,]+)\))*/g;
        var pos = 0;
        var match;
        var mciCode;
        var args;
        var id;

        do {
            pos = mciRe.lastIndex;
            match = mciRe.exec(buffer);

            if (null !== match) {
                if (match.index > pos) {
                    literal(buffer.slice(pos, match.index));
                }

                mciCode = match[1];
                id = match[2] || null;

                if (match[3]) {
                    args = match[3].split(',');
                } else {
                    args = [];
                }

                //  if MCI codes are changing, save off the current color
                var fullMciCode = mciCode + (id || '');
                if (self.lastMciCode !== fullMciCode) {
                    self.lastMciCode = fullMciCode;

                    self.graphicRenditionForErase = Object.assign(
                        {},
                        self.graphicRendition
                    );
                }

                self.emit('mci', {
                    position: [self.row, self.column],
                    mci: mciCode,
                    id: id ? parseInt(id, 10) : null,
                    args: args,
                    SGR: ansi.getSGRFromGraphicRendition(self.graphicRendition, true),
                });

                if (self.mciReplaceChar.length > 0) {
                    //  The replacement is drawn in the rendition the run of
                    //  codes started in; the terminal is then put back in the
                    //  art's own rendition, so art after the code draws as
                    //  the art says (e.g. an ESC[1m between two codes).
                    const emitSgr = sgrCtrl => {
                        self.emit(
                            'control',
                            sgrCtrl,
                            'm',
                            sgrCtrl.slice(2).split(/[;m]/).slice(0, 3)
                        );
                    };

                    emitSgr(
                        ansi.getSGRFromGraphicRendition(self.graphicRenditionForErase)
                    );

                    literal(new Array(match[0].length + 1).join(self.mciReplaceChar));

                    //  only when they differ: art with no SGR between its
                    //  codes is sent as it always has been
                    const currentSgr = ansi.getSGRFromGraphicRendition(
                        self.graphicRendition,
                        true
                    );
                    if (
                        currentSgr !==
                        ansi.getSGRFromGraphicRendition(
                            self.graphicRenditionForErase,
                            true
                        )
                    ) {
                        emitSgr(currentSgr);
                    }

                    //  the terminal's rendition is the parser's again
                    self.emit('sgr update', self.graphicRendition);
                } else {
                    literal(match[0]);
                }
            }
        } while (0 !== mciRe.lastIndex);

        if (pos < buffer.length) {
            literal(buffer.slice(pos));
        }
    }

    self.reset = function (input) {
        self.wrapPending = false;
        self.column = 1;
        self.row = Math.min(options?.startRow ?? 1, self.termHeight);

        self.parseState = {
            //  ignore anything past EOF marker, if any
            buffer: input.split(String.fromCharCode(0x1a), 1)[0],
            re: parseRegExp(self.ripCommands),
            stop: false,
        };
    };

    self.stop = function () {
        self.parseState.stop = true;
    };

    self.parse = function (input) {
        if (input) {
            self.reset(input);
        }

        //  :TODO: ensure this conforms to ANSI-BBS / CTerm / bansi.txt for movement/etc.
        var pos;
        var match;
        var opCode;
        var args;
        var re = self.parseState.re;
        var buffer = self.parseState.buffer;

        self.parseState.stop = false;

        do {
            if (self.parseState.stop) {
                return;
            }

            pos = re.lastIndex;
            match = re.exec(buffer);

            if (null !== match) {
                if (match.index > pos) {
                    parseMCI(buffer.slice(pos, match.index));
                }

                if (undefined !== match[4]) {
                    //  a RIPscrip command line (ripCommands only): as it is
                    self.emit('rip', match[0]);
                    continue;
                }

                opCode = match[2];
                //  convert to array of ints; two character escapes (ESC 7) have no
                //  parameter group
                args =
                    undefined === match[1]
                        ? []
                        : match[1].split(';').map(v => parseInt(v, 10));

                // Handle the case where there is no bracket
                if (match[3] != null) {
                    opCode = match[3];
                    args = [];
                    // no bracket
                    switch (opCode) {
                        // save cursor position
                        case '7':
                            escape('s', args);
                            break;
                        // restore cursor position
                        case '8':
                            escape('u', args);
                            break;

                        // scroll up
                        case 'D':
                            escape('S', args);
                            break;

                        // move to next line
                        case 'E':
                            // functonality is the same as ESC [ E
                            escape(opCode, args);
                            break;

                        //  set a tab stop (HTS): nothing is drawn, and the
                        //  parser has no tab stops to set
                        case 'H':
                            break;

                        // scroll down
                        case 'M':
                            escape('T', args);
                            break;
                    }
                } else {
                    escape(opCode, args);
                }

                self.emit('control', match[0], opCode, args);
            }
        } while (0 !== re.lastIndex);

        if (pos < buffer.length) {
            var lastBit = buffer.slice(pos);

            //  handles either \r\n or \n
            if ('\n' === lastBit.slice(-1).toString()) {
                switch (self.trailingLF) {
                    case 'default':
                        //
                        //  Default is to *not* omit the trailing LF
                        //  if we're going to end on termHeight
                        //
                        if (this.termHeight === self.row) {
                            lastBit = lastBit.slice(0, -1);
                        }
                        break;

                    case 'omit':
                    case 'no':
                    case false:
                        lastBit = lastBit.slice(0, -1);
                        break;
                }
            }

            parseMCI(lastBit);
        }

        self.emit('complete');
    };

    function escape(opCode, args) {
        let arg;

        switch (opCode) {
            //  cursor up
            case 'A':
                //arg = args[0] || 1;
                arg = isNaN(args[0]) ? 1 : args[0];
                self.moveCursor(0, -arg);
                break;

            //  cursor down
            case 'B':
                //arg = args[0] || 1;
                arg = isNaN(args[0]) ? 1 : args[0];
                self.moveCursor(0, arg);
                break;

            //  cursor forward/right
            case 'C':
                //arg = args[0] || 1;
                arg = isNaN(args[0]) ? 1 : args[0];
                self.moveCursor(arg, 0);
                break;

            //  cursor back/left
            case 'D':
                //arg = args[0] || 1;
                arg = isNaN(args[0]) ? 1 : args[0];
                self.moveCursor(-arg, 0);
                break;

            //  next line (NEL, CNL): down, to the first column
            case 'E':
                arg = isNaN(args[0]) ? 1 : args[0];
                self.column = 1;
                if (self.row + arg > self.termHeight) {
                    self.emit('scroll', arg - (self.termHeight - self.row));
                    self.moveCursor(0, self.termHeight - self.row);
                } else {
                    self.moveCursor(0, arg);
                }
                break;

            //  previous line (CPL): up, to the first column
            case 'F':
                arg = isNaN(args[0]) ? 1 : args[0];
                self.column = 1;
                if (self.row - arg < 1) {
                    self.emit('scroll', -(arg - (self.row - 1)));
                    self.moveCursor(0, 1 - self.row);
                } else {
                    self.moveCursor(0, -arg);
                }
                break;

            // absolute horizontal cursor position
            case 'G':
                arg = isNaN(args[0]) ? 1 : args[0];
                self.column = Math.max(1, arg);
                self.positionUpdated();
                break;

            case 'f': //  horiz & vertical
            case 'H': //  cursor position
                //self.row  = args[0] || 1;
                //self.column   = args[1] || 1;
                //  0 is the same as 1 (the first row, the first column)
                self.row = isNaN(args[0]) ? 1 : Math.max(args[0], 1);
                self.column = isNaN(args[1]) ? 1 : Math.max(args[1], 1);
                //self.rowUpdated();
                self.positionUpdated();
                break;

            //  erase display/screen
            //  'erase rows' (startRow, endRow, 'below' | 'above', column):
            //  a terminal erases the cursor's row only from (below) or up
            //  to and including (above) the cursor's column
            case 'J':
                if (isNaN(args[0]) || 0 === args[0]) {
                    self.emit(
                        'erase rows',
                        self.row,
                        self.termHeight,
                        'below',
                        self.column
                    );
                } else if (1 === args[0]) {
                    self.emit('erase rows', 1, self.row, 'above', self.column);
                } else if (2 === args[0]) {
                    self.clearScreen();
                }
                break;

            // erase text in line
            case 'K':
                if (isNaN(args[0]) || 0 === args[0]) {
                    self.emit('erase columns', self.row, self.column, self.termWidth);
                } else if (1 === args[0]) {
                    self.emit('erase columns', self.row, 1, self.column);
                } else if (2 === args[0]) {
                    self.emit('erase columns', self.row, 1, self.termWidth);
                }
                break;

            // insert line
            case 'L':
                arg = isNaN(args[0]) ? 1 : args[0];
                self.emit('insert line', self.row, arg);
                break;

            //  set graphic rendition
            case 'm':
                self.graphicRendition.reset = false;

                for (let i = 0, len = args.length; i < len; ++i) {
                    arg = args[i];

                    if (self.extendedSgr) {
                        if (38 === arg || 48 === arg || 58 === arg) {
                            const skip =
                                5 === args[i + 1] ? 2 : 2 === args[i + 1] ? 4 : 0;
                            self.emit('sgr unsupported', args.slice(i, i + 1 + skip));
                            i += skip;
                            continue;
                        }
                        if ((arg >= 90 && arg <= 97) || (arg >= 100 && arg <= 107)) {
                            self.emit('sgr unsupported', [arg]);
                        }
                    }

                    if (ANSIEscapeParser.foregroundColors[arg]) {
                        self.graphicRendition.fg = arg;
                    } else if (ANSIEscapeParser.backgroundColors[arg]) {
                        self.graphicRendition.bg = arg;
                    } else if (ANSIEscapeParser.styles[arg]) {
                        switch (arg) {
                            case 0:
                                //  clear out everything
                                delete self.graphicRendition.intensity;
                                delete self.graphicRendition.underline;
                                delete self.graphicRendition.blink;
                                delete self.graphicRendition.negative;
                                delete self.graphicRendition.invisible;

                                delete self.graphicRendition.fg;
                                delete self.graphicRendition.bg;

                                self.graphicRendition.reset = true;
                                //self.graphicRendition.fg = 39;
                                //self.graphicRendition.bg = 49;
                                break;

                            case 1:
                            case 2:
                            case 22:
                                self.graphicRendition.intensity = arg;
                                break;

                            case 4:
                            case 24:
                                self.graphicRendition.underline = arg;
                                break;

                            case 5:
                            case 6:
                            case 25:
                                self.graphicRendition.blink = arg;
                                break;

                            case 7:
                            case 27:
                                self.graphicRendition.negative = arg;
                                break;

                            case 8:
                            case 28:
                                self.graphicRendition.invisible = arg;
                                break;

                            default:
                                Log.trace(
                                    { attribute: arg },
                                    'Unknown attribute while parsing ANSI'
                                );
                                break;
                        }
                    }
                }

                self.emit('sgr update', self.graphicRendition);
                break; //  m

            //  save position
            case 's':
                self.saveCursorPosition();
                break;

            // Scroll up
            case 'S':
                arg = isNaN(args[0]) ? 1 : args[0];
                self.emit('scroll', arg);
                break;

            // Scroll down
            case 'T':
                arg = isNaN(args[0]) ? 1 : args[0];
                self.emit('scroll', -arg);
                break;

            //  restore position
            case 'u':
                self.restoreCursorPosition();
                break;

            // clear
            case 'U':
                self.clearScreen();
                break;

            // delete line
            // TODO: how should we handle 'M'?
            case 'Y':
                arg = isNaN(args[0]) ? 1 : args[0];
                self.emit('delete line', self.row, arg);
                break;

            // back tab
            case 'Z':
                // calculate previous tabstop
                self.column = Math.max(1, self.column - (self.column % 8 || 8));
                self.positionUpdated();
                break;
            case '@':
                // insert column(s)
                arg = isNaN(args[0]) ? 1 : args[0];
                self.emit('insert columns', self.row, self.column, arg);
                break;
        }
    }
}

util.inherits(ANSIEscapeParser, events.EventEmitter);

ANSIEscapeParser.foregroundColors = {
    30: 'black',
    31: 'red',
    32: 'green',
    33: 'yellow',
    34: 'blue',
    35: 'magenta',
    36: 'cyan',
    37: 'white',
    39: 'default', //  same as white for most implementations

    90: 'grey',
};
Object.freeze(ANSIEscapeParser.foregroundColors);

ANSIEscapeParser.backgroundColors = {
    40: 'black',
    41: 'red',
    42: 'green',
    43: 'yellow',
    44: 'blue',
    45: 'magenta',
    46: 'cyan',
    47: 'white',
    49: 'default', //  same as black for most implementations
};
Object.freeze(ANSIEscapeParser.backgroundColors);

//  :TODO: ensure these names all align with that of ansi_term.js
//
//  See the following specs:
//  * http://www.ansi-bbs.org/ansi-bbs-core-server.html
//  * http://www.vt100.net/docs/vt510-rm/SGR
//  * https://github.com/protomouse/synchronet/blob/master/src/conio/cterm.txt
//
//  Note that these are intentionally not in order such that they
//  can be grouped by concept here in code.
//
ANSIEscapeParser.styles = {
    0: 'default', //  Everything disabled

    1: 'intensityBright', //  aka bold
    2: 'intensityDim',
    22: 'intensityNormal',

    4: 'underlineOn', //  Not supported by most BBS-like terminals
    24: 'underlineOff', //  Not supported by most BBS-like terminals

    5: 'blinkSlow', //  blinkSlow & blinkFast are generally treated the same
    6: 'blinkFast', //  blinkSlow & blinkFast are generally treated the same
    25: 'blinkOff',

    7: 'negativeImageOn', //  Generally not supported or treated as "reverse FG & BG"
    27: 'negativeImageOff', //  Generally not supported or treated as "reverse FG & BG"

    8: 'invisibleOn', //  FG set to BG
    28: 'invisibleOff', //  Not supported by most BBS-like terminals
};
Object.freeze(ANSIEscapeParser.styles);
