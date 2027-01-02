'use strict';

const { strict: assert } = require('assert');
const paths = require('path');
const fs = require('fs');
const os = require('os');
const hjson = require('hjson');
const _ = require('lodash');

const ConfigLoader = require('../core/config_loader.js');
const { validateMenuMethods } = require('../core/config/refs');
const {
    makeMethodResolver,
    defaultMethodResolver,
    exportedNames,
    couldExport,
    modulePathFor,
} = require('../core/config/method_resolver');
const { describeIssue, IssueCodes, Severity } = require('../core/config/issue');

const CORE = paths.join(__dirname, '..', 'core');
const MENU_DIR = paths.join(__dirname, '../misc/menu_templates');

//  the lists as the board has them, and a mods directory of our own
let modsDir;
const resolver = () =>
    makeMethodResolver({
        systemMenuMethodPath: paths.join(CORE, 'system_menu_method.js'),
        systemViewValidatePath: paths.join(CORE, 'system_view_validate.js'),
        modsPath: modsDir,
    });

const issuesOf = (menus, prompts) =>
    validateMenuMethods({ menus, prompts }, resolver()).map(
        i => `${i.path}: ${describeIssue(i).message}`
    );

describe('methods a menu names (#1496)', () => {
    before(() => {
        modsDir = fs.mkdtempSync(paths.join(os.tmpdir(), 'enigma_methods_'));
        fs.mkdirSync(paths.join(modsDir, 'my_mod'));
        fs.writeFileSync(
            paths.join(modsDir, 'my_mod', 'my_mod.js'),
            "'use strict';\nexports.goThere = (menu, formData, extraArgs, cb) => cb(null);\n"
        );
        fs.writeFileSync(
            paths.join(modsDir, 'literal.js'),
            'function run(menu, formData, extraArgs, cb) { cb(null); }\nmodule.exports = { run, other: run };\n'
        );
        fs.writeFileSync(
            paths.join(modsDir, 'elsewhere.js'),
            "module.exports = require('./literal.js');\n"
        );
    });

    after(() => {
        fs.rmSync(modsDir, { recursive: true, force: true });
    });

    describe('@systemMethod as an action or a next', () => {
        it('is fine when core/system_menu_method.js exports it', () => {
            assert.deepEqual(
                issuesOf({
                    a: {
                        next: '@systemMethod:logoff',
                        submit: [{ value: { x: 1 }, action: '@systemMethod:prevMenu' }],
                    },
                }),
                []
            );
        });

        it('is reported when it does not, with the one that was meant', () => {
            assert.deepEqual(
                issuesOf({
                    a: {
                        form: {
                            0: {
                                actionKeys: [
                                    {
                                        keys: ['escape'],
                                        action: '@systemMethod:prevMenuu',
                                    },
                                ],
                            },
                        },
                    },
                }),
                [
                    'menus.a.form.0.actionKeys[0].action: system method "prevMenuu" is not defined in core/system_menu_method.js -- did you mean "prevMenu"?',
                ]
            );
        });

        it('is an error: the action fails when somebody gets to it', () => {
            const [issue] = validateMenuMethods(
                { menus: { a: { next: '@systemMethod:nope' } } },
                resolver()
            );
            assert.equal(issue.code, IssueCodes.UnresolvedRef);
            assert.equal(issue.severity, Severity.Error);
        });

        it('is found in every shape a next or an action takes', () => {
            const found = issuesOf({
                a: {
                    //  ACS alternatives
                    next: [
                        { acs: 'AR2', next: '@systemMethod:nope1' },
                        { next: 'someMenu' },
                    ],
                    submit: {
                        '*': [
                            {
                                value: { command: 'X' },
                                //  and a random choice
                                action: ['@systemMethod:logoff', '@systemMethod:nope2'],
                            },
                            {
                                value: 1,
                                action: [{ acs: 'ID1', action: '@systemMethod:nope3' }],
                            },
                        ],
                    },
                },
            }).map(line => line.split(':')[0]);
            assert.deepEqual(found, [
                'menus.a.next[0].next',
                'menus.a.submit.*[0].action[1]',
                'menus.a.submit.*[1].action[0].action',
            ]);
        });

        it('is looked for in prompts too', () => {
            assert.deepEqual(
                issuesOf(
                    {},
                    { p: { actionKeys: [{ keys: ['q'], action: '@systemMethod:nope' }] } }
                ).map(line => line.split(':')[0]),
                ['prompts.p.actionKeys[0].action']
            );
        });

        it('says so when the name is a validation method', () => {
            assert.deepEqual(
                issuesOf({ a: { next: '@systemMethod:validateNonEmpty' } }),
                [
                    'menus.a.next: system method "validateNonEmpty" is not defined in core/system_menu_method.js -- that is a validation method, for a view\'s "validate"',
                ]
            );
        });
    });

    describe('what is not a method of the system', () => {
        it("leaves a method of the menu's own module alone", () => {
            //  registered in menuMethods when the module is constructed
            assert.deepEqual(
                issuesOf({
                    a: {
                        next: '@method:anythingAtAll',
                        submit: [{ value: 1, action: '@method:neverHeardOfIt' }],
                        mci: { ET1: { validate: '@method:mineToo' } },
                    },
                }),
                []
            );
        });

        it('leaves every other asset type alone, and a bare menu name', () => {
            assert.deepEqual(
                issuesOf({
                    a: {
                        next: 'logoff',
                        art: '@art:nope',
                        submit: [
                            { value: 1, action: '@menu:nope' },
                            { value: 2, action: '@systemModule:nope' },
                            { value: 3, action: '@userModule:nope' },
                            { value: 4, action: '@prompt:nope' },
                            { value: 5, action: '@config:nope' },
                            { value: 6, action: '@sysStat:nope' },
                            { value: 7, action: '@reference:nope' },
                        ],
                    },
                }),
                []
            );
        });

        it('leaves a method spec alone where nothing calls it', () => {
            //  only an action, a next and a validate are run
            assert.deepEqual(
                issuesOf({
                    a: {
                        desc: '@systemMethod:nope',
                        config: { note: '@systemMethod:nope' },
                        mci: { TL1: { text: '@systemMethod:nope' } },
                    },
                }),
                []
            );
        });
    });

    describe("@systemMethod as a view's validate", () => {
        it('is fine when core/system_view_validate.js exports it', () => {
            assert.deepEqual(
                issuesOf({
                    a: {
                        form: {
                            0: {
                                mci: {
                                    ET1: { validate: '@systemMethod:validateNonEmpty' },
                                },
                            },
                        },
                    },
                }),
                []
            );
        });

        it('is reported when it does not', () => {
            assert.deepEqual(
                issuesOf({
                    a: { mci: { ET1: { validate: '@systemMethod:validateNonEmtpy' } } },
                }),
                [
                    'menus.a.mci.ET1.validate: validation method "validateNonEmtpy" is not defined in core/system_view_validate.js -- did you mean "validateNonEmpty"?',
                ]
            );
        });

        it('says so when the name is a menu method', () => {
            assert.deepEqual(
                issuesOf({ a: { mci: { ET1: { validate: '@systemMethod:logoff' } } } }),
                [
                    'menus.a.mci.ET1.validate: validation method "logoff" is not defined in core/system_view_validate.js -- that is a menu method, for an "action" or a "next"',
                ]
            );
        });
    });

    describe('a method with a location', () => {
        it('is fine when the module is there and could export it', () => {
            assert.deepEqual(
                issuesOf({
                    a: {
                        next: '@method:my_mod/my_mod.js:goThere',
                        submit: [
                            //  no extension: ".js" is added
                            { value: 1, action: '@method:my_mod/my_mod:goThere' },
                            //  the location is looked at first for this one too
                            { value: 2, action: '@systemMethod:literal:run' },
                            { value: 3, action: '@method:literal:other' },
                        ],
                    },
                }),
                []
            );
        });

        it('is reported when there is no such file', () => {
            assert.deepEqual(issuesOf({ a: { next: '@method:my_mod/gone:goThere' } }), [
                `menus.a.next: method module "my_mod/gone" is not defined in paths.mods -- no "${paths.join(
                    modsDir,
                    'my_mod/gone.js'
                )}"`,
            ]);
        });

        it('is reported when the module could not be exporting it', () => {
            assert.deepEqual(
                issuesOf({ a: { next: '@method:my_mod/my_mod:goElsewhere' } }),
                [
                    `menus.a.next: method "goElsewhere" is not defined in ${paths.join(
                        modsDir,
                        'my_mod/my_mod.js'
                    )}`,
                ]
            );
        });

        it('says nothing of a module whose exports are not in its text', () => {
            assert.deepEqual(issuesOf({ a: { next: '@method:elsewhere:whatever' } }), []);
        });

        it('says nothing when there is no mods directory to look in', () => {
            const methods = makeMethodResolver({
                systemMenuMethodPath: paths.join(CORE, 'system_menu_method.js'),
            });
            assert.deepEqual(
                validateMenuMethods(
                    { menus: { a: { next: '@method:my_mod/gone:goThere' } } },
                    methods
                ),
                []
            );
        });
    });

    describe('a spec that does not parse', () => {
        it('is reported: the action fails when somebody gets to it', () => {
            const issues = validateMenuMethods(
                {
                    menus: {
                        a: { next: '@systemMethod:prevMenu()' },
                        b: { submit: [{ value: 1, action: '@method:' }] },
                    },
                },
                resolver()
            );
            assert.deepEqual(
                issues.map(i => [i.path, i.code, i.severity]),
                [
                    ['menus.a.next', IssueCodes.InvalidFormat, Severity.Error],
                    [
                        'menus.b.submit[0].action',
                        IssueCodes.InvalidFormat,
                        Severity.Error,
                    ],
                ]
            );
            assert.match(describeIssue(issues[0]).message, /"@systemMethod:name"/);
        });
    });

    describe('fail open', () => {
        it('checks nothing without a resolver, or without a menu file', () => {
            assert.deepEqual(
                validateMenuMethods({ menus: { a: { next: '@systemMethod:nope' } } }),
                []
            );
            assert.deepEqual(validateMenuMethods(undefined, resolver()), []);
        });

        it('checks nothing against a list it could not read', () => {
            const methods = makeMethodResolver({
                systemMenuMethodPath: paths.join(modsDir, 'not-there.js'),
                systemViewValidatePath: paths.join(modsDir, 'not-there-either.js'),
                modsPath: modsDir,
            });
            assert.equal(methods.menuMethods, undefined);
            assert.equal(methods.viewValidators, undefined);
            assert.deepEqual(
                validateMenuMethods(
                    {
                        menus: {
                            a: {
                                next: '@systemMethod:nope',
                                mci: { ET1: { validate: '@systemMethod:nope' } },
                            },
                        },
                    },
                    methods
                ),
                []
            );
        });
    });
});

