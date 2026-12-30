/* jslint node: true */
'use strict';

//
//  FTN nodelists, compiled from the file areas.
//
//  The tosser routes NetMail by pattern (scannerTossers.ftn_bso.netMail.routes)
//  and never reads a nodelist, so a board has nothing to look a node up in.
//  This finds the newest nodelist (and pointlist) of each network in the
//  file areas the TIC processor already fills, unpacks it and keeps its
//  entries in a database of its own, db/nodelist.sqlite3. Menu modules and
//  mods then ask it: findNode('21:1/100'), searchNodes('Smith').
//
//  The database is a cache: everything in it can be compiled again from the
//  lists, and nothing else is kept there.
//
//  Which areas and file names make a network's list is that network's
//  configuration:
//
//      messageNetworks.ftn.networks.<name>.nodelist  { areas, fileNames }
//      messageNetworks.ftn.networks.<name>.pointlist { areas, fileNames }
//
//  - "Newest" is the date in the list's own first line (";A ... Day number
//    341"), not the upload date: an imported or re-hatched archive can carry
//    an old list.
//  - A list is read from a plain file (Z2DAILY.341) or from inside any
//    archive the configured archivers can extract (NODELIST.Z38, an infopack
//    ZIP with the list among other files).
//  - What each file holds is cached by file ID and SHA-256, so after the
//    first run only new files are opened.
//  - A network whose areas have no list left (emptied at New Year, say)
//    keeps the entries of its last compiled list.
//
//  Compiled by a scheduled event (compileNodelistsScheduledEvent, in the
//  default eventScheduler.events), which costs a few milliseconds when
//  nothing changed. It is informational only: nothing here takes part in
//  routing.
//
//  * FTS-5000.005, The Distribution Nodelist @ http://ftsc.org/docs/fts-5000.005
//  * FTS-5002.002, Pointlist Formats @ http://ftsc.org/docs/fts-5002.002
//  * FTS-5001.006, Nodelist flags and userflags @ http://ftsc.org/docs/fts-5001.006
//

//  ENiGMA½
const configModule = require('./config.js');
const Address = require('./ftn_address.js');

//  deps
const fs = require('fs');
const { execFile } = require('child_process');
const os = require('os');
const paths = require('path');
const iconv = require('iconv-lite');
const _ = require('lodash');

const KINDS = ['nodelist', 'pointlist'];

//  a list's first line: ";A FidoNet Nodelist for Monday, December 7, 2026 -- Day number 341 : 00808"
const DAY_NUMBER_RE = /Day\s+number\s+(\d{1,3})/i;
const YEAR_RE = /\b((?:19|20)\d\d)\b/;
//  "NODELIST(1).338" is the area's copy of NODELIST.338 under a taken name
const COPY_SUFFIX_RE = /\(\d+\)(?=\.[^.]*$|$)/;
//  how much of a file is read to tell whether it is a list
const HEAD_BYTES = 512;

const SCHEMA = `
    CREATE TABLE IF NOT EXISTS node (
        network     TEXT NOT NULL,
        list        TEXT NOT NULL,      --  nodelist | pointlist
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
        year        INTEGER,
        day         INTEGER,
        title       TEXT,
        entries     INTEGER,
        compiled_at TEXT,
        PRIMARY KEY (network, list)
    );

    --  what a file of the file base holds: [{ member, year, day, title }]
    CREATE TABLE IF NOT EXISTS file_seen (
        file_id     INTEGER PRIMARY KEY,
        sha256      TEXT NOT NULL,
        lists       TEXT NOT NULL
    );
`;

let compiling = null;

function createSchema(db) {
    db.exec(SCHEMA);
}

function getDb() {
    const db = require('./database.js').dbs.nodelist;
    if (!db) {
        throw new Error('The nodelist database is not open');
    }
    return db;
}

function fileDb() {
    return require('./database.js').dbs.file;
}

function log() {
    return require('./logger.js').log;
}

//  config.js sets get() once the configuration is loaded: ask it at call time
function Config() {
    return configModule.get();
}

//
//  { networkName: { nodelist: spec, pointlist: spec } } for the networks
//  that configure a list, each |spec| being { areas, fileNames }.
//
function getNetworksConfig() {
    const networks = _.get(Config(), 'messageNetworks.ftn.networks', {});
    const out = {};
    Object.entries(networks || {}).forEach(([name, network]) => {
        const lists = {};
        KINDS.forEach(kind => {
            const spec = network && network[kind];
            if (_.isPlainObject(spec) && asArray(spec.areas).length > 0) {
                lists[kind] = spec;
            }
        });
        if (!_.isEmpty(lists)) {
            out[name] = lists;
        }
    });
    return out;
}

