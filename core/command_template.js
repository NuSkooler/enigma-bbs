/* jslint node: true */
'use strict';

//
//  Command templates: a sysop-configured command line, with {tokens}, that is
//  run WITHOUT a shell.
//
//  The template is split into an argv BEFORE anything is substituted, then the
//  tokens are formatted into each argument separately, exactly once. A value
//  can therefore never add, split or quote an argument, and nothing ever parses
//  the result as shell syntax: the caller runs argv[0] directly with
//  child_process.execFile().
//
//  Template syntax (deliberately small, and POSIX-shell-like so existing
//  templates mostly keep working):
//
//    * blanks (space, tab) separate arguments
//    * '...' is literal
//    * "..." groups; inside it \" and \\ are escapes, any other \ is literal
//    * outside quotes a \ escapes the next character -- except on win32, where
//      it is literal so that C:\enigma\page.exe survives
//
//  Kept free of config and of any other ENiGMA state so it can be tested on
//  its own.
//

//  deps
const paths = require('path');
const _ = require('lodash');
const stringFormat = require('./string_format.js');

//  Programs that would parse their arguments as code (or hand them to
//  something that does): a {token} anywhere in their argv could be re-parsed
//  -- sh -c '... {message} ...' -- so a template naming one of these may not
//  contain tokens. Every token-free argument is checked, not just the program,
//  since wrappers (taskset, ...) run a program named further along.
//  Data reaches such programs through the environment instead.
const ShellLikePrograms = new Set([
    'sh',
    'bash',
    'dash',
    'zsh',
    'ksh',
    'csh',
    'tcsh',
    'fish',
    'ash',
    'busybox',
    'env',
    'sudo',
    'su',
    'doas',
    'nice',
    'nohup',
    'timeout',
    'xargs',
    'ssh',
    'python',
    'python3',
    'perl',
    'ruby',
    'node',
    'php',
    'lua',
    'tclsh',
    'awk',
    'gawk',
    'cmd',
    'powershell',
    'pwsh',
    //  a few more wrappers and interpreters of the same kind
    'stdbuf',
    'setsid',
    'chroot',
    'flock',
    'ionice',
    'runuser',
    'pkexec',
    'osascript',
    'wscript',
    'cscript',
    'deno',
    'bun',
    'mawk',
    'nawk',
    'watch',
    'script',
    'nodejs',
    'parallel',
    'tmux',
    'screen',
    'rsh',
    'wsl',
]);

//  The names the page alert substitutes; only these can carry user data.
const KnownTokenNames = new Set(['userName', 'nodeId', 'message', 'sessionId']);

//  Same shape as string_format.js's token pattern
const TOKEN_PATTERN = '{([^.!:}]+(?:\\.[^.!:}]+)*)(?:!([^:}]+))?(?::([^}]+))?}';
const TokenGlobal = new RegExp(TOKEN_PATTERN, 'g');
const StartsWithToken = new RegExp('^' + TOKEN_PATTERN);

//  Does |s| contain a token that resolves to one of KnownTokenNames? The path
//  is read the way string_format's _.get() reads it, so {[message]} and
//  {message.length} count; awk's {print} does not.
function containsKnownToken(s) {
    TokenGlobal.lastIndex = 0;
    let m;
    while ((m = TokenGlobal.exec(s))) {
        if (KnownTokenNames.has(_.toPath(m[1])[0])) {
            return true;
        }
    }
    return false;
}

const ShellOperators = new Set(['|', '&', ';', '<', '>', '(', ')']);
const ShellGlobs = new Set(['~', '*', '?', '[']);
const AssignmentName = /^[A-Za-z_][A-Za-z0-9_]*$/;

function refuse(reason, shellSyntax) {
    return { argv: null, reason, shellSyntax: !!shellSyntax };
}

//  The name a program is known by: basename, lowercased, without .exe, and on
//  win32 without the trailing dots/spaces Windows ignores.
function programName(program, platform) {
    const win32 = 'win32' === platform;
    let name = (win32 ? paths.win32 : paths.posix).basename(program).toLowerCase();
    if (win32) {
        name = name.replace(/[. ]+$/, '');
    }
    return name.replace(/\.exe$/, '');
}

function isShellLikeProgram(program, platform) {
    const name = programName(program, platform);
    //  python3.12, lua5.4, tclsh8.6, ...
    const unversioned = name.replace(/[\d.-]+$/, '');
    return ShellLikePrograms.has(name) || ShellLikePrograms.has(unversioned);
}

