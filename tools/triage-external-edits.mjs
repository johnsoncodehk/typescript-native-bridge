#!/usr/bin/env node
/**
 * External-edit witness (issue #49): a file rewritten on disk outside the
 * host (git checkout, generator, another tool) must reach tsgo — TNB keeps
 * Go's disk view frozen at first read unless the JS side tells it. Three
 * repros from the issue, each run against the TNB fork and stock
 * typescript@6.0.3, asserting phase-by-phase stock-identical results:
 *   - estree:   typescript-eslint classic `project:` path — watch program
 *               lints a.ts; an unsaved buffer over an unchanged disk file
 *               (issue #87: no disk stamp moves, only the watch host's own
 *               Changed event), an external rewrite and an unsaved buffer
 *               over a rewrite must each change the linted file's
 *               diagnostics like stock, in the lint that sends the text.
 *   - tsserver: external rewrite of a.ts + the client's buffer re-sync
 *               (re-open, updateOpen changedFiles, reload — issue #74) must
 *               clear the dependent b.ts diagnostic and classify a.ts at its
 *               new offsets.
 *   - tsslookup: a missing import created later outside the config's
 *               directory, a package installed into a missing node_modules
 *               (also after edits to another open file let Go clone the
 *               program, and an @types package for `"types": ["*"]`, then
 *               one beside it, also one that comes while the server's watcher
 *               still waits for the directory, and one whose file comes
 *               when tsgo has just looked for it), and an
 *               import the client edits in before its file is created must
 *               reach the next request like stock (stock's
 *               failed-lookup watchers; the project watches Go's lookups).
 *               And what the build did find outside of the config's files: a
 *               file of another directory rewritten, replaced by one with an
 *               older time, and deleted, and a package whose package.json
 *               names other types, with no edit in between (stock's closed
 *               file and package.json watchers). And a config that changes
 *               lists its files in the same order as before, whichever of
 *               them are open. And what Go still holds of a file the disk
 *               took over: a file renamed from .ts to .tsx, and one saved and
 *               then rewritten by another program, the open text following.
 *   - tscwatch: plain `tsc -w` — content edit must clear the error, file add
 *               must surface the new file's error, file delete must surface
 *               the importer's TS2307 (Go keeps serving its frozen read of a
 *               deleted file unless told), a config that then excludes a file
 *               must drop that file's error, output text stock-equal.
 *   - stablecache: external rewrite of a node_modules .d.ts under a
 *               constant-version host must re-materialize the host AST on the
 *               JS side (stock does; the bridge's disk stamp must evict its
 *               stable host-SF cache so JS agrees with Go).
 *   - createprogram: repeated plain ts.createProgram with no watcher at all —
 *               stock re-reads disk on every program; each rewrite (fresh
 *               file, aged file rewritten to the same size, back-to-back
 *               rewrite) must move the diagnostics like stock, and so must
 *               deleting an imported file (TS2307 — the disk stamp is the
 *               only signal such a program has) and recreating it. The same
 *               beside a language service of another project: the programs
 *               still read disk and have their own roots only, and the service
 *               keeps its answers. And a program answers from its own files
 *               after another one was created.
 *   - service:  a language service whose versions follow the disk: a root,
 *               an imported file and one that only the host names rewritten, replaced by an older one, edited
 *               without saving, saved, closed, rewritten again and deleted move the
 *               diagnostics like stock, and so does a deleted root that
 *               nothing imports; and a request after an edit asks the
 *               host for the texts of the files that may have changed, not
 *               for each file's.
 *   - latefile: a rewritten file new to the config (imported, not a root)
 *               behind a host serving unsaved text for it must check the
 *               host text, then disk again under a plain host, like stock.
 *   - watchreuse: the other direction — what does NOT change must not
 *               rebuild. A watch program's getProgram() with nothing changed,
 *               and after a Changed event whose text is the program's own
 *               (typescript-estree fires one for every file it lints first),
 *               and after a touch that moves only the mtime (a no-op save),
 *               keeps the program like stock; a file created under the
 *               config's directory that an import was missing, a content
 *               edit, a missing import created outside the config's
 *               directory and a package installed into a missing
 *               node_modules (stock's failed-lookup watchers) still rebuild,
 *               the install also after a one-file edit that let Go clone
 *               the program (`clone` mode), and so does a package.json that
 *               names other types. Each program's getSourceFiles()
 *               is one array that holds the SourceFile getSourceFile gives,
 *               also one that is parsed later, like stock's.
 *   - hosttext: a CompilerHost serving its own text for an on-disk file,
 *               nothing on disk moving: every program checks that text, like
 *               stock, with or without configFilePath, for a root, an imported
 *               file and one that nobody reads. (Before, a file that was read
 *               through the program was one program late, and one that nobody
 *               read never came.)
 *   - shared:   two watch programs that have a file in common, of two configs
 *               and of one config with other options, and typescript-eslint
 *               with two projects. Each has to see every edit of the file:
 *               before, a watch program asked whether the session had the new
 *               text, and the one that was asked second heard that nothing
 *               had changed.
 * Usage: node tools/triage-external-edits.mjs [estree|tsserver|tsslookup|tscwatch|stablecache|createprogram|service|latefile|watchreuse|hosttext|shared...]
 * Exit: 0 = PASS, 1 = FAIL. Network required on first run (stock pack).
 *
 * v5 classification: bridge-contract surface — stock's own watch/session
 * code delivers external changes to the program; the bridge must carry them
 * to tsgo (fileChanges / overlay push). Stock-gated by construction
 * (every phase asserts TNB === stock).
 */
import { execFileSync, execSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The package the estree fixture links as `typescript`: lib's realpath parent,
// since an isolated tools copy (the CI witness job) has lib/ but no package.json.
const tnbPackageRoot = path.dirname(fs.realpathSync(path.join(repoRoot, 'lib')));
const cacheRoot = '/tmp/tnb-fw-fixtures';
const stockDir = path.join(cacheRoot, 'stock-ts');
const estreeDir = path.join(cacheRoot, 'estree');
const scratchRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'external-edits-')));
process.on('exit', () => fs.rmSync(scratchRoot, { recursive: true, force: true }));
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

function ensureStock() {
	if (fs.existsSync(path.join(stockDir, 'package', 'lib', 'typescript.js'))) return;
	fs.mkdirSync(stockDir, { recursive: true });
	execSync('npm pack typescript@6.0.3 --silent', { cwd: stockDir, stdio: 'ignore' });
	execSync('tar -xzf typescript-6.0.3.tgz', { cwd: stockDir, stdio: 'ignore' });
}

const stockPkg = path.join(stockDir, 'package');
const tnbEnv = {
	...process.env,
	TNB_PARENT_PID: String(process.pid),
};

