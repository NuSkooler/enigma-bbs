/* jslint node: true */
'use strict';

const Config = require('./config.js').get;
const Address = require('./ftn_address.js');
const FNV1a = require('./fnv1a.js');
const getCleanEnigmaVersion = require('./misc_util.js').getCleanEnigmaVersion;
const Logger = require('./logger.js');

const {
    getUtf8Profile,
    decodeUtf8WithFallback,
    getCodePageHighHalf,
} = require('./string_util.js');

const _ = require('lodash');
const iconv = require('iconv-lite');
const moment = require('moment');
const os = require('os');

const { getReleaseVersion } = require('./version.js');

//  :TODO: Remove "Ftn" from most of these -- it's implied in the module
exports.stringToNullPaddedBuffer = stringToNullPaddedBuffer;
exports.getMessageSerialNumber = getMessageSerialNumber;
exports.parseFtnDateTime = parseFtnDateTime;
exports.getDateFromFtnDateTime = getDateFromFtnDateTime;
exports.getDateTimeString = getDateTimeString;

exports.getMessageIdentifier = getMessageIdentifier;
exports.getProductIdentifier = getProductIdentifier;
exports.getUTCTimeZoneOffset = getUTCTimeZoneOffset;
exports.getOrigin = getOrigin;
exports.getTearLine = getTearLine;
exports.getVia = getVia;
exports.getIntl = getIntl;
exports.getAbbreviatedNetNodeList = getAbbreviatedNetNodeList;
exports.parseAbbreviatedNetNodeList = parseAbbreviatedNetNodeList;
exports.getUpdatedSeenByEntries = getUpdatedSeenByEntries;
exports.getUpdatedPathEntries = getUpdatedPathEntries;

exports.getCharacterSetIdentifierByEncoding = getCharacterSetIdentifierByEncoding;
exports.hasCharacterSetIdentifier = hasCharacterSetIdentifier;
exports.getEncodingFromCharacterSetIdentifier = getEncodingFromCharacterSetIdentifier;
exports.getExportEncodingFromCharacterSet = getExportEncodingFromCharacterSet;
exports.getMessageBodyEncoding = getMessageBodyEncoding;
exports.decodeMessageBody = decodeMessageBody;

exports.getQuotePrefix = getQuotePrefix;

exports.normalizeKludges = normalizeKludges;

//
//  Names of the robots a NetMail request goes to (AreaFix, FileFix, ...),
//  lower case. Such a request carries its password as the subject, so a log
//  line about one leaves the subject out: see subjectForLog().
//
const AreaFixRobotNames = Object.freeze([
    'areafix',
    'areamgr',
    'allfix',
    'filefix',
    'filemgr',
    'echomail',
]);

function isAreaFixRobotName(name) {
    return AreaFixRobotNames.includes(
        String(name || '')
            .trim()
            .toLowerCase()
    );
}

//  |subject| for a log line, or undefined when it may be a request password
function subjectForLog(toUserName, subject) {
    return isAreaFixRobotName(toUserName) ? undefined : subject;
}

exports.AreaFixRobotNames = AreaFixRobotNames;
exports.isAreaFixRobotName = isAreaFixRobotName;
exports.subjectForLog = subjectForLog;

//
//  Namespace for RFC-4122 name based UUIDs generated from
//  FTN kludges MSGID + AREA
//
//const ENIGMA_FTN_MSGID_NAMESPACE  = uuid.parse('a5c7ae11-420c-4469-a116-0e9a6d8d2654');

//  See list here: https://github.com/Mithgol/node-fidonet-jam

//
//  Kludges that carry exactly one value per message, keyed as the packet
//  parser stores them. Each names one thing -- the message's identity, its
//  zone-crossing addresses, its character set -- so a second line cannot add
//  to it, only contradict it.
//
//  * INTL, FMPT, TOPT  : FTS-4001
//  * MSGID, REPLY      : FTS-0009
//  * CHRS, CHARSET     : FTS-5003
//  * TZUTC, TZUTCINFO  : FTS-4008
//  * PID, TID          : FSC-0046
//
//  These are the ones the tosser and the offline/NNTP readers interpret.
//  Kludges nobody interprets are left as they arrived, repeats and all, so a
//  message passed on is passed on intact.
//
const SingleValuedKludges = new Set([
    'INTL',
    'FMPT',
    'TOPT',
    'MSGID',
    'REPLY',
    'CHRS',
    'CHARSET',
    'TZUTC',
    'TZUTCINFO',
    'PID',
    'TID',
]);

//  Kludges that are lists by definition: one line per system the message
//  passed through. FTS-0004 (PATH), FTS-4009 (Via).
const ListKludges = new Set(['PATH', 'Via']);

exports.SingleValuedKludges = SingleValuedKludges;
exports.ListKludges = ListKludges;

//
//  Give every kludge the shape its consumers expect, in place:
//
//  * single-valued kludges are a string -- the first occurrence, which is
//    what the originating system wrote; anything after it was appended on
//    the way. It is also the line the packet parser has already used to
//    choose the message's character set.
//  * PATH and Via are always an array, even with one line.
//  * everything else is untouched: a string, or an array when repeated.
//
//  The exporter writes a one-element array exactly as it writes a string, so
//  this changes nothing on the wire for a well-formed message.
//
function normalizeKludges(kludges) {
    if (!_.isObject(kludges)) {
        return kludges;
    }

    Object.keys(kludges).forEach(key => {
        const value = kludges[key];
        if (SingleValuedKludges.has(key)) {
            if (Array.isArray(value)) {
                kludges[key] = value[0];
            }
        } else if (ListKludges.has(key)) {
            if (undefined === value || null === value) {
                delete kludges[key];
            } else if (!Array.isArray(value)) {
                kludges[key] = [value];
            }
        }
    });

    return kludges;
}

