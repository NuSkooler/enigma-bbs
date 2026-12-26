'use strict';

//  Stands in for an archiver run under a pty: FAKE_ARCHIVER ARCHIVE [...].
//  The archive's name, less its extension, says how it behaves:
//
//  ok        prints a listing line and exits
//  fail      exits with code 3
//  prompt    asks for a password and waits for an answer that never comes
//  stubborn  as prompt, but ignores SIGHUP
//  chatty    prints forever
//  slow      prints every 100 ms for 3.6 s, then exits
//
const paths = require('path');

const archivePath = process.argv[2] || '';
const mode = paths.basename(archivePath, paths.extname(archivePath));

if ('ok' === mode) {
    process.stdout.write('   12  FILE_ID.DIZ\r\n');
} else if ('fail' === mode) {
    process.exitCode = 3;
} else if ('prompt' === mode) {
    process.stdout.write('[upload.zip] FILE_ID.DIZ password: ');
    process.stdin.resume();
} else if ('stubborn' === mode) {
    process.on('SIGHUP', () => {});
    process.stdout.write('[upload.zip] FILE_ID.DIZ password: ');
    setInterval(() => {}, 1000);
} else if ('chatty' === mode) {
    setInterval(() => process.stdout.write('.'), 50);
} else if ('slow' === mode) {
    let printed = 0;
    const timer = setInterval(() => {
        process.stdout.write('.');
        if (++printed >= 36) {
            clearInterval(timer);
        }
    }, 100);
}
