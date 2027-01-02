/* jslint node: true */
'use strict';

//  ENiGMA½
const { IssueCodes, makeIssue } = require('./issue.js');
const { canonicalNetworkName, validateOutboundConfig } = require('../bso_util.js');
const { suggestKey, keyDistance, UNRESOLVED_SPEC } = require('./validate.js');
const DefaultConfig = require('../config_default.js');

//  deps
const _ = require('lodash');

//
//  Cross-reference checks: names in one part of the configuration that have to
//  exist in another.
//
//  Type checking would not have caught a single one of the expensive
//  configuration bugs in this project's history. The couplings that actually
//  break are referential -- a file area naming a storage tag that was renamed,
//  a TIC area pointing at a file area that does not exist, an echo naming a
//  network that is spelled differently where it is defined. None of these
//  produce an error: the file quietly goes nowhere, the echo is quietly not
//  exported, and there is nothing in the log to say why.
//
//  core/bso_util.js exists in large part because of one of these.
//
//  Two details that would otherwise produce false positives, both taken from
//  the code that does the real lookups:
//
//    * Network names are matched case-insensitively -- canonicalNetworkName()
//      lowercases both sides -- so "AgoraNet" and "agoranet" are the same
//      network.
//    * Area and storage tags are matched exactly: getFileAreaByTag() and
//      friends index straight into the object.
//

const RefKind = {
    StorageTag: 'storage tag',
    FileArea: 'file area',
    Network: 'FTN network',
    Conference: 'message conference',
    MessageArea: 'message area',
    Theme: 'theme',
    Menu: 'menu',
    Prompt: 'prompt',
    Module: 'menu module',
    SystemMethod: 'system method',
    ViewValidator: 'validation method',
    ModuleMethod: 'method',
    MethodModule: 'method module',
};

//  theme.default and theme.preLogin take this instead of a theme id, and pick
//  one per user; see core/nua.js and core/servers/login/login_server_module.js
const RANDOM_THEME = '*';

//  Above this proportion dead, a theme is reported once as mismatched rather
//  than entry by entry; below it, each one is likely a typo worth naming.
const AGGREGATE_ABOVE = 0.5;
const AGGREGATE_MIN = 4;

function keysAt(config, path) {
    const value = _.get(config, path);
    return _.isPlainObject(value) ? Object.keys(value) : [];
}

function entriesAt(config, path) {
    const value = _.get(config, path);
    return _.isPlainObject(value) ? Object.entries(value) : [];
}

//  storageTags is documented as an array but a bare string is accepted; see
//  core/file_base_area.js:247-249
function asArray(value) {
    if (Array.isArray(value)) {
        return value;
    }
    return _.isString(value) ? [value] : [];
}

//
//  Keys ENiGMA ships itself -- sys_msg_attach, system_internal and friends.
//  Derived from the defaults rather than listed here, so a new internal area
//  cannot leave a stale list behind.
//
let shippedConfig;
function shippedKeysAt(refPath) {
    if (!shippedConfig) {
        shippedConfig = DefaultConfig();
    }
    return keysAt(shippedConfig, refPath);
}

//
//  What to offer someone who has mistyped a name. Their own entries are what
//  a near miss is almost certainly a miss *of*; the handful of built-ins are
//  noise, and nobody means to point a file echo at sys_temp_download.
//
//  They stay perfectly legal to reference -- the shipped areas reference them
//  themselves -- this only decides what we suggest. A board with none of its
//  own entries is better served by seeing the built-ins than an empty list.
//
function suggestableCandidates(candidates, refPath) {
    const shipped = shippedKeysAt(refPath);
    const own = (candidates || []).filter(key => !shipped.includes(key));
    return own.length ? own : candidates || [];
}

function unresolved(issues, { path, value, kind, refPath, candidates, hint }) {
    const suggestable = suggestableCandidates(candidates, refPath);
    const suggestion = suggestKey(value, suggestable);

    const detail = {
        value,
        refKind: kind,
        refPath,
        //  closest first: with forty file areas, the first ten in declaration
        //  order are arbitrary, and arbitrary is not help
        candidates: suggestable
            .slice()
            .sort((a, b) => keyDistance(value, a) - keyDistance(value, b)),
    };

    if (suggestion) {
        detail.suggestion = suggestion;
    }

    if (hint) {
        detail.hint = hint;
    }

    issues.push(makeIssue(IssueCodes.UnresolvedRef, path, detail));
}

