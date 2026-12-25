#!/usr/bin/env node
/**
 * A watch whose host makes TypeScript of a file that is none (vue-tsc makes it
 * of .vue files) says itself what a file is: the text can be another one with
 * no change of the file, when an option of the plugin changes, and the one on
 * disk is never it. So the host is asked for every file of every program, as
 * in stock, and what it gives is the text, also for a file that comes back to
 * the program.
 *
 * The host here does what Volar does: it has a state for each options object
 * and list of root files, and makes code with the options of the plugin in
 * tsconfig.json. `keeps`: it gives the same file object again as long as the
 * state and the file are the same (Volar 2.4.35, 2.5); otherwise a new one each
 * time (Volar before that).
 *
 * After every step the errors are those of stock 6.0.3, and the host has not
 * made more code than for stock.
 *
 * Usage: node tools/triage-watch-rewritten-files.mjs [text in the name of a case]
 *   Stock: STOCK_TYPESCRIPT_PATH, else beside STOCK_TSSERVER_PATH (default: npm pack)
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { execFileSync, execSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const config = (plugin, options, more) => JSON.stringify({ compilerOptions: { strict: true, noEmit: true, allowArbitraryExtensions: true, module: 'esnext', moduleResolution: 'bundler', target: 'es2020', types: [], ...options }, include: ['src'], plugin, ...more });
const main = 'import { app } from "./App.x";\nexport const n: number = app;\n';
const files = { 'tsconfig.json': config({}), 'src/main.ts': main, 'src/App.x': '<app> </app>\n', 'src/Other.x': '<other> </other>\n', 'src/plain.ts': 'export const plain = 1;\n' };
const onlyMain = { ...files, 'tsconfig.json': config({}, {}, { include: undefined, files: ['src/main.ts'] }) };
/** `steps`: the files that each one writes; null deletes. */
const cases = {
	'an option of the plugin comes and goes': [files, { 'tsconfig.json': config({ strict: true }) }, { 'src/plain.ts': 'export const plain = 2;\n' }, { 'tsconfig.json': config({}) }],
	'an option of the plugin and one of TypeScript': [files, { 'tsconfig.json': config({ strict: true }, { noUnusedLocals: true }) }, { 'tsconfig.json': config({}, { noUnusedLocals: true, target: 'es2022' }) }, { 'tsconfig.json': config({ strict: true }) }],
	'an option of the plugin and a new file': [files, { 'tsconfig.json': config({ strict: true }), 'src/New.x': '<new> </new>\n' }, { 'tsconfig.json': config({}), 'src/New.x': null, 'src/new.ts': 'export const s: string = 1;\n' }],
	'a new file': [files, { 'src/New.x': '<new> </new>\n' }, { 'src/new.ts': 'export const s: string = 1;\n' }, { 'src/New.x': null }],
	'an import goes and comes back': [onlyMain, { 'src/main.ts': 'export {};\n' }, { 'src/main.ts': main }],
	'an import goes, the file changes, and the import comes back': [onlyMain, { 'src/main.ts': 'export {};\n' }, { 'src/App.x': '<app> longer </app>\n' }, { 'src/main.ts': main }],
	// The resolver here tells stock no failed lookup: it looks again when the importing file changes.
	'a file is deleted and comes back': [onlyMain, { 'src/App.x': null }, { 'src/App.x': files['src/App.x'], 'src/main.ts': `${main}\n` }],
	'a file is deleted and comes back, and the config lists it': [files, { 'src/App.x': null }, { 'src/App.x': files['src/App.x'] }],
	'an edit of the file, and one of another': [files, { 'src/App.x': '<app> other </app>\n' }, { 'src/plain.ts': 'export const plain: string = 1;\n' }, { 'src/App.x': files['src/App.x'] }],
};

