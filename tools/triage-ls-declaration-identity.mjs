#!/usr/bin/env node
/**
 * References and implementations through the TypeScript API outside
 * tsserver — a plain createLanguageService host and createProgram — answer
 * the locations stock answers.
 *
 * Three bridge causes made them undefined or incomplete:
 *   1. the remap of a symbol's declarations onto the program's host-parsed
 *      SourceFiles ran only for a program with overlays or a tsserver
 *      projectService, so declarations stayed in tsgo RemoteSourceFiles and
 *      find-all-references' SourceFile identity checks failed;
 *   2. outside tsserver the light SourceFile stubs getSourceFiles() serves
 *      did not delegate their AST, so the search saw no imports or
 *      statements in the other files of the program;
 *   3. a snapshot's wire symbols are shared by every program over it and the
 *      remap writes their declarations in place, but each program parsed its
 *      own host SourceFiles: a second program over an unchanged snapshot (a
 *      createProgram after a language service, a language service rebuilt
 *      for a version bump that changed no text) read declarations in the
 *      first program's SourceFiles.
 *
 * Per identifier of a two-file fixture, as sets of file + span (display
 * details are not compared), against stock in the same steps:
 *   - order `ls-first`: language-service sweep, then a createProgram over the
 *     same config (every declaration of the symbol at each declaration name
 *     lies in the SourceFile getSourceFile returns for its file), then the
 *     language-service sweep again;
 *   - order `program-first`: the createProgram check, the sweep, the
 *     createProgram check again;
 *   - then a version bump that changes no text, and the sweep again.
 * Each order runs in a fresh process: the bridge's state is per process.
 * Default-library locations are compared as a count per library file: the
 * bridge ships tsgo's library files, whose text differs from stock's, so
 * their offsets do not match (outside tsserver the bridge used to leave the
 * default libraries out of getSourceFiles(), and these were missing).
 *
 * Stock side: STOCK_TYPESCRIPT_PATH, else derived from STOCK_TSSERVER_PATH
 * (CI), else /tmp/stock-ts-p3/package/lib/typescript.js.
 * Usage: node tools/triage-ls-declaration-identity.mjs
 */
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const require2 = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '..');
const tnbPath = path.join(repoRoot, 'lib', 'typescript.js');
const stockTsPath = process.env.STOCK_TYPESCRIPT_PATH
	?? (process.env.STOCK_TSSERVER_PATH ? path.join(path.dirname(process.env.STOCK_TSSERVER_PATH), 'typescript.js') : undefined)
	?? '/tmp/stock-ts-p3/package/lib/typescript.js';

const files = {
	'main.ts': [
		'export interface Shape { area(): number; readonly name: string }',
		'export abstract class Base { abstract run(x: number): void; walk() {} }',
		'class Circle implements Shape { constructor(public r: number) {} area() { return 3 * this.r; } get name() { return "c"; } }',
		'class Sq extends Base implements Shape { area() { return 1; } name = "sq"; run(x: number) {} }',
		'const anon: Shape = { area: () => 2, name: "anon" };',
		'export function useShape(s: Shape) { return s.area() + s.name; }',
		'declare const b: Base; b.run(1);',
		'export enum E { A, B }',
		'export namespace NS { export const v = 1; }',
		'const cls = class Local implements Shape { area() { return 0; } name = "l"; };',
		'export const total = E.A + NS.v + anon.area() + cls.name.length + new Circle(1).r;',
		'',
	].join('\n'),
	'other.ts': [
		"import { Shape, Base, E, NS, useShape } from './main';",
		'export class Tri extends Base implements Shape { area() { return 2; } name = "t"; run(_x: number) {} }',
		'export const n: number = useShape(new Tri()) + E.B + NS.v;',
		'',
	].join('\n'),
};

