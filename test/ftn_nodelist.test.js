'use strict';

//
//  FTN nodelists compiled from the file areas (#221).
//
//  core/ftn_nodelist.js reads the newest nodelist of each
//  network out of the file base and answers lookups. What is worth pinning:
//
//    * the parser, against FTS-5000 and FTS-5002;
//    * which file is "the newest": the date in the list, not the upload;
//    * that a compile with nothing new opens no file, and that a network
//      with no list left keeps what it had;
//    * the lookups a menu module or a mod builds on.
//

const { strict: assert } = require('assert');
const fs = require('fs');
const os = require('os');
const paths = require('path');
const Database = require('better-sqlite3');
const _ = require('lodash');

const configModule = require('../core/config.js');
const loggerModule = require('../core/logger.js');
const dbModule = require('../core/database.js');
const ArchiveUtil = require('../core/archive_util.js');
const nodelist = require('../core/ftn_nodelist.js');

const zlib = require('zlib');

//  both keep what they were loaded with (the configuration getter, the file
//  database): they are loaded again under each test's own
const RELOADED = ['../core/file_base_area.js', '../core/file_entry.js'].map(m =>
    require.resolve(m)
);

//  a first line that states no CRC: the lists here are edited freely
const header = (name, day, year = 2026) =>
    `;A ${name} Nodelist for Friday, December 4, ${year} -- Day number ${day}\r\n`;

//  a list as a hub sends it: the first line states the CRC of the rest
const withCrc = (name, day, body, crc) =>
    `;A ${name} Nodelist for Friday, December 4, 2026 -- Day number ${day} : ${String(
        undefined === crc
            ? nodelist.crc16(Buffer.from(body.split('\x1a')[0], 'latin1'))
            : crc
    ).padStart(5, '0')}\r\n${body}`;

const bodyOf = list => list.slice(list.indexOf('\r\n') + 2);

//  when "now" is, for the check on a list's date
const NOW = new Date(Date.UTC(2026, 11, 20));

const FSX_338 =
    header('fsxNet', 338) +
    ';S comment line\r\n' +
    'Zone,21,fsxNet_ZC,Auckland_NZ,Paul_Hayton,-Unpublished-,300,CM,IBN,INA:agency.example.org\r\n' +
    'Region,1,Region_One,Somewhere,Some_Body,-Unpublished-,300,CM\r\n' +
    'Host,1,Net_One_Host,New_Zealand,Paul_Hayton,-Unpublished-,300,CM,IBN:24555,INA:host.example.org\r\n' +
    ',100,Agency_BBS,Dunedin_NZ,Paul_Hayton,-Unpublished-,300,CM,IBN,INA:agency.example.org\r\n' +
    'Hub,101,Second_Hub,Wellington,Ann_Other,-Unpublished-,300,CM,IBN:hub.example.org:24556\r\n' +
    'Pvt,102,Private_One,Nowhere,John_Smith,-Unpublished-,300\r\n' +
    'Down,103,Gone_BBS,Nowhere,Jane_Smith,-Unpublished-,300\r\n' +
    'Hold,104,Resting_BBS,Nowhere,Jim_Jones,-Unpublished-,300,ITN\r\n' +
    'Bogus,105,Not_A_Keyword,Nowhere,No_One,-Unpublished-,300\r\n' +
    'Host,3,Net_Three,Italy,Mario_Rossi,-Unpublished-,300,CM\r\n' +
    ',176,Sea_Side_BBS,Livorno_IT,Mario_Rossi,-Unpublished-,300,CM,IBN,INA:bbs.example.net\r\n' +
    '\x1a';

const FSX_340 =
    header('fsxNet', 340) +
    'Zone,21,fsxNet_ZC,Auckland_NZ,Paul_Hayton,-Unpublished-,300,CM\r\n' +
    'Host,1,Net_One_Host,New_Zealand,Paul_Hayton,-Unpublished-,300,CM\r\n' +
    ',100,Agency_BBS,Dunedin_NZ,Paul_Hayton,-Unpublished-,300,CM\r\n';

const POINTS_331 =
    header('fsxNet Point', 331) +
    'Boss,21:3/176\r\n' +
    ',1,First_Point,Livorno,Mario_Rossi,-Unpublished-,300\r\n' +
    'Point,2,Second_Point,Pisa,Luigi_Verdi,-Unpublished-,300\r\n' +
    'Boss,21:1/100\r\n' +
    ',5,Another_Point,Dunedin,Some_One,-Unpublished-,300\r\n';

