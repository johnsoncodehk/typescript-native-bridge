#!/usr/bin/env node
/**
 * Witness: tsserver ends as TypeScript 6's does, and leaves nothing behind: on SIGTERM, SIGINT and SIGHUP (by the
 * signal, so that the one that sent it sees that), and when the editor closes the connection, over Node's IPC and
 * over stdin. Idle, and in the middle of a request; with its output in pipes, and in a terminal where there is one.
 *
 * tools/triage-signals.mjs has the other processes with the bridge.
 *
 * Usage: node tools/triage-orphan-leak.mjs [lib/tsserver.js] [rounds]
 * STOCK_TSSERVER_PATH is TypeScript 6. Exit: 0 = PASS, 1 = FAIL.
 */
import assert from 'node:assert';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tnb = path.resolve(process.argv[2] ?? path.join(repoRoot, 'lib', 'tsserver.js'));
const rounds = Number(process.argv[3] ?? 1);
const stock = process.env.STOCK_TSSERVER_PATH;
if (!stock) throw new Error('STOCK_TSSERVER_PATH is required (TypeScript 6)');
const windows = process.platform === 'win32';
/** A signal ends it at once. When the connection closes it finishes the request first. */
const limitOf = how => how === 'closed' ? 30000 : 5000;

// Runs a program in a terminal of its own, says its process id on stderr, and how it ended.
const IN_A_TERMINAL = `
import os, pty, sys, threading
pid, fd = pty.fork()
if pid == 0: os.execvp(sys.argv[1], sys.argv[1:])
print("pid", pid, file=sys.stderr, flush=True)
def pump():
    while True:
        data = os.read(0, 4096)
        if not data: return
        os.write(fd, data)
threading.Thread(target=pump, daemon=True).start()
# The end is an error on Linux, and no data on macOS.
try:
    while data := os.read(fd, 65536): os.write(1, data)
except OSError: pass
status = os.waitpid(pid, 0)[1]
print("ended", os.WTERMSIG(status) if os.WIFSIGNALED(status) else -1, os.WEXITSTATUS(status) if os.WIFEXITED(status) else -1, file=sys.stderr, flush=True)
`;
const hasTerminal = !windows && spawnSync('python3', ['-c', 'import pty']).status === 0;

const heavy = `type Build<N extends number, T extends 0[] = []> = T['length'] extends N ? T : Build<N, [...T, 0]>;
${Array.from({ length: 120 }, (_, i) => `export type R${i} = Build<${700 + i}>['length'];\nexport const v${i}: R${i} = ${700 + i};`).join('\n')}
`;

