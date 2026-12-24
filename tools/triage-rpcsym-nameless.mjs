#!/usr/bin/env node
/**
 * Audit the resolveRpcSymbol / tsgoSymbolForHostDeclaration reverse-mapping
 * class of bugs: host symbols whose declarations have NO name node
 * (ExportAssignment was one instance — fixed). Hover each witness site in
 * TNB and stock and diff the quickinfo display.
 *
 * Every site answers stock's text, or, where the row says so, the text
 * TypeScript 7 has there (`tsc --lsp`, measured on 7.1.2).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveVolarRoot } from './volar-root.mjs';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

const volarRoot = resolveVolarRoot();
const tnbPath = path.join(volarRoot, 'node_modules/typescript/lib/tsserver.js');
const stockPath = process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js';

const dir = '/tmp/tnb-nameless-fixture';
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
const write = (name, text) => fs.writeFileSync(path.join(dir, name), text);

write('tsconfig.json', JSON.stringify({ compilerOptions: { strict: true, module: 'esnext', target: 'esnext' } }, null, 2));
write('anonclass.ts', `export default class {\n\tm(): number { return 1; }\n}\n`);
write('anonfunc.ts', `export default function () {\n\treturn { tag: "anonfunc" };\n}\n`);
write('ctor.ts', `export class Widget {\n\tconstructor(size: number) {}\n}\nnew Widget(1);\n`);
write('computed.ts', `const key = "kk" as const;\nexport const obj = { [key]: 123 };\nobj.kk;\n`);
write('objlit.ts', `const box = { width: 1, height: 2 };\nbox.width;\n`);
write('callsig.ts', `interface Callable {\n\t(x: string): number;\n\tnew (y: number): Date;\n\t[idx: string]: unknown;\n}\ndeclare const c: Callable;\nc("a");\n`);
write('importer.ts', `import AnonClass from "./anonclass";\nimport anonFunc from "./anonfunc";\nnew AnonClass().m();\nanonFunc();\n`);

// line/offset are 1-based tsserver coordinates.
// Ledger(ts7-hover-text): `ts7` is the text of the hover there.
const SITES = [
	{ file: 'anonclass.ts', line: 1, offset: 8, label: 'default-kw of `export default class {}`' },
	{ file: 'anonclass.ts', line: 1, offset: 16, label: 'class-kw of anonymous default class' },
	{ file: 'anonfunc.ts', line: 1, offset: 8, label: 'default-kw of `export default function () {}`' },
	{ file: 'anonfunc.ts', line: 1, offset: 16, label: 'function-kw of anonymous default function' },
	{ file: 'ctor.ts', line: 2, offset: 2, label: 'constructor keyword' },
	{ file: 'ctor.ts', line: 4, offset: 5, label: 'new Widget(1) call site' },
	{ file: 'computed.ts', line: 2, offset: 23, label: 'computed member name [key]' },
	{ file: 'computed.ts', line: 3, offset: 5, label: 'obj.kk access' },
	{ file: 'objlit.ts', line: 2, offset: 5, label: 'box.width access' },
	{ file: 'callsig.ts', line: 7, offset: 1, label: 'call of call-signature interface', ts7: 'const c: (x: string) => number' },
	{ file: 'importer.ts', line: 1, offset: 8, label: 'import AnonClass (default import of anon class)', ts7: '(alias) class default' },
	{ file: 'importer.ts', line: 2, offset: 8, label: 'import anonFunc (default import of anon func)', ts7: '(alias) function default(): { tag: string; }' },
	{ file: 'importer.ts', line: 3, offset: 5, label: 'new AnonClass() usage', ts7: '(alias) constructor default(): AnonClass' },
	{ file: 'importer.ts', line: 4, offset: 1, label: 'anonFunc() usage', ts7: '(alias) function default(): { tag: string; }' },
];

const harnessArgs = ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'];

async function run(label, serverPath, env) {
	const out = new Map();
	await withTsserver({ tsserverPath: serverPath, args: harnessArgs, env, deadlineMs: 180_000 }, async ({ send }) => {
		await send('configure', { preferences: {} });
		for (const site of SITES) {
			const file = path.join(dir, site.file);
			await send('updateOpen', { changedFiles: [], closedFiles: [], openFiles: [{ file, fileContent: fs.readFileSync(file, 'utf8'), projectRootPath: dir }] });
			let disp = '<fail>';
			try {
				const r = await send('quickinfo', { file, line: site.line, offset: site.offset }, 30_000);
				disp = r?.success ? String(r.body?.displayString ?? '').replace(/\s+/g, ' ') : `<unsuccessful:${r?.message ?? ''}>`;
			} catch (e) {
				disp = `<throw:${String(e?.message ?? e).slice(0, 60)}>`;
			}
			out.set(site.label, disp);
			await send('updateOpen', { changedFiles: [], closedFiles: [file], openFiles: [] });
		}
	});
	return out;
}

const stock = await run('STOCK', stockPath, process.env);
const tnb = await run('TNB', tnbPath, tnbHarnessEnv());

let bad = 0;
for (const { label, ts7 } of SITES) {
	const answer = tnb.get(label);
	const stocks = stock.get(label);
	const ok = !stocks.startsWith('<') && answer === (ts7 ?? stocks) && ts7 !== stocks;
	if (!ok) bad++;
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}\n   tnb   ${answer.slice(0, 200)}\n   stock ${stocks.slice(0, 200)}${ts7 ? `\n   TypeScript 7 ${ts7}` : ''}`);
}
console.log(`\nsites=${SITES.length} bad=${bad}`);
process.exit(bad === 0 ? 0 : 1);
