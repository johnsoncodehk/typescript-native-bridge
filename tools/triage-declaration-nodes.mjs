#!/usr/bin/env node
/**
 * The declarations of a symbol, a signature and an index signature are the nodes
 * in the trees of their files, as in stock 6.0.3: those of a library, of a
 * package, and those that a JSDoc comment writes.
 *
 * A tool compares nodes and walks from them, so a declaration is what its own
 * parent has (`parent.parameters.indexOf(declaration)`), its file is what
 * `getSourceFile` gives, and `ts.getJSDocTags` finds the comment above it. TNB
 * gave a stand-in for declarations in a library or a package: the three
 * `declare var` of `lib.dom.d.ts` below had no tags, and no parameter was in the
 * list of its function. The symbol on the node is the one that led to it.
 *
 * Files are read for a declaration that somebody reads, not for a symbol: a
 * completion names every global, and reads no library.
 *
 * Usage: node tools/triage-declaration-nodes.mjs
 */
import assert from 'node:assert';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const require = createRequire(import.meta.url);
const sides = {
	stock: require(path.join(path.dirname(process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js'), 'typescript.js')),
	tnb: require(path.resolve(import.meta.dirname, '../lib/typescript.js')),
};
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-declaration-nodes-'))).replace(/\\/g, '/');
const write = (name, text) => {
	fs.mkdirSync(path.dirname(`${root}/${name}`), { recursive: true });
	fs.writeFileSync(`${root}/${name}`, text);
};
write('tsconfig.json', JSON.stringify({ compilerOptions: { strict: true, types: [], lib: ['esnext', 'dom'], module: 'esnext', moduleResolution: 'bundler', target: 'esnext', noEmit: true, allowJs: true, checkJs: true }, files: ['a.ts', 'b.js'] }));
write('node_modules/dep/package.json', '{ "name": "dep", "version": "1.0.0", "types": "index.d.ts" }');
write('node_modules/dep/index.d.ts', `/** Doc. @deprecated use g */
export declare function f(value: number, other?: string): void;
export interface Shape { /** @readonly */ area(): number; [key: string]: unknown }
`);
write('a.ts', `import { f, Shape } from "dep";
name; event; let e: External;
[1].map(x => x); document.title; "x"[0]; Object.keys({}); f(1);
class C implements Shape { [key: string]: unknown; area() { return 1 } }
export { e, C };
`);
write('b.js', `/** @typedef {{ one: number, two: string }} Pair */
/** @typedef {Object} Box
 * @property {number} width the width
 * @property {string} [label]
 */
/** @callback Fn
 * @param {number} count
 * @returns {string}
 */
/** @overload
 * @param {string} v
 * @returns {string}
 */
/** @overload
 * @param {number} v
 * @returns {number}
 */
/** @param {any} v @returns {any} */
function over(v) { return v }
/** @param {object} options @param {string} options.name */
function named(options) { return options.name }
/** @type {Pair} */ const p = { one: 1, two: "" };
/** @type {Box} */ const b = { width: 1 };
/** @type {Fn} */ const g = count => String(count);
p.one; p.two; b.width; b.label; g(1); over(1); over(""); named({ name: "" });
export { p, b, g };
`);

/** What each symbol, signature and index signature that the files name is declared by, and what a tool finds from there. */
function declarations(ts) {
	const { fileNames, options } = ts.getParsedCommandLineOfConfigFile(`${root}/tsconfig.json`, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic(d) { throw new Error(String(d.messageText)); } });
	const program = ts.createProgram(fileNames, options), checker = program.getTypeChecker();
	const rows = new Set(), tagged = {}, symbols = {};
	const say = (what, node) => {
		const file = node.getSourceFile();
		let top = node;
		while (top.parent) top = top.parent;
		let child = false;
		if (node.parent) ts.forEachChild(node.parent, n => { child ||= n === node; });
		rows.add([
			what, ts.SyntaxKind[node.kind], path.basename(file.fileName), file.text.slice(node.getStart(), node.end).replace(/\s+/g, ' ').slice(0, 60),
			`file ${program.getSourceFile(file.fileName) === file && top === file}`, `a child of its parent ${child}`,
			`parameter ${node.parent?.parameters?.indexOf(node)}`, `library ${program.isSourceFileDefaultLibrary(file)}`,
			`tags ${ts.getJSDocTags(node).map(t => t.tagName.text)}`,
		].join(' | '));
	};
	for (const name of ['a.ts', 'b.js']) {
		(function visit(node) {
			if (ts.isIdentifier(node)) {
				const symbol = checker.getSymbolAtLocation(node);
				for (const d of symbol?.declarations ?? []) {
					say(node.text, d);
					symbols[`${node.text} in ${ts.SyntaxKind[node.parent.kind]}`] ??= d.symbol === symbol;
					assert(checker.getMergedSymbol(d.symbol) === symbol || !program.isSourceFileDefaultLibrary(d.getSourceFile()) || ts.isPropertyAccessExpression(node.parent), `${node.text}: the symbol of its declaration`);
				}
				if (symbol?.valueDeclaration) assert(symbol.declarations.includes(symbol.valueDeclaration), `${node.text}: the value declaration is one of the declarations`);
				if (['name', 'event', 'External'].includes(node.text) && name === 'a.ts') tagged[node.text] = symbol.declarations.map(d => ts.getJSDocTags(d).length);
			}
			if (ts.isCallExpression(node)) {
				const signature = checker.getResolvedSignature(node);
				if (signature.declaration) say(`call ${node.getText()}`, signature.declaration);
				for (const q of signature.parameters) for (const d of q.declarations ?? []) say(`call ${node.getText()}, ${q.name}`, d);
			}
			if (ts.isStringLiteral(node) || ts.isClassDeclaration(node)) {
				for (const info of checker.getIndexInfosOfType(checker.getTypeAtLocation(node))) if (info.declaration) say(`index of ${node.getText().slice(0, 9)}`, info.declaration);
			}
			ts.forEachChild(node, visit);
		})(program.getSourceFile(`${root}/${name}`));
	}
	return { rows: [...rows].sort(), tagged, symbols };
}
// First, before anything has read a file.
const ts = sides.tnb;
const { fileNames, options } = ts.getParsedCommandLineOfConfigFile(`${root}/tsconfig.json`, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
const service = ts.createLanguageService({
	getScriptFileNames: () => fileNames, getCompilationSettings: () => options, getCurrentDirectory: () => root,
	getScriptVersion: () => '1', getScriptSnapshot: f => ts.sys.fileExists(f) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(f)) : undefined,
	getDefaultLibFileName: ts.getDefaultLibFilePath, fileExists: ts.sys.fileExists, readFile: ts.sys.readFile, readDirectory: ts.sys.readDirectory, directoryExists: ts.sys.directoryExists,
});
const completions = service.getCompletionsAtPosition(`${root}/a.ts`, fs.readFileSync(`${root}/a.ts`, 'utf8').indexOf('name;'), {});
assert(completions.entries.some(e => e.name === 'document'), 'the globals are offered');
const read = service.getProgram().getSourceFiles().filter(f => f.isDeclarationFile && f.__tnbParsed).map(f => path.basename(f.fileName));
assert.deepStrictEqual(read, [], 'a completion reads no declaration file');

const [stock, tnb] = [sides.stock, sides.tnb].map(declarations);
assert(stock.rows.length > 60 && stock.rows.every(row => row.includes('file true')), 'the fixture says something');
assert(stock.rows.some(row => row.includes('JSDocPropertyTag')) && stock.rows.some(row => row.includes('JSDocSignature')) && stock.rows.some(row => /parameter [1-9]/.test(row)));
assert.deepStrictEqual(stock.tagged, { name: [1], event: [1], External: [1, 1] }, 'stock finds @deprecated on them');
assert.deepStrictEqual(tnb.tagged, stock.tagged);
assert.deepStrictEqual(Object.keys(tnb.symbols).filter(name => stock.symbols[name] && !tnb.symbols[name]), [], 'the symbol of a declaration is the one that it was found with');
assert.deepStrictEqual(tnb.rows, stock.rows);

console.log(`PASS: ${tnb.rows.length} declarations are the nodes that stock gives`);
