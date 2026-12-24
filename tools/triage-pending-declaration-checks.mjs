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
import { spawnSync } from 'node:child_process';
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

// `tsc -b`: nothing is written while the referenced project has an error, and everything after its repair.
const solution = path.join(root, 'solution'), at = name => path.join(solution, name);
const put = (name, text) => (fs.mkdirSync(path.dirname(at(name)), { recursive: true }), fs.writeFileSync(at(name), text));
const compilerOptions = { composite: true, noEmitOnError: true, strict: true, target: 'es2022', module: 'esnext', moduleResolution: 'bundler', types: [], rootDir: '.', outDir: 'out' };
put('up/a.ts', 'export const a: number = 1;\n');
put('up/b.ts', 'export const b: string = 1;\n');
put('up/c.ts', 'export const c = class { private p = 1; };\n');
put('up/tsconfig.json', JSON.stringify({ compilerOptions, include: ['*.ts'] }));
put('down/d.ts', 'import { a } from "../up/a";\nimport { b } from "../up/b";\nexport const d: string = b + a;\n');
put('down/tsconfig.json', JSON.stringify({ compilerOptions, include: ['*.ts'], references: [{ path: '../up' }] }));
const run = () => {
	const { status, stdout } = spawnSync(process.execPath, [path.join(lib, 'tsc.js'), '-b', 'down', '--pretty', 'false'], { cwd: solution, encoding: 'utf8' });
	const outputs = ['up/out/a', 'up/out/b', 'up/out/c', 'down/out/d'].filter(name => fs.existsSync(at(`${name}.js`)) && fs.existsSync(at(`${name}.d.ts`)));
	return `exit ${status}, errors [${[...stdout.matchAll(/(\w\.ts)\(.*?error (TS\d+)/g)].map(m => `${m[1]} ${m[2]}`).join(', ')}], written ${outputs.length} of 4`;
};
check('tsc -b, two errors', run(), 'exit 1, errors [b.ts TS2322, d.ts TS6305, d.ts TS6305], written 0 of 4');
put('up/b.ts', 'export const b: string = "1";\n');
check('tsc -b, the type error is repaired', run(), 'exit 1, errors [c.ts TS4094, d.ts TS6305, d.ts TS6305], written 0 of 4');
put('up/c.ts', 'export const c = class { p = 1; };\n');
check('tsc -b, both are repaired', run(), 'exit 0, errors [], written 4 of 4');

fs.rmSync(root, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
