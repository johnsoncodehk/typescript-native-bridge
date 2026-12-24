#!/usr/bin/env node
// Triage: references/rename/documentHighlights on an imported re-exported class
// (b.tsx `new GenericClass(...)` → a.ts `export { GenericClass }`) — TNB vs stock.
// Regression witness for the getReferencesAtExportSpecifier Debug.checkDefined crash.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const tnbPath = path.join(repoRoot, 'lib', 'tsserver.js');
const stockPath = process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js';

const aPath = '/tmp/tnb-sweep-fixtures/a.ts';
const bPath = '/tmp/tnb-sweep-fixtures/b.tsx';
const loc = { file: bPath, line: 20, offset: 18 };
// What each answer consists of: the places, without order.
const places = (locs, file) => (locs ?? []).map(l => `${path.basename(file ?? l.file)}:${l.start.line}:${l.start.offset}`);
const answers = {
	implementation: body => places(body),
	references: body => places(body.refs),
	rename: body => body.locs.flatMap(f => places(f.locs, f.file)),
	documentHighlights: body => body.flatMap(f => places(f.highlightSpans, f.file)),
};

async function run(label, tsserverPath, env) {
	return withTsserver({ tsserverPath, args: ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'], env }, async ({ send }) => {
		await send('updateOpen', {
			changedFiles: [], closedFiles: [],
			openFiles: [
				{ file: aPath, fileContent: fs.readFileSync(aPath, 'utf8'), projectRootPath: '/tmp/tnb-sweep-fixtures' },
				{ file: bPath, fileContent: fs.readFileSync(bPath, 'utf8'), projectRootPath: '/tmp/tnb-sweep-fixtures' },
			],
		});
		const out = {};
		for (const cmd of Object.keys(answers)) {
			const args = cmd === 'rename' ? { ...loc, findInStrings: false, findInComments: false }
				: cmd === 'documentHighlights' ? { ...loc, filesToSearch: [aPath, bPath] }
				: loc;
			let r;
			try { r = await send(cmd, args, 30_000); } catch (e) { r = { success: false, message: String(e?.message ?? e) }; }
			out[cmd] = r.success ? answers[cmd](r.body).sort().join(' ') : String(r.message).split('\n')[0];
			console.log(`[${label}] ${cmd}: success=${r.success} ${out[cmd]}`);
		}
		return out;
	});
}

const tnb = await run('TNB', tnbPath, tnbHarnessEnv());
const stock = await run('STOCK', stockPath, process.env);
// Stock answers each with places; without any the comparison is of two nothings.
const parity = Object.keys(answers).every(c => tnb[c] === stock[c] && /^\S+:\d+:\d+/.test(stock[c]));
console.log(`\nverdict: ${parity ? 'PARITY' : 'DIFF'}`);
process.exit(parity ? 0 : 1);
