#!/usr/bin/env node
/**
 * What changes on disk while its project is open is there at the next request:
 * a package that is updated (`npm install`, a generator that writes into
 * node_modules), whichever way its files are replaced, and a file that comes to
 * a referenced project (another branch in git). And "Reload Projects" reads
 * every file of every project again, also one that changed without an event.
 *
 * It need not be a file of the project: auto-imports are offered from packages
 * that nothing imports, and the config of a referenced project says which files
 * that one has. Only TypeScript 7 knows what it has read of those.
 *
 * A tab keeps its unsaved text whatever happens around it: also when its file
 * is in no project for a while.
 *
 * Every answer is compared with stock 6.0.3's, through the protocol of tsserver
 * only. `editor`: the editor watches the files (VS Code), and tells tsserver of
 * those that tsserver asked it to watch; otherwise tsserver watches them itself,
 * and hears only of files that come and go in node_modules, in stock as well.
 *
 * Usage: node tools/triage-disk-changes.mjs [text in the name of a case]
 *   STOCK_TSSERVER_PATH: tsserver.js of a stock 6.0.3 (default: npm pack)
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { execSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const filter = process.argv[2] ?? '';
const config = (compilerOptions, more) => JSON.stringify({ compilerOptions: { strict: true, types: [], lib: ['es2020'], module: 'esnext', moduleResolution: 'bundler', ...compilerOptions }, include: ['src'], ...more });
const main = from => `import { v } from "${from}";\nexport const n: number = v;\n`;
const v = type => `export declare const v: ${type};\n`;
const pkg = version => JSON.stringify({ name: 'dep', version, types: 'i.d.ts' });
const project = name => ({ [`${name}/tsconfig.json`]: config({ noEmit: true }), [`${name}/src/main.ts`]: main('dep') });
const installed = { 'node_modules/dep/package.json': pkg('1.0.0'), 'node_modules/dep/i.d.ts': v('number') };
/** Two projects that share a package. */
const files = { ...project('a'), ...project('b'), ...installed };
/** The project b references a, and has a file of it. */
const references = {
	...project('a'),
	...installed,
	'a/tsconfig.json': config({ composite: true, outDir: 'out' }),
	'a/src/x.ts': 'export const v = 1;\n',
	'b/tsconfig.json': config({ composite: true, outDir: 'out' }, { references: [{ path: '../a' }] }),
	'b/src/main.ts': main('../../a/src/x'),
};

/** Nobody watches a/src/x.ts from the moment that it is no file of a and that another file is opened, until b includes it. */
const left = { ...project('a'), ...project('b'), ...installed, 'a/src/x.ts': 'declare var fromX: number;\n', 'b/src/main.ts': 'export const n: number = fromX;\n\n', 'c/main.ts': 'export {};\n' };
const forgotten = [at => fs.writeFileSync(at('a/tsconfig.json'), config({}, { include: ['src/main.ts'] })), (at, server) => server.send('open', { file: at('c/main.ts') })];
const wide = config({}, { include: ['src', '../a/src/x.ts'] });

/** A tab has another type for `v`, and nobody saves it. */
const shared = { ...files, 'a/src/main.ts': main('../../shared/x'), 'shared/x.ts': 'export const v = 1;\n' }, unsaved = { 'shared/x.ts': 'export const v = "";\n' };
const link = at => {
	fs.mkdirSync(at('node_modules'));
	fs.symlinkSync(at('shared'), at('node_modules/linked'), 'junction');
};
const firstLine = text => (at, server) => server.send('change', { file: at('a/src/main.ts'), line: 1, offset: 1, endLine: 2, endOffset: 1, insertString: `${text}\n` });

