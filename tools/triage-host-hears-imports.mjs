#!/usr/bin/env node
/**
 * A host with a module resolution of its own hears of the imports of every file: of all files with the first program, and
 * then of each file that is new or has another text.
 *
 * Tools keep from these calls which file imports which. ts-loader finds with it the files to check, and to watch, after an
 * edit: an edit of a file that only types are imported from caused no build, and an error in an importer was missed. ts-node
 * takes a file that no import leads to for a root file, and made a program for each of them.
 *
 * The hosts here keep the same: for each file, its imports with their resolution modes, and where they lead. After each step
 * the whole of it is compared with what stock TypeScript told. After an edit the host is asked about no file that stock does
 * not ask about.
 *
 * Usage: STOCK_TSSERVER_PATH=<typescript@6 lib/tsserver.js> node tools/triage-host-hears-imports.mjs [lib directory]
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv[2] === '--child') {
	const [libDir, dir] = process.argv.slice(3);
	const ts = createRequire(import.meta.url)(path.join(libDir, 'typescript.js'));
	const answers = {};
	let number = 0;

	const FILES = {
		'package.json': '{ "type": "module" }',
		'node_modules/pkg/package.json': '{ "name": "pkg", "version": "1.0.0", "exports": { "import": "./i.d.ts", "require": "./r.d.cts" } }',
		'node_modules/pkg/i.d.ts': 'export * from "./deep.js";\n',
		'node_modules/pkg/deep.d.ts': 'export declare const how: "import";\n',
		'node_modules/pkg/r.d.cts': 'export declare const how: "require";\n',
		'main.ts': 'import { mid } from "./mid.js";\nimport type { T } from "./types.js";\nimport { how } from "pkg";\nimport "./later.js";\nimport "node:nothing";\nexport const main: T = mid;\nexport const how1: "import" = how;\nexport const lazy = import("./lazy.js");\n',
		'mid.ts': 'export * from "./dep.js";\nexport const mid = 1;\n',
		'dep.ts': 'export const dep = 1;\n',
		'types.ts': 'export type T = number;\n',
		'lazy.ts': 'export {};\ndeclare module "./dep.js" { export const more: number; }\n',
		'old.cts': 'import pkg = require("pkg");\nimport type { how } from "pkg" with { "resolution-mode": "import" };\nexport const how2: "require" = pkg.how;\nexport type How = typeof how;\n',
		'alone.ts': 'export const alone = 1;\n',
	};
	const OPTIONS = { strict: true, types: [], lib: ['es2022'], target: 'es2022', module: 'nodenext', moduleResolution: 'nodenext', outDir: 'out' };

	const project = (files, references) => {
		const root = path.join(dir, String(number++)).replace(/\\/g, '/');
		const write = (name, text) => {
			fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
			fs.writeFileSync(path.join(root, name), text);
		};
		for (const [name, text] of Object.entries(files)) write(name, text);
		write('tsconfig.json', JSON.stringify({ compilerOptions: { ...OPTIONS, ...references && { composite: true } }, references, ...references && { files: ['main.ts'] } }));
		const parsed = () => ts.getParsedCommandLineOfConfigFile(`${root}/tsconfig.json`, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
		return { root, write, parsed, remove: name => fs.rmSync(path.join(root, name)) };
	};
	/** What a tool keeps, and the two ways in which a host is asked. */
	const recorder = ({ root }) => {
		const known = new Map(), asked = new Set(), short = f => f && path.relative(root, f).replace(/\\/g, '/');
		const keep = (from, names, isPart, options, reference) => {
			asked.add(short(from));
			const resolved = names.map(({ name, mode }) => ts.resolveModuleName(name, from, options, ts.sys, undefined, reference, mode).resolvedModule);
			const imports = isPart ? known.get(short(from)) : {};
			names.forEach(({ name, mode }, i) => imports[`${name}${mode ? `, ${ts.ModuleKind[mode]}` : ''}`] = short(resolved[i]?.resolvedFileName) ?? 'nothing');
			known.set(short(from), imports);
			return resolved;
		};
		return {
			hosts: {
				resolveModuleNameLiterals: { resolveModuleNameLiterals: (literals, from, reference, options, file, reused) => keep(from, literals.map(l => ({ name: l.text, mode: ts.getModeForUsageLocation(file, l, reference?.commandLine.options ?? options) })), !!reused, options, reference).map(resolvedModule => ({ resolvedModule })) },
				resolveModuleNames: { resolveModuleNames: (names, from, reused, reference, options, file) => keep(from, names.map(name => ({ name, mode: file.impliedNodeFormat })), !!reused, options, reference) },
			},
			state(program, isEdit) {
				const files = [...asked].filter(f => !f.startsWith('..')).sort();
				asked.clear();
				// A tool looks files of the program up here. What it has for others stays.
				const present = new Set(program.getSourceFiles().map(f => short(f.fileName)));
				return { known: Object.fromEntries([...known].filter(([f]) => present.has(f) && !f.startsWith('..')).sort(([a], [b]) => a < b ? -1 : 1).map(([f, imports]) => [f, Object.fromEntries(Object.entries(imports).sort(([a], [b]) => a < b ? -1 : 1))])), ...isEdit && { asked: files } };
			},
		};
	};
	const PROGRAMS = {
		'language service': (p, more) => {
			let version = 0;
			const host = {
				...ts.sys,
				getCompilationSettings: () => p.parsed().options,
				getCurrentDirectory: () => p.root,
				getDefaultLibFileName: ts.getDefaultLibFilePath,
				getScriptFileNames: () => p.parsed().fileNames,
				getScriptVersion: f => ts.sys.createHash(ts.sys.readFile(f) ?? ''),
				getScriptSnapshot: f => ts.sys.fileExists(f) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(f)) : undefined,
				getProjectVersion: () => String(version),
				useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
				...more,
			};
			const service = ts.createLanguageService(host);
			return isEdit => {
				if (isEdit) version++;
				return service.getProgram();
			};
		},
		'createProgram': (p, more) => {
			let program;
			return () => {
				const { fileNames, options } = p.parsed();
				return program = ts.createProgram(fileNames, options, Object.assign(ts.createCompilerHost(options), more), program);
			};
		},
		'watch': (p, more) => {
			const events = new Map(), pending = [];
			const watch = (f, callback) => {
				events.set(f, callback);
				return { close() {} };
			};
			const system = { ...ts.sys, watchFile: watch, watchDirectory: watch, setTimeout: callback => pending.push(callback), clearTimeout() {}, write() {} };
			const builder = ts.createWatchProgram({ ...ts.createWatchCompilerHost(`${p.root}/tsconfig.json`, {}, system, ts.createSemanticDiagnosticsBuilderProgram, () => {}, () => {}), ...more });
			const read = new Map();
			const texts = () => new Map(fs.readdirSync(p.root).filter(f => /\.c?ts$/.test(f)).map(f => [f, fs.readFileSync(path.join(p.root, f), 'utf8')]));
			let before = texts();
			return () => {
				const now = texts();
				for (const f of new Set([...before.keys(), ...now.keys()])) {
					if (before.get(f) === now.get(f)) continue;
					const kind = !before.has(f) ? ts.FileWatcherEventKind.Created : !now.has(f) ? ts.FileWatcherEventKind.Deleted : ts.FileWatcherEventKind.Changed;
					events.get(`${p.root}/${f}`)?.(`${p.root}/${f}`, kind);
					if (kind !== ts.FileWatcherEventKind.Changed) events.get(p.root)?.(`${p.root}/${f}`);
				}
				before = now;
				while (pending.length) pending.shift()();
				return builder.getProgram().getProgram();
			};
		},
	};
	for (const way of ['resolveModuleNameLiterals', 'resolveModuleNames']) {
		for (const [kind, start] of Object.entries(PROGRAMS)) {
			const p = project(FILES), { hosts, state } = recorder(p), next = start(p, hosts[way]);
			const step = (what, isEdit) => answers[`${way} | ${kind} | ${what}`] = state(next(true), isEdit);
			step('the first program');
			p.write('mid.ts', 'export * from "./dep.js";\nimport "./alone.js";\nexport const mid = 2;\n');
			step('mid.ts has one more import', true);
			p.write('types.ts', 'export type T = 1 | 2;\n');
			step('types.ts has another type', true);
			p.write('mid.ts', 'export * from "./dep.js";\nimport "./alone.js";\nexport const mid = 1;\n');
			step('mid.ts has the same imports', true);
			answers[`${way} | ${kind} | no edit`] = state(next(false), true);
			p.write('later.ts', 'import "./alone.js";\nexport {};\n');
			step('later.ts, which main.ts imports, is there');
			p.remove('later.ts');
			step('later.ts is gone');
		}

		// `tsc -b` by the API: a project and the one that it refers to.
		const p = project({ ...FILES, 'lib/tsconfig.json': JSON.stringify({ compilerOptions: { ...OPTIONS, composite: true, outDir: '../out/lib' } }), 'lib/a.ts': 'export * from "./b.js";\n', 'lib/b.ts': 'export const b = 1;\n', 'main.ts': 'import { b } from "./lib/a.js";\nimport { mid } from "./mid.js";\nexport const main = b + mid;\n' }, [{ path: './lib' }]);
		const { hosts, state } = recorder(p), programs = [];
		const host = { ...ts.createSolutionBuilderHost(ts.sys, ts.createEmitAndSemanticDiagnosticsBuilderProgram, () => {}, () => {}), ...hosts[way], afterProgramEmitAndDiagnostics: program => programs.push(program.getProgram()) };
		const build = () => {
			programs.length = 0;
			ts.createSolutionBuilder(host, [`${p.root}/tsconfig.json`], {}).build();
			return state({ getSourceFiles: () => programs.flatMap(program => program.getSourceFiles()) });
		};
		answers[`${way} | solution builder | first`] = build();
		p.write('lib/b.ts', 'import "./c.js";\nexport const b = 2;\n');
		p.write('lib/c.ts', 'export {};\n');
		answers[`${way} | solution builder | lib/b.ts has an import`] = build();
	}
	fs.writeFileSync(path.join(dir, 'answers.json'), JSON.stringify(answers));
	process.exit(0);
}

