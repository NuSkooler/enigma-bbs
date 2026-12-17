/* jslint node: true */
'use strict';

//  ENiGMA½
const Config = require('./config.js').get;
const { Errors, ErrorReasons } = require('./enig_error.js');
const sortAreasOrConfs = require('./conf_area_util.js').sortAreasOrConfs;
const FileEntry = require('./file_entry.js');
const FileDb = require('./database.js').dbs.file;
const ArchiveUtil = require('./archive_util.js');
const CRC32 = require('./crc.js').CRC32;
const Log = require('./logger.js').log;
const { resolveMimeType, findFileTypeByExtension } = require('./mime_util.js');
const stringFormat = require('./string_format.js');
const wordWrapText = require('./word_wrap.js').wordWrapText;
const StatLog = require('./stat_log.js');
const SysProps = require('./system_property.js');
const SAUCE = require('./sauce.js');
const { decodeDescFile } = require('./desc_file.js');
const { splitTextAtTerms, wildcardMatch } = require('./string_util');
const FileScanner = require('./file_scanner.js');

//  deps
const _ = require('lodash');
const async = require('async');
const fs = require('graceful-fs');
const crypto = require('crypto');
const paths = require('path');
const TempTmp = require('temptmp');
const execFile = require('child_process').execFile;
const moment = require('moment');

exports.startup = startup;
exports.isInternalArea = isInternalArea;
exports.hasFileAreaDownloadAccess = hasFileAreaDownloadAccess;
exports.getAvailableFileAreas = getAvailableFileAreas;
exports.getAvailableFileAreaTags = getAvailableFileAreaTags;
exports.getSortedAvailableFileAreas = getSortedAvailableFileAreas;
exports.isValidStorageTag = isValidStorageTag;
exports.isWildcardStorageTag = isWildcardStorageTag;
exports.getAreaStorageDirectoryByTag = getAreaStorageDirectoryByTag;
exports.getAreaDefaultStorageDirectory = getAreaDefaultStorageDirectory;
exports.getAreaStorageLocations = getAreaStorageLocations;
exports.getDefaultFileAreaTag = getDefaultFileAreaTag;
exports.getFileAreaByTag = getFileAreaByTag;
exports.getFileAreasByTagWildcardRule = getFileAreasByTagWildcardRule;
exports.scanFile = scanFile;
//exports.scanFileAreaForChanges          = scanFileAreaForChanges;
exports.getDescFromFileName = getDescFromFileName;
exports.findEntryByPatterns = findEntryByPatterns;
exports.getAreaStats = getAreaStats;
exports.cleanUpTempSessionItems = cleanUpTempSessionItems;

//  for scheduler:
exports.updateAreaStatsScheduledEvent = updateAreaStatsScheduledEvent;

const WellKnownAreaTags = (exports.WellKnownAreaTags = {
    Invalid: '',
    MessageAreaAttach: 'system_message_attachment',
    TempDownloads: 'system_temporary_download',
});

function validateStorageTagConfig() {
    //  /* is only valid as a trailing suffix; warn on anything else to catch typos
    const storageTags = Config().fileBase.storageTags || {};
    Object.entries(storageTags).forEach(([name, val]) => {
        if (typeof val !== 'string') {
            return;
        }
        if (val.includes('*') && !val.endsWith('/*')) {
            Log.warn(
                { storageTag: name, value: val },
                'Malformed storage tag path: "*" is only valid as a trailing "/*" suffix'
            );
        }
    });
}

function startup(cb) {
    validateStorageTagConfig();

    async.series(
        [
            callback => {
                return cleanUpTempSessionItems(callback);
            },
            callback => {
                getAreaStats((err, stats) => {
                    if (!err) {
                        StatLog.setNonPersistentSystemStat(
                            SysProps.FileBaseAreaStats,
                            stats
                        );
                    }

                    return callback(null);
                });
            },
        ],
        err => {
            return cb(err);
        }
    );
}

function isInternalArea(areaTag) {
    return [
        WellKnownAreaTags.MessageAreaAttach,
        WellKnownAreaTags.TempDownloads,
    ].includes(areaTag);
}

//
//  Does |client| have download rights to the area |areaTag| belongs to?
//
//  Note that this is a *separate* right from 'read' (list/browse): an area can
//  perfectly reasonably let everyone look while restricting who may actually
//  pull bytes down. Until this was wired up, the 'download' ACS was honoured by
//  the REST API and by nothing else, so a sysop who set it saw it silently
//  ignored over telnet and SSH.
//
function hasFileAreaDownloadAccess(client, areaTag) {
    //  Internal areas -- temporary session downloads (QWK packets, FSE
    //  attachments) -- are generated *for* the user on request rather than
    //  browsed, and carry no ACS of their own.
    if (isInternalArea(areaTag)) {
        return true;
    }

    //  Raw config rather than getFileAreaByTag(): the ACS check only reads
    //  |area.acs|, and this runs per-entry while a list is drawn -- no reason
    //  to resolve storage locations and rebuild hashTags for it.
    const area = Config().fileBase.areas[areaTag];
    if (!area) {
        //  An entry whose area is no longer configured. Fail closed: this is
        //  an access control, and an orphaned entry is not something a user
        //  should be able to pull down by default.
        return false;
    }

    return client.acs.hasFileAreaDownload(area);
}