async function run(tsserver, connection, state, how) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-end-'))), tmp = path.join(dir, 'tmp');
	fs.mkdirSync(tmp);
	fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, types: [] }, include: ['*.ts'] }));
	fs.writeFileSync(path.join(dir, 'main.ts'), heavy);
	const file = path.join(dir, 'main.ts').replace(/\\/g, '/');
	const args = [tsserver, '--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents', ...connection === 'ipc' ? ['--useNodeIpc'] : []];
	const [command, commandArgs] = connection === 'terminal' ? ['python3', ['-c', IN_A_TERMINAL, process.execPath, ...args]] : [process.execPath, args];
	const child = spawn(command, commandArgs, {
		cwd: dir,
		env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp, NODE_DISABLE_COMPILE_CACHE: '1' },
		stdio: ['pipe', 'pipe', 'pipe', ...connection === 'ipc' ? ['ipc'] : []],
	});
	let output = '', errors = '';
	child.stdout.on('data', d => output += d);
	child.stderr.on('data', d => errors += d);
	child.on('message', m => output += JSON.stringify(m));
	child.stdin.on('error', () => {});
	const closed = new Promise(resolve => child.on(connection === 'terminal' ? 'close' : 'exit', (code, signal) => resolve([code, signal])));
	const send = (seq, command, args) => {
		const request = { seq, type: 'request', command, arguments: args };
		if (connection === 'ipc') child.send(request);
		else child.stdin.write(`${JSON.stringify(request)}\n`);
	};
	const until = async (what, ms = 60000) => {
		for (const start = Date.now(); !what();) {
			if (child.exitCode !== null || Date.now() - start > ms) throw new Error(`${tsserver} did not answer: ${errors.slice(0, 500)}`);
			await new Promise(r => setTimeout(r, 5));
		}
	};
	try {
		send(1, 'open', { file });
		send(2, 'quickinfo', { file, line: 1, offset: 6 });
		await until(() => output.includes('"request_seq":2'));
		if (state === 'busy') {
			send(3, 'semanticDiagnosticsSync', { file });
			await new Promise(r => setTimeout(r, 40));
		}
		const pid = connection === 'terminal' ? Number(/pid (\d+)/.exec(errors)[1]) : child.pid;
		const children = windows ? [] : spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
		const start = Date.now();
		if (how !== 'closed') process.kill(pid, how);
		else if (connection === 'ipc') child.disconnect();
		else child.stdin.end();
		const ended = await Promise.race([closed, new Promise(r => setTimeout(r, limitOf(how)))]);
		const ms = Date.now() - start;
		if (!ended) {
			const cpu = windows ? '' : execFileSync('ps', ['-o', 'pcpu=,stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
			process.kill(pid, 'SIGKILL');
			return { how: `still there after ${limitOf(how)} ms (${cpu})`, ms };
		}
		const [, signal, code] = connection === 'terminal' ? /ended (-?\d+) (-?\d+)/.exec(errors).map(Number) : [0, os.constants.signals[ended[1]] ?? -1, ended[0] ?? -1];
		const left = [
			...fs.readdirSync(tmp).map(f => `tmp/${f}`),
			...children.filter(p => { try { process.kill(Number(p), 0); return true; } catch { return false; } }).map(p => `process ${p}`),
		];
		return { how: signal > 0 ? `signal ${signal}` : `code ${code}`, left: left.join(), ms };
	}
	finally {
		child.kill('SIGKILL');
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
	}
}

const failures = [];
const outcomes = async (...args) => {
	const all = [];
	for (let i = 0; i < rounds; i++) all.push(await run(...args));
	return { ended: [...new Set(all.map(({ how, left }) => left ? `${how}, left ${left}` : how))], ms: Math.max(...all.map(r => r.ms)) };
};
for (const connection of ['ipc', 'stdin', ...hasTerminal ? ['terminal'] : []]) {
	for (const state of ['idle', 'busy']) {
		// On Windows, process.kill always ends the process from outside. Python's terminal has no end of input.
		for (const how of [...windows ? [] : ['SIGTERM', 'SIGINT', 'SIGHUP'], ...connection === 'terminal' ? [] : ['closed']]) {
			const what = `${connection.padEnd(8)} ${state} ${how.padEnd(7)}`;
			const expected = await outcomes(path.resolve(stock), connection, state, how), actual = await outcomes(tnb, connection, state, how);
			try {
				assert.strictEqual(expected.ended.length, 1, `TypeScript 6 ends in several ways: ${expected.ended.join(' | ')}`);
				assert(!expected.ended[0].startsWith('still there'), 'TypeScript 6 does not end');
				assert.deepStrictEqual(actual.ended, expected.ended);
				console.log(`ok   ${what} ${actual.ended}, ${actual.ms} ms (TypeScript 6 ${expected.ms} ms)`);
			}
			catch {
				failures.push(what);
				console.error(`FAIL ${what} ${actual.ended.join(' | ')}, ${actual.ms} ms (TypeScript 6 ${expected.ended.join(' | ')}, ${expected.ms} ms)`);
			}
		}
	}
}
console.log(failures.length ? `\nFAIL (${failures.length})` : '\nPASS');
process.exit(failures.length ? 1 : 0);