//
//  File areas and storage tags are two separate namespaces that look alike,
//  live beside each other, and are routinely named after the same thing. Using
//  one where the other belongs is an easy mistake and a completely silent one,
//  so when the name *is* valid -- just in the wrong namespace -- say so, and
//  name the area that actually owns it. That is the answer, not a word list.
//
function crossNamespaceHint(config, kind, value) {
    if (RefKind.FileArea === kind) {
        if (!keysAt(config, 'fileBase.storageTags').includes(value)) {
            return undefined;
        }

        const owners = entriesAt(config, 'fileBase.areas')
            .filter(
                ([, area]) =>
                    _.isPlainObject(area) && asArray(area.storageTags).includes(value)
            )
            .map(([areaTag]) => areaTag);

        if (owners.length) {
            return `that is a storage tag; the file area using it is ${owners
                .map(o => `"${o}"`)
                .join(' or ')}`;
        }

        return 'that is a storage tag, not a file area';
    }

    if (RefKind.StorageTag === kind) {
        if (keysAt(config, 'fileBase.areas').includes(value)) {
            return 'that is a file area, not a storage tag';
        }
    }

    return undefined;
}

//  A name that is missing or not a string is a shape problem, which the type
//  walk already covers; saying so twice helps nobody.
function checkExact(issues, config, spec) {
    if (!_.isString(spec.value) || 0 === spec.value.length) {
        return;
    }
    //
    //  An "@environment:", "@file:" or "@reference:" spec that did not resolve
    //  is left in the configuration as its literal spec string, so it arrives
    //  here looking like a name that does not exist. It is a resolution
    //  problem, not a broken reference: the variable may simply not be set in
    //  whatever shell is doing the checking, and reporting it would flag a
    //  correct production configuration. validateConfig() already reports
    //  these under --check-env, which is where they belong.
    //
    if (UNRESOLVED_SPEC.test(spec.value)) {
        return;
    }
    if (spec.candidates.includes(spec.value)) {
        return;
    }

    unresolved(
        issues,
        Object.assign({ hint: crossNamespaceHint(config, spec.kind, spec.value) }, spec)
    );
}

function checkNetwork(issues, config, path, value) {
    if (!_.isString(value) || 0 === value.length) {
        return;
    }

    const networks = _.get(config, 'messageNetworks.ftn.networks');
    if (undefined !== canonicalNetworkName(networks, value)) {
        return;
    }

    unresolved(issues, {
        path,
        value,
        kind: RefKind.Network,
        refPath: 'messageNetworks.ftn.networks',
        candidates: keysAt(config, 'messageNetworks.ftn.networks'),
    });
}

//
//  fileBase.areas.<tag>.storageTags[] -> fileBase.storageTags
//
//  Left dangling, getAreaStorageDirectoryByTag() returns undefined and the
//  area's files are written relative to nothing in particular.
//
function checkFileAreaStorageTags(issues, config) {
    const storageTags = keysAt(config, 'fileBase.storageTags');

    entriesAt(config, 'fileBase.areas').forEach(([areaTag, area]) => {
        if (!_.isPlainObject(area)) {
            return;
        }

        asArray(area.storageTags).forEach((tag, i) => {
            checkExact(issues, config, {
                path: `fileBase.areas.${areaTag}.storageTags[${i}]`,
                value: tag,
                kind: RefKind.StorageTag,
                refPath: 'fileBase.storageTags',
                candidates: storageTags,
            });
        });
    });
}

