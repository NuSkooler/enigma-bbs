/* jslint node: true */
'use strict';

//  ENiGMA½
const configModule = require('./config.js');
//  Late bound as in message_area.js and bluewave_mail_packet.js:
//  configModule.get is replaced by the Config bootstrapper, so capturing it
//  here would freeze whichever getter was installed at require time.
const Config = (...args) => configModule.get(...args);
const StatLog = require('./stat_log.js');
const UserProps = require('./user_property.js');
const UserTime = require('./user_time.js');
const { Errors } = require('./enig_error.js');
const SysProps = require('./system_property.js');
const { emulationOf } = require('./term');

//  deps
const fs = require('graceful-fs');
const paths = require('path');
const _ = require('lodash');
const moment = require('moment');
const iconv = require('iconv-lite');
const { mkdirs } = require('fs-extra');
const { getReleaseVersion } = require('./version.js');

//
//  Resources
//  * https://github.com/NuSkooler/ansi-bbs/tree/master/docs/dropfile_formats
//  * https://web.archive.org/web/20161021073653/http://goldfndr.home.mindspring.com/dropfile/
//  * https://en.wikipedia.org/wiki/Talk%3ADropfile
//  * https://web.archive.org/web/20150929184521/http://thoughtproject.com/libraries/bbs/Sysop/Doors/DropFiles/index.htm
//  * https://web.archive.org/web/20230326180735/http://thebbs.org/bbsfaq/ch06.02.htm
//  * http://lord.lordlegacy.com/dosemu/
//

//
//  IANA preferred MIME names for the character sets a session can be set to.
//  Keys are spelled without punctuation and looked up that way, because the
//  same encoding reaches us under several spellings: iconv-lite's own, a
//  sysop's |forceOutputEncoding|, and whatever a menu's setClientEncoding
//  passes (e.g. 'utf-8'). BBSDEV.DRP line 12 names the character set of the
//  terminal data, not of the drop file, which is always UTF-8 -- and the
//  terminal data is what Door decodes with the door's own |encoding|, so that
//  is the value written there.
//
const BbsDevEncodingNames = {
    ascii: 'US-ASCII',
    usascii: 'US-ASCII',
    cp437: 'IBM437',
    ibm437: 'IBM437',
    cp850: 'IBM850',
    ibm850: 'IBM850',
    cp852: 'IBM852',
    ibm852: 'IBM852',
    cp865: 'IBM865',
    ibm865: 'IBM865',
    cp866: 'IBM866',
    ibm866: 'IBM866',
    cp1250: 'windows-1250',
    windows1250: 'windows-1250',
    cp1251: 'windows-1251',
    windows1251: 'windows-1251',
    cp1252: 'windows-1252',
    windows1252: 'windows-1252',
    latin1: 'ISO-8859-1',
    iso88591: 'ISO-8859-1',
    iso88592: 'ISO-8859-2',
    iso885915: 'ISO-8859-15',
    koi8r: 'KOI8-R',
    utf8: 'UTF-8',
};

//
//  The allowlist is keyed on a punctuation-free spelling, but iconv accepts
//  more of them than that covers and |forceOutputEncoding| takes whatever the
//  sysop wrote -- a bare '437', a 'cs' prefixed registry alias, 'win1252'.
//  Those reach the same encoding, so they are folded onto the same key rather
//  than refusing to launch a door over a spelling.
//
const bbsDevEncodingKey = encoding => {
    const key = String(encoding || '')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '')
        .replace(/^cs/, '')
        .replace(/^win(?=[0-9])/, 'windows');

    if (/^[0-9]{3}$/.test(key)) {
        return `cp${key}`;
    }
    if (/^12[0-9]{2}$/.test(key)) {
        return `windows${key}`;
    }
    return key;
};

const bbsDevEncodingName = encoding => BbsDevEncodingNames[bbsDevEncodingKey(encoding)];

