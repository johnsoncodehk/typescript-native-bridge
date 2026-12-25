// The SourceFile objects of the programs: one object for one text of a file, as in stock.
//
// A program has all of its files from its creation on, but a file has neither its text nor its syntax tree until somebody
// reads them: a program is made after every edit, and most of its files are never read (issue #41). What a file is — text,
// script kind, module format, version — comes from TypeScript 7, which holds it for each program (ProgramTexts). The tree is
// parsed here, and put into the object itself.

/* eslint-disable @typescript-eslint/no-explicit-any */

import * as ts from "./_namespaces/ts.js";
import { createSourceFile } from "./parser.js";
import { canonicalSourceFilePath, ensureHostSourceFileBound, getHostScriptKind, hostSourceFileOptions, tnbGetTextVersion } from "./tsgoChecker.js";
import { readDiskText, setUnreadFiles } from "./tsgoHostReads.js";
import { isBundledLibPath, isHostLibFile } from "./tsgoLibPaths.js";
import { tnbBridgeProcessState } from "./tsgoProcessState.js";
import type { GoProgram, ProgramTexts } from "./tsgoSnapshots.js";
import { type Path, type ScriptKind, SyntaxKind } from "./types.js";
import type * as TsgoSync from "../../../vendor/native-preview/dist/api/sync/api.js";

export interface TnbProgramFilesInput {
    program: GoProgram;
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
    /** fileOf for somebody who asked the program for this one by its name: it keeps its tree, once it has one. */
    giveFile(hostFileName: string): any;
    /** Whether giveFile gave the file, and it has that text still. */
    isGiven(hostFileName: string): boolean;
    /** What giveFile gave, with its syntax tree. Not one that has let go of its tree since. */
    givenFileOf(hostFileName: string): any | undefined;
    /** The program has taken in an edit. A file that has another text now is another object. Returns the files that the program has no more or as another object, and those of them whose text nobody has read. */
    advance(program: GoProgram): { replaced: Path[]; unread: Path[]; };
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
declare class FinalizationRegistry<T> {
    constructor(callback: (held: T) => void);
    register(target: object, held: T, token: object): void;
    unregister(token: object): void;
}

/** The programs that somebody may have and that are not closed: those whose place no other has taken, the newest first, and the others. */
const _programs: { open: WeakRef<ProgramFiles>[]; replaced: WeakRef<ProgramFiles>[]; } = { open: [], replaced: [] };
function openPrograms(): ProgramFiles[] {
    return livingPrograms("open");
}
/**
 * What a WeakRef leads to stays until the job ends. So a new program looks at the open ones only: with a look at each one that
 * was replaced, none of them would go while one edit follows the other.
 */
function livingPrograms(list: "open" | "replaced"): ProgramFiles[] {
    _programs[list] = _programs[list].filter(ref => ref.deref()?.isClosed === false);
    return _programs[list].map(ref => ref.deref()!);
}
let _generations = 0;

/** Whom a file asks for what it does not carry. */
interface FileOwner {
    textOf(file: SharedLightStub): string | undefined;
    /** SourceFile.version */
    versionOf(file: SharedLightStub): string | undefined;
    impliedNodeFormatOf(file: SharedLightStub): ts.ResolutionMode;
    scriptKindOf(file: SharedLightStub): ScriptKind;
    packageJsonOf(file: SharedLightStub): Pick<ts.CreateSourceFileOptions, "packageJsonLocations" | "packageJsonScope">;
    /** Reads the file, which has its tree now. */
    read(file: SharedLightStub): void;
}

/**
 * What the files of a program know of it, before and after it has taken in an edit. A program that nobody has any more goes,
 * though another one has some of its files: so nothing leads from here to the program.
 */
class ProgramFileOwner implements FileOwner {
    private readonly scriptKinds = new Map<Path, ScriptKind>();
    private packageJsons: ts.PackageJsonInfoCache | undefined;