//
//  scannerTossers.ftn_bso.ticAreas.<externalTag> -> file base and networks
//
//  The entry may be a bare string, which is shorthand for { areaTag: <it> };
//  see core/scanner_tossers/ftn_bso.js:2822-2830.
//
function checkTicAreas(issues, config) {
    const base = 'scannerTossers.ftn_bso.ticAreas';
    const fileAreas = keysAt(config, 'fileBase.areas');
    const storageTags = keysAt(config, 'fileBase.storageTags');

    entriesAt(config, base).forEach(([externalTag, entry]) => {
        const path = `${base}.${externalTag}`;

        if (_.isString(entry)) {
            return checkExact(issues, config, {
                path,
                value: entry,
                kind: RefKind.FileArea,
                refPath: 'fileBase.areas',
                candidates: fileAreas,
            });
        }

        if (!_.isPlainObject(entry)) {
            return;
        }

        checkExact(issues, config, {
            path: `${path}.areaTag`,
            value: entry.areaTag,
            kind: RefKind.FileArea,
            refPath: 'fileBase.areas',
            candidates: fileAreas,
        });

        checkExact(issues, config, {
            path: `${path}.storageTag`,
            value: entry.storageTag,
            kind: RefKind.StorageTag,
            refPath: 'fileBase.storageTags',
            candidates: storageTags,
        });

        checkNetwork(issues, config, `${path}.network`, entry.network);
    });
}

//
//  messageNetworks.ftn.areas.<localAreaTag>.network -> networks
//
//  isAreaConfigValid() requires this to be a string but never checks that it
//  names anything, so a misspelling means the echo is simply never exported.
//
function checkFtnAreaNetworks(issues, config) {
    entriesAt(config, 'messageNetworks.ftn.areas').forEach(([areaTag, area]) => {
        if (_.isPlainObject(area)) {
            checkNetwork(
                issues,
                config,
                `messageNetworks.ftn.areas.${areaTag}.network`,
                area.network
            );
        }
    });
}

//
//  scannerTossers.ftn_bso.netMail.routes.<pattern>.network -> networks
//
function checkNetMailRoutes(issues, config) {
    const base = 'scannerTossers.ftn_bso.netMail.routes';

    entriesAt(config, base).forEach(([pattern, route]) => {
        if (_.isPlainObject(route)) {
            checkNetwork(issues, config, `${base}.${pattern}.network`, route.network);
        }
    });
}

//
//  contentServers.nntp.publicMessageConferences: confTag -> [ areaTag, ... ]
//
//  Both halves matter: isConfAndAreaPubliclyExposed() simply returns false for
//  a name that does not match, so the group never appears for anonymous
//  readers and nothing says why.
//
function checkPublicMessageConferences(issues, config) {
    const base = 'contentServers.nntp.publicMessageConferences';
    const confTags = keysAt(config, 'messageConferences');

    entriesAt(config, base).forEach(([confTag, areaTags]) => {
        const path = `${base}.${confTag}`;

        if (!confTags.includes(confTag)) {
            return unresolved(issues, {
                path,
                value: confTag,
                kind: RefKind.Conference,
                refPath: 'messageConferences',
                candidates: confTags,
            });
        }

        const areas = keysAt(config, `messageConferences.${confTag}.areas`);

        asArray(areaTags).forEach((areaTag, i) => {
            checkExact(issues, config, {
                path: `${path}[${i}]`,
                value: areaTag,
                kind: RefKind.MessageArea,
                refPath: `messageConferences.${confTag}.areas`,
                candidates: areas,
            });
        });
    });
}

//
//  bso_util.js already knows about the outbound spool's own ambiguities;
//  translate rather than reimplement. Its codes do not all map onto the
//  general taxonomy, so the two that have no equivalent are passed through
//  under their own names.
//
function checkOutboundConfig(issues, config) {
    const networks = _.get(config, 'messageNetworks.ftn.networks');
    const defaultNetwork = _.get(config, 'scannerTossers.ftn_bso.defaultNetwork');

    validateOutboundConfig(networks, defaultNetwork).forEach(issue => {
        switch (issue.code) {
            case 'unknownDefaultNetwork':
                unresolved(issues, {
                    path: 'scannerTossers.ftn_bso.defaultNetwork',
                    value: issue.defaultNetwork,
                    kind: RefKind.Network,
                    refPath: 'messageNetworks.ftn.networks',
                    candidates: Object.keys(networks || {}),
                });
                break;

            case 'unresolvableZone':
                issues.push(
                    makeIssue(
                        IssueCodes.UnresolvedRef,
                        `messageNetworks.ftn.networks.${issue.network}`,
                        {
                            value: issue.network,
                            refKind: RefKind.Network,
                            refPath: 'defaultZone or a parsable localAddress',
                            candidates: [],
                        }
                    )
                );
                break;

            case 'reservedNetworkName':
                issues.push(
                    makeIssue(
                        IssueCodes.InvalidEnum,
                        `messageNetworks.ftn.networks.${issue.network}`,
                        {
                            value: issue.network,
                            allowed: ['any name other than "outbound"'],
                        }
                    )
                );
                break;
        }
    });
}

