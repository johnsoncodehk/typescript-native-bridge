#!/usr/bin/env node
/**
 * Every lib name and every target loads the lib files TypeScript 7.1.2 loads for it.
 *
 * The JS side turns a `lib` name into a file name, tsgo loads the file and
 * skips one it does not know without a report: with 6.0.3's table,
 * `"lib": ["es2023", "esnext.collection"]` was a program without Map.groupBy.
 *
 * The oracle is pristine `typescript@7.1.2` (its platform package, fetched from
 * npm once per machine):
 *   names    `tsc --lib <unknown>` and `tsc --target <unknown>` print the same
 *            TS6046 text, which lists every name the option takes;
 *   files    for each of those names, and for no `lib` at each `target`, the
 *            program holds the same lib files in the same order as pristine's
 *            `--listFilesOnly`, and each file's text is pristine's. That covers
 *            more than the global names a lib brings: lib.es2026.array.d.ts adds
 *            Array.fromAsync to a global that is already there. For each
 *            `target` and for none, getDefaultLibFileName names the file that
 *            pristine starts from;
 *   refs     `/// <reference lib="name" />` loads the same files, and go to
 *            definition on it (getLibFileFromReference) opens the name's file;
 *   unknown  a lib file name tsgo does not have, given to createProgram, is
 *            stock's TS6053 and not a lib that is silently missing.
 *
 * Usage: node tools/triage-lib-names.mjs
 * PRISTINE_TSC: a 7.1.2 `tsc` binary with its lib files beside it.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const PRISTINE = '7.1.2';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tnbLib = path.join(fs.realpathSync(path.join(repoRoot, 'lib')));

function pristineTsc() {
	if (process.env.PRISTINE_TSC) return process.env.PRISTINE_TSC;
	const name = `typescript-${process.platform}-${process.arch}`;
	const dir = path.join(os.tmpdir(), `tnb-pristine-${name}-${PRISTINE}`);
	const tsc = path.join(dir, 'package', 'lib', process.platform === 'win32' ? 'tsc.exe' : 'tsc');
	if (!fs.existsSync(tsc)) {
		fs.mkdirSync(dir, { recursive: true });
		const tgz = execFileSync('npm', ['pack', `@typescript/${name}@${PRISTINE}`, '--silent'], { cwd: dir, encoding: 'utf8' }).trim();
		execFileSync('tar', ['-xzf', tgz], { cwd: dir });
		fs.rmSync(path.join(dir, tgz));
	}
	return tsc;
}

const tsc = pristineTsc();
const pristineLib = path.dirname(tsc);
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-lib-names-')));
const plain = path.join(dir, 'plain.ts');
fs.writeFileSync(plain, 'export {};\n');

const ts = createRequire(import.meta.url)(path.join(tnbLib, 'typescript.js'));
// Only a program with a config file runs on tsgo.
const configFilePath = path.join(dir, 'tsconfig.json');
fs.writeFileSync(configFilePath, JSON.stringify({ compilerOptions: { noEmit: true, types: [] }, files: ['plain.ts'] }));
const base = { noEmit: true, types: [], configFilePath };
const failures = [];
const check = (what, ok, detail) => {
	if (!ok) failures.push(`${what}: ${detail}`);
};

/** The lib files, in order, of pristine's program for `args`. */
function pristineFiles(args, file) {
	const r = spawnSync(tsc, ['--ignoreConfig', '--noEmit', '--types', '', '--listFilesOnly', ...args, file], { cwd: dir, encoding: 'utf8' });
	const files = r.stdout.trim().split(/\r?\n/).filter(f => f !== file.replace(/\\/g, '/'));
	const foreign = files.filter(f => path.dirname(path.resolve(f)) !== path.resolve(pristineLib));
	if (r.status !== 0 || !files.length || foreign.length) throw new Error(`pristine tsc ${args.join(' ')}: exit ${r.status}\n${r.stdout}${r.stderr}`);
	return files.map(f => path.basename(f));
}

function compareProgram(what, options, args, file) {
	const program = ts.createProgram([file], { ...base, ...options });
	// The bridge's own list: getSourceFiles() leaves the default libs out.
	const files = program.getSourceFileNames().filter(f => path.dirname(path.resolve(f)) === tnbLib).map(f => path.basename(f));
	const expected = pristineFiles(args, file);
	const lost = expected.filter(f => !files.includes(f));
	const extra = files.filter(f => !expected.includes(f));
	check(what, files.join() === expected.join(), lost.length || extra.length ? `lacks [${lost.join(', ')}], has [${extra.join(', ')}] beside` : `order ${files.join()} is not ${expected.join()}`);
	return program;
}

