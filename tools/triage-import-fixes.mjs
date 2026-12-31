#!/usr/bin/env node
/**
 * The quick fixes that write an import, against stock tsserver: which fixes are
 * offered for each error, in which order, and the text each one leaves; the
 * same for "Add all missing imports", for a paste that needs imports, and for
 * code that "Move to a new file" takes elsewhere. And the module names offered
 * inside `import ""`, which start from the ambient modules.
 *
 * Then the cost of the first one in a project of 1500 modules. It asks
 * TypeScript 7 once: a walk over the modules is what made it take seconds, so
 * the number of requests is checked and the time only printed.
 * "Move to a new file" is measured there too: it looks for the exports the moved
 * code uses and for the files that import it, and must read only those files.
 *
 * Usage: node tools/triage-import-fixes.mjs [case…]
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stockTsserver = process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js';
const tnbTsserver = path.join(repoRoot, 'lib', 'tsserver.js');

const tsconfig = (options = {}) => ({ compilerOptions: { strict: true, types: [], target: 'es2022', module: 'esnext', moduleResolution: 'bundler', noEmit: true, ...options }, include: ['src'] });
const commonjs = { module: 'commonjs', moduleResolution: 'node10', ignoreDeprecations: '6.0' };
const pkg = (name, declarations, manifest = {}) => ({
	[`node_modules/${name}/package.json`]: { name, version: '1.0.0', types: 'index.d.ts', ...manifest },
	[`node_modules/${name}/index.d.ts`]: declarations,
});
const linked = (name, text) => ({
	[`packages/${name}/package.json`]: { name, version: '1.0.0', main: 'index.ts' },
	[`packages/${name}/index.ts`]: text,
});
const react = {
	'package.json': { name: 'app', dependencies: { react: '1' } },
	...pkg('react', 'export = React;\nexport as namespace React;\ndeclare namespace React { function createElement(...a: any[]): any; const useState: any; interface FC {} }\ndeclare global { namespace JSX { interface IntrinsicElements { div: any } interface Element {} } }\n'),
	'node_modules/react/jsx-runtime.d.ts': 'export {};\nexport namespace JSX { interface IntrinsicElements { div: any } interface Element {} }\nexport function jsx(...a: any[]): any;\n',
	'src/Foo.tsx': 'export function Foo() { return null; }\n',
	'src/bar.tsx': 'export default () => null;\n',
	'src/widget.tsx': 'export default function widget() { return null as any; }\n',
	'src/main.tsx': 'const a = <div />;\nconst b = <Foo />;\nconst c = <Bar></Bar>;\nconst d = <Widget />;\nuseState;\nlet f: FC;\nexport {};\n',
};
const js = {
	'tsconfig.json': tsconfig({ allowJs: true, checkJs: true }),
	'src/a.ts': 'export const val = 1;\nexport interface Ifc { a: 1 }\nexport default function def() {}\n',
	'src/c.js': 'exports.fromCjs = 1;\nexports.other = 2;\n',
};
const promoted = {
	'src/a.ts': 'export class A {}\nexport class C {}\nexport default class D {}\n',
	'src/b.ts': 'export class E {}\nexport class F {}\n',
	'src/n.ts': 'export class G {}\n',
	'src/main.ts': 'import type { A, C } from "./a";\nimport type D from "./a";\nimport { type E, F } from "./b";\nimport type * as n from "./n";\nnew A();\nnew D();\nnew E();\nnew F();\nnew n.G();\nlet c: C;\n',
};
const declaredTwice = {
	'tsconfig.json': tsconfig(),
	'package.json': { name: 'app', dependencies: { shims: '1' } },
	...pkg('shims', 'declare module "virtual" { export const virt: 1; }\n'),
	'src/decl.d.ts': 'declare module "virtual" { export const virt: 1; }\n',
	'src/main.ts': 'virt;\nexport {};\n',
};
const manyPackages = Array.from({ length: 11 }, (_, i) => `p${i + 1}`);
const exportEquals = { 'src/eq.ts': 'class Eq {}\nnamespace Eq { export const member = 1; }\nexport = Eq;\n', 'src/main.ts': 'new Eq();\nmember;\nexport {};\n' };
const generated = { 'tsconfig.json': tsconfig(), 'src/a.ts': 'export const val = 1;\n', 'src/gen/a.ts': 'export const val = 1;\n', 'src/main.ts': 'val;\nexport {};\n' };

// Ledger(ts7-import-fix-list) — docs/differences-from-typescript-6.md: `known` has the places where
// TypeScript 7 offers something else than stock, and what it offers.
// Code that moves takes its imports along: one of each way to export.
const moved = {
	'src/types.ts': 'export interface Named { a: 1 }\nexport default class Def { b = 1 }\nexport class Other { c = 1 }\n',
	'src/barrel.ts': 'export * from "./types";\nexport { default as Renamed } from "./types";\n',
	'src/ambient.d.ts': 'declare module "ambient" { export interface Amb { d: 1 } }\ndeclare module "again" { export * from "ambient"; }\n',
	'src/main.ts': 'import Def, { Named, Other as Alias } from "./types";\nimport type { Amb } from "again";\nexport const stays = 1;\nexport default function own() {}\nexport function moves(a: Named, b: Amb) { own(); return [stays, new Def(), new Alias(), a, b]; }\n',
};

const cases = {
	'every kind of export': {
		files: {
			'tsconfig.json': tsconfig(),
			'src/a.ts': 'export const val = 1;\nexport function fn() {}\nexport class Cls { x = 1 }\nexport interface Ifc { a: 1 }\nexport enum En { A }\nexport namespace Ns { export const q = 1; }\nexport type Alias = string;\nexport default function def() {}\n',
			'src/anon-default.ts': 'export default { a: 1 };\n',
			'src/sub/index.ts': 'export * from "../a";\nexport { val as renamed } from "../a";\nexport * as star from "../a";\n',
			'src/sub/deep.ts': 'export const deepOnly = 1;\n',
			'src/main.ts': 'val;\nfn();\nnew Cls();\nlet i: Ifc;\nlet e: En.A;\nNs.q;\nlet al: Alias;\ndef();\nanonDefault;\nrenamed;\nstar;\ndeepOnly;\nexport {};\n',
		},
		paste: 'fn();\nlet pasted: Ifc;\n',
	},
	'a type is not offered for a value': {
		main: 'src/main.tsx',
		files: {
			'tsconfig.json': tsconfig({ jsx: 'preserve' }),
			'src/a.ts': 'export interface Ifc { a: 1 }\nexport type Both = 1;\nexport const Both = 1;\nexport const onlyValue = 1;\n',
			'src/types.ts': 'export interface Button {}\n',
			'src/ui/button.tsx': 'export function Button() { return null; }\n',
			'src/main.tsx': 'Ifc;\nBoth;\nlet b: Both;\nlet o: onlyValue;\n<Button />;\nlet props: Button;\nexport {};\n',
		},
	},
	'imports that are there': {
		files: {
			'tsconfig.json': tsconfig(),
			'src/a.ts': 'export const alpha = 1;\nexport const beta = 2;\nexport const zed = 3;\nexport interface Shape { a: 1 }\nexport default 1;\n',
			'src/b.ts': 'export const bee = 1;\n',
			'src/ns.ts': 'export const inNs = 1;\nexport interface NsType {}\n',
			'src/t.ts': 'export interface T1 {}\nexport interface T2 {}\nexport class T3 {}\n',
			'src/main.ts': '// é 😀\nimport { alpha, zed } from "./a";\nimport type { T1 } from "./t";\nimport * as ns from "./ns";\nalpha; zed; ns; let t: T1;\nbeta;\nlet s: Shape;\na;\ninNs;\nlet nt: NsType;\nlet t2: T2;\nnew T3();\nbee;\n',
		},
		paste: 'beta;\ninNs;\nbee;\n',
	},
	'header, quotes and line endings': {
		files: { 'tsconfig.json': tsconfig(), 'src/a.ts': 'export const val = 1;\n', 'src/main.ts': "#!/usr/bin/env node\r\n/* license */\r\n\r\n// é 😀\r\nconst s = 'é😀'; val;\r\nexport {};\r\n" },
	},
	'a default export and the name of its file': {
		files: {
			'tsconfig.json': tsconfig(),
			'src/useStore.ts': 'const store = 1;\nexport default store;\n',
			'src/useList.ts': 'const list = 1;\nexport { list as default };\n',
			'src/useObject.ts': 'export default { a: 1 };\n',
			'src/useNamed.ts': 'const named = 1;\nexport default named;\n',
			'src/main.ts': 'useStore;\nuseList;\nuseObject;\nnamed;\nexport {};\n',
		},
		known: { '1:1 useStore': [], '2:1 useList': [], all: true },
	},
	'packages': {
		files: {
			'tsconfig.json': tsconfig({ types: ['node'] }),
			'package.json': { name: 'app', dependencies: { listed: '1', '@scope/pkg': '1', untyped: '1', ex: '1', deep: '1' }, devDependencies: { '@types/untyped': '1', '@types/node': '1' } },
			...pkg('listed', 'export declare const fromListed: 1;\nexport declare const shared: 1;\nexport interface ListedType {}\nexport default function listedDefault(): void;\n'),
			...pkg('@scope/pkg', 'export declare const fromScope: 1;\n'),
			...pkg('@types/untyped', 'export declare const fromTypes: 1;\n'),
			'node_modules/untyped/package.json': { name: 'untyped', version: '1.0.0', main: 'index.js' },
			'node_modules/untyped/index.js': 'exports.fromTypes = 1;\n',
			...pkg('transitive', 'export declare const fromTransitive: 1;\n'),
			...pkg('imported', 'export declare const fromImported: 1;\nexport declare const usedImported: 1;\n'),
			...pkg('ex', 'export declare const fromEx: 1;\n', { exports: { '.': { types: './index.d.ts' }, './sub': { types: './dist/sub.d.ts' } } }),
			'node_modules/ex/dist/sub.d.ts': 'export declare const fromExSub: 1;\n',
			...pkg('deep', 'import { deepValue } from "./sub.js";\nexport declare const entry: typeof deepValue;\n'),
			'node_modules/deep/sub.d.ts': 'export declare const deepValue: number;\n',
			...pkg('@types/node', 'declare module "fs" { export function readFileSync(p: string): string; export interface Stats { size: number } }\ndeclare module "node:fs" { export * from "fs"; }\ndeclare module "path" { namespace path { function join(...p: string[]): string } export = path; }\ndeclare module "node:path" { import path = require("path"); export = path; }\n'),
			'src/other.ts': 'import { usedImported } from "imported";\nimport { entry } from "deep";\nusedImported; entry;\n',
			'src/local.ts': 'export const shared = 1;\n',
			'src/main.ts': 'fromListed;\nshared;\nlet l: ListedType;\nlistedDefault();\nfromScope;\nfromTypes;\nfromTransitive;\nfromImported;\nfromEx;\nfromExSub;\ndeepValue;\nreadFileSync("");\nlet st: Stats;\npath.join("");\njoin("");\nexport {};\n',
		},
		known: {
			'8:1 fromImported': ['Add import from "imported"'],
			'11:1 deepValue': [],
			'14:1 path': ['Add import from "node:path"', 'Add import from "path"'],
			'15:1 join': ['Add import from "node:path"', 'Add import from "path"'],
			all: true,
		},
	},
	'packages, includePackageJsonAutoImports off': {
		preferences: { includePackageJsonAutoImports: 'off' },
		files: {
			'tsconfig.json': tsconfig(),
			'package.json': { name: 'app', dependencies: { listed: '1', used: '1' } },
			...pkg('listed', 'export declare const fromListed: 1;\n'),
			...pkg('used', 'export declare const fromUsed: 1;\nexport declare const other: 1;\n'),
			'src/other.ts': 'import { other } from "used";\nother;\n',
			'src/main.ts': 'fromListed;\nfromUsed;\nexport {};\n',
		},
	},
	// Stock looks into the packages that no file imports only if there are at most 10 of them.
	'more than 10 packages': {
		files: {
			'tsconfig.json': tsconfig(),
			'package.json': { name: 'app', dependencies: Object.fromEntries(manyPackages.map(name => [name, '1'])) },
			...Object.assign({}, ...manyPackages.map(name => pkg(name, `export declare const from_${name}: 1;\n`))),
			'src/main.ts': 'from_p1;\nexport {};\n',
		},
		known: { '1:1 from_p1': ['Add import from "p1"'], all: true },
	},
	'packages linked from the folder of the project': {
		files: {
			'tsconfig.json': tsconfig({ paths: { '@aliased': ['./packages/aliased/index.ts'] } }),
			'package.json': { name: 'app', dependencies: { used: '1', spaced: '1', aliased: '1', fresh: '1', installed: '1' } },
			...linked('used', 'export const usedOther = 1;\nexport const fromUsed = 1;\n'),
			...linked('spaced', 'export const fromSpaced = 1;\n'),
			...linked('aliased', 'export const aliasedOther = 1;\nexport const fromAliased = 1;\n'),
			...linked('fresh', 'export const fromFresh = 1;\n'),
			...pkg('installed', 'export declare const installedOther: 1;\nexport declare const fromInstalled: 1;\n'),
			'src/own.ts': 'export const fromOwn = 1;\n',
			'src/other.ts': 'import { usedOther } from "used";\nimport { aliasedOther } from "aliased";\nimport { installedOther } from "installed";\nusedOther; aliasedOther; installedOther;\n',
			'src/main.ts': 'import * as spaced from "spaced";\nspaced;\nfromUsed;\nfromSpaced;\nfromAliased;\nfromFresh;\nfromInstalled;\nfromOwn;\n',
		},
		links: { 'node_modules/used': 'packages/used', 'node_modules/spaced': 'packages/spaced', 'node_modules/aliased': 'packages/aliased', 'node_modules/fresh': 'packages/fresh' },
		known: { '5:1 fromAliased': ['Add import from "@aliased"', 'Add import from "aliased"'] },
	},
	'a linked package that is a referenced project': {
		files: {
			'tsconfig.json': { ...tsconfig(), references: [{ path: 'packages/referenced' }] },
			'package.json': { name: 'app', dependencies: { referenced: '1' } },
			'packages/referenced/tsconfig.json': tsconfig({ noEmit: false, composite: true, rootDir: 'src', outDir: 'dist' }),
			'packages/referenced/package.json': { name: 'referenced', version: '1.0.0', types: 'dist/index.d.ts' },
			'packages/referenced/src/index.ts': 'export const other = 1;\nexport const fromReferenced = 1;\n',
			'packages/referenced/dist/index.d.ts': 'export declare const other = 1;\nexport declare const fromReferenced = 1;\n',
			'src/other.ts': 'import { other } from "referenced";\nother;\n',
			'src/main.ts': 'fromReferenced;\nexport {};\n',
		},
		links: { 'node_modules/referenced': 'packages/referenced' },
	},
	// The program has one of the two, so `off` leaves the import.
	'a module that the project and a package declare': { files: declaredTwice },
	'a module that the project and a package declare, includePackageJsonAutoImports off': { preferences: { includePackageJsonAutoImports: 'off' }, files: declaredTwice },
	'node: prefix': {
		files: {
			'tsconfig.json': tsconfig({ types: ['node'] }),
			'package.json': { name: 'app', devDependencies: { '@types/node': '1' } },
			...pkg('@types/node', 'declare module "fs" { export function readFileSync(p: string): string }\ndeclare module "node:fs" { export * from "fs"; }\ndeclare module "os" { export function cpus(): 1 }\ndeclare module "node:os" { export * from "os"; }\n'),
			'src/main.ts': 'import { cpus } from "node:os";\ncpus();\nreadFileSync("");\n',
		},
		known: { '3:1 readFileSync': ['Add import from "node:fs"', 'Add import from "fs"'] },
	},
	'ambient modules and augmentations': {
		files: {
			'tsconfig.json': tsconfig(),
			'src/decl.d.ts': 'declare module "virtual:thing" { export const virt: 1; const d: 2; export default d; }\n',
			'src/aug.ts': 'export interface Extra {}\ndeclare module "./base" { export interface Augmented { a: 1 } }\n',
			'src/base.ts': 'export const base = 1;\n',
			'src/main.ts': 'virt;\nbase;\nlet x: Augmented;\nexport {};\n',
		},
	},
	// A package adds to its own module, as `@vue/runtime-core` does, and the project to that of the package it lists and to a file of its own.
	'a type through packages that are augmented': {
		paste: 'const pasted: Ref<Local> = ref(makeLocal());\n',
		files: {
			'tsconfig.json': tsconfig(),
			'package.json': { name: 'app', dependencies: { vue: '1' } },
			...pkg('vue', 'export * from "@vue/runtime-core";\n'),
			...pkg('@vue/runtime-core', 'export { Ref, ref } from "@vue/reactivity";\nexport interface Properties {}\ndeclare module "@vue/runtime-core" { export interface Components {} }\n'),
			...pkg('@vue/reactivity', 'export interface Ref<T = any> { value: T }\nexport declare function ref<T>(value: T): Ref<T>;\n'),
			'src/local.ts': 'export interface Local { l: number }\nexport interface Options {}\nexport declare function makeLocal(): Local;\n',
			'src/shims.ts': 'export {};\ndeclare module "vue" { interface Properties { $x: 1 } }\ndeclare module "./local" { interface Options { more: 1 } }\n',
			'src/main.ts': 'import { ref } from "vue";\nlet a: Ref<Local> = ref(makeLocal());\nlet b: Properties, c: Options;\n',
		},
		known: { '3:8 Properties': ['Update import from "vue"', 'Add import from "vue"'] }, // TypeScript 7 also finds it in the project's `declare module "vue"`
	},
	'jsx: react': { main: 'src/main.tsx', files: { 'tsconfig.json': tsconfig({ jsx: 'react' }), ...react } },
	'jsx: react-jsx': { main: 'src/main.tsx', files: { 'tsconfig.json': tsconfig({ jsx: 'react-jsx' }), ...react } },
	'UMD globals': {
		files: {
			'tsconfig.json': tsconfig(),
			'src/umd.d.ts': 'export as namespace Umd;\nexport function go(): void;\n',
			'src/umdEq.d.ts': 'export = eq;\nexport as namespace UmdEq;\ndeclare function eq(): void;\n',
			'src/main.ts': 'Umd.go();\nUmdEq();\nexport {};\n',
		},
	},
	'JavaScript': { main: 'src/main.js', files: { ...js, 'src/main.js': 'const o = require("./c").other;\nval;\n/** @type {Ifc} */\nlet x;\ndef();\nfromCjs;\n' } },
	'JavaScript with import': { main: 'src/main.js', files: { ...js, 'src/main.js': 'import { other } from "./c";\nother;\nval;\n/** @type {Ifc} */\nlet x;\ndef();\nfromCjs;\n' } },
	'JavaScript with require': { main: 'src/main.js', files: { ...js, 'src/main.js': 'const { other } = require("./c");\nconst whole = require("./a");\nother;\nval;\nfromCjs;\n' } },
	'CommonJS file, verbatimModuleSyntax': {
		main: 'src/main.cts',
		files: {
			'tsconfig.json': tsconfig({ module: 'nodenext', moduleResolution: 'nodenext', verbatimModuleSyntax: true }),
			'package.json': { name: 'app' },
			'src/n.cts': 'export const plain = 1;\n',
			'src/ns-eq.cts': 'namespace Merged { export const inMerged = 1; }\nexport = Merged;\n',
			'src/my-eq.cts': 'function myEq() {}\nexport = myEq;\n',
			'src/obj.cts': 'const named = 1;\nexport = { named };\n',
			'src/main.cts': 'plain;\ninMerged;\nmyEq();\nnamed;\nexport {};\n',
		},
		known: { '4:1 named': [], all: true },
	},
	'module, verbatimModuleSyntax': {
		files: {
			'tsconfig.json': tsconfig({ verbatimModuleSyntax: true }),
			'src/a.ts': 'export const val = 1;\nexport interface Ifc { a: 1 }\nexport class Cls {}\nexport default interface Def { a: 1 }\n',
			'src/main.ts': 'val;\nlet i: Ifc;\nlet c: Cls;\nlet d: Def;\nexport {};\n',
		},
	},
	'a type-only import used as a value': { files: { 'tsconfig.json': tsconfig(), ...promoted } },
	'a type-only import used as a value, verbatimModuleSyntax': { files: { 'tsconfig.json': tsconfig({ verbatimModuleSyntax: true }), ...promoted } },
	'export =': { files: { 'tsconfig.json': tsconfig({ ...commonjs, esModuleInterop: true }), ...exportEquals } },
	'export = in a file with import = require()': {
		files: { 'tsconfig.json': tsconfig({ ...commonjs, esModuleInterop: true }), ...exportEquals, 'src/o.ts': 'export = 1;\n', 'src/main.ts': 'import o = require("./o");\no;\nnew Eq();\nmember;\n' },
	},
	'paths': { main: 'src/deep/dir/main.ts', files: { 'tsconfig.json': tsconfig({ paths: { '@/*': ['./src/*'] } }), 'src/lib/one.ts': 'export const one = 1;\n', 'src/deep/dir/main.ts': 'one;\nexport {};\n' } },
	'nodenext': {
		files: { 'tsconfig.json': tsconfig({ module: 'nodenext', moduleResolution: 'nodenext' }), 'package.json': { name: 'app', type: 'module' }, 'src/a.ts': 'export const val = 1;\n', 'src/dir/index.ts': 'export const inDir = 1;\n', 'src/main.ts': 'val;\ninDir;\nexport {};\n' },
	},
	'a barrel that exports the file': {
		main: 'src/feature/user.ts',
		files: { 'tsconfig.json': tsconfig(), 'src/feature/index.ts': 'export * from "./impl";\nexport * from "./user";\n', 'src/feature/impl.ts': 'export const impl = 1;\n', 'src/feature/user.ts': 'impl;\nexport const user = 1;\n', 'src/index.ts': 'export * from "./feature";\n' },
	},
	'members and shorthands': {
		files: { 'tsconfig.json': tsconfig(), 'src/a.ts': 'export const val = 1;\nexport const def = 2;\n', 'src/main.ts': 'const o = { val };\nasync function f() { def; }\nclass K { val = 1; m() { val; } }\nexport {};\n' },
	},
	'importModuleSpecifierPreference': { preferences: { importModuleSpecifierPreference: 'non-relative' }, files: { 'tsconfig.json': tsconfig({ paths: { '@/*': ['./src/*'] } }), 'src/a.ts': 'export const val = 1;\n', 'src/main.ts': 'val;\nexport {};\n' } },
	'importModuleSpecifierEnding': { preferences: { importModuleSpecifierEnding: 'js' }, files: generated },
	'autoImportFileExcludePatterns': { preferences: { autoImportFileExcludePatterns: ['**/gen/*'] }, files: generated },
	'autoImportSpecifierExcludeRegexes': { preferences: { autoImportSpecifierExcludeRegexes: ['/gen/'] }, files: generated },
	'preferTypeOnlyAutoImports': { preferences: { preferTypeOnlyAutoImports: true }, files: { 'tsconfig.json': tsconfig(), 'src/a.ts': 'export interface Ifc {}\nexport const val = 1;\n', 'src/main.ts': 'let i: Ifc;\nval;\nexport {};\n' } },
	'moved code': { move: 5, files: { 'tsconfig.json': tsconfig(), ...moved } },
	'moved code, autoImportFileExcludePatterns': { move: 5, preferences: { autoImportFileExcludePatterns: ['**/types.ts'] }, files: { 'tsconfig.json': tsconfig(), ...moved } },
	'names of modules': {
		names: { line: 1, offset: 9 },
		files: {
			'tsconfig.json': tsconfig(),
			'src/ambient.d.ts': 'declare module "own" { export const own: 1 }\ndeclare module "*.css" { const text: string; export default text }\ndeclare module "short";\n',
			'src/other.ts': 'export const other = 1;\n',
			'src/main.ts': 'import "";\n',
		},
	},
	'quotePreference': { preferences: { quotePreference: 'single' }, files: generated },
};

