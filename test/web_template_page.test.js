'use strict';

//
//  Content-Length counts bytes. It used to be the number of characters, so a
//  page with non-ASCII text lost its last bytes in the browser.
//

const { strict: assert } = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const paths = require('path');

const WebServerModule = require('../core/servers/content/web.js').getModule;

describe('WebServerModule.routeTemplateFilePage()', function () {
    let dir;
    let server;

    beforeEach(done => {
        dir = fs.mkdtempSync(paths.join(os.tmpdir(), 'enigma-web-template-'));
        const templatePath = paths.join(dir, 'page.html');
        fs.writeFileSync(templatePath, '<html><body>%BOARDNAME%</body></html>');

        const web = Object.create(WebServerModule.prototype);
        server = http.createServer((req, resp) =>
            web.routeTemplateFilePage(
                templatePath,
                (templateData, cb) =>
                    cb(null, templateData.replace('%BOARDNAME%', 'Café ½')),
                resp
            )
        );
        server.listen(0, '127.0.0.1', done);
    });

    afterEach(done => {
        fs.rmSync(dir, { recursive: true, force: true });
        server.close(done);
    });

    it('sends the whole page when it has non-ASCII text', async () => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
        assert.equal(await response.text(), '<html><body>Café ½</body></html>');
    });
});
