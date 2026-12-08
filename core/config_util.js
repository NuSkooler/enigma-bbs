/* jslint node: true */
'use strict';

//  deps
const paths = require('path');

exports.getConfigPath = getConfigPath;

function getConfigPath(filePath) {
    if (paths.isAbsolute(filePath)) {
        return filePath;
    }

    //
    //  Looked up on every call rather than captured when this module loads:
    //  config.js only defines get() once Config.create() has run, and
    //  --config is processed after much of the code that requires this.
    //
    const Config = require('./config.js').get;
    return paths.join(Config().paths.config, filePath);
}

//
//  A size limit in bytes from configuration, such as
//  scannerTossers.ftn_bso.maxMessageLength:
//
//  *   0 means no limit, and is returned as 0
//  *   a fraction is rounded down to whole bytes
//  *   anything below |minimum| -- 64 meant as KB, or 0.5 meant as MB, would
//      otherwise refuse nearly everything -- and anything that is not a
//      number is taken as a mistake: |defaultValue| is used instead, and
//      |log| is warned once each time |name| changes to such a value
//
//  Unset (undefined) is not a mistake: it is |defaultValue|, quietly.
//
exports.sizeLimitFromConfig = sizeLimitFromConfig;
exports.SizeLimitMinimum = 16 * 1024;

//  name -> the value seen last; a mistake is warned about once each time the
//  value changes to it (64, then 0, then 64 again warns twice)
const lastSizeLimitValues = new Map();

function sizeLimitFromConfig(value, { name, defaultValue, minimum, log }) {
    const changed =
        !lastSizeLimitValues.has(name) ||
        !Object.is(lastSizeLimitValues.get(name), value);
    lastSizeLimitValues.set(name, value);

    if (undefined === value) {
        return defaultValue;
    }
    if (0 === value) {
        return 0;
    }

    const isNumber = Number.isFinite(value);
    if (isNumber && Math.floor(value) >= minimum) {
        return Math.floor(value);
    }

    if (log && changed) {
        const problem = isNumber
            ? `is below ${minimum} bytes`
            : 'is not a number of bytes';
        log.warn(
            { [name]: value, minimum, using: defaultValue },
            `${name} of ${JSON.stringify(value)} ${problem} and taken as a mistake; using ${defaultValue} (set 0 for no limit)`
        );
    }
    return defaultValue;
}
