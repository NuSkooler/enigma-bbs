'use strict';

const { strict: assert } = require('assert');
const events = require('events');
const fs = require('fs');
const os = require('os');
const paths = require('path');

const configModule = require('../core/config.js');
const stringFormat = require('../core/string_format.js');
const {
    parseCommandTemplate,
    substituteArgv,
    sanitizeTokenValue,
    capCodePoints,
    isShellLikeProgram,
} = require('../core/command_template.js');

//
//  sysopChat.pageAlertCommand is run without a shell: the template is split
//  into argv first, and the page's values are substituted into each argument
//  separately, once. Nothing a user types can reach a shell.
//

const posix = { platform: 'linux' };
const win32 = { platform: 'win32' };

function argvOf(template, options = posix) {
    const parsed = parseCommandTemplate(template, options);
    assert.equal(parsed.reason, null, `unexpected refusal: ${parsed.reason}`);
    return parsed.argv;
}

function refused(template, options = posix) {
    const parsed = parseCommandTemplate(template, options);
    assert.equal(parsed.argv, null, `expected a refusal for ${template}`);
    assert.ok(parsed.reason);
    return parsed;
}

function makeLog() {
    const log = { entries: [] };
    ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].forEach(level => {
        log[level] = (obj, msg) => log.entries.push({ level, obj, msg });
    });
    log.child = () => log;
    return log;
}

//  A script that records its argv and the ENIG_PAGE_* environment into the
//  file named by its first argument. It reads stdin to its end first, so it
//  hangs if stdin is left open. It is run through its #! line.
//    --slow        take 500ms over it
//    --until       wait until a file named like the output file plus ".go"
//                  exists, so the test decides when it finishes
//    --background  leave a process behind holding stdout/stderr open; its pid
//                  is written next to the output file
function writeRecorderScript(dir) {
    const script = paths.join(dir, 'page-alert.js');
    fs.writeFileSync(
        script,
        `#!${process.execPath}
'use strict';
const fs = require('fs');
const { spawn } = require('child_process');
const [out, ...args] = process.argv.slice(2);
const env = {};
Object.keys(process.env)
    .filter(k => k.startsWith('ENIG_PAGE_'))
    .forEach(k => (env[k] = process.env[k]));
process.stdin.resume();
process.stdin.on('end', () => {
    if (args.includes('--background')) {
        const bg = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], {
            stdio: ['ignore', 'inherit', 'inherit'],
            detached: true,
        });
        fs.writeFileSync(out + '.pid', String(bg.pid));
        bg.unref();
    }
    const finish = () => {
        fs.writeFileSync(out + '.tmp', JSON.stringify({ args, env }));
        fs.renameSync(out + '.tmp', out);
    };
    if (args.includes('--until')) {
        const poll = () => (fs.existsSync(out + '.go') ? finish() : setTimeout(poll, 20));
        return poll();
    }
    setTimeout(finish, args.includes('--slow') ? 500 : 0);
});
`,
        { mode: 0o755 }
    );
    return script;
}

//  calls back once |file| exists, or with an error after |ms|
function waitForFile(file, ms, cb) {
    const start = Date.now();
    const check = () => {
        if (fs.existsSync(file)) {
            return cb(null);
        }
        if (Date.now() - start > ms) {
            return cb(new Error(`${file} did not appear`));
        }
        setTimeout(check, 20);
    };
    check();
}

//  only a real process id: 0 or a negative one would signal a group,
//  this test runner's among them
function killQuietly(pid) {
    if (!Number.isInteger(pid) || pid <= 0) {
        return;
    }
    try {
        process.kill(pid, 'SIGKILL');
    } catch (e) {
        //  already gone
    }
}

//  the background process |file|'s script left, if it got that far
function backgroundPidOf(file) {
    try {
        return Number(fs.readFileSync(file + '.pid', 'utf8'));
    } catch (e) {
        return 0;
    }
}

//  untrusted message text that would run a command if a shell ever saw it
function shellPayload(marker) {
    return [
        `$(touch ${marker})`,
        `\`touch ${marker}\``,
        `"; touch ${marker}; "`,
        `'; touch ${marker}; '`,
        `| touch ${marker} & {userName}`,
    ].join(' ');
}