function stringToNullPaddedBuffer(s, bufLen) {
    let buffer = Buffer.alloc(bufLen);
    let enc = iconv.encode(s, 'CP437').slice(0, bufLen);
    for (let i = 0; i < enc.length; ++i) {
        buffer[i] = enc[i];
    }
    return buffer;
}

//
//  The moment a packed message's DateTime field gives, or null when it
//  cannot be read. When useUTC is true, the wall time is read without the
//  host's time zone rules, for callers attaching a zone from a kludge.
//
function parseFtnDateTime(dateTime, useUTC = false) {
    //
    //  Examples seen in the wild:
    //      "12 Sep 88 18:17:59"
    //      "Tue 01 Jan 80 00:00"
    //      "27 Feb 15  00:00:03"   (double space before time)
    //
    const FTN_DATE_FORMATS = [
        'DD MMM YY HH:mm:ss',
        'DD MMM YY  HH:mm:ss', //  double-space variant
        'DD MMM YY HH:mm',
        'ddd DD MMM YY HH:mm:ss',
        'ddd DD MMM YY HH:mm',
    ];
    const m = useUTC
        ? moment.utc(dateTime, FTN_DATE_FORMATS, true)
        : moment(dateTime, FTN_DATE_FORMATS, true);
    if (m.isValid()) {
        return m;
    }
    if (useUTC) {
        return null;
    }
    const fallback = moment(Date.parse(dateTime));
    if (fallback.isValid()) {
        return fallback;
    }
    return null;
}

//  As parseFtnDateTime(), with the current time for a field that cannot be read
function getDateFromFtnDateTime(dateTime) {
    const m = parseFtnDateTime(dateTime);
    if (m) {
        return m;
    }
    //  Logger.log is set by logger.init() during startup; may be undefined if
    //  this is called before init (shouldn't happen in normal flow).
    if (Logger.log) {
        Logger.log.warn({ dateTime }, 'Unparseable FTN DateTime; falling back to now');
    }
    return moment();
}

function getDateTimeString(m) {
    //
    //  From http://ftsc.org/docs/fts-0001.016:
    //  DateTime   = (* a character string 20 characters long *)
    //      (* 01 Jan 86  02:34:56 *)
    //      DayOfMonth " " Month " " Year " "
    //      " " HH ":" MM ":" SS
    //      Null
    //
    //  DayOfMonth = "01" | "02" | "03" | ... | "31"   (* Fido 0 fills *)
    //  Month      = "Jan" | "Feb" | "Mar" | "Apr" | "May" | "Jun" |
    //             "Jul" | "Aug" | "Sep" | "Oct" | "Nov" | "Dec"
    //  Year       = "01" | "02" | .. | "85" | "86" | ... | "99" | "00"
    //  HH         = "00" | .. | "23"
    //  MM         = "00" | .. | "59"
    //  SS         = "00" | .. | "59"
    //
    if (!moment.isMoment(m)) {
        m = moment(m);
    }

    return m.format('DD MMM YY  HH:mm:ss');
}

function getMessageSerialNumber(messageId) {
    const msSinceEnigmaEpoc = Date.now() - Date.UTC(2016, 1, 1);
    const hash = Math.abs(new FNV1a(msSinceEnigmaEpoc + messageId).value).toString(16);
    return `00000000${hash}`.substr(-8);
}

//
//  Return a FTS-0009.001 compliant MSGID value given a message
//  See http://ftsc.org/docs/fts-0009.001
//
//  "A MSGID line consists of the string "^AMSGID:" (where ^A is a
//  control-A (hex 01) and the double-quotes are not part of the
//  string),  followed by a space,  the address of the originating
//  system,  and a serial number unique to that message on the
//  originating system,  i.e.:
//
//      ^AMSGID: origaddr serialno
//
//  The originating address should be specified in a form that
//  constitutes a valid return address for the originating network.
//  If the originating address is enclosed in double-quotes,  the
//  entire string between the beginning and ending double-quotes is
//  considered to be the orginating address.  A double-quote character
//  within a quoted address is represented by by two consecutive
//  double-quote characters.  The serial number may be any eight
//  character hexadecimal number,  as long as it is unique - no two
//  messages from a given system may have the same serial number
//  within a three years.  The manner in which this serial number is
//  generated is left to the implementor."
//
//
//  Examples & Implementations
//
//  Synchronet: <msgNum>.<conf+area>@<ftnAddr> <serial>
//      2606.agora-agn_tst@46:1/142 19609217
//
//  Mystic: <ftnAddress> <serial>
//      46:3/102 46686263
//
//  ENiGMA½: <messageId>.<areaTag>@<5dFtnAddress> <serial>
//
//  0.0.8-alpha:
//  Made compliant with FTN spec *when exporting NetMail* due to
//  Mystic rejecting messages with the true-unique version.
//  Strangely, Synchronet uses the unique format and Mystic does
//  OK with it. Will need to research further. Note also that
//  g00r00 was kind enough to fix Mystic to allow for the Sync/Enig
//  format, but that will only help when using newer Mystic versions.
//
function getMessageIdentifier(message, address, isNetMail = false) {
    const addrStr = new Address(address).toString('5D');
    return isNetMail
        ? `${addrStr} ${getMessageSerialNumber(message.messageId)}`
        : `${
              message.messageId
          }.${message.areaTag.toLowerCase()}@${addrStr} ${getMessageSerialNumber(
              message.messageId
          )}`;
}

