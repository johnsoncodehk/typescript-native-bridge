#!/usr/bin/env node
/**
 * Every service of the language service, in a project with letters that are not ASCII and in its
 * twin, where ASCII letters of the same length in UTF-16 stand in their place. All positions in
 * all answers have to be the same: a position that was counted in bytes is not.
 *
 * Usage: node tools/triage-wide-letters-services.mjs [lib directory]
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const lib = process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '../lib');
const ts = createRequire(import.meta.url)(path.resolve(lib, 'typescript.js'));

/** One, two, three and four bytes; the last one is two units in UTF-16. */
const WIDE = { 'é': 'e', '中': 'q', '文': 'w', '😀': 'zk' };
const narrow = text => text.replace(/[é中文]|😀/gu, c => WIDE[c]);

const FILES = {
	'main.ts': `/* 中文😀 */ import { aé, type Té, makeé } from "./other"; import * as all from "./other"; import { unusedé } from "./unused";
/** 中文 {@link aé} @param pé 😀 */ export function run中(pé: Té, second: number): Té { /* 😀 */ return makeé(pé.nameé, second); }
/* 中文 */ const oé = { 中: 1, plain: 2, "é-x": 3 }; run中({ nameé: "é😀", size: 1 }, 2); oé.中; oé.plain; all.aé;
/* 😀 */ class Cé implements Ié { /* é */ method中(): void { this.method中(); run中(aé, 1); } } /* é */ class Dé extends Cé {} new Dé().method中();
/* é */ export interface Ié { method中(): void; } /* TODO: 中文 */ let twé: string = 1; /* 😀 */ missing中; /* é */ export const jé = \`é\${oé.中} \${second中}\`;
/* 中 */ function tagé(parts: TemplateStringsArray, ...rest: number[]) { return parts.length + rest.length; } tagé\`中\${1}é\${2}\`; /* 😀 */ function unused中() { return 1; }
/* 😀 */ switchTo("éa"); declare function switchTo(which: "éa" | "中b"): void; /* é */ let awaited中 = import("./other"); mapped中(1); import { mapped中 } from "./built/lib";
`,
	'other.ts': `/* 中文😀 */ export interface Té { nameé: string; size: number; } /* é */ export const aé: Té = { nameé: "中", size: 1 }; export const other中 = 2;
/* 😀 */ export function makeé(nameé: string, size: number): Té { /* 中 */ return { nameé, size }; } /* é */ export const jsx中 = makeé("é", 1); export const notImported中 = 1;
`,
	'unused.ts': `/* 中 */ export const unusedé = 1; export const missing中 = 1; /* é */ import { aé } from "./other"; aé;\n`,
	'component.tsx': `/* 中文 */ declare namespace JSX { interface IntrinsicElements { divé: { nameé?: string } } interface Element {} } /* 😀 */ const elé = <divé nameé="中">é{oé2}</divé>; /* é */ const oé2 = 1;\n`,
	'script.js': `/* 中文 */ /** @type {{ é: number }} */ const js中 = { é: 1 }; /* 😀 */ js中.é; /* é */ function jsDoc中(/** @type {string} */ pé) { return pé; } jsDoc中("é");\n`,
	'broken.ts': `/* 中文 */ const é = ; /* 😀 */ function 中( { return 1 } /* é */ let x中 = 1`,
	'built/lib.d.ts': `/* 中 */ export declare function mapped中(pé: number): void;\n`,
};
function openProject(change) {
	const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tnb-services-')).replace(/\\/g, '/');
	const files = {};
	for (const [name, text] of Object.entries(FILES)) {
		const file = `${dir}/${name}`;
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, files[name] = change(text));
	}
	// Only a program with a config file is one of TypeScript 7.
	const config = `${dir}/tsconfig.json`;
	fs.writeFileSync(config, JSON.stringify({ compilerOptions: { strict: true, types: [], lib: ['es2022'], target: 'es2022', module: 'esnext', moduleResolution: 'bundler', jsx: 'preserve', allowJs: true, checkJs: true, sourceMap: true, declaration: true, declarationMap: true, outDir: 'out' }, files: Object.keys(files) }));
	const { options } = ts.getParsedCommandLineOfConfigFile(config, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic(d) { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')); } });
	const service = ts.createLanguageService({
		getScriptFileNames: () => Object.keys(files).map(f => `${dir}/${f}`),
		getScriptVersion: () => '1',
		getScriptSnapshot: f => { const t = ts.sys.readFile(f); return t === undefined ? undefined : ts.ScriptSnapshot.fromString(t); },
		getCurrentDirectory: () => dir,
		useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
		getCompilationSettings: () => options,
		getDefaultLibFileName: o => ts.getDefaultLibFilePath(o),
		fileExists: ts.sys.fileExists, readFile: ts.sys.readFile, readDirectory: ts.sys.readDirectory, directoryExists: ts.sys.directoryExists, getDirectories: ts.sys.getDirectories,
	});
	if (!process.argv[2] && !service.getProgram().isTsgoBackedProgram) throw new Error('this is not a program of TypeScript 7');
	return { dir, files, service };
}

const preferences = { includeCompletionsForModuleExports: true, includeCompletionsWithInsertText: true, includeCompletionsForImportStatements: true, includeInlayParameterNameHints: 'all', includeInlayVariableTypeHints: true, includeInlayFunctionLikeReturnTypeHints: true, allowTextChangesInNewFiles: true, provideRefactorNotApplicableReason: true };
const format = ts.getDefaultFormatCodeSettings('\n');
/** Everything that a file is asked for as a whole. */
const OF_FILE = {
	syntactic: (s, f) => s.getSyntacticDiagnostics(f),
	semantic: (s, f) => s.getSemanticDiagnostics(f),
	suggestion: (s, f) => s.getSuggestionDiagnostics(f),
	'code fixes': (s, f) => [...s.getSemanticDiagnostics(f), ...s.getSuggestionDiagnostics(f)].map(d => [d.code, d.start, s.getCodeFixesAtPosition(f, d.start, d.start + d.length, [d.code], format, preferences)]),
	'fix all': (s, f) => ['fixMissingImport', 'unusedIdentifier_delete', 'fixSpelling'].map(fixId => s.getCombinedCodeFix({ type: 'file', fileName: f }, fixId, format, preferences)),
	'organize imports': (s, f) => s.organizeImports({ type: 'file', fileName: f }, format, preferences),
	'rename of the file': (s, f) => s.getEditsForFileRename(f, f.replace(/([^/]+)$/, 'moved-$1'), format, preferences),
	'references to the file': (s, f) => s.getFileReferences(f),
	'navigation tree': (s, f) => s.getNavigationTree(f),
	'navigation bar': (s, f) => s.getNavigationBarItems(f),
	outlining: (s, f) => s.getOutliningSpans(f),
	'inlay hints': (s, f, text) => s.provideInlayHints(f, { start: 0, length: text.length }, preferences),
	'semantic classifications': (s, f, text) => s.getEncodedSemanticClassifications(f, { start: 0, length: text.length }, '2020'),
	'syntactic classifications': (s, f, text) => s.getEncodedSyntacticClassifications(f, { start: 0, length: text.length }),
	formatting: (s, f) => s.getFormattingEditsForDocument(f, format),
	todo: (s, f) => s.getTodoComments(f, [{ text: 'TODO', priority: 0 }]),
	output: (s, f) => s.getEmitOutput(f),
};
/** Everything that is asked at a position. */
const AT = {
	hover: (s, f, p) => s.getQuickInfoAtPosition(f, p),
	definition: (s, f, p) => s.getDefinitionAtPosition(f, p),
	'definition and span': (s, f, p) => s.getDefinitionAndBoundSpan(f, p),
	'type definition': (s, f, p) => s.getTypeDefinitionAtPosition(f, p),
	implementation: (s, f, p) => s.getImplementationAtPosition(f, p),
	references: (s, f, p) => s.getReferencesAtPosition(f, p),
	'find references': (s, f, p) => s.findReferences(f, p),
	highlights: (s, f, p) => s.getDocumentHighlights(f, p, [f]),
	'rename info': (s, f, p) => s.getRenameInfo(f, p, { allowRenameOfImportPath: true }),
	'rename locations': (s, f, p) => s.findRenameLocations(f, p, true, true, { providePrefixAndSuffixTextForRename: true }),
	'signature help': (s, f, p) => s.getSignatureHelpItems(f, p, undefined),
	'call hierarchy': (s, f, p) => [s.prepareCallHierarchy(f, p), s.provideCallHierarchyIncomingCalls(f, p), s.provideCallHierarchyOutgoingCalls(f, p)],
	'smart selection': (s, f, p) => s.getSmartSelectionRange(f, p),
	'linked editing': (s, f, p) => s.getLinkedEditingRangeAtPosition(f, p),
	braces: (s, f, p) => s.getBraceMatchingAtPosition(f, p),
	'enclosing comment': (s, f, p) => s.getSpanOfEnclosingComment(f, p, false),
	'name span': (s, f, p) => s.getNameOrDottedNameSpan(f, p, p),
	breakpoint: (s, f, p) => s.getBreakpointStatementAtPosition(f, p),
	refactors: (s, f, p) => s.getApplicableRefactors(f, p, preferences),
	completions: (s, f, p) => {
		const list = s.getCompletionsAtPosition(f, p, preferences);
		if (!list) return list;
		const { entries, ...rest } = list;
		// Which entries there are is not the question here, and their order depends on their names.
		const added = entries.find(e => narrow(e.name) === 'notImportedq');
		return { ...rest, spans: [...new Set(entries.map(e => JSON.stringify(e.replacementSpan)))].sort(), added: added && s.getCompletionEntryDetails(f, p, added.name, format, added.source, preferences, added.data) };
	},
};

/** The answer as text: the folder and the letters of the twin in place of its own. */
function written(project, ask) {
	let answer;
	try {
		answer = ask();
	}
	catch (e) {
		answer = { throws: String(e.message).split('\n')[0] };
	}
	const text = JSON.stringify(answer, (key, value) => key === 'file' && value?.text !== undefined ? value.fileName : value === undefined ? null : value) ?? 'undefined';
	// A type is printed with its strings escaped.
	return narrow(text.replaceAll(project.dir, '<dir>').replace(/\\+u(?:00e9|4e2d|6587|d83d\\+ude00)/gi, e => JSON.parse(`"${e.replace(/\\+/g, '\\')}"`)));
}

const wide = openProject(t => t), twin = openProject(narrow);
let asked = 0, empty = new Set([...Object.keys(OF_FILE), ...Object.keys(AT)]);
const wrong = new Map();
const compare = (service, where, ask) => {
	const [got, want] = [wide, twin].map(p => written(p, () => ask(p)));
	asked++;
	if (!['null', '[]', 'undefined'].includes(want)) empty.delete(service);
	if (got !== want) wrong.set(service, [...wrong.get(service) ?? [], [where, got, want]]);
};
for (const [name, text] of Object.entries(twin.files)) {
	for (const [service, ask] of Object.entries(OF_FILE)) compare(service, name, p => ask(p.service, `${p.dir}/${name}`, p.files[name]));
	// The start and the middle of each word, and behind it.
	const positions = new Set([...text.matchAll(/[\w$]+/g)].flatMap(m => [m.index, m.index + (m[0].length >> 1), m.index + m[0].length]));
	for (const position of positions) for (const [service, ask] of Object.entries(AT)) compare(service, `${name}:${position} ${text.slice(Math.max(0, position - 8), position)}|${text.slice(position, position + 8)}`, p => ask(p.service, `${p.dir}/${name}`, position));
}
for (const { dir } of [wide, twin]) fs.rmSync(dir, { recursive: true });

if (empty.size) throw new Error(`no answer anywhere, so nothing was compared: ${[...empty]}`);
for (const [service, cases] of wrong) {
	console.log(`FAIL ${service}: ${cases.length} places`);
	for (const [where, got, want] of cases.slice(0, 2)) {
		let i = 0;
		while (got[i] === want[i]) i++;
		console.log(`  ${where}\n    wide:  …${got.slice(Math.max(0, i - 60), i + 60)}\n    ASCII: …${want.slice(Math.max(0, i - 60), i + 60)}`);
	}
}
console.log(wrong.size ? `FAIL: ${wrong.size} services` : `PASS: ${asked} answers of ${Object.keys(OF_FILE).length + Object.keys(AT).length} services have the same positions`);
process.exit(wrong.size ? 1 : 0);
