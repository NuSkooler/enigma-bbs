'use strict';

const { strict: assert } = require('assert');
const os = require('os');

const configModule = require('../core/config.js');
const loggerModule = require('../core/logger.js');
const Door = require('../core/door.js');
const FileTransferModule = require('../core/file_transfer.js').getModule;

//
//  node-pty often reports a process exit from inside its native (Node-API)
//  callback, where Node drops a throw (DEP0168) instead of raising it. Every
//  onExit handler hands the exit on from a fresh turn, so a throw from what
//  runs next reaches uncaughtException rather than vanishing (#1473; the
//  archiver one is in archive_util_timeout.test.js, #1470).
//
//  Each case runs a real child (node itself) several times, so the native
//  callback path is taken at least once, and has the code called on exit
//  throw.
//

const Thrown = 'thrown on exit';
const Runs = 5;

//  a child that exits at once, with 0
const QuickExit = ['-e', ''];

//
//  Calls |startRun()| |Runs| times, one after the other; each run must end
//  in a throw of |Thrown| that is raised to uncaughtException.
//
function expectEveryThrowRaised(startRun, done) {
    const mochaHandlers = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');

    let raised = 0;
    let finished = false;
    const restore = () => {
        process.removeListener('uncaughtException', onUncaught);
        mochaHandlers.forEach(h => process.on('uncaughtException', h));
    };
    const end = err => {
        if (finished) {
            return;
        }
        finished = true;
        restore();
        return done(err);
    };
    const onUncaught = e => {
        if (Thrown !== e.message) {
            return end(e);
        }
        ++raised;
        return next();
    };
    process.on('uncaughtException', onUncaught);

    let started = 0;
    const next = () => {
        if (finished) {
            return;
        }
        if (started === Runs) {
            try {
                assert.equal(raised, Runs);
            } catch (e) {
                return end(e);
            }
            return end();
        }
        ++started;
        startRun();
        //  a dropped throw leaves the run waiting here
        const pending = started;
        setTimeout(() => {
            if (raised < pending && started === pending) {
                end(new Error(`run ${pending}: the throw was swallowed, not raised`));
            }
        }, 3000).unref();
    };
    next();
}

function throwOnExit() {
    throw new Error(Thrown);
}

describe('pty exit handlers: a throw on exit is raised (#1473)', function () {
    this.timeout(30000);

    describe('file transfer protocol', () => {
        function makeTransfer() {
            const noop = () => {};
            const client = {
                session: { uniqueId: 'node1-session' },
                user: { username: 'tester' },
                term: { termWidth: 80, termHeight: 25, passThroughWrite: noop },
                setTemporaryDirectDataHandler: noop,
                restoreDataHandler: noop,
                explicitActivityTimeUpdate: noop,
                log: { warn: noop, debug: noop, info: noop, trace: noop, error: noop },
            };

            //  the module without its MenuModule constructor
            return Object.assign(Object.create(FileTransferModule.prototype), {
                client,
                direction: 'send',
                protocolConfig: {
                    external: { sendCmd: process.execPath, sendArgs: QuickExit },
                },
                recvDirectory: os.tmpdir(),
                sendQueue: [],
            });
        }

        it('raises a throw from the callback', done => {
            expectEveryThrowRaised(() => {
                makeTransfer().executeExternalProtocolHandler(QuickExit, {}, err => {
                    assert.ifError(err);
                    throwOnExit();
                });
            }, done);
        });
    });

    describe('scheduled event @execute', () => {
        let EventScheduler;
        let prevConfig;
        let prevLog;
        let scheduler;

        before(() => {
            EventScheduler = require('../core/event_scheduler.js');
        });

        beforeEach(() => {
            //  the run's finish logs it; that is the code called on exit here
            const noop = () => {};
            const log = {
                trace: noop,
                debug: noop,
                info: (obj, msg) => {
                    if (/^Scheduled event "t" finished$/.test(msg)) {
                        throwOnExit();
                    }
                },
                warn: noop,
                error: noop,
                fatal: noop,
                child: () => log,
            };
            prevLog = loggerModule.log;
            loggerModule.log = log;
        });

        afterEach(done => {
            loggerModule.log = prevLog;
            if (prevConfig) {
                configModule._popTestConfig(prevConfig);
                prevConfig = null;
            }
            if (scheduler) {
                const s = scheduler;
                scheduler = null;
                return s.shutdown(() => done());
            }
            return done();
        });

        it('raises a throw from finishing the run', function (done) {
            if ('win32' === process.platform) {
                this.skip();
            }

            prevConfig = configModule._pushTestConfig({
                eventScheduler: {
                    events: {
                        t: { action: `@execute:${process.execPath}`, args: QuickExit },
                    },
                },
            });
            const statLog = {
                getSystemStat: () => undefined,
                setSystemStat: (name, value, cb) => cb && cb(null),
            };
            scheduler = new EventScheduler.EventSchedulerModule({ statLog });
            scheduler.startup(err => {
                assert.ifError(err);
                expectEveryThrowRaised(() => {
                    assert.equal(scheduler.runNow('t'), 'started');
                }, done);
            });
        });
    });

    describe('door', () => {
        function makeClient(info) {
            const noop = () => {};
            return {
                session: { uniqueId: 'node1-session' },
                user: { userId: 1, getSanitizedName: () => 'tester' },
                term: {
                    termWidth: 80,
                    termHeight: 25,
                    write: noop,
                    writeDoorOutput: noop,
                    output: {
                        writableLength: 0,
                        pipe: noop,
                        unpipe: noop,
                        resume: noop,
                    },
                },
                log: { warn: noop, debug: noop, info: info || noop, trace: noop },
            };
        }

        function runDoor(client, exeInfo, cb) {
            const door = new Door(client);
            door.prepare('stdio', err => {
                assert.ifError(err);
                door.run(
                    Object.assign(
                        {
                            name: 'test',
                            cmd: process.execPath,
                            args: QuickExit,
                            cwd: os.tmpdir(),
                            node: 1,
                            env: process.env,
                        },
                        exeInfo
                    ),
                    cb
                );
            });
        }

        it('raises a throw from what follows the pre-command', done => {
            //  starting the door, after the pre-command, is what throws
            const info = (obj, msg) => {
                if (/^Executing external door \(/.test(msg)) {
                    throwOnExit();
                }
            };
            expectEveryThrowRaised(() => {
                runDoor(
                    makeClient(info),
                    { preCmd: process.execPath, preCmdArgs: QuickExit },
                    () => {
                        throw new Error('the door ran; the pre-command did not throw');
                    }
                );
            }, done);
        });

        it('raises a throw from the callback', done => {
            expectEveryThrowRaised(() => {
                runDoor(makeClient(), {}, err => {
                    assert.ifError(err);
                    throwOnExit();
                });
            }, done);
        });
    });
});
