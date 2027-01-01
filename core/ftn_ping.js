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

const RobotName = 'ping';

//  Defaults of scannerTossers.ftn_bso.ping
const DefaultMinIntervalSeconds = 60;

//  An answer quotes at most this many Via lines, each cut to this length: a
//  message says what it likes about where it has been
const MaxViaLines = 50;
const MaxViaLineLength = 160;

//  Origin addresses remembered by a limiter at one time. Past that nobody
//  new is answered until one of them has aged out.
const MaxRememberedOrigins = 4096;

const isPingName = name =>
    RobotName ===
    String(name || '')
        .trim()
        .toLowerCase();

//
//  scannerTossers.ftn_bso.ping as it is used: { networks, fromName,
//  minIntervalSeconds }. |networks| is lower case; the robot is off for a
//  network that is not in it, which with the defaults is every network.
//
function readConfig(config) {
    config = config || {};
    const seconds = Number(config.minIntervalSeconds);
    return {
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

//  "Re: " in front of the subject, once, within the 71 characters of the field
function replySubject(prefix, subject) {
    const clean = oneLine(subject, 71);
    return `${prefix}: ${clean.length > 0 ? clean : '(no subject)'}`.slice(0, 71);
}

//
//  At most one answer for an origin address every |minIntervalSeconds|. The
//  answer goes to the address the message says it is from, which nothing
//  proves: without a limit, whoever can get mail to us could have the board
//  write to a third party as often as they like.
//
//  take(address, seconds, now) says whether that address may be answered
//  now, and if so counts it. 0 seconds: no limit.
//
class AnswerLimiter {
    constructor(maxOrigins = MaxRememberedOrigins) {
        this.maxOrigins = maxOrigins;
        this.last = new Map(); //  address -> when it was last answered, ms
    }

    take(address, minIntervalSeconds, now = Date.now()) {
        const windowMs = Math.max(0, Number(minIntervalSeconds) || 0) * 1000;
        if (0 === windowMs) {
            return true;
        }

        const key = String(address).toLowerCase();
        const last = this.last.get(key);
        if (undefined !== last && now - last < windowMs && now >= last) {
            return false;
        }

        if (undefined === last && this.last.size >= this.maxOrigins) {
            for (const [k, when] of this.last) {
                if (now - when >= windowMs || now < when) {
                    this.last.delete(k);
                }
            }
            if (this.last.size >= this.maxOrigins) {
                return false;
            }
        }

        this.last.set(key, now);
        return true;
    }
}

module.exports = {
    RobotName,
    DefaultMinIntervalSeconds,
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
    AnswerLimiter,
};
