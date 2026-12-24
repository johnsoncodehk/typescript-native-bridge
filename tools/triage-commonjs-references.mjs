#!/usr/bin/env node
// References and highlights on `module` and `exports` in a CommonJS file of a project with a config. Every such search
// ended with "Debug Failure. Unexpected symbol": TypeScript 7 marks the two as ModuleExports, TypeScript 6 as Transient.
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const ts = createRequire(import.meta.url)('../lib/typescript.js');
const files = {
	'module.js': 'module.exports.x = 1;\nmodule.exports.y = module.exports.x;\n',
	'exports.js': 'exports.x = 1;\nexports.y = exports.x;\n',
	'assigned.js': 'function f() {}\nmodule.exports = { f };\nconst own = module.exports;\n',
};
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-commonjs-references-')));
for (const name in files) fs.writeFileSync(path.join(dir, name), files[name]);
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { allowJs: true, checkJs: true, noEmit: true, types: [], lib: ['es5'], module: 'nodenext' }, include: ['*.js'] }));
const { fileNames, options } = ts.getParsedCommandLineOfConfigFile(path.join(dir, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
const service = ts.createLanguageService({
	...ts.sys,
	useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
	getScriptFileNames: () => fileNames,
	getScriptVersion: () => '0',
	getScriptSnapshot: fileName => ts.ScriptSnapshot.fromString(ts.sys.readFile(fileName)),
	getCurrentDirectory: () => dir,
	getCompilationSettings: () => options,
	getDefaultLibFileName: ts.getDefaultLibFilePath,
});
let failed = 0;
for (const name in files) {
	const fileName = fileNames.find(f => path.basename(f) === name);
	for (const word of ['module', 'exports']) {
		// All of one word in a file are the same thing.
		const all = [...files[name].matchAll(new RegExp(`\\b${word}\\b`, 'g'))].map(m => m.index);
		for (const position of all) {
			for (const [question, ask] of Object.entries({
				references: () => service.getReferencesAtPosition(fileName, position),
				highlights: () => service.getDocumentHighlights(fileName, position, [fileName])?.flatMap(h => h.highlightSpans),
			})) {
				let got;
				try { got = (ask() ?? []).map(r => r.textSpan.start).sort((a, b) => a - b).join(' '); } catch (e) { got = String(e.message).slice(0, 70); }
				if (got === all.join(' ')) continue;
				failed++;
				console.error(`FAIL ${name}: ${question} of \`${word}\` at ${position}\n  want ${all.join(' ')}\n  got  ${got}`);
			}
		}
	}
}
service.dispose();
fs.rmSync(dir, { recursive: true });
console.log(failed ? `${failed} wrong` : 'PASS');
process.exit(failed ? 1 : 0);
