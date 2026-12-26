'use strict';

const fs = require('fs');
const os = require('os');
const paths = require('path');

//
//  Windows only lets a process make a symbolic link to a file when it is
//  elevated or Developer Mode is on. Tests that need one call this first, and
//  are skipped where it can't be done; everywhere else they always run.
//
//  A link to a *directory* needs none of this: pass 'junction' as the type to
//  fs.symlink*(), which every other platform ignores.
//
let canLink;

function canMakeSymlinks() {
    if (undefined === canLink) {
        if ('win32' !== process.platform) {
            canLink = true;
        } else {
            const dir = fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-symlink-'));
            try {
                fs.symlinkSync(paths.join(dir, 'target'), paths.join(dir, 'link'));
                canLink = true;
            } catch {
                canLink = false;
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        }
    }
    return canLink;
}

//  |context|: the test's or hook's own |this|, so not from an arrow function
function skipWithoutSymlinks(context) {
    if (!canMakeSymlinks()) {
        context.skip();
    }
}

module.exports = { canMakeSymlinks, skipWithoutSymlinks };