/** a asks for the names that begin with `uniq`, from packages that it has in its package.json and does not import. */
const lone = (version, name, at = '') => ({ [`${at}node_modules/lone/package.json`]: JSON.stringify({ name: 'lone', version, types: 'i.d.ts' }), [`${at}node_modules/lone/i.d.ts`]: `export declare const ${name}: 1;\n` });
const offering = (more = {}) => ({ ...files, 'a/package.json': JSON.stringify({ dependencies: { dep: '1', lone: '1', later: '1', tools: '1' } }), 'a/src/main.ts': `${main('dep')}uniq\n`, ...more });
const write = files => at => {
	for (const [name, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(at(name)), { recursive: true });
		fs.writeFileSync(at(name), text);
	}
};
/** As a package manager does: the files have the time that they were published with, whatever was there. */
const install = files => at => {
	write(files)(at);
	for (const name of Object.keys(files)) for (const written of [name, path.dirname(name)]) fs.utimesSync(at(written), 499162500, 499162500);
};
const remove = name => at => fs.rmSync(at(name), { recursive: true });
/** A package of the workspace, by a link. */
const tools = { 'tools/package.json': JSON.stringify({ name: 'tools', version: '1.0.0', types: 'src/i.ts' }), 'tools/tsconfig.json': config({ noEmit: true }), 'tools/src/i.ts': 'export * from "./util";\n', 'tools/src/util.ts': 'export const uniqUtil = 1;\n' };
/** What a tab has, and what the disk has then. */
const tab = { ...files, 'a/src/main.ts': main('./x'), 'a/src/x.ts': 'export const v = 1;\n' }, newTab = { 'a/src/x.ts': 'export const v = "", uniqDisk = 1;\n' };
const linkTools = at => {
	fs.mkdirSync(at('node_modules'), { recursive: true });
	fs.symlinkSync(at('tools'), at('node_modules/tools'), 'junction');
};
/** b imports a file of a, whose config is another one: TS6307 for a file that no config names. */
const referenced = (options, more) => at => fs.writeFileSync(at('a/tsconfig.json'), config({ composite: true, outDir: 'out', ...options }, more));
/** b imports what a builds, which is not there: the config of a says that `out/x.js` is of `src/x.ts`. */
const built = { ...references, 'a/tsconfig.json': config({ composite: true, outDir: 'out', rootDir: 'src' }), 'b/src/main.ts': main('../../a/out/x') };

