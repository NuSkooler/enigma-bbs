/* jslint node: true */
'use strict';

//  ENiGMA½
const Address = require('./ftn_address.js');

//  deps
const _ = require('lodash');

//
//  Who an FTN area is linked to.
//
//  An area's links come from two places:
//
//  * the area's own configuration, which is the operator's: the |uplinks| of
//    a message area;
//  * the |ftn_area_subscription| table in the system database, for links
//    that are not the operator's to write by hand -- a node that subscribed
//    itself (#752).
//
//  What exports, relays and builds SEEN-BY reads is the union of the two,
//  and echoLinksOf() is the one place that makes it. The union is never
//  written back to the configuration: the lists there stay what the operator
//  wrote.
//
//  A row is keyed on the kind of area, the network, the area's FTN tag and
//  the address -- not on the local area tag, so renaming an area locally does
//  not orphan its rows, and the same FTN tag in two networks is two areas.
//  A row whose area is no longer configured is kept and simply never read;
//  see orphanSubscriptions().
//

const Kinds = {
    Echo: 'echo', //  message area (EchoMail)
    File: 'file', //  file area (TIC)
};

//
//  |flags| is a bit field. Nothing sets or reads these yet; the column is
//  there so that pausing a link, or limiting it to one direction, does not
//  need a migration later.
//
const Flags = {
    Paused: 0x01,
    ReadOnly: 0x02,
    WriteOnly: 0x04,
};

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

const TABLE_SQL = `
    CREATE TABLE IF NOT EXISTS ftn_area_subscription (
        kind            VARCHAR NOT NULL,
        network         VARCHAR NOT NULL COLLATE NOCASE,
        area_tag        VARCHAR NOT NULL COLLATE NOCASE,
        address         VARCHAR NOT NULL,
        flags           INTEGER NOT NULL DEFAULT 0,
        added_timestamp DATETIME NOT NULL,
        added_by        VARCHAR NOT NULL,

        UNIQUE(kind, network, area_tag, address)
    );`;

function createTable(db) {
    db.exec(TABLE_SQL);
}

function systemDb() {
    return require('./database.js').dbs.system;
}

function getConfig() {
    return require('./config.js').get();
}

//
//  The one spelling an address is stored in: 4D, zone required, point only
//  when there is one ("21:1/100", "21:1/100.2"). It is the string exports are
//  recorded under (the relay watermark, the rows of what a link is still
//  owed), which are compared as strings.
//
function canonicalAddress(address) {
    const addr = address instanceof Address ? address : Address.fromString(address);
    if (
        !addr ||
        !_.isNumber(addr.zone) ||
        !_.isNumber(addr.net) ||
        !_.isNumber(addr.node)
    ) {
        return undefined;
    }
    return addr.toString('4D');
}

function isKind(kind) {
    return Object.values(Kinds).includes(kind);
}

//  The links the operator configured for a message area, as written
function configuredEchoLinks(areaConfig) {
    const uplinks = _.get(areaConfig, 'uplinks');
    if (_.isString(uplinks)) {
        return uplinks.split(' ').filter(s => s.length > 0);
    }
    return Array.isArray(uplinks) ? uplinks : [];
}

function defaultZoneOf(networkName) {
    const networks = _.get(getConfig(), 'messageNetworks.ftn.networks', {});
    const wanted = String(networkName).toLowerCase();
    const key = Object.keys(networks).find(k => k.toLowerCase() === wanted);
    return key ? networks[key].defaultZone : undefined;
}

let warnedUnreadable = false;

//
//  Addresses subscribed to |areaTag| (the FTN tag) of |network|, oldest
//  first. Reading must never break an export: without a system database, or
//  when the table cannot be read, there are no subscribers, and it is said
//  once.
//
function subscribedAddresses(kind, network, areaTag, db = systemDb()) {
    if (!db || !_.isString(network) || !_.isString(areaTag)) {
        return [];
    }

    try {
        return db
            .prepare(
                `SELECT address
                FROM ftn_area_subscription
                WHERE kind = ? AND network = ? AND area_tag = ?
                ORDER BY added_timestamp, rowid;`
            )
            .all(kind, network, areaTag)
            .map(row => row.address);
    } catch (err) {
        if (!warnedUnreadable) {
            warnedUnreadable = true;
            const log = require('./logger.js').log;
            if (log) {
                log.warn(
                    { error: err.message },
                    'FTN area subscriptions could not be read; only the configured links are used'
                );
            }
        }
        return [];
    }
}

