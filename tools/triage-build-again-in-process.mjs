#!/usr/bin/env node
/**
 * A project that is built again in the same process, compared with stock TypeScript:
 * a build starts from the .tsbuildinfo that its host has when it starts, not from the one
 * that an earlier build of this process read, and not from one on disk that the host does
 * not know of.
 *
 * Between the two builds nothing happens, or `clean()` is called, the outputs are deleted,
 * the build info is deleted, or another process builds another text of a file and the text is
 * taken back. The first build finds nothing, or what another process left before an edit.
 * And hosts with another build info than the disk: one keeps what it writes in memory, one reads
 * nothing, a broken text or the build info of another version. The last part is `tsc -b --watch`.
 * It counts which outputs each build writes, what it reports, and what is there afterwards.
 *
 * The second build used to write all outputs of a project with errors again. After `clean()`
 * it wrote only the file that was edited before the first build, and reported success.
 *
 * Usage: STOCK_TSSERVER_PATH=<typescript@6 lib/tsserver.js> node tools/triage-build-again-in-process.mjs
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const OPTIONS = {
	incremental: { incremental: true },
	composite: { composite: true },
	noEmitOnError: { composite: true, noEmitOnError: true },
	noEmit: { composite: true, noEmit: true },
};
const FIRST = 'export const a: number = 1;\n';
const EDITED = `${FIRST}// edited\n`;
const ELSEWHERE = 'export const a: number = 2;\nexport const more = 3;\n';
const BETWEEN = ['nothing', 'clean()', 'outputs deleted', 'build info deleted', 'another process built'];
const BUILDERS = ['createEmitAndSemanticDiagnosticsBuilderProgram', 'createSemanticDiagnosticsBuilderProgram'];

/** What a host does with outputs and build infos, where it does not leave them to the disk. */
const HOSTS = {
	memory: 'outputs in memory',
	older: 'outputs in memory, with those of an older build',
	none: 'reads no build info',
	broken: 'reads a broken build info',
	version: 'reads a build info of another version',
};
const STEPS = ['build', 'touch', 'edit', 'error', 'touch', 'repair', 'outputs deleted'];

const cases = Object.keys(OPTIONS).flatMap(options =>
	['', ', with an error'].flatMap(error =>
		['nothing', 'an older build'].flatMap(before => [
			...BETWEEN.map(between => ({ between, builder: BUILDERS[0] })),
			// It writes the JavaScript of every file each time: what differs is which declaration files changed.
			...(options === 'composite' ? BETWEEN.map(between => ({ between, builder: BUILDERS[1] })) : []),
			...(options === 'composite' || options === 'incremental' ? Object.keys(HOSTS).map(host => ({ between: 'nothing', builder: BUILDERS[0], host })) : []),
			...(options === 'composite' || options === 'incremental' ? [{ between: 'clean()', builder: BUILDERS[0], host: 'memory' }] : []),
			...(options === 'composite' || options === 'incremental' ? [undefined, 'memory', 'older'].map(host => ({ between: 'watch', builder: BUILDERS[0], host })) : []),
		].map(rest => ({ ...rest, options, error, before, name: `${options}${error}, ${rest.builder}${rest.host ? `, ${HOSTS[rest.host]}` : ''}, ${before} on disk: ${rest.between}` })))
	)
);

function writeProject(dir, options, error, text) {
	fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'src/a.ts'), text);
	fs.writeFileSync(path.join(dir, 'src/b.ts'), `import { a } from "./a";\nexport const b: ${error ? 'string' : 'number'} = a;\n`);
	fs.writeFileSync(path.join(dir, 'src/c.ts'), 'export const c = 1;\n');
	fs.writeFileSync(
		path.join(dir, 'tsconfig.json'),
		JSON.stringify({
			compilerOptions: { strict: true, types: [], lib: ['es5'], target: 'es2022', module: 'esnext', moduleResolution: 'bundler', rootDir: 'src', outDir: 'out', ...OPTIONS[options] },
			include: ['src'],
		}),
	);
}
// As deep as the projects themselves: stock's build info names the libraries by a relative path.
const builtElsewhere = (root, options, error, text) => path.join(root, `elsewhere-${options}${error ? '-error' : ''}${text === FIRST ? '' : '-other'}`);

