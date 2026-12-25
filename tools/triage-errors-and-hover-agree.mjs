#!/usr/bin/env node
/**
 * A package is rewritten in place and loses an export, and nobody tells the
 * server: an editor that leaves the watching to tsserver, which does not see
 * such a write. At every step the hover of the import and the errors of the file
 * have to speak of the same text of the package, the old or the new one.
 *
 * What made them differ: tsserver read the package for the first time for the
 * details of a completion. That first read counted as "may have changed", the next
 * request (a hover) told TypeScript 7, and the program had its errors already. A
 * program answers from one text of a file: what TypeScript 7 learns between two
 * questions belongs to the next program.
 *
 * Usage: node tools/triage-errors-and-hover-agree.mjs [lib dir]
 * Exit: 0 = PASS.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const lib = process.argv[2] ?? path.resolve(import.meta.dirname, '..', 'lib');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-errors-and-hover-')));
const write = (name, text) => {
	fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
	fs.writeFileSync(path.join(root, name), text);
	return path.join(root, name);
};
const config = JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], lib: ['es2020'], module: 'esnext', moduleResolution: 'bundler', target: 'es2020' }, include: ['src'] });
write('a/tsconfig.json', config);
write('b/tsconfig.json', config);
write('a/node_modules/pkg/package.json', '{"name":"pkg","version":"1.0.0","types":"index.d.ts"}');
write('a/node_modules/pkg/index.d.ts', 'export declare const v: number;\nexport declare const uniqPkgA: 1;\n');
const main = 'import { v } from "pkg";\nexport const r = v;\n\nuniq\n', other = 'export const z = 1;\n';
const a = write('a/src/main.ts', main), b = write('b/src/z.ts', other);

const server = spawn(process.execPath, [path.join(lib, 'tsserver.js'), '--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'], { stdio: ['pipe', 'pipe', 'ignore'] });
let input = '', seq = 0;
const waiting = new Map();
server.stdout.on('data', chunk => {
	const lines = (input += chunk).split('\n');
	input = lines.pop();
	for (const line of lines) {
		if (!line.startsWith('{')) continue;
		const message = JSON.parse(line);
		if (message.type === 'response') waiting.get(message.request_seq)?.(message);
	}
});
const send = (command, args) => server.stdin.write(JSON.stringify({ seq: ++seq, type: 'request', command, arguments: args }) + '\n');
const ask = (command, args) => new Promise(resolve => {
	send(command, args);
	waiting.set(seq, resolve);
});

let bad = 0;
async function check(step) {
	const errors = (await ask('semanticDiagnosticsSync', { file: a })).body.map(d => d.code);
	const hover = (await ask('quickinfo', { file: a, line: 2, offset: 18 })).body?.displayString ?? '';
	const at = { file: a, line: 4, offset: 5 };
	const { body } = await ask('completionInfo', { ...at, includeExternalModuleExports: true, includeInsertTextCompletions: true, triggerKind: 1 });
	const entry = body?.entries.find(e => e.name === 'uniqPkgA');
	if (entry) await ask('completionEntryDetails', { ...at, entryNames: [{ name: entry.name, source: entry.source, data: entry.data }] });
	const [fromErrors, fromHover] = [errors.includes(2305), !hover.includes('number')].map(gone => gone ? 'new' : 'old');
	if (fromErrors !== fromHover) bad++;
	console.log(`${fromErrors === fromHover ? 'ok  ' : 'FAIL'} ${step}: the errors are of the ${fromErrors} text, the hover of the ${fromHover} one`);
}
try {
	send('open', { file: a, fileContent: main, projectRootPath: root });
	await check('a file is opened');
	write('a/node_modules/pkg/index.d.ts', 'export declare const other: number;\n');
	await check('the package is rewritten');
	await check('the same again');
	send('open', { file: b, fileContent: other, projectRootPath: root });
	await check('a file of another project is opened');
	send('change', { file: b, line: 1, offset: 1, endLine: 1, endOffset: 1, insertString: '// ' });
	await check('it is edited');
}
finally {
	server.kill();
	fs.rmSync(root, { recursive: true, force: true });
}
console.log(bad ? `VERDICT: FAIL (${bad})` : 'VERDICT: PASS');
process.exit(bad ? 1 : 0);
