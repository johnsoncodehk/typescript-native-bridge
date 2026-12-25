// The SourceFile objects of the programs: one object for one text of a file, as in stock.
//
// A program has all of its files from its creation on, but a file has neither its text nor its syntax tree until somebody
// reads them: a program is made after every edit, and most of its files are never read (issue #41). What a file is — text,
// script kind, module format, version — comes from TypeScript 7, which holds it for each program (TnbFileSource). The tree is
// parsed here, and put into the object itself.

/* eslint-disable @typescript-eslint/no-explicit-any */

import * as ts from "./_namespaces/ts.js";
import { createSourceFile } from "./parser.js";
import { createSkeletonSourceFile, getTsgoBackedSourceFile } from "./tsgoBackedSourceFile.js";
import { canonicalSourceFilePath, ensureHostSourceFileBound, hostSourceFileOptions } from "./tsgoChecker.js";
import { setUnreadFiles } from "./tsgoHostReads.js";
import { isHostLibFile } from "./tsgoLibPaths.js";
import { type ScriptKind, SyntaxKind } from "./types.js";
import type * as TsgoSync from "../../../vendor/native-preview/dist/api/sync/api.js";

/**
 * What a program knows of its files. It never changes: a program that takes in an edit (tsserver) gets another one. All
 * names are host file names. `hasSameFile` is asked for every file when a program is made, so it must not send a request for
 * each; the others are asked when somebody reads the file.
 */
export interface TnbFileSource {
    /** The text that the program has for the file, also after the program was closed. undefined: the program does not have the file. */
    textOf(hostFileName: string): string | undefined;
    /** TypeScript 7's hash of that text (SourceFile.version), also after the program was closed. */
    versionOf(hostFileName: string): string | undefined;
    /** Whether both programs have the same text and the same script kind for the file. */
    hasSameFile(other: TnbFileSource, hostFileName: string): boolean;
    impliedNodeFormatOf(hostFileName: string): ts.ResolutionMode;
    scriptKindOf(hostFileName: string): ScriptKind;
    /** TypeScript 7's project, as long as the program is not closed. */
    readonly openProject: TsgoSync.Project | undefined;
}

export interface TnbProgramFilesInput {
    source: TnbFileSource;
    /** Every file of the program. */
    names: readonly string[];
    options: ts.CompilerOptions;
    /** The language service host, or createProgram's host. */
    host: any;
    /** The files of the program whose place the new one takes: nobody needs their trees any more. */
    previous?: TnbProgramFiles;
}

/** The files of one program. All names are host file names. */
export interface TnbProgramFiles {
    /** The program's object for a file. Nobody reads the file for it. */
    fileOf(hostFileName: string): any;
    /** Those objects as one array: the same one while `names` is the same and none of the files is another object, as stock's getSourceFiles. */
    filesOf(names: readonly string[]): any[];
    /** The file with its syntax tree, for somebody who asked the program for this one by its name. */
    fullFileOf(hostFileName: string): any;
    /** What fullFileOf gave, while the file has that text and its tree. */
    givenFileOf(hostFileName: string): any | undefined;
    /** The program has taken in an edit. A file that has another text now is another object. Returns the files that the program has no more or as another object, and those of them whose text nobody has read. */
    advance(source: TnbFileSource, names: readonly string[]): { replaced: string[]; unread: string[]; };
    /** The program is done: its trees go at once, and what other programs have too is theirs. Its files can still be read. */
    close(): void;
}

export function createProgramFiles(input: TnbProgramFilesInput): TnbProgramFiles {
    return new ProgramFiles(input);
}

declare class WeakRef<T extends object> {
    constructor(target: T);
    deref(): T | undefined;
}

/** The programs whose place no other has taken and that are not closed, the newest first. */
let _openPrograms: WeakRef<ProgramFiles>[] = [];
function openPrograms(): ProgramFiles[] {
    _openPrograms = _openPrograms.filter(ref => ref.deref());
    return _openPrograms.map(ref => ref.deref()!);
}
let _generations = 0;

