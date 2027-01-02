/* jslint node: true */
'use strict';

const ftn = require('./ftn_util.js');
const Message = require('./message.js');
const sauce = require('./sauce.js');
const Address = require('./ftn_address.js');
const strUtil = require('./string_util.js');
const Log = require('./logger.js').log;
const ansiPrep = require('./ansi_prep.js');
const Errors = require('./enig_error.js').Errors;

const _ = require('lodash');
const assert = require('assert');
const { Parser } = require('binary-parser');
const fs = require('graceful-fs');
const async = require('async');
const iconv = require('iconv-lite');
const moment = require('moment');

exports.Packet = Packet;

const FTN_PACKET_HEADER_SIZE = 58; //  fixed header size
const FTN_PACKET_HEADER_TYPE = 2;
const FTN_PACKET_MESSAGE_TYPE = 2;
const FTN_PACKET_BAUD_TYPE_2_2 = 2;

//  SAUCE magic header + version ("00")
const FTN_MESSAGE_SAUCE_HEADER = Buffer.from('SAUCE00');

const FTN_MESSAGE_KLUDGE_PREFIX = '\x01';

//  SAUCE's DOS end-of-file marker and comment block ID
const SAUCE_EOF = 0x1a;
const SAUCE_EOF_COMNT = Buffer.from('\x1aCOMNT', 'latin1');
const SAUCE_COMNT_LINE_SIZE = 64;
const SAUCE_COMMENTS_OFFSET = 104; //  comment line count, in the record

//
//  ANSI art sent as a message keeps the SAUCE trailer of its file: the 0x1A
//  end-of-file marker, an optional COMNT block and the 128-byte record. The
//  tear line, origin and SEEN-BY lines follow it, so the trailer is cut out
//  and the rest kept. A body may hold more than one (art files joined).
//
//  Only a SAUCE00 behind the EOF marker, or behind the marker and a COMNT
//  block of whole 64-byte lines, is a trailer; one anywhere else is text.
//
//  A record cannot travel whole in a packet unless it has no NUL byte in it:
//  the body ends at the first NUL. Its comment line count is never 0 then, and
//  a whole record is one whose count matches the COMNT block in front of it.
//  Mailers cut the others at the NUL, so most arrive short, ending where the
//  line does: those are cut to the end of that line (at most a record's
//  length).
//
//  Returns { body, sauce }: the body without its trailers, and the first
//  whole record read, if any.
//
function removeSauceTrailers(body) {
    let found;
    const cuts = []; //  [ start, end ) ranges to cut, in order
    let searchFrom = 0;
    let lastComnt = -1; //  the last "\x1aCOMNT" in front of the record, if any
    let nextComnt = body.indexOf(SAUCE_EOF_COMNT); //  the one after it
    for (;;) {
        const recordStart = body.indexOf(FTN_MESSAGE_SAUCE_HEADER, searchFrom);
        if (recordStart < 0) {
            break;
        }
        searchFrom = recordStart + FTN_MESSAGE_SAUCE_HEADER.length;

        //  each COMNT is found once, however many records follow it
        while (nextComnt > -1 && nextComnt < recordStart) {
            lastComnt = nextComnt;
            nextComnt = body.indexOf(SAUCE_EOF_COMNT, nextComnt + 1);
        }

        const leadIn = getSauceLeadIn(body, recordStart, lastComnt);
        if (!leadIn || (cuts.length > 0 && leadIn.start < cuts[cuts.length - 1][1])) {
            continue; //  "SAUCE00" in the text, not a trailer
        }

        const recordEnd = recordStart + sauce.SAUCE_SIZE;
        let cutEnd;
        if (
            recordEnd <= body.length &&
            leadIn.commentLines === body[recordStart + SAUCE_COMMENTS_OFFSET]
        ) {
            sauce.readSAUCE(body.subarray(recordStart, recordEnd), (err, record) => {
                if (!err && record.numComments === leadIn.commentLines) {
                    cutEnd = recordEnd;
                    found = found || record;
                }
            });
        }

        if (undefined === cutEnd) {
            //  cut short on the way: to the end of the line, CR or LF
            const rest = body.subarray(recordStart, recordEnd);
            const cr = rest.indexOf(0x0d);
            const lf = rest.indexOf(0x0a);
            const lineEnd = -1 === cr ? lf : -1 === lf ? cr : Math.min(cr, lf);
            cutEnd =
                lineEnd > -1 ? recordStart + lineEnd : Math.min(recordEnd, body.length);
        }

        cuts.push([leadIn.start, cutEnd]);
        searchFrom = Math.max(searchFrom, cutEnd);
    }

    if (0 === cuts.length) {
        return { body, sauce: found };
    }

    const kept = [];
    let keepFrom = 0;
    for (const [start, end] of cuts) {
        kept.push(body.subarray(keepFrom, start));
        keepFrom = end;
    }
    kept.push(body.subarray(keepFrom));
    return { body: Buffer.concat(kept), sauce: found };
}

//
//  The lead-in of a SAUCE record that starts at |recordStart|: the EOF marker
//  right in front of it, or the marker and a COMNT block of whole 64-byte
//  lines (|comntAt| is where the nearest "\x1aCOMNT" before the record
//  starts, -1 for none). Returns { start, commentLines }, where |start| is the
//  offset of the EOF marker, or undefined for neither.
//
function getSauceLeadIn(body, recordStart, comntAt) {
    if (recordStart > 0 && SAUCE_EOF === body[recordStart - 1]) {
        return { start: recordStart - 1, commentLines: 0 };
    }

    if (comntAt < 0) {
        return;
    }
    const commentBytes = recordStart - comntAt - SAUCE_EOF_COMNT.length;
    const commentLines = commentBytes / SAUCE_COMNT_LINE_SIZE;
    if (commentBytes > 0 && Number.isInteger(commentLines) && commentLines <= 255) {
        return { start: comntAt, commentLines };
    }
}

//
//  The encoding to keep with an imported message, or undefined: the one its
//  body was decoded with (see getMessageBodyEncoding()), when that is not the
//  one its stored CHRS kludge maps to -- CP437 when it has none -- or UTF-8
//  when FTS-5003 has no name for it. A body without high bytes reads the same
//  either way and keeps nothing.
//
function getExplicitEncoding(choice, chrs) {
    if (!choice || 'ascii' === choice.reason) {
        return;
    }

    let declared = chrs ? ftn.getEncodingFromCharacterSetIdentifier(chrs) : undefined;
    if (declared && !iconv.encodingExists(declared)) {
        declared = undefined;
    }

    if (choice.encoding === (declared || 'cp437')) {
        return;
    }

    //  what export writes it in: only an encoding FTS-5003 names can go out
    //  under a CHRS that says so (CP1254, the twin of LATIN-5, cannot)
    return ftn.hasCharacterSetIdentifier(choice.encoding) ? choice.encoding : 'utf8';
}

