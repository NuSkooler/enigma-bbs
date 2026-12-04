'use strict';

//
//  Version strings that other systems parse -- FTN kludges and tearlines,
//  QWK and Blue Wave packets, dropfiles, the SSH ident, MRC, bbs_link -- carry
//  the plain release version (package.json), never the git describe string
//  core/version.js getVersion() builds for local display
//  (0.7.0-14-gabc1234-dirty). Those formats have specs and length limits that
//  other software relies on.
//

const { strict: assert } = require('assert');
const fs = require('fs');
const paths = require('path');

const releaseVersion = require('../package.json').version;

const Root = paths.join(__dirname, '..');

//  Modules that write a version into something another system reads
const WireModules = [
    'core/ftn_util.js',
    'core/misc_util.js',
    'core/scanner_tossers/ftn_bso.js',
    'core/qwk_mail_packet.js',
    'core/bluewave_mail_packet.js',
    'core/dropfile.js',
    'core/bbs_link.js',
    'core/servers/login/ssh.js',
    'core/servers/chat/mrc_multiplexer.js',
];

//  The suffix git describe adds: -<n>-g<hash>, -g<hash>, -dirty
const DescribeSuffix = /-g[0-9a-f]{4,}|-dirty/;

describe('Version strings in interop formats', function () {
    it('no module that writes an interop format uses the git describe string', function () {
        for (const rel of WireModules) {
            const file = paths.join(Root, rel);
            if (!fs.existsSync(file)) {
                continue;
            }
            const src = fs.readFileSync(file, 'utf8');
            assert.ok(
                !/\bgetVersion\s*\(/.test(src),
                `${rel} calls getVersion(); interop formats use getReleaseVersion()`
            );
        }
    });

    describe('FTN', function () {
        const ftnUtil = require('../core/ftn_util.js');
        const { getCleanEnigmaVersion } = require('../core/misc_util.js');

        it('the tearline carries the release version', function () {
            const tear = ftnUtil.getTearLine();
            assert.ok(tear.startsWith(`--- ENiGMA 1/2 v${releaseVersion} (`), tear);
            assert.ok(!DescribeSuffix.test(tear), tear);
        });

        it('the PID (FSC-0046) carries the clean release version', function () {
            const pid = ftnUtil.getProductIdentifier();
            assert.ok(pid.startsWith(`ENiGMA1/2 ${getCleanEnigmaVersion()} (`), pid);
            assert.ok(!DescribeSuffix.test(pid), pid);
        });

        it('the Via line (FRL-1005) carries the clean release version', function () {
            const via = ftnUtil.getVia('21:1/100@fsxnet');
            assert.ok(via.endsWith(` ENiGMA1/2 ${getCleanEnigmaVersion()}`), via);
            assert.ok(!DescribeSuffix.test(via), via);
        });

        it('the clean version is the release version, with no describe suffix', function () {
            const clean = getCleanEnigmaVersion();
            assert.ok(!DescribeSuffix.test(clean), clean);
            assert.ok(!/\s/.test(clean), clean);
        });
    });

    describe('SSH identification string (RFC 4253 section 4.2)', function () {
        const { getSSHSoftwareVersion } = require('../core/misc_util.js');

        //  softwareversion: printable US-ASCII, no whitespace, no minus sign
        const SoftwareVersion = /^[\x21-\x2c\x2e-\x7e]+$/;

        it('is ENiGMA_BBS_<release version>, with no hyphen or describe suffix', function () {
            const ident = getSSHSoftwareVersion();
            assert.ok(SoftwareVersion.test(ident), ident);
            assert.equal(ident, `ENiGMA_BBS_${releaseVersion.replace(/-/g, '_')}`);
            assert.ok(!DescribeSuffix.test(ident), ident);
        });

        it('turns a hyphen or other disallowed character into an underscore', function () {
            assert.equal(getSSHSoftwareVersion('0.7.0'), 'ENiGMA_BBS_0.7.0');
            assert.equal(getSSHSoftwareVersion('0.7.0-rc.1'), 'ENiGMA_BBS_0.7.0_rc.1');
            assert.equal(getSSHSoftwareVersion('0.6.3-beta'), 'ENiGMA_BBS_0.6.3_beta');
            assert.equal(getSSHSoftwareVersion('1.0 x½'), 'ENiGMA_BBS_1.0_x_');
        });

        it('the SSH login server uses it as its ident', function () {
            const src = fs.readFileSync(
                paths.join(Root, 'core/servers/login/ssh.js'),
                'utf8'
            );
            assert.ok(/\bident:\s*getSSHSoftwareVersion\(\)/.test(src), 'ssh.js ident');
        });

        it('the server sends SSH-2.0-ENiGMA_BBS_<version> on the wire', function (done) {
            const net = require('net');
            const { Server } = require('ssh2');
            const { generateKeys } = require('./helpers/ssh_keys.js');
            const hostKey = generateKeys('ed25519').private;
            const server = new Server({
                hostKeys: [hostKey],
                ident: getSSHSoftwareVersion(),
            });

            server.listen(0, '127.0.0.1', () => {
                const sock = net.connect(server.address().port, '127.0.0.1');
                let buf = '';
                let finished = false;
                const finish = err => {
                    if (finished) {
                        return;
                    }
                    finished = true;
                    sock.destroy();
                    server.close();
                    done(err);
                };
                sock.on('error', finish);
                sock.on('data', d => {
                    buf += d.toString('latin1');
                    const eol = buf.indexOf('\r\n');
                    if (-1 === eol) {
                        return;
                    }
                    const line = buf.slice(0, eol);
                    try {
                        assert.equal(line, `SSH-2.0-${getSSHSoftwareVersion()}`);
                        //  255 characters at most, including the CR LF
                        assert.ok(line.length + 2 <= 255, line);
                        const [proto, protoVersion, ...rest] = line.split('-');
                        assert.equal(proto, 'SSH');
                        assert.equal(protoVersion, '2.0');
                        assert.equal(
                            rest.length,
                            1,
                            `hyphen in softwareversion: ${line}`
                        );
                    } catch (e) {
                        return finish(e);
                    }
                    finish();
                });
            });
        });
    });
});
