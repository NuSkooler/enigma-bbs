/* jslint node: true */
'use strict';

//  ENiGMA½
const Address = require('./ftn_address.js');
const ticForward = require('./tic_forward.js');
const { resolveNetworkDefaultZone } = require('./bso_util.js');

//  deps
const _ = require('lodash');

//
//  Who an FTN area is linked to.
//
//  An area's links come from two places:
//
//  * the area's own configuration, which is the operator's: the |uplinks| of
//    a message area, the |downlinks| of a file area (ticAreas);
//  * the |ftn_area_subscription| table in the system database, for links
//    that are not the operator's to write by hand -- a node that subscribed
//    itself (#752).
//
//  What exports, relays and builds SEEN-BY reads is the union of the two,
//  and echoLinksOf() is the one place that makes it. For a file area it is
//  fileLinksOf(), read by what forwards and hatches a file. The union is
//  never written back to the configuration: the lists there stay what the
//  operator wrote.
//
//  A subscription only ever adds somebody a file is sent to. Who may publish
//  into a file area is its |uplinks|, which nothing here reads or writes.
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
//  the export scan's own watermark of an area, in the same table
const EXPORT_SCAN_TOSS = 'ftn_bso';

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

//
//  The zone an address written without one ("1/300") is in: the network's
//  |defaultZone|, or the zone of its |localAddress| -- what the tosser
//  itself falls back to when it sends to such an address. Read any other
//  way, a link the operator wrote short and the same node's subscription row
//  are two links, and the node is sent everything twice.
//
function defaultZoneOf(networkName) {
    const networks = _.get(getConfig(), 'messageNetworks.ftn.networks', {});
    return resolveNetworkDefaultZone(networks || {}, String(networkName));
}

//  db -> its prepared lookup: this runs once per message and destination
const subscribedStatements = new WeakMap();

//
//  Addresses subscribed to |areaTag| (the FTN tag) of |network|, in the
//  order they subscribed. Without a system database, or in one that has no
//  such table, there are none. When the table cannot be read it throws: "no subscribers" and "could not
//  look" are different answers to a scan that moves a watermark on.
//
function subscribedAddresses(kind, network, areaTag, db = systemDb()) {
    if (!db || !_.isString(network) || !_.isString(areaTag)) {
        return [];
    }

    let statement = subscribedStatements.get(db);
    if (!statement) {
        try {
            statement = db.prepare(
                `SELECT address
                FROM ftn_area_subscription
                WHERE kind = ? AND network = ? AND area_tag = ?
                ORDER BY rowid;`
            );
        } catch (err) {
            //
            //  A system database that was never given the table holds no
            //  subscription: core/database.js creates it whenever it opens
            //  one, so this is a database made by hand, as tests make them.
            //  It is "no subscribers", not "could not look".
            //
            if (/no such table: ftn_area_subscription/.test(err.message)) {
                return [];
            }
            throw err;
        }
        subscribedStatements.set(db, statement);
    }
    return statement.all(kind, network, areaTag).map(row => row.address);
}

//  Has anybody subscribed to this message area? Throws as above.
function hasEchoSubscribers(areaConfig, db) {
    return (
        !!areaConfig &&
        subscribedAddresses(Kinds.Echo, areaConfig.network, areaConfig.tag, db).length > 0
    );
}

//
//  Every link of a message area: the configured |uplinks|, as the operator
//  wrote them, then the subscribed addresses that are not among them. Always
//  a new array. Throws when the subscriptions cannot be read: a caller that
//  is about to export then leaves the area for its next pass, since going on
//  with the configured links alone would move the area's watermark past
//  mail its subscribers never got.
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

//
//  The network a file area belongs to, as its subscriptions are keyed: the
//  |network| of its ticAreas entry. An entry that names none has no
//  subscribers: the network it forwards in is then guessed from its first
//  downlink, and a row cannot be keyed on a guess.
//
function fileAreaNetwork(ticAreaConfig) {
    const network = _.get(ticAreaConfig, 'network');
    return _.isString(network) && network.length > 0 ? network : undefined;
}

