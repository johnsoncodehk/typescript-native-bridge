#!/usr/bin/env node
/**
 * A builder with `declaration` and `noEmit` finds the next file whose declarations are to be checked
 * without a search from the start of its list.
 *
 * A file stays in that list after its check, because its output is still to be written. TypeScript 6
 * searches from the start for every file, so `tsc --noEmit --incremental` spent 44 s of 114 s for vscode
 * (12,592 files) in this search. The search now goes on where it ended; it must not leave a file out that
 * was cancelled, or that has something else pending.
 *
 * Usage: node tools/triage-pending-declaration-checks.mjs
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const lib = process.env.TNB_LIB ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../lib');
const ts = createRequire(import.meta.url)(path.join(lib, 'typescript.js'));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-pending-declaration-checks-')));
const COUNT = 200, FAILING = [0, 57, 199];
const nameOf = i => path.join(root, `f${i}.ts`).replaceAll('\\', '/');
const write = (i, fails) => fs.writeFileSync(nameOf(i), fails ? `export const x${i} = class { private p = 1; };\n` : `export const x${i} = 1;\n`);
for (let i = 0; i < COUNT; i++) write(i, FAILING.includes(i));

let failures = 0;
function check(name, got, want) {
	const ok = got === want;
	if (!ok) failures++;
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${got}${ok ? '' : `, want ${want}`}`);
}
function build(options, oldProgram) {
	const all = { strict: true, declaration: true, incremental: true, tsBuildInfoFile: path.join(root, 'info'), lib: ['lib.es2022.d.ts'], types: [], outDir: path.join(root, 'out'), rootDir: root, ...options };
	const host = ts.createIncrementalCompilerHost(all);
	return ts.createEmitAndSemanticDiagnosticsBuilderProgram(Array.from({ length: COUNT }, (_, i) => nameOf(i)), all, host, oldProgram);
}
const files = diagnostics => diagnostics.map(d => path.basename(d.file.fileName, '.ts')).sort().join(' ');
const failing = indexes => indexes.map(i => `f${i}`).sort().join(' ');

const builder = build({ noEmit: true });
const program = builder.getProgram(), getSourceFileByPath = program.getSourceFileByPath;
let lookups = 0;
program.getSourceFileByPath = file => (lookups++, getSourceFileByPath(file));
builder.getSemanticDiagnostics();
lookups = 0;
check('the errors', files(builder.getDeclarationDiagnostics()), failing(FAILING));
check('at most three lookups for each file', lookups <= 3 * COUNT ? 'yes' : `no, ${lookups} for ${COUNT} files`, 'yes');

write(3, true);
check('the errors after an edit', files(build({ noEmit: true }, builder).getDeclarationDiagnostics()), failing([3, ...FAILING]));
write(3, false);

const cancelled = build({ noEmit: true }), checkDeclarations = cancelled.getProgram().getDeclarationDiagnostics;
cancelled.getSemanticDiagnostics();
cancelled.getProgram().getDeclarationDiagnostics = (file, token) => {
	if (file.fileName === nameOf(57)) throw new ts.OperationCanceledException();
	return checkDeclarations(file, token);
};
let stopped = 'no';
try {
	cancelled.getDeclarationDiagnostics();
}
catch (error) {
	stopped = error instanceof ts.OperationCanceledException ? 'yes' : String(error);
}
check('cancelled', stopped, 'yes');
cancelled.getProgram().getDeclarationDiagnostics = checkDeclarations;
check('the errors of each file after that', files(FAILING.flatMap(i => cancelled.getDeclarationDiagnostics(cancelled.getSourceFile(nameOf(i))))), failing(FAILING));

const emitting = build({});
emitting.getSemanticDiagnostics();
emitting.getDeclarationDiagnostics();
const written = new Set();
emitting.emit(/*targetSourceFile*/ undefined, file => written.add(path.basename(file)));
check('the output after a check of the declarations', [...written].filter(name => /^f\d+\.js$/.test(name)).length, COUNT);

fs.rmSync(root, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
