#!/usr/bin/env node
/**
 * Witness: moving code to a file that does not exist yet makes the edits stock
 * makes. The imports of the new file were asked for by a name that the checker's
 * program does not have, so the refactoring threw `source file not found` as soon
 * as the moved code used an import.
 *
 * Which specifier an import gets depends on the module format of the new file:
 * the package here has one entry for `import` and one for `require`, and the
 * targets are ES modules and CommonJS by extension and by package.json.
 *
 * Usage: STOCK_TSSERVER_PATH=... node tools/triage-move-to-new-file.mjs
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const FILES = {
	'package.json': '{ "type": "module", "dependencies": { "dual": "1.0.0" } }',
	'commonjs/package.json': '{ "type": "commonjs" }',
	'node_modules/dual/package.json': '{ "name": "dual", "version": "1.0.0", "exports": { "./esm": { "import": "./m.d.mts" }, "./cjs": { "require": "./c.d.cts" } } }',
	'node_modules/dual/m.d.mts': 'export declare const forImport: number;\n',
	'node_modules/dual/c.d.cts': 'export declare const forRequire: number;\n',
	'make.ts': 'export function make(a: number) { return a; }\n',
	'main.ts': `import { forImport } from 'dual/esm';
import { make } from './make.js';
export const moved = make(forImport);
export const stays = moved;
`,
	'main.cts': `import { forRequire } from 'dual/cjs';
export const moved = [forRequire];
export const stays = moved;
`,
	'user.ts': `import { moved } from './main.js';
moved;
`,
	'all.ts': `import * as all from './main.js';
all.moved;
`,
	'all.cts': `import all = require('./main.cjs');
all.moved;
`,
};
const SETUPS = {
	nodenext: { module: 'nodenext' },
	bundler: { module: 'esnext', moduleResolution: 'bundler' },
};
// undefined: "Move to a new file", which names the file itself.
const TARGETS = [undefined, 'new.ts', 'new.cts', 'new.mts', 'sub/new.ts', 'commonjs/new.ts'];

if (process.argv[2] === '--child') child(process.argv[3], process.argv[4]);
else main();

function child(tsPath, dir) {
	const ts = createRequire(import.meta.url)(tsPath);
	const result = {};
	for (const setup of Object.keys(SETUPS)) {
		const config = ts.getParsedCommandLineOfConfigFile(path.join(dir, `tsconfig.${setup}.json`), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} });
		const service = ts.createLanguageService({
			...ts.sys,
			useCaseSensitiveFileNames: () => true,
			getCurrentDirectory: () => dir,
			getCompilationSettings: () => config.options,
			getScriptFileNames: () => config.fileNames,
			getScriptVersion: () => '1',
			getScriptSnapshot: f => ts.sys.fileExists(f) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(f)) : undefined,
			getDefaultLibFileName: ts.getDefaultLibFilePath,
		});
		for (const from of ['main.ts', 'main.cts']) {
			const file = path.join(dir, from);
			const statement = service.getProgram().getSourceFile(file).statements.find(ts.isVariableStatement);
			const range = { pos: statement.getStart(), end: statement.end };
			for (const target of TARGETS) {
				let value;
				try {
					const name = target ? 'Move to file' : 'Move to a new file';
					const edits = service.getEditsForRefactor(file, ts.getDefaultFormatCodeSettings('\n'), range, name, name, { allowTextChangesInNewFiles: true }, target && { targetFile: path.join(dir, target) });
					value = edits.edits.map(e => `${path.relative(dir, e.fileName)}: ${e.textChanges.map(t => `${t.span.start}+${t.span.length} ${JSON.stringify(t.newText)}`).join(', ')}`).join('\n        ');
				}
				catch (e) {
					value = `throws ${e.message.split('\n')[0]}`;
				}
				result[`${setup}: ${from} to ${target ?? 'a new file'}`] = value.replaceAll(dir, '<dir>');
			}
		}
	}
	fs.writeFileSync(1, JSON.stringify(result));
	process.exit(0);
}

function main() {
	const stockTsserver = process.env.STOCK_TSSERVER_PATH;
	if (!stockTsserver) throw new Error('STOCK_TSSERVER_PATH is required');
	const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-move-to-new-file-')));
	const ask = tsPath => {
		const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', tsPath, dir], { encoding: 'utf8' });
		if (run.status !== 0) throw new Error(`${tsPath}: exit ${run.status}\n${run.stderr}`);
		return JSON.parse(run.stdout);
	};
	let stock, tnb;
	try {
		for (const [f, text] of Object.entries(FILES)) {
			fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
			fs.writeFileSync(path.join(dir, f), text);
		}
		for (const [setup, options] of Object.entries(SETUPS)) {
			fs.writeFileSync(path.join(dir, `tsconfig.${setup}.json`), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: 'es2022', lib: ['es2015'], types: [], ...options }, include: ['*.ts', '*.cts'] }));
		}
		stock = ask(path.join(path.dirname(stockTsserver), 'typescript.js'));
		tnb = ask(path.join(repoRoot, 'lib', 'typescript.js'));
	}
	finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
	let failures = 0;
	for (const key of Object.keys(stock)) {
		if (stock[key] === tnb[key]) continue;
		failures++;
		console.log(`DIFF  ${key}\n  stock ${stock[key]}\n  tnb   ${tnb[key]}`);
	}
	console.log(`triage-move-to-new-file: ${Object.keys(stock).length} moves, ${failures} failures`);
	console.log(failures ? 'VERDICT: FAIL' : 'VERDICT: PASS');
	process.exit(failures ? 1 : 0);
}
