#!/usr/bin/env node
/**
 * Diagnostic message chains reach the host: tsgo sends a relation error's
 * elaboration as `messageChain` (DiagnosticResponse), and `tsc` must print
 * the whole chain — "Types of parameters 'x' and 'x' are incompatible." and
 * the lines under it — not only the head line.
 *
 * Expected output is pristine TypeScript 7.1.2's, measured on this exact
 * fixture (stock 6.0.3 prints the same text):
 *   npm pack @typescript/typescript-linux-x64@7.1.2 && tar -xzf … &&
 *   package/lib/tsc -p tsconfig.json --pretty false
 * Runs `lib/_tsc.js` on the fixture and requires its stdout to equal those
 * lines exactly, in order. Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tsc = path.join(repoRoot, 'lib', '_tsc.js');

const SOURCE = `declare let takesString: (x: string) => void;
export const takesNumber: (x: number) => void = takesString;

interface Inner { value: number }
interface Outer { inner: Inner }
export const outer: Outer = { inner: { value: "text" } };

declare let pair: { a: { b: string } };
export const other: { a: { b: number } } = pair;
`;

const EXPECTED = [
	`src.ts(2,14): error TS2322: Type '(x: string) => void' is not assignable to type '(x: number) => void'.`,
	`  Types of parameters 'x' and 'x' are incompatible.`,
	`    Type 'number' is not assignable to type 'string'.`,
	`src.ts(6,40): error TS2322: Type 'string' is not assignable to type 'number'.`,
	`src.ts(9,14): error TS2322: Type '{ a: { b: string; }; }' is not assignable to type '{ a: { b: number; }; }'.`,
	`  The types of 'a.b' are incompatible between these types.`,
	`    Type 'string' is not assignable to type 'number'.`,
].join('\n');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-diag-chain-'));
fs.writeFileSync(path.join(dir, 'src.ts'), SOURCE);
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, files: ['src.ts'] }));
const r = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.json', '--pretty', 'false'], { cwd: dir, encoding: 'utf8' });
fs.rmSync(dir, { recursive: true, force: true });
if (r.error) {
	console.error(`FAIL: spawn error: ${r.error.message}`);
	process.exit(1);
}
const actual = r.stdout.replace(/\r\n/g, '\n').trimEnd();
if (actual !== EXPECTED) {
	console.error('FAIL: tsc output differs from pristine TypeScript 7.1.2');
	console.error('--- expected\n' + EXPECTED);
	console.error('--- actual\n' + actual);
	if (r.stderr.trim()) console.error('--- stderr\n' + r.stderr.trim());
	process.exit(1);
}
console.log('PASS: tsc prints every diagnostic message chain line like pristine TypeScript 7.1.2');