//
//  Split |template| into argv and check it.
//
//  Returns { argv: [ ... ], reason: null } or, when the template must not be
//  run, { argv: null, reason: 'why', shellSyntax: true|false }.
//
//  options.platform defaults to process.platform.
//
//  NOTE: The shell-syntax checks below are a DIAGNOSTIC, not the security
//  boundary. They exist to tell a sysop whose template relied on a shell (a
//  pipe, $VAR, a redirect, ...) that it no longer does what they meant. The
//  boundary is that nothing is ever run through a shell and that tokens are
//  substituted per argument after splitting. If one of these checks ever
//  rejects something legitimate, relax the check: never "fix" it by running
//  the command with { shell: true }.
//
function parseCommandTemplate(template, options = {}) {
    const platform = options.platform || process.platform;
    const win32 = 'win32' === platform;

    if (typeof template !== 'string') {
        return refuse('the command is not a string');
    }

    const shellSyntax = what =>
        refuse(`it uses shell syntax (${what}); commands run without a shell`, true);

    const argv = [];
    let current = '';
    let inWord = false;
    let quote = null; //  null, "'" or '"'
    let firstWordPlain = true; //  first word so far has no quotes or escapes
    const len = template.length;

    for (let i = 0; i < len; ++i) {
        const ch = template[i];

        if ("'" === quote) {
            if ("'" === ch) {
                quote = null;
            } else {
                current += ch;
            }
            continue;
        }

        if ('"' === quote) {
            if ('"' === ch) {
                quote = null;
            } else if (
                '\\' === ch &&
                ('"' === template[i + 1] || '\\' === template[i + 1])
            ) {
                current += template[++i];
            } else if ('`' === ch) {
                return shellSyntax('a backtick');
            } else if ('$' === ch) {
                return shellSyntax('"$"');
            } else {
                current += ch;
            }
            continue;
        }

        //  unquoted
        if (' ' === ch || '\t' === ch) {
            if (inWord) {
                argv.push(current);
                current = '';
                inWord = false;
            }
            continue;
        }

        if ('\n' === ch || '\r' === ch) {
            return shellSyntax('a line break');
        }

        inWord = true;

        if ("'" === ch || '"' === ch) {
            quote = ch;
            if (0 === argv.length) {
                firstWordPlain = false;
            }
            continue;
        }

        if ('\\' === ch && !win32) {
            if (i + 1 >= len) {
                return refuse('it ends with a backslash');
            }
            const next = template[++i];
            if ('\n' === next || '\r' === next) {
                return shellSyntax('a line break');
            }
            current += next;
            if (0 === argv.length) {
                firstWordPlain = false;
            }
            continue;
        }

        if (ShellOperators.has(ch) || ShellGlobs.has(ch)) {
            return shellSyntax(`an unquoted "${ch}"`);
        }
        if ('`' === ch) {
            return shellSyntax('a backtick');
        }
        if ('$' === ch) {
            return shellSyntax('"$"');
        }
        if (
            '=' === ch &&
            0 === argv.length &&
            firstWordPlain &&
            AssignmentName.test(current)
        ) {
            return shellSyntax('a leading VAR=value');
        }

        current += ch;
    }

    if (quote) {
        return refuse(`it has an unterminated ${quote} quote`);
    }

    if (inWord) {
        argv.push(current);
    }

    if (0 === argv.length) {
        return refuse('it is empty');
    }

    const program = argv[0];
    if (!program) {
        return refuse('the program name is empty');
    }
    if (program.includes('{')) {
        return refuse('the program name may not contain a token or "{"');
    }

    if (win32 && /\.(bat|cmd)[. ]*$/i.test(program)) {
        return refuse(
            '.bat and .cmd files cannot be run without a shell; use an .exe or PowerShell'
        );
    }

    const shellLike = argv.some(a => containsKnownToken(a))
        ? argv.find(a => !containsKnownToken(a) && isShellLikeProgram(a, platform))
        : undefined;
    if (shellLike) {
        return refuse(
            `"${programName(
                shellLike,
                platform
            )}" may run or re-parse other arguments, so none may contain tokens; read the ENIG_PAGE_* environment variables instead`
        );
    }

    return { argv, reason: null };
}

//  The first |max| code points of |s|: never cuts a surrogate pair in half.
function capCodePoints(s, max) {
    if (s.length <= max) {
        return s; //  a string never has more code points than code units
    }
    let out = '';
    let count = 0;
    for (const cp of s) {
        if (count++ >= max) {
            break;
        }
        out += cp;
    }
    return out;
}

//
//  A user-supplied value made safe to put in an argument or an environment
//  variable: NUL is dropped, the other C0 controls (CR and LF included), DEL,
//  the C1 controls and the Unicode line/paragraph separators become a space,
//  and the result is at most |maxCodePoints| code points.
//
function sanitizeTokenValue(value, maxCodePoints) {
    let s = null === value || undefined === value ? '' : String(value);
    s = s.replace(/\0/g, '').replace(/[\x01-\x1f\x7f-\x9f\u2028\u2029]/g, ' ');
    return capCodePoints(s, maxCodePoints);
}

//
//  Substitute |values| into each element of a parsed argv. Every element is
//  formatted on its own, once; string_format never rescans what it
//  substituted, so a value such as "{message}" stays literal.
//
//  When an element starts with a token, leading whitespace and "-" (and on
//  win32 "/") are stripped from the result, so a value cannot become an
//  option.
//  On win32, non-ASCII characters in the values become "?": a best-fit code
//  page conversion could otherwise turn e.g. a fullwidth quote into a real one.
//
function substituteArgv(argv, values, options = {}) {
    const platform = options.platform || process.platform;
    const win32 = 'win32' === platform;

    //  no prototype: a template's {constructor} or {toString} is not a value
    const tokens = Object.create(null);
    Object.keys(values).forEach(k => {
        const v = values[k];
        tokens[k] = win32 && typeof v === 'string' ? v.replace(/[^\x00-\x7f]/gu, '?') : v;
    });

    //  leading blanks too: " -x" would still read as an option to some
    const leading = win32 ? /^[\s\-/]+/ : /^[\s-]+/;

    return argv.map(element => {
        let arg = stringFormat(element, tokens);
        if (StartsWithToken.test(element)) {
            arg = arg.replace(leading, '');
        }
        return arg;
    });
}

module.exports = {
    parseCommandTemplate,
    substituteArgv,
    sanitizeTokenValue,
    capCodePoints,
    isShellLikeProgram,
    ShellLikePrograms,
};