/** `unsaved`: the texts of open tabs; `change`: what happens on disk, in steps, of which the editor tells unless `silent`; `early`: what happens right after the first completion, before the editor has its watchers; `edit`: the text of the projects' files after that; `reload`: then "Reload Projects"; `open`: a file that is open beside the projects' own; `heard`: tsserver's own watchers tell of it; `stays`: the answers stay as they are; `editorOnly`: stock misses it with its own watchers; `deep`: the projects are deep on the disk, since close to its root stock watches less; `offers`: the auto-imports in a, before and after each step, where stock misses some. */
const cases = {
	'only the types change': { change: at => fs.writeFileSync(at('node_modules/dep/i.d.ts'), v('string')) },
	'the types and the version change': {
		change: at => {
			fs.writeFileSync(at('node_modules/dep/i.d.ts'), v('string'));
			fs.writeFileSync(at('node_modules/dep/package.json'), pkg('2.0.0'));
		},
	},
	'only `types` of package.json changes': {
		files: { ...files, 'node_modules/dep/j.d.ts': v('string') },
		heard: true,
		change: at => fs.writeFileSync(at('node_modules/dep/package.json'), JSON.stringify({ name: 'dep', version: '1.0.0', types: 'j.d.ts' })),
	},
	// The file is on disk, and no file of the program: an import of a package without types resolves to it (TS7016).
	'the only file of a package without types is deleted': {
		files: { ...project('a'), ...project('b'), 'node_modules/dep/package.json': JSON.stringify({ name: 'dep', version: '1.0.0', main: 'i.js' }), 'node_modules/dep/i.js': 'exports.v = 1;\n' },
		heard: true,
		deep: true,
		change: at => fs.rmSync(at('node_modules/dep/i.js')),
	},
	'the directory is written anew': {
		heard: true,
		change: at => {
			fs.rmSync(at('node_modules/dep'), { recursive: true });
			fs.mkdirSync(at('node_modules/dep'));
			fs.writeFileSync(at('node_modules/dep/package.json'), pkg('2.0.0'));
			fs.writeFileSync(at('node_modules/dep/i.d.ts'), v('string'));
		},
	},
	// Shows only in a project that is two folders below the root, as with `/tmp` for the temporary folder.
	'the last package is deleted and comes back': {
		change: [
			at => fs.rmSync(at('node_modules/dep'), { recursive: true }),
			at => {
				fs.mkdirSync(at('node_modules/dep'));
				fs.writeFileSync(at('node_modules/dep/package.json'), pkg('1.0.0'));
				fs.writeFileSync(at('node_modules/dep/i.d.ts'), v('number'));
			},
		],
		editorOnly: true,
	},
	'a file with an older time': {
		change: at => {
			fs.writeFileSync(at('node_modules/dep/i.d.ts'), v('string'));
			fs.utimesSync(at('node_modules/dep/i.d.ts'), new Date(0), new Date(0));
		},
	},
	'a file of the package that is open': { open: 'node_modules/dep/i.d.ts', change: at => fs.writeFileSync(at('node_modules/dep/i.d.ts'), v('string')), stays: true },
	'a file of a referenced project is deleted and comes back': {
		files: references,
		change: [at => fs.rmSync(at('a/src/x.ts')), at => fs.writeFileSync(at('a/src/x.ts'), 'export const v = "";\n')],
		heard: true,
	},
	'a new file of a referenced project, which is imported then': {
		files: references,
		change: at => fs.writeFileSync(at('a/src/new.ts'), 'export const v = "";\n'),
		edit: { 'b/src/main.ts': main('../../a/src/new') },
	},
	'a file that left its project is deleted, and another project includes it then': {
		files: left,
		change: [...forgotten, at => fs.rmSync(at('a/src/x.ts')), at => fs.writeFileSync(at('b/tsconfig.json'), wide)],
		stays: true,
	},
	'unsaved text: the import of the file goes and comes back': { files: shared, unsaved, change: [firstLine('// nothing'), firstLine('import { v } from "../../shared/x";')], heard: true },
	'unsaved text: node_modules, with the link to the package of the file, goes and comes back': {
		files: { ...project('a'), ...project('b'), 'a/src/main.ts': main('linked'), 'b/src/main.ts': 'export {};\n\n', 'shared/x.ts': shared['shared/x.ts'], 'shared/package.json': JSON.stringify({ name: 'linked', version: '1.0.0', types: 'x.ts' }) },
		prepare: link,
		unsaved,
		change: [at => fs.rmSync(at('node_modules'), { recursive: true }), link],
		deep: true,
		heard: true,
	},
	'unsaved text: the config leaves out what imports the file, and takes it in again': {
		files: { ...shared, 'a/src/main.ts': 'export const n: number = fromX;\n\n', 'a/src/y.ts': 'import { v } from "../../shared/x";\ndeclare global { var fromX: typeof v; }\n' },
		unsaved: { 'shared/x.ts': 'export const v: string = "";\n' },
		change: [{ include: ['src/main.ts'] }, {}].map(include => at => fs.writeFileSync(at('a/tsconfig.json'), config({ noEmit: true }, include))),
		heard: true,
	},
	'auto-imports: a package that nothing imports is updated, goes and comes back': {
		files: offering(lone('1.0.0', 'uniqOld')),
		change: [write(lone('2.0.0', 'uniqNew')), remove('node_modules/lone'), write(lone('1.0.0', 'uniqOld'))],
		offers: [['uniqOld<lone'], ['uniqNew<lone'], [], ['uniqOld<lone']],
		heard: true,
		editorOnly: true,
	},
	'auto-imports: the package.json lists a package, which is installed then, and updated': {
		files: offering({ 'a/package.json': JSON.stringify({ dependencies: { dep: '1' } }) }),
		change: [write({ 'a/package.json': JSON.stringify({ dependencies: { dep: '1', lone: '1' } }) }), write(lone('1.0.0', 'uniqOld')), write(lone('2.0.0', 'uniqNew'))],
		offers: [[], [], ['uniqOld<lone'], ['uniqNew<lone']],
		editorOnly: true,
	},
	// With the size and the time of the files before, in the same files.
	'auto-imports: a package that nothing imports is updated right after the first completion': {
		files: offering(),
		prepare: install(lone('1.0.0', 'uniqOld')),
		early: install(lone('2.0.0', 'uniqNew')),
		change: () => {},
		offers: [['uniqOld<lone'], ['uniqNew<lone']],
		heard: true,
	},
	'auto-imports: the package.json of a package that nothing imports tells of another file': {
		files: offering({ ...lone('1.0.0', 'uniqOld'), 'node_modules/lone/j.d.ts': 'export declare const uniqNew: 1;\n' }),
		change: write({ 'node_modules/lone/package.json': JSON.stringify({ name: 'lone', version: '1.0.0', types: 'j.d.ts' }) }),
		offers: [['uniqOld<lone'], ['uniqNew<lone']],
		heard: true,
	},
	'auto-imports: a file comes to a package that has all of a folder for exports, and goes': {
		files: offering({ 'node_modules/lone/package.json': JSON.stringify({ name: 'lone', version: '1.0.0', exports: { './*': './lib/*.d.ts' } }), 'node_modules/lone/lib/one.d.ts': 'export declare const uniqOne: 1;\n' }),
		change: [write({ 'node_modules/lone/lib/two.d.ts': 'export declare const uniqTwo: 1;\n' }), remove('node_modules/lone/lib/one.d.ts')],
		offers: [['uniqOne<lone/one'], ['uniqOne<lone/one', 'uniqTwo<lone/two'], ['uniqTwo<lone/two']],
		heard: true,
	},
	'auto-imports: another package of the workspace, which nothing imports, is edited': {
		files: offering(tools),
		prepare: linkTools,
		change: write({ 'tools/src/util.ts': 'export const uniqTool = 1;\n' }),
		offers: [['uniqUtil<tools'], ['uniqTool<tools']],
		heard: true,
		deep: true,
	},
	'auto-imports: another package of the workspace is edited in the editor and saved': {
		files: offering(tools),
		prepare: linkTools,
		change: [
			(at, server) => server.send('open', { file: at('tools/src/util.ts') }),
			(at, server) => {
				server.send('change', { file: at('tools/src/util.ts'), line: 1, offset: 1, endLine: 2, endOffset: 1, insertString: 'export const uniqTool = 1;\n' });
				fs.writeFileSync(at('tools/src/util.ts'), 'export const uniqTool = 1;\n');
			},
			(at, server) => server.send('close', { file: at('tools/src/util.ts') }),
		],
		offers: [['uniqUtil<tools'], ['uniqUtil<tools'], ['uniqTool<tools'], ['uniqTool<tools']],
		heard: true,
		deep: true,
	},
	// A second later tsserver's own watchers tell of `a/src`, and TypeScript 7 compares every file of a folder that it is told of with the disk.
	// Nobody names the file itself: this near to the root (`/tmp/x`) the folders that a program looked into have no watcher.
	'a tab that nobody has edited: its file changes while a folder beside it goes': {
		files: offering({ ...lone('1.0.0', 'uniqOld'), 'a/src/main.ts': `import { k } from "./sub/k"; ${main('./x')}uniq\n`, 'a/src/x.ts': 'export const v = 1;\n', 'a/src/sub/k.ts': 'export const k = 1;\n' }),
		open: 'a/src/x.ts',
		change: async at => {
			remove('a/src/sub')(at);
			write(newTab)(at);
			await new Promise(resolve => setTimeout(resolve, 2500));
		},
		offers: [['uniqOld<lone']],
		heard: true,
	},
	'a tab that nobody has edited: its file changes, and the folder of the package that it is in is listed for types': {
		files: { ...tab, 'a/tsconfig.json': config({ noEmit: true, types: ['*'], typeRoots: ['src/types'] }), 'a/src/main.ts': main('./types/x/index'), 'a/src/x.ts': undefined, 'a/src/types/x/index.d.ts': v('number') },
		open: 'a/src/types/x/index.d.ts',
		change: write({ 'a/src/types/x/index.d.ts': v('string'), 'a/src/types/y/index.d.ts': 'declare const y: number;\n' }),
		stays: true,
	},
	'a tab that nobody has edited: its file changes, and the config too': {
		files: tab,
		open: 'a/src/x.ts',
		change: write({ ...newTab, 'a/tsconfig.json': config({ noEmit: true, noUnusedLocals: true, noImplicitOverride: true }) }),
		stays: true,
	},
	'a tab that nobody has edited: its file changes, and the config of a referenced project lists it': {
		files: { ...references, 'a/tsconfig.json': config({ composite: true, outDir: 'out' }, { include: ['src/main.ts'] }) },
		open: 'a/src/x.ts',
		change: at => {
			write({ 'a/src/x.ts': newTab['a/src/x.ts'] })(at);
			referenced({}, {})(at);
		},
		heard: true,
	},
	'a tab that nobody has edited: its file changes, and another file imports what is not there': {
		files: { ...tab, 'a/src/main.ts': `${main('./x')}\n` },
		open: 'a/src/x.ts',
		change: (at, server) => {
			write(newTab)(at);
			server.send('change', { file: at('a/src/main.ts'), line: 3, offset: 1, endLine: 3, endOffset: 1, insertString: 'import "./later/one";\n' });
		},
		heard: true,
	},
	// TypeScript 7 compares every file that it has with the disk when it is told of more than 1,000: a checkout, or a generator.
	...Object.fromEntries(Object.entries({ 'the files beside it': 'a/src', 'those of a folder': 'a/src/many' }).map(([which, folder]) => {
		const many = type => Object.fromEntries(Array.from({ length: 1100 }, (_, i) => [`${folder}/m${i}.d.ts`, `export declare const m${i}: ${type};\n`]));
		return [`a tab that nobody has edited: its file and 1,100 more change, ${which}`, { files: { ...tab, ...many('1') }, open: 'a/src/x.ts', change: write({ ...newTab, ...many('""') }), stays: true }];
	})),
	'a tab that nobody has edited: its package is installed again': {
		open: 'node_modules/dep/i.d.ts',
		change: at => {
			remove('node_modules')(at);
			install({ 'node_modules/dep/package.json': pkg('2.0.0'), 'node_modules/dep/i.d.ts': v('string') })(at);
		},
		stays: true,
	},
	'a file of the package is opened after it has changed without an event': {
		change: (at, server) => {
			fs.writeFileSync(at('node_modules/dep/i.d.ts'), v('string'));
			server.send('open', { file: at('node_modules/dep/i.d.ts'), fileContent: v('string') });
		},
		silent: true,
	},
	'reload: a tab that nobody has edited, and its file changed': { files: tab, open: 'a/src/x.ts', change: write(newTab), silent: true, stays: true, reload: true },
	'auto-imports: a file outside of the config that the project imports is changed': {
		files: offering({ 'a/src/main.ts': `${main('../../shared/x')}uniq\n`, 'shared/x.ts': 'export const v = 1;\nexport const uniqOld = 1;\n' }),
		change: write({ 'shared/x.ts': 'export const v = "";\nexport const uniqNew = 1;\n' }),
		offers: [['uniqOld</shared/x'], ['uniqNew</shared/x']],
		heard: true,
	},
	'auto-imports: the project gets a node_modules of its own, and a package in it is updated': {
		files: offering(),
		change: [write(lone('1.0.0', 'uniqOld', 'a/')), write(lone('2.0.0', 'uniqNew', 'a/'))],
		offers: [[], ['uniqOld<lone'], ['uniqNew<lone']],
		editorOnly: true,
	},
	'auto-imports: the config of a referenced project comes, builds to another folder, and goes': {
		files: offering({ ...tools, 'tools/package.json': JSON.stringify({ name: 'tools', version: '1.0.0', types: 'out/i.d.ts' }), 'tools/tsconfig.json': undefined, 'a/tsconfig.json': config({ composite: true, outDir: 'out' }, { references: [{ path: '../tools' }] }) }),
		prepare: linkTools,
		change: [write({ 'tools/tsconfig.json': config({ composite: true, rootDir: 'src', outDir: 'out' }) }), write({ 'tools/tsconfig.json': config({ composite: true, rootDir: 'src', outDir: 'other' }) }), write({ 'tools/tsconfig.json': config({ composite: true, rootDir: 'src', outDir: 'out' }) }), remove('tools/tsconfig.json')],
		offers: [[], ['uniqUtil<tools'], [], ['uniqUtil<tools'], []],
		heard: true,
		deep: true,
	},
	'auto-imports: an open file with another text than on disk leaves the program, and is edited': {
		files: offering({ ...tools, 'a/src/main.ts': `${main('tools')}uniq\n`, 'tools/src/util.ts': 'export const v = 1, uniqUtil = 1;\n' }),
		prepare: linkTools,
		unsaved: { 'tools/src/util.ts': 'export const v = 1, uniqTool = 1;\n' },
		change: [
			(at, server) => server.send('change', { file: at('a/src/main.ts'), line: 1, offset: 1, endLine: 2, endOffset: 1, insertString: 'import { v } from "dep";\n' }),
			(at, server) => server.send('change', { file: at('tools/src/util.ts'), line: 1, offset: 1, endLine: 2, endOffset: 1, insertString: 'export const uniqMore = 1;\n' }),
		],
		offers: [['uniqTool<tools'], ['uniqTool<tools'], ['uniqMore<tools']],
		heard: true,
		deep: true,
	},
	'config of a referenced project: other files, options and configs, and none': {
		files: { ...references, 'base.json': '{}', 'loose.json': JSON.stringify({ include: ['a/src/main.ts'] }) },
		change: [
			referenced({}, { include: ['src/main.ts'] }),
			referenced({}, {}),
			referenced({}, { exclude: ['src/x.ts'] }),
			referenced({}, { include: undefined, extends: '../base.json', files: ['src/x.ts', 'src/main.ts'] }),
			referenced({}, { include: undefined, extends: '../loose.json' }),
			write({ 'loose.json': JSON.stringify({ include: ['a/src'] }) }),
			remove('a/tsconfig.json'),
			referenced({}, {}),
		],
		heard: true,
	},
	'config of a referenced project: what it builds goes to another folder and back, and the config goes and comes': {
		files: built,
		change: [referenced({ rootDir: 'src', outDir: 'other' }), referenced({ rootDir: 'src' }), remove('a/tsconfig.json'), referenced({ rootDir: 'src' })],
		heard: true,
	},
	'a folder outside of the project is deleted and comes back': {
		files: { ...files, 'a/src/main.ts': main('../../shared/x'), 'shared/x.ts': 'export const v = 1;\n' },
		change: [remove('shared'), write({ 'shared/x.ts': 'export const v = "";\n' })],
		heard: true,
		errors: { 1: '2307@1' },
	},
	'the folder that a linked package was built to is cleaned and built again': {
		files: { ...files, 'a/src/main.ts': main('linked'), 'shared/package.json': JSON.stringify({ name: 'linked', version: '1.0.0', types: 'dist/i.d.ts' }), 'shared/dist/i.d.ts': 'export * from "./deep/v";\n', 'shared/dist/deep/v.d.ts': v('number') },
		prepare: at => fs.symlinkSync(at('shared'), at('node_modules/linked'), 'junction'),
		change: [remove('shared/dist'), write({ 'shared/dist/i.d.ts': 'export * from "./deep/v";\n', 'shared/dist/deep/v.d.ts': v('string') })],
		editorOnly: true,
		errors: { 1: '2307@1' },
	},
	// The import finds nothing in between: only the package.json was read then, by its name below the link.
	'a linked package tells of a folder that is not built, and of its sources again': {
		files: { ...files, 'a/src/main.ts': main('linked'), 'shared/package.json': JSON.stringify({ name: 'linked', version: '1.0.0', types: 'src/i.ts' }), 'shared/src/i.ts': 'export const v = 1;\n' },
		prepare: at => fs.symlinkSync(at('shared'), at('node_modules/linked'), 'junction'),
		change: ['dist/i.d.ts', 'src/i.ts'].map(types => write({ 'shared/package.json': JSON.stringify({ name: 'linked', version: '1.0.0', types }) })),
		heard: true,
	},
	'reload: a package that changed without an event': { change: at => fs.writeFileSync(at('node_modules/dep/i.d.ts'), v('string')), silent: true, reload: true },
	'reload: a file outside of the projects that changed without an event': {
		files: { ...files, 'a/src/main.ts': main('../../shared/x'), 'b/src/main.ts': main('../../shared/x'), 'shared/x.ts': 'export const v = 1;\n' },
		change: at => fs.writeFileSync(at('shared/x.ts'), 'export const v = "";\n'),
		silent: true,
		reload: true,
	},
	'reload: each project has a package of its own that changed without an event': {
		files: { ...project('a'), ...project('b'), ...Object.fromEntries(['a', 'b'].flatMap(name => Object.entries(installed).map(([file, text]) => [`${name}/${file}`, text]))) },
		change: at => ['a', 'b'].forEach(name => fs.writeFileSync(at(`${name}/node_modules/dep/i.d.ts`), v('string'))),
		silent: true,
		reload: true,
	},
	'reload: the time and the size of the file are the same': {
		change: at => {
			const file = at('node_modules/dep/i.d.ts'), { atime, mtime } = fs.statSync(file);
			fs.writeFileSync(file, v('string'));
			fs.utimesSync(file, atime, mtime);
		},
		silent: true,
		reload: true,
	},
};

