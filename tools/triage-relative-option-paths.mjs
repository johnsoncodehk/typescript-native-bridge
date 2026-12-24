#!/usr/bin/env node
/**
 * Witness: a path in the compiler options is relative to the host's current
 * directory, as in stock, and an output is named from `outDir` and
 * `declarationDir` as they are written. TypeScript makes the options of a
 * config absolute, but a tool that adds its own gives them as they are:
 * unplugin-dts (`vite-plugin-dts`) sets `outDir: '.'` and looks for its files
 * under the current directory. TNB resolved them against the directory of the
 * config and named the outputs with absolute paths, so it wrote no `.d.ts`.
 *
 * Each row is one option, given as an absolute path, relative to the current
 * directory, and relative to the config, which is then wrong. Compared with
 * stock: the files and errors of the program, the names that `emit` and
 * `getEmitOutput` give, and the files that a host writes. `baseUrl` and
 * `outFile` have no row, since TypeScript 7 has no such options.
 *
 * Usage: STOCK_TSSERVER_PATH=... node tools/triage-relative-option-paths.mjs
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const FILES = {
	'app/src/index.ts': "export { a } from './part';\n",
	'app/src/part.ts': 'export const a = [1].map(String);\n',
	'app/src/views/view.ts': "export { g } from './gen';\n",
	'app/generated/views/gen.ts': 'export const g = 1;\n',
	'app/src/mapped.ts': "export { b } from '#lib/b';\n",
	'app/lib/b.ts': 'export const b = 1;\n',
	'app/src/typed.ts': 'export const t: Marker = { m: 1 };\n',
	'app/roots/marker/index.d.ts': 'interface Marker { m: number }\n',
};
/** `at` writes a path in the folder `app` in one of the three forms. */
const ROWS = {
	outDir: ['index.ts', at => ({ outDir: at('dist') })],
	'outDir, the folder itself': ['index.ts', at => ({ outDir: at('.') })],
	'outDir, with slashes': ['index.ts', at => ({ outDir: `${at('dist')}/` })],
	declarationDir: ['index.ts', at => ({ declarationDir: at('types') })],
	'outDir and declarationDir': ['index.ts', at => ({ outDir: at('dist'), declarationDir: at('dist/types'), declarationMap: true })],
	rootDir: ['index.ts', at => ({ rootDir: at('src'), outDir: at('dist') })],
	tsBuildInfoFile: ['index.ts', at => ({ tsBuildInfoFile: at('info/build.json'), incremental: true })],
	'the build info in outDir': ['index.ts', at => ({ outDir: at('dist'), incremental: true })],
	typeRoots: ['typed.ts', at => ({ typeRoots: [at('roots')], types: ['marker'] })],
	pathsBasePath: ['mapped.ts', at => ({ paths: { '#lib/*': ['./lib/*'] }, pathsBasePath: at('.'), outDir: at('dist') })],
	'paths, no base': ['mapped.ts', at => ({ paths: { '#lib/*': [`${at('lib')}/*`] } })],
	'mapRoot and sourceRoot': ['index.ts', at => ({ mapRoot: at('maps'), sourceRoot: at('sources'), sourceMap: true })],
	rootDirs: ['views/view.ts', at => ({ rootDirs: [at('src'), at('generated')] })],
};
/** Rows where TNB answers another thing, and what it answers. */
const KNOWN = {
	// Stock compares absolute file names with a relative `rootDirs` as text, so the option does
	// nothing. TypeScript 7 takes only absolute ones, and TNB makes them absolute like the others.
	'rootDirs / from the current directory': 'rootDirs / absolute',
};

