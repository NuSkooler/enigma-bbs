/* jslint node: true */
'use strict';

//
//  The AreaFix robot for message areas (#752).
//
//  The first part is core/ftn_areafix.js on its own: reading a request,
//  which node and which areas it listens to, and what the commands do to
//  the subscription table. The second is the tosser: a request in a packet
//  is carried out and answered before any user is looked up for its name,
//  is never stored, and only a node the operator named is listened to.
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

const LOCAL = { zone: 21, net: 1, node: 121, point: 0 };
const HUB = { zone: 21, net: 1, node: 100, point: 0 };
const NODE = { zone: 21, net: 1, node: 200, point: 0 }; //  may send requests
const POINT = { zone: 21, net: 1, node: 121, point: 2 }; //  may send requests
const STRANGER = { zone: 21, net: 1, node: 300, point: 0 }; //  an entry, no password
const OTHER_LOCAL = { zone: 99, net: 1, node: 5, point: 0 }; //  ours, in othernet
const WILD = { zone: 21, net: 5, node: 7, point: 0 }; //  covered by "21:5/*" only
const NODE_PASSWORD = 'FiXpAsS';

const Attr = { Private: 0x0001, Local: 0x0100 };

const RELOADED = [
    '../core/message.js',
    '../core/ftn_mail_packet.js',
    '../core/scanner_tossers/ftn_bso.js',
];

const AREAS = () => ({
    fsx_gen: {
        network: 'fsxnet',
        tag: 'FSX_GEN',
        uplinks: ['21:1/100'],
        relay: true,
        areaFix: true,
    },
    fsx_bbs: {
        network: 'fsxnet',
        tag: 'FSX_BBS',
        uplinks: ['21:1/100', '21:1/200'],
        relay: true,
        areaFix: true,
    },
    //  no link of its own: local posts only, until somebody subscribes
    fsx_local: { network: 'fsxnet', tag: 'FSX_LOCAL', relay: true, areaFix: true },
    //  offered by the network's default
    fsx_net: { network: 'fsxnet', tag: 'FSX_NET', uplinks: ['21:1/100'], relay: true },
    //  not offered: the area says no, or has no relay
    fsx_closed: {
        network: 'fsxnet',
        tag: 'FSX_CLOSED',
        uplinks: ['21:1/100'],
        relay: true,
        areaFix: false,
    },
    fsx_norelay: {
        network: 'fsxnet',
        tag: 'FSX_NORELAY',
        uplinks: ['21:1/100'],
        areaFix: true,
    },
    //  another network's
    oth_gen: {
        network: 'othernet',
        tag: 'OTH_GEN',
        uplinks: ['99:1/1'],
        relay: true,
        areaFix: true,
    },
});

function makeConfig(root) {
    return {
        debug: { assertsEnabled: false },
        menus: { cls: false },
        general: { boardName: 'Test BBS' },
        scannerTossers: {
            ftn_bso: {
                paths: {
                    outbound: paths.join(root, 'outbound'),
                    inbound: paths.join(root, 'ftn_in'),
                    secInbound: paths.join(root, 'ftn_secin'),
                    reject: paths.join(root, 'reject'),
                },
                packetMsgEncoding: 'utf8',
                nodes: {
                    '21:1/100': { packetType: '2+' },
                    '21:1/200': { packetType: '2+', areaFixPassword: NODE_PASSWORD },
                    '21:1/121.2': { packetType: '2+', areaFixPassword: NODE_PASSWORD },
                    '21:1/300': { packetType: '2+' },
                    //  a pattern with a password speaks for nobody
                    '21:5/*': { packetType: '2+', areaFixPassword: NODE_PASSWORD },
                },
                //  a catch-all: an answer must not follow it
                netMail: { routes: { '21:*': { address: '21:1/100' } } },
            },
        },
        messageNetworks: {
            ftn: {
                networks: {
                    fsxnet: { localAddress: '21:1/121', defaultZone: 21, areaFix: true },
                    othernet: { localAddress: '99:1/5', defaultZone: 99 },
                },
                areas: AREAS(),
            },
        },
    };
}

const addr4D = a => `${a.zone}:${a.net}/${a.node}${a.point ? `.${a.point}` : ''}`;
const addr3D = a => `${a.zone}:${a.net}/${a.node}`;

