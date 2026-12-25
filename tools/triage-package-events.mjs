#!/usr/bin/env node
/**
 * An install tells the editor of every file of every package, and few of them
 * are files of the program. What one of them costs must not depend on how many
 * paths the program looked for: TNB walked all of them for each event, and with
 * 1,500 packages the answer after an update of all files took 18 s, 7 s in stock
 * 6.0.3.
 *
 * The same events in two projects. The packages of the second one import others
 * that are not installed, which are looked for in many directories. The text of
 * the files stays the same, so Go must not make another snapshot either: it did
 * for a `package.json`, and for a file that was looked for in a directory. And
 * it is asked once about all events, not once for each: the pause that ends an
 * install, or the next request.
 *
 * Usage: node tools/triage-package-events.mjs
 * Exit: 0 = no snapshot, few questions, and the events cost about the same in both, 1 = FAIL.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const PACKAGES = 200, FILES = 30, MISSING = 8, LIMIT = 6, ROUNDS = 3;
const tsserver = path.resolve(import.meta.dirname, '..', 'lib/tsserver.js');
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tnb-package-events-')).replace(/\\/g, '/');
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

/** The milliseconds from the events to the errors of a file, the best of three, and the snapshots and questions about events in all three. `missing`: how many packages that are not installed each package imports. */
async function run(missing) {
	const project = `${root}/${missing}`, mainFile = `${project}/src/main.ts`, files = [];
	const write = (fileName, text) => {
		fs.mkdirSync(path.dirname(fileName), { recursive: true });
		fs.writeFileSync(fileName, text);
	};
	let main = 'export const s: string = v0;\n';
	for (let i = 0; i < PACKAGES; i++) {
		const directory = `${project}/node_modules/p${i}`, imports = Array.from({ length: missing }, (_, n) => `import "missing-${i}-${n}";\n`).join('');
		const all = { 'package.json': `{"name":"p${i}","version":"1.0.0","types":"index.d.ts"}`, 'index.d.ts': `${imports}export * from "./lib/types";\nexport declare const v${i}: number;\n`, 'lib/types.d.ts': `export declare const t${i}: number;\n` };
		for (let j = 0; j < FILES; j++) all[`lib/f${j}.js`] = `export const f${j} = 1;\n`;
		for (const [name, text] of Object.entries(all)) {
			write(`${directory}/${name}`, text);
			files.push(`${directory}/${name}`);
		}
		files.push(`${directory}/lib`);
		main += `import { v${i} } from "p${i}";\nv${i};\n`;
	}
	write(mainFile, main);
	write(`${project}/tsconfig.json`, JSON.stringify({ compilerOptions: { target: 'es2022', module: 'esnext', moduleResolution: 'bundler', types: [] }, include: ['src'] }));

	const trace = `${root}/${missing}.trace`, count = what => fs.readFileSync(trace, 'utf8').split('\n').filter(line => what.test(line)).length;
	const snapshots = () => count(/ ENTER .* createSnapshot$| program\.update .* new$/), questions = () => count(/ ENTER .* getChangedLookups$/);
	const server = spawn(process.execPath, [tsserver, '--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents', '--canUseWatchEvents'], { cwd: project, stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, TNB_TRACE_RPC: '1', TNB_TRACE_RPC_FILE: trace } });
	const watchers = new Map(), waiting = new Map();
	let rest = '', seq = 0;
	server.stdout.setEncoding('utf8').on('data', data => {
		const lines = (rest += data).split('\n');
		rest = lines.pop();
		for (const line of lines) {
			if (!line.startsWith('{')) continue;
			const message = JSON.parse(line);
			if (message.type === 'response') waiting.get(message.request_seq)?.(message.body);
			else if (message.event === 'createDirectoryWatcher') watchers.set(message.body.id, message.body);
			else if (message.event === 'closeFileWatcher') watchers.delete(message.body.id);
		}
	});
	const send = (command, args) => server.stdin.write(JSON.stringify({ seq: ++seq, type: 'request', command, arguments: args }) + '\n');
	const errors = () => new Promise(resolve => {
		send('semanticDiagnosticsSync', { file: mainFile });
		waiting.set(seq, resolve);
	});
	try {
		send('open', { file: mainFile, fileContent: main });
		const before = JSON.stringify(await errors()), times = [], sent = snapshots(), asked = questions();
		if (!sent || !asked) throw new Error('no snapshot or no question in the trace');
		for (let round = 0; round < ROUNDS; round++) {
			const start = performance.now();
			let told = 0;
			for (const { id, path: directory, recursive, ignoreUpdate } of watchers.values()) {
				if (!recursive || ignoreUpdate) continue;
				const updated = files.filter(fileName => fileName.startsWith(directory.replace(/\/?$/, '/')));
				told += updated.length;
				if (updated.length) send('watchChange', { id, updated });
			}
			if (told < files.length) throw new Error(`tsserver hears of ${told} of ${files.length} files`);
			if (JSON.stringify(await errors()) !== before) throw new Error('there are other errors after the events');
			times.push(performance.now() - start);
		}
		return { time: Math.min(...times), sent: snapshots() - sent, asked: questions() - asked };
	} finally {
		server.kill();
	}
}

const none = await run(0), many = await run(MISSING);
console.log(`all packages updated, to the errors of a file: ${none.time.toFixed(0)} ms, and ${many.time.toFixed(0)} ms with ${PACKAGES * MISSING} missing packages; snapshots: ${none.sent} and ${many.sent}, questions about the events: ${none.asked} and ${many.asked}`);
const failed = [
	...many.time > none.time * LIMIT ? [`more than ${LIMIT} times as long`] : [],
	...none.sent || many.sent ? ['a snapshot without a change'] : [],
	// The timer of the pause can come in between when the machine is slow.
	...Math.max(none.asked, many.asked) > ROUNDS * 2 ? ['a question for each event'] : [],
];
console.log(failed.length ? `VERDICT: FAIL (${failed.join(', ')})` : 'VERDICT: PASS');
process.exit(failed.length ? 1 : 0);
