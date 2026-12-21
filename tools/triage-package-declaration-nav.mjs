#!/usr/bin/env node
/**
 * Navigation in tsserver between an open file and the declaration file of a
 * package nobody opened answers stock's locations.
 *
 *   - `implementation` on an interface finds the class that implements it in
 *     the package's own `.d.ts`. That file's AST comes from tsgo, and
 *     TypeScript 7.1 parses `implements X` as another node kind than the
 *     search reads (triage-remote-ast-shape compares the shapes). The search
 *     reads that file once from the declaration and once from the program's
 *     list; it must be the same object both times, or a class comes twice.
 *   - `findSourceDefinition` into such a file runs a second program, over the
 *     package's JavaScript, with the project's options. The project's own
 *     requests after it answer as before.
 *
 * Each list of requests runs in a fresh server, on both engines.
 * Stock side: STOCK_TSSERVER_PATH (CI), else /tmp/stock-ts-p3/package/lib/tsserver.js.
 * Usage: node tools/triage-package-declaration-nav.mjs
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

const tnbPath = path.join(import.meta.dirname, '../lib/tsserver.js');
const stockPath = process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js';

const files = {
	'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: 'es2022', module: 'nodenext', types: [] }, include: ['*.ts'] }),
	'package.json': JSON.stringify({ name: 'consumer', private: true, type: 'module' }),
	'a.ts': [
		'import { Shape, use, ns } from "pkg";',
		'export class C implements Shape { area() { return 1; } name = "x"; }',
		'export function call(s: Shape, q: ns.Round): string { return use(s) + q.r; }',
		'export const wrong: number = use(new C());',
		'',
	].join('\n'),
	'b.ts': [
		'import { C } from "./a.js";',
		'export class D extends C { area() { return super.area(); } }',
		'',
	].join('\n'),
	'node_modules/pkg/package.json': JSON.stringify({ name: 'pkg', version: '1.0.0', type: 'module', main: 'index.js', types: 'index.d.ts' }),
	'node_modules/pkg/index.d.ts': [
		'export interface Shape { area(): number; name: string }',
		'export declare namespace ns { interface Round { r: number } }',
		'export declare class Sq implements Shape { area(): number; name: string }',
		'export declare class Ball implements ns.Round { r: number }',
		'export declare function use(s: Shape): string;',
		'',
	].join('\n'),
	'node_modules/pkg/index.js': [
		'export class Sq { area() { return 1; } name = "sq"; }',
		'export class Ball { r = 1; }',
		'export function use(s) { return s.name; }',
		'export const ns = {};',
		'',
	].join('\n'),
};

// [command, text in a.ts the request is about]
const RUNS = [
	[['implementation', 'Shape, use']],
	[['implementation', 'Round']],
	[['implementation', 'Shape, q'], ['implementation', 'Round'], ['implementation', 'use(s)']],
	[
		['findSourceDefinition', 'use(s)'],
		['references', 'use(s)'],
		['definition', 'use(s)'],
		['implementation', 'Shape, use'],
		['semanticDiagnosticsSync', 'use(s)'],
		['findSourceDefinition', 'use, ns'],
		['references', 'C implements'],
	],
];

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-package-declaration-nav-')));
for (const [name, text] of Object.entries(files)) {
	fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
	fs.writeFileSync(path.join(dir, name), text);
}
const file = path.join(dir, 'a.ts');

function answerOf(response) {
	if (!response?.success) return `FAILED ${String(response?.message).split('\n')[0]}`;
	const body = response.body;
	const at = (name, span) => `${path.relative(dir, name).replaceAll('\\', '/')}:${span.start.line}:${span.start.offset}`;
	if (response.command === 'semanticDiagnosticsSync') return body.map(d => `${d.start.line}:${d.start.offset} ${d.text}`).join(' | ');
	const locations = Array.isArray(body) ? body : body?.refs ?? body?.definitions;
	return locations ? locations.map(l => at(l.file, l)).sort().join(' ') || 'nothing' : JSON.stringify(body);
}

async function ask(tsserverPath, env, run) {
	return withTsserver({ tsserverPath, args: ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'], env, deadlineMs: 120_000 }, async ({ send }) => {
		await send('updateOpen', { changedFiles: [], closedFiles: [], openFiles: [{ file, fileContent: files['a.ts'], projectRootPath: dir }] });
		const out = [];
		for (const [command, text] of run) {
			const before = files['a.ts'].slice(0, files['a.ts'].indexOf(text)).split('\n');
			out.push(answerOf(await send(command, { file, line: before.length, offset: before.at(-1).length + 1 })));
		}
		return out;
	});
}

let failed = 0;
try {
	for (const run of RUNS) {
		const tnb = await ask(tnbPath, tnbHarnessEnv(), run);
		const stock = await ask(stockPath, process.env, run);
		for (const [i, [command, text]] of run.entries()) {
			const ok = tnb[i] === stock[i];
			if (!ok) failed++;
			console.log(`${ok ? 'ok  ' : 'FAIL'} ${i ? `after ${run[0][0]}: ` : ''}${command} at ${JSON.stringify(text)}: ${ok ? stock[i] : `\n    tnb:   ${tnb[i]}\n    stock: ${stock[i]}`}`);
		}
	}
}
finally {
	fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`\nVERDICT: ${failed ? `FAIL (${failed})` : 'PASS'}`);
process.exit(failed ? 1 : 0);
