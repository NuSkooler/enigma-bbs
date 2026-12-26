'use strict';

//
//  Structural checks on docker/Dockerfile and the workflow that builds it.
//
//  #814: the image installed a compiler toolchain, ran npm ci, and then
//  apt-get removed the toolchain in a later RUN. That removal reclaims
//  nothing -- a layer can only add to an image, and a later delete is a
//  whiteout over bytes that are still pulled -- so four fifths of the
//  published image was the layer that installed the toolchain. The fix is a
//  builder stage that keeps the toolchain and a runtime stage that copies
//  node_modules out of it. These tests pin the shape of that fix without
//  needing Docker: they parse the Dockerfile into stages and check what each
//  one installs, copies and removes.
//
//  test/live/docker_image.live.js builds the image for real, when asked to.
//

const { strict: assert } = require('assert');
const fs = require('fs');
const paths = require('path');

const REPO_ROOT = paths.join(__dirname, '..');
const DOCKERFILE = paths.join(REPO_ROOT, 'docker', 'Dockerfile');
const DOCKERIGNORE = paths.join(REPO_ROOT, '.dockerignore');
const WORKFLOW = paths.join(REPO_ROOT, '.github', 'workflows', 'docker.yml');

const BUILD_ONLY_PACKAGES = ['build-essential', 'python3', 'libssl-dev', 'git', 'curl'];
//  #905: zip/unzip, exiftool, poppler-utils and xdms are what the default
//  archivers and info-extract utilities call; unrar is RARLAB's, from non-free.
const RUNTIME_PACKAGES = [
    'lrzsz',
    'arj',
    'lhasa',
    'unrar',
    'p7zip-full',
    'zip',
    'unzip',
    'libimage-exiftool-perl',
    'poppler-utils',
    'xdms',
];

