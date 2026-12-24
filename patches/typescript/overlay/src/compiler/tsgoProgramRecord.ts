// What the adapter knows of the Go session: the texts that it gave to Go and
// the files that Go read from disk (SentTexts), the changes that nobody has told
// Go of yet (FileSignals), and the program of each tsconfig (ProgramRecord).
//
// All of it describes the session, so it has the session's scope: one per
// process, for every copy of the bundle in it (an ESLint or an editor that loads
// `typescript` from two packages). A copy with an account of its own would not
// see what another copy sent, and answer from what Go had before. A memo of what
// Go answered may stay in a copy, as long as it goes by the epoch that is here.

import type * as TsgoSync from "../../../vendor/native-preview/dist/api/sync/api.js";
import { tnbBridgeProcessState } from "./tsgoProcessState.js";

export type OverlayEdit = { start: number; deleteLength: number; insertText: string };

/** A file on disk as Go last read it (SentTexts.diskStamps). */
export interface DiskStamp {
    stamp: string;
    mtimeMs: number;
    /** When Go last read the file, or the text on disk was found to be the one it has. */
    readMs: number;
    /** diskStampMoves when the file got this stamp, or when Go last read the file again. */
    since: number;
    /** The text that Go read, where the stamp may not show the next write and Go may drop it (keepDoubtfulTexts). */
    text?: string;
}

/** The files as Go has them: a host's text, or what it read from disk. */
export interface SentTexts {
    /** By file, the text of a host that Go holds: what was sent last. Always what Go holds, since a text that is
     * forgotten here while Go keeps it open hides every later change of the file on disk. */
    readonly content: Map<string, string>;
    /** By file, how often edits were sent since its whole text (0 after a whole text): Go checks it as baseVersion. */
    readonly edits: Map<string, number>;
    /**
     * The client's open tabs at the last sync. tsgo's open files are additive-only
     * (ref-counted, session.go): a tab closed in the editor whose text tsgo holds
     * stays open there — with that text, and an extra program root — until released
     * via closeFiles, so its exports keep surfacing in auto-import completions
     * (volar ghost "Foo" after the tab closed).
     */
    readonly openTabs: Set<string>;
    /**
     * Disk stamp per file Go serves from disk, as of the last time Go's view of it
     * was (re)established. A direct createProgram (CompilerHost, watch host) may
     * get no change signal a program could consume — stock simply re-reads disk
     * there — so every such program creation re-stamps its files, and a moved
     * stamp (a deleted file's included) is an external-change signal like any
     * other: it enters FileSignals.changed, so the drain still decides
     * overlay vs fileChanges (a host serving unsaved text over a rewritten file
     * must win over disk); files first listed by Go take the same rule in
     * ensureProject's late pass. A language service's programs are not stamped:
     * Go must see what the host's snapshots serve, which moves with the host's own version
     * events (tnbNoteExternalFileChange), not with disk.
     */
    readonly diskStamps: Map<string, DiskStamp>;
    /** Counts the moves of those stamps (DiskStamp.since). */
    diskStampMoves: number;
}

/** What hosts and watchers said since Go was last asked. A sync takes all of it (drainExternalFileChanges). */
export interface FileSignals {
    /**
     * Files with an external-change signal since Go was last asked (issue
     * #49). Every signal source — a moved disk stamp (direct createProgram, see
     * SentTexts.diskStamps), a host read diverging from disk at materialization,
     * tsserver ScriptInfo reloadForOpen/reloadWithFileText/editContent,
     * ProjectService.onSourceFileChanged, a watch program's per-file
     * onSourceFileChange (issue #87: typescript-estree fires it for the linted
     * in-memory buffer) — feeds this set and nothing else;
     * drainExternalFileChanges is the single choke that decides the transport:
     * host text diverging from disk rides the normal overlay push, host text
     * equal to CURRENT disk becomes updateSnapshot fileChanges.changed (Go's
     * SnapshotFS froze the FIRST disk read, so "same as disk" is not "same as Go
     * saw" — the changed entry drops the frozen entry and Go re-reads), and a
     * file gone from disk becomes fileChanges.deleted. A file that Go finds on
     * disk as it read it is no change (diskFileChanges).
     */
    readonly changed: Set<string>;
    /**
     * Paths a watch event reported under a directory Go's program build found
     * missing, for the next updateSnapshot's fileChanges.created. Go's
     * markFilesChanged dirties a project for a created path under one of its
     * missing directories, but for a changed one only when the build probed that
     * very path — and a resolver that found `node_modules` missing never probed
     * the package files `npm install` then writes there.
     */
    readonly created: Set<string>;
    /** By file, the edits of ScriptInfo.editContent since its text was last sent. */
    readonly edits: Map<string, OverlayEdit[]>;
}

