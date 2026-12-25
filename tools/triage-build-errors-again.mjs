#!/usr/bin/env node
/**
 * A project with an error that is built again reports the error again, until it is gone: each build is compared with that
 * of stock TypeScript, by exit code, errors, outputs, and by which projects were built.
 *
 * A build ends with a .tsbuildinfo that says whether there are errors, and the next one does nothing for a project without.
 * So every place that an error can come from is tried: the config, the options, the global types, a file that is missing,
 * the syntax, the types, and the declaration files. The project is right first, so that every output is there. Then it
 * gets the error, and is built again twice; another file is edited, and it is built again; the error goes, and it is built
 * again. Each build is a builder of its own, as for a new `tsc -b`, or a round of one that watches.
 * A composite project has another one that refers to it.
 *
 * A project without `incremental` used to forget the errors of its declaration files: the second build said nothing and
 * ended with exit code 0. And a builder that watches a project with `noEmitOnError` went on with an error of the config
 * that was gone.
 *
 * Usage: STOCK_TSSERVER_PATH=<typescript@6 lib/tsserver.js> node tools/triage-build-errors-again.mjs [lib directory]
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const GOOD = 'export const a: number = 1;\n';
const GLOBALS = ['Array<T> { length: number }', 'Boolean {}', 'CallableFunction {}', 'Function {}', 'IArguments {}', 'NewableFunction {}', 'Number {}', 'Object {}', 'RegExp {}', 'String {}'].map(name => `interface ${name}\n`);
/** The files with the error. */
const ERRORS = {
	'an error of a declaration': { 'src/a.ts': 'export const a = class { private x = 1 };\n' },
	'an error of a type': { 'src/a.ts': 'export const a: number = "";\n' },
	'errors of a type and a declaration': { 'src/a.ts': 'export const a = class { private x: number = "" };\n' },
	'a name twice': { 'src/a.ts': 'export const a: number = 1;\nexport const a: number = 1;\n' },
	'an error of the syntax': { 'src/a.ts': 'export const a: number = ;\n' },
	'a reference to a missing file': { 'src/a.ts': `/// <reference path="./missing.ts" />\n${GOOD}` },
	'an unknown option': { options: { unknown: true } },
	'an option that needs another': { options: { allowImportingTsExtensions: true, noEmit: false, emitDeclarationOnly: false } },
	'missing types': { options: { types: ['missing'] } },
	'a missing global type': { 'src/globals.d.ts': GLOBALS.slice(1).join('') },
};
const OPTIONS = {
	'declaration': { declaration: true },
	'declaration, incremental': { declaration: true, incremental: true },
	'composite': { composite: true },
	'composite, noEmitOnError': { composite: true, noEmitOnError: true },
	'declaration, noEmit': { declaration: true, noEmit: true },
	'declaration, noEmitOnError': { declaration: true, noEmitOnError: true },
	'declaration, noCheck': { declaration: true, noCheck: true },
	'emitDeclarationOnly': { declaration: true, emitDeclarationOnly: true },
	'no declaration': {},
};
const EMIT = 'createEmitAndSemanticDiagnosticsBuilderProgram', OTHERS = ['createSemanticDiagnosticsBuilderProgram', 'createAbstractBuilder'];
const cases = Object.keys(OPTIONS).flatMap(options =>
	Object.keys(ERRORS).flatMap(error =>
		[[EMIT, false], [EMIT, true], ...(options === 'declaration' || options === 'composite' ? OTHERS.map(builder => [builder, false]) : [])]
			.map(([builder, watch]) => ({ options, error, builder, watch, name: `${options}, ${error}, ${builder}${watch ? ', watching' : ''}` }))
	)
);