describe('command_template: tokenizer', () => {
    it('splits on blanks', () => {
        assert.deepEqual(argvOf('prog  a\tb   c '), ['prog', 'a', 'b', 'c']);
    });

    it('single quotes are literal', () => {
        assert.deepEqual(argvOf(`prog 'a b' '\\"x\\' '$HOME' '|;&'`), [
            'prog',
            'a b',
            '\\"x\\',
            '$HOME',
            '|;&',
        ]);
    });

    it('double quotes group, with \\" and \\\\ escapes only', () => {
        assert.deepEqual(argvOf('prog "a b" "say \\"hi\\"" "c:\\\\x" "a\\nb"'), [
            'prog',
            'a b',
            'say "hi"',
            'c:\\x',
            'a\\nb',
        ]);
    });

    it('adjacent quoted and unquoted parts join one argument', () => {
        assert.deepEqual(argvOf(`prog --body="{message}" a'b'"c"`), [
            'prog',
            '--body={message}',
            'abc',
        ]);
    });

    it('an empty quoted string is an (empty) argument', () => {
        assert.deepEqual(argvOf('prog "" x'), ['prog', '', 'x']);
    });

    it('outside quotes a backslash escapes the next character (non-win32)', () => {
        assert.deepEqual(argvOf('prog a\\ b \\$x \\|'), ['prog', 'a b', '$x', '|']);
        assert.match(refused('prog x\\').reason, /backslash/);
    });

    it('on win32 a backslash is literal', () => {
        assert.deepEqual(argvOf('C:\\enigma\\page.exe "{message}"', win32), [
            'C:\\enigma\\page.exe',
            '{message}',
        ]);
        assert.deepEqual(argvOf('"C:\\Program Files\\x\\a.exe" b', win32), [
            'C:\\Program Files\\x\\a.exe',
            'b',
        ]);
    });

    it('refuses an unterminated quote', () => {
        assert.match(refused('prog "abc').reason, /unterminated/);
        assert.match(refused("prog 'abc").reason, /unterminated/);
        assert.match(refused('prog "abc\\"').reason, /unterminated/);
    });

    it('refuses an empty argv or program name', () => {
        refused('');
        refused('   \t ');
        assert.match(refused('"" {message}').reason, /program name is empty/);
        assert.match(parseCommandTemplate(undefined).reason, /not a string/);
    });

    it('refuses a token (or any "{") in the program name', () => {
        refused('{message}');
        refused('"{userName}" x');
        refused('/usr/bin/{nodeId}');
        refused('prog{x} a');
    });

    it('refuses .bat and .cmd on win32, however they are spelt', () => {
        refused('C:\\bbs\\page.bat', win32);
        refused('page.CMD {message}', win32);
        refused('page.bat. x', win32);
        refused('"page.cmd " x', win32);
        argvOf('C:\\bbs\\page.exe', win32);
    });
});

