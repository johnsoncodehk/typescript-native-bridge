#!/usr/bin/env node
/**
 * Witnesses for how whole-program diagnostics share out the files.
 *
 * Scenario "stride5" — issue #51 (residual of #42): the whole-program
 * diagnostics pass released each group's checker at group end, and
 * the pool prefers an existing idle slot — so a fast group plus a goroutine
 * startup skew let one warm checker serve two groups. Checker-local lazy
 * state (`interfaceChecked` on merged globals) then carried across groups:
 * the second group's first `interface Window` augmentation saw the gate
 * already set and its TS2430 blame site was silently dropped (~1/300 fresh
 * runs; 1 of 2 sites here, 3 of 4 on the original #42 fixture). The fix
 * defers all group releases until after `wg.RunAndWait()`, so no slot goes
 * idle mid-pass and group↔slot pairing is 1:1 by construction. 5 checkable
 * files puts the two `Window`-declaring files in different groups.
 * 4 runs at natural scheduling + 12 with GOMAXPROCS=1 in the spawn env —
 * serializing the group goroutines opens the release-before-lease window on
 * nearly every pre-fix run, so teeth do not depend on winning a ~1/300
 * scheduling race.
 *
 * Scenario "small2" — small-program parity: programs with at most 4
 * checkable files used to take a dedicated single-checker path, which
 * resolves the merged `Window` heritage once per pass and reports TS2430 at
 * only one of the two augmentation sites — deterministic but wrong: stock
 * tsc and pristine tsgo CLI both report both sites (the internal compiler
 * pool sizes itself to min(4, files) checkers and strides files across
 * them). The dedicated path is gone; the two files are in different
 * groups, as in the internal pool.
 *
 * Both scenarios run `lib/_tsc.js --noEmit` on a self-contained fixture in
 * fresh processes and require byte-identical error output equal to exactly
 * the expected sites — the surviving-site mode varies (either declaration can
 * be the one dropped), so a bare count would not catch a stably-wrong output.
 *
 * TypeScript 7.1 reports TS2430 once, at the interface's first declaration,
 * like stock (7.0.2 reported it at every declaration that triggered the check).
 * For `Window` the first declaration is lib.dom.d.ts, which skipLibCheck
 * silences: stock 6.0.3 and pristine `tsc` 7.1.2 both print no TS2430 for
 * these files. The two cross-file sites now come from TS2428 (`TnbBox` with
 * different type parameters), which every engine reports at each declaration
 * under the same per-symbol, checker-local gate (typeParametersChecked); the
 * Window augmentations stay so the TS2430 rule is pinned too (zero sites).
 *
 * Scenario "neighbours": four folders, each with a type of 1,000 members that
 * its files use. Every checker works out for itself the types that its files
 * use, so the files of one folder have to go to one checker: dealt out in turn,
 * each of the four checkers made the types of all four folders (20,980 types;
 * stock with its one checker 5,296), and Element Plus took 25 % more CPU time.
 *
 * Scenario "builder": a builder asks for the errors file by file, after it has
 * asked what every file imports. One checker is enough for that, and it has to be
 * the same one in each run. The question for the imports goes to all files at
 * once, and it used to leave each file with the checker that happened to answer:
 * the errors then came from one to four checkers, and each of them made the types
 * of the folder (`tsc -p` of Vue's core took 8 % more CPU time).
 *
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NATURAL_RUNS = 4;
const FORCED_RUNS = 12; // with GOMAXPROCS=1
const RUNS = NATURAL_RUNS + FORCED_RUNS;

const WINDOW_FILES = {
	'a-base.ts':
		`interface GTM { dataLayer: string }
declare global {
	interface Window extends GTM {}
	interface TnbBox<T> { a: T }
}
export {};
`,
	'b-conflict.ts':
		`declare global {
	interface Window { dataLayer: number }
	interface TnbBox<T, U> { b: U }
}
export {};
`,
};
// The whole error output, in order: stock 6.0.3 and pristine tsc 7.1.2 print
// exactly these two lines for both scenarios.
const EXPECTED_SITES = [
	`a-base.ts(4,12): error TS2428: All declarations of 'TnbBox' must have identical type parameters.`,
	`b-conflict.ts(3,12): error TS2428: All declarations of 'TnbBox' must have identical type parameters.`,
];

function runScenario(name, padNames) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tnb-diag-determinism-${name}-`));
	for (const [fileName, content] of Object.entries(WINDOW_FILES)) {
		fs.writeFileSync(path.join(dir, fileName), content);
	}
	for (const n of padNames) {
		fs.writeFileSync(path.join(dir, `${n}-pad.ts`), `export const x${n}: number = 1;\n`);
	}
	fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
		compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, module: 'esnext', moduleResolution: 'bundler', target: 'es2022', types: [] },
		include: ['**/*.ts'],
	}));

	const outputs = new Map();
	for (let i = 0; i < RUNS; i++) {
		const r = spawnSync(process.execPath, [path.join(repoRoot, 'lib', '_tsc.js'), '--noEmit', '-p', 'tsconfig.json'], {
			cwd: dir,
			encoding: 'utf8',
			env: i < NATURAL_RUNS ? process.env : { ...process.env, GOMAXPROCS: '1' },
		});
		if (r.error) {
			console.error(`FAIL[${name}]: run ${i} spawn error: ${r.error.message}`);
			process.exit(1);
		}
		// Normalize the machine-local fixture prefix; keep per-line order.
		const body = (r.stdout + r.stderr)
			.split('\n')
			.filter(l => l.includes('error TS'))
			.map(l => l.replace(dir, '<fixture>'))
			.join('\n');
		outputs.set(body, (outputs.get(body) ?? 0) + 1);
	}

	if (outputs.size !== 1) {
		console.error(`FAIL[${name}]: ${outputs.size} distinct diagnostic outputs over ${RUNS} identical runs`);
		for (const [body, count] of outputs) {
			console.error(`── ${count}× output:\n${body}`);
		}
		process.exit(1);
	}
	const body = [...outputs.keys()][0];
	if (body !== EXPECTED_SITES.join('\n')) {
		console.error(`FAIL[${name}]: expected exactly these ${EXPECTED_SITES.length} sites:\n${EXPECTED_SITES.join('\n')}\n── got:\n${body}`);
		process.exit(1);
	}
	console.log(`PASS[${name}]: byte-identical diagnostics over ${RUNS} fresh runs (${NATURAL_RUNS} natural + ${FORCED_RUNS} GOMAXPROCS=1, ${EXPECTED_SITES.length} sites)`);
}

