'use strict';

//
//  After `npm ci`, check that a fresh install actually works on this OS and
//  Node.js version (#1322). Run by .github/workflows/install.yml:
//
//      node .github/scripts/install-check.js [--expect-compiled]
//
//  1. better-sqlite3 opens a database, using the prebuilt binary that
//     prebuild-install downloaded for this Node.js version -- not one compiled
//     by `npm ci`, which would need Python and a C++ compiler on the sysop's
//     machine. Both end up at build/Release/better_sqlite3.node; a compile is
//     told apart by what node-gyp leaves next to it (see compileArtifacts()).
//     With --expect-compiled (`npm ci --build-from-source`), it must be a
//     compiled one instead.
//  2. node-pty runs a child process in a pseudo terminal. On Windows and
//     macOS it must be the prebuilt binary from its package too.
//  3. oputil.js --help runs.
//  4. ./main.js starts with a throwaway configuration (test/live/instance.js)
//     and answers a telnet caller.
//

const { strict: assert } = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const paths = require('path');
const { spawn, spawnSync } = require('child_process');

const REPO_ROOT = paths.join(__dirname, '..', '..');
const expectCompiled = process.argv.includes('--expect-compiled');

//  the native modules loaded so far, relative to node_modules/
function loadedNative() {
    const nm = paths.join(REPO_ROOT, 'node_modules') + paths.sep;
    return Object.keys(require.cache)
        .filter(k => k.endsWith('.node') && k.startsWith(nm))
        .map(k => k.slice(nm.length).split(paths.sep).join('/'));
}

function step(name) {
    console.log(`\n== ${name}`);
}

//  What node-gyp leaves in better-sqlite3's build/ when it compiles: its
//  configure step writes config.gypi on every OS, then a Makefile and
//  Release/obj.target/ (Linux, macOS) or a .sln, .vcxproj files and
//  Release/obj/ (Windows). prebuild-install extracts only
//  Release/better_sqlite3.node.
function compileArtifacts(buildDir) {
    if (!fs.existsSync(buildDir)) {
        return [];
    }
    const found = fs
        .readdirSync(buildDir)
        .filter(
            f => ['config.gypi', 'Makefile'].includes(f) || /\.(sln|vcxproj)$/.test(f)
        );
    ['obj.target', 'obj'].forEach(d => {
        if (fs.existsSync(paths.join(buildDir, 'Release', d))) {
            found.push(`Release/${d}`);
        }
    });
    return found;
}

