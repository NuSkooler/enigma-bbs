'use strict';

//
//  EchoMail relay to secondary uplinks -- issue #748.
//
//  performEchoMailExport() selects only messages with no System/state_flags0
//  row, and import always writes one. So a second uplink on an area -- a
//  downstream point, or a sub-hub -- only ever saw messages composed by a user
//  at a terminal on this system, never the echomail that flowed in from the
//  area's own source.
//
//  performEchoMailRelayExport() is the second pass that closes that. What is
//  worth testing is not that it moves bytes -- exportEchoMailMessagesToUplinks
//  is covered by ftn_export_multi_uplink.test.js -- but the three decisions
//  around it:
//
//    * where it starts from on an area it has never scanned (not the beginning
//      of time);
//    * which uplinks a given message is offered to;
//    * whether the watermark advances when an uplink fails.
//

const { strict: assert } = require('assert');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const Database = require('better-sqlite3');

const configModule = require('../core/config.js');
const loggerModule = require('../core/logger.js');

// ─── schema ──────────────────────────────────────────────────────────────────

//  Only what the relay path touches; see ftn_export_multi_uplink.test.js,
//  which carries the same subset for the same reason.
function applySchema(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS message (
            message_id              INTEGER PRIMARY KEY,
            area_tag                VARCHAR NOT NULL,
            message_uuid            VARCHAR(36) NOT NULL,
            reply_to_message_id     INTEGER,
            to_user_name            VARCHAR NOT NULL,
            from_user_name          VARCHAR NOT NULL,
            subject,
            message,
            modified_timestamp      DATETIME NOT NULL,
            view_count              INTEGER NOT NULL DEFAULT 0,
            UNIQUE(message_uuid)
        );

        CREATE VIRTUAL TABLE IF NOT EXISTS message_fts USING fts4 (
            content="message",
            subject,
            message
        );

        CREATE TRIGGER IF NOT EXISTS message_after_insert AFTER INSERT ON message BEGIN
            INSERT INTO message_fts(docid, subject, message) VALUES(new.rowid, new.subject, new.message);
        END;

        CREATE TABLE IF NOT EXISTS message_meta (
            message_id      INTEGER NOT NULL,
            meta_category   INTEGER NOT NULL,
            meta_name       VARCHAR NOT NULL,
            meta_value      VARCHAR NOT NULL,
            UNIQUE(message_id, meta_category, meta_name, meta_value),
            FOREIGN KEY(message_id) REFERENCES message(message_id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS message_area_last_scan (
            scan_toss       VARCHAR NOT NULL,
            area_tag        VARCHAR NOT NULL,
            message_id      INTEGER NOT NULL,
            UNIQUE(scan_toss, area_tag)
        );
    `);
}

describe('ftn_bso — EchoMail relay to secondary uplinks (issue #748)', function () {
    this.timeout(15000);

    const LOCAL = '1:218/700';
    const HUB = '1:218/701'; //  where our mail comes from
    const PEER = '1:218/702'; //  a genuine second peer
    const POINT = '1:218/700.1'; //  our own point -- same net/node as LOCAL
    const POINT2 = '1:218/700.2'; //  a sibling point, same net/node again

    let tmpDir;
    let testDb;
    let prevConfig;
    let prevMessageDb;
    let Message;
    let getModule;
    let logged;
    let prevLog;

    function makeConfig(root, areas) {
        return {
            debug: { assertsEnabled: false },
            menus: { cls: false },
            general: { boardName: 'Test BBS' },
            scannerTossers: {
                ftn_bso: {
                    paths: {
                        outbound: path.join(root, 'outbound'),
                        inbound: path.join(root, 'ftn_in'),
                        secInbound: path.join(root, 'ftn_secin'),
                    },
                    packetTargetByteSize: 256000,
                    nodes: Object.fromEntries(
                        [HUB, PEER, POINT, POINT2].map(u => [u, { packetType: '2+' }])
                    ),
                },
            },
            messageNetworks: {
                ftn: {
                    networks: {
                        testnet: { localAddress: LOCAL, defaultZone: 1 },
                    },
                    areas,
                },
            },
        };
    }

    //  Relay is opt-in; an area without `relay: true` is skipped entirely.
    const RELAY_AREA = {
        network: 'testnet',
        tag: 'TEST',
        uplinks: [HUB, PEER, POINT, POINT2],
        relay: true,
    };
    const QUIET_AREA = {
        network: 'testnet',
        tag: 'QUIET',
        uplinks: [HUB, PEER],
    };
    //  Relay-enabled but with no point among its uplinks, so a message every
    //  uplink has seen really does leave nothing to send. RELAY_AREA cannot
    //  express that: its point is relayed to unconditionally, by design.
    const PEERS_AREA = {
        network: 'testnet',
        tag: 'PEERS',
        uplinks: [HUB, PEER],
        relay: true,
    };
    //  As auto_area_create writes one: no |uplinks| key at all.
    const BARE_AREA = {
        network: 'testnet',
        tag: 'BARE',
        relay: true,
    };

    before(async () => {
        tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'enigma_ftnrelay_'));
        for (const d of ['outbound', 'ftn_in', 'ftn_secin', 'temp']) {
            await fsp.mkdir(path.join(tmpDir, d), { recursive: true });
        }

        prevConfig = configModule._pushTestConfig(
            makeConfig(tmpDir, {
                relay_area: RELAY_AREA,
                quiet_area: QUIET_AREA,
                peers_area: PEERS_AREA,
                bare_area: BARE_AREA,
            })
        );

        //  Same load-order dance as ftn_export_multi_uplink.test.js: message.js
        //  captures dbs.message at load and ftn_bso.js captures the Message
        //  class at load, so the database has to be in place before either is
        //  reloaded, and in that order.
        const dbModule = require('../core/database.js');
        prevMessageDb = dbModule.dbs.message;
        testDb = new Database(':memory:');
        testDb.pragma('foreign_keys = ON');
        applySchema(testDb);
        dbModule.dbs.message = testDb;

        //  Object.assign copies own enumerable properties, and bunyan's
        //  methods live on the prototype -- so the stub has to supply every
        //  level the code under test calls, not just the ones asserted on.
        logged = [];
        prevLog = loggerModule.log;
        loggerModule.log = Object.assign({}, prevLog, {
            trace: () => {},
            debug: () => {},
            info: () => {},
            warn: (...a) => logged.push(a),
            error: (...a) => logged.push(a),
            child: () => loggerModule.log,
        });

        delete require.cache[require.resolve('../core/message.js')];
        delete require.cache[require.resolve('../core/scanner_tossers/ftn_bso.js')];
        Message = require('../core/message.js');
        ({ getModule } = require('../core/scanner_tossers/ftn_bso.js'));
    });

    after(async () => {
        configModule._popTestConfig(prevConfig);
        loggerModule.log = prevLog;
        delete require.cache[require.resolve('../core/message.js')];
        delete require.cache[require.resolve('../core/scanner_tossers/ftn_bso.js')];
        require('../core/database.js').dbs.message = prevMessageDb;
        if (testDb) {
            testDb.close();
        }
        await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    beforeEach(() => {
        logged.length = 0;
        testDb.exec('DELETE FROM message_area_last_scan;');
        testDb.exec('DELETE FROM message_meta;');
        testDb.exec('DELETE FROM message;');
        testDb.exec('DELETE FROM message_fts;');
    });

    function makeModule(root) {
        const mod = new getModule();
        mod.moduleConfig = makeConfig(root, {}).scannerTossers.ftn_bso;
        mod.exportTempDir = path.join(root, 'temp');
        return mod;
    }

    //
    //  Message UUIDs are derived from areaTag + modTimestamp (to the second) +
    //  subject + body, so fixtures written in the same second collide unless
    //  something in them differs. Hence the counter.
    //
    let fixtureSeq = 0;

    //
    //  An imported message: persisted, then given the meta the tosser writes on
    //  import -- the Imported state flag, the packet header origin, and SEEN-BY.
    //
    //  `ftn_mail_packet.js` writes ftn_orig_node and ftn_orig_network from the
    //  packet header and *nothing else about the origin*: no ftn_orig_zone and
    //  no ftn_orig_point, even for a type 2+ packet that carried them. So that
    //  is what this fixture writes by default. An earlier version supplied a
    //  zone, which no real import ever does, and the effect was that every test
    //  exercised isSameFtnSystem's strict-zone branch and none of them
    //  exercised the branch production actually takes.
    //
    //  Pass `withZone: true` for the rarer case of an origin that does carry
    //  one.
    //
    async function addImported({
        areaTag = 'relay_area',
        origin = HUB,
        seenBy,
        withZone = false,
    }) {
        //  `origin` may carry a point (1:218/700.1). A type 2+ or 2.2 packet
        //  header carries origPoint and the importer now records it; a plain
        //  type-2 does not, which is why it is conditional here too.
        const seq = ++fixtureSeq;
        const message = new Message({
            areaTag,
            toUserName: 'All',
            fromUserName: 'Upstream',
            subject: `relayed ${seq}`,
            message: `body ${seq}`,
        });
        await new Promise((resolve, reject) =>
            message.persist(err => (err ? reject(err) : resolve()))
        );

        const [, zone, net, node, point] = /^(\d+):(\d+)\/(\d+)(?:\.(\d+))?/.exec(origin);
        const meta = [
            ['System', 'state_flags0', Message.StateFlags0.Imported.toString()],
            ['FtnProperty', 'ftn_orig_network', net],
            ['FtnProperty', 'ftn_orig_node', node],
        ];
        if (withZone) {
            meta.push(['FtnProperty', 'ftn_orig_zone', zone]);
        }
        if (point && Number(point) > 0) {
            meta.push(['FtnProperty', 'ftn_orig_point', point]);
        }
        if (undefined !== seenBy) {
            meta.push(['FtnProperty', 'ftn_seen_by', seenBy]);
        }
        const stmt = testDb.prepare(
            `INSERT INTO message_meta (message_id, meta_category, meta_name, meta_value)
             VALUES (?, ?, ?, ?);`
        );
        for (const [cat, name, value] of meta) {
            stmt.run(message.messageId, cat, name, String(value));
        }
        return message;
    }

    //  A locally composed message: no state_flags0 at all.
    async function addLocal(areaTag = 'relay_area') {
        const seq = ++fixtureSeq;
        const message = new Message({
            areaTag,
            toUserName: 'All',
            fromUserName: 'Local User',
            subject: `local post ${seq}`,
            message: `body ${seq}`,
        });
        await new Promise((resolve, reject) =>
            message.persist(err => (err ? reject(err) : resolve()))
        );
        return message;
    }

    //  Watermarks are per (area, destination), so a test that cares about one
    //  destination has to name it. Default to the hub, which every relay area
    //  here has.
    function relayScanId(areaTag, uplink = HUB) {
        const row = testDb
            .prepare(
                `SELECT message_id FROM message_area_last_scan
                 WHERE scan_toss = ? AND area_tag = ?;`
            )
            .get(`ftn_bso_relay:${uplink}`, areaTag);
        return row ? row.message_id : undefined;
    }

    //  Flow files are named for their destination, so the set of them is the
    //  set of uplinks that actually got mail. A point's lands one level down in
    //  an NNNNnnnn.pnt directory (FTS-5005.003), which is exactly the case one
    //  of these tests is about -- so walk, do not just list.
    async function flowFilesIn(root) {
        const base = path.join(root, 'outbound', 'outbound');
        const found = [];
        async function walk(dir, prefix) {
            const entries = await fsp
                .readdir(dir, { withFileTypes: true })
                .catch(() => []);
            for (const entry of entries) {
                const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
                if (entry.isDirectory()) {
                    await walk(path.join(dir, entry.name), rel);
                } else if (entry.name.endsWith('.clo')) {
                    found.push(rel);
                }
            }
        }
        await walk(base, '');
        return found.sort();
    }

    async function runRelay(root) {
        const mod = makeModule(root);
        return new Promise(resolve =>
            mod.performEchoMailRelayExport(err => resolve(err))
        );
    }

    async function freshRoot(name) {
        const root = path.join(tmpDir, name);
        await fsp.mkdir(path.join(root, 'temp'), { recursive: true });
        return root;
    }

    // ─── where it starts ─────────────────────────────────────────────────────

    it('starts from current mail rather than relaying the whole history', async () => {
        //  The failure this guards against: getAreaLastScanId() returns 0 both
        //  for "never scanned" and "nothing seen yet". A relay watermark that
        //  starts at 0 selects every imported message in the area -- on an
        //  established board, years of mail shipped to a link that never asked
        //  for it, and enough bundles to exhaust a destination's 36 names for
        //  the day.
        const root = await freshRoot('seed');
        const older = await addImported({});
        await addImported({});
        const newest = await addImported({});
        assert.ok(newest.messageId > older.messageId);

        const err = await runRelay(root);

        assert.ok(!err, err && err.message);
        assert.deepEqual(
            await flowFilesIn(root),
            [],
            'the first scan of an area should export nothing'
        );
        assert.equal(
            relayScanId('relay_area'),
            newest.messageId,
            'the watermark should be seeded to where the area is now'
        );
    });

    it('relays mail imported after the seed', async () => {
        const root = await freshRoot('after-seed');
        await addImported({});

        //  First pass seeds and sends nothing.
        await runRelay(root);
        assert.deepEqual(await flowFilesIn(root), []);

        //  Now mail arrives.
        const fresh = await addImported({});
        const err = await runRelay(root);

        assert.ok(!err, err && err.message);
        assert.ok(
            (await flowFilesIn(root)).length > 0,
            'mail imported after the seed should be relayed'
        );
        assert.equal(relayScanId('relay_area'), fresh.messageId);
    });

    // ─── who it goes to ──────────────────────────────────────────────────────

    //  #1444: the peer used to get nothing, with the pass logged as complete
    //  and its watermark moved past the mail.
    it('relays to an uplink that has no nodes entry (#1444)', async () => {
        const root = await freshRoot('no-node-entry');
        const runWithoutPeerNode = () => {
            const mod = makeModule(root);
            delete mod.moduleConfig.nodes[PEER];
            return new Promise(resolve =>
                mod.performEchoMailRelayExport(err => resolve(err))
            );
        };
        await addImported({});
        await runWithoutPeerNode(); //  seed

        const fresh = await addImported({ origin: HUB, seenBy: '218/701' });
        const err = await runWithoutPeerNode();

        assert.ok(!err, err && err.message);
        assert.ok(
            (await flowFilesIn(root)).includes(flowName(PEER)),
            'the peer should be sent the message'
        );
        assert.equal(relayScanId('relay_area', PEER), fresh.messageId);
    });

    it('does not offer a message back to the node that sent it', async () => {
        //  A sender usually adds itself to SEEN-BY, but not always, and a
        //  malformed or absent line must not be the only thing standing between
        //  us and echoing mail straight back at its source. So this fixture
        //  deliberately carries *no* SEEN-BY: the decision has to come from the
        //  packet header origin recorded at import.
        //
        //  (Written the other way round -- SEEN-BY naming the hub -- this test
        //  passed with the origin check removed entirely, because the SEEN-BY
        //  rule covered it. It was proving nothing.)
        const root = await freshRoot('no-echo-back');
        await addImported({});
        await runRelay(root); //  seed

        await addImported({ origin: HUB });
        await runRelay(root);

        const files = await flowFilesIn(root);
        assert.ok(
            !files.includes(flowName(HUB)),
            `should not have queued anything for ${HUB}, got ${files.join(', ')}`
        );
        assert.ok(
            files.includes(flowName(PEER)),
            'the other peer should still have been relayed to'
        );
    });

    it('keeps the origin rule when the packet header carried no zone', async () => {
        //  The production shape: ftn_orig_network and ftn_orig_node only. This
        //  is the branch of isSameFtnSystem that every real message takes, and
        //  until this test existed none of them covered it.
        const root = await freshRoot('no-zone-origin');
        await addImported({});
        await runRelay(root); //  seed

        await addImported({ origin: HUB, withZone: false });
        await runRelay(root);

        const files = await flowFilesIn(root);
        assert.ok(
            !files.includes(flowName(HUB)),
            `a zoneless origin must still be recognised; got ${files.join(', ')}`
        );
        assert.ok(files.includes(flowName(PEER)), 'the other peer should still get it');
    });

    it('does not send our own point back the mail it sent us', async () => {
        //  A point shares its boss's net/node, so without the point component
        //  a message from OUR point reads as coming from us. The importer now
        //  records ftn_orig_point for packet types that carry one, which is
        //  what lets the origin rule tell the two apart -- otherwise the point
        //  carve-out would relay it straight back.
        const root = await freshRoot('point-origin');
        await addImported({});
        await runRelay(root); //  seed

        await addImported({ origin: POINT });
        await runRelay(root);

        const files = await flowFilesIn(root);
        assert.ok(
            !files.some(f => f.endsWith('00000001.clo')),
            `our point should not get its own message back; got ${files.join(', ')}`
        );
        assert.ok(
            files.includes(flowName(HUB)) || files.includes(flowName(PEER)),
            'the node uplinks should still have been relayed to'
        );
    });

    it("still relays a point's message to its sibling points", async () => {
        //  Two points of the same boss share net and node and differ only in
        //  the point number, so "same system" has to compare it. Without that
        //  comparison one point's mail is treated as having come from the
        //  other, and the sibling silently never receives it.
        const root = await freshRoot('sibling-point');
        await addImported({});
        await runRelay(root); //  seed

        await addImported({ origin: POINT });
        await runRelay(root);

        const files = await flowFilesIn(root);
        assert.ok(
            files.some(f => f.endsWith('00000002.clo')),
            `the sibling point should have been relayed to; got ${files.join(', ')}`
        );
    });

    it('skips a peer already in SEEN-BY, and relays to one that is not', async () => {
        const root = await freshRoot('seen-by');
        await addImported({});
        await runRelay(root); //  seed

        //  PEER has seen it; the message came from HUB. Neither should be sent
        //  to -- HUB because it is the origin, PEER because of SEEN-BY.
        await addImported({ origin: HUB, seenBy: '218/701 702' });
        await runRelay(root);
        let files = await flowFilesIn(root);
        assert.ok(
            !files.includes(flowName(PEER)),
            'an uplink already in SEEN-BY should be skipped'
        );

        //  Same setup, but PEER has not seen it.
        await addImported({ origin: HUB, seenBy: '218/701' });
        await runRelay(root);
        files = await flowFilesIn(root);
        assert.ok(
            files.includes(flowName(PEER)),
            `a peer not in SEEN-BY should be relayed to; got ${files.join(', ')}`
        );
    });

    it('relays to our own point even though SEEN-BY names its net/node', async () => {
        //  FTS-1027: SEEN-BY has no point component, and a point's net/node are
        //  its boss's. An upstream sender adds the boss to SEEN-BY as ordinary
        //  routing courtesy, so a plain SEEN-BY test reads "I have already seen
        //  this" -- true by definition once imported -- and a point would never
        //  be relayed to at all.
        const root = await freshRoot('point');
        await addImported({});
        await runRelay(root); //  seed

        //  218/700 is us, and therefore also our point's net/node.
        await addImported({ origin: HUB, seenBy: '218/700 701 702' });
        const err = await runRelay(root);

        assert.ok(!err, err && err.message);
        const files = await flowFilesIn(root);
        assert.ok(
            files.some(f => f.includes('.pnt/') && f.endsWith('00000001.clo')),
            `our point should have been relayed to; got ${files.join(', ')}`
        );
    });

    it('leaves locally composed messages to the export scan', async () => {
        const root = await freshRoot('local-only');
        await addImported({});
        await runRelay(root); //  seed

        await addLocal();
        const err = await runRelay(root);

        assert.ok(!err, err && err.message);
        assert.deepEqual(
            await flowFilesIn(root),
            [],
            'a local post carries no Imported flag and is not ours to relay'
        );
    });

    it('ignores an area that has not opted in', async () => {
        const root = await freshRoot('opt-in');
        await addImported({ areaTag: 'quiet_area' });
        await addImported({ areaTag: 'quiet_area' });

        const err = await runRelay(root);

        assert.ok(!err, err && err.message);
        assert.deepEqual(await flowFilesIn(root), []);
        assert.equal(
            relayScanId('quiet_area'),
            undefined,
            'an area without relay:true should not even be watermarked'
        );
    });

    // ─── the watermark ───────────────────────────────────────────────────────

    it('advances past messages every uplink had already seen', async () => {
        //  Otherwise they are re-read and re-judged on every scan forever.
        //
        //  This has to run against an area with no point in it. An earlier
        //  version used relay_area, whose point is relayed to unconditionally,
        //  so mail was always going out and the assertion never saw the
        //  "filtered away entirely" case it names -- it passed with the SEEN-BY
        //  filter disabled outright.
        const root = await freshRoot('filtered-advance');
        await addImported({ areaTag: 'peers_area' });
        await runRelay(root); //  seed

        const filtered = await addImported({
            areaTag: 'peers_area',
            origin: HUB,
            seenBy: '218/701 702',
        });
        await runRelay(root);

        assert.deepEqual(
            await flowFilesIn(root),
            [],
            'origin plus SEEN-BY should account for every uplink of this area'
        );
        assert.equal(
            relayScanId('peers_area'),
            filtered.messageId,
            'the decision has been made for that message; do not weigh it again'
        );
    });

    it('combines the exported flag into the imported one, as one row', async () => {
        //  state_flags0 is a bitmask, but message_meta's UNIQUE key includes
        //  meta_value, so REPLACE INTO with a different value inserts a second
        //  row instead of replacing the first. Nothing hit that before relay,
        //  because nothing ever exported a message it had imported: the result
        //  was '1' and '2' side by side instead of '3', and the field reloading
        //  as an array rather than a value.
        const root = await freshRoot('flag-combine');
        await addImported({});
        await runRelay(root); //  seed

        const relayed = await addImported({ origin: HUB, seenBy: '218/701' });
        const err = await runRelay(root);
        assert.ok(!err, err && err.message);

        const rows = testDb
            .prepare(
                `SELECT meta_value FROM message_meta
                 WHERE message_id = ? AND meta_category = 'System'
                   AND meta_name = 'state_flags0';`
            )
            .all(relayed.messageId)
            .map(r => r.meta_value);

        assert.deepEqual(
            rows,
            [String(Message.StateFlags0.Imported | Message.StateFlags0.Exported)],
            'one row holding both bits, not one row per bit'
        );
    });

    it('does not re-feed healthy uplinks because another one is broken', async () => {
        //  The reason watermarks are per destination rather than per area.
        //
        //  With one watermark for the whole area, an uplink that never succeeds
        //  holds it back forever: every pass re-selects a set that only grows,
        //  and hands all of it to the uplinks that are working. A dead point
        //  quietly becomes an ever-larger duplicate feed for everyone else.
        //
        //  Counted as messages delivered, not flow references: a pass bundles
        //  everything it has for a destination into one packet, so counting
        //  references counts passes and would be the same either way.
        const root = await freshRoot('dead-uplink');
        await addImported({});
        await runRelay(root); //  seed

        const outboundDir = path.join(root, 'outbound', 'outbound');
        await fsp.mkdir(outboundDir, { recursive: true });

        //  Break PEER by making its flow file unwritable; the hub and the
        //  points carry on normally.
        const peerFlow = path.join(outboundDir, flowName(PEER));
        await fsp.writeFile(peerFlow, '');
        await fsp.chmod(peerFlow, 0o400);

        const subjects = [];
        try {
            for (let i = 0; i < 3; i++) {
                const msg = await addImported({ origin: HUB });
                subjects.push(msg.subject);
                await runRelay(root);
            }
        } finally {
            await fsp.chmod(peerFlow, 0o600);
        }

        //  Everything the healthy point was actually given: its flow file names
        //  the packets, and each packet carries the subjects in plain CP437.
        const pointFlowRel = (await flowFilesIn(root)).find(f =>
            f.endsWith('00000001.clo')
        );
        assert.ok(pointFlowRel, 'our point should have received mail');

        const refs = (await fsp.readFile(path.join(outboundDir, pointFlowRel), 'utf8'))
            .split('\n')
            .filter(Boolean)
            .map(line => line.replace(/^[\^#~!@-]/, ''));

        let delivered = '';
        for (const ref of refs) {
            delivered += await fsp.readFile(ref, 'latin1');
        }

        const counts = subjects.map(subject => delivered.split(subject).length - 1);
        assert.deepEqual(
            counts,
            [1, 1, 1],
            `each message should reach the point once; got ${JSON.stringify(counts)}`
        );
    });

    it('holds the watermark back when the flow file cannot be written', async () => {
        //  The other half of #818, and the one that happens most: the packet
        //  moves into outbound fine, then the flow reference cannot be
        //  appended -- a full disk, a permission problem, or simply the node
        //  being busy, which is an ordinary outcome under concurrent sessions.
        //
        //  Swallowed, it left the packet in outbound with nothing referencing
        //  it, so the mailer never offered it and nothing ever cleaned it up --
        //  while the watermark moved on regardless.
        const root = await freshRoot('flow-fail-hold');
        await addImported({});
        await runRelay(root); //  seed

        const pending = await addImported({ origin: HUB, seenBy: '218/701' });

        const outboundDir = path.join(root, 'outbound', 'outbound');
        await fsp.mkdir(outboundDir, { recursive: true });
        const peerFlow = path.join(outboundDir, flowName(PEER));
        await fsp.writeFile(peerFlow, '');
        await fsp.chmod(peerFlow, 0o400);

        let err;
        try {
            err = await runRelay(root);
        } finally {
            await fsp.chmod(peerFlow, 0o600);
        }

        assert.ok(!err, 'the pass itself should not throw');
        assert.notEqual(
            relayScanId('relay_area', PEER),
            pending.messageId,
            'a packet nothing references has not been delivered'
        );
        assert.ok(
            logged.some(entry =>
                JSON.stringify(entry).includes('Failed appending flow reference record')
            ),
            'the append failure should be reported'
        );

        //  ...and the retry delivers once the problem is gone.
        const retryErr = await runRelay(root);
        assert.ok(!retryErr, retryErr && retryErr.message);
        assert.equal(
            relayScanId('relay_area', PEER),
            pending.messageId,
            'and only then should that destination move on'
        );
    });

    it('holds the watermark back when the move into outbound fails', async function () {
        if ('win32' === process.platform) {
            return this.skip(); //  chmod() does not make a directory read-only
        }
        //  The failure mode the other test does NOT cover, and the one that
        //  actually happens: the outbound directory already exists, so
        //  fse.mkdirs is a silent no-op and the export gets all the way to
        //  moving the packet in before it fails. That branch used to log a
        //  warning and then report success, so the scan ID advanced past a
        //  packet left orphaned in the temp area and the mail was never
        //  offered again. See #818.
        const root = await freshRoot('move-fail-hold');
        await addImported({});
        await runRelay(root); //  seed

        const pending = await addImported({ origin: HUB, seenBy: '218/701' });

        //  Create the destination directory first, then take write permission
        //  away: mkdirs succeeds, the move does not.
        const outboundDir = path.join(root, 'outbound', 'outbound');
        await fsp.mkdir(outboundDir, { recursive: true });
        await fsp.chmod(outboundDir, 0o500);

        let err;
        try {
            err = await runRelay(root);
        } finally {
            await fsp.chmod(outboundDir, 0o700);
        }

        assert.ok(!err, 'the pass itself should not throw');
        assert.notEqual(
            relayScanId('relay_area', PEER),
            pending.messageId,
            'a packet that never left the temp area must come round again'
        );
        assert.equal(
            relayScanId('relay_area', HUB),
            pending.messageId,
            'the hub was the origin, had nothing to send, and is not held back by ' +
                "another destination's failure"
        );
        assert.ok(
            logged.some(entry =>
                JSON.stringify(entry).includes('Failed moving temporary outbound file')
            ),
            'the move failure should be reported'
        );

        //  ...and the retry actually delivers once the problem is fixed.
        const retryErr = await runRelay(root);
        assert.ok(!retryErr, retryErr && retryErr.message);
        assert.ok(
            (await flowFilesIn(root)).includes(flowName(PEER)),
            'the next pass should deliver what the failed one did not'
        );
        assert.equal(
            relayScanId('relay_area', PEER),
            pending.messageId,
            'and only then should that destination move on'
        );
    });

    it('holds the watermark back when an uplink fails', async function () {
        if ('win32' === process.platform) {
            return this.skip(); //  chmod() does not make a directory read-only
        }
        //  Provoke a real failure: make the outbound directory unwritable.
        const root = await freshRoot('fail-hold');
        await addImported({});
        await runRelay(root); //  seed

        const pending = await addImported({ origin: HUB, seenBy: '218/701' });
        const outbound = path.join(root, 'outbound');
        await fsp.mkdir(outbound, { recursive: true });
        await fsp.chmod(outbound, 0o500);

        let err;
        try {
            err = await runRelay(root);
        } finally {
            await fsp.chmod(outbound, 0o700);
        }

        assert.ok(!err, 'the pass itself should not throw');
        assert.notEqual(
            relayScanId('relay_area', PEER),
            pending.messageId,
            'mail that did not get out must come round again'
        );
        assert.ok(
            logged.some(entry =>
                JSON.stringify(entry).includes('EchoMail relay incomplete')
            ),
            'the failure should be reported, not swallowed'
        );
    });

    function flowName(address) {
        const m = /^\d+:(\d+)\/(\d+)$/.exec(address);
        return (
            Number(m[1]).toString(16).padStart(4, '0') +
            Number(m[2]).toString(16).padStart(4, '0') +
            '.clo'
        );
    }

    // ─── links that are not in the configuration (#752) ──────────────────────

    describe('with a node subscribed in the database', () => {
        const SUBSCRIBER = '1:218/705';
        const links = require('../core/ftn_area_links.js');
        let systemDb;
        let prevSystemDb;

        const subscription = {
            kind: links.Kinds.Echo,
            network: 'testnet',
            areaTag: 'TEST',
            address: SUBSCRIBER,
        };

        beforeEach(() => {
            const dbModule = require('../core/database.js');
            prevSystemDb = dbModule.dbs.system;
            systemDb = new Database(':memory:');
            links.createTable(systemDb);
            dbModule.dbs.system = systemDb;
            links.addSubscription(Object.assign({ addedBy: 'test' }, subscription));
        });

        afterEach(() => {
            require('../core/database.js').dbs.system = prevSystemDb;
            systemDb.close();
        });

        const stranded = () =>
            logged.filter(a => /owed to uplinks this area cannot send to/.test(a[1]));

        //  the text of every packet queued for |address|
        async function packetsFor(root, address) {
            const flow = path.join(root, 'outbound', 'outbound', flowName(address));
            const lines = (await fsp.readFile(flow, 'utf8')).split('\n').filter(Boolean);
            const texts = [];
            for (const line of lines) {
                texts.push(
                    (await fsp.readFile(line.replace(/^[\^#~-]/, ''))).toString('latin1')
                );
            }
            return texts.join('\n');
        }

        it('relays to it, without it being in the configured uplinks', async () => {
            const root = await freshRoot('subscribed');
            await addImported({});
            await runRelay(root); //  seed, the subscriber included

            const fresh = await addImported({ origin: HUB, seenBy: '218/701' });
            const err = await runRelay(root);

            assert.ok(!err, err && err.message);
            assert.ok(
                (await flowFilesIn(root)).includes(flowName(SUBSCRIBER)),
                'the subscriber should be sent the message'
            );
            assert.equal(relayScanId('relay_area', SUBSCRIBER), fresh.messageId);
            assert.deepEqual(
                RELAY_AREA.uplinks,
                [HUB, PEER, POINT, POINT2],
                "the configuration is the operator's"
            );
            assert.match(
                await packetsFor(root, PEER),
                /SEEN-BY: [^\r]*\b705\b/,
                'the others are told the subscriber has it'
            );
        });

        it('does not relay to it in an area it did not subscribe to', async () => {
            const root = await freshRoot('subscribed-elsewhere');
            await addImported({ areaTag: 'peers_area' });
            await runRelay(root);
            await addImported({ areaTag: 'peers_area', origin: HUB, seenBy: '218/701' });
            await runRelay(root);

            assert.ok(!(await flowFilesIn(root)).includes(flowName(SUBSCRIBER)));
            assert.equal(relayScanId('peers_area', SUBSCRIBER), undefined);
        });

        it('sends it what users write here', async () => {
            const root = await freshRoot('subscribed-local');
            await addLocal();
            const mod = makeModule(root);
            const err = await new Promise(resolve =>
                mod.performEchoMailExport(e => resolve(e))
            );

            assert.ok(!err, err && err.message);
            const files = await flowFilesIn(root);
            assert.ok(files.includes(flowName(SUBSCRIBER)), files.join(', '));
            assert.match(await packetsFor(root, HUB), /SEEN-BY: [^\r]*\b705\b/);
            assert.deepEqual(stranded(), []);
        });

        it('stops, and forgets the link, when the subscription is removed', async () => {
            const root = await freshRoot('unsubscribed');
            await addImported({});
            await runRelay(root); //  seed
            await addImported({ origin: HUB, seenBy: '218/701' });
            await runRelay(root);
            assert.notEqual(relayScanId('relay_area', SUBSCRIBER), undefined);

            const result = links.removeSubscription(subscription, {
                msgDb: testDb,
            });
            assert.equal(result.removed, true);
            assert.equal(result.watermarks, 1);
            assert.equal(relayScanId('relay_area', SUBSCRIBER), undefined);

            const flow = path.join(root, 'outbound', 'outbound', flowName(SUBSCRIBER));
            const before = await fsp.readFile(flow, 'utf8');
            await addImported({ origin: HUB, seenBy: '218/701' });
            const err = await runRelay(root);

            assert.ok(!err, err && err.message);
            assert.equal(await fsp.readFile(flow, 'utf8'), before, 'nothing new queued');
            assert.equal(relayScanId('relay_area', SUBSCRIBER), undefined);
            assert.deepEqual(stranded(), []);
        });

        it('says at startup what the database adds, and what it no longer uses', async () => {
            links.addSubscription(
                Object.assign({ addedBy: 'test' }, subscription, { areaTag: 'GONE' })
            );
            //  a file area's row is not counted: "oputil mb subs" does not
            //  show it
            links.addSubscription(
                Object.assign({ addedBy: 'test' }, subscription, {
                    kind: links.Kinds.File,
                    areaTag: 'SOME_FILES',
                })
            );
            const said = [];
            const prevInfo = loggerModule.log.info;
            loggerModule.log.info = (...a) => said.push(a);
            try {
                makeModule(
                    await freshRoot('diagnostics')
                ).logAreaSubscriptionDiagnostics();
            } finally {
                loggerModule.log.info = prevInfo;
            }

            const counted = said.find(a => /added to the configured links/.test(a[1]));
            assert.ok(counted, 'the subscriptions should be counted');
            assert.deepEqual(counted[0], { subscriptions: 2, areas: 2, nodes: 1 });

            const unused = logged.find(a => /kept but not used/.test(a[1]));
            assert.ok(unused, 'the subscription to an unconfigured area should be named');
            assert.deepEqual(unused[0], { subscriptions: 1, areas: ['testnet:GONE'] });
        });

        it('says nothing at startup when nobody subscribed', async () => {
            links.removeSubscription(subscription, { msgDb: testDb });
            const said = [];
            const prevInfo = loggerModule.log.info;
            loggerModule.log.info = (...a) => said.push(a);
            try {
                makeModule(
                    await freshRoot('diagnostics-none')
                ).logAreaSubscriptionDiagnostics();
            } finally {
                loggerModule.log.info = prevInfo;
            }
            assert.deepEqual(said, []);
            assert.deepEqual(logged, []);
        });

        // ─── an area with no uplinks of its own ──────────────────────────────

        const bareSubscription = Object.assign({}, subscription, { areaTag: 'BARE' });
        const runExport = root =>
            new Promise(resolve =>
                makeModule(root).performEchoMailExport(e => resolve(e))
            );

        it('exports an area without uplinks to the node that subscribed to it', async () => {
            links.addSubscription(Object.assign({ addedBy: 'test' }, bareSubscription));
            const root = await freshRoot('bare-subscribed');

            await addLocal('bare_area');
            assert.ok(!(await runExport(root)));
            await addImported({ areaTag: 'bare_area' });
            await runRelay(root); //  seed
            const fresh = await addImported({ areaTag: 'bare_area', seenBy: '218/701' });
            assert.ok(!(await runRelay(root)));

            assert.deepEqual(await flowFilesIn(root), [flowName(SUBSCRIBER)]);
            assert.equal(relayScanId('bare_area', SUBSCRIBER), fresh.messageId);
            assert.equal(BARE_AREA.uplinks, undefined, 'the configuration is untouched');
        });

        it('leaves an area without uplinks alone when nobody subscribed to it', async () => {
            const root = await freshRoot('bare-empty');
            await addLocal('bare_area');
            await addImported({ areaTag: 'bare_area' });

            assert.ok(!(await runExport(root)));
            assert.ok(!(await runRelay(root)));

            assert.deepEqual(await flowFilesIn(root), []);
            assert.equal(relayScanId('bare_area', SUBSCRIBER), undefined);
            assert.deepEqual(logged, []);
        });

        // ─── when the subscriptions cannot be read ───────────────────────────

        const exportScanId = areaTag => {
            const row = testDb
                .prepare(
                    `SELECT message_id FROM message_area_last_scan
                     WHERE scan_toss = 'ftn_bso' AND area_tag = ?;`
                )
                .get(areaTag);
            return row ? row.message_id : undefined;
        };
        //  a system database that fails to answer, then answers again
        const breakSubscriptions = () => {
            require('../core/database.js').dbs.system = {
                prepare() {
                    throw new Error('disk I/O error');
                },
            };
        };
        const mendSubscriptions = () => {
            require('../core/database.js').dbs.system = systemDb;
        };
        const unreadable = () =>
            logged.filter(a => /subscriptions could not be read; area left/.test(a[1]));

        it('leaves the area for the next scan, and exports it then', async () => {
            const root = await freshRoot('unreadable-export');
            const local = await addLocal();

            breakSubscriptions();
            assert.ok(!(await runExport(root)));
            assert.deepEqual(await flowFilesIn(root), [], 'nothing went to anybody');
            assert.equal(exportScanId('relay_area'), undefined, 'the watermark stayed');
            assert.ok(unreadable().length > 0);

            mendSubscriptions();
            assert.ok(!(await runExport(root)));
            assert.ok((await flowFilesIn(root)).includes(flowName(SUBSCRIBER)));
            assert.equal(exportScanId('relay_area'), local.messageId);
        });

        it('leaves the relay of the area for the next scan too', async () => {
            const root = await freshRoot('unreadable-relay');
            await addImported({});
            await runRelay(root); //  seed
            const fresh = await addImported({ origin: HUB, seenBy: '218/701' });
            const before = relayScanId('relay_area', PEER);

            breakSubscriptions();
            assert.ok(!(await runRelay(root)));
            assert.deepEqual(await flowFilesIn(root), []);
            assert.equal(relayScanId('relay_area', PEER), before, 'no watermark moved');
            assert.ok(unreadable().length > 0);

            mendSubscriptions();
            assert.ok(!(await runRelay(root)));
            assert.ok((await flowFilesIn(root)).includes(flowName(SUBSCRIBER)));
            assert.equal(relayScanId('relay_area', SUBSCRIBER), fresh.messageId);
        });

        it('leaves an immediate export of the area for the scan as well', async () => {
            const root = await freshRoot('unreadable-record');
            const mod = makeModule(root);
            mod.exportImmediate = true;
            const local = await addLocal();

            breakSubscriptions();
            mod.record(local);
            await new Promise(resolve => setImmediate(resolve));
            assert.deepEqual(await flowFilesIn(root), [], 'nothing went to anybody');
            assert.ok(unreadable().length > 0);

            //  the export scan finds the message unexported
            mendSubscriptions();
            assert.ok(!(await runExport(root)));
            assert.ok((await flowFilesIn(root)).includes(flowName(SUBSCRIBER)));
        });

        it('says so for an area without uplinks, which no scan reaches then', async () => {
            links.addSubscription(Object.assign({ addedBy: 'test' }, bareSubscription));
            const root = await freshRoot('unreadable-bare');
            await addLocal('bare_area');

            breakSubscriptions();
            assert.ok(!(await runExport(root)));
            assert.deepEqual(await flowFilesIn(root), []);
            assert.ok(
                unreadable().some(a => 'BARE' === a[0].areaTag),
                'the area is named in the warning'
            );

            mendSubscriptions();
            assert.ok(!(await runExport(root)));
            assert.ok((await flowFilesIn(root)).includes(flowName(SUBSCRIBER)));
        });

        it('starts from current mail when it subscribes again', async () => {
            const root = await freshRoot('resubscribed');
            await addImported({});
            await runRelay(root); //  seed
            links.removeSubscription(subscription, { msgDb: testDb });

            //  mail that passes while it is away
            await addImported({ origin: HUB, seenBy: '218/701' });
            await addImported({ origin: HUB, seenBy: '218/701' });
            await runRelay(root);

            links.addSubscription(Object.assign({ addedBy: 'test' }, subscription));
            const last = await addImported({ origin: HUB, seenBy: '218/701' });
            await runRelay(root); //  seeded again, at |last|

            assert.equal(relayScanId('relay_area', SUBSCRIBER), last.messageId);
            assert.ok(
                !(await flowFilesIn(root)).includes(flowName(SUBSCRIBER)),
                'what passed while it was away is not replayed'
            );
        });
    });
});