runScenario('stride5', ['c', 'd', 'e']);
runScenario('small2', []);

{
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-diag-determinism-neighbours-')), digit = '${0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9}';
	for (const folder of ['a', 'b', 'c', 'd']) {
		fs.mkdirSync(path.join(dir, folder));
		fs.writeFileSync(path.join(dir, folder, 'types.ts'), `type Key = \`k${digit}${digit}${digit}\`;\nexport type Any = { [K in Key]: { is: K } }[Key];\n`);
		for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(dir, folder, `use${i}.ts`), `import type { Any } from './types';\nexport const value: Any = { is: 'k00${i}' };\n`);
	}
	fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, module: 'esnext', moduleResolution: 'bundler', target: 'es2022', types: [] } }));
	const { stdout } = spawnSync(process.execPath, [path.join(repoRoot, 'lib', '_tsc.js'), '-p', '.', '--extendedDiagnostics'], { cwd: dir, encoding: 'utf8' });
	const types = Number(/^Types:\s+(\d+)$/m.exec(stdout)?.[1]);
	// The types of every folder at least once, and far from once in each checker.
	if (stdout.includes('error TS') || !(types > 4000 && types < 10000)) {
		console.error(`FAIL[neighbours]: ${types} types\n${stdout}`);
		process.exit(1);
	}
	console.log(`PASS[neighbours]: ${types} types`);
}

// `tsc --incremental` asks for all errors at once, a loader for those of one file after the other.
for (const [incremental, all] of [[true, false], [true, true], [false, false], [false, true]]) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-diag-determinism-builder-')), digit = '${0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9}';
	fs.writeFileSync(path.join(dir, 'types.ts'), `type Key = \`k${digit}${digit}${digit}\`;\nexport type Any = { [K in Key]: { is: K } }[Key];\n`);
	const others = Array.from({ length: 80 }, (_, i) => `other${i}`);
	for (const name of others) fs.writeFileSync(path.join(dir, `${name}.ts`), `export type ${name} = 1;\n`);
	for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(dir, `use${i}.ts`), `import type { Any } from './types';\n${others.map(name => `import type { ${name} } from './${name}';`).join('\n')}\nexport const value: Any = { is: 'k001' };\nexport type Others = ${others.join(' | ')};\n`);
	fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true, module: 'esnext', moduleResolution: 'bundler', target: 'es2022', types: [], outDir: 'out' } }));
	fs.writeFileSync(path.join(dir, 'ask.cjs'), `
const ts = require(process.argv[2]);
const { fileNames, options } = ts.getParsedCommandLineOfConfigFile('tsconfig.json', JSON.parse(process.argv[3]), { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
const builder = ts.createSemanticDiagnosticsBuilderProgram(fileNames, options, ts.createIncrementalCompilerHost(options));
let errors = 0;
${all ? 'errors = builder.getSemanticDiagnostics().length' : 'for (let next; next = builder.getSemanticDiagnosticsOfNextAffectedFile(); ) errors += next.result.length'};
console.log(errors + ' errors ' + builder.getProgram().getTypeCount() + ' types');
`);
	const options = JSON.stringify({ incremental });
	const answers = Array.from({ length: 6 }, () => spawnSync(process.execPath, ['ask.cjs', path.join(repoRoot, 'lib', 'typescript.js'), options], { cwd: dir, encoding: 'utf8' }).stdout.split('\n').filter(line => line.includes(' errors ')).join());
	const name = `builder, incremental: ${incremental}, all errors at once: ${all}`, types = answers.map(answer => Number(/^0 errors (\d+) types$/.exec(answer)?.[1]));
	// TypeScript 6 makes 2,342 types. A second checker that checks files adds 2,221, one that only resolves imports 85.
	if (!types.every(count => count > 2000 && count < 3500)) {
		console.error(`FAIL[${name}]: not the types of one checker: ${answers.join(' | ')}`);
		process.exit(1);
	}
	console.log(`PASS[${name}]: ${answers.join(' | ')}`);
}
