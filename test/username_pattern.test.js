'use strict';

//
//  The default users.usernamePattern rejects a leading dash, and the
//  new-user validator applies it. Nothing else about the pattern changed.
//

const { strict: assert } = require('assert');

const configModule = require('../core/config.js');
const configDefault = require('../core/config_default.js');

//  system_view_validate.js captures Config at load
const FreshPaths = [
    '../core/user_group.js',
    '../core/user.js',
    '../core/email.js',
    '../core/system_view_validate.js',
].map(p => require.resolve(p));

describe('default users.usernamePattern', () => {
    const pattern = () => new RegExp(configDefault().users.usernamePattern);

    for (const name of ['-x', '--help', '-', '-Bob']) {
        it(`rejects ${JSON.stringify(name)}`, () => {
            assert.equal(pattern().test(name), false);
        });
    }

    for (const name of [
        '$tarman',
        '_Phantom_',
        '~Kludge~',
        '!Cyber',
        '@Home',
        'Bob-Smith',
        'x-',
        'Jane Doe',
    ]) {
        it(`accepts ${JSON.stringify(name)}`, () => {
            assert.equal(pattern().test(name), true);
        });
    }

    describe('validateUserNameAvail', () => {
        let previousConfig;
        let saved;
        let validate;

        before(() => {
            previousConfig = configModule._pushTestConfig(configDefault());
            saved = FreshPaths.map(p => require.cache[p]);
            FreshPaths.forEach(p => delete require.cache[p]);
            validate = require('../core/system_view_validate.js').validateUserNameAvail;
        });

        after(() => {
            FreshPaths.forEach((p, i) => {
                if (saved[i]) {
                    require.cache[p] = saved[i];
                } else {
                    delete require.cache[p];
                }
            });
            configModule._popTestConfig(previousConfig);
        });

        for (const name of ['-x', '--help', '-abc']) {
            it(`refuses ${JSON.stringify(name)} as invalid characters`, done => {
                validate(name, err => {
                    assert.ok(err);
                    assert.match(err.message, /invalid characters/);
                    done();
                });
            });
        }
    });
});
