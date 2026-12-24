#!/usr/bin/env node
/**
 * Witness: every auto-import in a completion list can be picked. Choosing an
 * entry asks for its details, and those carry the import; an entry whose
 * details fail puts the name in the file and nothing else.
 *
 * The project depends on all the typed packages of the volar checkout, and
 * imports none of them. Up to 400 entries of each list, taken evenly, are asked
 * for their details, under each way of resolving packages: which files of a
 * package TypeScript 6 loads for auto-imports depends on it, the list of
 * TypeScript 7 does not.
 *
 * Usage: node tools/triage-every-autoimport-details.mjs [path to lib/tsserver.js]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';
import { resolveVolarRoot } from './volar-root.mjs';

const tsserverPath = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, '..', 'lib', 'tsserver.js'));
const packages = path.join(resolveVolarRoot(), 'node_modules', '.pnpm', 'node_modules');
const ASKED = 400;

const dependencies = {};
for (const entry of fs.readdirSync(packages).filter(name => !name.startsWith('.'))) {
	for (const name of entry.startsWith('@') ? fs.readdirSync(path.join(packages, entry)).map(name => `${entry}/${name}`) : [entry]) {
		const manifest = path.join(packages, name, 'package.json');
		if (fs.existsSync(manifest) && /"(?:types|typings)":|\.d\.[cm]?ts/.test(fs.readFileSync(manifest, 'utf8'))) dependencies[name] = '*';
	}
}

const configurations = {
	bundler: { module: 'esnext', moduleResolution: 'bundler' },
	'bundler, without exports': { module: 'esnext', moduleResolution: 'bundler', resolvePackageJsonExports: false },
	node10: { module: 'esnext', moduleResolution: 'node10', ignoreDeprecations: '6.0' },
	nodenext: { module: 'nodenext', moduleResolution: 'nodenext' },
};

let failed = 0;
for (const [label, compilerOptions] of Object.entries(configurations)) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-every-autoimport-')));
	try {
		const file = path.join(root, 'main.ts');
		fs.writeFileSync(file, '\n');
		fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ type: 'module', dependencies }));
		fs.writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { ...compilerOptions, types: [], skipLibCheck: true }, files: ['main.ts'] }));
		fs.symlinkSync(packages, path.join(root, 'node_modules'), 'junction');
		await withTsserver({ tsserverPath, args: ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'], env: tnbHarnessEnv() }, async ({ send }) => {
			await send('configure', { preferences: { includeCompletionsForModuleExports: true, includePackageJsonAutoImports: 'on' } });
			for (const typed of ['c', 'in']) {
				await send('updateOpen', { changedFiles: [], closedFiles: [], openFiles: [{ file, fileContent: `${typed}\n`, projectRootPath: root }] });
				const location = { file, line: 1, offset: typed.length + 1 };
				const list = await send('completionInfo', { ...location, includeExternalModuleExports: true });
				const imports = (list.body?.entries ?? []).filter(entry => entry.source && entry.data);
				const asked = imports.filter((_, i) => Math.floor(i * ASKED / imports.length) !== Math.floor((i - 1) * ASKED / imports.length));
				const broken = [];
				for (const { name, source, data } of asked) {
					const details = await send('completionEntryDetails', { ...location, entryNames: [{ name, source, data }] });
					const text = (details.body?.[0]?.codeActions ?? []).flatMap(action => action.changes).flatMap(change => change.textChanges).map(change => change.newText).join('');
					if (!text.includes(source)) broken.push(`${name} from ${source}: ${details.success ? `no import in ${JSON.stringify(details.body)}` : details.message.split('\n')[0]}`);
				}
				const ok = !broken.length && asked.length >= 100;
				if (!ok) failed++;
				console.log(`${ok ? 'ok' : 'FAIL'} ${label}, \`${typed}\`: ${imports.length} auto-imports, ${asked.length} asked, ${broken.length} without an import`);
				for (const line of broken.slice(0, 5)) console.log(`  ${line.slice(0, 300)}`);
			}
		});
	}
	finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}
console.log(`VERDICT: ${failed ? 'FAIL' : 'PASS'}`);
process.exit(failed ? 1 : 0);
