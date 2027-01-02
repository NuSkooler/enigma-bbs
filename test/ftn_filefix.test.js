/* jslint node: true */
'use strict';

//
//  The AreaFix robot for file areas: FileFix (#752).
//
//  The robot is the one of ftn_areafix.test.js; what is here is what a
//  request written to FileFix changes. First core/ftn_areafix.js and
//  core/ftn_area_links.js on their own: which file areas are offered, what
//  the commands do to the subscription table, and who a file area's files
//  go to. Then the tosser: a request in a packet, and a file that is passed
//  on to a node that subscribed.
//

const { strict: assert } = require('assert');
const fs = require('fs');
const os = require('os');
const paths = require('path');
const Database = require('better-sqlite3');

const configModule = require('../core/config.js');
const loggerModule = require('../core/logger.js');
const { Errors } = require('../core/enig_error.js');
const links = require('../core/ftn_area_links.js');
const areaFix = require('../core/ftn_areafix.js');
const TicFileInfo = require('../core/tic_file_info.js');

const LOCAL = { zone: 21, net: 1, node: 121, point: 0 };
const NODE = { zone: 21, net: 1, node: 200, point: 0 }; //  may send requests
const NODE_PASSWORD = 'FiXpAsS';

const Attr = { Private: 0x0001, Local: 0x0100 };

const RELOADED = [
    '../core/message.js',
    '../core/ftn_mail_packet.js',
    '../core/scanner_tossers/ftn_bso.js',
];

const TIC_AREAS = () => ({
    //  offered by the entry
    FSX_FILE: {
        areaTag: 'fsx_files',
        network: 'fsxnet',
        uplinks: ['21:1/100'],
        fileFix: true,
    },
    //  offered, and the sysop linked a node already
    fsx_node: {
        areaTag: 'fsx_nodelist',
        network: 'fsxnet',
        uplinks: ['21:1/100'],
        downlinks: ['21:1/200', '1/300'],
        fileFix: true,
    },
    //  offered by the network's default
    FSX_INFO: { areaTag: 'fsx_info', network: 'fsxnet', uplinks: ['21:1/100'] },
    //  not offered: the entry says no, names no network, or is shorthand
    FSX_CLOSED: {
        areaTag: 'fsx_closed',
        network: 'fsxnet',
        uplinks: ['21:1/100'],
        fileFix: false,
    },
    FSX_NONET: { areaTag: 'fsx_nonet', uplinks: ['21:1/100'], fileFix: true },
    FSX_SHORT: 'fsx_short',
    //  another network's
    OTH_FILE: {
        areaTag: 'oth_files',
        network: 'othernet',
        uplinks: ['99:1/1'],
        fileFix: true,
    },
});

function makeConfig(root) {
    return {
        debug: { assertsEnabled: false },
        menus: { cls: false },
        general: { boardName: 'Test BBS' },
        fileBase: { areas: {}, storageTags: {} },
        scannerTossers: {
            ftn_bso: {
                defaultNetwork: 'fsxnet',
                paths: {
                    outbound: paths.join(root, 'outbound'),
                    inbound: paths.join(root, 'ftn_in'),
                    secInbound: paths.join(root, 'ftn_secin'),
                    reject: paths.join(root, 'reject'),
                },
                packetMsgEncoding: 'utf8',
                tic: {},
                ticAreas: TIC_AREAS(),
                nodes: {
                    '21:1/100': { packetType: '2+', tic: { password: 'UPPASS' } },
                    '21:1/200': {
                        packetType: '2+',
                        areaFixPassword: NODE_PASSWORD,
                        tic: { password: 'DOWNPASS' },
                    },
                    '21:1/300': { packetType: '2+' },
                },
            },
        },
        messageNetworks: {
            ftn: {
                networks: {
                    fsxnet: { localAddress: '21:1/121', defaultZone: 21, fileFix: true },
                    othernet: { localAddress: '99:1/5', defaultZone: 99 },
                },
                areas: {
                    //  a message area with the tag of a file area
                    fsx_file_echo: {
                        network: 'fsxnet',
                        tag: 'FSX_FILE',
                        uplinks: ['21:1/100'],
                        relay: true,
                        areaFix: true,
                    },
                },
            },
        },
    };
}

const addr4D = a => `${a.zone}:${a.net}/${a.node}${a.point ? `.${a.point}` : ''}`;
const addr3D = a => `${a.zone}:${a.net}/${a.node}`;

