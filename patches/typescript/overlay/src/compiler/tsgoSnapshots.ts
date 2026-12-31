// The programs as TypeScript 7 has them.
//
// Each program here has one in a snapshot of its own there (GoProgram), made of what the caller gave: the root files, the
// options, and the texts of files that the host has otherwise than the disk. The next program of the same caller is an update
// of that snapshot, which leaves everything as it is that did not change. No program knows of another one: neither the
// tsconfig's path nor the process says what a program has.
//
// A program whose place another one has taken is closed: TypeScript 7 lets go of its syntax trees and types, and keeps the
// table of the files that it read. Its texts can still be read, and somebody who asks it about a type gets the program back,
// made of those files.

import type { ProjectFileChanges } from "../../../vendor/native-preview/dist/api/proto.generated.js";
import type * as TsgoSync from "../../../vendor/native-preview/dist/api/sync/api.js";
import * as ts from "./_namespaces/ts.js";
import { canonicalSourceFilePath, tnbGetTextVersion } from "./tsgoChecker.js";
import type { TnbProgramFiles } from "./tsgoFiles.js";
import { type Given, givenOf, isTextOnDisk } from "./tsgoHostReads.js";
import { wireFileNameToHost } from "./tsgoLibPaths.js";
import { tnbBridgeProcessState } from "./tsgoProcessState.js";
import { rpcTraceEvent } from "./tsgoTransport.js";
import type { Path } from "./types.js";

/**
 * Files by path, each with its name. The path is what a file is: where the file system does not tell upper case from lower, an editor,
 * a watcher and an import each have a spelling of their own for it. Only the path is compared; the name is for the host, for
 * TypeScript 7 and for messages.
 */
export type FileNames = ReadonlyMap<Path, string>;

/** What the services call IScriptSnapshot. */
interface ScriptText {
    getText(start: number, end: number): string;
    getLength(): number;
    getChangeRange(earlier: any): ts.TextChangeRange | undefined;
}

/** A text that the host has for a file. */
export class HostText {
    /**
     * An editor's is a tree of lines, which one keystroke leaves as it is but for a branch. The text is made of it when somebody
     * asks. `source`: "editor" where the text is the file's, whatever the disk has.
     */
    constructor(readonly fileName: string, private readonly given: string | ScriptText, readonly scriptKind: ts.ScriptKind, private readonly source: Given | "editor" = givenOf(given as ScriptText)) {}

    private made: string | undefined;
    get text(): string {
        return this.made ??= typeof this.given === "string" ? this.given : this.given.getText(0, this.given.getLength());
    }

    get version(): string | undefined {
        return typeof this.given === "string" ? undefined : givenOf(this.given).version;
    }

    /**
     * Whether TypeScript 7 can read it: the file on disk has this text now, and gives the next one too. It takes the language of a
     * file that it reads from the name, so one that the host says is another (a component in JavaScript) is told.
     */
    isOfDisk(): boolean {
        return this.source !== "editor" && this.scriptKind === ts.ensureScriptKind(this.fileName, /*scriptKind*/ undefined) && isTextOnDisk(this.source, this.fileName, () => this.text);
    }

    /** What an edit has done to `earlier`; undefined where the host does not say. */
    editSince(earlier: HostText): TextEdit | undefined {
        if (this.scriptKind !== earlier.scriptKind || typeof this.given === "string" || typeof earlier.given === "string") return undefined;
        const range = this.given.getChangeRange(earlier.given);
        if (!range) return undefined;
        // TypeScript 7's text is UTF-8: it cannot be cut between the two halves of an emoji. An editor cuts there when it sends
        // the difference of two texts, since many emoji share a half.
        const before = earlier.given, { span: { start, length }, newLength } = range;
        const half = (position: number) => before.getText(position, position + 1).charCodeAt(0) & 0xFC00;
        const from = start && half(start - 1) === 0xD800 ? 1 : 0, to = start + length < before.getLength() && half(start + length) === 0xDC00 ? 1 : 0;
        return { start: start - from, length: from + length + to, newText: this.given.getText(start - from, start + newLength + to) };
    }
}
/** In place of a range of the text, in UTF-16 code units. */
export interface TextEdit {
    readonly start: number;
    readonly length: number;
    readonly newText: string;
}

