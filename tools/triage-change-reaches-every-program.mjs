#!/usr/bin/env node
/**
 * A change on disk reaches every project that has the file, not only the one
 * that syncs first. Project b does not have a/src/late.ts, but its sync took
 * the event along, and Go has the new text from then on. Project a had nothing
 * left to send and kept its old SourceFile: the auto-import of a default
 * export was called `default` instead of its own name, because the text of the
 * declaration in Go was not the one of that file.
 *
 * Usage: node tools/triage-change-reaches-every-program.mjs
 * Exit: 0 = PASS.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

const tsserverPath = process.env.TNB_TSSERVER ?? path.resolve(import.meta.dirname, '../lib/tsserver.js');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-every-program-')));
const at = name => path.join(root, name);
const write = (name, text) => {
	fs.mkdirSync(path.dirname(at(name)), { recursive: true });
	fs.writeFileSync(at(name), text);
};
const config = more => JSON.stringify({ compilerOptions: { composite: true, outDir: 'out', rootDir: '..', strict: true, types: [], lib: ['es2020'], module: 'esnext', moduleResolution: 'bundler' }, include: ['src', '../shared'], ...more });

let bad = 0;
const check = (label, actual, expected) => {
	const ok = actual === expected;
	if (!ok) bad++;
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${actual}${ok ? '' : ` (expected ${expected})`}`);
};

try {
	for (const [file, text] of Object.entries({
		'a/tsconfig.json': config(),
		'a/src/main.ts': 'import { v } from "../../shared/s";\nexport const r = v;\nlazy;\n',
		'a/src/late.ts': 'export const lazyOne = 1;\n',
		'b/tsconfig.json': config({ references: [{ path: '../a' }] }),
		'b/src/main.ts': 'import { v } from "../../shared/s";\nexport const r = v;\n',
		'shared/s.ts': 'export const v = 1;\n',
	})) write(file, text);
	const watchers = new Map();
	const onEvent = ({ event, body }) => {
		if (event === 'createFileWatcher' || event === 'createDirectoryWatcher') watchers.set(body.id, body);
		else if (event === 'closeFileWatcher') watchers.delete(body.id);
	};
	await withTsserver({ tsserverPath, args: ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents', '--canUseWatchEvents'], env: tnbHarnessEnv(), onEvent }, async ({ send }) => {
		const change = async (file, text) => {
			write(file, text);
			const events = [...watchers.values()].filter(w => !w.ignoreUpdate && (w.recursive === undefined ? w.path === at(file) : at(file).startsWith(`${w.path}/`))).map(w => ({ id: w.id, updated: [at(file)] }));
			send('watchChange', events).catch(() => {});
			await ask();
		};
		// What an editor asks after a change, in the order in which the files were opened.
		const ask = async () => {
			for (const project of ['b', 'a']) {
				const file = at(`${project}/src/main.ts`);
				await send('semanticDiagnosticsSync', { file });
				await send('quickinfo', { file, line: 2, offset: 14 });
			}
			const [entry] = await autoImports();
			return (await send('completionEntryDetails', { ...place, entryNames: [{ name: entry.name, source: entry.source, data: entry.data }] })).body?.[0]?.name;
		};
		const place = { file: at('a/src/main.ts'), line: 3, offset: 5 };
		const autoImports = async () => (await send('completionInfo', { ...place, includeExternalModuleExports: true })).body.entries.filter(e => e.name.startsWith('lazy'));
		await send('configure', { preferences: { includeCompletionsForModuleExports: true } });
		for (const project of ['b', 'a']) await send('updateOpen', { openFiles: [{ file: at(`${project}/src/main.ts`), fileContent: fs.readFileSync(at(`${project}/src/main.ts`), 'utf8') }] });
		await ask();
		await change('shared/s.ts', 'export const v = 2;\n');
		await change('a/src/late.ts', 'export const lazyTwo = 1;\nexport default function lazyDefault() {}\n');
		const entries = await autoImports(), entry = entries.find(e => e.name === 'lazyDefault');
		check('the auto-imports', entries.map(e => e.name).sort().join(), 'lazyDefault,lazyTwo');
		const details = entry && await send('completionEntryDetails', { ...place, entryNames: [{ name: entry.name, source: entry.source, data: entry.data }] });
		check('the name of the default export', details?.body?.[0]?.name, 'lazyDefault');
	});
}
finally {
	fs.rmSync(root, { recursive: true, force: true });
}
console.log(bad ? `change-reaches-every-program: FAIL (${bad})` : 'change-reaches-every-program: PASS');
process.exit(bad ? 1 : 0);
