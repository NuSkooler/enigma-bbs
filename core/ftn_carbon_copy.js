/* jslint node: true */
'use strict';

//
//  Carbon copy of FTN NetMail (#1483).
//
//  A rule of messageNetworks.ftn.netMail.carbonCopy says: when NetMail is
//  delivered to this local user, send a copy to this address, a point the
//  user reads mail on for one.
//
//  What is here needs nothing of the tosser: reading the rules, deciding
//  whether a message is copied, and re-addressing the packed message. The
//  tosser (core/scanner_tossers/ftn_bso.js) finds where the copy goes and
//  writes it to the outbound.
//

const Address = require('./ftn_address.js');

//
//  Robots whose NetMail is not copied unless a rule says otherwise with a
//  |skipFrom| of its own: most of it is noise on a point, and some of it
//  carries a password.
//
const DefaultSkipFrom = ['AreaFix', 'AreaMgr', 'FileFix', 'AllFix'];

//  FTS-0001 packed message: type, origNode, destNode, origNet, destNet,
//  attribute, cost (two bytes each), DateTime (20 bytes), then the three
//  NUL-terminated strings toUserName, fromUserName and subject, then the text
const DEST_NODE_OFFSET = 4;
const DEST_NET_OFFSET = 8;
const FIXED_HEADER_SIZE = 34;

const isNonEmptyString = v => 'string' === typeof v && v.trim().length > 0;

const point = addr => Number(addr.point) || 0;

//  zone, net, node and point; the domain is not compared
function sameAddress(a, b) {
    return (
        !!a &&
        !!b &&
        a.zone === b.zone &&
        a.net === b.net &&
        a.node === b.node &&
        point(a) === point(b)
    );
}

//
//  The rules of |config| (messageNetworks.ftn.netMail.carbonCopy) that can
//  be read, and what is wrong with the others.
//
//  Returns { rules: [ { index, to, network, copyTo, skipFrom } ], problems:
//  [ { index, reason } ] } where |to| and |skipFrom| are lower case, |copyTo|
//  is an Address and |network| is undefined when the rule names none.
//
function readRules(config) {
    const rules = [];
    const problems = [];

    if (undefined === config || null === config) {
        return { rules, problems };
    }

    if (!Array.isArray(config)) {
        problems.push({ index: -1, reason: 'it is not a list of rules' });
        return { rules, problems };
    }

    config.forEach((entry, index) => {
        const refuse = reason => problems.push({ index, reason });

        if (null === entry || 'object' !== typeof entry || Array.isArray(entry)) {
            return refuse('it is not a block with "to" and "copyTo"');
        }

        if (!isNonEmptyString(entry.to)) {
            return refuse('"to" is missing: the user whose NetMail is copied');
        }

        if (!isNonEmptyString(entry.copyTo)) {
            return refuse('"copyTo" is missing: the address the copy is sent to');
        }

        const copyTo = Address.fromString(entry.copyTo.trim());
        if (
            !copyTo ||
            !copyTo.isValid() ||
            ![copyTo.zone, copyTo.net, copyTo.node].every(Number.isInteger)
        ) {
            return refuse(`"copyTo" is not a full FTN address: "${entry.copyTo}"`);
        }

        if (undefined !== entry.network && !isNonEmptyString(entry.network)) {
            return refuse('"network" is not the name of a network');
        }

        let skipFrom = DefaultSkipFrom;
        if (undefined !== entry.skipFrom) {
            if (
                !Array.isArray(entry.skipFrom) ||
                !entry.skipFrom.every(name => 'string' === typeof name)
            ) {
                return refuse('"skipFrom" is not a list of names');
            }
            skipFrom = entry.skipFrom;
        }

        rules.push({
            index,
            to: entry.to.trim().toLowerCase(),
            network: isNonEmptyString(entry.network) ? entry.network.trim() : undefined,
            copyTo,
            skipFrom: skipFrom.map(name => name.trim().toLowerCase()).filter(Boolean),
        });
    });

    return { rules, problems };
}

//
//  Is the NetMail |info| is about one |rule| is for? |info|:
//
//      toUserName      the local user it was delivered to
//      networkName     the network of the address of ours it was written to
//
function ruleMatches(rule, info) {
    if (
        String(info.toUserName || '')
            .trim()
            .toLowerCase() !== rule.to
    ) {
        return false;
    }
    return (
        !rule.network ||
        String(info.networkName || '').toLowerCase() === rule.network.toLowerCase()
    );
}

