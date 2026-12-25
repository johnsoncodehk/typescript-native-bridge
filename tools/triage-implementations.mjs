#!/usr/bin/env node
/**
 * "Go to implementations" (`LanguageService.getImplementationAtPosition`), TNB against stock 6.0.3.
 *
 * - At every name and keyword of a small project: the same places and kinds in the same order. Where stock throws (a comment,
 *   a module that a `/// <reference>` names too) TNB does not. The words are those of the hover, Ledger(ts7-hover-text).
 * - The question reads the syntax tree of no other file. It once read those of the whole program: ten seconds and 2 GB for
 *   the first question in a large project.
 * - A search that nobody waits for any more stops: a common name takes many seconds, and tsserver does nothing else then.
 *
 * Usage: STOCK_TSSERVER_PATH=... node tools/triage-implementations.mjs [text of the places to ask at]
 */
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const MANY = 500;
const files = {
	'shape.ts': `export interface Shape { area(): number; name: string; on?: (x: number) => void }
export abstract class Base implements Shape {
	abstract area(): number;
	name = 'base';
	protected read() { return this.name; }
	static make(): Base { return new Square(1); }
}
export class Square extends Base {
	constructor(readonly side: number) { super(); }
	area() { return this.side ** 2 + super.read().length; }
	override read() { return super['read']() + this.name; }
	get wide() { return true; }
	set wide(value: boolean) {}
}
export default class implements Shape { area() { return 0; } name = ''; }
export const Local = class implements Shape { area() { return 1; } name = 'local'; };
export enum Mode { On, Off = 'off' }
export namespace Deep { export interface Inner { deep: Shape } export const inner: Inner = { deep: { area: () => 3, name: '' } }; }
`,
	'use.tsx': `import Unnamed, { type Shape, Square, Base as Root, Mode, Deep } from './shape';
import * as all from './shape';
import type { Shape as Typed } from './shape';
import old = require('./old');
export { Square as Box, Mode } from './shape';
export * from './shape';
export const literal: Shape = { area() { return 2; }, name: 'literal', on(x) {} };
const asserted = { area: () => 0, name: '' } as Shape, checked = { area: () => 0, name: '' } satisfies Shape;
const returned = (): Shape => ({ area: () => 4, name: 'returned' });
function make(): Shape { return { area: function () { return 5; }, name: 'made' }; }
const listener: (x: number) => void = x => {}, listeners: Shape[] = [literal];
const maker: new () => Shape = class { area() { return 6; } name = ''; };
let shape: Shape = new Square(1);
shape.area(); shape['area'](); shape.name; literal.on?.(1); new Unnamed().area(); Root.make().area(); all.Local; all['Local'];
const { area, name: named } = shape, [first] = listeners;
const short = { shape, area }, { shape: { name } } = short;
short.shape.area(); area(); named; name; first; asserted; checked; old.kept; returned; make; maker; listener;
function over(a: string): void; function over(a: number): void; function over(a: any) { return typeof a; }
over(1);
type Keys = keyof Shape; type Area = Shape['area']; type Picked = Pick<Square, 'side'>;
const keys: Keys = 'area'; let typed: Typed, area2: Area, picked: Picked;
function generic<T extends Shape>(t: T) { return t.area(); }
loop: for (const mode of [Mode.On, Mode['Off']]) { if (mode) continue loop; else break loop; }
declare namespace JSX { interface IntrinsicElements { a: { href?: string } } interface Element {} }
const Link = (props: { to: Shape }) => <a href="">{props.to.name}</a>;
<Link to={literal}></Link>;
import('./shape').then(m => m.Square);
Deep.inner.deep.area();
`,
	'old.ts': `const kept = 1;
export = { kept };
`,
	'refers.ts': `/// <reference path="./referred.ts" />
import { referred } from './referred';
// A comment.
referred;

`,
	'referred.ts': `export const referred = 1;
`,
	'plain.js': `const { made } = require('./made');
/** @type {import('./shape').Shape} */
const typed = { area() { return 7; }, name: '' };
made(typed); exports.typed = typed;
class Old { constructor() { this.field = 1; } method() { return this.field; } }
new Old().method();
`,
	'made.js': `/** @param {import('./shape').Shape} shape */
exports.made = function (shape) { return shape.area(); };
`,
	'many.ts': `export interface Many { many: number }
export const list: Many[] = [
${'	{ many: 1 },\n'.repeat(MANY)}];
`,
};

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-implementations-'))).replace(/\\/g, '/');
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
for (const [name, text] of Object.entries(files)) fs.writeFileSync(`${dir}/${name}`, text);

