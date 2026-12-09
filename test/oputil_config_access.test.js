'use strict';

//
//  "oputil.js config new" checks whether the target config file exists and
//  can be overwritten before asking any questions. The access mode must come
//  from fs.constants: fs.F_OK / fs.W_OK are gone in Node.js 26, where the
//  mode became 0 (existence only) and a read-only config was reported as
//  writable.
//

const { strict: assert } = require('assert');
const fs = require('fs');
const os = require('os');
const paths = require('path');

describe('oputil config new: config file access check', function () {
    //  required lazily, like the other oputil_config tests
    let checkConfigFileAccess;
    let tempDir;

    before(() => {
        ({ checkConfigFileAccess } = require('../core/oputil/oputil_config.js'));
        tempDir = fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-cfg-access-'));
    });

    after(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    const check = path => new Promise(resolve => checkConfigFileAccess(path, resolve));

    it('reports a missing file as missing', async () => {
        assert.equal(await check(paths.join(tempDir, 'nope.hjson')), 'missing');
    });

    it('reports a writable file as writable', async () => {
        const path = paths.join(tempDir, 'writable.hjson');
        fs.writeFileSync(path, '{}');
        assert.equal(await check(path), 'writable');
    });

    it('reports a read-only file as not writable', async function () {
        //  root can write anything, read-only or not
        if (process.getuid && 0 === process.getuid()) {
            return this.skip();
        }
        if ('win32' === process.platform) {
            return this.skip(); //  no POSIX mode bits to check
        }

        const path = paths.join(tempDir, 'readonly.hjson');
        fs.writeFileSync(path, '{}');
        fs.chmodSync(path, 0o444);
        assert.equal(await check(path), 'notWritable');
    });
});
