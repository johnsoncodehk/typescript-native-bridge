#!/usr/bin/env node
// Which witness runs in which job of ci.yml's matrix.
//
//   node tools/ci-witness-groups.mjs matrix   # {"include":[{index, witnesses}]}, for the prepare job
//   node tools/ci-witness-groups.mjs <index>  # the names of one group
//   node tools/ci-witness-groups.mjs smoke    # the names for nightly's macos-smoke job
//
// Every tools/triage-*.mjs is a witness. One that is not named here runs in the
// last group, so a new one needs no entry. Each job prints the seconds of its
// witnesses; when the last group takes longer than the others, name a slow one
// in another.

import * as fs from 'node:fs';
import * as path from 'node:path';

const GROUPS = [
	[
		'sweep-ls-throws',
		'triage-sim-edit',
		'triage-ls-declaration-identity',
		'triage-editor-requests',
		'triage-generation-retention',
		'triage-typeq-batch',
		'triage-light-stub-closed-project',
		'triage-cli-only-flags',
		'triage-f2r5-defcases',
		'triage-project-reference-redirect',
		'triage-f2qi-names',
		'triage-xrefs-diag-variants',
		'triage-wide-letters-services',
		'triage-file-objects',
	],
	[
		'triage-external-edits',
		'triage-framework-checks',
		'triage-global-diagnostics',
		'triage-diag-determinism',
		'triage-checker-fullwalk',
		'triage-build-second-project',
		'triage-build-again-in-process',
		'triage-spellnb-batch',
		'triage-qi-delete-min',
		'triage-f2r6-samevue',
		'triage-extra-extension-dts',
	],
	[
		'triage-disk-changes',
		'triage-names-of-open-files',
		'triage-build-memory',
		'triage-watch-rewritten-files',
		'triage-every-autoimport-details',
	],
];

// They measure and do not fail; run by hand.
const MEASUREMENTS = [
	'triage-completion-latency',
	'triage-postedit-latency',
	'triage-perf-edit-rpc',
	'triage-perf-qi-rpc',
	'triage-typing-cpuprof',
];

const OTHER_JOBS = [
	'triage-electron-abi', // ci.yml's build job, nightly's test-bridge-win32
	'triage-sim-nav-shard', // the sim-nav jobs
	'triage-signals', // nightly's macos-smoke: only macOS hides a flag of the handlers
];

// The matrix runs on Linux only. These run on a darwin-arm64 bridge too, because
// their subject depends on the platform. That job has no volar checkout, so a
// witness that uses tsserver-harness.mjs cannot join.
const PLATFORM_SMOKE = [
	'triage-cli-only-flags', // tsc on tiny fixtures, diagnostics byte-equal to stock
	'triage-project-reference-redirect', // LS host on a case-insensitive host; tsc -p/-b program files vs stock
	'triage-builder-keyform', // BuilderState keys vs resolvedPath: case folding on a case-insensitive host
	'triage-external-dts-flags', // node_modules flags of files under a /var -> /private/var realpath
	'triage-external-edits', // disk stamps (mtime granularity, inode reuse) per file system
	'triage-looked-up-paths', // links and folders per file system
	'triage-bridge-thread-race', // native module under worker_threads + teardown unload (dyld, not ld.so)
	'triage-napi-fuzz', // payload marshalling on arm64
	'triage-orphan-leak', // tsserver: signals, and the connection to the editor, per system
	'triage-signals', // a signal handler that the Go runtime installs once more
	'triage-case-sensitive-volume', // host vs executable case rule on a case-insensitive system; + case-sensitive APFS image under /Volumes (issue #84)
];

const named = [...GROUPS.flat(), ...MEASUREMENTS, ...OTHER_JOBS];
for (const name of [...named, ...PLATFORM_SMOKE]) {
	if (!fs.existsSync(path.join(import.meta.dirname, `${name}.mjs`))) throw new Error(`no tools/${name}.mjs`);
}
const rest = fs.readdirSync(import.meta.dirname)
	.filter((file) => /^triage-.*\.mjs$/.test(file))
	.map((file) => file.slice(0, -'.mjs'.length))
	.filter((name) => !named.includes(name));
const groups = [...GROUPS, rest];

const arg = process.argv[2];
if (arg === 'matrix') {
	console.log(JSON.stringify({ include: groups.map((witnesses, index) => ({ index, witnesses: witnesses.join(' ') })) }));
} else if (arg === 'smoke') {
	console.log(PLATFORM_SMOKE.join(' '));
} else if (groups[arg]) {
	console.log(groups[arg].join(' '));
} else {
	throw new Error(`usage: ci-witness-groups.mjs matrix | smoke | <0..${groups.length - 1}>`);
}
