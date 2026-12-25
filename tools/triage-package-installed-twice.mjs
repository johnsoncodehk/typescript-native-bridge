#!/usr/bin/env node
/**
 * A package that is installed twice, where one of the copies gets another
 * version and the same one again, compared with stock TypeScript.
 *
 * With one version in both places the program has the files of the first copy
 * that it finds, for both, and does not list those of the other copy. Its
 * errors depend on them all the same: with another version, or another text and
 * then another version, they are files of their own. TNB asked the host only for
 * the files that the program lists, and a watch had watchers for those only, so
 * a change of the other copy came late or not at all.
 *
 * Each step in each of the two copies, in programs one after the other, in a
 * language service, in a watch, and in tsserver, which gets the events of its
 * watchers from here.
 *
 * Usage: STOCK_TSSERVER_PATH=<typescript@6 lib/tsserver.js> node tools/triage-package-installed-twice.mjs
 * TNB_LIB=<typescript.js> asks another build. Exit: 0 = PASS, 1 = FAIL.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const require = createRequire(import.meta.url);
const tnbLib = process.env.TNB_LIB ?? path.join(import.meta.dirname, '../lib/typescript.js');
const stockLib = process.env.STOCK_TYPESCRIPT_PATH
	?? (process.env.STOCK_TSSERVER_PATH ? path.join(path.dirname(process.env.STOCK_TSSERVER_PATH), 'typescript.js') : '/tmp/stock-ts-p3/package/lib/typescript.js');

const manifest = version => `{ "name": "inner", "version": "${version}", "types": "index.d.ts" }`, text = a => `export interface Inner { a: ${a} }\n`;
const files = {
	'package.json': '{ "name": "app" }',
	'tsconfig.json': '{ "compilerOptions": { "strict": true, "noEmit": true, "types": [], "lib": ["es5"], "module": "esnext", "moduleResolution": "bundler", "skipLibCheck": true }, "files": ["first.ts", "both.ts"] }',
	// The copy that is found first is the one of `dep`.
	'first.ts': "import type { Inner } from 'dep';\nexport const first: Inner = { a: 1 };\n",
	'both.ts': "import type { Inner } from 'inner';\nimport type { Inner as OfDep } from 'dep';\nexport const both: Inner = null! as OfDep;\n",
	'node_modules/dep/package.json': '{ "name": "dep", "version": "1.0.0", "types": "index.d.ts" }',
	'node_modules/dep/index.d.ts': "export * from 'inner';\n",
	'node_modules/dep/node_modules/inner/package.json': manifest('1.0.0'),
	'node_modules/dep/node_modules/inner/index.d.ts': text(1),
	'node_modules/inner/package.json': manifest('1.0.0'),
	'node_modules/inner/index.d.ts': text(1),
};
const steps = {
	'at first': {},
	'another version': { 'package.json': manifest('2.0.0'), 'index.d.ts': text(2) },
	'the same version again': { 'package.json': manifest('1.0.0'), 'index.d.ts': text(1) },
	'the other version again': { 'package.json': manifest('2.0.0'), 'index.d.ts': text(2) },
	'and back': { 'package.json': manifest('1.0.0'), 'index.d.ts': text(1) },
	'only another text': { 'index.d.ts': text(2) },
	'and its version': { 'package.json': manifest('2.0.0') },
	'only the version back': { 'package.json': manifest('1.0.0') },
	'and the text': { 'index.d.ts': text(1) },
};
const copies = { 'the copy that the program lists': 'node_modules/dep/node_modules/inner', 'the other copy': 'node_modules/inner' };

const configOf = (ts, dir) => ts.getParsedCommandLineOfConfigFile(`${dir}/tsconfig.json`, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
const show = diagnostics => diagnostics.map(d => d.code).join() || 'no errors';

const ownObjects = 'programs of a host with file objects of its own';
/** Each makes a project's asker: `look` answers the errors, `tell` gets the names of the written files. */
const kinds = {
	programs(ts, dir) {
		let program;
		return {
			look() {
				const { fileNames, options } = configOf(ts, dir);
				program = ts.createProgram(fileNames, options, ts.createCompilerHost(options), program);
				return show(ts.getPreEmitDiagnostics(program));
			},
		};
	},
	[ownObjects](ts, dir) {
		let program;
		const objects = new Map();
		return {
			look() {
				const { fileNames, options } = configOf(ts, dir), host = ts.createCompilerHost(options), { getSourceFile } = host;
				host.getSourceFile = (fileName, languageVersion, ...rest) => {
					if (!fileName.startsWith(dir)) return getSourceFile.call(host, fileName, languageVersion, ...rest);
					const text = ts.sys.readFile(fileName);
					if (text === undefined) return undefined;
					const key = `${fileName} ${text}`;
					if (!objects.has(key)) objects.set(key, ts.createSourceFile(fileName, text, languageVersion, true));
					return objects.get(key);
				};
				program = ts.createProgram(fileNames, options, host, program);
				return show(ts.getPreEmitDiagnostics(program));
			},
		};
	},
	'a language service'(ts, dir) {
		const { fileNames, options } = configOf(ts, dir);
		const service = ts.createLanguageService({
			...ts.sys,
			useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
			getCompilationSettings: () => options,
			getCurrentDirectory: () => dir,
			getDefaultLibFileName: ts.getDefaultLibFilePath,
			getScriptFileNames: () => fileNames,
			getScriptVersion: fileName => ts.sys.createHash(ts.sys.readFile(fileName) ?? ''),
			getScriptSnapshot(fileName) {
				const text = ts.sys.readFile(fileName);
				return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
			},
		});
		return { look: () => show(ts.getPreEmitDiagnostics(service.getProgram())), close: () => service.dispose() };
	},
	'a watch'(ts, dir) {
		const watchers = new Set(), watch = watcher => (watchers.add(watcher), { close: () => watchers.delete(watcher) });
		const system = {
			...ts.sys,
			watchFile: (fileName, callback) => watch({ is: name => name === fileName, tell: name => callback(name, ts.FileWatcherEventKind.Changed) }),
			watchDirectory: (directory, callback, recursive) => watch({ is: name => recursive ? name.startsWith(`${directory}/`) : path.posix.dirname(name) === directory, tell: callback }),
			setTimeout: undefined,
			clearTimeout: undefined,
		};
		const program = ts.createWatchProgram(ts.createWatchCompilerHost(`${dir}/tsconfig.json`, {}, system, ts.createSemanticDiagnosticsBuilderProgram, () => {}, () => {}));
		return {
			tell: names => names.forEach(name => [...watchers].forEach(watcher => watcher.is(name) && watcher.tell(name))),
			look: () => show(ts.getPreEmitDiagnostics(program.getProgram().getProgram())),
			close: () => program.close(),
		};
	},
	tsserver(_ts, dir, lib) {
		const server = spawn(process.execPath, [path.join(path.dirname(lib), 'tsserver.js'), '--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents', '--canUseWatchEvents'], { cwd: dir, stdio: ['pipe', 'pipe', 'ignore'] });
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
		const file = `${dir}/both.ts`;
		send('open', { file });
		return {
			tell(names) {
				for (const { id, path: watched, recursive, ignoreUpdate } of [...watchers.values()]) {
					const updated = ignoreUpdate ? [] : names.filter(name => name === watched || name.startsWith(`${watched}/`) && (recursive || path.posix.dirname(name) === watched));
					if (updated.length) send('watchChange', { id, updated });
				}
			},
			look: () => new Promise((resolve, reject) => {
				server.once('exit', reject);
				send('semanticDiagnosticsSync', { file });
				waiting.set(seq, answer => resolve(answer.success ? show(answer.body) : answer.message));
			}),
			close: () => server.stdin.end(),
		};
	},
};

