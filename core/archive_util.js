/* jslint node: true */
'use strict';

//  ENiGMA½
const configModule = require('./config.js');
//  read per call: a module-load capture pins whichever config was installed first
const Config = () => configModule.get();
const stringFormat = require('./string_format.js');
const { Errors, ErrorReasons } = require('./enig_error.js');
const logger = require('./logger.js');
const { resolveMimeType, findFileTypeByExtension } = require('./mime_util.js');
const Events = require('./events.js');

//  base/modules
const fs = require('graceful-fs');
const _ = require('lodash');
const pty = require('node-pty');
const paths = require('path');
const { execFile } = require('child_process');
const { pipeline } = require('stream');
const zlib = require('zlib');

let archiveUtil;

function getGzipPayloadName(archivePath) {
    const name = paths.basename(archivePath);
    const payloadName = name.replace(/\.gz$/i, '');
    return !payloadName || '.' === payloadName || '..' === payloadName
        ? `${name}.contents`
        : payloadName;
}

//
//  A tar header block carries an octal checksum of itself, its own checksum
//  field counted as spaces. Old tars summed signed bytes, so either sum counts.
//  This also recognises tarballs without the "ustar" magic (v7, old GNU).
//
function isTarHeader(header) {
    const checksumText = header
        .subarray(148, 156)
        .toString('ascii')
        .replace(/\0/g, ' ')
        .trim();
    if (!/^[0-7]+$/.test(checksumText)) {
        return false;
    }

    const expectedChecksum = parseInt(checksumText, 8);
    let unsignedSum = 0;
    let signedSum = 0;
    for (let index = 0; index < 512; ++index) {
        const byte = index >= 148 && index < 156 ? 32 : header[index];
        unsignedSum += byte;
        signedSum += byte > 127 ? byte - 256 : byte;
    }
    return expectedChecksum === unsignedSum || expectedChecksum === signedSum;
}

const ZeroBlock = Buffer.alloc(64 * 1024);

function isAllZero(buffer) {
    for (let offset = 0; offset < buffer.length; offset += ZeroBlock.length) {
        const slice = buffer.subarray(offset, offset + ZeroBlock.length);
        if (!slice.equals(ZeroBlock.subarray(0, slice.length))) {
            return false;
        }
    }
    return true;
}

//
//  Tells a gzip-compressed tarball from a single gzip-compressed file.
//
//  A tarball starts with a header block whose checksum holds, or -- an empty
//  archive -- is nothing but zero blocks. A file whose data merely starts with
//  zeros (a disk or CD image) is not a tarball, so a zero first block is only
//  taken for an empty archive once the whole stream has proven to be zeros.
//
//  With |wantSize|, a single file is read to the end and its decompressed
//  size counted. The size in the gzip trailer is not used: it is wrong for a
//  truncated or multi-member file and for anything 4 GiB or larger, and it is
//  whatever the uploader wrote. Reading to the end also verifies the CRC.
//
//  cb(err, { isTar, byteSize })
//
function probeGzip(archivePath, wantSize, cb) {
    const input = fs.createReadStream(archivePath);
    const gunzip = zlib.createGunzip();
    const header = Buffer.alloc(512);
    let headerLength = 0;
    let byteSize = 0;
    let allZero = true;
    let isTar; //  undefined until decided
    let finished = false;

    const finish = err => {
        if (finished) {
            return;
        }
        finished = true;
        input.destroy();
        gunzip.destroy();
        return err ? cb(err) : cb(null, { isTar: isTar, byteSize: byteSize });
    };

    input.on('error', err => finish(err));
    gunzip.on('error', err => finish(err));
    gunzip.on('data', data => {
        byteSize += data.length;
        if (undefined !== isTar) {
            return; //  only counting now
        }

        if (headerLength < header.length) {
            headerLength += data.copy(header, headerLength);
        }
        if (allZero && !isAllZero(data)) {
            allZero = false;
        }
        if (headerLength < header.length || allZero) {
            return;
        }

        isTar = !isAllZero(header) && isTarHeader(header);
        if (isTar || !wantSize) {
            return finish(null);
        }
    });
    gunzip.on('end', () => {
        if (undefined === isTar) {
            //  short, or zeros all the way: an empty tarball is two or more zero blocks
            isTar =
                headerLength === header.length &&
                byteSize >= 1024 &&
                0 === byteSize % 512;
        }
        return finish(null);
    });
    input.pipe(gunzip);
}