//
//  Return a FSC-0046.005 Product Identifier or "PID"
//  http://ftsc.org/docs/fsc-0046.005
//
//  Note that we use a variant on the spec for <serial>
//  in which (<os>; <arch>; <nodeVer>) is used instead
//
function getProductIdentifier() {
    const version = getCleanEnigmaVersion();
    const nodeVer = process.version.substr(1); //  remove 'v' prefix

    return `ENiGMA1/2 ${version} (${os.platform()}; ${os.arch()}; ${nodeVer})`;
}

//
//  Return a FRL-1004 style time zone offset for a
//  'TZUTC' kludge line
//
//  http://ftsc.org/docs/frl-1004.002
//
function getUTCTimeZoneOffset() {
    return moment().format('ZZ').replace(/\+/, '');
}

//
//  Get a FSC-0032 style quote prefix
//  http://ftsc.org/docs/fsc-0032.001
//
function getQuotePrefix(name) {
    let initials;

    const parts = name.split(' ');
    if (parts.length > 1) {
        //  First & Last initials - (Bryan Ashby -> BA)
        initials = `${parts[0].slice(0, 1)}${parts[parts.length - 1].slice(
            0,
            1
        )}`.toUpperCase();
    } else {
        //  Just use the first two - (NuSkooler -> Nu)
        initials = _.capitalize(name.slice(0, 2));
    }

    return ` ${initials}> `;
}

//
//  Return a FTS-0004 Origin line
//  http://ftsc.org/docs/fts-0004.001
//
function getOrigin(address) {
    const config = Config();
    const origin = _.has(config, 'messageNetworks.originLine')
        ? config.messageNetworks.originLine
        : config.general.boardName;

    const addrStr = new Address(address).toString('5D');
    return ` * Origin: ${origin} (${addrStr})`;
}

function getTearLine() {
    const nodeVer = process.version.substr(1); //  remove 'v' prefix
    return `--- ENiGMA 1/2 v${getReleaseVersion()} (${os.platform()}; ${os.arch()}; ${nodeVer})`;
}

//
//  Return a FRL-1005.001 "Via" line
//  http://ftsc.org/docs/frl-1005.001
//
function getVia(address) {
    /*
        FRL-1005.001 states teh following format:

        ^AVia: <FTN Address> @YYYYMMDD.HHMMSS[.Precise][.Time Zone]
        <Program Name> <Version> [Serial Number]<CR>
    */
    const addrStr = new Address(address).toString('5D');
    const dateTime = moment().utc().format('YYYYMMDD.HHmmss.SSSS.UTC');
    const version = getCleanEnigmaVersion();

    return `${addrStr} @${dateTime} ENiGMA1/2 ${version}`;
}

//
//  Creates a INTL kludge value as per FTS-4001
//  http://ftsc.org/docs/fts-4001.001
//
function getIntl(toAddress, fromAddress) {
    //
    //  INTL differs from 'standard' kludges in that there is no ':' after "INTL"
    //
    //  "<SOH>"INTL "<destination address>" "<origin address><CR>"
    //  "...These addresses shall be given on the form <zone>:<net>/<node>"
    //
    return `${toAddress.toString('3D')} ${fromAddress.toString('3D')}`;
}

function getAbbreviatedNetNodeList(netNodes) {
    let abbrList = '';
    let currNet;
    netNodes.forEach(netNode => {
        if (_.isString(netNode)) {
            netNode = Address.fromString(netNode);
        }
        if (currNet !== netNode.net) {
            abbrList += `${netNode.net}/`;
            currNet = netNode.net;
        }
        abbrList += `${netNode.node} `;
    });

    return abbrList.trim(); //  remove trailing space
}

//
//  Parse an abbreviated net/node list commonly used for SEEN-BY and PATH
//
function parseAbbreviatedNetNodeList(netNodes) {
    const re = /([0-9]+)\/([0-9]+)\s?|([0-9]+)\s?/g;
    let net;
    let m;
    let results = [];
    while (null !== (m = re.exec(netNodes))) {
        if (m[1] && m[2]) {
            net = parseInt(m[1]);
            results.push(new Address({ net: net, node: parseInt(m[2]) }));
        } else if (net) {
            results.push(new Address({ net: net, node: parseInt(m[3]) }));
        }
    }

    return results;
}

//
//  Per FTS-0004, SEEN-BY and PATH content lines should not exceed 80 chars
//  total including the "SEEN-BY: " or "\x01PATH: " prefix (9 chars).
//
const FTN_SEEN_BY_PATH_LINE_MAX = 71;

//
//  Serialize a sorted array of Address objects into an array of abbreviated
//  net/node strings, each ≤ FTN_SEEN_BY_PATH_LINE_MAX chars.
//
function serializeNetNodeLines(addresses) {
    const lines = [];
    let line = '';
    let lineNet = -1;

    for (const addr of addresses) {
        let token;
        if (addr.net !== lineNet) {
            token = `${addr.net}/${addr.node}`;
            lineNet = addr.net;
        } else {
            token = `${addr.node}`;
        }

        if (line.length === 0) {
            line = token;
        } else {
            const candidate = `${line} ${token}`;
            if (candidate.length > FTN_SEEN_BY_PATH_LINE_MAX) {
                lines.push(line);
                //  new line must always start with net/node form
                lineNet = addr.net;
                line = `${addr.net}/${addr.node}`;
            } else {
                line = candidate;
            }
        }
    }

    if (line.length > 0) {
        lines.push(line);
    }

    return lines;
}