function getAvailableFileAreas(client, options) {
    options = options || {};

    //  perform ACS check per conf & omit internal if desired
    const allAreas = _.map(Config().fileBase.areas, (areaInfo, areaTag) =>
        Object.assign(areaInfo, { areaTag: areaTag })
    );

    return _.omitBy(allAreas, areaInfo => {
        if (!options.includeSystemInternal && isInternalArea(areaInfo.areaTag)) {
            return true;
        }

        if (options.skipAcsCheck) {
            return false; //  no ACS checks (below)
        }

        if (options.writeAcs && !client.acs.hasFileAreaWrite(areaInfo)) {
            return true; //  omit
        }

        return !client.acs.hasFileAreaRead(areaInfo);
    });
}

function getAvailableFileAreaTags(client, options) {
    return Object.values(getAvailableFileAreas(client, options)).map(
        area => area.areaTag
    );
}

function getSortedAvailableFileAreas(client, options) {
    const areas = Object.values(getAvailableFileAreas(client, options));
    sortAreasOrConfs(areas);
    return areas;
}

function getDefaultFileAreaTag(client, disableAcsCheck) {
    const config = Config();
    let defaultArea = _.findKey(config.fileBase, o => o.default);
    if (defaultArea) {
        const area = config.fileBase.areas[defaultArea];
        if (true === disableAcsCheck || client.acs.hasFileAreaRead(area)) {
            return defaultArea;
        }
    }

    //  just use anything we can
    defaultArea = _.findKey(config.fileBase.areas, (area, areaTag) => {
        return (
            WellKnownAreaTags.MessageAreaAttach !== areaTag &&
            (true === disableAcsCheck || client.acs.hasFileAreaRead(area))
        );
    });

    return defaultArea;
}

function getFileAreaByTag(areaTag) {
    const areaInfo = Config().fileBase.areas[areaTag];
    if (areaInfo) {
        //  normalize |hashTags|
        if (_.isString(areaInfo.hashTags)) {
            areaInfo.hashTags = areaInfo.hashTags.trim().split(',');
        }
        if (Array.isArray(areaInfo.hashTags)) {
            areaInfo.hashTags = new Set(areaInfo.hashTags.map(t => t.trim()));
        }
        areaInfo.areaTag = areaTag; //  convenience!
        areaInfo.storage = getAreaStorageLocations(areaInfo);
        return areaInfo;
    }
}

function getFileAreasByTagWildcardRule(rule) {
    const areaTags = Object.keys(Config().fileBase.areas).filter(areaTag => {
        return !isInternalArea(areaTag) && wildcardMatch(areaTag, rule);
    });

    return areaTags.map(areaTag => getFileAreaByTag(areaTag));
}

function isValidStorageTag(storageTag) {
    return storageTag in Config().fileBase.storageTags;
}

function isWildcardStorageTag(storageTag) {
    const val = Config().fileBase.storageTags[storageTag];
    return val ? val.endsWith('/*') : false;
}

function getAreaStorageDirectoryByTag(storageTag) {
    const config = Config();
    const storageLocation = storageTag && config.fileBase.storageTags[storageTag];
    //  strip trailing /* for wildcard tags — the base dir is what we resolve to
    const normalized = (storageLocation || '').replace(/\/\*$/, '');

    return paths.resolve(config.fileBase.areaStoragePrefix, normalized);
}

function getAreaDefaultStorageDirectory(areaInfo) {
    return getAreaStorageDirectoryByTag(areaInfo.storageTags[0]);
}

function getAreaStorageLocations(areaInfo) {
    const storageTags = Array.isArray(areaInfo.storageTags)
        ? areaInfo.storageTags
        : [areaInfo.storageTags || ''];

    const avail = Config().fileBase.storageTags;

    return storageTags
        .map(storageTag => {
            if (avail[storageTag]) {
                return {
                    storageTag,
                    dir: getAreaStorageDirectoryByTag(storageTag),
                    isWildcard: isWildcardStorageTag(storageTag),
                };
            }
        })
        .filter(Boolean);
}

function getExistingFileEntriesBySha256(sha256, cb) {
    const entries = [];

    //
    //  The callback is deliberately outside the try.
    //
    //  It used to sit inside it, alongside the query. Everything downstream of
    //  this callback runs synchronously from here -- the rest of scanFile()'s
    //  waterfall and its completion handler -- so a throw anywhere in that
    //  chain unwound back into this try and the catch invoked |cb| a *second*
    //  time. async then aborts the waterfall with "Callback was already
    //  called", and the real error is replaced by that one, which is a poor
    //  trade when you are trying to find out what actually went wrong.
    //
    try {
        for (const fileRow of FileDb.prepare(
            `SELECT file_id, area_tag FROM file WHERE file_sha256=?;`
        ).iterate(sha256)) {
            entries.push({ fileId: fileRow.file_id, areaTag: fileRow.area_tag });
        }
    } catch (err) {
        return cb(err);
    }

    return cb(null, entries);
}

let cachedYearPatterns = null;

function attemptSetEstimatedReleaseDate(fileEntry) {
    if (!cachedYearPatterns) {
        cachedYearPatterns = Config().fileBase.yearEstPatterns.map(
            p => new RegExp(p, 'gmi')
        );
    }
    //  reset lastIndex before each call — the `g` flag makes these stateful RegExps
    cachedYearPatterns.forEach(re => {
        re.lastIndex = 0;
    });
    const patterns = cachedYearPatterns;

    function getMatch(input) {
        if (input) {
            let m;
            for (let i = 0; i < patterns.length; ++i) {
                m = patterns[i].exec(input);
                if (m) {
                    return m;
                }
            }
        }
    }

    //
    //  We attempt detection in short -> long order
    //
    //  Throw out anything that is current_year + 2 (we give some leway)
    //  with the assumption that must be wrong.
    //
    const maxYear = moment().add(2, 'year').year();
    const match = getMatch(fileEntry.desc) || getMatch(fileEntry.descLong);

    if (match && match[1]) {
        let year;
        if (2 === match[1].length) {
            year = parseInt(match[1]);
            if (year) {
                if (year > 70) {
                    year += 1900;
                } else {
                    year += 2000;
                }
            }
        } else {
            year = parseInt(match[1]);
        }

        if (year && year <= maxYear) {
            fileEntry.meta.est_release_year = year;
        }
    }
}