//
//  Config-internal references only: everything here is answerable from the
//  merged configuration alone. Names that depend on the filesystem or on
//  menu.hjson -- theme.default, loginServers.*.firstMenu -- load after the
//  configuration does and are checked separately.
//
function validateReferences(mergedConfig) {
    const issues = [];

    if (!_.isPlainObject(mergedConfig)) {
        return issues;
    }

    checkFileAreaStorageTags(issues, mergedConfig);
    checkTicAreas(issues, mergedConfig);
    checkFtnAreaNetworks(issues, mergedConfig);
    checkNetMailRoutes(issues, mergedConfig);
    checkPublicMessageConferences(issues, mergedConfig);
    checkOutboundConfig(issues, mergedConfig);

    return issues;
}

//
//  ── Deferred references ─────────────────────────────────────────────────
//
//  Two couplings that cannot be checked from the configuration alone: a theme
//  id names a directory under paths.themes, and a first menu names an entry in
//  menu.hjson. Neither exists yet when config.hjson loads -- ThemeManager runs
//  well after it -- so these are a second pass.
//
//  Both fail open. |themeIds| or |menuNames| being undefined means the caller
//  could not gather that set reliably, and an unknown candidate list is a
//  reason to say nothing rather than to report everything as missing.
//

function checkThemeReferences(issues, config, themeIds) {
    if (!Array.isArray(themeIds) || 0 === themeIds.length) {
        return;
    }

    //  and the per emulation overrides of both (#593)
    const paths = ['theme.default', 'theme.preLogin'];
    keysAt(config, 'theme.emulations').forEach(emulation => {
        paths.push(
            `theme.emulations.${emulation}.default`,
            `theme.emulations.${emulation}.preLogin`
        );
    });

    paths.forEach(path => {
        const value = _.get(config, path);
        if (RANDOM_THEME === value) {
            return;
        }

        checkExact(issues, config, {
            path,
            value,
            kind: RefKind.Theme,
            //  the config knob that says where to look, not the directory
            //  itself: it is the thing an operator would change
            refPath: 'paths.themes',
            candidates: themeIds,
        });
    });
}

function checkFirstMenus(issues, config, menuNames) {
    if (!Array.isArray(menuNames) || 0 === menuNames.length) {
        return;
    }

    //
    //  Walked rather than listed, so a login server a mod adds is covered
    //  without this having to know about it.
    //
    const servers = _.get(config, 'loginServers');
    if (!_.isPlainObject(servers)) {
        return;
    }

    Object.entries(servers).forEach(([serverName, server]) => {
        if (!_.isPlainObject(server)) {
            return;
        }

        //
        //  Only a server that will actually run. A board with SSH switched
        //  off still carries the defaulted firstMenu of "sshConnected", and
        //  a custom menu.hjson has no reason to define a menu for a server
        //  nobody can reach -- reporting that would be a false alarm on a
        //  perfectly good configuration.
        //
        //  "false === enabled" rather than "true !== enabled", matching how a
        //  login server module is skipped in core/module_util.js: an absent
        //  key means enabled.
        //
        if (false === server.enabled) {
            return;
        }

        ['firstMenu', 'firstMenuNewUser'].forEach(key => {
            checkExact(issues, config, {
                path: `loginServers.${serverName}.${key}`,
                value: server[key],
                kind: RefKind.Menu,
                refPath: 'general.menuFile',
                candidates: menuNames,
            });
        });

        //  Named extra listeners (loginServers.telnet.listeners) may each
        //  name their own first menu
        if (_.isPlainObject(server.listeners)) {
            Object.entries(server.listeners).forEach(([listenerName, listener]) => {
                if (!_.isPlainObject(listener) || false === listener.enabled) {
                    return;
                }
                checkExact(issues, config, {
                    path: `loginServers.${serverName}.listeners.${listenerName}.firstMenu`,
                    value: listener.firstMenu,
                    kind: RefKind.Menu,
                    refPath: 'general.menuFile',
                    candidates: menuNames,
                });
            });
        }
    });
}