if (process.argv[2] === '--child') {
	const [libDir, dir] = process.argv.slice(3);
	const ts = createRequire(import.meta.url)(path.join(libDir, 'typescript.js'));
	const answers = {};
	let time = Date.now();
	for (const [index, { options, error, builder, watch, name }] of cases.entries()) {
		const root = `${dir}/${index}`.replace(/\\/g, '/');
		const at = file => file.startsWith('user/') ? `${root}/${file}` : `${root}/project/${file}`;
		const touch = file => fs.utimesSync(file, new Date(time += 5000), new Date(time));
		const write = (file, text) => {
			fs.mkdirSync(path.dirname(at(file)), { recursive: true });
			fs.writeFileSync(at(file), text);
			touch(at(file));
		};
		const configOf = (own, more) => JSON.stringify({ compilerOptions: { strict: true, noLib: true, types: [], target: 'es2022', module: 'esnext', moduleResolution: 'bundler', rootDir: 'src', outDir: 'out', ...own }, include: ['src'], ...more });
		const files = { 'tsconfig.json': configOf(OPTIONS[options]), 'src/globals.d.ts': GLOBALS.join(''), 'src/a.ts': GOOD, 'src/b.ts': 'export const b = 1;\n' };
		const isReferredTo = OPTIONS[options].composite;
		if (isReferredTo) {
			Object.assign(files, {
				'user/tsconfig.json': configOf({ rootDir: '..' }, { references: [{ path: '../project' }] }),
				'user/src/user.ts': 'import { a } from "../../project/src/a";\nexport const user = a;\n',
				'user/src/globals.d.ts': GLOBALS.join(''),
			});
		}
		for (const file in files) write(file, files[file]);
		const errors = [], built = [], watchers = new Map();
		let timers = [];
		const system = {
			...ts.sys,
			watchFile: (file, callback) => (watchers.set(file, callback), { close() {} }),
			watchDirectory: () => ({ close() {} }),
			setTimeout: (callback, _ms, ...args) => timers.push(() => callback(...args)),
			clearTimeout: timer => timers[timer - 1] = undefined,
			writeFile: (file, ...rest) => (ts.sys.writeFile(file, ...rest), touch(file)),
			setModifiedTime: touch,
			now: () => new Date(time += 5000),
		};
		const createProgram = (rootNames, compilerOptions, ...rest) => (built.push(path.basename(path.dirname(compilerOptions.configFilePath))), ts[builder](rootNames, compilerOptions, ...rest));
		const args = [system, createProgram, d => errors.push(`${d.file ? path.basename(d.file.fileName) : ''} TS${d.code}`), () => {}], roots = [`${root}/${isReferredTo ? 'user' : 'project'}/tsconfig.json`];
		const watching = watch && ts.createSolutionBuilderWithWatch(ts.createSolutionBuilderWithWatchHost(...args), roots, {});
		answers[name] = {};
		const build = (step, edits = {}) => {
			for (const file in edits) write(file, edits[file]);
			let exit;
			if (!watch || step === 'right') exit = (watching || ts.createSolutionBuilder(ts.createSolutionBuilderHost(...args), roots, {})).build();
			else {
				for (const file in edits) watchers.get(at(file))?.(at(file), ts.FileWatcherEventKind.Changed, new Date(time));
				for (let i = 0; i < timers.length; i++) timers[i]?.();
				timers = [];
			}
			const outputs = {};
			for (const project of ['project', 'user']) {
				for (const file of fs.existsSync(`${root}/${project}/out`) ? fs.readdirSync(`${root}/${project}/out`, { recursive: true }).sort() : []) {
					if (/\.(js|ts)$/.test(file)) outputs[`${project}/${file}`.replace(/\\/g, '/')] = fs.readFileSync(`${root}/${project}/out/${file}`, 'utf8');
				}
			}
			answers[name][step] = { exit, errors: errors.splice(0).sort(), built: built.splice(0), outputs };
		};
		// A round needs an edit: the same text, of another time.
		const again = step => watch ? build(step, { 'src/b.ts': fs.readFileSync(at('src/b.ts'), 'utf8') }) : build(step);
		const { options: withError, ...edits } = ERRORS[error];
		if (withError) edits['tsconfig.json'] = configOf({ ...OPTIONS[options], ...withError });
		build('right');
		build('the error', edits);
		again('again');
		again('and again');
		build('an edit of another file', { 'src/b.ts': 'export const b = 2;\n' });
		again('again after the edit');
		build('right again', Object.fromEntries(Object.keys(edits).map(file => [file, files[file]])));
		again('again after the repair');
		if (watching) watching.close();
		fs.rmSync(root, { recursive: true, force: true });
	}
	fs.writeFileSync(`${dir}/answers.json`, JSON.stringify(answers));
	process.exit(0);
}

