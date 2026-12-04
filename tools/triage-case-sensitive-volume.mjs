#!/usr/bin/env node
/**
 * Issue #84 witness: one case rule per process, the host's.
 *
 * Stock decides case sensitivity once per process by asking whether the
 * typescript bundle's own file exists under swapped case (sys.ts). tsgo asks
 * the same question of its own executable (osvfs). In the bridge that
 * executable is node — or the editor's Electron helper — not the package, so
 * a package on a case-sensitive APFS volume mounted under macOS's
 * case-insensitive /Volumes got two answers: the host keyed
 * /Volumes/Develop/... as written while tsgo folded it to
 * /volumes/develop/..., tsserver filed the folded spelling as a second
 * ScriptInfo, and the open file fell into an inferred project ("No
 * tsconfig"). The bridge session now takes the host's answer.
 *
 * A child process inverts ts.sys.useCaseSensitiveFileNames before the
 * bridge session exists — the one input the host's decision comes from — so
 * the host's rule and the node executable's probe disagree, as on the
 * reporter's machine. On a case-sensitive system (Linux) the flip is the
 * reverse of the report (case-insensitive host, case-sensitive executable
 * volume); on a case-insensitive one (Windows, macOS) it is the report's
 * direction. Either way the bridge's rule (read back from Go's initialize)
 * must equal the host's, and stock under the same flip is the oracle: both
 * open files belong to the configured project, the program finds each by its
 * ScriptInfo path, and no ScriptInfo appears under a spelling nobody opened.
 * The mixed-folding layout itself (a case-insensitive mount prefix over a
 * case-sensitive volume) needs macOS: there a second phase builds it on a
 * case-sensitive APFS image (nightly macos-smoke; the PR matrix is Linux).
 *
 * Stock side: STOCK_TYPESCRIPT_PATH, else derived from STOCK_TSSERVER_PATH
 * (CI), else /tmp/stock-ts-p3/package/lib/typescript.js.
 *
 * Usage: node tools/triage-case-sensitive-volume.mjs
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const thisFile = import.meta.filename;
const repoRoot = path.resolve(import.meta.dirname, '..');
const BRIDGE_STATE = Symbol.for('typescript-native-bridge.bridgeState');

if (process.argv[2] === '--probe') {
	probe(process.argv[3], process.argv[4], process.argv.slice(5));
}

// Child: open each file through a fresh project service and report where it
// landed. One process per engine and phase — the case rule is process-wide
// on both engines, and the flip has to precede the bridge session.
function probe(tsPath, dir, args) {
	const ts = createRequire(import.meta.url)(tsPath);
	const [flip, ...files] = args;
	if (flip === 'flip') ts.sys.useCaseSensitiveFileNames = !ts.sys.useCaseSensitiveFileNames;
	const logger = {
		hasLevel: () => false,
		loggingEnabled: () => false,
		write() {},
		writeLogFile() {},
		info() {},
		msg() {},
		verbose() {},
		startGroup() {},
		endGroup() {},
		getLevel: () => 0,
	};
	const service = new ts.server.ProjectService({
		host: ts.sys,
		logger,
		cancellationToken: ts.server.nullCancellationToken,
		useSingleInferredProject: false,
		useInferredProjectPerProjectRoot: false,
	});
	service.setHostConfiguration({ preferences: { includePackageJsonAutoImports: 'off' } });
	const opened = {};
	for (const rel of files) {
		const fileName = path.join(dir, rel);
		service.openClientFile(fileName, fs.readFileSync(fileName, 'utf8'), undefined, dir);
		const info = service.getScriptInfo(fileName);
		const project = service.getDefaultProjectForFile(info.fileName, true);
		const program = project.getLanguageService(true).getProgram();
		opened[rel] = {
			project: ts.server.ProjectKind[project.projectKind],
			config: project.getConfigFilePath?.() ?? null,
			inProgram: !!program.getSourceFileByPath(info.path),
		};
	}
	// Every spelling of a fixture file the service holds: a folded twin of an
	// opened file shows up here.
	const lowerDir = dir.toLowerCase();
	const scriptInfos = [...service.filenameToScriptInfo.values()]
		.map(i => i.fileName)
		.filter(f => f.toLowerCase().startsWith(lowerDir))
		.sort();
	console.log(JSON.stringify({
		hostCaseSensitive: ts.sys.useCaseSensitiveFileNames,
		bridgeCaseSensitive: globalThis[BRIDGE_STATE]?.useCaseSensitive ?? null,
		opened,
		scriptInfos,
	}));
	process.exit(0);
}

function runProbe(label, tsPath, dir, flip, files) {
	const r = spawnSync(process.execPath, [thisFile, '--probe', tsPath, dir, flip, ...files], { encoding: 'utf8' });
	const line = r.stdout.trim().split('\n').pop();
	if (r.status !== 0 || !line?.startsWith('{')) {
		failures.push(`${label}: probe exited ${r.status}\n${r.stderr.trim().split('\n').slice(-8).join('\n')}`);
		return undefined;
	}
	return JSON.parse(line);
}

const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };

// The membership every engine must report: each opened file in the
// configured project, found by its own path, held under its opened spelling
// only.
function checkMembership(label, r, dir, files) {
	for (const rel of files) {
		const o = r.opened[rel];
		check(o.project === 'Configured' && o.config === path.join(dir, 'tsconfig.json'),
			`${label}: ${rel} landed in ${o.project} (${o.config}), expected Configured (${path.join(dir, 'tsconfig.json')})`);
		check(o.inProgram, `${label}: ${rel} — program.getSourceFileByPath(info.path) misses the opened file`);
	}
	const expected = files.map(rel => path.join(dir, rel)).sort();
	check(JSON.stringify(r.scriptInfos) === JSON.stringify(expected),
		`${label}: ScriptInfos ${JSON.stringify(r.scriptInfos)}, expected only the opened spellings ${JSON.stringify(expected)}`);
}

function writeProject(dir, srcDir, files) {
	fs.mkdirSync(path.join(dir, srcDir), { recursive: true });
	fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
		include: [srcDir],
		compilerOptions: { strict: true, target: 'es2022', module: 'esnext', moduleResolution: 'bundler', types: [], noEmit: true },
	}));
	const [main, other] = files;
	const otherSpec = './' + path.basename(other, '.ts');
	fs.writeFileSync(path.join(dir, main), `import { helper } from "${otherSpec}";\nexport const x: number = helper();\n`);
	fs.writeFileSync(path.join(dir, other), 'export function helper(): number { return 1; }\n');
}

const stockTsPath = process.env.STOCK_TYPESCRIPT_PATH
	?? (process.env.STOCK_TSSERVER_PATH ? path.join(path.dirname(process.env.STOCK_TSSERVER_PATH), 'typescript.js') : undefined)
	?? '/tmp/stock-ts-p3/package/lib/typescript.js';
{
	// Mixed case on every level so a fold is visible whichever way the
	// flip goes.
	const files = ['Src/Main.ts', 'Src/Other.ts'];
	const results = {};
	for (const [engine, tsPath] of [['tnb', path.join(repoRoot, 'lib', 'typescript.js')], ['stock', stockTsPath]]) {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `TnbCase84-${engine}-`)));
		writeProject(dir, 'Src', files);
		const r = runProbe(`flip/${engine}`, tsPath, dir, 'flip', files);
		fs.rmSync(dir, { recursive: true, force: true });
		if (!r) continue;
		results[engine] = r;
		checkMembership(`flip/${engine}`, r, dir, files);
	}
	if (results.tnb) {
		check(results.tnb.bridgeCaseSensitive === results.tnb.hostCaseSensitive,
			`flip/tnb: bridge case rule ${results.tnb.bridgeCaseSensitive} != host's ${results.tnb.hostCaseSensitive}`);
	}
	if (results.tnb && results.stock) {
		check(results.tnb.hostCaseSensitive === results.stock.hostCaseSensitive,
			`flip: engines ran under different host rules (tnb ${results.tnb.hostCaseSensitive}, stock ${results.stock.hostCaseSensitive})`);
	}
	console.log(`host case rule (flipped) ${results.tnb?.hostCaseSensitive}, bridge ${results.tnb?.bridgeCaseSensitive}`);
}
// The report's own layout needs macOS; nightly's macos-smoke job runs this
// witness there (PLATFORM_SMOKE in ci-witness-groups.mjs).
if (process.platform === 'darwin') apfsPhase();

// macOS: the reporter's layout for real. A case-sensitive APFS sparse image is attached under /Volumes (no
// privileges needed), the built package and a lowercase-named project are
// copied onto it, and a child opens the project through the mixed-case mount
// path. The preconditions are asserted, not assumed: the child's sys must
// answer case-sensitive and node's own path must exist under swapped case
// (the executable sits on the case-insensitive system volume).
function apfsPhase() {
	const swapCase = s => s.replace(/[a-zA-Z]/g, c => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
	const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-case84-'));
	const image = path.join(work, 'volume.sparseimage');
	const hdiutil = (...args) => {
		const r = spawnSync('hdiutil', args, { encoding: 'utf8' });
		if (r.status !== 0) throw new Error(`hdiutil ${args.join(' ')} exited ${r.status}: ${r.stderr.trim()}`);
		return r.stdout;
	};
	hdiutil('create', '-quiet', '-type', 'SPARSE', '-size', '1g', '-fs', 'Case-sensitive APFS', '-volname', 'TnbCase84', image);
	const attached = hdiutil('attach', '-nobrowse', '-noautoopen', '-noverify', image);
	const mount = /\t(\/Volumes\/[^\t\n]+)\s*$/m.exec(attached)?.[1].trim();
	if (!mount) throw new Error(`hdiutil attach printed no /Volumes mount point:\n${attached}`);
	try {
		// The package must live on the volume: the host's probe keys on where
		// the bundle is, and node resolves a symlink to its target.
		// The checkout behind lib/ (ci-run-witnesses.sh symlinks lib/, not
		// package.json, into its tools copy).
		const checkout = path.dirname(fs.realpathSync(path.join(repoRoot, 'lib')));
		const pkg = path.join(mount, 'pkg');
		for (const part of ['lib', 'native', 'vendor', 'package.json']) {
			fs.cpSync(path.join(checkout, part), path.join(pkg, part), { recursive: true, dereference: true });
		}
		// Lowercase below the mount point, as in the report: the folded
		// spelling of the mount prefix then names the same files.
		const dir = path.join(mount, 'repo');
		const files = ['src/main.ts', 'src/other.ts'];
		writeProject(dir, 'src', files);
		check(fs.existsSync(swapCase(process.execPath)),
			`apfs: precondition — node (${process.execPath}) is not on a case-insensitive volume, so the executable probe cannot disagree`);
		const r = runProbe('apfs/tnb', path.join(pkg, 'lib', 'typescript.js'), dir, 'keep', files);
		if (r) {
			check(r.hostCaseSensitive === true, `apfs: precondition — host sys on ${mount} answered case-insensitive`);
			check(r.bridgeCaseSensitive === true, `apfs: bridge case rule ${r.bridgeCaseSensitive}, expected the host's true`);
			checkMembership('apfs/tnb', r, dir, files);
			console.log(`apfs: ${mount} host case rule ${r.hostCaseSensitive}, bridge ${r.bridgeCaseSensitive}`);
		}
	} finally {
		hdiutil('detach', '-force', mount);
		fs.rmSync(work, { recursive: true, force: true });
	}
}

if (failures.length) {
	console.error('FAIL');
	for (const f of failures) console.error(`  ${f}`);
	process.exit(1);
}
console.log(`ok case-sensitive-volume${process.platform === 'darwin' ? ' (+apfs)' : ''}: #84 the bridge takes the host's case rule; open files stay in their configured project`);
process.exit(0);
