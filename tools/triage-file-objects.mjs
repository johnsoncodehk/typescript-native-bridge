#!/usr/bin/env node
/**
 * The files of a program are those of stock 6.0.3: which objects they are, and what they say.
 *
 * Objects. Tools compare files with `===`: "is this node in the file that I walk over", "is the declaration in another
 * file". So every way to a file gives the same object: getSourceFiles(), getSourceFile(), getSourceFileByPath(), the
 * diagnostics, a declaration, and the parent of a statement, whichever comes first. The program after an edit has
 * another object for the changed file alone. (The files of the library are two objects, see the README.)
 *
 * Texts. The files of a program are those that it was made from, whenever somebody reads them: after an edit, a save, an
 * undo or a deletion an earlier program gives the text and the tree that it had, its errors are shown at the lines where
 * they were, and another service or program of the same config, or of another config with the same file, changes nothing.
 * That holds for the programs of createProgram, of a language service, of a watch, of a solution builder and of tsserver,
 * also after they were closed, and for a file with a byte order mark or in UTF-16.
 *
 * Trees. A tree that only a walk over the program has read is given up after 5 s: the file is the same object with the
 * same text, what others wrote on it (a new field, a WeakMap entry, Volar's text) is there, a node that somebody held is
 * in the tree again, and what the services keep on a file is made again. The trees of a program that was closed go too,
 * and in tsserver, which keeps its program over an edit, those that nobody asks for after it.
 *
 * Volar writes the text of a .vue file over the generated one (diagnostics are shown in it), into the one object that the
 * program has. The next program of the same process does not start with it.
 *
 * Every row is asked of stock and of TNB, each group of rows in a process of its own, and the answers are compared.
 * Needs VOLAR_ROOT (vue-tsc's @volar/typescript and @vue/language-core).
 *
 * Usage: node tools/triage-file-objects.mjs [--build <folder with lib/, native/ and vendor/>] [--json <file>] [group...]
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { withTsserver } from './tsserver-harness.mjs';
import { resolveVolarRoot } from './volar-root.mjs';

/** Rows that TNB answers in another way, with the reason: each has its line in the README. */
const known = new Map([['a file of the library, listed and by name', 'its nodes are the client\'s, which are made when somebody asks for the file']]);

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const option = name => args.includes(name) ? args.splice(args.indexOf(name), 2)[1] : undefined;
const build = path.resolve(option('--build') ?? path.join(import.meta.dirname, '..')), json = option('--json');
/** Set in the processes that answer the rows of a group. */
const side = option('--side'), isStock = side === 'stock';
const ts = side && require(path.join(isStock ? path.dirname(process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js') : path.join(build, 'lib'), 'typescript.js'));

// ── What the rows are made of ──────────────────────────────────────────
const root = side && fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-file-objects-'))).replace(/\\/g, '/');
let projects = 0;
const esnext = { module: 'esnext', moduleResolution: 'bundler', target: 'esnext' }, nodenext = { module: 'nodenext', moduleResolution: 'nodenext', target: 'es2022' };
const configText = (compilerOptions, rest) => JSON.stringify({ compilerOptions: { strict: true, types: [], lib: ['es5'], ...esnext, ...compilerOptions }, include: ['src'], ...rest });
function project(files, compilerOptions, rest) {
	const dir = `${root}/${projects++}`;
	const write = (name, text) => {
		fs.mkdirSync(path.dirname(`${dir}/${name}`), { recursive: true });
		fs.writeFileSync(`${dir}/${name}`, text);
	};
	write('tsconfig.json', configText(compilerOptions, rest));
	for (const [name, text] of Object.entries(files)) write(name, text);
	return { dir, write, remove: name => fs.unlinkSync(`${dir}/${name}`) };
}
/** Two configs, A and B, that both have the files of the folder `shared`. */
function twoProjects(files, compilerOptions) {
	const p = project(files);
	for (const name of ['A', 'B']) {
		p.write(`${name}/tsconfig.json`, configText(compilerOptions, { include: ['*.ts', '../shared'] }));
		if (!files[`${name}/a.ts`]) p.write(`${name}/a.ts`, 'import { s } from "../shared/s.js";\nexport const a = s;\n');
	}
	return { ...p, A: { dir: `${p.dir}/A` }, B: { dir: `${p.dir}/B` } };
}
const configOf = ({ dir }, over = {}, extensions) => ts.getParsedCommandLineOfConfigFile(`${dir}/tsconfig.json`, over, { ...ts.sys, onUnRecoverableConfigFileDiagnostic(d) { throw new Error(String(d.messageText)); } }, undefined, undefined, extensions);
function programOf(p, over) {
	const { fileNames, options } = configOf(p, over);
	return ts.createProgram(fileNames, options);
}
function serviceOf(p, over) {
	const { fileNames, options } = configOf(p, over), edited = {}, versions = {};
	let names = fileNames;
	const textOf = file => edited[file] ?? ts.sys.readFile(file);
	const bump = name => versions[`${p.dir}/${name}`] = (versions[`${p.dir}/${name}`] ?? 0) + 1;
	const host = {
		...ts.sys,
		useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
		getScriptFileNames: () => names,
		getScriptVersion: file => String(versions[file] ?? 0),
		getScriptSnapshot: file => textOf(file) === undefined ? undefined : ts.ScriptSnapshot.fromString(textOf(file)),
		getCurrentDirectory: () => p.dir,
		getCompilationSettings: () => options,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
	};
	const service = ts.createLanguageService(host);
	return {
		service,
		host,
		program: () => service.getProgram(),
		close: () => service.dispose(),
		edit(text, name = 'src/b.ts') {
			edited[`${p.dir}/${name}`] = text;
			bump(name);
		},
		/** The host has noticed that the file on disk is another one. */
		bump,
		drop: name => names = names.filter(file => !file.endsWith(`/${name}`)),
	};
}
const register = (set, entry) => (set.add(entry), { close: () => set.delete(entry) });
/** Watchers that fire when a row says so. */
function watchersOf() {
	const files = new Map(), directories = new Set();
	return {
		watchFile: (file, callback) => register(files.get(file) ?? files.set(file, new Set()).get(file), callback),
		watchDirectory: (directory, callback) => register(directories, [directory, callback]),
		fire(file, kind = ts.FileWatcherEventKind.Changed) {
			for (const callback of [...files.get(file) ?? []]) callback(file, kind, new Date());
			for (const [directory, callback] of [...directories]) if (file.startsWith(`${directory}/`)) callback(file);
		},
	};
}
function watchOf(p) {
	const { fire, ...watchers } = watchersOf(), programs = [];
	let timers = [];
	const host = ts.createWatchCompilerHost(`${p.dir}/tsconfig.json`, {}, {
		...ts.sys,
		...watchers,
		setTimeout: (callback, _ms, ...rest) => timers.push(() => callback(...rest)),
		clearTimeout: id => id && delete timers[id - 1],
	}, ts.createSemanticDiagnosticsBuilderProgram, () => {}, () => {});
	host.afterProgramCreate = builder => programs.push(builder.getProgram());
	const watch = ts.createWatchProgram(host);
	const signal = (name, kind) => {
		fire(`${p.dir}/${name}`, kind);
		while (timers.some(Boolean)) {
			const due = timers;
			timers = [];
			for (const callback of due) callback?.();
		}
		watch.getProgram();
	};
	return {
		program: () => watch.getProgram().getProgram(),
		close: () => watch.close(),
		/** Every program that it made. */
		programs,
		signal,
		edit(text, name = 'src/b.ts') {
			p.write(name, text);
			signal(name);
		},
	};
}
/** How a program is made, and made again after an edit. */
const ways = {
	createProgram(p) {
		const { fileNames, options } = configOf(p);
		return { program: () => ts.createProgram(fileNames, options), edit: (text, name = 'src/b.ts') => p.write(name, text) };
	},
	'a language service': serviceOf,
	'a watch program': watchOf,
};
/** tsserver in this process. */
function sessionOf() {
	const { fire, ...watchers } = watchersOf();
	const session = new class extends ts.server.Session { send() {} }({
		host: { ...ts.sys, ...watchers, setTimeout, clearTimeout, setImmediate, clearImmediate, write() {} },
		cancellationToken: { isCancellationRequested: () => false, setRequest() {}, resetRequest() {} },
		useSingleInferredProject: false,
		useInferredProjectPerProjectRoot: false,
		typingsInstaller: ts.server.nullTypingsInstaller,
		byteLength: Buffer.byteLength,
		hrtime: process.hrtime,
		logger: { close() {}, endGroup() {}, getLogFileName: () => undefined, hasLevel: () => false, info() {}, loggingEnabled: () => false, msg() {}, perftrc() {}, startGroup() {} },
		canUseEvents: false,
	});
	return {
		ask: (command, args) => session.executeCommand({ seq: 1, type: 'request', command, arguments: args }).response,
		openProjects: () => [...session.projectService.configuredProjects.keys()].map(config => path.basename(path.dirname(config))),
		change: fire,
	};
}
/** The files of a program below a folder, without asking for one by name. */
const own = (program, { dir }) => program.getSourceFiles().filter(file => file.fileName.startsWith(`${dir}/`));
const listed = (program, name) => program.getSourceFiles().find(file => file.fileName.endsWith(`/${name}`));
function attempt(read) {
	try {
		return read();
	}
	catch (error) {
		return `THROWS ${String(error?.message).split('\n')[0].slice(0, 200)}`;
	}
}
const contentsOf = (program, p) => Object.fromEntries(own(program, p).map(file => [file.fileName.slice(p.dir.length + 1), attempt(() => [file.text, file.statements.length])]));
const placeOf = d => attempt(() => {
	const { line, character } = ts.getLineAndCharacterOfPosition(d.file, d.start);
	return `${path.basename(d.file.fileName)}:${line + 1}:${character + 1} ${JSON.stringify(d.file.text.substr(d.start, d.length))}`;
});
const printed = (diagnostics, { dir }) => ts.formatDiagnosticsWithColorAndContext(diagnostics, { getCurrentDirectory: () => dir, getCanonicalFileName: name => name, getNewLine: () => '\n' });
const spanOf = item => item && `${path.basename(item.file)} ${item.start.line}:${item.start.offset}-${item.end.line}:${item.end.offset}`;

const answers = [];
/** What stock answers is right. */
async function row(name, ask) {
	let answer;
	try {
		answer = await ask();
	}
	catch (error) {
		answer = `THROWS ${String(error?.message).split('\n')[0].slice(0, 200)}`;
	}
	answers.push([name, answer ?? null]);
}
/** For what TNB does on its own: giving up trees. */
const rowOfTnb = (name, want, ask) => row(name, isStock ? () => want : ask);

const files = {
	'src/a.ts': 'import { b } from "./b";\nexport const a: string = b;\n',
	'src/b.ts': 'export const b = 1;\n',
	'src/c.ts': 'export const c = 1;\n',
	'src/empty.ts': '',
	'src/script.ts': 'const inScript = 1;\n',
	'src/d.d.ts': 'declare const d: number;\n',
};
const three = { 'src/a.ts': 'import { b } from "./b";\nexport const a = b;\n', 'src/b.ts': 'export const b = 0;\n', 'src/c.ts': 'export const c = 0;\n' };

const groups = {
	/** One object for a file, whichever way leads to it; an edit gives another one for the changed file alone. */
	async objects() {
		const routes = {
			list: (program, file, p) => own(program, p).find(other => other.fileName === file.fileName),
			getSourceFile: (program, file) => program.getSourceFile(file.fileName),
			getSourceFileByPath: (program, file) => program.getSourceFileByPath(file.path),
			'the file of a statement': (program, file) => {
				program.getTypeChecker(); // stock binds the files here, and sets the parents
				return file.statements.length ? file.statements[0].getSourceFile() : file;
			},
			'the file of a diagnostic': (program, file) => program.getSemanticDiagnostics(file)[0]?.file ?? file,
			'the file of a declaration': (program, file) => program.getTypeChecker().getSymbolAtLocation(file)?.declarations[0] ?? file,
		};
		const viewOf = (program, p) => own(program, p).map(file => ({
			name: path.basename(file.fileName),
			text: file.text,
			statements: file.statements.map(statement => statement.getText(file)),
			module: ts.isExternalModule(file),
			listed: program.getSourceFile(file.fileName) === file && program.getSourceFileByPath(file.path) === file,
		}));
		for (const [way, make] of Object.entries(ways)) {
			// What comes first decided which object it was.
			for (const names of [Object.keys(routes), Object.keys(routes).reverse()]) {
				await row(`${way}: every way to a file gives the same object, ${names[0]} first`, () => {
					const p = project(files), program = make(p).program();
					return own(program, p).map(file => [path.basename(file.fileName), names.filter(name => routes[name](program, file, p) !== file)]);
				});
			}
			for (const isRead of [true, false]) {
				await row(`${way}: an earlier program and the one after an edit, ${isRead ? 'read' : 'only listed'}`, () => {
					const p = project(files), { program, edit } = make(p), first = program(), before = own(first, p);
					if (isRead) viewOf(first, p);
					edit('export const b = "two";\n');
					const second = program(), now = own(second, p);
					return {
						second: viewOf(second, p),
						first: viewOf(first, p),
						sameList: own(first, p).map((file, i) => file === before[i]),
						// createProgram without an old program parses all files in stock.
						kept: way === 'createProgram' ? before.includes(now.find(file => file.fileName.endsWith('/b.ts'))) : now.map(file => `${path.basename(file.fileName)} ${before.includes(file)}`),
					};
				});
			}
		}
		await row('a file that another project does not have any more is the same object, with the same tree', () => {
			const p = project({ 'src/a.ts': 'import { s } from "../shared/s";\nexport const a = s;\n', 'two/src/t.ts': 'import { s } from "../../shared/s";\nexport const t = s;\n', 'two/src/u.ts': 'export const u = 1;\n', 'two/tsconfig.json': configText(), 'shared/s.ts': 'export const s = 1;\n' });
			const one = serviceOf(p), two = serviceOf({ dir: `${p.dir}/two` }), shared = `${p.dir}/shared/s.ts`;
			one.program();
			const file = two.program().getSourceFile(shared), { statements } = file;
			one.edit('export const a = 1;\n', 'src/a.ts');
			const isLeft = one.program().getSourceFile(shared) === undefined;
			two.edit('export const u = 2;\n', 'src/u.ts');
			const next = two.program().getSourceFile(shared);
			return [isLeft, next === file, next.statements === statements];
		});
		await row('a file of the library, listed and by name', () => {
			const program = programOf(project(files)), library = listed(program, 'lib.es5.d.ts');
			return program.getSourceFile(library.fileName) === library;
		});
		await row('nothing of TNB is among the keys of a file', () => {
			const p = project(files), file = listed(programOf(p), 'src/b.ts');
			const before = Object.keys(file);
			file.statements;
			return [...before, ...Object.keys(file)].filter(key => key.startsWith('__'));
		});
	},

	/** Options that a parse depends on, and the module format. */
	async formats() {
		const lookAt = (programs, p) => programs.map(program => own(program, p).map(file => [path.basename(file.fileName), file.text, file.languageVersion, file.statements.map(statement => statement.getStart(file)), ts.isExternalModule(file), program.getSourceFile(file.fileName) === file]));
		await row('two services of one config, with other texts and options; then the newer one is closed', () => {
			const p = project(files), older = serviceOf(p), newer = serviceOf(p, { target: ts.ScriptTarget.ES5, moduleDetection: ts.ModuleDetectionKind.Force });
			older.edit('\nexport const b = 11;\n');
			newer.edit('\n\n\nexport const b = "two";\n');
			const programs = [older.program(), newer.program()], out = [lookAt(programs, p)];
			newer.close();
			out.push(lookAt(programs, p), older.program() === programs[0], older.service.getNavigateToItems('b', undefined, `${p.dir}/src/b.ts`).map(({ textSpan }) => textSpan));
			return out;
		});
		await row('two programs of one config with other options', () => {
			const p = project(files);
			return lookAt([programOf(p), programOf(p, { target: ts.ScriptTarget.ES2015, moduleDetection: ts.ModuleDetectionKind.Force })], p);
		});
		await row('the module format of a copy, and one that a tool writes', () => {
			const p = project({ ...files, 'package.json': '{ "type": "module" }' }, nodenext), program = programOf(p), file = program.getSourceFile(`${p.dir}/src/b.ts`);
			const copy = ts.transform(file, [context => node => context.factory.updateSourceFile(node, [...node.statements])], program.getCompilerOptions()).transformed[0];
			const out = [copy !== file, copy.impliedNodeFormat, copy.packageJsonLocations?.length, copy.packageJsonScope?.contents.packageJsonContent.type];
			file.impliedNodeFormat = ts.ModuleKind.CommonJS;
			file.packageJsonScope = undefined;
			return [...out, file.impliedNodeFormat, file.packageJsonScope === undefined];
		});
	},

	/** Unsaved texts, taken back before anybody read them in the program that had them. */
	async unsaved() {
		const T0 = 'export const b = 1;\n', T1 = '\n\n\nexport const b: string = "unsaved";\n', make = () => project({ 'src/a.ts': 'import { b } from "./b"; b;\n', 'src/b.ts': T0 });
		const textOf = program => attempt(() => listed(program, 'src/b.ts')?.text ?? 'not in the program');
		/** A service with the text T1, and the program that it had then. */
		const edited = (p, text = T1) => {
			const service = serviceOf(p);
			service.program();
			service.edit(text);
			return { ...service, first: service.program() };
		};
		await row('an unsaved text, then undo to the text on disk: the earlier program', () => {
			const p = make(), { first, edit, program } = edited(p);
			edit(T0);
			const second = program();
			return [textOf(first), first.getSourceFile(`${p.dir}/src/b.ts`).statements[0].getText(), textOf(second)];
		});
		await row('the same, an error of the earlier program shown after the undo', () => {
			const { first, edit, program } = edited(make(), '\n\n\nexport const b: string = 1;\n'), errors = first.getSemanticDiagnostics();
			edit(T0);
			program();
			return errors.map(placeOf);
		});
		await row('an unsaved text, then the file is saved with it, and later with the first one', () => {
			const p = make(), { first, edit, program } = edited(p);
			for (const text of [T1, T0]) {
				p.write('src/b.ts', text);
				edit(text);
				program();
			}
			return textOf(first);
		});
		await row('an unsaved text, then the file is no root any more', () => {
			const p = project({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': T0 }), { first, drop, program } = edited(p);
			drop('src/b.ts');
			const second = program();
			return [textOf(first), textOf(second)];
		});
		await row('a service with an unsaved text is closed, another one of the config reads the disk', () => {
			const p = make(), { first, close } = edited(p);
			close();
			serviceOf(p).program();
			return textOf(first);
		});
		await row('a service with an unsaved text, then createProgram over the config', () => {
			const p = make(), { first, program } = edited(p);
			return [first, programOf(p), program()].map(textOf);
		});
		await row('two services of one config, each with an unsaved text', () => {
			const p = make();
			return [edited(p, 'export const b = 11;\n').first, edited(p, 'export const b = 22;\n').first].map(textOf);
		});
		await row('a CompilerHost with a text of its own; then it is the one on disk', () => {
			const p = make(), { fileNames, options } = configOf(p), host = ts.createCompilerHost(options), { readFile } = host, texts = { [`${p.dir}/src/b.ts`]: T1 }, programs = [];
			host.readFile = file => texts[file] ?? readFile(file);
			const next = () => programs.push(ts.createProgram(fileNames, options, host, programs.at(-1)));
			next();
			programs[0].getSourceFile(`${p.dir}/src/b.ts`).text;
			next();
			next();
			delete texts[`${p.dir}/src/b.ts`];
			next();
			next();
			return programs.map(textOf);
		});
	},

	/** Programs whose files nobody read before the next one was made, and errors that are shown late. */
	async earlier() {
		const wrong = { 'src/a.ts': 'export const a: string = 1;\n', 'src/b.ts': 'export const b: string = 2;\n', 'src/c.ts': 'export const c = 3;\n' };
		for (const [way, make] of Object.entries(ways)) {
			for (const next of [true, false]) {
				await row(`${way}: errors that are shown after the files were changed${next ? ', and another program was made' : ''}`, () => {
					const p = project(wrong), { program, edit } = make(p), errors = program().getSemanticDiagnostics();
					edit(`// one\n// two\n${wrong['src/a.ts']}`, 'src/a.ts');
					edit('');
					if (next) program();
					return printed(errors, p);
				});
			}
		}
		const watched = (name, act) => row(`watch: ${name}`, () => {
			const p = project(three), watch = watchOf(p);
			act(p, watch);
			const out = watch.programs.map(program => contentsOf(program, p));
			watch.close();
			return out;
		});
		await watched('five quick writes of the same length', (p, { edit }) => {
			for (let i = 1; i <= 5; i++) edit(`export const b = ${i};\n`);
		});
		await watched('a file deleted, written again with another text, deleted', (p, { signal }) => {
			const { Created, Deleted } = ts.FileWatcherEventKind;
			p.remove('src/c.ts');
			signal('src/c.ts', Deleted);
			p.write('src/c.ts', 'export const other = 1;\n');
			signal('src/c.ts', Created);
			p.remove('src/c.ts');
			signal('src/c.ts', Deleted);
		});
		await watched('closed, then files written and deleted', (p, { edit, close }) => {
			edit('export const b = 1;\n');
			close();
			p.write('src/b.ts', 'export const b = "later";\n');
			p.remove('src/c.ts');
		});
		await watched('the target of the tsconfig changes', (p, { edit }) => {
			edit(configText({ module: 'commonjs', target: 'es2015' }), 'tsconfig.json');
			edit('export const b = 1;\n');
			edit('export const c = 1;\n', 'src/c.ts');
		});
		await watched('an empty file (a save in progress), then the text', (p, { edit }) => {
			edit('');
			edit('export const b = 1;\n');
		});
		await watched('a file written without a signal', (p, { edit }) => {
			p.write('src/c.ts', 'export const c = "no signal";\n');
			edit('export const b = 1;\n');
			p.write('src/c.ts', 'export const c = "again, no signal";\n');
		});
		const after = (name, programsOf) => row(name, () => {
			const p = project(three);
			return programsOf(p).map(program => contentsOf(program, p));
		});
		await after('createProgram ten times with quick writes, all programs read at the end', p => {
			const { fileNames, options } = configOf(p), programs = [];
			for (let i = 0; i < 10; i++) {
				p.write('src/b.ts', `export const b = ${i};\n`);
				if (i % 3 === 1) p.write('src/c.ts', `export const c = ${i};\n`);
				programs.push(ts.createProgram(fileNames, options, undefined, programs.at(-1)));
			}
			return programs;
		});
		await after('createProgram with two sets of options in turns, and writes', p => {
			const programs = [];
			for (let i = 0; i < 6; i++) {
				p.write('src/b.ts', `export const b = ${i};\n`);
				programs.push(programOf(p, i % 2 ? {} : { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES5 }));
			}
			p.write('src/b.ts', 'export const b = "end";\n');
			p.remove('src/c.ts');
			return programs;
		});
		await after('a service and createProgram in turns, with writes', p => {
			const { program, bump, close } = serviceOf(p), programs = [program()];
			for (let i = 1; i < 5; i++) {
				p.write('src/b.ts', `export const b = ${i};\n`);
				bump('src/b.ts');
				if (i % 2) programs.push(programOf(p));
				programs.push(program());
			}
			close();
			p.write('src/b.ts', 'export const b = "end";\n');
			p.remove('src/c.ts');
			return programs;
		});
		await after('a service whose host does not say that a file has changed, then closed', p => {
			const { program, bump, close } = serviceOf(p), programs = [program()];
			p.write('src/c.ts', 'export const c = "silent";\n');
			p.write('src/b.ts', 'export const b = 1;\n');
			bump('src/b.ts');
			programs.push(program());
			close();
			p.write('src/c.ts', 'export const c = "silent again";\n');
			p.write('src/b.ts', 'export const b = "end";\n');
			return programs;
		});
		await after('a file moved over another one, with its old time', p => {
			p.write('other.ts', 'export const b = "moved";\n');
			const first = programOf(p);
			fs.renameSync(`${p.dir}/other.ts`, `${p.dir}/src/b.ts`);
			return [first, programOf(p)];
		});
		await after('a file copied over another one, with a time of yesterday (cp -p, a package store)', p => {
			const { program, bump } = serviceOf(p), first = program(), yesterday = new Date(Date.now() - 86_400_000);
			p.write('src/b.ts', 'export const b = "copied";\n');
			fs.utimesSync(`${p.dir}/src/b.ts`, yesterday, yesterday);
			bump('src/b.ts');
			return [first, program(), programOf(p)];
		});
		await after('the whole project is removed', p => {
			const program = programOf(p);
			fs.rmSync(p.dir, { recursive: true });
			programOf(project(three));
			return [program];
		});
		await row('a file that another service of the config does not have any more', () => {
			const p = project({ 'src/a.ts': files['src/a.ts'], 'src/b.ts': files['src/b.ts'] }, {}, { include: undefined, files: ['src/a.ts'] }), one = serviceOf(p), two = serviceOf(p), kept = own(one.program(), p);
			two.edit('export const a = 1;\n', 'src/a.ts');
			const names = own(two.program(), p).map(file => path.basename(file.fileName));
			p.write('src/b.ts', 'export const other = 2;\n');
			programOf(p);
			return [names, kept.map(file => [file.text, file.statements.length])];
		});
	},

	/** What a tool keeps of a solution build, and reads when the build has gone on: fork-ts-checker and ts-loader do so. */
	async solutions() {
		const options = { composite: true, outDir: './out' };
		const solutionOf = files => project(files, {}, { files: [], include: undefined, references: [{ path: './p1' }, { path: './p2' }, { path: './p3' }] });
		/** p2 has an error that refers to the output of p1. */
		const chain = () => solutionOf({
			'p1/tsconfig.json': configText(options, { include: ['*.ts'] }),
			'p1/x.ts': 'export interface P { a: number; b: number }\n',
			...Object.fromEntries(['p2', 'p3'].map(name => [`${name}/tsconfig.json`, configText(options, { include: ['*.ts'], references: [{ path: '../p1' }] })])),
			'p2/y.ts': 'import { P } from "../p1/out/x";\nexport const v: P = { a: 1 };\n',
			'p3/z.ts': 'export const z = 1;\n',
		});
		/** Each project has an error of its own. */
		const apart = () => solutionOf(Object.fromEntries(['p1', 'p2', 'p3'].flatMap(name => [[`${name}/tsconfig.json`, configText(options, { include: ['*.ts'] })], [`${name}/${name}.ts`, `export const x: string = 1;\n`]])));
		const saved = '\n\nexport const x: string = 1; // saved\n';
		const build = (p, onProgram) => {
			const errors = [], host = ts.createSolutionBuilderHost(ts.sys, undefined, d => errors.push(d), () => {});
			host.afterProgramEmitAndDiagnostics = builder => onProgram?.(builder.getProgram());
			ts.createSolutionBuilder(host, [`${p.dir}/tsconfig.json`], {}).build();
			return errors;
		};
		const buildAndWatch = (p, onProgram) => {
			const errors = [], host = ts.createSolutionBuilderWithWatchHost(ts.sys, ts.createSemanticDiagnosticsBuilderProgram, () => {}, () => {}, () => {});
			host.watchFile = host.watchDirectory = () => ({ close() {} });
			host.afterProgramEmitAndDiagnostics = builder => {
				errors.push(...builder.getSyntacticDiagnostics(), ...builder.getSemanticDiagnostics());
				onProgram?.(builder.getProgram());
			};
			ts.createSolutionBuilderWithWatch(host, [`${p.dir}/tsconfig.json`], {}, { watch: true }).build();
			return errors;
		};
		const buildByHand = (p, onProgram) => {
			const builder = ts.createSolutionBuilder(ts.createSolutionBuilderHost(ts.sys, undefined, () => {}, () => {}), [`${p.dir}/tsconfig.json`], {});
			for (let next; next = builder.getNextInvalidatedProject(); next.done()) if (next.getProgram) onProgram(next.getProgram());
		};
		// Written long before the build, as in life: a file written shortly before it is read cannot be told from one written after.
		const chains = Array.from({ length: 6 }, chain), aparts = Array.from({ length: 5 }, apart);
		await sleep(2500);
		await row('the places of the errors and of what they refer to, after the build', () => buildAndWatch(chains.pop()).flatMap(d => [d, ...d.relatedInformation ?? []]).map(placeOf));
		await row('the errors printed as tsc --pretty does, after the build', () => {
			const p = chains.pop();
			return printed(buildAndWatch(p), p);
		});
		for (const [name, make] of Object.entries({ build, 'build and watch': buildAndWatch, 'getNextInvalidatedProject': buildByHand })) {
			await row(`${name}: programs that somebody kept, read after the build`, () => {
				const p = chains.pop(), programs = [];
				make(p, program => programs.push(program));
				return programs.map(program => contentsOf(program, p));
			});
		}
		await row('programs that somebody kept, a file saved after the build', () => {
			const p = chains.pop(), programs = [];
			build(p, program => programs.push(program));
			p.write('p1/x.ts', '// saved\n');
			return programs.map(program => contentsOf(program, p));
		});
		for (const [name, make] of Object.entries({ build, 'build and watch': buildAndWatch })) {
			await row(`${name}: a file with an error is saved while the next project is built`, () => {
				const p = aparts.pop();
				let programs = 0;
				return make(p, () => ++programs === 2 && p.write('p1/p1.ts', saved)).map(placeOf);
			});
		}
		await row('a file saved after the build; the errors shown then', () => {
			const p = aparts.pop(), errors = build(p);
			p.write('p1/p1.ts', saved);
			return [errors.map(placeOf), printed(errors, p)];
		});
		await row('a file deleted after the build; the errors shown then', () => {
			const p = aparts.pop(), errors = build(p);
			p.remove('p1/p1.ts');
			return errors.map(placeOf);
		});
		for (const wait of [0, 100]) {
			await row(`files written ${wait} ms before the build; the errors shown after it`, async () => {
				const p = apart();
				await sleep(wait);
				return build(p).map(placeOf);
			});
		}
	},

	/** A program that somebody holds after its service or watch was closed, and one that shares files with a closed one. */
	async closed() {
		for (const [way, make] of Object.entries(ways)) {
			if (way === 'createProgram') continue;
			await row(`${way}: a program after it was closed, its library too`, () => {
				const p = project(files), { program, close } = make(p), first = program();
				close();
				const library = first.getSourceFiles().find(file => file.fileName.endsWith('/lib.es5.d.ts'));
				return [contentsOf(first, p), library.statements.some(statement => statement.name?.getText(library) === 'parseInt')];
			});
		}
		await row('the versions of a program, after a service of the config was made and closed', () => {
			const p = project({ 'src/a.ts': 'export const a = 1;\n' }), { fileNames, options } = configOf(p), program = ts.createSemanticDiagnosticsBuilderProgram(fileNames, options, ts.createIncrementalCompilerHost(options)).getProgram();
			const versions = program.getSourceFiles().map(file => file.version), service = serviceOf(p);
			service.program();
			service.close();
			return program.getSourceFiles().filter((file, i) => file.version !== versions[i]).length;
		});
		const shared = { 'package.json': '{ "type": "module" }', 'shared/package.json': '{ "type": "module" }', 'shared/s.ts': 'export const s = 1;\n', 'shared/n.ts': 'var noModule = 1;\n' };
		const use = ({ service }, p) => ({
			search: attempt(() => service.getNavigateToItems('s').filter(({ fileName }) => fileName.includes('/shared/')).length),
			references: attempt(() => service.getReferencesAtPosition(`${p.dir}/A/a.ts`, 9).length),
			definition: attempt(() => service.getDefinitionAtPosition(`${p.dir}/A/a.ts`, 9).length),
			errors: attempt(() => service.getSemanticDiagnostics(`${p.dir}/shared/s.ts`).length),
		});
		for (const [name, options] of Object.entries({ nodenext, esnext })) {
			await row(`${name}: two services share a file; the newer one is closed, and its host answers nothing more`, () => {
				const p = twoProjects(shared, options), A = serviceOf(p.A), program = A.program(), B = serviceOf(p.B);
				B.program();
				B.close();
				for (const key of Object.keys(B.host)) if (typeof B.host[key] === 'function') B.host[key] = () => { throw new Error(`host B is closed: ${key}`); };
				const s = listed(program, 'shared/s.ts'), n = listed(program, 'shared/n.ts');
				return { format: attempt(() => s.impliedNodeFormat ?? null), version: attempt(() => typeof s.version), tree: attempt(() => s.statements.length), module: attempt(() => !!n.externalModuleIndicator), ...use(A, p) };
			});
			await row(`${name}: the same with ordinary hosts, and an edit of the older one after that`, () => {
				const p = twoProjects(shared, options), A = serviceOf(p.A), B = serviceOf(p.B);
				for (const [name, { service }] of [['A', A], ['B', B]]) service.getSemanticDiagnostics(`${p.dir}/${name}/a.ts`);
				B.close();
				const before = use(A, p);
				A.edit('import { s } from "../shared/s.js";\nexport const a = s; a;\n', 'a.ts');
				return [before, use(A, p)];
			});
			await row(`${name}: the same in tsserver`, () => {
				const p = twoProjects({ ...shared, 'other/src/x.ts': 'export {};\n', 'other/src/y.ts': 'export {};\n', 'other/tsconfig.json': configText(options) }, options), { ask, openProjects } = sessionOf(), at = name => ({ file: `${p.dir}/${name}.ts` });
				for (const name of ['A/a', 'B/a']) {
					ask('open', at(name));
					ask('semanticDiagnosticsSync', at(name));
				}
				ask('close', at('B/a'));
				// Another project that is opened closes B.
				for (const name of ['other/src/x', 'other/src/y']) ask('open', at(name));
				return [openProjects(), attempt(() => ask('navto', { ...at('A/a'), searchValue: 's' }).filter(({ file }) => file.includes('/shared/')).map(spanOf)), attempt(() => ask('references', { ...at('A/a'), line: 1, offset: 10 }).refs.map(spanOf))];
			});
			await row(`${name}: a service is closed, then its own program is read`, () => {
				const p = twoProjects(shared, options), { program, close } = serviceOf(p.A), first = program();
				close();
				return contentsOf(first, p);
			});
			await row(`${name}: a service is closed, then a program of createProgram with the shared file is read`, () => {
				const p = twoProjects(shared, options), first = programOf(p.A), { program, close } = serviceOf(p.B);
				program();
				close();
				return [contentsOf(first, p), attempt(() => first.getSourceFile(`${p.dir}/shared/s.ts`).statements.length)];
			});
		}
	},

	/** Two configs share a file that changes between the creations of their programs. */
	async shared() {
		const T0 = 'export const s = 1;\n', T1 = '\n\nexport const s: string = 2;\n', make = () => twoProjects({ 'shared/s.ts': T0 });
		const s = (program, p) => contentsOf(program, p)['shared/s.ts'], errors = (program, p) => program.getSemanticDiagnostics(program.getSourceFile(`${p.dir}/shared/s.ts`)).map(placeOf);
		const service = p => serviceOf(p).program();
		for (const isRead of [true, false]) {
			const written = (name, first, second) => row(`${name}; the first ${isRead ? 'was' : 'was not'} read`, () => {
				const p = make(), before = first(p);
				if (isRead) for (const program of before) s(program, p);
				p.write('shared/s.ts', T1);
				const after = second(p);
				return [...before.map(program => s(program, p)), s(after, p), errors(after, p)];
			});
			await written('createProgram A, the file is written, createProgram B', p => [programOf(p.A)], p => programOf(p.B));
			await written('createProgram A and B, the file is written, createProgram B again', p => [programOf(p.A), programOf(p.B)], p => programOf(p.B));
			await written('a service A, the file is written, a service B', p => [service(p.A)], p => service(p.B));
			await written('a service A, the file is written, createProgram B', p => [service(p.A)], p => programOf(p.B));
			await row(`createProgram A, then B through a CompilerHost with a text of its own; the first ${isRead ? 'was' : 'was not'} read`, () => {
				const p = make(), first = programOf(p.A);
				if (isRead) s(first, p);
				const { fileNames, options } = configOf(p.B), host = ts.createCompilerHost(options), { readFile } = host;
				host.readFile = file => file.endsWith('/shared/s.ts') ? T1 : readFile(file);
				const second = ts.createProgram(fileNames, options, host);
				second.getSourceFile(`${p.dir}/shared/s.ts`);
				const third = ts.createProgram(fileNames, options, host);
				return [...[first, second, third].map(program => s(program, p)), errors(third, p)];
			});
		}
		const text = 'export function shared(p: string) { return p; }\nexport const last = shared("");\n';
		for (const first of ['navto', 'nothing', 'definition']) {
			for (const wait of [0, 1500]) {
				await row(`tsserver: project A (${first}), the shared file is written, ${wait ? 'a pause, ' : ''}project B is opened`, async () => {
					const p = twoProjects({ 'shared/s.ts': text, 'A/a.ts': 'import { shared } from "../shared/s";\nshared("a");\n', 'B/a.ts': 'import { shared } from "../shared/s";\nshared("b");\nshared(1);\n' });
					const { ask, change } = sessionOf(), [a, b, file] = ['A/a.ts', 'B/a.ts', 'shared/s.ts'].map(name => `${p.dir}/${name}`), at = file => ({ file, line: 1, offset: 12 });
					ask('open', { file: a });
					ask('semanticDiagnosticsSync', { file: a });
					if (first === 'navto') ask('navto', { searchValue: 'shared', file: a });
					if (first === 'definition') ask('definition', at(a));
					fs.writeFileSync(file, `// one\n// two\n// three\n${text}`);
					change(file);
					await sleep(wait);
					ask('open', { file: b });
					const look = () => ({
						definition: attempt(() => ask('definition', at(b)).map(spanOf)),
						search: attempt(() => ask('navto', { searchValue: 'last', file: b }).map(spanOf)),
						references: attempt(() => ask('references', at(b)).refs.map(spanOf).filter(place => place.startsWith('s.ts'))),
						outline: attempt(() => ask('navtree', { file })?.childItems?.map(item => item.spans[0].start.line) ?? null),
					});
					const atOnce = look();
					ask('change', { file: b, line: 4, offset: 1, endLine: 4, endOffset: 1, insertString: '\n' });
					return { atOnce, afterAnEdit: look(), fromA: attempt(() => ask('definition', at(a)).map(spanOf)) };
				});
			}
		}
	},

	/** Files with a byte order mark, in UTF-8 and in UTF-16. */
	async encodings() {
		const mark = '\uFEFF', body = 'export const b: string = 1;\nexport function longName() { return b; }\n';
		const make = () => {
			const p = project({ 'src/a.ts': 'import { b, longName } from "./b";\nimport { w } from "./w";\nlongName(); b; w;\n' });
			p.write('src/b.ts', Buffer.from(mark + body));
			p.write('src/w.ts', Buffer.from(mark + body.replace(/b\b/g, 'w').replace('longName', 'wideName'), 'utf16le'));
			return p;
		};
		const show = file => [path.basename(file.fileName), file.text.startsWith(mark), file.text.length, file.statements.length, file.statements[0].getStart(file), file.getLineAndCharacterOfPosition(40).line];
		await row('createProgram: the files, listed', () => {
			const p = make();
			return own(programOf(p), p).map(show);
		});
		await row('createProgram: the files by name, and the errors', () => {
			const p = make(), program = programOf(p);
			return [['b', 'w'].map(name => show(program.getSourceFile(`${p.dir}/src/${name}.ts`))), program.getSemanticDiagnostics().map(placeOf)];
		});
		await row('createProgram: the errors only', () => programOf(make()).getSemanticDiagnostics().map(placeOf));
		await row('createProgram: files that are replaced before they are read', () => {
			const p = make(), first = programOf(p);
			for (const name of ['b', 'w']) p.write(`src/${name}.ts`, `export const ${name} = 1;\n`);
			return [first, programOf(p)].map(program => contentsOf(program, p));
		});
		await row('a language service: the files, references, errors, a search', () => {
			const p = make(), { service, program } = serviceOf(p);
			return [own(program(), p).map(show), service.getReferencesAtPosition(`${p.dir}/src/a.ts`, 12).map(({ fileName, textSpan }) => [path.basename(fileName), textSpan]), ['b', 'w'].map(name => service.getSemanticDiagnostics(`${p.dir}/src/${name}.ts`).map(placeOf)), service.getNavigateToItems('Name').filter(({ fileName }) => fileName.startsWith(p.dir)).map(({ textSpan }) => textSpan)];
		});
		const requests = {
			definition: (ask, at) => ask('definitionAndBoundSpan', at).definitions.map(spanOf),
			implementation: (ask, { file }) => ask('implementation', { file, line: 3, offset: 10 }).map(spanOf),
			rename: (ask, at) => ask('rename', at).locs.flatMap(({ file, locs }) => locs.map(place => spanOf({ file, ...place }))),
			references: (ask, at) => ask('references', at).refs.map(spanOf),
			search: (ask, { file }) => ask('navto', { searchValue: 'longName', file }).map(spanOf),
			'incoming calls': (ask, at) => ask('provideCallHierarchyIncomingCalls', at).map(({ from }) => spanOf(from)),
			errors: (ask, { file }) => ask('semanticDiagnosticsSync', { file: file.replace('/a.ts', '/b.ts') }).map(({ start, end }) => [start, end]),
			'the places that an error refers to': (ask, { file }) => ask('semanticDiagnosticsSync', { file }).flatMap(d => (d.relatedInformation ?? []).map(({ span }) => spanOf(span))),
		};
		for (const encoding of ['utf8', 'utf16le']) {
			for (const [name, request] of Object.entries(requests)) {
				await row(`tsserver, a closed file in ${encoding}: ${name}`, () => {
					const p = project({ 'src/a.ts': 'import { longName, C } from "./b";\nlongName(1);\nnew C().method();\nconst c: C = {};\n' }), file = `${p.dir}/src/a.ts`, { ask } = sessionOf();
					p.write('src/b.ts', Buffer.from(`${mark}// é comment\nexport function longName(p: string) { return p; }\nexport class C { method() {} }\nexport class D extends C { method() {} }\nlongName("");\n`, encoding));
					ask('open', { file });
					return request(ask, { file, line: 1, offset: 12 });
				});
			}
		}
	},

	/** Trees that are given up, and what is still there. */
	async trees() {
		const inSource = (program, p) => own(program, p).filter(file => file.fileName.includes('/src/'));
		const p = project(files), { service, program: getProgram } = serviceOf(p), program = getProgram(), list = inSource(program, p), at = name => list.find(file => file.fileName.endsWith(`/src/${name}`));
		const services = () => JSON.stringify({
			navigateTo: service.getNavigateToItems('b').map(({ name, fileName, textSpan }) => [name, path.basename(fileName), textSpan]),
			nameTable: list.map(file => [...ts.getNameTable(file).keys()]),
			lines: list.map(file => [...file.getLineStarts()]),
			errors: list.map(file => file.bindDiagnostics.length),
			exports: list.map(file => file.symbol && [...file.symbol.exports.keys()]),
			locals: list.map(file => file.locals && [...file.locals.keys()]),
			ids: list.map(file => ts.getNodeId(file)),
			paths: list.map(file => [file.path, file.resolvedPath, file.version]),
			trees: list.map(file => file.statements.map(statement => [statement.getText(), statement.getSourceFile() === file])),
		});
		const before = services(), marks = new WeakMap(list.map(file => [file, file.fileName]));
		for (const file of list) file.markOfATool = file.fileName;
		at('c.ts').text = 'export let   c = 1;\n'; // as Volar's fillSourceFileText
		const heldNode = at('a.ts').statements[1].declarationList.declarations[0], heldTree = at('a.ts').statements;
		const nodes = ['c.ts', 'script.ts', 'd.d.ts'].map(name => new WeakRef(at(name).statements[0]));
		const idle = project(files), { program: nextOfIdle } = ways.createProgram(idle), programOfIdle = nextOfIdle(), filesOfIdle = inSource(programOfIdle, idle);
		for (const file of filesOfIdle) file.statements;
		const closed = ['a search', 'asking for it by name'].map(how => {
			const p = project(files), { service, program, close } = serviceOf(p), file = listed(program(), 'src/c.ts');
			if (how === 'a search') service.getNavigateToItems('c');
			else program().getSourceFile(file.fileName);
			const node = new WeakRef(file.statements[0]);
			close();
			return [how, node];
		});
		await sleep(5500);
		idle.write('src/b.ts', 'export const other = 1;\n');
		gc();
		await sleep(0);
		gc();
		await rowOfTnb('the trees that nobody has a node of are given up', nodes.map(() => true), () => nodes.map(node => !node.deref()));
		for (const [how, node] of closed) await rowOfTnb(`the tree of a service that was closed, read by ${how}, is given up`, true, () => !node.deref());
		await row('the files are the same objects, with what a tool wrote on a file or keeps for it', () => [inSource(program, p).map((file, i) => file === list[i]), list.map(file => marks.get(file) === file.fileName && file.markOfATool === file.fileName)]);
		await row('a node that somebody held is in the tree of its file', () => [at('a.ts').statements === heldTree, heldNode.getSourceFile() === at('a.ts'), at('a.ts').statements[1].declarationList.declarations[0] === heldNode]);
		await row('the text that Volar wrote, before and after the tree is read again', () => [at('c.ts').text, at('c.ts').statements[0].getText(), at('c.ts').text]);
		at('c.ts').text = files['src/c.ts'];
		await row('what the services keep on a file is what it was', () => services() === before);
		const changed = filesOfIdle.find(file => file.fileName.endsWith('/b.ts')), written = filesOfIdle.find(file => file.fileName.endsWith('/c.ts'));
		await row('a file that was changed on disk after its tree was given up', () => [changed.text, changed.statements.length, listed(programOfIdle, 'src/b.ts') === changed, programOfIdle.getSourceFile(changed.fileName) === changed]);
		written.text = 'written';
		await row('the next program does not start with a text that somebody wrote', () => {
			const next = nextOfIdle();
			return [listed(next, 'src/c.ts') === written, listed(next, 'src/c.ts').text, listed(next, 'src/b.ts').text];
		});
		await rowOfTnb('tsserver: files asked for by name, those 5 s later, and 5 s after an edit', [['a.ts', 'b.ts', 'c.ts'], ['a.ts', 'b.ts', 'c.ts'], ['a.ts']], async () => {
			const { dir, write } = project(files), main = `${dir}/src/a.ts`;
			write('plugins/node_modules/trees/index.js', `module.exports = () => ({ create({ languageService, session }) {
				session?.addProtocolHandler('trees', ({ arguments: names }) => {
					const program = languageService.getProgram(), files = program.getSourceFiles().filter(file => file.fileName.startsWith(${JSON.stringify(`${dir}/src/`)}));
					for (const name of names) program.getSourceFile(name).statements;
					return { response: files.filter(file => Object.hasOwn(file, 'statements')).map(file => file.fileName.slice(file.fileName.lastIndexOf('/') + 1)).sort(), responseRequired: true };
				});
				return languageService;
			} });`);
			return withTsserver({
				tsserverPath: path.join(build, 'lib/tsserver.js'),
				args: ['--disableAutomaticTypingAcquisition', '--globalPlugins', 'trees', '--pluginProbeLocations', `${dir}/plugins`],
			}, async ({ send }) => {
				await send('updateOpen', { openFiles: [{ file: main, projectRootPath: dir }] });
				const all = (await send('trees', ['a', 'b', 'c'].map(name => `${dir}/src/${name}.ts`))).body;
				await sleep(5500);
				const asked = (await send('trees', [])).body;
				await send('updateOpen', { changedFiles: [{ fileName: main, textChanges: [{ start: { line: 1, offset: 1 }, end: { line: 1, offset: 1 }, newText: ' ' }] }] });
				await send('trees', [main]);
				await sleep(5500);
				return [all, asked, (await send('trees', [])).body];
			});
		});
	},

	/** vue-tsc's createProgram, three times in one process. */
	async volar() {
		const volar = createRequire(path.join(resolveVolarRoot(), 'packages/tsc/package.json'));
		const { proxyCreateProgram } = volar('@volar/typescript/lib/node/proxyCreateProgram'), vue = volar('@vue/language-core');
		const p = project({
			'src/App.vue': '<template>\n  <div :title="n">{{ n }}</div>\n</template>\n\n<script setup lang="ts">\nimport Child from "./Child.vue";\nimport { a } from "./a";\nconst n: number = a;\nconst wrong: string = 1;\n</script>\n',
			'src/Child.vue': '<script setup lang="ts">\nconst inChild: string = 2;\n</script>\n<template><i>{{ inChild }}</i></template>\n',
			'src/a.ts': 'export const a: string = "a";\nexport const wrong: number = "in a.ts";\n',
			'src/main.ts': 'import App from "./App.vue";\nexport { App };\n',
		}, { noEmit: true, lib: ['es2022', 'dom'] }), programs = [];
		const create = proxyCreateProgram(ts, ts.createProgram, (ts, { options }) => {
			const { vueOptions } = vue.createParsedCommandLine(ts, ts.sys, options.configFilePath);
			return [vue.createVueLanguagePlugin(ts, options, vueOptions, id => id)];
		});
		for (const name of ['the first program', 'the same again', 'after an edit']) {
			if (name === 'after an edit') p.write('src/a.ts', 'export const a: number = 1;\nexport const wrong: number = "in a.ts";\n');
			await row(`Volar, ${name}: the errors, their files and their places`, () => {
				const { fileNames, options } = configOf(p, {}, [{ extension: 'vue', isMixedContent: true, scriptKind: ts.ScriptKind.Deferred }]);
				const program = create({ rootNames: fileNames, options, host: ts.createCompilerHost(options) }), diagnostics = program.getSemanticDiagnostics();
				programs.push(program);
				return [
					printed(diagnostics, p).replaceAll(p.dir, ''),
					diagnostics.filter(({ file }) => file).map(({ file, start, length }) => [path.basename(file.fileName), file.text.substr(start, length), program.getSourceFile(file.fileName) === file && program.getSourceFileByPath(file.path) === file]),
				];
			});
		}
		await row('Volar: the texts of the files of all three programs', () => programs.map(program => own(program, p).map(file => [path.basename(file.fileName), file.text.replaceAll(p.dir, '')]).sort(([a], [b]) => a < b ? -1 : 1)));
	},
};

if (side) {
	try {
		await groups[args[0]]();
	}
	finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
	fs.writeSync(1, `ROWS ${JSON.stringify(answers)}\n`);
	process.exit(0);
}

const run = async (group, side) => {
	const { stdout, stderr } = await promisify(execFile)(process.execPath, ['--expose-gc', import.meta.filename, '--build', build, '--side', side, group], { timeout: 300_000, maxBuffer: 1 << 28 }).catch(error => error);
	const line = String(stdout ?? '').split('\n').findLast(line => line.startsWith('ROWS '));
	return new Map(line ? JSON.parse(line.slice(5)) : [[`${group}: the process of ${side} ends with its rows`, String(stderr).slice(-1500)]]);
};
const rows = [];
for (const group of args.length ? args : Object.keys(groups)) {
	const started = Date.now(), stock = await run(group, 'stock'), tnb = await run(group, 'tnb');
	console.log(`${group}, ${Math.round((Date.now() - started) / 1000)} s`);
	for (const name of new Set([...stock.keys(), ...tnb.keys()])) {
		const [want, got] = [stock, tnb].map(answers => JSON.stringify(answers.get(name)));
		const result = want === got ? 'ok' : known.has(name) ? 'known' : 'WRONG';
		rows.push({ group, name, result, stock: stock.get(name), tnb: tnb.get(name) });
		console.log(`  ${result.padEnd(5)} ${name}`);
		if (result === 'WRONG') console.log(`          stock ${want?.slice(0, 600)}\n          TNB   ${got?.slice(0, 600)}`);
	}
}
if (json) fs.writeFileSync(json, `${JSON.stringify(rows, undefined, '\t')}\n`);
const count = result => rows.filter(row => row.result === result).length;
console.log(`${rows.length} rows: ${count('ok')} like stock, ${count('known')} known differences, ${count('WRONG')} wrong`);
process.exit(count('WRONG') ? 1 : 0);
