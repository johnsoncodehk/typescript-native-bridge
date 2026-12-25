#!/usr/bin/env node
/**
 * What a program finds depends on more than its files: a package.json, a
 * package that is not installed yet, a file that an import would prefer. Two
 * kinds of caller tell nobody when one of those changes: a tool that calls
 * `ts.createProgram` again and again in one process (a bundler plugin in watch
 * mode, a generator of types), and the host of a plain language service, which
 * speaks of its own files only. Stock looks at the disk again, for every program
 * or for the files that were edited; tsgo looks again for all that the program
 * before looked for.
 *
 * Each case creates a program, changes something that no file of the program
 * shows, and creates a second one. Both programs must have the diagnostics and
 * the module format that stock 6.0.3 gives, and so must a language service after
 * an edit of the file that imports, or after each of the `edits`: a new package
 * is not seen by the edit of a file that does not import it, unless that edit
 * adds an import. In `nothing changed` tsgo must keep its
 * program. In `the first program again` the first program gives its own answer.
 *
 * `in the same tick` gives the folder the time that it had before.
 *
 * Usage: node tools/triage-looked-up-paths.mjs [text in the name of a case]
 *   STOCK_TSSERVER_PATH: tsserver.js of a stock 6.0.3 (default: npm pack)
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { execFileSync, execSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const dep = 'import { v } from "dep";\nexport const a: string = v;\n';
const pkg = (name, more) => JSON.stringify({ name, version: '1.0.0', types: 'i.d.ts', ...more });
const v = type => `export declare const v: ${type};\n`;
const installed = (type = 'string', dir = 'node_modules/dep') => ({ [`${dir}/package.json`]: pkg('dep'), [`${dir}/i.d.ts`]: v(type) });

/** `files`: beside src/a.ts; `change`: files to write (null: delete), or a function; `late`: only the first config has a program before the change. */
const cases = {
	'types of a package.json': {
		files: { ...installed('number'), 'node_modules/dep/two.d.ts': v('string') },
		change: { 'node_modules/dep/package.json': pkg('dep', { types: 'two.d.ts' }) },
	},
	'type of the own package.json': {
		files: { ...installed(), 'package.json': '{ "name": "p" }', 'src/a.ts': `${dep}export const url = import.meta.url;\n` },
		change: { 'package.json': '{ "name": "p", "type": "module" }' },
	},
	'package installed, no node_modules before': { change: installed() },
	'package installed beside another': {
		files: { ...installed('string', 'node_modules/other'), 'src/b.ts': 'export { v } from "other";\n' },
		change: installed(),
	},
	'package installed in the folder above': { app: 'packages/app', files: { 'package.json': '{ "name": "root" }' }, change: installed() },
	'package moved into its place, with old times': {
		files: installed('string', 'node_modules/.dep-1'),
		change: root => fs.renameSync(path.join(root, 'node_modules/.dep-1'), path.join(root, 'node_modules/dep')),
	},
	'package removed': { files: installed(), change: root => fs.rmSync(path.join(root, 'node_modules/dep'), { recursive: true }) },
	'only the package.json removed': { files: installed(), change: { 'node_modules/dep/package.json': null } },
	'link to another version': {
		files: { ...installed('number', 'store/1'), ...installed('string', 'store/2'), 'store/2/package.json': pkg('dep', { version: '2.0.0' }) },
		links: { 'node_modules/dep': 'store/1' },
		change: root => link(root, 'node_modules/dep', 'store/2'),
	},
	'link to another copy with the same package.json': {
		files: { ...installed('number', 'store/1'), ...installed('string', 'store/2') },
		links: { 'node_modules/dep': 'store/1' },
		change: root => link(root, 'node_modules/dep', 'store/2'),
	},
	'a .ts file beside the .d.ts that an import found': {
		files: { 'src/near.d.ts': v('number'), 'src/a.ts': 'import { v } from "./near.js";\nexport const a: string = v;\n' },
		change: { 'src/near.ts': 'export const v = "";\n' },
	},
	'the file that an import found removed': {
		files: { 'src/near.ts': 'export const v = 1;\n', 'src/a.ts': 'import { v } from "./near.js";\nexport const a: string = v;\n' },
		change: { 'src/near.ts': null },
	},
	'a root file that was missing': { roots: ['src/late.ts'], change: { 'src/late.ts': 'export const late: string = 1;\n' } },
	'an @types package beside another, types: ["*"]': {
		options: { types: ['*'] },
		files: { 'node_modules/@types/one/index.d.ts': 'declare const one: string;\n', 'src/a.ts': 'one; two;\n' },
		change: { 'node_modules/@types/two/index.d.ts': 'declare const two: string;\n' },
	},
	'package installed in the same tick': {
		files: installed('string', 'node_modules/other'),
		change: root => {
			const folder = path.join(root, 'node_modules'), { mtime } = fs.statSync(folder);
			write(root, installed());
			fs.utimesSync(folder, mtime, mtime);
		},
		// A file system that keeps whole seconds: the folder was written in the second in which tsgo looked.
		written: root => fs.utimesSync(path.join(root, 'node_modules'), Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000)),
	},
	'package installed, two configs': { configs: ['tsconfig.json', 'tsconfig.b.json'], change: installed() },
	'types of a package.json, and the first program of another config': { configs: ['tsconfig.json', 'tsconfig.b.json'], late: true, files: { ...installed('number'), 'node_modules/dep/two.d.ts': v('string') }, change: { 'node_modules/dep/package.json': pkg('dep', { types: 'two.d.ts' }) } },
	'package removed, and the first program of another config': { configs: ['tsconfig.json', 'tsconfig.b.json'], late: true, files: installed(), change: root => fs.rmSync(path.join(root, 'node_modules/dep'), { recursive: true }) },
	'package installed after a language service': { serviceFirst: true, change: installed() },
	'package installed, another file edited': {
		files: { ...installed('string', 'node_modules/other'), 'src/b.ts': 'export { v } from "other";\n' },
		change: installed(),
		edits: [['src/b.ts', '\n'], ['src/b.ts', '\n'], ['src/a.ts', '\n']],
	},
	'package installed, an import written in another file': {
		files: { ...installed('string', 'node_modules/other'), ...installed('string', 'node_modules/third'), 'src/b.ts': 'export { v } from "other";\n' },
		change: installed(),
		edits: [['src/b.ts', '\n'], ['src/b.ts', 'import "third";\n'], ['src/b.ts', '\n']],
	},
	'type of the own package.json, another file edited': {
		files: { ...installed(), 'package.json': '{ "name": "p" }', 'src/a.ts': `${dep}export const url = import.meta.url;\n`, 'src/b.ts': 'export {};\n' },
		change: { 'package.json': '{ "name": "p", "type": "module" }' },
		edits: [['src/b.ts', '\n']],
	},
	'a package.json between, another file edited': {
		files: { ...installed(), 'package.json': '{ "name": "p", "type": "module" }', 'src/a.ts': `${dep}export const url = import.meta.url;\n`, 'b.ts': 'export {};\n' },
		roots: ['b.ts'],
		change: { 'src/package.json': '{}' },
		edits: [['b.ts', '\n']],
	},
	'an @types package beside another, types: ["*"], another file edited': {
		options: { types: ['*'] },
		files: { 'node_modules/@types/one/index.d.ts': 'declare const one: string;\n', 'src/a.ts': 'one; two;\n', 'src/b.ts': 'export {};\n' },
		change: { 'node_modules/@types/two/index.d.ts': 'declare const two: string;\n' },
		edits: [['src/b.ts', '\n']],
	},
	'the first @types package, types: ["*"], another file edited': {
		options: { types: ['*'] },
		files: { 'src/a.ts': 'two;\n', 'src/b.ts': 'export {};\n' },
		change: { 'node_modules/@types/two/index.d.ts': 'declare const two: string;\n' },
		edits: [['src/b.ts', '\n']],
	},
	'the file of a reference, another file edited': {
		files: { 'src/a.ts': '/// <reference path="./late.d.ts" />\nlate;\n', 'src/b.ts': 'export {};\n' },
		change: { 'src/late.d.ts': 'declare const late: string;\n' },
		edits: [['src/b.ts', '\n']],
	},
	'nothing changed': {
		// `main` is a folder: what is there by the name of a file that was looked for is no such file.
		files: { 'node_modules/dep/package.json': JSON.stringify({ name: 'dep', version: '1.0.0', main: './lib' }), 'node_modules/dep/lib/index.d.ts': v('string'), 'node_modules/js/package.json': '{ "name": "js", "main": "x.js" }', 'node_modules/js/x.js': '', 'src/b.ts': 'import "js";\nimport "none";\nimport "./none.js";\n' },
		change: {},
		keepsProgram: true,
	},
	'the first program again': { files: installed(), change: { 'node_modules/dep/package.json': pkg('dep', { types: 'none.d.ts', type: 'module' }) }, firstAgain: true },
};

