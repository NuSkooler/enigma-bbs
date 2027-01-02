'use strict';

//
//  The PING robot (FTS-5001, 5.10 "Robot flags").
//
//  A node that lists PING in the nodelist does two things with a NetMail
//  addressed to "PING":
//
//  * PING: at its final destination, it is answered to its author, "clearly
//    quoting all the original via-lines";
//  * TRACE: when it is only passing through, it goes on unaltered and the
//    author is told it passed.
//
//  What is here needs nothing of the tosser: telling a PING from other mail,
//  the text of the two answers, and the limit on how often one origin address
//  is answered. Finding the message in a packet and sending the answer is in
//  core/scanner_tossers/ftn_bso.js.
//

const iconv = require('iconv-lite');

const RobotName = 'ping';

//  Defaults of scannerTossers.ftn_bso.ping
const DefaultMinIntervalSeconds = 60;
const DefaultMaxAnswers = 10;

//  An answer quotes at most this many Via lines, each cut to this length: a
//  message says what it likes about where it has been
const MaxViaLines = 50;
const MaxViaLineLength = 160;

//  Origin nodes remembered by a limiter at one time. Past that nobody new
//  is answered until one of them has aged out.
const MaxRememberedOrigins = 4096;

const isPingName = name =>
    RobotName ===
    String(name || '')
        .trim()
        .toLowerCase();

//
//  scannerTossers.ftn_bso.ping as it is used: { networks, fromName,
//  minIntervalSeconds, maxAnswers }. |networks| is lower case; the robot is
//  off for a network that is not in it, which with the defaults is every
//  network.
//
function readConfig(config) {
    config = config || {};
    const seconds = Number(config.minIntervalSeconds);
    const maxAnswers = Number(config.maxAnswers);
    return {
        maxAnswers:
            Number.isInteger(maxAnswers) && maxAnswers >= 0
                ? maxAnswers
                : DefaultMaxAnswers,
        networks: (Array.isArray(config.networks) ? config.networks : [])
            .filter(n => 'string' === typeof n && n.trim().length > 0)
            .map(n => n.trim().toLowerCase()),
        fromName: 'string' === typeof config.fromName ? config.fromName.trim() : '',
        minIntervalSeconds:
            Number.isFinite(seconds) && seconds >= 0
                ? seconds
                : DefaultMinIntervalSeconds,
    };
}

const isEnabledFor = (config, networkName) =>
    'string' === typeof networkName &&
    readConfig(config).networks.includes(networkName.toLowerCase());

//
//  The name an answer is from: the configured one, else the sysop's. Never
//  "PING" (FTS-5001: "the sender's name, in either direction, must never be
//  PING"), which is also what would make the robot at the other end answer.
//
function answerFromName(config, sysOpName) {
    for (const name of [readConfig(config).fromName, sysOpName, 'SysOp']) {
        const clean = String(name || '')
            .replace(/[\x00-\x1f\x7f]+/g, ' ')
            .trim()
            .slice(0, 35);
        if (clean.length > 0 && !isPingName(clean)) {
            return clean;
        }
    }
    return 'SysOp';
}

//  One line of text out of something a message carried: no control
//  characters, so that nothing of it is a kludge or a line of its own
const oneLine = (text, maxLength) =>
    String(text === undefined || text === null ? '' : text)
        .replace(/[\x00-\x1f\x7f]+/g, ' ')
        .trim()
        .slice(0, maxLength);

//
//  The Via lines of a message (meta.FtnKludge.Via: one string, or a list) as
//  lines of plain text, in the order they were added.
//
function viaLinesOf(via) {
    const lines = (Array.isArray(via) ? via : via ? [via] : [])
        .map(line => oneLine(line, MaxViaLineLength))
        .filter(line => line.length > 0);
    return {
        lines: lines.slice(0, MaxViaLines),
        left: Math.max(0, lines.length - MaxViaLines),
    };
}

function viaSection(via) {
    const { lines, left } = viaLinesOf(via);
    if (0 === lines.length) {
        return ['It arrived with no Via lines.'];
    }
    const out = ['The Via lines it arrived with:', ''].concat(
        lines.map(line => `  Via ${line}`)
    );
    if (left > 0) {
        out.push(`  (and ${left} more)`);
    }
    return out;
}

const details = info =>
    [
        ['Received', info.received],
        ['Date', info.dateField],
        ['MSGID', info.msgId],
        ['Subject', info.subject],
    ]
        .map(([label, value]) => [label, oneLine(value, 72)])
        .filter(([, value]) => value.length > 0)
        .map(([label, value]) => `  ${`${label}:`.padEnd(12)}${value}`);

//
//  The text of a PING answer. |info|: { localAddress, boardName, received,
//  dateField, msgId, subject, via }, everything but |via| a string.
//
function pingReplyLines(info) {
    const board = oneLine(info.boardName, 60);
    return [
        `Your PING reached its destination, ${oneLine(info.localAddress, 40)}${
            board ? ` (${board})` : ''
        }.`,
        '',
    ]
        .concat(details(info))
        .concat([''])
        .concat(viaSection(info.via));
}

