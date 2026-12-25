#!/usr/bin/env node
/**
 * `tsc -b` lets go of a project when it has built it. What stays is the text of
 * its files, which the projects after it may read too, and each text only once.
 *
 * A repository of many packages is built twice, with a few and with more than a
 * hundred: the difference in peak memory is what each finished project keeps. If
 * one keeps its program (syntax trees, types), or a table of texts of its own,
 * it shows here long before anybody runs out of memory.
 *
 * Usage: node tools/triage-build-memory.mjs
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const FEW = 10, MANY = 130;
/** MB of peak memory that a finished project may leave behind: its texts are 0.04 MB, its program about 3. */
const LIMIT = 0.5;

const lib = path.resolve(import.meta.dirname, '..', 'lib');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-build-memory-')));
const preload = path.join(root, 'peak.cjs');
fs.writeFileSync(preload, `process.on('exit', () => require('fs').writeFileSync(${JSON.stringify(path.join(root, 'peak'))}, String(process.resourceUsage().maxRSS / 1024)));`);
const body = Array.from({ length: 100 }, (_, i) => `export function f${i}(a: number, b: string): { a: number; b: string; list: number[] } { const c = { a, b, list: [a, ${i}] }; return { ...c, list: c.list.map(x => x + b.length) }; }\n`).join('');

function build(count) {
	const dir = path.join(root, String(count));
	const write = (name, text) => {
		fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
		fs.writeFileSync(path.join(dir, name), text);
	};
	const compilerOptions = { composite: true, outDir: 'out', rootDir: '.', strict: true, types: [], lib: ['es2022', 'dom'], module: 'esnext', moduleResolution: 'bundler' };
	const config = (name, references) => write(`${name}/tsconfig.json`, JSON.stringify({ compilerOptions, include: ['*.ts'], references: references.map(path => ({ path: `../${path}` })) }));
	config('shared', []);
	write('shared/index.ts', body);
	for (let i = 0; i < count; i++) {
		config(`p${i}`, ['shared', ...i ? [`p${i - 1}`] : []]);
		write(`p${i}/index.ts`, `import { f1 } from '../shared/index';\n${i ? `export { own as before } from '../p${i - 1}/index';\n` : ''}export const own = f1(${i}, '').list;\n`);
		write(`p${i}/more.ts`, body);
	}
	write('tsconfig.json', JSON.stringify({ files: [], references: Array.from({ length: count }, (_, i) => ({ path: `p${i}` })) }));
	const { status, stdout, stderr } = spawnSync(process.execPath, ['--require', preload, path.join(lib, '_tsc.js'), '-b', dir], { encoding: 'utf8' });
	if (status) throw new Error(`tsc -b of ${count} projects: exit ${status}\n${stdout}${stderr}`);
	const written = fs.readdirSync(dir).filter(name => fs.existsSync(path.join(dir, name, 'out/index.d.ts'))).length;
	if (written !== count + 1) throw new Error(`tsc -b of ${count} projects has written ${written}`);
	return +fs.readFileSync(path.join(root, 'peak'), 'utf8');
}
try {
	// The median of three: the garbage collectors of Go and V8 choose their own time.
	const peak = count => [1, 2, 3].map(() => {
		const result = build(count);
		fs.rmSync(path.join(root, String(count)), { recursive: true });
		return result;
	}).sort((a, b) => a - b)[1];
	const few = peak(FEW), many = peak(MANY), each = (many - few) / (MANY - FEW);
	console.log(`peak memory: ${Math.round(few)} MB with ${FEW} projects, ${Math.round(many)} MB with ${MANY}: ${each.toFixed(2)} MB for each finished project (limit ${LIMIT})`);
	console.log(each > LIMIT ? 'VERDICT: FAIL' : 'VERDICT: PASS');
	process.exitCode = each > LIMIT ? 1 : 0;
}
finally {
	fs.rmSync(root, { recursive: true, force: true });
}
