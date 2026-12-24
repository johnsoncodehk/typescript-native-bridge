#!/usr/bin/env node
/**
 * A project that is closed and opened again is a new project: it has what is on
 * disk now, whatever happened in between. tsserver closes a project when the
 * last of its files is closed and a file of another one is opened; from then on
 * nobody watches its files. A language service lets go of its project with
 * `dispose` or `cleanupSemanticCache` ("Reload Project" in an editor).
 *
 * Every answer is compared with stock 6.0.3's, through the protocol of tsserver
 * and the API only. A row of `cases` is a session: a project is opened and
 * asked, it is closed, `change` happens on disk, and it is opened and asked
 * again, all while another project is open. `editor`: the editor watches the
 * files (VS Code), and tells tsserver of those that tsserver asked it to watch;
 * otherwise tsserver watches them itself.
 *
 * Usage: node tools/triage-closed-project.mjs [text in the name of a case]
 *   STOCK_TSSERVER_PATH: tsserver.js of a stock 6.0.3 (default: npm pack)
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { execFileSync, execSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const isChild = process.argv[2] === '--child';
const filter = isChild ? '' : process.argv[2] ?? '';

const options = { strict: true, noEmit: true, types: [], lib: ['es2020'], module: 'esnext', moduleResolution: 'bundler' };
const config = (more, compilerOptions) => JSON.stringify({ compilerOptions: { ...options, ...compilerOptions }, include: ['src'], ...more });
/** An error where the `v` of a module is no number, and a place to ask for its type. */
const main = (...from) => from.map((f, i) => `import { v as v${i} } from "${f}";\nexport const n${i}: number = v${i}, t${i} = v${i};\n`).join('');
const v = type => `export declare const v: ${type};\n`;
const value = text => `export const v = ${text};\n`;
const pkg = (name, more) => JSON.stringify({ name, version: '1.0.0', types: 'i.d.ts', ...more });

