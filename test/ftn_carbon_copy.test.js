'use strict';

//
//  Carbon copy of NetMail (#1483).
//
//  First what core/ftn_carbon_copy.js says on its own: reading the rules,
//  which mail gets no copy, re-addressing a packed message. Then the tosser:
//  packets go through the real import into an in-memory message base and a
//  temporary outbound, and what is checked is what the other system would
//  get, byte for byte.
//

const { strict: assert } = require('assert');
const fs = require('fs');
const os = require('os');
const paths = require('path');
const Database = require('better-sqlite3');

const configModule = require('../core/config.js');
const loggerModule = require('../core/logger.js');
const { Errors } = require('../core/enig_error.js');
const Address = require('../core/ftn_address.js');
const carbonCopy = require('../core/ftn_carbon_copy.js');

const LOCAL = { zone: 21, net: 1, node: 121, point: 0 };
const LOCAL_OTHER = { zone: 99, net: 1, node: 5, point: 0 };
const HUB = { zone: 21, net: 1, node: 100, point: 0 };
const HUB_OTHER = { zone: 99, net: 1, node: 1, point: 0 };
const POINT = { zone: 21, net: 1, node: 121, point: 1 }; //  routeNetMail: true
const POINT_PLAIN = { zone: 21, net: 1, node: 121, point: 3 }; //  an entry, no routeNetMail
const POINT_UNKNOWN = { zone: 21, net: 1, node: 121, point: 9 }; //  no entry
const POINT_OTHER = { zone: 99, net: 1, node: 5, point: 1 };
const DOWNLINK_POINT = { zone: 21, net: 5, node: 10, point: 2 }; //  of a downlink with routeNetMail
const DOWNLINK = { zone: 21, net: 5, node: 10, point: 0 };
const ELSEWHERE = { zone: 21, net: 4, node: 106, point: 0 };
const ELSEWHERE_2 = { zone: 21, net: 4, node: 107, point: 0 };
const ELSEWHERE_OTHER = { zone: 99, net: 3, node: 30, point: 0 };
const HUB_PASSWORD = 'SeCrEt';

const Attr = {
    Private: 0x0001,
    Crash: 0x0002,
    Received: 0x0004,
    InTransit: 0x0020,
    Local: 0x0100,
};

const PACKET_HEADER_SIZE = 58;

const RELOADED = [
    '../core/message.js',
    '../core/ftn_mail_packet.js',
    '../core/scanner_tossers/ftn_bso.js',
];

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
                    '21:1/100': { packetType: '2+', packetPassword: HUB_PASSWORD },
                    '21:1/121.1': { packetType: '2+', routeNetMail: true },
                    '21:1/121.3': { packetType: '2+' },
                    '21:5/*': { packetType: '2+', routeNetMail: true },
                    '99:1/1': { packetType: '2+' },
                    '99:1/5.1': { packetType: '2+', routeNetMail: true },
                },
                netMail: {
                    routes: {
                        '21:*': { address: '21:1/100' },
                        '99:*': { address: '99:1/1' },
                    },
                },
            },
        },
        messageNetworks: {
            ftn: {
                networks: {
                    fsxnet: { localAddress: '21:1/121', defaultZone: 21 },
                    othernet: { localAddress: '99:1/5', defaultZone: 99 },
                },
                areas: {},
                netMail: {
                    aliases: { postmaster: 'SysOp' },
                },
            },
        },
    };
}

const addr4D = a => `${a.zone}:${a.net}/${a.node}${a.point ? `.${a.point}` : ''}`;
const addr3D = a => `${a.zone}:${a.net}/${a.node}`;
const A = s => Address.fromString(s);

//  a packed message with |text| after a header for 21:1/121 from 21:4/106
function packedWith(text, { destNode = 121, destNet = 1 } = {}) {
    const head = Buffer.alloc(14);
    head.writeUInt16LE(2, 0);
    head.writeUInt16LE(106, 2);
    head.writeUInt16LE(destNode, 4);
    head.writeUInt16LE(4, 6);
    head.writeUInt16LE(destNet, 8);
    head.writeUInt16LE(Attr.Private, 10);
    const dateField = Buffer.alloc(20);
    dateField.write('07 Oct 26  02:30:00', 'latin1');
    return Buffer.concat([
        head,
        dateField,
        Buffer.from('SysOp\x00Writer\x00a subject\x00', 'latin1'),
        Buffer.isBuffer(text) ? text : Buffer.from(text, 'latin1'),
    ]);
}

