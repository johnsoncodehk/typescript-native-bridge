#!/usr/bin/env node
/**
 * "Show incoming calls" (`LanguageService.provideCallHierarchyIncomingCalls`), TNB against stock 6.0.3.
 *
 * - At every name and keyword of a small project: the same callers and calls in the same order. TypeScript 7 calls the function in
 *   `const a = function b() {}` b, TypeScript 6 calls it a.
 * - The question reads the syntax tree of its own file only. It once read those of the whole program: ten seconds and 2 GB for the
 *   first question in a large project.
 *
 * Usage: STOCK_TSSERVER_PATH=... node tools/triage-incoming-calls.mjs [text of the places to ask at]
 */
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const files = {
	'called.ts': `export function plain() { return 1; }
export default function () { return plain(); }
export const arrow = () => plain(), expression = function () { return arrow(); }, named = function inner() { inner(); };
export let changing = () => 1;
export function overloaded(a: string): void;
export function overloaded(a: number): void;
export function overloaded(a: any) { overloaded('' + a); }
export function tag(text: TemplateStringsArray) { return text; }
export function decorate(...args: any[]): any {}
export namespace Outer { export function within() { return plain(); } export namespace Inner { export const deep = () => within(); } }
export abstract class Base {
	constructor(readonly side = plain()) {}
	/** The area. */
	abstract area(): number;
	static { plain(); }
	/* A comment. */ protected static make(): Base { return new Square(); }
	get value() { return plain(); }
	set value(v) { plain(); }
	field = () => this.area();
	static table = { method() { return plain(); }, arrow: () => plain(), get got() { return plain(); } };
}
export class Square extends Base { area() { return super.field() + this.value; } ['computed name']() { return this['area'](); } [Symbol.iterator]() { plain(); } 'quoted name'() { plain(); } 12() { plain(); } #hidden() { this.#hidden(); } }
`,
	'calls.tsx': `import nameless, { plain, plain as renamed, arrow, expression, named, changing, overloaded, tag, decorate, Outer, Base, Square } from './called';
import * as all from './called';
export * from './called';
plain(); renamed(); all.plain(); all['plain'](); (plain)(); plain!(); (plain as any)(); nameless(); arrow(); expression(); named(); changing();
const { plain: taken } = all; taken(); const passed = [plain], reference = plain; reference();
export const user = () => { plain(); [1].forEach(() => plain()); return function () { plain(); }; };
function outer() { function nested() { plain(); overloaded(1); } nested(); return tag\`\`; }
tag\`text\`; overloaded('a'); overloaded(1); Outer.within(); Outer.Inner.deep(); outer(); user();
@decorate class Decorated { @decorate() method() { new Square().area(); } @decorate property = plain(); }
new Square().field(); new Square().value; new Square().value = 1; new Square()['computed name'](); new Square()['quoted name'](); new Square()[12](); Base.table.method(); Base.table.arrow(); Base.table.got;
const Anonymous = class { method() { plain(); } }; new Anonymous().method();
const object = { method() { plain(); }, property: () => plain(), nested: { method() { plain(); } } }; object.method(); object.property(); object.nested.method();
declare namespace JSX { interface IntrinsicElements { a: {} } interface Element {} }
function Component(props: { on?: () => void }) { return <a></a>; }
const Page = () => <Component on={plain}><Component on={() => plain()} /></Component>; Page();
interface Called { method(): void; (): void } declare const called: Called; called.method(); called();
declare module 'module' { function inModule(): void; }
if (plain()) { const inBlock = () => plain(); inBlock(); }
class Later extends Square { constructor() { super(); plain(); } override area() { return super.area(); } } new Later().area();
`,
	'plain.js': `const { made } = require('./made');
/** @returns {number} */
function documented() { return made(); }
documented(); exports.exported = function () { return documented(); }; exports.exported();
class Old { constructor() { this.field = () => made(); } method() { return this.field(); } }
new Old().method();
`,
	'made.js': `exports.made = function () { return 1; };
`,
};

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-incoming-calls-'))).replace(/\\/g, '/');
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
for (const [name, text] of Object.entries(files)) fs.writeFileSync(`${dir}/${name}`, text);

