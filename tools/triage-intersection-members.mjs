#!/usr/bin/env node
/**
 * The member list of an intersection type is that type's own. `A & B` and
 * `typeof A & typeof B` name the same declarations when an interface shares
 * its name with a namespace or a function (a companion object), and their
 * members are different: a list kept by the declarations' symbols gave the
 * second one the members of the first, a false TS2339 and a lost TS2322. Both
 * orders, checked against the errors stock 6.0.3 and tsgo report.
 *
 * And a "did you mean" on a large intersection does not read its `.d.ts`
 * through the host: the bridge's getHostBoundSf skips declaration files.
 *
 * Usage: node tools/triage-intersection-members.mjs [path/to/typescript.js]
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ts = require(path.resolve(process.argv[2] ?? path.join(repoRoot, 'lib', 'typescript.js')));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-intersection-members-'));
let failures = 0;
function check(label, got, want) {
	if (JSON.stringify(got) === JSON.stringify(want)) {
		console.log(`ok ${label}`);
		return;
	}
	console.error(`FAIL: ${label}\n  want ${JSON.stringify(want)}\n  got  ${JSON.stringify(got)}`);
	failures++;
}

const companions = `interface A { a: string }
namespace A { export const x = 1; }
interface B { b: string }
namespace B { export const y = 2; }
declare const instances: A & B;
declare const namespaces: typeof A & typeof B;
`;
const files = {
	'instances-first.ts': `${companions}const o1 = { ...instances };
export const s: string = o1.a;
const o2 = { ...namespaces };
export const n: number = o2.x;
export const wrong: string = o2.y;
`,
	'namespaces-first.ts': `${companions}export const o2 = { ...namespaces };
export const o1 = { ...instances };
export const s: string = o1.a;
export const n: number = o2.x;
export const key: keyof { [K in keyof (A & B)]: 1 } = "a";
`,
	'functions.ts': `interface Point { px: number }
function Point(px: number): Point { return { px }; }
Point.origin = 0;
interface Named { label: string }
function Named(label: string): Named { return { label }; }
Named.empty = "";
declare const both: Point & Named;
export const values = { ...both };
declare const constructors: typeof Point & typeof Named;
export const statics = { ...constructors };
export const used = [values.px, values.label, statics.origin, statics.empty];
`,
};
/** What stock 6.0.3 and pristine TypeScript 7.1.2 report. */
const expected = {
	'instances-first.ts': ['2322 wrong'],
	'namespaces-first.ts': [],
	'functions.ts': [],
};

try {
	// One program per file: the lists were shared between the checkers of a program.
	for (const [name, text] of Object.entries(files)) {
		const cwd = path.join(dir, path.basename(name, '.ts'));
		fs.mkdirSync(cwd);
		fs.writeFileSync(path.join(cwd, name), text);
		const configFile = path.join(cwd, 'tsconfig.json');
		fs.writeFileSync(configFile, JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: 'esnext', types: [] }, files: [name] }));
		const parsed = ts.getParsedCommandLineOfConfigFile(configFile, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: d => { throw new Error(String(d.messageText)); } });
		const program = ts.createProgram(parsed.fileNames, parsed.options, ts.createCompilerHost(parsed.options));
		check(name, program.getSemanticDiagnostics().map(d => `${d.code} ${d.file.text.substr(d.start, d.length)}`), expected[name]);
	}

	// A typo on a property of a large intersection, declared in a .d.ts.
	const cwd = path.join(dir, 'spelling');
	fs.mkdirSync(cwd);
	const configFilePath = path.join(cwd, 'tsconfig.json');
	const mainPath = path.join(cwd, 'main.ts');
	const bigPath = path.join(cwd, 'big.d.ts');
	const M = 100;
	const P = 200;
	const interfaces = Array.from({ length: M }, (_, m) => `interface I${m} {\n${Array.from({ length: P }, (_, p) => `  f${m}_${p}: number;\n`).join('')}}\n`);
	fs.writeFileSync(configFilePath, JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: 'esnext', types: [] }, include: ['*.ts'] }));
	fs.writeFileSync(bigPath, `${interfaces.join('')}\nexport declare const obj: ${interfaces.map((_, m) => `I${m}`).join(' & ')};\n`);
	const main = `import { obj } from './big';\nobj.f0_0x;\n`;
	fs.writeFileSync(mainPath, main);

	let bigReads = 0;
	const service = ts.createLanguageService({
		getScriptFileNames: () => [mainPath],
		getScriptVersion: () => '1',
		getScriptSnapshot: f => {
			if (path.resolve(f) === bigPath) bigReads++;
			return fs.existsSync(f) ? ts.ScriptSnapshot.fromString(fs.readFileSync(f, 'utf8')) : undefined;
		},
		getCurrentDirectory: () => cwd,
		getCompilationSettings: () => ({ strict: true, noEmit: true, target: ts.ScriptTarget.ESNext, types: [], configFilePath }),
		getDefaultLibFileName: o => ts.getDefaultLibFilePath(o),
		fileExists: ts.sys.fileExists,
		readFile: ts.sys.readFile,
		readDirectory: ts.sys.readDirectory,
		directoryExists: ts.sys.directoryExists,
		getDirectories: ts.sys.getDirectories,
		useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
		getNewLine: () => '\n',
	});
	const program = service.getProgram();
	const checker = program.getTypeChecker();
	const node = ts.getTokenAtPosition(program.getSourceFile(mainPath), main.indexOf('f0_0x'));
	const containingType = checker.getTypeAtLocation(node.parent.expression);
	bigReads = 0;
	const suggestion = checker.getSuggestedSymbolForNonexistentProperty(node, containingType);
	check('a "did you mean" on a large intersection', suggestion?.name, 'f0_0');
	check('it reads the .d.ts through the host', bigReads, 0);
}
finally {
	fs.rmSync(dir, { recursive: true, force: true });
}
if (failures) process.exit(1);
console.log('PASS');
