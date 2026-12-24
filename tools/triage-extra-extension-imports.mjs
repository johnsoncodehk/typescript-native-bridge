#!/usr/bin/env node
/**
 * Witness: `import X from './Comp.vue'` resolves to the file only where the
 * host's own module resolution takes it there. A `.vue` file among the root
 * files is no reason: for typescript-eslint (`extraFileExtensions` and
 * TypeScript's own resolution) the import is the one of the `*.vue` shim, or
 * TS2307 without a shim, in TypeScript 6 and 7. The bridge resolved it to the
 * file, whose text was the raw component before it was linted (type `boolean`
 * for `… < /script>/ …`) and its script after.
 *
 * Both kinds of typescript-eslint's programs are built as its typescript-estree
 * does; each answer is asked for before and after `Comp.vue` was linted. The
 * resolving hosts stand for Volar's: vue-tsc, the tsserver plugin, svelte-check.
 *
 * All of them set `allowNonTsExtensions`. Without it a `.vue` root file is refused
 * (TS6054), as `tsc` does; the bridge read the component as TypeScript.
 *
 *   node tools/triage-extra-extension-imports.mjs [another typescript.js]
 * Exit: 0 = PASS, 1 = FAIL.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '..');
const ts = createRequire(import.meta.url)(process.argv[2] ?? path.join(repoRoot, 'lib', 'typescript.js'));

const script = 'export const kind = "sfc" as const;\nexport default { name: "Comp" };\n';
const component = `<template>\n\t<p>text</p>\n</template>\n\n<script lang="ts">\n${script}</script>\n\n<style>\n/* a */\n</style>\n`;
const extraFileExtensions = [{ extension: '.vue', isMixedContent: true, scriptKind: ts.ScriptKind.Deferred }];

function createFixture(shim) {
	const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tnb-extra-extension-imports-')).replace(/\\/g, '/');
	const write = (name, text) => fs.writeFileSync(`${root}/${name}`, text);
	write('main.ts', 'import X, { kind } from "./Comp.vue";\nexport const x = X, k = kind;\n');
	write('Comp.vue', component);
	if (shim) write('shim.d.ts', 'declare module "*.vue" {\n\texport const kind: "shim";\n\tconst component: { shim: true };\n\texport default component;\n}\n');
	write('tsconfig.json', JSON.stringify({
		compilerOptions: { target: 'es2022', module: 'esnext', moduleResolution: 'bundler', strict: true, noEmit: true, types: [] },
		include: ['*.ts', '*.vue'],
	}));
	return root;
}

function answer(program, root) {
	const checker = program.getTypeChecker();
	const main = program.getSourceFile(`${root}/main.ts`);
	const { name, namedBindings } = main.statements[0].importClause;
	return JSON.stringify({
		default: checker.typeToString(checker.getTypeAtLocation(name)),
		kind: checker.typeToString(checker.getTypeAtLocation(namedBindings.elements[0].name)),
		errors: program.getSemanticDiagnostics(main).map(d => `TS${d.code}`),
	});
}

/** `parserOptions.project`: a watch program; the linted file has the text that the parser gives. */
function lintProject(root) {
	let linted, code;
	const watchers = new Map();
	const watchFile = (fileName, callback) => {
		const callbacks = watchers.get(fileName) ?? watchers.set(fileName, new Set()).get(fileName);
		callbacks.add(callback);
		return { close: () => callbacks.delete(callback) };
	};
	const host = ts.createWatchCompilerHost(`${root}/tsconfig.json`, { allowNonTsExtensions: true }, ts.sys, ts.createAbstractBuilder, () => {}, () => {});
	const { readFile } = host;
	host.readFile = (fileName, encoding) => fileName === linted ? code : readFile(fileName, encoding);
	host.extraFileExtensions = extraFileExtensions;
	host.trace = () => {};
	host.watchFile = watchFile;
	host.watchDirectory = () => ({ close() {} });
	host.setTimeout = undefined;
	const watch = ts.createWatchProgram(host);
	return (fileName, text) => {
		[linted, code] = [`${root}/${fileName}`, text];
		for (const callback of [...watchers.get(linted) ?? []]) callback(linted, ts.FileWatcherEventKind.Changed);
		return watch.getProgram().getProgram();
	};
}

/** `parserOptions.projectService`: tsserver's project service without plugins. */
function lintProjectService(root) {
	const none = () => ({ close() {} });
	const service = new ts.server.ProjectService({
		host: { ...ts.sys, watchFile: none, watchDirectory: none, setTimeout() {}, clearTimeout() {}, setImmediate() {}, clearImmediate() {} },
		cancellationToken: { isCancellationRequested: () => false },
		logger: { close() {}, endGroup() {}, getLogFileName() {}, hasLevel: () => false, info() {}, loggingEnabled: () => false, msg() {}, perftrc() {}, startGroup() {} },
		session: undefined,
		useInferredProjectPerProjectRoot: false,
		useSingleInferredProject: false,
	});
	service.setHostConfiguration({ extraFileExtensions });
	return (fileName, text) => {
		const file = `${root}/${fileName}`;
		service.openClientFile(file, text, ts.ScriptKind.TS);
		return service.getDefaultProjectForFile(file, /*ensureProject*/ true).getLanguageService().getProgram();
	};
}

/** Volar's resolution in short: the import of a `.vue` file is that file. */
function resolve(name, containingFile, options) {
	const file = path.posix.resolve(path.posix.dirname(containingFile), name);
	return name.endsWith('.vue') && fs.existsSync(file)
		? { resolvedFileName: file, extension: '.ts', isExternalLibraryImport: false }
		: ts.resolveModuleName(name, containingFile, options, ts.sys).resolvedModule;
}
const resolvers = {
	resolveModuleNames: { resolveModuleNames: (names, containingFile, _reused, _redirected, options) => names.map(name => resolve(name, containingFile, options)) },
	resolveModuleNameLiterals: { resolveModuleNameLiterals: (literals, containingFile, _redirected, options) => literals.map(literal => ({ resolvedModule: resolve(literal.text, containingFile, options) })) },
};

function parseConfig(root) {
	const fileName = `${root}/tsconfig.json`;
	const { config } = ts.readConfigFile(fileName, ts.sys.readFile);
	const { options, fileNames } = ts.parseJsonConfigFileContent(config, ts.sys, root, {}, fileName, undefined, extraFileExtensions);
	return { options: { ...options, allowNonTsExtensions: true }, fileNames };
}

function createProgram(root, resolver) {
	const { options, fileNames } = parseConfig(root);
	const host = Object.assign(ts.createCompilerHost(options), resolver);
	const { getSourceFile } = host;
	host.getSourceFile = (fileName, target, ...rest) => fileName.endsWith('.vue') ? ts.createSourceFile(fileName, script, target, /*setParentNodes*/ true, ts.ScriptKind.TS) : getSourceFile(fileName, target, ...rest);
	return ts.createProgram(fileNames, options, host);
}

function createLanguageServiceProgram(root, resolver) {
	const { options, fileNames } = parseConfig(root);
	return ts.createLanguageService({
		getCompilationSettings: () => options,
		getScriptFileNames: () => fileNames,
		getScriptVersion: () => '1',
		getScriptKind: fileName => fileName.endsWith('.vue') ? ts.ScriptKind.TS : ts.ScriptKind.Unknown,
		getScriptSnapshot: fileName => ts.ScriptSnapshot.fromString(fileName.endsWith('.vue') ? script : ts.sys.readFile(fileName) ?? ''),
		getCurrentDirectory: () => root,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
		fileExists: ts.sys.fileExists,
		readFile: ts.sys.readFile,
		...resolver,
	}).getProgram();
}

/** `tsc -p` with a `.vue` file in `files`. */
function refusedRoot(root) {
	const fileName = `${root}/tsconfig.files.json`;
	fs.writeFileSync(fileName, JSON.stringify({ extends: './tsconfig.json', include: [], files: ['main.ts', 'Comp.vue'] }));
	const { options, fileNames } = ts.getParsedCommandLineOfConfigFile(fileName, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
	const program = ts.createProgram(fileNames, options);
	return JSON.stringify({ errors: program.getOptionsDiagnostics().map(d => `TS${d.code}`), hasFile: !!program.getSourceFile(`${root}/Comp.vue`) });
}

const unresolved = JSON.stringify({ default: 'any', kind: 'any', errors: ['TS2307'] });
const ofShim = JSON.stringify({ default: '{ shim: true; }', kind: '"shim"', errors: [] });
const ofFile = JSON.stringify({ default: '{ name: string; }', kind: '"sfc"', errors: [] });
let failed = false;
for (const shim of [false, true]) {
	const root = createFixture(shim);
	const mainText = fs.readFileSync(`${root}/main.ts`, 'utf8');
	const check = (name, actual, expected) => {
		if (actual !== expected) failed = true;
		console.log(`${actual === expected ? 'ok  ' : 'FAIL'} [${shim ? 'shim' : 'no shim'}] ${name}: ${actual}${actual === expected ? '' : `, expected ${expected}`}`);
	};
	const expected = shim ? ofShim : unresolved;
	// The first program of the process: an extension that one program lets in stays known to the bridge's session.
	if (!shim) check('a root file without allowNonTsExtensions', refusedRoot(root), JSON.stringify({ errors: ['TS6054'], hasFile: false }));
	for (const lint of [lintProject, lintProjectService]) {
		const program = lint(root);
		check(`${lint.name}, first`, answer(program('main.ts', mainText), root), expected);
		program('Comp.vue', script);
		check(`${lint.name}, after Comp.vue`, answer(program('main.ts', mainText), root), expected);
	}
	check('createProgram', answer(createProgram(root), root), expected);
	for (const [name, resolver] of Object.entries(resolvers)) {
		check(`createProgram with ${name}`, answer(createProgram(root, resolver), root), ofFile);
		check(`language service with ${name}`, answer(createLanguageServiceProgram(root, resolver), root), ofFile);
	}
	fs.rmSync(root, { recursive: true, force: true });
}
console.log(failed ? 'FAIL' : 'PASS: an import reaches a file of an extra extension only through the host\'s own resolution');
process.exit(failed ? 1 : 0);