/** The objects of a program's files by path, and what they were made for. */
interface FileTable {
    readonly source: TnbFileSource;
    readonly files: ReadonlyMap<string, SharedLightStub>;
    /** The options that a parse depends on: the target, and those of setExternalModuleIndicator. Programs that agree on them
     * share their files, one for each text, as in stock's document registry: refineNavSymbol puts the declarations of a symbol
     * into the file's tree (remapSymbolDeclarationsToHost), so with a tree for each program find-all-references would miss
     * the declarations of the others. */
    readonly parsedFor: string;
}

class ProgramFiles implements TnbProgramFiles, FileTable {
    source: TnbFileSource;
    files = new Map<string, SharedLightStub>();
    readonly parsedFor: string;
    private readonly options: ts.CompilerOptions;
    private readonly host: any;
    private readonly setExternalModuleIndicator: (file: ts.SourceFile) => void;
    /** Another number for every program, and after every edit that a program takes in. */
    generation = ++_generations;
    private isClosed = false;
    /** The client's object of each library file that was read, by path. */
    private readonly libraries = new Map<string, any>();
    private readonly given = new Set<SharedLightStub>();
    private view: { names: readonly string[]; files: any[] } | undefined;
    private packageJsons: ts.PackageJsonInfoCache | undefined;

    constructor({ source, names, options, host, previous }: TnbProgramFilesInput) {
        installSourceFileMethods();
        this.source = source;
        this.options = options;
        this.host = host;
        this.setExternalModuleIndicator = ts.getSetExternalModuleIndicator(options);
        this.parsedFor = [ts.getEmitScriptTarget(options), ts.getEmitModuleDetectionKind(options), ts.getEmitModuleKind(options), options.jsx].join();
        const others = openPrograms();
        this.takeAll(names, others.sort((a, b) => +(b === previous) - +(a === previous)));
        if (previous) (previous as ProgramFiles).leave();
        _openPrograms.unshift(new WeakRef(this));
        giveUpTreesLater();
    }

    fileOf(hostFileName: string): any {
        return this.libraries.get(canonicalSourceFilePath(hostFileName)) ?? this.ownFileOf(hostFileName);
    }

    filesOf(names: readonly string[]): any[] {
        if (this.view?.names !== names) this.view = { names, files: names.map(name => this.fileOf(name)) };
        return this.view.files;
    }

    fullFileOf(hostFileName: string): any {
        const file = this.ownFileOf(hostFileName);
        file[tnbGivenBy] = this.generation;
        this.given.add(file);
        return this.read(file);
    }

    givenFileOf(hostFileName: string): any | undefined {
        const file = this.files.get(canonicalSourceFilePath(hostFileName));
        return file?.[tnbParsed] && this.given.has(file) ? file : undefined;
    }

    advance(source: TnbFileSource, names: readonly string[]): { replaced: string[]; unread: string[]; } {
        const { files, source: earlier, parsedFor } = this;
        for (const path of this.libraries.keys()) {
            if (!source.hasSameFile(earlier, files.get(path)!.fileName)) this.libraries.delete(path);
        }
        this.source = source;
        this.files = new Map();
        this.takeAll(names, [{ files, source: earlier, parsedFor }, ...openPrograms()]);
        for (const file of this.given) if (this.files.get(file.path) !== file) this.given.delete(file);
        this.view = undefined;
        this.packageJsons = undefined;
        this.generation = ++_generations;
        giveUpTreesLater();
        const replaced = ts.arrayFrom(files.values()).filter(file => this.files.get(file.path) !== file);
        return { replaced: replaced.map(file => file.fileName), unread: replaced.filter(file => file[tnbText] === undefined).map(file => file.fileName) };
    }

    close(): void {
        this.isClosed = true;
        for (const file of this.leave()) if (file[tnbParsed]) giveUpTree(file);
    }

