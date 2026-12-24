#!/usr/bin/env node
/**
 * Editor requests in a small TypeScript project, TNB against stock 6.0.3.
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
 * Usage: node tools/triage-editor-requests.mjs [text of the rows to run]
 */
import assert from 'node:assert';
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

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

const files = {
	'tsconfig.json': JSON.stringify({
		compilerOptions: {
			target: 'es2022', module: 'esnext', moduleResolution: 'bundler', jsx: 'preserve', strict: true, noEmit: true, types: [],
			allowJs: true, allowArbitraryExtensions: true, allowImportingTsExtensions: true, paths: { '@/*': ['./lib/*'] },
		},
		include: ['*', 'button', 'lib'],
	}),
	// A second project: the first one does not hold its file.
	'other/tsconfig.json': '{ "compilerOptions": { "noEmit": true, "types": [] } }',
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
	'legacy.cjs': `const { zero } = require('./math');
zero.toFixed();
const guess = 1;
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
for (const [name, text] of Object.entries(files)) {
	fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
	fs.writeFileSync(path.join(dir, name), text);
}

// The files at the top are open, one of the second project, and the second copy of a package.
const secondCopy = 'lib/node_modules/twice/index.d.ts';
const open = Object.keys(files).filter(f => f === secondCopy || /^(other\/)?[^/]*(?<!\.d)\.(ts|tsx|cjs)$/.test(f));

// What VS Code sends.
const vscode = { allowRenameOfImportPath: true, providePrefixAndSuffixTextForRename: true };
const rename = { ask: 'rename', prefs: vscode };
// A module specifier has no context span in TypeScript 7's references (its LSP
// has no field for one), so TNB's locations have none.
const renamePath = { ...rename, without: ['contextStart', 'contextEnd'] };
const invoked = { ask: 'signatureHelp', args: { triggerReason: { kind: 'invoked' } } };
const typed = character => ({ ask: 'signatureHelp', args: { triggerReason: { kind: 'characterTyped', triggerCharacter: character } } });
const highlights = { ask: 'documentHighlights', args: { filesToSearch: open.map(f => path.join(dir, f)) } };
// The flags are for telemetry.
const completion = { ask: 'completionInfo', without: ['flags'] };
// TypeScript 7 always says which text a path replaces, stock only where that is
// not the word at the cursor.
const pathCompletion = { ask: 'completionInfo', without: ['flags', 'replacementSpan'] };

const table = [
	// ── rename on the path of an import ──
	// VS Code renames the file when the answer names one (fileToRename) and only
	// edits the text of the import when it does not, which breaks the import.
	{ at: ['paths.ts', "{ c } from './co|mp'"], ...renamePath, expect: ['"fileToRename":"/comp.ts"', '"kind":"module"'], why: 'the file is renamed, and the box edits the last segment only' },
	{ at: ['paths.ts', "{ button } from './but|ton'"], ...renamePath, expect: ['"fileToRename":"/button"', '"kind":"directory"'], why: 'a path to a directory renames the directory, not its index file' },
	{ at: ['paths.ts', "'./button/in|dex'"], ...renamePath, expect: '"fileToRename":"/button/index.ts"', why: 'an index file that the path names is renamed itself' },
	{ at: ['paths.ts', "{ zero } from './ma|th.js'"], ...renamePath, expect: '"fileToRename":"/math.ts"', why: 'the output extension names the source file' },
	{ at: ['paths.ts', "'./ma|th.ts'"], ...renamePath, expect: '"fileToRename":"/math.ts"', why: 'the source extension' },
	{ at: ['paths.ts', "'./ic|on.svg'"], ...renamePath, expect: '"fileToRename":"/icon.d.svg.ts"', why: 'an extension that is not of TypeScript' },
	{ at: ['paths.ts', "'./button/../co|mp'"], ...renamePath, expect: '"fileToRename":"/comp.ts"', why: 'import =' },
	{ at: ['paths.ts', "'./co|mp.js'"], ...renamePath, expect: '"fileToRename":"/comp.ts"', why: 'export { } from' },
	{ at: ['paths.ts', "* from './ma|th'"], ...renamePath, expect: '"fileToRename":"/math.ts"', why: 'export * from' },
	{ at: ['paths.ts', "import('./lib/ut|il')"], ...renamePath, expect: '"fileToRename":"/lib/util.ts"', why: 'import()' },
	{ at: ['paths.ts', "import('./ma|th').Vec"], ...renamePath, expect: '"fileToRename":"/math.ts"', why: 'an import type' },
	{ at: ['legacy.cjs', "require('./ma|th')"], ...renamePath, expect: '"fileToRename":"/math.ts"', why: 'require() in JavaScript' },
	{ at: ['paths.ts', "'@/ut|il'"], ...renamePath, expect: 'You cannot rename a module via a global import.', why: 'a path of `paths` is not relative: no file can be derived from the new text' },
	{ at: ['paths.ts', "'./mis|sing'"], ...renamePath, expect: 'You cannot rename this element.', why: 'no file, a clear refusal' },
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
	{ at: ['types.ts', "Pick<Squ|are"], ask: 'implementation', expect: '"file":"/types.ts"', why: 'a type argument' },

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

	// ── completion ──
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
const ordered = value => Array.isArray(value)
	? value.every(v => v?.start || v?.file || v?.sortText) ? value.map(ordered).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1) : value.map(ordered)
	: value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, ordered(value[k])])) : value;

const rows = table.filter(row => JSON.stringify(row).includes(process.argv[2] ?? ''));
const requests = rows.map(row => ({ ...place(row.at), ...row.args }));

async function answers(tsserverPath, env) {
	const lib = path.dirname(fs.realpathSync(tsserverPath));
	const preferences = Object.fromEntries(rows.flatMap(row => Object.keys(row.prefs ?? {})).map(key => [key, null]));
	return withTsserver({ tsserverPath, args: ['--disableAutomaticTypingAcquisition'], env }, async ({ send }) => {
		const opened = await send('updateOpen', { openFiles: open.map(f => ({ file: path.join(dir, f), fileContent: files[f], projectRootPath: dir })) });
		assert(opened.success, opened.message);
		const out = [];
		for (const [i, row] of rows.entries()) {
			await send('configure', { preferences: { ...preferences, ...row.prefs } });
			const r = await send(row.ask, requests[i]);
			const answer = r.success ? ordered(r.body) : r.message.split('\n')[0];
			const text = JSON.stringify(answer, (key, value) => row.without?.includes(key) ? undefined : value) ?? 'no answer';
			out.push(text.replaceAll(dir, '').replaceAll(lib, 'lib'));
		}
		return out;
	});
}

/** What pristine TypeScript 7.1.2 answers over LSP to the rows that say it differs from stock. */
async function pristineAnswers(rows) {
	const method = { rename: 'textDocument/prepareRename' };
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
