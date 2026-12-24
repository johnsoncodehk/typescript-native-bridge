#!/usr/bin/env node
/**
 * A program has one object for each of its files, as in stock 6.0.3.
 *
 * Tools compare files with `===`: "is this node in the file that I walk over",
 * "is the declaration in another file". So every way to a file gives the same
 * object: getSourceFiles(), getSourceFile(), getSourceFileByPath(), the
 * diagnostics, a declaration, and the parent of a statement, whichever comes
 * first. TNB had one for the list and another one with the syntax tree.
 *
 * An earlier program keeps its files: after an edit it gives the text and the
 * tree that it had, and the program after it another object for the changed file
 * alone.
 *
 * A tree that only a walk over the program has read is given up after 5 s, which
 * nobody may notice: the file is the same object, what others wrote on it (a
 * field, a WeakMap entry, Volar's text) is there, a node that somebody held is
 * in the tree again, and what the services keep on a file is made again.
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
function serviceOf(ts, { dir }) {
	const { fileNames, options } = configOf(ts, dir), edited = {};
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
		edit: text => edited[`${dir}/src/b.ts`] = text,
	};
}
/** How a program is made, and made again after an edit of b.ts. */
const ways = {
	createProgram(ts, { dir, write }) {
		const { fileNames, options } = configOf(ts, dir);
		return { program: () => ts.createProgram(fileNames, options), edit: text => write('src/b.ts', text) };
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
			edit(text) {
				write('src/b.ts', text);
				watchers.get(`${dir}/src/b.ts`)(`${dir}/src/b.ts`, ts.FileWatcherEventKind.Changed);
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
				const listed = own(first, fixture.dir), before = isRead && viewOf(first, fixture.dir);
				edit('export const b = "two";\n');
				const second = program(), now = own(second, fixture.dir);
				const out = { second: viewOf(second, fixture.dir), listed: own(first, fixture.dir).map((file, i) => file === listed[i]) };
				if (isRead) assert.deepStrictEqual(viewOf(first, fixture.dir), before, `${way}: the files of the earlier program`);
				// createProgram without an old program parses all files in stock.
				if (way !== 'createProgram') out.kept = now.map(file => `${path.basename(file.fileName)} ${listed.includes(file)}`);
				else out.changed = listed.includes(now.find(file => file.fileName.endsWith('/b.ts')));
				return out;
			};
			assert.deepStrictEqual(answers(sides.tnb), answers(sides.stock), `${way}: an earlier program and the one after an edit, ${isRead ? 'read' : 'only listed'}`);
		}
	}
	console.log('an earlier program keeps its files, and only the changed file is another object in the next one');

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
		await sleep(5500);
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
		console.log('a tree that was given up is not missed: the object, what others wrote on it, a node that somebody held');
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
