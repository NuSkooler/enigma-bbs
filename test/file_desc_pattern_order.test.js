'use strict';

const { strict: assert } = require('assert');

//  findEntryByPatterns() picks the description file out of an archive: the
//  shallowest entry, then the pattern order, then the archive order
describe('findEntryByPatterns()', () => {
    let find;

    //  file_base_area captures config, the file DB and the logger when first
    //  required: load it here, not at the top of the file
    before(() => {
        find = require('../core/file_base_area.js').findEntryByPatterns;
    });

    const entries = names => names.map(fileName => ({ fileName }));
    const pick = (names, patterns) => {
        const e = find(entries(names), patterns);
        return e ? e.fileName : undefined;
    };
    const PATTERNS = ['^.*FILE_ID\\.ANS$', '^.*FILE_ID\\.DIZ$'];

    it('prefers an earlier pattern over an earlier archive entry', () => {
        assert.equal(
            pick(['FILE_ID.DIZ', 'a.exe', 'FILE_ID.ANS'], PATTERNS),
            'FILE_ID.ANS'
        );
        assert.equal(pick(['FILE_ID.ANS', 'FILE_ID.DIZ'], PATTERNS), 'FILE_ID.ANS');
        assert.equal(
            pick(['FILE_ID.ANS', 'FILE_ID.DIZ'], PATTERNS.slice().reverse()),
            'FILE_ID.DIZ'
        );
    });

    it('falls to a later pattern when an earlier one matches nothing', () => {
        assert.equal(pick(['a.exe', 'file_id.diz'], PATTERNS), 'file_id.diz');
    });

    it('prefers the shallowest entry for a pattern', () => {
        assert.equal(
            pick(
                ['node_modules/x/FILE_ID.DIZ', 'a/FILE_ID.DIZ', 'FILE_ID.DIZ'],
                PATTERNS
            ),
            'FILE_ID.DIZ'
        );
        assert.equal(
            pick(['deep/er/FILE_ID.DIZ', 'one/FILE_ID.DIZ'], PATTERNS),
            'one/FILE_ID.DIZ'
        );
    });

    it('keeps archive order among entries of the same depth', () => {
        assert.equal(pick(['b/FILE_ID.DIZ', 'a/FILE_ID.DIZ'], PATTERNS), 'b/FILE_ID.DIZ');
    });

    it('lets a root entry of a later pattern beat a nested one of an earlier', () => {
        assert.equal(pick(['sub/FILE_ID.ANS', 'FILE_ID.DIZ'], PATTERNS), 'FILE_ID.DIZ');
    });

    it('uses pattern order among entries of the same depth', () => {
        assert.equal(
            pick(['sub/FILE_ID.DIZ', 'sub/FILE_ID.ANS', 'other/x.txt'], PATTERNS),
            'sub/FILE_ID.ANS'
        );
    });

    it('counts backslashes as separators', () => {
        assert.equal(
            pick(['sub\\dir\\FILE_ID.DIZ', 'sub\\FILE_ID.DIZ'], PATTERNS),
            'sub\\FILE_ID.DIZ'
        );
        assert.equal(
            pick(['a\\b/FILE_ID.DIZ', 'a/FILE_ID.DIZ'], PATTERNS),
            'a/FILE_ID.DIZ'
        );
        assert.equal(pick(['sub\\FILE_ID.DIZ', 'FILE_ID.DIZ'], PATTERNS), 'FILE_ID.DIZ');
    });

    it('finds nothing without a match or without patterns', () => {
        assert.equal(pick(['a.exe', 'README'], PATTERNS), undefined);
        assert.equal(pick([], PATTERNS), undefined);
        assert.equal(pick(['FILE_ID.DIZ'], []), undefined);
        assert.equal(pick(['FILE_ID.DIZ'], undefined), undefined);
    });
});