describe('ftn_nodelist — the parser (FTS-5000, FTS-5002)', () => {
    const byAddress = (entries, address) => entries.filter(e => e.address === address);

    it('reads the day and year of a list from its first line', () => {
        assert.deepEqual(nodelist.parseHeader(Buffer.from(header('fsxNet', 338)), NOW), {
            year: 2026,
            day: 338,
            title: 'fsxNet Nodelist for Friday, December 4, 2026 -- Day number 338',
            crc: null,
        });
        assert.equal(
            nodelist.parseHeader(Buffer.from(withCrc('fsxNet', 338, 'x', 808)), NOW).crc,
            808
        );
    });

    it('does not take a day that does not exist for a list', () => {
        const at = (day, year) =>
            nodelist.parseHeader(Buffer.from(header('fsxNet', day, year)));
        assert.equal(at(0), null);
        assert.equal(at(367), null);
        assert.equal(at(999, 2099), null);
        assert.equal(at(366, 2025), null, '2025 is not a leap year');
        assert.equal(at(366, 2024).day, 366);
        assert.equal(at(100, 1970), null);
        //  a day still to come is a list all the same: see isDue()
        assert.equal(at(357).day, 357);
    });

    it('says whether the day of a list has come', () => {
        //  20 December 2026 is day 354: a hub east of here is a day ahead
        assert.equal(nodelist.isDue(2026, 354, NOW), true);
        assert.equal(nodelist.isDue(2026, 356, NOW), true);
        assert.equal(nodelist.isDue(2026, 357, NOW), false);
        assert.equal(nodelist.isDue(2027, 1, NOW), false);
        assert.equal(nodelist.isDue(2025, 365, NOW), true);
    });

    it('does not take a NODEDIFF for a list', () => {
        //  a diff begins with the first line of the list it changes
        const diff = header('fsxNet', 331) + 'D2\r\nA1\r\n' + header('fsxNet', 338);
        assert.equal(nodelist.parseHeader(Buffer.from(diff), NOW), null);
        assert.equal(
            nodelist.parseHeader(Buffer.from(header('fsxNet', 331) + 'C12\r\n'), NOW),
            null
        );
        assert.equal(
            nodelist.parseHeader(Buffer.from(header('fsxNet', 331) + ';S a\r\n'), NOW)
                .day,
            331
        );
    });

    it('computes the CRC FTS-5000 asks for', () => {
        //  CRC-16/XMODEM of "123456789"
        assert.equal(nodelist.crc16(Buffer.from('123456789')), 0x31c3);
        assert.equal(nodelist.crc16(Buffer.alloc(0)), 0);
    });

    it('does not take a file without that first line for a list', () => {
        assert.equal(nodelist.parseHeader(Buffer.from('Zone,21,x,y,z,-,300\r\n')), null);
        assert.equal(nodelist.parseHeader(Buffer.from(';A just a comment\r\n')), null);
        assert.equal(nodelist.parseHeader(Buffer.from('PK\x03\x04binary')), null);
        assert.equal(nodelist.parseHeader(Buffer.alloc(0)), null);
    });

    it('gives every node the zone and net of the lines above it', () => {
        const entries = nodelist.parseList(FSX_338);
        assert.deepEqual(
            entries.map(e => `${e.kind} ${e.address}`),
            [
                'Zone 21:21/0',
                'Region 21:1/0',
                'Host 21:1/0',
                'Node 21:1/100',
                'Hub 21:1/101',
                'Pvt 21:1/102',
                'Down 21:1/103',
                'Hold 21:1/104',
                'Host 21:3/0',
                'Node 21:3/176',
            ]
        );
    });

    it('skips comments, the end-of-file mark and keywords it does not know', () => {
        const entries = nodelist.parseList(FSX_338);
        assert.equal(byAddress(entries, '21:1/105').length, 0);
        assert.ok(entries.every(e => !/[;\x1a]/.test(e.name)));
    });

    it('turns underscores into spaces and keeps the flags as they are', () => {
        const [node] = byAddress(nodelist.parseList(FSX_338), '21:1/100');
        assert.equal(node.name, 'Agency BBS');
        assert.equal(node.location, 'Dunedin NZ');
        assert.equal(node.sysop, 'Paul Hayton');
        assert.equal(node.phone, '-Unpublished-');
        assert.equal(node.speed, '300');
        assert.equal(node.flags, 'CM,IBN,INA:agency.example.org');
        assert.equal(node.zone, 21);
        assert.equal(node.net, 1);
        assert.equal(node.node, 100);
        assert.equal(node.point, 0);
    });

    it('reads the points of a Boss block', () => {
        const entries = nodelist.parseList(POINTS_331);
        assert.deepEqual(
            entries.map(e => `${e.kind} ${e.address} ${e.name}`),
            [
                'Point 21:3/176.1 First Point',
                'Point 21:3/176.2 Second Point',
                'Point 21:1/100.5 Another Point',
            ]
        );
    });

    it('takes only whole numbers that fit an address', () => {
        const entries = nodelist.parseList(
            'Zone,21,Z,Y,X,-,300\r\n' +
                'Host,1,H,Y,X,-,300\r\n' +
                ',12abc,Not_A_Number,Y,X,-,300\r\n' +
                ',70000,Too_Large,Y,X,-,300\r\n' +
                ',-5,Negative,Y,X,-,300\r\n' +
                ', 7 ,Fine,Y,X,-,300\r\n' +
                ',65535,Largest,Y,X,-,300\r\n'
        );
        assert.deepEqual(
            entries.map(e => e.address),
            ['21:21/0', '21:1/0', '21:1/7', '21:1/65535']
        );
    });

    it('reads a list whose lines end with a carriage return alone', () => {
        const entries = nodelist.parseList(
            'Zone,21,Z,Y,X,-,300\rHost,1,H,Y,X,-,300\r,100,Agency_BBS,Y,X,-,300\r'
        );
        assert.deepEqual(
            entries.map(e => e.address),
            ['21:21/0', '21:1/0', '21:1/100']
        );
    });

    it('does not take the points of a Boss it cannot read for nodes', () => {
        const entries = nodelist.parseList(
            'Zone,21,Z,Y,X,-,300\r\n' +
                'Host,1,H,Y,X,-,300\r\n' +
                'Boss,garbage\r\n' +
                ',1,Lost_Point,Y,X,-,300\r\n' +
                'Point,2,Lost_Too,Y,X,-,300\r\n' +
                'Boss,21:1/100\r\n' +
                ',3,Found_Point,Y,X,-,300\r\n' +
                'Host,2,H2,Y,X,-,300\r\n' +
                ',5,A_Node,Y,X,-,300\r\n'
        );
        assert.deepEqual(
            entries.map(e => `${e.kind} ${e.address}`),
            [
                'Zone 21:21/0',
                'Host 21:1/0',
                'Point 21:1/100.3',
                'Host 21:2/0',
                'Node 21:2/5',
            ]
        );
    });

    it('cuts fields that are too long to be real', () => {
        const [, , node] = nodelist.parseList(
            'Zone,21,Z,Y,X,-,300\r\nHost,1,H,Y,X,-,300\r\n' +
                `,9,${'N'.repeat(5000)},${'L'.repeat(5000)},${'S'.repeat(5000)},-,300,${'F'.repeat(5000)}\r\n`
        );
        assert.equal(node.name.length, 96);
        assert.equal(node.location.length, 96);
        assert.equal(node.sysop.length, 96);
        assert.equal(node.flags.length, 512);
    });

    it('ignores nodes that come before any Zone line', () => {
        assert.deepEqual(nodelist.parseList(',100,Orphan,Nowhere,No_One,-,300\r\n'), []);
    });

    it('reads how to reach a node from its Internet flags', () => {
        const entries = nodelist.parseList(FSX_338);
        const info = address => nodelist.getInternetInfo(byAddress(entries, address)[0]);
        assert.deepEqual(info('21:1/100'), {
            host: 'agency.example.org',
            binkp: '24554',
            telnet: null,
        });
        assert.deepEqual(byAddress(entries, '21:1/0').map(nodelist.getInternetInfo)[1], {
            host: 'host.example.org',
            binkp: '24555',
            telnet: null,
        });
        assert.deepEqual(info('21:1/101'), {
            host: 'hub.example.org',
            binkp: '24556',
            telnet: null,
        });
        assert.deepEqual(info('21:1/104'), { host: null, binkp: null, telnet: '23' });
        assert.deepEqual(info('21:1/102'), { host: null, binkp: null, telnet: null });
    });
});

