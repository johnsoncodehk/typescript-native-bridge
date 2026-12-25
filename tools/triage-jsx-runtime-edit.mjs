#!/usr/bin/env node
/**
 * A JSX runtime that is a file of the project (`jsxImportSource` with `paths`), changed between two runs
 * of `tsc --incremental` (Ledger(ts7-jsx-runtime-edit)).
 *
 * TypeScript 7 does not know that a .tsx file depends on the runtime that is imported for it, and does
 * not check it again; TypeScript 6 does. We do as TypeScript 7. When the second run fails here because it
 * has the error, TypeScript 7 finds it now: its text in docs/differences-from-typescript-6.md can go.
 *
 * Usage: node tools/triage-jsx-runtime-edit.mjs
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const lib = process.env.TNB_LIB ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../lib');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-jsx-runtime-edit-')));
const runtime = path.join(root, 'my/jsx-runtime/index.ts');
const text = `export namespace JSX { export interface Element { e: 1 } export interface IntrinsicElements { div: { id?: string } } }
export function jsx(type: any, props: any, key?: any): JSX.Element { return { e: 1 }; }
export function jsxs(type: any, props: any, key?: any): JSX.Element { return { e: 1 }; }
`;
fs.mkdirSync(path.join(root, 'src'));
fs.mkdirSync(path.dirname(runtime), { recursive: true });
fs.writeFileSync(runtime, text);
fs.writeFileSync(path.join(root, 'src/x.tsx'), 'export const x = <div id="a" />;\n');
fs.writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({
	compilerOptions: {
		strict: true, incremental: true, outDir: 'out', rootDir: '.', target: 'es2022', module: 'esnext', moduleResolution: 'bundler', types: [],
		jsx: 'react-jsx', jsxImportSource: '@v/my', paths: { '@v/my/*': ['./my/*/index.ts'] },
	},
	files: ['src/x.tsx'],
}));

let failures = 0;
function check(name, want, ...args) {
	const { stdout } = spawnSync(process.execPath, [path.join(lib, 'tsc.js'), '-p', root, '--pretty', 'false', ...args], { cwd: root, encoding: 'utf8' });
	const got = [...stdout.matchAll(/^(\S+\(\d+,\d+\)): error (TS\d+)/gm)].map(m => `${m[1]} ${m[2]}`).join(', ');
	if (got !== want) failures++;
	console.log(`${got === want ? 'ok  ' : 'FAIL'} ${name}${got === want ? '' : `\n     got  ${got || 'no error'}\n     want ${want || 'no error'}`}`);
}
const error = 'src/x.tsx(1,23) TS2322';
check('first run', '');
fs.writeFileSync(runtime, text.replace('id?: string', 'id?: number'));
check('second run after the edit, as TypeScript 7', '');
check('the same without --incremental', error, '--incremental', 'false', '--outDir', 'other');
fs.rmSync(path.join(root, 'out'), { recursive: true });
check('the same without the build info', error);

fs.rmSync(root, { recursive: true, force: true });
console.log(failures ? `FAIL: ${failures}` : 'PASS: an edit of the JSX runtime is seen as in TypeScript 7');
process.exit(failures ? 1 : 0);