//
//  |themeIds|  ids ThemeManager would consider available, or undefined
//  |menuNames| top level keys of menu.hjson's "menus", or undefined
//
function validateDeferredReferences(mergedConfig, { themeIds, menuNames } = {}) {
    const issues = [];

    if (!_.isPlainObject(mergedConfig)) {
        return issues;
    }

    checkThemeReferences(issues, mergedConfig, themeIds);
    checkFirstMenus(issues, mergedConfig, menuNames);

    return issues;
}

//
//  ── menu.hjson and theme.hjson ──────────────────────────────────────────
//
//  Two files, three edges. The theme one is the reason this exists: a
//  customization naming a menu that does not exist is never consulted by
//  _finalizeTheme(), so it silently does nothing. The menu-internal ones fail
//  loudly, but only when a user walks into that menu -- possibly months later
//  and possibly only down one ACS branch.
//

//
//  A value in a position that takes a menu name may instead be an asset spec:
//  handleNext() runs it through asset.getAssetWithShorthand(spec, 'menu'), so
//  a leading "@" means "@<type>:[<location>:]<asset>" with the types listed at
//  core/asset.js:20-34. Only a bare name, or an explicit "@menu:", names a
//  menu -- "@systemMethod:logoff" emphatically does not, and reporting it
//  would flag correct configuration on any board that logs off from a menu.
//
const MENU_ASSET_SPEC = /^@menu:(?:[^:]+:)?([A-Za-z0-9_\-./]+)$/;

function menuNameFrom(value) {
    if (!_.isString(value) || 0 === value.length) {
        return undefined;
    }

    if ('@' !== value[0]) {
        return value; //  a bare menu name
    }

    const match = MENU_ASSET_SPEC.exec(value);
    return match ? match[1] : undefined; //  some other asset type; not ours
}

//
//  Every "@menu:" anywhere beneath a menu entry, found by walking rather than
//  by modelling the shapes. "next" alone would miss the ones inside submit
//  handlers and actionKeys, and those shapes vary enough -- a string, an array
//  of ACS alternatives, an array of blocks each with their own action -- that
//  enumerating them would be its own source of misses.
//
function collectMenuSpecs(value, path, out) {
    if (_.isString(value)) {
        if (value.startsWith('@menu:')) {
            out.push({ path, value });
        }
        return;
    }

    if (Array.isArray(value)) {
        return value.forEach((entry, i) => collectMenuSpecs(entry, `${path}[${i}]`, out));
    }

    if (_.isPlainObject(value)) {
        Object.entries(value).forEach(([key, child]) =>
            collectMenuSpecs(child, `${path}.${key}`, out)
        );
    }
}

//
//  |menuConfig| is a loaded menu.hjson. Returns issues for names it declares
//  that it does not also define.
//
function validateMenuReferences(menuConfig) {
    const issues = [];

    if (!_.isPlainObject(menuConfig)) {
        return issues;
    }

    const menus = _.isPlainObject(menuConfig.menus) ? menuConfig.menus : {};
    const prompts = _.isPlainObject(menuConfig.prompts) ? menuConfig.prompts : {};
    const menuNames = Object.keys(menus);
    const promptNames = Object.keys(prompts);

    if (0 === menuNames.length) {
        return issues; //  nothing loaded; nothing to say
    }

    Object.entries(menus).forEach(([name, menu]) => {
        if (!_.isPlainObject(menu)) {
            return;
        }

        //  next: a bare name, an "@" spec, or an array of ACS alternatives
        const nextValues = Array.isArray(menu.next)
            ? menu.next.map(entry => (_.isPlainObject(entry) ? entry.next : entry))
            : [menu.next];

        nextValues.forEach((value, i) => {
            const target = menuNameFrom(value);
            if (undefined === target) {
                return;
            }
            checkExact(issues, menuConfig, {
                path: Array.isArray(menu.next)
                    ? `menus.${name}.next[${i}]`
                    : `menus.${name}.next`,
                value: target,
                kind: RefKind.Menu,
                refPath: 'menus',
                candidates: menuNames,
            });
        });

        //  prompt: a plain name, looked up directly at core/menu_util.js:36
        checkExact(issues, menuConfig, {
            path: `menus.${name}.prompt`,
            value: menu.prompt,
            kind: RefKind.Prompt,
            refPath: 'prompts',
            candidates: promptNames,
        });

        //  every "@menu:" beneath this entry, wherever it sits
        const specs = [];
        collectMenuSpecs(_.omit(menu, 'next'), `menus.${name}`, specs);
        specs.forEach(({ path, value }) => {
            checkExact(issues, menuConfig, {
                path,
                value: menuNameFrom(value),
                kind: RefKind.Menu,
                refPath: 'menus',
                candidates: menuNames,
            });
        });
    });

    return issues;
}

