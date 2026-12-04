#!/usr/bin/env node
/**
 * A request whose file is a node_modules .d.ts that no client opened and no
 * earlier request touched failed with "No Project" (quickinfo, definition,
 * references, documentHighlights, rename, call hierarchy, ...), where stock
 * answers. Stock tsserver attaches a ScriptInfo to the project for every file
 * of the program while building it (the project's getScriptSnapshot); the
 * tsgo-backed program never host-reads the files Go loads, so such a file had
 * no ScriptInfo, or one no project holds (a definition request's source-map
 * probe creates it unattached), and the session found no project for it.
 * VS Code reaches this through Show Call Hierarchy on a call into a package:
 * prepareCallHierarchy in the open file answers an item in the package's
 * .d.ts, and turning that item into a protocol item needs its ScriptInfo.
 * Fixed by attaching the ScriptInfo on the request to every project whose
 * program holds the file (ProjectService.getScriptInfoOfProgramFile), so
 * project load still creates none.
 *
 * Opening the .d.ts took the same gap: the open found an orphan ScriptInfo
 * and gave the file an inferred project of its own, whose program lacks the
 * importers, so highlights and file references inside it lost main.ts; and
 * the open ScriptInfo, its text never read while closed, answered positions
 * through the ScriptVersionCache (navtree's module span ended at 3:34 where
 * stock's ends at 4:1). The open now attaches the file first, text read, the
 * state stock's program build leaves it in.
 *
 * Once the request reached a project, two more gaps left the file's host
 * AST and what the request compared against it out of step. A first
 * implementation request inside the file answered []: the services took the
 * program's file list (a metadata stub for the not-yet-served file) before
 * serving the file, and reference search matches the declaration's file by
 * identity. After a definition into the file (F12), implementation,
 * highlights and file references inside it lost the declaration: the
 * definition had memoized that the program held no host AST for the file,
 * and refined the symbol with its remote declarations, and both memos
 * outlived the program serving the file to the next request.
 *
 * Each case is a fresh session in which the .d.ts is never opened. Expected
 * values are stock 6.0.3's (measured with the same sequences). Quick info's
 * displayString is not compared: the bridge prints a function declaration's
 * signature differently from stock wherever the request comes from (open
 * file included), which is not this mechanism.
 *
 * Usage: node tools/triage-unopened-dts-project.mjs
 * Exit: 0 = PASS.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const tsserverPath = path.join(repoRoot, 'lib', 'tsserver.js');

let bad = 0;
const check = (label, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) bad++;
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${JSON.stringify(actual)}${ok ? '' : ` (expected ${JSON.stringify(expected)})`}`);
};

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-unopened-dts-')));
const write = (rel, text) => {
	fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
	fs.writeFileSync(path.join(root, rel), text);
};
const config = JSON.stringify({ compilerOptions: { module: 'esnext', moduleResolution: 'bundler', strict: true, noEmit: true, types: [] } });
const main = name => `import { thing, Box } from "lib";\nexport function ${name}(): number {\n  const b: Box = thing(1);\n  return b.value;\n}\n`;
write('node_modules/lib/package.json', JSON.stringify({ name: 'lib', version: '1.0.0', types: 'dist/index.d.ts' }));
write('node_modules/lib/dist/index.d.ts', 'export interface Box { value: number }\nexport declare function thing(n: number): Box;\nexport declare const other: Box;\n');
write('one/tsconfig.json', config);
write('one/main.ts', main('run'));
write('a/tsconfig.json', config);
write('a/main.ts', main('runA'));
write('b/tsconfig.json', config);
write('b/main.ts', main('runB'));
const LIB = path.join(root, 'node_modules/lib/dist/index.d.ts');
const thingDecl = { file: LIB, line: 2, offset: 25 };

const rel = f => path.relative(root, f);
const loc = s => `${rel(s.file)}:${s.start.line}:${s.start.offset}`;
const failed = r => (r?.success ? undefined : `failed: ${String(r?.message).split('\n')[0]}`);
const session = (label, body) => withTsserver({
	tsserverPath,
	args: ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'],
	env: tnbHarnessEnv(),
}, async ({ send }) => {
	const open = rel => send('updateOpen', { openFiles: [{ file: path.join(root, rel), fileContent: fs.readFileSync(path.join(root, rel), 'utf8') }] });
	await body({ send, open, check: (what, actual, expected) => check(`${label}: ${what}`, actual, expected) });
});

try {
	// The first request naming the .d.ts is made inside it.
	for (const [command, args, read, expected] of [
		['quickinfo', thingDecl, b => [b.kind, b.kindModifiers, b.start, b.end], ['function', 'export,declare', { line: 2, offset: 25 }, { line: 2, offset: 30 }]],
		['definition', thingDecl, b => b.map(loc), ['node_modules/lib/dist/index.d.ts:2:25']],
		['references', thingDecl, b => b.refs.map(loc), ['node_modules/lib/dist/index.d.ts:2:25', 'one/main.ts:1:10', 'one/main.ts:3:18']],
		['documentHighlights', { ...thingDecl, filesToSearch: [LIB, path.join(root, 'one/main.ts')] }, b => b.flatMap(f => f.highlightSpans.map(s => `${rel(f.file)}:${s.start.line}:${s.start.offset}:${s.kind}`)), ['node_modules/lib/dist/index.d.ts:2:25:writtenReference', 'one/main.ts:1:10:writtenReference', 'one/main.ts:3:18:reference']],
		['rename', thingDecl, b => [b.info.canRename, ...b.locs.flatMap(g => g.locs.map(s => `${rel(g.file)}:${s.start.line}:${s.start.offset}`))], [true, 'node_modules/lib/dist/index.d.ts:2:25', 'one/main.ts:1:10', 'one/main.ts:3:18']],
		['provideCallHierarchyIncomingCalls', thingDecl, b => b.map(c => `${c.from.name}@${rel(c.from.file)}`), ['run@one/main.ts']],
		['implementation', thingDecl, b => b.map(loc), ['node_modules/lib/dist/index.d.ts:2:25']],
	]) {
		await session(`cold ${command}`, async ({ send, open, check }) => {
			await open('one/main.ts');
			const r = await send(command, args);
			check(command, failed(r) ?? read(r.body), expected);
		});
	}

	// VS Code's Show Call Hierarchy on `thing(1)`: the item lies in the .d.ts.
	await session('call hierarchy from the open file', async ({ send, open, check }) => {
		await open('one/main.ts');
		const prep = await send('prepareCallHierarchy', { file: path.join(root, 'one/main.ts'), line: 3, offset: 18 });
		check('prepareCallHierarchy', failed(prep) ?? prep.body.map(i => `${i.name}@${rel(i.file)}:${i.selectionSpan.start.line}:${i.selectionSpan.start.offset}`), ['thing@node_modules/lib/dist/index.d.ts:2:25']);
		const incoming = await send('provideCallHierarchyIncomingCalls', thingDecl);
		check('incoming calls', failed(incoming) ?? incoming.body.map(c => `${c.from.name}@${rel(c.from.file)}`), ['run@one/main.ts']);
	});

	// A definition into the .d.ts first: its source-map probe leaves a
	// ScriptInfo for the file that no project holds.
	await session('after a definition into it', async ({ send, open, check }) => {
		await open('one/main.ts');
		await send('definition', { file: path.join(root, 'one/main.ts'), line: 3, offset: 18 });
		const qi = await send('quickinfo', thingDecl);
		check('quickinfo', failed(qi) ?? [qi.body.kind, qi.body.start], ['function', { line: 2, offset: 25 }]);
		const refs = await send('references', thingDecl);
		check('references', failed(refs) ?? refs.body.refs.map(loc), ['node_modules/lib/dist/index.d.ts:2:25', 'one/main.ts:1:10', 'one/main.ts:3:18']);
	});
	for (const [command, args, read, expected] of [
		['implementation', thingDecl, b => b.map(loc), ['node_modules/lib/dist/index.d.ts:2:25']],
		['documentHighlights', { ...thingDecl, filesToSearch: [LIB] }, b => b.flatMap(f => f.highlightSpans.map(s => `${rel(f.file)}:${s.start.line}:${s.start.offset}:${s.kind}`)), ['node_modules/lib/dist/index.d.ts:2:25:writtenReference']],
		['fileReferences', { file: LIB }, b => b.refs.map(loc), ['one/main.ts:1:29']],
	]) {
		await session(`after a definition into it, ${command}`, async ({ send, open, check }) => {
			await open('one/main.ts');
			await send('definition', { file: path.join(root, 'one/main.ts'), line: 3, offset: 18 });
			const r = await send(command, args);
			check(command, failed(r) ?? read(r.body), expected);
		});
	}

	// The client opens the .d.ts after the project loaded (VS Code F12 into a
	// package): the file stays in the project that holds it.
	await session('opened after load', async ({ send, open, check }) => {
		await open('one/main.ts');
		await open('node_modules/lib/dist/index.d.ts');
		const info = await send('projectInfo', { file: LIB, needFileNameList: false });
		check('projectInfo', failed(info) ?? rel(info.body.configFileName), 'one/tsconfig.json');
		const hl = await send('documentHighlights', { ...thingDecl, filesToSearch: [LIB, path.join(root, 'one/main.ts')] });
		check('documentHighlights', failed(hl) ?? hl.body.flatMap(f => f.highlightSpans.map(s => `${rel(f.file)}:${s.start.line}:${s.start.offset}:${s.kind}`)), ['node_modules/lib/dist/index.d.ts:2:25:writtenReference', 'one/main.ts:1:10:writtenReference', 'one/main.ts:3:18:reference']);
		const fr = await send('fileReferences', { file: LIB });
		check('fileReferences', failed(fr) ?? fr.body.refs.map(loc), ['one/main.ts:1:29']);
		const nav = await send('navtree', { file: LIB });
		check('navtree module span', failed(nav) ?? nav.body.spans.map(s => `${s.start.line}:${s.start.offset}-${s.end.line}:${s.end.offset}`), ['1:1-4:1']);
	});

	// Two projects hold the file: each one's program attaches it, and the
	// default project is the one stock picks (the first to load).
	await session('two projects', async ({ send, open, check }) => {
		await open('b/main.ts');
		await open('a/main.ts');
		const info = await send('projectInfo', { file: LIB, needFileNameList: false });
		check('projectInfo', failed(info) ?? rel(info.body.configFileName), 'b/tsconfig.json');
		const refs = await send('references', thingDecl);
		check('references', failed(refs) ?? refs.body.refs.map(loc), ['node_modules/lib/dist/index.d.ts:2:25', 'b/main.ts:1:10', 'b/main.ts:3:18', 'a/main.ts:1:10', 'a/main.ts:3:18']);
	});
}
finally {
	fs.rmSync(root, { recursive: true, force: true });
}
console.log(bad ? `FAIL ${bad} check(s)` : 'PASS');
process.exit(bad ? 1 : 0);
