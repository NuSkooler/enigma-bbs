'use strict';

const { strict: assert } = require('assert');
const { EventEmitter } = require('events');
const pty = require('node-pty');

const Door = require('../core/door');
const { log } = require('../core/logger');
const User = require('../core/user');

describe('Door and pre-command arguments', () => {
    let originalSpawn;
    let spawned;

    beforeEach(() => {
        spawned = [];
        originalSpawn = pty.spawn;
        pty.spawn = (cmd, args) => {
            spawned.push({ cmd, args });
            const child = new EventEmitter();
            child.onData = () => {};
            child.kill = () => {};
            child.onExit = handler => process.nextTick(() => handler({ exitCode: 0 }));
            return child;
        };
    });

    afterEach(() => {
        pty.spawn = originalSpawn;
    });

    for (const [username, sanitized] of [
        ['-Zoë/"Ace" & {node}', '-ZoëAce & {node}'],
        ['/\\', 'user42'],
    ]) {
        it(`passes ${username} as one literal argument and keeps filenames sanitized`, done => {
            const user = new User();
            user.userId = 42;
            user.username = username;
            const output = { pipe() {}, unpipe() {}, resume() {} };
            const door = new Door({
                user,
                log,
                term: { termWidth: 80, termHeight: 25, output },
            });
            const exeInfo = {
                node: 3,
                cwd: '/doors',
                preCmd: 'prepare',
                preCmdArgs: ['{userId}', '{userName}', '--', '{userNameRaw}'],
                cmd: 'game',
                args: ['{node}', '{cwd}/{userName}', '--', '{userNameRaw}'],
            };

            door.prepare('stdio', err => {
                assert.ifError(err);
                door.run(exeInfo, runErr => {
                    assert.ifError(runErr);
                    assert.deepEqual(spawned, [
                        { cmd: 'prepare', args: ['42', sanitized, '--', username] },
                        {
                            cmd: 'game',
                            args: ['3', `/doors/${sanitized}`, '--', username],
                        },
                    ]);
                    done();
                });
            });
        });
    }
});
