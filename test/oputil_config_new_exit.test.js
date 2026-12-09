/* jslint node: true */
'use strict';

//
//  "oputil.js config new" ends with exit status 0. It used to create an
//  inquirer BottomBar it never closed, whose process 'exit' listener sends
//  the process SIGINT: status 1 on Windows, SIGINT on Linux with stdin piped.
//
const { strict: assert } = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const paths = require('path');

describe('oputil config new exit status', function () {
    this.timeout(30000);

    let tmp;
    beforeEach(() => {
        tmp = fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-config-new-exit-'));
    });
    afterEach(() => {
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('exits 0 when the operator declines to create a configuration', () => {
        const configPath = paths.join(tmp, 'config.hjson');
        const result = spawnSync(
            process.execPath,
            [
                paths.join(__dirname, '..', 'oputil.js'),
                'config',
                'new',
                '--config',
                configPath,
            ],
            { input: 'n\n', encoding: 'utf8' }
        );
        assert.equal(result.signal, null, `ended by ${result.signal}`);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(fs.existsSync(configPath), false);
    });
});