function asArray(v) {
    if (_.isUndefined(v) || null === v) {
        return [];
    }
    return Array.isArray(v) ? v : [v];
}

//  "NODELIST.*" -> /^NODELIST\.[^/]*$/i ("*" and "?" as in a DOS file spec)
function wildcardToRegExp(spec) {
    const re = String(spec)
        .split('')
        .map(c => {
            if ('*' === c) {
                return '.*';
            }
            if ('?' === c) {
                return '.';
            }
            return _.escapeRegExp(c);
        })
        .join('');
    return new RegExp(`^${re}$`, 'i');
}

function memberMatches(member, patterns) {
    const base = paths.basename(member).replace(COPY_SUFFIX_RE, '');
    return patterns.some(re => re.test(base));
}

//  { year, day, title } from the first line of a list, or null
function parseHeader(buf) {
    const text = iconv.decode(buf, 'cp437');
    const first = text.split(/\r?\n/, 1)[0] || '';
    if (!first.startsWith(';')) {
        return null;
    }
    const day = first.match(DAY_NUMBER_RE);
    const year = first.match(YEAR_RE);
    if (!day || !year) {
        return null;
    }
    return {
        year: parseInt(year[1], 10),
        day: parseInt(day[1], 10),
        title: first.replace(/^;[A-Z]?\s*/, '').trim(),
    };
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

function walk(dir) {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = paths.join(dir, ent.name);
        if (ent.isDirectory()) {
            out.push(...walk(full));
        } else if (ent.isFile()) {
            out.push(full);
        }
    }
    return out;
}

function detectArchiveType(filePath) {
    return new Promise(resolve => {
        require('./archive_util.js')
            .getInstance()
            .detectType(filePath, (err, archType) => {
                resolve(err ? null : archType);
            });
    });
}

function extractAll(filePath, archType, toDir) {
    return new Promise((resolve, reject) => {
        require('./archive_util.js')
            .getInstance()
            .extractTo(filePath, toDir, archType, err => {
                return err ? reject(err) : resolve();
            });
    });
}

//
//  Some hubs' ZIPs (a doubled central directory entry) are refused by 7-Zip,
//  ENiGMA's default ZIP handler, which leaves empty files behind; Info-ZIP's
//  unzip reads them. On a failed or empty extraction of a ZIP the configured
//  InfoZip archiver is tried as well.
//
function extractWithInfoZip(filePath, toDir) {
    const archiver = _.get(Config(), 'archives.archivers.InfoZip.decompress');
    if (!archiver || !archiver.cmd) {
        return Promise.reject(new Error('no InfoZip archiver configured'));
    }
    const args = archiver.args.map(a =>
        a.replace('{archivePath}', filePath).replace('{extractPath}', toDir)
    );
    return new Promise((resolve, reject) => {
        execFile(archiver.cmd, args, { timeout: 60000 }, err =>
            err ? reject(err) : resolve()
        );
    });
}

function isZip(filePath) {
    const head = readHead(filePath);
    return head.length >= 4 && 0x50 === head[0] && 0x4b === head[1];
}

function emptyDir(dir) {
    for (const ent of fs.readdirSync(dir)) {
        fs.rmSync(paths.join(dir, ent), { recursive: true, force: true });
    }
}