//
//  A menu's "module". core/menu_util.js:79 runs it through
//  asset.getAssetWithShorthand(spec, 'systemModule'), so a bare name is a
//  system module and "@userModule:" names one under paths.mods.
//
//  Parsed here rather than by requiring core/asset.js, which pulls in
//  stat_log.js -- and that captures a database handle at load time, which has
//  no business happening because somebody validated a configuration.
//  test/config_menu_modules.test.js asserts this stays in step with
//  core/asset.js.
//
const MODULE_ASSET_SPEC = /^@([A-Za-z]+):(?:([^:]+):)?([A-Za-z0-9_\-./]+)$/;
const MODULE_ASSET_TYPES = ['systemModule', 'userModule'];

//
//  Never returns undefined: every caller reads .type off the result, and an
//  empty or unparseable value is a thing to report rather than a reason to
//  crash. "module: ''" is exactly the sort of half-finished edit this is
//  meant to catch.
//
function moduleAssetFrom(spec) {
    if (!_.isString(spec) || 0 === spec.length) {
        return { type: 'malformed', asset: spec };
    }

    if ('@' !== spec[0]) {
        return { type: 'systemModule', asset: spec };
    }

    const match = MODULE_ASSET_SPEC.exec(spec);
    if (!match) {
        return { type: 'malformed', asset: spec };
    }

    return { type: match[1], asset: match[3] };
}

//
//  |moduleExists| is a predicate over a parsed asset; see
//  core/config/module_resolver.js. Undefined means the caller could not build
//  one, and an unknown answer is a reason to say nothing.
//
function validateMenuModules(menuConfig, moduleExists) {
    const issues = [];

    if (!_.isPlainObject(menuConfig) || !_.isFunction(moduleExists)) {
        return issues;
    }

    const menus = _.isPlainObject(menuConfig.menus) ? menuConfig.menus : {};

    Object.entries(menus).forEach(([name, menu]) => {
        if (!_.isPlainObject(menu) || !_.isString(menu.module)) {
            return;
        }

        const path = `menus.${name}.module`;
        const asset = moduleAssetFrom(menu.module);

        //
        //  getModuleAsset() asserts the type is one of these, and an assert
        //  throws straight out of the waterfall that loads the menu -- so this
        //  is worse than a module that is merely missing.
        //
        if (!MODULE_ASSET_TYPES.includes(asset.type)) {
            issues.push(
                makeIssue(IssueCodes.UnresolvedRef, path, {
                    value: menu.module,
                    refKind: RefKind.Module,
                    refPath: 'the core modules',
                    candidates: [],
                    hint:
                        'malformed' === asset.type
                            ? 'a menu module must be a bare name or "@userModule:"'
                            : `"@${asset.type}:" does not name a module; use a bare name or "@userModule:"`,
                })
            );
            return;
        }

        if (moduleExists(asset)) {
            return;
        }

        issues.push(
            makeIssue(IssueCodes.UnresolvedRef, path, {
                value: menu.module,
                refKind: RefKind.Module,
                refPath:
                    'userModule' === asset.type ? 'paths.mods' : 'the core modules',
                candidates: [],
                hint: `no "${asset.asset}.js" there, nor "${asset.asset}/${asset.asset.split('/').pop()}.js"`,
            })
        );
    });

    return issues;
}

