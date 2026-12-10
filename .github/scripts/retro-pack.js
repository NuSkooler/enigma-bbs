'use strict';

//
//  The retro scene pack for a release: an 8.3-named ZIP in the BBS / art scene
//  tradition, built by .github/workflows/release.yml next to the standard
//  archives. Unit tests in test/retro_pack.test.js; RELEASING.md ("Retro scene
//  pack") covers the files in retro-release/ and how to build one locally.
//
//      node .github/scripts/retro-pack.js --out release \
//          [--repo .] [--ref HEAD] [--src <repo>/retro-release] [--version 0.7.0]
//          [--release]
//
//  The pack is named for the version in package.json at --ref: ENIG0700.ZIP
//  for 0.7.0, E0700RC1.ZIP for 0.7.0-rc.1. It holds, in this order:
//
//      FILE_ID.ANS   optional, copied as it is (SAUCE and all)
//      FILE_ID.DIZ   template; 45 columns at most (any number of lines), plain CP437
//      ENIGMA.NFO    template; 80 columns at most
//      ENIGMA.DOC    copied as it is
//      XIBALBA.ANS   optional, copied as it is
//      EXTRACT.SH    template; ASCII, LF line ends, mode 755
//      EXTRACT.BAT   template; ASCII, CR LF line ends
//      ENIGMA.ZIP    stored, not compressed again: the source tree, what
//                    `git archive` makes of the commit (export-ignore
//                    respected) less retro-release/, under enigma-bbs-X.Y.Z/
//                    as in the standard archives
//
//  and the ZIP comment comes from ZIPCMT.TXT (22 lines of 79 columns at most).
//  Entry order matters: many BBSes take an upload's description from the
//  first entry that matches their patterns, so FILE_ID.ANS goes before
//  FILE_ID.DIZ (ENiGMA½ prefers FILE_ID.ANS whatever the order).
//
//  Templates are CP437 (the EXTRACT scripts plain ASCII). Their line ends
//  become CR LF (LF for EXTRACT.SH), trailing blanks and a SAUCE record are
//  dropped, and @VERSION@ (or @VER@), @DATE@ (or @RD@; YYYY-MM-DD, UTC), @NODE@ (22+) and @PACK@
//  are replaced; any other @NAME@ is an error. Tabs and other control
//  characters are errors in all of them, the scripts included. Every entry,
//  in both ZIPs, carries a DOS timestamp of the release time, the commit's
//  committer date (or SOURCE_DATE_EPOCH), in UTC, so the same commit always
//  builds the same bytes on the same Node.js (zlib) build. Another zlib may
//  compress some entries differently; the contents and dates stay the same.
//
//  --version is for previewing a pack locally from a commit whose package.json
//  is not a release version. The workflow never passes it.
//  --release is what the workflow passes for a tag push: a file in the pack
//  that still says PLACEHOLDER is then an error rather than a warning, and
//  --version is refused.
//

const fs = require('fs');
const os = require('os');
const paths = require('path');
const { spawnSync } = require('child_process');
const iconv = require('iconv-lite');
const yazl = require('yazl');

const RETRO_DIR = 'retro-release';
const INNER_ZIP = 'ENIGMA.ZIP';

//  The top directory of the source tree in ENIGMA.ZIP, as in the standard
//  archives (enigma-bbs-0.7.0.tar.gz unpacks to enigma-bbs-0.7.0/)
const sourcePrefix = version => `enigma-bbs-${version}/`;

const CRLF = '\r\n';
const LF = '\n';

//  Pack entries before ENIGMA.ZIP, in archive order.
const PACK_FILES = [
    { name: 'FILE_ID.ANS', optional: true },
    {
        name: 'FILE_ID.DIZ',
        //  45 columns; no line limit (the scene never kept to 10)
        template: { maxCols: 45 },
    },
    { name: 'ENIGMA.NFO', template: { maxCols: 80 } },
    { name: 'ENIGMA.DOC' },
    { name: 'XIBALBA.ANS', optional: true },
    //  A shell script with CR LF line ends does not run, whatever git stored
    {
        name: 'EXTRACT.SH',
        template: { maxCols: 100, eol: LF, ascii: true },
        mode: 0o100755,
    },
    { name: 'EXTRACT.BAT', template: { maxCols: 100, eol: CRLF, ascii: true } },
];