/** `files`: beside a tsconfig.json that includes src/; `change`: files to write (null: delete), or a function; `complete`: also ask for this completion at the end of src/main.ts; `shared`: the project that is open has the changed files too. */
const cases = {
	'another text, inside and outside of `include`': {
		files: { 'app/tsconfig.json': config(), 'app/src/main.ts': main('./near', '../../shared/far'), 'app/src/near.ts': value('1'), 'shared/far.ts': value('1') },
		change: { 'app/src/near.ts': value('""'), 'shared/far.ts': value('""') },
	},
	'the opened file itself': {
		files: { 'app/tsconfig.json': config(), 'app/src/main.ts': main('./near'), 'app/src/near.ts': value('1') },
		change: { 'app/src/main.ts': 'export const other: number = "";\n' },
	},
	'other types of a package': {
		files: { 'app/tsconfig.json': config(), 'app/src/main.ts': main('dep'), 'app/node_modules/dep/package.json': pkg('dep'), 'app/node_modules/dep/i.d.ts': v('number') },
		change: { 'app/node_modules/dep/i.d.ts': v('string') },
	},
	'a package.json that names other types': {
		files: { 'app/tsconfig.json': config(), 'app/src/main.ts': main('dep'), 'app/node_modules/dep/package.json': pkg('dep'), 'app/node_modules/dep/i.d.ts': v('number'), 'app/node_modules/dep/two.d.ts': v('string') },
		change: { 'app/node_modules/dep/package.json': pkg('dep', { types: 'two.d.ts' }) },
	},
	'a file and a package are deleted': {
		files: { 'app/tsconfig.json': config(), 'app/src/main.ts': main('./near', 'dep'), 'app/src/near.ts': value('1'), 'app/node_modules/dep/package.json': pkg('dep'), 'app/node_modules/dep/i.d.ts': v('number') },
		change: { 'app/src/near.ts': null, 'app/node_modules/dep': null },
	},
	'a missing file and a missing package arrive': {
		files: { 'app/tsconfig.json': config(), 'app/src/main.ts': main('./near', 'dep', './near2') },
		change: { 'app/src/near.ts': value('1'), 'app/src/near2.ts': value('""'), 'app/node_modules/dep/package.json': pkg('dep'), 'app/node_modules/dep/i.d.ts': v('number') },
	},
	'a .ts file beside the .d.ts that an import found': {
		files: { 'app/tsconfig.json': config(), 'app/src/main.ts': main('./near'), 'app/src/near.d.ts': v('number') },
		change: { 'app/src/near.ts': value('""') },
	},
	'a link to another version of a package': {
		files: { 'app/tsconfig.json': config(), 'app/src/main.ts': main('dep'), 'store/1/package.json': pkg('dep'), 'store/1/i.d.ts': v('number'), 'store/2/package.json': pkg('dep'), 'store/2/i.d.ts': v('string') },
		links: { 'app/node_modules/dep': 'store/1' },
		change: at => link(at('app/node_modules/dep'), at('store/2')),
	},
	'the source of a referenced project': {
		files: { 'app/tsconfig.json': config({ references: [{ path: '../lib' }] }), 'app/src/main.ts': main('../../lib/src/lib'), 'lib/tsconfig.json': config({}, { composite: true, noEmit: false, outDir: 'out' }), 'lib/src/lib.ts': value('1') },
		change: { 'lib/src/lib.ts': value('""') },
	},
	'the tsconfig and the one that it extends': {
		files: { 'base.json': '{ "compilerOptions": { "noImplicitAny": true } }', 'app/tsconfig.json': config({ extends: '../base.json' }, { strict: false }), 'app/src/main.ts': 'export function f(p) { return p; }\nexport const s: string = null;\n' },
		change: { 'base.json': '{ "compilerOptions": { "noImplicitAny": false } }', 'app/tsconfig.json': config({ extends: '../base.json' }, { strict: false, strictNullChecks: true }) },
	},
	'a package exports more': {
		files: { 'app/tsconfig.json': config(), 'app/package.json': '{ "name": "app", "dependencies": { "dep": "1" } }', 'app/src/main.ts': `${main('dep')}addedL`, 'app/node_modules/dep/package.json': pkg('dep'), 'app/node_modules/dep/i.d.ts': v('number') },
		change: { 'app/node_modules/dep/i.d.ts': `${v('number')}export declare const addedLater: number;\n` },
		complete: 'addedLater',
	},
	'a file that an open project has too': {
		files: { 'app/tsconfig.json': config(), 'app/src/main.ts': main('../../other/src/both') },
		change: { 'other/src/both.ts': value('""') },
		shared: true,
	},
	'a package that an open project has too': {
		files: { 'app/tsconfig.json': config(), 'app/src/main.ts': main('dep', 'gone'), 'other/src/o.ts': main('./both', 'dep', 'gone'), ...Object.fromEntries(['dep', 'gone'].flatMap(name => [[`node_modules/${name}/package.json`, pkg(name)], [`node_modules/${name}/i.d.ts`, v('number')]])), 'node_modules/dep/two.d.ts': v('string') },
		change: { 'node_modules/dep/package.json': pkg('dep', { types: 'two.d.ts' }), 'node_modules/gone': null },
		shared: true,
	},
};
/** The project that is open all the time. */
const other = { 'other/tsconfig.json': config(), 'other/src/o.ts': main('./both'), 'other/src/both.ts': value('1') };

function write(root, files) {
	for (const [name, text] of Object.entries(files)) {
		const file = path.join(root, name);
		if (text === null) fs.rmSync(file, { recursive: true });
		else {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, text);
		}
	}
}
function link(file, target) {
	fs.rmSync(file, { force: true });
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.symlinkSync(target, file, 'junction');
}
/** Every file below, and what is in it. */
function contents(dir, found = new Map()) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const file = path.join(dir, entry.name);
		if (entry.isDirectory()) contents(file, found);
		else found.set(file, entry.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file, 'utf8'));
	}
	return found;
}
const temporary = () => fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'closed-project-'));

function start(tsserverPath, cwd, editor) {
	const proc = spawn(process.execPath, [tsserverPath, '--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents', ...editor ? ['--canUseWatchEvents'] : []], { cwd, stdio: ['pipe', 'pipe', 'inherit'] });
	const waiting = new Map(), watchers = new Map();
	let seq = 0, buffer = '';
	proc.stdout.setEncoding('utf8').on('data', data => {
		const lines = (buffer += data).split('\n');
		buffer = lines.pop();
		for (const line of lines) {
			if (!line.startsWith('{')) continue;
			const m = JSON.parse(line);
			if (m.type === 'response') waiting.get(m.request_seq)?.(m);
			else if (m.event === 'createFileWatcher' || m.event === 'createDirectoryWatcher') watchers.set(m.body.id, m.body);
			else if (m.event === 'closeFileWatcher') watchers.delete(m.body.id);
		}
	});
	proc.on('exit', () => waiting.forEach(answer => answer({ success: false, message: 'tsserver ended' })));
	const send = (command, args) => proc.stdin.write(`${JSON.stringify({ seq: ++seq, type: 'request', command, arguments: args })}\n`);
	return {
		send,
		request: (command, args) => new Promise(resolve => {
			send(command, args);
			waiting.set(seq, resolve);
		}),
		/** What VS Code sends after a change on disk. */
		tell(before, after) {
			const events = [...watchers.values()].map(({ id, path: watched, recursive }) => {
				const hit = files => files.filter(f => f === watched || recursive !== undefined && f.startsWith(watched.replace(/\/?$/, '/')));
				return {
					id,
					created: hit([...after.keys()].filter(f => !before.has(f))),
					deleted: hit([...before.keys()].filter(f => !after.has(f))),
					updated: hit([...after.keys()].filter(f => before.has(f) && before.get(f) !== after.get(f))),
				};
			}).filter(e => e.created.length + e.deleted.length + e.updated.length);
			if (events.length) send('watchChange', events);
		},
		end: () => proc.kill(),
	};
}

