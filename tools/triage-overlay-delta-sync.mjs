#!/usr/bin/env node
/**
 * Edit witness: a tsserver `change` sequence must reach the bridge as edits of
 * the text that the program was made with, and Go's text after the sequence must equal the host text — proven by
 * resolving identifiers inserted mid-sequence. Covers multi-file,
 * interleaved edits, an astral (surrogate-pair) boundary before an edit, and
 * an open buffer emptied to "" (real content, not "no host content").
 *
 * The trace (TNB_TRACE_RPC) tells what was sent: the text of a file goes with the
 * program, and from then on only edits.
 *
 * Then which file it is makes no difference: a file named like a default
 * library (`lib.ts`, `lib.d.ts`, `lib.test.ts`), one of an installed package, a
 * real default library and one outside the tsconfig's include reach the
 * importing file while they are typed in, a rename finds its places in the
 * typed text, and closing the tab unsaved takes the edit back.
 *
 * And where it cuts: an edit may start or end between the two halves (UTF-16
 * surrogates) of an emoji, or leave a half without the other. TypeScript 7 then
 * has the text that saving the file would write, and every place after it is
 * where the editor has it.
 *
 * Usage: node tools/triage-overlay-delta-sync.mjs
 * Exit: 0 = PASS.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const tnbPath = path.join(repoRoot, 'lib', 'tsserver.js');
const traceFile = '/tmp/tnb-delta-sync-trace.log';
fs.rmSync(traceFile, { force: true });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-delta-'));
const mainTs = path.join(dir, 'main.ts');
const otherTs = path.join(dir, 'other.ts');
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
	compilerOptions: { strict: true, noEmit: true, target: 'es2022' },
	include: ['*.ts'],
}));
const mainV0 = `const emoji = "😀😀";
const before = 1;
`;
const otherV0 = `export const other = "v1";
`;
fs.writeFileSync(mainTs, mainV0);
fs.writeFileSync(otherTs, otherV0);

// Host-text mirror: the witness composes every edit locally so query
// positions are computed from the true current text, never hand-counted.
const hostText = new Map([[mainTs, mainV0], [otherTs, otherV0]]);
function lineCol(text, index) {
	const pre = text.slice(0, index).split('\n');
	return { line: pre.length, offset: pre[pre.length - 1].length + 1 };
}
async function edit(send, file, at, deleteLen, insert) {
	const text = hostText.get(file);
	const start = lineCol(text, at);
	const end = lineCol(text, at + deleteLen);
	await send('change', { file, line: start.line, offset: start.offset, endLine: end.line, endOffset: end.offset, insertString: insert }, 30_000);
	hostText.set(file, text.slice(0, at) + insert + text.slice(at + deleteLen));
}

const CMD = 30_000;
let bad = 0;
const fail = msg => { bad++; console.error(`FAIL ${msg}`); };

await withTsserver(
	{ tsserverPath: tnbPath, args: ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'], env: tnbHarnessEnv({ TNB_TRACE_RPC: '1', TNB_TRACE_RPC_FILE: traceFile }), deadlineMs: 5 * 60 * 1000 },
	async ({ send }) => {
		await send('updateOpen', { changedFiles: [], closedFiles: [], openFiles: [
			{ file: mainTs, fileContent: mainV0, projectRootPath: dir },
			{ file: otherTs, fileContent: otherV0, projectRootPath: dir },
		] }, CMD);
		const warm = await send('quickinfo', { file: mainTs, line: 2, offset: 7 }, CMD);
		if (!warm?.success) fail(`warm quickinfo unsuccessful: ${warm?.message}`);

		const qiAt = async (file, needle, round) => {
			const text = hostText.get(file);
			const at = text.indexOf(needle);
			if (at < 0) { fail(`${round}: needle ${needle} not in host text`); return ''; }
			const pos = lineCol(text, at);
			const r = await send('quickinfo', { file, line: pos.line, offset: pos.offset }, CMD);
			return r?.body?.displayString ?? `<unsuccessful:${r?.message}>`;
		};

		// Round 1: one edit.
		await edit(send, mainTs, mainV0.length, 0, 'const deltaBase = 1;\n');
		const d1 = await qiAt(mainTs, 'deltaBase', 'round1');
		if (!d1.includes('deltaBase') || !d1.includes('1')) fail(`round1 deltaBase: ${JSON.stringify(d1)}`);
		else console.log(`ok round1: ${d1}`);

		// Round 2 (edits): append a marker, then replace an initializer.
		await edit(send, mainTs, hostText.get(mainTs).length, 0, 'const deltaMarker = 42;\n');
		const beforeAt = hostText.get(mainTs).indexOf('= 1;') + 2;
		await edit(send, mainTs, beforeAt, 1, '100');
		// Round 2, second file: interleaved value replace.
		const otherAt = hostText.get(otherTs).indexOf('"v1"');
		await edit(send, otherTs, otherAt, 4, '"v2-longer"');
		// Round 2, astral boundary: comment right after the surrogate pairs.
		const astralAt = hostText.get(mainTs).indexOf('"😀😀"') + 6;
		await edit(send, mainTs, astralAt, 0, ' /* past-astral */');

		const d2 = await qiAt(mainTs, 'deltaMarker', 'round2');
		if (!d2.includes('deltaMarker') || !d2.includes('42')) fail(`round2 deltaMarker: ${JSON.stringify(d2)}`);
		else console.log(`ok round2 deltaMarker: ${d2}`);
		const d3 = await qiAt(mainTs, 'before', 'round2');
		if (!d3.includes('100')) fail(`round2 before replace: ${JSON.stringify(d3)}`);
		else console.log(`ok round2 before: ${d3}`);
		const d4 = await qiAt(otherTs, 'other', 'round2');
		if (!d4.includes('v2-longer')) fail(`round2 other: ${JSON.stringify(d4)}`);
		else console.log(`ok round2 other: ${d4}`);

		// Round 3: an open buffer emptied to "" is real content. A stale Go
		// overlay still exports `other`; the emptied one is not a module (2306).
		await edit(send, mainTs, hostText.get(mainTs).length, 0, 'import { other } from "./other";\nexport const useOther = other;\n');
		await edit(send, otherTs, 0, hostText.get(otherTs).length, '');
		const diags = await send('semanticDiagnosticsSync', { file: mainTs }, CMD);
		const codes = (diags?.body ?? []).map(d => d.code);
		if (!codes.includes(2306)) fail(`round3 emptied other.ts: expected 2306 on main.ts, got ${JSON.stringify(codes)}`);
		else console.log(`ok round3 emptied buffer: ${JSON.stringify(codes)}`);
	},
);

