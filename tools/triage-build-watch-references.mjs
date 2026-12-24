#!/usr/bin/env node
/**
 * Witness: `tsc -b --watch` checks a file again after an edit in a file that it
 * imports, also in a project without `incremental` or `composite`. The builder
 * got no references for such a project, because a single build does not read
 * them, so the error that an edit made in another file was not reported.
 *
 * Drives `createSolutionBuilderWithWatch` with a system whose watchers and
 * timers the test calls itself.
 *
 * Usage: node tools/triage-build-watch-references.mjs [path/to/typescript.js]
 * Exit: 0 = PASS, 1 = FAIL.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ts = createRequire(import.meta.url)(path.resolve(process.argv[2] ?? path.join(repoRoot, 'lib', 'typescript.js')));

const NUMBER = 'export function dep() { return 1; }\n';
const STRING = 'export function dep() { return "s"; }\n';
const ERROR = `TS2322 Type 'string' is not assignable to type 'number'.`;

let failures = 0;
for (const options of [{ noEmit: true }, { outDir: 'out' }, { noEmit: true, incremental: true }]) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-build-watch-')));
	try {
		fs.writeFileSync(path.join(dir, 'dep.ts'), NUMBER);
		fs.writeFileSync(path.join(dir, 'main.ts'), 'import { dep } from "./dep";\nexport const n: number = dep();\n');
		fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler', target: 'es2022', types: [], ...options }, files: ['main.ts', 'dep.ts'] }));

		const watchers = new Map();
		const timers = new Set();
		let errors = [];
		const system = {
			...ts.sys,
			getCurrentDirectory: () => dir,
			watchFile: (file, callback) => {
				watchers.set(path.normalize(file), callback);
				return { close: () => watchers.delete(path.normalize(file)) };
			},
			watchDirectory: () => ({ close() {} }),
			setTimeout: (callback, _ms, ...args) => {
				const timer = () => callback(...args);
				timers.add(timer);
				return timer;
			},
			clearTimeout: timer => timers.delete(timer),
		};
		const host = ts.createSolutionBuilderWithWatchHost(
			system,
			ts.createEmitAndSemanticDiagnosticsBuilderProgram,
			d => errors.push(`${d.file && path.basename(d.file.fileName)} TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`),
			() => {},
			() => {},
		);
		ts.createSolutionBuilderWithWatch(host, [dir], {}).build();
		const answers = [errors];
		for (const text of [STRING, NUMBER, STRING]) {
			errors = [];
			fs.writeFileSync(path.join(dir, 'dep.ts'), text);
			const now = new Date(Date.now() + answers.length * 2000);
			fs.utimesSync(path.join(dir, 'dep.ts'), now, now);
			watchers.get(path.join(dir, 'dep.ts'))?.(path.join(dir, 'dep.ts'), ts.FileWatcherEventKind.Changed, now);
			for (const timer of timers) {
				timers.delete(timer);
				timer();
			}
			answers.push(errors);
		}
		const expected = [[], [`main.ts ${ERROR}`], [], [`main.ts ${ERROR}`]];
		const ok = JSON.stringify(answers) === JSON.stringify(expected);
		if (!ok) failures++;
		console.log(`${ok ? 'ok  ' : 'FAIL'} ${JSON.stringify(options)}`);
		if (!ok) console.log(`  expected ${JSON.stringify(expected)}\n  got      ${JSON.stringify(answers)}`);
	}
	finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}
console.log(failures ? 'FAIL' : 'PASS');
process.exit(failures ? 1 : 0);
