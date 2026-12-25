#!/usr/bin/env node
/**
 * The files that `tsc -b --watch` watches after one of them went. The last build looked for some of these and did not find
 * them: they are watched until they are there again, or until a build looks for others. Nobody needs the rest: a new version
 * of a package has files with other names, and the old ones do not come back. If they were watched, a day of updates would
 * leave more and more files that are looked at all the time, and an old file would start a build that changes nothing.
 *
 * A solution builder in this process, whose `system` keeps the watchers, so that they can be counted. Files that are not there
 * are polled, so the interval of the watchers counts too. TypeScript 6 watches the files of the config only, so the
 * expected answers are written here.
 *
 * Usage: node tools/triage-build-watch-lost-files.mjs [lib directory]
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const ts = createRequire(import.meta.url)(path.resolve(process.argv[2] ?? process.env.TNB_LIB ?? path.join(import.meta.dirname, '../lib'), 'typescript.js'));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-build-watch-lost-files-'))).replace(/\\/g, '/');
const PACKED = new Date('1985-10-26T08:15:00Z');

let failed = 0;
function check(name, got, want) {
	const ok = JSON.stringify(got) === JSON.stringify(want);
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`}`);
	if (!ok) failed++;
}

const config = (options, more) => JSON.stringify({
	compilerOptions: { incremental: true, rootDir: '..', outDir: '../out', strict: true, types: [], lib: ['es5'], module: 'esnext', moduleResolution: 'bundler', ...options },
	include: ['*.ts'],
	...more,
});
const use = (name, type = 'number') => `import { v } from '${name}';\nexport const w: ${type} = v;\n`;
const declare = type => `export declare const v: ${type};\n`;
const MISSING = 'TS2307', WRONG = 'TS2322';

/** A solution that is watched, and what the test asks of it. */
function start(name, files, projects = ['app']) {
	const dir = `${root}/${name.replace(/\W+/g, '-')}`, full = file => `${dir}/${file}`;
	const watchers = new Map(), folders = new Set(), errors = [];
	let timers = [], builds = 0;
	const system = {
		...ts.sys,
		watchFile: (file, callback, interval) => {
			const watcher = { callback, interval };
			watchers.set(file, [...watchers.get(file) ?? [], watcher]);
			return {
				close: () => {
					const others = watchers.get(file).filter(w => w !== watcher);
					others.length ? watchers.set(file, others) : watchers.delete(file);
				},
			};
		},
		watchDirectory: (folder, callback) => {
			const watcher = { folder, callback };
			folders.add(watcher);
			return { close: () => folders.delete(watcher) };
		},
		setTimeout: (callback, _ms, ...args) => timers.push(() => callback(...args)),
		clearTimeout: timer => timers[timer - 1] = undefined,
	};
	/** Files with a text, links as `[target]`, and `undefined` for what goes. */
	const write = changes => {
		const events = [];
		for (const [file, content] of Object.entries(changes)) {
			const was = watchers.keys().filter(f => (f === full(file) || f.startsWith(`${full(file)}/`)) && fs.existsSync(f)).toArray(), before = fs.existsSync(full(file));
			if (content === undefined) {
				fs.rmSync(full(file), { recursive: true });
				events.push(...was.map(f => [f, ts.FileWatcherEventKind.Deleted]));
				if (!was.includes(full(file))) events.push([full(file), ts.FileWatcherEventKind.Deleted]);
				continue;
			}
			fs.mkdirSync(path.dirname(full(file)), { recursive: true });
			if (Array.isArray(content)) fs.symlinkSync(full(content[0]), full(file), 'junction');
			else {
				fs.writeFileSync(full(file), content);
				if (!file.startsWith('app/')) fs.utimesSync(full(file), PACKED, PACKED);
			}
			events.push([full(file), before ? ts.FileWatcherEventKind.Changed : ts.FileWatcherEventKind.Created]);
		}
		return events;
	};
	write(files);
	const host = ts.createSolutionBuilderWithWatchHost(system, (...args) => (builds++, ts.createEmitAndSemanticDiagnosticsBuilderProgram(...args)), d => errors.push(`TS${d.code}`), () => {}, () => {});
	const watch = ts.createSolutionBuilderWithWatch(host, projects.map(full), {});
	watch.build();
	return {
		/** The errors after the change, and how often a project was built. */
		change(changes) {
			errors.length = builds = 0;
			for (const [file, kind] of write(changes)) {
				for (const { callback } of [...watchers.get(file) ?? []]) callback(file, kind, kind === ts.FileWatcherEventKind.Deleted ? ts.missingFileModifiedTime : fs.statSync(file).mtime);
				if (kind !== ts.FileWatcherEventKind.Changed) for (const { folder, callback } of [...folders]) if (file.startsWith(`${folder}/`)) callback(file);
			}
			for (let i = 0; i < timers.length; i++) timers[i]?.();
			timers = [];
			return [...errors, `built ${builds}`];
		},
		/** The interval that the watcher of the file was made with, `undefined` if nobody watches it. */
		interval: file => watchers.get(full(file))?.map(w => w.interval).join(),
		count: () => watchers.size + folders.size,
		close: () => watch.close(),
	};
}
const manifest = JSON.stringify({ name: 'p', version: '1.0.0', types: 'index.d.ts' });
const LOW = 250, HIGH = 2000;

