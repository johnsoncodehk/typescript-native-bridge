#!/usr/bin/env node
/**
 * Issue #88 witness: vue-tsc / vite-plugin-checker watch mode crashed with
 * "Cannot set property text of #<RemoteSourceFile> which has only a getter"
 * inside Volar's fillSourceFileText (decorateProgram's getSourceFileByPath).
 *
 * Cause: a .vue file whose overlay an earlier generation pushed, and whose
 * host text this generation's collect found unchanged, gets no
 * hostContentByFile entry. Materializing it later re-read the host — the raw
 * SFC from disk, not the virtual TS that tsgo checks — and when that read hit
 * the empty file an in-progress editor save leaves behind, the source-file
 * worker fell through to the tsgo RemoteSourceFile, which Volar then wrote to.
 * Stock never re-reads: its program keeps the SourceFile the (Volar-wrapped)
 * host produced at creation, so the expected text here is exactly that host
 * answer, captured when each program is created.
 *
 * The probe runs the vite-plugin-checker shape in-process — createWatchProgram
 * with the emit-and-semantic builder over Volar's proxyCreateProgram — with
 * watcher callbacks and the update timer fired by hand, so each generation is
 * deterministic:
 *   1. a dependency of App.vue changes shape, App.vue does not (the
 *      no-other-overlay path: getOrCreateSourceFileWorker's host read);
 *   2. the same while another .vue file changes (the overlay-present path:
 *      getLanguageServiceSourceFile's disk read);
 *   3. two dependencies change and App.vue is truncated on disk between the
 *      overlay collect and the checker's first getSourceFile — the reported
 *      crash, reached through getFilesAffectedBy → getSourceFileByPath.
 * Each generation pins App.vue's served SourceFile text, and generation 1 the
 * diagnostic file's text, to the virtual TS (Volar's fillSourceFileText
 * replaces the SFC-length prefix, so the suffix and length are compared).
 * Then App.vue's entry in program.getSourceFiles() — a light stub shared
 * across generations — is read before and after an App.vue edit, from
 * generations where only main.ts changed: it must carry the current virtual
 * TS, not the text it first read (a stub kept past its file's edit served
 * the pre-edit text to every later generation).
 * Last:
 *   4. Other.vue is deleted: main.ts must report TS2307 for it, like stock.
 *      Its pushed overlay had opened the file API-side in Go, where an open
 *      file stays a program root with that text however the host's root set
 *      churns, so the importer kept resolving the deleted file (0 errors).
 *
 * Needs VOLAR_ROOT (vue-tsc's @volar/typescript and @vue/language-core).
 * Usage: node tools/triage-vue-watch-overlay-text.mjs
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveVolarRoot } from './volar-root.mjs';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '..');
const ts = require(path.join(repoRoot, 'lib/typescript.js'));
const tscRequire = createRequire(path.join(resolveVolarRoot(), 'packages/tsc/package.json'));
const { proxyCreateProgram } = tscRequire('@volar/typescript/lib/node/proxyCreateProgram');
const vue = tscRequire('@vue/language-core');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-vue-watch-text-'));
const src = path.join(dir, 'src');
const appVue = path.join(src, 'App.vue');
const write = (name, text) => fs.writeFileSync(path.join(src, name), text);
fs.mkdirSync(src);
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
	compilerOptions: { strict: true, noEmit: true, module: 'esnext', moduleResolution: 'bundler', target: 'esnext', types: [] },
	include: ['src/**/*.ts', 'src/**/*.vue'],
}));
write('a.ts', 'export const a: string = "a";\n');
write('b.ts', 'export const b: string = "b";\n');
write('App.vue', `<script setup lang="ts">
import { a } from './a'
import { b } from './b'
const n: number = a.length + b.length
</script>
<template><div>{{ n }}</div></template>
`);
fs.copyFileSync(appVue, path.join(dir, 'App.vue.orig'));
write('Other.vue', '<script setup lang="ts">\nconst o = 1\n</script>\n<template><div>{{ o }}</div></template>\n');
write('main.ts', "import App from './App.vue'\nimport Other from './Other.vue'\nexport { App, Other }\n");

// Per generation: the virtual TS the host produced at creation, and every
// App.vue SourceFile the program served.
let expected;
let served = [];
let truncateAppOnNextRead = false;
const createProgram = proxyCreateProgram(ts, options => {
	expected = { sfcLength: fs.readFileSync(appVue, 'utf8').length, text: options.host.getSourceFile(appVue, ts.ScriptTarget.Latest).text };
	const program = expected.program = ts.createProgram(options);
	const getSourceFile = program.getSourceFile;
	program.getSourceFile = function (fileName, ...rest) {
		// A generation also reads its old program's files; only the current
		// program's answers are pinned.
		if (fileName !== appVue || expected.program !== program) return getSourceFile.call(this, fileName, ...rest);
		if (truncateAppOnNextRead) {
			truncateAppOnNextRead = false;
			fs.writeFileSync(appVue, '');
		}
		const sf = getSourceFile.call(this, fileName, ...rest);
		served.push(sf);
		return sf;
	};
	return program;
}, (ts, options) => {
	const { vueOptions } = vue.createParsedCommandLine(ts, ts.sys, options.options.configFilePath);
	return [vue.createVueLanguagePlugin(ts, options.options, vueOptions, id => id)];
});

