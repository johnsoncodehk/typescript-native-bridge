#!/usr/bin/env node
/**
 * LS nav bridge protocol witness (issue #12 batch 1): TNB vs stock tsserver,
 * quickinfo / references / definitionAndBoundSpan over a deterministic fixture.
 * TNB serves these three commands from the Go-side arena bridge (services
 * reroute); stock composes them in JS.
 *
 * references compares loc SETS (symbol/entry ordering is not contractual);
 * quickinfo, quickinfo-full and definitionAndBoundSpan compare exact normalized
 * bodies. quickinfo runs twice: displayPartsForJSDoc true and false.
 *
 * The libq probes sit in a node_modules declaration file, asked first while it
 * is unopened, then again after it is opened; c.ts imports from it. Their
 * quickinfo-full pins stock's display parts: line breaks and indentation as
 * parts, no trailing ';' after a signature, stock's part kinds
 * (Ledger(tsgo-ls-stock-display-parts) — the classified writer the bridge used
 * before is Visual Studio's single-line one, which printed `fn(): R;` and
 * `{ a: string; }`; pristine tsgo's own hover shows neither).
 *
 * v5 policy: display content is engine behavior referenced to pristine tsgo,
 * not stock. Diffs vs stock whose cause is engine behavior live in
 * KNOWN_DIVERGENCES keyed by probe key, with attribution classes:
 *   T-ALIAS tsgo displays an alias as the resolved symbol's own display
 *           (pristine hover.go): `(alias) function fn(..)` with the target's
 *           name and no "import X" line, where stock shows the shorthand
 *           form plus that line. Only the display may differ: kind,
 *           modifiers, span, documentation and tags (an alias takes its
 *           target's JSDoc tags, stock's tagsFromAlias) still compare.
 *   T-OVERLOAD tsgo's display of an overloaded function has no
 *           "(+N overloads)" suffix, and at a call no overload accepts it
 *           shows one merged signature (`ov(a: string | number, b?: ..)`)
 *           where stock shows the first overload (pristine hover.go, tsgo
 *           7.0.2 and typescript@next 7.2.0-dev.20261204.2). Display only,
 *           as T-ALIAS.
 *   T-PARAM tsgo's declarationJSDocTags does not assign the declaring
 *           function's @param tags to the parameter (pristine jsdoc.go);
 *           stock surfaces the tag on parameter quickinfo.
 * completionEntryDetails probes run stock's symbol display in JS on the
 * bridge checker; its writeType / writeSignature / writeSymbol print in Go with
 * each name's symbol and replay the parts onto the services writer. Before,
 * a signature arrived as one text part (`text:(n: number): Box`), a symbol
 * chain as one part (`methodName:Greeter.message`) and a namespace member lost
 * its qualifier (`const x` where stock shows `const Ns.x`). The auto-import
 * probe also pins the entry's codeActions and source.
 *
 *   T-IMPORTMETA tsgo's quickinfo on `import.meta` displays the ImportMeta
 *           type's symbol (`interface ImportMeta`, pristine hover.go on 7.0.2
 *           and typescript@next) where stock's display is empty with kind
 *           interface. Display only, as T-ALIAS.
 *   B-LOCALSYM a bridge residual, not engine behavior: stock's completion
 *           details of an exported type alias, interface or class asked in
 *           its own file display the binder's module-local symbol (flags 0
 *           or ExportValue, no Type/Class meaning) — `type Al2 = any`,
 *           `interface Gen3` and `class Cls2` without type parameters —
 *           while stock's own quickinfo on the same name shows the export
 *           symbol (`type Al2 = { x: number; }`, `Gen3<K, V>`, `Cls2<T>`).
 *           The bridge shows the quickinfo display in both. Copying stock
 *           here would show less than stock's quickinfo; pinned until the
 *           maintainer decides. Display only, as T-ALIAS.
 * A registered key whose sides converged FAILS as stale so the list cannot
 * rot — when pristine tsgo converges with stock, the gate demands removal.
 *
 * Usage: node tools/triage-lsnav-parity.mjs
 * SUMMARY: total=T match=M known=K diff=D (exit 1 when D>0 or a stale key)
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

// ── Known divergences (probe key → class reason; see header) ───────────────
const REASON = {
	'T-ALIAS': 'T-ALIAS: tsgo alias display has no shorthand+import-line form (pristine tsgo reference)',
	'T-PARAM': 'T-PARAM: tsgo does not surface @param tags on parameter quickinfo (pristine tsgo reference)',
	'T-OVERLOAD': 'T-OVERLOAD: tsgo shows no overload count and a merged signature at a failing call (pristine tsgo reference)',
	'T-IMPORTMETA': 'T-IMPORTMETA: tsgo displays import.meta as interface ImportMeta, stock as empty (pristine tsgo reference)',
	'B-LOCALSYM': 'B-LOCALSYM: stock details of an exported type in its own file display the module-local symbol (`= any`, no type parameters); stock quickinfo and the bridge show the export symbol',
};
// Fields a class may differ in; the rest of the body still compares.
const DISPLAY_FIELDS = ['displayString', 'displayParts', 'symbolDisplayString'];
const DISPLAY_ONLY = { [REASON['T-ALIAS']]: DISPLAY_FIELDS, [REASON['T-OVERLOAD']]: DISPLAY_FIELDS, [REASON['T-IMPORTMETA']]: DISPLAY_FIELDS, [REASON['B-LOCALSYM']]: DISPLAY_FIELDS };
const KNOWN_DIVERGENCES = new Map([
	// T-ALIAS — alias call display form
	['quickinfo:a.ts:9:14:true:call usage', REASON['T-ALIAS']],
	['quickinfo:a.ts:9:14:false:call usage', REASON['T-ALIAS']],
	['references:a.ts:9:14:true:call usage', REASON['T-ALIAS']],
	// T-PARAM — parameter quickinfo tags
	['quickinfo:a.ts:7:26:true:type ref', REASON['T-PARAM']],
	['quickinfo:a.ts:7:26:false:type ref', REASON['T-PARAM']],
	// T-ALIAS — the libq alias probes register their keys themselves (probe.known)
]);

const toolsDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(toolsDir, '..');
const tnbPath = path.join(repoRoot, 'lib', 'tsserver.js');
const stockPath = process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js';
const CMD_TIMEOUT_MS = 30_000;

// ── Fixture ────────────────────────────────────────────────────────────────
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-lsnav-fixture-'));
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
	compilerOptions: { target: 'es2022', module: 'esnext', moduleResolution: 'bundler', strict: true, noEmit: true, skipLibCheck: true, types: [] },
	include: ['*.ts'],
}, null, 2));
const bTs = path.join(dir, 'b.ts');
const aTs = path.join(dir, 'a.ts');
const bSrc = `/** A documented interface. */
export interface Thing {
	/** the name property */
	name: string;
	value?: number;
}
export function makeThing(name: string): Thing {
	return { name };
}
export const thing: Thing = makeThing("x");
`;
const aSrc = `import { makeThing, thing, type Thing } from "./b";
import "./b";
/** doc on fn
 * @param t the thing input
 * @returns the name string
 */