//
//  The text of a TRACE notice: the same, with where the message was for and
//  the node it was handed to.
//
function traceReplyLines(info) {
    const board = oneLine(info.boardName, 60);
    return [
        `Your PING to ${oneLine(info.destAddress, 40)} passed through ${oneLine(
            info.localAddress,
            40
        )}${board ? ` (${board})` : ''}`,
        `and was sent on to ${oneLine(info.routeAddress, 40)}.`,
        '',
    ]
        .concat(details(info))
        .concat([''])
        .concat(viaSection(info.via));
}

//
//  The subject of a message as its author wrote it. The fields of a packed
//  message are read as CP437 whatever the message is in; for one whose CHRS
//  kludge (|chrs|) says UTF-8 that is put right here, when the bytes are
//  UTF-8 after all.
//
function subjectAsWritten(subject, chrs) {
    const text = String(subject === undefined || subject === null ? '' : subject);
    const declared = String(Array.isArray(chrs) ? chrs[0] : chrs || '')
        .trim()
        .split(/\s+/)[0]
        .toUpperCase();
    if ('UTF-8' !== declared && 'UTF8' !== declared) {
        return text;
    }
    try {
        const bytes = iconv.encode(text, 'cp437');
        const decoded = bytes.toString('utf8');
        return decoded.includes('\ufffd') || !Buffer.from(decoded, 'utf8').equals(bytes)
            ? text
            : decoded;
    } catch (e) {
        return text;
    }
}

//
//  Is |address| one an answer can be written to? A message says what it
//  likes about where it is from: zone, net and node must be the numbers an
//  address can hold, and so must the point.
//
function isAnswerableAddress(address) {
    const inRange = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
    if (!address) {
        return false;
    }
    const point =
        undefined === address.point || null === address.point ? 0 : address.point;
    return (
        inRange(address.zone, 1, 32767) &&
        inRange(address.net, 0, 65535) &&
        inRange(address.node, 0, 65535) &&
        inRange(point, 0, 32767)
    );
}

//
//  What the limit counts an address as: its node. Not the point, since all
//  the points of a node are that node's to receive, and not the domain,
//  which is only a way to write the same address differently.
//
const limiterKeyOf = address => `${address.zone}:${address.net}/${address.node}`;

//  "Re: " in front of the subject, once, within the 71 characters of the field
function replySubject(prefix, subject) {
    const clean = oneLine(subject, 71);
    return `${prefix}: ${clean.length > 0 ? clean : '(no subject)'}`.slice(0, 71);
}

//
//  At most one answer for a node every |minIntervalSeconds|, and at most
//  |maxAnswers| answers to everybody together in that time. The answer goes
//  to the address the message says it is from, which nothing proves: without
//  a limit, whoever can get mail to us could have the board write to third
//  parties as often as they like, and with only a limit per node, to as many
//  of them as they can name.
//
//  refusal(key, seconds, maxAnswers, now) says why |key| (limiterKeyOf())
//  may not be answered now, or undefined when it may; charge() counts an
//  answer once it has been sent. 0 seconds: no limit of either kind.
//  0 answers: no limit on the total.
//
class AnswerLimiter {
    constructor(maxOrigins = MaxRememberedOrigins) {
        this.maxOrigins = maxOrigins;
        this.last = new Map(); //  node -> when it was last answered, ms
        this.sent = []; //  when each answer of the last window was sent, ms
    }

    static windowMs(minIntervalSeconds) {
        return Math.max(0, Number(minIntervalSeconds) || 0) * 1000;
    }

    //  forget what is older than the window, or from a clock that went back
    prune(windowMs, now) {
        const old = when => now - when >= windowMs || now < when;
        this.sent = this.sent.filter(when => !old(when));
        if (this.last.size >= this.maxOrigins) {
            for (const [k, when] of this.last) {
                if (old(when)) {
                    this.last.delete(k);
                }
            }
        }
    }

    refusal(key, minIntervalSeconds, maxAnswers, now = Date.now()) {
        const windowMs = AnswerLimiter.windowMs(minIntervalSeconds);
        if (0 === windowMs) {
            return undefined;
        }
        this.prune(windowMs, now);

        key = String(key).toLowerCase();
        const last = this.last.get(key);
        if (undefined !== last && now - last < windowMs && now >= last) {
            return `${key} was answered less than ${minIntervalSeconds} second(s) ago`;
        }

        if (maxAnswers > 0 && this.sent.length >= maxAnswers) {
            return `${maxAnswers} answer(s) were sent in the last ${minIntervalSeconds} second(s)`;
        }

        if (undefined === last && this.last.size >= this.maxOrigins) {
            return `${this.maxOrigins} nodes were answered in the last ${minIntervalSeconds} second(s)`;
        }

        return undefined;
    }

    charge(key, minIntervalSeconds, now = Date.now()) {
        if (0 === AnswerLimiter.windowMs(minIntervalSeconds)) {
            return;
        }
        this.last.set(String(key).toLowerCase(), now);
        this.sent.push(now);
    }
}

module.exports = {
    RobotName,
    DefaultMinIntervalSeconds,
    DefaultMaxAnswers,
    MaxViaLines,
    MaxViaLineLength,
    MaxRememberedOrigins,
    isPingName,
    oneLine,
    readConfig,
    isEnabledFor,
    answerFromName,
    viaLinesOf,
    pingReplyLines,
    traceReplyLines,
    replySubject,
    subjectAsWritten,
    isAnswerableAddress,
    limiterKeyOf,
    AnswerLimiter,
};