//
//  Whether |name|, an archive member name, can be handed to an archiver as a
//  plain argument: the {fileList} of an extract.
//
//  Member names nearly always come from the archive's own listing, so they
//  are whatever the archive's author chose. Refused are member names that an
//  archiver could read as options or list files: a leading "-" or "@", and on
//  Windows also "/" or a Unicode dash. A NUL cannot be passed at all, and a
//  line break has no place in a file name. Such a name is refused rather than
//  rewritten (e.g. to "./-name"): whether a rewritten name still matches the
//  member is up to each archiver.
//
//  The default archivers also end option parsing with "--" before the names
//  where the tool supports it, but an archiver from config.hjson may not, so
//  this is checked here whatever the archiver.
//
//  Leading characters Windows may take for "-", "@", "/" or "+" (Unicode
//  dashes, a soft hyphen, and the fullwidth forms)
const WindowsDashRe = /^[\u00ad\u2010-\u2015\u2212\ufe58\ufe63\uff0b\uff0d\uff0f\uff20]/;

function isSafeMemberArg(name, platform = process.platform) {
    if (!_.isString(name) || 0 === name.length) {
        return false;
    }

    const first = name.charAt(0);
    if ('-' === first || '@' === first) {
        return false;
    }
    if ('win32' === platform && ('/' === first || WindowsDashRe.test(name))) {
        return false;
    }

    return !/[\0\r\n]/.test(name);
}

//  { safe: [ names ], refused: [ names ] } for |names|
function partitionMemberArgs(names) {
    const result = { safe: [], refused: [] };
    names.forEach(name => {
        (isSafeMemberArg(name) ? result.safe : result.refused).push(name);
    });
    return result;
}

//
//  How long an archiver run under a pty may take. Nothing answers an archiver
//  that stops to ask something (a password, whether to overwrite), so it would
//  wait forever, holding up whatever started it: an FTN toss, an upload.
//
//  Most archivers print as they go -- unzip, zip and tar -v a line per file,
//  7-Zip a progress meter -- so a run that has printed nothing for idleMs is
//  ended. unzip, zip and tar without -v print nothing while they work on one
//  large file, hence the generous idle bound. maxMs ends a run that keeps
//  printing but never finishes.
//
//  Fixed on purpose; tests shorten them.
//
const SpawnLimits = {
    idleMs: 10 * 60 * 1000,
    maxMs: 2 * 60 * 60 * 1000,
    //  how long a killed archiver has to exit before it is sent SIGKILL
    killGraceMs: 5 * 1000,
};

//
//  Watches archiver |proc|, spawned with pty.spawn(), for SpawnLimits.
//  Calls back once: (null, exitEvent) when it exits, or with an error once it
//  runs over a limit -- it is then killed, and its late exit is ignored.
//
function watchArchiverRun(proc, { action, archivePath, onData }, cb) {
    let finished = false;
    let exited = false;
    let idleTimer;
    let maxTimer;

    const finish = (err, exitEvent) => {
        if (finished) {
            return;
        }
        finished = true;
        clearTimeout(idleTimer);
        clearTimeout(maxTimer);
        return cb(err, exitEvent);
    };

    const kill = signal => {
        try {
            proc.kill(signal);
        } catch (e) {
            //  already gone, or signals are not supported (Windows)
        }
    };

    const timedOut = limitMs => {
        if (finished) {
            return;
        }

        if (logger.log) {
            logger.log.warn(
                { action, archivePath, limitMs },
                'Archiver timed out (waiting at a prompt?); killing it'
            );
        }

        kill();
        if ('win32' !== process.platform) {
            //  one that ignores SIGHUP must not linger, holding its pty
            setTimeout(() => {
                if (!exited) {
                    kill('SIGKILL');
                }
            }, SpawnLimits.killGraceMs).unref();
        }

        return finish(Errors.ExternalProcess(`${action} timed out after ${limitMs} ms`));
    };

    const resetIdleTimer = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => timedOut(SpawnLimits.idleMs), SpawnLimits.idleMs);
    };

    maxTimer = setTimeout(() => timedOut(SpawnLimits.maxMs), SpawnLimits.maxMs);
    resetIdleTimer();

    proc.onData(data => {
        if (finished) {
            return;
        }
        resetIdleTimer();
        if (onData) {
            onData(data);
        }
    });

    proc.onExit(exitEvent => {
        exited = true;
        clearTimeout(idleTimer);
        clearTimeout(maxTimer);
        //  node-pty often reports the exit from inside its native callback,
        //  where Node drops an exception (DEP0168) rather than raising it:
        //  one thrown by |cb| or what it calls would vanish, and the caller
        //  would never hear back. Report the exit from a fresh turn instead.
        setImmediate(() => finish(null, exitEvent));
    });
}

