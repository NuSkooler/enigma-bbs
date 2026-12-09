'use strict';

//
//  "The lowest message ID in an area dated after X": a new scan floor, in
//  getMessageAreaStats() and getMessageIdNewerThanTimestampByArea().
//
//  Its DATETIME() comparison cannot use an index, so on its own it read each
//  message of the area, body included, to get at its date: seconds a call on
//  a 300k-message base with a recent floor. A range on the plain column in
//  front of it lets message_by_area_tag_modified_timestamp_index answer.
//  These check that the planner takes the index, and that the range never
//  changes an answer: it is compared with the bare DATETIME() query over
//  dates in many offsets and both stored forms, around many floors.
//

const { strict: assert } = require('assert');
const Database = require('better-sqlite3');
const moment = require('moment');

const INDEX_NAME = 'message_by_area_tag_modified_timestamp_index';

function indexNames(db) {
    return db
        .prepare(
            `SELECT name FROM sqlite_master
            WHERE type = 'index' AND tbl_name = 'message' ORDER BY name;`
        )
        .all()
        .map(r => r.name);
}

function queryPlan(db, sql, params) {
    const stmt = db.prepare(`EXPLAIN QUERY PLAN ${sql.replace(/;\s*$/, '')}`);
    return stmt
        .all(...params)
        .map(r => r.detail)
        .join('\n');
}

let nextUuid = 1;
function addMessage(db, areaTag, ts) {
    db.prepare(
        `INSERT INTO message (area_tag, message_uuid, to_user_name, from_user_name,
            subject, message, modified_timestamp)
        VALUES (?, ?, 'All', 'Me', 's', 'b', ?);`
    ).run(areaTag, `u-${nextUuid++}`, ts);
}

