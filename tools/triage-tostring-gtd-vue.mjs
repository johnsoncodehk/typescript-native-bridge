#!/usr/bin/env node
// Go to definition on a member of a default library, from a `.vue` file: TNB
// names the library file on disk, as stock does, never tsgo's `bundled:///libs/*`.
import assert from 'node:assert';
import * as path from 'node:path';
import { resolveVolarRoot } from './volar-root.mjs';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

const volarRoot = resolveVolarRoot();
const stockPath = process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js';
const tnbPath = path.join(volarRoot, 'node_modules/typescript/lib/tsserver.js');
const testWorkspacePath = path.join(volarRoot, 'test-workspace');

// The text is the witness's own: only the name comes from the workspace.
const file = path.join(testWorkspacePath, 'component-meta/#4577/main.vue');
const fileContent = `<script setup lang="ts">\n''.toString;\n</script>\n`;
const position = { file, line: 2, offset: 4 };

async function run(tsserverPath, env) {
	return withTsserver({
		tsserverPath,
		env,
		args: [
			'--disableAutomaticTypingAcquisition',
			'--globalPlugins', '@vue/typescript-plugin',
			'--pluginProbeLocations', path.join(volarRoot, 'packages/language-server'),
			'--suppressDiagnosticEvents',
		],
	}, async ({ send }) => {
		await send('configure', { preferences: {} });
		await send('updateOpen', {
			changedFiles: [], closedFiles: [],
			openFiles: [{ file, fileContent, projectRootPath: testWorkspacePath }],
		});
		const definitions = (r) => r.map((d) => `${path.basename(path.dirname(d.file))}/${path.basename(d.file)}:${d.start.line}:${d.start.offset}`);
		return {
			definitionAndBoundSpan: definitions((await send('definitionAndBoundSpan', position)).body.definitions),
			definition: definitions((await send('definition', position)).body),
			quickinfo: (await send('quickinfo', position)).body?.displayString,
		};
	});
}

const stock = await run(stockPath, process.env);
console.log('STOCK', JSON.stringify(stock));
assert.match(stock.quickinfo, /String\.toString\(\)/);
assert(stock.definition.length && stock.definitionAndBoundSpan.length, 'stock finds the declaration');
const tnb = await run(tnbPath, tnbHarnessEnv());
console.log('TNB  ', JSON.stringify(tnb));
assert.deepEqual(tnb, stock);
