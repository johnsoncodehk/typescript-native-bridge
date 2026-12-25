#!/usr/bin/env node
/**
 * Builds that follow each other in one process: the rounds of `tsc -b --watch`, and `tsc -b` again. A round goes on from
 * the last program of the one before, and has to see everything that stock reads again for it: each file of the project,
 * also of a package and also one that nobody watches, the configs, and the outputs and the build info that are there now.
 *
 * Projects: `app` with the references `lib` and `lib2`, and a package. Every step changes files, tells the watchers of
 * the builder (the test has them in hand) of those that stock watches, and lets the builder build. Errors and outputs
 * after each step are compared with those of stock TypeScript: with every step twice, and with SEEDS other orders.
 *
 * And after EDITS edits, no program and no text of an earlier round is kept: what lives in both heaps does not grow.
 *
 * Usage: STOCK_TSSERVER_PATH=<typescript@6 lib/tsserver.js> [SEEDS=<n>] [EDITS=<n>] node tools/triage-build-watch-rounds.mjs [lib directory]
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const config = (compilerOptions, more = {}) => JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true, outDir: 'out', types: [], lib: ['es5'], target: 'es2022', module: 'esnext', moduleResolution: 'bundler', resolveJsonModule: true, rootDir: '.', ...compilerOptions }, include: ['src', 'src/*.json'], ...more });
const APPS = { 'emits': {}, 'only checks': { noEmit: true }, 'incremental': { incremental: true }, 'composite': { composite: true } };
/** `watch`: one builder that watches. `build`: another builder for each round, as for `tsc -b` twice in a process. */
const KINDS = ['watch', 'build'];
const packageOf = (types, text) => ({
	'node_modules/pkg/package.json': JSON.stringify({ name: 'pkg', version: '1.0.0', types }),
	[`node_modules/pkg/${types}`]: `export declare const pkg: ${text};\n`,
	'node_modules/pkg/value.json': '{ "value": 1 }\n',
});
const FILES = {
	...packageOf('index.d.ts', 'number'),
	'lib/tsconfig.json': config({ composite: true }),
	'lib/src/one.ts': 'export const one = 1;\n',
	'lib/src/two.ts': 'export const two = 2;\n',
	'lib2/tsconfig.json': config({ composite: true }),
	'lib2/src/three.ts': 'export const three = 3;\n',
	'app/src/data.json': '{ "data": 1 }\n',
	'app/src/main.ts': 'import { pkg } from "pkg";\nimport value from "pkg/value.json";\nimport { one } from "../../lib/src/one";\nimport { three } from "../../lib2/src/three";\nimport data from "./data.json";\nexport const all: number[] = [pkg, value.value, one, three, data.data];\n',
	'app/src/other.ts': 'export const other = 0;\n',
};
const app = ({ options, references = ['lib', 'lib2'], more }) => ({ 'app/tsconfig.json': config({ ...options, ...more }, { references: references.map(name => ({ path: `../${name}` })) }) });
const edit = n => ({ 'app/src/other.ts': `export const other = ${n} + 1;\n` });
/**
 * What each step writes, by the number of times that it ran before. `undefined`: the file or folder goes, before anything is written.
 * `state` is what the steps know of each other, and `read` gives a file as it is.
 */
