#!/usr/bin/env node
/**
 * A file that changes on disk while it is open (another branch in git, another
 * editor) has the text of the editor until it is closed, and the one on disk
 * from then on, in every answer. Nobody watches an open file, so tsserver has
 * to look when it closes one: Go read the file then, tsserver kept the text of
 * the tab, and the first errors of a file that imports it were the old ones
 * beside a hover that was right, an auto-import had no type.
 *
 * The values are what the texts say. TypeScript 6 keeps the text of the tab
 * after closing in the first and the last case, TypeScript 7 does not.
 *
 * Usage: node tools/triage-closed-tab-text.mjs
 * Exit: 0 = PASS.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

const tsserverPath = path.resolve(import.meta.dirname, '../lib/tsserver.js');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-closed-tab-')));
const at = name => path.join(root, name);
const write = (name, text) => {
	fs.mkdirSync(path.dirname(at(name)), { recursive: true });
	fs.writeFileSync(at(name), text);
};
const v = type => `export declare const v: ${type};\n`;
const main = 'import { v } from "../shared/s";\nconst n: number = v;\nlazy;\n';

let bad = 0;
const check = (label, actual, expected) => {
	const ok = actual === expected;
	if (!ok) bad++;
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${actual}${ok ? '' : ` (expected ${expected})`}`);
};

/** Runs the steps in a project where src/main.ts imports shared/s.ts. */
async function session(name, steps) {
	console.log(`${name}:`);
	for (const [file, text] of Object.entries({
		'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], lib: ['es2020'], module: 'esnext', moduleResolution: 'bundler' }, include: ['src'] }),
		'src/main.ts': main,
		'src/late.ts': 'export const lazyOne = 1;\n',
		'shared/s.ts': v('number'),
	})) write(file, text);
	await withTsserver({ tsserverPath, args: ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'], env: tnbHarnessEnv() }, async ({ send }) => {
		await send('configure', { preferences: { includeCompletionsForModuleExports: true } });
		const open = (file, fileContent = fs.readFileSync(at(file), 'utf8')) => send('updateOpen', { openFiles: [{ file: at(file), fileContent }] });
		const close = file => send('updateOpen', { closedFiles: [at(file)] });
		const says = async (when, type) => {
			const errors = (await send('semanticDiagnosticsSync', { file: at('src/main.ts') })).body.filter(d => d.code !== 2304).map(d => d.code);
			const hover = (await send('quickinfo', { file: at('src/main.ts'), line: 2, offset: 19 })).body.displayString.match(/const v: (\w+)/)?.[1];
			check(when, `${errors} ${hover}`, type === 'number' ? ' number' : `2322 ${type}`);
		};
		await steps({ send, open, close, says });
	});
}

try {
	await session('another text on disk', async ({ open, close, says }) => {
		await open('src/main.ts');
		await says('before', 'number');
		await open('shared/s.ts');
		write('shared/s.ts', v('string'));
		await says('while it is open', 'number');
		await close('shared/s.ts');
		await says('closed', 'string');
	});
	await session('a tab with unsaved text', async ({ open, close, says }) => {
		await open('src/main.ts');
		await open('shared/s.ts', v('string'));
		// The same text with a later time.
		fs.utimesSync(at('shared/s.ts'), new Date(), new Date(Date.now() + 5000));
		await says('while only the time on disk moves', 'string');
		await close('shared/s.ts');
		await says('closed without saving', 'number');
	});
	await session('a tab that was saved', async ({ send, open, close, says }) => {
		await open('src/main.ts');
		await says('before', 'number');
		await open('shared/s.ts');
		await send('updateOpen', { changedFiles: [{ fileName: at('shared/s.ts'), textChanges: [{ start: { line: 1, offset: 1 }, end: { line: 2, offset: 1 }, newText: v('string') }] }] });
		write('shared/s.ts', v('string'));
		await says('saved', 'string');
		write('shared/s.ts', v('boolean'));
		await says('changed on disk after that', 'string');
		await close('shared/s.ts');
		await says('closed', 'boolean');
	});
	// The tab that asks was open before, or is opened after that.
	for (const first of [true, false]) await session(`a file that nothing imports, ${first ? 'beside another tab' : 'and then another tab'}`, async ({ send, open, close }) => {
		if (first) await open('src/main.ts');
		await open('src/late.ts');
		await send('semanticDiagnosticsSync', { file: at('src/late.ts') });
		write('src/late.ts', 'export const lazyTwo = 1;\nexport default function lazyDefault() {}\n');
		await close('src/late.ts');
		if (!first) await open('src/main.ts');
		const place = { file: at('src/main.ts'), line: 3, offset: 5 };
		const entries = (await send('completionInfo', { ...place, includeExternalModuleExports: true })).body.entries.filter(e => e.name.startsWith('lazy'));
		check('its auto-imports after closing', entries.map(e => e.name).sort().join(), 'lazyDefault,lazyTwo');
		const entry = entries.find(e => e.name === 'lazyDefault');
		const details = entry && await send('completionEntryDetails', { ...place, entryNames: [{ name: entry.name, source: entry.source, data: entry.data }] });
		check('the type of one', String(details?.body?.[0]?.displayParts.map(p => p.text).join('').split('\n')[0]), 'function lazyDefault(): void');
	});
}
finally {
	fs.rmSync(root, { recursive: true, force: true });
}
console.log(bad ? `closed-tab-text: FAIL (${bad})` : 'closed-tab-text: PASS');
process.exit(bad ? 1 : 0);
