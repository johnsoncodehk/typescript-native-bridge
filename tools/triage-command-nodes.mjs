#!/usr/bin/env node
/**
 * `tsc` loads lib/_tsc.js, where a node, symbol, type or signature has none of
 * the members that the services add to it (`node.getStart()`, `node.getText()`,
 * `symbol.name`). Code that reads one of them is right in an editor and in
 * every tool that loads typescript.js, and in the command it ends with a
 * TypeError in the middle of the errors (#244), or takes the `undefined` for an
 * answer: `--explainFiles` left out the package of each import (#242).
 *
 * A table of errors of every kind runs through `tsc -p` and `tsc -b` with a trap
 * on each of these members, whose names come from typescript.js: a read is a
 * failure even where the output does not show it. The output, the exit code and
 * the lines of --explainFiles are compared with stock. An unused name counts by
 * its line, because TypeScript 7 marks the name alone and often says it with
 * another code.
 *
 * Usage: STOCK_TSSERVER_PATH=<typescript@6 lib/tsserver.js> node tools/triage-command-nodes.mjs
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const stockLib = path.dirname(process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js');
const tnbLib = path.resolve(import.meta.dirname, '../lib');

const compilerOptions = {
	strict: true, target: 'es2022', module: 'nodenext', jsx: 'preserve', lib: ['es2022', 'dom'], types: [], allowJs: true, checkJs: true, declaration: true, outDir: 'out', rootDir: '.',
	noUnusedLocals: true, noUnusedParameters: true, noImplicitReturns: true, noImplicitOverride: true, exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true,
	noPropertyAccessFromIndexSignature: true, allowUnreachableCode: false, allowUnusedLabels: false, noFallthroughCasesInSwitch: true, noUncheckedSideEffectImports: true,
};
const files = {
	'package.json': '{ "name": "table", "type": "module" }',
	'tsconfig.json': JSON.stringify({ compilerOptions, include: ['src'] }),
	'node_modules/plain/package.json': '{ "name": "plain", "version": "1.2.3", "types": "index.d.ts" }',
	'node_modules/plain/index.d.ts': 'declare const p: number;\nexport default p;\n',
	'node_modules/untyped/package.json': '{ "name": "untyped", "version": "1.0.0", "main": "i.js" }',
	'node_modules/untyped/i.js': 'exports.a = 1;\n',
	'src/m.ts': `export default 1;
export interface Foo { a: number; b?: string; c: { d: { e: 1 } } }
export const other = 1;
export class Base { protected x = 1; m(a: number): void {} static s = 1; get g() { return 1 } }
`,
	'src/assign.ts': `import { Base, type Foo } from "./m.js";
export const foo: Foo = { a: "x", b: undefined, c: { d: { e: 2 } }, extra: 1 };
export const g: (x: Foo) => { d: () => Promise<Foo> } = (x: { a: string }) => ({ d: async () => ({ a: 1, c: { d: { e: 3 } } }) });
export class D extends Base { m(a: string): string { return a } override nope = 1; x = 2; g = 3; }
export const o = { a: 1, a: 2, "b-c": 1 }; o.b; o["zz"]; o.toStrin();
declare function over(a: string): 1; declare function over(a: number, b: { x: 1 }): 2; over(true); over(1, { x: 2 }); over();
export class Impl implements Foo, Base {}
export abstract class Ab { abstract q(): void }
new Ab();
let dup = 1; let dup = 2;
interface Dd { a: 1 } interface Dd { a: 2 }
export function sw(x: "a" | "b"): number { switch (x) { case "a": x = "c"; case "b": return 1; } }
export function im(x: boolean) { if (x) return 1; }
export function un() { return 1; const y = 2; }
export type Cyc = Cyc;
export const aw = await notthere;
import("./nope.js");
import x = require("plain"); export { x };
export const wide: { [k: string]: number } = {}; wide.foo;
// @ts-expect-error
export const fine = 1;
`,
	'src/declarations.ts': `const hidden = Symbol();
class Priv { private a = 1 }
export const inst = { [hidden]: 1, p: new (class { private x = 1; protected y = 2 })() };
export default { Priv };
export class Ex extends (class { private zz = 1 }) {}
declare global { interface Array<T> { mine: Nope } }
declare module "plain" { export const added: Wrong }
declare module "./m.js" { interface Foo { a: string } }
`,
	'src/global.d.ts': `declare const G: Undefined1;
declare module "ambient" { import p from "plain"; export const z: Undefined3 }
declare namespace JSX { interface Element { e: 1 } interface IntrinsicElements { div: { id?: string } } interface ElementChildrenAttribute { children: {} } }
`,
	'src/unicode.ts': '/// <reference types="gonetypes" />\nexport {};\nconst \u{1d4b3}: string = 5; /* \u{1f600} */ const é = "\u{1f600}" + missing;\n',
	'src/unused.ts': `import def, { type Foo, other } from "./m.js";
import * as all from "./m.js";
export function f(x: { one: number; list: [number]; deep: { a: { b: number } } }, { p }: { p: number }, [q]: number[], unused: string) {
	const { one } = x;
	const /* before */ { one: renamed } = x;
	const { one: first, list } = x;
	const { one: kept, ...rest } = x; void rest;
	const [element] = x.list;
	const [e1, e2] = [1, 2];
	const { one: a } = x, { one: b } = x;
	const { deep: { a: { b: inner } } } = x;
	const { one: d = 1 } = x;
	for (const { one: loop } of [x]) {}
	for (const v of [x]) {}
	try { } catch ({ message }) { }
	function local() {}
	class K { private z = 1; #h = 2; private m() {} constructor(private pp: number) {} }
	type T1 = 1;
	interface I1 {}
	label: while (true) { break; }
}
export type G<T, U, V> = V;
export type Inf<X> = X extends (infer Y)[] ? 1 : 2;
`,
	'src/c.cts': 'import p from "plain";\nexport = p;\nexport const q = import.meta.url;\nawait 1;\n',
	'src/jsx.tsx': `declare const Comp: (p: { a: number; children?: string }) => JSX.Element;
export const a = <Comp a="x" b={1}>{1}</Comp>;
export const b = <nope />;
export const c = <div>{Comp.zz}</div>;
export const d = <Comp />;
export const e = <Comp {...{ a: "y" }} />;
`,
	'src/js.js': `import { a } from "untyped";
/** @param {number} x @returns {string} */ export function f(x) { return x; }
/** @type {{ a: number }} */ export const o = { a: "x", b: a };
/** @typedef {{ q: Missing }} T */ export let t = /** @type {T} */ (1);
f("a", 1);
/** @param {string} [nope] */ export const g = (y) => { const { unused } = y; };
class Q { constructor() { this.a = 1; } m() { this.a = "x"; this.zz; } }
module.exports = 1; exports.foo = 2;
`,
};

