/* jslint node: true */
'use strict';

//
//  FTN nodelists, compiled from the file areas.
//
//  The tosser routes NetMail by pattern (scannerTossers.ftn_bso.netMail.routes)
//  and never reads a nodelist, so a board has nothing to look a node up in.
//  This finds the newest nodelist of each network in the file areas the TIC
//  processor already fills, unpacks it and keeps its entries in a database
//  of its own, db/nodelist.sqlite3. Menu modules and mods then ask it:
//  findNode('21:1/100'), searchNodes('Smith').
//
//  The database is a cache: everything in it can be compiled again from the
//  lists, and nothing else is kept there.
//
//  Which areas and file names make a network's list is that network's
//  configuration, both keys being needed:
//
//      messageNetworks.ftn.networks.<name>.nodelist  { areas, fileNames }
//
//  - "Newest" is the date in the list's own first line (";A ... Day number
//    341"), not the upload date: an imported or re-hatched archive can carry
//    an old list.
//  - A list is read from a plain file (Z2DAILY.341) or from inside any
//    archive the configured archivers can extract (NODELIST.Z38, an infopack
//    ZIP with the list among other files). Only files and members with the
//    configured names are opened, within fixed limits.
//  - A file is a list when its first line says so with a day that exists,
//    and the CRC that line states is the list's. A NODEDIFF is not a list,
//    and is not applied. A list dated ahead of the clock waits for its day.
//  - What each file holds is remembered until the file changes, so after
//    the first run only new files are opened. A list that turns out damaged
//    is remembered too, and the next newest is taken.
//  - A network whose areas have no list left (emptied at New Year, say)
//    keeps the entries of its last compiled list.
//
//  Compiled by a scheduled event (compileNodelistsScheduledEvent, in the
//  default eventScheduler.events), which opens no file when nothing
//  changed. It is informational only: nothing here takes part in
//  routing.
//
//  * FTS-5000.005, The Distribution Nodelist @ http://ftsc.org/docs/fts-5000.005
//  * FTS-5001.006, Nodelist flags and userflags @ http://ftsc.org/docs/fts-5001.006
//

//  ENiGMA½
const configModule = require('./config.js');
const Address = require('./ftn_address.js');

//  deps
const fs = require('fs');
const fse = require('fs-extra');
const paths = require('path');
const iconv = require('iconv-lite');
const _ = require('lodash');

const LIST = 'nodelist';

//  a list's first line: ";A FidoNet Nodelist for Monday, December 7, 2026 -- Day number 341 : 00808"
const DAY_NUMBER_RE = /Day\s+number\s+(\d{1,3})\b/i;
const YEAR_RE = /\b((?:19|20)\d\d)\b/;
const CRC_RE = /:\s*(\d{1,5})\s*$/;
//  an edit command of a NODEDIFF: A<n>, C<n> or D<n> on a line of its own
const DIFF_COMMAND_RE = /^[ACD]\d+$/i;
//  "NODELIST(1).338" is the area's copy of NODELIST.338 under a taken name
const COPY_SUFFIX_RE = /\(\d+\)(?=\.[^.]*$|$)/;
//  how much of a file is read to tell whether it is a list
const HEAD_BYTES = 512;
//  a list may be dated this far ahead of the board's clock: a hub east of
//  here issues tomorrow's list while it is still today
const FUTURE_TOLERANCE_DAYS = 2;

//
//  A list comes from a file area, which may take uploads, and an archive in
//  it from whoever sent it: everything read is bounded. The largest FidoNet
//  nodelist there has been is a few megabytes.
//
const MaxListBytes = 16 * 1024 * 1024;
const MaxTotalExtractedBytes = 2 * MaxListBytes;
const MaxMemberCount = 8;

//  what an entry keeps of an over-long field
const MaxFieldLength = 96;
const MaxFlagsLength = 512;
const MaxAddressPart = 65535;

