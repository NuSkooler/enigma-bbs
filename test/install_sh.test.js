'use strict';

//
//  misc/install.sh (#1220, #1211). The script is never run for real: its
//  functions are sourced (without main) into bash, with curl, git and the
//  like faked on PATH where a test needs them.
//

const { strict: assert } = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const paths = require('path');

const SCRIPT = paths.join(__dirname, '..', 'misc', 'install.sh');
const HAVE_BASH = spawnSync('bash', ['--version']).status === 0;

describe('misc/install.sh', function () {
    this.timeout(20000);

    let tmp;
    let bin;
    let lib;

    before(function () {
        if (!HAVE_BASH) {
            this.skip();
        }
        tmp = fs.mkdtempSync(paths.join(os.tmpdir(), 'enigma-install-sh-'));
        bin = paths.join(tmp, 'bin');
        fs.mkdirSync(bin);
        //  everything but the final call of main
        const src = fs
            .readFileSync(SCRIPT, 'utf8')
            .replace(/^main "\$@"$/m, ':')
            .replace(/^trap .* ERR$/m, ':');
        lib = paths.join(tmp, 'install-lib.sh');
        fs.writeFileSync(lib, src);

        //  a curl that answers FAKE_STATUS (with FAKE_BODY), or times out
        //  when FAKE_STATUS is 000, and records its arguments
        fs.writeFileSync(
            paths.join(bin, 'curl'),
            `#!/usr/bin/env bash
echo "$@" >> "$FAKE_CURL_LOG"
out=""; want_code=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift;;
    -w) want_code=1; shift;;
  esac
  shift
done
[ "\${FAKE_STATUS:-000}" = 000 ] && exit 28
[ -n "$out" ] && printf '%s' "\${FAKE_BODY:-}" > "$out"
[ -n "$want_code" ] && printf '%s' "$FAKE_STATUS"
exit 0
`,
            { mode: 0o755 }
        );
    });

    after(function () {
        if (tmp) {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    const run = (code, env = {}) => {
        const log = paths.join(tmp, 'curl.log');
        fs.writeFileSync(log, '');
        const r = spawnSync(
            'bash',
            ['-c', `set -euo pipefail; source "${lib}"; ${code}`],
            {
                encoding: 'utf8',
                env: {
                    PATH: `${bin}:${process.env.PATH}`,
                    HOME: tmp,
                    TMPDIR: tmp,
                    ENIGMA_INSTALL_DIR: paths.join(tmp, 'no-install'),
                    FAKE_CURL_LOG: log,
                    ...env,
                },
            }
        );
        return { ...r, curlLog: fs.readFileSync(log, 'utf8') };
    };

    const RESOLVE =
        'enigma_resolve_version; echo "tag=$ENIGMA_CHECKOUT_TAG branch=$ENIGMA_CHECKOUT_BRANCH"';
    const RELEASE = '{"tag_name": "v0.7.0", "prerelease": false}';

    describe('ENIGMA_VERSION=latest (#1220)', function () {
        it('installs the release GitHub names', function () {
            const r = run(RESOLVE, { FAKE_STATUS: '200', FAKE_BODY: RELEASE });
            assert.equal(r.status, 0, r.stderr);
            assert.match(r.stdout, /tag=v0\.7\.0 branch=$/m);
        });

        it('installs master, with a note, when GitHub answers 404: no release yet', function () {
            const r = run(`${RESOLVE}; echo "note=$ENIGMA_VERSION_NOTE"`, {
                FAKE_STATUS: '404',
            });
            assert.equal(r.status, 0, r.stderr);
            assert.match(r.stdout, /tag= branch=master/);
            assert.match(r.stdout, /note=No release of .* has been published yet/);
        });

        for (const [what, status] of [
            ['rate limited (403)', '403'],
            ['a server error (500)', '500'],
            ['a timeout', '000'],
        ]) {
            it(`stops, and installs nothing, when the lookup fails: ${what}`, function () {
                const r = run(RESOLVE, { FAKE_STATUS: status });
                assert.notEqual(r.status, 0);
                assert.doesNotMatch(r.stdout, /branch=master/);
                assert.match(r.stderr + r.stdout, /Could not look up the latest release/);
                assert.match(r.stderr + r.stdout, /ENIGMA_VERSION=X\.Y\.Z/);
            });
        }

        it('stops when the answer has no usable tag', function () {
            const r = run(RESOLVE, {
                FAKE_STATUS: '200',
                FAKE_BODY: '{"tag_name": "../x y"}',
            });
            assert.notEqual(r.status, 0);
        });

        it('installs master, without asking GitHub, for a source that is not on GitHub', function () {
            const r = run(RESOLVE, {
                ENIGMA_SOURCE: 'https://example.org/x.git',
                FAKE_STATUS: '403',
            });
            assert.equal(r.status, 0, r.stderr);
            assert.match(r.stdout, /branch=master/);
            assert.equal(r.curlLog, '');
        });

        it('sends GITHUB_TOKEN to the API, and only when set', function () {
            const withToken = run(RESOLVE, {
                FAKE_STATUS: '200',
                FAKE_BODY: RELEASE,
                GITHUB_TOKEN: 'tok123',
            });
            assert.match(withToken.curlLog, /Authorization: Bearer tok123/);
            assert.match(withToken.curlLog, /--max-time/);
            const without = run(RESOLVE, { FAKE_STATUS: '200', FAKE_BODY: RELEASE });
            assert.doesNotMatch(without.curlLog, /Authorization/);
        });
    });

    describe('explicit versions need no lookup', function () {
        it('ENIGMA_VERSION=0.7.0 is tag v0.7.0', function () {
            const r = run(RESOLVE, { ENIGMA_VERSION: '0.7.0', FAKE_STATUS: '403' });
            assert.match(r.stdout, /tag=v0\.7\.0 branch=$/m);
            assert.equal(r.curlLog, '');
        });

        it('ENIGMA_VERSION=master and ENIGMA_BRANCH are branches', function () {
            let r = run(RESOLVE, { ENIGMA_VERSION: 'master', FAKE_STATUS: '403' });
            assert.match(r.stdout, /tag= branch=master/);
            r = run(RESOLVE, { ENIGMA_BRANCH: 'dev', FAKE_STATUS: '403' });
            assert.match(r.stdout, /tag= branch=dev/);
        });
    });

    describe('an existing install (#1220)', function () {
        let dir;

        before(function () {
            dir = paths.join(tmp, 'existing');
            const git = (...a) =>
                spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
            fs.mkdirSync(dir);
            git('init', '-q', '-b', 'master');
            git(
                '-c',
                'user.name=t',
                '-c',
                'user.email=t@t',
                'commit',
                '-q',
                '--allow-empty',
                '-m',
                'x'
            );
        });

        it('stays on its branch, with no lookup, when ENIGMA_VERSION is not set', function () {
            const r = run(`${RESOLVE}; echo "note=$ENIGMA_VERSION_NOTE"`, {
                ENIGMA_INSTALL_DIR: dir,
                FAKE_STATUS: '200',
                FAKE_BODY: RELEASE,
            });
            assert.equal(r.status, 0, r.stderr);
            assert.match(r.stdout, /tag= branch=master/);
            assert.match(r.stdout, /note=.*stays on it/);
            assert.equal(r.curlLog, '');
        });

        it('does not need GitHub at all to do so', function () {
            const r = run(RESOLVE, { ENIGMA_INSTALL_DIR: dir, FAKE_STATUS: '403' });
            assert.equal(r.status, 0, r.stderr);
            assert.match(r.stdout, /branch=master/);
        });

        it('moves to the release when ENIGMA_VERSION=latest asks for it', function () {
            const r = run(RESOLVE, {
                ENIGMA_INSTALL_DIR: dir,
                ENIGMA_VERSION: 'latest',
                FAKE_STATUS: '200',
                FAKE_BODY: RELEASE,
            });
            assert.match(r.stdout, /tag=v0\.7\.0 branch=$/m);
        });
    });

    describe('messages (#1211)', function () {
        it('fatal_error prints one timestamp, no literal %b, in red, on stderr', function () {
            const r = run('fatal_error "it broke"');
            assert.equal(r.status, 1);
            assert.equal(r.stdout, '');
            assert.doesNotMatch(r.stderr, /%b/);
            const stamps = r.stderr.match(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/g) || [];
            assert.equal(stamps.length, 1);
            assert.match(r.stderr, /\x1b\[91mERROR: it broke/);
        });

        it('log colours "ERROR: ..." lines red and others green', function () {
            const e = run('log "ERROR: nope"');
            assert.match(e.stdout, /\x1b\[91mERROR: nope/);
            const ok = run('log "all well"');
            assert.match(ok.stdout, /\x1b\[32mall well/);
        });
    });

    describe('menu paths (#1211)', function () {
        //  stub every step, to see which run and how often
        const STUBS = `
            for f in enigma_install_needs enigma_install_needs_ex ask_enig_term \\
                     install_mise_en_place setup_runtime_versions install_tools \\
                     install_node_packages post_install copy_template_files \\
                     download_v86_bios install_enig_term; do
                eval "$f() { echo \\"$f \\$*\\"; }"
            done
            download_enigma_source() { echo download_enigma_source; }
            log() { :; }
        `;
        const count = (out, name) =>
            out.split('\n').filter(l => l.startsWith(name)).length;

        it('install_bbs (option 2) checks for git and curl', function () {
            const r = run(`${STUBS}\n install_bbs`);
            assert.equal(r.status, 0, r.stderr);
            assert.match(r.stdout, /enigma_install_needs git/);
            assert.match(r.stdout, /enigma_install_needs curl/);
            assert.doesNotMatch(r.stdout, /needs gcc/);
            assert.equal(count(r.stdout, 'download_enigma_source'), 1);
        });

        it('install_everything (option 3) downloads the source once', function () {
            const r = run(`${STUBS}\n install_everything`);
            assert.equal(r.status, 0, r.stderr);
            assert.equal(count(r.stdout, 'download_enigma_source'), 1);
        });
    });
});