/** What the host is like in a case: the errors after each step, and how many files it has made. */
function run(ts, name, keeps) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rewritten-files-'))), at = file => path.join(root, file);
	const write = step => Object.entries(step).forEach(([file, text]) => {
		fs.mkdirSync(path.dirname(at(file)), { recursive: true });
		if (text === null) fs.rmSync(at(file));
		else fs.writeFileSync(at(file), text);
	});
	try {
		const [first, ...steps] = cases[name];
		write(first);
		let state, made = 0;
		const timers = new Set();
		const createProgram = (rootNames, options, host, old, errors, references) => {
			if (state?.options !== options || !ts.arrayIsEqualTo(state.rootNames, rootNames)) state = { options, rootNames, plugin: JSON.parse(fs.readFileSync(at('tsconfig.json'), 'utf8')).plugin, files: new WeakMap() };
			const { plugin, files } = state;
			const rewriting = { ...host, getSourceFileByPath: undefined };
			rewriting.getSourceFile = (fileName, ...rest) => {
				const file = host.getSourceFile(fileName, ...rest);
				if (!file?.text || !fileName.endsWith('.x')) return file;
				if (!files.has(file) || keeps !== 'keeps') {
					made++;
					const code = `${' '.repeat(file.text.length)}export const ${path.basename(fileName, '.x').toLowerCase()} = ${plugin.strict ? 'true' : '""'};\n`;
					const generated = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, undefined, ts.ScriptKind.TS);
					// By the version a builder tells whether it has to check the file again.
					generated.version = file.version && file.version + JSON.stringify(plugin);
					files.set(file, generated);
				}
				return files.get(file);
			};
			rewriting.resolveModuleNameLiterals = (literals, containing, redirect, options) => literals.map(({ text }) => {
				if (!text.endsWith('.x')) return ts.resolveModuleName(text, containing, options, ts.sys);
				const resolvedFileName = path.join(path.dirname(containing), text);
				return { resolvedModule: fs.existsSync(resolvedFileName) ? { resolvedFileName, extension: '.ts', isExternalLibraryImport: false } : undefined };
			});
			const program = ts.createProgram({ rootNames, options, host: rewriting, oldProgram: old?.getProgram(), configFileParsingDiagnostics: errors, projectReferences: references });
			return ts.createSemanticDiagnosticsBuilderProgram(program, rewriting, old, errors);
		};
		const watchers = { file: new Map(), directory: new Set() };
		const watch = (map, key) => (map.has(key) ? map.get(key) : map.set(key, new Set()).get(key));
		const system = {
			...ts.sys,
			watchFile(file, call) {
				const calls = watch(watchers.file, path.resolve(file));
				calls.add(call);
				return { close: () => calls.delete(call) };
			},
			watchDirectory(directory, call, recursive) {
				const watcher = { directory: path.resolve(directory), call, recursive };
				watchers.directory.add(watcher);
				return { close: () => watchers.directory.delete(watcher) };
			},
			setTimeout: call => (timers.add(call), call),
			clearTimeout: call => timers.delete(call),
		};
		const host = ts.createWatchCompilerHost(at('tsconfig.json'), { allowNonTsExtensions: true }, system, createProgram, () => {}, () => {}, undefined, [{ extension: '.x', isMixedContent: true, scriptKind: ts.ScriptKind.Deferred }]);
		host.afterProgramCreate = () => {};
		const program = ts.createWatchProgram(host), seen = [];
		const look = () => {
			const current = program.getCurrentProgram();
			seen.push([[...current.getOptionsDiagnostics(), ...current.getSyntacticDiagnostics(), ...current.getSemanticDiagnostics()].map(d => `${d.file ? path.relative(root, d.file.fileName) : ''} ${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`.replaceAll(root, '')).sort(), made]);
			made = 0;
		};
		look();
		for (const step of steps) {
			const before = new Set(Object.keys(step).filter(file => fs.existsSync(at(file))));
			write(step);
			for (const file of Object.keys(step)) {
				const kind = step[file] === null ? ts.FileWatcherEventKind.Deleted : before.has(file) ? ts.FileWatcherEventKind.Changed : ts.FileWatcherEventKind.Created;
				for (const call of [...watchers.file.get(at(file)) ?? []]) call(at(file), kind, new Date());
				if (kind !== ts.FileWatcherEventKind.Changed) for (const { directory, call, recursive } of [...watchers.directory]) if (recursive ? at(file).startsWith(directory + path.sep) : path.dirname(at(file)) === directory) call(at(file));
			}
			// An update can put another one off.
			for (let i = 0; timers.size && i < 5; i++) {
				const due = [...timers];
				timers.clear();
				due.forEach(call => call());
			}
			look();
		}
		program.close();
		return seen;
	}
	catch (e) {
		return [[[String(e.stack).split('\n').slice(0, 4).join(' ')], 0]];
	}
	finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}
const hosts = ['keeps', 'makes anew'];
// Each TypeScript has a process of its own, with all cases.
if (process.argv[2] === '--child') {
	const ts = createRequire(import.meta.url)(process.argv[3]);
	console.log(JSON.stringify(Object.keys(cases).filter(name => name.includes(process.argv[4])).map(name => hosts.map(keeps => run(ts, name, keeps)))));
	process.exit();
}

function stockLib() {
	if (process.env.STOCK_TYPESCRIPT_PATH) return process.env.STOCK_TYPESCRIPT_PATH;
	if (process.env.STOCK_TSSERVER_PATH) return path.join(path.dirname(process.env.STOCK_TSSERVER_PATH), 'typescript.js');
	const dir = path.join(os.tmpdir(), 'tnb-stock-6.0.3'), lib = path.join(dir, 'package', 'lib', 'typescript.js');
	if (!fs.existsSync(lib)) {
		fs.mkdirSync(dir, { recursive: true });
		execSync('npm pack typescript@6.0.3 --silent && tar -xzf typescript-6.0.3.tgz', { cwd: dir, stdio: 'ignore' });
	}
	return lib;
}
const filter = process.argv[2] ?? '';
const [expected, actual] = [stockLib(), path.resolve(import.meta.dirname, '../lib/typescript.js')].map(lib => JSON.parse(execFileSync(process.execPath, [import.meta.filename, '--child', lib, filter], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim().split('\n').at(-1)));
let ran = 0, failed = 0;
Object.keys(cases).filter(name => name.includes(filter)).forEach((name, n) => hosts.forEach((keeps, k) => {
	const problems = expected[n][k].flatMap(([errors, made], i) => {
		const [ours, madeByUs] = actual[n][k][i] ?? [['nothing'], 0];
		return [
			...JSON.stringify(errors) === JSON.stringify(ours) ? [] : [`step ${i}: stock ${JSON.stringify(errors)}\n          tnb   ${JSON.stringify(ours)}`],
			...keeps === 'keeps' && madeByUs > made ? [`step ${i}: the host made ${madeByUs} files, for stock ${made}`] : [],
		];
	});
	if (new Set(expected[n][k].map(([errors]) => String(errors))).size < 2) problems.push('no step changes the errors of stock: the case checks nothing');
	console.log(`${problems.length ? 'FAIL' : 'ok  '} ${name}, the host ${keeps}${problems.map(p => `\n     ${p}`).join('')}`);
	ran++;
	if (problems.length) failed++;
}));
console.log(`watch-rewritten-files: ${failed || !ran ? 'FAIL' : 'PASS'} (${ran - failed} of ${ran})`);
process.exit(failed || !ran ? 1 : 0);