function runNode(scriptPath, args, cwd) {
	try {
		return execFileSync('node', [scriptPath, ...args], { cwd, encoding: 'utf8', env: tnbEnv, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
	}
	catch (e) {
		return (e.stdout ?? '') + (e.stderr ?? '') + `\n[driver exited ${e.status ?? e.signal}]`;
	}
}

// ── Repro 1: typescript-eslint classic project: path ─────────────────────

const ESTREE_DRIVER = `
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseAndGenerateServices } from '@typescript-eslint/typescript-estree';

const dir = ${JSON.stringify(path.join(scratchRoot, 'estree'))};
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
const target = path.join(dir, 'a.ts');
fs.writeFileSync(target, 'export const a: number = 1;\\n');
fs.writeFileSync(path.join(dir, 'entry.ts'), 'import { a } from "./a";\\nexport const b: number = a;\\n');
fs.writeFileSync(path.join(dir, 'tsconfig.json'),
	JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ['*.ts'] }));
// Aged, so the cold program's disk stamps are ordered: a stamp re-sent as
// unordered would carry the unsaved-buffer stage below without the host event.
const aged = new Date(Date.now() - 60_000);
for (const f of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, f), aged, aged);

const opts = { filePath: target, project: ['./tsconfig.json'], tsconfigRootDir: dir };
const diags = (code) => {
	const s = parseAndGenerateServices(code, { ...opts, code });
	const sf = s.services.program.getSourceFile(target);
	return s.services.program.getSemanticDiagnostics(sf).map(d => d.code);
};

console.log('cold:', diags(fs.readFileSync(target, 'utf8')));
// Issue #87: disk untouched, only the linted text differs.
console.log('buffer over unchanged disk:', diags('export const a: number = "unsaved";\\n'));
console.log('disk text again:', diags(fs.readFileSync(target, 'utf8')));
fs.writeFileSync(target, 'export const a: number = "not a number";\\n'); // external edit
console.log('after disk edit:', diags(fs.readFileSync(target, 'utf8')));
fs.writeFileSync(target, 'export const a: number = 1;\\n');
console.log('unsaved buffer:', diags('export const a: number = "unsaved";\\n')); // never written to disk
`;

function estreePhases(out) {
	const grab = (label) => {
		const m = out.match(new RegExp(label + ': \\[([^\\]]*)\\]'));
		if (!m) return undefined;
		return m[1].split(',').map(s => s.trim()).filter(Boolean).map(Number).sort((a, b) => a - b);
	};
	return { cold: grab('cold'), buffer: grab('buffer over unchanged disk'), diskAgain: grab('disk text again'), edited: grab('after disk edit'), unsaved: grab('unsaved buffer') };
}

function ensureEstree() {
	if (fs.existsSync(path.join(estreeDir, 'node_modules', '@typescript-eslint', 'typescript-estree'))) return;
	fs.mkdirSync(estreeDir, { recursive: true });
	fs.writeFileSync(path.join(estreeDir, 'package.json'), '{ "private": true }\n');
	execSync('npm install --no-audit --no-fund @typescript-eslint/typescript-estree@8.70.1', { cwd: estreeDir, stdio: 'ignore' });
}

/** What a driver that loads typescript-eslint prints with each of the two. */
function runWithEstree(text) {
	ensureEstree();
	// Driver must live inside the fixture: ESM resolves the bare
	// @typescript-eslint import relative to the driver file, not cwd.
	const driver = path.join(estreeDir, '.tnb-49-driver.mjs');
	fs.writeFileSync(driver, text);
	const tsLink = path.join(estreeDir, 'node_modules', 'typescript');
	const linkTo = (target) => { fs.rmSync(tsLink, { force: true, recursive: true }); fs.symlinkSync(target, tsLink); };
	let outTnb, outStock;
	linkTo(tnbPackageRoot);
	try {
		outTnb = runNode(driver, [], estreeDir);
		linkTo(stockPkg);
		outStock = runNode(driver, [], estreeDir);
	}
	finally {
		linkTo(tnbPackageRoot);
		fs.rmSync(driver, { force: true });
	}
	return { outTnb, outStock };
}

function runEstree() {
	const { outTnb, outStock } = runWithEstree(ESTREE_DRIVER);
	const tnb = estreePhases(outTnb), stock = estreePhases(outStock);
	const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
	if (!(stock.cold?.length === 0 && eq(stock.buffer, [2322]) && stock.diskAgain?.length === 0 && eq(stock.edited, [2322]) && eq(stock.unsaved, [2322]))) {
		return fail('estree', `stock control diverged from issue table: ${JSON.stringify(stock)}\n${outStock}`);
	}
	if (!eq(tnb, stock)) {
		return fail('estree', `phase mismatch vs stock:\n  tnb:   ${JSON.stringify(tnb)}\n  stock: ${JSON.stringify(stock)}\n--- tnb output ---\n${outTnb}`);
	}
	console.log(`[estree] ok (cold=[], buffer over unchanged disk=[2322], disk again=[], after edit=[2322], unsaved=[2322], stock-identical)`);
	return true;
}

// ── Repro 2: tsserver external rewrite + IDE re-open ─────────────────────

const TSSERVER_DRIVER = `
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';

const dir = ${JSON.stringify(path.join(scratchRoot, 'tsserver'))};
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
const a = path.join(dir, 'a.ts'), b = path.join(dir, 'b.ts');
fs.writeFileSync(a, 'export const alpha = 1;\\n');
fs.writeFileSync(b, 'import { alpha } from "./a";\\nconst s: string = alpha;\\n');
fs.writeFileSync(path.join(dir, 'tsconfig.json'),
	JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, include: ['*.ts'] }));

const srv = spawn('node', [process.argv[2], '--disableAutomaticTypingAcquisition'], { stdio: ['pipe', 'pipe', 'inherit'], env: process.env });
let buf = '', seq = 0; const pending = new Map();
srv.stdout.on('data', (d) => {
	buf += d;
	for (;;) {
		const m = buf.match(/Content-Length: (\\d+)\\r\\n\\r\\n/);
		if (!m || buf.length < m.index + m[0].length + +m[1]) return;
		const msg = JSON.parse(buf.slice(m.index + m[0].length, m.index + m[0].length + +m[1]));
		buf = buf.slice(m.index + m[0].length + +m[1]);
		if (msg.type === 'response') { pending.get(msg.request_seq)?.(msg); pending.delete(msg.request_seq); }
	}
});
const send = (command, args) => new Promise((res) => {
	const s = ++seq; pending.set(s, res);
	srv.stdin.write(JSON.stringify({ seq: s, type: 'request', command, arguments: args }) + '\\n');
});
const openBoth = (aText) => send('updateOpen', { openFiles: [
	{ file: a, fileContent: aText, scriptKindName: 'TS' },
	{ file: b, fileContent: fs.readFileSync(b, 'utf8'), scriptKindName: 'TS' },
] }); // fire-and-forget; the awaited requests below order after it
const bDiags = async () => (await send('semanticDiagnosticsSync', { file: b })).body?.length;
const aSpans = async () => (await send('encodedSemanticClassifications-full',
	{ file: a, start: 0, length: fs.readFileSync(a, 'utf8').length, format: '2020' })).body?.spans;

const v1 = fs.readFileSync(a, 'utf8');
openBoth(v1);
console.log('before external rewrite: diags(b.ts) =', await bDiags());
// Shifted offsets: a stale Go text answers classifications at v1 positions.
fs.writeFileSync(a, '// shifted\\nfunction useThing() {}\\nexport const alpha = "str";\\nuseThing();\\n');
const v2 = fs.readFileSync(a, 'utf8');
// How the client re-syncs the open buffer after the rewrite (argv[3]).
const resync = {
	reopen: () => openBoth(v2),
	changedFiles: () => send('updateOpen', { changedFiles: [{ fileName: a, textChanges: [
		{ start: { line: 1, offset: 1 }, end: { line: v1.split('\\n').length, offset: 1 }, newText: v2 },
	] }] }),
	reload: () => send('reload', { file: a, tmpfile: a }),
}[process.argv[3]];
await resync();
console.log('after external rewrite:  diags(b.ts) =', await bDiags());
console.log('after external rewrite:  spans(a.ts) =', JSON.stringify(await aSpans()));
srv.kill();
process.exit(0);
`;

// reopen: #49 (openFiles re-send). changedFiles / reload: #74 — the reused
// tsserver program only syncs through the query-path overlay push.
const TSSERVER_RESYNC_MODES = ['reopen', 'changedFiles', 'reload'];

function runTsserver() {
	const driver = path.join(scratchRoot, 'tsserver-driver.mjs');
	fs.writeFileSync(driver, TSSERVER_DRIVER);
	const parse = (out) => ({
		before: +out.match(/before external rewrite: diags\(b\.ts\) = (\d+)/)?.[1],
		after: +out.match(/after external rewrite:  diags\(b\.ts\) = (\d+)/)?.[1],
		spans: out.match(/after external rewrite:  spans\(a\.ts\) = (.*)/)?.[1],
	});
	for (const mode of TSSERVER_RESYNC_MODES) {
		const outTnb = runNode(driver, [path.join(repoRoot, 'lib', 'tsserver.js'), mode], scratchRoot);
		const outStock = runNode(driver, [path.join(stockPkg, 'lib', 'tsserver.js'), mode], scratchRoot);
		const tnb = parse(outTnb), stock = parse(outStock);
		if (stock.before !== 1 || stock.after !== 0 || !stock.spans || stock.spans === '[]') {
			return fail('tsserver', `${mode}: stock control diverged from issue table: ${JSON.stringify(stock)}\n${outStock}`);
		}
		if (JSON.stringify(tnb) !== JSON.stringify(stock)) {
			return fail('tsserver', `${mode}: phase mismatch vs stock:\n  tnb:   ${JSON.stringify(tnb)}\n  stock: ${JSON.stringify(stock)}\n--- tnb output ---\n${outTnb}`);
		}
	}
	console.log(`[tsserver] ok (${TSSERVER_RESYNC_MODES.join('/')}: before=1, after=0, rewritten-file classifications stock-identical)`);
	return true;
}

// ── Repro 2b: tsserver failed lookups ────────────────────────────────────
// A missing import is created later, or its package is installed into a
// missing node_modules: stock's resolution cache watches the failed lookups
// and the next request after the event sees the file; a tsgo-backed project
// takes the locations from Go's build (createTnbLookupWatch). `edit`: the
// client edits the import in first, so the watch must follow Go's rebuild of
// a kept program.

const TSSLOOKUP_DRIVER = `
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';

const mode = process.argv[3];
const dir = path.join(${JSON.stringify(path.join(scratchRoot, 'tsslookup'))}, mode);
fs.rmSync(dir, { recursive: true, force: true });
const app = path.join(dir, 'app');
fs.mkdirSync(path.join(app, 'src'), { recursive: true });
fs.mkdirSync(path.join(dir, 'lib'));
const main = path.join(app, 'src', 'main.ts');
const imported = mode.startsWith('pkg') ? "import { o } from 'pkg';\\nexport const n: number = o;\\n" : "import { o } from '../../lib/o';\\nexport const n: number = o;\\n";
const pkg = path.join(app, 'node_modules', 'pkg'), root = mode.startsWith('root-') && path.join(app, 'src', 'root.vue');
const lib = (name, type, value) => fs.writeFileSync(path.join(dir, 'lib', name + '.ts'), 'export const ' + name + ': ' + type + ' = ' + value + ';\\n');
const found = "import { rewritten } from '../../lib/rewritten';\\nimport { older } from '../../lib/older';\\nimport { gone } from '../../lib/gone';\\nimport { p } from 'pkg';\\nexport const a: number = rewritten;\\nexport const b: number = older;\\nexport const c: number = gone;\\nexport const d: number = p;\\n";
if (mode === 'found') {
	for (const name of ['rewritten', 'older', 'gone']) lib(name, 'number', '1');
	fs.mkdirSync(pkg, { recursive: true });
	fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"pkg","types":"one.d.ts"}');
	fs.writeFileSync(path.join(pkg, 'one.d.ts'), 'export declare const p: number;\\n');
	fs.writeFileSync(path.join(pkg, 'two.d.ts'), 'export declare const p: string;\\n');
}
const initial = mode === 'edit' ? 'export const n: number = 1;\\n' : mode === 'found' ? found : mode === 'config' ? 'const unused = 1;\\nexport {};\\n' : ['types', 'waiting', 'late'].includes(mode) ? 'export const n: number = ofTypesPackage;\\nexport const m: number = ofTheNext;\\n' : mode === 'renamed' || mode === 'saved' ? imported.replace('../../lib/o', './o') : imported;
const o = path.join(app, 'src', 'o.ts'), number = 'export const o = 1;\\n', string = "export const o = 'x';\\n";
if (mode === 'renamed' || mode === 'saved') fs.writeFileSync(o, number);
fs.writeFileSync(main, initial);
const opened = [];
if (mode === 'config') {
	fs.mkdirSync(path.join(app, 'src', 'open'));
	for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'open/i', 'open/j', 'open/k', 'open/l', 'open/m', 'open/n']) {
		const file = path.join(app, 'src', name + '.ts');
		fs.writeFileSync(file, 'export {};\\n');
		if (/[cf]$|open/.test(name)) opened.unshift({ file, fileContent: 'export {};\\n', scriptKindName: 'TS' });
	}
}
fs.writeFileSync(path.join(app, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: ['types', 'waiting', 'late'].includes(mode) ? ['*'] : [], ...(mode === 'renamed' ? { jsx: 'preserve' } : {}) }, include: ['src'] }));

const next = path.join(app, 'node_modules', '@types', 'next', 'index.d.ts'), ofTheNext = 'declare const ofTheNext: string;\\n';
const preload = path.join(dir, 'preload.cjs');
if (mode === 'late') {
	fs.mkdirSync(path.join(app, 'node_modules', '@types', 'auto'), { recursive: true });
	fs.writeFileSync(path.join(app, 'node_modules', '@types', 'auto', 'index.d.ts'), 'declare const ofTypesPackage: string;\\n');
	// Written when tsgo has told the server that the file is missing.
	fs.writeFileSync(preload, 'const fs = require("fs"), next = ' + JSON.stringify(next) + ', state = globalThis[Symbol.for("typescript-native-bridge.bridgeState")] = {}; let client; Object.defineProperty(state, "client", { get: () => client, set(value) { client = value; const { apiRequest } = client; client.apiRequest = function (method, params) { const answer = apiRequest.call(this, method, params); if (method === "getLookupLocations" && fs.existsSync(require("path").dirname(next)) && !fs.existsSync(next)) fs.writeFileSync(next, ' + JSON.stringify(ofTheNext) + '); return answer; }; } });');
}
if (mode === 'waiting') {
	// The server's watcher on a missing directory asks every now and then whether it is there. Here it always learns so
	// when the second package is in it: that one has no event of its own.
	fs.writeFileSync(preload, 'const fs = require("fs"), next = ' + JSON.stringify(next) + ', { watchFile, unwatchFile } = fs, waiting = new Map(); fs.watchFile = (name, options, listener) => { if (name !== require("path").join(next, "../..")) return watchFile(name, options, listener); const wait = (...stats) => fs.existsSync(next) ? listener(...stats) : setTimeout(wait, 20, ...stats); waiting.set(listener, wait); return watchFile(name, options, wait); }; fs.unwatchFile = (name, listener) => unwatchFile(name, waiting.get(listener) ?? listener);');
}
const srv = spawn('node', [...fs.existsSync(preload) ? ['--require', preload] : [], process.argv[2], '--disableAutomaticTypingAcquisition'], { stdio: ['pipe', 'pipe', 'inherit'], env: process.env });
let buf = '', seq = 0; const pending = new Map();
srv.stdout.on('data', (d) => {
	buf += d;
	for (;;) {
		const m = buf.match(/Content-Length: (\\d+)\\r\\n\\r\\n/);
		if (!m || buf.length < m.index + m[0].length + +m[1]) return;
		const msg = JSON.parse(buf.slice(m.index + m[0].length, m.index + m[0].length + +m[1]));
		buf = buf.slice(m.index + m[0].length + +m[1]);
		if (msg.type === 'response') { pending.get(msg.request_seq)?.(msg); pending.delete(msg.request_seq); }
	}
});
const send = (command, args) => new Promise((res) => {
	const s = ++seq; pending.set(s, res);
	srv.stdin.write(JSON.stringify({ seq: s, type: 'request', command, arguments: args }) + '\\n');
});
const files = async () => (await send('projectInfo', { file: main, needFileNameList: true })).body.fileNames.map(f => path.basename(f)).filter(f => !/^lib\\.|json$/.test(f)).map(f => f.replace('.ts', '')).join(' ');
const codes = async () => (mode === 'config' || root ? await files() + ' ' : '') + JSON.stringify(((await send('semanticDiagnosticsSync', { file: main })).body ?? []).map(d => mode === 'found' ? d.start.line + ':' + d.code : d.code));

const other = path.join(app, 'src', 'other.ts');
fs.writeFileSync(other, 'export const k = 1;\\n');
if (root) {
	fs.writeFileSync(root, 'export {};\\n');
	await send('configure', { extraFileExtensions: [{ extension: '.vue', isMixedContent: true, scriptKind: 7 }] });
	if (mode.endsWith('-second')) {
		send('updateOpen', { openFiles: [{ file: other, fileContent: 'export const k = 1;\\n', scriptKindName: 'TS' }] });
		await send('semanticDiagnosticsSync', { file: other });
		send('updateOpen', { closedFiles: [other] });
	}
}
send('updateOpen', { openFiles: [{ file: main, fileContent: initial, scriptKindName: 'TS' }, ...opened, ...(mode === 'pkgedit2' ? [{ file: other, fileContent: 'export const k = 1;\\n', scriptKindName: 'TS' }] : []), ...(mode === 'saved' ? [{ file: o, fileContent: number, scriptKindName: 'TS' }] : [])] });
const seen = [await codes()];
// Polled: the server learns of a change from its own watchers.
const changed = async (from = seen.slice(-1)) => {
	let now = from[0];
	for (let i = 0; i < 40 && from.includes(now); i++) {
		await new Promise(r => setTimeout(r, 250));
		now = await codes();
	}
	seen.push(now);
};
if (mode === 'pkgedit2') {
	for (const line of [2, 3]) {
		await send('updateOpen', { changedFiles: [{ fileName: other, textChanges: [{ start: { line, offset: 1 }, end: { line, offset: 1 }, newText: '// ' + line + '\\n' }] }] });
		seen.push(await codes());
	}
}
if (mode === 'edit') {
	await send('updateOpen', { changedFiles: [{ fileName: main, textChanges: [{ start: { line: 1, offset: 1 }, end: { line: 2, offset: 1 }, newText: imported }] }] });
	seen.push(await codes());
}
if (mode === 'found') {
	lib('rewritten', 'string', "''");
	await changed();
	lib('older', 'string', "''");
	fs.utimesSync(path.join(dir, 'lib', 'older.ts'), new Date(0), new Date(0));
	await changed();
	fs.rmSync(path.join(dir, 'lib', 'gone.ts'));
	await changed();
	fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"pkg","types":"two.d.ts"}');
}
else if (root) {
	if (mode.startsWith('root-deleted')) fs.rmSync(root);
	else fs.renameSync(root, path.join(app, 'src', 'renamed.vue'));
}
else if (mode === 'renamed') {
	// The new file first, as git does it. When o.ts is written and then renamed, macOS can report the write
	// only: stock reads a file that is gone and answers "o.ts is not a module" (TS2306) from then on.
	fs.writeFileSync(o + 'x', string);
	fs.rmSync(o);
}
else if (mode === 'saved') {
	await send('updateOpen', { changedFiles: [{ fileName: o, textChanges: [{ start: { line: 1, offset: 1 }, end: { line: 2, offset: 1 }, newText: string }] }] });
	seen.push(await codes());
	fs.writeFileSync(o, string);
	seen.push(await codes());
	await send('quickinfo', { file: main, line: 1, offset: 10 });
	fs.writeFileSync(o, 'export {};\\n');
	await send('updateOpen', { changedFiles: [{ fileName: o, textChanges: [{ start: { line: 1, offset: 1 }, end: { line: 2, offset: 1 }, newText: 'export {};\\n' }] }] });
}
else if (mode.startsWith('pkg')) {
	fs.mkdirSync(pkg, { recursive: true });
	fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"pkg","types":"index.d.ts"}');
	fs.writeFileSync(path.join(pkg, 'index.d.ts'), 'export declare const o: string;\\n');
}
else if (mode === 'types' || mode === 'waiting') {
	const auto = path.join(app, 'node_modules', '@types', 'auto');
	fs.mkdirSync(auto, { recursive: true });
	fs.writeFileSync(path.join(auto, 'index.d.ts'), 'declare const ofTypesPackage: string;\\n');
	if (mode === 'types') await changed();
	else for (let i = 0; i < 16 && await codes() === seen[0]; i++) await new Promise(r => setTimeout(r, 250));
	fs.mkdirSync(path.dirname(next));
	fs.writeFileSync(next, ofTheNext);
}
else if (mode === 'late') {
	fs.mkdirSync(path.dirname(next));
	// Stock has nothing that writes the file.
	for (let i = 0; i < 8 && !fs.existsSync(next); i++) {
		await new Promise(r => setTimeout(r, 250));
		await codes();
	}
	if (!fs.existsSync(next)) fs.writeFileSync(next, ofTheNext);
}
else if (mode === 'config') fs.writeFileSync(path.join(app, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], noUnusedLocals: true }, include: ['src'] }));
else fs.writeFileSync(path.join(dir, 'lib', 'o.ts'), "export const o = 'x';\\n");
// Stock learns of both packages at once, from the one watcher that is made to wait; tsgo may know the first one before.
await changed(mode === 'waiting' ? [seen[0], '[2322,2304]'] : undefined);
console.log('stage ' + mode + ': [' + seen.join(',') + ']');
srv.kill();
process.exit(0);
`;

const TSSLOOKUP_MODES = ['outside', 'pkg', 'types', 'waiting', 'late', 'edit', 'pkgedit2', 'found', 'config', 'renamed', 'saved', 'root-deleted', 'root-renamed', 'root-deleted-second', 'root-renamed-second'];

function runTsslookupCase() {
	const driver = path.join(scratchRoot, 'tsslookup-driver.mjs');
	fs.writeFileSync(driver, TSSLOOKUP_DRIVER);
	const expected = { outside: '[[2307],[2322]]', pkg: '[[2307],[2322]]', types: '[[2304,2304],[2322,2304],[2322,2322]]', waiting: '[[2304,2304],[2322,2322]]', late: '[[2322,2304],[2322,2322]]', edit: '[[],[2307],[2322]]', pkgedit2: '[[2307],[2307],[2307],[2322]]', found: '[[],["5:2322"],["5:2322","6:2322"],["3:2307","5:2322","6:2322"],["3:2307","5:2322","6:2322","8:2322"]]', config: '[a b c d e f g h main other i j k l m n [],a b c d e f g h main other i j k l m n [6133]]', renamed: '[[],[2322]]', saved: '[[],[2322],[2322],[2305]]', ...Object.fromEntries(['deleted', 'renamed'].flatMap(how => ['', '-second'].map(when => ['root-' + how + when, `[main other root.vue [2307],main other${how === 'renamed' ? ' renamed.vue' : ''} [2307]]`]))) };
	for (const mode of TSSLOOKUP_MODES) {
		const stage = (out) => out.match(/stage [\w-]+: (.*)/)?.[1];
		const outStock = runNode(driver, [path.join(stockPkg, 'lib', 'tsserver.js'), mode], scratchRoot);
		if (stage(outStock) !== expected[mode]) {
			return fail('tsslookup', `${mode}: stock control diverged: ${stage(outStock)} (expected ${expected[mode]})\n${outStock}`);
		}
		const outTnb = runNode(driver, [path.join(repoRoot, 'lib', 'tsserver.js'), mode], scratchRoot);
		if (stage(outTnb) !== stage(outStock)) {
			return fail('tsslookup', `${mode}: mismatch vs stock:\n  tnb:   ${stage(outTnb)}\n  stock: ${stage(outStock)}\n--- tnb output ---\n${outTnb}`);
		}
	}
	console.log('[tsslookup] ok (a missing import created outside the config directory, a package installed into a missing node_modules (also after edits to another open file, which let Go clone the program, and an @types package for "types": ["*"], then one beside it, also one that comes while the server\'s watcher still waits for the directory, and one whose file comes when tsgo has just looked for it), an import edited in then created, and a file of another directory rewritten, replaced by an older one or deleted, a package.json naming other types, a file renamed to .tsx, a root of another extension deleted or renamed (also after a request for another file) and one saved and rewritten while open reach the next request, and the files of a config that changed keep their order, stock-identical)');
	return true;
}

// ── Repro 3: plain tsc -w ────────────────────────────────────────────────

// `tsc -w` says that it watches before it does: on macOS a file is watched from when the event loop of the process
// runs again, and an edit before that is never seen, by stock neither.
const TSCWATCH_PRELOAD = `
const { write } = process.stdout;
process.stdout.write = function (text, ...rest) {
	const written = write.call(this, text, ...rest);
	if (String(text).includes('Watching for file changes.')) setImmediate(() => process.send('watches'));
	return written;
};
`;

function tscWatchOnce(tscPath) {
	const preload = path.join(scratchRoot, 'tscwatch-preload.cjs');
	fs.writeFileSync(preload, TSCWATCH_PRELOAD);
	return new Promise((resolve) => {
		const dir = path.join(scratchRoot, 'tscwatch');
		fs.rmSync(dir, { recursive: true, force: true });
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'a.ts'), 'export const a: number = 1;\n');
		fs.writeFileSync(path.join(dir, 'entry.ts'), 'import { a } from "./a";\nconst s: string = a;\nexport { s };\n');
		fs.writeFileSync(path.join(dir, 'tsconfig.json'),
			'{"compilerOptions":{"strict":true,"noEmit":true,"types":[]},"include":["*.ts"]}\n');

		const proc = spawn('node', ['--require', preload, tscPath, '-w', '--preserveWatchOutput', 'false'], { cwd: dir, env: tnbEnv, stdio: ['ignore', 'pipe', 'inherit', 'ipc'] });
		let out = '';
		let blockCount = 0;
		let watches = 0;
		let current = '';
		const deadline = setTimeout(() => {
			proc.kill('SIGKILL');
			resolve({ out, error: `timeout waiting for watch block ${blockCount + 1}` });
		}, 90_000);
		const next = () => {
			if (watches > blockCount && /Watching for file changes\./.test(current)) {
				current = '';
				blockCount++;
				if (blockCount === 1) {
					// content edit: should clear the entry.ts error
					fs.writeFileSync(path.join(dir, 'a.ts'), 'export const a = "str";\n');
				}
				else if (blockCount === 2) {
					// file add: should surface added.ts's own error
					fs.writeFileSync(path.join(dir, 'added.ts'), 'export const extra: string = 42;\n');
				}
				else if (blockCount === 3) {
					// file delete: entry.ts must lose its import (TS2307)
					fs.rmSync(path.join(dir, 'a.ts'));
				}
				else if (blockCount === 4) {
					// config edit: added.ts and its error go. After the deletion,
					// which cleans Go's cache of the files no program read.
					fs.writeFileSync(path.join(dir, 'tsconfig.json'),
						'{"compilerOptions":{"strict":true,"noEmit":true,"types":[]},"include":["*.ts"],"exclude":["added.ts"]}\n');
				}
				else if (blockCount === 5) {
					clearTimeout(deadline);
					proc.kill('SIGKILL');
					resolve({ out });
				}
			}
		};
		proc.stdout.on('data', (d) => {
			out += d;
			current += d;
			next();
		});
		proc.on('message', () => {
			watches++;
			next();
		});
	});
}

