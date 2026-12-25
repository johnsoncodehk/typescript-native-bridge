#!/usr/bin/env node
/**
 * What `tsc -b` reads again from one project to the next, compared with stock
 * TypeScript.
 *
 * A build keeps the declaration files, the .json files, and which files are
 * there, as it found them first, except for what it writes itself; every other
 * file is read again for each project. TNB compared all files of a project with
 * the disk before it went on to the next one: with 25 projects that share a
 * package of 1,500 files, a build took 5 % longer for it.
 *
 * The files change while the build runs, or between two builds of one process.
 * `first` and `last` read the same files, and `middle` is built between them.
 * Each case runs with TypeScript's own host, and with one that looks into each
 * file that it passes on, as vue-tsc does: TNB asks such a host for every file.
 *
 * It keeps them for one `build()` only. A caller that has the projects built one
 * at a time can write files in between, and the next project has to be checked
 * with those: TNB took the files of the project before, and reported no errors.
 *
 * Usage: STOCK_TSSERVER_PATH=<typescript@6 lib/tsserver.js> node tools/triage-build-reads-once.mjs
 * TNB_LIB=<typescript.js> asks another build. Exit: 0 = PASS, 1 = FAIL.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const require = createRequire(import.meta.url);
const tnb = require(process.env.TNB_LIB ?? path.join(import.meta.dirname, '../lib/typescript.js'));
const stock = require(process.env.STOCK_TYPESCRIPT_PATH
	?? (process.env.STOCK_TSSERVER_PATH ? path.join(path.dirname(process.env.STOCK_TSSERVER_PATH), 'typescript.js') : '/tmp/stock-ts-p3/package/lib/typescript.js'));

const text = 'export declare const value: ', aNumber = `${text}number;\n`, aString = `${text}string;\n`;
const numberOfPackage = 'import { value } from "pkg";\nexport const isNumber: number = value;\n';
/** `answer`: where it is not stock's. `files`: before the build. `during`: written by somebody else when `middle` writes its output. `between`: written before a second build. `own`: the text of a host for a file in a project. */
const cases = {
	'a declaration file that the build writes': {
		files: { 'middle/out/index.d.ts': aNumber, 'middle/src/index.ts': 'export const value: string = "";\n' },
		imports: '../../middle/out/index',
	},
	'a declaration file that the build writes, and that was not there': {
		files: { 'middle/src/index.ts': 'export const value: string = "";\n' },
		imports: '../../middle/out/index',
		// Stock keeps that the import found nothing, and says TS2307 again.
		answer: 'first/src/index.ts 2307, last/src/index.ts 2322',
	},
	'a .json file that the build writes': {
		files: { 'middle/out/data.json': '{ "value": 1 }\n', 'middle/src/data.json': '{ "value": "" }\n', 'middle/src/index.ts': 'import data from "./data.json";\nexport { data };\n' },
		imports: '../../middle/out/data.json',
	},
	'a source file that somebody else writes meanwhile': {
		files: { 'shared.ts': 'export const value = 1;\n' },
		imports: '../../shared',
		during: { 'shared.ts': 'export const value = "";\n' },
	},
	'a file of a package that somebody else writes meanwhile': {
		files: { 'node_modules/pkg/index.d.ts': aNumber, 'middle/src/index.ts': 'export { value } from "pkg";\n' },
		imports: 'pkg',
		during: { 'node_modules/pkg/index.d.ts': aString },
	},
	'a file of a package, written between two builds': {
		files: { 'node_modules/pkg/index.d.ts': aNumber },
		imports: 'pkg',
		between: { 'node_modules/pkg/index.d.ts': aString },
	},
	'a file of a package, written between two rounds of a watch that builds after an edit': {
		files: { 'node_modules/pkg/index.d.ts': aNumber },
		imports: 'pkg',
		between: { 'node_modules/pkg/index.d.ts': aString },
		watch: true,
	},
	'a package that is installed between two builds': {
		files: {},
		imports: 'pkg',
		between: { 'node_modules/pkg/index.d.ts': aNumber },
	},
	// These are in each of the three projects.
	'a file of a package that the host has a text of its own for': {
		files: { 'node_modules/pkg/index.d.ts': aNumber, 'middle/src/index.ts': numberOfPackage },
		imports: 'pkg',
		own: { 'node_modules/pkg/index.d.ts': () => aString },
	},
	'a file of a package that the host has a text of its own for in the first project': {
		files: { 'node_modules/pkg/index.d.ts': aNumber, 'middle/src/index.ts': numberOfPackage },
		imports: 'pkg',
		own: { 'node_modules/pkg/index.d.ts': project => project === 'first' ? aString : undefined },
	},
	'a file of a package that the host has a text of its own for from the second project on': {
		files: { 'node_modules/pkg/index.d.ts': aNumber, 'middle/src/index.ts': numberOfPackage },
		imports: 'pkg',
		own: { 'node_modules/pkg/index.d.ts': project => project === 'first' ? undefined : aString },
	},
	'a file of a package that the host keeps, written between two builds': {
		files: { 'node_modules/pkg/index.d.ts': aNumber, 'middle/src/index.ts': numberOfPackage },
		imports: 'pkg',
		between: { 'node_modules/pkg/index.d.ts': aString },
		own: { 'node_modules/pkg/index.d.ts': () => aNumber },
	},
};