describe('ftn_nodelist — compiling from the file areas (#221)', function () {
    this.timeout(15000);

    let root;
    let prevConfig;
    let prevDbs;
    let prevLog;
    let prevGetInstance;
    let stubGetInstance;
    let config;
    let nextFileId;
    let opened;
    let extracted;
    let archiver;

    function makeConfig() {
        return {
            fileBase: {
                areaStoragePrefix: root,
                storageTags: { lists: 'lists', other: 'other' },
            },
            archives: { archivers: {} },
            messageNetworks: {
                ftn: {
                    networks: {
                        fsxnet: {
                            localAddress: '21:3/176',
                            nodelist: { areas: ['fsx_node'], fileNames: ['FSXNET.*'] },
                        },
                        //  a network without lists is none of our business
                        othernet: { localAddress: '99:1/1' },
                    },
                },
            },
        };
    }

    //  A file of the file base: on disk and in the file table
    function addFile(areaTag, fileName, content, { storageTag = 'lists' } = {}) {
        const dir = paths.join(root, storageTag);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(paths.join(dir, fileName), content, 'latin1');
        const fileId = ++nextFileId;
        dbModule.dbs.file
            .prepare(
                `INSERT INTO file (file_id, area_tag, file_sha256, file_name, storage_tag, upload_timestamp)
                 VALUES (?, ?, ?, ?, ?, ?);`
            )
            .run(fileId, areaTag, `sha-${fileId}`, fileName, storageTag, '2026-12-01');
        return fileId;
    }

    //  the file is replaced where it is: same ID and name, new content and hash
    function replaceFile(fileId, fileName, content, { storageTag = 'lists' } = {}) {
        fs.writeFileSync(paths.join(root, storageTag, fileName), content, 'latin1');
        dbModule.dbs.file
            .prepare('UPDATE file SET file_sha256 = ? WHERE file_id = ?;')
            .run(`sha-${fileId}-${++nextFileId}`, fileId);
    }

    const compile = (options = {}) =>
        new Promise((resolve, reject) =>
            nodelist.compileNodelists(
                Object.assign({ now: NOW }, options),
                (err, lines) => (err ? reject(err) : resolve(lines))
            )
        );

    const sources = () =>
        nodelist
            .getNodelistSources()
            .map(
                s =>
                    `${s.network} ${s.list} ${s.day}/${s.year} ${s.file_name} ${s.entries}`
            );

    before(() => {
        root = fs.mkdtempSync(paths.join(os.tmpdir(), 'enigma_nodelist_test_'));
        prevLog = loggerModule.log;
        loggerModule.log = Object.assign({}, prevLog, {
            trace: () => {},
            debug: () => {},
            info: () => {},
            warn: () => {},
            error: () => {},
        });

        //
        //  The archivers are stood in for: a ".zip" here is a JSON object of
        //  its members, which is all the compiler needs of an archive -- what
        //  it lists, and what an extraction leaves on disk. |archiver| is
        //  what a test makes of it: one that extracts by name, as asked, or
        //  one that unpacks everything whatever it is asked for.
        //
        prevGetInstance = ArchiveUtil.getInstance;
        stubGetInstance = () => ({
            detectType: (path, cb) => {
                opened.push(paths.basename(path));
                return /\.(zip|z\d\d)$/i.test(path) ? cb(null, 'zip') : cb(null, null);
            },
            listEntries: (path, archType, cb) => {
                if (archiver.listError) {
                    return cb(new Error(archiver.listError));
                }
                const members = JSON.parse(fs.readFileSync(path, 'latin1'));
                return cb(
                    null,
                    Object.entries(members).map(([fileName, content]) => ({
                        fileName,
                        byteSize: archiver.sizes[fileName] || content.length,
                    }))
                );
            },
            extractTo: (archivePath, extractPath, archType, fileList, cb) => {
                extracted.push(fileList.slice());
                //  a failure of the moment: the archiver times out, say
                const failure =
                    archiver.extractError &&
                    archiver.extractError(paths.basename(archivePath));
                if (failure) {
                    return cb(new Error(failure));
                }
                const members = JSON.parse(fs.readFileSync(archivePath, 'latin1'));
                Object.entries(members).forEach(([name, content]) => {
                    if (!archiver.unpacksEverything && !fileList.includes(name)) {
                        return;
                    }
                    const target = paths.join(extractPath, name);
                    fs.mkdirSync(paths.dirname(target), { recursive: true });
                    fs.writeFileSync(target, content, 'latin1');
                    if (archiver.landsAs[name]) {
                        fs.truncateSync(target, archiver.landsAs[name]);
                    }
                });
                return cb(null);
            },
        });
        ArchiveUtil.getInstance = stubGetInstance;
    });

    after(() => {
        ArchiveUtil.getInstance = prevGetInstance;
        loggerModule.log = prevLog;
        fs.rmSync(root, { recursive: true, force: true });
    });

    beforeEach(() => {
        for (const d of ['lists', 'other']) {
            fs.rmSync(paths.join(root, d), { recursive: true, force: true });
        }
        config = makeConfig();
        prevConfig = configModule._pushTestConfig(config);
        prevDbs = { file: dbModule.dbs.file, nodelist: dbModule.dbs.nodelist };
        dbModule.createFileDatabase();
        RELOADED.forEach(m => delete require.cache[m]);
        dbModule.dbs.nodelist = new Database(':memory:');
        nodelist.createSchema(dbModule.dbs.nodelist);
        nextFileId = 0;
        opened = [];
        extracted = [];
        archiver = {
            sizes: {},
            landsAs: {},
            unpacksEverything: false,
            listError: null,
            extractError: null,
        };
    });

    afterEach(() => {
        dbModule.dbs.file.close();
        dbModule.dbs.nodelist.close();
        Object.assign(dbModule.dbs, prevDbs);
        configModule._popTestConfig(prevConfig);
        RELOADED.forEach(m => delete require.cache[m]);
    });

    it('compiles the list of a network from its file area', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);

        const lines = await compile();

        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXNET.338 10']);
        assert.match(
            lines.join('\n'),
            /fsxnet nodelist: day 338\/2026 from fsx_node\/FSXNET\.338, 10 entries/
        );
        assert.equal(nodelist.findNode('21:3/176').name, 'Sea Side BBS');
    });

    it('takes the newest by the date in the list, not by upload', async () => {
        //  the older list is uploaded last, as a re-hatched archive would be
        addFile('fsx_node', 'FSXNET.340', FSX_340);
        addFile('fsx_node', 'FSXNET.338', FSX_338);

        await compile();

        assert.deepEqual(sources(), ['fsxnet nodelist 340/2026 FSXNET.340 3']);
        assert.equal(nodelist.findNode('21:3/176'), null, 'not in the newer list');
    });

    it('a list of a later year is newer than a higher day of this one', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        addFile('fsx_node', 'FSXNET.002', header('fsxNet', 2, 2027) + bodyOf(FSX_340));

        await compile({ now: new Date(Date.UTC(2027, 0, 2)) });

        assert.deepEqual(sources(), ['fsxnet nodelist 2/2027 FSXNET.002 3']);
    });

    it('reads a list from inside an archive, among other files', async () => {
        addFile(
            'fsx_node',
            'FSXPACK.ZIP',
            JSON.stringify({
                'README.TXT': 'not a list',
                'pack/FSXNET.338': FSX_338,
                'pack/OTHER.338': header('Other', 339) + 'Zone,9,x,y,z,-,300\r\n',
            })
        );

        const lines = await compile();

        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXPACK.ZIP 10']);
        assert.match(lines.join('\n'), /FSXPACK\.ZIP \(pack\/FSXNET\.338\)/);
        assert.equal(nodelist.getNodelistSources()[0].member, 'pack/FSXNET.338');
        assert.deepEqual(
            _.uniqWith(extracted, _.isEqual),
            [['pack/FSXNET.338']],
            'only the member with a configured name is asked for'
        );
    });

    it('takes the newest of several areas and names: a weekly list and a daily one', async () => {
        //  as FidoNet's NODELIST.* (weekly, packed) and Z2DAILY.* (daily)
        config.messageNetworks.ftn.networks.fsxnet.nodelist = {
            areas: ['fsx_node', 'fsx_daily'],
            fileNames: ['FSXNET.*', 'FSXDAILY.*'],
        };
        addFile('fsx_node', 'FSXNET.Z38', JSON.stringify({ 'FSXNET.338': FSX_338 }));
        addFile('fsx_daily', 'FSXDAILY.339', FSX_340.replace('number 340', 'number 339'));
        await compile();
        assert.deepEqual(sources(), ['fsxnet nodelist 339/2026 FSXDAILY.339 3']);

        //  the weekly list of the day after wins in its turn
        addFile(
            'fsx_node',
            'FSXNET.Z45',
            JSON.stringify({ 'FSXNET.345': FSX_338.replace('number 338', 'number 345') })
        );
        await compile();
        assert.deepEqual(sources(), ['fsxnet nodelist 345/2026 FSXNET.Z45 10']);
    });

    it('matches a file the area holds under a taken name', async () => {
        addFile('fsx_node', 'FSXNET(1).338', FSX_338);
        await compile();
        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXNET(1).338 10']);
    });

    it('looks only in the configured areas, and only at the configured names', async () => {
        addFile('somewhere_else', 'FSXNET.338', FSX_338);
        addFile('fsx_node', 'NOTALIST.338', FSX_340);

        const lines = await compile();

        assert.deepEqual(sources(), []);
        assert.match(lines.join('\n'), /fsxnet nodelist: no list in fsx_node/);
    });

    it('opens no file on a second compile with nothing new', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        addFile('fsx_node', 'FSXPACK.ZIP', JSON.stringify({ 'README.TXT': 'x' }));
        await compile();
        opened.length = 0;

        const lines = await compile();

        assert.deepEqual(opened, [], 'what each file holds is remembered');
        assert.match(
            lines.join('\n'),
            /fsxnet nodelist: day 338\/2026, unchanged \(10 entries\)/
        );
    });

    it('reads the list again with force', async () => {
        const fileId = addFile('fsx_node', 'FSXNET.338', FSX_338);
        await compile();
        //  the file changes under the same ID and hash
        fs.writeFileSync(
            paths.join(root, 'lists', 'FSXNET.338'),
            FSX_340.replace('340', '338'),
            'latin1'
        );

        await compile();
        assert.equal(nodelist.getNodelistSources()[0].entries, 10);

        await compile({ force: true });
        assert.equal(nodelist.getNodelistSources()[0].entries, 3);
        assert.equal(nodelist.getNodelistSources()[0].file_id, fileId);
    });

    it('picks up a newer list when one arrives', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        await compile();
        addFile('fsx_node', 'FSXNET.340', FSX_340);

        await compile();

        assert.deepEqual(sources(), ['fsxnet nodelist 340/2026 FSXNET.340 3']);
        assert.equal(
            nodelist.searchNodes('21:').length,
            3,
            'the old entries are replaced'
        );
    });

    it('keeps the last list of a network whose area has none left', async () => {
        const fileId = addFile('fsx_node', 'FSXNET.338', FSX_338);
        await compile();
        dbModule.dbs.file.prepare('DELETE FROM file WHERE file_id = ?;').run(fileId);

        const lines = await compile();

        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXNET.338 10']);
        assert.match(
            lines.join('\n'),
            /no list in fsx_node, keeping day 338\/2026 \(10 entries\)/
        );
        assert.equal(nodelist.findNode('21:1/100').name, 'Agency BBS');
    });

    it('ignores a newer list that holds no entries', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        await compile();
        addFile(
            'fsx_node',
            'FSXNET.341',
            header('fsxNet', 341) + ';S nothing but comments\r\n'
        );

        let lines = await compile();

        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXNET.338 10']);
        assert.match(lines.join('\n'), /FSXNET\.341 not readable \(.*holds no entries/);

        //  said once
        lines = await compile();
        assert.deepEqual(lines, [
            'fsxnet nodelist: day 338/2026, unchanged (10 entries)',
        ]);
    });

    it('is not stopped by a file that is gone from the disk', async () => {
        addFile('fsx_node', 'FSXNET.340', FSX_340);
        fs.unlinkSync(paths.join(root, 'lists', 'FSXNET.340'));
        addFile('fsx_node', 'FSXNET.338', FSX_338);

        await compile();

        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXNET.338 10']);
    });

    it('removes the entries of a network that no longer configures a list', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        await compile();
        delete config.messageNetworks.ftn.networks.fsxnet.nodelist;

        const lines = await compile();

        assert.deepEqual(sources(), []);
        assert.equal(nodelist.findNode('21:1/100'), null);
        assert.match(lines.join('\n'), /fsxnet: no list configured any more, removed/);
    });

    it('does nothing, and fails nothing, when no network configures a list', async () => {
        config.messageNetworks = {};
        assert.deepEqual(await compile(), []);
        config.messageNetworks = undefined;
        assert.deepEqual(await compile(), []);
    });

    const runEvent = (args = []) =>
        new Promise((resolve, reject) =>
            nodelist.compileNodelistsScheduledEvent(args, (err, out) =>
                err ? reject(err) : resolve(out)
            )
        );

    it('runs as a scheduled event, and says what it compiled', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        const output = await runEvent();
        assert.match(output, /fsxnet nodelist: day 338\/2026/);
    });

    it('logs what stays the same from run to run once, not every hour', async () => {
        const infos = [];
        const realLog = loggerModule.log;
        loggerModule.log = Object.assign({}, realLog, {
            info: (...a) => infos.push(a),
        });
        try {
            //  an area without a list
            await runEvent();
            await runEvent();
            await runEvent();
            assert.equal(infos.length, 1);
            assert.match(infos[0][0].lines.join('\n'), /no list in fsx_node/);

            //  a list arrives: said; then unchanged: not said
            addFile('fsx_node', 'FSXNET.338', FSX_338);
            await runEvent();
            await runEvent();
            assert.equal(infos.length, 2);
            assert.match(infos[1][0].lines.join('\n'), /day 338\/2026 from/);
        } finally {
            loggerModule.log = realLog;
        }
    });

    // ─── a list that changes where it is ─────────────────────────────────────

    it('compiles a list that replaced another under the same file ID', async () => {
        //  a TIC "Replaces", or a list hatched under a fixed name
        const fileId = addFile(
            'fsx_node',
            'FSXNET.ZIP',
            JSON.stringify({ 'FSXNET.338': FSX_338 })
        );
        await compile();
        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXNET.ZIP 10']);

        replaceFile(fileId, 'FSXNET.ZIP', JSON.stringify({ 'FSXNET.338': FSX_340 }));
        const lines = await compile();

        assert.deepEqual(sources(), ['fsxnet nodelist 340/2026 FSXNET.ZIP 3']);
        assert.doesNotMatch(lines.join('\n'), /unchanged/);
        assert.equal(nodelist.findNode('21:3/176'), null, 'the old entries are gone');
    });

    it('compiles a list again when its content changed and its day did not', async () => {
        const fileId = addFile('fsx_node', 'FSXNET.338', FSX_338);
        await compile();

        replaceFile(fileId, 'FSXNET.338', FSX_340.replace('number 340', 'number 338'));
        await compile();

        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXNET.338 3']);
    });

    // ─── what is taken out of an archive ─────────────────────────────────────

    it('reads only the configured names out of an archive that unpacks everything', async () => {
        //  an archiver with no way to extract by name decompresses it all
        archiver.unpacksEverything = true;
        addFile(
            'fsx_node',
            'FSXPACK.ZIP',
            JSON.stringify({
                'FSXNET.338': FSX_338,
                'IMPOSTOR.340': FSX_340,
            })
        );

        await compile();

        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXPACK.ZIP 10']);
    });

    it('does not ask for a member the archive says is too large', async () => {
        archiver.sizes['FSXNET.340'] = nodelist.MaxListBytes + 1;
        addFile(
            'fsx_node',
            'FSXPACK.ZIP',
            JSON.stringify({ 'FSXNET.338': FSX_338, 'FSXNET.340': FSX_340 })
        );

        await compile();

        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXPACK.ZIP 10']);
        assert.ok(extracted.every(names => !names.includes('FSXNET.340')));
    });

    it('does not read a member that lands larger than the archive said', async () => {
        archiver.landsAs['FSXNET.340'] = nodelist.MaxListBytes + 1;
        addFile(
            'fsx_node',
            'FSXPACK.ZIP',
            JSON.stringify({ 'FSXNET.338': FSX_338, 'FSXNET.340': FSX_340 })
        );

        await compile();

        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXPACK.ZIP 10']);
    });

    it('takes no more than a few members of one archive', async () => {
        const members = {};
        for (let day = 300; day < 300 + nodelist.MaxMemberCount + 4; day++) {
            members[`FSXNET.${day}`] = FSX_340.replace('number 340', `number ${day}`);
        }
        addFile('fsx_node', 'FSXPACK.ZIP', JSON.stringify(members));

        await compile();

        assert.ok(extracted.length > 0);
        assert.ok(extracted.every(names => names.length <= nodelist.MaxMemberCount));
    });

    it('does not ask an archiver for a member name it could misread', async () => {
        addFile(
            'fsx_node',
            'FSXPACK.ZIP',
            JSON.stringify({
                '../FSXNET.340': FSX_340,
                '-oFSXNET.341': FSX_340,
                'FSXNET.338': FSX_338,
            })
        );

        await compile();

        assert.deepEqual(_.uniqWith(extracted, _.isEqual), [['FSXNET.338']]);
        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXPACK.ZIP 10']);
    });

    it('does not read a plain file that is too large', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        addFile('fsx_node', 'FSXNET.340', FSX_340);
        fs.truncateSync(
            paths.join(root, 'lists', 'FSXNET.340'),
            nodelist.MaxListBytes + 1
        );

        await compile();

        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXNET.338 10']);
    });

    it('does not open a file a scan marked infected', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        const infected = addFile('fsx_node', 'FSXNET.340', FSX_340);
        dbModule.dbs.file
            .prepare(
                `INSERT INTO file_meta (file_id, meta_name, meta_value)
                VALUES (?, 'scan_result', 'infected');`
            )
            .run(infected);

        await compile();

        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXNET.338 10']);
        assert.ok(!opened.includes('FSXNET.340'));
    });

    it('reads a list out of a real archive', async () => {
        //  gzip is the one format ENiGMA unpacks itself, with no outside tool
        ArchiveUtil.getInstance = prevGetInstance;
        Object.assign(
            config,
            _.pick(require('../core/config_default.js')(), ['fileTypes'])
        );
        config.archives = require('../core/config_default.js')().archives;
        ArchiveUtil.getInstance(false).reloadConfig();
        await new Promise((resolve, reject) =>
            require('../core/mime_util.js').startup(err =>
                err ? reject(err) : resolve()
            )
        );
        try {
            const list = withCrc('fsxNet', 338, bodyOf(FSX_338));
            const dir = paths.join(root, 'lists');
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(
                paths.join(dir, 'FSXNET.338.gz'),
                zlib.gzipSync(Buffer.from(list, 'latin1'))
            );
            dbModule.dbs.file
                .prepare(
                    `INSERT INTO file (file_id, area_tag, file_sha256, file_name, storage_tag, upload_timestamp)
                    VALUES (1, 'fsx_node', 'sha-gz', 'FSXNET.338.gz', 'lists', '2026-12-01');`
                )
                .run();

            const lines = await compile();

            assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXNET.338.gz 10']);
            assert.match(lines.join('\n'), /FSXNET\.338\.gz \(FSXNET\.338\), 10 entries/);
        } finally {
            ArchiveUtil.getInstance = stubGetInstance;
        }
    });

    // ─── what is, and is not, a list ─────────────────────────────────────────

    it('is not taken in by a first line dated in the future', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        addFile(
            'fsx_node',
            'FSXNET.999',
            ';A lol 2099 Day number 999\r\n' + bodyOf(FSX_340)
        );
        addFile('fsx_node', 'FSXNET.200', header('fsxNet', 200, 2030) + bodyOf(FSX_340));
        await compile();
        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXNET.338 10']);

        //  and the genuine next list is still compiled
        addFile('fsx_node', 'FSXNET.340', FSX_340);
        await compile();
        assert.deepEqual(sources(), ['fsxnet nodelist 340/2026 FSXNET.340 3']);
    });

    it('does not compile a NODEDIFF, alone in the area or next to a list', async () => {
        const diff =
            header('fsxNet', 345) +
            'D2\r\nA2\r\n' +
            header('fsxNet', 352) +
            ',100,Added_By_The_Diff,Y,X,-,300\r\n';
        config.messageNetworks.ftn.networks.fsxnet.nodelist.fileNames = [
            'FSXNET.*',
            'FSXDIFF.*',
        ];
        addFile('fsx_node', 'FSXDIFF.352', diff);

        let lines = await compile();
        assert.deepEqual(sources(), []);
        assert.match(lines.join('\n'), /fsxnet nodelist: no list in fsx_node/);

        addFile('fsx_node', 'FSXNET.338', FSX_338);
        lines = await compile();
        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXNET.338 10']);
    });

    it('compiles a list that has the CRC its first line states', async () => {
        addFile('fsx_node', 'FSXNET.338', withCrc('fsxNet', 338, bodyOf(FSX_338)));
        await compile();
        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXNET.338 10']);
    });

    it('leaves a list cut short alone, and keeps the one it has', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        await compile();
        //  the first line states the CRC of the whole list; half of it arrived
        const whole = withCrc('fsxNet', 340, bodyOf(FSX_338));
        addFile('fsx_node', 'FSXNET.340', whole.slice(0, Math.floor(whole.length / 2)));

        const lines = await compile();

        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXNET.338 10']);
        assert.match(lines.join('\n'), /FSXNET\.340 not readable \(.*CRC/);
    });

    it('passes over a newest list cut short for the good one before it, and says so once', async () => {
        const cut = withCrc('fsxNet', 340, bodyOf(FSX_338));
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        await compile();
        addFile('fsx_node', 'FSXNET.339', header('fsxNet', 339) + bodyOf(FSX_340));
        addFile('fsx_node', 'FSXNET.340', cut.slice(0, Math.floor(cut.length / 2)));

        let lines = await compile();
        assert.match(lines.join('\n'), /FSXNET\.340 not readable \(.*CRC/);
        assert.deepEqual(sources(), ['fsxnet nodelist 339/2026 FSXNET.339 3']);

        //  the next runs neither open the bad one nor mention it
        opened.length = 0;
        lines = await compile();
        assert.deepEqual(opened, []);
        assert.deepEqual(lines, ['fsxnet nodelist: day 339/2026, unchanged (3 entries)']);

        //  force reads it again, finds it as bad, and still lands on 339
        lines = await compile({ force: true });
        assert.match(lines.join('\n'), /FSXNET\.340 not readable \(.*CRC/);
        assert.deepEqual(sources(), ['fsxnet nodelist 339/2026 FSXNET.339 3']);
    });

    it('uses a list dated ahead of the clock once its day has come', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        //  day 358, seen on day 354: more than two days ahead
        addFile('fsx_node', 'FSXNET.358', header('fsxNet', 358) + bodyOf(FSX_340));

        await compile();
        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXNET.338 10']);

        //  six days on, the file unchanged and remembered
        opened.length = 0;
        await compile({ now: new Date(Date.UTC(2026, 11, 26)) });
        assert.deepEqual(sources(), ['fsxnet nodelist 358/2026 FSXNET.358 3']);
    });

    // ─── configuration ───────────────────────────────────────────────────────

    it('compiles nothing, and opens nothing, for a network without fileNames', async () => {
        delete config.messageNetworks.ftn.networks.fsxnet.nodelist.fileNames;
        addFile('fsx_node', 'FSXNET.338', FSX_338);

        const lines = await compile();

        assert.deepEqual(sources(), []);
        assert.deepEqual(opened, []);
        assert.match(
            lines.join('\n'),
            /fsxnet nodelist: needs both "areas" and "fileNames", not compiled/
        );
    });

    it('compiles nothing for a network without areas', async () => {
        config.messageNetworks.ftn.networks.fsxnet.nodelist.areas = [];
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        assert.match((await compile()).join('\n'), /needs both "areas" and "fileNames"/);
        assert.deepEqual(sources(), []);
    });

    // ─── an archive that cannot be read ──────────────────────────────────────

    it('reports an archive it cannot read once, and tries it again when it changes', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        const fileId = addFile(
            'fsx_node',
            'FSXNET.Z40',
            JSON.stringify({ 'FSXNET.340': FSX_340 })
        );
        archiver.listError = 'List failed with exit code: 2';

        let lines = await compile();
        assert.match(
            lines.join('\n'),
            /fsx_node\/FSXNET\.Z40: not readable \(List failed/
        );
        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXNET.338 10']);

        //  the next runs neither open it nor mention it
        opened.length = 0;
        lines = await compile();
        assert.deepEqual(opened, []);
        assert.doesNotMatch(lines.join('\n'), /not readable/);

        //  a good copy arrives under the same ID
        archiver.listError = null;
        replaceFile(fileId, 'FSXNET.Z40', JSON.stringify({ 'FSXNET.340': FSX_340 }));
        await compile();
        assert.deepEqual(sources(), ['fsxnet nodelist 340/2026 FSXNET.Z40 3']);
    });

    it('tries a file it could not read again with force', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        addFile('fsx_node', 'FSXNET.Z40', JSON.stringify({ 'FSXNET.340': FSX_340 }));
        //  the archiver is not installed
        archiver.listError = 'spawn lha ENOENT';
        await compile();
        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXNET.338 10']);

        //  it is now: the file is the same, and a plain run does not look
        archiver.listError = null;
        await compile();
        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXNET.338 10']);

        await compile({ force: true });
        assert.deepEqual(sources(), ['fsxnet nodelist 340/2026 FSXNET.Z40 3']);
    });

    //  An archive that lists, and gives its header up, but whose list then
    //  cannot be taken out of it: the second extraction of each run fails.
    function failSecondExtraction(name) {
        let count = 0;
        archiver.extractError = archiveName =>
            name === archiveName && 2 === ++count ? 'Extract timed out' : null;
    }

    it('tries a list it could not take out of its archive again on the next run', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        addFile('fsx_node', 'FSXNET.Z40', JSON.stringify({ 'FSXNET.340': FSX_340 }));
        failSecondExtraction('FSXNET.Z40');

        const lines = await compile();
        assert.match(lines.join('\n'), /FSXNET\.Z40 not readable \(Extract timed out/);
        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXNET.338 10']);

        //  not remembered as no list: a plain run reads it once it can
        archiver.extractError = null;
        await compile();
        assert.deepEqual(sources(), ['fsxnet nodelist 340/2026 FSXNET.Z40 3']);
    });

    it('does not go back past the compiled list when force cannot read a newer one', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        addFile('fsx_node', 'FSXNET.Z40', JSON.stringify({ 'FSXNET.340': FSX_340 }));
        await compile();
        assert.deepEqual(sources(), ['fsxnet nodelist 340/2026 FSXNET.Z40 3']);

        failSecondExtraction('FSXNET.Z40');
        const lines = await compile({ force: true });

        assert.deepEqual(sources(), ['fsxnet nodelist 340/2026 FSXNET.Z40 3']);
        assert.match(lines.join('\n'), /FSXNET\.Z40 not readable \(Extract timed out/);
        assert.match(lines.join('\n'), /keeping day 340\/2026 \(3 entries\)/);
    });

    it('still takes a list newer than the compiled one when force cannot read the newest', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        await compile();
        addFile('fsx_node', 'FSXNET.339', header('fsxNet', 339) + bodyOf(FSX_340));
        addFile('fsx_node', 'FSXNET.Z40', JSON.stringify({ 'FSXNET.340': FSX_340 }));

        failSecondExtraction('FSXNET.Z40');
        await compile({ force: true });

        assert.deepEqual(sources(), ['fsxnet nodelist 339/2026 FSXNET.339 3']);
    });

    it('keeps the compiled list when force cannot even list a newer archive', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        addFile('fsx_node', 'FSXNET.Z40', JSON.stringify({ 'FSXNET.340': FSX_340 }));
        await compile();
        assert.deepEqual(sources(), ['fsxnet nodelist 340/2026 FSXNET.Z40 3']);

        //  every extraction of it times out, the first, for its header, too
        archiver.extractError = name =>
            'FSXNET.Z40' === name ? 'Extract timed out' : null;
        let lines = await compile({ force: true });

        assert.deepEqual(sources(), ['fsxnet nodelist 340/2026 FSXNET.Z40 3']);
        assert.match(lines.join('\n'), /FSXNET\.Z40: not readable \(Extract timed out/);
        assert.match(lines.join('\n'), /keeping day 340\/2026 \(3 entries\)/);

        //  what the file holds is still remembered: a plain run opens nothing
        opened.length = 0;
        lines = await compile();
        assert.deepEqual(opened, []);
        assert.deepEqual(lines, ['fsxnet nodelist: day 340/2026, unchanged (3 entries)']);
        assert.deepEqual(sources(), ['fsxnet nodelist 340/2026 FSXNET.Z40 3']);
    });

    it('keeps the good members of an archive with a forgotten one when force cannot list it', async () => {
        const cut = withCrc('fsxNet', 340, bodyOf(FSX_338));
        addFile('fsx_node', 'FSXNET.337', header('fsxNet', 337) + bodyOf(FSX_338));
        addFile(
            'fsx_node',
            'FSXNET.Z40',
            JSON.stringify({
                'FSXNET.340': cut.slice(0, Math.floor(cut.length / 2)),
                'FSXNET.339': header('fsxNet', 339) + bodyOf(FSX_340),
            })
        );
        //  340 is cut short, and forgotten as no list; 339 is compiled
        let lines = await compile();
        assert.match(lines.join('\n'), /FSXNET\.Z40 not readable \(.*CRC/);
        assert.deepEqual(sources(), ['fsxnet nodelist 339/2026 FSXNET.Z40 3']);

        archiver.extractError = name =>
            'FSXNET.Z40' === name ? 'Extract timed out' : null;
        lines = await compile({ force: true });

        assert.deepEqual(sources(), ['fsxnet nodelist 339/2026 FSXNET.Z40 3']);
        assert.match(lines.join('\n'), /keeping day 339\/2026 \(3 entries\)/);

        opened.length = 0;
        lines = await compile();
        assert.deepEqual(opened, []);
        assert.deepEqual(lines, ['fsxnet nodelist: day 339/2026, unchanged (3 entries)']);
    });

    it('reads the compiled list again with force when a newer one cannot be read', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        addFile('fsx_node', 'FSXNET.339', header('fsxNet', 339) + bodyOf(FSX_340));
        await compile();
        assert.deepEqual(sources(), ['fsxnet nodelist 339/2026 FSXNET.339 3']);
        addFile('fsx_node', 'FSXNET.Z40', JSON.stringify({ 'FSXNET.340': FSX_340 }));

        failSecondExtraction('FSXNET.Z40');
        const lines = await compile({ force: true });

        assert.match(lines.join('\n'), /FSXNET\.Z40 not readable \(Extract timed out/);
        assert.match(
            lines.join('\n'),
            /day 339\/2026 from fsx_node\/FSXNET\.339, 3 entries/,
            'read and stored again, not stopped before'
        );
        assert.deepEqual(sources(), ['fsxnet nodelist 339/2026 FSXNET.339 3']);
    });

    // ─── storing ─────────────────────────────────────────────────────────────

    it('keeps the old list whole when the new one cannot be stored', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        await compile();
        addFile('fsx_node', 'FSXNET.340', FSX_340);

        //  the last statement of the store fails: the delete and the inserts
        //  before it must not stay
        const db = dbModule.dbs.nodelist;
        const realPrepare = db.prepare.bind(db);
        db.prepare = sql => {
            if (/REPLACE INTO source/.test(sql)) {
                throw new Error('disk I/O error');
            }
            return realPrepare(sql);
        };
        try {
            await assert.rejects(compile(), /disk I\/O error/);
        } finally {
            delete db.prepare;
        }

        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXNET.338 10']);
        assert.equal(nodelist.findNode('21:3/176').name, 'Sea Side BBS');
        assert.equal(nodelist.searchNodes('21:', { limit: 100 }).length, 10);
    });

    it('runs one compile at a time', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        const first = compile();
        await assert.rejects(compile(), /already running/);
        await first;
        //  and is free again afterwards
        await compile();
    });

    it('does not turn what the callback throws into a rejected promise', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        const rejections = [];
        const onRejection = err => rejections.push(err);
        const listeners = process.listeners('uncaughtException');
        process.removeAllListeners('uncaughtException');
        const thrown = new Promise(resolve => process.once('uncaughtException', resolve));
        process.on('unhandledRejection', onRejection);
        try {
            nodelist.compileNodelists({ now: NOW }, () => {
                throw new Error('thrown by the caller');
            });
            assert.match((await thrown).message, /thrown by the caller/);
            await new Promise(resolve => setImmediate(resolve));
            assert.deepEqual(rejections, []);
        } finally {
            process.removeListener('unhandledRejection', onRejection);
            listeners.forEach(l => process.on('uncaughtException', l));
        }
    });

    it('answers lookups with nothing while the database is not open', () => {
        const db = dbModule.dbs.nodelist;
        dbModule.dbs.nodelist = undefined;
        try {
            assert.equal(nodelist.findNode('21:1/100'), null);
            assert.deepEqual(nodelist.searchNodes('smith'), []);
            assert.deepEqual(nodelist.listNodes(), []);
            assert.deepEqual(nodelist.getNodelistSources(), []);
        } finally {
            dbModule.dbs.nodelist = db;
        }
    });

    // ─── lookups ─────────────────────────────────────────────────────────────

    describe('lookups', () => {
        beforeEach(async () => {
            //  a list with points in it: Boss blocks after the nodes
            addFile(
                'fsx_node',
                'FSXNET.338',
                FSX_338.replace('\x1a', '') + bodyOf(POINTS_331)
            );
            await compile();
        });

        const found = (text, options) =>
            nodelist.searchNodes(text, options).map(e => e.address);

        it('finds a node by its address, however it is written', () => {
            assert.equal(nodelist.findNode('21:1/100').sysop, 'Paul Hayton');
            assert.equal(nodelist.findNode('21:1/100.0').address, '21:1/100');
            assert.equal(nodelist.findNode(' 21:1/100@fsxnet ').address, '21:1/100');
            assert.equal(nodelist.findNode('21:1/999'), null);
            assert.equal(nodelist.findNode('1/100'), null, 'an address needs its zone');
            assert.equal(nodelist.findNode('nonsense'), null);
            assert.equal(nodelist.findNode(undefined), null);
        });

        it('searches by the start of an address', () => {
            assert.deepEqual(found('21:1/10'), [
                '21:1/100',
                '21:1/100.5',
                '21:1/101',
                '21:1/102',
                '21:1/103',
                '21:1/104',
            ]);
            assert.deepEqual(found('3/176'), ['21:3/176', '21:3/176.1', '21:3/176.2']);
        });

        it('searches by words of the sysop, the system or the place', () => {
            assert.deepEqual(found('rossi'), ['21:3/0', '21:3/176', '21:3/176.1']);
            assert.deepEqual(found('sea side'), ['21:3/176']);
            assert.deepEqual(found('pisa'), ['21:3/176.2']);
            assert.deepEqual(found('smith nowhere'), ['21:1/102', '21:1/103']);
            assert.deepEqual(found('no such thing'), []);
            assert.deepEqual(found(''), []);
        });

        it('takes a search for what it is, wildcards and quotes included', () => {
            assert.deepEqual(found('%'), []);
            assert.deepEqual(found('_'), []);
            assert.deepEqual(found("'; DROP TABLE node; --"), []);
            assert.equal(nodelist.findNode('21:1/100').name, 'Agency BBS');
        });

        it('leaves Zone, Region and Host entries out when asked', () => {
            assert.deepEqual(found('hayton'), ['21:1/0', '21:1/100', '21:21/0']);
            assert.deepEqual(found('hayton', { nodesOnly: true }), ['21:1/100']);
        });

        it('limits the answer, and keeps to a network', () => {
            assert.equal(found('21:', { limit: 4 }).length, 4);
            assert.equal(found('21:', { limit: 100000 }).length, 13);
            assert.deepEqual(found('rossi', { network: 'othernet' }), []);
            assert.equal(found('rossi', { network: 'fsxnet' }).length, 3);
        });

        it('pages through an answer', () => {
            const all = found('21:', { limit: 100 });
            assert.deepEqual(found('21:', { limit: 5, offset: 5 }), all.slice(5, 10));
            assert.deepEqual(found('21:', { limit: 5, offset: 100 }), []);
            assert.deepEqual(
                nodelist.listNodes({ limit: 4, offset: 4 }).map(e => e.address),
                nodelist
                    .listNodes({ limit: 100 })
                    .map(e => e.address)
                    .slice(4, 8)
            );
        });

        it('puts an exact address or sysop first', () => {
            assert.equal(found('21:1/10')[0], '21:1/100');
            assert.equal(nodelist.searchNodes('Mario Rossi')[0].sysop, 'Mario Rossi');
        });
    });
});
