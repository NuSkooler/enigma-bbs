'use strict';

//
//  Build the Docker image for real and look inside it.
//
//  test/docker_image.test.js pins the shape of docker/Dockerfile -- a build
//  stage with the toolchain, a runtime stage without it -- but only a built
//  image can show that the copied node_modules actually loads, that sexyz
//  runs, and that gcc is really gone (#814). A build takes minutes and needs
//  a Docker daemon, so this only runs when asked:
//
//      ENIGMA_DOCKER_LIVE=1 npm run test:live
//
//  Set ENIGMA_DOCKER_IMAGE to probe an image that is already built instead of
//  building one -- the published tag, say -- and ENIGMA_DOCKER_KEEP=1 to leave
//  the image behind for a look.
//

const { strict: assert } = require('assert');
const fs = require('fs');
const os = require('os');
const paths = require('path');
const { execFileSync, spawnSync } = require('child_process');

const REPO_ROOT = paths.join(__dirname, '..', '..');
const DOCKERFILE = paths.join(REPO_ROOT, 'docker', 'Dockerfile');

const enabled = process.env.ENIGMA_DOCKER_LIVE === '1';
const prebuilt = process.env.ENIGMA_DOCKER_IMAGE;
const keep = process.env.ENIGMA_DOCKER_KEEP === '1' || !!prebuilt;

const IMAGE = prebuilt || `enigma-bbs-live-test:${process.pid}`;

function haveDocker() {
    const r = spawnSync('docker', ['info'], { stdio: 'ignore' });
    return r.status === 0;
}

//  Run a shell snippet inside the image. --entrypoint is overridden because
//  the real one wants a config volume and then execs pm2-runtime.
function inImage(script) {
    return spawnSync(
        'docker',
        ['run', '--rm', '--entrypoint', '/bin/sh', IMAGE, '-c', script],
        { encoding: 'utf8' }
    );
}

function inImageOk(script) {
    const r = inImage(script);
    assert.equal(r.status, 0, `in image: ${script}\n${r.stdout}${r.stderr}`);
    return r.stdout;
}