//
//  chrs: the values of the body's CHRS kludge lines, in order (FTS-5003), or of
//  its CHARSET lines, the older name, when it has no CHRS. codePage: the value
//  of its first CODEPAGE line. Each is undefined when there is no such line.
//  Matched the way kludge lines are read: any case, spaces around the ':' or
//  none, ending at a CR, an LF or the end of the body.
//
const CHARSET_KLUDGE_MAX_LENGTH = 64;

function getCharacterSetKludges(body) {
    const chrs = [];
    const charset = [];
    let codePage;
    let lineStart = 0;
    while (lineStart < body.length) {
        let lineEnd = lineStart;
        while (
            lineEnd < body.length &&
            0x0d !== body[lineEnd] &&
            0x0a !== body[lineEnd]
        ) {
            ++lineEnd;
        }

        if (0x01 === body[lineStart]) {
            //  "CHRS", "CHARSET" or "CODEPAGE", spaces, ':', spaces, then a
            //  value of a few characters: look no further than that
            const name = /^(CHRS|CHARSET|CODEPAGE)[ \t]*:/i.exec(
                body.toString('latin1', lineStart + 1, Math.min(lineEnd, lineStart + 32))
            );
            if (name) {
                let valueStart = lineStart + 1 + name[0].length;
                while (
                    valueStart < lineEnd &&
                    (0x20 === body[valueStart] || 0x09 === body[valueStart])
                ) {
                    ++valueStart;
                }
                const value = body
                    .toString(
                        'latin1',
                        valueStart,
                        Math.min(lineEnd, valueStart + CHARSET_KLUDGE_MAX_LENGTH)
                    )
                    .trim();
                const kludge = name[1].toUpperCase();
                if (value) {
                    if ('CODEPAGE' === kludge) {
                        codePage = codePage || value;
                    } else {
                        ('CHRS' === kludge ? chrs : charset).push(value);
                    }
                }
            }
        }

        lineStart = lineEnd + 1;
    }

    if (chrs.length > 0) {
        return { chrs, codePage };
    }
    return { chrs: charset.length > 0 ? charset : undefined, codePage };
}

class PacketHeader {
    constructor(origAddr, destAddr, version, createdMoment) {
        const EMPTY_ADDRESS = {
            node: 0,
            net: 0,
            zone: 0,
            point: 0,
        };

        this.version = version || '2+';
        this.origAddress = origAddr || EMPTY_ADDRESS;
        this.destAddress = destAddr || EMPTY_ADDRESS;
        this.created = createdMoment || moment();

        //  uncommon to set the following explicitly
        this.prodCodeLo = 0xfe; //  http://ftsc.org/docs/fta-1005.003
        this.prodRevLo = 0;
        this.baud = 0;
        this.packetType = FTN_PACKET_HEADER_TYPE;
        this.password = '';
        this.prodData = 0x47694e45; //  "ENiG"

        this.capWord = 0x0001;
        this.capWordValidate =
            ((this.capWord & 0xff) << 8) | ((this.capWord >> 8) & 0xff); //  swap

        this.prodCodeHi = 0xfe; //  see above
        this.prodRevHi = 0;
    }

    get origAddress() {
        let addr = new Address({
            node: this.origNode,
            zone: this.origZone,
        });

        if (this.origPoint) {
            addr.point = this.origPoint;
        }

        //  FSC-0048: a point may put -1 in origNet and its real net in
        //  auxNet. Not every mailer does: some leave origNet as it is and
        //  auxNet at 0, and the reader has already undone the -1 by now.
        const hiddenNet = 0xffff === this.origNet || -1 === this.origNet;
        addr.net = hiddenNet ? this.auxNet : this.origNet;

        return addr;
    }

    set origAddress(address) {
        if (_.isString(address)) {
            address = Address.fromString(address);
        }

        this.origNode = address.node;

        //  FSC-0048: when originating from a point, auxNet carries the real net
        //  and origNet is set to 0xFFFF (-1). The reader side already handles this.
        if (address.point) {
            this.auxNet = address.net;
            this.origNet = 0xffff;
        } else {
            this.origNet = address.net;
            this.auxNet = 0;
        }

        this.origZone = address.zone;
        this.origZone2 = address.zone;
        this.origPoint = address.point || 0;
    }

    get destAddress() {
        let addr = new Address({
            node: this.destNode,
            net: this.destNet,
            zone: this.destZone,
        });

        if (this.destPoint) {
            addr.point = this.destPoint;
        }

        return addr;
    }

    set destAddress(address) {
        if (_.isString(address)) {
            address = Address.fromString(address);
        }

        this.destNode = address.node;
        this.destNet = address.net;
        this.destZone = address.zone;
        this.destZone2 = address.zone;
        this.destPoint = address.point || 0;
    }

    get created() {
        return moment({
            year: this.year,
            month: this.month, //  FTS-0001.016: month is 0-11 on wire, same as moment
            date: this.day,
            hour: this.hour,
            minute: this.minute,
            second: this.second,
        });
    }

    set created(momentCreated) {
        if (!moment.isMoment(momentCreated)) {
            momentCreated = moment(momentCreated);
        }

        this.year = momentCreated.year();
        this.month = momentCreated.month(); //  FTS-0001.016: month is 0-11 on wire, same as moment
        this.day = momentCreated.date(); //  day of month
        this.hour = momentCreated.hour();
        this.minute = momentCreated.minute();
        this.second = momentCreated.second();
    }
}

exports.PacketHeader = PacketHeader;

//
//  Read/Write FTN packets with support for the following formats:
//
//  *   Type 2 FTS-0001 @ http://ftsc.org/docs/fts-0001.016 (Obsolete)
//  *   Type 2.2 FSC-0045   @ http://ftsc.org/docs/fsc-0045.001
//  *   Type 2+ FSC-0039 and FSC-0048 @ http://ftsc.org/docs/fsc-0039.004
//      and http://ftsc.org/docs/fsc-0048.002
//
//  Additional resources:
//  *   Writeup on differences between type 2, 2.2, and 2+:
//      https://web.archive.org/web/20100522092126/http://walon.org/pub/fidonet/FTSC-nodelists-etc./pkt-types.txt
//
const PacketHeaderParser = new Parser()
    .uint16le('origNode')
    .uint16le('destNode')
    .uint16le('year')
    .uint16le('month')
    .uint16le('day')
    .uint16le('hour')
    .uint16le('minute')
    .uint16le('second')
    .uint16le('baud')
    .uint16le('packetType')
    .uint16le('origNet')
    .uint16le('destNet')
    .int8('prodCodeLo')
    .int8('prodRevLo') //  aka serialNo
    .buffer('password', { length: 8 }) //  can't use string; need CP437 - see https://github.com/keichi/binary-parser/issues/33
    .uint16le('origZone')
    .uint16le('destZone')
    //
    //  The following is "filler" in FTS-0001, specifics in
    //  FSC-0045 and FSC-0048
    //
    .uint16le('auxNet')
    .uint16le('capWordValidate')
    .int8('prodCodeHi')
    .int8('prodRevHi')
    .uint16le('capWord')
    .uint16le('origZone2')
    .uint16le('destZone2')
    .uint16le('origPoint')
    .uint16le('destPoint')
    .uint32le('prodData');