async function runTscwatchCase() {
	const norm = (s) => stripAnsi(s)
		.replace(/^\[[^\]]*\]\s*/gm, '')                    // [hh:mm:ss AM] watch timestamps
		.replace(/[^\n]*TNB ACTIVE[^\n]*\n?/g, '')          // TNB banner
		.replace(/File change detected\.\s*/g, '')
		.replace(/\r/g, '');
	const outTnb = await tscWatchOnce(path.join(repoRoot, 'lib', 'tsc.js'));
	if (outTnb.error) return fail('tscwatch', outTnb.error + `\n${outTnb.out}`);
	const outStock = await tscWatchOnce(path.join(stockPkg, 'lib', 'tsc.js'));
	if (outStock.error) return fail('tscwatch', 'stock: ' + outStock.error + `\n${outStock.out}`);
	const a = norm(outTnb.out), b = norm(outStock.out);
	const count = (s) => [...s.matchAll(/Found (\d+) errors?\./g)].map(m => +m[1]);
	const tnbCounts = count(a), stockCounts = count(b);
	if (JSON.stringify(stockCounts) !== JSON.stringify([1, 0, 1, 2, 1])) {
		return fail('tscwatch', `stock control diverged from issue table: ${JSON.stringify(stockCounts)}\n${b}`);
	}
	if (JSON.stringify(tnbCounts) !== JSON.stringify(stockCounts)) {
		return fail('tscwatch', `error counts mismatch vs stock:\n  tnb:   ${JSON.stringify(tnbCounts)}\n  stock: ${JSON.stringify(stockCounts)}\n--- tnb ---\n${a}\n--- stock ---\n${b}`);
	}
	const diagLines = (s) => s.split('\n').filter(l => /error TS/.test(l)).sort();
	if (JSON.stringify(diagLines(a)) !== JSON.stringify(diagLines(b))) {
		return fail('tscwatch', `diagnostic lines mismatch vs stock:\n--- tnb ---\n${a}\n--- stock ---\n${b}`);
	}
	console.log('[tscwatch] ok (error counts 1→0→1→2→1, diagnostic lines stock-identical)');
	return true;
}

