#!/usr/bin/env node
/**
 * Type-payload exhaustiveness audit: every data field stock puts on a Type
 * must cross the bridge with an equal value, or carry an explicit exemption.
 *
 * The bridge serializes types field-by-field (proto.go newTypeResponse →
 * arena readType → vendored TypeObject), so a field stock has but the bridge
 * doesn't carry is invisible until a consumer trips over it — empty-string
 * literal value (#16), stale bool literal value bits (#19), missing
 * intrinsicName on `false` (#22), type-parameter constraint (#23), tuple
 * labeledElementDeclarations (#52) all shipped that way. This probe turns that class from user-report-driven into
 * gate-driven: it walks a fixture covering every type class, takes each type
 * from stock 6.0.3 (plain createProgram) and from TNB (watch/builder path, so
 * types really cross the bridge — arena transport), then recursively diffs
 * the payload. Stock own-keys not in the audit table and not exempted FAIL —
 * a future stock field or bridge drop turns the gate red.
 *
 * Tripwire scope: the tripwire enumerates Object.keys at auditPair time, so it
 * only sees own keys the fixture actually materializes. Public d.ts fields
 * stock caches onto the type lazily on first checker use — the constraint
 * family (IndexedAccessType simplifiedForReading/simplifiedForWriting via
 * getSimplifiedIndexedAccessType, resolvedBaseConstraint via
 * getResolvedBaseConstraint) and the transient EvolvingArrayType fields
 * (elementType/finalArrayType — evolving arrays are completed at every
 * getTypeAtLocation-observable point) never exist at auditPair time on the
 * fixture and are exempted in STOCK_INTERNAL_KEYS with reasons; the per-site
 * lazy cross-checks (getConstraint/getTypeArguments/getBaseTypes) are the
 * gate for the semantics those fields carry.
 *
 * Known reasonable differences are exempted inline with reasons
 * (STOCK_INTERNAL_KEYS / conditionalExemption / union multiset rule below).
 * Fields that cross lazily by design (typeArguments, constraint) are
 * cross-checked through the RPC path instead of being exempted blind.
 *
 * Two issue-#35 additions: (1) a bridge-side shape assertion per visited
 * type — every field that crosses as a wire handle must read back as an
 * object/array-of-objects, never a raw id, no matter which RPC delivered
 * the type (reading the field forces the bridge's lazy resolution); (2) a
 * getBaseTypes walk per site — typescript-eslint's containsAllTypesByName
 * recurses into base types and reads .target on each, and those types never
 * passed an adapter method (the leak the issue hit).
 *
 * Out of scope: signature payloads (triage-editor-requests) and
 * transport differential (triage-arena-parity). SubstitutionType (`NoInfer<T>`)
 * is compared by triage-checker-fullwalk.
 *
 * Usage: node tools/triage-type-field-audit.mjs [--simulate-mirror-drop] [--simulate-constraint-drop]
 * Env:   STOCK_TSSERVER_PATH  override stock tsserver.js path (default /tmp/stock-ts-p3/...);
 *        stock typescript.js is resolved as its sibling.
 *
 * --simulate-mirror-drop deletes the tuple-mirror fields off every bridge
 * reference whose target is a tuple before auditing, simulating a regression
 * in proto.go's "Mirror checker.isTupleType" logic. The bridge-side
 * tuple-reference invariant (auditPair) must turn the gate red; without it
 * both sides read undefined and the stock-driven diff stays silently green.
 */
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const require2 = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '..');
const stockTsserver = process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js';
const tsb = require2(path.join(repoRoot, 'lib', 'typescript.js')); // TNB
const tss = require2(path.join(path.dirname(stockTsserver), 'typescript.js')); // stock

// ── Fixture: one type class per site ─────────────────────────────────────
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-type-audit-'));
const src = `declare const es: "";
declare const s: "text";
declare const n: 42;
declare const neg: -7;
declare const bi: 123n;
declare const f: false;
declare const t: true;
declare const tl: \`a-\${string}-b\`;
declare const u: "a" | 1 | false;
declare const inter: { a: 1 } & { b: "x" };
interface Box<T> { x: T; }
declare const box: Box<string>;
declare const arr: string[];
declare const tup: [string, number?];
declare const rtup: readonly [string, ...number[]];
declare const ltup: [first: string, second?: number];
declare const pltup: [string, second: number];
declare function fpl(a: string, b?: number): void;
declare const ptup: Parameters<typeof fpl>;
declare const fn: <T extends string>(a: T, b?: number) => T;
enum E { A = 1, B = 2 }
enum SE { A = "a", B = "b" }
declare const e: E;
declare const ea: E.A;
declare const sea: SE.A;
declare const str: string;
declare const anyv: any;
declare const unkv: unknown;
declare const nev: never;
declare const und: undefined;
declare const nul: null;
declare const voidv: void;
declare const us: unique symbol;
const fresh = "hello";
type C<T> = T extends string ? 1 : 2;
declare function fc<T>(x: T): C<T>;
type M<T> = { [K in keyof T]?: T[K] };
declare function fm<T>(x: T): M<T>;
declare function fk<T>(x: T): keyof T;
declare function fu<T extends string>(x: T): Uppercase<T>;
declare function ftp<T extends string>(x: T): T;
declare function fia<T extends { a: string }>(x: T): T["a"];
declare function fiam<T extends { a: string; b: number }>(x: T): M<T>["a"];
interface ThisI { m(): this; }
interface AuditBase<T> { x: T; }
interface AuditDerived extends AuditBase<string> { y: number; }
declare const derived: AuditDerived;
type Pair<T> = [T, T];
declare const pair: Pair<string>;
declare const b: boolean;
declare const obj: object;
declare const klass: Klass;
class Klass { m(): void {} }
let evo = [];
evo.push(1);
type R<T> = { [K in keyof T as K extends string ? \`get\${Capitalize<K>}\` : never]: T[K] };
declare function fr<T>(x: T): R<T>;
`;
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
	compilerOptions: { strict: true, noEmit: true, target: 'es2022', module: 'esnext', moduleResolution: 'bundler', allowJs: true },
	include: ['a.ts', 'j.js'],
}));
fs.writeFileSync(path.join(dir, 'a.ts'), src);
fs.writeFileSync(path.join(dir, 'j.js'), `/** @typedef {{ a: number }} Alias */
/**
 * @typedef Properties
 * @property {string} p
 */
/**
 * @callback Callback
 * @param {string} s
 * @returns {number}
 */
export {};
`);