    /** Reads the file: gives the object itself, which has its tree now, or the client's one of a library. */
    read(file: SharedLightStub): any {
        takeTreeBack(file);
        if (file[tnbParsed]) return file;
        // The client's object needs a program that TypeScript 7 still has.
        const project = isHostLibFile(file.fileName) ? this.source.openProject : undefined;
        if (project) return this.libraryOf(file, project);
        const text = file.__tnbTextOf();
        file.__tnbTakeTree(
            createSourceFile(file.fileName, text, {
                ...hostSourceFileOptions(ts.getEmitScriptTarget(this.options)),
                impliedNodeFormat: file[tnbSource].impliedNodeFormatOf(file.fileName),
                setExternalModuleIndicator: this.setExternalModuleIndicator,
            }, /*setParentNodes*/ true, file.scriptKind),
            text,
        );
        ensureHostSourceFileBound(file, this.options);
        return file;
    }

    /** What stock puts on a file beside its format. As in stock, a program reads each package.json once and the next program reads it again. */
    packageJsonOf(hostFileName: string): Pick<ts.CreateSourceFileOptions, "packageJsonLocations" | "packageJsonScope"> {
        // A closed project of tsserver answers nothing any more.
        const host = this.isClosed ? ts.sys : this.host;
        this.packageJsons ??= ts.createModuleResolutionCache(host.getCurrentDirectory(), canonicalSourceFilePath).getPackageJsonInfoCache();
        const format = ts.getImpliedNodeFormatForFileWorker(hostFileName, this.packageJsons, host, this.options);
        return typeof format === "object" ? format : {};
    }

    /** getSourceFile also answers for a library by the host's path, which the program need not have. */
    private ownFileOf(hostFileName: string): SharedLightStub {
        return this.files.get(canonicalSourceFilePath(hostFileName)) ?? this.take(hostFileName, openPrograms());
    }

    private takeAll(names: readonly string[], others: readonly FileTable[]): void {
        for (const name of names) this.take(name, others);
    }

    /** The object that another program has for the file, if this one would make the same, or a new one. */
    private take(hostFileName: string, others: readonly FileTable[]): SharedLightStub {
        const path = canonicalSourceFilePath(hostFileName);
        const file = ts.firstDefined(others, other => {
            const file = other.parsedFor === this.parsedFor ? other.files.get(path) : undefined;
            return file && !isWritten(file) && this.source.hasSameFile(other.source, hostFileName) && this.hasFormatOf(file) ? file : undefined;
        }) ?? new SharedLightStub(hostFileName, path);
        this.own(file);
        this.files.set(path, file);
        return file;
    }

    private own(file: SharedLightStub): void {
        file[tnbProgram] = this;
        file[tnbSource] = this.source;
    }

    /** Whether the file's tree, if it has one, is the one for the module format that it has in this program: that decides if a file without imports and exports is a module. */
    private hasFormatOf(file: SharedLightStub): boolean {
        const tree = file[tnbParsed] ? file as any : file[tnbTree]?.deref();
        return !tree || file.isDeclarationFile || typeof tree.externalModuleIndicator === "object" || file[tnbParsedFormat] === this.source.impliedNodeFormatOf(file.fileName);
    }

    /** Nobody asks this program any more what a file does not carry, but another one that has the file too. Returns the files that no other has. */
    private leave(): SharedLightStub[] {
        _openPrograms = _openPrograms.filter(ref => ref.deref() !== this);
        const others = openPrograms(), left: SharedLightStub[] = [];
        for (const [path, file] of this.files) {
            const heir = others.find(other => other.files.get(path) === file);
            if (!heir) left.push(file);
            else if (file[tnbProgram] === this) heir.own(file);
        }
        return left;
    }