//
//  Calls |withDir(dir, members)| with the file unpacked in a temporary
//  directory (members relative to it); a plain file is "unpacked" as itself.
//
async function withUnpacked(filePath, withDir) {
    const archType = await detectArchiveType(filePath);
    if (!archType) {
        const dir = paths.dirname(filePath);
        return withDir(dir, [paths.basename(filePath)]);
    }
    const tmp = fs.mkdtempSync(paths.join(os.tmpdir(), 'enigma_nodelist_'));
    try {
        let failure = null;
        try {
            await extractAll(filePath, archType, tmp);
        } catch (err) {
            failure = err;
        }
        let files = walk(tmp);
        const empty = files.some(f => 0 === fs.statSync(f).size);
        if ((failure || empty) && isZip(filePath)) {
            emptyDir(tmp);
            try {
                await extractWithInfoZip(filePath, tmp);
                failure = null;
            } catch (err) {
                failure = failure || err;
            }
            files = walk(tmp);
        }
        if (failure) {
            throw failure;
        }
        return await withDir(
            tmp,
            files.map(f => paths.relative(tmp, f))
        );
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

function filePathOf(row) {
    return paths.resolve(
        require('./file_base_area.js').getAreaStorageDirectoryByTag(row.storage_tag),
        row.storage_tag_rel_path || '',
        row.file_name
    );
}

//  [{ member, year, day, title }] for one file of the file base, cached
async function listsInFile(row) {
    const cached = getDb()
        .prepare('SELECT sha256, lists FROM file_seen WHERE file_id = ?;')
        .get(row.file_id);
    if (cached && cached.sha256 === row.file_sha256) {
        return JSON.parse(cached.lists);
    }

    const filePath = filePathOf(row);
    let lists = [];
    if (fs.existsSync(filePath)) {
        lists = await withUnpacked(filePath, (dir, members) =>
            members
                .map(member => {
                    const header = parseHeader(readHead(paths.join(dir, member)));
                    return header ? Object.assign({ member }, header) : null;
                })
                .filter(Boolean)
        );
    }
    getDb()
        .prepare('REPLACE INTO file_seen (file_id, sha256, lists) VALUES (?, ?, ?);')
        .run(row.file_id, row.file_sha256, JSON.stringify(lists));
    return lists;
}

function displayText(s) {
    return String(s || '')
        .replace(/_/g, ' ')
        .trim();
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

    for (const raw of text.split(/\r?\n/)) {
        const line = raw.replace(/\x1a/g, '').trim();
        if (!line || line.startsWith(';')) {
            continue;
        }
        const f = line.split(',');
        const keyword = f[0].trim().toLowerCase();

        if ('boss' === keyword) {
            const addr = Address.fromString((f[1] || '').trim());
            boss = addr && addr.zone && addr.net ? addr : null;
            continue;
        }

        const num = parseInt(f[1], 10);
        if (!Number.isInteger(num) || num < 0) {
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
            phone: (f[5] || '').trim(),
            speed: (f[6] || '').trim(),
            flags: f.slice(7).join(',').trim(),
        });
    }
    return entries;
}

function newer(a, b) {
    if (!b) {
        return true;
    }
    const ka = a.year * 1000 + a.day;
    const kb = b.year * 1000 + b.day;
    return ka !== kb ? ka > kb : a.row.file_id > b.row.file_id;
}

//  The newest list for |spec| ({ areas, fileNames }) in the file base
async function findNewest(spec, progress) {
    const areas = asArray(spec.areas).map(String);
    const patterns = asArray(spec.fileNames || '*').map(wildcardToRegExp);
    if (0 === areas.length) {
        return null;
    }

    const rows = fileDb()
        .prepare(
            `SELECT file_id, area_tag, file_sha256, file_name, storage_tag, storage_tag_rel_path
            FROM file WHERE area_tag IN (${areas.map(() => '?').join(',')})
            ORDER BY file_id DESC;`
        )
        .all(...areas);

    let best = null;
    for (const row of rows) {
        let lists;
        try {
            lists = await listsInFile(row);
        } catch (err) {
            progress(`  ${row.area_tag}/${row.file_name}: not readable (${err.message})`);
            continue;
        }
        for (const l of lists) {
            if (!memberMatches(l.member, patterns)) {
                continue;
            }
            const cand = Object.assign({ row }, l);
            if (newer(cand, best)) {
                best = cand;
            }
        }
    }
    return best;
}

function readMember(best) {
    return withUnpacked(filePathOf(best.row), (dir, members) => {
        if (!members.includes(best.member)) {
            throw new Error(`${best.member} is gone from ${best.row.file_name}`);
        }
        return iconv.decode(fs.readFileSync(paths.join(dir, best.member)), 'cp437');
    });
}

function storeList(network, list, best, entries) {
    const d = getDb();
    const insert = d.prepare(
        `INSERT INTO node (network, list, zone, net, node, point, address, kind,
            name, location, sysop, phone, speed, flags)
        VALUES (@network, @list, @zone, @net, @node, @point, @address, @kind,
            @name, @location, @sysop, @phone, @speed, @flags);`
    );
    d.transaction(() => {
        d.prepare('DELETE FROM node WHERE network = ? AND list = ?;').run(network, list);
        for (const e of entries) {
            insert.run(Object.assign({ network, list }, e));
        }
        d.prepare(
            `REPLACE INTO source (network, list, area_tag, file_id, file_name, member,
                year, day, title, entries, compiled_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`
        ).run(
            network,
            list,
            best.row.area_tag,
            best.row.file_id,
            best.row.file_name,
            best.member,
            best.year,
            best.day,
            best.title,
            entries.length,
            new Date().toISOString()
        );
    })();
}

//
//  Compiles every configured network. Options: force (re-read the lists even
//  if the newest is the one already compiled), progress (fn(line)).
//  Resolves to the summary lines.
//
async function compile(options = {}) {
    const lines = [];
    const progress = line => {
        lines.push(line);
        if (_.isFunction(options.progress)) {
            options.progress(line);
        }
    };

    const networks = getNetworksConfig();
    const d = getDb();

    //  a network that no longer configures a list loses its entries
    const configured = Object.keys(networks);
    for (const { network } of d.prepare('SELECT DISTINCT network FROM source;').all()) {
        if (!configured.includes(network)) {
            d.prepare('DELETE FROM node WHERE network = ?;').run(network);
            d.prepare('DELETE FROM source WHERE network = ?;').run(network);
            progress(`${network}: no list configured any more, removed`);
        }
    }
    if (0 === configured.length) {
        return lines;
    }

    for (const [network, netConf] of Object.entries(networks)) {
        for (const list of KINDS) {
            const spec = netConf && netConf[list];
            if (!spec) {
                continue;
            }
            const label = `${network} ${list}`;
            const best = await findNewest(spec, progress);
            const prev = d
                .prepare('SELECT * FROM source WHERE network = ? AND list = ?;')
                .get(network, list);

            if (!best) {
                progress(
                    prev
                        ? `${label}: no list in ${asArray(spec.areas).join(', ')}, keeping day ${prev.day}/${prev.year} (${prev.entries} entries)`
                        : `${label}: no list in ${asArray(spec.areas).join(', ')}`
                );
                continue;
            }
            if (
                !options.force &&
                prev &&
                prev.file_id === best.row.file_id &&
                prev.member === best.member
            ) {
                progress(
                    `${label}: day ${best.day}/${best.year}, unchanged (${prev.entries} entries)`
                );
                continue;
            }

            let entries;
            try {
                entries = parseList(await readMember(best));
            } catch (err) {
                progress(`${label}: ${best.row.file_name} not readable (${err.message})`);
                continue;
            }
            if (0 === entries.length) {
                progress(`${label}: ${best.row.file_name} holds no entries, ignored`);
                continue;
            }
            storeList(network, list, best, entries);
            progress(
                `${label}: day ${best.day}/${best.year} from ${best.row.area_tag}/${best.row.file_name}` +
                    (best.member !== best.row.file_name ? ` (${best.member})` : '') +
                    `, ${entries.length} entries`
            );
        }
    }

    //  forget the files that left the file base
    d.prepare(
        'DELETE FROM file_seen WHERE file_id NOT IN (SELECT value FROM json_each(?));'
    ).run(
        JSON.stringify(
            fileDb()
                .prepare('SELECT file_id FROM file;')
                .all()
                .map(r => r.file_id)
        )
    );

    return lines;
}

function compileNodelists(options, cb) {
    if (_.isFunction(options)) {
        cb = options;
        options = {};
    }
    if (compiling) {
        return cb(new Error('Nodelist compile already running'));
    }
    compiling = compile(options || {});
    compiling.then(
        lines => {
            compiling = null;
            return cb(null, lines);
        },
        err => {
            compiling = null;
            return cb(err);
        }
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
        const changed = lines.filter(l => !/unchanged/.test(l));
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
    return (
        getDb()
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
//  location. Options: network, limit (default 50), nodesOnly (no Zone,
//  Region and Host entries).
//
function searchNodes(text, options = {}) {
    const limit = Math.min(Math.max(parseInt(options.limit, 10) || 50, 1), 500);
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

    return getDb()
        .prepare(
            `SELECT * FROM node WHERE ${where.join(' AND ')}
            ORDER BY CASE WHEN address = ? OR sysop = ? COLLATE NOCASE THEN 0 ELSE 1 END,
                network, zone, net, node, point, rowid
            LIMIT ${limit};`
        )
        .all(...params, text, text);
}

//
//  Entries in the order of the lists (network, then address), for a browser
//  that starts from everything. Options as searchNodes().
//
function listNodes(options = {}) {
    const limit = Math.min(Math.max(parseInt(options.limit, 10) || 50, 1), 500);
    const where = [];
    const params = [];
    if (options.network) {
        where.push('network = ?');
        params.push(String(options.network));
    }
    if (options.nodesOnly) {
        where.push("kind NOT IN ('Zone', 'Region', 'Host')");
    }

    return getDb()
        .prepare(
            `SELECT * FROM node ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
            ORDER BY network, zone, net, node, point, rowid
            LIMIT ${limit};`
        )
        .all(...params);
}

//  What was compiled: [{ network, list, area_tag, file_name, member, year, day, title, entries, compiled_at }]
function getNodelistSources() {
    return getDb().prepare('SELECT * FROM source ORDER BY network, list;').all();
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
    KINDS,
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
};
