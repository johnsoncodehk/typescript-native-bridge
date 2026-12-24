#!/usr/bin/env node
/**
 * Issue #78: a program over a project with `references` must read the
 * referenced project's emitted declarations, not its sources. tsgo's project
 * service always asks for source-of-project-reference redirects; stock only
 * grants them to a host that opts in through useSourceOfProjectReferenceRedirect
 * (tsserver's Project) and an explicit disableSourceOfProjectReferenceRedirect
 * still wins there. On TNB every program loaded the upstream sources, so
 * `tsc -p` / `tsc -b` / `vue-tsc -b` re-checked the whole upstream tree.
 *
 * Mirrors the issue's lib/app fixture and diffs the app program's files
 * against stock for: the tsc CLI (--listFilesOnly), tsc -b (--listFiles over
 * both projects), createProgram with and without a host (stock then creates
 * its own CompilerHost), a language-service host without the opt-in,
 * one with it (tsserver's shape: sources), and one with it under an explicit
 * disableSourceOfProjectReferenceRedirect (declarations).
 *
 * Issue #86: the referenced source may carry a host-registered extra
 * extension. The `.foo` cell builds both projects with a solution builder set
 * up the way runTsc (vue-tsc's driver) sets up tsc, and the app must read the
 * `greet.foo.d.ts` the lib build wrote. TNB named that output `greet.foo`
 * (tsgo's ChangeExtension keeps an extension it does not know), redirected
 * the source to itself and reported TS6305. With --noEmit, a flag that no
 * config on disk has, the lib may not disable emit (TS6310): TNB did not see the
 * flag there and reported TS6305 for the import.
 *
 * The references themselves are compared with stock too, over a solution of
 * three projects. A program answers with the resolved references: without them
 * a language service and a watch made a new program for every getProgram(), and
 * tsserver, which finds the projects of a solution through them, left the ones
 * that were not open out of references and rename. And "Add import" of a name
 * from a referenced package has to know the output that a source file stands
 * for: the package is imported by its name, not by the path of its source.
 * The references that count are the ones a program is given, not those of the
 * config on disk: typescript-eslint gives none, and a watch may see a config
 * whose references alone change.
 * It and completions offer what such a package exports before it is built too
 * (tsgo-autoimport-unbuilt-reference; TypeScript 7.1.2 offers nothing then).
 *
 * Stock side: STOCK_TYPESCRIPT_PATH, else derived from STOCK_TSSERVER_PATH
 * (CI), else /tmp/stock-ts-p3/package/lib/typescript.js.
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const forkTs = path.join(repoRoot, 'lib', 'typescript.js');
const stockTs = process.env.STOCK_TYPESCRIPT_PATH
	?? (process.env.STOCK_TSSERVER_PATH ? path.join(path.dirname(process.env.STOCK_TSSERVER_PATH), 'typescript.js') : undefined)
	?? '/tmp/stock-ts-p3/package/lib/typescript.js';
if (!fs.existsSync(stockTs)) {
	console.error(`stock typescript not found at ${stockTs} — set STOCK_TYPESCRIPT_PATH or STOCK_TSSERVER_PATH`);
	process.exit(1);
}

const relFiles = (dir, fileNames) => fileNames
	.filter(f => f.startsWith(dir))
	.map(f => path.relative(dir, f).replaceAll('\\', '/'))
	.sort();

// Child: build the app program through one API surface, print its files.
if (process.argv[2] === '--child') {
	const [, , , tsPath, dir, cell] = process.argv;
	const { createRequire } = await import('node:module');
	const ts = createRequire(import.meta.url)(tsPath);
	const parse = f => ts.getParsedCommandLineOfConfigFile(f, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
	const cfg = parse(path.join(dir, 'app', 'tsconfig.json'));
	let program;
	if (cell === 'createProgram') {
		program = ts.createProgram({ rootNames: cfg.fileNames, options: cfg.options, host: ts.createCompilerHost(cfg.options), projectReferences: cfg.projectReferences });
	} else if (cell === 'createProgram (no host)') {
		program = ts.createProgram({ rootNames: cfg.fileNames, options: cfg.options, projectReferences: cfg.projectReferences });
	} else {
		const host = {
			getCompilationSettings: () => cfg.options,
			getScriptFileNames: () => cfg.fileNames,
			getProjectReferences: () => cfg.projectReferences,
			getParsedCommandLine: parse,
			getScriptVersion: () => '1',
			getScriptSnapshot: f => ts.sys.fileExists(f) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(f)) : undefined,
			getCurrentDirectory: () => dir,
			getDefaultLibFileName: o => ts.getDefaultLibFilePath(o),
			fileExists: ts.sys.fileExists,
			readFile: ts.sys.readFile,
			readDirectory: ts.sys.readDirectory,
			directoryExists: ts.sys.directoryExists,
			getDirectories: ts.sys.getDirectories,
			useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
		};
		if (cell !== 'ls-plain') host.useSourceOfProjectReferenceRedirect = () => true;
		program = ts.createLanguageService(host).getProgram();
	}
	console.log(JSON.stringify(relFiles(dir, program.getSourceFiles().map(f => f.fileName))));
	process.exit(0);
}

// Child: tsc -b the way runTsc (@volar/typescript, vue-tsc's driver) runs it.
// Its extension edits are applied to typescript.js — the extension joins the
// TS extension tables, changeExtension names its outputs `name.ext.d.ts` —
// and its language plugin's module resolution is stood in for by a resolver
// that answers the literal host file once stock's lookup misses.
if (process.argv[2] === '--solution-builder') {
	const [, , , tsArg, dir, ext, flags] = process.argv;
	const { Module } = await import('node:module');
	// Compiled in place of the module, so take the path require() would load
	// it from: the bundle finds its package (package.json, vendor/, native/)
	// relative to its own real location, as the sibling cells' require does.
	const tsPath = fs.realpathSync(tsArg);
	let text = fs.readFileSync(tsPath, 'utf8');
	const edit = (search, replace) => {
		const next = text.replace(search, replace);
		if (next === text) throw new Error(`runTsc edit no longer applies: ${search}`);
		text = next;
	};
	for (const table of ['supportedTSExtensions', 'supportedJSExtensions', 'allSupportedExtensions']) {
		edit(new RegExp(`${table} = .*(?=;)`), s => `${s}.map((group, i) => i === 0 ? group.splice(0, 0, "${ext}") && group : group)`);
	}
	edit(/function changeExtension\(/, s => `function changeExtension(path, newExtension) {
	return path.endsWith("${ext}") ? path + newExtension : _changeExtension(path, newExtension);
}
${s.replace('changeExtension', '_changeExtension')}`);
	const m = new Module(tsPath);
	m.filename = tsPath;
	m.paths = Module._nodeModulePaths(path.dirname(tsPath));
	m._compile(text, tsPath);
	const ts = m.exports;
	const diagnostics = [];
	const host = ts.createSolutionBuilderHost(ts.sys, undefined, d => diagnostics.push(ts.flattenDiagnosticMessageText(d.messageText, '\n')), () => {});
	host.resolveModuleNameLiterals = (literals, containingFile, _redirect, options) => literals.map(({ text: name }) => {
		const result = ts.resolveModuleName(name, containingFile, options, ts.sys);
		const literal = path.resolve(path.dirname(containingFile), name);
		return !result.resolvedModule && name.endsWith(ext) && ts.sys.fileExists(literal)
			? { resolvedModule: { resolvedFileName: literal, extension: ts.Extension.Ts, isExternalLibraryImport: false } }
			: result;
	});
	const files = [];
	host.afterProgramEmitAndDiagnostics = program => files.push(...program.getSourceFiles().map(f => f.fileName));
	ts.createSolutionBuilder(host, [path.join(dir, 'app', 'tsconfig.json')], JSON.parse(flags)).build();
	console.log(JSON.stringify(diagnostics.length ? diagnostics.map(text => text.replaceAll(dir.replaceAll('\\', '/'), '')) : relFiles(dir, files)));
	process.exit(0);
}

// Child: everything a program says about its references, and what a language
// service and a watch do when nothing, or a referenced config, changed.
if (process.argv[2] === '--references') {
	const [, , , tsPath, dir] = process.argv;
	const { createRequire } = await import('node:module');
	const ts = createRequire(import.meta.url)(tsPath);
	const appConfig = path.join(dir, 'app', 'tsconfig.json');
	const sharedConfig = path.join(dir, 'shared', 'tsconfig.json');
	const rel = f => path.relative(dir, f).replaceAll('\\', '/');
	const parse = f => ts.getParsedCommandLineOfConfigFile(f, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
	const describe = program => {
		const seen = [];
		const tree = ref => ref && { config: rel(ref.sourceFile.fileName), files: relFiles(dir, ref.commandLine.fileNames), references: ref.references?.map(tree) };
		const answer = { given: program.getProjectReferences()?.map(ref => rel(ref.path)), resolved: program.getResolvedProjectReferences()?.map(tree) };
		program.forEachResolvedProjectReference(ref => {
			seen.push(rel(ref.sourceFile.fileName) + (program.getResolvedProjectReferenceByPath(ref.sourceFile.path) === ref ? '' : ' not found by its path'));
		});
		return { ...answer, seen };
	};
	// What the program reads of the referenced project, and what follows from it.
	const read = program => {
		const main = program.getSourceFile(path.join(dir, 'app/src/main.ts'));
		const checker = program.getTypeChecker();
		return {
			files: relFiles(dir, program.getSourceFiles().map(sf => sf.fileName)).filter(f => !f.startsWith('..')).sort(),
			hello: checker.typeToString(checker.getTypeAtLocation(main.statements[1].expression)),
			errors: ts.getPreEmitDiagnostics(program).map(d => `TS${d.code}`).sort(),
		};
	};
	const write = (file, change) => {
		const config = JSON.parse(ts.sys.readFile(file));
		change(config);
		ts.sys.writeFile(file, JSON.stringify(config));
	};
	const print = (name, answer) => console.log(JSON.stringify([name, answer]));
	const cfg = parse(appConfig);

	const program = projectReferences => ts.createProgram({ rootNames: cfg.fileNames, options: cfg.options, projectReferences, host: ts.createCompilerHost(cfg.options, /*setParentNodes*/ true) });
	const withReferences = program(cfg.projectReferences);
	print('createProgram', { ...describe(withReferences), ...read(withReferences) });
	// typescript-eslint's useProvidedPrograms.createProgram passes none, whatever the config says.
	const without = program(undefined);
	print('createProgram without references', { ...describe(without), ...read(without) });

	const versions = new Map();
	const { fileExists, readFile, readDirectory, directoryExists, getDirectories } = ts.sys;
	const service = ts.createLanguageService({
		getCompilationSettings: () => cfg.options,
		getScriptFileNames: () => cfg.fileNames,
		getProjectReferences: () => cfg.projectReferences,
		getScriptVersion: f => String(versions.get(f) ?? 1),
		getScriptSnapshot: f => fileExists(f) ? ts.ScriptSnapshot.fromString(readFile(f)) : undefined,
		getCurrentDirectory: () => dir,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
		fileExists, readFile, readDirectory, directoryExists, getDirectories,
		useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
	});
	const programs = getProgram => new Set(Array.from({ length: 5 }, getProgram));
	const [first, ...more] = programs(() => service.getProgram());
	write(sharedConfig, config => config.include = ['src', 'more']);
	versions.set(sharedConfig, 2);
	const changed = service.getProgram();
	print('language service', { programsOfFiveCalls: 1 + more.length, ...describe(first), afterChange: changed !== first && describe(changed) });

	const watched = new Map();
	const timers = [];
	const watch = ts.createWatchProgram(ts.createWatchCompilerHost(appConfig, { noEmit: true }, {
		...ts.sys,
		watchFile(file, callback) {
			const entry = [file, callback];
			(watched.get(rel(file)) ?? watched.set(rel(file), new Set()).get(rel(file))).add(entry);
			return { close: () => watched.get(rel(file)).delete(entry) };
		},
		watchDirectory: () => ({ close() {} }),
		setTimeout: callback => timers.push(callback),
		clearTimeout() {},
		write() {},
	}, ts.createSemanticDiagnosticsBuilderProgram, () => {}, () => {}));
	const current = () => watch.getProgram().getProgram();
	const touch = file => {
		for (const [name, callback] of [...watched.get(rel(file)) ?? []]) callback(name, ts.FileWatcherEventKind.Changed, new Date());
		while (timers.length) timers.shift()?.();
	};
	const watchers = () => watched.get('shared/tsconfig.json')?.size ?? 0;
	const kept = programs(current);
	const answer = { programsOfFiveCalls: kept.size, watchers: watchers() };
	write(sharedConfig, config => config.include = ['src']);
	touch(sharedConfig);
	answer.afterChange = !kept.has(current()) && { ...describe(current()), ...read(current()) };
	write(appConfig, config => config.references = []);
	touch(appConfig);
	print('watch', { ...answer, afterRemoval: { ...describe(current()), ...read(current()) }, watchersAfterRemoval: watchers() });
	const edits = {
		'the missing reference alone': [appConfig, config => config.references = [{ path: '../missing' }]],
		'both references again': [appConfig, config => config.references = [{ path: '../shared' }, { path: '../missing' }]],
		'the referenced project is not composite': [sharedConfig, config => config.compilerOptions.composite = false],
	};
	print('watch: references change', Object.entries(edits).map(([name, [file, change]]) => {
		write(file, change);
		touch(file);
		return { name, ...read(current()) };
	}));
	watch.close();
	process.exit(0);
}

