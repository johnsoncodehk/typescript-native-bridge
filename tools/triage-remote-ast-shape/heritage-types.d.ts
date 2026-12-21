export declare namespace A { interface B<T> { b: T } namespace C { interface D {} class E<T> { e: T } } }
export interface I0 {}
export interface I2 extends I0, A.B<string>, A.C.D {}
export interface I3<T> extends A.B<A.C.D>, /* c */ A . C . D {}
export declare class C0 implements I0 {}
export declare class C1<T> extends A.C.E<T> implements I0, A.B<T>, A.C.D { e: T; b: T }
export declare class C2 extends C0 implements A.B<A.B<I0>> { b: A.B<I0> }
