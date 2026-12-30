'use strict';

//
//  An archiver runs under a pty with nobody to answer it. One that stops to
//  ask something (unzip asking for the password of an encrypted ZIP) must not
//  hold up an FTN toss or an upload for good: every run is bounded.
//

const { strict: assert } = require('assert');
const fs = require('fs');
const os = require('os');
const paths = require('path');
const pty = require('node-pty');
const { spawnSync } = require('child_process');

const configModule = require('../core/config.js');
const configDefault = require('../core/config_default.js');
const logger = require('../core/logger.js');
const { ErrorCodes } = require('../core/enig_error.js');

const FakeArchiver = paths.join(
    __dirname,
    'fixtures',
    'archive_util',
    'fake_archiver.js'
);
const FakeType = 'application/x-fake-archiver';

const isRunning = pid => {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return 'EPERM' === e.code;
    }
};

const haveCommand = cmd => {
    const res = spawnSync(cmd, ['-v'], { encoding: 'utf8' });
    return !res.error;
};

describe('ArchiveUtil archiver time limits', function () {
    //  several cases wait out the idle bound, some more than once
    this.timeout(20000);

    let ArchiveUtil;
    let previousConfig;
    let util;
    let dir;
    let savedLimits;
    let originalSpawn;
    let spawned;
    let originalLog;
    let warnings;

    before(done => {
        const { fileTypes, archives } = configDefault();
        const run = extra => ({
            cmd: process.execPath,
            args: [FakeArchiver, '{archivePath}'].concat(extra),
        });
        archives.archivers.FakeArchiver = {
            compress: run(['{fileList}']),
            decompress: run(['{extractPath}']),
            extract: run(['{extractPath}', '{fileList}']),
            list: Object.assign(run([]), {
                entryMatch: '^\\s*([0-9]+)\\s+([^\\r\\n]+)$',
            }),
        };
        fileTypes[FakeType] = { desc: 'Fake', archiveHandler: 'FakeArchiver' };
        previousConfig = configModule._pushTestConfig({ fileTypes, archives });

        ArchiveUtil = require('../core/archive_util.js');
        util = new ArchiveUtil();
        util.init(false);

        savedLimits = Object.assign({}, ArchiveUtil.spawnLimits);

        require('../core/mime_util.js').startup(err => {
            require('mime-types').extensions[FakeType] = ['fakearc'];
            return done(err);
        });
    });

    after(() => {
        Object.assign(ArchiveUtil.spawnLimits, savedLimits);
        configModule._popTestConfig(previousConfig);
    });

    beforeEach(() => {
        dir = fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-archive-timeout-'));

        Object.assign(ArchiveUtil.spawnLimits, {
            //  roomy enough that a node start under CI load is not taken
            //  for an archiver gone quiet
            idleMs: 1500,
            maxMs: 10000,
            killGraceMs: 300,
        });

        spawned = [];
        originalSpawn = pty.spawn;
        pty.spawn = function (...args) {
            const proc = originalSpawn.apply(this, args);
            spawned.push(proc);
            return proc;
        };

        warnings = [];
        originalLog = logger.log;
        const noop = () => {};
        logger.log = {
            trace: noop,
            debug: noop,
            info: noop,
            warn: (obj, msg) => warnings.push({ obj, msg }),
            error: noop,
            fatal: noop,
        };
    });

    afterEach(() => {
        pty.spawn = originalSpawn;
        logger.log = originalLog;
        spawned.forEach(proc => {
            if (isRunning(proc.pid)) {
                try {
                    process.kill(proc.pid, 'SIGKILL');
                } catch (e) {
                    //  gone meanwhile
                }
            }
        });
        Object.assign(ArchiveUtil.spawnLimits, savedLimits);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const archive = mode => paths.join(dir, `${mode}.fakearc`);

    //  calls |check| with every callback made, |settleMs| after the first
    const collectCallbacks = (start, settleMs, check) => {
        const calls = [];
        start((...args) => {
            calls.push(args);
            if (1 === calls.length) {
                setTimeout(() => check(calls), settleMs);
            }
        });
    };

    describe('an archiver waiting at a prompt', () => {
        it('is killed, and calls back once with an error, after printing nothing for a while', done => {
            const archivePath = archive('prompt');
            const started = Date.now();
            collectCallbacks(
                cb => util.extractTo(archivePath, dir, FakeType, ['FILE_ID.DIZ'], cb),
                500,
                calls => {
                    assert.equal(calls.length, 1);
                    const [err] = calls[0];
                    assert.ok(err);
                    assert.equal(err.code, ErrorCodes.ExternalProcess);
                    assert.match(err.message, /Extraction timed out/);
                    assert.ok(Date.now() - started >= 1500);

                    assert.equal(spawned.length, 1);
                    assert.equal(isRunning(spawned[0].pid), false);

                    assert.equal(warnings.length, 1);
                    assert.equal(warnings[0].obj.action, 'Extraction');
                    assert.equal(warnings[0].obj.archivePath, archivePath);
                    done();
                }
            );
        });

        it('is bounded when decompressing, compressing and listing too', done => {
            const runs = [
                [
                    'Decompression',
                    cb => util.extractTo(archive('prompt'), dir, FakeType, cb),
                ],
                [
                    'Compression',
                    cb =>
                        util.compressTo(FakeType, archive('prompt'), ['a.txt'], dir, cb),
                ],
                ['List', cb => util.listEntries(archive('prompt'), FakeType, cb)],
            ];

            const next = index => {
                if (index >= runs.length) {
                    return done();
                }
                const [action, start] = runs[index];
                start(err => {
                    try {
                        assert.ok(err, `${action} called back without an error`);
                        assert.match(err.message, new RegExp(`: ${action} timed out`));
                    } catch (e) {
                        return done(e);
                    }
                    return next(index + 1);
                });
            };
            next(0);
        });

        it('is sent SIGKILL when it ignores SIGHUP', function (done) {
            if ('win32' === process.platform) {
                return this.skip();
            }

            util.extractTo(archive('stubborn'), dir, FakeType, ['FILE_ID.DIZ'], err => {
                assert.ok(err);
                assert.match(err.message, /timed out/);
                const { pid } = spawned[0];

                //  SIGHUP was ignored; SIGKILL follows after killGraceMs
                setTimeout(() => {
                    assert.equal(isRunning(pid), true);
                    setTimeout(() => {
                        assert.equal(isRunning(pid), false);
                        done();
                    }, 600);
                }, 100);
            });
        });
    });

    describe('an archiver that prints', () => {
        it('is not ended while it keeps printing, however long the run', done => {
            //  runs 3.6 s, over twice the idle bound, printing every 100 ms
            util.extractTo(archive('slow'), dir, FakeType, ['FILE_ID.DIZ'], err => {
                assert.ifError(err);
                assert.equal(warnings.length, 0);
                done();
            });
        });

        it('is ended once it outruns the overall bound', done => {
            Object.assign(ArchiveUtil.spawnLimits, { idleMs: 2000, maxMs: 400 });
            collectCallbacks(
                cb =>
                    util.extractTo(archive('chatty'), dir, FakeType, ['FILE_ID.DIZ'], cb),
                300,
                calls => {
                    assert.equal(calls.length, 1);
                    assert.match(
                        calls[0][0].message,
                        /Extraction timed out after 400 ms/
                    );
                    assert.equal(isRunning(spawned[0].pid), false);
                    done();
                }
            );
        });
    });

    describe('a run that finishes in time', () => {
        it('calls back once, without an error, on success', done => {
            collectCallbacks(
                cb => util.extractTo(archive('ok'), dir, FakeType, ['FILE_ID.DIZ'], cb),
                400,
                calls => {
                    assert.equal(calls.length, 1);
                    assert.ifError(calls[0][0]);
                    assert.equal(warnings.length, 0);
                    done();
                }
            );
        });

        it('lists entries as before', done => {
            util.listEntries(archive('ok'), FakeType, (err, entries) => {
                assert.ifError(err);
                assert.deepEqual(entries, [{ byteSize: 12, fileName: 'FILE_ID.DIZ' }]);
                done();
            });
        });

        it('still reports a failing exit code', done => {
            util.extractTo(archive('fail'), dir, FakeType, ['FILE_ID.DIZ'], err => {
                assert.ok(err);
                assert.match(err.message, /failed with exit code: 3/);
                done();
            });
        });

        it('does not swallow an exception thrown by the callback (#1470)', done => {
            //  node-pty mostly reports an exit from its native callback, where
            //  Node drops a throw (DEP0168); several runs make sure that path
            //  is taken at least once
            const runs = 5;
            const mochaHandlers = process.listeners('uncaughtException');
            process.removeAllListeners('uncaughtException');

            let raised = 0;
            const restore = () => {
                process.removeListener('uncaughtException', onUncaught);
                mochaHandlers.forEach(h => process.on('uncaughtException', h));
            };
            const onUncaught = e => {
                if (!/thrown by the callback/.test(e.message)) {
                    restore();
                    return done(e);
                }
                ++raised;
                return next();
            };
            process.on('uncaughtException', onUncaught);

            let started = 0;
            const next = () => {
                if (started === runs) {
                    restore();
                    try {
                        assert.equal(raised, runs);
                    } catch (e) {
                        return done(e);
                    }
                    return done();
                }
                ++started;
                util.extractTo(archive('ok'), dir, FakeType, ['FILE_ID.DIZ'], err => {
                    assert.ifError(err);
                    throw new Error('thrown by the callback');
                });
                //  a dropped throw leaves the run waiting here
                const pending = started;
                setTimeout(() => {
                    if (raised < pending && started === pending) {
                        restore();
                        done(
                            new Error(
                                `run ${pending}: the throw was swallowed, not raised`
                            )
                        );
                    }
                }, 3000).unref();
            };
            next();
        });

        it('takes the older spawnHandler(proc, action, cb) form', done => {
            const proc = pty.spawn(process.execPath, [FakeArchiver, archive('ok')], {});
            util.spawnHandler(proc, 'Extraction', err => {
                assert.ifError(err);
                done();
            });
        });
    });

    describe('with Info-ZIP and a password-protected ZIP', () => {
        let encrypted;

        before(function () {
            if (
                'win32' === process.platform ||
                !haveCommand('zip') ||
                !haveCommand('unzip')
            ) {
                this.skip();
            }
        });

        beforeEach(() => {
            fs.writeFileSync(paths.join(dir, 'FILE_ID.DIZ'), 'secret description\n');
            encrypted = paths.join(dir, 'upload.zip');
            const res = spawnSync(
                'zip',
                ['-q', '-P', 'secret', encrypted, 'FILE_ID.DIZ'],
                {
                    cwd: dir,
                    encoding: 'utf8',
                }
            );
            assert.equal(res.status, 0, res.stderr);
            fs.mkdirSync(paths.join(dir, 'out'));
        });

        it('fails at once with the default arguments, with no prompt to wait at', done => {
            Object.assign(ArchiveUtil.spawnLimits, { idleMs: 3000 });
            const started = Date.now();
            util.extractTo(
                encrypted,
                paths.join(dir, 'out'),
                'application/zip',
                ['FILE_ID.DIZ'],
                err => {
                    //  no check that nothing was written: ZipCrypto tells a
                    //  wrong password by one check byte, so about one run in
                    //  256 unzip takes the stand-in password, writes garbage
                    //  and then fails the CRC check (exit 2) (#1470)
                    assert.ok(err);
                    assert.doesNotMatch(err.message, /timed out/);
                    assert.match(err.message, /Extraction failed with exit code/);
                    assert.ok(Date.now() - started < 3000);
                    done();
                }
            );
        });

        it('is killed when an operator archiver lets unzip ask for the password', done => {
            const infoZip = configModule.get().archives.archivers.InfoZip;
            const savedArgs = infoZip.extract.args;
            infoZip.extract.args = [
                '-n',
                '{archivePath}',
                '{fileList}',
                '-d',
                '{extractPath}',
            ];

            util.extractTo(
                encrypted,
                paths.join(dir, 'out'),
                'application/zip',
                ['FILE_ID.DIZ'],
                err => {
                    infoZip.extract.args = savedArgs;
                    assert.ok(err);
                    assert.match(err.message, /Extraction timed out/);
                    setTimeout(() => {
                        assert.equal(isRunning(spawned[0].pid), false);
                        done();
                    }, 200);
                }
            );
        });
    });
});
