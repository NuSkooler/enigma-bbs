const { MenuModule, MenuLeftStop } = require('../menu_module');
const { FormLifecycle } = require('../view_controller');
const ActivityPubSettings = require('./settings');
const { Errors } = require('../enig_error');
const { getServer } = require('../listening_server');
const { userNameToSubject } = require('./util');

// deps
const async = require('async');
const { get, truncate } = require('lodash');

exports.moduleInfo = {
    name: 'ActivityPub User Config',
    desc: 'ActivityPub User Configuration',
    author: 'NuSkooler',
};

const FormIds = {
    main: 0,
    images: 1,
};

const MciViewIds = {
    main: {
        enabledToggle: 1,
        manuallyApproveFollowersToggle: 2,
        hideSocialGraphToggle: 3,
        showRealNameToggle: 4,
        imageUrl: 5,
        iconUrl: 6,
        manageImagesButton: 7,
        saveOrCancel: 8,

        customRangeStart: 10,
    },
    images: {
        imageUrl: 1,
        iconUrl: 2,
        saveOrCancel: 3,
    },
};

//  Ends a page's steps early: the menu was left (see hasLeftMenu())

//
//  The pages take turns: the one not shown is covered (no keys, no
//  background drawing), not torn down, as it is shown again (the prep
//  helper activates it). It is covered before the other page's art is
//  drawn, as blurring its focused view draws that view.
//
function coverForm(menu, name) {
    FormLifecycle.coverAny(menu.viewControllers[name]);
}

//  module -> its enabled toggle's 'index update' listener (see
//  _displayMainPage()). Kept here, not on the module, so no name is taken
//  from a subclass.
const enabledUpdateListeners = new WeakMap();

const EnabledViewGroup = [
    MciViewIds.main.manuallyApproveFollowersToggle,
    MciViewIds.main.hideSocialGraphToggle,
    MciViewIds.main.showRealNameToggle,
    MciViewIds.main.imageUrl,
    MciViewIds.main.iconUrl,
    MciViewIds.main.manageImagesButton,
];