// ── Repro 4: stable host-SF cache vs external rewrite (constant-version host) ──
// Issue E: _hostSfStableGlobal reuses the bound host AST while the script
// version is unchanged. Under a constant-version host (typescript-estree's
// getScriptVersion always "1"), an externally-rewritten node_modules .d.ts
// re-reads on the Go side (issue #49 fileChanges.changed) while the JS side
// keeps serving the stale stable AST — a silent cross-side mismatch. Stock
// re-reads disk on the next program (no cross-program AST cache), so both
// stock and TNB must surface the NEW text. The host forces preferHostSourceFiles
// via a divergent snapshot on the root file (the overlay path the stable
// cache was built for). No change signal is fed: a direct createProgram's
// only freshness source is the bridge's disk stamp.

const STABLE_DRIVER = `
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const require2 = createRequire(import.meta.url);
const ts = require2(process.argv[2]);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-stable-'));
const pkgRel = path.join('node_modules', 'tnb-stable-pkg', 'index.d.ts');
fs.mkdirSync(path.join(dir, 'node_modules', 'tnb-stable-pkg'), { recursive: true });
fs.writeFileSync(path.join(dir, 'node_modules', 'tnb-stable-pkg', 'package.json'), JSON.stringify({ name: 'tnb-stable-pkg', types: 'index.d.ts' }));
fs.writeFileSync(path.join(dir, pkgRel), 'export declare const stableValue: string;\\n');
fs.writeFileSync(path.join(dir, 'entry.ts'), 'import { stableValue } from "tnb-stable-pkg";\\nexport const b: string = stableValue;\\n');
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
	compilerOptions: { strict: true, noEmit: true, target: 'es2022', module: 'commonjs', moduleResolution: 'node', types: [] },
	include: ['entry.ts'],
}));
const pkgDts = fs.realpathSync(path.join(dir, pkgRel));
const entry = fs.realpathSync(path.join(dir, 'entry.ts'));
const tsconfig = fs.realpathSync(path.join(dir, 'tsconfig.json'));
const options = ts.getParsedCommandLineOfConfigFile(tsconfig, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} }).options;

const makeHost = () => {
	const host = ts.createCompilerHost(options);
	host.getScriptVersion = () => '1'; // constant-version host (typescript-estree style)
	// Divergent snapshot on the root file -> overlay -> preferHostSourceFiles
	// (the path that populates the stable host-SF cache).
	host.getScriptSnapshot = (f) => {
		if (path.resolve(f) === entry) {
			return ts.ScriptSnapshot.fromString('import { stableValue } from "tnb-stable-pkg";\\nexport const b: string = stableValue;\\n// OVERLAY_SNAPSHOT\\n');
		}
		return undefined;
	};
	return host;
};
const opts = { rootNames: [entry], options, configFilePath: tsconfig };

const program1 = ts.createProgram({ ...opts, host: makeHost() });
const sf1 = program1.getSourceFile(pkgDts);
console.log('gen1 hasMarker:', !!sf1?.text?.includes('V1_MARKER'));

fs.writeFileSync(pkgDts, 'export declare const stableValue: number; // V1_MARKER\\n');

const program2 = ts.createProgram({ ...opts, host: makeHost() });
const sf2 = program2.getSourceFile(pkgDts);
console.log('gen2 hasMarker:', !!sf2?.text?.includes('V1_MARKER'));
console.log('sameObject:', sf1 === sf2);
`;

function runStablecacheCase() {
	const driver = path.join(scratchRoot, 'stablecache-driver.mjs');
	fs.writeFileSync(driver, STABLE_DRIVER);
	const outTnb = runNode(driver, [path.join(repoRoot, 'lib', 'typescript.js')], scratchRoot);
	const outStock = runNode(driver, [path.join(stockPkg, 'lib', 'typescript.js')], scratchRoot);
	const parse = (out) => {
		const grab = (label) => {
			const m = out.match(new RegExp(label + ':\\s*(true|false)'));
			return m ? m[1] === 'true' : undefined;
		};
		return { g1: grab('gen1 hasMarker'), g2: grab('gen2 hasMarker'), same: grab('sameObject') };
	};
	const tnb = parse(outTnb), stock = parse(outStock);
	if (!(stock.g1 === false && stock.g2 === true && stock.same === false)) {
		return fail('stablecache', `stock control diverged: expected g1=false g2=true same=false, got ${JSON.stringify(stock)}\n${outStock}`);
	}
	if (!(tnb.g1 === false && tnb.g2 === true && tnb.same === false)) {
		return fail('stablecache', `external rewrite of node_modules .d.ts did not re-materialize: ${JSON.stringify(tnb)} (expected g1=false g2=true same=false)\n${outTnb}`);
	}
	console.log('[stablecache] ok (node_modules .d.ts external rewrite re-materializes under constant-version host, stock-identical)');
	return true;
}

