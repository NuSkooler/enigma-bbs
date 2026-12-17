/* jslint node: true */
'use strict';

const fileDb = require('./database.js').dbs.file;
const Errors = require('./enig_error.js').Errors;
const { getISOTimestampString, coerceToText } = require('./database.js');
const Config = require('./config.js').get;
const { safeMoveFile } = require('./file_util.js');

//  deps
const async = require('async');
const _ = require('lodash');
const paths = require('path');
const { unlink, readFile } = require('graceful-fs');
const crypto = require('crypto');
const moment = require('moment');

const FILE_TABLE_MEMBERS = [
    'file_id',
    'area_tag',
    'file_sha256',
    'file_name',
    'storage_tag',
    'storage_tag_rel_path',
    'desc',
    'desc_long',
    'upload_timestamp',
];

const FILE_WELL_KNOWN_META = {
    //  name -> *read* converter, if any
    upload_by_username: null,
    upload_by_user_id: u => parseInt(u) || 0,
    file_md5: null,
    file_sha1: null,
    file_crc32: null,
    est_release_year: y => parseInt(y) || new Date().getFullYear(),
    dl_count: d => parseInt(d) || 0,
    byte_size: b => parseInt(b) || 0,
    archive_type: null,
    short_file_name: null, //  e.g. DOS 8.3 filename, avail in some scenarios such as TIC import
    tic_origin: null, //  TIC "Origin"
    tic_desc: null, //  TIC "Desc"
    tic_ldesc: null, //  TIC "Ldesc" joined by '\n'
    session_temp_dl: v => (parseInt(v) ? true : false),
    desc_sauce: s => JSON.parse(s) || {},
    desc_long_sauce: s => JSON.parse(s) || {},
    //  file scanning (#291); see core/file_scanner.js
    scan_result: null, //  a file_scanner Verdicts value: clean, skipped, ...
    scanned_at: null, //  ISO 8601 timestamp
    scanner: null, //  scanner name(s) that ran, comma separated
    scan_signature: null, //  what an infected verdict found (rescan)
    rescan_attempted_at: null, //  ISO 8601: last rescan attempt, whatever came of it
    quarantine_released_at: null, //  ISO 8601: released from quarantine (oputil)
    quarantine_released_by: null, //  the operator who released it
};

//
//  Meta a file scan owns (#291). Only the scan writers set these: a new
//  entry's scanFile() verdict, the rescan and mark-safe (replaceMetaValues()),
//  and quarantine release. See persist() for what an update does with them.
//
const SCAN_META_NAMES = [
    'scan_result',
    'scanned_at',
    'scanner',
    'scan_signature',
    'rescan_attempted_at',
];

//  scan_result of an entry a scan or rescan found something in
const INFECTED_SCAN_RESULT = 'infected';

//
//  Applies one file_meta row to |entry|.meta. Meta are meant to be single
//  valued, but file_meta is UNIQUE on (file_id, meta_name, meta_value), so an
//  older database can hold two rows for one name and the last one read would
//  win. For scan_result that must not be a coin toss: an 'infected' row wins
//  over any other, the same answer findFiles({ excludeInfected }) and
//  getInfectedFileIds() give, so an entry is never hidden by one and shown by
//  the other.
//
function applyMetaRow(entry, name, value) {
    if (
        'scan_result' === name &&
        INFECTED_SCAN_RESULT === entry.meta.scan_result &&
        entry.meta.scan_result !== value
    ) {
        return;
    }
    const conv = FILE_WELL_KNOWN_META[name];
    entry.meta[name] = conv ? conv(value) : value;
}

//
//  The infected test as SQL, for a file row aliased |alias|. Any 'infected'
//  scan_result row counts (see applyMetaRow()).
//
function infectedExistsSql(alias) {
    return `EXISTS (
        SELECT 1
        FROM file_meta im
        WHERE im.file_id = ${alias}.file_id
            AND im.meta_name = 'scan_result'
            AND im.meta_value = '${INFECTED_SCAN_RESULT}'
    )`;
}

//
//  A SQLite LIKE pattern from a DOS style glob ('*' and '?').
//
//  Two layers of escaping meet here and the order is the whole of it: escape
//  what the caller meant literally, then introduce our own wildcards. Doing it
//  the other way -- converting first and running the result through an escaper
//  -- turns every wildcard back into a literal, which is what sanitizeString()
//  did to a TIC's "Replaces": "NODELIST.*" became LIKE 'NODELIST.\%', and with
//  no ESCAPE clause SQLite read that backslash literally and matched nothing.
//
//  Callers pair this with ESCAPE '\'.
//
function likePatternFromGlob(glob) {
    return (
        String(glob)
            //  Control characters, which sanitizeString() escaped and this
            //  does not. A TIC's "Replaces" is never run through
            //  isSafeFileName(), unlike File/Lfile/Fullname, so a peer can
            //  send one carrying anything.
            //
            //  Since #868 the pattern is a bound parameter rather than
            //  statement text, so a NUL can no longer truncate the query --
            //  the hazard this originally guarded against. Kept because none
            //  of these can legitimately appear in a DOS 8.3 name, so a
            //  pattern carrying one is malformed and has no business being
            //  handed to LIKE as written.
            // eslint-disable-next-line no-control-regex
            .replace(/[\u0000-\u001f\u007f]/g, '')
            //  LIKE metacharacters, and the escape character itself. Whatever
            //  the caller wrote here, they meant literally.
            .replace(/[\\%_]/g, c => `\\${c}`)
            //  ...then the glob's own wildcards, which must stay live.
            //  https://www.sqlite.org/lang_expr.html
            .replace(/\*/g, '%')
            .replace(/\?/g, '_')
    );
}

