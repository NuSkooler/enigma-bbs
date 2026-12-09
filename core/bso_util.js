/* jslint node: true */
'use strict';

const Address = require('./ftn_address.js');
const { parseFlowLine } = require('./bso_flow.js');

//  deps
const _ = require('lodash');
const paths = require('path');

//
//  Shared BSO (Binkley Style Outbound) spool path resolution.
//
//  Two subsystems read and write the same outbound spool:
//
//    * core/scanner_tossers/ftn_bso.js — the writer; scans message areas and
//      drops .pkt/bundle files plus flow file references into the spool.
//    * core/binkp/bso_spool.js         — the reader; the native BinkP mailer's
//      filesystem adapter, which finds those files and ships them.
//
//  They must agree, byte for byte, on the directory a given (network, zone)
//  pair maps to. They previously each carried their own implementation and
//  drifted apart (see issue #719): with two or more networks configured and no
//  explicit |defaultNetwork|, the writer treated *every* network as non-default
//  while the reader always treated the first-listed one as default. Outbound
//  mail for that network was written to one directory and looked for in
//  another, so it silently never shipped.
//
//  Everything here is pure and takes its configuration by argument so both
//  callers - and tests - can drive it without a live Config(). Nothing in this
//  module logs; see validateOutboundConfig() for the diagnostics surface.
//

//
//  BSO outbound directory naming, for reference:
//
//    <paths.outbound>/outbound/          default network, its default zone
//    <paths.outbound>/outbound.<zzz>/    default network, other zone <zzz> (3 hex)
//    <paths.outbound>/<network>/         non-default network, its default zone
//    <paths.outbound>/<network>.<zzz>/   non-default network, other zone
//
//  Directory components are always lowercased: the network name is a config
//  key chosen by the sysop and may be mixed case (e.g. "fsxNet"), but the
//  on-disk name must be stable across both subsystems on case-sensitive
//  filesystems.
//
const DEFAULT_NETWORK_DIR_NAME = 'outbound';

function networkNames(networks) {
    return networks && 'object' === typeof networks ? Object.keys(networks) : [];
}

//
//  Canonical (as-configured) key for |networkName| within |networks|, matched
//  case-insensitively. Returns undefined when there is no such network.
//
function canonicalNetworkName(networks, networkName) {
    if (!networkName) {
        return undefined;
    }
    const wanted = String(networkName).toLowerCase();
    return networkNames(networks).find(k => k.toLowerCase() === wanted);
}

//
//  Which network owns the bare "outbound" directory?
//
//    |defaultNetwork| unset (undefined)   -> the first network listed
//    |defaultNetwork| a network name      -> that network (case-insensitive)
//    |defaultNetwork| null / false / ''   -> none; every network gets its own
//                                            subdirectory
//
//  A |defaultNetwork| naming a network that isn't configured falls back to the
//  documented default (first listed) rather than quietly leaving the system
//  with no default at all; validateOutboundConfig() reports the typo.
//
//  Returns the canonical config key, or undefined when there is no default
//  network (explicitly disabled, or no networks configured).
//
function resolveDefaultNetworkName(networks, defaultNetwork) {
    const names = networkNames(networks);
    if (0 === names.length) {
        return undefined;
    }

    if (undefined === defaultNetwork) {
        return names[0];
    }

    //  explicitly disabled
    if (!defaultNetwork) {
        return undefined;
    }

    return canonicalNetworkName(networks, defaultNetwork) || names[0];
}

//
//  Default zone for |networkName|: an explicit |defaultZone|, else the zone of
//  the network's |localAddress|. Returns undefined when neither is usable --
//  callers must not assume a zone in that case.
//
function resolveNetworkDefaultZone(networks, networkName) {
    const key = canonicalNetworkName(networks, networkName);
    if (undefined === key) {
        return undefined;
    }

    const networkConfig = networks[key] || {};
    if ('number' === typeof networkConfig.defaultZone) {
        return networkConfig.defaultZone;
    }

    if (networkConfig.localAddress) {
        const addr = Address.fromString(networkConfig.localAddress);
        if (addr && 'number' === typeof addr.zone) {
            return addr.zone;
        }
    }

    return undefined;
}

