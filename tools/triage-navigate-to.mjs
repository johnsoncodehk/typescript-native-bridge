#!/usr/bin/env node
/**
 * "Go to symbol" (`LanguageService.getNavigateToItems`), TNB against stock 6.0.3.
 *
 * - The same items in the same order: which declarations there are, how well a name matches and what is left out.
 * - The question reads no syntax tree. It once read those of the whole program: seven seconds and more than 1 GB for the first
 *   question in a large project.
 *
 * Usage: STOCK_TSSERVER_PATH=... node tools/triage-navigate-to.mjs [text of the questions to ask]
 */
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const files = {
	'declarations.ts': `import Unnamed, * as all from './other';
import { Shape, Shape as Form, kept as Kept } from './other';
import old = require('./old');
import type { Library as Lib, library } from 'package';
import { missing as lost } from './nowhere';
export { Shape as Exported, Form };
export * as again from './other';
export * from './other';
/** @deprecated */
export const alpha = 1, beta = function gamma() { const inside = 1; return inside; };
export let late = class Named { static #hidden = 1; };
var ancient: number, { pattern, renamed: other, deep: [first, ...rest] } = {} as any;
using resource = undefined!;
export function over(a: string): void;
export function over(a: number): void;
export function over(a: any) { function nested() {} class Local {} }
export function over2(a: string): void;
export default class Whole<T> {
	private readonly field = () => { const inField = 1; };
	protected static count = 1;
	declare declared: string;
	constructor(public parameter: string, plain: string) { this.assigned = plain; }
	assigned; method(): void; method(a?: number) { const inMethod = 1; }
	static method() {}
	get value() { return 1; }
	set value(x) {}
	['computed']() {} [Symbol.iterator]() {} [all.name]: 1; 'quoted name' = 1; 12 = 1; #secret = 1;
	static { const inBlock = 1; }
}
export abstract class Abstract { abstract abstractMethod(): void; protected abstract get abstractValue(): number; }
export interface Member { (call: string): void; new (made: string): Member; [index: string]: any; signature(): void; property: { inner: { innermost: 1 } }; }
export type Alias<Parameter> = { aliasMember: Parameter } | ((argument: string) => void);
export enum Color { Red, 'Light Green' = 'green', }
declare enum Ambient { One }
export declare const enum Constant { Two }
export namespace Space.Within { export const spaced = 1; namespace Hidden {} }
declare module 'ambient-module' { const ambientMember: string; }
declare module './other' { interface Shape { augmented: 1 } }
declare global { interface Window { ours: 1 } }
over.expando = 1; over['element'] = function () {}; Whole.prototype.added = 1; (over as any).no = 1; let x; x = 1;
declare const list: any, exports: any, module: any; list[0].ofFirst = 1; list['a'].b.ofDeep = list.ofChain = 1; list[x].ofUnknown = 1; list[0] = 1; list[x] = 1; list['ofText'] = 1; exports.notHere = 1; exports.deep.notThere = 1; module.exports.nor = 1; list.empty = void 0;
const objectLiteral = { shorthand: 1, methodOfLiteral() { const inLiteral = 1; }, get accessorOfLiteral() { return 1; }, arrow: () => { function inArrow() {} } };
for (const looped of []) { label: for (let i = 0;;) { break label; } }
try {} catch (caught) { const inCatch = 1; }
over(function named() {}); (class ClassExpression { memberOfExpression() {} });
export const HTMLElementTag = 1, htmlElement = 1, XMLHttpRequest2 = 1, snake_case_name = 1, SCREAMING_CASE = 1, $dollar = 1, a1 = 1, a01 = 1;
const éclair = 1, 名前 = 1, İstanbul = 1;
`,
	'other.ts': `export interface Shape { side: number }
export const kept = 1, Kept = 1, KEPT = 1, keptOther = 1, unKept = 1;
export default function () { const inDefault = 1; }
export const name: unique symbol = Symbol();
export const a1 = 2, a01 = 2;
`,
	'old.ts': `const single = 1;
export = single;
`,
	'view.tsx': `declare namespace JSX { interface IntrinsicElements { div: { title?: string } } interface Element {} }
export const Component = (props: { kept: string }) => <div title="kept">{function inJsx() {}}</div>;
`,
	'plain.js': `/** @typedef {{ typedefMember: string }} Typedef */
/** @callback Callback @param {string} callbackParameter */
/** @type {{ typed: string }} */
const jsConst = /** @type {any} */ ({ cast: function inCast() {} });
exports.exported = 1; exports.exportedFunction = function () { const inExported = 1; }; exports.nothing = void 0; exports['quoted'] = class {};
exports.one = exports.two = jsConst; module.exports.three = () => {}; exports.reference = jsConst;
function Old() { this.field1 = 1; this.method1 = function () {}; this.#no = 1; }
Old.prototype.added = function () { this.late = 1; }; Old.static1 = 1; Old.static2 = function () {};
Old.prototype = { replaced() {} }; Object.defineProperty(Old, 'defined', { value: 1 });
Old[0].ofFirst = 1; Old.static1.ofStatic = 1; Old['static2'] = 1; Old[jsConst] = 1; exports.one.ofExported = 1; exports[0] = 1; this.ofFile = 1; this[0] = 1; module.exports = 1;
class Js { constructor() { this.jsField = 1; this.jsField = 2; } }
`,
	'whole.js': `module.exports = function wholeExport() {};
module.exports = { literalExport: 1 };
`,
	'global.d.ts': `declare function globalFunction(): void;
declare namespace Globals { function inGlobals(): void; }
interface Shape { fromGlobal: 1 }
`,
	'data.json': `{ "dataMember": { "nestedMember": 1 } }`,
	'node_modules/package/package.json': `{ "name": "package", "version": "1.0.0", "types": "index.d.ts" }`,
	'node_modules/package/index.d.ts': `export interface Library { libraryMember: 1 }
export declare const library: Library, kept: 1;
`,
};
const patterns = [
	'', ' ', 'kept', 'Kept', 'KEPT', 'keptO', 'K', 'k', 'e', 'a', 'a1', 'a01', '1', 'shape', 'Shape', 'form', 'lib', 'Lib', 'HTML', 'html', 'HET', 'hET', 'Elem', 'elem', 'lement', 'XHR',
	'snake', 'case', 'CASE', 'sCN', '$', '$d', '_', '#', '#secret', 'secret', 'quoted', 'quoted name', 'name quoted', 'zz kept', 'kept zz', 'li gr', 'green*', '*', '"', 'é', 'été', 'écl', 'éclair', 'ecl',
	'名', '名前', '前', '名 k', 'zz 前', '名k', 'i̇', 'istanbul', 'İ', 'whole.method', 'method.', '.method', '.', 'Whole.', 'added', 'over', 'over2', 'method', 'mEtHoD', 'inner', 'in', 'In', 'iF', 'member', 'typedef',
	'exported', 'exportedFunction', 'nothing', 'field', 'Old', 'static', 'computed', 'iterator', 'value', 'missing', 'lost', 'old', 'all', 'again', 'unnamed', 'ambient', 'global', 'window', 'div',
];

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-navigate-to-'))).replace(/\\/g, '/');
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
for (const [name, text] of Object.entries(files)) {
	fs.mkdirSync(path.dirname(`${dir}/${name}`), { recursive: true });
	fs.writeFileSync(`${dir}/${name}`, text);
}

