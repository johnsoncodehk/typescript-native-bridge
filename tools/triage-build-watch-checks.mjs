#!/usr/bin/env node
/**
 * What a round of `tsc -b --watch` checks: the files that the edit affects, as in stock TypeScript, and no others. And no
 * error is lost by that: each round reports what stock reports, also in files that nobody has edited, and also when the
 * error is older than the round. The .tsbuildinfo, by which a later `tsc -b` goes, says that there are errors.
 *
 * A project of FILES files, which import a type, directly, through another file, or not at all. After each edit the test
 * notes for which files the builder asked its program for errors. TypeScript 7 could check more than that by itself, as it
 * did for every file, once for the errors and once for the .tsbuildinfo. So the types that its checkers have made are
 * counted too: every file has its own.
 *
 * Usage: STOCK_TSSERVER_PATH=<typescript@6 lib/tsserver.js> node tools/triage-build-watch-checks.mjs [lib directory]
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const FILES = 40;
const GLOBALS = ['Array<T> { length: number }', 'Boolean {}', 'CallableFunction {}', 'Function {}', 'IArguments {}', 'NewableFunction {}', 'Number {}', 'Object {}', 'RegExp {}', 'String {}'].map(name => `interface ${name}\n`).join('');
// Each member of the class is a type of its own.
const own = i => `class Own${i} {\n${Array.from({ length: 60 }, (_, m) => `\tm${m} = { own${i}_${m}: ${m} };\n`).join('')}}\n`;
const config = (options, more) => JSON.stringify({ compilerOptions: { strict: true, noLib: true, types: [], target: 'es2022', module: 'esnext', moduleResolution: 'bundler', rootDir: 'src', outDir: 'out', ...options, ...more }, include: ['src'] });
const OPTIONS = {
	'emits': {},
	'declaration': { declaration: true },
	'only checks': { noEmit: true },
	'isolatedModules': { isolatedModules: true },
	'incremental': { incremental: true },
	'composite': { composite: true },
};
const shape = (type, body = '') => `export interface Shape { value: ${type} }\nexport function make(value: ${type}): Shape { ${body}return { value }; }\n`;
const files = options => ({
	'tsconfig.json': config(options),
	'src/globals.d.ts': GLOBALS,
	'src/shape.ts': shape('number'),
	'src/through.ts': 'export * from "./shape";\n',
	'src/alone.ts': `export const alone = 0;\n${own('Alone')}`,
	'src/error.ts': 'export const error: number = 0;\n',
	...Object.fromEntries(Array.from({ length: FILES }, (_, i) => [
		`src/f${i}.ts`,
		`${i % 4 === 3 ? '' : `import { make } from "./${i % 4 === 2 ? 'through' : 'shape'}";\nexport const value${i}: number = make(${i}).value;\n`}export const other${i} = ${i};\n${own(i)}`,
	])),
});
/** What each round writes. `undefined`: the file goes. */
const ROUNDS = {
	'a file that nobody imports': () => ({ 'src/alone.ts': `export const alone = 1;\n${own('Alone')}` }),
	'an error there': () => ({ 'src/error.ts': 'export const error: number = "";\n' }),
	'another file, and the error stays': () => ({ 'src/alone.ts': `export const alone = 2;\n${own('Alone')}` }),
	'the body of a function that others import': () => ({ 'src/shape.ts': shape('number', 'value; ') }),
	'the type that others import': () => ({ 'src/shape.ts': shape('string') }),
	'another file, and the errors of the others stay': () => ({ 'src/alone.ts': `export const alone = 3;\n${own('Alone')}` }),
	'a file that imports, by its body': () => ({ 'src/f0.ts': `import { make } from "./shape";\nexport const value0: string = make("").value;\nexport const other0 = 0;\n${own(0)}` }),
	'the type is right again': () => ({ 'src/shape.ts': shape('number') }),
	'the error is gone': () => ({ 'src/error.ts': 'export const error: number = 0;\n', 'src/f0.ts': files({})['src/f0.ts'] }),
	'a global type': () => ({ 'src/globals.d.ts': `${GLOBALS}interface Number { more: string }\n` }),
	'a new file': () => ({ 'src/new.ts': 'export const fresh = 0;\n' }),
	'the new file goes, and a file that others import': () => ({ 'src/new.ts': undefined, 'src/through.ts': undefined }),
	'it is there again': () => ({ 'src/through.ts': 'export * from "./shape";\n' }),
	'an error of the syntax': () => ({ 'src/alone.ts': 'export const alone = ;\n' }),
	'the type, while there is an error of the syntax': () => ({ 'src/shape.ts': shape('string') }),
	'the syntax is right again': () => ({ 'src/alone.ts': `export const alone = 4;\n${own('Alone')}` }),
	'an option': options => ({ 'tsconfig.json': config(options, { noUnusedLocals: true }) }),
	'another option, and the type is right again': options => ({ 'tsconfig.json': config(options, { strict: false }), 'src/shape.ts': shape('number') }),
	'the last edit': () => ({ 'src/alone.ts': `export const alone = 5;\n${own('Alone')}` }),
};

