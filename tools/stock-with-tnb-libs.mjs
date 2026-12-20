#!/usr/bin/env node
// Stock TypeScript over TNB's lib files, for every witness that compares TNB
// with stock 6.0.3.
//
// TNB serves tsgo's lib text (TypeScript 7.1.2's, lib/lib.*.d.ts), stock its
// own (6.0.3's). Compared as they come, a lib-text difference — a declaration
// on another line, a global one side declares — shows up as a checker or
// service difference. Stock is given TNB's lib files instead, so what differs
// is behaviour, not lib text.
//
// Stock resolves `/// <reference lib="…">` and `--lib` through a table
// compiled into it (libEntries in typescript.js and _tsc.js); 7.1.2's
// lib.esnext.d.ts references es2026 and esnext.modulesource, which 6.0.3's
// table does not name, so each lib file TNB has and the table lacks is added
// to it under its own name. Nothing else of stock changes.
//
// The copy lives in the OS temp dir, keyed by the stock package and the TNB lib
// text, and is built once:
//   STOCK_TSSERVER_PATH=$(node tools/stock-with-tnb-libs.mjs "$STOCK_TSSERVER_PATH")
// tools/ci-run-witnesses.sh (the witness matrix, nightly's macOS smoke) does
// this for every witness it runs, triage-sim-nav-shard.mjs for the sim-nav gate.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isLibFile = (f) => /^lib\..*\.d\.ts$/.test(f);
// Lib names the table carries: lib.<name>.d.ts, minus the default libraries
// (lib.d.ts, lib.<target>.full.d.ts), which are never referenced by name.
const libName = (f) => (f === 'lib.d.ts' || f.endsWith('.full.d.ts') ? undefined : f.slice('lib.'.length, -'.d.ts'.length));

/** The tsserver.js of a stock copy that reads `tnbLibDir`'s lib files. */
export function stockWithTnbLibs(stockTsserverPath, tnbLibDir = path.join(repoRoot, 'lib')) {
	const stockLibDir = path.dirname(fs.realpathSync(stockTsserverPath));
	const tnbLibs = fs.readdirSync(tnbLibDir).filter(isLibFile).sort();
	if (!tnbLibs.length) throw new Error(`stock-with-tnb-libs: no lib.*.d.ts in ${tnbLibDir}`);
	const hash = createHash('sha256').update(stockLibDir);
	for (const f of tnbLibs) hash.update(f).update(fs.readFileSync(path.join(tnbLibDir, f)));
	const out = path.join(os.tmpdir(), `tnb-stock-libs-${hash.digest('hex').slice(0, 16)}`);
	const tsserver = path.join(out, 'package', 'lib', path.basename(stockTsserverPath));
	if (fs.existsSync(out)) return tsserver;

	// Built beside the final name and renamed into place, so concurrent
	// callers (sim-nav-parallel's shards) never read a half-built copy.
	const building = `${out}.${process.pid}`;
	const outLib = path.join(building, 'package', 'lib');
	fs.rmSync(building, { recursive: true, force: true });
	fs.cpSync(path.dirname(stockLibDir), path.join(building, 'package'), { recursive: true });
	for (const f of fs.readdirSync(outLib).filter(isLibFile)) fs.rmSync(path.join(outLib, f));
	for (const f of tnbLibs) fs.copyFileSync(path.join(tnbLibDir, f), path.join(outLib, f));
	for (const bundle of ['typescript.js', '_tsc.js']) addLibEntries(path.join(outLib, bundle), tnbLibs);
	try {
		fs.renameSync(building, out);
	} catch (e) {
		if (!fs.existsSync(out)) throw e;
		fs.rmSync(building, { recursive: true, force: true });
	}
	return tsserver;
}

function addLibEntries(bundle, tnbLibs) {
	const text = fs.readFileSync(bundle, 'utf8');
	const start = text.indexOf('\nvar libEntries = [\n');
	const end = start < 0 ? -1 : text.indexOf('\n];\n', start);
	if (end < 0) throw new Error(`stock-with-tnb-libs: no libEntries table in ${bundle}`);
	const table = text.slice(start, end);
	const known = new Set([...table.matchAll(/\["[^"]+", "(lib\.[^"]+\.d\.ts)"\]/g)].map((m) => m[1]));
	const added = tnbLibs.filter((f) => libName(f) && !known.has(f));
	const entries = added.map((f) => `,\n  ["${libName(f)}", "${f}"]`).join('');
	fs.writeFileSync(bundle, text.slice(0, end) + entries + text.slice(end));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const stock = process.argv[2];
	if (!stock) {
		console.error('usage: node tools/stock-with-tnb-libs.mjs <stock lib/tsserver.js> [tnb lib dir]');
		process.exit(2);
	}
	console.log(stockWithTnbLibs(stock, process.argv[3]));
}
