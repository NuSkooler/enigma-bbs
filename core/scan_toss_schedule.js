/* jslint node: true */
'use strict';

//
//  Schedules of the scanner/tossers (ftn_bso, qwk_net): a later.js text
//  schedule, optionally followed by "@watch:/path/to/file" (run when that
//  file appears, changes or goes) or "@immediate" (export as soon as a
//  local message is written):
//
//      'every 1 hours'
//      'every 15 minutes or @immediate'
//      '@watch:/path/to/inbound/VERT.QWK'
//

//  deps
const _ = require('lodash');
const later = require('@breejs/later');
const sane = require('sane');
const paths = require('path');

const ScheduleRegExp = /(?:^|or )?(@watch:|@immediate)([^\0]+)?$/;

//
//  { sched, watchFile, immediate }, each only when given, or undefined when
//  there is nothing usable. |onInvalid(text)| is told about a text schedule
//  later.js cannot read, which is left out.
//
function parseScanTossSchedule(schedStr, { onInvalid } = {}) {
    if (!_.isString(schedStr) || !schedStr.trim()) {
        return;
    }

    const schedule = {};
    const m = ScheduleRegExp.exec(schedStr);
    if (m) {
        schedStr = schedStr.substr(0, m.index).trim();
        if ('@watch:' === m[1]) {
            schedule.watchFile = m[2];
        } else if ('@immediate' === m[1]) {
            schedule.immediate = true;
        }
    }

    if (schedStr.length > 0) {
        const sched = later.parse.text(schedStr);
        if (-1 === sched.error) {
            schedule.sched = sched;
        } else if (onInvalid) {
            onInvalid(schedStr);
        }
    }

    return _.isEmpty(schedule) ? undefined : schedule;
}

//
//  Watches |watchFile| and calls |onEvent(event, path)| when it is added,
//  changed or deleted. Returns the watcher, to close() at shutdown.
//
function watchScheduleFile(watchFile, onEvent) {
    const watcher = sane(paths.dirname(watchFile), {
        glob: `**/${paths.basename(watchFile)}`,
    });
    ['change', 'add', 'delete'].forEach(event => {
        watcher.on(event, (fileName, fileRoot) => {
            const eventPath = paths.join(fileRoot, fileName);
            if (eventPath === watchFile) {
                onEvent(event, eventPath);
            }
        });
    });
    return watcher;
}

module.exports = { parseScanTossSchedule, watchScheduleFile };
