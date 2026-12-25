// tsgo checker adapter — backs Program.getTypeChecker() with the typescript-go
// in-process NAPI bridge, while keeping the rest of the tsserver /
// LanguageService / namespace surface intact.
//
// Heavy deps (the NAPI bridge addon, vendored native-preview under vendor/) are require()'d on first use.
//
// The adapter builds a tsgo project from the Program's configFilePath,
// then routes checker queries by (fileName, position) — the same file
// content and offsets as the real TS Program. Text is served overlay-first
// (unsaved buffers, extra-extension virtual files), then host readFile,
// then disk — never a stale disk-only snapshot — so the checker query and
// the stock AST never disagree. Type/Symbol objects come from tsgo and
// get prototype-patched to quack like ts.Type / ts.Symbol so rule code
// that reads .flags / .symbol / calls .getSymbol() / .isUnion() etc.
// keeps working.

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */

import * as ts from "./_namespaces/ts.js";
import * as performance from "./_namespaces/ts.performance.js";
import { bindSourceFile } from "./binder.js";
import { createSourceFile, isExternalModule } from "./parser.js";
import { ObjectFlags, SyntaxKind, TypeFlags, SymbolFlags, SymbolFormatFlags, NodeFlags, ModifierFlags, JSDocParsingMode, ModuleKind, StructureIsReused, EmitHint, EmitFlags, EmitOnly, type CancellationToken, type Diagnostic, type DiagnosticWithLocation, type EmitHost, type Path, type Program, type SourceFile, type WriteFileCallback, type WriteFileCallbackData, ScriptKind, type TypeChecker } from "./types.js";
import { emitFiles, getTsBuildInfoEmitOutputFilePath, createPrinterWithRemoveComments, notImplementedResolver } from "./emitter.js";
import { noTransformers } from "./transformer.js";
import { getObjectFlags, parseValidBigInt, pseudoBigIntToString, usingSingleLineStringWriter, canHaveJSDoc, isAnyImportOrReExport, getExternalModuleName, isAmbientModule, getTextOfIdentifierOrLiteral, hasSyntacticModifier, forEachDynamicImportOrRequireCall, ensureScriptKind } from "./utilities.js";
import { getParseTreeNode, isFunctionLike, isExternalModuleNameRelative } from "./utilitiesPublic.js";
import { isStringLiteral, isModuleDeclaration } from "./factory/nodeTests.js";
import { resolveModuleName } from "./moduleNameResolver.js";
import { getModeForResolutionAtIndex } from "./program.js";
import { createSkeletonSourceFile } from "./tsgoBackedSourceFile.js";
import { createProgramFiles, LibraryFiles, tnbHostBound, tnbSoftBound, type TnbProgramFiles } from "./tsgoFiles.js";
import { toFactoryNode } from "./tsgoNodeBuilder.js";
import { tnbBridgeProcessState, type TnbBridgeProcessState } from "./tsgoProcessState.js";
import { askHostForFile, type Given, givenOf, isTextStillOnDisk, isUnreadOnDisk, readDiskText, readsDisk } from "./tsgoHostReads.js";
import { type FileImports, type FileNames, type FilesOfReferences, fileSignalsSince, GoProgram, type GoProgramRequest, type HostAnswer, type HostBuildInfo, HostText, isKeptForRun, type LastProject, type NewFileSignals, noteEveryFileSignal, noteFileSignal, sessionRecord, type TextEdit, type TnbBuilderMeta, type TnbProgramNames } from "./tsgoSnapshots.js";
import { BridgeClient, profileEnabled, rpcProfile, rpcTraceEnabled, rpcTraceEvent } from "./tsgoTransport.js";
import type * as TsgoSync from "../../../vendor/native-preview/dist/api/sync/api.js";
import type { APIMethodInfo as TsgoApiMethodInfo } from "../../../vendor/native-preview/dist/api/proto.generated.js";
import { getTnbPackageRoot, bundledLibPathToHostPath, isBundledLibPath, isHostLibFile, resolveHostFileName, toHostFileName, toTsgoFileName, wireFileNameToHost } from "./tsgoLibPaths.js";

/**
 * Who a program is made for: a project of tsserver, any other host of a language service, or no language service. Each goes on with
 * programs of its own kind only.
 */
type ProgramKind = "project" | "service" | "watch" | "build" | "direct";
/** tsserver's projects, as each says of itself (tnbRegisterProject). */
const _projects = new WeakSet<object>();
/**
 * @internal tsserver has made this project. What a host has says nothing about who it is: typescript-auto-import-cache, in the language
 * servers of Svelte and Astro, gives a host a `projectService` of its own that has no open files, and a plugin makes a host out of a
 * project.
 */
export function tnbRegisterProject(project: object): void {
    _projects.add(project);
}
/** What a program of the host is in TypeScript 7, and what decides on its files. */
interface TnbProgramContext {
    readonly kind: ProgramKind;
    /** What createProgram's host says it serves: the language service host it was made for, else itself. */
    readonly lsHost: any;
    readonly configFilePath: string;
    readonly options: ts.CompilerOptions;
    readonly projectReferences: readonly ts.ProjectReference[] | undefined;
    /** The projects that this one references, directly or through another one, with options that are not what their configs say (see optionsOfConfigAlone). */
    readonly referencedProjects: ReferencedProject[] | undefined;
    /** The createProgram host's opt-in, read like stock's program.ts. */
    readonly useSourceOfProjectReferenceRedirect: boolean;
    /**
     * As in stock, a builder answers from the build info of an earlier run if its caller has read one, which `tsc -b`, `tsc -p`
     * and the start of `--watch` do. A program without a builder and an editor never do.
     */
    readonly goesOnFromBuildInfo: boolean;
    /** The root files, resolved: every one that the host names. */
    readonly rootFiles: FileNames;
    extensions: ExtraExtensions;
    /** The files of the host that no import finds (see unfoundFilesOf). */
    unfoundFiles: FileNames;
    go: GoProgram;
    /** The files that the program had when it was made. The one of a tsserver project goes on with the edits (__tnbSyncOverlay). */
    createdWith: TnbProgramNames;
    files: TnbProgramFiles;
    /** The language service that made this program has another one now, or none. */
    isReplaced: boolean;
    /** That of the host which watches this program, if one does. */
    lookupWatch?: TnbLookupWatch;
    /** This project's thin program, for the checker's host-SF lookups. */
    thinProgram?: any;
    /** Set by the program's checker: called with the names a peek missed
     * (__tnbPeekHostSourceFile) once a per-file getSourceFile serves that
     * file's host AST, so the checker drops what it memoized without it. */
    onHostSourceFileServed?: (peekedNames: ReadonlySet<string>) => void;
    /** The host serves open files: texts of its own, or tsserver's projectService.
     * A plain language-service host answers getScriptSnapshot for every file,
     * which says nothing about a file being open (getHostBoundSf's .d.ts
     * rule). */
    hostServesOpenFiles: boolean;
}
type ReferencedProject = import("../../../vendor/native-preview/dist/api/proto.generated.js").ReferencedProjectParams;
type LookupEvents = import("../../../vendor/native-preview/dist/api/proto.generated.js").LookupEvents;
type LookupFolder = import("../../../vendor/native-preview/dist/api/proto.generated.js").LookupFolder;
const _programContextByProgram = new WeakMap<object, TnbProgramContext>();

function registerProgramContext(program: object, ctx: TnbProgramContext): TnbProgramContext {
    _programContextByProgram.set(program, ctx);
    return ctx;
}

function getProgramContext(program: object): TnbProgramContext | undefined {
    return _programContextByProgram.get(program);
}

let _bridgeAddon: any;
let _sync: typeof TsgoSync;
let _bridgeFns: any;
/** Vendored @typescript/native-preview at vendor/native-preview/. */
function getNativePreviewDir(): string {
    const path = require("path") as typeof import("path");
    const fs = require("fs") as typeof import("fs");
    const dir = path.join(getTnbPackageRoot(), "vendor", "native-preview");
    const syncApi = path.join(dir, "dist", "api", "sync", "api.js");
    if (!fs.existsSync(syncApi)) {
        throw new Error(
            `tsgoChecker: vendored native-preview not found at ${dir}\n` +
            `  Build it: npm run build:js`,
        );
    }
    return dir;
}

/**
 * Adopt the process-global bridge instances into this bundle's module locals.
 * lib/typescript.js and lib/_tsc.js each carry a copy of this module; whichever
 * copy initializes the bridge first owns the canonical addon/sync/client, and
 * every other copy must adopt ALL of them — a partial copy leaves _bridgeAddon/
 * _sync/_bridgeFns undefined in the second bundle, breaking patchSymbolProto
 * and instanceof checks.
 *
 * The first copy may be of another release (two packages of a repository that
 * lock different versions, loaded by one ESLint or one editor). A second bridge
 * beside it is no way out: Go does not support two of its runtimes in one
 * process (golang/go#65050; on macOS the second one can end the process).
 */
function hydrateBridgeModuleLocals(proc: TnbBridgeProcessState): void {
    const version = bundleVersion();
    if (proc.bridgeAddon.version !== version) {
        throw new Error(
            `tsgoChecker: this process already runs typescript-native-bridge ${proc.bridgeAddon.version || "(unstamped)"}, ` +
                `and ${getTnbPackageRoot()} is ${version}\n` +
                `  One process can run one version. Install the same version in every package that it loads \`typescript\` from.`,
        );
    }
    _bridgeAddon = proc.bridgeAddon;
    _sync = proc.sync!;
    _bridgeFns = proc.bridgeFns;
    if (!proc.client) return;
    _client = proc.client;
    _api = proc.api!;
    _tsgoUseCaseSensitive = proc.useCaseSensitive!;
    _tsgoVersion = proc.version;
    if (proc.debugAnnounced) _tnbDebugAnnounced = true;
}

/** The release this bundle is of. */
function bundleVersion(): string {
    const path = require("path") as typeof import("path");
    return require(path.join(getTnbPackageRoot(), "package.json")).version;
}

function loadBridgeDeps(): void {
    const proc = tnbBridgeProcessState();
    if (proc.bridgeAddon) {
        hydrateBridgeModuleLocals(proc);
        return;
    }
    const path = require("path") as typeof import("path");
    const fs = require("fs") as typeof import("fs");

    const nativePreviewDir = getNativePreviewDir();
    // sync API is CJS-compatible even though the package is "type": "module".
    _sync = require(path.join(nativePreviewDir, "dist", "api", "sync", "api.js"));

    // Bridge resolution order (NAPI addon, bridge.node on every platform):
    // 1. Published platform package @typescript-native-bridge/<platform>-<arch>
    //    (optionalDependency of the main package; npm installs only the matching one).
    // 2. <tnb>/native/bridge.node next to lib/ and vendor/ — dev clone or link: install.
    // 3. <tnb>/typescript-go/bridge/ — in-repo `go build` output during development.
    const libName = "bridge.node";
    const packageRoot = getTnbPackageRoot();
    let resolvedBridge: string | undefined;
    try {
        const platformPkgJson = require.resolve(
            `@typescript-native-bridge/${process.platform}-${process.arch}/package.json`,
        );
        const fromPlatformPkg = path.join(path.dirname(platformPkgJson), "native", libName);
        if (fs.existsSync(fromPlatformPkg)) {
            resolvedBridge = fromPlatformPkg;
        }
    } catch {
        // Platform package not installed (dev clone, or npm skipped a non-matching
        // optional dependency) — fall through to the local paths.
    }
    const libPath = path.join(packageRoot, "native", libName);
    const devBridge = path.join(packageRoot, "typescript-go", "bridge", libName);
    if (!resolvedBridge) {
        resolvedBridge = fs.existsSync(libPath) ? libPath : devBridge;
    }
    if (!fs.existsSync(resolvedBridge)) {
        throw new Error(
            `tsgoChecker: bridge shared library not found (tried platform package ` +
            `@typescript-native-bridge/${process.platform}-${process.arch}, ${libPath}, ${devBridge})\n` +
            `  Unsupported platform, or the optional dependency was not installed. ` +
            `From a source checkout, build it: npm run build:bridge`,
        );
    }
    // The bridge is a NAPI addon (bridge.node) — Node dlopens it directly via
    // require(); no FFI library. napi_shim.c exposes plain JS functions
    // (strings/Buffer/bool/null/int64 in and out; errors are thrown).
    const addon = require(resolvedBridge);
    // A bridge from another release speaks another wire format and fails far
    // from the cause (a stale platform package in a pnpm store paired with a
    // newer bundle surfaced as an ArenaClient.readHandle error).
    const expectedVersion = bundleVersion();
    if (addon.version !== expectedVersion) {
        throw new Error(
            `tsgoChecker: ${resolvedBridge} was built for typescript-native-bridge ${addon.version || "(unstamped)"}, ` +
                `this bundle is ${expectedVersion}\n` +
                `  Reinstall so the platform package matches, or from a source checkout: npm run build:bridge`,
        );
    }
    _bridgeAddon = addon;
    // Hand the bundled lib dir to Go over NAPI — the only channel that
    // reaches Go from every host thread (issue #37: worker_threads never
    // propagate process.env writes to the environ Go reads, so an env-var
    // handoff is structurally dead there). Must run before the first
    // newSession; Go validates the dir and throws on a conflicting repeat.
    // packageRoot comes from this bundle's own realpath'd __dirname, so
    // symlinked layouts (isolated tools copies) hand over the real lib dir.
    _bridgeAddon.setLibPath(path.join(packageRoot, "lib"));
    _bridgeFns = {
        BridgeNewSession: _bridgeAddon.newSession,
        BridgeCall: _bridgeAddon.call,
        BridgeCallBinary: _bridgeAddon.callBinary,
        BridgeSetArena: _bridgeAddon.setArena,
        BridgeCallArena: _bridgeAddon.callArena,
        BridgeDisposeSession: _bridgeAddon.disposeSession,
    };
    proc.bridgeAddon = _bridgeAddon;
    proc.sync = _sync;
    proc.bridgeFns = _bridgeFns;
    rpcTraceEvent("BRIDGE_LOAD", `pid=${process.pid} lib=${resolvedBridge}`);
}

/**
 * True only for symbols materialized from tsgo RPC (native-preview Symbol).
 * Stock TS SymbolObject also receives a numeric `.id` from getSymbolId during
 * checker queries (e.g. completion symbol aggregation over globals like
 * defineProps); those ids are NOT tsgo snapshot-registry handles and must not
 * be sent over the bridge.
 */
function isTsgoBridgeSymbol(symbol: any): boolean {
    return !!_sync && symbol instanceof _sync.Symbol;
}

// Module-level session pool — one NAPI bridge client + tsgo API per process,
// shared across all Programs. Projects are cached per tsconfig path.
let _client: BridgeClient;
let _api: TsgoSync.API;

// The adapter's reaches past the client's types, each in one place:
/** The client's per-project object registry: the adapter wraps its prototype
 * (patchRegistryWireShapes), batch-materializes through it and keys
 * per-snapshot host state on it. Client-private state, not API.
 * It is also where the adapter fetches what the client's Checker answers by
 * asking the object (getSignaturesOfType → type.getCallSignatures(),
 * getPropertiesOfType, getBaseTypes, getNonNullableType,
 * getReturnTypeOfSignature, getDefaultFromTypeParameter): patchTypeProto and
 * patchSignatureProto replace those object methods with calls into this
 * adapter, so going through the client's Checker would come back here
 * without end. */
function objectRegistryOf(checker: TsgoSync.Checker): any {
    return (checker as any).objectRegistry;
}
/** Stock IndexInfo (toStockIndexInfo) → the client NodeHandle of its declaration. */
const stockIndexInfoDeclarationHandles = new WeakMap<object, NonNullable<TsgoSync.IndexInfo["declaration"]>>();
/** A tsgo project carrying its generation's checker facade for the prototype
 * hooks (checkerForBridgeObject). It rides on the project object because both
 * bundle copies share that object, not this module's state. */
type TnbFacadeProject = TsgoSync.Project & { __tnbTypeChecker?: any };
/** What the adapter knows of the Go session, one account for every copy of the bundle in the process. */
const _session = sessionRecord();

declare class WeakRef<T extends object> {
    constructor(target: T);
    deref(): T | undefined;
}

/**
 * @internal A project of `tsc -b` that is not watched and keeps no files in its build info
 * (no `incremental` or `composite`): no later program is compared with this one,
 * so nothing reads which file references which.
 */
export function isBuiltOnce(options: ts.CompilerOptions): boolean {
    return !!options.tscBuild && !options.watch && !options.incremental && !options.composite;
}

/** The file graph of the program for a builder. */
function builderMetaOf({ info, project }: GoProgram, fromBuildInfo: boolean): Map<Path, TnbBuilderMeta> {
    if (info.builderMeta) return info.builderMeta;
    const { paths, files } = project.program.getBuilderFileGraph({ fromBuildInfo });
    const referenced = paths.map(path => canonicalSourceFilePath(wireFileNameToHost(path)));
    return info.builderMeta = new Map(files.map(e => [canonicalSourceFilePath(wireFileNameToHost(e.fileName)), {
        version: e.version,
        affectsGlobalScope: e.affectsGlobalScope ? true : undefined,
        impliedFormat: e.impliedNodeFormat || undefined,
        referencedPaths: e.refs?.map(index => referenced[index]),
    }]));
}

// ── Effective-options wire serialization ─────────────────────────────
// Every program is made with the host's effective compiler options (stock's
// merged CLI + tsconfig + extends parse).
//
// tsgo numbers two compiler-option enums differently from the fork (the
// remaining option enums — JsxEmit (renumbered to stock's in TypeScript 7.1),
// ModuleKind, ModuleResolutionKind, ScriptTarget — are identical and pass
// through). Guarded by tools/check-enum-remap.mjs, which diffs both enum
// sources and fails when these tables go stale:
//   newLine (NewLineKind):               fork CRLF=0/LF=1 (no None)  → tsgo None=0/CRLF=1/LF=2
//   moduleDetection (ModuleDetectionKind): fork Legacy=1/Auto=2      ↔ tsgo Auto=1/Legacy=2
const _wireOptionEnumRemap: Record<string, Record<number, number>> = {
    newLine: { 0: 1, 1: 2 },
    moduleDetection: { 1: 2, 2: 1 },
};

/** Effective options → Go core.CompilerOptions JSON. Only explicitly-set
 * fields cross (undefined dropped): tsgo applies strict-family implications
 * and defaults at use time exactly like its own tsconfig parse. Every path is
 * absolute there. A tool that writes options itself may give a relative one,
 * which is relative to the host's current directory, as in stock, whatever
 * directory the config is in; so is `paths` without a base. */
function toWireCompilerOptions(options: any, host: any): Record<string, any> {
    const toAbsolutePath = (path: string) => resolveHostFileName(path, host);
    const absolute = ts.convertToOptionsWithAbsolutePaths(options, toAbsolutePath) as any;
    if (options.paths) absolute.pathsBasePath = toAbsolutePath(options.pathsBasePath || ".");
    const out: Record<string, any> = {};
    for (const key of Object.keys(absolute)) {
        // configFile is a SourceFile (circular); tscBuild is the fork's marker.
        if (key === "configFile" || key === "tscBuild") continue;
        const value = absolute[key];
        if (value === undefined) continue;
        const remap = _wireOptionEnumRemap[key];
        out[key] = remap !== undefined ? (remap[value] ?? value) : value;
    }
    return out;
}

/** The same object for the same options: `tsc -b` parses a config once, and many projects reference it. */
const _wireReferenceOptions = new WeakMap<object, Record<string, any>>();
function wireReferenceOptions(options: ts.CompilerOptions, host: any): Record<string, any> {
    let wire = _wireReferenceOptions.get(options);
    if (!wire) _wireReferenceOptions.set(options, wire = toWireCompilerOptions(options, host));
    return wire;
}

/**
 * What TypeScript 7 makes the program of, beside the texts of its files. TypeScript 7 itself reads the source of a referenced
 * project where stock does so only for a host that opts in (tsserver's Project): tsc, createProgram and a plain language
 * service host read the declarations that the referenced project emitted.
 */
function requestOf({ lsHost: host, configFilePath, options, projectReferences, referencedProjects, useSourceOfProjectReferenceRedirect, rootFiles, extensions, unfoundFiles }: TnbProgramContext): GoProgramRequest {
    const compilerOptions = toWireCompilerOptions(options, host);
    if (!useSourceOfProjectReferenceRedirect) compilerOptions.disableSourceOfProjectReferenceRedirect = true;
    return {
        program: {
            rootFiles: [...rootFiles.values()].filter(n => !isBundledLibPath(n)),
            compilerOptions,
            options: {
                // Errors about options and the reasons of the root files name places in it.
                configFile: { fileName: configFilePath, text: options.configFile?.text ?? readDiskText(configFilePath) ?? "{}" },
                projectReferences: projectReferences?.map(({ path, originalPath, circular }) => ({ path: resolveHostFileName(path, host), originalPath, circular })) ?? [],
                referencedProjects,
                importedExtensions: extensions.imported,
                rootExtensions: extensions.root,
                unfoundFiles: unfoundFiles.size ? [...unfoundFiles.values()].sort(ts.compareStringsCaseSensitive) : undefined,
                // Only a project of tsserver that acquires types has one.
                typingsLocation: host?.getGlobalTypingsCacheLocation?.(),
            },
        },
        extraFileExtensions: extensions.files,
        importedFiles: extensions.importedFiles,
    };
}

/** The files that stand for the other copies of a package's file (getDuplicatePackageFile). */
const _copiesOfFile = new WeakMap<object, Map<Path, any>>();

/** Files by path. Of two names for one, the first counts. */
function filesByPath(fileNames: Iterable<string>, files = new Map<Path, string>()): Map<Path, string> {
    for (const fileName of fileNames) {
        const path = canonicalSourceFilePath(fileName);
        if (!files.has(path)) files.set(path, fileName);
    }
    return files;
}

/**
 * Initialize the shared bridge session once per process. The session's case
 * rule is the host's — stock sys.ts's probe of the bundle's own __filename —
 * handed to Go at creation (Go's own probe reads the node executable, which
 * can sit on a differently-cased volume: issue #84). _tsgoUseCaseSensitive is
 * read back from bridge initialize(), because tsgo keys fileInfos with the
 * rule it holds. Must run before any SourceFile path is canonicalized.
 */
function ensureBridgeSession(): void {
    const proc = tnbBridgeProcessState();
    if (proc.client) {
        hydrateBridgeModuleLocals(proc);
        return;
    }
    loadBridgeDeps();
    const cwd = process.cwd();
    _client = new BridgeClient(cwd, ts.sys.useCaseSensitiveFileNames, _bridgeFns, _sync.unpackSourceFileDescriptor);
    const init = _client.apiRequest("initialize", null) || {};
    if (!_tnbDebugAnnounced) {
        _tnbDebugAnnounced = true;
        proc.debugAnnounced = true;
        const tty = (require("tty") as typeof import("tty")).isatty(2);
        const c = tty ? "\u001b[2m" : "";
        const off = tty ? "\u001b[0m" : "";
        const text = "\u258e TNB ACTIVE \u2014 \`typescript\` is the tsgo-backed fork";
        writeToStderr(`${c}${text}${off}\n`);
    }
    // initialize answers the session's case rule (tspath.CaseSensitivity:
    // 1 = sensitive), the one tsgo keys fileInfos with.
    const useCaseSensitive = init.caseSensitivity === 1;
    _tsgoUseCaseSensitive = useCaseSensitive;
    _tsgoVersion = typeof init.version === "string" && init.version ? init.version : undefined;
    // The client's own API over the bridge client: snapshots, projects and
    // their registries, and the source-file cache that shares a decoded file
    // across snapshots by its exact AST (descriptor), are upstream's.
    _api = new _sync.API({ client: _client });
    proc.client = _client;
    proc.api = _api;
    proc.libraries = new LibraryFiles(_api, requireClientModule("api", "node", "node.js").RemoteSourceFile);
    proc.useCaseSensitive = _tsgoUseCaseSensitive;
    proc.version = _tsgoVersion;
}

let _tracedBuildProjects = 0;
/** @internal `tsc --generateTrace`: the types and the checks are in Go, so Go writes the trace, in TypeScript 7's form. */
export function startTsgoTracing(isBuildMode: boolean, traceDir: string, configFilePath: string | undefined): void {
    ensureBridgeSession();
    _api.startTracing(
        ts.getNormalizedAbsolutePath(traceDir, ts.sys.getCurrentDirectory()),
        isBuildMode ? `.${process.pid}-${++_tracedBuildProjects}` : "",
        configFilePath,
    );
}
/** @internal */
export function stopTsgoTracing(): void {
    _api.stopTracing();
}

// One-shot banner, printed the first time the tsgo bridge is engaged, so users
// can always tell their tooling is running on the fork. No banner means stock
// `typescript` is in use (the override didn't take effect).
let _tnbDebugAnnounced = false;
/** See collectExtraFileExtensions. */
interface ExtraExtensions {
    readonly files: any[] | undefined;
    readonly imported: string[];
    readonly root: string[];
    /** See GoProgramRequest and learnImportedExtensions. */
    readonly importedFiles: ReadonlyMap<string, string>;
}
/** How many queries of a checker are running: no program goes on to an edit inside of one. */
let _checkerQueryDepth = 0;
/** @internal A file may have another text than before: the event of a watcher, or a text of the host's own (typescript-estree fires one for the text that it lints). */
export function tnbNoteExternalFileChange(fileName: string): void {
    noteFileSignal("changed", resolveHostFileName(fileName));
}
/**
 * @internal A file or directory that a config includes, or that a build looked for, came or went. One that came is `created` as well as
 * `changed`: Go lists a config's files again for the first only, and makes a project anew that looked for this very path for the
 * second only.
 */
export function tnbNoteFileCameOrWent(fileOrDirectory: string): void {
    tnbNoteExternalFileChange(fileOrDirectory);
    if (nodeFs().existsSync(fileOrDirectory)) noteFileSignal("created", resolveHostFileName(fileOrDirectory));
}
/** @internal What a watcher of one file tells. */
export function tnbNoteFileEvent(fileName: string, eventKind: ts.FileWatcherEventKind): void {
    (eventKind === ts.FileWatcherEventKind.Changed ? tnbNoteExternalFileChange : tnbNoteFileCameOrWent)(fileName);
}
/** @internal "Reload projects": every program compares all that it has read with the disk, for a file that changed without an event. */
export function tnbNoteEveryFileMayHaveChanged(): void {
    noteEveryFileSignal();
}

/** What a host gives the lookup watch of its thin programs (createTnbLookupWatch). @internal */
export interface TnbLookupWatchHost {
    /** The resolution cache's rootDirForResolution: stock watches the lookups under it from the root down. */
    rootDirForResolution: string;
    getCurrentDirectory(): string;
    toPath(fileName: string): Path;
    realpath?(path: string): string;
    preferNonRecursiveWatch: boolean | undefined;
    watchDirectoryOfFailedLookupLocation(directory: string, cb: ts.DirectoryWatcherCallback, flags: ts.WatchDirectoryFlags): ts.FileWatcher;
    watchAffectingFileLocation(fileName: string, cb: ts.FileWatcherCallback): ts.FileWatcher;
    /** Whether the host has a watcher of its own for a program file that is on disk. */
    watchesProgramFile(path: Path): boolean;
    /** There may be something for takeEvents: the host calls it in a pause, and before it uses the program. */
    scheduleInvalidateResolutionsOfFailedLookupLocations(): void;
    /** The program was made with something else than what the disk has there now. */
    onLookupChange(fileOrDirectory: string, fileOrDirectoryPath: Path): void;
    /** The program is out of date, and who uses it has not asked. */
    onInvalidatedResolution(): void;
    /** The watchers have told of something, whether the program has to do with it or not. */
    onEvents?(): void;
}

/** A host's lookup watch (createTnbLookupWatch). @internal */
export interface TnbLookupWatch {
    /**
     * Re-read what the program was built from and move the watchers to it. `watchedBefore`: the files that already had
     * a watcher when the program was made. It has told of every change since, so they are not compared: 50 projects can share
     * the same 1,500 files.
     */
    update(program: ts.Program, watchedBefore?: ReadonlySet<Path>): void;
    /** Whether there may be something for takeEvents. */
    hasEvents(): boolean;
    /** Has Go judge what the watchers have told. True if the program is out of date by it. */
    takeEvents(): boolean;
    /** Makes a request that uses the auto-imports: Go may read other places for it, or have read them since the last update. */
    withAutoImports<T>(request: () => T): T;
    close(): void;
}

/** What Go looked for, and under which names it knows a file of a linked package: below the link. */
function createLookupNames(host: Pick<TnbLookupWatchHost, "toPath" | "realpath">, folders: readonly LookupFolder[] = [], linkTargets = new Map<Path, string | undefined>()) {
    /** What was looked for and not found. */
    const getMissingPaths = ts.memoize(() => {
        const paths = new Set<Path>();
        for (const { directory, missingFiles = [], missingDirectories = [] } of folders) {
            for (const n of [...missingFiles, ...missingDirectories]) paths.add(host.toPath(ts.combinePaths(wireFileNameToHost(directory), n)));
        }
        return paths;
    });
    /** The packages that something was read or looked for in, by where their links lead, and by the directories above that. */
    const getLinks = ts.memoize(() => {
        const links = { at: new Map<Path, string[]>(), below: new Map<Path, string[]>() };
        const packages = new Map<Path, string>();
        for (const { directory: wireDirectory, missingDirectories = [] } of folders) {
            const directory = wireFileNameToHost(wireDirectory);
            for (const name of [directory, ...missingDirectories.map(n => ts.combinePaths(directory, n))]) {
                const link = ts.parseNodeModuleFromPath(name, /*isFolder*/ true);
                if (link !== undefined) packages.set(host.toPath(link), link);
            }
        }
        for (const link of packages.values()) {
            const target = getLinkTarget(link);
            if (target === undefined) continue;
            const path = host.toPath(target);
            ts.getOrUpdate(links.at, path, () => []).push(link);
            for (let above = path;; above = ts.getDirectoryPath(above)) {
                ts.getOrUpdate(links.below, above, () => []).push(link);
                if (ts.getDirectoryPath(above) === above) break;
            }
        }
        return links;
    });
    /** Where the directory of a package leads if it is a link, also if nothing is there now. */
    const getLinkTarget = (link: string): string | undefined => {
        const path = host.toPath(link);
        if (!linkTargets.has(path)) linkTargets.set(path, readLinkTarget(link));
        return linkTargets.get(path);
    };
    const readLinkTarget = (link: string): string | undefined => {
        if (!nodeFs().lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) return undefined;
        const target = ts.getNormalizedAbsolutePath(nodeFs().readlinkSync(link), ts.getDirectoryPath(link)), directory = ts.getDirectoryPath(target);
        return ts.combinePaths(host.realpath?.(directory) ?? directory, ts.getBaseFileName(target));
    };
    const getNamesByLinks = (name: string): string[] => {
        const names: string[] = [];
        for (let above = name;; above = ts.getDirectoryPath(above)) {
            getLinks().at.get(host.toPath(above))?.forEach(link => names.push(link + name.slice(above.length)));
            if (ts.getDirectoryPath(above) === above) return names;
        }
    };
    /** Whether something was not found for want of this file, by any of its names. */
    const isMissed = (fileName: string): boolean =>
        [fileName, ...getNamesByLinks(fileName)].some(name => {
            for (let above = host.toPath(name);; above = ts.getDirectoryPath(above)) {
                if (getMissingPaths().has(above)) return true;
                if (ts.getDirectoryPath(above) === above) return false;
            }
        });
    return { getLinks, getLinkTarget, getNamesByLinks, isMissed };
}

/**
 * Which of the files the program was made without because they are not there: `tsc -b --watch` waits for these.
 *
 * @internal
 */
export function tnbGetMissedFiles(program: ts.Program, fileNames: readonly string[]): readonly string[] {
    const { lsHost: host, go } = getProgramContext(program)!;
    const folders = go.project.program.getLookupLocations().locations?.folders ?? [];
    const toPath = (fileName: string) => canonicalSourceFilePath(resolveHostFileName(fileName, host));
    const { isMissed } = createLookupNames({ toPath, realpath: path => host.realpath?.(path) ?? path }, folders);
    // All names in a type root of `"types": ["*"]` are looked up at once, and then each package that is there.
    const roots = new Set<Path>(), packages = new Set<Path>();
    for (const { directory, listed } of folders) (listed ? roots : packages).add(toPath(wireFileNameToHost(directory)));
    const isNotListed = (path: Path) => ts.forEachAncestorDirectory(path, directory => roots.has(ts.getDirectoryPath(directory)) && !packages.has(directory) || undefined);
    return fileNames.filter(fileName => isMissed(fileName) || isNotListed(toPath(fileName)));
}

/**
 * Watchers on what Go read or looked for, where the host has none: Go reads
 * these paths itself, so the host has no file or resolution to watch them for.
 * It names them (getLookupLocations): what the build of the program looked up,
 * and what the auto-imports were made from. The configs have the host's own
 * watchers, which tell Go too (tnbNoteFileEvent).
 *
 * The watchers only collect names. Go says what they mean, by what it has read
 * (getChangedLookups), once for all of them: in a pause, and before the host
 * uses the program. Most are of files that nobody has read.
 *
 * Files that are on disk get a file watcher, as in stock: a package.json,
 * and the program files that watchesProgramFile leaves (tsserver: a
 * file outside of the config's own, `../shared/x.ts` of a monorepo). A
 * directory watcher does not do for them: it tells of files that come and go,
 * not of a rewritten one. Except for that of a `node_modules`, which tells of
 * every change: the files of packages share one, on the outermost
 * `node_modules`, as in stock (watchClosedScriptInfoInNodeModules).
 *
 * Lookups that failed — a looked-up path not on disk, a directory the build
 * found missing — get directory watchers, and so does a directory whose names
 * the build took (a type root of `"types": ["*"]`). Stock's
 * resolution cache watches each resolution's failed lookups; resolution runs
 * in Go, so a thin program gives its host none, and a missing import created
 * later, or a package installed during watch, never reached Go (TS2307
 * stayed). The directories are chosen by stock's own rule
 * (getDirectoryToWatchFailedLookupLocation; a symlinked package watched where
 * it is linked, as setDirectoryWatcher does), config wildcard directories
 * included as in stock: a package written into a node_modules the wildcard
 * watch covers lands before that watch has a watcher in the new directory.
 *
 * That rule has no directory for a lookup next to the root of the disk. What
 * the program had and still looks for keeps the watcher that it had, like
 * stock's ScriptInfo of a deleted file. These are at most the files that the
 * program lost at names that it looks for now: once an import is gone or finds
 * another file, the watcher goes.
 *
 * @internal
 */
export function createTnbLookupWatch(host: TnbLookupWatchHost): TnbLookupWatch {
    const rootDir = ts.getRootDirectoryOfResolutionCache(host.rootDirForResolution, host.getCurrentDirectory);
    const rootPath = host.toPath(rootDir);
    const rootPathComponents = ts.getPathComponents(rootPath);
    const isRootWatchable = ts.canWatchDirectoryOrFile(rootPathComponents);
    type WatchedDirectories = Map<string, { dir: string; nonRecursive: boolean | undefined; }>;
    const watchers = new Map<string, ts.FileWatcher>();
    let lookupDirectories: WatchedDirectories = new Map();
    let packageDirectories: WatchedDirectories = new Map();
    /** The `node_modules` that a lookup failed in, and that stock's rule does not watch for it: two folders below the root of the disk. */
    let unwatchedLookups = new Set<string>();
    const fileWatchers = new Map<Path, ts.FileWatcher>();
    /** Program files that the host does not watch, those of packages apart. */
    let programFiles = new Map<Path, string>();
    /** Files that the program had and still looks for. */
    const lostFiles = new Map<Path, string>();
    /** The files that Go read apart from the program: package.json files, and what the auto-imports were made from. */
    let otherFiles = new Map<Path, string>();
    /** GoProgram.filesByPath of the program. */
    let files: FileNames = new Map();
    let watched: TnbProgramContext | undefined;
    // What the watchers were last computed from. Go answers the key of the
    // locations, which an edit usually leaves as it was, and an answer under
    // the key the watchers were computed from carries nothing.
    let locations: ReturnType<TsgoSync.Program["getLookupLocations"]>["locations"];
    /** There may be other locations: the auto-imports were made for a request, or are being made in the background. */
    let isBehind = false;
    /** What the watchers have told, by directory: the last component of each path, with that of the name. */
    let events = new Map<Path, { readonly directory: string; readonly names: Map<string, string>; }>();
    /** Nobody tells of what was written after Go had read or looked for something and before a watcher was there: files of the program, and whether there are other places. */
    let unwatchedFiles: string[] = [];
    let hasNewPlaces = false;
    /** See getLinkTarget. An event for the link takes it away. */
    const linkTargets = new Map<Path, string | undefined>();
    /** Those of the last build and the auto-imports. */
    let lookups = createLookupNames(host, /*folders*/ undefined, linkTargets);

    const addEvent = (fileOrDirectory: string) => {
        const path = canonicalSourceFilePath(fileOrDirectory);
        ts.getOrUpdate(events, ts.getDirectoryPath(path), () => ({ directory: ts.getDirectoryPath(fileOrDirectory), names: new Map() })).names.set(ts.getBaseFileName(path), ts.getBaseFileName(fileOrDirectory));
    };
    const onEvent = (fileOrDirectory: string) => {
        addEvent(fileOrDirectory);
        host.scheduleInvalidateResolutionsOfFailedLookupLocations();
    };
    const hasEvents = () => !!events.size || !!unwatchedFiles.length || hasNewPlaces;
    const takeEvents = () => {
        if (isBehind) follow();
        if (!watched || !hasEvents()) return false;
        host.onEvents?.();
        const told = events, unwatched = unwatchedFiles, isEverywhere = hasNewPlaces, { program } = watched.go.project;
        addNamesByLinks();
        events = new Map();
        unwatchedFiles = [];
        hasNewPlaces = false;
        // A directory stands for what is in it: an install tells of every file of every package.
        const isTold = ts.memoizeOne((directory: Path): boolean => {
            const parent = ts.getDirectoryPath(directory);
            return parent !== directory && (!!told.get(parent)?.names.has(ts.getBaseFileName(directory)) || isTold(parent));
        });
        linkTargets.forEach((_target, link) => {
            if (!isTold(link)) return;
            linkTargets.delete(link);
            lookups = createLookupNames(host, locations?.folders, linkTargets);
        });
        const named: LookupEvents[] = [];
        told.forEach(({ directory, names }, path) => {
            if (!isTold(path)) named.push({ directory: toTsgoFileName(directory), names: [...names.values()] });
        });
        const answers = [program.getChangedLookups(named, unwatched)];
        if (isEverywhere) answers.push(program.getChangedLookups(/*events*/ undefined));
        let isOutOfDate = false;
        for (const { changed, created } of answers) {
            for (const [kind, names] of [["changed", changed], ["created", created]] as const) {
                for (const name of names.map(wireFileNameToHost)) {
                    noteFileSignal(kind, resolveHostFileName(name));
                    host.onLookupChange(name, host.toPath(name));
                    isOutOfDate = true;
                }
            }
        }
        return isOutOfDate;
    };

    /** Go knows a file of a linked package by the name that it was looked for: below the link. A watcher tells of it by its own name. */
    const addNamesByLinks = () => {
        if (!events.size) return;
        const { getNamesByLinks } = lookups, { at, below } = lookups.getLinks();
        if (!at.size) return;
        for (const [path, { directory, names }] of [...events]) {
            for (const name of getNamesByLinks(directory)) names.forEach(n => addEvent(ts.combinePaths(name, n)));
            names.forEach((_, n) => below.get(ts.combinePaths(path, n) as Path)?.forEach(addEvent));
        }
    };
    const moveDirectoryWatchers = () => {
        watchers.forEach((watcher, key) => {
            // Without its last package a `node_modules` is still where they come back to.
            if (lookupDirectories.has(key) || packageDirectories.has(key) || unwatchedLookups.has(key)) return;
            watcher.close();
            watchers.delete(key);
        });
        for (const wanted of [lookupDirectories, packageDirectories]) {
            wanted.forEach(({ dir, nonRecursive }, key) => {
                if (!watchers.has(key)) watchers.set(key, host.watchDirectoryOfFailedLookupLocation(dir, onEvent, nonRecursive ? ts.WatchDirectoryFlags.None : ts.WatchDirectoryFlags.Recursive));
            });
        }
    };
    const moveFileWatchers = () => {
        lostFiles.forEach((fileName, path) => {
            if (files.has(path) || !lookups.isMissed(fileName)) lostFiles.delete(path);
        });
        const all = [programFiles, otherFiles, lostFiles];
        fileWatchers.forEach((watcher, path) => {
            if (all.some(wanted => wanted.has(path))) return;
            watcher.close();
            fileWatchers.delete(path);
        });
        for (const wanted of all) {
            wanted.forEach((fileName, path) => {
                if (fileWatchers.has(path) || wanted === otherFiles && files.has(path) && host.watchesProgramFile(path)) return;
                fileWatchers.set(path, host.watchAffectingFileLocation(fileName, () => onEvent(fileName)));
                if (wanted === otherFiles) unwatchedFiles.push(fileName);
            });
        }
    };
    const follow = (watchedBefore?: ReadonlySet<Path>) => {
        if (!watched) return;
        const { project, filesByPath: present } = watched.go, before = files;
        const hasOtherFiles = before !== present;
        if (hasOtherFiles) {
            files = present;
            present.forEach((name, path) => !before.has(path) && !isBundledLibPath(name) && !watchedBefore?.has(path) && unwatchedFiles.push(name));
            before.forEach((name, path) => !present.has(path) && lostFiles.set(path, name));
            programFiles = new Map();
        }
        const { locations: now, isPreparing } = project.program.getLookupLocations(locations?.key);
        isBehind = isPreparing;
        if (isBehind) host.scheduleInvalidateResolutionsOfFailedLookupLocations();
        if (now) {
            locations = now;
            hasNewPlaces = true;
            lookups = createLookupNames(host, now.folders, linkTargets);
            otherFiles = new Map();
            lookupDirectories = new Map();
            unwatchedLookups = new Set();
            const symlinked = new Map<Path, boolean>();
            // Go answers the names the build looked up (not its folded paths):
            // stock's rule names the watched directory from the name.
            const watchFailedLookup = (name: string) => {
                const path = host.toPath(name);
                const toWatch = ts.getDirectoryToWatchFailedLookupLocation(name, path, rootDir, rootPath, rootPathComponents, isRootWatchable, host.getCurrentDirectory, host.preferNonRecursiveWatch);
                if (!toWatch) {
                    const end = `${path}/`.indexOf("/node_modules/");
                    if (end !== -1) unwatchedLookups.add(path.slice(0, end) + "/node_modules/**");
                    return;
                }
                let { dir, dirPath } = toWatch;
                const { nonRecursive, packageDir, packageDirPath } = toWatch;
                if (packageDir && packageDirPath && host.realpath) {
                    let isSymlink = symlinked.get(packageDirPath);
                    if (isSymlink === undefined) {
                        const real = host.realpath(packageDir);
                        symlinked.set(packageDirPath, isSymlink = real !== packageDir && host.toPath(real) !== packageDirPath);
                    }
                    if (isSymlink) {
                        dir = packageDir;
                        dirPath = packageDirPath;
                    }
                }
                lookupDirectories.set(nonRecursive ? dirPath : dirPath + "/**", { dir, nonRecursive });
            };
            for (const { directory: wireDirectory, listed, readFiles = [], missingFiles = [], missingDirectories = [] } of now.folders) {
                const directory = wireFileNameToHost(wireDirectory);
                if (listed) lookupDirectories.set(host.toPath(directory), { dir: directory, nonRecursive: true });
                for (const n of readFiles) {
                    const name = ts.combinePaths(directory, n), link = ts.parseNodeModuleFromPath(name), target = link && lookups.getLinkTarget(link);
                    otherFiles.set(host.toPath(name), name);
                    // As in stock, where it is too. In a `node_modules` the watcher of the packages hears of it.
                    if (target && !ts.pathContainsNodeModules(target)) otherFiles.set(host.toPath(target + name.slice(link.length)), target + name.slice(link.length));
                }
                for (const n of missingFiles) watchFailedLookup(ts.combinePaths(directory, n));
                for (const n of missingDirectories) watchFailedLookup(ts.combinePaths(directory, n));
            }
        }
        else if (!hasOtherFiles) return;
        packageDirectories = new Map();
        const watchPackages = (dir: string) => packageDirectories.set(host.toPath(dir) + "/**", { dir, nonRecursive: undefined });
        for (const [path, name] of present) {
            if (isBundledLibPath(name) || host.watchesProgramFile(path)) continue;
            const end = name.indexOf("/node_modules/");
            if (end === -1) programFiles.set(path, name);
            else watchPackages(name.slice(0, end) + "/node_modules");
        }
        for (const dir of locations?.packages ?? []) watchPackages(wireFileNameToHost(dir));
        moveFileWatchers();
        moveDirectoryWatchers();
        if (hasEvents()) host.scheduleInvalidateResolutionsOfFailedLookupLocations();
    };
    const watch: TnbLookupWatch = {
        update(program, watchedBefore) {
            watched = getProgramContext(program)!;
            watched.lookupWatch = watch;
            follow(watchedBefore);
        },
        hasEvents: () => isBehind || hasEvents(),
        takeEvents,
        withAutoImports(request) {
            follow();
            if (takeEvents()) host.onInvalidatedResolution();
            const result = request();
            // Not before the answer: nobody tells of the time until then, so what is there is compared once the watchers are.
            isBehind = true;
            host.scheduleInvalidateResolutionsOfFailedLookupLocations();
            return result;
        },
        close() {
            watchers.forEach(watcher => watcher.close());
            watchers.clear();
            fileWatchers.forEach(watcher => watcher.close());
            fileWatchers.clear();
            watched = undefined;
        },
    };
    return watch;
}

/**
 * The files of one program, or those that TypeScript 7 has found since, that a host is asked for.
 *
 * Stock asks for every file for every program, and the host says that a file is as it was: with the same file object, the same
 * snapshot, or the same version where that is all that it has. So does this, and it keeps no other record of what may have
 * changed. What the same answer means is what isKept says.
 */
interface HostRound {
    /** The program that TypeScript 7 goes on from: the one that the new one is an update of, or the one that gives way to it. */
    readonly base: GoProgram | undefined;
    /** What the host gives now. */
    readonly given: Map<Path, HostAnswer>;
    /**
     * TypeScript 7 reads the file again: there was a signal for it since `base`, or `base` does not leave it to another project, or it
     * has another text for it in the new program already (makeGoProgram).
     */
    isChanged(path: Path): boolean;
    /** TypeScript 7 has found the files. */
    readonly isListed: boolean;
}
/**
 * Whether the host gives what it gave for `base`, and TypeScript 7 has that text or reads it: it has it from the host now
 * (`held`); or it has read the file for `base`, and reads it again only after a signal; or it is still the one on disk.
 */
function isKept({ base, given: now, isChanged }: HostRound, path: Path, fileName: string, held: boolean, answer: object | string): boolean {
    const given = typeof answer === "string" ? answer : givenOf(answer), before = base?.given.get(path), isSame = before?.given === given;
    now.set(path, isSame ? before! : { fileName, given });
    return isSame && (held || base!.filesByPath.has(path) && !isChanged(path) || typeof given === "object" && isTextStillOnDisk(given, fileName));
}

/**
 * The text that the host has for a file; undefined where it has none, and where it is the disk's for sure. "unchanged": see
 * isKept. `held`: TypeScript 7 has a text of the host.
 */
type AskHost = (path: Path, fileName: string, held: boolean, round: HostRound) => HostText | "unchanged" | undefined;

function askerOf(ctx: TnbProgramContext, oldProgram: Program | undefined): AskHost | undefined {
    const { kind, lsHost, rootFiles } = ctx;
    // Whatever text a host still has of a file that it neither names nor finds: the file is deleted.
    const isDeleted = (path: Path, fileName: string, held: boolean, { fileExists }: any = lsHost) => held && !rootFiles.has(path) && fileExists?.call(lsHost, fileName) === false;
    if (kind === "project") return askProject(ctx, isDeleted);
    if (kind === "service") {
        return (path, fileName, held, round) => {
            // An extension of a plugin: its text can depend on more than the file.
            if (!isKept(round, path, fileName, held, hostVersionOf(lsHost, fileName)) || isExtraExtensionFileName(fileName)) return isDeleted(path, fileName, held) ? undefined : textOfSnapshot(lsHost, fileName);
            // A host has no snapshot of a file that is gone, whatever the version is. Stock asks for every one; many hosts read
            // the disk for that, so a file that is there is not asked for.
            return !held && nodeFs().existsSync(fileName) || lsHost.getScriptSnapshot(fileName) ? "unchanged" : undefined;
        };
    }
    // Every file of such a host is the disk's.
    if (readsDisk(lsHost.getSourceFile)) return undefined;
    const languageVersion = ts.getEmitScriptTarget(ctx.options), shouldCreateNewSourceFile = ts.shouldProgramCreateNewSourceFiles(oldProgram, ctx.options);
    return (path, fileName, held, round) => {
        const file = isDeleted(path, fileName, held) ? undefined : askHostForFile(lsHost, fileName, languageVersion, shouldCreateNewSourceFile, round.isListed);
        if (!file) return undefined;
        if (lsHost.onReleaseOldSourceFile) givenOf(file).file = file;
        if (isKept(round, path, fileName, held, file)) return "unchanged";
        return isUnreadOnDisk(file) ? undefined : textOfFile(lsHost, fileName, file);
    };
}
/** The host's version of a file. It may answer none. */
const hostVersionOf = (host: any, fileName: string): string => host.getScriptVersion(fileName) || "1";
function textOfSnapshot(host: any, fileName: string): HostText | undefined {
    const snapshot = host.getScriptSnapshot(fileName);
    return snapshot && new HostText(fileName, snapshot, getHostScriptKind(host, fileName));
}
/**
 * The text that a file object of a host had when it was given first: its tree is of that one. Volar writes the source of a .vue
 * file into the text of the file that it made of it, once it reports errors, and gives that file to the next project too.
 */
const _textsOfFiles = new WeakMap<object, HostText>();
function textOfFile(host: any, fileName: string, file: ts.SourceFile): HostText | undefined {
    let text = _textsOfFiles.get(file);
    if (!text && typeof file.text === "string") _textsOfFiles.set(file, text = new HostText(fileName, file.text, (file as any).scriptKind ?? getHostScriptKind(host, fileName), givenOf(file)));
    return text;
}

/**
 * tsserver has a text of its own for a file that is open, and for one that a plugin makes TypeScript of (.vue). TypeScript 7 gets it
 * also where the disk has the same now: an open file that changes on disk keeps the text that the editor has. Every other text is
 * a read of the disk, and the event that makes tsserver read it again is a signal. A project takes in every file that it
 * is asked about (getScriptSnapshot and getScriptKind attach it), and with it the requests about that file: it is asked about
 * files of its program only.
 */
function askProject({ lsHost, rootFiles }: TnbProgramContext, isDeleted: (path: Path, fileName: string, held: boolean, host: any) => boolean): AskHost {
    return (path, fileName, held, round) => {
        const isExtra = isExtraExtensionFileName(fileName), info = lsHost.projectService.getScriptInfoForPath(path);
        if (!info?.isScriptOpen()) {
            if (!isExtra) return held || round.isChanged(path) ? undefined : "unchanged";
            // A project "finds" every file that it has a ScriptInfo for; its directoryStructureHost does not.
            if (isDeleted(path, fileName, held, lsHost.directoryStructureHost)) return undefined;
        }
        const isInProgram = isExtra || round.isListed || rootFiles.has(path) || !!round.base?.filesByPath.has(path);
        const snapshot = isInProgram ? lsHost.getScriptSnapshot(fileName) : info.getSnapshot();
        if (!snapshot) return undefined;
        return isKept(round, path, fileName, held, snapshot) && held ? "unchanged" : new HostText(fileName, snapshot, isInProgram ? getHostScriptKind(lsHost, fileName) : info.scriptKind, "editor");
    };
}
/**
 * The open files of tsserver that TypeScript reads. Their text is the editor's until they are closed, whether a program has them
 * or not: the auto-imports come from files that it does not have. The text of a plugin's file is another one in each project, and
 * belongs to the program.
 */
function openFilesOf({ kind, lsHost: { projectService } }: TnbProgramContext): FileNames {
    const files = new Map<Path, string>();
    if (kind !== "project") return files;
    projectService.openFiles.forEach((_root: string, path: Path) => {
        const { fileName, isDynamic } = projectService.getScriptInfoForPath(path);
        if (!isDynamic && (ts.hasTSFileExtension(fileName) || ts.hasJSFileExtension(fileName))) files.set(path, fileName);
    });
    return files;
}

interface HostTexts {
    /** The ones that TypeScript 7 does not have, and that are not the disk's (HostText.isOfDisk). It reads every other file itself. */
    readonly texts: ReadonlyMap<Path, HostText>;
    /** Those of them that are the text that TypeScript 7 has, with an edit; also the text that it has read from disk, as it is. */
    readonly edits: ReadonlyMap<Path, TextEdit>;
    /** The files that TypeScript 7 has a text of the host for, and that are the disk's now. */
    readonly released: FileNames;
    /** The other ones that the host does not say to be as they were. */
    readonly onDisk: FileNames;
}
/** Of the text that TypeScript 7 has read from disk. */
const asItIs: TextEdit = { start: 0, length: 0, newText: "" };
/** Asks the host for the texts of files. `go`: the program that TypeScript 7 goes on from. */
function textsOfHost(askHost: AskHost | undefined, files: FileNames, go: GoProgram | undefined, round: HostRound): HostTexts {
    const held = heldOf(go), texts = new Map<Path, HostText>(), edits = new Map<Path, TextEdit>(), released = new Map<Path, string>(), onDisk = new Map<Path, string>();
    if (!askHost) held.forEach(({ fileName }, path) => released.set(path, fileName));
    else for (const [path, fileName] of files) {
        if (isBundledLibPath(fileName)) continue;
        const before = held.get(path), answer = askHost(path, fileName, !!before, round);
        if (answer === "unchanged") continue;
        const edit = before ? answer?.editSince(before) : answer?.version !== undefined && answer.version === go?.versionFromDisk(path) ? asItIs : undefined;
        if (before && (edit ? !edit.length && !edit.newText : answer?.text === before.text && answer.scriptKind === before.scriptKind)) continue;
        if (edit) edits.set(path, edit);
        if (answer && (edit || !answer.isOfDisk())) texts.set(path, answer);
        else (before ? released : onDisk).set(path, fileName);
    }
    return { texts, edits, released, onDisk };
}
/** The texts that TypeScript 7 has of the host. */
const heldOf = (go: GoProgram | undefined): ReadonlyMap<Path, HostText> => go?.texts.held ?? new Map();

/**
 * @internal For tsserver, when it opens a file: the texts of it that TypeScript 7 has read from disk for these programs, by version. Each
 * has read the file at its own time; mostly it is one text, and it is large for lib.dom.d.ts. `present`: what tsserver has of the
 * file, which it has opened before.
 */
export function tnbTextsFromDisk(programs: readonly (Program | undefined)[], path: Path, present: { getText(start: number, end: number): string; getLength(): number; } | undefined): ReadonlyMap<string, string> {
    const texts = new Map<string, string>(), known = present && givenOf(present).version;
    for (const program of programs) {
        const go = program && getProgramContext(program)?.go, version = go?.versionFromDisk(path);
        if (version !== undefined && !texts.has(version)) texts.set(version, version === known ? present!.getText(0, present!.getLength()) : go!.texts.textOf(path)!);
    }
    return texts;
}
/** @internal What tsserver gives for an open file has the text of this version. */
export function tnbNoteVersion(snapshot: object, version: string): void {
    givenOf(snapshot).version = version;
}

/**
 * What the host has now for `files`, for those of the program before that TypeScript 7 has its text of, and for the open files.
 * Any other text of a file that left the program goes.
 */
function askForTexts(ctx: TnbProgramContext, askHost: AskHost | undefined, base: GoProgram | undefined, files: Map<Path, string>, isChanged: (path: Path) => boolean, last?: LastProject): Pick<ProgramInput, "files" | "own" | "round" | "last"> {
    const { rootFiles } = ctx, held = heldOf(base), gone = new Map<Path, string>(), open = openFilesOf(ctx);
    for (const [path, { fileName }] of held) {
        if (!rootFiles.has(path) && !base!.filesByPath.has(path)) {
            if (!open.has(path)) gone.set(path, fileName);
        }
        else if (!files.has(path)) files.set(path, fileName);
    }
    const sinceLast = last && fileSignalsSince(last.program.seen);
    const round: HostRound = {
        base: base ?? last?.program,
        given: new Map(),
        isChanged: last ? path => !last.isInSameRun || !isKeptForRun(path) || last.program.texts.held.has(path) || sinceLast!.isChanged(path) : isChanged,
        isListed: false,
    };
    const own = textsOfHost(askHost, open.size ? new Map([...open, ...files]) : files, base, round);
    return { files, own: gone.size ? { ...own, released: new Map([...own.released, ...gone]) } : own, round, last };
}
/**
 * The build info that a program goes on from is the host's, like every text.
 */
function buildInfoOfHost({ goesOnFromBuildInfo, lsHost, options }: TnbProgramContext): HostBuildInfo | undefined {
    if (!goesOnFromBuildInfo || readsDisk(lsHost.readFile)) return undefined;
    const fileName = getTsBuildInfoEmitOutputFilePath(options);
    if (!fileName) return undefined;
    // Stock takes an empty one for none.
    const text = lsHost.readFile(fileName) || undefined;
    return text === (readDiskText(fileName) || undefined) ? undefined : { fileName, text };
}
interface ProgramInput {
    readonly request: GoProgramRequest;
    /** The files that the host was asked for. */
    readonly files: Map<Path, string>;
    /** What the host has for them. */
    readonly own: HostTexts;
    readonly round: HostRound;
    /** The program of the project before, in `tsc -b` (GoProgram.create). */
    readonly last: LastProject | undefined;
    readonly filesOfReferences: FilesOfReferences;
    /** The signals that the program before has not taken in. */
    readonly changes: NewFileSignals;
    /** TypeScript 6 would make this one without the program before (hasOtherReferences). */
    readonly looksUpAll?: boolean;
    readonly prefetchDiagnostics?: boolean;
}
/**
 * The program that TypeScript 7 makes of what the host has now: an update of `base`, which it can be itself. Stock's program
 * construction pulls every file through the host; TypeScript 7 finds a file by itself and has read it from disk already, so the
 * host is asked for the files that it lists. A text can import files that the one on disk does not, and the host can resolve an
 * import that TypeScript 7 did not: that is repeated until there is nothing new.
 *
 * TypeScript 7 also reads files again that nobody has named: below a folder that has come, and all of them after many changes. The
 * host can still have the text that such a file had, and it says so only when it is asked.
 */
function makeGoProgram(ctx: TnbProgramContext, askHost: AskHost | undefined, base: GoProgram | undefined, { request, files, own: { texts, edits, released, onDisk }, round, last, filesOfReferences, changes: { changed, created, any, last: seen }, looksUpAll, prefetchDiagnostics }: ProgramInput): GoProgram {
    const options = { prefetchDiagnostics, warmAutoImports: autoImportsToPrepare(ctx, base, texts) };
    const always = { buildInfo: buildInfoOfHost(ctx), filesOfReferences, fileExists: (f: string) => ctx.lsHost.fileExists?.(f) !== false, seen };
    let go = base ? base.next(request, {
        texts,
        edits,
        released,
        ...always,
        changed: any ? undefined : [...new Map([...changed, ...onDisk])].filter(([path]) => !texts.has(path) && (!base.texts.held.has(path) || released.has(path))).map(([, fileName]) => fileName),
        created: [...created.values()],
        any,
        // Stock looks again for a new program: at each package.json, and for the imports of the files that changed.
        lookups: ctx.kind === "service",
        // And for everything after another config of a project reference.
        allLookups: looksUpAll,
    }, options) : GoProgram.create(_api, request, { texts, ...always }, options, last);
    const isAsked = new Set([...texts.keys(), ...released.keys(), ...onDisk.keys()]);
    for (let before = base;;) {
        // The next program has the files of a new extension, and gets their texts at once.
        const learned = learnImportedExtensions(ctx, go.project.unknownExtensionFiles);
        const found = new Map(learned), readAgain = new Set<Path>();
        if (askHost && go !== before) {
            if (go.filesByPath !== before?.filesByPath) {
                go.filesByPath.forEach((fileName, path) => !files.has(path) && !before?.filesByPath.has(path) && found.set(path, fileName));
            }
            for (const path of go.changedFiles) {
                const present = go.filesByPath.get(path), fileName = present ?? files.get(path);
                if (fileName === undefined || isAsked.has(path) || !present && nodeFs().existsSync(fileName)) continue;
                readAgain.add(path);
                isAsked.add(path);
                found.set(path, fileName);
            }
        }
        learned.forEach((fileName, path) => files.set(path, fileName));
        before = go;
        const late = textsOfHost(askHost, found, go, { ...round, isListed: true, isChanged: path => readAgain.has(path) || round.isChanged(path) });
        if (learned.size) request = requestOf(ctx);
        else if (!late.texts.size && !late.released.size) {
            go.given = round.given;
            return go;
        }
        // The new snapshot takes the place of one that checks the program already (prefetchDiagnostics).
        go = go === base ? base.next(request, { ...late, ...always }, { prefetchDiagnostics }) : go.replace(request, { ...late, ...always }, { prefetchDiagnostics });
    }
}

/**
 * TypeScript 7 prepares auto-imports for the completion that may follow, with the preferences that the editor asks with: after an
 * edit of one of its files (it has a text of the editor for the file already), and with the first program of a project (`base` is undefined) for the file that was opened
 * last. An editor opens the files of its last session at once, and not each of their projects needs them.
 */
function autoImportsToPrepare({ kind, lsHost: { projectService } }: TnbProgramContext, base: GoProgram | undefined, texts: ReadonlyMap<Path, HostText>): TsgoSync.CreateSnapshotParams["warmAutoImports"] {
    if (kind !== "project") return undefined;
    const file: string | undefined = base ? ts.firstDefinedIterator(texts, ([path, { fileName }]) => base.texts.held.has(path) && base.names.byPath.has(path) ? fileName : undefined) : projectService.getScriptInfoForPath([...projectService.openFiles.keys()].pop())?.fileName;
    if (!file) return undefined;
    return { file: file as TsgoSync.RootedFilePath, userPreferences: toTsgoUserPreferences(projectService.getPreferences(file), /*formatOptions*/ undefined) };
}

// Set once by ensureBridgeSession() from bridge initialize() — the rule tsgo
// keys fileInfos with, which is the host's sys.useCaseSensitiveFileNames handed
// to the session at creation. ensureBridgeSession() runs at createTsgoProgram
// entry, before any SourceFile path is canonicalized.
let _tsgoUseCaseSensitive: boolean | undefined;
// tsgo engine version from bridge initialize(). .tsbuildinfo files are emitted
// by tsgo and stamped with this version (not ts.version), so buildinfo
// currency checks must compare against it.
let _tsgoVersion: string | undefined;

/**
 * The version stamped into .tsbuildinfo files produced by the tsgo bridge.
 * Buildinfo is a tsgo artifact on this fork: tsgo serializes it, and tsgo
 * validates it on read — so the solution builder's up-to-date version check
 * must accept the engine's version, not just ts.version. Lazily boots the
 * bridge session (one-time; a build run creates it anyway).
 *
 * @internal
 */
export function tnbGetTsgoBuildInfoVersion(): string | undefined {
    ensureBridgeSession();
    return _tsgoVersion;
}

const _optionsWithBuildInfo = new WeakSet<ts.CompilerOptions>();
/**
 * A caller has read this build info for the program that it makes next with these options. One that TypeScript 7 wrote is no
 * old program for a builder: TypeScript 7 itself goes on from it.
 *
 * @internal
 */
export function tnbBuildInfoWasRead(options: ts.CompilerOptions, { version }: { version: string; }): void {
    if (version === tnbGetTsgoBuildInfoVersion()) _optionsWithBuildInfo.add(options);
}

/** @internal The version of a file with this text, in a program and in a build info. It is tsgo's hash, not one of `host.createHash`. */
export function tnbGetTextVersion(text: string): string {
    ensureBridgeSession();
    return _client!.apiRequest("getTextVersion", { text });
}
// ── Profiling (active only when TSGO_PROFILE=1) ──
const _stats = {
    projectLoadMs: 0,
    projectsLoaded: 0,
    parentSetMs: 0,
    parentSetFiles: 0,
    queryCount: 0,
    queryMs: 0,
    getTypeCount: 0,
    getTypeMs: 0,
    getSymCount: 0,
    getSymMs: 0,
    printed: false,
};
const _traceThrowEnabled = process.env.TNB_TRACE_THROW === "1";
const _traceThrowFile = process.env.TNB_TRACE_THROW_FILE;
function traceMissing(method: string): void {
    if (!_traceThrowEnabled) return;
    try {
        const raw = new Error().stack ?? "";
        const frames = raw.split("\n").slice(2, 7).map(s => s.trim()).filter(Boolean);
        const line = JSON.stringify({ kind: "TypeChecker", method, stack: frames }) + "\n";
        if (_traceThrowFile) {
            const fs = require("fs") as typeof import("fs");
            fs.appendFileSync(_traceThrowFile, line, "utf8");
            return;
        }
        writeToStderr(line);
    } catch {
        // ignore tracing IO errors
    }
}
/** By the specs of a config: the files that were asked for, with those of the same name beside them, and whether `include` takes them. */
const _filesOfInclude = new WeakMap<object, Map<string, boolean>>();
/**
 * @internal Whether a config lists this file once it is on disk, whether it is there or not: by `include` and `exclude`, by the
 * extensions that TypeScript or a plugin (.vue) reads, and not where a root file of the same name goes first (x.ts before x.tsx).
 */
export function tnbIncludeTakes(fileName: string, options: ts.CompilerOptions, host: { useCaseSensitiveFileNames: boolean; getCurrentDirectory(): string; }, isRoot: (fileName: string) => boolean): boolean {
    const specs = options.configFile?.configFileSpecs;
    if (!specs || !ts.isRootedDiskPath(fileName)) return false;
    const pluginExtension = isExtraExtensionFileName(fileName) ? ts.getAnyExtensionFromPath(fileName) : undefined;
    const stem = ts.removeFileExtension(fileName);
    const beside = pluginExtension ? [] : ts.flatten(ts.getSupportedExtensions(options)).map(extension => stem + extension).filter(f => f !== fileName && isRoot(f));
    const files = [...beside, fileName];
    let known = _filesOfInclude.get(specs);
    if (!known) _filesOfInclude.set(specs, known = new Map());
    return ts.getOrUpdate(known, files.join("|"), () => {
        const canonical = ts.createGetCanonicalFileName(host.useCaseSensitiveFileNames);
        const folder = ts.getDirectoryPath(fileName);
        const entries = (directory: string): ts.FileSystemEntries => {
            if (canonical(directory) === canonical(folder)) return { files: files.map(f => ts.getBaseFileName(f)), directories: [] };
            const parent = ts.ensureTrailingDirectorySeparator(directory);
            return { files: [], directories: canonical(folder).startsWith(canonical(parent)) ? [folder.slice(parent.length).split("/")[0]] : [] };
        };
        return ts.getFileNamesFromConfigSpecs(specs, ts.getDirectoryPath(options.configFilePath!), options, {
            useCaseSensitiveFileNames: host.useCaseSensitiveFileNames,
            fileExists: ts.returnFalse,
            readFile: ts.returnUndefined,
            readDirectory: (root, extensions, excludes, includes, depth) => ts.matchFiles(root, extensions, excludes, includes, host.useCaseSensitiveFileNames, host.getCurrentDirectory(), depth, entries, ts.identity),
        }, pluginExtension ? [{ extension: pluginExtension, isMixedContent: true, scriptKind: ts.ScriptKind.Deferred }] : undefined).some(f => canonical(f) === canonical(fileName));
    });
}

/**
 * @internal The root files of a tsserver project that it does not name itself: the open files that its config's `include` takes.
 * TypeScript 7 lists a file that is not on disk yet with the others of its folder, and one of a plugin's extension; 6.0.3 does not.
 * Every other open file is in a program by what the project does name, or not at all: that its folder is below the tsconfig.json, or
 * that it is attached to the project, says nothing.
 */
export function tnbOpenRootFiles(host: any): string[] {
    if (!_projects.has(host) || host.projectKind !== 1 /* ProjectKind.Configured */) return [];
    const { projectService } = host, roots = host.getRootFilesMap() as Map<string, unknown>, names: string[] = [];
    projectService.openFiles.forEach((_root: string, path: string) => {
        if (roots.has(path)) return;
        const { fileName } = projectService.getScriptInfoForPath(path);
        if (tnbIncludeTakes(fileName, host.getCompilationSettings(), projectService.host, f => roots.has(host.toPath(f)))) names.push(fileName);
    });
    return names;
}
// fn → resolveHostFileName memo for absolute inputs (host-dependent only for
// relative paths): the overlay-collect loop and the shared-stub factory
// resolve the same corpus paths on every generation (issue #11 perf).
const _resolvedHostNameMemo = new Map<string, string>();
function resolveHostFileNameMemoized(fn: string, host: any): string {
    if (fn.charCodeAt(0) !== 47 /* '/' */) return resolveHostFileName(fn, host);
    let r = _resolvedHostNameMemo.get(fn);
    if (r === undefined) {
        r = resolveHostFileName(fn, host);
        _resolvedHostNameMemo.set(fn, r);
    }
    return r;
}
let _nodeFsCache: typeof import("fs") | undefined;
function nodeFs(): typeof import("fs") {
    return _nodeFsCache ??= require("fs");
}
/**
 * What TNB itself says. Never through `process.stderr`: Node makes that stream when it is first read, and then no write to
 * its pipe waits any more. In `tsc 2>&1 | less` that is the pipe of stdout too, and `tsc` ends without the errors that did not
 * fit in it.
 */
function writeToStderr(text: string): void {
    try {
        nodeFs().writeSync(2, text);
    } catch {
        // Closed, or full and made so that no write waits by who started the process.
    }
}
/**
 * Whether a file's symbols are the ones the binder made for its host AST. Not
 * for the default libraries and the files of installed packages, which keep
 * the RPC symbols also where the host's AST of them is in use. It says nothing
 * about the text: that is the host's for every file (planHostFiles).
 *
 * @internal
 */
export function hasHostBoundSymbols(fileName: string): boolean {
    // Extra extensions carry host-virtual content (SFC transforms) that only
    // the host can serve, wherever the file lives (#47: vendor .vue under
    // node_modules checked raw).
    if (isExtraExtensionFileName(fileName)) return true;
    return !isHostLibFile(fileName) && !fileName.includes("/node_modules/");
}
/** Resolve tsconfig path for tsgo — relative paths from tsserver use the host cwd. */
function resolveTsconfigPath(configFilePath: string, host?: { getCurrentDirectory?: () => string }): string {
    // Same forward-slash contract as resolveHostFileName: config paths key the
    // per-config maps (project/epoch/builder-meta) and must compare equal to
    // Go's forward-slash project ids on Windows.
    return resolveHostFileName(configFilePath, host);
}
/** @internal */
export function hostSourceFileOptions(languageVersion: number): ts.CreateSourceFileOptions {
    // Host-parsed AST is only built for Language Service paths (Volar virtual
    // files, component-meta docs, hover/quickinfo). ParseForTypeErrors strips
    // description JSDoc from .ts files (only keeps @see/@link), which makes
    // getJSDocCommentsAndTags / getDocumentationComment return empty.
    return { languageVersion, jsDocParsingMode: JSDocParsingMode.ParseAll };
}

/** Parse host snapshot into a full TS SourceFile for Language Service (safe during LS). */
function sourceFileFromHostSnapshot(host: any, hostFileName: string, requestFileName: string, languageTarget: number): any | undefined {
    const snap = host?.getScriptSnapshot?.(requestFileName) ?? host?.getScriptSnapshot?.(hostFileName);
    if (!snap) return undefined;
    const text = snap.getText(0, snap.getLength());
    if (!text.length) return undefined;
    const scriptKind = getHostScriptKind(host, requestFileName, hostFileName);
    const sf = createSourceFile(hostFileName, text, hostSourceFileOptions(languageTarget), /*setParentNodes*/ true, scriptKind);
    return attachHostSourceFileMetadata(sf, hostFileName);
}

/**
 * Soft-P′: stock `Program.collectExternalModuleReferences` fills `SourceFile.imports`
 * (and `moduleAugmentations` / `ambientModuleNames`). Host-bound LS files never pass
 * through program construction, so this mirrors that pass exactly (minus the synthetic
 * tslib/jsx-runtime literals — tsgo adds those to its resolution list separately with
 * `importIndex < 0` and drops them on the wire, so a host-side synthetic literal would
 * shift every real import index).
 *
 * The Go include-reason `index` addresses the same two-phase list — top-level
 * import/re-export/import-equals specifiers in statement order, THEN dynamic
 * import()/require()/import("x")-type specifiers in text order — so a single interleaved
 * walk shifts indices (wrong specifier, or `getModuleNameStringLiteralAt` Debug.fail when
 * the host list ends up shorter).
 */
function ensureHostSourceFileModuleRefs(sf: any): void {
    if (!sf) return;
    // Stock guard `if (file.imports) return`: an empty array is truthy, so once the
    // pass has run the three fields are final. `externalModuleIndicator` is parser-set
    // (createSourceFile), not binder-set, so this is safe before ensureHostSourceFileBound.
    if (sf.imports) return;

    const isJavaScriptFile = (sf.flags & NodeFlags.JavaScriptFile) !== 0;
    const isExternalModuleFile = isExternalModule(sf);
    let imports: any[] | undefined;
    let moduleAugmentations: any[] | undefined;
    let ambientModuleNames: string[] | undefined;

    const collectModuleReferences = (node: any, inAmbientModule: boolean): void => {
        if (isAnyImportOrReExport(node)) {
            const moduleNameExpr = getExternalModuleName(node);
            // TypeScript 1.0 spec (April 2014): 12.1.6 — an ambient external module may
            // reference other external modules only through non-relative top-level names.
            if (moduleNameExpr && isStringLiteral(moduleNameExpr) && moduleNameExpr.text
                && (!inAmbientModule || !isExternalModuleNameRelative(moduleNameExpr.text))) {
                (imports || (imports = [])).push(moduleNameExpr);
            }
        }
        else if (isModuleDeclaration(node)) {
            if (isAmbientModule(node) && (inAmbientModule || hasSyntacticModifier(node, ModifierFlags.Ambient) || sf.isDeclarationFile)) {
                if (node.name) (node.name as any).parent = node;
                const nameText = getTextOfIdentifierOrLiteral(node.name);
                // Ambient module declarations can be interpreted as augmentations for some
                // existing external modules — when the file is itself an external module, or
                // the declaration is a non-relative module nested in a top-level ambient module.
                if (isExternalModuleFile || (inAmbientModule && !isExternalModuleNameRelative(nameText))) {
                    (moduleAugmentations || (moduleAugmentations = [])).push(node.name);
                }
                else if (!inAmbientModule) {
                    // Global .d.ts files record the ambient module name; the body is then
                    // walked as an ambient module (inAmbientModule=true) for nested imports.
                    if (sf.isDeclarationFile) {
                        (ambientModuleNames || (ambientModuleNames = [])).push(nameText);
                    }
                    const body = node.body;
                    if (body) {
                        for (const statement of body.statements ?? []) {
                            collectModuleReferences(statement, true);
                        }
                    }
                }
            }
        }
    };

    for (const statement of sf.statements ?? []) {
        collectModuleReferences(statement, false);
    }

    if ((sf.flags & NodeFlags.PossiblyContainsDynamicImport) !== 0 || isJavaScriptFile) {
        forEachDynamicImportOrRequireCall(sf, /*includeTypeSpaceImports*/ true, /*requireStringLiteralLikeArgument*/ true, (_node: any, moduleSpecifier: any) => {
            (imports || (imports = [])).push(moduleSpecifier);
        });
    }

    sf.imports = imports || [];
    sf.moduleAugmentations = moduleAugmentations || [];
    sf.ambientModuleNames = ambientModuleNames || [];
}

function attachHostSourceFileMetadata(sf: any, hostFileName: string): any {
    const canon = canonicalSourceFilePath(hostFileName);
    sf.fileName = hostFileName;
    sf.originalFileName = hostFileName;
    sf.path = canon as Path;
    sf.resolvedPath = canon as Path;
    ensureHostSourceFileModuleRefs(sf);
    if (!("version" in sf)) {
        Object.defineProperty(sf, "version", { value: "1", writable: true, configurable: true, enumerable: false });
    }
    return sf;
}
function hostHasScriptSnapshot(host: any, requestFileName: string, hostFileName: string): boolean {
    return !!(host?.getScriptSnapshot?.(requestFileName) ?? host?.getScriptSnapshot?.(hostFileName));
}
/** @internal Bind host-parsed SourceFiles for LS (scope) — tsgo skips the TS binder. */
export function ensureHostSourceFileBound(sf: any, options: any): void {
    if (!sf || sf[tnbHostBound]) return;
    // Soft-P′ materializes full host ASTs for closed/import-tracker files
    // (including node_modules under tsserver projectService). Stock binder
    // always attaches ExportSpecifier.symbol / SourceFile.symbol; without that,
    // FAR getReferencesAtExportSpecifier Debug.checkDefined crashes and
    // importTracker.getContainingModuleSymbol → getDirectImports(undefined)
    // reads .id on undefined. Bind those files for binder fields only — do NOT
    // brand tnbHostBound (they keep RPC symbol identity).
    if (!hasHostBoundSymbols(sf.fileName)) {
        if (sf[tnbSoftBound]) return;
        sf[tnbSoftBound] = true;
        if (sf.symbol === undefined) {
            bindSourceFile(sf, options);
        }
        ensureHostSourceFileModuleRefs(sf);
        return;
    }
    if (sf.symbol !== undefined) {
        sf[tnbHostBound] = true;
        ensureHostSourceFileModuleRefs(sf);
        return;
    }
    bindSourceFile(sf, options);
    sf[tnbHostBound] = true;
    ensureHostSourceFileModuleRefs(sf);
}
/**
 * The comments and tags of a symbol or a signature are what stock's own class reads from its declarations, inherited ones
 * included. That class is in the services: the compiler alone has none, as in stock. It gets the nodes of the
 * declarations: a handle is not the child that its own parent has, and stock compares the two.
 */
function defineDocumentation(proto: object, stock: any): void {
    for (const name of ["getDocumentationComment", "getContextualDocumentationComment", "getJsDocTags", "getContextualJsDocTags"]) {
        if (stock[name]) {
            defineProtoMethod(proto, name, function (...args) {
                return stock[name].apply(this.__tnbDocumented ??= documentedObject(this), args);
            });
        }
    }
}
function documentedObject(obj: any): any {
    const nodeOf = (decl: any) => typeof decl?.resolve === "function" ? decl.resolve() ?? decl : decl;
    return Object.create(obj, {
        declarations: { value: obj.declarations?.map(nodeOf) },
        declaration: { value: nodeOf(obj.declaration) },
        checker: { value: checkerForBridgeObject(obj) },
    });
}

// ── Bundle-prototype hooks (installed exactly once per process) ─────
// Every Type/Symbol/Signature the bridge hands to stock services is a data
// object decoded onto the native-preview bundle's shared prototypes. The
// hooks below implement stock's checker-API surface on those prototypes by
// routing to the owning project's live tsgo checker. Two invariants keep
// this leak-free — both exist because V8 keeps a closure's entire defining
// context chain alive:
//  - Install exactly once per process (gated on TnbBridgeProcessState),
//    never once per program generation: a hook closure defined inside a
//    generation's createTsgoChecker scope pins that whole generation
//    island, and a re-install that wraps the previous hook chains one
//    island per generation.
//  - Every closure that lands on a shared prototype is defined here at
//    module scope, so its context is the module frame. Bodies reach the
//    checker only at call time, through the object (checkerForBridgeObject).
/**
 * Puts an adapter method on a client prototype. The TypeScript 7 client
 * defines its methods as getters that cache a function bound to the object
 * they are read from (cacheGeneratorMethod): reading one off the prototype
 * binds it to the prototype and stores that on the prototype for every
 * instance, and assigning over one throws (getter only). So the adapter's
 * method replaces the property outright, without reading it.
 */
function defineProtoMethod(proto: object, name: string, fn: (this: any, ...args: any[]) => unknown): void {
    Object.defineProperty(proto, name, { configurable: true, writable: true, value: fn });
}

function getTypePrototype(sample: any): any {
    let proto = Object.getPrototypeOf(sample);
    while (proto && Object.getPrototypeOf(proto) !== Object.prototype) {
        proto = Object.getPrototypeOf(proto);
    }
    return proto ?? undefined;
}

function installTypePredicates(target: any, s: any): void {
    if (typeof target.isUnionOrIntersection === "function") return;
    // NOTE: don't check `target.flags` here — when target is a prototype,
    // `flags` lives on instances, not the proto. The `has` closures read
    // `this.flags` at call time, so they work on instances regardless.
    const TF = s.TypeFlags;
    const has = (flag: number) => function (this: any) { return (this.flags & flag) !== 0; };
    if (!target.isStringLiteral) target.isStringLiteral = has(TF.StringLiteral);
    if (!target.isNumberLiteral) target.isNumberLiteral = has(TF.NumberLiteral);
    if (!target.isBooleanLiteral) target.isBooleanLiteral = has(TF.BooleanLiteral);
    if (!target.isBigIntLiteral) target.isBigIntLiteral = has(TF.BigIntLiteral);
    if (!target.isEnumLiteral) target.isEnumLiteral = has(TF.EnumLiteral);
    if (!target.isLiteral) target.isLiteral = has(TF.StringLiteral | TF.NumberLiteral | TF.BigIntLiteral);
    if (!target.isUnion) target.isUnion = has(TF.Union);
    if (!target.isIntersection) target.isIntersection = has(TF.Intersection);
    if (!target.isUnionOrIntersection) target.isUnionOrIntersection = has(TF.UnionOrIntersection);
    if (!target.isTypeParameter) target.isTypeParameter = has(TF.TypeParameter);
    // Mirror stock Type.isClassOrInterface/isClass: read ObjectFlags off
    // Object-flagged types. Class/Interface live in the low bits, which are
    // identical between the tsgo and fork ObjectFlags layouts, so this is
    // safe whether or not the instance's objectFlags were remapped yet.
    const OF = (ts as any).ObjectFlags;
    const objectFlagsOf = function (t: any): number {
        return (t.flags & TF.Object) !== 0 && typeof t.objectFlags === "number" ? t.objectFlags : 0;
    };
    if (!target.isClassOrInterface) target.isClassOrInterface = function (this: any) { return (objectFlagsOf(this) & (OF.Class | OF.Interface)) !== 0; };
    if (!target.isClass) target.isClass = function (this: any) { return (objectFlagsOf(this) & OF.Class) !== 0; };
    if (!target.isIndexType) target.isIndexType = has(TF.Index);
    if (!target.getFlags) target.getFlags = function () { return this.flags; };
    // isNullableType — stock Type method; installed in patchTypeProto via checker RPC.
}

/** The checker that gave a symbol which belongs to a file of TypeScript 7, and to no program: programs with the same text of it share it. */
const givenBy: unique symbol = Symbol.for("typescript-native-bridge.givenBy") as any;
/**
 * The checker of the program that an object of the bridge is from (createTsgoChecker hands its proxy to the project). The cycle
 * project → proxy → adapter closure → project dies with the program, so a shared symbol holds it weakly.
 */
function checkerForBridgeObject(obj: any): any {
    const project = (obj?.objectRegistry ?? obj?.storage?.registry)?.project as TnbFacadeProject | undefined;
    return project ? project.__tnbTypeChecker : obj?.[givenBy]?.deref();
}

/** Stock's types and signatures name their checker. */
function defineChecker(proto: object): void {
    Object.defineProperty(proto, "checker", { configurable: true, get() { return checkerForBridgeObject(this); } });
}

// Raw nested wire handles (type.target = id 73, not the TypeObject) and
// the tsgo-layout objectFlags are converted at the registry creation site
// (patchRegistryWireShapes → convertTypeWireShape), so every TypeObject is
// already stock-shaped here no matter which RPC delivered it — including
// the getBaseTypes()/getTarget() results that never pass an adapter method
// (issue #35). What remains per adapter pass is the prototype hook.
/**
 * A property that answers symbols, as the checker's methods answer them. Fetched
 * when it is read: it throws on an object of a replaced snapshot.
 */
function definePublicSymbol(proto: object, name: string, read: (this: any) => any): void {
    Object.defineProperty(proto, name, { configurable: true, get(this: any) { return publicSymbols(read.call(this), this); } });
}
/** The symbols that an object of the bridge holds, as the checker of that object gives them. */
function publicSymbols(symbols: any, owner: any): any {
    return symbols && (checkerForBridgeObject(owner)?.__tnbPublicSymbols(symbols) ?? symbols);
}

function fixupType(t: any): any {
    if (Array.isArray(t)) { for (const i of t) fixupType(i); return t; }
    if (t && typeof t === "object") patchTypeProto(t, tnbBridgeProcessState().sync);
    return t;
}

function patchTypeProto(sample: any, s: any): void {
    const proto = getTypePrototype(sample);
    const proc = tnbBridgeProcessState();
    if (!proto || proc.typeProtoPatched) {
        installTypePredicates(sample, s);
        return;
    }
    proc.typeProtoPatched = true;
    installTypePredicates(proto, s);
    defineChecker(proto);
    definePublicSymbol(proto, "symbol", function () { return this.objectRegistry.fetchSymbol(this, "getSymbolOfType", this.symbolReference); });
    definePublicSymbol(proto, "aliasSymbol", function () { return this.objectRegistry.fetchSymbol(this, "getAliasSymbolOfType", this.aliasSymbolReference); });
    defineProtoMethod(proto, "getSymbol", function () { return this.symbol; });
    if (!Object.getOwnPropertyDescriptor(proto, "types")) {
        Object.defineProperty(proto, "types", {
            configurable: true,
            get() {
                if (this.__tsgoTypesMemo !== undefined) return this.__tsgoTypesMemo;
                const types = this.getTypes ? this.getTypes() : undefined;
                if (types) for (const c of types) fixupType(c);
                this.__tsgoTypesMemo = types;
                return types;
            },
        });
    }
    // getCallSignatures / getConstructSignatures — delegate to checker's
    // getSignaturesOfType. Short-circuit for primitive/literal types.
    const TF = s.TypeFlags;
    const SK = s.SignatureKind;
    const noSigMask = TF.Never | TF.Undefined | TF.Null | TF.Void |
        TF.StringLiteral | TF.NumberLiteral | TF.BooleanLiteral |
        TF.BigIntLiteral | TF.EnumLiteral | TF.TemplateLiteral |
        TF.StringMapping | TF.UniqueESSymbol | TF.Enum;
    defineProtoMethod(proto, "getCallSignatures", function () {
        if (typeof this.flags === "number" && (this.flags & noSigMask) !== 0) return [];
        return checkerForBridgeObject(this)?.getSignaturesOfType(this, SK.Call) ?? [];
    });
    defineProtoMethod(proto, "getConstructSignatures", function () {
        if (typeof this.flags === "number" && (this.flags & noSigMask) !== 0) return [];
        return checkerForBridgeObject(this)?.getSignaturesOfType(this, SK.Construct) ?? [];
    });
    // getProperties / getProperty / getApparentProperties — delegate to
    // checker.getPropertiesOfType (memoized in the owning project's
    // adapter). Rule code reads these directly off Type objects (e.g.
    // no-unnecessary-type-assertion's hasSameProperties).
    defineProtoMethod(proto, "getProperties", function () {
        const checker = checkerForBridgeObject(this);
        if (!checker) return [];
        return checker.getPropertiesOfType(this) ?? [];
    });
    defineProtoMethod(proto, "getProperty", function (name: string) {
        return checkerForBridgeObject(this)?.getPropertyOfType(this, name);
    });
    defineProtoMethod(proto, "getApparentProperties", function () {
        return checkerForBridgeObject(this)?.getAugmentedPropertiesOfType(this) ?? [];
    });
    defineProtoMethod(proto, "getBaseTypes", function () {
        return this.isClassOrInterface() ? checkerForBridgeObject(this)?.getBaseTypes(this) : undefined;
    });
    defineNestedTypes(proto);
    defineProtoMethod(proto, "getNonNullableType", function () {
        const checker = checkerForBridgeObject(this);
        if (!checker) return this;
        return checker.getNonNullableType(this) ?? this;
    });
    defineProtoMethod(proto, "getNonOptionalType", function () {
        const checker = checkerForBridgeObject(this);
        if (!checker) return this;
        return checker.getNonOptionalType(this) ?? this;
    });
    // getDefault — stock Type.getDefault is
    // checker.getDefaultFromTypeParameter(type), which applies the adapter's
    // fixups; the client's own getDefault does not.
    defineProtoMethod(proto, "getDefault", function () {
        return checkerForBridgeObject(this)?.getDefaultFromTypeParameter(this);
    });
    // getConstraint — stock Type.getConstraint is
    // checker.getBaseConstraintOfType(type) for every type (type parameter
    // → declared constraint, substitution → its constraint, otherwise the
    // type itself). The vendored TypeObject ships its own getConstraint
    // that only fetches SubstitutionType.substConstraint — wrong for type
    // parameters (issue #23: T.getConstraint() → undefined on the tsgo
    // path). Overwrite unconditionally (exactly once — the proc gate above
    // is what makes overwriting safe).
    defineProtoMethod(proto, "getConstraint", function () {
        return checkerForBridgeObject(this)?.getBaseConstraintOfType(this);
    });
    // getNumberIndexType / getStringIndexType — stock Type path:
    // checker.getIndexTypeOfType(this, IndexKind.String|Number).
    defineProtoMethod(proto, "getNumberIndexType", function () {
        return checkerForBridgeObject(this)?.getIndexTypeOfType(this, 1 /* IndexKind.Number */);
    });
    defineProtoMethod(proto, "getStringIndexType", function () {
        return checkerForBridgeObject(this)?.getIndexTypeOfType(this, 0 /* IndexKind.String */);
    });
    // isNullableType — stock Type path: checker.isNullableType(this).
    defineProtoMethod(proto, "isNullableType", function () {
        const checker = checkerForBridgeObject(this);
        if (!checker) return false;
        return !!checker.isNullableType(this);
    });
}

// ── Signature prototype patch ────────────────────────────────────
function patchSignatureProto(s: any): void {
    const proc = tnbBridgeProcessState();
    if (proc.signatureProtoPatched) return;
    const SignatureCtor = s.Signature;
    if (!SignatureCtor?.prototype) return;
    const proto = SignatureCtor.prototype;
    proc.signatureProtoPatched = true;
    defineChecker(proto);
    definePublicSymbol(proto, "parameters", function () { return this.objectRegistry.fetchSymbols(this, "getParametersOfSignature", this.parameterReferences); });
    definePublicSymbol(proto, "thisParameter", function () { return this.objectRegistry.fetchSymbol(this, "getThisParameterOfSignature", this.thisParameterReference); });
    defineProtoMethod(proto, "getParameters", function () { return this.parameters; });
    const declaration = Object.getOwnPropertyDescriptor(proto, "declaration")!.get!;
    Object.defineProperty(proto, "declaration", {
        configurable: true,
        get(this: any) {
            const handle = declaration.call(this);
            return handle && (checkerForBridgeObject(this)?.__tnbHostDeclaration(handle) ?? handle);
        },
    });
    // getReturnType — delegate to checker.getReturnTypeOfSignature (the
    // adapter applies fixupType and the `.symbol` backfill).
    defineProtoMethod(proto, "getReturnType", function () {
        return checkerForBridgeObject(this)?.getReturnTypeOfSignature(this);
    });
    // getTypeParameterAtPosition — stock SignatureObject delegates to
    // checker.getParameterType; the client's Signature fetches it through its
    // registry. Same fetch, plus fixupType for LS consumers. The client's own
    // member is a caching getter bound to the object it is read from, so it
    // cannot be taken off the prototype and wrapped.
    defineProtoMethod(proto, "getTypeParameterAtPosition", function (pos: number) {
        const t = this.objectRegistry.fetchTypeParameterAtPosition(this, pos);
        if (t) fixupType(t);
        return t;
    });
    // getTypeParameters — stock answers undefined for a signature that is not
    // generic, the client an empty list.
    const typeParameters = Object.getOwnPropertyDescriptor(proto, "getTypeParameters")!.get!;
    const noTypeParameters = () => undefined;
    Object.defineProperty(proto, "getTypeParameters", {
        configurable: true,
        get(this: any) { return this.typeParameterHandles.length ? typeParameters.call(this) : noTypeParameters; },
    });
    // getDeclaration — tsgo stores it as `this.declaration` (a NodeHandle).
    if (!proto.getDeclaration) {
        proto.getDeclaration = function () { return this.declaration; };
    }
    defineDocumentation(proto, ts.objectAllocator.getSignatureConstructor().prototype);
}

// ── SignatureFlags boundary remap ─────────────────────────────────
// Raw tsgo flags per remapped Signature, kept so the native-preview
// getters (hasRestParameter/isConstruct/isAbstract) can keep reading TSGO
// semantics after `flags` is rewritten to the fork layout. The WeakMap
// doubles as the already-remapped marker (registry memoizes instances, so
// a cache hit must not remap a second time).
const _sigRawFlags = new WeakMap<object, number>();

// All Signature instances funnel through
// ProjectObjectRegistry.getOrCreateSignature (single `new Signature` site
// in the native-preview bundle, memoized per registry). Wrapping that one
// method remaps every signature exactly once at creation. The registry
// class is not exported, so reach its prototype through a live instance.
function patchSignatureFlagsRemap(s: any, project: any): void {
    const proc = tnbBridgeProcessState();
    if (proc.sigFlagsRemapApplied) return;
    const registry = project?.checker?.objectRegistry;
    const registryProto = registry ? Object.getPrototypeOf(registry) : undefined;
    const sigProto = s?.Signature?.prototype;
    if (!registryProto?.getOrCreateSignature || !sigProto) return;
    proc.sigFlagsRemapApplied = true;
    const origGetOrCreateSignature = registryProto.getOrCreateSignature;
    registryProto.getOrCreateSignature = function (this: any, data: any) {
        const sig = origGetOrCreateSignature.call(this, data);
        if (sig && typeof sig.flags === "number" && !_sigRawFlags.has(sig)) {
            const raw = sig.flags as number;
            _sigRawFlags.set(sig, raw);
            sig.flags = remapSignatureFlags(raw);
        }
        return sig;
    };
    // The native-preview Signature getters read `this.flags` against the
    // TSGO enum; keep them correct off the raw stored value.
    const tsgoSF = loadTsgoEnum("SignatureFlags");
    const rawFlagsOf = (self: any): number => _sigRawFlags.get(self) ?? self?.flags ?? 0;
    for (const [getterName, bit] of [
        ["hasRestParameter", tsgoSF.HasRestParameter],
        ["isConstruct", tsgoSF.Construct],
        ["isAbstract", tsgoSF.Abstract],
    ] as const) {
        Object.defineProperty(sigProto, getterName, {
            configurable: true,
            get(this: any) { return (rawFlagsOf(this) & (bit as number)) !== 0; },
        });
    }
}

// ── Nested wire handles → lazy registry-backed accessors ─────────
// The vendored TypeObject/Symbol constructors copy nested handles off the
// wire payload as raw ids (`type.target` is the literal 73, not the
// TypeObject with id 73). Stock semantics for those fields are object
// references (ts.TypeReference.target is a Type), and rule code reads the
// property directly — typescript-eslint's containsAllTypesByName does
// `if (isTypeReference(type)) type = type.target; type.getSymbol()`
// (issue #35). Resolving them in the adapter's fixup pass only covered
// types that crossed an adapter method; base types out of the vendored
// TypeObject.getBaseTypes() (and any other RPC-delivered type) leaked the
// raw ids. Convert at the single creation site instead: each raw handle
// becomes a lazy accessor that resolves through the id-keyed registry
// (so `type.target === anyOtherResultForTheSameId` holds), memoizes by
// redefining the property as a plain writable value, and costs no RPC
// unless a consumer actually reads the field — the eager pass it replaces
// paid one RPC per field per type up front. A failed resolution (stale
// snapshot under an edit) memoizes undefined/[]: stock property reads
// never throw, so neither do these.
const convertedWireObjects = new WeakSet<object>();

// Symbols whose payload says that they have global exports (`export as
// namespace`): the client's Symbol drops the field.
const _symbolsWithGlobalExports = new WeakSet<object>();

/**
 * The types that a type names: stock's property, the client's field with their ids, the request that fetches them, and
 * the types that have them. Stock's property is absent on every other type.
 */
const nestedTypes: readonly (readonly [property: string, ids: string, method: string, on: TypeFlags])[] = [
    ["target", "targetHandle", "getTargetOfType", TypeFlags.Object],
    // `keyof T` and `Uppercase<T>`.
    ["type", "targetHandle", "getTargetOfType", TypeFlags.Index | TypeFlags.StringMapping],
    ["thisType", "thisTypeHandle", "getThisTypeOfType", TypeFlags.Object],
    ["typeParameters", "typeParameterHandles", "getTypeParametersOfType", TypeFlags.Object],
    ["outerTypeParameters", "outerTypeParameterHandles", "getOuterTypeParametersOfType", TypeFlags.Object],
    ["localTypeParameters", "localTypeParameterHandles", "getLocalTypeParametersOfType", TypeFlags.Object],
    ["typeParameter", "typeParameterHandle", "getTypeParameterOfMappedType", TypeFlags.Object],
    ["constraintType", "constraintTypeHandle", "getConstraintTypeOfMappedType", TypeFlags.Object],
    ["nameType", "nameTypeHandle", "getNameTypeOfMappedType", TypeFlags.Object],
    ["templateType", "templateTypeHandle", "getTemplateTypeOfMappedType", TypeFlags.Object],
    ["freshType", "freshTypeHandle", "getFreshTypeOfType", TypeFlags.Freshable],
    ["regularType", "regularTypeHandle", "getRegularTypeOfType", TypeFlags.Freshable],
    ["origin", "originHandle", "getOriginOfType", TypeFlags.Union],
    ["objectType", "objectTypeHandle", "getObjectTypeOfType", TypeFlags.IndexedAccess],
    ["indexType", "indexTypeHandle", "getIndexTypeOfType", TypeFlags.IndexedAccess],
    ["checkType", "checkTypeHandle", "getCheckTypeOfType", TypeFlags.Conditional],
    ["extendsType", "extendsTypeHandle", "getExtendsTypeOfType", TypeFlags.Conditional],
    ["baseType", "baseTypeHandle", "getBaseTypeOfType", TypeFlags.Substitution],
    // A type parameter's is `getConstraint()`.
    ["constraint", "substConstraintHandle", "getConstraintOfType", TypeFlags.Substitution],
    ["aliasTypeArguments", "aliasTypeArgumentHandles", "getAliasTypeArgumentsOfType", -1 as TypeFlags],
];

/** Fetched when it is read, and then the object's own. */
function defineNestedTypes(proto: any): void {
    const define = (property: string, read: (type: any) => any) =>
        Object.defineProperty(proto, property, { configurable: true, get(this: any) { return memoizedOwnValue(this, property, read(this)); } });
    for (const [property, ids, method, on] of nestedTypes) {
        define(property, type => {
            const id = type.flags & on ? type[ids] : undefined;
            if (Array.isArray(id)) return id.length ? fixupType(type.objectRegistry.fetchTypes(type, method, id)) : undefined;
            return id && fixupType(type.objectRegistry.fetchType(type, method, id));
        });
    }
    define("typeArguments", type => getObjectFlags(type) & ObjectFlags.Reference ? checkerForBridgeObject(type).getTypeArguments(type) : undefined);
    define("root", type => {
        if (!(type.flags & TypeFlags.Conditional)) return undefined;
        const { alias, inferTypeParameters, ...root } = type.getRoot();
        return { ...root, inferTypeParameters: inferTypeParameters.length ? inferTypeParameters : undefined, aliasSymbol: publicSymbols(alias && [alias.symbol], type)?.[0], aliasTypeArguments: alias?.typeArguments };
    });
}

function memoizedOwnValue(obj: any, prop: string, value: any): any {
    Object.defineProperty(obj, prop, { configurable: true, enumerable: true, writable: true, value });
    return value;
}

function convertTypeWireShape(t: any): void {
    if (convertedWireObjects.has(t)) return;
    convertedWireObjects.add(t);
    // ObjectFlags cross in the tsgo bit layout; fork consumers read the
    // fork layout. Remap here (once per type) rather than per adapter
    // pass, so types that never touch the adapter (getBaseTypes
    // elements) get the same treatment.
    if (typeof t.objectFlags === "number") t.objectFlags = remapObjectFlags(t.objectFlags);
    if (typeof t.value === "bigint") t.value = parseValidBigInt(String(t.value));
    // Stock derives minLength/combinedFlags/hasRestElement from elementFlags
    // at tuple creation (createTupleTargetType); tsgo carries elementFlags
    // only, so the public TupleType scalars read back undefined (issue #53).
    // Materialize the same derivation here — zero wire cost. ElementFlags
    // bits are identical in both layouts (elementFlags is audited equal).
    const elementFlags: readonly number[] | undefined = t.elementFlags;
    if (Array.isArray(elementFlags)) {
        const Required = 1, Variadic = 1 << 3, Variable = (1 << 2) | (1 << 3);
        let minLength = 0, combinedFlags = 0;
        for (const f of elementFlags) {
            combinedFlags |= f;
            if (f & (Required | Variadic)) minLength++;
        }
        t.minLength = minLength;
        t.combinedFlags = combinedFlags;
        t.hasRestElement = (combinedFlags & Variable) !== 0;
    }
}

// Wrap the client's creation points so every bridge object is converted
// no matter which RPC delivered it — one path, no reliance on consumers
// passing through an adapter method first. Types are created only by a
// project registry (not exported; reached through a live instance, same
// pattern as patchSignatureFlagsRemap); symbols only by Symbol.create, whatever
// their owner, and a later payload reaches an existing symbol only through
// applyDeclarationPayload (patchSymbolProto).
function patchRegistryWireShapes(project: TsgoSync.Project): void {
    const proc = tnbBridgeProcessState();
    if (proc.wireShapeWrapApplied) return;
    const registry = objectRegistryOf(project.checker);
    const registryProto = registry ? Object.getPrototypeOf(registry) : undefined;
    if (!registryProto?.getOrCreateType) return;
    proc.wireShapeWrapApplied = true;
    const origGetOrCreateType = registryProto.getOrCreateType;
    registryProto.getOrCreateType = function (this: any, data: any) {
        const t = origGetOrCreateType.call(this, data);
        if (t) convertTypeWireShape(t);
        return t;
    };
}

function patchSymbolProto(s: any): void {
    const proc = tnbBridgeProcessState();
    if (proc.symbolProtoPatched) return;
    const SymbolCtor = s.Symbol;
    if (!SymbolCtor?.prototype) return;
    const proto = SymbolCtor.prototype;
    proc.symbolProtoPatched = true;
    const origCreate = SymbolCtor.create;
    SymbolCtor.create = function (this: any, data: any, ...rest: any[]) {
        const sym = origCreate.call(this, data, ...rest);
        if (data.hasGlobalExports) _symbolsWithGlobalExports.add(sym);
        return sym;
    };
    const origApplyDeclarationPayload = proto.applyDeclarationPayload;
    proto.applyDeclarationPayload = function (this: any, data: any) {
        origApplyDeclarationPayload.call(this, data);
        if (data?.hasGlobalExports) _symbolsWithGlobalExports.add(this);
    };
    if (!proto.getName) proto.getName = function () { return this.name; };
    if (!proto.getEscapedName) proto.getEscapedName = function () { return this.escapedName; };
    if (!proto.getFlags) proto.getFlags = function () { return this.flags; };
    if (!proto.getDeclarations) proto.getDeclarations = function () { return this.declarations; };
    if (!Object.getOwnPropertyDescriptor(proto, "escapedName")) {
        Object.defineProperty(proto, "escapedName", { configurable: true, get() { return this.name; } });
    }
    // The client answers a reference it has seen without a request.
    const parent = Object.getOwnPropertyDescriptor(proto, "parent")!.get!;
    definePublicSymbol(proto, "parent", function () { return parent.call(this); });
    definePublicSymbol(proto, "exportSymbol", function () { return this.exportSymbolReference && this.getExportSymbol(); });
    // Stock's services read a symbol's tables: EnumLike defaulting
    // (tryGetValueFromType) `type.symbol.exports`, find-all-references at the
    // `constructor` keyword a class's `members`.
    const tables: Record<string, (symbol: any) => Iterable<any>> = {
        members: symbol => symbol.getMembers().values(),
        exports: symbol => symbol.getExports().values(),
        globalExports: symbol => _symbolsWithGlobalExports.has(symbol) ? symbol.fetchSymbols("getGlobalExportsOfSymbol") : [],
    };
    for (const name in tables) {
        const memo = `__tnb_${name}`;
        Object.defineProperty(proto, name, {
            configurable: true,
            get(this: any) {
                if (this[memo]?.epoch !== _session.symbolTableEpoch) {
                    const symbols: any[] = publicSymbols([...tables[name](this)], this);
                    // Stock: a symbol without members has no table.
                    this[memo] = { epoch: _session.symbolTableEpoch, table: symbols.length ? new Map(symbols.map(s => [s.escapedName, s])) : undefined };
                }
                return this[memo].table;
            },
        });
    }

    // Stock TransientSymbol carries `links.checkFlags`; getCheckFlags reads
    // it whenever SymbolFlags.Transient is set. tsgo symbols expose raw
    // `checkFlags` (tsgo's bit layout, remapped here) but no `links` object, so
    // a Transient-flagged tsgo symbol flowing into stock services
    // (find-all-refs fromRoot, SymbolDisplay getSymbolKind) would crash on
    // `links.checkFlags`. Satisfy the contract at the prototype.
    // Also provide lazy `links.type` → getTypeOfSymbol for inferFromUsage
    // readback of materialized transient parameters (inferFromUsage.ts:1207).
    if (!Object.getOwnPropertyDescriptor(proto, "links")) {
        Object.defineProperty(proto, "links", {
            configurable: true,
            get() {
                if (this.__tnbLinks) return this.__tnbLinks;
                const self = this;
                const links: any = { checkFlags: remapCheckFlags(this.checkFlags ?? 0) };
                Object.defineProperty(links, "type", {
                    configurable: true,
                    enumerable: true,
                    get() {
                        if (Object.prototype.hasOwnProperty.call(this, "_type")) return this._type;
                        return this._type = checkerForBridgeObject(self)?.getTypeOfSymbol(self);
                    },
                    set(v: any) {
                        this._type = v;
                    },
                });
                this.__tnbLinks = links;
                return links;
            },
        });
    }
    defineDocumentation(proto, ts.objectAllocator.getSymbolConstructor().prototype);
}

let _removeCommentsPrinter: any;
function getRemoveCommentsPrinter(): any {
    return _removeCommentsPrinter ??= createPrinterWithRemoveComments();
}
function attachTypeParameterNameSymbols(typeNode: any, typeParameters: readonly any[] | undefined): void {
    if (!typeNode || !typeParameters?.length) return;
    const symByName = new Map<string, any>();
    for (const tp of typeParameters) {
        const sym = tp?.symbol ?? tp;
        if (sym) symByName.set(sym.escapedName, sym);
    }
    const visit = (node: any): void => {
        if (!node) return;
        if (node.kind === SyntaxKind.Identifier && !node.symbol) {
            const sym = symByName.get(node.escapedText);
            if (sym) node.symbol = sym;
        }
        ts.forEachChild(node, visit);
    };
    visit(typeNode);
}
/**
 * Pair a Type with its typeToTypeNode result and attach `.symbol` to type
 * reference name identifiers. The emitter classifies identifier display parts
 * by node.symbol (className/interfaceName/...); RPC-decoded nodes carry no
 * symbol association, so `GenericClass<...>` would degrade to kind "text".
 */
function attachTypeReferenceSymbols(checker: any, type: any, typeNode: any): void {
    if (!type || !typeNode || typeNode.kind !== SyntaxKind.TypeReference) return;
    const nameNode = typeNode.typeName;
    const ident = nameNode?.kind === SyntaxKind.QualifiedName ? nameNode.right : nameNode;
    if (ident?.kind === SyntaxKind.Identifier && !ident.symbol) {
        const sym = type.aliasSymbol ?? type.symbol;
        if (sym?.escapedName === ident.escapedText) ident.symbol = sym;
    }
    const argNodes = typeNode.typeArguments;
    if (!argNodes?.length) return;
    const typeArgs: readonly any[] | undefined = type.aliasSymbol ? type.aliasTypeArguments : checker.getTypeArguments(type);
    if (!typeArgs || typeArgs.length !== argNodes.length) return;
    for (let i = 0; i < argNodes.length; i++) {
        attachTypeReferenceSymbols(checker, typeArgs[i], argNodes[i]);
    }
}
function forceSingleLineEmitFlags(node: any): void {
    if (!node || typeof node !== "object") return;
    const emitNode = node.emitNode ?? (node.emitNode = { internalFlags: 0 });
    emitNode.flags = (emitNode.flags ?? 0) | EmitFlags.SingleLine;
}
function applySingleLineEmitFlagsToTypeSubtree(node: any): void {
    if (!node) return;
    forceSingleLineEmitFlags(node);
    ts.forEachChild(node, (child: any) => {
        applySingleLineEmitFlagsToTypeSubtree(child);
    });
}
/**
 * Stock NodeBuilder (checker.ts ~7416) stamps EmitFlags.SingleLine on each
 * TypeLiteral unless NodeBuilderFlags.MultilineObjectLiterals is set (the same
 * bit as TypeFormatFlags.MultilineObjectLiterals). A decoded typeToTypeNode
 * result is gated on the flag: multiline callers clear SingleLine on
 * TypeLiterals; others keep SingleLine.
 */
const TypeFormatFlagsMultilineObjectLiterals = 1 << 10;
/**
 * tsgo TypeFormatFlags.WriteCallStyleSignature (1<<27). Stock JS picks
 * CallSignature whenever signatureToString's `kind` arg is not Construct
 * (services always pass kind=undefined via signatureToDisplayParts). tsgo
 * instead keys off SignatureFlags.Construct unless this flag is set — without
 * it, construct sigs print as `new <T>(...)` while stock prints `<T>(...)`.
 */
const TypeFormatFlagsWriteCallStyleSignature = 1 << 27;
/** SignatureKind.Construct — only value that should keep construct print style. */
const SignatureKindConstruct = 1;
/** Stock writeType's default flags (typeToString: AllowUniqueESSymbolType | UseAliasDefinedOutsideCurrentScope). */
const TypeFormatFlagsWriteTypeDefault = (1 << 20) | (1 << 14);
/**
 * A display-part writer classifies writeSymbol's symbol by its flags (services
 * symbolPart's displayPartKind) and has no other way to write a name part, so
 * a name part Go classified is written with a stand-in carrying the flag that
 * kind is read from. No declarations: a variable reads as localName.
 */
const symbolKindStandIns: ReadonlyMap<string, { flags: number; }> = new Map([
    ["aliasName", { flags: SymbolFlags.Alias }],
    ["className", { flags: SymbolFlags.Class }],
    ["interfaceName", { flags: SymbolFlags.Interface }],
    ["enumName", { flags: SymbolFlags.RegularEnum }],
    ["enumMemberName", { flags: SymbolFlags.EnumMember }],
    ["functionName", { flags: SymbolFlags.Function }],
    ["localName", { flags: SymbolFlags.BlockScopedVariable }],
    ["methodName", { flags: SymbolFlags.Method }],
    ["moduleName", { flags: SymbolFlags.ValueModule }],
    ["typeParameterName", { flags: SymbolFlags.TypeParameter }],
]);
/**
 * Replays the parts a Go writer RPC (writeType / writeSignature / writeSymbol)
 * returns onto the caller's writer, method by part kind, so the writer's own
 * indentation and length limit apply as they do to stock's printer; stock's
 * WriterContextOut comes back in `out`.
 */
function writeDisplayPartsOnto(writer: any, written: { parts: readonly { text: string; kind: string; }[]; canIncreaseExpansionDepth?: boolean; truncated?: boolean; }, out?: any): void {
    for (const { text, kind } of written.parts) {
        switch (kind) {
            case "keyword": writer.writeKeyword(text); break;
            case "operator": writer.writeOperator(text); break;
            case "punctuation": writer.writePunctuation(text); break;
            case "space": writer.writeSpace(text); break;
            case "lineBreak": writer.writeLine(); break;
            case "stringLiteral": writer.writeStringLiteral(text); break;
            case "parameterName": writer.writeParameter(text); break;
            case "propertyName": writer.writeProperty(text); break;
            case "text": writer.write(text); break;
            default: {
                const standIn = symbolKindStandIns.get(kind);
                if (!standIn) throw new Error(`writeDisplayPartsOnto: no writer method for display part kind "${kind}"`);
                writer.writeSymbol(text, standIn);
            }
        }
    }
    if (out) {
        out.canIncreaseExpansionDepth = !!written.canIncreaseExpansionDepth;
        out.truncated = !!written.truncated;
    }
}
function clearTypeLiteralSingleLineEmitFlags(node: any): void {
    if (!node) return;
    if (node.kind === SyntaxKind.TypeLiteral && node.emitNode) {
        node.emitNode.flags = (node.emitNode.flags ?? 0) & ~EmitFlags.SingleLine;
    }
    ts.forEachChild(node, (child: any) => {
        clearTypeLiteralSingleLineEmitFlags(child);
    });
}
function applyWriteTypeEmitFlagsForFormat(typeNode: any, flags?: number): void {
    if (!typeNode) return;
    if ((flags ?? 0) & TypeFormatFlagsMultilineObjectLiterals) {
        // Stock: setEmitFlags(typeLiteral, 0) when MultilineObjectLiterals.
        // Also skip the bridge-wide SingleLine force. Clear any SingleLine tsgo
        // may have stamped so the host printer uses MultiLineTypeLiteralMembers.
        clearTypeLiteralSingleLineEmitFlags(typeNode);
    }
    else {
        applySingleLineEmitFlagsToTypeSubtree(typeNode);
    }
}
function applySingleLineEmitFlagsToDeclaration(node: any): any {
    if (!node) return node;
    const visit = (n: any): void => {
        if (!n || n.kind === SyntaxKind.SourceFile) return;
        forceSingleLineEmitFlags(n);
        ts.forEachChild(n, visit);
    };
    visit(node);
    return node;
}

/** What the builder RPCs return, as stock's node builder returns it; undefined when Go built nothing. */
function builtNode(decoded: any): any {
    return decoded && applySingleLineEmitFlagsToDeclaration(toFactoryNode(decoded));
}

function applySingleLineEmitFlagsRecursive(node: any): any {
    applySingleLineEmitFlagsToTypeSubtree(node);
    return node;
}
function bridgeTypePredicateToHostNode(predicate: any, typeNode: any): any {
    const factory = ts.factory;
    const kind = predicate.kind as number;
    let assertsModifier: any;
    if (kind === 2 || kind === 3) {
        assertsModifier = factory.createToken(SyntaxKind.AssertsKeyword);
    }
    const parameterName = (kind === 1 || kind === 3)
        ? factory.createIdentifier(predicate.parameterName ?? "")
        : factory.createThisTypeNode();
    return factory.createTypePredicateNode(assertsModifier, parameterName, typeNode);
}
function isReservedExportMemberName(name: string): boolean {
    return name.length >= 2 && name.charCodeAt(0) === 95 /* _ */ && name.charCodeAt(1) === 95 && name.charCodeAt(2) !== 95;
}
/** Resolve alias chain on host-bound symbols (bindSourceFile), before tsgo RPC. */
function resolveHostAliasedSymbol(symbol: any): any {
    if (!symbol) return symbol;
    if (!(symbol.flags & SymbolFlags.Alias)) return symbol;
    const seen = new Set<any>();
    let current = symbol;
    while (current && (current.flags & SymbolFlags.Alias) && !seen.has(current)) {
        seen.add(current);
        const target = current.target;
        if (!target || target === current) break;
        current = target;
    }
    return current ?? symbol;
}
/**
 * Whether getTypeOfSymbolAtLocation is sure to answer at `place` what it answers anywhere else. Go's
 * GetTypeOfSymbolAtLocation looks at three things: an identifier that names the symbol (narrowing), the right side of an
 * access that is written to, and the name of a set accessor.
 */
function placeIsIrrelevant(symbol: any, place: any): boolean {
    const parent = place.parent;
    if (!parent || parent.name === place || parent.argumentExpression === place || ts.isPrivateIdentifier(place)) return false;
    if (!ts.isIdentifier(place)) return true;
    // An identifier stands for a symbol of its own name, or for one that is exported as `default`.
    const name = isTsgoBridgeSymbol(symbol) ? symbol.name : ts.symbolName(symbol);
    return name !== ts.InternalSymbolName.Default && name !== ts.idText(place);
}
/** True when SF was host-parsed + binder-run (overlay brand or Soft-P′ soft-bind). */
function isHostParsedSourceFile(sf: any): boolean {
    return !!(sf && (sf[tnbHostBound] || sf[tnbSoftBound]));
}
function declarationNeedsHostRemap(decl: any): boolean {
    const sf = decl?.getSourceFile?.();
    // Soft-P′ soft-bound disk files are already host AST — no remap needed.
    return !!(sf && !isHostParsedSourceFile(sf));
}
/** The node of a file the host has parsed that has this kind and this text. */
function hostNodeWithSpan(sf: any, start: number, end: number, kind: SyntaxKind): any | undefined {
    let found: any, inComment: any;
    const visit = (node: any): boolean => {
        if (node.pos > start || node.end < end) return false;
        if (sameDeclarationKind(node.kind, kind) && node.end === end && ts.getTokenPosOfNode(node, sf) === start) {
            found = node;
            return true;
        }
        // TypeScript 7 puts the function of an `@overload` at the name of the tag, and the type of a `@callback` or a `@typedef` at the first tag in it.
        if ((node.kind === SyntaxKind.JSDocOverloadTag || node.kind === SyntaxKind.JSDocCallbackTag) && ts.isFunctionLikeKind(kind)) inComment = node.typeExpression;
        else if (node.kind === SyntaxKind.JSDocTypeLiteral && kind === SyntaxKind.TypeLiteral && node.end === end) inComment ??= node;
        return !!ts.forEachChild(node, visit) || !!node.jsDoc?.some(visit);
    };
    visit(sf);
    return found ?? inComment;
}
/**
 * Post-filter for getSymbolsInScope results (tsgo+Soft-P′ may still surface
 * the module default-export symbol). Stock copyLocallyVisibleExportSymbols
 * excludes escapedName === InternalSymbolName.Default unconditionally.
 *
 * A wire scope symbol's `.parent` may fail to resolve (it reads undefined
 * then); a Module-parent-only filter misses that case and the `default`
 * keyword completion (sortText 15) is displaced by property/export (sortText 11)
 * — vue-script-global parity witness. Only keep a "default" member when its
 * parent is a class/interface/type/object container (those appear via
 * copySymbols(members) inside the type body, not as module exports).
 */
function isStolenDefaultKeywordScopeSymbol(symbol: any): boolean {
    for (const d of symbol?.declarations ?? []) {
        if (
            d?.kind === SyntaxKind.ExportSpecifier
            || d?.kind === SyntaxKind.NamespaceExport
            || d?.kind === SyntaxKind.ExportAssignment
        ) {
            return true;
        }
    }
    const name = symbol?.escapedName ?? symbol?.name;
    if (name !== "default") return false;
    const parentFlags = symbol?.parent?.flags ?? 0;
    // Member-container parents: keep (rare `default` property name).
    const memberContainer = SymbolFlags.Class | SymbolFlags.Interface
        | SymbolFlags.TypeLiteral | SymbolFlags.ObjectLiteral;
    if (parentFlags & memberContainer) return false;
    // Module parent, missing parent (wire-stripped), or any other case:
    // treat as module default export — exclude so the keyword wins.
    return true;
}
/** The kinds of symbol a declaration makes; the bits above them say how, not what. */
const DECLARED_SYMBOL_KINDS = SymbolFlags.Optional - 1;
/**
 * The host binder's symbol of a symbol Go's binder made. Both binders bind a file
 * the host has parsed, so its declarations have two symbols, and stock's services
 * and tools compare the checker's answer with `declaration.symbol`. A declaration
 * may make more than one (an export and its local side, a parameter property and
 * its parameter): the kind tells them apart.
 */
function hostBinderSymbol(symbol: any, getHostSf: (fileName: string) => any | undefined): any | undefined {
    const file = symbol.reference?.file;
    // Without an owning file the checker made it: merged, instantiated or synthesized.
    if (!file || !getHostSf(wireFileNameToHost(file.fileName))) return undefined;
    // None for the local side of an exported interface or type.
    const kinds = symbol.flags & DECLARED_SYMBOL_KINDS;
    for (const decl of symbol.declarations ?? []) {
        // A module may have the file of a program already (hostDeclaration): of another one, or from when it had no tree.
        const hostDecl = decl.kind === SyntaxKind.SourceFile ? getHostSf(decl.fileName) : remapDeclarationToHost(decl, getHostSf);
        if (!hostDecl || hostDecl === decl && decl.kind !== SyntaxKind.SourceFile) continue;
        const declared = symbol.exportSymbolReference && hostDecl.localSymbol || hostDecl.symbol;
        for (const candidate of [declared, hostDecl.parent?.locals?.get(symbol.escapedName)]) {
            if (candidate && (kinds ? candidate.flags & kinds : !(candidate.flags & DECLARED_SYMBOL_KINDS))) return candidate;
        }
    }
    return undefined;
}
/** What a comment declares is a tag in the host's tree. TypeScript 7's parser makes of it the node that TypeScript code would have, with the same text. */
const jsDocDeclarationKinds = new Map<SyntaxKind, readonly SyntaxKind[]>([
    [SyntaxKind.TypeAliasDeclaration, [SyntaxKind.JSDocTypedefTag, SyntaxKind.JSDocCallbackTag]],
    [SyntaxKind.PropertySignature, [SyntaxKind.JSDocPropertyTag, SyntaxKind.JSDocParameterTag]],
    [SyntaxKind.Parameter, [SyntaxKind.JSDocParameterTag]],
    [SyntaxKind.TypeLiteral, [SyntaxKind.JSDocTypeLiteral]],
]);
function sameDeclarationKind(hostKind: SyntaxKind, tsgoKind: SyntaxKind): boolean {
    return hostKind === tsgoKind || !!jsDocDeclarationKinds.get(tsgoKind)?.includes(hostKind);
}
/**
 * The host's node for a node of Go's tree. The two parsers make the same nodes from the
 * same text, but for what a comment declares (hostNodeWithSpan).
 */
function remapDeclarationToHost(decl: any, getHostSf: (fileName: string) => any | undefined): any {
    if (!decl || !declarationNeedsHostRemap(decl)) return decl;
    const hostSf = getHostSf(decl.getSourceFile().fileName);
    if (!hostSf || decl.kind === SyntaxKind.SourceFile) return hostSf ?? decl;
    return hostNodeWithSpan(hostSf, decl.getStart(), decl.getEnd(), decl.kind) ?? decl;
}
/**
 * What a symbol or a signature of the client gives as its declaration. In a declaration file it is the node of the client's tree,
 * the one that is also the child of its parent and the parent of its children. Other files have a tree of the host, and
 * remapDeclarationToHost gives the node of that.
 */
function nodeOfDeclaration(handle: any): any {
    return ts.isDeclarationFileName(handle.path) ? handle.resolve() : handle;
}
/** The client's Symbol reads its declarations through getters: the host's nodes become the symbol's own values. */
function remapSymbolDeclarationsToHost(symbol: any, hostDeclaration: (declaration: any) => any): any {
    const { valueDeclaration, declarations } = symbol;
    const hostValue = hostDeclaration(valueDeclaration);
    const hosts = ts.sameMap(declarations, hostDeclaration);
    if (hostValue !== valueDeclaration) memoizedOwnValue(symbol, "valueDeclaration", hostValue);
    if (hosts !== declarations) memoizedOwnValue(symbol, "declarations", hosts);
    return symbol;
}
/**
 * @internal Stock's getScriptKind (services/utilities.ts): the host says, else the file
 * name. A name the compiler does not know, an extra extension that the host may
 * report as Deferred, holds embedded TypeScript.
 */
export function getHostScriptKind(host: any, requestFileName: string, hostFileName: string = requestFileName): ScriptKind {
    const kind = host?.getScriptKind?.(requestFileName) ?? host?.getScriptKind?.(hostFileName);
    return ensureScriptKind(hostFileName, kind === ScriptKind.Deferred || kind === ScriptKind.External ? undefined : kind);
}
// A relation error's elaboration crosses as `messageChain`: the head's
// messageText becomes stock's DiagnosticMessageChain with the chain as `next`.
function convertTsgoMessageChain(d: any): any {
    return { messageText: d.text, category: d.category, code: d.code, next: d.messageChain?.length ? d.messageChain.map(convertTsgoMessageChain) : undefined };
}
function convertTsgoDiagnostic(d: any, getSourceFile: (fileName: string) => any): any {
    return {
        file: d.fileName ? getSourceFile(wireFileNameToHost(d.fileName)) : undefined,
        // An error of the program has no place, where Go says 0 or -1.
        start: d.fileName ? d.pos : undefined,
        length: d.fileName ? (d.end ?? d.pos) - d.pos : undefined,
        messageText: d.messageChain?.length ? convertTsgoMessageChain(d) : d.text,
        category: d.category,
        code: d.code,
        reportsUnnecessary: d.reportsUnnecessary,
        reportsDeprecated: d.reportsDeprecated,
        relatedInformation: d.relatedInformation?.map((r: any) => convertTsgoDiagnostic(r, getSourceFile)),
    };
}
/**
 * Stock `checkUnusedLocalsAndParameters` rolls a fully-unused single-element
 * OBJECT binding pattern in a lone variable declaration up to the pattern span
 * (`const { info } = x` → 6133 on `{ info }`; array elements and multi-element
 * patterns keep the per-element span). tsgo always reports the element name
 * span. Widen only the exact stock case: one-element object pattern, single
 * declaration in the list, and the tsgo span covers exactly the element name.
 */
function rollUpUnusedBindingPatternDiagnostic(d: any): void {
    if (d.code !== 6133 || !d.file || typeof d.start !== "number" || typeof d.length !== "number") return;
    const sf = d.file;
    const name = hostNodeWithSpan(sf, d.start, d.start + d.length, SyntaxKind.Identifier);
    const el = name?.parent;
    if (el?.kind !== SyntaxKind.BindingElement || el.name !== name) return;
    const pattern = el.parent;
    if (!pattern || pattern.kind !== SyntaxKind.ObjectBindingPattern) return;
    if ((pattern.elements?.length ?? 0) !== 1 || pattern.elements[0] !== el) return;
    const varDecl = pattern.parent;
    const list = varDecl?.parent;
    if (varDecl?.kind !== SyntaxKind.VariableDeclaration || list?.kind !== SyntaxKind.VariableDeclarationList) return;
    if (list.declarations?.length !== 1) return;
    // The compiler command's nodes have none of the methods that the services add.
    d.start = ts.getTokenPosOfNode(pattern, sf);
    d.length = pattern.end - d.start;
}
function mapTsgoDiagnostics(raw: readonly any[] | undefined, getSourceFile: (fileName: string) => any): readonly any[] {
    if (!raw?.length) return [];
    return raw.map(d => {
        const converted = convertTsgoDiagnostic(d, getSourceFile);
        rollUpUnusedBindingPatternDiagnostic(converted);
        return converted;
    });
}
const BUILTIN_SCRIPT_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"]);
/** True for files whose extension needs host (Volar) virtual content (.vue, .mdx, …). */
function isExtraExtensionFileName(fileName: string): boolean {
    const dot = fileName.lastIndexOf(".");
    if (dot < 0) return false;
    return !BUILTIN_SCRIPT_EXTENSIONS.has(fileName.slice(dot).toLowerCase());
}
/** The module resolvers that TypeScript itself gives to a host: no import resolves to a file of an extra extension. */
const _ownModuleResolvers = new WeakSet<Function>();
/** @internal */
export function tnbOwnModuleResolver<T extends Function>(resolver: T): T {
    _ownModuleResolvers.add(resolver);
    return resolver;
}

/** The host's own module resolution, where it has one. */
function moduleResolverOf(host: any): Function | undefined {
    const resolver = host.resolveModuleNameLiterals ?? host.resolveModuleNames;
    return resolver && !_ownModuleResolvers.has(resolver) ? resolver : undefined;
}
/**
 * Whether the host's own module resolution takes an import of `fileName`, one of its files, to that file. It is asked for an
 * import in the file itself, so from its own folder, by the names that the file has there: `./a.vue`, but `./a` and `./a.js` for
 * a.ts. A host with another answer for an import in another folder gives this one for all of them.
 */
function hostResolvesImportOf(host: any, fileName: string, options: any): boolean {
    if (!moduleResolverOf(host)) return false;
    const base = ts.getBaseFileName(fileName), stem = ts.removeFileExtension(base);
    const names = (stem === base ? [base] : [stem, stem + ts.getOutputExtension(fileName, options)]).map(name => `./${name}`);
    // Resolvers read the mode from the import itself.
    const importer: any = createSourceFile(fileName, names.map(name => `import ${JSON.stringify(name)};`).join(""), options.target, /*setParentNodes*/ true, ScriptKind.TS);
    importer.imports = importer.statements.map((statement: any) => statement.moduleSpecifier);
    importer.moduleAugmentations = [];
    const resolved: (ts.ResolvedModule | undefined)[] = host.resolveModuleNameLiterals
        ? host.resolveModuleNameLiterals(importer.imports, fileName, /*redirectedReference*/ undefined, options, importer, /*reusedNames*/ undefined).map((r: ts.ResolvedModuleWithFailedLookupLocations) => r.resolvedModule)
        : host.resolveModuleNames(names, fileName, /*reusedNames*/ undefined, /*redirectedReference*/ undefined, options, importer);
    return resolved.some(r => !!r && resolveHostFileName(r.resolvedFileName, host) === fileName);
}

/** An import of each resolution mode, for the module names that a host is asked about. */
let _importsByMode: Map<ts.ResolutionMode, ts.Node> | undefined;
function importOfMode(mode: ts.ResolutionMode): ts.Node {
    if (!_importsByMode) {
        const { statements } = createSourceFile("/imports.ts", `import "a"; import type {} from "a" with { "resolution-mode": "require" }; import type {} from "a" with { "resolution-mode": "import" };`, ts.ScriptTarget.Latest, /*setParentNodes*/ true, ScriptKind.TS);
        _importsByMode = new Map([[undefined, statements[0]], [ModuleKind.CommonJS, statements[1]], [ModuleKind.ESNext, statements[2]]]);
    }
    return _importsByMode.get(mode)!;
}
/**
 * Asks the host's own module resolution about the imports of the files that are new or have another text, as 6.0.3 does while
 * it makes a program. TypeScript 7 has its answers by now. But tools keep from these calls which file imports which:
 * ts-loader (what to check and to watch after an edit), ts-node (which files are no root files), Angular's plugin for webpack.
 *
 * Not the hosts that `executeCommandLine` makes, which it marks with `tnbOfCommandLine`: what is told here is told to who has
 * written the host, and there TypeScript has. vue-tsc changes the code of `tsc` to wrap them, and keeps nothing of the calls.
 */
function tellHostOfImports({ lsHost: host, options, go, files }: TnbProgramContext, program: any, imports: FileImports): void {
    for (const { file, names, modes } of imports) {
        const path = canonicalSourceFilePath(wireFileNameToHost(file)), fileName = go.names.byPath.get(path)!, sourceFile = files.fileOf(fileName);
        // In the output of a referenced project an import counts as one in its source.
        const output = sourceFile.isDeclarationFile && program.getRedirectFromOutput(path), from = output?.source ?? fileName;
        const reference = (program.getRedirectFromSourceFile(fileName) || output)?.resolvedRef;
        const literals = names.map((name, i) => ts.setParent(ts.factory.createStringLiteral(name), importOfMode((modes?.[i] || undefined) as ts.ResolutionMode)));
        if (host.resolveModuleNameLiterals) host.resolveModuleNameLiterals(literals, from, reference, options, sourceFile, /*reusedNames*/ undefined);
        else host.resolveModuleNames(names, from, /*reusedNames*/ undefined, reference, options, sourceFile);
    }
}
const isToldOfImports = (host: any): boolean => !host.tnbOfCommandLine && !!moduleResolverOf(host);
/**
 * The files that only the host has and that no import finds. TypeScript 7 finds a file by itself where it has a text for it; stock
 * goes by the host's module resolution, or by its `fileExists`. ts-loader names the script of App.vue as the root file App.vue.ts,
 * and says that there is none: `import "./App.vue"` is what `declare module "*.vue"` says.
 *
 * The host is asked for a file when it becomes a root file, and again for those that no import finds when another file has a new
 * text: stock resolves the imports of such a file again. Stock also does it where TNB keeps the answer: for an import in a file of
 * this kind that has a new text, and for every import when a root file comes. ts-loader makes a program for each such file and each
 * of its texts, so that would take time in the square of their number. A file that an import has found stays found.
 */
function unfoundFilesOf({ lsHost: host, options }: TnbProgramContext, earlier: TnbProgramContext | undefined, base: GoProgram | undefined, { texts, released, onDisk }: HostTexts): FileNames {
    const isFound = (f: string) => moduleResolverOf(host) ? hostResolvesImportOf(host, f, options) : host.fileExists?.(f) !== false;
    const before = base && base === earlier?.go && host === earlier.lsHost && !ts.changesAffectModuleResolution(earlier.options, options) ? base.texts.held : undefined;
    const known = new Map(before && [...earlier!.unfoundFiles].filter(([path]) => !released.has(path)));
    // The answers of another host say nothing about this one.
    const candidates = before ? [...texts].filter(([path]) => !before.has(path)) : [...new Map([...base?.texts.held ?? [], ...texts])].filter(([path]) => !released.has(path));
    const added = new Map(candidates.filter(([, { fileName }]) => !nodeFs().existsSync(fileName)).map(([path, { fileName }]) => [path, fileName]));
    const isAskedAgain = known.size > 0 && (onDisk.size > 0 || ts.some([...texts.keys()], path => !known.has(path) && !added.has(path)));
    return new Map([...isAskedAgain ? [...known].filter(([, f]) => !isFound(f)) : known, ...[...added].filter(([, f]) => !isFound(f))]);
}

/**
 * The extensions beyond TypeScript's that a program has: `files`, the `extraFileExtensions` field sent with
 * tsgo snapshots, `imported`, those that an import resolves to, and `root`, those that a root file or a
 * reference may have without `allowNonTsExtensions`. A `.vue` root file can be TS6054 and in the program
 * all the same, because an import reaches it.
 *
 * `runTsc` (@volar/typescript) registers language-plugin extensions where
 * stock computes its input extensions, `getSupportedExtensions` — by wrapping
 * the function (2.4.32+) or by editing the tables it returns (earlier) —
 * including extensions used only by imported files: stock lets the host's
 * module resolution reach those, tsgo resolves only extensions it is given.
 * The others are the extensions of the root files. As for stock, a root file
 * is no reason for an import to find it: that is what the host resolves. An
 * extension that only imports have comes from `importedFiles`; it is not
 * in `files`, with which tsgo would also take the files that the config includes.
 */
function collectExtraFileExtensions(importedFiles: ReadonlyMap<string, string>, fileNames: Iterable<string>, options: any, host: any): ExtraExtensions {
    // Explicit opt-out in tsconfig must be respected.
    if (options.allowArbitraryExtensions === false) return { files: undefined, imported: [], root: [], importedFiles };
    const builtin = BUILTIN_SCRIPT_EXTENSIONS;
    const root = new Set<string>();
    for (const extension of ts.flatten(ts.getSupportedExtensions(options))) {
        const ext = extension.toLowerCase();
        // Declaration extensions (.d.ts / .d.cts / .d.mts) are builtin script
        // extensions in declaration form, not "arbitrary" extensions — normalize
        // to their base before the builtin check so a plain-.ts host does not
        // spuriously inject allowArbitraryExtensions.
        const base = ext.startsWith(".d.") ? ext.slice(2) : ext;
        if (!builtin.has(base)) root.add(ext);
    }
    const imported = new Set(root);
    const files = new Set(root);
    for (const fn of fileNames) {
        const dot = fn.lastIndexOf(".");
        if (dot < 0) continue;
        const ext = fn.slice(dot).toLowerCase();
        if (builtin.has(ext) || imported.has(ext)) continue;
        files.add(ext);
        if (hostResolvesImportOf(host, resolveHostFileName(fn, host), options)) imported.add(ext);
    }
    for (const [ext, fn] of importedFiles) {
        if (!imported.has(ext) && hostResolvesImportOf(host, fn, options)) imported.add(ext);
    }
    return {
        // ScriptKind.Deferred — include extension in all project contexts.
        files: files.size ? [...files].map(extension => ({ extension, scriptKind: 7 })) : undefined,
        imported: [...imported],
        root: [...root],
        importedFiles,
    };
}

/**
 * Takes the extensions of files that an import names and tsgo does not know (Project.unknownExtensionFiles),
 * where the host's own module resolution takes the import to the file: a .vue file that is no root file, for a
 * host that calls Volar's proxyCreateProgram itself (unplugin-dts) and so does not register the extension as
 * runTsc does. The files that the program has when it is made again with these extensions; none when there was no new one.
 */
function learnImportedExtensions(ctx: TnbProgramContext, fileNames: readonly string[]): FileNames {
    const { options, lsHost: host, extensions } = ctx;
    const learned = new Map<string, string>(), files = new Map<Path, string>();
    if (options.allowArbitraryExtensions === false) return files;
    for (const fn of fileNames) {
        const fileName = wireFileNameToHost(fn);
        const ext = ts.getAnyExtensionFromPath(fileName).toLowerCase();
        if (extensions.imported.includes(ext) || !learned.has(ext) && !hostResolvesImportOf(host, fileName, options)) continue;
        if (!learned.has(ext)) learned.set(ext, fileName);
        files.set(canonicalSourceFilePath(fileName), fileName);
    }
    if (!files.size) return files;
    ctx.extensions = { ...extensions, imported: [...extensions.imported, ...learned.keys()], importedFiles: new Map([...extensions.importedFiles, ...learned]) };
    options.allowArbitraryExtensions = true;
    return files;
}
function _maybePrintStats(): void {
    if (_stats.printed) return;
    _stats.printed = true;
    const topRpc = [...rpcProfile.byMethod.entries()]
        .sort((a, b) => b[1].ms - a[1].ms)
        .slice(0, 5)
        .map(([m, v]) => `${m}=${v.count}/${v.ms.toFixed(0)}ms`)
        .join(" ");
    writeToStderr(
        `[tsgo-profile] projectsLoaded=${_stats.projectsLoaded} projectLoadMs=${_stats.projectLoadMs}` +
        ` parentSet=${_stats.parentSetFiles}/${_stats.parentSetMs.toFixed(0)}ms` +
        ` queries=${_stats.queryCount} queryMs=${_stats.queryMs.toFixed(0)}` +
        ` getType=${_stats.getTypeCount}/${_stats.getTypeMs.toFixed(0)}ms` +
        ` getSym=${_stats.getSymCount}/${_stats.getSymMs.toFixed(0)}ms` +
        ` rpc=${rpcProfile.count}/${rpcProfile.ms.toFixed(0)}ms` +
        ` getSourceFileRpc=${rpcProfile.byMethod.get("getSourceFile")?.count ?? 0}` +
        (topRpc ? ` topRpc={${topRpc}}` : "") +
        `\n`,
    );
}
if (profileEnabled) {
    process.on("exit", _maybePrintStats);
}

// ── tsgo toPath canonicalization ──
// A single logical file can be materialized several ways (host / light /
// diagnostic / full / tsgo-backed). They must agree on the canonical program
// path key, because BuilderState fileInfos is keyed by it. We guarantee that
// structurally rather than by runtime cross-checking: every materialization is
// fed the same resolveHostFileName-normalized host name, and its path is derived
// through canonicalSourceFilePath (which mirrors tsgo's toPath EXACTLY). See the
// _tsgoUseCaseSensitive comment above for why the key rule must match tsgo.
/**
 * @internal Canonical program path key — mirrors tsgo client `toPath` from initialize()
 * EXACTLY: case-fold only when the host is case-insensitive, no normalization.
 * tsgo keys the client's SourceFileCache / fileInfos with this rule; adding normalize()
 * here would diverge from tsgo. Callers MUST pass a resolveHostFileName-
 * normalized (absolute, forward-slash) host name so the key is format-stable
 * across every materialization of the same logical file.
 */
export function canonicalSourceFilePath(filePath: string): Path {
    return ((_tsgoUseCaseSensitive ??= ts.sys.useCaseSensitiveFileNames) ? filePath : ts.toFileNameLowerCase(filePath)) as Path;
}

// ── Enum remapping: tsgo enum values → fork enum values, generated BY NAME ──
// The fork and tsgo enums (SyntaxKind, NodeFlags, ObjectFlags, …) assign
// DIFFERENT numeric values to most members. Any raw tsgo value handed to JS
// consumers (typescript-estree / @typescript-eslint rules) without translation
// is silently wrong. Rather than hand-maintained numeric tables, every
// tsgo→fork map below is DERIVED AT RUNTIME from the two enum definitions,
// matched by member name. This has three properties we want:
//   • identical enums produce an identity map automatically — the no-op case
//     needs no special-casing (e.g. ModifierFlags is left untouched);
//   • a submodule bump that shifts values is absorbed with zero code edits;
//   • the tools/check-enum-remap.mjs CI guard asserts the boundary stays
//     complete (divergent + exposed enums must be remapped here or exempt).
//
// Sources at runtime:
//   • fork enums — the runtime enum objects. The fork
//     compiles with preserveConstEnums, so SyntaxKind/NodeFlags/ObjectFlags
//     exist as name→value objects (the same objects Debug.format* reads);
//   • tsgo enums — the client package's generated enum modules (enums/*).

type RemappedEnum = "SyntaxKind" | "NodeFlags" | "ObjectFlags" | "SignatureFlags" | "CheckFlags";
// Const enums: the type checker lets no expression take one whole, although preserveConstEnums keeps their objects.
const forkEnums: Record<RemappedEnum, Record<string, number | undefined>> = {
    SyntaxKind: (ts as any).SyntaxKind,
    NodeFlags: (ts as any).NodeFlags,
    ObjectFlags: (ts as any).ObjectFlags,
    SignatureFlags: (ts as any).SignatureFlags,
    CheckFlags: (ts as any).CheckFlags,
};

function loadTsgoEnum(name: RemappedEnum): Record<string, number> {
    const path = require("path") as typeof import("path");
    return require(path.join(getNativePreviewDir(), "enums", `${name[0].toLowerCase()}${name.slice(1)}.js`))[name];
}

/** The members that only TypeScript 7 has: what they are for the fork, or `undefined` for nothing. */
const tsgoOnlyMembers: Record<RemappedEnum, Record<string, string | undefined>> = {
    SyntaxKind: {
        EndOfFile: "EndOfFileToken",
        // `import source x from`
        SourceKeyword: "Unknown",
        JSDocUnknownTag: "JSDocTag",
        // The statements that TypeScript 7 makes of `@typedef`, `@callback` and `@import`.
        JSTypeAliasDeclaration: "TypeAliasDeclaration",
        JSImportDeclaration: "ImportDeclaration",
    },
    NodeFlags: { Reparsed: undefined, HasJSDoc: undefined, PossiblyContainsDeprecatedTag: undefined, ReparserTransformedLiteral: undefined },
    ObjectFlags: { MembersResolved: undefined, FromTypeNode: undefined },
    // Stock has it in SignatureKind.
    SignatureFlags: { Construct: undefined },
    CheckFlags: {
        ContainsWritePublic: undefined,
        ContainsWriteProtected: undefined,
        ContainsWritePrivate: undefined,
        IsDiscriminantComputed: undefined,
        IsDiscriminant: undefined,
        IndexSymbol: undefined,
    },
};

/**
 * [TypeScript 7's value, the fork's] for each member, matched by name. The first name of a value is its member, the
 * later ones are aliases (`FirstX`, `LastX`, a bit with a second meaning). Of flags, the single bits.
 */
function enumPairs(name: RemappedEnum, single: (value: number) => boolean): Map<number, number> {
    const pairs = new Map<number, number>();
    for (const [member, value] of Object.entries(loadTsgoEnum(name))) {
        if (typeof value !== "number" || pairs.has(value) || !single(value)) continue;
        const forkMember = member in tsgoOnlyMembers[name] ? tsgoOnlyMembers[name][member] : member;
        const forkValue = forkMember === undefined ? 0 : forkEnums[name][forkMember];
        if (forkValue === undefined) throw new Error(`TypeScript 7's ${name}.${member} has no counterpart: add it to tsgoOnlyMembers`);
        pairs.set(value, forkValue);
    }
    return pairs;
}

// Distinct flags values are few, so a memo keeps the cost of a read to one lookup.
function flagsRemap(name: RemappedEnum): (tsgoFlags: number) => number {
    const memo = new Map<number, number>();
    let pairs: Map<number, number> | undefined;
    return tsgoFlags => {
        let flags = memo.get(tsgoFlags);
        if (flags === undefined) {
            flags = 0;
            for (const [bit, forkBit] of pairs ??= enumPairs(name, value => value > 0 && (value & (value - 1)) === 0)) if (tsgoFlags & bit) flags |= forkBit;
            memo.set(tsgoFlags, flags);
        }
        return flags;
    };
}

const remapNodeFlags = flagsRemap("NodeFlags");
const remapObjectFlags = flagsRemap("ObjectFlags");
const remapSignatureFlags = flagsRemap("SignatureFlags");
const remapCheckFlags = flagsRemap("CheckFlags");

let _kindRemap: Map<number, number> | undefined;
function remapKind(tsgoKind: number): number {
    return (_kindRemap ??= enumPairs("SyntaxKind", () => true)).get(tsgoKind)!;
}

/**
 * TypeScript 7.1 parses what a type refers to in `implements X` and in an
 * interface's `extends X`, and in the tags `@extends X` and `@implements X`, as a TypeReference (`typeName`, a QualifiedName for
 * `A.B`); stock's node there is an ExpressionWithTypeArguments (`expression`,
 * a PropertyAccessExpression for `A.B`), as it still is in both for a class's
 * `extends`. The texts, ranges, children and their order are the same, so the
 * same RemoteNode answers under stock's kind and property names; handles sent
 * to Go carry the node's index and `_rawKind` and do not change. The kind is
 * also what maps a host node to its tsgo node (nodeWithSpan), so
 * without this an open file's heritage type found the wrong node.
 */
function patchHeritageTypeShape(prototype: any): void {
    const { TypeReference, QualifiedName, HeritageClause, JSDocAugmentsTag, JSDocImplementsTag } = loadTsgoEnum("SyntaxKind");
    const isHeritageType = (node: any): boolean => node._rawKind === TypeReference && ts.contains([HeritageClause, JSDocAugmentsTag, JSDocImplementsTag], node.parent?._rawKind);
    const isHeritageQualifiedName = (node: any): boolean => {
        if (node._rawKind !== QualifiedName) return false;
        let parent = node.parent;
        while (parent?._rawKind === QualifiedName) parent = parent.parent;
        return !!parent && isHeritageType(parent);
    };
    const patchGetter = (name: string, get: (node: any, value: any) => any) => {
        let owner = prototype;
        while (!Object.getOwnPropertyDescriptor(owner, name)) owner = Object.getPrototypeOf(owner);
        const original = Object.getOwnPropertyDescriptor(owner, name)!.get!;
        Object.defineProperty(owner, name, {
            configurable: true,
            get(this: any) { return get(this, original.call(this)); },
        });
    };
    patchGetter("kind", (node, kind) =>
        kind === SyntaxKind.TypeReference && isHeritageType(node) ? SyntaxKind.ExpressionWithTypeArguments
            : kind === SyntaxKind.QualifiedName && isHeritageQualifiedName(node) ? SyntaxKind.PropertyAccessExpression
            : kind);
    patchGetter("expression", (node, expression) =>
        expression ?? (isHeritageType(node) ? node.typeName : isHeritageQualifiedName(node) ? node.left : undefined));
    patchGetter("name", (node, name) => name ?? (isHeritageQualifiedName(node) ? node.right : undefined));
}

/** `prototype`: the one of the client's files, which are nodes too. */
function patchRemoteNodeKinds(prototype: any): void {
    // Process-global flag: the RemoteNode prototypes are shared across bundles
    // (same require cache), so a second bundle re-wrapping the kind getters
    // would remap SyntaxKind values twice.
    const proc = tnbBridgeProcessState();
    if (proc.kindRemapApplied) return;
    proc.kindRemapApplied = true;

    // Patch the kind getter to remap tsgo→fork kind values for external
    // consumers (lazy-estree, ts.forEachChild, ts.isXxx). tsgo internal
    // methods use _rawKind (patched in node.generated.js) which always
    // returns the raw tsgo kind, so they are unaffected.
    //
    // `operator` (Prefix/PostfixUnaryExpression) and `keywordToken`
    // (MetaProperty) are scalar SyntaxKind token values, not child nodes, and
    // are emitted as raw tsgo kinds just like `kind`. typescript-estree reads
    // them directly (e.g. getTextForTokenKind(node.operator) when converting
    // UpdateExpression); without remapping, the off-by-one tsgo enum makes
    // `++`→`%` (mis-typed as UnaryExpression → no-unused-expressions) and
    // `--`→`++` (wrong-direction UpdateExpression → for-direction). Remap them
    // on whichever proto owns each getter (they live on different prototypes:
    // `kind` on RemoteNodeBase, `operator`/`keywordToken` on RemoteNode).
    const patchKindGetter = (name: string) => {
        let proto: any = prototype;
        while (proto && proto !== Object.prototype) {
            const desc = Object.getOwnPropertyDescriptor(proto, name);
            if (desc?.get) {
                const origGet = desc.get;
                Object.defineProperty(proto, name, {
                    configurable: true,
                    get(this: any) {
                        const v = origGet.call(this);
                        return typeof v === "number" ? remapKind(v) : v;
                    },
                });
                return;
            }
            proto = Object.getPrototypeOf(proto);
        }
    };
    patchKindGetter("kind");
    patchHeritageTypeShape(prototype);
    patchKindGetter("operator");
    patchKindGetter("keywordToken");
    // `token` is a scalar SyntaxKind on HeritageClause (Extends/Implements) and
    // ImportAttributes (Assert/With), emitted as a raw tsgo kind. typescript-
    // estree reads `heritageClause.token === ts.SyntaxKind.ExtendsKeyword` /
    // `ImplementsKeyword` to split a class's superClass vs implements; with the
    // off-by-one tsgo enum the comparison never matches, so both clauses are
    // dropped from the ESTree output.
    patchKindGetter("token");
    // `keyword` (ModuleDeclaration namespace/module) and `phaseModifier`
    // (ImportClause type/defer) are the remaining scalar SyntaxKind getters in
    // the node decoder. They currently return keyword-token kinds that happen
    // to be identical across both enums (so remapKind is a no-op for them), but
    // we remap them anyway: it keeps EVERY exposed SyntaxKind-scalar field
    // boundary-translated, so a future submodule bump that shifts those values
    // can't silently regress. (The check-enum-remap.mjs guard enforces this.)
    patchKindGetter("keyword");
    patchKindGetter("phaseModifier");

    // `node.flags` is a raw tsgo NodeFlags value read off the binary blob (see
    // remapNodeFlags above). Remap it for external consumers; tsgo internal
    // dispatchers read `_rawFlags` (patched in node.generated.ts) so they keep
    // the raw value.
    const { ModuleDeclaration } = loadTsgoEnum("SyntaxKind");
    const patchFlagsGetter = () => {
        let proto: any = prototype;
        while (proto && proto !== Object.prototype) {
            const desc = Object.getOwnPropertyDescriptor(proto, "flags");
            if (desc?.get) {
                const origGet = desc.get;
                Object.defineProperty(proto, "flags", {
                    configurable: true,
                    get(this: any) {
                        const flags = remapNodeFlags(origGet.call(this));
                        if (this._rawKind !== ModuleDeclaration) return flags;
                        // TypeScript 7 has no flags for these; the client's `keyword` is `module` for `declare global`.
                        return flags
                            | (this.parent._rawKind === ModuleDeclaration ? NodeFlags.NestedNamespace : 0)
                            | (this.keyword === SyntaxKind.NamespaceKeyword ? NodeFlags.Namespace :
                                this.name.kind === SyntaxKind.Identifier && this.name.text === "global" ? NodeFlags.GlobalAugmentation : 0);
                    },
                });
                return;
            }
            proto = Object.getPrototypeOf(proto);
        }
    };
    patchFlagsGetter();
}

/** Stock token walks (getTokenAtPosition, getTouchingPropertyName ← FAR keyword
 * references, formatting) read getChildren/getFirstToken/getLastToken. The
 * client's own versions synthesize tokens and syntax lists with tsgo's kinds
 * and test `kind` — fork-remapped on RemoteNode — against tsgo's SyntaxKind,
 * so stock saw mislabeled children (an interface's member list as a JSDoc
 * tag) and missed every keyword inside a member's JSDoc. installRemoteNodeTraversalHooks
 * replaces them with walks over fork kinds. */
// jsDoc memo per RemoteNode instance (immutable per blob generation). The
// vendored getter walks the node's whole child chain — JSDoc is encoded
// trailing by the Go encoder — so repeat token walks re-scanned it per call.
// canHaveJSDoc (stock's own kind predicate) gates the scan: kinds that can
// never carry JSDoc skip it in O(1).
function tnbJsDocOf(node: any): any[] | undefined {
    if (!canHaveJSDoc(node)) return undefined;
    // canHaveJSDoc narrows `node` to HasJSDoc; the memo is an ad-hoc field.
    const anyNode: any = node;
    if ("__tnbJsDocMemo" in anyNode) return anyNode.__tnbJsDocMemo;
    const jd = anyNode.jsDoc;
    anyNode.__tnbJsDocMemo = jd;
    return jd;
}
/** A module of the client, by its path in `dist`. */
function requireClientModule(...path: string[]): any {
    return require((require("path") as typeof import("path")).join(getNativePreviewDir(), "dist", ...path));
}
function installRemoteNodeTraversalHooks(s: any): void {
    const proc = tnbBridgeProcessState();
    if (proc.remoteNodeTraversalPatched) return;
    const { RemoteNode, RemoteSourceFile } = requireClientModule("api", "node", "node.js");
    if (!RemoteNode?.prototype || typeof RemoteNode.prototype.forEachChild !== "function") return;
    // Stock's binder puts the symbol of a declaration on its node; Go's binder has it.
    definePublicSymbol(RemoteNode.prototype, "symbol", function () { return s.getSymbol(this); });
    definePublicSymbol(RemoteNode.prototype, "localSymbol", function () { return s.getLocalSymbol(this); });
    // Stock nodes are plain objects: jsDoc is a writable field that stock
    // code lazy-initializes with `node.jsDoc ??= []` (services/jsDoc, e.g.
    // tsdown's d.ts emit). The vendored RemoteNode getter recomputes per read
    // and has no setter, so the assignment crashes with "only a getter".
    // Cache the assigned value like stock's field would, and keep the
    // tnbJsDocOf memo in sync.
    const jsDocDesc = Object.getOwnPropertyDescriptor(RemoteNode.prototype, "jsDoc");
    if (jsDocDesc?.get && !jsDocDesc.set) {
        Object.defineProperty(RemoteNode.prototype, "jsDoc", {
            configurable: true,
            get(this: any) {
                return "__tnbJsDocAssigned" in this ? this.__tnbJsDocAssigned : jsDocDesc.get!.call(this);
            },
            set(this: any, v: any) {
                this.__tnbJsDocAssigned = v;
                this.__tnbJsDocMemo = v;
            },
        });
    }
    defineProtoMethod(RemoteNode.prototype, "getChildren", function (this: any, _sourceFile?: any) {
        // Token walks (getTokenAtPosition ← FAR keyword references) descend
        // from the SourceFile root per candidate, re-walking the same upper
        // nodes thousands of times per file; memoize per RemoteNode instance
        // (immutable per blob generation).
        if (this.__tnbChildrenMemo) return this.__tnbChildrenMemo;
        // Stock getChildren includes jsDoc children (forEachChild does
        // not) — FAR follows {@link} references inside JSDoc comments
        // (sim-nav lib.es2015.iterable {@link Iterator} cluster, #6).
        const jd = tnbJsDocOf(this);
        const children: any[] = jd ? [...jd] : [];
        const jsDocCount = children.length;
        // RemoteNode.forEachChild stops when the visitor returns truthy;
        // Array.push does, so token walks must not return push's length.
        this.forEachChild((child: any) => { children.push(child); });
        // Stock children include the leading operator keyword token of
        // TypeQuery (`typeof x`)/TypeOperator (`keyof T`)/InferType
        // (`infer U`); tsgo encodes the operator as a scalar (or implies
        // it from the node kind) and emits no child token, so token
        // walks (getTokenAtPosition ← FAR keyword references) can never
        // land on the keyword and typeof refs vanish from lib files
        // (sim-nav typeof-keyword cluster, issue #6). Synthesize it.
        // Position order is jsDoc < keyword < real children; the
        // token's pos is the parent's (first-child convention), so it
        // must sit after jsDoc to keep child ends ascending for
        // getTokenAtPosition's binary search.
        const kwKind = tnbLeadingKeywordKind(this);
        if (kwKind !== undefined) {
            const token = tnbSynthesizeKeywordToken(this, kwKind);
            if (token) children.splice(jsDocCount, 0, token);
        }
        this.__tnbChildrenMemo = children;
        return children;
    });
    defineProtoMethod(RemoteNode.prototype, "getFirstToken", function (this: any, sourceFile?: any) {
        const children = this.getChildren(sourceFile);
        if (!children.length) return undefined;
        for (const child of children) {
            if (child.kind < SyntaxKind.FirstJSDocNode || child.kind > SyntaxKind.LastJSDocNode) {
                return child.kind < SyntaxKind.FirstNode
                    ? child
                    : child.getFirstToken?.(sourceFile);
            }
        }
        return undefined;
    });
    defineProtoMethod(RemoteNode.prototype, "getLastToken", function (this: any, sourceFile?: any) {
        const children = this.getChildren(sourceFile);
        const child = children[children.length - 1];
        if (!child) return undefined;
        return child.kind < SyntaxKind.FirstNode
            ? child
            : child.getLastToken?.(sourceFile);
    });
    defineProtoMethod(RemoteNode.prototype, "getChildCount", function (this: any, sourceFile?: any) {
        return this.getChildren(sourceFile).length;
    });
    // RemoteNode.getStart delegates to the vendored getTokenPosOfNode,
    // which classifies `node.kind` against TSGO SyntaxKind — but `kind`
    // is the fork-remapped getter (patchRemoteNodeKinds), and fork
    // StringLiteral(11) collides with tsgo JsxText(11). String literals
    // then take the JsxText branch (stopAtComments=true), so a literal
    // whose leading trivia contains a comment (e.g. a string-literal
    // property name preceded by JSDoc) gets a getStart INSIDE the comment
    // — references on such lib declarations report the comment line
    // (sim-nav loc-set-mismatch cluster). Re-implement getStart with
    // _rawKind/rawFlags checks (issue #6).
    const astMod = requireClientModule("ast", "index.js");
    const { skipTrivia, isJSDocNodeKind, SyntaxKind: TsgoSyntaxKind, NodeFlags: TsgoNodeFlags } = astMod;
    const getTokenPosRaw = (node: any, sourceFile: any, includeJSDoc: boolean | undefined): number => {
        // nodeIsMissing
        if (node.pos === node.end && node.pos >= 0 && node._rawKind !== TsgoSyntaxKind.EndOfFile) {
            return node.pos;
        }
        if (isJSDocNodeKind(node._rawKind) || node._rawKind === TsgoSyntaxKind.JsxText) {
            return skipTrivia(sourceFile.text, node.pos, /*stopAfterLineBreak*/ false, /*stopAtComments*/ true);
        }
        if (includeJSDoc && node.jsDoc && node.jsDoc.length > 0) {
            return getTokenPosRaw(node.jsDoc[0], sourceFile, /*includeJSDoc*/ false);
        }
        return skipTrivia(sourceFile.text, node.pos, /*stopAfterLineBreak*/ false, /*stopAtComments*/ false, /*inJSDoc*/ !!(node._rawFlags & TsgoNodeFlags.JSDoc));
    };
    RemoteNode.prototype.getStart = function (this: any, sourceFile?: any, includeJsDocComment?: boolean): number {
        return getTokenPosRaw(this, sourceFile ?? this.getSourceFile(), includeJsDocComment);
    };
    // tsgo names TypeParameterDeclaration's default `defaultType` (`default`
    // is a Go keyword); stock consumers read `.default` (emitter's
    // emitTypeParameter prints `= D`, services read it for defaults).
    // Alias it at the boundary so decoded nodes keep the stock shape.
    if (!Object.getOwnPropertyDescriptor(RemoteNode.prototype, "default")) {
        Object.defineProperty(RemoteNode.prototype, "default", {
            configurable: true,
            get(this: any) { return this.defaultType; },
        });
    }
    // tsgo's AST stores the question-mark token as `postfixToken` on some
    // node kinds (PropertySignature/Declaration, Parameter, Method*,
    // MappedTypeNode, NamedTupleMember) while stock's display machinery
    // (emitter, symbolDisplay, textChanges) reads `questionToken` — which
    // the vendored getter resolves only for Go fields literally named
    // "questionToken" (e.g. ConditionalExpression). Fall back to
    // `postfixToken` when the native lookup misses, so reused declaration
    // nodes print `?` — quickinfo reusing a tsgo-materialized declaration
    // dropped optionality without it (issue #4).
    const questionTokenDesc = Object.getOwnPropertyDescriptor(RemoteNode.prototype, "questionToken");
    const origQuestionTokenGet = questionTokenDesc?.get;
    if (origQuestionTokenGet) {
        Object.defineProperty(RemoteNode.prototype, "questionToken", {
            configurable: true,
            get(this: any) {
                return origQuestionTokenGet.call(this) ?? this.postfixToken;
            },
        });
    }
    // tsgo names the list of ImportAttributes `attributes`, stock `elements`.
    const origElementsGet = Object.getOwnPropertyDescriptor(RemoteNode.prototype, "elements")?.get;
    if (origElementsGet) {
        Object.defineProperty(RemoteNode.prototype, "elements", {
            configurable: true,
            get(this: any) {
                return this.kind === SyntaxKind.ImportAttributes ? this.attributes : origElementsGet.call(this);
            },
        });
    }
    installJSDocFieldNames(RemoteNode.prototype);
    // Boundary invariant: file names visible to JS consumers are host
    // paths. RemoteSourceFile.fileName reads the wire string, which is
    // bundled:///libs/lib.*.d.ts for tsgo's embedded libs — leaking that
    // into e.g. DefinitionInfo.fileName crashes tsserver span mapping
    // (goto definition on lib members). This getter is the blob transport's
    // wireFileNameToHost decode point (see tsgoLibPaths); the JSON and arena
    // transports normalize at their own payload boundaries. RPC identity is
    // unaffected: node ids embed sourceFile.path (raw wire path), and
    // tsgo-facing lookups renormalize via toTsgoFileName.
    const fileNameDesc = RemoteSourceFile?.prototype
        && Object.getOwnPropertyDescriptor(RemoteSourceFile.prototype, "fileName");
    if (fileNameDesc?.get) {
        const rawGet = fileNameDesc.get;
        Object.defineProperty(RemoteSourceFile.prototype, "fileName", {
            configurable: true,
            get(this: any) { return wireFileNameToHost(rawGet.call(this)); },
        });
    }
    // services SourceFileObject.getNamedDeclarations — navto (and FAR's
    // getDeclarationOfName) call it on EVERY program source file. Bundled
    // libs are RemoteSourceFiles, so the method must exist here; the result
    // holds RemoteNode handles (cheap) instead
    // of a host AST. Mirror of services.ts computeNamedDeclarations, but
    // traversal uses the RemoteNode-native forEachChild (the stock
    // ts.forEachChild per-kind property reader works too, native is one
    // hop).
    if (RemoteSourceFile?.prototype && typeof RemoteSourceFile.prototype.getNamedDeclarations !== "function") {
        RemoteSourceFile.prototype.getNamedDeclarations = function (this: any) {
            if (!this.namedDeclarations) {
                this.namedDeclarations = tnbComputeNamedDeclarations(this);
            }
            return this.namedDeclarations;
        };
    }
    proc.remoteNodeTraversalPatched = true;
}

/** The fields of JSDoc nodes that TypeScript 7 has under another name. All others have stock's (tools/triage-remote-ast-shape has every tag). */
function installJSDocFieldNames(proto: object): void {
    const nameOf = Object.getOwnPropertyDescriptor(proto, "name")!.get!;
    const isNamedType = (node: any) => node.kind === SyntaxKind.JSDocTypedefTag || node.kind === SyntaxKind.JSDocCallbackTag;
    const fields: Record<string, (node: any) => any> = {
        // `@extends`, `@implements`
        class: node => node.className,
        // They are not a list there: every tag is a child of its own.
        jsDocPropertyTags: node => {
            if (node.kind !== SyntaxKind.JSDocTypeLiteral) return undefined;
            const tags: any = [];
            node.forEachChild((tag: any) => { tags.push(tag); });
            return ts.setTextRangePosEnd(tags, -1, -1);
        },
        // `@typedef {string} Outer.Inner`: TypeScript 7 has only the whole name.
        fullName: node => isNamedType(node) ? nameOf.call(node) : undefined,
        name: node => {
            let name = nameOf.call(node);
            if (!name) return node.kind === SyntaxKind.JSDocSeeTag ? node.nameExpression : undefined;
            if (isNamedType(node)) while (ts.isModuleDeclaration(name)) name = name.body;
            return name;
        },
    };
    for (const [name, get] of Object.entries(fields)) {
        Object.defineProperty(proto, name, {
            configurable: true,
            get(this: any) {
                return get(this);
            },
        });
    }
}

/** Keyword kind of the leading token that stock exposes as a child but tsgo does not. */
function tnbLeadingKeywordKind(node: any): number | undefined {
    switch (node.kind) {
        case SyntaxKind.TypeQuery:
            return SyntaxKind.TypeOfKeyword;
        case SyntaxKind.InferType:
            return SyntaxKind.InferKeyword;
        case SyntaxKind.TypeOperator: {
            // `operator` is remapped to fork kinds by patchRemoteNodeKinds.
            const op = node.operator;
            return typeof op === "number" ? op : undefined;
        }
        // The references of a module include the `export` of its `export =`: "Go to implementations" of the module's name asks for it.
        case SyntaxKind.ExportAssignment:
            return SyntaxKind.ExportKeyword;
    }
    return undefined;
}

/** Minimal token-node for a leading operator keyword — mirrors stock's first-child token shape. */
function tnbSynthesizeKeywordToken(parent: any, kind: number): any | undefined {
    const text = ts.tokenToString(kind);
    if (!text) return undefined;
    const start = parent.getStart();
    const end = start + text.length;
    return {
        kind,
        pos: parent.pos,
        end,
        parent,
        flags: 0,
        getStart: () => start,
        getEnd: () => end,
        getWidth: () => text.length,
        getFullStart: () => parent.pos,
        getFullWidth: () => end - parent.pos,
        getChildren: () => [],
        forEachChild: () => undefined,
        getChildCount: () => 0,
        getSourceFile: () => parent.getSourceFile?.(),
        getText: () => text,
        getFullText: () => text,
    };
}

/** services.ts computeNamedDeclarations over a RemoteNode tree (compiler-layer helpers only). */
function tnbComputeNamedDeclarations(sourceFile: any): Map<string, any[]> {
    const result = new Map<string, any[]>();
    sourceFile.forEachChild(visit);
    return result;

    function addDeclaration(declaration: any): void {
        const name = getDeclarationName(declaration);
        if (name) {
            const declarations = result.get(name);
            if (declarations) declarations.push(declaration);
            else result.set(name, [declaration]);
        }
    }

    function getDeclarations(name: string): any[] {
        let declarations = result.get(name);
        if (!declarations) {
            result.set(name, declarations = []);
        }
        return declarations;
    }

    function getNameFromPropertyName(name: any): string | undefined {
        return name.kind === SyntaxKind.ComputedPropertyName
            ? (ts.isStringOrNumericLiteralLike(name.expression) ? name.expression.text : undefined)
            : ts.isPrivateIdentifier(name) ? ts.idText(name) : ts.getTextOfIdentifierOrLiteral(name);
    }

    function getDeclarationName(declaration: any): string | undefined {
        const name = ts.getNonAssignedNameOfDeclaration(declaration);
        return name && (ts.isComputedPropertyName(name) && ts.isPropertyAccessExpression(name.expression) ? (name.expression.name as any).text
            : ts.isPropertyName(name) ? getNameFromPropertyName(name) : undefined);
    }

    function forEachChildOf(node: any): void {
        // RemoteNode.forEachChild short-circuits on a truthy visitor return;
        // visit returns void, so a bare pass-through is safe.
        node.forEachChild(visit);
    }

    function visit(node: any): void {
        switch (node.kind) {
            case SyntaxKind.FunctionDeclaration:
            case SyntaxKind.FunctionExpression:
            case SyntaxKind.MethodDeclaration:
            case SyntaxKind.MethodSignature: {
                const declarationName = getDeclarationName(node);
                if (declarationName) {
                    const declarations = getDeclarations(declarationName);
                    const lastDeclaration = declarations[declarations.length - 1];
                    // Check whether this declaration belongs to an "overload group".
                    // Stock compares the symbols; here each is a request, and the default library has thousands.
                    if (lastDeclaration && node.parent === lastDeclaration.parent && ts.isStatic(node) === ts.isStatic(lastDeclaration)) {
                        // Overwrite the last declaration if it was an overload
                        // and this one is an implementation.
                        if (node.body && !lastDeclaration.body) {
                            declarations[declarations.length - 1] = node;
                        }
                    }
                    else {
                        declarations.push(node);
                    }
                }
                forEachChildOf(node);
                break;
            }

            case SyntaxKind.ClassDeclaration:
            case SyntaxKind.ClassExpression:
            case SyntaxKind.InterfaceDeclaration:
            case SyntaxKind.TypeAliasDeclaration:
            case SyntaxKind.EnumDeclaration:
            case SyntaxKind.ModuleDeclaration:
            case SyntaxKind.ImportEqualsDeclaration:
            case SyntaxKind.ExportSpecifier:
            case SyntaxKind.ImportSpecifier:
            case SyntaxKind.ImportClause:
            case SyntaxKind.NamespaceImport:
            case SyntaxKind.GetAccessor:
            case SyntaxKind.SetAccessor:
            case SyntaxKind.TypeLiteral:
                addDeclaration(node);
                forEachChildOf(node);
                break;

            case SyntaxKind.Parameter:
                // Only consider parameter properties
                if (!ts.hasSyntacticModifier(node, ModifierFlags.ParameterPropertyModifier)) {
                    break;
                }
            // falls through

            case SyntaxKind.VariableDeclaration:
            case SyntaxKind.BindingElement: {
                if (ts.isBindingPattern(node.name)) {
                    forEachChildOf(node.name);
                    break;
                }
                if (node.initializer) {
                    visit(node.initializer);
                }
            }
            // falls through

            case SyntaxKind.EnumMember:
            case SyntaxKind.PropertyDeclaration:
            case SyntaxKind.PropertySignature:
                addDeclaration(node);
                break;

            case SyntaxKind.ExportDeclaration:
                // Handle named exports case e.g.:
                //    export {a, b as B} from "mod";
                if (node.exportClause) {
                    if (ts.isNamedExports(node.exportClause)) {
                        for (const element of node.exportClause.elements ?? []) visit(element);
                    }
                    else {
                        visit(node.exportClause.name);
                    }
                }
                break;

            case SyntaxKind.ImportDeclaration: {
                const importClause = node.importClause;
                if (importClause) {
                    // Handle default import case e.g.:
                    //    import d from "mod";
                    if (importClause.name) {
                        addDeclaration(importClause.name);
                    }
                    if (importClause.namedBindings) {
                        if (importClause.namedBindings.kind === SyntaxKind.NamespaceImport) {
                            // Handle namespace import case e.g.:
                            //    import * as ns from "mod";
                            addDeclaration(importClause.namedBindings);
                        }
                        else {
                            // Handle named imports case e.g.:
                            //    import {a, b as B} from "mod";
                            for (const element of importClause.namedBindings.elements ?? []) visit(element);
                        }
                    }
                }
                break;
            }

            case SyntaxKind.BinaryExpression:
                if (ts.getAssignmentDeclarationKind(node) !== 0 /* AssignmentDeclarationKind.None */) {
                    addDeclaration(node);
                }
            // falls through

            default:
                forEachChildOf(node);
        }
    }
}

// ── Thin tsgo-backed Program ──
// Replaces the full TS createProgram pipeline with a lightweight object that
// delegates source files + type checking to tsgo. Skips file resolution,
// module resolution, source-file creation, and path processing (~576ms on
// self-lint). tsgo resolves files from the tsconfig; host content is fed via
// overlay RPC so tsgo doesn't double-read from disk.

// Wire (flat) → stock (nested) span mapping for the LS nav bridge results.

/** @internal — LS bridge entry for services-layer interception (issue #12 batch 2). */
/** The project to ask about a file: that of the program with the texts that the host has now. */
function syncedProjectForQuery(program: any): TsgoSync.Project {
    program.__tnbSyncOverlay();
    return program.getTypeChecker().__tnbProject();
}

/** The bridge's language-service methods: scoped to a project's snapshot, asked about one file. */
type LsFileMethod = { [K in TsgoSync.ProjectScopedMethod]: TsgoApiMethodInfo[K]["params"] extends { file: TsgoSync.DocumentIdentifier; } ? K : never }[TsgoSync.ProjectScopedMethod];

/** @internal */
export function tsgoLsApiRequest<K extends LsFileMethod>(program: any, method: K, params: Omit<TsgoApiMethodInfo[K]["params"], "snapshot" | "project"> & { file: string; }): TsgoApiMethodInfo[K]["result"] {
    const proj = syncedProjectForQuery(program);
    return proj.request(method, { ...params, file: toTsgoFileName(params.file) });
}

/** @internal — Go-computed stock-shaped RenameInfo (issue #12 batch 2). */
export function tsgoGetRenameInfo(program: any, fileName: string, position: number, preferences: any): any {
    const info = tsgoLsApiRequest(program, "getRenameInfo", {
        file: fileName,
        position,
        ...(preferences?.allowRenameOfImportPath !== undefined ? { allowRenameOfImportPath: preferences.allowRenameOfImportPath } : {}),
        ...(preferences?.providePrefixAndSuffixTextForRename !== undefined ? { providePrefixAndSuffixTextForRename: preferences.providePrefixAndSuffixTextForRename } : {}),
    });
    if (info.fileToRename === undefined) return info;
    const fileToRename = wireFileNameToHost(info.fileToRename);
    return { ...info, fileToRename, displayName: fileToRename };
}

/** @internal — Go-computed stock-shaped rename locations (issue #12 batch 2). */
export function tsgoGetEditsForRename(program: any, fileName: string, position: number, findInStrings: boolean, findInComments: boolean, preferences: any): any {
    const r = tsgoLsApiRequest(program, "getEditsForRename", {
        file: fileName,
        position,
        findInStrings,
        findInComments,
        providePrefixAndSuffixTextForRename: !!preferences?.providePrefixAndSuffixTextForRename,
        quotePreference: preferences?.quotePreference,
    });
    if (r == null) return undefined;
    return r.map((e: any) => ({
        ...lsNavDocumentSpanToStock(e),
        ...(e.prefixText !== undefined ? { prefixText: e.prefixText } : {}),
        ...(e.suffixText !== undefined ? { suffixText: e.suffixText } : {}),
    }));
}

/** @internal — LS bridge entry for services-layer interception (issue #12 batch 2). */
export function tsgoGetSignatureHelp(program: any, fileName: string, position: number, triggerReason: any): any {
    const kind = triggerReason?.kind;
    return tsgoLsApiRequest(program, "signatureHelp", {
        file: fileName,
        position,
        ...(typeof kind === "string" ? { triggerReason: kind } : {}),
    }) ?? undefined;
}

/**
 * Stock's format settings and preferences as TypeScript 7 takes them:
 * lsutil.UserPreferences decodes stock's names from an `unstable` section
 * (UnmarshalJSONFrom); its generated type names only the parsed fields.
 */
function toTsgoUserPreferences(preferences: any, formatOptions: any): TsgoSync.UserPreferences {
    return {
        unstable: {
            ...formatOptions,
            ...preferences,
            // Absent is off in stock and on in TypeScript 7.
            includeCompletionsForModuleExports: !!preferences?.includeCompletionsForModuleExports,
            includeCompletionsForImportStatements: !!preferences?.includeCompletionsForImportStatements,
        },
    } as TsgoSync.UserPreferences;
}

/** Go makes the auto-imports anew for a request that finds them out of date: what the host's watchers tell has to be there before. */
function withAutoImports<T>(program: any, request: () => T): T {
    const watch = getProgramContext(program)?.lookupWatch;
    return watch ? watch.withAutoImports(request) : request();
}

/** @internal — Go-computed stock-shaped CompletionInfo (issue #12 batch 2). */
export function tsgoGetCompletionsAtPosition(program: any, host: { getPackageJsonAutoImportProvider?(): unknown; }, fileName: string, position: number, preferences: any, triggerCharacter: string | undefined, includeSymbol: boolean | undefined, formatOptions: any): any {
    const { proj, r } = withAutoImports(program, () => {
        const proj = syncedProjectForQuery(program);
        const r = proj.request("getCompletionsAtPosition", {
            file: toTsgoFileName(fileName),
            position,
            ...(triggerCharacter != null ? { triggerCharacter } : {}),
            ...(includeSymbol ? { includeSymbol } : {}),
            ...(preferences.includeCompletionsWithSnippetText ? { snippetText: true } : {}),
            ...(preferences.useLabelDetailsInCompletionEntries ? { labelDetails: true } : {}),
            ...(preferences.includePackageJsonAutoImports === "off" ? { programModulesOnly: true } : {}),
            preferences: toTsgoUserPreferences(preferences, formatOptions),
        });
        return { proj, r };
    });
    if (r == null) return undefined;
    // An isPackageJsonImport entry sends stock's details path to the host's
    // package.json auto-import provider. A host without one (the provider's
    // dependency cap, a plain language-service host) offers no such candidate
    // in stock, and its details would read the absent provider.
    const entries: any[] = r.entries ?? [];
    const withoutProvider = entries.some(e => e.isPackageJsonImport) && !host.getPackageJsonAutoImportProvider?.();
    return {
        ...(r.flags !== undefined ? { flags: r.flags } : {}),
        isGlobalCompletion: r.isGlobalCompletion,
        isMemberCompletion: r.isMemberCompletion,
        isNewIdentifierLocation: r.isNewIdentifierLocation,
        ...(r.isIncomplete ? { isIncomplete: true } : {}),
        ...(r.optionalSpanStart !== undefined ? { optionalReplacementSpan: { start: r.optionalSpanStart, length: r.optionalSpanLength } } : {}),
        entries: (withoutProvider ? entries.filter(e => !e.isPackageJsonImport) : entries).map((e: any) => ({
            name: e.name,
            kind: e.elementKind,
            kindModifiers: e.kindModifiers ?? "",
            sortText: e.sortText,
            ...(e.insertText !== undefined ? { insertText: e.insertText } : {}),
            ...(e.filterText !== undefined ? { filterText: e.filterText } : {}),
            ...(e.replacementStart !== undefined ? { replacementSpan: { start: e.replacementStart, length: e.replacementLength } } : {}),
            // As in stock: `.`, `,` and `;` are part of a string and of a word that is only a guess.
            ...(e.elementKind === "string" || e.elementKind === "warning" ? { commitCharacters: [] } : {}),
            ...(e.elementKind === "warning" ? { isFromUncheckedFile: true } : {}),
            ...(e.data !== undefined ? { data: e.data } : {}),
            ...(e.symbol !== undefined ? { symbol: (proj as TnbFacadeProject).__tnbTypeChecker.__tnbPublicSymbols(objectRegistryOf(proj.checker).getOrCreateSymbol(e.symbol)) } : {}),
            ...(e.hasAction ? { hasAction: true } : {}),
            ...(e.source !== undefined ? { source: e.source } : {}),
            ...(e.sourceDisplay !== undefined ? { sourceDisplay: e.sourceDisplay } : {}),
            ...(e.isPackageJsonImport ? { isPackageJsonImport: true } : {}),
            ...(e.isRecommended ? { isRecommended: true } : {}),
            ...(e.isSnippet ? { isSnippet: true } : {}),
            ...(e.labelDetails !== undefined ? { labelDetails: e.labelDetails } : {}),
        })),
        defaultCommitCharacters: r.defaultCommitCharacters,
    };
}

/** @internal — the imports that resolve the unresolved name at `position`, the preferred one first. */
export function tsgoGetImportFixes(program: any, fileName: string, position: number, preferences: any, formatOptions: any): TsgoApiMethodInfo["getImportFixes"]["result"] {
    return withAutoImports(program, () => tsgoLsApiRequest(program, "getImportFixes", { file: fileName, position, preferences: toTsgoUserPreferences(preferences, formatOptions) }));
}

function lsNavDocumentSpanToStock(s: any): any {
    return {
        // THE normalization point for every LS-nav wire payload: arena
        // records (readDefinitionInfo/readReferenceEntry stay mechanical)
        // funnel through here, so their fileName fields cross
        // wireFileNameToHost exactly once. New LS-nav methods must reuse this
        // converter rather than re-decoding spans.
        fileName: wireFileNameToHost(s.fileName),
        textSpan: { start: s.start, length: s.length },
        ...(s.contextStart !== undefined ? { contextSpan: { start: s.contextStart, length: s.contextLength } } : {}),
    };
}

function lsNavDefinitionToStock(d: any): any {
    if (d == null) return d;
    return {
        ...lsNavDocumentSpanToStock(d),
        kind: d.kind,
        name: d.name,
        containerKind: d.containerKind,
        containerName: d.containerName,
        ...(d.displayParts !== undefined ? { displayParts: d.displayParts } : {}),
        ...(d.unverified !== undefined ? { unverified: d.unverified } : {}),
        ...(d.isLocal !== undefined ? { isLocal: d.isLocal } : {}),
        ...(d.isAmbient !== undefined ? { isAmbient: d.isAmbient } : {}),
        ...(d.failedAliasResolution !== undefined ? { failedAliasResolution: d.failedAliasResolution } : {}),
    };
}

/** Stock's emitter write: an output that the host cannot write is an error of the emit. False when it was not written. */
function writeOutput(
    write: WriteFileCallback,
    writeErrors: Diagnostic[],
    fileName: string,
    output: { text: string; writeByteOrderMark?: boolean; },
    sourceFiles: readonly SourceFile[] | undefined,
    data: WriteFileCallbackData | undefined,
): boolean {
    const errorsBefore = writeErrors.length;
    write(
        fileName,
        output.text,
        !!output.writeByteOrderMark,
        message => writeErrors.push(ts.createCompilerDiagnostic(ts.Diagnostics.Could_not_write_file_0_Colon_1, fileName, message)),
        sourceFiles,
        data,
    );
    return writeErrors.length === errorsBefore;
}

/**
 * The program's project references as stock's createProgram resolves them
 * (parseProjectReferenceConfigFile), and the release of the command lines only
 * the old program held. tsgo reads the referenced configs itself; these are for
 * the callers of the program: isProgramUptoDate, the watch host's and tsserver's
 * config watches, tsserver's search for the projects of a solution. Resolved
 * while the program is created, a language service's host answers only then.
 */
function resolveProjectReferences(projectReferences: readonly ts.ProjectReference[] | undefined, options: ts.CompilerOptions, host: ts.CompilerHost | undefined) {
    const byPath = new Map<Path, ts.ResolvedProjectReference | undefined>();
    const configFileNames: string[] = [];
    const missing = new Map<Path, string>();
    const toPath = (fileName: string) => canonicalSourceFilePath(resolveHostFileName(fileName, host));
    const resolve = (ref: ts.ProjectReference): ts.ResolvedProjectReference | undefined => {
        const fileName = ts.resolveProjectReferencePath(ref);
        const path = toPath(fileName);
        if (byPath.has(path)) return byPath.get(path);
        byPath.set(path, undefined);
        configFileNames.push(fileName);
        const compilerHost = host ??= ts.createCompilerHost(options);
        let commandLine: ts.ParsedCommandLine | undefined;
        if (compilerHost.getParsedCommandLine) {
            commandLine = compilerHost.getParsedCommandLine(fileName);
        }
        else {
            const configFile = compilerHost.getSourceFile(fileName, ts.ScriptTarget.JSON) as ts.TsConfigSourceFile | undefined;
            commandLine = configFile && ts.parseJsonSourceFileConfigFileContent(configFile, ts.parseConfigHostFromCompilerHostLike(compilerHost), ts.getDirectoryPath(resolveHostFileName(fileName, compilerHost)), /*existingOptions*/ undefined, fileName);
        }
        if (!commandLine) {
            missing.set(path, fileName);
            return undefined;
        }
        const sourceFile = ts.Debug.checkDefined(commandLine.options.configFile);
        configFileNames.push(...sourceFile.extendedSourceFiles ?? []);
        sourceFile.fileName = sourceFile.originalFileName = fileName;
        sourceFile.path = sourceFile.resolvedPath = path;
        const resolved: ts.ResolvedProjectReference = { commandLine, sourceFile };
        byPath.set(path, resolved);
        if (options.configFile !== sourceFile) resolved.references = commandLine.projectReferences?.map(resolve);
        return resolved;
    };
    const resolved = projectReferences?.map(resolve);
    // Stock's mapSourceFileToResolvedRef and mapOutputFileToResolvedRef.
    const redirects = ts.memoize(() => {
        const fromSource = new Map<Path, ts.ResolvedRefAndOutputDts>();
        const fromOutput = new Map<Path, ts.ResolvedRefAndSource>();
        byPath.forEach(resolvedRef => {
            if (!resolvedRef || resolvedRef.sourceFile === options.configFile) return;
            const { commandLine } = resolvedRef;
            const ignoreCase = !host!.useCaseSensitiveFileNames();
            const outFile = commandLine.options.outFile && ts.changeExtension(commandLine.options.outFile, ts.Extension.Dts);
            if (outFile) fromOutput.set(toPath(outFile), { resolvedRef });
            const getCommonSourceDirectory = ts.memoize(() => ts.getCommonSourceDirectoryOfConfig(commandLine, ignoreCase));
            for (const fileName of commandLine.fileNames) {
                let outputDts: string | undefined;
                if (!ts.isDeclarationFileName(fileName) && !ts.fileExtensionIs(fileName, ts.Extension.Json)) {
                    outputDts = outFile || ts.getOutputDeclarationFileName(fileName, commandLine, ignoreCase, getCommonSourceDirectory);
                    if (!outFile) fromOutput.set(toPath(outputDts), { resolvedRef, source: fileName });
                }
                fromSource.set(toPath(fileName), { resolvedRef, outputDts });
            }
        });
        return { fromSource, fromOutput };
    });
    return { resolved, byPath, missing, toPath, redirects, configFileNames };
}

/** Tells the host which references of the old program the new one does not have. Not a part of
 * resolveProjectReferences: a closure over the old program there would live as long as the new one. */
function releaseReferences(oldProgram: Program | undefined, host: ts.CompilerHost | undefined, { byPath, toPath }: ReturnType<typeof resolveProjectReferences>): void {
    if (!oldProgram || !host?.onReleaseParsedCommandLine) return;
    ts.forEachProjectReference(oldProgram.getProjectReferences(), oldProgram.getResolvedProjectReferences(), (oldResolvedRef, parent, index) => {
        const fileName = ts.resolveProjectReferencePath((parent?.commandLine.projectReferences ?? oldProgram.getProjectReferences()!)[index]);
        if (!byPath.has(toPath(fileName))) host.onReleaseParsedCommandLine!(fileName, oldResolvedRef, oldProgram.getCompilerOptions());
    });
}

/** Whether TypeScript 6 makes the program without the old one, because of a project reference (canReuseProjectReferences). */
function hasOtherReferences(oldProgram: Program, projectReferences: readonly ts.ProjectReference[] | undefined, { byPath, toPath }: ReturnType<typeof resolveProjectReferences>): boolean {
    const find = (ref: ts.ProjectReference) => byPath.get(toPath(ts.resolveProjectReferencePath(ref)));
    return !!ts.forEachProjectReference(
        oldProgram.getProjectReferences(),
        oldProgram.getResolvedProjectReferences(),
        (before, parent, index) => {
            const now = find((parent ? parent.commandLine.projectReferences : projectReferences)![index]);
            return now?.sourceFile !== before?.sourceFile || !ts.arrayIsEqualTo(before?.commandLine.fileNames, now?.commandLine.fileNames);
        },
        (before, parent) => !ts.arrayIsEqualTo(before, parent ? byPath.get(parent.sourceFile.path)!.commandLine.projectReferences : projectReferences, ts.projectReferenceIsEqualTo),
    );
}

/** Tells the host which of the files that it has given the new program does not have, as stock does: a watch keeps a file as long as that. */
function releaseFiles(host: ts.CompilerHost, oldOptions: ts.CompilerOptions, before: GoProgram["given"] | undefined, go: GoProgram): void {
    if (!host.onReleaseOldSourceFile) return;
    for (const [path, { given }] of new Map([...before ?? [], ...go.given])) {
        const file = typeof given === "object" ? given.file : undefined;
        if (!file || go.filesByPath.has(path)) continue;
        if (!file.resolvedPath) file.path = file.resolvedPath = path;
        host.onReleaseOldSourceFile(file, oldOptions, /*hasSourceFileByPath*/ false, /*newSourceFileByResolvedPath*/ undefined);
    }
}

let timing = false;
/**
 * Takes the time of a phase for `tsc --diagnostics`, under stock's name. A phase that another one enters is part of that one.
 * @internal
 */
export function timed<A extends any[], R>(phase: "Program" | "Check" | "Emit", run: (...args: A) => R): (...args: A) => R {
    return (...args) => {
        if (timing) return run(...args);
        timing = true;
        performance.mark("before" + phase);
        try {
            return run(...args);
        }
        finally {
            timing = false;
            performance.mark("after" + phase);
            performance.measure(phase, "before" + phase, "after" + phase);
        }
    };
}

/** @internal */
export function createTsgoProgram(
    rootNames: readonly string[],
    options: any,
    host: any,
    projectReferences?: readonly any[],
    configFileParsingDiagnostics?: readonly any[],
    oldProgram?: Program,
): any {
    const _tp0 = rpcTraceEnabled ? Date.now() : 0;
    let configFilePath = options.configFilePath as string;
    if (!configFilePath) {
        throw new Error("createTsgoProgram: options.configFilePath is required");
    }
    configFilePath = resolveTsconfigPath(configFilePath, host);
    options.configFilePath = configFilePath;
    const configDiags = configFileParsingDiagnostics ?? [];

    // Bridge initialize() sets _tsgoUseCaseSensitive before any path below is canonicalized.
    ensureBridgeSession();
    if (_tp0) rpcTraceEvent("thinProgram.t", `afterEnsureBridge ms=${Date.now()-_tp0}`);

    const lsHost = host.languageServiceHost ?? host;
    const kind = _projects.has(lsHost) ? "project" : lsHost !== host ? "service" : options.tscBuild ? "build" : host.tnbWatchSourceFile ? "watch" : "direct";
    const session = sessionRecord(), { build } = session, configPath = canonicalSourceFilePath(configFilePath);
    const previous = oldProgram && getProgramContext(oldProgram);
    /** The program that this one takes the place of. */
    const earlier = previous?.kind === kind && canonicalSourceFilePath(previous.configFilePath) === configPath && (lsHost === host || previous.lsHost === lsHost) ? previous : undefined;
    /** What this one is made of as an update. Not for another run of `tsc -b` in the process: it goes by the build info on disk. */
    let base = earlier?.go;
    if (!base?.isOpen) base = kind === "direct" ? session.directPrograms.get(configPath)?.deref() : undefined;
    if (!base?.isOpen) base = undefined;

    const references = resolveProjectReferences(projectReferences, options, host);
    releaseReferences(oldProgram, host, references);
    const referencedProjects = ts.arrayFrom(ts.mapDefinedIterator(references.byPath.values(), ref => ref && !ts.optionsOfConfigAlone.has(ref.commandLine.options) ? {
        file: resolveHostFileName(ref.sourceFile.fileName, host),
        compilerOptions: wireReferenceOptions(ref.commandLine.options, host),
    } : undefined));
    const rootFiles = filesByPath(rootNames.map(n => resolveHostFileNameMemoized(n, host)));
    const extensions = collectExtraFileExtensions(base?.request.importedFiles ?? new Map(), new Set(rootNames), options, lsHost);
    // Mirror Volar proxyCreateProgram: extra extensions require allowArbitraryExtensions
    // for module resolution / auto-import in .vue virtual TS.
    if (extensions.imported.length) options.allowArbitraryExtensions = true;
    const programCtx: TnbProgramContext = {
        kind,
        lsHost,
        configFilePath,
        options,
        projectReferences,
        referencedProjects: referencedProjects.length ? referencedProjects : undefined,
        useSourceOfProjectReferenceRedirect: !!host.useSourceOfProjectReferenceRedirect?.(),
        // For the next program only: a later one with these options can be one that nothing was read for.
        goesOnFromBuildInfo: _optionsWithBuildInfo.delete(options) || kind === "build",
        rootFiles,
        extensions,
        unfoundFiles: new Map(),
        isReplaced: false,
        hostServesOpenFiles: kind === "project",
        // These follow.
        go: undefined!,
        createdWith: undefined!,
        files: undefined!,
    };
    const askHost = askerOf(programCtx, oldProgram), givenBefore = base?.given;
    const changes = fileSignalsSince(base ? base.seen : session.signals.last);
    const loadStart = profileEnabled ? Date.now() : 0;
    const run = host.tnbRun;
    const last = kind === "build" && !base && build?.program.isOpen ? { program: build.program, isInSameRun: !!run && run === build.run } : undefined;
    const asked = askForTexts(programCtx, askHost, base, askHost && base ? new Map([...rootFiles, ...[...base.filesByPath].filter(([path]) => !rootFiles.has(path))]) : new Map(rootFiles), changes.isChanged, last);
    programCtx.unfoundFiles = unfoundFilesOf(programCtx, earlier, base, asked.own);
    const go = programCtx.go = makeGoProgram(programCtx, askHost, base, {
        request: requestOf(programCtx),
        ...asked,
        filesOfReferences: new Map(ts.mapDefinedIterator(references.byPath, ([path, ref]) => ref && [path, ref.commandLine.fileNames] as const)),
        // Nobody gives signals to these two.
        changes: { ...changes, any: changes.any || kind === "direct" || kind === "build" },
        looksUpAll: kind === "service" && !!base && hasOtherReferences(oldProgram!, projectReferences, references),
        // Build mode: tsgo checks the program in the background as soon as it is made. That overlaps with the JS builder's
        // work between this call and getDiagnosticsBatch, which then joins the running pass (Go-side singleflight). Never for
        // interactive hosts: a full check per keystroke would be pure waste. Nor for a builder that goes on from an earlier one:
        // it asks for the files that a change affects. Nor for a trace: it shows what the command does, and ends when that is done.
        prefetchDiagnostics: kind === "build" && !host.tnbHasOldBuilder && !options.generateTrace,
    });
    if (profileEnabled) { _stats.projectsLoaded++; _stats.projectLoadMs += Date.now() - loadStart; }
    const imports = isToldOfImports(lsHost) ? go.importsSince(base && base === earlier?.go && isToldOfImports(earlier.lsHost) ? base : undefined) : [];
    programCtx.createdWith = go.names;
    programCtx.hostServesOpenFiles ||= go.texts.held.size > 0;
    if (_tp0) rpcTraceEvent("thinProgram.t", `afterGoProgram ms=${Date.now()-_tp0}`);

    // The previous one of `tsc -b` is closed first: it finishes a project before it goes on, and never comes back to one.
    if (kind === "build" && build && build.program !== go) {
        build.files.close();
        build.program.close();
    }
    const files = programCtx.files = createProgramFiles({
        program: go,
        options,
        host: lsHost,
        previous: kind === "build" ? build?.files : earlier?.files ?? base?.files?.deref(),
    });
    if (lsHost === host && previous) releaseFiles(host, previous.options, givenBefore, go);
    if (go === base) go.isShared = true;
    else base?.close(go);
    go.files = new WeakRef(files);
    if (kind === "build") session.build = { program: go, files, run };
    if (kind === "direct") session.directPrograms.set(configPath, new WeakRef(go));

    const checker = createTsgoChecker(programCtx);
    if (_tp0) rpcTraceEvent("thinProgram.t", `afterCreateChecker ms=${Date.now()-_tp0}`);
    const liveProject = () => programCtx.go.project;

    // Build a thin Program object that delegates to the tsgo project.
    const ownNames = () => programCtx.go.names;
    // Fresh array per call (stock semantics); elements are already interned,
    // host-form names.
    const getSourceFileNames = () => ownNames().names.slice();

    // ── Program-info payloads ──
    // Stock-shaped Program state materialized from Go on first consultation.
    // Every wire file name decodes through wireFileNameToHost here, at the
    // fetch boundary; map keys are canonicalSourceFilePath'd so stock
    // consumers probing with file.path (canonical) hit.
    const programInfo = () => programCtx.go.info;

    const getMissingFilePaths = (): Map<Path, string> => {
        const proj = liveProject();
        const info = programInfo();
        if (!info.missingFilePaths) {
            const map = new Map<Path, string>();
            // Stock: Map<toPath(missingFileName), missingFileName>.
            for (const raw of proj.program.getMissingFilePaths() as string[]) {
                const hostFileName = wireFileNameToHost(raw);
                map.set(canonicalSourceFilePath(hostFileName), hostFileName);
            }
            info.missingFilePaths = map;
        }
        return info.missingFilePaths;
    };

    /**
     * The program has one file for all copies of a package's file. As in stock, asking for another copy gives that
     * file under the name of the copy; as in TypeScript 7, getSourceFiles() does not list it.
     */
    const getDuplicatePackageFile = (fileName: string): any => {
        const path = canonicalSourceFilePath(resolveHostFileNameMemoized(fileName, host));
        const duplicate = programCtx.go.copies.get(path);
        if (!duplicate) return undefined;
        const redirectTarget = getOrCreateSourceFile(duplicate.target);
        let copies = _copiesOfFile.get(redirectTarget);
        if (!copies) _copiesOfFile.set(redirectTarget, copies = new Map());
        let file = copies.get(path);
        if (!file) {
            copies.set(path, file = ts.parseNodeFactory.createRedirectedSourceFile({ redirectTarget, unredirected: redirectTarget }));
            Object.assign(file, { fileName: duplicate.fileName, originalFileName: duplicate.fileName, path, resolvedPath: path });
        }
        return file;
    };

    const getUsesUriStyleNodeCoreModules = (): boolean | undefined => {
        const proj = liveProject();
        const info = programInfo();
        if (info.usesUriStyle === undefined) {
            const v = proj.program.getUsesUriStyleNodeCoreModules();
            info.usesUriStyle = { value: v === null ? undefined : v };
        }
        return info.usesUriStyle.value;
    };

    const getFileIncludeReasons = (): any => {
        const proj = liveProject();
        const info = programInfo();
        if (!info.includeReasons) {
            const map = ts.createMultiMap();
            info.modulePaths = new Set();
            for (const entry of proj.program.getFileIncludeReasons()) {
                const key = canonicalSourceFilePath(wireFileNameToHost(entry.file));
                if (entry.isModule) info.modulePaths.add(key);
                for (const r of entry.reasons) {
                    const reason: any = { kind: r.kind };
                    if (r.file !== undefined) {
                        reason.file = canonicalSourceFilePath(wireFileNameToHost(r.file));
                        const fileName = hostNameForQuery(reason.file);
                        // Not enumerable: to a caller a reason has the shape that it has in stock.
                        Object.defineProperty(reason, "location", { value: { file: { fileName }, pos: r.pos, end: r.end, text: r.text, packageId: r.packageId } });
                        // -1 for an import that no file writes.
                        if (r.index === undefined) {
                            Object.defineProperty(reason, "index", {
                                enumerable: true,
                                get: () => getOrCreateSourceFile(fileName).imports.findIndex((specifier: ts.Node) => specifier.end === r.end),
                            });
                        }
                    }
                    else if (r.packageId !== undefined) reason.packageId = r.packageId;
                    if (r.index !== undefined) reason.index = r.index;
                    if (r.typeReference !== undefined) reason.typeReference = r.typeReference;
                    map.add(key, reason);
                }
            }
            info.includeReasons = map;
        }
        return info.includeReasons;
    };
    // Folded-Path → host-cased recovery for case-variant queries. Stock
    // callers address program files by canonical Path (tsserver's
    // rootFilesMap walk, builder byPath walks — lowercased on
    // case-insensitive hosts), and stock's files-by-Path map returns the
    // ONE SourceFile per file regardless of query casing. Without the same
    // recovery here, every casing variant materialized its own SF plus host
    // parse (issue #41: 389 duplicate SourceFiles on hoppscotch-common —
    // 259 .vue and 130 .ts/.js — ~150MB of settled JS heap).
    const hostNameForQuery = (name: string): string =>
        ownNames().byPath.get(canonicalSourceFilePath(name)) ?? name;
    // One stock-shaped type-reference-directive resolution entry (also the
    // automatic-type-directive shape — same wire DTO).
    const typeRefResolutionEntry = (r: any): any => ({
        resolvedTypeReferenceDirective: r.resolvedFileName
            ? {
                resolvedFileName: wireFileNameToHost(r.resolvedFileName),
                primary: !!r.primary,
                ...(r.originalPath ? { originalPath: wireFileNameToHost(r.originalPath) } : {}),
                ...(r.isExternalLibraryImport ? { isExternalLibraryImport: true } : {}),
                ...(r.packageId ? { packageId: r.packageId } : {}),
            }
            : undefined,
        // Without failedLookupLocations: tsgo's resolver does not retain them
        // (its own updates know them).
    });

    const getProgramResolutions = (): {
        modules: Map<Path, any>;
        typeRefs: Map<Path, any>;
        automaticTypeDirectiveNames: string[];
        automaticTypeDirectiveResolutions: any;
    } => {
        const proj = liveProject();
        const info = programInfo();
        if (!info.resolutions) {
            const raw = proj.program.getProgramResolutionInfo();
            const modules = new Map<Path, any>();
            for (const f of raw.modules) {
                const cache = ts.createModeAwareCache();
                for (const r of f.resolutions) {
                    // Mode 0 (ResolutionModeNone) keys as undefined, matching
                    // stock's createModeAwareCacheKey.
                    cache.set(r.moduleName, r.mode === 0 ? undefined : r.mode, {
                        resolvedModule: r.resolvedFileName
                            ? {
                                resolvedFileName: wireFileNameToHost(r.resolvedFileName),
                                ...(r.originalPath ? { originalPath: wireFileNameToHost(r.originalPath) } : {}),
                                extension: r.extension,
                                isExternalLibraryImport: !!r.isExternalLibraryImport,
                                ...(r.packageId ? { packageId: r.packageId } : {}),
                                resolvedUsingTsExtension: !!r.resolvedUsingTsExtension,
                            }
                            : undefined,
                        ...(r.alternateResult ? { alternateResult: wireFileNameToHost(r.alternateResult) } : {}),
                    });
                }
                modules.set(canonicalSourceFilePath(wireFileNameToHost(f.file)), cache);
            }
            const typeRefs = new Map<Path, any>();
            for (const f of raw.typeReferenceDirectives) {
                const cache = ts.createModeAwareCache();
                for (const r of f.resolutions) {
                    cache.set(r.name, r.mode === 0 ? undefined : r.mode, typeRefResolutionEntry(r));
                }
                typeRefs.set(canonicalSourceFilePath(wireFileNameToHost(f.file)), cache);
            }
            const automaticTypeDirectiveResolutions = ts.createModeAwareCache();
            for (const r of raw.automaticTypeDirectiveResolutions) {
                automaticTypeDirectiveResolutions.set(r.name, r.mode === 0 ? undefined : r.mode, typeRefResolutionEntry(r));
            }
            info.resolutions = {
                modules,
                typeRefs,
                automaticTypeDirectiveNames: raw.automaticTypeDirectiveNames.slice(),
                automaticTypeDirectiveResolutions,
            };
        }
        return info.resolutions;
    };

    const getClassifiableNames = (): Set<string> => {
        const proj = liveProject();
        const info = programInfo();
        if (!info.classifiableNames) {
            info.classifiableNames = new Set(proj.program.getClassifiableNames() as string[]);
        }
        return info.classifiableNames;
    };

    // ── structureIsReused (tsserver cache invalidation) ──
    // updateGraphWorker (server/project.ts) clears the export-map cache whenever
    // a new program reports StructureIsReused.Not, and auto-import completionInfo
    // then scans every module again. As stock's
    // tryReuseStructureFromOldProgram: Completely when the file set and the
    // structure-affecting options are those of the old program, Not without an
    // old program or when files were added/removed or options changed.
    // Completely rather than SafeModules because Completely skips
    // updateGraphWorker's hasNewProgram bookkeeping (the rootFilesMap walk
    // materializes a full host-parsed SourceFile per root file, ~430ms per
    // keystroke on a 371-file project). With an unchanged file set nothing that
    // walk maintains can move: resolvedPaths are fixed by the set, missing-file
    // watching in stock refreshes only on hasNewProgram anyway (same gating —
    // getMissingFilePaths reports the Go-side list, so the watches installed on
    // structure changes are truthful), and exportMapCache.onFileChanged still
    // sees content changes.
    const structureIsReused = kind !== "build" && earlier && hasStructureOf(earlier, go.names, options) ? StructureIsReused.Completely : StructureIsReused.Not;
    rpcTraceEvent(
        "thinProgram.structureIsReused",
        `value=${structureIsReused === StructureIsReused.Completely ? "Completely" : "Not"}`
        + ` files=${go.names.names.length} config=${configFilePath}`,
    );

    /** The names that a peek asked for a file with while this program held no
     * host AST for it (__tnbPeekHostSourceFile). */
    const peekMisses = new Map<Path, Set<string>>();

    const getOrCreateSourceFile = (fileName: string): any => {
        // hostNameForQuery: a folded-Path query (tsserver rootFilesMap,
        // builder byPath) must land on the SAME SourceFile as the host-cased
        // one — never a second materialization keyed by the variant spelling.
        const hostFileName = hostNameForQuery(resolveHostFileName(fileName, host));
        // #49: registering a per-file watcher restores stock's trigger for hosts that top-fire FileWatcherEventKind.Changed on
        // files with a registered watcher (typescript-estree's getWatchProgramsForProjects) — without it an external rewrite of
        // this file never reaches any callback.
        if (!isHostLibFile(hostFileName) && !files.isGiven(hostFileName)) host?.tnbWatchSourceFile?.(hostFileName);
        const file = files.giveFile(hostFileName);
        const missed = peekMisses.get(file.path);
        if (missed) {
            peekMisses.delete(file.path);
            programCtx.onHostSourceFileServed?.(missed);
        }
        return file;
    };

    // Files that are not in the program: a config, for one.
    const diagnosticSfCache = new Map<Path, any>();
    const getDiagnosticSourceFile = (fileName: string): any => {
        // Normalize identity to the same key as host/full/light so a diagnostic
        // file matches the program SourceFile Volar remaps against, and so the
        // canonical path lines up across materializations (Axis C). Text lookup
        // stays on the raw fileName to preserve existing host-content hits.
        const hostFileName = resolveHostFileName(fileName, host), path = canonicalSourceFilePath(hostFileName);
        if (ownNames().byPath.has(path)) return files.fileOf(hostFileName);
        if (diagnosticSfCache.has(path)) return diagnosticSfCache.get(path);
        const text = programCtx.go.texts.held.get(path)?.text ?? host?.readFile?.(fileName) ?? "";
        const sf = createSkeletonSourceFile(hostFileName, text, ts.getEmitScriptTarget(options), ensureScriptKind(hostFileName, /*scriptKind*/ undefined));
        const anyDiagSf = sf as any;
        anyDiagSf.path = path;
        anyDiagSf.resolvedPath = path;
        diagnosticSfCache.set(path, sf);
        return sf;
    };

    // A language service's program is made again when its host has another version of a file; tsserver's takes the edit in.
    // sourceFile.version is the hash of the text everywhere.
    const hostMovedOn = () => kind !== "project" && (kind !== "service" || !!ts.forEachEntry(go.given, ({ fileName, given }) => hostVersionOf(lsHost, fileName) !== given));
    // Raw-path → host-name memo: skips repeated resolveHostFileName
    // normalization (path.normalize/resolve) on the builder's hot path. Only
    // absolute paths are memoized — resolveHostFileName is host-dependent for
    // relative ones. It memoizes the name, not the file object.
    const fileByRawPath = (pathStr: string): any => {
        if (pathStr.charCodeAt(0) !== 47 /* '/' */) return files.fileOf(hostNameForQuery(resolveHostFileNameMemoized(pathStr, host)));
        return files.fileOf(ts.getOrUpdate(ownNames().byRawPath, pathStr, () => hostNameForQuery(resolveHostFileNameMemoized(pathStr, host))));
    };

    const tsgoFileArg = (fileName: string | undefined) => fileName ? toTsgoFileName(fileName) : fileName;

    // Program membership check — stock Program.getSourceFile returns undefined
    // for files outside the program, and hosts rely on that (Volar
    // component-meta probes getSourceFile and re-roots the file via
    // getScriptFileNames when it is missing, e.g. component.tsx that the
    // tsconfig's wildcard extension priority skipped in favor of component.ts).
    // Fabricating a SourceFile here would mask the miss and later checker RPCs
    // would fail with "source file not found".
    const programContainsFile = (fileName: string): boolean => {
        return ownNames().byPath.has(canonicalSourceFilePath(resolveHostFileNameMemoized(fileName, host)));
    };

    // Go loads the lib files its table names and skips any other entry of
    // `lib` without a report (fileloader.go, "error on unknown name"). A
    // tsconfig or CLI name is checked by the option parser, but createProgram
    // takes `lib` as file names: one Go does not know answers stock's
    // "File not found" here. The two sides share one table (tsgoLibEntries.ts),
    // so this is Go's own rule, GetLibFileName: a lib name or a lib file name.
    const unknownLibDiagnostics = options.noLib ? [] : ((options.lib ?? []) as string[])
        .filter(lib => !ts.libMap.has(lib.toLowerCase()) && !ts.contains(ts.arrayFrom(ts.libMap.values()), lib.toLowerCase()))
        .map(lib => ts.createCompilerDiagnostic(ts.Diagnostics.File_0_not_found, ts.combinePaths(bundledLibPathToHostPath("bundled:///libs/"), lib)));

    // Whole-program diagnostics memo, keyed on the tsgo project object (same
    // invalidation rule as the names set: a snapshot refresh replaces
    // the project object). A tsgo snapshot is immutable, so these results are
    // deterministic per project object — this mirrors stock Program semantics,
    // where diagnostics are stable for the lifetime of a Program instance.
    let optionsDiagnosticsCache: { proj: TsgoSync.Project; result: readonly any[] } | undefined;
    // The builder asks getProgramDiagnostics once per source file.
    let fileProgramDiagnosticsCache: { proj: TsgoSync.Project; byPath: Map<Path, any[]> } | undefined;
    // A builder asks twice per project (emitFilesAndReportErrors + buildInfo
    // hasSyntaxOrGlobalErrors).
    let globalDiagnosticsCache: { proj: TsgoSync.Project; result: readonly any[] } | undefined;
    // Declaration diagnostics: the builder asks per file (buildinfo state) and
    // once whole-program (emitFilesAndReportErrors). One whole-program RPC —
    // which tsgo computes with per-file concurrency — is memoized and per-file
    // requests are served by filtering, replacing 2-3 sequential RPCs per
    // project. Declaration diagnostics always carry their source file, so
    // filtering by file matches stock per-file semantics.
    let declarationDiagnosticsCache: { proj: TsgoSync.Project; result: readonly any[] } | undefined;
    // Per-file syntactic/semantic diagnostics memo (same invalidation rule).
    // Stock Program caches bind-and-check diagnostics per file for its
    // lifetime; the builder re-asks several times per file (buildinfo walk +
    // emitFilesAndReportErrors), so this converts repeat RPCs into hits.
    interface SemanticDiagnostics { byFile: Map<Path, readonly any[]>; withoutFile: Set<string>; }
    let perFileDiagCache: { proj: TsgoSync.Project; syntactic: Map<Path, readonly any[]>; checked: SemanticDiagnostics; fromBuildInfo: SemanticDiagnostics; } | undefined;
    // Each of tsgo's checkers finds a missing global type for itself. A program
    // has that error (it is without a file) once, with the file asked first.
    const mapSemanticDiagnosticsOfFile = (diagnostics: any, withoutFile: Set<string>) =>
        mapTsgoDiagnostics(diagnostics, getDiagnosticSourceFile)
            .filter((d: any) => d.file || ts.tryAddToSet(withoutFile, `${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`));
    const getPerFileDiagCache = (proj: TsgoSync.Project) => {
        if (!perFileDiagCache || perFileDiagCache.proj !== proj) {
            const none = (): SemanticDiagnostics => ({ byFile: new Map(), withoutFile: new Set() });
            perFileDiagCache = { proj, syntactic: new Map(), checked: none(), fromBuildInfo: none() };
        }
        return perFileDiagCache;
    };
    // A builder names the files that it asks for next. One by one tsgo would check one after another.
    const checkFiles = (files: readonly SourceFile[]) => {
        const proj = liveProject(), fromBuildInfo = programCtx.goesOnFromBuildInfo;
        const { byFile, withoutFile } = getPerFileDiagCache(proj)[fromBuildInfo ? "fromBuildInfo" : "checked"];
        const unknown = files.filter(file => !byFile.has(canonicalSourceFilePath(file.fileName)));
        if (unknown.length < 2) return;
        const isWhole = unknown.length === thinProgram.getSourceFiles().length;
        proj.program.getDiagnosticsBatch(isWhole ? undefined : unknown.map(file => tsgoFileArg(file.fileName)!), { fromBuildInfo }).forEach(({ fileName, semantic }, i) => {
            byFile.set(canonicalSourceFilePath(isWhole ? wireFileNameToHost(fileName) : unknown[i].fileName), mapSemanticDiagnosticsOfFile(semantic, withoutFile));
        });
    };
    const getSyntacticDiagnosticsForFile = (proj: TsgoSync.Project, fileName: string): readonly any[] => {
        const cache = getPerFileDiagCache(proj), path = canonicalSourceFilePath(fileName);
        let result = cache.syntactic.get(path);
        if (!result) {
            result = mapTsgoDiagnostics(proj.program.getSyntacticDiagnostics?.(tsgoFileArg(fileName)), getDiagnosticSourceFile);
            cache.syntactic.set(path, result);
        }
        return result;
    };
    const getSemanticDiagnosticsForFile = (proj: TsgoSync.Project, fileName: string, fromBuildInfo: boolean): readonly any[] => {
        const { byFile, withoutFile } = getPerFileDiagCache(proj)[fromBuildInfo ? "fromBuildInfo" : "checked"], path = canonicalSourceFilePath(fileName);
        let result = byFile.get(path);
        if (!result) {
            result = mapSemanticDiagnosticsOfFile(proj.program.getSemanticDiagnostics?.(tsgoFileArg(fileName), { fromBuildInfo }), withoutFile);
            byFile.set(path, result);
        }
        return result;
    };

    // ── Builder-state metadata (BuilderState.create / tsslint layer-2) ──
    // One batch RPC per tsgo project supplies, for every program file, the
    // content-hash version, the referenced-file edges, global-scope effect and
    // implied module format — computed in Go by the same graph walk tsgo's own
    // --incremental buildinfo uses (import symbols resolve at alias level; no
    // semantic pass). BuilderState.create consumes this via tnbBuilderFileMetas
    // instead of re-deriving the graph through per-import checker RPCs.
    // The graph costs a hash of every file and a walk over all imports.
    const getBuilderFileMetas = () => isBuiltOnce(options) ? undefined : builderMetaOf(programCtx.go, programCtx.goesOnFromBuildInfo);
    const goProgram = () => liveProject().program;
    const useSourceOfReferences = !!references.resolved && !options.disableSourceOfProjectReferenceRedirect && programCtx.useSourceOfProjectReferenceRedirect;
    // The program has the source of a referenced project under the name of its
    // output too, as in stock's filesByName.
    const sourceOfReferencedOutput = (fileName: string): string | undefined => {
        const source = useSourceOfReferences ? references.redirects().fromOutput.get(references.toPath(fileName))?.source : undefined;
        return source && programContainsFile(source) ? source : undefined;
    };
    // Stock's getCompilerOptionsForFile: a file of a referenced project, its
    // source or its output, has the options of that project.
    const optionsForFile = (file: any): ts.CompilerOptions => {
        if (!references.resolved) return options;
        const { fromSource, fromOutput } = references.redirects();
        const fileName: string = file.originalFileName ?? file.fileName;
        let redirect: ts.ResolvedRefAndOutputDts | ts.ResolvedRefAndSource | undefined = fromSource.get(references.toPath(fileName));
        if (!redirect && ts.isDeclarationFileName(fileName)) {
            redirect = fromOutput.get(references.toPath(fileName));
            if (!redirect && options.preserveSymlinks && fileName.includes(ts.nodeModulesPathPart) && host?.realpath) {
                redirect = fromOutput.get(references.toPath(host.realpath(fileName)));
            }
        }
        return redirect?.resolvedRef.commandLine.options ?? options;
    };
    // Root-file membership for buildinfo serialization (builder.ts tryAddRoot
    // consults this instead of materializing each SourceFile to inspect
    // fileIncludeReasons, which the thin program does not track).
    const isRootFilePath = (path: Path): boolean => rootFiles.has(path);

    /** Stock program diagnostics container, created lazily per program instance (see getProgramDiagnosticsContainer). */
    let diagnosticsContainer: any;
    /** Per-program symlink cache for hosts without one (see getSymlinkCache). */
    let symlinkCache: any;

    const forEachResolution = (resolutions: Map<Path, any>, callback: any, file: any): void => {
        const ofFile = (cache: any, path: string) => cache.forEach((resolution: any, name: string, mode: any) => callback(resolution, name, mode, path));
        if (!file) resolutions.forEach(ofFile);
        else if (resolutions.has(file.path)) ofFile(resolutions.get(file.path), file.path);
    };

    // Stock's packages: name → whether it brings its own types, and the file → package names.
    let packages: Map<string, boolean> | undefined;
    const packagesMap = (): Map<string, boolean> => {
        if (packages) return packages;
        packages = new Map();
        thinProgram.resolvedModules.forEach((resolutions: any) =>
            resolutions.forEach(({ resolvedModule }: any) => {
                const name = resolvedModule?.packageId?.name;
                if (name) packages!.set(name, resolvedModule.extension === ts.Extension.Dts || !!packages!.get(name));
            })
        );
        return packages;
    };
    let packageNameByFile: Map<Path, string> | undefined;
    const collectPackageNames = (): Map<Path, string> => {
        const names = new Map<Path, string>();
        const collect = (resolved: any) => {
            const fileName = resolved?.packageId && (programContainsFile(resolved.resolvedFileName) ? resolved.resolvedFileName : sourceOfReferencedOutput(resolved.resolvedFileName));
            if (fileName) names.set(canonicalSourceFilePath(fileName), ts.packageIdToPackageName(resolved.packageId));
        };
        thinProgram.resolvedModules.forEach((resolutions: any) => resolutions.forEach((r: any) => collect(r.resolvedModule)));
        thinProgram.resolvedTypeReferenceDirectiveNames.forEach((resolutions: any) => resolutions.forEach((r: any) => collect(r.resolvedTypeReferenceDirective)));
        thinProgram.getAutomaticTypeDirectiveResolutions().forEach((r: any) => collect(r.resolvedTypeReferenceDirective));
        return names;
    };

    /** Files with an output that the host could not write; the build info has to know. */
    const filesNotWritten = new Set<string>();

    const thinProgram: any = {
        // Marks this as a tsgo-backed program: its SourceFiles come straight from
        // tsgo and are never acquired via the LanguageService document registry.
        // LanguageService.cleanupSemanticCache uses this to skip the (otherwise
        // mandatory) releaseDocumentWithKey pass, which would fault on the missing
        // registry bucket and abort ConfiguredProject.close mid-teardown.
        isTsgoBackedProgram: true,
        __tnbIsProgramUptoDate: (_rootFileNames: readonly string[], currentOptions: any): boolean =>
            // A content-only edit has no structure change.
            hasStructureOf(programCtx, ownNames(), currentOptions) && !hostMovedOn(),
        /** The language service that made this program has another one now, or none. */
        __tnbServiceReleased: (newProgram: object | undefined): void => {
            programCtx.isReplaced = true;
            files.close();
            if (!newProgram || getProgramContext(newProgram)?.go !== programCtx.go) programCtx.go.close();
        },
        /**
         * Takes in what the host has now: a program of tsserver goes on with the edits of its files. Every other one is made
         * again for them, as in stock.
         */
        __tnbSyncOverlay: (): void => {
            if (kind !== "project" || programCtx.isReplaced || _checkerQueryDepth > 0) return;
            const { go } = programCtx, { names } = go, changes = fileSignalsSince(go.seen);
            const candidates = new Map(extraFilesOf(names));
            const add = (_: unknown, path: Path) => {
                const fileName = names.byPath.get(path);
                if (fileName !== undefined) candidates.set(path, fileName);
            };
            lsHost.projectService.openFiles.forEach(add);
            (changes.any ? names.byPath : changes.changed).forEach(add);
            const input = askForTexts(programCtx, askHost, go, candidates, changes.isChanged), { own } = input;
            if (!own.texts.size && !own.released.size && !own.onDisk.size && changes.last === go.seen) return;
            const next = makeGoProgram(programCtx, askHost, go, { request: go.request, ...input, filesOfReferences: go.filesOfReferences, changes });
            if (next === go) return;
            // Before the switch, as it can fail: the program would leave the one before behind, and be half of each.
            const { replaced, unread } = files.advance(next);
            programCtx.go = next;
            next.files = go.files;
            go.retire(replaced, unread);
            diagnosticSfCache.clear();
        },
        /** The host SourceFile that getSourceFile has given for the file's
         * current version, with its tree (getHostBoundSf). A miss is
         * remembered until a request's getSourceFile gives the file
         * (onHostSourceFileServed). */
        __tnbPeekHostSourceFile: (fileName: string): any => {
            const hostFileName = hostNameForQuery(resolveHostFileName(fileName, host));
            // Not one that only a walk over the program has read: the answers of one request would be the symbols of the host after it, and those of TypeScript 7 before.
            const sf = files.givenFileOf(hostFileName);
            if (!sf) {
                ts.getOrUpdate(peekMisses, canonicalSourceFilePath(hostFileName), () => new Set()).add(fileName);
            }
            return sf;
        },
        // As given, for the program's life: isProgramUptoDate compares them with
        // the host's present list, and another list is another program.
        getRootFileNames: () => rootNames,
        getCompilerOptions: () => options,
        getSourceFileNames,
        /** For tsserver: the names by path, also of the other copies of a package's file. The same map as long as the program has the same files. */
        __tnbFilesByPath: () => programCtx.go.filesByPath,
        getSourceFile: (fileName: string) => {
            // Mirror stock Program.getSourceFile: undefined for non-members so
            // hosts (Volar component-meta) can detect the miss and re-root the
            // file. Also for a library: tsserver asks every project which has the
            // file, and one without it cannot answer (triage-program-file-infos).
            if (!programContainsFile(fileName)) {
                const source = sourceOfReferencedOutput(fileName);
                return source ? getOrCreateSourceFile(source) : getDuplicatePackageFile(fileName);
            }
            return getOrCreateSourceFile(fileName);
        },
        getSourceFileByPath: (path: any) => {
            const pathStr = String(path);
            // Membership gate (issue #7): stock Program.getSourceFileByPath
            // returns undefined for non-members — Project.containsScriptInfo
            // relies on that to answer "does this project contain the file".
            // Ungated, tsserver materialized an SF for ANY path here, so
            // containsFile over-reported and the session's per-project
            // references worker routed findReferences into non-member
            // projects whose (gated) getSourceFile then threw "Could not find
            // source file".
            if (!programContainsFile(pathStr)) {
                const source = sourceOfReferencedOutput(pathStr);
                return source ? thinProgram.getSourceFileByPath(references.toPath(source)) : getDuplicatePackageFile(pathStr);
            }
            return fileByRawPath(pathStr);
        },
        getSourceFiles: () => {
            // Stock returns its program's one array, and watch.getProgram() walks it on every call (isProgramUptoDate), which
            // typescript-estree makes once per linted file. The names are the same array while Go reports no change.
            return files.filesOf(ownNames().names);
        },
        getTypeChecker: () => checker,
        resolveCompletionItemTsgo: (fileName: string, position: number, name: string, source: string | undefined, data: any, formatOptions: any, preferences: any) => {
            const proj = liveProject();
            const result = proj.request("resolveCompletionItem", {
                data: { fileName: tsgoFileArg(fileName), position, name, source, ...data },
                preferences: toTsgoUserPreferences(preferences, formatOptions),
            });
            if (!result) throw new Error(`resolveCompletionItem: file not found: ${fileName}`);
            return {
                description: result.detail,
                changes: [{
                    fileName,
                    textChanges: result.textChanges.map((change: any) => ({
                        span: { start: change.start, length: change.length },
                        newText: change.newText,
                    })),
                }],
            };
        },
        getConfigFileParsingDiagnostics: () => configDiags,
        getOptionsDiagnostics: () => {
            const proj = liveProject();
            if (!optionsDiagnosticsCache || optionsDiagnosticsCache.proj !== proj) {
                optionsDiagnosticsCache = { proj, result: [...unknownLibDiagnostics, ...mapTsgoDiagnostics(proj.program.getProgramDiagnostics?.(), getDiagnosticSourceFile)] };
            }
            return optionsDiagnosticsCache.result;
        },
        // One request answers a whole call, so a cancelled one stops before it.
        getSemanticDiagnostics: (sourceFile?: any, cancellationToken?: CancellationToken) => {
            cancellationToken?.throwIfCancellationRequested();
            const proj = liveProject();
            const fromBuildInfo = kind === "build";
            if (sourceFile?.fileName) return getSemanticDiagnosticsForFile(proj, sourceFile.fileName, fromBuildInfo);
            return mapTsgoDiagnostics(proj.program.getSemanticDiagnostics?.(undefined, { fromBuildInfo }), getDiagnosticSourceFile);
        },
        getSyntacticDiagnostics: (sourceFile?: any, cancellationToken?: CancellationToken) => {
            const proj = liveProject();
            if (sourceFile?.fileName) return getSyntacticDiagnosticsForFile(proj, sourceFile.fileName);
            cancellationToken?.throwIfCancellationRequested();
            return mapTsgoDiagnostics(proj.program.getSyntacticDiagnostics?.(), getDiagnosticSourceFile);
        },
        // Stock contract: the errors without a file that exist before any file
        // is checked (a missing global type every program needs). The ones a
        // file's check finds (`Disposable` for a `using`) are in that file's
        // semantic diagnostics, so no pass runs here: tsserver asks on every
        // project load (sendConfigFileDiagEvent).
        getGlobalDiagnostics: () => {
            const proj = liveProject();
            if (!globalDiagnosticsCache || globalDiagnosticsCache.proj !== proj) {
                globalDiagnosticsCache = { proj, result: mapTsgoDiagnostics(proj.program.getGlobalDiagnostics(), getDiagnosticSourceFile) };
            }
            return globalDiagnosticsCache.result;
        },
        getSuggestionDiagnostics: (sourceFile?: any, cancellationToken?: CancellationToken) => {
            cancellationToken?.throwIfCancellationRequested();
            const raw = sourceFile?.fileName
                ? liveProject().program?.getSuggestionDiagnostics?.(tsgoFileArg(sourceFile.fileName))
                : liveProject().program?.getSuggestionDiagnostics?.();
            return mapTsgoDiagnostics(raw, getDiagnosticSourceFile);
        },
        getDeclarationDiagnostics: (sourceFile?: any, cancellationToken?: CancellationToken) => {
            cancellationToken?.throwIfCancellationRequested();
            const proj = liveProject();
            // Per-file requests stay per-file: a whole-program declaration pass
            // covers files (shared includes, cross-project sources) whose decl
            // check the builder never asks for, and measures slower than the
            // union of the per-file calls on many-small-project solutions.
            if (sourceFile?.fileName) {
                return mapTsgoDiagnostics(proj.program.getDeclarationDiagnostics?.(tsgoFileArg(sourceFile.fileName)), getDiagnosticSourceFile);
            }
            // Whole-program requests are memoized per tsgo project object
            // (same invalidation rule as optionsDiagnosticsCache).
            if (!declarationDiagnosticsCache || declarationDiagnosticsCache.proj !== proj) {
                declarationDiagnosticsCache = { proj, result: mapTsgoDiagnostics(proj.program.getDeclarationDiagnostics?.(), getDiagnosticSourceFile) };
            }
            return declarationDiagnosticsCache.result;
        },
        // `tsc -b` alone, which has checked with several checkers from the start. Elsewhere one checker does the work of a builder: each other
        // one makes the common types again.
        tnbCheckFiles: kind === "build" ? checkFiles : undefined,
        // What a builder asks. tsgo's semantic diagnostics of a file contain the program's own in it.
        getBindAndCheckDiagnostics: (sourceFile: any, cancellationToken?: CancellationToken) => {
            cancellationToken?.throwIfCancellationRequested();
            const semantic = getSemanticDiagnosticsForFile(liveProject(), sourceFile.fileName, programCtx.goesOnFromBuildInfo);
            const own = thinProgram.getProgramDiagnostics(sourceFile);
            return own.length ? semantic.filter(d => !own.some((o: any) => ts.compareDiagnostics(d, o) === ts.Comparison.EqualTo)) : semantic;
        },
        getProgramDiagnostics: (sourceFile: any) => {
            const proj = liveProject();
            if (fileProgramDiagnosticsCache?.proj !== proj) {
                fileProgramDiagnosticsCache = { proj, byPath: ts.arrayToMultiMap(mapTsgoDiagnostics(proj.program.getFileProgramDiagnostics(), getDiagnosticSourceFile), (d: any) => canonicalSourceFilePath(d.file.fileName)) };
            }
            return fileProgramDiagnosticsCache.byPath.get(sourceFile.path) ?? ts.emptyArray;
        },
        // Go-reported missing paths (batch RPC, epoch-memoized): tsc --watch
        // and tsserver install file watchers from this list
        // (updateMissingFilePathsWatch), and isProgramUptoDate re-checks them.
        // tsgo has a missing config of a reference as an error only.
        getMissingFilePaths: () => references.missing.size ? new Map([...getMissingFilePaths(), ...references.missing]) : getMissingFilePaths(),
        getFilesByNameMap: () => new Map([...thinProgram.getSourceFiles(), ...ts.mapDefinedIterator(references.byPath.values(), ref => ref?.sourceFile)].map((file: any) => [file.path, file])),
        // Go binder-collected classifiable-name union (batch RPC,
        // epoch-memoized): the v1 semantic classifier's identifier pre-filter
        // (services getEncodedSemanticClassifications, Original format).
        getClassifiableNames: () => getClassifiableNames(),
        // A program with a config file never infers it from its files.
        getCommonSourceDirectory: () => ts.getCommonSourceDirectory(options, () => ts.Debug.fail("no config file"), thinProgram.getCurrentDirectory(), thinProgram.getCanonicalFileName),
        getCurrentDirectory: () => host?.getCurrentDirectory?.() ?? process.cwd(),
        // Same canonicalization rule as canonicalSourceFilePath — the builder
        // uses this for toPath on root names and buildinfo-relative paths, so
        // it must agree with SourceFile.path/resolvedPath or fileInfos keys
        // and referencedMap edges drift apart.
        getCanonicalFileName: (fileName: string) => canonicalSourceFilePath(fileName),
        // BuilderState.create hook: whole-program builder metadata from Go
        // (content-hash versions + referenced-file graph). See the builder-meta
        // block above. A project that is built once has no graph, and nobody asks for it:
        // stock's walk would parse every file of the program for one.
        tnbBuilderFileMetas: () => isBuiltOnce(options)
            ? new Map(thinProgram.getSourceFiles().map((file: any) => [file.resolvedPath, { version: file.version }]))
            : getBuilderFileMetas(),
        // LS nav bridge (issue #12 batch 1): Go-computed, stock-services-shaped
        // quickinfo / references / definitionAndBoundSpan — one arena call instead
        // of dozens of inner checker RPCs. Services reroute here for tsgo-backed
        // programs; bridge errors propagate (no silent stock fallback).
        getQuickInfoAtPositionTsgo: (fileName: string, position: number, maximumHoverLength?: number, verbosityLevel?: number) => {
            const proj = syncedProjectForQuery(thinProgram);
            const r = proj.request("quickinfo", {
                file: toTsgoFileName(fileName),
                position,
                maximumHoverLength: maximumHoverLength ?? 0,
                ...(verbosityLevel != null ? { verbosityLevel } : {}),
            });
            if (r == null) return undefined;
            return {
                kind: r.kind,
                kindModifiers: r.kindModifiers,
                textSpan: { start: r.start, length: r.length },
                // Stock segments displayParts by kind; the bridge ships them
                // classified. (Older payloads without the field fall back to the
                // flattened displayString as a single text part.)
                displayParts: r.displayParts ?? (r.displayString === "" ? [] : [{ text: r.displayString, kind: "text" }]),
                // Stock's symbol display reports documentation as an array and
                // tags as undefined when there are none; its type path (kind "")
                // reads both off the type's symbol as arrays, and leaves both
                // undefined when the type has no symbol.
                documentation: r.noDocumentation ? undefined : r.documentation ?? [],
                tags: r.tags?.map((t: any) => ({ name: t.name, text: t.text })) ?? (r.kind === "" && !r.noDocumentation ? [] : undefined),
                canIncreaseVerbosityLevel: r.canIncreaseVerbosityLevel,
            };
        },
        findReferencesTsgo: (fileName: string, position: number) => {
            const proj = syncedProjectForQuery(thinProgram);
            const symbols = proj.request("references", {
                file: toTsgoFileName(fileName),
                position,
            });
            if (!symbols?.length) return undefined;
            return symbols.map((s: any) => ({
                definition: lsNavDefinitionToStock(s.definition),
                references: s.references.map((e: any) => ({
                    ...lsNavDocumentSpanToStock(e),
                    isWriteAccess: e.isWriteAccess,
                    ...(e.isDefinition !== undefined ? { isDefinition: e.isDefinition } : {}),
                    ...(e.isInString !== undefined ? { isInString: e.isInString } : {}),
                })),
            }));
        },
        getImplementationsTsgo: (fileName: string, position: number, cancellationToken: CancellationToken) => {
            const proj = syncedProjectForQuery(thinProgram);
            let found = proj.request("implementations", { file: toTsgoFileName(fileName), position });
            while (!found) {
                cancellationToken.throwIfCancellationRequested();
                found = proj.request("implementations", {});
            }
            return found.implementations?.map((r: any) => ({ ...lsNavDocumentSpanToStock(r), kind: r.kind, displayParts: r.displayParts ?? [] }));
        },
        getDefinitionAndBoundSpanTsgo: (fileName: string, position: number) => {
            const proj = syncedProjectForQuery(thinProgram);
            const r = proj.request("definitionAndBoundSpan", {
                file: toTsgoFileName(fileName),
                position,
            });
            if (r == null) return undefined;
            return {
                definitions: r.definitions!.map(lsNavDefinitionToStock),
                textSpan: { start: r.start, length: r.length },
            };
        },
        // builder.ts getBuildInfo root serialization hook (no per-file
        // SourceFile materialization / fileIncludeReasons bookkeeping needed).
        tnbIsRootFile: (path: any) => isRootFilePath(path),
        // Emit via tsgo: the Go emitter produces the output text, which we write
        // through the caller's writeFile (or the host's) so --noEmit, Volar output
        // redirection, and build-mode writeFile wrapping stay in the host's control.
        emit: (targetSourceFile?: any, writeFile?: any, cancellationToken?: CancellationToken, emitOnly?: boolean | EmitOnly, customTransformers?: any, forceDtsEmit?: boolean, skipBuildInfo?: boolean) => {
            cancellationToken?.throwIfCancellationRequested();
            // Issue #40: tsgo can't execute JS transformer functions, so a
            // custom transformer would be silently dropped and the emit would
            // diverge from stock (nest-cli's metadata plugin path) — fail
            // loudly. Empty shells ({ before: [] } — no transformation either
            // way) pass through.
            const hasTransformers = customTransformers
                && [customTransformers.before, customTransformers.after, customTransformers.afterDeclarations]
                    .some((a: any) => a?.length);
            if (hasTransformers) {
                throw new Error("tsgoChecker: Program.emit does not support customTransformers — tsgo cannot execute JS transformer functions");
            }
            // Stock handleNoEmitOptions (emitWorker runs it before any real
            // emit): under --noEmit a whole-program emit degenerates to
            // program.emitBuildInfo — emitSkipped: false, tsbuildinfo written
            // iff the program is incremental-capable — and a single-file emit
            // is emitSkippedWithNoDiagnostics. Go's handleEmit instead
            // short-circuits noEmit with EmitSkipped: true, which the stock
            // driver maps to exit 1 (DiagnosticsPresent_OutputsSkipped) where
            // stock exits 2 (DiagnosticsPresent_OutputsGenerated) on a
            // project with errors. Route around it here; the buildinfo
            // contract lives in emitBuildInfo below. forceDtsEmit bypasses
            // the gate like stock (referenced-project d.ts emit).
            if (options.noEmit && !forceDtsEmit) {
                if (targetSourceFile) {
                    return { emitSkipped: true, diagnostics: [], emittedFiles: undefined, sourceMaps: [] };
                }
                return thinProgram.emitBuildInfo(writeFile);
            }
            // --emitDeclarationOnly is gated Go-side in handleEmit from the
            // wire options (stock program.emit parity) — the JS side only
            // maps the per-call emitOnlyDtsFiles builder state.
            // DocumentIdentifier wire format is plain path string or { uri }, not { fileName }.
            const file = targetSourceFile?.fileName ? tsgoFileArg(targetSourceFile.fileName) : undefined;
            // As in stock, an emit of the whole program ends with the build info. Without a builder stock writes one with
            // the version only, which tells the next build nothing: only the solution builder, which looks for the file,
            // gets one then. The builder that emits file by file skips it here, and asks for it when it is done.
            const writesBuildInfo = !targetSourceFile && !skipBuildInfo && (!!options.tscBuild || !!thinProgram.getBuildInfo);
            const res = liveProject().program?.emitToHost?.({
                file,
                // tsgo has All before stock's three; a forced declaration emit is forceDtsEmit.
                emitOnly: emitOnly === true ? EmitOnly.Dts + 1 : typeof emitOnly === "number" ? emitOnly + 1 : undefined,
                forceDtsEmit: !!forceDtsEmit,
                // In build mode tsgo serializes the build info that is written afterwards, here or by the builder.
                forBuildInfo: !!options.tscBuild && (writesBuildInfo || !!skipBuildInfo),
                force: !!host?.tnbForceBuild,
            });
            const outputs = res?.outputFiles ?? [];
            const write = typeof writeFile === "function" ? writeFile : host?.writeFile?.bind(host);
            // Match stock emitter.ts — see emitBuildInfo comment above.
            const emittedFiles: string[] | undefined = options.listEmittedFiles ? [] : undefined;
            const writeErrors: Diagnostic[] = [];
            // tsgo gives absolute names. Stock names an output from the directory as the
            // option writes it, and a tool that gave "." or "dist" looks for that.
            const asWritten = (directory: string | undefined) => {
                if (!directory) return (fileName: string) => fileName;
                const resolved = ts.ensureTrailingDirectorySeparator(resolveHostFileName(directory, host));
                return (fileName: string) => fileName.startsWith(resolved) ? ts.combinePaths(directory, fileName.slice(resolved.length)) : fileName;
            };
            const inOutDir = asWritten(options.outDir), inDeclarationDir = asWritten(options.declarationDir || options.outDir);
            for (const o of outputs) {
                const absoluteName = wireFileNameToHost(o.fileName);
                const isDeclaration = ts.isDeclarationFileName(ts.removeSuffix(absoluteName, ".map"));
                const outFileName = (isDeclaration ? inDeclarationDir : inOutDir)(absoluteName);
                // Like stock, a write names the one program file it was
                // emitted from (tsgo has no outFile bundle): the builder keys
                // declaration signatures on it, and @volar/typescript maps a
                // plugin file's source maps back to its source through it.
                const sourceFiles = [thinProgram.getSourceFileByPath(canonicalSourceFilePath(wireFileNameToHost(o.sourceFile)))];
                const data: WriteFileCallbackData = {
                    sourceMapUrlPos: o.sourceMapUrlPos,
                    diagnostics: o.diagnostics && mapTsgoDiagnostics(o.diagnostics, getDiagnosticSourceFile) as DiagnosticWithLocation[],
                };
                if (write && !writeOutput(write, writeErrors, outFileName, o, sourceFiles, data)) {
                    filesNotWritten.add(o.sourceFile);
                }
                // A builder says here that it did not write a declaration file with the same text.
                if (!data.skippedDtsWrite) emittedFiles?.push(outFileName);
            }
            const buildInfo = writesBuildInfo ? thinProgram.emitBuildInfo(writeFile) : undefined;
            if (buildInfo?.emittedFiles) emittedFiles?.push(...buildInfo.emittedFiles);
            return {
                emitSkipped: (res?.emitSkipped ?? false) || !!buildInfo?.emitSkipped,
                diagnostics: [...mapTsgoDiagnostics(res?.diagnostics, getDiagnosticSourceFile), ...writeErrors, ...buildInfo?.diagnostics ?? []],
                emittedFiles,
                sourceMaps: [],
            };
        },
        // Buildinfo via tsgo: the Go side serializes its incremental snapshot
        // (fileInfos/signatures/diagnostics — never reimplemented in JS) and
        // returns the .tsbuildinfo text as an output file; we write it through
        // the caller's writeFile so the `tsc -b` / `vue-tsc -b` solution
        // builder's writeFile wrapping (buildInfoCache/mtime bookkeeping) sees
        // it, passing the parsed object as `data.buildInfo` like stock
        // Program.emitBuildInfo does. Like stock, the write is unconditional
        // at this layer — the JS builder gates on buildInfoEmitPending.
        emitBuildInfo: (writeFile?: any) => {
            const write = typeof writeFile === "function" ? writeFile : host?.writeFile?.bind(host);
            // Match stock emitter.ts: only track emittedFiles when listEmittedFiles is set;
            // watch.ts logs TSFILE from this array, so leaving it undefined avoids spurious output.
            const emittedFiles: string[] | undefined = options.listEmittedFiles ? [] : undefined;

            // Stock parity: no buildinfo path configured → nothing to emit,
            // but not "skipped" — stock's Program.emitBuildInfo (emitFiles
            // with onlyBuildInfo) reports emitSkipped: false when there is
            // nothing to write; skipped is reserved for host-blocked writes
            // (isEmitBlocked, which has no bridge analog). The --noEmit
            // whole-program exit code (DiagnosticsPresent_OutputsGenerated
            // on a project with errors) rides on this. Checked before any
            // RPC so misconfigured callers cost nothing.
            const buildInfoPath = getTsBuildInfoEmitOutputFilePath(options);
            if (!buildInfoPath) {
                return { emitSkipped: false, diagnostics: [], emittedFiles, sourceMaps: [] };
            }

            // JS-builder bypass — createBuilderProgram installs its state
            // serializer as getBuildInfo on the program object; serializing
            // that in-process (like stock Program.emitBuildInfo) instead of
            // routing through Go avoids handleEmitBuildInfo's whole-program
            // semantic pass (~12s on Dify's 6181-file lint, where tsslint
            // deliberately skips per-file semantic work via ignoreSourceFile).
            // Strictly gated to in-process builder consumers that intercept
            // the write with an explicit callback (tsslint layer-2 captures
            // the text and never touches disk): in build mode (`tsc -b` /
            // `vue-tsc -b`, marked via tscBuild) the .tsbuildinfo on disk is
            // a tsgo artifact — validated by Go on read, stamped with the
            // tsgo version — so a JS-serialized file would poison the Go
            // incremental state and every later build would start cold.
            if (!(options as any).tscBuild && typeof writeFile === "function") {
                const builderBuildInfo = thinProgram.getBuildInfo?.();
                if (builderBuildInfo) {
                    // Written through stock's emitter, as stock Program.emitBuildInfo
                    // does: its `host.getBuildInfo() || { version }` is where build
                    // info is stamped, and a tool that patches that stamp (and the
                    // readers comparing it) must see this write too.
                    const emitHost = {
                        getCompilerOptions: () => options,
                        getSourceFiles: () => thinProgram.getSourceFiles(),
                        isSourceFileFromExternalLibrary: (sf: any) => thinProgram.isSourceFileFromExternalLibrary(sf),
                        isSourceOfProjectReferenceRedirect: (fileName: string) => thinProgram.isSourceOfProjectReferenceRedirect(fileName),
                        getRedirectFromSourceFile: (fileName: string) => thinProgram.getRedirectFromSourceFile(fileName),
                        getCurrentDirectory: () => thinProgram.getCurrentDirectory(),
                        getCanonicalFileName: (fileName: string) => thinProgram.getCanonicalFileName(fileName),
                        useCaseSensitiveFileNames: () => thinProgram.useCaseSensitiveFileNames(),
                        isEmitBlocked: () => false,
                        getBuildInfo: () => builderBuildInfo,
                        writeFile,
                    } as unknown as EmitHost;
                    return emitFiles(notImplementedResolver, emitHost, /*targetSourceFile*/ undefined, noTransformers, /*emitOnly*/ false, /*onlyBuildInfo*/ true);
                }
            }

            // Go path (build mode and non-builder callers): tsgo serializes its
            // incremental snapshot; tscBuild mirrors the `tsc -b` CLI flag for
            // build-mode buildinfo rules on non-incremental projects. Those have
            // only that there are errors, and a check does not find the ones of
            // declaration files: the builder knows them.
            const errors = thinProgram.tnbErrorsOfFiles?.();
            const res = liveProject().program?.emitBuildInfo?.({ build: !!(options as any).tscBuild, notWritten: [...filesNotWritten], emitErrors: errors?.emit, semanticErrors: errors?.semantic });
            const outputs = res?.outputFiles ?? [];
            const writeErrors: Diagnostic[] = [];
            for (const o of outputs) {
                if (write) writeOutput(write, writeErrors, buildInfoPath, o, undefined, { buildInfo: JSON.parse(o.text) });
                emittedFiles?.push(buildInfoPath);
            }
            return {
                emitSkipped: res?.emitSkipped ?? true,
                diagnostics: [...mapTsgoDiagnostics(res?.diagnostics, getDiagnosticSourceFile), ...writeErrors],
                emittedFiles,
                sourceMaps: [],
            };
        },
        isSourceFileFromExternalLibrary: (sf: any) => goProgram().isSourceFileFromExternalLibrary(sf),
        isSourceFileDefaultLibrary: (sf: any) => goProgram().isSourceFileDefaultLibrary(sf),
        // Stock semantics: resolve the triple-slash path relative to the
        // referencing file, then the program's file lookup. Live path:
        // goToDefinition on /// <reference path> and importTracker's
        // per-reference membership probe. The membership gate in getSourceFile
        // is the filesByName miss answer.
        getSourceFileFromReference: (referencingFile: any, ref: any) =>
            thinProgram.getSourceFile(ts.resolveTripleslashReference(ref.fileName, referencingFile?.fileName ?? "")),
        // Go-computed include reasons (batch RPC, epoch-memoized): tsc
        // --explainFiles, FAR on non-module files, module-specifier reuse all
        // read this map.
        getFileIncludeReasons,
        // As in TypeScript 7: the program's files, and among them the other copies of a package's file.
        getFilesToExplain: () => {
            getFileIncludeReasons();
            const { modulePaths } = programInfo();
            // A file of the program that is asked whether it is a module is parsed, and is kept as long as the program.
            const files = thinProgram.getSourceFiles().map((file: any) =>
                Object.create(file, {
                    externalModuleIndicator: { value: modulePaths!.has(file.path) || undefined },
                    commonJsModuleIndicator: { value: undefined },
                })
            );
            for (const [path, { fileName, target, index }] of programCtx.go.copies) {
                files.splice(index, 0, { fileName, originalFileName: fileName, path, resolvedPath: path, redirectInfo: { redirectTarget: { fileName: target } } });
            }
            return files;
        },
        // Vestigial: the cache backing JS-side module resolution. Resolution
        // happens in Go; the only JS consumers (AutoImportProvider root
        // discovery, module-specifier host) pass it to stock resolvers as an
        // optional memo — undefined just recomputes. A JS cache here would be
        // a second, diverging source of resolution truth.
        getModuleResolutionCache: () => undefined,
        get redirectTargetsMap() {
            const copies = ts.createMultiMap<Path, string>();
            for (const { fileName, target } of programCtx.go.copies.values()) copies.add(canonicalSourceFilePath(target), fileName);
            return copies;
        },
        // Stock: maybeBind(host, host.getGlobalTypingsCacheLocation) — plain
        // host passthrough.
        getGlobalTypingsCacheLocation: () => host?.getGlobalTypingsCacheLocation?.(),
        // ── Module format / resolution (delegated to tsgo program RPC) ──
        getCompilerOptionsForFile: (file: any) => optionsForFile(file),
        getImpliedNodeFormatForEmit: (file: any) => goProgram().getImpliedNodeFormatForEmit(toTsgoFileName(file.fileName)),
        getDefaultResolutionModeForFile: (file: any) => goProgram().getDefaultResolutionModeForFile(toTsgoFileName(file.fileName)),
        getModeForUsageLocation: (file: any, usage: any) => goProgram().getModeForUsageLocationAtPosition(toTsgoFileName(file.fileName), ts.getTokenPosOfNode(usage, file)),
        getModeForResolutionAtIndex: (file: any, index: number) => getModeForResolutionAtIndex(file, index, optionsForFile(file)),
        getEmitModuleFormatOfFile: (file: any) => goProgram().getEmitModuleFormatOfFile(toTsgoFileName(file.fileName)),
        shouldTransformImportCall: (file: any) => {
            const moduleKind = ts.getEmitModuleKind(optionsForFile(file));
            return !(ModuleKind.Node16 <= moduleKind && moduleKind <= ModuleKind.NodeNext) && moduleKind !== ModuleKind.Preserve
                && thinProgram.getEmitModuleFormatOfFile(file) < ModuleKind.ES2015;
        },
        getEmitSyntaxForUsageLocation: (file: any, usage: any) => goProgram().getEmitSyntaxForUsageLocation(toTsgoFileName(file.fileName), ts.getTokenPosOfNode(usage, file)),
        // ── ModuleSpecifierResolutionHost / project metadata ──
        useCaseSensitiveFileNames: () => host?.useCaseSensitiveFileNames?.() ?? false,
        // Of the language service's host where there is one: `host` keeps its answers, and the program stays when files come that
        // it did not look for (a package for the auto-imports).
        fileExists: (fileName: string) => !!lsHost.fileExists?.(fileName),
        // Absent when the host cannot tell; readers check for it.
        directoryExists: ts.maybeBind(lsHost, lsHost.directoryExists),
        readFile: (path: string) => host?.readFile?.(path),
        // Stock binds host.realpath (leaving the property undefined when the
        // host lacks one); every consumer applies its own `?? path`, so the
        // identity default here is observationally identical.
        realpath: (path: string) => host?.realpath?.(path) ?? path,
        // Stock: the host cache wins; otherwise a per-program cache seeded from
        // the program's resolutions. Seeding pulls the resolution batch
        // (getProgramResolutions) on first use — non-Project hosts only.
        getSymlinkCache: () => {
            const fromHost = host?.getSymlinkCache?.();
            if (fromHost) return fromHost;
            symlinkCache ??= ts.createSymlinkCache(thinProgram.getCurrentDirectory(), thinProgram.getCanonicalFileName);
            if (!symlinkCache.hasProcessedResolutions()) {
                symlinkCache.setSymlinksFromResolutions(
                    thinProgram.forEachResolvedModule,
                    thinProgram.forEachResolvedTypeReferenceDirective,
                    thinProgram.getAutomaticTypeDirectiveResolutions(),
                );
            }
            return symlinkCache;
        },
        // Stock leaves these undefined on the program (the module-specifier
        // host binds them from the LS host directly); delegating surfaces the
        // same host caches instead of hiding them.
        getModuleSpecifierCache: () => host?.getModuleSpecifierCache?.(),
        getPackageJsonInfoCache: () => host?.getPackageJsonInfoCache?.(),
        getNearestAncestorDirectoryWithPackageJson: (fileName: string, rootDir?: string) =>
            host?.getNearestAncestorDirectoryWithPackageJson?.(fileName, rootDir),
        trace: (s: string) => { host?.trace?.(s); },
        getProjectReferences: () => projectReferences,
        getResolvedProjectReferences: () => references.resolved,
        getRedirectFromSourceFile: (fileName: string) => references.resolved && references.redirects().fromSource.get(references.toPath(fileName)),
        getRedirectFromOutput: (path: Path) => references.resolved && references.redirects().fromOutput.get(path),
        isSourceOfProjectReferenceRedirect: (fileName: string) => useSourceOfReferences && !!thinProgram.getRedirectFromSourceFile(fileName),
        // Pure-JS port of stock Program.isEmittedFile: output-location logic
        // over options + program membership. Consulted by the watch-mode
        // resolutionCache invalidation path (isEmittedFileOfProgram).
        isEmittedFile: (file: string) => {
            if (options.noEmit) return false;
            const filePath = canonicalSourceFilePath(resolveHostFileName(file, host));
            // If this is source file, its not emitted file
            if (thinProgram.getSourceFileByPath(filePath)) return false;
            const out = options.outFile;
            if (out) {
                const outPath = canonicalSourceFilePath(resolveHostFileName(out, host));
                const outDtsPath = canonicalSourceFilePath(resolveHostFileName(ts.removeFileExtension(out) + ts.Extension.Dts, host));
                return filePath === outPath || filePath === outDtsPath;
            }
            const ignoreCase = !thinProgram.useCaseSensitiveFileNames();
            const currentDirectory = thinProgram.getCurrentDirectory();
            if (options.declarationDir && ts.containsPath(options.declarationDir, filePath, currentDirectory, ignoreCase)) {
                return true;
            }
            if (options.outDir) {
                return ts.containsPath(options.outDir, filePath, currentDirectory, ignoreCase);
            }
            if (ts.fileExtensionIsOneOf(filePath, ts.supportedJSExtensionsFlat) || ts.isDeclarationFileName(filePath)) {
                const filePathWithoutExtension = ts.removeFileExtension(filePath);
                return !!thinProgram.getSourceFileByPath(filePathWithoutExtension + ts.Extension.Ts)
                    || !!thinProgram.getSourceFileByPath(filePathWithoutExtension + ts.Extension.Tsx);
            }
            return false;
        },
        typesPackageExists: (packageName: string) => packagesMap().has(ts.getTypesPackageName(packageName)),
        packageBundlesTypes: (packageName: string) => !!packagesMap().get(packageName),
        // As stock; tsc --diagnostics reads them off the program.
        getNodeCount: () => checker.getNodeCount(),
        getIdentifierCount: () => checker.getIdentifierCount(),
        getSymbolCount: () => checker.getSymbolCount(),
        getTypeCount: () => checker.getTypeCount(),
        getInstantiationCount: () => checker.getInstantiationCount(),
        getRelationCacheSizes: () => checker.getRelationCacheSizes(),
        // Vestigial: TNB holds no JS-side bind/check diagnostic cache (Go owns
        // diagnostics), so undefined is the truthful cache-miss answer — its
        // one consumer (getRegionSemanticDiagnostics) treats it as "compute".
        getCachedSemanticDiagnostics: () => undefined,
        // Go-computed names (rides the resolution batch): @types packages the
        // program auto-included (options.types or typeRoots sweep).
        getAutomaticTypeDirectiveNames: () => getProgramResolutions().automaticTypeDirectiveNames,
        /** For the typings installer of tsserver, which looks for packages. */
        getUnresolvedImports: () => liveProject().program.getUnresolvedImports(),
        // Vestigial: the JS-side preprocessing diagnostic container is empty by
        // construction — Go surfaces resolution/processing diagnostics through
        // its own diagnostics RPCs (getProgramDiagnostics). No fork consumer.
        getFileProcessingDiagnostics: () => undefined,
        // Reads the lazily materialized resolution map (getProgramResolutions) —
        // the same data stock's resolvedModules cache answers.
        getResolvedModule: (file: any, moduleName: string, mode: any) =>
            getProgramResolutions().modules.get(file?.path)?.get(moduleName, mode),
        getResolvedModuleFromModuleSpecifier: (moduleSpecifier: any, sourceFile?: any) => {
            const file = sourceFile ?? ts.getSourceFileOfNode(moduleSpecifier);
            return thinProgram.getResolvedModule(file, moduleSpecifier.text, thinProgram.getModeForUsageLocation(file, moduleSpecifier));
        },
        // Reads the lazily materialized type-reference resolution map.
        getResolvedTypeReferenceDirective: (file: any, typeDirectiveName: string, mode: any) =>
            getProgramResolutions().typeRefs.get(file?.path)?.get(typeDirectiveName, mode),
        // Stock reads resolvedTypeReferenceDirectiveNames.get(file.path).get(
        // name, ref.resolutionMode || getDefaultResolutionModeForFile(file)) —
        // the same map the resolution batch materializes, so this answers with
        // stock's full entry (packageId included).
        getResolvedTypeReferenceDirectiveFromTypeReferenceDirective: (ref: any, sourceFile: any) => {
            const name = ref?.fileName;
            if (typeof name !== "string" || !name) return undefined;
            const mode = ref.resolutionMode ?? thinProgram.getDefaultResolutionModeForFile(sourceFile);
            return getProgramResolutions().typeRefs.get(sourceFile?.path)?.get(name, mode);
        },
        // Stock resolves the lib reference through resolvedLibReferences
        // (lib name → actual path). TNB libs always load from the fork's
        // packageRoot/lib (noembed), so the actual path is that directory plus
        // the lib file name — the same mapping the bundled-lib wire decode
        // uses. Live path: goToDefinition on /// <reference lib="..."/>.
        getLibFileFromReference: (ref: any) => {
            const libFileName = ts.getLibFileNameFromLibReference(ref);
            if (libFileName === undefined) return undefined;
            const candidate = bundledLibPathToHostPath("bundled:///libs/" + libFileName);
            // Membership-gated: a lib the program did not resolve (noLib, a
            // custom lib directory) answers undefined like stock.
            if (!programContainsFile(candidate)) return undefined;
            return getOrCreateSourceFile(candidate);
        },
        forEachResolvedProjectReference: (cb: (ref: ts.ResolvedProjectReference) => unknown) => ts.forEachResolvedProjectReference(references.resolved, cb),
        getResolvedProjectReferenceByPath: (path: Path) => references.byPath.get(path),
        // Stock container (config/file-processing diagnostics + common source
        // directory + builder reuseStateFromOldProgram). tsgo owns semantic
        // diagnostics, but builder consumers need a working container for
        // reuseStateFromOldProgram — give them the stock one per program
        // instance instead of throwing.
        getProgramDiagnosticsContainer: () => (diagnosticsContainer ??= ts.createProgramDiagnostics(() => undefined)),
        getCurrentPackagesMap: () => packagesMap(),
        structureIsReused,
        get sourceFileToPackageName() {
            return (packageNameByFile ??= collectPackageNames());
        },
        // Lazily materialized from the Go resolution batch on first access
        // (never at program creation — it is a whole-program dump). tsgo does
        // not retain failed lookup locations; entries keep the stock shape
        // with failedLookupLocations always empty.
        get resolvedModules() {
            return getProgramResolutions().modules;
        },
        get resolvedTypeReferenceDirectiveNames() {
            return getProgramResolutions().typeRefs;
        },
        // Vestigial: stock's lib-resolution cache, read back only by stock's
        // structure-reuse checks — tsgo owns program reuse.
        // getLibFileFromReference resolves lib references directly (above).
        resolvedLibReferences: undefined,
        // Go-aggregated tristate (tiny RPC, memoized): whether depth-0
        // non-declaration files use node:-prefixed core-module specifiers —
        // the auto-import specifier-style fallback (shouldUseUriStyleNodeCoreModules).
        get usesUriStyleNodeCoreModules() {
            return getUsesUriStyleNodeCoreModules();
        },
        writeFile: host?.writeFile?.bind(host) ?? (() => {}),
        forEachResolvedModule: (callback: any, file?: any) => forEachResolution(getProgramResolutions().modules, callback, file),
        forEachResolvedTypeReferenceDirective: (callback: any, file?: any) => forEachResolution(getProgramResolutions().typeRefs, callback, file),
        // Mode-aware cache of the automatic (@types / types-list) directive
        // resolutions, from the Go resolution batch.
        getAutomaticTypeDirectiveResolutions: () => getProgramResolutions().automaticTypeDirectiveResolutions,
    };

    registerProgramContext(thinProgram, programCtx);
    programCtx.thinProgram = thinProgram;

    for (const member of ["getSemanticDiagnostics", "getBindAndCheckDiagnostics"]) thinProgram[member] = timed("Check", thinProgram[member]);
    for (const member of ["emit", "emitBuildInfo"]) thinProgram[member] = timed("Emit", thinProgram[member]);

    // The program is whole by now: what the host throws leaves nothing half made.
    tellHostOfImports(programCtx, thinProgram, imports);
    return thinProgram;
}

/** Whether the files that `names` says and the options that decide on them are the ones that the program was made with. */
function hasStructureOf({ createdWith, options }: TnbProgramContext, { names, sortedNames }: TnbProgramNames, currentOptions: ts.CompilerOptions): boolean {
    return names.length > 0
        && ts.arrayIsEqualTo(createdWith.sortedNames, sortedNames)
        && !ts.changesAffectModuleResolution(options, currentOptions)
        && !ts.optionsHaveChanges(options, currentOptions, ts.sourceFileAffectingCompilerOptions);
}
const _extraFiles = new WeakMap<TnbProgramNames, FileNames>();
/** The files of the program with an extension that a plugin reads. */
function extraFilesOf(names: TnbProgramNames): FileNames {
    let files = _extraFiles.get(names);
    if (!files) _extraFiles.set(names, files = filesByPath(names.names.filter(isExtraExtensionFileName)));
    return files;
}

/** JS-side backing store for NodeHandle lazy cache slots (jsDoc,
 * type, …). Stock NodeObject is a plain mutable object; these slots are
 * written during lazy computation (e.g. services/jsDoc does
 * `node.jsDoc ??= []`). The handle's structural getters are getter-only, so a
 * plain assignment throws ("only a getter") — instead the setter caches here
 * and the getter shadows the Go-side fall-through with the cached value.
 * Module scope is load-bearing: the getters land once on the process-global
 * NodeHandle.prototype and must outlive any single program generation. */
const nodeHandleLazySlots = new WeakMap<object, Record<string, unknown>>();

function installNodeHandleHooks(s: any): void {
    installRemoteNodeTraversalHooks(s);
    const proc = tnbBridgeProcessState();
    if (proc.nodeHandlePatched) return;
    const NodeHandle = s.NodeHandle;
    if (!NodeHandle?.prototype) return;
    const proto = NodeHandle.prototype;
    // Resolve the handle to its full tsgo RemoteNode once, caching on the
    // instance so repeat reads skip the resolve() walk.
    const resolveSelf = (self: any): any => {
        if (self._resolvedNode === undefined || self._resolvedNode === null) {
            // A handle names its project, or the file that it belongs to. A miss is null, and asked again.
            self._resolvedNode = self.resolve() ?? null;
        }
        return self._resolvedNode;
    };
    // NodeHandle.getSourceFile() — scope manager calls this on declaration
    // handles to check if a symbol is from a lib file. Short-circuit to
    // project.program.getSourceFile(path) without full Node materialisation.
    if (typeof proto.getSourceFile !== "function") {
        proto.getSourceFile = function (this: any) {
            // A file-owned symbol's declaration (7.1: a file's own symbols are
            // shared by every program holding that file) names its exact file
            // and no project.
            const owner = this.fileOwner;
            return owner ? owner.record.file ?? this.fetchOwnerFile(owner) : this.canonicalProject.program.getSourceFile(this.path);
        };
    }
    // NodeHandle.fileName — a bare handle ({index, kind, path}) has no own
    // fileName. In the TS AST only SourceFile nodes carry `fileName`, so expose
    // it for SourceFile handles (resolve the real cased name, else fall back to
    // the always-present `path`) and undefined otherwise. This restores the AST
    // contract so downstream (remapDeclarationToHost, tsgoLibPaths) always sees
    // a string for SourceFile declarations instead of undefined.
    if (!Object.getOwnPropertyDescriptor(proto, "fileName")) {
        Object.defineProperty(proto, "fileName", {
            configurable: true,
            get() {
                if (this.kind !== SyntaxKind.SourceFile) return undefined;
                return this.getSourceFile()?.fileName ?? wireFileNameToHost(this.path);
            },
        });
    }
    // NodeHandle.originalFileName — stock moduleSpecifiers
    // (getAllModulePathsWorker) reads SourceFile.originalFileName; a SourceFile
    // handle without it silently computes garbage relative specifiers (".."),
    // tripping the completionEntryDetails auto-import assert
    // (moduleSpecifier === data.moduleSpecifier). Mirror the fileName getter.
    if (!Object.getOwnPropertyDescriptor(proto, "originalFileName")) {
        Object.defineProperty(proto, "originalFileName", {
            configurable: true,
            get() {
                if (this.kind !== SyntaxKind.SourceFile) return undefined;
                return this.getSourceFile()?.originalFileName ?? this.getSourceFile()?.fileName ?? wireFileNameToHost(this.path);
            },
        });
    }
    // NodeHandle.parent — rule code reads `.parent` on declarations. Resolve
    // the handle to a full tsgo Node, then read its parent.
    if (!Object.getOwnPropertyDescriptor(proto, "parent")) {
        Object.defineProperty(proto, "parent", {
            configurable: true,
            get() { return resolveSelf(this)?.parent; },
        });
    }
    // Position methods — a bare NodeHandle only carries {index, kind, path}.
    // When a full symbol's `declarations` (NodeHandles) are materialised to
    // ESTree (compat-eslint's lazy-estree `range(tn)` calls tn.getStart()/
    // getEnd()/getFullStart()), the handle would throw `getStart is not a
    // function`. The prefetch path uses light symbols (no declarations) and
    // never hits this, but the on-demand / lib-file fallback resolves full
    // symbols whose declaration handles DO get materialised. Delegate every
    // position accessor to the resolved RemoteNode so declaration → ESTree
    // conversion produces correct ranges instead of crashing.
    for (const m of ["getStart", "getEnd", "getFullStart", "getWidth", "getText", "getLeadingTriviaWidth", "getFullWidth"]) {
        if (typeof proto[m] !== "function") {
            proto[m] = function (...args: any[]) {
                const n = resolveSelf(this);
                return n && typeof n[m] === "function" ? n[m](...args) : undefined;
            };
        }
    }
    for (const p of ["pos", "end"]) {
        if (!Object.getOwnPropertyDescriptor(proto, p)) {
            Object.defineProperty(proto, p, {
                configurable: true,
                get() { return resolveSelf(this)?.[p]; },
            });
        }
    }
    // Structural-field delegation — a bare NodeHandle only carries
    // {index, kind, path}. Rules read declaration fields off symbol
    // declarations/valueDeclaration directly (e.g. no-base-to-string's
    // isSymbolToPrimitiveMethod reads `node.name`, then `.expression`,
    // `.text`; await-thenable reads `param.valueDeclaration.dotDotDotToken`).
    // Without these, the field is `undefined` and the rule crashes
    // (`Cannot read properties of undefined (reading 'kind')`). Delegate every
    // named child accessor (and a few scalar fields) to the resolved
    // RemoteNode, which exposes them with already-remapped child kinds.
    const STRUCTURAL_FIELDS = [
        "argument", "argumentExpression", "arguments", "assertsModifier", "asteriskToken",
        "attributes", "awaitModifier", "block", "body", "caseBlock", "catchClause", "checkType",
        "children", "className", "clauses", "closingElement", "closingFragment", "colonToken",
        "comment", "condition", "constraint", "declarationList", "declarations", "default", "defaultType",
        "dotDotDotToken", "elements", "elementType", "elseStatement", "endOfFileToken",
        "equalsGreaterThanToken", "equalsToken", "exclamationToken", "exportClause", "expression",
        "exprName", "extendsType", "falseType", "finallyBlock", "head", "heritageClauses",
        "importClause", "incrementor", "indexType", "initializer", "jsdocPropertyTags", "label",
        "left", "literal", "members", "modifiers", "moduleReference", "moduleSpecifier", "name",
        "namedBindings", "nameExpression", "namespace", "nameType", "objectAssignmentInitializer",
        "objectType", "openingElement", "openingFragment", "operand", "operatorToken",
        "parameterName", "parameters", "postfixToken", "properties", "propertyName", "qualifier",
        "questionDotToken", "questionToken", "readonlyToken", "right", "statement", "statements",
        "tag", "tagName", "tags", "template", "templateSpans", "thenStatement", "thisArg",
        "trueType", "tryBlock", "tupleNameSource", "type", "typeArguments", "typeExpression",
        "typeName", "typeParameter", "typeParameters", "types", "value", "variableDeclaration",
        "whenFalse", "whenTrue",
        // JSDoc nodes attached to a declaration. Needed so stock jsDoc helpers
        // (getJSDocCommentsAndTags / hasJSDocNodes) work when callers pass a bare
        // declaration handle — e.g. vue-component-meta's getDescription reads
        // ts.getJSDocCommentsAndTags(componentNode) where componentNode is a
        // symbol.valueDeclaration handle under a tsconfig-backed project.
        "jsDoc",
        // Scalar fields rules read directly off declaration nodes.
        "text", "flags", "modifierFlags", "operator", "keywordToken", "isExportEquals",
        // Binding/identity: createDefinitionFromSignatureDeclaration reads
        // decl.symbol (IndexInfo.declaration / Signature.declaration handles).
        "symbol",
    ];
    for (const f of STRUCTURAL_FIELDS) {
        if (!Object.getOwnPropertyDescriptor(proto, f)) {
            Object.defineProperty(proto, f, {
                configurable: true,
                get() { return resolveSelf(this)?.[f]; },
            });
        }
    }
    // Lazy cache slots — stock NodeObject is a plain mutable object and stock
    // code writes these during lazy computation. The structural getters above
    // (jsDoc/symbol/type) are getter-only, so `node.jsDoc ??= []` throws
    // "only a getter" (services/jsDoc, ts-lit-plugin). Make each lazy slot
    // writable with a JS-side WeakMap backing store: the getter returns the
    // cached value when set, else falls through to the Go-side getter; the
    // setter stores the JS-side value. Core AST fields (kind/pos/end/flags/
    // parent) stay read-only.
    const LAZY_CACHE_SLOTS = [
        "jsDoc",              // JSDocContainer.jsDoc (types.ts:959) — services getJSDocTagsWorker writes node.jsDoc ??= []
        "jsDocCache",         // JSDocArray.jsDocCache (types.ts:964) — array-level in stock; kept for parity
        "localSymbol",        // Declaration.localSymbol (types.ts:1759)
        "locals",             // LocalsContainer.locals (types.ts:969)
        "nextContainer",      // LocalsContainer.nextContainer (types.ts:970)
        "flowNode",           // FlowContainer.flowNode (types.ts:975)
        "endFlowNode",        // FunctionLike/ClassStaticBlock.endFlowNode (types.ts:2070/2177/4453)
        "returnFlowNode",     // FunctionLike/ClassStaticBlock.returnFlowNode (types.ts:2071/2178/4453)
        "type",               // type-carrying nodes (TypeNode/Expression.type)
        "transformFlags",     // Node.transformFlags (types.ts:946)
        "modifierFlagsCache", // Node.modifierFlagsCache (types.ts:945)
        "emitNode",           // Node.emitNode (types.ts:950)
        "original",           // Node.original (types.ts:949)
    ];
    for (const slot of LAZY_CACHE_SLOTS) {
        const prev = Object.getOwnPropertyDescriptor(proto, slot);
        if (typeof prev?.set === "function") continue; // already writable
        const prevGet = typeof prev?.get === "function" ? prev.get : undefined;
        Object.defineProperty(proto, slot, {
            configurable: true,
            get(this: any) {
                const rec = nodeHandleLazySlots.get(this);
                if (rec && slot in rec) return rec[slot];
                return prevGet ? prevGet.call(this) : undefined;
            },
            set(this: any, value: any) {
                let rec = nodeHandleLazySlots.get(this);
                if (!rec) {
                    rec = {};
                    nodeHandleLazySlots.set(this, rec);
                }
                rec[slot] = value;
            },
        });
    }
    // getChildren / forEachChild — some rules walk declaration subtrees.
    for (const m of ["getChildren", "forEachChild", "getChildCount", "getFirstToken", "getLastToken"]) {
        if (typeof proto[m] !== "function") {
            proto[m] = function (...args: any[]) {
                const n = resolveSelf(this);
                return n && typeof n[m] === "function" ? n[m](...args) : undefined;
            };
        }
    }
    // Remap NodeHandle.kind from raw tsgo SyntaxKind to fork SyntaxKind. The
    // kind is a constructor-set own property (a prototype getter would be
    // shadowed), so the native-preview NodeHandle constructor applies a remap
    // hook we install here. RemoteNode.kind is remapped via patchRemoteNodeKinds;
    // this keeps NodeHandle.kind consistent so `ts.isXxx(handle)` type-guards
    // (which compare against fork kind values) fire correctly.
    s.setNodeHandleKindRemap(remapKind);
    s.setDeclarationOf(nodeOfDeclaration);
    proc.nodeHandlePatched = true;
}

/** What the adapter puts on the client's classes, once for the process. `project`: any one, to reach the classes that the client does not export. */
function installClientHooks(project: TsgoSync.Project): void {
    patchSymbolProto(_sync);
    patchSignatureProto(_sync);
    patchSignatureFlagsRemap(_sync, project);
    patchRegistryWireShapes(project);
    installNodeHandleHooks(_sync);
    patchRemoteNodeKinds(requireClientModule("api", "node", "node.js").RemoteSourceFile.prototype);
}

function createTsgoChecker(programCtx: TnbProgramContext): any {
    const { lsHost, options } = programCtx;
    const sync = _sync;
    let project = programCtx.go.project;
    installClientHooks(project);

    /** Every entry into this checker runs it first: the program of tsserver goes on with an edit, and one that was closed is made again. */
    function ensureProject(): TsgoSync.Project {
        const live = programCtx.go.project;
        if (live !== project) {
            project = live;
            startSnapshotGeneration();
        }
        // Two programs that nothing distinguishes have one project: the objects are of the one that was asked last.
        if ((project as TnbFacadeProject).__tnbTypeChecker !== checkerProxyRef) (project as TnbFacadeProject).__tnbTypeChecker = checkerProxyRef;
        return project;
    }

    // ── Snapshot-generation caches ───────────────────────────────────
    // Every memo here holds handles bound to one Go snapshot. A new one inside
    // this checker's lifetime (ensureProject) replaces the whole object — a new
    // snapshot-bound memo cannot be forgotten by a clear list.
    const newSnapshotCaches = () => ({
        // tsgo's SourceFile by file name. Its node handles name that very parse
        // of the file: Go parses again when a text goes and comes back. Whether
        // the next snapshot has the same object is up to the client's
        // SourceFileCache, which goes by Go's report of changed files; asking it
        // for a file that did not change costs no request.
        tsgoSfCache: new Map<string, any>(),
        /** getSymbolAtLocation memo. Held weakly: the program drops the trees of a finished scan. */
        nodeSymbolCache: new WeakMap<any, any>(),
        // refineNavSymbol memo: the same symbol is refined once even when
        // queried from many reference sites (e.g. 100 refs to `foo`). Keyed by
        // symbol object identity (tsgo symbols are id-keyed singletons via
        // objectRegistry; host-bound symbols are real TS symbol objects).
        refinedSymBySym: new WeakMap<any, any>(),
        /** getSymbolsInScope memo, by location and meaning; see adapter. */
        symbolsInScopeCache: new WeakMap<any, Map<number, any[]>>(),
        /** Host→tsgo resolution memo (see rpc()). */
        rpcSymbolCache: new Map<any, any>(),
        mergedSymbolCache: new Map<any, any>(),
        nodeTypeCache: new Map<any, any>(),
        typeOfSymbolCache: new Map<any, any>(),
        // What a linter asks again for every overload, parameter and rule.
        /** Type of a symbol where the place does not matter (placeIsIrrelevant), by symbol. */
        typeElsewhereCache: new Map<any, any>(),
        /** Expected types of the arguments of the last call that was asked about. */
        lastArguments: undefined as { call: any; types: Map<number, any>; } | undefined,
        resolvedSignatureCache: new WeakMap<any, any>(),
        baseConstraintCache: new Map<any, any>(),
        typePredicateCache: new Map<any, any>(),
        aliasedSymbolCache: new Map<any, any>(),
        immediateAliasCache: new Map<any, any>(),
        propertiesCache: new Map<any, any>(),
        // Per-type name→property map, built lazily from the memoized
        // getPropertiesOfType result. Collapses N getPropertyOfType(name)
        // RPCs into 1 getPropertiesOfType RPC + JS lookup per type.
        propertyByNameCache: new Map<any, Map<string, any>>(),
        // Types for which getPropertiesOfType was used to bulk-fill propertyByNameCache.
        propertyBulkLoaded: new Set<any>(),
        // Per-type signature cache keyed by SignatureKind. Unifies the proto
        // (type.getCallSignatures/getConstructSignatures) and adapter
        // (checker.getSignaturesOfType) paths onto one RPC per (type, kind).
        signaturesByKindCache: new Map<any, Map<number, readonly any[]>>(),
        // Per-type base-types cache. Unifies proto (type.getBaseTypes) and adapter
        // (checker.getBaseTypes) onto one RPC per type.
        baseTypesCache: new Map<any, readonly any[]>(),
        // Object-literal completion batch (see ObjCompletionBatch).
        objCompletionPending: undefined as { hostNode: any; tsgoNode: any; results: any[] } | undefined,
        objCompletionBatch: undefined as ObjCompletionBatch | undefined,
        // getHostBoundSf memo: refineNavSymbol resolves the module parent of
        // ~2k scope symbols per completion, each walking declarations and
        // calling getHostBoundSf per declaration file. Repeating the
        // resolveHostFileName + getScriptVersion + a lookup per call
        // burned most of the completion wall. null = confirmed not host-parsed.
        hostBoundSfMemo: new Map<string, any>(),
        // Declaration files getHostBoundSf found without a host AST (peek
        // miss) -> the symbols refineNavSymbol refined while it was missing.
        // A later request that walks the file's host AST makes the program
        // serve it (onHostSourceFileServed), and the null memo and those
        // refinements are dropped: kept, the symbol's declarations stayed in
        // the remote AST while the request walked the host one — F12 into a
        // package, then implementation inside it answered [] and highlights
        // there lost the declaration.
        peekMissSyms: new Map<string, any[]>(),
    });
    let gen = newSnapshotCaches();
    /** Client IndexInfo → stock's: `type` beside `valueType`, and the declaration is a node. */
    function toStockIndexInfo(info: TsgoSync.IndexInfo): any {
        fixupType(info.valueType);
        fixupType(info.keyType);
        const stockInfo = { ...info, type: info.valueType, declaration: info.declaration && remapDeclarationToHost(nodeOfDeclaration(info.declaration), getHostBoundSf) };
        if (info.declaration) stockIndexInfoDeclarationHandles.set(stockInfo, info.declaration);
        return stockInfo;
    }

    /** The client's IndexInfo for a stock one toStockIndexInfo made: the client
     * reads `valueType` and resolves `declaration` as a NodeHandle, where the
     * stock info carries `type` and the resolved node. */
    function toClientIndexInfo(info: any): TsgoSync.IndexInfo {
        return {
            keyType: info.keyType,
            valueType: info.type ?? info.valueType,
            isReadonly: !!info.isReadonly,
            declaration: stockIndexInfoDeclarationHandles.get(info),
        };
    }

    function getRpcExportsOfModule(moduleSymbol: any): any[] {
        if (!moduleSymbol) return [];
        ensureProject();
        const bridge = resolveRpcSymbol(moduleSymbol);
        if (!bridge || typeof bridge.id !== "number" || bridge.id === 0) return [];
        return rpc().getExportsOfModule(bridge) ?? [];
    }

    function startSnapshotGeneration(): void {
        gen = newSnapshotCaches();
        // The tables of a symbol are memoized on the symbol, which outlives gen.
        _session.symbolTableEpoch++;
    }

    function getTsgoSourceFile(fileName: string): any {
        const hostFileName = toHostFileName(fileName), { program } = ensureProject();
        return memoGet(gen.tsgoSfCache, hostFileName, () => program.getSourceFile(toTsgoFileName(hostFileName)));
    }

    const isBelowSourceFile = (node: any): boolean => node.kind !== SyntaxKind.SourceFile;

    /**
     * Go's node for a node that a caller passes in: of its parse tree node, as stock takes
     * one, and only the node of the same kind with the same text. Go's tree has none for a
     * token that only the scanner sees (`(`, the `function` of a declaration).
     */
    function tsgoNodeOf(nodeIn: any, nodeTest?: (n: any) => boolean): any {
        const node = nodeIn && getParseTreeNode(nodeIn);
        // For a node that stock's test refuses, stock goes on and throws; tsgo panics, which ends the process.
        if (!node || nodeTest && !nodeTest(node)) return undefined;
        const fileName = ts.getSourceFileOfNode(node)?.fileName;
        const sf = fileName && getTsgoSourceFile(fileName);
        return node.kind === SyntaxKind.SourceFile ? sf : sf?.nodeWithSpan(node.pos, node.end, ts.isJSDocTypeAlias(node) ? SyntaxKind.TypeAliasDeclaration : node.kind);
    }

    /** Where a node of the host's is in Go's tree, for a question about a scope: the nearest node around it that is in both. */
    function tsgoPlaceOf(nodeIn: any): any {
        for (let node = nodeIn; node; node = node.parent) {
            const tsgoNode = tsgoNodeOf(node);
            if (tsgoNode) return tsgoNode;
        }
        return undefined;
    }

    /**
     * Stock's node builder leaves on the first name of `import("./m").Name` the symbol it stands for, and the
     * code fixes that write such a type add an import of that symbol instead. Go's nodes come without symbols,
     * but the text says which one it is. It is looked up only when somebody asks.
     */
    function nameImports(node: any, enclosingDeclaration: any): any {
        const file = ts.getSourceFileOfNode(enclosingDeclaration);
        const visit = (n: any): void => {
            if (ts.isLiteralImportTypeNode(n) && n.qualifier) {
                const name: any = ts.getFirstIdentifier(n.qualifier);
                Object.defineProperty(name, "symbol", { configurable: true, get: ts.memoize(() => importedSymbol(n, name.escapedText, file)) });
            }
            ts.forEachChild(n, visit);
        };
        if (node && file) visit(node);
        return node;
    }
    function importedSymbol({ argument, attributes }: any, name: any, file: any): any {
        const specifier = argument.literal.text;
        const module = adapter.tryFindAmbientModule(specifier)
            ?? adapter.getModuleSymbolForSourceFile(resolveImportFrom(file, specifier, attributes && ts.getResolutionModeOverride(attributes)));
        return module && publicSymbolsOf(adapter.tryGetMemberInModuleExports(name, module));
    }
    /** The file that an import of `specifier` in `file` would be of. */
    function resolveImportFrom(file: any, specifier: string, mode: any): { fileName: string; } | undefined {
        const host = programCtx.lsHost;
        // For an extension that TypeScript does not know, `./C.vue`, it looks for the declarations: `C.d.vue.ts`.
        const declaredFile = (f: string) => /\.d\.\w+\.ts$/.test(f) && !host.fileExists(f) ? f.replace(/\.d(\.\w+)\.ts$/, "$1") : f;
        const { resolvedModule } = resolveModuleName(
            specifier,
            file.fileName,
            options,
            {
                fileExists: f => host.fileExists(declaredFile(f)),
                readFile: f => host.readFile(f),
                directoryExists: host.directoryExists && (f => host.directoryExists(f)),
                realpath: host.realpath && (f => host.realpath(f)),
            },
            /*cache*/ undefined,
            /*redirectedReference*/ undefined,
            mode ?? programCtx.thinProgram.getDefaultResolutionModeForFile(file),
        );
        return resolvedModule && { fileName: declaredFile(resolvedModule.resolvedFileName) };
    }

    // ── Host↔tsgo symbol RPC boundary ────────────────────────────────
    // Two kinds of symbols flow through the checker surface:
    //   1. tsgo bridge symbols (native-preview _sync.Symbol) — their .id is a
    //      snapshot-registry handle that can cross the bridge.
    //   2. stock TS SymbolObjects — produced by the JS host's binder for
    //      host-bound SourceFiles (Volar virtual files, LS navigation) and by
    //      stock services aggregating symbols during completion. Their .id
    //      (getSymbolId) is NOT a bridge handle; sending it faults server-side
    //      ("symbol handle not found in snapshot registry").
    // Every RPC that can carry a Symbol argument goes through rpc(), a facade
    // over project.checker that resolves host symbols to their tsgo
    // counterpart (declaration position → tsgo node → tsgo symbol) before
    // forwarding. This is the single INBOUND dispatch point; the OUTBOUND
    // direction (tsgo symbol → host navigation symbol) is refineNavSymbol.
    // Adapter methods therefore never branch on a symbol's origin.

    function tsgoSymbolForHostDeclaration(decl: any): any {
        // A declaration without a name (a function or class expression, a type
        // literal, `export default …`) has no symbol "at" its node.
        const tsgoNode = tsgoNodeOf(decl.name ?? decl);
        if (!tsgoNode) return undefined;
        return (decl.name ? project.checker.getSymbolAtLocation(tsgoNode) : project.checker.getSymbolOfDeclaration(tsgoNode)) ?? undefined;
    }

    /**
     * Resolve any checker-surface symbol to one that can cross the tsgo
     * bridge. Bridge symbols pass through unchanged; host symbols resolve via
     * their declaration positions. Returns undefined only when the symbol has
     * no tsgo counterpart (e.g. declared solely in a host-only virtual file
     * with no tsgo mirror).
     */
    function resolveRpcSymbol(symbol: any): any {
        if (!symbol) return undefined;
        if (isTsgoBridgeSymbol(symbol)) return symbol;
        // The local side of an export (what a module's scope holds) names no
        // type: a checker shows `any` for it. It stands for the export, unless
        // the module has something else of that name: an import, or a
        // declaration that it does not export.
        if (symbol.exportSymbol && !(symbol.flags & ~SymbolFlags.ExportValue)) return resolveRpcSymbol(symbol.exportSymbol);
        if (gen.rpcSymbolCache.has(symbol)) return gen.rpcSymbolCache.get(symbol);
        let resolved: any;
        const decls = symbol.declarations?.length
            ? symbol.declarations
            : symbol.valueDeclaration ? [symbol.valueDeclaration] : [];
        for (const decl of decls) {
            if (decl.localSymbol === symbol) continue; // this declaration gives the export
            resolved = tsgoSymbolForHostDeclaration(decl);
            if (resolved) break;
        }
        gen.rpcSymbolCache.set(symbol, resolved);
        return resolved;
    }

    /** A checker Symbol argument (stock SymbolObject or bridge Symbol) — vs Node/Type/Signature. */
    function isSymbolArg(value: any): boolean {
        if (!value || typeof value !== "object") return false;
        if (typeof value.kind === "number") return false; // AST node
        if (typeof value.escapedName === "string") return true;
        const BridgeSymbol = _sync?.Symbol;
        return !!BridgeSymbol && value instanceof BridgeSymbol;
    }

    const rpcFacadeByChecker = new WeakMap<any, any>();
    function makeRpcFacade(rawChecker: any): any {
        const wrappedByProp = new Map<PropertyKey, any>();
        return new Proxy(rawChecker, {
            get(target: any, prop: string | symbol) {
                const cached = wrappedByProp.get(prop);
                if (cached) return cached;
                const val = target[prop];
                if (typeof val !== "function") return val;
                const fn = (...args: any[]) => {
                    for (let i = 0; i < args.length; i++) {
                        if (isSymbolArg(args[i])) {
                            args[i] = resolveRpcSymbol(args[i]);
                            // A symbol with no tsgo counterpart has no answer
                            // on this checker; undefined is the RPC "no result".
                            if (args[i] === undefined) return undefined;
                        }
                    }
                    return val.apply(target, args);
                };
                wrappedByProp.set(prop, fn);
                return fn;
            },
        });
    }

    /**
     * The single RPC-forwarding boundary for symbol-carrying checker calls.
     * Every adapter call that may receive a Symbol argument MUST go through
     * this facade rather than project.checker. Symbol-free calls (node/type/
     * signature queries — the lint hot path) go to project.checker directly
     * and must not pay the facade's per-call argument scan; the checker proxy
     * therefore requires every symbol-accepting tsgo method to have an
     * explicit adapter entry, keeping its unknown-method forward symbol-free.
     */
    function rpc(): any {
        const raw = project.checker;
        let facade = rpcFacadeByChecker.get(raw);
        if (!facade) {
            facade = makeRpcFacade(raw);
            rpcFacadeByChecker.set(raw, facade);
        }
        return facade;
    }

    const memoGet = <K, V>(cache: { has(key: K): boolean; get(key: K): V | undefined; set(key: K, value: V): unknown; }, key: K, compute: () => V): V => {
        if (cache.has(key)) return cache.get(key)!;
        const v = compute();
        cache.set(key, v);
        return v;
    };

    // Stock's type-returning checker methods never return undefined: what has no type
    // answers with the error type (a host-bound symbol without a tsgo counterpart, say).
    const errorType = () => fixupType(project.checker.getErrorType());

    // ── Object-literal completion batch ──────────────────────────────
    // Stock Completions.getPropertiesForObjectExpression makes O(3N) checker
    // calls for a union contextual type: getPromisedTypeOfPromise per member,
    // then isArrayLikeType / isTypeInvalidDueToUnionDiscriminant /
    // typeHasCallOrConstructSignatures per member of the filtered union — each
    // one a synchronous NAPI round trip through this adapter. getContextualType
    // records the last object-literal / JSX-attributes query; the first
    // per-member call then runs the whole pipeline server-side in ONE composite
    // RPC (getPropertiesForObjectExpression) and seeds the answers below, so
    // the remaining stock calls become cache hits. Every seeded answer is
    // exactly what the corresponding per-call RPC would have returned; any
    // cache miss falls through to the original RPC, so this is purely a
    // batching layer.
    interface ObjCompletionBatch {
        hostNode: any;
        completionsType: any;
        promised: Map<any, any>; // contextual member → promised type | null
        pfMembers: any[]; // members surviving the promise filter, in order
        pf: any; // union of pfMembers
        merged: any; // pf ∪ completionsType, when applicable
        isFinalUnion: boolean;
        verdicts: Map<any, { isArrayLike: boolean; invalidDueToUnionDiscriminant: boolean; hasCallOrConstructSignatures: boolean }>;
        filteredMembers: any[]; // final members surviving the stock filter
        properties: any[];
    }

    const sameTypeList = (a: readonly any[], b: readonly any[]): boolean =>
        a.length === b.length && a.every((t, i) => t === b[i]);

    // A batch only answers queries while the stock pipeline is still working on
    // the same object literal; when a new object-literal contextual query
    // arrives, the next per-member call recomputes for the new node (the
    // discriminant verdicts are node-dependent).
    const activeObjCompletionBatch = (): ObjCompletionBatch | undefined => {
        const b = gen.objCompletionBatch;
        if (!b) return undefined;
        if (gen.objCompletionPending && gen.objCompletionPending.hostNode !== b.hostNode) return undefined;
        return b;
    };

    // Fires the composite RPC when `memberType` is the contextual type (or one
    // of its already-materialized union members) recorded for the pending
    // object-literal completion. Union members are matched via __tsgoTypesMemo
    // only: completions.ts reads `.types` before filtering, so the memo is
    // already populated and this check never issues an RPC of its own.
    const tryStartObjCompletionBatch = (memberType: any): ObjCompletionBatch | undefined => {
        const pending = gen.objCompletionPending;
        if (!pending) return undefined;
        let contextualType: any;
        for (const t of pending.results) {
            if (!t) continue;
            if (t === memberType || (Array.isArray(t.__tsgoTypesMemo) && t.__tsgoTypesMemo.includes(memberType))) {
                contextualType = t;
                break;
            }
        }
        if (!contextualType) return undefined;
        // Stock's completionsType is the result of the LAST getContextualType
        // call on the node (ContextFlags.IgnoreNodeInferences). The adapter
        // drops context flags, so this is normally === contextualType and the
        // merged-union branch stays dead, matching the stock comparison.
        const last = pending.results[pending.results.length - 1];
        const completionsType = last && last !== contextualType ? last : undefined;
        const info = project.checker.getPropertiesForObjectExpression(contextualType, completionsType, pending.tsgoNode);
        if (!info) return undefined;
        const TF = sync.TypeFlags;
        const promised = new Map<any, any>();
        const pfMembers: any[] = [];
        for (const m of info.members) {
            fixupType(m.type);
            if (m.promisedType) fixupType(m.promisedType);
            promised.set(m.type, m.promisedType ?? null);
            if (!m.promisedType) pfMembers.push(m.type);
        }
        fixupType(info.promiseFilteredType);
        if (info.mergedType) fixupType(info.mergedType);
        const verdicts = new Map<any, any>();
        for (const fm of info.finalMembers) {
            fixupType(fm.type);
            // Primitive members were skipped server-side (stock short-circuits
            // before any checker call); leave them out so an unexpected query
            // falls through to the real RPC instead of a fabricated verdict.
            if ((fm.type.flags & TF.Primitive) === 0) verdicts.set(fm.type, fm);
            if (fm.apparentProperties && !gen.propertiesCache.has(fm.type)) {
                gen.propertiesCache.set(fm.type, fm.apparentProperties);
            }
        }
        for (const t of info.filteredTypes) fixupType(t);
        const finalType = info.mergedType ?? info.promiseFilteredType;
        const isFinalUnion = info.finalMembers.length > 0;
        // Non-union final type: stock calls type.getApparentProperties() on it,
        // which routes through gen.propertiesCache — seed it.
        if (!isFinalUnion && finalType && !gen.propertiesCache.has(finalType)) {
            gen.propertiesCache.set(finalType, info.properties);
        }
        gen.objCompletionBatch = {
            hostNode: pending.hostNode,
            completionsType,
            promised,
            pfMembers,
            pf: info.promiseFilteredType,
            merged: info.mergedType,
            isFinalUnion,
            verdicts,
            filteredMembers: info.filteredTypes,
            properties: info.properties as any[],
        };
        return gen.objCompletionBatch;
    };

    const resolvePropertyOfType = (type: any, name: string): any => {
        if (!type) return undefined;
        let byName = gen.propertyByNameCache.get(type);
        if (!byName) {
            byName = new Map<string, any>();
            gen.propertyByNameCache.set(type, byName);
        }
        if (byName.has(name)) return byName.get(name);
        // One getPropertiesOfType RPC per type replaces many getPropertyOfType RPCs.
        if (!gen.propertyBulkLoaded.has(type)) {
            gen.propertyBulkLoaded.add(type);
            const props = memoGet(gen.propertiesCache, type, () => objectRegistryOf(project.checker).fetchPropertiesOfType(type));
            for (const p of props) {
                if (p?.name) byName.set(p.name, p);
            }
            if (byName.has(name)) return byName.get(name);
        }
        const direct = project.checker.getPropertyOfType(type, name);
        byName.set(name, direct);
        return direct;
    };

    const getSignaturesCached = (type: any, kind: number): readonly any[] => {
        let byKind = gen.signaturesByKindCache.get(type);
        if (!byKind) { byKind = new Map(); gen.signaturesByKindCache.set(type, byKind); }
        const hit = byKind.get(kind);
        if (hit !== undefined) return hit;
        const r = objectRegistryOf(project.checker).fetchSignaturesOfType(type, kind);
        byKind.set(kind, r);
        return r;
    };

    const getBaseTypesCached = (type: any): readonly any[] => {
        return memoGet(gen.baseTypesCache, type, () => objectRegistryOf(project.checker).fetchBaseTypes(type));
    };

    // Faithful forward: tsgo GetTypeAtLocation (checker getTypeOfNode) handles
    // assertion, call, property/element access, and non-null expressions the
    // same way stock does. The former per-kind dispatch here compensated for
    // the position-based getTypeAtPosition era of the bridge and is obsolete
    // now that the node-based RPC exists.
    function computeGetTypeAtLocation(tsgoNode: any): any {
        const t = project.checker.getTypeAtLocation(tsgoNode);
        if (t) fixupType(t);
        return t;
    }

    // ── Build adapter object ─────────────────────────────────────────
    /** Peek misses seen by the refineNavSymbol call in progress. */
    let refineMisses: Set<string> | undefined;
    programCtx.onHostSourceFileServed = peekedNames => {
        for (const fileName of peekedNames) {
            const syms = gen.peekMissSyms.get(fileName);
            if (!syms) continue;
            gen.peekMissSyms.delete(fileName);
            gen.hostBoundSfMemo.delete(fileName);
            for (const sym of syms) gen.refinedSymBySym.delete(sym);
        }
    };
    const getHostBoundSf = (fileName: string): any | undefined => {
        const memo = gen.hostBoundSfMemo.get(fileName);
        if (memo !== undefined) {
            if (memo === null && refineMisses && gen.peekMissSyms.has(fileName)) refineMisses.add(fileName);
            return memo === null ? undefined : memo;
        }
        // Lib files never take the host-parse path (libraryFile), so probing them
        // here only materializes a tsgo-backed skeleton (readFile +
        // computeLineStarts on lib.dom.d.ts, per generation) to then reject
        // it. Skip the program lookup entirely.
        const hostFileName = toHostFileName(fileName);
        if (isBundledLibPath(fileName) || isHostLibFile(hostFileName)) {
            gen.hostBoundSfMemo.set(fileName, null);
            return undefined;
        }
        // A .d.ts the host does not serve (open editor tab or virtual
        // overlay) — node_modules, or an unopened project .d.ts — is never
        // materialized here: getSourceFile would run a full host parse +
        // binder for it (getCodeFixes spelling on a 20k-member intersection
        // .d.ts burned ~50ms per keystroke). The host AST the program already
        // holds for it is used as is: a Language Service request inside that
        // file walks that AST, and FAR finds references only when the
        // symbol's declarations live in it (stock's getSymbolScope compares
        // SourceFile identity), so documentHighlights there was empty.
        if (hostFileName.endsWith(".d.ts")
            && !(programCtx.hostServesOpenFiles
                && hasHostBoundSymbols(hostFileName)
                && (hostHasScriptSnapshot(lsHost, hostFileName, hostFileName)
                    || programCtx.go.texts.held.has(canonicalSourceFilePath(hostFileName))))) {
            const sf = programCtx.thinProgram.__tnbPeekHostSourceFile(fileName) ?? null;
            gen.hostBoundSfMemo.set(fileName, sf);
            if (!sf) {
                if (!gen.peekMissSyms.has(fileName)) gen.peekMissSyms.set(fileName, []);
                refineMisses?.add(fileName);
            }
            return sf ?? undefined;
        }
        const sf = programCtx.thinProgram.getSourceFile(fileName);
        // The file is bound when it is read.
        void sf?.statements;
        // Soft-P′ soft-bound disk/node_modules files carry binder fields
        // (ExportSpecifier.symbol) without the overlay identity brand.
        if (!isHostParsedSourceFile(sf)) {
            gen.hostBoundSfMemo.set(fileName, null);
            return undefined;
        }
        gen.hostBoundSfMemo.set(fileName, sf);
        return sf;
    };
    /** A module is declared by the file of the program, with or without its tree: the services read more of it than the client's file has. */
    const hostDeclaration = (declaration: any): any =>
        declaration?.kind === SyntaxKind.SourceFile
            ? getHostBoundSf(declaration.fileName) ?? programCtx.thinProgram.getSourceFileByPath(canonicalSourceFilePath(declaration.fileName)) ?? declaration
            : remapDeclarationToHost(declaration, getHostBoundSf);
    const refineNavSymbol = (sym: any) => {
        if (!sym || !isTsgoBridgeSymbol(sym)) return sym;
        if (!sym.storage.registry) sym[givenBy] = checkerRef;
        const cached = gen.refinedSymBySym.get(sym);
        if (cached !== undefined) return cached;
        const outer = refineMisses;
        const misses = refineMisses = new Set<string>();
        try {
            return refineNavSymbolUncached(sym);
        }
        finally {
            refineMisses = outer;
            for (const fileName of misses) {
                gen.peekMissSyms.get(fileName)?.push(sym);
                outer?.add(fileName);
            }
        }
    };
    const refineNavSymbolUncached = (sym: any) => {
        const host = hostBinderSymbol(sym, getHostBoundSf);
        // The way back is exact, and costs no request.
        if (host) gen.rpcSymbolCache.set(host, sym);
        const refined = host ?? remapSymbolDeclarationsToHost(sym, hostDeclaration);
        gen.refinedSymBySym.set(sym, refined);
        return refined;
    };
    /** Every answer of this checker that is a symbol, or a list of symbols, passes here. */
    const publicSymbolsOf = (answer: any): any => {
        if (!Array.isArray(answer)) return refineNavSymbol(answer);
        const [first] = answer;
        return Array.isArray(first) || isTsgoBridgeSymbol(first) ? answer.map(publicSymbolsOf) : answer;
    };

    let checkerProxyRef: any, checkerRef: WeakRef<any>;

    function getSymbolFlagsImpl(symbol: any, excludeLocalMeanings?: boolean): number {
        if (!symbol) return 0;
        let flags = excludeLocalMeanings ? 0 : (typeof symbol.flags === "number" ? symbol.flags : 0);
        let current = symbol;
        const seen = new Set<any>();
        const isAliasSymbol = (s: any) => !!s && (((s.flags ?? 0) & SymbolFlags.Alias) || !!s.target);

        if (isAliasSymbol(current)) {
            const hostResolved = resolveHostAliasedSymbol(current);
            if (hostResolved && hostResolved !== current) {
                if (typeof hostResolved.flags === "number") flags |= hostResolved.flags;
                current = hostResolved;
            }
        }

        ensureProject();
        while (isAliasSymbol(current) && !seen.has(current)) {
            seen.add(current);
            let target = rpc().getImmediateAliasedSymbol(current);
            if (!target || target === current) {
                target = current.target;
            }
            if (!target) return SymbolFlags.All; // an import that leads nowhere can be anything
            if (target === current) break;
            if (typeof target.flags === "number") flags |= target.flags;
            current = target;
        }

        return flags;
    }

    const adapter: any = {
        // ── Node-based hot queries (find tsgo node → use tsgo's own API) ──
        getTypeAtLocation(node: any): any {
            ensureProject();
            // Stock (checker.ts:1714-1716): getParseTreeNode(nodeIn) then
            // getTypeOfNode, else errorType. Walk original before position map.
            return memoGet(gen.nodeTypeCache, node, () => {
                const t0 = profileEnabled ? Date.now() : 0;
                const tsgoNode = tsgoNodeOf(node);
                if (!tsgoNode) {
                    if (profileEnabled) { const d = Date.now() - t0; _stats.queryCount++; _stats.queryMs += d; _stats.getTypeCount++; _stats.getTypeMs += d; }
                    return errorType();
                }
                const r = computeGetTypeAtLocation(tsgoNode);
                if (profileEnabled) { const d = Date.now() - t0; _stats.queryCount++; _stats.queryMs += d; _stats.getTypeCount++; _stats.getTypeMs += d; }
                return r;
            });
        },
        getSymbolAtLocation(nodeIn: any): any {
            ensureProject();
            const node = getParseTreeNode(nodeIn);
            return node && memoGet(gen.nodeSymbolCache, node, () => {
                const t0 = profileEnabled ? Date.now() : 0;
                const tsgoNode = tsgoNodeOf(node);
                const symbol = tsgoNode ? project.checker.getSymbolAtLocation(tsgoNode)
                    // The tokens that Go's tree has no node for and stock answers: the keyword of a function,
                    // a class, a constructor or an export assignment, the `=>` of a type. Go finds them by place.
                    : ts.isKeyword(node.kind) || node.kind === SyntaxKind.EqualsGreaterThanToken ? project.checker.getSymbolAtPosition(toTsgoFileName(ts.getSourceFileOfNode(node).fileName), node.end - 1)
                    : undefined;
                if (profileEnabled) { _stats.getSymCount++; _stats.getSymMs += Date.now() - t0; }
                return symbol;
            });
        },
        getTypeOfSymbolAtLocation(symbol: any, location: any): any {
            ensureProject();
            // Stock's TypeChecker.getTypeOfSymbolAtLocation always returns a Type
            // (never undefined). Returning undefined lets tryGetReturnTypeOfFunction
            // crash on `type.symbol` (cluster E: typeDefinition at `return`).
            // errorType() converges undefined onto a real
            // Type, incl. the cold-prefix case before checker intrinsics are wired.
            const elsewhere = symbol && location && placeIsIrrelevant(symbol, location);
            if (elsewhere && gen.typeElsewhereCache.has(symbol)) return gen.typeElsewhereCache.get(symbol);
            const tsgoNode = tsgoNodeOf(location);
            if (tsgoNode) {
                const t = rpc().getTypeOfSymbolAtLocation(symbol, tsgoNode);
                if (t) {
                    fixupType(t);
                    if (elsewhere) gen.typeElsewhereCache.set(symbol, t);
                    return t;
                }
            }
            // Auto-import completion entries may query export symbols at virtual-doc
            // locations where the host AST node has no tsgo mirror yet — fall back
            // to the location-independent type.
            return fixupType(rpc().getTypeOfSymbol(symbol)) ?? errorType();
        },
        getContextualType(node: any, contextFlags?: number): any {
            ensureProject();
            const tsgoNode = tsgoNodeOf(node, isBelowSourceFile);
            if (!tsgoNode) return undefined;
            // ContextFlags (e.g. IgnoreNodeInferences) are implemented natively
            // by tsgo's checker — forward them (issue #5: goToDefinition's
            // object-literal path re-queries with IgnoreNodeInferences to drop
            // the literal's own inferred members).
            const t = project.checker.getContextualType(tsgoNode, contextFlags ?? 0);
            if (t) fixupType(t);
            // Record object-literal / JSX-attributes contextual queries: stock
            // completions asks these right before getPropertiesForObjectExpression,
            // which lets the per-member calls below collapse into one batch RPC.
            if (node.kind === SyntaxKind.ObjectLiteralExpression || node.kind === SyntaxKind.JsxAttributes) {
                const pending = gen.objCompletionPending;
                if (pending && pending.hostNode === node) {
                    pending.results.push(t);
                }
                else {
                    gen.objCompletionPending = { hostNode: node, tsgoNode, results: [t] };
                }
            }
            return t;
        },
        getResolvedSignature(node: any): any {
            ensureProject();
            return node && memoGet(gen.resolvedSignatureCache, node, () => {
                const tsgoNode = tsgoNodeOf(node, ts.isCallLikeExpression);
                return tsgoNode && project.checker.getResolvedSignature(tsgoNode);
            });
        },
        // Signature help uses CheckMode.IsForSignatureHelp + cache clear — not
        // the ordinary getResolvedSignature RPC. Stock fills candidatesOutArray
        // as a side effect; we push into the caller-supplied array and return
        // the resolved signature.
        getResolvedSignatureForSignatureHelp(node: any, candidatesOutArray?: any[], argumentCount?: number): any {
            ensureProject();
            const tsgoNode = tsgoNodeOf(node, ts.isCallLikeExpression);
            if (!tsgoNode) return undefined;
            const { resolved, candidates } = project.checker.getResolvedSignatureForSignatureHelp(tsgoNode, argumentCount ?? node.arguments?.length ?? 0);
            if (candidatesOutArray) {
                candidatesOutArray.length = 0;
                for (const c of candidates) candidatesOutArray.push(c);
            }
            return resolved;
        },
        getExpandedParameters(signature: any, skipUnionExpanding?: boolean): any {
            if (!signature) return [];
            ensureProject();
            return project.checker.getExpandedParameters(signature, skipUnionExpanding);
        },
        hasEffectiveRestParameter(signature: any): boolean {
            if (!signature) return false;
            ensureProject();
            return project.checker.hasEffectiveRestParameter(signature);
        },
        getContextualTypeForObjectLiteralElement(element: any, _contextFlags?: number): any {
            if (!element) return undefined;
            ensureProject();
            const tsgoNode = tsgoNodeOf(element, n => ts.isObjectLiteralElement(n) && !ts.isJsxSpreadAttribute(n));
            if (!tsgoNode) return undefined;
            // LS callers omit flags; Go defaults to ContextFlagsNone.
            const t = project.checker.getContextualTypeForObjectLiteralElement(tsgoNode, 0);
            if (t) fixupType(t);
            return t;
        },
        // signatureHelp / convertParamsToDestructuredObject: parameter optionality.
        // Host ParameterDeclaration → tsgo mirror (same mapping as isDeclarationVisible).
        isOptionalParameter(node: any): boolean {
            if (!node) return false;
            ensureProject();
            const tsgoNode = tsgoNodeOf(node);
            if (!tsgoNode) return false;
            return !!project.checker.isOptionalParameter(tsgoNode);
        },
        // symbolDisplay / references: whether a signature decl is the overload
        // implementation body. Host SignatureDeclaration → tsgo mirror.
        isImplementationOfOverload(node: any): boolean {
            if (!node) return false;
            ensureProject();
            const tsgoNode = tsgoNodeOf(node);
            if (!tsgoNode) return false;
            return !!project.checker.isImplementationOfOverload(tsgoNode);
        },
        // SymbolDisplay / references: enum member constant value (e.g.
        // "(enum member) Color.Red = 1"). Host AST nodes must be mapped to
        // tsgo RemoteNode — bare getConstantValue RPC dies in getNodeId.
        getConstantValue(node: any): string | number | undefined {
            if (!node) return undefined;
            ensureProject();
            const tsgoNode = tsgoNodeOf(node, n => ts.isEnumMember(n) || ts.isExpression(n));
            if (!tsgoNode) return undefined;
            return project.checker.getConstantValue(tsgoNode);
        },
        // SymbolDisplay resolves a type parameter's owning signature from its
        // declaration ("(type parameter) T in pick<...>"). Declarations reaching
        // here are JS-side AST nodes (post declaration-remap); map to the tsgo
        // mirror before the RPC, same as getResolvedSignature above.
        getSignatureFromDeclaration(declaration: any): any {
            if (!declaration) return undefined;
            ensureProject();
            // Stock (checker.ts:1796-1798): getParseTreeNode(declarationIn, isFunctionLike).
            const tsgoNode = tsgoNodeOf(declaration, isFunctionLike);
            if (!tsgoNode) return undefined;
            return project.checker.getSignatureFromDeclaration(tsgoNode);
        },
        getTypeFromTypeNode(typeNode: any): any {
            ensureProject();
            const tsgoNode = tsgoNodeOf(typeNode, n => n.kind !== SyntaxKind.EndOfFileToken && isBelowSourceFile(n));
            if (!tsgoNode) return errorType();
            const t = project.checker.getTypeFromTypeNode(tsgoNode);
            if (t) fixupType(t);
            return t;
        },

        // ── Type/Symbol-object queries ──
        getTypeOfSymbol(symbol: any): any {
            if (!symbol) return undefined;
            ensureProject();
            return memoGet(gen.typeOfSymbolCache, symbol, () => {
                const t = rpc().getTypeOfSymbol(symbol);
                if (t) { fixupType(t); return t; }
                // Stock getTypeOfSymbol never returns undefined (checker.ts:12960):
                // value/function/class/… kinds compute a type, every other kind
                // (incl. Interface/TypeAlias/TypeParameter) falls through to errorType.
                // rpc() returns undefined only for a host-only symbol — one with no
                // tsgo counterpart. That symbol has no checker on either side: the
                // host binder (bindSourceFile) produces symbols, not types, and tsgo
                // has no mirror of the file to compute one. So no computed type exists.
                // errorType is the faithful answer for the reachable host-only shape
                // (the type-tree plugin's declaration-less symbol, flags 0 → stock's
                // fallthrough) and the honest "unknown" sentinel otherwise — the same
                // convergence getTypeAtLocation / getTypeOfSymbolAtLocation already
                // apply for unmapped nodes. Known gap: a host-only symbol that is a
                // value/function/class has no computable type here, unlike stock.
                return errorType();
            });
        },
        getDeclaredTypeOfSymbol(symbol: any): any {
            if (!symbol) return undefined;
            ensureProject();
            const t = rpc().getDeclaredTypeOfSymbol(symbol);
            if (t) { fixupType(t); return t; }
            // Stock: `tryGetDeclaredTypeOfSymbol(symbol) || errorType` — never
            // undefined. Host-bound (volar virtual-doc) symbols have no tsgo
            // counterpart, so rpc() returns undefined; converge onto errorType.
            return errorType();
        },
        // Symbol-only queries the scope manager uses — see delegation in the
        // stubs section below (getShorthandAssignmentValueSymbol etc.).

        // Host enclosingDeclaration → tsgo mirror (getNodeId needs RemoteNode).
        typeToTypeNode(type: any, enclosingDeclaration?: any, flags?: number): any {
            if (!type) return undefined;
            ensureProject();
            const tsgoLocation = tsgoPlaceOf(enclosingDeclaration);
            const decoded = project.checker.typeToTypeNode(type, tsgoLocation, flags);
            if (!decoded) return undefined;
            const typeNode = nameImports(toFactoryNode(decoded), enclosingDeclaration);
            attachTypeReferenceSymbols(adapter, type, typeNode);
            // MultilineObjectLiterals gate of stock NodeBuilder.
            applyWriteTypeEmitFlagsForFormat(typeNode, flags);
            return typeNode;
        },
        // Stock typeToString → NodeBuilder uses enclosingDeclaration for
        // alias/`typeof`/indexed-access reuse (UseAliasDefinedOutsideCurrentScope
        // alone is not enough for annotation reuse). Map host → tsgo mirror.
        typeToString(type: any, enclosing?: any, flags?: number): string {
            ensureProject();
            const tsgoLocation = tsgoPlaceOf(enclosing);
            return project.checker.typeToString(type, tsgoLocation, flags);
        },
        // SymbolDisplay formats type-parameter-typed variables via the checker
        // nodebuilder ("const row: Row extends BaseRow"). The tsgo RPC decodes
        // the built declaration node; host-bound enclosing declarations are
        // mapped to their tsgo mirror (name resolution scope), else omitted.
        typeParameterToDeclaration(parameter: any, enclosingDeclaration?: any, flags?: number): any {
            if (!parameter) return undefined;
            ensureProject();
            const tsgoLocation = tsgoPlaceOf(enclosingDeclaration);
            const decoded = project.checker.typeParameterToDeclaration(parameter, tsgoLocation, flags);
            if (!decoded) return undefined;
            const node = nameImports(toFactoryNode(decoded), enclosingDeclaration);
            // The decoded AST has no binder symbols; stock's declaration name carries one.
            if (parameter.symbol) node.name.symbol = parameter.symbol;
            return applySingleLineEmitFlagsToDeclaration(node);
        },
        applySingleLineEmitFlags(node: any): any {
            return applySingleLineEmitFlagsRecursive(node);
        },
        // SymbolDisplay renders "interface Wrap<W>" / "type Pair<P> = ..." by
        // asking for the symbol's type parameter declarations and printing them
        // as a list. Symbols reaching here can be host binder symbols (post
        // declaration-remap); resolve to the tsgo counterpart first. The printer
        // only needs an array with NodeArray shape (pos/end/hasTrailingComma).
        symbolToTypeParameterDeclarations(symbol: any, enclosingDeclaration?: any, flags?: number): any {
            if (!symbol) return undefined;
            ensureProject();
            const rpcSym = resolveRpcSymbol(symbol);
            if (!rpcSym) return undefined;
            const tsgoLocation = tsgoPlaceOf(enclosingDeclaration);
            const nodes = (project.checker.symbolToTypeParameterDeclarations(rpcSym, tsgoLocation, flags) ?? []).map(toFactoryNode);
            if (nodes.length) {
                // Stock builds each declaration from the symbol's local type
                // parameters in order, its name carrying the parameter's
                // symbol, which the printer writes as a typeParameterName part.
                const typeParameters = checkerProxyRef.getLocalTypeParametersOfClassOrInterfaceOrTypeAlias(rpcSym);
                nodes.forEach((node: any, i: number) => {
                    const tpSymbol = typeParameters?.[i]?.symbol;
                    if (node?.name && tpSymbol && !node.name.symbol) node.name.symbol = tpSymbol;
                });
            }
            const list: any = nodes.slice();
            list.pos = -1;
            list.end = -1;
            list.hasTrailingComma = false;
            return list;
        },
        // signatureHelp itemInfoForParameters builds ParameterDeclaration nodes
        // via symbolToParameterDeclaration. Host symbols → resolveRpcSymbol;
        // enclosingDeclaration is host-bound → map to tsgo mirror.
        symbolToParameterDeclaration(symbol: any, enclosingDeclaration?: any, flags?: number): any {
            if (!symbol) return undefined;
            ensureProject();
            const rpcSym = resolveRpcSymbol(symbol);
            if (!rpcSym) return undefined;
            const tsgoLocation = tsgoPlaceOf(enclosingDeclaration);
            const decoded = project.checker.symbolToParameterDeclaration(rpcSym, tsgoLocation, flags);
            if (!decoded) return undefined;
            const node = toFactoryNode(decoded);
            if (node.type) {
                let typeParams: readonly any[] | undefined;
                const paramDecl = rpcSym.valueDeclaration ?? rpcSym.declarations?.[0];
                // Only bridge-side: stock has no question for a signature here.
                const tsgoParent = tsgoNodeOf(paramDecl?.parent, isFunctionLike);
                if (tsgoParent) {
                    const sig = project.checker.getSignatureFromDeclaration(tsgoParent);
                    typeParams = sig?.typeParameters ?? sig?.target?.typeParameters;
                    if (typeParams) for (const t of typeParams) fixupType(t);
                }
                attachTypeParameterNameSymbols(node.type, typeParams);
            }
            return applySingleLineEmitFlagsToDeclaration(node);
        },
        getLocalTypeParametersOfClassOrInterfaceOrTypeAlias(symbol: any): any {
            if (!symbol) return undefined;
            ensureProject();
            const rpcSym = resolveRpcSymbol(symbol);
            if (!rpcSym) return undefined;
            const tps = project.checker.getLocalTypeParametersOfClassOrInterfaceOrTypeAlias(rpcSym);
            if (!tps) return undefined;
            for (const t of tps) fixupType(t);
            return tps;
        },
        // Stock's writer-taking printers, which the services displayParts
        // builders (typeToDisplayParts / signatureToDisplayParts /
        // symbolToDisplayParts → completion details' symbol display) hand their
        // display-part writer. Go builds and prints the node with each
        // identifier's symbol and returns the parts that writer receives; they
        // are replayed onto it (writeDisplayPartsOnto).
        writeType(
            type: any,
            enclosingDeclaration?: any,
            flags?: number,
            writer?: any,
            maximumLength?: number,
            verbosityLevel?: number,
            out?: any,
        ): void {
            if (!type || !writer) return;
            ensureProject();
            const written = project.checker.writeType(type, tsgoPlaceOf(enclosingDeclaration), flags ?? TypeFormatFlagsWriteTypeDefault, maximumLength, verbosityLevel);
            writeDisplayPartsOnto(writer, written, out);
        },
        writeTypePredicate(predicate: any, enclosingDeclaration?: any, flags?: number, writer?: any): void {
            if (!predicate || !writer) return;
            ensureProject();
            const tsgoLocation = tsgoPlaceOf(enclosingDeclaration);
            const decoded = predicate.type && project.checker.typeToTypeNode(predicate.type, tsgoLocation, flags);
            const typeNode = decoded && toFactoryNode(decoded);
            const predicateNode = bridgeTypePredicateToHostNode(predicate, typeNode);
            const sourceFile = enclosingDeclaration?.getSourceFile?.();
            getRemoveCommentsPrinter().writeNode(EmitHint.Unspecified, predicateNode, sourceFile, writer);
        },
        typePredicateToString(predicate: any, enclosingDeclaration?: any, flags?: number): string {
            if (!predicate) return "";
            return usingSingleLineStringWriter(writer => checkerProxyRef.writeTypePredicate(predicate, enclosingDeclaration, flags, writer));
        },
        writeSymbol(symbol: any, enclosing?: any, meaning?: number, flags?: number, writer?: any): void {
            if (!symbol || !writer) return;
            ensureProject();
            const rpcSym = resolveRpcSymbol(symbol);
            if (!rpcSym) {
                // A host-bound symbol with no counterpart in the tsgo program (a
                // package.json auto-import candidate's export, read from a light
                // stub) has no node for Go to build: its name.
                writer.writeSymbol(symbol.name, symbol);
                return;
            }
            // A host binder symbol carrying exportSymbol is the module-local
            // symbol of an exported declaration (what the completion list's
            // scope lookup returns). It resolves to the exported tsgo symbol;
            // Go writes that declaration's local instead, as stock names it.
            const local = rpcSym !== symbol && !!symbol.exportSymbol;
            const written = project.checker.writeSymbol(rpcSym, tsgoPlaceOf(enclosing), meaning, flags ?? SymbolFormatFlags.AllowAnyNodeKind, local);
            writeDisplayPartsOnto(writer, written);
        },
        writeSignature(
            signature: any,
            enclosing?: any,
            flags?: number,
            kind?: any,
            writer?: any,
            maximumLength?: number,
            verbosityLevel?: number,
            out?: any,
        ): void {
            if (!signature || !writer) return;
            ensureProject();
            const written = project.checker.writeSignature(signature, tsgoPlaceOf(enclosing), flags, kind, maximumLength, verbosityLevel);
            writeDisplayPartsOnto(writer, written, out);
        },
        symbolToString(symbol: any, enclosing?: any, meaning?: number, flags?: number): string {
            return usingSingleLineStringWriter(writer => checkerProxyRef.writeSymbol(symbol, enclosing, meaning, flags, writer));
        },
        getFullyQualifiedName(symbol: any): string {
            ensureProject();
            const rpcSym = symbol.parent && resolveRpcSymbol(symbol);
            return rpcSym ? project.checker.getFullyQualifiedName(rpcSym) : checkerProxyRef.symbolToString(symbol, undefined, undefined, SymbolFormatFlags.DoNotIncludeSymbolChain | SymbolFormatFlags.AllowAnyNodeKind);
        },
        signatureToString(signature: any, enclosingDeclaration?: any, flags?: number, kind?: number): string {
            ensureProject();
            if (!signature || typeof signature.id !== "number") return "";
            const tsgoLocation = tsgoPlaceOf(enclosingDeclaration);
            // Stock: ConstructSignature only when kind===SignatureKind.Construct.
            // tsgo: Construct when signature.flags&Construct unless WriteCallStyleSignature.
            // Services signatureToDisplayParts always passes kind=undefined → call style.
            let effectiveFlags = flags ?? 0;
            if (kind !== SignatureKindConstruct) {
                effectiveFlags |= TypeFormatFlagsWriteCallStyleSignature;
            }
            return project.checker.signatureToString(signature, tsgoLocation, effectiveFlags) ?? "";
        },
        getPropertiesOfType(type: any): readonly any[] {
            ensureProject();
            if (!type) return [];
            return memoGet(gen.propertiesCache, type, () => objectRegistryOf(project.checker).fetchPropertiesOfType(type));
        },
        getPropertyOfType(type: any, name: string): any {
            ensureProject();
            return resolvePropertyOfType(type, name);
        },
        getSignaturesOfType(type: any, kind: number): readonly any[] {
            ensureProject();
            if (!type) return [];
            return getSignaturesCached(type, kind);
        },
        getNonNullableType(type: any): any {
            ensureProject();
            const t = objectRegistryOf(project.checker).fetchType(type, "getNonNullableType", false);
            if (t) fixupType(t);
            return t;
        },
        getNonOptionalType(type: any): any {
            ensureProject();
            if (!type) return type;
            const t = project.checker.getNonOptionalType(type);
            if (t) fixupType(t);
            return t ?? type;
        },
        // Stock Completions.getPropertiesForObjectExpression calls these; route
        // through tsgo RPC so union reduction and property merging match stock.
        // The activeObjCompletionBatch() lookups serve the whole sequence from
        // the composite RPC fired in getPromisedTypeOfPromise (see the
        // object-literal completion batch section above).
        getUnionType(types: readonly any[], unionReduction?: number, ..._rest: any[]): any {
            ensureProject();
            const list = types ? Array.from(types).filter(Boolean) : [];
            const batch = activeObjCompletionBatch();
            if (batch && (unionReduction ?? 1) === 1) {
                if (sameTypeList(list, batch.pfMembers)) return batch.pf;
                if (batch.merged && list.length === 2 && list[0] === batch.pf && list[1] === batch.completionsType) return batch.merged;
            }
            if (list.length === 0) {
                const never = project.checker.getNeverType();
                if (never) fixupType(never);
                return never;
            }
            if (list.length === 1) {
                const t = list[0];
                if (t) fixupType(t);
                return t;
            }
            const t = project.checker.getUnionType(list, unionReduction ?? 1);
            if (t) fixupType(t);
            return t;
        },
        getPromisedTypeOfPromise(type: any): any {
            ensureProject();
            if (!type) return undefined;
            const batch = activeObjCompletionBatch() ?? tryStartObjCompletionBatch(type);
            if (batch?.promised.has(type)) return batch.promised.get(type) ?? undefined;
            const t = project.checker.getPromisedTypeOfPromise(type);
            if (t) fixupType(t);
            return t;
        },
        getAllPossiblePropertiesOfTypes(types: readonly any[]): readonly any[] {
            ensureProject();
            if (!types?.length) return [];
            const batch = activeObjCompletionBatch();
            if (batch?.isFinalUnion && sameTypeList(types, batch.filteredMembers)) return batch.properties;
            return project.checker.getAllPossiblePropertiesOfTypes([...types]) ?? [];
        },
        isArrayLikeType(type: any): boolean {
            ensureProject();
            if (!type) return false;
            const verdict = activeObjCompletionBatch()?.verdicts.get(type);
            if (verdict) return verdict.isArrayLike;
            return !!project.checker.isArrayLikeType(type);
        },
        isTypeInvalidDueToUnionDiscriminant(type: any, node: any): boolean {
            ensureProject();
            if (!type || !node) return false;
            const batch = activeObjCompletionBatch();
            if (batch && batch.hostNode === node) {
                const verdict = batch.verdicts.get(type);
                if (verdict) return verdict.invalidDueToUnionDiscriminant;
            }
            const tsgoNode = tsgoNodeOf(node);
            if (!tsgoNode) return false;
            return !!project.checker.isTypeInvalidDueToUnionDiscriminant(type, tsgoNode);
        },
        typeHasCallOrConstructSignatures(type: any): boolean {
            ensureProject();
            if (!type) return false;
            const verdict = activeObjCompletionBatch()?.verdicts.get(type);
            if (verdict) return verdict.hasCallOrConstructSignatures;
            return !!project.checker.typeHasCallOrConstructSignatures(type);
        },
        getBaseTypes(type: any): readonly any[] {
            ensureProject();
            if (!type) return [];
            return getBaseTypesCached(type);
        },
        isTypeAssignableTo(source: any, target: any): boolean {
            ensureProject();
            if (!source || !target) return false;
            // Local any/never short-circuit (no-unsafe-assignment's dominant
            // shapes): flags are wire-identical across stock and tsgo, so these
            // answers are exact and skip a round trip per check.
            const tf = target.flags ?? 0;
            const sf = source.flags ?? 0;
            if (tf & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return true;
            if (tf & ts.TypeFlags.Never) return !!(sf & ts.TypeFlags.Never);
            if (sf & ts.TypeFlags.Never) return true;
            return project.checker.isTypeAssignableTo(source, target);
        },
        getReturnTypeOfSignature(signature: any): any {
            ensureProject();
            if (!signature) return undefined;
            // The client's own memo: the id once it is known, false before.
            const t = objectRegistryOf(project.checker).fetchType(signature, "getReturnTypeOfSignature", signature.returnType);
            signature.returnType = t.id;
            return fixupType(t);
        },
        getBaseConstraintOfType(type: any): any {
            ensureProject();
            if (!type) return undefined;
            // Stock reduces constraint-dependent types (type parameters,
            // substitutions, indexed accesses derived from them) through
            // checker.getBaseConstraintOfType — route every type through the
            // Go RPC, not just type parameters (issue #23).
            return memoGet(gen.baseConstraintCache, type, () => fixupType(project.checker.getBaseConstraintOfType(type)));
        },
        getTypePredicateOfSignature(signature: any): any {
            ensureProject();
            return memoGet(gen.typePredicateCache, signature, () => project.checker.getTypePredicateOfSignature(signature));
        },
        getOptionalType(): any {
            ensureProject();
            const t = project.checker.getOptionalType();
            if (t) fixupType(t);
            return t;
        },
        getNonPrimitiveType(): any {
            ensureProject();
            const t = project.checker.getNonPrimitiveType();
            if (t) fixupType(t);
            return t;
        },
        getStringLiteralType(value: string): any {
            ensureProject();
            const t = project.checker.getStringLiteralType(value);
            if (t) fixupType(t);
            return t;
        },
        getNumberLiteralType(value: number): any {
            ensureProject();
            const t = project.checker.getNumberLiteralType(value);
            if (t) fixupType(t);
            return t;
        },
        getBigIntLiteralType(value: any): any {
            ensureProject();
            const t = project.checker.getBigIntLiteralType(BigInt(pseudoBigIntToString(value)));
            if (t) fixupType(t);
            return t;
        },
        getDefaultFromTypeParameter(type: any): any {
            ensureProject();
            if (!type) return undefined;
            const t = objectRegistryOf(project.checker).fetchOptionalType(type, "getDefaultFromTypeParameter", false);
            if (t) fixupType(t);
            return t;
        },
        getTypeOfAssignmentPattern(pattern: any): any {
            ensureProject();
            if (!pattern) return undefined;
            const tsgoNode = tsgoNodeOf(pattern);
            if (!tsgoNode) return undefined;
            const t = project.checker.getTypeOfAssignmentPattern(tsgoNode);
            if (t) fixupType(t);
            return t;
        },
        getPrivateIdentifierPropertyOfType(leftType: any, name: string, location: any): any {
            ensureProject();
            if (!leftType || !location) return undefined;
            // Stock resolves the lexically scoped private identifier at
            // location first, then reads it as a property — one RPC does both.
            const tsgoLocation = tsgoNodeOf(location);
            if (!tsgoLocation) return undefined;
            return project.checker.getPrivateIdentifierPropertyOfType(leftType, name, tsgoLocation);
        },
        getRecursionIdentity(type: any): any {
            ensureProject();
            if (!type) return undefined;
            // Consumers only use the identity as a Set/Map key — a stable
            // string from Go's RecursionId is equivalent (stock returns the
            // node/symbol/type object itself for the same purpose).
            return project.checker.getRecursionIdentity(type);
        },
        getTypeArgumentsForResolvedSignature(signature: any): any {
            ensureProject();
            if (!signature) return undefined;
            const types = project.checker.getTypeArgumentsForResolvedSignature(signature);
            if (!types) return undefined;
            for (const t of types) fixupType(t);
            return types;
        },
        isTypeParameterPossiblyReferenced(tp: any, node: any): any {
            ensureProject();
            if (!tp || !node) return true;
            // Stock checker.ts port (isTypeParameterPossiblyReferenced): only a
            // single-declaration type parameter can be proven unreferenced; the
            // walk resolves identifiers to the same type parameter via
            // getTypeFromTypeNode (registry identity makes === meaningful).
            const tpDecls = tp.symbol?.declarations ?? tp.declarations;
            if (!tpDecls || tpDecls.length !== 1) return true;
            const container = tpDecls[0].parent;
            const containsReference = (n: any): boolean => {
                switch (n.kind) {
                    case SyntaxKind.ThisType:
                        return !!tp.isThisType;
                    case SyntaxKind.Identifier: {
                        if (tp.isThisType) return false;
                        if (!ts.isPartOfTypeNode(n)) return false;
                        const parent = n.parent;
                        if ((parent?.kind === SyntaxKind.TypeReference && parent.typeArguments && n === parent.typeName)
                            || (parent?.kind === SyntaxKind.ImportType && parent.typeArguments && n === parent.qualifier)) return false;
                        const tsgoNode = tsgoNodeOf(n);
                        if (!tsgoNode) return false;
                        return project.checker.getTypeFromTypeNode(tsgoNode) === tp;
                    }
                    case SyntaxKind.TypeQuery: {
                        const firstIdentifier = ts.getFirstIdentifier(n.exprName);
                        if (firstIdentifier && ts.isThisIdentifier(firstIdentifier)) return true;
                        const firstIdentifierSymbol = firstIdentifier && adapter.getSymbolAtLocation(firstIdentifier);
                        const tpScope = tpDecls[0].kind === SyntaxKind.TypeParameter ? tpDecls[0].parent : (tp.isThisType ? tpDecls[0] : undefined);
                        if (firstIdentifierSymbol?.declarations?.length && tpScope) {
                            const isDescendantOf = (d: any, anc: any) => d.pos >= anc.pos && d.end <= anc.end;
                            return firstIdentifierSymbol.declarations.some((d: any) => isDescendantOf(d, tpScope))
                                || (n.typeArguments ?? []).some(containsReference);
                        }
                        return true;
                    }
                    case SyntaxKind.MethodDeclaration:
                    case SyntaxKind.MethodSignature:
                        return (!n.type && !!n.body)
                            || (n.typeParameters ?? []).some(containsReference)
                            || (n.parameters ?? []).some(containsReference)
                            || (!!n.type && containsReference(n.type));
                }
                return !!ts.forEachChild(n, containsReference);
            };
            for (let n = node; n !== container; n = n.parent) {
                if (!n || n.kind === SyntaxKind.Block
                    || (n.kind === SyntaxKind.ConditionalType && !!ts.forEachChild(n.extendsType, containsReference))) {
                    return true;
                }
            }
            return containsReference(node);
        },
        getIndexInfosOfType(type: any): readonly any[] {
            ensureProject();
            if (!type) return [];
            return project.checker.getIndexInfosOfType(type).map(toStockIndexInfo);
        },
        // goToDefinition / references / rename: index-signature infos at a
        // property-access name. Host Identifier → tsgo mirror; undefined vs []
        // must match stock (non-PA-name → undefined).
        getIndexInfosAtLocation(node: any): readonly any[] | undefined {
            if (!node) return undefined;
            ensureProject();
            const tsgoNode = tsgoNodeOf(node);
            if (!tsgoNode) return undefined;
            const infos = project.checker.getIndexInfosAtLocation(tsgoNode);
            // Stock returns undefined (not []) for non-PA-name; preserve that.
            if (infos == null) return undefined;
            return infos.map(toStockIndexInfo);
        },
        getTypeArguments(type: any): readonly any[] {
            ensureProject();
            // Stock answers any type, with none for one that is no reference.
            // TypeScript 7's request takes references only.
            if (!type || !(ts.getObjectFlags(type) & ts.ObjectFlags.Reference)) return [];
            const args = project.checker.getTypeArguments(type);
            fixupType(args);
            return args;
        },
        getWidenedType(type: any): any {
            ensureProject();
            if (!type) return type;
            const t = project.checker.getWidenedType(type);
            if (t) fixupType(t);
            return t;
        },
        // ── Type/Symbol query batch (22 methods) ──
        getAwaitedType(type: any): any {
            ensureProject();
            if (!type) return undefined;
            const t = project.checker.getAwaitedType(type);
            if (t) fixupType(t);
            return t;
        },
        getNullableType(type: any, flags: number): any {
            ensureProject();
            if (!type) return type;
            const t = project.checker.getNullableType(type, flags);
            if (t) fixupType(t);
            return t;
        },
        isNullableType(type: any): boolean {
            ensureProject();
            if (!type) return false;
            return !!project.checker.isNullableType(type);
        },
        getElementTypeOfArrayType(type: any): any {
            ensureProject();
            if (!type) return undefined;
            const t = project.checker.getElementTypeOfArrayType(type);
            if (t) fixupType(t);
            return t;
        },
        getIndexInfoOfType(type: any, kind: number): any {
            ensureProject();
            if (!type) return undefined;
            const info = project.checker.getIndexInfoOfType(type, kind);
            return info && toStockIndexInfo(info);
        },
        getIndexTypeOfType(type: any, kind: number): any {
            ensureProject();
            if (!type) return undefined;
            const t = project.checker.getIndexInfoOfType(type, kind)?.valueType;
            if (t) fixupType(t);
            return t;
        },
        getTypeOfPropertyOfType(type: any, name: string): any {
            ensureProject();
            if (!type || typeof name !== "string") return undefined;
            const t = project.checker.getTypeOfPropertyOfType(type, name);
            if (t) fixupType(t);
            return t;
        },
        getTypeOfPropertyOfContextualType(type: any, name: string): any {
            ensureProject();
            if (!type || typeof name !== "string") return undefined;
            const t = project.checker.getTypeOfPropertyOfContextualType(type, name);
            if (t) fixupType(t);
            return t;
        },
        fillMissingTypeArguments(
            typeArguments: readonly any[],
            typeParameters: readonly any[] | undefined,
            minTypeArgumentCount: number,
            isJavaScriptImplicitAny: boolean,
        ): any[] {
            ensureProject();
            const results = project.checker.fillMissingTypeArguments(
                typeArguments ?? [],
                typeParameters,
                minTypeArgumentCount,
                !!isJavaScriptImplicitAny,
            );
            if (results) for (const t of results) if (t) fixupType(t);
            return results ?? [];
        },
        getWidenedLiteralType(type: any): any {
            ensureProject();
            if (!type) return type;
            const t = project.checker.getWidenedLiteralType(type);
            if (t) fixupType(t);
            return t;
        },
        // Stock returns IterableIterator; array is for-of compatible.
        getUnmatchedProperties(
            source: any,
            target: any,
            requireOptionalProperties: boolean,
            matchDiscriminantProperties: boolean,
        ): any[] {
            ensureProject();
            if (!source || !target) return [];
            return project.checker.getUnmatchedProperties(
                source,
                target,
                !!requireOptionalProperties,
                !!matchDiscriminantProperties,
            ) ?? [];
        },
        isEmptyAnonymousObjectType(type: any): boolean {
            ensureProject();
            if (!type) return false;
            return !!project.checker.isEmptyAnonymousObjectType(type);
        },
        isLibType(type: any): boolean {
            ensureProject();
            if (!type) return false;
            return !!project.checker.isLibType(type);
        },
        symbolIsValue(symbol: any): boolean {
            if (!symbol) return false;
            ensureProject();
            return !!rpc().symbolIsValue(symbol);
        },
        // Go export takes the parameter node only; enclosing is unused on the RPC.
        requiresAddingImplicitUndefined(node: any, _enclosing?: any): boolean {
            if (!node) return false;
            ensureProject();
            const tsgoNode = tsgoNodeOf(node, n => ts.isParameter(n) || ts.isPropertyDeclaration(n) || ts.isPropertySignature(n) || ts.isJSDocPropertyLikeTag(n));
            if (!tsgoNode || tsgoNode.kind !== node.kind) return false;
            return !!project.checker.requiresAddingImplicitUndefined(tsgoNode);
        },
        getTypeOnlyAliasDeclaration(symbol: any): any {
            if (!symbol) return undefined;
            // As in TypeScript 6, a declaration that says `type` itself is the answer, whatever it resolves to. TypeScript 7 has none for a default import of an unknown module.
            const own = symbol.flags & SymbolFlags.Alias ? symbol.declarations?.[0] : undefined;
            if (own && ts.isTypeOnlyImportOrExportDeclaration(own)) return remapDeclarationToHost(own, getHostBoundSf);
            ensureProject();
            const handle = rpc().getTypeOnlyAliasDeclaration(symbol);
            if (!handle) return undefined;
            if (typeof handle.resolve === "function") {
                const resolved = handle.resolve(project);
                if (resolved) return remapDeclarationToHost(resolved, getHostBoundSf);
            }
            return handle;
        },
        resolveExternalModuleName(moduleSpecifier: any): any {
            if (!moduleSpecifier) return undefined;
            ensureProject();
            const tsgoNode = tsgoNodeOf(moduleSpecifier);
            if (!tsgoNode) return undefined;
            return project.checker.resolveExternalModuleName(tsgoNode);
        },
        getPropertySymbolOfDestructuringAssignment(location: any): any {
            if (!location) return undefined;
            ensureProject();
            const tsgoNode = tsgoNodeOf(location, ts.isIdentifier);
            if (!tsgoNode) return undefined;
            return project.checker.getPropertySymbolOfDestructuringAssignment(tsgoNode);
        },
        isSymbolAccessible(
            symbol: any,
            enclosingDeclaration: any,
            meaning: number,
            shouldComputeAliasesToMakeVisible: boolean,
        ): { accessibility: number; errorSymbolName?: string; errorModuleName?: string } {
            if (!symbol) return { accessibility: 3 /* NotResolved */ };
            ensureProject();
            const rpcSym = resolveRpcSymbol(symbol);
            if (!rpcSym) return { accessibility: 3 /* NotResolved */ };
            const tsgoEnclosing = tsgoPlaceOf(enclosingDeclaration);
            return project.checker.isSymbolAccessible(
                rpcSym,
                tsgoEnclosing,
                meaning >>> 0,
                !!shouldComputeAliasesToMakeVisible,
            ) ?? { accessibility: 0 };
        },
        getIndexInfosOfIndexSymbol(indexSymbol: any, _siblingSymbols?: readonly any[]): any[] {
            if (!indexSymbol) return [];
            ensureProject();
            const rpcSym = resolveRpcSymbol(indexSymbol);
            if (!rpcSym) return [];
            // The engine finds the declaration's sibling index signatures itself.
            return project.checker.getIndexInfosOfIndexSymbol(rpcSym).map(toStockIndexInfo);
        },
        containsArgumentsReference(node: any): boolean {
            if (!node) return false;
            ensureProject();
            const tsgoNode = tsgoNodeOf(node);
            if (!tsgoNode) return false;
            return !!project.checker.containsArgumentsReference(tsgoNode);
        },
        getAugmentedPropertiesOfType(type: any): readonly any[] {
            ensureProject();
            if (!type) return [];
            return project.checker.getAugmentedPropertiesOfType(type) ?? [];
        },
        getSuggestedSymbolForNonexistentProperty(name: any, containingType: any): any {
            if (!name || !containingType) return undefined;
            ensureProject();
            // Stock accepts MemberName | string; Go takes *ast.Node. LS always passes a node.
            if (typeof name === "string") return undefined;
            const tsgoNode = tsgoNodeOf(name, ts.isMemberName);
            if (!tsgoNode) return undefined;
            return project.checker.getSuggestedSymbolForNonexistentProperty(tsgoNode, containingType);
        },
        getSuggestedSymbolForNonexistentClassMember(name: string, baseType: any): any {
            if (typeof name !== "string" || !baseType) return undefined;
            ensureProject();
            return project.checker.getSuggestedSymbolForNonexistentClassMember(name, baseType);
        },
        getSuggestedSymbolForNonexistentJSXAttribute(name: any, containingType: any): any {
            if (!containingType) return undefined;
            ensureProject();
            const strName = typeof name === "string" ? name : (name?.escapedText ?? name?.text ?? name?.getText?.());
            if (typeof strName !== "string" || !strName) return undefined;
            return project.checker.getSuggestedSymbolForNonexistentJSXAttribute(strName, containingType);
        },
        getSuggestedSymbolForNonexistentModule(name: any, targetModule: any): any {
            if (!name || !targetModule) return undefined;
            ensureProject();
            const rpcMod = resolveRpcSymbol(targetModule);
            if (!rpcMod) return undefined;
            const tsgoNode = tsgoNodeOf(name, ts.isMemberName);
            if (!tsgoNode) return undefined;
            return project.checker.getSuggestedSymbolForNonexistentModule(tsgoNode, rpcMod);
        },
        getSuggestedSymbolForNonexistentSymbol(location: any, name: string, meaning: number): any {
            if (!location || typeof name !== "string") return undefined;
            ensureProject();
            const tsgoNode = tsgoNodeOf(location);
            if (!tsgoNode) return undefined;
            return project.checker.getSuggestedSymbolForNonexistentSymbol(tsgoNode, name, meaning >>> 0);
        },
        symbolToExpression(symbol: any, meaning: number, enclosingDeclaration?: any, flags?: number, _internalFlags?: number): any {
            if (!symbol) return undefined;
            ensureProject();
            const rpcSym = resolveRpcSymbol(symbol);
            if (!rpcSym) return undefined;
            const tsgoLocation = tsgoPlaceOf(enclosingDeclaration);
            return builtNode(project.checker.symbolToExpression(rpcSym, meaning >>> 0, tsgoLocation, flags));
        },
        // Unlocks class-member snippet completions (addNewNodeForMemberSymbol →
        // createSignatureDeclarationFromSignature) which pass a host ClassLike as
        // enclosingDeclaration; bare "tsgo" forwarding dies in getNodeId.
        signatureToSignatureDeclaration(
            signature: any,
            kind: number,
            enclosingDeclaration?: any,
            flags?: number,
            _internalFlags?: number,
            _tracker?: any,
        ): any {
            if (!signature) return undefined;
            ensureProject();
            const tsgoLocation = tsgoPlaceOf(enclosingDeclaration);
            return nameImports(builtNode(project.checker.signatureToSignatureDeclaration(signature, kind, tsgoLocation, flags)), enclosingDeclaration);
        },
        symbolToNode(symbol: any, meaning: number, enclosingDeclaration?: any, flags?: number, internalFlags?: number): any {
            if (!symbol) return undefined;
            ensureProject();
            const rpcSym = resolveRpcSymbol(symbol);
            if (!rpcSym) return undefined;
            const tsgoLocation = tsgoPlaceOf(enclosingDeclaration);
            return builtNode(project.checker.symbolToNode(rpcSym, meaning >>> 0, tsgoLocation, flags, internalFlags));
        },
        symbolToEntityName(symbol: any, meaning: number, enclosingDeclaration?: any, flags?: number, _internalFlags?: number): any {
            if (!symbol) return undefined;
            ensureProject();
            const rpcSym = resolveRpcSymbol(symbol);
            if (!rpcSym) return undefined;
            const tsgoLocation = tsgoPlaceOf(enclosingDeclaration);
            return builtNode(project.checker.symbolToEntityName(rpcSym, meaning >>> 0, tsgoLocation, flags));
        },
        typePredicateToTypePredicateNode(predicate: any, enclosingDeclaration?: any, flags?: number): any {
            if (!predicate) return undefined;
            ensureProject();
            const tsgoLocation = tsgoPlaceOf(enclosingDeclaration);
            return nameImports(builtNode(project.checker.typePredicateToTypePredicateNode(predicate, tsgoLocation, flags)), enclosingDeclaration);
        },
        indexInfoToIndexSignatureDeclaration(info: any, enclosingDeclaration?: any, flags?: number): any {
            if (!info) return undefined;
            ensureProject();
            return nameImports(builtNode(project.checker.indexInfoToIndexSignatureDeclaration(toClientIndexInfo(info), tsgoPlaceOf(enclosingDeclaration), flags)), enclosingDeclaration);
        },
        // ── Misc batch 2+5+6 (Promise / B-combo / JSX / inlay) ──
        getPromiseType(): any {
            ensureProject();
            const t = project.checker.getPromiseType();
            if (t) fixupType(t);
            return t;
        },
        getPromiseLikeType(): any {
            ensureProject();
            const t = project.checker.getPromiseLikeType();
            if (t) fixupType(t);
            return t;
        },
        getAnyAsyncIterableType(): any {
            ensureProject();
            const t = project.checker.getAnyAsyncIterableType();
            if (t) fixupType(t);
            return t;
        },
        getExactOptionalProperties(type: any): readonly any[] {
            if (!type) return [];
            ensureProject();
            return project.checker.getExactOptionalProperties(type) ?? [];
        },
        getJsxNamespace(location?: any): string {
            ensureProject();
            return project.checker.getJsxNamespace(tsgoPlaceOf(location)) ?? "";
        },
        getJsxFragmentFactory(location: any): string {
            if (!location) return "";
            ensureProject();
            const tsgoLocation = tsgoPlaceOf(location);
            if (!tsgoLocation) return "";
            return project.checker.getJsxFragmentFactory(tsgoLocation) ?? "";
        },
        getParameterIdentifierInfoAtPosition(signature: any, position: number): any {
            if (!signature) return undefined;
            ensureProject();
            const info = project.checker.getParameterIdentifierInfoAtPosition(signature, position);
            if (!info) return undefined;
            let parameter = info.parameter;
            if (parameter && typeof parameter.resolve === "function") {
                const resolved = parameter.resolve(project);
                if (resolved) {
                    // Prefer host Identifier when the declaration file is host-bound
                    // (interactive inlay displayParts need createTextSpanFromNode).
                    parameter = remapDeclarationToHost(resolved, (fileName: string) => {
                        if (!fileName) return undefined;
                        const hostFile = resolveHostFileName(fileName, lsHost);
                        return sourceFileFromHostSnapshot(lsHost, hostFile, hostFile, ts.getEmitScriptTarget(options));
                    });
                }
            }
            return {
                parameter,
                parameterName: info.parameterName,
                isRestParameter: !!info.isRestParameter,
            };
        },
        // ── Constructor batch 7+8 ──
        // Local placeholders for createSymbol/createIndexInfo; materialize at
        // createSignature / createAnonymousType boundaries via atomic Go RPCs.
        createSymbol(flags: number, name: any): any {
            // Stock ORs Transient; callers write links.type before materialization.
            return {
                flags: (flags | SymbolFlags.Transient) >>> 0,
                escapedName: name,
                name,
                links: { checkFlags: 0 },
                __tnbPlaceholder: true,
            };
        },
        createIndexInfo(keyType: any, valueType: any, isReadonly: boolean): any {
            return {
                keyType,
                type: valueType,
                valueType,
                isReadonly: !!isReadonly,
                declaration: undefined,
            };
        },
        createArrayType(elementType: any): any {
            ensureProject();
            if (!elementType) return undefined;
            const t = project.checker.createArrayType(elementType);
            if (t) fixupType(t);
            return t;
        },
        createPromiseType(promisedType: any): any {
            ensureProject();
            if (!promisedType) return undefined;
            const t = project.checker.createPromiseType(promisedType);
            if (t) fixupType(t);
            return t;
        },
        createSignature(
            declaration: any,
            typeParameters: any,
            thisParameter: any,
            parameters: any[],
            returnType: any,
            typePredicate: any,
            minArgumentCount: number,
            flags: number,
        ): any {
            ensureProject();
            // Go createSignatureFromParts now accepts typeParameters (+ optional
            // thisParameter). declaration / typePredicate still omitted — Node /
            // TypePredicate wire forms are not in this RPC (deviation).
            const materialized: any[] = [];
            for (const p of parameters ?? []) {
                if (p?.__tnbPlaceholder) {
                    const typed = project.checker.createTransientSymbolWithType(
                        p.flags >>> 0,
                        String(p.escapedName ?? p.name ?? ""),
                        p.links?.type,
                    );
                    materialized.push(typed);
                }
                else {
                    const rpcSym = resolveRpcSymbol(p);
                    if (rpcSym) materialized.push(rpcSym);
                }
            }
            const typeParamHandles: any[] = [];
            if (typeParameters) {
                for (const tp of typeParameters) {
                    if (tp && typeof tp.id === "number") typeParamHandles.push(tp);
                }
            }
            const thisParamRemote = resolveRpcSymbol(thisParameter);
            void declaration;
            void typePredicate;
            const sig = project.checker.createSignatureFromParts(
                materialized,
                returnType,
                minArgumentCount ?? 0,
                flags ?? 0,
                typeParamHandles,
                thisParamRemote,
            );
            return sig;
        },
        createAnonymousType(
            symbol: any,
            members: any,
            callSignatures: any[],
            constructSignatures: any[],
            indexInfos: any[],
        ): any {
            ensureProject();
            const memberSyms: any[] = [];
            if (members) {
                const values = typeof members.values === "function"
                    ? [...members.values()]
                    : Array.isArray(members) ? members : Object.values(members);
                for (const m of values) {
                    if (!m) continue;
                    if (m.__tnbPlaceholder) {
                        memberSyms.push(project.checker.createTransientSymbolWithType(
                            m.flags >>> 0,
                            String(m.escapedName ?? m.name ?? ""),
                            m.links?.type,
                        ));
                    }
                    else {
                        const rpcSym = resolveRpcSymbol(m);
                        if (rpcSym) memberSyms.push(rpcSym);
                    }
                }
            }
            const indexParts = (indexInfos ?? []).map((info: any) => ({
                keyType: info.keyType,
                valueType: info.type ?? info.valueType,
                isReadonly: !!info.isReadonly,
            }));
            const t = project.checker.createAnonymousTypeFromParts(
                resolveRpcSymbol(symbol),
                memberSyms,
                callSignatures ?? [],
                constructSignatures ?? [],
                indexParts,
            );
            if (t) fixupType(t);
            return t;
        },
        // ── Final-3: override status / expando / symbolWalker narrow RPC ──
        getMemberOverrideModifierStatus(node: any, member: any, memberSymbol: any): number {
            // Stock MemberOverrideStatus.Ok = 0. Synthetic ClassElement (completions)
            // has no tsgo node — extract modifier flags in JS.
            if (!node || !memberSymbol) return 0;
            ensureProject();
            const tsgoClass = tsgoNodeOf(node, ts.isClassLike);
            if (!tsgoClass) return 0;
            const rpcSym = resolveRpcSymbol(memberSymbol);
            if (!rpcSym || typeof rpcSym.id !== "number") return 0;
            const cacheFlags = Number(member?.modifierFlagsCache ?? 0);
            // ModifierFlags: Override=1<<4, Abstract=1<<6, Static=1<<8
            let memberHasOverride = !!(cacheFlags & (1 << 4));
            let memberHasAbstract = !!(cacheFlags & (1 << 6));
            let memberIsStatic = !!(cacheFlags & (1 << 8));
            for (const mod of member?.modifiers ?? []) {
                if (mod?.kind === SyntaxKind.OverrideKeyword) memberHasOverride = true;
                if (mod?.kind === SyntaxKind.AbstractKeyword) memberHasAbstract = true;
                if (mod?.kind === SyntaxKind.StaticKeyword) memberIsStatic = true;
            }
            // Stock speculative path: no parent → hasSyntacticModifier only (covered above).
            const memberHasName = !!(member?.name);
            return project.checker.getMemberOverrideModifierStatus(
                tsgoClass,
                rpcSym,
                memberHasOverride,
                memberHasAbstract,
                memberIsStatic,
                memberHasName,
            ) ?? 0;
        },
        getSymbolOfExpando(node: any, allowDeclaration: boolean): any {
            if (!node) return undefined;
            ensureProject();
            const tsgoNode = tsgoNodeOf(node);
            if (!tsgoNode) return undefined;
            return project.checker.getSymbolOfExpando(tsgoNode, !!allowDeclaration);
        },
        getSymbolWalker(_accept?: (symbol: any) => boolean): any {
            // Narrow bypass: collectVisitedTypeParameters returns only TypeParameter
            // types (consumer filters isTypeParameter). visitedSymbols unused.
            return {
                walkType: (type: any) => {
                    if (!type) return { visitedTypes: [], visitedSymbols: [] };
                    ensureProject();
                    const visited = project.checker.collectVisitedTypeParameters(type) ?? [];
                    for (const t of visited) fixupType(t);
                    return { visitedTypes: visited, visitedSymbols: [] };
                },
                walkSymbol: () => ({ visitedTypes: [], visitedSymbols: [] }),
            };
        },
        getModuleSymbolForSourceFile(sourceFile: any): any {
            if (!sourceFile) return undefined;
            ensureProject();
            const hostFile = resolveHostFileName(sourceFile.fileName, lsHost);
            const candidates = [hostFile, toTsgoFileName(hostFile), sourceFile.fileName];
            for (const file of candidates) {
                if (!file) continue;
                const sym = rpc().getModuleSymbolForSourceFile?.(file);
                if (sym && typeof sym.id === "number" && sym.id !== 0) return sym;
            }
            return sourceFile.symbol;
        },
        forEachExportAndPropertyOfModule(moduleSymbol: any, cb: (symbol: any, key: string) => void): void {
            for (const symbol of publicSymbolsOf(adapter.getExportsAndPropertiesOfModule(moduleSymbol))) {
                if (!isReservedExportMemberName(symbol.escapedName)) cb(symbol, symbol.escapedName);
            }
        },
        /** The modules that export the symbol, under the name or as what the module itself stands for. */
        getModulesExportingSymbol(symbol: any, name: string): any[] {
            ensureProject();
            return (rpc().getModulesExportingSymbol(symbol, name) ?? []).map((entry: any) => ({
                exportKind: entry.exportKind,
                moduleFileName: entry.moduleFileName && wireFileNameToHost(entry.moduleFileName),
                moduleSymbol: publicSymbolsOf(entry.moduleSymbol),
                symbol: publicSymbolsOf(entry.symbol),
            }));
        },
        getExportsOfModule(moduleSymbol: any): readonly any[] {
            const exports = getRpcExportsOfModule(moduleSymbol);
            if (!moduleSymbol?.exports || isTsgoBridgeSymbol(moduleSymbol)) return exports;
            // Go lists them as they are written, the host's binder takes the
            // functions first; what comes through `export *` follows.
            const order = new Map([...moduleSymbol.exports.keys()].map((name, i) => [name, i]));
            const at = (symbol: any) => order.get(symbol.escapedName) ?? order.size;
            return [...exports].sort((a, b) => at(a) - at(b));
        },

        // ── Diagnostics ──
        // Stock TypeChecker.getDiagnostics(sourceFile) runs semantic check for
        // that file. addMissingAwait (isMissingAwaitError) needs relatedInfo
        // code 1308 on the span — previously stubbed to [] and short-circuited.
        // Delegate to the same Go semantic(+syntactic) pipeline Program uses.
        // Deviation: sourceFile undefined → [] (stock = whole program); consumers
        // of this path (addMissingAwait) always pass a SourceFile.
        // Deliberate stubs: suggestion/global diagnostics are not served by the
        // tsgo pipeline (Go runs syntactic+semantic only); returning [] keeps
        // LS callers that iterate both lists working without a fake pass.
        getSuggestionDiagnostics(): readonly any[] { return []; },
        getGlobalDiagnostics(): readonly any[] { return []; },
        getDiagnostics(sourceFile?: any, cancellationToken?: CancellationToken): readonly any[] {
            cancellationToken?.throwIfCancellationRequested();
            if (!sourceFile?.fileName) return [];
            ensureProject();
            if (!project?.program) return [];
            const fileArg = toTsgoFileName(sourceFile.fileName);
            const getSf = (fn: string) => {
                // fn is host-form (convertTsgoDiagnostic normalizes at the
                // wire boundary); fileArg is the same name under noembed.
                if (fn === sourceFile.fileName || fn === fileArg) {
                    return sourceFile;
                }
                // Related info may point at other files; return a minimal
                // skeleton so convertTsgoDiagnostic doesn't NPE on .file.
                return createSkeletonSourceFile(fn, "", ts.getEmitScriptTarget(options), ensureScriptKind(fn, /*scriptKind*/ undefined));
            };
            return [
                ...mapTsgoDiagnostics(project.program.getSyntacticDiagnostics?.(fileArg), getSf),
                ...mapTsgoDiagnostics(project.program.getSemanticDiagnostics?.(fileArg), getSf),
            ];
        },
        getAmbientModules(): readonly any[] {
            ensureProject();
            return project.checker.getAmbientModules();
        },
        tryFindAmbientModule(moduleName: string): any {
            return adapter.resolveName(`"${moduleName}"`, /*location*/ undefined, SymbolFlags.ValueModule, /*excludeGlobals*/ false);
        },

        // ── Stubs ──
        getSymbolsInScope(location: any, meaning: number): any[] {
            if (!location) return [];
            ensureProject();
            // Memoized per (location, meaning): the response marshals every
            // visible symbol (globals included — hundreds), and scope-manager
            // callers re-ask at the same location (e.g. once per constructor
            // parameter property). Snapshot-stable; cleared on overlay refresh.
            const byMeaning = memoGet(gen.symbolsInScopeCache, location, () => new Map<number, any[]>());
            return memoGet(byMeaning, meaning, () => {
                const tsgoLocation = tsgoPlaceOf(location);
                // Stock never puts module-default / re-export aliases into scope;
                // filtering them restores the `default` keyword completion slot.
                return tsgoLocation ? publicSymbolsOf(project.checker.getSymbolsInScopeDedup(tsgoLocation, meaning >>> 0) ?? []).filter((sym: any) => !isStolenDefaultKeywordScopeSymbol(sym)) : [];
            });
        },
        getExportSpecifierLocalTargetSymbol(node: any): any {
            if (!node) return undefined;
            ensureProject();
            const tsgoNode = tsgoNodeOf(node, n => ts.isExportSpecifier(n) || ts.isIdentifier(n));
            if (!tsgoNode) return undefined;
            return project.checker.getExportSpecifierLocalTargetSymbol(tsgoNode);
        },
        getShorthandAssignmentValueSymbol(node: any): any {
            if (!node) return undefined;
            ensureProject();
            const tsgoNode = tsgoNodeOf(node);
            if (!tsgoNode) return undefined;
            return project.checker.getShorthandAssignmentValueSymbol(tsgoNode);
        },
        getAliasedSymbol(symbol: any): any {
            ensureProject();
            if (!symbol) return symbol;
            const SF = sync.SymbolFlags;
            if (!(symbol.flags & SF.Alias)) {
                return symbol;
            }
            return memoGet(gen.aliasedSymbolCache, symbol, () => rpc().getAliasedSymbol(symbol) ?? resolveHostAliasedSymbol(symbol));
        },
        getImmediateAliasedSymbol(symbol: any): any {
            ensureProject();
            if (!symbol) return symbol;
            const SF = sync.SymbolFlags;
            if (!(symbol.flags & SF.Alias)) return symbol;
            const target = memoGet(gen.immediateAliasCache, symbol, () => rpc().getImmediateAliasedSymbol(symbol) ?? symbol.target);
            // Stock never echoes the input alias back: an unresolvable alias
            // yields undefined (issue #18 shape). Returning `symbol` here
            // makes alias-chain walks non-terminating (issue #27).
            return target !== symbol ? target : undefined;
        },
        tryGetMemberInModuleExports(memberName: any, moduleSymbol: any): any {
            ensureProject();
            return rpc().getMemberInModuleExports(moduleSymbol, memberName);
        },
        tryGetMemberInModuleExportsAndProperties(memberName: any, moduleSymbol: any): any {
            return adapter.tryGetMemberInModuleExports(memberName, moduleSymbol)
                ?? adapter.getExportsAndPropertiesOfModule(moduleSymbol).find((symbol: any) => symbol.escapedName === memberName);
        },
        resolveExternalModuleSymbol(moduleSymbol: any): any {
            if (!moduleSymbol) return moduleSymbol;
            ensureProject();
            const bridge = resolveRpcSymbol(moduleSymbol);
            const resolved = bridge && project.checker.resolveExternalModuleSymbol(bridge);
            // A module without `export =` is the answer itself, the caller's object.
            return resolved && resolved !== bridge ? resolved : moduleSymbol;
        },
        getMergedSymbol(symbol: any): any {
            // Only the export is merged, never its local side.
            if (!symbol || symbol.exportSymbol) return symbol;
            ensureProject();
            return memoGet(gen.mergedSymbolCache, symbol, () => rpc().getMergedSymbol(symbol) ?? symbol);
        },
        __tnbProject: () => project,
        __tnbPublicSymbols: publicSymbolsOf,
        __tnbHostDeclaration: hostDeclaration,
        getSymbolFlags(symbol: any, excludeLocalMeanings?: boolean): number {
            return getSymbolFlagsImpl(symbol, excludeLocalMeanings);
        },
        // ── Intrinsic-symbol predicates ──
        // Rename (getSymbolKind), symbolDisplay and suggestionDiagnostics
        // probe these. The sync client answers them as
        // local id compares against the checker's cached intrinsic symbols;
        // rpc() resolves host symbols first, and a symbol with no tsgo
        // counterpart can never be a checker intrinsic (facade → undefined).
        isUndefinedSymbol(symbol: any): boolean {
            if (!symbol) return false;
            ensureProject();
            return !!rpc().isUndefinedSymbol(symbol);
        },
        isArgumentsSymbol(symbol: any): boolean {
            if (!symbol) return false;
            ensureProject();
            return !!rpc().isArgumentsSymbol(symbol);
        },
        isUnknownSymbol(symbol: any): boolean {
            if (!symbol) return false;
            ensureProject();
            return !!rpc().isUnknownSymbol(symbol);
        },
        // goToDefinition → isDefinitionVisible → DefinitionInfo.isLocal.
        isDeclarationVisible(declaration: any): boolean {
            if (!declaration) return false;
            ensureProject();
            const tsgoNode = tsgoNodeOf(declaration);
            if (!tsgoNode) return false;
            return !!project.checker.isDeclarationVisible(tsgoNode);
        },
        // Completions property filtering (addTypeProperties, and the export list of a
        // namespace). Each list is one round trip: completion details recomputes the whole
        // member list per request, and a per-member RPC made that 1.7k-3k round trips on a
        // large module or interface. Fallbacks keep the members: dropping them empties the
        // completion list, while the predicate only exists to hide inaccessible
        // (private/protected) members — a rare miss is cosmetic, an empty list is broken.
        filterValidPropertyAccessesForCompletions(node: any, type: any, properties: readonly any[]): any[] {
            if (!node || !type) return [];
            const tsgoNode = tsgoNodeOf(node);
            if (!tsgoNode) return [...properties];
            const rpcSyms = properties.map(resolveRpcSymbol);
            const valid: boolean[] = project.checker.areValidPropertyAccessesForCompletions(tsgoNode, type, rpcSyms.filter(Boolean));
            let i = 0;
            // A host-only symbol has no tsgo verdict: kept.
            return properties.filter((_, j) => !rpcSyms[j] || valid[i++]);
        },
        isValidPropertyAccessForCompletions(node: any, type: any, property: any): boolean {
            return !!property && adapter.filterValidPropertyAccessesForCompletions(node, type, [property]).length === 1;
        },
        // Type-argument constraint for completions / stringCompletions / codefixes.
        getTypeArgumentConstraint(node: any): any {
            if (!node) return undefined;
            ensureProject();
            const tsgoNode = tsgoNodeOf(node);
            if (!tsgoNode) return undefined;
            const t = project.checker.getTypeArgumentConstraint(tsgoNode);
            if (t) fixupType(t);
            return t;
        },
        // Import/export clause completions — module exports + export= properties.
        getExportsAndPropertiesOfModule(moduleSymbol: any): readonly any[] {
            if (!moduleSymbol) return [];
            ensureProject();
            return rpc().getExportsAndPropertiesOfModule(moduleSymbol) ?? [];
        },
        // JSX intrinsic tag name completions (`<di`).
        getJsxIntrinsicTagNamesAt(location: any): readonly any[] {
            if (!location) return [];
            ensureProject();
            const tsgoNode = tsgoNodeOf(location);
            if (!tsgoNode) return [];
            return project.checker.getJsxIntrinsicTagNamesAt(tsgoNode) ?? [];
        },
        // Object-literal completion filtering for private/protected members.
        isPropertyAccessible(node: any, isSuper: boolean, isWrite: boolean, containingType: any, property: any): boolean {
            if (!node || !containingType || !property) return false;
            ensureProject();
            const tsgoNode = tsgoNodeOf(node);
            if (!tsgoNode) return true;
            const rpcSym = resolveRpcSymbol(property);
            if (!rpcSym) return true;
            return !!project.checker.isPropertyAccessible(tsgoNode, !!isSuper, !!isWrite, containingType, rpcSym);
        },
        // Auto-import / FQN chain: undefined when no accessible chain (not []).
        getAccessibleSymbolChain(
            symbol: any,
            enclosingDeclaration: any,
            meaning: number,
            useOnlyExternalAliasing: boolean,
        ): readonly any[] | undefined {
            if (!symbol) return undefined;
            ensureProject();
            const rpcSym = resolveRpcSymbol(symbol);
            if (!rpcSym) return undefined;
            return project.checker.getAccessibleSymbolChain(rpcSym, tsgoPlaceOf(enclosingDeclaration), meaning >>> 0, !!useOnlyExternalAliasing);
        },
        // Call-argument contextual type (object-literal member completions).
        getContextualTypeForArgumentAtIndex(callTarget: any, argIndex: number): any {
            if (!callTarget) return undefined;
            ensureProject();
            if (gen.lastArguments?.call !== callTarget) gen.lastArguments = { call: callTarget, types: new Map() };
            return memoGet(gen.lastArguments!.types, argIndex, () => {
                const tsgoNode = tsgoNodeOf(callTarget, ts.isCallLikeExpression);
                return tsgoNode && fixupType(project.checker.getContextualTypeForArgumentAtIndex(tsgoNode, argIndex));
            });
        },
        // JSX attribute value contextual type. Go has no contextFlags; LS omits flags.
        // "Extract constant" asks this about the selected expression.
        isContextSensitive(node: any): boolean {
            ensureProject();
            const tsgoNode = tsgoNodeOf(node);
            return !!tsgoNode && project.checker.isContextSensitive(tsgoNode);
        },
        getContextualTypeForJsxAttribute(attribute: any, _contextFlags?: number): any {
            if (!attribute) return undefined;
            ensureProject();
            const tsgoNode = tsgoNodeOf(attribute, isBelowSourceFile);
            if (!tsgoNode) return undefined;
            const t = project.checker.getContextualTypeForJsxAttribute(tsgoNode);
            if (t) fixupType(t);
            return t;
        },
        // Property-access validity by name (distinct from isValidPropertyAccessForCompletions),
        // one round trip per list like filterValidPropertyAccessesForCompletions.
        filterValidPropertyAccesses(node: any, symbols: readonly any[]): any[] {
            if (!node || !(ts.isPropertyAccessExpression(node) || ts.isQualifiedName(node) || ts.isImportTypeNode(node))) return [];
            const tsgoNode = tsgoNodeOf(node);
            if (!tsgoNode) return [...symbols];
            const valid: boolean[] = project.checker.areValidPropertyAccesses(tsgoNode, symbols.map(s => s.name));
            return symbols.filter((_, i) => valid[i]);
        },
        isValidPropertyAccess(node: any, propertyName: string): boolean {
            return typeof propertyName === "string" && adapter.filterValidPropertyAccesses(node, [{ name: propertyName }]).length === 1;
        },
        // String-literal argument completions — candidate signatures.
        getCandidateSignaturesForStringLiteralCompletions(call: any, editingArgument: any): readonly any[] {
            if (!call || !editingArgument) return [];
            ensureProject();
            const tsgoCall = tsgoNodeOf(call, ts.isCallLikeExpression);
            const tsgoArg = tsgoNodeOf(editingArgument);
            if (!tsgoCall || !tsgoArg) return [];
            return project.checker.getCandidateSignaturesForStringLiteralCompletions(tsgoCall, tsgoArg) ?? [];
        },
        // Parameter-property dual symbols (references / codefixes).
        getSymbolsOfParameterPropertyDeclaration(parameter: any, parameterName: string): readonly any[] {
            if (!parameter || typeof parameterName !== "string") return [];
            ensureProject();
            const tsgoNode = tsgoNodeOf(parameter);
            if (!tsgoNode) return [];
            // The engine names the pair from the declaration itself.
            const { parameter: parameterSymbol, property } = project.checker.getSymbolsOfParameterPropertyDeclaration(tsgoNode);
            return [parameterSymbol, property];
        },
        // Completions (`this.` member lists, #8811): type of `this` at a node.
        tryGetThisTypeAt(node: any, includeGlobalThis: boolean = true, container?: any): any {
            if (!node) return undefined;
            ensureProject();
            const tsgoNode = tsgoNodeOf(node, isBelowSourceFile);
            if (!tsgoNode) return undefined;
            const t = project.checker.tryGetThisTypeAt(tsgoNode, includeGlobalThis, tsgoNodeOf(container));
            if (t) fixupType(t);
            return t ?? undefined;
        },
        getRootSymbols(symbol: any): any[] {
            if (!symbol) return [];
            ensureProject();
            // Stock: getImmediateRootSymbols returns undefined for non-Transient
            // (Alias included) → [symbol] by identity. Transient (mapped/union
            // synthetic) walks. Bridge: FFI only when flags need tsgo-side walk —
            // Transient always, Alias always (aliased/root resolution).
            const flags = (symbol.flags ?? 0) as number;
            if (!(flags & (SymbolFlags.Transient | SymbolFlags.Alias))) {
                return [symbol];
            }
            const roots: readonly any[] | undefined = rpc().getRootSymbols(symbol);
            return roots?.length ? [...roots] : [symbol];
        },
        // Stock: getMergedSymbol(symbol.exportSymbol || symbol). Bridge symbols
        // carry exportSymbol as a lazy id resolved via Symbol.getExportSymbol();
        // host-bound symbols expose exportSymbol directly.
        getExportSymbolOfSymbol(symbol: any): any {
            return symbol && adapter.getMergedSymbol(symbol.exportSymbol ?? symbol);
        },
        // tsgo bridge-specific symbol RPCs (no stock TS counterpart, no host
        // callers today). Covered explicitly so the unknown-method forward
        // below stays symbol-free by construction.
        getReferencesToSymbolInFile(file: any, symbol: any): any[] {
            ensureProject();
            return rpc().getReferencesToSymbolInFile(file, symbol) ?? [];
        },
        getMemberInModuleExports(symbol: any, name: string): any {
            return adapter.tryGetMemberInModuleExports(name, symbol);
        },
        // Emit resolver — the lint path doesn't emit; return a minimal
        // stub if code reads properties off it.
        getEmitResolver: () => ({ getExternalModuleIndicator: () => false }),
        resolveName(name: string, location: any, meaning: number, excludeGlobals?: boolean): any {
            ensureProject();
            // Without a location only the globals, as in stock.
            return project.checker.resolveName(name, meaning >>> 0, tsgoPlaceOf(location), excludeGlobals);
        },

        // ── Counts (tsc --diagnostics) ──
        getNodeCount: () => ensureProject().program.getStatistics().nodeCount,
        getIdentifierCount: () => ensureProject().program.getStatistics().identifierCount,
        getSymbolCount: () => ensureProject().program.getStatistics().symbolCount,
        getTypeCount: () => ensureProject().program.getStatistics().typeCount,
        getInstantiationCount: () => ensureProject().program.getStatistics().instantiationCount,
        getRelationCacheSizes: () => ensureProject().program.getStatistics().relationCacheSizes,

        // Stock TypeChecker: callback receives the checker proxy (see checker.ts).
        // Vue references → getQuickInfoAtPosition → SymbolDisplay uses this API.
        runWithCancellationToken(_token: any, callback: (checker: any) => any): any {
            return callback(checkerProxyRef);
        },
    };

    // Proxy: what the adapter has no method for is forwarded to the native checker.
    const wrapCheckerCall = <T extends (...args: any[]) => any>(fn: T): T => {
        return ((...args: any[]) => {
            ensureProject();
            _checkerQueryDepth++;
            try {
                return publicSymbolsOf(fn(...args));
            } finally {
                _checkerQueryDepth--;
            }
        }) as T;
    };

    // The callable of each member, made when it is first read: a linter reads millions.
    const calls = new Map<string | symbol, { of: unknown; call: (...args: any[]) => any; }>();
    const callOf = (prop: string | symbol, of: unknown, make: () => (...args: any[]) => any) => {
        let made = calls.get(prop);
        if (!made || made.of !== of) calls.set(prop, made = { of, call: wrapCheckerCall(make()) });
        return made.call;
    };

    checkerProxyRef = new Proxy(adapter, {
        get(target: any, prop: string | symbol, receiver: any) {
            if (prop in target) {
                const val = Reflect.get(target, prop, receiver);
                if (typeof val === "function") return callOf(prop, val, () => val.bind(target));
                return val;
            }
            if (typeof prop !== "string") return undefined;
            ensureProject();
            if (typeof (project.checker as any)[prop] === "function") {
                // Direct forward — symbol-free by construction. Every tsgo
                // checker method that accepts a Symbol argument is covered by
                // an explicit adapter method above that routes through rpc();
                // what reaches here are node/type/signature queries, which
                // must not pay the facade's per-call argument scan (the
                // checker hot path during whole-program lint).
                return callOf(prop, "forward", () => (...args) => (project.checker as any)[prop](...args));
            }
            // No member of stock's checker (the coverage table below): undefined
            // as on stock's object, so that `await checker` and feature
            // detection work.
            traceMissing(prop);
            return undefined;
        },
        has(target: any, p) { return p in target; },
    });
    checkerRef = new WeakRef(checkerProxyRef);
    ensureProject();
    return checkerProxyRef;
}

// ── TypeChecker coverage table (compile-time structural guard) ────────────
// Exhaustive classification of every `keyof TypeChecker` against the tsgo
// adapter, kept honest by the compiler: adding a method to the TypeChecker
// interface without classifying it here fails the build, and classifying a
// key that no longer exists fails via `satisfies` excess-property checking.
//
//   "adapter" — explicit adapter-object method (symbol-bearing calls route
//               through the rpc() facade; node-based calls map positions).
//   "tsgo"    — no adapter entry; the checker proxy forwards the call to the
//               native tsgo checker client (symbol-free by construction).
//
// This table is documentation plus a compile aid; the runtime source of truth
// remains the adapter object and the proxy in createTsgoCheckerAdapter.
type TnbCheckerCoverage = "adapter" | "tsgo";
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _tnbCheckerCoverage = {
    getTypeOfSymbolAtLocation: "adapter",
    getTypeOfSymbol: "adapter",
    getDeclaredTypeOfSymbol: "adapter",
    getPropertiesOfType: "adapter",
    getPropertyOfType: "adapter",
    getPrivateIdentifierPropertyOfType: "adapter",
    getTypeOfPropertyOfType: "adapter",
    getIndexInfoOfType: "adapter",
    getIndexInfosOfType: "adapter",
    getIndexInfosOfIndexSymbol: "adapter",
    getSignaturesOfType: "adapter",
    getIndexTypeOfType: "adapter",
    getIndexType: "tsgo",
    getBaseTypes: "adapter",
    getBaseTypeOfLiteralType: "tsgo",
    getWidenedType: "adapter",
    getWidenedLiteralType: "adapter",
    getPromisedTypeOfPromise: "adapter",
    getAwaitedType: "adapter",
    isEmptyAnonymousObjectType: "adapter",
    getReturnTypeOfSignature: "adapter",
    getParameterType: "tsgo",
    getParameterIdentifierInfoAtPosition: "adapter",
    getNullableType: "adapter",
    getNonNullableType: "adapter",
    getNonOptionalType: "adapter",
    isNullableType: "adapter",
    getTypeArguments: "adapter",
    typeToTypeNode: "adapter",
    typePredicateToTypePredicateNode: "adapter",
    signatureToSignatureDeclaration: "adapter",
    indexInfoToIndexSignatureDeclaration: "adapter",
    symbolToEntityName: "adapter",
    symbolToExpression: "adapter",
    symbolToNode: "adapter",
    symbolToTypeParameterDeclarations: "adapter",
    symbolToParameterDeclaration: "adapter",
    typeParameterToDeclaration: "adapter",
    getSymbolsInScope: "adapter",
    getSymbolAtLocation: "adapter",
    getIndexInfosAtLocation: "adapter",
    getSymbolsOfParameterPropertyDeclaration: "adapter",
    getShorthandAssignmentValueSymbol: "adapter",
    getExportSpecifierLocalTargetSymbol: "adapter",
    getExportSymbolOfSymbol: "adapter",
    getPropertySymbolOfDestructuringAssignment: "adapter",
    getTypeOfAssignmentPattern: "adapter",
    getTypeAtLocation: "adapter",
    getTypeFromTypeNode: "adapter",
    signatureToString: "adapter",
    typeToString: "adapter",
    symbolToString: "adapter",
    typePredicateToString: "adapter",
    writeSignature: "adapter",
    writeType: "adapter",
    writeSymbol: "adapter",
    writeTypePredicate: "adapter",
    getFullyQualifiedName: "adapter",
    getAugmentedPropertiesOfType: "adapter",
    getRootSymbols: "adapter",
    getSymbolOfExpando: "adapter",
    getContextualType: "adapter",
    getContextualTypeForObjectLiteralElement: "adapter",
    getContextualTypeForArgumentAtIndex: "adapter",
    getContextualTypeForJsxAttribute: "adapter",
    isContextSensitive: "adapter",
    getTypeOfPropertyOfContextualType: "adapter",
    getResolvedSignature: "adapter",
    getResolvedSignatureForSignatureHelp: "adapter",
    getCandidateSignaturesForStringLiteralCompletions: "adapter",
    getExpandedParameters: "adapter",
    hasEffectiveRestParameter: "adapter",
    containsArgumentsReference: "adapter",
    getSignatureFromDeclaration: "adapter",
    isImplementationOfOverload: "adapter",
    isUndefinedSymbol: "adapter",
    isArgumentsSymbol: "adapter",
    isUnknownSymbol: "adapter",
    getMergedSymbol: "adapter",
    symbolIsValue: "adapter",
    getConstantValue: "adapter",
    isValidPropertyAccess: "adapter",
    isValidPropertyAccessForCompletions: "adapter",
    filterValidPropertyAccesses: "adapter",
    filterValidPropertyAccessesForCompletions: "adapter",
    getAliasedSymbol: "adapter",
    getImmediateAliasedSymbol: "adapter",
    getExportsOfModule: "adapter",
    getExportsAndPropertiesOfModule: "adapter",
    forEachExportAndPropertyOfModule: "adapter",
    getJsxIntrinsicTagNamesAt: "adapter",
    isOptionalParameter: "adapter",
    getAmbientModules: "adapter",
    tryGetMemberInModuleExports: "adapter",
    tryGetMemberInModuleExportsAndProperties: "adapter",
    getApparentType: "tsgo",
    getSuggestedSymbolForNonexistentProperty: "adapter",
    getSuggestedSymbolForNonexistentJSXAttribute: "adapter",
    getSuggestedSymbolForNonexistentSymbol: "adapter",
    getSuggestedSymbolForNonexistentModule: "adapter",
    getSuggestedSymbolForNonexistentClassMember: "adapter",
    getBaseConstraintOfType: "adapter",
    getTypePredicateOfSignature: "adapter",
    getDefaultFromTypeParameter: "adapter",
    getAnyType: "tsgo",
    getStringType: "tsgo",
    getStringLiteralType: "adapter",
    getNumberType: "tsgo",
    getNumberLiteralType: "adapter",
    getBigIntType: "tsgo",
    getBigIntLiteralType: "adapter",
    getBooleanType: "tsgo",
    getUnknownType: "tsgo",
    getFalseType: "tsgo",
    getTrueType: "tsgo",
    getVoidType: "tsgo",
    getUndefinedType: "tsgo",
    getNullType: "tsgo",
    getESSymbolType: "tsgo",
    getNeverType: "tsgo",
    getNonPrimitiveType: "adapter",
    getOptionalType: "adapter",
    getUnionType: "adapter",
    createArrayType: "adapter",
    getElementTypeOfArrayType: "adapter",
    createPromiseType: "adapter",
    getPromiseType: "adapter",
    getPromiseLikeType: "adapter",
    getAnyAsyncIterableType: "adapter",
    isTypeAssignableTo: "adapter",
    createAnonymousType: "adapter",
    createSignature: "adapter",
    createSymbol: "adapter",
    createIndexInfo: "adapter",
    isSymbolAccessible: "adapter",
    tryFindAmbientModule: "adapter",
    getSymbolWalker: "adapter",
    getDiagnostics: "adapter",
    getGlobalDiagnostics: "adapter",
    getEmitResolver: "adapter",
    requiresAddingImplicitUndefined: "adapter",
    getNodeCount: "adapter",
    getIdentifierCount: "adapter",
    getSymbolCount: "adapter",
    getTypeCount: "adapter",
    getInstantiationCount: "adapter",
    getRelationCacheSizes: "adapter",
    getRecursionIdentity: "adapter",
    getUnmatchedProperties: "adapter",
    isArrayType: "tsgo",
    isTupleType: "tsgo",
    isArrayLikeType: "adapter",
    isTypeInvalidDueToUnionDiscriminant: "adapter",
    getExactOptionalProperties: "adapter",
    getAllPossiblePropertiesOfTypes: "adapter",
    resolveName: "adapter",
    getJsxNamespace: "adapter",
    getJsxFragmentFactory: "adapter",
    getAccessibleSymbolChain: "adapter",
    resolveExternalModuleName: "adapter",
    resolveExternalModuleSymbol: "adapter",
    tryGetThisTypeAt: "adapter",
    getTypeArgumentConstraint: "adapter",
    getSuggestionDiagnostics: "adapter",
    runWithCancellationToken: "adapter",
    getLocalTypeParametersOfClassOrInterfaceOrTypeAlias: "adapter",
    isDeclarationVisible: "adapter",
    isPropertyAccessible: "adapter",
    getTypeOnlyAliasDeclaration: "adapter",
    getMemberOverrideModifierStatus: "adapter",
    isTypeParameterPossiblyReferenced: "adapter",
    typeHasCallOrConstructSignatures: "adapter",
    getSymbolFlags: "adapter",
    fillMissingTypeArguments: "adapter",
    getTypeArgumentsForResolvedSignature: "adapter",
    isLibType: "adapter",
} as const satisfies Record<keyof TypeChecker, TnbCheckerCoverage>;
