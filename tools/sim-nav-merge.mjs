#!/usr/bin/env node
// Merge sim-nav shard payloads, or gate a merged result against the committed
// baseline (test/baselines/).
//
//   node tools/sim-nav-merge.mjs --out <merged.json> <shard.json...>
//   node tools/sim-nav-merge.mjs --baseline <baseline.json> <merged.json>
//   node tools/sim-nav-merge.mjs --slim <merged.json> <baseline-out.json>
//
// Shard payloads are triage-sim-nav-shard.mjs OUT_JSON files (SIM_NAV_SHARD_*).
// Merged shape matches the committed baselines: scalar counters summed,
// `compareKeys` = total probed units, and `diffs`/`docdiffs`/`diagmsgs`
// unioned by `key` (shards probe disjoint unit sets).
//
// Baseline check: the run has to compare everything and to find what the
// baseline says. It fails when
// - a unit was not compared (a side that crashed or timed out), or the corpus
//   does not ask for as many units as the baseline's did;
// - a divergence is not in the baseline;
// - a divergence of the baseline is gone. Refresh the baseline with --slim: the
//   gate would let it come back otherwise. UNSTEADY lists the exceptions.
// A key of the baseline fails as well when the bridge's answer changed:
// - `facts`, always: what the answer says apart from how TypeScript prints it;
// - `answer`, a hash of the whole answer, while the TypeScript 7 release is the
//   one of the baseline. Another release prints types in another way.
//
// --slim writes the committed-baseline form of a merged run: keys, the size of
// the corpus, classification labels and the two pins — bulky tnb/stock snippets,
// locs and replay payloads stay in the (uncommitted) merged JSON for triage.

import { createHash } from "node:crypto";
import fs from "node:fs";

const args = process.argv.slice(2);
const mode = args[0];
const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const CHANNELS = ["diffs", "docdiffs", "diagmsgs"];

