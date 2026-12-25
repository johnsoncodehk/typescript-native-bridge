#!/usr/bin/env node
/**
 * Editor requests in a small TypeScript project with a Vue component, TNB
 * against stock 6.0.3.
 *
 * One table, one driver. A row is one request at one place:
 *   at       [file, text]: the place is where `|` stands in the text, which the
 *            file holds exactly once; never a line number, which drifts
 *   ask      the tsserver command
 *   args     its other arguments
 *   prefs    the user preferences it depends on; unset where the row is silent
 *   expect   text that stock's answer has to contain (one, or a list), so a
 *            place that lost its answer fails instead of comparing two nothings
 *   why      what the row holds: what a user loses, or why this is the answer
 *   without  fields left out of the comparison, with the reason where it is set
 *   ts7      TypeScript 7 answers otherwise: text that TNB's answer and pristine
 *            7.1.2's have to contain. The answer is then not compared with stock's
 *
 * The run fails when stock's answer lacks `expect`, when TNB's answer is not
 * stock's, and when a `ts7` text is missing in TNB's answer or in pristine's.
 *
 * Usage: STOCK_TSSERVER_PATH=... VOLAR_ROOT=... node tools/triage-editor-requests.mjs [text of the rows to run]
 */
import assert from 'node:assert';
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';
import { resolveVolarRoot } from './volar-root.mjs';

const tnbPath = path.join(import.meta.dirname, '../lib/tsserver.js');
const PRISTINE = '7.1.2';
const stockPath = process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js';

function pristineTsc() {
	if (process.env.PRISTINE_TSC) return process.env.PRISTINE_TSC;
	const name = `typescript-${process.platform}-${process.arch}`;
	const dir = path.join(os.tmpdir(), `tnb-pristine-${name}-${PRISTINE}`);
	const tsc = path.join(dir, 'package', 'lib', process.platform === 'win32' ? 'tsc.exe' : 'tsc');
	if (!fs.existsSync(tsc)) {
		fs.mkdirSync(dir, { recursive: true });
		const tgz = execFileSync('npm', ['pack', `@typescript/${name}@${PRISTINE}`, '--silent'], { cwd: dir, encoding: 'utf8' }).trim();
		execFileSync('tar', ['-xzf', tgz], { cwd: dir });
		fs.rmSync(path.join(dir, tgz));
	}
	return tsc;
}

const names = `const key = 'key' as const;
export const named = {
	['a b']: 1,
	['kk']: 2,
	'c d': 3,
	'foo': 4,
	[0]: 5,
	[key]: 6,
	plain: 7,
};
declare function stub<T>(fn: (props: T) => () => void): T;
export const optional = stub((_: { bar?: number }) => () => {});
export type Handler = \`on\${Capitalize<string>}\`;
export const handler: Handler = 'onA';
`;

