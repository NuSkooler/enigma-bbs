'use strict';

const { strict: assert } = require('assert');
const { EventEmitter } = require('events');

const configModule = require('../core/config.js');

const MessageBaseOfflineExport = require('../core/message_base_offline_export.js');
const QWKExport = require('../core/message_base_qwk_export.js').getModule;
const BlueWaveExport = require('../core/message_base_bluewave_export.js').getModule;

//
//  The module is exercised through its prototype: constructing it wants a live
//  menu stack and a file area, and none of this touches either.
//
function makeModule(Module, { properties = {}, config = {} } = {}) {
    const mod = Object.create(Module.prototype);
    mod.config = config;
    mod.tempPacketDir = '/tmp/does-not-matter';
    mod.client = {
        user: {
            getProperty: name => properties[name],
        },
    };
    return mod;
}

//  a stand-in for a packet writer, which is an EventEmitter either way
class FakeWriter extends EventEmitter {
    constructor(outcome) {
        super();
        this.outcome = outcome;
    }

    finish() {
        process.nextTick(() => {
            if ('error' === this.outcome) {
                return this.emit('error', new Error('archiver failed'));
            }
            this.emit('packet', { path: '/tmp/ENIGMA.QWK', stats: { size: 42 } });
            this.emit('finished');
        });
    }
}

describe('offline packet export', () => {
    //
    //  A writer that fails while finishing used to leave the caller sitting on
    //  the export screen: the only 'error' handler recorded the failure and
    //  the step waited on 'finished', which never came.
    //
    it('ends the wait when the writer fails while finishing', done => {
        const mod = makeModule(MessageBaseOfflineExport);
        mod._finishPacket(new FakeWriter('error'), err => {
            assert.ok(err, 'expected an error');
            assert.equal(err.message, 'archiver failed');
            done();
        });
    });

    it('hands back the packet when the writer finishes', done => {
        const mod = makeModule(MessageBaseOfflineExport);
        mod._finishPacket(new FakeWriter('ok'), (err, packetInfo) => {
            assert.equal(err, null);
            assert.equal(packetInfo.path, '/tmp/ENIGMA.QWK');
            done();
        });
    });

    it('answers only once, however many events arrive', done => {
        const mod = makeModule(MessageBaseOfflineExport);
        const writer = new FakeWriter('ok');
        let calls = 0;

        mod._finishPacket(writer, () => {
            calls += 1;
        });

        setTimeout(() => {
            writer.emit('error', new Error('and then it failed too'));
            assert.equal(calls, 1);
            done();
        }, 10);
    });

    //  the extension is part of what a reader recognizes
    it('keeps the extension the writer chose', () => {
        const mod = makeModule(MessageBaseOfflineExport);
        const name = mod.tempDownloadFileName({ path: '/tmp/work/ENIGMA.MO4' });
        assert.ok(name.endsWith('.MO4'), name);
        assert.equal(name.length, 8 + '.MO4'.length);
    });

    it('falls back to the format defaults when the caller has chosen nothing', () => {
        const mod = makeModule(QWKExport);
        assert.deepEqual(mod._getUserExportOptions(), {
            enableQWKE: true,
            enableHeadersExtension: true,
            enableAtKludges: true,
            archiveFormat: 'application/zip',
        });
    });

    it('reads the options the caller has stored', () => {
        const mod = makeModule(QWKExport, {
            properties: { qwk_export_options: '{"archiveFormat":"application/x-7z"}' },
        });
        assert.deepEqual(mod._getUserExportOptions(), {
            archiveFormat: 'application/x-7z',
        });
    });

    //  one list for every format; where each area starts is its lastread
    it('reads the areas the caller has stored', done => {
        const mod = makeModule(QWKExport, {
            properties: {
                offline_mail_msg_areas: JSON.stringify([{ areaTag: 'general' }]),
            },
        });

        mod._getUserExportAreas((err, areas) => {
            assert.ifError(err);
            assert.deepEqual(areas, [{ areaTag: 'general' }]);
            done();
        });
    });

    //  a format that supplies none of them cannot export, and says so
    it('requires a format to name itself and its writer', () => {
        const mod = makeModule(MessageBaseOfflineExport);
        assert.throws(() => mod.packetFormatName, /packetFormatName/);
        assert.throws(() => mod.userProperties, /userProperties/);
        assert.throws(() => mod.createPacketWriter({}), /createPacketWriter/);
    });

    //
    //  The hook whose breakage is silent: a writer built without the board's
    //  packet ID produces a packet named for the wrong system rather than an
    //  error.
    //
    it('hands the packet ID to the writer it builds', () => {
        const mod = makeModule(QWKExport, { config: { bbsID: 'TESTBBS' } });
        const writer = mod.createPacketWriter({ user: null });
        assert.equal(writer.options.bbsID, 'TESTBBS');
        writer.temptmp.cleanup(); //  the constructor tracks a session of its own
    });

    //  a menu whose art carries neither view is a format's own business
    it('asks for the status and progress views by default', () => {
        assert.deepEqual(makeModule(MessageBaseOfflineExport).requiredViewIds(), [1, 2]);
    });

    //
    //  A missing hook used to surface from inside a callback, after the idle
    //  monitor was stopped and a key press listener attached, leaving the
    //  session wedged with neither undone.
    //
    it('names the hook a format forgot, before the export starts', () => {
        class Incomplete extends MessageBaseOfflineExport {
            get packetFormatName() {
                return 'Incomplete';
            }
            get userProperties() {
                return { ExportOptions: 'x', ExportAreas: 'y' };
            }
            noResultsMenuName() {
                return 'x';
            }
        }

        const missing = makeModule(Incomplete)._missingHook();
        assert.ok(missing, 'expected a missing hook');
        assert.match(missing.message, /createPacketWriter/);

        assert.match(
            makeModule(MessageBaseOfflineExport)._missingHook().message,
            /packetFormatName/
        );
        assert.equal(makeModule(QWKExport)._missingHook(), null);
    });

    it('carries the QWK names through to the base', () => {
        const mod = makeModule(QWKExport);
        assert.equal(mod.packetFormatName, 'QWK');
        assert.deepEqual(mod.userProperties, {
            ExportOptions: 'qwk_export_options',
        });
    });
});

