/* jslint node: true */
'use strict';

//  ENiGMA½
const { MenuModule, MenuLeftStop } = require('./menu_module.js');
const { ViewController, FormLifecycle } = require('./view_controller.js');
const ansi = require('./ansi_term.js');
const theme = require('./theme.js');
const nodelist = require('./ftn_nodelist.js');
const PipeCodes = require('./pipe_codes.js');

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
//    browser, e.g. listInfoFormat10: "page {page}, {network}".
//    The list holds one page of config.maxResults entries: nextPage and
//    prevPage turn it, nextNetwork goes from all networks to each one.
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

//  how many entries a page of the list holds; more are a page further on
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
        this.page = 0;
        this.network = null;

        this.menuMethods = {
            nextPage: (formData, extraArgs, cb) => this.turnPage(1, cb),
            prevPage: (formData, extraArgs, cb) => this.turnPage(-1, cb),
            nextNetwork: (formData, extraArgs, cb) => this.nextNetwork(cb),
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
        return 'list' === formName
            ? { 10: '{count}{more} nodes, page {page}, {network}' }
            : {};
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

        const found = this.find(text, 0);
        if (0 === found.entries.length) {
            return this.showSearchError(
                _.get(this, 'menuConfig.config.noMatchText', 'No node matches that'),
                cb
            );
        }

        this.searchText = text;
        this.page = 0;
        this.entries = found.entries;
        this.more = found.more;
        this.selected = 0;
        return this.displayList(true, cb);
    }

    //  The page after or before this one, of the list or of the search
    turnPage(by, cb) {
        const page = (this.page || 0) + by;
        if (page < 0 || (by > 0 && !this.more)) {
            return cb(null);
        }
        const found = this.find(this.searchText || null, page);
        if (0 === found.entries.length) {
            this.more = false;
            return cb(null);
        }
        this.page = page;
        this.entries = found.entries;
        this.more = found.more;
        this.selected = 0;
        return this.displayList(true, cb);
    }

    //  the networks that have a list, in the order they are gone through
    get networks() {
        try {
            return _.uniq(nodelist.getNodelistSources().map(s => s.network));
        } catch (err) {
            return [];
        }
    }

    //
    //  From all networks to the first, the next, and back to all. A menu
    //  that names its network (config.network) stays on it.
    //
    nextNetwork(cb) {
        const fixed = _.get(this, 'menuConfig.config.network');
        const networks = this.networks;
        if ((_.isString(fixed) && fixed.length > 0) || 0 === networks.length) {
            return cb(null);
        }
        const at = networks.indexOf(this.network);
        this.network = at + 1 < networks.length ? networks[at + 1] : null;
        this.page = 0;
        const found = this.find(this.searchText || null, 0);
        this.entries = found.entries;
        this.more = found.more;
        this.selected = found.entries.length > 0 ? 0 : -1;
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
        } else if (this.network) {
            options.network = this.network;
        }
        return options;
    }

    //
    //  { entries, more } for |page|: one more than is shown is asked for, to
    //  know. An entry of the list is the nodelist's entry with every text
    //  made safe to draw: a list item goes through itemFormat, where a
    //  system named "|20|14LOUD" would otherwise set its own colours. The
    //  entry as the nodelist has it is kept in |entry|.
    //
    find(text, page = 0) {
        const limit = this.maxResults;
        let rows;
        try {
            const options = Object.assign({}, this.searchOptions, {
                limit: limit + 1,
                offset: page * limit,
            });
            rows =
                null === text
                    ? nodelist.listNodes(options)
                    : nodelist.searchNodes(text, options);
        } catch (err) {
            this.client.log.warn({ error: err.message }, 'Nodelist lookup failed');
            rows = [];
        }
        return {
            entries: rows.slice(0, limit).map(row => {
                const entry = Object.assign({}, row, { internet: internetText(row) });
                const item = _.mapValues(entry, v =>
                    _.isString(v) ? PipeCodes.escape(v) : v
                );
                return Object.assign(item, { text: item.address, entry });
            }),
            more: rows.length > limit,
        };
    }

    loadAll() {
        const found = this.find(null, 0);
        this.searchText = '';
        this.page = 0;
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

    drawSelected(item) {
        const entry = item && item.entry;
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
            page: (this.page || 0) + 1,
            network:
                this.searchOptions.network ||
                _.get(this, 'menuConfig.config.allNetworksText', 'all networks'),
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