describe('ftn_areafix — reading a request (#752)', () => {
    const parse = (body, options) => areaFix.parseRequest(body, options).commands;
    const brief = commands => commands.map(c => `${c.type}${c.tag ? ` ${c.tag}` : ''}`);

    it('reads adds and removes in the spellings tossers use', () => {
        assert.deepEqual(
            brief(parse('+FSX_GEN\r-FSX_BBS\r%+FSX_NET\r%-FSX_TST\rFSX_BARE\r')),
            [
                'add FSX_GEN',
                'remove FSX_BBS',
                'add FSX_NET',
                'remove FSX_TST',
                'add FSX_BARE',
            ]
        );
    });

    it('reads the questions, whatever their case', () => {
        assert.deepEqual(brief(parse('%LIST\r\n%query\r\n%Help\r\n')), [
            'list',
            'query',
            'help',
        ]);
    });

    it('stops at a line of ---, and passes over what is not a command', () => {
        const body =
            '\x01MSGID: 21:1/200 1234\r' +
            '\r' +
            '+FSX_GEN\r' +
            ' * Origin: Somewhere (21:1/200)\r' +
            'SEEN-BY: 1/100 200\r' +
            '--- SomeEditor 1.0\r' +
            '+FSX_AFTER_THE_TEAR\r';
        assert.deepEqual(brief(parse(body)), ['add FSX_GEN']);
        assert.deepEqual(brief(parse('---\r+FSX_GEN\r')), []);
    });

    it('answers what it knows and does not do as not supported', () => {
        const commands = parse(
            '%FROM 21:1/1\r%PWD x\r%PKTPWD y\r%COMPRESS zip\r%PAUSE\r' +
                '%RESUME\r%UNLINKED\r%AVAIL\r%INFO FSX_GEN\r%NOTE hi\r'
        );
        assert.ok(commands.every(c => 'unsupported' === c.type));
        assert.deepEqual(
            commands.map(c => c.command),
            [
                'from',
                'pwd',
                'pktpwd',
                'compress',
                'pause',
                'resume',
                'unlinked',
                'avail',
                'info',
                'note',
            ]
        );
    });

    it('does not understand wildcards, unknown commands or a tag that is no tag', () => {
        const commands = parse(`+FSX_*\r-FSX_?EN\r%BOGUS\r+\r+${'X'.repeat(61)}\r`);
        assert.ok(commands.every(c => 'unknown' === c.type));
        assert.equal(commands[0].wildcard, true);
        assert.equal(commands[2].wildcard, undefined);
    });

    it('takes one command a line, the first word of it', () => {
        assert.deepEqual(brief(parse('+FSX_GEN and some words\r')), ['add FSX_GEN']);
    });

    it('reads no more than the limit, and says so', () => {
        const body = Array.from({ length: 10 }, (_, i) => `+AREA${i}`).join('\r');
        const { commands, tooMany } = areaFix.parseRequest(body, { maxLines: 3 });
        assert.equal(commands.length, 3);
        assert.equal(tooMany, true);
        assert.equal(areaFix.parseRequest('+A\r+B\r', { maxLines: 3 }).tooMany, false);
    });

    it('keeps control characters out of what it gives back', () => {
        const [command] = parse('%\x1b[2JBOGUS\x07\r');
        assert.ok(!/[\x00-\x1f]/.test(command.raw));
    });

    it('is an empty request when there is nothing to read', () => {
        assert.deepEqual(parse(''), []);
        assert.deepEqual(parse(undefined), []);
    });
});