function write(root, files) {
	for (const [name, text] of Object.entries(files)) {
		const file = path.join(root, name);
		if (text === null) fs.rmSync(file);
		else {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, text);
		}
	}
}
function link(root, name, target) {
	const file = path.join(root, name);
	fs.rmSync(file, { force: true });
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.symlinkSync(path.join(root, target), file, 'junction');
}
/** Everything was there for a while: no time is close to that of the first program. */
function age(dir) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const file = path.join(dir, entry.name);
		if (entry.isDirectory()) age(file);
		else if (!entry.isSymbolicLink()) fs.utimesSync(file, 1e9, 1e9);
	}
	fs.utimesSync(dir, 1e9, 1e9);
}

function runCases(typescriptPath, filter) {
	const ts = createRequire(import.meta.url)(typescriptPath);
	const results = {};
	for (const [name, { app = '', files = {}, links = {}, roots = [], options = {}, configs = ['tsconfig.json'], change, written, late, serviceFirst, keepsProgram, firstAgain, edits = [['src/a.ts', '\n']] }] of Object.entries(cases)) {
		if (!name.includes(filter)) continue;
		const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'looked-up-'));
		try {
			const dir = path.join(root, app);
			write(dir, { 'src/a.ts': dep });
			write(root, files);
			for (const config of configs) write(dir, { [config]: JSON.stringify({ compilerOptions: { module: 'nodenext', target: 'es2022', lib: ['es2022'], strict: true, noEmit: true, types: [], ...options }, files: ['src/a.ts', ...fs.existsSync(path.join(dir, 'src/b.ts')) ? ['src/b.ts'] : [], ...roots] }) });
			for (const [from, to] of Object.entries(links)) link(root, from, to);
			age(root);
			written?.(root);
			const parsed = configs.map(config => ts.getParsedCommandLineOfConfigFile(path.join(dir, config), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} }));
			const create = ({ fileNames, options }) => ts.createProgram(fileNames, options);
			const answer = program => ({
				diagnostics: [...program.getOptionsDiagnostics(), ...program.getSemanticDiagnostics()].map(d => `${d.file ? path.basename(d.file.fileName) : ''} ${d.code}`).sort(),
				format: program.getEmitModuleFormatOfFile(program.getSourceFile(path.join(dir, 'src/a.ts'))),
			});
			const { fileNames, options: compilerOptions } = parsed[0];
			/** What was typed at the end of each file. */
			const typed = new Map(), typedIn = f => typed.get(path.normalize(f)) ?? '';
			const service = ts.createLanguageService({ ...ts.sys, useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames, getScriptFileNames: () => fileNames, getScriptVersion: f => String(typedIn(f).length), getScriptSnapshot: f => fs.existsSync(f) ? ts.ScriptSnapshot.fromString(fs.readFileSync(f, 'utf8') + typedIn(f)) : undefined, getCurrentDirectory: () => dir, getCompilationSettings: () => compilerOptions, getDefaultLibFileName: ts.getDefaultLibFilePath });
			const inService = [answer(service.getProgram())];
			const first = serviceFirst ? [] : (late ? parsed.slice(0, 1) : parsed).map(create);
			const result = results[name] = { first: first.map(answer) };
			/** The bridge's handle on tsgo's program: another one as soon as something in the program is. */
			const goProgram = () => globalThis[Symbol.for('typescript-native-bridge.bridgeState')]?.session.directPrograms.get(compilerOptions.configFilePath)?.deref();
			const before = goProgram();
			if (typeof change === 'function') change(root);
			else write(root, change);
			result.second = parsed.map(create).map(answer);
			if (keepsProgram) result.kept = goProgram() === before;
			if (firstAgain) result.again = answer(first[0]);
			result.service = [...inService, ...edits.map(([file, text]) => {
				const f = path.join(dir, file);
				typed.set(f, typedIn(f) + text);
				return answer(service.getProgram());
			})];
		}
		finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	}
	return results;
}

