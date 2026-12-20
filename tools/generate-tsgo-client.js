"use strict";
// Regenerate the TypeScript 7 client's generated sources from the files the
// patches carry, with upstream's own generators (they need `npm ci` in
// typescript-go and Go):
//   src/api/sync/{api,types}.ts   <- src/api/async/{api,types}.ts (generateSync)
//   src/api/proto.generated.ts    <- tsc/internal/api/proto.go + proto_bridge.go (gen-proto)
// The patches never carry these files: build:js regenerates them after
// patch-tsgo, and save-tsgo-patches runs `--check` first, so a hand edit to a
// generated file (which the save would drop) fails the save instead.
//   node tools/generate-tsgo-client.js           # regenerate in place
//   node tools/generate-tsgo-client.js --check   # fail if the tree differs from the generators' output

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const subDir = path.resolve(__dirname, "..", "typescript-go");
const pkgRel = "packages/typescript";

const GENERATED = [
	`${pkgRel}/src/api/sync/api.ts`,
	`${pkgRel}/src/api/sync/types.ts`,
	`${pkgRel}/src/api/proto.generated.ts`,
];

function run(cmd, args, cwd) {
	const r = spawnSync(cmd, args, { cwd, stdio: ["ignore", "ignore", "inherit"] });
	if (r.status !== 0) {
		console.error(`generate-tsgo-client: ${cmd} ${args.join(" ")} failed (exit ${r.status ?? r.signal})`);
		process.exit(1);
	}
}

function generate() {
	run(process.execPath, ["--conditions", "@typescript/source", "scripts/generateSync.ts", "--force"], path.join(subDir, pkgRel));
	const proto = `../${pkgRel}/src/api/proto.generated.ts`;
	run("go", ["-C", "./tools", "run", "./gen-proto", "../tsc/internal/api/proto.go", proto], subDir);
	run(path.join(subDir, "node_modules", ".bin", "dprint"), ["fmt", `${pkgRel}/src/api/proto.generated.ts`], subDir);
}

if (require.main === module) {
	if (!process.argv.includes("--check")) {
		generate();
	}
	else {
		const before = new Map(GENERATED.map(rel => [rel, fs.readFileSync(path.join(subDir, rel))]));
		generate();
		const stale = GENERATED.filter(rel => !before.get(rel).equals(fs.readFileSync(path.join(subDir, rel))));
		if (stale.length) {
			// Put the tree back: a hand edit is the author's work, not ours to discard.
			for (const rel of stale) fs.writeFileSync(path.join(subDir, rel), before.get(rel));
			console.error(`generate-tsgo-client: generated files differ from their generators' output:\n  ${stale.join("\n  ")}\nEdit the source (async/api.ts, proto.go, proto_bridge.go) and run node tools/generate-tsgo-client.js.`);
			process.exit(1);
		}
		console.log(`generate-tsgo-client: ${GENERATED.length} generated files match their generators`);
	}
}

module.exports = { GENERATED };
