#!/usr/bin/env node
/**
 * Bump package version. Format: <stock>-tsgo.<ts7>.bridge.<N>
 *
 *   stock = the `typescript` submodule's package.json version: the JS API in
 *           front of the checker, the number peer ranges check (typescript-eslint
 *           `>=4.8.4 <6.1.0`) and VS Code version-gates on
 *   ts7   = the TypeScript 7 release the typescript-go submodule is pinned to
 *           (its microsoft/TypeScript `v*` tag): the checker
 *   N     = the bridge's own release counter, last so that ordering holds
 *           under every bump (stock, ts7 or bridge)
 *
 * Rules:
 *   - same stock and ts7 as the current version → `bridge.<N+1>`
 *   - otherwise                                 → `bridge.0` (a new base, or a
 *     version of the earlier `<stock>-bridge.<N>.tsgo.<tsgo>` line, which is
 *     only read)
 *
 * Usage: node tools/bump-version.mjs [--dry-run]
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PKG = path.join(REPO, 'package.json');
const VERSION_RE = /^(\d+\.\d+\.\d+)-tsgo\.(\d+\.\d+\.\d+)\.bridge\.(\d+)$/;
const OLD_VERSION_RE = /^\d+\.\d+\.\d+-bridge\.\d+\.tsgo\.\d+\.\d+\.\d+$/;

export function computeNext(current, stock, ts7) {
	const m = VERSION_RE.exec(current);
	if (!m && !OLD_VERSION_RE.test(current)) {
		throw new Error(`current version ${JSON.stringify(current)} is neither <stock>-tsgo.<ts7>.bridge.<N> nor <stock>-bridge.<N>.tsgo.<tsgo>`);
	}
	const next = m && m[1] === stock && m[2] === ts7 ? Number(m[3]) + 1 : 0;
	return `${stock}-tsgo.${ts7}.bridge.${next}`;
}

export function readStockVersion(repo = REPO) {
	const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'typescript/package.json'), 'utf8'));
	if (!/^\d+\.\d+\.\d+$/.test(pkg.version ?? '')) throw new Error(`unexpected typescript/package.json version ${JSON.stringify(pkg.version)}`);
	return pkg.version;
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
	const stock = readStockVersion();
	const ts7 = readTs7Version();
	const next = computeNext(current, stock, ts7);
	console.log(`stock=${stock} ts7=${ts7}`);
	console.log(`${current} -> ${next}${dryRun ? ' (dry-run)' : ''}`);
	if (!dryRun) {
		if (next === current) { console.log('already up to date'); process.exit(0); }
		const updated = raw.replace(/("version"\s*:\s*")[^"]*(")/, `$1${next}$2`);
		if (updated === raw) throw new Error('failed to locate version field in package.json');
		fs.writeFileSync(PKG, updated);
		execFileSync('npm', ['i', '--package-lock-only'], { cwd: REPO, stdio: 'inherit' });
	}
}
