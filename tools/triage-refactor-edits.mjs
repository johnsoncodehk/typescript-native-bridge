#!/usr/bin/env node
/**
 * Witness: every refactoring and every quick fix, at every statement, name and
 * expression of a small program, is offered where stock offers it and makes the
 * same edits. "Move to file" of a class, function, interface, enum or type used
 * to leave the file it moved from without an import and the other files with an
 * import from the old place, and "Extract" offered scopes stock does not.
 *
 * `written.ts` has the fixes that write a type out of a file that it does not
 * import: they add the import and use the name. They used to write
 * `import("./m1").T1`.
 *
 * Usage: STOCK_TSSERVER_PATH=... node tools/triage-refactor-edits.mjs
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const FILES = {
	'tsconfig.json': '{"compilerOptions":{"strict":true,"module":"esnext","moduleResolution":"bundler","target":"es2022","lib":["es2015"],"types":[],"noUnusedLocals":true,"paths":{"@far/*":["./aliased/*"]}},"include":["*.ts"]}',
	'package.json': '{"name":"me","dependencies":{"pkg":"1.0.0"},"imports":{"#hidden":"./internal/hidden.ts"}}',
	'm1.ts': `export function make1(a: number) { return a; }
export interface T1 { a: number }
export default class Def { d = 1; }
export interface T2 { b: T1 }
export interface Far { t: T2; list(x: T1): T2[] }
`,
	'other.ts': 'export const o = 1;\n',
	'user.ts': `import { Moved, helper, type Shape, count, tool, type Id, Level } from './main';
export const u = new Moved(); helper(1, 2); count; let s: Shape; tool.k; let i: Id = Level.A;
`,
	'main.ts': `import Def, { make1, type T1 } from './m1';
import * as all from './m1';
export class Moved { x = make1(1); constructor(private y = 2) {} get z() { return this.y; } }
export function helper(a: number, b: number) { const t = a + b; return t * 2; }
export interface Shape { a: T1; b: string }
export interface Shape { c: Level }
export const count = helper(1, 2);
export function tool() { return tool.k; }
export namespace tool { export const k = 1; }
export type Id = Level | Moved;
export enum Level { A, B = count }
type Local = { p: number } | undefined;
enum Color { Red, Green }
function localFn(c: Color, l: Local) { return c === Color.Red ? l : undefined; }
const arrow = (n: number) => n + count;
namespace NS { export const q = 1; }
export const stay = [new Moved(), localFn(Color.Green, undefined), arrow(1), all.make1(2), new Def(), NS.q, tool()];
class Impl implements Shape {}
class ImplFar implements all.Far {}
export default helper;
`,
	'kinds.ts': `export interface Gen<T> { g: T }
export namespace Space { export interface In { i: 1 } }
export enum Kind { One }
export const value = { v: 1 };
export interface Taken { t: 1 }
`,
	'equals.ts': 'interface Whole { w: 1 }\nnamespace Whole { export interface Part { p: 1 } }\ndeclare const Whole: Whole;\nexport = Whole;\n',
	'ambient.d.ts': 'declare module "ambient" { export interface Amb { a: 1 } }\n',
	'node_modules/pkg/package.json': '{"name":"pkg","version":"1.0.0","types":"index.d.ts"}',
	'node_modules/pkg/index.d.ts': 'export { InPackage } from "./inner";\n',
	'node_modules/pkg/inner.d.ts': 'export interface InPackage { k: 1 }\n',
	'aliased/one.ts': 'export interface ByAlias { a: 1 }\n',
	'internal/hidden.ts': 'export interface Hidden { h: 1 }\n',
	'contract.ts': `import type Def from './m1';
import type { T1, T2 } from './m1';
import type { Gen, Kind, Space, Taken, value } from './kinds';
import type { Amb } from 'ambient';
import type { InPackage } from 'pkg';
import type { Part } from './equals';
import type { ByAlias } from '@far/one';
import type { Hidden } from '#hidden';
export interface Contract {
	one: T1;
	either: T1 | T2 | undefined;
	method(x: T1, y: T2[]): Gen<T1>;
	generic<U extends T1 = T1>(u: U): Promise<U>;
	guard(x: unknown): x is T1;
	def: Def;
	within: Space.In;
	kind: Kind.One;
	query: typeof value;
	ambient: Amb;
	inPackage: InPackage;
	part: Part;
	byAlias: ByAlias;
	hidden: Hidden;
	taken: Taken;
}
export declare const all: Contract;
export abstract class Base { abstract get left(): T1; abstract run(x: Gen<T1>): T2; }
`,
	'written.ts': `import { all, Base, type Contract } from './contract';
interface Taken { mine: 1 }
export class Implements implements Contract {}
export class Extends extends Base {}
export class Adds { m(t: Taken) { this.field = all.one; this.call(all.def, all.within, all.ambient); return all.method(1); } }
function infers(p, q) { return [p, q]; }
infers(all.either, all.part);
function few() {}
few(all.one, all.kind);
export const literal: Contract = {};
`,
};

if (process.argv[2] === '--child') child(process.argv[3], process.argv[4]);
else main();

function child(tsPath, dir) {
	const ts = createRequire(import.meta.url)(tsPath);
	const config = ts.getParsedCommandLineOfConfigFile(path.join(dir, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} });
	const service = ts.createLanguageService({
		...ts.sys,
		useCaseSensitiveFileNames: () => true,
		getCurrentDirectory: () => dir,
		getCompilationSettings: () => config.options,
		getScriptFileNames: () => config.fileNames,
		getScriptVersion: () => '1',
		getScriptSnapshot: f => ts.sys.fileExists(f) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(f)) : undefined,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
	});
	const format = ts.getDefaultFormatCodeSettings('\n');
	const preferences = { includeCompletionsForModuleExports: true, allowTextChangesInNewFiles: true };
	const result = {};
	const record = (key, get) => {
		let value;
		try { value = get() ?? 'nothing'; }
		catch (e) { value = `throws ${e.message.split('\n')[0]}`; }
		result[key] = value.replaceAll(dir, '<dir>');
	};
	const show = changes => changes.map(c => `${path.basename(c.fileName)}: ${c.textChanges.map(t => `${t.span.start}+${t.span.length} ${JSON.stringify(t.newText)}`).join(', ')}`).join('\n        ');

	for (const name of ['main.ts', 'written.ts']) {
		const file = path.join(dir, name), text = FILES[name];
		const places = [];
		const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, /*setParentNodes*/ true);
		for (const s of sf.statements) places.push(['statement', s.getStart(sf), s.end]);
		const visit = node => {
			if (ts.isIdentifier(node)) places.push(['name', node.getStart(sf), node.getStart(sf)]);
			if (ts.isBinaryExpression(node) || ts.isNewExpression(node) || ts.isTypeLiteralNode(node)) places.push(['expression', node.getStart(sf), node.end]);
			ts.forEachChild(node, visit);
		};
		visit(sf);
		for (const [what, pos, end] of places) {
			const range = { pos, end };
			const place = `${name} ${what} ${pos} \`${text.slice(pos, end === pos ? pos + 12 : end).split('\n')[0].slice(0, 40)}\``;
			let offered = [];
			record(`${place}: offers`, () => {
				offered = service.getApplicableRefactors(file, range, preferences, 'invoked', /*kind*/ undefined, /*includeInteractiveActions*/ true)
					.flatMap(r => r.actions.map(a => [r.name, a]));
				return offered.map(([r, a]) => `${r}/${a.name}`).join(', ');
			});
			for (const [refactor, action] of offered) {
				const target = refactor === 'Move to file' ? { targetFile: path.join(dir, 'other.ts') } : undefined;
				record(`${place}: ${refactor}/${action.name}`, () => {
					const edits = service.getEditsForRefactor(file, format, range, refactor, action.name, preferences, target);
					return edits && show(edits.edits);
				});
			}
		}
		const diagnostics = [...service.getSemanticDiagnostics(file), ...service.getSuggestionDiagnostics(file)];
		for (const d of diagnostics) {
			record(`${name} fixes of TS${d.code} at ${d.start} \`${text.slice(d.start, d.start + 12).split('\n')[0]}\``, () => service.getCodeFixesAtPosition(file, d.start, d.start + d.length, [d.code], format, preferences)
				.map(f => `${f.fixName} "${f.description}" ${show(f.changes)}`).join('\n        '));
		}
	}
	fs.writeFileSync(1, JSON.stringify(result));
	process.exit(0);
}

