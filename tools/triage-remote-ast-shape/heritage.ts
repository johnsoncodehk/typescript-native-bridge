import type { A, I0 } from "./heritage-types";
interface M1 extends I0 {}
interface M2<T> extends A.B<T>, A.C.D, Array<A.B<I0>> {}
declare class K1 implements I0, A.B<string> { b: string }
declare class K2<T> extends Array<T> implements A.C.D {}
class K3 implements Iterable<string> { [Symbol.iterator]() { return [""].values(); } }
