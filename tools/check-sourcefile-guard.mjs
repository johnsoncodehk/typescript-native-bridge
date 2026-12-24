#!/usr/bin/env node
/**
 * A type check does not parse the program a second time in JavaScript.
 *
 * TypeScript 7 reads and parses the files. The program that TNB hands to
 * tsc's builder has a small stand-in for each of them (getOrCreateLightSourceFile);
 * where the builder gets a real SourceFile instead, JavaScript reads and parses
 * every file again, and all answers stay right: only time and memory tell.
 * So this runs tsc over a project and looks which source files JavaScript
 * opens: only the one with an error, for the line in the message.
 *
 * Usage: node tools/check-sourcefile-guard.mjs
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const FILES = 30;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-program-walk-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
	compilerOptions: { strict: true, noEmit: true, incremental: true, tsBuildInfoFile: 'tsbuildinfo.json', types: [] },
	include: ['src'],
}));
fs.mkdirSync(path.join(dir, 'src'));
fs.writeFileSync(path.join(dir, 'src/m0.ts'), 'export const v0: string = 0;\n');
for (let i = 1; i < FILES; i++) {
	fs.writeFileSync(path.join(dir, `src/m${i}.ts`), `import { v${i - 1} } from './m${i - 1}';\nexport const v${i} = v${i - 1};\n`);
}
fs.writeFileSync(path.join(dir, 'opened.cjs'), `
const fs = require('fs');
const opened = new Set();
for (const name of ['readFileSync', 'openSync']) {
	const original = fs[name];
	fs[name] = function (file) { opened.add(String(file)); return original.apply(this, arguments); };
}
process.on('exit', () => fs.writeFileSync(${JSON.stringify(path.join(dir, 'opened.json'))}, JSON.stringify([...opened])));
`);

function check(title, args) {
	fs.rmSync(path.join(dir, 'tsbuildinfo.json'), { force: true });
	const tsc = spawnSync(process.execPath, ['--require', path.join(dir, 'opened.cjs'), path.join(import.meta.dirname, '../lib/tsc.js'), ...args, dir, '--pretty', 'false'], { cwd: dir, encoding: 'utf8' });
	const errors = tsc.stdout.match(/^.*error TS.*$/gm) ?? [];
	const inBuildInfo = fs.existsSync(path.join(dir, 'tsbuildinfo.json'))
		? JSON.parse(fs.readFileSync(path.join(dir, 'tsbuildinfo.json'), 'utf8')).fileNames.filter((f) => f.includes('src/m')).length : 0;
	const opened = JSON.parse(fs.readFileSync(path.join(dir, 'opened.json'), 'utf8')).map((f) => path.basename(f));
	const sources = opened.filter((f) => /^m\d+\.ts$/.test(f));
	// The one error, all files in the build information and tsconfig.json among
	// the opened files: tsc did its work, and the count sees what it opens.
	const worked = errors.length === 1 && errors[0].includes('m0.ts(1,14): error TS2322') && inBuildInfo === FILES && opened.includes('tsconfig.json');
	const ok = worked && sources.join() === 'm0.ts';
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${title}: JavaScript opened ${sources.length} of ${FILES} source files`);
	if (!worked) console.log(`  tsc exit ${tsc.status}, ${inBuildInfo} files in the build information\n${tsc.stdout}${tsc.stderr}`);
	return ok;
}

const results = [check('tsc -p', ['-p']), check('tsc --build', ['--build'])];
process.exit(results.every(Boolean) ? 0 : 1);
