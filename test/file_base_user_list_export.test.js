'use strict';

const { strict: assert } = require('assert');

describe('file list export status', function () {
    let FileEntry;
    let FileArea;
    let Module;
    let TextView;
    let saved;
    const NAME = 'a|UN{UN}.zip';

    before(function () {
        FileEntry = require('../core/file_entry.js');
        FileArea = require('../core/file_base_area.js');
        Module = require('../core/file_base_user_list_export.js').getModule;
        ({ TextView } = require('../core/text_view.js'));

        saved = {
            findFiles: FileEntry.findFiles,
            load: FileEntry.prototype.load,
            getFileAreaByTag: FileArea.getFileAreaByTag,
        };

        FileEntry.findFiles = (filter, cb) => cb(null, [1]);
        FileEntry.prototype.load = function (id, cb) {
            this.fileName = NAME;
            this.areaTag = 'x';
            this.desc = 'd';
            this.meta = { byte_size: 1 };
            this.hashTags = new Set();
            this.uploadTimestamp = new Date(0);
            return cb(null);
        };
        FileArea.getFileAreaByTag = () => ({ name: 'n', desc: 'd' });
    });

    after(function () {
        FileEntry.findFiles = saved.findFiles;
        FileEntry.prototype.load = saved.load;
        FileArea.getFileAreaByTag = saved.getFileAreaByTag;
    });

    it('shows a file name as written', function (done) {
        const handlers = {};
        const client = {
            user: { username: 'viewer', isSysOp: () => true },
            term: {
                termWidth: 80,
                termHeight: 25,
                outputEncoding: 'cp437',
                write: () => {},
                rawWrite: () => {},
            },
            acs: { hasFileAreaRead: () => true },
            log: { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {} },
            stopIdleMonitor: () => {},
            on: (name, handler) => (handlers[name] = handler),
            removeListener: () => {},
        };
        const status = new TextView({
            client,
            id: 1,
            position: { row: 1, col: 1 },
            dimens: { width: 70 },
        });
        const shown = [];
        const view = {
            setText: (text, redraw, options) => {
                status.setText(text, false, options);
                shown.push(status.getData());
                if (text.startsWith('Processing')) {
                    handlers['key press'](null, { name: 'escape' });
                }
            },
        };

        const mod = Object.create(Module.prototype);
        mod.client = client;
        mod.config = {
            filterCriteria: { areaTag: 'x' },
            templates: { header: __filename, entry: __filename },
        };
        mod.viewControllers = {
            main: { getView: id => (1 === id ? view : null) },
        };
        mod.updateCustomViewTextsWithFilter = () => {};

        mod.prepareList(() => {
            assert.ok(shown.includes(`Processing ${NAME}`), shown.join('\n'));
            return done();
        });
    });
});
