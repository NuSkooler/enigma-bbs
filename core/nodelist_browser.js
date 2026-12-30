/* jslint node: true */
'use strict';

//  ENiGMA½
const { MenuModule, MenuLeftStop } = require('./menu_module.js');
const { ViewController, FormLifecycle } = require('./view_controller.js');
const ansi = require('./ansi_term.js');
const theme = require('./theme.js');
const nodelist = require('./ftn_nodelist.js');

//  deps
const async = require('async');
const _ = require('lodash');

//
//  A browser for the FTN nodelists compiled from the file areas
//  (core/ftn_nodelist.js): a list of nodes with the selected one's entry
//  beside it, and a search by address or by words of the sysop, the system
//  or the place.
//
//  Two screens that take turns, as in the BBS list:
//
//  * the list (config.art.list, form 0): VM1 is the list; TL2..TL9 show the
//    selected entry (system, sysop, address, network, location, Internet
//    host, flags, kind); custom views from 10 up are given the state of the
//    browser, e.g. listInfoFormat10: "{count} of {total}".
//  * the search (config.art.search, form 1): ET1 is the text, TL2 says what
//    went wrong.
//
//  Informational only: it reads what was compiled and sends nothing.
//
exports.moduleInfo = {
    name: 'Nodelist Browser',
    desc: 'Browse and search the FTN nodelists',
    author: 'Guido Giorgi',
};

const FormIds = {
    List: 0,
    Search: 1,
};

const MciViewIds = {
    list: {
        Nodes: 1,
        System: 2,
        Sysop: 3,
        Address: 4,
        Network: 5,
        Location: 6,
        Internet: 7,
        Flags: 8,
        Kind: 9,

        customRangeStart: 10,
    },
    search: {
        Text: 1,
        Error: 2,
    },
};

//  how many entries a list holds at most; a search that finds more says so
const MAX_RESULTS_DEFAULT = 200;
const MAX_RESULTS_LIMIT = 500;

//  module -> its list's 'index update' listener, so that none is added twice
const indexUpdateListeners = new WeakMap();

function coverForm(menu, name) {
    FormLifecycle.coverAny(menu.viewControllers[name]);
}

//  "host:port" for BinkP, or what else the flags say about reaching a node
function internetText(entry) {
    const info = nodelist.getInternetInfo(entry);
    if (info.host) {
        return info.binkp && '24554' !== info.binkp
            ? `${info.host}:${info.binkp}`
            : info.host;
    }
    if (info.binkp) {
        return `binkp ${info.binkp}`;
    }
    return info.telnet ? `telnet ${info.telnet}` : '';
}

