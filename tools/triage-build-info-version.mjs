#!/usr/bin/env node
/**
 * Build-info version through stock's emitter and readers. A tool that wraps
 * tsc can give build info an extra version by text-patching the three places
 * stock writes and compares it — the emitter's
 * `const buildInfo = host.getBuildInfo() || { version }` (write),
 * `readBuilderProgram` and `getUpToDateStatusWorker` (`buildInfo.version !== version`)
 * — so build info written under another value is discarded as after a
 * TypeScript upgrade. That patch works on this fork only if every build info
 * it writes passes through that emitter line, and the version the readers
 * compare is the one written: a write that bypasses the emitter keeps the
 * bare version, and every unchanged run discards its build info.
 *
 * This applies those three patches to lib/_tsc.js (the stub reads the extra
 * version from BUILD_INFO_EXTRA_VERSION) and checks, for `-p --incremental`
 * and for `-b` (composite + noEmit), what stock 6.0.3 does:
 *   (i)   unchanged project, same extra version: build info reused (a marker
 *         planted in a cached diagnostic is reported), `-b` up to date;
 *   (ii)  extra version changed: build info discarded (the real diagnostic is
 *         reported, `-b` out of date for the version), then reused again;
 *   (iii) no extra version: the patched tsc writes the same build info as the
 *         unpatched one and reuses it.
 * On this fork -b's version-change rows are pinned as a known divergence (see
 * `check` below): -b build info is the Go side's, stamped and accepted on
 * tsgo's version.
 *
 * Usage: node tools/triage-build-info-version.mjs [libDir]   (default: lib/)
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { Module } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);

if (process.argv[2] === '--child') {
	// <self> --child <libDir> <patch|plain> <tsc args...>
	const [libDir, mode, ...args] = process.argv.slice(3);
	const tscPath = path.join(libDir, '_tsc.js');
	let text = fs.readFileSync(tscPath, 'utf8');
	if (mode === 'patch') {
		const replace = (search, fn) => {
			const after = text.replace(search, fn);
			if (after === text) throw new Error('patch did not match: ' + search);
			text = after;
		};
		replace(
			/\bconst buildInfo = host\.getBuildInfo\(\w*\) \|\|[^;]*;/,
			s => s + `\nbuildInfo.version = getVersionWithLanguagePlugins(compilerOptions);`,
		);
		replace(
			/function readBuilderProgram\(compilerOptions, host\) \{(?:(?!\nfunction )[^])*?buildInfo\.version !== version\b/,
			s => s.replace(/version$/, 'getVersionWithLanguagePlugins(compilerOptions)'),
		);
		replace(
			/function getUpToDateStatusWorker\(state, project, resolvedPath\) \{(?:(?!\nfunction )[^])*?buildInfo\.version !== version\b/,
			s => s.replace(/version$/, 'getVersionWithLanguagePlugins(project.options)'),
		);
		text += `\nfunction getVersionWithLanguagePlugins(options) {
	const extra = process.env.BUILD_INFO_EXTRA_VERSION;
	return extra ? version + "+" + extra : version;
}\n`;
	}
	process.argv = [process.argv[0], tscPath, ...args];
	const m = new Module(tscPath);
	m.filename = tscPath;
	m.paths = Module._nodeModulePaths(libDir);
	m._compile(text, tscPath);
} else {
	main();
}

function main() {
	// Real path: CI runs witnesses from a tools copy whose lib/ is a symlink into
	// the repo, and the bundle reads its package.json relative to its own path.
	const libDir = fs.realpathSync(process.argv[2] ?? path.join(path.dirname(self), '..', 'lib'));
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-build-info-version-'));
	const ERR = 'export const x: number = "real";\n';
	const OK = 'export const y: number = 1;\n';
	const REAL = "Type 'string' is not assignable to type 'number'.";
	const MARKER = 'STALE-BUILD-INFO-MARKER';
	let failures = 0;
	const fail = (msg, r) => {
		failures++;
		console.log(`FAIL ${msg}`);
		if (r) console.log(r.stdout.trimEnd().split('\n').map(l => '    | ' + l).join('\n'));
	};
	// Known divergence on this fork, owed: under -b the build info is written by
	// the Go side, stamped with tsgo's version, and accepted on that version by
	// getUpToDateStatusWorker and by Go's own reader, so neither the stamp nor
	// the readers a tool patches decide there (handoff: -b build-info ownership).
	// These rows still run: one that starts passing fails the witness, so the
	// pin is removed with the divergence. Against stock (a lib without the
	// bridge) every row is expected to pass.
	const isFork = fs.existsSync(path.join(libDir, '..', 'native', 'bridge.node'));
	const check = (ok, msg, r, buildModeOwnership = false) => {
		if (!(buildModeOwnership && isFork)) {
			if (!ok) fail(msg, r);
		} else if (ok) {
			fail(`${msg}: passes, but is pinned as the -b build-info ownership divergence; remove the pin`);
		} else {
			console.log(`KNOWN ${msg}`);
		}
	};

	function fixture(name, compilerOptions, files) {
		const dir = path.join(root, name);
		fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
		for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(dir, 'src', f), t);
		fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
			compilerOptions: { strict: true, types: [], noEmit: true, tsBuildInfoFile: 'tsconfig.tsbuildinfo', ...compilerOptions },
			include: ['src/**/*.ts'],
		}));
		return dir;
	}
	function tsc(dir, mode, extra, args) {
		const env = { ...process.env };
		delete env.BUILD_INFO_EXTRA_VERSION;
		if (extra) env.BUILD_INFO_EXTRA_VERSION = extra;
		const r = spawnSync(process.execPath, [self, '--child', libDir, mode, ...args, '--pretty', 'false'], { cwd: dir, env, encoding: 'utf8' });
		if (r.error || r.status === null || /patch did not match|^\s+at /m.test(r.stderr)) {
			console.log(r.stderr);
			throw new Error(`tsc ${args.join(' ')} did not run (status ${r.status})`);
		}
		return r;
	}
	const buildInfoText = dir => fs.readFileSync(path.join(dir, 'tsconfig.tsbuildinfo'), 'utf8');
	const buildInfoVersion = dir => JSON.parse(buildInfoText(dir)).version;
	// Replace the cached diagnostic's message: reported only if the build info is reused.
	function plantMarker(dir) {
		const file = path.join(dir, 'tsconfig.tsbuildinfo');
		const text = fs.readFileSync(file, 'utf8');
		// Stock caches the message text; tsgo caches the message key and arguments.
		const planted = text.replaceAll(`"${REAL}"`, `"${MARKER}"`).replaceAll('"messageArgs":["string","number"]', `"messageArgs":["${MARKER}","number"]`);
		if (planted === text && !text.includes(MARKER)) throw new Error(`no cached diagnostic to plant the marker in: ${text.slice(0, 400)}`);
		fs.writeFileSync(file, planted);
	}
	const reused = r => r.stdout.includes(MARKER);
	const checked = r => !reused(r) && r.stdout.includes(REAL);

	const P = ['-p', 'tsconfig.json'];
	const B = ['-b', 'tsconfig.json', '--verbose'];
	// Version mismatch: stock reports it with the version found in the build info.
	const outOfDateForVersion = (r, found) => r.stdout.includes(`was generated with version '${found}' that differs with current version`);
	const upToDate = r => /is up to date because/.test(r.stdout);

	// One sequence per mode, the same for -p and -b: what is checked is whether
	// the cached diagnostic (planted marker) or a fresh check is reported.
	for (const [label, options, args] of [['-p --incremental', { incremental: true }, P], ['-b composite', { composite: true }, B]]) {
		const tag = label.split(' ')[0];
		const dir = fixture(`reuse${tag}`, options, { 'a.ts': ERR, 'b.ts': OK });
		let r = tsc(dir, 'patch', 'A', args);
		const vA = buildInfoVersion(dir);
		const b = tag === '-b';
		check(checked(r), `${label} fresh, extra A: expected the real diagnostic`, r);
		check(vA.split('+')[1] === 'A', `${label} fresh, extra A: build info version is '${vA}', want '<version>+A'`, undefined, b);
		plantMarker(dir);
		r = tsc(dir, 'patch', 'A', args);
		check(reused(r), `(i) ${label} unchanged, extra A: build info not reused`, r);
		r = tsc(dir, 'patch', 'B', args);
		check(checked(r), `(ii) ${label} extra A -> B: build info not discarded`, r, b);
		if (b) check(outOfDateForVersion(r, vA), `(ii) ${label} extra A -> B: not out of date for the version`, r, b);
		const vB = buildInfoVersion(dir);
		check(vB.split('+')[1] === 'B', `(ii) ${label} extra B: build info version is '${vB}', want '<version>+B'`, undefined, b);
		plantMarker(dir);
		r = tsc(dir, 'patch', 'B', args);
		check(reused(r), `(ii) ${label} unchanged after the change, extra B: build info not reused`, r);
	}

	// -b on an error-free project: up to date while nothing changes, out of date
	// for the version when the extra version changes, up to date again after.
	{
		const dir = fixture('uptodate-b', { composite: true }, { 'b.ts': OK });
		tsc(dir, 'patch', 'A', B);
		const vA = buildInfoVersion(dir);
		let r = tsc(dir, 'patch', 'A', B);
		check(upToDate(r), '(i) -b clean, extra A: not up to date', r);
		r = tsc(dir, 'patch', 'B', B);
		check(outOfDateForVersion(r, vA), '(ii) -b clean, extra A -> B: not out of date for the version', r, true);
		r = tsc(dir, 'patch', 'B', B);
		check(upToDate(r), '(ii) -b clean, extra B again: not up to date', r);
	}

	// (iii) No extra version: the patched tsc writes what the unpatched one
	// writes, and reuses it.
	for (const [label, options, args] of [['-p --incremental', { incremental: true }, P], ['-b composite', { composite: true }, B]]) {
		const tag = label.split(' ')[0];
		const plain = fixture(`plain${tag}`, options, { 'a.ts': ERR, 'b.ts': OK });
		const patched = fixture(`patched${tag}`, options, { 'a.ts': ERR, 'b.ts': OK });
		tsc(plain, 'plain', undefined, args);
		tsc(patched, 'patch', undefined, args);
		check(buildInfoText(plain) === buildInfoText(patched), `(iii) ${label}: patched tsc without an extra version writes other build info than the unpatched one`);
		for (const [dir, mode] of [[plain, 'plain'], [patched, 'patch']]) {
			plantMarker(dir);
			const r = tsc(dir, mode, undefined, args);
			check(reused(r), `(iii) ${label} ${mode} unchanged: build info not reused`, r);
		}
	}

	fs.rmSync(root, { recursive: true, force: true });
	if (failures) {
		console.log(`VERDICT: FAIL (${failures})`);
		process.exit(1);
	}
	console.log(`ok build info version: written through the emitter, compared by the readers (-p --incremental; -b composite${isFork ? ', its version-change rows pinned as KNOWN' : ''})`);
}
