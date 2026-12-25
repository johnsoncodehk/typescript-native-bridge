#!/usr/bin/env node
/**
 * A call shows the comment and the tags of the overload that it takes, in
 * TypeScript and in the `@overload` tags of JavaScript, as in stock 6.0.3: in
 * a hover, in the signature help and in the API.
 *
 * The hover and the signature help listed the tags of all overloads with each of
 * them, so that every one was `@deprecated` when one was, and an `@overload` had
 * no text. The tags `@param {string} options.name` were left out.
 *
 * Usage: node tools/triage-overload-comments.mjs
 */
import assert from 'node:assert';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const require = createRequire(import.meta.url);
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-overload-comments-')));
const files = {
'tsconfig.json': '{ "compilerOptions": { "allowJs": true, "noEmit": true, "strict": true, "types": [], "module": "esnext", "moduleResolution": "bundler" }, "files": ["u.ts"] }',
'a.ts':`/** First. @since 1 */
export function f(a: string): void;
/** Second. @deprecated no */
export function f(a: number): void;
/** Third. @internal */
export function f(a: any): void {}
export class K {
  /** Cone.
   * @since 1 */
  constructor(a: string);
  /** Ctwo.
   * @since 2 */
  constructor(a: number);
  constructor(a: any) {}
  /** Mone.
   * @since 1 */
  m(a: string): void;
  /** Mtwo.
   * @since 2 */
  m(a: number): void;
  m(a: any) {}
}
/** Var. @since 3 */
export const v = (a: string) => {};
export interface I { /** Prop. @since 4 */ (a: string): void;
 /** Pone.
  * @since 5 */
 p(a: string): void;
 /** Ptwo.
  * @since 6 */
 p(a: number): void }
export declare const i: I;
`,
'j.js':`/** One.
 * @overload
 * @param {string} v a text
 * @returns {string} text back
 */
/** Two.
 * @deprecated gone
 * @overload
 * @param {number} v a number
 * @returns {number} number back
 */
/** Impl.
 * @param {any} v the v
 * @returns {any} */
export function two(v) { return v }
export class J {
  /** Mone.
   * @overload
   * @param {string} v a text
   * @returns {string}
   */
  /** Mtwo.
   * @overload
   * @param {number} v a number
   * @returns {number}
   */
  /** @param {any} v @returns {any} */
  m(v) { return v }
}
/** All in one.
 * @overload
 * @param {string} v
 * @returns {string}
 *
 * @overload
 * @param {number} v
 * @returns {number}
 *
 * @param {any} v
 * @returns {any}
 */
export function three(v) { return v }
/** Names.
 * @param {object} options the options
 * @param {string} options.name the name
 */
export function named(options) { return options.name }
`,'u.ts':`import { f, K, v, i } from "./a";
import { two, J, three, named } from "./j";
f("");f(1);new K("");new K(1);new K("").m("");new K("").m(1);v("");i("");i.p("");i.p(1);
two("");two(1);new J().m("");new J().m(1);three("");three(1);named({name:""});
`,
};
for (const name in files) fs.writeFileSync(path.join(root, name), files[name]);

function answers(ts) {
	const { fileNames, options } = ts.getParsedCommandLineOfConfigFile(path.join(root, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic(d) { throw new Error(String(d.messageText)); } });
	const service = ts.createLanguageService({
		getScriptFileNames: () => fileNames, getCompilationSettings: () => options, getCurrentDirectory: () => root,
		getScriptVersion: () => '1', getScriptSnapshot: f => ts.sys.fileExists(f) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(f)) : undefined,
		getDefaultLibFileName: ts.getDefaultLibFilePath, fileExists: ts.sys.fileExists, readFile: ts.sys.readFile, readDirectory: ts.sys.readDirectory, directoryExists: ts.sys.directoryExists,
	});
	const program = service.getProgram(), checker = program.getTypeChecker(), file = program.getSourceFile(fileNames[0]);
	const text = parts => ts.displayPartsToString(parts ?? []);
	const comment = (documentation, tags) => [text(documentation), ...(tags ?? []).map(tag => `@${tag.name} ${typeof tag.text === 'string' ? tag.text : text(tag.text)}`)].join(' ');
	const out = {};
	file.forEachChild(function visit(node) {
		if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
			const name = node.expression.name ?? node.expression;
			const hover = service.getQuickInfoAtPosition(file.fileName, name.getStart()), help = service.getSignatureHelpItems(file.fileName, name.end + 1, undefined), signature = checker.getResolvedSignature(node);
			out[node.getText()] = {
				hover: comment(hover.documentation, hover.tags),
				help: help.items.map((item, i) => (i === help.selectedItemIndex ? 'this: ' : '') + comment(item.documentation, item.tags) + item.parameters.map(p => ` ${p.name}=${text(p.documentation)}`)),
				api: comment(signature.getDocumentationComment(checker), signature.getJsDocTags()),
			};
		}
		node.forEachChild(visit);
	});
	return out;
}
const stock = answers(require(path.join(path.dirname(process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js'), 'typescript.js')));
assert.strictEqual(stock['f(1)'].hover, 'Second. @deprecated no', 'the fixture says something');
assert.deepStrictEqual(stock['two("")'].help, ['this: One. v=a text', 'Two. v=a number'], 'the fixture says something');
const tnb = answers(require(path.resolve(import.meta.dirname, '../lib/typescript.js')));
fs.rmSync(root, { recursive: true });
assert.deepStrictEqual(tnb, stock);
console.log(`PASS: ${Object.keys(stock).length} calls`);
