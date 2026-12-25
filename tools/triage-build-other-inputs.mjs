#!/usr/bin/env node
/**
 * `tsc -b`, `vue-tsc -b` and `tsc -b --watch` build a project again after a change of a file that it
 * only imports: a source file outside of `include` without a project reference, a declaration file of a
 * package, the package.json of a package.
 *
 * TypeScript 6 compares only the files that the config lists and calls the project "up to date", with
 * exit code 0. TypeScript 7 compares every file that the build info has (Ledger(ts7-build-other-inputs)).
 * The expected errors here are those of TypeScript 7.1.2; the exit code is that of TypeScript 6.
 *
 * A file whose time is newer and whose text is the same does not build the project again. The build
 * info has tsgo's hash of the text, so a hash of the host never matched it.
 *
 * A build that watches is told of a change, and so the time of the file says nothing: a package manager gives the files
 * that it unpacks a time long ago. A file that went, and that is missed since, is watched until it is there again. TypeScript
 * 7.1.2 does the first, and not the second: its error stays until the next edit in the project.
 *
 * A deleted output folder is not written again while the build info is there; the project that needs it has an
 * error in TypeScript 7.1.2 and none in TypeScript 6 (Ledger(ts7-deleted-output)).
 *
 * Needs VOLAR_ROOT (vue-tsc). Exit: 0 = PASS, 1 = FAIL.
 */
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolveVolarRoot } from './volar-root.mjs';

// The real path: vue-tsc evaluates tsc.js under the path it is given.
const tsc = path.join(fs.realpathSync(path.join(process.env.TNB_LIB ?? path.resolve(import.meta.dirname, '../lib'))), 'tsc.js');
const vueTsc = [
	// vue-tsc's own bin takes the TypeScript its package resolves
	'-e',
	'const [, vueTsc, tsc] = process.argv.splice(0, 3, process.execPath, "vue-tsc"); require(vueTsc).run(tsc)',
	path.join(resolveVolarRoot(), 'packages/tsc'),
	tsc,
];
const vuePackage = fs.realpathSync(path.join(resolveVolarRoot(), 'test-workspace/node_modules/vue'));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-build-other-inputs-')));

const config = (compilerOptions, rest) => JSON.stringify({
	compilerOptions: { module: 'esnext', moduleResolution: 'bundler', target: 'es2020', lib: ['es2020'], strict: true, types: [], ...compilerOptions },
	include: ['.'],
	...rest,
});
const emit = { incremental: true, rootDir: '..', outDir: '../out' };
const noEmit = { incremental: true, noEmit: true };
const manifest = types => JSON.stringify({ name: 'p', version: '1.0.0', types });
const use = name => `import { v } from ${JSON.stringify(name)};\nexport const w: number = v;\n`;
const right = 'export const v = 1;\n';
const wrong = 'export const v = "";\n';
const source = { 'lib/v.ts': right, 'app/i.ts': use('../lib/v') };
const packaged = {
	'node_modules/p/package.json': manifest('a.d.ts'),
	'node_modules/p/a.d.ts': 'export declare const v: number;\n',
	'node_modules/p/b.d.ts': 'export declare const v: string;\n',
	'app/i.ts': use('p'),
	'app/tsconfig.json': config({ composite: true, outDir: '../out' }),
};
const vue = {
	'lib/v.ts': right,
	'lib/C.vue': `<script lang="ts">\n${right}export default {};\n</script>\n`,
	'app/tsconfig.json': config({ ...noEmit, lib: ['es2020', 'dom'] }),
};
const type = 'app/i.ts(2,14): error TS2322';

let failed = 0;
function check(name, got, want) {
	const ok = JSON.stringify(got) === JSON.stringify(want);
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`}`);
	if (!ok) failed++;
}
function write(dir, files) {
	for (const [name, text] of Object.entries(files)) {
		const file = path.join(dir, name);
		if (text === undefined) fs.rmSync(file, { recursive: true });
		else {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, text);
		}
	}
}
/** As a package manager does: the files are there at once, and their time is long ago. */
function unpack(dir, files) {
	const made = path.join(root, 'unpacked');
	write(made, files);
	for (const name of Object.keys(files)) {
		fs.utimesSync(path.join(made, name), UNPACKED, UNPACKED);
		fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
		fs.renameSync(path.join(made, name), path.join(dir, name));
	}
}
const UNPACKED = new Date('1985-10-26T08:15:00Z');
const errorsOf = output => output.match(/^\S+\(\d+,\d+\): error TS\d+/gm) ?? [];

function project(name, files, compiler) {
	const dir = path.join(root, name.replace(/\W+/g, '-'));
	write(dir, files);
	if (compiler === vueTsc) {
		fs.mkdirSync(path.join(dir, 'node_modules'));
		fs.symlinkSync(vuePackage, path.join(dir, 'node_modules/vue'), 'junction');
	}
	return dir;
}

