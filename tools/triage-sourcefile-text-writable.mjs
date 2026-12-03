#!/usr/bin/env node
// Issue #88: Volar writes SourceFile.text when restoring the source prefix.
// Exercise its real transform on both the isolated property contract and
// native-decoded files across edits; the generated suffix must survive.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveVolarRoot } from './volar-root.mjs';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '..');
const { RemoteSourceFile } = require(path.join(repoRoot, 'vendor/native-preview/dist/api/node/node.js'));
const volarRequire = createRequire(path.join(resolveVolarRoot(), 'packages/tsc/package.json'));
const { fillSourceFileText } = volarRequire('@volar/typescript/lib/node/transform.js');

function fill(sourceFile, prefix) {
	const serviceScript = { code: {}, preventLeadingOffset: false };
	const sourceScript = {
		targetIds: new Set(),
		snapshot: { getText: () => prefix, getLength: () => prefix.length },
		generated: {
			root: {},
			languagePlugin: { typescript: { getServiceScript: () => serviceScript } },
		},
	};
	fillSourceFileText({ scripts: {
		get: () => sourceScript,
		fromVirtualCode: () => sourceScript,
	} }, sourceFile);
}

const isolated = Object.create(RemoteSourceFile.prototype);
Object.defineProperty(isolated, 'fileName', { value: '/source.foo' });
isolated._cachedText = 'generated suffix';
fill(isolated, 'original!');
assert.equal(isolated.text, 'original! suffix');
isolated.text = '';
assert.equal(isolated.text, '');
isolated.text = 'rewritten';
assert.equal(isolated.text, 'rewritten');

const ts = require(path.join(repoRoot, 'lib/typescript.js'));
const { Program } = require(path.join(repoRoot, 'vendor/native-preview/dist/api/sync/api.js'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-text-writable-'));
const fileName = path.join(dir, 'main.ts');
const configFilePath = path.join(dir, 'tsconfig.json');
const options = { strict: true, noEmit: true, types: [], configFilePath };
const getSourceFile = Program.prototype.getSourceFile;
let remote;
Program.prototype.getSourceFile = function (file) {
	const sf = getSourceFile.call(this, file);
	if (sf?.fileName === fileName) remote = sf;
	return sf;
};
try {
	fs.writeFileSync(configFilePath, JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, files: ['main.ts'] }));
	fs.writeFileSync(fileName, 'export const value: string = "ok";\n');
	let previous;
	for (const value of ['"ok"', '123', '"fixed"']) {
		const text = `export const value: string = ${value};\n`;
		const base = ts.createCompilerHost(options);
		const host = {
			...base,
			getScriptSnapshot: file => file === fileName ? ts.ScriptSnapshot.fromString(text) : undefined,
			getScriptVersion: () => value,
		};
		remote = undefined;
		const program = ts.createProgram({ rootNames: [fileName], options, host });
		const sourceFile = program.getSourceFile(fileName);
		program.getTypeChecker().getTypeAtLocation(sourceFile.statements[0].declarationList.declarations[0].name);
		assert.ok(remote instanceof RemoteSourceFile, 'exercise a native-decoded SourceFile');
		assert.notEqual(remote, previous, 'an edit must replace the decoded file');
		assert.equal(remote.text, text, 'new generation must carry the edited text');
		fill(remote, '/*source*/');
		assert.equal(remote.text, '/*source*/' + text.substring(10));
		assert.deepEqual(program.getSemanticDiagnostics().map(d => d.code), value === '123' ? [2322] : []);
		previous = remote;
	}
	console.log('PASS: SourceFile.text assignment, Volar prefix restoration and native edit generations');
} finally {
	Program.prototype.getSourceFile = getSourceFile;
	fs.rmSync(dir, { recursive: true, force: true });
}
