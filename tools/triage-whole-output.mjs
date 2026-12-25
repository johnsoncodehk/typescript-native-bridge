#!/usr/bin/env node
/**
 * `tsc -p . 2>&1 | less`: stdout and stderr are one pipe, and its reader is slower than `tsc`. Every error arrives, as with
 * 6.0.3.
 *
 * A write to stdout waits until there is room in the pipe (`sys.setBlocking`). Node sets a pipe to not wait when it makes
 * `process.stderr`, which it does at the first read of that property. TNB said "TNB ACTIVE" through it, so what did not fit in
 * the pipe (64 KB) was queued, and lost when `tsc` ended: 288 of 2,000 errors, no summary, the same exit code. 6.0.3 never
 * reads `process.stderr`.
 *
 * Both streams in one pipe, and each in its own. The reader begins after a second.
 *
 * It needs `sh`, and Node keeps a pipe waiting on Windows (net.js), so there it does nothing.
 *
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform === 'win32') {
	console.log('SKIP: a pipe always waits on Windows');
	process.exit(0);
}

const tsc = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'lib', '_tsc.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-whole-output-'));
const FILES = 20, ERRORS = 100;
for (let i = 0; i < FILES; i++) fs.writeFileSync(path.join(dir, `f${i}.ts`), Array.from({ length: ERRORS }, (_, k) => `export const v${k}: number = 'text ${k} of the file ${i}';\n`).join(''));
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] } }));

let failures = 0;
for (const [label, streams] of [['both streams in one pipe', '2>&1'], ['stdout in a pipe', '2>/dev/null']]) {
	const script = `{ "$1" "$2" -p . --pretty; echo "exit $?"; } ${streams} | { sleep 1; cat; }`;
	const { stdout } = spawnSync('sh', ['-c', script, 'sh', process.execPath, tsc], { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 26 });
	const errors = stdout.split('TS2322').length - 1;
	const missing = [`Found ${FILES * ERRORS} errors`, 'exit 2'].filter(text => !stdout.includes(text));
	const isWhole = errors === FILES * ERRORS && !missing.length;
	if (!isWhole) failures++;
	console.log(`${isWhole ? 'ok' : 'FAIL'}: ${label}: ${errors} of ${FILES * ERRORS} errors, ${stdout.length} characters${missing.length ? `, without ${missing.map(text => `"${text}"`).join(' and ')}` : ''}`);
}
fs.rmSync(dir, { recursive: true, force: true });
if (failures) process.exit(1);
console.log('PASS: every error arrives');
