'use strict';

//
//  The links of an FTN area that are not in the configuration (#752).
//
//  core/ftn_area_links.js holds them in a table of the system database and
//  echoLinksOf() is what the tosser reads: the configured uplinks plus the
//  subscribed addresses. What is worth pinning:
//
//    * the union never changes the configuration, and never names a node
//      twice however the operator spelled it;
//    * a row is found by network and FTN tag, whatever the local area is
//      called;
//    * removing a subscription takes the link's relay watermark and what it
//      is still owed with it, unless the operator configured the link too;
//    * a subscription whose area left the configuration is kept, and reported.
//

const { strict: assert } = require('assert');
const Database = require('better-sqlite3');

const configModule = require('../core/config.js');
const links = require('../core/ftn_area_links.js');

const HUB = '21:1/100';
const NODE = '21:5/10';
const POINT = '21:1/121.2';

function makeConfig() {
    return {
        scannerTossers: { ftn_bso: { ticAreas: { FSX_FILE: { areaTag: 'fsx_file' } } } },
        messageNetworks: {
            ftn: {
                networks: {
                    fsxnet: { localAddress: '21:1/121', defaultZone: 21 },
                    othernet: { localAddress: '99:1/1', defaultZone: 99 },
                },
                areas: {
                    fsx_gen: { network: 'fsxnet', tag: 'FSX_GEN', uplinks: [HUB] },
                    //  the uplinks as one string, and a point written with
                    //  its zone left out
                    fsx_bbs: {
                        network: 'fsxnet',
                        tag: 'FSX_BBS',
                        uplinks: `${HUB} 1/121.2`,
                    },
                    //  the same FTN tag in another network
                    other_gen: {
                        network: 'othernet',
                        tag: 'FSX_GEN',
                        uplinks: ['99:1/2'],
                    },
                },
            },
        },
    };
}

function messageSchema(db) {
    db.exec(`
        CREATE TABLE message (
            message_id      INTEGER PRIMARY KEY,
            area_tag        VARCHAR NOT NULL,
            message_uuid    VARCHAR(36) NOT NULL
        );
        CREATE TABLE message_meta (
            message_id      INTEGER NOT NULL,
            meta_category   INTEGER NOT NULL,
            meta_name       VARCHAR NOT NULL,
            meta_value      VARCHAR NOT NULL,
            UNIQUE(message_id, meta_category, meta_name, meta_value)
        );
        CREATE TABLE message_area_last_scan (
            scan_toss       VARCHAR NOT NULL,
            area_tag        VARCHAR NOT NULL,
            message_id      INTEGER NOT NULL,
            UNIQUE(scan_toss, area_tag)
        );
    `);
}