if (process.argv[2] === '--child') {
	const [part, tsPath, root] = process.argv.slice(3);
	const ts = createRequire(import.meta.url)(tsPath);
	const later = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
	const solutionHost = (errors, written, system, createProgram) => {
		const host = { ...system, writeFile: (file, ...rest) => (written.push(path.basename(file)), system.writeFile(file, ...rest)) };
		return [host, createProgram, d => errors.push(d.code), () => {}];
	};
	const solution = (dir, createProgram, errors = [], written = [], system = ts.sys) =>
		ts.createSolutionBuilder(ts.createSolutionBuilderHost(...solutionHost(errors, written, system, createProgram)), [path.join(dir, 'tsconfig.json')], {});
	/** `system` with its own `isOwn` files: whatever the disk has of them. */
	const withOwnFiles = (isOwn, files) => {
		const either = (name, own) => (file, ...rest) => isOwn(file) ? own(file, ...rest) : ts.sys[name](file, ...rest);
		return {
			...ts.sys,
			fileExists: either('fileExists', file => files.has(file)),
			readFile: either('readFile', file => files.get(file)?.text),
			writeFile: either('writeFile', (file, text) => files.set(file, { text, time: new Date() })),
			getModifiedTime: either('getModifiedTime', file => files.get(file)?.time),
			setModifiedTime: either('setModifiedTime', (file, time) => files.get(file).time = time),
			deleteFile: either('deleteFile', file => files.delete(file)),
		};
	};
	const READS = {
		none: () => undefined,
		broken: text => text?.slice(0, text.length / 2),
		version: text => text && JSON.stringify({ ...JSON.parse(text), version: '5.0.0' }),
	};
	if (part === 'elsewhere') {
		for (const options in OPTIONS) {
			for (const error of [false, true]) {
				for (const text of [FIRST, ELSEWHERE]) {
					const dir = builtElsewhere(root, options, error, text);
					writeProject(dir, options, error, text);
					solution(dir).build();
				}
			}
		}
		process.exit(0);
	}
	for (const [index, { options, error, builder, host, before, between, name }] of cases.entries()) {
		const dir = path.join(root, `case-${index}`);
		const out = path.join(dir, 'out'), info = path.join(dir, 'tsconfig.tsbuildinfo'), a = path.join(dir, 'src/a.ts');
		const takeOutputs = text => {
			const from = builtElsewhere(root, options, error, text);
			fs.rmSync(out, { recursive: true, force: true });
			if (fs.existsSync(path.join(from, 'out'))) fs.cpSync(path.join(from, 'out'), out, { recursive: true });
			fs.copyFileSync(path.join(from, 'tsconfig.tsbuildinfo'), info);
			later();
		};
		writeProject(dir, options, error, FIRST);
		later();
		if (before !== 'nothing') {
			takeOutputs(FIRST);
			fs.writeFileSync(a, EDITED);
			later();
		}
		const files = host === 'memory' || host === 'older' ? new Map() : undefined;
		const system = files ? withOwnFiles(file => file.startsWith(out + '/') || file === info, files)
			: host ? { ...ts.sys, readFile: (file, ...rest) => (file === info ? READS[host] : text => text)(ts.sys.readFile(file, ...rest)) }
			: ts.sys;
		if (host === 'older') {
			const from = builtElsewhere(root, options, error, FIRST), time = fs.statSync(path.join(dir, 'tsconfig.json')).mtime;
			for (const file of fs.readdirSync(path.join(from, 'out'))) files.set(path.join(out, file), { text: fs.readFileSync(path.join(from, 'out', file), 'utf8'), time });
			files.set(info, { text: fs.readFileSync(path.join(from, 'tsconfig.tsbuildinfo'), 'utf8'), time });
			later();
			fs.writeFileSync(a, EDITED);
			later();
		}
		const errors = [], written = [];
		const answerOf = run => {
			errors.length = written.length = 0;
			let exit;
			try {
				exit = run();
			}
			catch (e) {
				exit = `THROWN ${e.message}`;
			}
			later();
			const outputs = files ? [...files].filter(([file]) => file !== info).map(([file, { text }]) => [path.basename(file), text]).sort(([a], [b]) => a < b ? -1 : 1)
				: fs.existsSync(out) ? fs.readdirSync(out).sort().map(file => [file, fs.readFileSync(path.join(out, file), 'utf8')])
				: [];
			// `tsc -b` writes the build info of a project with errors each time, with the same text.
			return { exit, errors: [...errors], written: written.filter(file => !file.endsWith('.tsbuildinfo')).sort(), outputs, info: files ? files.has(info) : fs.existsSync(info) };
		};
		if (between === 'watch') {
			const watched = new Map(), timers = [];
			const watching = {
				...system,
				watchFile: (file, callback) => (watched.set(file, callback), { close: () => watched.delete(file) }),
				watchDirectory: () => ({ close() {} }),
				setTimeout: (callback, _ms, ...args) => timers.push(() => callback(...args)),
				clearTimeout: timer => timers[timer - 1] = undefined,
			};
			const watch = ts.createSolutionBuilderWithWatch(ts.createSolutionBuilderWithWatchHost(...solutionHost(errors, written, watching, ts[builder])), [path.join(dir, 'tsconfig.json')], {});
			const change = text => {
				fs.writeFileSync(a, text);
				watched.get(a)(a, ts.FileWatcherEventKind.Changed, fs.statSync(a).mtime);
				for (let i = 0; i < timers.length; i++) timers[i]?.();
				timers.length = 0;
			};
			const texts = { edit: `${EDITED}export const more = 1;\n`, error: 'export const a: number = "";\n', repair: `${EDITED}// repaired\n` };
			const answers = {};
			STEPS.forEach((step, i) =>
				answers[`${i} ${step}`] = answerOf(() => {
					if (step === 'build') return void watch.build();
					if (step === 'outputs deleted') files ? [...files.keys()].forEach(file => file !== info && files.delete(file)) : fs.rmSync(out, { recursive: true, force: true });
					change(texts[step] ?? fs.readFileSync(a, 'utf8'));
				})
			);
			watch.close();
			console.log(JSON.stringify([name, answers]));
			fs.rmSync(dir, { recursive: true, force: true });
			continue;
		}
		const build = () => answerOf(() => solution(dir, ts[builder], errors, written, system).build());
		const first = build();
		if (between === 'clean()') solution(dir, ts[builder], undefined, undefined, system).clean();
		if (between === 'outputs deleted') fs.rmSync(out, { recursive: true, force: true });
		if (between === 'build info deleted') fs.rmSync(info, { force: true });
		if (between === 'another process built') {
			const text = fs.readFileSync(a);
			takeOutputs(ELSEWHERE);
			fs.writeFileSync(a, text);
			later();
		}
		const second = build();
		console.log(JSON.stringify([name, { first, second, third: build() }]));
		fs.rmSync(dir, { recursive: true, force: true });
	}
	process.exit(0);
}