const extraExtension = '.foo';
const extraExtensionCell = `solution builder (${extraExtension} source)`;
/** cell → the flags of `tsc -b`. */
const builds = {
	[extraExtensionCell]: {},
	[`${extraExtensionCell} --declarationMap`]: { declarationMap: true },
	[`${extraExtensionCell} --noEmit`]: { noEmit: true },
};
// cell → files of stock's app program (the fixture's contract with stock).
const cells = {
	'tsc -p': ['app/src/main.ts', 'dist/lib/greet.d.ts'],
	'tsc -b': ['app/src/main.ts', 'dist/lib/greet.d.ts', 'lib/src/greet.ts'],
	'createProgram': ['app/src/main.ts', 'dist/lib/greet.d.ts'],
	'createProgram (no host)': ['app/src/main.ts', 'dist/lib/greet.d.ts'],
	'ls-plain': ['app/src/main.ts', 'dist/lib/greet.d.ts'],
	'ls-redirect': ['app/src/main.ts', 'lib/src/greet.ts'],
	'ls-redirect-disabled': ['app/src/main.ts', 'dist/lib/greet.d.ts'],
	[extraExtensionCell]: ['app/src/main.ts', 'dist/lib/greet.foo.d.ts', 'lib/src/greet.foo'],
	[`${extraExtensionCell} --declarationMap`]: ['app/src/main.ts', 'dist/lib/greet.foo.d.ts', 'lib/src/greet.foo'],
	[`${extraExtensionCell} --noEmit`]: ["Referenced project '/lib' may not disable emit."],
};

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-project-reference-redirect-')));
function fixture(cell, side) {
	const dir = path.join(root, `${cell.replace(/\W+/g, '-')}-${side}`);
	const [source, specifier] = builds[cell] ? [`greet${extraExtension}`, `greet${extraExtension}`] : ['greet.ts', 'greet'];
	const compilerOptions = name => ({
		composite: true, emitDeclarationOnly: true, outDir: `../dist/${name}`, tsBuildInfoFile: `../dist/${name}.tsbuildinfo`, rootDir: 'src',
		module: 'ESNext', moduleResolution: 'Bundler', target: 'ES2022', strict: true, types: [],
	});
	const files = {
		'lib/tsconfig.json': { compilerOptions: compilerOptions('lib'), include: ['src'] },
		[`lib/src/${source}`]: 'export function greet(name: string): string {\n\treturn `Hello, ${name}`;\n}\n',
		'app/tsconfig.json': {
			compilerOptions: { ...compilerOptions('app'), ...cell === 'ls-redirect-disabled' ? { disableSourceOfProjectReferenceRedirect: true } : {} },
			include: ['src'],
			references: [{ path: '../lib' }],
		},
		'app/src/main.ts': `import { greet } from '../../lib/src/${specifier}';\n\nexport const message: string = greet('world');\n`,
		// tsc -b emits it; every other cell reads the already-built upstream.
		...cell === 'tsc -b' || builds[cell] ? {} : { 'dist/lib/greet.d.ts': 'export declare function greet(name: string): string;\n' },
	};
	for (const [rel, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), typeof content === 'string' ? content : JSON.stringify(content));
	}
	return dir;
}
function run(tsPath, cell, side) {
	const dir = fixture(cell, side);
	const tsc = path.join(path.dirname(tsPath), 'tsc.js');
	const r = cell === 'tsc -p'
		? spawnSync(process.execPath, [tsc, '-p', path.join(dir, 'app', 'tsconfig.json'), '--listFilesOnly'], { encoding: 'utf8' })
		: cell === 'tsc -b'
		? spawnSync(process.execPath, [tsc, '-b', path.join(dir, 'app', 'tsconfig.json'), '--listFiles'], { encoding: 'utf8' })
		: builds[cell]
		? spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--solution-builder', tsPath, dir, extraExtension, JSON.stringify(builds[cell])], { encoding: 'utf8' })
		: spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', tsPath, dir, cell], { encoding: 'utf8' });
	if (r.status !== 0) return `exit ${r.status ?? r.signal}: ${(r.stdout + r.stderr).slice(-500)}`;
	if (cell.startsWith('tsc')) return JSON.stringify(relFiles(dir, r.stdout.split('\n').map(l => l.trim())));
	return r.stdout.split('\n').find(l => l.startsWith('[')) ?? `no result: ${r.stdout.slice(-500)}`;
}