// ── Repro 5: repeated plain createProgram, no watcher ────────────────────
// Build scripts, test runners and plugin checkers call ts.createProgram more
// than once per process with a plain CompilerHost; stock re-reads disk every
// time. Stages: a file written just before the first build (its first stamp
// can't be ordered against Go's read), an aged file rewritten to the SAME
// size (only mtime moves), a back-to-back rewrite, then an imported file
// deleted (stock: TS2307 from its importer — Go must forget its frozen read)
// and recreated (seen again), then rewritten twice with the same size and the
// same time, as on a file system that keeps whole seconds. `service` mode does all of it beside a language
// service; every stage then carries the service's own answer, which stays.

const CREATEPROGRAM_DRIVER = `
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ts = createRequire(import.meta.url)(process.argv[2]);
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-cp-')));
const a = path.join(dir, 'a.ts'), fresh = path.join(dir, 'fresh.ts');
fs.writeFileSync(a, "export const a = 'y';\\n");
fs.writeFileSync(path.join(dir, 'b.ts'), "import { a } from './a';\\nexport const s: 'x' = a;\\n");
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], lib: ['es5'] }, include: ['*.ts'] }));
const aged = new Date(Date.now() - 60_000);
for (const f of ['a.ts', 'b.ts', 'tsconfig.json']) fs.utimesSync(path.join(dir, f), aged, aged);
const project = (name, text, options) => {
	fs.mkdirSync(path.join(dir, name));
	fs.writeFileSync(path.join(dir, name, 'x.ts'), text);
	fs.writeFileSync(path.join(dir, name, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], lib: ['es5'], ...options }, files: ['x.ts'] }));
	return path.join(dir, name, 'tsconfig.json');
};
const parsed = (tsconfig) => ts.getParsedCommandLineOfConfigFile(tsconfig, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
const program = (tsconfig) => {
	const cfg = parsed(tsconfig);
	return ts.createProgram({ rootNames: cfg.fileNames, options: cfg.options, host: ts.createCompilerHost(cfg.options) });
};
let service, serviceFile;
if (process.argv[3] === 'service') {
	const cfg = parsed(project('service', 'export const s: number = 1;\\n'));
	serviceFile = cfg.fileNames[0];
	const text = f => f === serviceFile ? 'export const s: number = "unsaved";\\n' : ts.sys.readFile(f);
	service = ts.createLanguageService({
		...ts.sys, useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
		getCompilationSettings: () => cfg.options, getScriptFileNames: () => cfg.fileNames, getScriptVersion: () => '1',
		getScriptSnapshot: f => text(f) === undefined ? undefined : ts.ScriptSnapshot.fromString(text(f)),
		getCurrentDirectory: () => dir, getDefaultLibFileName: o => ts.getDefaultLibFilePath(o),
	});
}
const build = () => {
	const own = service?.getSemanticDiagnostics(serviceFile).map(d => d.code);
	if (own && String(own) !== '2322') return ['the service lost its text: ' + own];
	const p = program(path.join(dir, 'tsconfig.json'));
	const foreign = p.getRootFileNames().filter(f => path.dirname(path.resolve(f)) !== dir);
	return foreign.length ? ['roots of another project: ' + foreign] : ts.getPreEmitDiagnostics(p).map(d => d.code).sort((x, y) => x - y);
};
fs.writeFileSync(fresh, 'export const f: number = 1;\\n');
console.log('stage fresh-cold:', JSON.stringify(build()));
fs.writeFileSync(fresh, 'export const f: number = "s";\\n');
console.log('stage fresh-rewrite:', JSON.stringify(build()));
fs.writeFileSync(a, "export const a = 'x';\\n");
console.log('stage aged-same-size:', JSON.stringify(build()));
fs.writeFileSync(a, "export const a = 'y';\\n");
fs.writeFileSync(fresh, 'export const f: number = 1;\\n');
console.log('stage back-to-back:', JSON.stringify(build()));
fs.unlinkSync(a);
console.log('stage deleted:', JSON.stringify(build()));
fs.writeFileSync(a, "export const a = 'y';\\n");
console.log('stage recreated:', JSON.stringify(build()));
const wholeSecond = Math.ceil(Date.now() / 1000) + 30; // however long the steps take
for (const value of ['x', 'y', 'x']) {
	fs.writeFileSync(a, "export const a = '" + value + "';\\n");
	fs.utimesSync(a, wholeSecond, wholeSecond);
	console.log('stage same-time-' + value + ':', JSON.stringify(build()));
}
const older = program(project('older', 'export {};\\nconst { info } = { info: 1 };\\n', { noUnusedLocals: true }));
build();
console.log('stage older-program:', JSON.stringify(older.getSemanticDiagnostics().flatMap(d => [d.code, d.start, d.length])));
`;

function runCreateprogramCase() {
	const driver = path.join(scratchRoot, 'createprogram-driver.mjs');
	fs.writeFileSync(driver, CREATEPROGRAM_DRIVER);
	const parse = (out) => Object.fromEntries([...out.matchAll(/stage ([\w-]+): (\[[^\]]*\])/g)].map(m => [m[1], m[2]]));
	const expected = { 'fresh-cold': '[2322]', 'fresh-rewrite': '[2322,2322]', 'aged-same-size': '[2322]', 'back-to-back': '[2322]', deleted: '[2307]', recreated: '[2322]', 'same-time-x': '[]', 'same-time-y': '[2322]', 'older-program': '[6133,17,8]' };
	for (const mode of ['alone', 'service']) {
		const outTnb = runNode(driver, [path.join(repoRoot, 'lib', 'typescript.js'), mode], scratchRoot);
		const outStock = runNode(driver, [path.join(stockPkg, 'lib', 'typescript.js'), mode], scratchRoot);
		const tnb = parse(outTnb), stock = parse(outStock);
		if (JSON.stringify(stock) !== JSON.stringify(expected)) {
			return fail('createprogram', `${mode}: stock control diverged: ${JSON.stringify(stock)} (expected ${JSON.stringify(expected)})\n${outStock}`);
		}
		if (JSON.stringify(tnb) !== JSON.stringify(stock)) {
			return fail('createprogram', `${mode}: stage mismatch vs stock:\n  tnb:   ${JSON.stringify(tnb)}\n  stock: ${JSON.stringify(stock)}\n--- tnb output ---\n${outTnb}`);
		}
	}
	console.log('[createprogram] ok (fresh / aged same-size / back-to-back rewrites, a deletion, a recreate and rewrites within the same second reach tsgo across plain createProgram calls, also beside a language service, stock-identical)');
	return true;
}

// ── Repro 5b: a language service whose files change on disk ───────────────
// The host's version of a file is the disk's (mtime and size) or the open
// text's. What Go holds of a file is the last text sent or its own first read,
// so each step from one to the other has to reach it; and the texts are asked
// for by what may have changed, so their number does not grow with the project.

const SERVICE_DRIVER = `
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ts = createRequire(import.meta.url)(process.argv[2]);
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-svc-')));
fs.mkdirSync(path.join(dir, 'src'));
const root = path.join(dir, 'src', 'dep.ts'), imported = path.join(dir, 'dep.ts'), named = path.join(dir, 'named.d.ts'), main = path.join(dir, 'src', 'main.ts');
const text = (type, f) => f === named ? 'declare const named: ' + type + ';\\n' : 'export const v: ' + type + ' = null!;\\n';
for (const f of [root, imported, named]) fs.writeFileSync(f, text('number', f));
fs.writeFileSync(main, "import { v as r } from './dep';\\nimport { v as i } from '../dep';\\nexport const a: number = r;\\nexport const b: number = i;\\nexport const c: number = named;\\n");
for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(dir, 'src', 'other' + i + '.ts'), 'export const x = ' + i + ';\\n');
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], lib: ['es5'] }, include: ['src'] }));
const cfg = ts.getParsedCommandLineOfConfigFile(path.join(dir, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
const open = new Map();
let version = 0, asked = 0;
const service = ts.createLanguageService({
	...ts.sys, useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
	getCompilationSettings: () => cfg.options, getScriptFileNames: () => [...cfg.fileNames, named],
	getScriptVersion: f => {
		if (open.has(f)) return 'open' + open.get(f).version;
		const stat = fs.statSync(f, { throwIfNoEntry: false });
		return stat ? stat.mtimeMs + ':' + stat.size : 'none';
	},
	getScriptSnapshot: f => {
		asked++;
		const t = open.has(f) ? open.get(f).text : ts.sys.readFile(f);
		return t === undefined ? undefined : ts.ScriptSnapshot.fromString(t);
	},
	getCurrentDirectory: () => dir, getDefaultLibFileName: o => ts.getDefaultLibFilePath(o),
});
const stage = name => console.log('stage ' + name + ':', JSON.stringify(service.getSemanticDiagnostics(main).map(d => ts.flattenDiagnosticMessageText(d.messageText, ' ').match(/'(\\w+)'/)?.[1] ?? d.code)));
const type = (f, t) => open.set(f, { text: t, version: ++version });
stage('start');
for (const [name, f] of [['root', root], ['imported', imported], ['named', named]]) {
	fs.writeFileSync(f, text('string', f));
	stage(name + '-rewritten');
	fs.writeFileSync(f, text('number', f));
	fs.utimesSync(f, new Date(0), new Date(0));
	stage(name + '-older');
	type(f, text('boolean', f));
	stage(name + '-unsaved');
	fs.writeFileSync(f, text('boolean', f));
	open.delete(f);
	stage(name + '-saved');
	fs.writeFileSync(f, text('bigint', f));
	stage(name + '-rewritten-after');
	fs.writeFileSync(f, text('number', f));
	stage(name + '-back');
}
for (const [name, f] of [['unused', path.join(dir, 'src', 'other0.ts')], ['root', root], ['imported', imported]]) {
	fs.unlinkSync(f);
	stage(name + '-deleted');
}
asked = 0;
for (let i = 0; i < 5; i++) {
	type(main, fs.readFileSync(main, 'utf8') + '// ' + i + '\\n');
	service.getSemanticDiagnostics(main);
}
console.log('asked', asked);
`;