    constructor(
        private readonly texts: ProgramTexts,
        /** A project of tsserver answers nothing any more when it is closed. */
        private readonly host: any,
        private readonly options: ts.CompilerOptions,
        /** The options that a parse depends on: the target, and those of setExternalModuleIndicator. Programs that agree on them
         * share their files, one for each text, as in stock's document registry: refineNavSymbol puts the declarations of a symbol
         * into the file's tree (remapSymbolDeclarationsToHost), so with a tree for each program find-all-references would miss
         * the declarations of the others. */
        readonly parsedFor: string,
        private readonly program: WeakRef<ProgramFiles>,
    ) {}

    /** Whether this program and the other, which has the file, have the same text and the same script kind for it. It sends no request for it. */
    hasSameFile(other: ProgramFileOwner, file: SharedLightStub): boolean {
        if (isBundledLibPath(file.fileName)) return true;
        const scriptKind = other.scriptKinds.get(file.path);
        return this.texts.hasSameText(other.texts, file.path) && (scriptKind === undefined || scriptKind === this.scriptKindOf(file));
    }

    textOf({ path }: SharedLightStub): string | undefined {
        return this.texts.textOf(path);
    }
    versionOf({ path }: SharedLightStub): string | undefined {
        return this.texts.versionOf(path);
    }
    /** versionOf, but for one that takes a request. */
    knownVersionOf({ path }: SharedLightStub): string | undefined {
        return this.texts.knownVersionOf(path);
    }
    parsedFileOf({ path }: SharedLightStub): unknown {
        return this.texts.parsedFileOf(path);
    }
    impliedNodeFormatOf({ fileName, path }: SharedLightStub): ts.ResolutionMode {
        // TypeScript 7 has a format for every file. In TypeScript 6 a file has one where a package.json is looked for, or by its extension.
        const resolution = ts.getEmitModuleResolutionKind(this.options), hasFormat = ts.ModuleResolutionKind.Node16 <= resolution && resolution <= ts.ModuleResolutionKind.NodeNext
            || ts.pathContainsNodeModules(fileName) || ts.fileExtensionIsOneOf(fileName, [ts.Extension.Mts, ts.Extension.Cts, ts.Extension.Mjs, ts.Extension.Cjs]);
        if (!hasFormat) return undefined;
        const known = this.texts.formatOf(path);
        return known ? known.format : this.formatByPackageJson(fileName).impliedNodeFormat;
    }
    /** The host may virtualize the file. */
    scriptKindOf({ fileName, path }: SharedLightStub): ScriptKind {
        return ts.getOrUpdate(this.scriptKinds, path, () => this.texts.held.get(path)?.scriptKind ?? getHostScriptKind(this.host, fileName));
    }
    packageJsonOf({ fileName }: SharedLightStub): Pick<ts.CreateSourceFileOptions, "packageJsonLocations" | "packageJsonScope"> {
        const { packageJsonLocations, packageJsonScope } = this.formatByPackageJson(fileName);
        return { packageJsonLocations, packageJsonScope };
    }
    /** What stock puts on a file. As in stock, a program reads each package.json once and the next program reads it again. */
    private formatByPackageJson(fileName: string): Partial<ts.CreateSourceFileOptions> {
        const host = this.program.deref()?.isClosed === false ? this.host : ts.sys;
        this.packageJsons ??= ts.createModuleResolutionCache(host.getCurrentDirectory(), canonicalSourceFilePath).getPackageJsonInfoCache();
        const format = ts.getImpliedNodeFormatForFileWorker(fileName, this.packageJsons, host, this.options);
        return typeof format === "object" ? format : { impliedNodeFormat: format };
    }

