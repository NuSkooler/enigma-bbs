'use strict';

//
//  oputil fb rm with more than one target (#1131): an entry whose physical
//  file is already gone is removed like any other, and one that fails does not
//  keep the rest from being removed.
//
//  Driven as a real process against a scratch config, like
//  oputil_fb_scan.test.js.
//

const { strict: assert } = require('assert');
const { spawnSync } = require('child_process');
const fsp = require('fs/promises');
const fs = require('fs');
const path = require('path');
const os = require('os');
const Database = require('better-sqlite3');

const REPO_ROOT = path.join(__dirname, '..');
const FILES = ['A.TXT', 'B.TXT', 'C.TXT'];

describe('oputil fb rm', function () {
    this.timeout(60000);

    let tmpDir;
    let seq = 0;

    before(async () => {
        tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'enigma_fb_rm_'));
    });

    after(async () => {
        await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    function oputil(root, args) {
        const res = spawnSync(
            process.execPath,
            ['./oputil.js', '-c', `${root}${path.sep}`, ...args],
            { cwd: REPO_ROOT, encoding: 'utf8', killSignal: 'SIGKILL' }
        );
        return {
            code: res.status,
            out: `${res.stdout || ''}${res.stderr || ''}`,
        };
    }

    //  FILES, imported into one area
    async function makeFixture() {
        const root = path.join(tmpDir, `f${seq++}`);
        const storage = path.join(root, 'filebase', 'uploads');
        for (const d of [path.join(root, 'db'), path.join(root, 'logs'), storage]) {
            await fsp.mkdir(d, { recursive: true });
        }
        await fsp.writeFile(
            path.join(root, 'config.hjson'),
            JSON.stringify({
                general: { boardName: 'Remove Test' },
                paths: { db: path.join(root, 'db'), logs: path.join(root, 'logs') },
                loginServers: { telnet: { enabled: false }, ssh: { enabled: false } },
                fileBase: {
                    areaStoragePrefix: `${path.join(root, 'filebase')}/`,
                    storageTags: { uploads_main: 'uploads' },
                    areas: {
                        uploads: {
                            name: 'Uploads',
                            desc: 'Uploads',
                            storageTags: ['uploads_main'],
                        },
                    },
                },
            })
        );
        for (const name of FILES) {
            await fsp.writeFile(path.join(storage, name), `the contents of ${name}`);
        }

        const imported = oputil(root, ['fb', 'scan', 'uploads']);
        assert.equal(imported.code, 0, imported.out);
        assert.deepEqual(entries(root), FILES);
        return { root, storage };
    }

    function entries(root) {
        const db = new Database(path.join(root, 'db', 'file.sqlite3'));
        try {
            return db
                .prepare('SELECT file_name FROM file ORDER BY file_name')
                .all()
                .map(r => r.file_name);
        } finally {
            db.close();
        }
    }

    const stored = storage => fs.readdirSync(storage).sort();

    it('removes every entry when the physical file of the first is already gone', async () => {
        const { root, storage } = await makeFixture();
        await fsp.unlink(path.join(storage, 'A.TXT'));

        const { code, out } = oputil(root, ['fb', 'rm', ...FILES, '--phys-file']);

        assert.equal(code, 0, out);
        assert.deepEqual(entries(root), []);
        assert.deepEqual(stored(storage), []);
        assert.ok(!out.includes('Failed'), out);
        assert.ok(out.includes('3 removed, 0 failed'), out);
    });

    it('carries on past an entry that fails, and exits non-zero', async () => {
        const { root, storage } = await makeFixture();
        //  a directory in its place: unlink() fails, and not with ENOENT
        await fsp.unlink(path.join(storage, 'A.TXT'));
        await fsp.mkdir(path.join(storage, 'A.TXT'));

        const { code, out } = oputil(root, ['fb', 'rm', ...FILES, '--phys-file']);

        assert.notEqual(code, 0, out);
        assert.equal(out.match(/Failed: /g)?.length, 1, out);
        assert.ok(out.includes('2 removed, 1 failed'), out);
        assert.deepEqual(stored(storage), ['A.TXT']);
        assert.ok(!entries(root).includes('B.TXT'), out);
        assert.ok(!entries(root).includes('C.TXT'), out);
    });

    it('leaves the physical files without --phys-file', async () => {
        const { root, storage } = await makeFixture();

        const { code, out } = oputil(root, ['fb', 'rm', 'A.TXT', 'C.TXT']);

        assert.equal(code, 0, out);
        assert.deepEqual(entries(root), ['B.TXT']);
        assert.deepEqual(stored(storage), FILES);
    });
});