//
//  Return a FTS-0004.001 SEEN-BY entry(s) that include
//  all pre-existing SEEN-BY entries with the addition
//  of |additions|.
//
//  See http://ftsc.org/docs/fts-0004.001
//  and notes at http://ftsc.org/docs/fsc-0043.002.
//
//  For a great write up, see https://web.archive.org/web/20151123064315/http://www.skepticfiles.org/aj/basics03.htm
//
//  This method returns an sorted array of values, but
//  not the "SEEN-BY" prefix itself.
//
function getUpdatedSeenByEntries(existingEntries, additions) {
    existingEntries = existingEntries || [];
    if (!Array.isArray(existingEntries)) {
        existingEntries = [existingEntries];
    }

    //  Normalize additions to an Address array
    if (!Array.isArray(additions)) {
        additions = [additions];
    }
    const additionAddrs = additions.flatMap(a => {
        if (!_.isString(a)) {
            return [a];
        }

        //
        //  A full address (as in an area's uplinks) is not an abbreviated
        //  list: read as one, the point of "2:5020/1042.2" becomes a node,
        //  5020/2. SEEN-BY is net/node only, so a point counts as its boss.
        //
        const full = Address.fromString(a.trim());
        return Address.isValidAddress(full)
            ? [new Address({ net: full.net, node: full.node })]
            : parseAbbreviatedNetNodeList(a);
    });

    //  Parse all existing entries into a flat Address array
    const existingAddrs = existingEntries.flatMap(e => parseAbbreviatedNetNodeList(e));

    //  Merge, deduplicate by net/node, sort ascending
    const seen = new Set();
    const merged = existingAddrs
        .concat(additionAddrs)
        .filter(addr => {
            const key = `${addr.net}/${addr.node}`;
            if (seen.has(key)) {
                return false;
            }
            seen.add(key);
            return true;
        })
        .sort(Address.getComparator());

    return serializeNetNodeLines(merged);
}

function getUpdatedPathEntries(existingEntries, localAddress) {
    existingEntries = existingEntries || [];
    if (!Array.isArray(existingEntries)) {
        existingEntries = [existingEntries];
    }

    //  Normalize to net/node Address (zone/point not used in PATH)
    const addrList = parseAbbreviatedNetNodeList(
        _.isString(localAddress) ? localAddress : localAddress.toString()
    );
    if (addrList.length === 0) {
        return existingEntries;
    }

    //  Try to append to the last existing line; start a new line if it won't fit.
    //  PATH preserves insertion order — no sorting.
    const token = `${addrList[0].net}/${addrList[0].node}`;
    if (existingEntries.length > 0) {
        const last = existingEntries[existingEntries.length - 1];
        const candidate = `${last} ${token}`;
        if (candidate.length <= FTN_SEEN_BY_PATH_LINE_MAX) {
            existingEntries[existingEntries.length - 1] = candidate;
            return existingEntries;
        }
    }

    existingEntries.push(token);
    return existingEntries;
}

//
//  Return FTS-5000.001 "CHRS" value
//  http://ftsc.org/docs/fts-5003.001
//
const ENCODING_TO_FTS_5003_001_CHARS = {
    //  level 1 - generally should not be used
    ascii: ['ASCII', 1],
    'us-ascii': ['ASCII', 1],

    //  level 2 - 8 bit, ASCII based
    cp437: ['CP437', 2],
    cp850: ['CP850', 2],
    cp852: ['CP852', 2],
    cp866: ['CP866', 2],
    cp1125: ['CP848', 2], //  see CP848 below
    cp1250: ['CP1250', 2],
    cp1251: ['CP1251', 2],
    cp1252: ['CP1252', 2],
    macroman: ['CP10000', 2],
    'iso-8859-1': ['LATIN-1', 2],
    'iso-8859-2': ['LATIN-2', 2],
    'iso-8859-9': ['LATIN-5', 2],
    'iso-8859-15': ['LATIN-9', 2],

    //  level 3 - reserved

    //  level 4
    utf8: ['UTF-8', 4],
    'utf-8': ['UTF-8', 4],
};

//  Does FTS-5003 have a CHRS identifier for |encodingName|?
function hasCharacterSetIdentifier(encodingName) {
    return !!ENCODING_TO_FTS_5003_001_CHARS[encodingName.toLowerCase()];
}

function getCharacterSetIdentifierByEncoding(encodingName) {
    const value = ENCODING_TO_FTS_5003_001_CHARS[encodingName.toLowerCase()];
    return value ? `${value[0]} ${value[1]}` : encodingName.toUpperCase();
}

const CHRSToEncodingTable = {
    Level1: {
        ASCII: 'ascii', // ISO-646-1
        DUTCH: 'ascii', // ISO-646
        FINNISH: 'ascii', // ISO-646-10
        FRENCH: 'ascii', // ISO-646
        CANADIAN: 'ascii', // ISO-646
        GERMAN: 'ascii', // ISO-646
        ITALIAN: 'ascii', // ISO-646
        NORWEIG: 'ascii', // ISO-646
        PORTU: 'ascii', // ISO-646
        SPANISH: 'ascii', // ISO-646
        SWEDISH: 'ascii', // ISO-646-10
        SWISS: 'ascii', // ISO-646
        UK: 'ascii', // ISO-646
        'ISO-10': 'ascii', // ISO-646-10
    },
    Level2: {
        CP437: 'cp437',
        CP850: 'cp850',
        CP852: 'cp852',
        CP866: 'cp866',
        //  iconv-lite has no CP848; CP1125 differs from it only at 0xFD (¤ for €),
        //  where CP866 differs in the Ukrainian letters at 0xF2-0xF9
        CP848: 'cp1125',
        CP1250: 'cp1250',
        CP1251: 'cp1251',
        CP1252: 'cp1252',
        CP10000: 'macroman',
        'LATIN-1': 'iso-8859-1',
        'LATIN-2': 'iso-8859-2',
        'LATIN-5': 'iso-8859-9',
        'LATIN-9': 'iso-8859-15',
    },

    Level4: {
        'UTF-8': 'utf8',
        UTF8: 'utf8', //  not to spec, but seen
    },

    DeprecatedMisc: {
        IBMPC: 'cp437', //  GoldED and Mystic write "IBMPC 2" for CP437 (ANSI art and all)
        '+7_FIDO': 'cp866',
        '+7': 'cp866',
        MAC: 'macroman', //  :TODO: validate
    },
};

