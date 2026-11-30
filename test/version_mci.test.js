'use strict';

//
//  %VN / %VL show callers X.Y.Z only (they are on screens shown before
//  login), never the git describe string getVersion() gives; %VR is just
//  the commit, for the sysop.
//

const { strict: assert } = require('assert');

const { getShortVersion, getGitRevision } = require('../core/version.js');

describe('%VN / %VL / %VR version MCI codes', () => {
    let mci;
    let savedMciEntry;
    const mciPath = require.resolve('../core/predefined_mci.js');

    before(() => {
        //  as other MCI tests do: a fresh predefined_mci.js, put back after
        savedMciEntry = require.cache[mciPath];
        delete require.cache[mciPath];
        mci = require('../core/predefined_mci.js');
    });

    after(() => {
        if (savedMciEntry) {
            require.cache[mciPath] = savedMciEntry;
        } else {
            delete require.cache[mciPath];
        }
    });

    const client = { user: { isAuthenticated: () => false }, term: {} };

    it('%VN is X.Y.Z', () => {
        assert.equal(mci.getPredefinedMCIValue(client, 'VN'), getShortVersion());
        assert.match(mci.getPredefinedMCIValue(client, 'VN'), /^\d+\.\d+\.\d+$/);
    });

    it('%VL is "ENiGMA½ v" and X.Y.Z', () => {
        assert.equal(
            mci.getPredefinedMCIValue(client, 'VL'),
            `ENiGMA½ v${getShortVersion()}`
        );
    });

    it('%VR is the git revision, or empty', () => {
        const vr = mci.getPredefinedMCIValue(client, 'VR');
        assert.equal(vr, getGitRevision());
        assert.match(vr, /^(?:[0-9a-f]{4,}(?:-dirty)?)?$/);
    });
});

//  What anyone can ask the board for without logging in -- NodeInfo and the
//  REST API's /system/info -- says no more than the screens shown before login
describe('Version in public documents', () => {
    const fs = require('fs');
    const paths = require('path');
    const Root = paths.join(__dirname, '..');

    const PublicModules = [
        'core/predefined_mci.js',
        'core/servers/content/web_handlers/nodeinfo2.js',
        'core/rest/routes/system.js',
    ];

    it('no public-facing module uses the git describe string', () => {
        for (const rel of PublicModules) {
            const src = fs.readFileSync(paths.join(Root, rel), 'utf8');
            assert.ok(
                !/\bgetVersion\s*\(/.test(src),
                `${rel} calls getVersion(); public output uses getShortVersion()`
            );
            assert.ok(/\bgetShortVersion\s*\(/.test(src), `${rel} getShortVersion()`);
        }
    });
});