describe('ftn_areafix — who is listened to, and what is offered (#752)', () => {
    const nodes = makeConfig('/nowhere').scannerTossers.ftn_bso.nodes;

    it('finds the entry written for exactly that address', () => {
        assert.equal(
            areaFix.exactNodeEntry(nodes, '21:1/200').areaFixPassword,
            NODE_PASSWORD
        );
        assert.ok(areaFix.exactNodeEntry(nodes, '21:1/200.0'));
        assert.ok(areaFix.exactNodeEntry(nodes, '21:1/121.2'));
        assert.equal(
            areaFix.exactNodeEntry(nodes, '21:1/121'),
            undefined,
            'not its boss'
        );
        assert.equal(areaFix.exactNodeEntry(nodes, '21:1/999'), undefined);
    });

    it('does not let a pattern speak for the nodes it matches', () => {
        assert.equal(areaFix.exactNodeEntry(nodes, '21:5/7'), undefined);
        assert.equal(areaFix.isInUse({ '21:5/*': { areaFixPassword: 'x' } }), false);
    });

    it('is in use once a node has a password', () => {
        assert.equal(areaFix.isInUse(nodes), true);
        assert.equal(areaFix.isInUse({ '21:1/100': { packetType: '2+' } }), false);
        assert.equal(areaFix.isInUse({ '21:1/100': { areaFixPassword: '  ' } }), false);
        assert.equal(areaFix.isInUse(undefined), false);
    });

    it('compares the password without regard to case, as the first word of the subject', () => {
        const entry = { areaFixPassword: NODE_PASSWORD };
        assert.equal(areaFix.passwordMatches(entry, NODE_PASSWORD), true);
        assert.equal(areaFix.passwordMatches(entry, NODE_PASSWORD.toUpperCase()), true);
        assert.equal(
            areaFix.passwordMatches(entry, `  ${NODE_PASSWORD.toLowerCase()} -q -l`),
            true
        );
        assert.equal(areaFix.passwordMatches(entry, 'wrong'), false);
        //  as long as the password, one letter off
        assert.equal(areaFix.passwordMatches(entry, 'FiXpAsX'), false);
        assert.equal(areaFix.passwordMatches(entry, 'XiXpAsS'), false);
        //  the whole word, not the start of it nor more than it
        assert.equal(areaFix.passwordMatches(entry, NODE_PASSWORD.slice(0, 3)), false);
        assert.equal(areaFix.passwordMatches(entry, `${NODE_PASSWORD}x`), false);
        assert.equal(areaFix.passwordMatches(entry, ''), false);
        assert.equal(areaFix.passwordMatches(entry, `x ${NODE_PASSWORD}`), false);
        assert.equal(
            areaFix.passwordMatches({}, ''),
            false,
            'no password is not an empty one'
        );
        assert.equal(areaFix.passwordMatches({ areaFixPassword: '' }, ''), false);
    });

    it('takes a password HJSON read as a number, and never one with a space', () => {
        //  areaFixPassword: 12345, unquoted
        assert.equal(areaFix.passwordMatches({ areaFixPassword: 12345 }, '12345'), true);
        assert.equal(areaFix.passwordMatches({ areaFixPassword: 12345 }, '1234'), false);
        assert.equal(areaFix.isInUse({ '21:1/200': { areaFixPassword: 12345 } }), true);
        assert.equal(areaFix.isInUse({ '21:1/200': { areaFixPassword: true } }), false);
        //  only the first word of the subject is read
        assert.equal(
            areaFix.passwordMatches({ areaFixPassword: 'two words' }, 'two words'),
            false
        );
    });

    it('offers the areas of the network that opt in and have relay on', () => {
        const config = makeConfig('/nowhere');
        assert.deepEqual(
            areaFix.offeredAreas(config, 'fsxnet').map(a => a.tag),
            ['FSX_BBS', 'FSX_GEN', 'FSX_LOCAL', 'FSX_NET']
        );
        //  without the network's default, only the areas that say so
        delete config.messageNetworks.ftn.networks.fsxnet.areaFix;
        assert.deepEqual(
            areaFix.offeredAreas(config, 'FsxNet').map(a => a.tag),
            ['FSX_BBS', 'FSX_GEN', 'FSX_LOCAL']
        );
        assert.deepEqual(
            areaFix.offeredAreas(config, 'othernet').map(a => a.tag),
            ['OTH_GEN']
        );
        assert.deepEqual(areaFix.offeredAreas(config, 'nonet'), []);
        assert.deepEqual(areaFix.offeredAreas({}, 'fsxnet'), []);
    });

    it('knows the names a request is addressed to', () => {
        assert.equal(areaFix.isRobotName('AreaFix'), true);
        assert.equal(areaFix.isRobotName(' areamgr '), true);
        assert.equal(
            areaFix.isRobotName('FileFix'),
            false,
            'file areas are not its business'
        );
        assert.equal(areaFix.isRobotName('Robot', ['ROBOT']), true);
        assert.equal(areaFix.isRobotName(undefined), false);
    });

    it('splits a long answer over several messages', () => {
        const lines = Array.from({ length: 7 }, (_, i) => `line ${i}`);
        assert.deepEqual(areaFix.splitReply(lines, 10), [lines.join('\r\n')]);
        const parts = areaFix.splitReply(lines, 3);
        assert.equal(parts.length, 3);
        assert.match(parts[0], /^\(part 1 of 3\)\r\n\r\nline 0\r\nline 1\r\nline 2$/);
        assert.match(parts[2], /^\(part 3 of 3\)\r\n\r\nline 6$/);
    });
});