if (!process.env.STOCK_TSSERVER_PATH) throw new Error('STOCK_TSSERVER_PATH is required');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-build-again-')));
function answers(side, lib) {
	const run = part => {
		const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', part, path.join(lib, 'typescript.js'), path.join(root, side)], { encoding: 'utf8', maxBuffer: 1 << 28 });
		if (child.status !== 0) console.error(`${side}: exit ${child.status ?? child.signal}\n${child.stderr.slice(-2000)}`);
		return child.stdout;
	};
	run('elsewhere');
	return new Map(run('here').split('\n').filter(l => l.startsWith('[')).map(l => JSON.parse(l)));
}
const stock = answers('stock', path.dirname(process.env.STOCK_TSSERVER_PATH));
const fork = answers('fork', path.resolve(import.meta.dirname, '../lib'));
fs.rmSync(root, { recursive: true, force: true });

let failed = 0;
for (const { name } of cases) {
	const want = stock.get(name), got = fork.get(name);
	const wrong = Object.keys(want ?? { first: undefined }).filter(build => !want || JSON.stringify(got?.[build]) !== JSON.stringify(want[build]));
	if (!wrong.length) continue;
	failed++;
	const show = answer => JSON.stringify({ ...answer, outputs: answer?.outputs.map(([file]) => file) });
	console.error(`FAIL ${name}${wrong.map(build => `\n  ${build} build: ${show(got?.[build])}\n    not ${show(want?.[build])}`).join('')}`);
}
if (failed) {
	console.error(`FAIL: ${failed} of ${cases.length} projects`);
	process.exit(1);
}
console.log(`PASS: ${cases.length} projects`);
