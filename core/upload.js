/* jslint node: true */
'use strict';

//  enigma-bbs
const { MenuModule, MenuFlags } = require('./menu_module');
const stringFormat = require('./string_format.js');
const { MultiLineEditTextView } = require('./multi_line_edit_text_view');
const { formatThemeText } = require('./predefined_mci.js');
const getSortedAvailableFileAreas =
    require('./file_base_area.js').getSortedAvailableFileAreas;
const getAreaDefaultStorageDirectory =
    require('./file_base_area.js').getAreaDefaultStorageDirectory;
const scanFile = require('./file_base_area.js').scanFile;
const getFileAreaByTag = require('./file_base_area.js').getFileAreaByTag;
const getDescFromFileName = require('./file_base_area.js').getDescFromFileName;
const ansiGoto = require('./ansi_term.js').goto;
const moveFileWithCollisionHandling =
    require('./file_util.js').moveFileWithCollisionHandling;
const pathWithTerminatingSeparator =
    require('./file_util.js').pathWithTerminatingSeparator;
const { safeRecvFileName, checkRecvFileName } = require('./file_util.js');
const Log = require('./logger.js').log;
const { Errors, ErrorCodes } = require('./enig_error.js');
const FileEntry = require('./file_entry.js');
const { isAnsi, stripTerminalControls } = require('./string_util.js');
const { pipeToAnsi } = require('./color_codes.js');
const Events = require('./events.js');
const UploadTempDir = require('./upload_temp_dir.js');
const FileScanner = require('./file_scanner.js');
const { maskHiddenDupes } = require('./file_base_visibility.js');

//  deps
const async = require('async');
const _ = require('lodash');
const paths = require('path');

exports.moduleInfo = {
    name: 'Upload',
    desc: 'Module for classic file uploads',
    author: 'NuSkooler',
};

const FormIds = {
    options: 0,
    processing: 1,
    fileDetails: 2,
    dupes: 3,
    rejected: 4,
};

const MciViewIds = {
    options: {
        area: 1, //  area selection
        uploadType: 2, //  blind vs specify filename
        fileName: 3, //  for non-blind; not editable for blind
        navMenu: 4, //  next/cancel/etc.
        errMsg: 5, //  errors (e.g. filename cannot be blank)
    },

    processing: {
        calcHashIndicator: 1,
        archiveListIndicator: 2,
        descFileIndicator: 3,
        logStep: 4,
        virusScanIndicator: 5, //  optional
        customRangeStart: 10, //  10+ = customs
    },

    fileDetails: {
        desc: 1, //  defaults to 'desc' (e.g. from FILE_ID.DIZ)
        tags: 2, //  tag(s) for item
        estYear: 3,
        accept: 4, //  accept fields & continue
        customRangeStart: 10, //  10+ = customs
    },

    dupes: {
        dupeList: 1,
    },

    rejected: {
        rejectedList: 1,
    },
};