//
//  Every link of a message area: the configured |uplinks|, as the operator
//  wrote them, then the subscribed addresses that are not among them. Always
//  a new array.
//
function echoLinksOf(areaConfig, db) {
    const configured = configuredEchoLinks(areaConfig);
    if (!areaConfig || !_.isString(areaConfig.tag) || !_.isString(areaConfig.network)) {
        return configured.slice();
    }

    const subscribed = subscribedAddresses(
        Kinds.Echo,
        areaConfig.network,
        areaConfig.tag,
        db
    );
    if (0 === subscribed.length) {
        return configured.slice();
    }

    const options = { defaultZone: defaultZoneOf(areaConfig.network) };
    const configuredAddresses = configured
        .map(l => Address.fromString(l))
        .filter(Boolean);
    return configured.concat(
        subscribed.filter(address => {
            const addr = Address.fromString(address);
            return addr && !addr.isAnyOf(configuredAddresses, options);
        })
    );
}

function rowToSubscription(row) {
    return {
        kind: row.kind,
        network: row.network,
        areaTag: row.area_tag,
        address: row.address,
        flags: row.flags,
        addedTimestamp: row.added_timestamp,
        addedBy: row.added_by,
    };
}

//
//  Subscriptions, optionally only those of a |kind|, |network|, |areaTag|
//  or |address|. Throws when the table cannot be read: this is for showing
//  them, where "none" and "could not look" are different answers.
//
function listSubscriptions(filter = {}, db = systemDb()) {
    if (!db) {
        throw new Error('The system database is not open');
    }

    const where = [];
    const params = [];
    for (const [column, value] of [
        ['kind', filter.kind],
        ['network', filter.network],
        ['area_tag', filter.areaTag],
    ]) {
        if (undefined !== value) {
            where.push(`${column} = ?`);
            params.push(value);
        }
    }
    if (undefined !== filter.address) {
        const address = canonicalAddress(filter.address);
        if (!address) {
            throw new Error(`"${filter.address}" is not a full FTN address`);
        }
        where.push('address = ?');
        params.push(address);
    }

    return db
        .prepare(
            `SELECT kind, network, area_tag, address, flags, added_timestamp, added_by
            FROM ftn_area_subscription
            ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
            ORDER BY kind, network, area_tag, added_timestamp, rowid;`
        )
        .all(...params)
        .map(rowToSubscription);
}

//
//  Subscribe |address| to an area. |addedBy| says where the request came
//  from, for the operator who later asks. Returns { added, address }:
//  |added| is false when the row was already there.
//
function addSubscription({ kind, network, areaTag, address, addedBy }, db = systemDb()) {
    if (!db) {
        throw new Error('The system database is not open');
    }
    if (!isKind(kind)) {
        throw new Error(`"${kind}" is not a kind of FTN area`);
    }
    if (!_.isString(network) || 0 === network.length) {
        throw new Error('A subscription needs a network');
    }
    if (!_.isString(areaTag) || 0 === areaTag.length) {
        throw new Error('A subscription needs an area tag');
    }
    const canonical = canonicalAddress(address);
    if (!canonical) {
        throw new Error(`"${address}" is not a full FTN address`);
    }

    const { getISOTimestampString } = require('./database.js');
    const info = db
        .prepare(
            `INSERT OR IGNORE INTO ftn_area_subscription
                (kind, network, area_tag, address, flags, added_timestamp, added_by)
            VALUES (?, ?, ?, ?, 0, ?, ?);`
        )
        .run(
            kind,
            network,
            areaTag,
            canonical,
            getISOTimestampString(),
            String(addedBy || 'unknown')
        );
    return { added: info.changes > 0, address: canonical };
}

//  The local message areas (keys of messageNetworks.ftn.areas) that carry
//  |areaTag| of |network|: [ [ localAreaTag, areaConfig ] ]
function localEchoAreasFor(network, areaTag, config = getConfig()) {
    const areas = _.get(config, 'messageNetworks.ftn.areas', {});
    const wantedNetwork = String(network).toLowerCase();
    const wantedTag = String(areaTag).toLowerCase();
    return Object.entries(areas).filter(
        ([, areaConfig]) =>
            areaConfig &&
            _.isString(areaConfig.tag) &&
            _.isString(areaConfig.network) &&
            areaConfig.tag.toLowerCase() === wantedTag &&
            areaConfig.network.toLowerCase() === wantedNetwork
    );
}