async function runCase(tsserverPath, editor, { files, links = {}, change, complete, shared }) {
	const root = temporary();
	const at = file => path.join(root, file);
	const [file, open] = ['app/src/main.ts', 'other/src/o.ts'].map(at);
	let server;
	try {
		write(root, { ...other, ...files });
		for (const [from, to] of Object.entries(links)) link(at(from), at(to));
		server = start(tsserverPath, root, editor);
		server.send('configure', { preferences: { includeCompletionsForModuleExports: true, includeCompletionsWithInsertText: true } });
		const ask = async file => {
			const diagnostics = await server.request('semanticDiagnosticsSync', { file });
			const lines = fs.readFileSync(file, 'utf8').split('\n');
			const hovers = [];
			for (let line = 1; line <= lines.length; line++) {
				const offset = lines[line - 1].search(/ t\d = /) + 2;
				if (offset > 1) hovers.push((await server.request('quickinfo', { file, line, offset })).body?.displayString);
			}
			const completions = complete && await server.request('completionInfo', { file, line: lines.length, offset: lines.at(-1).length + 1 });
			return {
				diagnostics: diagnostics.success ? diagnostics.body.map(d => `${d.code} ${d.start.line}:${d.start.offset}`) : diagnostics.message.split('\n').slice(0, 2),
				hovers,
				...completions && { completed: !!completions.body?.entries.some(e => e.name === complete) },
			};
		};
		server.send('open', { file });
		const first = await ask(file);
		server.send('close', { file });
		server.send('open', { file: open });
		await ask(open);
		const before = contents(root);
		if (typeof change === 'function') change(at);
		else write(root, change);
		if (editor) server.tell(before, contents(root));
		// Only the watcher of a file that the open project has can tell. For the other changes there is nothing to wait for.
		else if (shared) for (let i = 0; i < 100 && !(await ask(open)).diagnostics.length; i++) await new Promise(resolve => setTimeout(resolve, 100));
		server.send('open', { file });
		return { first, again: await ask(file), open: await ask(open) };
	}
	finally {
		server?.end();
		fs.rmSync(root, { recursive: true, force: true });
	}
}

/** Runs `session` with a tsserver over `files`; `ask` gives the codes of a file's errors. */
async function withFiles(tsserverPath, files, session) {
	const root = temporary();
	const server = start(tsserverPath, root, /*editor*/ true);
	try {
		write(root, files);
		const at = file => path.join(root, file);
		return await session({
			root,
			open: (file, fileContent) => server.send('open', { file: at(file), fileContent }),
			close: file => server.send('close', { file: at(file) }),
			ask: async file => {
				const { success, body, message } = await server.request('semanticDiagnosticsSync', { file: at(file) });
				return success ? body.map(d => d.code) : message.split('\n').slice(0, 2);
			},
			send: server.send,
			/** Change files, and tell. */
			write: files => {
				const before = contents(root);
				write(root, files);
				server.tell(before, contents(root));
			},
		});
	}
	finally {
		server.end();
		fs.rmSync(root, { recursive: true, force: true });
	}
}