    /**
     * A default library (lib.*.d.ts) is the client's object: its nodes carry statements and positions for the token walks of
     * the services at a small part of the memory of a syntax tree here (issue #6).
     */
    private libraryOf(file: SharedLightStub, project: TsgoSync.Project): any {
        const held = this.libraries.get(file.path);
        if (held) return held;
        const { fileName, path } = file;
        const shell = createSkeletonSourceFile(fileName, file.text, ts.getEmitScriptTarget(this.options), file.scriptKind) as any;
        shell.path = shell.resolvedPath = path;
        const library = getTsgoBackedSourceFile(shell, project) ?? shell;
        Object.defineProperty(library, "version", { get: () => (file as any).version, configurable: true });
        // Canonical path identity: BuilderState keys fileInfos and the referencedMap by resolvedPath.
        for (const [name, value] of [["path", path], ["resolvedPath", path], ["originalFileName", fileName]]) {
            if (library[name] === undefined) Object.defineProperty(library, name, { value, writable: true, configurable: true });
        }
        // The array takes the object in place: one taken before getSourceFile(f) holds what that returns.
        const slot = this.view?.files.indexOf(file) ?? -1;
        if (slot >= 0) this.view!.files[slot] = library;
        this.libraries.set(path, library);
        return Object.assign(library, { impliedNodeFormat: file[tnbSource].impliedNodeFormatOf(fileName) }, this.packageJsonOf(fileName));
    }
}

let _filesWithTrees: WeakRef<SharedLightStub>[] = [];
let _givesUpTrees = false;
/**
 * A walk over a whole program (navigate to, implementations) reads every file of it, and keeps hundreds of megabytes that
 * stock has anyway. 5 s later the files let go of their trees, except those that an open program was asked for by name
 * since its last edit: a search on every key reads the files once.
 */
function giveUpTreesLater(): void {
    if (_givesUpTrees) return;
    _givesUpTrees = true;
    // Never holds a host process open.
    setTimeout(() => {
        _givesUpTrees = false;
        const present = new Set(openPrograms().map(program => program.generation));
        _filesWithTrees = _filesWithTrees.filter(ref => {
            const file = ref.deref();
            if (!file?.[tnbParsed]) return false;
            // A package's declaration file is read again by each of the auto-import scans that follow an edit.
            if (present.has(file[tnbGivenBy]) || file[tnbGivenBy] && isStableDeclarationFile(file.fileName)) return true;
            giveUpTree(file);
            return false;
        });
    }, 5000).unref?.();
}
function isStableDeclarationFile(fileName: string): boolean {
    return fileName.endsWith(".d.ts") && (fileName.includes("/node_modules/") || isHostLibFile(fileName));
}

/** What TNB keeps on a file. They are symbols, so that who walks over the keys of a node does not find them. */
const tnbProgram: unique symbol = Symbol("program");
const tnbSource: unique symbol = Symbol("source");
const tnbText: unique symbol = Symbol("text");
const tnbWrittenText: unique symbol = Symbol("writtenText");
const tnbVersion: unique symbol = Symbol("version");
const tnbLineStarts: unique symbol = Symbol("lineStarts");
const tnbParsed: unique symbol = Symbol("parsed");
const tnbParsedFormat: unique symbol = Symbol("parsedFormat");
const tnbGivenBy: unique symbol = Symbol("givenBy");
const tnbTree: unique symbol = Symbol("tree");
/** The binder has run on the tree: for the symbols of the file, or for the fields that the services read (ensureHostSourceFileBound). */
export const tnbHostBound: unique symbol = Symbol("hostBound");
export const tnbSoftBound: unique symbol = Symbol("softBound");

/**
 * The SourceFile of a program file: the only object for one text of it, without its text and its syntax tree until somebody
 * reads them.
 *
 * A walk over a whole program (auto-import scan, telemetry, resolution-cache finish) reads path metadata only. The first read
 * of a field that the parser fills parses the file, and puts the tree into this object (__tnbTakeTree).
 *
 * The text comes on the first read too: position → line/character mapping (definitionAndBoundSpan, references) runs against
 * every file that a query surfaces, and an empty text collapses every span to line 1.
 *
 * A class, with its accessors on the prototype: V8 keeps an object literal that defines accessors in dictionary mode, which
 * made every property read a hash lookup — watch.getProgram() reads version, resolvedPath and path of every program file per
 * call.
 */
