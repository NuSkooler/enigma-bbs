/* jslint node: true */
'use strict';

//  ENiGMA½
const EnigAssert = require('./enigma_assert.js');
const Logger = require('./logger.js');
const { Errors } = require('./enig_error.js');

//  deps
const fs = require('graceful-fs');
const fse = require('fs-extra');
const paths = require('path');
const async = require('async');
const sanitizeFilename = require('sanitize-filename');

exports.moveFileWithCollisionHandling = moveFileWithCollisionHandling;
exports.copyFileWithCollisionHandling = copyFileWithCollisionHandling;
exports.safeCopyFile = safeCopyFile;
exports.safeMoveFile = safeMoveFile;
exports.pathWithTerminatingSeparator = pathWithTerminatingSeparator;
exports.endWriteStream = endWriteStream;
exports.destroyWriteStream = destroyWriteStream;
exports.isWindowsDeviceName = isWindowsDeviceName;
exports.windowsFileNameProblem = windowsFileNameProblem;
exports.untrustedFileNameProblem = untrustedFileNameProblem;
exports.isPlausibleFileTime = isPlausibleFileTime;
exports.clampImplausibleFileTime = clampImplausibleFileTime;
exports.safeRecvFileName = safeRecvFileName;
exports.checkRecvFileName = checkRecvFileName;

//
//  The file name a caller typed for a non-batch upload, as it is used: the
//  upload menu validates this, and the transfer passes this to the protocol
//  program (as {fileName}) and looks for it in the receive directory.
//
//  It is made a plain file name, with no directory part, and loses leading
//  space and "-", "+" or "@", which a program could read as starting an
//  option or a list file. Empty if nothing is left.
//
//  Repeated until nothing changes, so that the result is already what it
//  would make of itself: stripping can uncover a name sanitize-filename
//  would empty ("-CON").
//
function safeRecvFileName(name) {
    if ('string' !== typeof name) {
        return '';
    }

    let fileName = name;
    let previous;
    do {
        previous = fileName;
        fileName = sanitizeFilename(fileName).replace(/^[\s\-+@]+/, '');
    } while (fileName !== previous);
    return fileName;
}

//
//  Checks the name a caller typed for a non-batch upload into |recvDirectory|.
//  Returns { fileName } (see safeRecvFileName()), or { error } saying why it
//  cannot be used.
//
//  On Windows a name must be ASCII: a program given a non-ASCII argument
//  there may see a best-fit ASCII stand-in for it, which can be anything.
//
function checkRecvFileName(name, recvDirectory, platform = process.platform) {
    const fileName = safeRecvFileName(name);
    if (0 === fileName.length || isWindowsDeviceName(fileName)) {
        return { error: Errors.Invalid('Invalid filename') };
    }

    if ('win32' === platform && /[^\x20-\x7e]/.test(fileName)) {
        return { error: Errors.Invalid('Invalid filename') };
    }

    //  At least SEXYZ doesn't like non-blind names that start with a number - it becomes confused ;-(
    if (/^[0-9]/.test(fileName)) {
        return { error: Errors.Invalid('Invalid filename') };
    }

    //  it has no directory part, so this cannot fail; but it is the protocol
    //  program that writes it, so make sure
    if (recvDirectory) {
        const dir = paths.resolve(recvDirectory);
        const full = paths.resolve(dir, fileName);
        if (paths.dirname(full) !== dir) {
            return {
                error: Errors.Invalid(`"${fileName}" is not in the receive directory`),
            };
        }
    }

    return { fileName };
}

//
//  Is |fileName| one of the names Windows reserves for a device -- CON, PRN,
//  AUX, NUL, COM0-9, LPT0-9 (and the superscript-digit forms) -- with or
//  without an extension, in any case? "NUL.ZIP" and "con .txt" open the
//  device, not a file, so such a name must never reach a path on Windows.
//
const WINDOWS_DEVICE_NAME_RE =
    /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$/i;

function isWindowsDeviceName(fileName) {
    const base = String(fileName || '')
        .replace(/[. ]+$/, '') //  dropped by Windows
        .split('.')[0]
        .replace(/ +$/, '');
    return WINDOWS_DEVICE_NAME_RE.test(base);
}