// Site specs: pick the same source node in each side's AST.
const SITES = [
	{ label: 'empty-string-literal', kind: 'decl', name: 'es' },
	{ label: 'string-literal', kind: 'decl', name: 's' },
	{ label: 'number-literal', kind: 'decl', name: 'n' },
	{ label: 'neg-number-literal', kind: 'decl', name: 'neg' },
	{ label: 'bigint-literal', kind: 'decl', name: 'bi' },
	{ label: 'false-literal', kind: 'decl', name: 'f' },
	{ label: 'true-literal', kind: 'decl', name: 't' },
	{ label: 'template-literal', kind: 'decl', name: 'tl' },
	{ label: 'union', kind: 'decl', name: 'u' },
	{ label: 'intersection', kind: 'decl', name: 'inter' },
	{ label: 'generic-object-ref', kind: 'decl', name: 'box' },
	{ label: 'array-ref', kind: 'decl', name: 'arr' },
	{ label: 'evolving-array', kind: 'decl', name: 'evo' },
	{ label: 'tuple', kind: 'decl', name: 'tup' },
	{ label: 'readonly-tuple', kind: 'decl', name: 'rtup' },
	{ label: 'labeled-tuple', kind: 'decl', name: 'ltup' },
	{ label: 'partial-labeled-tuple', kind: 'decl', name: 'pltup' },
	{ label: 'params-tuple', kind: 'decl', name: 'ptup' },
	{ label: 'function-type', kind: 'decl', name: 'fn' },
	{ label: 'enum', kind: 'decl', name: 'e' },
	{ label: 'enum-literal', kind: 'decl', name: 'ea' },
	{ label: 'string-enum-literal', kind: 'decl', name: 'sea' },
	{ label: 'intrinsic-string', kind: 'decl', name: 'str' },
	{ label: 'intrinsic-any', kind: 'decl', name: 'anyv' },
	{ label: 'intrinsic-unknown', kind: 'decl', name: 'unkv' },
	{ label: 'intrinsic-never', kind: 'decl', name: 'nev' },
	{ label: 'intrinsic-undefined', kind: 'decl', name: 'und' },
	{ label: 'intrinsic-null', kind: 'decl', name: 'nul' },
	{ label: 'intrinsic-void', kind: 'decl', name: 'voidv' },
	{ label: 'boolean', kind: 'decl', name: 'b' },
	{ label: 'object-keyword', kind: 'decl', name: 'obj' },
	{ label: 'unique-symbol', kind: 'decl', name: 'us' },
	{ label: 'fresh-literal', kind: 'init', name: 'fresh' },
	{ label: 'conditional', kind: 'ret', name: 'fc' },
	{ label: 'mapped', kind: 'ret', name: 'fm' },
	{ label: 'key-remap-mapped', kind: 'ret', name: 'fr' },
	{ label: 'index-keyof', kind: 'ret', name: 'fk' },
	{ label: 'string-mapping', kind: 'ret', name: 'fu' },
	{ label: 'type-parameter', kind: 'ret', name: 'ftp' },
	{ label: 'indexed-access', kind: 'ret', name: 'fia' },
	{ label: 'indexed-access-mapped', kind: 'ret', name: 'fiam' },
	{ label: 'this-type', kind: 'thisRet' },
	{ label: 'derived-interface', kind: 'decl', name: 'derived' },
	{ label: 'class', kind: 'decl', name: 'klass' },
	{ label: 'alias-args', kind: 'decl', name: 'pair' },
];

function makeStock() {
	const cfg = tss.readConfigFile(path.join(dir, 'tsconfig.json'), tss.sys.readFile);
	const parsed = tss.parseJsonConfigFileContent(cfg.config, tss.sys, dir);
	const program = tss.createProgram(parsed.fileNames, parsed.options);
	return { ts: tss, checker: program.getTypeChecker(), sf: program.getSourceFile(path.join(dir, 'a.ts')), js: program.getSourceFile(path.join(dir, 'j.js')), close() {} };
}

function makeTnb() {
	const NOOP = () => {};
	const host = tsb.createWatchCompilerHost(path.join(dir, 'tsconfig.json'), {}, tsb.sys, tsb.createAbstractBuilder, NOOP, NOOP);
	host.watchFile = () => ({ close: NOOP });
	host.watchDirectory = () => ({ close: NOOP });
	host.setTimeout = undefined;
	host.clearTimeout = undefined;
	let builder;
	host.afterProgramCreate = b => { builder = b; };
	const watch = tsb.createWatchProgram(host);
	const program = (builder ?? watch.getProgram()).getProgram();
	return { ts: tsb, checker: program.getTypeChecker(), sf: program.getSourceFile(path.join(dir, 'a.ts')), js: program.getSourceFile(path.join(dir, 'j.js')), close: () => watch.close?.() };
}

function findNode(ts, sf, spec) {
	if (spec.kind === 'decl' || spec.kind === 'init') {
		for (const st of sf.statements) {
			if (ts.isVariableStatement(st)) {
				for (const d of st.declarationList.declarations) {
					if (d.name.getText(sf) === spec.name) return spec.kind === 'decl' ? d.name : d.initializer;
				}
			}
		}
	}
	else if (spec.kind === 'ret') {
		for (const st of sf.statements) {
			if (ts.isFunctionDeclaration(st) && st.name?.getText(sf) === spec.name) return st.type;
		}
	}
	else if (spec.kind === 'thisRet') {
		let found;
		(function visit(n) { if (!found && n.kind === ts.SyntaxKind.ThisType) found = n; ts.forEachChild(n, visit); })(sf);
		if (found) return found;
	}
	throw new Error(`site node not found: ${JSON.stringify(spec)}`);
}

