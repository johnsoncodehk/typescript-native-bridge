#!/usr/bin/env node
/**
 * Witness: a type, signature or symbol that was made before an edit answers as
 * it did then, or the request throws. TypeScript 7 forgets a program's types
 * when the next one replaces it, and numbers the types of the next one from the
 * start again: a request about an old type that is sent anyway is answered for
 * another type, or ends the process.
 *
 * Every public method of the checker that takes one of these objects (read from
 * lib/typescript.d.ts) and every property and method that stock's object of the
 * kind has, before and after:
 *   edit     — a language service, one file edited, asked of the old program's
 *              checker and of the new one's
 *   program  — a language service that did not change, and a createProgram on the
 *              same tsconfig whose host serves another text. Stock answers; here
 *              throwing is allowed, another answer is not
 *   project  — a type of one tsconfig asked of the checker of another
 *
 * Usage: node tools/triage-replaced-objects.mjs [path/to/typescript.js]
 * Exit: 0 = PASS, 1 = FAIL.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ts = require(path.resolve(process.argv[2] ?? path.join(repoRoot, 'lib', 'typescript.js')));

const A = 'export function foo(x: number): string { return String(x); }\nexport interface O { a: number; b: string }\n';
const A_EDITED = '// a new first line\nexport function foo(x: string): { changed: true } { return { changed: true }; }\nexport interface O { z: boolean }\n';
const B = `import { foo, O } from './a';
declare const o: O; declare const p: Promise<O>; declare const u: { z: 1 } | { z: 2 }; declare const t: [first: string, second?: number];
declare const m: { [K in keyof O]: O[K][] }; declare const lit: 'x'; declare const big: 12n; declare const k: keyof O;
/** the class */
class C<T extends O> { c!: T; m<U>(a: U, ...rest: T[]): this is C<T> { return true; } d!: T extends string ? 1 : 2; i!: T['a']; k!: keyof T; tpl!: \`a\${string}\` }
declare const c: C<O>; const f = foo; f(1); c.m(1); u.z; m.a; p.then(x => x); enum E { A, B = 'b' } declare const e: E;
declare const fn: { (a: string): void; new (b: number): O };
export { o, p, u, t, m, lit, big, k, c, e, fn };
`;

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-replaced-')));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

function project(name) {
	const dir = path.join(root, name);
	fs.mkdirSync(dir);
	const file = n => path.join(dir, n);
	fs.writeFileSync(file('tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, target: 'es2022', module: 'esnext', moduleResolution: 'bundler', noEmit: true, types: [] }, include: ['*.ts'] }));
	fs.writeFileSync(file('a.ts'), A);
	fs.writeFileSync(file('b.ts'), B);
	const { fileNames, options } = ts.getParsedCommandLineOfConfigFile(file('tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
	return { dir, file, fileNames, options };
}

function service({ dir, fileNames, options }) {
	const texts = new Map();
	const host = {
		getCompilationSettings: () => options,
		getProjectVersion: () => String(texts.size),
		getScriptFileNames: () => fileNames,
		getScriptVersion: f => texts.has(f) ? '1' : '0',
		getScriptSnapshot: f => {
			const text = host.readFile(f);
			return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
		},
		getCurrentDirectory: () => dir,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
		fileExists: ts.sys.fileExists,
		readFile: f => texts.get(f) ?? ts.sys.readFile(f),
	};
	return { service: ts.createLanguageService(host), edit: (f, text) => void texts.set(f, text) };
}

const namesOf = o => {
	const names = new Set();
	for (; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) for (const n of Object.getOwnPropertyNames(o)) names.add(n);
	return names;
};

/** The distinct types, signatures and checker-made symbols of a program, each with where it was found. */
function objectsOf(program, fileName) {
	const checker = program.getTypeChecker(), sourceFile = program.getSourceFile(fileName);
	const kinds = { Type: new Map(), Signature: new Map(), Symbol: new Map() };
	const add = (kind, label, object) => {
		if (object && !kinds[kind].has(object)) kinds[kind].set(object, label);
	};
	ts.forEachChild(sourceFile, function visit(node) {
		if (ts.isIdentifier(node) || ts.isTypeNode(node) || ts.isCallExpression(node)) {
			const label = `\`${node.getText(sourceFile).slice(0, 24)}\` at ${node.getStart(sourceFile)}`;
			const type = checker.getTypeAtLocation(node);
			add('Type', label, type);
			for (const s of type.getCallSignatures()) add('Signature', `call of ${label}`, s);
			for (const s of type.getConstructSignatures()) add('Signature', `new of ${label}`, s);
			for (const s of type.getProperties().slice(0, 3)) if (s.flags & ts.SymbolFlags.Transient) add('Symbol', `${s.name} of ${label}`, s);
			if (ts.isCallExpression(node)) add('Signature', `resolved ${label}`, checker.getResolvedSignature(node));
		}
		ts.forEachChild(node, visit);
	});
	return kinds;
}

// name → [kind of the first parameter, names of the others], from the public declaration of TypeChecker.
const declaration = fs.readFileSync(path.join(repoRoot, 'lib', 'typescript.d.ts'), 'utf8').match(/interface TypeChecker \{[\s\S]*?\n    \}/)[0];
const METHODS = [...declaration.matchAll(/^ {8}(\w+)\(\w+: (\w+)(?:, ([^)]*))?\)/gm)]
	.map(([, name, type, rest]) => [name, /^(InterfaceType|TypeReference)$/.test(type) ? 'Type' : type, (rest ?? '').split(', ').filter(Boolean).map(p => p.split(/\??:/)[0])])
	.filter(([, type]) => ['Type', 'Signature', 'Symbol'].includes(type));
const ARGUMENTS = {
	kind: () => 0,
	flags: () => undefined,
	meaning: () => ts.SymbolFlags.Value,
	name: () => 'a',
	propertyName: () => 'a',
	target: object => object,
	node: (_, location) => location,
	location: (_, location) => location,
	enclosingDeclaration: () => undefined,
};

function questions(kinds, objectNames, location) {
	const all = [];
	for (const [name, kind, parameters] of METHODS) {
		for (const [object, label] of kinds[kind]) {
			const args = parameters.map(p => ARGUMENTS[p](object, location));
			if (name === 'signatureToSignatureDeclaration') args[0] = ts.SyntaxKind.CallSignature;
			all.push([`checker.${name}(${kind} ${label})`, checker => checker[name](object, ...args)]);
		}
	}
	for (const kind in kinds) {
		for (const [object, label] of kinds[kind]) {
			for (const name of objectNames[kind]) {
				all.push([`${name} of ${kind} ${label}`, checker => typeof object[name] === 'function' ? object[name](...(object[name].length ? [checker] : [])) : object[name]]);
			}
		}
	}
	return all;
}

const printer = ts.createPrinter();
const blank = ts.createSourceFile('x.ts', '', ts.ScriptTarget.Latest);
const isNode = v => typeof v.kind === 'number' && typeof v.pos === 'number';
/** An answer as a list: objects by identity, a node that was made for the answer and other data by their text. */
function parts(value, depth = 0) {
	if (value === null || typeof value !== 'object') return [value];
	if (Array.isArray(value)) return [value.length, ...value.flatMap(v => parts(v, depth))];
	if (isNode(value) && value.pos < 0) return [printer.printNode(ts.EmitHint.Unspecified, value, blank)];
	const proto = Object.getPrototypeOf(value);
	if ((proto !== Object.prototype && proto !== null) || depth > 2) return [value];
	return Object.keys(value).flatMap(k => [k, ...parts(value[k], depth + 1)]);
}
const same = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
function answer(question, checker) {
	try {
		return { value: parts(question(checker)) };
	}
	catch (e) {
		return { error: String(e?.message ?? e).split('\n')[0] };
	}
}
const show = list => list.map(v => v && typeof v === 'object' ? `${v.constructor?.name} ${v.name ?? v.id ?? ''}` : String(v)).join(' ').slice(0, 90);

const failures = [];
function compare(label, asked, before, checker) {
	let kept = 0, threw = 0;
	const wrong = new Map();
	for (const [question, ask] of asked) {
		const was = before.get(question);
		if (!was) continue;
		const is = answer(ask, checker);
		if (is.error !== undefined) threw++;
		else if (same(was, is.value)) kept++;
		else {
			const about = question.replace(/(\(| of )(Type|Signature|Symbol) .*/, '$1$2');
			if (!wrong.has(about)) wrong.set(about, []);
			wrong.get(about).push(`${question}: ${show(was)} → ${show(is.value)}`);
		}
	}
	console.log(`${label}: ${before.size} answers, ${kept} as before, ${threw} refused, ${[...wrong.values()].flat().length} wrong`);
	if (!kept) failures.push(`${label}: no answer is as before`);
	for (const list of wrong.values()) failures.push(`${label}: ${list[0]}${list.length > 1 ? ` (and ${list.length - 1} more)` : ''}`);
}

/** The questions that give the same answer twice while nothing changes, with that answer. */
function ask(asked, checker) {
	const first = asked.map(([, question]) => answer(question, checker));
	const before = new Map();
	asked.forEach(([name, question], i) => {
		const again = answer(question, checker);
		if (first[i].value && again.value && same(first[i].value, again.value)) before.set(name, again.value);
	});
	return before;
}
const visitAll = program => {
	const checker = program.getTypeChecker();
	for (const f of program.getRootFileNames()) {
		ts.forEachChild(program.getSourceFile(f), function visit(node) {
			if (ts.isIdentifier(node)) checker.getTypeAtLocation(node);
			ts.forEachChild(node, visit);
		});
	}
};

// What stock's objects have, from a program without a tsconfig (stock's own checker).
const objectNames = {};
{
	const { fileNames, options, file } = project('stock');
	const kinds = objectsOf(ts.createProgram(fileNames, { ...options, configFilePath: undefined }), file('b.ts'));
	for (const kind in kinds) objectNames[kind] = new Set([...kinds[kind].keys()].flatMap(o => [...namesOf(o)]).filter(n => !/^(constructor|checker|id)$/.test(n)));
}

function setup(name) {
	const p = project(name);
	const s = service(p);
	const program = s.service.getProgram(), checker = program.getTypeChecker();
	const asked = questions(objectsOf(program, p.file('b.ts')), objectNames, program.getSourceFile(p.file('b.ts')).statements[1]);
	return { ...p, ...s, program, checker, asked, before: ask(asked, checker) };
}

{
	const p = setup('edit');
	p.edit(p.file('a.ts'), A_EDITED);
	const program = p.service.getProgram();
	if (program === p.program) failures.push('edit: the language service kept its program');
	visitAll(program);
	compare('edit, the old checker', p.asked, p.before, p.checker);
	compare('edit, the new checker', p.asked, p.before, program.getTypeChecker());
}
{
	const p = setup('program');
	const edited = f => f === p.file('a.ts') ? ts.ScriptSnapshot.fromString(A_EDITED) : undefined;
	const host = { ...ts.createCompilerHost(p.options), getScriptSnapshot: edited, getScriptVersion: () => '1' };
	visitAll(ts.createProgram(p.fileNames, p.options, host));
	compare('program, the language service’s checker', p.asked, p.before, p.checker);
}
{
	const p = setup('project');
	const other = project('other');
	fs.writeFileSync(other.file('a.ts'), A_EDITED);
	const program = service(other).service.getProgram();
	visitAll(program);
	compare('project, the other project’s checker', p.asked.filter(([question]) => question.startsWith('checker.')), p.before, program.getTypeChecker());
}

if (failures.length) {
	console.error(`FAIL: ${failures.length}`);
	for (const f of failures) console.error(`  ${f}`);
	process.exit(1);
}
console.log('PASS: an object of a replaced snapshot answers as before or throws');
