'use strict';

//
//  An NNTP POST longer than contentServers.nntp.maxArticleLength is read to
//  its terminating "." line but not posted (#1293): the client gets 441 and
//  the session carries on with the next command.
//

const { strict: assert } = require('assert');
const { Duplex } = require('stream');

const configModule = require('../core/config.js');
const loggerModule = require('../core/logger.js');

describe('NNTP POST — maxArticleLength', function () {
    let nntp;
    let NNTPServerBase;
    let origGet;
    let origLog;
    let origImport;
    let nntpConfig;
    let importedArticles;
    const warnings = [];

    before(function () {
        origGet = configModule.get;
        nntpConfig = {};
        const testConfig = {
            debug: { assertsEnabled: false },
            menus: { cls: false },
            general: { boardName: 'TestBoard' },
            contentServers: { nntp: nntpConfig },
        };
        configModule.get = () => testConfig;

        //  nntp.js captures the logger at load too, and asks it for a child
        origLog = loggerModule.log;
        const log = { child: () => log };
        for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal']) {
            log[level] = () => {};
        }
        log.warn = (obj, msg) => warnings.push({ obj, msg });
        loggerModule.log = log;

        //  lazy, after the config and logger above: nntp.js captures both at load
        delete require.cache[require.resolve('../core/servers/content/nntp.js')];
        nntp = require('../core/servers/content/nntp.js');
        NNTPServerBase = require('nntp-server');
        origImport = nntp.NNTPServer._importMessage;
    });

    after(function () {
        nntp.NNTPServer._importMessage = origImport;
        configModule.get = origGet;
        loggerModule.log = origLog;
        delete require.cache[require.resolve('../core/servers/content/nntp.js')];
    });

    beforeEach(function () {
        importedArticles = [];
        warnings.length = 0;
        for (const key of Object.keys(nntpConfig)) {
            delete nntpConfig[key];
        }

        nntp.NNTPServer._importMessage = (session, articleLines, cb) => {
            importedArticles.push(articleLines);
            return cb(null);
        };
    });

    //  An authenticated session on an in-memory stream. |send| writes lines
    //  as a client would; |waitFor| resolves once |count| replies matching
    //  it are in.
    function connect() {
        const replies = [];
        const waiters = [];
        let pending = '';

        const stream = new Duplex({
            read() {},
            write(chunk, enc, done) {
                pending += chunk.toString();
                let crlf;
                while ((crlf = pending.indexOf('\r\n')) > -1) {
                    replies.push(pending.slice(0, crlf));
                    pending = pending.slice(crlf + 2);
                }
                waiters.slice().forEach(w => w());
                return done();
            },
        });

        const server = new nntp.NNTPServer(
            {
                commands: Object.assign({}, NNTPServerBase.commands, {
                    POST: nntp.PostCommand,
                }),
                session: nntp.ProxySession,
            },
            'NNTP'
        );

        const session = nntp.ProxySession.create(server, stream);
        session.authenticated = true;
        session.authUser = { username: 'poster' };

        return {
            session,
            replies,
            send: lines => lines.forEach(line => stream.push(`${line}\r\n`)),
            //  all of |lines| in a single write, as a pipelining client sends them
            sendTogether: lines => stream.push(lines.map(l => `${l}\r\n`).join('')),
            waitFor: (re, count = 1) =>
                new Promise(resolve => {
                    const check = () => {
                        const found = replies.filter(r => re.test(r));
                        if (found.length >= count) {
                            waiters.splice(waiters.indexOf(check), 1);
                            resolve(found[count - 1]);
                        }
                    };
                    waiters.push(check);
                    check();
                }),
            close: () => stream.destroy(),
        };
    }

    function article(bodyLines) {
        return [
            'From: Poster <poster@example.com>',
            'Newsgroups: conf.area',
            'Subject: Test',
            '',
            ...bodyLines,
            '.',
        ];
    }

    it('answers 441 to a longer article and keeps the session working', async function () {
        nntpConfig.maxArticleLength = 16384; //  the smallest taken as meant
        const client = connect();

        client.send(['POST']);
        await client.waitFor(/^340 /);
        client.send(article(Array(400).fill('x'.repeat(60)))); //  ~25 KB
        await client.waitFor(/^441 /);

        assert.equal(importedArticles.length, 0);
        assert.deepEqual(client.session.articleLinesBuffer, []);
        assert.ok(
            warnings.some(w => /maxArticleLength/.test(w.msg)),
            'expected a warning'
        );

        //  the lines after the limit were read as article, not as commands
        assert.ok(
            !client.replies.some(r => /^50[01] /.test(r)),
            `article lines were taken as commands: ${client.replies.join(' | ')}`
        );

        client.send(['DATE']);
        await client.waitFor(/^111 /);

        //  and a short post still goes through
        client.send(['POST']);
        await client.waitFor(/^340 /, 2);
        client.send(article(['Short body.']));
        await client.waitFor(/^240 /);
        assert.equal(importedArticles.length, 1);
        assert.ok(importedArticles[0].includes('Short body.'));

        client.close();
    });

    it('imports a post once when commands follow it in the same write', async function () {
        //  an import that takes a while, as a real one does
        let imports = 0;
        nntp.NNTPServer._importMessage = (session, articleLines, cb) => {
            imports += 1;
            setTimeout(() => cb(null), 25);
        };
        const client = connect();

        client.send(['POST']);
        await client.waitFor(/^340 /);
        const before = client.replies.length;
        client.sendTogether([...article(['Pipelined body.']), 'DATE', 'DATE', 'QUIT']);
        await client.waitFor(/^205 /);

        assert.equal(imports, 1, `imported ${imports} times`);
        assert.deepEqual(
            client.replies.slice(before).map(r => r.slice(0, 3)),
            ['240', '111', '111', '205']
        );
        client.close();
    });

    it('posts an article within the limit', async function () {
        const lines = article(Array(300).fill('z'.repeat(60))); //  ~19 KB
        //  as sent: CRLF after every line but the "."
        nntpConfig.maxArticleLength = lines
            .slice(0, -1)
            .reduce((sum, l) => sum + Buffer.byteLength(l) + 2, 0);
        const client = connect();

        client.send(['POST']);
        await client.waitFor(/^340 /);
        client.send(lines);
        await client.waitFor(/^240 /);

        assert.equal(importedArticles.length, 1);
        client.close();
    });

    it('has no limit when maxArticleLength is 0', async function () {
        nntpConfig.maxArticleLength = 0;
        const client = connect();

        client.send(['POST']);
        await client.waitFor(/^340 /);
        client.send(article(Array(2000).fill('x'.repeat(600)))); //  ~1.2 MB
        await client.waitFor(/^240 /);

        assert.equal(importedArticles.length, 1);
        client.close();
    });

    it('takes a limit below 16 KiB as a mistake and uses 1 MiB', async function () {
        nntpConfig.maxArticleLength = 64; //  meant as KB
        const client = connect();

        client.send(['POST']);
        await client.waitFor(/^340 /);
        client.send(article(Array(400).fill('x'.repeat(60)))); //  ~25 KB
        await client.waitFor(/^240 /);

        assert.equal(importedArticles.length, 1);
        assert.ok(
            warnings.some(w => /taken as a mistake/.test(w.msg)),
            'expected a warning about the limit'
        );
        client.close();
    });

    it('limits to 1 MiB when maxArticleLength is not set', async function () {
        const client = connect();

        client.send(['POST']);
        await client.waitFor(/^340 /);
        client.send(article(Array(2000).fill('x'.repeat(600)))); //  ~1.2 MB
        await client.waitFor(/^441 /);

        assert.equal(importedArticles.length, 0);
        client.close();
    });
});
