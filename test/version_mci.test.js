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
