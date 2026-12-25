#!/usr/bin/env node
/**
 * What a program tells about all of its files comes with one request, not with
 * one for each file. `vue-tsc -b` on a new Vue project asked for the version of
 * its 350 declaration files one by one, each with the whole text of the file:
 * 0.6 s for 0.5 s, and 75 MB more memory, with no wrong answer to see.
 *
 * Each cell runs twice, with few declaration files and with many. The second
 * run may send some requests more (texts come in portions that grow), but not
 * one for each file more.
 *
 * Not counted: what the caller itself asks about one file at a time. A watch
 * program asks for the errors of each file that a change affects, and a build
 * whether a file is from a library.
 *
 * Usage: node tools/triage-requests-by-size.mjs [cell]
 * TNB_LIB=<typescript.js> asks another build. Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const FEW = 10, MANY = 90, MORE = 12, OF_ONE_FILE = ['getSemanticDiagnostics', 'getSourceFileMetadata'];
const lib = path.dirname(fs.realpathSync(process.env.TNB_LIB ?? path.join(import.meta.dirname, '../lib/typescript.js')));

const noEmit = { noEmit: true }, tsBuildInfoFile = './out.tsbuildinfo';
const builds = {
	'tsc -b': noEmit,
	'tsc -b, errors kept': { ...noEmit, tsBuildInfoFile },
	'tsc -b, incremental': { ...noEmit, tsBuildInfoFile, incremental: true },
	'tsc -b, composite': { tsBuildInfoFile, composite: true, outDir: 'out' },
};
/** What tools ask a program for each of its files. */
const readAll = program => {
	for (const file of program.getSourceFiles()) void [file.version, file.text.length, file.impliedNodeFormat, file.isDeclarationFile, file.languageVersion];
	return program.getSemanticDiagnostics().length;
};
const uses = {
	createProgram(ts, { fileNames, options }) {
		const host = ts.createIncrementalCompilerHost(options), first = ts.createProgram({ rootNames: fileNames, options, host });
		return readAll(first) + readAll(ts.createProgram({ rootNames: fileNames, options, host, oldProgram: first }));
	},
	'language service'(ts, { fileNames, options }, config) {
		let edits = 0;
		const text = file => ts.sys.readFile(file) + (file.endsWith('main.ts') ? `export const edit${edits} = 1;` : '');
		const service = ts.createLanguageService({
			...ts.sys, useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames, getCompilationSettings: () => options, getCurrentDirectory: () => path.dirname(config), getDefaultLibFileName: ts.getDefaultLibFilePath,
			getScriptFileNames: () => fileNames, getScriptVersion: file => file.endsWith('main.ts') ? String(edits) : '1', getScriptSnapshot: file => ts.sys.fileExists(file) ? ts.ScriptSnapshot.fromString(text(file)) : undefined,
		});
		let errors = 0;
		for (; edits < 2; edits++) errors += readAll(service.getProgram());
		return errors;
	},
	createWatchProgram(ts, _parsed, config) {
		const host = ts.createWatchCompilerHost(config, { noEmit: true }, ts.sys, ts.createSemanticDiagnosticsBuilderProgram, () => {}, () => {}), watch = ts.createWatchProgram(host);
		const errors = readAll(watch.getProgram().getProgram());
		watch.close();
		return errors;
	},
};

if (process.argv[2] === '--use') {
	const [, , , name, config] = process.argv, ts = createRequire(import.meta.url)(path.join(lib, 'typescript.js'));
	const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(config, ts.sys.readFile).config, ts.sys, path.dirname(config), {}, config);
	console.log(`errors ${uses[name](ts, parsed, config)}`);
	process.exit(0);
}

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-requests-by-size-')));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

function requests(name, files) {
	const at = path.join(dir, `${name.replace(/\W+/g, '-')}-${files}`), config = path.join(at, 'tsconfig.json'), log = path.join(at, 'requests.log');
	fs.mkdirSync(path.join(at, 'types'), { recursive: true });
	const names = Array.from({ length: files }, (_, i) => `T${i}`);
	for (const n of names) fs.writeFileSync(path.join(at, `types/${n}.d.ts`), `export interface ${n} { readonly name: '${n}' }\n`);
	fs.writeFileSync(path.join(at, 'main.ts'), names.map(n => `import type { ${n} } from './types/${n}';\n`).join('') + `export type All = ${names.join(' | ')};\nexport const wrong: number = '';\n`);
	fs.writeFileSync(config, JSON.stringify({ compilerOptions: { module: 'esnext', moduleResolution: 'bundler', target: 'es2022', lib: ['es5'], strict: true, types: [], ...builds[name] }, include: ['main.ts'] }));
	const args = name in builds ? [path.join(lib, 'tsc.js'), '-b', at, '--pretty', 'false'] : [import.meta.filename, '--use', name, config];
	const { stdout, stderr } = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000, env: { ...process.env, TNB_TRACE_RPC: '1', TNB_TRACE_RPC_FILE: log } });
	if (!/TS2322|^errors [1-9]/m.test(stdout)) throw new Error(`${name}: the error of main.ts is not told\n${stdout}${stderr}`);
	const counts = new Map();
	for (const [, method] of fs.readFileSync(log, 'utf8').matchAll(/ ENTER .*?(\S+)$/gm)) {
		if (!OF_ONE_FILE.includes(method)) counts.set(method, (counts.get(method) ?? 0) + 1);
	}
	return counts;
}

let failed = 0;
for (const name of [...Object.keys(builds), ...Object.keys(uses)]) {
	if (process.argv[2] && process.argv[2] !== name) continue;
	const few = requests(name, FEW), many = requests(name, MANY), sum = counts => [...counts.values()].reduce((a, b) => a + b, 0);
	const grown = [...many].filter(([method, n]) => n > (few.get(method) ?? 0)).map(([method, n]) => `${method} ${few.get(method) ?? 0} -> ${n}`);
	const ok = sum(many) - sum(few) <= MORE;
	if (!ok) failed++;
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${sum(few)} requests with ${FEW} files, ${sum(many)} with ${MANY}${grown.length ? ` (${grown.join(', ')})` : ''}`);
}
console.log(failed ? `FAIL: ${failed}` : 'PASS');
process.exitCode = failed ? 1 : 0;
