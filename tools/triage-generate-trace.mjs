#!/usr/bin/env node
/**
 * `tsc --generateTrace dir` and `tsc -b --generateTrace dir`. The types and the
 * checks are in Go, so Go writes the trace: the JS side had nothing to write
 * and ended the command with a failed assertion after the last error.
 *
 * Held here: the output and the exit code are those of a run without the flag
 * in stock TypeScript; the legend names the files of every project; they are
 * whole JSON; the trace has the check of the project's own file, and the lists
 * of types its own interface.
 *
 * Usage: node tools/triage-generate-trace.mjs
 * Stock side: STOCK_TSSERVER_PATH (CI), else STOCK_TYPESCRIPT_PATH.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const forkLib = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib');
const stockLib = path.dirname(process.env.STOCK_TSSERVER_PATH ?? process.env.STOCK_TYPESCRIPT_PATH ?? '/tmp/stock-ts-p3/package/lib/typescript.js');

const files = {
	'base/tsconfig.json': JSON.stringify({ compilerOptions: { composite: true, outDir: 'out', types: [], lib: ['es5'] } }),
	'base/base.ts': 'export interface InBase { a: string }\nexport const base: InBase = { a: "a" };\n',
	'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, outDir: 'out', types: [], lib: ['es5'] }, files: ['top.ts'], references: [{ path: 'base' }] }),
	'top.ts': 'import { base } from "./base/base";\nexport interface InTop { b: number }\nexport const top: InTop = { b: base.a };\n',
};
const failures = [];
for (const [args, projects] of [
	[['-p', 'base'], { base: 'InBase' }],
	[['-b', '.'], { base: 'InBase', '.': 'InTop' }],
]) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'generate-trace-')));
	const run = (lib, more) => {
		for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true });
		for (const [name, text] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
			fs.writeFileSync(path.join(dir, name), text);
		}
		const { stdout, stderr, status } = spawnSync(process.execPath, [path.join(lib, 'tsc.js'), ...args, '--pretty', 'false', ...more], { cwd: dir, encoding: 'utf8' });
		return { stderr, printed: `${stdout}exit ${status}` };
	};
	const fail = what => failures.push(`${args.join(' ')}: ${what}`);
	const stock = run(stockLib, []);
	const fork = run(forkLib, ['--generateTrace', 'trace']);
	if (fork.printed !== stock.printed) fail(`${fork.printed}\n${fork.stderr}\nstock: ${stock.printed}`);
	try {
		const legend = JSON.parse(fs.readFileSync(path.join(dir, 'trace', 'legend.json'), 'utf8'));
		for (const [project, type] of Object.entries(projects)) {
			const records = legend.filter(r => path.dirname(path.resolve(r.configFilePath)) === path.join(dir, project));
			if (!records.length) fail(`no files of ${project}`);
			const read = file => JSON.parse(fs.readFileSync(path.resolve(dir, file), 'utf8'));
			const checked = records.flatMap(r => read(r.tracePath)).filter(e => e.name === 'checkSourceFile').map(e => path.basename(e.args.path));
			const types = records.flatMap(r => read(r.typesPath)).map(t => t.symbolName);
			if (!checked.includes(project === '.' ? 'top.ts' : 'base.ts')) fail(`the trace of ${project} has the check of [${[...new Set(checked)]}]`);
			if (!types.includes(type)) fail(`the types of ${project} have no ${type}`);
		}
	} catch (e) {
		fail(e.message);
	}
	fs.rmSync(dir, { recursive: true });
}
for (const failure of failures) console.log(`FAIL ${failure}`);
console.log(`VERDICT: ${failures.length ? 'FAIL' : 'PASS'}`);
process.exit(failures.length ? 1 : 0);