const files = {
	'tsconfig.json': JSON.stringify({
		compilerOptions: {
			target: 'es2022', module: 'esnext', moduleResolution: 'bundler', jsx: 'preserve', strict: true, noEmit: true, types: [],
			allowJs: true, allowArbitraryExtensions: true, allowImportingTsExtensions: true, paths: { '@/*': ['./lib/*'] },
		},
		include: ['*', 'button', 'lib', 'misplaced', 'taken'],
	}),
	// A second project: the first one does not hold its file.
	'other/tsconfig.json': '{ "compilerOptions": { "noEmit": true, "types": [], "noUncheckedIndexedAccess": true } }',
	'other/other.ts': `export const other = [1].map(n => n);
`,

	// ── modules, and every way to name one ──
	'comp.ts': `export const c = 1;
export default c;
`,
	'math.ts': `export interface Vec { x: number }
export const zero = 0;
`,
	'button/index.ts': `export const button = 1;
`,
	'lib/util.ts': `export const util = 1;
`,
	'icon.d.svg.ts': `declare const url: string;
export default url;
`,
	// Installed twice with the same version: the program has the first copy for both.
	...Object.fromEntries(['', 'lib/'].flatMap(folder => [
		[`${folder}node_modules/twice/package.json`, '{ "name": "twice", "version": "1.0.0", "types": "index.d.ts" }'],
		[`${folder}node_modules/twice/index.d.ts`, 'export declare const once: number;\n'],
		[`${folder}twice.ts`, "import { once } from 'twice';\nexport const use = once;\n"],
	])),
	'node_modules/pkg/package.json': '{ "name": "pkg", "version": "1.0.0", "types": "index.d.ts" }',
	'node_modules/pkg/index.d.ts': `export declare const pkg: number;
`,
	'paths.ts': `import { c } from './comp';
import { c as c2 } from './comp.ts';
import { button } from './button';
import { button as button2 } from './button/index';
import { zero } from './math.js';
import { zero as zero2 } from './math.ts';
import icon from './icon.svg';
import { util } from '@/util';
import { pkg } from 'pkg';
import missing from './missing';
import back = require('./button/../comp');
export { c as again } from './comp.js';
export * from './math';
const lazy = import('./lib/util');
type V = import('./math').Vec;
c + c2 + button + button2 + zero + zero2 + util + pkg;
`,
	// ── a text that begins with a byte order mark, as an editor may send it ──
	'marked.ts': `\uFEFFclass Marked {
	constructor(readonly size = 1) {}
	twice() { return this.size * 2; }
}
const sign = '\uFEFFsign';
export const marked = new Marked().twice() + sign.length;
`,

	// ── the head of a file that `tsc` wrote ──
	'written.js': `// @ts-check
exports.first = exports.second = exports.third = undefined;
exports.first = 1;
`,

	// ── an import that says `type`, of a module that is there and of one that is not ──
	'promoted.ts': `export default class {}
export class NamedKnown {}
`,
	'promote.ts': `import type DefaultKnown from './promoted';
import { type NamedKnown } from './promoted';
import type * as AllKnown from './promoted';
import type DefaultUnknown from './nowhere';
import { type NamedUnknown } from './nowhere';
import type * as AllUnknown from './nowhere';
DefaultKnown;
NamedKnown;
AllKnown;
DefaultUnknown;
NamedUnknown;
AllUnknown;
`,

	// ── a new name in places that keep the old one ──
	'renamed.ts': `declare function state<T>(value: T): [T, (value: T) => void];
export const [count, setCount] = state(0);
setCount(count);
export const [[deep], { inside }] = [[1], { inside: 2 }] as const;
for (const [entry, amount] of Object.entries({ a: 1 })) entry + amount;
function take([head, ...tail]: number[], { option, ...others }: { option: 1; more: 2 }) { return [head, tail, option, others, deep, inside]; }
const source = { prop: 1, 7: 'seven', 'kebab-case': 2 };
const { prop, 'kebab-case': kebab, 7: seven } = source;
source[7] + source['kebab-case'] + source.prop + prop + kebab + seven;
let assigned = take([1], { option: 1, more: 2 }).length;
({ prop: assigned } = source);
[assigned] = [assigned];
const shorthand = { assigned };
shorthand.assigned;
`,
	'renamed-use.ts': `import { count, deep as deeper } from './renamed';
export { inside } from './renamed';
export { count, count as counted };
const numbered = { 9: count + deeper };
numbered[9];
`,
	'renamed.cjs': `const made = 1;
const [first] = [2];
module.exports = { made, first };
`,
	'App.vue': `<script setup lang="ts">
import { count, inside } from './renamed';
const [shown, setShown] = [count, (value: number) => inside + value];
const { size } = { size: shown };
setShown(size);
</script>

<template>{{ shown }} {{ size }}</template>
`,

	// ── a name that strings and comments mention ──
	'mentions.ts': `/// <reference path="./lib/util.ts" />
/** The parcel, and {@link parcel}. */
export const parcel = 'parcel';
// parcel, parcels
export const told = \`a parcel \${parcel} of parcel\` + "one parcel"; /* no parcel */
export const labels = { 'x-parcel': /parcel/, "parcel": 1 };
function local(util: number) { return ['util', util]; } // util
`,
	'mentions-use.tsx': `import { parcel } from './mentions';
export const mentioned = <div id="parcel" className={parcel}>parcel</div>; // parcel
`,

	// ── what stands around a reference ──
	'around.ts': `import * as all from './around-from';
import { from as also } from './around-from';
export { from as again } from './around-from';
const lazy = import(\`./around-from\`);
type Lazy = { [name: string]: import('./around-from').From };
for (const item of all.list) { item; }
for (const field in all) { field; }
let held: number;
for ({ held } of all.list) { held; }
const parts = { [all.name + 'x']: 1, ['par' + 'ts']: 2 };
`,
	'around-from.ts': `export const from = 1, name = 'n';
export const list: { held: number, other: number }[] = [];
export interface From { from: number }
`,
	'around.cjs': `const all = require('./around-from');
const { from } = all;
module.exports = from;
module.exports.listed = all.list;
exports.from = from;
`,
	'legacy.cjs': `const { zero } = require('./math');
zero.toFixed();
const guess = 1;
`,

	// ── implementations in a component, in another project and in a text that is not saved ──
	'part.ts': `export interface Part { size(): number }
export const small: Part = { size: () => 1 };
import type { Slot } from './Part.vue';
export const slot: Slot = { open: () => {} };
`,
	'Part.vue': `<script lang="ts">
export interface Slot { open(): void }
</script>
<script setup lang="ts">
import type { Part } from './part';
const large: Part = { size: () => 2 };
large.size();
</script>
`,
	'part-draft.ts': `import type { Part } from './part';
export const draft: Part = { size: () => 3 };
`,
	// Its declarations are built. One project reads them, the other one the source.
	'referred/tsconfig.json': '{ "compilerOptions": { "composite": true, "declarationMap": true, "outDir": "out", "types": [] }, "include": ["*"] }',
	'referred/far.ts': `export interface Far { size(): number }
export const near: Far = { size: () => 1 };
`,
	'referred/out/far.d.ts': `export interface Far {
    size(): number;
}
export declare const near: Far;
//# sourceMappingURL=far.d.ts.map`,
	'referred/out/far.d.ts.map': '{"version":3,"file":"far.d.ts","sourceRoot":"","sources":["../far.ts"],"names":[],"mappings":"AAAA,MAAM,WAAW,GAAG;IAAG,IAAI,IAAI,MAAM,CAAA;CAAE;AACvC,eAAO,MAAM,IAAI,EAAE,GAAuB,CAAC"}',
	...Object.fromEntries(['refers-to-source', 'refers-to-output'].flatMap(name => [
		[`${name}/tsconfig.json`, JSON.stringify({ compilerOptions: { composite: true, types: [], disableSourceOfProjectReferenceRedirect: name === 'refers-to-output' }, include: ['*'], references: [{ path: '../referred' }] })],
		[`${name}/far.ts`, `import { type Far, near } from '../referred/far';
export const far: Far = { size: () => near.size() };
`],
	])),

	// ── a decorator where an expression has to be ──
	'misplaced/argument.ts': `export {};
declare function dec(...args: any[]): any;
const extra = 1;
dec(@dec);
dec(1, @dec(extra), 2);
`,
	'misplaced/value.ts': `export {};
declare function dec(...args: any[]): any;
const made = @dec function () { return 1; };
const arrow = @dec () => 2;
const last = [@dec, 1, @dec];
const field = { a: @dec, b: 1 };
`,

	// ── names that are quotes ──
	'quotes.ts': `export const escapes = { '&': '&amp;', '"': '&quot;', "'": '&#39;', '""': 'two', '"q"': 'quoted' };
escapes['"'] + escapes["'"] + escapes['""'] + escapes['"q"'];
`,

	// ── a property that JavaScript takes out of what it requires ──
	'taken/all.ts': `export const all = { taken: 1, given: 2, deep: { below: 3 } };
`,
	'taken/take.js': `const { taken, deep: { below } } = require("./all").all;
const given = require("./all").all.given;
exports.sum = taken + given + below;
module.exports = { taken, given };
`,
	'taken/require.js': `const { taken } = require("./take");
`,

	// ── a class that is exported apart from its declaration ──
	'made.ts': `// The first comment of the file.
class Made<T> { constructor(readonly made: T) {} }
export { Made };
`,
	'use.ts': `import { Made } from './made';
import { default as comp3 } from './comp';
export const user = new Made(comp3);
`,

	// ── a package, and a module that adds to it ──
	'node_modules/star/package.json': '{ "name": "star", "version": "1.0.0", "types": "index.d.ts" }',
	'node_modules/star/index.d.ts': `export interface Star<T = string> { shine: T }
`,
	'augment.ts': `import type { Star } from 'star';
declare module 'star' { interface Star<T> { first: T } }
export type Augmented = Star;
`,
	'augment-only.ts': `export {};
declare module 'star' { interface Star<T> { second: T } }
`,
	'directive.ts': `/// <reference types="star" />
export {};
`,
	'doc.cjs': `// @ts-check
/**
 * @import { Star } from 'star'
 */
const doc = {
	/** @type Star<number> */
	star: undefined,
};
`,

	// ── how names and types are printed ──
	'text.ts': `export function joined(/** left */ id: string, /** right */ tail: number) { return \`\${id}:\${tail}!\`; }
`,
	'names.ts': names,
	'other/names.ts': names,

	// ── what an auto-import offers: a project of its own for each list ──
	'equals/tsconfig.json': '{ "compilerOptions": { "target": "es2022", "module": "esnext", "moduleResolution": "bundler", "lib": ["es5"], "esModuleInterop": true, "allowJs": true, "noEmit": true, "types": [] } }',
	'equals/package.json': '{ "dependencies": { "call-me": "1", "class-me": "1" } }',
	'equals/node_modules/call-me/package.json': '{ "name": "call-me", "version": "1.0.0", "types": "index.d.ts" }',
	'equals/node_modules/call-me/index.d.ts': `declare function callMe(): void;
declare namespace callMe { const twice: number; }
export = callMe;
`,
	'equals/node_modules/class-me/package.json': '{ "name": "class-me", "version": "1.0.0", "types": "index.d.ts" }',
	'equals/node_modules/class-me/index.d.ts': `declare class ClassMe {}
export = ClassMe;
`,
	'equals/plain.js': `function plainMe() {}
module.exports = plainMe;
`,
	'equals/named.ts': `const origin = 1;
export { origin as aliasMe, origin as default };
export const constMe = 1;
`,
	'equals/useName.ts': `const nameMe = 1;
export default nameMe;
`,
	'equals/noNameMe.ts': `export default { a: 1 };
`,
	'equals/use.ts': `export {};
me`,
	'whole/tsconfig.json': '{ "compilerOptions": { "target": "es2022", "lib": ["es5"], "module": "esnext", "moduleResolution": "bundler", "esModuleInterop": true, "noEmit": true, "types": [] } }',
	'whole/node_modules/one/package.json': '{ "name": "one", "version": "1.0.0", "types": "index.d.ts" }',
	'whole/node_modules/one/index.d.ts': `declare function one(): void;
export = one;
`,
	'whole/node_modules/two/package.json': '{ "name": "two", "version": "1.0.0", "types": "index.d.ts" }',
	'whole/node_modules/two/index.d.ts': `declare class Two {}
export = Two;
`,
	'whole/use.ts': `import one from 'one';
one();
import('two');
`,
	'again/tsconfig.json': '{ "compilerOptions": { "target": "es2022", "lib": ["es5"], "module": "esnext", "moduleResolution": "bundler", "noEmit": true, "types": [] } }',
	'again/origin.ts': `export const offered = 1;
`,
	'again/all.ts': `export * from './origin';
`,
	'again/one.ts': `export { offered } from './origin';
`,
	'again/use.ts': `export {};
offer`,

	// ── errors ──
	'unused.ts': `const { info } = { info: 1 };
export {};
`,
	'typo.tsx': `export const typo = <div classNam="x" />;
`,
	'arrow.ts': `export const identity: <T>(x: T) => T = <T,>(x: T) => {
	x;
};
`,

	// ── types ──
	'types.ts': `/** A box. */
export interface Box<T, U extends string = 'u'> { value: T; tag: U; next?: Box<T> }
export type Pair<A, B extends A[] = A[]> = [A, B];
export class Base<
	/** The state. */
	S> { state!: S; read(): S { return this.state; } }
export class Sub extends Base<number> { override read() { return 1; } }
export interface Shape { area(): number; readonly name: string }
export class Square implements Shape { name = 'square'; constructor(readonly side: number) {} area() { return this.side ** 2; } }
export class Circle implements Shape { name = 'circle'; area() { return Math.PI; } }
export const literal: Shape = { name: 'literal', area: () => 0 };
declare const shape: Shape;
shape.area();
type Two = Pick<Square, 'side' | 'name'>;
type Rec = Record<string, number>;
let box: Box<number, 'u'>;
let pair: Pair<string>;
let nested: Array<Box<string, 'u'>>;
let map: Map<string, number>;
const made = new Map<string, number>();
const base = new Base<string>();
function over(a: string): string;
function over(a: number, b?: boolean): number;
function over(a: any) { return a; }
over('a');
over(1, true);
/**
 * Sums.
 * @param first the first
 */
function rest(first: number, ...others: number[]): number { return first + others.length; }
rest(1, 2, 3);
function generic<K extends string, W = K>(k: K, w: W): [K, W] { return [k, w]; }
generic<'a', number>('a', 1);
const tag = (s: TemplateStringsArray, ...v: number[]) => s.raw[0] + v.length;
tag\`a\${1}b\`;
type Mode = 'on' | 'off';
const mode: Mode = 'on';
export const { side: renamed } = new Square(1);
const short = { mode, box: 1 };
const computed = { ['wide']: 2 };
computed.wide;
loop: for (;;) { if (short.box) break loop; else continue loop; }
function flow(n: number) { if (n) { return 1; } else if (n === 2) { throw n; } return n; }
`,
	'docs.ts': `class Pen {
	/**
	 * Draws.
	 * @deprecated use \`paint\`
	 */
	draw(at: number) {}
	/** The pens. @internal */
	static all() {}
}
class Brush extends Pen {
	draw(at: number) {}
	static all() {}
}
new Brush().draw(1);
Brush.all();
`,
	'open.ts': `import type { Square } from './types';
type Open = Pick<`,

	'callbacks.ts': `type Callback = (value: number, name: string) => void;
declare function each(callback: Callback): void;
each(() => {});
each(( value, name ) => {});
each(function (value) {});
const typed: { on: Callback } = { on( value, name) {} };
const sequence: Callback = ( value, name);
`,

	// ── JSX ──
	'jsx.d.ts': `declare namespace JSX {
	interface Element { type: string }
	interface ElementClass { render(): Element }
	interface ElementAttributesProperty { props: {} }
	interface ElementChildrenAttribute { children: {} }
	interface IntrinsicElements { div: { id?: string; className?: string; children?: any; onClick?: (e: { x: number }) => void } }
}
`,
	'ui.tsx': `export interface ButtonProps { /** Shown on it. */ label: string; kind?: 'big' | 'small'; onPick?(n: number): void; children?: any }
export function Button(props: ButtonProps) { return <div id={props.label}>{props.children}</div>; }
export class Panel { props!: { title: string; children?: any }; render() { return <div>{this.props.title}</div>; } }
export const UI = { Button };
`,
	'app.tsx': `import { Button, Panel, UI } from './ui';
const label = 'x';
export const app = (
	<Panel title="t">
		<Button label={label} kind="big" onPick={n => n.toFixed()}>text</Button>
		<UI.Button label="b" />
		<div className="c" onClick={e => e.x}></div>
		<Button  />
	</Panel>
);
`,
};

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-editor-requests-')));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
// What is on disk where the editor has another text.
const saved = { 'part-draft.ts': 'export {};\n' };
for (const [name, text] of Object.entries({ ...files, ...saved })) {
	fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
	fs.writeFileSync(path.join(dir, name), text);
}

