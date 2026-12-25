#!/usr/bin/env node
/**
 * A project that is built again in the same process, compared with stock TypeScript:
 * a build starts from the .tsbuildinfo that is on disk when it starts, not from the one
 * that an earlier build of this process read.
 *
 * Between the two builds nothing happens, or `clean()` is called, the outputs are deleted,
 * the build info is deleted, or another process builds another text of a file and the text is
 * taken back. The first build finds nothing, or what another process left before an edit.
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

const cases = Object.keys(OPTIONS).flatMap(options =>
	['', ', with an error'].flatMap(error =>
		['nothing', 'an older build'].flatMap(before => [
			...BETWEEN.map(between => ({ between, builder: BUILDERS[0] })),
			// It writes the JavaScript of every file each time: what differs is which declaration files changed.
			...(options === 'composite' ? BETWEEN.map(between => ({ between, builder: BUILDERS[1] })) : []),
		].map(rest => ({ ...rest, options, error, before, name: `${options}${error}, ${rest.builder}, ${before} on disk: ${rest.between}` })))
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
	const solution = (dir, createProgram, errors = [], written = []) =>
		ts.createSolutionBuilder(
			ts.createSolutionBuilderHost({ ...ts.sys, writeFile: (file, ...rest) => (written.push(path.basename(file)), ts.sys.writeFile(file, ...rest)) }, createProgram, d => errors.push(d.code), () => {}),
			[path.join(dir, 'tsconfig.json')],
			{},
		);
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
	for (const [index, { options, error, builder, before, between, name }] of cases.entries()) {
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
		const build = () => {
			const errors = [], events = [];
			let exit;
			try {
				exit = solution(dir, ts[builder], errors, events).build();
			}
			catch (e) {
				exit = `THROWN ${e.message}`;
			}
			later();
			// `tsc -b` writes the build info of a project with errors each time, with the same text.
			const written = events.filter(file => !file.endsWith('.tsbuildinfo')).sort();
			const outputs = fs.existsSync(out) ? fs.readdirSync(out).sort().map(file => [file, fs.readFileSync(path.join(out, file), 'utf8')]) : [];
			return { exit, errors, written, outputs, info: fs.existsSync(info) };
		};
		const first = build();
		if (between === 'clean()') solution(dir, ts[builder]).clean();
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
	const wrong = ['first', 'second', 'third'].filter(build => !want || JSON.stringify(got?.[build]) !== JSON.stringify(want[build]));
	if (!wrong.length) continue;
	failed++;
	const show = answer => JSON.stringify({ ...answer, outputs: answer?.outputs.map(([file]) => file) });
	console.error(`FAIL ${name}${wrong.map(build => `\n  ${build} build: ${show(got?.[build])}\n    not ${show(want?.[build])}`).join('')}`);
}
if (failed) {
	console.error(`FAIL: ${failed} of ${cases.length} projects`);
	process.exit(1);
}
console.log(`PASS: ${cases.length} projects, each built three times`);