const SCHEMA = `
    CREATE TABLE IF NOT EXISTS node (
        network     TEXT NOT NULL,
        list        TEXT NOT NULL,      --  nodelist
        zone        INTEGER NOT NULL,
        net         INTEGER NOT NULL,
        node        INTEGER NOT NULL,
        point       INTEGER NOT NULL DEFAULT 0,
        address     TEXT NOT NULL,      --  21:1/100 or 21:1/100.1
        kind        TEXT NOT NULL,      --  Zone Region Host Hub Pvt Hold Down Node Point
        name        TEXT,
        location    TEXT,
        sysop       TEXT,
        phone       TEXT,
        speed       TEXT,
        flags       TEXT
    );
    --  no unique key: "Zone,46" and "Region,46" are both 46:46/0
    CREATE INDEX IF NOT EXISTS node_by_list ON node (network, list);
    CREATE INDEX IF NOT EXISTS node_by_address ON node (address);
    CREATE INDEX IF NOT EXISTS node_by_sysop ON node (sysop COLLATE NOCASE);

    CREATE TABLE IF NOT EXISTS source (
        network     TEXT NOT NULL,
        list        TEXT NOT NULL,
        area_tag    TEXT,
        file_id     INTEGER,
        file_name   TEXT,
        member      TEXT,
        signature   TEXT,               --  of the file the list was read from
        year        INTEGER,
        day         INTEGER,
        title       TEXT,
        entries     INTEGER,
        compiled_at TEXT,
        PRIMARY KEY (network, list)
    );

    --  what a file of the file base holds for a set of file names:
    --  [{ member, year, day, title }], or why it could not be read
    CREATE TABLE IF NOT EXISTS file_seen (
        file_id     INTEGER NOT NULL,
        names       TEXT NOT NULL,
        signature   TEXT NOT NULL,
        lists       TEXT NOT NULL,
        error       TEXT,
        PRIMARY KEY (file_id, names)
    );
`;

let compiling = null;
//  the lines of the last scheduled run, so that what stays the same from
//  run to run ("no list in ...") is logged once and not every hour
let lastEventLines = new Set();
let tempSession = null;

function createSchema(db) {
    db.exec(SCHEMA);
}

//  the database, or undefined before it is open
function openDb() {
    return require('./database.js').dbs.nodelist;
}

function getDb() {
    const db = openDb();
    if (!db) {
        throw new Error('The nodelist database is not open');
    }
    return db;
}

function log() {
    return require('./logger.js').log;
}

//  config.js sets get() once the configuration is loaded: ask it at call time
function Config() {
    return configModule.get();
}

function archiveUtil() {
    return require('./archive_util.js');
}

function temptmp() {
    if (!tempSession) {
        tempSession = require('temptmp').createTrackedSession('ftn_nodelist');
    }
    return tempSession;
}

function asArray(v) {
    if (_.isUndefined(v) || null === v) {
        return [];
    }
    return Array.isArray(v) ? v : [v];
}

const nonEmptyStrings = v =>
    asArray(v)
        .filter(x => _.isString(x) && x.trim().length > 0)
        .map(x => x.trim());

//
//  { configured: { networkName: { areas, fileNames } }, incomplete: [ names ] }
//  for the networks with a |nodelist| block. Both keys are needed: without
//  file names every file of the areas would have to be opened to see what
//  it is.
//
function getNetworksConfig() {
    const networks = _.get(Config(), 'messageNetworks.ftn.networks', {});
    const configured = {};
    const incomplete = [];
    Object.entries(networks || {}).forEach(([name, network]) => {
        const spec = network && network[LIST];
        if (!_.isPlainObject(spec)) {
            return;
        }
        const areas = nonEmptyStrings(spec.areas);
        const fileNames = nonEmptyStrings(spec.fileNames);
        if (0 === areas.length || 0 === fileNames.length) {
            return incomplete.push(name);
        }
        configured[name] = { areas, fileNames };
    });
    return { configured, incomplete };
}

//  "NODELIST.*" matches NODELIST.338 and the area's copy NODELIST(1).338
function nameMatches(name, patterns) {
    const base = paths.basename(String(name)).replace(COPY_SUFFIX_RE, '');
    return patterns.some(re => re.test(base));
}

//  true for a |day| that |year| has
function isRealDay(year, day) {
    const leap = (0 === year % 4 && 0 !== year % 100) || 0 === year % 400;
    return year >= 1984 && day >= 1 && day <= (leap ? 366 : 365);
}

//
//  true for a list dated no later than |now| plus the tolerance. Asked when
//  the newest list is picked, at every run, and not when a file is read:
//  what a file holds is remembered, and a list refused for its date today
//  is a good list once its day has come.
//
function isDue(year, day, now) {
    const listDay = Date.UTC(year, 0, day);
    const limit = now.getTime() + FUTURE_TOLERANCE_DAYS * 24 * 60 * 60 * 1000;
    return listDay <= limit;
}

