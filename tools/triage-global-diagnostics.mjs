#!/usr/bin/env node
/**
 * Errors without a file (TS2318 "Cannot find global type 'Disposable'") reach
 * the user on every way to a program's diagnostics, as in stock: the ones every
 * program has from the start (`noLib`) through getGlobalDiagnostics, without a
 * check; the ones a file's check finds (`using` under an older `lib`) with that
 * file's semantic diagnostics, each time they are asked for. `tsc -p` and
 * `tsc -b` used to print nothing for either and exit 0.
 *
 * And each error is in one place only: the semantic diagnostics that a builder
 * program (watch mode, `--incremental`) answers for a file used to repeat the
 * errors of the options and of the file's syntax, and a missing global type once
 * for each of tsgo's checkers that had met it.
 *
 * An error in a default library, from a global declaration of the project that
 * does not fit it, is one too: a builder program (`tsc -b`, `--incremental`,
 * watch mode) did not have the libraries among its files, reported nothing and
 * exited 0.
 *
 * Such an error has no place: its `start` and `length` are undefined, not 0 or -1.
 *
 * Each project runs through stock's tsc and the fork's, with the same flags:
 * same output lines, same exit code. Then the API in one process each.
 *
 * Usage: node tools/triage-global-diagnostics.mjs
 * Stock side: STOCK_TYPESCRIPT_PATH, else derived from STOCK_TSSERVER_PATH (CI).
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);

if (process.argv[2] === '--api') {
	const [, , , tsPath, configFile] = process.argv;
	const { createRequire } = await import('node:module');
	const ts = createRequire(self)(tsPath);
	const parsed = ts.getParsedCommandLineOfConfigFile(configFile, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: d => { throw new Error(String(d.messageText)); } });
	const text = d => `${d.file ? path.basename(d.file.fileName) : '-'} ${d.start}+${d.length} ${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`.replaceAll(path.dirname(configFile), '.');
	const texts = diags => ts.sortAndDeduplicateDiagnostics(diags).map(text);
	const create = () => ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options, configFileParsingDiagnostics: parsed.errors });
	const own = program => program.getSourceFiles().filter(f => !f.isDeclarationFile);
	const out = {};
	let program = create();
	out.preEmit = texts(ts.getPreEmitDiagnostics(program));
	program = create();
	out.globalBeforeCheck = texts(program.getGlobalDiagnostics());
	out.perFile = texts(own(program).flatMap(f => program.getSemanticDiagnostics(f)));
	out.wholeAfterPerFile = texts(program.getSemanticDiagnostics());
	program = create();
	out.perFileInNextProgram = texts(own(program).flatMap(f => program.getSemanticDiagnostics(f)));
	const everyText = diags => diags.map(text).sort();
	const builder = ts.createSemanticDiagnosticsBuilderProgram(parsed.fileNames, parsed.options, ts.createIncrementalCompilerHost(parsed.options), undefined, parsed.errors);
	out.builderOptions = everyText(builder.getOptionsDiagnostics());
	out.builderPerFile = everyText(own(builder).flatMap(f => builder.getSemanticDiagnostics(f)));
	out.builderWhole = everyText(builder.getSemanticDiagnostics());
	program = create();
	out.programInFile = everyText(own(program).flatMap(f => program.getProgramDiagnostics(f)));
	out.checkerInFile = everyText(own(program).flatMap(f => program.getBindAndCheckDiagnostics(f)));
	const service = ts.createLanguageService({
		getScriptFileNames: () => parsed.fileNames,
		getScriptVersion: () => '1',
		getScriptSnapshot: f => fs.existsSync(f) ? ts.ScriptSnapshot.fromString(fs.readFileSync(f, 'utf8')) : undefined,
		getCurrentDirectory: () => path.dirname(configFile),
		getCompilationSettings: () => parsed.options,
		getDefaultLibFileName: o => ts.getDefaultLibFilePath(o),
		fileExists: ts.sys.fileExists,
		readFile: ts.sys.readFile,
		directoryExists: ts.sys.directoryExists,
	});
	// What tsserver reports for a project on load.
	out.service = texts(service.getCompilerOptionsDiagnostics());
	console.log(JSON.stringify(out));
	process.exit(0);
}

const repoRoot = path.resolve(path.dirname(self), '..');
const stockLib = path.dirname(process.env.STOCK_TYPESCRIPT_PATH ?? process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js');
const forkLib = path.join(repoRoot, 'lib');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-global-diagnostics-'));

const base = { strict: true, noEmit: true, module: 'esnext', moduleResolution: 'bundler', types: [] };
const lateFiles = {
	'a.ts': 'export function a() { using x = null as any; return x; }\nexport async function* gen() { yield 1; }\n',
	'b.ts': 'export function b() { using y = null as any; return y; }\nexport const bad: string = 1;\n',
	'c.ts': 'export function c() { using z = null as any; return z; }\n',
	'd.ts': 'export function d() { using w = null as any; return w; }\n',
};
/** name → { compilerOptions, files, codes: what stock reports (the witness can only pass if stock finds it) } */
const projects = {
	noLib: { compilerOptions: { ...base, noLib: true }, files: { 'a.ts': 'export const x: string[] = [];\n' }, codes: 'TS2318 ×10' },
	noLibNoEmitOnError: { compilerOptions: { ...base, noEmit: false, noEmitOnError: true, outDir: 'out', noLib: true }, files: { 'a.ts': 'export const x: string[] = [];\n' }, codes: 'TS2318 ×10' },
	olderLib: { compilerOptions: { ...base, target: 'es2017', lib: ['es2017'] }, files: lateFiles, codes: 'TS2318 ×2, TS2322 ×1' },
	option: { compilerOptions: { ...base, isolatedDeclarations: true }, files: { 'a.ts': 'export const x = 1;\n' }, codes: 'TS5069 ×1' },
	places: { compilerOptions: { ...base, isolatedDeclarations: true }, files: { 'a.ts': '/// <reference path="./gone.d.ts" />\nexport const a: string = 1;\n', 'b.ts': 'export const b = ;\nexport const c: string = 1;\n', 'c.ts': 'export const d = 1;\n' }, codes: 'TS1109 ×1' },
	library: { compilerOptions: { ...base, lib: ['es5'] }, files: { 'a.ts': 'interface Function { mark: number }\ninterface CallableFunction { mark: string }\n' }, codes: 'TS2430 ×1' },
	clean: { compilerOptions: { ...base, target: 'esnext', lib: ['esnext'] }, files: { 'a.ts': lateFiles['a.ts'] }, codes: '' },
};
const modes = [
	['-p', '.'],
	['-p', '.', '--incremental', '--tsBuildInfoFile', 'x.tsbuildinfo'],
	['-p', '.', '--incremental', '--tsBuildInfoFile', 'x.tsbuildinfo'], // nothing changed
	['-b', '.'],
];

