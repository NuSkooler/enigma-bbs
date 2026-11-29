/* jslint node: true */
'use strict';

//  deps
const paths = require('path');
const os = require('os');

const { getReleaseVersion } = require('./version.js');

exports.isProduction = isProduction;
exports.isDevelopment = isDevelopment;
exports.valueWithDefault = valueWithDefault;
exports.resolvePath = resolvePath;
exports.getCleanEnigmaVersion = getCleanEnigmaVersion;
exports.getSSHSoftwareVersion = getSSHSoftwareVersion;
exports.getEnigmaUserAgent = getEnigmaUserAgent;
exports.valueAsArray = valueAsArray;

function isProduction() {
    var env = process.env.NODE_ENV || 'dev';
    return 'production' === env;
}

function isDevelopment() {
    return !isProduction();
}

function valueWithDefault(val, defVal) {
    return typeof val !== 'undefined' ? val : defVal;
}

function resolvePath(path) {
    if (path.substr(0, 2) === '~/') {
        var mswCombined = process.env.HOMEDRIVE + process.env.HOMEPATH;
        path =
            (process.env.HOME ||
                mswCombined ||
                process.env.HOMEPATH ||
                process.env.HOMEDIR ||
                process.cwd()) + path.substr(1);
    }
    return paths.resolve(path);
}

function getCleanEnigmaVersion() {
    return getReleaseVersion()
        .replace(/-/g, '.')
        .replace(/alpha/, 'a')
        .replace(/beta/, 'b');
}

//  The softwareversion part of the SSH identification string, which the SSH
//  library sends as 'SSH-2.0-<this>'. RFC 4253 section 4.2: printable US-ASCII,
//  no whitespace and no minus sign. Strict clients (SyncTERM's DeuceSSH, #1193)
//  reject a hyphen, so anything outside that set, such as the hyphen in
//  0.7.0-rc.1, becomes an underscore: ENiGMA_BBS_0.7.0_rc.1
function getSSHSoftwareVersion(version = getReleaseVersion()) {
    return 'ENiGMA_BBS_' + String(version).replace(/[^\x21-\x2c\x2e-\x7e]/g, '_');
}

//  See also ftn_util.js getTearLine() & getProductIdentifier()
function getEnigmaUserAgent() {
    //  can't have 1/2 or ½ in User-Agent according to RFC 1945  :(
    const version = getCleanEnigmaVersion();
    const nodeVer = process.version.substr(1); //  remove 'v' prefix

    return `ENiGMA-BBS/${version} (${os.platform()}; ${os.arch()}; ${nodeVer})`;
}

function valueAsArray(value) {
    if (!value) {
        return [];
    }
    return Array.isArray(value) ? value : [value];
}