describe('message area/date index', function () {
    let initMessageDatabase;

    before(() => {
        ({ initMessageDatabase } = require('../core/database.js'));
    });

    it('is created on a new database', () => {
        const db = new Database(':memory:');
        try {
            initMessageDatabase(db);
            assert.ok(indexNames(db).includes(INDEX_NAME), indexNames(db).join(', '));
        } finally {
            db.close();
        }
    });

    it('is added to an existing database at its next start', () => {
        const db = new Database(':memory:');
        try {
            initMessageDatabase(db);
            db.exec(`DROP INDEX ${INDEX_NAME};`);
            addMessage(db, 'a', '2026-01-01T00:00:00.000+00:00');
            assert.ok(!indexNames(db).includes(INDEX_NAME));

            initMessageDatabase(db);

            assert.ok(indexNames(db).includes(INDEX_NAME));
            assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
            initMessageDatabase(db);
            assert.equal(indexNames(db).filter(n => INDEX_NAME === n).length, 1);
        } finally {
            db.close();
        }
    });

    describe('queries', () => {
        let db;
        let prevMessageDb;
        let MessageArea;
        let captured;
        let realPrepare;

        //  dates in every offset ENiGMA can be handed, both stored forms, and
        //  around each floor: on it, a second either side, a day either side
        const Offsets = ['-12:00', '-09:30', '-06:00', '+00:00', '+05:45', '+14:00'];
        const Floors = [
            '2026-09-10T00:00:00.000+00:00',
            '2026-09-09T18:00:00.000-06:00',
            '2026-09-10T13:59:59.000+14:00',
            '2026-09-09T12:00:00.000-12:00',
        ];
        const Areas = ['general', 'other'];

        before(() => {
            //  message_area.js captures dbs.message at load: swap the database
            //  in, then load a fresh copy (and drop it again afterwards).
            const dbModule = require('../core/database.js');
            prevMessageDb = dbModule.dbs.message;
            db = new Database(':memory:');
            initMessageDatabase(db);
            dbModule.dbs.message = db;

            const shifts = [
                -86401, -86400, -86399, -3600, -2, -1, 0, 1, 2, 3600, 86399, 86400,
            ];
            let i = 0;
            for (const floor of Floors) {
                const base = moment.parseZone(floor);
                for (const shift of shifts) {
                    for (const offset of Offsets) {
                        const m = base.clone().add(shift, 'seconds').utcOffset(offset);
                        const areaTag = Areas[i++ % Areas.length];
                        addMessage(db, areaTag, m.format('YYYY-MM-DDTHH:mm:ss.SSSZ'));
                        //  the SQLite form, as DATETIME() would store it
                        addMessage(db, areaTag, m.utc().format('YYYY-MM-DD HH:mm:ss'));
                    }
                }
            }

            captured = [];
            realPrepare = db.prepare.bind(db);
            db.prepare = sql => {
                captured.push(sql);
                return realPrepare(sql);
            };

            delete require.cache[require.resolve('../core/message_area.js')];
            MessageArea = require('../core/message_area.js');
        });

        after(() => {
            delete require.cache[require.resolve('../core/message_area.js')];
            require('../core/database.js').dbs.message = prevMessageDb;
            db.close();
        });

        function bareAnswer(areaTag, floor) {
            const row = realPrepare(
                `SELECT MIN(message_id) AS message_id FROM message
                WHERE area_tag = ? AND DATETIME(modified_timestamp) > DATETIME(?, '+1 seconds');`
            ).get(areaTag, floor);
            return (row && row.message_id) || null;
        }

        function newerThan(areaTag, floor) {
            return new Promise((resolve, reject) => {
                MessageArea.getMessageIdNewerThanTimestampByArea(
                    areaTag,
                    floor,
                    (err, id) => (err ? reject(err) : resolve(id))
                );
            });
        }

        it('getMessageIdNewerThanTimestampByArea() uses the index', async () => {
            captured.length = 0;
            await newerThan('general', Floors[0]);
            const sql = captured.filter(s => /MIN\(message_id/.test(s)).pop();
            assert.ok(sql, 'no MIN(message_id) query was prepared');
            const plan = queryPlan(db, sql, ['general', { ts: Floors[0] }]);
            assert.match(plan, new RegExp(`USING COVERING INDEX ${INDEX_NAME}`), plan);
        });

        it('getMessageAreaStats() uses it for the floor', async () => {
            captured.length = 0;
            const user = {
                userId: 1,
                username: 'anne',
                getProperty: name =>
                    'newscan_min_timestamp' === name ? Floors[0] : undefined,
            };
            await new Promise((resolve, reject) =>
                MessageArea.getMessageAreaStats(user, ['general'], err =>
                    err ? reject(err) : resolve()
                )
            );
            const sql = captured.filter(s => /floor_min_id/.test(s)).pop();
            assert.ok(sql, 'the stats query was not prepared');
            const plan = queryPlan(db, sql, [
                {
                    areas: JSON.stringify([['general', 'general', 'general', 0]]),
                    toUserIdMeta: 'local_to_user_id',
                    userIdText: '1',
                    userId: 1,
                    floor: Floors[0],
                    toUserName: 'anne',
                },
            ]);
            assert.match(plan, new RegExp(`COVERING INDEX ${INDEX_NAME}`), plan);
        });

        it('answers as the bare DATETIME() comparison does, for every floor', async () => {
            const floors = [...Floors];
            //  each stored date as a floor too, in both forms
            for (const r of realPrepare(
                'SELECT modified_timestamp AS ts FROM message;'
            ).all()) {
                floors.push(r.ts);
            }
            let compared = 0;
            for (const floor of floors) {
                for (const areaTag of [...Areas, 'missing']) {
                    assert.equal(
                        await newerThan(areaTag, floor),
                        bareAnswer(areaTag, floor),
                        `${areaTag} after ${floor}`
                    );
                    ++compared;
                }
            }
            assert.ok(compared > 1000, `only ${compared} compared`);
        });
    });
});