const STEPS = {
	'an edit': edit,
	'an edit with an error, and back': n => ({ 'app/src/other.ts': n % 2 ? 'export const other = 0;\n' : 'export const other: string = 0;\n' }),
	'nothing but the time of a file': (_, { read }) => ({ 'app/src/other.ts': read('app/src/other.ts') }),
	'a type of a package, and an edit elsewhere': (n, { state }) => ({ [`node_modules/pkg/${state.types ?? 'index.d.ts'}`]: `export declare const pkg: ${n % 2 ? 'number' : 'string'};\n`, ...edit(`"a type ${n}"`) }),
	'a .json file of a package, and an edit elsewhere': n => ({ 'node_modules/pkg/value.json': n % 2 ? '{ "value": 1 }\n' : '{ "value": "text" }\n', ...edit(`"a value ${n}"`) }),
	'all packages are other ones, and an edit elsewhere': (n, { state }) => ({ node_modules: undefined, ...packageOf(state.types = n % 2 ? 'index.d.ts' : 'types/main.d.ts', n % 2 ? 'number' : 'string[]'), ...edit(`"packages ${n}"`) }),
	'a .json file': n => ({ 'app/src/data.json': n % 2 ? '{ "data": 1 }\n' : '{ "data": "text" }\n' }),
	'a new file that has an error, and it goes': n => ({ 'app/src/new.ts': n % 2 ? undefined : 'export const fresh: string = 0;\n' }),
	'a file of a reference, its shape': n => ({ 'lib/src/one.ts': `export const one = ${n % 2 ? '1' : '"text"'};\n` }),
	'a file of a reference, its body': n => ({ 'lib/src/two.ts': `export const two = 2;\n// ${n}\n` }),
	'a reference has an error, and is right again': n => ({ 'lib/src/two.ts': n % 2 ? 'export const two = 2;\n' : 'export const two = ;\n' }),
	'a reference leaves a file out, and has it again': n => ({ 'lib/tsconfig.json': config({ composite: true }, n % 2 ? {} : { exclude: ['src/one.ts'] }) }),
	'a reference less, and one more': (n, { state }) => (state.references = n % 2 ? ['lib', 'lib2'] : ['lib'], app(state)),
	'the references in another order': (_, { state }) => (state.references = (state.references ?? ['lib', 'lib2']).toReversed(), app(state)),
	'an option of the project': (n, { state }) => (state.more = { noUnusedLocals: n % 2 === 0 }, app(state)),
	'the outputs go, and no source changes': (_, { read }) => ({ 'app/out': undefined, 'app/tsconfig.tsbuildinfo': undefined, 'app/src/other.ts': read('app/src/other.ts') }),
	// Every declaration is another one, or stock does not write it again.
	'the outputs of a reference go, and an edit of all its files': (n, { read }) => ({ 'lib/out': undefined, 'lib/src/two.ts': `export const two = "${n}";\n`, 'lib/src/one.ts': `${read('lib/src/one.ts')}export const more${n} = ${n};\n` }),
	'another process has built an error, that is gone': (_, { read, state }) => (state.meanwhile = { 'app/src/other.ts': 'export const other: string = 0;\n' }, { 'app/src/other.ts': read('app/src/other.ts') }),
};
/** Too long for the other orders: a process of its own. */
const LONG = 'another process has built an error, that is gone';