/** What a program is made of, beside the texts of its files. */
export interface GoProgramRequest {
    readonly program: TsgoSync.CreateSnapshotProgramParams;
    /** The extensions beyond TypeScript's own that a config lists files with. */
    readonly extraFileExtensions: TsgoSync.CreateSnapshotParams["extraFileExtensions"];
    /** Per extension that only imports have: a file that the host's resolution took an import to. The host of the next program is asked about it first. */
    readonly importedFiles: ReadonlyMap<string, string>;
}

/** The build info of a project, where the host has another one than the disk. `text` is undefined where it has none. */
export interface HostBuildInfo {
    readonly fileName: string;
    readonly text: string | undefined;
}

/** What the caller knows of the files that the program before does not. */
export interface FileChanges {
    /** Texts of the host. */
    readonly texts?: ReadonlyMap<Path, HostText>;
    /** Those of them that are the program's own text with an edit. */
    readonly edits?: ReadonlyMap<Path, TextEdit>;
    /** Files that the host had a text for, and has none any more: they are read from disk. */
    readonly released?: FileNames;
    /** Undefined where it is the disk's: TypeScript 7 reads that. */
    readonly buildInfo?: HostBuildInfo;
    readonly filesOfReferences: FilesOfReferences;
    /** What the host says. */
    fileExists(fileName: string): boolean;
    /** Files that may have changed on disk. TypeScript 7 compares, and only one with another text is a change. */
    readonly changed?: readonly string[];
    /** Paths that have come into being. */
    readonly created?: readonly string[];
    /** Nobody has watched: any file may have changed. */
    readonly any?: boolean;
    /** The host tells of the program's own files only: what else it was made of may have changed. */
    readonly lookups?: boolean;
    /** And TypeScript 6 makes the program without the one before: it looks for everything again. */
    readonly allLookups?: boolean;
    /** The last signal that this takes in (FileSignals). */
    readonly seen: number;
}

/** The files of the config of each project reference, as the host lists them for this program. TypeScript 7 lists them once, and again when a file has come or gone. */
export type FilesOfReferences = ReadonlyMap<Path, readonly string[]>;

/** The files of a program in their order, by name and by path. */
export interface TnbProgramNames {
    readonly names: readonly string[];
    readonly paths: readonly Path[];
    readonly byPath: FileNames;
    readonly sortedNames: readonly string[];
    /** Raw absolute path → host file name, for the walks of a builder. */
    readonly byRawPath: Map<string, string>;
}
export interface TnbBuilderMeta { version: string; affectsGlobalScope: true | undefined; impliedFormat: number | undefined; referencedPaths: readonly Path[] | undefined; }
export interface DuplicatePackageFile { fileName: string; target: string; index: number; }
/** Answers of TypeScript 7 for the whole program, each from the first time that somebody asks. */
export interface TnbProgramInfo {
    /** Stock shape: Map<toPath(missingFileName), missingFileName>. */
    missingFilePaths?: Map<Path, string>;
    /** Wrapper because the fetched value itself can be undefined (tristate). */
    usesUriStyle?: { value: boolean | undefined; };
    includeReasons?: any;
    /** The files that are modules; set with includeReasons. */
    modulePaths?: Set<Path>;
    resolutions?: {
        modules: Map<Path, any>;
        typeRefs: Map<Path, any>;
        automaticTypeDirectiveNames: string[];
        automaticTypeDirectiveResolutions: any;
    };
    classifiableNames?: Set<string>;
    copies?: ReadonlyMap<Path, DuplicatePackageFile>;
    filesByPath?: FileNames;
    builderMeta?: Map<Path, TnbBuilderMeta>;
}

interface FileState {
    /** TypeScript 7's hash of the text. */
    readonly version: string;
    readonly format: ts.ResolutionMode;
}

const fileStatesOf = ({ versions, formats }: { versions: readonly string[]; formats?: readonly number[] | undefined; }): FileState[] =>
    versions.map((version, i) => ({ version, format: (formats?.[i] || undefined) as ts.ResolutionMode }));
const stateInGraph = ({ version, impliedFormat }: TnbBuilderMeta): FileState => ({ version, format: impliedFormat as ts.ResolutionMode });

let _programs = 0;

/**
 * The files of one program of TypeScript 7: their texts, versions and formats. It can be asked for them when the program is
 * gone, and nothing leads from here to the program: a SourceFile holds this, and other programs may have the same object.
 */
