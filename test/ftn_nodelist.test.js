'use strict';

//
//  FTN nodelists compiled from the file areas (#221).
//
//  core/ftn_nodelist.js reads the newest nodelist and pointlist of each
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

const configModule = require('../core/config.js');
const loggerModule = require('../core/logger.js');
const dbModule = require('../core/database.js');
const ArchiveUtil = require('../core/archive_util.js');
const nodelist = require('../core/ftn_nodelist.js');

const FILE_BASE_AREA = require.resolve('../core/file_base_area.js');

const header = (name, day, year = 2026) =>
    `;A ${name} Nodelist for Friday, December 4, ${year} -- Day number ${day} : 12345\r\n`;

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
        assert.deepEqual(nodelist.parseHeader(Buffer.from(header('fsxNet', 338))), {
            year: 2026,
            day: 338,
            title: 'fsxNet Nodelist for Friday, December 4, 2026 -- Day number 338 : 12345',
        });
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
    let config;
    let nextFileId;
    let opened;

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
                            pointlist: { areas: 'fsx_pnt', fileNames: 'FSXPNT.*' },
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

    const compile = (options = {}) =>
        new Promise((resolve, reject) =>
            nodelist.compileNodelists(options, (err, lines) =>
                err ? reject(err) : resolve(lines)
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
        //  The archivers are stood in for: a ".zip" here is a directory of
        //  members written as JSON, which is all the compiler needs to see of
        //  an archive -- that it has to be unpacked, and what comes out.
        //
        prevGetInstance = ArchiveUtil.getInstance;
        ArchiveUtil.getInstance = () => ({
            detectType: (path, cb) => {
                opened.push(paths.basename(path));
                return /\.(zip|z\d\d)$/i.test(path) ? cb(null, 'zip') : cb(null, null);
            },
            extractTo: (archivePath, extractPath, archType, cb) => {
                const members = JSON.parse(fs.readFileSync(archivePath, 'latin1'));
                Object.entries(members).forEach(([name, content]) => {
                    const target = paths.join(extractPath, name);
                    fs.mkdirSync(paths.dirname(target), { recursive: true });
                    fs.writeFileSync(target, content, 'latin1');
                });
                return cb(null);
            },
        });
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
        //  file_base_area.js keeps the configuration getter it was loaded
        //  with: load it again, under this test's configuration
        delete require.cache[FILE_BASE_AREA];
        prevDbs = { file: dbModule.dbs.file, nodelist: dbModule.dbs.nodelist };
        dbModule.createFileDatabase();
        dbModule.dbs.nodelist = new Database(':memory:');
        nodelist.createSchema(dbModule.dbs.nodelist);
        nextFileId = 0;
        opened = [];
    });

    afterEach(() => {
        dbModule.dbs.file.close();
        dbModule.dbs.nodelist.close();
        Object.assign(dbModule.dbs, prevDbs);
        configModule._popTestConfig(prevConfig);
        delete require.cache[FILE_BASE_AREA];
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
        addFile(
            'fsx_node',
            'FSXNET.002',
            header('fsxNet', 2, 2027) + FSX_340.split('\r\n').slice(1).join('\r\n')
        );

        await compile();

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
        assert.equal(
            nodelist.getNodelistSources()[0].member,
            paths.join('pack', 'FSXNET.338')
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

    it('compiles the pointlist next to the nodelist', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        addFile('fsx_pnt', 'FSXPNT.331', POINTS_331);

        await compile();

        assert.deepEqual(sources(), [
            'fsxnet nodelist 338/2026 FSXNET.338 10',
            'fsxnet pointlist 331/2026 FSXPNT.331 3',
        ]);
        assert.equal(nodelist.findNode('21:3/176.2').name, 'Second Point');
        assert.equal(nodelist.findNode('21:3/176.2').list, 'pointlist');
        assert.equal(nodelist.findNode('21:3/176').list, 'nodelist');
    });

    it('prefers the nodelist entry of an address that both lists have', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        addFile(
            'fsx_pnt',
            'FSXPNT.331',
            POINTS_331 + 'Boss,21:1/100\r\n' + ',0,Boss_Listed_As_Point,X,Y,-,300\r\n'
        );

        await compile();

        assert.equal(nodelist.findNode('21:1/100').name, 'Agency BBS');
        assert.equal(nodelist.findNode('21:1/100').list, 'nodelist');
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

        const lines = await compile();

        assert.deepEqual(sources(), ['fsxnet nodelist 338/2026 FSXNET.338 10']);
        assert.match(lines.join('\n'), /FSXNET\.341 holds no entries, ignored/);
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
        delete config.messageNetworks.ftn.networks.fsxnet.pointlist;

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

    it('runs as a scheduled event, and says what it compiled', async () => {
        addFile('fsx_node', 'FSXNET.338', FSX_338);
        const output = await new Promise((resolve, reject) =>
            nodelist.compileNodelistsScheduledEvent([], (err, out) =>
                err ? reject(err) : resolve(out)
            )
        );
        assert.match(output, /fsxnet nodelist: day 338\/2026/);
        assert.match(output, /fsxnet pointlist: no list in fsx_pnt/);
    });

    // ─── lookups ─────────────────────────────────────────────────────────────

    describe('lookups', () => {
        beforeEach(async () => {
            addFile('fsx_node', 'FSXNET.338', FSX_338);
            addFile('fsx_pnt', 'FSXPNT.331', POINTS_331);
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

        it('puts an exact address or sysop first', () => {
            assert.equal(found('21:1/10')[0], '21:1/100');
            assert.equal(nodelist.searchNodes('Mario Rossi')[0].sysop, 'Mario Rossi');
        });
    });
});
