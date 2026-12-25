#!/usr/bin/env node
/**
 * The build info of a build through the API, compared with stock TypeScript: a
 * builder that emits the whole program at once (`createSemanticDiagnosticsBuilderProgram`,
 * `createAbstractBuilder`) has to leave the .tsbuildinfo that the next build starts
 * from. Without it `createSolutionBuilder` built every project again, each time.
 *
 * Each project is built, built again, gets a comment and an error and is repaired;
 * `tsc -b` says what it makes of the build info. It counts which files are written,
 * what is reported and the exit code. The text of the build info is TypeScript 7's.
 *
 * With `createAbstractBuilder` stock writes a build info that has only the version:
 * the next build finds a project with errors up to date. Here it is as good as that
 * of the other builder, so that is what stock is asked for.
 *
 * Usage: STOCK_TSSERVER_PATH=<typescript@6 lib/tsserver.js> node tools/triage-build-info-of-builders.mjs
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const OPTIONS = {
	composite: { composite: true, listEmittedFiles: true },
	noEmit: { composite: true, noEmit: true },
	noEmitOnError: { incremental: true, noEmitOnError: true },
	'not incremental': {},
};
const FIRST = 'export const a: number = 1;\n';
const STEPS = {
	'first build': FIRST,
	'nothing changed': undefined,
	'a comment': `${FIRST}// a comment\n`,
	'an error': 'export const a: string = "1";\n',
	'taken back': FIRST,
};
/** A `tsc -b` beside each step takes as long as the step: only where it says more than the next step does. */
const asksTsc = (way, step) => step === 'first build' || !way.startsWith('solution') && step !== 'nothing changed' && step !== 'a comment';
const WAYS = ['solution builder', 'solution builder, abstract', 'solution builder with watch', 'incremental program', 'incremental program, writeFile', 'watch program'];
/** Without `incremental` only the solution builder has a build info. */
const waysOf = optionsName => WAYS.filter(way => way.startsWith('solution') || optionsName !== 'not incremental');