/** Every file below, and what is in it. */
function contents(dir, found = new Map()) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const file = path.join(dir, entry.name);
		if (entry.isSymbolicLink()) found.set(file, 'a link');
		else if (entry.isDirectory()) contents(file, found);
		else found.set(file, fs.readFileSync(file, 'utf8'));
	}
	return found;
}

function start(tsserverPath, cwd, editor) {
	const proc = spawn(process.execPath, [tsserverPath, '--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents', ...editor ? ['--canUseWatchEvents'] : []], { cwd, stdio: ['pipe', 'pipe', 'inherit'] });
	const waiting = new Map(), watchers = new Map();
	let seq = 0, buffer = '';
	proc.stdout.setEncoding('utf8').on('data', data => {
		const lines = (buffer += data).split('\n');
		buffer = lines.pop();
		for (const line of lines) {
			if (!line.startsWith('{')) continue;
			const m = JSON.parse(line);
			if (m.type === 'response') waiting.get(m.request_seq)?.(m);
			else if (m.event === 'createFileWatcher' || m.event === 'createDirectoryWatcher') watchers.set(m.body.id, m.body);
			else if (m.event === 'closeFileWatcher') watchers.delete(m.body.id);
		}
	});
	proc.on('exit', () => waiting.forEach(answer => answer({ success: false, message: 'tsserver ended' })));
	const send = (command, args) => proc.stdin.write(`${JSON.stringify({ seq: ++seq, type: 'request', command, arguments: args })}\n`);
	return {
		send,
		request: (command, args) => new Promise(resolve => {
			send(command, args);
			waiting.set(seq, resolve);
		}),
		/** What VS Code sends after a change on disk: a file that was replaced is an updated one, and a watcher can ask to leave those out. Of a deleted folder it tells, not of the files in it. */
		tell(before, after) {
			const deleted = new Set([...before.keys()].filter(f => !after.has(f)).map(f => fs.existsSync(path.dirname(f)) ? f : path.dirname(f)));
			const events = [...watchers.values()].map(({ id, path: watched, recursive, ignoreUpdate }) => {
				const hit = files => files.filter(f => f === watched || (recursive ? f.startsWith(watched.replace(/\/?$/, '/')) : recursive === false && path.dirname(f) === watched));
				return {
					id,
					created: hit([...after.keys()].filter(f => !before.has(f))),
					deleted: hit([...deleted]),
					updated: ignoreUpdate ? [] : hit([...after.keys()].filter(f => before.has(f) && before.get(f) !== after.get(f))),
				};
			}).filter(e => e.created.length + e.deleted.length + e.updated.length);
			if (events.length) send('watchChange', events);
		},
		end: () => proc.kill(),
	};
}