//
//  The export flow itself. The public area walk needs a live message base, so
//  what this reaches is the caller's private mail and everything after it:
//  the writer's start and finish, the counting, the delivery and the export
//  high-water mark.
//
describe('offline packet export flow', () => {
    const Message = require('../core/message.js');

    //
    //  Message is required as an object, so its statics can be stood in for.
    //  The originals are captured ONCE here, at require time: capturing them
    //  inside the factory would grab a stub the moment one test patched twice,
    //  and afterEach would then restore the stub for every later test file.
    //
    const realFindMessages = Message.findMessages;
    const realLoad = Message.prototype.load;

    afterEach(() => {
        Message.findMessages = realFindMessages;
        Message.prototype.load = realLoad;
    });

    //  a writer that reaches 'ready' and 'finished' the way a real one does
    class FakeWriter extends EventEmitter {
        constructor(startup = 'ready') {
            super();
            this.startup = startup;
            this.messages = [];
            this.finishedIn = null;
        }

        init() {
            process.nextTick(() => {
                if ('error' === this.startup) {
                    return this.emit('error', new Error('no temp directory'));
                }
                this.emit('ready');
                //  a writer that starts and then fails while gathering
                if ('lateError' === this.startup) {
                    process.nextTick(() =>
                        this.emit('error', new Error('the stream closed'))
                    );
                }
            });
        }

        appendMessage(message) {
            this.messages.push(message.subject);
            return true;
        }

        finish(packetDirectory) {
            this.finishedIn = packetDirectory;
            process.nextTick(() => {
                this.emit('packet', { path: '/tmp/TEST.QWK', stats: { size: 7 } });
                this.emit('finished');
            });
        }
    }

    class FakeExport extends MessageBaseOfflineExport {
        get packetFormatName() {
            return 'Test';
        }
        get userProperties() {
            return { ExportOptions: 'test_options', ExportAreas: 'test_areas' };
        }
        noResultsMenuName() {
            return 'testNoResults';
        }
        createPacketWriter() {
            return this.writer;
        }
        prepareAreaForExport(packetWriter, info) {
            this.declared.push(info.areaTag);
            this.declaredInfo.push(info);
        }
    }

    function makeExport(messageIds, { Module = FakeExport, startup = 'ready' } = {}) {
        const mod = Object.create(Module.prototype);
        mod.config = { progBarChar: '▒' };
        mod.writer = new FakeWriter(startup);
        mod.tempPacketDir = '/tmp/packet-work';
        mod.declared = [];
        mod.declaredInfo = [];
        mod.delivered = null;
        mod.status = [];
        mod.warnings = [];
        mod.idle = [];
        mod.persisted = {};
        mod.advanced = null;

        //  the delivery tail wants the file base; the flow above it does not
        mod._deliverPacket = (packetInfo, dir, cb) => {
            mod.delivered = { packetInfo, dir };
            return cb(null, { fileId: 99 });
        };

        //  what would wait for the download; offline_mail_scan_pointers.test.js
        //  covers the wait itself, against a real message base
        mod._advancePointersOnDownload = (fileId, highestIds) => {
            mod.advanced = { fileId, highestIds };
        };

        //  a view that records what it is told, so the progress path runs
        const view = {
            dimens: { width: 10 },
            setText: text => mod.status.push(text),
        };
        mod.viewControllers = { main: { getView: () => view } };
        mod.updateCustomViewTextsWithFilter = () => {};

        mod.client = {
            log: {
                warn: ctx => mod.warnings.push(ctx),
                error: () => {},
            },
            stopIdleMonitor: () => mod.idle.push('stop'),
            startIdleMonitor: () => mod.idle.push('start'),
            on: () => {},
            removeListener: () => {},
            user: {
                userId: 1,
                username: 'testuser',
                getProperty: name =>
                    'offline_mail_msg_areas' === name
                        ? JSON.stringify([{ areaTag: Message.WellKnownAreaTags.Private }])
                        : undefined,
                persistProperty: (name, value, cb) => {
                    mod.persisted[name] = value;
                    return cb(null);
                },
            },
        };

        Message.findMessages = (filter, cb) => {
            mod.lastFilter = filter;
            return cb(null, messageIds);
        };
        Message.prototype.load = function (options, cb) {
            this.subject = `Message ${options.messageId}`;
            return cb(null);
        };

        return mod;
    }

    it('shows a subject in the status as written', done => {
        const { TextView } = require('../core/text_view.js');
        const mod = makeExport([10]);
        const realNow = Date.now;
        let now = realNow();
        Date.now = () => (now += 1000);
        const client = {
            user: { username: 'viewer' },
            term: {
                termWidth: 80,
                termHeight: 25,
                outputEncoding: 'cp437',
                write: () => {},
                rawWrite: () => {},
            },
        };
        const status = new TextView({
            client,
            id: 1,
            position: { row: 1, col: 1 },
            dimens: { width: 70 },
        });
        const shown = [];
        mod.viewControllers.main.getView = () => ({
            dimens: { width: 10 },
            setText: (text, redraw, options) => {
                status.setText(text, false, options);
                shown.push(status.getData());
            },
        });
        Message.prototype.load = function (options, cb) {
            this.subject = 'Hi |UN {UN}';
            return cb(null);
        };

        mod._performExport('/tmp/downloads', err => {
            Date.now = realNow;
            assert.equal(err, null);
            assert.ok(
                shown.some(text => text.startsWith('Hi |UN {UN} (')),
                shown.join('\n')
            );
            return done();
        });
    });

    it('walks the caller private mail into the writer and delivers the packet', done => {
        const mod = makeExport([10, 11, 12]);

        mod._performExport('/tmp/downloads', err => {
            assert.equal(err, null);
            assert.deepEqual(mod.writer.messages, [
                'Message 10',
                'Message 11',
                'Message 12',
            ]);
            assert.equal(mod.lastFilter.privateTagUserId, 1);
            assert.equal(mod.writer.finishedIn, '/tmp/packet-work');
            assert.ok(mod.delivered, 'the packet was delivered');
            assert.equal(mod.delivered.packetInfo.path, '/tmp/TEST.QWK');
            assert.equal(mod.delivered.dir, '/tmp/downloads');
            done();
        });
    });

    //  a format that lists areas in the packet is told about the private one too
    it('declares the private area to the writer', done => {
        const mod = makeExport([10]);
        mod._performExport('/tmp/downloads', () => {
            assert.deepEqual(mod.declared, [Message.WellKnownAreaTags.Private]);
            done();
        });
    });

    //  the hook gets one shape: private mail is a real area, so |area| and
    //  |conf| are populated for it exactly as they are for a public one
    it('hands the private area its area and conference', done => {
        const previousConfig = configModule._pushTestConfig({
            debug: { assertsEnabled: false },
            menus: { cls: false },
            general: { boardName: 'ENiGMA½ BBS' },
            messageConferences: {
                system_internal: {
                    name: 'System Internal',
                    areas: {
                        private_mail: { name: 'Private Mail' },
                    },
                },
            },
        });

        const mod = makeExport([10]);
        mod._performExport('/tmp/downloads', () => {
            configModule._popTestConfig(previousConfig);

            assert.equal(mod.declaredInfo.length, 1);
            const info = mod.declaredInfo[0];
            assert.equal(info.areaTag, Message.WellKnownAreaTags.Private);
            assert.equal(info.area.name, 'Private Mail');
            assert.equal(info.conf.name, 'System Internal');
            done();
        });
    });

    it('tells the caller where the packet went', done => {
        const mod = makeExport([10]);
        mod._performExport('/tmp/downloads', () => {
            assert.match(
                mod.status[mod.status.length - 1],
                /A Test packet has been placed in your download queue/
            );
            done();
        });
    });

    //  a stopped idle monitor that is never restarted leaves a node that
    //  cannot time out
    it('restarts the idle monitor whatever happens', done => {
        const mod = makeExport([10]);
        mod._performExport('/tmp/downloads', () => {
            assert.deepEqual(mod.idle, ['stop', 'start']);
            done();
        });
    });

    //
    //  Nothing is recorded when the packet is queued: the caller may never
    //  download it. What each area's pointer moves to once they do is handed
    //  to the wait, keyed to the queued file.
    //
    it('holds where each area got to until the packet is downloaded', done => {
        const mod = makeExport([10, 12, 11]);
        mod._performExport('/tmp/downloads', () => {
            assert.deepEqual(mod.persisted, {}, 'nothing stored at export');
            assert.deepEqual(mod.advanced, {
                fileId: 99,
                highestIds: { [Message.WellKnownAreaTags.Private]: 12 },
            });
            done();
        });
    });

    //  private mail is found by user, from the pointer reading it online keeps
    it('finds private mail newer than the caller lastread, oldest first', done => {
        const mod = makeExport([10]);
        mod._performExport('/tmp/downloads', () => {
            assert.equal(mod.lastFilter.privateTagUserId, 1);
            assert.equal(typeof mod.lastFilter.newerThanMessageId, 'number');
            assert.equal(mod.lastFilter.sort, 'messageId');
            assert.equal(mod.lastFilter.order, 'ascending');
            assert.equal(mod.lastFilter.newerThanTimestamp, undefined);
            done();
        });
    });

    it('waits for no download when there was nothing to pack', done => {
        const mod = makeExport([]);
        mod._performExport('/tmp/downloads', () => {
            assert.equal(mod.advanced, null);
            done();
        });
    });

    //  nothing to export is not an error the caller should see
    it('says so, and does not deliver a packet, when there is nothing to export', done => {
        const mod = makeExport([]);
        mod._performExport('/tmp/downloads', err => {
            assert.equal(err, null, 'swallowed rather than raised');
            assert.equal(mod.delivered, null);
            assert.match(mod.status[mod.status.length - 1], /No messages to export/);
            done();
        });
    });

    //
    //  A writer that fails to start used to leave the caller on the export
    //  screen: the error handler recorded the failure and the step went on
    //  waiting for 'ready'.
    //
    it('ends the export when the writer fails to start', done => {
        const mod = makeExport([10], { startup: 'error' });
        mod._performExport('/tmp/downloads', err => {
            assert.ok(err, 'expected an error');
            assert.equal(err.message, 'no temp directory');
            assert.equal(mod.delivered, null);
            assert.deepEqual(mod.idle, ['stop', 'start'], 'and cleans up after itself');
            done();
        });
    });

    //
    //  The writer's error handler answers the step that started it. Once the
    //  step has been answered a later failure must not answer it again: the
    //  waterfall would run its next step twice.
    //
    it('answers the start of the export once, even if the writer fails later', done => {
        const mod = makeExport([10], { startup: 'lateError' });
        let calls = 0;

        mod._performExport('/tmp/downloads', () => {
            calls += 1;
        });

        setTimeout(() => {
            assert.equal(calls, 1);
            done();
        }, 50);
    });

    //
    //  finish() removes the writer's work directory. An export that ends
    //  before it gets there -- canceled, or an area that could not be read --
    //  left it in the temp dir until the board was next shut down cleanly.
    //
    describe("the writer's work directory", () => {
        function withTrackedTemp(mod) {
            mod.writer.cleanups = 0;
            mod.writer.temptmp = { cleanup: () => (mod.writer.cleanups += 1) };
            //  the real writers close their streams, then clean up
            mod.writer.abort = cb => {
                mod.writer.temptmp.cleanup();
                return cb(null);
            };
            return mod;
        }

        it('is removed when the export ends before the packet is finished', done => {
            const mod = withTrackedTemp(makeExport([10]));
            Message.findMessages = (filter, cb) => cb(new Error('the area went away'));

            mod._performExport('/tmp/downloads', err => {
                assert.ok(err, 'expected an error');
                assert.equal(mod.writer.finishedIn, null, 'precondition: never finished');
                assert.equal(mod.writer.cleanups, 1);
                done();
            });
        });

        it('falls back to the old cleanup for a writer without abort()', done => {
            const mod = withTrackedTemp(makeExport([10]));
            delete mod.writer.abort;
            Message.findMessages = (filter, cb) => cb(new Error('the area went away'));

            mod._performExport('/tmp/downloads', err => {
                assert.ok(err, 'expected an error');
                assert.equal(mod.writer.cleanups, 1);
                done();
            });
        });

        it('is left to finish() once the packet has been finished', done => {
            const mod = withTrackedTemp(makeExport([10]));

            mod._performExport('/tmp/downloads', err => {
                assert.equal(err, null);
                assert.ok(mod.writer.finishedIn, 'precondition: finished');
                assert.equal(mod.writer.cleanups, 0, 'not cleaned a second time');
                done();
            });
        });
    });

    it('logs a warning the writer raises', done => {
        const mod = makeExport([10]);
        mod.writer.once('ready', () =>
            mod.writer.emit('warning', new Error('an area was too large'))
        );

        mod._performExport('/tmp/downloads', () => {
            assert.equal(mod.warnings.length, 1);
            assert.equal(mod.warnings[0].warning.message, 'an area was too large');
            done();
        });
    });

    //
    //  A format missing a hook has to fail before the export touches the
    //  session: past that point the idle monitor is stopped and a key press
    //  listener is attached, and neither is undone by a throw.
    //
    it('refuses a format that has not supplied its hooks, before it starts', done => {
        class Incomplete extends MessageBaseOfflineExport {
            get packetFormatName() {
                return 'Incomplete';
            }
            get userProperties() {
                return { ExportOptions: 'x', ExportAreas: 'y' };
            }
            noResultsMenuName() {
                return 'x';
            }
        }

        const mod = makeExport([10], { Module: Incomplete });
        mod._performExport('/tmp/downloads', err => {
            assert.ok(err, 'expected an error');
            assert.match(err.message, /createPacketWriter/);
            assert.deepEqual(mod.idle, [], 'the idle monitor was never stopped');
            assert.equal(mod.delivered, null);
            done();
        });
    });
});