//
//  { year, day, title, crc } from the first lines of a list, or null. It is
//  a list when the first line is the one FTS-5000 gives it, the day exists,
//  and what follows is not an edit command: a NODEDIFF begins with the first
//  line of the list it changes. Whether the day has come is isDue()'s.
//
function parseHeader(buf) {
    const lines = iconv.decode(buf, 'cp437').split(/\r\n|\n|\r/);
    const first = lines[0] || '';
    if (!first.startsWith(';')) {
        return null;
    }
    const dayMatch = first.match(DAY_NUMBER_RE);
    const yearMatch = first.match(YEAR_RE);
    if (!dayMatch || !yearMatch) {
        return null;
    }
    const year = parseInt(yearMatch[1], 10);
    const day = parseInt(dayMatch[1], 10);
    if (!isRealDay(year, day)) {
        return null;
    }
    const second = lines.slice(1).find(l => l.trim().length > 0);
    if (second && DIFF_COMMAND_RE.test(second.trim())) {
        return null;
    }
    const crc = first.match(CRC_RE);
    return {
        year,
        day,
        title: first.replace(/^;[A-Z]?\s*/, '').trim(),
        crc: crc ? parseInt(crc[1], 10) : null,
    };
}

//  CRC-16 (polynomial 0x1021, start 0), as FTS-5000 asks of a list
function crc16(buf) {
    let crc = 0;
    for (let i = 0; i < buf.length; ++i) {
        crc ^= buf[i] << 8;
        for (let bit = 0; bit < 8; ++bit) {
            crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
        }
    }
    return crc;
}

//
//  Whether |buf|, a whole list, has the CRC its first line states: the CRC
//  is of everything after that line, up to the end-of-file mark. A list cut
//  short in transit fails it. True when the first line states none.
//
function hasValidCrc(buf, crc) {
    if (!_.isInteger(crc)) {
        return true;
    }
    let start = buf.indexOf(0x0a);
    if (start < 0) {
        start = buf.indexOf(0x0d);
    }
    if (start < 0) {
        return false;
    }
    const eof = buf.indexOf(0x1a, start + 1);
    return crc16(buf.subarray(start + 1, eof < 0 ? buf.length : eof)) === crc;
}

function readHead(filePath) {
    const fd = fs.openSync(filePath, 'r');
    try {
        const buf = Buffer.alloc(HEAD_BYTES);
        const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
        return buf.subarray(0, n);
    } finally {
        fs.closeSync(fd);
    }
}

//  The size of |filePath| if it is a regular file within the limit, else -1
function listFileSize(filePath) {
    let stat;
    try {
        stat = fs.lstatSync(filePath);
    } catch (e) {
        return -1;
    }
    return stat.isFile() && stat.size <= MaxListBytes ? stat.size : -1;
}

const promised = fn => new Promise((resolve, reject) => fn(reject, resolve));

function detectArchiveType(filePath) {
    return new Promise(resolve => {
        archiveUtil()
            .getInstance()
            .detectType(filePath, (err, archType) => resolve(err ? null : archType));
    });
}

//  a member an archiver may be asked for, that stays inside the directory
function isSafeMemberName(name) {
    if (!_.isString(name) || !archiveUtil().isSafeMemberArg(name)) {
        return false;
    }
    return (
        !paths.isAbsolute(name) &&
        !/^[A-Za-z]:/.test(name) &&
        !name.split(/[/\\]/).includes('..')
    );
}

//
//  Extracts |members| of the archive at |filePath|, and nothing else, and
//  calls |withFiles([{ member, path }])| with what landed.
//
//  The members are named by the archive, so nothing about them is taken on
//  trust: extractTo() falls back to a full decompress when the archiver has
//  no way to extract by name, and the sizes listEntries() gives are read
//  from the archiver's output. What counts is what is on disk afterwards:
//  only regular files inside the directory, each within the size limit and
//  all of them within the total, are handed on.
//
async function withExtracted(filePath, archType, members, withFiles) {
    const ArchiveUtil = archiveUtil();
    const tempDir = await promised((reject, resolve) =>
        temptmp().mkdir({ prefix: 'enignodelist-' }, (err, dir) =>
            err ? reject(err) : resolve(dir)
        )
    );
    try {
        await promised((reject, resolve) =>
            ArchiveUtil.getInstance().extractTo(
                filePath,
                tempDir,
                archType,
                members,
                err => (err ? reject(err) : resolve())
            )
        );

        const landed = [];
        let totalBytes = 0;
        for (const member of members) {
            const path = await new Promise(resolve =>
                ArchiveUtil.findExtractedFile(tempDir, member, (err, found) =>
                    resolve(err ? null : found)
                )
            );
            const size = path ? listFileSize(path) : -1;
            if (size < 0 || totalBytes + size > MaxTotalExtractedBytes) {
                continue;
            }
            totalBytes += size;
            landed.push({ member, path });
        }
        return await withFiles(landed);
    } finally {
        await fse.remove(tempDir).catch(() => {});
    }
}