function collect(tsPath, dir, order) {
	const ts = require2(tsPath);
	const fileNames = Object.keys(files).map(n => path.join(dir, n));
	const parsed = ts.getParsedCommandLineOfConfigFile(path.join(dir, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
	const versions = new Map();
	const host = {
		getCompilationSettings: () => parsed.options,
		getScriptFileNames: () => parsed.fileNames,
		getScriptVersion: f => String(versions.get(f) ?? 1),
		getScriptSnapshot: f => fs.existsSync(f) ? ts.ScriptSnapshot.fromString(fs.readFileSync(f, 'utf8')) : undefined,
		getCurrentDirectory: () => dir,
		getDefaultLibFileName: o => ts.getDefaultLibFilePath(o),
		fileExists: ts.sys.fileExists, readFile: ts.sys.readFile, readDirectory: ts.sys.readDirectory,
		directoryExists: ts.sys.directoryExists, getDirectories: ts.sys.getDirectories,
	};
	const out = {};
	const inFixture = locs => {
		if (locs === undefined) return 'undefined';
		const seen = new Set(), libs = new Map();
		for (const l of locs) {
			const key = `${path.basename(l.fileName)}@${l.textSpan.start}+${l.textSpan.length}`;
			if (seen.has(key)) continue;
			seen.add(key);
			if (path.dirname(l.fileName) !== dir) libs.set(path.basename(l.fileName), (libs.get(path.basename(l.fileName)) ?? 0) + 1);
		}
		return [...[...seen].filter(k => !libs.has(k.slice(0, k.indexOf('@')))), ...[...libs].map(([f, n]) => `${f}x${n}`)].sort().join(' ');
	};
	let ls;
	const sweep = step => {
		ls ??= ts.createLanguageService(host);
		for (const fileName of fileNames) {
			const text = fs.readFileSync(fileName, 'utf8');
			for (const m of text.matchAll(/[A-Za-z_$][\w$]*/g)) {
				const key = `${step} ${path.basename(fileName)}:${text.slice(0, m.index).split('\n').length}:${m[0]}`;
				out[`impl ${key}`] ??= inFixture(ls.getImplementationAtPosition(fileName, m.index));
				out[`refs ${key}`] ??= inFixture(ls.getReferencesAtPosition(fileName, m.index));
			}
		}
	};
	let program;
	const identity = step => {
		program ??= ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options, host: ts.createCompilerHost(parsed.options) });
		const checker = program.getTypeChecker();
		for (const fileName of fileNames) {
			const visit = node => {
				if (node.name && ts.isIdentifier(node.name) && (ts.isDeclarationStatement(node) || ts.isClassLike(node) || ts.isVariableDeclaration(node) || ts.isClassElement(node))) {
					const decls = checker.getSymbolAtLocation(node.name)?.declarations ?? [];
					out[`program ${step} ${path.basename(fileName)}:${node.name.text}`] = decls.map(d => d.getSourceFile() === program.getSourceFile(d.getSourceFile().fileName)).join(',');
				}
				ts.forEachChild(node, visit);
			};
			visit(program.getSourceFile(fileName));
		}
	};
	if (order === 'ls-first') {
		sweep('ls');
		identity('after-ls');
		sweep('ls-after-program');
	}
	else {
		identity('first');
		sweep('ls-after-program');
		identity('after-ls');
	}
	for (const f of fileNames) versions.set(f, 2);
	sweep('ls-same-text-rebuild');
	return out;
}

const [, , mode, tsArg, dirArg, orderArg] = process.argv;
if (mode === '--child') {
	process.stdout.write(JSON.stringify(collect(tsArg, dirArg, orderArg)));
	process.exit(0);
}

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-ls-decl-identity-')));
for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, module: 'esnext', moduleResolution: 'bundler', target: 'es2022', types: [] } }));
const child = (tsPath, order) => JSON.parse(execFileSync(process.execPath, [import.meta.filename, '--child', tsPath, dir, order], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'inherit'] }));
const failures = [];
let compared = 0;
try {
	for (const order of ['ls-first', 'program-first']) {
		const tnb = child(tnbPath, order), stock = child(stockTsPath, order);
		for (const key of Object.keys(stock)) {
			compared++;
			if (tnb[key] !== stock[key]) failures.push(`[${order}] ${key}\n    tnb:   ${tnb[key]}\n    stock: ${stock[key]}`);
		}
	}
}
finally {
	fs.rmSync(dir, { recursive: true, force: true });
}
if (failures.length) {
	console.log(`FAIL: ${failures.length} of ${compared} answers diverge from stock\n  ${failures.join('\n  ')}`);
	process.exit(1);
}
console.log(`ok references and implementations outside tsserver: ${compared} answers stock-identical (language service and createProgram in both orders, same-text rebuild)`);
process.exit(0);
