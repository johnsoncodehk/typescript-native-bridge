#!/usr/bin/env node
/**
 * Completions follow the caller's preferences and format settings, as on stock:
 * the list, what an entry inserts, and the import edit its details give.
 *
 * One plain language service answers every case in a row, so a changed
 * preference has to take effect on the next request: the index of importable
 * names and the module specifiers computed for a file outlive a request, and
 * both depend on preferences. The base case comes back in between.
 *
 * The two differences of KNOWN are TypeScript 7's (docs/differences-from-typescript-6.md); each has to
 * show.
 *
 * Usage: node tools/triage-completion-preferences.mjs [path/to/typescript.js]
 */
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tnb = require(path.resolve(process.argv[2] ?? path.join(repoRoot, 'lib', 'typescript.js')));
const stock = require(path.join(path.dirname(process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js'), 'typescript.js'));

const files = {
	'src/auto.ts': 'import { alphaValue } from "./lib/one";\nzebraTh',
	'src/type.ts': 'const x: ZebraTy',
	'src/quotes.ts': 'const o = null! as { "a-b": 1; plain: 2 };\no./**/\nconst p = 1;\n',
	'src/literal.ts': 'const text = "";\nconst u: "aa" | "bb" = ',
	'src/statement.ts': 'import zebraTh',
	'src/optional.ts': 'const m = null! as { field: 1 } | undefined;\nm.',
	'src/member.ts': 'interface Base { greet(name: string): void }\nclass Impl implements Base {\n    gre/**/\n}\n',
	'src/method.ts': 'interface Opts { run(count: number): void }\nconst opts: Opts = {\n    ru/**/\n};\n',
	'src/attr.tsx': 'declare namespace JSX { interface IntrinsicElements { box: { title: string; size: number } } interface Element {} }\nconst a = <box /**/ />;\n',
	'src/node.ts': 'zebraRe',
	'package.json': '{ "name": "app", "devDependencies": { "@types/node": "1" } }',
	'node_modules/@types/node/package.json': '{ "name": "@types/node", "version": "1.0.0", "types": "index.d.ts" }',
	'node_modules/@types/node/index.d.ts': 'declare module "fs" { export function zebraRead(path: string): string; }\n',
	'src/lib/one.ts': 'export const alphaValue = 1;\nexport interface ZebraType { a: 1 }\nexport const zebraThree = 1;\n',
	'src/lib/index.ts': 'export const zebraThIndex = 1;\n',
	'src/hidden/two.ts': 'export const zebraThHidden = 1;\n',
};
const auto = ['src/auto.ts', /^zebraTh./];
const type = ['src/type.ts', /^ZebraType/];
const quotes = ['src/quotes.ts', /a-b/];
const literal = ['src/literal.ts', /aa|bb/];
const statement = ['src/statement.ts', /^zebraThree/];
const optional = ['src/optional.ts', /field/];
const member = ['src/member.ts', /^greet/];
const method = ['src/method.ts', /^run/];
const attr = ['src/attr.tsx', /^(title|size)$/];
// A module of Node's, whose types a project lists in its devDependencies.
const node = ['src/node.ts', /^zebraRead$/];

const format = { ...stock.getDefaultFormatCodeSettings('\n') };
const base = { includeCompletionsForModuleExports: true, includeCompletionsForImportStatements: true, includeCompletionsWithInsertText: true };
// [name, preferences over base, places, format settings over the default]
const cases = [
	['base', {}, [auto, type, quotes, literal, statement, optional, member, method, attr, node]],
	['includeCompletionsForModuleExports: false', { includeCompletionsForModuleExports: false }, [auto]],
	['includeCompletionsForModuleExports absent', { includeCompletionsForModuleExports: undefined }, [auto]],
	['includeCompletionsForImportStatements: false', { includeCompletionsForImportStatements: false }, [statement]],
	['includeCompletionsForImportStatements absent', { includeCompletionsForImportStatements: undefined }, [statement]],
	['importModuleSpecifierPreference: non-relative', { importModuleSpecifierPreference: 'non-relative' }, [auto, statement]],
	['importModuleSpecifierEnding: js', { importModuleSpecifierEnding: 'js' }, [auto]],
	['importModuleSpecifierEnding: index', { importModuleSpecifierEnding: 'index' }, [auto]],
	['autoImportFileExcludePatterns', { autoImportFileExcludePatterns: ['**/hidden/**'] }, [auto]],
	['base', {}, [auto]],
	['autoImportSpecifierExcludeRegexes', { autoImportSpecifierExcludeRegexes: ['^\\./hidden/'] }, [auto]],
	['base', {}, [auto]],
	['quotePreference: single', { quotePreference: 'single' }, [quotes, literal, auto]],
	['preferTypeOnlyAutoImports', { preferTypeOnlyAutoImports: true }, [type]],
	['includeAutomaticOptionalChainCompletions: false', { includeAutomaticOptionalChainCompletions: false }, [optional]],
	['includeCompletionsWithClassMemberSnippets', { includeCompletionsWithClassMemberSnippets: true }, [member]],
	['… with format settings', { includeCompletionsWithClassMemberSnippets: true }, [member], { insertSpaceAfterOpeningAndBeforeClosingNonemptyParenthesis: true }],
	['… with snippet text', { includeCompletionsWithClassMemberSnippets: true, includeCompletionsWithSnippetText: true }, [member]],
	['includeCompletionsWithObjectLiteralMethodSnippets', { includeCompletionsWithObjectLiteralMethodSnippets: true }, [method]],
	['… with label details', { includeCompletionsWithObjectLiteralMethodSnippets: true, useLabelDetailsInCompletionEntries: true }, [method]],
	['… with snippet text', { includeCompletionsWithObjectLiteralMethodSnippets: true, includeCompletionsWithSnippetText: true }, [method]],
	['jsxAttributeCompletionStyle: auto', { jsxAttributeCompletionStyle: 'auto', includeCompletionsWithSnippetText: true }, [attr]],
	['jsxAttributeCompletionStyle: braces', { jsxAttributeCompletionStyle: 'braces', includeCompletionsWithSnippetText: true }, [attr]],
	['jsxAttributeCompletionStyle: none', { jsxAttributeCompletionStyle: 'none', includeCompletionsWithSnippetText: true }, [attr]],
	['jsxAttributeCompletionStyle without snippet text', { jsxAttributeCompletionStyle: 'auto' }, [attr]],
	['includeCompletionsWithSnippetText', { includeCompletionsWithSnippetText: true }, [attr, statement]],
	['includeCompletionsWithInsertText: false', { includeCompletionsWithInsertText: false }, [auto, quotes, optional]],
];
// Ledger(ts7-completion-insert-text) — docs/differences-from-typescript-6.md: TypeScript 7 has no list
// without insert texts.
const KNOWN = new Set([
	'includeCompletionsWithInsertText: false @ src/quotes.ts',
	'includeCompletionsWithInsertText: false @ src/optional.ts',
]);

// Cases that have to answer as the base case does; every other one has to change
// stock's answer, or it checks nothing.
const AS_BASE = new Set(['base', 'jsxAttributeCompletionStyle: none', 'jsxAttributeCompletionStyle without snippet text']);

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-completion-preferences-')));
const configFile = path.join(dir, 'tsconfig.json');
fs.writeFileSync(configFile, JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: ['node'], target: 'es2022', module: 'esnext', moduleResolution: 'bundler', jsx: 'preserve', paths: { '@/*': ['./src/*'] } }, include: ['src'] }));
const positions = {};
for (const [name, text] of Object.entries(files)) {
	fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
	const cursor = text.indexOf('/**/');
	positions[name] = cursor < 0 ? text.length : cursor;
	fs.writeFileSync(path.join(dir, name), text.replace('/**/', ''));
}

