'use strict';

const { strict: assert } = require('assert');

const { rloginHandshake } = require('../core/door_party.js');

//
//  DoorParty reads the rlogin client-user-name as the user's DoorParty
//  password and the server-user-name as [BBS_TAG]alias. The password used to
//  be the user name, always; a board can now set its own with |userPassword|.
//

describe('DoorParty rlogin handshake', () => {
    it('sends the user name as the password when no userPassword is set', () => {
        assert.equal(
            rloginHandshake({ userName: 'nuskooler', bbsTag: 'XA', termType: 'ansi' }),
            '\x00nuskooler\x00[XA]nuskooler\x00ansi\x00'
        );
    });

    it('sends the configured userPassword as the client-user-name', () => {
        assert.equal(
            rloginHandshake({
                userName: 'nuskooler',
                userPassword: 'XXXXXXXX',
                bbsTag: 'XA',
                termType: 'xterm',
            }),
            '\x00XXXXXXXX\x00[XA]nuskooler\x00xterm\x00'
        );
    });

    it('falls back to the user name for an empty userPassword', () => {
        assert.equal(
            rloginHandshake({
                userName: 'nuskooler',
                userPassword: '',
                bbsTag: 'XA',
                termType: 'ansi',
            }),
            '\x00nuskooler\x00[XA]nuskooler\x00ansi\x00'
        );
    });

    it('keeps the user name in the server-user-name either way', () => {
        const fields = rloginHandshake({
            userName: 'Some User',
            userPassword: 'XXXXXXXX',
            bbsTag: 'ZZ',
            termType: 'ansi',
        }).split('\x00');
        assert.deepEqual(fields, ['', 'XXXXXXXX', '[ZZ]Some User', 'ansi', '']);
    });
});

describe('DoorParty userPassword validation', () => {
    const { getModule: DoorPartyModule } = require('../core/door_party.js');

    //  run initSequence() far enough to see the config check: a bad config
    //  logs a warning and goes back to the previous menu without connecting
    function runWithConfig(extraConfig, cb) {
        const writes = [];
        const warnings = [];
        const client = {
            log: {
                warn: (obj, msg) => warnings.push({ obj, msg }),
                info: () => {},
                debug: () => {},
                trace: () => {},
            },
            term: { write: s => writes.push(s) },
            user: { username: 'nuskooler' },
        };
        //  skip the constructor, which needs a loaded Config(): the check
        //  reads only |config| and |client|
        const mod = Object.create(DoorPartyModule.prototype);
        mod.client = client;
        mod.config = Object.assign(
            {
                host: 'dp.example.com',
                sshPort: 2022,
                rloginPort: 513,
                username: 'XXXXXXXX',
                password: 'XXXXXXXX',
                bbsTag: 'XA',
            },
            extraConfig
        );
        mod.prevMenu = () => cb({ writes, warnings });
        mod.initSequence();
    }

    for (const [desc, userPassword] of [
        ['a number', 1234],
        ['an empty string', ''],
        ['a string with a NUL', 'XXXX\x00XXXX'],
        ['an @file: spec that was not read', '@file:/missing/doorparty_user_pass'],
        ['an @environment: spec that was not set', '@environment:DP_USER_PASS'],
    ]) {
        it(`refuses ${desc} as userPassword`, done => {
            runWithConfig({ userPassword }, ({ writes, warnings }) => {
                assert.equal(writes.length, 0, 'must not start connecting');
                assert.equal(warnings.length, 1);
                assert.match(warnings[0].obj.error, /userPassword/);
                done();
            });
        });
    }
});
