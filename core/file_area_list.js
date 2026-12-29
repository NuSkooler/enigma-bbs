/* jslint node: true */
'use strict';

//  ENiGMA½
const { MenuModule, MenuLeftStop, MenuFlags } = require('./menu_module.js');
const { FormLifecycle } = require('./view_controller.js');
const ansi = require('./ansi_term.js');
const FileEntry = require('./file_entry.js');
const stringFormat = require('./string_format.js');
const FileArea = require('./file_base_area.js');
const Errors = require('./enig_error.js').Errors;
const ErrNotEnabled = require('./enig_error.js').ErrorReasons.NotEnabled;
const ArchiveUtil = require('./archive_util.js');
const Config = require('./config.js').get;
const DownloadQueue = require('./download_queue.js');
const {
    visibleFilesFilter,
    filterHidden,
    hidesInfected,
    isEntryInfected,
} = require('./file_base_visibility.js');
const FileAreaWeb = require('./file_area_web.js');
const FileBaseFilters = require('./file_base_filter.js');
const { resolveMimeType, findFileTypeByExtension } = require('./mime_util.js');
const isAnsi = require('./string_util.js').isAnsi;
const controlCodesToAnsi = require('./color_codes.js').controlCodesToAnsi;

//  deps
const async = require('async');
const _ = require('lodash');
const moment = require('moment');
const paths = require('path');

exports.moduleInfo = {
    name: 'File Area List',
    desc: 'Lists contents of file an file area',
    author: 'NuSkooler',
};

const FormIds = {
    browse: 0,
    details: 1,
    detailsGeneral: 2,
    detailsNfo: 3,
    detailsFileList: 4,
};

const MciViewIds = {
    browse: {
        desc: 1,
        navMenu: 2,

        customRangeStart: 10, //  10+ = customs
    },
    details: {
        navMenu: 1,
        infoXyTop: 2, //  %XY starting position for info area
        infoXyBottom: 3,

        customRangeStart: 10, //  10+ = customs
    },
    detailsGeneral: {
        customRangeStart: 10, //    10+ = customs
    },
    detailsNfo: {
        nfo: 1,

        customRangeStart: 10, //  10+ = customs
    },
    detailsFileList: {
        fileList: 1,

        customRangeStart: 10, //  10+ = customs
    },
};

//  Ends a page's steps early: the menu was left (see hasLeftMenu())

//  module -> its details nav menu's 'index update' listener (see
//  displayDetailsPage()). Kept here, not on the module, so no name is
//  taken from a subclass.
const detailsNavListeners = new WeakMap();

//
//  The browse page, the details page and the details sections take turns
//  on screen. A form not shown is covered (no keys, no background drawing),
//  not torn down, as each is shown again (the prep helper activates it).
//  It is covered before what replaces it is drawn, as blurring its focused
//  view draws that view.
//
function coverForm(vc) {
    FormLifecycle.coverAny(vc);
}