/** What does not fit in a row of `cases`. */
const sessions = {
	/** Nobody tells tsserver of the change (a network drive). The project is reloaded, not closed. */
	'reload of a project that heard of no change': tsserverPath =>
		withFiles(tsserverPath, { 'tsconfig.json': config(), 'src/main.ts': main('./near', 'dep'), 'src/near.ts': value('1'), 'node_modules/dep/package.json': pkg('dep'), 'node_modules/dep/i.d.ts': v('number') }, async ({ root, open, ask, send }) => {
			open('src/main.ts');
			const first = await ask('src/main.ts');
			write(root, { 'src/near.ts': value('""'), 'node_modules/dep/i.d.ts': v('string') });
			send('reloadProjects');
			return { first, reloaded: await ask('src/main.ts') };
		}),
	/** A closed project does not keep the unsaved text of a file, and a project that has the same file does. */
	'unsaved text of a file that two projects have': tsserverPath =>
		withFiles(tsserverPath, { 'a/tsconfig.json': config(), 'a/src/a.ts': main('../../both/b'), 'c/tsconfig.json': config(), 'c/src/c.ts': main('../../both/b'), 'both/b.ts': value('1') }, async ({ open, close, ask }) => {
			const answers = {};
			open('a/src/a.ts');
			open('both/b.ts', value('""'));
			answers['a, unsaved'] = await ask('a/src/a.ts');
			close('a/src/a.ts');
			open('c/src/c.ts');
			answers['c, a is closed'] = await ask('c/src/c.ts');
			open('a/src/a.ts');
			answers['a again, still unsaved'] = await ask('a/src/a.ts');
			close('a/src/a.ts');
			close('both/b.ts');
			answers['c, not saved'] = await ask('c/src/c.ts');
			open('a/src/a.ts');
			answers['a again, not saved'] = await ask('a/src/a.ts');
			return answers;
		}),
	/** `both/s.ts` is in no `include`. While it is open it keeps the project that it was opened in, and hears of its changes. Then that project goes: of the last change nobody tells. */
	'an open file that keeps a project': tsserverPath =>
		withFiles(tsserverPath, { 'a/tsconfig.json': config(), 'a/src/a.ts': main('../../both/s', 'dep'), 'a/node_modules/dep/package.json': pkg('dep'), 'a/node_modules/dep/i.d.ts': v('number'), 'a/src/near.ts': value('1'), 'c/tsconfig.json': config(), 'c/src/c.ts': main('../../both/s'), 'c/src/c2.ts': value('1'), 'both/s.ts': `${main('../a/src/near')}${value('1')}` }, async ({ root, open, close, ask, write: change }) => {
			const answers = {};
			open('a/src/a.ts');
			open('both/s.ts');
			answers.first = [await ask('a/src/a.ts'), await ask('both/s.ts')];
			close('a/src/a.ts');
			open('c/src/c.ts');
			answers['only s.ts of a'] = [await ask('c/src/c.ts'), await ask('both/s.ts')];
			change({ 'a/src/near.ts': value('""') });
			answers['a file of a changed'] = [await ask('c/src/c.ts'), await ask('both/s.ts')];
			close('both/s.ts');
			open('c/src/c2.ts');
			await ask('c/src/c2.ts');
			write(root, { 'a/node_modules/dep/i.d.ts': v('string') });
			open('a/src/a.ts');
			answers['a again'] = await ask('a/src/a.ts');
			return answers;
		}),
	'language services of one process': async tsserverPath =>
		JSON.parse(execFileSync(process.execPath, [import.meta.filename, '--child', path.join(path.dirname(tsserverPath), 'typescript.js')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 120_000 }).split('\n').pop()),
};

/**
 * Two projects with one file, `both/x.vue`, whose text only the host has, as in
 * Volar. That text goes when the last service that gives it does.
 */
