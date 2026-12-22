#!/usr/bin/env node
/**
 * Witness: files a client opens before they are on disk belong to the
 * configured project whose include matches them, each one from its open on, as
 * in TypeScript 7 (its overlay lists open files in their directory; stock
 * tsserver takes none of them). For a file whose text a plugin serves itself
 * (Volar's `.vue`), only the first was in the project: tsserver found the right
 * project for the later ones, but nothing had attached them to it, so they
 * went to an inferred project without the options and types of tsconfig.json.
 * Closing an unsaved file takes it out again.
 *
 * Usage: node tools/triage-unsaved-plugin-files.mjs
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-unsaved-')));
const write = (name, text) => {
	fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
	fs.writeFileSync(path.join(dir, name), text);
};
write('tsconfig.json', '{ "compilerOptions": { "strict": true }, "include": ["src"] }');
write('src/main.ts', 'export {};\n');
write('node_modules/serves-text/package.json', '{ "name": "serves-text", "version": "1.0.0", "main": "index.js" }');
write('node_modules/serves-text/index.js', `module.exports = ({ typescript: ts }) => ({
	create(info) {
		const host = info.languageServiceHost;
		const read = host.getScriptSnapshot.bind(host);
		host.getScriptSnapshot = fileName => {
			if (!fileName.endsWith('.vue')) return read(fileName);
			return info.project.projectService.getScriptInfo(fileName) && ts.ScriptSnapshot.fromString('export const served = 1;');
		};
		return info.languageService;
	},
});`);

const server = fork(path.join(repoRoot, 'lib', 'tsserver.js'), ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents', '--globalPlugins', 'serves-text', '--pluginProbeLocations', dir, '--useNodeIpc'], { cwd: dir, silent: true, execArgv: [] });
let stderr = '';
server.stderr.on('data', d => stderr += d);
const pending = new Map();
server.on('message', m => { if (m.type === 'response') pending.get(m.request_seq)?.(m); });
server.on('exit', code => {
	console.error(`FAIL tsserver exited with ${code}\n${stderr.slice(-3000)}`);
	process.exit(1);
});
let seq = 0;
const request = (command, args) => new Promise(resolve => {
	pending.set(++seq, resolve);
	server.send({ seq, type: 'request', command, arguments: args });
});
const src = name => path.join(dir, 'src', name).replace(/\\/g, '/');
const project = async (name, files) => {
	const { body } = await request('projectInfo', { file: src(name), needFileNameList: files });
	return files ? body.fileNames.filter(f => f.includes('/src/')).map(f => path.basename(f)).sort().join() : path.basename(body?.configFileName ?? 'none');
};
const failures = [];
const check = (what, got, expected) => {
	console.log(`${got === expected ? 'ok  ' : 'FAIL'} ${what}: ${got}${got === expected ? '' : `, expected ${expected}`}`);
	if (got !== expected) failures.push(what);
};

await request('configure', { extraFileExtensions: [{ extension: '.vue', isMixedContent: false, scriptKind: 7 }] });
const names = ['a.vue', 'b.vue', 'c.ts', 'd.vue'];
for (const name of names) {
	await request('updateOpen', { openFiles: [{ file: src(name), fileContent: '' }] });
	check(`${name}, opened unsaved`, await project(name, false), 'tsconfig.json');
}
for (const name of names) check(`${name}, later`, await project(name, false), 'tsconfig.json');
check('files of the project', await project('a.vue', true), 'a.vue,b.vue,c.ts,d.vue,main.ts');
write('src/d.vue', '');
await request('updateOpen', { closedFiles: [src('b.vue')] });
await request('updateOpen', { openFiles: [{ file: src('e.vue'), fileContent: '' }] });
check('e.vue, opened after b.vue was closed unsaved and d.vue was saved', await project('e.vue', false), 'tsconfig.json');
check('files of the project then', await project('a.vue', true), 'a.vue,c.ts,d.vue,e.vue,main.ts');

server.removeAllListeners('exit');
server.kill();
fs.rmSync(dir, { recursive: true, force: true });
console.log(failures.length ? 'VERDICT: FAIL' : 'VERDICT: PASS');
process.exit(failures.length ? 1 : 0);
