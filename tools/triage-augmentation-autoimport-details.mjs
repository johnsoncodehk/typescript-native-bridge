#!/usr/bin/env node
/**
 * Witness (issue #85): an auto-import of a package that a project file
 * augments (`declare module "express" { ... }`) resolves through
 * completionEntryDetails like stock. tsgo lists the augmentation's exports as
 * a second, file-less candidate (engine behaviour, kept); the bridge must hand
 * stock's details path the augmented module's file, not a file-less entry
 * flagged as a package.json-provider import (which crashed: the provider does
 * not exist when the package is already in the program). Every `Request`
 * candidate from `express` must return stock's import edit.
 *
 * Known divergence, pinned: stock lists ONE candidate, tsgo TWO (pristine tsgo
 * 7.0.2's LSP lists the same pair — extract.go records a bare-name
 * augmentation as its own ambient module). Engine behaviour, reported
 * upstream; when upstream merges the pair, this pin fails and is removed.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveVolarRoot } from './volar-root.mjs';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const volarRoot = resolveVolarRoot();
const stockPath = process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js';
const tnbPath = path.join(repoRoot, 'lib', 'tsserver.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-augmentation-autoimport-'));
const write = (rel, text) => {
	fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
	fs.writeFileSync(path.join(root, rel), text);
};
write('package.json', JSON.stringify({ dependencies: { express: '*', '@types/express': '*' } }));
write('tsconfig.json', JSON.stringify({ compilerOptions: { module: 'nodenext', strict: true, noEmit: true } }));
write('node_modules/express/package.json', JSON.stringify({ name: 'express', version: '5.0.0', main: 'index.js' }));
write('node_modules/express/index.js', 'module.exports = function express() {};\n');
write('node_modules/@types/express/package.json', JSON.stringify({ name: '@types/express', version: '5.0.0', types: 'index.d.ts' }));
write('node_modules/@types/express/index.d.ts', 'declare function e(): void;\ndeclare namespace e {\n    interface Request { url: string }\n}\nexport = e;\n');
write('augment.d.ts', 'import "express";\ndeclare module "express" {\n    interface Request { user?: string }\n}\n');
const main = path.join(root, 'main.ts');
const content = 'export function x(r: Reques) {}\n';
write('main.ts', content);
const offset = content.indexOf('Reques') + 'Reques'.length + 1;
const preferences = { includeCompletionsForModuleExports: true, includeCompletionsWithInsertText: true };

async function run(tsserverPath, env) {
	return withTsserver({
		tsserverPath,
		args: ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'],
		env,
		volarRoot,
		deadlineMs: 120_000,
	}, async ({ send }) => {
		await send('configure', { preferences });
		await send('updateOpen', { changedFiles: [], closedFiles: [], openFiles: [{ file: main, fileContent: content, projectRootPath: root }] });
		const completion = await send('completionInfo', { file: main, line: 1, offset, includeExternalModuleExports: true });
		const candidates = (completion.body?.entries ?? []).filter(e => e.name === 'Request' && e.source === 'express');
		if (!candidates.length) return ['no Request candidate from express'];
		const edits = [];
		for (const entry of candidates) {
			const details = await send('completionEntryDetails', {
				file: main, line: 1, offset,
				entryNames: [{ name: entry.name, source: entry.source, data: entry.data }],
			});
			edits.push(details.success
				? JSON.stringify(details.body?.[0]?.codeActions?.flatMap(a => a.changes.flatMap(c => c.textChanges.map(t => t.newText))))
				: `error: ${String(details.message).split('\n')[0]}`);
		}
		return edits;
	});
}

console.log('=== WITNESS augmentation-autoimport-details (issue #85) ===');
try {
	const stock = await run(stockPath, process.env);
	const tnb = await run(tnbPath, tnbHarnessEnv());
	const KNOWN_TSGO_CANDIDATES = 2;
	const ok = stock.length === 1 && !stock[0].startsWith('error')
		&& tnb.length === KNOWN_TSGO_CANDIDATES && tnb.every(edit => edit === stock[0]);
	console.log(`STOCK ${JSON.stringify(stock)}`);
	console.log(`TNB   ${JSON.stringify(tnb)}`);
	console.log(ok ? 'VERDICT: PASS' : 'VERDICT: FAIL');
	process.exitCode = ok ? 0 : 1;
}
finally {
	fs.rmSync(root, { recursive: true, force: true });
}
process.exit(process.exitCode);
