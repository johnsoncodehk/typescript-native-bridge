#!/usr/bin/env node
/**
 * Witness: completions of a language service made by typescript-auto-import-cache, as the language servers of Svelte
 * and Astro make theirs (volar-service-typescript). The package makes a second program for the packages that
 * package.json lists, for a host with a `projectService` of its own that is not tsserver's.
 *
 *   first      the whole list and the edit of each auto-import are the ones of TypeScript 6
 *   edited, installed, added
 *              a name that is exported now is offered, with the edit that a new service of TypeScript 6 gives, and one
 *              that is gone is not. (A service of TypeScript 6 behind this package stays with its first list.)
 *
 * Usage: node tools/triage-auto-import-cache.mjs [lib/typescript.js]
 * STOCK_TSSERVER_PATH is TypeScript 6. Exit: 0 = PASS, 1 = FAIL.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveVolarRoot } from './volar-root.mjs';

const require = createRequire(import.meta.url), self = fileURLToPath(import.meta.url);
const cachePackage = path.join(resolveVolarRoot(), 'node_modules', '.pnpm', 'node_modules', 'typescript-auto-import-cache');
const packageFiles = (name, text) => ({
	[`node_modules/${name}/package.json`]: JSON.stringify({ name, version: '1.0.0', types: 'index.d.ts' }),
	[`node_modules/${name}/index.d.ts`]: text,
});
const packageJson = (...names) => JSON.stringify({ name: 'app', dependencies: Object.fromEntries(names.map(name => [name, '1.0.0'])) });
const config = { compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler', lib: ['es2020'], types: [] }, include: ['src'] };
/** What each step writes. A file of src/ is open in the editor too. */
const STEPS = {
	first: {
		'tsconfig.json': JSON.stringify(config),
		'package.json': packageJson('listed'),
		...packageFiles('listed', 'export declare function ofListedPackage(): void;\n'),
		...packageFiles('unlisted', 'export declare function ofUnlistedPackage(): void;\n'),
		'src/exports.ts': 'export const ofFile = 1;\nexport interface TypeOfFile {}\n',
		'src/main.ts': 'const own = 1;\n\n',
	},
	edited: { 'src/exports.ts': 'export const ofFileNow = 1;\nexport interface TypeOfFile {}\n' },
	installed: {
		'package.json': packageJson('listed', 'added'),
		...packageFiles('added', 'export declare function ofAddedPackage(): void;\n'),
		'src/main.ts': 'const own = 1;\nconst typed = 1;\n\n',
	},
	added: { 'src/more.ts': 'export default function ofNewFile() {}\n' },
};

/** The answers of one service, for each of `asked`; the other steps only write. */
function answersOf(tsPath, dir, asked) {
	const ts = require(tsPath), { createLanguageService } = require(cachePackage);
	const at = file => path.join(dir, file).replace(/\\/g, '/'), open = new Map();
	const { options } = ts.parseJsonConfigFileContent(config, ts.sys, dir, undefined, at('tsconfig.json'));
	let version = 0, service;
	const host = {
		...ts.sys,
		getCurrentDirectory: () => dir,
		getCompilationSettings: () => options,
		getProjectVersion: () => String(version),
		getScriptFileNames: () => [...open.keys()],
		getScriptVersion: file => String(open.get(file)?.version ?? 0),
		getScriptSnapshot: file => {
			const text = open.get(file)?.text ?? ts.sys.readFile(file);
			return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
		},
		getDefaultLibFileName: o => ts.getDefaultLibFilePath(o),
		useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
	};
	const preferences = { includeCompletionsForModuleExports: true, includeCompletionsWithInsertText: true }, answers = {};
	for (const [step, files] of Object.entries(STEPS)) {
		version++;
		for (const [file, text] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(at(file)), { recursive: true });
			fs.writeFileSync(at(file), text);
			if (file.startsWith('src/')) open.set(at(file), { text, version });
		}
		if (!asked.includes(step)) continue;
		service ??= createLanguageService(ts, ts.sys, host, h => ts.createLanguageService(h)).languageService;
		const main = at('src/main.ts'), position = open.get(main).text.length - 1;
		const { entries } = service.getCompletionsAtPosition(main, position, preferences);
		answers[step] = {
			list: entries.map(({ data, ...entry }) => [entry.name, Object.entries(entry).filter(([, value]) => value !== undefined).sort()]),
			autoImports: entries.filter(e => e.source).map(e => [
				e.name,
				service.getCompletionEntryDetails(main, position, e.name, {}, e.source, preferences, e.data)?.codeActions?.map(action => [action.description, action.changes.map(change => change.textChanges)]),
			]),
		};
	}
	return answers;
}

if (process.argv[2] === '--ask') {
	const [, , , tsPath, dir, ...asked] = process.argv;
	fs.writeFileSync(path.join(dir, 'answers.json'), JSON.stringify(answersOf(tsPath, dir, asked)));
	process.exit(0);
}

const tsPath = path.resolve(process.argv[2] ?? path.join(path.dirname(self), '..', 'lib', 'typescript.js'));
if (!process.env.STOCK_TSSERVER_PATH) throw new Error('STOCK_TSSERVER_PATH is required (TypeScript 6)');
const stockPath = path.join(path.dirname(path.resolve(process.env.STOCK_TSSERVER_PATH)), 'typescript.js');
const cacheVersion = JSON.parse(fs.readFileSync(path.join(cachePackage, 'package.json'), 'utf8')).version;
console.log(`typescript-auto-import-cache ${cacheVersion}`);
if (cacheVersion !== '0.3.6') throw new Error('another version: check that it still makes a projectService, and take it over here');

// The package keeps what it knows of package.json for the whole process.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-auto-import-cache-')));
const answersIn = (name, tsPath, asked) => {
	const dir = path.join(root, name);
	fs.mkdirSync(dir);
	execFileSync(process.execPath, [self, '--ask', tsPath, dir, ...asked], { stdio: 'inherit' });
	return JSON.parse(fs.readFileSync(path.join(dir, 'answers.json'), 'utf8').replaceAll(`${root.replaceAll('\\', '/')}/${name}/`, ''));
};
let failed = 0;
/** Both are lists of [name, answer]. */
const check = (what, actual, expected) => {
	const [here, stock] = [actual, expected].map(list => new Set(list.map(item => JSON.stringify(item))));
	const differences = [...[...stock].filter(x => !here.has(x)).map(x => `TypeScript 6 ${x}`), ...[...here].filter(x => !stock.has(x)).map(x => `here         ${x}`)];
	if (differences.length) failed++;
	console.log([`${differences.length ? 'FAIL' : 'ok  '} ${what}`, ...differences].join('\n  '));
};
try {
	const steps = Object.keys(STEPS), actual = answersIn('here', tsPath, steps);
	for (const step of steps) {
		const expected = answersIn(`stock-${step}`, stockPath, [step])[step];
		if (step === 'first') check('first: the list', actual[step].list, expected.list);
		check(`${step}: the auto-imports (${expected.autoImports.map(([name]) => name).join(', ')})`, actual[step].autoImports, expected.autoImports);
	}
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}
console.log(failed ? `FAIL: ${failed}` : 'PASS');
process.exit(failed ? 1 : 0);
