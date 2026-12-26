'use strict';

//
//  The MRC MCI codes show the MRC network statistics the multiplexer keeps
//  (SysProps.MrcNetworkStats): MO status, MN boards, MR rooms, MU users, MV
//  activity level and MI its indicator.
//

const { strict: assert } = require('assert');

describe('MRC network MCI codes', () => {
    let mci;
    let StatLog;
    let SysProps;
    let savedGet;
    let savedMciEntry;
    let stats;
    const mciPath = require.resolve('../core/predefined_mci.js');

    before(() => {
        //  as other MCI tests do: a fresh predefined_mci.js, so it shares the
        //  StatLog cached now (other test files evict stat_log.js)
        savedMciEntry = require.cache[mciPath];
        delete require.cache[mciPath];
        mci = require('../core/predefined_mci.js');
        StatLog = require('../core/stat_log.js');
        SysProps = require('../core/system_property.js');

        savedGet = StatLog.getSystemStat;
        StatLog.getSystemStat = function (name) {
            if (name === SysProps.MrcNetworkStats) {
                return stats;
            }
            return savedGet.apply(this, arguments);
        };
    });

    after(() => {
        StatLog.getSystemStat = savedGet;
        if (savedMciEntry) {
            require.cache[mciPath] = savedMciEntry;
        } else {
            delete require.cache[mciPath];
        }
    });

    const themed = helpers => ({
        user: { isAuthenticated: () => false },
        term: {},
        currentTheme: { helpers },
    });

    //  the placeholder theme a session has before its first one: no helpers
    const plain = themed(undefined);

    const value = (code, client = plain) => mci.getPredefinedMCIValue(client, code);

    const connected = {
        boardCount: 1234,
        roomCount: 21,
        userCount: 87,
        activityLevel: 2,
        timestamp: Date.now(),
    };

    describe('connected to MRC', () => {
        beforeEach(() => {
            stats = { ...connected };
        });

        it('shows the counts as plain numbers', () => {
            assert.equal(value('MN'), '1234');
            assert.equal(value('MR'), '21');
            assert.equal(value('MU'), '87');
            assert.equal(value('MV'), '2');
        });

        it('shows a level of 0 as 0', () => {
            stats.activityLevel = 0;
            assert.equal(value('MV'), '0');
            assert.equal(value('MI'), ' ');
        });

        it('says Online and shows the stock activity indicator', () => {
            assert.equal(value('MO'), 'Online');
            assert.equal(value('MI'), '▒');
        });

        it("uses the theme's indicators", () => {
            const client = themed({
                getMrcStatusIndicators: () => ['In linea', 'Non in linea'],
                getMrcActivityIndicators: () => ['-', 'L', 'M', 'H'],
            });
            assert.equal(value('MO', client), 'In linea');
            assert.equal(value('MI', client), 'M');
        });

        it('shows the last indicator for a level past the end of the list', () => {
            stats.activityLevel = 7;
            assert.equal(value('MI'), '▓');
            const client = themed({ getMrcActivityIndicators: () => ['.', '*'] });
            assert.equal(value('MI', client), '*');
        });

        it('fills a format object, counts as numbers', () => {
            assert.deepEqual(mci.getPredefinedMCIFormatObject(plain, '{MU} on {MN:>6}'), {
                MU: 87,
                MN: 1234,
            });
        });
    });

    describe('not connected to MRC', () => {
        beforeEach(() => {
            stats = null;
        });

        it('says Offline, or what the theme says', () => {
            assert.equal(value('MO'), 'Offline');
            const client = themed({
                getMrcStatusIndicators: () => ['In linea', 'Non in linea'],
            });
            assert.equal(value('MO', client), 'Non in linea');
        });

        it('shows no numbers and no indicator', () => {
            ['MN', 'MR', 'MU', 'MV', 'MI'].forEach(code => assert.equal(value(code), ''));
        });

        it('also before the multiplexer has ever set the stat', () => {
            stats = undefined;
            assert.equal(value('MO'), 'Offline');
            assert.equal(value('MU'), '');
        });
    });
});