//
//  What the tosser keeps per link of a message area, and has to go with the
//  link: its relay watermark, without which a node that subscribes again
//  is sent everything since it left, and the rows of what it is still owed,
//  which would be warned about as stranded on every scan.
//
//  Left alone when the operator's own |uplinks| name the address as well:
//  the link is still there, and so is what it is owed.
//
function clearEchoLinkState(network, areaTag, address, config, msgDb) {
    const cleared = { watermarks: 0, pending: 0, stillConfigured: false };
    if (!msgDb) {
        return cleared;
    }

    const Message = require('./message.js');
    const addr = Address.fromString(address);
    const options = { defaultZone: defaultZoneOf(network) };

    localEchoAreasFor(network, areaTag, config).forEach(([localAreaTag, areaConfig]) => {
        const configured = configuredEchoLinks(areaConfig)
            .map(l => Address.fromString(l))
            .filter(Boolean);
        if (addr.isAnyOf(configured, options)) {
            cleared.stillConfigured = true;
            return;
        }

        cleared.watermarks += msgDb
            .prepare(
                `DELETE FROM message_area_last_scan
                    WHERE scan_toss = ? AND area_tag = ?;`
            )
            .run(relayScanToss(address), localAreaTag).changes;

        cleared.pending += msgDb
            .prepare(
                `DELETE FROM message_meta
                    WHERE meta_category = 'System' AND meta_name = ?
                      AND meta_value = ?
                      AND message_id IN (
                          SELECT message_id FROM message WHERE area_tag = ?
                      );`
            )
            .run(Message.SystemMetaNames.FtnExportPending, address, localAreaTag).changes;
    });

    return cleared;
}

//
//  Unsubscribe |address| from an area, and clear what was kept for the link
//  (see clearEchoLinkState()). The state goes first: stopping half way then
//  leaves a link that starts again from current mail, not a watermark for a
//  link that is gone.
//
//  Returns { removed, address, watermarks, pending, stillConfigured }.
//
function removeSubscription(
    { kind, network, areaTag, address },
    { db = systemDb(), msgDb = require('./database.js').dbs.message, config } = {}
) {
    if (!db) {
        throw new Error('The system database is not open');
    }
    const canonical = canonicalAddress(address);
    if (!canonical) {
        throw new Error(`"${address}" is not a full FTN address`);
    }

    const result = {
        removed: false,
        address: canonical,
        watermarks: 0,
        pending: 0,
        stillConfigured: false,
    };

    const row = db
        .prepare(
            `SELECT 1 AS present
            FROM ftn_area_subscription
            WHERE kind = ? AND network = ? AND area_tag = ? AND address = ?;`
        )
        .get(kind, network, areaTag, canonical);
    if (!row) {
        return result;
    }

    if (Kinds.Echo === kind) {
        Object.assign(
            result,
            clearEchoLinkState(network, areaTag, canonical, config || getConfig(), msgDb)
        );
    }

    result.removed =
        db
            .prepare(
                `DELETE FROM ftn_area_subscription
                WHERE kind = ? AND network = ? AND area_tag = ? AND address = ?;`
            )
            .run(kind, network, areaTag, canonical).changes > 0;
    return result;
}

//  Is the area a subscription is for still configured?
function isAreaConfigured(subscription, config = getConfig()) {
    if (Kinds.Echo === subscription.kind) {
        return (
            localEchoAreasFor(subscription.network, subscription.areaTag, config).length >
            0
        );
    }

    if (Kinds.File === subscription.kind) {
        const ticAreas = _.get(config, 'scannerTossers.ftn_bso.ticAreas', {});
        const wanted = String(subscription.areaTag).toLowerCase();
        return Object.keys(ticAreas).some(k => k.toLowerCase() === wanted);
    }

    return false;
}

//
//  Subscriptions to an area that is no longer configured. They are kept --
//  an area taken out of the configuration by mistake gets its subscribers
//  back with it -- and never read; removing them is the operator's call.
//
function orphanSubscriptions(filter = {}, { db = systemDb(), config } = {}) {
    const cfg = config || getConfig();
    return listSubscriptions(filter, db).filter(s => !isAreaConfigured(s, cfg));
}

module.exports = {
    Kinds,
    Flags,
    RELAY_SCAN_TOSS,
    relayScanToss,
    createTable,
    canonicalAddress,
    configuredEchoLinks,
    echoLinksOf,
    subscribedAddresses,
    listSubscriptions,
    addSubscription,
    removeSubscription,
    localEchoAreasFor,
    isAreaConfigured,
    orphanSubscriptions,
};