//
//  BBSDEV.DRP has no quoting or escaping, so a field cannot carry a line
//  ending, a control character, or outer whitespace. Names reach us from the
//  user and from the sysop's config, so they are cleaned rather than trusted.
//
/* eslint-disable-next-line no-control-regex */
const RE_BBSDEV_UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f]/g;

//
//  Line 13 MUST be a well-formed BCP 47 tag, and a door that receives one
//  that is not may reject the whole file -- so a |general.language| of
//  "English (US)" is refused here rather than written and acted on. Intl
//  throws RangeError on a malformed tag, which is the same well-formedness
//  test the registry describes, without a regex of our own to keep current.
//
const bbsDevLanguage = (value, fallback = 'en-US') => {
    const tag = bbsDevField(value);
    if (!tag) {
        return fallback;
    }
    try {
        return Intl.getCanonicalLocales(tag)[0] || fallback;
    } catch (e) {
        return null; //  malformed; bbsDevError() reports it
    }
};

//
//  Every legacy drop file states a time budget in a 16-bit field, so 546 is
//  a *cap, not a sentinel* -- we had been writing it as though it meant
//  "unlimited", which inverts what the documentation it comes from says.
//
//  It is the one documented ceiling in the BBS literature, and 546 x 60 =
//  32760 fits a signed 16-bit integer, so a door that converts minutes to
//  seconds cannot overflow. Writing 32767 *minutes* would. 546 minutes is
//  a little over nine hours, longer than any real session, and the clamp is
//  in the safe direction anyway: the door under-reports and the BBS is what
//  actually enforces.
//
//  Applying it to every value means "unlimited" stops being a special case:
//  it clamps to the ceiling like any other large number.
//
const MaxDropFileMinutes = 546;

const bbsDevField = (value, fallback = '') => {
    const clean = _.isString(value)
        ? value.replace(RE_BBSDEV_UNPRINTABLE, '').trim()
        : '';
    return clean || fallback;
};

