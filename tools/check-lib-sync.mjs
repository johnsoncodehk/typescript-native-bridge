#!/usr/bin/env node
// Ensure overlay → submodule → lib/ are in sync. Fails if lib/ was hand-edited
// or rebuild was skipped after changing patches/typescript/overlay/.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const libTs = path.join(root, "lib/typescript.js");
const libTsc = path.join(root, "lib/_tsc.js");

const errors = [];

function fail(msg) {
	errors.push(msg);
}

function walkFiles(dir, rel = "") {
	const out = [];
	const abs = path.join(dir, rel);
	if (!fs.existsSync(abs)) return out;
	for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
		const childRel = rel ? path.posix.join(rel, e.name) : e.name;
		if (e.isDirectory()) out.push(...walkFiles(dir, childRel));
		else out.push(childRel);
	}
	return out;
}

// 1. overlay applied to submodule: every file under patches/<sub>/overlay/
// mirrors a submodule-relative path (same rule for both submodules) and must
// be byte-identical to it — saveOverlay copies net-new submodule files into
// the overlay, so this is the gate that patch:ts / patch:tsgo actually ran.
function checkOverlaySync(subName, patchScript) {
	const overlayDir = path.join(root, "patches", subName, "overlay");
	const subDir = path.join(root, subName);
	if (!fs.existsSync(overlayDir)) {
		fail(`missing overlay dir: ${path.relative(root, overlayDir)}`);
		return;
	}
	const rels = walkFiles(overlayDir).sort();
	for (const rel of rels) {
		const overlayFile = path.join(overlayDir, rel);
		const subFile = path.join(subDir, rel);
		if (!fs.existsSync(subFile)) {
			fail(`${subName}/${rel}: overlay file missing from submodule — run npm run ${patchScript}`);
		} else if (!fs.readFileSync(overlayFile).equals(fs.readFileSync(subFile))) {
			fail(`${subName}/${rel} differs from patches/${subName}/overlay/${rel} — run npm run ${patchScript}`);
		}
	}
}

// 1.5 no staged changes inside either submodule: save flows diff against HEAD
// (patch-common.js), so anything staged would be silently dropped from the
// saved patches. Surface it here instead of losing it at save time.
function checkNoStaged(subName) {
	const st = spawnSync("git", ["-C", path.join(root, subName), "diff", "--cached", "--quiet"], { encoding: "utf8" });
	if (st.status !== 0) {
		fail(`${subName}/: staged changes present — save-patches diffs against HEAD and would silently drop them; unstage first (git restore --staged .)`);
	}
}

checkOverlaySync("typescript", "patch:ts");
checkOverlaySync("typescript-go", "patch:tsgo");
checkNoStaged("typescript");
checkNoStaged("typescript-go");

// 2. lib bundles exist and share the same banner shape (compiled JS uses \u escapes)
const stale = ["1;42;30", '\\u2501".repeat(56)', '\\u2500".repeat(inner)', '\\u2514" + "\\u2500"', '\\x1B[32m', '\\u2705', '>>  TNB'];
const required = [
	"TNB ACTIVE",
	'\\x1B[2m',
	'\\u258E',
];

for (const lib of [libTs, libTsc]) {
	const rel = path.relative(root, lib);
	if (!fs.existsSync(lib)) {
		fail(`missing ${rel} — run npm run build:lib`);
		continue;
	}
	const text = fs.readFileSync(lib, "utf8");
	if (!text.includes("TNB ACTIVE")) {
		fail(`${rel}: missing TNB banner — run npm run build:lib`);
		continue;
	}
	for (const s of stale) {
		if (text.includes(s)) {
			fail(`${rel}: stale banner artifact (${JSON.stringify(s)}) — run npm run build:lib; do not hand-edit lib/`);
		}
	}
	for (const s of required) {
		if (!text.includes(s)) {
			fail(`${rel}: banner out of date (missing ${JSON.stringify(s)}) — run npm run build:lib`);
		}
	}
	// box corners are pre-#45 artifacts: the banner is a single dimmed line now
	if (/\\u250[cC]/.test(text)) {
		fail(`${rel}: stale banner artifact (box corner) — run npm run build:lib`);
	}
}

// 2.5 SIGURG signal-storm guard must be compiled into BOTH bundles.
// A bundle that carries the bridge loader but not the GODEBUG guard can
// dlopen bridge.node with async preemption enabled — the 23h orphan bug.
for (const lib of [libTs, libTsc]) {
	if (!fs.existsSync(lib)) continue;
	const text = fs.readFileSync(lib, "utf8");
	if (text.includes("bridge.node") && !text.includes("asyncpreemptoff=1")) {
		fail(`${path.relative(root, lib)}: has bridge loader but no GODEBUG asyncpreemptoff guard — stale build, run npm run build:lib`);
	}
}

