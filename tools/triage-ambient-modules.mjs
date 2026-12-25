#!/usr/bin/env node
/**
 * Witness: getAmbientModules() has every `declare module "…"` of the program, as in TypeScript 6: with one that is
 * declared in several files whole, with patterns ("*.svg"), and each the same symbol that an import of the module
 * gives. For a program of createProgram, for one of a language service, and again after an edit. The fixture has as
 * many modules as the types of Node, each with its twin under `node:`.
 *
 * The order is that of the program and has to be the same each time; TypeScript 6 has another one.
 *
 * Usage: node tools/triage-ambient-modules.mjs [lib/typescript.js]
 * STOCK_TSSERVER_PATH is TypeScript 6. Exit: 0 = PASS, 1 = FAIL.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (!process.env.STOCK_TSSERVER_PATH) throw new Error('STOCK_TSSERVER_PATH is required (TypeScript 6)');
const tnb = require(path.resolve(process.argv[2] ?? path.join(repoRoot, 'lib', 'typescript.js')));
const stock = require(path.join(path.dirname(path.resolve(process.env.STOCK_TSSERVER_PATH)), 'typescript.js'));

const many = Array.from({ length: 60 }, (_, i) => `declare module "m${i}" { export function f${i}(): void; export class C${i} {} }
declare module "node:m${i}" { export * from "m${i}"; }
`);
const files = {
	'tsconfig.json': '{}',
	'zeta.d.ts': 'declare module "zeta" { const value: number; export = value; }\n',
	'one.d.ts': 'declare module "one" { export const a: number; export default a; }\ndeclare module "*.svg" { const url: string; export default url; }\n',
	'more.d.ts': 'declare module "one" { export const b: string; export interface Later {} }\n',
	'empty.d.ts': 'declare module "untyped";\ndeclare module "empty" {}\n',
	'many.d.ts': many.join(''),
	'augments.ts': 'export {};\ndeclare module "one" { interface Later { added: true } }\ndeclare module "./used" { interface Own { more: 1 } }\n',
	'used.ts': 'import { a, b, type Later } from "one";\nimport url from "./x.svg";\nimport * as m from "node:m7";\nimport zeta = require("zeta");\nexport interface Own { a: 1 }\nexport const all = [a, b, url, m, zeta];\nexport type { Later };\n',
};

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-ambient-modules-')));
const at = name => path.join(dir, name).replace(/\\/g, '/');
for (const [name, text] of Object.entries(files)) fs.writeFileSync(at(name), text);

const failures = [];
const check = (what, run) => {
	try { run(); console.log(`ok   ${what}`); }
	catch (e) { failures.push(what); console.error(`FAIL ${what}\n${e.message.split('\n').slice(0, 30).join('\n')}`); }
};

/** What a program has for each module, by name. */
function modulesOf(ts, program) {
	const checker = program.getTypeChecker(), used = program.getSourceFile(at('used.ts')), imported = new Map();
	for (const { moduleSpecifier } of used.statements.filter(ts.isImportDeclaration)) {
		const symbol = checker.getSymbolAtLocation(moduleSpecifier);
		imported.set(symbol.name, symbol);
	}
	const list = checker.getAmbientModules();
	return {
		order: list.map(m => m.name),
		modules: Object.fromEntries(list.map(m => [m.name, {
			declaredIn: m.declarations.map(d => path.basename(d.getSourceFile().fileName)).sort(),
			exports: checker.getExportsOfModule(m).map(e => e.name).sort(),
			table: [...m.exports?.keys() ?? []].map(String).sort(),
			member: checker.tryGetMemberInModuleExports('b', m)?.name,
			imported: imported.has(m.name) ? imported.get(m.name) === m : undefined,
		}]).sort(([a], [b]) => a < b ? -1 : 1)),
	};
}

function run(ts) {
	const { options } = ts.parseJsonConfigFileContent({ compilerOptions: { module: 'esnext', moduleResolution: 'bundler', strict: true, types: [], lib: ['es2020'] } }, ts.sys, dir, undefined, at('tsconfig.json'));
	const texts = new Map(Object.entries(files).filter(([f]) => f.endsWith('.ts')).map(([f, text]) => [at(f), { text, version: 1 }]));
	const service = ts.createLanguageService({
		getCompilationSettings: () => options,
		getCurrentDirectory: () => dir,
		getDefaultLibFileName: o => ts.getDefaultLibFilePath(o),
		getScriptFileNames: () => [...texts.keys()],
		getScriptVersion: f => String(texts.get(f)?.version ?? 0),
		getScriptSnapshot: f => {
			const text = texts.get(f)?.text ?? ts.sys.readFile(f);
			return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
		},
		fileExists: ts.sys.fileExists,
		readFile: ts.sys.readFile,
	});
	const create = () => modulesOf(ts, ts.createProgram([...texts.keys()], options));
	const result = { create: create(), again: create(), service: modulesOf(ts, service.getProgram()) };
	const more = texts.get(at('more.d.ts'));
	more.text += 'declare module "added" { export const now: 1; }\ndeclare module "one" { export const c: 2; }\n';
	more.version++;
	result.edited = modulesOf(ts, service.getProgram());
	service.dispose();
	return result;
}

try {
	const expected = run(stock), actual = run(tnb);
	assert(expected.create.modules['"one"'].exports.includes('b') && expected.create.modules['"*.svg"'], 'the fixture shows the case');
	for (const [step, what] of Object.entries({ create: 'a program of createProgram', service: 'a language service', edited: 'a language service after an edit' })) {
		check(`${what} has the ${Object.keys(expected[step].modules).length} modules of TypeScript 6`, () => assert.deepStrictEqual(actual[step].modules, expected[step].modules));
	}
	check('the order is the same each time', () => assert.deepStrictEqual(actual.again.order, actual.create.order));
}
finally {
	fs.rmSync(dir, { recursive: true, force: true });
}
if (failures.length) {
	console.error(`\nFAIL (${failures.length})`);
	process.exit(1);
}
console.log('\nPASS');
process.exit(0);
