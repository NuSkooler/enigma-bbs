'use strict';

const { strict: assert } = require('assert');
const fs = require('fs');
const os = require('os');
const paths = require('path');

const { ANSIEscapeParser } = require('../core/ansi_escape_parser.js');
const { parserThrowsOn } = require('./helpers/parser_throws.js');

//
//  exportFileList(): a file description that holds ANSI is rendered to ASCII;
//  one that cannot be rendered is listed without its escape sequences, not
//  dropped and not with them.
//

describe('exportFileList() descriptions', function () {
    let exportFileList;
    let FileEntry;
    let FileArea;
    let tmp;
    let template;
    let saved;
    const DEFAULT_DESC = '\x1b[1mplain \x1b[0m\x1b[1mbold\x1b[0m text\r\nsecond line';
    let desc = DEFAULT_DESC;

    before(function () {
        //  late bound: these capture config at load
        FileEntry = require('../core/file_entry.js');
        FileArea = require('../core/file_base_area.js');
        ({ exportFileList } = require('../core/file_base_list_export.js'));

        tmp = fs.mkdtempSync(paths.join(os.tmpdir(), 'enigma-listexport-'));
        template = paths.join(tmp, 'entry.asc');
        fs.writeFileSync(template, '{fileName}\n  {fileDesc}');

        saved = {
            findFiles: FileEntry.findFiles,
            load: FileEntry.prototype.load,
            getFileAreaByTag: FileArea.getFileAreaByTag,
        };

        FileEntry.findFiles = (filter, cb) => cb(null, [1]);
        FileEntry.prototype.load = function (id, cb) {
            this.fileName = 'A.ZIP';
            this.areaTag = 'x';
            this.desc = desc;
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
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    afterEach(function () {
        desc = DEFAULT_DESC;
    });

    const run = () =>
        new Promise((resolve, reject) => {
            exportFileList({}, { entryTemplate: template }, (err, body) =>
                err ? reject(err) : resolve(body)
            );
        });

    it('renders an ANSI description to ASCII', async function () {
        const body = await run();
        assert.ok(body.includes('plain bold text'), body);
        assert.ok(!body.includes('\x1b'), body);
    });

    it('lists a description that could not be rendered, without escape sequences', async function () {
        const restore = parserThrowsOn(ANSIEscapeParser, 'm');
        let body;
        try {
            body = await run();
        } finally {
            restore();
        }
        assert.ok(body.includes('plain bold text'), body);
        assert.ok(body.includes('second line'), body);
        assert.ok(!body.includes('\x1b'), body);
    });

    //  #1248
    it('lists a description of nothing but control sequences as empty, not as it is', async function () {
        desc = '\x1b[1;5r'.repeat(4) + '\x1b]0;title\x07';
        const body = await run();
        assert.ok(!body.includes('title'), body);
        assert.ok(!body.includes('\x07') && !body.includes('\x1b'), body);
    });

    it('lists a description that could not be rendered without its other controls', async function () {
        desc =
            '\x1b[1mplain \x1b[0m\x1b[1mbold\x1b[0m\x1b]0;title\x07 text\x0c\r\nsecond line';
        const restore = parserThrowsOn(ANSIEscapeParser, 'm');
        let body;
        try {
            body = await run();
        } finally {
            restore();
        }
        assert.ok(body.includes('plain bold text'), body);
        assert.ok(!body.includes('title') && !body.includes('\x07'), body);
        assert.ok(!body.includes('\x0c') && !body.includes('\x1b'), body);
    });
});
