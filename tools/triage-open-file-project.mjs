#!/usr/bin/env node
/**
 * Which project an open file is in, which files each project has, and the
 * errors that follow from both: sessions with several tsconfig.json, TNB
 * against stock 6.0.3 after every step.
 *
 * One table, one driver. A row is one session:
 *   why       what the row holds: what a user loses
 *   files     its files, besides `base`
 *   steps     open, unsaved (opened with a text, not on disk), edit, close,
 *             disk (written or deleted by another program) and ask (one request,
 *             its answer is compared too). Steps in brackets are one step: no
 *             file is asked between them
 *   saved     Ledger(ts7-unsaved-file-project): an open file is a file of its
 *             folder, on disk or not. Stock has no such rule, so it answers for
 *             the same session with the unsaved files on disk
 *   vue       stock is told of the extension (`configure`), which it needs to
 *             list .vue files; TNB takes it from the open file
 *
 * Every row runs twice, since tsserver's projects share one tsgo session and
 * what the first one asked takes along is missing for the next: the open files
 * are asked in the order of their names, and in the reverse order.
 *
 * Usage: STOCK_TSSERVER_PATH=... node tools/triage-open-file-project.mjs [text of the rows to run]
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const config = (include = ['src'], more = {}) => JSON.stringify({
	compilerOptions: { strict: true, types: [], module: 'esnext', moduleResolution: 'bundler', lib: ['es2020'], ...more.compilerOptions },
	include,
	references: more.references,
});
/** `inB` is a global of b alone; both declare `dup` and `Same`, which are errors in one project. */
const base = {
	'a/tsconfig.json': config(),
	'a/src/main.ts': 'export const n = 1;\ninB;\nuniq\n',
	'a/src/x.ts': 'export const v = 1;\nexport const uniqOne = 1;\n',
	'a/src/glob.d.ts': 'declare const dup: string;\ntype Same = string;\n',
	'b/tsconfig.json': config(),
	'b/src/main.ts': 'import { z } from "./z";\nexport const m: string = z;\ninB;\n',
	'b/src/z.ts': 'export const z = 1;\ndeclare global { var inB: number }\n',
	'b/src/glob.d.ts': 'declare const dup: string;\ntype Same = string;\n',
};
const A = 'a/src/main.ts', B = 'b/src/main.ts', Z = 'b/src/z.ts';

const open = file => ({ kind: 'open', file });
const unsaved = (file, text) => ({ kind: 'unsaved', file, text });
const close = file => ({ kind: 'close', file });
const edit = (file, change = text => text + '\n') => ({ kind: 'edit', file, change });
const prepend = (file, text) => edit(file, old => text + old);
const disk = (file, text) => ({ kind: 'disk', file, text });
const ask = (file, command, place, args = {}) => ({ kind: 'ask', file, command, place, args });
const times = (n, ...steps) => Array.from({ length: n }, () => steps).flat();
const autoImports = ask(A, 'completionInfo', 'uniq|', { includeExternalModuleExports: true, includeInsertTextCompletions: true });

