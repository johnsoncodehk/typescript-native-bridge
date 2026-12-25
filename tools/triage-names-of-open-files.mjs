#!/usr/bin/env node
/**
 * An editor opens a file by one of its names, and TypeScript 7 finds it by another.
 *
 * Where the file system does not tell upper case from lower, each spelling is the same file. An editor on Windows says
 * `c:/repo/pkg/src/y.ts`, the disk says `C:/repo/pkg/src/y.ts`, and an import that goes through a link of the workspace gets the
 * disk's. With both in one program TypeScript 7 got two texts for one file after a save, and every request failed from there on:
 * "duplicate request filesystem file path".
 *
 * The name through a link (`node_modules/pkg/src/y.ts`) is another file, as in stock: a file that imports the package has the one
 * that the link leads to. With an edit in the tab that is not saved, it got the tab's text, and a rename was refused.
 *
 * Each case drives tsserver as an editor does: open, type, save, type again, a checkout, a package that comes, a tab that is
 * closed without a save and opened again, and a file that gets another case. After each step the errors and the rename have to be stock's.
 *
 * The tools make programs of the same names, and not all of them absolute: `createProgram(['src/main.ts'])` had no file on Windows.
 * There a file that came to a referenced project was no file of it when its config was `C:/repo/a/tsconfig.json`, since an event
 * says `c:`. The program then took the source and not the output, had other errors, and wrote the output itself.
 *
 * Linux has two spellings for a folder here by a link beside it (`disk` for `Disk`), and tsserver is told that the
 * system does not tell the cases apart. Windows has them anyway, and nightly runs this there (test-bridge-win32).
 *
 * STOCK_TSSERVER_PATH: tsserver.js of stock 6.0.3.
 * Usage: node tools/triage-names-of-open-files.mjs [part of a case's name]
 */
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '..');
const stock = process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js';
const engines = { stock: path.dirname(stock), tnb: path.join(repoRoot, 'lib') };
const isWindows = process.platform === 'win32';
const slash = (f) => f.replaceAll('\\', '/');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const config = (options = {}, more = { include: ['src'] }) => JSON.stringify({
	compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler', target: 'es2020', lib: ['es2020'], types: ['*'], noEmit: true, ...options },
	...more,
});
const y = 'export const v = 1 as number;\n';
const main = (from) => `import { v } from "${from}";\nexport const r: number = v;\n`;
const linked = {
	'linked/src/y.ts': y, 'linked/tsconfig.json': config(), 'linked/package.json': '{"name":"linked","version":"1.0.0","types":"src/y.ts"}',
	'package.json': '{"dependencies":{"linked":"*"}}', 'src/main.ts': main('linked'), 'tsconfig.json': config(),
};
const LAYOUTS = {
	'one project': { files: { 'tsconfig.json': config(), 'src/y.ts': y, 'src/main.ts': main('./y') }, tab: 'src/y.ts' },
	'a referenced project': {
		files: {
			'a/tsconfig.json': config({ composite: true, noEmit: false, outDir: 'out' }), 'a/src/y.ts': y,
			'src/main.ts': main('../a/src/y'), 'tsconfig.json': config({}, { include: ['src'], references: [{ path: './a' }] }),
		},
		tab: 'a/src/y.ts',
	},
	'a referenced project that is built': {
		files: {
			'a/tsconfig.json': config({ composite: true, noEmit: false, rootDir: 'src', outDir: 'out' }), 'a/src/y.ts': y, 'a/out/y.d.ts': 'export declare const v: number;\n', 'a/out/more.d.ts': 'export declare const more: string;\n',
			'src/main.ts': main('../a/src/y'), 'tsconfig.json': config({ disableSourceOfProjectReferenceRedirect: true }, { include: ['src'], references: [{ path: './a' }] }),
		},
		tab: 'a/src/y.ts',
		// The output has another type.
		comes: { 'a/src/more.ts': 'export const more = 1;\n' },
	},
	'a file of two projects': {
		files: {
			'shared/y.ts': y, 'src/main.ts': main('../shared/y'), 'tsconfig.json': config(),
			'b/tsconfig.json': config(), 'b/src/o.ts': main('../../shared/y'),
		},
		tab: 'shared/y.ts',
		also: 'b/src/o.ts',
	},
	'a package of the workspace': { files: linked, link: 'linked', tab: 'linked/src/y.ts' },
	'a package of the workspace by its link': { files: linked, link: 'linked', tab: 'node_modules/linked/src/y.ts' },
};
/** `names`: how the editor spells the folder. `watch`: who watches, the editor or tsserver itself. */
const CASES = Object.keys(LAYOUTS).flatMap((layout) => ['other', 'same'].flatMap((names) => ['editor', 'tsserver'].map((watch) => ({ layout, names, watch }))));

