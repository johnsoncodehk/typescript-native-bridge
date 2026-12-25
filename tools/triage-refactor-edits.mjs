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
 * `extracts.ts` extracts code whose parameter needs a type out of a package. It
 * failed when a file of the package adds to the package's own module, as vitest
 * does, and for the namespace of an `export =`; and it wrote a second import of
 * a package that the file imports already. `ref.ts` has every other feature that
 * writes an import, for a type that comes through packages as `Ref` does in Vue:
 * the inner package has it, one that adds to itself exports it, and the project
 * adds to the outer one and to a file of its own.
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
	'package.json': '{"name":"me","dependencies":{"pkg":"1.0.0","adds":"1.0.0","whole":"1.0.0","again":"1.0.0","vue":"1.0.0"},"imports":{"#hidden":"./internal/hidden.ts"}}',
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
	'node_modules/adds/package.json': '{"name":"adds","version":"1.0.0","types":"index.d.ts"}',
	'node_modules/adds/index.d.ts': 'import { Extra } from "./more";\nexport interface Mock { extra: Extra }\nexport declare function fn(): Mock;\nexport interface Unnamed { u: 1 }\nexport declare const given: { unnamed: Unnamed };\n',
	'node_modules/adds/more.d.ts': 'export interface Extra { e: 1 }\ndeclare module "adds" { interface Unnamed { more: 1 } }\n',
	'node_modules/whole/package.json': '{"name":"whole","version":"1.0.0","types":"index.d.ts"}',
	'node_modules/whole/index.d.ts': 'declare namespace whole { interface Piece { p: 1 } function piece(): Piece; }\nexport = whole;\n',
	'node_modules/again/package.json': '{"name":"again","version":"1.0.0","types":"index.d.ts"}',
	'node_modules/again/index.d.ts': 'import { InPackage } from "pkg";\nexport { InPackage } from "pkg";\nexport declare function again(): InPackage;\n',
	'node_modules/vue/package.json': '{"name":"vue","version":"1.0.0","types":"index.d.ts"}',
	'node_modules/vue/index.d.ts': "export * from '@vue/runtime-core';\n",
	'node_modules/@vue/runtime-core/package.json': '{"name":"@vue/runtime-core","version":"1.0.0","types":"index.d.ts"}',
	'node_modules/@vue/runtime-core/index.d.ts': "export { Ref, ref } from '@vue/reactivity';\nexport interface ComponentCustomProperties {}\ndeclare module '@vue/runtime-core' { export interface GlobalComponents {} }\n",
	'node_modules/@vue/reactivity/package.json': '{"name":"@vue/reactivity","version":"1.0.0","types":"index.d.ts"}',
	'node_modules/@vue/reactivity/index.d.ts': 'export interface Ref<T = any, S = T> { get value(): T; set value(_: S) }\nexport declare function ref<T>(value: T): Ref<T>;\n',
	'shims.ts': "export {};\ndeclare module 'vue' { interface ComponentCustomProperties { $x: 1 } }\ndeclare module './local' { interface Opt { more: 1 } }\n",
	'local.ts': 'export interface Local { l: number }\nexport interface Opt { a: 1 }\nexport function makeLocal(): Local { return { l: 1 }; }\n',
	'use.ts': 'export function useThing(...args: unknown[]) {}\n',
	'props.ts': "import type { Ref } from 'vue';\nimport type { Local } from './local';\nexport interface Props { one: Ref<number>; run(x: Ref<string>): Local }\n",
	'globals.d.ts': 'declare const given: typeof import("adds").given;\n',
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
	'extracts.ts': `import { fn } from 'adds';
import { piece } from 'whole';
import { again } from 'again';
export let sink: any;
export function extracts() {
	const mock = fn(), part = piece(), other = again(), unnamed = given.unnamed;
	sink = mock;
	sink = part;
	sink = other;
	sink = unnamed;
}
`,
	'ref.ts': `import { ref } from 'vue';
import type { Props } from './props';
import { makeLocal } from './local';
export function extracted() {
	const a = ref(1), l = makeLocal();
	a.value = l.l;
}
export class Impl implements Props {}
export class Adds { m() { this.call(ref(''), makeLocal()); } }
export const annotated = ref(1);
function inferred() { return ref(makeLocal()); }
export const named: Ref<number> = ref(1), local: Local = makeLocal();
useThing(annotated, makeLocal());
function unannotated(p) { p.value; }
unannotated(ref(1));
`,
	'extracts-new.ts': `export let sink: any;
export function extracts() {
	const { unnamed } = given;
	sink = unnamed;
}
`,
};

if (process.argv[2] === '--child') child(process.argv[3], process.argv[4]);
else main();

function child(tsPath, dir) {
	const ts = createRequire(import.meta.url)(tsPath);
	const config = ts.getParsedCommandLineOfConfigFile(path.join(dir, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} });
	const createService = (options = {}) => ts.createLanguageService({
		...ts.sys,
		useCaseSensitiveFileNames: () => true,
		getCurrentDirectory: () => dir,
		getCompilationSettings: () => ({ ...config.options, ...options }),
		getScriptFileNames: () => config.fileNames,
		getScriptVersion: () => '1',
		getScriptSnapshot: f => ts.sys.fileExists(f) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(f)) : undefined,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
	});
	const service = createService();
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

	for (const name of ['main.ts', 'written.ts', 'extracts.ts', 'extracts-new.ts']) {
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
	// Each is the first question to a new service: the files that an earlier answer has read hide the failure.
	const ref = path.join(dir, 'ref.ts'), at = text => ({ pos: FILES['ref.ts'].indexOf(text), end: FILES['ref.ts'].indexOf(text) + text.length });
	const firstRefactor = (text, refactor, action) => record(`first ${refactor} at \`${text}\``, () => show(createService().getEditsForRefactor(ref, format, at(text), refactor, action, preferences).edits));
	const firstFix = (text, code, options) => record(`first fix of TS${code} at \`${text}\``, () => createService(options).getCodeFixesAtPosition(ref, at(text).pos, at(text).end, [code], format, preferences)
		.map(f => `${f.fixName} "${f.description}" ${show(f.changes)}`).join('\n        '));
	firstRefactor('a.value = l.l;', 'Extract Symbol', 'function_scope_1');
	firstRefactor('inferred', 'Infer function return type', 'Infer function return type');
	firstRefactor('export const named: Ref<number> = ref(1), local: Local = makeLocal();', 'Move to a new file', 'Move to a new file');
	firstFix('useThing', 2304);
	firstFix('Ref<number>', 2304);
	firstFix('Impl', 2420);
	firstFix('call', 2339);
	firstFix('p) {', 7006);
	firstFix('annotated', 9010, { isolatedDeclarations: true, declaration: true });
	const extracts = path.join(dir, 'extracts.ts'), mock = FILES['extracts.ts'].indexOf('sink = mock;');
	record('extracts.ts without imports from `adds`', () => show(service.getEditsForRefactor(extracts, format, { pos: mock, end: mock + 12 }, 'Extract Symbol', 'function_scope_1',
		{ ...preferences, autoImportFileExcludePatterns: ['/**/node_modules/adds'] }).edits));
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
