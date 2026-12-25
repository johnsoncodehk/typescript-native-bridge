#!/usr/bin/env node
/**
 * An install tells tsserver of every folder in `node_modules`, and tsserver
 * looks at each closed file below it. Where the config includes the folder that
 * `node_modules` is in, an install tells of every file too, and tsserver looks
 * for closed files whose path starts like that. TypeScript 6 goes through all
 * files that it knows for each of these events. With 1,500 packages that was
 * most of what an install cost, so TNB keeps their names in order and looks up
 * the start.
 *
 * That has to find the same files. This tells a project service of folders in a
 * random order while files are added, deleted and opened, and compares with a
 * look at every file: on a host that tells `A` from `a` and on one that does
 * not, and with folders whose names begin alike (`b`, `bc`). And the names are
 * put in order again only after a file was added, not for every event.
 *
 * Usage: node tools/triage-folder-events.mjs
 * Exit: 0 = the same files, and few passes through all files, 1 = FAIL.
 */
import { createRequire } from 'node:module';
import * as path from 'node:path';

const ts = createRequire(import.meta.url)(path.resolve(import.meta.dirname, '..', 'lib/typescript.js'));
const nothing = () => {}, logger = { hasLevel: () => false, loggingEnabled: () => false, info: nothing, msg: nothing, startGroup: nothing, endGroup: nothing, close: nothing, perftrc: nothing, getLogFileName: nothing };
let failed = 0;
const check = (ok, what) => {
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
	if (!ok) failed++;
};

/** The same numbers in every run. */
let state = 7;
const random = n => (state = state * 48271 % 2147483647) % n;

for (const isCaseSensitive of [true, false]) {
	const key = f => isCaseSensitive ? f : f.toLowerCase(), config = '/w/tsconfig.json', main = '/w/main.ts', onDisk = new Set([config, main]), tellers = {};
	const service = new ts.server.ProjectService({
		host: {
			...ts.sys,
			useCaseSensitiveFileNames: isCaseSensitive,
			getCurrentDirectory: () => '/w',
			fileExists: f => onDisk.has(key(f)),
			readFile: f => f === config ? '{ "compilerOptions": { "noLib": true, "types": [] } }' : onDisk.has(key(f)) ? 'export {};' : undefined,
			readDirectory: () => [main],
			directoryExists: d => d === '/w',
			getDirectories: () => [],
			realpath: f => f,
			getModifiedTime: f => onDisk.has(key(f)) ? new Date(1000) : undefined,
			watchFile: () => ({ close: nothing }),
			watchDirectory: (directory, tell) => {
				tellers[directory] ??= tell;
				return { close: nothing };
			},
			setTimeout: nothing,
			clearTimeout: nothing,
		},
		logger,
		cancellationToken: ts.server.nullCancellationToken,
		useSingleInferredProject: false,
		useInferredProjectPerProjectRoot: false,
	});
	service.openClientFile(main, 'export {};');
	const known = service.filenameToScriptInfo, told = [];
	service.refreshScriptInfo = service.onSourceFileChanged = info => told.push(info.path);
	let passes = 0;
	for (const name of ['forEach', 'keys', 'values', 'entries']) known[name] = (...args) => {
		passes++;
		return Map.prototype[name].apply(known, args);
	};
	const all = () => [...Map.prototype.values.call(known)];

	const folders = ['/w/node_modules', '/w/src'].flatMap(root => ['', '/b', '/bc', '/b/c', '/b-c', '/B', '/b/c/d', '/@s/b', '/@s'].map(f => root + f));
	const add = () => {
		const fileName = `${folders[random(folders.length)]}/${'fF'[random(2)]}${random(40)}.d.ts`;
		onDisk.add(key(fileName));
		service.getOrCreateScriptInfoForNormalizedPath(fileName, /*openedByClient*/ false);
	};
	const closed = () => {
		const files = all().filter(info => !info.isScriptOpen() && info.path !== key(config));
		return files[random(files.length)];
	};
	const open = () => service.getOrCreateScriptInfoForNormalizedPath(closed().fileName, /*openedByClient*/ true, 'export {};');
	const forget = () => service.deleteScriptInfo(closed());
	/** The files that an event reaches, by the event and by a look at each. The event of the config is of a path, and not only of a folder. */
	let found = 0, wrong = [];
	const ask = () => {
		const folder = folders[random(folders.length)], isOfPackages = folder.startsWith('/w/node_modules') && random(2) === 0, start = key(folder) + (isOfPackages ? '/' : '');
		told.length = 0;
		tellers[isOfPackages ? '/w/node_modules' : '/w'](folder);
		const want = all().filter(info => !info.isScriptOpen() && info.fileWatcher && (info.mTime !== undefined) === isOfPackages && info.path.startsWith(start)).map(info => info.path);
		found += want.length;
		if (`${told.toSorted()}` !== `${want.sort()}`) wrong.push(`${folder}: ${told.length} files, not ${want.length}`);
	};

	const host = isCaseSensitive ? '`A` is not `a`' : '`A` is `a`';
	for (let i = 0; i < 60; i++) add();
	for (let i = 0; i < 2000; i++) (random(4) ? ask : [add, add, add, add, forget, forget, random(4) ? add : open][random(7)])();
	check(!wrong.length && found > 5000, `${host}: the files that an event reaches are the ones that a look at each finds (${found} files)${wrong.length ? `: ${wrong.length} times not, ${wrong[0]}` : ''}`);
	check(all().some(info => info.isScriptOpen()) && known.size > 20, `${host}: some files are open`);

	passes = 0;
	for (let i = 0; i < 300; i++) ask();
	check(passes <= 1, `${host}: 300 events, ${passes} passes through all files`);
	passes = 0;
	for (let i = 0; i < 300; i++) {
		if (i % 30 === 0) for (let k = 0; k < 5; k++) add();
		if (i % 10 === 0) forget();
		ask();
	}
	check(passes <= 10, `${host}: 300 events while 50 files come in ten groups and 30 go, ${passes} passes`);
	check(!wrong.length, `${host}: and they are still the same files`);
}
console.log(failed ? `${failed} FAILED` : 'PASS');
process.exit(failed ? 1 : 0);