//  a simple log proxy for when we call from oputil.js
const maybeLog = (obj, msg, level) => {
    if (Log) {
        Log[level](obj, msg);
    } else if ('error' === level) {
        console.error(`${msg}: ${JSON.stringify(obj)}`); //  eslint-disable-line no-console
    }
};

const logDebug = (obj, msg) => maybeLog(obj, msg, 'debug');
const logWarn = (obj, msg) => maybeLog(obj, msg, 'warn');
const logTrace = (obj, msg) => maybeLog(obj, msg, 'trace');
const logError = (obj, msg) => maybeLog(obj, msg, 'error');

//
//  A temp session per extraction: temptmp tracks paths by session ID and its
//  cleanup() removes every path under that ID, so a shared one let whichever
//  scan finished first delete another scan's extraction out from under it.
//
function createExtractTempSession() {
    return TempTmp.createTrackedSession(`file_area_${crypto.randomUUID()}`);
}

function cleanupExtractTempSession(temptmp) {
    //  cleanup but don't wait
    temptmp.cleanup(paths => {
        //  note: don't use client logger here - may not be avail
        logTrace(
            { paths: paths, sessionId: temptmp.sessionId },
            'Cleaned up temporary files'
        );
    });
}

//  A pattern list from config; anything that is not an array (null, unset)
//  is no patterns at all, never a RegExp of undefined, which matches anything
const patternList = patterns => (Array.isArray(patterns) ? patterns : []);

//  Whether |entry| matches one of |patterns| (by its full path)
const matchesPatterns = (entry, patterns) =>
    //  :TODO: would be nice if these RegExp's were cached
    patterns.some(pat => new RegExp(pat, 'i').test(entry.fileName));

//  How many directories deep an archive entry is; both separators count, as
//  archivers differ in which they store
const entryDepth = entry => (entry.fileName.match(/[\\/]/g) || []).length;

//
//  The archive entry to use for |patterns|, an ordered list of preferences.
//  The shallowest matching entry wins, so the archive's own top-level file
//  beats one from a bundled subdirectory whatever the patterns say; among
//  entries at the same depth the earlier pattern wins (FILE_ID.ANS over
//  FILE_ID.DIZ), then the earlier entry in the archive. An entry whose name
//  the archiver could not be given (ArchiveUtil.isSafeMemberArg()) is passed
//  over, so a description file under a plain name can still be found, and is
//  logged, every one of them: such a name is a sign of a hostile archive.
//
function findEntryByPatterns(entries, patterns) {
    //  each pattern is compiled once, not once per entry
    const regexps = patternList(patterns).map(pat => new RegExp(pat, 'i'));
    const passedOver = [];
    let found;
    let foundDepth;
    let foundRank;

    for (const e of entries) {
        const rank = regexps.findIndex(re => re.test(e.fileName));
        if (-1 === rank) {
            continue;
        }
        if (!ArchiveUtil.isSafeMemberArg(e.fileName)) {
            passedOver.push(e.fileName);
            continue;
        }
        const depth = entryDepth(e);
        if (!found || depth < foundDepth || (depth === foundDepth && rank < foundRank)) {
            found = e;
            foundDepth = depth;
            foundRank = rank;
        }
    }

    if (passedOver.length > 0) {
        logWarn(
            { entries: passedOver },
            'Not reading description file(s) whose names cannot be passed to an archiver'
        );
    }
    return found;
}

//  Whether |err| is ArchiveUtil.extractTo() refusing every name it was given
const isRefusedMemberName = err =>
    Boolean(err) && ErrorReasons.RefusedMemberName === err.reasonCode;

//  Whether |entry| is one of the description files fileBase.fileNamePatterns name
function isDescFileEntry(entry) {
    const { desc, descLong } = _.get(Config(), 'fileBase.fileNamePatterns', {});
    return matchesPatterns(entry, patternList(desc).concat(patternList(descLong)));
}

