'use strict';

//
//  The user config screen's validateEmailAvail compared the new address
//  with user.properties.email_address.toLowerCase(), which threw for a user
//  with no address stored (oputil, an import, a mod): the exception left the
//  validator and dropped the connection as soon as the field was submitted.
//
//  The real menu method runs; the system validator (a database lookup) is
//  stubbed and records whether it was asked.
//

const { strict: assert } = require('assert');

const sysValidate = require('../core/system_view_validate.js');
const UserProps = require('../core/user_property.js');

describe('user config: validateEmailAvail', () => {
    let savedValidate;
    let asked;

    before(() => {
        savedValidate = sysValidate.validateEmailAvail;
        sysValidate.validateEmailAvail = (data, cb) => {
            asked.push(data);
            return cb(null);
        };
    });

    after(() => {
        sysValidate.validateEmailAvail = savedValidate;
    });

    beforeEach(() => {
        asked = [];
    });

    function makeLog() {
        const log = { child: () => log };
        ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].forEach(level => {
            log[level] = () => {};
        });
        return log;
    }

    //  the module's validateEmailAvail for a user with |properties|
    function validatorFor(properties) {
        const UserConfig = require('../core/user_config.js').getModule;
        const client = {
            log: makeLog(),
            term: { termHeight: 25, termWidth: 80 },
            on: () => {},
            once: () => {},
            removeListener: () => {},
            user: { properties, realName: () => 'Some Body' },
        };
        const mod = new UserConfig({
            menuName: 'userConfig',
            menuConfig: { config: {} },
            client,
        });
        return mod.menuMethods.validateEmailAvail;
    }

    function run(validate, data) {
        return new Promise((resolve, reject) => {
            try {
                validate(data, err => resolve(err || null));
            } catch (e) {
                reject(e);
            }
        });
    }

    it('does not throw for a user with no address stored', async () => {
        const validate = validatorFor({});
        const err = await run(validate, 'someone@example.com');
        assert.equal(err, null);
        assert.deepEqual(asked, ['someone@example.com']);
    });

    it('accepts an empty field when nothing is stored, without a lookup', async () => {
        const validate = validatorFor({});
        assert.equal(await run(validate, ''), null);
        assert.deepEqual(asked, []);
    });

    it('accepts the stored address unchanged, in any case, without a lookup', async () => {
        const validate = validatorFor({
            [UserProps.EmailAddress]: 'Some.Body@Example.com',
        });
        assert.equal(await run(validate, 'some.body@example.COM'), null);
        assert.deepEqual(asked, []);
    });

    it('checks a changed address with the system validator', async () => {
        const validate = validatorFor({ [UserProps.EmailAddress]: 'old@example.com' });
        assert.equal(await run(validate, 'new@example.com'), null);
        assert.deepEqual(asked, ['new@example.com']);
    });
});
