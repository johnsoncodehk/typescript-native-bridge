#!/usr/bin/env node
/**
 * Project references of a language service, and of `ts.createProgram` with an old program, whose
 * configs change on disk between two programs. TypeScript 6 parses them for each program; TypeScript 7
 * keeps them, and nobody tells it of a config that was missing or of a new file that one includes.
 * So a config that came later was not seen after an edit of another file, and an import of a new
 * file of the referenced project led to its source, and not to the output, without the error TS6305.
 * Whether a file that a config leaves out now is still there is for the host to say: it can have
 * files that are not on the disk.
 *
 * The change comes with a new root file, with a new import, or with an edit that has nothing to do
 * with it. Errors and files of each program are compared with those of stock TypeScript. A service of
 * stock goes on with what it had, and TNB sees what is there. So a service of TNB is compared with
 * `createProgram` of stock after another `exclude` (keyOfStock), and not in here are:
 * - another `outDir` in a config that it has read;
 * - an output that is there now that the base of the config names the folder (NOT_SEEN).
 *
 * Usage: STOCK_TSSERVER_PATH=<typescript@6 lib/tsserver.js> node tools/triage-referenced-configs.mjs [lib directory]
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const config = (compilerOptions = {}, more = {}) => JSON.stringify({ compilerOptions: { composite: true, outDir: './out', rootDir: './src', types: [], lib: ['es5'], ...compilerOptions }, include: ['src'], ...more });
const NEW = { 'lib/src/new.ts': 'export const fresh = 1;\n', 'lib/out/new.d.ts': 'export declare const fresh: "out";\n' };
/** The files before, what the disk has then (undefined: the file goes), the import that comes with the change, and the files that only the host has. */
const CASES = {
	'nothing changes': [{}, {}],
	'the config was missing': [{ 'lib/tsconfig.json': undefined }, { 'lib/tsconfig.json': config() }],
	'the config goes': [{}, { 'lib/tsconfig.json': undefined }],
	'the base of the config was missing': [{ 'lib/tsconfig.json': config({ outDir: undefined }, { extends: './base.json' }) }, { 'lib/base.json': JSON.stringify({ compilerOptions: { outDir: './out' } }) }],
	'the config of a reference of the reference was missing': [{ 'lib/tsconfig.json': config({}, { references: [{ path: '../deep' }] }), 'deep/src/d.ts': 'export const d = 1;\n', 'deep/out/d.d.ts': 'export declare const d: "out";\n' }, { 'deep/tsconfig.json': config() }, 'deep'],
	'a new file that nobody looked for': [{}, NEW, 'new'],
	'a new file that nobody looked for, without its output': [{}, { 'lib/src/new.ts': NEW['lib/src/new.ts'] }, 'new'],
	'a new file that an import has missed': [{ 'app/a.ts': "import { fresh } from '../lib/src/new';\nfresh satisfies 'x';\n" }, NEW],
	'a file goes': [NEW, { 'lib/src/new.ts': undefined }, 'new'],
	'a file is left out': [NEW, { 'lib/tsconfig.json': config({}, { exclude: ['src/new.ts'] }) }, 'new'],
	'a file is left out that only the host has, a root file': [{ 'lib/out/new.d.ts': NEW['lib/out/new.d.ts'] }, { 'lib/tsconfig.json': config({}, { exclude: ['src/new.ts'] }) }, 'new', { 'lib/src/new.ts': NEW['lib/src/new.ts'] }],
	'a package that an import has missed': [{ 'app/a.ts': "import { p } from 'p';\np satisfies 'x';\n" }, { 'app/node_modules/p/index.d.ts': 'export declare const p: number;\n' }],
	'a .json file that an import has missed': [{ 'app/a.ts': "import data from './data.json';\ndata satisfies 'x';\n" }, { 'app/data.json': '{ "a": 1 }' }],
	'the output comes': [{ 'lib/out/old.d.ts': undefined }, { 'lib/out/old.d.ts': 'export declare const old: "out";\n' }],
};
const NOT_SEEN = 'the base of the config was missing | another edit | language service';
/** The answer of stock to compare with: of its `createProgram`, which reads the config again, where its service does not see the `exclude`. */
const keyOfStock = key => key.startsWith('a file is left out') && key.endsWith('| language service') ? key.replace('language service', 'createProgram') : key;
const IMPORTS = {
	old: "import { old } from '../lib/src/old';\nold satisfies 'y';\n",
	new: "import { fresh } from '../lib/src/new';\nfresh satisfies 'x';\n",
	deep: "import { d } from '../deep/src/d';\nd satisfies 'x';\n",
};

