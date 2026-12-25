#!/usr/bin/env node
/**
 * A file that is deleted while its version stays the same, in a plain language
 * service, compared with stock TypeScript.
 *
 * Many hosts count a version up when an editor changes a file, and never when
 * the disk does. Stock asks the host for the snapshot of every file each time it
 * makes a program, and a host has none of a file that is gone, whatever the
 * version is. TNB asks less, because most hosts read the disk for a snapshot,
 * so it has to see by itself that a file is gone.
 *
 * Another file is edited after each deletion. The deleted file is a root, a file
 * that the edited file imports, one that only other files import, and one of a
 * package.
 *
 * Usage: STOCK_TSSERVER_PATH=<typescript@6 lib/tsserver.js> node tools/triage-gone-files.mjs
 * TNB_LIB=<typescript.js> asks another build. Exit: 0 = PASS, 1 = FAIL.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const require = createRequire(import.meta.url);
const tnb = require(process.env.TNB_LIB ?? path.join(import.meta.dirname, '../lib/typescript.js'));
const stock = require(process.env.STOCK_TYPESCRIPT_PATH
	?? (process.env.STOCK_TSSERVER_PATH ? path.join(path.dirname(process.env.STOCK_TSSERVER_PATH), 'typescript.js') : '/tmp/stock-ts-p3/package/lib/typescript.js'));

const files = {
	'tsconfig.json': '{ "files": [] }',
	'edited.ts': "import { near } from './near';\nexport const a: string = near;\n",
	'near.ts': 'export const near = 1;\n',
	'other.ts': "import { far } from './sub/far';\nimport { pkg } from 'pkg';\nexport const b: string = far, c: string = pkg;\n",
	'sub/far.ts': 'export const far = 1;\n',
	'node_modules/pkg/index.d.ts': 'export const pkg: number;\n',
	'globals.d.ts': 'declare const inRoot: number;\n',
	'uses.ts': 'const d: string = inRoot;\n',
};
const roots = ['edited.ts', 'other.ts', 'globals.d.ts', 'uses.ts'], deleted = ['near.ts', 'sub/far.ts', 'node_modules/pkg/index.d.ts', 'globals.d.ts'];

function run(ts) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-gone-files-'))).replace(/\\/g, '/'), at = name => `${dir}/${name}`;
	for (const [name, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(at(name)), { recursive: true });
		fs.writeFileSync(at(name), text);
	}
	const options = { configFilePath: at('tsconfig.json'), strict: true, noEmit: true, types: [], lib: ['lib.es5.d.ts'], module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler };
	let edits = 0;
	const service = ts.createLanguageService({
		...ts.sys,
		useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
		getCompilationSettings: () => options,
		getCurrentDirectory: () => dir,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
		getScriptFileNames: () => roots.map(at),
		getScriptVersion: file => file === at('edited.ts') ? String(edits) : '1',
		getScriptSnapshot(file) {
			const text = ts.sys.readFile(file);
			return text === undefined ? undefined : ts.ScriptSnapshot.fromString(file === at('edited.ts') ? `${text}export const edit = ${edits};\n` : text);
		},
	});
	const look = () => {
		const program = service.getProgram();
		return [
			...roots.map(name => `${name}: ${program.getSourceFile(at(name)) ? service.getSemanticDiagnostics(at(name)).map(d => d.code).join() || 'no errors' : 'not there'}`),
			`files: ${program.getSourceFiles().map(f => f.fileName).filter(f => f.startsWith(dir)).map(f => f.slice(dir.length + 1)).sort().join()}`,
		].join('; ');
	};
	const seen = [['at first', look()]];
	for (const name of deleted) {
		fs.unlinkSync(at(name));
		edits++;
		seen.push([`${name} deleted`, look()]);
	}
	service.dispose();
	fs.rmSync(dir, { recursive: true, force: true });
	return seen;
}

const want = run(stock), got = run(tnb);
let failed = 0;
want.forEach(([step, answer], i) => {
	if (got[i][1] === answer) return console.log(`ok   ${step}: ${answer}`);
	failed++;
	console.log(`FAIL ${step}:\n  ${got[i][1]}\n  stock: ${answer}`);
});
console.log(failed ? `FAIL: ${failed}` : 'PASS');
process.exitCode = failed ? 1 : 0;
