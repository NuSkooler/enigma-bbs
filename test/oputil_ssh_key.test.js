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
        it('writes a 0600 key the server loads with the passphrase, creating the directory', async () => {
            const keyPath = path.join(tmpDir, 'new', 'security', 'ssh_private_key.pem');
            await createHostKeyAsync(sshKey, { keyPath, passphrase: PASSPHRASE });

            if (checkMode) {
                assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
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

    describe('getCreateQuestions()', () => {
        const keyPath = '/bbs/config/security/ssh_private_key.pem';
        const names = qs => qs.map(q => q.name);
        const byName = (qs, name) => qs.find(q => q.name === name);

        it('asks again, defaulting to no, when a key exists', () => {
            const qs = sshKey.getCreateQuestions({ keyPath, exists: true, force: false });
            const replace = byName(qs, 'replaceExisting');
            assert.ok(replace);
            assert.equal(replace.type, 'confirm');
            assert.equal(replace.default, false);
            assert.ok(replace.message.includes(keyPath));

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

        it('does not ask again with --force, or when there is no key', () => {
            for (const opts of [
                { exists: true, force: true },
                { exists: false, force: false },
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
            const qs = sshKey.getCreateQuestions({ keyPath, exists: true, force: true });
            assert.equal(qs[0].name, 'createNew');
            assert.equal(qs[0].type, 'confirm');
            assert.equal(qs[0].default, false);
            assert.equal(byName(qs, 'passphrase').when({ createNew: false }), false);
        });

        it('asks for the passphrase twice, masked', () => {
            const qs = sshKey.getCreateQuestions({
                keyPath,
                exists: false,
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
        });
    });

    describe('checkPassphrase()', () => {
        it('needs at least 8 characters and a matching confirmation', () => {
            assert.ok(sshKey.checkPassphrase('short', 'short'));
            assert.ok(sshKey.checkPassphrase('long enough', 'long enougH'));
            assert.equal(sshKey.checkPassphrase('long enough', 'long enough'), null);
            assert.equal(sshKey.checkPassphrase(' long enough ', 'long enough'), null);
        });
    });
});
