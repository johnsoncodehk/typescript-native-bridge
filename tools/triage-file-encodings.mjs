#!/usr/bin/env node
/**
 * Files that are not UTF-8: comments in GBK, Shift-JIS or Latin-1. TypeScript 7
 * reads the file itself, and Node.js reads it for the syntax trees and the
 * editor. Bytes that are not UTF-8 were more characters to the one than to the
 * other (`你好` in GBK is C4 | E3 BA | C3), so every place after them was wrong,
 * and a rename wrote into the next word.
 *
 *   bytes     each sequence of bytes in a string literal, the list below and
 *             3,000 seeded ones: the type of the literal is the text that
 *             Node.js has for the bytes, and is found at its place
 *   rename    a rename from another file, its edits applied to the text: the
 *             whole text is the one with the new name in it
 *   output    what `tsc` writes for such a literal is what stock writes, byte
 *             for byte but for an empty `sourceRoot`
 *
 * Usage: STOCK_TSSERVER_PATH=... VOLAR_ROOT=... node tools/triage-file-encodings.mjs
 * Exit: 0 = PASS.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

const lib = path.join(import.meta.dirname, '../lib');
const stockLib = path.dirname(process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js');
const ts = createRequire(import.meta.url)(path.join(lib, 'typescript.js'));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-encodings-')));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
const options = { strict: true, types: [], target: 'es2022', module: 'esnext', moduleResolution: 'bundler' };
const write = (name, ...parts) => {
	const file = path.join(root, name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, Buffer.concat(parts.map(p => Buffer.from(p))));
	return file;
};
let bad = 0;
const check = (what, got, expected) => {
	if (got === expected) return true;
	bad++;
	console.error(`FAIL ${what}: ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
	return false;
};
const hex = bytes => Buffer.from(bytes).toString('hex');

// ── bytes ───────────────────────────────────────────────────────────────────
const sequences = [
	// cut off after one, two and three bytes
	[0xc3], [0xe4], [0xe4, 0xbd], [0xf0], [0xf0, 0x9f], [0xf0, 0x9f, 0x98],
	// the same, before the first byte of another character
	[0xe4, 0xbd, 0xe4, 0xbd, 0xa0], [0xf0, 0x9f, 0x98, 0xf0, 0x9f, 0x98, 0x80], [0xe4, 0xc3, 0xa9],
	// longer than needed, half a surrogate pair, above U+10FFFF
	[0xc0, 0xaf], [0xc1, 0xbf], [0xe0, 0x80, 0xaf], [0xe0, 0x9f, 0xbf], [0xf0, 0x80, 0x80, 0xaf], [0xf0, 0x8f, 0xbf, 0xbf],
	[0xed, 0xa0, 0xbd], [0xed, 0xa0, 0xbd, 0xed, 0xb8, 0x80], [0xed, 0x9f], [0xf4, 0x90, 0x80, 0x80], [0xf4, 0x8f, 0xbf],
	// a byte that begins nothing
	...[0xf5, 0xf6, 0xf7, 0xf8, 0xfb, 0xfc, 0xfd, 0xfe, 0xff].flatMap(b => [[b], [b, 0x80, 0x80, 0x80]]),
	[0x80], [0xbf], [0x80, 0x80, 0x80, 0x80],
	// U+FFFD itself, and valid text
	[0xef, 0xbf, 0xbd], [...Buffer.from('é 中 😀')],
];
let seed = 1;
const random = n => (seed = seed * 48271 % 0x7fffffff) % n;
// Mostly bytes that begin or go on with a character: two of three sequences are not valid.
const some = [0x41, 0x80, 0x8f, 0x90, 0x9f, 0xa0, 0xbf, 0xbd, 0xc2, 0xe0, 0xe4, 0xed, 0xef, 0xf0, 0xf1, 0xf4];
for (let i = 0; i < 3000; i++) sequences.push(Array.from({ length: 1 + random(8) }, () => random(4) ? some[random(some.length)] : 0x80 + random(0x80)));
const bytesConfig = write('bytes/tsconfig.json', JSON.stringify({ compilerOptions: options }));
const bytesFile = write('bytes/main.ts', ...sequences.flatMap((bytes, i) => [`export const s${i} = "`, bytes, '";\n']));
const { fileNames, options: parsed } = ts.getParsedCommandLineOfConfigFile(bytesConfig, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
const program = ts.createProgram(fileNames, parsed), checker = program.getTypeChecker();
let right = 0;
for (const statement of program.getSourceFile(bytesFile).statements) {
	const { name } = statement.declarationList.declarations[0], bytes = sequences[Number(name.text.slice(1))];
	// One wrong place moves every place after it.
	if (!check(`bytes ${hex(bytes)}`, checker.getTypeAtLocation(name).value, Buffer.from(bytes).toString('utf8'))) break;
	right++;
}
console.log(`bytes: ${right} of ${sequences.length}`);

// ── rename ──────────────────────────────────────────────────────────────────
const comments = {
	'GBK 你好': [0xc4, 0xe3, 0xba, 0xc3],
	'Shift-JIS 鈴木': [0x97, 0xe9, 0x96, 0xd8],
	'Latin-1 »Café«': [0xbb, 0x43, 0x61, 0x66, 0xe9, 0xab],
	'Latin-1 Café': [0x43, 0x61, 0x66, 0xe9],
};
const code = 'export const total = 1;\nexport const twice = total * 2;\n';
const renamed = {};
Object.entries(comments).forEach(([what, bytes], i) => {
	renamed[write(`rename/space${i}.ts`, '/* ', bytes, ' */ ', code)] = `${what}, before a space`;
	renamed[write(`rename/chinese${i}.ts`, '/* ', bytes, '中文 */ ', code)] = `${what}, before Chinese`;
	renamed[write(`rename/line${i}.ts`, '// ', bytes, '\n', code)] = `${what}, before a new line`;
	renamed[write(`rename/end${i}.ts`, '// ', bytes, '\n', code, '// ', bytes)] = `${what}, also at the end of the file`;
});
write('rename/tsconfig.json', JSON.stringify({ compilerOptions: options }));
const names = Object.keys(renamed).map(file => path.basename(file, '.ts'));
const use = write('rename/use.ts', names.map(name => `import { total as ${name} } from "./${name}";\n`).join(''));
await withTsserver({ tsserverPath: path.join(lib, 'tsserver.js'), args: ['--disableAutomaticTypingAcquisition'], env: tnbHarnessEnv() }, async ({ send }) => {
	await send('updateOpen', { openFiles: [{ file: use, projectRootPath: path.dirname(use) }] });
	for (const [i, [file, what]] of Object.entries(renamed).entries()) {
		const text = fs.readFileSync(file, 'utf8');
		const { body, message } = await send('rename', { file: use, line: i + 1, offset: 'import { '.length + 1 });
		const lines = text.split('\n');
		const locs = body?.locs.find(l => l.file === file)?.locs ?? [];
		for (const { start, end } of locs.sort((a, b) => b.start.line - a.start.line || b.start.offset - a.start.offset)) {
			const line = lines[start.line - 1];
			lines[start.line - 1] = line.slice(0, start.offset - 1) + 'sum' + line.slice(end.offset - 1);
		}
		if (check(`rename, ${what}${message ? ` (${message.split('\n')[0]})` : ''}`, lines.join('\n'), text.replaceAll('total', 'sum'))) console.log(`ok rename, ${what}`);
	}
});

