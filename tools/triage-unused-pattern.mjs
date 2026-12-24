#!/usr/bin/env node
/**
 * Witness: the whole output of `tsc -p` and `tsc -b` on unused bindings, compared with
 * stock. TypeScript 7 reports the only name of a pattern (`const { x } = y`) at the name,
 * stock at the whole pattern, and the bridge widens the span
 * (rollUpUnusedBindingPatternDiagnostic). The command's nodes have none of the methods that
 * the services add to a node (`getStart`, `getEnd`), so it once ended with a TypeError where
 * the editor was right. The editor's answer is a row of triage-editor-requests.mjs.
 *
 * Usage: STOCK_TSSERVER_PATH=... node tools/triage-unused-pattern.mjs
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const stockPath = process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js';
const project = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-unused-pattern-'));
fs.writeFileSync(path.join(project, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, noUnusedLocals: true, target: 'es2022', module: 'esnext', lib: ['es5'], types: [] }, include: ['*.ts'] }));
fs.writeFileSync(path.join(project, 'patterns.ts'), `export function f(x: { one: number; list: [number] }) {
	const { one } = x;
	const /* before */ { one: renamed } = x;
	const { one: first, list } = x;
	const [element] = x.list;
	const { one: a } = x, { one: b } = x;
}
`);
const output = (tsserverPath, args) => {
	const { stdout, status } = spawnSync(process.execPath, [path.join(path.dirname(tsserverPath), 'tsc.js'), ...args, '--pretty', 'false'], { cwd: project, encoding: 'utf8' });
	return { status, lines: stdout.split('\n').filter(line => line && !line.includes('TNB ACTIVE')) };
};
let commands = true;
for (const args of [['-p', '.'], ['-b', '.']]) {
	const [ours, theirs] = [output(path.join(import.meta.dirname, '../lib/tsserver.js'), args), output(stockPath, args)];
	const same = JSON.stringify(ours) === JSON.stringify(theirs) && theirs.lines.length === 5;
	commands &&= same;
	console.log(`-- tsc ${args.join(' ')} verdict=${same ? 'MATCH' : 'DIFF'}`);
	if (!same) console.log(`   TNB   ${JSON.stringify(ours, null, 1)}\n   STOCK ${JSON.stringify(theirs, null, 1)}`);
}
fs.rmSync(project, { recursive: true, force: true });
console.log(commands ? 'VERDICT: PASS' : 'VERDICT: FAIL');
process.exit(commands ? 0 : 1);
