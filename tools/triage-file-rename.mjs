#!/usr/bin/env node
/**
 * The edits for the new name of a file or folder (`getEditsForFileRename`) and the references to a file
 * (`getFileReferences`), TNB against stock 6.0.3.
 *
 * - The same answers in the same order for each kind of path that can lead to a file. An editor asks for the edits before the
 *   file has its new name or after that, when the imports of the old name lead nowhere.
 * - The module resolver of a host is asked for the imports of a whole file only, as that of the server expects it.
 * - The question reads the syntax trees of the files to edit at most. It once read those of the whole program: more than ten
 *   seconds and 2 GB for the first question in a large project.
 *
 * Usage: STOCK_TSSERVER_PATH=... node tools/triage-file-rename.mjs [text of the questions to ask]
 */
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const files = {
	'tsconfig.json': `{
	"compilerOptions": {
		"strict": true, "noEmit": true, "target": "es2022", "module": "nodenext", "jsx": "react-jsx", "jsxImportSource": "view", "resolveJsonModule": true,
		"allowArbitraryExtensions": true, "lib": ["es5"], "types": [], "typeRoots": ["./types"], "rootDirs": ["./src", "./generated"],
		"paths": { "@/*": ["./src/*"], "only": ["./src/only.ts"] }
	},
	"files": ["./src/globals.ts", "./src/listed.ts"],
	"include": ["src/**/*", "generated", "out/*.d.ts", "types"],
	"exclude": ["./src/excluded"]
}
`,
	'package.json': `{ "name": "app", "type": "module", "exports": { "./*": "./src/*.ts" }, "imports": { "#util": "./src/util.ts", "#src/*": "./src/*" } }`,
	'src/util.ts': 'export const util = 1;\nexport type Util = typeof util;\n',
	'src/only.ts': 'export const only = 1;\n',
	'src/listed.ts': 'export const listed = 1;\n',
	'src/globals.ts': 'declare const everywhere: 1;\n',
	'src/data.json': '{ "data": 1 }\n',
	'src/style.d.css.ts': 'declare const style: string;\nexport default style;\n',
	'src/style.css': '',
	'src/untyped.js': 'export const untyped = 1;\n',
	'src/built.js': 'export const built = 1;\n',
	'src/built.ts': 'export const built = 1;\n',
	'src/equals.cts': 'class Equals {}\nexport = Equals;\n',
	'src/Comp.vue': '<template></template>\n',
	'src/shims.d.ts': `declare module '*.vue' { const component: {}; export default component; }\ndeclare module 'ambient' { export const ambient: 1; }\n`,
	'src/quote\'s/it.ts': 'export const it = 1;\n',
	'src/imports.ts': `/// <reference path="./globals.ts" />
/// <reference path='../src/listed.ts' />
/// <reference types="typed" />
import { util } from './util.js';
import { util as again, type Util } from "./util.ts";
import * as all from '../src/util.js';
import { util as mapped } from '@/util';
import { util as own } from 'app/util';
import { util as hash } from '#util';
import { util as hashes } from '#src/util.ts';
import { only } from 'only';
import data from './data.json' with { type: 'json' };
import style from './style.css';
import { untyped } from './untyped.js';
import { built } from './built.js';
import Equals = require('./equals.cjs');
import Comp from './Comp.vue';
import { ambient } from 'ambient';
import { missing } from './missing.js';
import { missing as pack } from 'missing';
import { inner } from './lib/index.js';
import { deep } from './lib/deep/deep.js';
import { it } from './quote\\'s/it.js';
import { made } from './made.js';
import { source } from '../out/source.js';
import { dep } from 'dep';
export * from './util.js';
export { util as renamed } from './util.js';
const later = import('./util.js');
type Imported = import('./util.js').Util;
declare module './util.js' { interface Added {} }
`,
	'src/view.tsx': `import { util } from './util.js';
export const view = <a>{util}</a>;
`,
	'src/reference.ts': `/// <reference path="./globals.ts" />
/// <reference path="./gone.ts" />
everywhere;
`,
	'src/lib/index.ts': `import { util } from '../util.js';
import { deep } from './deep/deep.js';
import { listed } from '#src/listed.ts';
export const inner = [util, deep, listed];
`,
	'src/lib/deep/deep.ts': `import { inner } from '../index.js';
import data from '../../data.json' with { type: 'json' };
export const deep: 1 = 1;
inner; data;
`,
	'src/excluded/no.ts': `import { util } from '../util.js';\n`,
	'src/apart.ts': 'export const apart = 1;\n',
	'src/apart-too.ts': `import { apart } from './apart.js';\n`,
	'generated/made.ts': `import { util } from './util.js';\nexport const made = util;\n`,
	'out/source.d.ts': 'export declare const source = 1;\n//# sourceMappingURL=source.d.ts.map\n',
	'out/source.d.ts.map': '{"version":3,"file":"source.d.ts","sourceRoot":"","sources":["../written/source.ts"],"names":[],"mappings":"AAAA,eAAO,MAAM,MAAM,IAAI,CAAC"}',
	'written/source.ts': 'export const source = 1;\n',
	'types/typed/index.d.ts': 'declare const typed: 1;\n',
	'node_modules/dep/package.json': '{ "name": "dep", "version": "1.0.0", "type": "module", "types": "./index.d.ts" }',
	'node_modules/dep/index.d.ts': `export { dep } from './dep.js';\n`,
	'node_modules/dep/dep.d.ts': 'export declare const dep: 1;\n',
	'node_modules/view/package.json': '{ "name": "view", "version": "1.0.0", "exports": { "./jsx-runtime": { "types": "./jsx-runtime.d.ts" } } }',
	'node_modules/view/jsx-runtime.d.ts': 'export declare function jsx(): void;\nexport declare namespace JSX { interface IntrinsicElements { a: {} } }\n',
};
const renames = [
	['src/util.ts', 'src/tool.ts'],
	['src/util.ts', 'src/lib/deep/util.ts'],
	['src/util.ts', 'src/Util.ts'],
	['src/util.ts', 'generated/util.ts'],
	['src/only.ts', 'src/single.ts'],
	['src/listed.ts', 'src/list.ts'],
	['src/globals.ts', 'src/lib/globals.ts'],
	['src/gone.ts', 'src/here.ts'],
	['src/data.json', 'src/values.json'],
	['src/style.d.css.ts', 'src/look.d.css.ts'],
	['src/untyped.js', 'src/plain.js'],
	['src/built.ts', 'src/construct.ts'],
	['src/built.js', 'src/construct.js'],
	['src/equals.cts', 'src/same.cts'],
	['src/Comp.vue', 'src/Part.vue'],
	['src/lib/index.ts', 'src/lib/main.ts'],
	['src/lib/index.ts', 'src/index.ts'],
	['src/lib/deep/deep.ts', 'src/deep.ts'],
	['src/lib', 'src/library'],
	['src/lib/deep', 'src/deep'],
	['src/quote\'s', 'src/both"\'s'],
	['src/imports.ts', 'src/lib/imports.ts'],
	['src/view.tsx', 'views/view.tsx'],
	['src', 'source'],
	['src/excluded', 'src/out-of-it'],
	['generated/made.ts', 'src/made.ts'],
	['written/source.ts', 'written/origin.ts'],
	['written', 'typed'],
	['node_modules/dep/dep.d.ts', 'node_modules/dep/other.d.ts'],
	['src/apart.ts', 'src/alone.ts'],
];

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-file-rename-'))).replace(/\\/g, '/');
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

