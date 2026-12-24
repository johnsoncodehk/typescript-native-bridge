#!/usr/bin/env node
/**
 * A process that loaded the bridge outlives the shell that started it, as
 * every Node program does: `tsc --watch &` in a script or a terminal that is
 * closed afterwards goes on and reports the next change.
 *
 * The shell starts the watcher in the background, waits for its first report
 * (the bridge is loaded then) and ends; the watcher has another parent from
 * there on.
 *
 * Usage: node tools/triage-background-process.mjs [path/to/tsc.js]
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform === 'win32') {
	console.log('PASS (skipped: no POSIX shell; a Windows process keeps its parent id)');
	process.exit(0);
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tsc = path.resolve(process.argv[2] ?? path.join(repoRoot, 'lib', 'tsc.js'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-background-process-'));
const output = path.join(dir, 'watch.log');
const source = path.join(dir, 'a.ts');
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], lib: ['es5'] }, files: ['a.ts'] }));
fs.writeFileSync(source, 'export const a: string = 1;\n');
fs.writeFileSync(output, '');

const reports = () => fs.readFileSync(output, 'utf8').match(/Found \d+ errors?/g) ?? [];
async function until(condition, ms) {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
		if (condition()) return true;
	}
	return condition();
}

let pid;
try {
	const shell = spawnSync('sh', ['-c', `"$0" "$1" -p "$2" --watch --preserveWatchOutput > "$3" 2>&1 < /dev/null &
echo $!
n=0; until grep -q "Found" "$3" || [ $n -ge 300 ]; do sleep 0.1; n=$((n+1)); done`, process.execPath, tsc, dir, output], { encoding: 'utf8' });
	pid = Number(shell.stdout);
	const parentOf = () => spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
	if (reports().join() !== 'Found 1 error') throw new Error(`the watcher did not start:\n${fs.readFileSync(output, 'utf8')}`);
	console.log(`ok the watcher ${pid} reported its first check; its shell has ended, its parent is now ${parentOf() || '(gone)'}`);

	await sleep(5000);
	const alive = parentOf() !== '';
	fs.writeFileSync(source, 'export const a: string = "";\n');
	const reported = alive && await until(() => reports().length > 1, 20_000);
	console.log(`${alive ? 'ok' : 'FAIL'} the watcher still runs five seconds later`);
	console.log(`${reported ? 'ok' : 'FAIL'} it reports the next change: ${reports().join(', ')}`);
	process.exitCode = alive && reported && reports().join() === 'Found 1 error,Found 0 errors' ? 0 : 1;
	console.log(process.exitCode ? 'FAIL' : 'PASS');
}
finally {
	try {
		if (pid) process.kill(pid, 'SIGKILL');
	}
	catch {}
	fs.rmSync(dir, { recursive: true, force: true });
}
