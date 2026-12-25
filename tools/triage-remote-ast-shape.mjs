#!/usr/bin/env node
/**
 * The AST decoded from tsgo has stock's shape, and a host node finds its tsgo
 * counterpart by it.
 *
 * The default libraries of a program, and the declarations of a symbol in a
 * file no request has served yet, are tsgo's AST (RemoteNode), read by
 * stock's own services code and by API users that know the 6.0 AST. This parses the same texts with stock and walks both trees in
 * step, over the library files and the syntax fixture
 * (triage-remote-ast-shape/, with every JSDoc tag): kind and range of every node, every child
 * property stock's node has, every scalar SyntaxKind property, and the child
 * sequence of both walks (the bundle's ts.forEachChild, which reads the
 * properties by kind, and the node's own forEachChild).
 *
 * The heritage types of the open files (host nodes, mapped to tsgo's by range
 * and kind) and of the decoded ones answer stock's types: TypeScript 7.1
 * parses `implements X` and an interface's `extends X` as a TypeReference.
 *
 * KNOWN lists the differences that are left, each with its reason. A
 * difference without an entry fails, and so does an entry that matches
 * nothing.
 *
 * Usage: node tools/triage-remote-ast-shape.mjs [--all]
 *   --all: print every difference class, known ones included.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(self), '..');
const fixtureDir = self.replace(/\.mjs$/, '');
const stockTsPath = process.env.STOCK_TYPESCRIPT_PATH
	?? (process.env.STOCK_TSSERVER_PATH ? path.join(path.dirname(process.env.STOCK_TSSERVER_PATH), 'typescript.js') : undefined)
	?? '/tmp/stock-ts-p3/package/lib/typescript.js';

const COMMENT_TEXT = "tsgo keeps a comment's text in a JSDocText child; stock keeps it in the string `comment`, no child";
const KNOWN = [
	{ cls: /^(JSDoc\w+|FirstJSDocTagNode|LastJSDocTagNode) (ts|node)\.forEachChild$/, reason: COMMENT_TEXT },
	{ cls: /\.jsDoc\[\] JSDocComment (pos|start)$/, reason: 'a JSDoc node\'s pos is the end of the previous token, not its `/**`; getStart() then stops at a comment that stands before it, if there is one' },
	{ cls: /^JSDocComment\.tags(\[\] FirstJSDocTagNode end|: list length)$/, reason: 'two tag lists differ in where a tag that the parser does not know ends' },
	{ cls: /^JSDocComment\.tags(\[\] JSDocSeeTag end|: list end)$/, reason: 'a `@see` with only a name, at the end of a comment, ends behind the space that follows' },
	{ cls: /^(JSDocComment\.tags\[\] kind: JSDoc(Class|Enum|Author)Tag is FirstJSDocTagNode|JSDocEnumTag\.typeExpression: .* is missing)$/, reason: 'TypeScript 7 does not know the tag' },
	{ cls: /^JSDoc(TypedefTag\.typeExpression JSDocTypeLiteral|CallbackTag\.typeExpression JSDocSignature) (pos|start)$/, reason: 'the type starts at its first `@property` or `@param`, in stock at the tag' },
	{ cls: /^ModuleDeclaration\.flags: (NestedNamespace)? is /, reason: '`@typedef {T} A.B`: the namespace has the flag of a written `namespace`' },
	{ cls: /^(FirstJSDocNode(\.type (kind: JSDoc(Unknown|Function|Namepath)Type is|JSDoc(Function|Namepath)Type end)| (ts|node)\.forEachChild)|JSDocTypeTag\.typeExpression FirstJSDocNode end$|JSDocFunctionType\.)/, reason: 'TypeScript 7 does not know the types `?`, `function(...)` and `module:...` of a comment' },
	{ cls: /^JSDocTemplateTag\.typeParameters: list (pos|end)$/, reason: 'the list has another range, its elements the same' },
	{ cls: /^ModuleDeclaration (ts|node)\.forEachChild$/, reason: 'the inner declarations of `namespace A.B` carry an `export` modifier' },
	{ cls: /^AssertClause( ts\.forEachChild|\.elements: list is missing)$|^ImportDeclaration\.assertClause: /, reason: 'import attributes are read as `attributes` only, not under the older names' },
	{ cls: /^PropertyDeclaration\.exclamationToken: /, reason: 'the `!` of a property is read as `postfixToken` only' },
	{ cls: /^FirstTemplateToken\.rawText: text is missing$/, reason: 'TypeScript 7 keeps no raw text of a template without substitutions' },
	// Ledger(ts7-heritage-qualifier-type)
	{ cls: /^type of heritage qualifier: \S+ is any$/, reason: "the namespace in a type reference's name has no type, in a heritage clause too" },
];

if (process.argv[2] === '--child') {
	child(process.argv[3]);
	process.exit(0);
}

function child(dir) {
	const require2 = createRequire(import.meta.url);
	const tnb = require2(path.join(repoRoot, 'lib', 'typescript.js'));
	const stock = require2(stockTsPath);
	const configFile = path.join(dir, 'tsconfig.json');
	const cfg = tnb.getParsedCommandLineOfConfigFile(configFile, {}, { ...tnb.sys, onUnRecoverableConfigFileDiagnostic(d) { throw new Error(JSON.stringify(d.messageText)); } });
	const program = tnb.createProgram({ rootNames: cfg.fileNames, options: cfg.options, host: tnb.createCompilerHost(cfg.options) });

	const SCALARS = ['token', 'operator', 'keywordToken', 'keyword', 'phaseModifier', 'isTypeOf', 'isTypeOnly', 'isExportEquals', 'escapedText', 'text', 'rawText'];
	const SKIP = new Set(['parent', 'original', 'symbol', 'jsDocCache', 'nextContainer', 'locals', 'flowNode', 'emitNode', 'checkJsDirective', 'commonJsModuleIndicator', 'externalModuleIndicator', 'imports', 'moduleAugmentations', 'ambientModuleNames', 'identifiers', 'parseDiagnostics', 'jsDocDiagnostics']);
	const diffs = new Map();
	let nodes = 0;
	let sf;
	const stockName = kind => stock.SyntaxKind[kind];
	const tnbName = kind => tnb.SyntaxKind[kind];
	const isNode = v => !!v && typeof v === 'object' && typeof v.kind === 'number' && typeof v.pos === 'number';
	const note = (cls, node) => {
		const d = diffs.get(cls) ?? { count: 0, example: '' };
		if (!d.count++) {
			const p = sf.getLineAndCharacterOfPosition(Math.max(0, node.getStart?.(sf) ?? node.pos));
			d.example = `${path.basename(sf.fileName)}:${p.line + 1}:${p.character + 1} ${JSON.stringify(sf.text.slice(node.pos, node.end).trim().slice(0, 60))}`;
		}
		diffs.set(cls, d);
	};
	const sequence = (lib, name, walk, node) => {
		const out = [];
		walk(node, c => { out.push(`${name(c.kind)}@${c.pos}-${c.end}`); });
		return out.join(' ');
	};
	const compare = (s, t, at) => {
		nodes++;
		const kind = stockName(s.kind);
		const other = tnbName(t.kind);
		if (kind !== other) note(`${at} kind: ${kind} is ${other}`, s);
		if (s.pos !== t.pos) note(`${at} ${kind} pos`, s);
		if (s.end !== t.end) note(`${at} ${kind} end`, s);
		if (s.getStart(sf) !== t.getStart()) note(`${at} ${kind} start`, s);
		for (const key of SCALARS) {
			if (s[key] === undefined || s.kind === stock.SyntaxKind.SourceFile) continue;
			const a = typeof s[key] === 'number' ? stockName(s[key]) : s[key];
			const b = typeof t[key] === 'number' ? tnbName(t[key]) : t[key];
			if (a !== b) note(`${kind}.${key}: ${typeof s[key] === 'string' ? 'text' : a} is ${b === undefined ? 'missing' : typeof b === 'string' && typeof s[key] === 'string' ? 'other text' : b}`, s);
		}
		if (stock.isModuleDeclaration(s)) {
			const flags = lib => ['NestedNamespace', 'Namespace', 'GlobalAugmentation'].filter(f => (lib === stock ? s : t).flags & lib.NodeFlags[f]).join('|');
			if (flags(stock) !== flags(tnb)) note(`${kind}.flags: ${flags(stock)} is ${flags(tnb) || 'none'}`, s);
		}
		if (kind === other) {
			const want = sequence(stock, stockName, stock.forEachChild, s);
			if (want !== sequence(tnb, tnbName, tnb.forEachChild, t)) note(`${kind} ts.forEachChild`, s);
			if (want !== sequence(tnb, tnbName, (n, cb) => n.forEachChild(cb), t)) note(`${kind} node.forEachChild`, s);
		}
		for (const key of Object.keys(s)) {
			if (SKIP.has(key)) continue;
			const a = s[key];
			const b = t[key];
			if (isNode(a)) {
				if (!isNode(b)) note(`${kind}.${key}: ${stockName(a.kind)} is ${b === undefined ? 'missing' : typeof b}`, a);
				else {
					if (b.parent !== t && a.parent === s) note(`${kind}.${key} parent`, a);
					compare(a, b, `${kind}.${key}`);
				}
			}
			else if (Array.isArray(a) && (a.length ? isNode(a[0]) : typeof a.pos === 'number')) {
				if (!Array.isArray(b)) note(`${kind}.${key}: ${a.length ? 'list' : 'empty list'} is ${b === undefined ? 'missing' : typeof b}`, s);
				else {
					if (a.length !== b.length) note(`${kind}.${key}: list length`, s);
					if (key !== 'jsDoc' && a.pos !== b.pos) note(`${kind}.${key}: list pos`, s);
					if (key !== 'jsDoc' && a.end !== b.end) note(`${kind}.${key}: list end`, s);
					for (let i = 0; i < Math.min(a.length, b.length); i++) compare(a[i], b[i], `${kind}.${key}[]`);
				}
			}
		}
	};
	// Which files a program hands out as RemoteSourceFiles depends on its host
	// (libraries always, others through a symbol's declarations); the decoded
	// files of the native project are the same objects, for any file.
	program.getTypeChecker().getTypeAtLocation(program.getSourceFile(cfg.fileNames[0]));
	const project = globalThis[Symbol.for('typescript-native-bridge.bridgeState')].session.directPrograms.values().next().value.deref().project;
	let files = 0;
	for (const fileName of cfg.fileNames) {
		const remote = project.program.getSourceFile(fileName);
		files++;
		sf = stock.createSourceFile(fileName, remote.text, { languageVersion: stock.ScriptTarget.ESNext, jsDocParsingMode: stock.JSDocParsingMode.ParseAll }, true);
		compare(sf, remote, 'SourceFile');
	}
	const stockProgram = stock.createProgram({ rootNames: cfg.fileNames, options: stock.getParsedCommandLineOfConfigFile(configFile, {}, { ...stock.sys, onUnRecoverableConfigFileDiagnostic() {} }).options });
	const stockChecker = stockProgram.getTypeChecker();
	const tnbChecker = program.getTypeChecker();
	let queries = 0;
	const ask = (s, t) => {
		const type = (checker, node) => checker.typeToString(checker.getTypeAtLocation(node));
		if (stock.isHeritageClause(s.parent) || stock.isIdentifier(s) || stock.isPropertyAccessExpression(s)) {
			queries++;
			const want = type(stockChecker, s);
			const got = type(tnbChecker, t);
			const inTypeClause = stock.isPartOfTypeNode(stock.findAncestor(s, stock.isExpressionWithTypeArguments));
			if (want !== got) note(inTypeClause && !stock.isPartOfTypeNode(s) ? `type of heritage qualifier: ${want.replace(/^typeof /, 'typeof_')} is ${got}` : `type of ${stockName(s.kind)} ${s.getText()}: ${want} is ${got}`, s);
		}
		const children = [];
		tnb.forEachChild(t, c => { children.push(c); });
		let i = 0;
		stock.forEachChild(s, c => { ask(c, children[i++]); });
	};
	const askHeritage = (s, t) => {
		for (let i = 0; i < s.statements.length; i++) {
			for (const [c, clause] of (s.statements[i].heritageClauses ?? []).entries()) {
				for (const [n, type] of clause.types.entries()) ask(type, t.statements[i].heritageClauses[c].types[n]);
			}
		}
	};
	for (const [name, t] of [['heritage.ts', program.getSourceFile(path.join(dir, 'heritage.ts'))], ['heritage-types.d.ts', project.program.getSourceFile(path.join(dir, 'heritage-types.d.ts'))]]) {
		sf = stockProgram.getSourceFile(path.join(dir, name));
		askHeritage(sf, t);
	}
	console.log('\n' + JSON.stringify({ queries, files, nodes, diffs: [...diffs].map(([cls, d]) => ({ cls, ...d })) }));
}

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-remote-ast-shape-')));
let result;
try {
	for (const from of [path.join(repoRoot, 'lib'), fixtureDir]) {
		for (const name of fs.readdirSync(from)) {
			if (from === fixtureDir || /^lib\..*\.d\.ts$/.test(name)) fs.copyFileSync(path.join(from, name), path.join(dir, name));
		}
	}
	fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
		compilerOptions: { noLib: true, noEmit: true, types: [], target: 'esnext', module: 'esnext', moduleResolution: 'bundler', jsx: 'preserve', allowJs: true, experimentalDecorators: true },
		include: ['*'],
	}));
	const out = execFileSync(process.execPath, [self, '--child', dir], { encoding: 'utf8', maxBuffer: 1 << 28 });
	result = JSON.parse(out.split('\n').find(l => l.startsWith('{"queries"')));
}
finally {
	fs.rmSync(dir, { recursive: true, force: true });
}

const all = process.argv.includes('--all');
const used = new Set();
const failures = [];
for (const d of result.diffs.sort((a, b) => b.count - a.count)) {
	const known = KNOWN.find(k => k.cls.test(d.cls));
	if (known) used.add(known);
	else failures.push(d);
	if (all || !known) console.log(`${known ? 'known' : 'DIFF '} ${String(d.count).padStart(7)}  ${d.cls}  e.g. ${d.example}`);
}
const stale = KNOWN.filter(k => !used.has(k));
for (const k of stale) console.log(`STALE  ${k.cls}: ${k.reason}`);
console.log(`${result.files} files, ${result.nodes} nodes, ${result.queries} types of heritage nodes: ${failures.length} unexplained classes, ${stale.length} stale entries`);
if (failures.length || stale.length) process.exit(1);
