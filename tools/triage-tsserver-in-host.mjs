#!/usr/bin/env node
/**
 * Witness for issue #133: a program that loads lib/tsserver.js with require()
 * gets a server in its own process. IntelliJ IDEA and WebStorm start tsserver
 * this way: their own script prints "<id> ready", reads one line that names the
 * TypeScript folder, requires its tsserver.js and answers the version it reads
 * from tsserverlibrary.js.
 * lib/tsserver.js used to start `process.argv` again to change GODEBUG, so the
 * IDE's script ran a second time, printed "ready" again and waited for a line
 * the IDE had already sent: "Timed out waiting for ready notification".
 *
 * The environment is a user's: no GODEBUG, which is what hid the restart from
 * every other tsserver witness.
 *
 * Usage: node tools/triage-tsserver-in-host.mjs
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lib = path.join(repoRoot, 'lib');
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-tsserver-in-host-')));
const file = path.join(dir, 'index.ts');
fs.writeFileSync(file, 'export const x: number = "a";\n');
fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{ "files": ["index.ts"] }');
fs.writeFileSync(path.join(dir, 'host.cjs'), `
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.once('line', line => {
	const { lib } = JSON.parse(line);
	require(lib + '/tsserver.js');
	const { version } = require(lib + '/tsserverlibrary.js');
	// not console.log: tsserver sends that to its log
	process.stdout.write(JSON.stringify({ started: version }) + '\\n');
});
console.log('ready');
`);

const { GODEBUG, ...env } = process.env;
const child = spawn(process.execPath, [path.join(dir, 'host.cjs'), '--disableAutomaticTypingAcquisition'], { cwd: dir, env, stdio: ['pipe', 'pipe', 'inherit'] });
const seen = [];
let buffer = '';
const send = message => child.stdin.write(JSON.stringify(message) + '\n');
const request = (seq, command) => send({ seq, type: 'request', command, arguments: { file } });
const answer = new Promise(resolve => {
	setTimeout(resolve, 20_000).unref(); // IDEA's own limit
	child.on('exit', resolve);
	child.stdout.setEncoding('utf8').on('data', chunk => {
		buffer += chunk;
		const lines = buffer.split('\n');
		buffer = lines.pop();
		for (const line of lines.map(l => l.trim())) {
			if (line === 'ready') {
				seen.push('ready');
				if (seen.length === 1) send({ lib });
			}
			if (!line.startsWith('{')) continue;
			const message = JSON.parse(line);
			if (message.started) {
				seen.push(`started ${message.started}`);
				request(1, 'open');
				request(2, 'semanticDiagnosticsSync');
			}
			if (message.request_seq === 2) {
				seen.push(`diagnostics ${message.body?.map(d => d.code)}`);
				resolve();
			}
		}
	});
});
await answer;
child.stdin.end();
child.kill();
fs.rmSync(dir, { recursive: true, force: true });

const expected = ['ready', 'started 6.0.3', 'diagnostics 2322'];
const ok = seen.join('; ') === expected.join('; ');
console.log(ok ? `ok ${seen.join('; ')}` : `FAIL\n  expected ${expected.join('; ')}\n  got      ${seen.join('; ')}`);
console.log(ok ? 'VERDICT: PASS' : 'VERDICT: FAIL');
process.exit(ok ? 0 : 1);
