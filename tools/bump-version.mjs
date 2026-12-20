#!/usr/bin/env node
/**
 * Bump package version. Format: <ts7>-bridge.<N>
 *
 *   ts7 = the TypeScript 7 release the typescript-go submodule is pinned to
 *         (its microsoft/TypeScript `v*` tag); the stock JS API in front of
 *         it stays the `typescript` submodule's, which the version does not name
 *
 * Rules:
 *   - same ts7 as the current version → `bridge.<N+1>`
 *   - otherwise                       → `bridge.0` (a new base, or a version
 *     of the earlier `<stock>-bridge.<N>.tsgo.<tsgo>` line)
 *
 * Usage: node tools/bump-version.mjs [--dry-run]
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PKG = path.join(REPO, 'package.json');
const VERSION_RE = /^(\d+\.\d+\.\d+)-bridge\.(\d+)$/;

export function computeNext(current, ts7) {
	const m = VERSION_RE.exec(current);
	const next = m && m[1] === ts7 ? Number(m[2]) + 1 : 0;
	return `${ts7}-bridge.${next}`;
}

export function readTs7Version(repo = REPO) {
	let tag;
	try {
		tag = execFileSync('git', ['describe', '--tags', '--match', 'v*', '--abbrev=0'], {
			cwd: path.join(repo, 'typescript-go'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
		}).trim();
	} catch (e) {
		throw new Error(`cannot resolve typescript-go version tag (v*): ${e.stderr?.trim() || e.message}`);
	}
	const v = tag.replace(/^v/, '');
	if (!/^7\.\d+\.\d+$/.test(v)) throw new Error(`unexpected typescript-go tag ${JSON.stringify(tag)}`);
	return v;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const dryRun = process.argv.includes('--dry-run');
	const raw = fs.readFileSync(PKG, 'utf8');
	const current = JSON.parse(raw).version;
	const ts7 = readTs7Version();
	const next = computeNext(current, ts7);
	console.log(`ts7=${ts7}`);
	console.log(`${current} -> ${next}${dryRun ? ' (dry-run)' : ''}`);
	if (!dryRun) {
		if (next === current) { console.log('already up to date'); process.exit(0); }
		const updated = raw.replace(/("version"\s*:\s*")[^"]*(")/, `$1${next}$2`);
		if (updated === raw) throw new Error('failed to locate version field in package.json');
		fs.writeFileSync(PKG, updated);
		execFileSync('npm', ['i', '--package-lock-only'], { cwd: REPO, stdio: 'inherit' });
	}
}