//  The downlinks the operator configured for a file area, as written
function configuredFileLinks(ticAreaConfig) {
    return ticForward.downlinksOf(ticAreaConfig);
}

//  Is |address| one of the downlinks the operator configured for the area?
function isConfiguredFileLink(ticAreaConfig, address) {
    const addr = address instanceof Address ? address : Address.fromString(address);
    if (!addr) {
        return false;
    }
    const configured = configuredFileLinks(ticAreaConfig)
        .map(l => (_.isString(l) ? Address.fromString(l) : undefined))
        .filter(Boolean);
    const network = fileAreaNetwork(ticAreaConfig);
    return addr.isAnyOf(configured, {
        defaultZone: network ? defaultZoneOf(network) : undefined,
    });
}

//
//  Everybody a file of the area |externalAreaTag| (the key of its ticAreas
//  entry) is passed on to: the configured |downlinks|, as the operator wrote
//  them, then the subscribed addresses that are not among them. Always a new
//  array. Throws when the subscriptions cannot be read, as echoLinksOf()
//  does: "nobody subscribed" and "could not look" are different answers to
//  a caller that is about to decide a file is owed to nobody.
//
function fileLinksOf(externalAreaTag, ticAreaConfig, db) {
    const configured = configuredFileLinks(ticAreaConfig);
    const network = fileAreaNetwork(ticAreaConfig);
    if (!network || !_.isString(externalAreaTag) || 0 === externalAreaTag.length) {
        return configured.slice();
    }

    const subscribed = subscribedAddresses(Kinds.File, network, externalAreaTag, db);
    if (0 === subscribed.length) {
        return configured.slice();
    }

    const options = { defaultZone: defaultZoneOf(network) };
    const configuredAddresses = configured
        .map(l => (_.isString(l) ? Address.fromString(l) : undefined))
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
            ORDER BY kind, network, area_tag, rowid;`
        )
        .all(...params)
        .map(rowToSubscription);
}

//
//  Subscribe |address| to an area. |addedBy| says where the request came
//  from, for the operator who later asks. Returns { added, address }:
//  |added| is false when the row was already there.
//
//  For a message area, what an earlier link of the same address left behind
//  is cleared first (see clearEchoLinkState()), so the node starts from
//  current mail. Not when the row is already there: that link is live.
//
function addSubscription(
    { kind, network, areaTag, address, addedBy },
    { db = systemDb(), msgDb = require('./database.js').dbs.message, config } = {}
) {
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

    const present = db
        .prepare(
            `SELECT 1 AS present
            FROM ftn_area_subscription
            WHERE kind = ? AND network = ? AND area_tag = ? AND address = ?;`
        )
        .get(kind, network, areaTag, canonical);
    if (present) {
        return { added: false, address: canonical };
    }

    if (Kinds.Echo === kind) {
        const useConfig = config || getConfig();
        clearEchoLinkState(network, areaTag, canonical, useConfig, msgDb);
        if (0 === subscribedAddresses(kind, network, areaTag, db).length) {
            seedExportOfUnlinkedAreas(network, areaTag, useConfig, msgDb);
        }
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

//  Is |address| one of the links the operator configured for |areaConfig|?
function isConfiguredEchoLink(areaConfig, address) {
    const addr = address instanceof Address ? address : Address.fromString(address);
    if (!addr) {
        return false;
    }
    const configured = configuredEchoLinks(areaConfig)
        .map(l => Address.fromString(l))
        .filter(Boolean);
    return addr.isAnyOf(configured, {
        defaultZone: defaultZoneOf(_.get(areaConfig, 'network', '')),
    });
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
//  It is cleared when a subscription is removed and again when one is
//  added. The second time is what makes the first safe: a board that is
//  running can write a watermark at the end of a relay pass, or leave
//  pending rows from a failed export, after the removal cleared them; and
//  an area that had left the configuration when its subscription went has
//  no local tag to clear under. A node that subscribes starts from current
//  mail either way.
//
//  Returns { watermarks, pending, stillConfigured, areas }, |areas| being
//  how many local areas carry the tag.
//
function clearEchoLinkState(network, areaTag, address, config, msgDb) {
    const cleared = { watermarks: 0, pending: 0, stillConfigured: false, areas: 0 };
    if (!msgDb) {
        return cleared;
    }

    const { SystemMetaNames } = require('./message_const.js');
    const areas = localEchoAreasFor(network, areaTag, config);
    cleared.areas = areas.length;

    //  the two deletes of an area go together or not at all
    const clearArea = msgDb.transaction(localAreaTag => {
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
            .run(SystemMetaNames.FtnExportPending, address, localAreaTag).changes;
    });

    areas.forEach(([localAreaTag, areaConfig]) => {
        if (isConfiguredEchoLink(areaConfig, address)) {
            cleared.stillConfigured = true;
            return;
        }
        clearArea(localAreaTag);
    });

    return cleared;
}

//
//  An area nobody is linked to is not scanned for export, so its export
//  watermark stays where it was while local users go on posting. The first
//  node to subscribe would then be sent everything posted since: the area's
//  whole local history, on a board that never had a link for it. So when an
//  area with no configured link gets its first subscriber, its export
//  watermark is brought to current mail, as the relay watermark of a new
//  link is. The same holds when the last subscriber left and another comes.
//
//  Returns how many local areas were brought up to date.
//
function seedExportOfUnlinkedAreas(network, areaTag, config, msgDb) {
    if (!msgDb) {
        return 0;
    }
    let seeded = 0;
    localEchoAreasFor(network, areaTag, config).forEach(([localAreaTag, areaConfig]) => {
        if (configuredEchoLinks(areaConfig).length > 0) {
            return;
        }
        msgDb.transaction(() => {
            const row = msgDb
                .prepare(
                    'SELECT MAX(message_id) AS max_id FROM message WHERE area_tag = ?;'
                )
                .get(localAreaTag);
            msgDb
                .prepare(
                    `REPLACE INTO message_area_last_scan (scan_toss, area_tag, message_id)
                    VALUES (?, ?, ?);`
                )
                .run(EXPORT_SCAN_TOSS, localAreaTag, (row && row.max_id) || 0);
        })();
        seeded += 1;
    });
    return seeded;
}

//
//  Unsubscribe |address| from an area, and clear what was kept for the link
//  (see clearEchoLinkState()). The state goes first: stopping half way then
//  leaves a link that starts again from current mail, not a watermark for a
//  link that is gone.
//
//  Returns { removed, address, watermarks, pending, stillConfigured, areas }.
//  With |areas| 0 the area is not configured and there was no local tag to
//  clear under: what is left is cleared if the node subscribes again.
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
        areas: 0,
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
        //
        //  The entry forwarding reads for the tag, and in the network the
        //  row is keyed on: fileLinksOf() reads a row by both. An entry
        //  that moved to another network, or no longer names one, leaves
        //  its rows unread, which is what an orphan is.
        //
        const ticAreaConfig = ticForward.areaConfigFor(
            _.get(config, 'scannerTossers.ftn_bso.ticAreas'),
            subscription.areaTag
        );
        const network = fileAreaNetwork(ticAreaConfig);
        return (
            !!network &&
            network.toLowerCase() === String(subscription.network).toLowerCase()
        );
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
    EXPORT_SCAN_TOSS,
    relayScanToss,
    createTable,
    canonicalAddress,
    configuredEchoLinks,
    echoLinksOf,
    subscribedAddresses,
    hasEchoSubscribers,
    isConfiguredEchoLink,
    configuredFileLinks,
    isConfiguredFileLink,
    fileLinksOf,
    listSubscriptions,
    addSubscription,
    removeSubscription,
    localEchoAreasFor,
    isAreaConfigured,
    orphanSubscriptions,
};