exports.getModule = class FileAreaList extends MenuModule {
    constructor(options) {
        super(options);

        this.filterCriteria = _.get(options, 'extraArgs.filterCriteria');
        //  a list handed in (new scan, say) was made by someone else's rules;
        //  infected entries are hidden here too (#291)
        this.fileList = filterHidden(this.client, _.get(options, 'extraArgs.fileList'));
        this.lastFileNextExit = _.get(options, 'extraArgs.lastFileNextExit', true);

        if (this.fileList) {
            //  we'll need to adjust position as well!
            this.fileListPosition = 0;
        }

        this.dlQueue = new DownloadQueue(this.client);

        if (!this.filterCriteria) {
            this.filterCriteria = FileBaseFilters.getActiveFilter(this.client);
        }

        if (_.isString(this.filterCriteria)) {
            this.filterCriteria = JSON.parse(this.filterCriteria);
        }

        if (_.has(options, 'lastMenuResult.value')) {
            this.lastMenuResultValue = options.lastMenuResult.value;
        }

        this.menuMethods = {
            nextFile: (formData, extraArgs, cb) => {
                if (this.fileListPosition + 1 < this.fileList.length) {
                    this.fileListPosition += 1;

                    return this.displayBrowsePage(true, cb); //  true=clerarScreen
                }

                if (this.lastFileNextExit) {
                    return this.prevMenu(cb);
                }

                return cb(null);
            },
            prevFile: (formData, extraArgs, cb) => {
                if (this.fileListPosition > 0) {
                    --this.fileListPosition;

                    return this.displayBrowsePage(true, cb); //  true=clearScreen
                }

                return cb(null);
            },
            viewDetails: (formData, extraArgs, cb) => {
                coverForm(this.viewControllers.browse);
                return this.displayDetailsPage(cb);
            },
            detailsQuit: (formData, extraArgs, cb) => {
                //  the details page and every section under it
                ['detailsGeneral', 'detailsNfo', 'detailsFileList', 'details'].forEach(
                    n => coverForm(this.viewControllers[n])
                );

                return this.displayBrowsePage(true, cb); //  true=clearScreen
            },
            toggleQueue: (formData, extraArgs, cb) => {
                //  Refused when the user may browse the area but not download
                //  from it; updateQueueIndicator() reflects that back to them.
                this.dlQueue.toggle(this.currentFileEntry);
                this.updateQueueIndicator();
                return cb(null);
            },
            showWebDownloadLink: (formData, extraArgs, cb) => {
                return this.fetchAndDisplayWebDownloadLink(cb);
            },
            displayHelp: (formData, extraArgs, cb) => {
                return this.displayHelpPage(cb);
            },
            movementKeyPressed: (formData, extraArgs, cb) => {
                return this._handleMovementKeyPress(_.get(formData, 'key.name'), cb);
            },
        };
    }

    enter() {
        super.enter();
    }

    leave() {
        super.leave();
    }

    getSaveState() {
        return {
            fileList: this.fileList,
            fileListPosition: this.fileListPosition,
        };
    }

    restoreSavedState(savedState) {
        if (savedState) {
            this.fileList = savedState.fileList;
            this.fileListPosition = savedState.fileListPosition;
        }
    }

    updateFileEntryWithMenuResult(cb) {
        if (!this.lastMenuResultValue) {
            return cb(null);
        }

        if (_.isNumber(this.lastMenuResultValue.rating)) {
            const fileId = this.fileList[this.fileListPosition];
            FileEntry.persistUserRating(
                fileId,
                this.client.user.userId,
                this.lastMenuResultValue.rating,
                err => {
                    if (err) {
                        this.client.log.warn(
                            { error: err.message, fileId: fileId },
                            'Failed to persist file rating'
                        );
                    }
                    return cb(null);
                }
            );
        } else {
            return cb(null);
        }
    }

    initSequence() {
        const self = this;

        async.series(
            [
                function preInit(callback) {
                    return self.updateFileEntryWithMenuResult(callback);
                },
                function beforeArt(callback) {
                    return self.beforeArt(callback);
                },
                function display(callback) {
                    return self.displayBrowsePage(false, err => {
                        //  no results, or the load failed: unless the
                        //  caller has gone elsewhere meanwhile
                        if (err && !self.hasLeftMenu()) {
                            //  Remove fileBaseListEntries from history so that
                            //  dismissing the no-results screen returns to the
                            //  file menu, not back into this (empty) list.
                            //  Copy before mutating: menuConfig is shared theme state.
                            self.menuConfig.config.menuFlags = [
                                ...self.menuConfig.config.menuFlags,
                                MenuFlags.NoHistory,
                            ];
                            self.gotoMenu(
                                self.menuConfig.config.noResultsMenu ||
                                    'fileBaseListEntriesNoResults'
                            );
                            return callback(null);
                        }
                        return callback(null);
                    });
                },
            ],
            () => {
                self.finishedLoading();
            }
        );
    }

    populateCurrentEntryInfo(cb) {
        const config = this.menuConfig.config;
        const currEntry = this.currentFileEntry;

        const uploadTimestampFormat =
            config.uploadTimestampFormat ||
            this.client.currentTheme.helpers.getDateFormat('short');
        const area = FileArea.getFileAreaByTag(currEntry.areaTag);
        const hashTagsSep = config.hashTagsSep || ', ';
        const isQueuedIndicator = config.isQueuedIndicator || 'Y';
        const isNotQueuedIndicator = config.isNotQueuedIndicator || 'N';
        const noDownloadAccessIndicator = config.noDownloadAccessIndicator || '-';

        //  Flags an infected entry (#291) for those who still see them. Anyone
        //  else only meets one flagged after their list was made, and is not
        //  told why it cannot be queued.
        const infectedIndicator =
            isEntryInfected(currEntry) && !hidesInfected(this.client)
                ? config.infectedIndicator || 'INFECTED '
                : config.notInfectedIndicator || '';

        const entryInfo = (currEntry.entryInfo = {
            fileId: currEntry.fileId,
            areaTag: currEntry.areaTag,
            areaName: _.get(area, 'name') || 'N/A',
            areaDesc: _.get(area, 'desc') || 'N/A',
            fileSha256: currEntry.fileSha256,
            fileName: currEntry.fileName,
            desc: currEntry.desc || '',
            descLong: currEntry.descLong || '',
            userRating: currEntry.userRating,
            uploadTimestamp: moment(currEntry.uploadTimestamp).format(
                uploadTimestampFormat
            ),
            hashTags: Array.from(currEntry.hashTags).join(hashTagsSep),
            isQueued: this._queueIndicatorFor(
                currEntry,
                isQueuedIndicator,
                isNotQueuedIndicator,
                noDownloadAccessIndicator
            ),
            webDlLink: '', //  :TODO: fetch web any existing web d/l link
            webDlExpire: '', //  :TODO: fetch web d/l link expire time
            infectedIndicator,
        });

        //
        //  We need the entry object to contain meta keys even if they are empty as
        //  consumers may very likely attempt to use them
        //
        const metaValues = FileEntry.WellKnownMetaValues;
        metaValues.forEach(name => {
            const value =
                currEntry.meta[name] !== undefined ? currEntry.meta[name] : 'N/A';
            entryInfo[_.camelCase(name)] = value;
        });

        if (entryInfo.archiveType) {
            const mimeType = resolveMimeType(entryInfo.archiveType);
            let desc;
            if (mimeType) {
                let fileType = _.get(Config(), ['fileTypes', mimeType]);

                if (Array.isArray(fileType)) {
                    //  further refine by extention
                    fileType = findFileTypeByExtension(
                        fileType,
                        paths.extname(currEntry.fileName)
                    );
                }
                desc = fileType && fileType.desc;
            }
            entryInfo.archiveTypeDesc = desc || mimeType || entryInfo.archiveType;
        } else {
            entryInfo.archiveTypeDesc = 'N/A';
        }

        entryInfo.uploadByUsername = entryInfo.uploadByUserName =
            entryInfo.uploadByUsername || 'N/A'; //  may be imported
        entryInfo.hashTags = entryInfo.hashTags || '(none)';

        //  create a rating string, e.g. "**---"
        const userRatingTicked = config.userRatingTicked || '*';
        const userRatingUnticked = config.userRatingUnticked || '';
        entryInfo.userRating = ~~Math.round(entryInfo.userRating) || 0; //  be safe!
        entryInfo.userRatingString = userRatingTicked.repeat(entryInfo.userRating);
        if (entryInfo.userRating < 5) {
            entryInfo.userRatingString += userRatingUnticked.repeat(
                5 - entryInfo.userRating
            );
        }

        FileAreaWeb.getExistingTempDownloadServeItem(
            this.client,
            this.currentFileEntry,
            (err, serveItem) => {
                if (err) {
                    entryInfo.webDlExpire = '';
                    if (ErrNotEnabled === err.reasonCode) {
                        entryInfo.webDlExpire =
                            config.webDlLinkNoWebserver || 'Web server is not enabled';
                    } else {
                        entryInfo.webDlLink =
                            config.webDlLinkNeedsGenerated || 'Not yet generated';
                    }
                } else {
                    const webDlExpireTimeFormat =
                        config.webDlExpireTimeFormat ||
                        this.client.currentTheme.helpers.getDateTimeFormat('short');

                    entryInfo.webDlLink = this.client.terminalSupports('osc8_hyperlink')
                        ? ansi.osc8Hyperlink(serveItem.url, serveItem.url)
                        : serveItem.url;
                    entryInfo.webDlExpire = moment(serveItem.expireTimestamp).format(
                        webDlExpireTimeFormat
                    );
                }

                return cb(null);
            }
        );
    }

    populateCustomLabels(category, startId) {
        return this.updateCustomViewTextsWithFilter(
            category,
            startId,
            this.currentFileEntry.entryInfo
        );
    }

    displayArtDataPrepCallback(name, artData) {
        if (name === 'details') {
            try {
                this.detailsInfoArea = {
                    top: artData.mciMap.XY2.position,
                    bottom: artData.mciMap.XY3.position,
                };
            } catch (e) {
                throw Errors.DoesNotExist(
                    'File listing details %XY2 and/or %XY3 MCI position indicators!'
                );
            }
        }
    }

    displayBrowsePage(clearScreen, cb) {
        const self = this;

        async.series(
            [
                function fetchEntryData(callback) {
                    //  An empty array is truthy, so a previous load that
                    //  errored (and left fileList=[]) would silently mask
                    //  the error here. Only skip when the list is already
                    //  populated.
                    if (Array.isArray(self.fileList) && self.fileList.length > 0) {
                        return callback(null);
                    }
                    return self.loadFileIds(false, callback); //  false=do not force
                },
                function checkEmptyResults(callback) {
                    if (0 === self.fileList.length) {
                        return callback(
                            Errors.General('No results for criteria', 'NORESULTS')
                        );
                    }
                    return callback(null);
                },
                function prepArtAndViewController(callback) {
                    //  left while the file list was loading
                    if (self.hasLeftMenu()) {
                        return callback(MenuLeftStop);
                    }
                    return self.displayArtAndPrepViewController(
                        'browse',
                        FormIds.browse,
                        {
                            clearScreen: clearScreen,
                            artDataPrep: self.displayArtDataPrepCallback.bind(self),
                        },
                        callback
                    );
                },
                function validateMci(callback) {
                    //  the screen is another menu's now
                    if (self.hasLeftMenu()) {
                        return callback(MenuLeftStop);
                    }
                    return self.validateMCIByViewIds(
                        'browse',
                        [MciViewIds.browse.navMenu],
                        callback
                    );
                },
                function loadCurrentFileInfo(callback) {
                    self.currentFileEntry = new FileEntry();

                    self.currentFileEntry.load(
                        self.fileList[self.fileListPosition],
                        err => {
                            if (err) {
                                return callback(err);
                            }
                            if (self.hasLeftMenu()) {
                                return callback(MenuLeftStop);
                            }

                            return self.populateCurrentEntryInfo(callback);
                        }
                    );
                },
                function populateDesc(callback) {
                    if (_.isString(self.currentFileEntry.desc)) {
                        const descView = self.viewControllers.browse.getView(
                            MciViewIds.browse.desc
                        );
                        if (!descView) {
                            //  no desc view in this theme; still must move on
                            return callback(null);
                        }

                        //
                        //  For descriptions we want to support as many color code systems
                        //  as we can for coverage of what is found in the while (e.g. Renegade
                        //  pipes, PCB @X##, etc.)
                        //
                        //  MLTEV doesn't support all of this, so convert. If we produced ANSI
                        //  esc sequences, we'll proceed with specialization, else just treat
                        //  it as text.
                        //
                        const desc = controlCodesToAnsi(self.currentFileEntry.desc);
                        if (
                            desc.length != self.currentFileEntry.desc.length ||
                            isAnsi(desc)
                        ) {
                            const opts = {
                                prepped: false,
                                forceLineTerm: true,
                            };

                            //
                            //  if SAUCE states a term width, honor it else we may see
                            //  display corruption
                            //
                            const sauceTermWidth = _.get(
                                self.currentFileEntry.meta,
                                'desc_sauce.Character.characterWidth'
                            );
                            if (_.isNumber(sauceTermWidth)) {
                                opts.termWidth = sauceTermWidth;
                            }

                            descView.setAnsi(desc, opts, () => {
                                return callback(null);
                            });
                        } else {
                            descView.setText(self.currentFileEntry.desc, undefined, {
                                literal: true,
                            });
                            return callback(null);
                        }
                    } else {
                        return callback(null);
                    }
                },
                function populateAdditionalViews(callback) {
                    if (self.hasLeftMenu()) {
                        return callback(MenuLeftStop);
                    }
                    self.updateQueueIndicator();
                    self.populateCustomLabels(
                        'browse',
                        MciViewIds.browse.customRangeStart
                    );
                    return callback(null);
                },
            ],
            err => {
                if (cb) {
                    return cb(MenuLeftStop === err ? null : err);
                }
            }
        );
    }

    displayDetailsPage(cb) {
        const self = this;

        async.series(
            [
                function prepArtAndViewController(callback) {
                    return self.displayArtAndPrepViewController(
                        'details',
                        FormIds.details,
                        {
                            clearScreen: true,
                            artDataPrep: self.displayArtDataPrepCallback.bind(self),
                        },
                        callback
                    );
                },
                function validateMci(callback) {
                    //  the screen is another menu's now
                    if (self.hasLeftMenu()) {
                        return callback(MenuLeftStop);
                    }
                    return self.validateMCIByViewIds(
                        'details',
                        [MciViewIds.details.navMenu],
                        callback
                    );
                },
                function populateViews(callback) {
                    self.populateCustomLabels(
                        'details',
                        MciViewIds.details.customRangeStart
                    );
                    return callback(null);
                },
                function prepSection(callback) {
                    return self.displayDetailsSection('general', false, callback);
                },
                function listenNavChanges(callback) {
                    //  left while the general section was loading
                    if (self.hasLeftMenu()) {
                        return callback(MenuLeftStop);
                    }
                    const navMenu = self.viewControllers.details.getView(
                        MciViewIds.details.navMenu
                    );
                    navMenu.setFocusItemIndex(0);

                    //  Removed, then added: the nav menu keeps its listeners
                    //  while the browse page covers it, so adding again on
                    //  each show would draw each section once more per visit
                    let onNavUpdate = detailsNavListeners.get(self);
                    if (!onNavUpdate) {
                        onNavUpdate = index => {
                            const sectionName = {
                                0: 'general',
                                1: 'nfo',
                                2: 'fileList',
                            }[index];

                            if (sectionName) {
                                self.displayDetailsSection(sectionName, true);
                            }
                        };
                        detailsNavListeners.set(self, onNavUpdate);
                    }
                    navMenu.removeListener('index update', onNavUpdate);
                    navMenu.on('index update', onNavUpdate);

                    return callback(null);
                },
            ],
            err => {
                return cb(MenuLeftStop === err ? null : err);
            }
        );
    }

    //  Shown over the browse form, which stays attached: a cover, so the
    //  dismissing key does not reach the form and nothing draws over it
    displayHelpPage(cb) {
        this.coverScreen(
            { restore: done => this.displayBrowsePage(true, done) },
            done => {
                this.displayAsset(
                    this.menuConfig.config.art.help,
                    { clearScreen: true },
                    () => {
                        this.client.waitForKeyPress(() => done(null));
                    }
                );
            },
            cb
        );
    }

    _handleMovementKeyPress(keyName, cb) {
        const descView = this.viewControllers.browse.getView(MciViewIds.browse.desc);
        if (!descView) {
            return cb(null);
        }

        switch (keyName) {
            case 'down arrow':
                descView.scrollDocumentUp();
                break;
            case 'up arrow':
                descView.scrollDocumentDown();
                break;
            case 'page up':
                descView.keyPressPageUp();
                break;
            case 'page down':
                descView.keyPressPageDown();
                break;
        }

        this.viewControllers.browse.switchFocus(MciViewIds.browse.navMenu);
        return cb(null);
    }

    fetchAndDisplayWebDownloadLink(cb) {
        const self = this;

        async.series(
            [
                function generateLinkIfNeeded(callback) {
                    if (self.currentFileEntry.webDlExpireTime < moment()) {
                        return callback(null);
                    }

                    const expireTime = moment().add(
                        Config().fileBase.web.expireMinutes,
                        'minutes'
                    );

                    FileAreaWeb.createAndServeTempDownload(
                        self.client,
                        self.currentFileEntry,
                        { expireTime: expireTime },
                        (err, url) => {
                            if (err) {
                                return callback(err);
                            }

                            self.currentFileEntry.webDlExpireTime = expireTime;

                            const webDlExpireTimeFormat =
                                self.menuConfig.config.webDlExpireTimeFormat ||
                                'YYYY-MMM-DD @ h:mm';

                            self.currentFileEntry.entryInfo.webDlLink =
                                self.client.terminalSupports('osc8_hyperlink')
                                    ? ansi.osc8Hyperlink(url, url)
                                    : url;
                            self.currentFileEntry.entryInfo.webDlExpire =
                                expireTime.format(webDlExpireTimeFormat);

                            return callback(null);
                        }
                    );
                },
                function updateActiveViews(callback) {
                    self.updateCustomViewTextsWithFilter(
                        'browse',
                        MciViewIds.browse.customRangeStart,
                        self.currentFileEntry.entryInfo,
                        { filter: ['{webDlLink}', '{webDlExpire}'] }
                    );
                    return callback(null);
                },
            ],
            err => {
                return cb(err);
            }
        );
    }

    //
    //  'read' lets a user browse an area; 'download' is what lets them take
    //  something out of it. Where the two differ, say so rather than letting
    //  the queue key look broken.
    //
    _queueIndicatorFor(entry, queued, notQueued, noAccess) {
        if (!this.dlQueue.canDownload(entry)) {
            return noAccess;
        }
        return this.dlQueue.isQueued(entry) ? queued : notQueued;
    }

    updateQueueIndicator() {
        const config = this.menuConfig.config;
        const isQueuedIndicator = config.isQueuedIndicator || 'Y';
        const isNotQueuedIndicator = config.isNotQueuedIndicator || 'N';
        const noDownloadAccessIndicator = config.noDownloadAccessIndicator || '-';

        this.currentFileEntry.entryInfo.isQueued = stringFormat(
            this._queueIndicatorFor(
                this.currentFileEntry,
                isQueuedIndicator,
                isNotQueuedIndicator,
                noDownloadAccessIndicator
            )
        );

        this.updateCustomViewTextsWithFilter(
            'browse',
            MciViewIds.browse.customRangeStart,
            this.currentFileEntry.entryInfo,
            { filter: ['{isQueued}'] }
        );
    }

    cacheArchiveEntries(cb) {
        //  check cache
        if (this.currentFileEntry.archiveEntries) {
            return cb(null, 'cache');
        }

        const areaInfo = FileArea.getFileAreaByTag(this.currentFileEntry.areaTag);
        if (!areaInfo) {
            return cb(Errors.Invalid('Invalid area tag'));
        }

        const filePath = this.currentFileEntry.filePath;
        const archiveUtil = ArchiveUtil.getInstance();

        archiveUtil.listEntries(
            filePath,
            this.currentFileEntry.entryInfo.archiveType,
            (err, entries) => {
                if (err) {
                    return cb(err);
                }

                //  assign and add standard "text" member for itemFormat
                this.currentFileEntry.archiveEntries = entries.map(e =>
                    Object.assign(e, { text: `${e.fileName} (${e.byteSize})` })
                );
                return cb(null, 're-cached');
            }
        );
    }

    setFileListNoListing(text) {
        const fileListView = this.viewControllers.detailsFileList.getView(
            MciViewIds.detailsFileList.fileList
        );
        if (fileListView) {
            fileListView.complexItems = false;
            fileListView.setItems([text]);
            fileListView.redraw();
        }
    }

    populateFileListing() {
        const fileListView = this.viewControllers.detailsFileList.getView(
            MciViewIds.detailsFileList.fileList
        );

        if (this.currentFileEntry.entryInfo.archiveType) {
            this.cacheArchiveEntries((err, cacheStatus) => {
                if (err) {
                    return this.setFileListNoListing('Failed to get file listing');
                }

                if ('re-cached' === cacheStatus) {
                    fileListView.setItems(this.currentFileEntry.archiveEntries);
                    fileListView.redraw();
                }
            });
        } else {
            const notAnArchiveFileName = stringFormat(
                this.menuConfig.config.notAnArchiveFormat || 'Not an archive',
                { fileName: this.currentFileEntry.fileName }
            );
            this.setFileListNoListing(notAnArchiveFileName);
        }
    }

    displayDetailsSection(sectionName, clearArea, cb) {
        const self = this;
        const name = `details${_.upperFirst(sectionName)}`;

        async.series(
            [
                function coverPrevious(callback) {
                    //  the section shown before; it is shown again later
                    coverForm(self.lastDetailsViewController);
                    return callback(null);
                },
                function prepArtAndViewController(callback) {
                    function gotoTopPos() {
                        self.client.term.rawWrite(
                            ansi.goto(self.detailsInfoArea.top[0], 1)
                        );
                    }

                    gotoTopPos();

                    if (clearArea) {
                        self.client.term.rawWrite(ansi.reset());

                        let pos = self.detailsInfoArea.top[0];
                        const bottom = self.detailsInfoArea.bottom[0];

                        while (pos++ <= bottom) {
                            self.client.term.rawWrite(ansi.eraseLine() + ansi.down());
                        }

                        gotoTopPos();
                    }

                    return self.displayArtAndPrepViewController(
                        name,
                        FormIds[name],
                        {
                            clearScreen: false,
                            noInput: true,
                            artDataPrep: self.displayArtDataPrepCallback.bind(self),
                            viewOffsets: {
                                col: 0,
                                row: self.detailsInfoArea.top[0] - 1,
                            },
                        },
                        callback
                    );
                },
                function populateViews(callback) {
                    self.lastDetailsViewController = self.viewControllers[name];
                    //  the screen is another menu's now
                    if (self.hasLeftMenu()) {
                        return callback(MenuLeftStop);
                    }

                    switch (sectionName) {
                        case 'nfo':
                            {
                                const nfoView = self.viewControllers.detailsNfo.getView(
                                    MciViewIds.detailsNfo.nfo
                                );
                                if (!nfoView) {
                                    return callback(null);
                                }

                                if (isAnsi(self.currentFileEntry.entryInfo.descLong)) {
                                    nfoView.setAnsi(
                                        self.currentFileEntry.entryInfo.descLong,
                                        {
                                            prepped: false,
                                            forceLineTerm: true,
                                        },
                                        () => {
                                            return callback(null);
                                        }
                                    );
                                } else {
                                    nfoView.setText(
                                        self.currentFileEntry.entryInfo.descLong,
                                        undefined,
                                        { literal: true }
                                    );
                                    return callback(null);
                                }
                            }
                            break;

                        case 'fileList':
                            self.populateFileListing();
                            return callback(null);

                        default:
                            return callback(null);
                    }
                },
                function setLabels(callback) {
                    self.populateCustomLabels(name, MciViewIds[name].customRangeStart);
                    return callback(null);
                },
            ],
            err => {
                if (cb) {
                    return cb(MenuLeftStop === err ? null : err);
                }
            }
        );
    }

    loadFileIds(force, cb) {
        if (force || this.fileList === undefined || this.fileListPosition === undefined) {
            this.fileListPosition = 0;

            const filterCriteria = Object.assign({}, this.filterCriteria);
            if (!filterCriteria.areaTag) {
                filterCriteria.areaTag = FileArea.getAvailableFileAreaTags(this.client);
            }

            FileEntry.findFiles(
                visibleFilesFilter(this.client, filterCriteria),
                (err, fileIds) => {
                    this.fileList = fileIds || [];
                    return cb(err);
                }
            );
        }
    }
};