// The files at the top are open, those of the other projects, and the second copy of a package.
const secondCopy = 'lib/node_modules/twice/index.d.ts';
const open = Object.keys(files).filter(f => f === secondCopy || /^((other|equals|again|whole|refers-to-\w+)\/)?[^/]*(?<!\.d)\.(ts|tsx|cjs|vue)$/.test(f));

// What VS Code sends.
const vscode = { allowRenameOfImportPath: true, providePrefixAndSuffixTextForRename: true };
const rename = { ask: 'rename', prefs: vscode };
const invoked = { ask: 'signatureHelp', args: { triggerReason: { kind: 'invoked' } } };
const typed = character => ({ ask: 'signatureHelp', args: { triggerReason: { kind: 'characterTyped', triggerCharacter: character } } });
const highlights = { ask: 'documentHighlights', args: { filesToSearch: open.map(f => path.join(dir, f)) } };
// Not compared: the heading. It is the hover text of the name, and TypeScript 7
// says something else there for an import (docs/differences-from-typescript-6.md: ts7-hover-text).
const references = { ask: 'references', without: ['symbolDisplayString'] };
const fix = code => ({ ask: 'getCodeFixes', args: { errorCodes: [code] } });
const nothing = 'No content available.';
const autoImport = { ask: 'completionInfo', without: ['flags', 'data'], args: { includeExternalModuleExports: true, includeInsertTextCompletions: true } };
// The flags are for telemetry.
const completion = { ask: 'completionInfo', without: ['flags'] };
// TypeScript 7 always says which text a path replaces, stock only where that is
// not the word at the cursor.
const pathCompletion = { ask: 'completionInfo', without: ['flags', 'replacementSpan'] };

