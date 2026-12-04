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
 *
 * documentHighlights inside that node_modules .d.ts, with no tab open on it:
 * stock answers at every identifier; the bridge answered [] because the
 * symbol's declarations stayed on tsgo's RemoteSourceFile while FAR searched
 * the host AST the Language Service walks (getHostBoundSf skipped every .d.ts
 * the host does not serve, even the one the program already holds).
 *
 * Rename at the importer of `renamed` (declared in node_modules) with the
 * tsserver default preferences: stock refuses ("You cannot rename elements
 * that are defined in a 'node_modules' folder"); the bridge's rename info read
 * the project session's useAliasesForRenames default (on) instead of the
 * request's unset providePrefixAndSuffixTextForRename (off) and allowed it,
 * with a location inside node_modules.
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
const sharedDts = path.join(shared, 'dist/index.d.ts');
const sharedText = 'declare const starExportTarget: () => void;\nexport { starExportTarget };\ndeclare const inner: () => void;\nexport { inner as renamed };\n';
fs.writeFileSync(sharedDts, sharedText);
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
		const highlights = await Promise.all(positions.map(async position => {
			const highlights = await send('documentHighlights', {
				file, line: 1, offset: position + 1, filesToSearch: [file],
			});
			return [...new Set((highlights?.body ?? []).flatMap(item =>
				item.highlightSpans.map(span =>
					`${span.start.line}:${span.start.offset}:${span.end.offset - span.start.offset}`),
			))].sort();
		}));
		// Rename of an import whose declaration sits in node_modules, with
		// providePrefixAndSuffixTextForRename unset (tsserver's default): stock
		// follows the specifier to that declaration and refuses.
		await send('updateOpen', {
			changedFiles: [], closedFiles: [],
			openFiles: [{ file: renamedFile, fileContent: fs.readFileSync(renamedFile, 'utf8'), projectRootPath: fixture }],
		});
		const rename = await send('rename', { file: renamedFile, line: 2, offset: 1 });
		// Highlights inside the declaring .d.ts, which no tab opened: the
		// identifiers of each line, local `inner` and `starExportTarget`
		// included. The importer's highlight that searches the .d.ts comes
		// first, so tsserver knows the file in both builds.
		await send('documentHighlights', { file: renamedFile, line: 2, offset: 1, filesToSearch: [renamedFile, sharedDts] });
		const declaringFileHighlights = [];
		for (const [lineIndex, line] of sharedText.split('\n').entries()) {
			for (const m of line.matchAll(/\b(starExportTarget|inner|renamed)\b/g)) {
				const result = await send('documentHighlights', { file: sharedDts, line: lineIndex + 1, offset: m.index + 1, filesToSearch: [sharedDts] });
				declaringFileHighlights.push(`${lineIndex + 1}:${m.index + 1} ${result?.success === false ? 'ERR' : (result?.body ?? []).flatMap(item => item.highlightSpans.map(span => `${span.start.line}:${span.start.offset}:${span.kind}`)).sort().join(',')}`);
			}
		}
		return {
			highlights,
			declaringFileHighlights,
			rename: rename?.body && {
				canRename: rename.body.info.canRename,
				locs: rename.body.locs.flatMap(group => group.locs.map(loc => `${path.relative(fixture, group.file)}:${loc.start.line}:${loc.start.offset}`)).sort(),
			},
		};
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

console.log('=== WITNESS f2hl-export-star (highlights and rename through `export *`) ===');
const tnb = await run(tnbPath, tnbHarnessEnv());
const stock = await run(stockPath, process.env);
const serverMatch = JSON.stringify(tnb) === JSON.stringify(stock);
console.log(`rename at the node_modules import: TNB ${JSON.stringify(tnb.rename)} STOCK ${JSON.stringify(stock.rename)}`);
if (!serverMatch) {
	console.log(`TNB   ${JSON.stringify(tnb)}`);
	console.log(`STOCK ${JSON.stringify(stock)}`);
}
const stockSymbol = storedSpecifierSymbol(path.join(path.dirname(stockPath), 'typescript.js'));
const tnbSymbol = storedSpecifierSymbol(path.join(repoRoot, 'lib', 'typescript.js'));
const symbolMatch = JSON.stringify(tnbSymbol) === JSON.stringify(stockSymbol);
console.log(`specifier symbol after a propertyName lookup: TNB ${JSON.stringify(tnbSymbol)} STOCK ${JSON.stringify(stockSymbol)}`);
const match = serverMatch && symbolMatch;
console.log(match ? 'VERDICT: PASS' : 'VERDICT: FAIL');
process.exit(match ? 0 : 1);