// ── What was sent ───────────────────────────────────────────────────────────
const events = fs.readFileSync(traceFile, 'utf8').split('\n').map(l => l.match(/program\.update texts=(\d+) edits=(\d+)/)).filter(Boolean).map(([, texts, edits]) => [+texts, +edits]).filter(([texts]) => texts);
console.log(`texts and edits among them, by request: ${JSON.stringify(events)}`);
const whole = events.reduce((sum, [texts, edits]) => sum + texts - edits, 0);
if (whole) fail(`only edits are sent after the program was made: ${whole} whole texts`);
if (!events.some(([, edits]) => edits)) fail('no edit was sent');

// ── A file that is opened as it was read ────────────────────────────────────
const shared = path.join(dir, 'opened', 'shared.d.ts'), mains = ['a', 'b', 'c'].map(name => path.join(dir, 'opened', name, 'main.ts'));
fs.mkdirSync(path.dirname(shared));
fs.writeFileSync(shared, 'export declare const v: number;\n');
for (const main of mains) {
	fs.mkdirSync(path.dirname(main));
	fs.writeFileSync(path.join(path.dirname(main), 'tsconfig.json'), '{ "compilerOptions": { "strict": true, "noEmit": true, "types": [] } }');
	fs.writeFileSync(main, 'import { v } from "../shared";\nexport const x: number = v;\n');
}
fs.rmSync(traceFile);
await withTsserver(
	{ tsserverPath: tnbPath, args: ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'], env: tnbHarnessEnv({ TNB_TRACE_RPC: '1', TNB_TRACE_RPC_FILE: traceFile }), deadlineMs: 5 * 60 * 1000 },
	async ({ send }) => {
		const open = file => send('updateOpen', { changedFiles: [], closedFiles: [], openFiles: [{ file, fileContent: fs.readFileSync(file, 'utf8') }] }, CMD);
		const ask = async what => {
			for (const file of mains) {
				const hover = await send('quickinfo', { file, line: 1, offset: 10 }, CMD), r = await send('semanticDiagnosticsSync', { file }, CMD);
				const got = `${hover?.body?.displayString.split('\n')[0]} ${r?.success ? r.body.map(d => d.code).join() : r?.message}`, expected = what === 'typed in' ? '(alias) const v: string 2322' : '(alias) const v: number ';
				if (got !== expected) fail(`a file of three projects, ${what}: ${JSON.stringify(got)} in ${path.basename(path.dirname(file))}, expected ${JSON.stringify(expected)}`);
			}
		};
		for (const file of mains) await open(file);
		await ask('closed');
		const from = fs.readFileSync(traceFile, 'utf8').length;
		await open(shared);
		await ask('opened');
		const trace = fs.readFileSync(traceFile, 'utf8').slice(from), sent = [...trace.matchAll(/program\.update texts=(\d+) edits=(\d+)/g)].map(([, texts, edits]) => `${texts}-${edits}`).join(' '), read = trace.split('\n').filter(l => / ENTER .*getFileTexts/.test(l)).length;
		if (sent !== '1-1 1-1 1-1' || read !== 1) fail(`a file of three projects is opened as it was read: texts and edits ${sent}, and its text was read ${read} times`);
		else console.log('ok a file of three projects is opened as it was read: no text is sent, and one is read');
		await send('change', { file: shared, line: 1, offset: 25, endLine: 1, endOffset: 31, insertString: 'string' }, CMD);
		await ask('typed in');
	},
);

// ── Which file is edited ────────────────────────────────────────────────────
const project = path.join(dir, 'names');
const before = 'export declare const v: number;\nexport declare function hello(): void;\n';
const typed = '// one more line\nexport declare const v: string;\nexport declare function hello(): void;\n';
const importer = specifier => `import { v, hello } from "${specifier}";\nexport const x: number = v;\nhello();\n`;
const edited = [
	['other.ts', './other'],
	['lib.ts', './lib'],
	['types/lib.d.ts', './types/lib'],
	['lib.test.ts', './lib.test'],
	['../outside/shared.ts', '../outside/shared'],
	['node_modules/pkg/index.d.ts', 'pkg'],
];
const write = (name, text) => {
	fs.mkdirSync(path.dirname(path.join(project, name)), { recursive: true });
	fs.writeFileSync(path.join(project, name), text);
};
write('tsconfig.json', JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], module: 'esnext', moduleResolution: 'bundler', target: 'es2022' } }));
write('node_modules/pkg/package.json', '{ "name": "pkg", "version": "1.0.0", "types": "index.d.ts" }');
edited.forEach(([name, specifier], i) => {
	write(name, before);
	write(`use${i}.ts`, importer(specifier));
});
write('array.ts', 'export const x: number = [1].typedIntoTheLibrary;\n');