describe('command_template: shell syntax diagnostic', () => {
    const shellSyntax = [
        'notify-send hi | tee x',
        'notify-send hi && beep',
        'notify-send hi; beep',
        'notify-send hi > /tmp/x',
        'notify-send < /tmp/x',
        'notify-send (hi)',
        'notify-send hi &',
        'notify-send `id`',
        'notify-send "`id`"',
        'notify-send $HOME',
        'notify-send "$(id)"',
        'notify-send "${HOME}"',
        'DISPLAY=:0 notify-send hi',
        'FOO=bar',
        'notify-send ~/x',
        'notify-send *.txt',
        'notify-send what?',
        'notify-send [ab]',
        'notify-send hi\nbeep',
        'notify-send hi \\\nbeep',
    ];
    shellSyntax.forEach(template => {
        it(`refuses ${JSON.stringify(template)}`, () => {
            const parsed = refused(template);
            assert.equal(parsed.shellSyntax, true);
            assert.match(parsed.reason, /shell syntax/);
        });
    });

    it('quoted, the same characters are fine', () => {
        assert.deepEqual(argvOf(`prog "a|b&c;d<e>f(g)" '$HOME' '\`x\`' "~*?[" 'A=b'`), [
            'prog',
            'a|b&c;d<e>f(g)',
            '$HOME',
            '`x`',
            '~*?[',
            'A=b',
        ]);
        //  not an assignment: not the first word, or a quoted name
        assert.deepEqual(argvOf('prog A=b'), ['prog', 'A=b']);
        assert.deepEqual(argvOf('"A"=b x'), ['A=b', 'x']);
    });

    it('the documented examples pass', () => {
        assert.deepEqual(argvOf('/path/to/page-alert.sh'), ['/path/to/page-alert.sh']);
        assert.deepEqual(argvOf('notify-send -- "Page from {userName}" "{message}"'), [
            'notify-send',
            '--',
            'Page from {userName}',
            '{message}',
        ]);
        //  the old example still parses (now as argv) as well
        assert.deepEqual(argvOf('notify-send "Page from {userName}" "{message}"'), [
            'notify-send',
            'Page from {userName}',
            '{message}',
        ]);
        assert.deepEqual(
            argvOf('powershell -NoProfile -File C:\\enigma\\page-alert.ps1', win32),
            ['powershell', '-NoProfile', '-File', 'C:\\enigma\\page-alert.ps1']
        );
    });
});

describe('command_template: shells and interpreters get no tokens', () => {
    [
        `sh -c 'notify-send "{message}"'`,
        'bash -c "echo {message}"',
        '/bin/dash -c x {message}',
        '/usr/bin/env notify-send {message}',
        'sudo notify-send {message}',
        'timeout 5 notify-send {message}',
        'xargs {message}',
        'python3 -c x {message}',
        '/usr/bin/python3.12 /x.py {message}',
        'perl -e x "{userName}"',
        'node -e x {message}',
        'awk "{message}"',
        'ssh host "notify {message}"',
        //  a wrapper naming one further along
        'taskset -c 0 sh -c "echo {message}"',
        'script -qc "echo {message}" /dev/null',
        '/usr/bin/nice -n 5 /bin/bash -c "{message}"',
        'chrt 1 python3.12 -c x {message}',
        'tmux display-message {message}',
        'screen -X stuff {message}',
        'watch -n1 {message}',
        'parallel echo ::: {message}',
        'nodejs -e x {message}',
        'rsh host {message}',
        //  any spelling string_format would resolve
        'sh -c "{[message]}"',
        'sh -c "{message.length}"',
        'sh -c "{message!toUpperCase}"',
        'sh -c "{sessionId}"',
    ].forEach(template => {
        it(`refuses ${JSON.stringify(template)}`, () => {
            const parsed = refused(template);
            assert.equal(parsed.shellSyntax, false);
            assert.match(parsed.reason, /ENIG_PAGE_/);
        });
    });

    it('on win32: cmd, powershell, pwsh (with .exe and any case)', () => {
        refused('cmd /c "echo {message}"', win32);
        refused('C:\\Windows\\System32\\CMD.EXE /c {message}', win32);
        refused('powershell.exe -Command "{message}"', win32);
        refused('PWSH -c {message}', win32);
        refused('wsl.exe -e sh -c {message}', win32);
        refused('C:\\x\\tool.exe C:\\Windows\\System32\\cmd.exe /c {message}', win32);
    });

    it('braces that are not page tokens do not count as tokens', () => {
        assert.deepEqual(argvOf('awk "{print}" /var/log/x'), [
            'awk',
            '{print}',
            '/var/log/x',
        ]);
        argvOf('sh -c "echo {foo}"');
    });

    it('an argument that only contains such a name with a token is not a program', () => {
        //  "script" is in a token-carrying argument here, not a program name
        assert.deepEqual(argvOf('notify-send "script: {message}"'), [
            'notify-send',
            'script: {message}',
        ]);
    });

    it('without tokens they may run (data comes from the environment)', () => {
        assert.deepEqual(argvOf(`sh -c 'notify-send -- "$ENIG_PAGE_MESSAGE"'`), [
            'sh',
            '-c',
            'notify-send -- "$ENIG_PAGE_MESSAGE"',
        ]);
        argvOf('python3 /opt/bbs/page_alert.py');
    });

    it('recognises the names', () => {
        assert.ok(isShellLikeProgram('/bin/bash', 'linux'));
        assert.ok(isShellLikeProgram('lua5.4', 'linux'));
        assert.ok(isShellLikeProgram('C:\\x\\Pwsh.exe', 'win32'));
        assert.ok(!isShellLikeProgram('notify-send', 'linux'));
        assert.ok(!isShellLikeProgram('/opt/bbs/page-alert.sh', 'linux'));
    });
});