// ── Audit table ──────────────────────────────────────────────────────────
// Every stock own key must be in AUDITED_FIELDS or STOCK_INTERNAL_KEYS.
const AUDITED_FIELDS = new Set([
	'flags', 'objectFlags', 'value', 'intrinsicName', 'isThisType', 'readonly', 'fixedLength',
	'symbol', 'aliasSymbol',
	'target', 'freshType', 'regularType', 'objectType', 'indexType', 'checkType', 'extendsType', 'baseType',
	'type', 'root', 'typeParameter', 'constraintType', 'nameType', 'templateType',
	'types', 'typeParameters', 'outerTypeParameters', 'localTypeParameters', 'aliasTypeArguments',
	'texts', 'elementFlags', 'labeledElementDeclarations',
	'minLength', 'combinedFlags', 'hasRestElement',
	'thisType', 'escapedName',
]);

// Stock own keys that are checker-internal or cross lazily by design. Each
// entry is the reason the bridge legitimately doesn't carry the field.
const STOCK_INTERNAL_KEYS = new Map(Object.entries({
	id: 'type identity is per-checker by construction',
	checker: 'back-reference to the checker, compared per site',
	debugIntrinsicName: 'stock debug aid; intrinsicName (audited) carries the contract',
	origin: 'union/intersection reduction bookkeeping',
	mapper: 'instantiation bookkeeping; the instantiated shape is audited field-by-field',
	combinedMapper: 'instantiation bookkeeping; the instantiated shape is audited field-by-field',
	node: 'syntax back-reference; declarations cross on symbols, not types',
	declaration: 'mapped-type source internals',
	members: 'structure cache; members cross via getPropertiesOfType/getSignaturesOfType RPC',
	properties: 'structure cache; members cross via getPropertiesOfType/getSignaturesOfType RPC',
	callSignatures: 'structure cache; members cross via getPropertiesOfType/getSignaturesOfType RPC',
	constructSignatures: 'structure cache; members cross via getPropertiesOfType/getSignaturesOfType RPC',
	indexInfos: 'structure cache; members cross via getPropertiesOfType/getSignaturesOfType RPC',
	declaredProperties: 'declared-member cache; crosses via the same RPCs as members',
	declaredCallSignatures: 'declared-member cache; crosses via the same RPCs as members',
	declaredConstructSignatures: 'declared-member cache; crosses via the same RPCs as members',
	declaredIndexInfos: 'declared-member cache; crosses via the same RPCs as members',
	instantiations: 'instantiation cache',
	resolvedTypeArguments: 'backing store of the typeArguments getter; type arguments cross via checker.getTypeArguments RPC (cross-checked per site)',
	propertyCache: 'property cache; property data crosses via RPC',
	propertyCacheWithoutObjectFunctionPropertyAugment: 'property cache; property data crosses via RPC',
	resolvedProperties: 'property cache; property data crosses via RPC',
	immediateBaseConstraint: 'base-constraint cache; constraint semantics cross via getConstraintOfType RPC',
	resolvedBaseConstraint: 'base-constraint cache, same family as immediateBaseConstraint: stock materializes it on first getResolvedBaseConstraint resolution (getBaseConstraintOfType/getConstraintOfType paths) — on the fixture it becomes an own key only after the audit\'s post-auditPair getConstraint() cross-check (probe-verified at the indexed-access site), so the tripwire cannot see it; constraint semantics cross via getConstraint()/getBaseConstraintOfType RPC, cross-checked per site',
	constraint: 'TypeParameter: lazy field, crosses via getConstraint() RPC by design (issue #23) — cross-checked per site. IndexedAccess: stock 6.0.3 declares constraint?: Type but never materializes the own key (verified Object.keys probe — computed on demand by getConstraintOfType/computeBaseConstraint, never cached onto the field); the bridge serves t.getConstraint() via the getBaseConstraintOfType RPC — cross-checked per site at the indexed-access sites. Both are separate per-site cross-checks, never the SINGLE list (a payload field would break TypeParameter laziness)',
	default: 'lazy TypeParameter field; crosses via getDefault() RPC by design — same contract as constraint',
	accessFlags: 'internal indexed-access bitfield, not part of the public d.ts surface',
	indexFlags: 'internal index-type bitfield, not part of the public d.ts surface',
	resolvedIndexType: 'index-type resolution cache; the resolved form crosses via getConstraintOfType RPC',
	resolvedBaseTypes: 'base-type resolution cache; the resolved bases are audited via the per-site getBaseTypes walk',
	baseTypesResolved: 'base-type resolution cache; the resolved bases are audited via the per-site getBaseTypes walk',
	pattern: 'public d.ts field (Type.pattern?: DestructuringPattern) with no consumers: stock materializes it only as destructuring-syntax bookkeeping on the declared type of a binding pattern, and no public API reads it back — the bridge carries destructuring semantics via checker methods instead',
	simplifiedForReading: 'IndexedAccessType public d.ts field, lazily materialized: stock computes+caches it via getSimplifiedIndexedAccessType on first indexed-access simplification, and the fixture only triggers that after auditPair (probe: own key appears on the indexed-access site only after the post-auditPair getConstraint() cross-check) — the tripwire cannot see it; simplification semantics are served on the bridge by the getSimplifiedIndexedAccessType RPC',
	simplifiedForWriting: 'write-access half of the same getSimplifiedIndexedAccessType cache as simplifiedForReading — same lazy materialization, never a fixture own key at auditPair time',
	elementType: 'EvolvingArrayType public d.ts field: stock materializes evolving-array types only transiently inside flow analysis — every getTypeAtLocation-observable point completes them (getFlowTypeOfReference → finalizeEvolvingArrayType / completeInferenceForEvolvingArrayType; the push-callee returns the completed reference too), so no fixture site can ever materialize this key; the evolving-array site audits the completed array instead, and tsgo mirrors the transient model (flow.go)',
	finalArrayType: 'same transient-flow class as elementType: the finalized array of an evolving array exists only while the evolving type is being inferred, and is unreachable once getTypeAtLocation completes it',
}));

const TF = tss.TypeFlags;
const OF = tss.ObjectFlags;

const failures = [];
const notes = new Set();
let pairCount = 0;