if (!process.env.STOCK_TSSERVER_PATH) throw new Error('STOCK_TSSERVER_PATH is required');
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-build-errors-again-')));
function answersOf(libDir) {
	const own = fs.mkdtempSync(path.join(dir, 'p'));
	const { stderr, status, signal } = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', libDir, own], { encoding: 'utf8' });
	if (status !== 0) throw new Error(`no answers from ${libDir} (${status ?? signal})\n${stderr.slice(-2000)}`);
	return JSON.parse(fs.readFileSync(path.join(own, 'answers.json'), 'utf8'));
}
try {
	const stock = answersOf(path.dirname(process.env.STOCK_TSSERVER_PATH)), fork = answersOf(path.resolve(process.argv[2] ?? path.join(import.meta.dirname, '..', 'lib')));
	const same = (a, b, ...keys) => keys.every(key => JSON.stringify(a[key]) === JSON.stringify(b[key]));
	let builds = 0, wrong = 0, known = 0;
	for (const { name, options, error, builder, watch } of cases) {
		for (const [step, expected] of Object.entries(stock[name])) {
			builds++;
			const got = fork[name][step], hasError = !step.startsWith('right') && !step.endsWith('repair');
			// Whether a project was built for nothing counts for `tsc -b` alone: an abstract builder of stock always writes the
			// declaration files, and a round can find later than stock's that nothing is left to do.
			if (same(got, expected, 'exit', 'errors', 'outputs') && (watch || builder === 'createAbstractBuilder' || same(got, expected, 'built'))) continue;
			// Ledger(ts7-build-errors-again): from the second build on TypeScript 6 is silent about some errors, or says them without a build.
			const isSaidAgain = !expected.errors.length || same(got, expected, 'errors');
			if (hasError && isSaidAgain && same(got, stock[name]['the error'], 'errors') && same(got, expected, 'outputs')) {
				known++;
				continue;
			}
			// Ledger(ts7-build-errors-again): an error in the config counts for `noEmitOnError`, so that an edit is written when it is gone.
			if (OPTIONS[options].noEmitOnError && error === 'an unknown option' && step !== 'again after the repair' && same(got, expected, 'errors') && (hasError || same(got, expected, 'outputs'))) {
				known++;
				continue;
			}
			wrong++;
			const show = ({ outputs, ...answer }) => `${JSON.stringify(answer)} ${Object.entries(outputs).map(([file, text]) => `${file}:${text.length}`).join(' ')}`;
			console.error(`FAIL ${name}: ${step}\n  ${show(got)}\n  not ${show(expected)}`);
		}
	}
	const says = cases.filter(({ name }) => stock[name]['the error'].errors.length && stock[name]['and again'].errors.length).length;
	if (says < cases.length * 0.8) throw new Error(`stock reports the error again for ${says} of ${cases.length} projects only`);
	console.log(`${wrong ? 'FAIL' : 'PASS'}: ${builds} builds of ${cases.length} projects, ${wrong} differ, and ${known} as TypeScript 7 does`);
	process.exitCode = wrong ? 1 : 0;
}
finally {
	fs.rmSync(dir, { recursive: true, force: true });
}