const rows = {
	'the other project is typed in, then this one gets an import': {
		why: 'the files of b came into a, and errors of a went away for good',
		steps: [open(B), open(A), edit(B), edit(B), prepend(A, 'import { v } from "./x";\nv;\n'), edit(B), edit(A), open('a/src/glob.d.ts')],
	},
	'the other project is typed in, this one is asked for auto-imports': {
		why: 'the same, with no edit in a',
		steps: [open(A), open(B), ...times(4, [edit(B), autoImports]), edit(A)],
	},
	'the global file of the other project is typed in': {
		why: 'a declared `dup` twice',
		steps: [open('b/src/glob.d.ts'), open('a/src/glob.d.ts'), open(A), edit('b/src/glob.d.ts'), edit('b/src/glob.d.ts'), prepend(A, 'import { v } from "./x";\nv;\n'), edit('a/src/glob.d.ts')],
	},
	'a request names a project that does not have the file': {
		why: 'the request took the file into that project',
		steps: [open(A), open(B), edit(B), ask(B, 'quickinfo', 'm|:', { project: 'a/tsconfig.json' }), ask(B, 'semanticDiagnosticsSync', 'm|:', { project: 'a/tsconfig.json' }), prepend(A, 'import { v } from "./x";\nv;\n')],
	},
	'the first open file is not in `include`': {
		why: 'vite.config.ts got the options and the globals of the project, and stayed in it',
		files: { 'a/tool.config.ts': 'export default dup;\ndocument;\ndeclare global { var fromTool: 1 }\n' },
		steps: [open('a/tool.config.ts'), open(A), edit('a/tool.config.ts'), edit(A, text => text + 'fromTool;\n'), autoImports],
	},
	'the first open file is excluded, or stands behind another one of its name': {
		why: 'TypeScript takes x.ts for x.ts and x.tsx, and nothing that `exclude` names',
		files: {
			'a/tsconfig.json': JSON.stringify({ ...JSON.parse(config()), exclude: ['src/skip'] }),
			'a/src/x.tsx': 'dup;\ndocument;\n',
			'a/src/skip/s.ts': 'dup;\ndocument;\n',
		},
		steps: [open('a/src/skip/s.ts'), open('a/src/x.tsx'), open(A), edit('a/src/x.tsx'), edit(A)],
	},
	'`include` gets smaller while files are open': {
		why: 'an imported file went to a project of its own; one that nothing imports stayed, after "Could not find source file"',
		files: { 'a/src/imported.ts': 'export const i = dup;\n', 'a/src/alone.ts': 'export const o = dup;\n', 'a/src/main.ts': 'import "./imported";\n' },
		steps: [open('a/src/imported.ts'), open('a/src/alone.ts'), disk('a/tsconfig.json', config(['src/main.ts', 'src/glob.d.ts'])), edit('a/src/imported.ts'), edit('a/src/alone.ts'), disk('a/tsconfig.json', config()), edit('a/src/alone.ts')],
	},
	'`include` gets smaller, and the only open file is still imported': {
		why: 'the file lost the options and the globals of its project (no TS6133, a false TS2304), until it was opened again',
		files: { 'a/tsconfig.json': config(undefined, { compilerOptions: { noUnusedLocals: true } }), 'a/src/y.ts': 'export const v = dup;\nconst unused = 1;\n', 'a/src/main.ts': 'import { v } from "./y";\nexport const n: number = v;\n' },
		steps: [open('a/src/y.ts'), disk('a/tsconfig.json', config(['src/main.ts', 'src/glob.d.ts'], { compilerOptions: { noUnusedLocals: true } })), edit('a/src/y.ts', text => '\n' + text), open(A), edit('a/src/y.ts', text => text.replace('dup', '1'))],
	},
	'`include` gets smaller after an open file was edited': {
		why: 'the file stayed in the project, with its options and globals, also while it was typed in',
		files: { 'a/src/alone.ts': 'export const uniqAlone = dup;\n', 'a/src/also.ts': 'export const uniqAlso = dup;\n' },
		steps: [open(A), open('a/src/alone.ts'), open('a/src/also.ts'), edit('a/src/alone.ts'), disk('a/tsconfig.json', config(['src/main.ts', 'src/glob.d.ts'])), autoImports, edit('a/src/alone.ts'), edit('a/src/also.ts'), autoImports, edit(A), disk('a/tsconfig.json', config()), autoImports],
	},
	'only the other project still takes a file that was edited': {
		why: 'the project without the file offered its exports, once it was typed in',
		files: { 'a/src/shared.ts': 'export const uniqShared = 1;\n', 'b/tsconfig.json': config(['src', '../a/src/shared.ts']) },
		steps: [open(A), open(B), open('a/src/shared.ts'), edit('a/src/shared.ts'), disk('a/tsconfig.json', config(['src/main.ts', 'src/glob.d.ts'])), autoImports, edit('a/src/shared.ts'), autoImports, edit(A)],
	},
	'an import brings an open file of the other project, and goes away again': {
		why: 'the file stayed in the project without the import',
		steps: [open(B), open(Z), open(A), edit(Z, text => text.replace('= 1', '= "x"')), prepend(A, 'import { z } from "../../b/src/z";\nexport const q: number = z;\n'), edit(Z, text => text.replace('"x"', '2')), edit(A, text => text.replace(/^.*\n.*\n/, '')), edit(Z), edit(A)],
	},
	'an import brings an open file that no config takes, and goes away again': {
		why: 'the same, for a file without a project of its own',
		files: { 'a/lib/l.ts': 'export const l = 1;\ndup;\n' },
		steps: [open('a/lib/l.ts'), open(A), edit('a/lib/l.ts', text => text.replace('= 1', '= "x"')), prepend(A, 'import { l } from "../lib/l";\nexport const q: number = l;\n'), edit('a/lib/l.ts', text => text.replace('"x"', '2')), edit(A, text => text.replace(/^.*\n.*\n/, '')), edit('a/lib/l.ts')],
	},
	'a file that both projects list': {
		why: 'its edits reach both, whoever is asked first, and it leaves neither',
		files: {
			'a/tsconfig.json': config(['src', '../shared']), 'b/tsconfig.json': config(['src', '../shared']),
			'shared/s.ts': 'export const s = "s" as string;\n',
			'a/src/main.ts': 'import { s } from "../../shared/s";\nexport const t: string = s;\n', 'b/src/main.ts': 'import { s } from "../../shared/s";\nexport const t: string = s;\n',
		},
		steps: [open('shared/s.ts'), open(B), open(A), edit('shared/s.ts', () => 'export const s = 1 as number;\n'), prepend(A, 'import { v } from "./x";\nv;\n'), edit('shared/s.ts', () => 'export const s = "s" as string;\n'), close('shared/s.ts'), open('shared/s.ts'), edit('shared/s.ts', () => 'export const s = 1 as number;\n')],
	},
	'the last open file of a project is closed': {
		why: 'the project stayed while a file that it shares with another one was open: references and a rename in the shared file went into it',
		files: { 'c/tsconfig.json': config(), 'c/src/main.ts': 'dup;\n', 'shared/s.ts': 'export const s = 1;\n', 'a/src/main.ts': 'import { s } from "../../shared/s";\nexport const t: number = s;\n', 'b/src/main.ts': 'import { s } from "../../shared/s";\nexport const t: number = s;\n' },
		steps: [open(A), open(B), open('shared/s.ts'), ask('shared/s.ts', 'references', 's| ='), close(B), open('c/src/main.ts'), ask('shared/s.ts', 'references', 's| ='), ask('shared/s.ts', 'rename', 's| ='), open(B), edit('shared/s.ts', text => text.replace('= 1', '= "x"')), close(A), open('a/src/x.ts')],
	},
	'a file that both projects import': {
		why: 'the project that was opened later read it from the disk, so the text in the editor and its edits did not count there',
		files: { 'shared/s.ts': 'export const s = 1;\n', 'a/src/main.ts': 'import { s } from "../../shared/s";\nexport const t: number = s;\n', 'b/src/main.ts': 'import { s } from "../../shared/s";\nexport const t: number = s;\n' },
		steps: [open(B), open('shared/s.ts'), close('shared/s.ts'), open(A), open('shared/s.ts'), edit('shared/s.ts', () => 'export const r = 1;\n'), edit('shared/s.ts', () => 'export const s = "s";\n'), disk('shared/s.ts', 'export const other = 1;\n'), edit(A), edit(B)],
	},
	'a file that one project lists and the other one imports': {
		why: 'the other project had the new types and the old errors after an edit',
		files: { 'a/tsconfig.json': config(['src', '../shared']), 'shared/s.ts': 'export const s = 1;\n', 'a/src/main.ts': 'import { s } from "../../shared/s";\nexport const t: number = s;\n', 'b/src/main.ts': 'import { s } from "../../shared/s";\nexport const t: number = s;\n' },
		steps: [open(A), open(B), open('shared/s.ts'), edit('shared/s.ts', () => 'export const r = 1;\n'), edit('shared/s.ts', () => 'export const s = "s";\n'), close(A), edit('shared/s.ts', () => 'export const s = 1;\n')],
	},
	'a project inside of the folder of another one': {
		why: '`include` of the outer config takes the files of the inner one',
		files: { 'tsconfig.json': config(['**/*']), 'c.ts': 'inB;\n' },
		steps: [open(B), open('c.ts'), edit(B), edit('c.ts'), edit(B, text => text.replace('= z', '= "z"')), edit('c.ts')],
	},
	'a project that references another one': {
		why: 'the source of the referenced project is in both, its tsconfig.json decides',
		files: { 'a/tsconfig.json': config(undefined, { references: [{ path: '../b' }] }), 'b/tsconfig.json': config(undefined, { compilerOptions: { composite: true, outDir: 'out' } }), 'a/src/main.ts': 'import { z } from "../../b/src/z";\nexport const q: number = z;\n' },
		steps: [open(A), open(Z), edit(Z, text => text.replace('= 1', '= "x"')), edit(A), open(B), edit(B), edit(Z, text => text.replace('"x"', '2')), edit(A, () => 'dup;\n'), edit(Z)],
	},
	'a solution whose tsconfig.json only references the projects': {
		why: 'an open file goes to the referenced project that lists it',
		files: { 'tsconfig.json': '{ "files": [], "references": [{ "path": "./a" }, { "path": "./b" }] }', 'a/tsconfig.json': config(undefined, { compilerOptions: { composite: true, outDir: 'out' } }), 'b/tsconfig.json': config(undefined, { compilerOptions: { composite: true, outDir: 'out' } }), 'tool.config.ts': 'document;\n' },
		steps: [open('tool.config.ts'), open(B), open(A), edit(B), edit(B), edit('tool.config.ts'), prepend(A, 'import { v } from "./x";\nv;\n'), unsaved('b/src/fresh.ts', 'dup;\ninB;\n')],
		saved: true,
	},
	'a new file is in its project before it is on disk': {
		why: 'an import of it, and its globals, resolve from the first moment on',
		saved: true,
		steps: [open(A), unsaved('a/src/fresh.ts', 'export const fresh = 1;\ndeclare global { var fromFresh: 1 }\n'), edit(A, () => 'import { fresh } from "./fresh";\nexport const q: string = fresh;\nfromFresh;\n'), edit('a/src/fresh.ts', text => text.replace('= 1', '= ""')), disk('a/src/fresh.ts', 'export const fresh = "";\ndeclare global { var fromFresh: 1 }\n'), unsaved('b/src/fresh.ts', 'dup;\n'), edit(A, () => 'fromFresh;\n'), close('b/src/fresh.ts'), edit('a/src/fresh.ts')],
	},
	'a new file outside of `include` is in no project before it is on disk': {
		why: 'like the same file on disk',
		saved: true,
		steps: [unsaved('a/lib/fresh.ts', 'dup;\ndeclare global { var fromFresh: 1 }\n'), open(A), edit('a/lib/fresh.ts'), edit(A, text => text + 'fromFresh;\n')],
	},
	'the only open file of a project is a .vue file': {
		why: 'its project was removed as soon as a file of another one was opened (issue #7)',
		vue: true,
		files: { 'a/src/one.vue': '<template/>\n', 'c/tsconfig.json': config(), 'c/src/main.ts': 'dup;\n', 'c/src/glob.d.ts': 'declare const dup: string;\n' },
		steps: [open('a/src/one.vue'), open(B), open('c/src/main.ts'), edit('a/src/one.vue'), close(B), open('c/src/glob.d.ts'), edit('a/src/one.vue')],
	},
	'a .vue file is in the project that includes it': {
		why: 'its options and globals, whether it is on disk or not',
		saved: true,
		vue: true,
		files: { 'a/src/one.vue': '<template/>\n', 'a/lib/out.vue': '<template/>\n' },
		steps: [open('a/src/one.vue'), open(A), unsaved('a/src/two.vue', '<template/>\n'), open('a/lib/out.vue'), edit('a/src/one.vue'), edit(A)],
	},
};