export class ProgramTexts {
    private readonly number = ++_programs;
    /** What TypeScript 7 has read for the program. Undefined when only what is known here can be asked for. */
    private table: TsgoSync.SnapshotFiles | undefined;
    private program: WeakRef<TsgoSync.Program> | undefined;
    names: TnbProgramNames | undefined;
    /** By file, and shared with the programs before this one: what is not in movedStates. */
    private states: ReadonlyMap<Path, FileState> = new Map();
    /** TypeScript 7 tells the states of the changed files with each update, and of all files when it is asked once. */
    private movedStates = new Map<Path, FileState>();
    private knowsStates = false;
    /** Texts that were read from TypeScript 7, and that nobody has taken yet. */
    private readonly read = new Map<Path, string>();
    private lastRead = -1;
    private ahead = 1;
    /** The program that this one is an update of, by number, and the files that are not the same in both. */
    private since: { readonly number: number; readonly changed: ReadonlySet<Path>; } | undefined;

    /** held: the host's texts that the program has. */
    constructor(public held: ReadonlyMap<Path, HostText>) {}

    /** The program is there, or there again. */
    open(snapshot: TsgoSync.Snapshot, program: TsgoSync.Program): void {
        void this.table?.dispose();
        this.table = snapshot.files;
        this.program = new WeakRef(program);
    }

    /** These are the files of `earlier` after a change of `changed`. `present`: the states of those of them that are here. */
    follow(earlier: ProgramTexts, changed: ReadonlySet<Path>, present: ReadonlyMap<Path, FileState>): void {
        this.since = { number: earlier.number, changed };
        this.knowsStates = earlier.knowsStates;
        const isLong = earlier.movedStates.size > 100;
        this.states = isLong ? new Map([...earlier.states, ...earlier.movedStates]) : earlier.states;
        this.movedStates = new Map([...isLong ? [] : earlier.movedStates, ...present]);
    }

    /** `earlier`, which this is an update of, was given to nobody: this is one of the program that `earlier` is an update of. */
    skip(earlier: ProgramTexts): void {
        this.since = earlier.since && { number: earlier.since.number, changed: new Set([...earlier.since.changed, ...this.since!.changed]) };
        earlier.forget();
    }

    /**
     * The program is closed. The table does not tell the states. `next`: the program that was made of this one, which goes on with
     * them. `graph`: the files, where a builder has asked for them.
     */
    close(next: ProgramTexts | undefined, graph: ReadonlyMap<Path, TnbBuilderMeta> | undefined): void {
        if (!this.knowsStates) this.readStates(graph);
        this.program = undefined;
        if (next?.knowsStates !== false || next.since?.number !== this.number) return;
        next.states = this.states;
        next.knowsStates = true;
    }

    /** From here on only `files` are asked for, and of those `unread` have a text that nobody has read. */
    keepOnly(files: readonly Path[], unread: readonly Path[]): void {
        const texts = unread.filter(f => !this.held.has(f) && !this.read.has(f));
        if (texts.length) this.takeTexts(texts);
        const states = files.filter(f => !this.movedStates.has(f) && !this.states.has(f));
        if (states.length) this.fetchStates(states)?.forEach((state, i) => this.movedStates.set(states[i], state));
        this.forget();
    }
    private forget(): void {
        void this.table?.dispose();
        this.table = this.program = undefined;
    }

    get tableId(): number | undefined {
        return this.table?.id;
    }

    /** The text that the program has for the file. */
    textOf(path: Path): string | undefined {
        const held = this.held.get(path);
        if (held) return held.text;
        if (!this.read.has(path) && this.table) this.takeTexts(this.filesToRead(path));
        const text = this.read.get(path);
        // Without the table it stays: nobody can ask again.
        if (this.table) this.read.delete(path);
        return text;
    }

    private takeTexts(files: readonly Path[]): void {
        this.table!.getTexts(files).forEach((text, i) => {
            if (text !== undefined) this.read.set(files[i], text);
        });
    }

    /** A search goes through the files of the program in their order, and reads each: they come together, more with every request. */
    private filesToRead(path: Path): readonly Path[] {
        const { paths } = this.names!, index = paths.indexOf(path);
        this.ahead = index > this.lastRead && index <= this.lastRead + 2 * this.ahead ? Math.min(2 * this.ahead, 64) : 1;
        this.lastRead = index + this.ahead - 1;
        return index < 0 ? [path] : paths.slice(index, index + this.ahead).filter(f => !this.held.has(f) && !this.read.has(f));
    }