//  Given 1:N CHRS kludge IDs, try to pick the best encoding we can
//  http://ftsc.org/docs/fts-5003.001
//  http://www.unicode.org/L2/L1999/99325-N.htm
function getEncodingFromCharacterSetIdentifier(chrs) {
    if (!Array.isArray(chrs)) {
        chrs = [chrs];
    }

    const encLevel = (ident, table, level) => {
        const enc = table[ident];
        if (enc) {
            return { enc, level };
        }
    };

    const mapping = [];
    chrs.forEach(c => {
        const ident = c.split(' ')[0].toUpperCase();
        const mapped =
            encLevel(ident, CHRSToEncodingTable.Level1, 2) ||
            encLevel(ident, CHRSToEncodingTable.Level2, 1) ||
            encLevel(ident, CHRSToEncodingTable.Level4, 0) ||
            encLevel(ident, CHRSToEncodingTable.DeprecatedMisc, 3);

        if (mapped) {
            mapping.push(mapped);
        }
    });

    mapping.sort((l, r) => {
        return l.level - r.level;
    });

    return mapping[0] && mapping[0].enc;
}

//
//  The encoding to write |message| in, going by its CHRS kludge value |chrs|,
//  or undefined when that names none we know. A 7-bit set (ASCII and the
//  ISO-646 national variants) cannot carry the text's other characters, which
//  a message stored before #1298 can have under such a kludge: CP437, the FTN
//  default, is used for those when it can, UTF-8 when not.
//
function getExportEncodingFromCharacterSet(chrs, message) {
    const encoding = getEncodingFromCharacterSetIdentifier(chrs);
    if ('ascii' !== encoding) {
        return encoding;
    }

    const isAscii = s => !/[^\x00-\x7f]/.test(s || '');
    if (
        isAscii(message.message) &&
        isAscii(message.subject) &&
        isAscii(message.toUserName) &&
        isAscii(message.fromUserName)
    ) {
        return encoding;
    }
    return message.isCP437Encodable() ? 'cp437' : 'utf8';
}

//
//  The encoding of an FTN message body (#1298).
//
//  |chrs| is the message's CHRS kludge value (or CHARSET, the older name for
//  it), or an array of them in the order they appear; only the first counts,
//  as it does for the stored kludge that export reads. A declaration is
//  checked against the bytes, since mailers do not always write what they
//  declare. Before this, every body was read as CP437, so where the bytes say
//  little, CP437 (or the declared code page) wins:
//
//  1. A body without high bytes reads the same in any of them.
//  2. A body that is valid UTF-8 is UTF-8, when what it decodes to looks like
//     text (see hasUtf8Evidence()). Text in a legacy code page is rarely valid
//     UTF-8 once it has a few high bytes, but a short piece of it can be: CP437
//     "─┐" is C4 BF, and CP866 "сад" is E1 A0 A4.
//  3. A body that is nearly all UTF-8 -- sequences cut in two at a line wrap,
//     a line from somewhere else -- is UTF-8 on the same terms, its stray
//     bytes decoded on their own in the declared legacy code page (CP437 when
//     there is none).
//  4. A body declared UTF-8 that is not is CP437, the FTN default.
//  5. A body declared in a code page that does not define one of its bytes
//     is CP437 (see hasUndefinedByte()).
//  6. A body declared in a Latin code page that has letters where CP437 has
//     box, shade and block characters, holding those characters side by side
//     the way art does, is CP437 art (see hasCp437Art()).
//  7. A body declared ISO-8859-x that has a CP437 letter between two ASCII
//     letters where the page has a symbol is CP437 (hasCp437LetterInWord());
//     one that holds bytes 0x80-0x9F, control codes there, is in the Windows
//     code page that matches it (CP1252 for ISO-8859-1) when they are that
//     page's punctuation (or CP1250 letters), stand where those do and at
//     least one could be nothing else, and CP437 otherwise (getC1Encoding()).
//  8. Otherwise the declared code page, or CP437 when there is none.
//
//  A declaration of a 7-bit set (ASCII and the ISO-646 national variants) on
//  a body with high bytes, or of a set we cannot decode, counts as none.
//
//  Returns { encoding, fallback, declared, reason }: |encoding| is the iconv
//  name the text is in, |fallback| is set for case 3 only, |declared| is what
//  the kludge maps to (undefined for none) and |reason| is one of 'ascii',
//  'declared', 'utf8', 'mostly-utf8', 'declared-utf8-invalid', 'cp437-art',
//  'cp437-undefined', 'cp437-letters', 'windows-c1', 'cp437-c1' or
//  'default'.
//
const MOSTLY_UTF8_MIN_SEQUENCES = 8;
const MOSTLY_UTF8_MIN_RATIO = 0.9;

//  UTF-8 sequences that are enough on their own, whatever they decode to;
//  more when a legacy code page was declared, as the bytes then contradict it
const UTF8_STRONG_SEQUENCES = 8;
const UTF8_STRONG_SEQUENCES_DECLARED = 16;

//  below that, at least this many when a legacy code page was declared
const UTF8_THIN_MIN_SEQUENCES_DECLARED = 2;

//  no more than this share of the sequences may be CP437 art in disguise; a
//  body declared UTF-8 is let off unless nearly all of them are (Arabic and
//  Armenian text has a share of them, never all)
const UTF8_MAX_ART_RATIO = 0.25;
const UTF8_NEARLY_ALL_ART_RATIO = 0.9;