// 2.75 lib shims: patch-lib-shims.js must have run. bin/tsc and bin/tsserver
// require lib/tnb-godebug.js as their first line, so its absence crashes the
// CLI after a plain build:ts. build:ts carries the shim step (package.json),
// so this is a gate that the build produced shims, not a manual-copy check.
if (!fs.existsSync(path.join(root, "lib", "tnb-godebug.js"))) {
	fail("missing lib/tnb-godebug.js — run npm run build:ts (or build:lib) so the lib shims are produced");
}

// 3. both bundles carry the same dimmed one-line banner (not divergent hand patches)
if (fs.existsSync(libTs) && fs.existsSync(libTsc)) {
	const ts = fs.readFileSync(libTs, "utf8");
	const tsc = fs.readFileSync(libTsc, "utf8");
	const bannerRe = /\\x1[bB]\[2m/;
	if (bannerRe.test(ts) !== bannerRe.test(tsc)) {
		fail("lib/typescript.js and lib/_tsc.js banner code diverged — run npm run build:lib");
	}
}

// 4. the lib files and the lib name table are tsgo's. A lib name the JS side
// maps to a file Go does not know is not loaded and not reported ("lib":
// ["esnext.collection"] was a program without Map.groupBy), so both sides are
// compared whole: lib/lib*.d.ts with the files tsgo bundles (byte-identical,
// none missing, none extra), and the table compiled into each bundle with
// tsgo's LibMap (same names, same files, same order: the order is overload
// resolution's).
const goDir = path.join(root, "typescript-go", "tsc", "internal");
const isLib = (n) => n.startsWith("lib") && n.endsWith(".d.ts");
const bundledNames = fs.readdirSync(path.join(goDir, "bundled", "libs")).filter(isLib).sort();
const libNames = fs.readdirSync(path.join(root, "lib")).filter(isLib).sort();
const missing = bundledNames.filter((n) => !libNames.includes(n));
const extra = libNames.filter((n) => !bundledNames.includes(n));
const drifted = bundledNames.filter((n) => libNames.includes(n) && !fs.readFileSync(path.join(goDir, "bundled", "libs", n)).equals(fs.readFileSync(path.join(root, "lib", n))));
for (const [what, names] of [["lacks lib files tsgo bundles", missing], ["has lib files tsgo does not know", extra], ["has lib files whose text is not tsgo's", drifted]]) {
	if (names.length) fail(`lib/ ${what}: ${names.join(", ")} — run npm run build:lib`);
}

function readTable(file, start, entry) {
	const text = fs.readFileSync(file, "utf8");
	const from = text.indexOf(start);
	const to = text.slice(from + 1).search(/\n[\]}]/) + from + 1; // the literal's closing line
	const rows = from < 0 ? [] : [...text.slice(from, to).matchAll(entry)].map((m) => `${m[1]} -> ${m[2]}`);
	if (!rows.length) fail(`${path.relative(root, file)}: no lib table (${JSON.stringify(start)})`);
	return rows;
}
const goTable = readTable(path.join(goDir, "tsoptions", "declarations_generated.go"), "\nvar LibMap = ", /\{Key: "([^"]+)", Value: "([^"]+)"\}/g);
for (const row of goTable) {
	const file = row.split(" -> ")[1];
	if (!libNames.includes(file)) fail(`lib name ${row}: lib/ has no such file`);
}
for (const bundle of [libTs, libTsc].filter((f) => fs.existsSync(f))) {
	const table = readTable(bundle, "\nvar libEntries = [", /\["([^"]+)", "([^"]+)"\]/g);
	const rel = path.relative(root, bundle);
	const unknown = table.filter((row) => !goTable.includes(row));
	const lost = goTable.filter((row) => !table.includes(row));
	if (unknown.length) fail(`${rel}: lib names tsgo does not have: ${unknown.join(", ")}`);
	if (lost.length) fail(`${rel}: lacks tsgo's lib names: ${lost.join(", ")}`);
	if (!unknown.length && !lost.length && table.join() !== goTable.join()) fail(`${rel}: lib names are not in tsgo's order`);
}

if (errors.length) {
	console.error("check:lib-sync failed:\n");
	for (const e of errors) console.error(`  • ${e}`);
	process.exit(1);
}

console.log("check:lib-sync ok (overlay↔submodule both dirs, lib shims, lib/typescript.js, lib/_tsc.js, no staged); lib files " + bundledNames.length + ", lib names " + goTable.length + ", both tsgo's");
