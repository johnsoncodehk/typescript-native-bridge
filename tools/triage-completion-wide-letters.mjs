#!/usr/bin/env node
/**
 * What a completion replaces, and the edits that come with it, in a line with letters that are
 * not ASCII. The positions in Go count bytes, those of an editor count UTF-16 units.
 *
 * They used to be mixed: after a comment in Chinese, accepting an auto-import wrote
 * `import { bb }aa,  from "./m"`, and after an `é` a completion replaced the wrong letters.
 *
 * Every edit is applied to the text, and the result is compared with that of stock TypeScript.
 *
 * Usage: STOCK_TSSERVER_PATH=<typescript@6 lib/tsserver.js> node tools/triage-completion-wide-letters.mjs
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The cursor is at `|`. The third value is an entry whose import is added, by accepting it and by the quick fix of its name. */
const TEXTS = [
	['ASCII only', 'const value = 1; val|'],
	['a wide letter before, in the line', 'const é = 1; const value = 1; val|'],
	['a wide letter before, in another line', '// é😀\nconst value = 1; val|'],
	['three bytes', '/* 中文 */ const value = 1; val|'],
	['four bytes', '/* 😀 */ const value = 1; val|'],
	['the name itself', 'const é = 1; é|'],
	['in the middle of the name', 'const éa = 1; é|a;'],
	['a member', 'const o = { é: 1 }; o.é|'],
	['a string', 'declare function t(c: "éa" | "b"): void; t("é|")'],
	['an open string', 'declare function t(c: "éa" | "b"): void; const é = 1; t("é|'],
	['a member that needs brackets', 'const o = { "é-a": 1 }; o.|'],
	['the line of a wide letter after CRLF', 'const a = 1;\r\nconst é = 1; const value = 1; val|'],
	['a line separator before', 'const s = "\u2028"; const value = 1; val|'],
	['import, ASCII only', 'import { bb } from "./m";\nbb; aa|', 'aa'],
	['import, a wide name in it', 'import { é } from "./m";\né; aa|', 'aa'],
	['import, a wide name and another in it', 'import { é, bb } from "./m";\né; bb; aa|', 'aa'],
	['import, a comment before it', '/* 中文 */ import { bb } from "./m";\nbb; aa|', 'aa'],
	['import, a comment in it', 'import { /* 😀 */ bb } from "./m";\nbb; aa|', 'aa'],
	['import, a line separator before it', 'const s = "\u2028";\nimport { bb } from "./m";\nbb; aa|', 'aa'],
	['import, none yet', '// 中文\nconst é = 1; aa|', 'aa'],
	['import of a wide name', 'import { bb } from "./m";\nbb; é|', 'é'],
	['import, behind a string', 'const s = 1;\n"é"|', 'aa'],
	['import, behind a template', 'const s = 1;\n`中文 😀` |', 'aa'],
	['import, a string and nothing else', '"é"; |\n', 'aa'],
];

if (process.argv[2] === '--child') {
	const [libDir, dir] = process.argv.slice(3);
	const ts = createRequire(import.meta.url)(path.join(libDir, 'typescript.js'));
	const file = path.join(dir, 'main.ts').replace(/\\/g, '/');
	const names = [file, path.join(dir, 'm.ts').replace(/\\/g, '/')];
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
	const preferences = { includeCompletionsForModuleExports: true, includeCompletionsWithInsertText: true };
	const covered = span => span ? `${span.start}+${span.length} ${JSON.stringify(text.slice(span.start, span.start + span.length))}` : 'nothing';
	const applied = changes => JSON.stringify(changes.flatMap(c => c.textChanges).sort((a, b) => b.span.start - a.span.start)
		.reduce((t, c) => t.slice(0, c.span.start) + c.newText + t.slice(c.span.start + c.span.length), text));
	for (const [name, marked, imported] of TEXTS) {
		const at = marked.lastIndexOf('|');
		text = marked.slice(0, at) + marked.slice(at + 1);
		version++;
		const list = service.getCompletionsAtPosition(file, at, preferences);
		const answer = { list: covered(list?.optionalReplacementSpan), entries: [...new Set(list?.entries.filter(e => e.replacementSpan).map(e => `${e.name} for ${covered(e.replacementSpan)}`))].sort() };
		if (imported) {
			const entry = list?.entries.find(e => e.name === imported && e.source);
			const details = entry && service.getCompletionEntryDetails(file, at, imported, {}, entry.source, preferences, entry.data);
			answer.accepted = details?.codeActions?.map(a => applied(a.changes)) ?? 'no edit';
			const start = text.lastIndexOf(imported);
			if (start > 0) answer.fixed = service.getCodeFixesAtPosition(file, start, start + imported.length, [2304], {}, preferences).filter(f => f.fixName === 'import').map(f => applied(f.changes));
		}
		console.log('ANSWER ' + JSON.stringify([name, JSON.stringify(answer)]));
	}
	process.exit(0);
}

if (!process.env.STOCK_TSSERVER_PATH) throw new Error('STOCK_TSSERVER_PATH is required');
const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tnb-wide-'));
fs.writeFileSync(path.join(dir, 'main.ts'), '');
fs.writeFileSync(path.join(dir, 'm.ts'), 'export const é = 1;\nexport const aa = 2;\nexport const bb = 3;\n');
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, types: [], lib: ['es5'], target: 'es2022', module: 'esnext', moduleResolution: 'bundler' } }));
function answers(libDir) {
	const { stdout, stderr, status } = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', libDir, dir], { encoding: 'utf8', maxBuffer: 1 << 26 });
	if (status !== 0) throw new Error(`${libDir}: ${stderr.slice(0, 2000)}`);
	return new Map(stdout.split('\n').filter(l => l.startsWith('ANSWER ')).map(l => JSON.parse(l.slice('ANSWER '.length))));
}
const stock = answers(path.dirname(process.env.STOCK_TSSERVER_PATH)), fork = answers(path.join(path.dirname(fileURLToPath(import.meta.url)), '../lib'));
fs.rmSync(dir, { recursive: true });

let failed = 0;
for (const [name] of TEXTS) {
	const want = stock.get(name), got = fork.get(name);
	if (!want || name.startsWith('import') && !want.includes('"accepted":["')) throw new Error(`the question is not asked: ${name}: ${want}`);
	if (got === want) continue;
	failed++;
	console.log(`FAIL ${name}\n  TypeScript 6: ${want}\n  this package: ${got}`);
}
console.log(failed ? `FAIL: ${failed} of ${TEXTS.length}` : `PASS: ${TEXTS.length} texts, as TypeScript 6`);
process.exit(failed ? 1 : 0);
