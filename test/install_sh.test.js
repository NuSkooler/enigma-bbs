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

//  the throwaway repositories must not depend on the developer's git
//  configuration, such as commit.gpgsign or tag.gpgsign
const GIT_ENV = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
};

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
out=""; want_code=""; has_auth=""
for a in "$@"; do case "$a" in Authorization*) has_auth=1;; esac; done
[ -z "$has_auth" ] && [ -n "\${FAKE_STATUS_NOTOKEN:-}" ] && FAKE_STATUS=$FAKE_STATUS_NOTOKEN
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

        const FAILED = `${RESOLVE}; echo "label=$ENIGMA_VERSION_LABEL"; enigma_require_resolved`;
        for (const [what, status] of [
            ['rate limited (403)', '403'],
            ['a server error (500)', '500'],
            ['a timeout', '000'],
        ]) {
            it(`resolves, but stops at the source, when the lookup fails: ${what}`, function () {
                const r = run(FAILED, { FAKE_STATUS: status });
                //  resolving (the header, the menu) goes on, with nothing chosen
                assert.match(r.stdout, /tag= branch=\n/);
                assert.match(r.stdout, /label=unknown/);
                assert.doesNotMatch(r.stdout, /branch=master/);
                //  what needs the source stops
                assert.notEqual(r.status, 0);
                assert.match(r.stderr, /Could not look up the latest release/);
                assert.match(r.stderr, /ENIGMA_VERSION=X\.Y\.Z/);
            });
        }

        it('does not stop Quit or the header: nothing needing the source has run', function () {
            const r = run(`${RESOLVE}; echo reached-the-menu`, { FAKE_STATUS: '403' });
            assert.equal(r.status, 0, r.stderr);
            assert.match(r.stdout, /reached-the-menu/);
        });

        it('stops download_enigma_source before it touches anything', function () {
            const dest = paths.join(tmp, 'never-created');
            const r = run(`${RESOLVE}; download_enigma_source`, {
                FAKE_STATUS: '403',
                ENIGMA_INSTALL_DIR: dest,
            });
            assert.notEqual(r.status, 0);
            assert.equal(fs.existsSync(dest), false);
        });

        for (const fn of ['install_bbs', 'install_dependencies', 'install_everything']) {
            it(`${fn} stops before asking or installing anything`, function () {
                const r = run(
                    `ask_enig_term() { echo ASKED; }; enigma_install_needs() { echo CHECKED; }; ${RESOLVE}; ${fn}`,
                    { FAKE_STATUS: '403' }
                );
                assert.notEqual(r.status, 0);
                assert.doesNotMatch(r.stdout, /ASKED|CHECKED/);
            });
        }

        it('stops when the answer has no usable tag', function () {
            const r = run(FAILED, {
                FAKE_STATUS: '200',
                FAKE_BODY: '{"tag_name": "../x y"}',
            });
            assert.notEqual(r.status, 0);
            assert.match(r.stdout, /label=unknown/);
        });

        describe('a rejected GITHUB_TOKEN (401)', function () {
            const TOKEN = { GITHUB_TOKEN: 'bad', FAKE_STATUS: '401' };
            const SHOW = `${RESOLVE}; echo "note=$ENIGMA_VERSION_NOTE"`;

            it('retries without it, and carries on with a warning', function () {
                const r = run(SHOW, {
                    ...TOKEN,
                    FAKE_STATUS_NOTOKEN: '200',
                    FAKE_BODY: RELEASE,
                });
                assert.equal(r.status, 0, r.stderr);
                assert.match(r.stdout, /tag=v0\.7\.0/);
                assert.match(r.stdout, /note=GITHUB_TOKEN was rejected/);
                assert.equal(r.curlLog.trim().split('\n').length, 2);
                assert.equal((r.curlLog.match(/Authorization/g) || []).length, 1);
            });

            it('still treats a 404 without it as no release yet', function () {
                const r = run(SHOW, { ...TOKEN, FAKE_STATUS_NOTOKEN: '404' });
                assert.match(r.stdout, /branch=master/);
                assert.match(r.stdout, /GITHUB_TOKEN was rejected/);
            });

            it('says the token was rejected when the retry fails too', function () {
                const r = run(`${RESOLVE}; enigma_require_resolved`, {
                    ...TOKEN,
                    FAKE_STATUS_NOTOKEN: '403',
                });
                assert.notEqual(r.status, 0);
                assert.match(r.stderr, /rejected GITHUB_TOKEN/);
                assert.doesNotMatch(r.stderr, /rate limited, or/);
            });

            it('keeps the rejected-token note when the retry answers with no usable tag', function () {
                const r = run(`${RESOLVE}; enigma_require_resolved`, {
                    ...TOKEN,
                    FAKE_STATUS_NOTOKEN: '200',
                    FAKE_BODY: '{"tag_name": "../x y"}',
                });
                assert.notEqual(r.status, 0);
                assert.match(r.stderr, /rejected GITHUB_TOKEN/);
                assert.match(r.stderr, /not a usable release/);
            });

            it('does not retry a 401 when there was no token', function () {
                const r = run(RESOLVE, { FAKE_STATUS: '401' });
                assert.equal(r.curlLog.trim().split('\n').length, 1);
            });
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
                spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: GIT_ENV });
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

        describe('on a detached HEAD, or unreadable', function () {
            const mk = name => {
                const d = paths.join(tmp, name);
                const g = (...a) =>
                    spawnSync('git', ['-C', d, ...a], { encoding: 'utf8', env: GIT_ENV });
                fs.mkdirSync(d);
                g('init', '-q', '-b', 'master');
                const commit = m =>
                    g(
                        '-c',
                        'user.name=t',
                        '-c',
                        'user.email=t@t',
                        'commit',
                        '-q',
                        '--allow-empty',
                        '-m',
                        m
                    );
                commit('a');
                return { d, g, commit };
            };
            const OK = { FAKE_STATUS: '200', FAKE_BODY: RELEASE };

            it('on its own commit, stays where it is with a note, no lookup', function () {
                const { d, g, commit } = mk('own-commit');
                commit('mine');
                g('checkout', '-q', '--detach');
                const sha = g('rev-parse', 'HEAD').stdout.trim();
                const r = run(`${RESOLVE}; echo "note=$ENIGMA_VERSION_NOTE"`, {
                    ENIGMA_INSTALL_DIR: d,
                    ...OK,
                });
                assert.equal(r.status, 0, r.stderr);
                assert.match(r.stdout, new RegExp(`tag= branch=${sha}`));
                assert.match(r.stdout, /not a release, and stays on it/);
                assert.equal(r.curlLog, '');
            });

            it('on a tag that is not a release, stays where it is', function () {
                const { d, g } = mk('odd-tag');
                g('tag', 'mine-v1');
                g('checkout', '-q', '--detach');
                const r = run(RESOLVE, { ENIGMA_INSTALL_DIR: d, ...OK });
                assert.doesNotMatch(r.stdout, /tag=v0\.7\.0/);
                assert.equal(r.curlLog, '');
            });

            it('exactly on a vX.Y.Z tag, upgrades to the latest release', function () {
                const { d, g } = mk('on-release');
                g('tag', 'v0.6.9');
                g('checkout', '-q', '--detach');
                const r = run(RESOLVE, { ENIGMA_INSTALL_DIR: d, ...OK });
                assert.match(r.stdout, /tag=v0\.7\.0 branch=$/m);
            });

            it('with a lightweight release tag and an annotated tag of another name, upgrades', function () {
                const { d, g } = mk('two-tags');
                g('tag', 'v0.6.9');
                g(
                    '-c',
                    'user.name=t',
                    '-c',
                    'user.email=t@t',
                    'tag',
                    '-a',
                    'build-1',
                    '-m',
                    'x'
                );
                g('checkout', '-q', '--detach');
                const r = run(RESOLVE, { ENIGMA_INSTALL_DIR: d, ...OK });
                assert.match(r.stdout, /tag=v0\.7\.0 branch=$/m);
            });

            it("prints git's words and the path literally, and quotes the path", function () {
                if ('win32' === process.platform) {
                    return this.skip(); //  "\\" separates directories
                }
                const d = paths.join(tmp, 'we ird\\nname');
                fs.mkdirSync(paths.join(d, '.git'), { recursive: true });
                const r = run(
                    //  git's message is replaced by one with backslashes in it
                    `command() { if [ "$1" = git ]; then echo 'bad \\n \\t \\\\ thing'; return 128; fi; builtin command "$@"; }; ${RESOLVE}; enigma_require_resolved`,
                    { ENIGMA_INSTALL_DIR: d, ...OK }
                );
                assert.notEqual(r.status, 0);
                assert.ok(r.stderr.includes('bad \\n \\t \\\\ thing'), r.stderr);
                assert.ok(r.stderr.includes(`safe.directory "${d}"`), r.stderr);
            });

            it('past a release tag (a commit on top), stays where it is', function () {
                const { d, g, commit } = mk('past-release');
                g('tag', 'v0.6.9');
                commit('after');
                g('checkout', '-q', '--detach');
                const r = run(RESOLVE, { ENIGMA_INSTALL_DIR: d, ...OK });
                assert.doesNotMatch(r.stdout, /tag=v0\.7\.0/);
            });

            it('reports git failing, rather than reading it as no branch', function () {
                //  a .git that git cannot read: the same family as "dubious ownership"
                const d = paths.join(tmp, 'broken');
                fs.mkdirSync(paths.join(d, '.git'), { recursive: true });
                const r = run(
                    `${RESOLVE}; echo "label=$ENIGMA_VERSION_LABEL"; enigma_require_resolved`,
                    {
                        ENIGMA_INSTALL_DIR: d,
                        ...OK,
                    }
                );
                assert.match(
                    r.stdout,
                    /label=unknown \(cannot read the existing install/
                );
                assert.notEqual(r.status, 0);
                assert.match(r.stderr, /Could not read the existing install/);
                assert.match(r.stderr, /safe\.directory/);
                assert.equal(r.curlLog, '');
            });

            it('resolving still succeeds for the menu when git fails', function () {
                const d = paths.join(tmp, 'broken');
                const r = run(`${RESOLVE}; echo reached-the-menu`, {
                    ENIGMA_INSTALL_DIR: d,
                    ...OK,
                });
                assert.equal(r.status, 0, r.stderr);
                assert.match(r.stdout, /reached-the-menu/);
            });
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