function run(ts, { files, imports, during = {}, between, watch, own }, looksIntoFiles) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-build-reads-'))).replace(/\\/g, '/');
	const write = files => {
		for (const [name, text] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(`${dir}/${name}`), { recursive: true });
			fs.writeFileSync(`${dir}/${name}`, text);
		}
	};
	const reads = `import * as all from "${imports}";\nexport const isNumber: number = ("default" in all ? (all as any as { default: { value: typeof all extends { default: { value: infer V } } ? V : never } }).default : all).value;\n`;
	const project = (name, text) => ({
		[`${name}/tsconfig.json`]: JSON.stringify({
			compilerOptions: { composite: true, rootDir: name === 'middle' ? 'src' : '..', outDir: 'out', strict: true, types: [], lib: ['es5'], target: 'es2022', module: 'esnext', moduleResolution: 'bundler', resolveJsonModule: true },
			include: ['src', 'src/*.json', '../shared.ts', '../middle/out'],
		}),
		...text && { [`${name}/src/index.ts`]: text },
	});
	write({
		'tsconfig.json': JSON.stringify({ files: [], references: ['first', 'middle', 'last'].map(name => ({ path: `./${name}` })) }),
		...project('first', reads),
		...project('middle', 'export const middle = 1;\n'),
		...project('last', reads),
		...files,
	});
	const answers = [], errors = [], watchers = new Map(), timers = [];
	const system = {
		...ts.sys,
		writeFile(fileName, ...rest) {
			ts.sys.writeFile(fileName, ...rest);
			if (fileName.endsWith('middle/out/index.js')) write(during);
		},
		watchFile: (fileName, callback) => (watchers.set(fileName, callback), { close: () => watchers.delete(fileName) }),
		watchDirectory: () => ({ close() {} }),
		setTimeout: (callback, _ms, ...args) => timers.push(() => callback(...args)),
		clearTimeout: timer => timers[timer - 1] = undefined,
	};
	let building;
	const objects = new Map(), hosts = new Set();
	const createProgram = (rootNames, options, host, ...rest) => {
		building = options && path.basename(path.dirname(options.configFilePath));
		if (host && !hosts.has(host)) {
			hosts.add(host);
			const { getSourceFile } = host;
			host.getSourceFile = (fileName, ...rest) => {
				const text = own?.[path.posix.relative(dir, fileName)]?.(building);
				if (text === undefined) {
					const file = getSourceFile(fileName, ...rest);
					return file?.text === undefined ? undefined : file;
				}
				if (!objects.has(text)) objects.set(text, Object.assign(ts.createSourceFile(fileName, text, rest[0]), { version: text }));
				return objects.get(text);
			};
		}
		return ts.createEmitAndSemanticDiagnosticsBuilderProgram(rootNames, options, host, ...rest);
	};
	const host = (watch ? ts.createSolutionBuilderWithWatchHost : ts.createSolutionBuilderHost)(system, looksIntoFiles ? createProgram : undefined, d => errors.push(`${d.file ? path.relative(dir, d.file.fileName) : ''} ${d.code}`), () => {}, () => {});
	const answer = () => answers.push(errors.splice(0).join(', ') || 'no errors');
	const build = () => {
		const builder = (watch ? ts.createSolutionBuilderWithWatch : ts.createSolutionBuilder)(host, [`${dir}/tsconfig.json`], { force: !watch });
		builder.build();
		answer();
		return builder;
	};
	const builder = build();
	// An input with the time of the output is up to date, and the clock of a file system ticks every few milliseconds.
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
	if (between) write(between);
	if (watch) {
		for (const fileName of [`${dir}/first/src/index.ts`, `${dir}/last/src/index.ts`]) {
			fs.appendFileSync(fileName, '// edited\n');
			watchers.get(fileName)(fileName, ts.FileWatcherEventKind.Changed);
		}
		for (let i = 0; i < timers.length; i++) timers[i]?.();
		answer();
		builder.close();
	}
	else if (between) build();
	fs.rmSync(dir, { recursive: true, force: true });
	return answers.join(' | ');
}