const require = createRequire(import.meta.url);
function open(tsPath) {
	const ts = require(tsPath);
	const options = { strict: true, noEmit: true, allowJs: true, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.Preserve, lib: ['lib.es5.d.ts'], types: [], configFilePath: `${dir}/tsconfig.json` };
	let checks = Infinity;
	const service = ts.createLanguageService({
		...ts.sys,
		useCaseSensitiveFileNames: () => true,
		getCompilationSettings: () => options,
		getScriptFileNames: () => Object.keys(files).map(name => `${dir}/${name}`),
		getScriptVersion: () => '0',
		getScriptSnapshot: file => ts.sys.fileExists(file) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(file)) : undefined,
		getCurrentDirectory: () => dir,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
		getCancellationToken: () => ({ isCancellationRequested: () => --checks < 0 }),
	});
	return {
		service,
		/** The answer when the editor says at the given check that nobody waits for it. */
		cancelled(at, ask) {
			checks = at;
			try { ask(); return 'an answer'; }
			catch (error) { return error instanceof ts.OperationCanceledException ? 'cancelled' : `throws ${error.message}`; }
			finally { checks = Infinity; }
		},
		ask(name, position) {
			try {
				const answer = service.getImplementationAtPosition(`${dir}/${name}`, position);
				// The files of the library are those of TypeScript 7: other places.
				// An accessor is a property in stock. Stock can name a place twice.
				return [...new Set((answer ?? []).map(({ fileName, textSpan, contextSpan, kind, displayParts }) => JSON.stringify([
					path.basename(fileName), ...fileName.startsWith(dir) ? [textSpan, contextSpan] : [], kind === 'getter' ? 'property' : kind, !!displayParts.length,
				])))];
			}
			catch (error) {
				return `throws ${error.message}`;
			}
		},
		trees: () => service.getProgram().getSourceFiles().filter(file => Object.hasOwn(file, 'statements')).map(file => path.basename(file.fileName)),
	};
}
const stock = open(path.join(path.dirname(process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js'), 'typescript.js'));
const tnb = open(path.join(import.meta.dirname, '../lib/typescript.js'));

let failed = 0;
function check(what, got, want) {
	if (got === want) return;
	failed++;
	console.log(`FAIL ${what}\n  want ${want}\n  got  ${got}`);
}

tnb.service.getSemanticDiagnostics(`${dir}/shape.ts`);
const before = tnb.trees();
for (const place of ['Shape {', 'area(): number; name']) tnb.ask('shape.ts', files['shape.ts'].indexOf(place));
check('files whose tree the question reads', tnb.trees().filter(name => !before.includes(name)).join(), '');

let places = 0, answers = 0;
for (const [name, text] of Object.entries(files)) {
	if (name === 'many.ts') continue;
	for (const { 0: word, index } of text.matchAll(/[\w$]+|(?<=['"])[^'"\n]+(?=['"])|\/\/\/?|=>|\n(?=\n)|[{(\[<]/g)) {
		const line = text.slice(0, index).split('\n');
		const place = `${name}:${line.length}:${line.at(-1).length + 1} ${word}`;
		if (!place.includes(process.argv[2] ?? '')) continue;
		const want = stock.ask(name, index), got = tnb.ask(name, index);
		places++;
		answers += got.length;
		if (typeof want === 'string') check(place, typeof got, 'object');
		else check(place, [got].flat().join('\n       '), want.join('\n       '));
	}
}
if (places < 300 && !process.argv[2] || !answers) check('places with answers', `${places}, ${answers}`, 'more');

const many = ({ service }) => service.getImplementationAtPosition(`${dir}/many.ts`, files['many.ts'].indexOf('many: number'));
for (const [who, side] of Object.entries({ stock, tnb })) check(`${who}: a search that is cancelled after a while`, side.cancelled(1, () => many(side)), 'cancelled');
// Not asked of stock, which needs ten seconds.
check('asked again', many(tnb)?.length, MANY);

console.log(`${places} places, ${answers} answers, ${failed} failed`);
process.exit(failed ? 1 : 0);