    /** The hash of the file's text (SourceFile.version). */
    versionOf(path: Path): string | undefined {
        const version = this.knownVersionOf(path);
        if (version !== undefined) return version;
        const text = this.textOf(path);
        return text === undefined ? undefined : tnbGetTextVersion(text);
    }

    /** The same, for somebody who asks for one file only: every project has to answer when an editor opens a file. */
    versionOfOne(path: Path): string | undefined {
        const state = this.movedStates.get(path) ?? this.states.get(path) ?? this.fetchStates([path])?.[0];
        if (!state?.version) return this.versionOf(path);
        this.movedStates.set(path, state);
        return state.version;
    }

    /** Undefined where nobody asks this program for the states of its files, or did before it was closed. */
    knownVersionOf(path: Path): string | undefined {
        return this.stateOf(path)?.version;
    }

    /** Whether TypeScript 7 has told that this program has another text for the file than the one that it is an update of. */
    isChanged(path: Path): boolean {
        return !!this.since?.changed.has(path);
    }

    /** Undefined for a program that is gone, and that nobody has asked before. */
    formatOf(path: Path): { readonly format: ts.ResolutionMode; } | undefined {
        return this.stateOf(path) ?? this.fetchStates([path])?.[0];
    }

    /** Whether the two programs have the same text for a file that both have. It is asked for every file of a new program, and sends no request for one. */
    hasSameText(other: ProgramTexts, path: Path): boolean {
        if (this === other) return true;
        if (this.since?.number === other.number) return !this.since.changed.has(path);
        const version = this.stateOf(path)?.version;
        return version !== undefined && version === other.stateOf(path)?.version;
    }

    private stateOf(path: Path): FileState | undefined {
        const known = () => this.movedStates.get(path) ?? this.states.get(path), state = known();
        if (state || this.knowsStates) return state;
        this.readStates();
        return known();
    }

    /** Of all files. */
    private readStates(graph?: ReadonlyMap<Path, TnbBuilderMeta>): void {
        const { paths } = this.names!;
        const states = graph ? paths.map(path => stateInGraph(graph.get(path)!)) : this.fetchStates();
        if (!states) return;
        this.states = new Map(states.map((state, i) => [paths[i], state]));
        this.movedStates.clear();
        this.knowsStates = true;
    }

    /** The file as TypeScript 7 has parsed it for the program, while the program is there. */
    parsedFileOf(path: Path): unknown {
        return this.program?.deref()?.getSourceFile(path);
    }

    private fetchStates(files?: readonly Path[]): FileState[] | undefined {
        const program = this.program?.deref();
        if (!program) return undefined;
        return fileStatesOf(program.getSourceFileStates(files));
    }
}

/** Files with the names of the modules that they import. */
export type FileImports = ReturnType<TsgoSync.Program["getFileImports"]>;

/** What TypeScript 7 begins with when the program is there, before anybody asks. */
type GoProgramOptions = Pick<TsgoSync.CreateSnapshotParams, "prefetchDiagnostics" | "warmAutoImports">;

/** The project that `tsc -b` built before this one. */
export interface LastProject {
    readonly program: GoProgram;
    /** The solution builder has had its caches since (enableCache). A second `build()` has none, and each builder has its own. */
    readonly isInSameRun: boolean;
}
/**
 * Whether the projects of one run of `tsc -b` have the file as the first of them has read it. Stock keeps it for the run, except for
 * what it writes (changeCompilerHostLikeToUseCache), and no project writes a file that it has read (TS5055). It reads the other files
 * again for each project.
 */
export function isKeptForRun(fileName: string): boolean {
    return ts.isDeclarationFileName(fileName) || ts.fileExtensionIs(fileName, ts.Extension.Json);
}

/** What a host has given for a file, under this name: a version, or what stands for the object. */
export interface HostAnswer {
    readonly fileName: string;
    readonly given: Given | string;
}

/** TypeScript 7 names files by path. */
function changedFilesOf(report: ProjectFileChanges | null | undefined): readonly Path[] {
    const { changedFiles = [], addedFiles = [], deletedFiles = [] } = report ?? {};
    return [...changedFiles, ...addedFiles, ...deletedFiles] as readonly string[] as readonly Path[];
}

