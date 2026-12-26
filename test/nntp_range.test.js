'use strict';

//
//  XOVER, XHDR and LISTGROUP over a range (#1301): messages are loaded as the
//  reply is sent, not all of them before it starts.
//

const { strict: assert } = require('assert');
const net = require('net');

const { Errors } = require('../core/enig_error.js');

describe('NNTP message ranges', function () {
    this.timeout(10000);

    const configModule = require('../core/config.js');
    const loggerModule = require('../core/logger.js');
    const NNTPPath = require.resolve('../core/servers/content/nntp.js');

    const COUNT = 200;
    const MISSING = 3;
    const BROKEN = 5;

    let logged = [];
    const log = { child: () => log };
    for (const lvl of ['trace', 'debug', 'info', 'warn', 'error', 'fatal']) {
        log[lvl] = (obj, msg) => logged.push({ lvl, uuid: obj.messageUuid, msg });
    }

    let previousConfig;
    let previousLog;
    let previousModule;
    let Message;
    let previousLoad;
    let loaded;
    let server;
    let socket;

    before(function () {
        previousConfig = configModule._pushTestConfig({
            debug: { assertsEnabled: false },
            general: { boardName: 'TestBoard' },
            contentServers: { nntp: {} },
        });
        previousLog = loggerModule.log;
        loggerModule.log = log;
        previousModule = require.cache[NNTPPath];
        delete require.cache[NNTPPath];

        //  required here: another test may have reloaded it by now
        Message = require('../core/message.js');
        previousLoad = Message.prototype.load;
        Message.prototype.load = function ({ uuid }, cb) {
            loaded += 1;
            const index = parseInt(uuid.split('-')[1]);
            if (MISSING === index) {
                return cb(Errors.DoesNotExist('no longer available'));
            }
            if (BROKEN === index) {
                return cb(new Error('database is locked'));
            }
            this.messageId = index;
            this.messageUuid = uuid;
            this.subject = `Subject ${index}`;
            this.toUserName = 'All';
            this.fromUserName = 'Tester';
            this.message = 'one\r\ntwo';
            return cb(null);
        };
    });

    after(function () {
        Message.prototype.load = previousLoad;
        if (previousModule) {
            require.cache[NNTPPath] = previousModule;
        } else {
            delete require.cache[NNTPPath];
        }
        loggerModule.log = previousLog;
        configModule._popTestConfig(previousConfig);
    });

    beforeEach(async function () {
        loaded = 0;
        logged = [];
        const { NNTPServer } = require(NNTPPath);
        server = new NNTPServer({ secure: false }, 'NNTP');
        server._selectGroup = async (session, name) => {
            const messageList = [];
            for (let index = 1; index <= COUNT; ++index) {
                messageList.push({
                    messageUuid: `${name}-${index}`,
                    areaTag: name,
                    index,
                });
            }
            session.group = { name, min_index: 1, max_index: COUNT, total: COUNT };
            session.groupInfo = { areaTag: name, messageList };
            return true;
        };
        await server.listen('nntp://127.0.0.1:0');
    });

    afterEach(async function () {
        socket.destroy();
        await server.close();
    });

    //  sends |commands| at once and resolves with all lines up to the 205
    function run(...commands) {
        return new Promise((resolve, reject) => {
            socket = net.connect(server.server.address().port, '127.0.0.1');
            let reply = '';
            socket.setEncoding('utf8');
            socket.on('error', reject);
            socket.on('data', data => (reply += data));
            socket.on('close', () => resolve(reply.split('\r\n')));
            socket.write([...commands, 'QUIT', ''].join('\r\n'));
        });
    }

    const indexes = Array.from({ length: COUNT }, (_, i) => i + 1).filter(
        i => MISSING !== i && BROKEN !== i
    );

    it('XOVER sends each message before loading the whole range', async function () {
        let loadedAtFirst;
        const build = server._buildHeaderField;
        server._buildHeaderField = function (...args) {
            loadedAtFirst = loadedAtFirst || loaded;
            return build.apply(this, args);
        };

        const lines = await run('GROUP a', 'XOVER 1-');
        const start = lines.findIndex(l => l.startsWith('224'));
        const overview = lines.slice(start + 1, lines.indexOf('.', start));
        assert.deepEqual(
            overview.map(l => l.split('\t').slice(0, 2)),
            indexes.map(i => [`${i}`, `Subject ${i}`])
        );
        assert.deepEqual(overview[0].split('\t').slice(6, 8), ['8', '2']);
        assert.equal(loaded, COUNT);
        assert.ok(loadedAtFirst < 5, `${loadedAtFirst} loaded before the first line`);
    });

    it('keeps the group a range was asked for when another is selected', async function () {
        const lines = await run('GROUP a', 'XHDR newsgroups 1-', 'GROUP b');
        const start = lines.findIndex(l => l.startsWith('22'));
        const headers = lines.slice(start + 1, lines.indexOf('.', start));
        assert.deepEqual(
            headers,
            indexes.map(i => `${i} a`)
        );
    });

    it('warns of a message that fails to load, but not of a deleted one', async function () {
        await run('GROUP a', 'XOVER 1-');
        assert.deepEqual(
            logged
                .filter(l => /failed to load/.test(l.msg))
                .map(({ lvl, uuid }) => [lvl, uuid]),
            [
                ['debug', `a-${MISSING}`],
                ['warn', `a-${BROKEN}`],
            ]
        );
    });

    it('answers a range without messages with 423', async function () {
        const lines = await run('GROUP a', `XOVER ${COUNT + 1}-`);
        assert.ok(
            lines.some(l => l.startsWith('423')),
            lines.join('\n')
        );
    });

    it('LISTGROUP lists the article numbers', async function () {
        const lines = await run('LISTGROUP a');
        const start = lines.findIndex(l => l.startsWith('211'));
        assert.deepEqual(
            lines.slice(start + 1, lines.indexOf('.', start)),
            indexes.map(String)
        );
    });
});