//  The members of an archive that may be lists: [ names ], by |patterns|
async function candidateMembers(filePath, archType, patterns) {
    const entries = await promised((reject, resolve) =>
        archiveUtil()
            .getInstance()
            .listEntries(filePath, archType, (err, list) =>
                err ? reject(err) : resolve(list || [])
            )
    );
    return entries
        .filter(
            e =>
                e &&
                isSafeMemberName(e.fileName) &&
                nameMatches(e.fileName, patterns) &&
                !(e.byteSize > MaxListBytes)
        )
        .map(e => e.fileName)
        .slice(0, MaxMemberCount);
}

//
//  Calls |withFiles([{ member, path }])| with the files of |entry| that may
//  be lists: the file itself when it is one by name, or the members of an
//  archive that are. |onlyMember| narrows an archive down to that member.
//
async function withListFiles(entry, patterns, onlyMember, withFiles) {
    const archType = await detectArchiveType(entry.filePath);
    if (!archType) {
        const isList =
            nameMatches(entry.fileName, patterns) && listFileSize(entry.filePath) >= 0;
        return withFiles(
            isList ? [{ member: entry.fileName, path: entry.filePath }] : []
        );
    }
    let members = await candidateMembers(entry.filePath, archType, patterns);
    if (onlyMember) {
        members = members.filter(m => m === onlyMember);
    }
    if (0 === members.length) {
        return withFiles([]);
    }
    return withExtracted(entry.filePath, archType, members, withFiles);
}

//
//  The files of |areas| in the file base, newest upload first, each with its
//  path and a signature that changes when its content does. Files a scan
//  marked infected are left out.
//
async function areaFiles(areas) {
    const FileEntry = require('./file_entry.js');
    const fileIds = await promised((reject, resolve) =>
        FileEntry.findFiles(
            {
                areaTag: areas,
                sort: 'upload_timestamp',
                order: 'descending',
                excludeInfected: true,
            },
            (err, ids) => (err ? reject(err) : resolve(ids || []))
        )
    );

    const files = [];
    for (const fileId of fileIds) {
        const basic = await new Promise(resolve =>
            FileEntry.loadBasicEntry(fileId, {}, (err, e) => resolve(err ? null : e))
        );
        if (!basic) {
            continue;
        }
        let filePath;
        let stat;
        try {
            filePath = new FileEntry(basic).filePath;
            stat = fs.statSync(filePath);
        } catch (e) {
            continue; //  gone from the disk, or a storage tag that is no more
        }
        files.push({
            fileId,
            areaTag: basic.areaTag,
            fileName: basic.fileName,
            filePath,
            //  the hash the file base keeps; a replaced file changes it
            signature: basic.fileSha256 || `${stat.size}:${stat.mtimeMs}`,
        });
    }
    return files;
}

//
//  [{ member, year, day, title, crc }] for one file of the file base. What a
//  file holds is remembered until the file changes, and so is a failure to
//  read it: it is reported once, not at every run. |force| reads the file
//  again whatever is remembered of it.
//
async function listsInFile(entry, patterns, namesKey, force, progress) {
    const d = getDb();
    const cached = d
        .prepare(
            'SELECT signature, lists FROM file_seen WHERE file_id = ? AND names = ?;'
        )
        .get(entry.fileId, namesKey);
    const sameFile = cached && cached.signature === entry.signature;
    if (!force && sameFile) {
        return JSON.parse(cached.lists);
    }

    let lists = [];
    let error = null;
    try {
        lists = await withListFiles(entry, patterns, null, files =>
            files
                .map(({ member, path }) => {
                    const header = parseHeader(readHead(path));
                    return header ? Object.assign({ member }, header) : null;
                })
                .filter(Boolean)
        );
    } catch (err) {
        error = err.message;
        progress(`  ${entry.areaTag}/${entry.fileName}: not readable (${error})`);
        //
        //  With force, a file read before, unchanged since, that cannot be
        //  read this time (archiver error, timeout) keeps what it was
        //  remembered to hold, a member forgotten as no list left out: the
        //  compile tries its lists, and an older list does not take the
        //  place of the one compiled from it.
        //
        if (sameFile) {
            return JSON.parse(cached.lists);
        }
    }
    d.prepare(
        `REPLACE INTO file_seen (file_id, names, signature, lists, error)
        VALUES (?, ?, ?, ?, ?);`
    ).run(entry.fileId, namesKey, entry.signature, JSON.stringify(lists), error);
    return lists;
}