const ZIP_COMMENT = { name: 'ZIPCMT.TXT', template: { maxLines: 22, maxCols: 79 } };

const SAUCE_SIZE = 128;
const EOF_CHAR = 0x1a;

class PackError extends Error {
    constructor(message, code) {
        super(message);
        this.code = code;
    }
}

//  0.7.0 -> ENIG0700.ZIP, 0.7.12 -> ENIG0712.ZIP, 0.7.0-rc.1 -> E0700RC1.ZIP.
//  Major 0 is implied, so the scheme runs out at 1.0, a minor or patch of 100
//  or a tenth release candidate: it fails then, to be revisited.
//  The template tokens. @VER@ and @RD@ are short spellings of @VERSION@ and
//  @DATE@, for layouts (a 45-column DIZ) where the long ones do not fit.
function makeTokens({ version, date, node, pack }) {
    return { VERSION: version, VER: version, DATE: date, RD: date, NODE: node, PACK: pack };
}

function packName(version) {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/.exec(String(version));
    if (!m) {
        throw new PackError(
            `"${version}" is not a release version (X.Y.Z or X.Y.Z-rc.N); ` +
                'the retro pack has no name for it',
            'BAD_VERSION'
        );
    }
    const [major, minor, patch] = m.slice(1, 4).map(Number);
    if (major !== 0) {
        throw new PackError(
            `version ${version}: the pack name (ENIGmmpp) implies major version 0; ` +
                'the naming scheme needs revisiting for 1.0 and later',
            'BAD_VERSION'
        );
    }
    if (minor > 99 || patch > 99) {
        throw new PackError(
            `version ${version}: minor and patch must be 99 or less to fit ENIGmmpp`,
            'BAD_VERSION'
        );
    }
    const mmpp =
        String(minor).padStart(2, '0') + String(patch).padStart(2, '0');
    if (undefined === m[4]) {
        return `ENIG${mmpp}.ZIP`;
    }
    const rc = Number(m[4]);
    if (rc > 9) {
        throw new PackError(
            `version ${version}: a release candidate number must be 9 or less to fit EmmppRCn`,
            'BAD_VERSION'
        );
    }
    return `E${mmpp}RC${rc}.ZIP`;
}

//  package.json engines.node ">=22" -> "22+"; ">=22.5.0" -> "22.5+"
function nodeRequirement(engine) {
    const m = /^\s*>=\s*v?(\d+(?:\.\d+){0,2})\s*$/.exec(String(engine || ''));
    if (!m) {
        throw new PackError(
            `package.json engines.node "${engine}" is not ">=X[.Y[.Z]]"; @NODE@ ` +
                'cannot be filled in',
            'BAD_ENGINE'
        );
    }
    return `${m[1].replace(/(?:\.0)+$/, '')}+`;
}

//  The release time, seconds since the epoch, as the @DATE@ text and as a Date
//  that yazl turns into the DOS date and time of the UTC wall clock. yazl reads
//  local time (getHours() and the like), which would make the bytes depend on
//  the time zone of the machine building the pack.
function releaseTime(epochSeconds) {
    const secs = Number(epochSeconds);
    if (!Number.isInteger(secs) || secs < 315532800) {
        //  1980-01-01, the first DOS date
        throw new PackError(`bad release time: ${epochSeconds}`, 'BAD_DATE');
    }
    const utc = new Date(secs * 1000);
    const dosDate = new Date(utc.getTime());
    [
        ['getFullYear', 'getUTCFullYear'],
        ['getMonth', 'getUTCMonth'],
        ['getDate', 'getUTCDate'],
        ['getHours', 'getUTCHours'],
        ['getMinutes', 'getUTCMinutes'],
        ['getSeconds', 'getUTCSeconds'],
    ].forEach(([local, utcName]) => {
        dosDate[local] = Date.prototype[utcName];
    });
    return { iso: utc.toISOString().slice(0, 10), dosDate };
}

//  The 1-based line |offset| falls on, and that line's text (for messages)
function lineAt(text, offset) {
    const before = text.slice(0, offset);
    const lineNo = before.split('\n').length;
    const start = before.lastIndexOf('\n') + 1;
    let end = text.indexOf('\n', offset);
    if (-1 === end) {
        end = text.length;
    }
    return { lineNo, line: text.slice(start, end).replace(/\r$/, '') };
}

