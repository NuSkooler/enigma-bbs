/* jslint node: true */
'use strict';

//
//  The AreaFix robot for message areas (#752): a linked node subscribes to
//  and unsubscribes from the board's echo areas by NetMail.
//
//  This module is the part that needs no tosser: reading a request, saying
//  which areas a node may ask for, and carrying the commands out on the
//  subscription table (ftn_area_links.js). ftn_bso.js finds the request in a
//  packet, decides whether its sender may be listened to, and sends the
//  answer.
//
//  Closed unless the operator opens it, in three places:
//
//  - a node may send requests when its own nodes{} entry, one for that exact
//    address and not a pattern, has an |areaFixPassword|;
//  - an area is offered when it says |areaFix: true|, or its network does,
//    and it has |relay: true|: without relay a subscriber would get local
//    posts and nothing from the rest of the network;
//  - a node is only ever offered the areas of its own network.
//
//  What a request can do is add and remove the requester's own subscription.
//  The links the operator wrote in |uplinks| are not the robot's to touch.
//
//  A node can also ask for the recent messages of an area it is linked to
//  (%RESCAN). Here that is only read and answered: which areas, and how many
//  messages of each, is handed back for ftn_bso.js to send.
//
//  * FSC-0057, Conference Managers - Specifications For Requests
//    @ http://ftsc.org/docs/fsc-0057.003
//

//  ENiGMA½
const Address = require('./ftn_address.js');
const ftnAreaLinks = require('./ftn_area_links.js');

//  deps
const _ = require('lodash');
const crypto = require('crypto');

//  the names a request is addressed to, lower case
const RobotNames = Object.freeze(['areafix', 'areamgr']);

const DefaultMaxRequestLines = 100;
//  the most messages of one area a rescan sends: 0, so a board answers
//  rescans as not supported until its sysop sets a number
const DefaultRescanMaxMessages = 0;
//  the most messages all the rescans of one request send
const DefaultRescanMaxMessagesPerRequest = 1000;
//  a node is sent rescans at most once in this many minutes
const DefaultRescanMinIntervalMinutes = 120;
const MaxTagLength = 60;
//  what one answer holds: a long %LIST is split over several messages
const ReplyLinesPerMessage = 150;

const CommandTypes = Object.freeze({
    Add: 'add',
    Remove: 'remove',
    List: 'list',
    Query: 'query',
    Help: 'help',
    Rescan: 'rescan',
    Unsupported: 'unsupported', //  a command we know and do not carry out
    Unknown: 'unknown',
});

//  understood, and answered as not supported: see the header of #752
const UnsupportedCommands = Object.freeze([
    'from',
    'pwd',
    'pktpwd',
    'compress',
    'pause',
    'resume',
    'unlinked',
    'avail',
    'info',
    'note',
]);

function isRobotName(name, names = RobotNames) {
    const wanted = String(name || '')
        .trim()
        .toLowerCase();
    return names.map(n => String(n).toLowerCase()).includes(wanted);
}

//  an area tag as a request may name it: one word, no wildcards
function isPlainTag(tag) {
    return (
        tag.length > 0 &&
        tag.length <= MaxTagLength &&
        /^[\x21-\x7e]+$/.test(tag) &&
        !/[*?]/.test(tag)
    );
}

