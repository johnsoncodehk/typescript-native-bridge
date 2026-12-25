#!/usr/bin/env node
/**
 * `"types": ["*"]` takes every type package that is there when the program is made. One
 * that was deleted is not asked for any more: `npm uninstall @types/x` is no error.
 *
 * It was TS2688, "Cannot find type definition file for 'x'", in the next program of the
 * process, and the one after that was right again: TypeScript 7 lists a folder as the disk
 * has it, and adds what it has read there before, also when that is gone. A single file
 * that was deleted from a type root was listed as a folder, and so asked for as a package.
 *
 * Each case deletes, renames or adds, and makes programs in the ways that tools do. What
 * is expected is what stock 6.0.3 answers; give its typescript.js to see that.
 *
 * Usage: node tools/triage-type-packages-that-go.mjs [path/to/typescript.js]
 * Exit: 0 = PASS, 1 = FAIL.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ts = createRequire(import.meta.url)(path.resolve(process.argv[2] ?? path.join(repoRoot, 'lib', 'typescript.js')));
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-type-packages-')));

const declares = name => `declare const ${name}: number;\n`;
const two = { 'types/gone/index.d.ts': declares('gone'), 'types/here/index.d.ts': declares('here') };
const inNodeModules = files => Object.fromEntries(Object.entries(files).map(([name, text]) => [name.replace('types/', 'app/node_modules/@types/'), text]));
const typeRoots = { types: ['*'], typeRoots: ['../types'] };
/** The files, the options, what changes (undefined: deleted), and the packages that the program has then. */
const cases = {
	'a package is deleted': [two, typeRoots, { 'types/gone': undefined }, ['here']],
	'a package of node_modules/@types is deleted': [inNodeModules(two), { types: ['*'] }, { 'app/node_modules/@types/gone': undefined }, ['here']],
	'all packages are deleted': [inNodeModules(two), { types: ['*'] }, { 'app/node_modules': undefined }, []],
	'a package has another name': [two, typeRoots, { 'types/gone': undefined, 'types/came/index.d.ts': declares('came') }, ['came', 'here']],
	'a package comes': [two, typeRoots, { 'types/came/index.d.ts': declares('came') }, ['came', 'gone', 'here']],
	'a file beside the packages is deleted': [{ ...two, 'types/loose.d.ts': declares('loose') }, typeRoots, { 'types/loose.d.ts': undefined }, ['gone', 'here'], ['../types/*.d.ts']],
	// What the options name has to be there.
	'a package that `types` names is deleted': [two, { ...typeRoots, types: ['gone', 'here'] }, { 'types/gone': undefined }, ['here'], [], ['TS2688 gone']],
};

