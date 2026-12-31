'use strict';

//
//  oputil mb subs — the command layer over core/ftn_area_links.js (#752).
//
//  The table and the clean-up are covered in ftn_area_links.test.js. What is
//  only reachable from here is the CLI contract: that the subscriptions held
//  in the database can be seen, that removing one stays behind --yes, and
//  that a link the operator configured is not passed off as removable.
//
//  These run oputil as a real process, as oputil_bso.test.js does and for the
//  same reason.
//

const { strict: assert } = require('assert');
const { execFileSync } = require('child_process');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const Database = require('better-sqlite3');

const links = require('../core/ftn_area_links.js');

const REPO_ROOT = path.join(__dirname, '..');
const hjsonPath = (...parts) => JSON.stringify(path.join(...parts));

const HUB = '1:218/701';
const NODE = '1:218/705';

describe('oputil mb subs', function () {
    this.timeout(60000);

    let tmpDir;

    before(async () => {
        tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'enigma_oputil_subs_'));
    });

    after(async () => {
        await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    function runOputil(root, args) {
        try {
            const out = execFileSync(
                process.execPath,
                ['./oputil.js', '-c', `${root}${path.sep}`, 'mb', 'subs', ...args],
                { cwd: REPO_ROOT, encoding: 'utf8', stdio: 'pipe' }
            );
            return { code: 0, out };
        } catch (err) {
            return {
                code: err.status,
                out: `${err.stdout || ''}${err.stderr || ''}`,
            };
        }
    }

    //
    //  A throwaway board with one relayed echo. The databases are created by
    //  a first oputil run; |subscriptions| are then written as the robot will
    //  write them, each with a relay watermark as the tosser would have left.
    //
    async function makeFixture(name, subscriptions = []) {
        const root = path.join(tmpDir, name);
        for (const d of ['db', 'logs']) {
            await fsp.mkdir(path.join(root, d), { recursive: true });
        }
        await fsp.writeFile(
            path.join(root, 'config.hjson'),
            `{
                general: { boardName: "Test BBS" }
                paths: { db: ${hjsonPath(root, 'db')}, logs: ${hjsonPath(root, 'logs')} }
                loginServers: { telnet: { enabled: false }, ssh: { enabled: false } }
                messageConferences: {
                    testnet: {
                        name: "Test network"
                        desc: "Test network"
                        areas: {
                            test_general: { name: "General", desc: "General" }
                            test_number: { name: "Numbered", desc: "Numbered" }
                        }
                    }
                }
                messageNetworks: {
                    ftn: {
                        networks: { testnet: { localAddress: "1:218/700", defaultZone: 1 } }
                        areas: {
                            test_general: {
                                network: "testnet"
                                tag: "TEST_GEN"
                                uplinks: [ "${HUB}" ]
                                relay: true
                            }
                            //  a tag that is all digits, and an uplink
                            //  written without its zone
                            test_number: {
                                network: "testnet"
                                tag: "0420"
                                uplinks: [ "218/703" ]
                            }
                        }
                    }
                }
            }`
        );

        const first = runOputil(root, ['list']);
        assert.equal(first.code, 0, first.out);

        const systemDb = new Database(path.join(root, 'db', 'system.sqlite3'));
        const messageDb = new Database(path.join(root, 'db', 'message.sqlite3'));
        for (const [areaTag, address] of subscriptions) {
            links.addSubscription(
                {
                    kind: links.Kinds.Echo,
                    network: 'testnet',
                    areaTag,
                    address,
                    addedBy: 'test',
                },
                { db: systemDb, msgDb: messageDb, config: {} }
            );
            messageDb
                .prepare(
                    `INSERT OR IGNORE INTO message_area_last_scan (scan_toss, area_tag, message_id)
                     VALUES (?, 'test_general', 7);`
                )
                .run(links.relayScanToss(address));
        }
        systemDb.close();
        messageDb.close();
        return root;
    }

    function stateOf(root) {
        const systemDb = new Database(path.join(root, 'db', 'system.sqlite3'), {
            readonly: true,
        });
        const messageDb = new Database(path.join(root, 'db', 'message.sqlite3'), {
            readonly: true,
        });
        const state = {
            subscriptions: links
                .listSubscriptions({}, systemDb)
                .map(s => `${s.areaTag} ${s.address}`),
            watermarks: messageDb
                .prepare(
                    `SELECT scan_toss FROM message_area_last_scan
                     WHERE scan_toss LIKE 'ftn_bso_relay:%' ORDER BY scan_toss;`
                )
                .all()
                .map(r => r.scan_toss.split(':').slice(1).join(':')),
        };
        systemDb.close();
        messageDb.close();
        return state;
    }

    it('says so when there are none', async () => {
        const root = await makeFixture('none');
        const { code, out } = runOputil(root, ['list']);
        assert.equal(code, 0);
        assert.match(out, /No message area subscriptions/);
    });

    it('lists them, and marks one whose area is not configured', async () => {
        const root = await makeFixture('list', [
            ['TEST_GEN', NODE],
            ['GONE', NODE],
        ]);
        const { code, out } = runOputil(root, ['list']);

        assert.equal(code, 0, out);
        assert.match(
            out,
            /testnet\s+TEST_GEN\s+1:218\/705\s+\d{4}-\d\d-\d\d \d\d:\d\d\s+test\n/
        );
        assert.match(out, /testnet\s+GONE\s+1:218\/705\s.*\[area not configured\]/);
        assert.match(out, /2 subscriptions/);
        assert.match(out, /prune/);

        const filtered = runOputil(root, ['list', '--area', 'test_gen']);
        assert.match(filtered.out, /1 subscription,/);
        assert.doesNotMatch(filtered.out, /GONE/);
    });

    it('list takes --network and --address as text', async () => {
        const root = await makeFixture('filters', [
            ['TEST_GEN', NODE],
            ['TEST_GEN', '1:218/706'],
        ]);
        //  a network whose name is all digits: as a number it would be 7
        const systemDb = new Database(path.join(root, 'db', 'system.sqlite3'));
        links.addSubscription(
            {
                kind: links.Kinds.Echo,
                network: '007',
                areaTag: 'BOND',
                address: '7:7/7',
                addedBy: 'test',
            },
            { db: systemDb, msgDb: null, config: {} }
        );
        systemDb.close();

        const byNetwork = runOputil(root, ['list', '--network', '007']);
        assert.equal(byNetwork.code, 0, byNetwork.out);
        assert.match(byNetwork.out, /007\s+BOND\s+7:7\/7\s/);
        assert.match(byNetwork.out, /1 subscription,/);

        const byAddress = runOputil(root, ['list', '--address', '1:218/706']);
        assert.equal(byAddress.code, 0, byAddress.out);
        assert.match(byAddress.out, /TEST_GEN\s+1:218\/706\s/);
        assert.doesNotMatch(byAddress.out, /1:218\/705/);
        assert.match(byAddress.out, /1 subscription,/);
    });

    it('rm without --yes removes nothing', async () => {
        const root = await makeFixture('gate', [['TEST_GEN', NODE]]);
        const before = stateOf(root);

        const { code, out } = runOputil(root, ['rm', 'testnet', 'TEST_GEN', NODE]);

        assert.equal(code, 0, out);
        assert.match(out, /Would remove 1:218\/705 in TEST_GEN \(testnet\)/);
        assert.match(out, /--yes/);
        assert.deepEqual(stateOf(root), before);
    });

    it("rm --yes removes the subscription and the link's watermark", async () => {
        const root = await makeFixture('write', [
            ['TEST_GEN', NODE],
            ['TEST_GEN', '1:218/706'],
        ]);

        const { code, out } = runOputil(root, [
            'rm',
            'testnet',
            'test_gen',
            '1:218/705.0',
            '--yes',
        ]);

        assert.equal(code, 0, out);
        assert.match(out, /Removed 1:218\/705 in TEST_GEN/);
        assert.match(out, /relay watermarks cleared: 1/);
        assert.deepEqual(stateOf(root), {
            subscriptions: ['TEST_GEN 1:218/706'],
            watermarks: ['1:218/706'],
        });
    });

    it('rm of a link the operator configured says where it is', async () => {
        const root = await makeFixture('configured', [['TEST_GEN', NODE]]);
        const before = stateOf(root);

        const { code, out } = runOputil(root, [
            'rm',
            'testnet',
            'TEST_GEN',
            HUB,
            '--yes',
        ]);

        assert.notEqual(code, 0);
        assert.match(out, /No subscription of 1:218\/701/);
        assert.match(out, /edit the configuration/);
        assert.deepEqual(stateOf(root), before);
    });

    it('rm takes an area tag that is all digits as it was typed', async () => {
        const root = await makeFixture('digits', [['0420', NODE]]);

        const { code, out } = runOputil(root, ['rm', 'testnet', '0420', NODE, '--yes']);

        assert.equal(code, 0, out);
        assert.match(out, /Removed 1:218\/705 in 0420 \(testnet\)/);
        assert.deepEqual(stateOf(root).subscriptions, []);
    });

    it('rm knows a configured uplink written without its zone', async () => {
        const root = await makeFixture('zoneless');

        const { code, out } = runOputil(root, [
            'rm',
            'testnet',
            '0420',
            '1:218/703',
            '--yes',
        ]);

        assert.notEqual(code, 0);
        assert.match(out, /No subscription of 1:218\/703/);
        assert.match(out, /edit the configuration/);
    });

    it('rm without all three of network, area and address is a usage error', async () => {
        const root = await makeFixture('usage', [['TEST_GEN', NODE]]);
        const before = stateOf(root);

        const { code, out } = runOputil(root, ['rm', 'TEST_GEN', NODE, '--yes']);

        assert.notEqual(code, 0);
        assert.match(out, /usage: oputil\.js mb/);
        assert.deepEqual(stateOf(root), before);
    });

    it('prune removes only what is for an area that is not configured', async () => {
        const root = await makeFixture('prune', [
            ['TEST_GEN', NODE],
            ['GONE', NODE],
        ]);

        const dry = runOputil(root, ['prune']);
        assert.equal(dry.code, 0, dry.out);
        assert.match(dry.out, /Would remove 1:218\/705 in GONE/);
        assert.equal(stateOf(root).subscriptions.length, 2);

        const { code, out } = runOputil(root, ['prune', '--yes']);
        assert.equal(code, 0, out);
        assert.match(out, /Removed 1:218\/705 in GONE/);
        assert.match(
            out,
            /the area is not configured.*cleared if the node subscribes again/
        );
        assert.deepEqual(stateOf(root).subscriptions, ['TEST_GEN 1:218/705']);
        assert.deepEqual(
            stateOf(root).watermarks,
            ['1:218/705'],
            'the link of the configured area is untouched'
        );

        assert.match(
            runOputil(root, ['prune']).out,
            /Every subscription is for a configured area/
        );
    });
});
