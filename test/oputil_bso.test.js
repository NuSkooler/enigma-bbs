'use strict';

//
//  oputil bso — the command layer.
//
//  The spool methods underneath are covered in binkp_bso_spool.test.js. What
//  is only reachable from here is the CLI contract itself: that a destructive
//  command stays behind --yes, that a busy node is reported rather than
//  passed off as "nothing to do", and that failures exit non-zero with
//  something an operator can read.
//
//  These run oputil as a real process. |argv| is bound from process.argv when
//  oputil_common is first required, so exercising the handlers in-process
//  would mean rebuilding the module tree per case with a doctored argv --
//  more machinery than the thing under test. test/server_listen.test.js
//  already shells out this way.
//

const { strict: assert } = require('assert');
const { execFileSync } = require('child_process');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { skipWithoutSymlinks } = require('./helpers/symlinks.js');

const REPO_ROOT = path.join(__dirname, '..');

//  A path as a quoted HJSON string: a Windows path has backslashes to escape
const hjsonPath = (...parts) => JSON.stringify(path.join(...parts));

//  net=0x00da=218 node=0x02bd=701 -> 00da02bd
const NODE = '1:218/701';
const FLOW_NAME = '00da02bd.clo';

describe('oputil bso', function () {
    //  Each case spawns node and opens the databases; a handful of those is
    //  still fast, but nowhere near mocha's default 2s.
    this.timeout(30000);

    let tmpDir;

    before(async () => {
        tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'enigma_oputil_bso_'));
    });

    after(async () => {
        await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    //
    //  A throwaway config plus an outbound holding one real file and one whose
    //  file is gone. |outbound| is the base; the default network's directory
    //  is the "outbound" beneath it.
    //
    async function makeFixture(name, { extra = '' } = {}) {
        const root = path.join(tmpDir, name);
        const flowDir = path.join(root, 'ob', 'outbound');
        for (const d of [path.join(root, 'db'), path.join(root, 'logs'), flowDir]) {
            await fsp.mkdir(d, { recursive: true });
        }

        const realFile = path.join(root, 'real.pkt');
        const goneFile = path.join(root, 'vanished.zip');
        await fsp.writeFile(realFile, 'PKTDATA');

        const flowPath = path.join(flowDir, FLOW_NAME);
        await fsp.writeFile(flowPath, `^${realFile}\n^${goneFile}\n`);

        await fsp.writeFile(
            path.join(root, 'config.hjson'),
            `{
                general: { boardName: "Test BBS" }
                paths: { db: ${hjsonPath(root, 'db')}, logs: ${hjsonPath(root, 'logs')} }
                loginServers: { telnet: { enabled: false }, ssh: { enabled: false } }
                messageNetworks: {
                    ftn: { networks: { testnet: { localAddress: "1:218/700", defaultZone: 1 } } }
                }
                scannerTossers: {
                    ftn_bso: {
                        defaultNetwork: "testnet"
                        paths: { outbound: ${hjsonPath(root, 'ob')} }
                        ${extra}
                    }
                }
            }`
        );

        return { root, flowPath, realFile, goneFile };
    }

    //  oputil's getConfigPath() concatenates rather than joins, so the config
    //  path has to carry its own trailing separator.
    function runOputil(root, args) {
        try {
            const out = execFileSync(
                process.execPath,
                ['./oputil.js', '-c', `${root}${path.sep}`, 'bso', ...args],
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

    // ── 1. the --yes gate ─────────────────────────────────────────────────────

    it('prune without --yes leaves the flow file byte for byte as it was', async () => {
        //  The one case worth having even if there were no others: a
        //  regression here makes a destructive command destructive by default.
        const { root, flowPath, goneFile } = await makeFixture('gate');
        const before = await fsp.readFile(flowPath, 'utf8');

        const { code, out } = runOputil(root, ['prune', NODE]);

        assert.equal(code, 0);
        assert.ok(out.includes(goneFile), 'it should still say what it would remove');
        assert.match(out, /--yes/, 'and how to actually do it');
        assert.equal(
            await fsp.readFile(flowPath, 'utf8'),
            before,
            'nothing may have been written'
        );
    });

    // ── 2. the write path ─────────────────────────────────────────────────────

    it('prune --yes removes the missing entry and keeps the rest', async () => {
        const { root, flowPath, realFile, goneFile } = await makeFixture('write');

        const { code, out } = runOputil(root, ['prune', NODE, '--yes']);

        assert.equal(code, 0);
        assert.match(out, /Removed/);

        const content = await fsp.readFile(flowPath, 'utf8');
        assert.ok(content.includes(realFile), 'the sendable entry must survive');
        assert.ok(!content.includes(goneFile), 'the missing one must be gone');
    });

    // ── 3. the node the poller hides ──────────────────────────────────────────

    it('status shows a node whose every entry has gone missing', async () => {
        //  getNodesWithPendingMail deliberately skips it, so it appears
        //  nowhere else. That is the whole reason this command exists.
        const { root } = await makeFixture('hidden');
        const otherFlow = path.join(root, 'ob', 'outbound', '00da02be.clo'); // 1:218/702
        await fsp.writeFile(otherFlow, `^${path.join(root, 'never_existed.zip')}\n`);

        const { code, out } = runOputil(root, ['status']);

        assert.equal(code, 0);
        assert.match(out, /1:218\/702/, 'the hidden node must be listed');
        assert.match(out, /never be sent/, 'and be called out as undeliverable');
    });

    it('status and list show a poll request (#1047), but not an empty hold file', async () => {
        const { root } = await makeFixture('poll');
        const dir = path.join(root, 'ob', 'outbound');
        const poll = path.join(dir, '00da02be.clo'); // 1:218/702
        await fsp.writeFile(poll, '');
        await fsp.writeFile(path.join(dir, '00da02bf.hlo'), ''); // 1:218/703

        const status = runOputil(root, ['status']);
        assert.equal(status.code, 0);
        assert.match(status.out, /Poll/, 'a Poll column');
        const row = status.out.split('\n').find(l => l.startsWith('1:218/702'));
        assert.ok(row, `the poll-only node is listed:\n${status.out}`);
        assert.match(row, /^1:218\/702\s+0\s+\S+\s+yes$/, row);
        assert.ok(!/1:218\/703/.test(status.out), 'hold is not a poll request');
        assert.match(status.out, /1 node has a poll request/);
        assert.match(status.out, /removed after a successful session/);

        const list = runOputil(root, ['list', '1:218/702']);
        assert.equal(list.code, 0);
        assert.match(list.out, /POLL\s+-\s+\S+\s+.*00da02be\.clo/);

        //  Prune never touches it.
        runOputil(root, ['prune', '1:218/702', '--yes']);
        assert.equal((await fsp.stat(poll)).size, 0);
    });

    it('status --stale marks nodes whose oldest entry is too old (#755)', async () => {
        const { root, realFile } = await makeFixture('stale');
        const dir = path.join(root, 'ob', 'outbound');
        const daysAgo = days => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
        await fsp.utimes(realFile, daysAgo(31), daysAgo(31));
        const recent = path.join(root, 'recent.pkt');
        await fsp.writeFile(recent, 'PKTDATA');
        await fsp.utimes(recent, daysAgo(29), daysAgo(29));
        await fsp.writeFile(path.join(dir, '00da02be.clo'), `^${recent}\n`); // 1:218/702

        const row = (out, node) => out.split('\n').find(l => l.startsWith(node));

        const marked = runOputil(root, ['status', '--stale', '30']);
        assert.equal(marked.code, 0, marked.out);
        assert.match(marked.out, /Poll\s+Stale\n/);
        assert.match(row(marked.out, NODE), /\s31d\s+yes$/);
        assert.match(row(marked.out, '1:218/702'), /\s29d\s*$/);
        assert.match(marked.out, /1 node has an entry more than 30 days old/);

        const plain = runOputil(root, ['status']);
        assert.ok(!/Stale|days old/.test(plain.out), plain.out);

        for (const args of [['--stale'], ['--stale', '0'], ['--stale', 'soon']]) {
            const bad = runOputil(root, ['status', ...args]);
            assert.notEqual(bad.code, 0, args.join(' '));
            assert.match(bad.out, /--stale needs a number of days/);
        }
    });

    it('list flags lines it cannot read, prints them safely, and hides ! lines', async () => {
        const { root, flowPath, realFile } = await makeFixture('unparsed');
        await fsp.writeFile(
            flowPath,
            `^${realFile}\n$weird\n^/x/bad\x1b[2Jname.pkt\n!${realFile}\n`
        );

        const list = runOputil(root, ['list', NODE]);
        assert.equal(list.code, 0);
        assert.match(list.out, /UNKNOWN .*\$weird/);
        assert.match(list.out, /INVALID .*\\x1b\[2J/, 'control characters escaped');
        assert.ok(!list.out.includes('\x1b'), 'never written raw to the terminal');
        assert.match(list.out, /line 2: unrecognised leading character/);
        assert.match(list.out, /line 3: control character/);
        assert.equal(
            (
                list.out.match(
                    new RegExp(realFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')
                ) || []
            ).length,
            1,
            'the ! line is not listed as queued'
        );

        const status = runOputil(root, ['status']);
        assert.match(status.out, /2 flow file lines are not a directive and path/);

        await runOputil(root, ['prune', NODE, '--yes']);
        assert.ok(
            (await fsp.readFile(flowPath, 'latin1')).includes('$weird'),
            'never pruned'
        );
    });

    it('list shows a flow file linked into a protected directory as REFUSED, and prune leaves it', async function () {
        skipWithoutSymlinks(this);
        const { root, flowPath, realFile } = await makeFixture('linked');
        //  The config directory (|root|) is protected; the flow file links there.
        const target = path.join(root, 'linked-target.clo');
        await fsp.writeFile(target, `^${realFile}\n`);
        await fsp.unlink(flowPath);
        await fsp.symlink(target, flowPath);

        const list = runOputil(root, ['list', NODE]);
        assert.equal(list.code, 0);
        assert.ok(list.out.includes(`REFUSED`), list.out);
        assert.ok(list.out.includes(`${flowPath}  ->  ${target}`), list.out);
        assert.match(list.out, /not read, sent from or changed/);

        const status = runOputil(root, ['status']);
        assert.match(status.out, /1 flow file is a link into ENiGMA's configuration/);

        runOputil(root, ['prune', NODE, '--yes']);
        assert.ok((await fsp.lstat(flowPath)).isSymbolicLink());
        assert.equal(await fsp.readFile(target, 'utf8'), `^${realFile}\n`);
    });

    // ── 4. the scripting contract ─────────────────────────────────────────────

    it('exits non-zero and prints usage for an address it cannot parse', async () => {
        const { root } = await makeFixture('badaddr');

        const { code, out } = runOputil(root, ['list', 'not-an-address']);

        assert.notEqual(code, 0, 'a bad argument must not look like success');
        assert.match(out, /usage: oputil\.js bso/);
    });

    // ── 5. the config guard ───────────────────────────────────────────────────

    it('explains an unconfigured outbound instead of dumping a stack trace', async () => {
        const { root } = await makeFixture('noconfig');
        const cfgPath = path.join(root, 'config.hjson');
        const cfg = await fsp.readFile(cfgPath, 'utf8');
        await fsp.writeFile(cfgPath, cfg.replace(/outbound: "[^"]*"/, 'outbound: null'));

        const { code, out } = runOputil(root, ['status']);

        assert.notEqual(code, 0);
        assert.match(out, /paths\.outbound/, 'it should name what is missing');
        assert.ok(!/at .*\.js:\d+/.test(out), `expected no stack trace, got:\n${out}`);
    });

    // ── 6. the companion TIC (#862) ───────────────────────────────────────────

    it('prune takes the TIC announcing a payload that has gone', async () => {
        //  End to end through the real CLI, because the defect was that this
        //  path and ftn_bso's dequeue disagreed about whether companions
        //  exist. A downlink collecting the leftover TIC gets an announcement
        //  for a file we never send -- #735 done to somebody else.
        const { root } = await makeFixture('companion');
        const flowDir = path.join(root, 'ob', 'outbound');
        const flowPath = path.join(flowDir, FLOW_NAME);

        const gonePayload = path.join(root, 'filebase', 'NODELIST.246');
        const ticPath = path.join(flowDir, '0a1b2c3d.tic');
        await fsp.writeFile(ticPath, 'Area NODELIST\r\nFile NODELIST.246\r\n');
        await fsp.writeFile(flowPath, `${gonePayload}\n^${ticPath}\n`);

        const { code, out } = runOputil(root, ['prune', NODE, '--yes']);

        assert.equal(code, 0);

        const content = await fsp.readFile(flowPath, 'utf8').catch(() => '');
        assert.ok(!content.includes(gonePayload), 'the missing payload must go');
        assert.ok(!content.includes(ticPath), 'and the TIC announcing it');

        assert.equal(
            await fsp
                .access(ticPath)
                .then(() => true)
                .catch(() => false),
            false,
            'the generated TIC must be unlinked, not left in the outbound'
        );

        assert.ok(
            out.includes(ticPath),
            `the operator must be told the TIC went too, got:\n${out}`
        );
        assert.match(out, /TIC announcing it/, 'and why it went');
    });

    // ── 7. a live system holding the lock ─────────────────────────────────────

    it('changes nothing while another process holds the node .bsy lock', async () => {
        //  This is the one the review caught: oputil is its own process, so
        //  the in-process write chain says nothing about what the running BBS
        //  is doing. Only the FTS-5005 lock does.
        const bsoLock = require('../core/bso_lock');

        //  A short wait so the case does not sit out the 5s default.
        const { root, flowPath, goneFile } = await makeFixture('busy', {
            extra: 'flowLockTimeoutMs: 250',
        });
        const before = await fsp.readFile(flowPath, 'utf8');

        const bsyPath = bsoLock.bsyPathForFlowFile(flowPath);
        assert.equal(
            await bsoLock.acquire(bsyPath, { staleMaxAgeMs: 600000 }),
            true,
            'the test could not take the lock it means to hold'
        );

        let result;
        try {
            result = runOputil(root, ['prune', NODE, '--yes']);
        } finally {
            await bsoLock.release(bsyPath);
        }

        assert.equal(result.code, 0, 'a busy node is a deferral, not a failure');
        assert.match(result.out, /busy/i, 'it must say why nothing happened');
        assert.ok(
            !/Removed/.test(result.out),
            `nothing may be claimed as removed, got:\n${result.out}`
        );
        assert.equal(
            await fsp.readFile(flowPath, 'utf8'),
            before,
            'the flow file must be untouched'
        );

        //  ...and with the lock released it goes through.
        const after = runOputil(root, ['prune', NODE, '--yes']);
        assert.match(after.out, /Removed/);
        assert.ok(!(await fsp.readFile(flowPath, 'utf8')).includes(goneFile));
    });

    // ── 8. the configured stale lock age ──────────────────────────────────────

    //  A lock in no form of ours, so it is judged by its age alone
    //  (FTS-5005.003 §5.1), however long ago another mailer wrote it.
    async function leaveStaleLock(flowPath, ageMs) {
        const bsoLock = require('../core/bso_lock');
        const bsyPath = bsoLock.bsyPathForFlowFile(flowPath);
        await fsp.writeFile(bsyPath, 'OTHERMAILER\n');
        const then = new Date(Date.now() - ageMs);
        await fsp.utimes(bsyPath, then, then);
        return bsyPath;
    }

    it('takes over a .bsy older than the configured staleLockMaxAgeMs', async () => {
        //  makeSpool() used to leave the setting out, so oputil judged every
        //  lock by the 30 minute default whatever the config said.
        const { root, flowPath, goneFile } = await makeFixture('stale_configured', {
            extra: 'binkp: { staleLockMaxAgeMs: 60000 }\nflowLockTimeoutMs: 250',
        });
        const bsyPath = await leaveStaleLock(flowPath, 10 * 60 * 1000);

        const { code, out } = runOputil(root, ['prune', NODE, '--yes']);

        assert.equal(code, 0);
        assert.match(
            out,
            /Removed/,
            `the stale lock should have been taken over:\n${out}`
        );
        assert.ok(!(await fsp.readFile(flowPath, 'utf8')).includes(goneFile));
        await assert.rejects(fsp.stat(bsyPath), { code: 'ENOENT' });
    });

    it('still treats a .bsy younger than the default stale age as busy', async () => {
        //  The other side of it: with nothing configured, 10 minutes is not stale.
        const { root, flowPath } = await makeFixture('stale_default', {
            extra: 'flowLockTimeoutMs: 250',
        });
        const before = await fsp.readFile(flowPath, 'utf8');
        await leaveStaleLock(flowPath, 10 * 60 * 1000);

        const { code, out } = runOputil(root, ['prune', NODE, '--yes']);

        assert.equal(code, 0, 'a busy node is a deferral, not a failure');
        assert.match(out, /busy/i);
        assert.equal(await fsp.readFile(flowPath, 'utf8'), before);
    });
});