/** The same value with its properties in one order. */
const sorted = value => Array.isArray(value) ? value.map(sorted)
	: value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1).map(([key, of]) => [key, sorted(of)]))
	: value;

const require = createRequire(import.meta.url);
function load(tsPath) {
	const ts = require(tsPath);
	const format = ts.getDefaultFormatCodeSettings('\n');
	return (root, resolvesImports) => {
		const { fileNames, options } = ts.parseJsonConfigFileContent(ts.readConfigFile(`${root}/tsconfig.json`, ts.sys.readFile).config, ts.sys, root, undefined, `${root}/tsconfig.json`);
		const service = ts.createLanguageService({
			...ts.sys,
			useCaseSensitiveFileNames: () => true,
			getCompilationSettings: () => options,
			getScriptFileNames: () => fileNames,
			getScriptVersion: () => '0',
			getScriptSnapshot: file => ts.sys.fileExists(file) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(file)) : undefined,
			getCurrentDirectory: () => root,
			getDefaultLibFileName: ts.getDefaultLibFilePath,
			...resolvesImports && {
				resolveModuleNameLiterals(literals, importer, redirect, options, file) {
					const names = new Set(literals.map(literal => literal.text));
					if (!file.imports.every(({ text }) => names.has(text))) throw new Error(`the host is asked only for ${[...names]} of ${importer}`);
					return literals.map(literal => ts.resolveModuleName(literal.text, importer, options, ts.sys, undefined, redirect, ts.getModeForUsageLocation(file, literal, options)));
				},
			},
		});
		const answer = ask => {
			try {
				return (ask() ?? []).map(one => JSON.stringify(sorted(one)).replaceAll(root, ''));
			}
			catch (error) {
				return [`throws ${error.message}`.replaceAll(root, '')];
			}
		};
		return {
			files: () => service.getProgram().getSourceFiles().map(file => file.fileName).filter(file => file.startsWith(root)).map(file => file.slice(root.length + 1)),
			edits: (from, to) => answer(() => service.getEditsForFileRename(`${root}/${from}`, `${root}/${to}`, format, {})),
			references: file => answer(() => service.getFileReferences(`${root}/${file}`)),
			trees: () => service.getProgram().getSourceFiles().filter(file => Object.hasOwn(file, 'statements')).map(file => path.basename(file.fileName)),
		};
	};
}
const stock = load(path.join(path.dirname(process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js'), 'typescript.js'));
const tnb = load(path.join(import.meta.dirname, '../lib/typescript.js'));

/** The project on the disk, with one of its files or folders at another place. */
function write(name, from, to) {
	const root = `${dir}/${name}`;
	for (const [file, text] of Object.entries(files)) {
		const at = `${root}/${file === from || file.startsWith(from + '/') ? to + file.slice(from.length) : file}`;
		fs.mkdirSync(path.dirname(at), { recursive: true });
		fs.writeFileSync(at, text);
	}
	return root;
}

let questions = 0, answers = 0, failed = 0;
function check(what, got, want) {
	questions++;
	answers += want.length;
	if (got.join('\n') === want.join('\n')) return;
	failed++;
	console.log(`FAIL ${what}\n  want ${want.join('\n       ')}\n  got  ${got.join('\n       ')}`);
}
const isAsked = what => what.includes(process.argv[2] ?? '');

const root = write('before');
if (isAsked('trees')) {
	const side = tnb(root), trees = [];
	for (const [what, ask, want] of [
		['references', () => side.references('src/apart.ts'), []],
		// An import that leads nowhere may have led to the file: there is one in imports.ts.
		['edits', () => side.edits('src/apart.ts', 'src/alone.ts'), ['apart-too.ts', 'apart.ts', 'imports.ts']],
	]) {
		ask();
		const read = side.trees().filter(file => !trees.includes(file));
		check(`trees that the ${what} read`, read.sort(), want);
		trees.push(...read);
	}
}
const before = [stock, tnb].map(open => open(root));
for (const file of before[0].files()) {
	const what = `references ${file}`;
	if (!isAsked(what)) continue;
	let want = before[0].references(file);
	// TypeScript 6 adds the import of the JSX runtime to every module, TypeScript 7 to those with JSX.
	if (file.endsWith('jsx-runtime.d.ts')) want = want.filter(reference => reference.includes('.tsx"'));
	check(what, before[1].references(file), want);
}
for (const [i, [from, to]] of renames.entries()) {
	const what = `${from} -> ${to}`;
	if (isAsked(`${what} before`)) check(`${what} before`, before[1].edits(from, to), before[0].edits(from, to));
	if (!isAsked(`${what} after`)) continue;
	const after = write(`after${i}`, from, to), [want, got] = [stock, tnb].map(open => open(after).edits(from, to));
	check(`${what} after`, got, want);
}
for (const at of ['before', 'after']) {
	const [from, to] = ['src/only.ts', 'src/single.ts'], what = `${from} -> ${to} ${at}, for a host that resolves imports`;
	if (!isAsked(what)) continue;
	const own = write(`resolves-${at}`, ...at === 'after' ? [from, to] : []), [want, got] = [stock, tnb].map(open => open(own, true).edits(from, to));
	check(what, got, want);
}

console.log(`${questions} questions, ${answers} answers, ${failed} failed`);
process.exit(failed || !answers ? 1 : 0);
