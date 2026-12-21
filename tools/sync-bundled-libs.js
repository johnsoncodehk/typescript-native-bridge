#!/usr/bin/env node
/**
 * Make TNB root lib/ hold exactly typescript-go's bundled lib*.d.ts.
 * lib/ is the directory Go loads its default libraries from (SetLibPath), so it
 * must hold every lib tsgo's lib map can name — TypeScript 7.1's default target
 * is ES2026, whose lib.es2026*.d.ts stock 6.0.3 does not ship; a missing one is
 * silently a program without Array or Promise. The files are byte-identical to
 * tsgo's embedded libs so position-keyed RPCs (hover/gtd/refs) that map by
 * filename do not land on the wrong node. A lib file only stock has (its
 * lib.esnext.array.d.ts is 7.1's lib.es2026.array.d.ts) is removed: no lib name
 * leads to it (generate-lib-entries.js).
 *
 * Separate from patch-lib-shims.js (GODEBUG guards only) so each step stays single-purpose.
 *
 * Usage: node tools/sync-bundled-libs.js
 * Output: sync-bundled-libs: copied=N changed=M removed=[...]
 */
"use strict";

const fs = require("fs");
const path = require("path");

const repoRoot = path.resolve(__dirname, "..");
const bundledDir = path.join(repoRoot, "typescript-go", "tsc", "internal", "bundled", "libs");
const libDir = path.join(repoRoot, "lib");

if (!fs.existsSync(bundledDir)) {
	console.error(`sync-bundled-libs: missing ${path.relative(repoRoot, bundledDir)}`);
	process.exit(1);
}
if (!fs.existsSync(libDir)) {
	console.error(`sync-bundled-libs: missing ${path.relative(repoRoot, libDir)} — run hereby lkg first`);
	process.exit(1);
}

const isLib = (n) => n.startsWith("lib") && n.endsWith(".d.ts");
const bundled = fs.readdirSync(bundledDir).filter(isLib);
const removed = fs.readdirSync(libDir).filter((n) => isLib(n) && !bundled.includes(n));

let changed = 0;
for (const name of bundled) {
	const src = path.join(bundledDir, name);
	const dest = path.join(libDir, name);
	if (!fs.existsSync(dest) || !fs.readFileSync(src).equals(fs.readFileSync(dest))) {
		fs.copyFileSync(src, dest);
		changed++;
	}
}
for (const name of removed) fs.rmSync(path.join(libDir, name));

console.log(`sync-bundled-libs: copied=${bundled.length} changed=${changed} removed=[${removed.join(", ")}]`);