//
//  Why |fileName| would not be stored on Windows as the name it is, or null
//  if it would. Part of untrustedFileNameProblem(), for names that come from
//  outside and are refused rather than fixed up, on every platform, so what
//  is accepted does not depend on the host OS:
//
//  - < > : " | ? * -- Windows refuses these; ':' names an NTFS stream, so
//    "EVIL.EXE::$DATA" writes EVIL.EXE and "name:stream" a stream of "name"
//  - a trailing dot or space -- dropped, so "FOO.EXE." lands as FOO.EXE
//  - a reserved device name (see isWindowsDeviceName())
//
//  Directory parts and control characters are the caller's to check.
//
function windowsFileNameProblem(fileName) {
    const name = String(fileName || '');
    if (/[<>:"|?*]/.test(name)) {
        return 'it has characters Windows does not allow (< > : " | ? *)';
    }
    if (/[. ]$/.test(name)) {
        return 'it ends with a dot or a space';
    }
    if (isWindowsDeviceName(name)) {
        return 'it is a name Windows reserves for a device';
    }
    return null;
}

//
//  Why |fileName|, a name that came from outside (a TIC, a quarantine
//  sidecar), cannot be used as it stands, or null if it can. Shared so the
//  rules for those names cannot drift apart:
//
//  - control characters: C0, DEL and C1 (U+009B is a CSI on a terminal that
//    takes 8-bit controls, so it can move a log viewer's cursor)
//  - invisible format and separator characters: U+202E RIGHT-TO-LEFT
//    OVERRIDE makes "EVIL<RLO>txt.exe" show as "EVILexe.txt"; a zero width
//    space makes "FOO.EXE<ZWSP>" look like FOO.EXE
//  - what windowsFileNameProblem() refuses
//
//  Directory parts, "." and ".." are the caller's to check, first: they
//  say more about a name than anything here.
//
function untrustedFileNameProblem(fileName) {
    const name = String(fileName || '');
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f-\u009f]/.test(name)) {
        return 'it has control characters';
    }
    //  required here, not at the top: string_util pulls in the terminal and
    //  pipe code modules, and this module loads early
    const { hasInvisibleFormatChars } = require('./string_util.js');
    if (hasInvisibleFormatChars(name)) {
        return 'it has invisible format or separator characters';
    }
    return windowsFileNameProblem(name);
}

//
//  fs.copyFile / fs-extra.copy both invoke utimensat() on the destination to
//  preserve the source mtime. Some filesystems — notably CIFS/SMB mounts
//  without the WRITE_ATTRIBUTES ACL — reject utimensat with EPERM even when
//  the data write itself succeeds; Node then rolls back the partial copy and
//  surfaces EPERM. safeCopyFile / safeMoveFile retry with a stream-based copy
//  on EPERM, which skips metadata preservation entirely. Source mtime is
//  lost on the destination, but the file is correctly delivered.
//
function safeCopyFile(src, dst, options, cb) {
    if (typeof options === 'function') {
        cb = options;
        options = {};
    }
    options = options || {};

    fse.copy(src, dst, options, err => {
        if (!err || err.code !== 'EPERM') {
            return cb(err);
        }
        if (Logger.log) {
            Logger.log.debug(
                { src, dst },
                'fs-extra copy hit EPERM; retrying with stream copy (no utimens)'
            );
        }
        _streamCopyRespectingOverwrite(src, dst, options, cb);
    });
}

function safeMoveFile(src, dst, options, cb) {
    if (typeof options === 'function') {
        cb = options;
        options = {};
    }
    options = options || {};

    fse.move(src, dst, options, err => {
        if (!err || err.code !== 'EPERM') {
            return cb(err);
        }
        if (Logger.log) {
            Logger.log.debug(
                { src, dst },
                'fs-extra move hit EPERM; retrying with stream copy + unlink'
            );
        }
        _streamCopyRespectingOverwrite(src, dst, options, e => {
            if (e) {
                return cb(e);
            }
            //  Best-effort unlink of source; data is already at dst.
            fs.unlink(src, unlinkErr => {
                if (unlinkErr && Logger.log) {
                    Logger.log.warn(
                        { src, error: unlinkErr.message },
                        'Failed to unlink source after stream-fallback move'
                    );
                }
                return cb(null);
            });
        });
    });
}

