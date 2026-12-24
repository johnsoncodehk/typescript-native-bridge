#!/usr/bin/env node
/**
 * Witness: a checker writes a type as a node or a text for a caller that names
 * no place (`typeToTypeNode(type, undefined, …)`, and what the type-tree plugin
 * asks, `symbolToParameterDeclaration(parameter, undefined)`), and the answer is
 * stock's. TypeScript 7 read the module format of the file of that place without
 * asking whether there is one, for a type that only a path through
 * `node_modules` can name under `node16`/`nodenext`: the process ended.
 *
 * Usage: STOCK_TSSERVER_PATH=... node tools/triage-type-node-without-place.mjs [path/to/typescript.js]
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FILES = {
	'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'nodenext', target: 'es2022', strict: true, noEmit: true, types: [] }, include: ['*.ts'] }),
	// `Hidden` is in a file that the package does not export: no import can name it.
	'node_modules/pkg/package.json': JSON.stringify({ name: 'pkg', version: '1.0.0', exports: { '.': { types: './index.d.ts' } } }),
	'node_modules/pkg/index.d.ts': 'import { Hidden } from "./internal/hidden.js"; export declare function make(): Hidden; export interface Opts { h: Hidden; g<T extends Hidden>(x: T): Hidden }',
	'node_modules/pkg/internal/hidden.d.ts': 'export interface Hidden { a: number }',
	// No `exports`, and a namespace as a type: what the type-tree plugin met.
	'node_modules/some-pkg/package.json': JSON.stringify({ name: 'some-pkg', version: '1.0.0', main: 'index.js', types: 'index.d.ts' }),
	'node_modules/some-pkg/index.d.ts': 'export declare const x: number;',
	'main.ts': `import { make, type Opts } from "pkg";
import type * as pkg from "some-pkg";
declare const opts: Opts;
declare function plugin<P extends typeof pkg>(ctx: { modules: { some: P; all: typeof pkg } }): void;
export const hidden = make();
opts.h;
opts.g;
plugin;
`,
};

if (process.argv[2] === '--child') child(process.argv[3], process.argv[4], process.argv[5]);
else parent();

function child(tsPath, dir, only) {
	const ts = createRequire(import.meta.url)(tsPath);
	const configPath = path.join(dir, 'tsconfig.json');
	const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(configPath, ts.sys.readFile).config, ts.sys, dir, undefined, configPath);
	const program = ts.createProgram(parsed.fileNames, { ...parsed.options, configFilePath: configPath });
	const checker = program.getTypeChecker();
	const sf = program.getSourceFile(path.join(dir, 'main.ts'));
	const [, , , , hidden, h, g, plugin] = sf.statements;
	const printer = ts.createPrinter();
	const text = node => node && printer.printNode(ts.EmitHint.Unspecified, node, sf);
	const type = checker.getTypeAtLocation(hidden.declarationList.declarations[0].name);
	const [hSymbol, gSymbol] = [h, g].map(s => checker.getSymbolAtLocation(s.expression.name));
	const [gSignature] = checker.getTypeAtLocation(g.expression).getCallSignatures();
	const [pluginSignature] = checker.getTypeAtLocation(plugin.expression).getCallSignatures();
	const F = ts.NodeBuilderFlags;
	const asks = {};
	for (const [name, flags] of [['none', F.None], ['UseFullyQualifiedType', F.UseFullyQualifiedType], ['NoTruncation|AllowNodeModulesRelativePaths', F.NoTruncation | F.UseFullyQualifiedType | F.AllowNodeModulesRelativePaths]]) {
		asks[`typeToTypeNode ${name}`] = () => text(checker.typeToTypeNode(type, undefined, flags));
		asks[`typeToString ${name}`] = () => checker.typeToString(type, undefined, flags);
		asks[`symbolToParameterDeclaration property ${name}`] = () => text(checker.symbolToParameterDeclaration(hSymbol, undefined, flags));
		asks[`symbolToParameterDeclaration method ${name}`] = () => text(checker.symbolToParameterDeclaration(gSymbol, undefined, flags));
		asks[`symbolToParameterDeclaration namespace ${name}`] = () => text(checker.symbolToParameterDeclaration(pluginSignature.getParameters()[0], undefined, flags));
		asks[`signatureToSignatureDeclaration ${name}`] = () => text(checker.signatureToSignatureDeclaration(gSignature, ts.SyntaxKind.CallSignature, undefined, flags));
		asks[`typeParameterToDeclaration ${name}`] = () => text(checker.typeParameterToDeclaration(gSignature.typeParameters[0], undefined, flags));
		asks[`typeParameterToDeclaration namespace ${name}`] = () => text(checker.typeParameterToDeclaration(pluginSignature.typeParameters[0], undefined, flags));
	}
	if (!only) return console.log(JSON.stringify(Object.keys(asks)));
	console.log(JSON.stringify(JSON.parse(only).map(ask => [ask, asks[ask]() ?? null])));
}

function parent() {
	const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	const stock = process.env.STOCK_TYPESCRIPT_PATH
		?? path.join(path.dirname(process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js'), 'typescript.js');
	const tnb = path.resolve(process.argv[2] ?? path.join(repoRoot, 'lib', 'typescript.js'));
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-type-node-place-')));
	const run = (tsPath, asks) => {
		const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', tsPath, dir, ...asks ? [JSON.stringify(asks)] : []], { encoding: 'utf8' });
		if (r.status !== 0) return undefined;
		return JSON.parse(r.stdout.trim().split('\n').pop());
	};
	let failed = 0;
	try {
		for (const [name, text] of Object.entries(FILES)) {
			fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
			fs.writeFileSync(path.join(dir, name), text);
		}
		const asks = run(stock);
		const expected = new Map(run(stock, asks));
		// One process for all, and one for each when that one ended.
		const got = new Map(run(tnb, asks) ?? asks.flatMap(ask => run(tnb, [ask]) ?? [[ask, 'THE PROCESS ENDED']]));
		for (const ask of asks) {
			if (expected.get(ask) === got.get(ask)) continue;
			failed++;
			console.log(`DIFF ${ask}\n  stock ${expected.get(ask)}\n  tnb   ${got.get(ask)}`);
		}
		console.log(`${asks.length} answers, ${failed} different`);
	}
	finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
	console.log(failed ? 'FAIL' : 'PASS');
	process.exitCode = failed ? 1 : 0;
}
