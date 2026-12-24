#!/usr/bin/env node
/**
 * Hover just behind the `]` of `close: []`, after `(` was typed there and
 * deleted again: stock has "No content available.", TNB once answered with an
 * empty hover. The same without the edits, and in a plain `.ts` file. The hover
 * on the name before it has a text on both sides, also after the edits.
 *
 * Usage: node tools/triage-qi-delete-min.mjs
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveVolarRoot } from './volar-root.mjs';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

const volarRoot = resolveVolarRoot();
const stockPath = process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js';
const tnbPath = path.join(volarRoot, 'node_modules/typescript/lib/tsserver.js');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-qi-del-'));
process.on('exit', () => fs.rmSync(tmpDir, { recursive: true, force: true }));
fs.writeFileSync(path.join(tmpDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true }, include: ['*.ts'] }));

const vueFile = path.join(volarRoot, 'test-workspace/component-meta/#5546/main.vue');
const tsFile = path.join(tmpDir, 'repro.ts');
const texts = {
	[vueFile]: fs.readFileSync(vueFile, 'utf8'),
	[tsFile]: 'type Emits = {\n\tclose: []\n}\n',
};

const typeAndDelete = (line) => [
	{ start: { line, offset: 11 }, end: { line, offset: 11 }, newText: '(' },
	{ start: { line, offset: 11 }, end: { line, offset: 12 }, newText: '' },
];
const newLine = { start: { line: 5, offset: 1 }, end: { line: 5, offset: 1 }, newText: 'const _tmp1 = 1;\n' };
const CASES = [
	{ tag: 'vue, a line inserted above', file: vueFile, edits: [newLine, ...typeAndDelete(9)], line: 9 },
	{ tag: 'vue, no edit', file: vueFile, edits: [], line: 8 },
	{ tag: 'vue, only typed and deleted', file: vueFile, edits: typeAndDelete(8), line: 8 },
	{ tag: 'ts, no edit', file: tsFile, edits: [], line: 2 },
	{ tag: 'ts, typed and deleted', file: tsFile, edits: typeAndDelete(2), line: 2 },
];

async function run(tsserverPath, env, { file, edits, line }) {
	return withTsserver({
		tsserverPath,
		env,
		args: [
			'--disableAutomaticTypingAcquisition',
			'--globalPlugins', '@vue/typescript-plugin',
			'--pluginProbeLocations', path.join(volarRoot, 'packages/language-server'),
			'--suppressDiagnosticEvents',
		],
	}, async ({ send }) => {
		await send('configure', { preferences: {} });
		await send('updateOpen', { openFiles: [{ file, fileContent: texts[file], projectRootPath: file === vueFile ? path.join(volarRoot, 'test-workspace') : tmpDir }] });
		for (const edit of edits) await send('updateOpen', { changedFiles: [{ fileName: file, textChanges: [edit] }] });
		// The message of a failed request counts: an error is no "No content available."
		const hover = async (offset) => { const r = await send('quickinfo', { file, line, offset }); return r.success ? r.body.displayString : `<${r.message}>`; };
		return { name: await hover(2), behind: await hover(11) };
	});
}

let failed = 0;
for (const c of CASES) {
	const stock = await run(stockPath, process.env, c);
	const tnb = await run(tnbPath, tnbHarnessEnv(), c);
	const ok = stock.name.includes('close: []') && stock.behind === '<No content available.>' && JSON.stringify(tnb) === JSON.stringify(stock);
	if (!ok) failed++;
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${c.tag}\n   stock ${JSON.stringify(stock)}\n   tnb   ${JSON.stringify(tnb)}`);
}
console.log(`VERDICT: ${failed ? `FAIL (${failed}/${CASES.length})` : 'PASS'}`);
process.exit(failed ? 1 : 0);