if (process.argv[2] === '--child') {
	const [libDir, dir] = process.argv.slice(3);
	const ts = createRequire(import.meta.url)(path.join(libDir, 'typescript.js'));
	const answers = {};
	let number = 0;
	for (const [name, [before, after, what = 'old', ofHost]] of Object.entries(CASES)) {
		for (const change of ['a new root file', 'a new import', 'another edit']) {
			for (const by of ['language service', 'language service of a host that parses the configs', 'createProgram']) {
				const root = path.join(dir, String(number++)).replace(/\\/g, '/'), at = f => `${root}/${f}`;
				const write = files => {
					for (const [f, text] of Object.entries(files)) {
						if (text === undefined) fs.rmSync(at(f), { force: true });
						else fs.mkdirSync(path.dirname(at(f)), { recursive: true }), fs.writeFileSync(at(f), text);
					}
				};
				write({
					'app/tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], lib: ['es5'], module: 'esnext', moduleResolution: 'bundler' }, files: ['a.ts', 'c.ts'], references: [{ path: '../lib' }] }),
					'app/a.ts': "import { old } from '../lib/src/old';\nold satisfies 'x';\n",
					'app/c.ts': 'export {};\n',
					'lib/tsconfig.json': config(),
					'lib/src/old.ts': 'export const old = 1;\n',
					'lib/out/old.d.ts': 'export declare const old: "out";\n',
					...before,
				});
				const inHost = new Map(Object.entries(ofHost ?? {}).map(([f, text]) => [at(f), text]));
				const sys = {
					...ts.sys,
					fileExists: f => inHost.has(f) || ts.sys.fileExists(f),
					readFile: (f, encoding) => inHost.get(f) ?? ts.sys.readFile(f, encoding),
					directoryExists: d => [...inHost.keys()].some(f => f.startsWith(`${d}/`)) || ts.sys.directoryExists(d),
					readDirectory: (d, extensions, exclude = [], ...rest) => [...ts.sys.readDirectory(d, extensions, exclude, ...rest), ...[...inHost.keys()].filter(f => f.startsWith(`${d}/src/`) && !exclude.some(e => f.endsWith(e)))],
				};
				const { options, fileNames, projectReferences } = ts.getParsedCommandLineOfConfigFile(at('app/tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
				fileNames.push(...inHost.keys());
				const versions = new Map();
				const service = by !== 'createProgram' && ts.createLanguageService({
					...sys,
					...by !== 'language service' && { getParsedCommandLine: f => ts.getParsedCommandLineOfConfigFile(f, {}, { ...sys, onUnRecoverableConfigFileDiagnostic() {} }) },
					useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
					getCompilationSettings: () => options,
					getProjectReferences: () => projectReferences,
					getScriptFileNames: () => fileNames,
					getScriptVersion: f => String(versions.get(f) ?? 0),
					getScriptSnapshot: f => sys.fileExists(f) ? ts.ScriptSnapshot.fromString(sys.readFile(f)) : undefined,
					getCurrentDirectory: () => at('app'),
					getDefaultLibFileName: ts.getDefaultLibFilePath,
				});
				const { fileExists, readFile, directoryExists, readDirectory } = sys, own = ts.createCompilerHost(options);
				const host = ofHost && {
					...own, fileExists, readFile, directoryExists, readDirectory,
					getSourceFile: (f, target) => inHost.has(f) ? ts.createSourceFile(f, inHost.get(f), target) : own.getSourceFile(f, target),
				};
				let program;
				const state = () => {
					program = service ? service.getProgram() : ts.createProgram({ rootNames: [...fileNames], options, projectReferences, oldProgram: program, host });
					return {
						errors: [...program.getOptionsDiagnostics(), ...fileNames.filter(f => !inHost.has(f)).flatMap(f => program.getSemanticDiagnostics(program.getSourceFile(f)))].map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ').replaceAll(root, '')}`),
						files: program.getSourceFiles().map(f => f.fileName).filter(f => f.startsWith(root)).map(f => f.slice(root.length + 1)).sort(),
					};
				};
				const first = state();
				write(after);
				if (change === 'a new root file') {
					write({ 'app/b.ts': IMPORTS[what] });
					fileNames.push(at('app/b.ts'));
				} else {
					write({ 'app/c.ts': change === 'a new import' ? IMPORTS[what] : 'export {};\n\n' });
					versions.set(at('app/c.ts'), 1);
				}
				answers[`${name} | ${change} | ${by}`] = [first, state()];
			}
		}
	}
	fs.writeSync(1, `\nANSWERS ${JSON.stringify(answers)}\n`);
	process.exit(0);
}

if (!process.env.STOCK_TSSERVER_PATH) {
	console.error('STOCK_TSSERVER_PATH is required');
	process.exit(1);
}
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-referenced-configs-')));
function run(libDir) {
	const { stdout, stderr, status, signal } = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', libDir, fs.mkdtempSync(path.join(dir, 'p'))], { encoding: 'utf8', maxBuffer: 1 << 28 });
	const line = stdout.split('\n').find(l => l.startsWith('ANSWERS '));
	if (!line) throw new Error(`no answers from ${libDir} (${status ?? signal})\n${stderr.slice(-2000)}`);
	return JSON.parse(line.slice('ANSWERS '.length));
}
try {
	const fork = run(path.resolve(process.argv[2] ?? path.join(import.meta.dirname, '..', 'lib')));
	const stock = run(path.dirname(process.env.STOCK_TSSERVER_PATH));
	const keys = Object.keys(stock).filter(key => key !== NOT_SEEN), wrong = keys.filter(key => JSON.stringify(fork[key]) !== JSON.stringify(stock[keyOfStock(key)]));
	for (const key of wrong) console.error(`DIFFERS ${key}\n  stock ${JSON.stringify(stock[keyOfStock(key)])}\n  fork  ${JSON.stringify(fork[key])}`);
	// The change has to be seen by stock, or the comparison says nothing.
	const seen = stock['the config was missing | another edit | language service'];
	if (!seen[0].files.includes('lib/src/old.ts') || !seen[1].files.includes('lib/out/old.d.ts')) throw new Error('stock does not answer as it should');
	console.log(`VERDICT: ${wrong.length ? 'FAIL' : 'PASS'} (${keys.length} changes, ${wrong.length} differ)`);
	process.exitCode = wrong.length ? 1 : 0;
} finally {
	fs.rmSync(dir, { recursive: true, force: true });
}