// ── output ──────────────────────────────────────────────────────────────────
write('output/tsconfig.json', JSON.stringify({ compilerOptions: { ...options, rootDir: 'src', declaration: true, declarationMap: true, sourceMap: true, inlineSources: true, incremental: true }, include: ['src'] }));
const all = Object.values(comments);
write('output/src/main.ts', ...all.flatMap((bytes, i) => [`/** `, bytes, ` */ export const s${i} = "`, bytes, `"; export const n${i} = s${i}.length;\n`]));
// Stock writes the empty default of `sourceRoot` into a source map, TypeScript 7 leaves it out: in every file.
const noSourceRoot = '"sourceRoot":"",';
const outputs = [stockLib, lib].map((dir, i) => {
	const out = path.join(root, 'output', `out${i}`);
	const run = () => spawnSync(process.execPath, [path.join(dir, 'tsc.js'), '-p', path.join(root, 'output'), '--outDir', out, '--tsBuildInfoFile', path.join(out, 'info'), '--listEmittedFiles', '--pretty', 'false'], { encoding: 'utf8', env: tnbHarnessEnv() }).stdout;
	const [first, second] = [run(), run()];
	check(`output, ${dir}: files written by the first run`, first.match(/^TSFILE/gm)?.length, 5);
	check(`output, ${dir}: files written by the second run`, second.match(/^TSFILE/gm)?.length, undefined);
	return Object.fromEntries(['main.js', 'main.js.map', 'main.d.ts', 'main.d.ts.map'].map(name => [name, fs.readFileSync(path.join(out, name), 'latin1').replace(noSourceRoot, '')]));
});
for (const name in outputs[0]) if (check(`output, ${name}`, outputs[1][name], outputs[0][name])) console.log(`ok output, ${name}`);

console.log(bad ? `VERDICT: FAIL (${bad})` : 'VERDICT: PASS');
process.exit(bad ? 1 : 0);
