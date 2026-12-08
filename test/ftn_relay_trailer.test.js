'use strict';

//
//  An echomail message relayed onward keeps the tear line and origin it
//  arrived with as its only trailer (#1285). The import put them back on the
//  stored body and kept them as ftn_tear_line / ftn_origin properties too;
//  neither the body nor the properties may turn into a second trailer, and
//  ENiGMA's own tear line and origin must not be added to someone else's
//  message. Locally written mail is unchanged.
//

const { strict: assert } = require('assert');
const fsp = require('fs/promises');
const path = require('path');

const { createHarness } = require('./ftn_export_harness.js');

const OWN_TEAR = '--- ENiGMA 1/2 TEST';
const OWN_ORIGIN = ' * Origin: Test BBS (1:218/700)';
const ORIG_TEAR = '--- Mystic BBS v1.12';
const ORIG_ORIGIN = ' * Origin: Orig BBS (1:2/3)';

describe('ftn_bso - EchoMail relay trailer (#1285)', function () {
    this.timeout(20000);

    const h = createHarness();
    before(() => h.setup('ftnrelaytrailer'));
    after(() => h.teardown());

    //  an uplink seen for the first time is only seeded, so run once up front
    before(async () => {
        const { err } = await h.runRelay(h.makeModule());
        assert.ifError(err);
    });

    //  every packet body written for |uplinkDir| as text
    async function packetBodies() {
        const out = [];
        async function walk(dir) {
            for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
                const p = path.join(dir, e.name);
                if (e.isDirectory()) {
                    await walk(p);
                } else if (/\.pkt$/i.test(e.name)) {
                    out.push((await fsp.readFile(p)).toString('latin1'));
                }
            }
        }
        await walk(path.join(h.root, 'outbound'));
        return out;
    }

    const count = (text, needle) => text.split(needle).length - 1;

    it('keeps the original tear line and origin as the only trailer', async () => {
        const body = `Hello world\r\n${ORIG_TEAR}\r\n${ORIG_ORIGIN}\r\n`;
        await h.addImported({
            areaTag: 'relay_a',
            seenBy: '218/701',
            path: '218/701',
            msgId: '1:218/701 0000bb01',
            subject: 'with trailer',
            body,
            props: { ftn_tear_line: ORIG_TEAR, ftn_origin: ORIG_ORIGIN },
        });
        const { err } = await h.runRelay(h.makeModule());
        assert.ifError(err);

        const packets = (await packetBodies()).filter(t => t.includes('with trailer'));
        assert.ok(packets.length > 0, 'relayed somewhere');
        for (const text of packets) {
            assert.equal(count(text, '--- '), 1, 'one tear line');
            assert.equal(count(text, ' * Origin: '), 1, 'one origin');
            assert.ok(text.includes(ORIG_TEAR));
            assert.ok(text.includes(ORIG_ORIGIN));
            assert.ok(!text.includes(OWN_TEAR));
            assert.ok(!text.includes(OWN_ORIGIN));
            //  SEEN-BY and PATH are still updated, after the trailer
            assert.ok(/SEEN-BY: /.test(text));
            assert.ok(text.indexOf(ORIG_ORIGIN) < text.indexOf('SEEN-BY: '));
            assert.ok(/\x01PATH: 218\/701 218\/700\r/.test(text), 'PATH gains us');
        }
    });

    it('adds no trailer to a relayed message that has none', async () => {
        await h.addImported({
            areaTag: 'relay_a',
            seenBy: '218/701',
            msgId: '1:218/701 0000bb02',
            subject: 'no trailer',
            body: 'Just text.',
        });
        const { err } = await h.runRelay(h.makeModule());
        assert.ifError(err);

        const packets = (await packetBodies()).filter(t => t.includes('no trailer'));
        assert.ok(packets.length > 0, 'relayed somewhere');
        for (const text of packets) {
            assert.ok(text.includes('Just text.'));
            assert.ok(!text.includes('--- '), 'no tear line');
            assert.ok(!text.includes(' * Origin: '), 'no origin');
            assert.ok(/SEEN-BY: /.test(text));
            assert.ok(/\x01PATH: 218\/700\r/.test(text));
        }
    });

    it('still gives locally written mail our own tear line and origin', async () => {
        await h.addLocal({ areaTag: 'local_a', subject: 'local one', body: 'Mine.' });
        const { err } = await h.runExportScan(h.makeModule());
        assert.ifError(err);

        const packets = (await packetBodies()).filter(t => t.includes('local one'));
        assert.ok(packets.length > 0);
        for (const text of packets) {
            assert.equal(count(text, OWN_TEAR), 1);
            assert.equal(count(text, OWN_ORIGIN), 1);
        }
    });

    it('relays an LF-stored body, and sends local CRLF mail, with CR line ends only (#1296)', async () => {
        await h.addImported({
            areaTag: 'relay_a',
            seenBy: '218/701',
            msgId: '1:218/701 0000bb03',
            subject: 'lf stored',
            body: 'first\nsecond\nthird',
        });
        const { err } = await h.runRelay(h.makeModule());
        assert.ifError(err);
        const relayed = (await packetBodies()).filter(t => t.includes('lf stored'));
        assert.ok(relayed.length > 0);
        for (const text of relayed) {
            assert.ok(text.includes('first\rsecond\rthird\r'));
            assert.ok(!/\n/.test(text.slice(text.indexOf('AREA:'))), 'no LF in body');
        }

        await h.addLocal({
            areaTag: 'local_a',
            subject: 'crlf local',
            body: 'one\r\ntwo\r\n',
        });
        const res = await h.runExportScan(h.makeModule());
        assert.ifError(res.err);
        const local = (await packetBodies()).filter(t => t.includes('crlf local'));
        assert.ok(local.length > 0);
        for (const text of local) {
            const body = text.slice(text.indexOf('AREA:'));
            assert.ok(!/\n/.test(body), 'no LF in body');
            assert.ok(body.includes('one\rtwo\r' + OWN_TEAR + '\r'), 'no empty line');
        }
    });
});