/** The projects in a new folder, and what the steps do with them. */
function project(ts, libDir, folder, options, kind) {
	const root = folder.replace(/\\/g, '/');
	let time = Date.now();
	const read = f => fs.readFileSync(`${root}/${f}`, 'utf8');
	const write = files => {
		const later = new Date(time += 5000), all = Object.entries(files);
		for (const [f, text] of all) if (text === undefined) fs.rmSync(`${root}/${f}`, { force: true, recursive: true });
		for (const [f, text] of all) {
			if (text === undefined) continue;
			fs.mkdirSync(path.dirname(`${root}/${f}`), { recursive: true });
			fs.writeFileSync(`${root}/${f}`, text);
			fs.utimesSync(`${root}/${f}`, later, later);
		}
	};
	const state = { options };
	write({ ...FILES, ...app(state) });
	const fileWatchers = new Map(), folderWatchers = new Set(), errors = [];
	let timers = [], builder;
	const system = {
		...ts.sys,
		getCurrentDirectory: () => root,
		watchFile: (f, callback) => (fileWatchers.set(f, callback), { close: () => fileWatchers.get(f) === callback && fileWatchers.delete(f) }),
		watchDirectory: (d, callback) => {
			const watcher = { d, callback };
			folderWatchers.add(watcher);
			return { close: () => folderWatchers.delete(watcher) };
		},
		setTimeout: (callback, _ms, ...args) => timers.push(() => callback(...args)),
		clearTimeout: timer => timers[timer - 1] = undefined,
	};
	const report = d => errors.push(`${d.file ? path.relative(root, d.file.fileName) : ''}@${d.start ?? ''} TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ').replaceAll(root, '')}`);
	const start = () => {
		builder?.close?.();
		timers = [];
		const args = [system, undefined, report, () => {}, () => {}], roots = [`${root}/app/tsconfig.json`];
		builder = kind === 'watch' ? ts.createSolutionBuilderWithWatch(ts.createSolutionBuilderWithWatchHost(...args), roots, {}) : ts.createSolutionBuilder(ts.createSolutionBuilderHost(...args), roots, {});
		builder.build();
	};
	const round = files => {
		const before = new Set(Object.keys(files).filter(f => fs.existsSync(`${root}/${f}`)));
		if (state.meanwhile) {
			write(state.meanwhile);
			state.meanwhile = undefined;
			spawnSync(process.execPath, [path.join(libDir, 'tsc.js'), '-b', `${root}/app`]);
		}
		write(files);
		if (kind !== 'watch') return start();
		for (const [f, text] of Object.entries(files)) {
			// Nobody watches a package or an output, nor, with stock, a file that a config leaves out.
			if (/node_modules|\/out|tsbuildinfo/.test(f) || f === 'lib/src/one.ts' && read('lib/tsconfig.json').includes('exclude')) continue;
			const file = `${root}/${f}`, event = text === undefined ? ts.FileWatcherEventKind.Deleted : before.has(f) ? ts.FileWatcherEventKind.Changed : ts.FileWatcherEventKind.Created;
			fileWatchers.get(file)?.(file, event, new Date(time));
			if (event !== ts.FileWatcherEventKind.Changed) for (const { d, callback } of [...folderWatchers]) if (file.startsWith(`${d}/`)) callback(file);
		}
		for (let i = 0; i < timers.length; i++) timers[i]?.();
		timers = [];
	};
	const answer = () => {
		const outputs = {};
		for (const name of ['app', 'lib', 'lib2']) {
			for (const f of fs.existsSync(`${root}/${name}/out`) ? fs.readdirSync(`${root}/${name}/out`, { recursive: true }) : []) {
				const file = `${name}/out/${f}`.replace(/\\/g, '/');
				if (/\.(js|ts|json)$/.test(file)) outputs[file] = read(file);
			}
		}
		return { errors: errors.splice(0), outputs };
	};
	return { read, round, state, answer, start, end: () => (builder.close?.(), fs.rmSync(root, { recursive: true, force: true })) };
}

if (process.argv[2] === '--child') {
	const [libDir, dir, seeds] = process.argv.slice(3);
	const ts = createRequire(import.meta.url)(path.join(libDir, 'typescript.js'));
	const answers = {};
	for (const [name, options] of Object.entries(APPS)) {
		for (const kind of KINDS) {
			for (let seed = 0; seed <= +seeds; seed++) {
				const { read, round, state, answer, start, end } = project(ts, libDir, `${dir}/${name}-${kind}-${seed}`, options, kind);
				start();
				const rounds = [['the first build', answer()]], times = new Map();
				// mulberry32: the same order for both compilers.
				let r = seed;
				const random = () => {
					let t = r += 0x6D2B79F5;
					t = Math.imul(t ^ t >>> 15, t | 1), t ^= t + Math.imul(t ^ t >>> 7, t | 61);
					return ((t ^ t >>> 14) >>> 0) / 4294967296;
				};
				const names = Object.keys(STEPS), others = names.filter(step => step !== LONG);
				const RESTART = 'the watch ends, and another one starts';
				for (const step of process.env.ORDER ? process.env.ORDER.split(',').map(i => names[+i - 1] ?? RESTART) : seed ? Array.from({ length: 20 }, () => others[Math.floor(random() * others.length)]) : [...names, RESTART, ...others, RESTART]) {
					const n = times.get(step) ?? 0;
					times.set(step, n + 1);
					if (step === RESTART) start();
					else round(STEPS[step](n, { read, state }));
					rounds.push([step, answer()]);
				}
				end();
				answers[`${name}, ${kind}, order ${seed}`] = rounds;
			}
		}
	}
	// Not by the pipe, which can take a part of it.
	fs.writeFileSync(`${dir}/answers.json`, JSON.stringify(answers));
	process.exit(0);
}

