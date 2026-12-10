/* jslint node: true */
'use strict';

//  ENiGMA½
const MenuModule = require('./menu_module.js').MenuModule;
const ViewController = require('./view_controller.js').ViewController;
const theme = require('./theme.js');
const sysValidate = require('./system_view_validate.js');
const UserProps = require('./user_property.js');
const { getISOTimestampString } = require('./database.js');
const EnigAssert = require('./enigma_assert');

//  deps
const async = require('async');
const _ = require('lodash');
const moment = require('moment');

exports.moduleInfo = {
    name: 'User Configuration',
    desc: 'Module for user configuration',
    author: 'NuSkooler',
};

const MciCodeIds = {
    RealName: 1,
    BirthDate: 2,
    Sex: 3,
    Loc: 4,
    Affils: 5,
    Email: 6,
    Web: 7,
    TermHeight: 8,
    Theme: 9,
    Password: 10,
    PassConfirm: 11,
    ThemeInfo: 20,
    ErrorMsg: 21,

    SaveCancel: 25,
};

//
//  The terminal height a save stores (#1169).
//
//  Boards keep their own copy of the menu after an upgrade, and older copies
//  mask this field to two digits, so a height of 100 or more comes back
//  truncated ("120" as "12"). Don't trust the form blindly:
//
//   * not a whole number of 10..999 rows: keep the current height
//   * 100+ rows currently, the field holds fewer digits than that, and the
//     submitted text fills the field and is a leading part of it ("12" of
//     "120" in a "##" field): that is the mask, not an edit; keep it. With
//     a "###" field (or when the field size isn't known and the text is
//     shorter than the current height) the user typed it, so it is stored.
//
//  The current height is the stored one, else this session's, else 25.
//  Anything else is the user's choice and is stored.
//
const TERM_HEIGHT_MIN = 10;
const TERM_HEIGHT_MAX = 999;
const TERM_HEIGHT_FALLBACK = 25;

function resolveTermHeight(submitted, stored, sessionHeight, fieldDigits) {
    const asHeight = v => {
        const text = String(v ?? '').trim();
        const n = /^\d{1,3}$/.test(text) ? parseInt(text, 10) : NaN;
        return n >= TERM_HEIGHT_MIN && n <= TERM_HEIGHT_MAX ? n : undefined;
    };

    const current = asHeight(stored) ?? asHeight(sessionHeight) ?? TERM_HEIGHT_FALLBACK;
    const wanted = asHeight(submitted);

    if (undefined === wanted) {
        return current;
    }

    const currentText = String(current);
    const wantedText = String(wanted);
    const fieldTruncates =
        Number.isInteger(fieldDigits) && fieldDigits > 0
            ? fieldDigits < currentText.length && wantedText.length === fieldDigits
            : wantedText.length < currentText.length;
    if (current >= 100 && fieldTruncates && currentText.startsWith(wantedText)) {
        return current;
    }

    return wanted;
}

exports.resolveTermHeight = resolveTermHeight;

