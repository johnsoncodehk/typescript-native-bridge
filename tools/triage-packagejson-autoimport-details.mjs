#!/usr/bin/env node
/**
 * Witness: auto-import candidates follow stock's package.json rules, and every
 * candidate offered resolves through completionEntryDetails. Each phase is a
 * project, a preference set and the candidates stock 6.0.3 offers there
 * (measured against stock tsserver), with their isPackageJsonImport flag:
 *   provider  the provider entry (`ufo`) carries the flag on entry AND data; a
 *             subpath already in the host program (`ufo/host`) does not.
 *             Details round-trips data alone, so the data flag is what selects
 *             the resolver's program.
 *   off       includePackageJsonAutoImports "off": the host has no provider, so
 *             stock offers only the in-program subpath; a flagged entry would
 *             send details to the absent provider (TypeError on getTypeChecker).
 *   declared  candidates declared outside node_modules are importable whatever
 *             package.json lists: an ambient `declare module "ambi"` in a
 *             project file (data.ambientModuleName) and a `paths` alias. The
 *             package.json filter judges the declaring file, not the specifier.
 *   linked    packages that the project depends on and that are linked from the
 *             workspace, built and as sources alone. Their files are outside of
 *             node_modules, so the entry carries no flag (stock's does); the
 *             import and the type come all the same.
 *   packages-off, -auto, -on  every kind of package at once: installed or linked
 *             from the workspace, with a file or an ambient module, imported by
 *             another file (`-used`) or not. The quick fix has to offer the same
 *             ones. With "off" stock offers what the program has, however the
 *             package got into node_modules.
 *   project-and-package, two-packages, augmentations  -off, -auto, -on: several
 *             files declare the module, and the program has one of them. That is
 *             enough: the entry is there with every preference, without the flag.
 *             An augmented module is named by its own file. With more than ten
 *             dependencies there is no provider (`-many-dependencies`), and a
 *             wrong flag loses the entry.
 *   project-and-unlisted-package  the project declares the module and so does a
 *             package that it imports but does not list.
 *   node10, no-exports  packages that say where their types are only in
 *             `exports`: with .d.mts and .d.ts apart (`dual`), and with a
 *             subpath alone (`subonly/one`). TypeScript 6 does not read
 *             `exports` for the provider there, so no program has the file that
 *             the entry of TypeScript 7 names; the entry has to import all the
 *             same. `stock` lists what stock offers.
 *   deep-module  pinned known divergence (engine): a non-entrypoint module of a
 *             listed package that is in the program; stock offers it, tsgo's
 *             registry indexes entrypoints only (`stock` lists stock's answer).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tsserverPath = path.resolve(process.argv[2] ?? path.join(repoRoot, 'lib', 'tsserver.js'));

const ufo = {
	'package.json': JSON.stringify({ dependencies: { ufo: '*' } }),
	'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'nodenext', moduleResolution: 'nodenext' }, include: ['*.ts'] }),
	'host.ts': 'import { parsePath } from "ufo/host";\nparsePath;\n',
	'node_modules/ufo/package.json': JSON.stringify({
		name: 'ufo',
		exports: {
			'.': { types: './dist/index.d.ts', import: './dist/index.mjs' },
			'./host': { types: './dist/host.d.ts', import: './dist/host.mjs' },
		},
	}),
	'node_modules/ufo/dist/index.d.ts': 'export declare function joinURL(...paths: string[]): string;\n',
	'node_modules/ufo/dist/index.mjs': 'export function joinURL() {}\n',
	'node_modules/ufo/dist/host.d.ts': 'export declare function parsePath(path: string): string;\nexport declare function joinURL(path: string): string;\n',
	'node_modules/ufo/dist/host.mjs': 'export function parsePath() {}\nexport function joinURL() {}\n',
	'main.ts': 'joinURL;\n',
};

const packageFiles = (dir, name, text) => ({
	[`${dir}/${name}/package.json`]: JSON.stringify({ name, main: './index.js', types: './index.d.ts' }),
	[`${dir}/${name}/index.d.ts`]: text,
});
const zebraAndUsed = 'export declare const zebra: number;\nexport declare const used: number;\n';
const everyKindOfPackage = {
	files: {
		'package.json': JSON.stringify({ dependencies: Object.fromEntries(['installed', 'installed-used', 'installed-ambient', 'linked', 'linked-used', 'linked-ambient'].map(name => [name, '*'])) }),
		'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'esnext', moduleResolution: 'bundler', types: [] }, include: ['*.ts'] }),
		...packageFiles('node_modules', 'installed', zebraAndUsed),
		...packageFiles('node_modules', 'installed-used', zebraAndUsed),
		...packageFiles('node_modules', 'installed-ambient', 'declare module "in-installed" { export const zebra: number; }\n'),
		...packageFiles('packages', 'linked', zebraAndUsed),
		...packageFiles('packages', 'linked-used', zebraAndUsed),
		...packageFiles('packages', 'linked-ambient', 'declare module "in-linked" { export const zebra: number; }\n'),
		'used.ts': 'import { used } from "installed-used";\nimport { used as other } from "linked-used";\nused; other;\n',
		'main.ts': 'zebra;\n',
	},
	links: Object.fromEntries(['linked', 'linked-used', 'linked-ambient'].map(name => [`node_modules/${name}`, `packages/${name}`])),
	query: 'zebra',
	fixes: true,
};
const withProvider = [['in-installed', true], ['in-linked', false], ['installed', true], ['installed-used', false], ['linked', false], ['linked-used', false]];

// Modules that several files declare by name: any of the files counts, not the
// one that the registry happens to find last.
const project = (dependencies, files) => ({
	files: {
		'package.json': JSON.stringify({ dependencies: Object.fromEntries(dependencies.map(name => [name, '*'])) }),
		'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'esnext', moduleResolution: 'bundler', types: [] }, include: ['*.ts'] }),
		...files,
		'main.ts': 'zebra;\n',
	},
	query: 'zebra',
});
const declares = name => `declare module "${name}" { export const zebra: number; }\n`;
const inProjectAndPackage = { ...packageFiles('node_modules', 'shims', declares('virtual')), 'declared.d.ts': declares('virtual') };
const others = Array.from({ length: 11 }, (_, i) => `other${i}`);
// The order of two packages is not fixed, so one pair could pass by chance.
const pairs = Array.from({ length: 8 }, (_, i) => i);
const inTwoPackages = {
	...project(pairs.flatMap(i => [`listed${i}`, `used${i}`]), {
		...Object.assign({}, ...pairs.flatMap(i => ['listed', 'used'].map(name => packageFiles('node_modules', name + i, declares(`virtual${i}`))))),
		'used.d.ts': pairs.map(i => `/// <reference types="used${i}" />\n`).join(''),
	}),
	expected: pairs.map(i => [`virtual${i}`, false]),
};
const augmentation = 'import "augmented";\ndeclare module "augmented" { export const zebra: number; }\n';
const inAugmentations = {
	...project(['augmented', 'plugin'], {
		...packageFiles('node_modules', 'augmented', 'export declare const own: number;\n'),
		...packageFiles('node_modules', 'plugin', augmentation),
		'augments.ts': augmentation,
	}),
	expected: [['augmented', false]],
	moduleFile: 'node_modules/augmented/index.d.ts',
};

const onlyInExports = compilerOptions => ({
	'package.json': JSON.stringify({ dependencies: { dual: '*', subonly: '*' } }),
	'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'esnext', types: [], ...compilerOptions }, include: ['*.ts'] }),
	'node_modules/dual/package.json': JSON.stringify({
		name: 'dual',
		main: './dist/index.js',
		exports: { '.': { import: { types: './dist/index.d.mts', default: './dist/index.mjs' }, require: { types: './dist/index.d.ts', default: './dist/index.js' } } },
	}),
	'node_modules/dual/dist/index.d.mts': 'export declare const zebra: number;\n',
	'node_modules/dual/dist/index.d.ts': 'export declare const zebra: number;\n',
	'node_modules/subonly/package.json': JSON.stringify({ name: 'subonly', exports: { './one': { types: './dist/one.d.ts', default: './dist/one.js' } } }),
	'node_modules/subonly/dist/one.d.ts': 'export declare const zebra: number;\n',
	'main.ts': 'zebra;\n',
});

const phases = [
	{ name: 'provider', files: ufo, preferences: { includePackageJsonAutoImports: 'on' }, query: 'joinURL', expected: [['ufo', true], ['ufo/host', false]] },
	{ name: 'off', files: ufo, preferences: { includePackageJsonAutoImports: 'off' }, query: 'joinURL', expected: [['ufo/host', false]] },
	{
		name: 'declared',
		files: {
			'package.json': JSON.stringify({ dependencies: { ufo: '*' } }),
			'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'esnext', moduleResolution: 'bundler', paths: { '@lib/*': ['./lib/*'] } }, include: ['*.ts', 'lib/*.ts'] }),
			'ambient.d.ts': 'declare module "ambi" {\n  export function sharedName(): void;\n}\n',
			'lib/thing.ts': 'export function sharedName() {}\n',
			'main.ts': 'sharedName;\n',
		},
		preferences: {},
		query: 'sharedName',
		expected: [['@lib/thing', false], ['ambi', false]],
	},
	{
		name: 'linked',
		files: {
			'package.json': JSON.stringify({ dependencies: { built: 'workspace:*', sources: 'workspace:*' } }),
			'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'esnext', moduleResolution: 'bundler', types: [] }, include: ['*.ts'] }),
			'packages/built/package.json': JSON.stringify({ name: 'built', main: './index.js', types: './index.d.ts' }),
			'packages/built/index.d.ts': 'export declare const zebra: number;\n',
			'packages/sources/package.json': JSON.stringify({ name: 'sources', main: './index.js', types: './index.d.ts' }),
			'packages/sources/index.ts': 'export const zebra: number = 1;\n',
			'main.ts': 'zebra;\n',
		},
		links: { 'node_modules/built': 'packages/built', 'node_modules/sources': 'packages/sources' },
		preferences: {},
		query: 'zebra',
		expected: [['built', false], ['sources', false]],
		shown: 'const zebra: number',
	},
	{ name: 'packages-off', ...everyKindOfPackage, preferences: { includePackageJsonAutoImports: 'off' }, expected: [['installed-used', false], ['linked-used', false]] },
	{ name: 'packages-auto', ...everyKindOfPackage, preferences: { includePackageJsonAutoImports: 'auto' }, expected: withProvider },
	{ name: 'packages-on', ...everyKindOfPackage, preferences: { includePackageJsonAutoImports: 'on' }, expected: withProvider },
	...['off', 'auto', 'on'].flatMap(includePackageJsonAutoImports => [
		{ name: `project-and-package-${includePackageJsonAutoImports}`, ...project(['shims'], inProjectAndPackage), preferences: { includePackageJsonAutoImports }, expected: [['virtual', false]] },
		{ name: `two-packages-${includePackageJsonAutoImports}`, ...inTwoPackages, preferences: { includePackageJsonAutoImports } },
		{ name: `augmentations-${includePackageJsonAutoImports}`, ...inAugmentations, preferences: { includePackageJsonAutoImports } },
	]),
	{
		name: 'project-and-package-many-dependencies',
		...project(['shims', ...others], { ...inProjectAndPackage, ...Object.assign({}, ...others.map(name => packageFiles('node_modules', name, 'export {};\n'))) }),
		preferences: {},
		expected: [['virtual', false]],
	},
	{
		name: 'project-and-unlisted-package',
		...project(['other'], { ...inProjectAndPackage, ...packageFiles('node_modules', 'other', 'export {};\n'), 'uses.ts': 'import "shims";\n' }),
		preferences: {},
		expected: [['virtual', false]],
	},
	// Ledger(ts7-autoimport-exports): stock offers `dual`, and nothing of `subonly`.
	...Object.entries({
		node10: { moduleResolution: 'node10', ignoreDeprecations: '6.0' },
		'no-exports': { moduleResolution: 'bundler', resolvePackageJsonExports: false },
	}).map(([name, compilerOptions]) => ({
		name,
		files: onlyInExports(compilerOptions),
		preferences: {},
		query: 'zebra',
		expected: [['dual', true], ['subonly/one', true]],
		stock: [['dual', true]],
	})),
	{
		// Known divergence, engine behaviour: stock offers every program file
		// of a listed package, so a module only reached through the package's
		// own imports yields `deep/dist/sub`; tsgo's auto-import registry
		// indexes package entrypoints (directories only for deep-imported
		// packages), and pristine tsgo 7.0.2's LSP offers nothing here either.
		name: 'deep-module',
		files: {
			'package.json': JSON.stringify({ dependencies: { deep: '*' } }),
			'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'nodenext', moduleResolution: 'nodenext' }, include: ['*.ts'] }),
			'host.ts': 'import { entry } from "deep";\nentry;\n',
			'node_modules/deep/package.json': JSON.stringify({ name: 'deep', types: './dist/index.d.ts' }),
			'node_modules/deep/dist/index.d.ts': 'import { deepValue } from "./sub.js";\nexport declare const entry: typeof deepValue;\n',
			'node_modules/deep/dist/sub.d.ts': 'export declare const deepValue: number;\n',
			'main.ts': 'deepValue;\n',
		},
		preferences: {},
		query: 'deepValue',
		expected: [],
		stock: [['deep/dist/sub', false]],
	},
];

const runPhase = async ({ name, files, links = {}, preferences, query, expected, shown, fixes, moduleFile }) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), `tnb-packagejson-autoimport-${name}-`));
	try {
		for (const [file, text] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
			fs.writeFileSync(path.join(root, file), text);
		}
		for (const [link, target] of Object.entries(links)) {
			fs.mkdirSync(path.dirname(path.join(root, link)), { recursive: true });
			fs.symlinkSync(path.join(root, target), path.join(root, link), 'junction');
		}
		const main = path.join(root, 'main.ts');
		const offset = query.length + 1;
		return await withTsserver({
			tsserverPath,
			args: ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'],
			env: tnbHarnessEnv(),
		}, async ({ send }) => {
			await send('configure', { preferences: { includeCompletionsForModuleExports: true, ...preferences } });
			await send('updateOpen', { changedFiles: [], closedFiles: [], openFiles: [{ file: main, fileContent: files['main.ts'], projectRootPath: root }] });
			const completion = await send('completionInfo', { file: main, line: 1, offset, includeExternalModuleExports: true });
			const bySource = new Map((completion.body?.entries ?? [])
				.filter(item => item.name === query && item.source)
				.map(item => [item.source, item]));
			const got = [...bySource.keys()].sort();
			const want = expected.map(([source]) => source).sort();
			if (got.join() !== want.join()) throw new Error(`${name}: expected ${query} from [${want.join(', ')}], got [${got.join(', ')}]`);

			if (fixes) {
				const fix = await send('getCodeFixes', { file: main, startLine: 1, startOffset: 1, endLine: 1, endOffset: offset, errorCodes: [2304] });
				const offered = [...new Set(fix.body?.map(({ description }) => /^Add import from "(.*)"$/.exec(description)?.[1]))].sort();
				if (offered.join() !== want.join()) throw new Error(`${name}: expected quick fixes from [${want.join(', ')}], got [${offered.join(', ')}]`);
			}

			const results = [];
			for (const [source, expectedFlag] of expected) {
				const item = bySource.get(source);
				if (Boolean(item.isPackageJsonImport) !== expectedFlag || Boolean(item.data?.isPackageJsonImport) !== expectedFlag) {
					throw new Error(`${name} ${source}: flags=[${Boolean(item.isPackageJsonImport)}, ${Boolean(item.data?.isPackageJsonImport)}], want [${expectedFlag}, ${expectedFlag}]`);
				}
				if (moduleFile && item.data?.fileName !== path.join(root, moduleFile)) throw new Error(`${name} ${source}: file ${item.data?.fileName}, want ${moduleFile}`);
				if (expectedFlag && !item.data?.tnbCompletionData) throw new Error(`${name} ${source}: lost native completion resolve data`);

				const details = await send('completionEntryDetails', {
					file: main,
					line: 1,
					offset,
					entryNames: [{ name: item.name, source: item.source, data: item.data }],
				});
				if (!details.success) throw new Error(`${name} ${source}: ${details.message || 'completionEntryDetails failed'}`);
				const edit = details.body?.[0]?.codeActions?.flatMap(action => action.changes ?? [])
					.filter(change => change.fileName === main)
					.flatMap(change => change.textChanges ?? [])
					.find(change => change.newText.includes(`from "${source}"`));
				if (!edit) throw new Error(`${name} ${source}: completionEntryDetails returned no import edit`);
				const type = details.body[0].displayParts.map(part => part.text).join('');
				if (shown !== undefined && type !== shown) throw new Error(`${name} ${source}: shows ${JSON.stringify(type)}, want ${JSON.stringify(shown)}`);
				results.push({ source, edit: edit.newText.trim() });
			}
			return results;
		});
	}
	finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
};

for (const phase of phases) {
	const pinned = phase.stock ? ` (known divergence: stock offers ${JSON.stringify(phase.stock.map(([source]) => source))})` : '';
	console.log(`ok package-json auto-import ${phase.name}: ${JSON.stringify(await runPhase(phase))}${pinned}`);
}
process.exit(0);
