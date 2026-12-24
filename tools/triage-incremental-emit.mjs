#!/usr/bin/env node
/**
 * What a build says about its outputs, compared with stock TypeScript:
 * - the next `tsc -b` finds a project up to date when nothing changed, builds it
 *   again after an edit, and emits what a `--noEmit` build left out;
 * - an output that cannot be written is an error (TS5033) with stock's exit code.
 *   The next build tries again, also where stock calls the project up to date
 *   (`incremental`) or repeats the old error for good (`composite`);
 * - an error of the declaration emit is reported by every build, not only the first;
 * - a build writes the outputs of the files that an edit changed, and no declaration
 *   file whose text is the same, so that the projects that reference this one stay up
 *   to date; a --force build writes all of them;
 * - `emit` asks for JavaScript only, and a cancelled call answers and writes nothing.
 *
 * Usage: STOCK_TSSERVER_PATH=<typescript@6 lib/tsserver.js> node tools/triage-incremental-emit.mjs
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv[2] === '--child') {
	const [tsPath, root] = process.argv.slice(3);
	const ts = createRequire(import.meta.url)(tsPath);
	const print = (name, answer) => console.log(JSON.stringify([name, answer]));
	const write = (file, text) => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text));
	};
	const config = (compilerOptions, rest) => ({
		compilerOptions: { strict: true, types: [], lib: ['es5'], rootDir: 'src', outDir: 'out', module: 'esnext', moduleResolution: 'bundler', ...compilerOptions },
		include: ['src'],
		...rest,
	});
	// The exit code, the errors, and per project of a --verbose build whether it was up to date.
	let written = [];
	const tsc = (...args) => {
		let out = '', exit;
		written = [];
		const done = new Error('exit');
		try {
			ts.executeCommandLine({ ...ts.sys, args, write: s => out += s, writeFile(file, ...rest) { written.push(path.basename(file)); ts.sys.writeFile(file, ...rest); }, exit(code) { exit = code; throw done; } }, ts.noop, args);
		}
		catch (e) {
			if (e !== done) throw e;
		}
		// tsc -b sees an edit by its time stamp: the next one gets a later one than what was written here.
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
		const errors = out.match(/error TS\d+/g) ?? [];
		const projects = [...out.matchAll(/Project '([^']*)' is (up to|out of) date/g)].map(m => `${path.basename(path.dirname(m[1]))} ${m[2]} date`);
		return [exit, ...errors, ...projects].join(', ');
	};
	const outputs = dir => fs.existsSync(path.join(dir, 'out')) && fs.statSync(path.join(dir, 'out')).isDirectory() ? fs.readdirSync(path.join(dir, 'out')).sort().join() : 'none';

	for (const [kind, options] of Object.entries({ plain: {}, incremental: { incremental: true }, composite: { composite: true } })) {
		const dir = path.join(root, kind);
		const a = path.join(dir, 'src/a.ts');
		write(path.join(dir, 'tsconfig.json'), config({ ...options, tsBuildInfoFile: kind === 'plain' ? undefined : 'info.tsbuildinfo' }));
		write(a, 'export const a = 1;\n');
		write(path.join(dir, 'src/b.ts'), 'import { a } from "./a";\nexport const b = a;\n');
		const build = (...args) => tsc('-b', dir, '--verbose', ...args);
		print(`${kind}: first build`, build());
		print(`${kind}: nothing changed`, build());
		fs.appendFileSync(a, 'export const second = 2;\n');
		print(`${kind}: after an edit`, build());
		print(`${kind}: nothing changed after it`, build());
		fs.appendFileSync(a, '// a comment\n');
		print(`${kind}: after a comment`, `${build()} -> ${written.sort()}`);
		fs.appendFileSync(a, 'export const third = 3;\n');
		build('--noEmit');
		build();
		print(`${kind}: emitted after --noEmit`, fs.readFileSync(path.join(dir, 'out/a.js'), 'utf8').includes('third'));

		// A file where the output folder has to be.
		fs.rmSync(path.join(dir, 'out'), { recursive: true });
		fs.rmSync(path.join(dir, 'info.tsbuildinfo'), { force: true });
		fs.rmSync(path.join(dir, 'tsconfig.tsbuildinfo'), { force: true });
		write(path.join(dir, 'out'), '');
		print(`${kind}: -p, not writable`, tsc('-p', dir));
		fs.rmSync(path.join(dir, 'info.tsbuildinfo'), { force: true });
		print(`${kind}: -b, not writable`, build());
		print(`${kind}: -b again, not writable`, build());
		fs.rmSync(path.join(dir, 'out'));
		print(`${kind}: -b, writable`, `${build()} -> ${outputs(dir)}`);
		print(`${kind}: -b again, writable`, build());

		write(path.join(dir, 'tsconfig.json'), config({ ...options, declaration: true }));
		write(a, 'export const a = (() => { class A { private p = 1 } return A })();\n');
		print(`${kind}: declaration error`, build());
		print(`${kind}: declaration error again`, build());
	}

	const solution = path.join(root, 'solution');
	write(path.join(solution, 'up/tsconfig.json'), config({ composite: true }));
	write(path.join(solution, 'up/src/a.ts'), 'export const a = 1;\n');
	write(path.join(solution, 'up/src/other.ts'), 'export function other() { return 1; }\n');
	write(path.join(solution, 'down/tsconfig.json'), config({ composite: true }, { references: [{ path: '../up' }] }));
	write(path.join(solution, 'down/src/b.ts'), 'import { a } from "../../up/src/a";\nexport const b = a;\n');
	const buildSolution = option => tsc('-b', path.join(solution, 'down'), option);
	print('solution: first build', buildSolution('--verbose'));
	print('solution: nothing changed', buildSolution('--verbose'));
	fs.appendFileSync(path.join(solution, 'up/src/a.ts'), 'export const more = 1;\n');
	print('solution: new export upstream', buildSolution('--verbose'));
	print('solution: nothing changed after it', buildSolution('--verbose'));
	for (const [name, text] of [['a comment', 'export function other() { return 1; } // one\n'], ['another body', 'export function other() { return 2; }\n'], ['another type', 'export function other() { return ""; }\n']]) {
		write(path.join(solution, 'up/src/other.ts'), text);
		print(`solution: ${name} upstream`, `${buildSolution('--verbose')} -> ${written.sort()}`);
	}
	fs.rmSync(path.join(solution, 'up/out'), { recursive: true });
	buildSolution('--force');
	print('solution: outputs after --force', outputs(path.join(solution, 'up')));
	buildSolution('--force');
	print('solution: written by another --force', written.sort().join());

	const configPath = path.join(root, 'program/tsconfig.json');
	const files = ['x.ts', 'y.ts'].map(name => path.join(root, 'program/src', name));
	for (const file of files) write(file, 'export function f(x: number) { return "" - x; }\n');
	write(configPath, config({ declaration: true }));
	const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
	const program = () => ts.createProgram(parsed.fileNames, parsed.options);
	const token = { isCancellationRequested: () => true, throwIfCancellationRequested() { throw new ts.OperationCanceledException(); } };
	const cancelled = call => {
		const wrote = [];
		try {
			call(program(), name => wrote.push(path.basename(name)));
		}
		catch (e) {
			if (!(e instanceof ts.OperationCanceledException)) throw e;
			return `stopped, wrote ${wrote.length}`;
		}
		return `answered, wrote ${wrote.length}`;
	};
	print('cancelled emit', cancelled((p, w) => p.emit(undefined, w, token)));
	print('cancelled emit of a file', cancelled((p, w) => p.emit(p.getSourceFile(files[0]), w, token)));
	for (const name of ['getSyntacticDiagnostics', 'getSemanticDiagnostics', 'getDeclarationDiagnostics']) print(`cancelled ${name}`, cancelled(p => p[name](undefined, token)));
	for (const name of ['getSemanticDiagnostics', 'getDeclarationDiagnostics', 'getSuggestionDiagnostics']) print(`cancelled ${name} of a file`, cancelled(p => p[name](p.getSourceFile(files[0]), token)));
	for (const [name, emitOnly] of [['everything', undefined], ['JavaScript', 0], ['declarations', 1], ['declarations (true)', true]]) {
		const emitted = [];
		const p = program();
		p.emit(p.getSourceFile(files[0]), file => emitted.push(path.basename(file)), undefined, emitOnly);
		print(`emit of ${name}`, emitted.join());
	}
	process.exit(0);
}

if (!process.env.STOCK_TSSERVER_PATH) throw new Error('STOCK_TSSERVER_PATH is required');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-inc-emit-')));
function answers(side, lib) {
	const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', path.join(lib, 'typescript.js'), path.join(root, side)], { encoding: 'utf8' });
	if (child.status !== 0) console.error(`${side}: exit ${child.status ?? child.signal}\n${child.stderr.slice(-2000)}`);
	return new Map(child.stdout.split('\n').filter(l => l.startsWith('[')).map(l => JSON.parse(l)));
}
const stock = answers('stock', path.dirname(process.env.STOCK_TSSERVER_PATH));
const fork = answers('fork', path.resolve(import.meta.dirname, '../lib'));
fs.rmSync(root, { recursive: true, force: true });

const expected = {
	// Stock forgets the error (`incremental`) or repeats it for good (`composite`).
	'incremental: -b again, not writable': '1, error TS5033, error TS5033, incremental out of date',
	'incremental: -b, writable': '0, incremental out of date -> a.js,b.js',
	'composite: -b, writable': '0, composite out of date -> a.d.ts,a.js,b.d.ts,b.js',
	'composite: -b again, writable': '0, composite up to date',
	// The project that is built again without a change writes the same build info; stock gives it a new time only.
	'solution: another type upstream': '0, up out of date, down out of date -> other.d.ts,other.js,tsconfig.tsbuildinfo,tsconfig.tsbuildinfo',
};
let failed = 0;
for (const [name, answer] of stock) {
	const want = expected[name] ?? answer;
	if (fork.get(name) === want) continue;
	failed++;
	console.error(`FAIL ${name}\n  want ${want}\n  got  ${fork.get(name)}`);
}
if (stock.size !== 60) {
	failed++;
	console.error(`FAIL stock answered ${stock.size} of 60 questions`);
}
if (failed) process.exit(1);
console.log(`PASS: ${stock.size} answers about outputs`);
