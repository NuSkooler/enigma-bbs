'use strict';

//
//  "Messages addressed to me, in every area": findMessages() with toUserName,
//  as my_messages uses it (the user name and the real name, newest first).
//
//  Its test is to_user_name LIKE ?, and with no index on the name it read
//  every message, body included: ~15 s on a 300k-message base not in cache,
//  with the whole process waiting on it. message_by_to_user_name_index is
//  NOCASE, which is what lets SQLite answer a LIKE from an index. These check
//  that the planner takes it and that it never changes an answer: case,
//  LIKE wildcards in names, names that only share a prefix, private mail and
//  the other filters findMessages() combines with it.
//

const { strict: assert } = require('assert');
const Database = require('better-sqlite3');

const INDEX_NAME = 'message_by_to_user_name_index';

function indexNames(db) {
    return db
        .prepare(
            `SELECT name FROM sqlite_master
            WHERE type = 'index' AND tbl_name = 'message' ORDER BY name;`
        )
        .all()
        .map(r => r.name);
}

let nextUuid = 1;
function addMessage(db, areaTag, toUserName, ts) {
    return db
        .prepare(
            `INSERT INTO message (area_tag, message_uuid, to_user_name, from_user_name,
                subject, message, modified_timestamp)
            VALUES (?, ?, ?, 'Someone', 's', 'b', ?);`
        )
        .run(areaTag, `u-${nextUuid++}`, toUserName, ts).lastInsertRowid;
}

describe('message addressee index', function () {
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
            addMessage(db, 'a', 'Somebody', '2026-01-01T00:00:00.000+00:00');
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

    describe('findMessages() by addressee', () => {
        let db;
        let prevMessageDb;
        let Message;
        let captured;
        let realPrepare;

        const Names = [
            'NuSkooler',
            'nuskooler',
            'NUSKOOLER',
            'NuSkooler2',
            'NuSkoole',
            'Bryan Ashby',
            'bryan ashby',
            'Bryan  Ashby',
            'Ann_Smith',
            'AnnXSmith',
            '50%Off',
            '50 Off',
            'All',
            'Sysop',
            '',
        ];
        const Areas = ['general', 'other', 'private_mail'];

        before(() => {
            //  message.js captures dbs.message at load: swap the database in,
            //  then load a fresh copy (and drop it again afterwards).
            const dbModule = require('../core/database.js');
            prevMessageDb = dbModule.dbs.message;
            db = new Database(':memory:');
            initMessageDatabase(db);
            dbModule.dbs.message = db;

            let day = 1;
            for (const name of Names) {
                for (const areaTag of Areas) {
                    const ts = `2026-09-${String((day % 28) + 1).padStart(2, '0')}T12:00:00.000+00:00`;
                    day += 3;
                    addMessage(db, areaTag, name, ts);
                }
            }

            captured = [];
            realPrepare = db.prepare.bind(db);
            db.prepare = sql => {
                captured.push(sql);
                return realPrepare(sql);
            };

            delete require.cache[require.resolve('../core/message.js')];
            Message = require('../core/message.js');
        });

        after(() => {
            delete require.cache[require.resolve('../core/message.js')];
            require('../core/database.js').dbs.message = prevMessageDb;
            db.close();
        });

        function find(filter) {
            return new Promise((resolve, reject) => {
                Message.findMessages(
                    Object.assign({ resultType: 'id', sort: 'modTimestamp' }, filter),
                    (err, ids) => (err ? reject(err) : resolve(ids))
                );
            });
        }

        //  the same SQL with the index ruled out: what the answer was before
        function withoutIndex(sql, params) {
            const plain = sql.replace(/FROM message m\b/, 'FROM message m NOT INDEXED');
            assert.notEqual(plain, sql, sql);
            return realPrepare(plain)
                .all(...params)
                .map(r => r.message_id);
        }

        function lastFindSql() {
            const sql = captured.filter(s => /to_user_name LIKE/.test(s)).pop();
            assert.ok(sql, 'no to_user_name LIKE query was prepared');
            return sql;
        }

        it("uses the index for my_messages' query", async () => {
            captured.length = 0;
            await find({
                toUserName: ['NuSkooler', 'Bryan Ashby'],
                resultType: 'messageList',
                limit: 1024 * 16,
            });
            const sql = lastFindSql().replace(/;\s*$/, '');
            const plan = realPrepare(`EXPLAIN QUERY PLAN ${sql}`)
                .all('private_mail', 'NuSkooler', 'Bryan Ashby', 1024 * 16)
                .map(r => r.detail)
                .join('\n');
            assert.match(plan, new RegExp(`USING INDEX ${INDEX_NAME}`), plan);
            assert.doesNotMatch(plan, /SCAN m\b/, plan);
        });

        const Cases = [
            { toUserName: 'NuSkooler' },
            { toUserName: 'nuskooler' },
            { toUserName: ['NuSkooler', 'Bryan Ashby'] },
            { toUserName: ['bryan ashby', 'NUSKOOLER'] },
            { toUserName: 'Ann_Smith' },
            { toUserName: '50%Off' },
            { toUserName: 'NuSkoole' },
            { toUserName: 'Nobody' },
            { toUserName: 'NuSkooler', areaTag: 'general' },
            { toUserName: 'NuSkooler', areaTag: ['general', 'private_mail'] },
            { toUserName: 'NuSkooler', newerThanMessageId: 10 },
            { toUserName: ['NuSkooler', 'Bryan Ashby'], limit: 3 },
            { toUserName: 'NuSkooler', order: 'ascending' },
        ];

        for (const c of Cases) {
            it(`answers as without the index: ${JSON.stringify(c)}`, async () => {
                captured.length = 0;
                const ids = await find(c);
                const sql = lastFindSql();

                //  rebuild the bound values in clause order, as findMessages() does
                const params = [];
                if (c.areaTag) {
                    params.push(
                        ...[].concat(c.areaTag).filter(t => 'private_mail' !== t)
                    );
                } else {
                    params.push('private_mail');
                }
                params.push(...[].concat(c.toUserName));
                if (c.newerThanMessageId) {
                    params.push(c.newerThanMessageId);
                }
                if (c.limit) {
                    params.push(c.limit);
                }

                assert.deepEqual(ids, withoutIndex(sql, params));
                //  and never anything from private mail
                for (const id of ids) {
                    const row = realPrepare(
                        'SELECT area_tag FROM message WHERE message_id = ?'
                    ).get(id);
                    assert.notEqual(row.area_tag, 'private_mail');
                }
            });
        }

        it('matches names case-insensitively, and only whole names', async () => {
            const ids = await find({ toUserName: 'nuskooler' });
            const names = ids.map(
                id =>
                    realPrepare(
                        'SELECT to_user_name FROM message WHERE message_id = ?'
                    ).get(id).to_user_name
            );
            assert.deepEqual([...new Set(names)].sort(), [
                'NUSKOOLER',
                'NuSkooler',
                'nuskooler',
            ]);
        });
    });
});