describe('ftn_area_links — links of FTN areas held in the database (#752)', () => {
    let db;
    let msgDb;
    let config;
    let prevConfig;

    const sub = (areaTag, address, extra = {}) =>
        Object.assign(
            { kind: links.Kinds.Echo, network: 'fsxnet', areaTag, address },
            extra
        );
    const add = (areaTag, address, extra) =>
        links.addSubscription(
            Object.assign(sub(areaTag, address, extra), { addedBy: 'test' }),
            db
        );
    const remove = (areaTag, address, extra) =>
        links.removeSubscription(sub(areaTag, address, extra), { db, msgDb, config });

    beforeEach(() => {
        config = makeConfig();
        prevConfig = configModule._pushTestConfig(config);
        db = new Database(':memory:');
        links.createTable(db);
        msgDb = new Database(':memory:');
        messageSchema(msgDb);
    });

    afterEach(() => {
        configModule._popTestConfig(prevConfig);
        db.close();
        msgDb.close();
    });

    // ─── the union ───────────────────────────────────────────────────────────

    it('gives the configured uplinks when nobody subscribed', () => {
        const area = config.messageNetworks.ftn.areas.fsx_gen;
        const result = links.echoLinksOf(area, db);
        assert.deepEqual(result, [HUB]);
        assert.notEqual(result, area.uplinks, 'a new array, not the configured one');
    });

    it('adds the subscribed addresses after the configured ones', () => {
        add('FSX_GEN', NODE);
        add('FSX_GEN', '21:5/11');
        const area = config.messageNetworks.ftn.areas.fsx_gen;
        assert.deepEqual(links.echoLinksOf(area, db), [HUB, NODE, '21:5/11']);
    });

    it('never writes the union back into the configuration', () => {
        add('FSX_GEN', NODE);
        const area = config.messageNetworks.ftn.areas.fsx_gen;
        links.echoLinksOf(area, db).push('21:9/9');
        assert.deepEqual(area.uplinks, [HUB]);
        assert.deepEqual(links.echoLinksOf(area, db), [HUB, NODE]);
    });

    it('reads uplinks written as one string, without changing them', () => {
        add('FSX_BBS', NODE);
        const area = config.messageNetworks.ftn.areas.fsx_bbs;
        assert.deepEqual(links.echoLinksOf(area, db), [HUB, '1/121.2', NODE]);
        assert.equal(area.uplinks, `${HUB} 1/121.2`);
    });

    it('does not name a node twice when the operator configured it as well', () => {
        //  spelled differently in the configuration: with a point 0, and
        //  without its zone
        config.messageNetworks.ftn.areas.fsx_gen.uplinks = ['21:1/100.0'];
        add('FSX_GEN', HUB);
        add('FSX_BBS', POINT);
        const { fsx_gen, fsx_bbs } = config.messageNetworks.ftn.areas;
        assert.deepEqual(links.echoLinksOf(fsx_gen, db), ['21:1/100.0']);
        assert.deepEqual(links.echoLinksOf(fsx_bbs, db), [HUB, '1/121.2']);
    });

    it('finds a subscription by network and FTN tag, in any letter case', () => {
        add('fsx_gen', NODE, { network: 'FSXNet' });
        const { fsx_gen, other_gen } = config.messageNetworks.ftn.areas;
        assert.deepEqual(links.echoLinksOf(fsx_gen, db), [HUB, NODE]);
        assert.deepEqual(
            links.echoLinksOf(other_gen, db),
            ['99:1/2'],
            'the same tag in another network is another area'
        );
    });

    it('keeps a subscription when the area is renamed locally', () => {
        add('FSX_GEN', NODE);
        const areas = config.messageNetworks.ftn.areas;
        areas.general_chat = areas.fsx_gen;
        delete areas.fsx_gen;
        assert.deepEqual(links.echoLinksOf(areas.general_chat, db), [HUB, NODE]);
        assert.deepEqual(links.orphanSubscriptions({}, { db, config }), []);
    });

    it('does not read file area subscriptions as message area links', () => {
        add('FSX_GEN', NODE, { kind: links.Kinds.File });
        const area = config.messageNetworks.ftn.areas.fsx_gen;
        assert.deepEqual(links.echoLinksOf(area, db), [HUB]);
    });

    it('falls back to the configured uplinks when the table cannot be read', () => {
        const empty = new Database(':memory:'); //  no table
        const area = config.messageNetworks.ftn.areas.fsx_gen;
        assert.deepEqual(links.echoLinksOf(area, empty), [HUB]);
        empty.close();
    });

    // ─── adding ──────────────────────────────────────────────────────────────

    it('stores an address in one spelling, and once', () => {
        assert.deepEqual(add('FSX_GEN', '21:5/10.0@fsxnet'), {
            added: true,
            address: NODE,
        });
        assert.deepEqual(add('FSX_GEN', NODE), { added: false, address: NODE });
        assert.equal(add('FSX_GEN', '21:1/121.2').address, POINT);

        const rows = links.listSubscriptions({}, db);
        assert.deepEqual(
            rows.map(r => r.address),
            [NODE, POINT]
        );
        assert.equal(rows[0].addedBy, 'test');
        assert.equal(rows[0].flags, 0);
        assert.ok(rows[0].addedTimestamp);
    });

    it('refuses an address without a zone, and an unknown kind', () => {
        assert.throws(() => add('FSX_GEN', '5/10'), /not a full FTN address/);
        assert.throws(() => add('FSX_GEN', 'nonsense'), /not a full FTN address/);
        assert.throws(() => add('FSX_GEN', NODE, { kind: 'uplink' }), /not a kind/);
        assert.equal(links.listSubscriptions({}, db).length, 0);
    });

    it('lists by network, area and address', () => {
        add('FSX_GEN', NODE);
        add('FSX_BBS', NODE);
        add('FSX_GEN', '21:5/11');
        add('FSX_GEN', '99:1/5', { network: 'othernet' });

        const list = filter => links.listSubscriptions(filter, db).length;
        assert.equal(list({}), 4);
        assert.equal(list({ network: 'fsxnet' }), 3);
        assert.equal(list({ areaTag: 'fsx_gen' }), 3);
        assert.equal(list({ network: 'fsxnet', areaTag: 'FSX_GEN' }), 2);
        assert.equal(list({ address: '21:5/10.0' }), 2);
        assert.equal(list({ kind: links.Kinds.File }), 0);
    });

    // ─── removing ────────────────────────────────────────────────────────────

    function linkState(localAreaTag, address) {
        const marks = msgDb
            .prepare(
                `SELECT COUNT(*) AS n FROM message_area_last_scan
                 WHERE scan_toss = ? AND area_tag = ?;`
            )
            .get(links.relayScanToss(address), localAreaTag).n;
        const pending = msgDb
            .prepare(
                `SELECT COUNT(*) AS n FROM message_meta mm
                 JOIN message m ON m.message_id = mm.message_id
                 WHERE mm.meta_name = 'ftn_export_pending' AND mm.meta_value = ?
                   AND m.area_tag = ?;`
            )
            .get(address, localAreaTag).n;
        return { marks, pending };
    }

    //  what the tosser keeps for |address| as a link of |localAreaTag|
    let nextId = 0;
    function giveLinkState(localAreaTag, address) {
        msgDb
            .prepare(`INSERT INTO message_area_last_scan VALUES (?, ?, 42);`)
            .run(links.relayScanToss(address), localAreaTag);
        for (let i = 0; i < 2; i++) {
            const id = ++nextId;
            msgDb
                .prepare(`INSERT INTO message VALUES (?, ?, ?);`)
                .run(id, localAreaTag, `uuid-${id}`);
            msgDb
                .prepare(
                    `INSERT INTO message_meta VALUES (?, 'System', 'ftn_export_pending', ?);`
                )
                .run(id, address);
        }
    }

    it('removes the row and what the tosser kept for the link', () => {
        add('FSX_GEN', NODE);
        add('FSX_GEN', '21:5/11');
        add('FSX_BBS', NODE);
        giveLinkState('fsx_gen', NODE);
        giveLinkState('fsx_gen', '21:5/11');
        giveLinkState('fsx_bbs', NODE);
        giveLinkState('fsx_gen', HUB);

        assert.deepEqual(remove('fsx_gen', '21:5/10.0'), {
            removed: true,
            address: NODE,
            watermarks: 1,
            pending: 2,
            stillConfigured: false,
        });

        assert.deepEqual(linkState('fsx_gen', NODE), { marks: 0, pending: 0 });
        //  nothing else moved: another node, another area, a configured link
        assert.deepEqual(linkState('fsx_gen', '21:5/11'), { marks: 1, pending: 2 });
        assert.deepEqual(linkState('fsx_bbs', NODE), { marks: 1, pending: 2 });
        assert.deepEqual(linkState('fsx_gen', HUB), { marks: 1, pending: 2 });
        assert.deepEqual(
            links.listSubscriptions({}, db).map(r => `${r.areaTag} ${r.address}`),
            ['FSX_BBS 21:5/10', 'FSX_GEN 21:5/11']
        );
        const area = config.messageNetworks.ftn.areas.fsx_gen;
        assert.deepEqual(links.echoLinksOf(area, db), [HUB, '21:5/11']);
    });

    it('leaves the link state when the operator configured the link too', () => {
        add('FSX_GEN', HUB);
        giveLinkState('fsx_gen', HUB);

        const result = remove('FSX_GEN', HUB);
        assert.equal(result.removed, true);
        assert.equal(result.stillConfigured, true);
        assert.deepEqual(linkState('fsx_gen', HUB), { marks: 1, pending: 2 });
        assert.equal(links.listSubscriptions({}, db).length, 0);
    });

    it('clears nothing in the same tag of another network', () => {
        add('FSX_GEN', NODE);
        giveLinkState('other_gen', NODE);
        remove('FSX_GEN', NODE);
        assert.deepEqual(linkState('other_gen', NODE), { marks: 1, pending: 2 });
    });

    it('says so when there is no such subscription, and touches nothing', () => {
        giveLinkState('fsx_gen', NODE);
        const result = remove('FSX_GEN', NODE);
        assert.equal(result.removed, false);
        assert.deepEqual(linkState('fsx_gen', NODE), { marks: 1, pending: 2 });
    });

    // ─── areas that left the configuration ───────────────────────────────────

    it('keeps the subscriptions of an area that is no longer configured', () => {
        add('FSX_GEN', NODE);
        add('FSX_BBS', NODE);
        add('FSX_FILE', NODE, { kind: links.Kinds.File });
        add('GONE_FILE', NODE, { kind: links.Kinds.File });
        delete config.messageNetworks.ftn.areas.fsx_gen;

        const orphans = links.orphanSubscriptions({}, { db, config });
        assert.deepEqual(
            orphans.map(o => `${o.kind} ${o.areaTag}`),
            ['echo FSX_GEN', 'file GONE_FILE']
        );
        assert.equal(links.listSubscriptions({}, db).length, 4, 'nothing deleted');

        //  and it is back with its subscriber when the area is
        config.messageNetworks.ftn.areas.fsx_gen =
            makeConfig().messageNetworks.ftn.areas.fsx_gen;
        assert.deepEqual(
            links.echoLinksOf(config.messageNetworks.ftn.areas.fsx_gen, db),
            [HUB, NODE]
        );
    });
});
