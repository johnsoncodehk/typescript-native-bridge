#!/usr/bin/env node
/**
 * Who answers from the build info of an earlier build, compared with stock TypeScript:
 * a builder whose caller has read one (`tsc -b`, `tsc -p`, createIncrementalProgram,
 * the start of a watch, readBuilderProgram), for the files that did not change since.
 * createProgram, a language service, tsserver and a builder that starts from nothing
 * check every file themselves, also when another program of the process has read it.
 *
 * `tsc -b` builds a project with an error in two files. Then the messages in its
 * .tsbuildinfo are changed, so that an answer tells where it comes from. The host has the
 * file on disk, says that there is none, or has another one than the disk.
 *
 * All of them used to answer from the .tsbuildinfo on disk, whatever the host said.
 * An editor paid for that with a walk over the whole project after each edit.
 *
 * Usage: STOCK_TSSERVER_PATH=<typescript@6 lib/tsserver.js> node tools/triage-build-info-readers.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const OPTIONS = { incremental: { incremental: true }, composite: { composite: true }, noEmit: { composite: true, noEmit: true } };
/** What happens to the project after the build. a.ts and c.ts have an error; a.ts imports b.ts. */
const EDITS = {
	'nothing changed': undefined,
	'c.ts changed': dir => fs.appendFileSync(path.join(dir, 'src/c.ts'), 'export const more: string = 2;\n'),
	'b.ts changed': dir => fs.writeFileSync(path.join(dir, 'src/b.ts'), 'export const b = true;\n'),
};
const PROJECTS = [
	...Object.keys(EDITS).map(edit => ({ options: 'composite', edit })),
	{ options: 'incremental', edit: 'c.ts changed' },
	{ options: 'noEmit', edit: 'nothing changed' },
];
const HOSTS = ['the host reads the disk', 'the host has no build info', 'the host has another build info'];

