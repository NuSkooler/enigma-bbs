/* jslint node: true */
/* eslint-disable no-console */
'use strict';

const config = require('../../core/config.js');
const db = require('../../core/database.js');

const async = require('async');
const inq = require('inquirer');
const fs = require('fs');
const hjson = require('hjson');
const log = require('../../core/logger');

const { getVersion } = require('../version.js');

exports.printUsageAndSetExitCode = printUsageAndSetExitCode;
exports.getDefaultConfigPath = getDefaultConfigPath;
exports.getConfigPath = getConfigPath;
exports.initConfig = initConfig;
exports.initConfigAndDatabases = initConfigAndDatabases;
exports.getAreaAndStorage = getAreaAndStorage;
exports.looksLikePattern = looksLikePattern;
exports.getAnswers = getAnswers;
exports.writeConfig = writeConfig;

const HJSONStringifyCommonOpts = (exports.HJSONStringifyCommonOpts = {
    emitRootBraces: true,
    bracesSameLine: true,
    space: 4,
    keepWsc: true,
    quotes: 'min',
    eol: '\n',
});

const exitCodes = (exports.ExitCodes = {
    SUCCESS: 0,
    ERROR: -1,
    BAD_COMMAND: -2,
    BAD_ARGS: -3,
});

const argvOptions = (exports.argvOptions = {
    alias: {
        h: 'help',
        v: 'version',
        c: 'config',
        n: 'no-prompt',
    },
    //
    //  A flag missing from this list is not treated as a flag: minimist binds
    //  the next positional to it as a *value*. "fb hatch AREA FILE --dry-run"
    //  happens to fail safe (no positional left, so usage), but
    //  "--dry-run AREA FILE" makes dry-run the string "AREA" -- and
    //  `true === argv['dry-run']` is then false, so the operator gets a real
    //  hatch when they asked to be shown one.
    //
    boolean: [
        'quick',
        'full',
        'verbose',
        'update',
        'yes',
        'check-env',
        'dry-run',
        'force',
        'allow-large',
        'virus-scan',
        'phys-file',
        'allow',
        'list',
        //  minimist reads --no-scan as scan=false; listed so it never takes
        //  the next positional
        'no-scan',
    ],
    //  Values that must stay text: a SHA-256 or a name can be all digits,
    //  and minimist would otherwise make it a number (and a long one, an
    //  inexact one).
    string: ['remove', 'note', 'area', 'name', 'network', 'address'],
});
const argv = (exports.argv = require('minimist')(process.argv.slice(2), argvOptions));

function printUsageAndSetExitCode(errMsg, exitCode) {
    if (exitCode === undefined) {
        exitCode = exitCodes.ERROR;
    }

    process.exitCode = exitCode;

    if (errMsg) {
        console.error(errMsg);
    }
}

function getDefaultConfigPath() {
    return './config/';
}

let configArgWarned = false;

function getConfigPath() {
    return config.Config.getConfigFilePath(argv.config, msg => {
        if (!configArgWarned) {
            configArgWarned = true;
            console.error(`Warning: ${msg}`);
        }
    });
}

function initConfig(cb) {
    const configPath = getConfigPath();

    //  reportValidation: 'config validate' runs the validator itself, with
    //  its own formatting and exit code; without this it would say everything
    //  twice.
    config.Config.create(
        configPath,
        { keepWsc: true, hotReload: false, reportValidation: false },
        cb
    );
}

function initConfigAndDatabases(cb) {
    async.series(
        [
            function init(callback) {
                initConfig(callback);
            },
            function initDb(callback) {
                log.init();
                db.initializeDatabases(callback);
            },
            function initArchiveUtil(callback) {
                //  ensure we init ArchiveUtil without events
                require('../../core/archive_util').getInstance(false); //  false=hotReload
                return callback(null);
            },
        ],
        err => {
            return cb(err);
        }
    );
}

function getAreaAndStorage(tags) {
    return tags.map(tag => {
        const parts = tag.toString().split('@');
        const entry = {
            areaTag: parts[0],
        };
        entry.pattern = entry.areaTag; //	handy
        if (parts[1]) {
            entry.storageTag = parts[1];
        }
        return entry;
    });
}

function looksLikePattern(tag) {
    //	globs can start with @
    if (tag.indexOf('@') > 0) {
        return false;
    }

    return /[*?[\]!()+|^]/.test(tag);
}

function getAnswers(questions, cb) {
    inq.prompt(questions).then(answers => {
        return cb(answers);
    });
}

function writeConfig(config, path) {
    config = hjson
        .stringify(config, HJSONStringifyCommonOpts)
        .replace(/%ENIG_VERSION%/g, getVersion())
        .replace(/%HJSON_VERSION%/g, hjson.version);

    try {
        fs.writeFileSync(path, config, 'utf8');
        return true;
    } catch (e) {
        return false;
    }
}
