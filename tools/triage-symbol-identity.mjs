#!/usr/bin/env node
/**
 * Witness: whichever way a tool reaches a symbol, it gets the same object as
 * with stock. Stock's services, ESLint rules and other tools compare symbols
 * with `===` and use them as Map keys: `node.symbol`, `getSymbolAtLocation`,
 * `type.symbol`, `getMergedSymbol`, a property of a type, an entry of the
 * scope. A declaration of the user's file had one symbol from the host's binder
 * and one from Go's, and which one a tool got depended on the way: "Move to
 * file" left out imports, and @typescript-eslint/no-unnecessary-qualifier never
 * reported.
 *
 * Completions are asked with and without auto-imports: with both the symbols and
 * the auto-imports the request threw. Of an auto-import only the name and the
 * module are compared, for TypeScript 7 gives it no symbol.
 *
 * The program has every kind of declaration, merged ones across files, an
 * augmentation, `declare global` and JavaScript; one file exists only in the
 * editor. One is a declaration file that nobody opened, so its nodes are not
 * the host's: there, `node.symbol` of a call signature was the symbol of the
 * construct signature beside it, and that of an index signature was missing.
 * Both compilers name, for every way, the first way that gave that object,
 * before and after an edit. The names have to agree, and so have the
 * declarations of each symbol. KNOWN lists the ways that do not, one by one; an
 * entry that agrees again fails.
 *
 * Usage: STOCK_TSSERVER_PATH=... node tools/triage-symbol-identity.mjs
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const FILES = {
	// Only in the editor, like the TypeScript of a .vue file.
	'm.ts': `import Def, { type Opt, helper as h, NS, Color } from './lib1';
import * as all from './lib1';
export class Box<T> extends Def { value!: T; static make() { return new Box<number>(); } constructor(private secret: string, plain = 1) { super(); this.secret; plain; } get g() { return this.value; } }
export interface Shape { a: Opt; b(x: number): string; [k: string]: unknown }
export function fn(a: number): void; export function fn(a: any) { a; }
export namespace fn { export const extra = 1; }
export enum E { A, B }
export type Alias<U> = { u: U; s: Shape };
const local = (p: Box<string>) => p.value;
let al: Alias<string>; let sh: Shape; let bx = new Box<string>('x');
al!.u; al!.s; sh!.a; sh!.b(1); bx.value; bx.g; bx.d; bx.added; fn(1); fn.extra; E.A; local(bx); h(1); NS.q; NS.deep.r; Color.Red; all.helper; all.default;
const obj = { p1: 1, m1() { return this.p1; } }; obj.p1; obj.m1();
const { p1: ren, m1 } = obj; ren; m1;
type Mapped = { [K in keyof Shape]: K }; let mp: Mapped; mp!.a;
declare global { interface Window { mine: Shape } interface GlobalI { fromM: 1 } }
window.mine; let gi: GlobalI; gi!.fromM; gi!.one; gi!.two;
namespace Outer { export type T = 1; export const x: Outer.T = 1; }
export default fn;
`,
	'lib1.ts': `export default class Def { d = 1; }
export interface Opt { o: number }
export function helper(a: number) { return a; }
export namespace NS { export const q = 1; export namespace deep { export const r = 2; } }
export namespace NS { export const second = 1; }
export enum Color { Red, Green }
export { helper as again };
`,
	'aug.ts': `import './lib1';
declare module './lib1' { interface Opt { more: string } interface Extra { e: 1 } }
declare module './m' { interface Box<T> { added: T } }
import { Extra, Opt } from './lib1'; let ex: Extra; ex!.e; let op: Opt; op!.more; op!.o;
`,
	'g1.ts': `interface GlobalI { one: 1 }\nvar shared: GlobalI;\nfunction gfun() { return shared.one; }\n`,
	'g2.ts': `interface GlobalI { two: 2 }\nvar shared: GlobalI;\nnamespace gfun { export const z = 1; }\nshared.two; gfun(); gfun.z;\n`,
	'use.ts': `import { ctor, lit, f, K, NS } from './unopened';
ctor('x'); new ctor(1); ctor.any; lit(1); lit.nested(); f(1); new K(1).m(1); K.s(); new NS.Inner(1); NS.h();
class Sub extends K<string> { constructor() { super('a'); } }
new Sub(); new Map<string, number>().set('a', 1);
`,
	'js.js': `/** @typedef {{ t: number }} TD */\nexport class JC { constructor() { this.f = 1; } m() { return this.f; } }\nexport function jf(/** @type {TD} */ x) { return x.t; }\njf.prop = 2; jf.prop; new JC().m();\n`,
};
const UNOPENED = {
	'unopened.d.ts': `export declare class K<T = string> { constructor(a?: T); m(a: T): void; static s(): number; }