describe('ftn_areafix — carrying a request out (#752)', () => {
    let systemDb;
    let msgDb;
    let config;

    beforeEach(() => {
        systemDb = new Database(':memory:');
        links.createTable(systemDb);
        msgDb = new Database(':memory:');
        require('../core/database.js').initMessageDatabase(msgDb);
        config = makeConfig('/nowhere');
    });

    afterEach(() => {
        systemDb.close();
        msgDb.close();
    });

    const run = (body, address = '21:1/300') => {
        const { commands, tooMany } = areaFix.parseRequest(body);
        return areaFix.processRequest(
            {
                config,
                networkName: 'fsxnet',
                address,
                commands,
                tooMany,
                addedBy: 'test',
            },
            { db: systemDb, msgDb }
        );
    };
    const subscribed = () =>
        links.listSubscriptions({}, systemDb).map(s => `${s.areaTag} ${s.address}`);

    it('subscribes the requester, and only the requester', () => {
        const result = run('+FSX_GEN\r+fsx_net\r');
        assert.deepEqual(result.lines, ['FSX_GEN: subscribed', 'FSX_NET: subscribed']);
        assert.deepEqual(result.added, ['FSX_GEN', 'FSX_NET']);
        assert.equal(result.refused, 0);
        assert.deepEqual(subscribed(), ['FSX_GEN 21:1/300', 'FSX_NET 21:1/300']);
        assert.equal(links.listSubscriptions({}, systemDb)[0].addedBy, 'test');
    });

    it('says so when the node is linked already, by the table or by the sysop', () => {
        run('+FSX_GEN\r');
        assert.deepEqual(run('+FSX_GEN\r').lines, ['FSX_GEN: already linked']);
        const result = run('+FSX_BBS\r', '21:1/200');
        assert.deepEqual(result.lines, ['FSX_BBS: already linked']);
        assert.deepEqual(result.added, []);
        assert.deepEqual(subscribed(), ['FSX_GEN 21:1/300']);
    });

    it('gives an area it does not offer the answer of one that does not exist', () => {
        const result = run('+FSX_CLOSED\r+FSX_NORELAY\r+OTH_GEN\r+NO_SUCH\r');
        assert.deepEqual(result.lines, [
            'FSX_CLOSED: no such area here',
            'FSX_NORELAY: no such area here',
            'OTH_GEN: no such area here',
            'NO_SUCH: no such area here',
        ]);
        assert.equal(result.refused, 4);
        assert.deepEqual(subscribed(), []);
    });

    it('unsubscribes, and says when there was nothing to remove', () => {
        run('+FSX_GEN\r');
        const result = run('-FSX_GEN\r-FSX_NET\r');
        assert.deepEqual(result.lines, ['FSX_GEN: unsubscribed', 'FSX_NET: not linked']);
        assert.deepEqual(result.removed, ['FSX_GEN']);
        assert.deepEqual(subscribed(), []);
    });

    it("does not remove a link the sysop wrote, nor another node's subscription", () => {
        run('+FSX_GEN\r', '21:1/300');
        const result = run('-FSX_BBS\r-FSX_GEN\r', '21:1/200');
        assert.deepEqual(result.lines, [
            'FSX_BBS: linked by the sysop, cannot be changed here',
            'FSX_GEN: not linked',
        ]);
        assert.deepEqual(subscribed(), ['FSX_GEN 21:1/300']);
        assert.deepEqual(
            config.messageNetworks.ftn.areas.fsx_bbs.uplinks,
            ['21:1/100', '21:1/200'],
            'the configuration is never written'
        );
    });

    it('lets a node leave an area that is no longer offered', () => {
        run('+FSX_GEN\r');
        config.messageNetworks.ftn.areas.fsx_gen.areaFix = false;
        assert.deepEqual(run('-FSX_GEN\r').lines, ['FSX_GEN: unsubscribed']);
        assert.deepEqual(subscribed(), []);
    });

    it('lets it leave such an area whatever the case of the tag', () => {
        run('+FSX_GEN\r');
        config.messageNetworks.ftn.areas.fsx_gen.areaFix = false;
        const r = run('-fsx_gen\r');
        assert.deepEqual(r.lines, ['FSX_GEN: unsubscribed']);
        assert.deepEqual(r.removed, ['FSX_GEN']);
        assert.deepEqual(subscribed(), []);
    });

    it('answers a question once, however often it is asked', () => {
        const once = run('%LIST\r%QUERY\r%HELP\r');
        const often = run('%LIST\r%list\r%QUERY\r%HELP\r%LIST\r%QUERY\r%HELP\r');
        assert.deepEqual(often.lines, once.lines);
        assert.equal(often.lines.filter(l => /^Areas available/.test(l)).length, 1);

        //  what is between two of them is still carried out
        const mixed = run('%QUERY\r+FSX_GEN\r%QUERY\r');
        assert.deepEqual(mixed.added, ['FSX_GEN']);
        assert.equal(mixed.lines.filter(l => /^Areas you are linked/.test(l)).length, 1);
    });

    it('lists what is offered and marks what is linked', () => {
        run('+FSX_NET\r', '21:1/200');
        const result = run('%LIST\r', '21:1/200');
        assert.deepEqual(result.lines, [
            'Areas available to you (* = linked):',
            '',
            '* FSX_BBS',
            '  FSX_GEN',
            '  FSX_LOCAL',
            '* FSX_NET',
            '',
            '4 area(s)',
        ]);
    });

    it('answers a query with the areas the node is linked to', () => {
        run('+FSX_NET\r', '21:1/200');
        assert.deepEqual(run('%QUERY\r', '21:1/200').lines, [
            'Areas you are linked to:',
            '',
            '  FSX_BBS',
            '  FSX_NET',
            '',
            '2 area(s)',
        ]);
    });

    it('says what it does not do, and what it did not understand', () => {
        const result = run('%RESCAN FSX_BBS\r%FROM 21:1/1\r+FSX_*\r%BOGUS\r');
        assert.deepEqual(result.lines, [
            //  the node is not linked to it
            'FSX_BBS: not linked, so nothing to send again',
            '%FROM: not supported here',
            '+FSX_*: wildcards are not supported',
            '%BOGUS: not understood',
        ]);
        assert.equal(result.refused, 4);
        assert.deepEqual(subscribed(), []);
    });

    it('answers an empty request with the help', () => {
        const result = run('--- tear\r');
        assert.equal(result.lines[0], 'The request held no commands.');
        assert.ok(result.lines.some(l => /%LIST/.test(l)));
        assert.deepEqual(run('%HELP\r').lines.filter(l => /%QUERY/.test(l)).length, 1);
    });

    it('says when the rest of a request was not read', () => {
        const { commands } = areaFix.parseRequest('+FSX_GEN\r');
        const result = areaFix.processRequest(
            {
                config,
                networkName: 'fsxnet',
                address: '21:1/300',
                commands,
                tooMany: true,
            },
            { db: systemDb, msgDb }
        );
        assert.match(result.lines[1], /too many lines/);
    });

    describe('the first subscriber of an area nobody is linked to', () => {
        const post = areaTag =>
            msgDb
                .prepare(
                    `INSERT INTO message (area_tag, message_uuid, reply_to_message_id,
                        to_user_name, from_user_name, subject, message, modified_timestamp)
                    VALUES (?, ?, 0, 'All', 'SysOp', 's', 'm', '2026-12-01T00:00:00Z');`
                )
                .run(areaTag, `${areaTag}-${Math.random()}`).lastInsertRowid;
        const exportMark = areaTag => {
            const row = msgDb
                .prepare(
                    `SELECT message_id FROM message_area_last_scan
                    WHERE scan_toss = 'ftn_bso' AND area_tag = ?;`
                )
                .get(areaTag);
            return row ? row.message_id : undefined;
        };

        it('starts from current mail, not from the local history', () => {
            post('fsx_local');
            const last = post('fsx_local');
            assert.equal(exportMark('fsx_local'), undefined, 'never scanned: no link');

            run('+FSX_LOCAL\r');

            assert.equal(exportMark('fsx_local'), last);
        });

        it('leaves the watermark alone when the area already has a link', () => {
            post('fsx_gen');
            run('+FSX_GEN\r');
            assert.equal(
                exportMark('fsx_gen'),
                undefined,
                'the uplink is owed that mail'
            );
        });

        it('leaves it alone for a second subscriber, who joins a live area', () => {
            post('fsx_local');
            run('+FSX_LOCAL\r', '21:1/300');
            const mark = exportMark('fsx_local');
            post('fsx_local');
            run('+FSX_LOCAL\r', '21:1/200');
            assert.equal(
                exportMark('fsx_local'),
                mark,
                'the first subscriber is owed it'
            );
        });

        it('starts again from current mail when the last one left and another comes', () => {
            run('+FSX_LOCAL\r', '21:1/300');
            run('-FSX_LOCAL\r', '21:1/300');
            const last = post('fsx_local');
            run('+FSX_LOCAL\r', '21:1/200');
            assert.equal(exportMark('fsx_local'), last);
        });
    });
});

