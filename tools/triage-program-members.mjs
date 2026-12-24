#!/usr/bin/env node
/**
 * Every member of stock's program object and of the files that it lists, asked on
 * one project with imports, a missing module, an untyped JS package, a missing
 * project reference and a referenced package (its outputs, then its sources): the
 * tsgo-backed program gives stock's answer, or one of the differences listed with
 * their reason below. A member of
 * stock's object without a question fails, so a new TypeScript version cannot add
 * one that is answered with a guess. A name that is no member is undefined, so a
 * program can be awaited and asked what it has.
 *
 * Usage: STOCK_TSSERVER_PATH=<typescript@6 lib/tsserver.js> node tools/triage-program-members.mjs
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv[2] === '--child') {
	const [tsPath, dir, sources] = process.argv.slice(3);
	const ts = createRequire(import.meta.url)(tsPath);
	const at = name => path.join(dir, name).replaceAll('\\', '/');
	const libFolder = path.dirname(fs.realpathSync(tsPath)).replaceAll('\\', '/');
	const relative = text => text.replaceAll(libFolder, '<lib>').replaceAll(dir.replaceAll('\\', '/'), '.').replace(/^\.\/(?=.)/, '');

	const parsed = ts.getParsedCommandLineOfConfigFile(at('tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
	const written = [];
	const host = ts.createCompilerHost(parsed.options);
	host.getCurrentDirectory = () => dir.replaceAll('\\', '/');
	host.useSourceOfProjectReferenceRedirect = () => !!sources;
	host.writeFile = name => written.push(relative(name));
	ts.performance.enable();
	const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options, projectReferences: parsed.projectReferences, host, configFileParsingDiagnostics: parsed.errors });
	// Before anything asks for one of them by its name.
	const listed = program.getSourceFiles().filter(file => ['src/main.ts', 'src/util.ts', 'src/plain.js', 'src/globals.d.ts', 'src/data.json'].includes(relative(file.fileName)));
	const main = program.getSourceFile(at('src/main.ts'));
	const js = program.getSourceFile(at('src/plain.js'));
	const linked = program.getSourceFile(at(sources ? 'packages/linked/src/index.ts' : 'packages/linked/dist/index.d.ts'));
	const specifiers = main.imports;
	const wrote = result => ({ ...result, written: written.splice(0).sort() });
	const sorted = calls => calls.sort((a, b) => `${a}` < `${b}` ? -1 : 1);

	// How each member is asked.
	const questions = {
		directoryExists: p => ['src', 'nothing'].map(name => p.directoryExists(at(name))),
		emit: p => wrote(p.emit()),
		emitBuildInfo: p => wrote(p.emitBuildInfo()),
		fileExists: p => ['src/main.ts', 'nothing.ts'].map(name => p.fileExists(at(name))),
		forEachResolvedModule: p => {
			const seen = [];
			p.forEachResolvedModule((resolution, name, mode, file) => { seen.push([file, name, mode, resolution]); });
			const ofFile = [];
			p.forEachResolvedModule((resolution, name, mode, file) => { ofFile.push([file, name, mode, resolution]); }, main);
			return { seen: sorted(seen), ofFile: sorted(ofFile) };
		},
		forEachResolvedProjectReference: p => {
			const seen = [];
			p.forEachResolvedProjectReference(ref => { seen.push(ref.sourceFile.fileName); });
			return seen;
		},
		forEachResolvedTypeReferenceDirective: p => {
			const seen = [];
			p.forEachResolvedTypeReferenceDirective((resolution, name, mode, file) => { seen.push([file, name, mode, resolution]); });
			return seen;
		},
		getAutomaticTypeDirectiveNames: p => p.getAutomaticTypeDirectiveNames(),
		getAutomaticTypeDirectiveResolutions: p => p.getAutomaticTypeDirectiveResolutions(),
		getBindAndCheckDiagnostics: p => p.getBindAndCheckDiagnostics(main),
		getCachedSemanticDiagnostics: p => (p.getSemanticDiagnostics(main), p.getCachedSemanticDiagnostics(main)),
		getCanonicalFileName: p => p.getCanonicalFileName('/A/b.ts') === (ts.sys.useCaseSensitiveFileNames ? '/A/b.ts' : '/a/b.ts'),
		getClassifiableNames: p => p.getClassifiableNames(),
		getCommonSourceDirectory: p => p.getCommonSourceDirectory(),
		getCompilerOptions: p => p.getCompilerOptions().outDir,
		getCompilerOptionsForFile: p => [main, linked].map(file => p.getCompilerOptionsForFile(file).outDir),
		getConfigFileParsingDiagnostics: p => p.getConfigFileParsingDiagnostics(),
		getCurrentDirectory: p => p.getCurrentDirectory(),
		getCurrentPackagesMap: p => p.getCurrentPackagesMap(),
		getDeclarationDiagnostics: p => p.getDeclarationDiagnostics(main),
		getDefaultResolutionModeForFile: p => [main, js, linked].map(file => p.getDefaultResolutionModeForFile(file)),
		getEmitModuleFormatOfFile: p => [main, js, linked].map(file => p.getEmitModuleFormatOfFile(file)),
		getEmitSyntaxForUsageLocation: p => specifiers.map(specifier => p.getEmitSyntaxForUsageLocation(main, specifier)),
		getFileIncludeReasons: p => p.getFileIncludeReasons(),
		getFileProcessingDiagnostics: p => p.getFileProcessingDiagnostics()?.length,
		getFilesByNameMap: p => new Set([...p.getFilesByNameMap().values()].filter(Boolean)),
		getGlobalDiagnostics: p => p.getGlobalDiagnostics(),
		getGlobalTypingsCacheLocation: p => p.getGlobalTypingsCacheLocation?.(),
		getIdentifierCount: p => p.getIdentifierCount() > 0,
		getImpliedNodeFormatForEmit: p => [main, js, linked].map(file => p.getImpliedNodeFormatForEmit(file)),
		getInstantiationCount: p => p.getInstantiationCount() > 0,
		getLibFileFromReference: p => [...main.libReferenceDirectives, { fileName: 'nothing' }].map(ref => p.getLibFileFromReference(ref)),
		getMissingFilePaths: p => p.getMissingFilePaths(),
		getModeForResolutionAtIndex: p => specifiers.map((_, i) => p.getModeForResolutionAtIndex(main, i)),
		getModeForUsageLocation: p => specifiers.map(specifier => p.getModeForUsageLocation(main, specifier)),
		getModuleResolutionCache: p => !!p.getModuleResolutionCache(),
		getNodeCount: p => p.getNodeCount() > 0,
		getOptionsDiagnostics: p => p.getOptionsDiagnostics(),
		getProgramDiagnostics: p => p.getProgramDiagnostics(main),
		getProgramDiagnosticsContainer: p => !!p.getProgramDiagnosticsContainer(),
		getProjectReferences: p => p.getProjectReferences(),
		getRedirectFromOutput: p => ['out/src/util.d.ts', 'packages/linked/dist/index.d.ts'].map(name => p.getRedirectFromOutput(ts.toPath(at(name), '', p.getCanonicalFileName))),
		getRedirectFromSourceFile: p => ['src/util.ts', 'packages/linked/src/index.ts'].map(name => p.getRedirectFromSourceFile(at(name))),
		getRelationCacheSizes: p => p.getRelationCacheSizes().assignable > 0,
		getResolvedModule: p => [...specifiers.map(specifier => specifier.text), 'nothing'].map(name => p.getResolvedModule(main, name, p.getModeForUsageLocation(main, specifiers[0]))),
		getResolvedModuleFromModuleSpecifier: p => specifiers.map(specifier => p.getResolvedModuleFromModuleSpecifier(specifier, main)),
		getResolvedProjectReferenceByPath: p => ['tsconfig.json', 'packages/linked/tsconfig.json', 'packages/gone/tsconfig.json'].map(name => p.getResolvedProjectReferenceByPath(ts.toPath(at(name), '', p.getCanonicalFileName))?.sourceFile),
		getResolvedProjectReferences: p => p.getResolvedProjectReferences()?.map(ref => ref && [ref.sourceFile, ref.commandLine.fileNames]),
		getResolvedTypeReferenceDirective: p => ['directive', 'nothing'].map(name => p.getResolvedTypeReferenceDirective(main, name, p.getDefaultResolutionModeForFile(main))),
		getResolvedTypeReferenceDirectiveFromTypeReferenceDirective: p => main.typeReferenceDirectives.map(ref => p.getResolvedTypeReferenceDirectiveFromTypeReferenceDirective(ref, main)),
		getRootFileNames: p => p.getRootFileNames(),
		getSemanticDiagnostics: p => p.getSemanticDiagnostics(main),
		getSourceFile: p => ['src/main.ts', 'packages/linked/src/index.ts', 'packages/linked/dist/index.d.ts', 'nothing.ts'].map(name => p.getSourceFile(at(name))),
		getSourceFileByPath: p => ['src/main.ts', 'packages/linked/src/index.ts', 'packages/linked/dist/index.d.ts', 'nothing.ts'].map(name => p.getSourceFileByPath(ts.toPath(at(name), '', p.getCanonicalFileName))),
		getSourceFileFromReference: p => main.referencedFiles.map(ref => p.getSourceFileFromReference(main, ref)),
		getSourceFiles: p => p.getSourceFiles(),
		getSuggestionDiagnostics: p => p.getSuggestionDiagnostics(js),
		getSymbolCount: p => p.getSymbolCount() > 0,
		getSymlinkCache: p => p.getSymlinkCache().getSymlinkedDirectories(),
		getSyntacticDiagnostics: p => p.getSyntacticDiagnostics(js),
		getTypeChecker: p => !!p.getTypeChecker(),
		getTypeCount: p => p.getTypeCount() > 0,
		isEmittedFile: p => ['src/out/src/main.js', 'out/src/main.js', 'src/main.ts'].map(name => p.isEmittedFile(at(name))),
		isSourceFileDefaultLibrary: p => p.getSourceFiles().filter(file => p.isSourceFileDefaultLibrary(file)),
		isSourceFileFromExternalLibrary: p => p.getSourceFiles().filter(file => p.isSourceFileFromExternalLibrary(file)),
		isSourceOfProjectReferenceRedirect: p => ['src/util.ts', 'packages/linked/src/index.ts'].map(name => p.isSourceOfProjectReferenceRedirect(at(name))),
		packageBundlesTypes: p => ['typed', 'untyped'].map(name => p.packageBundlesTypes(name)),
		readFile: p => p.readFile(at('src/util.ts')),
		realpath: p => p.realpath(at('src/util.ts')),
		redirectTargetsMap: p => p.redirectTargetsMap,
		resolvedLibReferences: p => p.resolvedLibReferences && [...p.resolvedLibReferences.keys()].sort(),
		resolvedModules: p => p.resolvedModules,
		resolvedTypeReferenceDirectiveNames: p => p.resolvedTypeReferenceDirectiveNames,
		shouldTransformImportCall: p => [main, js, linked].map(file => p.shouldTransformImportCall(file)),
		sourceFileToPackageName: p => p.sourceFileToPackageName,
		structureIsReused: p => p.structureIsReused,
		typesPackageExists: p => ['auto', 'nothing'].map(name => p.typesPackageExists(name)),
		useCaseSensitiveFileNames: p => p.useCaseSensitiveFileNames(),
		usesUriStyleNodeCoreModules: p => p.usesUriStyleNodeCoreModules,
		writeFile: p => (p.writeFile(at('x.txt'), ''), written.splice(0)),
	};

	// tsgo does not keep the places where it looked for a module.
	const notKept = new Set(['failedLookupLocations', 'affectingLocations']);
	const show = (value, depth = 0) => {
		if (typeof value === 'string') return relative(value);
		if (value === undefined || value === null) return null;
		if (typeof value !== 'object') return typeof value === 'function' ? 'function' : value;
		if (value.kind === ts.SyntaxKind.SourceFile) return `file ${relative(value.fileName)}`;
		if (depth > 8) return '…';
		if (value.messageText !== undefined) return `TS${value.code} ${value.file ? relative(value.file.fileName) : ''}:${value.start ?? ''} ${relative(ts.flattenDiagnosticMessageText(value.messageText, ' '))}`;
		if (Array.isArray(value)) return value.map(v => show(v, depth + 1));
		if (value instanceof Set) return [...value].map(v => show(v, depth + 1)).sort();
		if (typeof value.forEach === 'function') {
			const entries = [];
			value.forEach((v, key, mode) => entries.push([show(key), ...(typeof mode === 'number' ? [mode] : []), show(v, depth + 1)]));
			return entries.sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);
		}
		return Object.fromEntries(Object.entries(value).filter(([k, v]) => v !== undefined && !notKept.has(k)).sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => [relative(k), show(v, depth + 1)]));
	};
	const members = Object.keys(program);
	console.log(JSON.stringify(['no member', ['then', 'getProgramm'].map(name => [name in program, typeof program[name], name in program.getTypeChecker(), typeof program.getTypeChecker()[name]])]));
	for (const member of new Set([...members, ...Object.keys(questions)])) {
		let answer;
		try {
			answer = !questions[member] ? 'no question' : !members.includes(member) ? 'no such member' : show(questions[member](program));
		}
		catch (e) {
			answer = `threw ${String(e.message).split('\n')[0]}`;
		}
		console.log(JSON.stringify([member, answer]));
	}
	// What `tsc --diagnostics` adds up as the total time.
	console.log(JSON.stringify(['phases with a time', ['Program', 'Check', 'Emit'].filter(phase => ts.performance.getDuration(phase) > 0)]));
	// The same for every member of the files that the program lists.
	const node = value => value && ts.SyntaxKind[value.kind];
	const askFile = {
		forEachChild: file => { const kinds = []; file.forEachChild(child => { kinds.push(node(child)); }); return kinds; },
		getChildAt: file => node(file.getChildAt(0)),
		getChildren: file => file.getChildren().map(node),
		getFirstToken: file => node(file.getFirstToken()),
		getLastToken: file => node(file.getLastToken()),
		getLineAndCharacterOfPosition: file => file.getLineAndCharacterOfPosition(5),
		getLineEndOfPosition: file => file.getLineEndOfPosition(0),
		getNamedDeclarations: file => [...file.getNamedDeclarations().keys()],
		getPositionOfLineAndCharacter: file => file.getPositionOfLineAndCharacter(0, 1),
		getSourceFile: file => file.getSourceFile() === file,
		// Computed when somebody asks.
		lineMap: file => (file.getLineStarts(), file.lineMap),
		update: file => typeof file.update,
	};
	const showMember = value => value && typeof value === 'object'
		? node(value) ?? (value.escapedName ? relative(value.escapedName) : Array.isArray(value) ? value.map(showMember) : value instanceof Map ? [...value.keys()].map(show).sort() : show(value))
		: show(value);
	for (const file of listed) {
		const names = new Set(Object.keys(file));
		for (let o = Object.getPrototypeOf(file); o && o !== Object.prototype; o = Object.getPrototypeOf(o)) Object.getOwnPropertyNames(o).forEach(name => names.add(name));
		// The binder's numbers and its links between nodes, and what is computed when somebody asks for something else.
		['id', 'endFlowNode', 'nextContainer', 'modifierFlagsCache', 'additionalSyntacticDiagnostics'].forEach(name => names.delete(name));
		const ask = (name, question) => {
			let answer;
			try {
				answer = showMember(question(file));
			}
			catch (e) {
				answer = `threw ${String(e.message).split('\n')[0]}`;
			}
			console.log(JSON.stringify([`${relative(file.fileName)}: ${name}`, answer]));
		};
		for (const name of names) ask(name, askFile[name] ?? (() => typeof file[name] === 'function' && name !== 'constructor' && name !== 'setExternalModuleIndicator' ? file[name]() : file[name]));
		const checker = program.getTypeChecker();
		ask('exports', () => {
			const symbol = checker.getSymbolAtLocation(file);
			return symbol && checker.getExportsOfModule(symbol).map(symbol => symbol.name).sort();
		});
		ask('in scope', () => checker.getSymbolsInScope(file, ts.SymbolFlags.Value).map(symbol => symbol.name).filter(name => ['Old', 'Main', 'someGlobal', 'util', 'wrong'].includes(name)).sort());
	}
	process.exit(0);
}

if (!process.env.STOCK_TSSERVER_PATH) throw new Error('STOCK_TSSERVER_PATH is required');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-program-members-')));
const files = {
	'tsconfig.json': {
		compilerOptions: { target: 'es2022', lib: ['es5'], module: 'esnext', moduleResolution: 'bundler', rootDir: '.', outDir: 'out', declaration: true, sourceMap: true, strict: true, allowJs: true, resolveJsonModule: true, noUnusedLocals: true, types: ['auto'] },
		include: ['src'],
		references: [{ path: 'packages/linked' }, { path: 'packages/gone' }],
	},
	'src/main.ts': [
		'/// <reference path="./globals.d.ts" />',
		'/// <reference types="directive" />',
		'/// <reference lib="es2015.symbol" />',
		'import { util } from "./util";',
		'import { typed } from "typed";',
		'import untyped from "untyped";',
		'import missing from "./missing";',
		'import { notInstalled } from "not-installed";',
		'import data from "./data.json";',
		'import { linked } from "linked";',
		'import { readFileSync } from "node:fs";',
		'export class Main { value = [util, typed, untyped, missing, notInstalled, data, linked, readFileSync]; }',
		'export const wrong: string = 1;',
	].join('\n') + '\n',
	'src/util.ts': 'export const util = 1;\n',
	'src/plain.js': 'const typed = require("typed");\nfunction Old() {}\nOld.prototype.m = function () {};\nmodule.exports = { Old, typed };\n',
	'src/globals.d.ts': 'declare const someGlobal: number;\n',
	'src/data.json': '{ "a": 1 }\n',
	'packages/linked/package.json': { name: 'linked', version: '5.0.0', types: './dist/index.d.ts' },
	'packages/linked/tsconfig.json': { compilerOptions: { composite: true, module: 'commonjs', rootDir: 'src', outDir: 'dist', types: [] }, include: ['src'] },
	'packages/linked/src/index.ts': 'export const linked: number = 1;\n',
	'packages/linked/dist/index.d.ts': 'export declare const linked: number;\n',
	'node_modules/typed/package.json': { name: 'typed', version: '1.0.0', main: './index.js', types: './index.d.ts' },
	'node_modules/typed/index.d.ts': 'export declare const typed: number;\n',
	'node_modules/untyped/package.json': { name: 'untyped', version: '2.0.0', main: './index.js' },
	'node_modules/untyped/index.js': 'module.exports = 1;\n',
	'node_modules/@types/auto/package.json': { name: '@types/auto', version: '3.0.0', types: 'index.d.ts' },
	'node_modules/@types/auto/index.d.ts': 'declare const auto: number;\n',
	'node_modules/@types/directive/package.json': { name: '@types/directive', version: '4.0.0', types: 'index.d.ts' },
	'node_modules/@types/directive/index.d.ts': 'declare const directive: number;\n',
};
function answers(side, lib, sources) {
	const dir = path.join(root, side + sources);
	for (const [name, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
		fs.writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
	}
	fs.symlinkSync(path.join(dir, 'packages/linked'), path.join(dir, 'node_modules/linked'), 'junction');
	const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', path.join(lib, 'typescript.js'), dir, sources], { encoding: 'utf8' });
	if (child.status !== 0) console.error(`${side}: exit ${child.status ?? child.signal}\n${child.stderr.slice(-2000)}`);
	return new Map(child.stdout.split('\n').filter(l => l.startsWith('[')).map(l => JSON.parse(l)));
}
// The answer of the fork where it is not stock's, and why.
const differs = {
	// The host's answer; stock has the member only where it reads the sources of references.
	directoryExists: () => [true, false],
	// Reading the sources of references, stock keeps every folder it looked at; the others are no links.
	getSymlinkCache: links => links.filter(([folder]) => folder === 'node_modules/linked/'),
	// "Not kept": the caller computes it, or asks elsewhere.
	getModuleResolutionCache: () => false,
	getCachedSemanticDiagnostics: () => null,
	resolvedLibReferences: () => null,
	// Only TypeScript's own test harness reads the parsed source maps.
	emit: answer => ({ ...answer, sourceMaps: [] }),
	// TypeScript 7 does not take a function with a prototype for a class in JavaScript.
	getClassifiableNames: names => names.filter(name => name !== 'Old'),
	// Stock reads the package.json only for the files of packages, unless the module resolution depends on it.
	...Object.fromEntries(['main.ts', 'util.ts', 'globals.d.ts', 'plain.js'].map(name => [`src/${name}: impliedNodeFormat`, () => 1])),
	// TypeScript 7 has a symbol for a CommonJS file too. That of `module.exports = {…}` has no exports.
	'src/plain.js: exports': () => [],
};
let failed = 0, asked = 0;
// The files of a referenced project are its outputs, or its sources as in an editor.
for (const sources of ['', 'sources']) {
	const stock = answers('stock', path.dirname(process.env.STOCK_TSSERVER_PATH), sources);
	const fork = answers('fork', path.resolve(import.meta.dirname, '../lib'), sources);
	for (const [member, answer] of stock) {
		asked++;
		const want = JSON.stringify(member in differs ? differs[member](answer) : answer), got = JSON.stringify(fork.get(member) ?? null);
		if (want === got && answer !== 'no question') continue;
		failed++;
		console.error(`FAIL ${member} ${sources && '(sources)'}\n  stock ${want}\n  fork  ${got}`);
	}
}
fs.rmSync(root, { recursive: true, force: true });
if (failed || !asked) {
	console.error(`FAIL ${failed} of ${asked} answers`);
	process.exit(1);
}
console.log(`PASS: ${asked} answers`);