//  Reduce a Dockerfile to its instructions: comments dropped, backslash
//  continuations joined, each instruction as { name, args } with |args| being
//  the whole remainder of the line, whitespace collapsed.
function parseInstructions(text) {
    const instructions = [];
    let pending = '';
    for (const rawLine of text.split('\n')) {
        const line = rawLine.replace(/\r$/, '');
        if (!pending && /^\s*(#|$)/.test(line)) {
            continue;
        }
        if (pending && /^\s*#/.test(line)) {
            //  A comment inside a continued RUN is allowed and ignored.
            continue;
        }
        if (/\\\s*$/.test(line)) {
            pending += line.replace(/\\\s*$/, '') + ' ';
            continue;
        }
        const whole = (pending + line).replace(/\s+/g, ' ').trim();
        pending = '';
        if (!whole) {
            continue;
        }
        const m = whole.match(/^(\S+)\s*(.*)$/);
        instructions.push({ name: m[1].toUpperCase(), args: m[2] });
    }
    assert.equal(pending, '', 'Dockerfile ends inside a line continuation');
    return instructions;
}

//  Group instructions by stage. Each stage records the image it starts FROM,
//  the --platform it pins, if any, and the name given with AS, if any. ARGs
//  before the first FROM are global and land in |globals|.
function parseStages(text, globals = []) {
    const stages = [];
    for (const inst of parseInstructions(text)) {
        if (inst.name === 'FROM') {
            const m = inst.args.match(
                /^(?:--platform=(\S+)\s+)?(\S+)(?:\s+AS\s+(\S+))?$/i
            );
            assert(m, `unparseable FROM: ${inst.args}`);
            stages.push({
                image: m[2],
                platform: m[1] || null,
                name: m[3] || null,
                instructions: [],
            });
            continue;
        }
        if (!stages.length && inst.name === 'ARG') {
            globals.push(inst);
            continue;
        }
        assert(stages.length, `instruction before first FROM: ${inst.name}`);
        stages[stages.length - 1].instructions.push(inst);
    }
    return stages;
}

const aptInstalls = stage =>
    stage.instructions
        .filter(i => i.name === 'RUN')
        .flatMap(i => i.args.split('&&'))
        .filter(cmd => /apt-get\s+install\b/.test(cmd))
        .flatMap(cmd => cmd.replace(/.*apt-get\s+install\b/, '').split(' '))
        .filter(tok => tok && !tok.startsWith('-'));

const aptRemoves = stage =>
    stage.instructions
        .filter(i => i.name === 'RUN')
        .flatMap(i => i.args.split('&&'))
        .filter(cmd => /apt-get\s+(remove|purge)\b/.test(cmd))
        .flatMap(cmd => cmd.replace(/.*apt-get\s+(remove|purge)\b/, '').split(' '))
        .filter(tok => tok && !tok.startsWith('-'));

describe('docker/Dockerfile (#814)', () => {
    let stages;
    let build;
    let runtime;

    before(() => {
        stages = parseStages(fs.readFileSync(DOCKERFILE, 'utf8'));
        runtime = stages[stages.length - 1];
        build = stages.find(s => s.name === 'build');
    });

    it('is a multi-stage build with a stage named "build" and a final runtime stage', () => {
        assert(
            stages.length >= 2,
            `expected at least two stages, found ${stages.length}`
        );
        assert(build, 'no stage named "build"');
        assert.notEqual(build, runtime, 'the build stage must not be the final stage');
    });

    it('runs both stages on the same base image, so compiled native modules can be copied across', () => {
        assert(build, 'no stage named "build"');
        //  node-pty, better-sqlite3, cpu-features and ssh2's crypto binding
        //  are compiled in the build stage against its libc and node ABI.
        //  Copying them is only sound when the runtime stage is the same
        //  image, and neither stage pins --platform (#794).
        assert.equal(runtime.image, build.image);
        assert.doesNotMatch(build.image, /\$\{?BUILDPLATFORM/);
    });

    it('does not pin --platform on the build or runtime stage (#794)', () => {
        //  Only a stage that cross compiles may run on BUILDPLATFORM; these
        //  two run npm ci and copy the tree, so they must run on the target.
        assert.equal(build.platform, null, `build stage pins ${build.platform}`);
        assert.equal(runtime.platform, null, `runtime stage pins ${runtime.platform}`);
    });

    it('installs the toolchain and runs npm ci in the build stage', () => {
        assert(build, 'no stage named "build"');
        const installed = aptInstalls(build);
        for (const pkg of ['build-essential', 'python3']) {
            assert(installed.includes(pkg), `build stage does not install ${pkg}`);
        }
        const runs = build.instructions.filter(i => i.name === 'RUN').map(i => i.args);
        assert(
            runs.some(r => /\bnpm ci\b/.test(r)),
            'build stage does not run npm ci'
        );
    });

    it('installs no git in the build stage: nothing in the lockfile is resolved from a git URL', () => {
        assert(build, 'no stage named "build"');
        assert(!aptInstalls(build).includes('git'), 'build stage installs git');
    });

    it('copies only the lockfile inputs before npm ci, so a source change does not rebuild native modules', () => {
        assert(build, 'no stage named "build"');
        const copies = build.instructions.filter(
            i => i.name === 'COPY' || i.name === 'ADD'
        );
        assert.equal(
            copies.length,
            1,
            `expected exactly one COPY in the build stage, got ${copies.length}`
        );
        const files = copies[0].args.split(' ').slice(0, -1);
        assert.deepEqual(files.sort(), ['package-lock.json', 'package.json']);
    });

    it('never installs the toolchain in the runtime stage', () => {
        const installed = aptInstalls(runtime);
        for (const pkg of BUILD_ONLY_PACKAGES) {
            assert(!installed.includes(pkg), `runtime stage installs ${pkg}`);
        }
    });

    it('never apt-get removes anything in the runtime stage (a remove reclaims nothing)', () => {
        //  This is the exact anti-pattern the issue is about. If something has
        //  to go, it has to not be installed in this stage in the first place.
        assert.deepEqual(aptRemoves(runtime), []);
    });

    it('installs the runtime archivers and lrzsz in the runtime stage', () => {
        const installed = aptInstalls(runtime);
        for (const pkg of RUNTIME_PACKAGES) {
            assert(installed.includes(pkg), `runtime stage does not install ${pkg}`);
        }
    });

    it('installs RARLAB unrar from non-free, not unrar-free (#905)', () => {
        //  unrar-free prints each entry over two lines, so the Rar archiver's
        //  list pattern matches nothing and every RAR looks empty.
        assert(
            !aptInstalls(runtime).includes('unrar-free'),
            'runtime installs unrar-free'
        );
        const runs = runtime.instructions.filter(i => i.name === 'RUN').map(i => i.args);
        const install = runs.find(r => /apt-get\s+install\b[^&]*\bunrar\b/.test(r));
        assert(install, 'no RUN installs unrar');
        const enable = install.indexOf('non-free');
        assert(enable >= 0, 'the RUN that installs unrar does not enable non-free');
        assert(
            enable < install.indexOf('apt-get update'),
            'non-free enabled after apt-get update'
        );
    });

    it('copies node_modules out of the build stage, before the source tree', () => {
        const copies = runtime.instructions.filter(i => i.name === 'COPY');
        const fromBuild = copies.findIndex(c => /^--from=build\b/.test(c.args));
        assert(fromBuild >= 0, 'runtime stage has no COPY --from=build');
        assert.match(
            copies[fromBuild].args,
            /\/enigma-bbs\/node_modules \/enigma-bbs\/node_modules$/
        );

        const source = copies.findIndex(c => /^\. \/enigma-bbs$/.test(c.args));
        assert(source >= 0, 'runtime stage does not COPY . /enigma-bbs');
        assert(fromBuild < source, 'node_modules must be copied before the source tree');
    });

    it('excludes node_modules from the build context, so COPY . cannot overwrite the compiled tree', () => {
        const patterns = fs
            .readFileSync(DOCKERIGNORE, 'utf8')
            .split('\n')
            .map(l => l.trim())
            .filter(l => l && !l.startsWith('#'));
        assert(
            patterns.includes('node_modules') || patterns.includes('**/node_modules'),
            '.dockerignore does not exclude node_modules'
        );
    });

    it('selects the per-platform sexyz and verifies it in the runtime stage (#797)', () => {
        const runs = runtime.instructions.filter(i => i.name === 'RUN').map(i => i.args);
        assert(runs.some(r => /TARGETARCH/.test(r) && /sexyz v\b/.test(r)));
        assert(
            runtime.instructions.some(i => i.name === 'ARG' && i.args === 'TARGETARCH')
        );
    });

    it('builds a pinned unarc for the target in a stage of its own (#906)', () => {
        const unarc = stages.find(s => s.name === 'unarc');
        assert(unarc, 'no stage named "unarc"');
        assert.notEqual(unarc, runtime);

        //  Cross compiled on the builder rather than built under QEMU, so it
        //  must run on BUILDPLATFORM and pick its target from TARGETARCH.
        assert.equal(unarc.platform, '$BUILDPLATFORM');
        assert(unarc.instructions.some(i => i.name === 'ARG' && i.args === 'TARGETARCH'));
        const install = unarc.instructions
            .filter(i => i.name === 'RUN')
            .map(i => i.args)
            .find(r => /cargo install\b/.test(r));
        assert(install, 'unarc stage does not cargo install');
        assert.match(install, /--locked\b/);
        assert.match(install, /\bunarc-cli\b/);
        assert.match(install, /--version "\$UNARC_VERSION"/);
        for (const arch of ['amd64', 'arm64', 'arm']) {
            assert.match(install, new RegExp(`\\b${arch}\\)`), `no case for ${arch}`);
        }
    });

    it('pins one unarc version, shared by the build and the check (#801)', () => {
        const globals = [];
        parseStages(fs.readFileSync(DOCKERFILE, 'utf8'), globals);
        const pin = globals.find(g => /^UNARC_VERSION=/.test(g.args));
        assert(pin, 'no global ARG UNARC_VERSION');
        assert.match(pin.args, /^UNARC_VERSION=\d+\.\d+\.\d+$/);

        //  Stages redeclare it without a default, so there is one place to bump.
        for (const stage of stages) {
            for (const arg of stage.instructions.filter(i => i.name === 'ARG')) {
                assert.doesNotMatch(
                    arg.args,
                    /^UNARC_VERSION=/,
                    `${stage.name}: ${arg.args}`
                );
            }
        }
    });

    it('copies only the unarc binary and its licence into the runtime stage', () => {
        const copies = runtime.instructions
            .filter(i => i.name === 'COPY' && /^--from=unarc\b/.test(i.args))
            .map(i => i.args.replace(/^--from=unarc\s+/, ''));
        assert.deepEqual(copies.sort(), [
            '/opt/unarc/bin/unarc /usr/local/bin/unarc',
            '/opt/unarc/share/doc/unarc/ /usr/share/doc/unarc/',
        ]);
    });

    it('fetches a pinned, checksummed enig-term once for every platform', () => {
        const globals = [];
        parseStages(fs.readFileSync(DOCKERFILE, 'utf8'), globals);
        const version = globals.find(g => /^ENIG_TERM_VERSION=/.test(g.args));
        const sum = globals.find(g => /^ENIG_TERM_SHA256=/.test(g.args));
        assert(version, 'no global ARG ENIG_TERM_VERSION');
        assert.match(version.args, /^ENIG_TERM_VERSION=\d+\.\d+\.\d+$/);
        assert(sum, 'no global ARG ENIG_TERM_SHA256');
        assert.match(sum.args, /^ENIG_TERM_SHA256=[0-9a-f]{64}$/);

        const stage = stages.find(s => s.name === 'enig-term');
        assert(stage, 'no stage named "enig-term"');
        assert.notEqual(stage, runtime);
        //  the files are the same on every target, so fetch them once
        assert.equal(stage.platform, '$BUILDPLATFORM');
        const run = stage.instructions
            .filter(i => i.name === 'RUN')
            .map(i => i.args)
            .join(' && ');
        assert.match(
            run,
            /\$\{ENIG_TERM_SHA256\}\s+enig-term\.tar\.gz" \| sha256sum -c -/
        );
        assert.match(run, /test -f "enig-term-\$\{ENIG_TERM_VERSION\}\/index\.html"/);
        assert.doesNotMatch(
            run,
            /fetch-amiga-fonts/,
            'the image must not carry Amiga fonts'
        );
    });

    it('installs enig-term outside the default wsTerm.root, so the route stays off', () => {
        const copies = runtime.instructions
            .filter(i => i.name === 'COPY' && /^--from=enig-term\b/.test(i.args))
            .map(i => i.args.replace(/^--from=enig-term\s+/, ''));
        assert.deepEqual(copies, ['/opt/enig-term/ /opt/enig-term/']);

        //  a ws-term/ in the build context would land at the default root
        const patterns = fs
            .readFileSync(DOCKERIGNORE, 'utf8')
            .split('\n')
            .map(l => l.trim());
        assert(patterns.includes('ws-term'), '.dockerignore does not exclude ws-term');
    });

    it('reads LZX and ATR with unarc, and keeps RAR on unrar (#906)', () => {
        const env = runtime.instructions.find(
            i => i.name === 'ENV' && /^ENIGMA_UNARC_ARCHIVERS=/.test(i.args)
        );
        assert(env, 'runtime stage does not set ENIGMA_UNARC_ARCHIVERS');
        const names = env.args.replace(/^ENIGMA_UNARC_ARCHIVERS=/, '').split(',');
        assert.deepEqual(names.sort(), ['Atr', 'Lzx']);
    });

    it('checks every default archiver and info-extract tool while building (#905)', () => {
        const runs = runtime.instructions.filter(i => i.name === 'RUN').map(i => i.args);
        const check = runs.find(r => /docker\/check_tools\.js\b/.test(r));
        assert(check, 'runtime stage does not run docker/check_tools.js');
        assert.match(check, /--unarc-version "\$UNARC_VERSION"/);
        //  as a step of the chain, so a failure fails the build
        assert.match(check, /&& node \/enigma-bbs\/docker\/check_tools\.js/);

        const envAt = runtime.instructions.findIndex(
            i => i.name === 'ENV' && /^ENIGMA_UNARC_ARCHIVERS=/.test(i.args)
        );
        const checkAt = runtime.instructions.findIndex(i => i.args === check);
        assert(envAt >= 0 && envAt < checkAt, 'the check runs before the routing is set');
    });

    it('never starts the BBS while building the image', () => {
        //  The old file ran `pm2 start main.js` in the post-copy RUN. That
        //  actually launched main.js at build time and shipped whatever it
        //  wrote -- pm2 daemon state, and sqlite databases if the checkout
        //  had a config -- inside the image.
        for (const stage of stages) {
            for (const inst of stage.instructions.filter(i => i.name === 'RUN')) {
                assert.doesNotMatch(
                    inst.args,
                    /\bpm2 start\b/,
                    `${stage.name || 'runtime'}: ${inst.args}`
                );
                assert.doesNotMatch(
                    inst.args,
                    /\bnode main\.js\b/,
                    `${stage.name || 'runtime'}: ${inst.args}`
                );
            }
        }
    });

    it('keeps the version string it was built with, since the image has no .git (#1194)', () => {
        const argAt = runtime.instructions.findIndex(
            i => i.name === 'ARG' && /^ENIGMA_VERSION_STRING\b/.test(i.args)
        );
        assert(argAt >= 0, 'runtime stage does not declare ARG ENIGMA_VERSION_STRING');
        const envAt = runtime.instructions.findIndex(
            i =>
                i.name === 'ENV' &&
                i.args === 'ENIGMA_VERSION_STRING=${ENIGMA_VERSION_STRING}'
        );
        assert(envAt > argAt, 'runtime stage does not keep ENIGMA_VERSION_STRING in ENV');
    });

    it('keeps the staging copy of art, mods, config and www that the entrypoint seeds volumes from', () => {
        const runs = runtime.instructions
            .filter(i => i.name === 'RUN')
            .map(i => i.args)
            .join(' && ');
        for (const dir of ['art', 'mods', 'config', 'www']) {
            assert(
                new RegExp(`cp -rp ${dir}/\\* \\.\\./enigma-bbs-pre/${dir}/`).test(runs),
                `runtime stage does not stage ${dir}`
            );
        }
    });

    it('declares every volume it always has, plus userdata (#1221)', () => {
        const volumes = runtime.instructions
            .filter(i => i.name === 'VOLUME')
            .flatMap(i => i.args.split(' '));
        //  the first seven are what existing boards mount: never drop one
        for (const v of [
            '/enigma-bbs/art',
            '/enigma-bbs/config',
            '/enigma-bbs/db',
            '/enigma-bbs/filebase',
            '/enigma-bbs/logs',
            '/enigma-bbs/mods',
            '/mail',
            '/enigma-bbs/userdata',
        ]) {
            assert(volumes.includes(v), `runtime stage does not declare VOLUME ${v}`);
        }
        //  www holds stock templates: an anonymous volume, which compose keeps
        //  across a recreate, would pin the old image's. Mounting it is optional.
        assert(!volumes.includes('/enigma-bbs/www'), 'www must not be a VOLUME');
        //  #1217, #1227: the entrypoint links file_base to filebase, and mail
        //  to /mail, only when nothing is there; an image symlink would send a
        //  mount of the sysop's own at either path to the volume instead
        assert(!volumes.includes('/enigma-bbs/file_base'));
        assert(!volumes.includes('/enigma-bbs/mail'));
        const runs = runtime.instructions.filter(i => i.name === 'RUN').map(i => i.args);
        assert(!runs.some(r => /ln\s+-s\S*\s+\S*(filebase|\/mail)\b/.test(r)));
    });

    it('keeps a developer userdata directory out of the build context, as it does db', () => {
        const patterns = fs
            .readFileSync(DOCKERIGNORE, 'utf8')
            .split('\n')
            .map(l => l.trim());
        assert(patterns.includes('userdata'), '.dockerignore does not exclude userdata');
        assert(patterns.includes('db'));
    });
});

describe('.github/workflows/docker.yml cache (#814)', () => {
    let text;

    before(() => {
        text = fs.readFileSync(WORKFLOW, 'utf8').replace(/\r\n/g, '\n');
    });

    it('exports the build stage layers with mode=max, since mode=min drops discarded stages', () => {
        //  mode=min exports only the layers of the final image. With a
        //  builder stage that is exactly the wrong half: the npm ci layer
        //  that holds the QEMU native rebuilds lives in the discarded stage.
        const m = text.match(/cache-to:\s*(.*)/);
        assert(m, 'no cache-to in docker.yml');
        assert.match(m[1], /type=gha,mode=max/);
    });

    it('still writes no cache from a pull request', () => {
        const m = text.match(/cache-to:\s*(.*)/);
        assert.match(m[1], /github\.event_name != 'pull_request'/);
    });

    it('builds a pull request that changes what check_tools reads (#905)', () => {
        //  docker/check_tools.js reads the defaults through core/config.js,
        //  and checks util/exiftool2desc.js, so a change to any of them can
        //  fail the build.
        for (const path of [
            'core/config_default.js',
            'core/config.js',
            'core/config/unarc_archivers.js',
            'util/exiftool2desc.js',
        ]) {
            const re = new RegExp(
                `^\\s*- '${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'$`,
                'm'
            );
            assert.match(text, re, `docker.yml does not build on ${path}`);
        }
    });
});

describe('.github/workflows/docker.yml version string (#1194)', () => {
    let text;

    before(() => {
        text = fs.readFileSync(WORKFLOW, 'utf8').replace(/\r\n/g, '\n');
    });

    it('checks out every commit and tag, so git describe can find the release tag', () => {
        //  fetch-depth: 0 under the checkout step's with:, before the next step
        const lines = text.split('\n');
        const start = lines.findIndex(l => /uses: actions\/checkout@/.test(l));
        assert.ok(start >= 0, 'no checkout step');
        const rest = lines.slice(start + 1);
        const end = rest.findIndex(l => /^\s*- /.test(l));
        const step = end < 0 ? rest : rest.slice(0, end);
        assert.ok(
            step.some(l => /^\s*fetch-depth:\s*0\s*$/.test(l)),
            'checkout step has no fetch-depth: 0'
        );
    });

    it('works the string out with core/version.js and passes it as a build arg', () => {
        assert.match(text, /require\('\.\/core\/version\.js'\)\.getVersion\(\)/);
        assert.match(
            text,
            /build-args: \|\s+ENIGMA_VERSION_STRING=\$\{\{ steps\.version\.outputs\.string \}\}/
        );
    });
});

describe('.github/workflows/docker.yml image tags (#1197)', () => {
    let text;
    let lines;

    before(() => {
        text = fs.readFileSync(WORKFLOW, 'utf8').replace(/\r\n/g, '\n');
        lines = text.split('\n');
    });

    //  The lines of the block under the first line matching |re| at its
    //  indentation: every following line indented deeper, or blank.
    const blockAfter = re => {
        const start = lines.findIndex(l => re.test(l));
        assert.ok(start >= 0, `no line matching ${re}`);
        const indent = lines[start].search(/\S/);
        const block = [];
        for (const line of lines.slice(start + 1)) {
            if (line.trim() && line.search(/\S/) <= indent) {
                break;
            }
            block.push(line);
        }
        return block;
    };

    //  The lines of the step with |id|: from its "- " line to the next step.
    const stepLines = id => {
        const at = lines.findIndex(l => l.trim() === `id: ${id}`);
        assert.ok(at >= 0, `no step with id: ${id}`);
        let start = at;
        while (start > 0 && !/^\s*- /.test(lines[start])) {
            start--;
        }
        const indent = lines[start].search(/\S/);
        const step = [lines[start]];
        for (const line of lines.slice(start + 1)) {
            if (line.trim() && line.search(/\S/) <= indent) {
                break;
            }
            step.push(line);
        }
        return step;
    };

    //  The script of the step with |id|, dedented.
    const stepScript = id => {
        const at = lines.findIndex(l => l.trim() === `id: ${id}`);
        assert.ok(at >= 0, `no step with id: ${id}`);
        const runAt = lines.findIndex((l, i) => i > at && l.trim() === 'run: |');
        assert.ok(runAt > at, `step ${id} has no run: | block`);
        const indent = lines[runAt].search(/\S/);
        const body = [];
        for (const line of lines.slice(runAt + 1)) {
            if (line.trim() && line.search(/\S/) <= indent) {
                break;
            }
            body.push(line);
        }
        const strip = Math.min(...body.filter(l => l.trim()).map(l => l.search(/\S/)));
        return body.map(l => l.slice(strip)).join('\n');
    };

    it('runs on release and rc tags, with the same filters as release.yml', () => {
        const push = blockAfter(/^ {2}push:\s*$/);
        const tagsAt = push.findIndex(l => l.trim() === 'tags:');
        assert.ok(tagsAt >= 0, 'push has no tags filter');
        const patterns = push
            .slice(tagsAt + 1)
            .filter(l => /^\s*- /.test(l))
            .map(l => l.trim());
        assert.deepEqual(patterns, [
            "- 'v[0-9]+.[0-9]+.[0-9]+'",
            "- 'v[0-9]+.[0-9]+.[0-9]+-rc.[0-9]+'",
        ]);
        assert.ok(
            push.some(l => l.trim() === 'branches: [ master ]'),
            'push no longer builds master'
        );
    });

    it('pins every action by commit, with the version in a comment', () => {
        const uses = lines.filter(l => /^\s*(- )?uses:/.test(l));
        assert.ok(uses.length >= 6, `expected at least 6 actions, found ${uses.length}`);
        for (const line of uses) {
            assert.match(
                line,
                /uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/,
                `not pinned by commit: ${line.trim()}`
            );
        }
        for (const action of [
            'actions/checkout',
            'docker/metadata-action',
            'docker/setup-qemu-action',
            'docker/setup-buildx-action',
            'docker/login-action',
            'docker/build-push-action',
        ]) {
            assert.ok(
                uses.some(l => l.includes(`uses: ${action}@`)),
                `${action} is not used`
            );
        }
    });

    it('collapses master onto one concurrency group, and never cancels a release tag run', () => {
        const conc = blockAfter(/^concurrency:\s*$/).map(l => l.trim());
        assert.ok(
            conc.includes(
                'group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}'
            ),
            'concurrency group changed'
        );
        assert.ok(
            conc.includes(
                "cancel-in-progress: ${{ !startsWith(github.ref, 'refs/tags/') }}"
            ),
            'cancel-in-progress must be off for tags and on otherwise'
        );
    });

    it('takes the tags from metadata-action, with latest decided by the tags step', () => {
        const meta = stepLines('meta').map(l => l.trim());
        assert.ok(
            meta.some(l => l.startsWith('uses: docker/metadata-action@')),
            'the meta step is not metadata-action'
        );
        assert.ok(meta.includes('images: enigmabbs/enigma-bbs'));
        //  latest=auto would tag every release :latest, backports included
        const flavorAt = meta.indexOf('flavor: |');
        assert.ok(flavorAt >= 0, 'no flavor');
        assert.equal(meta[flavorAt + 1], 'latest=false');
        for (const tag of [
            'type=raw,value=edge,enable=${{ steps.tags.outputs.edge }}',
            'type=semver,pattern={{version}},enable=${{ steps.tags.outputs.version }}',
            'type=semver,pattern={{major}}.{{minor}},enable=${{ steps.tags.outputs.minor }}',
            'type=raw,value=latest,enable=${{ steps.tags.outputs.latest }}',
        ]) {
            assert.ok(meta.includes(tag), `metadata-action has no ${tag}`);
        }
        assert.ok(
            meta.includes(
                'org.opencontainers.image.version=${{ steps.version.outputs.string }}'
            ),
            'the version label is not the version string'
        );

        const build = blockAfter(/^\s*- name: Build and push\s*$/).map(l => l.trim());
        assert.ok(build.includes('tags: ${{ steps.meta.outputs.tags }}'));
        assert.ok(build.includes('labels: ${{ steps.meta.outputs.labels }}'));
        assert.ok(
            !lines.some(l => l.includes('enigmabbs/enigma-bbs:')),
            'an image tag is hard-coded'
        );
    });

    //
    //  The tags step's own script, run against a scratch repository's tags.
    //  Skipped where git or bash is not installed.
    //
    describe('the tags step, against real tags', function () {
        this.timeout(20000);

        const { execFileSync, spawnSync } = require('child_process');
        const os = require('os');
        const cleanEnv = Object.fromEntries(
            Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))
        );

        let tmpDir;
        let repo;
        let script;

        const git = (...args) =>
            execFileSync(
                'git',
                [
                    '-c',
                    'user.name=Test',
                    '-c',
                    'user.email=test@example.com',
                    '-c',
                    'commit.gpgsign=false',
                    '-c',
                    'tag.gpgsign=false',
                    ...args,
                ],
                { cwd: repo, env: cleanEnv, stdio: ['ignore', 'pipe', 'ignore'] }
            );

        const setTags = (...tags) => {
            const existing = git('tag', '-l').toString().split('\n').filter(Boolean);
            if (existing.length) {
                git('tag', '-d', ...existing);
            }
            for (const tag of tags) {
                git('tag', tag);
            }
        };

        //  pkgVersion: package.json's version in the checkout; by default the
        //  one a release tag names, so the tag check passes
        const run = (eventName, ref, pkgVersion) => {
            const output = paths.join(tmpDir, 'output');
            fs.writeFileSync(output, '');
            const fromTag = ref.startsWith('refs/tags/v')
                ? ref.slice('refs/tags/v'.length)
                : '0.6.3-beta';
            fs.writeFileSync(
                paths.join(repo, 'package.json'),
                JSON.stringify({ version: pkgVersion || fromTag })
            );
            const res = spawnSync('bash', ['-e', '-c', script], {
                cwd: repo,
                env: {
                    ...cleanEnv,
                    GITHUB_EVENT_NAME: eventName,
                    GITHUB_REF: ref,
                    GITHUB_OUTPUT: output,
                },
                encoding: 'utf8',
            });
            if (res.status !== 0) {
                return { failed: true, stdout: res.stdout };
            }
            return Object.fromEntries(
                fs
                    .readFileSync(output, 'utf8')
                    .split('\n')
                    .filter(Boolean)
                    .map(l => l.split('='))
            );
        };

        const tags = out =>
            ['edge', 'latest', 'version', 'minor'].filter(k => out[k] === 'true');

        before(function () {
            try {
                execFileSync('git', ['--version'], { stdio: 'ignore' });
                execFileSync('bash', ['--version'], { stdio: 'ignore' });
            } catch (e) {
                return this.skip();
            }
            script = stepScript('tags');
            tmpDir = fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-docker-tags-'));
            repo = paths.join(tmpDir, 'repo');
            fs.mkdirSync(repo);
            git('init', '-q');
            fs.writeFileSync(paths.join(repo, 'file.txt'), 'one\n');
            git('add', 'file.txt');
            git('commit', '-q', '-m', 'one');
        });

        after(() => {
            if (tmpDir) {
                fs.rmSync(tmpDir, { recursive: true, force: true });
            }
        });

        it('a release tag that does not match package.json publishes nothing', () => {
            setTags('v0.7.0');
            assert.ok(run('push', 'refs/tags/v0.7.0', '0.7.1').failed);
            assert.ok(run('push', 'refs/tags/v0.7.0', '0.6.3-beta').failed);
            assert.deepEqual(tags(run('push', 'refs/tags/v0.7.0', '0.7.0')), [
                'latest',
                'version',
                'minor',
            ]);
        });

        it('master: :edge and :latest until the first release, then :edge only', () => {
            setTags();
            assert.deepEqual(tags(run('push', 'refs/heads/master')), ['edge', 'latest']);

            //  an rc is not a release, and neither is an older style tag
            setTags('v0.7.0-rc.1', 'not-a-release', 'v0.6.3-beta');
            assert.deepEqual(tags(run('push', 'refs/heads/master')), ['edge', 'latest']);
            assert.deepEqual(tags(run('workflow_dispatch', 'refs/heads/master')), [
                'edge',
                'latest',
            ]);

            setTags('v0.7.0-rc.1', 'v0.7.0');
            assert.deepEqual(tags(run('push', 'refs/heads/master')), ['edge']);
        });

        it('a release tag: :X.Y.Z and :X.Y, and :latest only for the highest release', () => {
            setTags('v0.7.0');
            assert.deepEqual(tags(run('push', 'refs/tags/v0.7.0')), [
                'latest',
                'version',
                'minor',
            ]);

            //  a backport patch on an older line
            setTags('v0.7.0', 'v0.6.4');
            assert.deepEqual(tags(run('push', 'refs/tags/v0.6.4')), ['version', 'minor']);

            //  an rc of a higher version does not keep a release from :latest
            setTags('v0.7.0', 'v0.7.1', 'v0.8.0-rc.1');
            assert.deepEqual(tags(run('push', 'refs/tags/v0.7.1')), [
                'latest',
                'version',
                'minor',
            ]);

            //  compared as versions, not as strings
            setTags('v0.9.0', 'v0.10.0');
            assert.deepEqual(tags(run('push', 'refs/tags/v0.10.0')), [
                'latest',
                'version',
                'minor',
            ]);
            assert.deepEqual(tags(run('push', 'refs/tags/v0.9.0')), ['version', 'minor']);
        });

        it('an rc tag: :X.Y.Z-rc.N only', () => {
            setTags('v0.7.0', 'v0.7.1-rc.1');
            assert.deepEqual(tags(run('push', 'refs/tags/v0.7.1-rc.1')), ['version']);
            setTags('v0.7.0-rc.1');
            assert.deepEqual(tags(run('push', 'refs/tags/v0.7.0-rc.1')), ['version']);
        });

        it('a pull request publishes nothing, and other refs fail', () => {
            setTags();
            assert.deepEqual(tags(run('pull_request', 'refs/pull/12/merge')), []);
            assert.ok(run('workflow_dispatch', 'refs/heads/some-branch').failed);
            assert.ok(run('workflow_dispatch', 'refs/tags/v0.7').failed);
            assert.ok(run('workflow_dispatch', 'refs/tags/v0.7.0-beta').failed);
        });
    });
});