//
//  Columns a caller may sort by. A sort names a column and so cannot be a bound
//  parameter; this is the allow-list that keeps the one remaining interpolation
//  in findFiles() from being open-ended.
//
const SORTABLE_FILE_COLUMNS = [
    'file_id',
    'area_tag',
    'file_name',
    'storage_tag',
    'desc',
    'desc_long',
    'upload_timestamp',
];

//
//  |hashTags| as a new Set of trimmed, non-empty tags: from a string
//  ("a,b" or "a b", as areas and users type them), an array or a Set. Null
//  for anything else, so callers can keep what they have.
//
function toHashTagSet(hashTags) {
    let tags;
    if (_.isString(hashTags)) {
        tags = hashTags.split(/[\s,]+/);
    } else if (Array.isArray(hashTags) || hashTags instanceof Set) {
        tags = Array.from(hashTags);
    } else {
        return null;
    }

    return new Set(
        tags
            .map(tag => (_.isString(tag) || _.isFinite(tag) ? String(tag).trim() : ''))
            .filter(tag => tag.length > 0)
    );
}

module.exports = class FileEntry {
    constructor(options) {
        options = options || {};

        this.fileId = options.fileId || 0;
        this.areaTag = options.areaTag || '';
        this.meta = Object.assign({ dl_count: 0 }, options.meta);
        //  Areas give hashTags as a string ("a,b"), an array or a Set; a
        //  string kept as is would be iterated as single characters
        this.hashTags = toHashTagSet(options.hashTags) || new Set();
        this.fileName = options.fileName;
        this.storageTag = options.storageTag;
        this.fileSha256 = options.fileSha256;
        this.relPath = options.relPath || null;
    }

    static loadBasicEntry(fileId, dest, cb) {
        dest = dest || {};

        try {
            const file = fileDb
                .prepare(
                    `SELECT ${FILE_TABLE_MEMBERS.join(', ')}
                    FROM file
                    WHERE file_id=?
                    LIMIT 1;`
                )
                .get(fileId);

            if (!file) {
                return cb(Errors.DoesNotExist('No file is available by that ID'));
            }

            FILE_TABLE_MEMBERS.forEach(prop => {
                dest[_.camelCase(prop)] = file[prop];
            });
            //  expose storage_tag_rel_path under the canonical internal name
            dest.relPath = file.storage_tag_rel_path || null;

            return cb(null, dest);
        } catch (err) {
            return cb(err);
        }
    }

    load(fileId, cb) {
        const self = this;

        async.series(
            [
                function loadBasicEntry(callback) {
                    FileEntry.loadBasicEntry(fileId, self, callback);
                },
                function loadMeta(callback) {
                    return self.loadMeta(callback);
                },
                function loadHashTags(callback) {
                    return self.loadHashTags(callback);
                },
                function loadUserRating(callback) {
                    return self.loadRating(callback);
                },
            ],
            err => {
                return cb(err);
            }
        );
    }

    persist(isUpdate, cb) {
        if (!cb && _.isFunction(isUpdate)) {
            cb = isUpdate;
            isUpdate = false;
        }

        const self = this;

        if (isUpdate && !self.fileId) {
            return cb(
                Errors.Invalid(
                    'Cannot update file entry without an existing "fileId" member'
                )
            );
        }

        function persistToDb(err) {
            if (err) {
                return cb(err);
            }

            //
            //  Two kinds of update (#291):
            //
            //  - an EDIT: this object came from the database (load(),
            //    findByFileNameWildcard()) or was persisted by it, so it knows
            //    what the entry holds. Meta, ratings and web batch rows the
            //    object does not mention stay; see the scan meta rule below.
            //    (fb desc, the desc editor, fb scan's dupe update)
            //
            //  - a REPLACE: a fresh entry for new bytes under an old file ID
            //    (a TIC "Replaces", say), which never loaded the old one.
            //    Nothing the old entry had says anything about the new file
            //    -- least of all its scan result -- so its meta, user ratings
            //    and web batch rows go first, as the REPLACE INTO file's
            //    foreign key cascade used to do, and the object's are written.
            //
            const isReplace = isUpdate && !self.loadedScanMeta;

            try {
                fileDb.transaction(() => {
                    if (isUpdate) {
                        //
                        //  An upsert, never a REPLACE: REPLACE deletes the
                        //  row first, and with foreign keys on that cascades
                        //  to every file_meta, file_hash_tag and
                        //  file_user_rating row of the entry -- user ratings
                        //  lost on any edit, and the scan meta below that is
                        //  deliberately not rewritten gone with it. What a
                        //  replace must drop, it drops by name below.
                        //
                        fileDb
                            .prepare(
                                `INSERT INTO file (file_id, area_tag, file_sha256, file_name, storage_tag, storage_tag_rel_path, desc, desc_long, upload_timestamp)
                                VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
                                ON CONFLICT(file_id) DO UPDATE SET
                                    area_tag = excluded.area_tag,
                                    file_sha256 = excluded.file_sha256,
                                    file_name = excluded.file_name,
                                    storage_tag = excluded.storage_tag,
                                    storage_tag_rel_path = excluded.storage_tag_rel_path,
                                    desc = excluded.desc,
                                    desc_long = excluded.desc_long,
                                    upload_timestamp = excluded.upload_timestamp;`
                            )
                            .run(
                                self.fileId,
                                self.areaTag,
                                self.fileSha256,
                                self.fileName,
                                self.storageTag,
                                self.relPath || null,
                                self.desc,
                                self.descLong,
                                getISOTimestampString()
                            );
                    } else {
                        const info = fileDb
                            .prepare(
                                `REPLACE INTO file (area_tag, file_sha256, file_name, storage_tag, storage_tag_rel_path, desc, desc_long, upload_timestamp)
                                VALUES(?, ?, ?, ?, ?, ?, ?, ?);`
                            )
                            .run(
                                self.areaTag,
                                self.fileSha256,
                                self.fileName,
                                self.storageTag,
                                self.relPath || null,
                                self.desc,
                                self.descLong,
                                getISOTimestampString()
                            );
                        self.fileId = info.lastInsertRowid;
                    }

                    if (isReplace) {
                        for (const table of [
                            'file_meta',
                            'file_user_rating',
                            'file_web_serve_batch',
                        ]) {
                            fileDb
                                .prepare(`DELETE FROM ${table} WHERE file_id = ?;`)
                                .run(self.fileId);
                        }
                    }

                    const metaStmt = fileDb.prepare(
                        `REPLACE INTO file_meta (file_id, meta_name, meta_value)
                        VALUES (?, ?, ?);`
                    );
                    const delMetaStmt = fileDb.prepare(
                        `DELETE FROM file_meta
                        WHERE file_id = ? AND meta_name = ?;`
                    );
                    for (const [n, v] of Object.entries(self.meta)) {
                        if (isUpdate) {
                            //
                            //  Scan meta on an update (#291). A value this
                            //  entry was loaded (or last persisted) with and
                            //  still holds is left alone: a rescan or
                            //  mark-safe may have changed it since, and
                            //  writing the stale copy back would undo that
                            //  -- worst of all, a stale 'clean' unhiding an
                            //  entry flagged infected.
                            //
                            if (
                                SCAN_META_NAMES.includes(n) &&
                                self.loadedScanMeta &&
                                _.isEqual(self.loadedScanMeta[n], v)
                            ) {
                                continue;
                            }
                            //  Meta are single valued: a new value replaces
                            //  every row of that name rather than adding one
                            //  beside it (file_meta is UNIQUE on name *and*
                            //  value), so an old 'infected' cannot linger
                            //  beside a fresh verdict.
                            delMetaStmt.run(self.fileId, n);
                        }
                        if (!_.isNil(v)) {
                            metaStmt.run(self.fileId, n, coerceToText(v));
                        }
                    }

                    //  a new verdict without a signature (clean, skipped) leaves
                    //  no old one behind
                    if (
                        isUpdate &&
                        !_.isNil(self.meta.scan_result) &&
                        !(
                            self.loadedScanMeta &&
                            _.isEqual(
                                self.loadedScanMeta.scan_result,
                                self.meta.scan_result
                            )
                        ) &&
                        !_.has(self.meta, 'scan_signature')
                    ) {
                        delMetaStmt.run(self.fileId, 'scan_signature');
                    }

                    //  |hashTags| is the whole set: on an update, tags it no
                    //  longer has go (what the cascade used to do)
                    if (isUpdate) {
                        fileDb
                            .prepare('DELETE FROM file_hash_tag WHERE file_id = ?;')
                            .run(self.fileId);
                    }
                    const insertTagStmt = fileDb.prepare(
                        `INSERT OR IGNORE INTO hash_tag (hash_tag) VALUES (?);`
                    );
                    const insertFileTagStmt = fileDb.prepare(
                        `REPLACE INTO file_hash_tag (hash_tag_id, file_id)
                        VALUES (
                            (SELECT hash_tag_id FROM hash_tag WHERE hash_tag = ?),
                            ?
                        );`
                    );
                    for (const hashTag of self.hashTags) {
                        insertTagStmt.run(hashTag);
                        insertFileTagStmt.run(hashTag, self.fileId);
                    }
                })();

                //  what the database now holds, as far as this entry knows
                self.loadedScanMeta = _.pick(self.meta, SCAN_META_NAMES);

                return cb(null);
            } catch (transErr) {
                return cb(transErr);
            }
        }

        if (self.fileSha256) {
            return persistToDb(null);
        }

        if (isUpdate) {
            return cb(
                Errors.MissingParam('fileSha256 property must be set for updates!')
            );
        }

        readFile(self.filePath, (err, data) => {
            if (err) {
                return persistToDb(err);
            }

            const sha256 = crypto.createHash('sha256');
            sha256.update(data);
            self.fileSha256 = sha256.digest('hex');
            return persistToDb(null);
        });
    }

    static getAreaStorageDirectoryByTag(storageTag) {
        const config = Config();
        const storageLocation = storageTag && config.fileBase.storageTags[storageTag];
        //  strip trailing /* for wildcard tags — the base dir is what we resolve to
        const normalized = (storageLocation || '').replace(/\/\*$/, '');

        //  absolute paths as-is
        if (normalized && '/' === normalized.charAt(0)) {
            return normalized;
        }

        //  relative to |areaStoragePrefix|
        return paths.join(config.fileBase.areaStoragePrefix, normalized);
    }

    get filePath() {
        const storageDir = paths.resolve(
            FileEntry.getAreaStorageDirectoryByTag(this.storageTag)
        );
        const resolved = paths.resolve(
            storageDir,
            this.relPath || '',
            this.fileName || ''
        );
        //  guard against a crafted storage_tag_rel_path escaping the storage root
        if (resolved !== storageDir && !resolved.startsWith(storageDir + paths.sep)) {
            throw new Error(`Path traversal detected for file_id ${this.fileId}`);
        }
        return resolved;
    }

    static quickCheckExistsByPath(fullPath, storageTag, relPath, cb) {
        try {
            const row = fileDb
                .prepare(
                    `SELECT COUNT() AS count
                    FROM file
                    WHERE file_name = ? AND storage_tag = ? AND storage_tag_rel_path IS ?
                    LIMIT 1;`
                )
                .get(paths.basename(fullPath), storageTag, relPath || null);
            return cb(null, row.count > 0);
        } catch (err) {
            return cb(err);
        }
    }

    static persistUserRating(fileId, userId, rating, cb) {
        try {
            fileDb
                .prepare(
                    `REPLACE INTO file_user_rating (file_id, user_id, rating)
                    VALUES (?, ?, ?);`
                )
                .run(fileId, userId, rating);
            return cb(null);
        } catch (err) {
            return cb(err);
        }
    }

    static removeUserRatings(userId, cb) {
        try {
            fileDb
                .prepare(
                    `DELETE FROM file_user_rating
                    WHERE user_id = ?;`
                )
                .run(userId);
            return cb(null);
        } catch (err) {
            return cb(err);
        }
    }

    static persistMetaValue(fileId, name, value, cb) {
        try {
            fileDb
                .prepare(
                    `REPLACE INTO file_meta (file_id, meta_name, meta_value)
                    VALUES (?, ?, ?);`
                )
                .run(fileId, name, coerceToText(value));
            return cb(null);
        } catch (err) {
            return cb(err);
        }
    }

    static incrementAndPersistMetaValue(fileId, name, incrementBy, cb) {
        incrementBy = incrementBy || 1;
        try {
            fileDb
                .prepare(
                    `UPDATE file_meta
                    SET meta_value = meta_value + ?
                    WHERE file_id = ? AND meta_name = ?;`
                )
                .run(incrementBy, fileId, name);
            if (cb) {
                return cb(null);
            }
        } catch (err) {
            if (cb) {
                return cb(err);
            }
        }
    }

    //
    //  Sets single-valued meta: every existing row for each name in |values|
    //  is replaced by the one value given, in one transaction. A null or
    //  undefined value removes the name.
    //
    //  persistMetaValue() cannot do that: file_meta is UNIQUE on (file_id,
    //  meta_name, meta_value), so its REPLACE adds a second row for a new
    //  value rather than replacing the old one, and loadMeta() then keeps
    //  whichever row it reads last.
    //
    static replaceMetaValues(fileId, values, cb) {
        try {
            const del = fileDb.prepare(
                `DELETE FROM file_meta
                WHERE file_id = ? AND meta_name = ?;`
            );
            const ins = fileDb.prepare(
                `INSERT INTO file_meta (file_id, meta_name, meta_value)
                VALUES (?, ?, ?);`
            );
            fileDb.transaction(() => {
                for (const [name, value] of Object.entries(values)) {
                    del.run(fileId, name);
                    if (!_.isNil(value)) {
                        ins.run(fileId, name, coerceToText(value));
                    }
                }
            })();
            return cb(null);
        } catch (err) {
            return cb(err);
        }
    }

    //
    //  Entries for a file base rescan (#291): those in |areaTags|, plus those
    //  in |fileIds|, never those in |excludeAreaTags|. Neither areaTags nor
    //  fileIds given: none. Calls back (err, [ { fileId, fileName, scannedAt,
    //  attemptedAt, scanResult } ]): the scanned_at, rescan_attempted_at and
    //  scan_result meta (the latest, should there be more than one row), or
    //  null where an entry has none.
    //
    static getRescanCandidates(filter, cb) {
        const areaTags = (filter.areaTags || []).filter(_.isString);
        const fileIds = (filter.fileIds || []).filter(_.isFinite);
        const excludeAreaTags = (filter.excludeAreaTags || []).filter(_.isString);

        if (0 === areaTags.length && 0 === fileIds.length) {
            return cb(null, []);
        }

        const placeholders = list => list.map(() => '?').join(', ');
        const which = [];
        const params = [];
        if (areaTags.length > 0) {
            which.push(`f.area_tag IN (${placeholders(areaTags)})`);
            params.push(...areaTags);
        }
        if (fileIds.length > 0) {
            which.push(`f.file_id IN (${placeholders(fileIds)})`);
            params.push(...fileIds);
        }

        const metaColumn = name => `(SELECT MAX(m.meta_value)
                FROM file_meta m
                WHERE m.file_id = f.file_id AND m.meta_name = '${name}')`;

        let sql = `SELECT f.file_id, f.file_name,
                ${metaColumn('scanned_at')} AS scanned_at,
                ${metaColumn('rescan_attempted_at')} AS attempted_at,
                ${metaColumn('scan_result')} AS scan_result
            FROM file f
            WHERE (${which.join(' OR ')})`;
        if (excludeAreaTags.length > 0) {
            sql += ` AND f.area_tag NOT IN (${placeholders(excludeAreaTags)})`;
            params.push(...excludeAreaTags);
        }
        sql += ' ORDER BY f.file_id;';

        try {
            const rows = fileDb.prepare(sql).all(...params);
            return cb(
                null,
                rows.map(r => ({
                    fileId: r.file_id,
                    fileName: r.file_name,
                    scannedAt: r.scanned_at || null,
                    attemptedAt: r.attempted_at || null,
                    scanResult: r.scan_result || null,
                }))
            );
        } catch (err) {
            return cb(err);
        }
    }

    loadMeta(cb) {
        try {
            //  what the database says, not what this entry held before
            //  (applyMetaRow() keeps an 'infected' it has already seen)
            delete this.meta.scan_result;
            for (const meta of fileDb
                .prepare(
                    `SELECT meta_name, meta_value
                    FROM file_meta
                    WHERE file_id=?;`
                )
                .iterate(this.fileId)) {
                applyMetaRow(this, meta.meta_name, meta.meta_value);
            }
            //  what persist() compares against: see there
            this.loadedScanMeta = _.pick(this.meta, SCAN_META_NAMES);
            return cb(null);
        } catch (err) {
            return cb(err);
        }
    }

    static persistHashTag(fileId, hashTag, cb) {
        try {
            fileDb
                .prepare(`INSERT OR IGNORE INTO hash_tag (hash_tag) VALUES (?);`)
                .run(hashTag);
            fileDb
                .prepare(
                    `REPLACE INTO file_hash_tag (hash_tag_id, file_id)
                    VALUES (
                        (SELECT hash_tag_id FROM hash_tag WHERE hash_tag = ?),
                        ?
                    );`
                )
                .run(hashTag, fileId);
            return cb(null);
        } catch (err) {
            return cb(err);
        }
    }

    loadHashTags(cb) {
        try {
            for (const hashTag of fileDb
                .prepare(
                    `SELECT ht.hash_tag_id, ht.hash_tag
                    FROM hash_tag ht
                    WHERE ht.hash_tag_id IN (
                        SELECT hash_tag_id
                        FROM file_hash_tag
                        WHERE file_id=?
                    );`
                )
                .iterate(this.fileId)) {
                this.hashTags.add(hashTag.hash_tag);
            }
            return cb(null);
        } catch (err) {
            return cb(err);
        }
    }

    loadRating(cb) {
        try {
            const result = fileDb
                .prepare(
                    `SELECT AVG(fur.rating) AS avg_rating
                    FROM file_user_rating fur
                    INNER JOIN file f
                        ON f.file_id = fur.file_id
                        AND f.file_id = ?`
                )
                .get(this.fileId);
            if (result) {
                this.userRating = result.avg_rating;
            }
            return cb(null);
        } catch (err) {
            return cb(err);
        }
    }

    setHashTags(hashTags) {
        const tags = toHashTagSet(hashTags);
        if (tags) {
            this.hashTags = tags;
        }
    }

    static get WellKnownMetaValues() {
        return Object.keys(FILE_WELL_KNOWN_META);
    }

    //  |id| as a file ID (a positive whole number, from a number or a string
    //  of digits), or null
    static toFileId(id) {
        if (_.isString(id) && /^[0-9]{1,15}$/.test(id.trim())) {
            id = parseInt(id, 10);
        }
        return Number.isSafeInteger(id) && id > 0 ? id : null;
    }

    static get ScanMetaNames() {
        return SCAN_META_NAMES.slice();
    }

    static get InfectedScanResult() {
        return INFECTED_SCAN_RESULT;
    }

    //
    //  Which of |fileIds| a scan marked infected (#291), as a Set. Reads the
    //  database rather than any entry in memory, so it is right about an
    //  entry flagged after it was loaded or queued. Synchronous, like the
    //  database underneath it, so it can sit in a filter.
    //
    //
    //  Entries named |fileName| (any case) that a scan marked infected, as
    //  basic FileEntry objects: for something that serves files by path
    //  rather than by entry (a FREQ search directory) to tell whether a file
    //  is one of them.
    //
    static getInfectedEntriesByFileName(fileName) {
        return fileDb
            .prepare(
                `SELECT ${FILE_TABLE_MEMBERS.map(m => `f.${m}`).join(', ')}
                FROM file f
                WHERE f.file_name = ? COLLATE NOCASE
                    AND ${infectedExistsSql('f')};`
            )
            .all(String(fileName))
            .map(row => {
                const entry = new FileEntry();
                FILE_TABLE_MEMBERS.forEach(prop => {
                    entry[_.camelCase(prop)] = row[prop];
                });
                entry.relPath = row.storage_tag_rel_path || null;
                return entry;
            });
    }

    static getInfectedFileIds(fileIds) {
        //  '12' is file 12; anything that is not a whole number is no file
        //  and so never infected -- callers keep such an item only where it
        //  is not a file entry at all (a bare path)
        const ids = _.uniq(
            (fileIds || []).map(FileEntry.toFileId).filter(id => !_.isNil(id))
        );
        const infected = new Set();
        //  well under SQLite's bound parameter limit
        for (const chunk of _.chunk(ids, 500)) {
            fileDb
                .prepare(
                    `SELECT f.file_id
                    FROM file f
                    WHERE f.file_id IN (${chunk.map(() => '?').join(', ')})
                        AND ${infectedExistsSql('f')};`
                )
                .all(...chunk)
                .forEach(r => infected.add(r.file_id));
        }
        return infected;
    }

    static getFileIdsBySha(sha, options = {}, cb) {
        //  full or partial SHA-256
        const limit = _.isNumber(options.limit) ? `LIMIT ${options.limit}` : '';
        try {
            const fileIdRows = fileDb
                .prepare(
                    `SELECT file_id
                    FROM file
                    WHERE file_sha256 LIKE '${sha}%' ${limit};`
                )
                .all();
            return cb(
                null,
                (fileIdRows || []).map(r => r.file_id)
            );
        } catch (err) {
            return cb(err);
        }
    }

    static findBySha(sha, cb) {
        FileEntry.getFileIdsBySha(sha, { limit: 2 }, (err, fileIds) => {
            if (err) {
                return cb(err);
            }

            if (!fileIds || 0 === fileIds.length) {
                return cb(Errors.DoesNotExist('No matches'));
            }

            if (fileIds.length > 1) {
                return cb(Errors.Invalid('SHA is ambiguous'));
            }

            const fileEntry = new FileEntry();
            return fileEntry.load(fileIds[0], err => {
                return cb(err, fileEntry);
            });
        });
    }

    static findByFileNameWildcard(wc, cb) {
        //  likePatternFromGlob() drops control characters, which would widen
        //  the match ('FILE<TAB>1.ZIP' finding FILE1.ZIP) for a caller that
        //  removes or moves what it finds. No stored name holds one, so a
        //  pattern that does matches nothing.
        // eslint-disable-next-line no-control-regex
        if (/[\u0000-\u001f\u007f]/.test(String(wc))) {
            return cb(Errors.DoesNotExist('No matches'));
        }

        //  * -> % and ? -> _, with a literal %, _ or \ escaped (see #1020)
        wc = likePatternFromGlob(wc);

        //  Fetch all matching file rows in one query, then batch-load meta/tags/ratings
        //  to avoid N+1 queries.
        let fileRows;
        try {
            fileRows = fileDb
                .prepare(
                    `SELECT ${FILE_TABLE_MEMBERS.join(', ')}
                    FROM file
                    WHERE file_name LIKE ? ESCAPE '\\'`
                )
                .all(wc);
        } catch (err) {
            return cb(err);
        }

        if (!fileRows || 0 === fileRows.length) {
            return cb(Errors.DoesNotExist('No matches'));
        }

        //  build a map of fileId -> FileEntry and an IN() placeholder string
        const entriesById = new Map();
        fileRows.forEach(row => {
            const entry = new FileEntry();
            FILE_TABLE_MEMBERS.forEach(prop => {
                entry[_.camelCase(prop)] = row[prop];
            });
            entry.relPath = row.storage_tag_rel_path || null;
            entriesById.set(row.file_id, entry);
        });

        const ids = Array.from(entriesById.keys());
        const placeholders = ids.map(() => '?').join(', ');

        try {
            const metaRows = fileDb
                .prepare(
                    `SELECT file_id, meta_name, meta_value
                    FROM file_meta
                    WHERE file_id IN (${placeholders})`
                )
                .all(...ids);
            (metaRows || []).forEach(row => {
                const entry = entriesById.get(row.file_id);
                if (entry) {
                    applyMetaRow(entry, row.meta_name, row.meta_value);
                }
            });
            for (const entry of entriesById.values()) {
                entry.loadedScanMeta = _.pick(entry.meta, SCAN_META_NAMES);
            }

            const tagRows = fileDb
                .prepare(
                    `SELECT fht.file_id, ht.hash_tag
                    FROM file_hash_tag fht
                    JOIN hash_tag ht ON ht.hash_tag_id = fht.hash_tag_id
                    WHERE fht.file_id IN (${placeholders})`
                )
                .all(...ids);
            (tagRows || []).forEach(row => {
                const entry = entriesById.get(row.file_id);
                if (entry) {
                    entry.hashTags.add(row.hash_tag);
                }
            });

            const ratingRows = fileDb
                .prepare(
                    `SELECT file_id, AVG(rating) AS avg_rating
                    FROM file_user_rating
                    WHERE file_id IN (${placeholders})
                    GROUP BY file_id`
                )
                .all(...ids);
            (ratingRows || []).forEach(row => {
                const entry = entriesById.get(row.file_id);
                if (entry) {
                    entry.userRating = row.avg_rating;
                }
            });

            return cb(null, Array.from(entriesById.values()));
        } catch (err) {
            return cb(err);
        }
    }

    //
    //  Find file(s) by |filter|
    //
    //  - sort: sort results by any well known name, file_id, or user_rating
    //  - terms: one or more search terms to search within filenames as well
    //    as short and long descriptions. We attempt to use the FTS ability when
    //    possible, but want to allow users to search for wildcard matches in
    //    which some cases we'll use multiple LIKE queries.
    //    See _normalizeFileSearchTerms()
    //  - excludeInfected: leave out entries a scan marked infected (#291)
    //
    static findFiles(filter, cb) {
        filter = filter || {};

        let sql;
        let sqlWhere = '';
        let sqlOrderBy;
        const sqlOrderDir = 'ascending' === filter.order ? 'ASC' : 'DESC';

        //
        //  Every value goes in as a bound parameter, never interpolated.
        //
        //  This used to build the statement by hand and run each value through
        //  sanitizeString(), which escapes MySQL style: it doubles '"' and
        //  backslash-escapes '\', '%' and the control characters. SQLite's only
        //  string-literal escape is a doubled quote, so all of that arrived at
        //  the database as *extra characters* -- a file named "100% Pure.zip"
        //  or 'say "hi".txt' could not be found by its own name. (It was never
        //  an injection: the one escape that mattered, '' for a quote, was
        //  correct.) Binding removes the question entirely, and it is what
        //  quickCheckExistsByPath() already does.
        //
        const params = [];

        if (moment.isMoment(filter.newerThanTimestamp)) {
            filter.newerThanTimestamp = getISOTimestampString(filter.newerThanTimestamp);
        }

        //
        //  A sort names a *column*, which cannot be a bound parameter. Every
        //  caller passes a literal and the filter editor picks from a fixed
        //  list, so nothing arbitrary reaches here today -- but this is now the
        //  only place in the function where a value is interpolated, and an
        //  allow-list is cheaper than remembering that.
        //
        const sortColumn =
            filter.sort && SORTABLE_FILE_COLUMNS.includes(filter.sort)
                ? filter.sort
                : undefined;

        function getOrderByWithCast(ob) {
            if (['dl_count', 'est_release_year', 'byte_size'].indexOf(filter.sort) > -1) {
                return `ORDER BY CAST(${ob} AS INTEGER)`;
            }

            return `ORDER BY ${ob}`;
        }

        //  |values| are appended to |params| in clause order, so the '?' in a
        //  clause and its value cannot drift apart.
        function appendWhereClause(clause, ...values) {
            if (sqlWhere) {
                sqlWhere += ' AND ';
            } else {
                sqlWhere += ' WHERE ';
            }
            sqlWhere += clause;
            params.push(...values);
        }

        if (filter.sort && filter.sort.length > 0) {
            if (Object.keys(FILE_WELL_KNOWN_META).indexOf(filter.sort) > -1) {
                //  sorting via a meta value?
                sql = `SELECT DISTINCT f.file_id
                    FROM file f, file_meta m`;

                appendWhereClause(
                    'f.file_id = m.file_id AND m.meta_name = ?',
                    filter.sort
                );

                sqlOrderBy = `${getOrderByWithCast('m.meta_value')} ${sqlOrderDir}`;
            } else {
                //  additional special treatment for user ratings: we need to average them
                if ('user_rating' === filter.sort) {
                    sql = `SELECT DISTINCT f.file_id,
                            (SELECT IFNULL(AVG(rating), 0) rating
                            FROM file_user_rating
                            WHERE file_id = f.file_id)
                            AS avg_rating
                        FROM file f`;

                    sqlOrderBy = `ORDER BY avg_rating ${sqlOrderDir}`;
                } else {
                    sql = `SELECT DISTINCT f.file_id
                        FROM file f`;

                    //  An unknown sort falls back to file_id rather than being
                    //  pasted into the statement.
                    sqlOrderBy =
                        getOrderByWithCast(`f.${sortColumn || 'file_id'}`) +
                        ' ' +
                        sqlOrderDir;
                }
            }
        } else {
            sql = `SELECT DISTINCT f.file_id
                FROM file f`;

            sqlOrderBy = `${getOrderByWithCast('f.file_id')} ${sqlOrderDir}`;
        }

        if (filter.areaTag && filter.areaTag.length > 0) {
            if (Array.isArray(filter.areaTag)) {
                appendWhereClause(
                    `f.area_tag IN(${filter.areaTag.map(() => '?').join(', ')})`,
                    ...filter.areaTag
                );
            } else {
                appendWhereClause('f.area_tag = ?', filter.areaTag);
            }
        }

        if (filter.metaPairs && filter.metaPairs.length > 0) {
            filter.metaPairs.forEach(mp => {
                if (mp.wildcards) {
                    appendWhereClause(
                        `f.file_id IN (
                            SELECT file_id
                            FROM file_meta
                            WHERE meta_name = ? AND meta_value LIKE ? ESCAPE '\\'
                        )`,
                        mp.name,
                        likePatternFromGlob(mp.value)
                    );
                } else {
                    appendWhereClause(
                        `f.file_id IN (
                            SELECT file_id
                            FROM file_meta
                            WHERE meta_name = ? AND meta_value = ?
                        )`,
                        mp.name,
                        mp.value
                    );
                }
            });
        }

        if (filter.storageTag && filter.storageTag.length > 0) {
            appendWhereClause('f.storage_tag = ?', filter.storageTag);
        }

        if (filter.terms && filter.terms.length > 0) {
            const [terms, queryType] = FileEntry._normalizeFileSearchTerms(filter.terms);

            if ('fts_match' === queryType) {
                appendWhereClause(
                    `f.file_id IN (
                        SELECT rowid
                        FROM file_fts
                        WHERE file_fts MATCH ?
                    )`,
                    `:${terms}`
                );
            } else {
                appendWhereClause(
                    `(f.file_name LIKE ? ESCAPE '\\' OR
                    f.desc LIKE ? ESCAPE '\\' OR
                    f.desc_long LIKE ? ESCAPE '\\')`,
                    terms,
                    terms,
                    terms
                );
            }
        }

        if (_.isString(filter.fileName) && filter.fileName.length > 0) {
            const caseSensitive = _.get(filter, 'filenameCaseSensitive', false);
            const collate = caseSensitive ? '' : 'COLLATE NOCASE';
            appendWhereClause(`(f.file_name = ? ${collate})`, filter.fileName);
        }

        //  handle e.g. 1998 -> "1998"
        if (_.isNumber(filter.tags)) {
            filter.tags = filter.tags.toString();
        }

        if (filter.tags && filter.tags.length > 0) {
            //  filter.tags comes in as a space and/or comma separated value
            const tags = filter.tags
                .replace(/,/g, ' ')
                .replace(/\s{2,}/g, ' ')
                .split(' ')
                .filter(t => t.length > 0);

            if (tags.length > 0) {
                appendWhereClause(
                    `f.file_id IN (
                    SELECT file_id
                    FROM file_hash_tag
                    WHERE hash_tag_id IN (
                        SELECT hash_tag_id
                        FROM hash_tag
                        WHERE hash_tag IN (${tags.map(() => '?').join(',')})
                    )
                )`,
                    ...tags
                );
            }
        }

        if (
            _.isString(filter.newerThanTimestamp) &&
            filter.newerThanTimestamp.length > 0
        ) {
            appendWhereClause(
                "DATETIME(f.upload_timestamp) > DATETIME(?, '+1 seconds')",
                filter.newerThanTimestamp
            );
        }

        if (_.isNumber(filter.newerThanFileId)) {
            appendWhereClause('f.file_id > ?', filter.newerThanFileId);
        }

        //  Entries a scan found something in (#291). Off unless asked for:
        //  user facing callers ask through file_base_visibility.js, which
        //  knows hideInfected and who may see them anyway; oputil, dupe
        //  checks and the like want everything.
        if (filter.excludeInfected) {
            appendWhereClause(`NOT ${infectedExistsSql('f')}`);
        }

        sql += `${sqlWhere} ${sqlOrderBy}`;

        //  isNumber() is true for NaN, which would be pasted in as "LIMIT NaN".
        if (_.isFinite(filter.limit)) {
            sql += ' LIMIT ?';
            params.push(filter.limit);
        }

        sql += ';';

        try {
            const rows = fileDb.prepare(sql).all(...params);
            if (!rows || 0 === rows.length) {
                return cb(null, []); //  no matches
            }
            return cb(
                null,
                rows.map(r => r.file_id)
            );
        } catch (err) {
            return cb(err);
        }
    }

    static removeEntry(srcFileEntry, options, cb) {
        if (!_.isFunction(cb) && _.isFunction(options)) {
            cb = options;
            options = {};
        }

        async.series(
            [
                function removeFromDatabase(callback) {
                    try {
                        fileDb
                            .prepare(
                                `DELETE FROM file
                                WHERE file_id = ?;`
                            )
                            .run(srcFileEntry.fileId);
                        return callback(null);
                    } catch (err) {
                        return callback(err);
                    }
                },
                function optionallyRemovePhysicalFile(callback) {
                    if (true !== options.removePhysFile) {
                        return callback(null);
                    }

                    unlink(srcFileEntry.filePath, err => {
                        if (err && 'ENOENT' === err.code) {
                            //  Already gone, which is what was asked for.
                            //  oputil runs without the logger until it has
                            //  initialized it.
                            const Log = require('./logger.js').log;
                            if (Log) {
                                Log.debug(
                                    {
                                        fileId: srcFileEntry.fileId,
                                        path: srcFileEntry.filePath,
                                    },
                                    'Physical file of removed entry was already gone'
                                );
                            }
                            return callback(null);
                        }
                        return callback(err);
                    });
                },
            ],
            err => {
                return cb(err);
            }
        );
    }

    static moveEntry(srcFileEntry, destAreaTag, destStorageTag, destFileName, cb) {
        if (!cb && _.isFunction(destFileName)) {
            cb = destFileName;
            destFileName = srcFileEntry.fileName;
        }

        const srcPath = srcFileEntry.filePath;
        const dstDir = FileEntry.getAreaStorageDirectoryByTag(destStorageTag);

        if (!dstDir) {
            return cb(Errors.Invalid('Invalid storage tag'));
        }

        const dstPath = paths.join(dstDir, destFileName);

        async.series(
            [
                function movePhysFile(callback) {
                    if (srcPath === dstPath) {
                        return callback(null); //  don't need to move file, but may change areas
                    }

                    safeMoveFile(srcPath, dstPath, err => {
                        return callback(err);
                    });
                },
                function updateDatabase(callback) {
                    try {
                        fileDb
                            .prepare(
                                `UPDATE file
                                SET area_tag = ?, file_name = ?, storage_tag = ?, storage_tag_rel_path = NULL
                                WHERE file_id = ?;`
                            )
                            .run(
                                destAreaTag,
                                destFileName,
                                destStorageTag,
                                srcFileEntry.fileId
                            );
                        return callback(null);
                    } catch (err) {
                        return callback(err);
                    }
                },
            ],
            err => {
                return cb(err);
            }
        );
    }

    //
    //  Returns [ value, 'fts_match' | 'like' ]. Both forms are bound as
    //  parameters by the caller, so nothing is escaped for the *statement*
    //  here -- only for LIKE, where the user's own '%' and '_' have to stay
    //  literal while '*' and '?' become wildcards.
    //
    static _normalizeFileSearchTerms(terms) {
        terms = terms.toString();

        //	No wildcards?
        const hasSingleCharWC = terms.indexOf('?') > -1;
        if (terms.indexOf('*') === -1 && !hasSingleCharWC) {
            return [terms, 'fts_match'];
        }

        const prepareLike = () => {
            //	Convert * and ? to SQL LIKE style, keeping literals literal
            terms = likePatternFromGlob(terms);
            return terms;
        };

        //	Any ? wildcards?
        if (hasSingleCharWC) {
            return [prepareLike(terms), 'like'];
        }

        const split = terms.replace(/\s+/g, ' ').split(' ');
        const useLike = split.some(term => {
            if (term.indexOf('?') > -1) {
                return true;
            }

            const wcPos = term.indexOf('*');
            if (wcPos > -1 && wcPos !== term.length - 1) {
                return true;
            }

            return false;
        });

        if (useLike) {
            return [prepareLike(terms), 'like'];
        }

        return [terms, 'fts_match'];
    }
};