if (process.argv[2] === '--run') {
	const [stock, chosen] = [process.argv[4] === 'stock', process.argv[5]];
	const ts = createRequire(import.meta.url)(process.argv[3]);
	const result = {};
	for (const [name, row] of Object.entries(rows)) {
		if (chosen && !name.includes(chosen)) continue;
		for (const reverse of [false, true]) result[`${name}${reverse ? ', asked in reverse' : ''}`] = run(ts, row, stock, reverse);
	}
	fs.writeSync(1, JSON.stringify(result));
	process.exit(0);
}

const tnb = path.join(import.meta.dirname, '../lib/typescript.js');
const stock = path.join(path.dirname(process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js'), 'typescript.js');
const answers = [[tnb, 'tnb'], [stock, 'stock']].map(([lib, which]) => {
	const { stdout, stderr, status } = spawnSync(process.execPath, [import.meta.filename, '--run', lib, which, process.argv[2] ?? ''], { encoding: 'utf8', maxBuffer: 1 << 28 });
	if (status !== 0) {
		console.error(`${which} ended with ${status}\n${stderr.slice(-4000)}`);
		process.exit(1);
	}
	return JSON.parse(stdout);
});
let failures = 0;
for (const [name, steps] of Object.entries(answers[1])) {
	const at = steps.findIndex((state, i) => JSON.stringify(state) !== JSON.stringify(answers[0][name][i]));
	console.log(`${at < 0 ? 'ok  ' : 'FAIL'} ${name}`);
	if (at < 0) continue;
	failures++;
	const [mine, theirs] = [answers[0][name][at], steps[at]];
	console.log(`     after: ${mine[0]}`);
	for (const line of mine.filter(l => !theirs.includes(l))) console.log(`     tnb:   ${line}`);
	for (const line of theirs.filter(l => !mine.includes(l))) console.log(`     stock: ${line}`);
}
console.log(failures ? `VERDICT: FAIL (${failures} of ${Object.keys(answers[1]).length} sessions)` : 'VERDICT: PASS');
process.exit(failures ? 1 : 0);

/** The state after each step: a line for the step, one for each open file, one for each project. */
function run(ts, row, stock, reverse) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-open-file-'))).replace(/\\/g, '/');
	const full = file => `${dir}/${file}`;
	const short = text => text.replaceAll(`${dir}/`, '');
	const write = (file, text) => {
		fs.mkdirSync(path.dirname(full(file)), { recursive: true });
		fs.writeFileSync(full(file), text);
	};
	for (const [file, text] of Object.entries({ ...base, ...row.files })) write(file, text);
	write('node_modules/serves-vue/package.json', '{ "name": "serves-vue", "version": "1.0.0", "main": "index.js" }');
	// Like Volar: the text of a .vue file is the plugin's, and the .vue files on disk are files of the project that its program lacks.
	write('node_modules/serves-vue/index.js', `module.exports = ({ typescript: ts }) => ({
		create(info) {
			const host = info.languageServiceHost, read = host.getScriptSnapshot.bind(host);
			host.getScriptSnapshot = file => !file.endsWith('.vue') ? read(file) : info.project.projectService.getScriptInfo(file) && ts.ScriptSnapshot.fromString('dup;\\nexport const served: string = 1;');
			return info.languageService;
		},
		getExternalFiles: project => project.projectKind !== 1 ? [] : ts.parseJsonConfigFileContent(ts.readConfigFile(project.getProjectName(), ts.sys.readFile).config, { ...ts.sys, readDirectory: (root, _extensions, ...rest) => ts.sys.readDirectory(root, ['.vue'], ...rest) }, ts.getDirectoryPath(project.getProjectName())).fileNames,
	});`);

	// Time and the disk stand still between the steps.
	const timers = new Map(), watchers = new Set();
	const watch = (path, call) => {
		const watcher = { path, call };
		watchers.add(watcher);
		return { close: () => watchers.delete(watcher) };
	};
	const host = {
		...ts.sys,
		setTimeout: (call, _ms, ...args) => {
			const id = {};
			timers.set(id, () => call(...args));
			return id;
		},
		clearTimeout: id => timers.delete(id),
		setImmediate: call => host.setTimeout(call, 0),
		clearImmediate: id => timers.delete(id),
		watchFile: (file, call) => watch(file, changed => changed === file && call(file, fs.existsSync(file) ? ts.FileWatcherEventKind.Changed : ts.FileWatcherEventKind.Deleted)),
		watchDirectory: (folder, call) => watch(folder, changed => changed.startsWith(`${folder}/`) && call(changed)),
		require: (from, name) => ({ module: createRequire(`${from}/x.js`)(name), error: undefined }),
	};
	const settle = () => {
		for (const [id, call] of timers) {
			timers.delete(id);
			call();
		}
	};
	const changeDisk = (file, text) => {
		if (text === undefined) fs.rmSync(full(file));
		else write(file, text);
		for (const { call } of [...watchers]) call(full(file));
		settle();
	};
	class Session extends ts.server.Session {
		send() {}
	}
	const logger = { hasLevel: () => false, loggingEnabled: () => false, info() {}, msg() {}, startGroup() {}, endGroup() {}, close() {}, getLogFileName() {}, perftrc() {} };
	const session = new Session({
		host, logger, cancellationToken: ts.server.nullCancellationToken, useSingleInferredProject: false, useInferredProjectPerProjectRoot: false, typingsInstaller: ts.server.nullTypingsInstaller,
		byteLength: Buffer.byteLength, hrtime: process.hrtime, canUseEvents: true, suppressDiagnosticEvents: true, ...(row.vue ? { globalPlugins: ['serves-vue'], pluginProbeLocations: [dir] } : {}),
	});
	const request = (command, args) => {
		try {
			return session.executeCommand({ seq: 0, type: 'request', command, arguments: args }).response;
		}
		catch (e) {
			return `throws ${e.message.split('\n')[0]}`;
		}
	};
	if (row.vue && stock) request('configure', { extraFileExtensions: [{ extension: '.vue', isMixedContent: true, scriptKind: ts.ScriptKind.Deferred }] });

	const service = session.projectService, texts = {}, notOnDisk = new Set();
	const nameOf = project => project.projectKind === ts.server.ProjectKind.Configured ? short(project.getProjectName()) : 'a project of its own';
	const take = step => {
		const { kind, file } = step;
		if (kind === 'open') {
			texts[file] = fs.readFileSync(full(file), 'utf8');
			request('open', { file: full(file), projectRootPath: dir });
		}
		else if (kind === 'unsaved') {
			texts[file] = step.text;
			notOnDisk.add(file);
			if (stock) changeDisk(file, step.text);
			request('open', { file: full(file), fileContent: step.text, projectRootPath: dir });
		}
		else if (kind === 'close') {
			delete texts[file];
			request('close', { file: full(file) });
			if (stock && notOnDisk.delete(file)) changeDisk(file);
		}
		else if (kind === 'edit') {
			const lines = texts[file].split('\n');
			texts[file] = step.change(texts[file]);
			request('change', { file: full(file), line: 1, offset: 1, endLine: lines.length, endOffset: lines.at(-1).length + 1, insertString: texts[file] });
		}
		else if (kind === 'disk') {
			notOnDisk.delete(file);
			changeDisk(file, step.text);
		}
		else {
			const [before, after] = step.place.split('|'), before_ = texts[file].slice(0, texts[file].indexOf(before + after) + before.length).split('\n');
			const { project, ...args } = step.args;
			const answer = request(step.command, { file: full(file), line: before_.length, offset: before_.at(-1).length + 1, ...args, ...(project ? { projectFileName: full(project) } : {}) });
			return [short(JSON.stringify(step.command === 'completionInfo' ? answer?.entries?.filter(e => e.source).map(e => `${e.name} of ${short(e.source)}`).sort() : answer) ?? 'no answer')];
		}
		return [];
	};
	const states = row.steps.map(steps => {
		const state = [steps].flat().flatMap(take);
		settle();
		const files = Object.keys(texts).sort();
		if (reverse) files.reverse();
		for (const file of files) {
			const hover = request('quickinfo', { file: full(file), line: 1, offset: 1 });
			const errors = request('semanticDiagnosticsSync', { file: full(file) }), projects = service.getScriptInfo(full(file)).containingProjects;
			state.push(`${file} is in ${[nameOf(projects[0]), ...projects.slice(1).map(nameOf).sort()].join(' and ')}: ${typeof errors === 'string' ? short(errors) : errors.map(d => `TS${d.code} at ${d.start.line}:${d.start.offset}`).join() || 'no errors'}${typeof hover === 'string' ? `, hover ${short(hover)}` : ''}`);
		}
		for (const project of [...service.configuredProjects.values(), ...service.inferredProjects]) {
			const names = project.getCurrentProgram()?.getSourceFiles().map(f => f.fileName).filter(f => f.startsWith(`${dir}/`)).map(short).sort();
			if (names?.length) state.push(`${nameOf(project)} has ${names.join(' ')}`);
		}
		return [[steps].flat().map(({ kind, command, file }) => [kind, command, file].filter(Boolean).join(' ')).join(', '), ...state.sort()];
	});
	fs.rmSync(dir, { recursive: true, force: true });
	return states;
}
