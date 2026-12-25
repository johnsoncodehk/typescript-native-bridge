// tsgo-backed SourceFile — tsgo RemoteSourceFile AST with real/skeleton file metadata.

/* eslint-disable @typescript-eslint/no-explicit-any */

import { toTsgoFileName } from "./tsgoLibPaths.js";
import {
    NodeFlags,
    type Path,
    ScriptKind,
    ScriptTarget,
    type SourceFile,
    SyntaxKind,
} from "./types.js";
import {
    type CreateSourceFileOptions,
    isDeclarationFileName,
} from "./parser.js";
import { factory } from "./factory/nodeFactory.js";
import {
    computeLineStarts,
    computeLineAndCharacterOfPosition,
    computePositionOfLineAndCharacter,
} from "./scanner.js";
import { normalizePath } from "./path.js";
import type * as TsgoSync from "../../../vendor/native-preview/dist/api/sync/api.js";

function installLazyLineHelpers(target: any, getText: () => string): void {
    if (typeof target.getLineStarts === "function") return;
    let lineStarts: readonly number[] | undefined;
    const ensureLineStarts = (): readonly number[] => lineStarts ??= computeLineStarts(getText());
    target.getLineStarts = () => ensureLineStarts();
    target.getLineAndCharacterOfPosition = (pos: number) =>
        computeLineAndCharacterOfPosition(ensureLineStarts(), pos);
    target.getPositionOfLineAndCharacter = (line: number, ch: number, allowEdits?: true) =>
        // Stock contract: allowEdits=true clamps (declaration-map decoding passes it).
        computePositionOfLineAndCharacter(ensureLineStarts(), line, ch, getText(), allowEdits);
    if (!target.lineMap) {
        Object.defineProperty(target, "lineMap", {
            configurable: true,
            get() { return ensureLineStarts(); },
        });
    }
}

/** Minimal SourceFile shell (text + line map only) — skips the real TS parse; tsgo supplies the AST. */
export function createSkeletonSourceFile(
    fileName: string,
    text: string,
    languageVersionOrOptions: ScriptTarget | CreateSourceFileOptions,
    scriptKind?: ScriptKind,
): SourceFile {
    const opts = typeof languageVersionOrOptions === "object"
        ? languageVersionOrOptions
        : ({ languageVersion: languageVersionOrOptions } as CreateSourceFileOptions);
    const eof = factory.createToken(SyntaxKind.EndOfFileToken);
    const sf = factory.createSourceFile([], eof, NodeFlags.None) as SourceFile;
    const anySf = sf as any;
    // factory.createSourceFile goes through the base factory's
    // createBaseSourceFileNode, which stamps the -1 "synthesized node" position
    // (the real parser overrides it with the text range it parsed). This
    // skeleton IS the file's real text, so take the parser's range: a
    // zero-length file left at -1 made getStart() fail stock's own
    // assertHasRealPosition, and callers that never synthesize anything —
    // typescript-estree converting a program root — have no guard for that.
    anySf.pos = 0;
    anySf.end = text.length;
    // The token is synthesized too, and the parser parks an empty file's EOF at
    // the end of its (empty) text rather than leaving the synthetic -1.
    (eof as any).pos = 0;
    (eof as any).end = text.length;
    anySf.fileName = fileName;
    anySf.originalFileName = fileName;
    const normalized = normalizePath(fileName) as Path;
    anySf.path = normalized;
    anySf.resolvedPath = normalized;
    anySf.text = text;
    anySf.languageVersion = opts.languageVersion ?? ScriptTarget.ESNext;
    anySf.languageVariant = (opts as any).languageVariant ?? 0;
    anySf.scriptKind = scriptKind ?? ScriptKind.TS;
    // Lazy line map — only computed when tokens/rules ask for line/col.
    installLazyLineHelpers(anySf, () => anySf.text as string);
    anySf.forEachChild = (cb: (n: any) => void) => {
        for (const s of sf.statements) cb(s);
        cb(sf.endOfFileToken);
    };
    // Empty directive/pragma defaults — real parser populates these, but
    // the skeleton skips parse. program.ts reads them during file processing.
    anySf.referencedFiles = [];
    anySf.typeReferenceDirectives = [];
    anySf.libReferenceDirectives = [];
    anySf.amdDependencies = [];
    anySf.pragmas = {};
    anySf.commentDirectives = [];
    anySf.checkJsDirective = undefined;
    anySf.hasNoDefaultLib = false;
    anySf.isDeclarationFile = isDeclarationFileName(fileName);
    anySf.parseDiagnostics = [];
    anySf.bindDiagnostics = [];
    anySf.nodeCount = 0;
    anySf.identifierCount = 0;
    anySf.symbolCount = 0;
    anySf.imports = [];
    anySf.moduleAugmentations = [];
    anySf.ambientModuleNames = [];
    // navto/FAR call getNamedDeclarations on every program SourceFile; the
    // skeleton has no statements, so the empty map is its honest answer (the
    // tsgo-backed shell gets the real RemoteNode walk in tsgoChecker).
    anySf.getNamedDeclarations = () => new Map<string, any[]>();
    return sf;
}