const asked = ['a/src/main.ts', 'b/src/main.ts'];
async function run(tsserverPath, editor, { files: own = files, prepare, unsaved = {}, change, silent, reload, open, heard, deep, offers, early, edit = {} }) {
	const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'disk-changes-'));
	const at = file => path.join(root, deep ? 'some/folders/deep' : '', file);
	let server;
	try {
		for (const [name, text] of Object.entries(own)) {
			if (text === undefined) continue;
			fs.mkdirSync(path.dirname(at(name)), { recursive: true });
			fs.writeFileSync(at(name), text);
		}
		prepare?.(at);
		server = start(tsserverPath, root, editor);
		const files = asked.map(at);
		if (offers) server.send('configure', { preferences: { includeCompletionsForModuleExports: true, includePackageJsonAutoImports: 'on' } });
		for (const file of files) server.send('open', { file });
		if (open) {
			// The projects are there, and take in the tab with the next edit.
			for (const file of files) await server.request('semanticDiagnosticsSync', { file });
			server.send('open', { file: at(open), fileContent: fs.readFileSync(at(open), 'utf8') });
			for (const file of files) server.send('change', { file, line: 1, offset: 1, endLine: 1, endOffset: 1, insertString: ' ' });
		}
		for (const [name, text] of Object.entries(unsaved)) {
			server.send('open', { file: at(name) });
			server.send('change', { file: at(name), line: 1, offset: 1, endLine: 2, endOffset: 1, insertString: text });
		}
		const ask = async afterCompletion => {
			const answers = [], offered = [];
			// First, so that nothing but the completion itself has to take in what was told just before.
			if (offers) {
				const { body, message } = await server.request('completionInfo', { file: files[0], line: 3, offset: 5 });
				offered.push(body?.entries.filter(e => e.source && e.name.startsWith('uniq')).map(e => `${e.name}<${e.source.replace(root, '').replace('../..', '')}`).sort().join(' ') ?? message);
				afterCompletion?.(at);
			}
			for (const file of files) {
				const { success, body, message } = await server.request('semanticDiagnosticsSync', { file });
				answers.push(success ? body.map(d => `${d.code}@${d.start.line}`).join(' ') : message.split('\n').slice(0, 2).join(' '));
			}
			return [...answers, ...offered];
		};
		const seen = [await ask(early)];
		for (const step of [change].flat()) {
			const before = contents(root);
			await step(at, server);
			if (editor && !silent) server.tell(before, contents(root));
			// tsserver's own watchers need a moment.
			if (!editor && !silent) for (let i = 0; i < (heard ? 60 : 8) && (await ask()).join() === seen.at(-1).join(); i++) await new Promise(resolve => setTimeout(resolve, 200));
			if (reload) server.send('reloadProjects');
			seen.push(await ask());
		}
		for (const [name, text] of Object.entries(edit)) server.send('change', { file: at(name), line: 1, offset: 1, endLine: 3, endOffset: 1, insertString: text });
		server.send('change', { file: files[0], line: 3, offset: 1, endLine: 3, endOffset: 1, insertString: 'export {};\n' });
		seen.push(await ask());
		return seen;
	}
	finally {
		server?.end();
		fs.rmSync(root, { recursive: true, force: true });
	}
}

