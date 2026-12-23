#!/usr/bin/env node
/**
 * Witness: the nodes that checker.typeToTypeNode and its siblings return are
 * nodes of stock's factory, equal to stock's: the same tree, the same text when
 * printed into the user's file, the same edits of the quick fixes that insert
 * them. They used to be parsed from printed text, with positions in a made-up
 * file: a printer that writes into a file took every string literal from those
 * positions of that file (`"abc"` came out as `t s1: `), and the parentheses of
 * `readonly ("y" | "z")[]` and `(() => void)[]` were lost, so the type itself
 * was another one.
 *
 * Usage: STOCK_TSSERVER_PATH=... node tools/triage-node-builder-text.mjs
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = `
declare let double: "abc";
declare let escaped: 'q"uo\\'te\\n';
declare let astral: "\\u00e9\\u{1F600}";
declare let readonlyUnion: readonly ("y" | "z")[];
declare let functions: (() => void)[];
declare let functionOr: (() => void) | string;
declare let constructors: (new () => Date)[];
declare let abstractConstructor: abstract new (x: "k") => void;
declare let labelled: [a: "x", b?: number, ...rest: string[]];
declare let readonlyTuple: readonly ["x", 1];
declare let numbers: -1 | 1.5 | 10n;
declare let empty: { a: {}; b: [] };
declare let members: { "a-b": "v"; readonly c?: "w"; m?(x: "l"): "r"; [k: string]: unknown };
declare let conditional: <T>(x: T) => T extends string ? "a" : ("b" | "c")[];
declare let inferred: <T>(x: T) => T extends (infer U extends string)[] ? U : never;
declare let template: \`a\${string}b\${number}\`;
declare let indexed: <T extends { a: 1 }>(x: T) => T["a"];
declare let casing: Uppercase<string>;
declare let keys: <T>(x: T) => (keyof T)[];
declare let mapped: <T>(x: T) => { readonly [K in keyof T]?: T[K] };
declare let intersection: ({ a: 1 } | { b: 2 }) & { c: "3" };
declare let predicate: (x: unknown) => x is ("p" | "q")[];
declare let assertion: (this: Date, x: unknown) => asserts x;
declare let query: typeof N.M;
declare let qualified: N.M.C<"t">[];
declare let attributes: import("dual", { with: { "resolution-mode": "import" } }).Dual[];
namespace N { export namespace M { export class C<T extends "t" | "u" = "t"> { value!: T; static s: 1 } } }
interface Shape<K extends "a" | "b"> { kind: "a" | "b"; list: readonly ("y" | "z")[]; call(x: "l", ...cb: (() => K)[]): x is "l"; [k: \`x\${string}\`]: unknown }
`;
const FIXES = `
interface Shape { kind: "a"; list: readonly ("y" | "z")[]; make(cb: (() => "x")[], o: { "a-b"?: "v" }): Promise<"r">; [k: \`x\${string}\`]: unknown }
export class Implements implements Shape {}
export const exported = { kind: "a" as const, list: ["y", "z"] as readonly ("y" | "z")[], fn: [] as (() => "x")[] };
function returned(b: boolean) { return b ? { kind: "a" as const, all: [() => "x" as const] } : undefined; }
const receiver: Shape = null!;
receiver.missing("a" as const, [] as ("y" | "z")[]);
export function extracted(b: boolean): (n: number) => "x" { return ((cb: (n: number) => "x", _: boolean) => cb)(n => "x", b && !b); }
`;

if (process.argv[2] === '--child') {
	const [, , , tsPath, dir] = process.argv;
	const isStock = tsPath !== path.join(repoRoot, 'lib', 'typescript.js');
	const ts = createRequire(import.meta.url)(tsPath);
	const files = ['types.ts', 'fixes.ts'].map(f => path.join(dir, f));
	const options = { strict: true, isolatedDeclarations: true, declaration: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, configFilePath: path.join(dir, 'tsconfig.json') };
	const service = ts.createLanguageService({
		getScriptFileNames: () => files,
		getScriptVersion: () => '1',
		getScriptSnapshot: f => fs.existsSync(f) ? ts.ScriptSnapshot.fromString(fs.readFileSync(f, 'utf8')) : undefined,
		getCurrentDirectory: () => dir,
		getCompilationSettings: () => options,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
		fileExists: ts.sys.fileExists,
		readFile: ts.sys.readFile,
	});
	const program = service.getProgram();
	const checker = program.getTypeChecker();
	const [types, fixes] = files.map(f => program.getSourceFile(f));
	const printer = ts.createPrinter({ removeComments: true });
	const { NodeBuilderFlags: F, SyntaxKind: K, SymbolFlags: S } = ts;
	const flags = F.NoTruncation | F.IgnoreErrors;
	const result = {};
	const record = (key, nodes) => {
		const tree = node => [K[node.kind], node.text ?? node.operator, ...children(node)];
		const children = node => { const list = []; ts.forEachChild(node, c => { list.push(tree(c)); }); return list; };
		const placed = [];
		const walk = node => { if (node.pos !== -1 || node.end !== -1 || node.parent) placed.push(K[node.kind]); ts.forEachChild(node, walk); };
		for (const node of [nodes].flat()) walk(node);
		result[key] = [nodes].flat().map(node => ({ text: printer.printNode(ts.EmitHint.Unspecified, node, types), tree: tree(node) }));
		// Stock reuses nodes of the enclosing file, with their positions there.
		if (placed.length && !isStock) result[key].push({ placedInAFile: placed });
	};
	const typeOf = name => {
		for (const s of types.statements) if (ts.isVariableStatement(s) && s.declarationList.declarations[0].name.text === name) return checker.getTypeAtLocation(s.declarationList.declarations[0].name);
	};
	for (const s of types.statements) {
		if (!ts.isVariableStatement(s)) continue;
		const { name } = s.declarationList.declarations[0];
		record(name.text, checker.typeToTypeNode(checker.getTypeAtLocation(name), undefined, flags));
	}
	record('single quotes', checker.typeToTypeNode(typeOf('readonlyUnion'), undefined, flags | F.UseSingleQuotesForStringLiteralType));
	record('import attributes', checker.typeToTypeNode(typeOf('attributes'), types, flags | F.UseFullyQualifiedType));
	record('multiline', checker.typeToTypeNode(typeOf('members'), undefined, flags | F.MultilineObjectLiterals));

	const shape = types.statements.find(ts.isInterfaceDeclaration);
	const call = shape.members.find(ts.isMethodSignature);
	const signature = checker.getSignatureFromDeclaration(call);
	for (const kind of ['MethodDeclaration', 'MethodSignature', 'FunctionDeclaration', 'FunctionExpression', 'ArrowFunction', 'FunctionType', 'CallSignature']) {
		record(`signature ${kind}`, checker.signatureToSignatureDeclaration(signature, K[kind], shape, flags));
	}
	record('predicate', checker.typePredicateToTypePredicateNode(checker.getTypePredicateOfSignature(signature), shape, flags));
	record('parameter', checker.symbolToParameterDeclaration(checker.getSymbolAtLocation(call.parameters[1].name), shape, flags));
	record('type parameter', checker.typeParameterToDeclaration(checker.getTypeAtLocation(shape.typeParameters[0]), shape, flags));
	record('type parameters', [...checker.symbolToTypeParameterDeclarations(checker.getSymbolAtLocation(shape.name), shape, flags)]);
	record('index signature', checker.indexInfoToIndexSignatureDeclaration(checker.getIndexInfosOfType(checker.getTypeAtLocation(shape))[0], shape, flags));
	const qualified = types.statements.find(s => ts.isVariableStatement(s) && s.declarationList.declarations[0].name.text === 'qualified').declarationList.declarations[0].type.elementType;
	const C = checker.getSymbolAtLocation(qualified.typeName);
	record('entity name', checker.symbolToEntityName(C, S.Type, undefined, flags));
	record('expression', checker.symbolToExpression(C, S.Value, undefined, flags));

	// The edits of every quick fix and of the return type and constant refactorings.
	const format = ts.getDefaultFormatCodeSettings('\n');
	const edits = changes => changes.flatMap(c => c.textChanges.map(t => `${t.span.start}+${t.span.length} ${t.newText}`));
	for (const d of [...service.getSemanticDiagnostics(files[1]), ...service.getSuggestionDiagnostics(files[1])]) {
		for (const fix of service.getCodeFixesAtPosition(files[1], d.start, d.start + d.length, [d.code], format, {})) {
			result[`fix ${d.code} at ${d.start} ${fix.fixName} ${fix.description}`] = edits(fix.changes);
		}
	}
	const at = fixes.text.indexOf('returned');
	const refactor = service.getEditsForRefactor(files[1], format, at, 'Infer function return type', 'Infer function return type', {});
	result['refactor return type'] = edits(refactor?.edits ?? []);
	for (const text of ['b && !b', 'n => "x"']) {
		const pos = fixes.text.lastIndexOf(text);
		const constant = service.getEditsForRefactor(files[1], format, { pos, end: pos + text.length }, 'Extract Symbol', 'constant_scope_0', {});
		result[`extract constant ${text}`] = edits(constant?.edits ?? []);
	}
	console.log(JSON.stringify(result));
	process.exit(0);
}

const stock = process.env.STOCK_TYPESCRIPT_PATH
	?? path.join(path.dirname(process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js'), 'typescript.js');
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-node-builder-')));
fs.writeFileSync(path.join(dir, 'types.ts'), TYPES);
fs.writeFileSync(path.join(dir, 'fixes.ts'), FIXES);
fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{ "compilerOptions": { "strict": true, "isolatedDeclarations": true, "declaration": true, "target": "es2022", "module": "nodenext" }, "files": ["types.ts", "fixes.ts"] }');
fs.mkdirSync(path.join(dir, 'node_modules/dual'), { recursive: true });
fs.writeFileSync(path.join(dir, 'node_modules/dual/package.json'), '{ "name": "dual", "version": "1.0.0", "exports": { "import": { "types": "./dual.d.mts" }, "require": { "types": "./dual.d.cts" } } }');
fs.writeFileSync(path.join(dir, 'node_modules/dual/dual.d.mts'), 'export interface Dual { from: "import" }\n');
fs.writeFileSync(path.join(dir, 'node_modules/dual/dual.d.cts'), 'export interface Dual { from: "require" }\n');
const run = tsPath => {
	const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', tsPath, dir], { encoding: 'utf8' });
	const line = r.stdout.split('\n').find(l => l.startsWith('{'));
	if (r.status !== 0 || !line) {
		console.error(`FAIL ${tsPath} exited ${r.status ?? r.signal}\n${r.stderr.slice(-3000)}`);
		process.exit(1);
	}
	return JSON.parse(line);
};
const [expected, got] = [run(stock), run(path.join(repoRoot, 'lib', 'typescript.js'))];
fs.rmSync(dir, { recursive: true, force: true });
// Wrong for another reason than the nodes compared here; an entry that no longer differs fails.
const KNOWN = [
	// The interface is reached through a type's symbol, whose declarations are
	// decoded nodes without tokens: the file seems to use no semicolons.
	/^fix 2339 at \d+ fixMissingMember /,
];
const stale = new Set(KNOWN);
let failed = 0;
for (const key of new Set([...Object.keys(expected), ...Object.keys(got)])) {
	const [a, b] = [expected[key], got[key]].map(v => JSON.stringify(v));
	if (a === b) continue;
	const known = KNOWN.find(k => k.test(key));
	if (known) {
		stale.delete(known);
		continue;
	}
	failed++;
	const text = v => Array.isArray(v) ? v.map(n => typeof n === 'string' ? n : n.text ?? JSON.stringify(n)).join('\n') : 'missing';
	const [ta, tb] = [text(expected[key]), text(got[key])];
	console.log(`DIFF ${key}\n  stock ${ta}\n  tnb   ${tb}${ta === tb ? `\n  tree: ${a}\n     vs ${b}` : ''}`);
}
for (const k of stale) {
	failed++;
	console.log(`STALE ${k}: no difference any more, remove it from KNOWN`);
}
console.log(`${Object.keys(expected).length} answers, ${failed} different`);
console.log(failed ? 'VERDICT: FAIL' : 'VERDICT: PASS');
process.exit(failed ? 1 : 0);
