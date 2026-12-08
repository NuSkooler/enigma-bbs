'use strict';

//
//  oputil ssh create: the steps behind the prompts. Where the host key goes
//  (the configured loginServers.ssh.privateKeyPem, install-relative by
//  default), that it is written 0600, that an existing key is only replaced
//  when asked, and that the result loads in the server's ssh2 stack exactly
//  as core/servers/login/ssh.js loads it.
//

const { strict: assert } = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const ssh2 = require('ssh2');

const REPO_ROOT = path.join(__dirname, '..');
const PASSPHRASE = 'correct horse';

//  Read and handed over the way SSHServerModule.createServer() does.
function loadLikeServer(keyPath, passphrase) {
    return new ssh2.Server({
        hostKeys: [{ key: fs.readFileSync(keyPath), passphrase }],
    });
}

function createHostKeyAsync(sshKey, opts) {
    return new Promise((resolve, reject) =>
        sshKey.createHostKey(opts, err => (err ? reject(err) : resolve()))
    );
}

const checkMode = 'win32' !== process.platform;

describe('oputil ssh create', function () {
    //  2048 bit RSA generation is quick, but not mocha's-default-2s quick
    //  on a loaded machine.
    this.timeout(30000);

    let sshKey;
    let tmpDir;

    before(async () => {
        //  oputil_common pulls in config/database modules; load it lazily
        sshKey = require('../core/oputil/oputil_ssh_key.js');
        tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'enigma_oputil_ssh_'));
    });

    after(async () => {
        await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    describe('getHostKeyPath()', () => {
        let savedCwd;

        beforeEach(() => {
            savedCwd = process.cwd();
        });

        afterEach(() => {
            process.chdir(savedCwd);
        });

        it('uses the install-relative default wherever it is run from', () => {
            const defaults = require('../core/config_default.js')();
            process.chdir(tmpDir);
            assert.equal(
                sshKey.getHostKeyPath(defaults),
                path.join(REPO_ROOT, 'config', 'security', 'ssh_private_key.pem')
            );
        });

        it('uses a configured privateKeyPem', () => {
            const keyPath = path.join(tmpDir, 'elsewhere', 'host.pem');
            assert.equal(
                sshKey.getHostKeyPath({
                    loginServers: { ssh: { privateKeyPem: keyPath } },
                }),
                keyPath
            );
        });

        it('resolves a relative privateKeyPem against the working directory, as the server reads it', () => {
            process.chdir(tmpDir);
            assert.equal(
                sshKey.getHostKeyPath({
                    loginServers: { ssh: { privateKeyPem: 'keys/host.pem' } },
                }),
                path.join(fs.realpathSync(tmpDir), 'keys', 'host.pem')
            );
        });

        it('returns null when privateKeyPem is not set', () => {
            assert.equal(sshKey.getHostKeyPath({ loginServers: { ssh: {} } }), null);
            assert.equal(sshKey.getHostKeyPath({}), null);
        });
    });

    describe('createHostKey()', () => {
        it('writes a 0600 key the server loads with the passphrase, creating the directory 0700', async () => {
            const keyPath = path.join(tmpDir, 'new', 'security', 'ssh_private_key.pem');
            await createHostKeyAsync(sshKey, { keyPath, passphrase: PASSPHRASE });

            if (checkMode) {
                assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
                assert.equal(fs.statSync(path.dirname(keyPath)).mode & 0o777, 0o700);
                assert.equal(fs.statSync(path.join(tmpDir, 'new')).mode & 0o777, 0o700);
            }

            //  the same form as `openssl rsa -aes128 -traditional`
            const lines = fs.readFileSync(keyPath, 'utf8').split('\n');
            assert.equal(lines[0], '-----BEGIN RSA PRIVATE KEY-----');
            assert.equal(lines[1], 'Proc-Type: 4,ENCRYPTED');
            assert.match(lines[2], /^DEK-Info: AES-128-CBC,[0-9A-F]{32}$/);

            const parsed = ssh2.utils.parseKey(fs.readFileSync(keyPath), PASSPHRASE);
            assert.ok(!(parsed instanceof Error), parsed.message);
            assert.equal(parsed.type, 'ssh-rsa');

            assert.doesNotThrow(() => loadLikeServer(keyPath, PASSPHRASE));
        });

        it('leaves the mode of an existing directory alone', async () => {
            const dir = path.join(tmpDir, 'existing-dir');
            await fsp.mkdir(dir);
            await fsp.chmod(dir, 0o755);

            await createHostKeyAsync(sshKey, {
                keyPath: path.join(dir, 'host.pem'),
                passphrase: PASSPHRASE,
            });

            if (checkMode) {
                assert.equal(fs.statSync(dir).mode & 0o777, 0o755);
            }
        });

        it('uses the passphrase as typed, edge spaces and all', async () => {
            const keyPath = path.join(tmpDir, 'as-typed', 'host.pem');
            const spaced = ' spaced passphrase ';
            await createHostKeyAsync(sshKey, { keyPath, passphrase: spaced });

            assert.doesNotThrow(() => loadLikeServer(keyPath, spaced));
            assert.throws(() => loadLikeServer(keyPath, spaced.trim()));
        });

        it('produces a key the server refuses with the wrong passphrase or none', async () => {
            const keyPath = path.join(tmpDir, 'wrongpass', 'host.pem');
            await createHostKeyAsync(sshKey, { keyPath, passphrase: PASSPHRASE });

            assert.throws(() => loadLikeServer(keyPath, 'not the passphrase'));
            assert.throws(() => loadLikeServer(keyPath, undefined));
        });

        it('leaves an existing key alone unless told to replace it', async () => {
            const keyPath = path.join(tmpDir, 'existing', 'host.pem');
            await fsp.mkdir(path.dirname(keyPath), { recursive: true });
            await fsp.writeFile(keyPath, 'OLD KEY');

            await assert.rejects(
                createHostKeyAsync(sshKey, { keyPath, passphrase: PASSPHRASE }),
                err => 'EEXIST' === err.code
            );
            assert.equal(await fsp.readFile(keyPath, 'utf8'), 'OLD KEY');
        });

        it('replaces an existing key when told to, leaving it 0600 and no temporary file', async () => {
            const dir = path.join(tmpDir, 'replace');
            const keyPath = path.join(dir, 'host.pem');
            await fsp.mkdir(dir, { recursive: true });
            await fsp.writeFile(keyPath, 'OLD KEY', { mode: 0o644 });
            await fsp.chmod(keyPath, 0o644);

            await createHostKeyAsync(sshKey, {
                keyPath,
                passphrase: PASSPHRASE,
                replace: true,
            });

            assert.notEqual(await fsp.readFile(keyPath, 'utf8'), 'OLD KEY');
            if (checkMode) {
                assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
            }
            assert.deepEqual(await fsp.readdir(dir), ['host.pem']);
            assert.doesNotThrow(() => loadLikeServer(keyPath, PASSPHRASE));
        });
    });

    (checkMode ? describe : describe.skip)('symbolic links', () => {
        it('counts a dangling link as an existing key, and leaves it alone unless told to replace it', async () => {
            const dir = path.join(tmpDir, 'dangling');
            const keyPath = path.join(dir, 'host.pem');
            await fsp.mkdir(dir);
            await fsp.symlink(path.join(dir, 'gone.pem'), keyPath);

            assert.deepEqual(sshKey.getExistingTarget(keyPath), {
                isSymbolicLink: true,
                linkTarget: path.join(dir, 'gone.pem'),
                uid: fs.lstatSync(keyPath).uid,
            });

            await assert.rejects(
                createHostKeyAsync(sshKey, { keyPath, passphrase: PASSPHRASE }),
                err => 'EEXIST' === err.code
            );
            assert.ok(fs.lstatSync(keyPath).isSymbolicLink());

            await createHostKeyAsync(sshKey, {
                keyPath,
                passphrase: PASSPHRASE,
                replace: true,
            });
            assert.ok(fs.lstatSync(keyPath).isFile());
            assert.doesNotThrow(() => loadLikeServer(keyPath, PASSPHRASE));
        });

        it('replaces a link with a new file, leaving the file it pointed to alone', async () => {
            const dir = path.join(tmpDir, 'live-link');
            const target = path.join(dir, 'real.pem');
            const keyPath = path.join(dir, 'host.pem');
            await fsp.mkdir(dir);
            await fsp.writeFile(target, 'OLD KEY');
            await fsp.symlink(target, keyPath);

            await createHostKeyAsync(sshKey, {
                keyPath,
                passphrase: PASSPHRASE,
                replace: true,
            });

            assert.ok(fs.lstatSync(keyPath).isFile());
            assert.equal(await fsp.readFile(target, 'utf8'), 'OLD KEY');
        });
    });

    describe('getExistingTarget()', () => {
        it('returns null for nothing, and the owner for a file', async () => {
            assert.equal(
                sshKey.getExistingTarget(path.join(tmpDir, 'nothing.pem')),
                null
            );

            const keyPath = path.join(tmpDir, 'plain.pem');
            await fsp.writeFile(keyPath, 'KEY');
            assert.deepEqual(sshKey.getExistingTarget(keyPath), {
                isSymbolicLink: false,
                uid: fs.statSync(keyPath).uid,
            });
        });
    });

    describe('getOwnershipHint()', () => {
        it('speaks up only when the old key had another owner', () => {
            assert.equal(sshKey.getOwnershipHint(null, 1000), null);
            assert.equal(sshKey.getOwnershipHint({ uid: 1000 }, 1000), null);
            assert.equal(sshKey.getOwnershipHint({ uid: 1000 }, undefined), null);

            const hint = sshKey.getOwnershipHint({ uid: 1001 }, 1000);
            assert.match(hint, /uid 1000/);
            assert.match(hint, /uid 1001/);
            assert.match(hint, /account the BBS runs under/);
        });
    });

    describe('getCreateQuestions()', () => {
        const keyPath = '/bbs/config/security/ssh_private_key.pem';
        const file = { isSymbolicLink: false, uid: 1000 };
        const names = qs => qs.map(q => q.name);
        const byName = (qs, name) => qs.find(q => q.name === name);

        it('asks again, defaulting to no, when a key exists', () => {
            const qs = sshKey.getCreateQuestions({
                keyPath,
                existing: file,
                force: false,
            });
            const replace = byName(qs, 'replaceExisting');
            assert.ok(replace);
            assert.equal(replace.type, 'confirm');
            assert.equal(replace.default, false);
            assert.ok(replace.message.includes(`${keyPath} already exists.`));

            //  declining the replace asks for no passphrase
            const passphrase = byName(qs, 'passphrase');
            assert.equal(
                passphrase.when({ createNew: true, replaceExisting: false }),
                false
            );
            assert.equal(
                passphrase.when({ createNew: true, replaceExisting: true }),
                true
            );
        });

        it('says when the key is a symbolic link, and to what', () => {
            const qs = sshKey.getCreateQuestions({
                keyPath,
                existing: {
                    isSymbolicLink: true,
                    linkTarget: '/elsewhere/key.pem',
                    uid: 0,
                },
                force: false,
            });
            assert.match(
                byName(qs, 'replaceExisting').message,
                /is a symbolic link to \/elsewhere\/key\.pem; replacing it writes a new file in its place/
            );
        });

        it('does not ask again with --force, or when there is no key', () => {
            for (const opts of [
                { existing: file, force: true },
                { existing: null, force: false },
            ]) {
                const qs = sshKey.getCreateQuestions({ keyPath, ...opts });
                assert.deepEqual(names(qs), [
                    'createNew',
                    'passphrase',
                    'passphraseConfirm',
                ]);
                assert.equal(byName(qs, 'passphrase').when({ createNew: true }), true);
            }
        });

        it('keeps the first confirmation, defaulting to no', () => {
            const qs = sshKey.getCreateQuestions({
                keyPath,
                existing: file,
                force: true,
            });
            assert.equal(qs[0].name, 'createNew');
            assert.equal(qs[0].type, 'confirm');
            assert.equal(qs[0].default, false);
            assert.equal(byName(qs, 'passphrase').when({ createNew: false }), false);
        });

        it('asks for the passphrase twice, masked', () => {
            const qs = sshKey.getCreateQuestions({
                keyPath,
                existing: null,
                force: false,
            });
            for (const name of ['passphrase', 'passphraseConfirm']) {
                const q = byName(qs, name);
                assert.equal(q.type, 'password');
                assert.ok(q.mask);
            }
            assert.match(byName(qs, 'passphrase').message, /SSH host key passphrase/);

            const validate = byName(qs, 'passphrase').validate;
            assert.match(validate('1234567'), /at least 8 characters/);
            assert.equal(validate('12345678'), true);
            assert.equal(validate('abc defg'), true);
            assert.match(validate(' 12345678'), /cannot start or end with a space/);
            assert.match(validate('12345678 '), /cannot start or end with a space/);
            assert.match(validate('12345678\t'), /cannot start or end with a space/);
        });
    });

    describe('checkKeyPhrases()', () => {
        it('needs at least 8 characters as typed and a matching confirmation', () => {
            assert.ok(sshKey.checkKeyPhrases('short', 'short'));
            assert.ok(sshKey.checkKeyPhrases('long enough', 'long enougH'));
            assert.equal(sshKey.checkKeyPhrases('long enough', 'long enough'), null);
        });

        it('refuses a passphrase that starts or ends with whitespace, rather than trimming it', () => {
            assert.match(
                sshKey.checkKeyPhrases(' long enough', ' long enough'),
                /cannot start or end with a space/
            );
            assert.match(
                sshKey.checkKeyPhrases('long enough ', 'long enough '),
                /cannot start or end with a space/
            );
            //  a confirmation with a stray space does not match
            assert.match(
                sshKey.checkKeyPhrases('long enough', 'long enough '),
                /do not match/
            );
        });
    });
});
