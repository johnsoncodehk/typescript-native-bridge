#!/usr/bin/env node
/**
 * Completions at the end of the text and behind it, compared with stock TypeScript.
 * An editor asks there when its text is ahead of the server's. TypeScript 6 answers as if
 * white space came before the cursor: `value.na|` is no member completion any more, and
 * nothing is replaced.
 *
 * It used to end the whole process (`slice bounds out of range`), and so did accepting an
 * auto-import that goes to the end of the text.
 *
 * Usage: STOCK_TSSERVER_PATH=<typescript@6 lib/tsserver.js> node tools/triage-completion-behind-the-end.mjs
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const HEAD = 'declare function take(choice: "left" | "right"): void;\nconst value = { name: 1, size: 2 };\n';
/** How the text ends. */
const ENDS = {
	'nothing': '',
	'a name': 'val',
	'a member': 'value.na',
	'a dot': 'value.',
	'a statement': 'value.name;',
	'a line break': 'value;\n',
	'white space': 'value;\n    ',
	'an open string': 'take("le',
	'a string': 'take("left"',
	'a template': 'const t = `${value.name} te',
	'a line comment': '// a note',
	'a block comment': '/* a note */',
	'an open JSDoc comment': '/**',
	'a JSDoc comment before nothing': '/** a note */',
	'an open brace': 'function f() {',
	'a type': 'let x: str',
	'an import': 'import { x } from "./ot',
	'a name in an import': 'import { x',
	'nothing in an import': 'import { } from "./other";\nimport { ',
	'an entry of an import': 'import { x } from "./other"; x',
	'an optional member': 'value?.na',
	'a closing tag': 'const tag = <b></',
	'a label': 'here: for (;;) { break her',
	'a letter of two bytes': 'const é = 1; é',
	'an emoji': '"😀"',
};
/** The whole text. Only a directive or a comment: an import goes to the end of it. */
const WHOLE = {
	'an empty file': '',
	'only a directive': '"use client"',
	'only a directive with a semicolon': '"use client";',
	'only a directive and a line break': '"use client";\n',
	'only a comment': '/* a note */ ',
	'only a line comment': '// a note\n',
	'only a shebang': '#!/usr/bin/env node\n',
	'only a name': 'x',
};
const TEXTS = [...Object.entries(ENDS).map(([name, end]) => [name, HEAD + end]), ...Object.entries(WHOLE)];
const BEHIND = [0, 1, 4, 400];

if (process.argv[2] === '--child') {
	const [libDir, dir] = process.argv.slice(3);
	const ts = createRequire(import.meta.url)(path.join(libDir, 'typescript.js'));
	const file = path.join(dir, 'main.ts').replace(/\\/g, '/');
	const names = [file, path.join(dir, 'other.ts').replace(/\\/g, '/')];
	let text = '', version = 0;
	const options = ts.getParsedCommandLineOfConfigFile(path.join(dir, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} }).options;
	const service = ts.createLanguageService({
		getScriptFileNames: () => names,
		getScriptVersion: f => f === file ? String(version) : '1',
		getScriptSnapshot: f => {
			const t = f === file ? text : ts.sys.readFile(f);
			return t === undefined ? undefined : ts.ScriptSnapshot.fromString(t);
		},
		getCurrentDirectory: () => dir,
		useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
		getCompilationSettings: () => options,
		getDefaultLibFileName: o => ts.getDefaultLibFilePath(o),
		fileExists: ts.sys.fileExists,
		readFile: ts.sys.readFile,
		readDirectory: ts.sys.readDirectory,
		directoryExists: ts.sys.directoryExists,
	});
	const own = new Set(['value', 'take', 'name', 'size', 'left', 'right', 'string', 'here', 'x', 'é', 'f', 't', 'const', 'Array', './other', 'other']);
	const preferences = { includeCompletionsForModuleExports: true, includeCompletionsWithInsertText: true };
	for (const [name, asked] of TEXTS) {
		text = asked;
		version++;
		for (const n of BEHIND) {
			const list = service.getCompletionsAtPosition(file, text.length + n, preferences);
			const span = list?.optionalReplacementSpan;
			const added = list?.entries.find(e => e.name === 'x' && e.source);
			const edits = added && service.getCompletionEntryDetails(file, text.length + n, 'x', {}, added.source, preferences, added.data)?.codeActions?.flatMap(a => a.changes[0].textChanges);
			console.log('ANSWER ' + JSON.stringify([
				`${name}, ${n ? n + ' behind the end' : 'at the end'}`,
				list ? `${list.entries.map(e => e.name).filter(e => own.has(e)).sort().join(' ') || 'other names only'}; member ${list.isMemberCompletion}; replaces ${span ? JSON.stringify(text.slice(span.start, span.start + span.length)) : 'nothing'}${edits ? '; writes ' + JSON.stringify(edits) : ''}` : 'none',
			]));
		}
	}
	process.exit(0);
}

if (!process.env.STOCK_TSSERVER_PATH) throw new Error('STOCK_TSSERVER_PATH is required');
const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tnb-behind-'));
fs.writeFileSync(path.join(dir, 'main.ts'), '');
fs.writeFileSync(path.join(dir, 'other.ts'), 'export const x = 1;\nexport { x as "not-a-name" };\n');
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, types: [], lib: ['es5'], target: 'es2022', module: 'esnext', moduleResolution: 'bundler' } }));
function answers(libDir) {
	const { stdout, stderr, status, signal } = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', libDir, dir], { encoding: 'utf8', maxBuffer: 1 << 26 });
	const map = new Map(stdout.split('\n').filter(l => l.startsWith('ANSWER ')).map(l => JSON.parse(l.slice('ANSWER '.length))));
	return { map, end: status === 0 ? undefined : `${signal ?? status}: ${/panic: .*/.exec(stderr)?.[0] ?? stderr.slice(-300)}` };
}
const stock = answers(path.dirname(process.env.STOCK_TSSERVER_PATH)), fork = answers(path.join(path.dirname(fileURLToPath(import.meta.url)), '../lib'));
fs.rmSync(dir, { recursive: true });
if (stock.end || stock.map.size !== TEXTS.length * BEHIND.length) throw new Error(`TypeScript 6 did not answer everything: ${stock.end}`);

let failed = 0;
if (fork.end) {
	failed++;
	console.log(`FAIL the process ended after ${fork.map.size} answers with ${fork.end}`);
}
for (const [name, want] of stock.map) {
	const got = fork.map.get(name);
	if (got === want || got === undefined && fork.end) continue;
	failed++;
	console.log(`FAIL ${name}\n  TypeScript 6: ${want}\n  this package: ${got}`);
}
console.log(failed ? `FAIL: ${failed}` : `PASS: ${stock.map.size} answers are those of TypeScript 6`);
process.exit(failed ? 1 : 0);