/** Exit code and errors of each build of `b`, which references `a`, after the output of `a` is deleted. */
function deletedOutput() {
	const options = { composite: true, rootDir: 'src', outDir: 'dist' };
	const dir = project('a deleted output folder', {
		'a/src/v.ts': right,
		'a/tsconfig.json': config(options, { include: ['src'] }),
		'b/src/i.ts': use('../../a/src/v'),
		'b/tsconfig.json': config(options, { include: ['src'], references: [{ path: '../a' }] }),
	});
	const build = (...args) => {
		const { status, stdout } = spawnSync(process.execPath, [tsc, '-b', 'b', '--pretty', 'false', ...args], { cwd: dir, encoding: 'utf8' });
		return [status, ...errorsOf(stdout)];
	};
	const missing = [1, 'b/src/i.ts(1,19): error TS6305'];
	check('a deleted output folder: first build', build(), [0]);
	fs.rmSync(path.join(dir, 'a/dist'), { recursive: true });
	check('a deleted output folder', build(), missing);
	check('a deleted output folder: again', build(), missing);
	check('a deleted output folder: --force', build('--force'), [0]);
	check('a deleted output folder: after --force', build(), [0]);
	fs.rmSync(path.join(dir, 'a/dist'), { recursive: true });
	build('--clean');
	check('a deleted output folder: after --clean', build(), [0]);
}

/** Exit code and errors of the build after the change, and how many projects it built. */
async function secondBuild(name, files, change, want, compiler = [tsc], projects = 'app') {
	const dir = project(name, files, compiler);
	const build = () => spawnSync(process.execPath, [...compiler, '-b', projects, '--verbose', '--pretty', 'false'], { cwd: dir, encoding: 'utf8' });
	const first = build();
	if (first.status !== 0) return check(`${name}: first build`, [first.status, first.stdout + first.stderr], [0, '']);
	await sleep(50); // a build sees a change by its time
	write(dir, change);
	const { status, stdout } = build();
	check(name, [status, ...errorsOf(stdout), `built ${(stdout.match(/Building project/g) ?? []).length}`], want);
}

await secondBuild('nothing changed', { ...source, 'app/tsconfig.json': config(emit) }, {}, [0, 'built 0']);
await secondBuild('a source file, with output', { ...source, 'app/tsconfig.json': config(emit) }, { 'lib/v.ts': wrong }, [1, type, 'built 1']);
await secondBuild('a source file, noEmit', { ...source, 'app/tsconfig.json': config(noEmit) }, { 'lib/v.ts': wrong }, [1, type, 'built 1']);
await secondBuild('a source file of two projects', {
	...source,
	'app/tsconfig.json': config(noEmit),
	'b/tsconfig.json': config(noEmit),
	'b/i.ts': source['app/i.ts'],
	'tsconfig.json': JSON.stringify({ files: [], references: [{ path: 'app' }, { path: 'b' }] }),
}, { 'lib/v.ts': wrong }, [1, type, type.replace('app', 'b'), 'built 2'], [tsc], '.');
await secondBuild('a deleted source file', { ...source, 'app/tsconfig.json': config(emit) }, { 'lib/v.ts': undefined }, [1, 'app/i.ts(1,19): error TS2307', 'built 1']);
await secondBuild('a source file written with the same text', { ...source, 'app/tsconfig.json': config(emit) }, { 'lib/v.ts': right }, [0, 'built 0']);
await secondBuild('a file of the config written with the same text', { ...source, 'app/tsconfig.json': config(emit) }, { 'app/i.ts': source['app/i.ts'] }, [0, 'built 0']);
await secondBuild('a declaration file of a package', packaged, { 'node_modules/p/a.d.ts': packaged['node_modules/p/b.d.ts'] }, [1, type, 'built 1']);
await secondBuild('the package.json of a package', packaged, { 'node_modules/p/package.json': manifest('b.d.ts') }, [1, type, 'built 1']);
await secondBuild('vue-tsc: nothing changed', { ...vue, 'app/i.ts': use('../lib/C.vue') }, {}, [0, 'built 0'], vueTsc);
await secondBuild('vue-tsc: a source file', { ...vue, 'app/i.ts': source['app/i.ts'] }, { 'lib/v.ts': wrong }, [1, type, 'built 1'], vueTsc);
await secondBuild('vue-tsc: a component', { ...vue, 'app/i.ts': use('../lib/C.vue') }, { 'lib/C.vue': vue['lib/C.vue'].replace(right, wrong) }, [1, type, 'built 1'], vueTsc);

deletedOutput();

/** The errors and the rounds that each change brings in one `-b --watch`. */
async function watch(name, files, changes, compiler = [tsc]) {
	const dir = project(name, files, compiler);
	const child = spawn(process.execPath, [...compiler, '-b', 'app', '--watch', '--preserveWatchOutput', '--pretty', 'false'], { cwd: dir });
	let output = '';
	child.stdout.on('data', chunk => output += chunk);
	const round = async () => {
		for (const end = Date.now() + 15_000; !/Found \d+ errors?\./.test(output) && Date.now() < end;) await sleep(50);
		await sleep(700); // what a build wrote itself starts no other round
		const [text] = [output, output = ''];
		return [...errorsOf(text), `rounds ${(text.match(/Found \d+ errors?\./g) ?? []).length}`];
	};
	try {
		check(`${name}: start`, await round(), ['rounds 1']);
		for (const [change, want, make = write] of changes) {
			make(dir, change);
			check(`${name}: ${Object.keys(change)}`, await round(), want);
		}
	}
	finally {
		child.kill();
	}
}

