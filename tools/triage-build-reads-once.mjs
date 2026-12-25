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
/** `answer`: where it is not stock's. `files`: before the build. `during`: written by somebody else when `middle` writes its output. `between`: written before a second build. */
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
};

function run(ts, { files, imports, during = {}, between, watch }) {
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
	const host = (watch ? ts.createSolutionBuilderWithWatchHost : ts.createSolutionBuilderHost)(system, undefined, d => errors.push(`${d.file ? path.relative(dir, d.file.fileName) : ''} ${d.code}`), () => {}, () => {});
	const answer = () => answers.push(errors.splice(0).join(', ') || 'no errors');
	const build = () => {
		const builder = (watch ? ts.createSolutionBuilderWithWatch : ts.createSolutionBuilder)(host, [`${dir}/tsconfig.json`], { force: !watch });
		builder.build();
		answer();
		return builder;
	};
	const builder = build();
	if (between) write(between);
	if (watch) {
		// Not the time stamp of the build info: that would be a project without a change.
		const later = new Date(Date.now() + 2000);
		for (const fileName of [`${dir}/first/src/index.ts`, `${dir}/last/src/index.ts`]) {
			fs.appendFileSync(fileName, '// edited\n');
			fs.utimesSync(fileName, later, later);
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

let failed = 0;
for (const [name, files] of Object.entries(cases)) {
	const want = files.answer ?? run(stock, files), got = run(tnb, files);
	if (want !== got) failed++;
	console.log(want === got ? `ok   ${name}: ${got}` : `FAIL ${name}: ${got}\n     expected: ${want}`);
}
console.log(failed ? `FAIL: ${failed}` : 'PASS');
process.exitCode = failed ? 1 : 0;