// The members that only the services add, by the constructor that makes the object.
const services = createRequire(import.meta.url)(path.join(tnbLib, 'typescript.js')).objectAllocator;
const members = Object.fromEntries(Object.keys(services).map(name => {
	const names = new Set();
	for (let proto = services[name]().prototype; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) Object.getOwnPropertyNames(proto).forEach(member => names.add(member));
	names.delete('constructor');
	return [name, [...names]];
}));
// Loaded before the command: _tsc.js is compiled with this text behind its own allocator.
// A constructor of the command sets some of the members itself. The three functions ask for a member
// before they use it: the nodes of the native side have it, and so has a file whose tree nobody has read.
const TRAP = `
const { Module } = require('node:module'), compile = Module.prototype._compile;
Module.prototype._compile = function (text, file, ...rest) {
	const start = /[\\\\/]_tsc\\.js$/.test(file) ? text.indexOf('\\nvar objectAllocator = {') : -1, end = text.indexOf('\\n};\\n', start) + 4;
	return compile.call(this, start < 0 ? text : text.slice(0, end) + '(' + trap + ')(objectAllocator, ' + JSON.stringify(${JSON.stringify(members)}) + ');\\n' + text.slice(end), file, ...rest);
};
function trap(allocator, members) {
	const report = process.stderr.write.bind(process.stderr), seen = new Set();
	report('TRAP\\n');
	for (const kind in members) {
		const constructor = allocator[kind](), own = new constructor(0, 0, 0), prototype = constructor.prototype;
		for (const name of members[kind]) {
			if (name in own) continue;
			Object.defineProperty(prototype, name, {
				configurable: true,
				get() {
					const reader = new Error().stack.split('\\n').slice(2, 6).map(line => line.trim().replace(/^at (?:Object\\.)?(\\S+) .*$/, '$1'));
					const read = 'reads ' + name + ' in ' + reader.join(' < ');
					if (this !== prototype && !['forEachChild', 'getPositionOfLineAndCharacter', 'installLazyLineHelpers'].includes(reader[0]) && !seen.has(read)) report(read + '\\n');
					seen.add(read);
				},
				set(value) { Object.defineProperty(this, name, { configurable: true, enumerable: true, writable: true, value }); },
			});
		}
	}
}
`;

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-command-nodes-')));
fs.writeFileSync(path.join(root, 'trap.cjs'), TRAP);
function project(name) {
	const dir = path.join(root, name);
	for (const [file, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
		fs.writeFileSync(path.join(dir, file), text);
	}
	return dir;
}
function tsc(lib, args, cwd) {
	return new Promise(resolve => {
		const child = spawn(process.execPath, [...lib === tnbLib ? ['-r', path.join(root, 'trap.cjs')] : [], path.join(lib, 'tsc.js'), ...args], { cwd });
		let stdout = '', stderr = '';
		child.stdout.on('data', data => stdout += data);
		child.stderr.on('data', data => stderr += data);
		child.on('close', status => resolve({ status, stdout: stdout.replaceAll(cwd, ''), errors: stderr.split('\n').filter(line => line && !line.includes('TNB ACTIVE')) }));
	});
}
/** The errors with what belongs to them and, for --explainFiles, the files with their reasons, without the lib files. */
function answer({ status, stdout }) {
	const entries = new Set();
	for (const entry of stdout.replace(/\x1b\[\d+m/g, '').split(/\n(?!\s|\d+ |$)/)) {
		const unused = /^(\S+?)[(:](\d+).* TS(6133|6192|6196|6198|6199): /.exec(entry);
		if (unused) entries.add(`${unused[1]}:${unused[2]} unused`);
		else if (entry && !/^\S*[\\/]lib\.[\w.]+\.d\.ts\n|^Found \d+ errors|^Errors  Files/.test(entry)) entries.add(entry.trimEnd());
	}
	return { status, entries: [...entries].sort() };
}

const RUNS = [
	['-p', '.', '--noEmit', '--pretty', '--explainFiles'],
	['-p', '.', '--pretty', 'false', '--incremental'],
	['-b', '.', '--pretty', 'false'],
];
let failed = 0;
const results = await Promise.all(RUNS.map(async (args, i) => [args, ...await Promise.all([tnbLib, stockLib].map((lib, side) => tsc(lib, args, project(`${i}-${side}`))))]));
for (const [args, tnb, stock] of results) {
	const [ours, theirs] = [answer(tnb), answer(stock)];
	const problems = [
		...tnb.errors.shift() === 'TRAP' ? [] : ['the trap is not in _tsc.js'],
		...tnb.errors,
		...ours.status === theirs.status ? [] : [`exit code ${ours.status}, stock ${theirs.status}`],
		...theirs.entries.length > 80 ? [] : [`stock has only ${theirs.entries.length} entries`],
		...theirs.entries.filter(entry => !ours.entries.includes(entry)).map(entry => `- ${entry}`),
		...ours.entries.filter(entry => !theirs.entries.includes(entry)).map(entry => `+ ${entry}`),
	];
	if (problems.length) failed++;
	console.log(`${problems.length ? 'FAIL' : 'ok'} tsc ${args.join(' ')}: ${theirs.entries.length} entries${problems.map(problem => '\n  ' + problem.replaceAll('\n', '\n    ')).join('')}`);
}
fs.rmSync(root, { recursive: true, force: true });
console.log(failed ? 'VERDICT: FAIL' : 'VERDICT: PASS');
process.exit(failed ? 1 : 0);