let failed = 0;
for (const [cell, want] of Object.entries(cells)) {
	const stock = run(stockTs, cell, 'stock');
	const fork = run(forkTs, cell, 'fork');
	if (stock !== JSON.stringify(want)) {
		console.error(`FAIL ${cell}: stock no longer lists ${JSON.stringify(want)} — fixture is stale.\n${stock}`);
		failed++;
	} else if (fork !== stock) {
		console.error(`FAIL ${cell}: fork program files diverge from stock.\n--- stock ---\n${stock}\n--- fork ---\n${fork}`);
		failed++;
	} else {
		console.log(`ok ${cell} ${stock}`);
	}
}

// A solution: root → shared, app; app → shared, a missing one; shared → base.
function solution(name) {
	const dir = path.join(root, name);
	const config = (references, extra) => ({ compilerOptions: { composite: true, strict: true, types: [], outDir: 'dist', target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler' }, include: ['src'], references, ...extra });
	const files = {
		'tsconfig.json': { files: [], references: [{ path: './shared' }, { path: './app' }] },
		'base/tsconfig.json': config(undefined),
		'base/package.json': { name: 'base-package', types: './dist/src/base.d.ts' },
		'base/src/base.ts': 'export const base = 1;\n',
		'shared/tsconfig.json': config([{ path: '../base' }]),
		'shared/src/hello.ts': 'export function hello() { return 1; }\n',
		'shared/more/more.ts': 'export const more = 1;\n',
		'app/tsconfig.json': config([{ path: '../shared' }, { path: '../missing' }]),
		'app/package.json': { name: 'app', dependencies: { 'base-package': '*' } },
		'app/src/main.ts': 'import { hello } from "../../shared/src/hello";\nhello();\nimport "base-package";\n',
		'app/src/add.ts': 'base;\n',
	};
	for (const [rel, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), typeof content === 'string' ? content : JSON.stringify(content));
	}
	fs.mkdirSync(path.join(dir, 'node_modules'));
	fs.symlinkSync(path.join(dir, 'base'), path.join(dir, 'node_modules/base-package'), 'junction');
	return dir;
}
function answersAboutReferences(tsPath, side) {
	const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--references', tsPath, solution(`references-${side}`)], { encoding: 'utf8' });
	const answers = child.stdout.split('\n').filter(l => l.startsWith('[')).map(l => JSON.parse(l));
	if (child.status !== 0) answers.push(['exit', `${child.status ?? child.signal}: ${child.stderr.slice(-500)}`]);

	// tsserver with only hello.ts open: app has to be found through the solution.
	const dir = solution(`server-${side}`);
	const file = path.join(dir, 'shared/src/hello.ts');
	const add = path.join(dir, 'app/src/add.ts');
	const at = { file, line: 1, offset: 'export function h'.length };
	const requests = [
		['open', { file }], ['references', at], ['rename', at], ['fileReferences', { file }],
		['open', { file: add }], ['getCodeFixes', { file: add, startLine: 1, startOffset: 1, endLine: 1, endOffset: 5, errorCodes: [2304] }],
	];
	const server = spawnSync(process.execPath, [path.join(path.dirname(tsPath), 'tsserver.js'), '--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'], {
		encoding: 'utf8',
		input: requests.map(([command, args], i) => JSON.stringify({ seq: i + 1, type: 'request', command, arguments: args })).join('\n') + '\n',
	});
	const responses = server.stdout.split('\n').filter(l => l.startsWith('{')).map(l => JSON.parse(l)).filter(m => m.type === 'response' && m.command !== 'open');
	const rel = f => path.relative(dir, f).replaceAll('\\', '/');
	const place = ref => `${rel(ref.file)}:${ref.start.line}:${ref.start.offset}`;
	for (const { command, body, message } of responses) {
		answers.push([`tsserver ${command}`, message ?? (command === 'getCodeFixes' ? body.map(fix => fix.changes[0].textChanges.map(change => change.newText).join()) : body.refs?.map(place) ?? body.locs.map(l => `${rel(l.file)} x${l.locs.length}`)).sort()]);
	}
	return new Map(answers);
}
const wantAnswers = ['createProgram', 'createProgram without references', 'language service', 'watch', 'watch: references change', 'tsserver references', 'tsserver rename', 'tsserver fileReferences', 'tsserver getCodeFixes'];
const [stockAnswers, forkAnswers] = [[stockTs, 'stock'], [forkTs, 'fork']].map(args => answersAboutReferences(...args));
for (const name of wantAnswers) {
	const [stock, fork] = [stockAnswers, forkAnswers].map(answers => JSON.stringify(answers.get(name)));
	if (stock !== undefined && stock !== '[]' && fork === stock) {
		console.log(`ok ${name} ${stock.slice(0, 200)}`);
		continue;
	}
	console.error(`FAIL ${name}\n--- stock ---\n${stock ?? stockAnswers.get('exit')}\n--- fork ---\n${fork ?? forkAnswers.get('exit')}`);
	failed++;
}

// Imports of packages that are referenced projects: app → exp → base. "Add
// import" and completions, before anybody has built the packages and after.
function importsOfPackages(tsPath, side, built) {
	const dir = path.join(root, `packages-${side}-${built}`);
	const config = (...references) => ({ compilerOptions: { composite: true, strict: true, types: [], outDir: 'dist', target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler' }, include: ['src'], references: references.map(name => ({ path: `../${name}` })) });
	const names = ['base', 'expIndex', 'expMore', 'expSub'];
	const files = {
		// `base`: a `types` entry, a reference of a reference, and exported again by another package.
		'base/tsconfig.json': config(),
		'base/package.json': { name: 'base-package', types: './dist/src/base.d.ts' },
		'base/src/base.ts': 'export const base = 1;\n',
		'exp/tsconfig.json': config('base'),
		'exp/package.json': { name: '@w/exp', exports: { '.': { types: './dist/src/index.d.ts' }, './sub/*': { types: './dist/src/sub/*.d.ts' } } },
		'exp/src/index.ts': 'export const expIndex = 1;\nexport * from "./more";\nexport * from "base-package";\n',
		'exp/src/more.ts': 'export const expMore = 1;\n',
		'exp/src/sub/one.ts': 'export const expSub = 1;\n',
		'app/tsconfig.json': config('exp'),
		'app/package.json': { name: 'app', dependencies: { 'base-package': '*', '@w/exp': '*' } },
		'app/src/main.ts': 'import "base-package";\nimport "@w/exp";\nimport "@w/exp/sub/one";\n',
		'app/src/add.ts': `${names.join(';\n')};\n`,
		...built && {
			'base/dist/src/base.d.ts': 'export declare const base = 1;\n',
			'exp/dist/src/index.d.ts': 'export declare const expIndex = 1;\nexport * from "./more";\nexport * from "base-package";\n',
			'exp/dist/src/more.d.ts': 'export declare const expMore = 1;\n',
			'exp/dist/src/sub/one.d.ts': 'export declare const expSub = 1;\n',
		},
	};
	for (const [rel, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), typeof content === 'string' ? content : JSON.stringify(content));
	}
	fs.mkdirSync(path.join(dir, 'node_modules/@w'), { recursive: true });
	fs.symlinkSync(path.join(dir, 'base'), path.join(dir, 'node_modules/base-package'), 'junction');
	fs.symlinkSync(path.join(dir, 'exp'), path.join(dir, 'node_modules/@w/exp'), 'junction');
	const file = path.join(dir, 'app/src/add.ts');
	const requests = [
		['configure', { preferences: { includeCompletionsForModuleExports: true, includeCompletionsWithInsertText: true } }], ['open', { file }],
		...names.flatMap((name, i) => [
			['getCodeFixes', { file, startLine: i + 1, startOffset: 1, endLine: i + 1, endOffset: name.length + 1, errorCodes: [2304] }],
			['completionInfo', { file, line: i + 1, offset: name.length + 1 }],
		]),
	];
	// The answers go to a file: tsserver exits when its input ends, and a pipe would lose the rest.
	const output = path.join(dir, 'answers.txt'), fd = fs.openSync(output, 'w');
	spawnSync(process.execPath, [path.join(path.dirname(tsPath), 'tsserver.js'), '--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'], {
		stdio: ['pipe', fd, 'ignore'],
		input: requests.map(([command, args], i) => JSON.stringify({ seq: i + 1, type: 'request', command, arguments: args })).join('\n') + '\n',
	});
	fs.closeSync(fd);
	const responses = fs.readFileSync(output, 'utf8').split('\n').filter(l => l.startsWith('{')).map(l => JSON.parse(l)).filter(m => m.type === 'response');
	const answers = command => responses.filter(m => m.command === command).map(m => m.body ?? m.message);
	const fixes = answers('getCodeFixes'), completions = answers('completionInfo');
	return Object.fromEntries(names.map((name, i) => [name, {
		fixes: fixes[i]?.map?.(fix => fix.description) ?? fixes[i],
		completions: completions[i]?.entries?.filter(entry => entry.name === name && entry.hasAction).map(entry => entry.source) ?? completions[i],
	}]));
}
const packageCells = [false, true];
for (const built of packageCells) {
	const stock = importsOfPackages(stockTs, 'stock', built), fork = importsOfPackages(forkTs, 'fork', built);
	const asStock = JSON.stringify(stock.base.fixes) === '["Add import from \\"base-package\\"","Add import from \\"@w/exp\\""]';
	// TypeScript 7: no path into the sources of another package (ts7-import-fix-list),
	// and a completion for each package that exports the name.
	stock.expMore.fixes = stock.expMore.fixes.filter(fix => fix.includes('@w/exp'));
	stock.base.completions = ['base-package', '@w/exp'];
	const name = `imports of referenced packages, ${built ? 'built' : 'not built'}`;
	if (asStock && JSON.stringify(stock) === JSON.stringify(fork)) {
		console.log(`ok ${name}`);
		continue;
	}
	console.error(`FAIL ${name}\n--- stock ---\n${JSON.stringify(stock)}\n--- fork ---\n${JSON.stringify(fork)}`);
	failed++;
}

fs.rmSync(root, { recursive: true, force: true });
const total = Object.keys(cells).length + wantAnswers.length + packageCells.length;
if (failed) {
	console.error(`FAIL: ${failed}/${total} project-reference cells diverged`);
	process.exit(1);
}
console.log(`PASS: all ${total} project-reference cells match stock`);
