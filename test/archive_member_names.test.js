'use strict';

//
//  Archive member names reach an archiver as arguments -- the {fileList} of an
//  extract -- and they come from the archive's own listing. extractTo()
//  refuses member names that an archiver could read as options, whatever the
//  archiver (one from config.hjson may splice them in anywhere), and the
//  default archivers end option parsing with "--" where the tool supports it.
//
//  The last part runs the real GNU tar, if there is one, on an archive whose
//  description file has such a name, and checks that nothing but extraction
//  happens (the probe file in this test's own temp directory stays absent).
//

const { strict: assert } = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const paths = require('path');
const pty = require('node-pty');
const Database = require('better-sqlite3');

const configModule = require('../core/config.js');
const configDefault = require('../core/config_default.js');
const dbModule = require('../core/database.js');
const loggerModule = require('../core/logger.js');
const { ErrorReasons } = require('../core/enig_error.js');

//  file_base_area captures Config, the file DB and the logger when first
//  required, and ArchiveUtil keeps a singleton built from the config of the
//  day: both are loaded afresh here, and the cached copies put back after.
const FRESH = ['../core/file_base_area.js', '../core/archive_util.js'];

function isGnuTar() {
    const res = spawnSync('tar', ['--version'], { encoding: 'utf8' });
    return 0 === res.status && /GNU tar/.test(res.stdout);
}

