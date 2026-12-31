'use strict';

//
//  The nodelist browser menu module (#221): what it lists, what a search
//  does to the list, and what it shows of the selected entry. Built without
//  the constructor, as test/menu_module_info_formats.test.js does: the art
//  and the views are the theme's business, tested with the menu templates.
//

const { strict: assert } = require('assert');
const Database = require('better-sqlite3');

const dbModule = require('../core/database.js');
const nodelist = require('../core/ftn_nodelist.js');
const { getModule: NodelistBrowser } = require('../core/nodelist_browser.js');

const LIST =
    'Zone,21,Net_ZC,Auckland,Paul_Hayton,-Unpublished-,300,CM\r\n' +
    'Host,1,Net_One,New_Zealand,Paul_Hayton,-Unpublished-,300,CM\r\n' +
    ',100,Agency_BBS,Dunedin_NZ,Paul_Hayton,-Unpublished-,300,CM,IBN,INA:agency.example.org\r\n' +
    ',101,Second_BBS,Wellington,Ann_Other,-Unpublished-,300,CM,IBN:24555,INA:second.example.org\r\n' +
    'Down,102,Gone_BBS,Nowhere,Jane_Smith,-Unpublished-,300\r\n' +
    ',103,Hostile\x1b[2J_BBS,Nowhere,|01Pipe_Sysop,-Unpublished-,300,ITN\r\n';

function makeView(id) {
    return {
        id,
        text: '',
        hasDrawnOnce: true,
        setText(t, redraw, options) {
            this.text = t;
            this.options = options;
        },
        getData() {
            return this.text;
        },
        clearText() {
            this.text = '';
        },
        redraw() {},
    };
}

