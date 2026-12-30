'use strict';

//
//  echoLinksOf() is what the tosser reads for the links of a message area
//  (#752).
//

const { strict: assert } = require('assert');

const links = require('../core/ftn_area_links.js');

describe('ftn_area_links — the links of an FTN message area (#752)', () => {
    it('gives the configured uplinks, as a new array', () => {
        const area = { network: 'fsxnet', tag: 'FSX_GEN', uplinks: ['21:1/100'] };
        const result = links.echoLinksOf(area);
        assert.deepEqual(result, ['21:1/100']);
        assert.notEqual(result, area.uplinks);
        result.push('21:9/9');
        assert.deepEqual(area.uplinks, ['21:1/100']);
    });

    it('reads uplinks written as one string, without changing them', () => {
        const area = {
            network: 'fsxnet',
            tag: 'FSX_GEN',
            uplinks: '21:1/100 21:1/121.2',
        };
        assert.deepEqual(links.echoLinksOf(area), ['21:1/100', '21:1/121.2']);
        assert.equal(area.uplinks, '21:1/100 21:1/121.2');
    });

    it('gives no links for an area without uplinks, or no area at all', () => {
        assert.deepEqual(links.echoLinksOf({ network: 'fsxnet', tag: 'FSX_GEN' }), []);
        assert.deepEqual(links.echoLinksOf(undefined), []);
    });
});