await watch('watch, source files', { ...source, 'app/i.ts': 'export {};\n', 'app/tsconfig.json': config(noEmit) }, [
	[{ 'app/i.ts': source['app/i.ts'] }, ['rounds 1']],
	[{ 'lib/v.ts': wrong }, [type, 'rounds 1']],
	[{ 'lib/v.ts': right }, ['rounds 1']],
]);
await watch('watch, a package', packaged, [
	[{ 'node_modules/p/a.d.ts': packaged['node_modules/p/b.d.ts'] }, [type, 'rounds 1']],
	[{ 'node_modules/p/a.d.ts': packaged['node_modules/p/a.d.ts'] }, ['rounds 1']],
	[{ 'node_modules/p/package.json': manifest('b.d.ts') }, [type, 'rounds 1']],
]);
const missing = 'app/i.ts(1,19): error TS2307';
for (const [name, options] of Object.entries({ composite: { composite: true, outDir: '../out' }, incremental: noEmit })) {
	const files = { ...packaged, 'app/tsconfig.json': config(options) }, { 'node_modules/p/a.d.ts': number, 'node_modules/p/b.d.ts': string } = packaged;
	await watch(`watch, a package that is installed again, ${name}`, files, [
		[{ 'node_modules/p/a.d.ts': string }, [type, 'rounds 1'], unpack],
		[{ 'node_modules/p/a.d.ts': number }, ['rounds 1'], unpack],
		[{ 'node_modules/p/package.json': manifest('b.d.ts') }, [type, 'rounds 1'], unpack],
		[{ 'node_modules/p/package.json': manifest('a.d.ts') }, ['rounds 1'], unpack],
		[{ 'node_modules/p/a.d.ts': undefined }, [missing, 'rounds 1']],
		[{ 'node_modules/p/a.d.ts': string }, [type, 'rounds 1'], unpack],
		[{ 'node_modules/p/a.d.ts': undefined, 'node_modules/p/b.d.ts': undefined, 'node_modules/p/package.json': undefined, 'node_modules/p': undefined }, [missing, 'rounds 1']],
		// One after the other: a package.json that is not there is looked at less often, so both at once can take two rounds.
		[{ 'node_modules/p/package.json': manifest('a.d.ts') }, [missing, 'rounds 1'], unpack],
		[{ 'node_modules/p/a.d.ts': number }, ['rounds 1'], unpack],
	]);
}
await watch('watch, a package of two projects', {
	...packaged,
	'core/i.ts': use('p'),
	'core/tsconfig.json': config({ composite: true, outDir: '../out/core' }),
	'app/tsconfig.json': config({ composite: true, outDir: '../out/app' }, { references: [{ path: '../core' }] }),
}, [
	[{ 'node_modules/p/a.d.ts': packaged['node_modules/p/b.d.ts'] }, [type.replace('app', 'core'), type, 'rounds 1'], unpack],
	[{ 'node_modules/p/a.d.ts': undefined }, [missing.replace('app', 'core'), missing, 'rounds 1']],
	[{ 'node_modules/p/a.d.ts': packaged['node_modules/p/a.d.ts'] }, ['rounds 1'], unpack],
]);
await watch('watch, a source file that goes and comes back', { ...source, 'app/tsconfig.json': config(noEmit) }, [
	[{ 'lib/v.ts': undefined }, [missing, 'rounds 1']],
	[{ 'lib/v.ts': right }, ['rounds 1']],
	[{ 'lib/v.ts': undefined }, [missing, 'rounds 1']],
	[{ 'lib/v.ts': wrong }, [type, 'rounds 1']],
]);
await watch('watch, a referenced project', {
	'core/v.ts': right,
	'core/tsconfig.json': config({ composite: true, outDir: '../out/core' }),
	'app/i.ts': use('../out/core/v'),
	'app/tsconfig.json': config({ composite: true, outDir: '../out/app' }, { references: [{ path: '../core' }] }),
}, [[{ 'core/v.ts': wrong }, [type, 'rounds 1']]]);
await watch('watch, vue-tsc', { ...vue, 'app/i.ts': use('../lib/C.vue') }, [
	[{ 'lib/C.vue': vue['lib/C.vue'].replace(right, wrong) }, [type, 'rounds 1']],
], vueTsc);

fs.rmSync(root, { recursive: true, force: true });
if (failed) {
	console.error(`FAIL: ${failed}`);
	process.exit(1);
}
console.log('PASS: a project is built again after a change of a file that it only imports');
