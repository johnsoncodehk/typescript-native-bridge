#!/usr/bin/env node
/**
 * Issue #141: `vue-tsc -b` ended the process (exit 134, a Go panic) at the
 * second project of a solution whose first has a `.vue` file and whose second
 * has none: `npm run build` of a fresh Vite Vue project.
 *
 * Going on to the next project is one snapshot request: open it, close the
 * previous one and its host-fed `.vue` files. Closing a file cleans up the
 * configs nothing holds, and the project just opened holds its own, and those
 * it references, only once its program is built. Go deleted them in between
 * and could not load them again in the same request.
 *
 * Cells: the second project's own config, which the first project's `.vue`
 * file loaded in its search through the solution; and a config that both
 * projects reference. Each second project has a type error, so an answer
 * equal to stock's shows that it was checked, not only that the build ended.
 *
 * Needs VOLAR_ROOT (vue-tsc and vue).
 * Stock side: STOCK_TYPESCRIPT_PATH, else derived from STOCK_TSSERVER_PATH
 * (CI), else /tmp/stock-ts-p3/package/lib/typescript.js.
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveVolarRoot } from './volar-root.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const stockTs = process.env.STOCK_TYPESCRIPT_PATH
	?? (process.env.STOCK_TSSERVER_PATH ? path.join(path.dirname(process.env.STOCK_TSSERVER_PATH), 'typescript.js') : undefined)
	?? '/tmp/stock-ts-p3/package/lib/typescript.js';
if (!fs.existsSync(stockTs)) {
	console.error(`stock typescript not found at ${stockTs} — set STOCK_TYPESCRIPT_PATH or STOCK_TSSERVER_PATH`);
	process.exit(1);
}
// The real path: vue-tsc evaluates tsc.js under the path it is given, and the
// bundle finds its package (package.json, vendor/, native/) relative to that.
const forkLib = fs.realpathSync(path.join(repoRoot, 'lib'));
const vueTsc = path.join(resolveVolarRoot(), 'packages/tsc');
const vue = path.join(resolveVolarRoot(), 'test-workspace/node_modules/vue');

const config = (options, rest) => JSON.stringify({
	compilerOptions: { module: 'esnext', moduleResolution: 'bundler', target: 'esnext', strict: true, types: [], ...options },
	...rest,
});
const component = '<template>x</template>\n';
const typeError = 'export const wrong: number = "";\n';
const cells = {
	'own config': {
		files: {
			'tsconfig.json': JSON.stringify({ files: [], references: [{ path: './tsconfig.app.json' }, { path: './tsconfig.node.json' }] }),
			'tsconfig.app.json': config({ noEmit: true }, { include: ['app'] }),
			'tsconfig.node.json': config({ noEmit: true }, { include: ['node'] }),
			'app/a.vue': component,
			'node/n.ts': typeError,
		},
		want: ['node/n.ts(1,14): error TS2322'],
	},
	'referenced config': {
		files: {
			'tsconfig.json': JSON.stringify({ files: [], references: [{ path: './app' }, { path: './node' }] }),
			'shared/tsconfig.json': config({ composite: true, emitDeclarationOnly: true, outDir: '../dist' }),
			'app/tsconfig.json': config({ noEmit: true }, { references: [{ path: '../shared' }] }),
			'node/tsconfig.json': config({ noEmit: true }, { references: [{ path: '../shared' }] }),
			'shared/s.ts': 'export const s = 1;\n',
			'app/a.vue': component,
			'node/n.ts': typeError,
		},
		want: ['node/n.ts(1,14): error TS2322'],
	},
};

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-build-second-project-')));
function build(lib, files, name) {
	const dir = path.join(root, name);
	for (const [file, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
		fs.writeFileSync(path.join(dir, file), text);
	}
	fs.mkdirSync(path.join(dir, 'node_modules'));
	fs.symlinkSync(fs.realpathSync(vue), path.join(dir, 'node_modules/vue'), 'junction');
	const { status, signal, stdout, stderr } = spawnSync(process.execPath, [
		// vue-tsc's own bin takes the TypeScript its package resolves
		'-e', 'const [, vueTsc, tsc] = process.argv.splice(0, 3, process.execPath, "vue-tsc"); require(vueTsc).run(tsc)',
		vueTsc, path.join(lib, 'tsc.js'), '-b', '--pretty', 'false',
	], { cwd: dir, encoding: 'utf8' });
	const errors = stdout.match(/^\S+\(\d+,\d+\): error TS\d+/gm) ?? [];
	return { result: JSON.stringify({ exit: status ?? signal, errors }), errors, output: (stdout + stderr).slice(0, 1500) };
}

let failed = 0;
for (const [cell, { files, want }] of Object.entries(cells)) {
	const id = cell.replaceAll(' ', '-');
	const stock = build(path.dirname(stockTs), files, `${id}-stock`);
	const fork = build(forkLib, files, `${id}-fork`);
	if (JSON.stringify(stock.errors) !== JSON.stringify(want)) {
		console.error(`FAIL ${cell}: stock no longer reports ${JSON.stringify(want)} — fixture is stale.\n${stock.result}\n${stock.output}`);
		failed++;
	} else if (fork.result !== stock.result) {
		console.error(`FAIL ${cell}: vue-tsc -b diverges from stock.\n--- stock ---\n${stock.result}\n--- fork ---\n${fork.result}\n${fork.output}`);
		failed++;
	} else {
		console.log(`ok ${cell} ${fork.result}`);
	}
}
fs.rmSync(root, { recursive: true, force: true });
if (failed) process.exit(1);
console.log(`PASS: vue-tsc -b goes on to the second project (${Object.keys(cells).length} cells)`);
