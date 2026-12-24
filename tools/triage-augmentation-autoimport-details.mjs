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
 *
 * SOURCED: the other entries with a `source` answer like stock too, in the list
 * (`data`, `sourceDisplay`) and in their details: default exports and `export =`,
 * whose `data.exportName` is not the name the entry shows, and the entries that
 * import nothing and carry no `data`. A wrong one makes stock's details path throw.
 * A project of their own: details without `data` still throw where a package.json
 * lists a package like this one, typed in @types (the batches of exportInfoMap.ts).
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
// The first half asks with the deprecated names of the request, and only with them.
const deprecatedPreferences = { includeExternalModuleExports: true, includeInsertTextCompletions: true };
const preferences = { includeCompletionsForModuleExports: true, includeCompletionsWithInsertText: true, includeCompletionsWithObjectLiteralMethodSnippets: true };

// Entry name -> the text up to the cursor and after it.
const SOURCED = {
	otherDefault: ['otherDef', ''],
	arrowFn: ['arrowF', ''],
	anonymousModule: ['anonymousM', ''],
	reThing: ['reThin', ''],
	NamedClass: ['NamedCl', ''],
	eqThing: ['eqThin', ''],
	ambientDefault: ['ambientDef', ''],
	fieldX: ['class A { fieldX = 1; m() { fieldX', ' } }'],
	'run(count)': ['const o: { run(count: number): void } = { ru', ' };'],
	'case "a": ...': ['declare const u: "a" | "b"; switch (u) { cas', ' }'],
};
const sourcedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-sourced-entries-'));
const sourcedFile = i => path.join(sourcedRoot, `use${i}.ts`);
const writeSourced = (rel, text) => {
	fs.mkdirSync(path.dirname(path.join(sourcedRoot, rel)), { recursive: true });
	fs.writeFileSync(path.join(sourcedRoot, rel), text);
};
writeSourced('tsconfig.json', JSON.stringify({ compilerOptions: { module: 'esnext', moduleResolution: 'bundler', target: 'es2022', strict: true, noEmit: true, types: [] } }));
writeSourced('lib/other.ts', 'export default function otherDefault() {}\nexport class NamedClass {}\n');
writeSourced('lib/value.ts', 'const arrowFn = () => 1;\nexport default arrowFn;\n');
writeSourced('lib/anonymousModule.ts', 'export default () => 1;\n');
writeSourced('lib/re.ts', 'export { default as reThing } from "./other";\n');
writeSourced('lib/eq.d.ts', 'declare function eqThing(): void;\nexport = eqThing;\n');
writeSourced('lib/ambient.d.ts', 'declare module "ambient" { const ambientDefault: number; export default ambientDefault; }\n');
Object.values(SOURCED).forEach(([before, after], i) => writeSourced(`use${i}.ts`, before + after + '\n'));

const text = parts => parts?.map(p => p.text).join('');

async function sourcedAnswers(send) {
	const answers = [];
	for (const [i, [name, [before, after]]] of Object.entries(SOURCED).entries()) {
		const file = sourcedFile(i);
		const at = { file, line: 1, offset: before.length + 1 };
		await send('updateOpen', { changedFiles: [], closedFiles: [], openFiles: [{ file, fileContent: before + after + '\n', projectRootPath: sourcedRoot }] });
		const completion = await send('completionInfo', at);
		const entry = completion.body?.entries.find(e => e.name === name && e.source);
		const { exportName, fileName, moduleSpecifier, ambientModuleName } = entry?.data ?? {};
		const details = entry && await send('completionEntryDetails', { ...at, entryNames: [{ name, source: entry.source, data: entry.data }] });
		answers.push(JSON.stringify({
			name,
			source: entry?.source,
			sourceDisplay: text(entry?.sourceDisplay),
			data: entry?.data && { exportName, fileName, moduleSpecifier, ambientModuleName },
			details: details?.success
				? details.body.map(d => [d.kind, text(d.displayParts), d.codeActions?.flatMap(a => a.changes.flatMap(c => c.textChanges.map(t => t.newText)))])
				: `error: ${String(details?.message).split('\n')[0]}`,
		}).replaceAll(sourcedRoot, ''));
	}
	return answers;
}

async function run(tsserverPath, env) {
	return withTsserver({
		tsserverPath,
		args: ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'],
		env,
		volarRoot,
		deadlineMs: 120_000,
	}, async ({ send }) => {
		await send('updateOpen', { changedFiles: [], closedFiles: [], openFiles: [{ file: main, fileContent: content, projectRootPath: root }] });
		const completion = await send('completionInfo', { file: main, line: 1, offset, ...deprecatedPreferences });
		const candidates = (completion.body?.entries ?? []).filter(e => e.name === 'Request' && e.source === 'express');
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
		await send('configure', { preferences });
		return { edits, sourced: await sourcedAnswers(send) };
	});
}

console.log('=== WITNESS augmentation-autoimport-details (issue #85) ===');
try {
	const stock = await run(stockPath, process.env);
	const tnb = await run(tnbPath, tnbHarnessEnv());
	const KNOWN_TSGO_CANDIDATES = 2;
	let ok = stock.edits.length === 1 && !stock.edits[0].startsWith('error')
		&& tnb.edits.length === KNOWN_TSGO_CANDIDATES && tnb.edits.every(edit => edit === stock.edits[0]);
	console.log(`STOCK ${JSON.stringify(stock.edits)}`);
	console.log(`TNB   ${JSON.stringify(tnb.edits)}`);
	stock.sourced.forEach((want, i) => {
		// Stock has to list each entry, or its row checks nothing.
		if (JSON.parse(want).source && want === tnb.sourced[i]) return;
		ok = false;
		console.log(`SOURCED\n  stock ${want}\n  tnb   ${tnb.sourced[i]}`);
	});
	console.log(`${stock.sourced.length} entries with a source compared`);
	console.log(ok ? 'VERDICT: PASS' : 'VERDICT: FAIL');
	process.exitCode = ok ? 0 : 1;
}
finally {
	fs.rmSync(root, { recursive: true, force: true });
	fs.rmSync(sourcedRoot, { recursive: true, force: true });
}
process.exit(process.exitCode);