//
//  Why a NetMail that |rule| is for gets no copy, or undefined when it gets
//  one. |info|:
//
//      fromUserName    the name of its author
//      from            where it says it is from (Address), if it says
//      sender          the node that sent the packet (Address)
//      localAddresses  the addresses of this system (Address[])
//      viaAddresses    the addresses of its Via lines (Address[])
//
//  A copy sent for mail that comes from where the copy goes, or from this
//  system, would be the start of a loop; a message with this system's Via
//  line has been here before, and is a copy coming back.
//
function skipReason(rule, info) {
    const fromName = String(info.fromUserName || '')
        .trim()
        .toLowerCase();
    if (rule.skipFrom.includes(fromName)) {
        return 'its author is in skipFrom';
    }

    const locals = info.localAddresses || [];

    if (info.from) {
        if (sameAddress(info.from, rule.copyTo)) {
            return 'it is from the address the copy would go to';
        }
        if (locals.some(la => sameAddress(la, info.from))) {
            return 'it is from this system';
        }
    }

    if (info.sender && sameAddress(info.sender, rule.copyTo)) {
        return 'it was sent by the node the copy would go to';
    }

    if ((info.viaAddresses || []).some(va => locals.some(la => sameAddress(la, va)))) {
        return 'it has already been through this system';
    }

    return undefined;
}

//  The addresses the Via lines |via| (a string, or a list of them) begin with
function viaAddressesOf(via) {
    const lines = Array.isArray(via) ? via : via ? [via] : [];
    return lines
        .map(line => Address.fromString(String(line).trim().split(/\s+/)[0]))
        .filter(Boolean);
}

//
//  |packedMessage|, a NetMail as it arrived (FTS-0001 packed message without
//  the NUL that ends it), addressed to |copyTo| instead: a copy in which
//  only this is changed:
//
//  * destNode and destNet of the header
//  * the destination of the INTL line; where it is from stays as it is
//  * the TOPT line: the point of |copyTo|, or none
//
//  Only the kludge lines the text begins with are looked at, and nothing is
//  decoded: the rest is the author's, byte for byte.
//
//  Returns { buffer } or { error }: a message without an INTL line does not
//  say where it is from in a way a copy could keep.
//
function readdressPackedMessage(packedMessage, copyTo) {
    if (!Buffer.isBuffer(packedMessage) || packedMessage.length < FIXED_HEADER_SIZE) {
        return { error: 'the packed message is not at hand' };
    }

    //  the text begins after the third NUL
    let bodyOffset = FIXED_HEADER_SIZE;
    for (let i = 0; i < 3; ++i) {
        const nul = packedMessage.indexOf(0x00, bodyOffset);
        if (-1 === nul) {
            return { error: 'the header of the packed message cannot be read' };
        }
        bodyOffset = nul + 1;
    }

    //  latin1: one character for each byte, whatever the character set is
    const body = packedMessage.toString('latin1', bodyOffset);

    const kept = [];
    let intlSeen = false;
    let offset = 0;

    while (offset < body.length && '\x01' === body[offset]) {
        let end = body.indexOf('\r', offset);
        end = -1 === end ? body.length : end + 1;
        if ('\n' === body[end]) {
            end += 1;
        }
        const line = body.slice(offset, end);
        const ending = line.slice(line.replace(/[\r\n]+$/, '').length) || '\r';
        offset = end;

        if (/^\x01INTL /i.test(line)) {
            if (intlSeen) {
                kept.push(line);
                continue;
            }
            const parts = line.replace(/[\r\n]+$/, '').split(/ +/);
            if (parts.length < 3) {
                return { error: 'its INTL line cannot be read' };
            }
            intlSeen = true;
            kept.push(
                `\x01INTL ${copyTo.zone}:${copyTo.net}/${copyTo.node} ${parts
                    .slice(2)
                    .join(' ')}${ending}`
            );
            if (point(copyTo) > 0) {
                kept.push(`\x01TOPT ${point(copyTo)}\r`);
            }
            continue;
        }

        if (/^\x01TOPT( |\r|\n|$)/i.test(line)) {
            continue; //  the point it was for, not the one the copy is for
        }

        kept.push(line);
    }

    if (!intlSeen) {
        return { error: 'it has no INTL line' };
    }

    const buffer = Buffer.concat([
        packedMessage.subarray(0, bodyOffset),
        Buffer.from(kept.join('') + body.slice(offset), 'latin1'),
    ]);
    buffer.writeUInt16LE(copyTo.node & 0xffff, DEST_NODE_OFFSET);
    buffer.writeUInt16LE(copyTo.net & 0xffff, DEST_NET_OFFSET);

    return { buffer };
}

exports.DefaultSkipFrom = DefaultSkipFrom;
exports.sameAddress = sameAddress;
exports.readRules = readRules;
exports.ruleMatches = ruleMatches;
exports.skipReason = skipReason;
exports.viaAddressesOf = viaAddressesOf;
exports.readdressPackedMessage = readdressPackedMessage;
