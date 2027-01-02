/* jslint node: true */
'use strict';

//  deps
const fs = require('graceful-fs');
const paths = require('path');
const _ = require('lodash');

//
//  Does a method a menu names exist?
//
//  Mirrors core/menu_util.js handleAction() and handleNext(), and the
//  "validate" property in core/view_controller.js:
//
//    * "@systemMethod:name" as an action or a next is an export of
//      core/system_menu_method.js;
//
//    * "@systemMethod:name" as a view's "validate" is an export of
//      core/system_view_validate.js;
//
//    * with a location, "@method:location:name" (and "@systemMethod:" too:
//      the location is looked at first) is an export of the module at
//      <paths.mods>/<location>, ".js" added when the location has no
//      extension.
//
//  Nothing is loaded. A module is read as text: requiring one runs it, and
//  core/system_menu_method.js alone opens the databases on its way in, which
//  has no business happening because somebody validated a configuration. A
//  mod's module can do anything at all when it is loaded.
//
//  Reading text cannot see everything a module exports, so the answer errs
//  one way only: a method is reported missing when the module could not be
//  exporting it, and never because of how it happens to be written.
//
//  Kept out of refs.js on purpose, as module_resolver.js is: that module
//  answers questions from the configuration alone and touches no filesystem.
//

function readText(path) {
    try {
        return fs.readFileSync(path, 'utf8');
    } catch (e) {
        return undefined;
    }
}

//
//  The names a core module exports, written the one way those two modules
//  write them: "exports.name = ...". test/config_menu_methods.test.js holds
//  this to what requiring the module really gives.
//
const EXPORT_ASSIGNMENT = /^\s*(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/gm;

function exportedNames(source) {
    if (undefined === source) {
        return undefined;
    }
    const names = [];
    let m;
    EXPORT_ASSIGNMENT.lastIndex = 0;
    while ((m = EXPORT_ASSIGNMENT.exec(source))) {
        names.push(m[1]);
    }
    return names;
}

//
//  Could the module with this |source| export something called |name|?
//
//  A mod is written however its author liked -- "exports.x =", a
//  "module.exports = { x }" literal, a class with statics -- so the exports
//  are not enumerated. What can be said for certain is narrower and enough: a
//  name that appears nowhere in the text as a word is not exported by it,
//  unless the module builds its exports out of something that is not in the
//  text at all.
//
const EXPORTS_FROM_ELSEWHERE = [
    /exports\s*=\s*require\s*\(/, //  module.exports = require('./other')
    /\.\.\.\s*require\s*\(/, //  { ...require('./other') }
    /Object\.assign\s*\(\s*(?:module\.)?exports\b/, //  Object.assign(exports, ...)
    /exports\s*\[/, //  exports[name] = ...
    /Object\.defineProperty\s*\(\s*(?:module\.)?exports\b/,
];

function couldExport(source, name) {
    if (EXPORTS_FROM_ELSEWHERE.some(re => re.test(source))) {
        return true;
    }
    //  a method name may hold ".", "-" and "/" (core/asset.js): all literal
    const escaped = _.escapeRegExp(String(name));
    return new RegExp(`(?:^|[^\\w$])${escaped}(?:[^\\w$]|$)`).test(source);
}

//  The file handleAction() requires for |location|
function modulePathFor(modsPath, location) {
    let path = paths.join(modsPath, String(location));
    if ('' === paths.extname(path)) {
        path += '.js';
    }
    return path;
}

//
//  Returns { menuMethods, viewValidators, inModule }:
//
//    |menuMethods|, |viewValidators|  the names, or undefined when the module
//        could not be read: an unknown list is a reason to say nothing.
//
//    |inModule(location, name)|  { path, found: true } when the method could
//        be there, { path, found: false, missingFile } when it is not, and
//        undefined when there is no mods directory to look in.
//
function makeMethodResolver({ systemMenuMethodPath, systemViewValidatePath, modsPath }) {
    const sources = new Map();
    const sourceOf = path => {
        if (!sources.has(path)) {
            sources.set(path, readText(path));
        }
        return sources.get(path);
    };

    return {
        menuMethods: systemMenuMethodPath
            ? exportedNames(readText(systemMenuMethodPath))
            : undefined,
        viewValidators: systemViewValidatePath
            ? exportedNames(readText(systemViewValidatePath))
            : undefined,
        inModule: (location, name) => {
            if (!modsPath) {
                return undefined;
            }
            const path = modulePathFor(modsPath, location);
            const source = sourceOf(path);
            if (undefined === source) {
                return { path, found: false, missingFile: true };
            }
            return { path, found: couldExport(source, name) };
        },
    };
}

//  Where core/menu_util.js and core/view_controller.js look: __dirname there
//  is core/, and mods come from the configured paths.mods.
function defaultMethodResolver(config) {
    return makeMethodResolver({
        systemMenuMethodPath: paths.join(__dirname, '..', 'system_menu_method.js'),
        systemViewValidatePath: paths.join(__dirname, '..', 'system_view_validate.js'),
        modsPath: config ? config.paths && config.paths.mods : undefined,
    });
}

module.exports = {
    makeMethodResolver,
    defaultMethodResolver,
    exportedNames,
    couldExport,
    modulePathFor,
};
