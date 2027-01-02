'use strict';

//
//  oputil fb subs — the file area side of "oputil mb subs" (#752).
//
//  The command is the one oputil_mb_subs.test.js covers; what is pinned here
//  is that "fb" shows and removes the subscriptions of file areas and only
//  those, and that a downlink the operator configured is not passed off as
//  removable.
//
//  These run oputil as a real process, as oputil_mb_subs.test.js does.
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

const NODE = '1:218/705';

describe('oputil fb subs', function () {
    this.timeout(60000);

    let tmpDir;

    before(async () => {
        tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'enigma_oputil_fbsubs_'));
    });

    after(async () => {
        await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    function runOputil(root, args, tool = 'fb') {
        try {
            const out = execFileSync(
                process.execPath,
                ['./oputil.js', '-c', `${root}${path.sep}`, tool, 'subs', ...args],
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

    //  A throwaway board with one file echo; |subscriptions| are
    //  [ kind, areaTag, address ]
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
                messageNetworks: {
                    ftn: {
                        networks: { testnet: { localAddress: "1:218/700", defaultZone: 1 } }
                    }
                }
                scannerTossers: {
                    ftn_bso: {
                        ticAreas: {
                            TEST_FILE: {
                                network: "testnet"
                                uplinks: [ "1:218/701" ]
                                downlinks: [ "218/703" ]
                                fileFix: true
                            }
                        }
                    }
                }
            }`
        );

        const first = runOputil(root, ['list']);
        assert.equal(first.code, 0, first.out);

        const systemDb = new Database(path.join(root, 'db', 'system.sqlite3'));
        for (const [kind, areaTag, address] of subscriptions) {
            links.addSubscription(
                { kind, network: 'testnet', areaTag, address, addedBy: 'test' },
                { db: systemDb, msgDb: null, config: {} }
            );
        }
        systemDb.close();
        return root;
    }

    function rowsOf(root) {
        const systemDb = new Database(path.join(root, 'db', 'system.sqlite3'), {
            readonly: true,
        });
        const rows = links
            .listSubscriptions({}, systemDb)
            .map(s => `${s.kind} ${s.areaTag} ${s.address}`);
        systemDb.close();
        return rows;
    }

    it('says so when there are none', async () => {
        const root = await makeFixture('none');
        const { code, out } = runOputil(root, ['list']);
        assert.equal(code, 0);
        assert.match(out, /No file area subscriptions/);
    });

    it('lists the file areas and not the message areas, and the other way round', async () => {
        const root = await makeFixture('list', [
            [links.Kinds.File, 'TEST_FILE', NODE],
            [links.Kinds.File, 'GONE', NODE],
            [links.Kinds.Echo, 'TEST_ECHO', NODE],
        ]);
        const { code, out } = runOputil(root, ['list']);

        assert.equal(code, 0, out);
        assert.match(out, /testnet\s+TEST_FILE\s+1:218\/705\s/);
        assert.match(out, /testnet\s+GONE\s+1:218\/705\s.*\[area not configured\]/);
        assert.doesNotMatch(out, /TEST_ECHO/);
        assert.match(out, /2 subscriptions, added to the downlinks configured/);
        assert.match(out, /oputil fb subs prune --yes/);

        const mb = runOputil(root, ['list'], 'mb');
        assert.match(mb.out, /TEST_ECHO/);
        assert.doesNotMatch(mb.out, /TEST_FILE/);
    });

    it('rm stays behind --yes, and removes the file area subscription only', async () => {
        const root = await makeFixture('rm', [
            [links.Kinds.File, 'TEST_FILE', NODE],
            [links.Kinds.Echo, 'TEST_FILE', NODE],
        ]);

        const dry = runOputil(root, ['rm', 'testnet', 'test_file', NODE]);
        assert.equal(dry.code, 0, dry.out);
        assert.match(dry.out, /Would remove 1:218\/705 in TEST_FILE/);
        assert.equal(rowsOf(root).length, 2);

        const done = runOputil(root, ['rm', 'testnet', 'test_file', NODE, '--yes']);
        assert.equal(done.code, 0, done.out);
        assert.match(done.out, /Removed 1:218\/705 in TEST_FILE/);
        assert.deepEqual(rowsOf(root), ['echo TEST_FILE 1:218/705']);
    });

    it('rm of a downlink the operator configured says where it is', async () => {
        const root = await makeFixture('configured');
        const { code, out } = runOputil(root, [
            'rm',
            'testnet',
            'TEST_FILE',
            '1:218/703',
        ]);
        assert.notEqual(code, 0);
        assert.match(out, /No subscription of 1:218\/703 to TEST_FILE/);
        assert.match(out, /among the downlinks configured for the area/);
    });

    it('prune removes only what is for an area that is not in ticAreas', async () => {
        const root = await makeFixture('prune', [
            [links.Kinds.File, 'TEST_FILE', NODE],
            [links.Kinds.File, 'GONE', NODE],
            [links.Kinds.Echo, 'GONE', NODE],
        ]);
        const { code, out } = runOputil(root, ['prune', '--yes']);
        assert.equal(code, 0, out);
        assert.match(out, /Removed 1:218\/705 in GONE/);
        assert.deepEqual(rowsOf(root), [
            'echo GONE 1:218/705',
            'file TEST_FILE 1:218/705',
        ]);
    });

    it('is a usage error without an action', async () => {
        const root = await makeFixture('usage');
        const { code, out } = runOputil(root, []);
        assert.notEqual(code, 0);
        assert.match(out, /usage: oputil\.js fb/);
    });
});