const require = createRequire(import.meta.url);
function open(tsPath) {
	const ts = require(tsPath);
	const options = { strict: true, noEmit: true, allowJs: true, resolveJsonModule: true, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.Preserve, lib: ['lib.es5.d.ts'], types: [], configFilePath: `${dir}/tsconfig.json` };
	const edited = new Map();
	let checks = Infinity;
	const service = ts.createLanguageService({
		...ts.sys,
		useCaseSensitiveFileNames: () => true,
		getCompilationSettings: () => options,
		getScriptFileNames: () => Object.keys(files).filter(name => !name.startsWith('node_modules')).map(name => `${dir}/${name}`),
		getScriptVersion: file => edited.has(file) ? '1' : '0',
		getScriptSnapshot: file => ts.sys.fileExists(file) ? ts.ScriptSnapshot.fromString(edited.get(file) ?? ts.sys.readFile(file)) : undefined,
		getCurrentDirectory: () => dir,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
		getCancellationToken: () => ({ isCancellationRequested: () => --checks < 0 }),
	});
	return {
		edit: (name, change) => edited.set(`${dir}/${name}`, change(files[name])),
		ask(...args) {
			try {
				return service.getNavigateToItems(...args)
					.map(({ name, kind, kindModifiers, matchKind, isCaseSensitive, fileName, textSpan, containerName, containerKind }) => JSON.stringify([
						name, kind, kindModifiers, matchKind, isCaseSensitive, containerName, containerKind, path.basename(fileName), fileName.startsWith(dir) && textSpan,
					]));
			}
			catch (error) {
				return [`throws ${error.message}`];
			}
		},
		cancelled() {
			checks = 0;
			try { service.getNavigateToItems('e', 1); return 'an answer'; }
			catch (error) { return error instanceof ts.OperationCanceledException ? 'cancelled' : `throws ${error.message}`; }
			finally { checks = Infinity; }
		},
		trees: () => service.getProgram().getSourceFiles().filter(file => Object.hasOwn(file, 'statements')).map(file => path.basename(file.fileName)),
	};
}
const stock = open(path.join(path.dirname(process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js'), 'typescript.js'));
const tnb = open(path.join(import.meta.dirname, '../lib/typescript.js'));

let questions = 0, answers = 0, failed = 0;
function check(what, got, want) {
	if (!what.includes(process.argv[2] ?? '')) return;
	questions++;
	answers += want.length;
	if (got.join('\n') === want.join('\n')) return;
	failed++;
	const only = (a, b) => a.filter(item => !b.includes(item)).slice(0, 12).map(item => `\n       ${item}`).join('');
	const at = want.findIndex((item, i) => item !== got[i]);
	console.log(`FAIL ${what}: ${want.length} and ${got.length}, first at ${at}\n  want ${want[at]}\n  got  ${got[at]}\n  only stock${only(want, got)}\n  only TNB${only(got, want)}`);
}
const compare = (what, ...args) => check(`${what} ${JSON.stringify(args)}`, tnb.ask(...args), stock.ask(...args));

tnb.ask('kept', 256);
check('trees that the question reads', tnb.trees(), []);
for (const pattern of patterns) {
	// Without the library, whose files are those of TypeScript 7; with it, and with fewer items than there are.
	compare('own', pattern, undefined, undefined, false, true);
	compare('own', pattern, 5, undefined, false, true);
	compare('own, no declaration files', pattern, undefined, undefined, true, true);
	compare('one file', pattern, undefined, `${dir}/declarations.ts`);
}
for (const name of ['global.d.ts', 'node_modules/package/index.d.ts', 'plain.js']) {
	for (const [dts, lib] of [[false, false], [true, false], [false, true]]) compare('one file', 'e', undefined, `${dir}/${name}`, dts, lib);
}
for (const pattern of ['Array', 'kept', 'toString']) compare('all', pattern, 256);
for (const name of ['nowhere.ts']) compare('one file', 'e', undefined, `${dir}/${name}`);
check('a question that nobody waits for', [tnb.cancelled()], [stock.cancelled()]);
for (const side of [stock, tnb]) side.edit('other.ts', text => text.replace('keptOther', 'keptAfter'));
for (const pattern of ['kept', 'keptA', 'keptO']) compare('after an edit', pattern, 256, undefined, false, true);

console.log(`${questions} questions, ${answers} answers, ${failed} failed`);
process.exit(failed || !answers ? 1 : 0);
