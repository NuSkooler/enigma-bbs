/* jslint node: true */
/* eslint-disable no-console */
'use strict';

const ExitCodes = require('./oputil_common.js').ExitCodes;
const argv = require('./oputil_common.js').argv;
const printUsageAndSetExitCode = require('./oputil_common.js').printUsageAndSetExitCode;
const handleUserCommand = require('./oputil_user.js').handleUserCommand;
const handleFileBaseCommand = require('./oputil_file_base.js').handleFileBaseCommand;
const handleMessageBaseCommand =
    require('./oputil_message_base.js').handleMessageBaseCommand;
const handleConfigCommand = require('./oputil_config.js').handleConfigCommand;
const handleBsoCommand = require('./oputil_bso.js').handleBsoCommand;
const handleApCommand = require('./activitypub').handleUserCommand;
const handleSSHKeyCommand = require('./oputil_ssh_key.js').handleSSHKeyCommand;
const handleFatCommand = require('./oputil_fat.js').handleFatCommand;
const handleV86Command = require('./oputil_v86.js').handleV86Command;
const handleAmigaDoorCommand = require('./oputil_amiga_door.js').handleAmigaDoorCommand;
const handleRestCommand = require('./oputil_rest.js').handleRestCommand;
const getHelpFor = require('./oputil_help.js').getHelpFor;

module.exports = function () {
    process.exitCode = ExitCodes.SUCCESS;

    //  A command holding a BSO .bsy lock (bso prune, fb hatch) releases it and
    //  exits on ^C or SIGTERM rather than leaving it behind (#1082). Only
    //  while a lock is held; otherwise the signals behave as they always have.
    require('../bso_lock.js').exitOnSignalWhileHeld();

    if (true === argv.version) {
        return console.info(require('../version.js').getVersion());
    }

    if (0 === argv._.length || 'help' === argv._[0]) {
        return printUsageAndSetExitCode(getHelpFor('General'), ExitCodes.SUCCESS);
    }

    switch (argv._[0]) {
        case 'user':
            return handleUserCommand();
        case 'config':
            return handleConfigCommand();
        case 'fb':
            return handleFileBaseCommand();
        case 'mb':
            return handleMessageBaseCommand();
        case 'bso':
            return handleBsoCommand();
        case 'ap':
            return handleApCommand();
        case 'ssh':
            return handleSSHKeyCommand();
        case 'fat':
            return handleFatCommand();
        case 'v86':
            return handleV86Command();
        case 'amiga-door':
            return handleAmigaDoorCommand();
        case 'rest':
            return handleRestCommand();
        default:
            return printUsageAndSetExitCode(getHelpFor('General'), ExitCodes.BAD_COMMAND);
    }
};
