#!/usr/bin/env node
/**
 * Two configured projects a/ and b/ include the same shared/s.ts. With both
 * projects open, s.ts is opened with unsaved text that adds `bar`. tsserver
 * updates project a first (s.ts's default project), so a's program sync
 * carries the overlay to the shared tsgo session, and Go's snapshot rebuilds
 * both programs. Project b's own sync then has nothing to push (the overlay
 * mirror is per process) and was skipped as a no-op, so b kept the program of
 * the snapshot before the overlay: `import { bar }` in b/c.ts reported
 * TS2305, the quick fix for `bar` in b/b.ts lacked the import, and auto-import
 * completion offered no `bar`. Fixed by re-syncing a config whose content
 * epoch moved since its last send (syncSnapshot in tsgoChecker.ts). On
 * TypeScript 7.1, Go marks b dirty instead of rebuilding it, and a dirty
 * project is not in the snapshot's change report: its epoch moves on `dirty`.
 *
 * Expected values are stock 6.0.3's (measured with the same sequence).
 *
 * The last part is about which of two projects an open file is in when only
 * imports bring it into both: the one that has another open file. A project
 * without one was kept for as long as it had the shared file.
 *
 * Usage: node tools/triage-shared-file-other-project.mjs
 * Exit: 0 = PASS.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const tsserverPath = path.join(repoRoot, 'lib', 'tsserver.js');
const stockPath = process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js';

let bad = 0;
const check = (label, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) bad++;
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${JSON.stringify(actual)}${ok ? '' : ` (expected ${JSON.stringify(expected)})`}`);
};

// Two sessions: b/c.ts's `import { bar }` makes b's stale program visible in
// diagnostics, but its presence also lets the quick fix in b/b.ts offer the
// import, so the quick fix is checked in a project without c.ts.
for (const withImporter of [false, true]) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-shared-two-projects-')));
	const write = (rel, text) => {
		fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
		fs.writeFileSync(path.join(root, rel), text);
	};
	const config = JSON.stringify({ compilerOptions: { strict: true, types: [] }, include: ['*.ts', '../shared/*.ts'] });
	write('a/tsconfig.json', config);
	write('b/tsconfig.json', config);
	write('a/a.ts', 'export const x = 1;\nfoo();\n');
	write('b/b.ts', 'export const y = 1;\nbar();\n');
	if (withImporter) write('b/c.ts', "import { bar } from '../shared/s';\nbar;\n");
	write('shared/s.ts', 'export function foo() {}\n');
	const A = path.join(root, 'a/a.ts');
	const B = path.join(root, 'b/b.ts');
	const C = path.join(root, 'b/c.ts');
	const S = path.join(root, 'shared/s.ts');
	try {
		await withTsserver({
			tsserverPath,
			args: ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'],
			env: tnbHarnessEnv(),
		}, async ({ send }) => {
			await send('configure', { preferences: { includeCompletionsForModuleExports: true } });
			await send('updateOpen', { openFiles: [{ file: A, fileContent: fs.readFileSync(A, 'utf8') }] });
			await send('updateOpen', { openFiles: [{ file: B, fileContent: fs.readFileSync(B, 'utf8') }] });
			await send('semanticDiagnosticsSync', { file: B });
			await send('updateOpen', { openFiles: [{ file: S, fileContent: 'export function foo() {}\nexport function bar() {}\n' }] });

			if (withImporter) {
				const diag = await send('semanticDiagnosticsSync', { file: C });
				check('b/c.ts diagnostics', (diag.body ?? []).map(d => d.text), []);
				return;
			}
			const fixes = await send('getCodeFixes', { file: B, startLine: 2, startOffset: 1, endLine: 2, endOffset: 4, errorCodes: [2304] });
			check('b/b.ts quick fixes for bar', (fixes.body ?? []).map(f => f.description), ['Add import from "../shared/s"', "Add missing function declaration 'bar'"]);
			const completion = await send('completionInfo', { file: B, line: 2, offset: 4, includeExternalModuleExports: true });
			check('b/b.ts auto-import sources for bar', (completion.body?.entries ?? []).filter(e => e.name === 'bar').map(e => e.source), ['../shared/s']);
		});
	}
	finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

// No tsconfig.json lists s.ts, and both projects import it. b alone is strict, so
// the error says which one it is in.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-shared-imported-')));
try {
	const files = {
		'a/tsconfig.json': '{ "compilerOptions": { "strict": false, "types": [] } }',
		'b/tsconfig.json': '{ "compilerOptions": { "strict": true, "types": [] } }',
		'a/main.ts': "import { s } from '../shared/s';\ns;\n",
		'b/main.ts': "import { s } from '../shared/s';\ns;\n",
		'b/other.ts': 'export {};\n',
		'shared/s.ts': 'export const s: string = null;\n',
	};
	for (const [file, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.writeFileSync(path.join(root, file), text);
	}
	for (const [name, server] of [['stock', stockPath], ['TNB', tsserverPath]]) {
		await withTsserver({ tsserverPath: server, args: ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'], env: tnbHarnessEnv() }, async ({ send }) => {
			const open = file => send('updateOpen', { openFiles: [{ file: path.join(root, file), fileContent: files[file], projectRootPath: root }] });
			const close = file => send('updateOpen', { closedFiles: [path.join(root, file)] });
			const errors = async () => {
				const response = await send('semanticDiagnosticsSync', { file: path.join(root, 'shared/s.ts') });
				return response.success ? response.body.map(d => d.code) : response.message;
			};
			await open('a/main.ts');
			await open('shared/s.ts');
			await close('a/main.ts');
			await open('b/other.ts');
			check(`${name}: s.ts opened with a, then only b has other open files`, await errors(), [2322]);
			await close('shared/s.ts');
			await open('shared/s.ts');
			check(`${name}: s.ts opened again`, await errors(), [2322]);
		});
	}
}
finally {
	fs.rmSync(root, { recursive: true, force: true });
}
console.log(bad ? `FAIL ${bad} check(s)` : 'PASS');
process.exit(bad ? 1 : 0);