describe('nodelist_browser — the menu module (#221)', () => {
    let prevDb;
    let views;
    let shown;

    function makeModule(config = {}) {
        views = {};
        for (let id = 1; id <= 11; id++) {
            views[id] = makeView(id);
        }
        shown = [];
        const mod = Object.create(NodelistBrowser.prototype);
        mod.client = { term: { termWidth: 80 }, log: { warn: () => {} } };
        mod.menuConfig = { config };
        mod.entries = [];
        mod.selected = -1;
        mod.searchText = '';
        mod.more = false;
        mod.page = 0;
        mod.network = null;
        const vc = {
            getView: id => views[id],
            getFocusedView: () => null,
            switchFocus() {},
        };
        mod.viewControllers = { list: vc, search: vc };
        //  the two screens: only that they are asked for
        mod.displayList = (clear, cb) => (shown.push('list'), cb(null));
        mod.displaySearch = cb => (shown.push('search'), cb(null));
        return mod;
    }

    const search = (mod, text) =>
        new Promise((resolve, reject) =>
            mod.search(text, err => (err ? reject(err) : resolve()))
        );
    const addresses = mod => mod.entries.map(e => e.address);

    before(() => {
        prevDb = dbModule.dbs.nodelist;
        const db = new Database(':memory:');
        nodelist.createSchema(db);
        const insert = db.prepare(
            `INSERT INTO node (network, list, zone, net, node, point, address, kind,
                name, location, sysop, phone, speed, flags)
            VALUES (@network, 'nodelist', @zone, @net, @node, @point, @address, @kind,
                @name, @location, @sysop, @phone, @speed, @flags);`
        );
        nodelist
            .parseList(LIST)
            .forEach(e => insert.run(Object.assign({ network: 'fsxnet' }, e)));
        nodelist
            .parseList('Zone,99,Z,Y,X,-,300\r\n,5,Other_Net_BBS,Far,Some_One,-,300\r\n')
            .forEach(e => insert.run(Object.assign({ network: 'othernet' }, e)));
        dbModule.dbs.nodelist = db;
    });

    after(() => {
        dbModule.dbs.nodelist.close();
        dbModule.dbs.nodelist = prevDb;
    });

    it('starts from every node, without the Zone and Host lines', () => {
        const mod = makeModule();
        mod.loadAll();
        assert.deepEqual(addresses(mod), [
            '21:1/100',
            '21:1/101',
            '21:1/102',
            '21:1/103',
            '99:99/5',
        ]);
        assert.equal(mod.selected, 0);
        assert.equal(mod.more, false);
        assert.equal(mod.entries[0].text, '21:1/100');
    });

    it('lists the Zone and Host lines when asked to', () => {
        const mod = makeModule({ nodesOnly: false });
        mod.loadAll();
        assert.equal(mod.entries.length, 8);
    });

    it('keeps to one network when the menu names it', () => {
        const mod = makeModule({ network: 'othernet' });
        mod.loadAll();
        assert.deepEqual(addresses(mod), ['99:99/5']);
    });

    it('shows no more than maxResults, and says there are more', () => {
        const mod = makeModule({ maxResults: 2 });
        mod.loadAll();
        assert.deepEqual(addresses(mod), ['21:1/100', '21:1/101']);
        assert.equal(mod.more, true);

        mod.menuConfig.config.maxResults = 100000;
        assert.equal(mod.maxResults, 500, 'the limit has a limit');
        mod.menuConfig.config.maxResults = 'many';
        assert.equal(mod.maxResults, 200);
    });

    it('says there are more at the largest page size too', () => {
        const insert = dbModule.dbs.nodelist.prepare(
            `INSERT INTO node (network, list, zone, net, node, point, address, kind, name)
            VALUES ('bignet', 'nodelist', 7, 7, ?, 0, ?, 'Node', 'Filler');`
        );
        for (let n = 1; n <= 501; n++) {
            insert.run(n, `7:7/${n}`);
        }
        try {
            const mod = makeModule({ maxResults: 500, network: 'bignet' });
            mod.loadAll();
            assert.equal(mod.entries.length, 500);
            assert.equal(mod.more, true);
        } finally {
            dbModule.dbs.nodelist
                .prepare("DELETE FROM node WHERE network = 'bignet';")
                .run();
        }
    });

    const call = (mod, method) =>
        new Promise((resolve, reject) =>
            mod[method](err => (err ? reject(err) : resolve()))
        );
    const turn = (mod, by) =>
        new Promise((resolve, reject) =>
            mod.turnPage(by, err => (err ? reject(err) : resolve()))
        );

    it('turns the pages of the list, and stops at both ends', async () => {
        const mod = makeModule({ maxResults: 2 });
        mod.loadAll();

        await turn(mod, 1);
        assert.deepEqual(addresses(mod), ['21:1/102', '21:1/103']);
        assert.equal(mod.page, 1);
        assert.equal(mod.selected, 0);

        await turn(mod, 1);
        assert.deepEqual(addresses(mod), ['99:99/5']);
        assert.equal(mod.more, false);

        shown.length = 0;
        await turn(mod, 1);
        assert.deepEqual(addresses(mod), ['99:99/5'], 'no page after the last');
        assert.deepEqual(shown, []);

        await turn(mod, -1);
        await turn(mod, -1);
        assert.deepEqual(addresses(mod), ['21:1/100', '21:1/101']);
        shown.length = 0;
        await turn(mod, -1);
        assert.equal(mod.page, 0, 'no page before the first');
        assert.deepEqual(shown, []);
    });

    it('turns the pages of a search, and a new search starts from the first', async () => {
        const mod = makeModule({ maxResults: 1 });
        await search(mod, 'nowhere');
        assert.deepEqual(addresses(mod), ['21:1/102']);
        await turn(mod, 1);
        assert.deepEqual(addresses(mod), ['21:1/103']);
        assert.equal(mod.searchText, 'nowhere');

        await search(mod, 'agency');
        assert.equal(mod.page, 0);
        assert.deepEqual(addresses(mod), ['21:1/100']);
    });

    describe('with more than one network', () => {
        before(() => {
            dbModule.dbs.nodelist
                .prepare(
                    `INSERT INTO source (network, list, day, year, entries)
                    VALUES ('fsxnet', 'nodelist', 338, 2026, 6), ('othernet', 'nodelist', 338, 2026, 2);`
                )
                .run();
        });
        after(() => dbModule.dbs.nodelist.prepare('DELETE FROM source;').run());

        it('goes from all networks to each one and back', async () => {
            const mod = makeModule({ maxResults: 2 });
            mod.loadAll();
            await turn(mod, 1);

            await call(mod, 'nextNetwork');
            assert.equal(mod.network, 'fsxnet');
            assert.equal(mod.page, 0);
            assert.deepEqual(addresses(mod), ['21:1/100', '21:1/101']);

            await call(mod, 'nextNetwork');
            assert.deepEqual(
                addresses(mod),
                ['99:99/5'],
                'a small network is one key away'
            );
            mod.drawSelected(mod.entries[0]);
            assert.equal(views[10].text, '1 nodes, page 1, othernet');

            await call(mod, 'nextNetwork');
            assert.equal(mod.network, null);
            assert.deepEqual(addresses(mod), ['21:1/100', '21:1/101']);
        });

        it('keeps a search while the network changes', async () => {
            const mod = makeModule();
            await search(mod, 'bbs');
            const all = addresses(mod).length;
            await call(mod, 'nextNetwork');
            await call(mod, 'nextNetwork');
            assert.deepEqual(addresses(mod), ['99:99/5']);
            assert.equal(mod.searchText, 'bbs');
            assert.ok(all > 1);
        });

        it('stays on the network the menu names', async () => {
            const mod = makeModule({ network: 'othernet' });
            mod.loadAll();
            shown.length = 0;
            await call(mod, 'nextNetwork');
            assert.equal(mod.network, null);
            assert.deepEqual(addresses(mod), ['99:99/5']);
            assert.deepEqual(shown, []);
        });
    });

    it('a search replaces the list and goes back to it', async () => {
        const mod = makeModule();
        mod.loadAll();
        await search(mod, '  smith ');
        assert.deepEqual(addresses(mod), ['21:1/102']);
        assert.equal(mod.searchText, 'smith');
        assert.equal(mod.selected, 0);
        assert.deepEqual(shown, ['list']);
    });

    it('a search that finds nothing leaves the list as it was, and says so', async () => {
        const mod = makeModule();
        mod.loadAll();
        await search(mod, 'no such node');
        assert.equal(mod.entries.length, 5);
        assert.equal(mod.searchText, '');
        assert.deepEqual(shown, [], 'still on the search screen');
        assert.equal(views[2].text, 'No node matches that');
    });

    it('an empty search asks for something to look for', async () => {
        const mod = makeModule({ emptySearchText: 'Say what' });
        mod.loadAll();
        await search(mod, '   ');
        await search(mod, undefined);
        assert.equal(views[2].text, 'Say what');
        assert.deepEqual(shown, []);
        assert.equal(mod.entries.length, 5);
    });

    it('shows the selected entry, and how to reach it', async () => {
        const mod = makeModule();
        await search(mod, '21:1/101');
        mod.drawSelected(mod.entries[0]);
        assert.deepEqual(
            [2, 3, 4, 5, 6, 7, 8, 9].map(id => views[id].text),
            [
                'Second BBS',
                'Ann Other',
                '21:1/101',
                'fsxnet',
                'Wellington',
                'second.example.org:24555',
                'CM,IBN:24555,INA:second.example.org',
                'Node',
            ]
        );
        assert.equal(views[10].text, '1 nodes, page 1, all networks');
    });

    it('leaves the default BinkP port out, and says when there is only telnet', async () => {
        const mod = makeModule();
        await search(mod, '21:1/100');
        mod.drawSelected(mod.entries[0]);
        assert.equal(views[7].text, 'agency.example.org');

        await search(mod, '21:1/103');
        mod.drawSelected(mod.entries[0]);
        assert.equal(views[7].text, 'telnet 23');

        await search(mod, '21:1/102');
        mod.drawSelected(mod.entries[0]);
        assert.equal(views[7].text, '');
        assert.equal(views[9].text, 'Down');
    });

    it('gives what a nodelist says to the views as text, not as codes', async () => {
        const mod = makeModule();
        await search(mod, '21:1/103');
        mod.drawSelected(mod.entries[0]);
        assert.deepEqual(views[2].options, { literal: true });
        assert.deepEqual(views[3].options, { literal: true });
        assert.equal(views[3].text, '|01Pipe Sysop');
    });

    it('gives the list rows texts that cannot set colours', async () => {
        //  a list item goes through itemFormat, which draws pipe codes
        const mod = makeModule();
        await search(mod, '21:1/103');
        const [item] = mod.entries;
        assert.equal(item.sysop, '||01Pipe Sysop');
        assert.equal(item.text, '21:1/103');
        assert.equal(
            item.entry.sysop,
            '|01Pipe Sysop',
            'the entry itself is kept as it is'
        );
        assert.ok(
            Object.entries(item).every(
                ([k, v]) =>
                    'entry' === k ||
                    'string' !== typeof v ||
                    !/(^|[^|])\|(\|\|)*[^|]/.test(v)
            ),
            'no single pipe in any text of a row'
        );
    });

    it('clears the entry when nothing is selected', () => {
        const mod = makeModule();
        views[2].text = 'left over';
        mod.drawSelected(undefined);
        assert.equal(views[2].text, '');
        assert.equal(views[10].text, '0 nodes, page 1, all networks');
    });

    it('fills the custom views with the state of the browser', async () => {
        const mod = makeModule({
            maxResults: 1,
            listInfoFormat10: '{selected}/{count}{more} "{searchText}" {list}',
        });
        await search(mod, 'nowhere');
        mod.selected = 0;
        mod.drawSelected(mod.entries[0]);
        assert.equal(views[10].text, '1/1+ "nowhere" nodelist');
    });

    it('lists nothing, and fails nothing, without a nodelist database', () => {
        const db = dbModule.dbs.nodelist;
        dbModule.dbs.nodelist = undefined;
        try {
            const mod = makeModule();
            mod.loadAll();
            assert.deepEqual(mod.entries, []);
            assert.equal(mod.selected, -1);
        } finally {
            dbModule.dbs.nodelist = db;
        }
    });
});
