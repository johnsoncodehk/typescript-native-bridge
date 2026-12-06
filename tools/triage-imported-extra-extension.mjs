#!/usr/bin/env node
/**
 * Witness for a language-plugin extension discovered only through module
 * resolution (issue #128).
 *
 * `runTsc` (@volar/typescript, vue-tsc's driver) registers its extensions by
 * editing the compiler text before it runs. One child per shape it has used,
 * applied to typescript.js the way runTsc applies it to _tsc.js:
 * - `tables` (up to 2.4.30): `.vue` spliced into the TS extension tables;
 * - `getSupportedExtensions` (2.4.32+): an extension kept on emit is no TS
 *   extension, only an input one — `getSupportedExtensions` is wrapped to add
 *   it as a Deferred `extraFileExtensions` entry.
 * The config lists only `main.ts`; `Component.vue` must enter the program
 * through the import and produce no diagnostics. Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '..');
const ext = '.vue';

const shapes = {
	tables: text => edit(text, /supportedTSExtensions = .*(?=;)/, s => `${s}.map((group, i) => i === 0 ? group.splice(0, 0, "${ext}") && group : group)`),
	getSupportedExtensions: text => edit(text, /function getSupportedExtensions\(options, extraFileExtensions\) {/, s => `function getSupportedExtensions(options, extraFileExtensions) {
	return _getSupportedExtensions(options, [...(extraFileExtensions || []), { extension: "${ext}", isMixedContent: true, scriptKind: 7 }]);
}
${s.replace('getSupportedExtensions', '_getSupportedExtensions')}`),
};

function edit(text, search, replace) {
	const next = text.replace(search, replace);
	if (next === text) throw new Error(`runTsc edit no longer applies: ${search}`);
	return next;
}

if (process.argv[2] === '--child') {
	const [, , , shape, fixture] = process.argv;
	const { Module } = await import('node:module');
	// Compiled in place of the module, so take the path require() would load
	// it from: the bundle finds its package relative to its real location.
	const tsPath = fs.realpathSync(path.join(repoRoot, 'lib', 'typescript.js'));
	const m = new Module(tsPath);
	m.filename = tsPath;
	m.paths = Module._nodeModulePaths(path.dirname(tsPath));
	m._compile(shapes[shape](fs.readFileSync(tsPath, 'utf8')), tsPath);
	const ts = m.exports;
	const parsed = ts.getParsedCommandLineOfConfigFile(path.join(fixture, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
	const program = ts.createProgram(parsed.fileNames, parsed.options);
	const diagnostics = ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
	const hasComponent = program.getSourceFiles().some(file => path.resolve(file.fileName) === path.join(fixture, 'Component.vue'));
	console.log(JSON.stringify({ hasComponent, diagnostics }));
	process.exit(0);
}

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-imported-extra-extension-'));
fs.writeFileSync(path.join(fixture, 'main.ts'), "import component from './Component.vue';\ncomponent.message;\n");
fs.writeFileSync(path.join(fixture, 'Component.vue'), "export default { message: 'hello' };\n");
fs.writeFileSync(path.join(fixture, 'tsconfig.json'), JSON.stringify({
	compilerOptions: {
		module: 'esnext',
		moduleResolution: 'bundler',
		noEmit: true,
		strict: true,
	},
	files: ['main.ts'],
}));

let failed = false;
for (const shape of Object.keys(shapes)) {
	const child = spawnSync(process.execPath, [import.meta.filename, '--child', shape, fixture], { encoding: 'utf8' });
	let result;
	try {
		result = JSON.parse(child.stdout.trim().split('\n').at(-1));
	} catch {
		console.error(`FAIL [${shape}]: child exited ${child.status}\n${child.stdout}${child.stderr}`);
		failed = true;
		continue;
	}
	if (!result.hasComponent || result.diagnostics.length) {
		console.error(`FAIL [${shape}]: imported ${ext} was not fully loaded (program member: ${result.hasComponent})`);
		for (const diagnostic of result.diagnostics) console.error(`  ${diagnostic}`);
		failed = true;
	} else {
		console.log(`PASS [${shape}]: imported ${ext} joined the program without being a configured root`);
	}
}
fs.rmSync(fixture, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
