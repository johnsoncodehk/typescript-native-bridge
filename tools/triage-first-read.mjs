#!/usr/bin/env node
/**
 * tsserver reads the files of a project after TypeScript 7 has read them to
 * build the program: once for telemetry when the project opens, others when a
 * request needs their text. It reports each first read as a possible change,
 * because the file may have been written in between, and TNB passed all of
 * them on. The first hover, completion or quick fix of a project then made a
 * new snapshot, and with more than 1000 files TypeScript 7 built the whole
 * program again.
 *
 * Phase `requests`: after a project opened, a hover, a completion and a quick
 * fix need no new snapshot; an edit needs one, for the question that follows.
 * A search reads every file, and TypeScript 7 does not read them again to say
 * that nobody has written them: not for the first search, nor for one after the
 * syntax trees were given up.
 * Phase `between`: a file of the project and one of a package that are written
 * between the two reads are answered with the text that is on disk.
 *
 * Exit: 0 = PASS, 1 = FAIL.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

const tsserverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '../lib/tsserver.js');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-first-read-')));
const main = path.join(root, 'src/main.ts');
const dep = path.join(root, 'src/dep.ts');
const pack = path.join(root, 'node_modules/pack/index.d.ts');
const trace = path.join(root, 'trace.log');
const SNAPSHOT = 'getCurrentLanguageServerSnapshot';
const files = {
	[path.join(root, 'tsconfig.json')]: JSON.stringify({ compilerOptions: { strict: true, types: [], module: 'esnext', moduleResolution: 'bundler' }, include: ['src'] }),
	[path.join(root, 'package.json')]: JSON.stringify({ dependencies: { pack: '1' } }),
	[path.join(root, 'node_modules/pack/package.json')]: JSON.stringify({ name: 'pack', version: '1.0.0', types: 'index.d.ts' }),
	[main]: 'import { dep } from "./dep";\nimport { pack } from "pack";\ndep;\npack;\nother;\n',
	[path.join(root, 'src/other.ts')]: 'export const other = 1;\n',
	[dep]: 'export const dep = "old";\n',
	[pack]: 'export declare const pack: "old";\n',
};

// Preloaded into tsserver: at its first read of one of these files after
// TypeScript 7 built the program, write the file first.
const preload = path.join(root, 'preload.cjs');
const rewritten = path.join(root, 'rewritten.log');
const preloadText = `
const fs = require('fs'), path = require('path');
const left = new Set(${JSON.stringify([dep, pack])}), read = fs.readFileSync;
fs.readFileSync = (file, ...rest) => {
	const name = typeof file === 'string' ? path.normalize(file) : file;
	if (left.has(name) && fs.existsSync(${JSON.stringify(trace)}) && / EXIT \\S+ ${SNAPSHOT} /.test(read(${JSON.stringify(trace)}, 'utf8'))) {
		left.delete(name);
		fs.writeFileSync(name, read(name, 'utf8').replace('old', 'new'));
		fs.appendFileSync(${JSON.stringify(rewritten)}, name + '\\n');
	}
	return read(file, ...rest);
};
`;

async function session(env, ask) {
	fs.writeFileSync(preload, preloadText);
	for (const [file, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
	}
	fs.writeFileSync(trace, '');
	return withTsserver({
		tsserverPath,
		args: ['--disableAutomaticTypingAcquisition'],
		env: tnbHarnessEnv({ TNB_TRACE_RPC: '1', TNB_TRACE_RPC_FILE: trace, ...env }),
	}, async ({ send }) => {
		await send('configure', { preferences: { includeCompletionsForModuleExports: true, includeCompletionsWithInsertText: true } });
		await send('updateOpen', { openFiles: [{ file: main, projectRootPath: root }], changedFiles: [], closedFiles: [] });
		return ask(send);
	});
}
const hover = async (send, line) => (await send('quickinfo', { file: main, line, offset: 2 })).body?.displayString.split('\n')[0];

let failed = 0;
function check(name, got, want) {
	const ok = JSON.stringify(got) === JSON.stringify(want);
	console[ok ? 'log' : 'error'](`${ok ? 'ok' : 'FAIL'} ${name}: ${JSON.stringify(got)}${ok ? '' : `, want ${JSON.stringify(want)}`}`);
	if (!ok) failed++;
}

try {
	await session({}, async send => {
		const requests = method => fs.readFileSync(trace, 'utf8').split('\n').filter(line => line.includes(' ENTER ') && line.endsWith(` ${method}`)).length;
		const snapshots = () => requests(SNAPSHOT);
		let before = snapshots();
		if (!before) throw new Error('the trace has no snapshot request for the project');
		const step = async (name, want, ask) => {
			const answer = await ask();
			check(`requests: ${name}`, [snapshots() - before, answer], want);
			before = snapshots();
		};
		await step('the first hover', [0, '(alias) const dep: "old"'], () => hover(send, 3));
		await step('a completion', [0, true], async () => (await send('completionInfo', { file: main, line: 5, offset: 6 })).body.entries.some(e => e.name === 'other' && e.hasAction));
		await step('"Add import"', [0, ['Add import from "./other"']], async () => (await send('getCodeFixes', { file: main, startLine: 5, startOffset: 1, endLine: 5, endOffset: 6, errorCodes: [2304] })).body.map(fix => fix.description));
		await send('updateOpen', { openFiles: [], closedFiles: [], changedFiles: [{ fileName: main, textChanges: [{ start: { line: 6, offset: 1 }, end: { line: 6, offset: 1 }, newText: 'dep;' }] }] });
		await step('a hover after an edit', [1, '(alias) const dep: "old"'], () => hover(send, 6));
		await step('the next hover', [0, '(alias) const pack: "old"'], () => hover(send, 4));
		const compared = requests('getFilesChangedOnDisk');
		const search = async () => (await send('navto', { searchValue: 'other', file: main })).body.some(item => path.basename(item.file) === 'other.ts');
		await step('a search', [0, true], search);
		await new Promise(resolve => setTimeout(resolve, 5500));
		await step('a search 5.5 s later', [0, true], search);
		check('requests: files that TypeScript 7 read again for the searches', requests('getFilesChangedOnDisk') - compared, 0);
	});
	await session({ NODE_OPTIONS: `--require ${JSON.stringify(preload)}` }, async send => {
		check('between: a file of the project', await hover(send, 3), '(alias) const dep: "new"');
		check('between: a file of a package', await hover(send, 4), '(alias) const pack: "new"');
		const written = fs.existsSync(rewritten) ? fs.readFileSync(rewritten, 'utf8').split('\n').filter(Boolean).sort() : [];
		check('between: both files were written between the reads', written.map(f => path.relative(root, f).replaceAll('\\', '/')), ['node_modules/pack/index.d.ts', 'src/dep.ts']);
	});
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}
if (failed) {
	console.error(`FAIL: ${failed} answers`);
	process.exit(1);
}
console.log('PASS: a first read of a file makes no new snapshot, and a file written before it is read again');