// ── names ──
/** The names pristine takes for an option, and that TNB takes the same. */
function namesOf(option, atLeast) {
	const args = ['--ignoreConfig', '--pretty', 'false', `--${option}`, 'nonsense', plain];
	const pristineText = spawnSync(tsc, args, { cwd: dir, encoding: 'utf8' }).stdout.trim();
	const tnbText = spawnSync(process.execPath, [path.join(tnbLib, 'tsc.js'), ...args], { cwd: dir, encoding: 'utf8' }).stdout.trim();
	check(`${option} names`, tnbText === pristineText, `TNB prints\n  ${tnbText}\npristine prints\n  ${pristineText}`);
	const names = [...pristineText.replace(/^.*? must be: /, '').matchAll(/'([^']+)'/g)].map(m => m[1]);
	if (names.length < atLeast) throw new Error(`cannot read the ${option} names from pristine's error text: ${pristineText}`);
	return names;
}
const names = namesOf('lib', 100);
const targets = namesOf('target', 10);

// ── files, refs ──
for (const name of names) {
	const parsed = ts.convertCompilerOptionsFromJson({ lib: [name] }, dir);
	check(`lib ${name}`, !parsed.errors.length, parsed.errors.map(e => ts.flattenDiagnosticMessageText(e.messageText, ' ')).join().slice(0, 80));
	if (parsed.errors.length) continue;
	compareProgram(`lib ${name}`, parsed.options, ['--lib', name], plain);

	const ref = path.join(dir, `ref-${name}.ts`);
	fs.writeFileSync(ref, `/// <reference lib="${name}" />\nexport {};\n`);
	const program = compareProgram(`reference lib ${name}`, ts.convertCompilerOptionsFromJson({ lib: ['es5'] }, dir).options, ['--lib', 'es5'], ref);
	const target = program.getLibFileFromReference(program.getSourceFile(ref).libReferenceDirectives[0]);
	check(`reference lib ${name}`, target && path.basename(target.fileName) === parsed.options.lib[0], `opens ${target?.fileName}`);
}
for (const target of [undefined, ...targets]) {
	const what = `no lib, target ${target ?? 'unset'}`;
	const args = target ? ['--target', target] : [];
	const { options, errors } = ts.convertCompilerOptionsFromJson(target ? { target } : {}, dir);
	check(what, !errors.length, errors.map(e => ts.flattenDiagnosticMessageText(e.messageText, ' ')).join());
	if (errors.length) continue;
	compareProgram(what, options, args, plain);
	const file = ts.getDefaultLibFileName(options);
	check(what, pristineFiles(args, plain).includes(file), `getDefaultLibFileName says ${file}, which pristine does not load`);
}

for (const f of fs.readdirSync(pristineLib).filter(f => /^lib\..*\.d\.ts$|^lib\.d\.ts$/.test(f))) {
	const mine = path.join(tnbLib, f);
	check(`text of ${f}`, fs.existsSync(mine) && fs.readFileSync(mine).equals(fs.readFileSync(path.join(pristineLib, f))), 'differs from pristine or is missing');
}

// ── unknown ──
{
	const program = ts.createProgram([plain], { ...base, lib: ['lib.es2023.d.ts', 'lib.nonsense.d.ts'] });
	const text = ts.getPreEmitDiagnostics(program).map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`).join('\n');
	const expected = `TS6053 File '${path.join(tnbLib, 'lib.nonsense.d.ts').replace(/\\/g, '/')}' not found.`;
	check('unknown lib file', text === expected, `reports ${JSON.stringify(text)}, expected ${JSON.stringify(expected)}`);
}

fs.rmSync(dir, { recursive: true, force: true });
if (failures.length) {
	console.error(`FAIL ${failures.length} of the lib name checks differ from typescript@${PRISTINE}:`);
	for (const f of failures) console.error(`  ${f}`);
	process.exit(1);
}
console.log(`PASS: ${names.length} lib names (option and reference), the default libs of all ${targets.length} targets and the lib text equal typescript@${PRISTINE}`);