class SharedLightStub {
    readonly kind = SyntaxKind.SourceFile;
    readonly fileName: string;
    readonly path: string;
    readonly resolvedPath: string;
    readonly originalFileName: string;
    readonly isDeclarationFile: boolean;
    /** Asked for (see below) until the file has its tree. */
    declare readonly scriptKind: ScriptKind;
    readonly pos = 0;
    /** The last program that took the file, an open one while there is any: it is asked for what the file does not carry. */
    [tnbProgram]!: Pick<ProgramFiles, "read" | "packageJsonOf">;
    /** That program's knowledge of the file. It stays with the file when the program takes in an edit of it. */
    [tnbSource]!: TnbFileSource;
    [tnbText]: string | undefined = undefined;
    /** What Volar wrote over the text (fillSourceFileText). */
    [tnbWrittenText]: string | undefined = undefined;
    [tnbVersion]: string | undefined = undefined;
    [tnbLineStarts]: readonly number[] | undefined = undefined;
    /** The syntax tree is in this object. */
    [tnbParsed] = false;
    /** The module format that the tree was made with. */
    [tnbParsedFormat]: any = undefined;
    /** The generation of the last program that gave the file to somebody who named it (0: none did). */
    [tnbGivenBy] = 0;
    /** The tree after giveUpTree, as long as anybody has a node of it. */
    [tnbTree]: WeakRef<any> | undefined = undefined;

    constructor(hostFileName: string, path: string) {
        this.fileName = hostFileName;
        this.path = path;
        this.resolvedPath = path;
        this.originalFileName = hostFileName;
        this.isDeclarationFile = ts.isDeclarationFileName(hostFileName);
    }

    /** The one place where a file takes its text. */
    __tnbTextOf(): string {
        return this[tnbText] ??= this[tnbSource].textOf(this.fileName) ?? (isHostLibFile(this.fileName) ? ts.sys?.readFile(this.fileName) ?? "" : undefined) // ownFileOf
            ?? ts.Debug.fail(`The program has no text for its file ${this.fileName}`);
    }
    __tnbLineStartsOf(): readonly number[] {
        return this[tnbLineStarts] ??= ts.computeLineStarts(this.text);
    }
    __tnbFull(): any {
        return this[tnbProgram].read(this);
    }
    get text(): string { return this[tnbWrittenText] ?? this.__tnbTextOf(); }
    // Volar's decorateProgram (vue-tsc) writes .text back onto program source files (fillSourceFileText).
    set text(value: string) {
        this[tnbWrittenText] = value;
        this[tnbLineStarts] = undefined;
    }
    // A search of a whole file scans its text from pos to end (find-all-references' getPossibleSymbolReferencePositions), so
    // an end that is not the text's own drops every match of an unopened file.
    get end(): number { return this.text.length; }
    get lineMap(): readonly number[] { return this.__tnbLineStartsOf(); }
    getLineStarts(): readonly number[] { return this.__tnbLineStartsOf(); }
    getLineAndCharacterOfPosition(position: number): any {
        return ts.computeLineAndCharacterOfPosition(this.__tnbLineStartsOf(), position);
    }
    // Stock SourceFileLike contract (scanner.getPositionOfLineAndCharacter): allowEdits=true clamps out-of-range coords —
    // declaration-map decoding (documentPositionMapper) relies on it for stale map coordinates.
    getPositionOfLineAndCharacter(line: number, character: number, allowEdits?: true): number {
        return ts.computePositionOfLineAndCharacter(this.__tnbLineStartsOf(), line, character, this.text, allowEdits);
    }
    forEachChild(...args: any[]): any { return this.__tnbFull().forEachChild(...args); }
    getChildren(): any { return this.__tnbFull().getChildren(); }
    getNamedDeclarations(): any { return this.__tnbFull().getNamedDeclarations(); }
    update(...args: any[]): any { return this.__tnbFull().update(...args); }

