'use strict';

//
//  A throwaway ENiGMA instance for tests that start a real ./main.js:
//  test/live/shutdown.live.js, and .github/scripts/install-check.js in the
//  Install workflow.
//
//  writeInstance() lays out its own configuration tree under |dir| --
//  databases, logs, an empty menu file -- with only telnet enabled, on
//  127.0.0.1:|port|. Nothing touches the checkout's own config/.
//

const fs = require('fs');
const net = require('net');
const paths = require('path');
const hjson = require('hjson');

const REPO_ROOT = paths.join(__dirname, '..', '..');

//  A TCP port the OS considers free right now
function freePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
    });
}

//  Returns the config directory to pass to ./main.js --config
function writeInstance(dir, port, boardName = 'Test Instance') {
    const configDir = paths.join(dir, 'config');
    ['config', 'security', 'db/mods', 'logs', 'drop', 'mail'].forEach(d =>
        fs.mkdirSync(paths.join(dir, d), { recursive: true })
    );

    fs.writeFileSync(paths.join(configDir, 'menu.hjson'), '{ menus: {}, prompts: {} }\n');

    const config = {
        general: {
            boardName,
            menuFile: paths.join(configDir, 'menu.hjson'),
            achievementFile: paths.join(REPO_ROOT, 'config', 'achievements.hjson'),
        },
        paths: {
            config: configDir + paths.sep,
            security: paths.join(dir, 'security') + paths.sep,
            db: paths.join(dir, 'db') + paths.sep,
            modsDb: paths.join(dir, 'db', 'mods') + paths.sep,
            logs: paths.join(dir, 'logs') + paths.sep,
            dropFiles: paths.join(dir, 'drop') + paths.sep,
            emailInbound: paths.join(dir, 'mail') + paths.sep,
        },
        loginServers: {
            telnet: { enabled: true, port, address: '127.0.0.1' },
            ssh: { enabled: false },
            webSocket: { ws: { enabled: false }, wss: { enabled: false } },
        },
        contentServers: {
            web: { http: { enabled: false }, https: { enabled: false } },
            gopher: { enabled: false },
            nntp: { nntp: { enabled: false }, nntps: { enabled: false } },
        },
        chatServers: { mrc: { enabled: false } },
    };

    fs.writeFileSync(
        paths.join(configDir, 'config.hjson'),
        hjson.stringify(config, { emitRootBraces: true, space: 4, eol: '\n' })
    );
    return configDir + paths.sep;
}

module.exports = { REPO_ROOT, freePort, writeInstance };
