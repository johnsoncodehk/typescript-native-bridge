#!/usr/bin/env node
/**
 * One process, two copies of the package: an ESLint or an editor that loads
 * `typescript` from two packages of a repository.
 *
 * Copies of one release share the bridge and both answer. A copy of another
 * release is refused with both versions in the message: it speaks another
 * wire format, and Go does not support a second runtime in the process
 * (golang/go#65050). It used to answer from the other release's bridge, or to
 * throw far from the cause (`getCurrentLanguageServerSnapshot is not a
 * function`). What needs no program goes on to work in it, and the first copy
 * is not disturbed.
 *
 * Usage: node tools/triage-two-versions.mjs
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
// The package of the bundle: CI runs the tools from a copy whose lib/ is a link.
const repoRoot = path.dirname(fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib')));
const { version, ...pkg } = require(path.join(repoRoot, 'package.json'));
const otherVersion = '0.0.0-another-release';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-two-versions-'));
let failures = 0;
function check(label, ok, got) {
	console.log(`${ok ? 'ok' : 'FAIL'} ${label}${ok ? '' : `: ${got}`}`);
	if (!ok) failures++;
}

/** The package as another install directory has it: its bundle is a file of its own, what the bundle reads is linked. */
function copyOfThePackage(name, version) {
	const root = path.join(dir, name);
	fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
	fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ ...pkg, version }));
	for (const file of fs.readdirSync(path.join(repoRoot, 'lib'))) {
		if (file.endsWith('.d.ts')) fs.symlinkSync(path.join(repoRoot, 'lib', file), path.join(root, 'lib', file));
	}
	fs.copyFileSync(path.join(repoRoot, 'lib', 'typescript.js'), path.join(root, 'lib', 'typescript.js'));
	for (const name of ['native', 'vendor']) fs.symlinkSync(path.join(repoRoot, name), path.join(root, name), 'junction');
	return require(path.join(root, 'lib', 'typescript.js'));
}

let projects = 0;
/** The errors of a new project, or the exception. */
function errorsOf(ts) {
	const cwd = path.join(dir, `project${projects++}`);
	fs.mkdirSync(cwd);
	fs.writeFileSync(path.join(cwd, 'a.ts'), 'export const a: string = 1;\n');
	const configFile = path.join(cwd, 'tsconfig.json');
	fs.writeFileSync(configFile, JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], lib: ['es5'] }, files: ['a.ts'] }));
	try {
		const parsed = ts.getParsedCommandLineOfConfigFile(configFile, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: d => { throw new Error(String(d.messageText)); } });
		const program = ts.createProgram(parsed.fileNames, parsed.options, ts.createCompilerHost(parsed.options));
		return program.getSemanticDiagnostics().map(d => d.code).join();
	}
	catch (error) {
		return `threw: ${error.message}`;
	}
}

try {
	const first = require(path.join(repoRoot, 'lib', 'typescript.js'));
	const same = copyOfThePackage('same', version);
	const other = copyOfThePackage('other', otherVersion);
	let got = errorsOf(first);
	check('the first copy answers', got === '2322', got);
	got = errorsOf(same);
	check('a copy of the same release answers', got === '2322', got);
	got = errorsOf(other);
	check('a copy of another release is refused with both versions', got.startsWith('threw: ') && got.includes(version) && got.includes(otherVersion), got);
	got = other.transpile('const a: number = 1;');
	check('it still transpiles', got.includes('const a = 1;'), got);
	got = errorsOf(first);
	check('the first copy still answers', got === '2322', got);
}
finally {
	fs.rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? 'FAIL' : 'PASS');
process.exit(failures ? 1 : 0);
