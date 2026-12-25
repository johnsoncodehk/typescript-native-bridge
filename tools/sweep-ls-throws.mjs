#!/usr/bin/env node
/**
 * Every editor request at every name of two files, TNB against stock: TNB fails
 * where stock fails, with the same message, and nowhere else. What an answer
 * says is compared by sim-nav and the witnesses; here it only has to exist.
 * TNB must not reach a checker method it does not implement either, also where
 * the caller swallows the error (TNB_TRACE_THROW).
 *
 * Usage: node tools/sweep-ls-throws.mjs
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

const FIXTURE_ROOT = '/tmp/tnb-sweep-fixtures';
const tnbPath = path.join(import.meta.dirname, '../lib/tsserver.js');
const stockPath = process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js';
const throwFile = '/tmp/tnb-throw-hits-sweep.jsonl';

function writeFixtures() {
	fs.mkdirSync(FIXTURE_ROOT, { recursive: true });
	fs.writeFileSync(path.join(FIXTURE_ROOT, 'tsconfig.json'), JSON.stringify({
		compilerOptions: {
			target: 'ES2022',
			module: 'ESNext',
			moduleResolution: 'bundler',
			jsx: 'react-jsx',
			strict: true,
			experimentalDecorators: true,
			emitDecoratorMetadata: true,
			skipLibCheck: true,
		},
		include: ['./**/*'],
	}, null, 2));

	const aTs = `// sweep fixture a.ts — broad TypeScript surface for LS throw discovery
export type Id = string;
export type TemplateLit = \`user-\${string}-\${number}\`;
export type Cond<T> = T extends string ? 's' : 'n';
export type Mapped<T> = { [K in keyof T]-?: T[K] };
export type AliasWithDefault<T extends object = { x: number }, U = string> = { a: T; b: U };

export interface BaseRow { id: Id; label: string }
export interface GenericIface<T extends BaseRow = BaseRow, U = number> {
	item: T;
	score: U;
	getName(): string;
}

export enum Color { Red = 1, Green = 2, Blue = 3 }
export const enum ConstColor { Cyan = 10, Magenta = 20 }

export namespace Util {
	export const version = 1;
	export function nest(n: number): number { return n + version; }
	export namespace Inner {
		export type Box<T> = { value: T };
	}
}

/** JSDoc-documented helper with typed params. */
export function documentedAdd(/** left */ a: number, /** right */ b: number): number {
	return a + b;
}

export function overload(x: string): string;
export function overload(x: number): number;
export function overload(x: string | number): string | number {
	return typeof x === 'string' ? x.toUpperCase() : x * 2;
}

export function genericFn<T extends BaseRow, U = string>(item: T, tag: U = 'tag' as U): Cond<U> {
	const held = item;
	const { id, label } = held;
	const [first, ...rest] = [id, label, tag as string];
	void rest;
	return (typeof tag === 'string' ? 's' : 'n') as Cond<U>;
}

export class GenericClass<T extends BaseRow = BaseRow> {
	#secret = 0;
	constructor(public item: T, private alias = 'a') {
		this.#secret = 1;
	}
	get score(): number { return this.#secret; }
	set score(v: number) { this.#secret = v; }
	method(x: T): Mapped<T> {
		return { ...x } as Mapped<T>;
	}
}

function deco(target: unknown, ctx: ClassDecoratorContext): void {
	void target; void ctx;
}
@deco
export class Decorated {
	value = 1;
}

export async function loadAsync(url: string): Promise<TemplateLit> {
	await Promise.resolve();
	const data = await Promise.resolve(\`user-\${url}-1\` as TemplateLit);
	return data;
}

export function destructure(
	{ id, label = 'none' }: BaseRow,
	[head, tail = 0]: [string, number?],
): string {
	return \`\${id}:\${label}:\${head}:\${tail}\`;
}

export type Pair<P> = [P, P];
export const sat = { id: '1', label: 'row' } satisfies BaseRow;

export function moreDestructure(
	opts: { count?: number } = {},
	items: string[] = ['x'],
): number {
	const { count = items.length } = opts;
	const [head = 'h', mid = 'm', ...tail] = items;
	void head; void mid; void tail;
	return count;
}

export async function pipeline(rows: BaseRow[]): Promise<number> {
	let total = 0;
	for (const row of rows) {
		const next = await loadAsync(row.id);
		total += next.length;
	}
	return total;
}

export type { AliasWithDefault as ReExportAlias };
export { documentedAdd as addDoc };
export { Color, ConstColor, Util, genericFn, GenericClass, Decorated, loadAsync, destructure, sat, moreDestructure, pipeline };
`;

	const bTsx = `/** @jsxImportSource react */
import type { BaseRow, GenericIface, Cond, Mapped, TemplateLit } from './a';
import { genericFn, GenericClass, Color, ConstColor, Util, loadAsync, destructure, sat, overload } from './a';
import { documentedAdd } from './a';

export type Props = {
	row: BaseRow;
	iface: GenericIface<BaseRow, number>;
	lit: TemplateLit;
};

function Badge(props: { text: string; tone?: Color }): JSX.Element {
	const { text, tone = Color.Red } = props;
	return <span data-tone={tone}>{text}</span>;
}

export function Card(props: Props): JSX.Element {
	const { row, iface, lit } = props;
	const mapped: Mapped<BaseRow> = { id: row.id, label: row.label };
	const box = new GenericClass(row);
	const tag: Cond<string> = genericFn(row, 'ok');
	const built = destructure(row, [row.id, ConstColor.Cyan]);
	const over = overload(iface.score);
	void Util.Inner;
	void sat;
	void documentedAdd(1, 2);
	void loadAsync(lit);
	return (
		<div className="card">
			<Badge text={mapped.label} tone={Color.Green} />
			<span>{box.score}</span>
			<span>{tag}</span>
			<span>{built}</span>
			<span>{over}</span>
			<span>{iface.item.id}</span>
		</div>
	);
}

export function List(rows: BaseRow[]): JSX.Element {
	return (
		<ul>
			{rows.map((r) => (
				<li key={r.id}>
					<Card row={r} iface={{ item: r, score: 1, getName: () => r.label }} lit={\`user-\${r.id}-0\`} />
				</li>
			))}
		</ul>
	);
}

export default function App(): JSX.Element {
	const rows: BaseRow[] = [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }];
	return <List {...{ rows } as any} />;
}

export function ExtraPanel({ title }: { title: string }): JSX.Element {
	return (
		<section>
			<header>{title}</header>
			<footer>done</footer>
		</section>
	);
}
`;

	fs.writeFileSync(path.join(FIXTURE_ROOT, 'a.ts'), aTs);
	fs.writeFileSync(path.join(FIXTURE_ROOT, 'b.tsx'), bTsx);
	return { 'a.ts': aTs, 'b.tsx': bTsx };
}