//
//  Remembers that |member| of a file is no list after all (its CRC is wrong,
//  it holds no entries), so that it is neither picked nor reported again
//  until the file changes.
//
function forgetList(cand, reason) {
    const d = getDb();
    const row = d
        .prepare('SELECT lists FROM file_seen WHERE file_id = ? AND names = ?;')
        .get(cand.entry.fileId, cand.namesKey);
    const lists = (row ? JSON.parse(row.lists) : []).filter(
        l => l.member !== cand.member
    );
    d.prepare(
        `REPLACE INTO file_seen (file_id, names, signature, lists, error)
        VALUES (?, ?, ?, ?, ?);`
    ).run(
        cand.entry.fileId,
        cand.namesKey,
        cand.entry.signature,
        JSON.stringify(lists),
        reason
    );
}

function displayText(s) {
    return String(s || '')
        .replace(/_/g, ' ')
        .trim()
        .slice(0, MaxFieldLength);
}

//  a zone, net, node or point number: digits only, within 16 bits
function addressPart(text) {
    const t = String(text || '').trim();
    if (!/^\d{1,5}$/.test(t)) {
        return -1;
    }
    const n = parseInt(t, 10);
    return n <= MaxAddressPart ? n : -1;
}

//
//  The entries of a nodelist or pointlist (FTS-5000 / FTS-5002):
//
//    Zone,2,...  Region,33,...  Host,332,...      zone / net, entry ".../0"
//    ,706,... Hub,100,... Pvt|Hold|Down,n,...      a node of the current net
//    Boss,21:1/100                                the following lines are its points
//    ,1,... or Point,1,...                         a point (after Boss)
//
function parseList(text) {
    const entries = [];
    let zone = 0;
    let net = 0;
    let boss = null;
    //  after a Boss line that names no address, the lines that follow are
    //  points of nobody: they are skipped, not taken for nodes
    let lostBoss = false;

    for (const raw of text.split(/\r\n|\n|\r/)) {
        const line = raw.replace(/\x1a/g, '').trim();
        if (!line || line.startsWith(';')) {
            continue;
        }
        const f = line.split(',');
        const keyword = f[0].trim().toLowerCase();

        if ('boss' === keyword) {
            const addr = Address.fromString((f[1] || '').trim());
            boss = addr && addr.zone && addr.net ? addr : null;
            lostBoss = !boss;
            continue;
        }

        const num = addressPart(f[1]);
        if (num < 0) {
            continue;
        }

        let kind;
        let node;
        let point = 0;
        let z = zone;
        let n = net;

        switch (keyword) {
            case 'zone':
                zone = net = num;
                boss = null;
                lostBoss = false;
                z = n = num;
                node = 0;
                kind = 'Zone';
                break;
            case 'region':
            case 'host':
                if (!zone) {
                    continue;
                }
                net = num;
                boss = null;
                lostBoss = false;
                n = num;
                node = 0;
                kind = 'region' === keyword ? 'Region' : 'Host';
                break;
            case '':
            case 'point':
            case 'hub':
            case 'pvt':
            case 'hold':
            case 'down':
                if (lostBoss) {
                    continue;
                }
                if (boss) {
                    //  a pointlist's Boss block, or a point in a nodelist
                    z = boss.zone;
                    n = boss.net;
                    node = boss.node || 0;
                    point = num;
                    kind =
                        '' === keyword || 'point' === keyword
                            ? 'Point'
                            : _.capitalize(keyword);
                } else {
                    if (!zone || 'point' === keyword) {
                        continue;
                    }
                    node = num;
                    kind = '' === keyword ? 'Node' : _.capitalize(keyword);
                }
                break;
            default:
                continue; //  unknown keyword: skip the line (FTS-5000 says so)
        }

        entries.push({
            zone: z,
            net: n,
            node,
            point,
            address: `${z}:${n}/${node}${point ? `.${point}` : ''}`,
            kind,
            name: displayText(f[2]),
            location: displayText(f[3]),
            sysop: displayText(f[4]),
            phone: (f[5] || '').trim().slice(0, MaxFieldLength),
            speed: (f[6] || '').trim().slice(0, MaxFieldLength),
            flags: f.slice(7).join(',').trim().slice(0, MaxFlagsLength),
        });
    }
    return entries;
}

//  newest first: by the list's date, then by the file's ID
function byNewest(a, b) {
    const ka = a.year * 1000 + a.day;
    const kb = b.year * 1000 + b.day;
    return ka !== kb ? kb - ka : b.entry.fileId - a.entry.fileId;
}