function answers(ts) {
	const config = ts.getParsedCommandLineOfConfigFile(configFile, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic(d) { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')); } });
	const { fileExists, readFile, readDirectory, directoryExists, getDirectories } = ts.sys;
	const service = ts.createLanguageService({
		getScriptFileNames: () => config.fileNames,
		getScriptVersion: () => '1',
		getScriptSnapshot: f => fileExists(f) ? ts.ScriptSnapshot.fromString(readFile(f)) : undefined,
		getCurrentDirectory: () => dir,
		getCompilationSettings: () => config.options,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
		fileExists, readFile, readDirectory, directoryExists, getDirectories,
	});
	return cases.flatMap(([name, over, places, formatOver]) => {
		const preferences = { ...base, ...over };
		const formatSettings = { ...format, ...formatOver };
		return places.map(([file, entries]) => {
			const at = [path.join(dir, file), positions[file]];
			const list = service.getCompletionsAtPosition(...at, preferences, formatSettings)?.entries.filter(e => entries.test(e.name)) ?? [];
			return [`${name} @ ${file}`, list.map(({ name, insertText, isSnippet, source, labelDetails, hasAction, data }) => ({
				name,
				insertText,
				isSnippet,
				source,
				labelDetails,
				edits: hasAction && data?.moduleSpecifier
					? service.getCompletionEntryDetails(...at, name, formatSettings, source, preferences, data)?.codeActions?.flatMap(action => action.changes.flatMap(change => change.textChanges))
					: undefined,
			}))];
		});
	});
}

let failures = 0;
try {
	const [expected, actual] = [stock, tnb].map(answers);
	expected.forEach(([label, want], i) => {
		const [a, b] = [want, actual[i][1]].map(x => JSON.stringify(x));
		if ((a === b) !== KNOWN.has(label)) return;
		failures++;
		console.log(`FAIL ${label}${a === b ? ' — listed in KNOWN, but equal to stock' : ''}\n  stock ${a}\n  tnb   ${b}`);
	});
	const stockAnswers = new Map(expected.map(([label, want]) => [label, JSON.stringify(want)]));
	for (const [name, , places] of cases) {
		const changed = places.some(([file]) => stockAnswers.get(`${name} @ ${file}`) !== stockAnswers.get(`base @ ${file}`));
		if (changed !== AS_BASE.has(name)) continue;
		failures++;
		console.log(`FAIL ${name}: stock's answer ${changed ? 'differs from' : 'is'} the base case's`);
	}
	console.log(`${expected.length} answers compared with stock, ${failures} wrong`);
}
finally {
	fs.rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? 'triage-completion-preferences: FAIL' : 'triage-completion-preferences: PASS');
process.exit(failures ? 1 : 0);