if (process.argv[2] === '--child') {
	const [libDir, root] = process.argv.slice(3);
	const ts = createRequire(import.meta.url)(path.join(libDir, 'typescript.js'));
	const infoOf = dir => path.join(dir, 'out/info.tsbuildinfo');
	const tsc = (...args) => spawnSync(process.execPath, [path.join(libDir, 'tsc.js'), ...args], { encoding: 'utf8', cwd: root });
	/** The build info with other messages: TypeScript 6 writes the text of one, TypeScript 7 its arguments. */
	const marked = (text, word) => text.replace(/Type '(number|boolean)'/g, `Type '${word}'`).replace(/"string"/g, `"${word}"`);

	for (const options of Object.keys(OPTIONS)) {
		const dir = path.join(root, options);
		fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'src/a.ts'), 'import { b } from "./b";\nexport const a: string = b;\n');
		fs.writeFileSync(path.join(dir, 'src/b.ts'), 'export const b = 1;\n');
		fs.writeFileSync(path.join(dir, 'src/c.ts'), 'export const c: string = 1;\n');
		fs.writeFileSync(
			path.join(dir, 'tsconfig.json'),
			JSON.stringify({ compilerOptions: { strict: true, types: [], lib: ['es5'], module: 'esnext', moduleResolution: 'bundler', rootDir: 'src', outDir: 'out', tsBuildInfoFile: 'out/info.tsbuildinfo', ...OPTIONS[options] }, include: ['src'] }),
		);
		tsc('-b', dir);
		const info = infoOf(dir), text = fs.readFileSync(info, 'utf8');
		if (marked(text, 'ON_DISK') === text) throw new Error('no message in ' + info);
		fs.writeFileSync(info + '.host', marked(text, 'OF_HOST'));
		fs.writeFileSync(info, marked(text, 'ON_DISK'));
	}
	let copies = 0;
	const projectOf = (options, edit) => {
		const dir = path.join(root, `copy${copies++}`);
		fs.cpSync(path.join(root, options), dir, { recursive: true, preserveTimestamps: true });
		EDITS[edit]?.(dir);
		return dir;
	};
	const sourceOf = message => /ON_DISK/.test(message) ? 'build info on disk' : /OF_HOST/.test(message) ? 'build info of the host' : 'checked';
	const show = diagnostics => diagnostics.map(d => `${d.file ? path.basename(d.file.fileName) : '-'} TS${d.code} ${sourceOf(ts.flattenDiagnosticMessageText(d.messageText, ' '))}`).sort().join(', ') || 'no error';
	/** A builder looks for the files that a change affects only when it is asked for the errors of all files. */
	const all = program => show([...program.getSemanticDiagnostics()]);
	const eachOf = program => show(program.getSourceFiles().flatMap(f => [...program.getSemanticDiagnostics(f)]));
	const quiet = { ...ts.sys, write() {}, onUnRecoverableConfigFileDiagnostic() {} };
	const builders = { semantic: ts.createSemanticDiagnosticsBuilderProgram, emit: ts.createEmitAndSemanticDiagnosticsBuilderProgram };

	/** Each gives a project, its options and a function that puts the build info of the host into a host; the answer is what they report. */
	const WAYS = {
		'createProgram': ({ names, options, host }) => {
			const program = ts.createProgram(names, options, host(ts.createCompilerHost(options)));
			return `${eachOf(program)}; all at once: ${all(program)}`;
		},
		'createProgram, emit': ({ names, options, host, info }) => {
			ts.createProgram(names, options, host(ts.createCompilerHost(options))).emit();
			return `an answer of the build info in the new one: ${options.noEmit && /ON_DISK|OF_HOST/.test(fs.readFileSync(info, 'utf8'))}`;
		},
		'language service': ({ dir, names, options, host }) => {
			const c = path.join(dir, 'src/c.ts').replace(/\\/g, '/');
			let text = ts.sys.readFile(c), version = 1;
			const service = ts.createLanguageService(host({
				getScriptFileNames: () => names,
				getScriptVersion: f => f === c ? String(version) : '1',
				getProjectVersion: () => String(version),
				getScriptSnapshot: f => {
					const t = f === c ? text : ts.sys.readFile(f);
					return t === undefined ? undefined : ts.ScriptSnapshot.fromString(t);
				},
				getCurrentDirectory: () => dir,
				getCompilationSettings: () => options,
				getDefaultLibFileName: o => ts.getDefaultLibFilePath(o),
				fileExists: ts.sys.fileExists,
				readFile: ts.sys.readFile,
				readDirectory: ts.sys.readDirectory,
				directoryExists: ts.sys.directoryExists,
			}));
			const errors = () => show(names.flatMap(f => service.getSemanticDiagnostics(f)));
			const before = errors();
			text += 'export const typed: string = 3;\n';
			version++;
			return `${before}; after an edit: ${errors()}`;
		},
		'builder without an old program': ({ names, options, host }) => all(builders.emit(names, options, host(ts.createIncrementalCompilerHost(options)))),
		'createIncrementalProgram': ({ names, options, host }) => {
			const builder = ts.createIncrementalProgram({ rootNames: names, options, host: host(ts.createIncrementalCompilerHost(options)) });
			return `${all(builder)}; its program: ${eachOf(builder.getProgram())}`;
		},
		'createIncrementalProgram, semantic builder': ({ names, options, host }) => all(ts.createIncrementalProgram({ rootNames: names, options, host: host(ts.createIncrementalCompilerHost(options)), createProgram: builders.semantic })),
		'readBuilderProgram, then a builder': ({ names, options, host }) => {
			const own = host(ts.createIncrementalCompilerHost(options));
			return all(builders.emit(names, options, own, ts.readBuilderProgram(options, own)));
		},
		'createIncrementalProgram, then createProgram': ({ names, options, host }) => {
			const first = all(ts.createIncrementalProgram({ rootNames: names, options, host: host(ts.createIncrementalCompilerHost(options)) }));
			return `${first}; then ${all(ts.createProgram(names, options, host(ts.createCompilerHost(options))))}`;
		},
		'createProgram, then createIncrementalProgram': ({ names, options, host }) => {
			const first = all(ts.createProgram(names, options, host(ts.createCompilerHost(options))));
			return `${first}; then ${all(ts.createIncrementalProgram({ rootNames: names, options, host: host(ts.createIncrementalCompilerHost(options)) }))}`;
		},
		'builder without an old program, then createIncrementalProgram, then the first again': ({ names, options, host }) => {
			const make = () => all(builders.emit(names, options, host(ts.createIncrementalCompilerHost(options))));
			const first = make(), second = all(ts.createIncrementalProgram({ rootNames: names, options, host: host(ts.createIncrementalCompilerHost(options)) }));
			return `${first}; then ${second}; then ${make()}`;
		},
		'createWatchProgram': ({ dir, host }) => {
			const watched = new Map(), errors = [];
			let due;
			const system = {
				...quiet,
				watchFile: (f, callback) => (watched.set(path.basename(f), () => callback(f, ts.FileWatcherEventKind.Changed, new Date())), { close() {} }),
				watchDirectory: () => ({ close() {} }),
				setTimeout: callback => due = callback,
				clearTimeout: () => due = undefined,
			};
			const watch = ts.createWatchProgram(ts.createWatchCompilerHost(path.join(dir, 'tsconfig.json'), {}, host(system), builders.emit, d => errors.push(d), () => {}));
			const before = show(errors.splice(0));
			fs.appendFileSync(path.join(dir, 'src/c.ts'), 'export const typed: string = 3;\n');
			watched.get('c.ts')();
			due();
			watch.close();
			return `${before}; after an edit: ${show(errors)}`;
		},
	};
	/** They have no host of their own. */
	const reported = text => [...text.matchAll(/(\w+\.ts)\(.*?error (TS\d+): (.*)/g)].map(([, file, code, message]) => `${file} ${code} ${sourceOf(message)}`).sort().join(', ') || 'no error';
	const COMMANDS = {
		'tsc -p': dir => reported(tsc('-p', dir).stdout),
		'tsc -b': dir => reported(tsc('-b', dir).stdout),
		'tsserver': dir => new Promise((resolve, reject) => {
			const server = spawn(process.execPath, [path.join(libDir, 'tsserver.js'), '--disableAutomaticTypingAcquisition'], { stdio: ['pipe', 'pipe', 'ignore'] });
			const files = ['a', 'c'].map(n => path.join(dir, `src/${n}.ts`)), answers = [];
			let rest = '';
			const deadline = setTimeout(() => server.kill(), 60_000);
			server.on('error', reject).on('exit', () => {
				clearTimeout(deadline);
				if (answers.length < files.length) return reject(new Error('tsserver did not answer'));
				resolve(answers.flatMap((body, i) => body.map(d => `${path.basename(files[i])} TS${d.code} ${sourceOf(d.text)}`)).sort().join(', ') || 'no error');
			});
			server.stdout.setEncoding('utf8').on('data', data => {
				const lines = (rest + data).split(/\r?\n/);
				rest = lines.pop();
				for (const line of lines) {
					const message = line.startsWith('{') && JSON.parse(line);
					if (message?.command === 'semanticDiagnosticsSync') answers.push(message.body);
				}
				if (answers.length === files.length) server.kill();
			});
			const requests = ['open', 'semanticDiagnosticsSync'].flatMap(command => files.map(file => ({ command, arguments: { file } })));
			server.stdin.write(requests.map((request, seq) => JSON.stringify({ seq, type: 'request', ...request }) + '\n').join(''));
		}),
	};

	const answers = {};
	const ask = async (name, run) => {
		try {
			answers[name] = await run();
		} catch (error) {
			answers[name] = `throws ${String(error).slice(0, 200)}`;
		}
	};
	for (const { options, edit } of PROJECTS) {
		for (const [way, run] of Object.entries(WAYS)) {
			for (const has of HOSTS) {
				await ask(`${options}, ${edit}, ${has}: ${way}`, () => {
					const dir = projectOf(options, edit), info = infoOf(dir);
					const { fileNames, options: parsed } = ts.getParsedCommandLineOfConfigFile(path.join(dir, 'tsconfig.json'), {}, quiet);
					const text = has === HOSTS[2] ? fs.readFileSync(info + '.host', 'utf8') : undefined;
					const host = has === HOSTS[0] ? h => h : h => {
						const { readFile } = h;
						return { ...h, readFile: (f, ...rest) => f.endsWith('.tsbuildinfo') ? text : readFile.call(h, f, ...rest) };
					};
					return run({ dir, info, names: fileNames, options: parsed, host });
				});
			}
		}
		for (const [way, run] of Object.entries(COMMANDS)) await ask(`${options}, ${edit}: ${way}`, () => run(projectOf(options, edit)));
	}
	console.log('ANSWERS ' + JSON.stringify(answers));
	process.exit(0);
}