function extractAndProcessDescFiles(fileEntry, filePath, archiveEntries, cb) {
    const temptmp = createExtractTempSession();
    async.waterfall(
        [
            function extractDescFiles(callback) {
                const config = Config();
                const extractList = [];

                const { desc, descLong } = config.fileBase.fileNamePatterns;

                const shortDescFile = findEntryByPatterns(archiveEntries, desc);
                if (shortDescFile) {
                    extractList.push(shortDescFile.fileName);
                }

                const longDescFile = findEntryByPatterns(archiveEntries, descLong);

                if (longDescFile) {
                    extractList.push(longDescFile.fileName);
                }

                if (0 === extractList.length) {
                    return callback(null, []);
                }

                temptmp.mkdir({ prefix: 'enigextract-' }, (err, tempDir) => {
                    if (err) {
                        return callback(err);
                    }

                    const archiveUtil = ArchiveUtil.getInstance();
                    archiveUtil.extractTo(
                        filePath,
                        tempDir,
                        fileEntry.meta.archive_type,
                        extractList,
                        err => {
                            //  findEntryByPatterns() passed over any name
                            //  extractTo() would refuse
                            if (err) {
                                return callback(err);
                            }

                            //  a desc file the extraction did not produce is skipped
                            const find = (entry, next) => {
                                if (!entry) {
                                    return next(null, null);
                                }
                                ArchiveUtil.findExtractedFile(
                                    tempDir,
                                    entry.fileName,
                                    (err, path) => {
                                        if (err) {
                                            logDebug(
                                                {
                                                    entry: entry.fileName,
                                                    error: err.message,
                                                },
                                                'Description file not found after extraction'
                                            );
                                            return next(null, null);
                                        }
                                        return next(null, path);
                                    }
                                );
                            };

                            find(shortDescFile, (err, desc) => {
                                find(longDescFile, (err, descLong) => {
                                    return callback(null, { desc, descLong });
                                });
                            });
                        }
                    );
                });
            },
            function readDescFiles(descFiles, callback) {
                const config = Config();
                async.each(
                    Object.keys(descFiles),
                    (descType, next) => {
                        const path = descFiles[descType];
                        if (!path) {
                            return next(null);
                        }

                        fs.stat(path, (err, stats) => {
                            if (err) {
                                logDebug(
                                    { path, error: err.message },
                                    `Cannot stat "${descType}" file`
                                );
                                return next(null);
                            }

                            //  skip entries that are too large
                            const maxFileSizeKey = `max${_.upperFirst(
                                descType
                            )}FileByteSize`;
                            if (
                                config.fileBase[maxFileSizeKey] &&
                                stats.size > config.fileBase[maxFileSizeKey]
                            ) {
                                logDebug(
                                    {
                                        byteSize: stats.size,
                                        maxByteSize: config.fileBase[maxFileSizeKey],
                                    },
                                    `Skipping "${descType}"; Too large`
                                );
                                return next(null);
                            }

                            fs.readFile(path, (err, data) => {
                                if (err || !data) {
                                    logDebug(
                                        {
                                            path,
                                            error: err ? err.message : 'No data',
                                        },
                                        `Cannot read "${descType}" file`
                                    );
                                    return next(null);
                                }

                                SAUCE.readSAUCE(data, (err, sauce) => {
                                    if (sauce) {
                                        //  if we have SAUCE, this information will be kept as well,
                                        //  but separate/pre-parsed.
                                        const metaKey = `desc${
                                            'descLong' === descType ? '_long' : ''
                                        }_sauce`;
                                        fileEntry.meta[metaKey] = JSON.stringify(sauce);
                                    }

                                    //  CP437, cut before any SAUCE record (see desc_file.js)
                                    fileEntry[descType] = decodeDescFile(data);
                                    fileEntry[`${descType}Src`] = 'descFile';
                                    return next(null);
                                });
                            });
                        });
                    },
                    () => {
                        return callback(null);
                    }
                );
            },
        ],
        err => {
            cleanupExtractTempSession(temptmp);
            return cb(err);
        }
    );
}

function extractAndProcessSingleArchiveEntry(fileEntry, filePath, archiveEntries, cb) {
    const temptmp = createExtractTempSession();
    async.waterfall(
        [
            function extractToTemp(callback) {
                //  :TODO: we may want to skip this if the compressed file is too large...
                temptmp.mkdir({ prefix: 'enigextract-' }, (err, tempDir) => {
                    if (err) {
                        return callback(err);
                    }

                    const archiveUtil = ArchiveUtil.getInstance();

                    //  ensure we only extract one - there should only be one anyway -- we also just need the fileName
                    const extractList = archiveEntries
                        .slice(0, 1)
                        .map(entry => entry.fileName);

                    archiveUtil.extractTo(
                        filePath,
                        tempDir,
                        fileEntry.meta.archive_type,
                        extractList,
                        err => {
                            if (isRefusedMemberName(err)) {
                                //  nothing to read; the file name gives the description
                                logDebug(
                                    { error: err.message },
                                    'Archive entry not extracted'
                                );
                                return callback(null, null);
                            }
                            if (err) {
                                return callback(err);
                            }

                            return ArchiveUtil.findExtractedFile(
                                tempDir,
                                extractList[0],
                                (err, extractedFile) => {
                                    if (err) {
                                        logDebug(
                                            {
                                                entry: extractList[0],
                                                error: err.message,
                                            },
                                            'Archive entry not found after extraction'
                                        );
                                    }
                                    return callback(err, extractedFile);
                                }
                            );
                        }
                    );
                });
            },
            function processSingleExtractedFile(extractedFile, callback) {
                const descFromFileName = () => {
                    if (!fileEntry.desc) {
                        fileEntry.desc = getDescFromFileName(filePath);
                        fileEntry.descSrc = 'fileName';
                    }
                };

                if (!extractedFile) {
                    descFromFileName();
                    return callback(null);
                }

                populateFileEntryInfoFromFile(fileEntry, extractedFile, err => {
                    descFromFileName();
                    return callback(err);
                });
            },
        ],
        err => {
            cleanupExtractTempSession(temptmp);
            return cb(err);
        }
    );
}