describe('ftn_bso — requests to the AreaFix robot (#752)', function () {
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
        root = fs.mkdtempSync(paths.join(os.tmpdir(), 'enigma_areafix_'));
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

        //  one local user, the sysop; nobody is called AreaFix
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
        ]) {
            fs.rmSync(paths.join(root, d), { recursive: true, force: true });
            fs.mkdirSync(paths.join(root, d), { recursive: true });
        }
        //  the configuration as it was: a test may have changed it, or
        //  added a key (areaFix, maxMessageLength) the fresh one has not
        config.scannerTossers.ftn_bso = makeConfig(root).scannerTossers.ftn_bso;
        config.messageNetworks = makeConfig(root).messageNetworks;
        mod = new getModule();
        mod.moduleConfig = config.scannerTossers.ftn_bso;
        mod.exportTempDir = paths.join(root, 'temp');
        mod.importTempDir = paths.join(root, 'imptemp');
    });

    //  A request from |from|, or any NetMail for this system
    function netmail({
        from = NODE,
        to = LOCAL,
        toName = 'AreaFix',
        fromName = 'Remote Sysop',
        subject = NODE_PASSWORD,
        text = '+FSX_GEN\r',
    } = {}) {
        ++seq;
        let top = `\x01INTL ${addr3D(to)} ${addr3D(from)}\r`;
        if (from.point) {
            top += `\x01FMPT ${from.point}\r`;
        }
        top += `\x01MSGID: ${addr4D(from)} ${(0x2000 + seq).toString(16)}\r`;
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

    //  A packet from |sender| to this system holding |messages|
    function writePacket(sender, messages, password = '', dir = root) {
        const ph = new FtnPacket.PacketHeader(sender, LOCAL, '2+');
        ph.password = password;
        const packetPath = paths.join(dir, `p${++seq}.pkt`);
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

    //  resolves to { err, stats }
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

    function filesUnder(dir) {
        const out = [];
        const walk = d => {
            for (const e of fs.readdirSync(d, { withFileTypes: true })) {
                const p = paths.join(d, e.name);
                if (e.isDirectory()) {
                    walk(p);
                } else {
                    out.push(p);
                }
            }
        };
        walk(dir);
        return out;
    }

    const lastArg = l => String(l.a[l.a.length - 1]);
    const warnings = re => logged.filter(l => 'warn' === l.level && re.test(lastArg(l)));
    const stored = () =>
        testDb
            .prepare(
                'SELECT message_id, to_user_name, from_user_name, subject, message FROM message ORDER BY message_id;'
            )
            .all();
    const replies = () => stored().filter(m => 'AreaFix' === m.from_user_name);
    const notices = () => stored().filter(m => /^AreaFix request from/.test(m.subject));
    const metaOf = (messageId, name) => {
        const row = testDb
            .prepare(
                `SELECT meta_value FROM message_meta
                WHERE message_id = ? AND meta_category = 'System' AND meta_name = ?;`
            )
            .get(messageId, name);
        return row ? row.meta_value : undefined;
    };
    const subscribed = () =>
        links.listSubscriptions({}, systemDb).map(s => `${s.areaTag} ${s.address}`);
    const request = async (options, { sender, inboundType } = {}) => {
        const m = netmail(options);
        return importPacket(writePacket(sender || m.from, [m]), inboundType);
    };

    it('carries out a request and answers the node that sent it', async () => {
        const { err, stats } = await request({ text: '+FSX_GEN\r%QUERY\r' });

        assert.ok(!err, err && err.message);
        assert.equal(stats.areaFixCount, 1);
        assert.deepEqual(subscribed(), ['FSX_GEN 21:1/200']);

        const [reply] = replies();
        assert.equal(reply.to_user_name, 'Remote Sysop');
        assert.match(reply.message, /^FSX_GEN: subscribed\r\nAreas you are linked to:/);
        assert.match(reply.message, / {2}FSX_BBS\r\n {2}FSX_GEN\r\n/);
        assert.equal(metaOf(reply.message_id, 'remote_to_user'), '21:1/200');
        assert.equal(metaOf(reply.message_id, 'external_flavor'), 'ftn');
        assert.equal(metaOf(reply.message_id, 'ftn_netmail_direct'), '1');
    });

    it('never stores the request, nor its password anywhere', async () => {
        await request({ text: '+FSX_GEN\r' });
        await request({ subject: 'WrongOne', text: '+FSX_NET\r' });

        assert.ok(
            stored().every(m => 'areafix' !== String(m.to_user_name).toLowerCase()),
            'no message to the robot is in the base'
        );
        const everything = JSON.stringify([stored(), logged.map(l => l.a)]);
        assert.ok(!everything.includes(NODE_PASSWORD));
        assert.ok(!everything.includes('WrongOne'));
    });

    it('tells the sysop what changed, and not about a question', async () => {
        await request({ text: '+FSX_GEN\r-FSX_NET\r+FSX_NET\r-FSX_NET\r' });
        const [notice] = notices();
        assert.equal(notice.to_user_name, 'SysOp');
        assert.match(notice.message, /21:1\/200 sent an AreaFix request/);
        assert.match(
            notice.message,
            / {2}subscribed to FSX_GEN\r\n {2}subscribed to FSX_NET\r\n {2}unsubscribed from FSX_NET/
        );
        assert.equal(
            metaOf(notice.message_id, 'local_to_user_id'),
            String(User.RootUserID)
        );

        testDb.exec('DELETE FROM message_meta; DELETE FROM message;');
        await request({ text: '%LIST\r%HELP\r' });
        assert.deepEqual(notices(), []);
        assert.equal(replies().length, 1);
    });

    it('answers a wrong password without it, changes nothing, and tells the sysop', async () => {
        const { stats } = await request({ subject: 'Guess', text: '+FSX_GEN\r' });

        assert.equal(stats.areaFixCount, 1);
        assert.deepEqual(subscribed(), []);
        assert.equal(
            replies()[0].message,
            'Your request was refused: wrong password.\r\n'
        );
        assert.match(notices()[0].message, /refused: wrong password/);
        assert.equal(warnings(/AreaFix request refused: wrong password/).length, 1);
    });

    it('refuses a wrong password as long as the right one', async () => {
        await request({ subject: 'FiXpAsX' });
        assert.deepEqual(subscribed(), []);
        assert.equal(
            replies()[0].message,
            'Your request was refused: wrong password.\r\n'
        );
    });

    it('takes the password in any case', async () => {
        await request({ subject: NODE_PASSWORD.toUpperCase() });
        assert.deepEqual(subscribed(), ['FSX_GEN 21:1/200']);
    });

    it('takes requests from a point of ours too', async () => {
        await request({ from: POINT, text: '+FSX_NET\r' });
        assert.deepEqual(subscribed(), ['FSX_NET 21:1/121.2']);
        assert.equal(metaOf(replies()[0].message_id, 'remote_to_user'), '21:1/121.2');
    });

    describe('a request that is not listened to', () => {
        const ignored = async (options, how, reason) => {
            const { err, stats } = await request(options, how);
            assert.ok(!err, err && err.message);
            assert.equal(stats.areaFixCount, 1, 'taken off the packet all the same');
            assert.deepEqual(subscribed(), []);
            assert.deepEqual(stored(), [], 'no answer, no notice, nothing stored');
            assert.equal(warnings(reason).length, 1);
        };

        it('from the insecure inbound', () =>
            ignored(
                {},
                { inboundType: 'inbound' },
                /did not arrive in a password-protected session/
            ));

        it('carried by another node than the one it says it is from', () =>
            ignored({}, { sender: HUB }, /not sent by the node it says it is from/));

        it('from a node without a password of its own', () =>
            ignored({ from: STRANGER }, {}, /no areaFixPassword in an entry of its own/));

        it('from a node that only a pattern with a password covers', () =>
            ignored({ from: WILD }, {}, /no areaFixPassword in an entry of its own/));

        //  21:1/200, an fsxNet node, writes to our address in the other
        //  network and asks for an area of it
        it("from a node of one network, to our address in another's", () =>
            ignored(
                { to: OTHER_LOCAL, text: '+OTH_GEN\r' },
                {},
                /not of the network it wrote to/
            ));

        it('from a node whose entry names another network than the one it wrote to', async () => {
            mod.moduleConfig.nodes['21:1/200'].network = 'othernet';
            await ignored({}, {}, /not of the network it wrote to/);
        });

        //  an answer to a robot would be answered in turn, without end
        it('from a robot, whatever its subject', async () => {
            await ignored({ fromName: 'AreaFix', subject: 'Guess' }, {}, /from a robot/);
            logged.length = 0;
            await ignored({ fromName: 'filefix' }, {}, /from a robot/);
        });

        it('from one of the names in areaFix.names', async () => {
            mod.moduleConfig.areaFix = { names: ['Conference Manager'] };
            await ignored(
                { toName: 'Conference Manager', fromName: 'conference manager' },
                {},
                /from a robot/
            );
        });
    });

    it("goes by the network of the node's entry before its zone", async () => {
        mod.moduleConfig.nodes['21:1/200'].network = 'othernet';
        await request({ to: OTHER_LOCAL, text: '+OTH_GEN\r+FSX_GEN\r' });
        assert.deepEqual(subscribed(), ['OTH_GEN 21:1/200']);
        assert.match(replies()[0].message, /FSX_GEN: no such area here/);
    });

    it('stores every answer and every notice, the same text in the same second too', async () => {
        //  five refused requests in one packet: the same answer and the
        //  same notice five times, within the second
        const wrong = [1, 2, 3, 4, 5].map(() => netmail({ subject: 'Guess' }));
        const { err, stats } = await importPacket(writePacket(NODE, wrong));

        assert.ok(!err, err && err.message);
        assert.equal(stats.areaFixCount, 5);
        assert.equal(replies().length, 5);
        assert.equal(notices().length, 5);
        assert.deepEqual(warnings(/Failed to (queue|notify)/), []);

        //  and two nodes asking the same thing
        testDb.exec('DELETE FROM message_meta; DELETE FROM message;');
        await request({ text: '%HELP\r' });
        await request({ from: POINT, text: '%HELP\r' });
        assert.deepEqual(
            replies().map(m => metaOf(m.message_id, 'remote_to_user')),
            ['21:1/200', '21:1/121.2']
        );
    });

    it('answers a repeated %LIST once', async () => {
        await request({ text: '%LIST\r'.repeat(50) });
        assert.equal(replies().length, 1);
        assert.equal(replies()[0].message.match(/Areas available/g).length, 1);
    });

    it('keeps the subject out of the log when the robot has a name of its own', async () => {
        mod.moduleConfig.areaFix = { names: ['Conference Manager'] };
        mod.moduleConfig.maxMessageLength = 16384;
        const { stats } = await request({
            toName: 'Conference Manager',
            text: '+FSX_GEN\r'.repeat(3000),
        });

        assert.equal(stats.tooLongCount, 1);
        assert.deepEqual(subscribed(), []);
        assert.equal(warnings(/too long|maxMessageLength|skipped/i).length, 1);
        assert.ok(!JSON.stringify(logged.map(l => l.a)).includes(NODE_PASSWORD));
    });

    //  a custom name may also be a netMail.aliases alias of a user: the
    //  same request arriving twice is then a duplicate NetMail, and its
    //  subject the password
    it('keeps the subject of a duplicate NetMail out of the log', async () => {
        const m = netmail({ toName: 'SysOp', subject: 'Secret Subject', text: 'hi\r' });
        await importPacket(writePacket(NODE, [m]));
        const { err, stats } = await importPacket(writePacket(NODE, [m]));

        assert.ok(!err, err && err.message);
        assert.equal(stats.areaDuplicates.private_mail, 1);
        const dupes = logged.filter(l => /Skipping duplicate message/.test(lastArg(l)));
        assert.equal(dupes.length, 1);
        assert.ok(!JSON.stringify(logged.map(l => l.a)).includes('Secret Subject'));
    });

    it('takes requests from the insecure inbound when secureInOnly is off', async () => {
        mod.moduleConfig.areaFix = { secureInOnly: false };
        await request({}, { inboundType: 'inbound' });
        assert.deepEqual(subscribed(), ['FSX_GEN 21:1/200']);
    });

    it('goes on with the rest of the packet', async () => {
        const first = netmail({ toName: 'SysOp', subject: 'first', text: 'hello\r' });
        const fix = netmail({ text: '+FSX_GEN\r' });
        const last = netmail({ toName: 'SysOp', subject: 'last', text: 'bye\r' });

        const { err, stats } = await importPacket(writePacket(NODE, [first, fix, last]));

        assert.ok(!err, err && err.message);
        assert.deepEqual(stats.areaFail, {});
        assert.equal(stats.areaSuccess.private_mail, 2);
        assert.deepEqual(
            stored()
                .filter(m => 'Remote Sysop' === m.from_user_name)
                .map(m => m.subject),
            ['first', 'last']
        );
        assert.deepEqual(subscribed(), ['FSX_GEN 21:1/200']);
    });

    it('reads no more commands than areaFix.maxRequestLines', async () => {
        mod.moduleConfig.areaFix = { maxRequestLines: 1 };
        await request({ text: '+FSX_GEN\r+FSX_NET\r' });
        assert.deepEqual(subscribed(), ['FSX_GEN 21:1/200']);
        assert.match(replies()[0].message, /too many lines/);
    });

    describe("when the robot is not in use, or the name is somebody else's", () => {
        it('leaves mail for AreaFix to the user lookup when no node has a password', async () => {
            Object.values(mod.moduleConfig.nodes).forEach(n => delete n.areaFixPassword);
            const { stats } = await request({});
            assert.equal(stats.areaFixCount, 0);
            assert.deepEqual(subscribed(), []);
            assert.deepEqual(replies(), []);
        });

        it('leaves it to the user that netMail.aliases gives the name to', async () => {
            config.messageNetworks.ftn.netMail = { aliases: { areafix: 'SysOp' } };
            const { err, stats } = await request({
                subject: 'for a human',
                text: '+FSX_GEN\r',
            });
            assert.ok(!err, err && err.message);
            assert.equal(stats.areaFixCount, 0);
            assert.deepEqual(subscribed(), []);
            assert.equal(stored().length, 1);
            assert.equal(stored()[0].subject, 'for a human');
        });

        it('leaves it to the user an alias of the name to itself gives it to', async () => {
            config.messageNetworks.ftn.netMail = { aliases: { areafix: 'areafix' } };
            const { err, stats } = await request({ text: '+FSX_GEN\r' });
            assert.ok(!err, err && err.message);
            assert.equal(stats.areaFixCount, 0);
            assert.deepEqual(subscribed(), []);
            assert.deepEqual(replies(), []);
        });

        it('takes other names when areaFix.names says so', async () => {
            mod.moduleConfig.areaFix = { names: ['Conference Manager'] };
            await request({ toName: 'conference manager' });
            assert.deepEqual(subscribed(), ['FSX_GEN 21:1/200']);
            const { stats } = await request({ toName: 'AreaFix', text: '+FSX_NET\r' });
            assert.equal(stats.areaFixCount, 0);
        });
    });

    it('sends the answer to the node itself, not where a catch-all route goes', async () => {
        await request({ text: '%LIST\r' });
        const [reply] = replies();
        const uuid = testDb
            .prepare('SELECT message_uuid FROM message WHERE message_id = ?;')
            .get(reply.message_id).message_uuid;

        await new Promise((resolve, reject) =>
            mod.exportNetMailMessagesToUplinks([uuid], err =>
                err ? reject(err) : resolve()
            )
        );

        const out = filesUnder(paths.join(root, 'outbound')).map(f => paths.basename(f));
        //  21:1/200 is net 0001, node 00c8; the hub would be 00010064
        assert.ok(
            out.some(f => /^000100c8\./i.test(f)),
            out.join(' ')
        );
        assert.ok(!out.some(f => /^00010064\./i.test(f)), out.join(' '));
    });

    it('splits a long list over several answers', async () => {
        for (let i = 0; i < 400; i++) {
            config.messageNetworks.ftn.areas[`big_${i}`] = {
                network: 'fsxnet',
                tag: `BIG_${String(i).padStart(3, '0')}`,
                uplinks: ['21:1/100'],
                relay: true,
            };
        }
        await request({ text: '%LIST\r' });
        const parts = replies();
        assert.equal(parts.length, 3);
        assert.match(parts[0].message, /^\(part 1 of 3\)/);
        assert.match(parts[2].message, /404 area\(s\)\r\n$/);
    });
});

