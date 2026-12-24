#!/usr/bin/env node
/**
 * T5 witness f2hl-defaultkw: `{ default as X }` ImportSpecifier 的 `default`
 * 關鍵字位點 —— stock 經 aliased target 解析讓 highlights/refs/quickinfo 落對
 * scope；bridge 對 propertyName 走 RPC aliased target 後一致。
 *
 * Case: tsc/#5067/main.vue 5:2 (sim-nav highlights missing cluster D): stock has
 * no highlight and no reference there, TNB had the ones of the local name. The
 * local name itself (5:13) has them on both sides, so that a server without any
 * answer fails.
 * Runs TNB vs STOCK; verdict MATCH requires identical results.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveVolarRoot } from './volar-root.mjs';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

const volarRoot = resolveVolarRoot();
const stockPath = process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js';
const tnbPath = path.join(volarRoot, 'node_modules/typescript/lib/tsserver.js');
const pluginProbe = path.join(volarRoot, 'packages/language-server');
const tw = path.join(volarRoot, 'test-workspace');

const harnessArgs = [
	'--disableAutomaticTypingAcquisition',
	'--globalPlugins', '@vue/typescript-plugin',
	'--pluginProbeLocations', pluginProbe,
	'--suppressDiagnosticEvents',
];

const rel = 'tsc/#5067/main.vue';
const file = path.join(tw, rel);

const CASES = [
	{ line: 5, offset: 2, answers: false },
	{ line: 5, offset: 13, answers: true },
];

async function run(tsserverPath, env) {
	return withTsserver({ tsserverPath, args: harnessArgs, env, deadlineMs: 120_000 }, async ({ send }) => {
		await send('configure', { preferences: {} });
		await send('updateOpen', { changedFiles: [], closedFiles: [], openFiles: [{ file, fileContent: fs.readFileSync(file, 'utf8'), projectRootPath: tw }] });
		const out = [];
		for (const { line, offset } of CASES) {
			const hl = await send('documentHighlights', { file, line, offset, filesToSearch: [file] });
			const refs = await send('references', { file, line, offset });
			out.push({
				hl: [...new Set((hl?.body ?? []).flatMap((d) => (d.highlightSpans ?? []).map((s) => `${s.start.line}|${s.start.offset}`)))].sort(),
				refs: (refs?.body?.refs ?? []).map((r) => `${r.file.split('/test-workspace/')[1]}|${r.start.line}|${r.start.offset}`).sort(),
			});
		}
		return out;
	});
}

console.log('=== WITNESS f2hl-defaultkw ({ default as X } keyword site) ===');
const tnb = await run(tnbPath, tnbHarnessEnv());
const stock = await run(stockPath, process.env);
let fails = 0;
for (const [i, c] of CASES.entries()) {
	for (const k of ['hl', 'refs']) {
		const match = JSON.stringify(tnb[i][k]) === JSON.stringify(stock[i][k]) && stock[i][k].length > 0 === c.answers;
		if (!match) fails++;
		console.log(`-- ${k}@${c.line}:${c.offset} verdict=${match ? 'MATCH' : 'DIFF'}\n   TNB   ${JSON.stringify(tnb[i][k])}\n   STOCK ${JSON.stringify(stock[i][k])}`);
	}
}
console.log(fails === 0 ? 'VERDICT: PASS' : `VERDICT: FAIL (${fails}/4)`);
process.exit(fails === 0 ? 0 : 1);