function populateFileEntryWithArchive(fileEntry, filePath, stepInfo, iterator, cb) {
    const archiveUtil = ArchiveUtil.getInstance();
    const archiveType = fileEntry.meta.archive_type; //  we set this previous to populateFileEntryWithArchive()

    async.waterfall(
        [
            function getArchiveFileList(callback) {
                stepInfo.step = 'archive_list_start';

                iterator(err => {
                    if (err) {
                        return callback(err);
                    }

                    archiveUtil.listEntries(filePath, archiveType, (err, entries) => {
                        if (err) {
                            //  Not an archive after all -- a misnamed file, or one
                            //  the archiver cannot read. Fall back to treating it as
                            //  a plain file rather than keep an archive type whose
                            //  listing will always fail.
                            stepInfo.step = 'archive_list_failed';
                            delete fileEntry.meta.archive_type;
                        } else {
                            stepInfo.step = 'archive_list_finish';
                            stepInfo.archiveEntries = entries || [];
                        }

                        iterator(iterErr => {
                            return callback(iterErr || err, entries || []);
                        });
                    });
                });
            },
            function processDescFilesStart(entries, callback) {
                stepInfo.step = 'desc_files_start';
                iterator(err => {
                    return callback(err, entries);
                });
            },
            function extractDescFromArchive(entries, callback) {
                //
                //  If we have a -single- entry in the archive, extract that file
                //  and try retrieving info in the non-archive manor. This should
                //  work for things like zipped up .pdf files.
                //
                //  Otherwise, try to find particular desc files such as FILE_ID.DIZ
                //  and README.1ST -- including when one is the only entry, as in
                //  a ZIP that holds nothing but its FILE_ID.DIZ.
                //
                if (1 === entries.length && isDescFileEntry(entries[0])) {
                    return extractAndProcessDescFiles(
                        fileEntry,
                        filePath,
                        entries,
                        err => {
                            if (err) {
                                return callback(err);
                            }
                            const hasText = s => _.isString(s) && s.trim().length > 0;
                            if (hasText(fileEntry.desc) || hasText(fileEntry.descLong)) {
                                //  A lone README or .NFO gives only the long
                                //  description. Not every caller fills in the
                                //  short one (REST upload, TIC hatch), and this
                                //  archive got one from its file name before.
                                if (!hasText(fileEntry.desc)) {
                                    fileEntry.desc = getDescFromFileName(filePath);
                                    fileEntry.descSrc = 'fileName';
                                }
                                return callback(null);
                            }
                            //  Nothing usable (not found after extraction,
                            //  outside the temp directory, empty or blank): go
                            //  on as for any other lone entry, which ends in a
                            //  description made from the file name.
                            ['desc', 'descSrc', 'descLong', 'descLongSrc'].forEach(k => {
                                delete fileEntry[k];
                            });
                            return extractAndProcessSingleArchiveEntry(
                                fileEntry,
                                filePath,
                                entries,
                                err => callback(err)
                            );
                        }
                    );
                }

                const archDescHandler =
                    1 === entries.length
                        ? extractAndProcessSingleArchiveEntry
                        : extractAndProcessDescFiles;
                archDescHandler(fileEntry, filePath, entries, err => {
                    return callback(err);
                });
            },
            function attemptReleaseYearEstimation(callback) {
                attemptSetEstimatedReleaseDate(fileEntry);
                return callback(null);
            },
            function processDescFilesFinish(callback) {
                stepInfo.step = 'desc_files_finish';
                return iterator(callback);
            },
        ],
        err => {
            return cb(err);
        }
    );
}

function getInfoExtractUtilForDesc(mimeType, filePath, descType) {
    const config = Config();
    let fileType = _.get(config, ['fileTypes', mimeType]);

    if (Array.isArray(fileType)) {
        //  further refine by extention
        fileType = findFileTypeByExtension(fileType, paths.extname(filePath));
    }

    if (!_.isObject(fileType)) {
        return;
    }

    let util = _.get(fileType, `${descType}DescUtil`);
    if (!_.isString(util)) {
        return;
    }

    util = _.get(config, ['infoExtractUtils', util]);
    if (!util || !_.isString(util.cmd)) {
        return;
    }

    return util;
}

function populateFileEntryInfoFromFile(fileEntry, filePath, cb) {
    const mimeType = resolveMimeType(filePath);
    if (!mimeType) {
        return cb(null);
    }

    async.eachSeries(
        ['short', 'long'],
        (descType, nextDesc) => {
            const util = getInfoExtractUtilForDesc(mimeType, filePath, descType);
            if (!util) {
                return nextDesc(null);
            }

            const args = (util.args || ['{filePath}']).map(arg =>
                stringFormat(arg, { filePath: filePath })
            );

            execFile(util.cmd, args, { timeout: 1000 * 30 }, (err, stdout) => {
                if (err || !stdout) {
                    const reason = err ? err.message : 'No description produced';
                    logDebug(
                        { reason: reason, cmd: util.cmd, args: args },
                        `${_.upperFirst(descType)} description command failed`
                    );
                } else {
                    stdout = stdout.trim();
                    if (stdout.length > 0) {
                        const key = 'short' === descType ? 'desc' : 'descLong';
                        if ('desc' === key) {
                            //
                            //  Word wrap short descriptions to FILE_ID.DIZ spec
                            //
                            //  "...no more than 45 characters long"
                            //
                            //  See http://www.textfiles.com/computers/fileid.txt
                            //
                            //  Line by line: wordWrapText() drops line
                            //  terminators, joining the text around them
                            //
                            stdout = splitTextAtTerms(stdout)
                                .flatMap(
                                    line => wordWrapText(line, { width: 45 }).wrapped
                                )
                                .join('\n');
                        }

                        fileEntry[key] = stdout;
                        fileEntry[`${key}Src`] = 'infoTool';
                    }
                }

                return nextDesc(null);
            });
        },
        () => {
            return cb(null);
        }
    );
}

function populateFileEntryNonArchive(fileEntry, filePath, stepInfo, iterator, cb) {
    async.series(
        [
            function processDescFilesStart(callback) {
                stepInfo.step = 'desc_files_start';
                return iterator(callback);
            },
            function getDescriptions(callback) {
                populateFileEntryInfoFromFile(fileEntry, filePath, err => {
                    if (!fileEntry.desc) {
                        fileEntry.desc = getDescFromFileName(filePath);
                        fileEntry.descSrc = 'fileName';
                    }
                    return callback(err);
                });
            },
            function processDescFilesFinish(callback) {
                stepInfo.step = 'desc_files_finish';
                return iterator(callback);
            },
        ],
        err => {
            return cb(err);
        }
    );
}

