/* jslint node: true */
'use strict';

const msgDb = require('./database.js').dbs.message;
const wordWrapText = require('./word_wrap.js').wordWrapText;
const { createNamedUUID, parseUUID, unparseUUID } = require('./uuid_util.js');
const Errors = require('./enig_error.js').Errors;
const ANSI = require('./ansi_term.js');
const { getISOTimestampString, coerceToText } = require('./database.js');
const { isCP437Encodable } = require('./cp437util');
const { containsNonLatinCodepoints } = require('./string_util');
const MessageConst = require('./message_const');
const { getQuotePrefixFromName } = require('./mail_util');

const {
    isAnsi,
    isFormattedLine,
    formattedLineKind,
    splitTextAtTerms,
    renderSubstr,
    renderCrop,
    renderStringLength,
    stripAnsiControlCodes,
    stripTerminalControls,
} = require('./string_util.js');

const ansiPrep = require('./ansi_prep.js');

//  message bodies are measured as controlCodesToAnsi() draws them
const BODY_MEASURE = { dialect: 'body' };

//  deps
const async = require('async');
const _ = require('lodash');
const assert = require('assert');
const moment = require('moment');
const iconvEncode = require('iconv-lite').encode;

const ENIGMA_MESSAGE_UUID_NAMESPACE = parseUUID('154506df-1df8-46b9-98f8-ebb5815baaf8');

//  :TODO: this is a ugly hack due to bad variable names - clean it up & just _.camelCase(k)!
const MESSAGE_ROW_MAP = {
    reply_to_message_id: 'replyToMsgId',
    modified_timestamp: 'modTimestamp',
};

//
//  Columns a caller may add to the SELECT. These name columns, so they cannot
//  be bound; the list is what keeps the only remaining interpolation in
//  findMessages() from being open-ended.
//
const MESSAGE_SELECTABLE_COLUMNS = [
    'message_id',
    'area_tag',
    'message_uuid',
    'reply_to_message_id',
    'to_user_name',
    'from_user_name',
    'subject',
    'message',
    'modified_timestamp',
    'view_count',
];

//  FTS-0004: a tear line is "---" at the start of a line, optionally
//  followed by a space and text; the origin line follows it.
const TearLineRe = /^---(?:[ \t].*)?$/;
const BareTearLineRe = /^---[ \t]*$/;
const OriginLineRe = /^ {1,2}\* Origin: /;

//  blank, or only the DOS end of file (SUB, ^Z) some software leaves at the
//  end, or the NUL that ends an FTN packet message
function isBlankTrailerLine(line) {
    return 0 === line.replace(/[\x00\x1a]/g, '').trim().length; //  eslint-disable-line no-control-regex
}

//
//  The trailer at the end of a message: its tear line and origin line.
//
//  A tear line only counts as one with nothing after it but blank lines, an
//  origin line, SEEN-BY or kludge lines, or (after a bare "---") a single
//  tagline starting with a space, such as the one Synchronet adds to QWK mail.
//  A "---" or "--- text" line anywhere else (a divider, a markdown rule) is
//  part of the message.
//
//  |lines| is the message as an array of lines, without their line ends.
//  Returns { tearLineIndex, taglineIndex, originIndex, trailerIndex }: the
//  index of the tear line (-1 if none), of the tagline that follows a bare
//  tear line (-1 if none), of the first origin line after the tear line, or
//  at the end when there is no tear line (-1 if none), and where the trailer
//  starts: the tear line, else that origin line, else -1.
//
function findTrailerLines(lines) {
    const plain = line => stripAnsiControlCodes(line, { all: true });
    const isTrailerLine = line =>
        line.startsWith('\x01') || //  kludge
        isBlankTrailerLine(plain(line)) ||
        plain(line).startsWith('SEEN-BY:');

    let i = lines.length - 1;
    let originIndex = -1;
    while (i >= 0) {
        const line = lines[i];
        if (OriginLineRe.test(plain(line))) {
            originIndex = i;
        } else if (!isTrailerLine(line)) {
            break;
        }
        --i;
    }

    let tearLineIndex = -1;
    let taglineIndex = -1;
    if (i >= 0 && TearLineRe.test(lines[i])) {
        tearLineIndex = i;
    } else if (
        i >= 1 &&
        /^\s\S/.test(plain(lines[i])) &&
        BareTearLineRe.test(lines[i - 1])
    ) {
        tearLineIndex = i - 1; //  bare tear line and a tagline
        taglineIndex = i;
    }

    return {
        tearLineIndex,
        taglineIndex,
        originIndex,
        trailerIndex: tearLineIndex > -1 ? tearLineIndex : originIndex,
    };
}

//
//  findTrailerLines() for a message as one string.
//
//  Returns { tearLinePos, trailerPos }: where the tear line starts (-1 if
//  none), and where the trailer starts: the tear line, else an origin line
//  with no tear line, else -1.
//
function findTrailer(input) {
    //  [ { text, index } ], split at CR LF, CR or LF
    const lines = [];
    const lineTermRe = /\r\n|\r|\n/g;
    let start = 0;
    let m;
    while ((m = lineTermRe.exec(input)) !== null) {
        lines.push({ text: input.slice(start, m.index), index: start });
        start = lineTermRe.lastIndex;
    }
    lines.push({ text: input.slice(start), index: start });

    const { tearLineIndex, trailerIndex } = findTrailerLines(lines.map(l => l.text));
    const pos = index => (index > -1 ? lines[index].index : -1);
    return { tearLinePos: pos(tearLineIndex), trailerPos: pos(trailerIndex) };
}