    /** Takes the fields of the parsed file: from here on this is an ordinary SourceFile, and the only one. */
    __tnbTakeTree(parsed: any, text: string): void {
        const file = this as any, written = this[tnbWrittenText];
        Object.setPrototypeOf(file, parsedFilePrototype);
        file[tnbParsedFormat] = parsed.impliedNodeFormat;
        for (const field of Object.keys(parsed)) {
            if (!ts.hasProperty(file, field) && !ts.hasProperty(moduleFormatFields, field)) file[field] = parsed[field];
        }
        for (const field in moduleFormatFields) {
            if (!ts.hasProperty(file, field)) Object.defineProperty(file, field, moduleFormatFields[field]);
        }
        for (const statement of file.statements) statement.parent = file;
        file.endOfFileToken.parent = file;
        for (const list of [file.parseDiagnostics, file.jsDocDiagnostics]) for (const diagnostic of list ?? []) diagnostic.file = file;
        file[tnbText] = text;
        file[tnbParsed] = true;
        if (written !== undefined) file.text = written;
        noteTree(file);
    }
}
function noteTree(file: SharedLightStub): void {
    _filesWithTrees.push(new WeakRef(file));
    giveUpTreesLater();
}
/** The trees that files gave up, by their top-level nodes. Every node holds its parents, so a tree is there while anybody
 * has a node of it, and the file gets that very tree back. */
const _givenUpTrees = new WeakMap<object, any>();
/** Its text stays: it is a small part, and the next search needs it. What others wrote on the file stays too: a text (Volar), and any field that is not one of the tree. */
function giveUpTree(file: any): void {
    const tree: any = { end: file.end }, written = isWritten(file) ? file.text : undefined;
    for (const field of treeFields) {
        if (!ts.hasProperty(file, field as string)) continue;
        tree[field] = file[field];
        delete file[field];
    }
    delete file.text;
    delete file.end;
    delete file.lineMap;
    for (const node of [...tree.statements, tree.endOfFileToken]) _givenUpTrees.set(node, tree);
    Object.setPrototypeOf(file, SharedLightStub.prototype);
    file[tnbParsed] = false;
    file[tnbWrittenText] = written;
    file[tnbTree] = new WeakRef(tree);
}
function takeTreeBack(file: any): void {
    const tree = file[tnbTree]?.deref();
    if (!tree) return;
    Object.setPrototypeOf(file, parsedFilePrototype);
    Object.assign(file, tree);
    file[tnbParsed] = true;
    file.text = file[tnbWrittenText] ?? file[tnbText];
    file[tnbTree] = undefined;
    noteTree(file);
}
/** Whether somebody (Volar) wrote another text over the file's own. Such a file is not given to another program. */
function isWritten(file: any): boolean {
    return file[tnbParsed] ? file.text !== file[tnbText] : file[tnbWrittenText] !== undefined;
}

/** A file that a host is given while it is asked for its text (askHostForText): it is read, and parsed, when the host looks into it. */
function createUnreadFile(fileName: string, readText: () => string, languageVersionOrOptions: ts.ScriptTarget | ts.CreateSourceFileOptions, setParentNodes: boolean | undefined): ts.SourceFile {
    installSourceFileMethods();
    const file = new SharedLightStub(fileName, canonicalSourceFilePath(fileName));
    file[tnbSource] = {
        textOf: readText,
        versionOf: () => undefined,
        hasSameFile: ts.returnFalse,
        impliedNodeFormatOf: () => typeof languageVersionOrOptions === "object" ? languageVersionOrOptions.impliedNodeFormat : undefined,
        scriptKindOf: () => ts.ensureScriptKind(fileName, /*scriptKind*/ undefined),
        openProject: undefined,
    };
    file[tnbProgram] = {
        read: () => {
            takeTreeBack(file);
            if (!file[tnbParsed]) {
                const text = file.__tnbTextOf();
                file.__tnbTakeTree(createSourceFile(fileName, text, languageVersionOrOptions, setParentNodes, file.scriptKind), text);
            }
            return file;
        },
        packageJsonOf: () => typeof languageVersionOrOptions === "object" ? languageVersionOrOptions : {},
    };
    return file as any;
}
setUnreadFiles({ create: createUnreadFile, isWritten });