//
//  Which of our networks should originate mail to a node in |zone|.
//
//  Zone is what identifies a network in practice, and it already decides which
//  outbound directory a packet lands in (see outboundDirName below). Sending
//  from the wrong network's localAddress while filing under that network's
//  directory would be incoherent, so both answers come from here.
//
//  Returns { name, candidates }: |candidates| is every network claiming the
//  zone, and |name| the one to use -- undefined when no network claims it.
//  More than one can, and there is no way to tell them apart from the zone
//  alone; the tie goes to |defaultNetwork|, which is the same network that
//  owns the bare "outbound" directory, so the from-address and the spool path
//  stay consistent. Callers with better information (a node's own |network|
//  key) should not be asking in the first place.
//
function resolveNetworkNameForZone(networks, defaultNetwork, zone) {
    const candidates = networkNames(networks).filter(
        name => resolveNetworkDefaultZone(networks, name) === zone
    );

    if (candidates.length < 2) {
        return { name: candidates[0], candidates };
    }

    const preferred = resolveDefaultNetworkName(networks, defaultNetwork);
    return {
        name: preferred && candidates.includes(preferred) ? preferred : candidates[0],
        candidates,
    };
}

//
//  Which of our AKAs should sign traffic to |addr|?
//
//  A system with several addresses has to present the right one per link.
//  resolveNetworkNameForZone() above answers a coarser question -- "which
//  network owns this zone?" -- and is the right tool when the *directory* is
//  what is being decided, since a zone maps to exactly one outbound
//  subdirectory. It is the wrong tool for choosing a From line, because it
//  takes one answer for a whole area: TIC forwarding picked the network from
//  the *first* downlink's zone and then signed every downlink with it, so an
//  echo carried to a Fidonet link and an fsxNet link announced both under
//  whichever address happened to come first (#757).
//
//  The rule is Synchronet tickit's AKA distance matching, which is also what
//  htick does per link with |downlink->ourAka|:
//
//    0   same zone and same net   -- we are a neighbour in their own net
//    1   same zone                -- same network, a different net
//    2   neither                  -- a last resort, and usually a
//                                    misconfiguration rather than a choice
//
//  Ties -- candidates at the same distance -- go to |defaultNetwork| and then
//  to configuration order, which is how resolveNetworkNameForZone() breaks its
//  own ties. The two functions still answer differently, and are meant to:
//  distance resolves on *net* before any tie-break is reached, so for networks
//  { neta: 1:100/1, netb: 1:200/1 } and a downlink 1:200/5 this picks netb
//  while resolveNetworkNameForZone(1) picks neta. That is the point -- this one
//  chooses an identity per link, and that one names the single canonical
//  directory for a zone. Only the latter may decide where a file is filed; see
//  canonicalNetworkNameForAddress().
//
//  Returns { name, address, distance, candidates }, or an empty object when no
//  network is usable. |candidates| is every network at the winning distance, so
//  a caller can say when the choice was ambiguous.
//
function selectLocalNetworkForAddress(networks, defaultNetwork, addr) {
    if (!addr || !_.isNumber(addr.zone)) {
        return {};
    }

    const scored = [];

    networkNames(networks).forEach(name => {
        const local = Address.fromString(_.get(networks, [name, 'localAddress']));
        if (!local || !local.isValid()) {
            return;
        }

        //  The network's declared default zone, where it has one, is a better
        //  statement of what it carries than its localAddress alone -- a system
        //  whose address is in one zone may still be configured to serve
        //  another.
        const zone = resolveNetworkDefaultZone(networks, name);
        const zoneMatches = addr.zone === zone || addr.zone === local.zone;

        let distance = 2;
        if (zoneMatches) {
            distance = addr.net === local.net ? 0 : 1;
        }

        scored.push({ name, address: local, distance });
    });

    if (0 === scored.length) {
        return {};
    }

    const best = Math.min(...scored.map(s => s.distance));
    const winners = scored.filter(s => s.distance === best);

    const preferred = resolveDefaultNetworkName(networks, defaultNetwork);
    const chosen = winners.find(w => w.name === preferred) || winners[0];

    return {
        name: chosen.name,
        address: chosen.address,
        distance: chosen.distance,
        candidates: winners.map(w => w.name),
    };
}

//
//  Which network owns the single canonical outbound directory for |addr|?
//
//  This is *not* the same question as selectLocalNetworkForAddress() above.
//  That one asks which of our AKAs should sign traffic to a link, and may
//  legitimately answer differently per link. This one asks where a node's mail
//  physically sits, and there has to be exactly one answer -- because the
//  FTS-5005 .bsy lock lives beside it, and a lock only excludes anything if
//  every party derives the same path.
//
//  Zone alone, therefore: it is all an address carries, and it is all the
//  mailer has. BsoSpool is constructed with networks and paths and nothing
//  else, so it cannot consult a node's configuration or an area's -- and a
//  per-node lock could not be derived from a per-area choice in any case, since
//  one node may be a downlink of several areas.
//
//  Shared so the writer and the mailer cannot drift, which is the whole reason
//  this module exists (#719). Before it was shared, TIC forwarding filed a
//  downlink's flow file under its *area's* network while BsoSpool locked the
//  zone's canonical directory; for any downlink outside the area's network
//  those are different files, and the tosser and a live session stopped
//  excluding each other.
//
function canonicalNetworkNameForAddress(networks, defaultNetwork, addr) {
    const names = networkNames(networks);
    if (0 === names.length) {
        return undefined;
    }

    const zone = addr && addr.zone;
    const byZone = names.find(name => resolveNetworkDefaultZone(networks, name) === zone);

    //  An address belonging to no configured network still needs somewhere to
    //  live; the default network is where it goes.
    return byZone || resolveDefaultNetworkName(networks, defaultNetwork) || names[0];
}

