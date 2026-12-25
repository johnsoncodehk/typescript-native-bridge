#!/usr/bin/env node
/**
 * Witness: SIGINT and SIGTERM do in a process that has loaded the bridge what they do with TypeScript 6. The Go runtime
 * installs the handlers that it finds once more while the library is loaded. On macOS, Node's own one lost the flag that
 * lets it run only once, so `tsc -w`, `vue-tsc -w`, ESLint and language servers did not end: a whole CPU, for ever.
 * On every system, a worker of Vitest that was checking types stayed until it was done, since TNB listened there itself.
 * tools/triage-orphan-leak.mjs has tsserver.
 *
 * Usage: node tools/triage-signals.mjs [lib folder]
 * STOCK_TSSERVER_PATH is TypeScript 6. Exit: 0 = PASS, 1 = FAIL.
 */
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tnb = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib'));
if (!process.env.STOCK_TSSERVER_PATH) throw new Error('STOCK_TSSERVER_PATH is required (TypeScript 6)');
const stock = path.dirname(path.resolve(process.env.STOCK_TSSERVER_PATH));
const LIMIT_MS = 5000;

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-signals-')));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, include: ['*.ts'] }));
fs.writeFileSync(path.join(dir, 'main.ts'), 'export const x: number = "1";\n');
// It is checked for much longer than LIMIT_MS.
fs.mkdirSync(path.join(dir, 'long'));
fs.copyFileSync(path.join(dir, 'tsconfig.json'), path.join(dir, 'long', 'tsconfig.json'));
fs.writeFileSync(path.join(dir, 'long', 'main.ts'), `type Build<K, N extends number, T extends 0[] = []> = T['length'] extends N ? T : Build<K, N, [...T, 0]>;
${Array.from({ length: 3000 }, (_, i) => `export const v${i}: Build<${i}, 990>['length'] = 990;`).join('\n')}
`);
// Checks the project here or in a worker, and listens to the signals from before that or from after it. 'long': says
// that it is ready, and then checks the long one.
fs.writeFileSync(path.join(dir, 'program.cjs'), `
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const [lib, where, when, method] = isMainThread ? process.argv.slice(2) : workerData;
function check() {
	const ts = require(lib + '/typescript.js'), config = __dirname + (where === 'long' ? '/long' : '') + '/tsconfig.json';
	const { fileNames, options } = ts.getParsedCommandLineOfConfigFile(config, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
	const program = ts.createProgram(fileNames, options);
	program.getTypeChecker();
	const errors = where === 'long' ? '' : program.getSemanticDiagnostics().length;
	process.report.excludeNetwork = true;
	const loaded = process.report.getReport().sharedObjects.some(file => file.endsWith('bridge.node'));
	const text = 'ready, errors ' + errors + (loaded ? ', bridge' : '');
	if (where === 'long') {
		require('node:fs').writeSync(1, text);
		program.getSemanticDiagnostics();
		require('node:fs').writeSync(1, ', checked');
	}
	return text;
}
function listen() {
	let times = 0;
	for (const signal of ['SIGINT', 'SIGTERM']) process[method](signal, () => {
		console.log('caught ' + ++times);
		if (times === 2) process.exit(7);
	});
}
if (!isMainThread) { parentPort.postMessage(check()); setInterval(() => {}, 1000); }
else {
	if (when === 'before') listen();
	const ready = text => { if (when === 'after') listen(); console.log(text); };
	if (where === 'worker') new Worker(__filename, { workerData: process.argv.slice(2) }).on('message', ready);
	else ready(check());
	setInterval(() => {}, 1000);
}
`);

const until = async (what, ms) => {
	for (const start = Date.now(); !what(); await new Promise(r => setTimeout(r, 5))) if (Date.now() - start > ms) return false;
	return true;
};

/** What it said and how it ended, when the signal comes until it has ended, twice at most. */
async function run(lib, args, ready, signal, env) {
	const child = spawn(process.execPath, args(lib), { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
	let output = '', ended;
	child.stdout.on('data', data => output += data);
	child.stderr.on('data', data => output += data);
	child.on('close', (code, by) => ended = by ?? `code ${code}`);
	try {
		if (!await until(() => ready.test(output) || ended, 60000) || ended) throw new Error(`${lib} ${args(lib)}: ${ended} ${output}`);
		const bridge = output.includes(', bridge');
		if (args(lib).includes('long')) await new Promise(r => setTimeout(r, 300));
		if (output.includes('checked')) throw new Error(`${lib}: the long check is over before the signal`);
		const start = Date.now();
		for (let times = 1; times <= 2 && !ended; times++) {
			child.kill(signal);
			if (!await until(() => ended || output.includes(`caught ${times}`), LIMIT_MS)) return { how: `still there after ${LIMIT_MS} ms`, bridge };
		}
		if (!await until(() => ended, LIMIT_MS)) return { how: `still there after ${LIMIT_MS} ms`, bridge };
		return { how: [...output.match(/caught \d/g) ?? [], ended].join(', '), ms: Date.now() - start, bridge };
	}
	finally {
		child.kill('SIGKILL');
	}
}

const cases = [['tsc -w', lib => [`${lib}/tsc.js`, '-w', '-p', dir], /Watching for file changes/]];
for (const where of ['main', 'worker']) {
	for (const [when, method] of [['never'], ['before', 'on'], ['before', 'once'], ['after', 'on'], ['after', 'once']]) {
		cases.push([`${where}, ${method ? `process.${method} ${when}` : 'no listener'}`, lib => ['program.cjs', lib, where, when, method ?? ''], /ready, errors 1/]);
	}
}
cases.push(['checking types', lib => ['program.cjs', lib, 'long', 'never', ''], /ready/]);
cases.push(['checking types for Vitest', lib => ['program.cjs', lib, 'long', 'never', ''], /ready/, { VITEST: 'true' }]);
let failures = 0;
for (const [name, args, ready, env] of cases) {
	for (const signal of ['SIGINT', 'SIGTERM']) {
		const expected = await run(stock, args, ready, signal, env), actual = await run(tnb, args, ready, signal, env);
		try {
			assert(!expected.how.startsWith('still there'), 'TypeScript 6 does not end');
			assert.strictEqual(actual.how, expected.how);
			assert(actual.bridge || name === 'tsc -w', 'the bridge is not loaded');
			console.log(`ok   ${name.padEnd(28)} ${signal.padEnd(7)} ${actual.how} (${actual.ms} ms, TypeScript 6 ${expected.ms} ms)`);
		}
		catch (error) {
			failures++;
			console.error(`FAIL ${name.padEnd(28)} ${signal.padEnd(7)} ${actual.how}; TypeScript 6: ${expected.how}${actual.how === expected.how ? ` (${error.message})` : ''}`);
		}
	}
}
console.log(failures ? `\nFAIL (${failures})` : '\nPASS');
process.exit(failures ? 1 : 0);
