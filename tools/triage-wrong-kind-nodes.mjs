#!/usr/bin/env node
/**
 * A checker method that is asked about a node of a kind it is not made for
 * must answer. Stock answers nothing or throws an error that the caller can
 * catch; tsgo panics on it, and a panic ends the process of the editor or of
 * the lint run.
 *
 * Every method below is asked about one node of each kind and parent kind of
 * the fixture. The process must survive, and the method must answer for at
 * least one node: the guard must not turn away the kinds it is made for.
 *
 * Usage: node tools/triage-wrong-kind-nodes.mjs
 * TNB_LIB=<typescript.js> asks another build, such as stock.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(import.meta.dirname, '..');

const files = {
	'a.ts': `import * as ns from './b';
import { box as renamed } from './b';
export { renamed };
export { box } from './b';
declare function dec(...args: any[]): any;
export interface Shape { kind: 'a' | 'b'; size?: number; run(x: string): void; [key: string]: any }
@dec
export class Base { constructor(public p?: number) {} run(this: Base, x = 1, y: string) { return this; } get g() { return 1; } set g(v) {} static { void 0; } }
export class Derived extends Base { override run(x = 1, y: string) { return super.run(x, y); } }
export enum Color { Red, Green = 2 }
export type Fn = (a: ns.Box, b: import('./b').Box) => a is ns.Box;
export type Pick2<T> = { readonly [K in keyof T]?: T[K] extends infer U ? U : never };
export type Text = \`x\${string}\` | [first: 1, ...rest: string[]];
export namespace Inner { export const v = 1; }
export interface Near { runs: 1 }
const shape: Shape = { kind: 'a', size: 1, run(x) { return; } };
export const Late = class extends Base { run() { return this; } };
let one: number, two: number, obj = { one: 1, two: 2, m() { return this; } };
({ one, two } = obj);
[one, two] = [two, one];
for (const key in obj) if (key) { break; } else { continue; }
export const answer = renamed(obj?.one ?? new Derived().run(1, '').g) instanceof Base ? \`a\${one}\` : dec\`b\${two}\`;
export const later = async <T,>(value: T) => { try { await value; } catch (e) { throw e; } switch (one) { case 1: default: } };
label: while (shape.size! > 1) { delete shape.size; }
export default shape satisfies Shape;
`,
	'b.ts': `export interface Box { value: number }
export function box(value: number): Box;
export function box(value: any): Box { return { value }; }
`,
	'c.tsx': `declare namespace JSX { interface Element {} interface IntrinsicElements { div: { id?: string; children?: any } } }
declare const React: any;
const rest = { id: 'a' };
export const view = <div id="a" {...rest}>text{rest.id}<><div id={'b'} /></></div>;
`,
	'd.js': `/** @typedef {{ a: string, b?: number }} Opt */
/**
 * @param {Opt} opt
 * @param {string} [name]
 * @returns {string}
 */