const showLine = latin1Line => iconv.decode(Buffer.from(latin1Line, 'latin1'), 'cp437');

//  A SAUCE record (and its comment block and EOF character) at the end of
//  |buf|, as an art tool may add when saving plain text, is dropped: the
//  templates are text, not art.
function stripSauce(buf) {
    let end = buf.length;
    if (
        end >= SAUCE_SIZE &&
        'SAUCE00' === buf.toString('latin1', end - SAUCE_SIZE, end - SAUCE_SIZE + 7)
    ) {
        const comments = buf[end - SAUCE_SIZE + 104];
        end -= SAUCE_SIZE;
        const commentBlock = 5 + 64 * comments;
        if (
            comments > 0 &&
            end >= commentBlock &&
            'COMNT' === buf.toString('latin1', end - commentBlock, end - commentBlock + 5)
        ) {
            end -= commentBlock;
        }
    }
    if (end > 0 && EOF_CHAR === buf[end - 1]) {
        --end;
    }
    return buf.subarray(0, end);
}

//  CR LF (or |eol|) line ends, no trailing blanks on a line, no blank lines at
//  the end, and a line end after the last line. Works on bytes (latin1 maps
//  them 1:1).
function normalizeText(buf, eol = CRLF) {
    const lines = buf
        .toString('latin1')
        .split(/\r?\n/)
        .map(l => l.replace(/[ \t]+$/, ''));
    while (lines.length > 0 && '' === lines[lines.length - 1]) {
        lines.pop();
    }
    return Buffer.from(lines.map(l => `${l}${eol}`).join(''), 'latin1');
}

//  @NAME@ -> tokens[NAME]; an @NAME@ with no value is an error naming the line
//  A token followed by two or more spaces is a column: the text after the
//  spaces keeps its place. A longer value takes spaces from the run (always
//  leaving one), a shorter one adds them. So in a DIZ, "v@VER@      :"
//  keeps its right border whether the version is 0.7.0 or 0.7.0-rc.1. A
//  token followed by one space or none is plain text and only grows or
//  shrinks.
function substituteTokens(buf, tokens, fileName) {
    const text = buf.toString('latin1');
    const out = text.replace(/@([A-Z][A-Z0-9_]*)@( *)/g, (match, name, spaces, offset) => {
        match = `@${name}@`;
        if (!Object.prototype.hasOwnProperty.call(tokens, name)) {
            const { lineNo, line } = lineAt(text, offset);
            throw new PackError(
                `${fileName} line ${lineNo}: unknown token ${match} (known: ` +
                    `${Object.keys(tokens)
                        .map(t => `@${t}@`)
                        .join(' ')}): ${showLine(line)}`,
                'UNKNOWN_TOKEN'
            );
        }
        const value = String(tokens[name]);
        if (spaces.length < 2) {
            return value + spaces;
        }
        const delta = value.length - match.length;
        const run =
            delta > 0
                ? spaces.length - Math.min(delta, spaces.length - 1)
                : spaces.length - delta;
        return value + ' '.repeat(run);
    });
    return Buffer.from(out, 'latin1');
}

//  Checks text that has been through normalizeText(): no control characters
//  (escape codes, tabs), only ASCII if |ascii|, and the line and column limits.
function validateText(buf, { name, maxLines, maxCols, eol = CRLF, ascii = false }) {
    const lines = buf.toString('latin1').split(eol);
    lines.pop(); //  after the last line end
    if (0 === lines.length) {
        throw new PackError(`${name} is empty`, 'EMPTY');
    }
    lines.forEach((line, i) => {
        // eslint-disable-next-line no-control-regex
        const ctl = /[\x00-\x1f]/.exec(line);
        if (ctl) {
            const code = ctl[0].charCodeAt(0);
            const what =
                0x1b === code
                    ? 'an escape code (ESC); this file is plain text, not ANSI'
                    : 0x09 === code
                    ? 'a tab; use spaces'
                    : `control character 0x${code.toString(16).padStart(2, '0')}`;
            throw new PackError(
                `${name} line ${i + 1} column ${ctl.index + 1}: ${what}: ${showLine(line)}`,
                'CONTROL_CHAR'
            );
        }
        const high = ascii ? /[\x80-\xff]/.exec(line) : null;
        if (high) {
            throw new PackError(
                `${name} line ${i + 1} column ${high.index + 1}: byte ` +
                    `0x${high[0].charCodeAt(0).toString(16)} is not ASCII; this file ` +
                    `is ASCII only: ${showLine(line)}`,
                'NOT_ASCII'
            );
        }
        if (maxCols && line.length > maxCols) {
            throw new PackError(
                `${name} line ${i + 1} is ${line.length} columns; the limit is ` +
                    `${maxCols}: ${showLine(line)}`,
                'TOO_WIDE'
            );
        }
    });
    if (maxLines && lines.length > maxLines) {
        throw new PackError(
            `${name} has ${lines.length} lines; the limit is ${maxLines}`,
            'TOO_LONG'
        );
    }
    return lines.length;
}