describe('command_template: untrusted values', () => {
    //  the real substitution path: the configured template, through
    //  string_format, one argument at a time
    const TEMPLATE =
        'notify-send -- "Page from {userName}" "{message}" {message} --x={nodeId}';

    function substitute(values, options = posix) {
        const sanitized = {
            userName: sanitizeTokenValue(values.userName || 'bob', 128),
            message: sanitizeTokenValue(values.message, 256),
            nodeId: sanitizeTokenValue(values.nodeId || 1, 16),
        };
        return substituteArgv(argvOf(TEMPLATE, options), sanitized, options);
    }

    it('uses string_format, with no rescan of substituted values', () => {
        //  the property everything here relies on
        assert.equal(stringFormat('{a}{b}', { a: '{b}', b: '{a}' }), '{b}{a}');
    });

    [
        '$(id)',
        '`id`',
        '";id;"',
        "'",
        "'; id; '",
        '$(touch /tmp/x) && id || id | id > /x < /y',
        '\\"\\\\',
        '{userName}{nodeId}{message}',
    ].forEach(message => {
        it(`passes ${JSON.stringify(message)} verbatim, as one argument`, () => {
            assert.deepEqual(substitute({ message }), [
                'notify-send',
                '--',
                'Page from bob',
                message,
                message,
                '--x=1',
            ]);
        });
    });

    it('a {token} inside a value is not expanded again', () => {
        assert.deepEqual(substitute({ userName: '{message}', message: '{userName}' }), [
            'notify-send',
            '--',
            'Page from {message}',
            '{userName}',
            '{userName}',
            '--x=1',
        ]);
    });

    it('line breaks, ESC and other controls become spaces; NUL is dropped', () => {
        assert.deepEqual(substitute({ message: 'a\nb\r\nc\x1b[2Jd\x07e\x7ff\x9bg\0h' }), [
            'notify-send',
            '--',
            'Page from bob',
            'a b  c [2Jd e f gh',
            'a b  c [2Jd e f gh',
            '--x=1',
        ]);
    });

    it('a leading "-" is stripped only where the argument starts with a token', () => {
        assert.deepEqual(
            substitute({ message: '--help', userName: '-rf', nodeId: '-1' }),
            //  quoting does not matter: "{message}" is an argument starting with a token
            ['notify-send', '--', 'Page from -rf', 'help', 'help', '--x=-1']
        );
        assert.deepEqual(substituteArgv(['prog', '{a}x', '{a:->6}'], { a: '-' }), [
            'prog',
            'x',
            '',
        ]);
    });

    it('leading whitespace is stripped with the dashes, where a token leads', () => {
        assert.deepEqual(
            substituteArgv(['prog', '{a}', 'x{a}', '{a:>8}'], { a: ' \t- -x' }),
            ['prog', 'x', 'x \t- -x', 'x']
        );
        assert.deepEqual(substituteArgv(['prog.exe', '{a}'], { a: ' / -x' }, win32), [
            'prog.exe',
            'x',
        ]);
    });

    it('on win32 a leading "/" is stripped too, and non-ASCII becomes "?"', () => {
        assert.deepEqual(
            substituteArgv(
                ['C:\\x\\page.exe', '{message}', 'from {userName}'],
                { message: '/-/c \uff02x\uff02', userName: 'b\u00f6b \ud83d\ude00' },
                win32
            ),
            ['C:\\x\\page.exe', 'c ?x?', 'from b?b ?']
        );
        //  elsewhere the values are left as they are
        assert.deepEqual(
            substituteArgv(['prog', '{message}'], { message: '/\uff02x' }, posix),
            ['prog', '/\uff02x']
        );
    });

    it('caps a very long value by code point', () => {
        const long = 'x'.repeat(100000);
        const argv = substitute({ message: long });
        assert.equal(argv[3].length, 256);
        assert.equal(argv[4], argv[3]);
    });

    it('never cuts a surrogate pair at the cap', () => {
        const smile = '\ud83d\ude00';
        assert.equal(capCodePoints('ab' + smile + 'c', 3), 'ab' + smile);
        assert.equal(capCodePoints('ab' + smile + 'c', 2), 'ab');
        assert.equal(capCodePoints(smile.repeat(300), 256), smile.repeat(256));
        const capped = sanitizeTokenValue('x'.repeat(255) + smile + 'y', 256);
        assert.equal(capped, 'x'.repeat(255) + smile);
        assert.equal(sanitizeTokenValue(undefined, 5), '');
        assert.equal(sanitizeTokenValue(42, 5), '42');
    });

    it('a template asking for an object member gets nothing from the prototype', () => {
        assert.deepEqual(substituteArgv(['prog', '{constructor}{toString}'], {}), [
            'prog',
            '{constructor}{toString}',
        ]);
    });
});