describe('Archive member names given to archivers', function () {
    this.timeout(20000);

    let ArchiveUtil;
    let FileArea;
    let util;
    let previousConfig;
    let previousLog;
    let previousFileDb;
    const savedModules = {};
    const warnings = [];
    let dir;

    before(done => {
        const config = configDefault();

        //  a sysop's own tar entry, without '--', as the defaults were
        config.archives.archivers.OldTar = {
            extract: {
                cmd: 'tar',
                args: ['-xvf', '{archivePath}', '-C', '{extractPath}', '{fileList}'],
            },
        };
        //  ...and one that hands its names to a shell script as "$@"
        config.archives.archivers.ShellWrapped = {
            extract: {
                cmd: '/bin/sh',
                args: [
                    '-c',
                    'exec tar -xf "$0" -C "$1" "$@"',
                    '{archivePath}',
                    '{extractPath}',
                    '{fileList}',
                ],
            },
        };
        config.fileTypes['application/x-enig-old-tar'] = {
            desc: 'Test tar',
            ext: '.oldtar',
            archiveHandler: 'OldTar',
        };
        config.fileTypes['application/x-enig-sh-tar'] = {
            desc: 'Test tar',
            ext: '.shtar',
            archiveHandler: 'ShellWrapped',
        };
        previousConfig = configModule._pushTestConfig(config);

        previousFileDb = dbModule.dbs.file;
        const db = new Database(':memory:');
        db.exec(
            'CREATE TABLE file (file_id INTEGER PRIMARY KEY, area_tag, file_sha256);'
        );
        dbModule.dbs.file = db;

        previousLog = loggerModule.log;
        const noop = () => {};
        const log = {
            warn: (obj, msg) => warnings.push({ obj, msg }),
            info: noop,
            trace: noop,
            debug: noop,
            error: noop,
            fatal: noop,
            child: () => log,
        };
        loggerModule.log = log;

        FRESH.forEach(m => {
            const key = require.resolve(m);
            savedModules[key] = require.cache[key];
            delete require.cache[key];
        });
        FileArea = require('../core/file_base_area.js');
        ArchiveUtil = require('../core/archive_util.js');
        ArchiveUtil.getInstance(false);
        util = new ArchiveUtil();
        util.init(false);

        require('../core/mime_util.js').startup(err => {
            const extensions = require('mime-types').extensions;
            extensions['application/x-enig-old-tar'] = ['oldtar'];
            extensions['application/x-enig-sh-tar'] = ['shtar'];
            return done(err);
        });
    });

    after(() => {
        const extensions = require('mime-types').extensions;
        delete extensions['application/x-enig-old-tar'];
        delete extensions['application/x-enig-sh-tar'];
        Object.entries(savedModules).forEach(([key, mod]) => {
            if (mod) {
                require.cache[key] = mod;
            } else {
                delete require.cache[key];
            }
        });
        loggerModule.log = previousLog;
        dbModule.dbs.file.close();
        dbModule.dbs.file = previousFileDb;
        configModule._popTestConfig(previousConfig);
    });

    beforeEach(() => {
        dir = fs.realpathSync(fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-member-')));
        warnings.length = 0;
    });

    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    describe('isSafeMemberArg()', () => {
        [
            ['a leading "-"', '-x'],
            ['a leading "--"', '--x=y FILE_ID.DIZ'],
            ['a leading "@"', '@files.txt'],
            ['a NUL', 'FILE\0ID.DIZ'],
            ['a CR', 'FILE_ID.DIZ\r'],
            ['an LF', 'FILE\nID.DIZ'],
            ['nothing', ''],
            ['undefined', undefined],
            ['null', null],
            ['a number', 42],
        ].forEach(([what, name]) => {
            it(`refuses ${what}`, () => {
                assert.equal(ArchiveUtil.isSafeMemberArg(name), false);
            });
        });

        it('refuses a leading "/" on Windows only', () => {
            assert.equal(ArchiveUtil.isSafeMemberArg('/x', 'win32'), false);
            assert.equal(ArchiveUtil.isSafeMemberArg('/x', 'linux'), true);
        });

        [
            '\u2010', //  hyphen
            '\u2011', //  non-breaking hyphen
            '\u2012', //  figure dash
            '\u2013', //  en dash
            '\u2014', //  em dash
            '\u2015', //  horizontal bar
            '\u2212', //  minus sign
            '\ufe58', //  small em dash
            '\ufe63', //  small hyphen-minus
            '\uff0d', //  fullwidth hyphen-minus
            '\u00ad', //  soft hyphen
            '\uff0b', //  fullwidth plus sign
            '\uff0f', //  fullwidth solidus
            '\uff20', //  fullwidth commercial at
        ].forEach(dash => {
            const code = dash.codePointAt(0).toString(16).toUpperCase();
            it(`refuses a leading U+${code} on Windows only`, () => {
                assert.equal(ArchiveUtil.isSafeMemberArg(`${dash}x`, 'win32'), false);
                assert.equal(ArchiveUtil.isSafeMemberArg(`${dash}x`, 'linux'), true);
                assert.equal(ArchiveUtil.isSafeMemberArg(`x${dash}y`, 'win32'), true);
            });
        });

        [
            'FILE_ID.DIZ',
            'sub/dir/README.TXT',
            'my-file.txt',
            'trailing-',
            'a@b.nfo',
            'ünïcødé ファイル.nfo',
            'name with spaces.diz',
        ].forEach(name => {
            it(`accepts ${JSON.stringify(name)}`, () => {
                assert.equal(ArchiveUtil.isSafeMemberArg(name), true);
                assert.equal(ArchiveUtil.isSafeMemberArg(name, 'win32'), true);
            });
        });
    });

    describe('extractTo() with a stand-in for the archiver', () => {
        let originalSpawn;
        let spawned;

        beforeEach(() => {
            spawned = [];
            originalSpawn = pty.spawn;
            pty.spawn = (cmd, args) => {
                spawned.push({ cmd, args });
                return {
                    onData: () => {},
                    onExit: handler => process.nextTick(() => handler({ exitCode: 0 })),
                };
            };
        });

        afterEach(() => {
            pty.spawn = originalSpawn;
        });

        const archive = () => paths.join(dir, 'upload.tar');
        const hostile = '--x=y FILE_ID.DIZ';

        it('never passes a refused name, and extracts the rest', done => {
            util.extractTo(
                archive(),
                dir,
                'application/x-tar',
                [hostile, 'README.TXT', '@list', 'sub/FILE_ID.DIZ'],
                err => {
                    assert.ifError(err);
                    assert.equal(spawned.length, 1);
                    const { cmd, args } = spawned[0];
                    assert.equal(cmd, 'tar');
                    assert.deepEqual(args, [
                        '-xvf',
                        archive(),
                        '-C',
                        dir,
                        '--',
                        'README.TXT',
                        'sub/FILE_ID.DIZ',
                    ]);

                    const warning = warnings.find(w => /Refusing/.test(w.msg));
                    assert.ok(warning, 'the refused names are logged');
                    assert.deepEqual(warning.obj.refused, [hostile, '@list']);
                    done();
                }
            );
        });

        it('calls back with an error, and spawns no archiver, when every name is refused', done => {
            util.extractTo(archive(), dir, 'application/x-tar', [hostile, '-x'], err => {
                assert.ok(err);
                assert.equal(err.reasonCode, ErrorReasons.RefusedMemberName);
                assert.equal(spawned.length, 0);
                done();
            });
        });

        it('refuses names for an archiver from config.hjson too', done => {
            util.extractTo(
                paths.join(dir, 'upload.shtar'),
                dir,
                'application/x-enig-sh-tar',
                ['-x', 'FILE_ID.DIZ'],
                err => {
                    assert.ifError(err);
                    assert.equal(spawned.length, 1);
                    assert.equal(spawned[0].args.includes('-x'), false);
                    assert.equal(
                        spawned[0].args[spawned[0].args.length - 1],
                        'FILE_ID.DIZ'
                    );
                    done();
                }
            );
        });

        it('refuses names when it falls back to a full decompress', done => {
            //  the archiver has no extract verb: the names are not passed, but
            //  a caller asking only for refused names still gets the error
            const config = configModule.get();
            const saved = config.archives.archivers.OldTar.extract;
            delete config.archives.archivers.OldTar.extract;
            config.archives.archivers.OldTar.decompress = {
                cmd: 'tar',
                args: ['-xf', '{archivePath}', '-C', '{extractPath}'],
            };
            util.reloadConfig();

            util.extractTo(
                paths.join(dir, 'upload.oldtar'),
                dir,
                'application/x-enig-old-tar',
                [hostile],
                err => {
                    config.archives.archivers.OldTar.extract = saved;
                    delete config.archives.archivers.OldTar.decompress;
                    util.reloadConfig();

                    assert.ok(err);
                    assert.equal(err.reasonCode, ErrorReasons.RefusedMemberName);
                    assert.equal(spawned.length, 0);
                    done();
                }
            );
        });

        it('leaves a full decompress (no file list) alone', done => {
            util.extractTo(archive(), dir, 'application/x-tar', err => {
                assert.ifError(err);
                assert.equal(spawned.length, 1);
                done();
            });
        });
    });

    describe('default extract arguments', () => {
        //  each verified to accept '--' there; see the comments in config_default.js
        ['7Zip', 'Arj', 'Rar', 'TarGz'].forEach(name => {
            it(`${name} ends option parsing before the archive's member names`, () => {
                const { args } = configDefault().archives.archivers[name].extract;
                const dashes = args.indexOf('--');
                assert.ok(dashes > -1, `${name} extract args have no "--"`);
                assert.ok(dashes < args.indexOf('{fileList}'));
            });
        });
    });

    describe('with GNU tar', () => {
        let probe;

        before(function () {
            //  GNU tar on Windows reads "C:\..." as a file on the host "C"
            if ('win32' === process.platform || !isGnuTar()) {
                this.skip();
            }
        });

        beforeEach(() => {
            probe = paths.join(dir, 'probe.txt');
            fs.mkdirSync(paths.join(dir, 'src'));
            fs.mkdirSync(paths.join(dir, 'out'));
        });

        //  A tar of src/'s |files| ({ name: text }), where each name in |rename|
        //  is stored under another name. GNU tar writes names too long for the
        //  header as long-name entries.
        const makeTar = (archiveName, files, rename = {}) => {
            Object.entries(files).forEach(([name, data]) =>
                fs.writeFileSync(paths.join(dir, 'src', name), data)
            );
            const transforms = Object.entries(rename).map(
                ([from, to]) => `--transform=s|^${from.replace(/\./g, '\\.')}$|${to}|`
            );
            const archive = paths.join(dir, archiveName);
            const res = spawnSync(
                'tar',
                ['-cf', archive, ...transforms, '--', ...Object.keys(files)],
                { cwd: paths.join(dir, 'src'), encoding: 'utf8' }
            );
            assert.equal(res.status, 0, res.stderr);
            return archive;
        };

        const optionLikeName = () => `--to-command=touch ${probe} FILE_ID.DIZ`;

        //  checks the archive really holds the name, so a pass means something
        const assertListed = (archive, name) => {
            const res = spawnSync('tar', ['-tf', archive], { encoding: 'utf8' });
            assert.ok(res.stdout.split('\n').includes(name), res.stdout);
        };

        const hostileArchive = (extra = {}) => {
            const archive = makeTar(
                'upload.tar',
                Object.assign({ 'ODD.DIZ': 'odd\n' }, extra),
                { 'ODD.DIZ': optionLikeName() }
            );
            assertListed(archive, optionLikeName());
            return archive;
        };

        const scan = (archivePath, done, check) =>
            FileArea.scanFile(archivePath, { areaTag: 'test' }, (err, fileEntry) => {
                try {
                    assert.ifError(err);
                    assert.equal(
                        fs.existsSync(probe),
                        false,
                        'the name was read as an option'
                    );
                    check(fileEntry);
                } catch (e) {
                    return done(e);
                }
                return done();
            });

        ['application/x-tar', 'application/x-enig-old-tar'].forEach(archType => {
            it(`extractTo() does not give tar the name (${archType})`, done => {
                const archive = hostileArchive();
                util.extractTo(
                    archive,
                    paths.join(dir, 'out'),
                    archType,
                    [optionLikeName()],
                    err => {
                        assert.ok(err);
                        assert.equal(err.reasonCode, ErrorReasons.RefusedMemberName);
                        assert.equal(
                            fs.existsSync(probe),
                            false,
                            'the name was read as an option'
                        );
                        done();
                    }
                );
            });
        });

        it('a scan reads the plain FILE_ID.DIZ instead', done => {
            const archive = hostileArchive({
                'FILE_ID.DIZ': 'the real description\n',
                'PROGRAM.EXE': 'MZ',
            });
            scan(archive, done, fileEntry => {
                assert.equal(fileEntry.desc.trim(), 'the real description');
                assert.ok(
                    warnings.some(w => /Not reading description/.test(w.msg)),
                    'the passed over name is logged'
                );
            });
        });

        it('a scan with no other description file finds none', done => {
            const archive = hostileArchive({ 'PROGRAM.EXE': 'MZ' });
            scan(archive, done, fileEntry => {
                assert.equal(fileEntry.descSrc, undefined);
            });
        });

        //
        //  A lone entry is extracted on its own to look at it. When its name is
        //  refused, the description comes from the file name and the scan goes
        //  on as an archive: it does not fail over to the plain-file path, which
        //  would start the description step a second time.
        //
        it('a scan of an archive holding only that entry takes the file name', done => {
            const archive = hostileArchive();
            const steps = [];
            const extracts = [];
            const originalSpawn = pty.spawn;
            pty.spawn = (cmd, args, opts) => {
                if ('tar' === cmd && args.some(a => /^-x/.test(a))) {
                    extracts.push(args);
                }
                return originalSpawn(cmd, args, opts);
            };

            FileArea.scanFile(
                archive,
                { areaTag: 'test' },
                (stepInfo, next) => {
                    steps.push(stepInfo.step);
                    return next(null);
                },
                (err, fileEntry) => {
                    pty.spawn = originalSpawn;
                    try {
                        assert.ifError(err);
                        assert.equal(fs.existsSync(probe), false);
                        assert.deepEqual(extracts, [], 'nothing was extracted');
                        assert.equal(fileEntry.descSrc, 'fileName');
                        assert.equal(
                            fileEntry.desc,
                            FileArea.getDescFromFileName(archive)
                        );
                        assert.equal(fileEntry.meta.archive_type, 'application/x-tar');
                        assert.deepEqual(
                            steps.filter(s => 'desc_files_start' === s),
                            ['desc_files_start'],
                            'the archive path finished by itself'
                        );
                    } catch (e) {
                        return done(e);
                    }
                    return done();
                }
            );
        });
    });
});

//
//  A non-batch upload's file name is typed by the caller. The protocol program
//  (sexyz) gets it as an argument of its own and writes the file under it,
//  relative to the receive directory.
//
describe('Non-batch upload file names', () => {
    const PROTOCOLS = {
        xmodemSexyz: {
            external: {
                recvCmd: 'sexyz',
                recvArgsNonBatch: ['-telnet', 'rC', '{fileName}'],
            },
        },
    };
    let previousConfig;
    let FileUtil;
    let TransferModule;
    let UploadModule;
    let recvDir;
    //  both capture Config when first required (see upload_done_menu.test.js)
    const RELOAD = ['../core/file_base_area.js', '../core/upload.js'];
    const savedUploadModules = {};

    before(() => {
        previousConfig = configModule._pushTestConfig({
            debug: { assertsEnabled: false },
            menus: { cls: false },
            general: { boardName: 'ENiGMA½ BBS' },
            fileBase: { areas: {}, storageTags: {}, areaStoragePrefix: os.tmpdir() },
            fileTransferProtocols: PROTOCOLS,
        });
        RELOAD.forEach(m => {
            const key = require.resolve(m);
            savedUploadModules[key] = require.cache[key];
            delete require.cache[key];
        });
        FileUtil = require('../core/file_util.js');
        TransferModule = require('../core/file_transfer.js').getModule;
        UploadModule = require('../core/upload.js').getModule;
    });

    after(() => {
        Object.entries(savedUploadModules).forEach(([key, mod]) => {
            if (mod) {
                require.cache[key] = mod;
            } else {
                delete require.cache[key];
            }
        });
        configModule._popTestConfig(previousConfig);
    });

    beforeEach(() => {
        recvDir = fs.realpathSync(fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-recv-')));
    });

    afterEach(() => fs.rmSync(recvDir, { recursive: true, force: true }));

    describe('checkRecvFileName()', () => {
        [
            ['../x', '..x'],
            ['..\\x', '..x'],
            ['../../etc/x', '....etcx'],
            ['/etc/x', 'etcx'],
            ['C:\\x', 'Cx'],
            ['-x', 'x'],
            ['--x.zip', 'x.zip'],
            ['+x', 'x'],
            ['@x', 'x'],
            [' - -x.zip', 'x.zip'],
            ['GAME-1.ZIP', 'GAME-1.ZIP'],
            ['ünïcødé.zip', 'ünïcødé.zip'],
        ].forEach(([typed, expected]) => {
            it(`uses ${JSON.stringify(typed)} as ${JSON.stringify(expected)}, in the receive directory`, () => {
                const { fileName, error } = FileUtil.checkRecvFileName(
                    typed,
                    recvDir,
                    'linux'
                );
                assert.ifError(error);
                assert.equal(fileName, expected);
                assert.equal(FileUtil.safeRecvFileName(typed), expected);
                assert.equal(paths.dirname(paths.resolve(recvDir, fileName)), recvDir);
            });
        });

        const refused = [
            '1x.zip',
            '-1x.zip',
            '..',
            '...',
            '---',
            '/',
            '',
            undefined,
            '-CON',
            ' nul',
            '+aux.txt',
            '@-+PRN.zip',
            'lpt1.txt',
        ];
        refused.forEach(typed => {
            it(`refuses ${JSON.stringify(typed)}`, () => {
                const { fileName, error } = FileUtil.checkRecvFileName(typed, recvDir);
                assert.ok(error);
                assert.equal(fileName, undefined);
            });
        });

        it('makes a name that is already what it would make of it', () => {
            [
                ...refused.filter(t => 'string' === typeof t),
                '../x',
                '..\\x',
                '/etc/x',
                'C:\\x',
                '-x',
                '+x',
                '@x',
                ' - -x.zip',
                '- .CON',
                '-.-x',
                'ünïcødé.zip',
            ].forEach(typed => {
                const once = FileUtil.safeRecvFileName(typed);
                assert.equal(
                    FileUtil.safeRecvFileName(once),
                    once,
                    JSON.stringify(typed)
                );
            });
        });

        [
            ['ünïcødé.zip', 'non-ASCII'],
            ['\uff20x.zip', 'a fullwidth "@"'],
            ['\uff0dx.zip', 'a fullwidth "-"'],
            ['\uff11x.zip', 'a fullwidth digit'],
            ['x\u2215y.zip', 'a division slash'],
        ].forEach(([typed, what]) => {
            it(`refuses ${what} on Windows only`, () => {
                assert.ok(FileUtil.checkRecvFileName(typed, recvDir, 'win32').error);
                assert.ifError(FileUtil.checkRecvFileName(typed, recvDir, 'linux').error);
            });
        });

        it('accepts a plain ASCII name on Windows', () => {
            const { fileName, error } = FileUtil.checkRecvFileName(
                'GAME-1.ZIP',
                recvDir,
                'win32'
            );
            assert.ifError(error);
            assert.equal(fileName, 'GAME-1.ZIP');
        });
    });

    describe('the transfer', () => {
        const make = recvFileName =>
            new TransferModule({
                menuName: 'recvFilesFromUser',
                menuConfig: { config: {} },
                client: {},
                extraArgs: {
                    protocol: 'xmodemSexyz',
                    direction: 'recv',
                    recvDirectory: recvDir,
                    recvFileName,
                },
            });

        it('passes the protocol program the checked name', done => {
            const m = make('../--x.zip');
            assert.equal(m.recvFileName, '..--x.zip');
            m.prepAndBuildRecvArgs((err, args) => {
                assert.ifError(err);
                assert.deepEqual(args, ['-telnet', 'rC', '..--x.zip']);
                done();
            });
        });

        it('strips a leading "-" from what it is given', done => {
            const m = make('--x.zip');
            m.prepAndBuildRecvArgs((err, args) => {
                assert.ifError(err);
                assert.deepEqual(args, ['-telnet', 'rC', 'x.zip']);
                done();
            });
        });

        ['--', '1x.zip', '/'].forEach(typed => {
            it(`fails, rather than receive a batch, for ${JSON.stringify(typed)}`, done => {
                const m = make(typed);
                assert.equal(m.recvFileName, undefined);
                m.prepAndBuildRecvArgs((err, args) => {
                    assert.ok(err);
                    assert.equal(args, undefined);
                    done();
                });
            });
        });

        it('still receives a batch when no name is given', done => {
            const m = make(undefined);
            m.protocolConfig = {
                external: { recvCmd: 'sexyz', recvArgs: ['rz', '{uploadDir}'] },
            };
            m.prepAndBuildRecvArgs((err, args) => {
                assert.ifError(err);
                assert.deepEqual(args, ['rz', recvDir]);
                done();
            });
        });
    });

    describe('the upload menu', () => {
        const makeClient = () => ({
            log: { warn() {}, info() {}, debug() {}, trace() {}, error() {} },
            interruptQueue: { hasItems: () => false },
        });

        const validate = (typed, cb) => {
            const mod = new UploadModule({
                menuName: 'fileBaseUploadFiles',
                menuConfig: { config: { menuFlags: [] } },
                client: makeClient(),
                extraArgs: {},
            });
            return mod.menuMethods.validateNonBlindFileName(typed, cb);
        };

        ['GAME.ZIP', '../x', '-x.zip', '@x'].forEach(typed => {
            it(`accepts ${JSON.stringify(typed)}`, done => {
                validate(typed, err => {
                    assert.ifError(err);
                    done();
                });
            });
        });

        ['', '1x.zip', '-1x.zip', '..', '---'].forEach(typed => {
            it(`refuses ${JSON.stringify(typed)}`, done => {
                validate(typed, err => {
                    assert.ok(err);
                    done();
                });
            });
        });

        it('hands the transfer the name it validated, not the one typed', done => {
            const UploadTempDir = require('../core/upload_temp_dir.js');
            const originalCreate = UploadTempDir.create;
            UploadTempDir.create = (client, cb) => cb(null, recvDir);

            const typed = '../../-x.zip';
            const mod = Object.create(UploadModule.prototype);
            Object.assign(mod, {
                client: makeClient(),
                menuConfig: { config: {} },
                availAreas: [{ areaTag: 'test' }],
                uploadType: 'non-blind',
                menuBelow: () => 'fileBase',
                viewControllers: {
                    options: {
                        getView: id => ({ getData: () => (1 === id ? 0 : typed) }),
                    },
                },
                gotoMenu(name, modOpts, cb) {
                    UploadTempDir.create = originalCreate;
                    try {
                        assert.equal(modOpts.extraArgs.recvFileName, '....-x.zip');
                        assert.equal(
                            modOpts.extraArgs.recvFileName,
                            FileUtil.checkRecvFileName(typed).fileName
                        );
                    } catch (e) {
                        return cb(e);
                    }
                    return cb(null);
                },
            });
            mod.performUpload(done);
        });

        ['--', '...', '1x.zip'].forEach(typed => {
            it(`stops at ${JSON.stringify(typed)} rather than start a batch upload`, done => {
                const UploadTempDir = require('../core/upload_temp_dir.js');
                const originalCreate = UploadTempDir.create;
                let created = false;
                UploadTempDir.create = (client, cb) => {
                    created = true;
                    return cb(null, recvDir);
                };

                const mod = Object.create(UploadModule.prototype);
                let wentTo;
                Object.assign(mod, {
                    client: makeClient(),
                    menuConfig: { config: {} },
                    availAreas: [{ areaTag: 'test' }],
                    uploadType: 'non-blind',
                    menuBelow: () => 'fileBase',
                    viewControllers: {
                        options: {
                            getView: id => ({ getData: () => (1 === id ? 0 : typed) }),
                        },
                    },
                    gotoMenu(name, modOpts, cb) {
                        wentTo = modOpts;
                        return cb(null);
                    },
                });
                mod.performUpload(err => {
                    UploadTempDir.create = originalCreate;
                    try {
                        assert.ok(err);
                        assert.equal(created, false);
                        assert.equal(wentTo, undefined);
                    } catch (e) {
                        return done(e);
                    }
                    return done();
                });
            });
        });
    });
});
