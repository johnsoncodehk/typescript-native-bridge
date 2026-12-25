/** @extends {T1<string>} more */
export declare class Extends { }
/** @augments T1 */
export declare class Augments { }
/** @implements {T2} it */
export declare class Implements { }
/** @see T1 */
export declare const see1: 1;
/** @see T1.member the rest */
export declare const see2: 1;
/** @see {@link T1} for more */
export declare const see3: 1;
/** @template T the type
 * @template {string} [U="u"] one more
 * @template const V, W */
export declare const template: 1;
/** @param {string} text the text
 * @param [optional] may be left out
 * @param {object} options the options
 * @param {string} options.name the name
 * @arg {number} count
 * @argument other
 * @returns {number} the count */
export declare function parameters(text: string, optional?: 1, options?: { name: string }, count?: number, other?: 1): number;
/** @prop {string} one the one
 * @property {number} [two=2] the two */
export declare const property: 1;
/** @typedef {string} Text */
export declare const typedef1: 1;
/** @typedef {object} Options the options
 * @property {string} one the one
 * @property {number[]} [two] the two */
export declare const typedef2: 1;
/** @typedef {string} Outer.Inner.Text */
export declare const typedef3: 1;
/** @typedef {Object[]} List
 * @property {string} one */
export declare const typedef4: 1;
/** @callback Callback
 * @param {string} one the one
 * @returns {void} */
export declare const callback: 1;
/** @overload
 * @param {string} one the one
 * @returns {void} nothing */
export declare const overload: 1;
/** @type {string} a text */
export declare const type: 1;
/** @satisfies {T2} */
export declare const satisfies: 1;
/** @this {T1} the caller */
export declare const this1: 1;
/** @enum {string} */
export declare const enum1: 1;
/** @throws {Error} when it is bad
 * @exception other */
export declare const throws: 1;
/** @return nothing */
export declare const returns: 1;
/** @import { a } from "b" */
export declare const import1: 1;
/** @import * as c from "b" with { type: "json" } */
export declare const import2: 1;
/** @author Some One <some@example.com> and more
 * @class
 * @constructor */
export declare const author: 1;
/** @public @private */
export declare const visibility1: 1;
/** @public
 * @private
 * @protected
 * @readonly
 * @override
 * @deprecated use {@link T1.member | that}, {@linkcode T2} or {@linkplain https://example.com}
 * @since 1.2
 * @internal */
export declare const modifiers: 1;
/** @type {?string} */
export declare const nullable1: 1;
/** @type {string?} */
export declare const nullable2: 1;
/** @type {!string} */
export declare const nonNullable1: 1;
/** @type {string!} */
export declare const nonNullable2: 1;
/** @type {string=} */
export declare const optional: 1;
/** @type {...string} */
export declare const variadic: 1;
/** @type {*} */
export declare const all: 1;
/** @type {?} */
export declare const unknown1: 1;
/** @type {function(string, number): void} */
export declare const function1: 1;
/** @type {module:one~two} */
export declare const namepath: 1;