//
//  ── Methods a menu names ────────────────────────────────────────────────
//
//  An "action", a "next" or a view's "validate" may name a method. Which
//  ones can be checked, and where each is looked for, is what the code that
//  calls them does:
//
//    * handleAction() and handleNext() (core/menu_util.js): with a location
//      ("@method:location:name", and "@systemMethod:location:name" alike,
//      since the location is looked at first), an export of the module at
//      <paths.mods>/<location>; "@systemMethod:name", an export of
//      core/system_menu_method.js;
//
//    * a view's "validate" (core/view_controller.js): "@systemMethod:name" is
//      an export of core/system_view_validate.js, and a location is not
//      looked at.
//
//  A bare "@method:name" is a method of the menu's own module, registered in
//  its menuMethods when it is constructed. That cannot be known without
//  running the module, so it is left alone, here and in "validate".
//
//  Parsed here and not by requiring core/asset.js, for the reason given at
//  MODULE_ASSET_SPEC; test/config_menu_methods.test.js holds the two together.
//
const METHOD_ASSET_PREFIX = /^@(systemMethod|method):/;
const METHOD_ASSET_SPEC = /^@(systemMethod|method):(?:([^:]+):)?([A-Za-z0-9_\-./]+)$/;

//  the keys whose value handleAction()/handleNext() take, and a view's
const METHOD_KEYS = ['action', 'next'];
const VALIDATE_KEY = 'validate';

function methodAssetFrom(spec) {
    const match = METHOD_ASSET_SPEC.exec(spec);
    if (!match) {
        return undefined;
    }
    return { type: match[1], location: match[2], asset: match[3] };
}

//
//  Every method spec beneath |value|, with the key it is the value of: the
//  nearest one, so the strings of a random "next: [ ... ]" and the "action"
//  of each ACS alternative are all found.
//
function collectMethodSpecs(value, path, key, out) {
    if (_.isString(value)) {
        if (
            (METHOD_KEYS.includes(key) || VALIDATE_KEY === key) &&
            METHOD_ASSET_PREFIX.test(value)
        ) {
            out.push({ path, key, value });
        }
        return;
    }

    if (Array.isArray(value)) {
        return value.forEach((entry, i) =>
            collectMethodSpecs(entry, `${path}[${i}]`, key, out)
        );
    }

    if (_.isPlainObject(value)) {
        Object.entries(value).forEach(([childKey, child]) =>
            collectMethodSpecs(child, `${path}.${childKey}`, childKey, out)
        );
    }
}

function unresolvedMethod(
    issues,
    { path, value, name, kind, refPath, candidates, hint }
) {
    const detail = { value: name, spec: value, refKind: kind, refPath, candidates: [] };
    const suggestion = suggestKey(name, candidates || []);
    if (hint) {
        //  the name is a real one, in the other of the two lists
        detail.hint = hint;
    } else if (suggestion) {
        detail.suggestion = suggestion;
    } else if (candidates && candidates.length) {
        detail.candidates = candidates
            .slice()
            .sort((a, b) => keyDistance(name, a) - keyDistance(name, b));
    }
    issues.push(makeIssue(IssueCodes.UnresolvedRef, path, detail));
}