// --simulate-mirror-drop: delete the tuple-mirror fields off every bridge
// reference whose target is a tuple before auditing (see auditPair). The
// invariant below is the only thing between a deleted proto.go mirror and a
// silently-green gate.
const simulateMirrorDrop = process.argv.includes('--simulate-mirror-drop');
// --simulate-constraint-drop: force the bridge's getConstraint() to undefined
// at indexed-access sites, simulating a regression in tsgo's
// computeBaseConstraint IndexedAccess branch (or the getBaseConstraintOfType
// RPC serving it). The stock-driven diff cannot see this — stock's
// IndexedAccessType.constraint field is never materialized, so both sides
// read undefined and the per-site mechanism cross-check below is the only
// thing that turns red.
const simulateConstraintDrop = process.argv.includes('--simulate-constraint-drop');
const MIRROR_FIELDS = [
    'elementFlags', 'readonly', 'fixedLength', 'minLength', 'combinedFlags', 'hasRestElement', 'labeledElementDeclarations',
];
const visited = new Set();
const stockIds = new WeakMap();
const tnbIds = new WeakMap();
let nextId = 1;
function idFor(map, o) {
	let id = map.get(o);
	if (id === undefined) { id = nextId++; map.set(o, id); }
	return id;
}

function symName(s) {
	if (s == null) return s;
	try {
		if (typeof s.name === 'string' && s.name !== '') return s.name;
		if (typeof s.getName === 'function') return s.getName();
	} catch { /* fall through */ }
	return undefined;
}

// A bigint is not the PseudoBigInt that the API promises.
function normValue(v) {
	return typeof v === 'bigint' ? `raw bigint ${v}n` : v;
}

// Declaration canon for labeledElementDeclarations: stock nodes and bridge
// NodeHandles both expose getSourceFile/getStart/end/kind (NodeHandles via
// the installNodeHandleHooks prototype delegation). Basename keeps the key
// machine-local-path free.
function canonDecl(d) {
	if (d == null) return 'undefined';
	if (typeof d !== 'object' || typeof d.kind !== 'number') return `LEAK:${typeof d === 'string' ? d : summarize(d, 0)}`;
	const sf = typeof d.getSourceFile === 'function' ? d.getSourceFile() : undefined;
	const file = sf?.fileName ? path.basename(sf.fileName) : '?';
	return `${file}:${d.getStart()}-${d.end}:${d.kind}`;
}

function summarize(v, depth = 1) {
	if (v === null || v === undefined) return v;
	if (typeof v !== 'object' || typeof v.base10Value === 'string') return JSON.stringify(normValue(v));
	if (Array.isArray(v)) return `[${v.map(x => summarize(x, depth)).join(',')}]`;
	if (typeof v.flags === 'number' && typeof v.id === 'number') {
		const parts = [`flags=${v.flags}`];
		if (typeof v.objectFlags === 'number' && v.objectFlags !== 0) parts.push(`objectFlags=${v.objectFlags}`);
		if (v.intrinsicName !== undefined) parts.push(`intrinsicName=${JSON.stringify(v.intrinsicName)}`);
		if (v.value !== undefined) parts.push(`value=${summarize(v.value, 0)}`);
		const name = symName(v.symbol);
		if (name !== undefined) parts.push(`symbol=${JSON.stringify(name)}`);
		if (depth > 0 && v.types) { try { parts.push(`types=[${v.types.map(t => summarize(t, 0)).join(',')}]`); } catch { /* lazy RPC */ } }
		return `{${parts.join(',')}}`;
	}
	if (typeof v.flags === 'number') return `{symbol ${JSON.stringify(symName(v))},flags=${v.flags}}`;
	return String(v);
}

// Reason the bridge may legitimately lack a field stock carries on this
// specific type, or null (no exemption → mismatch fails).
function conditionalExemption(field, stockVal, s) {
	if (field === 'target' && (s.objectFlags & OF.Mapped) && !(s.objectFlags & OF.Reference)) {
		return 'stock links a mapped instantiation to its anonymous source via target+mapper mechanics; tsgo has no Reference-style target handle for mapped types (getTargetOfType covers Reference/Index/StringMapping)';
	}
	if (field === 'target' && (s.flags & TF.TypeParameter)) {
		return 'TypeParameter.target is @internal: the parameter that this one was instantiated from';
	}
	if ((field === 'regularType' || field === 'freshType') && stockVal === s && (s.flags & (TF.Enum | TF.EnumLiteral)) && (s.flags & TF.UnionOrIntersection)) {
		return 'stock attaches a self-referential regular/freshType to the enum union (the union is its own regular form); tsgo models the enum union without the pair, so the bridge leaves the field undefined — reading t.regularType yields undefined, not an equivalent type. Acceptable because the fresh/regular pairing only matters for fresh literal types and an enum union is never fresh — no checker consumer reads the pair on it';
	}
	if ((field === 'typeParameters' || field === 'outerTypeParameters' || field === 'localTypeParameters') && (s.flags & TF.Object) && (s.objectFlags & OF.Tuple)) {
		return 'stock wires synthetic per-element type parameters into a tuple target\'s GenericType instantiation machinery (they are the target\'s identity typeArguments, typeToString \'?\'); tsgo models tuple targets non-generically — element types cross via getTypeArguments on the reference (cross-checked per site)';
	}
	return null;
}

// Rule-aligned one-level comparison used by the lazy-field cross-checks:
// mirrors the scalar + symbol rules of auditPair without recursing.
function sameShallowType(a, b) {
	if (a === undefined || b === undefined) return a === b;
	if (a.flags !== b.flags) return false;
	if ((a.flags & TF.Object) !== 0 && (a.objectFlags ?? 0) !== (b.objectFlags ?? 0)) return false;
	if (JSON.stringify(normValue(a.value)) !== JSON.stringify(normValue(b.value))) return false;
	if ((a.intrinsicName ?? undefined) !== (b.intrinsicName ?? undefined)) return false;
	return true;
}