//
//  The lists for |spec| ({ areas, fileNames }) in the file base whose day
//  has come, newest first.
//
async function findLists(spec, now, force, progress) {
    const { globToRegExp } = require('./area_info_pack.js');
    const patterns = spec.fileNames.map(globToRegExp);
    const namesKey = JSON.stringify(spec.fileNames.map(n => n.toLowerCase()).sort());

    const found = [];
    for (const entry of await areaFiles(spec.areas)) {
        for (const l of await listsInFile(entry, patterns, namesKey, force, progress)) {
            if (isDue(l.year, l.day, now)) {
                found.push(Object.assign({ entry, patterns, namesKey }, l));
            }
        }
    }
    return found.sort(byNewest);
}

//  what makes a file no list for as long as it does not change
class NotAList extends Error {}

//  The entries of the list |cand| points at, read again from its file
async function readList(cand) {
    const text = await withListFiles(cand.entry, cand.patterns, cand.member, files => {
        const file = files.find(f => f.member === cand.member);
        if (!file) {
            throw new Error(`${cand.member} is gone from ${cand.entry.fileName}`);
        }
        const buf = fs.readFileSync(file.path);
        if (!hasValidCrc(buf, cand.crc)) {
            throw new NotAList(
                `${cand.member} does not have the CRC its first line states: damaged or cut short`
            );
        }
        return iconv.decode(buf, 'cp437');
    });
    const entries = parseList(text);
    if (0 === entries.length) {
        throw new NotAList(`${cand.member} holds no entries`);
    }
    return entries;
}

function storeList(network, best, entries) {
    const d = getDb();
    const insert = d.prepare(
        `INSERT INTO node (network, list, zone, net, node, point, address, kind,
            name, location, sysop, phone, speed, flags)
        VALUES (@network, @list, @zone, @net, @node, @point, @address, @kind,
            @name, @location, @sysop, @phone, @speed, @flags);`
    );
    d.transaction(() => {
        d.prepare('DELETE FROM node WHERE network = ? AND list = ?;').run(network, LIST);
        for (const e of entries) {
            insert.run(Object.assign({ network, list: LIST }, e));
        }
        d.prepare(
            `REPLACE INTO source (network, list, area_tag, file_id, file_name, member,
                signature, year, day, title, entries, compiled_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`
        ).run(
            network,
            LIST,
            best.entry.areaTag,
            best.entry.fileId,
            best.entry.fileName,
            best.member,
            best.entry.signature,
            best.year,
            best.day,
            best.title,
            entries.length,
            new Date().toISOString()
        );
    })();
}

//  the same list as the one compiled: same file, same content, same day
function isCompiled(prev, best) {
    return (
        prev &&
        prev.file_id === best.entry.fileId &&
        prev.member === best.member &&
        prev.signature === best.entry.signature &&
        prev.year === best.year &&
        prev.day === best.day
    );
}

//  true when |cand| is older than the compiled list |prev|, in byNewest() order
function isOlderThanCompiled(cand, prev) {
    return (
        byNewest(cand, {
            year: prev.year,
            day: prev.day,
            entry: { fileId: prev.file_id },
        }) > 0
    );
}