function runServiceCase() {
	const driver = path.join(scratchRoot, 'service-driver.mjs');
	fs.writeFileSync(driver, SERVICE_DRIVER);
	const run = (lib) => {
		const out = runNode(driver, [path.join(lib, 'typescript.js')], scratchRoot);
		return { out, asked: +(out.match(/^asked (\d+)/m)?.[1] ?? NaN), stages: Object.fromEntries([...out.matchAll(/stage ([\w-]+): (\[[^\]]*\])/g)].map(m => [m[1], m[2]])) };
	};
	const steps = { rewritten: '["string"]', older: '[]', unsaved: '["boolean"]', saved: '["boolean"]', 'rewritten-after': '["bigint"]', back: '[]' };
	const expected = { start: '[]', ...Object.fromEntries(['root', 'imported', 'named'].flatMap(f => Object.entries(steps).map(([step, codes]) => [`${f}-${step}`, codes]))), 'unused-deleted': '[]', 'root-deleted': '[2307]', 'imported-deleted': '[2307,2307]' };
	const stock = run(path.join(stockPkg, 'lib')), tnb = run(path.join(repoRoot, 'lib'));
	if (JSON.stringify(stock.stages) !== JSON.stringify(expected)) {
		return fail('service', `stock control diverged: ${JSON.stringify(stock.stages)} (expected ${JSON.stringify(expected)})\n${stock.out}`);
	}
	if (JSON.stringify(tnb.stages) !== JSON.stringify(stock.stages)) {
		return fail('service', `stage mismatch vs stock:\n  tnb:   ${JSON.stringify(tnb.stages)}\n  stock: ${JSON.stringify(stock.stages)}\n--- tnb output ---\n${tnb.out}`);
	}
	// 5 edits of one file in a project of 42: a few texts per edit, never each file's.
	if (!(tnb.asked < 40)) return fail('service', `5 edits asked the host for ${tnb.asked} texts in a project of 42 files (stock ${stock.asked})`);
	console.log(`[service] ok (a root, an imported file and one that only the host names rewritten, replaced by an older one, unsaved, saved, closed, rewritten again and deleted: stock-identical; 5 edits asked for ${tnb.asked} texts, stock ${stock.asked})`);
	return true;
}

// ── Repro 6: a rewritten file new to the config, behind a divergent host ─
// A file one config's program already listed (so it carries a disk stamp),
// rewritten on disk, then imported — not a root — by another config whose
// CompilerHost serves unsaved text for it. The moved stamp surfaces only
// once Go lists the second program's files, past the overlay collect; stock
// reads the host's text, then disk again once a plain host builds.

const LATEFILE_DRIVER = `
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ts = createRequire(import.meta.url)(process.argv[2]);
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-late-')));
const shared = path.join(dir, 'shared.ts');
fs.writeFileSync(shared, "export const s = 'x' as const;\\n");
for (const n of ['a', 'b']) {
	fs.writeFileSync(path.join(dir, n + '.ts'), "import { s } from './shared';\\nexport const t: 'x' = s;\\n");
	fs.writeFileSync(path.join(dir, 'tsconfig.' + n + '.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, files: [n + '.ts'] }));
}
const age = (ms) => { const t = new Date(Date.now() - ms); for (const f of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, f), t, t); };
age(60_000);
const build = (n, sharedText) => {
	const tsconfig = path.join(dir, 'tsconfig.' + n + '.json');
	const cfg = ts.getParsedCommandLineOfConfigFile(tsconfig, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
	const host = ts.createCompilerHost(cfg.options);
	if (sharedText !== undefined) {
		const { getSourceFile, readFile } = host;
		host.getSourceFile = (f, lang, ...rest) => path.resolve(f) === shared ? ts.createSourceFile(f, sharedText, lang, true) : getSourceFile(f, lang, ...rest);
		host.readFile = (f) => path.resolve(f) === shared ? sharedText : readFile(f);
	}
	const p = ts.createProgram({ rootNames: cfg.fileNames, options: cfg.options, host, configFilePath: tsconfig });
	return ts.getPreEmitDiagnostics(p).map(d => d.code).sort((x, y) => x - y);
};
console.log('stage a-cold:', JSON.stringify(build('a')));
fs.writeFileSync(shared, "export const s = 'y' as const;\\n");
age(30_000);
console.log('stage b-unsaved:', JSON.stringify(build('b', "export const s = 'x' as const; // unsaved\\n")));
console.log('stage b-disk:', JSON.stringify(build('b')));
console.log('stage a-disk:', JSON.stringify(build('a')));
`;

function runLatefileCase() {
	const driver = path.join(scratchRoot, 'latefile-driver.mjs');
	fs.writeFileSync(driver, LATEFILE_DRIVER);
	const parse = (out) => Object.fromEntries([...out.matchAll(/stage ([\w-]+): (\[[^\]]*\])/g)].map(m => [m[1], m[2]]));
	const outTnb = runNode(driver, [path.join(repoRoot, 'lib', 'typescript.js')], scratchRoot);
	const outStock = runNode(driver, [path.join(stockPkg, 'lib', 'typescript.js')], scratchRoot);
	const tnb = parse(outTnb), stock = parse(outStock);
	const expected = { 'a-cold': '[]', 'b-unsaved': '[]', 'b-disk': '[2322]', 'a-disk': '[2322]' };
	if (JSON.stringify(stock) !== JSON.stringify(expected)) {
		return fail('latefile', `stock control diverged: ${JSON.stringify(stock)} (expected ${JSON.stringify(expected)})\n${outStock}`);
	}
	if (JSON.stringify(tnb) !== JSON.stringify(stock)) {
		return fail('latefile', `stage mismatch vs stock:\n  tnb:   ${JSON.stringify(tnb)}\n  stock: ${JSON.stringify(stock)}\n--- tnb output ---\n${outTnb}`);
	}
	console.log('[latefile] ok (a rewritten non-root file new to the config honors the host text, then disk again, stock-identical)');
	return true;
}

// ── Repro 7: a watch program keeps what did not change ──────────────────
// typescript-estree's classic `project:` path calls watch.getProgram() for
// every linted file and fires the file's Changed event on its first lint.
// Stock answers both from isProgramUptoDate (per-file versions, the host text
// hash of a signalled file) and keeps the program; the thin program's files
// had no version the watch could answer, so each call built a new program.
// A touch (an editor's no-op save) fires Changed with only the mtime moved:
// past the moved stamp the bridge cannot tell Go's text from disk's, and
// before Go's own copy decided, the watch rebuilt and re-reported.

const WATCHREUSE_DRIVER = `
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ts = createRequire(import.meta.url)(process.argv[2]);
// Deep enough that stock watches the lookups next to it (canWatchDirectoryOrFile).
const dir = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-reuse-'))), 'w', 'app');
fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
const a = path.join(dir, 'src', 'a.ts'), data = path.join(dir, 'src', 'data.json');
fs.writeFileSync(a, 'export const a: number = 1;\\n');
fs.writeFileSync(path.join(dir, 'src', 'main.ts'), "import { a } from './a';\\nimport data from './data.json';\\nexport const n: number = a + data.x;\\n");
// A missing import outside the config's directory, and a missing package.
const outside = path.join(dir, '..', 'lib');
fs.mkdirSync(outside);
fs.writeFileSync(path.join(dir, 'src', 'out.ts'), "import { o } from '../../lib/o';\\nexport const m: number = o;\\n");
fs.writeFileSync(path.join(dir, 'src', 'use.ts'), "import { p } from 'pkg';\\nexport const q: number = p;\\n");
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, module: 'esnext', moduleResolution: 'bundler', resolveJsonModule: true, types: [] }, include: ['src'] }));
// Aged past the bridge's disk-stamp ordering window, as a linted checkout is.
const aged = new Date(Date.now() - 60_000);
for (const f of [a, path.join(dir, 'src', 'main.ts'), path.join(dir, 'src', 'out.ts'), path.join(dir, 'src', 'use.ts'), path.join(dir, 'tsconfig.json')]) fs.utimesSync(f, aged, aged);
const fileWatchers = new Map(), dirWatchers = [];
let pending;
const sys = { ...ts.sys,
	watchFile(f, cb) { fileWatchers.set(path.resolve(f), cb); return { close() {} }; },
	watchDirectory(d, cb, recursive) { const w = [path.resolve(d), cb, recursive]; dirWatchers.push(w); return { close() { const i = dirWatchers.indexOf(w); if (i >= 0) dirWatchers.splice(i, 1); } }; },
	setTimeout(cb, _ms, ...args) { pending = () => cb(...args); return pending; },
	clearTimeout() { pending = undefined; },
};
let codes = [];
const host = ts.createWatchCompilerHost(path.join(dir, 'tsconfig.json'), {}, sys, ts.createEmitAndSemanticDiagnosticsBuilderProgram, d => codes.push(d.code), () => {});
const watch = ts.createWatchProgram(host);
// getSourceFiles() as stock's one files array: the program's files (default
// libs aside: the bridge leaves them out), the same array on every call, and
// a file materialized by getSourceFile after the array was taken is in it.
const view = (name, program, probe) => {
	const files = program.getSourceFiles();
	const v = { files: files.map(f => path.relative(path.dirname(dir), f.fileName)).filter(n => !n.startsWith('..')).sort() };
	if (probe) {
		const sf = program.getSourceFile(probe);
		v.probe = { inArrayTakenBefore: files.includes(sf), sameArray: program.getSourceFiles() === files };
	}
	console.log('view ' + name + ': ' + JSON.stringify(v));
};
const stage = (name, probe) => {
	const before = watch.getCurrentProgram().getProgram();
	codes = [];
	while (pending) { const p = pending; pending = undefined; p(); }
	const after = watch.getProgram().getProgram();
	console.log('stage ' + name + ':', JSON.stringify([before === after ? 'kept' : 'rebuilt', ...codes.sort((x, y) => x - y)]));
	view(name, after, probe);
};
stage('idle', path.join(dir, 'src', 'main.ts'));
// What a directory watcher reports for a new entry: each watcher of its
// directory, or of an ancestor recursively, fires once.
const created = (p) => { for (const [d, cb, recursive] of dirWatchers) if (p.startsWith(d + path.sep) && (recursive || path.dirname(p) === d)) cb(p); };
// clone: only the edit-kept-imports stage runs before the install (the other
// stages' fresh stamps would ride along and make Go rebuild, not clone).
if (process.argv[3] !== 'clone') {
fileWatchers.get(a)(a, ts.FileWatcherEventKind.Changed, aged);
stage('same-text');
const touched = new Date();
fs.utimesSync(a, touched, touched);
fileWatchers.get(a)(a, ts.FileWatcherEventKind.Changed, touched);
stage('touch');
fs.writeFileSync(data, '{ "x": 1 }');
created(data);
stage('created-import');
// A root added: a new program, whose root names are its own (a watch host's
// are collected once per program), so the next idle call keeps it.
const extra = path.join(dir, 'src', 'extra.ts');
fs.writeFileSync(extra, 'export const extra: number = 1;\\n');
created(extra);
stage('created-root');
stage('idle-after-root', extra);
fs.writeFileSync(a, "export const a: number = 'x';\\n");
fileWatchers.get(a)(a, ts.FileWatcherEventKind.Changed, new Date());
stage('edit');
fs.writeFileSync(path.join(outside, 'o.ts'), 'export const o = 1;\\n');
created(path.join(outside, 'o.ts'));
stage('created-outside-import');
}
else {
	// An edit of one file that keeps its imports, nothing else moved: Go
	// clones the program, and the clone must keep the missing node_modules
	// its resolutions probed.
	fs.appendFileSync(a, '// edited\\n');
	fileWatchers.get(a)(a, ts.FileWatcherEventKind.Changed, new Date());
	stage('edit-kept-imports');
}
// npm install during watch: node_modules did not exist.
const pkg = path.join(dir, 'node_modules', 'pkg');
fs.mkdirSync(pkg, { recursive: true });
fs.writeFileSync(path.join(pkg, 'package.json'), '{ "name": "pkg", "types": "index.d.ts" }');
fs.writeFileSync(path.join(pkg, 'index.d.ts'), 'export declare const p: number;\\n');
for (const p of [path.dirname(pkg), pkg, path.join(pkg, 'package.json'), path.join(pkg, 'index.d.ts')]) created(p);
stage('installed-package');
if (process.argv[3] !== 'clone') {
	fs.writeFileSync(path.join(pkg, 'other.d.ts'), 'export declare const p: string;\\n');
	fs.writeFileSync(path.join(pkg, 'package.json'), '{ "name": "pkg", "types": "other.d.ts" }');
	fileWatchers.get(path.join(pkg, 'package.json'))?.(path.join(pkg, 'package.json'), ts.FileWatcherEventKind.Changed, new Date());
	stage('package-types');
}
`;

