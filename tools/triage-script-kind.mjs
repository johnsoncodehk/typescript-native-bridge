#!/usr/bin/env node
/**
 * What language a file is in: TypeScript with or without JSX, JavaScript, JSON.
 *
 * Stock asks the language service host (`getScriptKind`, an optional method)
 * and takes the file name where the host does not say. The bridge took any
 * file with a snapshot for TypeScript then, for its own tree and, once the
 * file was edited, for the text it sends to Go: a `.tsx` file got syntax errors
 * at its first tag. `.mjs` and `.cjs` were TypeScript always, and an edited
 * `.json` file even if the host called it JSON.
 *
 * One file of each language, from disk and edited, with a host that has no
 * `getScriptKind`, one that answers Unknown and one that answers by the name:
 * the language, the diagnostics, the outline and the exports are stock's.
 * The last host also has a file whose name tells no language, and calls it
 * JavaScript. TypeScript 7 read the text of that one from disk, where it is the
 * same, and took it for TypeScript: no error in it was reported.
 *
 * Usage: node tools/triage-script-kind.mjs
 * Env:   STOCK_TSSERVER_PATH  stock tsserver.js (default /tmp/stock-ts-p3/...)
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const JS = `/** @param {number} n */
exports.f = function (n) { return n.toFixed(); };
exports.g = 1;
/** @type {string} */
let s = 1;
`;
const FILES = {
	'a.ts': `export const v = <string>'x';
export let s: string = 1;
`,
	'j.tsx': `export const v = <p id="1">x</p>;
export function f(a: number) { return <p />; }
`,
	'b.jsx': `export const v = <p id="1">x</p>;
/** @type {string} */
export let s = 1;
`,
	'c.js': JS,
	'd.cjs': JS,
	'e.mjs': `/** @param {number} n */
export function f(n) { return n.toFixed(); }
/** @type {string} */
export let s = 1;
`,
	'f.mts': `export let s: string = 1;
`,
	'g.cts': `export let s: string = 1;
`,
	'h.json': `{ "a": 1, "b": { "c": [1, 2] } }
`,
	'i.box': `/** @type {string} */
export let s = 1;
`,
};

if (process.argv[2] === '--child') {
	const ts = createRequire(import.meta.url)(process.argv[3]);
	const dir = process.argv[4];
	const { options, fileNames } = ts.getParsedCommandLineOfConfigFile(path.join(dir, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
	const hosts = {
		'no getScriptKind': {},
		'Unknown': { getScriptKind: () => ts.ScriptKind.Unknown },
		'by the name': { getScriptKind: f => f.endsWith('.box') ? ts.ScriptKind.JS : ts.getScriptKindFromFileName(f) },
	};
	const outline = item => item.text + (item.childItems?.length ? `(${item.childItems.map(outline).join(' ')})` : '');
	const answers = {};
	for (const [name, more] of Object.entries(hosts)) {
		const edited = new Map();
		const read = f => edited.get(f) ?? ts.sys.readFile(f);
		const service = ts.createLanguageService({
			...ts.sys,
			useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
			getCompilationSettings: () => ({ ...options, allowNonTsExtensions: true }),
			getCurrentDirectory: () => dir,
			getScriptFileNames: () => [...fileNames, path.join(dir, 'i.box')],
			getScriptVersion: f => edited.has(f) ? '1' : '0',
			getScriptSnapshot: f => read(f) === undefined ? undefined : ts.ScriptSnapshot.fromString(read(f)),
			getDefaultLibFileName: ts.getDefaultLibFilePath,
			...more,
		});
		for (const state of ['from disk', 'edited']) {
			for (const f in FILES) {
				const file = path.join(dir, f).replaceAll('\\', '/');
				if (state === 'edited') edited.set(file, FILES[f] + '\n');
				const sf = service.getProgram().getSourceFile(file);
				answers[`${name}, ${state}: ${f}`] = {
					language: ts.ScriptKind[sf.scriptKind],
					jsx: sf.languageVariant === ts.LanguageVariant.JSX,
					errors: [...service.getSyntacticDiagnostics(file), ...service.getSemanticDiagnostics(file)].map(d => d.code).join(' '),
					outline: outline(service.getNavigationTree(file)),
					exports: [...sf.symbol?.exports?.keys() ?? []].join(' '),
				};
			}
		}
	}
	fs.writeFileSync(1, JSON.stringify(answers));
	process.exit(0);
}

const repoRoot = path.resolve(import.meta.dirname, '..');
const stock = path.join(path.dirname(process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js'), 'typescript.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-script-kind-'));
for (const f in FILES) fs.writeFileSync(path.join(dir, f), FILES[f]);
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
	compilerOptions: { strict: true, module: 'nodenext', target: 'es2022', lib: ['es2022'], types: [], jsx: 'preserve', allowJs: true, checkJs: true, resolveJsonModule: true, noEmit: true },
	include: ['*', '*.json'],
}));
const run = lib => {
	const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', lib, dir], { encoding: 'utf8', maxBuffer: 1 << 26 });
	if (r.status !== 0) throw new Error(`${lib}: exit ${r.status}\n${r.stderr}`);
	return JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));
};
const [expected, got] = [run(stock), run(path.join(repoRoot, 'lib', 'typescript.js'))];
fs.rmSync(dir, { recursive: true, force: true });
let failures = 0;
for (const key in expected) {
	for (const what in expected[key]) {
		const [a, b] = [expected[key][what], got[key]?.[what]];
		if (a === b) continue;
		failures++;
		console.log(`DIFF  ${key}: ${what}\n  stock ${a}\n  tnb   ${b}`);
	}
}
console.log(`triage-script-kind: ${Object.keys(expected).length} files, ${failures} differences`);
console.log(failures ? 'VERDICT: FAIL' : 'VERDICT: PASS');
process.exit(failures ? 1 : 0);