function main() {
	const stockTsserver = process.env.STOCK_TSSERVER_PATH;
	if (!stockTsserver) throw new Error('STOCK_TSSERVER_PATH is required');
	const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-refactor-edits-')));
	const ask = tsPath => {
		const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', tsPath, dir], { encoding: 'utf8', maxBuffer: 1 << 28 });
		if (run.status !== 0) throw new Error(`${tsPath}: exit ${run.status}\n${run.stderr}`);
		return JSON.parse(run.stdout);
	};
	let stock, tnb;
	try {
		for (const [f, text] of Object.entries(FILES)) {
			fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
			fs.writeFileSync(path.join(dir, f), text);
		}
		stock = ask(path.join(path.dirname(stockTsserver), 'typescript.js'));
		tnb = ask(path.join(repoRoot, 'lib', 'typescript.js'));
	}
	finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}

	const keys = new Set([...Object.keys(stock), ...Object.keys(tnb)]);
	let failures = 0;
	for (const key of keys) {
		if (stock[key] === tnb[key]) continue;
		failures++;
		console.log(`DIFF  ${key}\n  stock ${stock[key]}\n  tnb   ${tnb[key]}`);
	}
	console.log(`triage-refactor-edits: ${keys.size} answers, ${failures} failures`);
	console.log(failures ? 'VERDICT: FAIL' : 'VERDICT: PASS');
	process.exit(failures ? 1 : 0);
}