const countCodes = text => {
	const counts = new Map();
	for (const [code] of text.matchAll(/TS\d+/g)) counts.set(code, (counts.get(code) ?? 0) + 1);
	return [...counts].map(([code, n]) => `${code} ×${n}`).join(', ');
};
// Each side has its own libraries: another folder, other lines.
const clean = text => text.split('\n').filter(l => l && !l.includes('TNB ACTIVE')).join('\n').replace(/^\S*\/(lib\.[\w.]+\.d\.ts)\(\d+,\d+\)/gm, '$1');

let failures = 0;
function check(label, got, want) {
	if (got === want) {
		console.log(`ok ${label}`);
		return;
	}
	console.error(`FAIL: ${label}\n  stock: ${want.replaceAll('\n', '\n         ')}\n  tnb:   ${got.replaceAll('\n', '\n         ')}`);
	failures++;
}

/** The first report of `tsc --watch`, up to its summary line. */
function firstWatchReport(lib, cwd) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [path.join(lib, 'tsc.js'), '-p', '.', '--watch', '--pretty', 'false'], { cwd, stdio: ['ignore', 'pipe', 'inherit'] });
		let text = '';
		const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`tsc --watch: no report in 60 s\n${text}`)); }, 60_000);
		child.stdout.on('data', chunk => {
			text += chunk;
			if (!text.includes('Watching for file changes.')) return;
			clearTimeout(timer);
			child.kill('SIGKILL');
			resolve(clean(text).replace(/^.*(Starting compilation|Found \d+ error)/gm, '$1'));
		});
	});
}

for (const [name, { compilerOptions, files, codes }] of Object.entries(projects)) {
	const results = {};
	for (const [side, lib] of [['stock', stockLib], ['tnb', forkLib]]) {
		const cwd = path.join(dir, side, name);
		fs.mkdirSync(cwd, { recursive: true });
		for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(cwd, f), text);
		const configFile = path.join(cwd, 'tsconfig.json');
		fs.writeFileSync(configFile, JSON.stringify({ compilerOptions, files: Object.keys(files) }));
		const out = results[side] = [];
		for (const args of modes) {
			const r = spawnSync(process.execPath, [path.join(lib, 'tsc.js'), ...args, '--pretty', 'false'], { cwd, encoding: 'utf8' });
			const emitted = fs.existsSync(path.join(cwd, 'out')) ? '\nwrote out/' : '';
			out.push([args.join(' '), `${clean(r.stdout + r.stderr)}\nexit ${r.status}${emitted}`]);
		}
		out.push(['--watch', await firstWatchReport(lib, cwd)]);
		const api = spawnSync(process.execPath, [self, '--api', path.join(lib, 'typescript.js'), configFile], { encoding: 'utf8' });
		if (api.status !== 0) {
			console.error(`FAIL: ${name}: ${side} API process: ${api.stderr}`);
			process.exit(1);
		}
		const answers = JSON.parse(api.stdout.split('\n').filter(l => l.startsWith('{')).at(-1));
		for (const [question, texts] of Object.entries(answers)) out.push([`API ${question}`, texts.join('\n')]);
	}
	const found = countCodes(results.stock[0][1]);
	if (found !== codes) {
		console.error(`FAIL: ${name}: stock reports ${found}, the fixture is made for ${codes}`);
		failures++;
	}
	results.stock.forEach(([label, want], i) => check(`${name}: ${label}`, results.tnb[i][1], want));
}

fs.rmSync(dir, { recursive: true, force: true });
if (failures) process.exit(1);
console.log(`PASS: errors without a file match stock in ${Object.keys(projects).length} projects`);
