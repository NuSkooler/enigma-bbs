'use strict';

//
//  Text from elsewhere that is written straight to the terminal, or into a
//  drop file, rather than through a view (#1248).
//

const { strict: assert } = require('assert');
const os = require('os');

const ESC = '\x1b';

describe('Direct writes of text from elsewhere (#1248)', function () {
    describe('MenuModule.showOutcome()', function () {
        let MenuModule;
        before(() => {
            ({ MenuModule } = require('../core/menu_module.js'));
        });

        it('writes colour and line breaks, nothing that moves the cursor', function () {
            const writes = [];
            const fake = { client: { term: { write: s => writes.push(s) } } };
            MenuModule.prototype.showOutcome.call(
                fake,
                `Imported 3 into ${ESC}[2J${ESC}[31mFIDO${ESC}[0m\r\nskipped ${ESC}[5Aone`
            );
            assert.equal(
                writes.join(''),
                `\nImported 3 into ${ESC}[31mFIDO${ESC}[0m\r\nskipped one\n`
            );
        });
    });

    describe('drop files', function () {
        let DropFile;
        let ACS;
        before(() => {
            DropFile = require('../core/dropfile.js');
            ACS = require('../core/acs.js');
        });

        function makeClient(location) {
            const props = { login_count: '5', location };
            const user = {
                userId: 1,
                properties: props,
                getSanitizedName: which => ('real' === which ? 'Test User' : 'testuser'),
                getLegacySecurityLevel: () => 30,
                isAuthenticated: () => true,
                isRoot: () => false,
                isGroupMember: () => false,
                getProperty: name => props[name],
                getPropertyAsNumber: name => parseInt(props[name], 10),
                persistProperty: (name, value) => {
                    props[name] = value;
                },
            };
            const client = { node: 1, term: { termHeight: 25 }, user };
            client.acs = new ACS({ client, user });
            return client;
        }

        function lines(fileType, location) {
            const dropFile = new DropFile(makeClient(location), {
                fileType,
                baseDir: os.tmpdir(),
            });
            return dropFile.getContents().toString('latin1').split('\r\n');
        }

        for (const fileType of ['DOOR', 'DORINFO']) {
            it(`${fileType}: a line break in the location adds no line`, function () {
                const plain = lines(fileType, 'Denver');
                const odd = lines(fileType, 'Den\r\n100\rver\x07');
                assert.equal(odd.length, plain.length);
                const at = plain.indexOf('Denver');
                assert.ok(at > 0);
                assert.equal(odd[at], 'Den100ver');
            });
        }
    });
});