const MessageHeaderParser = new Parser()
    .uint16le('messageType')
    .uint16le('ftn_msg_orig_node')
    .uint16le('ftn_msg_dest_node')
    .uint16le('ftn_msg_orig_net')
    .uint16le('ftn_msg_dest_net')
    .uint16le('ftn_attr_flags')
    .uint16le('ftn_cost')
    //
    //  It would be nice to just string() these, but we want CP437 which requires
    //  iconv. Another option would be to use a formatter, but until issue 33
    //  (https://github.com/keichi/binary-parser/issues/33) is fixed, this is cumbersome.
    //
    .array('modDateTime', {
        type: 'uint8',
        length: 20, //  FTS-0001.016: 20 bytes
    })
    //  The to, from and subject fields and the body are not parsed here:
    //  parsePacketMessages() finds each one's terminating NUL itself, looking
    //  no further than the field can be long (see readHeaderField()).
    .saveOffset('fieldsOffset');

//
//  The NUL terminated fields after the date, in order, with the most bytes
//  each may take up, its NUL included (FTS-0001.016: names up to 36 bytes,
//  the subject up to 72).
//
const FTN_MESSAGE_HEADER_FIELDS = [
    { name: 'toUserName', maxLength: 36 },
    { name: 'fromUserName', maxLength: 36 },
    { name: 'subject', maxLength: 72 },
];

//
//  Reads the NUL terminated field |field| at |offset|, looking for its NUL in
//  the bytes it may take up and no further: a field with no NUL there is not
//  read on to the end of the packet. Returns { value, nextOffset } with value
//  the field's bytes without the NUL, or { error }.
//
function readHeaderField(buffer, offset, field) {
    const window = buffer.subarray(offset, offset + field.maxLength);
    const nul = window.indexOf(0x00);
    if (nul > -1) {
        return { value: window.subarray(0, nul), nextOffset: offset + nul + 1 };
    }

    if (window.length < field.maxLength) {
        //  the packet ends inside the field
        return {
            error: `Failed to parse FTN message header: ${field.name} field has no terminating NUL`,
        };
    }

    return {
        error: `FTN packet ${field.name} field must be ${field.maxLength} bytes max (no NUL in the first ${field.maxLength})`,
    };
}

//
//  The area tag and MSGID of a message whose body is not taken in, so that a
//  log line can say which message it was. Both come before the text: the AREA
//  line first (FTS-0004), the MSGID among the kludge lines around it. Only the
//  start of the body is looked at.
//
function peekMessageIdentity(bodyBuffer) {
    const identity = {};
    const head = iconv.decode(bodyBuffer.subarray(0, 4096), 'CP437');
    for (const line of head.split(/[\r\n]+/)) {
        if (0 === line.trim().length) {
            continue;
        }

        const isKludge = FTN_MESSAGE_KLUDGE_PREFIX === line.charAt(0);
        const content = isKludge ? line.slice(1) : line;
        if (content.startsWith('AREA:')) {
            identity.area = content.slice(5).trim();
        } else if (isKludge && content.startsWith('MSGID:')) {
            identity.msgId = content.slice(6).trim();
        } else if (!isKludge) {
            break; //  the text has started
        }
    }
    return identity;
}

//
//  Appends FTN kludge/meta lines (e.g. "SEEN-BY: 1/1\r", "\x01MSGID: ...\r").
//  sepChar is placed between the key and value; defaults to ':'.
//
function appendMetaLines(k, m, sepChar) {
    if (sepChar === undefined) {
        sepChar = ':';
    }
    if (!m) {
        return '';
    }
    const arr = Array.isArray(m) ? m : [m];
    return arr.map(v => `${k}${sepChar} ${v}\r`).join('');
}

//
//  FTS-0001: a CR ends a line and an LF is to be ignored, so the body text
//  goes out with CR as its only line terminator. Stored text may use CRLF
//  (local mail) or a bare LF (imported mail); both become CR. The text's own
//  final line end is dropped, because the caller adds the CR that ends the
//  last line; blank lines inside the text, including trailing ones other
//  than that last line end, are kept. ANSI escape sequences hold no CR or LF.
//
function toFtnLineEnds(text) {
    return String(text || '')
        .replace(/\r\n|\n/g, '\r')
        .replace(/\r$/, '');
}

//
//  Builds the complete FTN message body text: AREA line, kludges, message body
//  (with optional ANSI pre-processing), tear/origin lines, SEEN-BY, and PATH.
//
function buildMessageBodyText(message, options, cb) {
    let msgBody = '';

    //  FTN-0004.001: AREA:CONFERENCE should be the first line (no ^A prefix)
    if (message.meta.FtnProperty.ftn_area) {
        msgBody += `AREA:${message.meta.FtnProperty.ftn_area}\r`;
    }

    Object.keys(message.meta.FtnKludge).forEach(k => {
        switch (k) {
            case 'PATH':
            case 'Via':
                break; //  save for last

            //  no colon after these; RESCANNED is FSC-0057's
            //  "^ARESCANNED <addr>"
            case 'FMPT':
            case 'TOPT':
            case 'INTL':
            case 'RESCANNED':
                msgBody += appendMetaLines(`\x01${k}`, message.meta.FtnKludge[k], '');
                break;

            default:
                msgBody += appendMetaLines(`\x01${k}`, message.meta.FtnKludge[k]);
                break;
        }
    });

    function finishBody(msgText) {
        msgBody += toFtnLineEnds(msgText) + '\r';

        //  FTN-0004.001: tear line, origin, SEEN-BY, PATH near bottom
        if (message.meta.FtnProperty.ftn_tear_line) {
            msgBody += `${message.meta.FtnProperty.ftn_tear_line}\r`;
        }
        if (message.meta.FtnProperty.ftn_origin) {
            msgBody += `${message.meta.FtnProperty.ftn_origin}\r`;
        }
        //  FTS-4009: Via lines close a NetMail, each system adding its own
        //  after the ones already there
        msgBody += appendMetaLines('\x01Via', message.meta.FtnKludge['Via'], '');
        msgBody += appendMetaLines('SEEN-BY', message.meta.FtnProperty.ftn_seen_by);
        msgBody += appendMetaLines('\x01PATH', message.meta.FtnKludge['PATH']);

        return cb(null, msgBody);
    }

    if (strUtil.isAnsi(message.message)) {
        ansiPrep(
            message.message,
            { cols: 80, rows: 'auto', forceLineTerm: true, exportMode: true },
            //  '' is a result; if rendering failed, the body as it is, with
            //  only what the canvas would have taken from it
            (err, preppedMsg) =>
                finishBody(
                    err
                        ? strUtil.stripTerminalControls(message.message, {
                              mode: 'canvas',
                          })
                        : preppedMsg
                )
        );
    } else {
        return finishBody(message.message);
    }
}