function _streamCopyRespectingOverwrite(src, dst, options, cb) {
    //  Mirror fs-extra's overwrite/errorOnExist semantics, since the original
    //  call we're standing in for relied on them.
    fs.stat(dst, statErr => {
        const exists = !statErr;
        if (exists && options.errorOnExist) {
            const e = new Error('dest already exists.');
            e.code = 'EEXIST';
            return cb(e);
        }
        if (exists && options.overwrite === false) {
            return cb(null); //  fs-extra behavior: silently skip
        }
        _streamCopy(src, dst, cb);
    });
}

function _streamCopy(src, dst, cb, writeOptions) {
    const rs = fs.createReadStream(src);
    const ws = fs.createWriteStream(dst, writeOptions);
    let done = false;
    const finish = err => {
        if (done) return;
        done = true;
        if (err && 'EEXIST' === err.code) {
            rs.destroy();
            return cb(err); //  exclusive, and not ours to remove
        }
        if (err) {
            //  Best-effort cleanup of partial dst on failure.
            fs.unlink(dst, () => cb(err));
        } else {
            cb(null);
        }
    };
    rs.on('error', finish);
    ws.on('error', finish);
    ws.on('close', () => finish(null));
    rs.pipe(ws);
}

//
//  Finishing a write stream means waiting for 'close', but a stream that has
//  already failed will never emit it again: the error fired earlier and the
//  stream destroyed itself, taking 'close' with it. A listener attached after
//  that waits forever, and whatever was driving the stream is never answered.
//
//  Answer exactly once on either event, and refuse a stream that is already
//  gone rather than waiting on it.
//
function endWriteStream(ws, cb) {
    let done = false;
    const finish = err => {
        if (done) {
            return;
        }
        done = true;
        return cb(err || null);
    };

    if (ws.destroyed) {
        return finish(Errors.General('Stream closed before it could be finished'));
    }

    ws.once('error', finish);
    ws.once('close', () => finish(null));
    ws.end();
}

//
//  Destroys |ws| and calls |cb| once its file handle is really closed (not
//  merely asked to close): only then can the file's directory be removed on
//  Windows. Safe on a stream that is already closed or destroyed.
//
function destroyWriteStream(ws, cb) {
    if (!ws || ws.closed) {
        return cb(null);
    }

    ws.once('close', () => cb(null));
    ws.on('error', () => {}); //  destroy(): the error is not news
    ws.destroy();
}

//
//  Copies |src| to |dst| without ever replacing |dst|: an existing |dst| is
//  an EEXIST error, decided by the file system, not by a check made earlier.
//  Falls back to a stream copy (also exclusive) on EPERM; see safeCopyFile().
//
function _exclusiveCopy(src, dst, cb) {
    fs.copyFile(src, dst, fs.constants.COPYFILE_EXCL, err => {
        if (!err || 'EPERM' !== err.code) {
            return cb(err);
        }
        _streamCopy(src, dst, cb, { flags: 'wx' });
    });
}

//
//  Moves |src| to |dst| without ever replacing |dst|. A plain rename()
//  replaces whatever is there, so an "exists?" check before it is a race:
//  two callers moving "same.zip" both see the name free and the second
//  rename overwrites the first file. link() fails with EEXIST instead, so
//  the name is claimed atomically; the source is then unlinked. Where hard
//  links are not available the copy fallback is exclusive the same way.
//
//  Any other link() failure means "no hard link here" rather than "no":
//  another volume, or a file system without hard links -- and Windows
//  reports those (FAT, exFAT, some SMB shares) with a spread of codes
//  (EISDIR, EINVAL, ...) no list can keep up with. The exclusive copy is
//  no-replace too, so falling back to it is always safe. Only EEXIST (the
//  caller tries the next name) and ENOENT (the caller decides whether the
//  destination directory is missing) are returned as they are.
//
//  If the source cannot be removed afterwards the move has not happened:
//  the new name is removed again and the error returned.
//
function _moveNoReplace(src, dst, cb) {
    const removeSource = () => {
        fs.unlink(src, unlinkErr => {
            if (!unlinkErr) {
                return cb(null);
            }
            fs.unlink(dst, () => cb(unlinkErr));
        });
    };

    fs.link(src, dst, err => {
        if (!err) {
            return removeSource();
        }
        if ('EEXIST' === err.code || 'ENOENT' === err.code) {
            return cb(err);
        }
        _exclusiveCopy(src, dst, err => {
            if (err) {
                return cb(err);
            }
            return removeSource();
        });
    });
}

