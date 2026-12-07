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

    //
    //  Text a user wrote, framed by the board's own formats: colour and line
    //  breaks stay, cursor movement and screen clears go.
    //
    const USER_TEXT = `Hi ${ESC}[2J${ESC}[31mthere${ESC}[0m${ESC}[5A!`;
    const USER_TEXT_CLEAN = `Hi ${ESC}[31mthere${ESC}[0m!`;

    function makeTerm() {
        const term = {
            termWidth: 80,
            termHeight: 25,
            writes: [],
            raw: [],
            rawWrite: s => term.raw.push(String(s)),
            write: (s, convert, cb) => {
                term.writes.push(String(s));
                if ('function' === typeof cb) {
                    cb();
                }
            },
            pipeWrite: s => term.writes.push(String(s)),
        };
        return term;
    }

    describe('WFC', function () {
        let WaitingForCallerModule;
        before(() => {
            WaitingForCallerModule = require('../core/wfc.js').getModule;
        });

        function makeWfc() {
            const wfc = Object.create(WaitingForCallerModule.prototype);
            wfc.client = { term: makeTerm() };
            wfc.config = {};
            return wfc;
        }

        it('message list without art: the messages are cleaned', function (done) {
            const wfc = makeWfc();
            wfc.config.messageListFormat = '{userName}: {text}';
            let marked = false;
            wfc._inbox = () => ({
                all: () => [
                    {
                        from: { userName: 'bob', nodeId: 1 },
                        text: USER_TEXT,
                        timestamp: Date.now(),
                    },
                ],
                markAllRead: () => {
                    marked = true;
                },
            });
            wfc.getDateTimeFormat = () => 'L';
            wfc.pausePrompt = (opts, cb) => cb();
            wfc._displayMainPage = (force, cb) => cb(null);

            wfc._displayMessagesFallback(err => {
                assert.ifError(err);
                assert.ok(marked);
                assert.equal(
                    wfc.client.term.writes.join(''),
                    `bob: ${USER_TEXT_CLEAN}\r\n\r\n`
                );
                return done();
            });
        });

        it('task result line: one row, no cursor movement', function () {
            const wfc = makeWfc();
            wfc._writeTasksLine({ row: 20, col: 1 }, `Failed: ${USER_TEXT}\r\nmore`);
            const out = wfc.client.term.writes.join('');
            assert.equal(out, `Failed: ${USER_TEXT_CLEAN}more`);
        });
    });

    describe('upload', function () {
        let UploadModule;
        before(() => {
            UploadModule = require('../core/upload.js').getModule;
        });

        function makeUpload() {
            const upload = Object.create(UploadModule.prototype);
            upload.client = { term: makeTerm() };
            upload.menuConfig = { config: {} };
            upload.hasProcessingArt = false;
            upload.scanStatus = { indicatorPos: 0 };
            return upload;
        }

        it('scan step without art: the file name is cleaned', function () {
            const upload = makeUpload();
            upload.updateScanStepInfoViews({ step: 'start', fileName: USER_TEXT });
            assert.equal(
                upload.client.term.writes.join(''),
                `Scanning ${USER_TEXT_CLEAN}`
            );
        });

        it('duplicates without art: one row per file, cleaned', function (done) {
            const upload = makeUpload();
            upload.prepViewControllerWithArt = (name, formId, opts, cb) =>
                cb(new Error('no art'));
            upload.pausePrompt = (opts, cb) => cb();
            upload.displayDupesPage(
                [{ hiddenDupe: true, fileName: `${USER_TEXT}\r\nb.zip` }],
                err => {
                    assert.ifError(err);
                    const writes = upload.client.term.writes;
                    assert.equal(
                        writes[writes.length - 1],
                        `${USER_TEXT_CLEAN}b.zip @ this board\n`
                    );
                    return done();
                }
            );
        });
    });

    describe('interrupts', function () {
        let Theme;
        let getThemeArt;
        before(() => {
            Theme = require('../core/theme.js');
            getThemeArt = Theme.getThemeArt;
            Theme.getThemeArt = (opts, cb) => cb(null, { data: `[${opts.name}]` });
        });
        after(() => {
            Theme.getThemeArt = getThemeArt;
        });

        it('node message with header art: the message is cleaned', function (done) {
            const NodeMessageModule = require('../core/node_msg.js').getModule;
            const mod = Object.create(NodeMessageModule.prototype);
            mod.config = {
                art: { header: 'NMHDR' },
                messageFormat: '{message}',
                dateTimeFormat: 'L',
            };
            mod.client = {
                node: 2,
                user: { username: 'bob', userId: 1, properties: { real_name: 'Bob' } },
            };
            mod.createInterruptItem(USER_TEXT, (err, item) => {
                assert.ifError(err);
                assert.equal(item.contents, `[NMHDR]\r\n${USER_TEXT_CLEAN}\r\n`);
                return done();
            });
        });

        it('achievement with header art: user fields are cleaned', function (done) {
            const { Achievements } = require('../core/achievement.js');
            const achievements = Object.create(Achievements.prototype);
            achievements.config = { get: () => ({}) };
            const info = {
                achievementTag: 'seen',
                achievement: { data: {} },
                details: {
                    title: 'Seen',
                    text: 'from {userLocation}',
                    points: 5,
                    art: { localHeader: 'ACHDR' },
                },
                client: {
                    node: 1,
                    currentTheme: { helpers: { getDateTimeFormat: () => 'L' } },
                },
                user: {
                    username: 'bob',
                    userId: 1,
                    realName: () => 'Bob',
                    properties: { location: USER_TEXT },
                },
                timestamp: Date.now(),
            };
            achievements.createAchievementInterruptItems(info, (err, items) => {
                assert.ifError(err);
                const contents = items.local.contents;
                assert.ok(contents.startsWith('[ACHDR]\r\n'), contents);
                assert.ok(contents.includes(USER_TEXT_CLEAN), contents);
                assert.ok(!contents.includes(`${ESC}[2J`), contents);
                assert.ok(!contents.includes(`${ESC}[5A`), contents);
                return done();
            });
        });

        it('interrupt text: cleaned as it is written', function (done) {
            const UserInterruptQueue = require('../core/user_interrupt_queue.js');
            const client = {
                node: 1,
                user: {},
                term: makeTerm(),
                log: { trace: () => {}, warn: () => {}, debug: () => {} },
                currentMenuModule: null,
            };
            client.interruptQueue = new UserInterruptQueue(client);
            client.interruptQueue.displayWithItem(
                { text: USER_TEXT, pause: false },
                err => {
                    assert.ifError(err);
                    assert.equal(
                        client.term.writes.join(''),
                        `${USER_TEXT_CLEAN}\r\n\r\n`
                    );
                    return done();
                }
            );
        });
    });
});