exports.getModule = class NodelistBrowserModule extends MenuModule {
    constructor(options) {
        super(options);

        this.entries = [];
        this.selected = -1;
        this.searchText = '';
        this.more = false;

        this.menuMethods = {
            newSearch: (formData, extraArgs, cb) => this.displaySearch(cb),
            search: (formData, extraArgs, cb) =>
                this.search(_.get(formData, 'value.searchText'), cb),
            cancelSearch: (formData, extraArgs, cb) => this.displayList(true, cb),
            showAll: (formData, extraArgs, cb) => {
                this.loadAll();
                return this.displayList(true, cb);
            },
        };
    }

    //  what the custom views of the list say when the menu sets no format
    getDefaultCustomInfoFormats(formName) {
        return 'list' === formName ? { 10: '{count}{more} nodes' } : {};
    }

    //
    //  The list becomes what |text| finds. A search that finds nothing
    //  leaves the list as it was and says so on the search screen.
    //
    search(text, cb) {
        text = String(text || '').trim();
        if (0 === text.length) {
            return this.showSearchError(
                _.get(
                    this,
                    'menuConfig.config.emptySearchText',
                    'Type an address or a name'
                ),
                cb
            );
        }

        const found = this.find(text);
        if (0 === found.entries.length) {
            return this.showSearchError(
                _.get(this, 'menuConfig.config.noMatchText', 'No node matches that'),
                cb
            );
        }

        this.searchText = text;
        this.entries = found.entries;
        this.more = found.more;
        this.selected = 0;
        return this.displayList(true, cb);
    }

    get maxResults() {
        const max = parseInt(_.get(this, 'menuConfig.config.maxResults'), 10);
        return Math.min(max > 0 ? max : MAX_RESULTS_DEFAULT, MAX_RESULTS_LIMIT);
    }

    get searchOptions() {
        const config = _.get(this, 'menuConfig.config', {});
        const options = { nodesOnly: false !== config.nodesOnly };
        if (_.isString(config.network) && config.network.length > 0) {
            options.network = config.network;
        }
        return options;
    }

    //  { entries, more }: one more than is shown is asked for, to know
    find(text) {
        const limit = this.maxResults;
        let rows;
        try {
            const options = Object.assign({}, this.searchOptions, { limit: limit + 1 });
            rows =
                null === text
                    ? nodelist.listNodes(options)
                    : nodelist.searchNodes(text, options);
        } catch (err) {
            this.client.log.warn({ error: err.message }, 'Nodelist lookup failed');
            rows = [];
        }
        return {
            entries: rows.slice(0, limit).map(entry =>
                Object.assign({}, entry, {
                    text: entry.address,
                    internet: internetText(entry),
                })
            ),
            more: rows.length > limit,
        };
    }

    loadAll() {
        const found = this.find(null);
        this.searchText = '';
        this.entries = found.entries;
        this.more = found.more;
        this.selected = found.entries.length > 0 ? 0 : -1;
    }

    initSequence() {
        async.series(
            [
                callback => this.beforeArt(callback),
                callback => {
                    this.loadAll();
                    return this.displayList(false, callback);
                },
            ],
            err => {
                if (err) {
                    this.client.log.warn(
                        { error: err.message },
                        'Error showing the nodelist browser'
                    );
                }
                this.finishedLoading();
            }
        );
    }

    drawSelected(entry) {
        const fields = {
            System: 'name',
            Sysop: 'sysop',
            Address: 'address',
            Network: 'network',
            Location: 'location',
            Internet: 'internet',
            Flags: 'flags',
            Kind: 'kind',
        };
        Object.entries(fields).forEach(([mciName, field]) => {
            //  what a nodelist says is a stranger's text: shown as it is
            this.setViewText(
                'list',
                MciViewIds.list[mciName],
                entry ? String(entry[field] || '') : '',
                false,
                { literal: true }
            );
        });

        this.updateCustomViewTextsWithFilter('list', MciViewIds.list.customRangeStart, {
            searchText: this.searchText,
            count: this.entries.length,
            selected: this.selected >= 0 ? this.selected + 1 : 0,
            more: this.more ? '+' : '',
            list: entry ? entry.list : '',
        });
    }

    displayList(clearScreen, cb) {
        const self = this;

        async.waterfall(
            [
                function clearAndDisplayArt(callback) {
                    coverForm(self, 'search');
                    if (clearScreen) {
                        self.client.term.rawWrite(ansi.resetScreen());
                    }
                    theme.displayThemedAsset(
                        self.menuConfig.config.art.list,
                        self.client,
                        { font: self.menuConfig.font, trailingLF: false },
                        (err, artData) => callback(err, artData)
                    );
                },
                function initOrRedrawViewController(artData, callback) {
                    //  the screen is another menu's now
                    if (self.hasLeftMenu()) {
                        return callback(MenuLeftStop);
                    }
                    if (self.viewControllers.list === undefined) {
                        const vc = self.addViewController(
                            'list',
                            new ViewController({
                                client: self.client,
                                formId: FormIds.List,
                            })
                        );

                        return vc.loadFromMenuConfig(
                            {
                                callingMenu: self,
                                mciMap: artData.mciMap,
                                formId: FormIds.List,
                            },
                            err => {
                                if (err) {
                                    return callback(err);
                                }
                                return self.validateMCIByViewIds(
                                    'list',
                                    [MciViewIds.list.Nodes],
                                    callback
                                );
                            }
                        );
                    }

                    self.viewControllers.list.setFocus(true);
                    return callback(null);
                },
                function showEntries(callback) {
                    const nodesView = self.viewControllers.list.getView(
                        MciViewIds.list.Nodes
                    );

                    let onIndexUpdate = indexUpdateListeners.get(self);
                    if (!onIndexUpdate) {
                        onIndexUpdate = index => {
                            self.selected = self.entries[index] ? index : -1;
                            self.drawSelected(self.entries[index]);
                        };
                        indexUpdateListeners.set(self, onIndexUpdate);
                    }
                    nodesView.removeListener('index update', onIndexUpdate);

                    nodesView.setItems(self.entries);
                    if (self.entries.length > 0) {
                        self.selected = Math.min(
                            Math.max(self.selected, 0),
                            self.entries.length - 1
                        );
                        nodesView.setFocusItemIndex(self.selected);
                    } else {
                        self.selected = -1;
                    }
                    nodesView.on('index update', onIndexUpdate);

                    self.viewControllers.list.redrawAll();
                    self.drawSelected(self.entries[self.selected]);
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

    displaySearch(cb) {
        const self = this;

        async.waterfall(
            [
                function clearAndDisplayArt(callback) {
                    coverForm(self, 'list');
                    self.client.term.rawWrite(ansi.resetScreen());
                    theme.displayThemedAsset(
                        self.menuConfig.config.art.search,
                        self.client,
                        { font: self.menuConfig.font },
                        (err, artData) => callback(err, artData)
                    );
                },
                function initOrRedrawViewController(artData, callback) {
                    //  the screen is another menu's now
                    if (self.hasLeftMenu()) {
                        return callback(MenuLeftStop);
                    }
                    if (self.viewControllers.search === undefined) {
                        const vc = self.addViewController(
                            'search',
                            new ViewController({
                                client: self.client,
                                formId: FormIds.Search,
                            })
                        );

                        return vc.loadFromMenuConfig(
                            {
                                callingMenu: self,
                                mciMap: artData.mciMap,
                                formId: FormIds.Search,
                            },
                            err => {
                                if (err) {
                                    return callback(err);
                                }
                                return self.validateMCIByViewIds(
                                    'search',
                                    [MciViewIds.search.Text],
                                    callback
                                );
                            }
                        );
                    }

                    self.setViewText('search', MciViewIds.search.Text, '');
                    self.setViewText('search', MciViewIds.search.Error, '');
                    self.viewControllers.search.setFocus(true);
                    self.viewControllers.search.redrawAll();
                    self.viewControllers.search.switchFocus(MciViewIds.search.Text);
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

    showSearchError(text, cb) {
        this.setViewText('search', MciViewIds.search.Error, text);
        const vc = this.viewControllers.search;
        if (vc) {
            vc.switchFocus(MciViewIds.search.Text);
        }
        return cb(null);
    }
};