export function useThing(t: Thing): string { return t.name; }
const out = useThing(thing);
const made = makeThing("y");
const aliasObj = { thing };
const shorthand = { aliasObj };
export class Greeter {
	private greeting = "hi";
	get message(): string { return this.greeting; }
	set message(v: string) { this.greeting = v; }
}
const g = new Greeter();
g.message = "yo";
const msg = g.message;
const café = 1;
const afterCafé = café;
switch (msg) { case "x": break; default: break; }
import.meta;
`;
fs.writeFileSync(aTs, aSrc);
fs.writeFileSync(bTs, bSrc);
const cTs = path.join(dir, 'c.ts');
const libDts = path.join(dir, 'node_modules', 'libq', 'dist', 'index.d.ts');
const cSrc = `import { fn, cst, Cls, Box, Alias, En, Ns, reFn, nest, Gen, ov } from "libq";
const a: Box = fn(1); cst; new Cls(); const b: Alias = { a: "" }; En.A; Ns.x; reFn(2); nest(); let g: Gen<number>;
ov(""); ov(true);
makeThi;
`;
const libSrc = `/** fn doc @param n the n */
export declare function fn(n: number): Box;
export declare const cst: Box;
export declare class Cls { value: number; }
export interface Box { value: number }
export type Alias = { a: string };
export declare enum En { A, B }
export declare namespace Ns { const x: number; function f(a: Box): Box[]; }
export { fn as reFn };
/** nest doc
 * @param o the o
 * @returns nothing */