function stockTsserver() {
	if (process.env.STOCK_TSSERVER_PATH) return process.env.STOCK_TSSERVER_PATH;
	const dir = path.join(os.tmpdir(), 'tnb-stock-6.0.3');
	const tsserver = path.join(dir, 'package', 'lib', 'tsserver.js');
	if (!fs.existsSync(tsserver)) {
		fs.mkdirSync(dir, { recursive: true });
		execSync('npm pack typescript@6.0.3 --silent && tar -xzf typescript-6.0.3.tgz', { cwd: dir, stdio: 'ignore' });
	}
	return tsserver;
}

const stock = stockTsserver(), tnb = path.resolve(import.meta.dirname, '..', 'lib', 'tsserver.js');
let ran = 0, failed = 0;
for (const [name, session] of Object.entries(cases)) {
	if (!name.includes(filter)) continue;
	// Without an event there is nothing that tsserver's own watchers could not have seen.
	for (const editor of session.silent || session.editorOnly ? [true] : [true, false]) {
		ran++;
		const label = `${name}, ${editor ? 'the editor watches' : 'tsserver watches'}`;
		const [expected, actual] = await Promise.all([stock, tnb].map(tsserver => run(tsserver, editor, session)));
		// The change has to show in stock, or the case checks nothing.
		for (const [step, codes] of Object.entries(session.errors ?? {})) expected[step][0] = codes;
		if (session.offers) expected.forEach((answers, i) => answers[asked.length] = (session.offers[i] ?? session.offers.at(-1)).join(' '));
		const shows = new Set(expected.map(String)).size > 1 === (!session.stays && (editor || !!session.heard || !!session.edit));
		if (shows && JSON.stringify(expected) === JSON.stringify(actual)) console.log(`ok   ${label}`);
		else {
			failed++;
			console.log(`FAIL ${label}${shows ? '' : ' (stock does not answer what the case expects)'}\n  stock ${JSON.stringify(expected)}\n  tnb   ${JSON.stringify(actual)}`);
		}
	}
}
console.log(`disk-changes: ${failed || !ran ? 'FAIL' : 'PASS'} (${ran - failed} of ${ran})`);
process.exit(failed || !ran ? 1 : 0);