/** The projects `a`, `b` and `c`, which read the same files, built one at a time: the builder, what is called, and for which project. */
const inTurn = {
	'a build of each project': [[0, 'build', 'a'], [0, 'build', 'b'], [0, 'build', 'c']],
	'a build of the references of a project, and of that project': [[0, 'buildReferences', 'b'], [0, 'build', 'b'], [0, 'build', 'c']],
	'a build of one project, and the projects that are left': [[0, 'build', 'a'], [0, 'next'], [0, 'next']],
	'two builders, one after the other': [[0, 'build', 'a'], [1, 'build', 'b'], [0, 'build', 'c'], [1, 'build', 'c']],
	'two builders, one of which has begun': [[0, 'build', 'a'], [1, 'next'], [0, 'build', 'b']],
};
/** Written by somebody else after each step; null: deleted. */
const writtenBetween = [
	{ 'node_modules/pkg/index.d.ts': aString, 'shared/data.json': '{ "value": "" }\n' },
	{ 'shared/data.json': '{ "value": 1 }\n', 'shared/global.d.ts': 'declare const ofAll: string;\n', 'a/out/a/index.d.ts': 'export declare const own: string;\n' },
	{ 'shared/global.d.ts': 'declare const ofAll: number;\n', 'node_modules/pkg/index.d.ts': null, 'node_modules/pkg/package.json': '{ "name": "pkg", "version": "2.0.0", "types": "other.d.ts" }\n', 'node_modules/pkg/other.d.ts': aString },
];
function runInTurn(ts, steps, watch, looksIntoFiles) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-build-in-turn-')));
	const write = files => {
		for (const [name, text] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(`${dir}/${name}`), { recursive: true });
			if (text === null) fs.rmSync(`${dir}/${name}`);
			else fs.writeFileSync(`${dir}/${name}`, text);
		}
	};
	const reads = 'import { value } from "pkg";\nimport data from "../shared/data.json";\nexport const ofPackage: number = value;\nexport const ofJson: number = data.value;\nexport const ofGlobal: number = ofAll;\n';
	const project = (name, references, text) => ({
		[`${name}/index.ts`]: reads + text,
		[`${name}/tsconfig.json`]: JSON.stringify({
			compilerOptions: { composite: true, rootDir: '..', outDir: 'out', strict: true, types: [], lib: ['es5'], target: 'es2022', module: 'esnext', moduleResolution: 'bundler', resolveJsonModule: true },
			files: ['index.ts', '../shared/data.json', '../shared/global.d.ts'],
			references,
		}),
	});
	const usesA = 'import { own } from "../a/index";\nexport const ofA: number = own;\n';
	write({
		'node_modules/pkg/package.json': '{ "name": "pkg", "version": "1.0.0", "types": "index.d.ts" }\n',
		'node_modules/pkg/index.d.ts': aNumber,
		'shared/data.json': '{ "value": 1 }\n',
		'shared/global.d.ts': 'declare const ofAll: number;\n',
		...project('a', [], 'export const own = 1 as number;\n'),
		...project('b', [{ path: '../a' }], usesA),
		...project('c', [{ path: '../a' }], usesA),
	});
	const errors = [];
	const report = d => errors.push(`${d.file ? `${path.relative(dir, d.file.fileName)}:${ts.getLineAndCharacterOfPosition(d.file, d.start).line + 1}` : ''} ${d.code}`);
	const createProgram = (rootNames, options, host, ...rest) => {
		const { getSourceFile } = host;
		return ts.createEmitAndSemanticDiagnosticsBuilderProgram(rootNames, options, { ...host, getSourceFile: (...asked) => getSourceFile(...asked)?.text === undefined ? undefined : getSourceFile(...asked) }, ...rest);
	};
	const none = () => ({ close() {} }), system = { ...ts.sys, watchFile: none, watchDirectory: none, setTimeout: undefined, clearTimeout: undefined };
	const builders = [0, 1].map(() => {
		const host = (watch ? ts.createSolutionBuilderWithWatchHost : ts.createSolutionBuilderHost)(system, looksIntoFiles ? createProgram : undefined, report, () => {}, () => {});
		return (watch ? ts.createSolutionBuilderWithWatch : ts.createSolutionBuilder)(host, ['b', 'c'].map(name => `${dir}/${name}`), {});
	});
	// An input with the time of the output is up to date.
	const later = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
	const answers = steps.map(([builder, call, name], i) => {
		if (i) {
			later();
			write(writtenBetween[i - 1]);
			later();
		}
		if (call === 'next') builders[builder].getNextInvalidatedProject()?.done();
		else builders[builder][call](`${dir}/${name}`);
		return errors.splice(0).join(', ') || 'no errors';
	});
	fs.rmSync(dir, { recursive: true, force: true });
	return answers.join(' | ');
}

let failed = 0;
for (const [name, steps] of Object.entries(inTurn)) {
	for (const watch of [false, true]) {
		for (const looksIntoFiles of [false, true]) {
			const want = runInTurn(stock, steps, watch, looksIntoFiles), got = runInTurn(tnb, steps, watch, looksIntoFiles);
			if (want !== got) failed++;
			const title = `${name}${watch ? ', with a watch' : ''}${looksIntoFiles ? ', a host that looks into files' : ''}`;
			console.log(want === got ? `ok   ${title}: ${got}` : `FAIL ${title}: ${got}\n     expected: ${want}`);
		}
	}
}
for (const [name, files] of Object.entries(cases)) {
	for (const looksIntoFiles of files.own ? [true] : [false, true]) {
		const want = files.answer ?? run(stock, files, looksIntoFiles), got = run(tnb, files, looksIntoFiles), title = looksIntoFiles ? `${name}, a host that looks into files` : name;
		if (want !== got) failed++;
		console.log(want === got ? `ok   ${title}: ${got}` : `FAIL ${title}: ${got}\n     expected: ${want}`);
	}
}
console.log(failed ? `FAIL: ${failed}` : 'PASS');
process.exitCode = failed ? 1 : 0;
