#!/usr/bin/env node
/**
 * How the errors of an incremental program are asked for: all files in one request, which tsgo checks on
 * several checkers, or one file per request, which one checker answers.
 *
 * `tsc --incremental` asked for one file after the other and took 107 s for vscode where one request takes
 * 68 s. An editor that asks for one file, and a `--watch` without `incremental` after an edit, must not
 * check the whole program.
 *
 * Usage: node tools/triage-incremental-one-pass.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const lib = process.env.TNB_LIB ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../lib');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-incremental-one-pass-')));
const trace = path.join(root, 'trace.log');
const env = { ...process.env, TNB_TRACE_RPC: '1', TNB_TRACE_RPC_FILE: trace };
const FIRST = 'export const a = 1;\n', EDIT = 'export const a = "1";\n';
const write = (name, text) => fs.writeFileSync(path.join(root, name), text);
write('a.ts', FIRST);
write('b.ts', 'import { a } from "./a";\nexport const b: number = a;\n');
write('c.ts', 'export const c: string = 1;\n');
const config = (name, options) => write(name, JSON.stringify({ compilerOptions: { strict: true, noEmit: true, lib: ['es2022'], types: [], ...options }, files: ['b.ts', 'c.ts'] }));
config('incremental.json', { incremental: true, tsBuildInfoFile: 'info' });
config('plain.json', {});

let failures = 0;
function check(name, got, want) {
	const ok = JSON.stringify(got) === JSON.stringify(want);
	if (!ok) failures++;
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${got}${ok ? '' : `\n     want ${want}`}`);
}
/** How often all files and one file were asked for since the last call. */
function requests() {
	const text = fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8') : '';
	fs.rmSync(trace, { force: true });
	const count = method => text.split('\n').filter(line => line.includes(' ENTER ') && line.split(/\s+/).includes(method)).length;
	return `${count('getDiagnosticsBatch')} for all files, ${count('getSemanticDiagnostics')} for one`;
}
const errors = text => [...text.matchAll(/^(\w\.ts)\(\d+,\d+\): error/gm)].map(m => m[1]).sort().join(' ');
const tsc = config => spawnSync(process.execPath, [path.join(lib, 'tsc.js'), '-p', config, '--pretty', 'false'], { cwd: root, encoding: 'utf8', env }).stdout;

const ALL = '1 for all files, 0 for one', NONE = '0 for all files, 0 for one';
for (const [name, text, want, asked] of [['first run', FIRST, 'c.ts', ALL], ['nothing changed', FIRST, 'c.ts', NONE], ['an edit', EDIT, 'b.ts c.ts', ALL], ['taken back', FIRST, 'c.ts', ALL]]) {
	write('a.ts', text);
	const out = tsc('incremental.json');
	check(`tsc --incremental, ${name}`, [errors(out), requests()], [want, asked]);
}

for (const [config, first, second] of [['incremental.json', NONE, ALL], ['plain.json', '0 for all files', '0 for all files']]) {
	write('a.ts', FIRST);
	const watch = spawn(process.execPath, [path.join(lib, 'tsc.js'), '-p', config, '--watch', '--preserveWatchOutput', '--pretty', 'false'], { cwd: root, env });
	let out = '';
	watch.stdout.on('data', data => out += data);
	const found = async want => {
		for (let i = 0; i < 300 && !/Found \d+ error/.test(out); i++) await new Promise(done => setTimeout(done, 100));
		const text = out;
		out = '';
		return [errors(text), requests().slice(0, want.length)];
	};
	check(`tsc --watch, ${config}`, await found(first), ['c.ts', first]);
	write('a.ts', EDIT);
	check(`tsc --watch, ${config}, after an edit`, await found(second), ['b.ts c.ts', second]);
	watch.kill();
	await new Promise(done => watch.once('exit', done));
}

{
	const code = `const ts = require(${JSON.stringify(path.join(lib, 'typescript.js'))}), fs = require('fs');
const config = ts.getParsedCommandLineOfConfigFile('incremental.json', {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
const service = ts.createLanguageService({ getCompilationSettings: () => config.options, getScriptFileNames: () => config.fileNames, getScriptVersion: () => '1',
	getScriptSnapshot: name => fs.existsSync(name) ? ts.ScriptSnapshot.fromString(fs.readFileSync(name, 'utf8')) : undefined, getCurrentDirectory: () => process.cwd(),
	getDefaultLibFileName: ts.getDefaultLibFilePath, fileExists: ts.sys.fileExists, readFile: ts.sys.readFile });
console.log(service.getSemanticDiagnostics(process.cwd() + '/c.ts').length);`;
	const { stdout } = spawnSync(process.execPath, ['-e', code], { cwd: root, encoding: 'utf8', env });
	check('an editor asks for one file', [stdout.trim(), requests()], ['1', '0 for all files, 1 for one']);
}

fs.rmSync(root, { recursive: true, force: true });
console.log(failures ? `FAIL: ${failures}` : 'PASS: the files of an incremental program are asked for in one request, and only then');
process.exit(failures ? 1 : 0);