module.exports = class DropFile {
    constructor(
        client,
        {
            fileType = 'DORINFO',
            baseDir = Config().paths.dropFiles,
            commType = 'local',
            commParams = '',
            encoding = 'cp437',
        } = {}
    ) {
        this.client = client;
        this.fileType = fileType.toUpperCase();
        this.baseDir = baseDir;
        //  What the *door* is handed, which is not ENiGMA's |io| type: Door
        //  accepts only stdio and socket. BBSDEV.DRP names more mechanisms
        //  than the legacy formats can, and gives some of them a parameter.
        const comm = DropFile.normalizeComm(this.fileType, commType, commParams);
        this.commType = comm.commType;
        this.commParams = comm.commParams;
        //  set when the channel cannot be named; createFile refuses rather
        //  than writing a line 2 the door will act on
        this.commError = comm.commError;
        //
        //  Line 12 states the character set of the door's terminal data, and
        //  Door decodes that data with the door's own |encoding| rather than
        //  the caller's terminal encoding (door.js:58). Sourcing the field
        //  from anything else makes the file describe bytes nobody produces.
        //
        this.doorEncoding = encoding || 'cp437';
    }

    static get ValidCommTypes() {
        return Object.keys(DropFile.CommTypes.DORINFO);
    }

    //
    //  What each format can say about the channel the door is handed, and --
    //  for BBSDEV.DRP alone -- what line 3 must carry with it. Parameters are
    //  validated against that format's ABNF; 255 is the FOSSIL port FSC-0015
    //  reserves.
    //
    static get CommTypes() {
        const uint = /^(?:0|[1-9][0-9]*)$/;
        const none = params => '' === params;
        return {
            DORINFO: { local: none, serial: none, socket: none },
            BBSDEV: {
                local: none,
                stdio: none,
                //
                //  'socket' is absent on purpose. The format's socket is a
                //  descriptor the door inherits, carrying the native socket
                //  value on line 3; ENiGMA's |io: socket| stands up a
                //  listener the door dials instead (door.js:76), and it has
                //  no descriptor to pass on. Any value written here would
                //  name an fd the door never received.
                //
                serial: params => uint.test(params),
                winserial: params => uint.test(params),
                uart: params => /^[0-9A-F]{4},(?:[0-9]|1[0-5])$/.test(params),
                fossil: params =>
                    /^[0-9]{1,3}$/.test(params) && parseInt(params, 10) < 255,
            },
        };
    }

    static commTypesFor(fileType) {
        return 'BBSDEV' === String(fileType).toUpperCase()
            ? DropFile.CommTypes.BBSDEV
            : DropFile.CommTypes.DORINFO;
    }

    static validCommTypes(fileType) {
        return Object.keys(DropFile.commTypesFor(fileType));
    }

    //  a value from HJSON arrives as a number when it is written as one
    static commParamsText(commParams) {
        if (_.isFinite(commParams)) {
            return commParams.toString();
        }
        return _.isString(commParams) ? commParams.trim() : '';
    }

    static isValidCommParams(commType, commParams, fileType = 'BBSDEV') {
        const valid = DropFile.commTypesFor(fileType)[commType];
        return valid ? valid(DropFile.commParamsText(commParams)) : false;
    }

    //
    //  The legacy formats coerce anything unrecognized to 'local' -- the one
    //  mode that asks nothing of us. BBSDEV.DRP gets no such coercion: its
    //  'local' claims the door uses its current local console, so a channel
    //  we cannot name sets |commError| and the file is refused instead. See
    //  website/src/content/docs/doors/scripts-and-binaries.md, BBSDEV.DRP.
    //
    static normalizeComm(fileType, commType, commParams) {
        commType = _.isString(commType) ? commType.toLowerCase() : '';
        const known = DropFile.validCommTypes(fileType).includes(commType);

        if ('BBSDEV' !== String(fileType).toUpperCase()) {
            return { commType: known ? commType : 'local', commParams: '' };
        }

        commParams = DropFile.commParamsText(commParams);

        if ('socket' === commType) {
            return {
                commType,
                commParams,
                commError:
                    'BBSDEV.DRP has no token for a socket the door dials; a bridge ' +
                    'should say what it really hands the door -- "uart" with the I/O ' +
                    'base and IRQ, or "fossil" with the port',
            };
        }

        if (!known) {
            return {
                commType,
                commParams,
                commError: `"${commType}" is not a BBSDEV.DRP communications type`,
            };
        }

        if (!DropFile.isValidCommParams(commType, commParams)) {
            return {
                commType,
                commParams,
                commError: `a "${commType}" door needs a "commParams" naming its channel, and "${commParams}" is not one`,
            };
        }

        return { commType, commParams };
    }

    static dropFileDirectory(baseDir, client) {
        return paths.join(baseDir, 'node' + client.node);
    }

    get fullPath() {
        return paths.join(
            DropFile.dropFileDirectory(this.baseDir, this.client),
            this.fileName
        );
    }

    get fileName() {
        return {
            DOOR: 'DOOR.SYS', //  GAP BBS, many others
            DOOR32: 'door32.sys', //  Mystic, EleBBS, Syncronet, Maximus, Telegard, AdeptXBBS (lowercase name as per spec)
            CALLINFO: 'CALLINFO.BBS', //  Citadel?
            DORINFO: this.getDoorInfoFileName(), //  RBBS, RemoteAccess, QBBS, ...
            CHAIN: 'CHAIN.TXT', //  WWIV
            CURRUSER: 'CURRUSER.BBS', //  RyBBS
            SFDOORS: 'SFDOORS.DAT', //  Spitfire
            PCBOARD: 'PCBOARD.SYS', //  PCBoard
            TRIBBS: 'TRIBBS.SYS', //  TriBBS
            USERINFO: 'USERINFO.DAT', //  Wildcat! 3.0+
            JUMPER: 'JUMPER.DAT', //  2AM BBS
            SXDOOR: 'SXDOOR.' + _.pad(this.client.node.toString(), 3, '0'), //  System/X, dESiRE
            INFO: 'INFO.BBS', //  Phoenix BBS
            BBSDEV: 'BBSDEV.DRP', //  https://github.com/RealDeuce/bbsdev.drp
        }[this.fileType];
    }

    //  DOOR.SYS line 1: "Comm Port - COM0: = LOCAL MODE"
    get doorSysCommPort() {
        return 'local' === this.commType ? 'COM0:' : 'COM1:';
    }

    //  DORINFO line 4: the serial port, or 0 when the caller is on the console
    get dorInfoCommPort() {
        return 'local' === this.commType ? '0' : 'COM1';
    }

    isSupported() {
        return this.getHandler() ? true : false;
    }

    getHandler() {
        return {
            DOOR: this.getDoorSysBuffer,
            DOOR32: this.getDoor32Buffer,
            DORINFO: this.getDoorInfoDefBuffer,
            BBSDEV: this.getBbsDevBuffer,
        }[this.fileType];
    }

    getContents() {
        const handler = this.getHandler().bind(this);
        return handler();
    }

    getDoorInfoFileName() {
        let x;
        const node = this.client.node;
        if (10 === node) {
            x = 0;
        } else if (node < 10) {
            x = node;
        } else {
            x = String.fromCharCode('a'.charCodeAt(0) + (node - 11));
        }
        return 'DORINFO' + x + '.DEF';
    }

    //
    //  Today's remaining minutes as a legacy drop file may state them.
    //  See MaxDropFileMinutes above; unlimited clamps to the ceiling.
    //
    get timeLeftMinutes() {
        const timeLeft = UserTime.getTimeLeftMinutes(this.client);
        return Math.min(null === timeLeft ? Infinity : timeLeft, MaxDropFileMinutes);
    }

    //  Derived from the clamped minutes, so the two never disagree at the
    //  boundary the way independently clamped values can.
    get timeLeftSeconds() {
        return this.timeLeftMinutes * 60;
    }

    getDoorSysBuffer() {
        const prop = this.client.user.properties;
        const now = moment();
        const secLevel = this.client.user.getLegacySecurityLevel().toString();
        const fullName = this.client.user.getSanitizedName('real');
        const bd = moment(prop[UserProps.Birthdate]).format('MM/DD/YY');

        const upK = Math.floor((parseInt(prop[UserProps.FileUlTotalBytes]) || 0) / 1024);
        const downK = Math.floor(
            (parseInt(prop[UserProps.FileDlTotalBytes]) || 0) / 1024
        );

        const timeOfCall = moment(prop[UserProps.LastLoginTs] || moment()).format(
            'HH:mm'
        );
        const timeOfLastCall = prop[UserProps.PrevLoginTs]
            ? moment(prop[UserProps.PrevLoginTs]).format('HH:mm')
            : '';

        //  :TODO: fix default protocol -- user prop: transfer_protocol
        return iconv.encode(
            [
                this.doorSysCommPort, //  "Comm Port - COM0: = LOCAL MODE"
                '57600', //  "Baud Rate - 300 to 38400" (Note: set as 57600 instead!)
                '8', //  "Parity - 7 or 8"
                this.client.node.toString(), //  "Node Number - 1 to 99"
                '57600', //  "DTE Rate. Actual BPS rate to use. (kg)"
                'Y', //  "Screen Display - Y=On  N=Off             (Default to Y)"
                'Y', //  "Printer Toggle - Y=On  N=Off             (Default to Y)"
                'Y', //  "Page Bell      - Y=On  N=Off             (Default to Y)"
                'Y', //  "Caller Alarm   - Y=On  N=Off             (Default to Y)"
                fullName, //  "User Full Name"
                bbsDevField(prop[UserProps.Location], 'Anywhere'), //  "Calling From"
                '123-456-7890', //  "Home Phone"
                '123-456-7890', //  "Work/Data Phone"
                'NOPE', //  "Password" (Note: this is never given out or even stored plaintext)
                secLevel, //  "Security Level"
                prop[UserProps.LoginCount].toString(), //  "Total Times On"
                now.format('MM/DD/YY'), //  "Last Date Called"
                this.timeLeftSeconds.toString(), //  "Seconds Remaining THIS call (for those that particular)"
                this.timeLeftMinutes.toString(), //  "Minutes Remaining THIS call"
                'GR', //  "Graphics Mode - GR=Graph, NG=Non-Graph, 7E=7,E Caller"
                this.client.term.termHeight.toString(), //  "Page Length"
                'N', //  "User Mode - Y = Expert, N = Novice"
                '1,2,3,4,5,6,7', //  "Conferences/Forums Registered In  (ABCDEFG)"
                '1', //  "Conference Exited To DOOR From    (G)"
                '01/01/99', //  "User Expiration Date              (mm/dd/yy)"
                this.client.user.userId.toString(), //  "User File's Record Number"
                'Z', //  "Default Protocol - X, C, Y, G, I, N, Etc."
                //  :TODO: fix up, down, etc. form user properties
                '0', //  "Total Uploads"
                '0', //  "Total Downloads"
                '0', //  "Daily Download "K" Total"
                '999999', //  "Daily Download Max. "K" Limit"
                bd, //  "Caller's Birthdate"
                'X:\\MAIN\\', //  "Path to the MAIN directory (where User File is)"
                'X:\\GEN\\', //  "Path to the GEN directory"
                StatLog.getSystemStat(SysProps.SysOpUsername), //  "Sysop's Name (name BBS refers to Sysop as)"
                this.client.user.getSanitizedName(), //  "Alias name"
                '00:05', //  "Event time                        (hh:mm)" (note: wat?)
                'Y', //  "If its an error correcting connection (Y/N)"
                'Y', //  "ANSI supported & caller using NG mode (Y/N)"
                'Y', //  "Use Record Locking                    (Y/N)"
                '7', //  "BBS Default Color (Standard IBM color code, ie, 1-15)"
                //
                //  The GAP spec has doors *read this back*, so it cannot
                //  claim a balance that does not exist: ENiGMA has no time
                //  bank, and 0 is the truth until it does.
                //
                '0', //  "Time Credits In Minutes (positive/negative)"
                '07/07/90', //  "Last New Files Scan Date          (mm/dd/yy)"
                timeOfCall, //  "Time of This Call"
                timeOfLastCall, //  "Time of Last Call                 (hh:mm)"
                '9999', //  "Maximum daily files available"
                '0', //  "Files d/led so far today"
                upK.toString(), //  "Total "K" Bytes Uploaded"
                downK.toString(), //  "Total "K" Bytes Downloaded"
                prop[UserProps.UserComment] || 'None', //  "User Comment"
                '0', //  "Total Doors Opened"
                '0', //  "Total Messages Left"
            ].join('\r\n') + '\r\n',
            'cp437'
        );
    }

    getDoor32Buffer() {
        //
        //  Resources:
        //  * https://github.com/NuSkooler/ansi-bbs/blob/master/docs/dropfile_formats/door32_sys.txt
        //
        const commType = {
            local: 0,
            serial: 1,
            socket: 2, //  the spec's name for a shared socket is "telnet"
        }[this.commType];

        //
        //  Line 2 is the comm or socket handle. ENiGMA shares a socket
        //  server, not a descriptor, so 'socket' reports -1 and leaves the
        //  pair to bivrost!, which rewrites both lines with the real fd
        //  before the door ever reads them. 'serial' reports 0, which door
        //  libraries take as the first port -- COM1, what our emulators
        //  bridge the user to.
        //
        const commHandle = 'socket' === this.commType ? '-1' : '0';

        return iconv.encode(
            [
                commType.toString(),
                commHandle,
                '115200',
                Config().general.boardName,
                this.client.user.userId.toString(),
                this.client.user.getSanitizedName('real'),
                this.client.user.getSanitizedName(),
                this.client.user.getLegacySecurityLevel().toString(),
                //
                //  Minutes, per the Revision 1 spec, and per Synchronet,
                //  Mystic, Renegade, EleBBS and MBSE. Current WWIV writes
                //  seconds here, directly beneath its own pasted copy of the
                //  spec saying minutes, so a door coded against WWIV may
                //  read this as seconds.
                //
                this.timeLeftMinutes.toString(), //  "Time left, in minutes"
                '1', //  ANSI
                this.client.node.toString(),
            ].join('\r\n') + '\r\n',
            'cp437'
        );
    }

    getDoorInfoDefBuffer() {
        //
        //  Resources:
        //  * https://web.archive.org/web/20160321190038/http://goldfndr.home.mindspring.com/dropfile/dorinfo.htm
        //
        //  Note that usernames are just used for first/last names here
        //
        const opUserName = /[^\s]*/.exec(
            StatLog.getSystemStat(SysProps.SysOpUsername)
        )[0];
        const userName = /[^\s]*/.exec(this.client.user.getSanitizedName())[0];
        const secLevel = this.client.user.getLegacySecurityLevel().toString();
        const location = this.client.user.properties[UserProps.Location];

        return iconv.encode(
            [
                Config().general.boardName, //  "The name of the system."
                opUserName, //  "The sysop's name up to the first space."
                opUserName, //  "The sysop's name following the first space."
                this.dorInfoCommPort, //  "The serial port the modem is connected to, or 0 if logged in on console."
                '57600', //  "The current port (DTE) rate."
                '0', //  "The number "0""
                userName, //  "The current user's name, up to the first space."
                userName, //  "The current user's name, following the first space."
                bbsDevField(location), //  "Where the user lives, or a blank line if unknown."
                '2', //  0=TTY, 1=IBM high-bit chars, 2=ANSI color (RBBS standard; TW2002 requires 2)
                secLevel, //  "The number 5 for problem users, 30 for regular users, 80 for Aides, and 100 for Sysops."
                this.timeLeftMinutes.toString(), //  "The number of minutes left in the current user's account, limited to 546 to keep from overflowing other software."
                '-1', //  "The number "-1" if using an external serial driver or "0" if using internal serial routines."
            ].join('\r\n') + '\r\n',
            'cp437'
        );
    }

    //
    //  BBSDEV.DRP: 19 CRLF-terminated lines of UTF-8 with no byte-order mark.
    //  See https://github.com/RealDeuce/bbsdev.drp for the specification,
    //  its ABNF grammar, and an example of each communications mode.
    //
    //  The door finds this file through the BBSDEV_DRP environment variable
    //  rather than an argument; abracadabra sets it.
    //
    getBbsDevBuffer() {
        const user = this.client.user;
        const term = this.client.term;

        return Buffer.from(
            [
                '1.0', //  format version
                this.commType,
                this.commParams, //  empty for 'local' and 'stdio'
                bbsDevField(user.username, `user${user.userId}`),
                //
                //  Line 5 asks two things of the user key: stable for the
                //  life of the account, and never reassigned to another. A
                //  |userId| is the first but not the second -- user.id is an
                //  INTEGER PRIMARY KEY without AUTOINCREMENT, so it is a
                //  rowid alias and SQLite reuses the largest unused one.
                //  Delete the newest user and the next account created takes
                //  its id, so a door keying saved state on this would hand
                //  the deleted user's data to a new one.
                //
                //  Written as-is deliberately: the alternatives are worse
                //  here. AccountCreated would distinguish a recycled id but
                //  is written only by the new-user flow (nua.js), so an
                //  account made with |oputil user add| -- often the first
                //  sysop -- has none. A key of our own would have to be
                //  generated and persisted on first door launch, which is a
                //  user-table concern rather than a drop file one.
                //
                user.userId.toString(),
                (term.termWidth || 80).toString(),
                (term.termHeight || 25).toString(),
                //
                //  ANSI is asserted rather than asked. term.isANSI() exists
                //  and is false for types in |utf8TermList| such as 'dumb',
                //  but ENiGMA draws every session with ANSI regardless, so
                //  reporting the terminal's opinion would tell the door 'N'
                //  about a session that is about to receive escape sequences.
                //
                'Y',
                //
                //  RIP: whether the terminal draws RIPscrip (#989). The other
                //  formats written here have no RIP field to set: DOOR.SYS
                //  line 20 is GR/NG/7E only, and DOOR32.SYS line 10 stays 1
                //  (ANSI) even though its spec has 3 for RIP -- Synchronet
                //  writes 1, and a door that takes only 1 as ANSI would drop
                //  to plain text.
                //
                emulationOf(term).supports('rip', term) ? 'Y' : 'N',
                term.ctermVersion || '', //  empty unless the caller answered DA as CTerm
                this.bbsDevLogoffTime, //  when the budget runs out; empty if it does not
                bbsDevEncodingName(this.doorEncoding),
                bbsDevLanguage(Config().general.language),
                `ENiGMA½ BBS ${getReleaseVersion()}`,
                bbsDevField(Config().general.boardName, 'ENiGMA½ BBS'),
                bbsDevField(StatLog.getSystemStat(SysProps.SysOpUsername), 'sysop'),
                this.bbsDevAccessLevel,
                this.client.node.toString(),
                'N', //  no separate operator-side display to ask for
            ].join('\r\n') + '\r\n',
            'utf8'
        );
    }

    //
    //  Line 11: when this session must end, as an absolute UTC instant
    //  rather than a duration, so a door that pauses or sleeps cannot
    //  arrive at the wrong answer by counting down.
    //
    //  Omitted entirely when nothing will end it -- the format's own way of
    //  saying there is no deadline, and what Synchronet writes for a sysop.
    //  Unclamped: this is a timestamp, not a 16-bit field.
    //
    get bbsDevLogoffTime() {
        const timeLeft = UserTime.getTimeLeftMinutes(this.client);
        if (null === timeLeft) {
            return '';
        }
        return moment.utc().add(timeLeft, 'minutes').format('YYYY-MM-DDTHH:mm:ss[Z]');
    }

    //
    //  The format's two portable role tokens where they apply, and the same
    //  ordinal the legacy drop files carry otherwise. A door is told a role,
    //  not given one: this file authenticates nothing.
    //
    get bbsDevAccessLevel() {
        const user = this.client.user;
        if (user.isSysOp()) {
            return 'sysop';
        }
        if (user.isGroupMember('sysops')) {
            return 'cosysop';
        }
        return user.getLegacySecurityLevel().toString();
    }

    //
    //  What would make us write a file no consumer may accept. The spec's own
    //  rule is that a door rejects a field it cannot use rather than guessing
    //  around it, so a producer that cannot fill one has nothing honest to
    //  write and says so here instead.
    //
    bbsDevError() {
        if (this.commError) {
            return this.commError;
        }
        if (!bbsDevEncodingName(this.doorEncoding)) {
            return `no IANA character set name is known for the door encoding "${this.doorEncoding}"`;
        }
        const language = Config().general.language;
        if (!bbsDevLanguage(language)) {
            return `"general.language" is not a well-formed BCP 47 tag: "${language}"`;
        }
    }

    createFile(cb) {
        const bbsDevError = 'BBSDEV' === this.fileType ? this.bbsDevError() : null;
        if (bbsDevError) {
            return cb(Errors.MissingConfig(`Cannot write BBSDEV.DRP: ${bbsDevError}`));
        }

        mkdirs(paths.dirname(this.fullPath), err => {
            if (err) {
                return cb(err);
            }
            return fs.writeFile(this.fullPath, this.getContents(), cb);
        });
    }
};