if (process.argv[2] === '--child') {
	const [side, tsPath, root] = process.argv.slice(3);
	const ts = createRequire(import.meta.url)(tsPath);
	const later = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
	for (const [optionsName, options] of Object.entries(OPTIONS)) {
		for (const way of waysOf(optionsName)) {
			const name = `${way}, ${optionsName}`;
			const dir = path.join(root, name.replaceAll(/\W+/g, '-'));
			const config = path.join(dir, 'tsconfig.json');
			fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
			fs.writeFileSync(path.join(dir, 'src/b.ts'), 'import { a } from "./a";\nexport const b: number = a;\n');
			fs.writeFileSync(
				config,
				JSON.stringify({
					compilerOptions: { strict: true, types: [], lib: ['es5'], target: 'es2022', module: 'esnext', moduleResolution: 'bundler', rootDir: 'src', outDir: 'out', tsBuildInfoFile: 'out/info.tsbuildinfo', ...options },
					include: ['src'],
				}),
			);
			let written;
			const system = {
				...ts.sys,
				write() {},
				writeFile(file, ...rest) {
					written.push(path.relative(dir, file));
					ts.sys.writeFile(file, ...rest);
				},
				watchFile: () => ({ close() {} }),
				watchDirectory: () => ({ close() {} }),
				setTimeout() {},
				clearTimeout() {},
			};
			const createProgram = way.endsWith('abstract') && side === 'fork' ? ts.createAbstractBuilder : ts.createSemanticDiagnosticsBuilderProgram;
			const build = options => {
				const errors = [];
				const report = d => errors.push(d.code);
				if (way.startsWith('solution')) {
					const watch = way.endsWith('watch');
					const host = ts[watch ? 'createSolutionBuilderWithWatchHost' : 'createSolutionBuilderHost'](system, createProgram, report, () => {}, () => {});
					const builder = ts[watch ? 'createSolutionBuilderWithWatch' : 'createSolutionBuilder'](host, [config], options);
					const exit = builder.build();
					builder.close?.();
					return { exit, errors };
				}
				if (way === 'watch program') {
					ts.createWatchProgram(ts.createWatchCompilerHost(config, undefined, system, createProgram, report, () => {})).close();
					return { errors };
				}
				const parsed = ts.getParsedCommandLineOfConfigFile(config, undefined, { ...system, onUnRecoverableConfigFileDiagnostic: report });
				const program = ts.createIncrementalProgram({ rootNames: parsed.fileNames, options: parsed.options, createProgram, host: ts.createIncrementalCompilerHost(parsed.options, system) });
				for (const d of program.getSemanticDiagnostics()) report(d);
				const { emitSkipped, diagnostics, emittedFiles } = program.emit(
					undefined,
					way.endsWith('writeFile') ? (file, text, _byteOrderMark, _onError, _sources, data) => {
						if (!!data?.buildInfo !== file.endsWith('.tsbuildinfo')) errors.push(`data of ${file}`);
						system.writeFile(file, text);
					} : undefined,
				);
				return { errors, emitSkipped, diagnostics: diagnostics.map(d => d.code), emittedFiles: emittedFiles?.map(file => path.relative(dir, path.resolve(dir, file))).sort() };
			};
			const answer = run => {
				written = [];
				let result;
				try {
					result = run();
				}
				catch (e) {
					result = `THROWN ${e.message}`;
				}
				later();
				return { result, written: written.sort() };
			};
			for (const [step, text] of Object.entries(STEPS)) {
				if (text) fs.writeFileSync(path.join(dir, 'src/a.ts'), text);
				later();
				console.log(JSON.stringify([`${name}: ${step}`, answer(() => build({}))]));
				if (!asksTsc(way, step)) continue;
				// Only a look, so that the next step starts from what this one has left.
				const kept = fs.existsSync(path.join(dir, 'out')) && path.join(dir, 'kept');
				if (kept) fs.cpSync(path.join(dir, 'out'), kept, { recursive: true, preserveTimestamps: true });
				const statuses = [];
				const host = ts.createSolutionBuilderHost(system, undefined, d => statuses.push(d.code), d => statuses.push(d.code));
				console.log(JSON.stringify([`${name}: tsc -b after ${step}`, answer(() => [ts.createSolutionBuilder(host, [config], { verbose: true }).build(), ...statuses])]));
				fs.rmSync(path.join(dir, 'out'), { recursive: true, force: true });
				if (kept) fs.renameSync(kept, path.join(dir, 'out'));
			}
			if (way.startsWith('solution')) console.log(JSON.stringify([`${name}: --force`, answer(() => build({ force: true }))]));
		}
	}
	process.exit(0);
}

if (!process.env.STOCK_TSSERVER_PATH) throw new Error('STOCK_TSSERVER_PATH is required');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-build-info-of-builders-')));
function answers(side, lib) {
	const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', side, path.join(lib, 'typescript.js'), path.join(root, side)], { encoding: 'utf8', maxBuffer: 1 << 28 });
	if (child.status !== 0) console.error(`${side}: exit ${child.status ?? child.signal}\n${child.stderr.slice(-2000)}`);
	return new Map(child.stdout.split('\n').filter(l => l.startsWith('[')).map(l => JSON.parse(l)));
}
const stock = answers('stock', path.dirname(process.env.STOCK_TSSERVER_PATH));
const fork = answers('fork', path.resolve(import.meta.dirname, '../lib'));
fs.rmSync(root, { recursive: true, force: true });

let failed = 0;
for (const [name, want] of stock) {
	const got = fork.get(name);
	// As in triage-second-run: a `tsc -b` of a project with errors writes its build info again.
	if (got && name.endsWith('tsc -b after an error')) got.written = got.written.filter(file => file !== 'out/info.tsbuildinfo');
	if (JSON.stringify(got) === JSON.stringify(want)) continue;
	failed++;
	console.error(`FAIL ${name}\n  ${JSON.stringify(got)}\n  not\n  ${JSON.stringify(want)}`);
}
const steps = Object.keys(STEPS);
const asked = Object.keys(OPTIONS).flatMap(waysOf).reduce((sum, way) => sum + steps.length + steps.filter(step => asksTsc(way, step)).length + (way.startsWith('solution') ? 1 : 0), 0);
if (stock.size !== asked) {
	failed++;
	console.error(`FAIL stock answered ${stock.size} of ${asked} builds`);
}
if (failed) {
	console.error(`FAIL: ${failed} of ${asked} builds`);
	process.exit(1);
}
console.log(`PASS: ${asked} builds`);