//
//  Code points that text in an FTN message is made of, outside ASCII: Latin,
//  Greek and Cyrillic letters, punctuation, currency, symbols, box drawing and
//  emoji, and what text picks up on the way (C1 controls from a CP1252 byte
//  taken for ISO-8859-1, U+FFFD from one that could not be converted). A short
//  body of a legacy code page that happens to be valid UTF-8 decodes to
//  something else: Arabic, Syriac or NKo from CP437 blocks and shades ("█▓" is
//  U+06F2), IPA from CP437 corners ("╔╗" is U+027B), Mongolian or Braille from
//  CP866 Cyrillic ("сад" is U+1824).
//
const TEXT_CODE_POINT_RANGES = [
    [0x0080, 0x013e], //  C1 controls, Latin-1 Supplement, Latin Extended-A ...
    [0x0140, 0x017f], //  ... but for Ŀ, which is CP437 "─┐"
    [0x0218, 0x021b], //  Romanian Ș ș Ț ț
    [0x0386, 0x03ce], //  Greek
    [0x0400, 0x045f], //  Cyrillic
    [0x0490, 0x0491], //  Ukrainian Ґ ґ
    [0x2000, 0x20cf], //  General Punctuation, super- and subscripts, currency
    [0x2100, 0x214f], //  letterlike (™, №)
    [0x2190, 0x22ff], //  arrows, mathematical operators
    [0x2500, 0x25ff], //  box drawing, block elements, geometric shapes
    [0x2600, 0x27bf], //  miscellaneous symbols, dingbats
    [0x2800, 0x2800], //  the blank Braille pattern, used as a space that stays
    [0xfeff, 0xfeff], //  byte order mark
    [0xff00, 0xffef], //  halfwidth and fullwidth forms
    [0xfffd, 0xfffd], //  replacement character
    [0x1f300, 0x1faff], //  emoji
];

function isTextCodePoint(codePoint) {
    return TEXT_CODE_POINT_RANGES.some(
        ([first, last]) => codePoint >= first && codePoint <= last
    );
}

//  CP437 box drawing, blocks and shades
const isCp437BoxByte = b => b >= 0xb0 && b <= 0xdf;

//
//  Do the well-formed sequences of a body that is (nearly) UTF-8 say that it
//  is? A sequence of two CP437 box bytes that does not decode to text is art
//  in disguise; one that decodes to anything else outside text is merely
//  unlikely. Enough sequences settle it, unless too many are art; a few
//  settle it only when they are all text. A body declared UTF-8 that is
//  valid UTF-8 throughout needs no more than enough of them, unless nearly
//  all are art: Arabic and Armenian letters are CP437 box pairs too.
//
function hasUtf8Evidence(body, declared, wholeBodyValid) {
    let sequences = 0;
    let art = 0;
    let other = 0;
    getUtf8Profile(body, (codePoint, start, length) => {
        ++sequences;
        if (isTextCodePoint(codePoint)) {
            return;
        }
        if (
            2 === length &&
            isCp437BoxByte(body[start]) &&
            isCp437BoxByte(body[start + 1])
        ) {
            ++art;
        } else {
            ++other;
        }
    });

    if (
        'utf8' === declared &&
        wholeBodyValid &&
        sequences >= UTF8_STRONG_SEQUENCES &&
        art < sequences * UTF8_NEARLY_ALL_ART_RATIO
    ) {
        return true;
    }

    if (art > 0 && art >= sequences * UTF8_MAX_ART_RATIO) {
        return false;
    }

    if ('utf8' === declared) {
        return true;
    }

    const legacy = declared && 'ascii' !== declared;
    if (sequences >= (legacy ? UTF8_STRONG_SEQUENCES_DECLARED : UTF8_STRONG_SEQUENCES)) {
        return true;
    }

    if (art + other > 0) {
        return false;
    }
    return !legacy || sequences >= UTF8_THIN_MIN_SEQUENCES_DECLARED;
}

//  CP437 shades, single and double lines and blocks: letters in ISO-8859-1
//  ("°±²³ºÄÍÛÜß") and the like, and a run of three of one of them is not text
const CP437_ART_BYTES = new Set([
    0xb0, 0xb1, 0xb2, 0xb3, 0xba, 0xc4, 0xcd, 0xdb, 0xdc, 0xdf,
]);

//
//  Latin code pages whose 0xB0-0xDF are letters and symbols (in full, or in
//  part as in CP850 and CP852) and whose text seldom has two of those side by
//  side. Not CP437 and CP866, which draw the boxes themselves, nor CP1251:
//  Cyrillic capitals live there, and a word in capitals is a run of them.
//
const ART_PAIR_ENCODINGS = new Set([
    'cp850',
    'cp852',
    'cp1250',
    'cp1252',
    'iso-8859-1',
    'iso-8859-2',
    'iso-8859-9',
    'iso-8859-15',
    'macroman',
]);

const ART_PAIR_MIN = 2;

const isAsciiLetter = b => (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);
const isLetter = c => /^\p{L}$/u.test(c);
const isBoxChar = c => c >= '─' && c <= '▟';

