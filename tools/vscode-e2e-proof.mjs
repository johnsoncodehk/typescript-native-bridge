// Runs one command (a VS Code launch of language-tools' E2E) and, while it
// runs, records the command lines of the processes it starts. Afterwards it
// requires that the tsserver VS Code started runs the TypeScript at <tsdk>, so
// the E2E is known to have exercised that TypeScript and not VS Code's bundled
// one. The Vue language server is only reported: the extension launches it
// with VS Code's bundled TypeScript (resolveTsdkPath in extensions/vscode/src/
// extension.ts) whatever typescript.tsdk says.
//   node tools/vscode-e2e-proof.mjs <tsdk> <require|observe> -- <command> [args...]
// `observe` (Restricted Mode, where VS Code uses its bundled TypeScript and
// starts no Vue server) only prints what it saw.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [tsdk, mode, dashes, ...command] = process.argv.slice(2);
if (!tsdk || !['require', 'observe'].includes(mode) || dashes !== '--' || !command.length) {
	console.error('usage: vscode-e2e-proof.mjs <tsdk> <require|observe> -- <command> [args...]');
	process.exit(2);
}

const seen = new Map(); // pid -> argv
function sample() {
	for (const pid of fs.readdirSync('/proc').filter(n => /^\d+$/.test(n))) {
		if (seen.has(pid)) continue;
		let argv;
		try {
			argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
		}
		catch {
			continue;
		}
		if (argv.some(a => a.endsWith('/tsserver.js') || a.startsWith('--tsdk='))) seen.set(pid, argv);
	}
}

const timer = setInterval(sample, 100);
const child = spawn(command[0], command.slice(1), { stdio: 'inherit' });
const code = await new Promise(resolve => child.on('exit', (c, s) => resolve(c ?? 128)));
clearInterval(timer);

const real = p => {
	try {
		return fs.realpathSync(p);
	}
	catch {
		return p;
	}
};
const want = real(tsdk);
const tsservers = [], vueServers = [];
for (const [pid, argv] of seen) {
	const ts = argv.find(a => a.endsWith('/tsserver.js'));
	const vue = argv.find(a => a.startsWith('--tsdk='));
	if (ts) tsservers.push({ pid, dir: real(path.dirname(ts)), argv });
	if (vue) vueServers.push({ pid, dir: real(vue.slice('--tsdk='.length)), argv });
}
console.log(`\nproof: wanted TypeScript at ${want}`);
for (const [kind, list] of [['tsserver', tsservers], ['Vue language server', vueServers]]) {
	if (!list.length) console.log(`proof: no ${kind} process seen`);
	for (const p of list) console.log(`proof: ${kind} pid ${p.pid} runs ${p.dir} ${p.dir === want ? 'OK' : kind === 'tsserver' ? 'WRONG' : 'not the TypeScript under test (reported only)'}\n         ${p.argv.join(' ')}`);
}
if (mode === 'require') {
	const bad = [];
	if (!vueServers.length) console.log('proof: NOTE no Vue language server process was seen');
	if (!tsservers.length) bad.push('no tsserver process was seen');
	for (const p of tsservers) if (p.dir !== want) bad.push(`pid ${p.pid} runs ${p.dir}`);
	if (bad.length) {
		console.log(`proof FAILED: ${bad.join('; ')}`);
		process.exit(code || 1);
	}
	console.log('proof OK');
}
process.exit(code);