if (process.argv[2] === '--child') {
	const [libDir, dir] = process.argv.slice(3);
	const ts = createRequire(import.meta.url)(path.join(libDir, 'typescript.js'));
	const answers = {};
	let time = Date.now();
	for (const [name, options] of Object.entries(OPTIONS)) {
		const root = `${dir}/${name}`.replace(/\\/g, '/');
		const write = (file, text) => {
			if (text === undefined) return fs.rmSync(`${root}/${file}`);
			fs.mkdirSync(path.dirname(`${root}/${file}`), { recursive: true });
			fs.writeFileSync(`${root}/${file}`, text);
			fs.utimesSync(`${root}/${file}`, new Date(time += 5000), new Date(time));
		};
		for (const [file, text] of Object.entries(files(options))) write(file, text);
		const errors = [], fileWatchers = new Map(), folderWatchers = new Set();
		let timers = [], asked = [], types = 0;
		const system = {
			...ts.sys,
			watchFile: (f, callback) => (fileWatchers.set(f, callback), { close: () => fileWatchers.get(f) === callback && fileWatchers.delete(f) }),
			watchDirectory: (d, callback) => {
				const watcher = { d, callback };
				folderWatchers.add(watcher);
				return { close: () => folderWatchers.delete(watcher) };
			},
			setTimeout: (callback, _ms, ...args) => timers.push(() => callback(...args)),
			clearTimeout: timer => timers[timer - 1] = undefined,
		};
		const createProgram = (...args) => {
			const builder = ts.createEmitAndSemanticDiagnosticsBuilderProgram(...args), program = builder.getProgram();
			const { getBindAndCheckDiagnostics } = program;
			program.getBindAndCheckDiagnostics = (file, ...rest) => (asked.push(path.basename(file.fileName)), getBindAndCheckDiagnostics(file, ...rest));
			return builder;
		};
		const host = ts.createSolutionBuilderWithWatchHost(system, createProgram, d => errors.push(`${d.file ? path.basename(d.file.fileName) : ''}@${d.start ?? ''} TS${d.code}`), () => {}, () => {});
		// The last moment that the builder has its program.
		host.afterProgramEmitAndDiagnostics = builder => types = builder.getProgram().getTypeCount();
		const watch = ts.createSolutionBuilderWithWatch(host, [`${root}/tsconfig.json`], {});
		const answer = step => {
			const info = fs.existsSync(`${root}/tsconfig.tsbuildinfo`) ? JSON.parse(fs.readFileSync(`${root}/tsconfig.tsbuildinfo`, 'utf8')) : {};
			// A new process goes by this. The build info of an incremental project has the errors themselves, or the files that were not checked.
			const saysErrors = !!(info.errors || info.semanticErrors || info.semanticDiagnosticsPerFile?.length);
			answers[`${name}: ${step}`] = { errors: errors.splice(0), asked: [...new Set(asked)].sort(), saysErrors, types };
			asked = [], types = 0;
		};
		watch.build();
		answer('the first build');
		for (const [step, edits] of Object.entries(ROUNDS)) {
			for (const [file, text] of Object.entries(edits(options))) {
				const full = `${root}/${file}`, event = text === undefined ? ts.FileWatcherEventKind.Deleted : fs.existsSync(full) ? ts.FileWatcherEventKind.Changed : ts.FileWatcherEventKind.Created;
				write(file, text);
				fileWatchers.get(full)?.(full, event, new Date(time));
				if (event !== ts.FileWatcherEventKind.Changed) for (const { d, callback } of [...folderWatchers]) if (full.startsWith(`${d}/`)) callback(full);
			}
			for (let i = 0; i < timers.length; i++) timers[i]?.();
			timers = [];
			answer(step);
		}
		watch.close();
	}
	fs.writeFileSync(`${dir}/answers.json`, JSON.stringify(answers));
	process.exit(0);
}

if (!process.env.STOCK_TSSERVER_PATH) throw new Error('STOCK_TSSERVER_PATH is required');
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-build-watch-checks-')));
function answersOf(libDir) {
	const own = fs.mkdtempSync(path.join(dir, 'p'));
	const { stderr, status, signal } = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', libDir, own], { encoding: 'utf8' });
	if (status !== 0) throw new Error(`no answers from ${libDir} (${status ?? signal})\n${stderr.slice(-2000)}`);
	return JSON.parse(fs.readFileSync(path.join(own, 'answers.json'), 'utf8'));
}
try {
	const stock = answersOf(path.dirname(process.env.STOCK_TSSERVER_PATH)), fork = answersOf(path.resolve(process.argv[2] ?? path.join(import.meta.dirname, '..', 'lib')));
	let wrong = 0, few = 0;
	const fail = (step, message) => (wrong++, console.error(`FAIL ${step}\n  ${message}`));
	for (const [step, expected] of Object.entries(stock)) {
		const got = fork[step], ofAll = answers => answers[`${step.split(':')[0]}: the first build`].types;
		for (const key of ['errors', 'asked']) {
			if (JSON.stringify(got[key]) !== JSON.stringify(expected[key])) fail(step, `${key}: ${JSON.stringify(got[key])}\n  not ${JSON.stringify(expected[key])}`);
		}
		if (got.saysErrors !== !!got.errors.length) fail(step, `the build info says ${got.saysErrors ? 'errors' : 'no error'}, and the round reported ${got.errors.length}`);
		if (expected.types > ofAll(stock) / 4) continue;
		few++;
		if (got.types > ofAll(fork) / 2) fail(step, `${got.types} types, of ${ofAll(fork)} for all files, to check ${expected.asked.length} of them`);
	}
	if (few < 30) throw new Error(`only ${few} rounds check a part of the files`);
	console.log(`${wrong ? 'FAIL' : 'PASS'}: ${Object.keys(stock).length} rounds, ${few} of them for a few files, ${wrong} wrong`);
	process.exitCode = wrong ? 1 : 0;
}
finally {
	fs.rmSync(dir, { recursive: true, force: true });
}
