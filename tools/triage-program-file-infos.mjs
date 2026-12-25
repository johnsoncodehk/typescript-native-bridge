#!/usr/bin/env node
/**
 * Every file of a project's program has a ScriptInfo that belongs to the
 * project. tsserver relies on it in many places (`getScriptInfo(name)!`), and
 * so do plugins. Stock makes them while it reads the files for the program;
 * TypeScript 7 reads the files itself, and a file outside of the project's
 * folder that nobody had opened had none: the first `references` or `rename`
 * with a place in it failed with "Debug Failure", and one such file was enough
 * for `navto` to answer nothing at all.
 *
 * And a file that has left the program belongs to the project no more. So does a
 * library that the program does not have: tsserver asks every project that says
 * it has the file, and one failed at every request after that. The projects that
 * share a package are found by its ScriptInfo: the answer has the uses of both.
 *
 * A row is one request, at a time when only app/src/a.ts is open, and a file of
 * another project, without `scripthost`; the last ones come after steps that
 * change which files the program has. Every answer is stock's.
 *
 * Usage: node tools/triage-program-file-infos.mjs
 *   STOCK_TSSERVER_PATH: tsserver.js of a stock 6.0.3 (default: npm pack)
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

const a = 'import { zebraOut, ZebraI } from "../../shared/s";\nimport { zebraDep } from "dep";\nexport const zebraA: number = zebraOut(zebraDep);\nexport class K implements ZebraI { m() { return zebraA; } }\nexport type ZebraX = ActiveXObject;\n';
const other = 'export const zebraC: number = "";\nimport { zebraDep } from "dep";\nexport const zebraD = zebraDep;\n';
const files = {
	'app/tsconfig.json': '{"compilerOptions":{"strict":true,"types":[],"lib":["es5","scripthost"],"module":"esnext","moduleResolution":"bundler"},"include":["src"]}',
	'other/tsconfig.json': '{"compilerOptions":{"strict":true,"types":[],"lib":["es5"],"module":"esnext","moduleResolution":"bundler"},"include":["src"]}',
	'other/src/c.ts': other,
	'node_modules/dep/package.json': '{"name":"dep","types":"i.d.ts"}',
	'node_modules/dep/i.d.ts': 'export declare const zebraDep: number;\n',
	'app/src/a.ts': a,
	'app/src/b.ts': 'export const zebraB = 1;\n',
	'shared/s.ts': 'export function zebraOut(n: number) { return zebraIn(n); }\nfunction zebraIn(n: number) { return n; }\nexport interface ZebraI { m(): number }\n',
};

async function run(tsserverPath) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'program-files-'))), at = file => path.join(root, file);
	const write = (file, text) => {
		fs.mkdirSync(path.dirname(at(file)), { recursive: true });
		fs.writeFileSync(at(file), text);
	};
	const rows = [];
	try {
		for (const [file, text] of Object.entries(files)) write(file, text);
		await withTsserver({ tsserverPath, args: ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents', '--canUseWatchEvents'], env: tnbHarnessEnv() }, async ({ send }) => {
			const main = at('app/src/a.ts'), shared = at('shared/s.ts'), second = at('other/src/c.ts');
			/** The names and the files in the answer: a display text can be written in two ways. */
			const ask = async (label, command, args) => {
				let answer;
				try {
					const { success, body, message } = await send(command, args);
					answer = success ? [...new Set(JSON.stringify(body ?? null).match(/zebra\w+|[\w.-]+\/[\w.-]+\.ts(?=")/gi))].sort().join(' ') || JSON.stringify(body)?.slice(0, 80) : message.split('\n')[0];
				}
				catch (e) {
					answer = String(e.message ?? e).split('\n')[0];
				}
				rows.push([label, answer.replaceAll(root, '')]);
			};
			const errors = () => send('semanticDiagnosticsSync', { file: main });
			const edit = text => send('updateOpen', { changedFiles: [{ fileName: main, textChanges: [{ newText: text, start: { line: 1, offset: 1 }, end: { line: 1, offset: 1 + a.split('\n')[0].length } }] }] });
			await send('configure', { hostInfo: 'vscode', preferences: { excludeLibrarySymbolsInNavTo: true, allowRenameOfImportPath: true, includeInlayParameterNameHints: 'all', interactiveInlayHints: true } });
			await send('updateOpen', { openFiles: [{ file: second, fileContent: other, projectRootPath: root }, { file: main, fileContent: a, projectRootPath: root }] });
			await errors();
			const call = { file: main, line: 3, offset: 32 }, ofPackage = { file: main, line: 3, offset: 41 }, search = { searchValue: 'zebra', maxResultCount: 50 };
			await ask('navto', 'navto', { file: main, ...search });
			await ask('navto without a file', 'navto', search);
			await ask('references', 'references', call);
			await ask('rename', 'rename', call);
			await ask('references of a package', 'references', ofPackage);
			await ask('references of a library type', 'references', { file: main, line: 3, offset: 24 });
			await ask('definition', 'definitionAndBoundSpan', call);
			await ask('source definition', 'findSourceDefinition', call);
			await ask('implementation', 'implementation', { file: main, line: 4, offset: 28 });
			await ask('call hierarchy', 'prepareCallHierarchy', call);
			await ask('calls in the file outside', 'provideCallHierarchyIncomingCalls', { file: shared, line: 1, offset: 17 });
			await ask('highlights', 'documentHighlights', { ...call, filesToSearch: [main, shared] });
			await ask('references of the file outside', 'fileReferences', { file: shared });
			await ask('edits for renaming it', 'getEditsForFileRename', { oldFilePath: shared, newFilePath: at('shared/t.ts') });
			await ask('quick info in it', 'quickinfo', { file: shared, line: 1, offset: 17 });
			await ask('quick info in the package', 'quickinfo', { file: at('node_modules/dep/i.d.ts'), line: 1, offset: 23 });
			await ask('errors of it', 'semanticDiagnosticsSync', { file: shared });
			await ask('inlay hints that lead to it', 'provideInlayHints', { file: main, start: 0, length: a.length });

			await ask('references of a library that the other project does not have', 'references', { file: main, line: 5, offset: 23 });
			for (const letter of ['first', 'second']) {
				await send('updateOpen', { changedFiles: [{ fileName: second, textChanges: [{ newText: '/', start: { line: 4, offset: 1 }, end: { line: 4, offset: 1 } }] }] });
				await ask(`errors of the other project after the ${letter} letter`, 'semanticDiagnosticsSync', { file: second });
			}

			await edit('declare const zebraOut: any; type ZebraI = object;');
			await errors();
			await ask('it has left the program', 'quickinfo', { file: shared, line: 1, offset: 17 });
			await send('updateOpen', { changedFiles: [{ fileName: main, textChanges: [{ newText: a.split('\n')[0], start: { line: 1, offset: 1 }, end: { line: 1, offset: 51 } }] }] });
			await errors();
			await ask('it is back', 'references', call);
			await send('configure', { preferences: { excludeLibrarySymbolsInNavTo: false } });
			await send('updateOpen', { openFiles: [{ file: shared, fileContent: files['shared/s.ts'], projectRootPath: root }] });
			await send('updateOpen', { closedFiles: [second] });
			await ask('references of a package, the other project is closed', 'references', ofPackage);
			await send('updateOpen', { openFiles: [{ file: second, fileContent: other, projectRootPath: root }] });
			await ask('references of a package, the other project is open again', 'references', ofPackage);
			await ask('navto with the library, and a second file open', 'navto', { file: main, searchValue: 'ReadonlyArray', maxResultCount: 50 });
			await ask('references with it open', 'references', call);
		});
		return rows;
	}
	finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

function stockTsserver() {
	if (process.env.STOCK_TSSERVER_PATH) return process.env.STOCK_TSSERVER_PATH;
	const dir = path.join(os.tmpdir(), 'tnb-stock-6.0.3'), tsserver = path.join(dir, 'package', 'lib', 'tsserver.js');
	if (!fs.existsSync(tsserver)) {
		fs.mkdirSync(dir, { recursive: true });
		execSync('npm pack typescript@6.0.3 --silent && tar -xzf typescript-6.0.3.tgz', { cwd: dir, stdio: 'ignore' });
	}
	return tsserver;
}
const expected = await run(stockTsserver()), actual = await run(path.resolve(import.meta.dirname, '../lib/tsserver.js'));
let failed = 0;
expected.forEach(([label, answer], i) => {
	const ok = answer === actual[i][1];
	if (!ok) failed++;
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${answer.slice(0, 160)}${ok ? '' : `\n     tnb: ${actual[i][1].slice(0, 300)}`}`);
});
console.log(`program-file-infos: ${failed ? 'FAIL' : 'PASS'} (${expected.length - failed} of ${expected.length})`);
process.exit(failed ? 1 : 0);