//  A template saved as UTF-8 instead of CP437 would count its widths wrong
//  and show up garbled on a BBS. CP437 art is almost never valid UTF-8 (a
//  box-drawing byte is not followed by continuation bytes), so a template
//  with high bytes that decodes as UTF-8 is taken to be UTF-8.
function checkNotUtf8(buf, name) {
    const bom = buf.length >= 3 && 0xef === buf[0] && 0xbb === buf[1] && 0xbf === buf[2];
    let utf8 = bom;
    if (!utf8 && buf.some(b => b >= 0x80)) {
        try {
            new TextDecoder('utf-8', { fatal: true }).decode(buf);
            utf8 = true;
        } catch (e) {
            utf8 = false;
        }
    }
    if (utf8) {
        throw new PackError(
            `${name} looks like UTF-8${bom ? ' (it starts with a byte order mark)' : ''}; ` +
                'save it as CP437',
            'NOT_CP437'
        );
    }
}

//  A template's bytes as they go into the pack
function renderTemplate(buf, tokens, { name, maxLines, maxCols, eol = CRLF, ascii }) {
    const body = stripSauce(buf);
    checkNotUtf8(body, name);
    const text = substituteTokens(normalizeText(body, eol), tokens, name);
    validateText(text, { name, maxLines, maxCols, eol, ascii });
    return text;
}

function hasSauce(buf) {
    return (
        buf.length >= SAUCE_SIZE &&
        'SAUCE00' === buf.toString('latin1', buf.length - SAUCE_SIZE, buf.length - 121)
    );
}

//  The entries before ENIGMA.ZIP, and the ZIP comment, from |srcDir|.
//  Returns { entries: [ { name, data, mode } ], comment, warnings }.
//  The stand-ins in retro-release/ say PLACEHOLDER. A release (a tag push)
//  refuses to ship one; a dry run or a preview only warns.
const PLACEHOLDER = Buffer.from('PLACEHOLDER');

function packFiles(srcDir, tokens, { release = false } = {}) {
    const warnings = [];
    const placeholders = [];
    const read = name => {
        const path = paths.join(srcDir, name);
        const data = fs.existsSync(path) ? fs.readFileSync(path) : null;
        //  ENIGMA.DOC is the real manual from the start; only the stand-ins
        //  are checked
        if (data && 'ENIGMA.DOC' !== name && data.includes(PLACEHOLDER)) {
            placeholders.push(name);
        }
        return data;
    };

    const entries = [];
    PACK_FILES.forEach(({ name, optional, template, mode }) => {
        const data = read(name);
        if (!data) {
            if (optional) {
                return;
            }
            throw new PackError(`${paths.join(srcDir, name)} is missing`, 'MISSING');
        }
        if (template) {
            entries.push({
                name,
                data: renderTemplate(data, tokens, { name, ...template }),
                mode,
            });
            return;
        }
        if (/\.ANS$/.test(name) && !hasSauce(data)) {
            warnings.push(`${name} has no SAUCE record`);
        }
        entries.push({ name, data });
    });

    const commentSrc = read(ZIP_COMMENT.name);
    if (!commentSrc) {
        throw new PackError(
            `${paths.join(srcDir, ZIP_COMMENT.name)} (the ZIP comment) is missing`,
            'MISSING'
        );
    }
    const comment = renderTemplate(commentSrc, tokens, {
        name: ZIP_COMMENT.name,
        ...ZIP_COMMENT.template,
    });
    if (comment.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06]))) {
        throw new PackError(`${ZIP_COMMENT.name} holds a ZIP end record signature`, 'BAD_COMMENT');
    }

    if (placeholders.length > 0) {
        const msg = `still a placeholder: ${placeholders.join(', ')}`;
        if (release) {
            throw new PackError(
                `${msg}. Replace it in ${srcDir} before releasing`,
                'PLACEHOLDER'
            );
        }
        warnings.push(msg);
    }

    return { entries, comment, warnings };
}