describe('the method resolver (#1496)', () => {
    it('reads the names the two core modules really export', () => {
        //
        //  The lists are read from the text, so that validating a menu file
        //  loads nothing. This is what keeps that honest: the same names as
        //  requiring the module gives.
        //
        const methods = defaultMethodResolver({ paths: {} });
        for (const [file, names] of [
            ['system_menu_method.js', methods.menuMethods],
            ['system_view_validate.js', methods.viewValidators],
        ]) {
            const real = require(paths.join(CORE, file));
            assert.deepEqual(
                names.slice().sort(),
                Object.keys(real)
                    .filter(k => _.isFunction(real[k]))
                    .sort(),
                file
            );
        }
    });

    it('does not load a module to look into it', () => {
        const dir = fs.mkdtempSync(paths.join(os.tmpdir(), 'enigma_methods_load_'));
        try {
            const marker = paths.join(dir, 'loaded');
            fs.writeFileSync(
                paths.join(dir, 'side_effect.js'),
                `require('fs').writeFileSync(${JSON.stringify(
                    marker
                )}, 'x');\nexports.run = () => {};\n`
            );
            const methods = makeMethodResolver({ modsPath: dir });
            assert.equal(methods.inModule('side_effect', 'run').found, true);
            assert.equal(methods.inModule('side_effect', 'walk').found, false);
            assert.equal(fs.existsSync(marker), false);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('takes the file handleAction() would require', () => {
        assert.equal(modulePathFor('/m', 'a/b'), paths.join('/m', 'a/b.js'));
        assert.equal(modulePathFor('/m', 'a/b.js'), paths.join('/m', 'a/b.js'));
        assert.equal(modulePathFor('/m', 'a/b.mjs'), paths.join('/m', 'a/b.mjs'));
    });

    it('lists "exports.name =" and "module.exports.name ="', () => {
        assert.deepEqual(
            exportedNames(
                'exports.one = one;\n  module.exports.two = function () {};\n// exports.three = 3;\nconst x = exports.four;\n'
            ),
            ['one', 'two']
        );
        assert.equal(exportedNames(undefined), undefined);
    });

    describe('whether a module could export a name', () => {
        it('is yes when the name is a word of its text', () => {
            assert.ok(couldExport('module.exports = { run };', 'run'));
            assert.ok(
                couldExport('class A { static run() {} }\nmodule.exports = A;', 'run')
            );
            assert.ok(couldExport('exports.$run = 1;', '$run'));
        });

        it('is no when it is only part of another word', () => {
            assert.ok(!couldExport('exports.runner = 1; exports.rerun = 2;', 'run'));
            assert.ok(!couldExport('exports.run_all = 1;', 'run'));
        });

        it('takes every character of the name as it is written', () => {
            //  a name may hold ".", "-" and "/", which mean something to a RegExp
            assert.ok(!couldExport('exports.aXb = 1;', 'a.b'));
            assert.ok(
                couldExport("exports['a.b'] = 1;".replace('exports[', 'x['), 'a.b')
            );
            assert.ok(!couldExport('exports.ab = 1;', 'a\\b'));
            assert.ok(!couldExport('exports.run = 1;', '(run|walk)'));
        });

        it('is yes when the exports come from somewhere else', () => {
            for (const source of [
                "module.exports = require('./x');",
                "module.exports = { ...require('./x') };",
                'Object.assign(module.exports, other);',
                'Object.assign(exports, other);',
                'for (const n of names) { exports[n] = make(n); }',
                'Object.defineProperty(exports, name, { get: () => 1 });',
            ]) {
                assert.ok(couldExport(source, 'run'), source);
            }
        });
    });

    it('parses a method spec as core/asset.js does', () => {
        const asset = require('../core/asset.js');
        const sample = [
            '@systemMethod:logoff',
            '@method:doIt',
            '@method:my_mod/my_mod.js:doIt',
            '@systemMethod:some/where:doIt',
            '@method:',
            '@systemMethod:prevMenu()',
            '@method:a:b:c',
        ];
        for (const spec of sample) {
            const parsed = asset.parseAsset(spec);
            const menus = { a: { next: spec } };
            const malformed = validateMenuMethods(
                { menus },
                { menuMethods: undefined, viewValidators: undefined }
            ).some(i => IssueCodes.InvalidFormat === i.code);
            assert.equal(malformed, !parsed, spec);
        }
    });
});

describe('methods in the shipped menu templates (#1496)', () => {
    const INCLUDES = [
        'message_base',
        'private_mail',
        'login',
        'new_user',
        'doors',
        'file_base',
        'activitypub',
    ];

    function generatedMenuConfig() {
        const read = name =>
            hjson.parse(
                fs
                    .readFileSync(paths.join(MENU_DIR, `${name}.in.hjson`), 'utf8')
                    .replace(/%INCLUDE_FILES%/g, '')
            );
        const config = read('main');
        INCLUDES.forEach(inc => _.defaultsDeep(config, read(inc)));
        return new ConfigLoader({ hotReload: false })._resolveAtSpecs(config);
    }

    const everyTemplate = () => {
        const config = { menus: {}, prompts: {} };
        fs.readdirSync(MENU_DIR)
            .filter(f => f.endsWith('.in.hjson'))
            .forEach(f => {
                const parsed = hjson.parse(
                    fs
                        .readFileSync(paths.join(MENU_DIR, f), 'utf8')
                        .replace(/%INCLUDE_FILES%/g, '')
                        .replace(/XXXXX/g, 'x')
                );
                Object.assign(config.menus, parsed.menus || {});
                Object.assign(config.prompts, parsed.prompts || {});
            });
        return config;
    };

    const methods = () =>
        defaultMethodResolver({ paths: { mods: paths.join(__dirname, '..', 'mods') } });

    it('is reading something', () => {
        const specs = JSON.stringify(generatedMenuConfig()).match(/@systemMethod:\w+/g);
        assert.ok(specs.length > 100, `expected many, found ${specs.length}`);
    });

    it('every method they name is there', () => {
        assert.deepEqual(
            validateMenuMethods(generatedMenuConfig(), methods()).map(
                i => `${i.path} -> ${i.spec || i.value}`
            ),
            []
        );
    });

    it('in the templates that are not included by default too', () => {
        assert.deepEqual(
            validateMenuMethods(everyTemplate(), methods()).map(
                i => `${i.path} -> ${i.spec || i.value}`
            ),
            []
        );
    });
});