function runWatchreuseCase() {
	const driver = path.join(scratchRoot, 'watchreuse-driver.mjs');
	fs.writeFileSync(driver, WATCHREUSE_DRIVER);
	const parse = (out) => Object.fromEntries([...out.matchAll(/stage ([\w-]+): (\[[^\]]*\])/g)].map(m => [m[1], m[2]]));
	const expectedByMode = {
		all: { idle: '["kept"]', 'same-text': '["kept"]', touch: '["kept"]', 'created-import': '["rebuilt",2307,2307]', 'created-root': '["rebuilt",2307,2307]', 'idle-after-root': '["kept"]', edit: '["rebuilt",2307,2307,2322]', 'created-outside-import': '["rebuilt",2307,2322]', 'installed-package': '["rebuilt",2322]', 'package-types': '["rebuilt",2322,2322]' },
		clone: { idle: '["kept"]', 'edit-kept-imports': '["rebuilt",2307,2307,2307]', 'installed-package': '["rebuilt",2307,2307]' },
	};
	for (const [mode, expected] of Object.entries(expectedByMode)) {
		const outTnb = runNode(driver, [path.join(repoRoot, 'lib', 'typescript.js'), mode], scratchRoot);
		const outStock = runNode(driver, [path.join(stockPkg, 'lib', 'typescript.js'), mode], scratchRoot);
		const tnb = parse(outTnb), stock = parse(outStock);
		if (JSON.stringify(stock) !== JSON.stringify(expected)) {
			return fail('watchreuse', `${mode}: stock control diverged: ${JSON.stringify(stock)} (expected ${JSON.stringify(expected)})\n${outStock}`);
		}
		if (JSON.stringify(tnb) !== JSON.stringify(stock)) {
			return fail('watchreuse', `${mode}: stage mismatch vs stock:\n  tnb:   ${JSON.stringify(tnb)}\n  stock: ${JSON.stringify(stock)}\n--- tnb output ---\n${outTnb}`);
		}
		const views = (out) => [...out.matchAll(/^view ([\w-]+): (.*)$/gm)].map(m => `${m[1]} ${m[2]}`);
		if (JSON.stringify(views(outTnb)) !== JSON.stringify(views(outStock))) {
			return fail('watchreuse', `${mode}: getSourceFiles() mismatch vs stock:\n  tnb:   ${views(outTnb).join('\n         ')}\n  stock: ${views(outStock).join('\n         ')}`);
		}
	}
	console.log('[watchreuse] ok (getProgram() keeps the program idle, after a same-text Changed event and after a touch, rebuilds for a created import, a created root (and keeps the new program idle), an edit, a created import outside the config directory and an installed package, also after a one-file edit Go answers with a cloned program; getSourceFiles() lists the program files, is one array per program and holds what getSourceFile later materializes, stock-identical)');
	return true;
}

// ── Repro 8: a CompilerHost's own text for an on-disk file, no event ─────
// A host serves text for a.ts or b.ts that disk does not have, nothing else
// moves. Stock checks the host's text in every program, the first one included
// (ESLint lints a buffer that nobody has saved).

const HOSTTEXT_DRIVER = `
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ts = createRequire(import.meta.url)(process.argv[2]);
const kind = process.argv[3];
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-ht-')));
const a = path.join(dir, 'a.ts'), b = path.join(dir, 'b.ts');
fs.writeFileSync(a, 'export const a: number = 1;\\n');
fs.writeFileSync(b, "import { a } from './a';\\nexport const n: number = a;\\n");
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, files: kind === 'imported' ? ['b.ts'] : ['a.ts', 'b.ts'] }));
const aged = new Date(Date.now() - 60_000);
for (const f of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, f), aged, aged);
const cfg = ts.getParsedCommandLineOfConfigFile(path.join(dir, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
const options = kind === 'noconfig' ? { ...cfg.options, configFilePath: undefined } : cfg.options;
const target = kind === 'read' ? b : a;
const bad = target === a ? "export const a: string = 'x';\\n" : "import { a } from './a';\\nexport const n: string = a;\\n";
// A watch asks for the version of a file by its path, which has no capitals where the file system ignores case.
const nameOf = (f) => ts.sys.useCaseSensitiveFileNames ? path.resolve(f) : path.resolve(f).toLowerCase();
const isTarget = (f) => nameOf(f) === nameOf(target);
let text;
const build = () => {
	const host = ts.createCompilerHost(options);
	const { readFile, getSourceFile } = host;
	host.readFile = (f) => isTarget(f) && text !== undefined ? text : readFile(f);
	host.getSourceFile = (f, lang, ...rest) => isTarget(f) && text !== undefined ? ts.createSourceFile(f, text, lang) : getSourceFile(f, lang, ...rest);
	if (kind === 'snapshot' || kind === 'imported') host.getScriptSnapshot = (f) => { const t = host.readFile(f); return t === undefined ? undefined : ts.ScriptSnapshot.fromString(t); };
	const p = ts.createProgram({ rootNames: cfg.fileNames, options, host });
	const diags = kind === 'read' ? p.getSemanticDiagnostics(p.getSourceFile(b)) : ts.getPreEmitDiagnostics(p);
	return diags.map(d => path.basename(d.file?.fileName ?? '') + ':' + d.code).sort();
};
const none = () => ({ close() {} });
let changed;
const watching = () => {
	const system = { ...ts.sys, watchDirectory: none, setTimeout: undefined, clearTimeout: undefined, watchFile: (f, callback) => { if (isTarget(f)) changed = callback; return none(); } };
	const host = ts.createWatchCompilerHost(path.join(dir, 'tsconfig.json'), {}, system, ts.createAbstractBuilder, () => {}, () => {});
	const { readFile } = host;
	host.readFile = (f, ...rest) => isTarget(f) && text !== undefined ? text : readFile(f, ...rest);
	host.afterProgramCreate = () => {};
	const watch = ts.createWatchProgram(host);
	return () => {
		const p = watch.getProgram().getProgram();
		return p.getSourceFiles().flatMap(f => p.getSemanticDiagnostics(f)).map(d => path.basename(d.file.fileName) + ':' + d.code);
	};
};
if (kind === 'returns' || kind === 'service') {
	// The text of a file that nobody imports for a while, and what changed about it meanwhile.
	const texts = new Map(), versions = new Map(), watchers = new Map();
	const give = (file, content) => {
		const name = nameOf(file);
		texts.set(name, content);
		versions.set(name, (versions.get(name) ?? 0) + 1);
		watchers.get(name)?.(file, ts.FileWatcherEventKind.Changed);
	};
	fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, files: ['b.ts'] }));
	const read = (file, ...rest) => texts.get(nameOf(file)) ?? ts.sys.readFile(file, ...rest);
	let program;
	if (kind === 'service') {
		const service = ts.createLanguageService({ ...ts.sys, useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames, readFile: read, getScriptFileNames: () => [b], getCompilationSettings: () => cfg.options, getScriptVersion: f => String(versions.get(nameOf(f)) ?? 0), getScriptSnapshot: f => { const t = read(f); return t === undefined ? undefined : ts.ScriptSnapshot.fromString(t); }, getCurrentDirectory: () => dir, getDefaultLibFileName: ts.getDefaultLibFilePath });
		program = () => service.getProgram();
	}
	else {
		const system = { ...ts.sys, watchDirectory: none, setTimeout: undefined, clearTimeout: undefined, watchFile: (f, callback) => { watchers.set(nameOf(f), callback); return none(); } };
		const host = ts.createWatchCompilerHost(path.join(dir, 'tsconfig.json'), {}, system, ts.createAbstractBuilder, () => {}, () => {});
		host.readFile = read;
		host.afterProgramCreate = () => {};
		const watch = ts.createWatchProgram(host);
		program = () => watch.getProgram().getProgram();
	}
	const errors = () => JSON.stringify(program().getSemanticDiagnostics(program().getSourceFile(b)).map(d => path.basename(d.file.fileName) + ':' + d.code));
	const imports = fs.readFileSync(b, 'utf8'), without = 'export {};\\n';
	give(a, bad);
	console.log('stage own:', errors());
	give(b, without);
	console.log('stage left:', errors());
	give(b, imports);
	console.log('stage back:', errors());
	give(a, undefined);
	console.log('stage disk:', errors());
	give(b, without);
	errors();
	give(a, bad);
	errors();
	give(b, imports);
	console.log('stage changed-meanwhile:', errors());
	process.exit();
}
if (kind === 'watch') {
	// typescript-eslint in an editor: nobody has saved the buffer, and no program was there before.
	text = bad;
	const errors = watching();
	console.log('stage first:', JSON.stringify(errors()));
	text = undefined;
	changed(target, ts.FileWatcherEventKind.Changed);
	console.log('stage disk:', JSON.stringify(errors()));
	text = bad;
	changed(target, ts.FileWatcherEventKind.Changed);
	console.log('stage again:', JSON.stringify(errors()));
	process.exit();
}
console.log('stage disk:', JSON.stringify(build()));
text = bad;
console.log('stage host-1:', JSON.stringify(build()));
console.log('stage host-2:', JSON.stringify(build()));
console.log('stage host-3:', JSON.stringify(build()));
`;