/** A field that is asked for when somebody reads it. As on stock's object, somebody can write another value. */
const askedField = (name: string, get: (file: SharedLightStub) => any): PropertyDescriptor => ({
    configurable: true,
    enumerable: true,
    get(this: SharedLightStub) {
        return get(this);
    },
    set(value) {
        Object.defineProperty(this, name, { configurable: true, enumerable: true, writable: true, value });
    },
});
/** Own fields of a file with its tree, as in stock: a copy (ts.transform) has them. */
const moduleFormatFields: PropertyDescriptorMap = {
    impliedNodeFormat: askedField("impliedNodeFormat", file => file[tnbSource].impliedNodeFormatOf(file.fileName)),
    packageJsonLocations: askedField("packageJsonLocations", file => file[tnbProgram].packageJsonOf(file.fileName).packageJsonLocations),
    packageJsonScope: askedField("packageJsonScope", file => file[tnbProgram].packageJsonOf(file.fileName).packageJsonScope),
};
/** BuilderState writes it into the build info: it is the hash of the text, not a constant. */
const versionField = askedField("version", file => file[tnbVersion] ??= file[tnbSource].versionOf(file.fileName) ?? "1");
Object.defineProperties(SharedLightStub.prototype, {
    ...moduleFormatFields,
    version: versionField,
    scriptKind: askedField("scriptKind", file => file[tnbSource].scriptKindOf(file.fileName)),
});
/** A file with its tree is an ordinary SourceFile, but for the version. */
const parsedFilePrototype = Object.create(null, { version: versionField });
/** What the parser, the bind and the program make of a file's text: all of a SourceFile but what the file says without its tree
 * (SharedLightStub), its number, and what a transformer or a redirect writes on it. */
const treeFields: (string | symbol)[] = Object.keys({
    flags: 0, modifierFlagsCache: 0, transformFlags: 0, parent: 0, symbol: 0, localSymbol: 0, locals: 0, nextContainer: 0,
    statements: 0, endOfFileToken: 0, amdDependencies: 0, moduleName: 0, referencedFiles: 0, typeReferenceDirectives: 0,
    libReferenceDirectives: 0, languageVariant: 0, hasNoDefaultLib: 0, languageVersion: 0, externalModuleIndicator: 0,
    setExternalModuleIndicator: 0, commonJsModuleIndicator: 0, jsGlobalAugmentations: 0, identifiers: 0, nodeCount: 0,
    identifierCount: 0, symbolCount: 0, parseDiagnostics: 0, bindDiagnostics: 0, bindSuggestionDiagnostics: 0,
    jsDocDiagnostics: 0, additionalSyntacticDiagnostics: 0, classifiableNames: 0, commentDirectives: 0, imports: 0,
    moduleAugmentations: 0, patternAmbientModules: 0, ambientModuleNames: 0, checkJsDirective: 0, pragmas: 0,
    localJsxNamespace: 0, localJsxFragmentNamespace: 0, localJsxFactory: 0, localJsxFragmentFactory: 0, endFlowNode: 0,
    jsDocParsingMode: 0,
} satisfies Record<Exclude<keyof ts.SourceFile, keyof SharedLightStub | `${string}Brand` | "version" | "impliedNodeFormat" | "packageJsonLocations" | "packageJsonScope" | "id" | "emitNode" | "original" | "redirectInfo" | "renamedDependencies">, 0>);
for (const field of treeFields) {
    Object.defineProperty(SharedLightStub.prototype, field, {
        get(this: SharedLightStub) {
            return this.__tnbFull()[field]; // the same object, when it has taken its tree
        },
        set(this: SharedLightStub, value: any) {
            this.__tnbFull()[field] = value;
        },
    });
}
// What the services and the bridge make of the tree: nobody parses a file to see that it is not there yet.
treeFields.push("nameTable", "namedDeclarations", tnbHostBound, tnbSoftBound);
/** Not at the class: the services install their nodes after this module has run. */
function installSourceFileMethods(): void {
    const sourceFile = ts.objectAllocator.getSourceFileConstructor().prototype;
    if (Object.getPrototypeOf(parsedFilePrototype) === sourceFile) return;
    Object.setPrototypeOf(SharedLightStub.prototype, sourceFile);
    Object.setPrototypeOf(parsedFilePrototype, sourceFile);
}