function Packet(options) {
    var self = this;

    this.options = options || {};

    this.parsePacketHeader = function (packetBuffer, cb) {
        assert(Buffer.isBuffer(packetBuffer));

        let packetHeader;
        try {
            packetHeader = PacketHeaderParser.parse(packetBuffer);
        } catch (e) {
            //  Must invoke cb here: a bare return would drop the callback and
            //  wedge the entire import (0-byte / truncated .pkt files hang the
            //  tosser until the watchdog fires). See the header-type path below.
            return cb(Errors.Invalid(`Unable to parse FTN packet header: ${e.message}`));
        }

        //  Convert password from NULL padded array to string
        packetHeader.password = strUtil.stringFromNullTermBuffer(
            packetHeader.password,
            'CP437'
        );

        if (FTN_PACKET_HEADER_TYPE !== packetHeader.packetType) {
            return cb(
                Errors.Invalid(
                    `Unsupported FTN packet header type: ${packetHeader.packetType}`
                )
            );
        }

        //
        //  What kind of packet do we really have here?
        //
        //  :TODO: adjust values based on version discovered
        if (FTN_PACKET_BAUD_TYPE_2_2 === packetHeader.baud) {
            packetHeader.version = '2.2';

            //  See FSC-0045
            packetHeader.origPoint = packetHeader.year;
            packetHeader.destPoint = packetHeader.month;

            packetHeader.destDomain = packetHeader.origZone2;
            packetHeader.origDomain = packetHeader.auxNet;
        } else {
            //
            //  See heuristics described in FSC-0048, "Receiving Type-2+ bundles"
            //
            const capWordValidateSwapped =
                ((packetHeader.capWordValidate & 0xff) << 8) |
                ((packetHeader.capWordValidate >> 8) & 0xff);

            if (
                capWordValidateSwapped === packetHeader.capWord &&
                0 != packetHeader.capWord &&
                packetHeader.capWord & 0x0001
            ) {
                packetHeader.version = '2+';

                //  See FSC-0048
                if (-1 === packetHeader.origNet) {
                    packetHeader.origNet = packetHeader.auxNet;
                }
            } else {
                packetHeader.version = '2';

                //  :TODO: should fill bytes be 0?
            }
        }

        packetHeader.created = moment({
            year: packetHeader.year,
            month: packetHeader.month, //  FTS-0001.016: month is 0-11 on wire, same as moment
            date: packetHeader.day,
            hour: packetHeader.hour,
            minute: packetHeader.minute,
            second: packetHeader.second,
        });

        const ph = new PacketHeader();
        Object.assign(ph, packetHeader);

        return cb(null, ph);
    };

    this.getPacketHeaderBuffer = function (packetHeader) {
        let buffer = Buffer.alloc(FTN_PACKET_HEADER_SIZE);

        buffer.writeUInt16LE(packetHeader.origNode, 0);
        buffer.writeUInt16LE(packetHeader.destNode, 2);
        buffer.writeUInt16LE(packetHeader.year, 4);
        buffer.writeUInt16LE(packetHeader.month, 6);
        buffer.writeUInt16LE(packetHeader.day, 8);
        buffer.writeUInt16LE(packetHeader.hour, 10);
        buffer.writeUInt16LE(packetHeader.minute, 12);
        buffer.writeUInt16LE(packetHeader.second, 14);

        buffer.writeUInt16LE(packetHeader.baud, 16);
        buffer.writeUInt16LE(FTN_PACKET_HEADER_TYPE, 18);
        buffer.writeUInt16LE(
            -1 === packetHeader.origNet ? 0xffff : packetHeader.origNet,
            20
        );
        buffer.writeUInt16LE(packetHeader.destNet, 22);
        buffer.writeUInt8(packetHeader.prodCodeLo, 24);
        buffer.writeUInt8(packetHeader.prodRevLo, 25); //  FSC-0048: offset 25 = prodRevLo (revision major)

        const pass = ftn.stringToNullPaddedBuffer(packetHeader.password, 8);
        pass.copy(buffer, 26);

        buffer.writeUInt16LE(packetHeader.origZone, 34);
        buffer.writeUInt16LE(packetHeader.destZone, 36);
        buffer.writeUInt16LE(packetHeader.auxNet, 38);
        buffer.writeUInt16LE(packetHeader.capWordValidate, 40);
        buffer.writeUInt8(packetHeader.prodCodeHi, 42);
        buffer.writeUInt8(packetHeader.prodRevHi, 43); //  FSC-0048: offset 43 = prodRevHi (revision minor)
        buffer.writeUInt16LE(packetHeader.capWord, 44);
        buffer.writeUInt16LE(packetHeader.origZone2, 46);
        buffer.writeUInt16LE(packetHeader.destZone2, 48);
        buffer.writeUInt16LE(packetHeader.origPoint, 50);
        buffer.writeUInt16LE(packetHeader.destPoint, 52);
        buffer.writeUInt32LE(packetHeader.prodData, 54);

        return buffer;
    };

    this.writePacketHeader = function (packetHeader, ws) {
        const buffer = this.getPacketHeaderBuffer(packetHeader);
        ws.write(buffer);
        return buffer.length;
    };

    this.processMessageBody = function (messageBodyBuffer, cb) {
        //
        //  From FTS-0001.16:
        //      "Message text is unbounded and null terminated (note exception below).
        //
        //      A 'hard' carriage return, 0DH,  marks the end of a paragraph, and must
        //      be preserved.
        //
        //      So   called  'soft'  carriage  returns,  8DH,  may  mark  a   previous
        //      processor's  automatic line wrap, and should be ignored.  Beware  that
        //      they may be followed by linefeeds, or may not.
        //
        //      All  linefeeds, 0AH, should be ignored.  Systems which display message
        //      text should wrap long lines to suit their application."
        //
        //  This can be a bit tricky:
        //  *   Decoding as CP437 converts 0x8d -> 0xec, so we'll need to correct for that
        //  *   Many kludge lines specify an encoding. If we find one of such lines, we'll
        //      likely need to re-decode as the specified encoding
        //  *   SAUCE is binary-ish data, so we need to inspect for it before any
        //      decoding occurs
        //
        let messageBodyData = {
            message: [],
            kludgeLines: {}, //  KLUDGE:[value1, value2, ...] map
            seenBy: [],
        };

        function addKludgeLine(line) {
            //
            //  We have to special case INTL/TOPT/FMPT as they don't contain
            //  a ':' name/value separator like the rest of the kludge lines... because stupdity.
            //
            let key = line.substr(0, 4).trim();
            let value;
            //  Canonical forms: INTL, TOPT, FMPT (uppercase), Via (mixed case per FTS-4009)
            const NO_COLON_KLUDGES = {
                INTL: 'INTL',
                TOPT: 'TOPT',
                FMPT: 'FMPT',
                VIA: 'Via',
            };
            const noColonCanon = NO_COLON_KLUDGES[key.toUpperCase()];
            if (noColonCanon) {
                key = noColonCanon;
                value = line.substr(line.substr(0, 4).trim().length).trim();
            } else if (/^RESCANNED(\s|$)/i.test(line)) {
                //  FSC-0057 "RESCANNED <addr>": no separator either, and
                //  the first colon of the line is the one of the address
                key = 'RESCANNED';
                value = line.substr(key.length).trim();
            } else {
                const sepIndex = line.indexOf(':');
                key = line.substr(0, sepIndex).toUpperCase();
                value = line.substr(sepIndex + 1).trim();
            }

            //
            //  Allow mapped value to be either a key:value if there is only
            //  one entry, or key:[value1, value2,...] if there are more
            //
            if (messageBodyData.kludgeLines[key]) {
                if (!Array.isArray(messageBodyData.kludgeLines[key])) {
                    messageBodyData.kludgeLines[key] = [messageBodyData.kludgeLines[key]];
                }
                messageBodyData.kludgeLines[key].push(value);
            } else {
                messageBodyData.kludgeLines[key] = value;
            }
        }

        //
        //  Everything below needs a Buffer of the body alone. Packet reading
        //  hands one over; a caller may still pass the plain Array of bytes,
        //  closing NUL included, that binary-parser used to produce (#1298:
        //  read as an Array, the CHRS kludge and SAUCE were never found).
        //
        if (!Buffer.isBuffer(messageBodyBuffer)) {
            messageBodyBuffer = Buffer.from(messageBodyBuffer);
        }
        if (
            messageBodyBuffer.length > 0 &&
            0x00 === messageBodyBuffer[messageBodyBuffer.length - 1]
        ) {
            messageBodyBuffer = messageBodyBuffer.subarray(
                0,
                messageBodyBuffer.length - 1
            );
        }

        async.series(
            [
                function extractSauce(callback) {
                    const result = removeSauceTrailers(messageBodyBuffer);
                    messageBodyBuffer = result.body;
                    if (result.sauce) {
                        messageBodyData.sauce = result.sauce;
                    }
                    return callback(null);
                },
                function extractMessageData(callback) {
                    //
                    //  The CHRS kludge says what the body should be in; the
                    //  bytes have the last word (see getMessageBodyEncoding()).
                    //
                    const { chrs, codePage } = getCharacterSetKludges(messageBodyBuffer);
                    const choice = ftn.getMessageBodyEncoding(
                        messageBodyBuffer,
                        chrs,
                        codePage
                    );
                    messageBodyData.encoding = choice;

                    let decoded;
                    try {
                        decoded = ftn.decodeMessageBody(messageBodyBuffer, choice);
                    } catch (e) {
                        Log.debug(
                            { encoding: choice.encoding, error: e.toString() },
                            'Error decoding. Falling back to ASCII'
                        );
                        decoded = iconv.decode(messageBodyBuffer, 'ascii');
                    }

                    //
                    //  A "soft" carriage return, 0x8D, decodes to U+00EC in
                    //  CP437 and CP850 and is dropped there. In any other
                    //  encoding the character is text: U+00EC is a letter in
                    //  ISO-8859-1 and UTF-8, and 0x8D is a letter in CP866.
                    //
                    if ('cp437' === choice.encoding || 'cp850' === choice.encoding) {
                        decoded = decoded.replace(/\xec/g, '');
                    }

                    const messageLines = strUtil.splitTextAtTerms(decoded);
                    const isOriginLine = line => /^[ ]{1,2}\* Origin: /.test(line); //  to spec is " * Origin: ..."
                    const isPathLine = line =>
                        FTN_MESSAGE_KLUDGE_PREFIX === line.charAt(0) &&
                        'PATH:' === line.slice(1, 6);

                    //
                    //  The message text ends at the first origin, SEEN-BY or
                    //  PATH line; anything past it is not part of the body.
                    //
                    let endOfText = messageLines.findIndex(
                        line =>
                            isOriginLine(line) ||
                            line.startsWith('SEEN-BY:') ||
                            isPathLine(line)
                    );
                    if (-1 === endOfText) {
                        endOfText = messageLines.length;
                    }

                    //
                    //  The body used to arrive with its closing NUL, which made
                    //  the last "line" "\0": dropped when past the end of the
                    //  text, kept in it otherwise. Without the NUL that line is
                    //  empty; drop it in the same case, so the stored text (and
                    //  the message UUID made from it) stays as it was.
                    //
                    if (
                        endOfText < messageLines.length - 1 &&
                        '' === messageLines[messageLines.length - 1]
                    ) {
                        messageLines.pop();
                    }

                    //
                    //  Only the tear line at the end of the text is the tear
                    //  line: the same rule the reader and quoting use (see
                    //  findTrailerLines() in message.js). A "--- " line
                    //  anywhere else, such as a "--- snip ---" divider, stays
                    //  in the text where it is.
                    //
                    //  A bare "---" stays in the text, as it always has, and
                    //  so does a tear line followed by a tagline: taken out,
                    //  either would come back in a different place.
                    //
                    const trailer = Message.findTrailerLines(
                        messageLines.slice(0, endOfText)
                    );
                    const tearLineIndex =
                        -1 === trailer.taglineIndex &&
                        trailer.tearLineIndex > -1 &&
                        messageLines[trailer.tearLineIndex].startsWith('--- ')
                            ? trailer.tearLineIndex
                            : -1;

                    //
                    //  FTS-0004: the AREA line comes first, so an AREA: line
                    //  before the text (after any kludges or blank lines) is
                    //  the area tag, and one further down is text. A packet
                    //  with no AREA: line there, which does not follow the
                    //  spec, still has the first AREA: line in its text taken
                    //  as the area tag, as before, rather than being skipped
                    //  as EchoMail with no area.
                    //
                    const isAreaLine = line => line.startsWith('AREA:');
                    const firstTextIndex = messageLines.findIndex(
                        (line, index) =>
                            index < endOfText &&
                            line.trim().length > 0 &&
                            FTN_MESSAGE_KLUDGE_PREFIX !== line.charAt(0)
                    );
                    let areaIndex = -1;
                    if (firstTextIndex > -1) {
                        areaIndex = isAreaLine(messageLines[firstTextIndex])
                            ? firstTextIndex
                            : messageLines.findIndex(
                                  (line, index) => index < endOfText && isAreaLine(line)
                              );
                    }

                    messageLines.forEach((line, index) => {
                        const endOfMessage = index >= endOfText;

                        if (0 === line.length) {
                            //  past the end of the text too, as it always has
                            //  been: the body, and the message UUID made from
                            //  it, stay as they were
                            messageBodyData.message.push('');
                            return;
                        }

                        if (index === tearLineIndex) {
                            //  Tear Lines are tracked allowing for specialized display/etc.
                            messageBodyData.tearLine = line;
                        } else if (index === areaIndex) {
                            messageBodyData.area = line
                                .substring(line.indexOf(':') + 1)
                                .trim();
                        } else if (endOfMessage && line.startsWith('--- ')) {
                            //  past the text: a tear line that is in no one's way
                            messageBodyData.tearLine = line;
                        } else if (isOriginLine(line)) {
                            messageBodyData.originLine = line;
                        } else if (line.startsWith('SEEN-BY:')) {
                            messageBodyData.seenBy.push(
                                line.substring(line.indexOf(':') + 1).trim()
                            );
                        } else if (FTN_MESSAGE_KLUDGE_PREFIX === line.charAt(0)) {
                            const kludgeContent = line.slice(1);
                            if (kludgeContent.startsWith('AREA:')) {
                                //  Some implementations prefix AREA with ^A; treat it the same as bare AREA:
                                messageBodyData.area = kludgeContent
                                    .substring(kludgeContent.indexOf(':') + 1)
                                    .trim();
                            } else {
                                addKludgeLine(kludgeContent);
                            }
                        } else if (!endOfMessage) {
                            //  regular ol' message line
                            messageBodyData.message.push(line);
                        }
                    });

                    return callback(null);
                },
            ],
            () => {
                messageBodyData.message = messageBodyData.message.join('\n');
                return cb(messageBodyData);
            }
        );
    };

    this.parsePacketMessages = function (header, packetBuffer, iterator, cb) {
        //
        //  Check for end-of-messages marker up front before parse so we can easily
        //  tell the difference between end and bad header. Whatever follows the
        //  marker is ignored, and so is trailing padding where the marker should
        //  be: packets padded out with NULs or DOS EOF (0x1A) bytes are common
        //  in the wild.
        //
        const atEndMarker =
            packetBuffer.length >= 2 && 0 === packetBuffer.readUInt16LE(0);
        const onlyPadding =
            packetBuffer.length > 0 && packetBuffer.every(b => 0x00 === b || 0x1a === b);
        if (atEndMarker || onlyPadding) {
            //  end marker - no more messages
            return cb(null);
        }
        //  else fall through & hit exception below to log error

        let msgData;
        try {
            msgData = MessageHeaderParser.parse(packetBuffer);
        } catch (e) {
            return cb(Errors.Invalid(`Failed to parse FTN message header: ${e.message}`));
        }

        if (FTN_PACKET_MESSAGE_TYPE != msgData.messageType) {
            return cb(
                Errors.Invalid(`Unsupported FTN message type: ${msgData.messageType}`)
            );
        }

        //
        //  Convert null terminated arrays to strings
        //
        //  From FTS-0001.016:
        //  * modDateTime: 20 bytes exactly (see above)
        //  * toUserName and fromUserName: *max* 36 bytes, aka "up to"; null terminated
        //  * subject: *max* 72 bytes, aka "up to"; null terminated
        //  * message: Unbounded & null terminated
        //
        //  For everything above but message, we can get away with assuming CP437
        //  and probably even just "ascii" for most cases. The message field is
        //  much more complex so we'll look for encoding kludges, detection, etc.
        //  later on.
        //
        if (msgData.modDateTime.length != 20) {
            return cb(
                Errors.Invalid(
                    `FTN packet DateTime field must be 20 bytes (got ${msgData.modDateTime.length})`
                )
            );
        }
        let fieldOffset = msgData.fieldsOffset;
        for (const field of FTN_MESSAGE_HEADER_FIELDS) {
            const read = readHeaderField(packetBuffer, fieldOffset, field);
            if (read.error) {
                return cb(Errors.Invalid(read.error));
            }
            msgData[field.name] = read.value;
            fieldOffset = read.nextOffset;
        }
        msgData.bodyOffset = fieldOffset; //  the body starts after the subject's NUL

        //  Arrays of CP437 bytes -> String
        ['modDateTime', 'toUserName', 'fromUserName', 'subject'].forEach(k => {
            msgData[k] = strUtil.stringFromNullTermBuffer(msgData[k], 'CP437');
        });

        //
        //  Names and subjects never contain line breaks. When they do, the
        //  header is not a header at all: we have seen packets whose header
        //  fields hold fragments of message text ("To: ...", "#123 reply to
        //  #122"), which otherwise import as a garbage message.
        //
        const brokenField = ['toUserName', 'fromUserName', 'subject'].find(k =>
            /[\r\n]/.test(msgData[k])
        );
        if (brokenField) {
            return cb(
                Errors.Invalid(
                    `FTN packet ${brokenField} field contains a line break; header is malformed`
                )
            );
        }

        //
        //  The body runs to the next NUL. Find that first: a body longer than
        //  |maxMessageLength| is then passed over without being taken in, and
        //  the next message is still found where it starts.
        //
        const bodyEnd = packetBuffer.indexOf(0x00, msgData.bodyOffset);
        if (-1 === bodyEnd) {
            return cb(
                Errors.Invalid(
                    'Failed to parse FTN message header: message body has no terminating NUL'
                )
            );
        }

        const bodyLength = bodyEnd - msgData.bodyOffset; //  raw bytes, NUL excluded
        const nextBuf = packetBuffer.slice(bodyEnd + 1);

        const maxMessageLength = self.options.maxMessageLength;
        if (maxMessageLength > 0 && bodyLength > maxMessageLength) {
            const skipped = Object.assign(
                {
                    reason: 'tooLong',
                    toUserName: msgData.toUserName,
                    fromUserName: msgData.fromUserName,
                    subject: msgData.subject,
                    bodyLength,
                    maxMessageLength,
                },
                peekMessageIdentity(packetBuffer.subarray(msgData.bodyOffset, bodyEnd))
            );

            return iterator('skippedMessage', skipped, err => {
                if (err) {
                    return cb(err);
                }
                if (0 === nextBuf.length) {
                    return cb(null);
                }
                return setImmediate(
                    self.parsePacketMessages.bind(self, header, nextBuf, iterator, cb)
                );
            });
        }

        //  the body alone, without its terminating NUL
        msgData.message = packetBuffer.subarray(msgData.bodyOffset, bodyEnd);

        //
        //  The message body itself is a special beast as it may
        //  contain an origin line, kludges, SAUCE in the case
        //  of ANSI files, etc.
        //
        const parsedDateTime = ftn.parseFtnDateTime(msgData.modDateTime);
        const msg = new Message({
            toUserName: msgData.toUserName,
            fromUserName: msgData.fromUserName,
            subject: msgData.subject,
            //  the time of import, with a warning, when the date cannot be read
            modTimestamp:
                parsedDateTime || ftn.getDateFromFtnDateTime(msgData.modDateTime),
        });

        //
        //  Kept, not stored, for the message UUID: built from the time of
        //  import, it would differ each time the same message is tossed.
        //
        if (!parsedDateTime) {
            msg.ftnUnparsedDateTime = msgData.modDateTime;
        }

        //
        //  The packed message as it arrived, header to the last byte of the
        //  body: a view of the packet, kept so that NetMail in transit can go
        //  on as its author wrote it. Not enumerable, so it is neither stored
        //  nor logged with the message.
        //
        Object.defineProperty(msg, 'ftnPackedMessage', {
            value: packetBuffer.subarray(0, bodyEnd),
            enumerable: false,
            writable: true,
        });

        //  :TODO: When non-private (e.g. EchoMail), attempt to extract SRC from MSGID vs headers, when avail (or Orgin line? research further)
        msg.meta.FtnProperty = {
            ftn_orig_node: header.origNode,
            ftn_dest_node: header.destNode,
            ftn_orig_network: header.origNet,
            ftn_dest_network: header.destNet,

            ftn_attr_flags: msgData.ftn_attr_flags,
            ftn_cost: msgData.ftn_cost,

            ftn_msg_orig_node: msgData.ftn_msg_orig_node,
            ftn_msg_dest_node: msgData.ftn_msg_dest_node,
            ftn_msg_orig_net: msgData.ftn_msg_orig_net,
            ftn_msg_dest_net: msgData.ftn_msg_dest_net,
        };

        //
        //  Record the origin point when the packet is a type that actually has
        //  one. Without this, mail from our own point reads as coming from our
        //  own address, and anything reasoning about where a message came from
        //  -- EchoMail relay, for one -- cannot tell the two apart.
        //
        //  Gated on version rather than written unconditionally: origPoint is
        //  a fill field in a plain type-2 packet, so a stray non-zero value
        //  there would make a message look like it came from a point that does
        //  not exist, and the origin would stop being recognised at all.
        //
        if (
            ('2+' === header.version || '2.2' === header.version) &&
            header.origPoint > 0
        ) {
            msg.meta.FtnProperty.ftn_orig_point = header.origPoint;
        }

        self.processMessageBody(msgData.message, messageBodyData => {
            msg.message = messageBodyData.message;
            //  One value for each single-valued kludge, a list for PATH/Via:
            //  everything downstream reads them that way.
            msg.meta.FtnKludge = ftn.normalizeKludges(messageBodyData.kludgeLines);

            //
            //  When the text is not in the encoding its CHRS kludge declares
            //  (none declared means CP437, the FTN default), keep the one it
            //  is in: export and relay read it ahead of the kludge, so the
            //  text goes out as it arrived, with a CHRS that says so.
            //
            const explicitEncoding = getExplicitEncoding(
                messageBodyData.encoding,
                msg.meta.FtnKludge.CHRS
            );
            if (explicitEncoding) {
                msg.meta.System[Message.SystemMetaNames.ExplicitEncoding] =
                    explicitEncoding;
            }

            if (messageBodyData.tearLine) {
                msg.meta.FtnProperty.ftn_tear_line = messageBodyData.tearLine;

                if (self.options.keepTearAndOrigin) {
                    msg.message += `\r\n${messageBodyData.tearLine}\r\n`;
                }
            }

            if (messageBodyData.seenBy.length > 0) {
                msg.meta.FtnProperty.ftn_seen_by = messageBodyData.seenBy;
            }

            if (messageBodyData.area) {
                msg.meta.FtnProperty.ftn_area = messageBodyData.area;
            }

            if (messageBodyData.originLine) {
                msg.meta.FtnProperty.ftn_origin = messageBodyData.originLine;

                if (self.options.keepTearAndOrigin) {
                    //  on a line of its own when there is no tear line before it
                    if (msg.message && !/[\r\n]$/.test(msg.message)) {
                        msg.message += '\r\n';
                    }
                    msg.message += `${messageBodyData.originLine}\r\n`;
                }
            }

            //
            //  Attempt to handle FTN time zone kludges of 'TZUTC' and
            //  'TZUTCINFO'.
            //
            //  See http://ftsc.org/docs/frl-1004.002
            //
            const tzKludge = msg.meta.FtnKludge.TZUTC || msg.meta.FtnKludge.TZUTCINFO;
            const tzMatch = /([+-]?)([0-9]{2})([0-9]{2})/.exec(tzKludge);
            if (tzMatch) {
                //
                //  - Both kludges should provide a offset in hhmm format
                //  - Negative offsets must proceed with '-'
                //  - Positive offsets must not (to spec) proceed with '+', but
                //    we'll allow it.
                //
                const [, sign, hours, minutes] = tzMatch;

                //  convert to a [+|-]hh:mm format.
                //  example: 1300 -> +13:00
                const utcOffset = `${sign || '+'}${hours}:${minutes}`;

                //  The packed date is the writer's wall clock (FTS-0001) and the
                //  kludge says which zone that clock is in (FTS-4008), so keep
                //  the wall time and only attach the zone. Read it again without
                //  this host's zone: on the host's spring-forward gap the local
                //  reading already moved the wall time forward an hour.
                const wallTime = ftn.parseFtnDateTime(msgData.modDateTime, true);
                msg.modTimestamp = (wallTime || msg.modTimestamp).utcOffset(
                    utcOffset,
                    true
                );
            }

            //
            //  The message is handed on even when it ends the buffer: a packet
            //  with no end marker (00 00) still has a last message. It used to
            //  be dropped without a word.
            //
            iterator('message', msg, e => {
                if (e || 0 === nextBuf.length) {
                    return cb(e || null);
                }

                //  setImmediate breaks the synchronous recursion when an
                //  entire packet is processed without async I/O (e.g. all
                //  messages dupes detected via better-sqlite3). Without
                //  this, the stack grows one frame per message and
                //  overflows on large packets.
                return setImmediate(
                    self.parsePacketMessages.bind(self, header, nextBuf, iterator, cb)
                );
            });
        });
    };

    this.sanatizeFtnProperties = function (message) {
        [
            Message.FtnPropertyNames.FtnOrigNode,
            Message.FtnPropertyNames.FtnDestNode,
            Message.FtnPropertyNames.FtnOrigNetwork,
            Message.FtnPropertyNames.FtnDestNetwork,
            Message.FtnPropertyNames.FtnAttrFlags,
            Message.FtnPropertyNames.FtnCost,
            Message.FtnPropertyNames.FtnOrigZone,
            Message.FtnPropertyNames.FtnDestZone,
            Message.FtnPropertyNames.FtnOrigPoint,
            Message.FtnPropertyNames.FtnDestPoint,
            Message.FtnPropertyNames.FtnAttribute,
            Message.FtnPropertyNames.FtnMsgOrigNode,
            Message.FtnPropertyNames.FtnMsgDestNode,
            Message.FtnPropertyNames.FtnMsgOrigNet,
            Message.FtnPropertyNames.FtnMsgDestNet,
        ].forEach(propName => {
            if (message.meta.FtnProperty[propName]) {
                message.meta.FtnProperty[propName] =
                    parseInt(message.meta.FtnProperty[propName]) || 0;
            }
        });
    };

    this.writeMessageHeader = function (message, buf) {
        //  ensure address FtnProperties are numbers
        self.sanatizeFtnProperties(message);

        const destNode =
            message.meta.FtnProperty.ftn_msg_dest_node ||
            message.meta.FtnProperty.ftn_dest_node;
        const destNet =
            message.meta.FtnProperty.ftn_msg_dest_net ||
            message.meta.FtnProperty.ftn_dest_network;

        buf.writeUInt16LE(FTN_PACKET_MESSAGE_TYPE, 0);
        buf.writeUInt16LE(message.meta.FtnProperty.ftn_orig_node, 2);
        buf.writeUInt16LE(destNode, 4);
        buf.writeUInt16LE(message.meta.FtnProperty.ftn_orig_network, 6);
        buf.writeUInt16LE(destNet, 8);
        buf.writeUInt16LE(message.meta.FtnProperty.ftn_attr_flags, 10);
        buf.writeUInt16LE(message.meta.FtnProperty.ftn_cost, 12);

        const dateTimeBuffer = Buffer.from(
            ftn.getDateTimeString(message.modTimestamp) + '\0'
        );
        dateTimeBuffer.copy(buf, 14);
    };

    this.getMessageEntryBuffer = function (message, options, cb) {
        //
        //  To, from, and subject must be NULL term'd and have max lengths as per spec.
        //
        const basicHeader = Buffer.alloc(34);
        self.writeMessageHeader(message, basicHeader);

        const toUserNameBuf = strUtil.stringToNullTermBuffer(message.toUserName, {
            encoding: 'cp437',
            maxBufLen: 36,
        });
        const fromUserNameBuf = strUtil.stringToNullTermBuffer(message.fromUserName, {
            encoding: 'cp437',
            maxBufLen: 36,
        });
        const subjectBuf = strUtil.stringToNullTermBuffer(message.subject, {
            encoding: 'cp437',
            maxBufLen: 72,
        });

        buildMessageBodyText(message, options, (err, msgBody) => {
            if (err) {
                return cb(err);
            }

            let msgBodyEncoded;
            try {
                msgBodyEncoded = iconv.encode(msgBody + '\0', options.encoding);
            } catch (e) {
                msgBodyEncoded = iconv.encode(msgBody + '\0', 'ascii');
            }

            return cb(
                null,
                Buffer.concat([
                    basicHeader,
                    toUserNameBuf,
                    fromUserNameBuf,
                    subjectBuf,
                    msgBodyEncoded,
                ])
            );
        });
    };

    this.writeMessage = function (message, ws, options, cb) {
        const basicHeader = Buffer.alloc(34);
        self.writeMessageHeader(message, basicHeader);
        ws.write(basicHeader);

        //  toUserName, fromUserName: up to 36 bytes, NULL term'd
        //  subject: up to 72 bytes, NULL term'd
        ws.write(
            strUtil.stringToNullTermBuffer(message.toUserName, {
                encoding: 'CP437',
                maxBufLen: 36,
            })
        );
        ws.write(
            strUtil.stringToNullTermBuffer(message.fromUserName, {
                encoding: 'CP437',
                maxBufLen: 36,
            })
        );
        ws.write(
            strUtil.stringToNullTermBuffer(message.subject, {
                encoding: 'CP437',
                maxBufLen: 72,
            })
        );

        buildMessageBodyText(message, options, (err, msgBody) => {
            if (!err) {
                try {
                    ws.write(iconv.encode(msgBody + '\0', options.encoding));
                } catch (e) {
                    ws.write(iconv.encode(msgBody + '\0', 'ascii'));
                }
            }
            if (cb) {
                return cb(err);
            }
        });
    };

    this.parsePacketBuffer = function (packetBuffer, iterator, cb) {
        async.waterfall(
            [
                function processHeader(callback) {
                    self.parsePacketHeader(packetBuffer, (err, header) => {
                        if (err) {
                            return callback(err);
                        }

                        const next = function (e) {
                            return callback(e, header);
                        };

                        iterator('header', header, next);
                    });
                },
                function processMessages(header, callback) {
                    self.parsePacketMessages(
                        header,
                        packetBuffer.slice(FTN_PACKET_HEADER_SIZE),
                        iterator,
                        callback
                    );
                },
            ],
            cb //  complete
        );
    };
}

