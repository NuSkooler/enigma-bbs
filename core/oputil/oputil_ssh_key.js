/* jslint node: true */
/* eslint-disable no-console */
'use strict';

//	ENiGMA½
const {
    initConfig,
    printUsageAndSetExitCode,
    argv,
    ExitCodes,
    getAnswers,
} = require('./oputil_common.js');
const getHelpFor = require('./oputil_help.js').getHelpFor;

//	deps
const async = require('async');
const crypto = require('crypto');
const fs = require('fs');
const paths = require('path');

exports.handleSSHKeyCommand = handleSSHKeyCommand;

//  for tests
exports.getHostKeyPath = getHostKeyPath;
exports.getExistingTarget = getExistingTarget;
exports.getOwnershipHint = getOwnershipHint;
exports.getCreateQuestions = getCreateQuestions;
exports.checkPassphrase = checkPassphrase;
exports.generateHostKey = generateHostKey;
exports.writeHostKey = writeHostKey;
exports.createHostKey = createHostKey;
exports.MINIMUM_PASSPHRASE_LENGTH = 8;

const MINIMUM_PASSPHRASE_LENGTH = exports.MINIMUM_PASSPHRASE_LENGTH;
const HOST_KEY_FILE_MODE = 0o600;
const HOST_KEY_DIR_MODE = 0o700;

//
//  The file the SSH server reads: loginServers.ssh.privateKeyPem. Its default
//  (core/config_default.js) is already absolute, under the install directory.
//  A relative value is read relative to the directory the server is started
//  from, so it is resolved the same way here, and the absolute path is what
//  the operator is shown.
//
function getHostKeyPath(config) {
    const keyPath = config?.loginServers?.ssh?.privateKeyPem;
    if (!keyPath || 'string' !== typeof keyPath) {
        return null;
    }
    return paths.resolve(keyPath);
}

//
//  What is at |keyPath| now, or null for nothing. lstat, so a symbolic link
//  counts even when what it points to is gone. |uid| is the owner of the file
//  the server reads (the link's target, when there is one).
//
function getExistingTarget(keyPath) {
    let lst;
    try {
        lst = fs.lstatSync(keyPath);
    } catch (e) {
        if ('ENOENT' === e.code) {
            return null;
        }
        throw e;
    }

    const existing = { isSymbolicLink: lst.isSymbolicLink(), uid: lst.uid };
    if (existing.isSymbolicLink) {
        existing.linkTarget = fs.readlinkSync(keyPath);
        try {
            existing.uid = fs.statSync(keyPath).uid;
        } catch (e) {
            //  dangling: keep the link's own owner
        }
    }
    return existing;
}

//
//  A replaced key is a new file, owned by whoever runs oputil. If that is not
//  who owned the old one, the BBS (running as that owner) may not be able to
//  read it.
//
function getOwnershipHint(existing, uid) {
    if (!existing || 'number' !== typeof uid || existing.uid === uid) {
        return null;
    }
    return (
        `The new key is owned by the account that ran this command (uid ${uid}); ` +
        `the old one was owned by uid ${existing.uid}. ` +
        'Make sure the account the BBS runs under can read it.'
    );
}

//  Returns an error message, or null when |input| can be the passphrase.
function checkPassphraseValue(input) {
    input = input || '';
    if (input.length < MINIMUM_PASSPHRASE_LENGTH) {
        return `The passphrase must be at least ${MINIMUM_PASSPHRASE_LENGTH} characters.`;
    }
    if (input !== input.trim()) {
        return 'The passphrase cannot start or end with a space.';
    }
    return null;
}

function getCreateQuestions({ keyPath, existing, force }) {
    const questions = [
        {
            name: 'createNew',
            message: `Generate a new SSH host key at ${keyPath}?`,
            type: 'confirm',
            default: false,
        },
    ];

    if (existing && !force) {
        const what = existing.isSymbolicLink
            ? `${keyPath} is a symbolic link to ${existing.linkTarget}; replacing it writes a new file in its place.`
            : `${keyPath} already exists.`;
        questions.push({
            name: 'replaceExisting',
            message: `${what} Replace it? Callers will see a new host key.`,
            type: 'confirm',
            default: false,
            when: answers => answers.createNew,
        });
    }

    const wanted = answers =>
        answers.createNew && (!existing || force || answers.replaceExisting);

    questions.push(
        {
            name: 'passphrase',
            message: 'SSH host key passphrase:',
            type: 'password',
            mask: '*',
            when: wanted,
            validate: input => checkPassphraseValue(input) || true,
        },
        {
            name: 'passphraseConfirm',
            message: 'Confirm passphrase:',
            type: 'password',
            mask: '*',
            when: wanted,
        }
    );

    return questions;
}

//
//  Returns an error message, or null when the passphrase can be used. Taken
//  as typed: the server hands privateKeyPass to ssh2 as it is, so trimming
//  here would make the key and the configuration disagree.
//
function checkPassphrase(passphrase, confirm) {
    const problem = checkPassphraseValue(passphrase);
    if (problem) {
        return problem;
    }
    if (passphrase !== confirm) {
        return 'The passphrases do not match.';
    }
    return null;
}