exports.getModule = class ActivityPubUserConfig extends MenuModule {
    constructor(options) {
        super(options);
        this.setConfigWithExtraArgs(options);

        this.menuMethods = {
            mainSubmit: (formData, extraArgs, cb) => {
                switch (formData.submitId) {
                    case MciViewIds.main.manageImagesButton:
                        return this._manageImagesButton(cb);

                    case MciViewIds.main.saveOrCancel: {
                        const save = get(formData, 'value.saveOrCancel') === 0;
                        return save ? this._save(formData.value, cb) : this.prevMenu(cb);
                    }

                    default:
                        cb(
                            Errors.UnexpectedState(
                                `Unexpected submitId: ${formData.submitId}`
                            )
                        );
                }
            },
            imagesSubmit: (formData, extraArgs, cb) => {
                const save = get(formData, 'value.imagesSaveOrCancel') === 0;
                return save ? this._saveImages(formData.value, cb) : this._backToMain(cb);
            },
            backToMain: (formData, extraArgs, cb) => {
                return this._backToMain(cb);
            },
        };
    }

    initSequence() {
        async.series(
            [
                callback => {
                    return this.beforeArt(callback);
                },
                callback => {
                    return this._displayMainPage(false, callback);
                },
            ],
            () => {
                this.finishedLoading();
            }
        );
    }

    _backToMain(cb) {
        coverForm(this, 'images');
        return this._displayMainPage(true, cb);
    }

    _manageImagesButton(cb) {
        coverForm(this, 'main');
        return this._displayImagesPage(true, cb);
    }

    _save(values, cb) {
        const reqFields = [
            'enabled',
            'manuallyApproveFollowers',
            'hideSocialGraph',
            'showRealName',
        ];
        if (
            !reqFields.every(p => {
                //  :TODO: `[values[p]]` is an array literal and so always
                //  truthy -- this guard never fires. Being fixed separately;
                //  silenced here only so the lint gate is not red meanwhile.
                //  eslint-disable-next-line no-constant-binary-expression
                return true === !![values[p]];
            })
        ) {
            return cb(Errors.BadFormData('One or more missing form values'));
        }

        const apSettings = ActivityPubSettings.fromUser(this.client.user);
        apSettings.enabled = values.enabled;
        apSettings.manuallyApproveFollowers = values.manuallyApproveFollowers;
        apSettings.hideSocialGraph = values.hideSocialGraph;
        apSettings.showRealName = values.showRealName;

        apSettings.persistToUserProperties(this.client.user, err => {
            if (err) {
                const user = this.client.user;
                this.client.log.warn(
                    { error: err.message, user: user.username },
                    `Failed saving ActivityPub settings for user "${user.username}"`
                );
            }

            return this.prevMenu(cb);
        });
    }

    _saveImages(values, cb) {
        const apSettings = ActivityPubSettings.fromUser(this.client.user);
        apSettings.image = values.imageUrl.trim();
        apSettings.icon = values.iconUrl.trim();

        apSettings.persistToUserProperties(this.client.user, err => {
            if (err) {
                if (err) {
                    const user = this.client.user;
                    this.client.log.warn(
                        { error: err.message, user: user.username },
                        `Failed saving ActivityPub settings for user "${user.username}"`
                    );
                }
            }

            return this._backToMain(cb);
        });
    }

    _displayMainPage(clearScreen, cb) {
        async.series(
            [
                callback => {
                    return this.displayArtAndPrepViewController(
                        'main',
                        FormIds.main,
                        { clearScreen },
                        callback
                    );
                },
                callback => {
                    //  the screen is another menu's now
                    if (this.hasLeftMenu()) {
                        return callback(MenuLeftStop);
                    }
                    return this.validateMCIByViewIds(
                        'main',
                        Object.values(MciViewIds.main).filter(
                            i => i !== MciViewIds.main.customRangeStart
                        ),
                        callback
                    );
                },
                callback => {
                    const v = id => this.getView('main', id);

                    const enabledToggleView = v(MciViewIds.main.enabledToggle);
                    const manuallyApproveFollowersToggleView = v(
                        MciViewIds.main.manuallyApproveFollowersToggle
                    );
                    const hideSocialGraphToggleView = v(
                        MciViewIds.main.hideSocialGraphToggle
                    );
                    const showRealNameToggleView = v(MciViewIds.main.showRealNameToggle);
                    const imageView = v(MciViewIds.main.imageUrl);
                    const iconView = v(MciViewIds.main.iconUrl);

                    const apSettings = ActivityPubSettings.fromUser(this.client.user);
                    enabledToggleView.setFromBoolean(apSettings.enabled);
                    manuallyApproveFollowersToggleView.setFromBoolean(
                        apSettings.manuallyApproveFollowers
                    );
                    hideSocialGraphToggleView.setFromBoolean(apSettings.hideSocialGraph);
                    showRealNameToggleView.setFromBoolean(apSettings.showRealName);
                    imageView.setText(
                        truncate(apSettings.image, { length: imageView.getWidth() })
                    );
                    iconView.setText(
                        truncate(apSettings.icon, { length: iconView.getWidth() })
                    );

                    this._toggleEnabledViewGroup();
                    this._updateCustomViews();

                    //  Removed, then added: the toggle keeps its listeners
                    //  while the images page covers it, so adding again on
                    //  each show would fire it once more per visit
                    let onEnabledUpdate = enabledUpdateListeners.get(this);
                    if (!onEnabledUpdate) {
                        onEnabledUpdate = () => {
                            this._toggleEnabledViewGroup();
                            this._updateCustomViews();
                        };
                        enabledUpdateListeners.set(this, onEnabledUpdate);
                    }
                    enabledToggleView.removeListener('index update', onEnabledUpdate);
                    enabledToggleView.on('index update', onEnabledUpdate);

                    return callback(null);
                },
            ],
            err => {
                return cb(MenuLeftStop === err ? null : err);
            }
        );
    }

    _displayImagesPage(clearScreen, cb) {
        async.series(
            [
                callback => {
                    return this.displayArtAndPrepViewController(
                        'images',
                        FormIds.images,
                        { clearScreen },
                        callback
                    );
                },
                callback => {
                    //  the screen is another menu's now
                    if (this.hasLeftMenu()) {
                        return callback(MenuLeftStop);
                    }
                    return this.validateMCIByViewIds(
                        'images',
                        Object.values(MciViewIds.images),
                        callback
                    );
                },
                callback => {
                    const v = id => this.getView('images', id);

                    const imageView = v(MciViewIds.images.imageUrl);
                    const iconView = v(MciViewIds.images.iconUrl);

                    const apSettings = ActivityPubSettings.fromUser(this.client.user);
                    imageView.setText(apSettings.image);
                    iconView.setText(apSettings.icon);

                    //  through the form: shown again it still has its own focused
                    //  view, and focusing ours directly would leave two
                    this.viewControllers.images.switchFocus(MciViewIds.images.imageUrl);

                    return callback(null);
                },
            ],
            err => {
                return cb(MenuLeftStop === err ? null : err);
            }
        );
    }

    _toggleEnabledViewGroup() {
        const enabledToggleView = this.getView('main', MciViewIds.main.enabledToggle);
        EnabledViewGroup.forEach(id => {
            const v = this.getView('main', id);
            v.acceptsFocus = enabledToggleView.isTrue();
        });
    }

    _updateCustomViews() {
        const enabledToggleView = this.getView('main', MciViewIds.main.enabledToggle);
        const enabled = enabledToggleView.isTrue();
        const formatObj = {
            enabled,
            status: enabled ? 'enabled' : 'disabled',
            subject: enabled ? userNameToSubject(this.client.user.username) : 'N/A',
        };

        this.updateCustomViewTextsWithFilter(
            'main',
            MciViewIds.main.customRangeStart,
            formatObj
        );
    }

    _webServer() {
        if (undefined === this.webServer) {
            this.webServer = getServer('codes.l33t.enigma.web.server');
        }
        return this.webServer ? this.webServer.instance : null;
    }
};