export type OpenProjectParam = { fileName: string; compilerOptions: Record<string, any>; projectReferences: TsgoProjectReferenceParam[]; extraFileExtensions?: any[]; importedExtensions?: string[]; rootExtensions?: string[]; typingsLocation?: string; referencedProjects?: ReferencedProjectParam[] };
type TsgoProjectReferenceParam = import("../../../vendor/native-preview/dist/api/proto.generated.js").ProjectReference;
export type ReferencedProjectParam = { file: string; compilerOptions: Record<string, any> };

/** The state-bearing half of every updateSnapshot: what Go holds for a config
 * once a send lands. Every field is idempotent on the Go side (options
 * replace, extras/additional roots are sticky), so re-sending an identical
 * steady half changes nothing. The host's files are the roots here; only a file
 * whose host text is not the disk's is open in Go, with that text
 * (openFilesWithContent): Go searches the project of every open file on every
 * update, and loads the projects it finds. */
export type SteadySyncParams = {
    openProject: OpenProjectParam;
    extraFileExtensions?: any[];
    additionalFiles: string[];
};

/** Program file names: the list, and what it is looked up by. */
export type TnbProgramNames = { epoch: number | undefined; names: string[]; nameSet: Set<string>; canonicalToHost: Map<string, string>; sortedNames: string[] };
export type TnbBuilderMeta = { version: string; affectsGlobalScope: true | undefined; impliedFormat: number | undefined; referencedPaths: readonly string[] | undefined };
/** Builder-graph state. The project it was fetched for is held weakly: a
 * project keeps its checker and program, and nobody may ask for the state again
 * for many generations. */
export type TnbBuilderMetaState = { epoch: number | undefined; proj: WeakRef<TsgoSync.Project>; byPath: Map<string, TnbBuilderMeta>; byHostFile: Map<string, TnbBuilderMeta> };
export type DuplicatePackageFile = { fileName: string; target: string; index: number };
export type TnbProgramInfo = {
    epoch: number | undefined;
    /** Stock shape: Map<toPath(missingFileName), missingFileName>. */
    missingFilePaths?: Map<string, string>;
    /** Wrapper because the fetched value itself can be undefined (tristate). */
    usesUriStyle?: { value: boolean | undefined };
    includeReasons?: any;
    /** The files that are modules; set with includeReasons. */
    modulePaths?: Set<string>;
    resolutions?: {
        modules: Map<string, any>;
        typeRefs: Map<string, any>;
        automaticTypeDirectiveNames: string[];
        automaticTypeDirectiveResolutions: any;
    };
    classifiableNames?: Set<string>;
    /** Files of packages that are installed twice with the same version, by path. */
    duplicatePackageFiles?: Map<string, DuplicatePackageFile>;
};

/** The program that Go has for a tsconfig, and what is known of it. */
export interface ProgramRecord {
    readonly configFilePath: string;
    readonly texts: SentTexts;
    /** Its current project; a new snapshot brings another one. */
    project?: TsgoSync.Project;
    /** Its snapshot, disposed when the next one is there. */
    snapshot?: TsgoSync.Snapshot;
    /** Same epoch, same program, same answers (noteProjectEpochs). Undefined while Go has no program for the config. */
    epoch?: number;
    /** The options that Go had at that epoch. */
    optionsJson?: string;
    /** The parameters of the last send, the project they yielded and the epoch then (see syncSnapshot's skip). */
    lastSync?: { steady: SteadySyncParams; project: TsgoSync.Project; epoch: number | undefined };
    /** Answers of Go for the current project, each with the epoch that it is of. */
    names?: TnbProgramNames;
    info?: TnbProgramInfo;
    builderMeta?: TnbBuilderMetaState;
    /** Per extension that only imports have: a file that the host's resolution took an import to (learnImportedExtensions). */
    importedExtraFiles?: ReadonlyMap<string, string>;
}