//
//  Message attributes defined in FTS-0001.016
//  http://ftsc.org/docs/fts-0001.016
//
//  See also:
//  * https://web.archive.org/web/20151123064315/http://www.skepticfiles.org/aj/basics03.htm
//
Packet.Attribute = {
    Private: 0x0001, //  Private message / NetMail
    Crash: 0x0002,
    Received: 0x0004,
    Sent: 0x0008,
    FileAttached: 0x0010,
    InTransit: 0x0020,
    Orphan: 0x0040,
    KillSent: 0x0080,
    Local: 0x0100, //  Message is from *this* system
    Hold: 0x0200,
    Reserved0: 0x0400,
    FileRequest: 0x0800,
    ReturnReceiptRequest: 0x1000,
    ReturnReceipt: 0x2000,
    AuditRequest: 0x4000,
    FileUpdateRequest: 0x8000,
};
Object.freeze(Packet.Attribute);

Packet.prototype.read = function (pathOrBuffer, iterator, cb) {
    var self = this;

    async.series(
        [
            function getBufferIfPath(callback) {
                if (_.isString(pathOrBuffer)) {
                    fs.readFile(pathOrBuffer, (err, data) => {
                        pathOrBuffer = data;
                        callback(err);
                    });
                } else {
                    callback(null);
                }
            },
            function parseBuffer(callback) {
                self.parsePacketBuffer(pathOrBuffer, iterator, err => {
                    callback(err);
                });
            },
        ],
        err => {
            cb(err);
        }
    );
};

