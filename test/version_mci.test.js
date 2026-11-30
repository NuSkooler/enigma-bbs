'use strict';

//
//  %VN / %VL show callers X.Y.Z only (they are on screens shown before
//  login), never the git describe string getVersion() gives.
//

const { strict: assert } = require('assert');

const { getShortVersion } = require('../core/version.js');

describe('%VN / %VL version MCI codes', () => {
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
});