//
//  The Blue Wave format's own hooks. The flow above them is covered by the
//  fake format elsewhere in this file; what is checked here is that this
//  subclass fills every hook the flow calls, since a missing one is only
//  discovered when a caller tries to export.
//
describe('Blue Wave export format', () => {
    it('names itself and the properties it stores under', () => {
        const mod = makeModule(BlueWaveExport);
        assert.equal(mod.packetFormatName, 'Blue Wave');
        assert.deepEqual(mod.userProperties, {
            ExportOptions: 'bluewave_export_options',
        });
    });

    it('supplies every hook the flow requires', () => {
        assert.equal(makeModule(BlueWaveExport)._missingHook(), null);
    });

    //  no art ships for this format, so it must not ask the menu for views
    it('asks for no views, unlike the default', () => {
        assert.deepEqual(makeModule(BlueWaveExport).requiredViewIds(), []);
        assert.deepEqual(makeModule(MessageBaseOfflineExport).requiredViewIds(), [1, 2]);
    });

    it('hands the packet ID to the writer it builds', () => {
        const mod = makeModule(BlueWaveExport, { config: { bbsID: 'TESTBBS' } });
        const writer = mod.createPacketWriter({ user: null });
        assert.equal(writer.options.bbsID, 'TESTBBS');
        writer.temptmp.cleanup(); //  the constructor tracks a session of its own
    });

    //
    //  Blue Wave lists every area the caller can reach, not only those with
    //  new mail, so the hook has to reach the writer for an area that never
    //  produces a message.
    //
    it('declares an area to the writer by tag, as scanning', () => {
        const declared = [];
        makeModule(BlueWaveExport).prepareAreaForExport(
            { addArea: (areaTag, opts) => declared.push([areaTag, opts.scanning]) },
            { areaTag: 'general', area: { name: 'General' }, conf: { name: 'Local' } }
        );
        assert.deepEqual(declared, [['general', true]]);
    });

    //
    //  A reader can only turn on an area its packet listed, so every area the
    //  caller can see is listed -- the ones they have not selected without
    //  INF_SCANNING. Listing only the selected ones would let a caller drop
    //  an area offline and never get it back.
    //
    describe('listing areas the caller has not selected', () => {
        const { WellKnownConfTags } = require('../core/message_const.js');

        let previousConfig;
        before(() => {
            previousConfig = configModule._pushTestConfig({
                debug: { assertsEnabled: false },
                menus: { cls: false },
                general: { boardName: 'Test Board' },
                messageConferences: {
                    [WellKnownConfTags.SystemInternal]: {
                        name: 'System Internal',
                        areas: { private_mail: { name: 'Private Mail' } },
                    },
                    local: {
                        name: 'Local',
                        areas: {
                            general: { name: 'General Chat' },
                            fido_tech: { name: 'FidoNet Tech' },
                            fido_quiet: { name: 'FidoNet Quiet' },
                            secret: { name: 'Sysops Only', secret: true },
                        },
                    },
                },
            });
        });
        after(() => configModule._popTestConfig(previousConfig));

        it('lists every area the caller can see, in board order', () => {
            const mod = makeModule(BlueWaveExport);
            mod.client.acs = {
                hasMessageConfRead: () => true,
                hasMessageAreaRead: area => !area.secret,
            };

            const declared = [];
            mod.prepareExport(
                { addArea: (areaTag, opts) => declared.push([areaTag, opts.scanning]) },
                {
                    exportAreas: [{ areaTag: 'fido_tech' }, { areaTag: 'private_mail' }],
                }
            );
            assert.deepEqual(declared, [
                ['general', false],
                ['fido_tech', true],
                ['fido_quiet', false],
                ['private_mail', true],
            ]);
        });
    });
});

