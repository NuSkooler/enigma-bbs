/* jslint node: true */
'use strict';

//  deps
const _ = require('lodash');

//
//  Who an FTN area is linked to.
//
//  echoLinksOf() is the one place that says which nodes a message area is
//  linked to, for everything that exports, relays or builds SEEN-BY. Today
//  that is the area's configured |uplinks|.
//

//  scan_toss key of the relay scan in message_area_last_scan; see
//  relayScanToss()
const RELAY_SCAN_TOSS = 'ftn_bso_relay';

//
//  The relay watermark is per (area, destination), not per area.
//
//  A single watermark for the whole area means one unreachable uplink holds it
//  back for all of them: every pass then re-selects a set that only grows, and
//  re-sends all of it to the uplinks that are working. A dead point would
//  quietly turn into an ever-larger duplicate feed for everyone else. Each
//  destination tracks its own progress instead.
//
function relayScanToss(uplink) {
    return `${RELAY_SCAN_TOSS}:${uplink}`;
}

//  The links the operator configured for a message area, as written
function configuredEchoLinks(areaConfig) {
    const uplinks = _.get(areaConfig, 'uplinks');
    if (_.isString(uplinks)) {
        return uplinks.split(' ').filter(s => s.length > 0);
    }
    return Array.isArray(uplinks) ? uplinks : [];
}

//  Every link of a message area. Always a new array.
function echoLinksOf(areaConfig) {
    return configuredEchoLinks(areaConfig).slice();
}

module.exports = {
    RELAY_SCAN_TOSS,
    relayScanToss,
    configuredEchoLinks,
    echoLinksOf,
};