/** One program of TypeScript 7, with these options and these texts. An edit makes another one (next). */
export class GoProgram {
    /** Undefined while the program is closed. */
    private snapshot: TsgoSync.Snapshot | undefined;
    private presentProject: TsgoSync.Project | undefined;
    private presentNames: TnbProgramNames | undefined;
    /** Those of the program before, until this one's are known: most edits leave the list as it is. */
    private earlierNames: TnbProgramNames | undefined;
    readonly info: TnbProgramInfo = {};
    /** More than one program of the caller has been made of it. */
    isShared = false;
    /** The files of the last of those. */
    files: WeakRef<TnbProgramFiles> | undefined;
    /** What the host has given for the files (HostRound). */
    given: ReadonlyMap<Path, HostAnswer> = new Map();
    /** The files that are not as in the program that this one is an update of: with another text, new, or gone. */
    changedFiles: readonly Path[] = [];

    private constructor(
        private readonly api: TsgoSync.API,
        readonly request: GoProgramRequest,
        readonly texts: ProgramTexts,
        /** The one that TypeScript 7 was given. */
        private buildInfo: HostBuildInfo | undefined,
        public filesOfReferences: FilesOfReferences,
        /** The last signal that it has taken in (FileSignals). */
        public seen: number,
        snapshot: TsgoSync.Snapshot,
        private readonly id: TsgoSync.ProjectId,
    ) {
        this.open(snapshot);
    }

    /**
     * `last`: the last program of `tsc -b`, which nobody needs any more. The new one takes its place in the snapshot, and TypeScript 7
     * keeps the configs and the files that both have. It can be one of the same project: each snapshot reads the build info anew, and
     * knows nothing of what an earlier one has emitted.
     */
    static create(api: TsgoSync.API, request: GoProgramRequest, { texts = new Map(), buildInfo, filesOfReferences, fileExists, seen }: FileChanges, options?: GoProgramOptions, last?: LastProject): GoProgram {
        const { program, extraFileExtensions = [] } = request;
        const before = last?.program;
        const released = new Map(before ? [...before.texts.held].filter(([path]) => !texts.has(path)).map(([path, { fileName }]) => [path, fileName]) : []);
        const input = { extraFileExtensions, fileSystem: layerOf({ texts, released, buildInfo }, before?.buildInfo), ...options };
        const compared = ({ program, isInSameRun }: LastProject): Pick<TsgoSync.CreateSnapshotParams, "compareDisk" | "compareFiles"> => {
            const { any, changed } = fileSignalsSince(program.seen);
            return any || !isInSameRun ? { compareDisk: true } : { compareFiles: [...ts.arrayFrom(program.filesByPath.values()).filter(f => !isKeptForRun(f)), ...changed.values()] };
        };
        const snapshot = before
            ? before.snapshot!.update({ ...input, reconfigurePrograms: [{ id: before.id as TsgoSync.ReconfigureSnapshotProgramParams["id"], ...program }], ...compared(last!), fileNotifications: notificationsOf(undefined, before.filesOfReferences, filesOfReferences, fileExists) })
            : api.createSnapshot({ ...input, createPrograms: [program] });
        const created = new GoProgram(api, request, new ProgramTexts(texts), buildInfo, filesOfReferences, seen, snapshot, snapshot.getProjects()[0].id);
        created.changedFiles = changedFilesOf(snapshot.changes?.changedProjects?.[created.id]);
        return created;
    }

