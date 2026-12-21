#!/usr/bin/env node
"use strict";
import type { S } from "./declarations";
@dec @dec2("x") export default class Z<T> extends (Base as any)<T> implements S.X, Array<T> {
	@prop a = 1; @m() method(@p x: number, y?: string, z = 1): void { super.method(); }
	static async *gen() { yield 1; yield* other(); await using r = q(); }
	constructor() { super(); new.target; }
	get [`x`]() { return this.#p ?? #p in this; }
	#p = 1;
	;
}
class Bad extends foo().bar?.baz implements a?.b, c[0] {}
class Mixed extends A.B<string> {}
const anon = class Named<T> extends Mixed implements S.X {};
interface Fn extends A.B, C<D.E> {}
label: for (let i = 0, j; i < 10; i++, --j) { if (i) continue label; else break label; }
for (const k in o) ; for (const [a, b = 2, ...c] of o) {} for (x of y) {} for (;;) {}
async function af() { for await (const x of y) {} await 1; }
function* g() { const x = yield; }
while (1) {} do { } while (0)
switch (a) { case 1: case 2: b; break; default: { } }
try { throw new Error; } catch { } finally { } try { } catch ({ message }) { }
with (o) { } debugger; ;
if (a) b; else if (c) d; else e;
return;
var { a: a2, "b": b2, [c]: c2, d = 1, ...rest2 } = o;
const arrow = async <T,>(x: T, ...y: any[]): Promise<T> => x, arrow2 = x => ({}), arrow3 = () => { };
const fe = function* named(this: void) { };
const obj = { a, b: 1, "c": 2, [d]: 3, ...e, get f() { return 1; }, set f(v) { }, async *g() { }, h() { }, 1: 2, i, j = 3 };
const ex = [1, , 2n, 0x1F, 1e3, .5, 0b1, 1_000, "s", 's\n', `n`, `a${1}b${2}c`, /re/gi, null, true, false, this, ...z];
a = b += c -= d ??= e ||= f &&= g **= h >>>= i;
(a, b), a ? b : c, !a, ~a, +a, -a, ++a, a--, typeof a, void 0, delete a.b;
a?.b, a?.[0], a?.(), a?.b.c.d(), a!, a!.b, a?.b!.c, a.b["c"](d, ...e), new A.B<string>(1), new X, tag`t${1}`, tag<string>`x`;
a as string, <number>a, a satisfies B, a as const, f<string>, f<string>(1), a<b, a>b, import("x"), import.meta.url, import.defer("y");
a instanceof B, a in b, a && b || c, a ?? b, a === b, a !== b, a << 1 >> 2 >>> 3 & 4 | 5 ^ 6;
enum En { A = 1 }
namespace NS.Inner { export const x = 1; }
export import Q = NS.Inner; export const enum CE { }
export { x as default2 }; export abstract class AC { abstract x: 1; }
function over(): void; function over(a?: any) { }
type Rec<T> = T extends string ? 1 : 2;
let definite!: string; let fnT: (new () => void) | (() => void);