//
//  |methods| is what core/config/method_resolver.js makes. Undefined means
//  the caller could not build one, and each list in it may be undefined too:
//  an unknown answer is a reason to say nothing.
//
function validateMenuMethods(menuConfig, methods) {
    const issues = [];

    if (!_.isPlainObject(menuConfig) || !_.isPlainObject(methods)) {
        return issues;
    }

    const specs = [];
    ['menus', 'prompts'].forEach(section => {
        if (_.isPlainObject(menuConfig[section])) {
            collectMethodSpecs(menuConfig[section], section, undefined, specs);
        }
    });

    specs.forEach(({ path, key, value }) => {
        const asset = methodAssetFrom(value);

        if (!asset) {
            //
            //  parseAsset() gives nothing back for this, and the action then
            //  fails ("Unable to parse") when somebody gets to it.
            //
            issues.push(
                makeIssue(IssueCodes.InvalidFormat, path, {
                    value,
                    hint: 'a method is written "@systemMethod:name" or "@method:[location:]name"',
                })
            );
            return;
        }

        if (VALIDATE_KEY === key) {
            if ('systemMethod' !== asset.type || !Array.isArray(methods.viewValidators)) {
                return;
            }
            if (!methods.viewValidators.includes(asset.asset)) {
                unresolvedMethod(issues, {
                    path,
                    value,
                    name: asset.asset,
                    kind: RefKind.ViewValidator,
                    refPath: 'core/system_view_validate.js',
                    candidates: methods.viewValidators,
                    hint: (methods.menuMethods || []).includes(asset.asset)
                        ? 'that is a menu method, for an "action" or a "next"'
                        : undefined,
                });
            }
            return;
        }

        if (_.isString(asset.location)) {
            if (!_.isFunction(methods.inModule)) {
                return;
            }
            const found = methods.inModule(asset.location, asset.asset);
            if (!found || found.found) {
                return;
            }
            if (found.missingFile) {
                issues.push(
                    makeIssue(IssueCodes.UnresolvedRef, path, {
                        value: asset.location,
                        spec: value,
                        refKind: RefKind.MethodModule,
                        refPath: 'paths.mods',
                        candidates: [],
                        hint: `no "${found.path}"`,
                    })
                );
                return;
            }
            issues.push(
                makeIssue(IssueCodes.UnresolvedRef, path, {
                    value: asset.asset,
                    spec: value,
                    refKind: RefKind.ModuleMethod,
                    refPath: found.path,
                    candidates: [],
                })
            );
            return;
        }

        if ('systemMethod' !== asset.type || !Array.isArray(methods.menuMethods)) {
            return; //  a method of the menu's own module; see above
        }

        if (!methods.menuMethods.includes(asset.asset)) {
            unresolvedMethod(issues, {
                path,
                value,
                name: asset.asset,
                kind: RefKind.SystemMethod,
                refPath: 'core/system_menu_method.js',
                candidates: methods.menuMethods,
                hint: (methods.viewValidators || []).includes(asset.asset)
                    ? 'that is a validation method, for a view\'s "validate"'
                    : undefined,
            });
        }
    });

    return issues;
}

//
//  |theme| is a loaded theme.hjson. |menuNames| and |promptNames| come from
//  menu.hjson. Both undefined means check nothing -- the usual fail-open rule.
//
function validateThemeReferences(theme, { menuNames, menuPromptNames } = {}) {
    const issues = [];

    if (!_.isPlainObject(theme)) {
        return issues;
    }

    const dead = (section, names, kind) => {
        if (!Array.isArray(names) || 0 === names.length) {
            return;
        }

        const customized = _.get(theme, ['customization', section]);
        if (!_.isPlainObject(customized)) {
            return;
        }

        const all = Object.keys(customized);
        const orphans = all.filter(name => !names.includes(name));

        if (0 === orphans.length) {
            return;
        }

        //
        //  A handful of these are typos or a menu that was renamed, and naming
        //  each one is the useful thing. Most of them being dead is a
        //  different fact: the theme was written against another menu file
        //  entirely, and listing seventy of them buries every other finding
        //  and gets the whole check switched off.
        //
        if (all.length >= AGGREGATE_MIN && orphans.length / all.length > AGGREGATE_ABOVE) {
            issues.push(
                makeIssue(IssueCodes.DeadCustomization, `customization.${section}`, {
                    refKind: kind,
                    count: orphans.length,
                    total: all.length,
                })
            );
            return;
        }

        orphans.forEach(name => {
            issues.push(
                makeIssue(
                    IssueCodes.DeadCustomization,
                    `customization.${section}.${name}`,
                    {
                        value: name,
                        refKind: kind,
                        suggestion: suggestKey(name, names),
                    }
                )
            );
        });
    };

    dead('menus', menuNames, RefKind.Menu);
    dead('prompts', menuPromptNames, RefKind.Prompt);

    return issues;
}

module.exports = {
    validateReferences,
    validateDeferredReferences,
    validateMenuReferences,
    validateMenuModules,
    validateMenuMethods,
    validateThemeReferences,
    RefKind,
};