describe('ftn_areafix — areaFix.names in the configuration (#752)', function () {
    this.timeout(10000);

    let saved;
    let tempDir;

    before(() => {
        //  Config.create() rebinds these module-level exports
        saved = {
            get: configModule.get,
            reload: configModule.reload,
            getUserConfig: configModule.getUserConfig,
        };
        tempDir = fs.mkdtempSync(paths.join(os.tmpdir(), 'enigma_areafix_names_'));
    });

    after(() => {
        Object.assign(configModule, saved);
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    let loads = 0;
    const load = hjsonText =>
        new Promise((resolve, reject) => {
            const configPath = paths.join(tempDir, `config${++loads}.hjson`);
            fs.writeFileSync(configPath, hjsonText);
            configModule.Config.create(
                configPath,
                { hotReload: false, reportValidation: false },
                err => (err ? reject(err) : resolve(configModule.get()))
            );
        });

    it('has the two usual names by default', async () => {
        const config = await load('{ general: { boardName: "Test" } }');
        assert.deepEqual(config.scannerTossers.ftn_bso.areaFix.names, [
            'AreaFix',
            'AreaMgr',
        ]);
    });

    it('replaces them with the names written, and does not add to them', async () => {
        const config = await load(
            `{
                general: { boardName: "Test" }
                scannerTossers: { ftn_bso: { areaFix: { names: [ "Conference Manager" ] } } }
            }`
        );
        assert.deepEqual(config.scannerTossers.ftn_bso.areaFix.names, [
            'Conference Manager',
        ]);
        assert.equal(
            areaFix.isRobotName('AreaFix', config.scannerTossers.ftn_bso.areaFix.names),
            false
        );
    });
});