function services(typescriptPath) {
	const ts = createRequire(import.meta.url)(typescriptPath);
	const root = temporary().replaceAll('\\', '/');
	try {
		write(root, {
			'a/tsconfig.json': config({ include: ['src', '../both'] }), 'a/src/a.ts': main('../../both/x.vue', 'dep', './near'), 'a/src/near.ts': value('1'),
			'b/tsconfig.json': config({ include: ['src', '../both'] }), 'b/src/b.ts': main('../../both/x.vue', 'dep'),
			'both/x.vue': 'number', 'node_modules/dep/package.json': pkg('dep'), 'node_modules/dep/i.d.ts': v('number'),
		});
		const vue = `${root}/both/x.vue`;
		const service = name => {
			const parsed = ts.getParsedCommandLineOfConfigFile(`${root}/${name}/tsconfig.json`, { allowArbitraryExtensions: true }, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
			const text = f => f.endsWith('.vue') ? v(fs.readFileSync(f, 'utf8')) : fs.readFileSync(f, 'utf8');
			const host = {
				...ts.sys,
				useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
				getCurrentDirectory: () => `${root}/${name}`,
				getCompilationSettings: () => parsed.options,
				getDefaultLibFileName: ts.getDefaultLibFilePath,
				getScriptFileNames: () => [`${root}/${name}/src/${name}.ts`, vue].filter(f => fs.existsSync(f)),
				getScriptVersion: f => fs.existsSync(f) ? text(f) : '',
				getScriptSnapshot: f => fs.existsSync(f) ? ts.ScriptSnapshot.fromString(text(f)) : undefined,
				getScriptKind: f => f.endsWith('.vue') ? ts.ScriptKind.TS : ts.getScriptKindFromFileName(f),
				resolveModuleNameLiterals: (names, from, _redirect, o) => names.map(({ text }) => text.endsWith('.vue')
					? { resolvedModule: fs.existsSync(vue) ? { resolvedFileName: vue, extension: '.ts', isExternalLibraryImport: false } : undefined }
					: ts.resolveModuleName(text, from, o, ts.sys)),
			};
			return ts.createLanguageService(host);
		};
		const errors = diagnostics => diagnostics.map(d => `${d.code} ${d.start}`);
		const ask = (s, name) => errors(s.getSemanticDiagnostics(`${root}/${name}/src/${name}.ts`));
		const answers = {};
		const a1 = service('a'), b = service('b');
		answers.first = [ask(a1, 'a'), ask(b, 'b')];
		a1.dispose();
		answers['b, a is closed'] = ask(b, 'b');
		write(root, { 'both/x.vue': 'string', 'node_modules/dep/package.json': pkg('dep', { types: 'two.d.ts' }), 'node_modules/dep/two.d.ts': v('string'), 'a/src/near.ts': null });
		const a2 = service('a');
		answers['a again'] = ask(a2, 'a');
		a2.cleanupSemanticCache();
		write(root, { 'a/src/near.ts': value('""') });
		answers['a after cleanupSemanticCache'] = ask(a2, 'a');
		const a3 = service('a');
		answers['two services of a'] = [ask(a3, 'a'), ask(a2, 'a')];
		a2.dispose();
		answers['one of them is closed'] = ask(a3, 'a');
		const program = a3.getProgram();
		a3.dispose();
		answers['the program of a closed service'] = errors(program.getSemanticDiagnostics(program.getSourceFile(`${root}/a/src/a.ts`)));
		write(root, { 'node_modules/dep': null });
		const a4 = service('a');
		answers['a, a package that b has is deleted'] = ask(a4, 'a');
		b.cleanupSemanticCache();
		answers['b after cleanupSemanticCache'] = ask(b, 'b');
		a4.dispose();
		b.dispose();
		fs.rmSync(vue);
		answers['a, its .vue file is deleted'] = ask(service('a'), 'a');
		return answers;
	}
	finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

if (isChild) {
	process.stdout.write(`\n${JSON.stringify(services(process.argv[3]))}`, () => process.exit(0));
}
else {
	const stock = process.env.STOCK_TSSERVER_PATH ?? packStock(), tnb = path.join(import.meta.dirname, '../lib/tsserver.js');
	let failed = 0, compared = 0;
	const compare = (name, wanted, got) => {
		compared++;
		const same = JSON.stringify(wanted) === JSON.stringify(got);
		if (!same) failed++;
		console.log(`${same ? 'ok  ' : 'DIFF'} ${name}${same ? '' : `\n  stock ${JSON.stringify(wanted)}\n  tnb   ${JSON.stringify(got)}`}`);
	};
	for (const name in cases) for (const editor of [true, false]) {
		if (!name.includes(filter)) continue;
		const [wanted, got] = await Promise.all([stock, tnb].map(tsserverPath => runCase(tsserverPath, editor, cases[name])));
		if (JSON.stringify(wanted.first) === JSON.stringify(wanted.again)) throw new Error(`${name}: stock gives the same answer before and after`);
		compare(`${name} (${editor ? 'the editor watches' : 'tsserver watches'})`, wanted, got);
	}
	for (const name in sessions) if (name.includes(filter)) compare(name, ...await Promise.all([stock, tnb].map(sessions[name])));
	if (!compared) throw new Error(`no case is called "${filter}"`);
	console.log(`closed-project: ${failed ? `FAIL (${failed} of ${compared})` : `PASS (${compared})`}`);
	process.exit(failed ? 1 : 0);
}

function packStock() {
	const dir = path.join(os.tmpdir(), 'tnb-stock-6.0.3');
	const lib = path.join(dir, 'package/lib/tsserver.js');
	if (!fs.existsSync(lib)) {
		fs.mkdirSync(dir, { recursive: true });
		execSync('npm pack typescript@6.0.3 --silent', { cwd: dir, stdio: 'ignore' });
		execSync('tar -xzf typescript-6.0.3.tgz', { cwd: dir, stdio: 'ignore' });
	}
	return lib;
}
