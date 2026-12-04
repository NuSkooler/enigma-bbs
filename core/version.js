/* jslint node: true */
'use strict';

//
//  The ENiGMA½ version, for everything that shows or sends one (#1194).
//
//  Three forms, and the commit:
//
//  getVersion() -- what this install really is. Shown by --version and
//  logged at startup:
//
//    * Exactly on a release tag (vX.Y.Z or vX.Y.Z-rc.N): X.Y.Z (X.Y.Z-rc.N).
//    * Commits after one:   X.Y.Z-14-gabc1234 -- the nearest v[0-9]* tag,
//      the number of commits since it, and the commit (git describe).
//    * No tag reachable:    <package.json version>-gabc1234.
//    * Any of the above gets -dirty appended when tracked files are modified.
//    * Not a git checkout of this tree, or git missing or failing:
//      ENIGMA_VERSION_STRING if set (a Docker image is built with it, since
//      it carries no .git), else the package.json version.
//
//  getReleaseVersion() -- just the package.json version, which changes only
//  at a release. For places with a length or format limit, or that another
//  system parses: the FTN tearline, PID and Via, QWK, drop files, the SSH
//  identification string, MRC and bbs_link.
//
//  getShortVersion() -- just X.Y.Z of the release version (0.7.0 for
//  0.7.0-beta), what callers are shown: %VN and %VL, so the login screen,
//  the WFC and the like say no more than that, and fit the art; NodeInfo
//  and the REST API's /system/info, which anyone can ask for.
//
//  getGitRevision() -- just the commit, as git describe gives it (abc1234,
//  or abc1234-dirty when tracked files are modified), for the sysop: %VR.
//  Taken from the same describe as getVersion() (with --long, so a release
//  tag has one too); without git, from a -g<commit> in ENIGMA_VERSION_STRING;
//  else ''.
//
//  Worked out once, on first call (startup asks for it early), never per
//  call. This module requires nothing of ENiGMA's -- no config, no logger --
//  so it is safe to require from anywhere, however early.
//
const { execFileSync } = require('child_process');
const fs = require('fs');
const paths = require('path');

const InstallRoot = paths.resolve(__dirname, '..');
const EnvVarName = 'ENIGMA_VERSION_STRING';
const GitTimeoutMs = 2000;

//  Variables that point git at some other repository or index. A git hook
//  (lint-staged running the tests, say) sets these, and describe would then
//  report on whatever they name.
const GitLocationEnvVars = [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_PREFIX',
];

exports.getVersion = getVersion;
exports.getReleaseVersion = getReleaseVersion;
exports.getShortVersion = getShortVersion;
exports.getGitRevision = getGitRevision;

//  for tests
exports.formatDescribe = formatDescribe;
exports.resolveVersion = resolveVersion;
exports.resolveVersionInfo = resolveVersionInfo;
exports.revisionFromVersionString = revisionFromVersionString;
exports.InstallRoot = InstallRoot;
exports.EnvVarName = EnvVarName;

let cachedInfo;

function getReleaseVersion() {
    return require('../package.json').version;
}

//  |releaseVersion| is for tests; the package.json version otherwise. One
//  that does not start with X.Y.Z is returned as it is.
function getShortVersion(releaseVersion) {
    const release =
        undefined === releaseVersion ? getReleaseVersion() : String(releaseVersion);
    const m = /^(\d+\.\d+\.\d+)/.exec(release);
    return m ? m[1] : release;
}

function versionInfo() {
    if (undefined === cachedInfo) {
        cachedInfo = resolveVersionInfo();
    }
    return cachedInfo;
}

function getVersion() {
    return versionInfo().version;
}

function getGitRevision() {
    return versionInfo().revision;
}

//
//  Turn the output of
//  `git describe --tags --long --match 'v[0-9]*' --dirty --always` into a
//  version, or return undefined if it is not recognised.
//
function formatDescribe(describe, releaseVersion) {
    const parsed = parseDescribe(describe, releaseVersion);
    return parsed ? parsed.version : undefined;
}