    read(file: SharedLightStub): void {
        takeTreeBack(file);
        if (file[tnbParsed]) return;
        const text = file.__tnbTextOf();
        file.__tnbTakeTree(
            createSourceFile(file.fileName, text, {
                ...hostSourceFileOptions(ts.getEmitScriptTarget(this.options)),
                impliedNodeFormat: this.impliedNodeFormatOf(file),
                setExternalModuleIndicator: ts.getSetExternalModuleIndicator(this.options),
            }, /*setParentNodes*/ true, file.scriptKind),
            text,
        );
        ensureHostSourceFileBound(file, this.options);
    }
}

/** The objects of a program's files by path, and what they know of it. */
interface FileTable {
    owner: ProgramFileOwner;
    files: ReadonlyMap<Path, SharedLightStub>;
}
/** Programs that nobody closed and nobody has any more: others have some of their files. */
const _unreachablePrograms = new FinalizationRegistry<FileTable>(leaveFiles);
/** Nobody asks for this program any more: a file asks another one that has it too. Returns the files that no other has. */
function leaveFiles(table: FileTable): SharedLightStub[] {
    const others = openPrograms().map(program => program.table), left: SharedLightStub[] = [];
    for (const [path, file] of table.files) {
        const heir = others.find(other => other.files.get(path) === file);
        if (!heir) left.push(file);
        else if (file[tnbOwner] === table.owner) file[tnbOwner] = heir.owner;
    }
    // The trees that this program was asked for by name.
    giveUpTreesLater();
    return left;
}

class ProgramFiles implements TnbProgramFiles {
    readonly table: FileTable;
    private readonly options: ts.CompilerOptions;
    private readonly host: any;
    /** Another number for every program, and after every edit that a program takes in. */
    generation = ++_generations;
    isClosed = false;
    private readonly ref = new WeakRef<ProgramFiles>(this);
    /** The files that giveFile gave, each with the generation of that. */
    private readonly given = new Map<SharedLightStub, number>();
    private view: { names: readonly string[]; files: any[] } | undefined;

    constructor({ program, options, host, previous }: TnbProgramFilesInput) {
        installSourceFileMethods();
        this.options = options;
        this.host = host;
        const owner = this.ownerFor(program, [ts.getEmitScriptTarget(options), ts.getEmitModuleDetectionKind(options), ts.getEmitModuleKind(options), options.jsx].join());
        this.table = { owner, files: this.takeAll(program, owner, openPrograms().sort((a, b) => +(b === previous) - +(a === previous)).map(({ table }) => table)) };
        (previous as ProgramFiles | undefined)?.leave();
        _programs.open.unshift(this.ref);
        _unreachablePrograms.register(this, this.table, this);
        giveUpTreesLater();
    }

    private ownerFor(program: GoProgram, parsedFor: string): ProgramFileOwner {
        return new ProgramFileOwner(program.texts, this.host, this.options, parsedFor, this.ref);
    }

    fileOf(hostFileName: string): any {
        return this.table.files.get(canonicalSourceFilePath(hostFileName)) ?? ts.Debug.fail(`The program does not have the file ${hostFileName}`);
    }

    filesOf(names: readonly string[]): any[] {
        if (this.view?.names !== names) this.view = { names, files: names.map(name => this.fileOf(name)) };
        return this.view.files;
    }

    giveFile(hostFileName: string): any {
        const file = this.fileOf(hostFileName);
        file[tnbGivenBy] = this.generation;
        this.given.set(file, this.generation);
        return file;
    }

    isGiven(hostFileName: string): boolean {
        return this.given.has(this.table.files.get(canonicalSourceFilePath(hostFileName))!);
    }

    givenFileOf(hostFileName: string): any | undefined {
        const file = this.table.files.get(canonicalSourceFilePath(hostFileName)), generation = file && this.given.get(file);
        if (generation === undefined || !file![tnbParsed] && generation !== this.generation) return undefined;
        file![tnbOwner].read(file!);
        return file;
    }

    advance(program: GoProgram): { replaced: Path[]; unread: Path[]; } {
        const { table, given } = this, { files, owner: earlier } = table;
        // This asks TypeScript 7 and the host. When it fails, these are still the files of the program before.
        const owner = this.ownerFor(program, earlier.parsedFor), taken = this.takeAll(program, owner, [table, ...openPrograms().map(({ table }) => table)]);
        table.owner = owner;
        table.files = taken;
        for (const file of given.keys()) if (table.files.get(file.path) !== file) given.delete(file);
        this.view = undefined;
        this.generation = ++_generations;
        giveUpTreesLater();
        const replaced = ts.arrayFrom(files.values()).filter(file => table.files.get(file.path) !== file);
        return { replaced: replaced.map(file => file.path), unread: replaced.filter(file => file[tnbText] === undefined).map(file => file.path) };
    }