function auditPair(s, b, pathLabel) {
	if (typeof s !== 'object' || s === null || typeof b !== 'object' || b === null) {
		failures.push(`${pathLabel}: expected type objects, got stock=${summarize(s)} tnb=${summarize(b)}`);
		return;
	}
	const key = `${idFor(stockIds, s)}:${idFor(tnbIds, b)}`;
	if (visited.has(key)) return;
	visited.add(key);
	pairCount++;

	// Tripwire: every stock own key must be audited or exempt — this is what
	// turns a future stock field (or an overlooked one) into a red gate.
	for (const k of Object.keys(s)) {
		if (!AUDITED_FIELDS.has(k) && !STOCK_INTERNAL_KEYS.has(k)) {
			failures.push(`${pathLabel}: unaudited stock own key '${k}' (value ${summarize(s[k], 0)}) — add it to AUDITED_FIELDS or exempt it in STOCK_INTERNAL_KEYS with a reason`);
		}
	}

	// Bridge-side nested-field shape (issue #35 class): every field that
	// crosses as a wire handle must read back as an object (or be absent),
	// never a raw id — no matter which RPC delivered the type. Reading the
	// field here also forces the bridge's lazy resolution, so a raw number
	// can only be a leak.
	for (const f of ['target', 'freshType', 'regularType', 'objectType', 'indexType', 'checkType', 'extendsType', 'baseType', 'thisType']) {
		if (typeof b[f] === 'number') failures.push(`${pathLabel}.${f}: raw wire id ${b[f]} exposed as an own property (issue #35 class)`);
	}
	for (const f of ['typeParameters', 'outerTypeParameters', 'localTypeParameters', 'aliasTypeArguments']) {
		const v = b[f];
		if (Array.isArray(v) && v.length > 0 && typeof v[0] === 'number') {
			failures.push(`${pathLabel}.${f}: raw wire id array [${v.slice(0, 4)}${v.length > 4 ? ',…' : ''}] exposed as an own property (issue #35 class)`);
		}
	}
	if (typeof b.aliasSymbol === 'number') failures.push(`${pathLabel}.aliasSymbol: raw wire id ${b.aliasSymbol} exposed as an own property (issue #35 class)`);
	{
		const v = b.labeledElementDeclarations;
		if (Array.isArray(v) && v.some(x => typeof x === 'string')) {
			failures.push(`${pathLabel}.labeledElementDeclarations: raw wire handle strings exposed as own property values (issue #52/#35 class)`);
		}
	}

	// Tuple reference-mirror invariant (proto.go "Mirror checker.isTupleType"):
	// the bridge deliberately copies a tuple target's tuple data onto the
	// reference, where stock keeps those fields only on the target — so the
	// stock-driven diffs below compare s[f] (undefined on a stock reference)
	// against b[f], and a deleted mirror reads undefined on both sides with
	// the gate staying silently green. Assert the mirror fields exist on
	// every bridge reference whose target is a tuple. Reading b.target
	// triggers the lazy RPC; a failed resolve must not crash the audit.
	{
		let tupTarget = null;
		try { tupTarget = b.target; } catch { /* lazy RPC */ }
		if (tupTarget !== null && (b.objectFlags & OF.Reference) !== 0 && ((tupTarget.objectFlags ?? 0) & OF.Tuple) !== 0) {
			if (simulateMirrorDrop) {
				for (const f of MIRROR_FIELDS) delete b[f];
			}
			if (!Array.isArray(b.elementFlags)) {
				failures.push(`${pathLabel}.elementFlags: tuple reference mirror missing — bridge must mirror elementFlags onto the reference (proto.go "Mirror checker.isTupleType")`);
			}
			for (const f of ['readonly', 'fixedLength', 'minLength', 'combinedFlags', 'hasRestElement', 'labeledElementDeclarations']) {
				if (b[f] === undefined) {
					failures.push(`${pathLabel}.${f}: tuple reference mirror missing — bridge must mirror ${f} onto the reference (proto.go "Mirror checker.isTupleType")`);
				}
			}
		}
	}

	// Scalars.
	if (s.flags !== b.flags) failures.push(`${pathLabel}.flags: stock=${s.flags} tnb=${b.flags}`);
	// objectFlags is only comparable on Object-flagged types: stock also uses
	// objectFlags bits ≥1<<15 as internal caches (IsGeneric*/CouldContainTypeVariables/
	// union-origin markers) on unions, intersections and intrinsics, which tsgo
	// keeps in checker side-tables rather than on the payload. On Object types
	// the remapped bits match exactly.
	if ((s.flags & TF.Object) !== 0 && (s.objectFlags ?? 0) !== (b.objectFlags ?? 0)) {
		failures.push(`${pathLabel}.objectFlags: stock=${s.objectFlags} tnb=${b.objectFlags}`);
	}
	const sv = normValue(s.value);
	const bv = normValue(b.value);
	if (s.value !== undefined) {
		if (b.value === undefined || JSON.stringify(sv) !== JSON.stringify(bv)) {
			failures.push(`${pathLabel}.value: stock=${summarize(s.value, 0)} tnb=${summarize(b.value, 0)}`);
		}
	}
	else if (b.value !== undefined) {
		notes.add(`${pathLabel}: TNB extra value=${summarize(b.value, 0)} (stock has none)`);
	}
	if ((s.intrinsicName ?? undefined) !== (b.intrinsicName ?? undefined)) {
		// Engine divergence, not a bridge drop: stock models the `boolean`
		// intrinsic as a union of its literal types carrying intrinsicName
		// 'boolean'; tsgo models `boolean` as a plain union of the false/true
		// literal types with no intrinsicName (tsgo checker.go:1003,
		// c.booleanType = c.getUnionType([]*Type{c.regularFalseType,
		// c.regularTrueType}) — verified against pristine tsgo, engine design
		// not a bridge field loss). The bridge faithfully crosses tsgo's
		// union model; the union constituents are audited via the types
		// multiset below, and the flags comparison above still guards the
		// shape. The boolean literal types themselves (intrinsicName
		// 'false'/'true') are not divergent — only the aggregate boolean
		// type omits the intrinsic name.
		const engineBoolean = (s.flags & TF.Intrinsic) !== 0 && s.intrinsicName === 'boolean' && b.intrinsicName === undefined;
		if (engineBoolean) {
			notes.add(`${pathLabel}.intrinsicName: engine-divergence exempt — stock 'boolean' intrinsic carries intrinsicName; tsgo models it as the false|true union (tsgo checker.go:1003 c.booleanType = getUnionType) — engine behavior, not a bridge field drop`);
		}
		else {
			failures.push(`${pathLabel}.intrinsicName: stock=${JSON.stringify(s.intrinsicName)} tnb=${JSON.stringify(b.intrinsicName)}`);
		}
	}
	// #19/#22: stock models boolean literals as IntrinsicType with no value;
	// the bridge carries tsgo's LiteralType value alongside. With no stock
	// value to diff, guard consistency between the two bridge fields instead.
	if ((s.flags & TF.BooleanLiteral) !== 0 && b.value !== undefined && b.value !== (s.intrinsicName === 'true')) {
		failures.push(`${pathLabel}.value: bool literal value ${JSON.stringify(b.value)} inconsistent with intrinsicName ${JSON.stringify(s.intrinsicName)} (issue #19 stale-bit class)`);
	}
	if ((s.isThisType ?? false) !== (b.isThisType ?? false)) {
		failures.push(`${pathLabel}.isThisType: stock=${s.isThisType} tnb=${b.isThisType}`);
	}
	// readonly/fixedLength are stock-driven: the bridge deliberately mirrors a
	// tuple target's tuple data onto the reference (proto.go "Mirror
	// checker.isTupleType"), where stock keeps them only on the target — so a
	// present-but-absent-on-stock value is a noted extra, and the field stays
	// gated through the target recursion.
	if (s.readonly !== undefined && (s.readonly ?? false) !== (b.readonly ?? false)) {
		failures.push(`${pathLabel}.readonly: stock=${s.readonly} tnb=${b.readonly}`);
	}
	else if (s.readonly === undefined && b.readonly !== undefined) {
		notes.add(`${pathLabel}: TNB extra readonly=${b.readonly} (stock keeps tuple data on the target only)`);
	}
	if (s.fixedLength !== undefined && s.fixedLength !== b.fixedLength) {
		failures.push(`${pathLabel}.fixedLength: stock=${s.fixedLength} tnb=${b.fixedLength}`);
	}
	else if (s.fixedLength === undefined && b.fixedLength !== undefined) {
		notes.add(`${pathLabel}: TNB extra fixedLength=${b.fixedLength} (stock keeps tuple data on the target only)`);
	}
	// minLength/combinedFlags/hasRestElement (issue #53): stock derives them
	// from elementFlags at tuple creation (createTupleTargetType); the bridge
	// materializes the same derivation in convertTypeWireShape instead of
	// spending a wire field. Same stock-driven + noted-extra pattern as
	// readonly/fixedLength (reference mirroring).
	for (const f of ['minLength', 'combinedFlags', 'hasRestElement']) {
		if (s[f] !== undefined && s[f] !== b[f]) {
			failures.push(`${pathLabel}.${f}: stock=${s[f]} tnb=${b[f]}`);
		}
		else if (s[f] === undefined && b[f] !== undefined) {
			notes.add(`${pathLabel}: TNB extra ${f}=${b[f]} (stock keeps tuple data on the target only)`);
		}
	}
	// escapedName (unique-symbol types): stock formats it `__@<name>@<ordinal>`
	// where the ordinal is the engine's getSymbolId — internal, differs between
	// stock and tsgo, so compare the prefix; presence (a string, never
	// undefined) is the user-hittable contract.
	if (s.escapedName !== undefined) {
		const strip = v => typeof v === 'string' ? v.replace(/@\d+$/, '@') : v;
		if (strip(s.escapedName) !== strip(b.escapedName)) {
			failures.push(`${pathLabel}.escapedName: stock=${JSON.stringify(s.escapedName)} tnb=${JSON.stringify(b.escapedName)}`);
		}
	}
	else if (b.escapedName !== undefined) {
		notes.add(`${pathLabel}: TNB extra escapedName=${JSON.stringify(b.escapedName)} (stock has none)`);
	}

	// Symbols: presence + flags + name.
	for (const f of ['symbol', 'aliasSymbol']) {
		const ss = s[f];
		const bs = b[f];
		if (ss == null) continue;
		if (bs == null) { failures.push(`${pathLabel}.${f}: stock=${summarize(ss, 0)} tnb=${bs}`); continue; }
		if (ss.flags !== bs.flags) failures.push(`${pathLabel}.${f}.flags: stock=${ss.flags} tnb=${bs.flags}`);
		const sn = symName(ss);
		const bn = symName(bs);
		if (sn !== undefined && bn !== undefined && sn !== bn) {
			failures.push(`${pathLabel}.${f}.name: stock=${JSON.stringify(sn)} tnb=${JSON.stringify(bn)}`);
		}
	}

	// Single referenced types.
	for (const sf of ['target', 'freshType', 'regularType', 'objectType', 'indexType', 'checkType', 'extendsType', 'baseType', 'thisType', 'type', 'typeParameter', 'constraintType', 'nameType', 'templateType']) {
		const st = s[sf];
		if (st === undefined) continue;
		if (st === s) {
			// Self-reference (freshable freshType/regularType, generic target):
			// nothing to recurse into — the bridge must at least carry the field.
			if (b[sf] === undefined) {
				const reason = conditionalExemption(sf, st, s);
				if (reason) notes.add(`${pathLabel}.${sf}: exempt — ${reason}`);
				else failures.push(`${pathLabel}.${sf}: stock self-references, tnb=${b[sf]}`);
			}
			continue;
		}
		const bt = b[sf];
		if (bt === undefined) {
			const reason = conditionalExemption(sf, st, s);
			if (reason) notes.add(`${pathLabel}.${sf}: exempt — ${reason}`);
			else failures.push(`${pathLabel}.${sf}: stock=${summarize(st, 0)} tnb=${bt}`);
			continue;
		}
		auditPair(st, bt, `${pathLabel}.${sf}`);
	}

	// The conditional type as it was declared.
	if ((s.root === undefined) !== (b.root === undefined)) failures.push(`${pathLabel}.root: stock=${s.root} tnb=${b.root}`);
	else if (s.root !== undefined) {
		for (const f of ['node', 'isDistributive']) {
			const [sv, bv] = [s.root, b.root].map(r => f === 'node' ? canonDecl(r[f]) : r[f]);
			if (sv !== bv) failures.push(`${pathLabel}.root.${f}: stock=${sv} tnb=${bv}`);
		}
		for (const f of ['checkType', 'extendsType']) auditPair(s.root[f], b.root[f], `${pathLabel}.root.${f}`);
		if (symName(s.root.aliasSymbol) !== symName(b.root.aliasSymbol)) failures.push(`${pathLabel}.root.aliasSymbol: stock=${symName(s.root.aliasSymbol)} tnb=${symName(b.root.aliasSymbol)}`);
		for (const f of ['inferTypeParameters', 'outerTypeParameters', 'aliasTypeArguments']) if (s.root[f]?.length !== b.root[f]?.length) failures.push(`${pathLabel}.root.${f}: stock ${s.root[f]?.length} items, tnb ${b.root[f]?.length}`);
	}

	// What the services put on every type.
	for (const [name, of] of Object.entries({
		'isLiteral()': t => t.isLiteral(),
		'getBaseTypes()': t => t.getBaseTypes()?.length,
		'typeArguments': t => t.typeArguments?.length,
	})) if (of(s) !== of(b)) failures.push(`${pathLabel}.${name}: stock=${of(s)} tnb=${of(b)}`);

	// Referenced type arrays: positional, and absent where stock has none.
	for (const f of ['typeParameters', 'outerTypeParameters', 'localTypeParameters', 'aliasTypeArguments']) {
		const sa = s[f];
		if (sa === undefined || sa.length === 0) {
			if (sa === undefined && b[f] !== undefined) failures.push(`${pathLabel}.${f}: stock=undefined tnb=${summarize(b[f], 0)}`);
			continue;
		}
		const ba = b[f] ?? [];
		if (sa.length !== ba.length) {
			const reason = ba.length === 0 ? conditionalExemption(f, sa, s) : null;
			if (reason) notes.add(`${pathLabel}.${f}: exempt — ${reason}`);
			else failures.push(`${pathLabel}.${f}: stock ${sa.length} items, tnb ${ba.length}`);
			continue;
		}
		for (let i = 0; i < sa.length; i++) auditPair(sa[i], ba[i], `${pathLabel}.${f}[${i}]`);
	}
	// ...except union/intersection/template/enum members: tsgo sorts union
	// constituents by internal type id where stock keeps creation order, so
	// membership compares as a sorted multiset (a known tsgo divergence —
	// the typeToString order diff is reported as informational per site).
	{
		const sa = s.types;
		if (sa !== undefined && sa.length !== 0) {
			const ba = b.types; // lazy getter → getTypesOfType RPC on the bridge side
			if (ba === undefined) failures.push(`${pathLabel}.types: stock ${sa.length} items, tnb=${ba}`);
			else {
				if (sa.length !== ba.length) failures.push(`${pathLabel}.types: stock ${sa.length} items, tnb ${ba.length}`);
				const sortKey = t => `${t.flags}|${t.intrinsicName ?? ''}|${JSON.stringify(normValue(t.value))}|${symName(t.symbol) ?? ''}`;
				const sSorted = [...sa].sort((x, y) => sortKey(x).localeCompare(sortKey(y)));
				const bSorted = [...ba].sort((x, y) => sortKey(x).localeCompare(sortKey(y)));
				for (let i = 0; i < Math.min(sSorted.length, bSorted.length); i++) {
					auditPair(sSorted[i], bSorted[i], `${pathLabel}.types[${i}]`);
				}
			}
		}
	}

	// Scalar arrays: exact, ordered (texts keeps empty segments — #16 class).
	for (const f of ['texts', 'elementFlags']) {
		const sa = s[f];
		if (sa === undefined) {
			if (b[f] !== undefined) notes.add(`${pathLabel}: TNB extra ${f}=${JSON.stringify(b[f])} (stock has none)`);
			continue;
		}
		const ba = b[f];
		if (ba === undefined || JSON.stringify([...sa]) !== JSON.stringify([...ba])) {
			failures.push(`${pathLabel}.${f}: stock=${JSON.stringify(sa)} tnb=${JSON.stringify(ba)}`);
		}
	}

	// labeledElementDeclarations (issue #52): full-length array on the tuple
	// target, undefined at unlabeled positions. Stock keeps it on the target
	// only; the bridge mirrors tuple data onto the reference (same shape as
	// readonly/fixedLength), so a present-but-absent-on-stock value is a
	// noted extra, not a failure. Elements compare by declaration canon.
	{
		const f = 'labeledElementDeclarations';
		const sa = s[f];
		if (sa === undefined) {
			if (b[f] !== undefined) notes.add(`${pathLabel}: TNB extra ${f} (stock keeps tuple data on the target only)`);
		}
		else {
			const ba = b[f];
			if (!Array.isArray(ba) || ba.length !== sa.length) {
				failures.push(`${pathLabel}.${f}: stock ${sa.length} items, tnb=${summarize(ba, 0)}`);
			}
			else {
				for (let i = 0; i < sa.length; i++) {
					const sc = canonDecl(sa[i]);
					const bc = canonDecl(ba[i]);
					if (sc !== bc) failures.push(`${pathLabel}.${f}[${i}]: stock=${sc} tnb=${bc}`);
				}
			}
		}
	}
}