class Archiver {
    constructor(config) {
        this.compress = config.compress;
        this.decompress = config.decompress;
        this.list = config.list;
        this.extract = config.extract;
    }

    ok() {
        return this.canCompress() && this.canDecompress();
    }

    can(what) {
        if (!_.has(this, [what, 'cmd']) || !_.has(this, [what, 'args'])) {
            return false;
        }

        return (
            _.isString(this[what].cmd) &&
            Array.isArray(this[what].args) &&
            this[what].args.length > 0
        );
    }

    canCompress() {
        return this.can('compress');
    }
    canDecompress() {
        return this.can('decompress');
    }
    canList() {
        return this.can('list');
    } //  :TODO: validate entryMatch
    canExtract() {
        return this.can('extract');
    }
}

module.exports = class ArchiveUtil {
    //  see SpawnLimits above; for tests
    static get spawnLimits() {
        return SpawnLimits;
    }

    constructor() {
        this.archivers = {};
        this.longestSignature = 0;
    }

    //  singleton access
    static getInstance(hotReload = true) {
        if (!archiveUtil) {
            archiveUtil = new ArchiveUtil();
            archiveUtil.init(hotReload);
        }
        return archiveUtil;
    }

    init(hotReload = true) {
        this.reloadConfig();
        if (hotReload) {
            Events.on(Events.getSystemEvents().ConfigChanged, () => {
                this.reloadConfig();
            });
        }
    }

    reloadConfig() {
        const config = Config();
        if (_.has(config, 'archives.archivers')) {
            Object.keys(config.archives.archivers).forEach(archKey => {
                const archConfig = config.archives.archivers[archKey];
                const archiver = new Archiver(archConfig);

                if (!archiver.ok()) {
                    //  :TODO: Log warning - bad archiver/config
                }

                this.archivers[archKey] = archiver;
            });
        }

        if (_.isObject(config.fileTypes)) {
            const updateSig = ft => {
                //  |sig| may list alternatives, all at the same |offset|
                ft.sig = _.castArray(ft.sig).map(sig => Buffer.from(sig, 'hex'));
                ft.offset = ft.offset || 0;

                //  :TODO: allow a negative offset (from EOF) for trailer signatures
                const sigLen = ft.offset + _.max(ft.sig.map(sig => sig.length));
                if (sigLen > this.longestSignature) {
                    this.longestSignature = sigLen;
                }
            };

            Object.keys(config.fileTypes).forEach(mimeType => {
                const fileType = config.fileTypes[mimeType];
                if (Array.isArray(fileType)) {
                    fileType.forEach(ft => {
                        if (ft.sig) {
                            updateSig(ft);
                        }
                    });
                } else if (fileType.sig) {
                    updateSig(fileType);
                }
            });
        }
    }

    getArchiver(mimeTypeOrExtension, justExtention) {
        const mimeType = resolveMimeType(mimeTypeOrExtension);

        if (!mimeType) {
            //  lookup returns false on failure
            return;
        }

        const config = Config();
        let fileType = _.get(config, ['fileTypes', mimeType]);

        if (Array.isArray(fileType)) {
            if (!justExtention) {
                //  need extention for lookup; ambiguous as-is :(
                return;
            }
            //  further refine by extention
            fileType = findFileTypeByExtension(fileType, justExtention);
        }

        if (!_.isObject(fileType)) {
            return;
        }

        if (fileType.archiveHandler) {
            return _.get(config, ['archives', 'archivers', fileType.archiveHandler]);
        }
    }

    haveArchiver(archType) {
        return this.getArchiver(archType) ? true : false;
    }

    //  :TODO: implement me:
    /*
    detectTypeWithBuf(buf, cb) {
    }
    */

    detectType(path, cb) {
        const closeFile = fd => {
            fs.close(fd, () => {
                /* sadface */
            });
        };

        fs.open(path, 'r', (err, fd) => {
            if (err) {
                return cb(err);
            }

            const buf = Buffer.alloc(this.longestSignature);
            fs.read(fd, buf, 0, buf.length, 0, (err, bytesRead) => {
                if (err) {
                    closeFile(fd);
                    return cb(err);
                }

                let archFormat = _.findKey(Config().fileTypes, fileTypeInfo => {
                    const fileTypeInfos = Array.isArray(fileTypeInfo)
                        ? fileTypeInfo
                        : [fileTypeInfo];
                    return fileTypeInfos.find(fti => {
                        if (!fti.sig || !fti.archiveHandler) {
                            return false;
                        }

                        return fti.sig.some(sig => {
                            const lenNeeded = fti.offset + sig.length;
                            if (bytesRead < lenNeeded) {
                                return false;
                            }

                            return sig.equals(buf.slice(fti.offset, lenNeeded));
                        });
                    });
                });

                closeFile(fd);
                archFormat = archFormat || this.detectTypeByExtension(path);
                return cb(archFormat ? null : Errors.General('Unknown type'), archFormat);
            });
        });
    }

    //
    //  Some formats (C64 Lynx, D64) have no signature at a fixed offset. Their
    //  file types carry |ext| and no |sig|, and are only considered once no
    //  signature has matched. Listing tells whether the file really is one.
    //
    detectTypeByExtension(path) {
        const ext = paths.extname(path).toLowerCase();
        return _.findKey(Config().fileTypes, fileTypeInfo =>
            _.castArray(fileTypeInfo).some(
                fti => fti.archiveHandler && !fti.sig && fti.ext && ext === fti.ext
            )
        );
    }

    //  Whether |name| can be given to an archiver; see isSafeMemberArg() above
    static isSafeMemberArg(name, platform) {
        return isSafeMemberArg(name, platform);
    }

    //
    //  Finds the file an extraction wrote for archive entry |entryName| in |dir|.
    //
    //  Archivers disagree on keeping an entry's path -- unzip and tar do; 7za e,
    //  unrar e and arj e flatten it -- so both places are tried. The name comes
    //  from the uploaded archive and may climb out with "..", or the archive may
    //  hold a symbolic link: only a regular file whose real path lies inside |dir|
    //  is ever returned, so nothing outside the extraction can be read through it.
    //
    static findExtractedFile(dir, entryName, cb) {
        fs.realpath(dir, (err, root) => {
            if (err) {
                return cb(err);
            }

            const candidates = _.uniq([
                paths.join(root, entryName),
                paths.join(root, paths.basename(entryName)),
            ]);

            const isInside = path => path.startsWith(root + paths.sep);

            const tryNext = index => {
                if (index >= candidates.length) {
                    return cb(
                        Errors.DoesNotExist(`No extracted file for entry "${entryName}"`)
                    );
                }

                const candidate = candidates[index];
                if (!isInside(candidate)) {
                    return tryNext(index + 1);
                }

                fs.realpath(candidate, (err, real) => {
                    if (err || !isInside(real)) {
                        return tryNext(index + 1);
                    }

                    fs.lstat(real, (err, stats) => {
                        return !err && stats.isFile()
                            ? cb(null, real)
                            : tryNext(index + 1);
                    });
                });
            };

            return tryNext(0);
        });
    }

    spawnHandler(proc, action, archivePath, cb) {
        if (!cb && _.isFunction(archivePath)) {
            //  older form: (proc, action, cb)
            cb = archivePath;
            archivePath = undefined;
        }

        //  pty.js doesn't currently give us a error when things fail,
        //  so we have this horrible, horrible hack:
        let err;
        const onData = d => {
            if (_.isString(d) && d.startsWith('execvp(3) failed.')) {
                err = Errors.ExternalProcess(`${action} failed: ${d.trim()}`);
            }
        };

        watchArchiverRun(
            proc,
            { action, archivePath, onData },
            (timeoutErr, exitEvent) => {
                if (timeoutErr) {
                    return cb(timeoutErr);
                }

                return cb(
                    exitEvent.exitCode
                        ? Errors.ExternalProcess(
                              `${action} failed with exit code: ${exitEvent.exitCode}`
                          )
                        : err
                );
            }
        );
    }

    compressTo(archType, archivePath, files, workDir, cb) {
        const archiver = this.getArchiver(archType, paths.extname(archivePath));

        if (!archiver) {
            return cb(Errors.Invalid(`Unknown archive type: ${archType}`));
        }

        if (!cb && _.isFunction(workDir)) {
            cb = workDir;
            workDir = null;
        }

        const fmtObj = {
            archivePath: archivePath,
        };

        const args = archiver.compress.args.map(arg => {
            return '{fileList}' === arg ? arg : stringFormat(arg, fmtObj);
        });

        const fileListPos = args.indexOf('{fileList}');
        if (fileListPos > -1) {
            //  replace {fileList} with 0:n sep file list arguments
            args.splice.apply(args, [fileListPos, 1].concat(files));
        }

        let proc;
        try {
            proc = pty.spawn(archiver.compress.cmd, args, this.getPtyOpts(workDir));
        } catch (e) {
            return cb(
                Errors.ExternalProcess(
                    `Error spawning archiver process "${
                        archiver.compress.cmd
                    }" with args "${args.join(' ')}": ${e.message}`
                )
            );
        }

        return this.spawnHandler(proc, 'Compression', archivePath, cb);
    }

    extractTo(archivePath, extractPath, archType, fileList, cb) {
        let haveFileList;

        if (!cb && _.isFunction(fileList)) {
            cb = fileList;
            fileList = [];
            haveFileList = false;
        } else {
            haveFileList = true;
        }

        const archiver = this.getArchiver(archType, paths.extname(archivePath));

        if (!archiver) {
            return cb(Errors.Invalid(`Unknown archive type: ${archType}`));
        }

        const extractWithArchiver = () => {
            const fmtObj = {
                archivePath: archivePath,
                extractPath: extractPath,
            };

            //  see isSafeMemberArg(): checked for every archiver, as one from
            //  config.hjson may splice names in where its tool reads switches
            let memberArgs = fileList;
            if (haveFileList && fileList.length > 0) {
                const { safe, refused } = partitionMemberArgs(fileList);
                if (refused.length > 0) {
                    if (0 === safe.length) {
                        return cb(
                            Errors.Invalid(
                                `Refusing to extract archive member name(s) ${JSON.stringify(
                                    refused
                                )} from "${archivePath}"`,
                                ErrorReasons.RefusedMemberName
                            )
                        );
                    }

                    if (logger.log) {
                        logger.log.warn(
                            { archivePath, refused, extracting: safe },
                            'Refusing to extract archive member names an archiver may read as options'
                        );
                    }
                }
                memberArgs = safe;
            }

            let action = haveFileList ? 'extract' : 'decompress';
            if ('extract' === action && !_.isObject(archiver[action])) {
                //  we're forced to do a full decompress
                action = 'decompress';
                haveFileList = false;
            }

            //  we need to treat {fileList} special in that it should be broken up to 0:n args
            const args = archiver[action].args.map(arg => {
                return '{fileList}' === arg ? arg : stringFormat(arg, fmtObj);
            });

            const fileListPos = args.indexOf('{fileList}');
            if (fileListPos > -1) {
                //  replace {fileList} with 0:n sep file list arguments
                args.splice.apply(args, [fileListPos, 1].concat(memberArgs));
            }

            let proc;
            try {
                proc = pty.spawn(
                    archiver[action].cmd,
                    args,
                    this.getPtyOpts(extractPath)
                );
            } catch (e) {
                return cb(
                    Errors.ExternalProcess(
                        `Error spawning archiver process "${
                            archiver[action].cmd
                        }" with args "${args.join(' ')}": ${e.message}`
                    )
                );
            }

            return this.spawnHandler(
                proc,
                haveFileList ? 'Extraction' : 'Decompression',
                archivePath,
                cb
            );
        };

        const expectedGzipName = getGzipPayloadName(archivePath);
        if (
            'application/gzip' === archType &&
            haveFileList &&
            1 === fileList.length &&
            expectedGzipName === fileList[0]
        ) {
            return probeGzip(archivePath, false, (err, probe) => {
                if (err) {
                    return cb(Errors.ExternalProcess(`Gzip read failed: ${err.message}`));
                }
                if (probe.isTar) {
                    return extractWithArchiver();
                }

                const outputPath = paths.join(extractPath, expectedGzipName);
                return fs.open(outputPath, 'wx', 0o600, (err, fd) => {
                    if (err) {
                        return cb(
                            Errors.ExternalProcess(
                                `Gzip extraction failed: ${err.message}`
                            )
                        );
                    }

                    return pipeline(
                        fs.createReadStream(archivePath),
                        zlib.createGunzip(),
                        fs.createWriteStream(outputPath, { fd: fd, autoClose: true }),
                        err => {
                            if (err) {
                                fs.unlink(outputPath, () => {});
                                return cb(
                                    Errors.ExternalProcess(
                                        `Gzip extraction failed: ${err.message}`
                                    )
                                );
                            }
                            return cb(null);
                        }
                    );
                });
            });
        }

        return extractWithArchiver();
    }

    listEntries(archivePath, archType, cb) {
        const archiver = this.getArchiver(archType, paths.extname(archivePath));

        if (!archiver) {
            return cb(Errors.Invalid(`Unknown archive type: ${archType}`));
        }

        const listWithArchiver = () => {
            const fmtObj = {
                archivePath: archivePath,
            };

            const args = archiver.list.args.map(arg => stringFormat(arg, fmtObj));

            if ('json' === archiver.list.outputFormat) {
                return this.listJsonEntries(archiver.list.cmd, args, cb);
            }

            let proc;
            try {
                proc = pty.spawn(archiver.list.cmd, args, this.getPtyOpts());
            } catch (e) {
                return cb(
                    Errors.ExternalProcess(
                        `Error spawning archiver process "${
                            archiver.list.cmd
                        }" with args "${args.join(' ')}": ${e.message}`
                    )
                );
            }

            let output = '';
            const onData = data => {
                //  :TODO: hack for: execvp(3) failed.: No such file or directory

                output += data;
            };

            const action = 'List';
            watchArchiverRun(proc, { action, archivePath, onData }, (err, exitEvent) => {
                if (err) {
                    return cb(err);
                }

                if (exitEvent.exitCode) {
                    return cb(
                        Errors.ExternalProcess(
                            `List failed with exit code: ${exitEvent.exitCode}`
                        )
                    );
                }

                const entryGroupOrder = archiver.list.entryGroupOrder || {
                    byteSize: 1,
                    fileName: 2,
                };

                const entries = [];
                const entryMatchRe = new RegExp(archiver.list.entryMatch, 'gm');
                let m;
                while ((m = entryMatchRe.exec(output))) {
                    entries.push({
                        byteSize: parseInt(m[entryGroupOrder.byteSize]),
                        fileName: m[entryGroupOrder.fileName].trim(),
                    });
                }

                return cb(null, entries);
            });
        };

        if ('application/gzip' !== archType) {
            return listWithArchiver();
        }

        return probeGzip(archivePath, true, (err, probe) => {
            if (err) {
                return cb(Errors.ExternalProcess(`Gzip read failed: ${err.message}`));
            }
            if (probe.isTar) {
                return listWithArchiver();
            }

            return cb(null, [
                {
                    byteSize: probe.byteSize,
                    fileName: getGzipPayloadName(archivePath),
                },
            ]);
        });
    }

    //
    //  A listing in the JSON form `unarc list --json` prints:
    //  { entries : [ { name, kind, size, ... } ] }
    //
    //  It is parsed whole, so it is read without a pty: one would merge the
    //  archiver's stderr into it.
    //
    listJsonEntries(cmd, args, cb) {
        const options = { maxBuffer: 64 * 1024 * 1024, timeout: 60 * 1000 };
        execFile(cmd, args, options, (err, stdout) => {
            if (err) {
                return cb(Errors.ExternalProcess(`List failed: ${err.message}`));
            }

            let listing;
            try {
                listing = JSON.parse(stdout);
            } catch (e) {
                return cb(Errors.Invalid(`List output is not JSON: ${e.message}`));
            }

            if (!Array.isArray(listing.entries)) {
                return cb(Errors.Invalid('List output has no entries'));
            }

            const entries = listing.entries
                .filter(entry => 'directory' !== entry.kind)
                .map(entry => ({ byteSize: entry.size, fileName: entry.name }));

            return cb(null, entries);
        });
    }

    getPtyOpts(cwd) {
        const opts = {
            name: 'enigma-archiver',
            cols: 80,
            rows: 24,
            env: process.env,
        };
        if (cwd) {
            opts.cwd = cwd;
        }
        //  :TODO: set cwd to supplied temp path if not sepcific extract
        return opts;
    }
};