describe('docker/bin/docker-entrypoint.sh', () => {
    const ENTRYPOINT = paths.join(REPO_ROOT, 'docker', 'bin', 'docker-entrypoint.sh');
    let lines;

    before(() => {
        lines = fs
            .readFileSync(ENTRYPOINT, 'utf8')
            .split('\n')
            .filter(l => !/^\s*(#|$)/.test(l));
    });

    it('gives pm2-runtime a kill timeout that outlasts the shutdown, unless one is set', () => {
        //  PM2's default of 1600 ms SIGKILLs ENiGMA½ in the middle of its
        //  shutdown. pm2-runtime has no --kill-timeout option and ignores
        //  the flag; PM2_KILL_TIMEOUT is read by the PM2 it runs.
        const exp = lines.find(l => /PM2_KILL_TIMEOUT=/.test(l));
        assert(exp, 'PM2_KILL_TIMEOUT is not set');
        const m = exp.match(/export PM2_KILL_TIMEOUT="\$\{PM2_KILL_TIMEOUT:-(\d+)\}"/);
        assert(m, `not overridable: ${exp.trim()}`);
        const { ShutdownTimeoutMs } = require('../core/bbs.js');
        assert(
            Number(m[1]) > ShutdownTimeoutMs,
            `${m[1]} ms does not outlast the ${ShutdownTimeoutMs} ms shutdown timer`
        );

        const execAt = lines.findIndex(l => /exec pm2-runtime/.test(l));
        assert(lines.indexOf(exp) < execAt, 'set after pm2-runtime starts');
        assert.doesNotMatch(lines[execAt], /--kill-timeout/);
    });

    it('links file_base and mail to their volumes only when nothing is there (#1217, #1227)', () => {
        for (const [path, target] of [
            ['file_base', 'filebase'],
            ['mail', '/mail'],
        ]) {
            const at = lines.findIndex(l =>
                new RegExp(`ln -s ${target} "\\$BBS_ROOT_DIR/${path}"`).test(l)
            );
            assert(at > 0, `no link for ${path}`);
            assert.match(lines[at - 1], new RegExp(`! -e \\$BBS_ROOT_DIR/${path} `));
            assert.match(lines[at - 1], new RegExp(`! -L \\$BBS_ROOT_DIR/${path}`));
            //  a failed link warns; it must not stop the BBS starting
            assert.match(lines[at + 1], /\|\| printf "WARN:/);
        }
    });

    it('copies stock files without ownership, which a chown-refusing mount refuses (#1221)', () => {
        //  cp -p on root_squash NFS or CIFS copies the file, then exits
        //  non-zero, and the copy is reported as failed
        const copies = lines.filter(
            l => /\bcp\b/.test(l) && /\$src|BBS_STAGING_PATH\/(www|\$VOLUME)/.test(l)
        );
        //  www seeding, copy-missing, and the first-run seeding of art/config/mods
        assert.equal(copies.length, 3);
        for (const l of copies) {
            assert.match(l, /--preserve=mode,timestamps/);
            assert.doesNotMatch(l, /\bcp\s+(-\w*p|.*\s-\w*p\b)/);
        }
    });
});