// ── Run ──────────────────────────────────────────────────────────────────
const stock = makeStock();
const tnb = makeTnb();

const audited = [];
for (const spec of SITES) {
	let sNode, bNode, sT, bT;
	try {
		sNode = findNode(stock.ts, stock.sf, spec);
		sT = stock.checker.getTypeAtLocation(sNode);
	} catch (e) {
		failures.push(`${spec.label}: stock getTypeAtLocation threw: ${e.message}`);
		continue;
	}
	try {
		bNode = findNode(tnb.ts, tnb.sf, spec);
		bT = tnb.checker.getTypeAtLocation(bNode);
	} catch (e) {
		failures.push(`${spec.label}: tnb getTypeAtLocation threw: ${e.message}`);
		continue;
	}
	auditPair(sT, bT, spec.label);
	audited.push([spec.label, 'stock', stock.checker, sT], [spec.label, 'tnb', tnb.checker, bT]);

	// Cross-check the fields that cross lazily by design instead of exempting
	// them blind: constraint via getConstraint() (#23), type arguments via
	// checker.getTypeArguments.
	if ((sT.flags & TF.TypeParameter) !== 0) {
		const sc = sT.getConstraint?.();
		const bc = bT.getConstraint?.();
		if (!sameShallowType(sc, bc)) {
			failures.push(`${spec.label}.getConstraint(): stock=${summarize(sc, 0)} tnb=${summarize(bc, 0)}`);
		}
	}
	// IndexedAccess constraint (task H2-1): stock's public d.ts declares
	// `constraint?: Type` on IndexedAccessType but 6.0.3 never materializes the
	// own key — the value is computed on demand by getConstraintOfType →
	// computeBaseConstraint (the identical IndexedAccess branch exists in tsgo)
	// and served on the bridge by t.getConstraint() → getBaseConstraintOfType
	// RPC. Both sides read undefined on the field today, so a payload diff can
	// never see a regression — gate the mechanism instead. Deliberately NOT the
	// TypeParameter block above (lazy-by-design, separate contract) and NOT the
	// SINGLE list (a payload field would break TypeParameter laziness).
	if ((sT.flags & TF.IndexedAccess) !== 0) {
		if ((sT.constraint ?? undefined) !== (bT.constraint ?? undefined)) {
			failures.push(`${spec.label}.constraint: stock=${summarize(sT.constraint, 0)} tnb=${summarize(bT.constraint, 0)}`);
		}
		let sgc, bgc;
		try { sgc = sT.getConstraint?.(); } catch (e) { sgc = `THREW ${e.message}`; }
		try { bgc = bT.getConstraint?.(); } catch (e) { bgc = `THREW ${e.message}`; }
		if (simulateConstraintDrop) bgc = undefined;
		if (!sameShallowType(sgc, bgc)) {
			failures.push(`${spec.label}.getConstraint(): stock=${summarize(sgc, 0)} tnb=${summarize(bgc, 0)}`);
		}
	}
	if ((sT.objectFlags & OF.Reference) !== 0) {
		try {
			const sa = stock.checker.getTypeArguments(sT);
			const ba = tnb.checker.getTypeArguments(bT);
			if (sa.length !== ba.length || sa.some((t, i) => !sameShallowType(t, ba[i]))) {
				failures.push(`${spec.label}.getTypeArguments(): stock=[${sa.map(t => summarize(t, 0))}] tnb=[${ba.map(t => summarize(t, 0))}]`);
			}
		} catch (e) {
			failures.push(`${spec.label}.getTypeArguments() threw: ${e.message}`);
		}
	}
	// Base-type walk (issue #35 path: typescript-eslint's containsAllTypesByName
	// recurses into type.getBaseTypes() and reads .target on each base — types
	// that never passed an adapter method). Bases pair positionally and go
	// through the same audit as any other nested field.
	if (typeof sT.isClassOrInterface === 'function' && sT.isClassOrInterface()) {
		let sBases, bBases;
		try { sBases = stock.checker.getBaseTypes(sT); } catch (e) { failures.push(`${spec.label}: stock getBaseTypes threw: ${e.message}`); }
		try { bBases = bT.getBaseTypes?.() ?? []; } catch (e) { failures.push(`${spec.label}: tnb getBaseTypes threw: ${e.message}`); }
		if (sBases !== undefined && bBases !== undefined) {
			if (sBases.length !== bBases.length) failures.push(`${spec.label}.getBaseTypes(): stock ${sBases.length} bases, tnb ${bBases.length}`);
			for (let i = 0; i < Math.min(sBases.length, bBases.length); i++) auditPair(sBases[i], bBases[i], `${spec.label}.baseTypes[${i}]`);
		}
	}
	// Informational: display parity. Union-constituent order is a known tsgo
	// divergence, so typeToString diffs are reported, not gated.
	const ss = stock.checker.typeToString(sT);
	const bs = tnb.checker.typeToString(bT);
	if (ss !== bs) notes.add(`${spec.label}: typeToString stock=${JSON.stringify(ss)} tnb=${JSON.stringify(bs)}`);
}