    /** This program after a change of what it is made of; this one itself when that changes nothing in it. */
    next(request: GoProgramRequest, changes: FileChanges, options?: GoProgramOptions): GoProgram {
        const { texts, edits, released, buildInfo, filesOfReferences, fileExists, changed, created, any, lookups, allLookups, seen } = changes;
        const isSameRequest = request === this.request || sameRequest(request, this.request);
        const base = this.present.snapshot;
        const news: Parameters<TsgoSync.Snapshot["update"]>[0] = {
            reconfigurePrograms: isSameRequest ? undefined : [{ id: this.id as TsgoSync.ReconfigureSnapshotProgramParams["id"], ...request.program }],
            extraFileExtensions: sameJson(request.extraFileExtensions, this.request.extraFileExtensions) ? undefined : request.extraFileExtensions ?? [],
            fileSystem: layerOf(changes, this.buildInfo),
            compareFiles: changed?.length ? changed : undefined,
            compareDisk: any,
            compareLookups: lookups,
            compareAllLookups: allLookups,
            fileNotifications: notificationsOf(created, this.filesOfReferences, filesOfReferences, fileExists),
        };
        // There is none when only the disk's text of an open file has changed.
        const snapshot = ts.some(Object.values(news), Boolean) ? base.update({ ensurePrograms: true, ...news, ...options }) : base;
        rpcTraceEvent("program.update", `texts=${texts?.size ?? 0} edits=${edits?.size ?? 0} ${snapshot === base ? "same" : "new"}`);
        let { held } = this.texts;
        if (texts?.size || released?.size) {
            const map = new Map([...held, ...texts ?? []]);
            released?.forEach((_, path) => map.delete(path));
            held = map;
        }
        const report = snapshot === base ? undefined : snapshot.changes?.changedProjects?.[this.id];
        if (isSameRequest && !report) {
            this.texts.held = held;
            this.buildInfo = buildInfo;
            this.filesOfReferences = filesOfReferences;
            this.seen = seen;
            if (snapshot !== base) {
                this.open(snapshot);
                base.dispose();
            }
            return this;
        }
        const next = new GoProgram(this.api, request, new ProgramTexts(held), buildInfo, filesOfReferences, seen, snapshot, this.id);
        if (report?.keepsStructure) next.keepStructure(this);
        else next.earlierNames = this.presentNames ?? this.earlierNames;
        next.changedFiles = changedFilesOf(report);
        // They are those of the first files.
        const states = report?.states ? fileStatesOf(report.states) : [];
        next.texts.follow(this.texts, new Set(next.changedFiles), new Map(states.map((state, i) => [next.changedFiles[i], state])));
        return next;
    }

    /** next, for a program that nobody has got yet: the result takes its place. */
    replace(request: GoProgramRequest, changes: FileChanges, options?: { prefetchDiagnostics?: boolean; }): GoProgram {
        const next = this.next(request, changes, options);
        if (next === this) return next;
        next.texts.skip(this.texts);
        this.leaveSnapshot();
        return next;
    }

    get isOpen(): boolean {
        return !!this.snapshot;
    }

    /** What each file imports; with an open program before, only of the files that it does not have as they are here (Program.ImportsSince). */
    importsSince(before: GoProgram | undefined): FileImports {
        return before === this ? [] : this.project.program.getFileImports(before?.presentProject!.program);
    }

    /** The version of the text that TypeScript 7 has read from disk; undefined where it has the host's, and for a file that is not in the program. */
    versionFromDisk(path: Path): string | undefined {
        return this.filesByPath.has(path) && !this.texts.held.has(path) ? this.texts.versionOfOne(path) : undefined;
    }

    /** TypeScript 7's project. A closed program is made again. */
    get project(): TsgoSync.Project {
        return this.present.project;
    }

    private get present(): { snapshot: TsgoSync.Snapshot; project: TsgoSync.Project; } {
        if (!this.snapshot) {
            const filesOf = this.texts.tableId;
            if (filesOf === undefined) throw new Error("tsgoChecker: the program has taken in an edit since, and what it was before is gone");
            rpcTraceEvent("program.reopen", this.request.program.options!.configFile!.fileName as string);
            this.open(this.api.createSnapshot({ filesOf, createPrograms: [this.request.program], extraFileExtensions: this.request.extraFileExtensions }));
        }
        return { snapshot: this.snapshot!, project: this.presentProject! };
    }

    private open(snapshot: TsgoSync.Snapshot): void {
        this.snapshot = snapshot;
        // A program that is made again is the only one of its snapshot, and has another id.
        this.presentProject = this.id !== undefined && snapshot.getProject(this.id) || snapshot.getProjects()[0];
        this.texts.open(snapshot, this.presentProject.program);
    }

    private leaveSnapshot(): void {
        this.snapshot!.dispose();
        this.snapshot = this.presentProject = undefined;
    }

    /** Nobody needs the program, or `next` has taken its place. */
    close(next?: GoProgram): void {
        if (!this.snapshot) return;
        this.texts.names = this.names;
        this.texts.close(next?.texts, this.info.builderMeta);
        // The largest of the answers, and nobody builds on this program any more.
        this.info.builderMeta = undefined;
        this.leaveSnapshot();
    }

    /**
     * The one program of the caller that was made of this goes on with the next. Of this one, only files can still be asked
     * for, the ones that are not the same in the next and that somebody may have the object of: `replaced`, and among them
     * `unread`, whose text nobody has read.
     */
    retire(replaced: readonly Path[], unread: readonly Path[]): void {
        if (this.isShared || !this.snapshot) return this.close();
        this.texts.keepOnly(replaced, unread);
        this.leaveSnapshot();
    }

