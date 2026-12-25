#!/usr/bin/env node
/**
 * Witness: lib/typescript.d.ts declares what that of TypeScript 6 does. TNB's own functions are `@internal`: a declaration that is
 * not was offered as an auto-import to everyone with `typescript` in the dependencies, and one of them named types
 * that the file does not have, an error in every project without `skipLibCheck`.
 *
 * Usage: node tools/triage-own-declarations.mjs [lib folder]
 * STOCK_TSSERVER_PATH is TypeScript 6. Exit: 0 = PASS, 1 = FAIL.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lib = path.resolve(process.argv[2] ?? path.join(repoRoot, 'lib'));
if (!process.env.STOCK_TSSERVER_PATH) throw new Error('STOCK_TSSERVER_PATH is required (TypeScript 6)');
const stockLib = path.dirname(path.resolve(process.env.STOCK_TSSERVER_PATH));

// `target: es2026` is of TypeScript 7.
const NEW = ['ES2026 = "es2026",', 'ES2026 = 13,'];
const CHANGED = { 'LatestStandard = "es2025",': 'LatestStandard = "es2026",', 'LatestStandard = 12,': 'LatestStandard = 13,' };

// All of `declare namespace ts` is exported, with the keyword or without. The bundler writes it when an internal
// function has a type that is not exported.
const lines = folder => fs.readFileSync(path.join(folder, 'typescript.d.ts'), 'utf8').split(/\r?\n/).map(l => l.trim().replace(/^export (?!=)/, ''));
const count = list => list.reduce((map, l) => map.set(l, (map.get(l) ?? 0) + 1), new Map());
const expected = count([...lines(stockLib).map(l => CHANGED[l] ?? l), ...NEW]), actual = count(lines(lib));
const only = (a, b) => [...a].filter(([l, n]) => n > (b.get(l) ?? 0)).map(([l]) => l);
const more = only(actual, expected), missing = only(expected, actual);
for (const l of more.slice(0, 40)) console.error(`+ ${l}`);
for (const l of missing.slice(0, 40)) console.error(`- ${l}`);
if (more.length || missing.length) {
	console.error(`\nFAIL: ${more.length} lines that TypeScript 6 does not have, ${missing.length} that it has`);
	process.exit(1);
}
console.log(`PASS: ${actual.size} different lines, as in TypeScript 6`);
