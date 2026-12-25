#!/usr/bin/env node
/**
 * What auto-import completions offer has to follow the files of the project:
 * a file that a changed tsconfig.json adds is offered, one that it leaves out
 * is not. The editor watches the files, and each change is followed by typing.
 *
 * TypeScript 7 marks its list as outdated by single events; it did not see a
 * file that is left out, and forgot an added one at the next update of the
 * program with the same files.
 *
 * Usage: node tools/triage-autoimport-follows-tsconfig.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withTsserver } from './tsserver-harness.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-autoimport-tsconfig-')));
const at = name => path.join(root, name);
const config = at('tsconfig.json'), main = at('src/main.ts');
const writeConfig = include => fs.writeFileSync(config, JSON.stringify({
	compilerOptions: { module: 'esnext', moduleResolution: 'bundler', noEmit: true, types: [] },
	include,
}));

fs.mkdirSync(at('src'));
fs.writeFileSync(main, 'import { used } from "./used";\nused;\nzebra\n');
fs.writeFileSync(at('src/used.ts'), 'export const used = 1;\nexport const zebraUsed = 1;\n');
fs.writeFileSync(at('src/other.ts'), 'export const zebraOther = 1;\n');
writeConfig(['src/main.ts']);

const watchers = new Map();
const failures = [];
try {
	await withTsserver({
		tsserverPath: path.join(repoRoot, 'lib', 'tsserver.js'),
		args: ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents', '--canUseWatchEvents'],
		onEvent: event => {
			if (event.event === 'createFileWatcher') watchers.set(event.body.id, event.body.path);
			else if (event.event === 'closeFileWatcher') watchers.delete(event.body.id);
		},
	}, async ({ send }) => {
		await send('configure', { preferences: { includeCompletionsForModuleExports: true, includeCompletionsWithInsertText: true } });
		await send('updateOpen', { openFiles: [{ file: main, projectRootPath: root }] });

		const offered = async () => {
			const answer = await send('completionInfo', { file: main, line: 3, offset: 6 });
			return (answer.body?.entries ?? []).map(entry => entry.name).filter(name => name.startsWith('zebra')).sort().join(' ');
		};
		const check = async (what, expected) => {
			let actual;
			for (const end = Date.now() + 5_000; Date.now() < end && (actual = await offered()) !== expected;) {
				await new Promise(resolve => setTimeout(resolve, 100));
			}
			console.log(`${actual === expected ? 'ok  ' : 'FAIL'} ${what}: ${actual}${actual === expected ? '' : ` (expected ${expected})`}`);
			if (actual !== expected) failures.push(what);
		};
		const type = insertString => send('updateOpen', {
			changedFiles: [{ fileName: main, textChanges: [{ start: { line: 4, offset: 1 }, end: { line: 4, offset: 1 }, newText: insertString }] }],
		});
		const changeConfig = async include => {
			writeConfig(include);
			const id = [...watchers].find(([, file]) => file === config)?.[0];
			if (id === undefined) throw new Error('tsconfig.json is not watched');
			// This request has no response.
			send('watchChange', { id, created: [], deleted: [], updated: [config] }, 100).catch(() => {});
			// The server updates the project after a pause.
			await new Promise(resolve => setTimeout(resolve, 1_000));
		};

		await check('one file and what it imports', 'zebraUsed');
		await changeConfig(['src']);
		await type('import "./used";\n');
		await check('all files, after an edit', 'zebraOther zebraUsed');
		await changeConfig(['src/main.ts']);
		await check('one file again', 'zebraUsed');
		await type('\n');
		await check('one file, after an edit', 'zebraUsed');
	});
}
finally {
	fs.rmSync(root, { recursive: true, force: true });
}
console.log(failures.length ? 'VERDICT: FAIL' : 'VERDICT: PASS');
process.exit(failures.length ? 1 : 0);