    /** The program has the same files in the same order as the one before, and the same are missing. */
    private keepStructure({ presentNames, earlierNames, info }: GoProgram): void {
        this.presentNames = this.texts.names = presentNames;
        this.earlierNames = earlierNames;
        this.info.missingFilePaths = info.missingFilePaths;
        this.info.copies = info.copies;
        this.info.filesByPath = info.filesByPath;
    }

    get names(): TnbProgramNames {
        return this.presentNames ??= this.texts.names = this.readNames();
    }
    /** Files of packages that are installed twice with the same version, by path: the program has the first copy for each. */
    get copies(): ReadonlyMap<Path, DuplicatePackageFile> {
        return this.info.copies ??= new Map(this.project.program.getDuplicatePackageFiles().map(({ fileName, target, index }): [Path, DuplicatePackageFile] => {
            const name = wireFileNameToHost(fileName);
            return [canonicalSourceFilePath(name), { fileName: name, target: wireFileNameToHost(target), index }];
        }));
    }
    /** The files that the program is made of: a copy with another text, or of another version, is no copy any more. */
    get filesByPath(): FileNames {
        return this.info.filesByPath ??= this.copies.size ? new Map([...this.names.byPath, ...ts.arrayFrom(this.copies, ([path, { fileName }]): [Path, string] => [path, fileName])]) : this.names.byPath;
    }
    private readNames(): TnbProgramNames {
        const names = this.project.program.getSourceFileNames().map(name => internNameString(wireFileNameToHost(name)));
        const earlier = this.earlierNames;
        this.earlierNames = undefined;
        if (earlier && ts.arrayIsEqualTo(earlier.names, names)) return earlier;
        const paths = names.map(canonicalSourceFilePath);
        return { names, paths, byPath: new Map(paths.map((path, i) => [path, names[i]])), sortedNames: [...names].sort(), byRawPath: new Map() };
    }
}

/**
 * Tells of the files that have come, and of those that the configs of the references have more or fewer of than `before`. A file
 * that a config leaves out now, and that the host still has, is not gone: TypeScript 7 compares the config itself.
 */
function notificationsOf(came: readonly string[] = [], before: FilesOfReferences, now: FilesOfReferences, fileExists: FileChanges["fileExists"]): TsgoSync.CreateSnapshotParams["fileNotifications"] {
    const created = [...came], deleted: string[] = [];
    if (now !== before) {
        now.forEach((files, config) => {
            const earlier = before.get(config);
            if (!earlier || ts.arrayIsEqualTo(earlier, files)) return;
            const had = new Set(earlier.map(canonicalSourceFilePath)), has = new Set(files.map(canonicalSourceFilePath));
            created.push(...files.filter(f => !had.has(canonicalSourceFilePath(f))));
            deleted.push(...earlier.filter(f => !has.has(canonicalSourceFilePath(f)) && !fileExists(f)));
        });
    }
    return created.length + deleted.length ? { created, deleted } : undefined;
}

/** What a request says of the files that are not the disk's; undefined when nothing. `given`: the build info of the request before. */
function layerOf({ texts, edits: editsOfTexts, released, buildInfo }: Pick<FileChanges, "texts" | "edits" | "released" | "buildInfo">, given: HostBuildInfo | undefined): TsgoSync.CreateSnapshotParams["fileSystem"] {
    const isGiven = buildInfo?.fileName === given?.fileName && buildInfo?.text === given?.text;
    if (!texts?.size && !released?.size && isGiven) return undefined;
    const files: Record<string, string> = {}, edits: Record<string, TextEdit> = {}, scriptKinds: Record<string, number> = {};
    const releasedPaths = [...released?.values() ?? []], removedPaths: string[] = [];
    if (!isGiven) {
        if (given && given.fileName !== buildInfo?.fileName) releasedPaths.push(given.fileName);
        if (buildInfo?.text !== undefined) files[buildInfo.fileName] = buildInfo.text;
        else if (buildInfo) removedPaths.push(buildInfo.fileName);
    }
    texts?.forEach((text, path) => {
        const edit = editsOfTexts?.get(path);
        if (edit) edits[text.fileName] = edit;
        else files[text.fileName] = text.text;
        scriptKinds[text.fileName] = text.scriptKind;
    });
    return {
        kind: "layer",
        realpathsOfHost: true,
        files,
        edits: editsOfTexts?.size ? edits : undefined,
        scriptKinds: scriptKinds as any,
        releasedPaths: releasedPaths.length ? releasedPaths : undefined,
        removedPaths: removedPaths.length ? removedPaths : undefined,
    };
}