const errorsOf = diagnostics => diagnostics.map(({ code, messageText }) => `TS${code} ${/'([^']*)'/.exec(ts.flattenDiagnosticMessageText(messageText, ' '))?.[1]}`);
const lookAt = program => ({
	errors: errorsOf([...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics(), ...program.getSemanticDiagnostics()]),
	packages: program.getSourceFiles().map(file => /\/(\w+)\/index\.d\.ts$/.exec(file.fileName)?.[1]).filter(Boolean).sort(),
});
/** Each gives, for the project that it opens, what is there and what every program after a change has. */
const ways = {
	'createProgram with the program before': ({ parse }) => {
		let program;
		return () => {
			const { fileNames: rootNames, options } = parse();
			return [lookAt(program = ts.createProgram({ rootNames, options, oldProgram: program }))];
		};
	},
	createProgram: ({ parse }) => () => {
		const { fileNames: rootNames, options } = parse();
		return [lookAt(ts.createProgram({ rootNames, options }))];
	},
	'a language service, after an edit': ({ parse, main }) => {
		let version = 0;
		const text = name => name === main ? `${fs.readFileSync(name, 'utf8')}// ${version}\n` : ts.sys.readFile(name);
		const service = ts.createLanguageService({
			...ts.sys, useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
			getCompilationSettings: () => parse().options, getScriptFileNames: () => parse().fileNames,
			getScriptVersion: name => name === main ? String(version) : '1',
			getScriptSnapshot: name => text(name) === undefined ? undefined : ts.ScriptSnapshot.fromString(text(name)),
			getCurrentDirectory: () => path.dirname(main), getDefaultLibFileName: ts.getDefaultLibFilePath,
		});
		return () => {
			version++;
			return [{ ...lookAt(service.getProgram()), errors: errorsOf([...service.getCompilerOptionsDiagnostics(), ...service.getSemanticDiagnostics(main)]) }];
		};
	},
	'a program that watches': ({ config, main }) => {
		const files = new Set(), directories = new Set(), timers = [], programs = [];
		const watcher = (watchers, name, callback) => {
			const entry = [name, callback];
			watchers.add(entry);
			return { close: () => watchers.delete(entry) };
		};
		const system = {
			...ts.sys, watchFile: (name, callback) => watcher(files, name, callback), watchDirectory: (name, callback) => watcher(directories, name, callback),
			setTimeout: (callback, _delay, ...args) => timers.push(() => callback(...args)), clearTimeout: id => void (timers[id - 1] = undefined),
		};
		const host = ts.createWatchCompilerHost(config, {}, system, ts.createSemanticDiagnosticsBuilderProgram, () => {}, () => {});
		host.afterProgramCreate = builder => programs.push(lookAt(builder.getProgram()));
		ts.createWatchProgram(host);
		return changed => {
			for (const [name, isThere] of changed ?? []) {
				for (const [file, callback] of [...files]) {
					if (file === name || !isThere && file.startsWith(`${name}/`)) callback(file, isThere ? ts.FileWatcherEventKind.Created : ts.FileWatcherEventKind.Deleted, isThere ? undefined : ts.missingFileModifiedTime);
				}
				// A new folder comes first, then its file.
				for (const place of isThere ? [path.posix.dirname(name), name] : [name]) {
					for (const [directory, callback] of [...directories]) if (place.startsWith(`${directory}/`)) callback(place);
				}
			}
			for (let i = 0; i < timers.length; i++) {
				const run = timers[i];
				timers[i] = undefined;
				run?.();
			}
			// Several rounds can follow: none of them has an error of its own, and the last one has the packages.
			const rounds = programs.splice(0);
			return [{ errors: [...new Set(rounds.flatMap(round => round.errors))], packages: rounds.at(-1)?.packages }];
		};
	},
};

const failures = [];
for (const [name, [files, options, change, packages, include = [], errors = []]] of Object.entries(cases)) {
	for (const [way, open] of Object.entries(ways)) {
		const root = fs.mkdtempSync(path.join(temp, 'case-')).replaceAll('\\', '/'), main = `${root}/app/main.ts`, config = `${root}/app/tsconfig.json`;
		const write = files => Object.entries(files).map(([file, text]) => {
			const at = `${root}/${file}`;
			if (text === undefined) fs.rmSync(at, { recursive: true });
			else {
				fs.mkdirSync(path.dirname(at), { recursive: true });
				fs.writeFileSync(at, text);
			}
			return [at, text !== undefined];
		});
		write({ ...files, 'app/main.ts': 'export {};\n', 'app/tsconfig.json': JSON.stringify({ compilerOptions: { noEmit: true, lib: ['es5'], module: 'esnext', moduleResolution: 'bundler', ...options }, include: ['*.ts', ...include] }) });
		const parse = () => ts.getParsedCommandLineOfConfigFile(config, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
		const make = open({ parse, main, config });
		const before = Object.keys(files).map(file => /\/(\w+)\/index/.exec(file)?.[1]).filter(Boolean).sort();
		const actual = [...make(), ...make(write(change)), ...make()];
		// The watching one has made its first program before it was asked, and none where nothing changed.
		const expected = [{ errors: [], packages: before }, { errors, packages }, way === 'a program that watches' ? { errors: [], packages: undefined } : { errors, packages }];
		if (JSON.stringify(actual) !== JSON.stringify(expected)) failures.push(`${name}, ${way}:\n    ${JSON.stringify(actual)}\n    instead of\n    ${JSON.stringify(expected)}`);
	}
}
fs.rmSync(temp, { recursive: true, force: true });
const count = Object.keys(cases).length * Object.keys(ways).length;
if (failures.length) {
	console.log(`FAIL: ${failures.length} of ${count}\n  ${failures.join('\n  ')}`);
	process.exit(1);
}
console.log(`PASS: ${count} cases`);
process.exit(0);