exports.getModule = class UploadModule extends MenuModule {
    constructor(options) {
        super(options);

        this.setMergedFlag(MenuFlags.NoHistory);

        this.interrupt = MenuModule.InterruptTypes.Never;

        if (_.has(options, 'lastMenuResult.recvFilePaths')) {
            this.recvFilePaths = options.lastMenuResult.recvFilePaths;
        }

        if (_.has(options, 'lastMenuResult.tempRecvDirectory')) {
            this.tempRecvDirectory = options.lastMenuResult.tempRecvDirectory;
        }

        if (_.has(options, 'lastMenuResult.areaInfo')) {
            this.areaInfo = options.lastMenuResult.areaInfo;
            this.uploadType = options.lastMenuResult.uploadType;
            this.uploadFromMenu = options.lastMenuResult.uploadFromMenu;
        }

        this.availAreas = getSortedAvailableFileAreas(this.client, { writeAcs: true });

        this.menuMethods = {
            optionsNavContinue: (formData, extraArgs, cb) => {
                return this.performUpload(cb);
            },

            fileDetailsContinue: (formData, extraArgs, cb) => {
                //  see displayFileDetailsPageForUploadEntry() for this hackery:
                cb(null);
                return this.fileDetailsCurrentEntrySubmitCallback(null, formData.value); //  move on to the next entry, if any
            },

            //  validation
            validateNonBlindFileName: (fileName, cb) => {
                if (0 === fileName.length) {
                    return cb(new Error('Filename cannot be empty'));
                }

                //  what is checked is what is used: see safeRecvFileName(). The
                //  receive directory is checked again once it exists.
                if (checkRecvFileName(fileName).error) {
                    return cb(new Error('Invalid filename'));
                }

                return cb(null);
            },
            viewValidationListener: (err, cb) => {
                const errView = this.viewControllers.options.getView(
                    MciViewIds.options.errMsg
                );
                if (errView) {
                    if (err) {
                        errView.setText(err.message);
                    } else {
                        errView.clearText();
                    }
                }

                return cb(null);
            },
        };
    }

    getSaveState() {
        //  if no areas, we're falling back due to lack of access/areas avail to upload to
        if (this.availAreas.length > 0 && this.viewControllers.options) {
            return {
                uploadType: this.uploadType,
                tempRecvDirectory: this.tempRecvDirectory,
                areaInfo:
                    this.availAreas[
                        this.viewControllers.options
                            .getView(MciViewIds.options.area)
                            .getData()
                    ],
            };
        }
    }

    restoreSavedState(savedState) {
        if (savedState.areaInfo) {
            this.uploadType = savedState.uploadType;
            this.areaInfo = savedState.areaInfo;
            this.tempRecvDirectory = savedState.tempRecvDirectory;
        }
    }

    //
    //  Re-entered once the transfer is done: take over the receive directory
    //  the options page made, so it can be removed once its files are moved.
    //  A directory not made by an upload for this caller is never removed.
    //
    adoptTempRecvDirectory(tempRecvDirectory) {
        this.tempRecvDirectory = tempRecvDirectory;
        this.uploadTempDir = UploadTempDir.claim(this.client, tempRecvDirectory);
    }

    enter() {
        //
        //  Claimed on entry, not on construction: from here on leave() is
        //  certain to be called, and releases it. A module that is built but
        //  never entered -- access denied, or a throw on the way -- leaves the
        //  directory tracked, so a disconnect still removes it.
        //
        if (this.isFileTransferComplete() && this.tempRecvDirectory) {
            this.adoptTempRecvDirectory(this.tempRecvDirectory);
        }
        return super.enter();
    }

    leave() {
        //  left before the files were moved -- e.g. a disconnect while on
        //  the file details page -- so they never will be
        if (this.uploadTempDir && !this.movingUploads) {
            this.cleanupTempFiles();
        }
        return super.leave();
    }

    isBlindUpload() {
        return 'blind' === this.uploadType;
    }
    isFileTransferComplete() {
        return this.recvFilePaths !== undefined;
    }

    initSequence() {
        const self = this;

        if (0 === this.availAreas.length) {
            //
            return this.gotoMenu(
                this.menuConfig.config.noUploadAreasAvailMenu ||
                    'fileBaseNoUploadAreasAvail'
            );
        }

        async.series(
            [
                function before(callback) {
                    return self.beforeArt(callback);
                },
                function display(callback) {
                    if (self.isFileTransferComplete()) {
                        return self.displayProcessingPage(callback);
                    } else {
                        return self.displayOptionsPage(callback);
                    }
                },
            ],
            () => {
                return self.finishedLoading();
            }
        );
    }

    finishedLoading() {
        if (this.isFileTransferComplete()) {
            if (!this.areaInfo) {
                this.cleanupTempFiles();
                return this.client.log.error(
                    'Upload module re-entered without areaInfo; area selection was not forwarded'
                );
            }
            return this.processUploadedFiles();
        }
    }

    performUpload(cb) {
        //  the name as validated (validateNonBlindFileName), not as typed; one
        //  that cannot be used stops here rather than become a batch upload
        let recvFileName;
        if (!this.isBlindUpload()) {
            const check = checkRecvFileName(
                this.viewControllers.options
                    .getView(MciViewIds.options.fileName)
                    .getData()
            );
            if (check.error) {
                return cb(check.error);
            }
            recvFileName = check.fileName;
        }

        //  see upload_temp_dir.js for who removes it, and when
        UploadTempDir.create(this.client, (err, tempRecvDirectory) => {
            if (err) {
                return cb(err);
            }

            //  need a terminator for various external protocols
            this.tempRecvDirectory = pathWithTerminatingSeparator(tempRecvDirectory);

            const areaIndex = this.viewControllers.options
                .getView(MciViewIds.options.area)
                .getData();

            const modOpts = {
                extraArgs: {
                    recvDirectory: this.tempRecvDirectory,
                    direction: 'recv',
                    uploadAreaInfo: this.availAreas[areaIndex],
                    uploadType: this.uploadType,
                    //  where to send the caller if |uploadDoneMenu| is missing
                    uploadFromMenu: this.menuBelow(),
                },
            };

            if (recvFileName) {
                modOpts.extraArgs.recvFileName = recvFileName;
            }

            //
            //  Move along to protocol selection -> file transfer
            //  Upon completion, we'll re-enter the module with some file paths handed to us
            //
            return this.gotoMenu(
                this.menuConfig.config.fileTransferProtocolSelection ||
                    'fileTransferProtocolSelection',
                modOpts,
                cb
            );
        });
    }

    continueNonBlindUpload(cb) {
        return cb(null);
    }

    updateScanStepInfoViews(stepInfo) {
        //  :TODO: add some blinking (e.g. toggle items) indicators - see OBV.DOC

        const fmtObj = Object.assign({}, stepInfo);
        let stepIndicatorFmt = '';
        let logStepFmt;

        const fmtConfig = this.menuConfig.config;

        const indicatorStates = fmtConfig.indicatorStates || ['|', '/', '-', '\\'];
        const indicatorFinished = fmtConfig.indicatorFinished || '√';

        const indicator = {};
        const self = this;

        function updateIndicator(mci, isFinished) {
            indicator.mci = mci;

            if (isFinished) {
                indicator.text = indicatorFinished;
            } else {
                self.scanStatus.indicatorPos += 1;
                if (self.scanStatus.indicatorPos >= indicatorStates.length) {
                    self.scanStatus.indicatorPos = 0;
                }
                indicator.text = indicatorStates[self.scanStatus.indicatorPos];
            }
        }

        switch (stepInfo.step) {
            case 'start':
                logStepFmt = stepIndicatorFmt =
                    fmtConfig.scanningStartFormat || 'Scanning {fileName}';
                break;

            case 'hash_update':
                stepIndicatorFmt =
                    fmtConfig.calcHashFormat ||
                    'Calculating hash/checksums: {calcHashPercent}%';
                updateIndicator(MciViewIds.processing.calcHashIndicator);
                break;

            case 'hash_finish':
                stepIndicatorFmt =
                    fmtConfig.calcHashCompleteFormat ||
                    'Finished calculating hash/checksums';
                updateIndicator(MciViewIds.processing.calcHashIndicator, true);
                break;

            case 'archive_list_start':
                stepIndicatorFmt =
                    fmtConfig.extractArchiveListFormat || 'Extracting archive list';
                updateIndicator(MciViewIds.processing.archiveListIndicator);
                break;

            case 'archive_list_finish':
                fmtObj.archivedFileCount = stepInfo.archiveEntries.length;
                stepIndicatorFmt =
                    fmtConfig.extractArchiveListFinishFormat ||
                    'Archive list extracted ({archivedFileCount} files)';
                updateIndicator(MciViewIds.processing.archiveListIndicator, true);
                break;

            case 'archive_list_failed':
                stepIndicatorFmt =
                    fmtConfig.extractArchiveListFailedFormat ||
                    'Archive list extraction failed';
                break;

            case 'desc_files_start':
                stepIndicatorFmt =
                    fmtConfig.processingDescFilesFormat || 'Processing description files';
                updateIndicator(MciViewIds.processing.descFileIndicator);
                break;

            case 'desc_files_finish':
                stepIndicatorFmt =
                    fmtConfig.processingDescFilesFinishFormat ||
                    'Finished processing description files';
                updateIndicator(MciViewIds.processing.descFileIndicator, true);
                break;

            case 'virus_scan_start':
                stepIndicatorFmt =
                    fmtConfig.virusScanStartFormat || 'Scanning for viruses';
                updateIndicator(MciViewIds.processing.virusScanIndicator);
                break;

            case 'virus_scan_finish':
                //  the user is told it failed, not what a scanner found
                if (_.get(stepInfo, 'scanVerdict.rejected')) {
                    logStepFmt = stepIndicatorFmt =
                        fmtConfig.virusScanRejectedFormat ||
                        '{fileName} failed the upload check';
                } else {
                    stepIndicatorFmt =
                        fmtConfig.virusScanFinishFormat || 'Virus scan finished';
                }
                updateIndicator(MciViewIds.processing.virusScanIndicator, true);
                break;

            case 'finished':
                logStepFmt = stepIndicatorFmt =
                    fmtConfig.scanningStartFormat || 'Finished';
                break;
        }

        fmtObj.stepIndicatorText = stringFormat(stepIndicatorFmt, fmtObj);

        if (this.hasProcessingArt) {
            this.updateCustomViewTextsWithFilter(
                'processing',
                MciViewIds.processing.customRangeStart,
                fmtObj,
                { appendMultiLine: true }
            );

            if (indicator.mci && indicator.text) {
                this.setViewText('processing', indicator.mci, indicator.text);
            }

            if (logStepFmt) {
                const logStepView = this.getView(
                    'processing',
                    MciViewIds.processing.logStep
                );
                this.setViewText(
                    'processing',
                    MciViewIds.processing.logStep,
                    logStepView instanceof MultiLineEditTextView
                        ? stringFormat(logStepFmt, fmtObj)
                        : formatThemeText(this.client, logStepFmt, fmtObj),
                    { appendMultiLine: true },
                    { formatted: true }
                );
            }
        } else {
            //  the file name is the uploader's
            this.client.term.write(
                //  rendered as pipeWrite() renders it
                stripTerminalControls(
                    pipeToAnsi(fmtObj.stepIndicatorText, this.client.term)
                )
            );
        }
    }

    scanFiles(cb) {
        const self = this;

        const results = {
            newEntries: [],
            dupes: [],
            rejected: [], //  failed file scanning (#291); never persisted
        };

        self.client.log.debug('Scanning upload(s)', { paths: this.recvFilePaths });

        let currentFileNum = 0;

        async.eachSeries(
            this.recvFilePaths,
            (filePath, nextFilePath) => {
                currentFileNum += 1;

                self.scanStatus = {
                    indicatorPos: 0,
                };

                const scanOpts = {
                    areaTag: self.areaInfo.areaTag,
                    storageTag: self.areaInfo.storageTags[0],
                    hashTags: self.areaInfo.hashTags,
                    scanSource: FileScanner.ScanSources.Upload,
                    scanContext: { user: self.client.user },
                };

                function handleScanStep(stepInfo, nextScanStep) {
                    stepInfo.totalFileNum = self.recvFilePaths.length;
                    stepInfo.currentFileNum = currentFileNum;

                    self.updateScanStepInfoViews(stepInfo);
                    return nextScanStep(null);
                }

                self.client.log.debug('Scanning file', { filePath: filePath });

                scanFile(
                    filePath,
                    scanOpts,
                    handleScanStep,
                    (err, fileEntry, dupeEntries) => {
                        //
                        //  A rejected file is a result, like a dupe, not a
                        //  reason to abandon the rest of the batch.
                        //
                        if (FileScanner.isFileRejected(err)) {
                            results.rejected.push({
                                filePath,
                                fileName: paths.basename(filePath),
                                verdict: err.verdict,
                                ctx: err.scanContext,
                            });
                            return nextFilePath(null);
                        }

                        if (err) {
                            return nextFilePath(err);
                        }

                        //  new or dupe?
                        if (dupeEntries.length > 0) {
                            //  1:n dupes found
                            self.client.log.debug('Duplicate file(s) found', {
                                dupeEntries: dupeEntries,
                            });

                            //  a dupe of an entry hidden from them (#291) is
                            //  still a dupe, but is not named
                            results.dupes = results.dupes.concat(
                                maskHiddenDupes(
                                    self.client,
                                    dupeEntries,
                                    paths.basename(filePath)
                                )
                            );
                        } else {
                            //  new one
                            results.newEntries.push(fileEntry);
                        }

                        return nextFilePath(null);
                    }
                );
            },
            err => {
                //  even when a later file aborted the batch: rejected files
                //  are quarantined and reported either way
                self.disposeRejectedUploads(results.rejected, () => {
                    return cb(err, results);
                });
            }
        );
    }

    cleanupTempFiles() {
        //  this upload's receive directory, and nothing else
        if (this.uploadTempDir) {
            return this.uploadTempDir.release();
        }

        if (!this.tempRecvDirectory) {
            return;
        }

        if (UploadTempDir.wasReleased(this.client, this.tempRecvDirectory)) {
            //  e.g. the caller disconnected mid-transfer
            return Log.debug(
                { path: this.tempRecvDirectory },
                'Upload directory was already removed'
            );
        }

        Log.warn(
            { path: this.tempRecvDirectory },
            'Not removing an upload directory this upload did not create'
        );
    }

    moveAndPersistUploadsToDatabase(newEntries) {
        const self = this;

        let areaStorageDir;
        try {
            areaStorageDir = getAreaDefaultStorageDirectory(this.areaInfo);
        } catch (e) {
            //  e.g. an area without storageTags
            areaStorageDir = null;
        }

        if (!areaStorageDir) {
            self.client.log.error(
                { areaTag: _.get(this.areaInfo, 'areaTag') },
                'Cannot determine storage directory for area; upload discarded'
            );
            return self.cleanupTempFiles();
        }

        async.eachSeries(
            newEntries,
            (newEntry, nextEntry) => {
                const src = paths.join(self.tempRecvDirectory, newEntry.fileName);
                const dst = paths.join(areaStorageDir, newEntry.fileName);

                moveFileWithCollisionHandling(src, dst, (err, finalPath) => {
                    if (err) {
                        self.client.log.error('Failed moving physical upload file', {
                            error: err.message,
                            fileName: newEntry.fileName,
                            source: src,
                            dest: dst,
                        });
                        return nextEntry(null); //  still try next file
                    } else if (dst !== finalPath) {
                        //  name changed; adjust before persist
                        newEntry.fileName = paths.basename(finalPath);
                    }

                    self.client.log.debug('Moved upload to area', { path: finalPath });

                    //  persist to DB
                    newEntry.persist(err => {
                        if (err) {
                            self.client.log.error(
                                'Failed persisting upload to database',
                                { path: finalPath, error: err.message }
                            );
                        }

                        return nextEntry(null); //  still try next file
                    });
                });
            },
            () => {
                //
                //  Finally, we can remove any temp files that we may have created
                //
                self.cleanupTempFiles();
            }
        );
    }

    prepDetailsForUpload(scanResults, cb) {
        async.eachSeries(
            scanResults.newEntries,
            (newEntry, nextEntry) => {
                newEntry.meta.upload_by_username = this.client.user.username;
                newEntry.meta.upload_by_user_id = this.client.user.userId;

                this.displayFileDetailsPageForUploadEntry(newEntry, (err, newValues) => {
                    if (err) {
                        return nextEntry(err);
                    }

                    if (!newEntry.descIsAnsi) {
                        newEntry.desc = newValues.shortDesc.trimEnd();
                    }

                    if (newValues.estYear.length > 0) {
                        newEntry.meta.est_release_year = newValues.estYear;
                    }

                    if (newValues.tags.length > 0) {
                        newEntry.setHashTags(newValues.tags);
                    }

                    return nextEntry(err);
                });
            },
            err => {
                delete this.fileDetailsCurrentEntrySubmitCallback;
                return cb(err, scanResults);
            }
        );
    }

    //
    //  Rejected uploads leave the receive directory here: quarantined or
    //  deleted per fileBase.scanning.failAction. One operator notice covers
    //  the whole session. Never fails: a file that cannot be moved is still
    //  removed with the rest of the receive directory.
    //
    disposeRejectedUploads(rejected, cb) {
        if (0 === rejected.length) {
            return cb(null);
        }

        async.eachSeries(
            rejected,
            (rej, nextRej) => {
                FileScanner.applyFailAction(
                    rej.filePath,
                    rej.verdict,
                    rej.ctx,
                    (err, disposition) => {
                        if (err) {
                            this.client.log.warn(
                                { fileName: rej.fileName, error: err.message },
                                'Failed to quarantine or delete rejected upload'
                            );
                            //  never imported: only newEntries leave it
                            disposition = {
                                error: `${err.message}; removed with the upload's temporary directory`,
                            };
                        }
                        rej.disposition = disposition;
                        return nextRej(null);
                    }
                );
            },
            () => {
                return FileScanner.notifyOperators(
                    rejected,
                    {
                        source: FileScanner.ScanSources.Upload,
                        user: this.client.user,
                    },
                    cb
                );
            }
        );
    }

    //
    //  The uploader is told a file was refused and, in general terms, why --
    //  not the signature a scanner reported, unless the theme asks for it.
    //
    displayRejectedPage(rejected, cb) {
        const self = this;
        const config = this.menuConfig.config;

        const infoFormat = config.rejectedInfoFormat || '{fileName}: {reason}';
        const reasonFor = verdict => {
            if (FileScanner.Verdicts.Held === _.get(verdict, 'result')) {
                return config.rejectedHeldReason || 'could not be checked';
            }
            return config.rejectedInfectedReason || 'failed the upload check';
        };

        //  the name and a scanner's output come from outside: no pipe codes
        const clean = FileScanner.cleanDisplayText;
        const lines = rejected.map(rej =>
            stringFormat(infoFormat, {
                fileName: clean(rej.fileName) || '?',
                reason: reasonFor(rej.verdict),
                scanResult: _.get(rej, 'verdict.result', ''),
                signature: clean(_.get(rej, 'verdict.signature')) || '',
            })
        );

        async.waterfall(
            [
                function prepArtAndViewController(callback) {
                    self.prepViewControllerWithArt(
                        'rejected',
                        FormIds.rejected,
                        { clearScreen: true, trailingLF: false },
                        err => {
                            if (err) {
                                //  the art is optional, as for dupes
                                self.client.term.pipeWrite('|00|07Upload(s) rejected:\n');
                                return callback(null, null);
                            }

                            return callback(
                                null,
                                self.viewControllers.rejected.getView(
                                    MciViewIds.rejected.rejectedList
                                )
                            );
                        }
                    );
                },
                function populate(rejectedListView, callback) {
                    if (rejectedListView) {
                        rejectedListView.setItems(lines);
                        rejectedListView.redraw();
                    } else {
                        lines.forEach(line => {
                            self.client.term.pipeWrite(`${line}\n`);
                        });
                    }
                    return callback(null);
                },
                function pause(callback) {
                    return self.pausePrompt(
                        { row: self.client.term.termHeight },
                        callback
                    );
                },
            ],
            err => {
                return cb(err);
            }
        );
    }

    displayDupesPage(dupes, cb) {
        //
        //  If we have custom art to show, use it - else just dump basic info.
        //  Pause at the end in either case.
        //
        const self = this;

        async.waterfall(
            [
                function prepArtAndViewController(callback) {
                    self.prepViewControllerWithArt(
                        'dupes',
                        FormIds.dupes,
                        { clearScreen: true, trailingLF: false },
                        err => {
                            if (err) {
                                self.client.term.pipeWrite(
                                    '|00|07Duplicate upload(s) found:\n'
                                );
                                return callback(null, null);
                            }

                            const dupeListView = self.viewControllers.dupes.getView(
                                MciViewIds.dupes.dupeList
                            );
                            return callback(null, dupeListView);
                        }
                    );
                },
                function prepDupeObjects(dupeListView, callback) {
                    //  update dupe objects with additional info that can be used for formatString() and the like
                    async.each(
                        dupes,
                        (dupe, nextDupe) => {
                            if (dupe.hiddenDupe) {
                                dupe.areaName = dupe.areaDesc =
                                    self.menuConfig.config.hiddenDupeAreaName ||
                                    'this board';
                                return nextDupe(null);
                            }
                            FileEntry.loadBasicEntry(dupe.fileId, dupe, err => {
                                if (err) {
                                    return nextDupe(err);
                                }

                                const areaInfo = getFileAreaByTag(dupe.areaTag);
                                if (areaInfo) {
                                    dupe.areaName = areaInfo.name;
                                    dupe.areaDesc = areaInfo.desc;
                                }
                                return nextDupe(null);
                            });
                        },
                        err => {
                            return callback(err, dupeListView);
                        }
                    );
                },
                function populateDupeInfo(dupeListView, callback) {
                    const dupeInfoFormat =
                        self.menuConfig.config.dupeInfoFormat ||
                        '{fileName} @ {areaName}';

                    if (dupeListView) {
                        dupeListView.setItems(
                            dupes.map(dupe => stringFormat(dupeInfoFormat, dupe))
                        );
                        dupeListView.redraw();
                    } else {
                        //  file names may come from elsewhere
                        dupes.forEach(dupe => {
                            self.client.term.write(
                                `${stripTerminalControls(
                                    pipeToAnsi(
                                        stringFormat(dupeInfoFormat, dupe),
                                        self.client.term
                                    ),
                                    { singleLine: true }
                                )}\n`
                            );
                        });
                    }

                    return callback(null);
                },
                function pause(callback) {
                    return self.pausePrompt(
                        { row: self.client.term.termHeight },
                        callback
                    );
                },
            ],
            err => {
                return cb(err);
            }
        );
    }

    processUploadedFiles() {
        //
        //  For each file uploaded, we need to process & gather information
        //
        const self = this;

        async.waterfall(
            [
                function prepNonBlind(callback) {
                    if (self.isBlindUpload()) {
                        return callback(null);
                    }

                    //
                    //  For non-blind uploads, batch is not supported, we expect a single file
                    //  in |recvFilePaths|. If not, it's an error (we don't want to process the wrong thing)
                    //
                    if (self.recvFilePaths.length > 1) {
                        self.client.log.warn(
                            { recvFilePaths: self.recvFilePaths },
                            'Non-blind upload received 2:n files'
                        );
                        return callback(
                            Errors.UnexpectedState(
                                `Non-blind upload expected single file but got received ${self.recvFilePaths.length}`
                            )
                        );
                    }

                    return callback(null);
                },
                function scan(callback) {
                    return self.scanFiles(callback);
                },
                function pause(scanResults, callback) {
                    if (self.hasProcessingArt) {
                        self.client.term.rawWrite(
                            ansiGoto(self.client.term.termHeight, 1)
                        );
                    } else {
                        self.client.term.write('\n');
                    }

                    self.pausePrompt(() => {
                        return callback(null, scanResults);
                    });
                },
                function displayDupes(scanResults, callback) {
                    if (0 === scanResults.dupes.length) {
                        return callback(null, scanResults);
                    }

                    return self.displayDupesPage(scanResults.dupes, () => {
                        return callback(null, scanResults);
                    });
                },
                function displayRejected(scanResults, callback) {
                    if (0 === scanResults.rejected.length) {
                        return callback(null, scanResults);
                    }

                    return self.displayRejectedPage(scanResults.rejected, () => {
                        return callback(null, scanResults);
                    });
                },
                function prepDetails(scanResults, callback) {
                    return self.prepDetailsForUpload(scanResults, callback);
                },
                function startMovingAndPersistingToDatabase(scanResults, callback) {
                    //
                    //  *Start* the process of moving files from their current |tempRecvDirectory|
                    //  locations -> their final area destinations. Don't make the user wait
                    //  here as I/O can take quite a bit of time. Log any failures.
                    //
                    //  The moves remove the directory when they are done; leaving
                    //  this module no longer does.
                    //
                    self.movingUploads = true;
                    self.moveAndPersistUploadsToDatabase(scanResults.newEntries);
                    return callback(null, scanResults.newEntries);
                },
                function sendEvent(uploadedEntries, callback) {
                    Events.emit(Events.getSystemEvents().UserUpload, {
                        user: self.client.user,
                        files: uploadedEntries,
                    });
                    return callback(null);
                },
            ],
            err => {
                if (err) {
                    self.client.log.warn('File upload error encountered', {
                        error: err.message,
                    });
                    self.cleanupTempFiles(); //  normally called after moveAndPersistUploadsToDatabase() is completed.
                }

                return self.gotoUploadDoneMenu();
            }
        );
    }

    //  The name of the menu under this one: where the upload was started from
    menuBelow() {
        const below = _.invoke(this.client, 'menuStack.peekPrev');
        return _.isString(_.get(below, 'name')) ? below.name : undefined;
    }

    //
    //  Where the caller goes once the upload is done, or has failed: the
    //  menu's |uploadDoneMenu|, else the stock 'fileBaseMainMenu'. A board
    //  without that menu (its file base menu has another name) sends the
    //  caller back to the menu they started the upload from, with a warning,
    //  rather than ending their session.
    //
    gotoUploadDoneMenu(cb) {
        const doneMenu = this.menuConfig.config.uploadDoneMenu || 'fileBaseMainMenu';
        const fallbackMenu = this.uploadFromMenu;
        const fail = err => {
            if (cb) {
                return cb(err);
            }
            //  as the menu stack does without a callback: an ended session
            //  or a menu the caller may not enter goes nowhere; anything
            //  else ends the session
            if (this.client.clientEnded || ErrorCodes.AccessDenied === err.code) {
                return;
            }
            return this.client.defaultHandlerMissingMod()(err);
        };

        return this.gotoMenu(doneMenu, {}, err => {
            if (!err) {
                return cb ? cb(null) : undefined;
            }

            if (
                this.client.clientEnded ||
                !fallbackMenu ||
                fallbackMenu === doneMenu ||
                fallbackMenu === this.menuName
            ) {
                return fail(err);
            }

            this.client.log.warn(
                { uploadDoneMenu: doneMenu, fallbackMenu, error: err.message },
                'Upload done menu unavailable; returning to the menu the upload started from. Set "uploadDoneMenu" in the upload menu\'s config'
            );

            return this.gotoMenu(fallbackMenu, {}, fallbackErr => {
                if (fallbackErr) {
                    return fail(fallbackErr);
                }
                return cb ? cb(null) : undefined;
            });
        });
    }

    displayOptionsPage(cb) {
        const self = this;

        async.series(
            [
                function prepArtAndViewController(callback) {
                    return self.prepViewControllerWithArt(
                        'options',
                        FormIds.options,
                        { clearScreen: true, trailingLF: false },
                        callback
                    );
                },
                function validateMci(callback) {
                    return self.validateMCIByViewIds(
                        'options',
                        [
                            MciViewIds.options.area,
                            MciViewIds.options.uploadType,
                            MciViewIds.options.fileName,
                        ],
                        callback
                    );
                },
                function populateViews(callback) {
                    const areaSelectView = self.viewControllers.options.getView(
                        MciViewIds.options.area
                    );
                    areaSelectView.setItems(
                        self.availAreas.map(areaInfo => areaInfo.name)
                    );

                    const uploadTypeView = self.viewControllers.options.getView(
                        MciViewIds.options.uploadType
                    );
                    const fileNameView = self.viewControllers.options.getView(
                        MciViewIds.options.fileName
                    );

                    const blindFileNameText =
                        self.menuConfig.config.blindFileNameText ||
                        '(blind - filename ignored)';

                    uploadTypeView.on('index update', idx => {
                        self.uploadType = 0 === idx ? 'blind' : 'non-blind';

                        if (self.isBlindUpload()) {
                            fileNameView.setText(blindFileNameText);
                            fileNameView.acceptsFocus = false;
                        } else {
                            fileNameView.clearText();
                            fileNameView.acceptsFocus = true;
                        }
                    });

                    //  sanatize filename for display when leaving the view
                    self.viewControllers.options.on('leave', prevView => {
                        if (prevView.id === MciViewIds.options.fileName) {
                            fileNameView.setText(
                                safeRecvFileName(fileNameView.getData())
                            );
                        }
                    });

                    self.uploadType = 'blind';
                    uploadTypeView.setFocusItemIndex(0); //  default to blind
                    fileNameView.setText(blindFileNameText);
                    areaSelectView.redraw();

                    return callback(null);
                },
            ],
            err => {
                if (cb) {
                    return cb(err);
                }
            }
        );
    }

    displayProcessingPage(cb) {
        return this.prepViewControllerWithArt(
            'processing',
            FormIds.processing,
            { clearScreen: true, trailingLF: false },
            err => {
                //  note: this art is not required
                this.hasProcessingArt = !err;

                return cb(null);
            }
        );
    }

    fileEntryHasDetectedDesc(fileEntry) {
        return fileEntry.desc && fileEntry.desc.length > 0;
    }

    displayFileDetailsPageForUploadEntry(fileEntry, cb) {
        const self = this;

        async.waterfall(
            [
                function prepArtAndViewController(callback) {
                    return self.prepViewControllerWithArt(
                        'fileDetails',
                        FormIds.fileDetails,
                        { clearScreen: true, trailingLF: false },
                        err => {
                            return callback(err);
                        }
                    );
                },
                function validateMci(callback) {
                    return self.validateMCIByViewIds(
                        'fileDetails',
                        [
                            MciViewIds.fileDetails.desc,
                            MciViewIds.fileDetails.tags,
                            MciViewIds.fileDetails.estYear,
                        ],
                        callback
                    );
                },
                function populateViews(callback) {
                    const descView = self.viewControllers.fileDetails.getView(
                        MciViewIds.fileDetails.desc
                    );
                    const tagsView = self.viewControllers.fileDetails.getView(
                        MciViewIds.fileDetails.tags
                    );
                    const yearView = self.viewControllers.fileDetails.getView(
                        MciViewIds.fileDetails.estYear
                    );

                    self.updateCustomViewTextsWithFilter(
                        'fileDetails',
                        MciViewIds.fileDetails.customRangeStart,
                        fileEntry
                    );

                    tagsView.setText(
                        Array.from(fileEntry.hashTags).join(','),
                        undefined,
                        {
                            literal: true,
                        }
                    ); //  :TODO: optional 'hashTagsSep' like file list/browse
                    yearView.setText(fileEntry.meta.est_release_year || '');

                    if (isAnsi(fileEntry.desc)) {
                        fileEntry.descIsAnsi = true;

                        return descView.setAnsi(
                            fileEntry.desc,
                            {
                                prepped: false,
                                forceLineTerm: true,
                            },
                            () => {
                                return callback(
                                    null,
                                    descView,
                                    'preview',
                                    MciViewIds.fileDetails.tags
                                );
                            }
                        );
                    } else {
                        const hasDesc = self.fileEntryHasDetectedDesc(fileEntry);
                        descView.setText(
                            hasDesc
                                ? fileEntry.desc
                                : getDescFromFileName(fileEntry.fileName),
                            { scrollMode: 'top' } //  override scroll mode; we want to be @ top
                        );
                        return callback(
                            null,
                            descView,
                            'edit',
                            hasDesc
                                ? MciViewIds.fileDetails.tags
                                : MciViewIds.fileDetails.desc
                        );
                    }
                },
                function finalizeViews(descView, descViewMode, focusId, callback) {
                    descView.setPropertyValue('mode', descViewMode);
                    descView.acceptsFocus = 'preview' === descViewMode ? false : true;
                    self.viewControllers.fileDetails.switchFocus(focusId);
                    return callback(null);
                },
            ],
            err => {
                //
                //  we only call |cb| here if there is an error
                //  else, wait for the current from to be submit - then call -
                //  this way we'll move on to the next file entry when ready
                //
                if (err) {
                    return cb(err);
                }

                self.fileDetailsCurrentEntrySubmitCallback = cb; //  stash for moduleMethods.fileDetailsContinue
            }
        );
    }
};