describe('page_sysop: running the page alert command', function () {
    this.timeout(10000);

    let runPageAlertCommand;
    let tmpDir;
    let script;

    const isWin32 = 'win32' === process.platform;

    before(function () {
        if (isWin32) {
            return this.skip(); //  the script below is run through its #! line
        }
        runPageAlertCommand = require('../core/page_sysop.js').runPageAlertCommand;
        tmpDir = fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-page-alert-'));
        script = writeRecorderScript(tmpDir);
    });

    after(() => {
        if (tmpDir) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    const q = s => `'${s}'`;
    let outCounter = 0;
    const outFile = () => paths.join(tmpDir, `out-${++outCounter}.json`);
    const readOut = file => JSON.parse(fs.readFileSync(file, 'utf8'));

    it('an untrusted message arrives verbatim, as data, and runs nothing', done => {
        const marker = paths.join(tmpDir, 'marker');
        const untrusted = shellPayload(marker);
        const out = outFile();
        const log = makeLog();
        runPageAlertCommand(
            `${q(script)} ${q(out)} -- "Page from {userName}" {message} --node={nodeId}`,
            {
                userName: '-$(id)',
                nodeId: 3,
                message: untrusted + '\nline two',
                sessionId: 'abc123',
            },
            log,
            err => {
                assert.ifError(err);
                const flat = untrusted + ' line two';
                const { args, env } = readOut(out);
                assert.deepEqual(args, ['--', 'Page from -$(id)', flat, '--node=3']);
                assert.deepEqual(env, {
                    ENIG_PAGE_USERNAME: '-$(id)',
                    ENIG_PAGE_MESSAGE: flat,
                    ENIG_PAGE_NODE: '3',
                    ENIG_PAGE_SESSION: 'abc123',
                });
                assert.equal(fs.existsSync(marker), false);
                assert.deepEqual(
                    log.entries.filter(e => e.level !== 'debug'),
                    []
                );
                return done();
            }
        );
    });

    it('an interpreter with no tokens runs, reading the environment', done => {
        const out = outFile();
        runPageAlertCommand(
            `${q(process.execPath)} ${q(script)} ${q(out)}`,
            { userName: 'bob', nodeId: 7, message: 'hi\0 there', sessionId: 's1' },
            makeLog(),
            err => {
                assert.ifError(err);
                const { args, env } = readOut(out);
                assert.deepEqual(args, []);
                assert.equal(env.ENIG_PAGE_MESSAGE, 'hi there');
                assert.equal(env.ENIG_PAGE_NODE, '7');
                return done();
            }
        );
    });

    it('skips while the previous command is still running', done => {
        const out = outFile();
        const log = makeLog();
        const template = `${q(script)} ${q(out)} --slow`;
        const page = { userName: 'bob', nodeId: 1, message: 'x', sessionId: 's' };
        runPageAlertCommand(template, page, log, err => {
            assert.ifError(err);
            assert.ok(fs.existsSync(out));
            return done();
        });
        runPageAlertCommand(template, page, log, (err, result) => {
            assert.ifError(err);
            assert.deepEqual(result, { skipped: true });
        });
    });

    //  Every test here waits for each command it starts to finish: the guard
    //  is module state, and a run left going would make the next test's first
    //  page be skipped.
    //
    //  The background process lives 20s; if the guard were held until its
    //  output closed, nothing would be released for that long. The 10s waits
    //  below (for a process to start, and for the guard) are generous for a
    //  loaded machine and stay well inside that, so they still catch it.
    const GuardWaitMs = 10000;

    it('a process left in the background does not hold the guard', function (done) {
        this.timeout(30000);
        const out = outFile();
        const out2 = outFile();
        const page = { userName: 'bob', nodeId: 1, message: 'x', sessionId: 's' };
        let bgPid;
        let pending = 2; //  the first command's callback, and the second's
        let failed = false;
        const finish = err => {
            if (failed) {
                return;
            }
            if (err) {
                failed = true;
                //  a failure before its pid was read leaves it running, and
                //  holding the guard, into the next test: look it up
                killQuietly(bgPid || backgroundPidOf(out));
                return done(err);
            }
            if (0 === --pending) {
                return done();
            }
        };

        runPageAlertCommand(
            `${q(script)} ${q(out)} --background`,
            page,
            makeLog(),
            (err, result) => {
                if (result && result.skipped) {
                    return finish(new Error('the first command was skipped'));
                }
                //  only once the background process is gone: its stdout closes
                return finish();
            }
        );

        waitForFile(out, GuardWaitMs, err => {
            if (err) {
                return finish(err);
            }
            bgPid = Number(fs.readFileSync(out + '.pid', 'utf8'));
            //  the script has exited (or is about to): a new page runs
            const start = Date.now();
            const tryAgain = () => {
                let skipped = false;
                runPageAlertCommand(
                    `${q(script)} ${q(out2)}`,
                    page,
                    makeLog(),
                    (err2, result) => {
                        if (result && result.skipped) {
                            skipped = true;
                            return;
                        }
                        killQuietly(bgPid);
                        if (err2) {
                            return finish(err2);
                        }
                        if (!fs.existsSync(out2)) {
                            return finish(new Error('the second command did not run'));
                        }
                        return finish();
                    }
                );
                if (skipped) {
                    if (Date.now() - start > GuardWaitMs) {
                        return finish(
                            new Error('the first command never released the guard')
                        );
                    }
                    return setTimeout(tryAgain, 20);
                }
            };
            tryAgain();
        });
    });

    it("an earlier run's late callback does not release a newer run's guard", function (done) {
        this.timeout(30000);
        const page = { userName: 'bob', nodeId: 1, message: 'x', sessionId: 's' };
        const outA = outFile();
        const outB = outFile();
        const releaseB = () => fs.writeFileSync(outB + '.go', '');
        let bgPid;
        let aCalledBack = false;
        let probeError = null;
        let failed = false;
        const fail = err => {
            if (!failed) {
                failed = true;
                killQuietly(bgPid || backgroundPidOf(outA));
                //  B, if it is waiting, ends rather than holding the guard
                //  into the next test
                try {
                    releaseB();
                } catch (e) {
                    //  the temp dir is gone
                }
                return done(err);
            }
        };

        //  A exits at once but leaves a process holding its output, so its
        //  callback comes only when that process is killed below
        runPageAlertCommand(
            `${q(script)} ${q(outA)} --background`,
            page,
            makeLog(),
            (err, result) => {
                if (result && result.skipped) {
                    return fail(
                        new Error('A was skipped: an earlier run still holds the guard')
                    );
                }
                aCalledBack = true;
                //  B still holds the guard (it waits for releaseB): a new page
                //  must be skipped, and is reported at once
                let probe;
                runPageAlertCommand(
                    `${q(script)} ${q(outFile())}`,
                    page,
                    makeLog(),
                    (err2, result2) => {
                        if (!probe) {
                            probe = { err: err2, result: result2 };
                        }
                    }
                );
                if (!probe || probe.err || !probe.result || !probe.result.skipped) {
                    probeError = new Error(
                        "A's callback released B's guard: a new page was not skipped"
                    );
                }
                return releaseB();
            }
        );

        waitForFile(outA, GuardWaitMs, err => {
            if (err) {
                return fail(err);
            }
            bgPid = Number(fs.readFileSync(outA + '.pid', 'utf8'));

            //  B starts once A has exited, and holds the guard until A's
            //  callback has been checked
            const start = Date.now();
            const startB = () => {
                let skipped = false;
                runPageAlertCommand(
                    `${q(script)} ${q(outB)} --until`,
                    page,
                    makeLog(),
                    (err2, result) => {
                        if (result && result.skipped) {
                            skipped = true;
                            return;
                        }
                        if (failed) {
                            return;
                        }
                        if (err2 || probeError) {
                            return fail(err2 || probeError);
                        }
                        if (!aCalledBack) {
                            return fail(new Error("B finished before A's callback"));
                        }
                        return done();
                    }
                );
                if (skipped) {
                    if (Date.now() - start > GuardWaitMs) {
                        return fail(new Error('A never released the guard'));
                    }
                    return setTimeout(startB, 20);
                }
                //  B is running: now let A's callback arrive
                process.kill(bgPid, 'SIGKILL');
            };
            startB();
        });
    });

    it('refuses shell syntax, logging each distinct template once', done => {
        const log = makeLog();
        const template = `${q(script)} {message} | tee /tmp/x`;
        const page = { userName: 'bob', nodeId: 1, message: 'x', sessionId: 's' };
        runPageAlertCommand(template, page, log, (err, result) => {
            assert.ifError(err);
            assert.match(result.refused, /shell syntax/);
            runPageAlertCommand(template, page, log, (err2, result2) => {
                assert.ifError(err2);
                assert.ok(result2.refused);
                const errors = log.entries.filter(e => 'error' === e.level);
                assert.equal(errors.length, 1);
                assert.match(errors[0].msg, /sysopChat\.pageAlertCommand/);
                assert.match(errors[0].msg, /ENIG_PAGE_MESSAGE/);
                assert.equal(errors[0].obj.pageAlertCommand, template);
                return done();
            });
        });
    });

    it('a failing command is logged without the message text', done => {
        const log = makeLog();
        runPageAlertCommand(
            `${q(paths.join(tmpDir, 'no-such-program'))} {message}`,
            { userName: 'bob', nodeId: 1, message: 'secret words', sessionId: 's' },
            log,
            err => {
                assert.ok(err);
                const warns = log.entries.filter(e => 'warn' === e.level);
                assert.equal(warns.length, 1);
                assert.ok(!JSON.stringify(warns[0]).includes('secret words'));
                return done();
            }
        );
    });

    it('does not throw when the program cannot even be started (NUL)', () => {
        const log = makeLog();
        let result;
        assert.doesNotThrow(() =>
            runPageAlertCommand(
                `${q(script)}\0x {message}`,
                { userName: 'bob', nodeId: 1, message: 'secret words', sessionId: 's' },
                log,
                err => (result = err)
            )
        );
        assert.ok(result instanceof Error);
        const warns = log.entries.filter(e => 'warn' === e.level);
        assert.equal(warns.length, 1);
        assert.ok(!JSON.stringify(warns).includes('secret'));
        assert.ok(warns[0].obj.code);
    });
});

describe('page_sysop: _notifySysops with a page alert command', () => {
    let PageSysop;
    let clientConnections;
    let sysop;
    let previousConfig;

    function makeClient() {
        const client = new events.EventEmitter();
        client.log = makeLog();
        client.term = { termWidth: 80, termHeight: 25 };
        client.user = { userId: 42, username: 'caller' };
        client.node = 3;
        return client;
    }

    before(() => {
        PageSysop = require('../core/page_sysop.js').getModule;
        clientConnections = require('../core/client_connections.js').clientConnections;
    });

    beforeEach(() => {
        sysop = {
            node: 1,
            user: {
                isAuthenticated: () => true,
                isGroupMember: g => 'sysops' === g,
                isAvailable: () => true,
            },
            written: [],
            queued: [],
        };
        sysop.term = { rawWrite: s => sysop.written.push(s) };
        sysop.interruptQueue = { queueItem: item => sysop.queued.push(item) };
        clientConnections.push(sysop);
    });

    afterEach(() => {
        const i = clientConnections.indexOf(sysop);
        if (i > -1) {
            clientConnections.splice(i, 1);
        }
        if (previousConfig) {
            configModule._popTestConfig(previousConfig);
            previousConfig = null;
        }
    });

    function notify(pageAlertCommand, message) {
        previousConfig = configModule._pushTestConfig({
            debug: { assertsEnabled: false },
            menus: { cls: false },
            general: { boardName: 'Test' },
            sysopChat: { pageAlert: 'command', pageAlertCommand },
        });
        const mod = new PageSysop({
            menuName: 'pageSysop',
            menuConfig: { config: {} },
            client: makeClient(),
        });
        mod._notifySysops('session-1', message);
    }

    it('runs the command with the message as data, never through a shell', function (done) {
        this.timeout(10000);
        if ('win32' === process.platform) {
            return this.skip(); //  the script is run through its #! line
        }
        const tmpDir = fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-page-notify-'));
        const finish = err => {
            fs.rmSync(tmpDir, { recursive: true, force: true });
            return done(err);
        };
        const script = writeRecorderScript(tmpDir);
        const out = paths.join(tmpDir, 'out.json');
        const marker = paths.join(tmpDir, 'marker');
        const message = shellPayload(marker);

        notify(`'${script}' '${out}' "Page from {userName}" {message} {nodeId}`, message);
        assert.equal(sysop.queued.length, 1);

        waitForFile(out, 5000, err => {
            if (err) {
                return finish(err);
            }
            try {
                const { args, env } = JSON.parse(fs.readFileSync(out, 'utf8'));
                assert.deepEqual(args, ['Page from caller', message, '3']);
                assert.equal(env.ENIG_PAGE_MESSAGE, message);
                assert.equal(env.ENIG_PAGE_SESSION, 'session-1');
                assert.equal(fs.existsSync(marker), false);
            } catch (e) {
                return finish(e);
            }
            //  let the script exit before the next test
            return setTimeout(finish, 100);
        });
    });

    it('still notifies sysops when the command cannot be started', () => {
        assert.doesNotThrow(() => notify('/nonexistent/x\0y {message}', 'help\0me'));
        assert.equal(sysop.queued.length, 1);
        assert.equal(sysop.queued[0].sessionId, 'session-1');
        assert.deepEqual(sysop.written, []); //  'command' replaces the BEL
    });

    it('still notifies sysops when the command is refused', () => {
        assert.doesNotThrow(() => notify('notify-send $(id) {message}', '$(id)'));
        assert.equal(sysop.queued.length, 1);
    });
});

describe('page_sysop: sendPage caps the message', () => {
    it('keeps at most MaxPageMessageLength code points, whatever was typed', done => {
        const pageSysop = require('../core/page_sysop.js');
        const SysopChat = require('../core/sysop_chat.js');
        const savedCreateSession = SysopChat.createSession;
        const sessions = [];
        SysopChat.createSession = (client, message) => {
            sessions.push(message);
            return 'session-x';
        };

        const client = new events.EventEmitter();
        client.log = makeLog();
        client.term = { termWidth: 80, termHeight: 25 };
        client.user = { userId: 4242, username: 'caller' };
        client.node = 3;

        const mod = new pageSysop.getModule({
            menuName: 'pageSysop',
            menuConfig: { config: {} },
            client,
        });
        mod._isSysopAvailable = () => true;
        let notified;
        mod._notifySysops = (sessionId, message) => (notified = message);
        mod._showArtAndExit = (art, text, cb) => cb(null);

        const smile = '😀';
        mod.sendPage({ value: { message: '  ' + smile.repeat(1000) + '  ' } }, err => {
            SysopChat.createSession = savedCreateSession;
            assert.ifError(err);
            const expected = smile.repeat(pageSysop.MaxPageMessageLength);
            assert.equal(pageSysop.MaxPageMessageLength, 256);
            assert.deepEqual(sessions, [expected]);
            assert.equal(notified, expected);
            return done();
        });
    });
});
