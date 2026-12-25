#!/usr/bin/env node
/**
 * `tsc -b` lets go of a project when it has built it. What stays is the text of
 * its files, which the projects after it may read too, and each text only once.
 *
 * A repository of many packages is built twice, with a few and with more: the
 * difference is what each finished project leaves behind. If one leaves its
 * program (syntax trees, types), or a table of texts of its own, it shows here
 * long before anybody runs out of memory. Two numbers: the objects of JavaScript
 * that are still held at the end, which are the same in every run, and the peak
 * of the process, which has those of Go too.
 *
 * `tsc -b` is one job from start to end, and what a WeakRef led to stays until
 * its job is done: a finished project's file objects held a syntax tree of
 * lib.es5.d.ts each, 1 MB.
 *
 * The same with a host in front of each program, as `vue-tsc` has one: it is
 * asked for every file of every project, reads the text of each, and asks the
 * program for each by its name (Volar 2.5). None of this parses a file, and
 * nothing of it stays either.
 *
 * Usage: node tools/triage-build-memory.mjs
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const FEW = 10, MANY = 70;
/** For each finished project. MB that it may leave behind: its texts are 0.04 MB. */
const LIMITS = { held: 0.5, peak: 2, parsed: 0 };

const lib = path.resolve(import.meta.dirname, '..', 'lib');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-build-memory-')));
const preload = path.join(root, 'peak.cjs');
fs.writeFileSync(preload, `process.on('exit', () => {
	const peak = process.resourceUsage().maxRSS / 1024;
	global.gc();
	global.gc();
	const { heapUsed, external } = process.memoryUsage();
	require('fs').writeFileSync(${JSON.stringify(path.join(root, 'memory'))}, JSON.stringify({ held: (heapUsed + external) / 1e6, peak }));
});`);
const withHost = path.join(root, 'with-host.cjs');
fs.writeFileSync(withHost, `const ts = require(${JSON.stringify(path.join(lib, 'typescript.js'))});
ts.performance.enable();
const builderHost = ts.createSolutionBuilderHost(ts.sys, (rootNames, options, host, ...rest) => {
	const asked = new Map();
	const getSourceFile = (name, ...args) => {
		const file = host.getSourceFile(name, ...args);
		asked.set(name, file?.text.length);
		return file;
	};
	const program = ts.createEmitAndSemanticDiagnosticsBuilderProgram(rootNames, options, { ...host, getSourceFile }, ...rest);
	for (const [name, length] of asked) if (length !== undefined && program.getProgram().getSourceFile(name)?.fileName === undefined) throw new Error('the program does not have ' + name);
	if (asked.size < rootNames.length) throw new Error('the host was not asked');
	return program;
}, d => console.error(d.messageText));
const status = ts.createSolutionBuilder(builderHost, [process.argv[2]], {}).build();
console.log(ts.performance.getCount('beforeParse'));
process.exitCode = status;`);
const body = Array.from({ length: 100 }, (_, i) => `export function f${i}(a: number, b: string): { a: number; b: string; list: number[] } { const c = { a, b, list: [a, ${i}] }; return { ...c, list: c.list.map(x => x + b.length) }; }\n`).join('');

function build(count, driver) {
	const dir = path.join(root, `${count}${driver ? '-host' : ''}`);
	const write = (name, text) => {
		fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
		fs.writeFileSync(path.join(dir, name), text);
	};
	const compilerOptions = { composite: true, outDir: 'out', rootDir: '.', strict: true, types: [], lib: ['es2022', 'dom'], module: 'esnext', moduleResolution: 'bundler' };
	const config = (name, references) => write(`${name}/tsconfig.json`, JSON.stringify({ compilerOptions, include: ['*.ts'], references: references.map(path => ({ path: `../${path}` })) }));
	config('shared', []);
	write('shared/index.ts', body);
	for (let i = 0; i < count; i++) {
		config(`p${i}`, ['shared', ...i ? [`p${i - 1}`] : []]);
		write(`p${i}/index.ts`, `import { f1 } from '../shared/index';\n${i ? `export { own as before } from '../p${i - 1}/index';\n` : ''}export const own = f1(${i}, '').list;\n`);
		write(`p${i}/more.ts`, body);
	}
	write('tsconfig.json', JSON.stringify({ files: [], references: Array.from({ length: count }, (_, i) => ({ path: `p${i}` })) }));
	const { status, stdout, stderr } = spawnSync(process.execPath, ['--expose-gc', '--require', preload, ...driver ? [driver] : [path.join(lib, '_tsc.js'), '-b'], dir], { encoding: 'utf8' });
	if (status) throw new Error(`tsc -b of ${count} projects: exit ${status}\n${stdout}${stderr}`);
	const written = fs.readdirSync(dir).filter(name => fs.existsSync(path.join(dir, name, 'out/index.d.ts'))).length;
	if (written !== count + 1) throw new Error(`tsc -b of ${count} projects has written ${written}`);
	return { ...JSON.parse(fs.readFileSync(path.join(root, 'memory'), 'utf8')), parsed: driver ? +stdout : 0 };
}
try {
	let failed = false;
	for (const [label, driver] of [['tsc -b', undefined], ['with a host in front', withHost]]) {
		const few = build(FEW, driver), many = build(MANY, driver);
		for (const [name, limit] of Object.entries(LIMITS)) {
			const each = (many[name] - few[name]) / (MANY - FEW), ok = each <= limit, unit = name === 'parsed' ? 'files' : 'MB';
			failed ||= !ok;
			console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}, ${name}: ${Math.round(few[name])} ${unit} with ${FEW} projects, ${Math.round(many[name])} with ${MANY}: ${each.toFixed(2)} for each (limit ${limit})`);
		}
	}
	console.log(failed ? 'VERDICT: FAIL' : 'VERDICT: PASS');
	process.exitCode = failed ? 1 : 0;
}
finally {
	fs.rmSync(root, { recursive: true, force: true });
}