(enabled ? describe : describe.skip)('docker image (live, #814)', function () {
    this.timeout(30 * 60 * 1000);

    before(function () {
        if (!haveDocker()) {
            this.skip();
        }
        if (prebuilt) {
            return;
        }
        execFileSync('docker', ['build', '-t', IMAGE, '-f', DOCKERFILE, REPO_ROOT], {
            stdio: 'inherit',
        });
    });

    after(() => {
        if (!keep && haveDocker()) {
            spawnSync('docker', ['rmi', '-f', IMAGE], { stdio: 'ignore' });
        }
    });

    it('was never given a compiler toolchain in any shipped layer', () => {
        //  The filesystem probes below cannot tell the old image from the
        //  new one: apt-get remove hides gcc from a running container just
        //  fine, it only fails to reclaim the bytes. What shows the
        //  difference is the layer history of what ships -- a single-stage
        //  build carries the RUN that installed build-essential, and the
        //  RUN that removed it, as layers of the final image. A builder
        //  stage's layers never appear here.
        //  docker history lists newest first, so the layers this Dockerfile
        //  added are everything above the LABEL that opens the runtime
        //  stage. The node base image's own history has an apt-get purge in
        //  it, which is its business.
        const lines = execFileSync(
            'docker',
            ['history', '--no-trunc', '--format', '{{.CreatedBy}}', IMAGE],
            { encoding: 'utf8' }
        ).split('\n');
        const label = lines.findIndex(l => /LABEL maintainer=/.test(l));
        assert(label > 0, 'no LABEL maintainer layer in the image history');
        const history = lines.slice(0, label).join('\n');
        for (const pkg of ['build-essential', 'libssl-dev', 'python3']) {
            assert.doesNotMatch(
                history,
                new RegExp(`apt-get install[^&]*\\b${pkg}\\b`),
                `a shipped layer installs ${pkg}`
            );
        }
        assert.doesNotMatch(
            history,
            /apt-get (remove|purge)/,
            'a shipped layer removes packages'
        );
        assert.doesNotMatch(history, /\bnpm ci\b/, 'npm ci ran in a shipped layer');
    });

    it('does not ship a compiler toolchain', () => {
        for (const tool of ['gcc', 'g++', 'make', 'python3', 'git', 'curl']) {
            const r = inImage(`command -v ${tool}`);
            assert.notEqual(
                r.status,
                0,
                `${tool} is present in the image: ${r.stdout.trim()}`
            );
        }
        for (const pkg of ['build-essential', 'libssl-dev', 'python3']) {
            const r = inImage(
                `dpkg -s ${pkg} 2>/dev/null | grep -q '^Status: install ok'`
            );
            assert.notEqual(r.status, 0, `${pkg} is installed in the image`);
        }
    });

    it('ships the runtime archivers and lrzsz', () => {
        const tools = ['sz', 'rz', 'arj', 'lha', 'unrar', '7z', 'zip', 'unzip', 'unarc'];
        for (const tool of tools) {
            inImageOk(`command -v ${tool}`);
        }
    });

    it('ships the description tools the defaults call (#905)', () => {
        for (const tool of ['exiftool', 'pdftotext', 'xdms']) {
            inImageOk(`command -v ${tool}`);
        }
    });

    it('has every program the default archivers and info-extract utilities run (#905)', () => {
        //  The same check the build runs, here against a prebuilt image too.
        const out = inImageOk('node /enigma-bbs/docker/check_tools.js 2>&1');
        assert.match(out, /every default archiver and info-extract tool is present/);
    });

    it('ships RARLAB unrar, not unrar-free (#905)', () => {
        const r = inImage('command -v unrar-free');
        assert.notEqual(r.status, 0, 'unrar-free is installed');
        assert.match(inImage('unrar').stdout, /Alexander Roshal/);
    });

    it('lists a ZIP with unzip and with unarc (#905, #906)', () => {
        const out = inImageOk(
            'cd "$(mktemp -d)" && echo hello > FILE_ID.DIZ && zip -q t.zip FILE_ID.DIZ ' +
                '&& unzip -l t.zip && unarc list --json t.zip'
        );
        assert.match(out, /^\s*6\s+\S+\s+\S+\s+FILE_ID\.DIZ$/m);
        assert.match(out, /"name": "FILE_ID\.DIZ"/);
    });

    it('loads the native modules copied out of the build stage', () => {
        //  This is the claim the multi-stage copy rests on: modules compiled
        //  in the build stage must load in the runtime stage.
        const script = [
            "require('node-pty')",
            "require('better-sqlite3')(':memory:').prepare('select 1 as one').get()",
            "require('cpu-features')()",
            "require('ssh2')",
        ].join('; ');
        inImageOk(`cd /enigma-bbs && node -e "${script}"`);
    });

    it('starts far enough to reach the config check', () => {
        //  No config is mounted, so oputil must run and main.js is never
        //  reached -- but getting here proves the dependency tree resolves.
        const out = inImageOk('cd /enigma-bbs && node oputil.js 2>&1 | head -3');
        assert.match(out, /oputil|usage/i);
    });

    it('runs the sexyz selected for the platform', () => {
        //  A binary for the wrong architecture fails to exec (#797). sexyz
        //  writes its banner to stderr, so fold it in.
        const out = inImageOk('sexyz v 2>&1');
        assert.match(out, /Synchronet External X\/Y\/ZMODEM/);
    });

    it('carries enig-term at /opt/enig-term, and nothing at the default root', () => {
        inImageOk(
            'test -f /opt/enig-term/index.html && test -f /opt/enig-term/enig-term.js'
        );
        inImageOk(
            'test ! -e /opt/enig-term/config.json && test ! -e /opt/enig-term/fonts/amiga'
        );
        inImageOk('test ! -e /enigma-bbs/ws-term');
    });

    it('has pm2-runtime for the entrypoint', () => {
        inImageOk('command -v pm2-runtime');
    });

    it('has an executable entrypoint with LF line endings', () => {
        inImageOk('test -x /enigma-bbs/docker/bin/docker-entrypoint.sh');
        //  /bin/sh is dash, which has no $'\r': that spelling searched for a
        //  literal "$r", and found "$rel" in the entrypoint
        const r = inImage(
            `grep -c "$(printf '\\r')" /enigma-bbs/docker/bin/docker-entrypoint.sh`
        );
        assert.notEqual(r.status, 0, 'entrypoint still has CR line endings');
    });

    it('stages art, mods, config and www for the entrypoint to seed empty volumes', () => {
        for (const dir of ['art', 'mods', 'config', 'www']) {
            inImageOk(`test -n "$(ls -A /enigma-bbs-pre/${dir})"`);
        }
    });

    //
    //  The real entrypoint, run up to the point where it execs pm2-runtime.
    //  A stub on PATH stands in for pm2-runtime and runs |probe| instead, so
    //  what the entrypoint did can be looked at in the container it did it
    //  in. A config.hjson is mounted, so the first-run setup is skipped, as
    //  on every start after the first (#1217, #1221).
    //
    describe('entrypoint', () => {
        let tmp;
        let configDir;
        let stubDir;

        before(() => {
            tmp = fs.mkdtempSync(paths.join(os.tmpdir(), 'enigma-docker-entry-'));
            stubDir = paths.join(tmp, 'stub');
            configDir = paths.join(tmp, 'config');
            fs.mkdirSync(stubDir);
            fs.mkdirSync(configDir);
            fs.writeFileSync(
                paths.join(stubDir, 'pm2-runtime'),
                '#!/bin/sh\nexec sh -c "$PROBE"\n',
                {
                    mode: 0o755,
                }
            );
            fs.writeFileSync(paths.join(configDir, 'config.hjson'), '{}\n');
            fs.writeFileSync(paths.join(configDir, 'achievements.hjson'), 'MINE\n');
        });

        after(() => {
            //  the container writes as root: clean up from inside one
            if (tmp) {
                spawnSync(
                    'docker',
                    [
                        'run',
                        '--rm',
                        '--entrypoint',
                        '/bin/rm',
                        '-v',
                        `${tmp}:/t`,
                        IMAGE,
                        '-rf',
                        '/t/stub',
                        '/t/config',
                        '/t/own',
                        '/t/ownmail',
                    ],
                    { stdio: 'ignore' }
                );
                fs.rmSync(tmp, { recursive: true, force: true });
            }
        });

        function entry(args, probe) {
            const r = spawnSync(
                'docker',
                [
                    'run',
                    '--rm',
                    '-v',
                    `${stubDir}:/stub:ro`,
                    '-v',
                    `${configDir}:/enigma-bbs/config`,
                    '-e',
                    'PATH=/stub:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
                    '-e',
                    `PROBE=${probe}`,
                    ...args,
                    IMAGE,
                ],
                { encoding: 'utf8' }
            );
            assert.equal(r.status, 0, `entrypoint: ${probe}\n${r.stdout}${r.stderr}`);
            return r.stdout;
        }

        it('links file_base, the default areaStoragePrefix, to the filebase volume (#1217)', () => {
            assert.equal(
                entry([], 'readlink /enigma-bbs/file_base').trim().split('\n').pop(),
                'filebase'
            );
        });

        it("keeps a file_base mount of the sysop's own (#1217)", () => {
            const own = paths.join(tmp, 'own');
            fs.mkdirSync(own);
            fs.writeFileSync(paths.join(own, 'own.txt'), 'mine');
            entry(
                ['-v', `${own}:/enigma-bbs/file_base`],
                'test ! -L /enigma-bbs/file_base && test -f /enigma-bbs/file_base/own.txt'
            );
        });

        it('links mail, where the default FTN and email paths are, to the /mail volume (#1227)', () => {
            entry(
                [],
                'test "$(readlink /enigma-bbs/mail)" = /mail && ' +
                    'mkdir -p /enigma-bbs/mail/ftn_out && touch /enigma-bbs/mail/ftn_out/q.flo && ' +
                    'test -f /mail/ftn_out/q.flo'
            );
        });

        it("keeps a mail mount of the sysop's own (#1227)", () => {
            const ownMail = paths.join(tmp, 'ownmail');
            fs.mkdirSync(ownMail);
            fs.writeFileSync(paths.join(ownMail, 'own.pkt'), 'mine');
            entry(
                ['-v', `${ownMail}:/enigma-bbs/mail`],
                'test ! -L /enigma-bbs/mail && test -f /enigma-bbs/mail/own.pkt && test ! -e /mail/own.pkt'
            );
        });

        it('gives an empty www mount the stock web files (#1221)', () => {
            const out = entry(
                ['--tmpfs', '/enigma-bbs/www'],
                'diff -r /enigma-bbs-pre/www /enigma-bbs/www'
            );
            assert.match(out, /www was empty/);
        });

        it('reports stock files a volume lacks, and changes nothing (#1221)', () => {
            const out = entry(
                ['--tmpfs', '/enigma-bbs/art'],
                'test -z "$(ls -A /enigma-bbs/art)"'
            );
            assert.match(out, /\/enigma-bbs\/art lacks \d+ stock file\(s\)/);
            assert.match(out, /ENIGMA_STOCK_FILES=copy-missing/);
        });

        it('copies in only missing stock files with ENIGMA_STOCK_FILES=copy-missing (#1221)', () => {
            const out = entry(
                ['--tmpfs', '/enigma-bbs/art', '-e', 'ENIGMA_STOCK_FILES=copy-missing'],
                'diff -r /enigma-bbs-pre/art /enigma-bbs/art && grep -qx MINE /enigma-bbs/config/achievements.hjson'
            );
            assert.match(out, /copied in stock file art\//);
            assert.doesNotMatch(out, /achievements/);
        });

        it('says nothing about stock files with ENIGMA_STOCK_FILES=off', () => {
            const out = entry(
                ['--tmpfs', '/enigma-bbs/art', '-e', 'ENIGMA_STOCK_FILES=off'],
                'true'
            );
            assert.doesNotMatch(out, /stock file/);
        });
    });
});
