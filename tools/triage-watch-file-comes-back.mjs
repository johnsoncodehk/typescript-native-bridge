#!/usr/bin/env node
/**
 * Witness: a file of a referenced project that is deleted and comes back
 * (another branch in git), or that is new, is a file of that project at the
 * next build of `tsc -b --watch` and `tsc -p --watch`. Go lists the files of a
 * referenced tsconfig.json itself, and the watchers of its folders did not tell
 * it that one came: TS6307, "File is not listed within the file list of
 * project", and TS6059 stayed until the command was started again.
 *
 * Drives both watch modes with a system whose watchers and timers the test
 * calls itself. The expected errors are those of TypeScript 6.0.3 and 7.1.2.
 *
 * Usage: node tools/triage-watch-file-comes-back.mjs [path/to/typescript.js]
 * Exit: 0 = PASS, 1 = FAIL.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const ts = createRequire(import.meta.url)(path.resolve(process.argv[2] ?? path.join(import.meta.dirname, '../lib/typescript.js')));

const config = more => JSON.stringify({ compilerOptions: { composite: true, outDir: 'dist', rootDir: 'src', strict: true, module: 'esnext', moduleResolution: 'bundler', target: 'es2022', lib: ['es2022'], types: [] }, include: ['src'], ...more });
const files = {
	'a/tsconfig.json': config(),
	'a/src/index.ts': 'export { y } from "./y";\n',
	'a/src/y.ts': 'export const y = 1;\n',
	'b/tsconfig.json': config({ references: [{ path: '../a' }] }),
	'b/src/main.ts': 'import { y } from "../../a/src/y";\nexport const n: number = y;\n',
};
const steps = {
	'a file is deleted': { 'a/src/y.ts': undefined },
	'it comes back': { 'a/src/y.ts': files['a/src/y.ts'] },
	'a new file comes': { 'a/src/new.ts': 'export const y = 1;\n' },
	'the new file is imported': { 'a/src/index.ts': 'export { y } from "./new";\n' },
	'the other project imports it': { 'b/src/main.ts': 'import { y } from "../../a/src/new";\nexport const n: number = y;\n' },
};

/** `start` begins to watch and returns how to stop; the errors of each build, then of the build after each step. */
function run(start) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-watch-back-'))), slashed = dir.replace(/\\/g, '/');
	const watchers = new Set(), timers = new Set();
	const watch = watcher => {
		watchers.add(watcher);
		return { close: () => watchers.delete(watcher) };
	};
	const system = {
		...ts.sys,
		getCurrentDirectory: () => slashed,
		watchFile: (file, call) => watch({ hit: changed => changed === file, call: (changed, kind) => call(changed, kind, ts.sys.getModifiedTime(changed)) }),
		watchDirectory: (folder, call) => watch({ hit: changed => changed.startsWith(`${folder}/`), call }),
		setTimeout: (call, _ms, ...args) => {
			const timer = () => call(...args);
			timers.add(timer);
			return timer;
		},
		clearTimeout: timer => timers.delete(timer),
	};
	let errors = [], time = Date.now();
	const write = (file, text) => {
		const full = path.join(dir, file);
		if (text === undefined) return fs.rmSync(full);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, text);
		fs.utimesSync(full, new Date(time), new Date(time));
	};
	const report = d => errors.push(`${d.file ? path.relative(dir, d.file.fileName).replace(/\\/g, '/') : ''} TS${d.code}`);
	try {
		for (const [file, text] of Object.entries(files)) write(file, text);
		start(system, slashed, report);
		const answers = { start: errors };
		for (const [name, change] of Object.entries(steps)) {
			errors = [];
			time += 5000;
			for (const [file, text] of Object.entries(change)) {
				const kind = text === undefined ? 'Deleted' : fs.existsSync(path.join(dir, file)) ? 'Changed' : 'Created';
				write(file, text);
				// A folder tells of a file that came or went.
				for (const { hit, call } of [...watchers]) if (hit(`${slashed}/${file}`)) call(`${slashed}/${file}`, ts.FileWatcherEventKind[kind]);
			}
			for (const timer of timers) {
				timers.delete(timer);
				timer();
			}
			answers[name] = errors;
		}
		return answers;
	}
	finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

const solution = (system, dir, report) => ts.createSolutionBuilderWithWatch(ts.createSolutionBuilderWithWatchHost(system, ts.createEmitAndSemanticDiagnosticsBuilderProgram, report, () => {}, () => {}), [`${dir}/b`], {}).build();
const modes = {
	'tsc -b --watch': [solution, { 'a file is deleted': ['a/src/index.ts TS2307'] }],
	'tsc -p --watch': [(system, dir, report) => {
		ts.createSolutionBuilder(ts.createSolutionBuilderHost(system), [`${dir}/a`], {}).build();
		ts.createWatchProgram(ts.createWatchCompilerHost(`${dir}/b/tsconfig.json`, {}, system, ts.createEmitAndSemanticDiagnosticsBuilderProgram, report, () => {}));
	}, {
		'a file is deleted': ['b/src/main.ts TS2307'],
		// a is not built again: its output for the new file is missing.
		'the other project imports it': ['b/src/main.ts TS6305'],
	}],
};
let failures = 0;
for (const [mode, [start, expected]] of Object.entries(modes)) {
	for (const [step, errors] of Object.entries(run(start))) {
		const want = expected[step] ?? [], ok = errors.join() === want.join();
		if (!ok) failures++;
		console.log(`${ok ? 'ok  ' : 'FAIL'} ${mode}, ${step}: ${errors.join(', ') || 'no errors'}${ok ? '' : ` (expected ${want.join(', ') || 'no errors'})`}`);
	}
}
console.log(failures ? 'FAIL' : 'PASS');
process.exit(failures ? 1 : 0);