//
//  Does a body declared |legacy|, one of ART_PAIR_ENCODINGS, hold CP437 art?
//  A run of three of one of CP437's art characters, where the declared page
//  does not draw that one; or more pairs of CP437 box bytes side by side
//  (where the declared page has a letter for at least one of the two) than
//  letters of the declared page, ones CP437 does not share, next to ASCII
//  letters the way text has them.
//
function hasCp437Art(body, legacy) {
    if (!ART_PAIR_ENCODINGS.has(legacy)) {
        return false;
    }

    const declaredChars = getCodePageHighHalf(legacy);
    const cp437Chars = getCodePageHighHalf('cp437');
    const declaredChar = b => declaredChars[b - 0x80];

    for (let i = 0; i + 2 < body.length; ++i) {
        const b = body[i];
        if (
            CP437_ART_BYTES.has(b) &&
            b === body[i + 1] &&
            b === body[i + 2] &&
            !isBoxChar(declaredChar(b))
        ) {
            return true;
        }
    }

    let pairs = 0;
    let letters = 0;
    for (let i = 0; i < body.length; ++i) {
        const b = body[i];
        if (b < 0x80) {
            continue;
        }

        const next = body[i + 1];
        if (
            isCp437BoxByte(b) &&
            isCp437BoxByte(next) &&
            !(isBoxChar(declaredChar(b)) && isBoxChar(declaredChar(next)))
        ) {
            ++pairs;
        }

        if (
            (isAsciiLetter(body[i - 1]) || isAsciiLetter(next)) &&
            isLetter(declaredChar(b)) &&
            declaredChar(b) !== cp437Chars[b - 0x80]
        ) {
            ++letters;
        }
    }

    return pairs >= ART_PAIR_MIN && pairs > letters;
}

//
//  A byte the declared code page does not define (0x81, 0x8D, 0x8F, 0x90 and
//  0x9D in CP1252) is no text in it; in CP437 those are common letters (ü, ì,
//  Å, É, ¥). A body that holds one is not in the declared page.
//
function hasUndefinedByte(body, encoding) {
    const chars = getCodePageHighHalf(encoding);
    for (let i = 0; i < body.length; ++i) {
        if (body[i] >= 0x80 && '\ufffd' === chars[body[i] - 0x80]) {
            return true;
        }
    }
    return false;
}

//
//  ISO-8859-x has control codes at 0x80-0x9F, which no text holds. A mailer
//  that declares it and writes those bytes writes its Windows twin (whose
//  punctuation is there: € … ‘ ’ “ ” • – —, and in CP1250 letters too: š ž ť
//  ś ź) or something else entirely, CP437 most often (whose letters are
//  there: ü é ä ö ...). The twin when every one of them fits it, standing
//  where punctuation (or a letter) does, and the twin reads the rest of the
//  body as the declared page does; CP437, the FTN default, when not.
//  undefined when the body has none of those bytes: it is in the declared
//  page then, whatever else it holds.
//
const ISO_8859_WINDOWS_TWINS = {
    'iso-8859-1': 'cp1252',
    'iso-8859-2': 'cp1250',
    'iso-8859-9': 'cp1254',
    'iso-8859-15': 'cp1252',
};

//  the same in all three Windows pages
const WINDOWS_PUNCTUATION = new Set([
    0x80, 0x85, 0x91, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97,
]);

//  twins whose letters at 0x80-0x9F count as well (CP1250: Š Ś Ť Ž Ź š ś ť ž ź)
const WINDOWS_LETTER_TWINS = new Set(['cp1250']);

//
//  CP437 í ó ú ñ Ñ (0xA1-0xA5) are symbols in ISO-8859-1 (¡ ¢ £ ¤ ¥), and no
//  ISO-8859-x text has one of its symbols between two ASCII letters: Spanish
//  in CP437 ("niño", "día") does. Letters of the declared page there (LATIN-2
//  Ą Ł Ľ) are left alone.
//
function hasCp437LetterInWord(body, declared) {
    const declaredChars = getCodePageHighHalf(declared);
    for (let i = 1; i + 1 < body.length; ++i) {
        const b = body[i];
        if (
            b >= 0xa1 &&
            b <= 0xa5 &&
            isAsciiLetter(body[i - 1]) &&
            isAsciiLetter(body[i + 1]) &&
            !isLetter(declaredChars[b - 0x80])
        ) {
            return true;
        }
    }
    return false;
}