const HASH_NAMES = ['sha1', 'sha256', 'md5', 'crc32'];

//
//  options (all optional): areaTag, meta, hashTags, storageTag, relPath,
//  sha256 (when already known), and for file scanning (#291):
//
//    scanSource:   a file_scanner ScanSources value. When set, the file goes
//                  through file_scanner.scanFile() after hashing and before
//                  anything looks inside it, and a rejection calls back
//                  Errors.FileRejected (with |verdict| and |scanContext|).
//                  The iterator sees 'virus_scan_start' and
//                  'virus_scan_finish' (stepInfo.scanResult) when scanning is
//                  enabled.
//    scanContext:  extra scan ctx: user, ticInfo, fileName (the real name
//                  when |filePath| is a temp name), ...
//
function scanFile(filePath, options, iterator, cb) {
    if (3 === arguments.length && _.isFunction(iterator)) {
        cb = iterator;
        iterator = null;
    } else if (2 === arguments.length && _.isFunction(options)) {
        cb = options;
        iterator = null;
        options = {};
    }

    const fileEntry = new FileEntry({
        areaTag: options.areaTag,
        meta: options.meta,
        hashTags: options.hashTags, //  Set() or Array
        fileName: paths.basename(filePath),
        storageTag: options.storageTag,
        relPath: options.relPath || null,
        fileSha256: options.sha256, //  caller may know this already
    });

    const stepInfo = {
        filePath: filePath,
        fileName: paths.basename(filePath),
    };

    const callIter = next => {
        return iterator ? iterator(stepInfo, next) : next(null);
    };

    const readErrorCallIter = (origError, next) => {
        stepInfo.step = 'read_error';
        stepInfo.error = origError.message;

        callIter(() => {
            return next(origError);
        });
    };

    let lastCalcHashPercent;

    //  don't re-calc hashes for any we already have in |options|
    const hashesToCalc = HASH_NAMES.filter(hn => {
        if ('sha256' === hn && fileEntry.fileSha256) {
            return false;
        }

        if (`file_${hn}` in fileEntry.meta) {
            return false;
        }

        return true;
    });

    async.waterfall(
        [
            function startScan(callback) {
                fs.stat(filePath, (err, stats) => {
                    if (err) {
                        return readErrorCallIter(err, callback);
                    }

                    stepInfo.step = 'start';
                    stepInfo.byteSize = fileEntry.meta.byte_size = stats.size;

                    return callIter(callback);
                });
            },
            function processPhysicalFileGeneric(callback) {
                stepInfo.bytesProcessed = 0;

                const hashes = {};
                hashesToCalc.forEach(hashName => {
                    if ('crc32' === hashName) {
                        hashes.crc32 = new CRC32();
                    } else {
                        hashes[hashName] = crypto.createHash(hashName);
                    }
                });

                const updateHashes = data => {
                    for (let i = 0; i < hashesToCalc.length; ++i) {
                        hashes[hashesToCalc[i]].update(data);
                    }
                };

                //
                //  Note that we are not using fs.createReadStream() here:
                //  While convenient, it is quite a bit slower -- which adds
                //  up to many seconds in time for larger files.
                //
                const chunkSize = 1024 * 64;
                const buffer = Buffer.allocUnsafe(chunkSize);

                fs.open(filePath, 'r', (err, fd) => {
                    if (err) {
                        return readErrorCallIter(err, callback);
                    }

                    const nextChunk = () => {
                        fs.read(fd, buffer, 0, chunkSize, null, (err, bytesRead) => {
                            if (err) {
                                return fs.close(fd, closeErr => {
                                    if (closeErr) {
                                        logError(
                                            { filePath, error: err.message },
                                            'Failed to close file'
                                        );
                                    }
                                    return readErrorCallIter(err, callback);
                                });
                            }

                            if (0 === bytesRead) {
                                //  done - finalize
                                fileEntry.meta.byte_size = stepInfo.bytesProcessed;

                                for (let i = 0; i < hashesToCalc.length; ++i) {
                                    const hashName = hashesToCalc[i];
                                    if ('sha256' === hashName) {
                                        stepInfo.sha256 = fileEntry.fileSha256 =
                                            hashes.sha256.digest('hex');
                                    } else if (
                                        'sha1' === hashName ||
                                        'md5' === hashName
                                    ) {
                                        stepInfo[hashName] = fileEntry.meta[
                                            `file_${hashName}`
                                        ] = hashes[hashName].digest('hex');
                                    } else if ('crc32' === hashName) {
                                        stepInfo.crc32 = fileEntry.meta.file_crc32 =
                                            hashes.crc32.finalize().toString(16);
                                    }
                                }

                                stepInfo.step = 'hash_finish';
                                return fs.close(fd, closeErr => {
                                    if (closeErr) {
                                        logError(
                                            { filePath, error: err.message },
                                            'Failed to close file'
                                        );
                                    }
                                    return callIter(callback);
                                });
                            }

                            stepInfo.bytesProcessed += bytesRead;
                            stepInfo.calcHashPercent = Math.round(
                                (stepInfo.bytesProcessed / stepInfo.byteSize) * 100
                            );

                            //
                            //  Only send 'hash_update' step update if we have a noticeable percentage change in progress
                            //
                            const data =
                                bytesRead < chunkSize
                                    ? buffer.slice(0, bytesRead)
                                    : buffer;
                            if (
                                !iterator ||
                                stepInfo.calcHashPercent === lastCalcHashPercent
                            ) {
                                updateHashes(data);
                                return nextChunk();
                            } else {
                                lastCalcHashPercent = stepInfo.calcHashPercent;
                                stepInfo.step = 'hash_update';

                                callIter(err => {
                                    if (err) {
                                        return callback(err);
                                    }

                                    updateHashes(data);
                                    return nextChunk();
                                });
                            }
                        });
                    };

                    nextChunk();
                });
            },
            function scanForThreats(callback) {
                //
                //  File scanning (#291) gates everything below: archive
                //  extraction, description files and info extract tools all
                //  look inside the file, so they wait for a verdict. Only the
                //  hashing above, which just reads bytes, comes first.
                //
                //  Callers opt in with |scanSource|; without one this step
                //  does nothing at all.
                //
                if (!options.scanSource) {
                    return callback(null);
                }

                //  what the entry would have had, for a quarantine sidecar
                const scanCtx = Object.assign(
                    {
                        fileName: stepInfo.fileName,
                        areaTag: options.areaTag,
                        storageTag: options.storageTag,
                        hashTags: fileEntry.hashTags,
                        entryMeta: options.meta,
                        desc: options.desc,
                    },
                    options.scanContext,
                    {
                        source: options.scanSource,
                        sha256: fileEntry.fileSha256,
                        byteSize: fileEntry.meta.byte_size,
                    }
                );

                const scanning = FileScanner.isEnabled();
                const runScan = () => {
                    FileScanner.scanFile(filePath, scanCtx, (err, verdict) => {
                        if (
                            verdict &&
                            FileScanner.Verdicts.NotScanned !== verdict.result
                        ) {
                            fileEntry.meta.scan_result = verdict.result;
                            fileEntry.meta.scanned_at = new Date().toISOString();
                            fileEntry.meta.scanner = _.uniq(
                                verdict.results.map(r => r.scanner)
                            ).join(',');
                        }

                        if (!scanning) {
                            return callback(err);
                        }

                        stepInfo.step = 'virus_scan_finish';
                        stepInfo.scanResult = verdict ? verdict.result : 'error';
                        stepInfo.scanVerdict = verdict;
                        callIter(iterErr => {
                            return callback(err || iterErr);
                        });
                    });
                };

                if (!scanning) {
                    return runScan();
                }

                stepInfo.step = 'virus_scan_start';
                callIter(err => {
                    if (err) {
                        return callback(err);
                    }
                    return runScan();
                });
            },
            function processPhysicalFileByType(callback) {
                const archiveUtil = ArchiveUtil.getInstance();

                archiveUtil.detectType(filePath, (err, archiveType) => {
                    if (archiveType) {
                        //  save this off
                        fileEntry.meta.archive_type = archiveType;

                        populateFileEntryWithArchive(
                            fileEntry,
                            filePath,
                            stepInfo,
                            callIter,
                            err => {
                                if (err) {
                                    populateFileEntryNonArchive(
                                        fileEntry,
                                        filePath,
                                        stepInfo,
                                        callIter,
                                        err => {
                                            if (err) {
                                                logDebug(
                                                    { error: err.message },
                                                    'Non-archive file entry population failed'
                                                );
                                            }
                                            return callback(null); //  ignore err
                                        }
                                    );
                                } else {
                                    return callback(null);
                                }
                            }
                        );
                    } else {
                        populateFileEntryNonArchive(
                            fileEntry,
                            filePath,
                            stepInfo,
                            callIter,
                            err => {
                                if (err) {
                                    logDebug(
                                        { error: err.message },
                                        'Non-archive file entry population failed'
                                    );
                                }
                                return callback(null); //  ignore err
                            }
                        );
                    }
                });
            },
            function fetchExistingEntry(callback) {
                getExistingFileEntriesBySha256(
                    fileEntry.fileSha256,
                    (err, dupeEntries) => {
                        return callback(err, dupeEntries);
                    }
                );
            },
            function finished(dupeEntries, callback) {
                stepInfo.step = 'finished';
                callIter(() => {
                    return callback(null, dupeEntries);
                });
            },
        ],
        (err, dupeEntries) => {
            if (err) {
                return cb(err);
            }

            return cb(null, fileEntry, dupeEntries);
        }
    );
}