await withTsserver(
	{ tsserverPath: tnbPath, args: ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'], env: tnbHarnessEnv(), deadlineMs: 5 * 60 * 1000 },
	async ({ send }) => {
		const open = file => send('updateOpen', { changedFiles: [], closedFiles: [], openFiles: [{ file }] }, CMD);
		const close = file => send('updateOpen', { changedFiles: [], closedFiles: [file], openFiles: [] }, CMD);
		const codes = async file => {
			const r = await send('semanticDiagnosticsSync', { file }, CMD);
			return r?.success ? r.body.map(d => d.code).join() : `unsuccessful: ${r?.message}`;
		};
		const check = (what, got, expected) => {
			if (got !== expected) fail(`${what}: ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
			else console.log(`ok ${what}: ${JSON.stringify(got)}`);
		};
		for (const [i, [name, specifier]] of edited.entries()) {
			const file = path.join(project, name);
			const use = path.join(project, `use${i}.ts`);
			hostText.set(file, before);
			await open(use);
			await open(file);
			check(`${name}, opened`, await codes(use), '');
			await edit(send, file, 0, before.length, typed);
			check(`${name}, typed in`, await codes(use), '2322');
			const refs = await send('references', { file, ...lineCol(typed, typed.indexOf('hello')) }, CMD);
			check(`${name}, references`, (refs?.body?.refs ?? []).map(r => `${path.basename(r.file)}:${r.start.line}:${r.start.offset}`).sort().join(' '),
				[`${path.basename(name)}:3:25`, `use${i}.ts:1:13`, `use${i}.ts:3:1`].sort().join(' '));
			if (!name.startsWith('node_modules')) {
				const text = importer(specifier);
				const rename = await send('rename', { file: use, ...lineCol(text, text.indexOf('hello')) }, CMD);
				const inFile = rename?.body?.locs?.find(l => path.basename(l.file) === path.basename(name));
				check(`${name}, rename`, (inFile?.locs ?? []).map(l => `${l.start.line}:${l.start.offset}`).join(), '3:25');
			}
			await close(file);
			check(`${name}, closed unsaved`, await codes(use), '');
			await close(use);
		}
		const array = path.join(project, 'array.ts');
		await open(array);
		const { body } = await send('projectInfo', { file: array, needFileNameList: true }, CMD);
		const library = body.fileNames.find(f => f.endsWith('/lib.es5.d.ts'));
		await open(library);
		check('default library, opened', await codes(array), '2339');
		await send('change', { file: library, line: 1, offset: 1, endLine: 1, endOffset: 1, insertString: 'interface Array<T> { typedIntoTheLibrary: string }\n' }, CMD);
		check('default library, typed in', await codes(array), '2322');
		await close(library);
		check('default library, closed unsaved', await codes(array), '2339');
	},
);

// ── Where an edit cuts ──────────────────────────────────────────────────────
const faces = path.join(dir, 'faces', 'main.ts');
const start = 'const face = "', end = '";\nexport const after = 1;\n';
const pieces = ['\ud83d', '\ud83c', '\ude00', '\ude01', '😀', '😁', 'é', 'x', ''];
let seed = 1;
const random = n => (seed = seed * 48271 % 0x7fffffff) % n;
fs.mkdirSync(path.dirname(faces));
fs.writeFileSync(path.join(dir, 'faces', 'tsconfig.json'), '{ "compilerOptions": { "strict": true, "types": [] } }');
fs.writeFileSync(faces, '');
await withTsserver(
	{ tsserverPath: tnbPath, args: ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'], env: tnbHarnessEnv(), deadlineMs: 5 * 60 * 1000 },
	async ({ send }) => {
		const hover = async (line, offset) => {
			const { body, message } = await send('quickinfo', { file: faces, line, offset }, CMD);
			return body ? `${body.displayString} at ${body.start.line}:${body.start.offset}` : message.split('\n')[0];
		};
		const check = async what => {
			const face = hostText.get(faces).slice(start.length, -end.length).toWellFormed();
			const got = `${await hover(1, 7)}, ${await hover(2, 14)}`, expected = `const face: "${face}" at 1:7, const after: 1 at 2:14`;
			if (got !== expected) fail(`where an edit cuts, ${what}: ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
			return got === expected;
		};
		const open = async (what, face) => {
			hostText.set(faces, start + face + end);
			await send('updateOpen', { changedFiles: [], closedFiles: [faces], openFiles: [] }, CMD);
			await send('updateOpen', { changedFiles: [], closedFiles: [], openFiles: [{ file: faces, fileContent: hostText.get(faces), projectRootPath: path.dirname(faces) }] }, CMD);
			return await check(what);
		};
		await open('two emoji', '😀 x 😁');
		await edit(send, faces, start.length + 1, 5, '');
		await check('from the middle of one to the middle of the other');
		await open('half an emoji in the text of a tab', '\ud83d');
		let steps = 0;
		for (let same = await open('more of them', '😀 \ud83d x 😁'); same && steps < 400; steps++) {
			for (let edits = 1 + random(3); edits; edits--) {
				const length = hostText.get(faces).length - start.length - end.length, at = random(length + 1);
				await edit(send, faces, start.length + at, Math.min(length - at, random(length > 12 ? 9 : 4)), pieces[random(pieces.length)]);
			}
			same = await check(`step ${steps}`);
		}
		if (!bad) console.log(`ok where an edit cuts: ${steps} texts`);
	},
);
fs.rmSync(dir, { recursive: true, force: true });

console.log(bad === 0 ? 'VERDICT: PASS' : 'VERDICT: FAIL');
process.exit(bad === 0 ? 0 : 1);