async function run(lib) {
	const ts = require(lib), answers = new Map();
	for (const [kind, make] of Object.entries(kinds)) {
		for (const [copy, directory] of Object.entries(copies)) {
			const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-installed-twice-'))).replace(/\\/g, '/');
			const write = (name, text) => {
				fs.mkdirSync(path.dirname(`${dir}/${name}`), { recursive: true });
				fs.writeFileSync(`${dir}/${name}`, text);
			};
			Object.entries(files).forEach(([name, text]) => write(name, text));
			const project = make(ts, dir, lib);
			for (const [step, changes] of Object.entries(steps)) {
				Object.entries(changes).forEach(([name, text]) => write(`${directory}/${name}`, text));
				project.tell?.(Object.keys(changes).map(name => `${dir}/${directory}/${name}`));
				answers.set(`${kind}, ${copy}: ${step}`, await project.look());
			}
			project.close?.();
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		}
	}
	return answers;
}

const want = await run(stockLib), got = await run(tnbLib);
let failed = 0;
for (const step of want.keys()) {
	// With the file objects of the program before, stock takes its imports too, and misses a package.json that changed alone.
	const answer = want.get(step.replace(ownObjects, 'programs')), ok = got.get(step) === answer;
	if (!ok) failed++;
	console.log(ok ? `ok   ${step}: ${answer}` : `FAIL ${step}: ${got.get(step)}, stock: ${answer}`);
}
if (new Set(want.values()).size === 1) throw new Error('stock has the same answer at every step');
console.log(failed ? `FAIL: ${failed}` : 'PASS');
process.exitCode = failed ? 1 : 0;