export declare function nest(o: { a: string; b: { c: number } }): { r: boolean };
export type Gen<T> = { v: T; w: string };
export declare function ov(a: string): void;
export declare function ov(a: number, b?: { x: 1 }): void;
`;
fs.writeFileSync(cTs, cSrc);
// Names stock's builder leaves without a symbol (an object literal method in a
// type, a destructured or tuple-expanded parameter, a type parameter
// declaration of a symbol), module-local exports named in their own file, and
// quickinfo of a type with no symbol (no documentation).
// Gen2 is not exported: stock's details of an exported interface name its
// module-local symbol, which has no type parameters to print (Al2 / Gen3 / Cls2
// pin that residual, B-LOCALSYM).
const dTs = path.join(dir, 'd.ts');
const dSrc = `interface Gen2<K, V> { k: K; v: V }
export const objLit = { f(x: number) { return x; }, a: 1 };
export declare function des({ a, b: [c] }: { a: number; b: [string] }): void;
export declare function tup(...args: [a: string, b?: number]): void;
export namespace Outer2 { export const v = 1; }
const useObj = objLit;
des({ a: 1, b: [""] });
tup("");
let gv: Gen2<number, string>;
Outer2.v;
declare const anyv: any;
anyv.foo;
export type Al2 = { x: number };
export interface Gen3<K, V> { k: K; v: V }
export class Cls2<T> { t!: T }
let al2: Al2; let g3: Gen3<number, string>; new Cls2<number>();
`;
fs.writeFileSync(dTs, dSrc);
fs.mkdirSync(path.dirname(libDts), { recursive: true });
fs.writeFileSync(path.join(dir, 'node_modules', 'libq', 'package.json'), JSON.stringify({ name: 'libq', version: '1.0.0', types: 'dist/index.d.ts' }));
fs.writeFileSync(libDts, libSrc);
const sources = new Map([[aTs, aSrc], [bTs, bSrc], [cTs, cSrc], [dTs, dSrc], [libDts, libSrc]]);

const LIBQ_CMDS = ['quickinfo', 'quickinfo-full', 'references'];
// (file, needle, occurrence) — every position probed with all three commands.
const PROBES = [
	{ file: aTs, needle: 'useThing(t: Thing', note: 'fn decl' },
	{ file: aTs, needle: 't: Thing', note: 'type ref' },
	{ file: aTs, needle: 'makeThing("y")', note: 'call usage' },
	{ file: aTs, needle: 'useThing(thing)', note: 'alias usage' },
	{ file: aTs, needle: 'thing }', note: 'shorthand alias' },
	{ file: aTs, needle: 'aliasObj }', note: 'shorthand local' },
	{ file: aTs, needle: 'this.greeting', note: 'private prop' },
	{ file: aTs, needle: 'g.message = "yo"', note: 'accessor write' },
	{ file: aTs, needle: '= g.message', note: 'accessor read' },
	{ file: aTs, needle: 'afterCafé = café', note: 'post-non-ascii' },
	{ file: aTs, needle: 'case "x"', note: 'case keyword' },
	{ file: aTs, needle: 'import {', note: 'import keyword' },
	{ file: bTs, needle: 'name: string', note: 'doc prop' },
	{ file: bTs, needle: 'makeThing(name', note: 'fn decl (b)' },
	{ file: bTs, needle: 'Thing = makeThing', note: 'typed const' },
	{ file: bTs, needle: '{ name }', note: 'shorthand return' },
	{ file: aTs, needle: '"./b"', note: 'module specifier (named)' },
	{ file: aTs, needle: '"./b";', note: 'module specifier (side-effect)' },
	...[['fn(1)', 'alias call'], ['reFn(2)', 'alias re-export call'], ['nest()', 'alias nested literal'], ['Alias = {', 'alias type']]
		.map(([needle, note]) => ({ file: cTs, needle, note, cmds: LIBQ_CMDS, known: REASON['T-ALIAS'] })),
	...[['fn(n', 'fn'], ['cst:', 'const'], ['Cls {', 'class'], ['Box {', 'interface'], ['Alias =', 'type literal'], ['En {', 'enum'],
		['Ns {', 'namespace'], ['reFn }', 're-export'], ['nest(o', 'nested literal'], ['Gen<T>', 'generic type literal']]
		.map(([needle, note]) => ({ file: libDts, needle, note: `libq ${note}`, cmds: LIBQ_CMDS, known: note === 're-export' ? REASON['T-ALIAS'] : undefined })),
	...[[cTs, 'ov("")', 'overload call'], [cTs, 'ov(true)', 'overload failing call'], [libDts, 'ov(a: string', 'libq overload']]
		.map(([file, needle, note]) => ({ file, needle, note, cmds: LIBQ_CMDS, known: REASON['T-OVERLOAD'] })),
	// completionEntryDetails of the entry `entry`, asked `at` characters into the needle.
	...[[cTs, 'fn(1)', 2, 'fn', 'alias function'], [cTs, 'reFn(2)', 4, 'reFn', 'alias re-export'], [cTs, 'nest()', 4, 'nest', 'alias nested literal'],
		[cTs, 'ov("")', 2, 'ov', 'alias overloads'], [cTs, 'new Cls()', 7, 'Cls', 'alias class'], [cTs, 'cst;', 3, 'cst', 'alias const'],
		[cTs, 'Ns.x', 3, 'x', 'namespace const'], [cTs, 'Ns.x', 3, 'f', 'namespace function'], [cTs, 'En.A', 3, 'A', 'enum member'],
		[aTs, '= g.message', 11, 'message', 'accessor'], [aTs, 'useThing(thing)', 8, 'useThing', 'documented function'],
		[aTs, 'useThing(thing)', 8, 'Greeter', 'class'], [aTs, 'useThing(thing)', 8, 'thing', 'imported const'], [bTs, 'makeThing("x")', 9, 'makeThing', 'local function']]
		.map(([file, needle, at, entry, note]) => ({ file, needle, at, entry, note: `details ${note}`, cmds: ['completionEntryDetails'] })),
	...[['useObj = objLit', 9, 'objLit', 'exported const, method in type'], ['Gen2<number', 0, 'Gen2', 'type parameters'], ['tup("")', 0, 'tup', 'tuple-expanded parameters'],
		['tup("")', 0, 'des', 'destructured parameter'],
		['Outer2.v', 0, 'Outer2', 'exported namespace']]
		.map(([needle, at, entry, note]) => ({ file: dTs, needle, at, entry, note: `details ${note}`, cmds: ['completionEntryDetails'] })),
	...[['Al2', 'exported type alias'], ['Gen3', 'exported generic interface'], ['Cls2', 'exported generic class']]
		.map(([entry, note]) => ['let al2', 0, entry, note]).map(([needle, at, entry, note]) => ({ file: dTs, needle, at, entry, note: `details ${note}`, cmds: ['completionEntryDetails'], known: REASON['B-LOCALSYM'] })),
	// The same names' quickinfo in the same file: stock shows the export symbol there.
	...[['al2: Al2', 5, 'exported type alias'], ['g3: Gen3', 4, 'exported generic interface'], ['class Cls2', 6, 'exported generic class']]
		.map(([needle, at, note]) => ({ file: dTs, needle, at, note, cmds: ['quickinfo', 'quickinfo-full'] })),
	{ file: dTs, needle: 'useObj = objLit', note: 'method in type', cmds: ['quickinfo', 'quickinfo-full'] },
	{ file: dTs, needle: 'anyv.foo', at: 5, note: 'type without symbol', cmds: ['quickinfo', 'quickinfo-full'] },
	{ file: dTs, needle: 'des({ a: 1', at: 4, note: 'destructured parameter', cmds: ['signatureHelp'] },
	{ file: dTs, needle: 'tup("")', at: 4, note: 'tuple-expanded parameters', cmds: ['signatureHelp'] },
	{ file: aTs, needle: 'import.meta', at: 9, note: 'import.meta', cmds: ['quickinfo', 'quickinfo-full'], known: REASON['T-IMPORTMETA'] },
	{ file: cTs, needle: 'makeThi;', at: 7, entry: 'makeThing', auto: true, note: 'details auto-import', cmds: ['completionEntryDetails'] },
];
const CMDS = ['quickinfo', 'references', 'definitionAndBoundSpan'];
// Second pass (libq file opened) re-asks the display commands only.
const PASSES = ['', ':open'];

function offsetToLineCol(text, off) {
	let line = 1, col = 1;
	for (let i = 0; i < off; i++) {
		if (text[i] === '\n') { line++; col = 1; } else col++;
	}
	return { line, offset: col };
}

const norm = v => JSON.stringify(v, (k, x) => {
	if (x && typeof x === 'object' && !Array.isArray(x)) return Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)));
	return x;
});

function refsToSet(body) {
	// Gate semantics mirror sim-nav: file|line|offset|flags (context spans are
	// compared separately as warnings — tsgo FAR does not yet attach context to
	// module-specifier string-literal entries; stock does).
	const refs = (body?.refs ?? []).map(r =>
		[r.file, r.start?.line, r.start?.offset, r.end?.line, r.end?.offset, r.isWriteAccess, r.isDefinition].join('|'),
	);
	refs.sort();
	const contexts = (body?.refs ?? []).map(r =>
		[r.file, r.start?.line, r.start?.offset, r.contextStart?.line ?? 0, r.contextStart?.offset ?? 0, r.contextEnd?.line ?? 0, r.contextEnd?.offset ?? 0].join('|'),
	);
	contexts.sort();
	return {
		refs,
		contexts,
		symbolName: body?.symbolName ?? null,
		symbolStartOffset: body?.symbolStartOffset ?? null,
		symbolDisplayString: body?.symbolDisplayString ?? null,
	};
}

function compare(cmd, tnb, stock) {
	if (!!tnb?.success !== !!stock?.success) {
		return { ok: false, detail: `success ${tnb?.success} vs ${stock?.success}` };
	}
	if (!tnb?.success) return { ok: true };
	if (cmd === 'references') {
		const a = refsToSet(tnb.body), b = refsToSet(stock.body);
		if (norm(a.refs) !== norm(b.refs) || a.symbolName !== b.symbolName || a.symbolStartOffset !== b.symbolStartOffset || a.symbolDisplayString !== b.symbolDisplayString) {
			const only = (x, y) => x.refs.filter(r => !y.refs.includes(r));
			return { ok: false, detail: 'refs-set', tnb: { ...a, onlyTnb: only(a, b) }, stock: { ...b, onlyStock: only(b, a) } };
		}
		if (norm(a.contexts) !== norm(b.contexts)) {
			return { ok: true, warn: `context-span diff: tnb=${norm(a.contexts)} stock=${norm(b.contexts)}` };
		}
		return { ok: true };
	}
	if (norm(tnb.body) !== norm(stock.body)) {
		return { ok: false, detail: 'body', tnb: tnb.body, stock: stock.body };
	}
	return { ok: true };
}

function withoutFields(resp, fields) {
	if (!resp?.body) return resp;
	// completionEntryDetails answers a list of entry bodies
	const strip = b => { const o = { ...b }; for (const f of fields) delete o[f]; return o; };
	return { ...resp, body: Array.isArray(resp.body) ? resp.body.map(strip) : strip(resp.body) };
}

async function openBoth(send, file, content) {
	await send('updateOpen', { changedFiles: [], closedFiles: [], openFiles: [{ file, fileContent: content, projectRootPath: dir }] }, CMD_TIMEOUT_MS);
}

// An auto-import entry's details need the source and data its completion
// entry carries.
async function detailsEntry(send, probe, args) {
	if (!probe.auto) return probe.entry;
	const info = await send('completionInfo', { ...args, includeExternalModuleExports: true }, CMD_TIMEOUT_MS);
	const entry = info?.body?.entries?.find(e => e.name === probe.entry && e.source);
	if (!entry) throw new Error(`no auto-import entry ${probe.entry}`);
	return { name: entry.name, source: entry.source, data: entry.data };
}

async function runSide(label, tsserverPath, envExtra, results) {
	await withTsserver(
		{ tsserverPath, args: ['--disableAutomaticTypingAcquisition'], env: envExtra, deadlineMs: 10 * 60 * 1000 },
		async ({ send, server }) => {
			server.stderr?.on?.('data', d => process.stdout.write(`[${label} stderr] ` + d));
			await openBoth(send, aTs, aSrc);
			await openBoth(send, bTs, bSrc);
			await openBoth(send, cTs, cSrc);
			await openBoth(send, dTs, dSrc);
			for (const pass of PASSES) {
			if (pass) await openBoth(send, libDts, libSrc);
			for (const pref of [true, false]) {
				console.log(`[${label}] configure displayPartsForJSDoc=${pref}`);
				await send('configure', { preferences: { displayPartsForJSDoc: pref, includeCompletionsForModuleExports: true } }, CMD_TIMEOUT_MS);
				for (const probe of PROBES) {
					if (pass && !probe.cmds) continue;
					const src = sources.get(probe.file);
					const off = src.indexOf(probe.needle);
					if (off < 0) throw new Error(`probe missing: ${probe.needle}`);
					const lc = offsetToLineCol(src, off + (probe.at ?? 0));
					for (const cmd of probe.cmds ?? CMDS) {
						if (!cmd.startsWith('quickinfo') && cmd !== 'completionEntryDetails' && (pref === false || pass)) continue; // pref only affects quickinfo and details
						const key = `${cmd}:${path.basename(probe.file)}:${lc.line}:${lc.offset}:${pref}:${probe.note}${pass}`;
						if (probe.known) KNOWN_DIVERGENCES.set(key, probe.known);
						console.log(`[${label}] ${key}`);
						try {
							const args = { file: probe.file, line: lc.line, offset: lc.offset };
							if (cmd === 'completionEntryDetails') args.entryNames = [await detailsEntry(send, probe, args)];
							const resp = await send(cmd, args, CMD_TIMEOUT_MS);
							results.set(key, resp);
						} catch (err) {
							results.set(key, { error: String(err?.message ?? err) });
						}
					}
				}
			}
			}
		},
	);
	console.log(`[${label}] done results=${results.size}`);
}

const tnbResults = new Map();
const stockResults = new Map();
await runSide('TNB', tnbPath, tnbHarnessEnv({}), tnbResults);
await runSide('STOCK', stockPath, {}, stockResults);

let match = 0, known = 0, diff = 0, stale = 0;
const diffs = [];
const warns = [];
const seenKnown = new Set();
for (const [key, t] of tnbResults) {
	const s = stockResults.get(key);
	const cmd = key.split(':')[0];
	if (t?.error || s?.error) {
		diff++;
		seenKnown.add(key); // an error already fails the gate; don't double-flag as stale
		diffs.push({ key, detail: `error tnb=${t?.error} stock=${s?.error}` });
		continue;
	}
	const cmp = compare(cmd, t, s);
	const displayOnly = DISPLAY_ONLY[KNOWN_DIVERGENCES.get(key)];
	if (!cmp.ok && displayOnly && !compare(cmd, withoutFields(t, displayOnly), withoutFields(s, displayOnly)).ok) {
		diff++;
		seenKnown.add(key);
		diffs.push({ key, detail: `beyond ${displayOnly.join('/')}`, tnb: t.body, stock: s.body });
		continue;
	}
	if (cmp.ok) {
		if (KNOWN_DIVERGENCES.has(key)) {
			stale++;
			seenKnown.add(key);
			console.log(`FAIL ${key}: STALE EXEMPTION — sides converged, remove the KNOWN_DIVERGENCES entry (${KNOWN_DIVERGENCES.get(key)})`);
			continue;
		}
		match++;
		if (cmp.warn) warns.push({ key, warn: cmp.warn });
	} else if (KNOWN_DIVERGENCES.has(key)) {
		known++;
		seenKnown.add(key);
		console.log(`KNOWN ${key} — ${KNOWN_DIVERGENCES.get(key)}`);
	} else {
		diff++;
		diffs.push({ key, ...cmp, tnb: cmp.tnb ?? undefined, stock: cmp.stock ?? undefined });
	}
}
for (const key of KNOWN_DIVERGENCES.keys()) {
	if (!seenKnown.has(key)) {
		stale++;
		console.log(`FAIL ${key}: STALE EXEMPTION — probe no longer diverges, remove the KNOWN_DIVERGENCES entry (${KNOWN_DIVERGENCES.get(key)})`);
	}
}
console.log(`SUMMARY total=${match + known + diff} match=${match} known=${known} diff=${diff} warn=${warns.length} stale=${stale}`);
for (const w of warns) console.log(`WARN ${w.key}: ${w.warn.slice(0, 300)}`);
for (const d of diffs.slice(12)) console.log(`DIFF ${d.key}: ${d.detail} (body not printed)`);
for (const d of diffs.slice(0, 12)) {
	console.log(`\nDIFF ${d.key}: ${d.detail}`);
	if (d.tnb !== undefined) console.log('  tnb  :', norm(d.tnb)?.slice(0, 900));
	if (d.stock !== undefined) console.log('  stock:', norm(d.stock)?.slice(0, 900));
}
fs.writeFileSync('/tmp/tnb-lsnav-parity-diffs.json', JSON.stringify(diffs, null, 1));
process.exit(diff === 0 && stale === 0 ? 0 : 1);
