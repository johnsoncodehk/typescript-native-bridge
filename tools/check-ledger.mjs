#!/usr/bin/env node
/**
 * Ledger gate (AGENTS.md: "Every TNB change to tsgo behavior is listed in
 * docs/changes-to-typescript-7.md").
 *
 * A patch hunk that changes what TypeScript 7 does carries a `Ledger(<key>)`
 * comment at the change. Looking for such hunks without a comment was too noisy
 * for a gate. Two pages list the keys:
 *   - docs/changes-to-typescript-7.md: a table, the key is the first
 *     `backticked` word of a row. Its comment is in patches/.
 *   - docs/differences-from-typescript-6.md: `<!-- Ledger: ts7-… -->` above the
 *     text. That is TypeScript 7's own behavior, so its comment is in the witness
 *     (tools/{triage,sweep}-*.mjs) that expects it, at the known entry.
 * The gate fails for a comment that no page lists, and for a key on a page
 * without its comment.
 *
 * Usage: node tools/check-ledger.mjs
 * Exit: 0 = the pages and the code agree.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHANGES = 'docs/changes-to-typescript-7.md', DIFFERENCES = 'docs/differences-from-typescript-6.md';
const read = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8');

const rowKeys = new Map(); // key -> page
for (const line of read(CHANGES).split('\n')) {
	const key = /^\| `([^`]+)`/.exec(line)?.[1];
	if (key) rowKeys.set(key, CHANGES);
}
const changes = rowKeys.size;
for (const m of read(DIFFERENCES).matchAll(/<!-- Ledger: ([^ ]+) -->/g)) rowKeys.set(m[1], DIFFERENCES);
if (!changes || rowKeys.size === changes) {
	console.error(`FAIL: no keys found in ${changes ? DIFFERENCES : CHANGES}`);
	process.exit(1);
}

// ── Ledger annotations in patches (patch files + overlay) ──────────────────
const annotated = new Map(); // key -> file
function scanFile(file) {
	const text = fs.readFileSync(file, 'utf8');
	for (const m of text.matchAll(/Ledger\(([^)]+)\)/g)) {
		annotated.set(m[1], path.relative(repoRoot, file));
	}
}
function walk(dir) {
	if (!fs.existsSync(dir)) return;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, entry.name);
		if (entry.isDirectory()) walk(p);
		else scanFile(p);
	}
}
walk(path.join(repoRoot, 'patches'));
const witnessed = new Map(); // ts7- key -> witness
for (const name of fs.readdirSync(path.join(repoRoot, 'tools')).filter((f) => /^(?:triage|sweep)-.*\.mjs$/.test(f))) {
	const text = fs.readFileSync(path.join(repoRoot, 'tools', name), 'utf8');
	for (const m of text.matchAll(/Ledger\((ts7-[^)]+)\)/g)) witnessed.set(m[1], path.join('tools', name));
}

let bad = 0;
for (const [key, file] of annotated) {
	if (!rowKeys.has(key)) {
		bad++;
		console.error(`FAIL: Ledger(${key}) at ${file} is not in ${CHANGES} — list it or remove the stopgap`);
	}
}
for (const [key, file] of witnessed) {
	if (!rowKeys.has(key)) {
		bad++;
		console.error(`FAIL: Ledger(${key}) at ${file} is not in ${DIFFERENCES} — list it or drop the known entry`);
	}
}
for (const [key, page] of rowKeys) {
	if (page === DIFFERENCES) {
		if (!witnessed.has(key)) {
			bad++;
			console.error(`FAIL: \`${key}\` in ${page} has no Ledger(${key}) in a witness (tools/{triage,sweep}-*.mjs) — drop it or name the check that expects it`);
		} else console.log(`ok ${key} — row ↔ ${witnessed.get(key)}`);
		continue;
	}
	if (!annotated.has(key)) {
		bad++;
		console.error(`FAIL: \`${key}\` in ${page} has no Ledger(${key}) in patches/ — annotate the change or drop the row`);
	}
}
for (const key of rowKeys.keys()) {
	if (annotated.has(key)) console.log(`ok ${key} — row ↔ ${annotated.get(key)}`);
}
console.log(bad === 0 ? `VERDICT: PASS (${rowKeys.size} keys)` : 'VERDICT: FAIL');
process.exit(bad === 0 ? 0 : 1);