const sameJson = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

function sameRequest(a: GoProgramRequest, b: GoProgramRequest): boolean {
    const { referencedProjects: ours = [], configFile: config, ...options } = a.program.options!;
    const { referencedProjects: theirs = [], configFile: otherConfig, ...otherOptions } = b.program.options!;
    return ts.arrayIsEqualTo(a.program.rootFiles as readonly string[], b.program.rootFiles as readonly string[])
        && sameJson(a.program.compilerOptions, b.program.compilerOptions)
        && sameJson(options, otherOptions)
        && config!.fileName === otherConfig!.fileName && config!.text === otherConfig!.text
        // `tsc -b` parses a config once, and many projects reference it (wireReferenceOptions).
        && ours.length === theirs.length && ours.every((r, i) => r.file === theirs[i].file && r.compilerOptions === theirs[i].compilerOptions)
        && sameJson(a.extraFileExtensions, b.extraFileExtensions);
}

// Every program asks for the same path strings again: one string for each path (issue #11).
const _internedNames = new Map<string, string>();
function internNameString(name: string): string {
    const interned = _internedNames.get(name);
    if (interned === undefined) _internedNames.set(name, name);
    return interned ?? name;
}

declare class WeakRef<T extends object> {
    constructor(target: T);
    deref(): T | undefined;
}

/**
 * What hosts and watchers have said of files, each with a number that counts up. Every program takes in what is new since it
 * was made or since it last asked, so it does not matter which one asks first.
 */
interface FileSignals {
    last: number;
    /** Files that may have changed: a watcher's event, a new text in an editor or a watch host. */
    readonly changed: Map<Path, FileSignal>;
    /**
     * Paths that have come into being, in a directory that a build listed or found missing. TypeScript 7 makes a program anew for
     * one below a directory that it found missing, but for a changed one only when it looked for that very path, and a resolver
     * that found no `node_modules` never looked for the files that `npm install` writes there.
     */
    readonly created: Map<Path, FileSignal>;
    /** The last time that every file may have changed: "Reload projects". */
    everyFile: number;
}
interface FileSignal {
    readonly fileName: string;
    readonly number: number;
}

/** What the copies of the bundle in this process share (tsgoProcessState.ts), beside the bridge itself. */
export interface SessionRecord {
    readonly signals: FileSignals;
    /** By tsconfig: the program that createProgram made last without a language service or a watch. One that names no program before it is an update of that. */
    readonly directPrograms: Map<Path, WeakRef<GoProgram>>;
    /** The project that `tsc -b` built last. It finishes a project before it goes on, so that one is closed when the next is there. */
    build?: { readonly program: GoProgram; readonly files: TnbProgramFiles; readonly run: object | undefined; };
    /**
     * Counts the times that a program went on to another snapshot: a symbol's tables hold symbols of the host's trees, and an
     * edit replaces those. The memos are on the symbols, which the copies share.
     */
    symbolTableEpoch: number;
}

export function sessionRecord(): SessionRecord {
    return tnbBridgeProcessState().session ??= {
        signals: { last: 0, changed: new Map(), created: new Map(), everyFile: 0 },
        directPrograms: new Map(),
        symbolTableEpoch: 0,
    };
}

export function noteFileSignal(kind: "changed" | "created", fileName: string): void {
    const { signals } = sessionRecord();
    signals[kind].set(canonicalSourceFilePath(fileName), { fileName, number: ++signals.last });
}

export function noteEveryFileSignal(): void {
    const { signals } = sessionRecord();
    signals.everyFile = ++signals.last;
}

/** What was said since the signal with this number. */
export interface NewFileSignals {
    readonly changed: FileNames;
    readonly created: FileNames;
    /** Any file may have changed. */
    readonly any: boolean;
    readonly last: number;
    isChanged(path: Path): boolean;
}
export function fileSignalsSince(seen: number): NewFileSignals {
    const { last, changed, created, everyFile } = sessionRecord().signals, any = everyFile > seen;
    const newer = (signals: ReadonlyMap<Path, FileSignal>): FileNames => new Map(last === seen ? undefined : [...signals].filter(([, { number }]) => number > seen).map(([path, { fileName }]) => [path, fileName]));
    return { changed: newer(changed), created: newer(created), any, last, isChanged: path => any || (changed.get(path)?.number ?? 0) > seen };
}
