/// <reference types="missing" />
/** Doc of v. {@link T1 text} @deprecated old */
export declare const v: number;
export declare let u1: string, u2: string | undefined;
export declare var w: typeof v;
export declare const lit: 1, neg: -1, str: "s", big: 1n, nbig: -1n, tpl: `a`, yes: true, nil: null, inits = 1;
export type T1 = string & { brand: unique symbol };
export type T2<in out T extends object = {}, const U = T> = T extends (infer E extends string)[] ? E : T extends new (...a: any) => infer R ? R : never;
export type T3 = { readonly [K in keyof T1 as `x${string & K}`]?: T1[K] };
export type T4 = { -readonly [K in "a"]-?: K } & { +readonly [K in "b"]+?: K };
export type T5 = [a: string, b?: number, ...rest: boolean[]] | readonly string[] | [string?, ...number[]];
export type T6 = import("./heritage-types").Missing<string> | typeof import("./heritage-types") | import("x", { with: { "resolution-mode": "import" } }).Y;
export type T7 = (this: Window, a: string, b?: number, ...c: any[]) => asserts a is "x";
export type T8 = abstract new <T>(x: T) => T;
export type T9 = (x: unknown) => x is string;
export type T10 = typeof v | typeof Math.max<number> | (bigint | symbol | object | undefined | null | void | never | unknown);
export type T11 = `a${T1}b${number}c`;
export type T12 = T1["brand"]["x"];
export type T13 = (string)[][];
export type T14 = | "a" | "b";
export type T15 = & A1 & B1;
interface A1 { }
interface B1 { }
export interface S {
	/** @param a the a */
	(a: string): void;
	new (a: string): S;
	[key: string]: any;
	readonly [key: symbol]: any;
	m?(): void;
	m2<T>(x: T): T;
	get g(): string;
	set g(v: string);
	readonly p?: number;
	"quoted": 1;
	0: 2;
	[Symbol.iterator](): Iterator<string>;
	["computed"]: 3;
	p2: string,
	n: this;
}
export declare function f(a: string): void;
export declare function f<T extends keyof S = "p">(a: T, { b, c: [d] }: { b: 1; c: [2] }, ...rest: T[]): asserts a;
export declare abstract class K<T> {
	static #priv: string;
	#x;
	private constructor(private readonly a: string, protected b?: number);
	protected abstract readonly m: T;
	static readonly s = 1;
	declare d: string;
	accessor acc: number;
	static accessor sacc: string;
	override o?(): void;
	def!: string;
	get g(): T;
	set g(v: T);
	abstract am(): void;
	static { }
	[key: string]: any;
	async am2(): Promise<void>;
	*gen(): Generator<T>;
	["c" + 1]: string;
}
export declare enum E1 { A, B = 1, C = A | B, "D" = 1 << 2, E = "e".length }
declare const enum E2 { X = `x` }
declare namespace N.M.O { const x: number; export { x as y }; }
declare module "ambient" { import x = require("y"); export = x; }
declare module "short";
declare module "*.css" { const c: { [k: string]: string }; export default c; }
declare global { interface Window { foo: string } var gg: number; }
import d1 from "a";
import * as ns1 from "a";
import { a1, type b1, default as c1, "str" as s1 } from "a";
import type { t1 } from "a";
import type t2 from "a";
import d2, { e1 } from "a" with { type: "json" };
import "side";
import defer * as df from "a";
import eq = N.M;
export import eq2 = N.M.O;
import type eq3 = require("z");
export { a1, b1 as b2, type t1 as "t t" };
export * from "a";
export * as ns2 from "a";
export type * from "a";
export type { t2 } from "a";
export as namespace Umd;
export { };
declare const x1: number, y1: string;
export default x1;
;