describe('ftn_areafix — which file areas are offered (#752)', () => {
    const config = makeConfig('/nowhere');
    const ticAreas = config.scannerTossers.ftn_bso.ticAreas;

    it('knows the names a request about file areas is addressed to', () => {
        ['FileFix', 'filemgr', ' ALLFIX '].forEach(name =>
            assert.ok(areaFix.isRobotName(name, areaFix.FileRobotNames), name)
        );
        assert.ok(!areaFix.isRobotName('AreaFix', areaFix.FileRobotNames));
        assert.ok(!areaFix.isRobotName('FileFix', areaFix.RobotNames));
    });

    it('offers an entry that says so, or whose network does', () => {
        assert.ok(areaFix.isFileAreaOffered(config, ticAreas.FSX_FILE));
        assert.ok(areaFix.isFileAreaOffered(config, ticAreas.FSX_INFO));
    });

    it('does not offer one that says no, whatever its network says', () => {
        assert.ok(!areaFix.isFileAreaOffered(config, ticAreas.FSX_CLOSED));
    });

    it('does not offer one that names no network, nor a shorthand entry', () => {
        assert.ok(!areaFix.isFileAreaOffered(config, ticAreas.FSX_NONET));
        assert.ok(!areaFix.isFileAreaOffered(config, ticAreas.FSX_SHORT));
        assert.ok(!areaFix.isFileAreaOffered(config, undefined));
    });

    it('is off for a network that does not say so', () => {
        const other = { areaTag: 'x', network: 'othernet' };
        assert.ok(!areaFix.isFileAreaOffered(config, other));
    });

    it('lists the offered areas of one network, by tag', () => {
        assert.deepEqual(
            areaFix.offeredFileAreas(config, 'FsxNet').map(a => a.tag),
            ['FSX_FILE', 'FSX_INFO', 'fsx_node']
        );
        assert.deepEqual(
            areaFix.offeredFileAreas(config, 'othernet').map(a => a.tag),
            ['OTH_FILE']
        );
        assert.deepEqual(areaFix.offeredFileAreas(config, 'nonet'), []);
    });
});

describe('ftn_area_links — who a file area is passed on to (#752)', () => {
    let systemDb;
    let prevConfig;
    const config = makeConfig('/nowhere');
    const ticAreas = config.scannerTossers.ftn_bso.ticAreas;

    beforeEach(() => {
        prevConfig = configModule._pushTestConfig(config);
        systemDb = new Database(':memory:');
        links.createTable(systemDb);
    });

    afterEach(() => {
        systemDb.close();
        configModule._popTestConfig(prevConfig);
    });

    const subscribe = (areaTag, address, network = 'fsxnet', kind = links.Kinds.File) =>
        links.addSubscription(
            { kind, network, areaTag, address, addedBy: 'test' },
            { db: systemDb, msgDb: null, config }
        );

    it('is the configured downlinks when nobody subscribed', () => {
        assert.deepEqual(links.fileLinksOf('fsx_node', ticAreas.fsx_node, systemDb), [
            '21:1/200',
            '1/300',
        ]);
        assert.deepEqual(links.fileLinksOf('FSX_FILE', ticAreas.FSX_FILE, systemDb), []);
    });

    it('adds the subscribers after them, in the order they came', () => {
        subscribe('fsx_node', '21:1/500');
        subscribe('fsx_node', '21:1/400.3');
        assert.deepEqual(links.fileLinksOf('fsx_node', ticAreas.fsx_node, systemDb), [
            '21:1/200',
            '1/300',
            '21:1/500',
            '21:1/400.3',
        ]);
    });

    it('names a node once when it is configured and subscribed', () => {
        subscribe('fsx_node', '21:1/200');
        //  the configured one is written without its zone
        subscribe('fsx_node', '21:1/300');
        assert.deepEqual(links.fileLinksOf('fsx_node', ticAreas.fsx_node, systemDb), [
            '21:1/200',
            '1/300',
        ]);
    });

    it('finds them whatever the case of the tag a TIC says', () => {
        subscribe('FSX_FILE', '21:1/200');
        assert.deepEqual(links.fileLinksOf('fsx_file', ticAreas.FSX_FILE, systemDb), [
            '21:1/200',
        ]);
    });

    it("leaves out another network's subscribers, and a message area's", () => {
        subscribe('FSX_FILE', '99:1/7', 'othernet');
        subscribe('FSX_FILE', '21:1/300', 'fsxnet', links.Kinds.Echo);
        assert.deepEqual(links.fileLinksOf('FSX_FILE', ticAreas.FSX_FILE, systemDb), []);
    });

    it('has no subscribers for an entry that names no network', () => {
        subscribe('FSX_NONET', '21:1/200');
        assert.deepEqual(
            links.fileLinksOf('FSX_NONET', ticAreas.FSX_NONET, systemDb),
            []
        );
    });

    it('never gives back the list of the configuration itself', () => {
        const got = links.fileLinksOf('fsx_node', ticAreas.fsx_node, systemDb);
        got.push('21:1/999');
        assert.deepEqual(ticAreas.fsx_node.downlinks, ['21:1/200', '1/300']);
    });

    it('throws when the subscriptions cannot be read', () => {
        subscribe('FSX_FILE', '21:1/200');
        const broken = {
            prepare: () => {
                throw new Error('database disk image is malformed');
            },
        };
        assert.throws(
            () => links.fileLinksOf('FSX_FILE', ticAreas.FSX_FILE, broken),
            /malformed/
        );
    });

    describe('in a network that sets no defaultZone', () => {
        //  the zone of an address written short is then the zone of the
        //  network's localAddress, as the tosser reads it when it sends
        let zoneless;

        beforeEach(() => {
            zoneless = makeConfig('/nowhere');
            delete zoneless.messageNetworks.ftn.networks.fsxnet.defaultZone;
            configModule._popTestConfig(prevConfig);
            prevConfig = configModule._pushTestConfig(zoneless);
        });

        it('names a node once when it is configured short and subscribed', () => {
            subscribe('fsx_node', '21:1/300');
            assert.deepEqual(
                links.fileLinksOf(
                    'fsx_node',
                    zoneless.scannerTossers.ftn_bso.ticAreas.fsx_node,
                    systemDb
                ),
                ['21:1/200', '1/300']
            );
        });

        it('knows the downlink the sysop configured short', () => {
            assert.ok(
                links.isConfiguredFileLink(
                    zoneless.scannerTossers.ftn_bso.ticAreas.fsx_node,
                    '21:1/300'
                )
            );
        });

        it('does the same for the links of a message area', () => {
            const areaConfig = zoneless.messageNetworks.ftn.areas.fsx_file_echo;
            areaConfig.uplinks = ['21:1/100', '1/300'];
            subscribe('FSX_FILE', '21:1/300', 'fsxnet', links.Kinds.Echo);
            assert.deepEqual(links.echoLinksOf(areaConfig, systemDb), [
                '21:1/100',
                '1/300',
            ]);
            assert.ok(links.isConfiguredEchoLink(areaConfig, '21:1/300'));
        });
    });

    describe('a row whose area changed network', () => {
        const orphans = cfg =>
            links
                .orphanSubscriptions({}, { db: systemDb, config: cfg })
                .map(s => `${s.network} ${s.areaTag} ${s.address}`);

        it('is live while the entry names the network the row is keyed on', () => {
            subscribe('FSX_FILE', '21:1/400');
            assert.deepEqual(orphans(config), []);
            //  whatever the case of either
            subscribe('fsx_info', '21:1/400', 'FSXnet');
            assert.deepEqual(orphans(config), []);
        });

        it('is an orphan once the entry is in another network', () => {
            subscribe('FSX_FILE', '21:1/400');
            const moved = makeConfig('/nowhere');
            moved.scannerTossers.ftn_bso.ticAreas.FSX_FILE.network = 'othernet';
            //  nothing reads the row any more...
            assert.deepEqual(
                links.fileLinksOf(
                    'FSX_FILE',
                    moved.scannerTossers.ftn_bso.ticAreas.FSX_FILE,
                    systemDb
                ),
                []
            );
            //  ...and it is shown as what it is
            assert.deepEqual(orphans(moved), ['fsxnet FSX_FILE 21:1/400']);
        });

        it('is an orphan once the entry names no network', () => {
            subscribe('FSX_FILE', '21:1/400');
            const dropped = makeConfig('/nowhere');
            delete dropped.scannerTossers.ftn_bso.ticAreas.FSX_FILE.network;
            assert.deepEqual(orphans(dropped), ['fsxnet FSX_FILE 21:1/400']);
        });

        it('is an orphan when the entry is shorthand, which names none', () => {
            subscribe('FSX_SHORT', '21:1/400');
            assert.deepEqual(orphans(config), ['fsxnet FSX_SHORT 21:1/400']);
        });
    });

    it('knows a downlink the sysop configured, zone or not', () => {
        assert.ok(links.isConfiguredFileLink(ticAreas.fsx_node, '21:1/200'));
        assert.ok(links.isConfiguredFileLink(ticAreas.fsx_node, '21:1/300'));
        assert.ok(!links.isConfiguredFileLink(ticAreas.fsx_node, '21:1/400'));
        //  who may publish is not somebody the files go to
        assert.ok(!links.isConfiguredFileLink(ticAreas.fsx_node, '21:1/100'));
    });
});