const table = [
	// ── rename on the path of an import ──
	// VS Code renames the file when the answer names one (fileToRename) and only
	// edits the text of the import when it does not, which breaks the import.
	{ at: ['paths.ts', "{ c } from './co|mp'"], ...rename, expect: ['"fileToRename":"/comp.ts"', '"kind":"module"'], why: 'the file is renamed, and the box edits the last segment only' },
	{ at: ['paths.ts', "{ button } from './but|ton'"], ...rename, expect: ['"fileToRename":"/button"', '"kind":"directory"'], why: 'a path to a directory renames the directory, not its index file' },
	{ at: ['paths.ts', "'./button/in|dex'"], ...rename, expect: '"fileToRename":"/button/index.ts"', why: 'an index file that the path names is renamed itself' },
	{ at: ['paths.ts', "{ zero } from './ma|th.js'"], ...rename, expect: '"fileToRename":"/math.ts"', why: 'the output extension names the source file' },
	{ at: ['paths.ts', "'./ma|th.ts'"], ...rename, expect: '"fileToRename":"/math.ts"', why: 'the source extension' },
	{ at: ['paths.ts', "'./ic|on.svg'"], ...rename, expect: '"fileToRename":"/icon.d.svg.ts"', why: 'an extension that is not of TypeScript' },
	{ at: ['paths.ts', "'./button/../co|mp'"], ...rename, expect: '"fileToRename":"/comp.ts"', why: 'import =' },
	{ at: ['paths.ts', "'./co|mp.js'"], ...rename, expect: '"fileToRename":"/comp.ts"', why: 'export { } from' },
	{ at: ['paths.ts', "* from './ma|th'"], ...rename, expect: '"fileToRename":"/math.ts"', why: 'export * from' },
	{ at: ['paths.ts', "import('./lib/ut|il')"], ...rename, expect: '"fileToRename":"/lib/util.ts"', why: 'import()' },
	{ at: ['paths.ts', "import('./ma|th').Vec"], ...rename, expect: '"fileToRename":"/math.ts"', why: 'an import type' },
	{ at: ['legacy.cjs', "require('./ma|th')"], ...rename, expect: '"fileToRename":"/math.ts"', why: 'require() in JavaScript' },
	{ at: ['paths.ts', "'@/ut|il'"], ...rename, expect: 'You cannot rename a module via a global import.', why: 'a path of `paths` is not relative: no file can be derived from the new text' },
	{ at: ['paths.ts', "'./mis|sing'"], ...rename, expect: 'You cannot rename this element.', why: 'no file, a clear refusal' },
	{ at: ['paths.ts', "{ c } from './co|mp'"], ask: 'rename', prefs: { allowRenameOfImportPath: false }, expect: 'You cannot rename this element.', why: 'the preference is off: a refusal, not an error' },
	{ at: ['paths.ts', "{ c } from './co|mp'"], ask: 'rename', expect: 'You cannot rename this element.', why: 'unset is off' },
	{ at: ['paths.ts', "{ c } from './co|mp'"], ask: 'getEditsForFileRename', args: { oldFilePath: path.join(dir, 'comp.ts'), newFilePath: path.join(dir, 'renamed.ts') }, expect: ['"newText":"./renamed.ts"', '"newText":"./renamed.js"'], why: 'what VS Code asks next: the edits of every import of the file' },
	// Ledger(ts7-rename-package-path)
	{ at: ['paths.ts', "'pk|g'"], ...rename, expect: 'You cannot rename a module via a global import.', ts7: "You cannot rename elements that are defined in a 'node_modules' folder.", why: 'both refuse; TypeScript 7 looks at where the module is first' },

	// ── rename elsewhere ──
	{ at: ['paths.ts', "{ c| }"], ...rename, expect: '"prefixText":"c as "', why: 'VS Code keeps the exported name: an alias' },
	{ at: ['paths.ts', "{ c| }"], ask: 'rename', expect: '"file":"/comp.ts"', why: 'without aliases the declaration is renamed' },
	{ at: ['paths.ts', "c as aga|in"], ...rename, expect: '"fullDisplayName":"\\"/paths\\".again"', why: 'the new name of an export specifier is the symbol, not a name as written' },
	{ at: ['paths.ts', "{ c| as c2 }"], ...rename, expect: '"fullDisplayName":"c"', why: 'the old name of a specifier is the name as written' },
	{ at: ['paths.ts', "import ic|on"], ...rename, expect: '"displayName":"icon"', why: 'a default import' },
	{ at: ['paths.ts', "{ pk|g }"], ...rename, expect: '"prefixText":"pkg as "', why: 'an import from a package is renamed by an alias' },
	{ at: ['paths.ts', "imp|ort { c }"], ...rename, expect: '"displayName":"c"', why: 'the keyword of an import stands for its name' },
	{ at: ['comp.ts', "export def|ault c"], ...rename, expect: 'You cannot rename this element.', why: 'a keyword' },
	{ at: ['types.ts', "interface Shape { ar|ea"], ...rename, expect: '"displayName":"area"', why: 'the implementations too' },
	{ at: ['types.ts', "['wi|de']"], ...rename, expect: '"displayName":"wide"', why: 'a literal in a computed name, without its quotes' },
	{ at: ['types.ts', "{ side: ren|amed }"], ...rename, expect: '"displayName":"renamed"', why: 'a binding element' },
	{ at: ['types.ts', "const mo|de: Mode"], ...rename, expect: '"prefixText":"mode: "', why: 'a shorthand property keeps its name' },
	{ at: ['types.ts', "const mode: Mode = 'o|n'"], ...rename, expect: '"kind":"string"', why: 'a string literal type' },
	{ at: ['types.ts', "Pick<Square, 'si|de'"], ...rename, expect: 'You cannot rename this element.', why: 'a type argument that names a property: a refusal' },
	{ at: ['types.ts', "break lo|op"], ...rename, expect: '"kind":"label"', why: 'a label' },
	{ at: ['types.ts', "Two = Pi|ck"], ...rename, expect: 'You cannot rename elements that are defined in the standard TypeScript library.', why: 'a refusal with its reason' },
	{ at: ['app.tsx', "<Button la|bel={label}"], ...rename, expect: '"displayName":"label"', why: 'a JSX attribute' },
	{ at: ['app.tsx', "<UI.But|ton"], ...rename, expect: '"displayName":"Button"', why: 'a property in a tag name' },
	{ at: ['app.tsx', "<Pan|el"], ...rename, expect: '"displayName":"Panel"', why: 'a component: both tags and the import' },
	{ at: ['app.tsx', "<d|iv"], ...rename, expect: '"displayName":"div"', why: 'the two tags of an element' },
	{ at: ['legacy.cjs', "{ ze|ro }"], ...rename, expect: '"displayName":"zero"', why: 'a require() binding in JavaScript' },

	// ── the text before and after a new name: every kind of place, with aliases and without ──
	...[
		['renamed.ts', '[cou|nt, setCount]', '"displayName":"count"', 'an element of an array has no name to keep: `const [count: next]` is not JavaScript'],
		['renamed.ts', 'setCount(cou|nt)', '"displayName":"count"', 'from a use; the import, the export and App.vue keep the name by an alias'],
		['renamed.ts', '[[de|ep]', '"displayName":"deep"', 'an array in an array'],
		['renamed.ts', '{ ins|ide }]', '"displayName":"inside"', 'an object in an array'],
		['renamed.ts', '[ent|ry, amount]', '"displayName":"entry"', 'in the head of a loop'],
		['renamed.ts', 'take([he|ad', '"displayName":"head"', 'a parameter'],
		['renamed.ts', '...ta|il]', '"displayName":"tail"', 'the rest of an array'],
		['renamed.ts', '{ opt|ion, ...others }', '"displayName":"option"', 'an object in a parameter'],
		['renamed.ts', '...oth|ers }', '"displayName":"others"', 'the rest of an object'],
		['renamed.ts', 'source = { pro|p: 1', '"displayName":"prop"', 'a property: the variable that takes its name stays'],
		['renamed.ts', "const { pro|p, 'kebab", '"displayName":"prop"', 'a variable: the property stays'],
		['renamed.ts', 'let assig|ned', '"displayName":"assigned"', 'a variable: the shorthand property stays'],
		['renamed.ts', 'shorthand.assig|ned', '"displayName":"assigned"', 'a shorthand property: the variable stays'],
		['renamed.ts', "'seven', 'keb|ab-case'", `"displayName":"'kebab-case'"`, 'a name in quotes'],
		['renamed.ts', "1, |7: 'seven'", '"displayName":"7"', 'a number: `source[7]` needs quotes around the new name'],
		['renamed-use.ts', 'import { cou|nt', '"displayName":"count"', 'an import'],
		['renamed-use.ts', 'as deep|er }', '"displayName":"deeper"', 'an alias that is there'],
		['renamed-use.ts', '{ ins|ide } from', '"displayName":"inside"', 'an export from another module'],
		['renamed-use.ts', 'export { cou|nt, count', '"displayName":"count"', 'an export'],
		['renamed-use.ts', 'as cou|nted', '"displayName":"counted"', 'the name of an export'],
		['renamed.cjs', 'const ma|de', '"displayName":"made"', '`module.exports = { made }` keeps the exported name'],
		['renamed.cjs', '[fir|st]', '"displayName":"first"', 'an element of an array in JavaScript'],
		['App.vue', '[sho|wn, setShown]', '"displayName":"shown"', 'an element of an array in a component'],
		['App.vue', 'const { si|ze }', '"displayName":"size"', 'a variable from an object in a component'],
		['App.vue', 'import { cou|nt', '"displayName":"count"', 'an import in a component'],
	].flatMap(([file, text, expect, why]) => [true, false].map(on => ({ at: [file, text], ask: 'rename', prefs: { providePrefixAndSuffixTextForRename: on }, expect, why }))),
	{ at: ['renamed.ts', 'source[|7]'], ...rename, prefs: { ...vscode, quotePreference: 'single' }, expect: `"prefixText":"'"`, why: 'the quotes that the editor asks for' },
	{ at: ['renamed-use.ts', 'numbered[|9]'], ...rename, prefs: { ...vscode, quotePreference: 'double' }, expect: '"prefixText":"\\""', why: 'the quotes that the editor asks for' },
	{ at: ['renamed-use.ts', 'numbered[|9]'], ...rename, prefs: { ...vscode, quotePreference: 'auto' }, expect: `"prefixText":"'"`, why: 'the quotes of the imports in the file' },

	// ── a new name in strings and comments, where the editor asks for them ──
	...[
		['mentions.ts', 'const par|cel ='],
		['mentions.ts', '/, "par|cel": 1'],
		['mentions-use.tsx', '{par|cel}'],
		['mentions.ts', "'util', ut|il]"],
	].flatMap(at => [[true, false], [false, true], [true, true]].map(([findInStrings, findInComments]) => ({ at, ask: 'rename', args: { findInStrings, findInComments }, expect: '"canRename":true', why: 'the words in strings, in comments, or in both' }))),

	// ── the text around a reference, which an editor shows with it ──
	...[
		['around.ts', "import * as all from './around|-from'", 'a module: the whole import or export, the statement of `import()` and of `require`'],
		['around.ts', 'const it|em of', 'the head of a loop'],
		['around.ts', '{ fie|ld; }', 'the head of a loop, from a use'],
		['around.ts', 'let he|ld', 'the head of a loop that assigns'],
		['around.ts', '[a|ll.name', 'a computed name: the property'],
		['around.cjs', '= fr|om;\nmodule', 'an assignment to `module.exports`'],
	].flatMap(([file, text, why]) => [references, rename].map(request => ({ at: [file, text], ...request, expect: '"contextStart":', why }))),
	{ at: ['around.ts', "['p|ar' + 'ts']"], ...references, expect: '"contextStart":', why: 'a string in a computed name: the property' },

	// ── auto-imports ──
	{ at: ['equals/use.ts', '\nme|'], ...autoImport, expect: ['"kind":"function","kindModifiers":"declare","name":"callMe"', '"kind":"class","kindModifiers":"declare","name":"ClassMe"', '"kind":"function","kindModifiers":"","name":"plainMe"', '"kind":"alias","kindModifiers":"","name":"aliasMe"', '"name":"nameMe"', '"name":"noNameMe"'], why: 'the icon: `export = f` is what `f` is, a name of an export list is an alias; the name: a default export without one has that of its file' },
	// Ledger(ts7-auto-import-re-exports)
	...['./all', './one'].map(ts7 => ({ at: ['again/use.ts', '\noffer|'], ...autoImport, expect: '"source":"./origin"', ts7, why: 'every file that exports the name is offered; stock offers one of them' })),

	// ── a file that the project does not hold: an error that says so, not an empty answer ──
	...[
		['rename', 'export const ot|her'],
		['references-full', 'export const ot|her'],
		['quickinfo', 'export const ot|her'],
		['definitionAndBoundSpan', 'export const ot|her'],
		['signatureHelp', 'map(|n'],
		['implementation', 'export const ot|her'],
	].map(([ask, at]) => ({ at: ['other/other.ts', at], ask, args: { projectFileName: path.join(dir, 'tsconfig.json') }, expect: "Could not find source file: '/other/other.ts'.", why: 'the client asked the wrong project' })),

	// ── the documentation of a member that overrides another one ──
	{ at: ['docs.ts', "new Brush().dr|aw"], ask: 'quickinfo', expect: ['Draws.', '"name":"deprecated"'], why: 'the tags are inherited with the text' },
	{ at: ['docs.ts', "new Brush().draw(|1)"], ...invoked, expect: ['Draws.', '"name":"deprecated"'], why: 'in signature help too' },
	{ at: ['docs.ts', "Brush.al|l"], ask: 'quickinfo', expect: ['The pens.', '"name":"internal"'], why: 'a static member' },

	// ── signature help ──
	{ at: ['types.ts', "Pick<|Square"], ...typed('<'), expect: ['"argumentIndex":0', '"name":"K"', '"text":"keyof"'], why: 'the type parameters of an alias, as soon as `<` is typed' },
	{ at: ['open.ts', "Pick<|"], ...typed('<'), expect: '"name":"K"', why: 'before anything else is typed' },
	{ at: ['types.ts', "Square, 's|ide'"], ...invoked, expect: ['"argumentIndex":1', '"argumentCount":2'], why: 'the second type argument' },
	{ at: ['types.ts', "let box: Box<|number"], ...invoked, expect: ['"name":"U"', 'A box.'], why: 'an interface, with its documentation' },
	{ at: ['types.ts', "Array<Box<|string"], ...invoked, expect: '"name":"U"', why: 'the innermost list' },
	{ at: ['types.ts', "extends Base<|number"], ...invoked, expect: '"text":"S"', why: 'a comment on a type parameter is not a part of its name' },
	{ at: ['types.ts', "new Map<|string"], ...invoked, expect: '"name":"V"', why: 'the type arguments of a call' },
	{ at: ['types.ts', "shape.area(|)"], ...invoked, expect: '"argumentCount":0', why: 'an empty list ends before its parenthesis' },
	{ at: ['types.ts', "tag`a${|1}"], ...invoked, expect: '"argumentIndex":1', why: 'a tagged template ends with its backtick' },
	{ at: ['app.tsx', "<Panel |title"], ...invoked, expect: '"argumentCount":1', why: 'the attributes of a component' },
	{ at: ['types.ts', "generic<'a', number>(|'a'"], ...invoked, expect: ['"argumentIndex":0', '"text":"k"'], why: 'a call with type arguments' },
	{ at: ['types.ts', "over(|'a')"], ...typed('('), expect: ['"argumentCount":1', '"selectedItemIndex":0'], why: 'overloads: the one that the argument selects' },
	{ at: ['types.ts', "over(1, |true)"], ...typed(','), expect: ['"argumentIndex":1', '"selectedItemIndex":1'], why: 'overloads: the next argument' },
	{ at: ['types.ts', "rest(1, 2, |3)"], ...invoked, expect: ['"isVariadic":true', 'the first'], why: 'a rest parameter, and the documentation of a parameter' },
	{ at: ['types.ts', "new Square(|1)"], ...invoked, expect: '"text":"side"', why: 'a constructor' },
	{ at: ['types.ts', "const mo|de: Mode"], ...invoked, expect: 'No content available.', why: 'nothing to show' },
	{ at: ['types.ts', "new Square(|1)"], ...invoked, ask: 'signatureHelp-full', prefs: { displayPartsForJSDoc: true }, expect: '"tags":[]', why: 'without tags there is an empty list' },
	// TypeScript 7 does not count the parameters of the function.
	{ at: ['callbacks.ts', "each((|) => {})"], ...invoked, ask: 'signatureHelp-full', expect: ['"text":"Callback"', '"length":0'], why: 'the parameters of a function that is an argument: the text of an empty list is empty' },
	{ at: ['callbacks.ts', "each((| value, name ) => {})"], ...invoked, without: ['argumentCount'], expect: '"offset":20', why: 'all of them, not the first character' },
	{ at: ['callbacks.ts', "each(( value, |name ) => {})"], ...invoked, expect: ['"argumentIndex":1', '"offset":20'], why: 'the same from the second one' },
	{ at: ['callbacks.ts', "each(function (|value) {})"], ...invoked, without: ['argumentCount'], expect: '"text":"Callback"', why: 'a function expression' },
	{ at: ['callbacks.ts', "Callback } = { on(| value, name)"], ...invoked, without: ['argumentCount'], expect: '"text":"Callback"', why: 'a method' },
	{ at: ['callbacks.ts', "Callback = (| value, name);"], ...invoked, without: ['argumentCount'], expect: '"text":"Callback"', why: 'before `=>` is typed: a parenthesis' },
	{ at: ['callbacks.ts', "Callback = ( value, |name);"], ...invoked, expect: '"text":"Callback"', why: 'and the comma in it' },

	// ── implementation ──
	{ at: ['types.ts', "interface Sha|pe"], ask: 'implementation', expect: '"file":"/types.ts"', why: 'classes and an object literal' },
	{ at: ['types.ts', "shape.ar|ea()"], ask: 'implementation', expect: '"file":"/types.ts"', why: 'from a call to the members that implement it' },
	{ at: ['types.ts', "; re|ad(): S"], ask: 'implementation', expect: '"file":"/types.ts"', why: 'an override' },
	{ at: ['paths.ts', "math').V|ec"], ask: 'implementation', expect: '"file":"/paths.ts"', why: 'an interface that nothing implements: its uses' },
	{ at: ['paths.ts', "{ c } from './co|mp'"], ask: 'implementation', expect: '"file":"/paths.ts"', why: 'an import path' },
	{ at: ['app.tsx', "<Pan|el"], ask: 'implementation', expect: '"file":"/ui.tsx"', why: 'a JSX tag' },
	{ at: ['taken/require.js', 'require("./ta|ke")'], ask: 'implementation', expect: '"file":"/taken/require.js"', ts7: 'taken/take.js', why: 'a module that JavaScript requires: TypeScript 7 also names its `module.exports`' },
	{ at: ['types.ts', "Pick<Squ|are"], ask: 'implementation', expect: '"file":"/types.ts"', why: 'a type argument' },
	// The words of the second are those of a hover. Ledger(ts7-hover-text)
	...[{ ask: 'implementation' }, { ask: 'implementation-full', without: ['displayParts'] }].flatMap(ask => [
		{ at: ['part.ts', 'interface Pa|rt'], ...ask, expect: ['"/part.ts"', '"/Part.vue"', '"/part-draft.ts"'], why: 'in the file, in a component and in a text that is not saved' },
		{ at: ['Part.vue', 'large.si|ze'], ...ask, expect: ['"/part.ts"', '"/Part.vue"', '"/part-draft.ts"'], why: 'the same, from a component' },
		{ at: ['Part.vue', 'interface Sl|ot'], ...ask, expect: '"/part.ts"', why: 'an interface of a component' },
		{ at: ['part.ts', 'import type { Sl|ot'], ...ask, expect: '"/part.ts"', why: 'the same, from its import' },
		...[
			['refers-to-source', 'type Fa|r,', 'referred'], ['refers-to-source', 'near.si|ze', 'referred'],
			// The implementation in the other project is not in the declarations. A member of it is, and its place is the one in the source.
			['refers-to-output', 'type Fa|r,', 'refers-to-output'], ['refers-to-output', 'near.si|ze', 'referred'],
		].map(([name, place, folder]) => ({ at: [`${name}/far.ts`, place], ...ask, expect: `"/${folder}/far.ts"`, why: 'what a project refers to: its source, or the declarations that were built' })),
	]),

	...['tak|en: 1', 'giv|en: 2', 'bel|ow: 3'].flatMap(place => [
		{ at: ['taken/all.ts', place], ask: 'implementation', expect: '"file":"/taken/all.ts"', why: 'a property that JavaScript takes out of what it requires: TypeScript 7 declares a variable there, no import. Asking where that import leads ended the process' },
		{ at: ['taken/all.ts', place], ...references, expect: '"file":"/taken/all.ts"', why: 'the same' },
	]),
	...['const { tak|en', '= tak|en', '{ tak|en, g', 'const giv|en', 'taken, giv|en', '{ bel|ow'].map(place => ({ at: ['taken/take.js', place], ask: 'implementation', expect: '"file":"/taken/', why: 'the same, from the file that takes it' })),

	// ── a package that is installed twice ──
	{ at: [secondCopy, "const on|ce"], ask: 'references', expect: ['"file":"/node_modules/twice/index.d.ts"', '"file":"/twice.ts"', '"file":"/lib/twice.ts"'], why: 'the file of the second copy belongs to the project: the uses of both copies' },
	{ at: [secondCopy, "const on|ce"], ask: 'quickinfo', expect: 'const once: number', why: 'the same file' },
	{ at: ['lib/twice.ts', "use = on|ce"], ask: 'definition', expect: '"file":"/node_modules/twice/index.d.ts"', why: 'the declaration is that of the first copy' },

	// ── document highlights ──
	{ at: ['types.ts', "const mo|de: Mode"], ...highlights, expect: '"kind":"writtenReference"', why: 'reads and writes' },
	{ at: ['types.ts', "Pick<Squ|are"], ...highlights, expect: '"kind":"reference"', why: 'a type argument' },
	{ at: ['types.ts', "Pick<Square, 'si|de'"], ...highlights, expect: '"kind":"reference"', why: 'a property named in a type argument' },
	{ at: ['types.ts', "type Mode = 'o|n'"], ...highlights, expect: '"kind":"reference"', why: 'a string literal type' },
	{ at: ['types.ts', "brea|k loop"], ...highlights, expect: '"kind":"none"', why: 'keywords: the loop of a break' },
	{ at: ['types.ts', "{ ret|urn 1; } else"], ...highlights, expect: '"kind":"none"', why: 'keywords: the returns of a function' },
	{ at: ['types.ts', "i|f (n)"], ...highlights, expect: '"kind":"none"', why: 'keywords: if and else' },
	{ at: ['paths.ts', "{ c } from './co|mp'"], ...highlights, expect: '"kind":"reference"', why: 'an import path' },
	{ at: ['paths.ts', "c as aga|in"], ...highlights, expect: '"file":"/paths.ts"', why: 'an export specifier' },
	{ at: ['app.tsx', "<d|iv"], ...highlights, expect: '"file":"/app.tsx"', why: 'an intrinsic element' },
	{ at: ['app.tsx', "<Button la|bel={label}"], ...highlights, expect: '"file":"/app.tsx"', why: 'a JSX attribute' },

	{ at: ['augment.ts', "from 'st|ar'"], ...highlights, expect: ['"file":"/augment.ts"', '"file":"/augment-only.ts"'], why: 'a package and the modules that add to it' },
	{ at: ['augment.ts', "module 'st|ar'"], ...highlights, expect: ['"file":"/augment.ts"', '"file":"/augment-only.ts"'], why: 'the same from the declaration' },
	{ at: ['augment-only.ts', "module 'st|ar'"], ask: 'documentHighlights', args: { filesToSearch: [path.join(dir, 'augment-only.ts')] }, expect: '"file":"/augment-only.ts"', why: 'a file that only declares' },
	{ at: ['directive.ts', 'types="|star"'], ...highlights, expect: '"file":"/directive.ts"', why: 'the start of a types reference' },
	{ at: ['directive.ts', 'types="sta|r"'], ...highlights, expect: '"file":"/directive.ts"', why: 'inside a types reference' },
	{ at: ['doc.cjs', '{ St|ar }'], ...highlights, expect: '"file":"/doc.cjs"', why: 'a name in @import' },
	{ at: ['doc.cjs', "from 'st|ar'"], ...highlights, expect: '"file":"/doc.cjs"', why: 'the package in @import' },
	{ at: ['doc.cjs', '@type St|ar'], ...highlights, expect: '"file":"/doc.cjs"', why: 'a name in @type' },
	{ at: ['use.ts', 'def|ault as'], ...highlights, expect: '"file":"/comp.ts"', why: 'the keyword in an import is the default export' },
	{ at: ['use.ts', 'as com|p3'], ...highlights, expect: '"file":"/use.ts"', why: 'the local name' },
	{ at: ['use.ts', 'new Ma|de'], ...highlights, expect: ['"file":"/made.ts"', '"file":"/use.ts"'], why: 'a class exported by `export { }`' },

	// ── a byte order mark ──
	...['class Mar|ked', 'twi|ce() {', 'const si|gn', 'const mar|ked'].flatMap(place => ['quickinfo', 'definitionAndBoundSpan', 'references', 'rename', 'implementation'].map(ask => (
		{ at: ['marked.ts', place], ...ask === 'references' ? references : { ask }, expect: '"start"', why: 'the byte order mark is a character of the text, so each place is behind it' }
	))),
	{ at: ['marked.ts', 'const|ructor('], ...references, expect: '"start"', why: 'the client took the mark off its copy of the text, and did not find the keyword there' },
	{ at: ['marked.ts', 'const|ructor('], ask: 'implementation', expect: '"start"', why: 'the same' },
	{ at: ['marked.ts', "const sign = |'"], ask: 'getEditsForRefactor', args: { refactor: 'Extract Symbol', action: 'function_scope_0', startLine: 6, startOffset: 23, endLine: 6, endOffset: 43 }, expect: 'newFunction', why: 'the edits have their places in the text with the mark' },
	{ at: ['marked.ts', 'si|gn.length'], ask: 'quickinfo', expect: '\uFEFFsign', why: 'a string that begins with the mark' },

	{ at: ['written.js', 'exports.se|cond'], ask: 'getCombinedCodeFix', args: ({ file }) => ({ scope: { type: 'file', args: { file } }, fixId: 'inferFromUsage' }), expect: '"changes":[]', why: 'TypeScript 7 reports another error for the name, and its fix took the assignment for a statement' },

	// ── references ──
	{ at: ['use.ts', 'def|ault as'], ...references, expect: '"file":"/comp.ts"', why: 'the keyword in an import is the default export' },
	{ at: ['use.ts', 'as com|p3'], ...references, expect: '"file":"/use.ts"', why: 'the local name' },
	{ at: ['use.ts', 'new Ma|de'], ...references, expect: ['"file":"/made.ts"', '"file":"/use.ts"'], why: 'a class exported by `export { }`' },
	{ at: ['use.ts', 'new Ma|de'], ask: 'implementation', expect: '"file":"/made.ts"', why: 'the same' },
	{ at: ['use.ts', 'new Ma|de'], ask: 'rename', expect: ['"file":"/made.ts"', '"file":"/use.ts"'], why: 'the same' },
	{ at: ['whole/use.ts', "'o|ne'"], ask: 'implementation', expect: '"start":{"line":2,"offset":1}', why: 'the name of a module with an `export =`: the word `export` is one of its places' },
	{ at: ['whole/use.ts', "import('t|wo')"], ask: 'implementation', expect: '"start":{"line":2,"offset":1}', why: 'the same' },

	...[`{ '&': '&amp;', '"|':`, `escapes['"|']`, `"'|": '&#39;'`, `escapes["'|"]`].flatMap(place => [
		{ at: ['quotes.ts', place], ...references, expect: '"file":"/quotes.ts"', why: 'a property whose name is a quote: one quote is no name between quotes. Asking for its uses ended the process' },
		{ at: ['quotes.ts', place], ask: 'rename', expect: '"file":"/quotes.ts"', why: 'the same' },
	]),
	...[`'"|"': 'two'`, `escapes['"|"']`, `'"|q"': 'quoted'`, `escapes['"|q"']`].flatMap(place => [
		{ at: ['quotes.ts', place], ...references, expect: '"refs":[]', why: 'a name between two quotes is taken for that of a module, also by TypeScript 6' },
		{ at: ['quotes.ts', place], ask: 'rename', expect: '"locs":[]', why: 'the same' },
	]),

	// TypeScript 6 itself fails at the uses of a decorator that the call or the value ends with, so its hover is asked there.
	...[['argument', 'dec(@de|c);'], ['value', '= @de|c function'], ['value', '[@de|c'], ['value', '1, @de|c'], ['value', 'a: @de|c']].map(([file, place]) => (
		{ at: [`misplaced/${file}.ts`, place], ask: 'quickinfo', expect: 'function dec(...args: any[]): any', why: 'a decorator where an expression has to be: the tree has it. The hover ended the process' }
	)),
	...[['argument', '1, @de|c'], ['argument', '(ext|ra)'], ['value', '= @de|c ()']].flatMap(([file, place]) => ['quickinfo', 'definitionAndBoundSpan', 'references', 'rename', 'implementation'].map(ask => (
		{ at: [`misplaced/${file}.ts`, place], ...ask === 'references' ? references : { ask }, expect: '"start"', why: 'the same' }
	))),

	// ── hover ──
	{ at: ['types.ts', 'function re|st('], ask: 'quickinfo', expect: ['function rest(first: number, ...others: number[]): number', 'Sums.'], why: 'a name' },
	{ at: ['text.ts', '*/ i|d: string'], ask: 'quickinfo', expect: '(parameter) id: string', why: 'a parameter' },
	...['/** le|ft */', '/** rig|ht */'].map(at => ({ at: ['text.ts', at], ask: 'quickinfo', expect: nothing, why: 'the comment of a parameter, also after its name was asked for' })),
	...['`$|{id}', '{id}|:', '{id}:|$', '{tail}|!', '!|`'].map(at => ({ at: ['text.ts', at], ask: 'quickinfo', expect: nothing, why: 'the text and the signs of a template are not the value next to them' })),
	{ at: ['use.ts', '|import { Made }'], ask: 'quickinfo', expect: nothing, why: 'the keyword of an import' },
	...Object.entries({
		"['a| b']": "(property) ['a b']: number", "['k|k']": "(property) ['kk']: number", "'c| d'": "(property) 'c d': number", "'fo|o'": "(property) 'foo': number",
		'[|0]': '(property) [0]: number', '[ke|y]': 'const key: \\"key\\"', 'pla|in': '(property) plain: number',
	}).map(([at, expect]) => ({ at: ['names.ts', at], ask: 'quickinfo', expect, why: 'a name is printed as it is written' })),
	...['names.ts', 'other/names.ts'].flatMap(file => [
		{ at: [file, 'const opt|ional'], ask: 'quickinfo', expect: 'bar?: number', why: 'an optional property keeps its question mark, with and without noUncheckedIndexedAccess' },
		{ at: [file, 'type Hand|ler'], ask: 'quickinfo', expect: '`on${Capitalize<string>}`', why: 'a template type keeps its text' },
		{ at: [file, 'const hand|ler'], ask: 'quickinfo', expect: '`on${Capitalize<string>}`', why: 'the same where it is used' },
	]),

	// ── errors and their fixes ──
	{ at: ['unused.ts', '|{ info } ='], ask: 'suggestionDiagnosticsSync', expect: ['"code":6133', '"start":{"line":1,"offset":7}'], why: 'the only name of a pattern: the error is at the whole pattern' },
	{ at: ['typo.tsx', '|classNam='], ask: 'semanticDiagnosticsSync', expect: "Did you mean 'className'?", why: 'a JSX attribute with a typo' },
	{ at: ['typo.tsx', '|classNam='], ...fix(2322), expect: '"newText":"className"', why: 'and its fix' },
	{ at: ['arrow.ts', 'const |identity'], ask: 'semanticDiagnosticsSync', expect: '"code":2322', why: 'a generic function without its return' },
	{ at: ['arrow.ts', 'const |identity'], ...fix(2322), expect: '"fixName":"returnValueCorrect"', why: 'and its fix' },

	// ── completion ──
	...[['Known', './promoted'], ['Unknown', './nowhere']].flatMap(([known, from]) => [['Default', 'import declaration'], ['Named', `import of 'Named${known}'`], ['All', 'import declaration']].map(([form, what]) => (
		{ at: ['promote.ts', `\n${form}|${known};`], ask: 'completionEntryDetails', args: { entryNames: [{ name: form + known, source: 'TypeOnlyAlias/' }] }, expect: `Remove 'type' from ${what} from \\"${from}\\"`, why: 'the import says `type` itself, whether the module is found or not' }))),
	{ at: ['types.ts', "shape.|area()"], ...completion, expect: ['"isMemberCompletion":true', '"name":"area"'], why: 'members' },
	{ at: ['types.ts', "Shape = { |name: 'lit"], ...completion, expect: '"name":"name"', why: 'the properties that an object literal can have' },
	{ at: ['types.ts', "Pick<|Square"], ...completion, expect: '"name":"Square"', why: 'a type argument' },
	{ at: ['types.ts', "generic<|'a'"], ...completion, expect: '"name":"Square"', why: 'a type argument of a call' },
	{ at: ['types.ts', "new |Square(1)"], ...completion, expect: '"name":"Square"', why: 'an expression' },
	{ at: ['types.ts', "const mode: Mode = '|on'"], ...completion, expect: ['"name":"off"', '"commitCharacters":[]'], why: 'no character accepts a string: it can be a part of it' },
	{ at: ['types.ts', "Pick<Square, '|side'"], ...completion, expect: ['"name":"area"', '"commitCharacters":[]'], why: 'a property named in a type argument' },
	{ at: ['types.ts', "break |loop"], ...completion, expect: '"kind":"label"', why: 'a label' },
	{ at: ['paths.ts', "{ |c }"], ...completion, expect: '"name":"c"', why: 'the exports of a module' },
	{ at: ['paths.ts', "import('./math').|Vec"], ...completion, expect: '"name":"Vec"', why: 'the types of an import type' },
	{ at: ['paths.ts', "{ c } from './|comp'"], ...pathCompletion, expect: ['"defaultCommitCharacters":[]', '"isNewIdentifierLocation":true', '"kindModifiers":".tsx"'], why: 'typing `.` goes on with the path, it does not accept an entry; the extension is shown' },
	{ at: ['paths.ts', "{ pkg } from '|pkg'"], ...pathCompletion, expect: ['"defaultCommitCharacters":[]', '"name":"pkg"'], why: 'the same where `./` begins' },
	{ at: ['paths.ts', "{ util } from '@/|util'"], ...pathCompletion, expect: '"name":"util.ts"', why: 'a path of `paths`' },
	{ at: ['legacy.cjs', "require('./|math')"], ...pathCompletion, expect: '"kindModifiers":".ts"', why: 'require() in JavaScript' },
	{ at: ['legacy.cjs', "zero.|toFixed()"], ...completion, ask: 'completions-full', expect: ['"name":"guess"', '"kind":"warning"', '"isFromUncheckedFile":true'], why: 'the words of a JavaScript file are guesses: an editor shows them as text, not as properties' },
	{ at: ['app.tsx', "kind=\"|big\""], ...completion, expect: ['"name":"small"', '"commitCharacters":[]'], why: 'the string of a JSX attribute' },
	{ at: ['app.tsx', "<UI.|Button"], ...completion, expect: '"name":"Button"', why: 'a property in a tag name' },
	{ at: ['app.tsx', "\t<|Panel"], ...completion, expect: '"name":"Panel"', why: 'a tag name' },
	{ at: ['app.tsx', "label={|label}"], ...completion, expect: '"name":"label"', why: 'the value of a JSX attribute' },
];