//
//  The commands of a request's text: [{ type, tag, command, raw }].
//
//  One command a line. "+TAG", "%+TAG" and a bare "TAG" add; "-TAG" and
//  "%-TAG" remove; "%LIST", "%QUERY" and "%HELP" ask. "%RESCAN TAG [n]" and
//  FSC-0057's "=TAG,R[=n]" ask for the last messages of an area again, a
//  bare "%RESCAN" for those of the areas this request added, and ",R[=n]"
//  after an add ("+TAG,R=50") for those of that area. A line of "---" ends
//  the commands, so a tear line and what follows it are never read; kludge,
//  origin, SEEN-BY and PATH lines are passed over. At most |maxLines|
//  commands are taken: |tooMany| says the rest was left out.
//
function parseRequest(body, { maxLines = DefaultMaxRequestLines } = {}) {
    const commands = [];
    let tooMany = false;

    for (const rawLine of String(body || '').split(/\r\n|\n|\r/)) {
        const line = rawLine.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ').trim();
        if (/^---/.test(line)) {
            break;
        }
        if (
            0 === line.length ||
            0x01 === rawLine.charCodeAt(0) ||
            /^(\* Origin:|SEEN-BY:|PATH:)/i.test(line)
        ) {
            continue;
        }
        if (commands.length >= maxLines) {
            tooMany = true;
            break;
        }

        const raw = line.slice(0, 80);

        //  FSC-0057: "+TAG,R", "TAG, R=50", "=TAG,R=50". The space after the
        //  comma is allowed, so this is read off the line, not its first word
        const update = RescanSuffix.exec(line);
        if (update) {
            const [, sign, tag, count] = update;
            if ('=' === sign) {
                commands.push(rescanCommand(tag, count, raw));
            } else {
                const add = tagCommand('+', tag, raw);
                if (CommandTypes.Add === add.type) {
                    add.rescan = true;
                    add.count = rescanCount(count);
                }
                commands.push(add);
            }
            continue;
        }

        const words = line.split(/\s+/);
        const word = words[0];

        if (word.startsWith('%')) {
            const rest = word.slice(1);
            if (/^[+-]/.test(rest)) {
                commands.push(tagCommand(rest[0], rest.slice(1), raw));
                continue;
            }
            const name = rest.toLowerCase();
            if ('list' === name || 'query' === name || 'help' === name) {
                commands.push({ type: name, raw });
            } else if ('rescan' === name) {
                //  "%RESCAN", "%RESCAN TAG", "%RESCAN TAG 50", "%RESCAN TAG R=50"
                commands.push(
                    words.length > 1
                        ? rescanCommand(
                              words[1],
                              (/^(?:R=)?(\d+)$/i.exec(words[2] || '') || [])[1],
                              raw
                          )
                        : { type: CommandTypes.Rescan, raw }
                );
            } else if (UnsupportedCommands.includes(name)) {
                commands.push({ type: CommandTypes.Unsupported, command: name, raw });
            } else {
                commands.push({ type: CommandTypes.Unknown, raw });
            }
            continue;
        }

        if (/^[+-]/.test(word)) {
            commands.push(tagCommand(word[0], word.slice(1), raw));
        } else {
            commands.push(tagCommand('+', word, raw));
        }
    }

    return { commands, tooMany };
}

//  "[+|%+|=]TAG,R[=n]": an add, or an update, that asks for a rescan
const RescanSuffix = /^(%\+|[+=])?([^\s,%+=-][^\s,]*)\s*,\s*R(?:\s*=\s*(\d+))?$/i;

//  how many messages a rescan asked for, or undefined when it did not say
function rescanCount(count) {
    const n = parseInt(count, 10);
    return n > 0 ? n : undefined;
}

function rescanCommand(tag, count, raw) {
    if (!isPlainTag(tag)) {
        return { type: CommandTypes.Unknown, raw, wildcard: /[*?]/.test(tag) };
    }
    return { type: CommandTypes.Rescan, tag, count: rescanCount(count), raw };
}

function tagCommand(sign, tag, raw) {
    if (!isPlainTag(tag)) {
        return {
            type: CommandTypes.Unknown,
            raw,
            wildcard: /[*?]/.test(tag),
        };
    }
    return {
        type: '+' === sign ? CommandTypes.Add : CommandTypes.Remove,
        tag,
        raw,
    };
}

//
//  The nodes{} entry written for exactly |address|, or undefined.
//
//  Not the best pattern match, which is how every other node setting is
//  found: an entry such as "21:*" with a password would then let every node
//  of the zone send requests as itself. A request is honoured only for a
//  node the operator named.
//
function exactNodeEntry(nodes, address) {
    const wanted = ftnAreaLinks.canonicalAddress(address);
    if (!wanted || !_.isObject(nodes)) {
        return undefined;
    }
    const key = Object.keys(nodes).find(k => {
        if (/[*?]/.test(k)) {
            return false;
        }
        return ftnAreaLinks.canonicalAddress(k) === wanted;
    });
    return key ? nodes[key] : undefined;
}

