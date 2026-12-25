#!/usr/bin/env node
/**
 * A root file that only the host has: it is in the program, and an import finds it where the
 * host's own module resolution does, or, without one, where the host's `fileExists` says that
 * it is there.
 *
 * ts-loader with `appendTsSuffixTo: [/\.vue$/]` makes a root file App.vue.ts of the script of
 * App.vue, and says that there is no such file: `import App from "./App.vue"` has the type that
 * `declare module "*.vue"` gives it. TypeScript 7 finds every file that it has a text for, so the
 * import led to App.vue.ts, whose last text is the render function of the template: error TS1192.
 *
 * The host's answer is kept for the next program. It is asked again where stock resolves an import again: for a new
 * program with another host, for a file that is a root file again, and after an edit of the file with the import.
 *
 * Errors and files of each program are compared with those of stock TypeScript. Not in here, because TNB keeps the
 * answer where stock asks again:
 * - a host that first finds its file and later says that it is gone, while the file stays a root file;
 * - a host that finds a file only later, when since then only other files of this kind came or changed.
 *
 * Usage: STOCK_TSSERVER_PATH=<typescript@6 lib/tsserver.js> node tools/triage-host-only-roots.mjs [lib directory]
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const SHIM = 'declare module "*.vue" { const component: "shim"; export default component; }\n';
const SCRIPT = 'const component = { n: 1 };\nexport default component;\n', TEMPLATE = 'export function render() {}\n';

if (process.argv[2] === '--child') {
	const [libDir, dir] = process.argv.slice(3);
	const ts = createRequire(import.meta.url)(path.join(libDir, 'typescript.js'));
	const answers = {};
	let number = 0;

	/** A folder with these files, and what a host of it needs. The files of `own` are in no folder. */
	const project = (files, own, compilerOptions) => {
		const root = path.join(dir, String(number++)).replace(/\\/g, '/');
		fs.mkdirSync(path.join(root, 'other'), { recursive: true });
		for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name), text);
		fs.writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], lib: ['es5'], target: 'es2022', module: 'esnext', moduleResolution: 'bundler', ...compilerOptions } }));
		const { fileNames, options } = ts.getParsedCommandLineOfConfigFile(`${root}/tsconfig.json`, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
		const texts = new Map(Object.entries(own).map(([name, text]) => [`${root}/${name}`, text]));
		return { root, options, texts, roots: () => [...fileNames, ...texts.keys()], readFile: f => texts.get(f) ?? ts.sys.readFile(f) };
	};
	const stateOf = ({ root }, program) => ({
		errors: program.getSourceFiles().filter(f => f.fileName.startsWith(root)).flatMap(f => program.getSemanticDiagnostics(f)).map(d => `${path.basename(d.file.fileName)} TS${d.code}`).sort(),
		files: program.getSourceFiles().map(f => f.fileName).filter(f => f.startsWith(root)).map(f => f.slice(root.length + 1)).sort(),
	});
	const serviceHostOf = (p, more) => ({
		getCompilationSettings: () => p.options,
		getCurrentDirectory: () => p.root,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
		getScriptFileNames: p.roots,
		getScriptVersion: f => p.versions?.get(f) ?? '1',
		getScriptSnapshot: f => {
			const text = p.readFile(f);
			return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
		},
		useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
		readFile: p.readFile,
		directoryExists: ts.sys.directoryExists,
		getDirectories: ts.sys.getDirectories,
		...more,
	});
	const PROGRAMS = {
		'language service': (p, more) => ts.createLanguageService(serviceHostOf(p, more)).getProgram(),
		'createProgram': (p, more) => ts.createProgram(p.roots(), p.options, Object.assign(ts.createCompilerHost(p.options), { readFile: p.readFile }, more)),
		'watch': (p, more) => {
			const host = { ...ts.createWatchCompilerHost(p.roots(), p.options, { ...ts.sys, watchFile: () => ({ close() {} }), watchDirectory: () => ({ close() {} }), setTimeout: undefined }, ts.createSemanticDiagnosticsBuilderProgram, () => {}, () => {}), readFile: p.readFile, ...more };
			return ts.createWatchProgram(host).getProgram().getProgram();
		},
	};
	/** What the host says of an import of its own file: nothing of its own, that file, or that there is none. */
	const RESOLVERS = {
		'no resolution of its own': () => ({}),
		'resolves to it': (p, name, target) => ({ resolveModuleNames: names => names.map(n => n === name ? { resolvedFileName: `${p.root}/${target}`, extension: '.ts', isExternalLibraryImport: false } : undefined) }),
		'resolves to it, by literals': (p, name, target) => ({ resolveModuleNameLiterals: literals => literals.map(({ text }) => ({ resolvedModule: text === name ? { resolvedFileName: `${p.root}/${target}`, extension: '.ts', isExternalLibraryImport: false } : undefined })) }),
		'resolves to nothing': () => ({ resolveModuleNames: names => names.map(() => undefined) }),
	};
	const FILES = {
		'App.vue.ts': { files: { 'main.ts': 'import component from "./App.vue";\nexport const own: "shim" = component;\n', 'shim.d.ts': SHIM, 'App.vue': '<template/>\n' }, own: { 'App.vue.ts': TEMPLATE }, name: './App.vue' },
		'a.ts': { files: { 'main.ts': 'import { a } from "./a";\nexport const own: string = a;\n' }, own: { 'a.ts': 'export const a = 1;\n' }, name: './a' },
		'a.mts': { files: { 'main.mts': 'import { a } from "./a.mjs";\nexport const own: string = a;\n' }, own: { 'a.mts': 'export const a = 1;\n' }, name: './a.mjs', options: { module: 'nodenext', moduleResolution: 'nodenext' } },
		'a.ts, of an ES module': { files: { 'package.json': '{ "type": "module" }', 'main.ts': 'import { a } from "./a.js";\nexport const own: string = a;\n' }, own: { 'a.ts': 'export const a = 1;\n' }, name: './a.js', options: { module: 'nodenext', moduleResolution: 'nodenext' } },
		'a.d.ts': { files: { 'main.ts': 'import { a } from "./a";\nexport const own: string = a;\n' }, own: { 'a.d.ts': 'export declare const a: number;\n' }, name: './a' },
	};
	for (const [what, { files, own, name, options }] of Object.entries(FILES)) {
		for (const isThere of [false, true]) {
			for (const [resolves, resolverOf] of Object.entries(RESOLVERS)) {
				for (const [kind, programOf] of Object.entries(PROGRAMS)) {
					const p = project(files, own, options);
					answers[`${what} | ${isThere ? 'is there' : 'is not there'} | ${resolves} | ${kind}`] = stateOf(p, programOf(p, { fileExists: f => p.texts.has(f) ? isThere : ts.sys.fileExists(f), ...resolverOf(p, name, Object.keys(own)[0]) }));
				}
			}
		}
	}
	for (const [kind, programOf] of Object.entries(PROGRAMS)) {
		const p = project({ 'main.ts': '/// <reference path="./a.ts" />\nexport const own: string = a;\n' }, { 'a.ts': 'declare const a: number;\n' });
		answers[`a reference to a file that is not there | ${kind}`] = stateOf(p, programOf(p, { fileExists: f => !p.texts.has(f) && ts.sys.fileExists(f) }));
	}

	// Two hosts in turn for the same config, with and without the program before: each has its own answer.
	for (const [kind, programOf] of Object.entries(PROGRAMS)) {
		const p = project(FILES['App.vue.ts'].files, FILES['App.vue.ts'].own);
		for (const [turn, resolves] of ['resolves to it', 'resolves to nothing', 'resolves to it', 'resolves to nothing'].entries()) {
			answers[`another host, ${turn + 1}: ${resolves} | ${kind}`] = stateOf(p, programOf(p, RESOLVERS[resolves](p, './App.vue', 'App.vue.ts')));
		}
	}
	{
		const p = project(FILES['App.vue.ts'].files, FILES['App.vue.ts'].own);
		let old;
		for (const [turn, resolves] of ['resolves to it', 'resolves to nothing', 'resolves to it', 'resolves to nothing'].entries()) {
			const host = Object.assign(ts.createCompilerHost(p.options), { readFile: p.readFile, hasInvalidatedResolutions: () => true }, RESOLVERS[resolves](p, './App.vue', 'App.vue.ts'));
			old = ts.createProgram(p.roots(), p.options, host, old);
			answers[`another host, ${turn + 1}: ${resolves} | createProgram with the program before`] = stateOf(p, old);
		}
	}

	// ts-loader: its host has a resolution of its own, which goes by the disk. App.vue.ts becomes a root file only when webpack comes to
	// it, first with the script and then with the template.
	{
		const p = project(FILES['App.vue.ts'].files, {}), main = `${p.root}/main.ts`, app = `${p.root}/App.vue.ts`;
		p.versions = new Map();
		let version = 0, isThere = false;
		const host = serviceHostOf(p, {
			getProjectVersion: () => String(version),
			fileExists: f => f === app && isThere || ts.sys.fileExists(f),
			resolveModuleNames: (names, from) => names.map(n => ts.resolveModuleName(n, from, p.options, host).resolvedModule),
		});
		const service = ts.createLanguageService(host);
		const step = (what, name, text) => {
			if (name && text === undefined) p.texts.delete(name);
			else if (name) {
				p.texts.set(name, text);
				p.versions.set(name, String((Number(p.versions.get(name)) || 1) + 1));
			}
			version++;
			answers[`ts-loader | ${what}`] = stateOf(p, service.getProgram());
		};
		const right = FILES['App.vue.ts'].files['main.ts'];
		step('first');
		step('the script of App.vue', app, SCRIPT);
		step('the template of App.vue', app, TEMPLATE);
		step('main.ts gets an error', main, `${right}export const wrong: number = "";\n`);
		step('main.ts is right again', main, right);
		step('App.vue is edited', app, `${SCRIPT}export const more = 1;\n`);
		isThere = true;
		step('the host finds App.vue.ts, main.ts is edited', main, `${right}export const more = 1;\n`);
		step('App.vue.ts is no root file any more', app);
		isThere = false;
		step('it is one again, and the host does not find it', app, TEMPLATE);
		step('it is none again', app);
		isThere = true;
		step('it is one again, and the host finds it', app, SCRIPT);
		step('it is none for the third time', app);
		isThere = false;
		step('it is one again, and is not there', app, SCRIPT);
		fs.writeFileSync(app, SCRIPT);
		step('it is written to the disk, main.ts is edited', main, `${right}export const saved = 1;\n`);
	}

	// Every file is on the disk: no question but the ones that stock asks for the imports of a file with a new text.
	{
		const p = project({ 'main.ts': FILES['a.ts'].files['main.ts'], 'a.ts': 'export const a = 1;\n' }, {});
		p.versions = new Map();
		let asked = 0;
		const service = ts.createLanguageService(serviceHostOf(p, { fileExists: ts.sys.fileExists, resolveModuleNames: names => (asked++, names.map(() => undefined)) }));
		for (let i = 0; i < 3; i++) {
			p.texts.set(`${p.root}/main.ts`, `import { a } from "./a";\nexport const own: string = a + ${i};\n`);
			p.versions.set(`${p.root}/main.ts`, `edit ${i}`);
			service.getProgram();
		}
		answers.asked = asked;
	}
	fs.writeSync(1, `\nANSWERS ${JSON.stringify(answers)}\n`);
	process.exit(0);
}