if (process.argv[2] === '--child') {
	const results = runCases(process.argv[3], process.argv[4]);
	process.stdout.write(`\n${JSON.stringify(results)}`, () => process.exit(0));
}
else {
	const stock = process.env.STOCK_TSSERVER_PATH ? path.join(path.dirname(process.env.STOCK_TSSERVER_PATH), 'typescript.js') : packStock();
	const filter = process.argv[2] ?? '';
	const run = typescript => JSON.parse(execFileSync(process.execPath, [import.meta.filename, '--child', typescript, filter], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 300_000 }).split('\n').pop());
	const wanted = run(stock), got = run(path.join(import.meta.dirname, '../lib/typescript.js'));
	let failed = 0;
	for (const name in wanted) {
		const expected = JSON.stringify(wanted[name]), actual = JSON.stringify(got[name]);
		const { first, second } = wanted[name];
		if (first.length && !cases[name].keepsProgram && JSON.stringify(first) === JSON.stringify(second)) throw new Error(`${name}: stock gives both programs the same answer`);
		if (expected !== actual) failed++;
		console.log(`${expected === actual ? 'ok  ' : 'DIFF'} ${name}${expected === actual ? '' : `\n  stock ${expected}\n  tnb   ${actual}`}`);
	}
	if (!Object.keys(wanted).length) throw new Error(`no case is called "${filter}"`);
	console.log(`looked-up-paths: ${failed ? `FAIL (${failed})` : 'PASS'}`);
	process.exit(failed ? 1 : 0);
}

function packStock() {
	const dir = path.join(os.tmpdir(), 'tnb-stock-6.0.3');
	const lib = path.join(dir, 'package/lib/typescript.js');
	if (!fs.existsSync(lib)) {
		fs.mkdirSync(dir, { recursive: true });
		execSync('npm pack typescript@6.0.3 --silent', { cwd: dir, stdio: 'ignore' });
		execSync('tar -xzf typescript-6.0.3.tgz', { cwd: dir, stdio: 'ignore' });
	}
	return lib;
}