function getC1Encoding(body, declared) {
    if (!body.some(b => b >= 0x80 && b <= 0x9f)) {
        return;
    }

    const twin = ISO_8859_WINDOWS_TWINS[declared];
    const declaredChars = getCodePageHighHalf(declared);
    const twinChars = getCodePageHighHalf(twin);
    const isSpace = b => undefined === b || 0x20 === b || 0x0d === b || 0x0a === b;
    const isLower = b => b >= 0x61 && b <= 0x7a;

    //
    //  Each mark is one of: no fit (CP437 then), a fit that says nothing on its
    //  own (… or — right after a word, a closing quote with no opening one:
    //  CP437 à, ù and ö end words just so), or a fit that does. The twin needs
    //  at least one of the last, or CP1250 letters beside Latin ones.
    //
    let twinFits = true;
    let sure = 0; //  marks that are the twin's and nothing else
    let twinLetters = 0; //  letters of the twin at 0x80-0x9F
    let latinLetters = 0; //  letters at 0xA0-0xFF next to ASCII letters
    let openSingle = false; //  a ‘ waits for its ’
    let openDouble = false; //  a “ waits for its ”
    for (let i = 0; i < body.length; ++i) {
        const b = body[i];
        if (b < 0x80) {
            continue;
        }

        const prev = body[i - 1];
        const next = body[i + 1];
        const inWord = isAsciiLetter(prev) && isAsciiLetter(next);

        if (b >= 0xa0) {
            if (
                (isAsciiLetter(prev) || isAsciiLetter(next)) &&
                isLetter(declaredChars[b - 0x80])
            ) {
                ++latinLetters;
            }
            twinFits = twinFits && twinChars[b - 0x80] === declaredChars[b - 0x80];
            continue;
        }

        if (WINDOWS_LETTER_TWINS.has(twin) && isLetter(twinChars[b - 0x80])) {
            //  a letter stands next to another one
            const besideLetter =
                isAsciiLetter(prev) ||
                isAsciiLetter(next) ||
                prev >= 0x80 ||
                next >= 0x80;
            if (!besideLetter) {
                return 'cp437';
            }
            ++twinLetters;
            continue;
        }

        if (!WINDOWS_PUNCTUATION.has(b)) {
            return 'cp437'; //  0x81, 0x8D, 0x90 ... are not text in any of them
        }

        let fits = true;
        switch (b) {
            case 0x80: //  € stands alone; CP437 Ç begins a word
                fits = !isAsciiLetter(prev) && !isAsciiLetter(next);
                sure += fits ? 1 : 0;
                break;
            case 0x85: //  … ; CP437 à is a word of its own, or ends one
                //  … after a space is clear; after a letter, apostrophe or
                //  hyphen CP437 à (jusqu'à, c'est-à-dire) is as likely
                fits = !(isSpace(prev) && isSpace(next));
                sure += fits && isSpace(prev) ? 1 : 0;
                break;
            case 0x91: //  ‘ “ open a word
            case 0x93:
                fits = !isAsciiLetter(prev) && !isSpace(next);
                if (0x91 === b) {
                    openSingle = true;
                } else {
                    openDouble = true;
                }
                break;
            case 0x92: //  ’ closes a quote, or is an apostrophe inside a word
                fits = !isSpace(prev);
                if (openSingle || (isAsciiLetter(prev) && isLower(next))) {
                    ++sure;
                }
                openSingle = false;
                break;
            case 0x94: //  ” closes a quote; CP437 ö ends a word
                fits = !isSpace(prev) && !isAsciiLetter(next);
                sure += fits && openDouble ? 1 : 0;
                openDouble = false;
                break;
            case 0x95: //  • starts an item
                fits = isSpace(prev);
                sure += fits ? 1 : 0;
                break;
            case 0x96: //  – never inside a word; CP437 û is
                fits = !inWord;
                sure += isSpace(prev) && isSpace(next) ? 1 : 0;
                break;
            default: //  — ; CP437 ù ends a word
                sure += isSpace(prev) && isSpace(next) ? 1 : 0;
                break;
        }
        if (!fits) {
            return 'cp437';
        }
    }

    //  letters at 0x80-0x9F alone could be CP437 ones (Ü, ü ...)
    if (twinLetters > 0 && 0 === latinLetters) {
        return 'cp437';
    }
    if (0 === sure && 0 === twinLetters) {
        return 'cp437';
    }
    return twinFits ? twin : 'cp437';
}

//
//  FTS-5003: "IBMPC" came to mean any IBM code page, and some mailers then name
//  the one in use in a CODEPAGE kludge, which overrides it.
//
function getCodePageOverride(chrs, codePage) {
    const number = /^(?:CP)?(\d+)$/i.exec(codePage);
    if (!number || 'IBMPC' !== chrs.split(' ')[0].toUpperCase()) {
        return;
    }

    const encoding = `cp${number[1]}`;
    return iconv.encodingExists(encoding) ? encoding : undefined;
}

function getMessageBodyEncoding(body, chrs, codePage) {
    if (Array.isArray(chrs)) {
        chrs = chrs[0];
    }

    let declared = _.isString(chrs)
        ? getCodePageOverride(chrs.trim(), codePage) ||
          getEncodingFromCharacterSetIdentifier(chrs.trim())
        : undefined;
    if (declared && !iconv.encodingExists(declared)) {
        declared = undefined;
    }

    const choice = (encoding, reason, fallback) => {
        const c = { encoding, declared, reason };
        if (fallback) {
            c.fallback = fallback;
        }
        return c;
    };

    //  getUtf8Profile() rather than buffer.isUtf8(): rule 3 needs the counts
    const profile = getUtf8Profile(body);
    if (0 === profile.highBytes) {
        return choice(declared || 'cp437', 'ascii');
    }

    //  a legacy code page that was declared, as opposed to 7-bit or UTF-8
    const legacy =
        declared && 'ascii' !== declared && 'utf8' !== declared ? declared : undefined;

    const mostlyUtf8 =
        profile.sequences >= MOSTLY_UTF8_MIN_SEQUENCES &&
        profile.sequences / (profile.sequences + profile.illFormed) >=
            MOSTLY_UTF8_MIN_RATIO;
    if (
        (0 === profile.illFormed || mostlyUtf8) &&
        hasUtf8Evidence(body, declared, 0 === profile.illFormed)
    ) {
        return 0 === profile.illFormed
            ? choice('utf8', 'utf8' === declared ? 'declared' : 'utf8')
            : choice('utf8', 'mostly-utf8', legacy || 'cp437');
    }

    if ('utf8' === declared) {
        return choice(
            'cp437',
            0 === profile.illFormed ? 'cp437-art' : 'declared-utf8-invalid'
        );
    }

    if (!legacy) {
        return choice('cp437', 'default');
    }

    if (hasUndefinedByte(body, legacy)) {
        return choice('cp437', 'cp437-undefined');
    }

    if (hasCp437Art(body, legacy)) {
        return choice('cp437', 'cp437-art');
    }

    if (legacy.startsWith('iso-8859-') && hasCp437LetterInWord(body, legacy)) {
        return choice('cp437', 'cp437-letters');
    }

    const c1Encoding = legacy.startsWith('iso-8859-') && getC1Encoding(body, legacy);
    if (c1Encoding) {
        return choice(c1Encoding, 'cp437' === c1Encoding ? 'cp437-c1' : 'windows-c1');
    }

    return choice(legacy, 'declared');
}

//  Decode |body| as getMessageBodyEncoding() chose
function decodeMessageBody(body, choice) {
    if (choice.fallback) {
        return decodeUtf8WithFallback(body, choice.fallback);
    }
    return iconv.decode(body, choice.encoding);
}