const root = fs.realpathSync.native(os.tmpdir());
const base = path.join(root, `names-of-open-files-${process.pid}`);
let folders = 0;

/** What an editor gets after each step. */
async function run(lib, { layout, names, watch }) {
	const { files, link, tab, also, comes } = LAYOUTS[layout];
	const folder = path.join(base, String(++folders)), disk = path.join(folder, 'Disk', 'repo');
	const onDisk = (f) => path.join(disk, f);
	const spelled = names === 'same' ? disk : isWindows ? disk[0].toLowerCase() + disk.slice(1) : path.join(folder, 'disk', 'repo');
	const name = (f) => slash(path.join(spelled, f));
	const create = (f, text) => {
		fs.mkdirSync(path.dirname(onDisk(f)), { recursive: true });
		fs.writeFileSync(onDisk(f), text);
	};
	for (const f in files) create(f, files[f]);
	create('node_modules/@types/one/index.d.ts', 'declare const one: number;\n');
	if (link) fs.symlinkSync(onDisk(link), onDisk(`node_modules/${link}`), 'junction');
	if (!isWindows) fs.symlinkSync('Disk', path.join(folder, 'disk'));

	const launch = `const ts = require(${JSON.stringify(path.join(lib, 'typescript.js'))}); ts.sys.useCaseSensitiveFileNames = false; require(${JSON.stringify(path.join(lib, 'tsserver.js'))});`;
	const server = spawn(process.execPath, ['-e', launch, '--', '--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents', ...watch === 'editor' ? ['--canUseWatchEvents'] : []], { cwd: disk, stdio: ['pipe', 'pipe', 'ignore'] });
	const answers = new Map(), watchers = new Map(), texts = {}, steps = [];
	let rest = '', seq = 0;
	server.on('close', () => answers.forEach((answer) => answer({ message: 'tsserver has ended' })));
	server.stdout.setEncoding('utf8').on('data', (data) => {
		const lines = (rest + data).split('\n');
		rest = lines.pop();
		for (const line of lines) {
			if (line[0] !== '{') continue;
			const m = JSON.parse(line);
			if (m.type === 'response') answers.get(m.request_seq)?.(m);
			else if (/^create(File|Directory)Watcher$/.test(m.event)) watchers.set(m.body.id, m.body);
			else if (m.event === 'closeFileWatcher') watchers.delete(m.body.id);
		}
	});
	const request = (command, args) => new Promise((resolve) => {
		answers.set(++seq, resolve);
		server.stdin.write(JSON.stringify({ seq, type: 'request', command, arguments: args }) + '\n');
		setTimeout(() => resolve({ message: 'no answer' }), 40_000).unref();
	});
	const open = (f) => request('updateOpen', { openFiles: [{ file: name(f), fileContent: texts[f] = fs.readFileSync(onDisk(f), 'utf8'), projectRootPath: slash(spelled) }] });
	const type = (f, newText) => {
		const at = { line: texts[f].split('\n').length, offset: 1 };
		texts[f] += newText;
		return request('updateOpen', { changedFiles: [{ fileName: name(f), textChanges: [{ start: at, end: at, newText }] }] });
	};
	/** The disk has changed: the watchers of the editor tell it, or those of tsserver get the time. No watcher of a folder sees through a link. */
	const tell = async (kind, ...files) => {
		const changed = files.map((f) => f.replace('node_modules/linked/', 'linked/'));
		const events = [];
		if (watch === 'editor') {
			for (const { id, path: watched, recursive } of watchers.values()) {
				const at = slash(watched).replace(/\/$/, '').toLowerCase(), event = { id, created: [], deleted: [], updated: [] };
				for (const f of new Set([...changed, ...files].map(name))) {
					const below = f.toLowerCase().startsWith(at + '/') && recursive !== undefined && changed.map(name).includes(f);
					if (f.toLowerCase() === at || below && (recursive || !f.slice(at.length + 1).includes('/'))) event[kind].push(f);
				}
				if (event[kind].length) events.push(event);
			}
			if (events.length) request('watchChange', events);
		}
		await sleep(watch === 'editor' ? 400 : 2600);
	};
	const save = async (f, text = texts[f]) => {
		fs.writeFileSync(onDisk(f), text);
		await tell('updated', f);
	};
	const answerOf = ({ success, message, body }) => {
		if (!success) return message.split('\n')[0];
		return body.locs ? body.locs.map(({ file, locs }) => `${path.posix.relative(slash(disk).toLowerCase(), slash(file).toLowerCase()).replace(/^.*\/disk\/repo\//, '')} ${locs.length}`).sort() : body.map(({ code }) => code);
	};
	const look = async (step) => {
		const answered = { step };
		for (const f of ['src/main.ts', tab, ...also ? [also] : []]) answered[`errors of ${f}`] = answerOf(await request('semanticDiagnosticsSync', { file: name(f) }));
		answered.rename = answerOf(await request('rename', { file: name('src/main.ts'), line: 1, offset: 10 }));
		steps.push(JSON.stringify(answered));
	};

	try {
		await open('src/main.ts');
		if (also) await open(also);
		await look('open');
		await open(tab);
		await look('the tab is open');
		await type(tab, '// 1\n');
		await look('typed');
		await save(tab);
		await look('saved');
		await type(tab, '// 2\n');
		await look('typed after that');
		await save(tab, y + '// from a checkout\n');
		await look('changed by a checkout');
		await type(tab, '// 3\n');
		await look('typed after the checkout');
		create('node_modules/@types/two/index.d.ts', 'declare const two: number;\n');
		await tell('created', 'node_modules/@types/two', 'node_modules/@types/two/index.d.ts');
		await type(tab, 'export const w: number = two;\n');
		await look('a package has come');
		if (comes) {
			await type('src/main.ts', 'import { more } from "../a/src/more";\nexport const s: string = more;\n');
			await look('the import of a file that is not there');
			for (const f in comes) create(f, comes[f]);
			await tell('created', ...Object.keys(comes));
			await look('a file has come to the referenced project');
		}
		await request('updateOpen', { closedFiles: [name(tab)] });
		await look('closed without a save');
		await open(tab);
		await look('open again');
		const other = tab.replace('y.ts', 'Y.ts');
		fs.renameSync(onDisk(tab), onDisk(other));
		if (!isWindows) fs.symlinkSync('Y.ts', onDisk(tab));
		await tell('created', other);
		await type(tab, 'export const wrong: string = v;\n');
		await look('the file has another case');
	}
	finally {
		server.kill('SIGKILL');
	}
	return steps;
}