/** The line and offset of the `|` of a row's text. */
function place([name, marked]) {
	const [before, after, ...more] = marked.split('|');
	const [start, ...again] = files[name].split(before + after);
	assert(after !== undefined && !more.length && again.length === 1, `${name}: \`${marked}\` is not one place`);
	const lines = (start + before).split('\n');
	return { file: path.join(dir, name), line: lines.length, offset: lines.at(-1).length + 1 };
}

// Places have no order, and an editor sorts completions itself; every other list
// is in the order in which it is shown.
function ordered(value, without = []) {
	if (!value || typeof value !== 'object') return value;
	if (!Array.isArray(value)) return Object.fromEntries(Object.keys(value).filter(k => !without.includes(k)).sort().map(k => [k, ordered(value[k], without)]));
	const list = value.map(v => ordered(v, without));
	return value.every(v => v?.start || v?.file || v?.sortText) ? list.sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1) : list;
}

const rows = table.filter(row => JSON.stringify(row).includes(process.argv[2] ?? ''));
const requests = rows.map(row => {
	const at = place(row.at);
	// A code fix is asked for a span: this one is empty.
	return { ...at, startLine: at.line, startOffset: at.offset, endLine: at.line, endOffset: at.offset, ...typeof row.args === 'function' ? row.args(at) : row.args };
});