//
//  Before anything is created: a missing source is ENOENT, and nothing else
//  happens -- not even the destination directory. A destination that is the
//  source itself (the same path, or the same file under another name, e.g. a
//  different case on a case-insensitive file system) is an error, as it was
//  with fs-extra; link() would otherwise see EEXIST and "move" the file to
//  name(1). An error rather than a no-op success: a caller told its copy
//  succeeded may go on to remove the "original".
//
function checkCollisionPaths(src, dst, cb) {
    fs.lstat(src, { bigint: true }, (err, srcStats) => {
        if (err) {
            return cb(err);
        }
        const same = () =>
            cb(Errors.Invalid('Source and destination must not be the same'));
        if (paths.resolve(src) === paths.resolve(dst)) {
            return same();
        }
        fs.lstat(dst, { bigint: true }, (err, dstStats) => {
            if (
                !err &&
                srcStats.ino &&
                srcStats.ino === dstStats.ino &&
                srcStats.dev === dstStats.dev
            ) {
                return same();
            }
            return cb(null);
        });
    });
}

function moveOrCopyFileWithCollisionHandling(src, dst, operation, cb) {
    operation = operation || 'copy';
    EnigAssert('move' === operation || 'copy' === operation);

    checkCollisionPaths(src, dst, err => {
        if (err) {
            return cb(err);
        }
        return _moveOrCopyToFreeName(src, dst, operation, cb);
    });
}

function _moveOrCopyToFreeName(src, dst, operation, cb) {
    const dstPath = paths.dirname(dst);
    const dstFileExt = paths.extname(dst);
    const dstFileSuffix = paths.basename(dst, dstFileExt);

    let renameIndex = 0;
    let opOk = false;
    let tryDstPath;

    //
    //  Neither ever replaces an existing file: see _moveNoReplace(). Like the
    //  fs-extra move/copy they stand in for, both create the destination
    //  directory if it is missing (on ENOENT, then try once more). The source
    //  is known to exist by then (see checkCollisionPaths()), so an ENOENT
    //  here is the destination directory, not a missing source.
    //
    function tryOperation(src, dst, callback) {
        const attempt = cb =>
            'move' === operation
                ? _moveNoReplace(src, dst, cb)
                : _exclusiveCopy(src, dst, cb);

        attempt(err => {
            if (!err || 'ENOENT' !== err.code) {
                return callback(err);
            }
            fse.mkdirs(paths.dirname(dst), mkdirErr => {
                if (mkdirErr) {
                    return callback(err);
                }
                return attempt(callback);
            });
        });
    }

    async.until(
        callback => callback(null, opOk), //  until moved OK
        cb => {
            if (0 === renameIndex) {
                //  try originally supplied path first
                tryDstPath = dst;
            } else {
                tryDstPath = paths.join(
                    dstPath,
                    `${dstFileSuffix}(${renameIndex})${dstFileExt}`
                );
            }

            tryOperation(src, tryDstPath, err => {
                if (err) {
                    if ('EEXIST' === err.code) {
                        renameIndex += 1;
                        return cb(null); //  keep trying
                    }

                    return cb(err);
                }

                opOk = true;
                return cb(null, tryDstPath);
            });
        },
        (err, finalPath) => {
            return cb(err, finalPath);
        }
    );
}