{
	const name = 'a new version with other names of files', version = n => ({ [`node_modules/p/a-${n}.d.ts`]: declare('number'), 'node_modules/p/index.d.ts': `export * from './a-${n}';\n` });
	const watch = start(name, { 'app/tsconfig.json': config(), 'app/i.ts': use('p'), 'node_modules/p/package.json': manifest, ...version(0) });
	const count = watch.count();
	check(`${name}: watched`, watch.interval('node_modules/p/a-0.d.ts'), `${LOW}`);
	check(`${name}: installed`, watch.change({ 'node_modules/p/a-0.d.ts': undefined, ...version(1) }), ['built 1']);
	check(`${name}: the old file is not watched`, watch.interval('node_modules/p/a-0.d.ts'), undefined);
	check(`${name}: the new file is`, watch.interval('node_modules/p/a-1.d.ts'), `${LOW}`);
	check(`${name}: the old file is there again`, watch.change({ 'node_modules/p/a-0.d.ts': declare('string') }), ['built 0']);
	for (let n = 1; n <= 20; n++) watch.change({ [`node_modules/p/a-${n}.d.ts`]: undefined, ...version(n + 1) });
	check(`${name}: watchers after 21 updates`, watch.count(), count);
	check(`${name}: the last one is seen`, watch.change({ 'node_modules/p/a-21.d.ts': declare('string') }), [WRONG, 'built 1']);
	watch.close();
}

/** The file goes and comes back, with another edit of the project in between, and is watched all the time. */
function goesAndComesBack(name, files, gone, back, [whileGone, afterwards], file = Object.keys(back)[0], projects = undefined) {
	const watch = start(name, files, projects), count = watch.count(), built = `built ${projects?.length ?? 1}`;
	check(`${name}: gone`, watch.change(gone), [...whileGone, built]);
	check(`${name}: watched`, watch.interval(file), `${HIGH}`);
	watch.change({ 'app/other.ts': 'export {};\n' });
	check(`${name}: watched after another edit`, watch.interval(file), `${HIGH}`);
	check(`${name}: back`, watch.change(back), [...afterwards, built]);
	check(`${name}: watched as before`, watch.interval(file), `${LOW}`);
	watch.change({ 'app/other.ts': undefined });
	check(`${name}: watchers`, watch.count(), count);
	watch.close();
}
const packaged = { 'app/tsconfig.json': config(), 'app/i.ts': use('p'), 'node_modules/p/package.json': manifest, 'node_modules/p/index.d.ts': declare('number') };
goesAndComesBack('a file of a package', packaged, { 'node_modules/p/index.d.ts': undefined }, { 'node_modules/p/index.d.ts': declare('string') }, [[MISSING], [WRONG]]);
goesAndComesBack('a package', packaged, { 'node_modules/p': undefined }, { 'node_modules/p/index.d.ts': declare('number'), 'node_modules/p/package.json': manifest }, [[MISSING], []]);
goesAndComesBack('a source file', { 'app/tsconfig.json': config(), 'app/i.ts': use('../lib/v'), 'lib/v.ts': 'export const v = 1;\n' }, { 'lib/v.ts': undefined }, { 'lib/v.ts': 'export const v = "";\n' }, [[MISSING], [WRONG]]);
goesAndComesBack('a file that hides another one', { 'app/tsconfig.json': config(), 'app/i.ts': use('../lib/v'), 'lib/v.ts': 'export const v = 1;\n', 'lib/v.d.ts': declare('number') }, { 'lib/v.ts': undefined }, { 'lib/v.ts': 'export const v = "";\n' }, [[], [WRONG]]);
goesAndComesBack('a file that only a comment names', { 'app/tsconfig.json': config(), 'app/i.ts': '/// <reference path="../lib/g.d.ts" />\nexport const w: number = g;\n', 'lib/g.d.ts': 'declare const g: number;\n' }, { 'lib/g.d.ts': undefined }, { 'lib/g.d.ts': 'declare const g: number;\n' }, [['TS6053', 'TS2304'], []]);
goesAndComesBack('a linked package', { 'app/tsconfig.json': config(), 'app/i.ts': use('p'), 'linked/index.d.ts': declare('number'), 'linked/package.json': manifest, 'node_modules/p': ['linked'] }, { 'linked/index.d.ts': undefined }, { 'linked/index.d.ts': declare('string') }, [[MISSING], [WRONG]]);
goesAndComesBack('a package of all types', { 'app/tsconfig.json': config({ types: ['*'], typeRoots: ['../types'] }), 'app/i.ts': 'export const w: number = g;\n', 'types/g/index.d.ts': 'declare const g: number;\n', 'types/h/index.d.ts': 'declare const h: number;\n' }, { 'types/g': undefined }, { 'types/g/index.d.ts': 'declare const g: number;\n' }, [['TS2304'], []]);
goesAndComesBack('a package of two projects', {
	...packaged,
	'app/tsconfig.json': config({ outDir: '../out/app' }),
	'b/tsconfig.json': config({ outDir: '../out/b' }),
	'b/i.ts': use('p'),
}, { 'node_modules/p/index.d.ts': undefined }, { 'node_modules/p/index.d.ts': declare('string') }, [[MISSING, MISSING], [WRONG, WRONG]], undefined, ['app', 'b']);

{
	const name = 'a file that nobody imports any more';
	const watch = start(name, { ...packaged, 'app/other.ts': use('../lib/v'), 'lib/v.ts': 'export const v = 1;\n' });
	check(`${name}: gone`, watch.change({ 'lib/v.ts': undefined }), [MISSING, 'built 1']);
	check(`${name}: the import too`, watch.change({ 'app/other.ts': 'export {};\n' }), ['built 1']);
	check(`${name}: not watched`, watch.interval('lib/v.ts'), undefined);
	check(`${name}: back`, watch.change({ 'lib/v.ts': 'export const v = 1;\n' }), ['built 0']);
	watch.close();
}

fs.rmSync(root, { recursive: true, force: true });
if (failed) {
	console.error(`FAIL: ${failed}`);
	process.exit(1);
}
console.log('PASS: a file that went is watched as long as the last build has missed it');