export function use(opt, name = 'x') { return opt.a + name; }
/** @type {function(string): void} */
export const cb = x => {};
module.exports.extra = 1;
`,
};

const methods = {
	getResolvedSignature: (c, n) => c.getResolvedSignature(n),
	getResolvedSignatureForSignatureHelp: (c, n) => c.getResolvedSignatureForSignatureHelp(n, []),
	getContextualTypeForArgumentAtIndex: (c, n) => c.getContextualTypeForArgumentAtIndex(n, 0),
	getCandidateSignaturesForStringLiteralCompletions: (c, n) => c.getCandidateSignaturesForStringLiteralCompletions(n, n)[0],
	getSignatureFromDeclaration: (c, n) => c.getSignatureFromDeclaration(n),
	isValidPropertyAccess: (c, n) => c.isValidPropertyAccess(n, 'one') || c.isValidPropertyAccess(n, 'size') || undefined,
	getExportSpecifierLocalTargetSymbol: (c, n) => c.getExportSpecifierLocalTargetSymbol(n),
	getSuggestedSymbolForNonexistentProperty: (c, n, q) => c.getSuggestedSymbolForNonexistentProperty(n, q.near),
	getSuggestedSymbolForNonexistentModule: (c, n, q) => c.getSuggestedSymbolForNonexistentModule(n, q.module),
	getConstantValue: (c, n) => c.getConstantValue(n),
	requiresAddingImplicitUndefined: (c, n) => c.requiresAddingImplicitUndefined(n) || undefined,
	getMemberOverrideModifierStatus: (c, n, q) => c.getMemberOverrideModifierStatus(n, q.member, q.member.symbol) || undefined,
	getPropertySymbolOfDestructuringAssignment: (c, n) => c.getPropertySymbolOfDestructuringAssignment(n),
	getTypeFromTypeNode: (c, n) => c.getTypeFromTypeNode(n),
	getContextualTypeForObjectLiteralElement: (c, n) => c.getContextualTypeForObjectLiteralElement(n),
	getContextualTypeForJsxAttribute: (c, n) => c.getContextualTypeForJsxAttribute(n),
	tryGetThisTypeAt: (c, n) => c.tryGetThisTypeAt(n, true),
};

if (process.argv[2] === '--child') {
	const [, , , dir, ...asked] = process.argv;
	const ts = createRequire(import.meta.url)(process.env.TNB_LIB ?? path.join(repoRoot, 'lib', 'typescript.js'));
	const config = ts.getParsedCommandLineOfConfigFile(path.join(dir, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
	const program = ts.createProgram({ rootNames: config.fileNames, options: config.options });
	const checker = program.getTypeChecker();
	const nodes = new Map();
	for (const name of Object.keys(files)) {
		(function walk(n) {
			const kind = `${ts.SyntaxKind[n.kind]} in ${n.parent ? ts.SyntaxKind[n.parent.kind] : 'nothing'}`;
			if (!nodes.has(kind)) nodes.set(kind, n);
			n.jsDoc?.forEach(walk);
			n.forEachChild(walk);
		})(program.getSourceFile(path.join(dir, name)));
	}
	const statements = program.getSourceFile(path.join(dir, 'a.ts')).statements;
	const named = name => statements.find(s => s.name?.text === name);
	const q = {
		near: checker.getTypeAtLocation(named('Near')),
		module: checker.getSymbolAtLocation(program.getSourceFile(path.join(dir, 'b.ts'))),
		member: named('Base').members.find(ts.isMethodDeclaration),
	};
	for (const method of asked) {
		let answers = 0;
		for (const [kind, n] of nodes) {
			fs.writeSync(1, `${method}|${kind}\n`);
			try {
				if (methods[method](checker, n, q) !== undefined) answers++;
			} catch { /* an error that the caller can catch */ }
		}
		fs.writeSync(1, `${method}|done|${nodes.size}|${answers}\n`);
	}
	process.exit(0);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-wrong-kind-'));
for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
	compilerOptions: { strict: true, noEmit: true, allowJs: true, checkJs: true, noImplicitOverride: true, experimentalDecorators: true, jsx: 'preserve', target: 'esnext', module: 'esnext', moduleResolution: 'bundler', types: [] },
	files: Object.keys(files),
}));
let failed = 0;
for (let asked = Object.keys(methods); asked.length;) {
	const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', dir, ...asked], { encoding: 'utf8', maxBuffer: 1 << 26 });
	const lines = run.stdout.split('\n').filter(l => l.includes('|'));
	for (const line of lines) {
		const [method, done, kinds, answers] = line.split('|');
		if (done !== 'done') continue;
		asked = asked.filter(m => m !== method);
		if (+answers) console.log(`ok   ${method}: ${kinds} kinds, ${answers} with an answer`);
		else {
			failed++;
			console.log(`FAIL ${method}: no answer for any of ${kinds} kinds`);
		}
	}
	if (run.status === 0) break;
	const [method, kind] = lines.pop()?.split('|') ?? [asked[0], 'the start'];
	failed++;
	console.log(`FAIL ${method}: the process ended at ${kind}: ${/^(?:panic|\w*Error): .*/m.exec(run.stderr)?.[0] ?? run.signal ?? run.status}`);
	asked = asked.filter(m => m !== method);
}
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `VERDICT: FAIL (${failed} of ${Object.keys(methods).length} methods)` : 'VERDICT: PASS');
process.exit(failed ? 1 : 0);