//
//  The password of a nodes{} entry, or null. A number is taken as its digits:
//  HJSON reads an unquoted 12345 as one, and the operator meant a password.
//
function passwordOf(entry) {
    let password = entry && entry.areaFixPassword;
    if (_.isFinite(password)) {
        password = String(password);
    }
    return _.isString(password) && password.trim().length > 0 ? password.trim() : null;
}

//  true when some node may send requests: the robot is in use
function isInUse(nodes) {
    return (
        _.isObject(nodes) &&
        Object.keys(nodes).some(
            k =>
                !/[*?]/.test(k) &&
                ftnAreaLinks.canonicalAddress(k) &&
                passwordOf(nodes[k])
        )
    );
}

//
//  Whether |given|, the subject of a request, carries the password of
//  |entry|. The password is the first word of the subject; what follows it
//  is switches of other robots, so a password with a space in it can never
//  match. Compared whole and without regard to case, as FSC-0057 says, and
//  in constant time.
//
function passwordMatches(entry, given) {
    const expected = passwordOf(entry);
    if (!expected) {
        return false;
    }
    const first = String(given || '')
        .trim()
        .split(/\s+/)[0];
    //  the same length first: timingSafeEqual() takes nothing else
    const offered = Buffer.from(first.toLowerCase(), 'utf8');
    const wanted = Buffer.from(expected.toLowerCase(), 'utf8');
    return (
        offered.length > 0 &&
        offered.length === wanted.length &&
        crypto.timingSafeEqual(offered, wanted)
    );
}

//
//  The message areas |networkName| offers to its nodes:
//  [{ tag, localAreaTag, areaConfig }], by FTN tag.
//
function offeredAreas(config, networkName) {
    const wanted = String(networkName || '').toLowerCase();
    const networks = _.get(config, 'messageNetworks.ftn.networks', {});
    const networkKey = Object.keys(networks || {}).find(k => k.toLowerCase() === wanted);
    const networkDefault = true === _.get(networks, [networkKey, 'areaFix']);

    const areas = _.get(config, 'messageNetworks.ftn.areas', {});
    return Object.entries(areas || {})
        .filter(([, areaConfig]) => {
            if (
                !areaConfig ||
                !_.isString(areaConfig.tag) ||
                !_.isString(areaConfig.network) ||
                areaConfig.network.toLowerCase() !== wanted
            ) {
                return false;
            }
            const offered = _.isBoolean(areaConfig.areaFix)
                ? areaConfig.areaFix
                : networkDefault;
            return offered && true === areaConfig.relay;
        })
        .map(([localAreaTag, areaConfig]) => ({
            tag: areaConfig.tag,
            localAreaTag,
            areaConfig,
        }))
        .sort((a, b) => a.tag.toLowerCase().localeCompare(b.tag.toLowerCase()));
}

const HelpLines = [
    'One command a line, the password in the subject:',
    '',
    '  +AREA    or  AREA    subscribe to an area',
    '  -AREA                unsubscribe from an area',
    '  %LIST                the areas you can subscribe to (* = linked)',
    '  %QUERY               the areas you are linked to',
    '  %HELP                this text',
    '  %RESCAN AREA [n]     send the last n messages of an area again',
    '  +AREA,R=n            subscribe, and send its last n messages',
    '',
    'A line of --- ends the commands. Wildcards are not supported.',
];

