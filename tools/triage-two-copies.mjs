#!/usr/bin/env node
/**
 * Two copies of the package in one process, as in an ESLint or a build that
 * loads `typescript` from two places: both talk to the one Go session, so what
 * one of them sent is there for the other too. Each must still answer from the
 * texts of its own host. `lib/_tsc.js` beside `lib/typescript.js` is such a
 * pair, in every process of `vue-tsc`.
 *
 * A program of one copy stays as it was made when the other one makes the next
 * program of the config over a changed file: it answers, and the places in its
 * answers are those in its own text.
 *
 * Before the adapter's account of the session had the session's scope, a copy
 * did not know that Go had the other's text already, and that its own program
 * was from before it: after the same edit in both hosts, the second copy, and
 * from then on the first one too, answered from the text before the edit.
 *
 * Usage: node tools/triage-two-copies.mjs
 * Exit: 0 = PASS.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const require = createRequire(import.meta.url);
const lib = path.resolve(import.meta.dirname, '..', 'lib');
const child = process.argv[2];
const root = child ?? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-two-copies-')));
const config = path.join(root, 'tsconfig.json'), x = path.join(root, 'x.ts'), dep = path.join(root, 'dep.ts');

function copy() {
	const file = require.resolve(path.join(lib, 'typescript.js'));
	delete require.cache[file];
	return require(file);
}

function service(ts) {
	const { fileNames, options } = ts.parseJsonConfigFileContent(ts.readConfigFile(config, ts.sys.readFile).config, ts.sys, root, undefined, config);
	const texts = new Map(), versions = new Map();
	const host = {
		getScriptFileNames: () => fileNames,
		getCompilationSettings: () => options,
		getScriptVersion: file => String(versions.get(file) ?? 1),
		getScriptSnapshot: file => {
			const text = texts.get(file) ?? ts.sys.readFile(file);
			return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
		},
		getCurrentDirectory: () => root,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
		fileExists: ts.sys.fileExists,
		readFile: ts.sys.readFile,
	};
	const languageService = ts.createLanguageService(host);
	return {
		edit(file, text) {
			texts.set(file, text);
			versions.set(file, (versions.get(file) ?? 1) + 1);
		},
		errors() {
			try {
				return languageService.getSemanticDiagnostics(x).map(d => `TS${d.code}`).join();
			}
			catch (e) {
				return `throws ${e.message.split('\n')[0]}`;
			}
		},
	};
}

if (child) {
	// `tsc` in a process whose other copy has unsaved text for the same project.
	const editor = service(copy());
	editor.edit(dep, 'export const d = "";\n');
	console.log(`editor: ${editor.errors()}`);
	process.argv = [process.argv[0], 'tsc', '-p', root, '--pretty', 'false'];
	require(path.join(lib, '_tsc.js'));
}
else {
	let bad = 0;
	const check = (label, actual, expected) => {
		if (actual !== expected) bad++;
		console.log(actual === expected ? `ok   ${label}` : `FAIL ${label}: ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
	};
	try {
		fs.writeFileSync(config, JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], lib: ['es2020'] }, include: ['*.ts'] }));
		fs.writeFileSync(x, 'import { d } from "./dep";\nexport const n: number = d;\n');
		fs.writeFileSync(dep, 'export const d = 1;\n');
		const first = copy(), second = copy();
		check('two copies', first !== second, true);
		const a = service(first), b = service(second);
		check('the first copy', a.errors(), '');
		check('the second copy', b.errors(), '');
		const text = 'export const d = "";\n';
		a.edit(dep, text);
		b.edit(dep, text);
		check('the first copy, edited in both', a.errors(), 'TS2322');
		check('the second copy, edited in both', b.errors(), 'TS2322');
		check('the first copy again', a.errors(), 'TS2322');
		b.edit(dep, 'export const d = 1;\n');
		check('the second copy, edited back', b.errors(), '');
		check('the first copy, still edited', a.errors(), 'TS2322');

		const programOf = ts => {
			const { fileNames, options } = ts.parseJsonConfigFileContent(ts.readConfigFile(config, ts.sys.readFile).config, ts.sys, root, undefined, config);
			const program = ts.createProgram(fileNames, options);
			return {
				errors: () => program.getSemanticDiagnostics(program.getSourceFile(x)).map(d => `TS${d.code}`).join(),
				declaration() {
					const checker = program.getTypeChecker(), { name } = program.getSourceFile(x).statements[0].importClause.namedBindings.elements[0];
					const [declaration] = checker.getAliasedSymbol(checker.getSymbolAtLocation(name)).declarations;
					return declaration.getSourceFile().text.slice(declaration.getStart(), declaration.end);
				},
			};
		};
		const before = programOf(first);
		fs.writeFileSync(dep, '// a line more\nexport const d = "";\n');
		const after = programOf(second);
		check('the program of the second copy, after a change on disk', `${after.errors()} ${after.declaration()}`, 'TS2322 d = ""');
		check('the earlier program of the first copy', `${before.errors()} ${before.declaration()}`, ' d = 1');
		fs.writeFileSync(dep, 'export const d = 1;\n');

		const run = spawnSync(process.execPath, [import.meta.filename, root], { encoding: 'utf8' });
		check('tsc beside a copy with unsaved text', `${run.stdout}exit ${run.status}`, 'editor: TS2322\nexit 0');
	}
	finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
	console.log(bad ? `FAIL: ${bad}` : 'PASS');
	process.exit(bad ? 1 : 0);
}