exports.getModule = class UserConfigModule extends MenuModule {
    constructor(options) {
        super(options);

        const self = this;

        this.menuMethods = {
            //
            //  Validation support
            //
            validateEmailAvail: function (data, cb) {
                //
                //  If nothing changed, we know it's OK. A user may have no
                //  address stored at all (oputil, an import, a mod), so both
                //  sides are read as strings: undefined threw here, out of the
                //  validator, and dropped the connection.
                //
                const stored = self.client.user.properties[UserProps.EmailAddress];
                if (
                    String(stored || '').toLowerCase() ===
                    String(data || '').toLowerCase()
                ) {
                    return cb(null);
                }

                //  Otherwise we can use the standard system method
                return sysValidate.validateEmailAvail(data, cb);
            },

            validatePassword: function (data, cb) {
                //
                //  Blank is OK - this means we won't be changing it
                //
                if (!data || 0 === data.length) {
                    return cb(null);
                }

                //  Otherwise we can use the standard system method
                return sysValidate.validatePasswordSpec(data, cb);
            },

            validatePassConfirmMatch: function (data, cb) {
                var passwordView = self.getMenuView(MciCodeIds.Password);
                cb(
                    passwordView.getData() === data
                        ? null
                        : new Error('Passwords do not match')
                );
            },

            viewValidationListener: function (err, cb) {
                var errMsgView = self.getMenuView(MciCodeIds.ErrorMsg);
                var newFocusId;
                if (errMsgView) {
                    if (err) {
                        errMsgView.setText(err.friendlyText);

                        if (err.view.getId() === MciCodeIds.PassConfirm) {
                            newFocusId = MciCodeIds.Password;
                            var passwordView = self.getMenuView(MciCodeIds.Password);
                            passwordView.clearText();
                            err.view.clearText();
                        }
                    } else {
                        errMsgView.clearText();
                    }
                }

                return cb(err, newFocusId);
            },

            //
            //  Handlers
            //
            saveChanges: function (formData, extraArgs, cb) {
                EnigAssert(formData.value.password === formData.value.passwordConfirm);

                //  cache a copy of |formData| as changing a theme below can invalidate it
                formData = Object.assign({}, formData);

                const newProperties = {
                    [UserProps.RealName]: formData.value.realName || '',
                    [UserProps.Birthdate]: getISOTimestampString(
                        formData.value.birthdate || moment()
                    ),
                    [UserProps.Sex]: formData.value.sex || '',
                    [UserProps.Location]: formData.value.location || '',
                    [UserProps.Affiliations]: formData.value.affils || '',
                    [UserProps.EmailAddress]: formData.value.email || '',
                    [UserProps.WebAddress]: formData.value.web || '',
                    [UserProps.TermHeight]: String(
                        resolveTermHeight(
                            formData.value.termHeight,
                            self.client.user.properties[UserProps.TermHeight],
                            self.client.term.termHeight,
                            self.termHeightFieldDigits()
                        )
                    ),
                    [UserProps.ThemeId]:
                        self.availThemeInfo[formData.value.theme].themeId,
                };

                //  A saved theme for another terminal emulation survives a
                //  save that left the list on this session's theme (#593)
                const persistThemeId = theme.getThemeIdToPersist(
                    self.client,
                    newProperties[UserProps.ThemeId]
                );

                //  Runtime set theme
                theme.setClientTheme(self.client, newProperties.theme_id);

                if (undefined === persistThemeId) {
                    delete newProperties[UserProps.ThemeId];
                }

                //  persist all changes
                self.client.user.persistProperties(newProperties, err => {
                    if (err) {
                        self.client.log.warn(
                            { error: err.toString() },
                            'Failed persisting updated properties'
                        );
                        //  :TODO: warn end user!
                        return self.prevMenu(cb);
                    }

                    self.client.log.info(
                        `User "${self.client.user.username}" updated configuration`
                    );

                    //
                    //  New password if it's not empty
                    //
                    if (formData.value.password.length > 0) {
                        self.client.user.setNewAuthCredentials(
                            formData.value.password,
                            err => {
                                if (err) {
                                    self.client.log.error(
                                        { err: err },
                                        'Failed storing new authentication credentials'
                                    );
                                } else {
                                    self.client.log.info(
                                        `User "${self.client.user.username}" updated authentication credentials`
                                    );
                                }
                                return self.prevMenu(cb);
                            }
                        );
                    } else {
                        return self.prevMenu(cb);
                    }
                });
            },
        };
    }

    getMenuView(viewId) {
        return this.viewControllers.menu.getView(viewId);
    }

    //  digit slots in the term height field's mask, if it has one (#1169)
    termHeightFieldDigits() {
        const view = this.getMenuView(MciCodeIds.TermHeight);
        const mask = view && 'string' === typeof view.maskPattern ? view.maskPattern : '';
        const digits = mask.split('').filter(c => '#A@&'.includes(c)).length;
        return digits > 0 ? digits : undefined;
    }

    mciReady(mciData, cb) {
        super.mciReady(mciData, err => {
            if (err) {
                return cb(err);
            }

            const self = this;
            const vc = (self.viewControllers.menu = new ViewController({
                client: self.client,
            }));
            let currentThemeIdIndex = 0;

            async.series(
                [
                    function loadFromConfig(callback) {
                        vc.loadFromMenuConfig(
                            { callingMenu: self, mciMap: mciData.menu },
                            callback
                        );
                    },
                    function validateMci(callback) {
                        return self.validateMCIByViewIds(
                            'menu',
                            [MciCodeIds.SaveCancel],
                            callback
                        );
                    },
                    function prepareAvailableThemes(callback) {
                        //  only themes for this session's terminal emulation (#593)
                        self.availThemeInfo = _.sortBy(
                            theme.getSelectableThemes(self.client).map(entry => {
                                const theme = entry[1].get();
                                return {
                                    themeId: theme.info.themeId,
                                    name: theme.info.name,
                                    author: theme.info.author,
                                    desc: _.isString(theme.info.desc)
                                        ? theme.info.desc
                                        : '',
                                    group: _.isString(theme.info.group)
                                        ? theme.info.group
                                        : '',
                                };
                            }),
                            'name'
                        );

                        //
                        //  The saved theme; or, when that is for another
                        //  emulation and so not listed, the theme this session
                        //  was given in its place.
                        //
                        const selectThemeId = theme.getSessionThemeId(self.client);
                        currentThemeIdIndex = Math.max(
                            0,
                            self.availThemeInfo.findIndex(function cmp(ti) {
                                return ti.themeId === selectThemeId;
                            })
                        );

                        callback(null);
                    },
                    function populateViews(callback) {
                        const user = self.client.user;

                        self.setViewText(
                            'menu',
                            MciCodeIds.RealName,
                            user.realName(false) || ''
                        );
                        self.setViewText(
                            'menu',
                            MciCodeIds.BirthDate,
                            moment(user.properties[UserProps.Birthdate]).format(
                                'YYYYMMDD'
                            )
                        );
                        self.setViewText(
                            'menu',
                            MciCodeIds.Sex,
                            user.properties[UserProps.Sex]
                        );
                        self.setViewText(
                            'menu',
                            MciCodeIds.Loc,
                            user.properties[UserProps.Location]
                        );
                        self.setViewText(
                            'menu',
                            MciCodeIds.Affils,
                            user.properties[UserProps.Affiliations]
                        );
                        self.setViewText(
                            'menu',
                            MciCodeIds.Email,
                            user.properties[UserProps.EmailAddress]
                        );
                        self.setViewText(
                            'menu',
                            MciCodeIds.Web,
                            user.properties[UserProps.WebAddress]
                        );
                        self.setViewText(
                            'menu',
                            MciCodeIds.TermHeight,
                            //  a user created without one (oputil, an import,
                            //  a mod): this session's height, as signup
                            //  stores (#1145)
                            String(
                                user.properties[UserProps.TermHeight] ??
                                    self.client.term.termHeight
                            )
                        );

                        var themeView = self.getMenuView(MciCodeIds.Theme);
                        if (themeView) {
                            themeView.setItems(self.availThemeInfo.map(ti => ti.name));
                            themeView.setFocusItemIndex(currentThemeIdIndex);
                        }

                        var realNameView = self.getMenuView(MciCodeIds.RealName);
                        if (realNameView) {
                            realNameView.setFocus(true); //  :TODO: HACK! menu.hjson sets focus, but manual population above breaks this. Needs a real fix!
                        }

                        callback(null);
                    },
                ],
                function complete(err) {
                    if (err) {
                        self.client.log.warn(
                            { error: err.toString() },
                            'User configuration failed to init'
                        );
                        self.prevMenu();
                    } else {
                        cb(null);
                    }
                }
            );
        });
    }
};
