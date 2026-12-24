#!/usr/bin/env node
/**
 * Witness: `checker.getSymbolAtLocation(node)` answers for that node, for every
 * node and every token of a file, and so does go to definition. The bridge
 * asked for the symbol at the last character of the node instead, so that a
 * node without a symbol got the one of the name that ends there or before
 * (`f(k)` the symbol of `k`, `a + b` that of `b`, `=` that of the variable on
 * its left), and a caret on `=`, `+` or `}` went to a definition. The type of
 * a token that no question is about (`{`, `function`) was that of the node
 * around it, where stock has none.
 *
 * Usage: STOCK_TSSERVER_PATH=... node tools/triage-symbol-at-token.mjs [path/to/typescript.js]
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FILES = {
	'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'esnext', moduleResolution: 'bundler', target: 'es2022', strict: true, noEmit: true, jsx: 'preserve', types: [] }, include: ['*.ts', '*.tsx'] }),
	'b.ts': `export interface Shape { area(x?: number): number; readonly name: string }
export type Alias<T> = { [K in keyof T]: T[K] };
export default class Base<T> { constructor(public p: T) {} static made = 1; get got() { return this.p; } set got(v) { this.p = v; } }
`,
	'a.ts': `import Base, { type Shape as S, type Alias } from "./b";
import * as all from "./b";
export { Base as Again } from "./b";
import alias = all.default;
/** @see {@link Foo} */
@decorate
export class Foo<T extends S = S> extends Base<T> implements S {
	name = "n"; static #hidden = 1; declare readonly later: T["name"];
	constructor(p: T, private q = 0) { super(p); void q; }
	area(x = this.q) { const own = x + this.q * 2; return Foo.#hidden ? own : -own; }
	async *[Symbol.asyncIterator]() { yield this.name; yield* [this.name]; await null; }
	accessor on = true;
}
function decorate<C extends abstract new (...args: any) => any>(value: C, _: ClassDecoratorContext<C>): C { return value; }
export function run(this: void, s: S, { name: renamed, ...rest }: S & { more?: string[] }, ...tail: string[]): s is Foo {
	const { area, ["name"]: computed } = s, list = [area, renamed, ...tail];
	let total = 0;
	for (const each of list) if (typeof each === "string") total += each.length; else continue;
	label: while (total-- > 0) { switch (total) { case 1: break label; default: total ??= 1; } }
	try { run(s, rest as S); } catch ({ message }) { throw new Error(\`\${message} of \${computed}\`); } finally { total = +!total; }
	return s instanceof Foo || "area" in s && !!s.area?.(1);
}
export enum Color { Red, Green = Red + 1, Blue = "b".length }
export namespace NS.Inner { export const v = Color.Red; export declare function over(a: string): void; export declare function over(a: number): void; }
const object = { k: 1, "quoted": 2, 3: 3, run, method() { return new.target; }, fn: (x: number): x is 1 => x === 1, ["comp" + 1]: NS.Inner.v, ...{ spread: true } };
type Fn = <T>(x: T, ...rest: any[]) => T extends (infer U)[] ? U : \`p\${string & T}\`;
type More = typeof object["k"] | keyof typeof object | (new () => Date) | import("./b").Shape | readonly [a: 1, b?: 2] | unique symbol;
declare const key: keyof S, fn: Fn, more: More | Alias<S>;
fn<string>("x"); object[key as "k"]; object["quoted"]; (0, fn)("y"), object.k++; import("./b").then(m => m.default);
declare global { interface Array<T> { mine: T } }
declare module "./b" { interface Shape { added?: true } }
export = undefined as any;
export default object satisfies {};
`,
	'c.tsx': `declare namespace JSX { interface Element {} interface IntrinsicElements { div: { id?: string; "data-x"?: number }; "a:b": {} } interface ElementChildrenAttribute { children: {} } }
const Comp = (props: { title: string; children?: any }) => <div id={props.title} data-x={1}>text {props.children}<a:b /></div>;
const value = <><Comp title="t" {...{ title: "u" }}>{/* c */}<div></div></Comp></>;
`,
};

if (process.argv[2] === '--child') child(process.argv[3], process.argv[4]);
else parent();

function child(tsPath, dir) {
	const ts = createRequire(import.meta.url)(tsPath);
	const configPath = path.join(dir, 'tsconfig.json');
	const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(configPath, ts.sys.readFile).config, ts.sys, dir, undefined, configPath);
	const host = {
		fileExists: ts.sys.fileExists,
		readFile: ts.sys.readFile,
		readDirectory: ts.sys.readDirectory,
		directoryExists: ts.sys.directoryExists,
		getDirectories: ts.sys.getDirectories,
		useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
		getScriptFileNames: () => parsed.fileNames,
		getScriptVersion: () => '1',
		getScriptSnapshot: file => ts.sys.fileExists(file) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(file)) : undefined,
		getCurrentDirectory: () => dir,
		getCompilationSettings: () => ({ ...parsed.options, configFilePath: configPath }),
		getDefaultLibFileName: options => ts.getDefaultLibFilePath(options),
	};
	const service = ts.createLanguageService(host);
	const program = service.getProgram();
	const checker = program.getTypeChecker();
	const place = (file, start) => path.dirname(file) === dir ? `${path.basename(file)}:${start}` : 'the default library';
	// The number in the name of a private or unique symbol member is a symbol's id.
	const symbolText = symbol => symbol
		? `${String(symbol.escapedName).replace(/@?\d+(?=@|$)/, '')} ${[...new Set((symbol.declarations ?? []).map(d => place(d.getSourceFile().fileName, d.getStart())))]}`
		: 'none';
	const rows = [];
	for (const file of parsed.fileNames) {
		const sf = program.getSourceFile(file);
		const visit = (node, inTree) => {
			const id = `${path.basename(file)}:${node.getStart(sf)}-${node.end} ${ts.SyntaxKind[node.kind]} ${JSON.stringify(node.getText(sf).slice(0, 30))}`;
			if (node.kind !== ts.SyntaxKind.SyntaxList) {
				rows.push([`${id} symbol`, symbolText(checker.getSymbolAtLocation(node))]);
				if (!inTree) rows.push([`${id} type`, checker.typeToString(checker.getTypeAtLocation(node))]);
				if (!node.getChildCount(sf) && node.getWidth(sf)) {
					rows.push([`${id} definition`, (service.getDefinitionAtPosition(file, node.getStart(sf)) ?? []).map(d => place(d.fileName, d.textSpan.start)).sort().join() || 'none']);
				}
			}
			const tree = new Set(node.kind === ts.SyntaxKind.SyntaxList ? node.getChildren(sf) : []);
			if (node.kind === ts.SyntaxKind.SyntaxList) node.getChildren(sf).filter(c => !ts.isToken(c) || c.kind !== ts.SyntaxKind.CommaToken).forEach(c => tree.add(c));
			ts.forEachChild(node, c => { tree.add(c); });
			for (const c of node.getChildren(sf)) visit(c, tree.has(c));
		};
		visit(sf, true);
	}
	console.log(JSON.stringify(rows));
}

function parent() {
	const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	const stock = process.env.STOCK_TYPESCRIPT_PATH
		?? path.join(path.dirname(process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js'), 'typescript.js');
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-symbol-at-token-')));
	try {
		for (const [name, text] of Object.entries(FILES)) fs.writeFileSync(path.join(dir, name), text);
		const run = tsPath => {
			const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', tsPath, dir], { encoding: 'utf8', maxBuffer: 1 << 28 });
			if (r.status !== 0) throw new Error(`${tsPath}: ${r.stderr}`);
			return JSON.parse(r.stdout.trim().split('\n').pop());
		};
		const expected = run(stock);
		const got = run(path.resolve(process.argv[2] ?? path.join(repoRoot, 'lib', 'typescript.js')));
		const different = expected.filter(([, answer], i) => answer !== got[i][1]);
		expected.forEach(([row, answer], i) => {
			if (answer !== got[i][1]) console.log(`DIFF ${row}\n  stock ${answer}\n  tnb   ${got[i][1]}`);
		});
		console.log(`${expected.length} answers, ${different.length} different`);
		console.log(different.length ? 'FAIL' : 'PASS');
		process.exitCode = different.length ? 1 : 0;
	}
	finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}