const stockServer = process.env.STOCK_TSSERVER_PATH;
if (!stockServer) throw new Error('set STOCK_TSSERVER_PATH to the lib/tsserver.js of typescript@6');
const libDir = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib'));
const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-host-hears-imports-')));
const run = (name, lib) => {
	const dir = path.join(top, name);
	fs.mkdirSync(dir);
	const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', lib, dir], { encoding: 'utf8' });
	if (child.status !== 0) throw new Error(`${name}: exit ${child.status}\n${child.stderr}`);
	return JSON.parse(fs.readFileSync(path.join(dir, 'answers.json'), 'utf8'));
};
const stock = run('stock', path.dirname(stockServer)), tnb = run('tnb', libDir);
fs.rmSync(top, { recursive: true, force: true });

let failures = 0;
for (const [what, expected] of Object.entries(stock)) {
	const actual = tnb[what], problems = [];
	for (const f of new Set([...Object.keys(expected.known), ...Object.keys(actual.known)])) {
		const [want, got] = [expected, actual].map(({ known }) => JSON.stringify(known[f]) ?? 'never asked');
		if (want !== got) problems.push(`${f}: ${got}, stock ${want}`);
	}
	const more = actual.asked?.filter(f => !expected.asked.includes(f)) ?? [];
	if (more.length) problems.push(`asked about ${more.join(', ')} for nothing`);
	if (!problems.length) continue;
	failures++;
	console.log(`FAIL: ${what}\n${problems.map(p => `  ${p}`).join('\n')}`);
}
console.log(failures ? `FAIL: ${failures} of ${Object.keys(stock).length} programs differ` : `PASS: ${Object.keys(stock).length} programs, the host heard of the same imports as from stock`);
process.exit(failures ? 1 : 0);
