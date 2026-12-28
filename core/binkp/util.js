'use strict';

const _ = require('lodash');
const Address = require('../ftn_address.js');
const { BsoSpool } = require('./bso_spool.js');
const { flowPathSettings } = require('../bso_flow_paths.js');
const { getCleanEnigmaVersion } = require('../misc_util.js');
const StatLog = require('../stat_log.js');
const SysProps = require('../system_property.js');
const anyAscii = require('../anyascii/any-ascii.js');
const { stripMciColorCodes } = require('../color_codes.js');

//  Helpers shared across the BinkP module surface (caller, scanner_tosser).
//  Anything reaching for `messageNetworks.ftn.networks` or the in-memory
//  zone:net/node dedupe key should source it from here so the three
//  callsites can't drift.

//
//  Configured local FTN addresses across every network. Returns an array of
//  address strings (e.g. "21:1/100"); networks without |localAddress| are
//  silently dropped.
//
//  |config| is the full Config() object (so caller modules don't have to
//  re-derive the lookup path).
//
function localAddresses(config) {
    const networks = _.get(config, 'messageNetworks.ftn.networks', {});
    return Object.values(networks)
        .map(n => n.localAddress)
        .filter(Boolean);
}

//
//  Stable in-memory key for an Address. Used to dedupe the union of pending
//  + force-poll addresses in pollNodes(), and as the Map key for the
//  crashmail pending-dispatch set. Not used for filesystem paths (those are
//  the BSO 4-hex-net+4-hex-node convention from bso_spool.nodeBaseName).
//
function addressKey(addr) {
    return `${addr.zone || 0}:${addr.net}/${addr.node}`;
}

//
//  Find the most-specific node config entry whose address pattern matches
//  |addr|. |nodes| is the keyed object from binkp.nodes — keys are FTN
//  patterns (concrete or wildcard), values are node config blocks.
//
//  Returns the matching node config, or undefined if nothing matches.
//
//  Why "most specific" rather than first-match: configs frequently have a
//  catch-all wildcard ("21:*") alongside specific overrides ("21:1/100");
//  a first-match-wins on object iteration order means the catch-all could
//  shadow the override depending on how the user wrote the HJSON. Scoring
//  by Address#getMatchScore makes the result deterministic and intuitive.
//
//  |addr| can be an Address instance or anything with the same shape.
//
//  The scoring itself lives on Address so the FTN/BSO tosser can apply the
//  same rule to its own pattern-keyed tables (nodes{}, NetMail routes{})
//  without reaching into the BinkP module.
//
function findBestNodeMatch(nodes, addr) {
    if (_.isEmpty(nodes)) return undefined;
    const best = Address.findBestPatternMatch(nodes, addr);
    return best ? best.value : undefined;
}

//
//  A BsoSpool for the current configuration.
//
//  Build one at the point of use and throw it away -- never cache it in a
//  closure. config.hjson is hot-reloadable, so a poll or an inbound session
//  starting after a reload has to honour the new paths and networks. Holding
//  a spool built at startup silently pins the process to boot-time config.
//
//  |config| is the full Config() object, as with localAddresses() above.
//
function buildSpool(config) {
    const ftnBsoCfg = _.get(config, 'scannerTossers.ftn_bso', {});
    return new BsoSpool({
        paths: ftnBsoCfg.paths,
        networks: _.get(config, 'messageNetworks.ftn.networks', {}),
        defaultNetwork: ftnBsoCfg.defaultNetwork,
        staleLockMaxAgeMs: _.get(ftnBsoCfg, 'binkp.staleLockMaxAgeMs'),
        flowRefWarnRepeatMs: _.get(ftnBsoCfg, 'binkp.flowRefWarnRepeatMs'),
        flowPaths: flowPathSettings(config),
    });
}

//
//  What a session tells the other side about this system: the options
//  BinkpSession takes for the SYS, ZYZ, LOC and VER frames of its banner.
//
//  SYS is binkp.systemName, or the board name. ZYZ is binkp.sysopName, or the
//  sysop's user name. LOC is binkp.location and nothing else. The real name
//  and location in the sysop's user record were entered for the board itself,
//  so they are sent to other nodes only when the sysop writes them here. A
//  value nothing supplies is left undefined, and the session then falls back
//  to its own placeholder.
//
//  A frame is one line of 7-bit ASCII: pipe colour codes are removed, other
//  scripts and symbols are folded to ASCII, control characters are dropped
//  (so a stray newline in a name cannot break the frame), and a value is cut
//  at SESSION_INFO_MAX_LEN characters.
//
//  |config| is the full Config() object, as with localAddresses() above.
//
const SESSION_INFO_MAX_LEN = 64;

function sessionInfo(config) {
    const binkpCfg = _.get(config, 'scannerTossers.ftn_bso.binkp', {});
    const clean = value => {
        if (!_.isString(value)) {
            return undefined;
        }
        const text = anyAscii(stripMciColorCodes(value))
            .replace(/[^\x20-\x7e]/g, ' ')
            .trim()
            .slice(0, SESSION_INFO_MAX_LEN)
            .trim();
        return text.length > 0 ? text : undefined;
    };
    const first = (...values) => values.map(clean).find(Boolean);

    return {
        systemName: first(binkpCfg.systemName, _.get(config, 'general.boardName')),
        sysopName: first(
            binkpCfg.sysopName,
            StatLog.getSystemStat(SysProps.SysOpUsername)
        ),
        location: first(binkpCfg.location),
        mailerVer: `ENiGMA/${getCleanEnigmaVersion()}`,
    };
}

module.exports = {
    localAddresses,
    addressKey,
    findBestNodeMatch,
    buildSpool,
    sessionInfo,
};