export interface Ctor { new (a: number): K<number>; (b: string): string; readonly [k: string]: any; }
export declare const ctor: Ctor;
export declare const lit: { (x: number): number; nested: () => void };
export type F = (q: number) => string;
export declare const f: F;
export declare namespace NS { class Inner { constructor(z: number); } function h(): void; }
`,
};
const OPTIONS = { strict: true, module: 'esnext', moduleResolution: 'bundler', target: 'es2022', lib: ['es2015', 'dom'], types: [], allowJs: true, checkJs: true, noEmit: true };
const IN_EDITOR_ONLY = 'm.ts';
const EDITED = 'aug.ts';
// The names that `aug.ts` declares in the two modules that it augments. TypeScript 7.1.2 keeps one module specifier
// for each file that declares an export (specifierCache in ls/autoimport/specifiers.go), so it offers each of these
// names from either module, whichever it met first: `tsc --lsp --stdio` offers `Box` from `./lib1` in some files.
const AUGMENTED = new Set(['Opt', 'Extra', 'Box']);
const AUGMENTED_MODULES = ['./lib1', './m'];

const ARROW = "stock's checker clones the symbol of an arrow function that a variable is given; TypeScript 7 hands out the binder's own";
const EXPANDO = "`jf.prop = 2` declares `prop` with the assignment in TypeScript 7, with its left side in stock";
const INHERITED = 'stock answers a copy of the inherited property for `this`, TypeScript 7 the property itself';
const NOT_IN_JS = 'TypeScript 7.1.2 does not offer it either: a completion of `tsc --lsp --stdio` in the same files at the same place';
// A completion is asked with and without auto-imports. What is known of the one is known of the other.
const BESIDE = ' (beside auto-imports)';
const KNOWN = new Map([
	["js.js:199 auto-import fn of ./m", NOT_IN_JS],
	["m.ts:566:Identifier'local' signature.declaration.symbol", ARROW],
	["declarations of m.ts:566:Identifier'local' signature.declaration.symbol", ARROW],
	["m.ts:757:Identifier'local' signature.declaration.symbol", ARROW],
	["m.ts:757:CallExpression resolvedSignature.declaration.symbol", ARROW],
	["m.ts:574:ArrowFunction node.symbol", ARROW],
	["m.ts:247 completion d", INHERITED],
	["declarations of m.ts:247 completion d", INHERITED],
	["m.ts:286 completion d", INHERITED],
	["js.js:164:PropertyAccessExpression node.symbol", EXPANDO],
	["declarations of js.js:164:PropertyAccessExpression node.symbol", EXPANDO],
	["declarations of js.js:124:Identifier'jf' property prop", EXPANDO],
]);

if (process.argv[2] === '--child') child(process.argv[3], process.argv[4]);
else main();

function child(tsPath, dir) {
	const ts = createRequire(import.meta.url)(tsPath);
	const { SymbolFlags: S, SyntaxKind: K } = ts;
	const texts = new Map(Object.entries(FILES).map(([f, text]) => [path.join(dir, f), text]));
	const options = { ...ts.convertCompilerOptionsFromJson(OPTIONS, dir).options, configFilePath: path.join(dir, 'tsconfig.json') };
	const versions = new Map();
	let projectVersion = 0;
	const service = ts.createLanguageService({
		...ts.sys,
		useCaseSensitiveFileNames: () => true,
		getProjectVersion: () => String(projectVersion),
		getCompilationSettings: () => options,
		getScriptFileNames: () => [...texts.keys()],
		getScriptKind: f => ts.getScriptKindFromFileName(f),
		getScriptVersion: f => String(versions.get(f) ?? 0),
		getScriptSnapshot: f => {
			const text = texts.get(f) ?? ts.sys.readFile(f);
			return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
		},
		fileExists: f => texts.has(f) || ts.sys.fileExists(f),
		readFile: f => texts.get(f) ?? ts.sys.readFile(f),
		getCurrentDirectory: () => dir,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
	});
	const answers = { opened: walk(service.getProgram()) };
	const edited = path.join(dir, EDITED);
	for (let i = 1; i <= 2; i++) {
		texts.set(edited, '\n' + texts.get(edited));
		versions.set(edited, i);
		projectVersion++;
		answers.edited = walk(service.getProgram());
	}
	fs.writeFileSync(1, JSON.stringify(answers));
	process.exit(0);

	function walk(program) {
		const checker = program.getTypeChecker();
		const ways = {};
		const firstWay = new Map();
		const inProgram = d => path.dirname(d.getSourceFile().fileName) === dir;
		const declarationOf = d => {
			const sf = d.getSourceFile();
			const itsTree = !texts.has(sf.fileName) || sf === program.getSourceFile(sf.fileName);
			return `${path.basename(sf.fileName)}:${d.getStart(sf)}:${K[d.kind]}${itsTree ? '' : ' (another tree)'}`;
		};
		const say = (way, get) => {
			let symbol;
			try { symbol = get(); }
			catch (e) { ways[way] = `throws ${String(e.message).split('\n')[0].replaceAll(dir, '')}`; return; }
			if (!symbol) { ways[way] = 'undefined'; return; }
			if (!firstWay.has(symbol)) {
				firstWay.set(symbol, way);
				ways[`declarations of ${way}`] = (symbol.declarations ?? []).filter(inProgram).map(declarationOf).join(', ');
			}
			ways[way] = `= ${firstWay.get(symbol)}`;
			return symbol;
		};
		for (const file of texts.keys()) {
			const sf = program.getSourceFile(file);
			const f = path.basename(file);
			say(`${f} node.symbol`, () => sf.symbol);
			say(`${f} merged(node.symbol)`, () => sf.symbol && checker.getMergedSymbol(sf.symbol));
			say(`${f} at`, () => checker.getSymbolAtLocation(sf));
			const sayNodeSymbols = (way, node) => {
				if (!node) return;
				say(`${way}.symbol`, () => node.symbol);
				say(`${way}.symbol.parent`, () => node.symbol?.parent);
				say(`${way}.parent.symbol`, () => node.parent.symbol);
			};
			const visit = node => {
				const at = `${f}:${node.getStart(sf)}:${K[node.kind]}`;
				if (node.symbol && node !== sf) {
					say(`${at} node.symbol`, () => node.symbol);
					if (node.localSymbol) say(`${at} node.localSymbol`, () => node.localSymbol);
					say(`${at} merged(node.symbol)`, () => checker.getMergedSymbol(node.symbol));
				}
				if (ts.isIdentifier(node) || ts.isStringLiteral(node) && ts.isImportDeclaration(node.parent)) visitName(node, `${at}'${node.text}'`);
				if (ts.isCallOrNewExpression(node)) sayNodeSymbols(`${at} resolvedSignature.declaration`, checker.getResolvedSignature(node).declaration);
				if (ts.isPropertyAccessExpression(node)) {
					for (const { declaration } of checker.getIndexInfosOfType(checker.getTypeAtLocation(node.expression))) sayNodeSymbols(`${at} indexInfo.declaration`, declaration);
				}
				ts.forEachChild(node, visit);
			};
			visit(sf);
			const module = sf.symbol && checker.getSymbolAtLocation(sf);
			for (const e of module ? checker.getExportsOfModule(module) : []) {
				say(`${f} export ${e.name}`, () => e);
				say(`${f} export ${e.name}.parent`, () => e.parent);
				say(`${f} member ${e.name}`, () => checker.tryGetMemberInModuleExports(e.name, module));
			}
			for (const s of checker.getSymbolsInScope(sf, S.Value | S.Type | S.Namespace | S.Alias)) {
				if (s.declarations?.some(inProgram)) say(`${f} scope ${s.name}`, () => s);
			}
			for (const m of sf.text.matchAll(/\w\.(?=\w)|;(?=\n)/g)) {
				const at = m.index + m[0].length;
				for (const includeCompletionsForModuleExports of [false, true]) {
					const completions = service.getCompletionsAtPosition(file, at, { includeSymbol: true, includeCompletionsForModuleExports });
					for (const { name, symbol, source } of completions?.entries ?? []) {
						if (source) ways[`${f}:${at} auto-import ${name} of ${AUGMENTED.has(name) && AUGMENTED_MODULES.includes(source) ? AUGMENTED_MODULES.join(' or ') : source}`] = 'offered';
						else if (symbol?.declarations?.some(inProgram)) say(`${f}:${at} completion ${name}${includeCompletionsForModuleExports ? BESIDE : ''}`, () => symbol);
					}
				}
			}
		}
		return ways;

		function visitName(node, id) {
			const symbol = say(`${id} at`, () => checker.getSymbolAtLocation(node));
			if (symbol) {
				say(`${id} at.parent`, () => symbol.parent);
				say(`${id} merged(at)`, () => checker.getMergedSymbol(symbol));
				say(`${id} root`, () => checker.getRootSymbols(symbol)[0]);
				say(`${id} exportSymbolOf(at)`, () => checker.getExportSymbolOfSymbol(symbol));
				if (symbol.flags & S.Alias) {
					say(`${id} aliased(at)`, () => checker.getAliasedSymbol(symbol));
					say(`${id} immediateAliased(at)`, () => checker.getImmediateAliasedSymbol(symbol));
				}
				say(`${id} typeOf(at).symbol`, () => checker.getTypeOfSymbol(symbol).symbol);
				if (symbol.flags & S.Type) say(`${id} declaredTypeOf(at).symbol`, () => checker.getDeclaredTypeOfSymbol(symbol).symbol);
				if (ts.isIdentifier(node)) say(`${id} resolveName`, () => checker.resolveName(node.text, node, S.Value | S.Type | S.Namespace | S.Alias, false));
			}
			const type = checker.getTypeAtLocation(node);
			say(`${id} type.symbol`, () => type.symbol);
			say(`${id} type.getSymbol()`, () => type.getSymbol());
			say(`${id} type.aliasSymbol`, () => type.aliasSymbol);
			if (type.symbol?.declarations?.every(inProgram)) {
				for (const p of checker.getPropertiesOfType(type)) {
					say(`${id} property ${p.name}`, () => p);
					say(`${id} getProperty ${p.name}`, () => type.getProperty(p.name));
					say(`${id} property ${p.name}.parent`, () => p.parent);
				}
			}
			for (const signature of type.getCallSignatures()) {
				signature.parameters.forEach((p, i) => say(`${id} signature.parameters[${i}]`, () => p));
				say(`${id} signature.declaration.symbol`, () => signature.declaration?.symbol);
				if (signature.declaration && inProgram(signature.declaration)) ways[`${id} signature.declaration`] = declarationOf(signature.declaration);
				say(`${id} signature return type.symbol`, () => signature.getReturnType().symbol);
				signature.typeParameters?.forEach((p, i) => say(`${id} signature.typeParameters[${i}].symbol`, () => p.symbol));
			}
		}
	}
}

function main() {
	const stockTsserver = process.env.STOCK_TSSERVER_PATH;
	if (!stockTsserver) throw new Error('STOCK_TSSERVER_PATH is required');
	const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-symbol-identity-')));
	const ask = tsPath => {
		const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', tsPath, dir], { encoding: 'utf8', maxBuffer: 1 << 28 });
		if (run.status !== 0) throw new Error(`${tsPath}: exit ${run.status}\n${run.stderr}`);
		return JSON.parse(run.stdout);
	};
	let stock, tnb;
	try {
		for (const [f, text] of Object.entries({ ...FILES, ...UNOPENED })) if (f !== IN_EDITOR_ONLY) fs.writeFileSync(path.join(dir, f), text);
		fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: OPTIONS }));
		stock = ask(path.join(path.dirname(stockTsserver), 'typescript.js'));
		tnb = ask(path.join(repoRoot, 'lib', 'typescript.js'));
	}
	finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}

	let ways = 0, failures = 0;
	const matched = new Set();
	for (const when of Object.keys(stock)) {
		for (const way of new Set([...Object.keys(stock[when]), ...Object.keys(tnb[when])])) {
			ways++;
			const [a, b] = [stock[when][way], tnb[when][way]];
			// The first way may itself be the one that differs: then the other
			// side has to put it with this one.
			const same = a === b || a?.startsWith('= ') && b?.startsWith('= ')
				&& tnb[when][a.slice(2)] === b && stock[when][b.slice(2)] === a;
			if (same) continue;
			const known = way.replace(BESIDE, '');
			const reason = KNOWN.get(known);
			if (reason) matched.add(known);
			else failures++;
			console.log(`${reason ? 'KNOWN' : 'DIFF '} ${when}, ${way}${reason ? ` — ${reason}` : ''}\n  stock ${a}\n  tnb   ${b}`);
		}
	}
	for (const way of KNOWN.keys()) {
		if (matched.has(way)) continue;
		failures++;
		console.log(`FAIL ${way}: stale KNOWN entry, the two sides agree`);
	}
	console.log(`triage-symbol-identity: ${ways} ways, ${failures} failures, ${matched.size} known`);
	console.log(failures ? 'VERDICT: FAIL' : 'VERDICT: PASS');
	process.exit(failures ? 1 : 0);
}
