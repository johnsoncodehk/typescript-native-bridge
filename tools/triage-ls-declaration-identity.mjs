#!/usr/bin/env node
/**
 * A symbol's declarations live in the SourceFiles the program hands out,
 * whatever the host. getSourceFile parses every non-lib file on the host side
 * (typescript-estree converts that AST), so the checker's declarations must be
 * remapped onto it; the remap ran only for a program with overlays or a
 * tsserver projectService. Under a plain createLanguageService host or a
 * createProgram, `symbol.declarations[0].getSourceFile()` was the tsgo
 * RemoteSourceFile while `program.getSourceFile(file)` was the host's, and
 * find-all-references' SourceFile identity checks failed:
 * getImplementationAtPosition / getReferencesAtPosition answered undefined for
 * interfaces, enums, consts and namespaces where stock and tsserver answer.
 *
 * Checked against stock, per identifier of a two-file fixture:
 *   - references and implementations through a plain language-service host,
 *     locations in the fixture's files (default libs aside: outside tsserver
 *     the bridge leaves them out of the program's file walk);
 *   - createProgram: every declaration of the symbol at a declaration name is
 *     in the SourceFile getSourceFile returns for its file.
 * Known divergences are pinned below; one that starts matching stock fails as
 * stale.
 *
 * Stock side: STOCK_TYPESCRIPT_PATH, else derived from STOCK_TSSERVER_PATH
 * (CI), else /tmp/stock-ts-p3/package/lib/typescript.js.
 * Usage: node tools/triage-ls-declaration-identity.mjs
 */
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const require2 = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '..');
const tsb = require2(path.join(repoRoot, 'lib', 'typescript.js'));
const stockTsPath = process.env.STOCK_TYPESCRIPT_PATH
	?? (process.env.STOCK_TSSERVER_PATH ? path.join(path.dirname(process.env.STOCK_TSSERVER_PATH), 'typescript.js') : undefined)
	?? '/tmp/stock-ts-p3/package/lib/typescript.js';
const tss = require2(stockTsPath);

// Stock answers implementations and references at the `constructor` keyword
// (the class); the bridge's getSymbolAtLocation there answers none.
const KNOWN = new Set(['impl main.ts:3:constructor', 'refs main.ts:3:constructor']);

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-ls-decl-identity-')));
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
		'export const total = E.A + NS.v + anon.area() + cls.name.length;',
		'',
	].join('\n'),
	'other.ts': [
		"import { Shape, Base, E, NS, useShape } from './main';",
		'export class Tri extends Base implements Shape { area() { return 2; } name = "t"; run(_x: number) {} }',
		'export const n: number = useShape(new Tri()) + E.B + NS.v;',
		'',
	].join('\n'),
};
for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, module: 'esnext', moduleResolution: 'bundler', target: 'es2022', types: [] } }));
const fileNames = Object.keys(files).map(n => path.join(dir, n));

function run(ts) {
	const parsed = ts.getParsedCommandLineOfConfigFile(path.join(dir, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
	const host = {
		getCompilationSettings: () => parsed.options,
		getScriptFileNames: () => parsed.fileNames,
		getScriptVersion: () => '1',
		getScriptSnapshot: f => fs.existsSync(f) ? ts.ScriptSnapshot.fromString(fs.readFileSync(f, 'utf8')) : undefined,
		getCurrentDirectory: () => dir,
		getDefaultLibFileName: o => ts.getDefaultLibFilePath(o),
		fileExists: ts.sys.fileExists, readFile: ts.sys.readFile, readDirectory: ts.sys.readDirectory,
		directoryExists: ts.sys.directoryExists, getDirectories: ts.sys.getDirectories,
	};
	const ls = ts.createLanguageService(host);
	const inFixture = locs => locs === undefined ? 'undefined'
		: locs.filter(l => path.dirname(l.fileName) === dir).map(l => `${path.basename(l.fileName)}@${l.textSpan.start}+${l.textSpan.length}`).sort().join(' ');
	const out = {};
	for (const fileName of fileNames) {
		const text = fs.readFileSync(fileName, 'utf8');
		for (const m of text.matchAll(/[A-Za-z_$][\w$]*/g)) {
			const key = `${path.basename(fileName)}:${text.slice(0, m.index).split('\n').length}:${m[0]}`;
			out[`impl ${key}`] ??= inFixture(ls.getImplementationAtPosition(fileName, m.index));
			out[`refs ${key}`] ??= inFixture(ls.getReferencesAtPosition(fileName, m.index));
		}
	}
	// createProgram: declarations at each declaration name sit in getSourceFile's object.
	const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options, host: ts.createCompilerHost(parsed.options) });
	const checker = program.getTypeChecker();
	const sf = program.getSourceFile(fileNames[0]);
	const visit = node => {
		if (node.name && ts.isIdentifier(node.name) && (ts.isDeclarationStatement?.(node) || ts.isClassLike(node) || ts.isVariableDeclaration(node))) {
			const decls = checker.getSymbolAtLocation(node.name)?.declarations ?? [];
			out[`program ${node.name.text}`] = decls.map(d => d.getSourceFile() === program.getSourceFile(d.getSourceFile().fileName)).join(',');
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	return out;
}

const tnb = run(tsb), stock = run(tss);
const failures = [];
for (const key of Object.keys(stock)) {
	const same = tnb[key] === stock[key];
	if (KNOWN.has(key)) {
		if (same) failures.push(`${key}: pinned divergence now matches stock (stale pin)`);
	}
	else if (!same) failures.push(`${key}\n    tnb:   ${tnb[key]}\n    stock: ${stock[key]}`);
}
fs.rmSync(dir, { recursive: true, force: true });
if (failures.length) {
	console.log(`FAIL: ${failures.length} of ${Object.keys(stock).length} answers diverge from stock\n  ${failures.join('\n  ')}`);
	process.exit(1);
}
console.log(`ok declarations live in the program's SourceFiles under a plain language service and createProgram: ${Object.keys(stock).length} answers stock-identical (${KNOWN.size} pinned)`);
process.exit(0);
