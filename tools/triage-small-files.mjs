#!/usr/bin/env node
/**
 * Witness: small files that have something special for the compiler. In each of
 * them, at every place of its name, the requests of an editor; and of its
 * symbols and types every method of the checker that takes one. TNB answers what
 * stock answers, and its process lives. A new case is a file in FILES.
 *
 * - A file that imports a name and also declares it: its user moves a
 *   declaration in or out, pastes the lines of an import list or takes a side of
 *   a merge. The name has two symbols in the file: the export, and one in the
 *   scope of the module, which is the import too. A tool can ask about either.
 *   The wrong one ended the process of tsserver, already for the colours of the
 *   file. Here is every kind of import with every kind of exported declaration,
 *   in both orders, and the other ways to have two symbols for a name.
 *   One difference is on purpose: the symbol in the scope that is nothing but the
 *   mark of an export has no type in stock (`type Box = any` in the details of a
 *   completion), and TNB answers for the export (B-LOCALSYM in
 *   triage-lsnav-parity). So stock is asked about the export here.
 * - A name after `@` that is not declared yet. The checker gives it the type of
 *   the function that the place needs, and that function is in no file. "Add
 *   import" ended the process, and again each time the editor started it, for the
 *   cursor was still there.
 * - Children of a component whose props are a type parameter. The property for
 *   them is in no file either, and the properties of that type threw.
 * - A parameter that nobody reads before one that is read. "Delete all unused
 *   declarations" took it out of a callback, which then got the wrong argument.
 *
 * Usage: STOCK_TSSERVER_PATH=... node tools/triage-small-files.mjs [text of the names of the files to run]
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const STOCK = path.join(path.dirname(process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js'), 'typescript.js');
const MODULES = {
	'm.ts': 'export class Box { v = 1 }\nexport const one = 1;\nexport default class Def {}\n',
	'none.ts': 'export {};\n',
};
const IMPORTS = {
	named: 'import { Box } from "./m";',
	type: 'import type { Box } from "./m";',
	'inline type': 'import { type Box } from "./m";',
	star: 'import * as Box from "./m";',
	default: 'import Box from "./m";',
	renamed: 'import { one as Box } from "./m";',
	require: 'import Box = require("./m");',
	'missing module': 'import { Box } from "./gone";',
	'missing export': 'import { Box } from "./none";',
};
const DECLARATIONS = {
	class: 'export class Box { w = 2; static s = 1 }',
	function: 'export function Box(a: number) { return a; }',
	const: 'export const Box = 2;',
	let: 'export let Box: number;',
	interface: 'export interface Box { w: 2 }',
	type: 'export type Box = { w: 2 };',
	enum: 'export enum Box { A }',
	namespace: 'export namespace Box { export const n = 1; }',
	'type namespace': 'export namespace Box { export interface I {} }',
};
const OTHERS = {
	'import, export {}': 'import { Box } from "./m";\nexport { Box };',
	'import, export {} as': 'import { Box } from "./m";\nexport { Box as Other };',
	'import, export default': 'import { Box } from "./m";\nexport default Box;',
	'import, export default class': 'import { Box } from "./m";\nexport default class Box { w = 2 }',
	'import, export default function': 'import Box from "./m";\nexport default function Box() {}',
	'import, class, export {}': 'import { Box } from "./m";\nclass Box { w = 2 }\nexport { Box };',
	'import, declare global': 'import { Box } from "./m";\ndeclare global { interface Box { g: 1 } }',
	'import, export, declare global': 'import { Box } from "./m";\nexport class Box { w = 2 }\ndeclare global { class Box { g: 1 } interface Window { Box: Box } }',
	'import, namespace': 'import { Box } from "./m";\nnamespace N { export class Box { w = 2 } import B = Box; export import C = Box; }',
	'class, export {}': 'class Box { w = 2 }\nexport { Box };',
	'export default, class': 'export default Box;\nclass Box { w = 2 }',
	'export =': 'class Box { w = 2 }\nexport = Box;',
	'export class': 'export class Box { w = 2 }',
	'export interface': 'export interface Box { w: 2 }',
	'export interface, interface': 'export interface Box { w: 2 }\ninterface Box { x: 3 }',
	'interface, export interface': 'interface Box { x: 3 }\nexport interface Box { w: 2 }',
	'export const, export type': 'export const Box = 1;\nexport type Box = 2;',
};
const USE = 'const value = Box;\nlet type: Box;\nBox;';
for (const [i, imported] of Object.entries(IMPORTS)) {
	for (const [d, declared] of Object.entries(DECLARATIONS)) {
		OTHERS[`${i} import, export ${d}`] = `${imported}\n${declared}`;
		OTHERS[`export ${d}, ${i} import`] = `${declared}\n${imported}`;
	}
}
const FILES = Object.fromEntries(Object.entries(OTHERS).map(([name, text]) => [name, { name: 'Box', text: `${text}\n${USE}\n` }]));

for (const [at, text] of Object.entries({
	'nothing yet': 'class A {\n  @Foo\n',
	'nothing, class closed': 'class A {\n  @Foo\n}\n',
	'nothing, a call': 'class A {\n  @Foo()\n',
	'nothing, in the file': '@Foo\n',
	'a class': '@Foo class A {}\n@Foo() class B {}\n@Foo({ a: 1 }) export class C {}\n',
	'a property': 'class A {\n  @Foo name = 1;\n  @Foo() b = 2;\n  @Foo static c = 3;\n  @Foo accessor d = 4;\n}\n',
	'a method': 'class A {\n  @Foo m(a: number) {}\n  @Foo() n() {}\n  @Foo get g() { return 1; }\n  @Foo set s(v: number) {}\n}\n',
	'a parameter': 'class A {\n  constructor(@Foo a: number, @Foo() b: string) {}\n  m(@Foo a: number) {}\n}\n',
	'a class of an unknown base': 'class A extends B<\n> {\n  @Foo\n',
	'a property, declared': 'function Foo(value: any, context: any) {}\nclass A {\n  @Foo name = 1;\n  @Foo m() {}\n}\n@Foo class B {}\n',
	'a property, a function there': 'class A {\n  @((value, Foo) => { value; Foo; }) name = 1;\n  @(function (value, Foo) { value; Foo; }) m() {}\n}\n@(Foo => { Foo; }) class B {}\n',
})) {
	FILES[`decorator of ${at}`] = { name: 'Foo', text };
	FILES[`old decorator of ${at}`] = { name: 'Foo', text, options: { experimentalDecorators: true } };
}

const JSX = `declare namespace JSX {
	interface Element { e: 1 }
	interface ElementChildrenAttribute { children: {} }
	interface IntrinsicElements { div: { children?: any; id?: string } }
}
`;
for (const [what, text] of Object.entries({
	text: 'function Foo(props: { children: string }) { return <div>a</div>; }\n<Foo>text</Foo>;\n',
	list: 'function Foo(props: { children: any[] }) { return <div>{1}{2}</div>; }\n<Foo>{1}{"b"}</Foo>;\n',
	'text of an unknown component': '<Foo a={1}>text</Foo>;\n<Foo />;\n',
	'text for any props': 'function Foo<T>(props: T) { return <div />; }\n<Foo>text</Foo>;\n',
})) FILES[`children, ${what}`] = { name: 'Foo', text: JSX + text, options: { jsx: 1 } };

FILES['parameters of callbacks'] = {
	name: 'Foo',
	text: 'const list = [1];\nlist.map((a, Foo) => Foo);\nlist.map(function (a, Foo) { return { Foo }; });\nlist.map((a, Foo) => 1);\nfunction read(a: number, Foo: number) { return Foo; }\nlist.map(read);\nfunction called(a: number, Foo: number) { return Foo; }\ncalled(1, 2);\n',
};

if (process.argv[2] === '--child') child(process.argv[3], process.argv[4], process.argv.slice(5));
else await main();

function child(tsPath, dir, names) {
	const ts = createRequire(import.meta.url)(tsPath);
	const { SymbolFlags: S } = ts;
	const base = { strict: true, module: ts.ModuleKind.CommonJS, moduleResolution: ts.ModuleResolutionKind.Bundler, target: ts.ScriptTarget.ES2022, lib: ['lib.es2015.d.ts'], types: [], noEmit: true, configFilePath: path.join(dir, 'tsconfig.json') };
	const file = path.join(dir, 'a.tsx');
	let options = base;
	const texts = new Map(Object.entries(MODULES).map(([f, text]) => [path.join(dir, f), text]));
	let version = 0;
	const service = ts.createLanguageService({
		...ts.sys,
		useCaseSensitiveFileNames: () => true,
		getProjectVersion: () => String(version),
		getCompilationSettings: () => options,
		getScriptFileNames: () => [...texts.keys()],
		getScriptVersion: f => f === file ? String(version) : '0',
		getScriptSnapshot: f => {
			const text = texts.get(f) ?? ts.sys.readFile(f);
			return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
		},
		fileExists: f => texts.has(f) || ts.sys.fileExists(f),
		readFile: f => texts.get(f) ?? ts.sys.readFile(f),
		getCurrentDirectory: () => dir,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
	});
	const format = ts.getDefaultFormatCodeSettings('\n');
	for (const name of names) {
		const { name: asked, text, options: own } = FILES[name];
		options = { ...base, ...own };
		texts.set(file, text);
		version++;
		const ask = (question, get) => {
			fs.writeSync(1, `${JSON.stringify([name, question])}\n`);
			let answer;
			try { answer = get(); }
			catch (e) { answer = `throws ${e.message.split('\n')[0]}`; }
			fs.writeSync(1, `${JSON.stringify([name, question, (typeof answer === 'string' ? answer : JSON.stringify(answer) ?? 'undefined').replaceAll(dir, '')])}\n`);
		};
		editor(asked, text, ask);
		symbols(asked, ask);
		types(ask);
	}
	process.exit(0);

	function editor(asked, text, ask) {
		const parts = p => p?.map(x => x.text).join('');
		const span = s => `${path.basename(s.fileName ?? file)}:${s.textSpan.start}+${s.textSpan.length}`;
		const all = { start: 0, length: text.length };
		ask('colours', () => service.getEncodedSemanticClassifications(file, all, ts.SemanticClassificationFormat.TwentyTwenty).spans);
		ask('colours, old', () => service.getEncodedSemanticClassifications(file, all, ts.SemanticClassificationFormat.Original).spans);
		ask('hints', () => service.provideInlayHints(file, all, { includeInlayVariableTypeHints: true }));
		ask('organize', () => service.organizeImports({ type: 'file', fileName: file }, format, {}).map(c => c.textChanges));
		ask('outline', () => service.getNavigationTree(file).childItems.map(i => [i.text, i.kind]));
		const errors = [...service.getSemanticDiagnostics(file), ...service.getSuggestionDiagnostics(file)];
		ask('errors', () => errors.map(d => `${d.code}@${d.start}+${d.length}`).sort());
		for (const d of errors) {
			ask(`fixes ${d.code}@${d.start}`, () => service.getCodeFixesAtPosition(file, d.start, d.start + d.length, [d.code], format, {}).map(f => [f.description, f.changes.map(c => c.textChanges)]));
		}
		for (const fixId of ['fixMissingMember', 'fixMissingFunctionDeclaration', 'fixSpelling', 'fixMissingImport', 'inferFromUsage', 'addMissingInvocationForDecorator', 'unusedIdentifier_delete']) {
			ask(`fix all ${fixId}`, () => service.getCombinedCodeFix({ type: 'file', fileName: file }, fixId, format, {}).changes.map(c => c.textChanges));
		}
		for (const { index } of text.matchAll(new RegExp(`\\b${asked}\\b`, 'g'))) {
			const at = question => `${question} at ${index}`;
			ask(at('hover'), () => { const q = service.getQuickInfoAtPosition(file, index); return q && [q.kind, q.kindModifiers]; }); // Ledger(ts7-hover-text)
			ask(at('definition'), () => service.getDefinitionAtPosition(file, index)?.map(d => [span(d), d.kind, d.name, d.containerName]));
			ask(at('type definition'), () => service.getTypeDefinitionAtPosition(file, index)?.map(span));
			ask(at('implementation'), () => service.getImplementationAtPosition(file, index)?.map(span).sort());
			ask(at('references'), () => service.findReferences(file, index)?.map(r => [span(r.definition), r.references.map(span).sort()]));
			ask(at('highlights'), () => service.getDocumentHighlights(file, index, [file])?.flatMap(h => h.highlightSpans.map(s => span({ ...s, fileName: h.fileName }))).sort());
			ask(at('rename'), () => { const r = service.getRenameInfo(file, index, {}); return r.canRename ? [r.fullDisplayName, r.kind, service.findRenameLocations(file, index, false, false, {})?.map(l => [span(l), l.prefixText, l.suffixText]).sort()] : r.localizedErrorMessage; });
			ask(at('refactors'), () => service.getApplicableRefactors(file, { pos: index, end: index + 3 }, {}).flatMap(r => r.actions.map(a => a.name)));
			ask(at('calls'), () => [service.prepareCallHierarchy(file, index)].flat().map(c => c && [c.name, c.kind]));
			ask(at('completion'), () => service.getCompletionsAtPosition(file, index + 3, {})?.entries.filter(e => e.name === asked).map(e => {
				const d = service.getCompletionEntryDetails(file, index + 3, e.name, format, e.source, {}, e.data);
				const shown = parts(d?.displayParts);
				return [e.kind, e.kindModifiers ?? '', e.sortText, tsPath === STOCK && !shown?.includes('import Box') ? shown?.replace('type Box = any', 'type Box = 2') : shown];
			}));
		}
	}

	function symbols(asked, ask) {
		const program = service.getProgram();
		const c = program.getTypeChecker();
		const sf = program.getSourceFile(file);
		const end = sf.statements.at(-1);
		const place = d => `${ts.SyntaxKind[d.kind]}@${path.basename(d.getSourceFile().fileName)}:${d.pos}`;
		const say = x => x === undefined ? 'undefined' : x.getProperties ? `${c.typeToString(x)}#${x.flags}` : `${x.escapedName}#${x.flags & S.All}[${(x.declarations ?? []).map(place)}]`;
		const sides = new Map(); // a symbol of the name -> the first way to it
		const add = (way, symbol) => { if (symbol && !sides.has(symbol)) sides.set(symbol, way); };
		const visit = node => {
			if (ts.isIdentifier(node) && node.text === asked) add(`the symbol at ${node.getStart(sf)}`, c.getSymbolAtLocation(node));
			if (ts.isDeclaration(node) && node.name?.text === asked) {
				add(`node.symbol of ${node.getStart(sf)}`, node.symbol);
				add(`node.localSymbol of ${node.getStart(sf)}`, node.localSymbol);
			}
			ts.forEachChild(node, visit);
		};
		visit(sf);
		add('locals', sf.locals?.get(asked));
		add('exports', sf.symbol?.exports?.get(asked));
		add('the default export', sf.symbol?.exports?.get('default'));
		add('the scope', c.getSymbolsInScope(end, S.All).find(s => s.name === asked));
		for (const [symbol, way] of sides) {
			const typed = s => tsPath === STOCK && s.exportSymbol && !(s.flags & ~S.ExportValue) ? s.exportSymbol : s;
			const of = (question, get) => ask(`${question} of ${way}`, () => { const x = get(symbol); return Array.isArray(x) ? x.map(say).join(' ') : typeof x === 'object' || x === undefined ? say(x) : String(x); });
			of('symbol', s => s);
			of('exportSymbol', s => s.exportSymbol);
			of('parent', s => s.parent?.escapedName);
			if (symbol.flags & S.Alias) {
				of('getAliasedSymbol', c.getAliasedSymbol);
				of('getImmediateAliasedSymbol', c.getImmediateAliasedSymbol);
			}
			if (symbol.flags & S.Module) of('getExportsOfModule', c.getExportsOfModule);
			for (const method of ['getTypeOfSymbol', 'getDeclaredTypeOfSymbol']) of(method, s => c[method](typed(s)));
			for (const method of ['getExportSymbolOfSymbol', 'getMergedSymbol', 'getRootSymbols', 'getFullyQualifiedName', 'symbolToString', 'isUnknownSymbol', 'isUndefinedSymbol']) of(method, s => c[method](s));
			of('getTypeOfSymbolAtLocation', s => c.getTypeOfSymbolAtLocation(s, end));
			of('getSymbolFlags', s => c.getSymbolFlags(s) & ~S.Transient); // of the checker's own, says nothing of the symbol
			of('getTypeOnlyAliasDeclaration', s => !!c.getTypeOnlyAliasDeclaration(s));
			of('getDocumentationComment', s => ts.displayPartsToString(s.getDocumentationComment(c)));
			for (const meaning of ['Type', 'Value']) of(`symbolToEntityName ${meaning}`, s => { const name = c.symbolToEntityName(typed(s), S[meaning], sf, 0); return name && ts.createPrinter().printNode(ts.EmitHint.Unspecified, name, sf); });
		}
	}

	function types(ask) {
		const program = service.getProgram();
		const c = program.getTypeChecker();
		const sf = program.getSourceFile(file);
		const place = d => {
			let top = d;
			while (top?.parent) top = top.parent;
			return top?.kind === ts.SyntaxKind.SourceFile && d.pos >= 0 ? `${ts.SyntaxKind[d.kind]}@${path.basename(top.fileName)}:${top === sf ? d.pos : ''}` : 'in no file';
		};
		const say = t => t && [
			c.typeToString(t, undefined, ts.TypeFormatFlags.NoTruncation),
			c.getPropertiesOfType(t).slice(0, 9).map(p => `${p.escapedName} ${place(p.valueDeclaration)}`).sort(),
			...[ts.SignatureKind.Call, ts.SignatureKind.Construct].map(kind => c.getSignaturesOfType(t, kind).map(signature)),
		];
		const signature = s => s && [c.signatureToString(s, undefined, ts.TypeFormatFlags.NoTruncation), place(s.declaration), s.parameters.map(p => `${p.escapedName} ${place(p.valueDeclaration)}`)];
		const visit = node => {
			const at = question => `${question} of ${ts.SyntaxKind[node.kind]} at ${node.getStart(sf)}`;
			if (ts.isExpression(node) || ts.isTypeNode(node) || ts.isDeclaration(node) && node.name) ask(at('type'), () => say(c.getTypeAtLocation(node)));
			if (ts.isExpression(node)) ask(at('contextual type'), () => say(c.getContextualType(node)));
			if (ts.isCallLikeExpression(node)) ask(at('resolved signature'), () => signature(c.getResolvedSignature(node)));
			ts.forEachChild(node, visit);
		};
		visit(sf);
	}
}

/** The answers of one compiler. The files after one that ended the process are asked in a new one. */
async function answers(tsPath, dir, names) {
	const found = new Map();
	const ended = [];
	for (let rest = names; rest.length;) {
		const run = spawn(process.execPath, [fileURLToPath(import.meta.url), '--child', tsPath, dir, ...rest], { stdio: ['ignore', 'pipe', 'pipe'] });
		let out = '', err = '';
		run.stdout.setEncoding('utf8').on('data', d => out += d);
		run.stderr.setEncoding('utf8').on('data', d => err += d);
		const code = await new Promise(done => run.on('close', done));
		let last;
		for (const line of out.split('\n').filter(Boolean)) {
			const [name, question, answer] = last = JSON.parse(line);
			if (answer !== undefined) found.set(JSON.stringify([name, question]), answer);
		}
		if (code === 0) break;
		if (!last) throw new Error(`${tsPath} answered nothing: ${err}`);
		const why = err.split('\n').find(l => /^panic: |Error: /.test(l)) ?? `exit ${code}`;
		ended.push(`${last[0]}: ${last[1]}: ${why}`);
		rest = rest.slice(rest.indexOf(last[0]) + 1);
	}
	return { found, ended };
}

