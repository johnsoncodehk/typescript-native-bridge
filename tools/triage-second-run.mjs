#!/usr/bin/env node
/**
 * The runs of `tsc` after the first one, compared with stock TypeScript: what it
 * prints, its exit code and every file on disk. A file that others import gets a
 * comment, another type and a type that is an error elsewhere, and is taken back;
 * in between nothing changes. The same for a .json file. For `-p`, `-b`, `--watch` and `-b --watch`, with
 * `incremental` and `composite`, and the options that change which declaration
 * files are written. The build info itself is TypeScript 7's: it counts by what
 * the next run makes of it.
 *
 * With `declarationMap` every run after an edit ended with "Debug Failure. File
 * extension for signature expected to be dts", and --listEmittedFiles named the
 * declaration files that were not written because their text is the same. And the
 * error of a .json file stayed after the edit that took it back, until the file with
 * the import was edited too.
 *
 * Usage: STOCK_TSSERVER_PATH=<typescript@6 lib/tsserver.js> node tools/triage-second-run.mjs
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const FIRST = 'export interface A { x: number }\nexport const a: A = { x: 1 };\n';
const EDITS = {
	'first run': undefined,
	'a comment': `${FIRST}// a comment\n`,
	'another type': FIRST.replace('number', 'number; y?: string'),
	'nothing changed': undefined,
	'an error in a file that does not import it': FIRST.replace('number', 'string').replace('1', '"1"'),
	'the same error again': undefined,
	'taken back': FIRST,
	'a .json file, an error in the file that imports it': { 'data.json': '{ "value": "text" }\n' },
	'the .json file taken back': { 'data.json': '{ "value": 1 }\n' },
};
const FILES = {
	'a.ts': FIRST,
	'b.ts': 'import { a } from "./a";\nexport const b = a.x;\nexport function f() { return a; }\n',
	'c.ts': 'import { b } from "./b";\nexport const c: number = b;\n',
	'no-import.ts': 'export const alone = 1;\n',
	'data.json': '{ "value": 1 }\n',
	'imports-json.ts': 'import data from "./data.json";\nexport const n: number = data.value;\n',
};
const OPTIONS = {
	declarationMap: { declarationMap: true },
	'declarationMap, sourceMap': { declarationMap: true, sourceMap: true },
	emitDeclarationOnly: { emitDeclarationOnly: true },
	'emitDeclarationOnly, declarationMap': { emitDeclarationOnly: true, declarationMap: true },
	'declarationDir, declarationMap': { declarationDir: 'types', declarationMap: true },
	'noEmit, declarationMap': { noEmit: true, declarationMap: true },
};
const COMMANDS = ['-p', '-b', '-p --watch', '-b --watch'];

if (process.argv[2] === '--child') {
	const [tsPath, root] = process.argv.slice(3);
	const ts = createRequire(import.meta.url)(tsPath);
	for (const [optionsName, options] of Object.entries(OPTIONS)) {
		for (const kind of ['incremental', 'composite']) {
			for (const command of COMMANDS) {
				const name = `${command} ${kind}, ${optionsName}`;
				const dir = path.join(root, name.replaceAll(/\W+/g, '-'));
				fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
				for (const [file, text] of Object.entries(FILES)) fs.writeFileSync(path.join(dir, 'src', file), text);
				fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
					compilerOptions: { strict: true, types: [], lib: ['es5'], target: 'es2022', module: 'esnext', moduleResolution: 'bundler', resolveJsonModule: true, rootDir: 'src', outDir: 'out', declaration: true, [kind]: true, ...options },
					include: ['src', 'src/*.json'],
				}));
				const [mode, ...watch] = command.split(' ');
				const args = [mode, dir, ...watch, '--pretty', 'false', '--listEmittedFiles'];

				const watchers = new Map();
				const timers = new Set();
				let out = '';
				let exit;
				const done = new Error('exit');
				const system = {
					...ts.sys,
					args,
					getCurrentDirectory: () => dir,
					write: text => out += text,
					exit(code) {
						exit = code;
						throw done;
					},
					clearScreen: undefined,
					watchFile(file, callback) {
						watchers.set(path.resolve(file), callback);
						return { close: () => watchers.delete(path.resolve(file)) };
					},
					watchDirectory: () => ({ close() {} }),
					setTimeout(callback, _ms, ...rest) {
						const timer = () => callback(...rest);
						timers.add(timer);
						return timer;
					},
					clearTimeout: timer => timers.delete(timer),
				};
				const attempt = run => {
					try {
						run();
					}
					catch (e) {
						if (e !== done) out += `THROWN ${e.message}\n`;
					}
				};
				const tsc = () => attempt(() => ts.executeCommandLine(system, ts.noop, args));
				for (const [edit, change] of Object.entries(EDITS)) {
					out = '';
					exit = undefined;
					const [[file, text]] = Object.entries(typeof change === 'object' ? change : { 'a.ts': change }), edited = path.join(dir, 'src', file);
					if (text) {
						// `tsc -b` compares the time of a file with that of its outputs.
						Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
						fs.writeFileSync(edited, text);
					}
					if (!command.includes('--watch') || edit === 'first run') tsc();
					else if (text) {
						attempt(() => watchers.get(edited)?.(edited, ts.FileWatcherEventKind.Changed, fs.statSync(edited).mtime));
						while (timers.size) {
							for (const timer of timers) {
								timers.delete(timer);
								attempt(timer);
							}
						}
					}
					const printed = out
						.replaceAll(dir, '')
						.replaceAll(/\d+:\d\d:\d\d [AP]M/g, 'TIME')
						.split(/\r?\n/)
						.filter(line => line.trim());
					const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true })
						.filter(file => file.isFile())
						.map(file => path.join(file.parentPath, file.name))
						// TypeScript 7 leaves an empty sourceRoot out.
						.map(file => [path.relative(dir, file), file.endsWith('.tsbuildinfo') ? '' : fs.readFileSync(file, 'utf8').replace('"sourceRoot":"",', '')])
						.sort(([a], [b]) => a < b ? -1 : 1);
					console.log(JSON.stringify([`${name}: ${edit}`, { exit, printed, files }]));
				}
			}
		}
	}
	process.exit(0);
}

if (!process.env.STOCK_TSSERVER_PATH) throw new Error('STOCK_TSSERVER_PATH is required');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-second-run-')));
function answers(side, lib) {
	const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', path.join(lib, 'typescript.js'), path.join(root, side)], { encoding: 'utf8', maxBuffer: 1 << 28 });
	if (child.status !== 0) console.error(`${side}: exit ${child.status ?? child.signal}\n${child.stderr.slice(-2000)}`);
	return new Map(child.stdout.split('\n').filter(l => l.startsWith('[')).map(l => JSON.parse(l)));
}
const stock = answers('stock', path.dirname(process.env.STOCK_TSSERVER_PATH));
const fork = answers('fork', path.resolve(import.meta.dirname, '../lib'));
fs.rmSync(root, { recursive: true, force: true });

let failed = 0;
for (const [name, want] of stock) {
	const got = fork.get(name) ?? { printed: [], files: [] };
	const differences = [];
	// With emitDeclarationOnly an edit of a .json file writes no declaration. For TypeScript 7 (7.1.2) the outputs are not skipped then.
	const isWritten = got.exit === 2 && want.exit === 1 && /emitDeclarationOnly.*: a \.json file/.test(name);
	if (got.exit !== want.exit && !isWritten) differences.push(`exit code ${got.exit}, not ${want.exit}`);
	// TypeScript 7 writes a map before its file and has another order of the files. `tsc -b` writes the
	// build info of a project with errors each time, with the same text.
	const again = name.startsWith('-b') && name.endsWith('again');
	const lines = answer => answer.printed.filter(line => !again || !(line.startsWith('TSFILE') && line.endsWith('.tsbuildinfo'))).sort();
	if (JSON.stringify(lines(got)) !== JSON.stringify(lines(want))) {
		differences.push(`prints\n    ${got.printed.join('\n    ')}\n  not\n    ${want.printed.join('\n    ')}`);
	}
	const files = new Map(want.files);
	for (const [file, text] of got.files) {
		if (!files.has(file)) differences.push(`${file} is there`);
		else if (files.get(file) !== text) differences.push(`${file} is ${JSON.stringify(text)}, not ${JSON.stringify(files.get(file))}`);
		files.delete(file);
	}
	for (const file of files.keys()) differences.push(`${file} is missing`);
	if (!differences.length) continue;
	failed++;
	console.error(`FAIL ${name}\n  ${differences.join('\n  ')}`);
}
const runs = Object.keys(OPTIONS).length * 2 * COMMANDS.length * Object.keys(EDITS).length;
if (stock.size !== runs) {
	failed++;
	console.error(`FAIL stock answered ${stock.size} of ${runs} runs`);
}
if (failed) {
	console.error(`FAIL: ${failed} of ${runs} runs`);
	process.exit(1);
}
console.log(`PASS: ${runs} runs`);