/**
 * TypeScript 7's own: in the tag of a JSX element without a type, inside the
 * arguments of a call, it helps with that call. Ledger(ts7-signature-help-in-jsx-tag)
 */
const KNOWN = new Map([
	...['b.tsx:44:6', 'b.tsx:44:9', 'b.tsx:44:14', 'b.tsx:44:16'].map((at) => [`signatureHelp ${at}`, 'signatureHelp: stock No content available., TNB an answer']),
	// The comment at the top: stock crashes there, and in TypeScript 7 nothing implements it.
	...[4, 10, 18, 20, 25, 31, 42, 50, 54, 57, 63].map((at) => [`implementation a.ts:1:${at}`, "implementation: stock Error processing request. Cannot read properties of undefined (reading 'kind'), TNB an answer"]),
]);

/** Every request of the sweep, in order: what was asked, and the error, if it failed. */
async function sweep(tsserverPath, env) {
	const outcomes = new Map();
	await withTsserver({
		tsserverPath,
		args: ['--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'],
		env,
		deadlineMs: 600_000,
	}, async ({ send }) => {
		await send('configure', { preferences: { includeCompletionsForModuleExports: true, includeCompletionsWithInsertText: true } });
		await send('updateOpen', {
			openFiles: Object.entries(files).map(([name, fileContent]) => ({ file: path.join(FIXTURE_ROOT, name), fileContent, projectRootPath: FIXTURE_ROOT })),
		});
		const asker = (name) => async (where, command, args, n = '') => {
			const r = await send(command, { file: path.join(FIXTURE_ROOT, name), ...args }, 30_000).catch((e) => ({ success: false, message: e.message }));
			outcomes.set(`${command}${n} ${name}${where}`, r.success ? null : r.message.split('\n')[0]);
			return r.body;
		};
		// The errors of all files first: another request can make the checker
		// look at a place early, and an error that is reported once moves there.
		for (const name of Object.keys(files)) {
			const ask = asker(name);
			const diagnostics = [await ask('', 'semanticDiagnosticsSync'), await ask('', 'suggestionDiagnosticsSync')].flat();
			for (const { start, end, code } of diagnostics) {
				await ask(`:${start.line}:${start.offset}`, 'getCodeFixes', { startLine: start.line, startOffset: start.offset, endLine: end.line, endOffset: end.offset, errorCodes: [code] }, ` ${code}`);
			}
		}
		for (const [name, text] of Object.entries(files)) {
			const ask = asker(name);
			for (const [row, lineText] of text.split('\n').entries()) {
				for (const { index } of lineText.matchAll(/[A-Za-z_$][\w$]*/g)) {
					const loc = { line: row + 1, offset: index + 1 };
					const at = (command, args, n) => ask(`:${loc.line}:${loc.offset}`, command, { ...loc, ...args }, n);
					await at('quickinfo');
					await at('definitionAndBoundSpan');
					await at('typeDefinition');
					await at('implementation');
					await at('references');
					await at('rename', { findInStrings: false, findInComments: false });
					await at('documentHighlights', { filesToSearch: [path.join(FIXTURE_ROOT, name)] });
					const completions = await at('completionInfo', { includeExternalModuleExports: true, includeInsertTextCompletions: true });
					for (const [n, { name, source, data }] of (completions?.entries ?? []).slice(0, 3).entries()) {
						await at('completionEntryDetails', { entryNames: [{ name, source, data }] }, `#${n}`);
					}
					await at('signatureHelp', { triggerReason: { kind: 'invoked' } });
				}
			}
			await ask('', 'navtree');
			await ask('', 'encodedSemanticClassifications-full', { start: 0, length: text.length });
		}
	});
	return outcomes;
}