    close(): void {
        this.isClosed = true;
        for (const file of this.leave()) if (file[tnbParsed]) giveUpTree(file);
        // `tsc -b` is one job, and what a WeakRef leads to stays until the job ends.
        this.given.clear();
        this.view = undefined;
    }
    private leave(): SharedLightStub[] {
        const at = _programs.open.indexOf(this.ref);
        if (at >= 0) _programs.open.splice(at, 1);
        if (at >= 0 && !this.isClosed) _programs.replaced.push(this.ref);
        _unreachablePrograms.unregister(this);
        return leaveFiles(this.table);
    }

    private takeAll(program: GoProgram, owner: ProgramFileOwner, others: readonly FileTable[]): ReadonlyMap<Path, SharedLightStub> {
        const files = new Map<Path, SharedLightStub>();
        for (const [path, name] of program.names.byPath) files.set(path, this.take(name, path, program, owner, others));
        return files;
    }

    /** The object that another program has for the file, if this one would make the same, or a new one. */
    private take(hostFileName: string, path: Path, { texts }: GoProgram, owner: ProgramFileOwner, others: readonly FileTable[]): SharedLightStub {
        if (isHostLibFile(hostFileName)) {
            const library = tnbBridgeProcessState().libraries!.of(hostFileName, path, texts.isChanged(path)), tab = texts.held.get(path);
            // A tab of tsserver can have another text.
            if (!tab || tab.text === library.text) {
                library.languageVersion ??= ts.getEmitScriptTarget(this.options);
                return library;
            }
        }
        const file = ts.firstDefined(others, other => {
            const file = other.owner.parsedFor === owner.parsedFor ? other.files.get(path) : undefined;
            return file && !isWritten(file) && owner.hasSameFile(other.owner, file) && hasFormatFor(file, owner) ? file : undefined;
        }) ?? new SharedLightStub(hostFileName, path);
        file[tnbOwner] = owner;
        return file;
    }
}

/** Whether the file's tree, if it has one, is the one for the module format that it has in this program: that decides if a file without imports and exports is a module. */
function hasFormatFor(file: SharedLightStub, owner: ProgramFileOwner): boolean {
    const tree = file[tnbParsed] ? file as any : file[tnbTree]?.deref();
    return !tree || file.isDeclarationFile || typeof tree.externalModuleIndicator === "object" || file[tnbParsedFormat] === owner.impliedNodeFormatOf(file);
}

let _filesWithTrees: WeakRef<SharedLightStub>[] = [];
let _givesUpTrees = false;
/**
 * A walk over a whole program (navigate to, implementations) reads every file of it, and keeps hundreds of megabytes that
 * stock has anyway. 5 s later the files let go of their trees, except those that a program which somebody has was asked for
 * by name since its last edit: a search on every key reads the files once.
 */
function giveUpTreesLater(): void {
    if (_givesUpTrees) return;
    _givesUpTrees = true;
    // Never holds a host process open.
    setTimeout(() => {
        _givesUpTrees = false;
        const present = new Set([...openPrograms(), ...livingPrograms("replaced")].map(program => program.generation));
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
const tnbOwner: unique symbol = Symbol("owner");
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
    readonly path: Path;
    readonly resolvedPath: Path;
    readonly originalFileName: string;
    readonly isDeclarationFile: boolean;
    /** Asked for (see below) until the file has its tree. */
    declare readonly scriptKind: ScriptKind;
    readonly pos = 0;
    /** Of the last program that took the file, an open one while there is any, and as that was before an edit of the file. */
    [tnbOwner]!: FileOwner;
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

    constructor(hostFileName: string, path: Path) {
        this.fileName = hostFileName;
        this.path = path;
        this.resolvedPath = path;
        this.originalFileName = hostFileName;
        this.isDeclarationFile = ts.isDeclarationFileName(hostFileName);
    }

    /** The one place where a file takes its text. */
    __tnbTextOf(): string {
        return this[tnbText] ??= this[tnbOwner].textOf(this)
            ?? ts.Debug.fail(`The program has no text for its file ${this.fileName}`);
    }
    __tnbLineStartsOf(): readonly number[] {
        return this[tnbLineStarts] ??= ts.computeLineStarts(this.text);
    }
    /** Reads the file. It has all fields of a SourceFile then. */
    __tnbRead(): any {
        this[tnbOwner].read(this);
        return this;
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
    forEachChild(...args: any[]): any { return this.__tnbRead().forEachChild(...args); }
    getChildren(): any { return this.__tnbRead().getChildren(); }
    getNamedDeclarations(): any { return this.__tnbRead().getNamedDeclarations(); }
    update(...args: any[]): any { return this.__tnbRead().update(...args); }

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

/** A file that a host is given while it is asked for it (askHostForFile): it is read, and parsed, when the host looks into it. */
function createUnreadFile(fileName: string, readText: () => string, languageVersionOrOptions: ts.ScriptTarget | ts.CreateSourceFileOptions, setParentNodes: boolean | undefined): ts.SourceFile {
    installSourceFileMethods();
    const file = new SharedLightStub(fileName, canonicalSourceFilePath(fileName));
    const options = typeof languageVersionOrOptions === "object" ? languageVersionOrOptions : undefined;
    file[tnbOwner] = {
        textOf: readText,
        versionOf: () => undefined,
        impliedNodeFormatOf: () => options?.impliedNodeFormat,
        scriptKindOf: () => ts.ensureScriptKind(fileName, /*scriptKind*/ undefined),
        packageJsonOf: () => options ?? {},
        read: () => {
            takeTreeBack(file);
            if (!file[tnbParsed]) {
                const text = file.__tnbTextOf();
                file.__tnbTakeTree(createSourceFile(fileName, text, languageVersionOrOptions, setParentNodes, file.scriptKind), text);
            }
        },
    };
    return file as any;
}
setUnreadFiles({ create: createUnreadFile, isUnread: (file: any) => !file[tnbParsed] && file[tnbText] === undefined && file[tnbWrittenText] === undefined });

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
    impliedNodeFormat: askedField("impliedNodeFormat", file => file[tnbOwner].impliedNodeFormatOf(file)),
    packageJsonLocations: askedField("packageJsonLocations", file => file[tnbOwner].packageJsonOf(file).packageJsonLocations),
    packageJsonScope: askedField("packageJsonScope", file => file[tnbOwner].packageJsonOf(file).packageJsonScope),
};
/** BuilderState writes it into the build info: it is the hash of the text, not a constant. */
const versionField = askedField("version", file => file[tnbVersion] ??= file[tnbOwner].versionOf(file) ?? "1");
Object.defineProperties(SharedLightStub.prototype, {
    ...moduleFormatFields,
    version: versionField,
    scriptKind: askedField("scriptKind", file => file[tnbOwner].scriptKindOf(file)),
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
            return this.__tnbRead()[field];
        },
        set(this: SharedLightStub, value: any) {
            this.__tnbRead()[field] = value;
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

/** What the client makes of the bytes of a file. */
const remoteFields = ["view", "index", "_byteIndex", "_sourceFile", "_offsetNodes", "_offsetStringTableOffsets", "_offsetStringTable", "_offsetExtendedData", "_offsetStructuredData", "_decoder", "_timing", "api", "nodes", "symbolCache"];

/**
 * The default libraries (lib.*.d.ts) are files of TypeScript 7's client: their nodes carry statements and positions for the
 * token walks of the services at a small part of the memory of a syntax tree here (issue #6). There is one object for each in
 * the process, whoever comes to it first. It has its text when somebody reads that, and the rest when somebody reads a node or
 * a field of the tree. From then on TypeScript 7 keeps its tree, because the ids of the nodes are of that one.
 */
export class LibraryFiles {
    private readonly files = new Map<Path, any>();
    private readonly prototype: object;
    private isReading = false;

    constructor(private readonly api: TsgoSync.API, RemoteSourceFile: { prototype: object; }) {
        const { constructor: _, forEachChild, getChildren, getNamedDeclarations, update, __tnbTakeTree, ...light } = Object.getOwnPropertyDescriptors(SharedLightStub.prototype) as PropertyDescriptorMap;
        for (const field of treeFields) delete light[field as string];
        this.prototype = Object.create(RemoteSourceFile.prototype, light);
        for (const field of remoteFields) {
            Object.defineProperty(this.prototype, field, {
                get(this: any) {
                    return this.__tnbRead()[field];
                },
            });
        }
        (api.sourceFileCache as any).objectFor = (file: any) => this.objectFor(file);
        // A declaration in a package is in a file of the client. What a parser does not know of a file, the program's object for it says.
        for (const field of ["resolvedPath", "originalFileName", "impliedNodeFormat", "packageJsonScope", "packageJsonLocations"] as const) {
            Object.defineProperty(RemoteSourceFile.prototype, field, {
                configurable: true,
                get(this: any) {
                    const path = canonicalSourceFilePath(this.fileName);
                    return ts.firstDefined(openPrograms(), ({ table }) => (table.files.get(path) as any)?.[field]);
                },
            });
        }
    }

    /** `isChanged`: TypeScript 7 has another text for it than before. */
    of(fileName: string, path: Path, isChanged?: boolean): any {
        const held = this.files.get(path);
        if (held && !(isChanged && held.text !== readDiskText(fileName))) return held;
        const library: any = new SharedLightStub(fileName, path);
        Object.setPrototypeOf(library, this.prototype);
        library[tnbOwner] = this.ownerOf(library);
        // What a parser makes, and TypeScript 7 does not send.
        Object.assign(library, {
            parent: undefined, parseDiagnostics: [], bindDiagnostics: [], amdDependencies: [], pragmas: {}, commentDirectives: [],
            hasNoDefaultLib: false, languageVersion: undefined, nodeCount: 0, identifierCount: 0, symbolCount: 0,
        });
        this.files.set(path, library);
        return library;
    }

    private ownerOf(library: any): FileOwner {
        const program = () => openPrograms().find(({ table }) => table.files.get(library.path) === library);
        return {
            textOf: ({ fileName }) => readDiskText(fileName),
            versionOf: file => program()?.table.owner.knownVersionOf(file) ?? tnbGetTextVersion(library.text),
            impliedNodeFormatOf: file => program()?.table.owner.impliedNodeFormatOf(file),
            scriptKindOf: ({ fileName }) => ts.ensureScriptKind(fileName, /*scriptKind*/ undefined),
            packageJsonOf: file => program()?.table.owner.packageJsonOf(file) ?? {},
            read: () => {
                if (isRemote(library)) return;
                this.isReading = true;
                try {
                    // A program that has it has parsed it.
                    if (program()?.table.owner.parsedFileOf(library) === library) this.api.retainSourceFile(library);
                    else this.api.createSourceFileFromFile(library.fileName);
                }
                finally {
                    this.isReading = false;
                }
            },
        };
    }

    /** The client has got a file: gives the object that everybody gets for it. */
    private objectFor(file: any): any {
        if (!isHostLibFile(file.fileName)) return file;
        const library = this.of(file.fileName, canonicalSourceFilePath(file.fileName));
        if (file === library) return file;
        if (isRemote(library)) return file.nodeId === library.nodeId ? library : file;
        if (this.isReading) library[tnbText] = file.text;
        // The text of a tab, for the program that has it (ProgramFiles.take).
        else if (file.text !== library.text) return file;
        for (const field of Object.keys(file)) Object.defineProperty(library, field, { configurable: true, enumerable: true, writable: true, value: file[field] });
        library._sourceFile = library.nodes[1] = library;
        library._cachedText = undefined;
        if (!this.isReading) this.api.retainSourceFile(library);
        return library;
    }
}
const isRemote = (library: any): boolean => ts.hasProperty(library, "view");