//
//  Move |src| -> |dst| renaming to file(1).ext, file(2).ext, etc.
//  in the case of collisions.
//
function moveFileWithCollisionHandling(src, dst, cb) {
    return moveOrCopyFileWithCollisionHandling(src, dst, 'move', cb);
}

function copyFileWithCollisionHandling(src, dst, cb) {
    return moveOrCopyFileWithCollisionHandling(src, dst, 'copy', cb);
}

function pathWithTerminatingSeparator(path) {
    if (path && paths.sep !== path.charAt(path.length - 1)) {
        path = path + paths.sep;
    }
    return path;
}

//
//  A received file's modification time is whatever its sender said it was:
//  ZModem's ZFILE header carries one, and the receiving program applies it.
//  Some senders send nonsense -- 0x37FFFFFFF seconds, 10 May 2446 (#1129) --
//  and on-disk times leave the board: BSO/BinkP announces stat.mtime in
//  M_FILE, and backups, cleanup scripts and find -mtime go by it.
//
//  Plausible: no earlier than the DOS epoch (1980-01-01 UTC) and no more than
//  a day ahead of |now|. A day allows for a sender whose clock is off, or
//  that sends local time where UTC belongs (offsets reach +14h), without
//  letting through a date that cannot be real. A genuine old date is kept:
//  senders legitimately preserve them.
//
const FILE_TIME_FUTURE_TOLERANCE_MS = 24 * 60 * 60 * 1000;
const FILE_TIME_EARLIEST_MS = Date.UTC(1980, 0, 1);

exports.FILE_TIME_FUTURE_TOLERANCE_MS = FILE_TIME_FUTURE_TOLERANCE_MS;
exports.FILE_TIME_EARLIEST_MS = FILE_TIME_EARLIEST_MS;

//  |time|: a Date or milliseconds since the epoch
function isPlausibleFileTime(time, now = Date.now()) {
    const ms = time instanceof Date ? time.getTime() : time;
    const nowMs = now instanceof Date ? now.getTime() : now;
    return (
        Number.isFinite(ms) &&
        ms >= FILE_TIME_EARLIEST_MS &&
        ms <= nowMs + FILE_TIME_FUTURE_TOLERANCE_MS
    );
}

//
//  Reset |filePath|'s modification time to |options.now| (default: now) if it
//  is not plausible; a plausible one, or anything not a regular file, is left
//  alone. The access time is reset along with it only if it is implausible
//  too.
//
//  Never fails: a stat or utimes error is logged as a warning, and the file
//  is used as it is. Calls back (null, { clamped, originalMtime, newMtime }).
//
function clampImplausibleFileTime(filePath, options, cb) {
    if (!cb && 'function' === typeof options) {
        cb = options;
        options = null;
    }
    options = options || {};

    //  Logger.log is unset until the logger is initialized
    const log = options.log || Logger.log || { info() {}, warn() {} };
    //  a copy: the caller's Date is not ours to hand to the log
    const now = new Date(undefined === options.now ? Date.now() : options.now);

    //  lstat: utimes() follows a link, and what it points to is not ours
    fs.lstat(filePath, (err, stats) => {
        if (err) {
            log.warn(
                { path: filePath, error: err.message },
                'Could not stat a received file to check its modification time'
            );
            return cb(null, { clamped: false });
        }

        if (!stats.isFile() || isPlausibleFileTime(stats.mtimeMs, now)) {
            return cb(null, { clamped: false, originalMtime: stats.mtime });
        }

        const atime = isPlausibleFileTime(stats.atimeMs, now) ? stats.atime : now;
        fs.utimes(filePath, atime, now, err => {
            if (err) {
                log.warn(
                    {
                        path: filePath,
                        originalMtime: stats.mtime,
                        error: err.message,
                    },
                    'Could not reset the implausible modification time of a received file'
                );
                return cb(null, { clamped: false, originalMtime: stats.mtime });
            }

            log.info(
                {
                    path: filePath,
                    fileName: paths.basename(filePath),
                    originalMtime: stats.mtime,
                    newMtime: now,
                },
                'Received file had an implausible modification time; reset to the time received'
            );
            return cb(null, { clamped: true, originalMtime: stats.mtime, newMtime: now });
        });
    });
}
