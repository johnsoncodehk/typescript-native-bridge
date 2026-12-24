#!/usr/bin/env node
/**
 * A program has one object for each of its files, as in stock 6.0.3.
 *
 * Tools compare files with `===`: "is this node in the file that I walk over",
 * "is the declaration in another file". So every way to a file gives the same
 * object: getSourceFiles(), getSourceFile(), getSourceFileByPath(), the
 * diagnostics, a declaration, and the parent of a statement, whichever comes
 * first. TNB had one for the list and another one with the syntax tree. (The
 * files of the library are still two objects, see the README.)
 *
 * The files of a program are those that it was made from, whenever somebody
 * reads them: after an edit an earlier program gives the text and the tree that
 * it had, its errors are shown at the lines where they were, and another service
 * of the same config, with other texts or other options, changes nothing. The
 * program after an edit has another object for the changed file alone, also when
 * a project that shares a file with it does not have the file any more.
 *
 * A tree that only a walk over the program has read is given up after 5 s: the
 * file is the same object with the same text, what others wrote on it (a new
 * field, a WeakMap entry, Volar's text) is there, a node that somebody held is
 * in the tree again, and what the services keep on a file is made again. The
 * trees of a program that nobody uses any more are given up too, and in tsserver,
 * which keeps its program over an edit, those that nobody asks for after it.
 *
 * A program that somebody holds after its language service was disposed of, or
 * after its watch was closed, still reads its files, the library too.
 *
 * Volar writes the text of a .vue file over the generated one (diagnostics are
 * shown in it), into the one object that the program has. The next program of
 * the same process does not start with it: three programs in a row give the
 * errors, their places and the texts that stock gives.
 *
 * Needs VOLAR_ROOT (vue-tsc's @volar/typescript and @vue/language-core).
 * Usage: node tools/triage-file-objects.mjs
 */
import assert from 'node:assert';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import * as v8 from 'node:v8';
import * as vm from 'node:vm';
import { withTsserver } from './tsserver-harness.mjs';
import { resolveVolarRoot } from './volar-root.mjs';