const files = writeFixtures();
fs.rmSync(throwFile, { force: true });
const [stock, tnb] = await Promise.all([
	sweep(stockPath, process.env),
	sweep(tnbPath, tnbHarnessEnv({ TNB_TRACE_THROW: '1', TNB_TRACE_THROW_FILE: throwFile })),
]);

const differences = new Map(); // command, stock's outcome, TNB's -> where
for (const key of new Set([...stock.keys(), ...tnb.keys()])) {
	const say = (side) => side.has(key) ? side.get(key) ?? 'an answer' : 'not asked';
	if (say(stock) === say(tnb)) continue;
	const kind = `${key.split(' ')[0]}: stock ${say(stock)}, TNB ${say(tnb)}`;
	if (KNOWN.get(key) === kind) { KNOWN.delete(key); continue; }
	differences.set(kind, [...differences.get(kind) ?? [], key]);
}
if (KNOWN.size) differences.set('known differences that are gone', [...KNOWN.keys()]);
for (const [kind, keys] of differences) console.log(`FAIL ${kind}\n  ${keys.length} times, at ${keys.slice(0, 5).join(', ')}`);

const unimplemented = fs.existsSync(throwFile) ? fs.readFileSync(throwFile, 'utf8').split('\n').filter(Boolean) : [];
for (const hit of unimplemented.slice(0, 20)) console.log(`FAIL not implemented: ${hit.slice(0, 300)}`);

const answered = [...stock.values()].filter((error) => error === null).length;
console.log(`${stock.size} requests, stock answered ${answered}; ${differences.size} kinds of difference, ${unimplemented.length} calls of a method that is not implemented`);
// Half of the names are keywords or strings, where some requests have no answer.
process.exit(differences.size || unimplemented.length || answered < stock.size / 2 ? 1 : 0);