//
//  Compiles every configured network. Options: force (open every file and
//  read the newest list again, whatever is remembered and whichever is
//  compiled), progress (fn(line)), now (a Date, for the check on a list's
//  date). Resolves to the summary lines.
//
async function compile(options = {}) {
    const lines = [];
    const progress = line => {
        lines.push(line);
        if (_.isFunction(options.progress)) {
            options.progress(line);
        }
    };
    const now = _.isDate(options.now) ? options.now : new Date();

    const { configured, incomplete } = getNetworksConfig();
    const d = getDb();

    incomplete.forEach(network =>
        progress(`${network} ${LIST}: needs both "areas" and "fileNames", not compiled`)
    );

    //  a network that no longer configures a list loses its entries
    const names = Object.keys(configured);
    for (const { network } of d.prepare('SELECT DISTINCT network FROM source;').all()) {
        if (!names.includes(network)) {
            d.transaction(() => {
                d.prepare('DELETE FROM node WHERE network = ?;').run(network);
                d.prepare('DELETE FROM source WHERE network = ?;').run(network);
            })();
            progress(`${network}: no list configured any more, removed`);
        }
    }
    if (0 === names.length) {
        return lines;
    }

    for (const [network, spec] of Object.entries(configured)) {
        const label = `${network} ${LIST}`;
        const lists = await findLists(spec, now, !!options.force, progress);
        const prev = d
            .prepare('SELECT * FROM source WHERE network = ? AND list = ?;')
            .get(network, LIST);

        //
        //  The newest list that can be read. One that cannot is passed over
        //  for the next newest: a list cut short in transit must not hold
        //  back the good one before it.
        //
        let settled = false;
        let passedOver = false;
        for (const cand of lists) {
            if (!options.force && isCompiled(prev, cand)) {
                progress(
                    `${label}: day ${cand.day}/${cand.year}, unchanged (${prev.entries} entries)`
                );
                settled = true;
                break;
            }

            //
            //  With force, a newer list that could not be read this time
            //  (archiver error, timeout) must not let an older one replace
            //  what is compiled: we go no further back than that list, which
            //  is still read again.
            //
            if (options.force && passedOver && prev && isOlderThanCompiled(cand, prev)) {
                progress(
                    `${label}: no newer list read, keeping day ${prev.day}/${prev.year} (${prev.entries} entries)`
                );
                settled = true;
                break;
            }

            let entries;
            try {
                entries = await readList(cand);
            } catch (err) {
                progress(
                    `${label}: ${cand.entry.fileName} not readable (${err.message})`
                );
                if (err instanceof NotAList) {
                    //  it stays that way until the file changes: said once
                    forgetList(cand, err.message);
                } else {
                    //  it may read next time: not forgotten
                    passedOver = true;
                }
                continue;
            }
            storeList(network, cand, entries);
            progress(
                `${label}: day ${cand.day}/${cand.year} from ${cand.entry.areaTag}/${cand.entry.fileName}` +
                    (cand.member !== cand.entry.fileName ? ` (${cand.member})` : '') +
                    `, ${entries.length} entries`
            );
            settled = true;
            break;
        }

        if (!settled) {
            progress(
                prev
                    ? `${label}: no list in ${spec.areas.join(', ')}, keeping day ${prev.day}/${prev.year} (${prev.entries} entries)`
                    : `${label}: no list in ${spec.areas.join(', ')}`
            );
        }
    }

    forgetFilesThatLeft(d);
    return lines;
}

//  what was remembered of files that are no longer in the file base
function forgetFilesThatLeft(d) {
    const fileDb = require('./database.js').dbs.file;
    if (!fileDb) {
        return;
    }
    const present = fileDb
        .prepare('SELECT file_id FROM file;')
        .all()
        .map(r => r.file_id);
    d.prepare(
        'DELETE FROM file_seen WHERE file_id NOT IN (SELECT value FROM json_each(?));'
    ).run(JSON.stringify(present));
}

function compileNodelists(options, cb) {
    if (_.isFunction(options)) {
        cb = options;
        options = {};
    }
    if (compiling) {
        return cb(new Error('Nodelist compile already running'));
    }
    //  the callback runs outside the promise: what it throws is its own
    const done = (err, lines) => {
        compiling = null;
        return setImmediate(cb, err, lines);
    };
    compiling = compile(options || {});
    compiling.then(
        lines => done(null, lines),
        err => done(err)
    );
}

//
//  For the event scheduler:
//    action: "@method:core/ftn_nodelist.js:compileNodelistsScheduledEvent"
//    args: [ "--force" ]     (optional: re-read every list)
//
function compileNodelistsScheduledEvent(args, cb) {
    const force = asArray(args).includes('--force');
    compileNodelists({ force }, (err, lines) => {
        if (err) {
            log().warn({ error: err.message }, 'Nodelist compile failed');
            return cb(err);
        }
        const changed = lines.filter(l => !/unchanged/.test(l) && !lastEventLines.has(l));
        lastEventLines = new Set(lines);
        if (changed.length > 0) {
            log().info({ lines: changed }, 'Nodelists compiled');
        }
        return cb(null, lines.join('\n'));
    });
}

//
//  Lookups. Entries come back as stored: { network, list, address, zone, net,
//  node, point, kind, name, location, sysop, phone, speed, flags }.
//

function normalizeAddress(address) {
    const addr = _.isString(address) ? Address.fromString(address.trim()) : address;
    if (!addr || !Address.isValidAddress(addr)) {
        return null;
    }
    return `${addr.zone}:${addr.net}/${addr.node}${addr.point ? `.${addr.point}` : ''}`;
}

//  The entry of |address| (string or Address), or null. A node listed in a
//  nodelist wins over the same address in a pointlist.
function findNode(address) {
    const key = normalizeAddress(address);
    if (!key) {
        return null;
    }
    const d = openDb();
    if (!d) {
        return null;
    }
    return (
        d
            .prepare(
                `SELECT * FROM node WHERE address = ?
                ORDER BY CASE list WHEN 'nodelist' THEN 0 ELSE 1 END, rowid LIMIT 1;`
            )
            .get(key) || null
    );
}