Packet.prototype.writeHeader = function (ws, packetHeader) {
    return this.writePacketHeader(packetHeader, ws);
};

Packet.prototype.writeMessageEntry = function (ws, msgEntry) {
    ws.write(msgEntry);
    return msgEntry.length;
};

Packet.prototype.writeTerminator = function (ws) {
    //
    //  From FTS-0001.016:
    //  "A  pseudo-message beginning with the word 0000H signifies the end of the packet."
    //
    ws.write(Buffer.from([0x00, 0x00])); //  final extra null term
    return 2;
};

Packet.prototype.writeStream = function (ws, messages, options, cb) {
    if (!_.isBoolean(options.terminatePacket)) {
        options.terminatePacket = true;
    }

    if (_.isObject(options.packetHeader)) {
        this.writePacketHeader(options.packetHeader, ws);
    }

    options.encoding = options.encoding || 'utf8';

    const self = this;
    async.eachSeries(
        messages,
        (msg, nextMsg) => {
            self.writeMessage(msg, ws, options, nextMsg);
        },
        err => {
            if (!err && true === options.terminatePacket) {
                ws.write(Buffer.from([0])); //  final extra null term
            }
            if (cb) {
                return cb(err);
            }
        }
    );
};

Packet.prototype.write = function (path, packetHeader, messages, options, cb) {
    if (!Array.isArray(messages)) {
        messages = [messages];
    }

    options = options || { encoding: 'utf8' }; //  utf-8 = 'CHRS UTF-8 4'

    this.writeStream(
        fs.createWriteStream(path),
        messages,
        Object.assign({ packetHeader: packetHeader, terminatePacket: true }, options),
        cb
    );
};