function patchLineHelpers(shell: any, realSf: any): void {
    if (typeof shell.getLineStarts === "function") return;
    const ls = realSf.getLineStarts();
    shell.getLineStarts = () => ls;
    shell.getLineAndCharacterOfPosition = (pos: number) => computeLineAndCharacterOfPosition(ls, pos);
    shell.getPositionOfLineAndCharacter = (line: number, ch: number, allowEdits?: true) =>
        // Stock contract: allowEdits=true clamps (declaration-map decoding passes it).
        computePositionOfLineAndCharacter(ls, line, ch, realSf.text as string | undefined, allowEdits);
}

/** TypeScript 7's object for a file of the project, with what the services need of a SourceFile. undefined: the project does not have the file. */
export function getTsgoBackedSourceFile(realSf: any, project: TsgoSync.Project): any | undefined {
    const tsgoSf: any = project.program.getSourceFile(toTsgoFileName(realSf.fileName));
    if (!tsgoSf) return undefined;

    // RemoteSourceFile has forEachChild but not getChildren — Language Service
    // token walks (findAllReferences/rename → getTouchingPropertyName) require it.
    const shell = tsgoSf;
    patchLineHelpers(shell, realSf);
    installGetChildrenForLanguageService(shell, realSf);
    // The shell is handed out as a program SourceFile (pure-disk lint —
    // typescript-estree's astConverter reads ast.parseDiagnostics on every
    // file). Take the skeleton's metadata defaults for anything the blob does
    // not carry; the undefined guard preserves the RemoteSourceFile's real
    // decoded getters (imports, referencedFiles, scriptKind, …).
    for (const k of [
        "parseDiagnostics", "bindDiagnostics", "amdDependencies", "pragmas",
        "commentDirectives", "hasNoDefaultLib", "nodeCount", "identifierCount",
        "symbolCount", "languageVersion",
    ] as const) {
        if (shell[k] === undefined && realSf[k] !== undefined) shell[k] = realSf[k];
    }
    return shell;
}

/** findAllReferences/rename call node.getChildren(sourceFile); RemoteSourceFile lacks it. */
function installGetChildrenForLanguageService(shell: any, skeletonSf?: any): void {
    if (typeof shell.getChildren === "function") return;
    if (skeletonSf && typeof skeletonSf.getChildren === "function") {
        shell.getChildren = (sourceFile?: any) => skeletonSf.getChildren(sourceFile ?? shell);
        return;
    }
    if (typeof shell.forEachChild === "function") {
        shell.getChildren = function (this: any) {
            const children: any[] = [];
            // RemoteNode.forEachChild short-circuits on a truthy visitor return;
            // Array.push returns the new length, so a bare push callback stops
            // after the first child and breaks findPrecedingToken / completion.
            this.forEachChild((child: any) => { children.push(child); });
            return children;
        };
        return;
    }
}
