#!/usr/bin/env node
/**
 * Witness for issue #26: `import type { TableColumn } from '<pkg>'` must not
 * report TS2614 when the package's d.ts chain reaches a `.vue` specifier that
 * has an on-disk `X.d.vue.ts` declaration next to the SFC (the @nuxt/ui
 * pattern: dist ships `Table.vue` + `Table.vue.d.ts` + `Table.d.vue.ts`).
 *
 * Stock order for `./X.vue`: `X.d.vue.ts` first (a Volar host substitutes the
 * SFC at that same probe when no declaration exists), then `X.vue.ts/.tsx/
 * .d.ts`. The bridge resolver must not let the literal SFC win — its virtual
 * TS has only a default export, which erases every named type and surfaces
 * TS2614 at the import site.
 *
 * The host resolves `.vue` as Volar's does (a declaration first, then the file),
 * without needing a vue toolchain: a `.vue` root with plain-TS content and that
 * resolution make `.vue` an extension that imports reach in tsgo. `X.d.vue.ts`
 * vs `X.vue.d.ts` carry different `TableColumn` shapes so the assertion also
 * proves which declaration won.
 *
 * Exit 0: resolution matches stock. Exit 1: divergence (TS2614 or wrong winner).
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ts = createRequire(import.meta.url)(path.join(repoRoot, 'lib', 'typescript.js'));
const fixture = '/tmp/tnb-triage-nuxtui-exportstar';
const pkg = path.join(fixture, 'node_modules', 'fake-nuxt-ui');

function write(rel, content) {
	const file = path.join(fixture, rel);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
}

fs.rmSync(fixture, { recursive: true, force: true });

write('node_modules/fake-nuxt-ui/package.json', JSON.stringify({
	name: 'fake-nuxt-ui',
	version: '1.0.0',
	type: 'module',
	exports: { '.': { types: './dist/module.d.mts', import: './dist/module.mjs' } },
}, null, 2));

// Same shape as @nuxt/ui dist/module.d.mts: named types arrive only through
// the export* chain; the module itself adds a default export.
write('node_modules/fake-nuxt-ui/dist/module.d.mts', `
export * from './runtime/types/index.js';
declare const _default: { plugin: true };
export { _default as default };
`);

write('node_modules/fake-nuxt-ui/dist/runtime/types/index.d.ts', `
export * from '../components/Table.vue';
`);

// The SFC on disk next to its declarations. Content is plain TS — under
// vue-tsc this file's virtual TS likewise exports only the default component.
write('node_modules/fake-nuxt-ui/dist/runtime/components/Table.vue', `
declare const component: { sfc: true };
export default component;
`);

// Arbitrary-extensions declaration — stock's first probe and the winner there.
write('node_modules/fake-nuxt-ui/dist/runtime/components/Table.d.vue.ts', `
export type TableColumn = { marker: 'from-d-vue-ts' };
declare const component: { sfc: true };
export default component;
`);

// Classic appended declaration — a different shape so a wrong winner fails
// the consumer's assignment instead of passing silently.
write('node_modules/fake-nuxt-ui/dist/runtime/components/Table.vue.d.ts', `
export type TableColumn = { marker: 'from-vue-d-ts' };
declare const component: { sfc: true };
export default component;
`);

write('main.ts', `
import type { TableColumn } from 'fake-nuxt-ui';
export const col: TableColumn = { marker: 'from-d-vue-ts' };
`);

// A root file with the extension. Plain TS content keeps the raw parse clean;
// only the extension matters here.
write('Component.vue', `
export default {};
`);

write('tsconfig.json', JSON.stringify({
	compilerOptions: {
		target: 'esnext',
		module: 'esnext',
		moduleResolution: 'bundler',
		strict: true,
		noEmit: true,
		skipLibCheck: true,
		types: [],
	},
	files: ['main.ts', 'Component.vue'],
}, null, 2));

const { fileNames, options } = ts.getParsedCommandLineOfConfigFile(path.join(fixture, 'tsconfig.json'), { allowArbitraryExtensions: true }, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
const host = ts.createCompilerHost(options);
host.resolveModuleNames = (names, containingFile) => names.map(name => {
	const { resolvedModule } = ts.resolveModuleName(name, containingFile, options, host);
	const file = path.posix.resolve(path.posix.dirname(containingFile), name);
	return resolvedModule ?? (name.endsWith('.vue') && fs.existsSync(file) ? { resolvedFileName: file, extension: '.ts' } : undefined);
});
const program = ts.createProgram(fileNames, options, host);
const diags = ts.formatDiagnostics(program.getSemanticDiagnostics(), { ...host, getNewLine: () => '\n' }).split('\n').filter((l) => /error TS/.test(l));
const ts2614 = diags.filter((l) => l.includes('TS2614'));

console.log('=== WITNESS issue-26 nuxtui export* over .vue ===');
console.log(`diagnostics=${diags.length}`);
if (ts2614.length) {
	console.log('FAIL: TS2614 — literal Table.vue (default-only SFC) won over Table.d.vue.ts:');
	for (const l of ts2614) console.log('  ' + l.trim());
	process.exit(1);
}
if (diags.length) {
	console.log('FAIL: unexpected diagnostics (wrong declaration winner or unrelated breakage):');
	for (const l of diags) console.log('  ' + l.trim());
	process.exit(1);
}
console.log('PASS: TableColumn resolved through Table.d.vue.ts, no TS2614');