//
//  ".<zzz>" suffix for |zone| within |networkName|, or "" when |zone| is that
//  network's default zone. A network whose default zone can't be resolved is
//  treated as matching nothing, so every zone gets an explicit suffix.
//
function zoneSuffix(networks, networkName, zone) {
    if ('number' !== typeof zone) {
        return '';
    }
    if (zone === resolveNetworkDefaultZone(networks, networkName)) {
        return '';
    }
    return '.' + `000${zone.toString(16)}`.slice(-3);
}

//
//  Outbound directory name (not a full path) for |networkName| / |zone|.
//
function outboundDirName(networks, defaultNetwork, networkName, zone) {
    const name = String(networkName || '').toLowerCase();
    const defaultName = resolveDefaultNetworkName(networks, defaultNetwork);
    const isDefault = undefined !== defaultName && defaultName.toLowerCase() === name;

    return `${
        isDefault ? DEFAULT_NETWORK_DIR_NAME : name
    }${zoneSuffix(networks, networkName, zone)}`;
}

//
//  Pre-0.5.1-beta outbound directory name for |networkName| / |zone|, or null
//  when there isn't a distinct one.
//
//  Before the writer and reader were unified, a system with two or more
//  networks and no explicit |defaultNetwork| had *no* default network on the
//  writing side, so what is now "outbound/" was written as "<network>/". Mail
//  queued under the old layout still needs to ship after an upgrade, so the
//  reader checks here as well. The directory drains itself as those files are
//  sent (flow entries carry the '^' truncate-and-delete directive), after
//  which the sysop can remove it.
//
//  Only the default network has a legacy name -- for every other network the
//  name never changed.
//
function legacyOutboundDirName(networks, defaultNetwork, networkName, zone) {
    const name = String(networkName || '').toLowerCase();
    const defaultName = resolveDefaultNetworkName(networks, defaultNetwork);
    if (undefined === defaultName || defaultName.toLowerCase() !== name) {
        return null;
    }

    return `${name}${zoneSuffix(networks, networkName, zone)}`;
}

//
//  Flow file reference lines. Superseded by parseFlowLine() in
//  core/bso_flow.js, which everything in ENiGMA now uses; kept for any mod
//  that called these.
//
//  FTS-5005.003 sec. 3.1: each line is a path, optionally prefixed with a
//  directive -- '^' or '-' delete after send, '#' truncate, '@' send and keep,
//  '~' or '!' skip (already processed).
//
function flowRefIsSent(line) {
    const parsed = parseFlowLine(String(line));
    return 'skip' === parsed.kind && '~' === parsed.directive;
}

function flowRefBody(line) {
    const parsed = parseFlowLine(String(line));
    return 'blank' === parsed.kind ? '' : parsed.body || parsed.text;
}

function asFlowLine(line) {
    return 'string' === typeof line ? parseFlowLine(line) : line;
}

//
//  The generated TIC queued alongside a payload reference, if there is one.
//
//  ftn_bso's forwardTicToOneDownlink() queues a forwarded file as a single
//  append of two lines: the payload with no directive ("send and keep", it
//  lives in our file base) immediately followed by its generated TIC with '^'
//  ("delete after send"). FSC-0087 requires that order -- "The associated file
//  [...] should always be sent FIRST" -- and adjacency holds because the whole
//  pair goes down in one write under the flow file's .bsy lock.
//
//  So a '^...tic' line immediately after a payload line belongs to it. Removing
//  the payload without it leaves the downlink an announcement for a file we
//  will never send, which is #735 inflicted on someone else's system; leaving
//  the .tic on disk litters the outbound with a file nothing references.
//
//  Returns the companion's index, or -1. A line already marked sent is never a
//  companion: it has gone, and rewriting history helps nobody.
//
//  |lines| are parsed lines (parseFlowLine() in core/bso_flow.js); plain
//  strings are parsed here.
//
function companionTicIndex(lines, idx) {
    const raw = lines[idx + 1];
    if (undefined === raw || null === raw) {
        return -1;
    }
    const next = asFlowLine(raw);
    if ('send' !== next.kind || '^' !== next.directive || 'string' !== typeof next.path) {
        return -1;
    }

    //  extname(), not a bare /\.tic$/: the latter treats a dotfile named
    //  ".tic" as having that extension, which the form this replaced did not.
    return '.tic' === paths.extname(next.path).toLowerCase() ? idx + 1 : -1;
}