/** One solution-build project currently open in the tsgo session. */
export type ActiveBuildProject = {
    record: ProgramRecord;
    /** Files opened (with or without content) in tsgo for this project. */
    openedFiles: Set<string>;
    /** Snapshots created while this project was active — released on close. */
    snapshots: TsgoSync.Snapshot[];
};

export interface SessionRecord {
    readonly texts: SentTexts;
    readonly signals: FileSignals;
    /** By tsconfig, as the session compares paths. */
    readonly programs: Map<string, ProgramRecord>;
    /** The last language-server snapshot: the base of the next request while it is live, so unchanged files keep their decoded AST. */
    snapshot?: TsgoSync.Snapshot;
    /** Each copy of the bundle hears of a new snapshot, whoever asked for it: it drops the files of its own that changed.
     * Undefined: Go had no base to report changes against, and each file may have changed. */
    readonly onSnapshot: ((changes: TsgoSync.Snapshot["changes"]) => void)[];
    lastEpoch: number;
    /** By config: the options the bridge session holds for a referenced project. They are sent once, not with every project that references it. */
    readonly referenceOptions: Map<string, object>;
    /** Latest per-file version, merged on every fetch — read by shared stub version getters. */
    readonly versionByPath: Map<string, string>;
    /** Advances on every write to what a shared stub's version is computed from:
     * a program's epoch (noteProjectEpochs) and the builder meta
     * (ensureBuilderMetaCurrent). Within one value a stub's version cannot move
     * (tnbSharedStubVersion). */
    versionInputs: number;
    /**
     * Bumped when overlay content refresh clears symbol caches: a symbol's tables
     * hold symbols of the host's trees, and an edit replaces those. The memos are
     * on the symbols, which the copies share.
     */
    symbolTableEpoch: number;
    /** Solution-build (tsc -b / vue-tsc -b) active-project tracker. The build
     * orchestrator finishes each project completely before the next program is
     * created, so the previously opened tsgo project can be closed when the
     * next one opens — keeping the tsgo session's open project/file set O(1)
     * instead of O(#projects built so far). */
    build?: ActiveBuildProject;
}

declare class WeakRef<T extends object> {
    constructor(target: T);
    deref(): T | undefined;
}

export function sessionRecord(): SessionRecord {
    return tnbBridgeProcessState().session ??= {
        texts: { content: new Map(), edits: new Map(), openTabs: new Set(), diskStamps: new Map(), diskStampMoves: 0 },
        signals: { changed: new Set(), created: new Set(), edits: new Map() },
        programs: new Map(),
        onSnapshot: [],
        lastEpoch: 0,
        referenceOptions: new Map(),
        versionByPath: new Map(),
        versionInputs: 0,
        symbolTableEpoch: 0,
    };
}

/** `path`: the tsconfig's path as the session compares paths (canonicalSourceFilePath). */
export function programRecordOf(configFilePath: string, path: string): ProgramRecord {
    const { programs, texts } = sessionRecord();
    let record = programs.get(path);
    if (!record) programs.set(path, record = { configFilePath, texts });
    return record;
}

/** Splice recorded edit deltas into a base text (UTF-16 code units — JS strings' native domain). */
export function applyOverlayEdits(base: string, edits: readonly OverlayEdit[]): string {
    let text = base;
    for (const e of edits) {
        text = text.slice(0, e.start) + e.insertText + text.slice(e.start + e.deleteLength);
    }
    return text;
}

/** Go took this text: a whole one, or edits to the one before. */
export function noteTextSent(texts: SentTexts, f: { fileName: string; content: string; edits?: OverlayEdit[] }): void {
    if (f.edits?.length) {
        texts.content.set(f.fileName, applyOverlayEdits(texts.content.get(f.fileName) ?? "", f.edits));
        texts.edits.set(f.fileName, (texts.edits.get(f.fileName) ?? 0) + 1);
    }
    else {
        texts.content.set(f.fileName, f.content);
        texts.edits.set(f.fileName, 0);
    }
}

/** Go closes the file: it reads it from disk from here on. */
export function forgetSentText(texts: SentTexts, fileName: string): void {
    texts.content.delete(fileName);
    texts.edits.delete(fileName);
    sessionRecord().signals.edits.delete(fileName);
}