const require = createRequire(import.meta.url);
const sides = {
	stock: require(path.join(path.dirname(process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js'), 'typescript.js')),
	tnb: require(path.resolve(import.meta.dirname, '../lib/typescript.js')),
};
v8.setFlagsFromString('--expose-gc');
const collectGarbage = vm.runInNewContext('gc');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-file-objects-'))).replace(/\\/g, '/');
let projects = 0;
function project(files, compilerOptions) {
	const dir = `${root}/${projects++}`;
	const write = (name, text) => {
		fs.mkdirSync(path.dirname(`${dir}/${name}`), { recursive: true });
		fs.writeFileSync(`${dir}/${name}`, text);
	};
	write('tsconfig.json', JSON.stringify({ compilerOptions: { strict: true, types: [], lib: ['es5'], module: 'esnext', moduleResolution: 'bundler', target: 'esnext', ...compilerOptions }, include: ['src'] }));
	for (const [name, text] of Object.entries(files)) write(name, text);
	return { dir, write };
}
const configOf = (ts, dir, extensions) => ts.getParsedCommandLineOfConfigFile(`${dir}/tsconfig.json`, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic(d) { throw new Error(String(d.messageText)); } }, undefined, undefined, extensions);
const own = (program, dir) => program.getSourceFiles().filter(file => file.fileName.startsWith(`${dir}/src/`));

const files = {
	'src/a.ts': 'import { b } from "./b";\nexport const a: string = b;\n',
	'src/b.ts': 'export const b = 1;\n',
	'src/c.ts': 'export const c = 1;\n',
	'src/empty.ts': '',
	'src/script.ts': 'const inScript = 1;\n',
	'src/d.d.ts': 'declare const d: number;\n',
};
function serviceOf(ts, { dir }, compilerOptions) {
	const { fileNames, options } = configOf(ts, dir), edited = {};
	Object.assign(options, compilerOptions);
	const textOf = file => edited[file] ?? ts.sys.readFile(file);
	const service = ts.createLanguageService({
		...ts.sys,
		useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
		getScriptFileNames: () => fileNames,
		getScriptVersion: file => file in edited ? '1' : '0',
		getScriptSnapshot: file => textOf(file) === undefined ? undefined : ts.ScriptSnapshot.fromString(textOf(file)),
		getCurrentDirectory: () => dir,
		getCompilationSettings: () => options,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
	});
	return {
		service,
		program: () => service.getProgram(),
		close: () => service.dispose(),
		edit: (text, name = 'src/b.ts') => edited[`${dir}/${name}`] = text,
	};
}
/** How a program is made, and made again after an edit of b.ts. */
const ways = {
	createProgram(ts, { dir, write }) {
		const { fileNames, options } = configOf(ts, dir);
		return { program: () => ts.createProgram(fileNames, options), edit: (text, name = 'src/b.ts') => write(name, text) };
	},
	'a language service': serviceOf,
	'a watch program'(ts, { dir, write }) {
		const watchers = new Map();
		const host = ts.createWatchCompilerHost(`${dir}/tsconfig.json`, {}, ts.sys, ts.createSemanticDiagnosticsBuilderProgram, () => {}, () => {});
		host.watchFile = (file, callback) => (watchers.set(file, callback), { close() {} });
		host.watchDirectory = () => ({ close() {} });
		host.setTimeout = host.clearTimeout = undefined;
		const watch = ts.createWatchProgram(host);
		return {
			program: () => watch.getProgram().getProgram(),
			close: () => watch.close(),
			edit(text, name = 'src/b.ts') {
				write(name, text);
				watchers.get(`${dir}/${name}`)(`${dir}/${name}`, ts.FileWatcherEventKind.Changed);
			},
		};
	},
};
/** Every way to a file, in two orders: what comes first decided which object it was. */
const routes = {
	list: (program, file, dir) => own(program, dir).find(other => other.fileName === file.fileName),
	getSourceFile: (program, file) => program.getSourceFile(file.fileName),
	getSourceFileByPath: (program, file) => program.getSourceFileByPath(file.path),
	'the file of a statement': (program, file) => {
		program.getTypeChecker(); // stock binds the files here, and sets the parents
		return file.statements.length ? file.statements[0].getSourceFile() : file;
	},
	'the file of a diagnostic': (program, file) => program.getSemanticDiagnostics(file)[0]?.file ?? file,
	'the file of a declaration': (program, file) => program.getTypeChecker().getSymbolAtLocation(file)?.declarations[0] ?? file,
};
const viewOf = (program, dir) => own(program, dir).map(file => ({
	name: path.basename(file.fileName),
	text: file.text,
	statements: file.statements.map(statement => statement.getText(file)),
	module: sides.stock.isExternalModule(file),
	listed: program.getSourceFile(file.fileName) === file && program.getSourceFileByPath(file.path) === file,
}));

try {
	for (const [way, make] of Object.entries(ways)) {
		for (const backwards of [false, true]) {
			const answers = ts => {
				const fixture = project(files), { program } = make(ts, fixture), first = program(), out = {};
				for (const file of own(first, fixture.dir)) {
					const names = Object.keys(routes);
					if (backwards) names.reverse();
					out[path.basename(file.fileName)] = Object.fromEntries(names.map(name => [name, routes[name](first, file, fixture.dir) === file]));
				}
				return out;
			};
			const stock = answers(sides.stock);
			for (const [file, same] of Object.entries(stock)) assert.ok(Object.values(same).every(Boolean), `stock has one object for ${file}`);
			assert.deepStrictEqual(answers(sides.tnb), stock, `the objects of the files of ${way}${backwards ? ', asked for in the other order' : ''}`);
		}
	}
	console.log(`one object for each file, whichever way leads to it: ${Object.keys(ways).join(', ')}`);

	for (const [way, make] of Object.entries(ways)) {
		for (const isRead of [true, false]) {
			const answers = ts => {
				const fixture = project(files), { program, edit } = make(ts, fixture), first = program();
				const listed = own(first, fixture.dir);
				if (isRead) viewOf(first, fixture.dir);
				edit('export const b = "two";\n');
				const second = program(), now = own(second, fixture.dir);
				const out = { second: viewOf(second, fixture.dir), first: viewOf(first, fixture.dir), listed: own(first, fixture.dir).map((file, i) => file === listed[i]) };
				// createProgram without an old program parses all files in stock.
				if (way !== 'createProgram') out.kept = now.map(file => `${path.basename(file.fileName)} ${listed.includes(file)}`);
				else out.changed = listed.includes(now.find(file => file.fileName.endsWith('/b.ts')));
				return out;
			};
			assert.deepStrictEqual(answers(sides.tnb), answers(sides.stock), `${way}: an earlier program and the one after an edit, ${isRead ? 'read' : 'only listed'}`);
		}
	}
	console.log('an earlier program keeps its files, and only the changed file is another object in the next one');

	const wrong = { 'src/a.ts': 'export const a: string = 1;\n', 'src/b.ts': 'export const b: string = 2;\n', 'src/c.ts': 'export const c = 3;\n' };
	for (const [way, make] of Object.entries(ways)) {
		for (const next of [true, false]) {
			const answers = ts => {
				const fixture = project(wrong), { program, edit } = make(ts, fixture), errors = program().getSemanticDiagnostics();
				edit(`// one\n// two\n${wrong['src/a.ts']}`, 'src/a.ts');
				edit('');
				if (next) program();
				return ts.formatDiagnosticsWithColorAndContext(errors, { getCurrentDirectory: () => fixture.dir, getCanonicalFileName: name => name, getNewLine: () => '\n' });
			};
			assert.deepStrictEqual(answers(sides.tnb), answers(sides.stock), `${way}: errors that are shown after the files were changed${next ? ', and another program was made' : ''}`);
		}
	}
	console.log('errors are shown in the text that was checked');

	{
		const answers = ts => {
			const fixture = project(files), out = [];
			const older = serviceOf(ts, fixture), newer = serviceOf(ts, fixture, { target: ts.ScriptTarget.ES5, moduleDetection: ts.ModuleDetectionKind.Force });
			older.edit('\nexport const b = 11;\n');
			newer.edit('\n\n\nexport const b = "two";\n');
			const first = older.program(), second = newer.program();
			const look = () => out.push([first, second].map(program => own(program, fixture.dir).map(file => [path.basename(file.fileName), file.text, file.languageVersion, file.statements.map(statement => statement.getStart()), ts.isExternalModule(file), program.getSourceFile(file.fileName) === file])));
			look();
			newer.close();
			look();
			out.push(older.program() === first, older.service.getNavigateToItems('b', undefined, `${fixture.dir}/src/b.ts`).map(({ textSpan }) => textSpan));
			return out;
		};
		assert.deepStrictEqual(answers(sides.tnb), answers(sides.stock), 'two services of one config, with other texts and options');
		const answersOfDropped = ts => {
			const fixture = project({ 'src/a.ts': files['src/a.ts'], 'src/b.ts': files['src/b.ts'] });
			fixture.write('tsconfig.json', '{ "files": ["src/a.ts"], "compilerOptions": { "target": "es2022" } }');
			const [one, two] = [serviceOf(ts, fixture), serviceOf(ts, fixture)], files1 = own(one.program(), fixture.dir);
			two.edit('export const a = 1;\n', 'src/a.ts');
			const names = own(two.program(), fixture.dir).map(file => path.basename(file.fileName));
			fixture.write('src/b.ts', 'export const other = 2;\n');
			ts.createProgram(configOf(ts, fixture.dir).fileNames, configOf(ts, fixture.dir).options);
			return [names, files1.map(file => [file.text, file.statements.length])];
		};
		assert.deepStrictEqual(answersOfDropped(sides.tnb), answersOfDropped(sides.stock), 'a file that another service of the config has dropped');
		console.log('two services of one config have their own texts and options');
	}

	{
		const answers = ts => {
			const fixture = project({ 'src/a.ts': 'import { s } from "../shared/s";\nexport const a = s;\n', 'two/src/t.ts': 'import { s } from "../../shared/s";\nexport const t = s;\n', 'two/src/u.ts': 'export const u = 1;\n', 'shared/s.ts': 'export const s = 1;\n' });
			const config = fs.readFileSync(`${fixture.dir}/tsconfig.json`, 'utf8'), shared = `${fixture.dir}/shared/s.ts`;
			fixture.write('two/tsconfig.json', config);
			const one = serviceOf(ts, fixture), two = serviceOf(ts, { dir: `${fixture.dir}/two` });
			one.program();
			const file = two.program().getSourceFile(shared), { statements } = file;
			one.edit('export const a = 1;\n', 'src/a.ts');
			const left = one.program().getSourceFile(shared) === undefined;
			two.edit('export const u = 2;\n', 'src/u.ts');
			const next = two.program().getSourceFile(shared);
			return [left, next === file, next.statements === statements];
		};
		assert.deepStrictEqual(answers(sides.tnb), answers(sides.stock), 'a file that another project does not have any more');
		console.log('a file stays while a project has it');
	}

	{
		const answers = ts => {
			const fixture = project({ ...files, 'package.json': '{ "type": "module" }' }, { module: 'nodenext', moduleResolution: 'nodenext' });
			const { fileNames, options } = configOf(ts, fixture.dir), file = ts.createProgram(fileNames, options).getSourceFile(`${fixture.dir}/src/b.ts`);
			const copy = ts.transform(file, [context => node => context.factory.updateSourceFile(node, [...node.statements])], options).transformed[0];
			const out = [copy !== file, copy.impliedNodeFormat, copy.packageJsonLocations?.length, copy.packageJsonScope?.contents.packageJsonContent.type];
			file.impliedNodeFormat = ts.ModuleKind.CommonJS;
			file.packageJsonScope = undefined;
			return [...out, file.impliedNodeFormat, file.packageJsonScope];
		};
		assert.deepStrictEqual(answers(sides.tnb), answers(sides.stock), 'the module format of a copy, and one that a tool writes');
		console.log('a copy of a file has the module format');
	}

	for (const [way, make] of Object.entries(ways)) {
		if (way === 'createProgram') continue;
		const answers = ts => {
			const fixture = project(files), { program, close } = make(ts, fixture), first = program();
			close();
			const library = first.getSourceFiles().find(file => file.fileName.endsWith('/lib.es5.d.ts'));
			return [
				viewOf(first, fixture.dir).map(({ name, text, statements }) => [name, text, statements]),
				library.statements.some(statement => statement.name?.getText(library) === 'parseInt'),
				first.getSourceFile(library.fileName) === library,
			];
		};
		assert.deepStrictEqual(answers(sides.tnb), answers(sides.stock), `${way}: a program after it was closed`);
	}
	console.log('a program reads its files after its language service or its watch was closed');

	{
		const ts = sides.tnb, fixture = project(files), { service, program: getProgram } = serviceOf(ts, fixture);
		const program = getProgram(), listed = own(program, fixture.dir), at = name => listed.find(file => file.fileName.endsWith(`/src/${name}`));
		const services = () => ({
			navigateTo: service.getNavigateToItems('b').map(({ name, fileName, textSpan }) => [name, path.basename(fileName), textSpan]),
			nameTable: listed.map(file => [...ts.getNameTable(file).keys()]),
			lines: listed.map(file => [...file.getLineStarts()]),
			errors: listed.map(file => file.bindDiagnostics.length),
			exports: listed.map(file => file.symbol && [...file.symbol.exports.keys()]),
			locals: listed.map(file => file.locals && [...file.locals.keys()]),
			ids: listed.map(file => ts.getNodeId(file)),
			paths: listed.map(file => [file.path, file.resolvedPath, file.version]),
			trees: listed.map(file => file.statements.map(statement => [statement.getText(), statement.getSourceFile() === file])),
		});
		const before = services(), marks = new WeakMap(listed.map(file => [file, file.fileName]));
		for (const file of listed) file.markOfATool = file.fileName;
		at('c.ts').text = 'export let   c = 1;\n'; // as Volar's fillSourceFileText
		const heldNode = at('a.ts').statements[1].declarationList.declarations[0], heldTree = at('a.ts').statements;
		const nodes = Object.fromEntries(['c.ts', 'script.ts', 'd.d.ts'].map(name => [name, new WeakRef(at(name).statements[0])]));
		const idle = { fixture: project(files) };
		idle.next = ways.createProgram(ts, idle.fixture).program;
		idle.program = idle.next();
		idle.files = own(idle.program, idle.fixture.dir);
		assert.ok(idle.files.every(file => file.text === '' || file.statements.length));
		const closed = (() => {
			const fixture = project(files), { program, close } = serviceOf(ts, fixture), [a, b] = own(program(), fixture.dir);
			const nodes = [a, program().getSourceFile(b.fileName)].map(file => new WeakRef(file.statements[0]));
			close();
			return nodes;
		})();
		await sleep(5500);
		idle.fixture.write('src/b.ts', 'export const other = 1;\n');
		collectGarbage();
		await sleep(0);
		for (const [name, node] of Object.entries(nodes)) assert.ok(!node.deref(), `the tree of ${name} is given up: without that, nothing is tested here`);
		assert.ok(own(program, fixture.dir).every((file, i) => file === listed[i]), 'the files are the same objects');
		assert.ok(listed.every(file => marks.get(file) === file.fileName && file.markOfATool === file.fileName), 'what a tool wrote on a file, or keeps for it');
		assert.strictEqual(at('c.ts').text, 'export let   c = 1;\n', 'the text that Volar wrote');
		assert.ok(at('a.ts').statements === heldTree && heldNode.getSourceFile() === at('a.ts') && at('a.ts').statements[1].declarationList.declarations[0] === heldNode, 'a node that somebody held is in the tree of its file');
		assert.strictEqual(at('c.ts').statements[0].getText(), 'export let   c = 1;', 'the tree of a file with another text');
		assert.strictEqual(at('c.ts').text, 'export let   c = 1;\n', 'the text that Volar wrote, after the tree was read again');
		at('c.ts').text = files['src/c.ts'];
		assert.deepStrictEqual(services(), before, 'what the services keep on a file');
		const [changed, written] = idle.files, { text } = written;
		assert.deepStrictEqual([changed.text, changed.statements.length, own(idle.program, idle.fixture.dir)[0] === changed, idle.program.getSourceFile(changed.fileName) === changed], [files['src/b.ts'], 1, true, true], 'a file that was changed on disk after its tree was given up');
		written.text = 'written';
		assert.deepStrictEqual(own(idle.next(), idle.fixture.dir).slice(0, 2).map((file, i) => [file === idle.files[i], file.text]), [[false, 'export const other = 1;\n'], [false, text]], 'the next program does not start with a text that somebody wrote after the tree was given up');
		assert.deepStrictEqual(closed.map(node => !node.deref()), [true, true], 'the trees of a service that was disposed of');
		console.log('a tree that was given up is not missed: the object, what others wrote on it, a node that somebody held');
	}

	{
		const { dir, write } = project(files), main = `${dir}/src/a.ts`;
		write('plugins/node_modules/trees/index.js', `module.exports = () => ({ create({ languageService, session }) {
			session?.addProtocolHandler('trees', ({ arguments: names }) => {
				const program = languageService.getProgram(), files = program.getSourceFiles().filter(file => file.fileName.startsWith(${JSON.stringify(`${dir}/src/`)}));
				for (const name of names) program.getSourceFile(name).statements;
				return { response: files.filter(file => Object.hasOwn(file, 'statements')).map(file => file.fileName.slice(file.fileName.lastIndexOf('/') + 1)).sort(), responseRequired: true };
			});
			return languageService;
		} });`);
		const trees = await withTsserver({
			tsserverPath: path.resolve(import.meta.dirname, '../lib/tsserver.js'),
			args: ['--disableAutomaticTypingAcquisition', '--globalPlugins', 'trees', '--pluginProbeLocations', `${dir}/plugins`],
		}, async ({ send }) => {
			await send('updateOpen', { openFiles: [{ file: main, projectRootPath: dir }] });
			const all = (await send('trees', ['a', 'b', 'c'].map(name => `${dir}/src/${name}.ts`))).body;
			await sleep(5500);
			const asked = (await send('trees', [])).body;
			await send('updateOpen', { changedFiles: [{ fileName: main, textChanges: [{ start: { line: 1, offset: 1 }, end: { line: 1, offset: 1 }, newText: ' ' }] }] });
			await send('trees', [main]);
			await sleep(5500);
			return [all, asked, (await send('trees', [])).body];
		});
		assert.deepStrictEqual(trees, [['a.ts', 'b.ts', 'c.ts'], ['a.ts', 'b.ts', 'c.ts'], ['a.ts']], 'the trees that tsserver has: files asked by name, 5 s later, and 5 s after an edit');
		console.log('tsserver lets go of the trees that nobody asks for after an edit');
	}

	const volar = createRequire(path.join(resolveVolarRoot(), 'packages/tsc/package.json'));
	const { proxyCreateProgram } = volar('@volar/typescript/lib/node/proxyCreateProgram'), vue = volar('@vue/language-core');
	const vueFiles = {
		'src/App.vue': '<template>\n  <div :title="n">{{ n }}</div>\n</template>\n\n<script setup lang="ts">\nimport Child from "./Child.vue";\nimport { a } from "./a";\nconst n: number = a;\nconst wrong: string = 1;\n</script>\n',
		'src/Child.vue': '<script setup lang="ts">\nconst inChild: string = 2;\n</script>\n<template><i>{{ inChild }}</i></template>\n',
		'src/a.ts': 'export const a: string = "a";\nexport const wrong: number = "in a.ts";\n',
		'src/main.ts': 'import App from "./App.vue";\nexport { App };\n',
	};
	const errors = ts => {
		const { dir, write } = project(vueFiles, { noEmit: true, lib: ['esnext', 'dom'] });
		const create = proxyCreateProgram(ts, ts.createProgram, (ts, { options }) => {
			const { vueOptions } = vue.createParsedCommandLine(ts, ts.sys, options.configFilePath);
			return [vue.createVueLanguagePlugin(ts, options, vueOptions, id => id)];
		});
		const programs = [], out = [];
		const run = () => {
			const { fileNames, options } = configOf(ts, dir, [{ extension: 'vue', isMixedContent: true, scriptKind: ts.ScriptKind.Deferred }]);
			const program = create({ rootNames: fileNames, options, host: ts.createCompilerHost(options) }), diagnostics = program.getSemanticDiagnostics();
			programs.push(program);
			assert.ok(diagnostics.some(({ file }) => file?.fileName.endsWith('.vue')), 'an error in a .vue file');
			out.push(ts.formatDiagnosticsWithColorAndContext(diagnostics, { getCurrentDirectory: () => dir, getCanonicalFileName: name => name, getNewLine: () => '\n' }).replaceAll(dir, ''));
			out.push(...diagnostics.filter(({ file }) => file).map(({ file, start, length }) => [path.basename(file.fileName), file.text.substr(start, length), program.getSourceFile(file.fileName) === file && program.getSourceFileByPath(file.path) === file]));
		};
		run();
		run();
		write('src/a.ts', 'export const a: number = 1;\nexport const wrong: number = "in a.ts";\n');
		run();
		for (const program of programs) out.push(...own(program, dir).map(file => [path.basename(file.fileName), file.text.replaceAll(dir, '')]).sort(([a], [b]) => a < b ? -1 : 1));
		return out;
	};
	assert.deepStrictEqual(errors(sides.tnb), errors(sides.stock), 'the errors of three programs through Volar');
	console.log('three programs through Volar in one process: the errors, their places and the texts of the files are stock\'s');
}
finally {
	fs.rmSync(root, { recursive: true, force: true });
}
process.exit(0);