if (!process.env.STOCK_TSSERVER_PATH) {
	console.error('STOCK_TSSERVER_PATH is required');
	process.exit(1);
}
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-host-only-roots-')));
function run(libDir) {
	const { stdout, stderr, status, signal } = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', libDir, fs.mkdtempSync(path.join(dir, 'p'))], { encoding: 'utf8', maxBuffer: 1 << 28 });
	const line = stdout.split('\n').find(l => l.startsWith('ANSWERS '));
	if (!line) throw new Error(`no answers from ${libDir} (${status ?? signal})\n${stderr.slice(-2000)}`);
	return JSON.parse(line.slice('ANSWERS '.length));
}
try {
	const { asked, ...fork } = run(path.resolve(process.argv[2] ?? path.join(import.meta.dirname, '..', 'lib')));
	const { asked: askedByStock, ...stock } = run(path.dirname(process.env.STOCK_TSSERVER_PATH));
	const keys = Object.keys(stock), wrong = keys.filter(key => JSON.stringify(fork[key]) !== JSON.stringify(stock[key]));
	for (const key of wrong) console.error(`DIFFERS ${key}\n  stock ${JSON.stringify(stock[key])}\n  fork  ${JSON.stringify(fork[key])}`);
	// Both answers have to be there, or the comparison says nothing.
	const found = keys.filter(key => /^a\.ts \|/.test(key) && stock[key].errors.length === 1 && stock[key].errors[0] === 'main.ts TS2322').length;
	if (!found || !stock['ts-loader | main.ts gets an error'].errors.includes('main.ts TS2322')) throw new Error('stock does not answer as it should');
	if (asked !== askedByStock) console.error(`FAIL: the host's resolution was asked ${asked} times in a project whose files are all on the disk (stock: ${askedByStock})`);
	console.log(`VERDICT: ${wrong.length || asked !== askedByStock ? 'FAIL' : 'PASS'} (${keys.length} programs, ${wrong.length} differ)`);
	process.exitCode = wrong.length || asked !== askedByStock ? 1 : 0;
} finally {
	fs.rmSync(dir, { recursive: true, force: true });
}
