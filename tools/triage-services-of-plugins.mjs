#!/usr/bin/env node
/**
 * Witness: a language service that a tsserver plugin makes for a host of its own, on top of the project's
 * (Object.create, a Proxy), answers as in TypeScript 6. Such a host is no project of tsserver, whatever it has of
 * one. The service has the text of a file that is not saved, follows each edit, and has what is on disk again once
 * the file is closed. The service of the project itself gives the same answers.
 *
 * The hosts hide updateFromProject: with it, a language service of TypeScript 6 updates the project and has no
 * program itself.
 *
 * Usage: node tools/triage-services-of-plugins.mjs [lib/tsserver.js]
 * STOCK_TSSERVER_PATH is TypeScript 6. Exit: 0 = PASS, 1 = FAIL.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withTsserver } from './tsserver-harness.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tsserverPath = path.resolve(process.argv[2] ?? path.join(repoRoot, 'lib', 'tsserver.js'));
if (!process.env.STOCK_TSSERVER_PATH) throw new Error('STOCK_TSSERVER_PATH is required (TypeScript 6)');

const PLUGIN = `
module.exports = ({ typescript: ts }) => ({
	create(info) {
		const host = info.languageServiceHost;
		const services = {
			project: info.languageService,
			derived: ts.createLanguageService(Object.create(host, { updateFromProject: { value: undefined } })),
			proxied: ts.createLanguageService(new Proxy(host, { get: (target, key) => key === 'updateFromProject' ? undefined : target[key] })),
		};
		info.session?.addProtocolHandler('servicesOfPlugin', ({ arguments: { file, at } }) => ({
			responseRequired: true,
			response: Object.fromEntries(Object.entries(services).map(([name, service]) => {
				const program = service.getProgram(), text = program.getSourceFile(file)?.text;
				const info = text && service.getQuickInfoAtPosition(file, text.indexOf(at));
				return [name, {
					files: program.getSourceFiles().map(f => f.fileName).filter(f => !/[\\\\/]lib\\.[^\\\\/]*$/.test(f)).map(f => ts.getBaseFileName(f)).sort(),
					text,
					errors: text === undefined ? undefined : service.getSemanticDiagnostics(file).map(d => ts.flattenDiagnosticMessageText(d.messageText, ' ')),
					quickInfo: info && ts.displayPartsToString(info.displayParts),
					members: text && service.getCompletionsAtPosition(file, text.indexOf('dep.') + 4, {})?.entries.map(e => e.name).sort(),
				}];
			})),
		}));
		return info.languageService;
	},
});
`;
const SAVED = 'import * as dep from "./dep";\nexport const used: number = dep.value;\n';
const FILES = {
	'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler', types: [], lib: ['es2020'], plugins: [{ name: 'services' }] }, include: ['*.ts'] }),
	'dep.ts': 'export const value = 1;\n',
	'main.ts': SAVED,
	'node_modules/services/package.json': JSON.stringify({ name: 'services', main: 'index.js' }),
	'node_modules/services/index.js': PLUGIN,
};

async function run(server) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-services-of-plugins-')));
	const at = file => path.join(dir, file).replace(/\\/g, '/');
	for (const [file, text] of Object.entries(FILES)) {
		fs.mkdirSync(path.dirname(at(file)), { recursive: true });
		fs.writeFileSync(at(file), text);
	}
	const answers = {};
	try {
		await withTsserver({ tsserverPath: server, args: ['--disableAutomaticTypingAcquisition', '--pluginProbeLocations', dir, '--allowLocalPluginLoads'] }, async ({ send }) => {
			const ask = async (step, file = 'main.ts') => {
				const { success, message, body } = await send('servicesOfPlugin', { file: at(file), at: 'used' });
				if (success === false) throw new Error(`${server}, ${step}: ${message}`);
				answers[step] = body;
			};
			const update = args => send('updateOpen', args);
			await update({ openFiles: [{ file: at('main.ts'), fileContent: `${SAVED}export const notSaved = 1;\n` }] });
			await ask('a text that is not saved');
			await update({ openFiles: [{ file: at('dep.ts'), fileContent: 'export const value = "typed";\nexport const more = 1;\n' }] });
			await ask('a second one, of a file that the first imports');
			await update({ changedFiles: [{ fileName: at('dep.ts'), textChanges: [{ start: { line: 1, offset: 22 }, end: { line: 1, offset: 29 }, newText: '2' }] }] });
			await ask('an edit');
			await update({ changedFiles: [{ fileName: at('dep.ts'), textChanges: [{ start: { line: 1, offset: 22 }, end: { line: 1, offset: 23 }, newText: 'true' }] }] });
			await ask('another edit');
			await update({ closedFiles: [at('dep.ts')] });
			await ask('closed without saving');
			await update({ openFiles: [{ file: at('dep.ts'), fileContent: 'export const value = "again";\n' }] });
			await ask('opened again');
			fs.writeFileSync(at('dep.ts'), 'export const value = null;\n');
			await update({ changedFiles: [{ fileName: at('dep.ts'), textChanges: [{ start: { line: 1, offset: 1 }, end: { line: 2, offset: 1 }, newText: 'export const value = null;\n' }] }] });
			await update({ closedFiles: [at('dep.ts')] });
			await ask('saved and closed');
		});
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
	return answers;
}

const expected = await run(process.env.STOCK_TSSERVER_PATH), actual = await run(tsserverPath);
let failed = 0;
for (const [step, services] of Object.entries(expected)) {
	for (const [name, answer] of Object.entries(services)) {
		const same = JSON.stringify(actual[step]?.[name]) === JSON.stringify(answer);
		if (!same) failed++;
		console.log(`${same ? 'ok  ' : 'FAIL'} ${step}: ${name}`);
		if (!same) console.log(`  TypeScript 6 ${JSON.stringify(answer)}\n  here         ${JSON.stringify(actual[step]?.[name] ?? actual[step])}`);
	}
}
// Without these the comparison would say nothing.
for (const [step, error] of [['a second one, of a file that the first imports', /'string'/], ['another edit', /'boolean'/], ['saved and closed', /'null'/]]) {
	if (!error.test(expected[step]?.derived?.errors)) throw new Error(`the fixture does not show the text: ${step} ${JSON.stringify(expected[step])}`);
}
console.log(failed ? `FAIL: ${failed}` : 'PASS');
process.exit(failed ? 1 : 0);