// Last, for asking a type for its signatures changes its flags.
for (const [label, side, checker, type] of audited) {
	for (const owner of [type, ...type.getCallSignatures()]) {
		if (!('checker' in owner) || owner.checker !== checker) failures.push(`${label}: ${side} type or signature does not name its checker`);
	}
}

// The types that a caller makes, and those that a JSDoc tag declares.
const typedefTag = (side, i) => side.js.statements[0].jsDoc[i].tags[0];
const OTHER_TYPES = {
	'made-string-literal': side => side.checker.getStringLiteralType('a"b'),
	'made-number-literal': side => side.checker.getNumberLiteralType(-1.5),
	'made-bigint-literal': side => side.checker.getBigIntLiteralType({ negative: true, base10Value: '12' }),
	'jsdoc-typedef': side => side.checker.getTypeAtLocation(typedefTag(side, 0)),
	'jsdoc-typedef-properties': side => side.checker.getTypeAtLocation(typedefTag(side, 1)),
	'jsdoc-callback': side => side.checker.getTypeAtLocation(typedefTag(side, 2)),
};
for (const [label, typeOf] of Object.entries(OTHER_TYPES)) {
	try {
		auditPair(typeOf(stock), typeOf(tnb), label);
	} catch (e) {
		failures.push(`${label} threw: ${e.message}`);
	}
}
for (let i = 0; i < 3; i++) {
	const tag = typedefTag(tnb, i);
	const [declaration] = tnb.checker.getSymbolAtLocation(tag.name).declarations;
	if (declaration !== tag) failures.push(`${tag.name.text}: its symbol is declared by a ${tsb.SyntaxKind[declaration.kind]}, not by the tag`);
}

tnb.close();
stock.close();

if (failures.length) {
	console.error('FAIL');
	for (const f of failures) console.error(`  ${f}`);
	if (notes.size) {
		console.error('  notes:');
		for (const n of [...notes].sort()) console.error(`    ${n}`);
	}
	process.exit(1);
}
console.log(`ok type payload parity: ${SITES.length} sites, ${pairCount} type pairs audited (stock ${tss.version} vs fork ${tsb.version}); ${STOCK_INTERNAL_KEYS.size} stock-internal fields exempted with reasons`);
if (notes.size) {
	console.log('  notes (informational, not gated):');
	for (const n of [...notes].sort()) console.log(`    ${n}`);
}