async function main() {
	const names = Object.keys(FILES).filter(name => name.includes(process.argv[2] ?? ''));
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-small-files-')));
	for (const [f, text] of Object.entries(MODULES)) fs.writeFileSync(path.join(dir, f), text);
	const [stock, tnb] = await Promise.all([STOCK, process.env.TNB_TYPESCRIPT_PATH ?? path.join(import.meta.dirname, '../lib/typescript.js')].map(p => answers(p, dir, names)));
	fs.rmSync(dir, { recursive: true });

	const differences = new Map(); // the question without its place -> where, stock's answer, TNB's
	const tnbEnded = new Set(tnb.ended.map(e => e.split(': ')[0]));
	for (const key of new Set([...stock.found.keys(), ...tnb.found.keys()])) {
		const [name, question] = JSON.parse(key);
		const [g, t] = [stock.found.get(key), tnb.found.get(key)];
		if (g === t || t === undefined && tnbEnded.has(name)) continue;
		const kind = question.replace(/ (at|of) .*|@.*/, '');
		if (!differences.has(kind)) differences.set(kind, []);
		differences.get(kind).push(`${name}: ${question}\n    stock ${g}\n    TNB   ${t}`);
	}
	for (const end of stock.ended) console.log(`FAIL stock ended: ${end}`);
	for (const end of tnb.ended) console.log(`FAIL ended the process: ${end}`);
	for (const [kind, where] of differences) console.log(`FAIL ${kind}: ${where.length} differences\n  ${where.slice(0, 4).join('\n  ')}`);
	const answered = [...stock.found.values()].filter(a => !/^(undefined|\[\]|throws .*)$/.test(a)).length;
	console.log(`${names.length} files, ${stock.found.size} questions, stock answered ${answered}; ${differences.size} kinds of difference, ${tnb.ended.length} times the process ended`);
	process.exit(stock.ended.length || tnb.ended.length || differences.size || answered < stock.found.size / 2 ? 1 : 0);
}
