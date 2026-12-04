#!/usr/bin/env node
// Load native/bridge.node in this process and check its NAPI surface, so a
// binary that was built but never executed on its platform fails here
// (nightly macos-smoke, release's loadable bridge targets).
//   node tools/check-bridge-load.mjs
import { createRequire } from 'node:module';
import * as path from 'node:path';

const bridgePath = path.resolve(import.meta.dirname, '..', 'native', 'bridge.node');
let bridge;
try {
	bridge = createRequire(import.meta.url)(bridgePath);
} catch (e) {
	console.error(`FAIL: require(${bridgePath}) threw:`, e?.stack ?? e);
	process.exit(1);
}
console.log(`loaded ${bridgePath} (${process.platform}-${process.arch}), exports: ${Object.keys(bridge).join(',')}`);
if (typeof bridge.newSession !== 'function') {
	console.error('FAIL: newSession missing');
	process.exit(1);
}
