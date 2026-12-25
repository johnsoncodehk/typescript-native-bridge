#!/usr/bin/env node
/**
 * Projects of one tsserver that share files. The second project takes the text
 * of a file that the first one has read, and must see what is on disk when it
 * is opened: also where a file was written since and no watcher has told of it
 * yet. Before the projects shared the texts, each of 50 projects read the same
 * 1,500 files from the disk.
 *
 * The file is written with another text of the same length, is replaced by
 * another file, or is gone. tsserver gets the events of its watchers from here,
 * so they come when the steps say.
 *
 * Usage: node tools/triage-shared-files.mjs
 * TNB_LIB=<typescript.js> asks another build. Exit: 0 = PASS, 1 = FAIL.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const tsserver = path.join(path.dirname(process.env.TNB_LIB ?? path.join(import.meta.dirname, '../lib/typescript.js')), 'tsserver.js');
const aNumber = 'export const shared = 11;\n', aString = "export const shared = '';\n";

const changes = {
	'written with the same length': file => fs.writeFileSync(file, aString),
	'replaced by another file': file => {
		fs.writeFileSync(`${file}.new`, aString);
		fs.renameSync(`${file}.new`, file);
	},
	'gone': file => fs.unlinkSync(file),
};

async function run(change) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-shared-files-'))).replace(/\\/g, '/');
	const write = (name, text) => {
		fs.mkdirSync(path.dirname(`${dir}/${name}`), { recursive: true });
		fs.writeFileSync(`${dir}/${name}`, text);
	};
	const shared = `${dir}/shared/index.ts`;
	write('shared/index.ts', aNumber);
	for (const name of ['first', 'second', 'third']) {
		write(`${name}/tsconfig.json`, '{ "compilerOptions": { "strict": true, "noEmit": true, "types": [], "lib": ["es5"], "module": "esnext", "moduleResolution": "bundler" }, "files": ["index.ts"] }');
		write(`${name}/index.ts`, "import { shared } from '../shared/index';\nexport const isNumber: number = shared;\n");
	}
	const server = spawn(process.execPath, [tsserver, '--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents', '--canUseWatchEvents'], { cwd: dir, stdio: ['pipe', 'pipe', 'ignore'] });
	const watchers = new Map(), waiting = new Map();
	let rest = '', seq = 0;
	server.stdout.setEncoding('utf8').on('data', data => {
		const lines = (rest += data).split('\n');
		rest = lines.pop();
		for (const line of lines) {
			if (!line.startsWith('{')) continue;
			const message = JSON.parse(line);
			if (message.type === 'response') waiting.get(message.request_seq)?.(message);
			else if (message.event === 'createFileWatcher' || message.event === 'createDirectoryWatcher') watchers.set(message.body.id, message.body);
			else if (message.event === 'closeFileWatcher') watchers.delete(message.body.id);
		}
	});
	const send = (command, args) => server.stdin.write(JSON.stringify({ seq: ++seq, type: 'request', command, arguments: args }) + '\n');
	const errors = name => new Promise((resolve, reject) => {
		server.once('exit', () => reject(new Error('tsserver has ended')));
		send('semanticDiagnosticsSync', { file: `${dir}/${name}/index.ts` });
		waiting.set(seq, answer => resolve(answer.success ? answer.body.map(d => d.code).join() || 'no errors' : answer.message));
	});
	const open = name => {
		send('open', { file: `${dir}/${name}/index.ts` });
		return errors(name);
	};
	const answers = [['the first project', await open('first')]];
	// The time of a change tells only some milliseconds later.
	await new Promise(resolve => setTimeout(resolve, 100));
	changes[change](shared);
	answers.push(['the second one, opened before the event', await open('second')]);
	for (const { id, path: watched, recursive } of [...watchers.values()]) {
		if (watched !== shared && !(recursive && shared.startsWith(`${watched}/`))) continue;
		send('watchChange', { id, [fs.existsSync(shared) ? 'updated' : 'deleted']: [shared] });
	}
	for (const name of ['first', 'second']) answers.push([`the ${name} one after the event`, await errors(name)]);
	fs.writeFileSync(shared, aNumber);
	answers.push(['the third one, opened before the event that it is back', await open('third')]);
	server.stdin.end();
	await new Promise(resolve => server.once('exit', resolve));
	fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	return answers;
}

let failed = 0;
for (const change of Object.keys(changes)) {
	const code = change === 'gone' ? '2307' : '2322', want = ['no errors', code, code, code, 'no errors'];
	(await run(change)).forEach(([step, answer], i) => {
		if (answer !== want[i]) failed++;
		console.log(answer === want[i] ? `ok   ${change}, ${step}: ${answer}` : `FAIL ${change}, ${step}: ${answer}, expected ${want[i]}`);
	});
}
console.log(failed ? `FAIL: ${failed}` : 'PASS');
process.exitCode = failed ? 1 : 0;