async function answers(tsserverPath, env) {
	const lib = path.dirname(fs.realpathSync(tsserverPath));
	const preferences = Object.fromEntries(rows.flatMap(row => Object.keys(row.prefs ?? {})).map(key => [key, null]));
	return withTsserver({ tsserverPath, args: ['--disableAutomaticTypingAcquisition', '--globalPlugins', '@vue/typescript-plugin', '--pluginProbeLocations', path.join(resolveVolarRoot(), 'packages/language-server')], env }, async ({ send }) => {
		const opened = await send('updateOpen', { openFiles: open.map(f => ({ file: path.join(dir, f), fileContent: files[f], projectRootPath: dir })) });
		assert(opened.success, opened.message);
		const out = [];
		for (const [i, row] of rows.entries()) {
			await send('configure', { preferences: { ...preferences, ...row.prefs } });
			const r = await send(row.ask, requests[i]);
			const text = JSON.stringify(r.success ? ordered(r.body, row.without) : r.message.split('\n')[0]) ?? 'no answer';
			out.push(text.replaceAll(dir, '').replaceAll(lib, 'lib'));
		}
		return out;
	});
}

/** What pristine TypeScript 7.1.2 answers over LSP to the rows that say it differs from stock. */
async function pristineAnswers(rows) {
	const method = { rename: 'textDocument/prepareRename', completionInfo: 'textDocument/completion' };
	const server = spawn(pristineTsc(), ['--lsp', '--stdio'], { cwd: dir, stdio: ['pipe', 'pipe', 'ignore'] });
	const answered = new Map();
	const write = message => {
		const text = JSON.stringify({ jsonrpc: '2.0', ...message });
		server.stdin.write(`Content-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
	};
	let input = Buffer.alloc(0);
	server.stdout.on('data', chunk => {
		input = Buffer.concat([input, chunk]);
		for (let head; (head = input.indexOf('\r\n\r\n')) >= 0;) {
			const end = head + 4 + Number(/Content-Length: (\d+)/i.exec(input.subarray(0, head))[1]);
			if (input.length < end) return;
			const message = JSON.parse(input.subarray(head + 4, end));
			input = input.subarray(end);
			if (!message.method) answered.get(message.id)(message.error ?? message.result);
			else if (message.id !== undefined) write({ id: message.id, result: null });
		}
	});
	const ask = (method, params) => new Promise((resolve, reject) => {
		server.on('exit', code => reject(new Error(`pristine tsc --lsp ended with ${code} during ${method}`)));
		answered.set(answered.size, resolve);
		write({ id: answered.size - 1, method, params });
	});
	const uri = file => pathToFileURL(file).href;
	try {
		await ask('initialize', { processId: process.pid, rootUri: uri(dir), capabilities: {} });
		write({ method: 'initialized', params: {} });
		for (const f of open) write({ method: 'textDocument/didOpen', params: { textDocument: { uri: uri(path.join(dir, f)), languageId: 'typescript', version: 1, text: files[f] } } });
		const out = [];
		for (const row of rows) {
			const { file, line, offset } = place(row.at);
			out.push(JSON.stringify(await ask(method[row.ask] ?? `textDocument/${row.ask}`, { textDocument: { uri: uri(file) }, position: { line: line - 1, character: offset - 1 } })) ?? 'no answer');
		}
		return out;
	} finally {
		server.removeAllListeners('exit');
		server.kill();
	}
}

const stock = await answers(stockPath, process.env);
const tnb = await answers(tnbPath, tnbHarnessEnv());
const differing = rows.filter(row => row.ts7);
const pristine = differing.length ? await pristineAnswers(differing) : [];
let failed = 0;
rows.forEach((row, i) => {
	const wrong = [row.expect].flat().filter(text => !stock[i].includes(text)).map(text => `stock's answer lacks ${text}`);
	if (!row.ts7) {
		if (tnb[i] !== stock[i]) wrong.push("TNB's answer is not stock's");
	} else {
		const seven = pristine[differing.indexOf(row)];
		if (!tnb[i].includes(row.ts7)) wrong.push(`TNB's answer lacks ${row.ts7}`);
		if (!seven.includes(row.ts7)) wrong.push(`TypeScript 7.1.2's answer lacks ${row.ts7}: ${seven}`);
	}
	if (!wrong.length) return;
	failed++;
	console.log(`FAIL ${row.ask} ${row.at.join(' ')}\n  why    ${row.why}\n  ${wrong.join('\n  ')}\n  stock  ${stock[i]}\n  tnb    ${tnb[i]}`);
});
console.log(`${rows.length} rows, ${failed} failed`);
process.exit(failed || !rows.length ? 1 : 0);