if (!process.env.STOCK_TSSERVER_PATH) throw new Error('STOCK_TSSERVER_PATH is required');
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tnb-info-readers-'));
function answers(name, libDir) {
	const dir = path.join(root, name);
	fs.mkdirSync(dir);
	const { stdout, stderr } = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', libDir, dir], { encoding: 'utf8', maxBuffer: 1 << 28 });
	const line = stdout.split('\n').find(l => l.startsWith('ANSWERS '));
	if (!line) throw new Error(`${name} gave no answers:\n${stdout.slice(-1000)}${stderr.slice(-3000)}`);
	return JSON.parse(line.slice('ANSWERS '.length));
}
const stock = answers('stock', path.dirname(process.env.STOCK_TSSERVER_PATH));
const fork = answers('fork', path.join(path.dirname(fileURLToPath(import.meta.url)), '../lib'));
fs.rmSync(root, { recursive: true });

// The question is only one if stock answers it both ways.
for (const source of ['build info on disk', 'build info of the host', 'checked']) {
	if (!Object.values(stock).some(a => a.includes(source))) throw new Error(`no answer of TypeScript 6 is "${source}"`);
}
let failed = 0;
for (const [name, want] of Object.entries(stock)) {
	if (fork[name] === want) continue;
	failed++;
	console.log(`FAIL ${name}\n  TypeScript 6: ${want}\n  this package: ${fork[name]}`);
}
console.log(failed ? `FAIL: ${failed} of ${Object.keys(stock).length} answers` : `PASS: ${Object.keys(stock).length} answers are those of TypeScript 6`);
process.exit(failed ? 1 : 0);