//
//  A 2048 bit RSA key as a traditional encrypted PKCS#1 PEM
//  ("BEGIN RSA PRIVATE KEY", Proc-Type/DEK-Info AES-128-CBC): the same form
//  as `openssl rsa -aes128 -traditional`, and what the server's ssh2 stack
//  loads with loginServers.ssh.privateKeyPass. Generated in process, so the
//  passphrase is never on a command line.
//
function generateHostKey(passphrase, cb) {
    crypto.generateKeyPair(
        'rsa',
        {
            modulusLength: 2048,
            publicExponent: 0x10001,
            publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
            privateKeyEncoding: {
                type: 'pkcs1',
                format: 'pem',
                cipher: 'aes-128-cbc',
                passphrase,
            },
        },
        (err, publicKey, privateKey) => {
            return cb(err, privateKey);
        }
    );
}

//
//  Writes |pem| to |keyPath| with mode 0600, creating the directory (0700) if
//  it is not there; an existing directory is left as it is. Without
//  |replace| an existing file is an error (EEXIST) and is left alone. With it,
//  the key goes to a temporary file in the same directory that is then renamed
//  over the old one, so the new file has 0600 whatever the old one had, and a
//  failure part way leaves the old key in place.
//
function writeHostKey(keyPath, pem, { replace = false } = {}, cb) {
    try {
        fs.mkdirSync(paths.dirname(keyPath), {
            recursive: true,
            mode: HOST_KEY_DIR_MODE,
        });

        if (!replace) {
            fs.writeFileSync(keyPath, pem, { mode: HOST_KEY_FILE_MODE, flag: 'wx' });
            return cb(null);
        }

        const tempPath = `${keyPath}.${process.pid}.${crypto
            .randomBytes(4)
            .toString('hex')}.tmp`;
        try {
            fs.writeFileSync(tempPath, pem, { mode: HOST_KEY_FILE_MODE, flag: 'wx' });
            //  the umask can only remove bits, but be explicit
            fs.chmodSync(tempPath, HOST_KEY_FILE_MODE);
            fs.renameSync(tempPath, keyPath);
        } catch (e) {
            try {
                fs.unlinkSync(tempPath);
            } catch (ignored) {
                //  nothing to remove
            }
            throw e;
        }
        return cb(null);
    } catch (e) {
        return cb(e);
    }
}

function createHostKey({ keyPath, passphrase, replace = false }, cb) {
    if (!replace && getExistingTarget(keyPath)) {
        const err = new Error(`${keyPath} already exists`);
        err.code = 'EEXIST';
        return cb(err);
    }

    generateHostKey(passphrase, (err, pem) => {
        if (err) {
            return cb(err);
        }
        return writeHostKey(keyPath, pem, { replace }, cb);
    });
}

function createNew(cb) {
    const force = true === argv.force;

    async.waterfall(
        [
            function init(callback) {
                //  the key needs only the configuration, not the databases
                return initConfig(callback);
            },
            function prompt(callback) {
                const keyPath = getHostKeyPath(require('../config.js').get());
                if (!keyPath) {
                    return callback(
                        new Error('loginServers.ssh.privateKeyPem is not set')
                    );
                }

                let existing;
                try {
                    existing = getExistingTarget(keyPath);
                } catch (e) {
                    return callback(e);
                }
                getAnswers(getCreateQuestions({ keyPath, existing, force }), answers => {
                    if (
                        !answers.createNew ||
                        (existing && !force && !answers.replaceExisting)
                    ) {
                        console.info('No key was written.');
                        return callback('exit');
                    }

                    const problem = checkPassphrase(
                        answers.passphrase,
                        answers.passphraseConfirm
                    );
                    if (problem) {
                        return callback(new Error(`${problem} No key was written.`));
                    }

                    return callback(null, {
                        keyPath,
                        passphrase: answers.passphrase,
                        replace: !!existing,
                        existing,
                    });
                });
            },
            function create(opts, callback) {
                console.info('Generating SSH host key...');
                createHostKey(opts, err => {
                    if (err) {
                        return callback(err);
                    }

                    console.info(`SSH host key written to ${opts.keyPath}`);
                    console.info(
                        'Set loginServers.ssh.privateKeyPass in your configuration to the passphrase you entered.'
                    );
                    const hint = getOwnershipHint(
                        opts.existing,
                        process.getuid ? process.getuid() : undefined
                    );
                    if (hint) {
                        console.info(hint);
                    }
                    return callback(null);
                });
            },
        ],
        err => {
            return cb(err);
        }
    );
}

function handleSSHKeyCommand() {
    if (true === argv.help) {
        return printUsageAndSetExitCode(getHelpFor('SSH'), ExitCodes.ERROR);
    }

    const action = argv._[1];

    switch (action) {
        case 'create':
            return createNew(err => {
                if (err && 'exit' !== err) {
                    return printUsageAndSetExitCode(
                        `Error: ${err.message}`,
                        ExitCodes.ERROR
                    );
                }
            });

        default:
            return printUsageAndSetExitCode(getHelpFor('SSH'), ExitCodes.ERROR);
    }
}
