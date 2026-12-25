#!/usr/bin/env node
/**
 * A type-aware lint rule asks the checker the same for every overload and
 * parameter, and the next rule asks it all again. An answer that cannot change
 * must cost one request to Go, not one for each question: with a request for
 * each, ESLint took 40 % longer on vuejs/core than with stock.
 *
 * 1. For every call of the fixture two rules ask what `no-misused-promises`
 *    asks. The first one needs the requests that `most` allows, the second none.
 * 2. The answers that are remembered are stock's. The type of a symbol depends
 *    on the place only where the place names the symbol or is written to: every
 *    symbol of the fixture is asked about at every node. The expected type of an
 *    argument is asked for every call. Both in two orders, so that an answer
 *    for one place cannot serve another by luck.
 *
 * Usage: node tools/triage-asked-once.mjs
 * TNB_LIB=<typescript.js> asks another build. Stock: STOCK_TYPESCRIPT_PATH, or
 * beside STOCK_TSSERVER_PATH, or /tmp/stock-ts-p3/package/lib/typescript.js.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const require = createRequire(import.meta.url);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-asked-once-'));
const trace = path.join(dir, 'requests.log');
process.env.TNB_TRACE_RPC = '1';
process.env.TNB_TRACE_RPC_FILE = trace;
const repoRoot = path.resolve(import.meta.dirname, '..');
const tnb = require(process.env.TNB_LIB ?? path.join(repoRoot, 'lib', 'typescript.js'));
const stock = require(process.env.STOCK_TYPESCRIPT_PATH
	?? (process.env.STOCK_TSSERVER_PATH ? path.join(path.dirname(process.env.STOCK_TSSERVER_PATH), 'typescript.js') : '/tmp/stock-ts-p3/package/lib/typescript.js'));

const files = {
	'calls.ts': `import { box as renamed, isText } from './library';
declare function it(name: string, run: () => void, timeout?: number): void;
declare function it(name: string, options: { retry: number }, run: () => Promise<void>): void;
declare function pick<T extends { id: string }>(from: T, by: (value: T) => boolean): T;
declare function pipe<A, B, C>(from: A, one: (value: A) => B, two: (value: B) => C, ...rest: ((value: C) => C)[]): C;
it('a', () => {});
it('b', { retry: 1 }, async () => {});
renamed(1, 'x');
isText(pick({ id: 'x' }, value => value.id === 'y').id);
pipe('a', text => text.length, size => [size], list => list, list => list.concat(1));
`,
	'library.ts': `export function box(value: number, label?: string) { return { value, label }; }
export function isText(value: unknown): value is string { return typeof value === 'string'; }
`,
	'places.ts': `import { named as other, named } from './names';
interface Options { size?: number; label: string | undefined; __kind?: 'a' | 'b'; run(): void }
class Held {
	#secret: string | number = 1;
	private held = 1;
	get text(): string { return String(this.held); }
	set text(value: string | number) { this.held = Number(value); }
	get 'quoted'(): string { return ''; }
	set 'quoted'(value: string | number) { this.#secret = value; }
	constructor(public size: string | undefined, label = 'x') { if (size) this.size = size + label; }
	static is(value: object, size: Held | string) { return #secret in value && size instanceof Held && typeof size.#secret === 'string' ? size.#secret : size; }
}
declare let __v: string | number;
if (typeof __v === 'string') __v;
if (typeof __flag === 'string') __flag;
export let shared: string | number = 1;
if (typeof shared === 'string') shared.trim();
export default function start(options: Options, size: string | number, __size: string | number, ...rest: string[]) {
	const held = new Held('1');
	held.text = 5;
	held['text'] = 6;
	held.text += held.text;
	if (typeof size === 'string') { size.trim(); size = 1; }
	if (typeof __size === 'string') __size.trim();
	if (options.size !== undefined && options.label) { options.size.toFixed(); options['label'].trim(); }
	if (options.__kind === 'a') options.__kind;
	options.size = 2;
	const { label, size: renamed, ...others } = options, copy = { size, label };
	for (const text of rest) other(text, copy.size), named(text, renamed);
	return start(others as Options, held.size ?? size, arguments.length);
}
var size = 1;
start({ size, label: undefined, run() {} }, size, 1);
`,
	'globals.d.ts': `declare var __flag: string | number;
`,
	'names.ts': `function local(text: string, size: unknown) { return text + size; }
export { local as named };
`,
};
const config = path.join(dir, 'tsconfig.json');
for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
fs.writeFileSync(config, JSON.stringify({ compilerOptions: { strict: true, noEmit: true, exactOptionalPropertyTypes: true, target: 'esnext', module: 'esnext', moduleResolution: 'bundler', types: [] }, files: Object.keys(files) }));
let failed = 0;
const check = (ok, what) => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); };
const open = ts => {
	const { fileNames, options } = ts.getParsedCommandLineOfConfigFile(config, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
	return ts.createProgram(fileNames, options);
};
const nodesOf = (ts, program, name, test) => {
	const found = [];
	(function walk(n) { if (test(n)) found.push(n); ts.forEachChild(n, walk); })(program.getSourceFile(path.join(dir, name)));
	return found;
};

// ── 1. The requests of two rules ──
{
	const program = open(tnb), checker = program.getTypeChecker(), calls = nodesOf(tnb, program, 'calls.ts', tnb.isCallExpression);
	const requests = ask => {
		fs.writeFileSync(trace, '');
		ask();
		const by = {};
		for (const [, method] of fs.readFileSync(trace, 'utf8').matchAll(/ ENTER \d+ \S+ \S+ (?:BIN|JSON) (\S+)/g)) by[method] = (by[method] ?? 0) + 1;
		return by;
	};
	const rule = call => {
		const seen = { signatures: 0, parameters: new Set(), places: new Set() };
		for (const signature of checker.getTypeAtLocation(call.expression).getCallSignatures()) {
			seen.signatures++;
			for (const [index, parameter] of signature.parameters.entries()) {
				seen.parameters.add(parameter); seen.places.add(index);
				const type = checker.getTypeOfSymbolAtLocation(parameter, call.expression);
				checker.getContextualTypeForArgumentAtIndex(call, index);
				checker.getContextualTypeForArgumentAtIndex(call, index);
				checker.getBaseConstraintOfType(type);
			}
			signature.getReturnType(); signature.getReturnType();
			checker.getTypePredicateOfSignature(signature);
		}
		checker.getReturnTypeOfSignature(checker.getResolvedSignature(call));
		const symbol = checker.getSymbolAtLocation(call.expression);
		if (symbol && symbol.flags & tnb.SymbolFlags.Alias) { checker.getAliasedSymbol(symbol); checker.getImmediateAliasedSymbol(symbol); }
		return seen;
	};
	for (const call of calls) {
		const text = call.expression.getText();
		let seen;
		const first = requests(() => { seen = rule(call); }), second = requests(() => rule(call));
		// The resolved signature can be another one than those of the type.
		const most = { getTypeOfSymbolAtLocation: seen.parameters.size, getContextualTypeForArgument: seen.places.size, getReturnTypeOfSignature: seen.signatures + 1 };
		const over = Object.entries(most).filter(([method, n]) => (first[method] ?? 0) > n).map(([method, n]) => `${method} ${first[method]} instead of ${n}`);
		check(!over.length && Object.values(first).length, `the first rule at ${text}(): ${over.join(', ') || Object.values(first).reduce((a, b) => a + b, 0) + ' requests'}`);
		check(!Object.keys(second).length, `the second rule at ${text}(): ${Object.entries(second).map(([m, n]) => `${m} ${n}`).join(', ') || 'no request'}`);
	}
	check(calls.length === 7, `${calls.length} calls in the fixture`);
}

// ── 2. The answers ──
{
	const answers = (ts, backwards) => {
		const program = open(ts), checker = program.getTypeChecker(), out = new Map(), symbols = new Map(), asked = [];
		const show = node => `${path.basename(node.getSourceFile().fileName)} ${node.pos}-${node.end} ${ts.SyntaxKind[node.kind]} ${JSON.stringify(node.getText().slice(0, 40))}`;
		const places = nodesOf(ts, program, 'places.ts', n => !ts.isSourceFile(n));
		for (const n of ['places.ts', 'names.ts'].flatMap(name => nodesOf(ts, program, name, n => ts.isIdentifier(n) || ts.isPrivateIdentifier(n) || ts.isStringLiteral(n)))) {
			const symbol = checker.getSymbolAtLocation(n);
			if (symbol && !symbols.has(symbol)) symbols.set(symbol, `${symbol.name} (${show(n)})`);
		}
		for (const [symbol, name] of symbols) for (const place of places) asked.push([`${name} at ${show(place)}`, () => checker.getTypeOfSymbolAtLocation(symbol, place)]);
		// The symbols of the declarations and of the signatures of their types. `__flag` above is one from Go: no file of the parser has it.
		const names = places.filter(n => ts.isIdentifier(n) || ts.isStringLiteral(n));
		for (const n of places.filter(n => n.symbol && n.name)) {
			const given = checker.getTypeAtLocation(n.name).getCallSignatures().flatMap(signature => signature.parameters.map(p => [p, `${p.name} of a signature of`]));
			for (const [symbol, name] of [[n.symbol, 'declared by'], ...given]) for (const place of names) asked.push([`${name} ${show(n)} at ${show(place)}`, () => checker.getTypeOfSymbolAtLocation(symbol, place)]);
		}
		for (const call of nodesOf(ts, program, 'calls.ts', ts.isCallExpression)) {
			for (let index = 0; index < 6; index++) asked.push([`argument ${index} of ${show(call)}`, () => checker.getContextualTypeForArgumentAtIndex(call, index)]);
			const signature = () => checker.getResolvedSignature(call), symbol = checker.getSymbolAtLocation(call.expression);
			asked.push([`${show(call)} returns`, () => signature().getReturnType()], [`${show(call)} narrows to`, () => checker.getTypePredicateOfSignature(signature())?.type], [`constraint of what ${show(call)} returns`, () => checker.getBaseConstraintOfType(signature().getReturnType())]);
			if (symbol.flags & ts.SymbolFlags.Alias) asked.push([`${show(call)} is`, () => checker.getTypeOfSymbol(checker.getAliasedSymbol(symbol))], [`${show(call)} is at once`, () => checker.getTypeOfSymbol(checker.getImmediateAliasedSymbol(symbol))]);
		}
		// Each is asked twice: the second answer is the remembered one.
		for (const [question, ask] of backwards ? asked.reverse() : asked) out.set(question, [ask(), ask()].map(type => type ? checker.typeToString(type) : 'nothing').filter((text, i, all) => !i || text !== all[0]).join(', then '));
		return out;
	};
	const right = answers(stock, false);
	check(right.size > 15_000, `stock: ${right.size} answers, ${new Set(right.values()).size} different types`);
	for (const backwards of [false, true]) {
		const got = answers(tnb, backwards), wrong = [...right].filter(([question, type]) => got.get(question) !== type);
		check(got.size === right.size && !wrong.length, `${backwards ? 'last' : 'first'} question first: ${wrong.length} of ${right.size} answers differ from stock`);
		for (const [question, type] of wrong.slice(0, 15)) console.log(`       ${question}: ${got.get(question)}, stock ${type}`);
	}
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `VERDICT: FAIL (${failed})` : 'VERDICT: PASS');
process.exit(failed ? 1 : 0);