// Keys are test-workspace-relative; legacy baselines embedded absolute paths.
// Strip everything up to the last test-workspace/ so old and new compare equal.
const normKey = (key) => String(key ?? "").replace(/^((?:nav|diag):).*test-workspace\//, "$1");

// Divergences that are there in some runs of the same commit and not in others.
const UNSTEADY = new Set([
	// The hover of `rows.length` says `Array<T>.length`; in 4 of 21 CI runs, and in
	// a session of its own, it says `Array<{ id: number; }>.length` like stock.
	// The cause is not known yet.
	"nav:tsc/_failed_fragment_props/main.vue:9:23:quickinfo",
]);

const typescript7 = /tsgo\.(.+)\.bridge/.exec(read(new URL("../package.json", import.meta.url)).version)[1];

// The checkout and the versions in pnpm's folder names are no part of an answer.
const portable = (text) => text
	.replace(/[^"\s]*\/node_modules\//g, "node_modules/")
	.replace(/[^"\s]*\/test-workspace\//g, "");
const keywords = "alias|class|const|constructor|enum|function|import|interface|let|module|namespace|new|parameter|type|using|var";
const hoverName = new RegExp(`^(?:\\([^)]*\\) )?(?:(?:abstract|await|${keywords}) )*([^\\s:<(=?!;,]+)`);

// Whether the hover is stock's but for types that it shows as `any`.
function lostType(tnb, stock) {
	const parts = tnb.split(/\bany\b/);
	const last = parts.pop();
	if (!parts.length || tnb === stock || !stock.startsWith(parts[0])) return false;
	let at = parts.shift().length;
	for (const part of parts) {
		const found = stock.indexOf(part, at + 1);
		if (found < 0) return false;
		at = found + part.length;
	}
	return stock.endsWith(last) && stock.length - last.length > at;
}

function pins(d) {
	const text = portable(d.tnb);
	const answer = createHash("sha256").update(text).digest("hex").slice(0, 12);
	if (d.cmd === "geterr") return { answer };
	const tnb = JSON.parse(text);
	if (tnb.error) return { facts: ["error"], answer };
	if (d.cmd !== "quickinfo") {
		// The lines of a dependency and of TypeScript's libs move with their version, those of the corpus do not.
		const places = (tnb.locs ?? []).map((l) => /^(?:node_modules\/|LIB:)/.test(l) ? l.split("|")[0] : l);
		return { facts: [...new Set(places)].sort(), answer };
	}
	const hover = tnb.displayString ?? "";
	const facts = [tnb.kind ?? "", hoverName.exec(hover)?.[1] ?? ""];
	if (lostType(hover, JSON.parse(portable(d.stock)).displayString ?? "")) facts.push("lost to any");
	return { facts, answer };
}

if (mode === "--out") {
	const out = args[1];
	const files = args.slice(2);
	if (!out || !files.length) {
		console.error("usage: node tools/sim-nav-merge.mjs --out <merged.json> <shard.json...>");
		process.exit(2);
	}
	const merged = {
		total: 0, match: 0, diff: 0, docdiff: 0, diagmsg: 0, skip: 0,
		skipReasons: {}, compareKeys: 0, corpusUnits: 0, diffs: [], docdiffs: [], diagmsgs: [], mergedFrom: files,
	};
	const seenByChannel = Object.fromEntries(CHANNELS.map((c) => [c, new Set()]));
	for (const f of files) {
		const j = read(f);
		for (const k of ["total", "match", "diff", "docdiff", "diagmsg", "skip"]) merged[k] += j[k] ?? 0;
		merged.compareKeys += j.compareKeys;
		merged.corpusUnits += j.corpusUnits;
		for (const [r, c] of Object.entries(j.skipReasons ?? {})) {
			merged.skipReasons[r] = (merged.skipReasons[r] ?? 0) + c;
		}
		for (const ch of CHANNELS) {
			for (const d of j[ch] ?? []) {
				if (seenByChannel[ch].has(d.key)) {
					console.error(`sim-nav-merge: duplicate ${ch} key across shards: ${d.key}`);
					process.exit(1);
				}
				seenByChannel[ch].add(d.key);
				merged[ch].push(d);
			}
		}
	}
	merged.summaryLine = `SUMMARY total=${merged.total} match=${merged.match} diff=${merged.diff} docdiff=${merged.docdiff} diagmsg=${merged.diagmsg} skip=${merged.skip}`;
	fs.writeFileSync(out, JSON.stringify(merged, null, 2));
	console.log(`${merged.summaryLine} units=${merged.compareKeys} (merged ${files.length} shards -> ${out})`);
} else if (mode === "--baseline") {
	const [baselinePath, currentPath] = args.slice(1);
	if (!baselinePath || !currentPath) {
		console.error("usage: node tools/sim-nav-merge.mjs --baseline <baseline.json> <merged.json>");
		process.exit(2);
	}
	const base = read(baselinePath);
	const cur = read(currentPath);
	let rc = 0;
	console.log(`units: ${cur.compareKeys}, not compared: ${cur.skip}, of the corpus alone: ${cur.corpusUnits} (baseline ${base.corpusUnits})`);
	if (cur.skip !== 0) {
		console.error(`NOT COMPARED: ${cur.skip} units ${JSON.stringify(cur.skipReasons)}`);
		rc = 1;
	}
	if (cur.corpusUnits !== base.corpusUnits) {
		console.error("the corpus is not the baseline's: review what it lost or gained, then refresh the baseline");
		rc = 1;
	}
	for (const ch of CHANNELS) {
		const baseKeys = new Set((base[ch] ?? []).map((d) => normKey(d.key)));
		const curKeys = new Set((cur[ch] ?? []).map((d) => normKey(d.key)));
		const added = [...curKeys].filter((k) => !baseKeys.has(k));
		const fixed = [...baseKeys].filter((k) => !curKeys.has(k) && !UNSTEADY.has(k));
		console.log(`${ch}: baseline=${baseKeys.size} current=${curKeys.size} new=${added.length} fixed=${fixed.length}`);
		if (added.length) {
			console.error(`NEW ${ch} divergences (${added.length}):`);
			for (const k of added.slice(0, 20)) console.error(`  ${k}`);
			if (added.length > 20) console.error(`  ... ${added.length - 20} more`);
			rc = 1;
		}
		if (fixed.length) {
			console.error(`GONE ${ch} divergences (${fixed.length}); if stock's answer is there now, refresh the baseline:`);
			for (const k of fixed.slice(0, 20)) console.error(`  ${k}`);
			if (fixed.length > 20) console.error(`  ... ${fixed.length - 20} more`);
			rc = 1;
		}
	}
	const sameRelease = base.typescript7 === typescript7;
	const pinned = new Map(base.diffs.map((d) => [normKey(d.key), d]));
	const changed = [];
	for (const d of cur.diffs) {
		const was = pinned.get(normKey(d.key));
		if (!was) continue;
		const now = pins(d);
		if (JSON.stringify(was.facts) !== JSON.stringify(now.facts)) {
			changed.push(`${normKey(d.key)}\n    was ${JSON.stringify(was.facts)}\n    now ${JSON.stringify(now.facts)}`);
		} else if (sameRelease && was.answer !== now.answer) {
			changed.push(`${normKey(d.key)}\n    now ${portable(d.tnb).slice(0, 300)}`);
		}
	}
	console.log(`answers: changed=${changed.length} (TypeScript ${base.typescript7} -> ${typescript7}, ${sameRelease ? "whole answers" : "facts only"})`);
	if (changed.length) {
		console.error(`CHANGED answers of known divergences (${changed.length}); read each against stock before the baseline is refreshed:`);
		for (const c of changed.slice(0, 50)) console.error(`  ${c}`);
		if (changed.length > 50) console.error(`  ... ${changed.length - 50} more`);
		rc = 1;
	}
	if (rc === 0) {
		console.log("sim-nav baseline check ok — every unit compared, the divergences and answers are the baseline's");
	}
	process.exit(rc);
} else if (mode === "--slim") {
	const [currentPath, outPath] = args.slice(1);
	if (!currentPath || !outPath) {
		console.error("usage: node tools/sim-nav-merge.mjs --slim <merged.json> <baseline-out.json>");
		process.exit(2);
	}
	const j = read(currentPath);
	const slim = {
		typescript7, corpusUnits: j.corpusUnits,
		diffs: (j.diffs ?? []).map((d) => ({
			key: d.key, file: d.file, line: d.line, offset: d.offset, cmd: d.cmd,
			detail: d.detail, locClass: d.locClass, seqClass: d.seqClass, ...pins(d),
		})),
		docdiffs: (j.docdiffs ?? []).map((d) => ({ key: d.key })),
		diagmsgs: (j.diagmsgs ?? []).map((d) => ({ key: d.key })),
	};
	// Committed baselines must be portable — refuse machine-local key prefixes.
	const local = CHANNELS.flatMap((ch) => slim[ch]).filter((d) => /^(?:nav|diag):(?:\/|[A-Za-z]:[\\/])/.test(d.key));
	if (local.length) {
		console.error(`--slim: ${local.length} keys carry absolute paths (e.g. ${local[0].key}) — regenerate with a current triage-sim-nav-shard.mjs`);
		process.exit(1);
	}
	fs.writeFileSync(outPath, JSON.stringify(slim, null, 2));
	console.log(`wrote slim baseline ${outPath} (${slim.diffs.length} diffs, ${slim.docdiffs.length} docdiffs, ${slim.diagmsgs.length} diagmsgs)`);
} else {
	console.error("usage: --out <merged.json> <shard.json...> | --baseline <baseline.json> <merged.json> | --slim <merged.json> <baseline-out.json>");
	process.exit(2);
}
