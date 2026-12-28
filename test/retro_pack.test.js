'use strict';

//
//  The retro scene pack (.github/scripts/retro-pack.js): naming, templates,
//  entry order, timestamps and determinism, and -- what the pack is for --
//  that ENiGMA's own upload scan takes FILE_ID.DIZ (or FILE_ID.ANS) as the
//  description and ENIGMA.NFO as the long description. The source tree is in
//  the inner ENIGMA.ZIP, which EXTRACT.SH unpacks; that is run for real.
//
//  Packs are built from a small git repository and template directory made
//  here, so nothing depends on retro-release/ holding ENIGMA.DOC. The scan
//  lists and extracts with unzip, as a board does; without it those cases are
//  skipped.
//

const { strict: assert } = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const paths = require('path');
const zlib = require('zlib');
const iconv = require('iconv-lite');
const Database = require('better-sqlite3');

const configModule = require('../core/config.js');
const configDefault = require('../core/config_default.js');
const dbModule = require('../core/database.js');
const loggerModule = require('../core/logger.js');

const RetroPack = require('../.github/scripts/retro-pack.js');
const { skipWithoutSymlinks } = require('./helpers/symlinks.js');
const {
    PackError,
    packName,
    nodeRequirement,
    releaseTime,
    stripSauce,
    normalizeText,
    substituteTokens,
    validateText,
    renderTemplate,
    packFiles,
    buildPack,
} = RetroPack;

const SCRIPT = paths.join(__dirname, '..', '.github', 'scripts', 'retro-pack.js');
const REAL_SRC = paths.join(__dirname, '..', 'retro-release');

//  2026-12-01 21:15:42 UTC: a different day in UTC than in the Americas
const COMMIT_DATE = '2026-12-01T21:15:42Z';
const COMMIT_EPOCH = Date.parse(COMMIT_DATE) / 1000;

const cp437 = s => iconv.encode(s, 'cp437');
const lf = lines => cp437(lines.map(l => `${l}\n`).join(''));

function haveCmd(cmd) {
    return 0 === spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status;
}