describe('ftn_areafix — carrying out a request about file areas (#752)', () => {
    let systemDb;
    let prevConfig;
    let config;

    beforeEach(() => {
        config = makeConfig('/nowhere');
        prevConfig = configModule._pushTestConfig(config);
        systemDb = new Database(':memory:');
        links.createTable(systemDb);
    });

    afterEach(() => {
        systemDb.close();
        configModule._popTestConfig(prevConfig);
    });

    const run = (body, address = '21:1/300', kind = links.Kinds.File) => {
        const { commands, tooMany } = areaFix.parseRequest(body);
        return areaFix.processRequest(
            {
                config,
                networkName: 'fsxnet',
                address,
                commands,
                tooMany,
                kind,
                addedBy: 'test',
            },
            { db: systemDb, msgDb: null }
        );
    };
    const rows = () =>
        links
            .listSubscriptions({}, systemDb)
            .map(s => `${s.kind} ${s.areaTag} ${s.address}`);

    it('subscribes the requester to a file area, by the tag as configured', () => {
        const result = run('+fsx_file\r+FSX_INFO\r', '21:1/400');
        assert.deepEqual(result.lines, ['FSX_FILE: subscribed', 'FSX_INFO: subscribed']);
        assert.deepEqual(result.added, ['FSX_FILE', 'FSX_INFO']);
        assert.deepEqual(rows(), ['file FSX_FILE 21:1/400', 'file FSX_INFO 21:1/400']);
    });

    it('says "linked by the sysop" for a short downlink in a network without defaultZone', () => {
        delete config.messageNetworks.ftn.networks.fsxnet.defaultZone;
        assert.deepEqual(run('+fsx_node\r-fsx_node\r', '21:1/300').lines, [
            'fsx_node: already linked',
            'fsx_node: linked by the sysop, cannot be changed here',
        ]);
        assert.deepEqual(rows(), []);
    });

    describe('two ticAreas keys that differ only in case', () => {
        //  a mistake of the configuration; forwarding reads the first
        //  (ticForward.areaConfigFor()), and so does a request
        const twice = (first, second) => {
            const ticAreas = config.scannerTossers.ftn_bso.ticAreas;
            delete ticAreas.FSX_FILE;
            ticAreas.Fsx_Twin = Object.assign(
                { areaTag: 'fsx_twin_a', network: 'fsxnet', uplinks: ['21:1/100'] },
                first
            );
            ticAreas.FSX_TWIN = Object.assign(
                { areaTag: 'fsx_twin_b', network: 'fsxnet', uplinks: ['21:1/100'] },
                second
            );
        };

        it('checks a request against the entry files are forwarded by', () => {
            twice({ fileFix: true, downlinks: ['21:1/400'] }, { fileFix: true });
            //  the first entry links the node already; the second does not
            assert.deepEqual(run('+FSX_TWIN\r-fsx_twin\r', '21:1/400').lines, [
                'Fsx_Twin: already linked',
                'Fsx_Twin: linked by the sysop, cannot be changed here',
            ]);
            assert.deepEqual(rows(), []);
        });

        it('does not offer the area when that entry is not offered', () => {
            twice({ fileFix: false }, { fileFix: true });
            assert.deepEqual(run('+FSX_TWIN\r', '21:1/400').lines, [
                'FSX_TWIN: no such area here',
            ]);
            assert.deepEqual(rows(), []);
            assert.ok(
                !areaFix
                    .offeredFileAreas(config, 'fsxnet')
                    .some(a => 'fsx_twin' === a.tag.toLowerCase())
            );
        });

        it('lists the area once', () => {
            twice({ fileFix: true }, { fileFix: true });
            assert.deepEqual(
                areaFix
                    .offeredFileAreas(config, 'fsxnet')
                    .map(a => a.tag)
                    .filter(tag => 'fsx_twin' === tag.toLowerCase()),
                ['Fsx_Twin']
            );
        });
    });

    it('keeps file areas and message areas apart, same tag or not', () => {
        run('+FSX_FILE\r', '21:1/400', links.Kinds.Echo);
        assert.deepEqual(rows(), ['echo FSX_FILE 21:1/400']);

        //  a file area asked of AreaFix, and the other way round
        assert.deepEqual(run('+FSX_INFO\r', '21:1/400', links.Kinds.Echo).lines, [
            'FSX_INFO: no such area here',
        ]);
        assert.deepEqual(run('-FSX_FILE\r', '21:1/400').lines, ['FSX_FILE: not linked']);
        assert.deepEqual(rows(), ['echo FSX_FILE 21:1/400']);
    });

    it('gives an area it does not offer the answer of one that does not exist', () => {
        const result = run('+FSX_CLOSED\r+FSX_NONET\r+FSX_SHORT\r+OTH_FILE\r+NOPE\r');
        assert.deepEqual(result.lines, [
            'FSX_CLOSED: no such area here',
            'FSX_NONET: no such area here',
            'FSX_SHORT: no such area here',
            'OTH_FILE: no such area here',
            'NOPE: no such area here',
        ]);
        assert.equal(result.refused, 5);
        assert.deepEqual(rows(), []);
    });

    it('says so when the sysop linked the node, and does not unlink it', () => {
        assert.deepEqual(run('+FSX_NODE\r', '21:1/200').lines, [
            'fsx_node: already linked',
        ]);
        assert.deepEqual(run('-FSX_NODE\r', '21:1/200').lines, [
            'fsx_node: linked by the sysop, cannot be changed here',
        ]);
        assert.deepEqual(rows(), []);
    });

    it('unsubscribes, and only the requester', () => {
        run('+FSX_FILE\r', '21:1/400');
        run('+FSX_FILE\r', '21:1/500');
        assert.deepEqual(run('-fsx_file\r-FSX_INFO\r', '21:1/400').lines, [
            'FSX_FILE: unsubscribed',
            'FSX_INFO: not linked',
        ]);
        assert.deepEqual(rows(), ['file FSX_FILE 21:1/500']);
    });

    it('lets a node leave an area that is no longer offered', () => {
        run('+FSX_FILE\r', '21:1/400');
        config.scannerTossers.ftn_bso.ticAreas.FSX_FILE.fileFix = false;
        assert.deepEqual(run('-fsx_file\r', '21:1/400').lines, [
            'FSX_FILE: unsubscribed',
        ]);
        assert.deepEqual(rows(), []);
    });

    it('lists what is offered and marks what is linked', () => {
        run('+FSX_INFO\r', '21:1/200');
        assert.deepEqual(run('%LIST\r', '21:1/200').lines, [
            'Areas available to you (* = linked):',
            '',
            '  FSX_FILE',
            '* FSX_INFO',
            '* fsx_node',
            '',
            '3 area(s)',
        ]);
        assert.deepEqual(run('%QUERY\r', '21:1/200').lines, [
            'Areas you are linked to:',
            '',
            '  FSX_INFO',
            '  fsx_node',
            '',
            '2 area(s)',
        ]);
    });

    it('never makes the requester somebody who may publish into the area', () => {
        run('+FSX_FILE\r', '21:1/400');
        assert.deepEqual(config.scannerTossers.ftn_bso.ticAreas.FSX_FILE.uplinks, [
            '21:1/100',
        ]);
        assert.equal(
            config.scannerTossers.ftn_bso.ticAreas.FSX_FILE.downlinks,
            undefined
        );
    });

    it('answers %HELP without a word about rescans, and refuses %RESCAN', () => {
        const help = run('%HELP\r').lines.join('\n');
        assert.match(help, /\+AREA/);
        assert.doesNotMatch(help, /RESCAN/);
        assert.deepEqual(run('%RESCAN\r').lines, ['%RESCAN: not supported here']);
    });
});