//
//  Expand a set of flow file line indices with the companion TIC of each.
//
//  |lines| is the flow file as split, |indices| the lines being removed.
//  Returns { indices, ticPaths }: the complete set to remove, and the paths of
//  the generated TICs among them -- those are ours and are the caller's to
//  unlink.
//
//  Computed against |lines| as they stand, so callers that splice must do so
//  afterwards and in descending order.
//
//
//  The path to unlink for a companion TIC reference in |flowFilePath|.
//
//  Not simply the text of the reference. A flow file carries an absolute path,
//  and BsoSpool's resolveFlowRef() deliberately falls back to looking for the
//  referenced *basename* beside the flow file when that path no longer resolves
//  -- a relocated outbound tree, or a sysop recovering mail filed in the wrong
//  directory. Unlinking the raw text therefore missed the file in exactly the
//  case the fallback exists to handle, leaving the very orphan the dequeue is
//  meant to remove.
//
//  A generated TIC is always written to the same directory as the flow file
//  that references it (forwardTicToOneDownlink builds both from one
//  |outgoingDir|), so a sibling is both the correct fallback and a containment
//  rule: this never returns a path outside the flow file's own directory, and
//  the callers unlink nothing else. That matters because the reference is the
//  one part of a flow file we did not necessarily write, and oputil runs as
//  whatever user the operator is, from an arbitrary working directory.
//
function companionTicPath(flowFilePath, ref) {
    const dir = paths.dirname(flowFilePath);
    const base = paths.basename(String(ref));

    if (!base || '.' === base || '..' === base) {
        return undefined;
    }

    return paths.join(dir, base);
}

function withCompanionTicRefs(lines, indices) {
    const all = new Set(indices);

    //  A companion already being removed in its own right -- its own file went
    //  missing too, say -- is still ours to unlink, but only once.
    const ticPaths = new Set();

    for (const idx of indices) {
        const companion = companionTicIndex(lines, idx);
        if (companion < 0) {
            continue;
        }

        all.add(companion);
        ticPaths.add(asFlowLine(lines[companion]).path);
    }

    return { indices: all, ticPaths: Array.from(ticPaths) };
}

//
//  Configuration problems that make outbound spool paths ambiguous or
//  unresolvable. Returns an array of { code, ... } objects, empty when all is
//  well. Intended to be called once at startup and logged; the resolvers above
//  stay silent since they run per message.
//
function validateOutboundConfig(networks, defaultNetwork) {
    const issues = [];
    const names = networkNames(networks);

    if (
        defaultNetwork &&
        undefined === canonicalNetworkName(networks, defaultNetwork) &&
        names.length > 0
    ) {
        issues.push({
            code: 'unknownDefaultNetwork',
            defaultNetwork,
            using: names[0],
        });
    }

    names.forEach(name => {
        if (undefined === resolveNetworkDefaultZone(networks, name)) {
            issues.push({ code: 'unresolvableZone', network: name });
        }

        //  A network literally named "outbound" collides with the default
        //  network's directory.
        if (DEFAULT_NETWORK_DIR_NAME === name.toLowerCase()) {
            issues.push({ code: 'reservedNetworkName', network: name });
        }
    });

    return issues;
}

//
//  True for the hold flavour extensions, .hlo and .hut (|ext| without the
//  dot, any case). FTS-5005.003 §3.2: hold means "wait for a poll from the
//  remote system", so held mail is sent when the node calls us, never a
//  reason to call it (#1106).
//
function isHoldFlavourExt(ext) {
    return 'h' === String(ext).toLowerCase()[0];
}

module.exports = {
    DEFAULT_NETWORK_DIR_NAME,
    canonicalNetworkName,
    resolveDefaultNetworkName,
    resolveNetworkDefaultZone,
    resolveNetworkNameForZone,
    selectLocalNetworkForAddress,
    canonicalNetworkNameForAddress,
    outboundDirName,
    legacyOutboundDirName,
    validateOutboundConfig,
    flowRefIsSent,
    flowRefBody,
    companionTicIndex,
    companionTicPath,
    withCompanionTicRefs,
    isHoldFlavourExt,
};