//
//  Entries matching |text|: an address or the start of one ("21:1/",
//  "1/100" within any zone), or words found in the sysop, system name or
//  location. Options: network, limit (default 50, at most 1000), offset
//  (to page through the answer), nodesOnly (no Zone, Region and Host
//  entries). Without a database the answer is empty.
//
const MaxLookupLimit = 1000;

function pageOf(options) {
    return {
        limit: Math.min(Math.max(parseInt(options.limit, 10) || 50, 1), MaxLookupLimit),
        offset: Math.max(parseInt(options.offset, 10) || 0, 0),
    };
}

function searchNodes(text, options = {}) {
    const { limit, offset } = pageOf(options);
    const where = [];
    const params = [];
    text = String(text || '').trim();
    if (!text) {
        return [];
    }

    if (/^[\d:/.]+$/.test(text)) {
        //  "21:1/10" finds 21:1/10, /100, /105 ...; "1/100" in any zone
        where.push(
            text.includes(':') ? 'address LIKE ?' : '(address LIKE ? OR address LIKE ?)'
        );
        params.push(`${text}%`);
        if (!text.includes(':')) {
            params.push(`%:${text}%`);
        }
    } else {
        for (const word of text.split(/\s+/).slice(0, 5)) {
            const like = `%${word.replace(/[\\%_]/g, c => `\\${c}`)}%`;
            where.push(
                "(sysop LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\' OR location LIKE ? ESCAPE '\\')"
            );
            params.push(like, like, like);
        }
    }
    if (options.network) {
        where.push('network = ?');
        params.push(String(options.network));
    }
    if (options.nodesOnly) {
        where.push("kind NOT IN ('Zone', 'Region', 'Host')");
    }

    const d = openDb();
    if (!d) {
        return [];
    }
    return d
        .prepare(
            `SELECT * FROM node WHERE ${where.join(' AND ')}
            ORDER BY CASE WHEN address = ? OR sysop = ? COLLATE NOCASE THEN 0 ELSE 1 END,
                network, zone, net, node, point, rowid
            LIMIT ${limit} OFFSET ${offset};`
        )
        .all(...params, text, text);
}

//
//  Entries in the order of the lists (network, then address), for a browser
//  that starts from everything. Options as searchNodes().
//
function listNodes(options = {}) {
    const { limit, offset } = pageOf(options);
    const where = [];
    const params = [];
    if (options.network) {
        where.push('network = ?');
        params.push(String(options.network));
    }
    if (options.nodesOnly) {
        where.push("kind NOT IN ('Zone', 'Region', 'Host')");
    }

    const d = openDb();
    if (!d) {
        return [];
    }
    return d
        .prepare(
            `SELECT * FROM node ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
            ORDER BY network, zone, net, node, point, rowid
            LIMIT ${limit} OFFSET ${offset};`
        )
        .all(...params);
}

//  What was compiled: [{ network, list, area_tag, file_name, member, year, day, title, entries, compiled_at }]
function getNodelistSources() {
    const d = openDb();
    return d ? d.prepare('SELECT * FROM source ORDER BY network, list;').all() : [];
}

//  host and port from the IBN/INA/ITN flags, for showing how to reach a node
function getInternetInfo(entry) {
    const out = { host: null, binkp: null, telnet: null };
    const flags = String((entry && entry.flags) || '').split(',');
    const value = f => (f.includes(':') ? f.slice(f.indexOf(':') + 1) : '');
    for (const f of flags) {
        const up = f.toUpperCase();
        if (up.startsWith('INA:')) {
            out.host = value(f);
        } else if (up === 'IBN' || up.startsWith('IBN:')) {
            out.binkp = value(f) || '24554';
        } else if (up === 'ITN' || up.startsWith('ITN:')) {
            out.telnet = value(f) || '23';
        }
    }
    //  IBN:host or IBN:host:port name the host themselves
    for (const k of ['binkp', 'telnet']) {
        const v = out[k];
        if (v && !/^\d+$/.test(v)) {
            const [host, port] = v.split(':');
            out.host = out.host || host;
            out[k] = port || ('binkp' === k ? '24554' : '23');
        }
    }
    return out;
}

module.exports = {
    MaxListBytes,
    MaxTotalExtractedBytes,
    MaxMemberCount,

    createSchema,
    compileNodelists,
    compileNodelistsScheduledEvent,
    findNode,
    searchNodes,
    listNodes,
    getNodelistSources,
    getInternetInfo,
    parseList,
    parseHeader,
    isDue,
    crc16,
};