//
//  A canceled export used to remove the writer's work directory with its
//  output streams still open: a leaked file descriptor everywhere, and a
//  directory that would not go on Windows.
//
describe('offline packet writer abort()', () => {
    const fs = require('fs');
    //
    //  Other suites evict modules from the require cache, so the StatLog this
    //  file holds may not be the one the writers hold. Load a private copy of
    //  all three, with StatLog stubbed (it wants a database), and drop them
    //  again afterwards so no other suite sees the stub.
    //
    const privateModules = ['stat_log', 'qwk_mail_packet', 'bluewave_mail_packet'].map(
        n => require.resolve(`../core/${n}.js`)
    );
    let QWKPacketWriter;
    let BlueWavePacketWriter;

    const savedModules = {};
    before(() => {
        privateModules.forEach(m => {
            savedModules[m] = require.cache[m];
            delete require.cache[m];
        });
        const StatLog = require('../core/stat_log.js');
        StatLog.init = cb => cb(null);
        StatLog.getSystemStat = () => 'SysOp Name';
        ({ QWKPacketWriter } = require('../core/qwk_mail_packet.js'));
        ({ BlueWavePacketWriter } = require('../core/bluewave_mail_packet.js'));
    });
    //  put back what other suites had loaded, so they keep their instances
    after(() =>
        privateModules.forEach(m => {
            if (savedModules[m]) {
                require.cache[m] = savedModules[m];
            } else {
                delete require.cache[m];
            }
        })
    );

    const user = { username: 'testuser', realName: () => 'Test User' };

    const makers = {
        QWK: {
            make: () =>
                new QWKPacketWriter({
                    bbsID: 'ENIGMA',
                    user,
                    enableHeadersExtension: true,
                }),
            streams: w => [w.messagesStream, w.headersDatStream],
        },
        'Blue Wave': {
            make: () => new BlueWavePacketWriter({ bbsID: 'ENIGMA', user }),
            streams: w => [w.datStream],
        },
    };

    Object.entries(makers).forEach(([name, { make, streams }]) => {
        it(`${name}: closes every stream, then removes the work directory`, done => {
            const writer = make();
            writer.once('error', done);
            writer.once('ready', () => {
                const open = streams(writer);
                assert.ok(open.length >= 1);
                open.forEach(ws => assert.ok(ws, 'precondition: stream open'));
                const workDir = writer.workDir;
                assert.ok(fs.existsSync(workDir), 'precondition: work dir');

                writer.abort(err => {
                    assert.equal(err, null);
                    open.forEach(ws => {
                        assert.ok(ws.destroyed, 'destroyed');
                        assert.ok(ws.closed, 'file handle closed');
                    });
                    //  the removal is started, not waited on
                    const deadline = Date.now() + 2000;
                    const gone = () => {
                        if (!fs.existsSync(workDir)) {
                            return done();
                        }
                        if (Date.now() > deadline) {
                            return done(new Error('work dir not removed'));
                        }
                        setTimeout(gone, 10);
                    };
                    gone();
                });
            });
            writer.init();
        });

        it(`${name}: abort() twice, or before init(), is harmless`, done => {
            const writer = make();
            writer.abort(() => writer.abort(done));
        });

        it(`${name}: abort() calls back even when the cleanup never does`, done => {
            //  temptmp does not call back when a delete fails (EBUSY on Windows)
            const writer = make();
            const realTemp = writer.temptmp;
            let cleanups = 0;
            writer.temptmp = { cleanup: () => (cleanups += 1) };
            writer.abort(err => {
                assert.equal(err, null);
                assert.equal(cleanups, 1);
                realTemp.cleanup();
                done();
            });
        });
    });
});
