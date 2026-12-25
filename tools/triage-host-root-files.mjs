#!/usr/bin/env node
/**
 * Witness: the root files of a program are the ones that the host names,
 * whatever the config lists.
 *
 * - The config lists none: `"files": []`, as the root `tsconfig.json` of a Vite
 *   template with its `references`, or an `include` that matches nothing. TNB
 *   passed over the host's files for such a config, and the program was empty,
 *   without an error.
 * - The config lists more. A file that the host leaves out was in the program all
 *   the same, with its errors and its globals.
 * - The config lists others. The first program of a config left out the host's
 *   files and with them their errors: a file that is not there (TS6053), one
 *   that TypeScript does not read (TS6054), JavaScript without `allowJs` (TS6504).
 *
 * Compared with stock for `createProgram`, a watch over files, a watch over the
 * config and a language service: root files, files and errors, among them those
 * of the config itself (TS18002, TS18003). The language service also changes its
 * files and answers requests in them. Two programs of a config are made, since
 * the first one of a process starts from nothing. A program without a config is
 * the control.
 *
 * Usage: STOCK_TSSERVER_PATH=... node tools/triage-host-root-files.mjs
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const FILES = {
	'main.ts': "import { part } from './part';\nexport const main: string = part;\n",
	'part.ts': 'export const part = 1;\n',
	'other.ts': "import { shared } from './app/shared';\nexport const other: string = shared;\n",
	'globals.d.ts': 'declare const fromGlobals: number;\n',
	'uses.ts': 'export const uses: string = fromGlobals;\n',
	'App.vue': '<template></template>\n',
	'script.js': 'export {};\n',
	'app/shared.ts': 'export const shared = 1;\n',
	'app/tsconfig.json': '{ "compilerOptions": { "composite": true, "types": [], "lib": ["es5"] }, "files": ["shared.ts"] }',
};
const CONFIGS = {
	'"files": []': { files: [] },
	'"files": [] with references': { files: [], references: [{ path: './app' }] },
	'"include" of nothing': { include: ['none'] },
	'"include": []': { include: [] },
	'"files" with others': { files: ['part.ts'] },
	'"include" of all': { include: ['*'] },
};

const libDir = process.argv[2];
if (libDir) {
	const ts = createRequire(import.meta.url)(path.join(libDir, 'typescript.js'));
	const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tnb-host-root-files-')).replace(/\\/g, '/');
	process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
	const answers = {};
	let count = 0;
	for (const [name, config] of Object.entries(CONFIGS)) {
		const dir = `${root}/${count++}`;
		const all = { ...FILES, 'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'es2022', module: 'esnext', moduleResolution: 'bundler', strict: true, noEmit: true, types: [], lib: ['es5'] }, ...config }) };
		for (const [file, text] of Object.entries(all)) {
			fs.mkdirSync(path.dirname(`${dir}/${file}`), { recursive: true });
			fs.writeFileSync(`${dir}/${file}`, text);
		}
		for (const [question, ask] of Object.entries(questions(ts, dir))) {
			let answer;
			try {
				answer = ask();
			} catch (error) {
				answer = `throws ${error.message}`;
			}
			answers[`${name} / ${question}`] = JSON.stringify(answer).replaceAll(dir, '');
		}
	}
	fs.writeFileSync(1, JSON.stringify(answers));
	process.exit();
}

function questions(ts, dir) {
	const config = `${dir}/tsconfig.json`;
	const parse = () => ts.getParsedCommandLineOfConfigFile(config, undefined, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
	const inDir = names => names.map(name => `${dir}/${name}`);
	const text = d => `${d.file ? path.basename(d.file.fileName) : ''} TS${d.code}`;
	const read = program => {
		const own = program.getSourceFiles().filter(file => file.fileName.startsWith(dir));
		return {
			roots: [...program.getRootFileNames()].sort(),
			files: own.map(file => file.fileName).sort(),
			errors: [program.getConfigFileParsingDiagnostics(), program.getOptionsDiagnostics(), program.getGlobalDiagnostics(), program.getSyntacticDiagnostics(), program.getSemanticDiagnostics()].map(list => list.map(text).sort()),
		};
	};
	const create = (names, { options, projectReferences, errors }) => read(ts.createProgram({
		rootNames: inDir(names), options, projectReferences, configFileParsingDiagnostics: errors, host: ts.createCompilerHost(options),
	}));
	const watch = (...input) => {
		const none = () => ({ close() {} });
		const system = { ...ts.sys, watchFile: none, watchDirectory: none, setTimeout() {}, clearTimeout() {} };
		const reported = [];
		const report = d => reported.push(text(d));
		const host = ts.createWatchCompilerHost(...input, system, ts.createEmitAndSemanticDiagnosticsBuilderProgram, report, () => {});
		const program = ts.createWatchProgram(host).getCurrentProgram().getProgram();
		return { ...read(program), reported: reported.sort() };
	};
	const GLOBALS = ['globals.d.ts', 'uses.ts'];
	return {
		'the first program, with files that it cannot take': () => create(['main.ts', ...GLOBALS, 'missing.ts', 'App.vue', 'script.js'], parse()),
		createProgram: () => create(['main.ts'], parse()),
		'createProgram again': () => create(['main.ts'], parse()),
		'createProgram with other files': () => create(['other.ts', ...GLOBALS], parse()),
		'createProgram without files': () => create([], parse()),
		'createProgram with a file, and without the one that has its globals': () => create(['uses.ts'], parse()),
		'a watch over files': () => watch(inDir(['main.ts', ...GLOBALS]), parse().options),
		'a watch over the config': () => watch(config, undefined),
		'a language service': () => {
			const { options, projectReferences, errors } = parse();
			let names = [];
			const edited = {};
			const service = ts.createLanguageService({
				getCompilationSettings: () => options,
				getProjectReferences: () => projectReferences,
				getScriptFileNames: () => inDir(names),
				getScriptVersion: fileName => edited[fileName] ?? '1',
				getScriptSnapshot: fileName => ts.sys.fileExists(fileName) ? ts.ScriptSnapshot.fromString(edited[fileName] ?? ts.sys.readFile(fileName)) : undefined,
				getCurrentDirectory: () => dir,
				getDefaultLibFileName: ts.getDefaultLibFilePath,
				getConfigFileParsingDiagnostics: () => errors,
				fileExists: ts.sys.fileExists,
				readFile: ts.sys.readFile,
				directoryExists: ts.sys.directoryExists,
			});
			const seen = [read(service.getProgram())];
			for (const next of [['main.ts'], ['main.ts', ...GLOBALS], ['uses.ts'], ['other.ts']]) {
				names = next;
				seen.push(read(service.getProgram()));
			}
			const [main, part] = inDir(['main.ts', 'part.ts']);
			names = ['main.ts'];
			edited[main] = "import { part } from './part';\nexport const main: boolean = part;\npar\n";
			seen.push(read(service.getProgram()), {
				hover: ts.displayPartsToString(service.getQuickInfoAtPosition(main, edited[main].indexOf('main'))?.displayParts),
				definition: service.getDefinitionAtPosition(main, edited[main].lastIndexOf('part'))?.map(({ fileName, textSpan }) => [fileName, textSpan]),
				references: service.findReferences(part, FILES['part.ts'].indexOf('part'))?.flatMap(({ references }) => references.map(({ fileName, textSpan }) => [fileName, textSpan])),
				referencesOfKeyword: String(service.findReferences(part, FILES['part.ts'].indexOf('export'))),
				completion: service.getCompletionsAtPosition(main, edited[main].length - 1, undefined)?.entries.filter(({ name }) => name === 'part').length,
			});
			return seen;
		},
		'without a config': () => {
			const { options: { configFilePath, configFile, ...options }, ...rest } = parse();
			return create(['main.ts'], { ...rest, options });
		},
	};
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
	if (tnb[name] === answer) continue;
	failed++;
	console.log(`FAIL ${name}\n  stock ${answer}\n  TNB   ${tnb[name]}`);
}
console.log(`${Object.keys(stock).length} questions, ${failed} answered differently`);
process.exit(failed ? 1 : 0);