//  :TODO: this stuff needs cleaned up
// function scanFileAreaForChanges(areaInfo, options, iterator, cb) {
//     if(3 === arguments.length && _.isFunction(iterator)) {
//         cb          = iterator;
//         iterator    = null;
//     } else if(2 === arguments.length && _.isFunction(options)) {
//         cb          = options;
//         iterator    = null;
//         options     = {};
//     }

//     const storageLocations = getAreaStorageLocations(areaInfo);

//     async.eachSeries(storageLocations, (storageLoc, nextLocation) => {
//         async.series(
//             [
//                 function scanPhysFiles(callback) {
//                     const physDir = storageLoc.dir;

//                     fs.readdir(physDir, (err, files) => {
//                         if(err) {
//                             return callback(err);
//                         }

//                         async.eachSeries(files, (fileName, nextFile) => {
//                             const fullPath = paths.join(physDir, fileName);

//                             fs.stat(fullPath, (err, stats) => {
//                                 if(err) {
//                                     //  :TODO: Log me!
//                                     return nextFile(null);  //  always try next file
//                                 }

//                                 if(!stats.isFile()) {
//                                     return nextFile(null);
//                                 }

//                                 scanFile(
//                                     fullPath,
//                                     {
//                                         areaTag     : areaInfo.areaTag,
//                                         storageTag  : storageLoc.storageTag
//                                     },
//                                     iterator,
//                                     (err, fileEntry, dupeEntries) => {
//                                         if(err) {
//                                             //  :TODO: Log me!!!
//                                             return nextFile(null);  //  try next anyway
//                                         }