//
//  Carries out |commands| for the node at |address| of |networkName|.
//
//  Returns { lines, added, removed, refused }: the lines of the answer, the
//  tags subscribed and unsubscribed, and how many commands were not carried
//  out. An area that is not offered and one that does not exist get the
//  same answer: a request is not a way to find out what the board carries.
//  %LIST, %QUERY and %HELP are answered once however often a request asks:
//  a hundred %LIST lines would otherwise be a hundred lists.
//
//  |rescan| is { max, maxPerRequest, refusal }: the most messages of one
//  area that are sent again, the most of all the areas of this request
//  together (0 or left out: no such limit), and, when the node may not have
//  a rescan now, why. Without it, or with |max| 0, a rescan is answered as
//  not supported. The rescans to send come back in |rescans|,
//  [{ tag, count }], each area once: sending them is the caller's. An area
//  that comes when the request has used up |maxPerRequest| is refused, and
//  the one that reaches it gets what is left.
//
function processRequest(
    { config, networkName, address, commands, tooMany, addedBy, rescan },
    { db, msgDb } = {}
) {
    const canonical = ftnAreaLinks.canonicalAddress(address);
    const offered = offeredAreas(config, networkName);
    const byTag = new Map(offered.map(a => [a.tag.toLowerCase(), a]));
    const links = { db, msgDb, config };

    const isConfigured = area =>
        ftnAreaLinks.isConfiguredEchoLink(area.areaConfig, canonical);
    const isSubscribed = area =>
        ftnAreaLinks
            .subscribedAddresses(ftnAreaLinks.Kinds.Echo, networkName, area.tag, db)
            .includes(canonical);

    //  the tag this node is subscribed under, whatever the case it was given
    //  in: for an area that is no longer offered, which |byTag| cannot spell
    const subscribedTag = tag => {
        const wanted = tag.toLowerCase();
        const row = ftnAreaLinks
            .listSubscriptions(
                {
                    kind: ftnAreaLinks.Kinds.Echo,
                    network: networkName,
                    address: canonical,
                },
                db
            )
            .find(s => s.areaTag.toLowerCase() === wanted);
        return row ? row.areaTag : tag;
    };

    const result = { lines: [], added: [], removed: [], rescans: [], refused: 0 };
    const answered = new Set();
    const say = line => result.lines.push(line);
    const refuse = line => {
        result.refused += 1;
        say(line);
    };

    const rescanMax = Math.max(0, parseInt(_.get(rescan, 'max'), 10) || 0);
    const rescanMaxPerRequest = Math.max(
        0,
        parseInt(_.get(rescan, 'maxPerRequest'), 10) || 0
    );
    let rescanGranted = 0; //  messages of the rescans noted so far
    //  the rescan of |area|, which the node is linked to, noted or refused
    const requestRescan = (area, count) => {
        if (0 === rescanMax) {
            return refuse(`${area.tag}: rescans are not supported here`);
        }
        if (_.get(rescan, 'refusal')) {
            return refuse(`${area.tag}: no rescan, ${rescan.refusal}`);
        }
        if (result.rescans.some(r => r.tag === area.tag)) {
            return; //  asked twice: sent once
        }
        let wanted = Math.min(count || rescanMax, rescanMax);
        if (rescanMaxPerRequest > 0) {
            const left = rescanMaxPerRequest - rescanGranted;
            if (left <= 0) {
                return refuse(
                    `${area.tag}: no rescan now, one request is sent ${rescanMaxPerRequest} message(s) at most; ask for this area again later`
                );
            }
            wanted = Math.min(wanted, left);
        }
        rescanGranted += wanted;
        result.rescans.push({ tag: area.tag, count: wanted });
        say(`${area.tag}: up to ${wanted} of its latest message(s) will be sent again`);
    };

    for (const command of commands) {
        if (
            [CommandTypes.List, CommandTypes.Query, CommandTypes.Help].includes(
                command.type
            )
        ) {
            if (answered.has(command.type)) {
                continue;
            }
            answered.add(command.type);
        }

        switch (command.type) {
            case CommandTypes.Add: {
                const area = byTag.get(command.tag.toLowerCase());
                if (!area) {
                    refuse(`${command.tag}: no such area here`);
                } else if (isConfigured(area) || isSubscribed(area)) {
                    say(`${area.tag}: already linked`);
                } else {
                    ftnAreaLinks.addSubscription(
                        {
                            kind: ftnAreaLinks.Kinds.Echo,
                            network: networkName,
                            areaTag: area.tag,
                            address: canonical,
                            addedBy,
                        },
                        links
                    );
                    result.added.push(area.tag);
                    say(`${area.tag}: subscribed`);
                }
                if (area && command.rescan) {
                    requestRescan(area, command.count);
                }
                break;
            }

            case CommandTypes.Rescan: {
                if (!command.tag) {
                    //  FSC-0057: the areas linked in this request
                    const added = result.added
                        .map(tag => byTag.get(tag.toLowerCase()))
                        .filter(Boolean);
                    if (0 === added.length) {
                        refuse(
                            '%RESCAN: no area was subscribed in this request; say which: %RESCAN AREA'
                        );
                    }
                    added.forEach(area => requestRescan(area));
                    break;
                }
                const area = byTag.get(command.tag.toLowerCase());
                if (!area) {
                    refuse(`${command.tag}: no such area here`);
                } else if (!isConfigured(area) && !isSubscribed(area)) {
                    refuse(`${area.tag}: not linked, so nothing to send again`);
                } else {
                    requestRescan(area, command.count);
                }
                break;
            }

            case CommandTypes.Remove: {
                const area = byTag.get(command.tag.toLowerCase());
                if (area && isConfigured(area)) {
                    //  the operator's own link: hpt would call it mandatory
                    refuse(`${area.tag}: linked by the sysop, cannot be changed here`);
                    break;
                }
                //  by the tag as given too: an area that is no longer
                //  offered, or no longer configured, can still be left
                const tag = area ? area.tag : subscribedTag(command.tag);
                const removed = ftnAreaLinks.removeSubscription(
                    {
                        kind: ftnAreaLinks.Kinds.Echo,
                        network: networkName,
                        areaTag: tag,
                        address: canonical,
                    },
                    links
                );
                if (removed.removed) {
                    result.removed.push(tag);
                    say(`${tag}: unsubscribed`);
                } else {
                    refuse(`${tag}: not linked`);
                }
                break;
            }

            case CommandTypes.List:
                say('Areas available to you (* = linked):');
                say('');
                offered.forEach(area =>
                    say(
                        `${isConfigured(area) || isSubscribed(area) ? '*' : ' '} ${area.tag}`
                    )
                );
                say('');
                say(`${offered.length} area(s)`);
                break;

            case CommandTypes.Query: {
                const linked = offered.filter(a => isConfigured(a) || isSubscribed(a));
                say('Areas you are linked to:');
                say('');
                linked.forEach(area => say(`  ${area.tag}`));
                say('');
                say(`${linked.length} area(s)`);
                break;
            }

            case CommandTypes.Help:
                HelpLines.forEach(say);
                break;

            case CommandTypes.Unsupported:
                refuse(`%${command.command.toUpperCase()}: not supported here`);
                break;

            default:
                refuse(
                    command.wildcard
                        ? `${command.raw}: wildcards are not supported`
                        : `${command.raw}: not understood`
                );
        }
    }

    if (tooMany) {
        refuse('The rest of the request was not read: too many lines');
    }
    if (0 === commands.length) {
        say('The request held no commands.');
        say('');
        HelpLines.forEach(say);
    }
    return result;
}

//  |lines| as the texts of one or more messages, each headed with its part
function splitReply(lines, perMessage = ReplyLinesPerMessage) {
    const parts = _.chunk(lines, perMessage);
    if (parts.length <= 1) {
        return [lines.join('\r\n')];
    }
    return parts.map((part, i) =>
        [`(part ${i + 1} of ${parts.length})`, ''].concat(part).join('\r\n')
    );
}

//  true for two addresses that are the same system, points included
function sameAddress(a, b) {
    const ca = ftnAreaLinks.canonicalAddress(a instanceof Address ? a.toString() : a);
    const cb = ftnAreaLinks.canonicalAddress(b instanceof Address ? b.toString() : b);
    return !!ca && ca === cb;
}

module.exports = {
    RobotNames,
    CommandTypes,
    DefaultMaxRequestLines,
    DefaultRescanMaxMessages,
    DefaultRescanMaxMessagesPerRequest,
    DefaultRescanMinIntervalMinutes,
    ReplyLinesPerMessage,

    isRobotName,
    parseRequest,
    exactNodeEntry,
    isInUse,
    passwordMatches,
    offeredAreas,
    processRequest,
    splitReply,
    sameAddress,
};
