'use strict';

//
//  Since the move to better-sqlite3, a duplicate key is reported with the
//  extended code (SQLITE_CONSTRAINT_UNIQUE, ...), not plain SQLITE_CONSTRAINT.
//  Code that compared the plain code took every duplicate for a failure.
//

const { strict: assert } = require('assert');
const Database = require('better-sqlite3');

const { isConstraintError, isDuplicateKeyError } = require('../core/database.js');

describe('isConstraintError()', function () {
    it('is true for what better-sqlite3 throws on a duplicate key', function () {
        const db = new Database(':memory:');
        db.exec('CREATE TABLE t (k TEXT PRIMARY KEY, u TEXT UNIQUE);');
        db.prepare('INSERT INTO t VALUES (?, ?);').run('a', 'x');

        let err;
        try {
            db.prepare('INSERT INTO t VALUES (?, ?);').run('b', 'x');
        } catch (e) {
            err = e;
        }
        db.close();

        assert.equal(err.code, 'SQLITE_CONSTRAINT_UNIQUE');
        assert.equal(isConstraintError(err), true);
    });

    it('is true for the plain code too, and false for anything else', function () {
        assert.equal(isConstraintError({ code: 'SQLITE_CONSTRAINT' }), true);
        assert.equal(isConstraintError({ code: 'SQLITE_CONSTRAINT_PRIMARYKEY' }), true);
        assert.equal(isConstraintError({ code: 'SQLITE_BUSY' }), false);
        assert.equal(isConstraintError({ code: 'DUPE_MSGID' }), false);
        assert.equal(isConstraintError(new Error('no code')), false);
        assert.equal(isConstraintError(null), false);
    });

    it('is still exported by boost_util for its existing callers', function () {
        const boostUtil = require('../core/activitypub/boost_util.js');
        assert.equal(boostUtil.isConstraintError, isConstraintError);
    });
});

describe('isDuplicateKeyError()', function () {
    //  what better-sqlite3 throws for |sql| run twice
    function errorFrom(schema, sql) {
        const db = new Database(':memory:');
        db.exec(schema);
        let err;
        try {
            db.exec(sql);
            db.exec(sql);
        } catch (e) {
            err = e;
        }
        db.close();
        return err;
    }

    it('is true for a duplicate UNIQUE or PRIMARY KEY', function () {
        const unique = errorFrom(
            'CREATE TABLE t (u TEXT UNIQUE);',
            "INSERT INTO t VALUES ('x');"
        );
        assert.equal(unique.code, 'SQLITE_CONSTRAINT_UNIQUE');
        assert.equal(isDuplicateKeyError(unique), true);

        const primary = errorFrom(
            'CREATE TABLE t (k INTEGER PRIMARY KEY);',
            'INSERT INTO t VALUES (1);'
        );
        assert.equal(primary.code, 'SQLITE_CONSTRAINT_PRIMARYKEY');
        assert.equal(isDuplicateKeyError(primary), true);

        assert.equal(isDuplicateKeyError({ code: 'SQLITE_CONSTRAINT' }), true);
    });

    it('is false for a row that could not be stored at all', function () {
        const notNull = errorFrom(
            'CREATE TABLE t (v TEXT NOT NULL);',
            'INSERT INTO t VALUES (NULL);'
        );
        assert.equal(notNull.code, 'SQLITE_CONSTRAINT_NOTNULL');
        assert.equal(isDuplicateKeyError(notNull), false);
        assert.equal(isConstraintError(notNull), true, 'still a constraint error');

        assert.equal(isDuplicateKeyError({ code: 'SQLITE_CONSTRAINT_CHECK' }), false);
        assert.equal(isDuplicateKeyError({ code: 'DUPE_MSGID' }), false);
        assert.equal(isDuplicateKeyError(null), false);
    });
});

describe('ActivityPub export — a duplicate is not a failure', function () {
    let ActivityPubScannerTosser;

    before(function () {
        ActivityPubScannerTosser =
            require('../core/scanner_tossers/activitypub.js').getModule;
    });

    function exporter() {
        const calls = [];
        const log = {};
        for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal']) {
            log[level] = (obj, msg) => calls.push({ level, msg });
        }
        const inst = Object.create(ActivityPubScannerTosser.prototype);
        inst.log = log;
        return { inst, calls };
    }

    it('logs a duplicate (SQLITE_CONSTRAINT_UNIQUE) as ignored, not as an error', function () {
        const { inst, calls } = exporter();
        const err = Object.assign(new Error('UNIQUE constraint failed'), {
            code: 'SQLITE_CONSTRAINT_UNIQUE',
        });
        inst._logExportResult(err, { messageId: 1 }, { id: 'https://example.com/a/1' });

        assert.deepEqual(
            calls.map(c => [c.level, c.msg]),
            [['debug', 'Ignoring duplicate']]
        );
    });

    it('logs a constraint failure other than a duplicate key as an error', function () {
        const { inst, calls } = exporter();
        const err = Object.assign(new Error('NOT NULL constraint failed'), {
            code: 'SQLITE_CONSTRAINT_NOTNULL',
        });
        inst._logExportResult(err, { messageId: 1 }, { id: 'https://example.com/a/1' });

        assert.deepEqual(
            calls.map(c => c.level),
            ['error']
        );
    });

    it('still logs any other failure as an error', function () {
        const { inst, calls } = exporter();
        inst._logExportResult(
            Object.assign(new Error('disk I/O'), { code: 'SQLITE_IOERR' }),
            {
                messageId: 1,
            }
        );

        assert.deepEqual(
            calls.map(c => c.level),
            ['error']
        );
    });
});