//  { version, revision } from describe output (see formatDescribe()); the
//  revision is '' when describe gave no commit (a tag without --long)
function parseDescribe(describe, releaseVersion) {
    if (typeof describe !== 'string') {
        return;
    }
    describe = describe.trim();

    //  v0.7.0-0-gabc1234[-dirty]: exactly on a tag (--long)
    let m = /^v(\d.*)-0-g([0-9a-f]{4,})(-dirty)?$/.exec(describe);
    if (m) {
        const dirty = m[3] || '';
        return { version: `${m[1]}${dirty}`, revision: `${m[2]}${dirty}` };
    }

    //  v0.7.0-14-gabc1234[-dirty]: after a tag
    m = /^v(\d.*)-(\d+)-g([0-9a-f]{4,})(-dirty)?$/.exec(describe);
    if (m) {
        const dirty = m[4] || '';
        return {
            version: `${m[1]}-${m[2]}-g${m[3]}${dirty}`,
            revision: `${m[3]}${dirty}`,
        };
    }

    //  abc1234[-dirty]: no tag reachable (--always gives the bare commit)
    m = /^([0-9a-f]{4,})(-dirty)?$/.exec(describe);
    if (m) {
        const dirty = m[2] || '';
        return {
            version: `${releaseVersion}-g${m[1]}${dirty}`,
            revision: `${m[1]}${dirty}`,
        };
    }

    //  v0.7.0[-dirty]: exactly on a tag, without --long
    m = /^v(\d[^\s]*?)(-dirty)?$/.exec(describe);
    if (m) {
        return { version: `${m[1]}${m[2] || ''}`, revision: '' };
    }
}

//  The commit in a version string such as getVersion() gives (and the Docker
//  image's ENIGMA_VERSION_STRING): abc1234[-dirty] from ...-gabc1234[-dirty],
//  else ''
function revisionFromVersionString(versionString) {
    const m = /-g([0-9a-f]{4,})(-dirty)?$/.exec(String(versionString || '').trim());
    return m ? `${m[1]}${m[2] || ''}` : '';
}

//
//  Never throws. |deps| replaces the outside world for tests: exec(file,
//  args, opts) -> stdout string, exists(path), realpath(path), env, root and
//  releaseVersion.
//
function resolveVersion(deps = {}) {
    return resolveVersionInfo(deps).version;
}

//  { version, revision }: getVersion() and getGitRevision(). Never throws.
function resolveVersionInfo(deps = {}) {
    const exec = deps.exec || execGit;
    const exists = deps.exists || fs.existsSync;
    const realpath = deps.realpath || fs.realpathSync;
    const env = deps.env || process.env;
    const root = deps.root || InstallRoot;

    let releaseVersion;
    try {
        releaseVersion = deps.releaseVersion || getReleaseVersion();
    } catch (e) {
        releaseVersion = 'unknown';
    }

    const fallback = () => {
        const fromEnv = env[EnvVarName];
        const version =
            typeof fromEnv === 'string' && fromEnv.trim()
                ? fromEnv.trim()
                : releaseVersion;
        return { version, revision: revisionFromVersionString(version) };
    };

    try {
        //  No .git (a directory, or a file for a worktree or submodule) in
        //  the install root: not a checkout of ENiGMA, whatever any parent
        //  directory is.
        if (!exists(paths.join(root, '.git'))) {
            return fallback();
        }

        const gitOpts = {
            cwd: root,
            env: gitEnv(env),
            timeout: GitTimeoutMs,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            windowsHide: true,
        };

        //  ...and the repository git finds from there must be rooted at the
        //  install root, not some repository ENiGMA was unpacked into.
        const topLevel = exec('git', ['rev-parse', '--show-toplevel'], gitOpts);
        if (!topLevel || realpath(topLevel.trim()) !== realpath(root)) {
            return fallback();
        }

        const describe = exec(
            'git',
            ['describe', '--tags', '--long', '--match', 'v[0-9]*', '--dirty', '--always'],
            gitOpts
        );
        return parseDescribe(describe, releaseVersion) || fallback();
    } catch (e) {
        return fallback();
    }
}

function execGit(file, args, opts) {
    return execFileSync(file, args, opts);
}

function gitEnv(env) {
    const out = Object.assign({}, env);
    GitLocationEnvVars.forEach(name => delete out[name]);
    return out;
}