const require = createRequire(import.meta.url);
function open(tsPath) {
	const ts = require(tsPath);
	const options = { strict: true, noEmit: true, allowJs: true, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, target: ts.ScriptTarget.ES2022, experimentalDecorators: true, jsx: ts.JsxEmit.Preserve, lib: ['lib.es5.d.ts'], types: [], configFilePath: `${dir}/tsconfig.json` };
	const service = ts.createLanguageService({
		...ts.sys,
		useCaseSensitiveFileNames: () => true,
		getCompilationSettings: () => options,
		getScriptFileNames: () => Object.keys(files).map(name => `${dir}/${name}`),
		getScriptVersion: () => '0',
		getScriptSnapshot: file => ts.sys.fileExists(file) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(file)) : undefined,
		getCurrentDirectory: () => dir,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
		getCancellationToken: () => ({ isCancellationRequested: () => isCancelled }),
	});
	let isCancelled = false;
	const span = ({ start, length }) => `${start}+${length}`;
	return {
		service,
		ask(name, position) {
			try {
				return service.provideCallHierarchyIncomingCalls(`${dir}/${name}`, position)
					.map(({ from, fromSpans }) => `${path.basename(from.file)} ${span(from.span)} ${span(from.selectionSpan)} ${path.basename(from.name)}|${from.kind}|${from.kindModifiers}|${from.containerName} at ${fromSpans.map(span)}`);
			}
			catch (error) {
				return `throws ${error.message}`;
			}
		},
		/** What becomes of a question that nobody waits for. */
		cancelled() {
			isCancelled = true;
			try {
				return typeof service.provideCallHierarchyIncomingCalls(`${dir}/called.ts`, files['called.ts'].indexOf('plain'));
			}
			catch (error) {
				return error instanceof ts.OperationCanceledException ? 'cancelled' : `throws ${error.message}`;
			}
			finally {
				isCancelled = false;
			}
		},
		trees: () => service.getProgram().getSourceFiles().filter(file => Object.hasOwn(file, 'statements')).map(file => path.basename(file.fileName)),
	};
}
const stock = open(path.join(path.dirname(process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js'), 'typescript.js'));
const tnb = open(path.join(import.meta.dirname, '../lib/typescript.js'));

const inner = files['called.ts'].indexOf('inner'), namedTwice = `${inner - 'named = function '.length}+5 named|`, ownName = `${inner}+5 inner|`;

let failed = 0;
function check(what, got, want) {
	if (got === want) return;
	failed++;
	console.log(`FAIL ${what}\n  want ${want}\n  got  ${got}`);
}

tnb.service.getSemanticDiagnostics(`${dir}/called.ts`);
const before = tnb.trees();
tnb.ask('called.ts', files['called.ts'].indexOf('plain'));
check('files whose tree the question reads', tnb.trees().filter(name => !before.includes(name)).join(), 'called.ts');

let places = 0, answers = 0;
for (const [name, text] of Object.entries(files)) {
	for (const { 0: word, index } of text.matchAll(/^|[\w$]+|(?<=['"])[^'"\n]+(?=['"])|\/\*\*?|=>|[{(\[<`]/g)) {
		const line = text.slice(0, index).split('\n');
		const place = `${name}:${line.length}:${line.at(-1).length + 1} ${word}`;
		if (!place.includes(process.argv[2] ?? '')) continue;
		const want = stock.ask(name, index), got = tnb.ask(name, index);
		places++;
		answers += got.length;
		if (typeof want === 'string') check(place, typeof got, 'object');
		else check(place, [got].flat().join('\n       '), want.join('\n       ').replace(namedTwice, ownName));
	}
}
if (places < 300 && !process.argv[2] || !answers) check('places with answers', `${places}, ${answers}`, 'more');
check('a question that nobody waits for', tnb.cancelled(), stock.cancelled());

console.log(`${places} places, ${answers} answers, ${failed} failed`);
process.exit(failed ? 1 : 0);