function run(cmd, args, opts = {}) {
    const res = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
    if (0 !== res.status) {
        throw new Error(`${cmd} ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
    }
    return res.stdout;
}

//  A git repository with one commit at COMMIT_DATE, holding a source tree with
//  the things the pack must handle: README files, an executable, an
//  export-ignored file and a retro-release/ directory.
function makeRepo(dir) {
    const files = {
        'package.json': JSON.stringify({
            name: 'enigma-bbs',
            version: '0.7.0',
            engines: { node: '>=22' },
        }),
        'README.md': 'The repository README\n',
        'docs/README.md': 'A nested README\n',
        'core/a.js': 'module.exports = 1;\n',
        'main.js': '#!/usr/bin/env node\n',
        'oputil.js': '#!/usr/bin/env node\n',
        'misc/install.sh': '#!/bin/sh\n',
        'dev_only.txt': 'not for the release\n',
        '.gitattributes': '/dev_only.txt export-ignore\n',
        'retro-release/ENIGMA.WPD': 'WordPerfect source',
        'retro-release/FILE_ID.DIZ': 'committed DIZ\n',
    };
    Object.entries(files).forEach(([name, data]) => {
        const path = paths.join(dir, name);
        fs.mkdirSync(paths.dirname(path), { recursive: true });
        fs.writeFileSync(path, data);
    });
    fs.chmodSync(paths.join(dir, 'main.js'), 0o755);
    fs.chmodSync(paths.join(dir, 'oputil.js'), 0o755);
    fs.chmodSync(paths.join(dir, 'misc/install.sh'), 0o755);

    const env = {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
        GIT_AUTHOR_DATE: COMMIT_DATE,
        GIT_COMMITTER_DATE: COMMIT_DATE,
    };
    run('git', ['init', '-q', dir], { env });
    //  the pack is built with the machine's own git settings
    run('git', ['-C', dir, 'config', 'core.autocrlf', 'false'], { env });
    run('git', ['-C', dir, 'add', '-A'], { env });
    run('git', ['-C', dir, 'commit', '-q', '-m', 'release'], { env });
}

const DIZ_LINES = [
    'ENiGMA½ v@VERSION@ (@PACK@)',
    'BBS software for telnet/SSH/web',
    'Node.js @NODE@, released @DATE@',
    'Passed through Xibalba!',
];
const NFO_LINES = ['   ENiGMA½ @VERSION@  ── the NFO ──', '', '   Pack: @PACK@'];
const COMMENT_LINES = ['  Call Xibalba BBS!', '  @PACK@ / @DATE@'];

//  A template directory: LF line ends (the builder makes them CR LF), CP437.
//  |ans| adds FILE_ID.ANS and XIBALBA.ANS. The EXTRACT scripts are the real
//  ones from retro-release/, with the wrong line ends for each, as git could
//  leave them: CR LF for EXTRACT.SH, LF for EXTRACT.BAT.
function makeSrc(dir, { ans = false, diz = DIZ_LINES } = {}) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(paths.join(dir, 'FILE_ID.DIZ'), lf(diz));
    fs.writeFileSync(paths.join(dir, 'ENIGMA.NFO'), lf(NFO_LINES));
    fs.writeFileSync(paths.join(dir, 'ZIPCMT.TXT'), lf(COMMENT_LINES));
    //  stands in for the real manual (#1242): copied byte for byte, so no CR
    //  LF fix-up and no token substitution
    fs.writeFileSync(
        paths.join(dir, 'ENIGMA.DOC'),
        Buffer.from('MANUAL @VERSION@\n\f\x01')
    );
    fs.writeFileSync(paths.join(dir, 'ENIGMA.WPD'), 'never in the pack');
    const script = name =>
        fs.readFileSync(paths.join(REAL_SRC, name), 'latin1').split(/\r?\n/);
    fs.writeFileSync(
        paths.join(dir, 'EXTRACT.SH'),
        script('EXTRACT.SH').join('\r\n'),
        'latin1'
    );
    fs.writeFileSync(
        paths.join(dir, 'EXTRACT.BAT'),
        script('EXTRACT.BAT').join('\n'),
        'latin1'
    );
    if (ans) {
        fs.writeFileSync(paths.join(dir, 'FILE_ID.ANS'), ansWithSauce('ANSI DIZ'));
        fs.writeFileSync(paths.join(dir, 'XIBALBA.ANS'), ansWithSauce('board ad'));
    }
}

const ANS_BODY = text => Buffer.from(`\x1b[1;36m${text} @VERSION@\x1b[0m\r\n`, 'latin1');
function ansWithSauce(text) {
    const body = ANS_BODY(text);
    const sauce = Buffer.alloc(128, 0x20);
    sauce.write('SAUCE00', 0, 'latin1');
    sauce.writeUInt32LE(body.length, 90);
    sauce[94] = 1;
    sauce[95] = 1;
    sauce.writeUInt16LE(80, 96);
    sauce.writeUInt16LE(1, 98);
    sauce.fill(0, 100, 106);
    return Buffer.concat([body, Buffer.from([0x1a]), sauce]);
}

//  Just enough of a ZIP reader to check what the builder wrote: entries from
//  the central directory (in order), their DOS stamps, Unix modes and data,
//  and the archive comment.
function readZip(buf) {
    let eocd = buf.length - 22;
    while (eocd >= 0 && 0x06054b50 !== buf.readUInt32LE(eocd)) {
        --eocd;
    }
    assert.ok(eocd >= 0, 'end of central directory record');
    const count = buf.readUInt16LE(eocd + 10);
    let pos = buf.readUInt32LE(eocd + 16);
    const comment = buf.subarray(eocd + 22, eocd + 22 + buf.readUInt16LE(eocd + 20));

    const entries = [];
    for (let i = 0; i < count; ++i) {
        assert.equal(buf.readUInt32LE(pos), 0x02014b50);
        const method = buf.readUInt16LE(pos + 10);
        const time = buf.readUInt16LE(pos + 12);
        const date = buf.readUInt16LE(pos + 14);
        const csize = buf.readUInt32LE(pos + 20);
        const nameLen = buf.readUInt16LE(pos + 28);
        const extraLen = buf.readUInt16LE(pos + 30);
        const commentLen = buf.readUInt16LE(pos + 32);
        const mode = buf.readUInt32LE(pos + 38) >>> 16;
        const local = buf.readUInt32LE(pos + 42);
        const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen);

        const localExtra = buf.readUInt16LE(local + 28);
        const dataStart = local + 30 + buf.readUInt16LE(local + 26) + localExtra;
        const raw = buf.subarray(dataStart, dataStart + csize);
        const data = 8 === method ? zlib.inflateRawSync(raw) : raw;

        entries.push({
            name,
            mode,
            method,
            data,
            extraLen,
            localExtra,
            stamp: {
                year: 1980 + (date >> 9),
                month: (date >> 5) & 0xf,
                day: date & 0x1f,
                hour: time >> 11,
                minute: (time >> 5) & 0x3f,
                second: (time & 0x1f) * 2,
            },
        });
        pos += 46 + nameLen + extraLen + commentLen;
    }
    return { entries, comment };
}

//  The pack and the ENIGMA.ZIP inside it
function readPack(path) {
    const outer = readZip(fs.readFileSync(path));
    const innerEntry = outer.entries.find(e => 'ENIGMA.ZIP' === e.name);
    assert.ok(innerEntry, 'ENIGMA.ZIP in the pack');
    return { ...outer, inner: readZip(innerEntry.data).entries };
}

const PREFIX = 'enigma-bbs-0.7.0/';

const throwsCode = (fn, code, re) =>
    assert.throws(fn, err => {
        assert.ok(err instanceof PackError, err.stack);
        assert.equal(err.code, code, err.message);
        if (re) {
            assert.match(err.message, re);
        }
        return true;
    });

describe('Retro scene pack', function () {
    this.timeout(30000);

    describe('naming', () => {
        it('names a release ENIGmmpp.ZIP and a release candidate EmmppRCn.ZIP', () => {
            assert.equal(packName('0.7.0'), 'ENIG0700.ZIP');
            assert.equal(packName('0.7.12'), 'ENIG0712.ZIP');
            assert.equal(packName('0.10.3'), 'ENIG1003.ZIP');
            assert.equal(packName('0.99.99'), 'ENIG9999.ZIP');
            assert.equal(packName('0.7.0-rc.1'), 'E0700RC1.ZIP');
            assert.equal(packName('0.12.4-rc.9'), 'E1204RC9.ZIP');
        });

        it('refuses what the 8.3 scheme cannot name', () => {
            throwsCode(() => packName('1.0.0'), 'BAD_VERSION', /major version 0/);
            throwsCode(() => packName('0.100.0'), 'BAD_VERSION', /99 or less/);
            throwsCode(() => packName('0.7.100'), 'BAD_VERSION', /99 or less/);
            throwsCode(() => packName('0.7.0-rc.10'), 'BAD_VERSION', /9 or less/);
            throwsCode(() => packName('0.6.3-beta'), 'BAD_VERSION', /not a release/);
            throwsCode(() => packName('0.7'), 'BAD_VERSION');
        });

        it('turns engines.node into @NODE@', () => {
            assert.equal(nodeRequirement('>=22'), '22+');
            assert.equal(nodeRequirement('>= 22.0.0'), '22+');
            assert.equal(nodeRequirement('>=22.5.0'), '22.5+');
            throwsCode(() => nodeRequirement('^22'), 'BAD_ENGINE');
            throwsCode(() => nodeRequirement(undefined), 'BAD_ENGINE');
        });

        it('dates the release in UTC', () => {
            assert.equal(releaseTime(COMMIT_EPOCH).iso, '2026-12-01');
            throwsCode(() => releaseTime(0), 'BAD_DATE');
        });
    });

    describe('templates', () => {
        const tokens = {
            VERSION: '0.7.0',
            DATE: '2026-12-01',
            NODE: '22+',
            PACK: 'ENIG0700.ZIP',
        };

        it('keeps the text after a token and two or more spaces in its column', () => {
            const sub = (line, version) =>
                substituteTokens(
                    Buffer.from(line),
                    RetroPack.makeTokens({
                        version,
                        date: '2026-12-01',
                        node: '22+',
                        pack: 'ENIG0700.ZIP',
                    }),
                    'X'
                ).toString();
            //  a column: the border stays at the same place
            assert.equal(sub(':  v@VER@      :', '0.7.0'), ':  v0.7.0      :');
            assert.equal(sub(':  v@VER@      :', '0.7.0-rc.1'), ':  v0.7.0-rc.1 :');
            //  past the spaces it can take, one space is always left
            assert.equal(sub(':  v@VER@  :', '0.7.0-rc.1'), ':  v0.7.0-rc.1 :');
            //  shorter than the token: spaces are added
            assert.equal(sub('@VERSION@    |', '0.7.0'), '0.7.0        |');
            //  @RD@ (4) as a date (10)
            assert.equal(sub('soft   @RD@        :'), 'soft   2026-12-01  :');
            //  plain text: one space or none
            assert.equal(sub('v@VERSION@ (@PACK@)', '0.7.0'), 'v0.7.0 (ENIG0700.ZIP)');
            assert.equal(sub('v@VER@ x', '0.7.0-rc.1'), 'v0.7.0-rc.1 x');
        });

        it('takes @VER@ and @RD@ as short spellings of @VERSION@ and @DATE@', () => {
            const all = RetroPack.makeTokens({
                version: '0.7.0',
                date: '2026-12-01',
                node: '22+',
                pack: 'ENIG0700.ZIP',
            });
            assert.equal(
                substituteTokens(
                    Buffer.from('v@VER@ @RD@ / v@VERSION@ @DATE@'),
                    all,
                    'X'
                ).toString(),
                'v0.7.0 2026-12-01 / v0.7.0 2026-12-01'
            );
        });

        it('replaces the tokens at byte level, leaving CP437 bytes as they are', () => {
            const out = substituteTokens(
                Buffer.from([0xab, 0x20, ...Buffer.from('v@VERSION@ @PACK@ me@host')]),
                tokens,
                'X'
            );
            assert.deepEqual(
                out,
                Buffer.from([0xab, 0x20, ...Buffer.from('v0.7.0 ENIG0700.ZIP me@host')])
            );
        });

        it('fails on an unknown token, naming the file and line', () => {
            throwsCode(
                () =>
                    substituteTokens(
                        Buffer.from('one\r\ntwo @VERISON@\r\n'),
                        tokens,
                        'ENIGMA.NFO'
                    ),
                'UNKNOWN_TOKEN',
                /^ENIGMA\.NFO line 2: unknown token @VERISON@/
            );
        });

        it('makes line ends CR LF and drops trailing blanks', () => {
            assert.equal(
                normalizeText(Buffer.from('a  \nb\r\nc\n\n  \n')).toString('latin1'),
                'a\r\nb\r\nc\r\n'
            );
        });

        it('refuses a template saved as UTF-8, and takes CP437', () => {
            const nfo = { name: 'ENIGMA.NFO', maxCols: 80 };
            //  ENiGMA\u00bd in UTF-8 (C2 BD), then with a byte order mark
            throwsCode(
                () =>
                    renderTemplate(Buffer.from('ENiGMA\u00bd\r\n', 'utf8'), tokens, nfo),
                'NOT_CP437',
                /^ENIGMA\.NFO looks like UTF-8; save it as CP437$/
            );
            throwsCode(
                () => renderTemplate(Buffer.from('\ufeffplain\r\n', 'utf8'), tokens, nfo),
                'NOT_CP437',
                /byte order mark/
            );
            //  CP437: the same text and a box-drawing rule
            const cp437 = Buffer.from([
                ...Buffer.from('ENiGMA'),
                0xab,
                0x20,
                0xc4,
                0xc4,
                0x0d,
                0x0a,
            ]);
            assert.deepEqual(renderTemplate(cp437, tokens, nfo), cp437);
        });

        it('drops a SAUCE record an art tool saved with a template', () => {
            const sauced = ansWithSauce('x');
            assert.deepEqual(stripSauce(sauced), ANS_BODY('x'));
            const text = Buffer.from('plain\r\n');
            assert.deepEqual(stripSauce(text), text);
        });

        it('limits FILE_ID.DIZ to 45 columns, with no line limit', () => {
            const diz = {
                name: 'FILE_ID.DIZ',
                ...RetroPack.PACK_FILES.find(f => 'FILE_ID.DIZ' === f.name).template,
            };
            const ok = Array(30).fill('x'.repeat(45));
            assert.equal(validateText(normalizeText(lf(ok)), diz), 30);

            throwsCode(
                () => validateText(normalizeText(lf(['ok', 'y'.repeat(46)])), diz),
                'TOO_WIDE',
                /^FILE_ID\.DIZ line 2 is 46 columns; the limit is 45/
            );
            throwsCode(
                () => validateText(normalizeText(lf(['\x1b[1mbold'])), diz),
                'CONTROL_CHAR',
                /line 1 column 1: an escape code/
            );
        });

        it('checks the width after the tokens are filled in', () => {
            //  45 columns as written, 46 once @VERSION@ is 0.7.0-rc.1
            const line = `${'x'.repeat(36)}@VERSION@`;
            throwsCode(
                () =>
                    renderTemplate(
                        lf([line]),
                        { ...tokens, VERSION: '0.7.0-rc.1' },
                        {
                            name: 'FILE_ID.DIZ',
                            maxCols: 45,
                        }
                    ),
                'TOO_WIDE'
            );
        });

        it('limits ENIGMA.NFO to 80 columns and the ZIP comment to 22 lines of 79', () => {
            const nfo = { name: 'ENIGMA.NFO', maxCols: 80 };
            validateText(normalizeText(lf(['n'.repeat(80)])), nfo);
            throwsCode(
                () => validateText(normalizeText(lf(['n'.repeat(81)])), nfo),
                'TOO_WIDE'
            );

            const cmt = { name: 'ZIPCMT.TXT', ...RetroPack.ZIP_COMMENT.template };
            validateText(normalizeText(lf(Array(22).fill('c'.repeat(79)))), cmt);
            throwsCode(
                () => validateText(normalizeText(lf(['c'.repeat(80)])), cmt),
                'TOO_WIDE'
            );
            throwsCode(
                () => validateText(normalizeText(lf(Array(23).fill('c'))), cmt),
                'TOO_LONG'
            );
        });

        it('gives the EXTRACT scripts their own line ends and keeps them ASCII', () => {
            const sh = { name: 'EXTRACT.SH', maxCols: 100, eol: '\n', ascii: true };
            assert.equal(
                renderTemplate(
                    Buffer.from('a @VERSION@\r\nb\r\n'),
                    tokens,
                    sh
                ).toString(),
                'a 0.7.0\nb\n'
            );
            const bat = { name: 'EXTRACT.BAT', maxCols: 100, eol: '\r\n', ascii: true };
            assert.equal(
                renderTemplate(Buffer.from('a\nb\n'), tokens, bat).toString(),
                'a\r\nb\r\n'
            );
            throwsCode(
                () => renderTemplate(Buffer.from([0x61, 0xab, 0x0a]), tokens, sh),
                'NOT_ASCII',
                /^EXTRACT\.SH line 1 column 2: byte 0xab is not ASCII/
            );
            throwsCode(
                () => renderTemplate(Buffer.from('if x; then\n\tfoo\n'), tokens, sh),
                'CONTROL_CHAR',
                /line 2 column 1: a tab/
            );
        });

        //  ENIGMA.DOC comes with #1242; it is not needed to check the rest
        it('the files in retro-release/ pass, with the longest values the tokens can take', () => {
            const longest = RetroPack.makeTokens({
                version: '0.99.99-rc.9',
                date: '2099-12-31',
                node: '22.12+',
                pack: 'E9999RC9.ZIP',
            });
            [...RetroPack.PACK_FILES, RetroPack.ZIP_COMMENT]
                .filter(f => f.template)
                .forEach(({ name, template }) => {
                    const src = fs.readFileSync(paths.join(REAL_SRC, name));
                    renderTemplate(src, longest, { name, ...template });
                });

            ['FILE_ID.ANS', 'XIBALBA.ANS'].forEach(name => {
                const path = paths.join(REAL_SRC, name);
                if (fs.existsSync(path)) {
                    const data = fs.readFileSync(path);
                    assert.equal(
                        data.toString('latin1', data.length - 128, data.length - 121),
                        'SAUCE00',
                        `${name} has a SAUCE record`
                    );
                }
            });
            assert.ok(!fs.existsSync(paths.join(REAL_SRC, 'README.md')));
        });
    });

    describe('building', () => {
        let dir;
        let repo;
        let src;

        before(function () {
            if (!haveCmd('git') || !haveCmd('tar')) {
                return this.skip();
            }
            dir = fs.realpathSync(fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-retro-')));
            repo = paths.join(dir, 'repo');
            src = paths.join(dir, 'src');
            fs.mkdirSync(repo);
            makeRepo(repo);
            makeSrc(src);
        });

        after(() => {
            if (dir) {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        const build = (opts = {}) =>
            buildPack({
                repo,
                srcDir: src,
                outDir: paths.join(dir, opts.out || 'out'),
                sourceDateEpoch: '',
                ...opts,
            });

        it('puts the description files first, then the scripts and ENIGMA.ZIP', async () => {
            const result = await build();
            assert.equal(result.name, 'ENIG0700.ZIP');
            assert.equal(result.path, paths.join(dir, 'out', 'ENIG0700.ZIP'));

            const { entries, inner } = readPack(result.path);
            assert.deepEqual(
                entries.map(e => e.name),
                [
                    'FILE_ID.DIZ',
                    'ENIGMA.NFO',
                    'ENIGMA.DOC',
                    'EXTRACT.SH',
                    'EXTRACT.BAT',
                    'ENIGMA.ZIP',
                ]
            );
            assert.deepEqual(
                inner.map(e => e.name),
                [
                    '.gitattributes',
                    'README.md',
                    'core/',
                    'core/a.js',
                    'docs/',
                    'docs/README.md',
                    'main.js',
                    'misc/',
                    'misc/install.sh',
                    'oputil.js',
                    'package.json',
                ].map(n => `${PREFIX}${n}`)
            );
            assert.deepEqual(
                result.sourceEntries,
                inner.map(e => e.name)
            );
        });

        it('stores ENIGMA.ZIP as it is and compresses the rest', async () => {
            const { entries } = readPack((await build()).path);
            entries.forEach(e => {
                assert.equal(e.method, 'ENIGMA.ZIP' === e.name ? 0 : 8, e.name);
            });
        });

        it('leaves out ENIGMA.WPD, retro-release/ and export-ignored files', async () => {
            const { entries, inner } = readPack((await build()).path);
            const names = [...entries, ...inner].map(e => e.name);
            assert.ok(!names.some(n => /WPD$/i.test(n)), names.join(' '));
            assert.ok(!names.some(n => n.includes('retro-release')), names.join(' '));
            assert.ok(!names.some(n => n.includes('dev_only.txt')), names.join(' '));
        });

        it('keeps the executable bits, and makes EXTRACT.SH executable', async function () {
            if ('win32' === process.platform) {
                return this.skip(); //  no executable bits on files
            }
            const { entries, inner } = readPack((await build()).path);
            const mode = (list, name) => list.find(e => e.name === name).mode;
            assert.equal(mode(inner, `${PREFIX}main.js`), 0o100755);
            assert.equal(mode(inner, `${PREFIX}oputil.js`), 0o100755);
            assert.equal(mode(inner, `${PREFIX}misc/install.sh`), 0o100755);
            assert.equal(mode(inner, `${PREFIX}core/a.js`), 0o100644);
            assert.equal(mode(inner, `${PREFIX}core/`), 0o40755);
            assert.equal(mode(entries, 'EXTRACT.SH'), 0o100755);
            assert.equal(mode(entries, 'EXTRACT.BAT'), 0o100644);
            assert.equal(mode(entries, 'FILE_ID.DIZ'), 0o100644);
        });

        it('stamps every entry, in both ZIPs, with the commit date (UTC), as a DOS timestamp only', async () => {
            const { entries, inner } = readPack((await build()).path);
            [...entries, ...inner].forEach(e => {
                assert.deepEqual(
                    e.stamp,
                    { year: 2026, month: 12, day: 1, hour: 21, minute: 15, second: 42 },
                    e.name
                );
                assert.equal(e.extraLen, 0, `${e.name}: no extended timestamp`);
                assert.equal(e.localExtra, 0, `${e.name}: no extended timestamp`);
            });
        });

        it('takes SOURCE_DATE_EPOCH over the commit date', async () => {
            const epoch = String(Date.parse('2027-01-02T03:04:06Z') / 1000);
            const result = await build({ out: 'sde', sourceDateEpoch: epoch });
            assert.equal(result.date, '2027-01-02');
            const { entries } = readZip(fs.readFileSync(result.path));
            assert.deepEqual(entries[0].stamp, {
                year: 2027,
                month: 1,
                day: 2,
                hour: 3,
                minute: 4,
                second: 6,
            });
            assert.match(entries[0].data.toString('latin1'), /released 2027-01-02/);
        });

        it('writes the templates as CP437 with CR LF and the tokens filled in', async () => {
            const { entries, comment, inner } = readPack((await build()).path);
            const data = name => entries.find(e => e.name === name).data;

            const diz = data('FILE_ID.DIZ');
            assert.deepEqual(
                diz,
                cp437(
                    [
                        'ENiGMA½ v0.7.0 (ENIG0700.ZIP)',
                        'BBS software for telnet/SSH/web',
                        'Node.js 22+, released 2026-12-01',
                        'Passed through Xibalba!',
                    ]
                        .map(l => `${l}\r\n`)
                        .join('')
                )
            );
            assert.ok(diz.includes(0xab), 'CP437 one-half');

            assert.deepEqual(
                data('ENIGMA.NFO'),
                cp437(
                    '   ENiGMA½ 0.7.0      ── the NFO ──\r\n\r\n   Pack: ENIG0700.ZIP\r\n'
                )
            );
            assert.equal(
                comment.toString('latin1'),
                '  Call Xibalba BBS!\r\n  ENIG0700.ZIP / 2026-12-01\r\n'
            );

            //  copied byte for byte
            assert.deepEqual(
                data('ENIGMA.DOC'),
                fs.readFileSync(paths.join(src, 'ENIGMA.DOC'))
            );
            //  the source tree is git's, not normalized
            assert.equal(
                inner.find(e => e.name === `${PREFIX}README.md`).data.toString(),
                'The repository README\n'
            );
        });

        it('gives EXTRACT.SH LF line ends and EXTRACT.BAT CR LF, whatever they came with', async () => {
            const { entries } = readPack((await build()).path);
            const text = name =>
                entries.find(e => e.name === name).data.toString('latin1');

            const sh = text('EXTRACT.SH');
            assert.ok(sh.startsWith('#!/bin/sh\n'), sh.slice(0, 20));
            assert.ok(!sh.includes('\r'), 'no CR in EXTRACT.SH');
            assert.match(sh, /^VERSION='0\.7\.0'$/m);

            const bat = text('EXTRACT.BAT');
            assert.ok(bat.startsWith('@echo off\r\n'), bat.slice(0, 20));
            assert.equal(bat.split('\n').length, bat.split('\r\n').length, 'only CR LF');
            assert.match(bat, /^set "TOP=enigma-bbs-0\.7\.0"\r$/m);
            assert.ok(!/@[A-Z]+@/.test(sh + bat), 'tokens filled in');
        });

        it('builds the same bytes twice, whatever the time zone', async () => {
            const savedTz = process.env.TZ;
            try {
                process.env.TZ = 'UTC';
                const a = fs.readFileSync((await build({ out: 'a' })).path);
                process.env.TZ = 'Pacific/Kiritimati';
                const b = fs.readFileSync((await build({ out: 'b' })).path);
                assert.ok(a.equals(b), 'identical packs');
            } finally {
                if (undefined === savedTz) {
                    delete process.env.TZ;
                } else {
                    process.env.TZ = savedTz;
                }
            }
        });

        it('adds FILE_ID.ANS first and XIBALBA.ANS after ENIGMA.DOC, untouched', async () => {
            const ansSrc = paths.join(dir, 'src-ans');
            makeSrc(ansSrc, { ans: true });
            const result = await build({ srcDir: ansSrc, out: 'ans' });
            const { entries } = readZip(fs.readFileSync(result.path));
            assert.deepEqual(
                entries.map(e => e.name),
                [
                    'FILE_ID.ANS',
                    'FILE_ID.DIZ',
                    'ENIGMA.NFO',
                    'ENIGMA.DOC',
                    'XIBALBA.ANS',
                    'EXTRACT.SH',
                    'EXTRACT.BAT',
                    'ENIGMA.ZIP',
                ]
            );
            assert.deepEqual(entries[0].data, ansWithSauce('ANSI DIZ'));
            assert.deepEqual(entries[4].data, ansWithSauce('board ad'));
        });

        it('names a release candidate pack, and its source tree directory', async () => {
            const result = await build({ out: 'rc', version: '0.7.0-rc.2' });
            assert.equal(result.name, 'E0700RC2.ZIP');
            assert.ok(result.warnings.some(w => /preview/.test(w)));
            assert.ok(
                result.sourceEntries.every(n => n.startsWith('enigma-bbs-0.7.0-rc.2/')),
                result.sourceEntries.join(' ')
            );
        });

        describe('EXTRACT.SH', () => {
            let unpacked;
            let work;

            before(async function () {
                if (!haveCmd('unzip')) {
                    return this.skip();
                }
                work = paths.join(dir, 'extract');
                unpacked = paths.join(work, 'pack');
                fs.mkdirSync(unpacked, { recursive: true });
                const result = await build({ out: 'extract-out' });
                run('unzip', ['-q', result.path, '-d', unpacked]);
            });

            const extract = (args, cwd) =>
                spawnSync('sh', [paths.join(unpacked, 'EXTRACT.SH'), ...args], {
                    cwd,
                    encoding: 'utf8',
                });

            //  files have no executable bits on Windows
            const hasModes = 'win32' !== process.platform;
            const isExec = path => !hasModes || 0 !== (fs.statSync(path).mode & 0o111);

            it('unpacks into DIR, keeping the executable bits, and says what to do next', () => {
                const x = paths.join(work, 'x');
                const res = extract([x], unpacked);
                assert.equal(res.status, 0, res.stderr);

                const top = paths.join(x, 'enigma-bbs-0.7.0');
                assert.ok(isExec(paths.join(top, 'main.js')), 'main.js is executable');
                assert.ok(
                    isExec(paths.join(top, 'oputil.js')),
                    'oputil.js is executable'
                );
                assert.ok(!hasModes || !isExec(paths.join(top, 'core', 'a.js')));
                assert.equal(
                    fs.readFileSync(paths.join(top, 'README.md'), 'utf8'),
                    'The repository README\n'
                );
                //  a shell on Windows says it its own way: /c/... or /tmp/...
                assert.ok(
                    hasModes
                        ? res.stdout.includes(`cd "${top}"`)
                        : /cd ".*\/x\/enigma-bbs-0\.7\.0"/.test(res.stdout),
                    res.stdout
                );
                assert.match(res.stdout, /npm ci/);
                assert.match(res.stdout, /Node\.js 22\+/);
            });

            it('refuses to unpack over an existing tree, and leaves it alone', () => {
                const x = paths.join(work, 'x');
                const main = paths.join(x, 'enigma-bbs-0.7.0', 'main.js');
                fs.writeFileSync(main, 'changed by the sysop\n');

                const res = extract([x], unpacked);
                assert.notEqual(res.status, 0);
                assert.match(res.stderr, /already exists/);
                assert.equal(fs.readFileSync(main, 'utf8'), 'changed by the sysop\n');
            });

            it('finds ENIGMA.ZIP next to itself when run from another directory', () => {
                const elsewhere = paths.join(work, 'elsewhere');
                fs.mkdirSync(elsewhere);
                const res = extract([], elsewhere);
                assert.equal(res.status, 0, res.stderr);
                assert.ok(
                    isExec(paths.join(elsewhere, 'enigma-bbs-0.7.0', 'main.js')),
                    'unpacked into the current directory'
                );
            });

            it('fails before creating DIR when there is no unzip or bsdtar', function () {
                skipWithoutSymlinks(this);
                //  only what the script needs before it looks for an unpacker
                //  (pwd and command are built in)
                const bin = paths.join(work, 'bin');
                fs.mkdirSync(bin);
                for (const cmd of ['dirname', 'mkdir', 'cat']) {
                    const found = spawnSync('sh', ['-c', `command -v ${cmd}`], {
                        encoding: 'utf8',
                    }).stdout.trim();
                    if (!found.startsWith('/')) {
                        return this.skip();
                    }
                    fs.symlinkSync(found, paths.join(bin, cmd));
                }
                const target = paths.join(work, 'no-tool');
                const res = spawnSync(
                    '/bin/sh',
                    [paths.join(unpacked, 'EXTRACT.SH'), target],
                    { cwd: work, encoding: 'utf8', env: { PATH: bin } }
                );
                assert.notEqual(res.status, 0);
                assert.match(res.stderr, /unzip \(or bsdtar\) is needed/);
                assert.ok(!fs.existsSync(target), 'DIR not created');
            });

            it('fails when ENIGMA.ZIP is not next to it', () => {
                const lonely = paths.join(work, 'lonely');
                fs.mkdirSync(lonely);
                fs.copyFileSync(
                    paths.join(unpacked, 'EXTRACT.SH'),
                    paths.join(lonely, 'EXTRACT.SH')
                );
                const res = spawnSync('sh', ['EXTRACT.SH', paths.join(work, 'y')], {
                    cwd: lonely,
                    encoding: 'utf8',
                });
                assert.notEqual(res.status, 0);
                assert.match(res.stderr, /ENIGMA\.ZIP is not next to this script/);
            });
        });

        it('fails when a required file is missing or the DIZ is too wide', async () => {
            const bad = paths.join(dir, 'src-bad');
            makeSrc(bad, { diz: ['y'.repeat(46)] });
            await assert.rejects(build({ srcDir: bad, out: 'bad' }), {
                code: 'TOO_WIDE',
            });

            fs.writeFileSync(paths.join(bad, 'FILE_ID.DIZ'), 'ok\n');
            fs.rmSync(paths.join(bad, 'ENIGMA.DOC'));
            await assert.rejects(build({ srcDir: bad, out: 'bad' }), {
                code: 'MISSING',
                message: /ENIGMA\.DOC is missing/,
            });
        });

        it('a release refuses a file still marked PLACEHOLDER; a preview warns', async () => {
            const ph = paths.join(dir, 'src-placeholder');
            makeSrc(ph);
            //  the fixtures have none: a release builds
            await build({ srcDir: ph, out: 'ph-ok', release: true });

            fs.appendFileSync(paths.join(ph, 'ENIGMA.NFO'), 'PLACEHOLDER NFO\n');
            await assert.rejects(build({ srcDir: ph, out: 'ph', release: true }), {
                code: 'PLACEHOLDER',
                message: /^still a placeholder: ENIGMA\.NFO\. Replace it in /,
            });
            const preview = await build({ srcDir: ph, out: 'ph' });
            assert.ok(preview.warnings.includes('still a placeholder: ENIGMA.NFO'));

            await assert.rejects(
                build({ srcDir: src, out: 'ph', release: true, version: '0.7.1' }),
                { code: 'USAGE', message: /--version is for previews/ }
            );
        });

        it('the guard names exactly the files in retro-release/ that still say PLACEHOLDER', () => {
            //  Whatever state retro-release/ is in: stand-ins now, the real
            //  art later (then a release builds)
            const real = paths.join(dir, 'src-real');
            fs.cpSync(REAL_SRC, real, { recursive: true });
            fs.writeFileSync(paths.join(real, 'ENIGMA.DOC'), 'manual PLACEHOLDER\r\n');
            const tokens = RetroPack.makeTokens({
                version: '0.7.0',
                date: '2026-12-01',
                node: '22+',
                pack: 'ENIG0700.ZIP',
            });
            const marked = fs
                .readdirSync(real)
                .filter(n => 'ENIGMA.DOC' !== n && 'ENIGMA.WPD' !== n)
                .filter(n => fs.readFileSync(paths.join(real, n)).includes('PLACEHOLDER'))
                .filter(n =>
                    [...RetroPack.PACK_FILES.map(f => f.name), 'ZIPCMT.TXT'].includes(n)
                );
            if (0 === marked.length) {
                assert.doesNotThrow(() => packFiles(real, tokens, { release: true }));
                return;
            }
            assert.throws(
                () => packFiles(real, tokens, { release: true }),
                err => {
                    assert.equal(err.code, 'PLACEHOLDER');
                    const named =
                        /^still a placeholder: ([^.]+(?:\.[A-Z]+)?(?:, [^,.]+\.[A-Z]+)*)\./.exec(
                            err.message
                        );
                    assert.ok(named, err.message);
                    assert.deepEqual(named[1].split(', ').sort(), marked.sort());
                    return true;
                }
            );
        });

        it('reads the templates from retro-release/ in the repository when no source is given', async () => {
            //  The fixture repository's retro-release/ has no ENIGMA.NFO
            await assert.rejects(build({ srcDir: undefined, out: 'nosrc' }), err => {
                assert.equal(err.code, 'MISSING');
                assert.equal(
                    err.message,
                    `${paths.join(repo, 'retro-release', 'ENIGMA.NFO')} is missing`
                );
                return true;
            });
        });

        it('runs from the command line, and fails clearly on a version it cannot name', () => {
            const out = paths.join(dir, 'cli');
            const env = { ...process.env, SOURCE_DATE_EPOCH: '' };
            delete env.GITHUB_ACTIONS;
            const ok = spawnSync(
                process.execPath,
                [SCRIPT, '--repo', repo, '--src', src, '--out', out],
                { encoding: 'utf8', env }
            );
            assert.equal(ok.status, 0, ok.stderr);
            assert.deepEqual(ok.stdout.trim().split('\n'), [
                'ENIG0700.ZIP',
                paths.join(out, 'ENIG0700.ZIP'),
            ]);

            const bad = spawnSync(
                process.execPath,
                [
                    SCRIPT,
                    '--repo',
                    repo,
                    '--src',
                    src,
                    '--out',
                    out,
                    '--version',
                    '1.0.0',
                ],
                { encoding: 'utf8', env }
            );
            assert.equal(bad.status, 1);
            assert.match(bad.stderr, /^error: version 1\.0\.0: .*major version 0/);
        });

        describe("ENiGMA's upload scan", () => {
            let FileArea;
            let previousConfig;
            let previousLog;
            let previousFileDb;
            const savedModules = {};
            const FRESH = ['../core/file_base_area.js', '../core/archive_util.js'];

            before(function (done) {
                if (!haveCmd('unzip')) {
                    return this.skip();
                }
                previousConfig = configModule._pushTestConfig(configDefault());

                previousFileDb = dbModule.dbs.file;
                const db = new Database(':memory:');
                db.exec(
                    'CREATE TABLE file (file_id INTEGER PRIMARY KEY, area_tag, file_sha256);'
                );
                dbModule.dbs.file = db;

                previousLog = loggerModule.log;
                const noop = () => {};
                const log = {
                    warn: noop,
                    info: noop,
                    trace: noop,
                    error: noop,
                    debug: noop,
                    fatal: noop,
                    child: () => log,
                };
                loggerModule.log = log;

                FRESH.forEach(m => {
                    const key = require.resolve(m);
                    savedModules[key] = require.cache[key];
                    delete require.cache[key];
                });
                FileArea = require('../core/file_base_area.js');
                require('../core/archive_util.js').getInstance(false);
                require('../core/mime_util.js').startup(done);
            });

            after(() => {
                if (!previousConfig) {
                    return;
                }
                Object.entries(savedModules).forEach(([key, mod]) => {
                    if (mod) {
                        require.cache[key] = mod;
                    } else {
                        delete require.cache[key];
                    }
                });
                loggerModule.log = previousLog;
                dbModule.dbs.file.close();
                dbModule.dbs.file = previousFileDb;
                configModule._popTestConfig(previousConfig);
            });

            const scan = path =>
                new Promise((resolve, reject) => {
                    FileArea.scanFile(path, { areaTag: 'test' }, (err, fileEntry) =>
                        err ? reject(err) : resolve(fileEntry)
                    );
                });

            it('takes FILE_ID.DIZ as the description and ENIGMA.NFO as the long one', async function () {
                if ('win32' === process.platform) {
                    return this.skip(); //  node-pty needs a program's full file name
                }
                const result = await build({ out: 'scan' });
                const { entries } = readZip(fs.readFileSync(result.path));
                const text = name =>
                    iconv.decode(entries.find(e => e.name === name).data, 'cp437');

                const fileEntry = await scan(result.path);
                assert.equal(fileEntry.meta.archive_type, 'application/zip');
                assert.equal(fileEntry.descSrc, 'descFile');
                assert.equal(fileEntry.desc, text('FILE_ID.DIZ'));
                assert.match(fileEntry.desc, /^ENiGMA½ v0\.7\.0 \(ENIG0700\.ZIP\)/);
                assert.equal(fileEntry.descLongSrc, 'descFile');
                assert.equal(fileEntry.descLong, text('ENIGMA.NFO'));
            });

            it('takes FILE_ID.ANS over FILE_ID.DIZ when there is one', async function () {
                if ('win32' === process.platform) {
                    return this.skip(); //  node-pty needs a program's full file name
                }
                const ansSrc = paths.join(dir, 'src-ans-scan');
                makeSrc(ansSrc, { ans: true });
                const result = await build({ srcDir: ansSrc, out: 'scan-ans' });

                const fileEntry = await scan(result.path);
                //  The scan keeps the SAUCE record in the text today (its
                //  sliceAtSauceMarker() compares a decoded character with a
                //  number), so only the start is checked: the ANSI DIZ won.
                assert.ok(
                    fileEntry.desc.startsWith(
                        iconv.decode(ANS_BODY('ANSI DIZ'), 'cp437')
                    ),
                    fileEntry.desc
                );
                assert.ok(fileEntry.meta.desc_sauce, 'SAUCE kept');
                assert.match(fileEntry.descLong, /the NFO/);
            });
        });
    });
});