function git(repo, args, opts = {}) {
    const res = spawnSync('git', ['-C', repo, ...args], {
        maxBuffer: 1024 * 1024 * 1024,
        ...opts,
    });
    if (res.error || 0 !== res.status) {
        const why = res.error ? res.error.message : String(res.stderr).trim();
        throw new PackError(`git ${args.join(' ')} failed: ${why}`, 'GIT');
    }
    return res.stdout;
}

//  Everything `git archive` makes of |commit|, less retro-release/, as entries
//  under |prefix| (enigma-bbs-0.7.0/) in sorted order. Modes are as git has
//  them: 755 or 644.
function sourceTreeEntries(repo, commit, prefix) {
    const tmp = fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-retro-pack-'));
    try {
        const tar = git(repo, ['archive', '--format=tar', commit]);
        const res = spawnSync('tar', ['-x', '-f', '-', '-C', tmp], { input: tar });
        if (res.error || 0 !== res.status) {
            throw new PackError(
                `tar -x failed: ${res.error ? res.error.message : res.stderr}`,
                'TAR'
            );
        }

        const entries = [];
        const walk = rel => {
            fs.readdirSync(paths.join(tmp, rel), { withFileTypes: true }).forEach(d => {
                const relPath = rel ? `${rel}/${d.name}` : d.name;
                if (!rel && RETRO_DIR === d.name) {
                    return;
                }
                const full = paths.join(tmp, relPath);
                if (d.isDirectory()) {
                    entries.push({ name: `${prefix}${relPath}/`, dir: true });
                    walk(relPath);
                } else if (d.isSymbolicLink()) {
                    entries.push({
                        name: `${prefix}${relPath}`,
                        data: Buffer.from(fs.readlinkSync(full)),
                        mode: 0o120777,
                    });
                } else if (d.isFile()) {
                    const exec = fs.statSync(full).mode & 0o111;
                    entries.push({
                        name: `${prefix}${relPath}`,
                        data: fs.readFileSync(full),
                        mode: exec ? 0o100755 : 0o100644,
                    });
                }
            });
        };
        walk('');
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        return entries;
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

//  The ZIP, as a Buffer. Every entry gets |dosDate| as a DOS timestamp only
//  (no extended timestamp field, which would carry the build machine's view).
//  An entry with |store| is not compressed (a ZIP inside the ZIP).
function writeZip(entries, { comment, dosDate }) {
    return new Promise((resolve, reject) => {
        const zip = new yazl.ZipFile();
        const chunks = [];
        zip.outputStream.on('data', c => chunks.push(c));
        zip.outputStream.on('error', reject);
        zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
        try {
            entries.forEach(e => {
                const opts = { mtime: dosDate, forceDosTimestamp: true };
                if (e.dir) {
                    zip.addEmptyDirectory(e.name, { ...opts, mode: 0o40755 });
                } else {
                    zip.addBuffer(e.data, e.name, {
                        ...opts,
                        mode: e.mode || 0o100644,
                        compressionLevel: e.store ? 0 : 9,
                    });
                }
            });
            zip.end({ comment });
        } catch (err) {
            reject(err);
        }
    });
}

//  Builds the pack. Returns { name, path, size, commit, version, date, entries,
//  sourceEntries, warnings } once it is written to |outDir|: |entries| are the
//  pack's, |sourceEntries| ENIGMA.ZIP's.
async function buildPack({
    repo = '.',
    ref = 'HEAD',
    srcDir,
    outDir,
    version,
    release = false,
    sourceDateEpoch = process.env.SOURCE_DATE_EPOCH,
}) {
    if (!outDir) {
        throw new PackError('an output directory is required', 'USAGE');
    }
    srcDir = srcDir || paths.join(repo, RETRO_DIR);
    if (release && version) {
        throw new PackError('--version is for previews; a release uses package.json', 'USAGE');
    }
    const commit = git(repo, ['rev-parse', '--verify', `${ref}^{commit}`])
        .toString()
        .trim();
    const pkg = JSON.parse(git(repo, ['show', `${commit}:package.json`]).toString());

    const warnings = [];
    if (version && version !== pkg.version) {
        warnings.push(
            `--version ${version} in place of package.json ${pkg.version}: a preview, ` +
                'not a release pack'
        );
    }
    version = version || pkg.version;

    const name = packName(version);
    const epoch =
        undefined !== sourceDateEpoch && '' !== sourceDateEpoch
            ? sourceDateEpoch
            : git(repo, ['log', '-1', '--format=%ct', commit]).toString().trim();
    if (!/^\d+$/.test(String(epoch))) {
        throw new PackError(`SOURCE_DATE_EPOCH "${epoch}" is not a number`, 'BAD_DATE');
    }
    const time = releaseTime(Number(epoch));

    const tokens = makeTokens({
        version,
        date: time.iso,
        node: nodeRequirement(pkg.engines && pkg.engines.node),
        pack: name,
    });

    const front = packFiles(srcDir, tokens, { release });
    warnings.push(...front.warnings);

    const source = sourceTreeEntries(repo, commit, sourcePrefix(version));
    const inner = await writeZip(source, { dosDate: time.dosDate });

    const entries = [...front.entries, { name: INNER_ZIP, data: inner, store: true }];
    const zip = await writeZip(entries, { comment: front.comment, dosDate: time.dosDate });

    fs.mkdirSync(outDir, { recursive: true });
    const path = paths.join(outDir, name);
    fs.writeFileSync(path, zip);

    return {
        name,
        path,
        size: zip.length,
        commit,
        version,
        date: time.iso,
        entries: entries.map(e => e.name),
        sourceEntries: source.map(e => e.name),
        warnings,
    };
}

function parseArgs(argv) {
    //  --src defaults to retro-release/ in --repo
    const args = { ref: 'HEAD', release: false };
    for (let i = 0; i < argv.length; ++i) {
        //  --release: a tag push; placeholders are refused
        if ('--release' === argv[i]) {
            args.release = true;
            continue;
        }
        const m = /^--(out|ref|src|version|repo)$/.exec(argv[i]);
        if (!m || i + 1 >= argv.length) {
            throw new PackError(`unexpected argument: ${argv[i]}`, 'USAGE');
        }
        args[m[1]] = argv[++i];
    }
    if (!args.out) {
        throw new PackError('--out is required', 'USAGE');
    }
    return args;
}

async function main(argv) {
    const gha = process.env.GITHUB_ACTIONS === 'true';
    const say = (level, msg) =>
        console.error(gha ? `::${level}::${msg}` : `${level}: ${msg}`);

    try {
        const args = parseArgs(argv);
        const result = await buildPack({
            repo: args.repo || '.',
            ref: args.ref,
            srcDir: args.src,
            outDir: args.out,
            version: args.version,
            release: args.release,
        });
        result.warnings.forEach(w => say('warning', w));
        console.error(
            `retro pack: ${result.name}, ${result.version} at ${result.commit.slice(0, 12)}, ` +
                `dated ${result.date}, ${result.entries.length} entries ` +
                `(${INNER_ZIP}: ${result.sourceEntries.length}), ${result.size} bytes`
        );
        console.log(result.name);
        console.log(result.path);
        return 0;
    } catch (err) {
        say('error', err.message);
        return 1;
    }
}

module.exports = {
    PACK_FILES,
    ZIP_COMMENT,
    INNER_ZIP,
    sourcePrefix,
    PackError,
    packName,
    makeTokens,
    nodeRequirement,
    releaseTime,
    stripSauce,
    normalizeText,
    substituteTokens,
    validateText,
    checkNotUtf8,
    renderTemplate,
    packFiles,
    sourceTreeEntries,
    writeZip,
    buildPack,
};

if (require.main === module) {
    main(process.argv.slice(2)).then(code => {
        process.exitCode = code;
    });
}
