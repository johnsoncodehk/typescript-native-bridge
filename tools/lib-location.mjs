// A location in a default-library file, keyed by the declaration it lands on.
//
// TNB serves tsgo's lib text (TypeScript 7.1.2's: `cmp lib/lib.dom.d.ts` with
// `git -C typescript-go show v7.1.2:tsc/internal/bundled/libs/lib.dom.d.ts`),
// stock serves its own (6.0.3); the two differ in line numbers (lib.dom.d.ts:
// `declare var console: Console;` is line 43807 in 7.1.2, 42905 in 6.0.3).
// Parity of a lib location is "the same declaration", so a lib location is
// keyed by the trimmed text of its line instead of the line number: a
// location on another declaration still differs.
import * as fs from 'node:fs';
import * as path from 'node:path';

const linesByFile = new Map();

/** True for a default-library file (lib.*.d.ts) of either side. */
export function isLibFile(fileName) {
	return /^lib\.[^/\\]*d\.ts$/.test(path.basename(fileName));
}

/** `<basename>|<trimmed line text>` for a 1-based line of a lib file. */
export function libLineKey(fileName, line) {
	let lines = linesByFile.get(fileName);
	if (!lines) {
		lines = fs.readFileSync(fileName, 'utf8').split(/\r?\n/);
		linesByFile.set(fileName, lines);
	}
	const text = lines[line - 1];
	if (text === undefined) throw new Error(`lib-location: ${fileName} has no line ${line}`);
	return `${path.basename(fileName)}|${text.trim()}`;
}

const topLevelDeclaration = /^(?:declare\s+)?(?:var|let|const|function|class|interface|type|namespace|enum)\s+([A-Za-z_$][\w$]*)/;

function declaredNames(libDir) {
	const names = new Set();
	for (const f of fs.readdirSync(libDir)) {
		if (!isLibFile(f)) continue;
		for (const line of fs.readFileSync(path.join(libDir, f), 'utf8').split(/\r?\n/)) {
			const m = topLevelDeclaration.exec(line);
			if (m) names.add(m[1]);
		}
	}
	return names;
}

/**
 * Names a top-level declaration of TNB's lib files introduces that no stock
 * lib file declares: globals of TypeScript 7.1.2's lib text (lib.dom.d.ts adds
 * CloseWatcher, SerialPort, WebTransportSendStream, …). A completion list
 * that offers globals offers them on TNB's side only; a witness drops exactly
 * these from TNB's list and prints what it dropped.
 */
export function libOnlyGlobalNames(tnbLibDir, stockLibDir) {
	const stock = declaredNames(stockLibDir);
	return new Set([...declaredNames(tnbLibDir)].filter((n) => !stock.has(n)));
}