/** What a tool gets that makes programs with the API. `config` has the spelling of the disk, and the root files have the other one. */
function programs() {
	const [lib, disk, spelled] = process.argv.slice(-3);
	const fs = require('fs'), ts = require(lib + '/typescript.js');
	ts.sys.useCaseSensitiveFileNames = false;
	const configFilePath = disk + '/tsconfig.json', { config } = ts.readConfigFile(configFilePath, ts.sys.readFile);
	const { options, projectReferences } = ts.parseJsonConfigFileContent(config, ts.sys, disk, undefined, configFilePath);
	const answerOf = program => ({
		errors: ts.getPreEmitDiagnostics(program).map(({ code }) => code),
		files: program.getSourceFiles().map(({ fileName }) => fileName.replace(/^.*\/repo\//i, '')).filter(f => !/node_modules|(^|\/)lib\./.test(f)),
	});
	const more = disk + '/a/src/more.ts', main = spelled + '/src/main.ts';
	const steps = {
		'createProgram'(look) {
			let program;
			const make = () => look(answerOf(program = ts.createProgram({ rootNames: [main], options, projectReferences, host: ts.createCompilerHost(options), oldProgram: program })));
			make();
			fs.writeFileSync(more, 'export const more = 1;\n');
			make();
		},
		'a language service'(look) {
			let version = 1;
			const service = ts.createLanguageService({
				getCompilationSettings: () => options, getProjectReferences: () => projectReferences, getScriptFileNames: () => [main], getScriptVersion: () => String(version),
				getScriptSnapshot: f => fs.existsSync(f) ? ts.ScriptSnapshot.fromString(fs.readFileSync(f, 'utf8')) : undefined,
				getCurrentDirectory: () => disk, getDefaultLibFileName: ts.getDefaultLibFilePath, fileExists: ts.sys.fileExists, readFile: ts.sys.readFile, realpath: ts.sys.realpath,
				directoryExists: ts.sys.directoryExists, getDirectories: ts.sys.getDirectories, readDirectory: ts.sys.readDirectory, useCaseSensitiveFileNames: () => false,
			});
			look(answerOf(service.getProgram()));
			fs.writeFileSync(more, 'export const more = 1;\n');
			version++;
			look(answerOf(service.getProgram()));
		},
		'a relative root file'(look) {
			look(answerOf(ts.createProgram(['src/main.ts'], options)));
		},
	};
	for (const name in steps) {
		fs.rmSync(more, { force: true });
		const answers = [];
		try {
			steps[name](answer => answers.push(answer));
		}
		catch (e) {
			answers.push(String(e.message).split('\n')[0]);
		}
		console.log(JSON.stringify({ name, answers }));
	}
}
function runPrograms(lib) {
	const disk = path.join(base, String(++folders), 'Disk', 'repo'), spelled = isWindows ? disk[0].toLowerCase() + disk.slice(1) : disk.replace(/Disk\/repo$/, 'disk/repo');
	const { files } = LAYOUTS['a referenced project that is built'];
	for (const f in files) {
		fs.mkdirSync(path.dirname(path.join(disk, f)), { recursive: true });
		fs.writeFileSync(path.join(disk, f), files[f]);
	}
	fs.appendFileSync(path.join(disk, 'src/main.ts'), 'import { more } from "../a/src/more";\nexport const s: string = more;\n');
	if (!isWindows) fs.symlinkSync('Disk', path.join(disk, '../../disk'));
	return spawnSync(process.execPath, ['-e', `(${programs})()`, '--', lib, slash(disk), slash(spelled)], { cwd: disk, encoding: 'utf8' }).stdout.split('\n').filter((line) => line.startsWith('{"name"')).map((line) => JSON.parse(line));
}

const wanted = process.argv[2] ?? '';
const todo = CASES.map((c) => ({ ...c, title: `${c.layout}, ${c.names === 'other' ? 'another spelling than the disk' : 'the spelling of the disk'}, watched by ${c.watch}` })).filter(({ title }) => title.includes(wanted));
let failed = 0;
fs.mkdirSync(base);
try {
	const [expected, got] = [engines.stock, engines.tnb].map(runPrograms);
	for (const [i, { name, answers }] of expected.entries()) {
		if (!`programs: ${name}`.includes(wanted)) continue;
		const isSame = answers.length > 0 && JSON.stringify(answers) === JSON.stringify(got[i]?.answers);
		if (!isSame) failed++;
		console.log(`${isSame ? 'ok  ' : 'FAIL'} programs: ${name}${isSame ? '' : `\n  stock ${JSON.stringify(answers)}\n  tnb   ${JSON.stringify(got[i]?.answers)}`}`);
	}
	// tsserver waits most of the time.
	const next = async () => {
		for (let c; c = todo.shift();) {
			const [expected, got] = await Promise.all([run(engines.stock, c), run(engines.tnb, c)]);
			const wrong = expected.map((step, i) => step === got[i] ? undefined : `  stock ${step}\n  tnb   ${got[i]}`).filter(Boolean);
			if (wrong.length) failed++;
			console.log(`${wrong.length ? 'FAIL' : 'ok  '} ${c.title}${wrong.length ? `\n${wrong.join('\n')}` : ''}`);
		}
	};
	await Promise.all([next(), next(), next(), next()]);
}
finally {
	fs.rmSync(base, { recursive: true, force: true, maxRetries: 10 });
}
console.log(failed ? `FAIL: ${failed} cases` : 'PASS');
process.exit(failed ? 1 : 0);