const MAX_REQUESTS = 20, MAX_MOVE_REQUESTS = 60;

const only = process.argv.slice(2);
const names = Object.keys(cases).filter(name => !only.length || only.includes(name));
const require = createRequire(import.meta.url);
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-import-fixes-')));
const write = (dir, files, links = {}) => {
	for (const [file, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
		fs.writeFileSync(path.join(dir, file), typeof text === 'string' ? text : JSON.stringify(text));
	}
	for (const [link, target] of Object.entries(links)) {
		fs.mkdirSync(path.dirname(path.join(dir, link)), { recursive: true });
		fs.symlinkSync(path.join(dir, target), path.join(dir, link), 'junction');
	}
};

function applyChanges(text, changes) {
	const lines = [0];
	for (let i = 0; i < text.length; i++) if (text[i] === '\n') lines.push(i + 1);
	const offset = ({ line, offset }) => lines[line - 1] + offset - 1;
	for (const { start, end, newText } of changes.map((change, i) => ({ ...change, i })).sort((a, b) => offset(b.start) - offset(a.start) || b.i - a.i)) {
		text = text.slice(0, offset(start)) + newText + text.slice(offset(end));
	}
	return text;
}

// place -> [description, text]; "all" and "paste" -> text
async function answers(tsserverPath) {
	const result = {};
	await withTsserver({ tsserverPath, args: ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'], env: tnbHarnessEnv() }, async ({ send }) => {
		const ask = async (command, args) => {
			const response = await send(command, args);
			if (!response.success) throw new Error(`${command}: ${response.message}`);
			return response.body;
		};
		for (const name of names) {
			const { files, main = 'src/main.ts', preferences, paste, move, names: at } = cases[name];
			const dir = path.join(root, String(Object.keys(cases).indexOf(name)));
			const file = path.join(dir, main), text = files[main];
			await ask('configure', { preferences: { importModuleSpecifierPreference: 'shortest', importModuleSpecifierEnding: 'auto', autoImportFileExcludePatterns: [], autoImportSpecifierExcludeRegexes: [], preferTypeOnlyAutoImports: false, quotePreference: 'auto', includePackageJsonAutoImports: 'auto', ...preferences } });
			await ask('updateOpen', { openFiles: [{ file, fileContent: text, projectRootPath: dir }] });
			const answer = result[name] = {};
			for (const { start, end, code } of await ask('semanticDiagnosticsSync', { file })) {
				const place = `${start.line}:${start.offset} ${text.split('\n')[start.line - 1].slice(start.offset - 1, end.offset - 1)}`;
				const fixes = await ask('getCodeFixes', { file, startLine: start.line, startOffset: start.offset, endLine: end.line, endOffset: end.offset, errorCodes: [code] });
				answer[place] = fixes.filter(fix => fix.fixName === 'import').map(fix => [fix.description, applyChanges(text, fix.changes[0].textChanges)]);
			}
			const all = await ask('getCombinedCodeFix', { scope: { type: 'file', args: { file } }, fixId: 'fixMissingImport' });
			answer.all = applyChanges(text, all.changes[0]?.textChanges ?? []);
			if (paste) {
				const line = text.split('\n').length;
				const pasted = await ask('getPasteEdits', { file, pastedText: [paste], pasteLocations: [{ start: { line, offset: 1 }, end: { line, offset: 1 } }] });
				answer.paste = applyChanges(text, pasted.edits[0]?.textChanges ?? []);
			}
			if (move) {
				const { edits } = await ask('getEditsForRefactor', { file, startLine: move, startOffset: 1, endLine: move, endOffset: text.split('\n')[move - 1].length + 1, refactor: 'Move to a new file', action: 'Move to a new file' });
				answer.move = edits.map(({ fileName, textChanges }) => [path.basename(fileName), applyChanges(fileName === file ? text : '', textChanges)]);
			}
			if (at) answer.names = (await ask('completionInfo', { file, ...at })).entries.map(entry => `${entry.name} (${entry.kind})`).sort();
			await ask('updateOpen', { closedFiles: [file] });
		}
	});
	return result;
}

const requestLog = path.join(root, 'requests.log');
const requests = () => fs.existsSync(requestLog) ? fs.readFileSync(requestLog, 'utf8').match(/ ENTER /g)?.length ?? 0 : 0;

function createService(ts, dir, host, options) {
	const config = ts.getParsedCommandLineOfConfigFile(path.join(dir, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic(d) { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')); } });
	const { fileExists, readFile, readDirectory, directoryExists, getDirectories } = ts.sys;
	const compilerOptions = { ...config.options, ...options };
	const snapshots = new Map();
	return ts.createLanguageService({
		getScriptFileNames: () => config.fileNames,
		getScriptVersion: () => '1',
		getScriptSnapshot: f => {
			if (!snapshots.has(f)) snapshots.set(f, fileExists(f) ? ts.ScriptSnapshot.fromString(readFile(f)) : undefined);
			return snapshots.get(f);
		},
		getCurrentDirectory: () => dir,
		getCompilationSettings: () => compilerOptions,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
		fileExists, readFile, readDirectory, directoryExists, getDirectories,
		...host,
	});
}

// [time, requests to TypeScript 7] of the fix for each error of main.ts, and of moving its function to a new file
function cost(ts, dir) {
	const service = createService(ts, dir);
	const file = path.join(dir, 'src/main.ts');
	const measure = ask => {
		const before = requests();
		const began = performance.now(), cpu = process.cpuUsage();
		const answer = ask();
		const took = performance.now() - began, { user, system } = process.cpuUsage(cpu);
		return [answer, [`${Math.round(took)} ms (CPU ${Math.round((user + system) / 1000)})`, requests() - before]];
	};
	const format = ts.getDefaultFormatCodeSettings('\n');
	const fixes = service.getSemanticDiagnostics(file).map(({ start, length, code }) => {
		const [answer, cost] = measure(() => service.getCodeFixesAtPosition(file, start, start + length, [code], format, {}));
		if (!answer.some(fix => fix.fixName === 'import')) throw new Error('no import fix in the project of 1500 modules');
		return cost;
	});
	const { pos, end } = service.getProgram().getSourceFile(file).statements.find(ts.isFunctionDeclaration);
	const [moved, move] = measure(() => service.getEditsForRefactor(file, format, { pos: pos + 1, end }, 'Move to a new file', 'Move to a new file', {}));
	const changed = moved?.edits.map(edit => path.basename(edit.fileName)).join();
	if (changed !== 'main.ts,user.ts,moves.ts') throw new Error(`moving a function changes ${changed} in the project of 1500 modules`);
	return { fixes, move };
}

// The fix for the type that a comment names in a file that a tool maps to JavaScript, as Vue does a component without `lang`.
function fixInMappedFile(ts, dir) {
	const file = path.join(dir, 'src/main.box');
	const service = createService(ts, dir, {
		getScriptFileNames: () => [file, path.join(dir, 'src/size.ts')],
		getScriptKind: fileName => fileName.endsWith('.box') ? ts.ScriptKind.JS : ts.ScriptKind.Unknown,
	}, { allowNonTsExtensions: true });
	return service.getSemanticDiagnostics(file).flatMap(({ start, length, code }) =>
		service.getCodeFixesAtPosition(file, start, start + length, [code], ts.getDefaultFormatCodeSettings('\n'), {}).filter(fix => fix.fixName === 'import').map(fix => fix.description)
	).join();
}

let failures = 0;
const fail = message => { failures++; console.error(`FAIL ${message}`); };
try {
	names.forEach(name => write(path.join(root, String(Object.keys(cases).indexOf(name))), cases[name].files, cases[name].links));
	const stock = await answers(stockTsserver);
	const tnb = await answers(tnbTsserver);
	let places = 0;
	for (const name of names) {
		const known = cases[name].known ?? {};
		for (const place of new Set([...Object.keys(stock[name]), ...Object.keys(tnb[name])])) {
			const want = stock[name][place], got = tnb[name][place];
			const same = JSON.stringify(want) === JSON.stringify(got);
			places++;
			if (place in known) {
				if (same) fail(`${name}, ${place}: answers as stock now, remove it from known`);
				else if (Array.isArray(known[place]) && JSON.stringify(got?.map(([description]) => description)) !== JSON.stringify(known[place])) fail(`${name}, ${place}: ${JSON.stringify(got)}, expected ${JSON.stringify(known[place])}`);
			}
			else if (!same) fail(`${name}, ${place}\n  stock ${JSON.stringify(want)}\n  tnb   ${JSON.stringify(got)}`);
		}
	}
	console.log(`${names.length} projects, ${places} answers`);

	if (!only.length) {
		const ts = require(path.join(repoRoot, 'lib', 'typescript.js'));
		const mapped = path.join(root, 'mapped');
		write(mapped, { 'tsconfig.json': tsconfig({ allowJs: true, checkJs: true }), 'src/size.ts': 'export type Size = 1 | 2;\n', 'src/main.box': '/** @type {Size} */\nexport const size = 1;\n' });
		// no comparison with stock: it goes by the name of the file, and writes an `import` that JavaScript cannot have
		const fix = fixInMappedFile(ts, mapped), wanted = `Change 'Size' to 'import("./size").Size'`;
		if (fix !== wanted) fail(`a file that is mapped to JavaScript: ${fix}, expected ${wanted}`);

		const dir = path.join(root, 'cost');
		const files = { 'tsconfig.json': tsconfig(), 'src/main.ts': 'import { I7, v7 } from "./f7";\nv777;\nv3;\nv4;\nexport function moves(a: I7) { return [a, v7]; }\n', 'src/user.ts': 'import { moves } from "./main";\nmoves;\n' };
		for (let i = 0; i < 1500; i++) files[`src/f${i}.ts`] = `export const v${i} = ${i};\nexport interface I${i} { a: 1 }\nexport default function d${i}() {}\n`;
		write(dir, files);
		Object.assign(process.env, { TNB_TRACE_RPC: '1', TNB_TRACE_RPC_FILE: requestLog });
		const { fixes: [first, ...later], move } = cost(ts, dir);
		const { fixes: [stockFirst, ...stockLater], move: stockMove } = cost(require(path.join(path.dirname(stockTsserver), 'typescript.js')), dir);
		const show = list => list.map(([time]) => time).join(', ');
		console.log(`1500 modules, the first fix: ${first[0]}, stock ${stockFirst[0]}; the next ones: ${show(later)}, stock ${show(stockLater)}; requests to TypeScript 7: ${[first, ...later].map(([, requests]) => requests).join(', ')}`);
		console.log(`moving a function to a new file: ${move[0]}, stock ${stockMove[0]}; requests to TypeScript 7: ${move[1]}`);
		if (first[1] > MAX_REQUESTS) fail(`the first fix of 1500 modules made ${first[1]} requests, more than ${MAX_REQUESTS}`);
		if (move[1] > MAX_MOVE_REQUESTS) fail(`moving a function in 1500 modules made ${move[1]} requests, more than ${MAX_MOVE_REQUESTS}`);
	}
}
finally {
	fs.rmSync(root, { recursive: true, force: true });
}
process.exit(failures ? 1 : 0);
