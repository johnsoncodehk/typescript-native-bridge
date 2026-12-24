#!/usr/bin/env node
/**
 * Gate: the Go runtime inside native/bridge.node runs without async preemption
 * in every program that loads it, however that program was started.
 *
 * tools/build-bridge.js sets it with `-X runtime.godebugDefault=…`. The linker
 * ignores -X for a variable that does not exist, so a Go version that renames
 * it would turn the signal on again without a word. Two steps:
 *   1. the bridge's build record names the setting;
 *   2. a program linked by this Go with exactly that setting is not preempted,
 *      and the same program without it is (so that the probe can fail).
 *
 * Usage: npm run check:bridge-runtime   (after build:bridge; needs Go, no cgo)
 *        node tools/check-bridge-runtime.mjs <bridge.node>
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tools = path.dirname(fileURLToPath(import.meta.url));
const go = (...args) => execFileSync('go', args, { encoding: 'utf8', env: { ...process.env, CGO_ENABLED: '0', GOOS: '', GOARCH: '', GODEBUG: '' } });
const probe = (...flags) => go('run', ...flags, path.join(tools, 'bridge-runtime-probe.go')).trim();

const bridge = process.argv[2] ?? path.join(tools, '..', 'native', 'bridge.node');
const record = go('version', '-m', bridge);
const setting = /-X runtime\.godebugDefault=\S*?asyncpreemptoff=1(?=["\s])/.exec(record)?.[0];
const checks = [
	['the bridge is linked with asyncpreemptoff=1', setting !== undefined],
	['this Go honours the setting', setting !== undefined && probe(`-ldflags=${setting}`) === 'asyncpreemption=false'],
	['the probe sees preemption without it', probe() === 'asyncpreemption=true'],
];
for (const [label, ok] of checks) console.log(`${ok ? 'ok' : 'FAIL'} ${label}`);
process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
