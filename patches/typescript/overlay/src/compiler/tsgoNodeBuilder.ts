/* eslint-disable @typescript-eslint/no-explicit-any */

import { Debug } from "./debug.js";
import { setEmitFlags } from "./factory/emitNode.js";
import { factory } from "./factory/nodeFactory.js";
import { nullTransformationContext } from "./transformer.js";
import { EmitFlags, SyntaxKind } from "./types.js";
import { setTextRangePosEnd } from "./utilities.js";
import { visitEachChild } from "./visitorPublic.js";

/** Go's ast.TokenFlagsSingleQuote; stock's TokenFlags has no such bit. */
const TsgoTokenFlagsSingleQuote = 1 << 16;

/**
 * A node that Go's node builder made (typeToTypeNode and its siblings), as
 * stock's node builder makes it: every node created by the factory, so it
 * belongs to no file (printers write a literal's own text, not a range of the
 * file they print into), can be changed and nested, and has the parentheses
 * that TypeScript 7 leaves to its printer.
 */
export function toFactoryNode(decoded: any): any {
    switch (decoded.kind as SyntaxKind) {
        case SyntaxKind.Identifier:
            return factory.createIdentifier(decoded.text);
        case SyntaxKind.PrivateIdentifier:
            return factory.createPrivateIdentifier(decoded.text);
        case SyntaxKind.StringLiteral:
            return setEmitFlags(factory.createStringLiteral(decoded.text, !!(decoded.tokenFlags & TsgoTokenFlagsSingleQuote)), EmitFlags.NoAsciiEscaping);
        case SyntaxKind.NumericLiteral:
            return factory.createNumericLiteral(decoded.text);
        case SyntaxKind.BigIntLiteral:
            return factory.createBigIntLiteral(decoded.text);
        case SyntaxKind.NoSubstitutionTemplateLiteral:
        case SyntaxKind.TemplateHead:
        case SyntaxKind.TemplateMiddle:
        case SyntaxKind.TemplateTail:
            // TypeScript 7 leaves the raw text of a part that it makes empty.
            return factory.createTemplateLiteralLikeNode(decoded.kind, decoded.text, decoded.rawText || undefined, decoded.templateFlags);
        case SyntaxKind.ThisType:
            return factory.createThisTypeNode();
    }
    if (decoded.kind <= SyntaxKind.LastToken) return factory.createToken(decoded.kind);
    // A new array for every list: `update*` then makes a new node also where
    // the lists are empty.
    const node = visitEachChild(decoded, toFactoryNode, nullTransformationContext, (nodes: any): any => nodes && factory.createNodeArray(Array.from(nodes, toFactoryNode)), toFactoryNode);
    if (node === decoded) Debug.failBadSyntaxKind(decoded, "Go's node builder made a node the factory conversion does not know.");
    node.original = undefined;
    return setTextRangePosEnd(node, -1, -1);
}