describe('ftn_carbon_copy — the rules and the re-addressing', () => {
    describe('reading the rules', () => {
        it('has no rules when there is nothing, and none by default', () => {
            assert.deepEqual(carbonCopy.readRules(undefined), {
                rules: [],
                problems: [],
            });
            assert.deepEqual(carbonCopy.readRules(null), { rules: [], problems: [] });
            assert.deepEqual(carbonCopy.readRules([]), { rules: [], problems: [] });
        });

        it('reads a rule: names in lower case, the address parsed', () => {
            const { rules, problems } = carbonCopy.readRules([
                { to: ' SysOp ', network: 'FsxNet', copyTo: ' 21:1/121.2 ' },
            ]);
            assert.deepEqual(problems, []);
            assert.equal(rules.length, 1);
            assert.equal(rules[0].index, 0);
            assert.equal(rules[0].to, 'sysop');
            assert.equal(rules[0].toName, 'SysOp', 'and as written, for the lookup');
            assert.equal(rules[0].network, 'FsxNet');
            assert.equal(rules[0].copyTo.toString(), '21:1/121.2');
        });

        it('leaves the usual robots out unless the rule has a skipFrom of its own', () => {
            const skipOf = skipFrom =>
                carbonCopy.readRules([{ to: 'a', copyTo: '21:1/1', skipFrom }]).rules[0]
                    .skipFrom;
            assert.deepEqual(skipOf(undefined), [
                'areafix',
                'areamgr',
                'filefix',
                'allfix',
            ]);
            assert.deepEqual(skipOf([]), []);
            assert.deepEqual(skipOf([' Hub Robot ', '']), ['hub robot']);
        });

        it('refuses what is not a rule, and says which and why', () => {
            const { rules, problems } = carbonCopy.readRules([
                'SysOp -> 21:1/121.2',
                { copyTo: '21:1/121.2' },
                { to: 'SysOp' },
                { to: 'SysOp', copyTo: 'over there' },
                { to: 'SysOp', copyTo: '1/121' },
                { to: 'SysOp', copyTo: '21:1/121.2', network: 7 },
                { to: 'SysOp', copyTo: '21:1/121.2', skipFrom: 'AreaFix' },
                { to: 'SysOp', copyTo: '21:1/121.2' },
            ]);
            assert.deepEqual(
                rules.map(r => r.index),
                [7],
                'the one good rule is still read'
            );
            assert.deepEqual(
                problems.map(p => p.index),
                [0, 1, 2, 3, 4, 5, 6]
            );
            assert.match(problems[1].reason, /"to" is missing/);
            assert.match(problems[2].reason, /"copyTo" is missing/);
            assert.match(problems[3].reason, /not a full FTN address/);
            assert.match(problems[4].reason, /not a full FTN address/);
            assert.match(problems[5].reason, /"network"/);
            assert.match(problems[6].reason, /"skipFrom"/);
        });

        it('refuses a carbonCopy that is not a list', () => {
            const { rules, problems } = carbonCopy.readRules({
                to: 'SysOp',
                copyTo: '21:1/121.2',
            });
            assert.deepEqual(rules, []);
            assert.equal(problems.length, 1);
            assert.equal(problems[0].index, -1);
        });
    });

    describe('which mail a rule is for', () => {
        const rule = carbonCopy.readRules([
            { to: 'SysOp', network: 'fsxnet', copyTo: '21:1/121.2' },
        ]).rules[0];
        const anyNetwork = carbonCopy.readRules([{ to: 'SysOp', copyTo: '21:1/121.2' }])
            .rules[0];

        it('goes by the user it was delivered to, whatever the case', () => {
            const on = toUserName =>
                carbonCopy.ruleMatches(rule, { toUserName, networkName: 'fsxnet' });
            assert.ok(on('SysOp'));
            assert.ok(on('SYSOP'));
            assert.ok(!on('SysOp Two'));
            assert.ok(!on(''));
            assert.ok(!on(undefined));
        });

        it('folds the case of letters that are not ASCII too', () => {
            const emile = carbonCopy.readRules([{ to: 'Émile', copyTo: '21:1/121.2' }])
                .rules[0];
            const on = toUserName => carbonCopy.ruleMatches(emile, { toUserName });
            assert.ok(on('Émile'));
            assert.ok(on('ÉMILE'));
            assert.ok(!on('Emile'));
        });

        it('goes by the network when the rule names one', () => {
            const on = (r, networkName) =>
                carbonCopy.ruleMatches(r, { toUserName: 'SysOp', networkName });
            assert.ok(on(rule, 'fsxnet'));
            assert.ok(on(rule, 'FsxNet'));
            assert.ok(!on(rule, 'othernet'));
            assert.ok(!on(rule, undefined));
            assert.ok(on(anyNetwork, 'othernet'));
        });
    });

    describe('which mail gets no copy', () => {
        const rule = carbonCopy.readRules([{ to: 'SysOp', copyTo: '21:1/121.2' }])
            .rules[0];
        const base = {
            fromUserName: 'Writer',
            from: A('21:4/106'),
            sender: A('21:1/100'),
            localAddresses: [A('21:1/121'), A('99:1/5')],
            viaAddresses: [A('21:4/106'), A('21:1/100')],
        };
        const why = changes =>
            carbonCopy.skipReason(rule, Object.assign({}, base, changes));

        it('copies ordinary mail', () => {
            assert.equal(why({}), undefined);
            assert.equal(why({ viaAddresses: [] }), undefined);
            assert.equal(why({ from: undefined }), undefined);
        });

        it('not what a robot in skipFrom wrote', () => {
            assert.match(why({ fromUserName: 'AreaFix' }), /skipFrom/);
            assert.match(why({ fromUserName: ' areamgr ' }), /skipFrom/);
            assert.equal(why({ fromUserName: 'AreaFixer' }), undefined);
        });

        it('not what comes from where the copy goes', () => {
            assert.match(why({ from: A('21:1/121.2') }), /from the address the copy/);
            assert.match(why({ sender: A('21:1/121.2') }), /sent by the node/);
            //  another point of the same node is somebody else
            assert.equal(why({ from: A('21:1/121.3') }), undefined);
        });

        it('not what comes from this system', () => {
            assert.match(why({ from: A('21:1/121') }), /from this system/);
            assert.match(why({ from: A('99:1/5') }), /from this system/);
        });

        it('not what has been through this system before', () => {
            assert.match(
                why({ viaAddresses: [A('21:4/106'), A('21:1/121')] }),
                /already been through/
            );
        });

        it('reads the addresses of the Via lines: one, a list, or none', () => {
            const of = via => carbonCopy.viaAddressesOf(via).map(a => a.toString());
            assert.deepEqual(of(undefined), []);
            assert.deepEqual(of('21:4/106 @20270101.085958.UTC X 1.0'), ['21:4/106']);
            assert.deepEqual(of(['21:4/106 @x', ' 21:1/100@fsxnet @y']), [
                '21:4/106',
                '21:1/100@fsxnet',
            ]);
        });
    });

    describe('re-addressing a packed message', () => {
        const TEXT =
            '\x01INTL 21:1/121 21:4/106\r\x01MSGID: 21:4/106 0000abcd\rHello\r--- Ed\r * Origin: X (21:4/106)\r';

        const readdress = (text, copyTo, opts) => {
            const packed = packedWith(text, opts);
            const result = carbonCopy.readdressPackedMessage(packed, A(copyTo));
            return { packed, result };
        };
        const textOf = buffer => {
            let off = 34;
            for (let i = 0; i < 3; ++i) {
                off = buffer.indexOf(0x00, off) + 1;
            }
            return buffer.toString('latin1', off);
        };

        it('changes the header, the INTL destination and TOPT, and nothing else', () => {
            const { packed, result } = readdress(TEXT, '21:5/10.2');
            assert.ok(!result.error, result.error);
            assert.equal(result.buffer.readUInt16LE(4), 10, 'destNode');
            assert.equal(result.buffer.readUInt16LE(8), 5, 'destNet');
            assert.equal(result.buffer.readUInt16LE(2), 106, 'origNode stays');
            assert.equal(result.buffer.readUInt16LE(6), 4, 'origNet stays');
            assert.equal(result.buffer.readUInt16LE(10), Attr.Private, 'attribute stays');
            assert.equal(
                textOf(result.buffer),
                '\x01INTL 21:5/10 21:4/106\r\x01TOPT 2\r\x01MSGID: 21:4/106 0000abcd\rHello\r--- Ed\r * Origin: X (21:4/106)\r'
            );
            //  the names, the subject and the date are where they were
            assert.ok(result.buffer.subarray(10, 56).equals(packed.subarray(10, 56)));
            //  and the message it was made from is not written to
            assert.equal(packed.readUInt16LE(4), 121);
            assert.ok(textOf(packed).startsWith('\x01INTL 21:1/121 21:4/106\r'));
        });

        it('has no TOPT for a copy that does not go to a point', () => {
            const { result } = readdress(
                '\x01INTL 21:1/121 21:4/106\r\x01TOPT 3\r\x01FMPT 7\rHello\r',
                '21:4/107'
            );
            assert.equal(
                textOf(result.buffer),
                '\x01INTL 21:4/107 21:4/106\r\x01FMPT 7\rHello\r'
            );
        });

        it('replaces the TOPT of the point it was for, wherever it is among the kludges', () => {
            const { result } = readdress(
                '\x01TOPT 3\r\x01MSGID: x 1\r\x01INTL 21:1/121 21:4/106\r\x01topt 3\rHello\r',
                '21:1/121.1'
            );
            assert.equal(
                textOf(result.buffer),
                '\x01MSGID: x 1\r\x01INTL 21:1/121 21:4/106\r\x01TOPT 1\rHello\r'
            );
        });

        it('keeps the line ends the author used', () => {
            const { result } = readdress(
                '\x01INTL 21:1/121 21:4/106\r\n\x01MSGID: x 1\r\nHello\r\n',
                '21:4/107'
            );
            assert.equal(
                textOf(result.buffer),
                '\x01INTL 21:4/107 21:4/106\r\n\x01MSGID: x 1\r\nHello\r\n'
            );
        });

        it('rewrites every INTL and takes out every TOPT, wherever they are', () => {
            //  a reader that takes the last TOPT must not find the old point
            const later =
                '\x01INTL 21:1/121 21:4/106\r\x01TOPT 3\rFirst line\r\x01TOPT 3\r\x01INTL 21:1/121 21:4/106\rBye\r';
            const { result } = readdress(later, '21:1/121.1');
            assert.equal(
                textOf(result.buffer),
                '\x01INTL 21:1/121 21:4/106\r\x01TOPT 1\rFirst line\r\x01INTL 21:1/121 21:4/106\rBye\r'
            );
            assert.equal(
                textOf(readdress(later, '21:4/107').result.buffer),
                '\x01INTL 21:4/107 21:4/106\rFirst line\r\x01INTL 21:4/107 21:4/106\rBye\r'
            );
        });

        it('leaves alone what only looks like a kludge inside a line', () => {
            const quoted =
                '\x01INTL 21:1/121 21:4/106\rHe wrote: \x01TOPT 9 and INTL 1:2/3\r';
            assert.equal(
                textOf(readdress(quoted, '21:4/107').result.buffer),
                '\x01INTL 21:4/107 21:4/106\rHe wrote: \x01TOPT 9 and INTL 1:2/3\r'
            );
        });

        it('reads INTL and TOPT as the packet reader does: whatever space follows', () => {
            for (const [text, expected] of [
                [
                    '\x01INTL\t21:1/121 21:4/106\r\x01TOPT\t3\rHi\r',
                    '\x01INTL 21:4/107 21:4/106\rHi\r',
                ],
                [
                    '\x01INTL  21:1/121\t21:4/106 \r\x01TOPT3\rHi\r',
                    '\x01INTL 21:4/107 21:4/106\rHi\r',
                ],
                ['\x01intl 21:1/121 21:4/106\rHi', '\x01INTL 21:4/107 21:4/106\rHi'],
            ]) {
                const { result } = readdress(text, '21:4/107');
                assert.ok(!result.error, `${JSON.stringify(text)}: ${result.error}`);
                assert.equal(textOf(result.buffer), expected);
            }
        });

        it('takes the requests for a receipt out of the copy', () => {
            const packed = packedWith(
                '\x01INTL 21:1/121 21:4/106\r\x01FLAGS RRQ CFM\r\x01MSGID: x 1\rHi\r'
            );
            //  Private, Crash, return receipt request, audit request
            packed.writeUInt16LE(0x0001 | 0x0002 | 0x1000 | 0x4000, 10);
            const { buffer } = carbonCopy.readdressPackedMessage(packed, A('21:4/107'));
            assert.equal(buffer.readUInt16LE(10), 0x0001 | 0x0002, 'the rest stays');
            assert.equal(
                textOf(buffer),
                '\x01INTL 21:4/107 21:4/106\r\x01MSGID: x 1\rHi\r',
                'a FLAGS line with nothing left is gone'
            );

            const flagsOf = flags =>
                textOf(
                    readdress(
                        `\x01INTL 21:1/121 21:4/106\r\x01${flags}\rHi\r`,
                        '21:4/107'
                    ).result.buffer
                );
            assert.equal(
                flagsOf('FLAGS DIR RRQ IMM'),
                '\x01INTL 21:4/107 21:4/106\r\x01FLAGS DIR IMM\rHi\r'
            );
            assert.equal(
                flagsOf('FLAGS: rrq arq KFS cfm'),
                '\x01INTL 21:4/107 21:4/106\r\x01FLAGS KFS\rHi\r'
            );
            assert.equal(
                flagsOf('FLAGS DIR'),
                '\x01INTL 21:4/107 21:4/106\r\x01FLAGS DIR\rHi\r',
                'one that asks for no receipt is as it was'
            );
            //  a receipt itself (0x2000) is not a request for one
            const receipt = packedWith('\x01INTL 21:1/121 21:4/106\rHi\r');
            receipt.writeUInt16LE(0x0001 | 0x2000, 10);
            assert.equal(
                carbonCopy
                    .readdressPackedMessage(receipt, A('21:4/107'))
                    .buffer.readUInt16LE(10),
                0x0001 | 0x2000
            );
        });

        it('knows one address however it is written', () => {
            const key = a => carbonCopy.addressKey(A(a));
            assert.equal(key('21:1/121.1'), key('21:1/121.1@fsxnet'));
            assert.equal(key('21:1/121'), key('21:1/121.0'));
            assert.notEqual(key('21:1/121.1'), key('21:1/121.2'));
            assert.notEqual(key('21:1/121'), key('22:1/121'));
        });

        it('leaves every byte of the text as it is, whatever the character set', () => {
            const high = Buffer.from([
                0x80, 0x9b, 0xe1, 0xff, 0x0a, 0x8d, 0x20, 0xc3, 0xa8,
            ]);
            const text = Buffer.concat([
                Buffer.from('\x01INTL 21:1/121 21:4/106\r\x01CHRS: CP437 2\r', 'latin1'),
                high,
                Buffer.from('\r', 'latin1'),
            ]);
            const { result } = readdress(text, '21:1/121.1');
            const out = Buffer.from(textOf(result.buffer), 'latin1');
            assert.ok(out.includes(high), 'the bytes are all there, in order');
            assert.equal(
                out.length,
                text.length + Buffer.byteLength('\x01TOPT 1\r'),
                'and only the TOPT line was added'
            );
        });

        it('makes no copy of a message without an INTL line it can read', () => {
            assert.match(
                readdress('\x01MSGID: x 1\rHello\r', '21:4/107').result.error,
                /no INTL line/
            );
            assert.match(readdress('Hello\r', '21:4/107').result.error, /no INTL line/);
            assert.match(readdress('', '21:4/107').result.error, /no INTL line/);
            assert.match(
                readdress('\x01INTL 21:1/121\rHello\r', '21:4/107').result.error,
                /INTL line cannot be read/
            );
        });

        it('says so when there is no packed message to copy', () => {
            assert.ok(carbonCopy.readdressPackedMessage(undefined, A('21:4/107')).error);
            assert.ok(
                carbonCopy.readdressPackedMessage(Buffer.alloc(10), A('21:4/107')).error
            );
            assert.ok(
                carbonCopy.readdressPackedMessage(
                    Buffer.concat([Buffer.alloc(34), Buffer.from('SysOp\x00Writer')]),
                    A('21:4/107')
                ).error
            );
        });
    });
});

