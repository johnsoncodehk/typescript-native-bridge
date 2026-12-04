#!/usr/bin/env node
/**
 * Witness f2hl-export-star: documentHighlights on an import reached through
 * `export *`. Stock keeps the binder's ExportSpecifier.symbol while walking the
 * re-export; TNB's RemoteNode-backed declaration lacked that field, so FAR
 * aborted and the IDE saw no highlights.
 *
 * Second phase (in-process, both builds): the symbol stored on a RemoteNode
 * ExportSpecifier must be the binder's — the specifier's own alias — even
 * when the first lookup arrives through `propertyName` (`inner` in
 * `export { inner as renamed }`), where the checker answers the aliased
 * target instead.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { resolveVolarRoot } from './volar-root.mjs';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const volarRoot = resolveVolarRoot();
const stockPath = process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js';
const tnbPath = path.join(repoRoot, 'lib', 'tsserver.js');

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-f2hl-export-star-'));
const pkg = path.join(fixture, 'node_modules/tnb-fixture-pkg');
const shared = path.join(fixture, 'node_modules/tnb-fixture-shared');
fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true });
fs.mkdirSync(path.join(shared, 'dist'), { recursive: true });

fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({
	name: 'tnb-fixture-pkg', version: '0.0.0', types: './dist/index.d.ts',
}));
fs.writeFileSync(path.join(pkg, 'dist/index.d.ts'), 'export * from "tnb-fixture-shared";\n');
fs.writeFileSync(path.join(shared, 'package.json'), JSON.stringify({
	name: 'tnb-fixture-shared', version: '0.0.0', types: './dist/index.d.ts',
}));
fs.writeFileSync(path.join(shared, 'dist/index.d.ts'), 'declare const starExportTarget: () => void;\nexport { starExportTarget };\ndeclare const inner: () => void;\nexport { inner as renamed };\n');
fs.writeFileSync(path.join(fixture, 'tsconfig.json'), JSON.stringify({
	compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler', noEmit: true },
}));

const renamedFile = path.join(fixture, 'renamed.ts');
fs.writeFileSync(renamedFile, 'import { renamed } from "tnb-fixture-pkg";\nrenamed();\n');
const file = path.join(fixture, 'main.ts');
const text = 'import { starExportTarget } from "tnb-fixture-pkg";\nstarExportTarget();\n';
fs.writeFileSync(file, text);

const positions = [text.indexOf('starExportTarget'), text.indexOf('starExportTarget', 10)];

async function run(tsserverPath, env) {
	return withTsserver({
		tsserverPath,
		args: ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'],
		env,
		volarRoot,
		deadlineMs: 120_000,
	}, async ({ send }) => {
		await send('configure', { preferences: {} });
		await send('updateOpen', {
			changedFiles: [], closedFiles: [],
			openFiles: [{ file, fileContent: text, projectRootPath: fixture }],
		});
		return Promise.all(positions.map(async position => {
			const highlights = await send('documentHighlights', {
				file, line: 1, offset: position + 1, filesToSearch: [file],
			});
			return [...new Set((highlights?.body ?? []).flatMap(item =>
				item.highlightSpans.map(span =>
					`${span.start.line}:${span.start.offset}:${span.end.offset - span.start.offset}`),
			))].sort();
		}));
	});
}

// The ExportSpecifier as stock's FAR meets it: walked out of the declaring
// file (a RemoteSourceFile under TNB, a bound SourceFile in stock), reached
// from the importer's alias.
function storedSpecifierSymbol(tsPath) {
	const ts = createRequire(import.meta.url)(tsPath);
	const host = { ...ts.sys, setTimeout, clearTimeout, setImmediate, clearImmediate, watchFile: () => ({ close() {} }), watchDirectory: () => ({ close() {} }) };
	const logger = { close() {}, hasLevel: () => false, loggingEnabled: () => false, perftrc() {}, info() {}, startGroup() {}, endGroup() {}, msg() {}, getLogFileName: () => undefined };
	const service = new ts.server.ProjectService({ host, logger, cancellationToken: ts.server.nullCancellationToken, useSingleInferredProject: false, useInferredProjectPerProjectRoot: false, typingsInstaller: ts.server.nullTypingsInstaller, session: undefined });
	service.openClientFile(renamedFile, undefined, undefined, fixture);
	const program = service.getDefaultProjectForFile(ts.server.toNormalizedPath(renamedFile), true).getLanguageService().getProgram();
	const checker = program.getTypeChecker();
	const importer = program.getSourceFile(renamedFile);
	const importName = importer.statements[0].importClause.namedBindings.elements[0].name;
	const target = checker.getImmediateAliasedSymbol(checker.getSymbolAtLocation(importName));
	const declaringFile = target.declarations.find(d => d.kind === ts.SyntaxKind.ExportSpecifier).getSourceFile();
	let specifier;
	const visit = node => {
		if (node.kind === ts.SyntaxKind.ExportSpecifier && node.propertyName) specifier = node;
		ts.forEachChild(node, visit);
	};
	visit(declaringFile);
	checker.getSymbolAtLocation(specifier.propertyName);
	const sym = specifier.symbol;
	return sym && { name: sym.name, flags: sym.flags, declarations: (sym.declarations ?? []).map(d => ts.SyntaxKind[d.kind]) };
}

console.log('=== WITNESS f2hl-export-star (highlights through `export *`) ===');
const tnb = await run(tnbPath, tnbHarnessEnv());
const stock = await run(stockPath, process.env);
const highlightsMatch = JSON.stringify(tnb) === JSON.stringify(stock);
if (!highlightsMatch) {
	console.log(`TNB   ${JSON.stringify(tnb)}`);
	console.log(`STOCK ${JSON.stringify(stock)}`);
}
const stockSymbol = storedSpecifierSymbol(path.join(path.dirname(stockPath), 'typescript.js'));
const tnbSymbol = storedSpecifierSymbol(path.join(repoRoot, 'lib', 'typescript.js'));
const symbolMatch = JSON.stringify(tnbSymbol) === JSON.stringify(stockSymbol);
console.log(`specifier symbol after a propertyName lookup: TNB ${JSON.stringify(tnbSymbol)} STOCK ${JSON.stringify(stockSymbol)}`);
const match = highlightsMatch && symbolMatch;
console.log(match ? 'VERDICT: PASS' : 'VERDICT: FAIL');
process.exit(match ? 0 : 1);