function checkBetterSqlite3() {
    step('better-sqlite3');
    const Database = require('better-sqlite3');
    const db = new Database(':memory:');
    const { v } = db.prepare('SELECT sqlite_version() AS v').get();
    db.close();

    const binary = loadedNative().find(k => k.startsWith('better-sqlite3/'));
    console.log(`SQLite ${v}, loaded ${binary}`);
    assert.ok(binary, 'no better-sqlite3 native module was loaded');
    assert.match(binary, /^better-sqlite3\/build\/Release\//);

    const buildDir = paths.join(REPO_ROOT, 'node_modules', 'better-sqlite3', 'build');
    const artifacts = compileArtifacts(buildDir);
    if (expectCompiled) {
        assert.ok(
            artifacts.length > 0,
            `expected a compile, but ${buildDir} has none of its files`
        );
        console.log(`compiled (${artifacts.join(', ')})`);
        return;
    }
    assert.deepEqual(
        artifacts,
        [],
        `npm ci compiled better-sqlite3 rather than using a prebuilt binary (${buildDir})`
    );
    console.log('prebuilt (nothing compiled)');
}

function checkNodePty() {
    step('node-pty');
    const pty = require('node-pty');
    return new Promise((resolve, reject) => {
        let output = '';
        const term = pty.spawn(process.execPath, ['-e', 'console.log("pty " + "ok")'], {
            cols: 80,
            rows: 25,
            cwd: REPO_ROOT,
        });
        const giveUp = setTimeout(() => {
            term.kill();
            reject(
                new Error(`node-pty: no output in time; got ${JSON.stringify(output)}`)
            );
        }, 20000);
        term.onData(d => {
            output += d;
        });
        term.onExit(() => {
            clearTimeout(giveUp);
            //  ConPTY can deliver the last output just after the exit
            setTimeout(() => {
                try {
                    assert.match(
                        output,
                        /pty ok/,
                        `node-pty output: ${JSON.stringify(output)}`
                    );
                    const binaries = loadedNative().filter(k =>
                        k.startsWith('node-pty/')
                    );
                    console.log(`ran a child in a pty, loaded ${binaries.join(', ')}`);
                    assert.ok(
                        binaries.length > 0,
                        'no node-pty native module was loaded'
                    );
                    if (['win32', 'darwin'].includes(process.platform)) {
                        binaries.forEach(b =>
                            assert.match(
                                b,
                                /^node-pty\/prebuilds\//,
                                'expected the prebuilt binary'
                            )
                        );
                    }
                    resolve();
                } catch (e) {
                    reject(e);
                }
            }, 500);
        });
    });
}

function checkOputil() {
    step('oputil.js --help');
    const r = spawnSync(process.execPath, ['oputil.js', '--help'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
    });
    assert.equal(
        r.status,
        0,
        `oputil.js --help exited ${r.status}:\n${r.stdout}${r.stderr}`
    );
    //  the usage text goes to stderr
    const text = `${r.stdout}${r.stderr}`;
    assert.match(text, /usage: oputil\.js/);
    console.log(text.split('\n')[0]);
}

//  Resolves with the bytes a telnet caller on |port| is sent in the first
//  moments: the server's option negotiation.
function telnetCaller(port) {
    return new Promise(resolve => {
        let bytes = 0;
        const c = net.connect(port, '127.0.0.1');
        c.setTimeout(3000, () => c.destroy());
        c.on('data', chunk => {
            bytes += chunk.length;
            c.destroy();
        });
        c.on('error', () => {});
        c.on('close', () => resolve(bytes));
    });
}

async function checkStartup() {
    step('main.js startup');
    const { freePort, writeInstance } = require(
        paths.join(REPO_ROOT, 'test', 'live', 'instance')
    );
    const dir = fs.mkdtempSync(paths.join(os.tmpdir(), 'enigma-install-check-'));
    const port = await freePort();
    const configDir = writeInstance(dir, port, 'Install Check');

    const child = spawn(process.execPath, ['main.js', '--config', configDir], {
        cwd: REPO_ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const exited = new Promise(resolve =>
        child.on('exit', (code, signal) => resolve({ code, signal }))
    );

    try {
        await new Promise((resolve, reject) => {
            const giveUp = setTimeout(
                () => reject(new Error(`main.js did not start in time:\n${output}`)),
                60000
            );
            const onData = chunk => {
                output += chunk;
                if (output.includes('System started!')) {
                    clearTimeout(giveUp);
                    resolve();
                }
            };
            child.stdout.setEncoding('utf8').on('data', onData);
            child.stderr.setEncoding('utf8').on('data', onData);
            exited.then(({ code, signal }) => {
                clearTimeout(giveUp);
                reject(
                    new Error(
                        `main.js exited (${code ?? signal}) before starting:\n${output}`
                    )
                );
            });
        });
        console.log('System started!');

        const bytes = await telnetCaller(port);
        assert.ok(bytes > 0, 'the telnet server sent a caller nothing');
        console.log(`a telnet caller on port ${port} was sent ${bytes} bytes`);
    } finally {
        child.kill();
        await exited;
        try {
            fs.rmSync(dir, {
                recursive: true,
                force: true,
                maxRetries: 5,
                retryDelay: 500,
            });
        } catch (e) {
            console.log(`(could not remove ${dir}: ${e.message})`);
        }
    }
}

async function main() {
    console.log(`Node.js ${process.version} on ${process.platform}-${process.arch}`);
    checkBetterSqlite3();
    await checkNodePty();
    checkOputil();
    await checkStartup();
    console.log('\nInstall check passed.');

    //  On Windows node-pty's ConPTY connection keeps the event loop alive
    //  after the child exits and the terminal is killed, so the script would
    //  never end on its own: end it here.
    process.exit(0);
}

main().catch(err => {
    console.error(`\nInstall check FAILED: ${err.stack || err.message}`);
    process.exit(1);
});