const libDir = process.argv[2];
if (libDir) {
	const ts = createRequire(import.meta.url)(path.join(libDir, 'typescript.js'));
	const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tnb-relative-option-paths-')).replace(/\\/g, '/');
	process.on('exit', () => {
		process.chdir(os.tmpdir());
		fs.rmSync(root, { recursive: true, force: true });
	});
	const answers = {};
	let count = 0;
	for (const [name, [file, make]] of Object.entries(ROWS)) {
		for (const [form, at] of Object.entries({
			absolute: (name, app) => path.posix.join(app, name),
			'from the current directory': name => path.posix.join('../app', name),
			'from the config': name => name,
		})) {
			const top = `${root}/${count++}`;
			const all = {
				...FILES,
				'cwd/readme': '',
				'app/tsconfig.json': JSON.stringify({
					compilerOptions: { target: 'es2022', module: 'esnext', moduleResolution: 'bundler', strict: true, declaration: true, types: [], lib: ['es5'] },
					files: [`src/${file}`],
				}),
			};
			for (const [name, text] of Object.entries(all)) {
				fs.mkdirSync(path.dirname(`${top}/${name}`), { recursive: true });
				fs.writeFileSync(`${top}/${name}`, text);
			}
			process.chdir(`${top}/cwd`);
			answers[`${name} / ${form}`] = answer(ts, top, make(name => at(name, `${top}/app`)), () => {
				const written = [];
				(function read(dir) {
					for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
						if (entry.isDirectory()) read(`${dir}/${entry.name}`);
						else if (!(path.relative(top, `${dir}/${entry.name}`).replace(/\\/g, '/') in all)) written.push(`${dir}/${entry.name}`);
					}
				})(top);
				return written.sort();
			});
		}
	}
	fs.writeFileSync(1, JSON.stringify(answers));
	process.exit();
}

function answer(ts, top, added, readWritten) {
	try {
		const cwd = `${top}/cwd`;
		const system = { ...ts.sys, getCurrentDirectory: () => cwd };
		const config = ts.getParsedCommandLineOfConfigFile(`${top}/app/tsconfig.json`, undefined, { ...system, onUnRecoverableConfigFileDiagnostic() {} });
		const options = { ...config.options, ...added, listEmittedFiles: true };
		const host = Object.assign((options.incremental ? ts.createIncrementalCompilerHost : ts.createCompilerHost)(options, options.incremental ? system : undefined), { getCurrentDirectory: () => cwd });
		const create = () => options.incremental
			? ts.createIncrementalProgram({ rootNames: config.fileNames, options, host })
			: ts.createProgram(config.fileNames, options, host);
		const program = create();
		const names = [];
		const { emittedFiles } = program.emit(undefined, fileName => names.push(fileName));
		create().emit();
		const service = ts.createLanguageService({
			getCompilationSettings: () => options,
			getScriptFileNames: () => config.fileNames,
			getScriptVersion: () => '1',
			getScriptSnapshot: fileName => ts.ScriptSnapshot.fromString(fs.readFileSync(fileName, 'utf8')),
			getCurrentDirectory: () => cwd,
			getDefaultLibFileName: ts.getDefaultLibFilePath,
			fileExists: ts.sys.fileExists,
			readFile: ts.sys.readFile,
			directoryExists: ts.sys.directoryExists,
		});
		return JSON.stringify({
			// Stock names a file as the option that led to it does; TypeScript 7 has absolute names.
			files: program.getSourceFiles().map(file => path.posix.resolve(cwd, file.fileName)).filter(name => name.startsWith(top)).sort(),
			errors: [...program.getOptionsDiagnostics(), ...program.getSemanticDiagnostics()].map(d => d.code).sort(),
			names: names.sort(),
			emittedFiles: emittedFiles.sort(),
			getEmitOutput: config.fileNames.flatMap(fileName => service.getEmitOutput(fileName).outputFiles.map(file => file.name)).sort(),
			written: readWritten(),
		}).replaceAll(top, '');
	} catch (error) {
		return `throws ${error.message}`.replaceAll(top, '');
	}
}

function run(directory) {
	const child = spawnSync(process.execPath, [import.meta.filename, directory], { encoding: 'utf8', maxBuffer: 1 << 26 });
	if (!child.stdout.startsWith('{')) throw new Error(`${directory}: ${child.stderr}`);
	return JSON.parse(child.stdout);
}

if (!process.env.STOCK_TSSERVER_PATH) throw new Error('set STOCK_TSSERVER_PATH to a stock TypeScript 6 lib/tsserver.js');
const stock = run(path.dirname(process.env.STOCK_TSSERVER_PATH));
const tnb = run(path.resolve(import.meta.dirname, '..', 'lib'));
let failed = 0;
for (const [name, answer] of Object.entries(stock)) {
	const expected = name in KNOWN ? stock[KNOWN[name]] : answer;
	if (tnb[name] === expected && !(name in KNOWN && answer === expected)) continue;
	failed++;
	console.log(`FAIL ${name}\n  expected ${expected}\n  TNB      ${tnb[name]}${name in KNOWN ? `\n  stock    ${answer}` : ''}`);
}
console.log(`${Object.keys(stock).length} programs, ${failed} differ from stock`);
process.exit(failed ? 1 : 0);
