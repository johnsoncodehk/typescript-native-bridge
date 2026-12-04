#!/usr/bin/env node
/**
 * Witness: a light-stub SourceFile must not answer through a closed project.
 *
 * Light stubs (the metadata SourceFiles getSourceFiles() serves) delegate AST
 * reads (statements, imports, …) to their config's live materializer. Keyed by
 * file path alone, the stub of a file two projects share belonged to whichever
 * project asked first; once tsserver closed that project (none of its files
 * open any more), the other project's next auto-import walk read the stub's
 * statements through the closed project's host and threw
 * ("Cannot read properties of undefined (reading 'readFile')"), so
 * getCodeFixes failed. Volar's language-server suite hit it as "Add import
 * quick fix for undefined variable in template" once stubs were re-created
 * after edits (the stub of a changed file goes to whichever project rebuilds
 * first).
 *
 * Steps, stock-gated: projects a/ and b/ both include shared/s.ts. b/ opens
 * first and runs the add-import fix (its walk creates s.ts's stub), a/ opens,
 * b/'s file closes and opening an unrelated file makes tsserver close project
 * b/. After the 5s idle eviction of scan-materialized ASTs (the materialized
 * AST would otherwise hide the closed host), a/ asks the add-import fix for
 * `foo` from s.ts.
 *
 * Usage: node tools/triage-light-stub-closed-project.mjs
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

// One fixture per engine: projects are keyed by config path.
function makeFixture(tag) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `tnb-stub-closed-${tag}-`)));
	const write = (rel, text) => {
		fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
		fs.writeFileSync(path.join(root, rel), text);
	};
	const config = JSON.stringify({ compilerOptions: { strict: true, types: [], noEmit: true }, include: ['*.ts', '../shared/*.ts'] });
	write('a/tsconfig.json', config);
	write('b/tsconfig.json', config);
	write('a/a.ts', 'export const x = 1;\nfoo();\n');
	write('b/b.ts', 'export const y = 1;\nbar();\n');
	write('shared/s.ts', 'export function foo() {}\nexport function bar() {}\n');
	return root;
}

async function run(tsserverPath, env, tag) {
	const root = makeFixture(tag);
	const a = path.join(root, 'a/a.ts');
	const b = path.join(root, 'b/b.ts');
	const open = file => ({ file, fileContent: fs.readFileSync(file, 'utf8') });
	return withTsserver({
		tsserverPath,
		args: ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'],
		env,
		volarRoot,
		deadlineMs: 120_000,
	}, async ({ send }) => {
		const fixes = async file => {
			const res = await send('getCodeFixes', { file, startLine: 2, startOffset: 1, endLine: 2, endOffset: 4, errorCodes: [2304] });
			return res.success
				? (res.body ?? []).map(fix => fix.description).sort()
				: `threw: ${String(res.message).split('\n')[1] ?? res.message}`;
		};
		await send('updateOpen', { changedFiles: [], closedFiles: [], openFiles: [open(b)] });
		const bFixes = await fixes(b);
		await send('updateOpen', { changedFiles: [], closedFiles: [], openFiles: [open(a)] });
		await send('semanticDiagnosticsSync', { file: a });
		await send('updateOpen', { changedFiles: [], closedFiles: [b], openFiles: [] });
		const loose = path.join(root, 'loose.ts');
		await send('updateOpen', { changedFiles: [], closedFiles: [], openFiles: [{ file: loose, fileContent: 'export {};\n' }] });
		await new Promise(resolve => setTimeout(resolve, 6500));
		const aFixes = await fixes(a);
		return { bFixes, aFixes };
	});
}

console.log('=== WITNESS light-stub-closed-project (add-import after the stub\'s project closed) ===');
const tnb = await run(tnbPath, tnbHarnessEnv(), 'tnb');
const stock = await run(stockPath, process.env, 'stock');
const expectedA = ['Add import from "../shared/s"', "Add missing function declaration 'foo'"];
let ok = true;
if (JSON.stringify(stock.aFixes) !== JSON.stringify(expectedA)) {
	console.log(`stock control diverged: ${JSON.stringify(stock.aFixes)} (expected ${JSON.stringify(expectedA)})`);
	ok = false;
}
if (JSON.stringify(tnb) !== JSON.stringify(stock)) {
	console.log(`TNB   ${JSON.stringify(tnb)}`);
	console.log(`STOCK ${JSON.stringify(stock)}`);
	ok = false;
}
console.log(ok ? 'VERDICT: PASS' : 'VERDICT: FAIL');
process.exit(ok ? 0 : 1);