const fileWatchers = new Map();
const directoryWatchers = [];
let scheduled;
const sys = {
	...ts.sys,
	watchFile: (fileName, cb) => (fileWatchers.set(path.resolve(fileName), cb), { close() {} }),
	watchDirectory: (dirName, cb) => (directoryWatchers.push(cb), { close() {} }),
	setTimeout: (cb, _ms, ...args) => (scheduled = () => cb(...args)),
	clearTimeout: () => { scheduled = undefined; },
};
let diagnostics = [];
const host = ts.createWatchCompilerHost(
	// Without allowNonTsExtensions the .vue root files are TS6054, and stock checks nothing.
	path.join(dir, 'tsconfig.json'), { noEmit: true, allowNonTsExtensions: true }, sys,
	(rootNames, options, host, oldProgram, configFileParsingDiagnostics, projectReferences) => ts.createEmitAndSemanticDiagnosticsBuilderProgram(
		createProgram({ rootNames, options, host, oldProgram: oldProgram?.getProgram(), configFileParsingDiagnostics, projectReferences }),
		host, oldProgram, configFileParsingDiagnostics),
	d => diagnostics.push(d), () => {}, undefined,
	[{ extension: 'vue', isMixedContent: true, scriptKind: ts.ScriptKind.Deferred }],
);

function edit(name, text) {
	const file = path.join(src, name);
	write(name, text);
	const mtime = new Date(fs.statSync(file).mtimeMs + 5000);
	fs.utimesSync(file, mtime, mtime);
	const cb = fileWatchers.get(file);
	assert.ok(cb, `${name} must be watched`);
	cb(file, ts.FileWatcherEventKind.Changed, mtime);
}
function runScheduled(label) {
	assert.ok(scheduled, `${label}: an update must be scheduled`);
	const run = scheduled;
	scheduled = undefined;
	run();
}
function generation(label, edits, { truncateApp = false, checksApp = true } = {}) {
	for (const [name, text] of edits) edit(name, text);
	served = [];
	diagnostics = [];
	truncateAppOnNextRead = truncateApp;
	runScheduled(label);
	if (!checksApp) return;
	assert.ok(served.length > 0, `${label}: App.vue must be checked`);
	for (const sf of served) assertVirtualText(`${label}: App.vue SourceFile`, sf.text);
}
function assertVirtualText(what, text) {
	assert.equal(text.length, expected.text.length, `${what} has the length of the virtual TS tsgo checked`);
	assert.equal(text.slice(expected.sfcLength), expected.text.slice(expected.sfcLength), `${what} carries the virtual TS past the SFC prefix`);
}

function assertProgramFilesText(label) {
	const app = watch.getCurrentProgram().getProgram().getSourceFiles().find(sf => sf.fileName === appVue);
	assert.ok(app, `${label}: App.vue is a program file`);
	assertVirtualText(`${label}: App.vue in getSourceFiles()`, app.text);
}

let watch;
try {
	watch = ts.createWatchProgram(host);

	generation('dependency changed', [['a.ts', 'export const a: number = 1;\n']]);
	const appDiagnostics = diagnostics.filter(d => d.file?.fileName === appVue);
	assert.deepEqual(appDiagnostics.map(d => d.code), [2339], 'a.length on a number is reported in App.vue');
	assertVirtualText('dependency changed: App.vue diagnostic file', appDiagnostics[0].file.text);

	generation('dependency and another .vue changed', [
		['a.ts', 'export const a: string = "a";\n'],
		['Other.vue', '<script setup lang="ts">\nconst o = 2\n</script>\n<template><div>{{ o }}</div></template>\n'],
	]);

	generation('App.vue truncated mid-generation', [
		['a.ts', 'export const a: number = 1;\n'],
		['b.ts', 'export const b: number = 2;\n'],
	], { truncateApp: true });

	// Gen 3 left App.vue truncated on disk behind the host's cached SourceFile.
	generation('App.vue restored', [['App.vue', fs.readFileSync(path.join(dir, 'App.vue.orig'), 'utf8')]], { checksApp: false });
	generation('main.ts changed', [['main.ts', "import App from './App.vue'\nimport Other from './Other.vue'\nexport { App, Other }\nexport const k = 1\n"]], { checksApp: false });
	assertProgramFilesText('main.ts changed');
	generation('App.vue edited', [['App.vue', `<script setup lang="ts">
import { a } from './a'
import { b } from './b'
const n: number = a + b
const longer: string = 'the virtual TS grows with this line'
</script>
<template><div>{{ n }} {{ longer }}</div></template>
`]]);
	generation('main.ts changed after the App.vue edit', [['main.ts', "import App from './App.vue'\nimport Other from './Other.vue'\nexport { App, Other }\nexport const k = 2\n"]], { checksApp: false });
	assertProgramFilesText('main.ts changed after the App.vue edit');

	const otherVue = path.join(src, 'Other.vue');
	fs.rmSync(otherVue);
	fileWatchers.get(otherVue)(otherVue, ts.FileWatcherEventKind.Deleted, new Date(0));
	for (const cb of directoryWatchers) cb(otherVue);
	diagnostics = [];
	runScheduled('Other.vue deleted');
	assert.deepEqual(
		diagnostics.filter(d => d.file?.fileName === path.join(src, 'main.ts')).map(d => d.code),
		[2307],
		'the deleted Other.vue is reported missing in main.ts',
	);

	console.log('PASS: App.vue keeps the virtual TS tsgo checked across watch generations (issue #88), getSourceFiles() included; a deleted .vue leaves the program');
} finally {
	fs.rmSync(dir, { recursive: true, force: true });
}
