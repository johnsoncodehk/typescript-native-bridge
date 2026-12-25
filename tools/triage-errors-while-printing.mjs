#!/usr/bin/env node
/**
 * A file has at least every error that TypeScript 7 finds when a new checker checks it, whatever was
 * checked before (Ledger(tsgo-errors-while-printing)).
 *
 * The message of an error prints a type, and that can check an expression for the first time. When the
 * message of the error found there prints a type that leads to a third error, TypeScript 7 drops the
 * third one, and does not find it again: the type is cached. a.ts does that to line 7 of b.ts:
 * `tsc --singleThreaded` of 7.1.2 misses that error, and so did `tsc --incremental` and every program that
 * asks for one file after the other.
 *
 * A missing property is reported when the check of the file is done. One that is found while such an
 * error is reported is dropped, too: d.ts does that to line 3 of e.ts. In vscode that was
 * `this._register(…)` in the initializer of a property.
 *
 * c.ts does it to its own line 9. TypeScript 6 reports that error, `tsc` of 7.1.2 does not, and we do as
 * 7.1.2. When c.ts fails here with a fourth error, TypeScript 7 reports it now: add it to `want`, and look
 * whether the row in docs/changes-to-typescript-7.md can go.
 *
 * Usage: node tools/triage-errors-while-printing.mjs
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const lib = process.env.TNB_LIB ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../lib');
const ts = createRequire(import.meta.url)(path.join(lib, 'typescript.js'));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-errors-while-printing-')));
const files = {
	'a.ts': `import { t0 } from './b';
export const n: number = t0;
`,
	'b.ts': `import './a';
declare function num(x: number): number;
export class C {
	p = this.missing(1);
}
export const t2 = { f: () => new C().p };
export const t1 = { g: () => num(t2) };
export const t0 = { h: () => num(t1) };
`,
	'c.ts': `declare function num(x: number): number;
export class Early {
	run() { return num(t0); }
}
export class C {
	p = this.missing(1);
}
export const t2 = { f: () => new C().p };
export const t1 = { g: () => num(t2) };
export const t0 = { h: () => num(t1) };
`,
	'd.ts': `import { o } from './e';
o.nope;
`,
	'e.ts': `import './d';
export class C {
	p = this.missing(1);
}
export const o = { f: () => new C().p };
`,
	'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: 'es2022', module: 'esnext', moduleResolution: 'bundler', lib: ['es2022'], types: [] }, files: ['b.ts', 'c.ts', 'e.ts'] }),
};
for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name), text);
const want = ['a.ts:2 TS2322', 'b.ts:4 TS2339', 'b.ts:7 TS2345', 'b.ts:8 TS2345', 'c.ts:3 TS2345', 'c.ts:6 TS2339', 'c.ts:10 TS2345', 'd.ts:2 TS2339', 'e.ts:3 TS2339'].sort();

let failures = 0;
function check(name, got) {
	const ok = JSON.stringify([...got].sort()) === JSON.stringify(want);
	if (!ok) failures++;
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`}`);
}

for (const args of [['-p', '.'], ['-p', '.', '--incremental', '--tsBuildInfoFile', 'info'], ['-b', '.'], ['-b', '.', '--incremental']]) {
	const { stdout } = spawnSync(process.execPath, [path.join(lib, 'tsc.js'), ...args, '--pretty', 'false'], { cwd: root, encoding: 'utf8' });
	check(`tsc ${args.join(' ')}`, [...stdout.matchAll(/^(\w\.ts)\((\d+),\d+\): error (TS\d+)/gm)].map(m => `${m[1]}:${m[2]} ${m[3]}`));
}

const config = ts.getParsedCommandLineOfConfigFile(path.join(root, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
const line = d => `${path.basename(d.file.fileName)}:${ts.getLineAndCharacterOfPosition(d.file, d.start).line + 1} TS${d.code}`;
for (const order of [['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'], ['e.ts', 'd.ts', 'c.ts', 'b.ts', 'a.ts']]) {
	const program = ts.createProgram(config.fileNames, config.options);
	check(`program.getSemanticDiagnostics, ${order.join(' then ')}`, order.flatMap(name => program.getSemanticDiagnostics(program.getSourceFile(path.join(root, name)))).map(line));
}
{
	const service = ts.createLanguageService({
		getCompilationSettings: () => config.options,
		getScriptFileNames: () => config.fileNames,
		getScriptVersion: () => '1',
		getScriptSnapshot: name => fs.existsSync(name) ? ts.ScriptSnapshot.fromString(fs.readFileSync(name, 'utf8')) : undefined,
		getCurrentDirectory: () => root,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
		fileExists: ts.sys.fileExists,
		readFile: ts.sys.readFile,
	});
	check('languageService.getSemanticDiagnostics, one file after the other', ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'].flatMap(name => service.getSemanticDiagnostics(path.join(root, name))).map(line));
}

fs.rmSync(root, { recursive: true, force: true });
console.log(failures ? `FAIL: ${failures}` : 'PASS: no error of a file is lost because of what was checked before');
process.exit(failures ? 1 : 0);