module.exports = class Message {
    constructor({
        messageId = 0,
        areaTag = Message.WellKnownAreaTags.Invalid,
        uuid,
        replyToMsgId = 0,
        toUserName = '',
        fromUserName = '',
        subject = '',
        message = '',
        modTimestamp = moment(),
        meta,
        hashTags = [],
    } = {}) {
        this.messageId = messageId;
        this.areaTag = areaTag;
        this.messageUuid = uuid;
        this.replyToMsgId = replyToMsgId;
        this.toUserName = toUserName;
        this.fromUserName = fromUserName;
        this.subject = subject;
        this.message = message;

        if (_.isDate(modTimestamp) || _.isString(modTimestamp)) {
            modTimestamp = moment(modTimestamp);
        }

        this.modTimestamp = modTimestamp || moment();

        this.meta = {};
        _.defaultsDeep(this.meta, { System: {} }, meta);

        this.hashTags = hashTags;
    }

    get uuid() {
        //  deprecated, will be removed in the near future
        return this.messageUuid;
    }

    isValid() {
        return true;
    } //  :TODO: obviously useless; look into this or remove it

    static isPrivateAreaTag(areaTag) {
        return areaTag.toLowerCase() === Message.WellKnownAreaTags.Private;
    }

    isPrivate() {
        return Message.isPrivateAreaTag(this.areaTag);
    }

    isPublic() {
        return !this.isPrivate();
    }

    isFromRemoteUser() {
        return null !== this.getRemoteFromUser();
    }

    setRemoteFromUser(remoteFrom) {
        this.meta[Message.WellKnownMetaCategories.System][
            Message.SystemMetaNames.RemoteFromUser
        ] = remoteFrom;
    }

    getRemoteFromUser() {
        return _.get(
            this,
            [
                'meta',
                Message.WellKnownMetaCategories.System,
                Message.SystemMetaNames.RemoteFromUser,
            ],
            null
        );
    }

    isCP437Encodable() {
        return (
            isCP437Encodable(this.toUserName) &&
            isCP437Encodable(this.fromUserName) &&
            isCP437Encodable(this.subject) &&
            isCP437Encodable(this.message)
        );
    }

    containsNonLatinCodepoints() {
        return (
            containsNonLatinCodepoints(this.toUserName) ||
            containsNonLatinCodepoints(this.fromUserName) ||
            containsNonLatinCodepoints(this.subject) ||
            containsNonLatinCodepoints(this.message)
        );
    }

    /*
    :TODO: finish me
    static checkUserHasDeleteRights(user, messageIdOrUuid, cb) {
        const isMessageId = _.isNumber(messageIdOrUuid);
        const getMetaName = isMessageId ? 'getMetaValuesByMessageId' : 'getMetaValuesByMessageUuid';

        Message[getMetaName](messageIdOrUuid, 'System', Message.SystemMetaNames.LocalToUserID, (err, localUserId) => {
            if(err) {
                return cb(err);
            }

            //  expect single value
            if(!_.isString(localUserId)) {
                return cb(Errors.Invalid(`Invalid ${Message.SystemMetaNames.LocalToUserID} value: ${localUserId}`));
            }

            localUserId = parseInt(localUserId);
        });
    }
    */

    userHasDeleteRights(user) {
        const messageLocalUserId = parseInt(
            this.meta.System[Message.SystemMetaNames.LocalToUserID]
        );
        return (this.isPrivate() && user.userId === messageLocalUserId) || user.isSysOp();
    }

    static get WellKnownMetaCategories() {
        return MessageConst.WellKnownMetaCategories;
    }

    static get WellKnownAreaTags() {
        return MessageConst.WellKnownAreaTags;
    }

    static get SystemMetaNames() {
        return MessageConst.SystemMetaNames;
    }

    static get AddressFlavor() {
        return MessageConst.AddressFlavor;
    }

    static get StateFlags0() {
        return MessageConst.StateFlags0;
    }

    static get FtnPropertyNames() {
        return MessageConst.FtnPropertyNames;
    }

    static get QWKPropertyNames() {
        return MessageConst.QWKPropertyNames;
    }

    static get ActivityPubPropertyNames() {
        return MessageConst.ActivityPubPropertyNames;
    }

    setLocalToUserId(userId) {
        this.meta.System = this.meta.System || {};
        this.meta.System[Message.SystemMetaNames.LocalToUserID] = userId;
    }

    setLocalFromUserId(userId) {
        this.meta.System = this.meta.System || {};
        this.meta.System[Message.SystemMetaNames.LocalFromUserID] = userId;
    }

    getLocalFromUserId() {
        let id = _.get(this, 'meta.System.local_from_user_id', 0);
        return parseInt(id);
    }

    setRemoteToUser(remoteTo) {
        this.meta.System = this.meta.System || {};
        this.meta.System[Message.SystemMetaNames.RemoteToUser] = remoteTo;
    }

    getRemoteToUser() {
        return _.get(this, 'meta.System.remote_to_user');
    }

    setExternalFlavor(flavor) {
        this.meta.System = this.meta.System || {};
        this.meta.System[Message.SystemMetaNames.ExternalFlavor] = flavor;
    }

    getAddressFlavor() {
        return _.get(this, 'meta.System.external_flavor', Message.AddressFlavor.Local);
    }

    //
    //  |modTimestamp| is a Date or moment, or a string taken as given: the
    //  date field of an imported message whose date could not be read.
    //
    static createMessageUUID(areaTag, modTimestamp, subject, body) {
        assert(_.isString(areaTag));
        assert(
            _.isDate(modTimestamp) ||
                moment.isMoment(modTimestamp) ||
                _.isString(modTimestamp)
        );
        assert(_.isString(subject));
        assert(_.isString(body));

        if (!_.isString(modTimestamp)) {
            if (!moment.isMoment(modTimestamp)) {
                modTimestamp = moment(modTimestamp);
            }
            modTimestamp = modTimestamp.format('DD MMM YY  HH:mm:ss');
        }

        areaTag = iconvEncode(areaTag.toUpperCase(), 'CP437');
        modTimestamp = iconvEncode(modTimestamp, 'CP437');
        subject = iconvEncode(subject.toUpperCase().trim(), 'CP437');
        body = iconvEncode(
            body.replace(/\r\n|[\n\v\f\r\x85\u2028\u2029]/g, '').trim(),
            'CP437'
        );

        return unparseUUID(
            createNamedUUID(
                ENIGMA_MESSAGE_UUID_NAMESPACE,
                Buffer.concat([areaTag, modTimestamp, subject, body])
            )
        );
    }

    static getMessageFromRow(row) {
        const msg = {};
        _.each(row, (v, k) => {
            //  :TODO: see notes around MESSAGE_ROW_MAP -- clean this up so we can just _camelCase()!
            k = MESSAGE_ROW_MAP[k] || _.camelCase(k);
            msg[k] = v;
        });
        return msg;
    }

    /*
        Find message IDs or UUIDs by filter. Available filters/options:

        filter.uuids - use with resultType='id'
        filter.ids - use with resultType='uuid'
        filter.toUserName - string|Array(string)
        filter.fromUserName - string|Array(string)
        filter.replyToMessageId

        filter.operator = (AND)|OR

        filter.newerThanTimestamp - may not be used with |date|
        filter.date - moment object - may not be used with |newerThanTimestamp|

        filter.newerThanMessageId
        filter.areaTag - note if you want by conf, send in all areas for a conf
        filter.metaTuples - [ {category, name, value} ]

        filter.terms - FTS search

        filter.sort = modTimestamp | messageId
        filter.order = ascending | (descending)

        filter.limit
        filter.resultType = (id) | uuid | count | messageList
        filter.extraFields = []

        filter.privateTagUserId = <userId> - if set, only private messages belonging to <userId> are processed
        - areaTags filter ignored
        - if NOT present, private areas are skipped

        filter.resultType == messageList only:
        - genMissingSubjects: generate missing subject lines by inspecting the message contents

        *=NYI
    */
    static findMessages(filter, cb) {
        filter = filter || {};

        filter.resultType = filter.resultType || 'id';
        filter.extraFields = filter.extraFields || [];

        //
        //  A boolean keyword, not a value, so it cannot be bound. Anything but
        //  AND or OR would be pasted straight into the statement.
        //
        filter.operator = 'OR' === _.toUpper(filter.operator) ? 'OR' : 'AND';

        if ('messageList' === filter.resultType) {
            filter.extraFields = [
                ...new Set(
                    filter.extraFields.concat([
                        'area_tag',
                        'message_uuid',
                        'reply_to_message_id',
                        'to_user_name',
                        'from_user_name',
                        'subject',
                        'modified_timestamp',
                    ])
                ),
            ];
        }

        const field = 'uuid' === filter.resultType ? 'message_uuid' : 'message_id';

        if (moment.isMoment(filter.newerThanTimestamp)) {
            filter.newerThanTimestamp = getISOTimestampString(filter.newerThanTimestamp);
        }

        let sql;
        if ('count' === filter.resultType) {
            sql = `SELECT COUNT() AS count
                FROM message m`;
        } else {
            //
            //  Column names, so these cannot be bound either. Every caller
            //  passes literals; the allow-list is so that stays true.
            //
            const extraFields = filter.extraFields.filter(f =>
                MESSAGE_SELECTABLE_COLUMNS.includes(f)
            );

            let additionalFields =
                extraFields.length > 0
                    ? ', ' + extraFields.map(f => `m.${f}`).join(', ')
                    : '';

            if (true === filter.genMissingSubjects) {
                additionalFields += `, CASE WHEN LENGTH(m.subject) > 0 THEN
                        m.subject
                    ELSE
                        REPLACE(REPLACE(SUBSTR(m.message,1,32),CHAR(10),''),CHAR(13),'') || '...'
                    END gen_subject`;
            }

            sql = `SELECT DISTINCT m.${field}${additionalFields}
                FROM message m`;
        }

        const sqlOrderDir = 'ascending' === filter.order ? 'ASC' : 'DESC';
        let sqlOrderBy;
        let sqlWhere = '';

        //
        //  Every value is bound, never interpolated -- see the note in
        //  FileEntry.findFiles() for what sanitizeString() was doing to them.
        //  |values| are pushed in clause order so a '?' and its value cannot
        //  drift apart.
        //
        const params = [];

        function appendWhereClause(clause, values = [], op) {
            if (sqlWhere) {
                sqlWhere += ` ${op || filter.operator} `;
            } else {
                sqlWhere += ' WHERE ';
            }
            sqlWhere += clause;
            params.push(...values);
        }

        //  currently only avail sort
        if ('modTimestamp' === filter.sort) {
            sqlOrderBy = `ORDER BY m.modified_timestamp ${sqlOrderDir}`;
        } else {
            sqlOrderBy = `ORDER BY m.message_id ${sqlOrderDir}`;
        }

        if (Array.isArray(filter.ids)) {
            appendWhereClause(
                `m.message_id IN (${filter.ids.map(() => '?').join(', ')})`,
                filter.ids
            );
        }

        if (Array.isArray(filter.uuids)) {
            //
            //  m.message_id, not m.message_uuid -- preserved deliberately.
            //  Comparing an INTEGER PRIMARY KEY against UUID text matches
            //  nothing, so this filter has never selected anything, and its one
            //  caller (NNTP) passes a bare string rather than an array so the
            //  clause does not even fire. Both look like bugs; neither is this
            //  change's business, and quietly making a dormant filter live
            //  would alter behaviour nothing here tests.
            //
            appendWhereClause(
                `m.message_id IN (${filter.uuids.map(() => '?').join(', ')})`,
                filter.uuids
            );
        }

        if (_.isNumber(filter.privateTagUserId)) {
            appendWhereClause('m.area_tag = ?', [Message.WellKnownAreaTags.Private]);
            appendWhereClause(
                `m.message_id IN (
                    SELECT message_id
                    FROM message_meta
                    WHERE meta_category = 'System' AND meta_name = ? AND meta_value = ?
                )`,
                [
                    Message.SystemMetaNames.LocalToUserID,
                    //  stored as text; a number would not compare equal
                    filter.privateTagUserId.toString(),
                ]
            );
        } else {
            if (filter.areaTag && filter.areaTag.length > 0) {
                if (!Array.isArray(filter.areaTag)) {
                    filter.areaTag = [filter.areaTag];
                }

                const areaTags = filter.areaTag.filter(
                    t => t !== Message.WellKnownAreaTags.Private
                );
                if (areaTags.length > 0) {
                    appendWhereClause(
                        `m.area_tag IN(${areaTags.map(() => '?').join(', ')})`,
                        areaTags
                    );
                } else {
                    //  nothing to do; no areas remain
                    return cb(null, []);
                }
            } else {
                //  explicit exclude of Private
                appendWhereClause(
                    'm.area_tag != ?',
                    [Message.WellKnownAreaTags.Private],
                    'AND'
                );
            }
        }

        if (_.isNumber(filter.replyToMessageId)) {
            appendWhereClause('m.reply_to_message_id = ?', [filter.replyToMessageId]);
        }

        ['toUserName', 'fromUserName'].forEach(field => {
            let val = filter[field];
            if (!val) {
                return; //  next item
            }
            if (_.isString(val)) {
                val = [val];
            }
            if (Array.isArray(val)) {
                const column = `m.${_.snakeCase(field)}`;
                appendWhereClause(
                    '(' + val.map(() => `${column} LIKE ?`).join(' OR ') + ')',
                    val
                );
            }
        });

        if (
            _.isString(filter.newerThanTimestamp) &&
            filter.newerThanTimestamp.length > 0
        ) {
            //  :TODO: should be using "localtime" here?
            appendWhereClause(
                "DATETIME(m.modified_timestamp) > DATETIME(?, '+1 seconds')",
                [filter.newerThanTimestamp]
            );
        } else if (moment.isMoment(filter.date)) {
            appendWhereClause("DATE(m.modified_timestamp, 'localtime') = DATE(?)", [
                filter.date.format('YYYY-MM-DD'),
            ]);
        }

        if (_.isNumber(filter.newerThanMessageId)) {
            appendWhereClause('m.message_id > ?', [filter.newerThanMessageId]);
        }

        if (filter.terms && filter.terms.length > 0) {
            //  Single-quoted: SQLITE_DQS=0 (better-sqlite3 v12) treats
            //  double-quoted tokens as identifiers, breaking the MATCH.
            appendWhereClause(
                `m.message_id IN (
                    SELECT rowid
                    FROM message_fts
                    WHERE message_fts MATCH ?
                )`,
                [`:${filter.terms}`]
            );
        }

        if (Array.isArray(filter.metaTuples)) {
            const metaValues = [];
            const sub = filter.metaTuples
                .map(mt => {
                    metaValues.push(mt.category, mt.name, mt.value);
                    return '(meta_category = ? AND meta_name = ? AND meta_value = ?)';
                })
                .join(` ${filter.operator} `);

            appendWhereClause(
                `m.message_id IN (
                    SELECT message_id
                    FROM message_meta
                    WHERE ${sub}
                )`,
                metaValues
            );
        }

        sql += `${sqlWhere} ${sqlOrderBy}`;

        //  isNumber() is true for NaN, which would be pasted in as "LIMIT NaN".
        if (_.isFinite(filter.limit)) {
            sql += ' LIMIT ?';
            params.push(filter.limit);
        }

        sql += ';';

        if ('count' === filter.resultType) {
            try {
                const row = msgDb.prepare(sql).get(...params);
                return cb(null, row ? row.count : 0);
            } catch (err) {
                return cb(err);
            }
        } else {
            const matches = [];
            const extra = filter.extraFields.length > 0;

            const rowConv =
                'messageList' === filter.resultType
                    ? Message.getMessageFromRow
                    : row => row;

            try {
                const rows = msgDb.prepare(sql).all(...params);
                for (const row of rows) {
                    if (_.isObject(row)) {
                        matches.push(extra ? rowConv(row) : row[field]);
                    }
                }
                return cb(null, matches);
            } catch (err) {
                return cb(err);
            }
        }
    }

    //  :TODO: use findMessages, by uuid, limit=1
    static getMessageIdByUuid(uuid, cb) {
        try {
            const row = msgDb
                .prepare(
                    `SELECT message_id
                    FROM message
                    WHERE message_uuid = ?
                    LIMIT 1;`
                )
                .get(uuid);
            const success = row && row.message_id;
            return cb(
                success ? null : Errors.DoesNotExist(`No message for UUID ${uuid}`),
                success ? row.message_id : null
            );
        } catch (err) {
            return cb(err);
        }
    }

    //  :TODO: use findMessages
    static getMessageIdsByMetaValue(category, name, value, cb) {
        let messageIds;
        try {
            const rows = msgDb
                .prepare(
                    `SELECT message_id
                    FROM message_meta
                    WHERE meta_category = ? AND meta_name = ? AND meta_value = ?;`
                )
                .all(category, name, value);
            messageIds = rows.map(r => parseInt(r.message_id));
        } catch (err) {
            return cb(err);
        }
        return cb(null, messageIds);
    }

    //  Add a single meta value to an already-persisted message.
    //  OR IGNORE makes this idempotent — calling twice with the same args is safe.
    static addMetaValue(messageId, category, name, value, cb) {
        try {
            msgDb
                .prepare(
                    `INSERT OR IGNORE INTO message_meta (message_id, meta_category, meta_name, meta_value)
                    VALUES (?, ?, ?, ?);`
                )
                .run(messageId, category, name, coerceToText(value));
            return cb(null);
        } catch (err) {
            return cb(err);
        }
    }

    static getMetaValuesByMessageId(messageId, category, name, cb) {
        const sql = `SELECT meta_value
            FROM message_meta
            WHERE message_id = ? AND meta_category = ? AND meta_name = ?;`;

        try {
            const rows = msgDb.prepare(sql).all(messageId, category, name);

            if (0 === rows.length) {
                return cb(Errors.DoesNotExist('No value for category/name'));
            }

            //  single values are returned without an array
            if (1 === rows.length) {
                return cb(null, rows[0].meta_value);
            }

            return cb(
                null,
                rows.map(r => r.meta_value)
            ); //  map to array of values only
        } catch (err) {
            return cb(err);
        }
    }

    static getMetaValuesByMessageUuid(uuid, category, name, cb) {
        async.waterfall(
            [
                function getMessageId(callback) {
                    Message.getMessageIdByUuid(uuid, (err, messageId) => {
                        return callback(err, messageId);
                    });
                },
                function getMetaValues(messageId, callback) {
                    Message.getMetaValuesByMessageId(
                        messageId,
                        category,
                        name,
                        (err, values) => {
                            return callback(err, values);
                        }
                    );
                },
            ],
            (err, values) => {
                return cb(err, values);
            }
        );
    }

    loadMeta(cb) {
        /*
            Example of loaded this.meta:

            meta: {
                System: {
                    local_to_user_id: 1234,
                },
                FtnProperty: {
                    ftn_seen_by: [ "1/102 103", "2/42 52 65" ]
                }
            }
        */
        const sql = `SELECT meta_category, meta_name, meta_value
            FROM message_meta
            WHERE message_id = ?;`;

        try {
            const rows = msgDb.prepare(sql).all(this.messageId);
            for (const row of rows) {
                if (!(row.meta_category in this.meta)) {
                    this.meta[row.meta_category] = {};
                    this.meta[row.meta_category][row.meta_name] = row.meta_value;
                } else {
                    if (!(row.meta_name in this.meta[row.meta_category])) {
                        this.meta[row.meta_category][row.meta_name] = row.meta_value;
                    } else {
                        if (_.isString(this.meta[row.meta_category][row.meta_name])) {
                            this.meta[row.meta_category][row.meta_name] = [
                                this.meta[row.meta_category][row.meta_name],
                            ];
                        }

                        this.meta[row.meta_category][row.meta_name].push(row.meta_value);
                    }
                }
            }
            return cb(null);
        } catch (err) {
            return cb(err);
        }
    }

    load(loadWith, cb) {
        assert(_.isString(loadWith.uuid) || _.isNumber(loadWith.messageId));

        const self = this;

        async.series(
            [
                function loadMessage(callback) {
                    const whereField = loadWith.uuid ? 'message_uuid' : 'message_id';
                    try {
                        const msgRow = msgDb
                            .prepare(
                                `SELECT message_id, area_tag, message_uuid, reply_to_message_id, to_user_name, from_user_name, subject,
                                message, modified_timestamp, view_count
                                FROM message
                                WHERE ${whereField} = ?
                                LIMIT 1;`
                            )
                            .get(loadWith.uuid || loadWith.messageId);

                        if (!msgRow) {
                            return callback(
                                Errors.DoesNotExist('Message (no longer) available')
                            );
                        }

                        self.messageId = msgRow.message_id;
                        self.areaTag = msgRow.area_tag;
                        self.messageUuid = msgRow.message_uuid;
                        self.replyToMsgId = msgRow.reply_to_message_id;
                        self.toUserName = msgRow.to_user_name;
                        self.fromUserName = msgRow.from_user_name;
                        self.subject = msgRow.subject;
                        self.message = msgRow.message;

                        //  We use parseZone() to *preserve* the time zone information
                        self.modTimestamp = moment.parseZone(msgRow.modified_timestamp);

                        return callback(null);
                    } catch (err) {
                        return callback(err);
                    }
                },
                function loadMessageMeta(callback) {
                    self.loadMeta(err => {
                        return callback(err);
                    });
                },
                function loadHashTags(callback) {
                    //  :TODO:
                    return callback(null);
                },
            ],
            err => {
                return cb(err);
            }
        );
    }

    static deleteByMessageUuid(messageUuid, cb) {
        try {
            msgDb
                .prepare(
                    `DELETE FROM message
                    WHERE message_uuid = ?;`
                )
                .run(messageUuid);
            return cb(null);
        } catch (err) {
            return cb(err);
        }
    }

    persistMetaValue(category, name, value, cb) {
        try {
            if (!Array.isArray(value)) {
                value = [value];
            }

            const stmt = msgDb.prepare(
                `INSERT INTO message_meta (message_id, meta_category, meta_name, meta_value)
                VALUES (?, ?, ?, ?);`
            );
            for (const v of value) {
                stmt.run(this.messageId, category, name, coerceToText(v));
            }
            return cb(null);
        } catch (err) {
            return cb(err);
        }
    }

    //
    //  OR |bit| into this message's state_flags0, as one row.
    //
    //  updateMetaValue() cannot do this. message_meta's UNIQUE key includes
    //  meta_value (see database.js), so REPLACE INTO with a value that differs
    //  from what is stored has nothing to collide with and inserts a *second*
    //  row -- leaving a bitmask field holding '1' and '2' rather than '3', and
    //  reloading as an array rather than a value.
    //
    //  That was unreachable while nothing ever exported a message it had
    //  imported. EchoMail relay does exactly that.
    //
    setStateFlags0Bit(bit, cb) {
        return this.setStateFlags0BitAndMeta(bit, [], cb);
    }

    //
    //  setStateFlags0Bit(), and in the same transaction REPLACE each of
    //  |metaValues| -- [ { category, name, value } ] -- as updateMetaValue()
    //  would. The FTN exporter records a message's Exported bit and its MSGID
    //  together, once per message.
    //
    setStateFlags0BitAndMeta(bit, metaValues, cb) {
        const name = MessageConst.SystemMetaNames.StateFlags0;
        try {
            msgDb.transaction(() => {
                const rows = msgDb
                    .prepare(
                        `SELECT meta_value FROM message_meta
                        WHERE message_id = ? AND meta_category = 'System'
                          AND meta_name = ?;`
                    )
                    .all(this.messageId, name);

                const flags = rows.reduce(
                    (acc, row) => acc | (parseInt(row.meta_value, 10) || 0),
                    bit
                );

                msgDb
                    .prepare(
                        `DELETE FROM message_meta
                    WHERE message_id = ? AND meta_category = 'System'
                      AND meta_name = ?;`
                    )
                    .run(this.messageId, name);

                msgDb
                    .prepare(
                        `INSERT INTO message_meta (message_id, meta_category, meta_name, meta_value)
                    VALUES (?, 'System', ?, ?);`
                    )
                    .run(this.messageId, name, flags.toString());

                if (metaValues.length > 0) {
                    const replaceStmt = msgDb.prepare(
                        `REPLACE INTO message_meta (message_id, meta_category, meta_name, meta_value)
                        VALUES (?, ?, ?, ?);`
                    );
                    for (const mv of metaValues) {
                        const values = Array.isArray(mv.value) ? mv.value : [mv.value];
                        for (const v of values) {
                            replaceStmt.run(
                                this.messageId,
                                mv.category,
                                mv.name,
                                coerceToText(v)
                            );
                        }
                    }
                }

                this.meta.System = this.meta.System || {};
                this.meta.System[name] = flags.toString();
            })();
        } catch (err) {
            return cb(err);
        }
        //  outside the try: a throw from |cb| must not call it a second time
        return cb(null);
    }

    updateMetaValue(category, name, value, cb) {
        try {
            if (!Array.isArray(value)) {
                value = [value];
            }

            const stmt = msgDb.prepare(
                `REPLACE INTO message_meta (message_id, meta_category, meta_name, meta_value)
                VALUES (?, ?, ?, ?);`
            );
            for (const v of value) {
                stmt.run(this.messageId, category, name, coerceToText(v));
            }
            return cb(null);
        } catch (err) {
            return cb(err);
        }
    }

    persist(cb) {
        const containsNonWhitespaceCharacterRegEx = /\S/;
        if (!containsNonWhitespaceCharacterRegEx.test(this.message)) {
            return cb(Errors.Invalid('Empty message'));
        }

        if (!this.isValid()) {
            return cb(Errors.Invalid('Cannot persist invalid message!'));
        }

        const self = this;

        try {
            msgDb.transaction(() => {
                if (!self.messageUuid) {
                    //  |unparsedModTimestamp|: the date field of an imported
                    //  message that could not be read, as it arrived; the
                    //  stored date is then the time of import (#1314)
                    self.messageUuid = Message.createMessageUUID(
                        self.areaTag,
                        _.isString(self.unparsedModTimestamp)
                            ? self.unparsedModTimestamp
                            : self.modTimestamp,
                        self.subject,
                        self.message
                    );
                }

                const info = msgDb
                    .prepare(
                        `INSERT INTO message (area_tag, message_uuid, reply_to_message_id, to_user_name, from_user_name, subject, message, modified_timestamp)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?);`
                    )
                    .run(
                        self.areaTag,
                        self.messageUuid,
                        self.replyToMsgId,
                        self.toUserName,
                        self.fromUserName,
                        self.subject,
                        self.message,
                        getISOTimestampString(self.modTimestamp)
                    );
                self.messageId = info.lastInsertRowid;

                if (self.meta) {
                    /*
                        Example of self.meta:

                        meta: {
                            System: {
                                local_to_user_id: 1234,
                            },
                            FtnProperty: {
                                ftn_seen_by: [ "1/102 103", "2/42 52 65" ]
                            }
                        }
                    */
                    const metaStmt = msgDb.prepare(
                        `INSERT INTO message_meta (message_id, meta_category, meta_name, meta_value)
                        VALUES (?, ?, ?, ?);`
                    );
                    for (const category of Object.keys(self.meta)) {
                        for (const name of Object.keys(self.meta[category])) {
                            const val = self.meta[category][name];
                            for (const v of Array.isArray(val) ? val : [val]) {
                                metaStmt.run(
                                    self.messageId,
                                    category,
                                    name,
                                    coerceToText(v)
                                );
                            }
                        }
                    }
                }

                //  :TODO: hash tag support
            })();

            return cb(null, self.messageId);
        } catch (err) {
            return cb(err);
        }
    }

    //
    //  Rewrites a stored message, found by messageUuid, in place (#964):
    //  message_id is kept, so last read pointers, offline mail packets, replies
    //  and FTN export pointers still see the same message. The UPDATE triggers
    //  keep message_fts in step. No stored message with this UUID is an error;
    //  nothing is inserted.
    //
    //  Meta is merged at the (category, name) level: each pair this message
    //  carries in memory replaces every stored value for that pair (a name can
    //  hold several), and every other stored meta row is left as it is, such
    //  as state flags or properties added after the message was imported.
    //
    update(cb) {
        if (!this.isValid()) {
            return cb(Errors.Invalid('Cannot update invalid message!'));
        }

        if (!this.messageUuid) {
            return cb(Errors.Invalid("Cannot update without a valid 'messageUUID'"));
        }

        const self = this;

        try {
            msgDb
                .transaction(() => {
                    const row = msgDb
                        .prepare('SELECT message_id FROM message WHERE message_uuid = ?;')
                        .get(self.messageUuid);
                    if (!row) {
                        throw Errors.DoesNotExist(
                            `No message with UUID ${self.messageUuid} to update`
                        );
                    }

                    msgDb
                        .prepare(
                            `UPDATE message
                        SET area_tag = ?, reply_to_message_id = ?, to_user_name = ?, from_user_name = ?,
                            subject = ?, message = ?, modified_timestamp = ?
                        WHERE message_uuid = ?;`
                        )
                        .run(
                            self.areaTag,
                            self.replyToMsgId,
                            self.toUserName,
                            self.fromUserName,
                            self.subject,
                            self.message,
                            getISOTimestampString(self.modTimestamp),
                            self.messageUuid
                        );
                    self.messageId = row.message_id;

                    if (self.meta) {
                        const deleteStmt = msgDb.prepare(
                            `DELETE FROM message_meta
                        WHERE message_id = ? AND meta_category = ? AND meta_name = ?;`
                        );
                        const insertStmt = msgDb.prepare(
                            `INSERT OR IGNORE INTO message_meta (message_id, meta_category, meta_name, meta_value)
                        VALUES (?, ?, ?, ?);`
                        );
                        for (const category of Object.keys(self.meta)) {
                            for (const name of Object.keys(self.meta[category])) {
                                deleteStmt.run(self.messageId, category, name);
                                const val = self.meta[category][name];
                                for (const v of Array.isArray(val) ? val : [val]) {
                                    insertStmt.run(
                                        self.messageId,
                                        category,
                                        name,
                                        coerceToText(v)
                                    );
                                }
                            }
                        }
                    }
                    //  immediate: take the write lock before the SELECT, so another
                    //  connection cannot write between it and the UPDATE (SQLITE_BUSY)
                })
                .immediate();

            return cb(null, self.messageId);
        } catch (err) {
            return cb(err);
        }
    }

    deleteMessage(requestingUser, cb) {
        if (!this.userHasDeleteRights(requestingUser)) {
            return cb(
                Errors.AccessDenied('User does not have rights to delete this message')
            );
        }

        try {
            msgDb
                .prepare(
                    `DELETE FROM message
                    WHERE message_uuid = ?;`
                )
                .run(this.messageUuid);
            return cb(null);
        } catch (err) {
            return cb(err);
        }
    }

    _getQuotePrefix(source) {
        source = source || 'fromUserName';

        //  grab out the name member, so we don't try to build
        //  quote prefixes such as "@N" for "@NuSkooler@some.host", etc.
        const userName = this[source];
        return getQuotePrefixFromName(userName);
    }

    //  Where the tear line starts in |input|, or -1. See findTrailer().
    static getTearLinePosition(input) {
        return findTrailer(input).tearLinePos;
    }

    //  The trailer of a message given as an array of lines. See findTrailerLines().
    static findTrailerLines(lines) {
        return findTrailerLines(lines);
    }

    getQuoteLines(options, cb) {
        if (!options.termWidth || !options.termHeight || !options.cols) {
            return cb(Errors.MissingParam());
        }

        options.startCol = options.startCol || 1;
        options.includePrefix = _.get(options, 'includePrefix', true);
        options.ansiResetSgr =
            options.ansiResetSgr ||
            ANSI.getSGRFromGraphicRendition({ fg: 39, bg: 49 }, true);
        options.ansiFocusPrefixSgr =
            options.ansiFocusPrefixSgr ||
            ANSI.getSGRFromGraphicRendition({ intensity: 'bold', fg: 39, bg: 49 });
        options.isAnsi = options.isAnsi || isAnsi(this.message); //  :TODO: If this.isAnsi, use that setting

        /*
            Some long text that needs to be wrapped and quoted should look right after
            doing so, don't ya think? yeah I think so

            Nu> Some long text that needs to be wrapped and quoted should look right
            Nu> after doing so, don't ya think? yeah I think so

            Ot> Nu> Some long text that needs to be wrapped and quoted should look
            Ot> Nu> right after doing so, don't ya think? yeah I think so

        */
        const quotePrefix =
            options.quotePrefix !== undefined
                ? options.quotePrefix
                : options.includePrefix
                  ? this._getQuotePrefix(options.prefixSource || 'fromUserName')
                  : '';

        //  When the caller explicitly provides a quotePrefix, the content is
        //  known plain text (e.g. HTML-stripped AP note). Skip isFormattedLine
        //  checks and always word-wrap, regardless of non-ASCII characters.
        const skipFormattedCheck = options.quotePrefix !== undefined;

        //  The least width text is wrapped to, however narrow the quote is or
        //  however long its prefixes are: lines may run over |cols| rather
        //  than lose text or be broken into a letter or two each.
        const MinWrapWidth = 10;

        //  Whether |linePrefix| (a quote's own prefix) leaves room to repeat
        //  it on each wrapped line.
        function hasRoomFor(linePrefix) {
            return (
                options.cols - (quotePrefix.length + linePrefix.length) >= MinWrapWidth
            );
        }

        //  |text| wrapped to fit, each line prefixed with |quotePrefix| and
        //  |linePrefix| (the text's own quote prefix, if any). Every word is
        //  kept.
        function getWrapped(text, linePrefix = '') {
            if (linePrefix && !hasRoomFor(linePrefix)) {
                //  a long run of nested prefixes: on the first line only
                return getWrapped(`${linePrefix}${text}`);
            }

            const wrapOpts = {
                width: Math.max(
                    options.cols - (quotePrefix.length + linePrefix.length),
                    MinWrapWidth
                ),
                tabHandling: 'expand',
                tabWidth: 4,
            };

            //  A tab where a line breaks can leave the spaces it expands to
            //  at the start of the next one: dropped there (not for a
            //  caller's own prefix, which is quoted as it always was)
            return wordWrapText(text, wrapOpts).wrapped.map(
                (w, i) =>
                    `${quotePrefix}${linePrefix}${i > 0 && !skipFormattedCheck ? w.replace(/^ +/, '') : w}`
            );
        }

        //  |s| with each tab expanded to spaces, to the next multiple of 4
        //  columns, as getWrapped() expands them
        function expandTabs(s) {
            return s.split('\t').reduce((out, part, i) => {
                if (i > 0) {
                    const col = renderStringLength(out, BODY_MEASURE);
                    out += ' '.repeat(4 - (col % 4));
                }
                return out + part;
            }, '');
        }

        //  A pre-formatted line (see formattedLineKind()): indented prose
        //  wraps, keeping its indent on each line; anything else (art,
        //  columns, codes) is cut to what fits on screen.
        function getFormattedLines(line, kind) {
            const room = options.cols - quotePrefix.length;

            if ('indent' !== kind) {
                //  as it is if it fits, else cut (a tab, expanded, takes room)
                const shown = line.includes('\t') ? expandTabs(line) : line;
                return renderStringLength(shown, BODY_MEASURE) <= room
                    ? [`${quotePrefix}${line}`]
                    : [`${quotePrefix}${renderCrop(shown, room, BODY_MEASURE)}`];
            }

            const lead = line.match(/^[ \t]*/)[0];
            const indentWidth = expandTabs(lead).length;
            const text = line.slice(lead.length);

            if (indentWidth + renderStringLength(text, BODY_MEASURE) <= room) {
                return [`${quotePrefix}${line}`]; //  fits: as it is
            }

            const indent = ' '.repeat(indentWidth);
            if (hasRoomFor(indent)) {
                return getWrapped(text, indent);
            }

            //  Too deep to repeat: the indent on the first line only, if its
            //  first word fits after it; the rest wraps to the full width.
            const firstRoom = room - indentWidth;
            const firstWord = text.split(' ')[0];
            if (
                firstRoom > 0 &&
                renderStringLength(firstWord, BODY_MEASURE) <= firstRoom
            ) {
                const first = wordWrapText(text, { width: firstRoom }).wrapped[0];
                if (text.startsWith(first)) {
                    const rest = text.slice(first.length).trimStart();
                    return [
                        `${quotePrefix}${indent}${first.trimEnd()}`,
                        ...(rest ? getWrapped(rest) : []),
                    ];
                }
            }
            return getWrapped(text);
        }

        if (options.isAnsi) {
            ansiPrep(
                this.message.replace(/\r?\n/g, '\r\n'), //  normalized LF -> CRLF
                {
                    termWidth: options.termWidth,
                    termHeight: options.termHeight,
                    cols: options.cols,
                    rows: 'auto',
                    startCol: options.startCol,
                    forceLineTerm: true,
                },
                (err, prepped) => {
                    //  '' is a result (nothing but controls); if rendering
                    //  failed, the text as it is, cleaned as the canvas
                    //  output would be
                    if (err) {
                        prepped = stripTerminalControls(this.message, {
                            fontSelect: true,
                        });
                    }

                    let lastSgr = '';
                    const split = splitTextAtTerms(prepped);

                    const quoteLines = [];
                    const focusQuoteLines = [];

                    //
                    //  Do not include quote prefixes (e.g. XX> ) on ANSI replies (and therefor quote builder)
                    //  as while this works in ENiGMA, other boards such as Mystic, WWIV, etc. will try to
                    //  strip colors, colorize the lines, etc. If we exclude the prefixes, this seems to do
                    //  the trick and allow them to leave them alone!
                    //
                    split.forEach(l => {
                        quoteLines.push(`${lastSgr}${l}`);

                        focusQuoteLines.push(
                            `${options.ansiFocusPrefixSgr}>${lastSgr}${renderSubstr(
                                l,
                                1,
                                l.length - 1
                            )}`
                        );
                        //  The last SGR of the line, so the next quoted line
                        //  starts in its colour. A regex rather than the pipe
                        //  code tokenizer: the two agree on every well-formed
                        //  SGR (they differ only on malformed ones, such as a
                        //  parameter longer than four digits), so a walk
                        //  would add nothing.
                        lastSgr =
                            (l.match(
                                /(?:\x1b\x5b)[?=;0-9]*m(?!.*(?:\x1b\x5b)[?=;0-9]*m)/
                            ) || [])[0] || ''; //  eslint-disable-line no-control-regex
                    });

                    quoteLines[quoteLines.length - 1] += options.ansiResetSgr;

                    return cb(null, quoteLines, focusQuoteLines, true);
                }
            );
        } else {
            //
            //  Plain text is reflowed: consecutive lines of prose are joined
            //  and rewrapped to fit. Lines that are not prose stay on lines
            //  of their own:
            //
            //  - lines already quoted ("XX> ", "> ", " XX>> ", ...) keep their
            //    own prefix; an overlong one wraps with that prefix, its end
            //    running on into the next line quoted the same way
            //  - tear lines ("---"), origin lines (" * Origin: ...") and the
            //    signature delimiter ("-- "), and the signature lines below it
            //  - list items ("- ", "* ", "1. ", ...) each start a new line
            //  - pre-formatted lines (pipe codes, indented text, ...) at the
            //    start of a paragraph are kept as they are
            //
            //  The trailer at the end of the message (tear line, tagline,
            //  origin) is quoted too, each line on its own.
            //
            //  Initials (1-3 letters or digits) need a space, or nothing, after
            //  them, so "x>5" is prose. In a sample of 20,000 echomail messages
            //  initials were 1 or 2 characters nearly always, 3 in a handful.
            const QUOTE_LINE_RE = /^( {0,2})((?:(?:[A-Za-z0-9]{1,3}>+(?!\S)|>+)[ \t]*)+)/;
            const SIG_DELIMITER_RE = /^-- ?$/;
            //  Lines kept off the reflowed text. Looser than TearLineRe, which
            //  finds the tear line of the trailer: any line starting with
            //  exactly three dashes ("---", "--- snip ---", "---GoldED"), and
            //  origin lines, wherever they are, stay on their own lines.
            const OWN_LINE_RE = /^(?:---(?!-)| {1,2}\* Origin: )/;
            const LIST_ITEM_RE = /^\s*(?:[-*+]|[0-9]{1,3}[.)])\s+\S/;

            const isBlank = line => 0 === line.trim().length;

            //  terminal controls other than colour (BS among them) are
            //  removed first; tabs and line ends stay
            let input = stripTerminalControls(this.message)
                .replace(/\r\n/g, '\n')
                .trimEnd();

            //  The trailer (tear line, tagline, origin) is quoted after the
            //  text, each line on its own (see the end of this block).
            const trailerPos = findTrailer(input).trailerPos;
            const trailerLines =
                trailerPos > -1 ? input.slice(trailerPos).split(/\r\n|\r|\n/) : [];
            if (trailerPos > -1) {
                input = input.slice(0, trailerPos).replace(/(?:\r\n|\r|\n)$/, '');
            }

            //  a lone CR ends a line too, as it does on a terminal
            const lines = input.split(/\r\n|\r|\n/);

            //  leading blank lines quote as nothing
            while (lines.length > 0 && isBlank(lines[0])) {
                lines.shift();
            }

            const quoted = [];
            let buf = '';
            let inSignature = false;
            //  The end of an existing quote line too long to fit: it runs on
            //  into the next line with the same prefix, so a quoted paragraph
            //  is rewrapped rather than left with a short line after each one.
            let carry = null;

            const flush = () => {
                if (buf.length > 0) {
                    quoted.push(...getWrapped(buf));
                    buf = '';
                }
                if (carry) {
                    quoted.push(...getWrapped(carry.text, carry.linePrefix));
                    carry = null;
                }
            };

            const startsOwnLine = text =>
                OWN_LINE_RE.test(text) ||
                SIG_DELIMITER_RE.test(text) ||
                LIST_ITEM_RE.test(text);

            const formattedKind = line =>
                skipFormattedCheck ? null : formattedLineKind(line);

            const pushOwnLine = line => {
                const kind = formattedKind(line);
                if (kind) {
                    quoted.push(...getFormattedLines(line, kind));
                } else {
                    quoted.push(...getWrapped(line));
                }
            };

            lines.forEach(rawLine => {
                //  trailing space would only wrap into a line of its own
                const line = rawLine.trimEnd();

                if (isBlank(line)) {
                    //  FSC-0032 states something about leaving blank lines fully
                    //  blank (without a prefix) but it seems nicer (and more
                    //  consistent with other systems) to put 'em in.
                    flush();
                    return quoted.push(quotePrefix);
                }

                const quoteMatch = line.match(QUOTE_LINE_RE);
                if (quoteMatch) {
                    //  the line's own prefix, less one leading space: " AB> " -> "AB> "
                    let linePrefix = quoteMatch[1].slice(1) + quoteMatch[2];
                    let text = line.slice(quoteMatch[0].length);

                    if (
                        carry &&
                        carry.linePrefix.trimEnd() === linePrefix.trimEnd() &&
                        !isBlank(text) &&
                        !startsOwnLine(text)
                    ) {
                        text = `${carry.text.trimEnd()} ${text}`;
                        linePrefix = carry.linePrefix;
                        carry = null;
                    } else {
                        flush();

                        if (!skipFormattedCheck && isFormattedLine(text)) {
                            //  Pre-formatted (pipe codes, a run of spaces, ...)
                            //  at the start of a quote: as it is, never run on.
                            //  One too long to fit wraps with its prefix rather
                            //  than being cut short.
                            const asIs = `${quotePrefix}${line.replace(/^ /, '')}`;
                            return asIs.length <= options.cols
                                ? quoted.push(asIs)
                                : quoted.push(...getWrapped(text, linePrefix));
                        }
                    }

                    const wrapped = getWrapped(text, linePrefix);
                    if (wrapped.length > 1 && hasRoomFor(linePrefix)) {
                        quoted.push(...wrapped.slice(0, -1));
                        carry = {
                            linePrefix,
                            text: wrapped[wrapped.length - 1].slice(
                                quotePrefix.length + linePrefix.length
                            ),
                        };
                    } else {
                        quoted.push(...wrapped);
                    }
                    return;
                }

                if (carry) {
                    flush();
                }

                if (SIG_DELIMITER_RE.test(line)) {
                    flush();
                    inSignature = true;
                    return quoted.push(`${quotePrefix}${rawLine}`); //  "-- " keeps its space
                }

                if (inSignature || OWN_LINE_RE.test(line)) {
                    flush();
                    return pushOwnLine(line);
                }

                if (LIST_ITEM_RE.test(line)) {
                    flush();
                }

                //  Pre-formatted lines are never joined into a paragraph, except
                //  prose with codes after the start of one (as it always was)
                const kind = formattedKind(line);
                if (kind && (0 === buf.length || 'codes' !== kind)) {
                    flush();
                    return quoted.push(...getFormattedLines(line, kind));
                }

                if (0 === buf.length) {
                    //  start of a paragraph or list item
                    buf = line;
                } else {
                    buf += ` ${line}`;
                }
            });

            flush();

            //  Each trailer line on its own, wrapped (never cut) if too long.
            //  SEEN-BY and kludge lines stay out; the importers keep them out
            //  of the body, so this is only in case one gets there.
            //
            //  With no quote prefix at all, the trailer is left out: quoted bare,
            //  its tear line and origin would start lines of the reply, and an
            //  FTN tosser would take them for the reply's own (and end the
            //  message at the origin).
            //
            const trailer =
                quotePrefix.length > 0
                    ? trailerLines
                          .map(line => line.trimEnd())
                          .filter(
                              line =>
                                  !line.startsWith('\x01') && !line.startsWith('SEEN-BY:')
                          )
                    : [];
            while (
                trailer.length > 0 &&
                isBlankTrailerLine(trailer[trailer.length - 1])
            ) {
                trailer.pop();
            }
            trailer.forEach(line => {
                if (isBlankTrailerLine(line)) {
                    return quoted.push(quotePrefix);
                }
                quoted.push(...getWrapped(line));
            });

            if (0 === quoted.length) {
                quoted.push(quotePrefix);
            }
            return cb(null, quoted, null, false);
        }
    }
};