//                                         if(dupeEntries.length > 0) {
//                                             //  :TODO: Handle duplicates -- what to do here???
//                                         } else {
//                                             if(Array.isArray(options.tags)) {
//                                                 options.tags.forEach(tag => {
//                                                     fileEntry.hashTags.add(tag);
//                                                 });
//                                             }
//                                             addNewFileEntry(fileEntry, fullPath, err => {
//                                                 //  pass along error; we failed to insert a record in our DB or something else bad
//                                                 return nextFile(err);
//                                             });
//                                         }
//                                     }
//                                 );
//                             });
//                         }, err => {
//                             return callback(err);
//                         });
//                     });
//                 },
//                 function scanDbEntries(callback) {
//                     //  :TODO: Look @ db entries for area that were *not* processed above
//                     return callback(null);
//                 }
//             ],
//             err => {
//                 return nextLocation(err);
//             }
//         );
//     },
//     err => {
//         return cb(err);
//     });
// }

function getDescFromFileName(fileName) {
    //
    //  Example filenames:
    //
    //  input                                                               desired output
    //  -----------------------------------------------------------------------------------------
    //  Nintendo_Power_Issue_011_March-April_1990.cbr                       Nintendo Power Issue 011 March-April 1990
    //  Atari User Issue 3 (July 1985).pdf                                  Atari User Issue 3 (July 1985)
    //  Out_Of_The_Shadows_010__1953_.cbz                                   Out Of The Shadows 010 1953
    //  ABC A Basic Compiler 1.03 [pro].atr                                 ABC A Basic Compiler 1.03 [pro]
    //  221B Baker Street v1.0 (1987)(Datasoft)(Side B)[cr The Bounty].zip  221B Baker Street v1.0 (1987)(Datasoft)(Side B)[cr the Bounty]
    //
    //  See also:
    //  * https://web.archive.org/web/20241217195925/https://scenerules.org/ (scenerules.org itself is gone)
    //

    const ext = paths.extname(fileName);
    const name = paths.basename(fileName, ext);
    const asIsRe =
        /([vV]?(?:[0-9]{1,4})(?:\.[0-9]{1,4})+[-+]?(?:[a-z]{1,4})?)|(Incl\.)|(READ\.NFO)/g;

    const normalize = s => {
        return _.upperFirst(s.replace(/[-_.+]/g, ' ').replace(/\s+/g, ' '));
    };

    let out = '';
    let m;
    let pos;
    do {
        pos = asIsRe.lastIndex;
        m = asIsRe.exec(name);
        if (m) {
            if (m.index > pos) {
                out += normalize(name.slice(pos, m.index));
            }
            out += m[0]; //  as-is
        }
    } while (0 != asIsRe.lastIndex);

    if (pos < name.length) {
        out += normalize(name.slice(pos));
    }

    return out;
}

//
//  Return an object of stats about an area(s)
//
//  {
//
//      totalFiles : <totalFileCount>,
//      totalBytes : <totalByteSize>,
//      areas : {
//          <areaTag> : {
//              files : <fileCount>,
//              bytes : <byteSize>
//          }
//      }
//  }
//
function getAreaStats(cb) {
    try {
        const statRows = FileDb.prepare(
            `SELECT DISTINCT f.area_tag, COUNT(f.file_id) AS total_files, SUM(m.meta_value) AS total_byte_size
            FROM file f, file_meta m
            WHERE f.file_id = m.file_id AND m.meta_name='byte_size'
            GROUP BY f.area_tag;`
        ).all();

        if (!statRows || 0 === statRows.length) {
            return cb(Errors.DoesNotExist('No file areas to acquire stats from'));
        }

        return cb(
            null,
            statRows.reduce((stats, v) => {
                stats.totalFiles = (stats.totalFiles || 0) + v.total_files;
                stats.totalBytes = (stats.totalBytes || 0) + v.total_byte_size;

                stats.areas = stats.areas || {};

                stats.areas[v.area_tag] = {
                    files: v.total_files,
                    bytes: v.total_byte_size,
                };
                return stats;
            }, {})
        );
    } catch (err) {
        return cb(err);
    }
}

//  method exposed for event scheduler
function updateAreaStatsScheduledEvent(args, cb) {
    getAreaStats((err, stats) => {
        if (!err) {
            StatLog.setNonPersistentSystemStat(SysProps.FileBaseAreaStats, stats);
        }

        return cb(err);
    });
}

function cleanUpTempSessionItems(cb) {
    //  find (old) temporary session items and nuke 'em
    const filter = {
        areaTag: WellKnownAreaTags.TempDownloads,
        metaPairs: [
            {
                name: 'session_temp_dl',
                value: 1,
            },
        ],
    };

    FileEntry.findFiles(filter, (err, fileIds) => {
        if (err) {
            return cb(err);
        }

        async.each(
            fileIds,
            (fileId, nextFileId) => {
                const fileEntry = new FileEntry();
                fileEntry.load(fileId, err => {
                    if (err) {
                        Log.warn(
                            { fileId },
                            'Failed loading temporary session download item for cleanup'
                        );
                        return nextFileId(null);
                    }

                    FileEntry.removeEntry(fileEntry, { removePhysFile: true }, err => {
                        if (err) {
                            Log.warn(
                                {
                                    fileId: fileEntry.fileId,
                                    filePath: fileEntry.filePath,
                                },
                                'Failed to clean up temporary session download item'
                            );
                        }
                        return nextFileId(null);
                    });
                });
            },
            () => {
                return cb(null);
            }
        );
    });
}