function runHosttextCase() {
	const driver = path.join(scratchRoot, 'hosttext-driver.mjs');
	fs.writeFileSync(driver, HOSTTEXT_DRIVER);
	const parse = (out) => Object.fromEntries([...out.matchAll(/stage ([\w-]+): (\[[^\]]*\])/g)].map(m => [m[1], m[2]]));
	for (const kind of ['noconfig', 'snapshot', 'imported', 'read', 'dependency', 'watch', 'returns', 'service']) {
		const error = '["b.ts:2322"]';
		const expectedStock = kind === 'returns' || kind === 'service' ? { own: error, left: '[]', back: error, disk: '[]', 'changed-meanwhile': error } : kind === 'watch' ? { first: error, disk: '[]', again: error } : { disk: '[]', 'host-1': error, 'host-2': error, 'host-3': error };
		const outTnb = runNode(driver, [path.join(repoRoot, 'lib', 'typescript.js'), kind], scratchRoot);
		const outStock = runNode(driver, [path.join(stockPkg, 'lib', 'typescript.js'), kind], scratchRoot);
		const tnb = parse(outTnb), stock = parse(outStock);
		if (JSON.stringify(stock) !== JSON.stringify(expectedStock)) {
			return fail('hosttext', `${kind}: stock control diverged: ${JSON.stringify(stock)} (expected ${JSON.stringify(expectedStock)})\n${outStock}`);
		}
		if (JSON.stringify(tnb) !== JSON.stringify(stock)) {
			return fail('hosttext', `${kind}: stage mismatch vs stock:\n  tnb:  ${JSON.stringify(tnb)}\n  want: ${JSON.stringify(stock)}\n--- tnb output ---\n${outTnb}`);
		}
	}
	console.log('[hosttext] ok (the text of a host for a root, an imported file and one that nobody reads, in every program, in the first one of a watch, and when the file comes back to the program of a watch or a language service, stock-identical)');
	return true;
}

// ── One file, two programs ───────────────────────────────────────────────

const SHARED_FIXTURE = `
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
const root = ${JSON.stringify(path.join(scratchRoot, 'shared'))};
const texts = ['"two"', 'true', '[3]'].map(value => 'export const s = ' + value + ';\\n');
let projects = 0;
/** Two configs beside each other, whose files import the same one; \`include\`: that lists it too. */
function project(include) {
	const dir = path.join(root, String(projects++)), shared = path.join(dir, 'shared', 's.ts');
	fs.rmSync(dir, { recursive: true, force: true });
	fs.mkdirSync(path.dirname(shared), { recursive: true });
	fs.writeFileSync(shared, 'export const s = 1;\\n');
	for (const name of ['A', 'B']) {
		fs.mkdirSync(path.join(dir, name));
		fs.writeFileSync(path.join(dir, name, 'index.ts'), 'import { s } from "../shared/s";\\nexport const own = s;\\nexport const wrong: number = s;\\nexport const loose: string = null;\\n');
		fs.writeFileSync(path.join(dir, name, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], lib: ['es5'], module: 'esnext', moduleResolution: 'bundler' }, include: ['*.ts', ...include] }));
	}
	return { dir, shared };
}
/** Writes the file, and waits: a time stamp says nothing about a file that was written just now. */
async function write(file, text) {
	fs.writeFileSync(file, text);
	await new Promise(resolve => setTimeout(resolve, 120));
}
`;

const SHARED_WATCH_DRIVER = `${SHARED_FIXTURE}
const ts = createRequire(import.meta.url)(process.argv[2]);
const callbacks = new Map();
const watching = (map, name, callback) => {
	map.set(name, [...map.get(name) ?? [], callback]);
	return { close: () => map.set(name, map.get(name).filter(other => other !== callback)) };
};
function watch(config, options) {
	const host = ts.createWatchCompilerHost(config, options, ts.sys, ts.createSemanticDiagnosticsBuilderProgram, () => {}, () => {});
	host.watchFile = (name, callback) => watching(callbacks, path.normalize(name), callback);
	host.watchDirectory = () => ({ close() {} });
	host.setTimeout = host.clearTimeout = undefined;
	const program = ts.createWatchProgram(host);
	return {
		close: () => program.close(),
		look(shared) {
			const present = program.getProgram().getProgram();
			return present.getSourceFile(shared).text.slice(17, -2) + ' ' + ts.getPreEmitDiagnostics(present).map(d => d.code).join();
		},
	};
}
async function run(name, open) {
	const { dir, shared } = project([]);
	const programs = open(dir), seen = [];
	const look = () => seen.push(programs.map(program => program.look(shared)).join(' / '));
	look();
	for (const text of texts) {
		await write(shared, text);
		for (const callback of callbacks.get(path.normalize(shared)) ?? []) callback(shared, ts.FileWatcherEventKind.Changed);
		look();
	}
	programs.forEach(program => program.close());
	console.log(name + ': ' + seen.join(', '));
}
const configOf = (dir, name) => path.join(dir, name, 'tsconfig.json');
await run('A then B', dir => ['A', 'B'].map(name => watch(configOf(dir, name), {})));
await run('B then A', dir => ['B', 'A'].map(name => watch(configOf(dir, name), {})));
await run('one config, other options', dir => [{}, { strict: false }, {}].map(options => watch(configOf(dir, 'A'), options)));
`;

const SHARED_ESTREE_DRIVER = `${SHARED_FIXTURE}
import { parseAndGenerateServices } from '@typescript-eslint/typescript-estree';
for (const saved of [false, true]) {
	const { dir, shared } = project(['../shared/*.ts']);
	const typeIn = (filePath, code) => {
		const { ast, services } = parseAndGenerateServices(code, { filePath, tsconfigRootDir: dir, project: ['./A/tsconfig.json', './B/tsconfig.json'], disallowAutomaticSingleRunInference: true, loc: true, range: true });
		const { id } = ast.body.find(statement => statement.declaration).declaration.declarations[0];
		return services.program.getTypeChecker().typeToString(services.getTypeAtLocation(id));
	};
	const typeOf = name => typeIn(path.join(dir, name, 'index.ts'), fs.readFileSync(path.join(dir, name, 'index.ts'), 'utf8'));
	const seen = [[typeOf('A'), typeOf('B')].join(' / ')];
	for (const text of texts) {
		if (saved) await write(shared, text);
		seen.push([typeIn(shared, text), typeOf('A'), typeOf('B'), typeOf('A')].join(' / '));
	}
	console.log((saved ? 'typescript-eslint, saved: ' : 'typescript-eslint, typed: ') + seen.join(', '));
}
`;

const SHARED_STOCK = {
	'A then B': '1 2322 / 1 2322, "two" 2322,2322 / "two" 2322,2322, true 2322,2322 / true 2322,2322, [3] 2322,2322 / [3] 2322,2322',
	'B then A': '1 2322 / 1 2322, "two" 2322,2322 / "two" 2322,2322, true 2322,2322 / true 2322,2322, [3] 2322,2322 / [3] 2322,2322',
	'one config, other options': '1 2322 / 1  / 1 2322, "two" 2322,2322 / "two" 2322 / "two" 2322,2322, true 2322,2322 / true 2322 / true 2322,2322, [3] 2322,2322 / [3] 2322 / [3] 2322,2322',
};

function runSharedCase() {
	const driver = path.join(scratchRoot, 'shared-driver.mjs');
	fs.writeFileSync(driver, SHARED_WATCH_DRIVER);
	const outcomes = [[
		runNode(driver, [path.join(repoRoot, 'lib', 'typescript.js')], scratchRoot),
		runNode(driver, [path.join(stockPkg, 'lib', 'typescript.js')], scratchRoot),
	]];
	const eslint = runWithEstree(SHARED_ESTREE_DRIVER);
	outcomes.push([eslint.outTnb, eslint.outStock]);
	let ok = true, rows = 0;
	for (const [outTnb, outStock] of outcomes) {
		const parse = out => new Map(out.split('\n').map(line => line.match(/^([^:]+): (.*)$/)).filter(Boolean).map(([, name, seen]) => [name, seen]));
		const tnb = parse(outTnb), stock = parse(outStock);
		if (!stock.size) return fail('shared', `stock said nothing:\n${outStock}`);
		for (const [name, seen] of stock) {
			rows++;
			if (name in SHARED_STOCK && SHARED_STOCK[name] !== seen) return fail('shared', `${name}: stock control diverged: ${seen}\n${outStock}`);
			if (tnb.get(name) !== seen) ok = fail('shared', `${name}:\n  tnb:   ${tnb.get(name) ?? outTnb}\n  stock: ${seen}`);
		}
	}
	if (ok) console.log(`[shared] ok (${rows} rows: two watch programs of two configs and of one, typescript-eslint with two projects: each sees three edits of a file they share, stock-identical)`);
	return ok;
}

// ── driver ───────────────────────────────────────────────────────────────

function fail(name, msg) {
	console.error(`[${name}] FAIL: ${msg}`);
	return false;
}

ensureStock();
const wanted = process.argv.slice(2);
const CASES = { estree: runEstree, tsserver: runTsserver, tsslookup: runTsslookupCase, tscwatch: runTscwatchCase, stablecache: runStablecacheCase, createprogram: runCreateprogramCase, service: runServiceCase, latefile: runLatefileCase, watchreuse: runWatchreuseCase, hosttext: runHosttextCase, shared: runSharedCase };
const names = wanted.length ? wanted : Object.keys(CASES);
let ok = true;
for (const name of names) {
	const run = CASES[name];
	if (!run) { console.error(`unknown case: ${name}`); ok = false; continue; }
	try { ok = (await run()) && ok; }
	catch (e) { console.error(`[${name}] FAIL: ${e.message}`); ok = false; }
}
console.log(ok ? 'VERDICT: PASS' : 'VERDICT: FAIL');
process.exit(ok ? 0 : 1);