describe('ftn_bso — requests to the FileFix robot (#752)', function () {
    this.timeout(10000);

    let FtnPacket;
    let root;
    let testDb;
    let systemDb;
    let prevConfig;
    let prevMessageDb;
    let prevSystemDb;
    let prevLog;
    let User;
    let getModule;
    let logged;
    let savedUser;
    let config;

    before(() => {
        root = fs.mkdtempSync(paths.join(os.tmpdir(), 'enigma_filefix_'));
        config = makeConfig(root);
        prevConfig = configModule._pushTestConfig(config);

        const dbModule = require('../core/database.js');
        prevMessageDb = dbModule.dbs.message;
        prevSystemDb = dbModule.dbs.system;
        testDb = new Database(':memory:');
        testDb.pragma('foreign_keys = ON');
        dbModule.initMessageDatabase(testDb);
        dbModule.dbs.message = testDb;
        systemDb = new Database(':memory:');
        links.createTable(systemDb);
        dbModule.dbs.system = systemDb;

        logged = [];
        prevLog = loggerModule.log;
        const collect =
            level =>
            (...a) =>
                logged.push({ level, a });
        loggerModule.log = Object.assign({}, prevLog, {
            trace: () => {},
            debug: () => {},
            info: collect('info'),
            warn: collect('warn'),
            error: collect('error'),
            child: () => loggerModule.log,
        });

        RELOADED.forEach(m => delete require.cache[require.resolve(m)]);
        require('../core/message.js');
        FtnPacket = require('../core/ftn_mail_packet.js');
        ({ getModule } = require('../core/scanner_tossers/ftn_bso.js'));

        //  one local user, the sysop; nobody is called FileFix
        User = require('../core/user.js');
        savedUser = {
            getUserIdAndNameByLookup: User.getUserIdAndNameByLookup,
            getUserName: User.getUserName,
        };
        User.getUserIdAndNameByLookup = (lookup, cb) =>
            'sysop' === String(lookup).toLowerCase()
                ? cb(null, User.RootUserID, 'SysOp')
                : cb(Errors.DoesNotExist(`No user "${lookup}"`));
        User.getUserName = (userId, cb) => cb(null, 'SysOp');
    });

    after(() => {
        Object.assign(User, savedUser);
        configModule._popTestConfig(prevConfig);
        loggerModule.log = prevLog;
        RELOADED.forEach(m => delete require.cache[require.resolve(m)]);
        const dbModule = require('../core/database.js');
        dbModule.dbs.message = prevMessageDb;
        dbModule.dbs.system = prevSystemDb;
        testDb.close();
        systemDb.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    let mod;
    let seq = 0;

    beforeEach(() => {
        logged.length = 0;
        testDb.exec(
            'DELETE FROM message_meta; DELETE FROM message; DELETE FROM message_area_last_scan;'
        );
        systemDb.exec('DELETE FROM ftn_area_subscription;');
        for (const d of [
            'outbound',
            'ftn_in',
            'ftn_secin',
            'reject',
            'temp',
            'imptemp',
            'filebase',
        ]) {
            fs.rmSync(paths.join(root, d), { recursive: true, force: true });
            fs.mkdirSync(paths.join(root, d), { recursive: true });
        }
        config.scannerTossers.ftn_bso = makeConfig(root).scannerTossers.ftn_bso;
        config.messageNetworks = makeConfig(root).messageNetworks;
        mod = new getModule();
        mod.moduleConfig = config.scannerTossers.ftn_bso;
        mod.exportTempDir = paths.join(root, 'temp');
        mod.importTempDir = paths.join(root, 'imptemp');
    });

    function netmail({
        from = NODE,
        to = LOCAL,
        toName = 'FileFix',
        fromName = 'Remote Sysop',
        subject = NODE_PASSWORD,
        text = '+FSX_FILE\r',
    } = {}) {
        ++seq;
        const top =
            `\x01INTL ${addr3D(to)} ${addr3D(from)}\r` +
            `\x01MSGID: ${addr4D(from)} ${(0x3000 + seq).toString(16)}\r`;
        return {
            from,
            to,
            toName,
            fromName,
            subject,
            date: '07 Oct 26  02:30:00',
            body: Buffer.from(
                `${top}${text}--- SomeEditor 1.0\r * Origin: Somewhere (${addr4D(from)})\r`,
                'latin1'
            ),
            attr: Attr.Private | Attr.Local,
        };
    }

    //  FTS-0001 packed message, NUL at the end included
    function packedMessage(m) {
        const head = Buffer.alloc(14);
        head.writeUInt16LE(2, 0);
        head.writeUInt16LE(m.from.node, 2);
        head.writeUInt16LE(m.to.node, 4);
        head.writeUInt16LE(m.from.net, 6);
        head.writeUInt16LE(m.to.net, 8);
        head.writeUInt16LE(m.attr, 10);
        const dateField = Buffer.alloc(20);
        dateField.write(m.date, 'latin1');
        return Buffer.concat([
            head,
            dateField,
            Buffer.from(`${m.toName}\x00${m.fromName}\x00${m.subject}\x00`, 'latin1'),
            m.body,
            Buffer.from([0x00]),
        ]);
    }

    function writePacket(sender, messages) {
        const ph = new FtnPacket.PacketHeader(sender, LOCAL, '2+');
        ph.password = '';
        const packetPath = paths.join(root, `p${++seq}.pkt`);
        fs.writeFileSync(
            packetPath,
            Buffer.concat([
                new FtnPacket.Packet().getPacketHeaderBuffer(ph),
                ...messages.map(packedMessage),
                Buffer.from([0x00, 0x00]),
            ])
        );
        return packetPath;
    }

    function importPacket(packetPath, inboundType = 'secInbound') {
        return new Promise(resolve =>
            mod.importMessagesFromPacketFile(
                packetPath,
                '',
                { inboundType },
                (err, stats) => resolve({ err, stats })
            )
        );
    }

    const lastArg = l => String(l.a[l.a.length - 1]);
    const logLines = (level, re) =>
        logged.filter(l => level === l.level && re.test(lastArg(l)));
    const stored = () =>
        testDb
            .prepare(
                'SELECT message_id, to_user_name, from_user_name, subject, message FROM message ORDER BY message_id;'
            )
            .all();
    const rows = () =>
        links
            .listSubscriptions({}, systemDb)
            .map(s => `${s.kind} ${s.areaTag} ${s.address} ${s.addedBy}`);
    const request = async (options, { inboundType } = {}) => {
        const m = netmail(options);
        return importPacket(writePacket(m.from, [m]), inboundType);
    };

    it('carries out a request to FileFix on the file areas, and answers as FileFix', async () => {
        const { err, stats } = await request({ text: '+FSX_FILE\r%QUERY\r' });

        assert.ok(!err, err && err.message);
        assert.equal(stats.areaFixCount, 1);
        assert.deepEqual(rows(), ['file FSX_FILE 21:1/200 filefix 21:1/200']);

        const reply = stored().find(m => 'FileFix' === m.from_user_name);
        assert.ok(reply, 'an answer from FileFix');
        assert.equal(reply.to_user_name, 'Remote Sysop');
        assert.equal(reply.subject, 'Your FileFix request');
        assert.match(reply.message, /^FSX_FILE: subscribed\r\nAreas you are linked to:/);
        assert.match(reply.message, / {2}FSX_FILE\r\n {2}fsx_node\r\n/);
        assert.equal(logLines('info', /^FileFix request handled$/).length, 1);
    });

    it('tells the sysop, and where to look', async () => {
        await request({ text: '+FSX_FILE\r' });
        const notice = stored().find(m => /^FileFix request from/.test(m.subject));
        assert.ok(notice, 'a notice for the sysop');
        assert.equal(notice.to_user_name, 'SysOp');
        assert.match(notice.message, /21:1\/200 sent a FileFix request/);
        assert.match(notice.message, /subscribed to FSX_FILE/);
        assert.match(notice.message, /oputil fb subs list/);
    });

    it('never stores the request, nor its password anywhere', async () => {
        await request({ text: '+FSX_FILE\r' });
        await request({ subject: 'WrongOne', text: '+FSX_INFO\r' });

        assert.ok(
            stored().every(m => 'filefix' !== String(m.to_user_name).toLowerCase())
        );
        const everything = JSON.stringify([stored(), logged.map(l => l.a)]);
        assert.ok(!everything.includes(NODE_PASSWORD));
        assert.ok(!everything.includes('WrongOne'));
        assert.deepEqual(rows(), ['file FSX_FILE 21:1/200 filefix 21:1/200']);
        assert.equal(
            logLines('warn', /^FileFix request refused: wrong password$/).length,
            1
        );
    });

    it('takes FileMgr and AllFix for the same robot', async () => {
        await request({ toName: 'filemgr', text: '+FSX_FILE\r' });
        await request({ toName: 'ALLFIX', text: '+FSX_INFO\r' });
        assert.deepEqual(
            rows().map(r => r.split(' ').slice(0, 2).join(' ')),
            ['file FSX_FILE', 'file FSX_INFO']
        );
    });

    it('leaves the message areas to AreaFix: the same tag is two areas', async () => {
        await request({ toName: 'AreaFix', text: '+FSX_FILE\r+FSX_INFO\r' });
        assert.deepEqual(rows(), ['echo FSX_FILE 21:1/200 areafix 21:1/200']);

        const reply = stored().find(m => 'AreaFix' === m.from_user_name);
        assert.match(
            reply.message,
            /FSX_FILE: subscribed\r\nFSX_INFO: no such area here/
        );
    });

    it('does not listen to a request from a robot of either kind', async () => {
        await request({ fromName: 'FileFix' });
        await request({ fromName: 'AllFix', toName: 'AreaFix' });
        assert.deepEqual(rows(), []);
        assert.equal(logLines('warn', /request ignored: it is from a robot$/).length, 2);
        assert.deepEqual(stored(), []);
    });

    it('does not listen to a robot that goes by a name of areaFix.fileNames', async () => {
        config.scannerTossers.ftn_bso.areaFix = { fileNames: ['FileFix', 'Raid'] };
        await request({ fromName: 'raid' });
        assert.deepEqual(rows(), []);
        assert.equal(logLines('warn', /request ignored: it is from a robot$/).length, 1);
    });

    it('does not listen to the insecure inbound', async () => {
        await request({}, { inboundType: 'inbound' });
        assert.deepEqual(rows(), []);
        assert.equal(
            logLines('warn', /^FileFix request ignored: it did not arrive/).length,
            1
        );
    });

    it('takes other names when areaFix.fileNames says so, and only those', async () => {
        config.scannerTossers.ftn_bso.areaFix = { fileNames: ['Raid'] };
        await request({ toName: 'raid', text: '+FSX_FILE\r' });
        assert.deepEqual(rows(), ['file FSX_FILE 21:1/200 filefix 21:1/200']);

        //  FileFix is nobody's name now: the user lookup has it
        const { stats } = await request({ toName: 'FileFix', text: '+FSX_INFO\r' });
        assert.equal(stats.areaFixCount, 0);
        assert.equal(rows().length, 1);
    });

    it('is the message areas robot for a name in both lists', async () => {
        config.scannerTossers.ftn_bso.areaFix = {
            names: ['AreaFix', 'AllFix'],
            fileNames: ['FileFix', 'AllFix'],
        };
        await request({ toName: 'AllFix', text: '+FSX_FILE\r' });
        assert.deepEqual(rows(), ['echo FSX_FILE 21:1/200 areafix 21:1/200']);
    });

    it('leaves it to the user that netMail.aliases gives a file robot name to', async () => {
        config.messageNetworks.ftn.netMail = { aliases: { filefix: 'SysOp' } };
        const { err, stats } = await request({
            subject: 'for a human',
            text: '+FSX_FILE\r',
        });
        assert.ok(!err, err && err.message);
        assert.equal(stats.areaFixCount, 0);
        assert.deepEqual(rows(), []);
        assert.ok(!stored().some(m => 'FileFix' === m.from_user_name), 'no answer');
        assert.deepEqual(
            stored().map(m => m.subject),
            ['for a human']
        );

        //  the other names of the robot are still its own
        const other = await request({ toName: 'FileMgr', text: '+FSX_FILE\r' });
        assert.equal(other.stats.areaFixCount, 1);
        assert.deepEqual(rows(), ['file FSX_FILE 21:1/200 filefix 21:1/200']);
    });

    it('leaves mail for FileFix to the user lookup when no node has a password', async () => {
        Object.values(config.scannerTossers.ftn_bso.nodes).forEach(
            n => delete n.areaFixPassword
        );
        const { stats } = await request({ text: '+FSX_FILE\r' });
        assert.equal(stats.areaFixCount, 0);
        assert.deepEqual(rows(), []);
    });

    describe('a file of an area a node subscribed to', () => {
        const TIC = [
            'Area FSX_FILE',
            'File INFOPACK.ZIP',
            'Desc fsxNet infopack',
            'Origin 21:1/100',
            'From 21:1/100',
            'Crc DEADBEEF',
            'Pw UPPASS',
            'Path 21:1/100 1756500001 Fri, 29 Aug 2026 12:00:01 GMT',
            'Seenby 21:1/100',
            'Seenby 21:1/121',
        ];

        function parseTic(lines = TIC) {
            const p = paths.join(root, `IN${seq++}.TIC`);
            fs.writeFileSync(p, lines.join('\r\n'));
            return new Promise((resolve, reject) =>
                TicFileInfo.createFromFile(p, (e, i) => (e ? reject(e) : resolve(i)))
            );
        }

        function localInfo(overrides = {}) {
            const newPath = paths.join(root, 'filebase', 'INFOPACK.ZIP');
            fs.writeFileSync(newPath, 'payload bytes');
            return Object.assign(
                {
                    node: '21:1/100',
                    inboundType: 'secInbound',
                    passwordVerified: true,
                    externalAreaTag: 'FSX_FILE',
                    newPath,
                    wasRenamedOnCollision: false,
                    fileEntry: { meta: { file_crc32: 'deadbeef' } },
                },
                overrides
            );
        }

        const forward = async info => {
            const tic = await parseTic();
            return new Promise(resolve =>
                mod.forwardTicToDownlinks(tic, info, (err, result) =>
                    resolve({ err, result })
                )
            );
        };

        //  the TICs queued in the outbound, as text
        const queuedTics = () => {
            const out = [];
            const walk = d => {
                for (const e of fs.readdirSync(d, { withFileTypes: true })) {
                    const p = paths.join(d, e.name);
                    if (e.isDirectory()) {
                        walk(p);
                    } else if (/\.tic$/i.test(e.name)) {
                        out.push(fs.readFileSync(p, 'utf8'));
                    }
                }
            };
            walk(paths.join(root, 'outbound'));
            return out;
        };

        it('goes to nobody while nobody is linked', async () => {
            const { result } = await forward(localInfo());
            assert.deepEqual(result, { attempted: 0, queued: 0 });
            assert.deepEqual(queuedTics(), []);
        });

        it('is passed on to the node once it has subscribed', async () => {
            await request({ text: '+FSX_FILE\r' });
            const { err, result } = await forward(localInfo());

            assert.ok(!err);
            assert.deepEqual(result, { attempted: 1, queued: 1 });
            const [tic] = queuedTics();
            assert.match(tic, /^To 21:1\/200/m);
            assert.match(tic, /^Pw DOWNPASS/m);
            assert.match(tic, /^Seenby 21:1\/200/m);
        });

        it('is no longer passed on once the node has left', async () => {
            await request({ text: '+FSX_FILE\r' });
            await request({ text: '-FSX_FILE\r' });
            const { result } = await forward(localInfo());
            assert.deepEqual(result, { attempted: 0, queued: 0 });
            assert.deepEqual(queuedTics(), []);
        });

        describe('when the subscriptions cannot be read', () => {
            let realFileLinksOf;

            beforeEach(() => {
                realFileLinksOf = links.fileLinksOf;
                links.fileLinksOf = () => {
                    throw new Error('database is locked');
                };
            });

            afterEach(() => {
                links.fileLinksOf = realFileLinksOf;
            });

            it('holds the file of a passthrough area for the next pass', async () => {
                const { err, result } = await forward(localInfo({ passthrough: true }));
                assert.ok(!err);
                assert.deepEqual(result, { attempted: 1, queued: 0 });
                assert.equal(logLines('warn', /holding this passthrough file/).length, 1);
            });

            it('sends the file of a stored area to the configured downlinks', async () => {
                config.scannerTossers.ftn_bso.ticAreas.FSX_FILE.downlinks = ['21:1/200'];
                const { err, result } = await forward(localInfo());
                assert.ok(!err);
                assert.deepEqual(result, { attempted: 1, queued: 1 });
                assert.equal(
                    logLines('warn', /forwarding to the configured downlinks only/)
                        .length,
                    1
                );
            });
        });
    });

    describe('at startup', () => {
        const subscribe = (areaTag, address) =>
            links.addSubscription(
                {
                    kind: links.Kinds.File,
                    network: 'fsxnet',
                    areaTag,
                    address,
                    addedBy: 'test',
                },
                { db: systemDb, msgDb: null, config }
            );

        it('says how many file area subscriptions the database adds', () => {
            subscribe('FSX_FILE', '21:1/200');
            subscribe('FSX_INFO', '21:1/200');
            mod.logAreaSubscriptionDiagnostics();

            const [line] = logLines('info', /^File area subscriptions in the database/);
            assert.ok(line, 'a line about file areas');
            assert.deepEqual(line.a[0], { subscriptions: 2, areas: 2, nodes: 1 });
            assert.match(lastArg(line), /oputil fb subs list/);
            assert.equal(logLines('info', /^Message area subscriptions/).length, 0);
        });

        it('names the ones whose area is no longer configured', () => {
            subscribe('FSX_GONE', '21:1/200');
            mod.logAreaSubscriptionDiagnostics();
            const [line] = logLines('warn', /^File area subscriptions for areas that/);
            assert.ok(line);
            assert.deepEqual(line.a[0].areas, ['fsxnet:FSX_GONE']);
        });

        it('does not call a passthrough area nobody has joined yet a mistake', () => {
            config.scannerTossers.ftn_bso.ticAreas = {
                FSX_PASS: {
                    passthrough: true,
                    network: 'fsxnet',
                    uplinks: ['21:1/100'],
                    fileFix: true,
                },
                FSX_LOST: { passthrough: true, network: 'fsxnet', fileFix: false },
            };
            mod.logTicForwardingDiagnostics();

            const waiting = logLines('info', /offered by FileFix, and nobody is linked/);
            assert.deepEqual(
                waiting.map(l => l.a[0].ticArea),
                ['FSX_PASS']
            );
            const lost = logLines('warn', /passthrough but names no "downlinks"/);
            assert.deepEqual(
                lost.map(l => l.a[0].ticArea),
                ['FSX_LOST']
            );
        });
    });
});

describe('tic_hatch — a hatch reaches the nodes that subscribed (#752)', () => {
    let systemDb;
    let prevConfig;
    let prevSystemDb;
    let config;

    beforeEach(() => {
        config = makeConfig('/nowhere');
        prevConfig = configModule._pushTestConfig(config);
        const dbModule = require('../core/database.js');
        prevSystemDb = dbModule.dbs.system;
        systemDb = new Database(':memory:');
        links.createTable(systemDb);
        dbModule.dbs.system = systemDb;
    });

    afterEach(() => {
        require('../core/database.js').dbs.system = prevSystemDb;
        systemDb.close();
        configModule._popTestConfig(prevConfig);
    });

    it('has nobody to announce to while the area has no link', () => {
        const { resolveEchoTarget } = require('../core/tic_hatch.js');
        const target = resolveEchoTarget('FSX_FILE');
        assert.match(target.error.message, /no node is subscribed to it/);
    });

    it('announces to a subscriber as to a configured downlink', () => {
        links.addSubscription(
            {
                kind: links.Kinds.File,
                network: 'fsxnet',
                areaTag: 'FSX_FILE',
                address: '21:1/200',
                addedBy: 'test',
            },
            { db: systemDb, msgDb: null, config }
        );
        const { resolveEchoTarget } = require('../core/tic_hatch.js');
        const target = resolveEchoTarget('fsx_file');
        assert.ok(!target.error, target.error && target.error.message);
        assert.deepEqual(target.downlinks, ['21:1/200']);
    });

    it('says so when the subscriptions cannot be read, and announces to nobody', () => {
        config.scannerTossers.ftn_bso.ticAreas.FSX_FILE.downlinks = ['21:1/300'];
        const realFileLinksOf = links.fileLinksOf;
        links.fileLinksOf = () => {
            throw new Error('database is locked');
        };
        try {
            const { resolveEchoTarget } = require('../core/tic_hatch.js');
            const target = resolveEchoTarget('FSX_FILE');
            assert.ok(target.error, 'a hatch to the configured downlinks alone');
            assert.match(
                target.error.message,
                /subscriptions of TIC area "FSX_FILE" could not be read: database is locked/
            );
            assert.equal(target.downlinks, undefined);
        } finally {
            links.fileLinksOf = realFileLinksOf;
        }
    });
});