describe('ftn_bso — carbon copy of NetMail (#1483)', function () {
    this.timeout(10000);

    let FtnPacket;
    let root;
    let testDb;
    let prevConfig;
    let prevMessageDb;
    let prevLog;
    let User;
    let getModule;
    let logged;
    let savedUser;
    let config;

    const USERS = { 1: 'SysOp', 2: 'Other', 3: 'Émile' };

    //  as SQLite's NOCASE compares: the case of ASCII letters only
    const asciiLower = str => String(str).replace(/[A-Z]/g, c => c.toLowerCase());

    before(() => {
        root = fs.mkdtempSync(paths.join(os.tmpdir(), 'enigma_ftncc_'));
        config = makeConfig(root);
        prevConfig = configModule._pushTestConfig(config);

        const dbModule = require('../core/database.js');
        prevMessageDb = dbModule.dbs.message;
        testDb = new Database(':memory:');
        testDb.pragma('foreign_keys = ON');
        dbModule.initMessageDatabase(testDb);
        dbModule.dbs.message = testDb;

        logged = [];
        prevLog = loggerModule.log;
        const collect =
            level =>
            (...a) =>
                logged.push({ level, a });
        loggerModule.log = Object.assign({}, prevLog, {
            trace: () => {},
            debug: collect('debug'),
            info: collect('info'),
            warn: collect('warn'),
            error: collect('error'),
            child: () => loggerModule.log,
        });

        RELOADED.forEach(m => delete require.cache[require.resolve(m)]);
        require('../core/message.js');
        FtnPacket = require('../core/ftn_mail_packet.js');
        ({ getModule } = require('../core/scanner_tossers/ftn_bso.js'));

        //  two local users: the sysop, known by real name too, and another
        User = require('../core/user.js');
        savedUser = {
            getUserIdAndNameByLookup: User.getUserIdAndNameByLookup,
            getUserIdAndName: User.getUserIdAndName,
            getUserName: User.getUserName,
        };
        User.getUserIdAndNameByLookup = (lookup, cb) => {
            const name = String(lookup).toLowerCase();
            if ('sysop' === name || 'sam sysop' === name) {
                return cb(null, 1, 'SysOp');
            }
            if ('other' === name) {
                return cb(null, 2, 'Other');
            }
            if ('émile' === name) {
                return cb(null, 3, 'Émile');
            }
            return cb(Errors.DoesNotExist(`No user "${lookup}"`));
        };
        //  by user name only: what a rule's |to| is checked against at load
        User.getUserIdAndName = (userName, cb) => {
            const name = asciiLower(userName);
            if ('locked' === name) {
                return cb(new Error('database is locked'));
            }
            const id = Object.keys(USERS).find(k => asciiLower(USERS[k]) === name);
            return id
                ? cb(null, Number(id), USERS[id])
                : cb(Errors.DoesNotExist('No matching username'));
        };
        User.getUserName = (userId, cb) =>
            USERS[userId]
                ? cb(null, USERS[userId])
                : cb(Errors.DoesNotExist(`No user ${userId}`));
    });

    after(() => {
        Object.assign(User, savedUser);
        configModule._popTestConfig(prevConfig);
        loggerModule.log = prevLog;
        RELOADED.forEach(m => delete require.cache[require.resolve(m)]);
        require('../core/database.js').dbs.message = prevMessageDb;
        testDb.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    let mod;
    let seq = 0;

    function resetDirs() {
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
    }

    beforeEach(() => {
        logged.length = 0;
        testDb.exec('DELETE FROM message_meta; DELETE FROM message;');
        resetDirs();
        //  the configuration as it was: a test may have changed it
        config.scannerTossers.ftn_bso = makeConfig(root).scannerTossers.ftn_bso;
        config.messageNetworks = makeConfig(root).messageNetworks;
        mod = new getModule();
        mod.moduleConfig = config.scannerTossers.ftn_bso;
        mod.exportTempDir = paths.join(root, 'temp');
        mod.importTempDir = paths.join(root, 'imptemp');
    });

    const setRules = rules => {
        config.messageNetworks.ftn.netMail.carbonCopy = rules;
    };
    const TO_POINT = { to: 'SysOp', network: 'fsxnet', copyTo: addr4D(POINT) };

    //
    //  One message from |from| to |to| (final addresses), as |from|'s own
    //  software would write it. |textFor(dest)| is its text addressed to
    //  |dest|, TOPT right after INTL: what a copy for |dest| must carry.
    //
    function netmail(
        label,
        {
            from,
            to = LOCAL,
            toName = 'SysOp',
            fromName = 'Writer',
            attr,
            body,
            kludges = '',
            tail: after = '',
            date,
            noMsgId = false,
            intlSep = ' ',
        } = {}
    ) {
        const subject = `${label} ${++seq}`;
        const msgId = `${addr4D(from)} ${(0x1000 + seq).toString(16)}`;
        const text = undefined === body ? `Body of ${subject}\r` : body;
        const textFor = dest =>
            Buffer.concat([
                Buffer.from(
                    `\x01INTL${intlSep}${addr3D(dest)} ${addr3D(from)}\r` +
                        (dest.point ? `\x01TOPT ${dest.point}\r` : '') +
                        (from.point ? `\x01FMPT ${from.point}\r` : '') +
                        (noMsgId ? '' : `\x01MSGID: ${msgId}\r`) +
                        kludges,
                    'latin1'
                ),
                Buffer.isBuffer(text) ? text : Buffer.from(text, 'latin1'),
                Buffer.from(
                    `--- SomeEditor 1.0\r * Origin: Somewhere (${addr4D(from)})\r${after}`,
                    'latin1'
                ),
            ]);
        return {
            from,
            to,
            toName,
            fromName,
            subject,
            date: date || '07 Oct 26  02:30:00',
            msgId,
            textFor,
            body: textFor(to),
            attr: undefined === attr ? Attr.Private | Attr.Local : attr,
        };
    }

    //  |m| as a copy for |dest| must have left: the same message, for |dest|
    const copyOf = (m, dest) => Object.assign({}, m, { to: dest, body: m.textFor(dest) });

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
    function writePacket(sender, messages, password = '', dir = root, dest = LOCAL) {
        const ph = new FtnPacket.PacketHeader(sender, dest, '2+');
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
    function importPacket(packetPath, inboundType = 'inbound') {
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

    const outboundFiles = () => filesUnder(paths.join(root, 'outbound'));
    const outboundPackets = () => outboundFiles().filter(f => /\.pkt$/i.test(f));

    //  The packets in the outbound: [{ file, header, messages, raw, packed }],
    //  |packed| being the one packed message without its closing NUL
    async function readOutbound() {
        const result = [];
        for (const file of outboundPackets()) {
            const raw = fs.readFileSync(file);
            const entry = {
                file,
                header: null,
                messages: [],
                raw,
                packed: raw.subarray(PACKET_HEADER_SIZE, raw.length - 3),
            };
            assert.deepEqual([...raw.subarray(raw.length - 3)], [0, 0, 0]);
            await new Promise((resolve, reject) =>
                new FtnPacket.Packet({ keepTearAndOrigin: true }).read(
                    file,
                    (type, data, next) => {
                        if ('header' === type) {
                            entry.header = data;
                        } else if ('message' === type) {
                            entry.messages.push(data);
                        }
                        return next(null);
                    },
                    err => (err ? reject(err) : resolve())
                )
            );
            result.push(entry);
        }
        return result;
    }

    //
    //  What must have left for |m|: its packed message, with nothing changed
    //  but the attribute word, and one Via line of ours after it.
    //
    function assertPassedOnUnchanged(packed, m, expectedAttr) {
        const sent = packedMessage(m);
        const original = sent.subarray(0, sent.length - 1); //  without the NUL
        const text = packed.toString('latin1');
        const viaAt = text.lastIndexOf('\x01Via ');
        assert.ok(viaAt >= original.length, 'our Via comes after everything else');
        assert.match(
            text.slice(viaAt),
            /^\x01Via 21:1\/121(@\S+)? @\d{8}\.\d{6}\.\d{4}\.UTC ENiGMA1\/2 \S+\r$/
        );

        const before = Buffer.from(packed.subarray(0, viaAt));
        assert.equal(before.readUInt16LE(10), expectedAttr, 'attribute word');
        before.writeUInt16LE(m.attr, 10);
        assert.ok(
            before.equals(original),
            `message changed on its way through:\n${original.toString('latin1')}\n---\n${before.toString('latin1')}`
        );
    }

    const messageCount = () =>
        testDb.prepare('SELECT COUNT(*) AS n FROM message;').get().n;

    const lastArg = l => String(l.a[l.a.length - 1]);
    const warned = re => logged.some(l => 'warn' === l.level && re.test(lastArg(l)));
    const warnings = re => logged.filter(l => 'warn' === l.level && re.test(lastArg(l)));

    const IN_TRANSIT = Attr.Private | Attr.InTransit;
    const debugs = re => logged.filter(l => 'debug' === l.level && re.test(lastArg(l)));
    const infos = re => logged.filter(l => 'info' === l.level && re.test(lastArg(l)));

    //  the packets in the outbound for |node| (an address), read back
    async function packetsFor(node) {
        return (await readOutbound()).filter(
            p =>
                p.header.destAddress.net === node.net &&
                p.header.destAddress.node === node.node &&
                (Number(p.header.destAddress.point) || 0) === (node.point || 0)
        );
    }

    const storedRows = () =>
        testDb
            .prepare(
                `SELECT message_id, area_tag, to_user_name, from_user_name, subject, message
                 FROM message ORDER BY message_id;`
            )
            .all();
    const storedMeta = () =>
        testDb
            .prepare(
                `SELECT meta_category, meta_name, meta_value FROM message_meta
                 ORDER BY meta_category, meta_name, meta_value;`
            )
            .all();

    const fromHub = messages => importPacket(writePacket(HUB, messages, HUB_PASSWORD));

    // ─── the copy ────────────────────────────────────────────────────────────

    it('sends nothing on without a rule', async () => {
        const { err, stats } = await fromHub([netmail('plain', { from: ELSEWHERE })]);
        assert.ok(!err, err && err.message);
        assert.equal(stats.carbonCopyCount, 0);
        assert.equal(messageCount(), 1);
        assert.deepEqual(outboundFiles(), []);

        setRules([]);
        await fromHub([netmail('plain', { from: ELSEWHERE })]);
        assert.deepEqual(outboundFiles(), []);
    });

    it('copies NetMail delivered to the user on to the point, as it arrived', async () => {
        setRules([TO_POINT]);
        const m = netmail('hello', {
            from: ELSEWHERE,
            fromName: 'Remote Writer',
            attr: Attr.Private | Attr.Crash | Attr.Received,
            body: Buffer.concat([
                Buffer.from('caf', 'latin1'),
                Buffer.from([0x82, 0x0d, 0x0d]),
                Buffer.from('  two blank-ish lines kept\r', 'latin1'),
            ]),
            kludges: '\x01CHRS: CP437 2\r',
            tail: '\x01Via 21:4/106 @20270101.085958.UTC SomeTosser 1.0\r',
            date: '31 Dec 26  23:59:58',
        });
        const { err, stats } = await fromHub([m]);
        assert.ok(!err, err && err.message);
        assert.equal(stats.carbonCopyCount, 1);
        assert.equal(messageCount(), 1, 'delivered, and the copy is not stored');

        const out = await readOutbound();
        assert.equal(out.length, 1, 'one packet: the copy');
        const [{ header, messages, packed }] = out;

        //  straight to the point, at its own entry
        assert.equal(header.destAddress.net, POINT.net);
        assert.equal(header.destAddress.node, POINT.node);
        assert.equal(header.destAddress.point, POINT.point);
        assert.equal(header.origAddress.node, LOCAL.node);

        //  byte for byte the message for the point, with our Via last
        assertPassedOnUnchanged(packed, copyOf(m, POINT), IN_TRANSIT);

        //  and what the point reads: the author, not the board
        assert.equal(messages.length, 1);
        const c = messages[0];
        assert.equal(c.fromUserName, 'Remote Writer');
        assert.equal(c.toUserName, 'SysOp');
        assert.equal(c.subject, m.subject);
        assert.equal(c.meta.FtnKludge.MSGID, m.msgId);
        assert.equal(c.meta.FtnKludge.INTL, `${addr3D(POINT)} ${addr3D(ELSEWHERE)}`);
        assert.equal(String(c.meta.FtnKludge.TOPT), '1');
        assert.equal(c.meta.FtnProperty.ftn_msg_orig_node, ELSEWHERE.node);
        assert.equal(c.meta.FtnProperty.ftn_msg_orig_net, ELSEWHERE.net);
        assert.equal([].concat(c.meta.FtnKludge.Via).length, 2, 'its Via and ours');

        assert.equal(infos(/NetMail carbon copy sent/).length, 1);
        assert.equal(infos(/1 NetMail carbon copy\(ies\) sent/).length, 1);
    });

    it('re-addresses the header too when the copy goes to another node', async () => {
        setRules([{ to: 'SysOp', copyTo: addr4D(ELSEWHERE_2) }]);
        const m = netmail('to a node', { from: ELSEWHERE });
        const { stats } = await fromHub([m]);
        assert.equal(stats.carbonCopyCount, 1);

        //  through netMail.routes: to the hub, with its password
        const [p] = await packetsFor(HUB);
        assert.ok(p, 'a packet for the hub');
        assert.equal(p.header.password, HUB_PASSWORD);
        assert.equal(p.packed.readUInt16LE(4), ELSEWHERE_2.node);
        assert.equal(p.packed.readUInt16LE(8), ELSEWHERE_2.net);
        assertPassedOnUnchanged(p.packed, copyOf(m, ELSEWHERE_2), IN_TRANSIT);
        assert.equal(p.messages[0].meta.FtnKludge.TOPT, undefined);
    });

    it("hands the copy for a downlink's point to its boss node", async () => {
        setRules([{ to: 'SysOp', copyTo: addr4D(DOWNLINK_POINT) }]);
        const m = netmail('to a far point', { from: ELSEWHERE });
        await fromHub([m]);

        const out = await readOutbound();
        assert.equal(out.length, 1);
        assert.equal(out[0].header.destAddress.net, DOWNLINK.net);
        assert.equal(out[0].header.destAddress.node, DOWNLINK.node);
        assert.ok(!out[0].header.destAddress.point);
        assertPassedOnUnchanged(out[0].packed, copyOf(m, DOWNLINK_POINT), IN_TRANSIT);
    });

    it('hands the copy for a point to its boss node, with or without routeNetMail there', async () => {
        //  a node the board has an entry for, and no route: the copy goes
        //  to the node, not to a point directory nobody collects
        config.scannerTossers.ftn_bso.nodes['21:7/7'] = { packetType: '2+' };
        config.scannerTossers.ftn_bso.netMail.routes = {};
        const FAR_POINT = { zone: 21, net: 7, node: 7, point: 2 };
        setRules([{ to: 'SysOp', copyTo: addr4D(FAR_POINT) }]);
        const m = netmail('to a plain node point', { from: ELSEWHERE });
        const { stats } = await fromHub([m]);
        assert.equal(stats.carbonCopyCount, 1);

        const out = await readOutbound();
        assert.equal(out.length, 1);
        assert.equal(out[0].header.destAddress.net, 7);
        assert.equal(out[0].header.destAddress.node, 7);
        assert.ok(!out[0].header.destAddress.point, 'the packet is for the boss');
        assert.ok(
            !outboundFiles().some(f => /\.pnt/i.test(f)),
            `nothing under a point directory: ${outboundFiles().join(', ')}`
        );
        assertPassedOnUnchanged(out[0].packed, copyOf(m, FAR_POINT), IN_TRANSIT);
    });

    it('takes a request for a receipt out of the copy, not out of the message', async () => {
        setRules([TO_POINT]);
        const RRQ = 0x1000;
        const ARQ = 0x4000;
        const m = netmail('receipt please', {
            from: ELSEWHERE,
            attr: Attr.Private | RRQ | ARQ,
            kludges: '\x01FLAGS RRQ CFM\r',
        });
        const { stats } = await fromHub([m]);
        assert.equal(stats.carbonCopyCount, 1);

        const [{ messages, packed }] = await readOutbound();
        assert.equal(packed.readUInt16LE(10), IN_TRANSIT, 'no receipt bits on the copy');
        assert.equal(messages[0].meta.FtnKludge.FLAGS, undefined);
        assert.ok(!packed.toString('latin1').includes('RRQ'));

        //  the user's own copy still says what the author asked for
        const flags = testDb
            .prepare(
                `SELECT meta_value FROM message_meta
                 WHERE meta_category = 'FtnProperty' AND meta_name = 'ftn_attr_flags';`
            )
            .get();
        assert.ok(Number(flags.meta_value) & RRQ, 'stored as it arrived');
    });

    it('copies a message whose INTL is followed by a tab, as the import reads it', async () => {
        setRules([TO_POINT]);
        const m = netmail('tab', { from: ELSEWHERE, intlSep: '\t' });
        const { stats } = await fromHub([m]);
        assert.equal(messageCount(), 1);
        assert.equal(stats.carbonCopyCount, 1);
        const [{ messages }] = await readOutbound();
        assert.equal(
            messages[0].meta.FtnKludge.INTL,
            `${addr3D(POINT)} ${addr3D(ELSEWHERE)}`
        );
        assert.equal(String(messages[0].meta.FtnKludge.TOPT), '1');
    });

    it('copies what was written to a point of the board and delivered here', async () => {
        setRules([TO_POINT]);
        //  for the point .3, which has no routeNetMail: a local user gets it
        const m = netmail('for a point', { from: ELSEWHERE, to: POINT_PLAIN });
        const { stats } = await fromHub([m]);
        assert.equal(messageCount(), 1);
        assert.equal(stats.carbonCopyCount, 1);
        const [p] = await packetsFor(POINT);
        //  one TOPT, the point the copy is for
        assertPassedOnUnchanged(p.packed, copyOf(m, POINT), IN_TRANSIT);
    });

    // ─── which mail a rule is for ────────────────────────────────────────────

    it('copies only the mail of the user the rule names', async () => {
        setRules([TO_POINT]);
        const { stats } = await fromHub([
            netmail('for other', { from: ELSEWHERE, toName: 'Other' }),
        ]);
        assert.equal(messageCount(), 1);
        assert.equal(stats.carbonCopyCount, 0);
        assert.deepEqual(outboundFiles(), []);
    });

    it('goes by the user, however the mail found them: alias, real name', async () => {
        setRules([TO_POINT]);
        const { stats } = await fromHub([
            netmail('alias', { from: ELSEWHERE, toName: 'Postmaster' }),
            netmail('real name', { from: ELSEWHERE, toName: 'Sam SysOp' }),
        ]);
        assert.equal(messageCount(), 2);
        assert.equal(stats.carbonCopyCount, 2);
        assert.equal((await packetsFor(POINT)).length, 2);
    });

    it('copies only what came in on the network of the rule', async () => {
        setRules([TO_POINT]);
        const m = netmail('other network', { from: ELSEWHERE_OTHER, to: LOCAL_OTHER });
        const { err, stats } = await importPacket(
            writePacket(HUB_OTHER, [m], '', root, LOCAL_OTHER)
        );
        assert.ok(!err, err && err.message);
        assert.equal(messageCount(), 1);
        assert.equal(stats.carbonCopyCount, 0);
        assert.deepEqual(outboundFiles(), []);
    });

    it('a rule without a network is for the network its copy leaves in', async () => {
        setRules([
            { to: 'SysOp', copyTo: addr4D(POINT) },
            { to: 'SysOp', copyTo: addr4D(POINT_OTHER) },
        ]);
        const here = netmail('fsxnet', { from: ELSEWHERE });
        const there = netmail('othernet', { from: ELSEWHERE_OTHER, to: LOCAL_OTHER });
        await fromHub([here]);
        await importPacket(writePacket(HUB_OTHER, [there], '', root, LOCAL_OTHER));

        const out = await readOutbound();
        assert.equal(out.length, 2, 'one copy each, none across networks');
        const toPoint = out.find(p => 21 === p.header.destAddress.zone);
        const toOther = out.find(p => 99 === p.header.destAddress.zone);
        assert.equal(toPoint.messages[0].subject, here.subject);
        assert.equal(toOther.messages[0].subject, there.subject);
        //  each leaves from the address of its own network
        assert.equal(toPoint.header.origAddress.net, LOCAL.net);
        assert.equal(toOther.header.origAddress.zone, LOCAL_OTHER.zone);
        assert.equal(toOther.header.origAddress.node, LOCAL_OTHER.node);
        assert.match(
            toOther.packed.toString('latin1'),
            /\x01Via 99:1\/5(@\S+)? @\d{8}\.\d{6}\.\d{4}\.UTC \S+ \S+\r$/
        );
    });

    it('sends one copy to an address, however many rules lead to it, and one to each', async () => {
        setRules([
            TO_POINT,
            { to: 'sysop', copyTo: addr4D(POINT) },
            { to: 'SysOp', copyTo: addr4D(ELSEWHERE_2) },
        ]);
        const { stats } = await fromHub([netmail('twice', { from: ELSEWHERE })]);
        assert.equal(stats.carbonCopyCount, 2);
        assert.equal((await packetsFor(POINT)).length, 1);
        assert.equal((await packetsFor(HUB)).length, 1);
    });

    it('sends one copy to an address written in two ways', async () => {
        setRules([TO_POINT, { to: 'SysOp', copyTo: `${addr4D(POINT)}@fsxnet` }]);
        const { stats } = await fromHub([netmail('two spellings', { from: ELSEWHERE })]);
        assert.equal(stats.carbonCopyCount, 1);
        assert.equal(outboundPackets().length, 1);
    });

    it('makes no copy of NetMail in transit or for a name nobody here has', async () => {
        setRules([TO_POINT, { to: 'Nobody', copyTo: addr4D(POINT) }]);
        const { stats } = await importPacket(
            writePacket(POINT_OTHER, [], '', root, LOCAL_OTHER)
        );
        assert.equal(stats.carbonCopyCount, 0);

        const r = await fromHub([
            netmail('in transit', { from: ELSEWHERE, to: DOWNLINK, toName: 'SysOp' }),
            netmail('unknown', { from: ELSEWHERE, toName: 'Nobody' }),
        ]);
        assert.equal(r.stats.transitCount, 1);
        assert.equal(r.stats.noAddresseeCount, 1);
        assert.equal(r.stats.carbonCopyCount, 0);
        assert.equal(messageCount(), 0);
        const out = await readOutbound();
        assert.equal(out.length, 1, 'the message in transit and nothing else');
        assert.equal(out[0].header.destAddress.net, DOWNLINK.net);
    });

    // ─── 1: delivery is unchanged, and a failed copy costs nothing ───────────

    describe('safeguard 1: the delivery is unchanged', () => {
        //  everything stored for one fixed message, without what differs
        //  from one import to the next
        async function deliver(rules) {
            testDb.exec('DELETE FROM message_meta; DELETE FROM message;');
            resetDirs();
            if (rules) {
                setRules(rules);
            }
            seq = 500;
            const m = netmail('same', {
                from: ELSEWHERE,
                tail: '\x01Via 21:4/106 @20270101.085958.UTC SomeTosser 1.0\r',
            });
            const { err, stats } = await fromHub([m]);
            assert.ok(!err, err && err.message);
            const noIds = ({ message_id: _id, ...rest }) => rest;
            return {
                rows: storedRows().map(noIds),
                meta: storedMeta(),
                areaSuccess: stats.areaSuccess,
                areaFail: stats.areaFail,
            };
        }

        it('stores the same message with a rule as without', async () => {
            const without = await deliver(undefined);
            const withRule = await deliver([TO_POINT]);
            assert.equal(without.rows.length, 1);
            assert.ok(without.meta.length > 0);
            assert.deepEqual(withRule, without);
            assert.equal(outboundPackets().length, 1, 'and the copy did leave');
        });

        it('delivers the message and goes on with the packet when the copy cannot be written', async () => {
            setRules([TO_POINT]);
            //  the outbound is a file: nothing can be written under it
            fs.rmSync(paths.join(root, 'outbound'), { recursive: true, force: true });
            fs.writeFileSync(paths.join(root, 'outbound'), 'in the way');

            const { err, stats } = await fromHub([
                netmail('first', { from: ELSEWHERE }),
                netmail('second', { from: ELSEWHERE }),
            ]);
            fs.rmSync(paths.join(root, 'outbound'), { force: true });

            assert.ok(!err, err && err.message);
            assert.equal(messageCount(), 2, 'both delivered');
            assert.equal(stats.areaSuccess.private_mail, 2);
            assert.deepEqual(stats.areaFail, {});
            assert.equal(stats.carbonCopyCount, 0);
            assert.equal(warnings(/NetMail not copied to 21:1\/121\.1/).length, 2);
        });

        it('delivers the message when making the copy throws', async () => {
            setRules([TO_POINT]);
            for (const broken of [
                'buildTransitPackedMessage',
                'getCarbonCopyRules',
                'getNetworkNameOfDeliveredNetMail',
            ]) {
                logged.length = 0;
                const original = mod[broken];
                mod[broken] = () => {
                    throw new Error(`${broken} failed`);
                };
                const before = messageCount();
                const { err, stats } = await fromHub([
                    netmail(broken, { from: ELSEWHERE }),
                    netmail(`${broken} next`, { from: ELSEWHERE }),
                ]);
                mod[broken] = original;

                assert.ok(!err, `${broken}: ${err && err.message}`);
                assert.equal(messageCount(), before + 2, broken);
                assert.deepEqual(stats.areaFail, {}, broken);
                assert.equal(stats.carbonCopyCount, 0, broken);
                assert.ok(warned(/not sent|not copied/), `${broken}: said in the log`);
            }
            assert.deepEqual(outboundFiles(), []);
        });

        it('calls back once, and leaves what comes next to throw for itself', () => {
            const Message = require('../core/message.js');
            const delivered = (fromAddr, toUserId) => ({
                fromUserName: 'Writer',
                meta: {
                    System: { [Message.SystemMetaNames.LocalToUserID]: toUserId },
                    FtnKludge: { INTL: `21:1/121 ${fromAddr}` },
                },
            });
            const packetHeader = { origAddress: HUB, destAddress: LOCAL };

            for (const [what, rules, message] of [
                [
                    'no rule can be used',
                    [{ to: 'SysOp', copyTo: '77:1/1' }],
                    delivered('21:4/106', 1),
                ],
                ['no rule is for the user', [TO_POINT], delivered('21:4/106', 2)],
                ['the mail is skipped', [TO_POINT], delivered('21:1/121.1', 1)],
                ['the copy cannot be made', [TO_POINT], delivered('21:4/106', 1)],
            ]) {
                setRules(rules);
                mod._carbonCopyWarned = new Set([
                    '0|NetMail cannot be sent to "copyTo": x',
                ]);
                logged.length = 0;
                let calls = 0;
                assert.throws(
                    () =>
                        mod.sendNetMailCarbonCopies(packetHeader, message, () => {
                            calls += 1;
                            throw new Error('what the import does next');
                        }),
                    /what the import does next/,
                    what
                );
                assert.equal(calls, 1, `${what}: called once`);
                assert.equal(
                    warnings(/NetMail carbon copy not sent/).length,
                    0,
                    `${what}: not taken for a failed copy`
                );
            }
        });

        it('one copy: says it was not made once, outside its own try', () => {
            setRules([TO_POINT]);
            let rule;
            mod.getCarbonCopyRules(rules => {
                rule = rules[0];
            });
            assert.ok(rule);

            const skipped = {
                fromUserName: 'AreaFix',
                localAddresses: [],
                viaAddresses: [],
            };
            const unreadable = {
                fromUserName: 'Writer',
                localAddresses: [],
                viaAddresses: [],
            };
            for (const [what, info] of [
                ['skipped', skipped],
                ['no packed message', unreadable],
            ]) {
                let calls = 0;
                assert.throws(
                    () =>
                        mod.sendNetMailCarbonCopy({ meta: {} }, rule, info, () => {
                            calls += 1;
                            throw new Error('what comes next');
                        }),
                    /what comes next/,
                    what
                );
                assert.equal(calls, 1, what);
            }
        });

        it('delivers the message when the user cannot be looked up for the rule', async () => {
            setRules([TO_POINT]);
            const getUserName = User.getUserName;
            User.getUserName = (userId, cb) => cb(new Error('database is locked'));
            const { err, stats } = await fromHub([netmail('busy', { from: ELSEWHERE })]);
            User.getUserName = getUserName;

            assert.ok(!err, err && err.message);
            assert.equal(messageCount(), 1);
            assert.equal(stats.carbonCopyCount, 0);
            assert.ok(warned(/NetMail carbon copy not sent/));
        });
    });

    // ─── 2: no loops ─────────────────────────────────────────────────────────

    describe('safeguard 2: no loops', () => {
        it('makes no copy of what the point itself wrote to the user', async () => {
            setRules([{ to: 'SysOp', copyTo: addr4D(POINT_PLAIN) }]);
            const { stats } = await importPacket(
                writePacket(POINT_PLAIN, [
                    netmail('from the point', { from: POINT_PLAIN }),
                ])
            );
            assert.equal(messageCount(), 1);
            assert.equal(stats.carbonCopyCount, 0);
            assert.deepEqual(outboundFiles(), []);
            assert.equal(debugs(/from the address the copy would go to/).length, 1);
        });

        it('makes no copy of what the node the copy goes to handed over', async () => {
            setRules([{ to: 'SysOp', copyTo: addr4D(POINT_PLAIN) }]);
            const { stats } = await importPacket(
                writePacket(POINT_PLAIN, [netmail('via the point', { from: ELSEWHERE })])
            );
            assert.equal(messageCount(), 1);
            assert.equal(stats.carbonCopyCount, 0);
            assert.deepEqual(outboundFiles(), []);
        });

        it('makes no copy of what says it is from the board', async () => {
            setRules([TO_POINT]);
            const { stats } = await fromHub([
                netmail('from us', { from: LOCAL }),
                netmail('from our other address', { from: LOCAL_OTHER }),
            ]);
            assert.equal(messageCount(), 2);
            assert.equal(stats.carbonCopyCount, 0);
            assert.deepEqual(outboundFiles(), []);
        });

        it('makes no copy of what has been through the board before', async () => {
            setRules([TO_POINT]);
            const { stats } = await fromHub([
                netmail('been here', {
                    from: ELSEWHERE,
                    tail: '\x01Via 21:1/121 @20270101.085958.UTC ENiGMA1/2 0.7\r',
                }),
            ]);
            assert.equal(messageCount(), 1);
            assert.equal(stats.carbonCopyCount, 0);
            assert.deepEqual(outboundFiles(), []);
        });

        it('makes no copy of a copy that comes back', async () => {
            //  the copy goes to a node elsewhere, which sends it back as it is
            setRules([{ to: 'SysOp', copyTo: addr4D(ELSEWHERE_2) }]);
            await fromHub([netmail('round trip', { from: ELSEWHERE })]);
            const [copy] = await readOutbound();
            assert.ok(copy);

            //  back to the board, re-addressed to it by that node
            const back = carbonCopy.readdressPackedMessage(
                Buffer.from(copy.packed),
                A(addr4D(LOCAL))
            ).buffer;
            const ph = new FtnPacket.PacketHeader(HUB, LOCAL, '2+');
            ph.password = HUB_PASSWORD;
            const packetPath = paths.join(root, 'back.pkt');
            fs.writeFileSync(
                packetPath,
                Buffer.concat([
                    new FtnPacket.Packet().getPacketHeaderBuffer(ph),
                    back,
                    Buffer.from([0x00, 0x00, 0x00]),
                ])
            );
            resetDirs();
            //  even if it were stored again: as when duplicates are allowed
            testDb.exec('DELETE FROM message_meta; DELETE FROM message;');

            const { err, stats } = await importPacket(packetPath);
            assert.ok(!err, err && err.message);
            assert.equal(messageCount(), 1, 'delivered: it is mail for the user');
            assert.equal(stats.carbonCopyCount, 0);
            assert.deepEqual(outboundFiles(), []);
            assert.equal(debugs(/already been through this system/).length, 1);
        });
    });

    // ─── 3: robots ───────────────────────────────────────────────────────────

    describe('safeguard 3: robots can be left out by name', () => {
        const fromRobots = () => [
            netmail('areafix', { from: HUB, fromName: 'AreaFix' }),
            netmail('areamgr', { from: HUB, fromName: 'areamgr' }),
            netmail('filefix', { from: HUB, fromName: 'FileFix' }),
            netmail('allfix', { from: HUB, fromName: 'ALLFIX' }),
            netmail('person', { from: HUB, fromName: 'Hub Sysop' }),
        ];
        const subjectsSent = async () =>
            (await readOutbound()).map(p => p.messages[0].subject.split(' ')[0]).sort();

        it('leaves the usual robots out when the rule does not say', async () => {
            setRules([TO_POINT]);
            const { stats } = await fromHub(fromRobots());
            assert.equal(messageCount(), 5, 'all delivered');
            assert.equal(stats.carbonCopyCount, 1);
            assert.deepEqual(await subjectsSent(), ['person']);
        });

        it('copies everything with skipFrom: []', async () => {
            setRules([Object.assign({ skipFrom: [] }, TO_POINT)]);
            const { stats } = await fromHub(fromRobots());
            assert.equal(stats.carbonCopyCount, 5);
        });

        it('leaves out the names the rule gives, and only those', async () => {
            setRules([Object.assign({ skipFrom: ['hub sysop', 'FileFix'] }, TO_POINT)]);
            await fromHub(fromRobots());
            assert.deepEqual(await subjectsSent(), ['allfix', 'areafix', 'areamgr']);
        });
    });

    // ─── 4: copyTo must be reachable ─────────────────────────────────────────

    describe('safeguard 4: a rule whose copyTo cannot be reached is refused', () => {
        const refusedRule = async (rule, reason) => {
            logged.length = 0;
            setRules([rule]);
            //  as when the configuration is loaded again
            mod._carbonCopyWarned = undefined;
            mod.logCarbonCopyDiagnostics();
            assert.equal(
                warnings(/netMail\.carbonCopy rule 1 is not used/).length,
                1,
                `said at load: ${JSON.stringify(rule)}`
            );
            assert.match(lastArg(warnings(/rule 1 is not used/)[0]), reason);
            assert.equal(infos(/rule\(s\) in use/).length, 0);

            const { err, stats } = await fromHub([
                netmail('refused', { from: ELSEWHERE }),
            ]);
            assert.ok(!err, err && err.message);
            assert.equal(stats.carbonCopyCount, 0);
            assert.deepEqual(outboundFiles(), [], 'no copy');
            assert.equal(stats.areaSuccess.private_mail, 1, 'and the mail is delivered');
            assert.equal(
                warnings(/rule 1 is not used/).length,
                1,
                'said once, not for every message'
            );
        };

        it('an address there is no route and no node entry for', async () => {
            await refusedRule(
                { to: 'SysOp', copyTo: '77:1/1' },
                /NetMail cannot be sent to "copyTo"/
            );
        });

        it('a point of the board without an entry of its own, whatever the routes say', async () => {
            //  "21:*" covers it, and would take the copy to the hub and back
            await refusedRule(
                { to: 'SysOp', copyTo: addr4D(POINT_UNKNOWN) },
                /NetMail cannot be sent to "copyTo"/
            );
        });

        it('a point of the board that only a wildcard entry covers', async () => {
            config.scannerTossers.ftn_bso.nodes['21:1/*'] = {
                packetType: '2+',
                packetPassword: 'WILDCARD',
            };
            await refusedRule(
                { to: 'SysOp', copyTo: addr4D(POINT_UNKNOWN) },
                /needs a "nodes" entry that names it/
            );
        });

        it('a point of the board is never sent with a wildcard entry\'s password, however "copyTo" is written', async () => {
            const nodes = config.scannerTossers.ftn_bso.nodes;
            nodes['21:1/*'] = { packetType: '2+', packetPassword: 'WILDCARD' };
            nodes['21:1/121.9@fsxnet'] = { packetType: '2+', packetPassword: 'OWN' };

            //  written as its entry is: sent at that entry, with its password
            setRules([{ to: 'SysOp', copyTo: '21:1/121.9@fsxnet' }]);
            const { stats } = await fromHub([netmail('own entry', { from: ELSEWHERE })]);
            assert.equal(stats.carbonCopyCount, 1);
            const sent = await packetsFor(POINT_UNKNOWN);
            assert.equal(sent.length, 1);
            assert.equal(sent[0].header.password, 'OWN');

            //  written otherwise, the wildcard is the entry that matches
            //  best: refused, and not sent with the wildcard's password
            for (const copyTo of [
                '21:1/121.9',
                '21:1/121.9@FSXNET',
                '21:1/121.9@othernet',
            ]) {
                resetDirs();
                await refusedRule(
                    { to: 'SysOp', copyTo },
                    /the "nodes" entry that names the point is not the one that matches/
                );
            }
        });

        it('an address of the board itself', async () => {
            await refusedRule(
                { to: 'SysOp', copyTo: addr4D(LOCAL) },
                /address of this system/
            );
            await refusedRule(
                { to: 'SysOp', copyTo: addr4D(LOCAL_OTHER) },
                /address of this system/
            );
        });

        it('a network that is not configured, or not the one the copy leaves in', async () => {
            await refusedRule(
                { to: 'SysOp', network: 'nonet', copyTo: addr4D(POINT) },
                /network "nonet" is not configured/
            );
            await refusedRule(
                { to: 'SysOp', network: 'othernet', copyTo: addr4D(POINT) },
                /leaves in network "fsxnet", not "othernet"/
            );
        });

        it('a rule that cannot be read', async () => {
            await refusedRule({ to: 'SysOp' }, /"copyTo" is missing/);
            await refusedRule(
                { to: 'SysOp', copyTo: 'my point' },
                /not a full FTN address/
            );
        });

        it('keeps the good rules beside a refused one, and says which are in use', async () => {
            setRules([{ to: 'SysOp', copyTo: '77:1/1' }, TO_POINT]);
            mod.logCarbonCopyDiagnostics();
            assert.equal(warnings(/rule 1 is not used/).length, 1);
            assert.equal(warnings(/rule 2 is not used/).length, 0);
            const [inUse] = infos(/NetMail carbon copy: 1 rule\(s\) in use/);
            assert.ok(inUse);
            assert.deepEqual(inUse.a[0].rules, ['sysop (fsxnet) -> 21:1/121.1']);

            const { stats } = await fromHub([netmail('good rule', { from: ELSEWHERE })]);
            assert.equal(stats.carbonCopyCount, 1);
        });

        it('takes a point of the board with an entry but no routeNetMail', async () => {
            //  at its own entry, not at the hub the route for the zone names
            setRules([{ to: 'SysOp', copyTo: addr4D(POINT_PLAIN) }]);
            const { stats } = await fromHub([
                netmail('plain point', { from: ELSEWHERE }),
            ]);
            assert.equal(stats.carbonCopyCount, 1);
            assert.equal((await packetsFor(POINT_PLAIN)).length, 1);
            assert.equal((await packetsFor(HUB)).length, 0);
        });

        it('warns at load about a "to" that is not the user name of anybody', () => {
            for (const [to, expectWarning] of [
                ['SysOp', false],
                ['sysop', false],
                ['Other', false],
                ['Sam SysOp', true], //  a real name
                ['Postmaster', true], //  an alias
                ['Nobody', true],
                ['locked', false], //  the lookup failed: says nothing of the rule
            ]) {
                logged.length = 0;
                mod._carbonCopyWarned = undefined;
                setRules([{ to, copyTo: addr4D(POINT) }]);
                mod.logCarbonCopyDiagnostics();
                assert.equal(
                    warnings(/rule 1: "to" is not the user name of anybody/).length,
                    expectWarning ? 1 : 0,
                    to
                );
                //  kept either way: it copies once there is such a user
                assert.equal(infos(/1 rule\(s\) in use/).length, 1, to);
            }
        });

        it('finds a user at load whose name has a capital that is not ASCII', async () => {
            setRules([{ to: 'Émile', copyTo: addr4D(POINT) }]);
            mod.logCarbonCopyDiagnostics();
            assert.equal(warnings(/"to" is not the user name of anybody/).length, 0);
            assert.equal(infos(/1 rule\(s\) in use/).length, 1);

            //  and copies the NetMail delivered to that user
            const { err, stats } = await fromHub([
                netmail('accented', {
                    from: ELSEWHERE,
                    //  the packet header is CP437: É is 0x90
                    toName: Buffer.from([0x90]).toString('latin1') + 'mile',
                }),
            ]);
            assert.ok(!err, err && err.message);
            assert.equal(stats.carbonCopyCount, 1);
            assert.equal((await packetsFor(POINT)).length, 1);
        });

        it('says nothing at load when there is no carbonCopy', () => {
            mod.logCarbonCopyDiagnostics();
            assert.deepEqual(logged, []);
        });
    });

    // ─── 5: only what arrives from now on ────────────────────────────────────

    describe('safeguard 5: only mail that arrives after the rule is switched on', () => {
        it('sends nothing for the mail already in the board', async () => {
            const old = netmail('before the rule', { from: ELSEWHERE });
            await fromHub([old]);
            assert.equal(messageCount(), 1);

            setRules([TO_POINT]);
            mod.logCarbonCopyDiagnostics();
            assert.deepEqual(outboundFiles(), [], 'switching it on sends nothing');

            const fresh = netmail('after the rule', { from: ELSEWHERE });
            const { stats } = await fromHub([fresh]);
            assert.equal(stats.carbonCopyCount, 1);
            const out = await readOutbound();
            assert.equal(out.length, 1);
            assert.equal(out[0].messages[0].subject, fresh.subject);
        });

        it('sends nothing for a message tossed again', async () => {
            const old = netmail('tossed twice', { from: ELSEWHERE });
            await fromHub([old]);

            setRules([TO_POINT]);
            const { err, stats } = await fromHub([old]);
            assert.ok(!err, err && err.message);
            assert.equal(messageCount(), 1);
            assert.equal(stats.areaDuplicates.private_mail, 1);
            assert.equal(stats.carbonCopyCount, 0);
            assert.deepEqual(outboundFiles(), []);
        });

        it('sends nothing for a message without a MSGID tossed again', async () => {
            //  known again by what it says, not by its MSGID
            const old = netmail('no msgid', { from: ELSEWHERE, noMsgId: true });
            await fromHub([old]);

            setRules([TO_POINT]);
            const { stats } = await fromHub([old]);
            assert.equal(messageCount(), 1);
            assert.equal(stats.areaDuplicates.private_mail, 1);
            assert.equal(stats.carbonCopyCount, 0);
            assert.deepEqual(outboundFiles(), []);
        });

        it('sends one copy when the same packet is tossed twice with the rule on', async () => {
            setRules([TO_POINT]);
            const m = netmail('again', { from: ELSEWHERE });
            const first = await fromHub([m]);
            const second = await fromHub([m]);
            assert.equal(first.stats.carbonCopyCount, 1);
            assert.equal(second.stats.carbonCopyCount, 0);
            assert.equal(outboundPackets().length, 1);
        });
    });
});