/** An edit after the other, and what lives after each quarter of them. GODEBUG=gctrace=1 tells what does in the heap of Go. */
if (process.argv[2] === '--memory') {
	const [libDir, dir, edits] = process.argv.slice(3);
	const ts = createRequire(import.meta.url)(path.join(libDir, 'typescript.js'));
	const { round, start, answer } = project(ts, libDir, `${dir}/memory`, {}, 'watch');
	start();
	for (let i = 1; i <= +edits; i++) {
		// Each text is 100 KB, and another one than those before.
		round({ 'app/src/other.ts': `export const other = ${i};\n// ${String(i).padEnd(100_000, 'x')}\n` });
		if (i % (+edits / 4)) continue;
		for (let i = 0; i < 4; i++) {
			global.gc();
			await new Promise(resolve => setTimeout(resolve, 20));
		}
		// Go collects for it.
		for (let i = 0; i < 2; i++) globalThis[Symbol.for('typescript-native-bridge.bridgeState')].client.apiRequest('saveHeapProfile', { dir });
		fs.writeSync(2, `\nAFTER ${i} ${(process.memoryUsage().heapUsed / 1e6).toFixed(1)} ${(process.memoryUsage.rss() / 1e6).toFixed(0)}\n`);
	}
	if (answer().errors.length) throw new Error('the edits have errors');
	process.exit(0);
}

if (!process.env.STOCK_TSSERVER_PATH) {
	console.error('STOCK_TSSERVER_PATH is required');
	process.exit(1);
}
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-build-watch-rounds-')));
function run(mode, libDir, ...rest) {
	const own = fs.mkdtempSync(path.join(dir, 'p')), { stderr, status, signal } = spawnSync(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url), mode, libDir, own, ...rest], { encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, GODEBUG: mode === '--memory' ? 'gctrace=1' : '' } });
	if (status !== 0) throw new Error(`no answers from ${libDir} (${status ?? signal})\n${stderr.slice(-2000)}`);
	return { own, stderr };
}
const answersOf = libDir => JSON.parse(fs.readFileSync(path.join(run('--child', libDir, process.env.SEEDS ?? '1').own, 'answers.json'), 'utf8'));
try {
	const libDir = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, '..', 'lib'));
	const fork = answersOf(libDir), stock = answersOf(path.dirname(process.env.STOCK_TSSERVER_PATH));
	let rounds = 0, wrong = 0;
	for (const [name, expected] of Object.entries(stock)) {
		let hasGone = false;
		expected.forEach(([step, answer], i) => {
			rounds++;
			hasGone ||= step.startsWith('the outputs');
			const got = fork[name][i][1], outputs = [...new Set([...Object.keys(answer.outputs), ...Object.keys(got.outputs)])]
				// Ledger ts7-deleted-output: TypeScript 7 writes an output again that somebody has deleted.
				.filter(f => answer.outputs[f] !== got.outputs[f] && !(hasGone && answer.outputs[f] === undefined));
			if (JSON.stringify(got.errors) === JSON.stringify(answer.errors) && !outputs.length) return;
			if (wrong++ < 20) console.error(`DIFFERS ${name}, round ${i}: ${step}\n  stock ${JSON.stringify(answer.errors)}\n  fork  ${JSON.stringify(got.errors)}\n  outputs that differ: ${outputs}`);
		});
	}
	const seen = Object.values(stock).flat().filter(([, answer]) => answer.errors.length).length;
	if (!seen) throw new Error('stock reports no errors: the steps change nothing');
	console.log(`VERDICT: ${wrong ? 'FAIL' : 'PASS'} (${rounds} rounds, ${seen} of them with errors, ${wrong} differ)`);
	const marks = [];
	let ofGo;
	for (const line of run('--memory', libDir, process.env.EDITS ?? '200').stderr.split('\n')) {
		ofGo = /^gc \d+ @.*->(\d+) MB/.exec(line)?.[1] ?? ofGo;
		const [, n, js, all] = /^AFTER (\d+) (\S+) (\d+)/.exec(line) ?? [];
		if (n) marks.push({ n, js: +js, go: +ofGo, all });
	}
	// Half of the texts are 10 MB for 200 edits.
	const [, half, , end] = marks, grows = end.js - half.js > 3 || end.go - half.go > 3;
	console.log(`${grows ? 'FAIL' : 'ok  '} memory, MB: ${marks.map(({ n, js, go, all }) => `${n} edits: JavaScript ${js}, Go ${go}, in all ${all}`).join('; ')}`);
	process.exitCode = wrong || grows ? 1 : 0;
} finally {
	fs.rmSync(dir, { recursive: true, force: true });
}
