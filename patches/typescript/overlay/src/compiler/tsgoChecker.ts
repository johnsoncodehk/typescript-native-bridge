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
import { bindSourceFile } from "./binder.js";
import { createSourceFile, isExternalModule } from "./parser.js";
import { CheckFlags, SyntaxKind, SymbolFlags, SymbolFormatFlags, NodeFlags, ModifierFlags, JSDocParsingMode, ModuleKind, StructureIsReused, EmitHint, EmitFlags, InternalSymbolName, type EmitHost, type Path, type Program, type ScriptKind, type TypeChecker } from "./types.js";
import { emitFiles, getTsBuildInfoEmitOutputFilePath, createPrinterWithRemoveComments, notImplementedResolver } from "./emitter.js";
import { noTransformers } from "./transformer.js";
import { usingSingleLineStringWriter, canHaveJSDoc, isAnyImportOrReExport, getExternalModuleName, isAmbientModule, getTextOfIdentifierOrLiteral, hasSyntacticModifier, forEachDynamicImportOrRequireCall } from "./utilities.js";
import { getParseTreeNode, isFunctionLike, isFunctionLikeKind, isExternalModuleNameRelative } from "./utilitiesPublic.js";
import { isStringLiteral, isModuleDeclaration } from "./factory/nodeTests.js";
import { setEmitFlags, addEmitFlags } from "./factory/emitNode.js";
import { getModeForResolutionAtIndex } from "./program.js";
import { installTsgoBackedSourceFileLoader, inferScriptKind, createSkeletonSourceFile, getTsgoBackedSourceFile } from "./tsgoBackedSourceFile.js";
import { tnbBridgeProcessState, type TnbActiveBuildProject, type TnbBridgeProcessState } from "./tsgoProcessState.js";
import { BridgeClient, guardStats, rpcProfile, rpcTraceEnabled, rpcTraceEvent } from "./tsgoTransport.js";
import type * as TsgoSync from "../../../vendor/native-preview/dist/api/sync/api.js";
import type { APIMethodInfo as TsgoApiMethodInfo } from "../../../vendor/native-preview/dist/api/proto.generated.js";
import type { SymbolReference as TsgoSymbolReference } from "../../../vendor/native-preview/dist/api/proto.js";
import { getTnbPackageRoot, bundledLibPathToHostPath, isBundledLibPath, isHostLibFile, resolveHostFileName, toHostFileName, toTsgoFileName, wireFileNameToHost } from "./tsgoLibPaths.js";

// ── JSDoc provider injection ──
// getDocumentationComment / getJsDocTags need the stock JSDoc parsers in
// services/jsDoc.ts. tsgoChecker is compiled into BOTH the compiler bundle
// (_tsc.js) and the services bundle (typescript.js). If this file imported or
// require()'d services/jsDoc, esbuild would pull the entire services layer into
// _tsc.js, forming a cross-layer import cycle that flips the bundle from a flat
// eager form to lazy __esm wrappers — which makes `sys` lazy and breaks
// consumers (e.g. vue-tsc) that read `sys` at module load. Instead, the services
// bundle injects the parsers at init via tnbSetJsDocProvider; the compiler
// bundle simply never sets one (getDocumentationComment is a Language Service
// feature and is unused on the plain `tsc` path).
//
// No `checker` is threaded into these parsers by design. In stock jsDoc the
// checker is used solely by buildLinkParts to turn a resolvable `{@link X}`
// into a *navigable* link; JSDoc *text* extraction never touches it. Feeding
// the tsgo shim checker into that path buys nothing for our consumers (they
// stringify the parts) while being the one place a partial checker could throw
// and, via a catch, blank an otherwise-valid comment. Omitting it makes
// `{@link X}` render as plain text (fully preserved) and removes the failure
// mode structurally — JSDoc text fidelity no longer depends on the checker.
interface TnbJsDocProvider {
    getComments(decls: readonly any[]): any[];
    getTags(decls: readonly any[] | undefined): any[];
}
let _jsDocProvider: TnbJsDocProvider | undefined;

/** @internal Registered from services.ts so the compiler bundle stays services-free. */
export function tnbSetJsDocProvider(provider: TnbJsDocProvider): void {
    _jsDocProvider = provider;
}

function jsDocCommentsFromDeclarations(decls: readonly any[]): any[] {
    return _jsDocProvider?.getComments(decls) ?? [];
}
function jsDocTagsFromDeclarations(decls: readonly any[] | undefined): any[] {
    return _jsDocProvider?.getTags(decls) ?? [];
}

/** Per-Program host/overlay state — avoids module-level last-writer-wins when tsserver holds multiple projects. */
interface TnbProgramContext {
    lsHost: any;
    /** useSourceOfProjectReferenceRedirect: the createProgram host's opt-in, read like stock's program.ts. */
    overlayHostCtx: { host: any; options: any; configFilePath: string; useSourceOfProjectReferenceRedirect: boolean };
    pendingOverlays?: any[];
    /** Synced overlays the collect found the host no longer serves
     * (planOverlayPush) — forwarded as updateSnapshot closeFiles. */
    pendingOverlayCloses?: string[];
    pendingExtraFileExtensions?: any[];
    /** Root files the host computed but the tsconfig expansion may miss (LS getScriptFileNames shims, glint readDirectory extras) — forwarded as updateSnapshot additionalFiles. */
    pendingAdditionalFiles?: string[];
    /** Externally-changed disk files drained from _pendingExternalChangePaths by
     * the overlay collect — forwarded as updateSnapshot fileChanges so Go drops
     * its frozen first-read disk view and re-reads, or forgets a deleted file
     * (issue #49). */
    pendingExternalChanges?: DiskFileChanges;
    pendingReferencedProjects?: string[];
    /** Set for a direct createProgram (no language service): stock re-reads
     * disk for every such program, so its files are disk-stamped
     * (_diskStampByFile). A language service's program instead follows its
     * host's versions. */
    diskStampPass?: DiskStampPass;
    /** Files the overlay collect compared against the host (rootNames + open
     * files). Every other program file first shows up in Go's listing, so
     * ensureProject's late pass owns its overlay-vs-disk decision. */
    overlayCollected?: Set<string>;
    /** This project's thin program — checker-side host-SF lookups must use it
     * (not the global _hostProgramRef, which tracks the LAST created project). */
    thinProgram?: any;
    /** Set by the program's checker: called with the names a peek missed
     * (__tnbPeekHostSourceFile) once a per-file getSourceFile serves that
     * file's host AST, so the checker drops what it memoized without it. */
    onHostSourceFileServed?: (peekedNames: ReadonlySet<string>) => void;
    /** The host serves open files: overlays, or tsserver's projectService.
     * A plain language-service host answers getScriptSnapshot for every file,
     * which says nothing about a file being open (getHostBoundSf's .d.ts
     * rule). */
    hostServesOpenFiles?: boolean;
}
const _programContextByProgram = new WeakMap<object, TnbProgramContext>();

function registerProgramContext(program: object, ctx: TnbProgramContext): TnbProgramContext {
    _programContextByProgram.set(program, ctx);
    return ctx;
}

function getProgramContext(program: object): TnbProgramContext | undefined {
    return _programContextByProgram.get(program);
}

/** Structure fingerprint of a thin program (for structureIsReused). */
type TnbProgramShape = {
    /** Sorted tsgo program file names. */
    fileNames: readonly string[];
    /** Compiler options the program was created with. */
    options: any;
};

let _bridgeAddon: any;
let _sync: typeof TsgoSync;
let _bridgeFns: any;
/** Thin program from createTsgoProgram — wired after getOrCreateSourceFile exists. */
let _hostProgramRef: { getSourceFile?: (fileName: string) => any | undefined } | undefined;
/** Latest generation's versionForFile, overwritten per program. The `version`
 * getters ensureTnbVersion installs live on shared (cross-generation) stable
 * SourceFiles, so they must route through this module-level slot — a getter
 * that closes over a generation's versionForFile pins that whole generation
 * island for as long as the stable sf is cached. */
let _tnbVersionForFile: ((hostFileName: string) => string) | undefined;

/** Lazily bind a content-derived version getter (idempotent; skips
 * host-supplied versions). Module scope is load-bearing: the getter lands on
 * shared (cross-generation) stable SourceFiles, and V8 keeps a closure's
 * entire defining context chain alive — a getter defined inside a
 * generation's scope pins that generation island even when it only reads the
 * module-level slot above. */
function ensureTnbVersion(sf: any, hostFileName: string): void {
    if (!sf) return;
    try {
        const own = Object.getOwnPropertyDescriptor(sf, "version");
        if (own && !own.configurable) return;
        if (own && own.value !== undefined && own.value !== "1") return;
        Object.defineProperty(sf, "version", {
            configurable: true,
            enumerable: false,
            get: () => _tnbVersionForFile?.(hostFileName) ?? "1",
        });
    } catch { /* best-effort */ }
}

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
 */
function hydrateBridgeModuleLocals(proc: TnbBridgeProcessState): void {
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

/** True when this process is a tsserver entry (IDE / harness), not tsc/vue-tsc. */
function isTsserverProcess(): boolean {
    const script = process.argv[1] ?? "";
    if (/(?:^|[/\\])_?tsserver\.(?:js|cjs|mjs)$/.test(script)) return true;
    // VS Code / Volar fork with --useNodeIpc even if the script path is wrapped.
    if (process.argv.includes("--useNodeIpc")) return true;
    return false;
}

/**
 * Install JS SIGTERM/SIGINT/SIGHUP handlers so Node's C++ SignalExit/ResetStdio
 * never runs in signal context alongside the embedded Go runtime (see loadBridgeDeps).
 * Idempotent via proc.signalExitBypassInstalled.
 */
function installSignalExitBypass(proc: TnbBridgeProcessState): void {
    if (proc.signalExitBypassInstalled) return;
    if (!(process.env.VITEST
        || process.env.JEST_WORKER_ID
        || isTsserverProcess())) {
        return;
    }
    proc.signalExitBypassInstalled = true;
    const disposeBridgeBestEffort = () => {
        // Dispose the NAPI bridge session.
        try {
            _api?.close?.();
        }
        catch { /* best-effort */ }
    };
    const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
    for (const sig of signals) {
        if (process.listenerCount(sig) === 0) {
            process.on(sig, () => {
                disposeBridgeBestEffort();
                // tsserver: exit 0 (handout). test runners: keep 128+n
                // so harnesses that inspect signal exit codes still work.
                if (process.env.VITEST || process.env.JEST_WORKER_ID) {
                    const n = sig === "SIGHUP" ? 1 : sig === "SIGINT" ? 2 : 15;
                    process.exit(128 + n);
                }
                process.exit(0);
            });
        }
    }
}

function loadBridgeDeps(): void {
    const proc = tnbBridgeProcessState();
    if (proc.bridgeAddon) {
        hydrateBridgeModuleLocals(proc);
        installSignalExitBypass(proc);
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
    // The cgo bridge embeds the Go runtime into this Node process. Go's
    // signal-based async preemption (SIGURG) collides with Node's fatal-signal
    // handler: SIGURG gets routed into node::SignalExit -> ResetStdio, which
    // storms tcsetattr/ioctl on a TTY until the CPU is pinned and the process
    // won't even die on SIGTERM.
    //
    // This process.env write does NOT reach the Go runtime in THIS process:
    // GODEBUG is parsed from the original process-spawn environment — proven
    // by a GODEBUG=inittrace A/B (JS setenv immediately before koffi.load
    // yields zero init trace; spawn-env yields a full one). That is why
    // bin/tsc, bin/tsserver, and lib/tsserver.js re-exec through
    // tools/tnb-godebug.js instead. The write is still useful: child processes
    // spawned later inherit it. Entrypoints that load the bridge WITHOUT the
    // re-exec (programmatic require of typescript) run unprotected — non-TTY
    // hosts have not shown the SIGURG storm.
    // TNB_SKIP_ASYNC_PREEMPT_OFF=1 disables this guard for hang repro only.
    if (process.env.TNB_SKIP_ASYNC_PREEMPT_OFF !== "1"
        && !/(?:^|,)asyncpreemptoff=1(?:,|$)/.test(process.env.GODEBUG ?? "")) {
        process.env.GODEBUG = process.env.GODEBUG
            ? `${process.env.GODEBUG},asyncpreemptoff=1`
            : "asyncpreemptoff=1";
    }
    // The bridge is a NAPI addon (bridge.node) — Node dlopens it directly via
    // require(); no FFI library. napi_shim.c exposes plain JS functions
    // (strings/Buffer/bool/null/int64 in and out; errors are thrown).
    const addon = require(resolvedBridge);
    // A bridge from another release speaks another wire format and fails far
    // from the cause (a stale platform package in a pnpm store paired with a
    // newer bundle surfaced as an ArenaClient.readHandle error).
    const expectedVersion: string = require(path.join(packageRoot, "package.json")).version;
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
    // ── SignalExit bypass (tsserver + test runners) ──
    // See installSignalExitBypass. Stock tsserver has no SIGTERM/SIGHUP
    // listeners (nodeServer listen uses disconnect/stdin-close → process.exit);
    // we only install when none exist so we never override foreign handlers.
    // NOTE: never touch SIGURG from JS — that would replace the Go runtime's
    // own handler. Harness parent-watch (TNB_PARENT_PID) is independent.
    installSignalExitBypass(proc);
    rpcTraceEvent("BRIDGE_LOAD", `pid=${process.pid} GODEBUG=${process.env.GODEBUG ?? ""} lib=${resolvedBridge}`);
}

/**
 * True only for symbols materialized from tsgo RPC (native-preview Symbol).
 * Stock TS SymbolObject also receives a numeric `.id` from getSymbolId during
 * checker queries (e.g. completion symbol aggregation over globals like
 * defineProps); those ids are NOT tsgo snapshot-registry handles and must not
 * be sent over the bridge.
 */
function isTsgoBridgeSymbol(symbol: any): boolean {
    if (!symbol || typeof symbol.id !== "number" || symbol.id === 0) return false;
    const BridgeSymbol = _sync?.Symbol;
    if (BridgeSymbol && symbol instanceof BridgeSymbol) return true;
    return symbol.objectRegistry != null;
}

// Module-level session pool — one NAPI bridge client + tsgo API per process,
// shared across all Programs. Projects are cached per tsconfig path.
let _client: BridgeClient;
let _api: TsgoSync.API<true>;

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
type TnbFacadeProject = TsgoSync.Project & { __tnbTypeChecker?: TypeChecker };
/** The stock-shaped `exports` Map patchSymbolProto installs on bridge symbols. */
function bridgeSymbolExports(symbol: TsgoSync.Symbol | undefined): Map<string, any> | undefined {
    return (symbol as any)?.exports;
}
/** Previous LS snapshot per opened project — disposed on the next generation flip. */
const _lastSnapshotByProject = new Map<string, TsgoSync.Snapshot>();
/** The last language-server snapshot: the base of the next request while it is live, so unchanged files keep their decoded AST. */
let _lastLanguageServerSnapshot: TsgoSync.Snapshot | undefined;

/**
 * The one way to a new Go snapshot: the language server's current snapshot
 * after adopting this request's changes (tsgo 7.1's getCurrentLanguageServerSnapshot;
 * createSnapshot/updateSnapshot clone a root without the session's overlays).
 * TNB's session state — host overlays, extra extensions, disk changes, the
 * diagnostics prefetch — rides beside the changes.
 */
function requestLanguageServerSnapshot(params: SteadySyncParams & SyncDelta): TsgoSync.Snapshot {
    const { openProject, openFiles, extraFileExtensions, additionalFiles, openFilesWithContent, fileChanges, closeFiles, closeProjects, prefetchDiagnostics } = params;
    const changes = {
        openProjects: [openProject.fileName],
        projectOptions: [{ file: openProject.fileName, compilerOptions: openProject.compilerOptions }],
        ...(openFiles?.length ? { openFiles } : {}),
        ...(additionalFiles?.length ? { additionalFiles } : {}),
        ...(closeFiles?.length ? { closeFiles } : {}),
        ...(closeProjects?.length ? { closeProjects } : {}),
    };
    const base = _lastLanguageServerSnapshot && !_lastLanguageServerSnapshot.isDisposed() ? _lastLanguageServerSnapshot : undefined;
    const snapshot = _api.getCurrentLanguageServerSnapshot(changes, base, {
        ...(openFilesWithContent?.length ? { openFilesWithContent } : {}),
        ...(extraFileExtensions?.length ? { extraFileExtensions } : {}),
        ...(fileChanges ? { fileChanges } : {}),
        ...(prefetchDiagnostics ? { prefetchDiagnostics: true } : {}),
    });
    _lastLanguageServerSnapshot = snapshot;
    evictChangedLightStubs(snapshot.changes);
    noteProjectEpochs(snapshot);
    // LS generations flip per program rebuild: dispose the previous
    // generation of the same project so its decoded RemoteSourceFiles and
    // Go-side snapshot state are released instead of accumulating forever
    // (issue #6). Build mode keeps its own lifecycle via
    // releaseStaleBuildSnapshots. structureIsReused compares shape data
    // (not the old snapshot), so disposing here is safe.
    const prev = _lastSnapshotByProject.get(openProject.fileName);
    if (prev && prev !== snapshot && !prev.isDisposed()) prev.dispose();
    _lastSnapshotByProject.set(openProject.fileName, snapshot);
    return snapshot;
}
// Process-global (see TnbBridgeProcessState.projectCache) — both bundles must
// see the same Project snapshot per tsconfig.
const _projectCache: Map<string, TsgoSync.Project> = tnbBridgeProcessState().projectCache ??= new Map();
// Shape of the last thin program per (LanguageServiceHost, tsconfig) — the next
// createTsgoProgram for the same host+config compares against it to report
// structureIsReused. Keyed per host, not just per tsconfig: tsserver runs
// several Projects over one tsconfig (the configured project and its
// AutoImportProviderProject inherit the same options.configFilePath), and their
// program rebuilds interleave. WeakMap so closed projects drop their shapes.
const _programShapeByHost = new WeakMap<object, Map<string, TnbProgramShape>>();
// Hosts that are not stable objects (plain CompilerHost per createProgram call)
// fall back to a config-keyed memo. Module-level (not cross-bundle): shape
// tracking sequences JS-side program rebuilds, which stay within one bundle.
const _programShapeNoHost = new Map<string, TnbProgramShape>();

// Cross-generation host SourceFile reuse for disk-stable declaration files
// (node_modules .d.ts). Every keystroke rebuilds the thin program with a fresh
// per-program sfCache, so services loops that walk program.getSourceFiles()
// (auto-import codefix forEachExternalModuleToImportFrom) re-parsed + re-bound
// every library .d.ts each edit (~750ms of the getCodeFixes wall). Content
// stability is keyed by host getScriptVersion; a changed file gets a new
// version and misses. Same reuse rule stock applies via oldProgram
// (structureIsReused) — bound host ASTs are content-addressed and safe to
// share across generations.
// Process-global stable SF cache: stable .d.ts (bundled lib + node_modules)
// binds identically for a given content version, and ensureHostSourceFileBound
// brands after one bind (no re-bind), so ONE entry serves every project in the
// process — per-project copies of the lib closure were the dominant tsserver
// memory cost in multi-tsconfig workspaces (issue #6, ~54MB/.vue per open).
// Entries are replaced on scriptVersion change; the set is bounded by the
// on-disk declaration set.
const _hostSfStableGlobal = new Map<string, { version: string; sf: any }>();
/**
 * Host-parsed SourceFiles by host file name, one per file text and parse
 * options, shared by every program that serves that text. refineNavSymbol
 * remaps a wire symbol's declarations onto host nodes in place
 * (remapSymbolDeclarationsToHost), and a wire symbol is shared as widely as
 * its owner: a file-owned symbol by every snapshot and project whose program
 * has that file's content (the client's source-file cache keeps one record
 * per content). So those programs must serve one host SourceFile per file: a
 * second program (a language service after a createProgram over the same
 * config, a language service rebuilt for a version bump that changed no text,
 * another project with the same file) parsed its own, the shared symbols'
 * declarations stayed in the first program's, and find-all-references'
 * SourceFile identity checks failed there. Held weakly: an entry lives while
 * a program serves it or a remapped declaration points into it, the same
 * lifetime as the symbols that need it.
 */
const _hostSfByName = new Map<string, WeakRef<any>>();
declare class WeakRef<T extends object> {
    constructor(target: T);
    deref(): T | undefined;
}
function isStableHostSfPath(p: string): boolean {
    return p.endsWith(".d.ts") && (p.includes("/node_modules/") || isHostLibFile(p));
}

// Cross-generation node index reuse, keyed by the tsgo RemoteSourceFile
// object. The checker adapter (and its per-generation nodeIndexCache) is
// recreated per program, but the client's SourceFileCache hands back the same decoded
// RemoteSourceFile object for disk-stable declaration files across snapshots,
// so a full-file position index keyed by that object stays valid until the
// file's content changes (which yields a new object). Auto-import codefix
// resolves module symbols through findTsgoNodeAtPosition on dozens of
// node_modules .d.ts per keystroke; rebuilding those indexes per generation
// dominated the getCodeFixes wall.
// Promotion is demand-gated: an index enters the WeakMap only when the file
// is indexed again in a LATER generation (the auto-import case). One-shot
// whole-program walks (navto/FAR candidate resolution) index hundreds of
// files once; without the gate their indexes pinned process-globally for
// every stable shell the walk touched (+312MB post-navto idle, issue #11
// residue). Scan losers stay per-generation and drain at idle
// (scheduleScanSfEviction, same contract as B-3 scan SFs).
const _nodeIndexBySf = new WeakMap<object, Map<number, any[]>>();
const _nodeIndexGenStampByPath = new Map<string, number>();
let _nodeIndexGenCounter = 0;
/** Hot files that proved cross-generation index demand (see _nodeIndexBySf).
 * Keyed by the tsgo file's own name (the name the client's source-file cache
 * holds) — hot stays hot across content changes, and no shell object is
 * pinned. The idle shell drain (dropDecodedAstExcept) spares exactly these. */
const _nodeIndexPromotedPaths = new Set<string>();
/** Idle drain for cross-generation shell decode populations (issue #11
 * residue) — registered into the same B-3 eviction batch as the per-gen
 * index drain, so both drop in one fire. */
function dropUnpromotedShellDecodedAst(): void {
    _api?.sourceFileCache.dropDecodedAstExcept(_nodeIndexPromotedPaths);
}

// ── Cross-generation program-file metadata (issue #11) ─────────────────
// Watch-mode lint (typescript-estree) rebuilds the thin program per linted
// file and pins every generation's program object, so any per-program
// O(corpus) structure is retained O(corpus × generations) — the quadratic
// term that survived the RemoteSourceFile sharing above (heap profile:
// getOrCreateLightSourceFile 458MB, getBuilderMetaState 91MB on a 100-file
// corpus). The stores below are content-addressed and shared: one object
// per path, replaced (not accumulated) when a new snapshot reports new
// content. Go content hashes make versions project-independent, and the
// builder consumes only the current generation's state, so latest-write-
// wins cannot serve stale data to a current consumer; old programs are
// never re-queried (estree reads back only its own file's AST).
type TnbBuilderMeta = { version: string; affectsGlobalScope: true | undefined; impliedFormat: number | undefined; referencedPaths: readonly string[] | undefined };
/** Per-config builder-graph state — one live generation, replaced when the content epoch advances. */
const _builderMetaByConfig = new Map<string, { epoch: number | undefined; proj: TsgoSync.Project; byPath: Map<string, TnbBuilderMeta>; byHostFile: Map<string, TnbBuilderMeta> }>();
/** Per-config program file-name list + membership set, replaced when the content epoch advances. */
const _namesByConfig = new Map<string, { epoch: number | undefined; proj: TsgoSync.Project; names: string[]; nameSet: Set<string>; canonicalToHost: Map<string, string>; sortedNames: string[] }>();
/** Latest per-file version/format, merged on every fetch — read by shared stub version getters. */
const _latestMetaByPath = new Map<string, { version: string; impliedFormat: number | undefined }>();
/** Advances on every write to what a shared stub's version is computed from:
 * a config's content epoch (noteProjectEpochs) and the builder meta
 * (ensureBuilderMetaCurrent). Within one value a stub's version cannot move
 * (tnbSharedStubVersion). */
let _stubVersionInputsSeq = 0;
/** Advances when evictChangedLightStubs drops a stub: a program's
 * getSourceFiles() view holding it is rebuilt (createTsgoProgram). */
let _lightStubEvictions = 0;
/**
 * Light-stub SourceFiles per config, then file path (canonicalSourceFilePath),
 * shared across that config's program generations. Each is one content
 * version's SourceFile: evictChangedLightStubs drops it when a snapshot
 * reports the file changed. Per config because a stub's AST reads delegate to
 * its config's live materializer (SharedLightStub): keyed by path alone,
 * a stub created by another project kept answering through that project's
 * host after it closed (tsserver closes a configured project once none of its
 * files is open), and the next auto-import walk in a live project threw
 * reading the closed project's script info.
 */
const _lightSfByConfig = new Map<string, Map<string, any>>();
/** Raw absolute path → host file name (CPU memo; resolveHostFileName is host-dependent for relative paths). */
const _lightSfHostNameByRawPath = new Map<string, string>();

/**
 * A light stub stands for one content version of its file, like stock's one
 * SourceFile per version: its text is read once and kept, and Volar's
 * fillSourceFileText writes the SFC prefix into it once per object (a
 * WeakSet). Kept past an edit, the stub served the pre-edit text through
 * every later generation's getSourceFiles / getSourceFileByPath while
 * getSourceFile served the new one. Go's snapshot change report is the
 * version event — the same one on which the client's SourceFileCache stops
 * carrying the file into the new snapshot (retainForSnapshot) — so a changed or
 * deleted file's stub goes and the next request builds it from current
 * content. Unchanged files keep theirs (identity across generations, as
 * stock's oldProgram reuse keeps the SourceFile).
 */
function evictChangedLightStubs(changes: TsgoSync.Snapshot["changes"]): void {
    if (!changes) {
        // A snapshot requested without a live base carries no change report:
        // nothing proves any stub's content current.
        for (const stubs of _lightSfByConfig.values()) {
            _lightStubEvictions += stubs.size;
            stubs.clear();
        }
        return;
    }
    for (const c of Object.values(changes.changedProjects ?? {})) {
        for (const stubs of _lightSfByConfig.values()) {
            for (const p of c?.changedFiles ?? []) if (stubs.delete(p)) _lightStubEvictions++;
            for (const p of c?.deletedFiles ?? []) if (stubs.delete(p)) _lightStubEvictions++;
        }
    }
}

/** Fetch (or return the cached) builder file graph for a config's current tsgo project. */
function ensureBuilderMetaCurrent(configFilePath: string, proj: TsgoSync.Project): { epoch: number | undefined; proj: TsgoSync.Project; byPath: Map<string, TnbBuilderMeta>; byHostFile: Map<string, TnbBuilderMeta> } | undefined {
    // The answer is a pure function of the Go program: reuse it until the
    // content epoch advances (Go-reported changes), not until the vendored
    // Project wrapper flips. Falls back to proj-keying when the epoch is
    // unknown (project never opened through the updateSnapshot wrapper).
    // A program whose own entry is still live is always served it — an old
    // generation's program must never refetch through its disposed snapshot.
    const epoch = projectEpoch(configFilePath);
    const cached = _builderMetaByConfig.get(configFilePath);
    if (cached && (cached.proj === proj || (epoch !== undefined && cached.epoch === epoch))) return cached;
    const byPath = new Map<string, TnbBuilderMeta>();
    const byHostFile = new Map<string, TnbBuilderMeta>();
    let entries: readonly any[];
    try {
        entries = proj.program.getBuilderFileGraph() ?? [];
    } catch {
        return undefined;
    }
    for (const e of entries) {
        const hostFileName = wireFileNameToHost(e.fileName);
        // Parity with getSourceFiles(): default libs are excluded from the
        // JS-side program view, so keep them out of fileInfos too.
        if (isHostLibFile(hostFileName)) continue;
        const meta: TnbBuilderMeta = {
            version: e.version,
            affectsGlobalScope: e.affectsGlobalScope ? true : undefined,
            impliedFormat: e.impliedNodeFormat || undefined,
            referencedPaths: e.refs?.map((r: string) => canonicalSourceFilePath(wireFileNameToHost(r))),
        };
        byPath.set(canonicalSourceFilePath(hostFileName), meta);
        byHostFile.set(hostFileName, meta);
        _latestMetaByPath.set(canonicalSourceFilePath(hostFileName), { version: meta.version, impliedFormat: meta.impliedFormat });
    }
    const state = { epoch, proj, byPath, byHostFile };
    _builderMetaByConfig.set(configFilePath, state);
    _stubVersionInputsSeq++;
    return state;
}

/**
 * Version getter for shared light stubs. Ensures the config's builder meta is
 * current (fetching on first demand of a generation, exactly as the per-program
 * closure did), then reads the latest content-derived version.
 *
 * The answer is memoized on the stub: watch.getProgram() reads every program
 * file's version per call (isProgramUptoDate), and typescript-estree calls it
 * per linted file. Once the config's meta graph is the one of its current epoch,
 * ensureBuilderMetaCurrent serves that graph to every project object of the
 * epoch without a fetch, so the version can only move through a write that
 * advances _stubVersionInputsSeq — a new epoch (the next read fetches), or a
 * fetch of any config, which rewrites _latestMetaByPath. An unknown epoch
 * (meta keyed on the project object) and the host-version fallback are
 * recomputed per read.
 */
function tnbSharedStubVersion(stub: SharedLightStub): string {
    if (stub.__tnbVersionSeq === _stubVersionInputsSeq) return stub.__tnbVersion;
    const configFilePath = stub.__tnbConfigFilePath;
    const hostFileName = stub.fileName;
    const proj = _projectCache.get(configFilePath);
    const state = proj?.program ? ensureBuilderMetaCurrent(configFilePath, proj) : undefined;
    const meta = _latestMetaByPath.get(canonicalSourceFilePath(hostFileName));
    if (meta) {
        const epoch = projectEpoch(configFilePath);
        if (epoch !== undefined && state?.epoch === epoch) {
            stub.__tnbVersionSeq = _stubVersionInputsSeq;
            stub.__tnbVersion = meta.version;
        }
        return meta.version;
    }
    const hv = hostForOverlaySync()?.getScriptVersion?.(hostFileName);
    return typeof hv === "string" && hv.length ? hv : "1";
}

/**
 * Live per-config full-SF materializer for light-stub delegation. Refreshed by
 * each createTsgoProgram generation, so a delegated read always sees the
 * current generation's content — never a pinned old one.
 */
const _lightStubMaterializerByConfig = new Map<string, (hostFileName: string) => any>();

/**
 * Idle-triggered eviction of scan-materialized full SFs. A whole-program scan
 * (FAR / implementation / NavigateTo) upgrades cold stubs through the delegate
 * materializer, which tags each created SF; the tag set is dropped once
 * scanning goes idle. The 5s debounce keeps a scan BURST (NavigateTo per
 * keystroke, FAR → click → FAR) on the materialized ASTs between requests —
 * evicting per-request would re-parse the whole program on every navto
 * keystroke, a regression stock's resident ASTs don't have. The timer can
 * only fire between synchronous tsserver requests, never mid-walk, so
 * intra-request identity (sfCache/fullSfByName serving the one instance) is
 * untouched: eviction only returns files to the same stub-served state they
 * had at cold open and after every generation change. Post-eviction reads
 * re-materialize through the same delegate path; pinned (per-file
 * getSourceFile / include-reason) materializations are never tagged.
 */
const _pendingScanSfEvictions = new Set<() => void>();
let _scanSfEvictTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleScanSfEviction(evict: () => void): void {
    _pendingScanSfEvictions.add(evict);
    if (_scanSfEvictTimer) {
        _scanSfEvictTimer.refresh();
        return;
    }
    _scanSfEvictTimer = setTimeout(() => {
        _scanSfEvictTimer = undefined;
        for (const evictFn of _pendingScanSfEvictions) evictFn();
        _pendingScanSfEvictions.clear();
    }, 5000);
    // Never hold a host process open for eviction alone.
    _scanSfEvictTimer.unref?.();
}

/**
 * Metadata-only SourceFile stub shared across one config's program
 * generations while its file's content is unchanged (_lightSfByConfig,
 * evictChangedLightStubs). Only path-derived constants and primitives are
 * captured — the version/line getters read current stores, so the object
 * never pins a generation's closures. metaEnabled (builder meta consumed)
 * mirrors the config's program flavor.
 *
 * AST fields (imports/statements/referencedFiles…) are NOT empty the way a
 * naive stub's would be: whole-program enumeration (auto-import scan,
 * telemetry, resolution-cache finish) reads only path metadata, but the
 * FAR/import-tracker family needs imports/referencedFiles with real positions.
 * Those reads delegate to the live program's materializer, so a cold file
 * upgrades to its full host SF only when a query actually inspects it — never
 * at project load (issue #41: the cold-open heap is metadata-only).
 *
 * text/lineStarts are real too, lazily disk-read on first access: position →
 * line/character mapping (definitionAndBoundSpan, references) runs against
 * stubs for every closed file a query surfaces, and an empty text collapses
 * every span to line 1. Only files surfaced in answers pay the read; the memo
 * is the text itself, so an answer-surfaced file pins its text, not its AST.
 *
 * A class, with its accessors on the prototype: V8 keeps an object literal
 * that defines accessors in dictionary mode, which made every property read
 * of a stub a hash lookup — watch.getProgram() reads version, resolvedPath and
 * path of every program file per call.
 */
class SharedLightStub {
    readonly kind = SyntaxKind.SourceFile;
    readonly fileName: string;
    readonly path: string;
    readonly resolvedPath: string;
    readonly originalFileName: string;
    readonly languageVersion: number;
    readonly languageVariant = 0;
    readonly scriptKind: number;
    readonly isDeclarationFile: boolean;
    readonly hasNoDefaultLib = false;
    readonly amdDependencies: readonly any[] = [];
    readonly moduleAugmentations: readonly any[] = [];
    readonly commentDirectives: readonly any[] = [];
    readonly pos = 0;
    readonly __tnbConfigFilePath: string;
    /** Builder meta consumed: version is the Go content hash (tnbSharedStubVersion). */
    readonly __tnbMetaEnabled: boolean;
    __tnbText: string | undefined = undefined;
    __tnbLineStarts: readonly number[] | undefined = undefined;
    __tnbNameTable: any = undefined;
    __tnbEndOfFileToken: any = undefined;
    __tnbVersionSeq = -1;
    __tnbVersion = "";

    constructor(hostFileName: string, configFilePath: string, metaEnabled: boolean, languageVersion: number) {
        const tsgoPath = canonicalSourceFilePath(hostFileName);
        this.fileName = hostFileName;
        this.path = tsgoPath;
        this.resolvedPath = tsgoPath;
        this.originalFileName = hostFileName;
        this.languageVersion = languageVersion;
        this.scriptKind = inferScriptKind(hostFileName);
        this.isDeclarationFile = ts.isDeclarationFileName(hostFileName);
        this.__tnbConfigFilePath = configFilePath;
        this.__tnbMetaEnabled = metaEnabled;
    }

    // Overlay text first: extra-extension virtual files (Volar .vue TS) and
    // unsaved buffers live in the synced-overlay mirror, not on disk — a disk
    // read would serve the raw SFC as if it were the file's TS content. The
    // mirror also covers the zero-statements edge (empty virtual TS parses to
    // nothing; "" is a real value here, not a miss).
    __tnbTextOf(): string {
        const hostFileName = this.fileName;
        return this.__tnbText ??= _syncedOverlayContentByFile.get(hostFileName) ?? hostForOverlaySync()?.readFile?.(hostFileName) ?? readDiskText(hostFileName) ?? "";
    }
    __tnbLineStartsOf(): readonly number[] {
        return this.__tnbLineStarts ??= ts.computeLineStarts(this.__tnbTextOf());
    }
    __tnbFull(): any {
        // Without builder meta (a solution build that is neither incremental
        // nor composite) BuilderState's stock walk reads imports /
        // referencedFiles / externalModuleIndicator of every program file;
        // delegating there would host-parse the whole program for it
        // (vue-tsc --build of a 270-project workspace: +150 MB peak RSS). That
        // mode keeps the inert stub it always had.
        if (!this.__tnbMetaEnabled) return undefined;
        // A stale-generation read can race project replacement ("snapshot N
        // not found") — degrade to inert (next read sees the new project).
        // Anything else is a real bug: rethrow, never mask it (the c9fdf6c
        // lesson — a swallowed snapshot error surfaced downstream as a
        // Debug Failure).
        try {
            return _lightStubMaterializerByConfig.get(this.__tnbConfigFilePath)?.(this.fileName);
        } catch (e) {
            if (!/snapshot \d+ not found/.test(String((e as any)?.message ?? e))) throw e;
            return undefined;
        }
    }
    __tnbDelegateOr(field: string, fallback: any): any {
        return this.__tnbFull()?.[field] ?? fallback;
    }

    get text(): string { return this.__tnbTextOf(); }
    // A search of a whole file scans its text from pos to end
    // (find-all-references' getPossibleSymbolReferencePositions), so an end
    // that is not the text's own drops every match of an unopened file.
    get end(): number { return this.__tnbTextOf().length; }
    // Volar's decorateProgram (vue-tsc) writes .text back onto program
    // source files (fillSourceFileText) — accept the write and drop the
    // stale lazily-computed line starts.
    set text(value: string) {
        this.__tnbText = value;
        this.__tnbLineStarts = undefined;
    }
    // Content-derived version (Go hash) — BuilderState serializes this
    // into buildinfo; a constant here would freeze cross-session change
    // detection (see builder-meta block in createTsgoProgram).
    get version(): string {
        if (this.__tnbMetaEnabled) return tnbSharedStubVersion(this);
        const hv = hostForOverlaySync()?.getScriptVersion?.(this.fileName);
        return typeof hv === "string" && hv.length ? hv : "1";
    }
    get referencedFiles(): any { return this.__tnbDelegateOr("referencedFiles", []); }
    get typeReferenceDirectives(): any { return this.__tnbDelegateOr("typeReferenceDirectives", []); }
    get libReferenceDirectives(): any { return this.__tnbDelegateOr("libReferenceDirectives", []); }
    // imports/ambientModuleNames/statements are always arrays in stock —
    // an inert stale-generation read must still satisfy array consumers,
    // so they fall back to [] like statements does. externalModuleIndicator
    // is optional in stock (Node | true | undefined — undefined means the
    // file is not an external module), so the delegate's undefined matches it.
    get imports(): any { return this.__tnbDelegateOr("imports", []); }
    get ambientModuleNames(): any { return this.__tnbDelegateOr("ambientModuleNames", []); }
    get externalModuleIndicator(): any { return this.__tnbFull()?.externalModuleIndicator; }
    get parseDiagnostics(): any { return this.__tnbDelegateOr("parseDiagnostics", []); }
    get bindDiagnostics(): any { return this.__tnbDelegateOr("bindDiagnostics", []); }
    get statements(): any { return this.__tnbDelegateOr("statements", []); }
    get endOfFileToken(): any {
        return this.__tnbFull()?.endOfFileToken ?? (this.__tnbEndOfFileToken ??= {
            kind: SyntaxKind.EndOfFileToken,
            pos: 0,
            end: 0,
            getStart: () => 0,
            getEnd: () => 0,
            getFullStart: () => 0,
        });
    }
    get lineMap(): readonly number[] { return this.__tnbLineStartsOf(); }
    getLineStarts(): readonly number[] { return this.__tnbLineStartsOf(); }
    getLineAndCharacterOfPosition(position: number): any {
        return ts.computeLineAndCharacterOfPosition(this.__tnbLineStartsOf(), position);
    }
    // Stock SourceFileLike contract (scanner.getPositionOfLineAndCharacter):
    // allowEdits=true clamps out-of-range coords — declaration-map decoding
    // (documentPositionMapper) relies on it for stale map coordinates.
    getPositionOfLineAndCharacter(line: number, character: number, allowEdits?: true): number {
        return ts.computePositionOfLineAndCharacter(this.__tnbLineStartsOf(), line, character, this.__tnbTextOf(), allowEdits);
    }
    forEachChild(...args: any[]): any {
        const sf = this.__tnbFull();
        return sf?.forEachChild ? sf.forEachChild(...args) : undefined;
    }
    getChildren(): any { return this.__tnbFull()?.getChildren?.() ?? []; }
    // NavigateTo walks every project file's declarations (stock binds and
    // caches this map on the SourceFile). Delegate like the AST getters;
    // an inert empty Map keeps a stale-generation read from crashing the
    // whole-project enumeration.
    getNamedDeclarations(): any { return this.__tnbFull()?.getNamedDeclarations?.() ?? new Map(); }
    // Stock's getNameTable caches the map ON the SourceFile object
    // (services.ts initializeNameTable) — on a process-global shared stub
    // that pins a stale pre-edit table forever. Route the cache to the
    // per-generation full SF so it is rebuilt after edits and dies with
    // the SF; the per-stub slot only covers the inert stale-generation
    // race, where getNameTable must read back what its assignment stored.
    get nameTable(): any {
        const sf = this.__tnbFull();
        return sf ? sf.nameTable : (this.__tnbNameTable ??= new Map());
    }
    set nameTable(value: any) {
        const sf = this.__tnbFull();
        if (sf) sf.nameTable = value;
        else this.__tnbNameTable = value;
    }
}

// Canonical string dedup for per-generation RPC name lists: every generation
// re-fetches the same path strings; interning keeps one string per path
// instead of one per (path × generation) (issue #11).
const _internedNameStrings = new Map<string, string>();
function internNameString(s: string): string {
    const c = _internedNameStrings.get(s);
    if (c !== undefined) return c;
    _internedNameStrings.set(s, s);
    return s;
}

// ── Per-config content epoch (issue #11 perf) ──────────────────────────
// Whole-program answers (builder file graph, source-file names) are pure
// functions of the Go program, but the vendored Project wrapper is new on
// every updateSnapshot, so proj-keyed memos refetch for every one of ~1000
// watch-lint generations (~9.5s + ~1.2s on the 1000-file corpus). Go remains
// the change authority: an epoch advances only when updateSnapshot reports
// the project changed (changed/added/deleted files), when its compiler
// options fingerprint moves (tsconfig edits that reparse nothing, e.g.
// module-kind flips that alter impliedNodeFormat without file diffs), or on
// first open. Same epoch ⇒ same program ⇒ same answer.
const _projectEpochByConfig = new Map<string, { epoch: number; optionsJson: string | undefined }>();
let _projectEpochSeq = 0;
function noteProjectEpochs(snapshot: TsgoSync.Snapshot): void {
    // No change report (no live base): every project may have changed. A
    // dirty project (a change reached it, its program is not rebuilt until a
    // request opens it) is not in the report either, and has changed.
    const changedProjects = snapshot.changes ? snapshot.changes.changedProjects ?? {} : undefined;
    for (const project of snapshot.getProjects()) {
        const cfg = project.configFileName;
        if (typeof cfg !== "string") continue;
        // Go reports the canonical (case-folded) project id; callers look the
        // epoch up by host-cased configFilePath. Key both sides by the shared
        // canonical rule or every lookup misses on case-insensitive hosts
        // (Windows drive letters always mismatch), silently disabling the
        // epoch memos.
        const key = canonicalSourceFilePath(cfg);
        const optionsJson = JSON.stringify(project.parsedCommandLine?.options);
        const prev = _projectEpochByConfig.get(key);
        if (!prev || prev.optionsJson !== optionsJson || !changedProjects || project.dirty || project.id in changedProjects) {
            _projectEpochByConfig.set(key, { epoch: ++_projectEpochSeq, optionsJson });
            _stubVersionInputsSeq++;
        }
    }
    for (const removed of snapshot.changes?.removedProjects ?? []) {
        if (_projectEpochByConfig.delete(canonicalSourceFilePath(removed))) _stubVersionInputsSeq++;
    }
}
/** Current content epoch for a config, or undefined when unknown (never opened via updateSnapshot). */
function projectEpoch(configFilePath: string): number | undefined {
    return _projectEpochByConfig.get(canonicalSourceFilePath(configFilePath))?.epoch;
}

// ── Effective-options wire serialization ─────────────────────────────
// updateSnapshot carries the host's effective compiler options (stock's merged
// CLI + tsconfig + extends parse) to Go, where they replace the disk-parsed
// options: CLI-only flags (--strict over a "strict": false tsconfig,
// --emitDeclarationOnly, …) never appear in the on-disk tsconfig, so the disk
// parse alone diverges from the client's program. One options source — every
// openProject entry sends them; forgetting to bridge a flag is impossible by
// construction.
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
 * and defaults at use time exactly like its own tsconfig parse. Path options
 * (outDir/rootDir/pathsBasePath/…) are already absolute in stock's parse —
 * the same form Go's own config parse produces. */
function toWireCompilerOptions(options: any): Record<string, any> {
    const out: Record<string, any> = {};
    for (const key of Object.keys(options)) {
        // configFile is a SourceFile (circular); tscBuild is the fork's marker.
        if (key === "configFile" || key === "tscBuild") continue;
        const value = options[key];
        if (value === undefined) continue;
        const remap = _wireOptionEnumRemap[key];
        out[key] = remap !== undefined ? (remap[value] ?? value) : value;
    }
    return out;
}

/** openProject wire entry: file name + effective options (see above).
 * tsgo's project service always asks for project-reference source redirects;
 * stock grants them only to a host that opts in (tsserver's Project), so tsc,
 * createProgram and a plain language-service host read the referenced
 * project's emitted declarations. An explicit
 * disableSourceOfProjectReferenceRedirect crosses as-is either way. */
function openProjectParam(configFilePath: string, options: any, useSourceOfProjectReferenceRedirect: boolean): { fileName: string; compilerOptions: Record<string, any> } {
    const compilerOptions = toWireCompilerOptions(options);
    if (!useSourceOfProjectReferenceRedirect) compilerOptions.disableSourceOfProjectReferenceRedirect = true;
    return { fileName: configFilePath, compilerOptions };
}

/** Per-generation getCompilerOptionsForFile memo, keyed by the live vendored project wrapper — see optionsForFile (no-project-references fast path). */
const _optionsForFileMemo = new WeakMap<any, any>();

/** The state-bearing half of every updateSnapshot: what Go holds for a config
 * once a send lands. Every field is idempotent on the Go side (options
 * replace, open refs are a set, extras/additional roots are sticky), so
 * re-sending an identical steady half changes nothing. */
type SteadySyncParams = {
    openProject: { fileName: string; compilerOptions: Record<string, any> };
    openFiles?: string[];
    extraFileExtensions?: any[];
    additionalFiles?: string[];
};
/** The one-shot half: consumed by the send that carries it. */
/** updateSnapshot fileChanges: the disk files Go must re-read or forget. */
type DiskFileChanges = { changed?: string[]; created?: string[]; deleted?: string[] };
type SyncDelta = {
    openFilesWithContent?: any[];
    fileChanges?: DiskFileChanges;
    closeFiles?: string[];
    closeProjects?: string[];
    prefetchDiagnostics?: boolean;
};

function steadySyncParams(configFilePath: string, options: any, useSourceOfProjectReferenceRedirect: boolean, openFiles: string[]): SteadySyncParams {
    const additionalFiles = _lastAdditionalFilesByConfig.get(configFilePath);
    return {
        openProject: openProjectParam(configFilePath, options, useSourceOfProjectReferenceRedirect),
        ...(openFiles.length > 0 ? { openFiles } : {}),
        ...(_lastExtraFileExtensions?.length ? { extraFileExtensions: _lastExtraFileExtensions } : {}),
        ...(additionalFiles?.length ? { additionalFiles } : {}),
    };
}

/** Last landed steady params + the project they yielded, per config, and the
 * config's content epoch at that send (see syncSnapshot's skip). */
const _lastSyncByConfig = new Map<string, { steady: SteadySyncParams; project: TsgoSync.Project; epoch: number | undefined }>();

function sameSteadySyncParams(a: SteadySyncParams, b: SteadySyncParams): boolean {
    const names = (x: readonly string[] | undefined, y: readonly string[] | undefined): boolean =>
        x === y || (!!x && !!y && x.length === y.length && x.every((v, i) => v === y[i]));
    return a.openProject.fileName === b.openProject.fileName
        && JSON.stringify(a.openProject.compilerOptions) === JSON.stringify(b.openProject.compilerOptions)
        && names(a.openFiles, b.openFiles)
        && names(a.additionalFiles, b.additionalFiles)
        && JSON.stringify(a.extraFileExtensions) === JSON.stringify(b.extraFileExtensions);
}

/** Open client tabs mirrored to the per-process tsgo session. tsgo OpenFiles
 * is additive-only (ref-counted, session.go): a tab closed in the editor
 * stays API-open — an extra program root with its overlay content — until
 * released via closeFiles, so its exports keep surfacing in auto-import
 * completions (volar ghost "Foo" after the tab closed). */
const _sessionSentOpenTabs = new Set<string>();

/** Per-program fallback list: old generations keep their own names — their snapshots are disposed. */
const _namesByProj = new WeakMap<object, { epoch: number | undefined; proj: TsgoSync.Project; names: string[]; nameSet: Set<string>; canonicalToHost: Map<string, string>; sortedNames: string[] }>();

/** Program file names for a config's current project — memoized per content epoch (see noteProjectEpochs). */
function tsgoSourceFileNames(configFilePath: string, proj: TsgoSync.Project): { epoch: number | undefined; proj: TsgoSync.Project; names: string[]; nameSet: Set<string>; canonicalToHost: Map<string, string>; sortedNames: string[] } {
    const epoch = projectEpoch(configFilePath);
    const ent = _namesByConfig.get(configFilePath);
    // Hit on the program's own live entry or on same-epoch content.
    if (ent && (ent.proj === proj || (epoch !== undefined && ent.epoch === epoch))) return ent;
    // Not served by the live entry: an old generation's program must keep
    // its own list — refetching through its disposed snapshot throws
    // "snapshot N not found" (volar #6110).
    const own = _namesByProj.get(proj);
    if (own) return own;
    // Decode-boundary normalization (wireFileNameToHost) at fetch: names,
    // nameSet and sortedNames all carry host form, so consumers below (shape
    // compares, membership probes, getSourceFileNames) never re-normalize.
    const names: string[] = (proj.program.getSourceFileNames?.() ?? []).map((n: string) => internNameString(wireFileNameToHost(n)));
    const nameSet = new Set<string>();
    const canonicalToHost = new Map<string, string>();
    for (const n of names) {
        // Callers query with host-cased fileNames OR canonical
        // lowercase Paths (NodeHandle.path, builder byPath walks) —
        // index both forms so member files never false-negative.
        nameSet.add(n);
        const canon = canonicalSourceFilePath(n);
        nameSet.add(canon);
        // Folded-path → host-cased recovery (Go's wire Paths arrive folded
        // on case-insensitive file systems).
        if (!canonicalToHost.has(canon)) canonicalToHost.set(canon, n);
    }
    const fresh = { epoch, proj, names, nameSet, canonicalToHost, sortedNames: [...names].sort() };
    _namesByProj.set(proj, fresh);
    // The live entry tracks the config's CURRENT project; a stale program's
    // fetch only fills its own WeakMap slot.
    if (!ent || proj === (_projectCache.get(configFilePath) ?? proj)) {
        _namesByConfig.set(configFilePath, fresh);
    }
    return fresh;
}

// ── Per-config program-info payloads ──
// Stock-shaped Program state whose data lives in Go: missing file paths,
// include reasons, module/type-reference resolution caches, automatic type
// directive resolutions, classifiable names, the node:-prefix style flag.
// Same memo discipline as tsgoSourceFileNames (config+epoch live entry,
// per-proj WeakMap slot for stale generations), but lazily filled per field —
// these are cold APIs (watch bookkeeping, --explainFiles, v1 classification,
// eslint-style resolution probes), so nothing is fetched at program creation
// and one field's RPC never pays for another's.
type TnbProgramInfo = {
    epoch: number | undefined;
    proj: TsgoSync.Project;
    /** Stock shape: Map<toPath(missingFileName), missingFileName>. */
    missingFilePaths?: Map<string, string>;
    /** Wrapper because the fetched value itself can be undefined (tristate). */
    usesUriStyle?: { value: boolean | undefined };
    includeReasons?: { map: any; referencingFiles: Set<string> };
    resolutions?: {
        modules: Map<string, any>;
        typeRefs: Map<string, any>;
        automaticTypeDirectiveNames: string[];
        automaticTypeDirectiveResolutions: any;
    };
    classifiableNames?: Set<string>;
};
const _programInfoByConfig = new Map<string, TnbProgramInfo>();
const _programInfoByProj = new WeakMap<object, TnbProgramInfo>();

function tnbProgramInfo(configFilePath: string, proj: TsgoSync.Project): TnbProgramInfo {
    const epoch = projectEpoch(configFilePath);
    const ent = _programInfoByConfig.get(configFilePath);
    // Hit on the program's own live entry or on same-epoch content.
    if (ent && (ent.proj === proj || (epoch !== undefined && ent.epoch === epoch))) return ent;
    const own = _programInfoByProj.get(proj);
    if (own) return own;
    const fresh: TnbProgramInfo = { epoch, proj };
    _programInfoByProj.set(proj, fresh);
    if (!ent || proj === (_projectCache.get(configFilePath) ?? proj)) {
        _programInfoByConfig.set(configFilePath, fresh);
    }
    return fresh;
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
        const tty = !!(process.stderr as any).isTTY;
        const c = tty ? "\u001b[2m" : "";
        const off = tty ? "\u001b[0m" : "";
        const text = "\u258e TNB ACTIVE \u2014 \`typescript\` is the tsgo-backed fork";
        process.stderr.write(`${c}${text}${off}\n`);
    }
    // initialize answers the session's case rule (tspath.CaseSensitivity:
    // 1 = sensitive), the one tsgo keys fileInfos with.
    const useCaseSensitive = init.caseSensitivity === 1;
    _tsgoUseCaseSensitive = useCaseSensitive;
    _tsgoVersion = typeof init.version === "string" && init.version ? init.version : undefined;
    // The client's own API over the bridge client: snapshots, projects and
    // their registries, and the source-file cache that shares a decoded file
    // across snapshots by its exact AST (descriptor), are upstream's.
    _api = new _sync.API<true>({ client: _client });
    proc.client = _client;
    proc.api = _api;
    proc.useCaseSensitive = _tsgoUseCaseSensitive;
    proc.version = _tsgoVersion;
}

// One-shot banner, printed the first time the tsgo bridge is engaged, so users
// can always tell their tooling is running on the fork. No banner means stock
// `typescript` is in use (the override didn't take effect).
let _tnbDebugAnnounced = false;
// Overlay content collected by createTsgoProgram from the host (before
// ensureProject runs). In thin-createProgram mode, program.getSourceFiles()
// is empty, so ensureProject reads from this instead.
let _pendingOverlays: any[] | undefined;
let _pendingExtraFileExtensions: any[] | undefined;
let _pendingReferencedProjects: string[] | undefined;
/** Last extraFileExtensions sent to tsgo — reused when syncing late host overlays. */
let _lastExtraFileExtensions: any[] | undefined;
/**
 * Host-computed extra roots (LS getScriptFileNames shims — svelte2tsx globals,
 * glint readDirectory extras) the tsconfig expansion may miss, persisted per
 * config for the project's open lifetime. ensureProject consumes
 * programCtx.pendingAdditionalFiles on first build; every later updateSnapshot
 * (dedupe-miss re-ensure, overlay-sync hook) rebuilds the program's root set
 * from its payload alone, so without persistence those roots are dropped from
 * the rebuilt program — the svelteHTML-unresolved false positive (#5847).
 */
const _lastAdditionalFilesByConfig = new Map<string, string[]>();
/** Host context for incremental overlay sync (Volar virtual TS after createProgram). */
let _overlayHostCtx: { host: any; options: any; configFilePath: string } | undefined;
let _languageServiceHost: any | undefined;

/** @internal */
export function tnbSetLanguageServiceHost(host: any): void {
    _languageServiceHost = host;
}

/** Host script content for tsgo overlay — LS host SSOT, compilerHost fallback at createProgram. */
function getHostScriptContentForOverlay(fileName: string, options: any, compilerHost?: any) {
    return getHostScriptContent(hostForOverlaySync() ?? compilerHost, fileName, options);
}

function hostForOverlaySync(): any {
    return _languageServiceHost ?? _overlayHostCtx?.host;
}

/** Active checker query depth — skip updateSnapshot while > 0 (avoids LS reentrancy). */
let _checkerQueryDepth = 0;
/**
 * Bumped when overlay content refresh clears symbol caches. Parent memo on
 * Symbol.prototype must not survive a new snapshot generation (direction E).
 */
let _tnbParentMemoEpoch = 0;
/** Host text last pushed to tsgo per file — skip redundant updateSnapshot.
 * Process-global: it mirrors the shared tsgo session's overlay state. */
const _syncedOverlayContentByFile: Map<string, string> = tnbBridgeProcessState().syncedOverlayContentByFile ??= new Map();
/** Delta-push count per file the bridge has applied (0 after a full-content
 * push) — mirrored to the Go session's overlayVersions as baseVersion. */
const _syncedOverlayVersionByFile: Map<string, number> = tnbBridgeProcessState().syncedOverlayVersionByFile ??= new Map();
/** Host edit deltas captured from ScriptInfo.editContent since the last
 * overlay push, keyed by host fileName (resolved at capture time). */
const _pendingOverlayEditsByFile: Map<string, { start: number; deleteLength: number; insertText: string }[]> = tnbBridgeProcessState().pendingOverlayEditsByFile ??= new Map();

/**
 * Files with an external-change signal since the last overlay collect (issue
 * #49). Every signal source — a moved disk stamp (direct createProgram, see
 * _diskStampByFile), a host read diverging from disk at materialization,
 * tsserver ScriptInfo reloadForOpen/reloadWithFileText/editContent,
 * ProjectService.onSourceFileChanged, a watch program's per-file
 * onSourceFileChange (issue #87: typescript-estree fires it for the linted
 * in-memory buffer) — feeds this set and nothing else;
 * drainExternalFileChanges is the single choke that decides the transport:
 * host text diverging from disk rides the normal overlay push, host text
 * equal to CURRENT disk becomes updateSnapshot fileChanges.changed (Go's
 * SnapshotFS froze the FIRST disk read, so "same as disk" is not "same as Go
 * saw" — the changed entry drops the frozen entry and Go re-reads), and a
 * file gone from disk becomes fileChanges.deleted.
 * Process-global: it mirrors the shared tsgo session's disk view.
 */
const _pendingExternalChangePaths: Set<string> = tnbBridgeProcessState().pendingExternalChangePaths ??= new Set();

/**
 * Record one external-change signal for the next overlay collect. Normalized
 * at capture so the key matches the collect's resolvedFn (signal sources all
 * fire with absolute paths — host cwd is irrelevant).
 */
export function tnbNoteExternalFileChange(fileName: string): void {
    _pendingExternalChangePaths.add(resolveHostFileName(fileName));
}

/**
 * Paths a watch event reported under a directory Go's program build found
 * missing, for the next updateSnapshot's fileChanges.created. Go's
 * markFilesChanged dirties a project for a created path under one of its
 * missing directories, but for a changed one only when the build probed that
 * very path — and a resolver that found `node_modules` missing never probed
 * the package files `npm install` then writes there.
 * Process-global: it mirrors the shared tsgo session's disk view.
 */
const _pendingCreatedPaths: Set<string> = tnbBridgeProcessState().pendingCreatedPaths ??= new Set();

/**
 * Drain the external-change signals. Both updateSnapshot sites call it: the
 * createTsgoProgram collect, and pushHostOverlayToTsgo for a reused thin
 * program — tsserver's steady state (issue #74: __tnbIsProgramUptoDate keeps
 * the program across updateOpen/reload, so the collect never reruns and a
 * host==disk rewrite would otherwise never reach Go). The disk half of the
 * rule is diskFileChanges.
 */
function drainExternalFileChanges(): { drained: Set<string> | undefined; fileChanges: DiskFileChanges | undefined; } | undefined {
    if (_pendingExternalChangePaths.size === 0 && _pendingCreatedPaths.size === 0) return undefined;
    const created = _pendingCreatedPaths.size > 0 ? [..._pendingCreatedPaths] : undefined;
    _pendingCreatedPaths.clear();
    const drained = new Set(_pendingExternalChangePaths);
    _pendingExternalChangePaths.clear();
    for (const f of drained) {
        // An externally-rewritten stable-path file (node_modules/lib .d.ts)
        // must not keep serving the process-global bound AST: a
        // constant-version host (typescript-estree getScriptVersion "1")
        // matches the stable version check forever, so evict the entry and
        // the next materialization re-reads host/disk like Go does.
        if (isStableHostSfPath(f)) _hostSfStableGlobal.delete(f);
    }
    const fileChanges = diskFileChanges(drained);
    return {
        drained: drained.size > 0 ? drained : undefined,
        fileChanges: created ? { ...fileChanges, created } : fileChanges,
    };
}

/**
 * The wire form of external-change signals on disk files: `changed` for a file
 * still on disk, `deleted` for one gone — Go's SnapshotFS keeps serving its
 * frozen read of a deleted file until told, so the importer resolves it and
 * the deletion stays invisible (stock re-reads and reports TS2307). Files with
 * a synced overlay are excluded: the overlay supersedes disk in Go's reads,
 * and whether the host still serves the file is planOverlayPush's call.
 */
function diskFileChanges(files: Iterable<string>): DiskFileChanges | undefined {
    let changed: string[] | undefined;
    let deleted: string[] | undefined;
    for (const f of files) {
        if (_syncedOverlayContentByFile.has(f)) continue;
        if (nodeFs().existsSync(f)) (changed ??= []).push(f);
        else (deleted ??= []).push(f);
    }
    if (!changed && !deleted) return undefined;
    return { ...(changed ? { changed } : {}), ...(deleted ? { deleted } : {}) };
}

/**
 * Disk stamp per file Go serves from disk, as of the last time Go's view of it
 * was (re)established. A direct createProgram (CompilerHost, watch host) may
 * get no change signal a program could consume — stock simply re-reads disk
 * there — so every such program creation re-stamps its files, and a moved
 * stamp (a deleted file's included) is an external-change signal like any
 * other: it enters _pendingExternalChangePaths, so the drain still decides
 * overlay vs fileChanges (a host serving unsaved text over a rewritten file
 * must win over disk); files first listed by Go take the same rule in
 * ensureProject's late pass. A language service's programs are not stamped:
 * Go must see what the host's snapshots serve, which moves with the host's own version
 * events (tnbNoteExternalFileChange), not with disk.
 * Process-global: it mirrors the shared session's SnapshotFS.
 */
const _diskStampByFile: Map<string, string> = tnbBridgeProcessState().diskStampByFile ??= new Map();
/** A first stamp this close to Go's read can't be ordered against it (coarse
 * mtime clocks), so it is recorded as unordered and re-sent next creation. */
const DISK_STAMP_UNORDERED_MS = 2000;
const UNORDERED_DISK_STAMP = "?";

/** One program creation's stamping: files are stamped at most once, against
 * the time Go's reads for this creation can start. */
interface DiskStampPass {
    goReadStartMs: number;
    stamped: Set<string>;
}

function diskStamp(st: import("fs").Stats): string {
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
}

/**
 * Whether Go's program for `configFilePath` holds `text` for a file. A watch
 * program asks this for a file its host signalled changed: stock compares the
 * host text's hash with the program's version, which for the thin program is
 * Go's content hash, so a signal carrying the program's own text would
 * otherwise rebuild the program — typescript-estree fires one for every file
 * it first lints, an editor's no-op save or a `touch` fires one with only the
 * mtime moved. Answered without Go while the bridge knows Go's text: the
 * synced overlay when one rides the file, otherwise disk while the file's
 * ordered stamp has not moved since Go read it (the disk-stamp tradeoff).
 * Past that — a moved or unordered stamp — Go's own copy of this one file
 * decides.
 */
export function tnbSessionHoldsText(configFilePath: string, fileName: string, text: string): boolean {
    const f = resolveHostFileName(fileName);
    const overlay = _syncedOverlayContentByFile.get(f);
    if (overlay !== undefined) return overlay === text;
    const stamp = _diskStampByFile.get(f);
    if (stamp !== undefined && stamp !== UNORDERED_DISK_STAMP) {
        const st = nodeFs().statSync(f, { throwIfNoEntry: false });
        if (st && diskStamp(st) === stamp) return readDiskText(f) === text;
    }
    return _projectCache.get(configFilePath)?.program.getSourceFile(toTsgoFileName(f))?.text === text;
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
    /** A lookup event went to Go: the host's program is out of date. */
    onLookupChange(fileOrDirectory: string, fileOrDirectoryPath: Path): void;
}

/** A host's lookup watch (createTnbLookupWatch). @internal */
export interface TnbLookupWatch {
    /** Re-read the config's lookup locations from its current Go program and move the watchers to them. */
    update(configFilePath: string): void;
    close(): void;
}

/**
 * Directory watchers on the lookups of Go's build of a program that failed —
 * a looked-up path not on disk, a directory the build found missing. Stock's
 * resolution cache watches each resolution's failed lookups; resolution runs
 * in Go, so a thin program gives its host none, and a missing import created
 * later, or a package installed during watch, never reached Go (TS2307
 * stayed). The directories are chosen by stock's own rule
 * (getDirectoryToWatchFailedLookupLocation; a symlinked package watched where
 * it is linked, as setDirectoryWatcher does), config wildcard directories
 * included as in stock: a package written into a node_modules the wildcard
 * watch covers lands before that watch has a watcher in the new directory. A
 * looked-up path that exists (a package.json read, a symlinked file's other
 * name) gets no watcher of its own, as a failed lookup would, but an event on
 * it reaches Go like any lookup. An event goes to Go only for a path that
 * dirties the project there (markFilesChanged: a looked-up path is `changed`,
 * one under a missing directory `created`), so other files written in a
 * watched directory cost nothing.
 *
 * @internal
 */
export function createTnbLookupWatch(host: TnbLookupWatchHost): TnbLookupWatch {
    const rootDir = ts.getRootDirectoryOfResolutionCache(host.rootDirForResolution, host.getCurrentDirectory);
    const rootPath = host.toPath(rootDir);
    const rootPathComponents = ts.getPathComponents(rootPath);
    const isRootWatchable = ts.canWatchDirectoryOrFile(rootPathComponents);
    const watchers = new Map<string, ts.FileWatcher>();
    let files = new Set<Path>();
    let missingDirectories = new Set<Path>();
    // What the watchers were last computed from. Go's answer is a function of
    // its project's snapshot, and a typing edit usually leaves it as it was
    // (Go clones the program and keeps what the build looked up): Go answers
    // the key of the locations, and an answer under the key the watchers were
    // computed from carries nothing and leaves them as they are — computing
    // them costs a stat per looked-up file (~35 ms per update on 1,700
    // lookups), sending them ~2 ms.
    let readProject: TsgoSync.Project | undefined;
    let readKey: string | undefined;
    const isUnderMissingDirectory = (path: Path): boolean => {
        for (let p = path; ; p = ts.getDirectoryPath(p)) {
            if (missingDirectories.has(p)) return true;
            if (ts.getDirectoryPath(p) === p) return false;
        }
    };
    const onEvent = (fileOrDirectory: string) => {
        const path = host.toPath(fileOrDirectory);
        if (files.has(path)) tnbNoteExternalFileChange(fileOrDirectory);
        else if (isUnderMissingDirectory(path)) _pendingCreatedPaths.add(resolveHostFileName(fileOrDirectory));
        else return;
        host.onLookupChange(fileOrDirectory, path);
    };
    return {
        update(configFilePath) {
            const project = _projectCache.get(configFilePath)!;
            if (project === readProject) return;
            readProject = project;
            const locations = project.program.getLookupLocations(readKey);
            if (!locations) return;
            readKey = locations.key;
            // Go answers the names the build looked up (not its folded paths):
            // stock's rule names the watched directory from the name.
            const names: string[] = [...locations.files, ...locations.missingDirectories].map((n: string) => wireFileNameToHost(n));
            const paths = names.map(n => host.toPath(n));
            files = new Set(paths.slice(0, locations.files.length));
            missingDirectories = new Set(paths.slice(locations.files.length));
            const wanted = new Map<string, { dir: string; nonRecursive: boolean | undefined; }>();
            const symlinked = new Map<Path, boolean>();
            for (let i = 0; i < names.length; i++) {
                if (files.has(paths[i]) && nodeFs().existsSync(names[i])) continue;
                const toWatch = ts.getDirectoryToWatchFailedLookupLocation(names[i], paths[i], rootDir, rootPath, rootPathComponents, isRootWatchable, host.getCurrentDirectory, host.preferNonRecursiveWatch);
                if (!toWatch) continue;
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
                wanted.set(nonRecursive ? dirPath : dirPath + "/**", { dir, nonRecursive });
            }
            watchers.forEach((watcher, key) => {
                if (wanted.has(key)) return;
                watcher.close();
                watchers.delete(key);
            });
            wanted.forEach(({ dir, nonRecursive }, key) => {
                if (!watchers.has(key)) watchers.set(key, host.watchDirectoryOfFailedLookupLocation(dir, onEvent, nonRecursive ? ts.WatchDirectoryFlags.None : ts.WatchDirectoryFlags.Recursive));
            });
        },
        close() {
            watchers.forEach(watcher => watcher.close());
            watchers.clear();
        },
    };
}

function restampDiskFiles(fileNames: Iterable<string>, pass: DiskStampPass): string[] {
    const fs = require("fs") as typeof import("fs");
    const changed: string[] = [];
    for (const f of fileNames) {
        if (pass.stamped.has(f)) continue;
        pass.stamped.add(f);
        if (isBundledLibPath(f) || _syncedOverlayContentByFile.has(f)) continue;
        const st = fs.statSync(f, { throwIfNoEntry: false });
        if (!st) {
            // A stamped file gone from disk moved too: Go still serves the
            // read it froze.
            if (_diskStampByFile.delete(f)) changed.push(f);
            continue;
        }
        const stamp = diskStamp(st);
        const prev = _diskStampByFile.get(f);
        if (prev === undefined) {
            _diskStampByFile.set(f, st.mtimeMs < pass.goReadStartMs - DISK_STAMP_UNORDERED_MS ? stamp : UNORDERED_DISK_STAMP);
            continue;
        }
        if (prev === stamp) continue;
        _diskStampByFile.set(f, stamp);
        changed.push(f);
    }
    return changed;
}

/**
 * Record one host edit delta (stock tsserver `change` → ScriptInfo.editContent)
 * for the next overlay sync. The wire then carries `{edits, baseVersion}`
 * instead of full content for synced plain-TS files; .vue-class virtual files
 * keep the full-content path (their TS is regenerated, not edited through).
 */
export function tnbNoteHostEdit(fileName: string, start: number, end: number, newText: string): void {
	// Normalize at capture so the key matches the send side's resolvedFn
	// (editContent's fileName is always absolute — host cwd is irrelevant).
	const key = resolveHostFileName(fileName);
	const pending = _pendingOverlayEditsByFile.get(key);
	const edit = { start, deleteLength: end - start, insertText: newText };
	if (pending) pending.push(edit);
	else _pendingOverlayEditsByFile.set(key, [edit]);
}

/** Splice recorded edit deltas into a base text (UTF-16 code units — JS strings' native domain). */
function applyOverlayEdits(base: string, edits: readonly { start: number; deleteLength: number; insertText: string }[]): string {
	let text = base;
	for (const e of edits) {
		text = text.slice(0, e.start) + e.insertText + text.slice(e.start + e.deleteLength);
	}
	return text;
}

/** Commit the overlay mirror after a successful updateSnapshot send: full
 * pushes reset the file's version to 0, delta pushes splice + bump. */
function commitSyncedOverlay(f: { fileName: string; content: string; edits?: { start: number; deleteLength: number; insertText: string }[] }): void {
	if (f.edits?.length) {
		const base = _syncedOverlayContentByFile.get(f.fileName) ?? "";
		_syncedOverlayContentByFile.set(f.fileName, applyOverlayEdits(base, f.edits));
		_syncedOverlayVersionByFile.set(f.fileName, (_syncedOverlayVersionByFile.get(f.fileName) ?? 0) + 1);
	}
	else {
		_syncedOverlayContentByFile.set(f.fileName, f.content);
		_syncedOverlayVersionByFile.set(f.fileName, 0);
	}
}

/** Drop all overlay bookkeeping for a file (mirror, version, pending edits). */
function forgetSyncedOverlay(fileName: string): void {
	_syncedOverlayContentByFile.delete(fileName);
	_syncedOverlayVersionByFile.delete(fileName);
	_pendingOverlayEditsByFile.delete(fileName);
}

/** The per-file overlay rule every sync site shares. Takes the host's answer
 * for the file (undefined = the host serves nothing) and returns the wire
 * entry (undefined = Go already holds the host text), whether host text
 * diverges from disk (or disk lacks the file), and whether Go must close the
 * file's overlay.
 * - Gone from the host after a prior overlay (a deleted .vue under watch):
 *   close it, and the mirror forgets the file. The overlay opened the file
 *   API-side, and an open file stays a program root with that text however
 *   the host's root set churns — the importer kept resolving it, where
 *   stock's program, built from host.getSourceFile, reports TS2307.
 * - Diverging: nothing when the mirror already equals the host text; an
 *   `{edits, baseVersion}` delta when splicing the recorded host edits into
 *   the synced base reproduces it (plain TS only — .vue-class virtual TS is
 *   regenerated per host change, never edit-shaped); full content otherwise.
 * - Back at disk after a prior overlay: re-push the text once so Go stops
 *   checking the stale overlay, and the mirror forgets the file. Host text
 *   equal to CURRENT disk is not necessarily what Go saw — SnapshotFS froze
 *   the first disk read; that case rides fileChanges.changed via the #49
 *   pending set, not this rule.
 * Consumes the file's pending edits either way. */
function planOverlayPush(fileName: string, host: { text: string; scriptKind: number } | undefined): { entry: any | undefined; diverges: boolean; close: boolean } {
	const synced = _syncedOverlayContentByFile.get(fileName);
	if (!host) {
		if (synced === undefined) return { entry: undefined, diverges: false, close: false };
		forgetSyncedOverlay(fileName);
		return { entry: undefined, diverges: false, close: true };
	}
	const { text: hostText, scriptKind } = host;
	if (!shouldSendHostOverlay(fileName, hostText)) {
		if (synced === undefined) return { entry: undefined, diverges: false, close: false };
		forgetSyncedOverlay(fileName);
		return { entry: synced === hostText ? undefined : { fileName, content: hostText, scriptKind }, diverges: false, close: false };
	}
	const pendingEdits = _pendingOverlayEditsByFile.get(fileName);
	_pendingOverlayEditsByFile.delete(fileName);
	if (synced === hostText) return { entry: undefined, diverges: true, close: false };
	if (synced !== undefined && pendingEdits?.length && !isExtraExtensionFileName(fileName)
		&& applyOverlayEdits(synced, pendingEdits) === hostText) {
		return { entry: { fileName, content: "", scriptKind, edits: pendingEdits, baseVersion: _syncedOverlayVersionByFile.get(fileName) ?? 0 }, diverges: true, close: false };
	}
	return { entry: { fileName, content: hostText, scriptKind }, diverges: true, close: false };
}

/** overlay.sync trace line for a send batch (witness + perf A/B read this). */
function traceOverlaySync(openFilesWithContent: readonly any[]): void {
	if (openFilesWithContent.length === 0) return;
	const deltaFiles = openFilesWithContent.filter(f => f.edits?.length);
	const edits = deltaFiles.reduce((n, f) => n + f.edits.length, 0);
	rpcTraceEvent("overlay.sync", `files=${openFilesWithContent.length} deltaFiles=${deltaFiles.length} edits=${edits} bytes=${JSON.stringify(openFilesWithContent).length} names=${openFilesWithContent.map(f => f.fileName.split("/").slice(-2).join("/") + (f.edits?.length ? "(d)" : "")).join(",")}`);
}

/**
 * The one updateSnapshot path. A send with an empty delta against the last
 * landed steady params is skipped and the recorded project reused: every
 * updateSnapshot REPLACES the Go snapshot and disposes the previous
 * generation's handle registry, so a no-op send strands the reused thin
 * program's cached handles ("symbol handle N not found in snapshot
 * registry", sim-nav #5986 class), and watch-lint reissues identical
 * params ~1000× (issue #11 perf). `snapshot` is undefined when skipped.
 * The skip also needs the config's content epoch unchanged since its last
 * send: the tsgo session and the overlay mirror are shared by every config,
 * so another config's send can carry a file this program holds (a shared
 * source's unsaved text) and leave this config's recorded project a
 * superseded generation that no later delta of its own would replace.
 * The overlay mirror commits here, right after Go accepted the content.
 */
function syncSnapshot(configFilePath: string, steady: SteadySyncParams, delta: SyncDelta): { project: TsgoSync.Project; snapshot: TsgoSync.Snapshot | undefined } {
	const content = delta.openFilesWithContent ?? [];
	const prev = _lastSyncByConfig.get(configFilePath);
	if (content.length === 0 && !delta.fileChanges && !delta.closeFiles?.length && !delta.closeProjects?.length
		&& !delta.prefetchDiagnostics && prev && prev.epoch === projectEpoch(configFilePath) && sameSteadySyncParams(prev.steady, steady)) {
		return { project: prev.project, snapshot: undefined };
	}
	traceOverlaySync(content);
	const snapshot = requestLanguageServerSnapshot({
		...steady,
		...(content.length > 0 ? { openFilesWithContent: content } : {}),
		...(delta.fileChanges ? { fileChanges: delta.fileChanges } : {}),
		...(delta.closeFiles?.length ? { closeFiles: delta.closeFiles } : {}),
		...(delta.closeProjects?.length ? { closeProjects: delta.closeProjects } : {}),
		...(delta.prefetchDiagnostics ? { prefetchDiagnostics: true } : {}),
	});
	for (const f of content) commitSyncedOverlay(f);
	trackBuildProjectSnapshot(configFilePath, snapshot, [...(steady.openFiles ?? []), ...content.map(f => f.fileName)]);
	// Every send opens this config, so a missing project is a broken
	// invariant, not a state to carry on from.
	const project = snapshot.getConfiguredProject(configFilePath);
	if (!project) throw new Error(`tsgoChecker: project not found for ${configFilePath}`);
	_lastSyncByConfig.set(configFilePath, { steady, project, epoch: projectEpoch(configFilePath) });
	return { project, snapshot };
}

// Overlay-path cache: only files missing on disk are fed to tsgo as overlays
// (typically Volar virtual documents).
const _overlayDiskExistsCache = new Map<string, boolean>();
// Set once by ensureBridgeSession() from bridge initialize() — the rule tsgo
// keys fileInfos with, which is the host's sys.useCaseSensitiveFileNames handed
// to the session at creation. ensureBridgeSession() runs at createTsgoProgram
// entry, before any SourceFile path is canonicalized.
let _tsgoUseCaseSensitive = true;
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
    try {
        ensureBridgeSession();
    } catch {
        return undefined;
    }
    return _tsgoVersion;
}
// Refs set by ensureProject so NodeHandle prototype hooks can route to the
// currently-active project (scope manager reads `declaration.getSourceFile()`
// on tsgo NodeHandles, which need the project to resolve). Process-global:
// the prototype hooks live on shared native-preview prototypes and may have
// been installed by the other bundle's copy of this module.
const _currentProjectRef: { project: TsgoSync.Project | undefined } = tnbBridgeProcessState().currentProjectRef ??= { project: undefined };

// Solution-build active-project tracker (see TnbBridgeProcessState.buildModeRef).
const _buildModeRef: { active?: TnbActiveBuildProject } = tnbBridgeProcessState().buildModeRef ??= {};

/**
 * Close the previously built project in the same updateSnapshot that opens the
 * next one (build mode only). tsc -b builds projects strictly sequentially and
 * never revisits a finished program, so its tsgo project, file refs, overlays,
 * and snapshots can be released as soon as the next project opens. Without
 * this, a 200+-project solution accumulates open projects/files in the shared
 * tsgo session and every subsequent updateSnapshot pays O(#opened so far) for
 * program re-validation, snapshot diffing, and response marshaling.
 *
 * Returns wire params ({ closeProjects, closeFiles }) to merge into the
 * opening updateSnapshot call, plus the stale snapshots to release once the
 * new snapshot has been created.
 */
function beginBuildProject(configFilePath: string): { closeParams: any; staleSnapshots: any[] | undefined } {
    const prev = _buildModeRef.active;
    if (prev && prev.configFilePath === configFilePath) {
        return { closeParams: undefined, staleSnapshots: undefined };
    }
    _buildModeRef.active = { configFilePath, openedFiles: new Set(), snapshots: [] };
    if (!prev) return { closeParams: undefined, staleSnapshots: undefined };
    _projectCache.delete(prev.configFilePath);
    _lastSyncByConfig.delete(prev.configFilePath);
    _lightSfByConfig.delete(prev.configFilePath);
    // The overlays are being closed in tsgo — forget the synced-content memo
    // so a later re-push of identical content is not skipped.
    for (const f of prev.openedFiles) forgetSyncedOverlay(f);
    return {
        closeParams: {
            closeProjects: [prev.configFilePath],
            ...(prev.openedFiles.size > 0 ? { closeFiles: [...prev.openedFiles] } : {}),
        },
        staleSnapshots: prev.snapshots,
    };
}

/** Track files/snapshots owned by the active build project (no-op outside build mode). */
function trackBuildProjectSnapshot(configFilePath: string, snapshot: TsgoSync.Snapshot, openedFiles: Iterable<string>): void {
    const active = _buildModeRef.active;
    if (!active || active.configFilePath !== configFilePath) return;
    for (const f of openedFiles) active.openedFiles.add(f);
    active.snapshots.push(snapshot);
}

/** Release snapshots that belonged to a closed build project. */
function releaseStaleBuildSnapshots(staleSnapshots: any[] | undefined): void {
    if (!staleSnapshots) return;
    for (const s of staleSnapshots) {
        try { s.dispose(); } catch { /* already released */ }
    }
}

/** Saved _currentProjectRef.project values during nested checker calls. */
const _activeProjectStack: any[] = [];

function pushActiveProject(p: any): void {
    _activeProjectStack.push(_currentProjectRef.project);
    _currentProjectRef.project = p;
}

function popActiveProject(): void {
    _currentProjectRef.project = _activeProjectStack.pop();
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
    getSymHitCount: 0,
    getSymRpcCount: 0,
    indexBuildMs: 0,
    indexBuildCount: 0,
    printed: false,
};
let _tsgoLoadStart = 0;
const _traceSymEnabled = process.env.TSGO_TRACE_SYM === "1";
const _traceSymFile = process.env.TSGO_TRACE_SYM_FILE;
function traceSym(message: string): void {
    if (!_traceSymEnabled) return;
    const line = `[TSGO_TRACE_SYM] ${message}\n`;
    try {
        if (_traceSymFile) {
            const fs = require("fs") as typeof import("fs");
            fs.appendFileSync(_traceSymFile, line, "utf8");
            return;
        }
        process.stderr.write(line);
    } catch {
        // ignore tracing IO errors
    }
}
const _traceThrowEnabled = process.env.TNB_TRACE_THROW === "1";
const _traceThrowFile = process.env.TNB_TRACE_THROW_FILE;
function traceThrow(kind: "TypeChecker" | "Program", method: string): void {
    if (!_traceThrowEnabled) return;
    try {
        const raw = new Error().stack ?? "";
        const frames = raw.split("\n").slice(2, 7).map(s => s.trim()).filter(Boolean);
        const line = JSON.stringify({ kind, method, stack: frames }) + "\n";
        if (_traceThrowFile) {
            const fs = require("fs") as typeof import("fs");
            fs.appendFileSync(_traceThrowFile, line, "utf8");
            return;
        }
        process.stderr.write(line);
    } catch {
        // ignore tracing IO errors
    }
}
function traceSymKind(kind: number | undefined): string {
    if (typeof kind !== "number") return "n/a";
    const kindTable = (ts as any)?.["SyntaxKind"];
    const name = kindTable?.[kind];
    return typeof name === "string" ? name : String(kind);
}
function traceSymNodeText(node: any, sf?: any): string {
    try {
        const raw = typeof node?.getText === "function"
            ? node.getText(sf)
            : node?.escapedText ?? node?.text ?? "";
        const text = String(raw).replace(/\s+/g, " ").trim();
        return text.length > 120 ? `${text.slice(0, 120)}...` : text;
    } catch {
        return "";
    }
}
function traceSymSymbol(sym: any): string {
    if (!sym) return "undefined";
    const name = symbolDisplayNameOf(sym) || String(sym?.escapedName ?? sym?.name ?? "");
    const flags = typeof sym?.flags === "number" ? String(sym.flags) : "n/a";
    const id = typeof sym?.id === "number" ? String(sym.id) : "n/a";
    return `${name || "(anonymous)"} flags=${flags} id=${id}`;
}
function ensureSymbolContextualDocCompat(sym: any): any {
    if (!sym || typeof sym !== "object") return sym;
    const hasContextualDoc = typeof sym.getContextualDocumentationComment === "function";
    const hasContextualTags = typeof sym.getContextualJsDocTags === "function";
    if (hasContextualDoc && hasContextualTags) return sym;
    try {
        if (!hasContextualDoc) {
            Object.defineProperty(sym, "getContextualDocumentationComment", {
                configurable: true,
                writable: true,
                value(this: any, context: any) {
                    try {
                        if (typeof this.getDocumentationComment === "function") {
                            const parts = this.getDocumentationComment(context);
                            if (Array.isArray(parts)) return parts;
                        }
                    } catch {
                        // fall through
                    }
                    return [];
                },
            });
        }
        if (!hasContextualTags) {
            Object.defineProperty(sym, "getContextualJsDocTags", {
                configurable: true,
                writable: true,
                value(this: any, context: any) {
                    try {
                        if (typeof this.getJsDocTags === "function") {
                            const tags = this.getJsDocTags(context);
                            if (Array.isArray(tags)) return tags;
                        }
                    } catch {
                        // fall through
                    }
                    return [];
                },
            });
        }
    } catch {
        // non-extensible symbol object; best-effort only
    }
    return sym;
}
function fileExistsOnDisk(fileName: string): boolean {
    let exists = _overlayDiskExistsCache.get(fileName);
    if (exists === undefined) {
        const fs = require("fs") as typeof import("fs");
        exists = fs.existsSync(fileName);
        _overlayDiskExistsCache.set(fileName, exists);
    }
    return exists;
}
/** Collect absolute paths for all open LS files — incl. client-only roots not in getScriptFileNames. */
function collectTsgoOpenFileNames(syncHost: any, extra?: Iterable<string>): string[] {
    const names = new Set<string>();
    const add = (fn: string) => {
        if (typeof fn === "string" && fn.length) names.add(resolveHostFileNameMemoized(fn, syncHost));
    };
    // Extra (query-requested) names go LAST: hoisting them first makes the
    // collected order depend on the query target, which alternates the
    // steady openFiles between sibling queries and re-fires an empty
    // updateSnapshot on every other request (see syncSnapshot).
    const scriptNames = syncHost?.getScriptFileNames?.();
    if (scriptNames) {
        for (const fn of scriptNames) add(fn);
    }
    const ps = syncHost?.projectService;
    if (ps?.openFiles?.forEach) {
        // tsserver Project — include open client tabs not listed in config roots.
        ps.openFiles.forEach((_root: string, path: string) => {
            const info = ps.getScriptInfoForPath(path);
            if (!info?.isScriptOpen()) return;
            const containing = info.containingProjects;
            const inProject = containing?.includes?.(syncHost);
            if (!inProject) {
                // Foreign tabs must not be adopted into this project's tsgo
                // roots. Never probe via project.getScriptSnapshot here — on a
                // tsserver Project it ATTACHES the info to the project
                // (getOrCreateScriptInfoAndAttachToProject), so multi-project
                // reference search then routes the file into sibling projects
                // whose program lacks it ("Could not find source file" throws).
                if (containing && containing.length > 0) return;
                // Unassigned tab (assignment may still be in flight during
                // first project load). A configured project only adopts tabs
                // living under its own config directory — a tab outside it
                // belongs to a sibling config that hasn't loaded yet, and
                // adopting it would route multi-project reference search into
                // a program that lacks the file ("Could not find source
                // file"). In-memory-only tabs (no disk file) under the config
                // dir are legitimate members (include:**/* would match them).
                if (syncHost.projectKind === 1 /* ProjectKind.Configured */) {
                    const cfg: string | undefined = syncHost.canonicalConfigFilePath
                        ?? syncHost.getProjectName?.();
                    const cfgDir = typeof cfg === "string" ? cfg.slice(0, cfg.lastIndexOf("/") + 1) : "";
                    if (!cfgDir) return;
                    const tabPath = String(path);
                    if (!tabPath.startsWith(cfgDir.toLowerCase()) && !info.fileName?.startsWith(cfgDir)) return;
                }
                if (!info.getSnapshot?.()) return;
            }
            add(info.fileName);
        });
    }
    if (extra) {
        for (const fn of extra) add(fn);
    }
    return [...names];
}

/** @internal Extend createProgram rootNames with open client files (e.g. unsaved foo.ts). */
export function tnbCollectOpenRootFileNames(host: any): string[] {
    return collectTsgoOpenFileNames(host);
}
function readDiskText(fileName: string): string | undefined {
    try {
        const fs = require("fs") as typeof import("fs");
        return fs.readFileSync(fileName, "utf8");
    } catch {
        return undefined;
    }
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
// Disk text for overlay same-as-disk compares, cached by (mtime, size): the
// watch-lint overlay-collect loop otherwise re-reads every tracked file on
// every generation (~1M reads on the 1000-file corpus — the bulk of sys
// time). The compare only decides whether to push a host overlay, and Go
// reads disk independently of this decision — a stale conclusion here can
// only come from disk content changing at a preserved mtime, in which case
// Go still parses the new disk text itself (the host's stale snapshot is
// the host's own concern, unchanged by this cache). Never use for content
// that is served (host parses, diagnostics).
const _diskTextByPath = new Map<string, { mtimeMs: number; size: number; text: string }>();
function readDiskTextForOverlayCompare(fileName: string): string | undefined {
    let stat;
    try {
        stat = nodeFs().statSync(fileName);
    } catch {
        return readDiskText(fileName);
    }
    const cached = _diskTextByPath.get(fileName);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.text;
    const text = readDiskText(fileName);
    if (text !== undefined) _diskTextByPath.set(fileName, { mtimeMs: stat.mtimeMs, size: stat.size, text });
    return text;
}
let _nodeFsCache: typeof import("fs") | undefined;
function nodeFs(): typeof import("fs") {
    return _nodeFsCache ??= require("fs");
}
function isOverlayCandidatePath(fileName: string): boolean {
    if (isBundledLibPath(fileName)) return false;
    // Extra extensions carry host-virtual content (SFC transforms) that only
    // the host can serve, wherever the file lives — the disk shortcuts below
    // must not shadow it (#47: vendor .vue under node_modules checked raw).
    if (isExtraExtensionFileName(fileName)) return true;
    return !fileName.includes("/lib.") && !fileName.includes("/node_modules/");
}
/** Resolve tsconfig path for tsgo — relative paths from tsserver use the host cwd. */
function resolveTsconfigPath(configFilePath: string, host?: { getCurrentDirectory?: () => string }): string {
    // Same forward-slash contract as resolveHostFileName: config paths key the
    // per-config maps (project/epoch/builder-meta) and must compare equal to
    // Go's forward-slash project ids on Windows.
    return resolveHostFileName(configFilePath, host);
}
/** Host script text — prefers getScriptSnapshot (host SSOT) over readFile. */
function getHostScriptContent(host: any, fileName: string, options: any): { text: string; scriptKind: number; fromHost: boolean } | undefined {
    let scriptKind = inferScriptKind(fileName);
    const snap = host?.getScriptSnapshot?.(fileName);
    if (snap) {
        const text = snap.getText(0, snap.getLength());
        scriptKind = resolveLanguageServiceScriptKind(host, fileName, fileName, /*fromHostSnapshot*/ true);
        return { text, scriptKind, fromHost: true };
    }
    const sf = host?.getSourceFile?.(fileName, options.target ?? 99);
    if (sf && typeof sf.text === "string") {
        if (typeof sf.scriptKind === "number") scriptKind = sf.scriptKind;
        else scriptKind = resolveLanguageServiceScriptKind(host, fileName, fileName, /*fromHostSnapshot*/ true);
        return { text: sf.text, scriptKind, fromHost: true };
    }
    const text = host?.readFile?.(fileName);
    if (typeof text === "string") return { text, scriptKind, fromHost: false };
    return undefined;
}

function hostSourceFileOptions(languageVersion: number) {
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
    const scriptKind = resolveLanguageServiceScriptKind(host, requestFileName, hostFileName, /*fromHostSnapshot*/ true);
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
        try { Object.defineProperty(sf, "version", { value: "1", writable: true, configurable: true, enumerable: false }); } catch {}
    }
    return sf;
}
function hostHasScriptSnapshot(host: any, requestFileName: string, hostFileName: string): boolean {
    return !!(host?.getScriptSnapshot?.(requestFileName) ?? host?.getScriptSnapshot?.(hostFileName));
}
/** Bind host-parsed SourceFiles for LS (export map, scope) — tsgo skips the TS binder. */
function ensureHostSourceFileBound(sf: any, options: any): void {
    if (!sf || sf.__tnbHostBound) return;
    // Soft-P′ materializes full host ASTs for closed/import-tracker files
    // (including node_modules under tsserver projectService). Stock binder
    // always attaches ExportSpecifier.symbol / SourceFile.symbol; without that,
    // FAR getReferencesAtExportSpecifier Debug.checkDefined crashes and
    // importTracker.getContainingModuleSymbol → getDirectImports(undefined)
    // reads .id on undefined. Bind those files for binder fields only — do NOT
    // brand __tnbHostBound (non-candidates keep RPC symbol identity).
    if (!isOverlayCandidatePath(sf.fileName)) {
        if (sf.__tnbSoftBound) return;
        sf.__tnbSoftBound = true;
        if (sf.symbol === undefined) {
            try { bindSourceFile(sf, options); } catch { /* best-effort */ }
        }
        ensureHostSourceFileModuleRefs(sf);
        return;
    }
    if (sf.symbol !== undefined) {
        sf.__tnbHostBound = true;
        ensureHostSourceFileModuleRefs(sf);
        return;
    }
    try { bindSourceFile(sf, options); } catch { /* best-effort */ }
    sf.__tnbHostBound = true;
    ensureHostSourceFileModuleRefs(sf);
}
// A genuine host AST node (stock-parsed + bound) vs a tsgo NodeHandle. Both
// carry a numeric `kind` and a `getSourceFile()` (installNodeHandleHooks patches
// the latter onto NodeHandle.prototype), so presence of those is NOT a reliable
// discriminator. The distinguishing fact is that only host SourceFiles carry the
// `__tnbHostBound` brand (set in ensureHostSourceFileBound); a NodeHandle's
// getSourceFile() returns the tsgo RemoteSourceFile, which is never host-bound.
function isHostSyntaxNode(node: any): boolean {
    if (!node || typeof node.kind !== "number" || typeof node.getSourceFile !== "function") return false;
    try {
        return !!node.getSourceFile()?.__tnbHostBound;
    }
    catch {
        return false;
    }
}
/** Resolve a signature/symbol declaration (host node or tsgo NodeHandle) for JSDoc reads. */
function resolveDocDeclaration(decl: any): any | undefined {
    if (!decl) return undefined;
    if (isHostSyntaxNode(decl)) return decl;
    // tsgo NodeHandle: resolve to a full RemoteNode which exposes .jsDoc/.parent/.kind.
    if (typeof decl.resolve === "function") {
        const project = _currentProjectRef.project;
        try {
            const resolved = project ? decl.resolve(project) : undefined;
            if (resolved) return resolved;
        }
        catch { /* best-effort */ }
    }
    return undefined;
}
// stock getDocumentationComment returns SymbolDisplayPart[]; component-meta only
// concatenates .text via displayPartsToString, so a single "text" part is loss-
// less there. Use the canonical "text" kind (not "") so other consumers that
// switch on part.kind still classify it correctly.
// tsgo's JSDoc extraction keeps the comment's trailing newline; stock's parser
// strips it. Trim at the boundary so doc/tag texts match stock byte-for-byte.
function trimDocTrailingNewlines(text: string): string {
    return text.replace(/\n+$/, "");
}
function trimDocPartsTrailingNewlines(parts: any[] | undefined): any[] {
    if (!parts?.length) return parts ?? [];
    const last = parts[parts.length - 1];
    if (typeof last?.text === "string" && /\n$/.test(last.text)) {
        parts[parts.length - 1] = { ...last, text: trimDocTrailingNewlines(last.text) };
    }
    return parts;
}
function trimJsDocTagsTrailingNewlines(tags: any[] | undefined): any[] {
    if (!tags?.length) return tags ?? [];
    for (const tag of tags) {
        if (Array.isArray(tag?.text)) trimDocPartsTrailingNewlines(tag.text);
        else if (typeof tag?.text === "string") tag.text = trimDocTrailingNewlines(tag.text);
    }
    return tags;
}
function displayPartsFromDocText(text: string): any[] {
    const trimmed = trimDocTrailingNewlines(text);
    return trimmed ? [{ kind: "text", text: trimmed }] : [];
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
//    live project only at call time — through the object's own registry
//    (projectForBridgeObject) or _currentProjectRef — and the live checker
//    through project.__tnbTypeChecker.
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
    if (!target.isLiteral) target.isLiteral = has(TF.StringLiteral | TF.NumberLiteral | TF.BigIntLiteral | TF.BooleanLiteral);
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

// Cross-project routing: a bridge TypeObject/Signature knows its producing
// project via its (private) objectRegistry. With several configured
// projects in one tsserver session, _currentProjectRef may point at a
// sibling project whose Go-side registry doesn't own this handle — the RPC
// then dies with "type handle N not found in project registry". Prefer the
// object's own project when it exposes one.
function projectForBridgeObject(obj: any): any {
    return obj?.objectRegistry?.project;
}

// The checker proxy createTsgoChecker hands to the program, stashed on its
// tsgo project so the prototype hooks reach the live adapter (memoized,
// fixup-applying) without capturing a generation scope. The reference
// cycle project → proxy → adapter closure → project is island-internal —
// it dies with its generation.
function checkerForBridgeObject(obj: any): any {
    const proj = projectForBridgeObject(obj) ?? _currentProjectRef.project;
    return (proj as TnbFacadeProject | undefined)?.__tnbTypeChecker;
}

// Raw nested wire handles (type.target = id 73, not the TypeObject) and
// the tsgo-layout objectFlags are converted at the registry creation site
// (patchRegistryWireShapes → convertTypeWireShape), so every TypeObject is
// already stock-shaped here no matter which RPC delivered it — including
// the getBaseTypes()/getTarget() results that never pass an adapter method
// (issue #35). What remains per adapter pass is the prototype hook.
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
        return checkerForBridgeObject(this)?.getBaseTypes(this) ?? [];
    });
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
    // getDeclaration — tsgo stores it as `this.declaration` (a NodeHandle).
    if (!proto.getDeclaration) {
        proto.getDeclaration = function () { return this.declaration; };
    }
    // vue-component-meta reads signature docs via getDocumentationComment(checker)
    // and getJsDocTags(checker). tsgo's Signature class omits both; stock TS
    // resolves them from signature.declaration JSDoc.
    // tsgo has no signature-level doc RPC, so the only source is the JSDoc on
    // signature.declaration. Memoise only non-empty results: a transient empty
    // read (e.g. declaration not yet resolvable) must not be cached permanently.
    defineProtoMethod(proto, "getDocumentationComment", function (_checker: any) {
        if (this.__tnbDocComment) return this.__tnbDocComment;
        const decl = resolveDocDeclaration(this.declaration);
        if (!decl) return [];
        let parts: any[] = [];
        try {
            parts = trimDocPartsTrailingNewlines(jsDocCommentsFromDeclarations([decl]) ?? []);
        }
        catch { parts = []; }
        if (parts.length) this.__tnbDocComment = parts;
        return parts;
    });
    defineProtoMethod(proto, "getJsDocTags", function (_checker: any) {
        if (this.__tnbJsDocTags) return this.__tnbJsDocTags;
        const decl = resolveDocDeclaration(this.declaration);
        if (!decl) return [];
        let tags: any[] = [];
        try {
            tags = trimJsDocTagsTrailingNewlines(jsDocTagsFromDeclarations([decl]) ?? []);
        }
        catch { tags = []; }
        if (tags.length) this.__tnbJsDocTags = tags;
        return tags;
    });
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
    const tsgoSF = loadTsgoEnums().SignatureFlags;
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

// Raw wire payload stash for symbols. convertSymbolWireShape needs a field
// the client's Symbol drops (hasGlobalExports). The entry is replaced on
// every payload the client applies to the symbol (creation and a full
// payload completing a light-first symbol), so a later payload upgrades it.
const _symbolRawPayload = new WeakMap<object, any>();

// [stock property, client wire-id field, registry fetch method] — the client
// keeps a type's references as ids under `<name>Handle(s)` and answers the
// stock name with a getter that fetches on every read; the loops below lay a
// memoizing accessor over the stock name, reading only the id field (reading
// the stock name here would fire the fetch at wrap time).
const NESTED_TYPE_SINGLE: ReadonlyArray<readonly [string, string, string]> = [
    ["target", "targetHandle", "getTargetOfType"],
    ["thisType", "thisTypeHandle", "getThisTypeOfType"],
    ["freshType", "freshTypeHandle", "getFreshTypeOfType"],
    ["regularType", "regularTypeHandle", "getRegularTypeOfType"],
    ["objectType", "objectTypeHandle", "getObjectTypeOfType"],
    ["indexType", "indexTypeHandle", "getIndexTypeOfType"],
    ["checkType", "checkTypeHandle", "getCheckTypeOfType"],
    ["extendsType", "extendsTypeHandle", "getExtendsTypeOfType"],
    ["baseType", "baseTypeHandle", "getBaseTypeOfType"],
    ["substConstraint", "substConstraintHandle", "getConstraintOfType"],
];
const NESTED_TYPE_ARRAY: ReadonlyArray<readonly [string, string, string]> = [
    ["typeParameters", "typeParameterHandles", "getTypeParametersOfType"],
    ["outerTypeParameters", "outerTypeParameterHandles", "getOuterTypeParametersOfType"],
    ["localTypeParameters", "localTypeParameterHandles", "getLocalTypeParametersOfType"],
    ["aliasTypeArguments", "aliasTypeArgumentHandles", "getAliasTypeArgumentsOfType"],
];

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
    const registry = t.objectRegistry;
    if (!registry) return;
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
    const descs: Record<string, PropertyDescriptor> = {};
    for (const [prop, field, method] of NESTED_TYPE_SINGLE) {
        const raw = t[field];
        if (typeof raw !== "number") continue;
        descs[prop] = {
            configurable: true,
            enumerable: true,
            get() {
                let resolved: any;
                try { resolved = registry.fetchType(t, method, raw); }
                catch (e) {
                    // A failed RPC must not memoize: it would pin a transient
                    // registry failure as the permanent value. Keep the
                    // accessor live (next read retries); TNB_TRACE_THROW
                    // rethrows for diagnosis.
                    if (_traceThrowEnabled) throw e;
                    return undefined;
                }
                if (resolved) fixupType(resolved);
                return memoizedOwnValue(t, prop, resolved);
            },
        };
    }
    for (const [prop, field, method] of NESTED_TYPE_ARRAY) {
        const raw = t[field];
        // Empty: the client's getter answers (aliasTypeArguments undefined,
        // like stock — an empty array would suppress rule helpers'
        // `type.aliasTypeArguments ?? checker.getTypeArguments(type)`).
        if (!Array.isArray(raw) || raw.length === 0) continue;
        descs[prop] = {
            configurable: true,
            enumerable: true,
            get() {
                let resolved: any[];
                try { resolved = registry.fetchTypes(t, method, raw); }
                catch (e) {
                    // A failed RPC must not memoize: it would pin a transient
                    // registry failure as the permanent value. Keep the
                    // accessor live (next read retries); TNB_TRACE_THROW
                    // rethrows for diagnosis.
                    if (_traceThrowEnabled) throw e;
                    return undefined;
                }
                for (const c of resolved) fixupType(c);
                return memoizedOwnValue(t, prop, resolved);
            },
        };
    }
    const aliasSym = t.aliasSymbolReference;
    if (aliasSym !== undefined) {
        descs.aliasSymbol = {
            configurable: true,
            enumerable: true,
            get() {
                let resolved: any;
                try { resolved = registry.fetchSymbol(t, "getAliasSymbolOfType", aliasSym); }
                catch (e) {
                    // A failed RPC must not memoize: it would pin a transient
                    // registry failure as the permanent value. Keep the
                    // accessor live (next read retries); TNB_TRACE_THROW
                    // rethrows for diagnosis.
                    if (_traceThrowEnabled) throw e;
                    return undefined;
                }
                return memoizedOwnValue(t, "aliasSymbol", resolved);
            },
        };
    }
    Object.defineProperties(t, descs);
    // SubstitutionType.constraint (public d.ts): tsgo's wire field for the
    // same slot crosses as substConstraint, so a direct `type.constraint`
    // read got undefined. Expose the stock name as a resolving alias — same
    // fetch the NESTED loop uses for substConstraint. TypeParameter.constraint
    // stays on the getConstraint() contract (issue #23): this alias fires
    // only on Substitution flags. No audit fixture triggers SubstitutionType
    // (no reliable source-level trigger — see triage-type-field-audit notes),
    // so this is code-path parity without gate coverage.
    if ((t.flags & ts.TypeFlags.Substitution) !== 0 && typeof t.substConstraintHandle === "number") {
        const method = "getConstraintOfType";
        descs.constraint = {
            configurable: true,
            enumerable: true,
            get() {
                let resolved: any;
                try { resolved = registry.fetchType(t, method, t.substConstraintHandle); }
                catch (e) {
                    // A failed RPC must not memoize: it would pin a transient
                    // registry failure as the permanent value. Keep the
                    // accessor live (next read retries); TNB_TRACE_THROW
                    // rethrows for diagnosis.
                    if (_traceThrowEnabled) throw e;
                    return undefined;
                }
                if (resolved) fixupType(resolved);
                return memoizedOwnValue(t, "constraint", resolved);
            },
        };
    }
    Object.defineProperties(t, descs);
}

function convertSymbolWireShape(sym: any): void {
    const data = _symbolRawPayload.get(sym);

    // exportSymbol — descriptor-based incremental install (no WeakSet gate).
    // The client keeps the wire reference in exportSymbolReference (a
    // light-first symbol gains it from the full payload that completes it)
    // and answers the stock name with an unmemoized getter that throws on a
    // failed fetch; the accessor installed here memoizes a success and keeps
    // a failed read live (undefined, retried on the next read). An installed
    // accessor or a resolved value is left alone.
    if (sym.exportSymbolReference !== undefined && !Object.prototype.hasOwnProperty.call(sym, "exportSymbol")) {
        Object.defineProperty(sym, "exportSymbol", {
            configurable: true,
            enumerable: true,
            get() {
                let resolved: any;
                try { resolved = sym.getExportSymbol(); }
                catch (e) {
                    // A failed RPC must not memoize: it would pin a transient
                    // registry failure as the permanent value. Keep the
                    // accessor live (next read retries); TNB_TRACE_THROW
                    // rethrows for diagnosis.
                    if (_traceThrowEnabled) throw e;
                    return undefined;
                }
                return memoizedOwnValue(sym, "exportSymbol", resolved);
            },
        });
    }

    // globalExports — same incremental mechanism, installed only when the
    // wire payload flags it (stock sets file.symbol.globalExports only for
    // `export as namespace` UMD modules; tsgo keeps the table on the
    // SourceFile). The vendored ctor never writes the field, so absence of an
    // own property is the install condition; the accessor stays until its
    // first successful read memoizes the stock-shaped Map keyed by escaped
    // name (consumers use `.get(name)`).
    if (data?.hasGlobalExports && !Object.prototype.hasOwnProperty.call(sym, "globalExports")) {
        Object.defineProperty(sym, "globalExports", {
            configurable: true,
            enumerable: true,
            get() {
                let resolved: any;
                try {
                    // The client's own fetch: it interns by the symbol's owner (file or snapshot).
                    resolved = sym.fetchSymbols("getGlobalExportsOfSymbol");
                }
                catch (e) {
                    // A failed RPC must not memoize: it would pin a transient
                    // registry failure as the permanent value. Keep the
                    // accessor live (next read retries); TNB_TRACE_THROW
                    // rethrows for diagnosis.
                    if (_traceThrowEnabled) throw e;
                    return undefined;
                }
                const table = new Map();
                for (const s of resolved ?? []) table.set(s.escapedName, s);
                return memoizedOwnValue(sym, "globalExports", table);
            },
        });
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
        _symbolRawPayload.set(sym, data);
        convertSymbolWireShape(sym);
        return sym;
    };
    const origApplyDeclarationPayload = proto.applyDeclarationPayload;
    proto.applyDeclarationPayload = function (this: any, data: any) {
        origApplyDeclarationPayload.call(this, data);
        if (data) _symbolRawPayload.set(this, data);
        convertSymbolWireShape(this);
    };
    if (!proto.getName) proto.getName = function () { return this.name; };
    if (!proto.getEscapedName) proto.getEscapedName = function () { return this.escapedName; };
    if (!proto.getFlags) proto.getFlags = function () { return this.flags; };
    if (!proto.getDeclarations) proto.getDeclarations = function () { return this.declarations; };
    if (!Object.getOwnPropertyDescriptor(proto, "escapedName")) {
        Object.defineProperty(proto, "escapedName", { configurable: true, get() { return this.name; } });
    }
    // Stock EnumLike defaulting (tryGetValueFromType) reads `type.symbol.exports`
    // as a Map and picks the first member via `.values()`. Bridge Symbol only
    // exposes getExports(); materialize a Map lazily.
    if (!Object.getOwnPropertyDescriptor(proto, "exports")) {
        Object.defineProperty(proto, "exports", {
            configurable: true,
            get() {
                if (Object.prototype.hasOwnProperty.call(this, "__tnbExports")) return this.__tnbExports;
                try {
                    const list = typeof this.getExports === "function" ? this.getExports() : undefined;
                    // getExports() returns a ReadonlyMap already in the
                    // checker's canonical (declaration) order — use it directly.
                    if (list && typeof list.get === "function" && typeof list.values === "function") {
                        this.__tnbExports = list.size ? list : undefined;
                        return this.__tnbExports;
                    }
                    this.__tnbExports = undefined;
                    return undefined;
                } catch {
                    this.__tnbExports = undefined;
                    return undefined;
                }
            },
        });
    }
    // Memoize Symbol.parent across repeated reads in one snapshot epoch; a
    // failed fetch reads undefined (stock property reads never throw).
    // Invalidate on: a parent reference gained from a later payload (ph key)
    // or overlay content refresh (_tnbParentMemoEpoch). Soft-P′ instance data
    // properties still shadow this getter.
    // Wrapped exactly once (the proc gate above): a second wrap would
    // capture the previous wrap's getter closure and pin its defining
    // scope through the closure context chain.
    const parentDesc = Object.getOwnPropertyDescriptor(proto, "parent");
    if (parentDesc?.get) {
        const rawGet = parentDesc.get;
        Object.defineProperty(proto, "parent", {
            configurable: true,
            enumerable: parentDesc.enumerable ?? true,
            get() {
                const ph = this.parentReference?.id ?? 0;
                if (
                    Object.prototype.hasOwnProperty.call(this, "__tnbParentMemo")
                    && this.__tnbParentMemoPh === ph
                    && this.__tnbParentMemoEpoch === _tnbParentMemoEpoch
                ) {
                    return this.__tnbParentMemo;
                }
                let result: any;
                try { result = rawGet.call(this); }
                catch { result = undefined; }
                try {
                    Object.defineProperty(this, "__tnbParentMemo", {
                        value: result,
                        writable: true,
                        configurable: true,
                    });
                    Object.defineProperty(this, "__tnbParentMemoPh", {
                        value: ph,
                        writable: true,
                        configurable: true,
                    });
                    Object.defineProperty(this, "__tnbParentMemoEpoch", {
                        value: _tnbParentMemoEpoch,
                        writable: true,
                        configurable: true,
                    });
                }
                catch {
                    this.__tnbParentMemo = result;
                    this.__tnbParentMemoPh = ph;
                    this.__tnbParentMemoEpoch = _tnbParentMemoEpoch;
                }
                return result;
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
                        let t: any;
                        try {
                            t = checkerForBridgeObject(self)?.getTypeOfSymbol(self);
                        }
                        catch {
                            return undefined;
                        }
                        this._type = t;
                        return t;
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
    // tsgo Symbol.getDocumentationComment returns plain text from RPC; stock TS
    // and vue-component-meta expect SymbolDisplayPart[] via displayPartsToString.
    // Resolution order: (1) genuine host AST declarations -> stock JSDoc parser
    // (authoritative for host/.vue virtual symbols); (2) tsgo-backed symbol
    // (id>0) -> native checker RPC (authoritative for tsgo symbols); (3) last
    // resort, resolve a tsgo declaration handle and parse its JSDoc. Each step
    // only "wins" on a non-empty result so a barren host node still falls
    // through to the RPC for hybrid symbols carrying both.
    defineProtoMethod(proto, "getDocumentationComment", function (checker: any) {
        const decls = this.declarations ?? (this.valueDeclaration ? [this.valueDeclaration] : undefined);
        if (decls?.length && isHostSyntaxNode(decls[0])) {
            try {
                const parts = jsDocCommentsFromDeclarations(decls) ?? [];
                if (parts.length) return parts;
            }
            catch { /* fall through */ }
        }
        if (typeof this.id === "number" && this.id > 0 && checker?.getDocumentationCommentOfSymbol) {
            try {
                const text = checker.getDocumentationCommentOfSymbol(this);
                const parts = displayPartsFromDocText(typeof text === "string" ? text : "");
                if (parts.length) return parts;
            }
            catch { /* fall through */ }
        }
        if (decls?.length) {
            const decl = resolveDocDeclaration(decls[0]);
            if (decl) {
                try {
                    return jsDocCommentsFromDeclarations([decl]) ?? [];
                }
                catch { /* empty */ }
            }
        }
        return [];
    });
    if (!proto.getContextualDocumentationComment) {
        proto.getContextualDocumentationComment = function (context: any) {
            try {
                const parts = this.getDocumentationComment?.(context?.checker ?? context);
                if (Array.isArray(parts)) return parts;
            } catch {
                // fall through
            }
            return [];
        };
    }
    if (!proto.getContextualJsDocTags) {
        proto.getContextualJsDocTags = function (context: any) {
            try {
                const tags = this.getJsDocTags?.(context?.checker ?? context);
                if (Array.isArray(tags)) return tags;
            } catch {
                // fall through
            }
            return [];
        };
    }
    defineProtoMethod(proto, "getJsDocTags", function (checker: any) {
        const decls = this.declarations ?? (this.valueDeclaration ? [this.valueDeclaration] : undefined);
        if (decls?.length && isHostSyntaxNode(decls[0])) {
            try {
                const tags = jsDocTagsFromDeclarations(decls) ?? [];
                if (tags.length) return tags;
            }
            catch { /* fall through */ }
        }
        if (typeof this.id === "number" && this.id > 0 && checker?.getJsDocTagsOfSymbol) {
            try {
                const tags = trimJsDocTagsTrailingNewlines(checker.getJsDocTagsOfSymbol(this) ?? []);
                if (tags.length) return tags;
            }
            catch { /* fall through */ }
        }
        if (decls?.length) {
            const decl = resolveDocDeclaration(decls[0]);
            if (decl) {
                try {
                    return trimJsDocTagsTrailingNewlines(jsDocTagsFromDeclarations([decl]) ?? []);
                }
                catch { /* empty */ }
            }
        }
        return [];
    });
}

let _removeCommentsPrinter: any;
function getRemoveCommentsPrinter(): any {
    return _removeCommentsPrinter ??= createPrinterWithRemoveComments();
}
/** True when `pos` is assignable — host AST nodes, not RemoteNodeBase. */
function isMutableHostAstNode(node: any): boolean {
    if (!node) return false;
    try {
        const prev = node.pos;
        node.pos = prev;
        return true;
    } catch {
        return false;
    }
}
/**
 * Shape-transform a decoded tsgo TypeNode (RemoteNode) into a mutable host
 * TypeNode so stock factory/textChanges can nest/replace it. Semantics come
 * from the printed type text; no checker reimplementation.
 */
function hostifyDecodedTypeNode(typeNode: any): any {
    if (!typeNode) return undefined;
    if (isMutableHostAstNode(typeNode)) return typeNode;
    const text = usingSingleLineStringWriter(writer => {
        getRemoveCommentsPrinter().writeNode(EmitHint.Unspecified, typeNode, /*sourceFile*/ undefined, writer);
    });
    if (!text) return undefined;
    const sf = createSourceFile(
        "__tnb_typeToTypeNode.ts",
        `type __T = ${text};`,
        hostSourceFileOptions(/*languageVersion*/ 99),
        /*setParentNodes*/ true,
        /*scriptKind*/ 3 /* ScriptKind.TS */,
    );
    const stmt: any = sf.statements?.[0];
    return stmt?.type;
}

/** Hostify a decoded declaration-like node (index signature, etc.) for textChanges. */
function hostifyDecodedDeclarationNode(node: any): any {
    if (!node) return undefined;
    if (isMutableHostAstNode(node)) return node;
    stampIdentifierEscapedText(node);
    const text = usingSingleLineStringWriter(writer => {
        getRemoveCommentsPrinter().writeNode(EmitHint.Unspecified, node, /*sourceFile*/ undefined, writer);
    });
    if (!text) return undefined;
    const sf = createSourceFile(
        "__tnb_declNode.ts",
        `interface __D { ${text} }`,
        hostSourceFileOptions(/*languageVersion*/ 99),
        /*setParentNodes*/ true,
        /*scriptKind*/ 3 /* ScriptKind.TS */,
    );
    const stmt: any = sf.statements?.[0];
    const member = stmt?.members?.[0];
    return member;
}
/** Hostify signature declarations for completions/codefix (kind-sensitive parse). */
function hostifyDecodedSignatureDeclaration(node: any, kind: number): any {
    if (!node) return undefined;
    if (isMutableHostAstNode(node)) return node;
    stampIdentifierEscapedText(node);
    let text = usingSingleLineStringWriter(writer => {
        getRemoveCommentsPrinter().writeNode(EmitHint.Unspecified, node, /*sourceFile*/ undefined, writer);
    });
    if (!text) return undefined;
    // Nodebuilder often emits nameless methods (`(): T`); inject a placeholder so
    // the reparse is legal. Callers replace the name via factory.update*.
    if (/^\s*[\(<]/.test(text)) {
        text = `__m${text}`;
    }
    // MethodDeclaration must be reparsed as a class member (interface wrap yields MethodSignature).
    if (kind === SyntaxKind.MethodDeclaration) {
        const sf = createSourceFile(
            "__tnb_methodDecl.ts",
            `class __C { ${text} }`,
            hostSourceFileOptions(/*languageVersion*/ 99),
            /*setParentNodes*/ true,
            /*scriptKind*/ 3 /* ScriptKind.TS */,
        );
        const stmt: any = sf.statements?.[0];
        return stmt?.members?.[0];
    }
    if (kind === SyntaxKind.FunctionDeclaration) {
        if (/^\s*(async\s+)?function\b/.test(text) === false) {
            text = `function ${text}`;
        }
        const sf = createSourceFile(
            "__tnb_fnDecl.ts",
            text,
            hostSourceFileOptions(/*languageVersion*/ 99),
            /*setParentNodes*/ true,
            /*scriptKind*/ 3 /* ScriptKind.TS */,
        );
        return sf.statements?.[0];
    }
    // FunctionExpression / ArrowFunction
    const sf = createSourceFile(
        "__tnb_fnExpr.ts",
        `const __e = (${text});`,
        hostSourceFileOptions(/*languageVersion*/ 99),
        /*setParentNodes*/ true,
        /*scriptKind*/ 3 /* ScriptKind.TS */,
    );
    const stmt: any = sf.statements?.[0];
    let init = stmt?.declarationList?.declarations?.[0]?.initializer;
    while (init?.kind === SyntaxKind.ParenthesizedExpression) init = init.expression;
    return init;
}
/** Hostify a decoded expression (symbolToExpression) for factory/textChanges. */
function hostifyDecodedExpression(node: any): any {
    if (!node) return undefined;
    if (isMutableHostAstNode(node)) return node;
    stampIdentifierEscapedText(node);
    const text = usingSingleLineStringWriter(writer => {
        getRemoveCommentsPrinter().writeNode(EmitHint.Unspecified, node, /*sourceFile*/ undefined, writer);
    });
    if (!text) return undefined;
    const sf = createSourceFile(
        "__tnb_exprNode.ts",
        `const __e = (${text});`,
        hostSourceFileOptions(/*languageVersion*/ 99),
        /*setParentNodes*/ true,
        /*scriptKind*/ 3 /* ScriptKind.TS */,
    );
    const stmt: any = sf.statements?.[0];
    let init = stmt?.declarationList?.declarations?.[0]?.initializer;
    // Unwrap the synthetic parens from `const __e = (…);`.
    while (init?.kind === SyntaxKind.ParenthesizedExpression) init = init.expression;
    return init;
}
/** Hostify a decoded property name (symbolToNode ComputedPropertyName / Identifier). */
function hostifyDecodedPropertyName(node: any): any {
    if (!node) return undefined;
    if (isMutableHostAstNode(node)) return node;
    stampIdentifierEscapedText(node);
    const text = usingSingleLineStringWriter(writer => {
        getRemoveCommentsPrinter().writeNode(EmitHint.Unspecified, node, /*sourceFile*/ undefined, writer);
    });
    if (!text) return undefined;
    const sf = createSourceFile(
        "__tnb_propName.ts",
        `const __o = { ${text}: 0 };`,
        hostSourceFileOptions(/*languageVersion*/ 99),
        /*setParentNodes*/ true,
        /*scriptKind*/ 3 /* ScriptKind.TS */,
    );
    const stmt: any = sf.statements?.[0];
    const init = stmt?.declarationList?.declarations?.[0]?.initializer;
    return init?.properties?.[0]?.name;
}
/** Hostify a TypePredicateNode via function return-type position (legal syntax). */
function hostifyDecodedTypePredicateNode(node: any): any {
    if (!node) return undefined;
    if (isMutableHostAstNode(node)) return node;
    stampIdentifierEscapedText(node);
    const text = usingSingleLineStringWriter(writer => {
        getRemoveCommentsPrinter().writeNode(EmitHint.Unspecified, node, /*sourceFile*/ undefined, writer);
    });
    if (!text) return undefined;
    const sf = createSourceFile(
        "__tnb_predNode.ts",
        `function __f(x: unknown): ${text} { return true as any; }`,
        hostSourceFileOptions(/*languageVersion*/ 99),
        /*setParentNodes*/ true,
        /*scriptKind*/ 3 /* ScriptKind.TS */,
    );
    const stmt: any = sf.statements?.[0];
    return stmt?.type;
}

function attachTypeParameterNameSymbols(typeNode: any, typeParameters: readonly any[] | undefined): void {
    if (!typeNode || !typeParameters?.length) return;
    const symByName = new Map<string, any>();
    for (const tp of typeParameters) {
        const sym = tp?.symbol ?? tp;
        const name = symbolDisplayNameOf(sym);
        if (name) symByName.set(name, sym);
    }
    const visit = (node: any): void => {
        if (!node) return;
        if (node.kind === SyntaxKind.Identifier && !node.symbol) {
            const name = node.escapedText ?? node.text;
            const sym = symByName.get(String(name));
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
        const name = String(ident.escapedText ?? ident.text ?? "");
        if (sym && symbolDisplayNameOf(sym) === name) ident.symbol = sym;
    }
    const argNodes = typeNode.typeArguments;
    if (!argNodes?.length) return;
    let typeArgs: readonly any[] | undefined;
    try {
        typeArgs = type.aliasSymbol ? type.aliasTypeArguments : checker.getTypeArguments(type);
    }
    catch { return; }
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

/**
 * Decoded RemoteNode Identifiers expose `.text` but older native-preview builds
 * omit `.escapedText`. Stock printer `idText` reads `escapedText` only — stamp
 * an own property so emit/textChanges do not crash on undefined.length.
 */
function stampIdentifierEscapedText(node: any, fallbackName?: string): void {
    if (!node || typeof node !== "object") return;
    const kind = node.kind;
    // Accept stock (80/81) and raw tsgo (79/80) Identifier kinds — remap may not
    // have run yet when NodeBuilder first returns a decoded node.
    if (kind === SyntaxKind.Identifier || kind === SyntaxKind.PrivateIdentifier || kind === 79) {
        const text = node.escapedText ?? node.text ?? fallbackName;
        if (text != null && text !== "") {
            const s = String(text);
            try {
                Object.defineProperty(node, "escapedText", { value: s, configurable: true, writable: true, enumerable: true });
            } catch { /* prototype may block; best-effort */ }
            try {
                if (node.text == null) {
                    Object.defineProperty(node, "text", { value: s, configurable: true, writable: true, enumerable: true });
                }
            } catch { /* ignore */ }
        }
    }
    ts.forEachChild(node, (child: any) => stampIdentifierEscapedText(child));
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
/** Map tsgo internal symbol markers to stock display names (ast.EscapeAllInternalSymbolNames). */
function unescapeTsgoSymbolName(name: string): string {
    if (name.length === 0) return name;
    const lead = name.charCodeAt(0);
    // tsgo prefixes internal symbols with lone 0xFE; bridge UTF-8 may surface it as U+FFFD.
    if (lead === 0x00FE || lead === 0xFFFD) return "__" + name.slice(1);
    return name;
}
/** Unescaped display name — uniform over host SymbolObject and bridge Symbol. */
function symbolDisplayNameOf(symbol: any): string {
    if (!symbol) return "";
    const raw = symbol.name ?? symbol.escapedName;
    if (raw == null) return "";
    const name = unescapeTsgoSymbolName(String(raw));
    return (ts as any).unescapeLeadingUnderscores?.(name) ?? name;
}

function stripQuotedModuleName(escaped: string): string {
    if (
        escaped.length >= 2
        && escaped.charCodeAt(0) === 0x22 /* " */
        && escaped.charCodeAt(escaped.length - 1) === 0x22
    ) {
        return escaped.slice(1, -1);
    }
    return escaped;
}

function normalizePackageJsonRelativePath(p: string): string {
    let s = p.replace(/\\/g, "/");
    if (s.startsWith("./")) s = s.slice(2);
    // package.json targets may carry emit extensions; binder module names do not.
    s = s.replace(/\.(d\.)?[cm]?tsx?$/i, "").replace(/\.(mjs|cjs|js)$/i, "");
    if (s.endsWith("/index")) s = s.slice(0, -"/index".length);
    return s;
}

function collectPackageExportTargets(value: unknown, out: string[]): void {
    if (typeof value === "string") {
        out.push(value);
        return;
    }
    if (Array.isArray(value)) {
        for (const v of value) collectPackageExportTargets(v, out);
        return;
    }
    if (value && typeof value === "object") {
        for (const v of Object.values(value as Record<string, unknown>)) {
            collectPackageExportTargets(v, out);
        }
    }
}

/**
 * Stock `symbolToString` → node builder `getSpecifierForModuleSymbol` maps a
 * file-path external module (`"…/node_modules/vue/dist/vue"`) back to the
 * package / relative specifier (`"vue"`, `"vue/server-renderer"`, `"./b"`).
 * FQN keeps the absolute binder name — only display mapping lives here.
 */
function tryPackageSpecifierFromNodeModulesPath(barePath: string): string | undefined {
    const nm = "/node_modules/";
    const idx = barePath.lastIndexOf(nm);
    if (idx < 0) return undefined;
    const after = barePath.slice(idx + nm.length);
    // Last segment must be a real package dir, not pnpm's `.pnpm` virtual store.
    if (!after || after.charCodeAt(0) === 0x2E /* . */) return undefined;
    const parsed = (ts as any).parsePackageName(after) as { packageName: string; rest: string };
    if (!parsed?.packageName) return undefined;
    const packageName = (ts as any).getPackageNameFromTypesPackageName(parsed.packageName) as string;
    const packageRoot = barePath.slice(0, idx + nm.length + parsed.packageName.length);
    const fileRel = normalizePackageJsonRelativePath(parsed.rest ?? "");

    let pj: any;
    try {
        const text = (ts as any).sys?.readFile?.(packageRoot + "/package.json");
        if (text) pj = JSON.parse(text);
    }
    catch {
        pj = undefined;
    }

    if (pj?.exports != null) {
        if (typeof pj.exports === "string") {
            if (!fileRel || normalizePackageJsonRelativePath(pj.exports) === fileRel) {
                return packageName;
            }
        }
        else if (typeof pj.exports === "object") {
            for (const key of Object.keys(pj.exports)) {
                if (key === "./package.json") continue;
                const targets: string[] = [];
                collectPackageExportTargets(pj.exports[key], targets);
                for (const t of targets) {
                    if (normalizePackageJsonRelativePath(t) !== fileRel) continue;
                    if (key === ".") return packageName;
                    if (key.startsWith("./")) return packageName + key.slice(1);
                }
            }
        }
    }
    for (const field of [pj?.types, pj?.typings, pj?.main, pj?.module]) {
        if (typeof field === "string" && normalizePackageJsonRelativePath(field) === fileRel) {
            return packageName;
        }
    }
    if (!fileRel || fileRel === "index") return packageName;
    return `${packageName}/${fileRel}`;
}

function tryRelativeModuleSpecifier(barePath: string, enclosing: any): string | undefined {
    const sf = enclosing?.kind === SyntaxKind.SourceFile
        ? enclosing
        : enclosing?.getSourceFile?.();
    const fromFile = sf?.fileName as string | undefined;
    if (!fromFile || typeof (ts as any).getRelativePathFromFile !== "function") return undefined;
    // Binder module names drop the extension; try the bare path first, then
    // common declaration suffixes so getRelativePathFromFile can resolve.
    const candidates = [barePath, barePath + ".ts", barePath + ".tsx", barePath + ".d.ts", barePath + ".js"];
    const getCanon = (f: string) => f;
    for (const to of candidates) {
        try {
            let rel = (ts as any).getRelativePathFromFile(fromFile, to, getCanon) as string;
            if (!rel) continue;
            rel = (ts as any).removeFileExtension?.(rel) ?? rel;
            if (typeof (ts as any).ensurePathIsNonModuleName === "function") {
                rel = (ts as any).ensurePathIsNonModuleName(rel);
            }
            if (rel && (rel.startsWith("./") || rel.startsWith("../"))) return rel;
        }
        catch {
            /* try next */
        }
    }
    return undefined;
}

/** Stock getSpecifierForModuleSymbol display form, or undefined to keep binder name. */
function moduleSymbolDisplaySpecifier(symbol: any, enclosing?: any): string | undefined {
    if (!enclosing || !isExternalModuleLikeSymbol(symbol)) return undefined;
    const escaped = externalModuleEscapedName(symbol);
    if (!isFilePathModuleName(escaped)) return undefined;
    const bare = stripQuotedModuleName(escaped).replace(/\\/g, "/");
    if (!bare) return undefined;
    const pkg = tryPackageSpecifierFromNodeModulesPath(bare);
    if (pkg) return `"${pkg}"`;
    const rel = tryRelativeModuleSpecifier(bare, enclosing);
    if (rel) return `"${rel}"`;
    return undefined;
}

/**
 * Stock checker.getSymbolAtLocation only resolves StringLiteral / template
 * literals to an external module in these contexts (JSDoc `@import` and
 * `require()` additionally require isInJSFile). Positional / host-bound
 * lookups that latch onto a file module at unrelated carets must stay empty
 * so quickinfo matches stock (`No content available.`).
 */
function isStockExternalModuleLookupNode(node: any): boolean {
    if (!node) return false;
    if (node.kind === SyntaxKind.SourceFile) return true;
    if (node.kind === SyntaxKind.ImportType) return true;
    if (node.parent?.kind === SyntaxKind.ModuleDeclaration && node.parent.name === node) {
        return true;
    }
    if (
        node.kind !== SyntaxKind.StringLiteral
        && node.kind !== SyntaxKind.NoSubstitutionTemplateLiteral
    ) {
        return false;
    }
    const p = node.parent;
    if (!p) return false;
    if (p.kind === SyntaxKind.ExternalModuleReference && p.expression === node) return true;
    if (
        (p.kind === SyntaxKind.ImportDeclaration || p.kind === SyntaxKind.ExportDeclaration)
        && p.moduleSpecifier === node
    ) {
        return true;
    }
    if ((ts as any).isJSDocImportTag?.(p) && p.moduleSpecifier === node) {
        return !!(ts as any).isInJSFile?.(node);
    }
    if (p.kind === SyntaxKind.CallExpression) {
        const callee = p.expression;
        if (callee?.kind === SyntaxKind.ImportKeyword) return true;
        if (
            callee?.kind === SyntaxKind.Identifier
            && String(callee.escapedText ?? callee.text ?? "") === "require"
        ) {
            return !!(ts as any).isInJSFile?.(node);
        }
    }
    if (
        p.kind === SyntaxKind.LiteralType
        && p.parent?.kind === SyntaxKind.ImportType
        && p.parent.argument === p
    ) {
        return true;
    }
    return false;
}

function gateExternalModuleSymbolLookup(node: any, symbol: any): any {
    if (!symbol || !isExternalModuleLikeSymbol(symbol)) return symbol;
    return isStockExternalModuleLookupNode(node) ? symbol : undefined;
}

/** Parent symbol — host symbols hold the object; bridge symbols fetch by handle. */
function symbolParentOf(symbol: any): any {
    if (!symbol) return undefined;
    const parent = symbol.parent;
    if (parent && typeof parent === "object") return parent;
    if (parent != null && typeof symbol.getParent === "function") {
        try { return symbol.getParent(); } catch { return undefined; }
    }
    return undefined;
}

/** Own sealed `.parent` data property only — does not invoke lazy getters (no FFI). */
function symbolOwnSealedParent(symbol: any): any {
    if (!symbol) return undefined;
    const own = Object.getOwnPropertyDescriptor(symbol, "parent");
    if (!own || own.get || own.set) return undefined;
    const parent = own.value;
    return parent && typeof parent === "object" ? parent : undefined;
}

/** native-preview Symbol with a snapshot registry (wire id > 0). */
function isBridgeWireSymbol(symbol: any): boolean {
    return !!symbol
        && typeof symbol.id === "number"
        && symbol.id > 0
        && !!symbol.objectRegistry;
}

/** True when a bridge symbol's wire decls live in a host-parsed SF (overlay-bound .vue, or a soft-bound .d.ts getHostBoundSf hands out). */
function bridgeSymbolNeedsHostDeclRemap(
    symbol: any,
    getHostSf: (fileName: string) => any | undefined,
): boolean {
    if (!symbol || typeof symbol.hasDeclarationsResolved !== "function") return false;
    if (!symbol.hasDeclarationsResolved()) return false;
    let decls: any[] | undefined;
    try { decls = symbol.declarations as any[]; }
    catch { return false; }
    if (!decls?.length) return false;
    for (const d of decls) {
        const path = d?.path ?? d?.fileName;
        if (!path || typeof path !== "string") continue;
        try {
            const host = getHostSf(wireFileNameToHost(path)) ?? getHostSf(path);
            if (isHostParsedSourceFile(host)) return true;
        }
        catch { /* continue */ }
    }
    return false;
}

/** True when a wire decl path is lib / node_modules / bundled .d.ts only. */
function bridgeDeclPathIsLibOnly(path: string): boolean {
    const p = path.replace(/\\/g, "/");
    if (!p.endsWith(".d.ts")) return false;
    return p.includes("/node_modules/")
        || p.includes("bundled://")
        || p.includes("/lib.")
        || isBundledLibPath(p)
        || isHostLibFile(p);
}

/**
 * Completion Soft-P′ light-skip gate: only true when decls are resolved, live
 * entirely in lib/node_modules .d.ts, and need no host remap.
 *
 * Do NOT treat "not a .vue host-bound decl" as lib-only — project .ts symbols
 * (MyEvents in my-events.ts) would skip Soft-P′ while Alias import sites take
 * the full path, breaking FAR identity (xfile onlySTK at the defining .ts).
 * Unresolved decls must NOT skip — locals keep RemoteSourceFile decls and
 * symbolHasDeclarationInSourceFile (===) marks them GlobalsOrKeywords (15).
 */
function bridgeSymbolConfirmedLibOnlyNoHostRemap(
    symbol: any,
    getHostSf: (fileName: string) => any | undefined,
): boolean {
    if (!symbol || typeof symbol.hasDeclarationsResolved !== "function") return false;
    if (!symbol.hasDeclarationsResolved()) return false;
    if (bridgeSymbolNeedsHostDeclRemap(symbol, getHostSf)) return false;
    let decls: any[] | undefined;
    try { decls = symbol.declarations as any[]; }
    catch { return false; }
    if (!decls?.length) return false;
    for (const d of decls) {
        const path = d?.path ?? d?.fileName;
        if (!path || typeof path !== "string") return false;
        if (!bridgeDeclPathIsLibOnly(path) && !bridgeDeclPathIsLibOnly(wireFileNameToHost(path))) {
            return false;
        }
    }
    return true;
}

/**
 * Intern, in one request, the parents scope symbols name but the client does
 * not hold yet: completion's getSymbolKind reads `.parent` for every entry,
 * and each miss would otherwise be one getParentOfSymbol round-trip. A
 * payload names its symbol's parent whenever it has one, so a symbol without
 * a parentReference has none and costs nothing.
 */
function hydrateScopeSymbolParents(registry: any, symbols: readonly any[]): void {
    const missing: TsgoSymbolReference[] = [];
    const seen = new Set<number>();
    for (const sym of symbols) {
        const ref = isBridgeWireSymbol(sym) ? sym.parentReference : undefined;
        if (!ref || seen.has(ref.id) || registry.getCachedSymbol(ref)) continue;
        // A file-owned symbol's parent is owned by the same file (Go's
        // buildSymbolResponse asserts it), so its reference is the child's with
        // the parent's id. Any other parent has no reference the client can
        // name; its getter fetches it through the child.
        const own: TsgoSymbolReference = sym.reference;
        if (!own.file || ref.file !== own.file.nodeId) continue;
        seen.add(ref.id);
        missing.push({ ...own, id: ref.id });
    }
    if (!missing.length) return;
    try { registry.materializeSymbols(missing); }
    catch { /* each parent getter fetches on its own */ }
}
/**
 * Stock symbolToString/writeSymbol include the accessible parent chain only
 * when an enclosingDeclaration is provided (node builder: chain is built iff
 * `context.enclosingDeclaration || UseFullyQualifiedType`) and
 * DoNotIncludeSymbolChain is not set. Quickinfo passes the source file →
 * "Indexed.prop" / "Color.Red"; renameInfo and fixAddMissingMember pass
 * nothing (or DoNotIncludeSymbolChain) → bare "Foo" / "Red". Skip
 * SourceFile / module containers — stock's node builder omits those for
 * property display. Enum parents ARE included for EnumMember (quickinfo
 * `(enum member) Color.Red = 1`); bare calls stay bare so
 * `createPropertyAccessExpression(enumExpr, symbolToString(member))` in
 * fixAddMissingMember does not become an illegal Identifier.
 */

// Stock getNameOfSymbolAsWritten (checker.ts:11293-11310): for a symbol whose
// first named declaration has a ComputedPropertyName, the display name is the
// declaration's name TEXT (`[key]`) when the symbol is late-bound
// (CheckFlags.Late) or never received a usable literal name (escapedName
// `__computed`); binder-literal names (`["kk"]` → symbol "kk") keep the symbol
// name. The bridge otherwise reduces every name to the unescaped escapedName
// (`kk`), diverging from stock quickinfo `(property) [key]: T`. The gate
// (Late | __computed) keeps the host-declaration lookup off the hot path for
// ordinary symbols.
function symbolDisplayNameWithComputedDecl(symbol: any, getHostSf?: (fileName: string) => any | undefined): string {
    const fallback = symbolDisplayNameOf(symbol);
    if (!fallback || !getHostSf) return fallback;
    const rawName = String(symbol?.escapedName ?? symbol?.name ?? "");
    const lateLike = (remapCheckFlags(symbol?.checkFlags ?? 0) & CheckFlags.Late) !== 0 || rawName === "__computed";
    let decls: readonly any[];
    try {
        decls = symbol?.declarations;
    }
    catch {
        return fallback;
    }
    if (!decls?.length) return fallback;
    for (const decl of decls) {
        const hostDecl = remapDeclarationToHost(decl, getHostSf);
        const name = hostDecl ? (ts as any).getNameOfDeclaration?.(hostDecl) : undefined;
        if (!name) continue;
        if (lateLike) {
            return (ts as any).isComputedPropertyName?.(name)
                ? ((ts as any).declarationNameToString?.(name) ?? fallback)
                : fallback;
        }
        // Stock getNameOfSymbolAsWritten: a name written as a string/template
        // literal prints as-written (quotes included) — 'data-test-id', 'foo',
        // "onUpdate:modelValue". Bridge printed the bare unescaped name.
        if ((ts as any).isStringLiteral?.(name) || (ts as any).isNoSubstitutionTemplateLiteral?.(name)) {
            return (ts as any).declarationNameToString?.(name) ?? fallback;
        }
        return fallback;
    }
    return fallback;
}

function symbolToStringWithChain(symbol: any, enclosing?: any, flags?: number, getHostSf?: (fileName: string) => any | undefined): string {
    // With enclosingDeclaration, stock's node builder remaps file-path module
    // symbols to package/relative specifiers (QI: module "vue"); without it
    // (and FQN) the absolute binder name is preserved.
    if (enclosing) {
        const moduleDisplay = moduleSymbolDisplaySpecifier(symbol, enclosing);
        if (moduleDisplay) return moduleDisplay;
    }
    const name = symbolDisplayNameWithComputedDecl(symbol, getHostSf);
    if (!name) return "";
    if (!enclosing) {
        return name;
    }
    if (flags != null && (flags & SymbolFormatFlags.DoNotIncludeSymbolChain)) {
        return name;
    }
    // EnumMember is not Property-flagged; include it so enclosing quickinfo
    // can form `Color.Red`. Module parents stay omitted below.
    const propertyLike = SymbolFlags.Property | SymbolFlags.Method | SymbolFlags.Accessor
        | SymbolFlags.GetAccessor | SymbolFlags.SetAccessor | SymbolFlags.EnumMember;
    if (!((symbol.flags ?? 0) & propertyLike)) {
        return name;
    }
    const parent = symbolParentOf(symbol);
    if (!parent) return name;
    // Module/source-file parents: stock omits them for property FQN display.
    // Enum parents are kept for EnumMember (see above).
    if (parent.flags & (SymbolFlags.Module | SymbolFlags.ValueModule | SymbolFlags.NamespaceModule)) {
        return name;
    }
    const parentName = symbolDisplayNameOf(parent);
    if (!parentName || parentName.startsWith('"') || parentName.startsWith("'")) {
        return name;
    }
    // Internal container names (__object, __type, ...) are excluded from the
    // stock symbol chain (rename displayName is bare "aaaBbb"); only
    // getFullyQualifiedName includes them. Same "__"-not-"___" shape test as
    // isReservedExportMemberName.
    if (isReservedExportMemberName(parentName)) {
        return name;
    }
    return `${parentName}.${name}`;
}
function isReservedExportMemberName(name: string): boolean {
    return name.length >= 2 && name.charCodeAt(0) === 95 /* _ */ && name.charCodeAt(1) === 95 && name.charCodeAt(2) !== 95;
}
function exportMemberKey(symbol: any): string | undefined {
    const key = (symbol?.escapedName ?? symbol?.name) as string | undefined;
    return key && !isReservedExportMemberName(key) ? key : undefined;
}
function collectNamedExportsFromModuleSymbol(moduleSymbol: any): any[] {
    const exports = moduleSymbol?.exports;
    if (!exports) return [];
    // The raw binder table is the complete getExportsOfModule answer only for
    // plain modules: stock's getExportsOfModuleWorker (checker.ts) resolves an
    // "export=" module to its target's exports and merges `export *` members
    // via the reserved "__export" entry — neither is materialized here. Return
    // empty for those so every caller falls through to the RPC merge, which
    // mirrors the stock worker (same fall-through contract as
    // tryGetMemberInModuleExportsImpl's host-table miss).
    if (exports.get("export=") || exports.get("__export")) return [];
    const result: any[] = [];
    exports.forEach((exported: any, key: string) => {
        if (!key || isReservedExportMemberName(key)) return;
        result.push(exported);
    });
    return result;
}
function moduleSymbolSourceFileName(moduleSymbol: any): string | undefined {
    const decl = moduleSymbol?.declarations?.[0];
    // Only a real module symbol (SourceFile/ModuleDeclaration container) marks its
    // "default" member as the module default export. Any other parent (interface,
    // type literal, object) means the member merely happens to be named "default".
    if (decl?.kind !== SyntaxKind.SourceFile && decl?.kind !== SyntaxKind.ModuleDeclaration) return undefined;
    return decl.getSourceFile?.()?.fileName;
}
function isModuleDefaultExportMemberName(name: string | undefined): boolean {
    return name === "default" || name === "export=";
}
function moduleDefaultExportDeclarationFileName(symbol: any): string | undefined {
    // Fallback when symbol.parent is absent: only ExportAssignment/ExportSpecifier
    // declarations identify a module default export.
    for (const decl of symbol?.declarations ?? []) {
        if (decl.kind === SyntaxKind.ExportAssignment || decl.kind === SyntaxKind.ExportSpecifier) {
            return decl.getSourceFile?.()?.fileName;
        }
    }
    return undefined;
}
function hostDefaultExportSymbolForFile(fileName: string, getHostSf: (fileName: string) => any | undefined): any | undefined {
    const sf = getHostSf(fileName);
    if (!sf) return undefined;
    // Stock checker identity for a module default export is the ExportAssignment
    // symbol (escapedName "default", carries the `export` modifier for
    // getSymbolModifiers). Host-bound files always go through bindSourceFile,
    // so the statement's symbol is present whenever the statement exists.
    return findHostExportDefaultStatement(sf)?.symbol;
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
function findHostExportDefaultStatement(sf: any): any | undefined {
    if (!sf?.__tnbHostBound) return undefined;
    for (const stmt of sf.statements ?? []) {
        if (stmt.kind === SyntaxKind.ExportAssignment && !stmt.isExportEquals) {
            return stmt;
        }
    }
    return undefined;
}
/** tsgo module default-export member symbols → host bindSourceFile default-export symbol. */
function resolveHostExportDefaultSymbol(symbol: any, getHostSf: (fileName: string) => any | undefined): any {
    if (!symbol) return symbol;
    // Note: module symbols themselves (declarations = [SourceFile]) are NOT
    // redirected here — stock getSymbolAtLocation on a module specifier returns
    // the module symbol, and its SourceFile declaration produces the whole-file
    // definition span that downstream mappers rely on. Only degenerate
    // default-export *member* symbols (tsgo RPC loses their declaration chain)
    // are re-anchored to the host binder's ExportAssignment symbol.
    const memberName = (symbol.escapedName ?? symbol.name) as string | undefined;
    if (isModuleDefaultExportMemberName(memberName)) {
        const fileName = moduleSymbolSourceFileName(symbol.parent)
            ?? moduleDefaultExportDeclarationFileName(symbol);
        if (fileName) {
            const hostSym = hostDefaultExportSymbolForFile(fileName, getHostSf);
            if (hostSym) return hostSym;
        }
    }
    return symbol;
}
function resolveNameOnHostBoundAst(name: string, location: any): any | undefined {
    if (!location || typeof location.getStart !== "function") return undefined;
    const sf = location.getSourceFile?.();
    if (!sf?.__tnbHostBound) return undefined;
    if (location.kind === SyntaxKind.Identifier && location.text === name) {
        return getHostBoundSymbolAtLocation(location);
    }
    return undefined;
}
/** True when SF was host-parsed + binder-run (overlay brand or Soft-P′ soft-bind). */
function isHostParsedSourceFile(sf: any): boolean {
    return !!(sf && (sf.__tnbHostBound || sf.__tnbSoftBound));
}
function declarationNeedsHostRemap(decl: any): boolean {
    const sf = decl?.getSourceFile?.();
    // Soft-P′ soft-bound disk files are already host AST — no remap needed.
    return !!(sf && !isHostParsedSourceFile(sf));
}
/** Deepest host-parsed AST node containing `pos` (Language Service snapshot coords). */
function findHostNodeAtPosition(sf: any, pos: number): any | undefined {
    if (!isHostParsedSourceFile(sf) || typeof pos !== "number") return undefined;
    let best: any;
    function visit(node: any): void {
        // Full-span containment (pos..end), NOT getStart: declarations inside a
        // JSDoc comment (e.g. @import's ImportSpecifier) sit in leading trivia and
        // a trivia-skipping lower bound prunes them. jsDoc arrays are not visited
        // by forEachChild — walk them explicitly (mirrors getNodeAtPosition), and
        // walk them AFTER forEachChild so a deeper JSDoc hit wins over a shallow
        // trivia-spanning code child.
        if (pos < node.pos || pos >= node.end) return;
        best = node;
        ts.forEachChild(node, visit);
        if (Array.isArray(node.jsDoc)) for (const doc of node.jsDoc) visit(doc);
    }
    visit(sf);
    return best;
}
function findHostNodeAtLineCharacter(hostSf: any, remoteSf: any, pos: number): any | undefined {
    if (!isHostParsedSourceFile(hostSf) || !remoteSf || typeof pos !== "number") return undefined;
    try {
        const { line, character } = remoteSf.getLineAndCharacterOfPosition(pos);
        const hostPos = hostSf.getPositionOfLineAndCharacter(line, character);
        return findHostNodeAtPosition(hostSf, hostPos);
    } catch {
        return undefined;
    }
}
function findHostModuleScopedDeclaration(hostSf: any, escapedName: string): any | undefined {
    if (!isHostParsedSourceFile(hostSf) || !escapedName) return undefined;
    for (const stmt of hostSf.statements ?? []) {
        switch (stmt.kind) {
            case SyntaxKind.VariableStatement:
                for (const decl of stmt.declarationList?.declarations ?? []) {
                    const name = decl.name?.escapedName ?? decl.name?.text;
                    if (name === escapedName) return decl;
                }
                break;
            case SyntaxKind.FunctionDeclaration:
            case SyntaxKind.ClassDeclaration:
            case SyntaxKind.InterfaceDeclaration:
            case SyntaxKind.TypeAliasDeclaration:
            case SyntaxKind.EnumDeclaration:
                if ((stmt.name?.escapedName ?? stmt.name?.text) === escapedName) return stmt;
                break;
            case SyntaxKind.ExportDeclaration:
                for (const el of stmt.exportClause?.elements ?? []) {
                    const name = el.name?.escapedName ?? el.name?.text;
                    if (name === escapedName) return el;
                }
                break;
        }
    }
    return undefined;
}
function symbolMatchesMeaning(symbol: any, meaning: number): boolean {
    if (!symbol || !meaning) return false;
    const exportFlags = symbol.exportSymbol?.flags ?? 0;
    return (((symbol.flags ?? 0) | exportFlags) & meaning) !== 0;
}
function copyScopeSymbolsFromTable(table: any, meaning: number, out: Map<string, any>): void {
    if (!table) return;
    const add = (sym: any) => {
        if (!symbolMatchesMeaning(sym, meaning)) return;
        const id = sym.escapedName ?? sym.name;
        if (id && !out.has(String(id))) out.set(String(id), sym);
    };
    if (typeof table.forEach === "function") {
        table.forEach((sym: any) => add(sym));
        return;
    }
    if (typeof table.values === "function") {
        for (const sym of table.values()) add(sym);
    }
}
/**
 * Stock checker.copyLocallyVisibleExportSymbols: module exports are not all
 * in-scope identifiers. Exclude `default` and re-export aliases so the
 * `default` keyword completion (sortText 15) is not displaced by the module's
 * default-export symbol (property/export, sortText 11) — vue-script-global
 * completion parity witness.
 */
function isLocallyInvisibleModuleExportSymbol(symbol: any): boolean {
    // Used only while copying a module's exports table (stock
    // copyLocallyVisibleExportSymbols). Name `default` is always excluded
    // here — members of interfaces/classes go through copySymbols instead.
    const name = symbol?.escapedName ?? symbol?.name;
    if (name === "default") return true;
    for (const d of symbol?.declarations ?? []) {
        if (d?.kind === SyntaxKind.ExportSpecifier || d?.kind === SyntaxKind.NamespaceExport) {
            return true;
        }
    }
    return false;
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
function copyLocallyVisibleExportSymbolsFromTable(table: any, meaning: number, out: Map<string, any>): void {
    if (!table || !meaning) return;
    const add = (sym: any) => {
        if (isLocallyInvisibleModuleExportSymbol(sym)) return;
        if (!symbolMatchesMeaning(sym, meaning)) return;
        const id = sym.escapedName ?? sym.name;
        if (id && !out.has(String(id))) out.set(String(id), sym);
    };
    if (typeof table.forEach === "function") {
        table.forEach((sym: any) => add(sym));
        return;
    }
    if (typeof table.values === "function") {
        for (const sym of table.values()) add(sym);
    }
}
/**
 * bindSourceFile locals/exports walk for genuine host-only virtual files
 * (__tnbHostBound with no tsgo mirror). Real project files that are host-bound
 * for LS token walks still use the getSymbolsInScope RPC (globals via tsgo).
 */
function getHostSymbolsInScope(location: any, meaning: number): any[] {
    if (!location?.getSourceFile?.()?.__tnbHostBound) return [];
    if (location.flags & NodeFlags.InWithStatement) return [];
    const symbols = new Map<string, any>();
    let node = location;
    while (node) {
        if (node.locals) {
            copyScopeSymbolsFromTable(node.locals, meaning, symbols);
        }
        switch (node.kind) {
            case SyntaxKind.SourceFile: {
                const sf = node;
                if (sf.externalModuleIndicator || sf.commonJsModuleIndicator) {
                    // Stock: meaning & ModuleMember + copyLocallyVisibleExportSymbols.
                    copyLocallyVisibleExportSymbolsFromTable(
                        sf.symbol?.exports,
                        meaning & SymbolFlags.ModuleMember,
                        symbols,
                    );
                }
                break;
            }
            case SyntaxKind.ModuleDeclaration:
                copyLocallyVisibleExportSymbolsFromTable(
                    node.symbol?.exports,
                    meaning & SymbolFlags.ModuleMember,
                    symbols,
                );
                break;
            case SyntaxKind.EnumDeclaration:
                copyScopeSymbolsFromTable(node.symbol?.exports, meaning & SymbolFlags.EnumMember, symbols);
                break;
        }
        node = node.parent;
    }
    symbols.delete("this");
    return [...symbols.values()];
}
/** tsgo getSymbolsInScope can miss host-bound import bindings (e.g. type-only namespace aliases). */
function mergeHostLocalScopeSymbols(tsgoSymbols: any[], location: any, meaning: number): any[] {
    const sf = location?.getSourceFile?.();
    // Soft-P′ disk files use __tnbSoftBound; overlays use __tnbHostBound. Both are
    // host-parsed so declaration identity (=== sourceFile) must prefer host.
    if (!isHostParsedSourceFile(sf)) return tsgoSymbols;
    // getHostSymbolsInScope currently gates on __tnbHostBound; for soft-bound SFs
    // walk locals via the same binder tables when present.
    let hostLocals = getHostSymbolsInScope(location, meaning);
    if (!hostLocals.length && sf.__tnbSoftBound) {
        hostLocals = getHostSymbolsInScopeSoft(location, meaning);
    }
    if (!hostLocals.length) return tsgoSymbols;
    const hostLocalByName = new Map<string, any>();
    for (const sym of hostLocals) {
        const id = sym.escapedName ?? sym.name;
        if (!id) continue;
        const decls = sym.declarations ?? (sym.valueDeclaration ? [sym.valueDeclaration] : undefined);
        if (!decls?.some((d: any) => d.getSourceFile?.() === sf)) continue;
        hostLocalByName.set(String(id), sym);
    }
    if (!hostLocalByName.size) return tsgoSymbols;
    const seen = new Set<string>();
    const merged: any[] = [];
    // Prefer host binder identity for file-locals so stock
    // symbolHasDeclarationInSourceFile (===) assigns LocationPriority sortText.
    for (const sym of tsgoSymbols) {
        const id = sym.escapedName ?? sym.name;
        const key = id ? String(id) : "";
        const host = key ? hostLocalByName.get(key) : undefined;
        if (host) {
            if (!seen.has(key)) {
                merged.push(host);
                seen.add(key);
            }
            continue;
        }
        merged.push(sym);
        if (key) seen.add(key);
    }
    for (const [key, sym] of hostLocalByName) {
        if (seen.has(key)) continue;
        merged.unshift(sym);
        seen.add(key);
    }
    return merged;
}

/** Soft-bound SF local walk (same as host-bound, without __tnbHostBound gate). */
function getHostSymbolsInScopeSoft(location: any, meaning: number): any[] {
    const sf = location?.getSourceFile?.();
    if (!isHostParsedSourceFile(sf)) return [];
    if (location.flags & NodeFlags.InWithStatement) return [];
    const symbols = new Map<string, any>();
    let node = location;
    while (node) {
        if (node.locals) {
            copyScopeSymbolsFromTable(node.locals, meaning, symbols);
        }
        switch (node.kind) {
            case SyntaxKind.SourceFile: {
                if (sf.externalModuleIndicator || sf.commonJsModuleIndicator) {
                    copyLocallyVisibleExportSymbolsFromTable(
                        sf.symbol?.exports,
                        meaning & SymbolFlags.ModuleMember,
                        symbols,
                    );
                }
                break;
            }
            case SyntaxKind.ModuleDeclaration:
                copyLocallyVisibleExportSymbolsFromTable(
                    node.symbol?.exports,
                    meaning & SymbolFlags.ModuleMember,
                    symbols,
                );
                break;
            case SyntaxKind.EnumDeclaration:
                copyScopeSymbolsFromTable(node.symbol?.exports, meaning & SymbolFlags.EnumMember, symbols);
                break;
        }
        node = node.parent;
    }
    symbols.delete("this");
    return [...symbols.values()];
}
/** Lexical resolve on host-bound AST (mirrors checker.resolveEntityName for LS paths). */
function resolveEntityNameOnHostBoundAst(name: string, location: any, meaning: number): any | undefined {
    if (!location?.getSourceFile?.()?.__tnbHostBound || !name) return undefined;
    const escaped = String(name);
    let fallback: any;
    for (const sym of getHostSymbolsInScope(location, meaning)) {
        if (String(sym.escapedName ?? sym.name) !== escaped) continue;
        const isValueLocal = !!(sym.flags & (SymbolFlags.FunctionScopedVariable | SymbolFlags.BlockScopedVariable));
        if (isValueLocal) return sym;
        if (!fallback) fallback = sym;
    }
    return fallback;
}
function symbolFromHostDeclarationNode(decl: any): any | undefined {
    if (!decl?.getSourceFile?.()?.__tnbHostBound) return undefined;
    switch (decl.kind) {
        case SyntaxKind.VariableDeclaration:
        case SyntaxKind.FunctionDeclaration:
        case SyntaxKind.ClassDeclaration:
        case SyntaxKind.Parameter:
        case SyntaxKind.PropertyDeclaration:
        case SyntaxKind.MethodDeclaration:
        case SyntaxKind.EnumMember:
        case SyntaxKind.PropertyAssignment:
        case SyntaxKind.ShorthandPropertyAssignment:
        case SyntaxKind.BindingElement:
            return decl.symbol;
        case SyntaxKind.ImportSpecifier:
        case SyntaxKind.ExportSpecifier:
            if (decl.name) return getHostBoundSymbolAtLocation(decl.name);
            break;
    }
    if (decl.name?.kind === SyntaxKind.Identifier) {
        return getHostBoundSymbolAtLocation(decl.name);
    }
    return decl.symbol;
}
/** findAllReferences/rename compare symbols with ===; return host binder SymbolObject when possible. */
function canonicalizeSymbolToHostIdentity(symbol: any, getHostSf: (fileName: string) => any | undefined): any {
    if (!symbol || !isTsgoBridgeSymbol(symbol)) return symbol;
    // Property/type symbols keep tsgo identity (rename displayName from checker).
    const localFlags = SymbolFlags.FunctionScopedVariable | SymbolFlags.BlockScopedVariable | SymbolFlags.Alias;
    if (!((symbol.flags ?? 0) & localFlags)) return symbol;
    let decl: any;
    try { decl = symbol.valueDeclaration ?? symbol.declarations?.[0]; } catch { return symbol; }
    // A variable declared by a SourceFile is CommonJS's `module`/`exports`:
    // the host binder's symbol of that node is the file's module, not it.
    if (!decl || decl.kind === SyntaxKind.SourceFile) return symbol;
    const hostDecl = remapDeclarationToHost(decl, getHostSf);
    const hostSym = symbolFromHostDeclarationNode(hostDecl);
    return hostSym ?? symbol;
}
function remapDeclarationToHost(decl: any, getHostSf: (fileName: string) => any | undefined): any {
    if (!decl || !declarationNeedsHostRemap(decl)) return decl;
    if (decl.kind === SyntaxKind.SourceFile) {
        return getHostSf(decl.fileName) ?? decl;
    }
    const remoteSf = decl.getSourceFile?.();
    const fileName = remoteSf?.fileName;
    if (!fileName) return decl;
    const hostSf = getHostSf(fileName);
    if (!hostSf) return decl;
    const pos = decl.getStart?.(remoteSf);
    let hostNode = typeof pos === "number" ? findHostNodeAtPosition(hostSf, pos) : undefined;
    if (!hostNode && typeof pos === "number") {
        hostNode = findHostNodeAtLineCharacter(hostSf, remoteSf, pos);
    }
    if (!hostNode) {
        const name = decl.symbol?.escapedName ?? decl.symbol?.name
            ?? decl.name?.escapedName ?? decl.name?.text;
        if (name) hostNode = findHostModuleScopedDeclaration(hostSf, String(name));
    }
    if (!hostNode) return decl;
    // findHostNodeAtPosition returns the deepest node at pos. A declaration
    // whose getStart lands on a leading modifier resolves to that keyword
    // token (`export class C` → ExportKeyword), not the declaration. Climb to
    // the enclosing ancestor of the same kind as the remote declaration.
    // decl.kind is normalized to fork SyntaxKind by the RemoteNode hooks, but
    // accept the raw tsgo kind remap too in case a handle escaped them.
    const wantKind = decl.kind;
    const wantKindAlt = remapKind(decl.kind);
    if (hostNode.kind !== wantKind && hostNode.kind !== wantKindAlt) {
        for (let anc = hostNode.parent; anc && anc.kind !== SyntaxKind.SourceFile; anc = anc.parent) {
            if (anc.kind === wantKind || anc.kind === wantKindAlt) {
                hostNode = anc;
                break;
            }
        }
    }
    if (hostNode.kind === SyntaxKind.Identifier && hostNode.parent?.symbol?.declarations) {
        const parent = hostNode.parent;
        if (parent.name === hostNode || parent.propertyName === hostNode) {
            return parent;
        }
    }
    if (hostNode.kind !== wantKind && hostNode.kind !== wantKindAlt) {
        // Full-span matching (trivia-aware) can surface a wrong-kind node when the
        // declaration position lies in a comment/string with no real AST child. A
        // mismatched "declaration" corrupts scope walks — prefer no remap.
        return decl;
    }
    return hostNode;
}
/** tsgo RemoteSourceFile declarations → host bindSourceFile nodes for LS navigation. */
/** Install a getter returning a fixed value, in isolation. The getter's V8
 * context holds only `value` and chains to the module frame — a getter
 * created inside a helper whose frame also references generation-scoped
 * callbacks (e.g. remapSymbolDeclarationsToHost's getHostSf) would pin that
 * whole generation island through the context chain for as long as `obj`
 * lives, and registry-memoized symbols outlive their birth generation
 * (projects are cached across program generations). */
function defineValueGetter(obj: any, prop: string, value: any): boolean {
    try {
        Object.defineProperty(obj, prop, {
            configurable: true,
            enumerable: true,
            get() { return value; },
        });
        return true;
    } catch { return false; }
}

function remapSymbolDeclarationsToHost(symbol: any, getHostSf: (fileName: string) => any | undefined): any {
    if (!symbol) return symbol;
    // Hydrate bridge symbols; findAllReferences/rename read valueDeclaration on the
    // shorthand-property fallback path even when declarations[] is empty.
    let valDecl: any;
    try { valDecl = symbol.valueDeclaration; } catch { valDecl = undefined; }
    if (valDecl) {
        const mappedVal = remapDeclarationToHost(valDecl, getHostSf);
        if (mappedVal !== valDecl) {
            try { symbol.valueDeclaration = mappedVal; }
            catch {
                defineValueGetter(symbol, "valueDeclaration", mappedVal);
            }
        }
    }
    let decls: readonly any[];
    try { decls = symbol.declarations; } catch { return symbol; }
    if (!decls?.length) return symbol;
    let changed = false;
    const mapped = symbol.declarations.map((decl: any) => {
        const next = remapDeclarationToHost(decl, getHostSf);
        if (_traceSymEnabled) {
            traceSym(
                `remapSymbolDeclarationsToHost sym=${traceSymSymbol(symbol)} declKind=${traceSymKind(decl?.kind)} `
                + `declFile=${decl?.getSourceFile?.()?.fileName} mapped=${next !== decl} `
                + `nextKind=${traceSymKind(next?.kind)} nextHostBound=${!!next?.getSourceFile?.()?.__tnbHostBound}`,
            );
        }
        if (next !== decl) changed = true;
        return next;
    });
    if (!changed) return symbol;
    try {
        symbol.declarations = mapped;
    } catch {
        // tsgo symbol objects may be read-only; best-effort only.
    }
    try {
        if (symbol.declarations !== mapped) {
            defineValueGetter(symbol, "declarations", mapped);
        }
    } catch {
        // read-only symbol object; best-effort only.
    }
    return symbol;
}
/**
 * True for external-module symbols: stock `isExternalModuleSymbol` requires
 * Module flags and an escapedName that starts with `"`.
 */
function isExternalModuleLikeSymbol(sym: any): boolean {
    if (!sym || !((sym.flags ?? 0) & SymbolFlags.Module)) return false;
    const name = String(sym.escapedName ?? sym.name ?? "");
    return name.length > 0 && name.charCodeAt(0) === 0x22; /* " */
}

function hostModuleSymbolFromSourceFileName(
    fileName: string | undefined,
    getHostSf: (fileName: string) => any | undefined,
): any | undefined {
    if (!fileName) return undefined;
    const hostSf = getHostSf(fileName);
    if (hostSf?.symbol && isExternalModuleLikeSymbol(hostSf.symbol)) return hostSf.symbol;
    return undefined;
}

/**
 * Climb to an enclosing `declare module "X"` / augmentation. Ambient exports
 * (e.g. `GlobalComponents` under `"vue"`) must parent to that module — not
 * the containing SourceFile's file-path module.
 */
function enclosingStringAmbientModuleSymbol(node: any): any | undefined {
    for (let cur = node; cur; cur = cur.parent) {
        if (cur.kind === SyntaxKind.ModuleDeclaration) {
            const name = cur.name;
            if (name && name.kind === SyntaxKind.StringLiteral) {
                const modSym = cur.symbol;
                if (modSym && isExternalModuleLikeSymbol(modSym)) return modSym;
                // Binder may lag; synthesize nothing — fall through to file.
                if (modSym) return modSym;
            }
        }
        if (cur.kind === SyntaxKind.SourceFile) break;
    }
    return undefined;
}

function externalModuleEscapedName(sym: any): string {
    return String(sym?.escapedName ?? sym?.name ?? "");
}

/** True when two external-module symbols name the same logical module. */
function sameExternalModuleIdentity(a: any, b: any): boolean {
    if (!a || !b) return false;
    if (a === b) return true;
    if (a.id != null && b.id != null && a.id === b.id) return true;
    const an = externalModuleEscapedName(a);
    const bn = externalModuleEscapedName(b);
    return an.length > 0 && an === bn;
}

/** Top-level `declare module "X"` scan; statements decode without a parent climb. */
function sourceFileStatementsHaveStringAmbientModule(sf: any): boolean {
    try {
        for (const s of sf?.statements ?? []) {
            if (s?.kind === SyntaxKind.ModuleDeclaration && s.name?.kind === SyntaxKind.StringLiteral) return true;
        }
        return false;
    }
    catch { return true; } // fail open — keep the climb
}
// "File contains a string ambient module" memo. node_modules declarations are
// path-keyed (content-stable in a session; the client's SourceFileCache reuses their
// decoded objects on the same assumption). Everything else keys on the
// SourceFile object so edited project files can never serve a stale flag.
const _stringAmbientByPath = new Map<string, boolean>();
const _stringAmbientBySf = new WeakMap<object, boolean>();

/**
 * Resolve the exporting module's host symbol from a symbol's declarations.
 * Prefer enclosing string ambient modules over the containing SourceFile
 * (augmentation parents are `"vue"`, not `"…/fixture.vue"`). Falls back to
 * escapedName path forms for bare module symbols whose declarations are remote.
 */
function resolveHostExternalModuleSymbol(
    symbol: any,
    getHostSf: (fileName: string) => any | undefined,
): any | undefined {
    if (!symbol) return undefined;
    try {
        const decls: readonly any[] | undefined = symbol.declarations;
        if (decls?.length) {
            for (const d of decls) {
                // Bridge NodeHandles carry their file path on the wire. Use it
                // to gate the remote work: resolving a remote node's SourceFile
                // or climbing .parent decodes ancestor nodes one by one, and
                // refineNavSymbol funnels ~2k scope symbols through here per
                // completion keystroke.
                const wireRaw = d?.kind !== SyntaxKind.SourceFile ? (d?.path ?? d?.fileName) : undefined;
                if (typeof wireRaw === "string" && wireRaw.length) {
                    const wirePath = wireFileNameToHost(wireRaw);
                    if (isHostLibFile(wirePath) || isBundledLibPath(wirePath) || wireRaw.includes("bundled://")) {
                        // Default-lib declaration: default libs contain no
                        // string ambient modules and are never host-parsed.
                        continue;
                    }
                    const isNm = wirePath.includes("/node_modules/");
                    let sfLazy: any;
                    let hasAmbient = isNm ? _stringAmbientByPath.get(wirePath) : undefined;
                    if (hasAmbient === undefined) {
                        sfLazy = d?.getSourceFile?.();
                        if (!isNm && sfLazy) hasAmbient = _stringAmbientBySf.get(sfLazy);
                        if (hasAmbient === undefined) {
                            hasAmbient = sfLazy ? sourceFileStatementsHaveStringAmbientModule(sfLazy) : true;
                            if (sfLazy) {
                                if (isNm) _stringAmbientByPath.set(wirePath, hasAmbient);
                                else _stringAmbientBySf.set(sfLazy, hasAmbient);
                            }
                        }
                    }
                    if (hasAmbient) {
                        const ambient = enclosingStringAmbientModuleSymbol(d);
                        if (ambient && isExternalModuleLikeSymbol(ambient)) return ambient;
                    }
                    // Host lookup must use the SourceFile's own fileName: the
                    // wire path is a canonical (lowercased on case-insensitive
                    // hosts) tsgo path, which misses the host's script table
                    // and re-parses the file under a duplicate identity.
                    sfLazy ??= d?.getSourceFile?.();
                    const hostMod = hostModuleSymbolFromSourceFileName(sfLazy?.fileName, getHostSf);
                    if (hostMod) return hostMod;
                    if (sfLazy?.symbol && isExternalModuleLikeSymbol(sfLazy.symbol)) return sfLazy.symbol;
                    continue;
                }
                const ambient = enclosingStringAmbientModuleSymbol(d);
                if (ambient && isExternalModuleLikeSymbol(ambient)) return ambient;
                const sf = d?.kind === SyntaxKind.SourceFile ? d : d?.getSourceFile?.();
                const hostMod = hostModuleSymbolFromSourceFileName(sf?.fileName, getHostSf);
                if (hostMod) return hostMod;
                if (sf?.symbol && isExternalModuleLikeSymbol(sf.symbol)) return sf.symbol;
            }
        }
    }
    catch { /* best-effort */ }
    if (isExternalModuleLikeSymbol(symbol)) {
        const raw = String(symbol.escapedName ?? symbol.name ?? "");
        if (raw.length >= 2 && raw.charCodeAt(0) === 0x22 && raw.charCodeAt(raw.length - 1) === 0x22) {
            const bare = raw.slice(1, -1);
            // Package / ambient names (`"vue"`) are not disk paths — do not
            // invent host file modules for them.
            if (!bare.includes("/") && !bare.includes("\\") && !/\.(ts|tsx|js|jsx|mts|cts|d\.ts)$/.test(bare)) {
                return undefined;
            }
            for (const candidate of [bare, bare + ".ts", bare + ".tsx", bare + ".d.ts", bare + ".js", bare + ".jsx"]) {
                const hostMod = hostModuleSymbolFromSourceFileName(candidate, getHostSf);
                if (hostMod) return hostMod;
            }
        }
    }
    return undefined;
}

/**
 * True when a declaration is itself an export form or carries the Export
 * modifier — stock `getImportOrExportSymbol` uses the same signals.
 */
function declarationHasExportModifier(decl: any): boolean {
    if (!decl) return false;
    const kind = decl.kind;
    if (
        kind === SyntaxKind.ExportSpecifier
        || kind === SyntaxKind.ExportAssignment
        || kind === SyntaxKind.NamespaceExport
        || kind === SyntaxKind.ExportDeclaration
    ) {
        return true;
    }
    try {
        if (typeof (ts as any).hasSyntacticModifier === "function"
            && (ts as any).hasSyntacticModifier(decl, ModifierFlags.Export)) {
            return true;
        }
    }
    catch { /* best-effort */ }
    const mods = decl.modifiers;
    if (mods) {
        for (const m of mods) {
            if (m.kind === SyntaxKind.ExportKeyword) return true;
        }
    }
    const cached = decl.modifierFlagsCache;
    if (typeof cached === "number" && (cached & ModifierFlags.Export)) return true;
    return false;
}

/** True when `symbol` is the (or the local side of the) export named in `moduleSym.exports`. */
function symbolIsInModuleExportsTable(moduleSym: any, symbol: any): boolean {
    if (!moduleSym?.exports || !symbol) return false;
    const key = symbol.escapedName ?? symbol.name;
    if (key == null || key === "") return false;
    let entry: any;
    try {
        entry = typeof moduleSym.exports.get === "function" ? moduleSym.exports.get(key) : undefined;
    }
    catch { return false; }
    if (!entry) return false;
    if (entry === symbol) return true;
    const es = symbol.exportSymbol;
    if (es && typeof es === "object" && es === entry) return true;
    if (entry.exportSymbol === symbol) return true;
    if (entry.id != null && symbol.id != null && entry.id === symbol.id) return true;
    return false;
}

/**
 * Narrowed S′ gate: only module exports get parent forced to the external
 * module symbol. Properties / locals keep stock parents (`__type`, `__object`,
 * class/interface containers) so rename fullDisplayName stays correct.
 */
function isModuleExportForParentRewrite(symbol: any, moduleSym: any | undefined): boolean {
    const es = symbol.exportSymbol;
    if (es && typeof es === "object") return true;
    for (const decl of symbol.declarations ?? []) {
        if (declarationHasExportModifier(decl)) return true;
    }
    if (moduleSym && symbolIsInModuleExportsTable(moduleSym, symbol)) return true;
    return false;
}

/**
 * Package / ambient module names (`"vue"`) vs file-path modules
 * (`"…/fixture.vue"`). Used to allow correcting mistaken Soft-P′ parents for
 * `declare module` augmentations without permitting the reverse rewrite.
 */
function isPackageAmbientModuleName(escaped: string): boolean {
    if (escaped.length < 3 || escaped.charCodeAt(0) !== 0x22 /* " */) return false;
    const bare = escaped.charCodeAt(escaped.length - 1) === 0x22
        ? escaped.slice(1, -1)
        : escaped.slice(1);
    return !!bare && !bare.includes("/") && !bare.includes("\\")
        && !/\.(ts|tsx|js|jsx|mts|cts|d\.ts|vue)$/i.test(bare);
}

function isFilePathModuleName(escaped: string): boolean {
    if (!escaped) return false;
    const bare = escaped.charCodeAt(0) === 0x22 && escaped.charCodeAt(escaped.length - 1) === 0x22
        ? escaped.slice(1, -1)
        : escaped;
    return bare.includes("/") || bare.includes("\\")
        || /\.(ts|tsx|js|jsx|mts|cts|d\.ts|vue)$/i.test(bare);
}

/**
 * May we set `symbol.parent = moduleSym`?
 * - Non-module parents (`__type` / `__object` / class / interface): never.
 * - Existing external-module parent: only same-identity host canonicalize
 *   (`"vue"` must not become `"…/fixture.vue"`), except correcting a file-path
 *   parent up to an enclosing package ambient (`GlobalComponents` under
 *   `declare module 'vue'`).
 * - Otherwise only true module exports (see isModuleExportForParentRewrite).
 */
function mayRewriteSymbolParentToModule(symbol: any, moduleSym: any): boolean {
    if (!moduleSym || !isModuleExportForParentRewrite(symbol, moduleSym)) return false;
    const parent = symbolOwnSealedParent(symbol);
    if (parent && typeof parent === "object") {
        if (!isExternalModuleLikeSymbol(parent)) return false;
        if (!sameExternalModuleIdentity(parent, moduleSym)) {
            // Augmentation exports must parent to `"vue"`, not the host .vue SF
            // module. Soft-P′ / bind order sometimes stamps the file module first.
            if (
                !(
                    isPackageAmbientModuleName(externalModuleEscapedName(moduleSym))
                    && isFilePathModuleName(externalModuleEscapedName(parent))
                )
            ) {
                return false;
            }
        }
    }
    return true;
}

/**
 * S′: restore stock invariants that `importTracker.getExportInfo` / FAR
 * `searchForImportsOfExport` rely on:
 * - `symbol.exportSymbol` must be an object or undefined (NOT a numeric wire handle —
 *   a truthy number makes getImportOrExportSymbol call getExportInfo(number) → fail).
 * - exported symbol's `.parent` must be the external module symbol, and that
 *   identity must match `getSymbolAtLocation(moduleSpecifier)` (prefer host `sf.symbol`).
 * Parent rewrite is gated: only true module exports; never overwrite non-module
 * containers; never replace an ambient module parent with a different module.
 */
function ensureExportedSymbolModuleParent(
    symbol: any,
    getHostSf: (fileName: string) => any | undefined,
): any {
    if (!symbol) return symbol;

    // Numeric wire handle: resolve via getExportSymbol() or clear so stock
    // falls through to the hasSyntacticModifier(Export) path on `symbol` itself.
    const rawExport = symbol.exportSymbol;
    if (typeof rawExport === "number") {
        let resolved: any;
        try {
            if (typeof symbol.getExportSymbol === "function") resolved = symbol.getExportSymbol();
        }
        catch { resolved = undefined; }
        const value = resolved && typeof resolved === "object" ? resolved : undefined;
        // Class-field `exportSymbol: number` must be deleted before redefine;
        // a failed defineProperty leaves a truthy number and S′ stays broken.
        try { delete (symbol as any).exportSymbol; } catch { /* best-effort */ }
        try {
            Object.defineProperty(symbol, "exportSymbol", {
                value,
                configurable: true,
                enumerable: true,
                writable: true,
            });
        }
        catch {
            try { symbol.exportSymbol = value; } catch { /* read-only */ }
        }
        // If the field is still a number, S′ wiring cannot help this symbol —
        // callers should prefer host binder identity when available.
        if (typeof symbol.exportSymbol === "number") {
            if (_traceSymEnabled) {
                traceSym(`ensureExportedSymbolModuleParent exportSymbol-still-number id=${symbol.id}`);
            }
        }
    }

    const exportSymObj = (() => {
        const es = symbol.exportSymbol;
        return es && typeof es === "object" ? es : undefined;
    })();

    let moduleSym =
        resolveHostExternalModuleSymbol(symbol, getHostSf)
        ?? resolveHostExternalModuleSymbol(exportSymObj, getHostSf);
    if (!moduleSym) {
        const parent = symbolOwnSealedParent(symbol) ?? (exportSymObj ? symbolOwnSealedParent(exportSymObj) : undefined);
        if (parent && isExternalModuleLikeSymbol(parent)) {
            moduleSym = resolveHostExternalModuleSymbol(parent, getHostSf) ?? parent;
        }
    }

    if (moduleSym && mayRewriteSymbolParentToModule(symbol, moduleSym)) {
        try {
            Object.defineProperty(symbol, "parent", { value: moduleSym, configurable: true });
        }
        catch { /* best-effort */ }
        if (exportSymObj && mayRewriteSymbolParentToModule(exportSymObj, moduleSym)) {
            try {
                Object.defineProperty(exportSymObj, "parent", { value: moduleSym, configurable: true });
            }
            catch { /* best-effort */ }
        }
    }

    // Module symbols themselves (module-specifier lookups): canonicalize to
    // host sf.symbol so getSymbolId matches exportSymbol.parent. Ambient /
    // package names must not be remapped onto an unrelated file module.
    if (isExternalModuleLikeSymbol(symbol)) {
        const hostMod = resolveHostExternalModuleSymbol(symbol, getHostSf);
        if (hostMod && hostMod !== symbol && sameExternalModuleIdentity(symbol, hostMod)) {
            mergeAmbientModuleDeclarationsIntoHostModule(symbol, hostMod);
            return hostMod;
        }
    }

    return symbol;
}

/**
 * Stock's checker merges `declare module "X"` augmentations into the module
 * symbol's declarations; FAR's getReferencedSymbolsForModule then highlights
 * each augmentation name literal (references/documentHighlights on any 'vue'
 * module string) and definition lists the augmentation beside the module
 * file. The tsgo module symbol carries the augmentation ModuleDeclaration,
 * but canonicalizing to the host sf.symbol drops it (the host binder bound
 * the module file alone). Re-attach the host-mapped augmentation declarations
 * so FAR/definition see them — declarations arrive here already remapped by
 * remapSymbolDeclarationsToHost; skip any that stayed remote.
 */
function mergeAmbientModuleDeclarationsIntoHostModule(fromSymbol: any, hostMod: any): void {
    let decls: readonly any[] | undefined;
    try { decls = fromSymbol?.declarations; } catch { return; }
    if (!decls?.length) return;
    let hostDecls: any[] | undefined;
    try { hostDecls = hostMod?.declarations; } catch { return; }
    if (!Array.isArray(hostDecls)) return;
    for (const decl of decls) {
        if (decl?.kind !== SyntaxKind.ModuleDeclaration) continue;
        if (declarationNeedsHostRemap(decl)) continue; // still remote — not host-navigable
        if (!decl.name) continue;
        if (hostDecls.includes(decl)) continue;
        try { hostDecls.push(decl); } catch { return; }
    }
}

function refineHostNavigationSymbol(symbol: any, getHostSf: (fileName: string) => any | undefined): any {
    if (!symbol) return symbol;
    let refined = resolveHostExportDefaultSymbol(symbol, getHostSf);
    refined = remapSymbolDeclarationsToHost(refined, getHostSf);
    refined = canonicalizeSymbolToHostIdentity(refined, getHostSf);
    refined = ensureExportedSymbolModuleParent(refined, getHostSf);
    return refined;
}

/**
 * Stock's binder always fills ExportSpecifier.symbol. RemoteNode-backed disk
 * declaration files do not have binder fields, but stock FAR reads that field
 * directly while following a re-export. Materialize the specifier's own symbol
 * so the stock services walk sees the same contract: the checker answers it at
 * `name`; at `propertyName` it answers the aliased target, so a lookup that
 * arrives there resolves `name` instead.
 */
function attachResolvedExportSpecifierSymbol(node: any, symbol: any, resolveName: (name: any) => any): any {
    const parent = node?.parent;
    if (
        symbol && node?.kind === SyntaxKind.Identifier
        && parent?.kind === SyntaxKind.ExportSpecifier
        && (parent.name === node || parent.propertyName === node)
        && parent.symbol === undefined
    ) {
        parent.symbol = parent.name === node ? symbol : resolveName(parent.name);
    }
    return symbol;
}

function isCrossFileImportExportName(node: any): boolean {
    const parent = node?.parent;
    if (!parent) return false;
    return (
        (parent.kind === SyntaxKind.ImportSpecifier && parent.name === node)
        || (parent.kind === SyntaxKind.ExportSpecifier && parent.name === node)
        || (parent.kind === SyntaxKind.ImportClause && parent.name === node)
    );
}
/** Symbol from host-bound AST when tsgo position RPC misses (LS path). */
function getHostBoundSymbolAtLocation(node: any): any | undefined {
    const sf = node?.getSourceFile?.();
    if (!sf?.__tnbHostBound) return undefined;
    const parent = node.parent;
    if (parent) {
        switch (parent.kind) {
            case SyntaxKind.ImportSpecifier:
            case SyntaxKind.ExportSpecifier:
            case SyntaxKind.ImportClause:
            case SyntaxKind.BindingElement:
            case SyntaxKind.VariableDeclaration:
            case SyntaxKind.FunctionDeclaration:
            case SyntaxKind.ClassDeclaration:
            case SyntaxKind.InterfaceDeclaration:
            case SyntaxKind.TypeAliasDeclaration:
            case SyntaxKind.EnumDeclaration:
            case SyntaxKind.ModuleDeclaration:
            case SyntaxKind.TypeParameter:
            case SyntaxKind.Parameter:
            case SyntaxKind.PropertyDeclaration:
            case SyntaxKind.MethodDeclaration:
            case SyntaxKind.PropertyAssignment:
            case SyntaxKind.ShorthandPropertyAssignment:
                // BindingElement propertyName (`{ prop: local }`): stock
                // getSymbolAtLocation resolves the *property* symbol of the
                // destructured type, not the local binding. The host binder only
                // has the local (`parent.symbol`); defer to the tsgo RPC path.
                if (parent.kind === SyntaxKind.BindingElement && parent.propertyName === node) {
                    if (_traceSymEnabled) {
                        traceSym(
                            `getHostBoundSymbolAtLocation binding-element-propertyName defer-to-rpc `
                            + `nodeText=${JSON.stringify(traceSymNodeText(node, sf))}`,
                        );
                    }
                    return undefined;
                }
                // Import/ExportSpecifier propertyName (`{ default as X }` /
                // `{ x as y }`): stock resolves the *immediate aliased* export
                // symbol in the source module (checker.getSymbolAtLocation →
                // getImmediateAliasedSymbol), not the local alias — refs stay
                // empty in-file (sim-nav #5067 highlights-extra). Defer to the
                // tsgo RPC path, which mirrors that resolution.
                if (
                    (parent.kind === SyntaxKind.ImportSpecifier || parent.kind === SyntaxKind.ExportSpecifier)
                    && parent.propertyName === node
                ) {
                    return undefined;
                }
                if (parent.name === node || parent.propertyName === node) {
                    return ensureSymbolContextualDocCompat(parent.symbol ?? node.symbol);
                }
                break;
            case SyntaxKind.PropertyAccessExpression:
                if (parent.name === node) return ensureSymbolContextualDocCompat(parent.symbol);
                break;
            case SyntaxKind.ElementAccessExpression:
                if (parent.argumentExpression === node) return ensureSymbolContextualDocCompat(parent.symbol);
                break;
            case SyntaxKind.EnumMember:
                if (parent.name === node) return ensureSymbolContextualDocCompat(parent.symbol);
                break;
        }
    }
    // Stock checker.getSymbolAtLocation: after declaration-name handling
    // (parent.name === node above ≈ isDeclarationNameOrImportPropertyName),
    // the switch only resolves EntityName / this / super / meta / jsx-ns
    // shapes; default → undefined. Unconditionally returning node.symbol
    // here falsely surfaces binder symbols on TypeLiteral (__type) and
    // VariableDeclaration (binding) when the caret sits past `]` — stock
    // quickinfo stays empty, TNB reported success. Gate on the same shapes
    // stock's switch enters; everything else lets cache/RPC decide.
    switch (node.kind) {
        case SyntaxKind.Identifier:
        case SyntaxKind.PrivateIdentifier:
        case SyntaxKind.PropertyAccessExpression:
        case SyntaxKind.QualifiedName:
        case SyntaxKind.ThisKeyword:
        case SyntaxKind.SuperKeyword:
        case SyntaxKind.ThisType:
        case SyntaxKind.MetaProperty:
        case SyntaxKind.JsxNamespacedName:
            return ensureSymbolContextualDocCompat(node.symbol);
        default:
            return undefined;
    }
}
/** ScriptKind for LS parse — host.getScriptKind is SSOT for snapshot overlays. */
function resolveLanguageServiceScriptKind(
    host: any,
    requestFileName: string,
    hostFileName: string,
    fromHostSnapshot = false,
): number {
    const fromHost = host?.getScriptKind?.(requestFileName) ?? host?.getScriptKind?.(hostFileName);
    if (fromHost === ts.ScriptKind.TS || fromHost === ts.ScriptKind.TSX
        || fromHost === ts.ScriptKind.JS || fromHost === ts.ScriptKind.JSX) {
        return fromHost;
    }
    if (fromHostSnapshot) {
        // Snapshot text is embedded TS; host may report Unknown/Deferred for .vue paths.
        return ts.ScriptKind.TS;
    }
    return inferScriptKind(hostFileName);
}
/** Host text differs from disk (or disk lacks the file) — see planOverlayPush. */
function shouldSendHostOverlay(fileName: string, hostText: string): boolean {
    if (!isOverlayCandidatePath(fileName)) return false;
    if (!fileExistsOnDisk(fileName)) return true;
    const disk = readDiskTextForOverlayCompare(fileName);
    return disk !== hostText;
}
// A relation error's elaboration crosses as `messageChain`: the head's
// messageText becomes stock's DiagnosticMessageChain with the chain as `next`.
function convertTsgoMessageChain(d: any): any {
    return { messageText: d.text, category: d.category, code: d.code, next: d.messageChain?.length ? d.messageChain.map(convertTsgoMessageChain) : undefined };
}
function convertTsgoDiagnostic(d: any, getSourceFile: (fileName: string) => any): any {
    return {
        file: d.fileName ? getSourceFile(wireFileNameToHost(d.fileName)) : undefined,
        start: d.pos,
        length: (d.end ?? d.pos) - d.pos,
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
    let sf = d.file;
    if (!isHostParsedSourceFile(sf)) {
        // Diagnostic file stubs are lightweight skeletons (no AST). The span
        // check needs the host-parsed AST — resolve it from the live program
        // (same lookup refineNavSymbol's getHostBoundSf falls back to).
        sf = (_hostProgramRef as any)?.getSourceFile?.(d.file.fileName);
        if (!isHostParsedSourceFile(sf)) return;
    }
    let el: any = findHostNodeAtPosition(sf, d.start);
    while (el && el.kind !== SyntaxKind.BindingElement) el = el.parent;
    if (!el) return;
    const name = el.name;
    if (!name || name.getStart(sf) !== d.start || name.getEnd() !== d.start + d.length) return;
    const pattern = el.parent;
    if (!pattern || pattern.kind !== SyntaxKind.ObjectBindingPattern) return;
    if ((pattern.elements?.length ?? 0) !== 1 || pattern.elements[0] !== el) return;
    const varDecl = pattern.parent;
    const list = varDecl?.parent;
    if (varDecl?.kind !== SyntaxKind.VariableDeclaration || list?.kind !== SyntaxKind.VariableDeclarationList) return;
    if (list.declarations?.length !== 1) return;
    d.start = pattern.getStart(sf);
    d.length = pattern.getEnd() - d.start;
}
function mapTsgoDiagnostics(raw: readonly any[] | undefined, getSourceFile: (fileName: string) => any): readonly any[] {
    if (!raw?.length) return [];
    return raw.map(d => {
        const converted = convertTsgoDiagnostic(d, getSourceFile);
        try { rollUpUnusedBindingPatternDiagnostic(converted); } catch { /* best-effort span parity */ }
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
/**
 * ts.extensionFromPath Debug-fails on extra extensions ("File x.vue has
 * unknown extension") — the thin program resolves .vue module specifiers, so
 * it must compute the extension field without tripping that assert. Extra
 * extensions hold embedded TS (resolveLanguageServiceScriptKind reports them
 * as TS), so Extension.Ts is their honest value.
 */
function extensionFromPathOrTs(fileName: string): any {
    const dot = fileName.lastIndexOf(".");
    if (dot >= 0 && BUILTIN_SCRIPT_EXTENSIONS.has(fileName.slice(dot).toLowerCase())) {
        return ts.extensionFromPath(fileName);
    }
    return ts.Extension.Ts;
}
/**
 * Builds the `extraFileExtensions` field sent with tsgo snapshots.
 *
 * `runTsc` (@volar/typescript) registers language-plugin extensions where
 * stock computes its input extensions, `getSupportedExtensions` — by wrapping
 * the function (2.4.32+) or by editing the tables it returns (earlier) —
 * including extensions used only by imported files: stock lets the host's
 * module resolution reach those, tsgo resolves only extensions it is given.
 * Scanning `fileNames` registers nonstandard root extensions for hosts that
 * register none.
 */
function collectExtraFileExtensions(fileNames: Iterable<string>, options: any): any[] | undefined {
    // Explicit opt-out in tsconfig must be respected (tsgo mirrors this).
    if (options?.allowArbitraryExtensions === false) return undefined;
    const builtin = BUILTIN_SCRIPT_EXTENSIONS;
    const exts = new Set<string>();
    for (const extension of ts.flatten(ts.getSupportedExtensions(options))) {
        const ext = extension.toLowerCase();
        // Declaration extensions (.d.ts / .d.cts / .d.mts) are builtin script
        // extensions in declaration form, not "arbitrary" extensions — normalize
        // to their base before the builtin check so a plain-.ts host does not
        // spuriously inject allowArbitraryExtensions.
        const base = ext.startsWith(".d.") ? ext.slice(2) : ext;
        if (!builtin.has(base)) exts.add(ext);
    }
    for (const fn of fileNames) {
        if (typeof fn !== "string") continue;
        const dot = fn.lastIndexOf(".");
        if (dot < 0) continue;
        const ext = fn.slice(dot).toLowerCase();
        if (!builtin.has(ext)) exts.add(ext);
    }
    if (!exts.size) return undefined;
    // ScriptKind.Deferred — include extension in all project contexts.
    return [...exts].map(extension => ({ extension, scriptKind: 7 }));
}
function _maybePrintStats(): void {
    if (_stats.printed) return;
    _stats.printed = true;
    const topRpc = [...rpcProfile.byMethod.entries()]
        .sort((a, b) => b[1].ms - a[1].ms)
        .slice(0, 5)
        .map(([m, v]) => `${m}=${v.count}/${v.ms.toFixed(0)}ms`)
        .join(" ");
    process.stderr.write(
        `[tsgo-profile] projectsLoaded=${_stats.projectsLoaded} projectLoadMs=${_stats.projectLoadMs}` +
        ` parentSet=${_stats.parentSetFiles}/${_stats.parentSetMs.toFixed(0)}ms` +
        ` queries=${_stats.queryCount} queryMs=${_stats.queryMs.toFixed(0)}` +
        ` getType=${_stats.getTypeCount}/${_stats.getTypeMs.toFixed(0)}ms` +
        ` getSym=${_stats.getSymCount}/${_stats.getSymMs.toFixed(0)}ms` +
        ` symHit=${_stats.getSymHitCount} symRpc=${_stats.getSymRpcCount}` +
        ` indexBuild=${_stats.indexBuildCount}/${_stats.indexBuildMs.toFixed(0)}ms` +
        ` rpc=${rpcProfile.count}/${rpcProfile.ms.toFixed(0)}ms` +
        ` getSourceFileRpc=${guardStats.getSourceFileRpcCount}` +
        (topRpc ? ` topRpc={${topRpc}}` : "") +
        `\n`,
    );
}
if (process.env.TSGO_PROFILE === "1") {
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
 * Canonical program path key — mirrors tsgo client `toPath` from initialize()
 * EXACTLY: case-fold only when the host is case-insensitive, no normalization.
 * tsgo keys the client's SourceFileCache / fileInfos with this rule; adding normalize()
 * here would diverge from tsgo. Callers MUST pass a resolveHostFileName-
 * normalized (absolute, forward-slash) host name so the key is format-stable
 * across every materialization of the same logical file.
 */
function canonicalSourceFilePath(filePath: string): string {
    return _tsgoUseCaseSensitive ? filePath : filePath.toLowerCase();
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
//   • fork enums — the runtime enum objects on the `ts` namespace. The fork
//     compiles with preserveConstEnums, so SyntaxKind/NodeFlags/ObjectFlags
//     exist as name→value objects (the same objects Debug.format* reads);
//   • tsgo enums — the client package's generated enum modules (enums/*).

// Lazily-required tsgo enum objects (the client package's enums/). Resolved from the
// vendored copy under vendor/native-preview/.
let _tsgoEnums: { SyntaxKind: any; NodeFlags: any; ObjectFlags: any; SignatureFlags: any; CheckFlags: any } | undefined;
function loadTsgoEnums(): { SyntaxKind: any; NodeFlags: any; ObjectFlags: any; SignatureFlags: any; CheckFlags: any } {
    if (_tsgoEnums) return _tsgoEnums;
    const path = require("path") as typeof import("path");
    const enumsDir = path.join(getNativePreviewDir(), "enums");
    const load = (file: string, name: string) => require(path.join(enumsDir, file))[name];
    _tsgoEnums = {
        SyntaxKind: load("syntaxKind.js", "SyntaxKind"),
        NodeFlags: load("nodeFlags.js", "NodeFlags"),
        ObjectFlags: load("objectFlags.js", "ObjectFlags"),
        SignatureFlags: load("signatureFlags.js", "SignatureFlags"),
        CheckFlags: load("checkFlags.js", "CheckFlags"),
    };
    return _tsgoEnums;
}

// Forward (name→value) numeric entries of a runtime enum object, in declaration
// order. A transpiled numeric enum also carries reverse (value→name) entries;
// the `typeof v === "number"` filter keeps only the forward ones, and
// non-integer string keys preserve insertion (declaration) order, so the FIRST
// name seen for a value is the canonical member.
function enumForwardEntries(enumObj: any): Array<[string, number]> {
    const out: Array<[string, number]> = [];
    if (!enumObj) return out;
    for (const name in enumObj) {
        const v = enumObj[name];
        if (typeof v === "number") out.push([name, v]);
    }
    return out;
}

const _isPow2 = (v: number): boolean => v !== 0 && (v & (v - 1)) === 0;

// Build a scalar tsgo→fork value map by member name. First name wins per tsgo
// value, so a canonical kind (declared first) beats trailing marker aliases
// (FirstX/LastX) that reuse the same value. Identity entries are omitted, so
// the map is empty for an identical enum and remapKind becomes a pass-through.
function buildScalarRemapByName(tsgoEnum: any, forkEnum: any): Map<number, number> {
    const remap = new Map<number, number>();
    const seen = new Set<number>();
    for (const [name, tsgoVal] of enumForwardEntries(tsgoEnum)) {
        if (seen.has(tsgoVal)) continue;
        seen.add(tsgoVal);
        const forkVal = forkEnum?.[name];
        if (typeof forkVal === "number" && forkVal !== tsgoVal) remap.set(tsgoVal, forkVal);
    }
    return remap;
}

// Build [tsgoBit, forkBit] pairs for single-bit flags present (by name) in BOTH
// enums. First name wins per tsgo bit, so the canonical flag beats later
// aliases that repurpose the same bit (e.g. NodeFlags.OptionalChain over the
// trailing NestedNamespace alias). tsgo-only bits (no fork member of that name)
// are dropped so they don't light up an unrelated fork bit; identical enums
// yield identity-only pairs, making remapFlagsByPairs a no-op.
function buildFlagPairsByName(tsgoEnum: any, forkEnum: any): Array<[number, number]> {
    const pairs: Array<[number, number]> = [];
    const seen = new Set<number>();
    for (const [name, tsgoVal] of enumForwardEntries(tsgoEnum)) {
        if (!_isPow2(tsgoVal) || seen.has(tsgoVal)) continue;
        seen.add(tsgoVal);
        const forkVal = forkEnum?.[name];
        if (typeof forkVal === "number" && _isPow2(forkVal)) pairs.push([tsgoVal, forkVal]);
    }
    return pairs;
}

function remapFlagsByPairs(tsgoFlags: number, pairs: ReadonlyArray<readonly [number, number]>): number {
    let out = 0;
    for (let i = 0; i < pairs.length; i++) {
        const pair = pairs[i];
        if (tsgoFlags & pair[0]) out |= pair[1];
    }
    return out;
}

// ── SyntaxKind remap (tsgo → fork), by member name ──
// `node.kind` (and the scalar SyntaxKind token getters operator/token/…) are
// read straight off the tsgo blob as RAW tsgo kinds; estree/`ts.isXxx`
// type-guards compare against fork kind values. The fork has extra kinds that
// shift later values, so the maps differ by ~200 members — all derived here.
let _kindRemap: Map<number, number> | undefined;

function buildKindRemap(): Map<number, number> {
    const tsgo = loadTsgoEnums();
    return buildScalarRemapByName(tsgo.SyntaxKind, (ts as any).SyntaxKind);
}

function remapKind(tsgoKind: number): number {
    if (!_kindRemap) return tsgoKind;
    return _kindRemap.get(tsgoKind) ?? tsgoKind;
}

// ── NodeFlags remap (tsgo bit layout → fork bit layout), by member name ──
// `node.flags` is read off the binary blob and consumed by estree
// (OptionalChain) and rules (Ambient/AwaitContext/…), compared against fork
// `ts.NodeFlags.*`. The bit layouts diverge (e.g. tsgo OptionalChain bit5 vs
// fork bit6, tsgo Ambient bit23 vs fork bit25), so the per-bit map is derived
// by name. Distinct flags values are few, so a memo keeps the per-read cost to
// one Map lookup.
let _nodeFlagsPairs: ReadonlyArray<readonly [number, number]> | undefined;
const _nodeFlagsRemapCache = new Map<number, number>();

function nodeFlagsPairs(): ReadonlyArray<readonly [number, number]> {
    if (!_nodeFlagsPairs) {
        const tsgo = loadTsgoEnums();
        _nodeFlagsPairs = buildFlagPairsByName(tsgo.NodeFlags, (ts as any).NodeFlags);
    }
    return _nodeFlagsPairs;
}

function remapNodeFlags(tsgoFlags: number): number {
    if (!tsgoFlags) return 0;
    const cached = _nodeFlagsRemapCache.get(tsgoFlags);
    if (cached !== undefined) return cached;
    const out = remapFlagsByPairs(tsgoFlags, nodeFlagsPairs());
    _nodeFlagsRemapCache.set(tsgoFlags, out);
    return out;
}

// ── ObjectFlags remap (tsgo bit layout → fork bit layout), by member name ──
// Low bits (Class…CouldContainTypeVariables) are identical and map to
// themselves; the high cache bits diverge. The one that reaches consumers is
// InstantiationExpressionType (no-misused-spread reads
// `type.objectFlags & ts.ObjectFlags.InstantiationExpressionType`) — tsgo bit24
// vs fork bit23. Derived by name, so each tsgo bit lands on its fork-named home.
let _objectFlagsPairs: ReadonlyArray<readonly [number, number]> | undefined;
const _objectFlagsRemapCache = new Map<number, number>();

function objectFlagsPairs(): ReadonlyArray<readonly [number, number]> {
    if (!_objectFlagsPairs) {
        const tsgo = loadTsgoEnums();
        _objectFlagsPairs = buildFlagPairsByName(tsgo.ObjectFlags, (ts as any).ObjectFlags);
    }
    return _objectFlagsPairs;
}

function remapObjectFlags(tsgoFlags: number): number {
    if (!tsgoFlags) return 0;
    const cached = _objectFlagsRemapCache.get(tsgoFlags);
    if (cached !== undefined) return cached;
    const out = remapFlagsByPairs(tsgoFlags, objectFlagsPairs());
    _objectFlagsRemapCache.set(tsgoFlags, out);
    return out;
}

// ── SignatureFlags remap (tsgo bit layout → fork bit layout), by member name ──
// tsgo inserts a Construct bit (1<<2) the fork does not have (construct-ness
// lives in SignatureKind there), shifting Abstract (tsgo 1<<3 vs fork 1<<2)
// and every bit above it. vendor Signature.flags carries the RAW tsgo layout
// (constructor: `this.flags = data.flags`), but fork services read it against
// the FORK enum — symbolDisplay.ts prints `abstract` for alias construct
// signatures when `signature.flags & SignatureFlags.Abstract` (fork 1<<2) is
// set, which the tsgo Construct bit lights up on every construct signature.
// buildFlagPairsByName drops the tsgo-only Construct bit and lands each named
// bit on its fork home.
let _signatureFlagsPairs: ReadonlyArray<readonly [number, number]> | undefined;
const _signatureFlagsRemapCache = new Map<number, number>();

function signatureFlagsPairs(): ReadonlyArray<readonly [number, number]> {
    if (!_signatureFlagsPairs) {
        const tsgo = loadTsgoEnums();
        _signatureFlagsPairs = buildFlagPairsByName(tsgo.SignatureFlags, (ts as any).SignatureFlags);
    }
    return _signatureFlagsPairs;
}

// CheckFlags: TypeScript 7.1 inserted ContainsWrite{Public,Protected,Private}
// at bits 11-13 and shifted every later bit by three (Late, ReverseMapped,
// Mapped, RestParameter, …), so a bridge symbol's raw checkFlags no longer
// reads right against the fork's CheckFlags (stock getCheckFlags via links).
let _checkFlagsPairs: ReadonlyArray<readonly [number, number]> | undefined;
const _checkFlagsRemapCache = new Map<number, number>();
function remapCheckFlags(tsgoFlags: number): number {
    if (!tsgoFlags) return 0;
    const cached = _checkFlagsRemapCache.get(tsgoFlags);
    if (cached !== undefined) return cached;
    _checkFlagsPairs ??= buildFlagPairsByName(loadTsgoEnums().CheckFlags, (ts as any).CheckFlags);
    const out = remapFlagsByPairs(tsgoFlags, _checkFlagsPairs);
    _checkFlagsRemapCache.set(tsgoFlags, out);
    return out;
}

function remapSignatureFlags(tsgoFlags: number): number {
    if (!tsgoFlags) return 0;
    const cached = _signatureFlagsRemapCache.get(tsgoFlags);
    if (cached !== undefined) return cached;
    const out = remapFlagsByPairs(tsgoFlags, signatureFlagsPairs());
    _signatureFlagsRemapCache.set(tsgoFlags, out);
    return out;
}

/**
 * TypeScript 7.1 parses what a type refers to in `implements X` and in an
 * interface's `extends X` as a TypeReference (`typeName`, a QualifiedName for
 * `A.B`); stock's node there is an ExpressionWithTypeArguments (`expression`,
 * a PropertyAccessExpression for `A.B`), as it still is in both for a class's
 * `extends`. The texts, ranges, children and their order are the same, so the
 * same RemoteNode answers under stock's kind and property names; handles sent
 * to Go carry the node's index and `_rawKind` and do not change. The kind is
 * also what maps a host node to its tsgo node (findTsgoNodeAtPosition), so
 * without this an open file's heritage type found the wrong node.
 */
function patchHeritageTypeShape(sampleNode: any): void {
    const { SyntaxKind: TsgoSyntaxKind } = loadTsgoEnums();
    const { TypeReference, QualifiedName, HeritageClause } = TsgoSyntaxKind;
    const isHeritageType = (node: any): boolean => node._rawKind === TypeReference && node.parent?._rawKind === HeritageClause;
    const isHeritageQualifiedName = (node: any): boolean => {
        if (node._rawKind !== QualifiedName) return false;
        let parent = node.parent;
        while (parent?._rawKind === QualifiedName) parent = parent.parent;
        return !!parent && isHeritageType(parent);
    };
    const proto: any = Object.getPrototypeOf(sampleNode);
    const patchGetter = (name: string, get: (node: any, value: any) => any) => {
        let owner = proto;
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

function patchRemoteNodeKinds(sampleNode: any): void {
    // Process-global flag: the RemoteNode prototypes are shared across bundles
    // (same require cache), so a second bundle re-wrapping the kind getters
    // would remap SyntaxKind values twice.
    const proc = tnbBridgeProcessState();
    if (proc.kindRemapApplied) return;
    proc.kindRemapApplied = true;
    _kindRemap = buildKindRemap();
    if (_kindRemap.size === 0 || !sampleNode) return;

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
        let proto: any = Object.getPrototypeOf(sampleNode);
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
    patchHeritageTypeShape(sampleNode);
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
    const patchFlagsGetter = () => {
        let proto: any = Object.getPrototypeOf(sampleNode);
        while (proto && proto !== Object.prototype) {
            const desc = Object.getOwnPropertyDescriptor(proto, "flags");
            if (desc?.get) {
                const origGet = desc.get;
                Object.defineProperty(proto, "flags", {
                    configurable: true,
                    get(this: any) {
                        const v = origGet.call(this);
                        return typeof v === "number" ? remapNodeFlags(v) : v;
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
function installRemoteNodeTraversalHooks(): void {
    const proc = tnbBridgeProcessState();
    if (proc.remoteNodeTraversalPatched) return;
    const pathMod = require("path") as typeof import("path");
    const nodeModule = require(pathMod.join(getNativePreviewDir(), "dist", "api", "node", "node.js"));
    const RemoteNode = nodeModule.RemoteNode;
    if (!RemoteNode?.prototype || typeof RemoteNode.prototype.forEachChild !== "function") return;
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
        const kwKind = tnbLeadingOperatorKeywordKind(this);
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
    const astMod = require(pathMod.join(getNativePreviewDir(), "dist", "ast", "index.js"));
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
    // tsgo's nodebuilder leaves RawText empty on synthesized TemplateHead/
    // Middle/Tail; the decoder surfaces that as rawText="" (present, not
    // undefined). Stock getLiteralText prefers rawText over text with `??`,
    // so "" shadows the cooked text and template literal prefixes vanish
    // (`on${Capitalize<...>}` printed as `${Capitalize<...>}` — issue #4).
    // Empty raw text means "no raw form": surface it as undefined so stock
    // printing falls back to the cooked text.
    const rawTextDesc = Object.getOwnPropertyDescriptor(RemoteNode.prototype, "rawText");
    const origRawTextGet = rawTextDesc?.get;
    if (origRawTextGet) {
        Object.defineProperty(RemoteNode.prototype, "rawText", {
            configurable: true,
            get(this: any) {
                const v = origRawTextGet.call(this);
                return v === "" ? undefined : v;
            },
        });
    }
    // Boundary invariant: file names visible to JS consumers are host
    // paths. RemoteSourceFile.fileName reads the wire string, which is
    // bundled:///libs/lib.*.d.ts for tsgo's embedded libs — leaking that
    // into e.g. DefinitionInfo.fileName crashes tsserver span mapping
    // (goto definition on lib members). This getter is the blob transport's
    // wireFileNameToHost decode point (see tsgoLibPaths); the JSON and arena
    // transports normalize at their own payload boundaries. RPC identity is
    // unaffected: node ids embed sourceFile.path (raw wire path), and
    // tsgo-facing lookups renormalize via toTsgoFileName.
    const RemoteSourceFile = nodeModule.RemoteSourceFile;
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
    // hop). `.symbol` is undefined on RemoteNodes — the overload-group
    // merge then treats same-parent same-name functions as one group,
    // which declaration merging in .d.ts guarantees anyway.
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

/** Keyword kind of the leading operator token that stock exposes as a child but tsgo does not. */
function tnbLeadingOperatorKeywordKind(node: any): number | undefined {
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
                    if (lastDeclaration && node.parent === lastDeclaration.parent && node.symbol === lastDeclaration.symbol) {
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
/** Per-config overlay-sync hooks, registered at thin-program creation so the
 * module-level lsnav wire entry (tsgoLsApiRequest) can sync on demand. */
const _overlaySyncByConfig = new Map<string, (requestedFileName?: string) => void>();

/** The bridge's language-service methods: scoped to a project's snapshot, asked about one file. */
type LsFileMethod = { [K in TsgoSync.ProjectScopedMethod]: TsgoApiMethodInfo[K]["params"] extends { file: TsgoSync.DocumentIdentifier; } ? K : never }[TsgoSync.ProjectScopedMethod];

export function tsgoLsApiRequest<K extends LsFileMethod>(program: any, method: K, params: Omit<TsgoApiMethodInfo[K]["params"], "snapshot" | "project"> & { file: string; }): TsgoApiMethodInfo[K]["result"] | undefined {
    const configFilePath = program?.getCompilerOptions?.()?.configFilePath;
    let proj = configFilePath ? _projectCache.get(configFilePath) : undefined;
    if (!proj?.checker) return undefined;
    // The RPC reads the cached project's snapshotId, which only advances on
    // thin-program rebuilds; a host edit that hasn't triggered one yet serves
    // the stale overlay (volar #5847: completions overtook the fixture.ts
    // content push and the export map rebuilt from the empty era). Sync the
    // requesting file's overlay first (skip when already synced; delta when
    // edit-shaped). Checker-adapter queries already do this via
    // pushHostOverlayToTsgo; the lsnav wire path was the gap.
    if (isOverlayCandidatePath(params.file)) {
        _overlaySyncByConfig.get(configFilePath!)?.(params.file);
        // The sync swaps in a fresh project (and disposes the stale snapshot
        // the captured proj references) — re-read before the RPC. A miss here
        // means the sync disposed the old snapshot without registering its
        // replacement; serving the captured proj would fail with
        // "snapshot N not found" deeper in, so fail loudly at the source.
        proj = _projectCache.get(configFilePath);
        if (!proj?.checker) {
            throw new Error(`tsgoLsApiRequest(${method}): project for ${configFilePath} not found after overlay sync — refusing to serve a stale snapshot handle`);
        }
    }
    return proj.request(method, { ...params, file: toTsgoFileName(params.file) });
}

/** @internal — Go-computed stock-shaped RenameInfo (issue #12 batch 2). */
export function tsgoGetRenameInfo(program: any, fileName: string, position: number, preferences: any): any {
    return tsgoLsApiRequest(program, "getRenameInfo", {
        file: fileName,
        position,
        ...(preferences?.allowRenameOfImportPath !== undefined ? { allowRenameOfImportPath: preferences.allowRenameOfImportPath } : {}),
        ...(preferences?.providePrefixAndSuffixTextForRename !== undefined ? { providePrefixAndSuffixTextForRename: preferences.providePrefixAndSuffixTextForRename } : {}),
    });
}

/** @internal — Go-computed stock-shaped rename locations (issue #12 batch 2). */
export function tsgoGetEditsForRename(program: any, fileName: string, position: number, findInStrings: boolean, findInComments: boolean, providePrefixAndSuffixTextForRename: boolean): any {
    const r = tsgoLsApiRequest(program, "getEditsForRename", {
        file: fileName,
        position,
        findInStrings,
        findInComments,
        providePrefixAndSuffixTextForRename,
    });
    if (r == null) return undefined;
    return r.map((e: any) => ({
        fileName: e.fileName,
        textSpan: { start: e.start, length: e.length },
        ...(e.contextStart !== undefined ? { contextSpan: { start: e.contextStart, length: e.contextLength } } : {}),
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
    });
}

/** @internal — Go-computed stock-shaped CompletionInfo (issue #12 batch 2). */
export function tsgoGetCompletionsAtPosition(program: any, host: { getPackageJsonAutoImportProvider?(): unknown; }, fileName: string, position: number, options: any): any {
    const configFilePath = program?.getCompilerOptions?.()?.configFilePath;
    const registry = configFilePath && (_projectCache.get(configFilePath)?.checker as any)?.objectRegistry;
    const r = tsgoLsApiRequest(program, "getCompletionsAtPosition", {
        file: fileName,
        position,
        ...(options?.triggerCharacter != null ? { triggerCharacter: options.triggerCharacter } : {}),
        ...(options?.includeSymbol ? { includeSymbol: true } : {}),
        preferences: {
            // Always sent: stock reads an absent value as off (services.ts
            // `options.includeCompletionsForModuleExports || …`), where Go
            // falls back to the session's preference, on by default.
            includeCompletionsForModuleExports: !!(options?.includeCompletionsForModuleExports || options?.includeExternalModuleExports),
            includeCompletionsForImportStatements: options?.includeCompletionsForImportStatements,
            includeAutomaticOptionalChainCompletions: options?.includeAutomaticOptionalChainCompletions,
            includeCompletionsWithClassMemberSnippets: options?.includeCompletionsWithClassMemberSnippets,
            includeCompletionsWithObjectLiteralMethodSnippets: options?.includeCompletionsWithObjectLiteralMethodSnippets,
        },
    });
    if (r == null) return undefined;
    // An isPackageJsonImport entry sends stock's details path to the host's
    // package.json auto-import provider. A host without one (preference
    // includePackageJsonAutoImports "off", the provider's dependency cap, a
    // plain language-service host) offers no such candidate in stock, and its
    // details would read the absent provider.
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
            ...(e.commitCharacters !== undefined ? { commitCharacters: e.commitCharacters } : {}),
            ...(e.data !== undefined ? { data: e.data } : {}),
            ...(e.symbol !== undefined && registry ? { symbol: registry.getOrCreateSymbol(e.symbol) } : {}),
            ...(e.hasAction ? { hasAction: true } : {}),
            ...(e.source !== undefined ? { source: e.source } : {}),
            ...(e.sourceDisplay !== undefined ? { sourceDisplay: e.sourceDisplay } : {}),
            ...(e.isPackageJsonImport ? { isPackageJsonImport: true } : {}),
            ...(e.isRecommended ? { isRecommended: true } : {}),
            ...(e.labelDetails !== undefined ? { labelDetails: e.labelDetails } : {}),
        })),
        defaultCommitCharacters: r.defaultCommitCharacters,
    };
}

function lsNavDocumentSpanToStock(s: any): any {
    return {
        // THE normalization point for every LS-nav wire payload: arena
        // records (readDefinitionInfo/readReferenceEntry stay mechanical) and
        // the oversize JSON escape doc both funnel through here, so their
        // fileName fields cross wireFileNameToHost exactly once. New LS-nav
        // methods must reuse this converter rather than re-decoding spans.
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

/**
 * moduleFileName is the one file-name field on the module-export-map wire
 * payload (module specifiers are not paths). Stock consumers ===-compare it
 * against SourceFile.fileName (exportInfoMap), so it crosses
 * wireFileNameToHost at the fetch boundary; entries already in host form
 * keep their objects (no per-call copies on the auto-import hot path).
 */
function normalizeExportMapWireNames(batch: any): any {
    const modules = batch?.modules;
    if (!modules?.length) return batch;
    let out: any[] | undefined;
    for (let i = 0; i < modules.length; i++) {
        const m = modules[i];
        if (typeof m?.moduleFileName !== "string") continue;
        const n = wireFileNameToHost(m.moduleFileName);
        if (n === m.moduleFileName) continue;
        (out ??= modules.slice())[i] = { ...m, moduleFileName: n };
    }
    return out ? { ...batch, modules: out } : batch;
}

/** @internal */
export function createTsgoProgram(
    rootNames: readonly string[],
    options: any,
    host: any,
    projectReferences?: readonly any[],
    configFileParsingDiagnostics?: readonly any[],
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

    // Host script text captured once at createProgram time (safe to call
    // host.getSourceFile here — program does not exist yet; Volar injects
    // virtual TS for .vue via getSourceFile). Reused by getOrCreateSourceFile
    // for skeleton text / diagnostic line maps without re-entering getSourceFile.
    // Only true overlays (content differing from disk) are retained: keeping
    // disk-identical reads here made fileHasHostSourceContent true for the
    // whole corpus, so builder getSourceFiles walks full-materialized every
    // file on every watch generation instead of serving light stubs
    // (issue #11).
    const hostContentByFile = new Map<string, { text: string; scriptKind: number; fromHost?: boolean }>();
    // An overlay an earlier generation pushed and this collect found unchanged
    // gets no hostContentByFile entry (planOverlayPush returns no wire entry),
    // yet it is still the file's text in Go — and the text stock's program
    // holds, since stock keeps the SourceFile its host produced at creation.
    // A later host or disk read instead serves an extra-extension file's raw
    // source (the .vue SFC, not its virtual TS), or the empty file an
    // in-progress save leaves, which drops the file to the RemoteSourceFile
    // fallback that Volar's fillSourceFileText cannot write to (issue #88).
    const syncedOverlayTextOf = (hostFileName: string): string | undefined => _syncedOverlayContentByFile.get(hostFileName);

    // Collect host file content for tsgo overlays — makes the fork host the
    // single source of truth. Uses getSourceFile when present (vue-tsc / Volar
    // inject virtual TS for .vue); falls back to readFile. Only sends content
    // that differs from disk (or is missing on disk); unchanged on-disk .ts is
    // read by tsgo itself.
    const overlays: any[] = [];
    const names = new Set<string>();
    const lsHost = _languageServiceHost ?? host;
    const programCtx: TnbProgramContext = {
        lsHost,
        overlayHostCtx: { host: lsHost, options, configFilePath, useSourceOfProjectReferenceRedirect: !!host?.useSourceOfProjectReferenceRedirect?.() },
        diskStampPass: lsHost === host ? { goReadStartMs: Date.now(), stamped: new Set() } : undefined,
    };
    // The previous generation's files are stamped before the drain so a moved
    // one takes the same transport as any external-change signal; files new to
    // this config are stamped once the program lists them (ensureProject).
    if (programCtx.diskStampPass) {
        for (const f of restampDiskFiles(_namesByConfig.get(configFilePath)?.names ?? [], programCtx.diskStampPass)) {
            tnbNoteExternalFileChange(f);
        }
    }
    // Drained external-change signals (issue #49) — declared outside the
    // collect block: the walk bypasses contentCanDiverge on these paths and
    // ensureProject forwards externalChanges as fileChanges.
    let pendingExternalSet: Set<string> | undefined;
    let externalChanges: DiskFileChanges | undefined;
    const overlayCloses: string[] = [];
    {
        for (const fn of rootNames) {
            if (typeof fn === "string") names.add(fn);
        }
        for (const resolvedFn of collectTsgoOpenFileNames(lsHost)) {
            names.add(resolvedFn);
        }
        // Compare only files whose host content can actually diverge from
        // disk: extra-extension files (Volar virtualizes them by extension),
        // files the host claims but disk lacks (glint-style virtual CompilerHost
        // files — e.g. App.gts transformed and served as App.ts, which exists
        // only in the host's readFile), files carrying a pushed overlay (re-sync
        // bookkeeping below), and files the host manages as snapshots (the LS
        // contract — unsaved buffers); under tsserver only OPEN ScriptInfos
        // count (closed ones are disk reads). Watch/CLI CompilerHost answers
        // (getSourceFile / readFile) for files that exist on disk are disk
        // reads by construction — the compare is always false for those,
        // EXCEPT files an external-change signal fired on (issue #49): those
        // bypass this gate (pendingExternalSet below) so the walk re-reads the
        // host text and the changed/fallback transport below decides. A
        // CompilerHost serving in-memory text for an on-disk file without
        // getScriptSnapshot is outside this contract — the accepted boundary
        // in AGENTS.md ("A CompilerHost's own text …"), pinned by
        // triage-external-edits' hosttext phase.
        const ps = (lsHost as any)?.projectService;
        const contentCanDiverge = (fn: string, resolvedFn: string): boolean => {
            if (isExtraExtensionFileName(fn) || _syncedOverlayContentByFile.has(resolvedFn)) return true;
            if (!fileExistsOnDisk(resolvedFn)) return true;
            if (ps) {
                const info = ps.getScriptInfoForPath?.(canonicalSourceFilePath(resolvedFn));
                return !!info?.isScriptOpen?.();
            }
            return !!(lsHost?.getScriptSnapshot?.(fn) ?? lsHost?.getScriptSnapshot?.(resolvedFn));
        };
        // The per-program sfCache is empty here (fresh per createTsgoProgram,
        // populated only by later materialization), so the drain's stable
        // eviction is the only host-SF invalidation this site needs.
        const external = drainExternalFileChanges();
        pendingExternalSet = external?.drained;
        externalChanges = external?.fileChanges;
        // Skip the whole collect when host content provably cannot diverge
        // anywhere: no snapshot/LS host, no projectService, no extra-extension
        // or disk-absent file, no still-synced overlay, no external-change
        // signal — contentCanDiverge would be false for every name, so running
        // the loop is identical to skipping it. Watch-mode lint otherwise
        // walks the whole corpus per generation (issue #11 perf).
        let collectNeeded = _syncedOverlayContentByFile.size > 0
            || typeof (lsHost as any)?.getScriptSnapshot === "function"
            || !!ps
            || !!pendingExternalSet;
        if (!collectNeeded) {
            for (const n of names) {
                // Raw absolute name for the gate scan (per-name resolution
                // dominated the walk): glint-style virtual files are absolute
                // and absent on disk; bundled:// libs are not disk paths and
                // are never overlay candidates. A relative name can only
                // false-open the gate, which the per-file compare closes.
                if (isExtraExtensionFileName(n) || ((n.startsWith("/") || /^[A-Za-z]:[\\/]/.test(n)) && !fileExistsOnDisk(n))) { collectNeeded = true; break; }
            }
        }
        if (collectNeeded) {
            // `names` mixes raw host names with their resolved forms (Windows:
            // backslash rootNames + forward collectTsgoOpenFileNames) — both
            // resolve to the same file. Dedup by resolvedFn or the same file
            // goes out twice in openFilesWithContent and Go's processChanges
            // panics ("should see no changes after open", win32 release gate).
            const seenResolved = programCtx.overlayCollected = new Set<string>();
            for (const fn of names) {
            const resolvedFn = resolveHostFileNameMemoized(fn, host);
            if (seenResolved.has(resolvedFn)) continue;
            seenResolved.add(resolvedFn);
            if (!isOverlayCandidatePath(fn)) continue;
            // #49: an externally-rewritten file must be re-compared even when the
            // divergence heuristics below would skip it (e.g. markdown/md - the
            // eslint repro rewrites a .md-adjacent .ts through the plain-disk path).
            if (!pendingExternalSet?.has(resolvedFn) && !contentCanDiverge(fn, resolvedFn)) continue;
            const content = getHostScriptContentForOverlay(resolvedFn, options, host);
            // Only true overlays (content differs from disk — Volar virtual
            // .vue TS, unsaved edits) are retained and pushed. No AST parse
            // here: the parse is lazy (getLanguageServiceSourceFile re-parses
            // from the same host snapshot on first access), so program
            // creation pays text only, not one JS AST per virtual file (B-1).
            // Pure disk lint skips this and uses tsgo-backed single-parse.
            const { entry, diverges, close } = planOverlayPush(resolvedFn, content);
            if (close) overlayCloses.push(resolvedFn);
            if (!entry) continue;
            if (diverges) hostContentByFile.set(resolvedFn, content!);
            overlays.push(entry);
            }
        }
    }
    const preferHostSourceFiles = overlays.length > 0
        || !!(lsHost as any)?.projectService;
    programCtx.hostServesOpenFiles = preferHostSourceFiles;
    programCtx.pendingOverlays = overlays.length > 0 ? overlays : undefined;
    programCtx.pendingOverlayCloses = overlayCloses.length > 0 ? overlayCloses : undefined;
    // #49: host==disk external rewrites and deletions ride the next
    // updateSnapshot as fileChanges (consumed in ensureProject); undefined
    // when nothing was pending or every drained path holds a synced overlay.
    programCtx.pendingExternalChanges = externalChanges;
    programCtx.pendingExtraFileExtensions = collectExtraFileExtensions(names, options);
    // Host-computed root set (rootNames + LS getScriptFileNames) — tsgo's
    // config expansion may miss entries (injected shim d.ts, readDirectory
    // overrides); Go adds them as program roots (deduped by containment).
    programCtx.pendingAdditionalFiles = [...names].filter(n => !isBundledLibPath(n));
    _lastExtraFileExtensions = programCtx.pendingExtraFileExtensions;
    if (_tp0) rpcTraceEvent("thinProgram.t", `afterHostOverlayCollect ms=${Date.now()-_tp0} overlays=${overlays.length} names=${names.size}`);
    // Mirror Volar proxyCreateProgram: extra extensions require allowArbitraryExtensions
    // for module resolution / auto-import in .vue virtual TS.
    if (programCtx.pendingExtraFileExtensions?.length && options.allowArbitraryExtensions !== false) {
        options.allowArbitraryExtensions = true;
    }

    // Collect referenced project paths for tsgo to open alongside the main
    // project — tsgo needs all referenced tsconfigs to resolve imports
    // across project boundaries (the full TS createProgram does this via
    // projectReferences; the thin path uses tsgo's openProjects).
    if (projectReferences && projectReferences.length > 0) {
        programCtx.pendingReferencedProjects = projectReferences
            .map((ref: any) => resolveTsconfigPath(ref.path as string, host))
            .filter((p: string) => typeof p === "string" && p.length > 0);
    } else {
        programCtx.pendingReferencedProjects = undefined;
    }

    // Eagerly create the tsgo project (shared bridge client, kind remap, etc.)
    // by calling createTsgoChecker which sets up ensureProject + overlays.
    // We pass a minimal program-like object that createTsgoChecker can use
    // to get configFilePath + getSourceFiles (for overlay content collection).
    const thinProgramForChecker = {
        getCompilerOptions: () => options,
        getSourceFiles: () => [] as any[],
    };
    registerProgramContext(thinProgramForChecker, programCtx);

    // tsserver/Volar open files incrementally (e.g. foo.vue before fixture.vue).
    // Always refresh the tsgo snapshot so overlays match the latest host content.
    _projectCache.delete(configFilePath);
    if (_tp0) rpcTraceEvent("thinProgram.t", `beforeCreateChecker ms=${Date.now()-_tp0}`);

    const checker = createTsgoChecker(thinProgramForChecker as any);
    if (_tp0) rpcTraceEvent("thinProgram.t", `afterCreateChecker ms=${Date.now()-_tp0}`);

    // The tsgo project is now created (ensureProject ran inside createTsgoChecker).
    // Every RPC below resolves it through the module-level cache (liveProject) —
    // never a creation-time capture: the first overlay sync disposes that
    // snapshot (updateSnapshot releases the previous generation), so a captured
    // wrapper fails with "snapshot N not found". A cache miss after
    // construction is a broken invariant — fail loudly instead of serving the
    // stale handle.
    const liveProject = (): TsgoSync.Project => {
        const proj = _projectCache.get(configFilePath!);
        if (!proj?.program) {
            throw new Error(`tsgoChecker: project for ${configFilePath} not found — refusing to serve a stale snapshot handle`);
        }
        return proj;
    };

    // Build a thin Program object that delegates to the tsgo project.
    // File-name list is a pure function of the Go program — memoized per
    // content epoch (Go-reported changes), not per vendored Project wrapper:
    // watch-mode lint otherwise refetches the full list on every one of
    // ~1000 generations (issue #11 perf). Falls back to proj-keying when the
    // epoch is unknown. The membership set (both host-cased and canonical
    // forms) rides the same epoch.
    const getTsgoSourceFileNames = () => {
        return tsgoSourceFileNames(configFilePath, liveProject()).names;
    };
    // Fresh array per call (stock semantics); elements are already interned,
    // host-form names (see tsgoSourceFileNames).
    const getSourceFileNames = () => getTsgoSourceFileNames().slice();
    const tsgoGetSourceFile = (fileName: string) => liveProject().program?.getSourceFile?.(toTsgoFileName(fileName));

    // ── Program-info payloads (module-level TnbProgramInfo store) ──
    // Stock-shaped Program state materialized from Go on first consultation.
    // Every wire file name decodes through wireFileNameToHost here, at the
    // fetch boundary; map keys are canonicalSourceFilePath'd so stock
    // consumers probing with file.path (canonical) hit.
    const programInfo = () => tnbProgramInfo(configFilePath, liveProject());

    const getMissingFilePaths = (): Map<string, string> => {
        const proj = liveProject();
        const info = programInfo();
        if (!info.missingFilePaths) {
            const map = new Map<string, string>();
            // Stock: Map<toPath(missingFileName), missingFileName>.
            for (const raw of proj.program.getMissingFilePaths() as string[]) {
                const hostFileName = wireFileNameToHost(raw);
                map.set(canonicalSourceFilePath(hostFileName), hostFileName);
            }
            info.missingFilePaths = map;
        }
        return info.missingFilePaths;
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

    const getFileIncludeReasonsState = (): { map: any; referencingFiles: Set<string> } => {
        const proj = liveProject();
        const info = programInfo();
        if (!info.includeReasons) {
            const map = ts.createMultiMap();
            const referencingFiles = new Set<string>();
            for (const entry of proj.program.getFileIncludeReasons()) {
                const key = canonicalSourceFilePath(wireFileNameToHost(entry.file));
                for (const r of entry.reasons) {
                    const reason: any = { kind: r.kind };
                    if (r.file !== undefined) {
                        const refHost = wireFileNameToHost(r.file);
                        reason.file = canonicalSourceFilePath(refHost);
                        // Both host-cased and canonical forms — the
                        // getSourceFileByPath gate probes with raw paths.
                        referencingFiles.add(refHost);
                        referencingFiles.add(reason.file);
                    }
                    if (r.index !== undefined) reason.index = r.index;
                    if (r.typeReference !== undefined) reason.typeReference = r.typeReference;
                    if (r.packageId !== undefined) reason.packageId = r.packageId;
                    map.add(key, reason);
                }
            }
            info.includeReasons = { map, referencingFiles };
        }
        return info.includeReasons;
    };
    // Stock include-reason consumers (explainFiles' getReferencedFileLocation,
    // FAR getReferencesForNonModule) read imports / referencedFiles /
    // typeReferenceDirectives / libReferenceDirectives and text off the
    // REFERENCING file's SourceFile through getSourceFileByPath — light stubs
    // carry empty arrays and would crash those walks, so once include reasons
    // are fetched, referencing files are served full SourceFiles on that path.
    // Returns the host-cased name: Go's reason data carries folded Paths, and
    // materializing from the folded form would hand out a SourceFile whose
    // fileName case matches no other view of the file.
    // Folded-Path → host-cased recovery for case-variant queries. Stock
    // callers address program files by canonical Path (tsserver's
    // rootFilesMap walk, builder byPath walks — lowercased on
    // case-insensitive hosts), and stock's files-by-Path map returns the
    // ONE SourceFile per file regardless of query casing. Without the same
    // recovery here, every casing variant materialized its own SF plus host
    // parse (issue #41: 389 duplicate SourceFiles on hoppscotch-common —
    // 259 .vue and 130 .ts/.js — ~150MB of settled JS heap).
    const hostNameForQuery = (name: string): string =>
        tsgoSourceFileNames(configFilePath, liveProject()).canonicalToHost.get(canonicalSourceFilePath(name)) ?? name;
    const includeReasonReferencingHostName = (pathStr: string): string | undefined => {
        if (!programInfo().includeReasons?.referencingFiles.has(pathStr)) return undefined;
        return hostNameForQuery(pathStr);
    };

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
        // tsgo's resolver does not retain failed lookup locations (its
        // invalidation is by content epoch); the field keeps the stock shape
        // and is always empty.
        failedLookupLocations: [],
    });

    const getProgramResolutions = (): {
        modules: Map<string, any>;
        typeRefs: Map<string, any>;
        automaticTypeDirectiveNames: string[];
        automaticTypeDirectiveResolutions: any;
    } => {
        const proj = liveProject();
        const info = programInfo();
        if (!info.resolutions) {
            const raw = proj.program.getProgramResolutionInfo();
            const modules = new Map<string, any>();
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
                                ...(r.resolvedUsingTsExtension ? { resolvedUsingTsExtension: true } : {}),
                                ...(r.alternateResult ? { alternateResult: r.alternateResult } : {}),
                            }
                            : undefined,
                        failedLookupLocations: [],
                    });
                }
                modules.set(canonicalSourceFilePath(wireFileNameToHost(f.file)), cache);
            }
            const typeRefs = new Map<string, any>();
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
    // a new program reports StructureIsReused.Not, and the thin program is
    // rebuilt on every updateGraph — a constant `Not` wiped the cache on each
    // keystroke, so auto-import completionInfo re-scanned every module (~400ms)
    // instead of hitting the cache (~2ms). Mirror stock
    // tryReuseStructureFromOldProgram against the previous thin program for the
    // same tsconfig: Completely when the tsgo file set and structure-affecting
    // options are unchanged (content-only overlay refresh — the same edits that
    // stock reports Completely for), Not on the first program or when files
    // were added/removed or options changed. Completely rather than SafeModules
    // because Completely skips updateGraphWorker's hasNewProgram bookkeeping
    // (the rootFilesMap walk materializes a full host-parsed SourceFile per
    // root file, ~430ms per keystroke on a 371-file project).
    // With an unchanged file set nothing that walk maintains can move:
    // resolvedPaths are fixed by the set, missing-file watching in stock
    // refreshes only on hasNewProgram anyway (same gating — getMissingFilePaths
    // below reports the Go-side list, so the watches installed on structure
    // changes are truthful), and exportMapCache.onFileChanged still sees
    // content changes.
    // Skipped in build mode: `tsc -b` programs are one-shot and the shape
    // memo would pin every project's file list for the whole build.
    let structureIsReused = StructureIsReused.Not;
    if (!(options as any).tscBuild) {
        let shapes = typeof lsHost === "object" && lsHost !== null ? _programShapeByHost.get(lsHost) : undefined;
        if (!shapes && typeof lsHost === "object" && lsHost !== null) {
            shapes = new Map();
            _programShapeByHost.set(lsHost, shapes);
        }
        const shapeMap = shapes ?? _programShapeNoHost;
        const shapeFileNames = tsgoSourceFileNames(configFilePath, liveProject()).sortedNames;
        const prevShape = shapeMap.get(configFilePath);
        if (
            prevShape
            && shapeFileNames.length > 0
            && prevShape.fileNames.length === shapeFileNames.length
            && prevShape.fileNames.every((n, i) => n === shapeFileNames[i])
            && !ts.changesAffectModuleResolution(prevShape.options, options)
            && !ts.optionsHaveChanges(prevShape.options, options, ts.sourceFileAffectingCompilerOptions)
        ) {
            structureIsReused = StructureIsReused.Completely;
        }
        rpcTraceEvent(
            "thinProgram.structureIsReused",
            `value=${structureIsReused === StructureIsReused.Completely ? "Completely" : "Not"}`
            + ` files=${shapeFileNames.length} config=${configFilePath}`,
        );
        if (_tp0) rpcTraceEvent("thinProgram.t", `afterStructureReuse ms=${Date.now()-_tp0}`);
        shapeMap.set(configFilePath, { fileNames: shapeFileNames, options });
    }

    // Helper: create a proper TS SourceFile shell (with path/resolvedPath/etc.)
    // from host content, then wrap it with the tsgo RemoteSourceFile AST via
    // getTsgoBackedSourceFile. BuilderProgram and other TS infrastructure
    // need path/resolvedPath/version on source files.
    const sfCache = new Map<string, any>();

    /** Latest full SF per host file name, per program instance. Stock has one
     * SourceFile per file per program and reference search compares
     * declaration.getSourceFile() by IDENTITY against the getSourceFiles()
     * walk (addReferencesHere containment) — an enumeration that serves a
     * stub for an already-materialized file silently drops that file's
     * references (sim-xfile s3:implementation). Per-program like sfCache, so
     * generations never share instances. */
    const fullSfByName = new Map<string, any>();
    /** getSourceFiles()'s array (see there); undefined until asked, and again
     * once a registration is dropped. */
    let sourceFilesView: { names: readonly string[]; stubEvictions: number; files: any[]; hostContent: [name: string, slot: number][] | undefined } | undefined;
    /** Every full-SF registration goes through here. The file's slot in the
     * getSourceFiles() array takes the new SourceFile in place, as a fresh
     * walk would serve it: an array taken before getSourceFile(f) holds the
     * object getSourceFile(f) returns. */
    const registerFullSf = (name: string, sf: any): void => {
        const prev = fullSfByName.get(name);
        if (prev === sf) return;
        fullSfByName.set(name, sf);
        const files = sourceFilesView?.files;
        if (!files) return;
        const slot = files.indexOf(prev ?? configStubs.get(canonicalSourceFilePath(name)));
        if (slot >= 0) files[slot] = sf;
    };
    const dropFullSf = (name: string): void => {
        if (fullSfByName.delete(name)) sourceFilesView = undefined;
    };

    /** Scan-tagged materializations awaiting idle eviction
     * (scheduleScanSfEviction): cacheKey -> hostFileName. Only stub-delegate
     * (whole-program walk) materializations are tagged; per-file and
     * include-reason materializations stay pinned per generation. A pinned
     * hit on a tagged entry keeps the tag — the entry is evicted and
     * re-created (pinned, stable-stored) on the next pinned access. */
    const scanSfRecords = new Map<string, string>();
    const evictScanSfs = (): void => {
        for (const [key, name] of scanSfRecords) {
            const sf = sfCache.get(key);
            sfCache.delete(key);
            // Compare-before-delete: fullSfByName is keyed by bare name, so a
            // same-generation re-materialization (new scriptVersion) could
            // have replaced the tagged SF — never drop a registration that
            // isn't ours (the sim-xfile identity class).
            if (sf !== undefined && fullSfByName.get(name) === sf) dropFullSf(name);
        }
        scanSfRecords.clear();
    };

    const hostForLs = () => programCtx.lsHost;

    // Presence form (vue-tsc / non-tsserver modes): any host-servable content
    // keeps the full-SF path those modes were tuned for.
    const fileHasHostSourceContent = (name: string, hostFileName: string): boolean => {
        const ls = hostForLs();
        return hostHasScriptSnapshot(ls, name, hostFileName)
            || hostContentByFile.has(hostFileName);
    };

    /** Every host parse of a program file: one SourceFile per file and
     * text for every program that serves that text (_hostSfByName). */
    const parseHostSourceFile = (hostFileName: string, text: string, scriptKind: ScriptKind): any => {
        const languageVersion = options.target ?? 99;
        const held = _hostSfByName.get(hostFileName)?.deref();
        if (held && held.text === text && held.scriptKind === scriptKind && held.languageVersion === languageVersion) return held;
        const sf = attachHostSourceFileMetadata(
            createSourceFile(hostFileName, text, hostSourceFileOptions(languageVersion), /*setParentNodes*/ true, scriptKind),
            hostFileName,
        );
        _hostSfByName.set(hostFileName, new WeakRef(sf));
        return sf;
    };

    /** Host-parsed AST for Language Service — never tsgo RemoteSourceFile. */
    const getLanguageServiceSourceFile = (hostFileName: string, requestFileName: string): any | undefined => {
        const ls = hostForLs();
        const snap = ls?.getScriptSnapshot?.(requestFileName) ?? ls?.getScriptSnapshot?.(hostFileName);
        if (snap) {
            const text = snap.getText(0, snap.getLength());
            if (text.length) return parseHostSourceFile(hostFileName, text, resolveLanguageServiceScriptKind(ls, requestFileName, hostFileName, /*fromHostSnapshot*/ true));
        }

        const hasSnapshot = !!snap;
        const content = hostContentByFile.get(hostFileName);
        if (content?.text && (!hasSnapshot || content.fromHost)) {
            return parseHostSourceFile(hostFileName, content.text, resolveLanguageServiceScriptKind(ls, requestFileName, hostFileName, hasSnapshot));
        }

        if (!hasSnapshot) {
            const text = syncedOverlayTextOf(hostFileName) ?? ls?.readFile?.(hostFileName);
            if (typeof text === "string" && text.length) return parseHostSourceFile(hostFileName, text, inferScriptKind(hostFileName));
        }

        return undefined;
    };

    const createBoundHostSourceFile = (hostFileName: string, requestFileName: string, text: string): any | undefined => {
        if (!text.length) return undefined;
        const sf = parseHostSourceFile(hostFileName, text, resolveLanguageServiceScriptKind(hostForLs(), requestFileName, hostFileName, /*fromHostSnapshot*/ true));
        ensureHostSourceFileBound(sf, options);
        return sf;
    };

    const sfCacheSlot = (fileName: string): { hostFileName: string; scriptVersion: string; cacheKey: string } => {
        // hostNameForQuery: a folded-Path query (tsserver rootFilesMap,
        // builder byPath) must land on the SAME SourceFile as the host-cased
        // one — never a second materialization keyed by the variant spelling.
        const hostFileName = hostNameForQuery(resolveHostFileName(fileName, host));
        const scriptVersion = host?.getScriptVersion?.(fileName)
            ?? host?.getScriptVersion?.(hostFileName)
            ?? "1";
        return { hostFileName, scriptVersion, cacheKey: `${hostFileName}@${scriptVersion}` };
    };

    const getOrCreateSourceFileWorker = (fileName: string, forScan?: boolean): any => {
        const { hostFileName, scriptVersion, cacheKey } = sfCacheSlot(fileName);
        // Disk-stable library declarations: reuse the bound host AST from the
        // previous program generation when the script version is unchanged.
        const stableSfCache = isStableHostSfPath(hostFileName) ? _hostSfStableGlobal : undefined;
        if (sfCache.has(cacheKey)) return sfCache.get(cacheKey);
        if (stableSfCache) {
            const hit = stableSfCache.get(hostFileName);
            if (hit && hit.version === String(scriptVersion)) {
                ensureHostSourceFileBound(hit.sf, options);
                ensureTnbVersion(hit.sf, hostFileName);
                sfCache.set(cacheKey, hit.sf);
                return hit.sf;
            }
        }
        const rememberStable = (sf: any): any => {
            // Scan materialization (whole-program walk via stub delegates):
            // tag for idle eviction (scheduleScanSfEviction) instead of
            // pinning per generation / process-globally (B-3). The
            // stable-store consult above still serves files a pinned path
            // materialized earlier.
            if (forScan) {
                scanSfRecords.set(cacheKey, hostFileName);
                scheduleScanSfEviction(evictScanSfs);
                return sf;
            }
            if (stableSfCache && sf) stableSfCache.set(hostFileName, { version: String(scriptVersion), sf });
            return sf;
        };
        // Language Service token walks need real TS AST (getChildren + parent).
        // tsgo RemoteSourceFile is for checker RPC only — never expose it here.
        // Pure disk lint (no overlay, no tsserver) uses tsgo-backed skeletons below.
        if (preferHostSourceFiles && !isHostLibFile(hostFileName)) {
            const ls = hostForLs();
            const hostSf = getLanguageServiceSourceFile(hostFileName, fileName);
            if (hostSf) {
                ensureHostSourceFileBound(hostSf, options);
                ensureTnbVersion(hostSf, hostFileName);
                sfCache.set(cacheKey, hostSf);
                return rememberStable(hostSf);
            }
            if (hostHasScriptSnapshot(ls, fileName, hostFileName)) {
                const snap = ls?.getScriptSnapshot?.(fileName) ?? ls?.getScriptSnapshot?.(hostFileName);
                const text = snap
                    ? snap.getText(0, snap.getLength())
                    : (hostContentByFile.get(hostFileName)?.text ?? "");
                const hostSf = createBoundHostSourceFile(hostFileName, fileName, text);
                if (hostSf) {
                    ensureTnbVersion(hostSf, hostFileName);
                    sfCache.set(cacheKey, hostSf);
                    return rememberStable(hostSf);
                }
                const scriptKind = resolveLanguageServiceScriptKind(ls, fileName, hostFileName, /*fromHostSnapshot*/ true);
                const sf = attachHostSourceFileMetadata(
                    createSkeletonSourceFile(hostFileName, text, options.target ?? 99, scriptKind),
                    hostFileName,
                );
                ensureTnbVersion(sf, hostFileName);
                sfCache.set(cacheKey, sf);
                return rememberStable(sf);
            }
        }

        // Pure-disk source files get a real host parse, not a tsgo-backed
        // shell: typescript-estree converts program.getSourceFile results to
        // ESTree, walking parseDiagnostics and token-level children
        // (findNextToken for `>`) that the RemoteSourceFile blob does not
        // encode (issue #11). Stock parity is a real parse; type queries on
        // the result still route to tsgo by position (the soft host bind
        // keeps RPC symbol identity). Only singular getSourceFile calls land
        // here — whole-program walks (getSourceFiles / getSourceFileByPath)
        // are served light stubs, so this parses ~the one file a watch
        // generation lints. Lib files keep the shell below (LS token walks
        // only, never ESTree conversion).
        if (!isHostLibFile(hostFileName)) {
            // #49: registering a per-file watcher restores stock's trigger
            // for hosts that top-fire FileWatcherEventKind.Changed on files
            // with a registered watcher (typescript-estree's
            // getWatchProgramsForProjects) — without it an external rewrite
            // of this file never reaches any callback. Non-watch hosts don't
            // implement tnbWatchSourceFile — zero cost there (tsslint).
            host?.tnbWatchSourceFile?.(hostFileName);
            const ls = hostForLs();
            const snap = ls?.getScriptSnapshot?.(fileName) ?? ls?.getScriptSnapshot?.(hostFileName);
            let hostText: string | undefined;
            let hostTextFromHostRead = false;
            if (snap) {
                hostText = snap.getText(0, snap.getLength());
            }
            else {
                const cachedText = hostContentByFile.get(hostFileName)?.text ?? syncedOverlayTextOf(hostFileName);
                if (cachedText !== undefined) {
                    hostText = cachedText;
                }
                else {
                    hostText = host?.readFile?.(hostFileName);
                    hostTextFromHostRead = typeof hostText === "string";
                    if (!hostTextFromHostRead) hostText = readDiskText(hostFileName);
                }
            }
            // #49: only a host readFile result can diverge from disk (host
            // override serving unsaved/transformed content); snapshot-sourced
            // and self-read text are same-as-disk by construction, so pure
            // disk hosts pay nothing here. Divergence must re-run the walk's
            // overlay compare even when contentCanDiverge skips this file.
            // This program already synced, so the signal reaches Go at the
            // NEXT creation's drain; a host that announces its change (a
            // watch program's onSourceFileChange, #87) reaches this one's.
            if (hostTextFromHostRead && hostText !== readDiskTextForOverlayCompare(hostFileName)) {
                tnbNoteExternalFileChange(hostFileName);
            }
            if (typeof hostText === "string" && hostText.length) {
                const hostSf = parseHostSourceFile(hostFileName, hostText, resolveLanguageServiceScriptKind(ls, fileName, hostFileName, /*fromHostSnapshot*/ false));
                ensureHostSourceFileBound(hostSf, options);
                ensureTnbVersion(hostSf, hostFileName);
                sfCache.set(cacheKey, hostSf);
                return rememberStable(hostSf);
            }
        }

        // Default libs (lib.*.d.ts): stock LS token walks (FAR/highlights/rename)
        // traverse program.getSourceFiles() and surface declaration entries in
        // lib files; the bridge's never-host-parse rule dropped them from the
        // walk (sim-nav refs-missing cluster). Bundled libs are served via the
        // tsgo-backed skeleton below (issue #6): the RemoteNode view
        // carries statements/positions for LS token walks at a small fraction
        // of the host-AST memory, with getNamedDeclarations / getStart /
        // operator-keyword / jsDoc children patched to stock shape in
        // installRemoteNodeTraversalHooks.
        const hostContent = hostContentByFile.get(hostFileName);
        const text = hostContent?.text ?? host?.readFile?.(hostFileName) ?? "";
        const scriptKind = hostContent?.scriptKind ?? inferScriptKind(hostFileName);
        const sf = createSkeletonSourceFile(hostFileName, text, options.target ?? 99, scriptKind);
        const canon = canonicalSourceFilePath(hostFileName);
        const anySf = sf as any;
        anySf.path = canon;
        anySf.resolvedPath = canon;
        ensureTnbVersion(anySf, hostFileName);
        const backed = getTsgoBackedSourceFile(anySf);
        const result = backed ?? anySf;
        ensureTnbVersion(result, hostFileName);
        if (result && result !== anySf) {
            try {
                // Canonical path identity: BuilderState keys fileInfos and the
                // referencedMap by resolvedPath — it must match the light-stub
                // and builder-meta canonicalization or dependency edges dangle.
                if (result.resolvedPath === undefined) {
                    Object.defineProperty(result, "resolvedPath", { value: canon, writable: true, configurable: true });
                }
                if (result.path === undefined) {
                    Object.defineProperty(result, "path", { value: canon, writable: true, configurable: true });
                }
                if (result.originalFileName === undefined) {
                    Object.defineProperty(result, "originalFileName", { value: hostFileName, writable: true, configurable: true });
                }
            } catch {}
        }
        ensureFileModuleMeta(result);
        // Lib shells wrap the shared (client SourceFileCache) RemoteSourceFile;
        // a scan walk tags the per-program wrapper for eviction like any
        // other scan materialization — re-wrapping is a cache hit, not a
        // re-decode.
        if (forScan) {
            scanSfRecords.set(cacheKey, hostFileName);
            scheduleScanSfEviction(evictScanSfs);
        }
        sfCache.set(cacheKey, result);
        return result;
    };

    /** Host name -> names a peek asked for while this program held no host
     * AST for the file (__tnbPeekHostSourceFile). */
    const peekMissesByName = new Map<string, Set<string>>();

    const getOrCreateSourceFile = (fileName: string): any => {
        const sf = getOrCreateSourceFileWorker(fileName);
        if (sf) {
            const name = hostNameForQuery(resolveHostFileName(fileName, host));
            registerFullSf(name, sf);
            const missed = peekMissesByName.get(name);
            if (missed) {
                peekMissesByName.delete(name);
                programCtx.onHostSourceFileServed?.(missed);
            }
        }
        return sf;
    };

    /** Scan entry for light-stub AST delegates: same
     * one-instance registration as the pinned path (fullSfByName), but the
     * worker tags the materialization for idle eviction
     * (scheduleScanSfEviction). */
    const getOrCreateScanSourceFile = (fileName: string): any => {
        const sf = getOrCreateSourceFileWorker(fileName, /*forScan*/ true);
        if (sf) registerFullSf(hostNameForQuery(resolveHostFileName(fileName, host)), sf);
        return sf;
    };

    // Writable skeleton SourceFiles for diagnostics — Volar vue-tsc mutates
    // diagnostic.file.text during span remapping; tsgo RemoteSourceFile.text is read-only.
    const diagnosticSfCache = new Map<string, any>();
    const getDiagnosticSourceFile = (fileName: string): any => {
        // Normalize identity to the same key as host/full/light so a diagnostic
        // file matches the program SourceFile Volar remaps against, and so the
        // canonical path lines up across materializations (Axis C). Text lookup
        // stays on the raw fileName to preserve existing host-content hits.
        const hostFileName = resolveHostFileName(fileName, host);
        if (diagnosticSfCache.has(hostFileName)) return diagnosticSfCache.get(hostFileName);
        const hostContent = hostContentByFile.get(fileName) ?? hostContentByFile.get(hostFileName);
        const text = hostContent?.text ?? syncedOverlayTextOf(hostFileName) ?? host?.readFile?.(fileName) ?? "";
        const scriptKind = hostContent?.scriptKind ?? inferScriptKind(hostFileName);
        const sf = createSkeletonSourceFile(hostFileName, text, options.target ?? 99, scriptKind);
        const canon = canonicalSourceFilePath(hostFileName);
        const anyDiagSf = sf as any;
        anyDiagSf.path = canon;
        anyDiagSf.resolvedPath = canon;
        diagnosticSfCache.set(hostFileName, sf);
        return sf;
    };

    // Lightweight skeleton stub (no tsgo RPC) for getSourceFiles() —
    // BuilderProgram iterates all files for state creation but only needs
    // version + referencedFiles (metadata), not the AST. Returning the
    // skeleton avoids 1693 eager getSourceFile RPCs; only the ~700 files
    // the files actually linted pay the RPC via getSourceFile(fileName).
    // Stubs are shared process-wide (SharedLightStub): watch-mode lint
    // pins every generation's program, and a per-generation Map here was the
    // dominant quadratic retention (issue #11).
    // Pure-disk LS lint mode (tsslint CLI): LanguageServiceHost with snapshots
    // but no overlays / parsed host files / tsserver projectService. Fixed at
    // program creation — both inputs are. In this mode metadata-only consumers
    // (getSourceFiles walks, getSourceFileByPath from builder state / drain)
    // are served light stubs instead of materializing remote ASTs.
    const preferLightProgramFiles = !preferHostSourceFiles
        && typeof (programCtx.lsHost as any)?.getScriptSnapshot === "function";
    // Interactive tsserver (projectService present): enumeration views serve
    // a light stub for every file (issue #41).
    // Other modes keep content-gated materialization in the view.
    const tsserverWalk = !!(lsHost as any)?.projectService;
    // Mirror of the getBuilderMetaState fetch gate, for shared-stub version getters.
    const builderMetaEnabled = !((options as any).tscBuild && !options.incremental && !options.composite);
    // Per-program host-version snapshot for the createLanguageService path: a
    // content-only edit (host.getScriptVersion bump) must recreate the program
    // so tsgo re-reads the host content. Captured in this program's closure
    // scope — never read by versionForFile/tnbSharedStubVersion, so
    // sourceFile.version stays the Go content hash everywhere.
    let lsHostVersionSnapshot: Map<string, string> | undefined;
    if (!tsserverWalk && typeof lsHost?.getScriptVersion === "function") {
        const snap = new Map<string, string>();
        for (const fn of getSourceFileNames()) {
            const hv = lsHost.getScriptVersion(fn);
            snap.set(fn, typeof hv === "string" && hv.length ? hv : "1");
        }
        lsHostVersionSnapshot = snap;
    }
    const getOrCreateLightSourceFile = (fileName: string): any => {
        // Use the SAME host-name normalization as getOrCreateSourceFile
        // (resolveHostFileName + folded-Path recovery), not the weaker
        // toHostFileName. Otherwise a relative / backslash / un-normalized /
        // case-folded input would give the light stub a different
        // fileName+path than the full/host SF for the same logical file,
        // silently drifting the BuilderState fileInfos key (Axis C).
        return lightStubForHostFile(hostNameForQuery(resolveHostFileNameMemoized(fileName, host)));
    };
    const configStubs = _lightSfByConfig.get(configFilePath) ?? new Map<string, any>();
    _lightSfByConfig.set(configFilePath, configStubs);
    const lightStubForHostFile = (hostFileName: string): any => {
        const key = canonicalSourceFilePath(hostFileName);
        let sf = configStubs.get(key);
        if (!sf) {
            // Metadata-only SourceFile stub: no host.readFile, no computeLineStarts,
            // no AST. BuilderProgram state creation only needs these fields to key
            // fileInfos and to ask for referenced/imported files (empty here).
            // tsserver getScriptInfos() requires ScriptInfo for every returned file;
            // default libs are not opened as ScriptInfo — exclude them here.
            sf = new SharedLightStub(hostFileName, configFilePath, builderMetaEnabled, options.target ?? 99);
            ensureFileModuleMeta(sf);
            configStubs.set(key, sf);
        }
        return sf;
    };
    // Raw-path → host-name memo: skips repeated resolveHostFileName
    // normalization (path.normalize/resolve) on the builder's hot path. Only
    // absolute paths are memoized — resolveHostFileName is host-dependent for
    // relative ones. It memoizes the name, not the stub: a stub lives only as
    // long as its file's content version (evictChangedLightStubs).
    const getLightSourceFileByRawPath = (pathStr: string): any => {
        if (pathStr.charCodeAt(0) !== 47 /* '/' */) return getOrCreateLightSourceFile(pathStr);
        let hostFileName = _lightSfHostNameByRawPath.get(pathStr);
        if (hostFileName === undefined) {
            hostFileName = hostNameForQuery(resolveHostFileNameMemoized(pathStr, host));
            _lightSfHostNameByRawPath.set(pathStr, hostFileName);
        }
        return lightStubForHostFile(hostFileName);
    };

    // Live materializer for light-stub AST delegation (SharedLightStub):
    // refreshed per generation, so stub getters always read current content.
    // The delegate goes through the scan entry (B-3): files a whole-program
    // walk (find-all-references' import tracker reads every file's imports)
    // upgrades are tagged for idle eviction.
    _lightStubMaterializerByConfig.set(configFilePath, getOrCreateScanSourceFile);

    const tsgoFileArg = (fileName: string | undefined) => fileName ? toTsgoFileName(fileName) : fileName;

    // Program membership check — stock Program.getSourceFile returns undefined
    // for files outside the program, and hosts rely on that (Volar
    // component-meta probes getSourceFile and re-roots the file via
    // getScriptFileNames when it is missing, e.g. component.tsx that the
    // tsconfig's wildcard extension priority skipped in favor of component.ts).
    // Fabricating a SourceFile here would mask the miss and later checker RPCs
    // would fail with "source file not found". Names ride the shared epoch
    // entry (see getTsgoSourceFileNames).
    const programContainsFile = (fileName: string): boolean => {
        const proj = liveProject();
        const nameSet = tsgoSourceFileNames(configFilePath, proj).nameSet;
        // Callers pass raw user paths (stock program.getSourceFile normalizes
        // via toPath): a Windows backslash path must resolve to the same
        // member — the nameSet only carries forward-slash forms.
        const resolvedFn = resolveHostFileNameMemoized(fileName, host);
        const hit = nameSet.has(toHostFileName(resolvedFn))
            || nameSet.has(canonicalSourceFilePath(resolvedFn));
        return hit;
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
    //
    // getProgramDiagnostics is called once per source file by the builder's
    // ensureHasErrorsForState walk (the overlay intentionally surfaces the
    // whole-program result regardless of the file argument), so one RPC per
    // project replaces thousands of identical ones.
    let programDiagnosticsCache: { proj: TsgoSync.Project; result: readonly any[] } | undefined;
    // Build-mode (tsc -b) global diagnostics: the solution builder asks twice
    // per project (emitFilesAndReportErrors + buildInfo hasSyntaxOrGlobalErrors).
    // The wire call joins the whole-program pass updateSnapshot's prefetch
    // already started (Go singleflight) and memoizes it — the warm memo is
    // what getDiagnosticsBatch and emitBuildInfo then consume.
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
    let perFileDiagCache: { proj: TsgoSync.Project; syntactic: Map<string, readonly any[]>; semantic: Map<string, readonly any[]> } | undefined;
    const getPerFileDiagCache = (proj: TsgoSync.Project) => {
        if (!perFileDiagCache || perFileDiagCache.proj !== proj) {
            perFileDiagCache = { proj, syntactic: new Map(), semantic: new Map() };
            // Build mode: the builder asks for both kinds for every program
            // file (buildinfo walk + emitFilesAndReportErrors) — ~2 RPCs per
            // file whose Go-side results are already memoized after the
            // prefetched whole-program pass, so the cost was almost entirely
            // per-call bridge overhead. One batch RPC fills the memo up
            // front; files the batch does not cover (host-virtual name
            // mismatches) still fall through to the per-file RPC below.
            // Never batch for interactive hosts: an editor asks for one open
            // file, not the whole program.
            if ((options as any).tscBuild) {
                const entries = proj.program.getDiagnosticsBatch() ?? [];
                for (const entry of entries) {
                    const hostFileName = wireFileNameToHost(entry.fileName);
                    const syntactic = mapTsgoDiagnostics(entry.syntactic, getDiagnosticSourceFile);
                    const semantic = mapTsgoDiagnostics(entry.semantic, getDiagnosticSourceFile);
                    // Builder callers pass sourceFile.fileName, which may be
                    // the canonical (lowercased) path rather than tsgo's
                    // original-casing name — index under both.
                    for (const key of new Set([hostFileName, canonicalSourceFilePath(hostFileName)])) {
                        perFileDiagCache.syntactic.set(key, syntactic);
                        perFileDiagCache.semantic.set(key, semantic);
                    }
                }
            }
        }
        return perFileDiagCache;
    };
    const getSyntacticDiagnosticsForFile = (proj: TsgoSync.Project, fileName: string): readonly any[] => {
        const cache = getPerFileDiagCache(proj);
        let result = cache.syntactic.get(fileName);
        if (!result) {
            result = mapTsgoDiagnostics(proj.program.getSyntacticDiagnostics?.(tsgoFileArg(fileName)), getDiagnosticSourceFile);
            cache.syntactic.set(fileName, result);
        }
        return result;
    };
    const getSemanticDiagnosticsForFile = (proj: TsgoSync.Project, fileName: string): readonly any[] => {
        const cache = getPerFileDiagCache(proj);
        let result = cache.semantic.get(fileName);
        if (!result) {
            result = mapTsgoDiagnostics(proj.program.getSemanticDiagnostics?.(tsgoFileArg(fileName)), getDiagnosticSourceFile);
            cache.semantic.set(fileName, result);
        }
        return result;
    };

    // ── Builder-state metadata (BuilderState.create / tsslint layer-2) ──
    // One batch RPC per tsgo project supplies, for every program file, the
    // content-hash version, the referenced-file edges, global-scope effect and
    // implied module format — computed in Go by the same graph walk tsgo's own
    // --incremental buildinfo uses (import symbols resolve at alias level; no
    // semantic pass). BuilderState.create consumes this via tnbBuilderFileMetas
    // instead of re-deriving the graph through per-import checker RPCs, and
    // SourceFile.version getters below read the same map so the versions the
    // builder serializes into buildinfo are content-derived and stable across
    // sessions (the old constant "1" made every file look unchanged forever —
    // stale type-aware lint results for dependents of an edited file).
    const getBuilderMetaState = () => {
        // Resolve the CURRENT generation's project: shared light stubs created
        // by earlier generations call this through their version getter. Cache
        // only — the creation-time capture is disposed by the first sync, and
        // a version getter must degrade (undefined), never serve stale meta.
        const proj = _projectCache.get(configFilePath);
        if (!proj?.program) return undefined;
        // Non-incremental build-mode projects (tsc -b / vue-tsc -b over plain
        // noEmit tsconfigs, e.g. Nuxt-generated ones): the graph has no
        // consumer — Go writes the (non-incremental) buildinfo itself, and the
        // JS builder starts from a fresh state (the non-incremental buildinfo
        // restores no old program), where the fresh-state drain gate already
        // skips reference propagation. Fetching it would force a whole-program
        // hash + referenced-files walk per project (~300ms each) purely to be
        // discarded. Incremental/composite projects keep the fetch — their
        // buildinfo diff and change propagation consume it — and Go serves it
        // from the already-built incremental snapshot at no extra cost.
        if ((options as any).tscBuild && !options.incremental && !options.composite) return undefined;
        // Shared per-config store: one live generation, replaced per snapshot
        // instead of pinned per program (issue #11).
        return ensureBuilderMetaCurrent(configFilePath, proj);
    };
    /** Attach Go builder-graph implied module format for explainFiles / watch logging. */
    const ensureFileModuleMeta = (sf: any): void => {
        if (!sf || sf.impliedNodeFormat !== undefined) return;
        const rawName = sf.fileName ?? sf.originalFileName;
        if (typeof rawName !== "string" || !rawName) return;
        const hostFileName = resolveHostFileName(rawName, host);
        const implied = getBuilderMetaState()?.byHostFile.get(hostFileName)?.impliedFormat;
        if (implied !== undefined) sf.impliedNodeFormat = implied;
    };
    const goProgram = () => liveProject().program;
    const programFileId = (file: any) => {
        const name = file?.fileName ?? file?.originalFileName;
        return typeof name === "string" && name ? tsgoFileArg(name) : undefined;
    };
    const usagePosition = (usage: any): number | undefined => {
        if (!usage) return undefined;
        const sf = usage.getSourceFile?.();
        if (!sf || typeof usage.getStart !== "function") return undefined;
        try { return usage.getStart(sf); } catch { return undefined; }
    };
    // Project-reference-aware per-file options via tsgo program RPC.
    const optionsForFile = (file?: any) => {
        if (!file) return options;
        const id = programFileId(file);
        if (!id) return options;
        // Stock (program.ts:3800-3802) varies the answer per file only through
        // project-reference redirects; with no references every file answers
        // the program options, so one RPC per project generation suffices
        // (module resolution asks once per program file — 1,064 RPCs on the
        // 1k-file ESLint corpus). Keyed on the live project wrapper so the
        // memo dies with its snapshot generation (#41); with references the
        // per-file RPC stays (a redirected file answers its referenced
        // project's options).
        if (projectReferences?.length || options.projectReferences?.length) {
            try { return goProgram()?.getCompilerOptionsForFile?.(id) ?? options; } catch { return options; }
        }
        try {
            const proj = liveProject();
            let memo = _optionsForFileMemo.get(proj);
            if (memo === undefined) {
                memo = proj.program?.getCompilerOptionsForFile?.(id) ?? options;
                _optionsForFileMemo.set(proj, memo);
            }
            return memo;
        } catch { return options; }
    };
    const shouldTransformImportCallForFile = (file: any): boolean => {
        if (!file) return false;
        const id = programFileId(file);
        if (!id) return false;
        try {
            const moduleKind = ts.getEmitModuleKind(optionsForFile(file));
            if ((ModuleKind.Node16 <= moduleKind && moduleKind <= ModuleKind.NodeNext) || moduleKind === ModuleKind.Preserve) {
                return false;
            }
            const fmt = goProgram()?.getEmitModuleFormatOfFile?.(id);
            return typeof fmt === "number" && fmt < ModuleKind.ES2015;
        } catch { return false; }
    };
    /** Content-derived SourceFile version: Go hash when known, host script version otherwise. */
    const versionForFile = (hostFileName: string): string => {
        const meta = getBuilderMetaState()?.byHostFile.get(hostFileName);
        if (meta) return meta.version;
        const hv = hostForLs()?.getScriptVersion?.(hostFileName) ?? host?.getScriptVersion?.(hostFileName);
        return typeof hv === "string" && hv.length ? hv : "1";
    };
    _tnbVersionForFile = versionForFile;
    // Root-file membership for buildinfo serialization (builder.ts tryAddRoot
    // consults this instead of materializing each SourceFile to inspect
    // fileIncludeReasons, which the thin program does not track).
    let rootPathSetCache: Set<string> | undefined;
    // A host with no root source of its own (no getScriptFileNames, no
    // projectService: a CompilerHost, a watch program's) gives the program's
    // rootNames, fixed for the program's life — a root added is a new
    // program — so its root names are collected once. watch.getProgram()
    // compares them with the host's on every call (isProgramUptoDate), and
    // typescript-estree calls it for every linted file.
    let fixedRootFileNames: string[] | undefined;
    const getRootFileNames = (): string[] => {
        const lsHost = programCtx.lsHost;
        if (lsHost?.getScriptFileNames || lsHost?.projectService) return collectTsgoOpenFileNames(lsHost, rootNames as string[]);
        return fixedRootFileNames ??= collectTsgoOpenFileNames(lsHost, rootNames as string[]);
    };
    const isRootFilePath = (path: any): boolean => {
        if (!rootPathSetCache) {
            rootPathSetCache = new Set();
            for (const fn of getRootFileNames()) {
                rootPathSetCache.add(canonicalSourceFilePath(fn));
            }
        }
        return rootPathSetCache.has(String(path));
    };

    // Stock Program learns realpath→symlinked-dir mappings as a byproduct of
    // JS module resolution, and Project.getSymlinkCache seeds itself from
    // program.forEachResolvedModule (setSymlinksFromResolutions →
    // guessDirectorySymlink). That cache is how module-specifier computation
    // maps a pnpm realpath (…/node_modules/.pnpm/<key>/node_modules/vue/…)
    // back to the importable specifier "vue". Our resolutions live on the Go
    // side, leaving the cache empty — and with no symlinked candidate,
    // tryGetModuleNameAsNodeModule mis-parses the realpath into a garbage
    // ".pnpm/<key>/node_modules/vue" specifier, tripping
    // Debug.assert(moduleSpecifier === data.moduleSpecifier) in
    // getCompletionEntryCodeActionsAndSourceDisplay (auto-import completion
    // details, volar #4577). Synthesize the same (resolvedFileName,
    // originalPath) pairs from the pnpm layout instead: a package in the
    // store <root>/node_modules/.pnpm/… may be linked from <root>/node_modules
    // (single-package layout) or from any workspace package's node_modules
    // (e.g. <root>/test-workspace/node_modules), so probe every ancestor
    // directory of the program's non-store files and keep candidates that
    // host.realpath proves are symlinks to the store package dir.
    const pnpmOriginalPkgDirByRealDir = new Map<string, string>(); // "" = probed, no symlink
    let symlinkProbeDirs: string[] | undefined;
    const getSymlinkProbeDirs = (): string[] => {
        if (symlinkProbeDirs) return symlinkProbeDirs;
        const dirs = new Set<string>();
        for (const fileName of getSourceFileNames()) {
            if (fileName.includes("/node_modules/.pnpm/")) continue;
            for (let d = fileName.slice(0, fileName.lastIndexOf("/")); d.length > 1; d = d.slice(0, d.lastIndexOf("/"))) {
                if (dirs.has(d)) break; // already walked from a sibling file
                dirs.add(d);
            }
        }
        return symlinkProbeDirs = [...dirs];
    };
    const pnpmOriginalPathFor = (fileName: string): string | undefined => {
        const m = /^(.*)\/node_modules\/\.pnpm\/[^/]+\/node_modules\/((?:@[^/]+\/)?[^/]+)(\/.*)$/.exec(fileName);
        if (!m) return undefined;
        const realPkgDir = fileName.slice(0, fileName.length - m[3].length);
        let originalPkgDir = pnpmOriginalPkgDirByRealDir.get(realPkgDir);
        if (originalPkgDir === undefined) {
            originalPkgDir = "";
            const storeRoot = m[1];
            const candidates = getSymlinkProbeDirs()
                .filter((d) => d === storeRoot || d.startsWith(storeRoot + "/"))
                .sort((a, b) => a.length - b.length); // prefer shallow (stock's module-path sort does the same)
            for (const d of candidates) {
                const candidate = `${d}/node_modules/${m[2]}`;
                try {
                    const real = host?.realpath?.(candidate);
                    if (real ? canonicalSourceFilePath(real) === canonicalSourceFilePath(realPkgDir) : !!host?.directoryExists?.(candidate)) {
                        originalPkgDir = candidate;
                        break;
                    }
                } catch { /* best-effort: try the next candidate */ }
            }
            pnpmOriginalPkgDirByRealDir.set(realPkgDir, originalPkgDir);
        }
        return originalPkgDir === "" ? undefined : originalPkgDir + m[3];
    };

    /** Stock program diagnostics container, created lazily per program instance (see getProgramDiagnosticsContainer). */
    let diagnosticsContainer: any;
    /** Per-program symlink cache for hosts without one (see getSymlinkCache). */
    let symlinkCache: any;

    // Wire-query freshness: every lsnav call below reads the cached project's
    // snapshotId, which only advances on thin-program rebuilds; a host edit
    // that hasn't triggered one yet serves a stale (or disposed) snapshot —
    // "snapshot N not found" (sim-xfile references on .vue, #5847
    // completions). Sync the requesting file's overlay (via the checker's
    // registered sync hook — same indirection as tsgoLsApiRequest) and
    // re-read the project before the RPC. The live read is unconditional —
    // the creation-time capture is disposed by the first sync, never a
    // fallback.
    const syncedProjectForQuery = (fileName: string): any => {
        if (isOverlayCandidatePath(fileName)) {
            _overlaySyncByConfig.get(configFilePath!)?.(fileName);
        }
        return liveProject();
    };

    // getSourceFiles(). Stock returns its program's one `files` array, and
    // watch.getProgram() walks it on every call (isProgramUptoDate), which
    // typescript-estree makes once per linted file. This array is that one
    // array: built per names entry, it stays what a fresh walk would build
    // while (1) the names entry is the same (Go reported no change), (2) no
    // light stub was evicted (_lightStubEvictions), (3) every full-SF
    // registration updated its slot in place (registerFullSf) and none was
    // dropped (dropFullSf clears it), (4) a host-content file still gets the
    // same SourceFile (checked per call above). Which branch serves a name
    // is fixed per program except under a language-service host that has
    // getScriptSnapshot without tsserver or pure-disk light mode: there
    // hostHasScriptSnapshot is the host's per-call answer, so that host
    // class walks on every call.
    // Default libraries join the view under a language-service host
    // (tsserver's included): find-all-references, highlights and rename walk
    // them for their declarations and uses, like stock. A compiler host's
    // consumers do not, and its builder would ask Go for every library's
    // diagnostics (a watch program over 2,000 files: +0.5 s per creation).
    const libsInView = typeof (lsHost as any)?.getScriptSnapshot === "function";
    const sourceFilesViewIsStable = tsserverWalk || preferLightProgramFiles || typeof (lsHost as any)?.getScriptSnapshot !== "function";
    const collectSourceFiles = (names: readonly string[]): NonNullable<typeof sourceFilesView> => {
        const files: any[] = [];
        let hostContent: [string, number][] | undefined;
        // Pure-disk LS lint (tsslint CLI: LanguageServiceHost, no overlays,
        // no tsserver): whole-program consumers of getSourceFiles()
        // (BuilderState, buildinfo serialization, hasErrors scans) need only
        // metadata, so light stubs skip one remote-AST fetch per program
        // file. Under tsserver the walk is light too (issue #41): every
        // cold-open enumerator (auto-import scan, telemetry, resolution-
        // cache finish) reads only path metadata, and FAR/import-tracker
        // upgrades files on demand through the stub's delegating getters.
        // vue-tsc (preferHost via overlays, no projectService) keeps
        // content-gated materialization to avoid --build OOM.
        for (const name of names) {
            if (isHostLibFile(name) && !libsInView) continue;
            let sf: any;
            // name is host-form already (getSourceFileNames decode boundary).
            // tsserverWalk: every file is a delegating light stub (B-1);
            // other modes keep content-gated materialization.
            if (!preferLightProgramFiles && !tsserverWalk && fileHasHostSourceContent(name, name)) {
                sf = getOrCreateSourceFile(name);
                (hostContent ??= []).push([name, sf ? files.length : -1]);
            }
            else {
                // Identity before stub (see fullSfByName).
                sf = fullSfByName.get(name) ?? getOrCreateLightSourceFile(name);
            }
            if (sf) files.push(sf);
        }
        return { names, stubEvictions: _lightStubEvictions, files, hostContent };
    };

    const thinProgram: any = {
        // Marks this as a tsgo-backed program: its SourceFiles come straight from
        // tsgo and are never acquired via the LanguageService document registry.
        // LanguageService.cleanupSemanticCache uses this to skip the (otherwise
        // mandatory) releaseDocumentWithKey pass, which would fault on the missing
        // registry bucket and abort ConfiguredProject.close mid-teardown.
        isTsgoBackedProgram: true,
        __tnbGetSourceVersion: (fileName: string): string | undefined => {
            // Must return the exact value SourceFile.version reports for the
            // same file, so isProgramUptoDate's version comparison is a no-op
            // (content edits are handled by __tnbSyncOverlay, not a rebuild).
            // getSourceFiles() serves fullSfByName hits (host-parsed files whose
            // version is the host script version) and light stubs (version is the
            // Go content hash via tnbSharedStubVersion); mirror that same lookup.
            const full = fullSfByName.get(fileName);
            if (full) return full.version;
            return getOrCreateLightSourceFile(fileName).version;
        },
        __tnbIsProgramUptoDate: (_rootFileNames: readonly string[], currentOptions: any): boolean => {
            // Structure-shape check (file set + structure-affecting options) —
            // shared by tsserver and createLanguageService.
            let shapes = typeof lsHost === "object" && lsHost !== null ? _programShapeByHost.get(lsHost) : undefined;
            const shapeMap = shapes ?? _programShapeNoHost;
            const prevShape = shapeMap.get(configFilePath);
            if (!prevShape) return false;
            const shapeFileNames = tsgoSourceFileNames(configFilePath, liveProject()).sortedNames;
            if (!(
                shapeFileNames.length > 0
                && prevShape.fileNames.length === shapeFileNames.length
                && prevShape.fileNames.every((n, i) => n === shapeFileNames[i])
                && !ts.changesAffectModuleResolution(prevShape.options, currentOptions)
                && !ts.optionsHaveChanges(prevShape.options, currentOptions, ts.sourceFileAffectingCompilerOptions)
            )) {
                return false;
            }
            // createLanguageService (non-projectService): a content-only edit has
            // no structure change, so also check the per-program host-version
            // snapshot captured in this program's scope (never sourceFile.version).
            if (!tsserverWalk) {
                if (!lsHostVersionSnapshot) return false;
                for (const fn of lsHostVersionSnapshot.keys()) {
                    const prev = lsHostVersionSnapshot.get(fn);
                    const hv = lsHost?.getScriptVersion?.(fn);
                    const cur = typeof hv === "string" && hv.length ? hv : "1";
                    if (prev !== cur) return false;
                }
            }
            return true;
        },
        __tnbSyncOverlay: (): void => {
            if (tsserverWalk) _overlaySyncByConfig.get(configFilePath!)?.();
        },
        /** The host SourceFile this program already materialized for the
         * file's current version, without materializing one (getHostBoundSf).
         * A miss is remembered until a request's getSourceFile serves the
         * file (onHostSourceFileServed). */
        __tnbPeekHostSourceFile: (fileName: string): any => {
            const { hostFileName, cacheKey } = sfCacheSlot(fileName);
            const sf = sfCache.get(cacheKey);
            if (!sf) {
                let names = peekMissesByName.get(hostFileName);
                if (!names) peekMissesByName.set(hostFileName, names = new Set());
                names.add(fileName);
            }
            return sf;
        },
        __tnbInvalidateHostSourceFile: (fileName: string): void => {
            // A content edit pushed via updateSnapshot leaves the JS-side host
            // SourceFile caches stale: sfCache keys on host.getScriptVersion,
            // which tsserver reports as a constant, so a version-keyed miss
            // never fires and the old host AST/text is served against the fresh
            // Go snapshot (semantic highlights computed off stale positions).
            // Drop every JS-side materialization of this file so the next
            // getSourceFile re-parses the fresh host snapshot.
            const rawHostName = resolveHostFileName(fileName, host);
            const hostFileName = hostNameForQuery(rawHostName);
            dropFullSf(hostFileName);
            diagnosticSfCache.delete(rawHostName);
            diagnosticSfCache.delete(hostFileName);
            const prefix = hostFileName + "@";
            for (const key of sfCache.keys()) {
                if (key.startsWith(prefix)) sfCache.delete(key);
            }
        },
        getRootFileNames,
        getCompilerOptions: () => options,
        getSourceFileNames,
        getSourceFile: (fileName: string) => {
            // Mirror stock Program.getSourceFile: undefined for non-members so
            // hosts (Volar component-meta) can detect the miss and re-root the
            // file. Lib files keep the permissive path (host lib paths differ
            // from tsgo's bundled libs).
            if (!isHostLibFile(toHostFileName(fileName)) && !programContainsFile(fileName)) {
                return undefined;
            }
            return getOrCreateSourceFile(fileName);
        },
        // BuilderProgram mostly calls getSourceFileByPath while constructing
        // fileInfos / dependency state. It only needs source-file metadata
        // there, not the AST. Returning a light stub avoids eager
        // RemoteSourceFile materialisation for every program file.
        // Host-overlay / open files must use the full SourceFile so
        // toLineColumnOffset (go-to-definition span conversion) sees real line maps.
        getSourceFileByPath: (path: any) => {
            const pathStr = String(path);
            // Membership gate (issue #7): stock Program.getSourceFileByPath
            // returns undefined for non-members — Project.containsScriptInfo
            // relies on that to answer "does this project contain the file".
            // Ungated, tsserver materialized an SF for ANY path here, so
            // containsFile over-reported and the session's per-project
            // references worker routed findReferences into non-member
            // projects whose (gated) getSourceFile then threw "Could not find
            // source file". Lib files keep the permissive path, mirroring
            // getSourceFile above.
            if (!isHostLibFile(toHostFileName(pathStr)) && !programContainsFile(pathStr)) {
                return undefined;
            }
            // Pure-disk lint: the builder's affected-file drain calls this once
            // per changed file (and per graph node on incremental runs). A
            // host-snapshot probe here would CREATE a host snapshot
            // (tsslint's getScriptSnapshot reads the file from disk and caches
            // it), turning every metadata lookup into a disk read + fs.stat +
            // remote-AST RPC via getOrCreateSourceFile. Builder machinery only
            // needs metadata here — serve the memoized light stub directly.
            // Exception: stock include-reason consumers (explainFiles, FAR
            // getReferencesForNonModule) index imports/referencedFiles off the
            // referencing file's SourceFile — a light stub's empty arrays would
            // crash those walks (the probe is a bare Set check until
            // getFileIncludeReasons has been fetched).
            if (preferLightProgramFiles) {
                const incHostName = includeReasonReferencingHostName(pathStr);
                if (incHostName !== undefined) {
                    return getOrCreateSourceFile(incHostName);
                }
                // Identity before stub: a file already materialized in this
                // program must come back as THE same instance (fullSfByName).
                return fullSfByName.get(hostNameForQuery(pathStr)) ?? getLightSourceFileByRawPath(pathStr);
            }
            // Under tsserver every walk entry is a light stub whose AST fields
            // delegate to the live program on demand (SharedLightStub) —
            // including extra-extension virtual files, whose text rides the
            // synced-overlay mirror (no raw-SFC text). The full host AST for a
            // file is created only by per-file getSourceFile or the
            // include-reasons walk — no whole-program JS AST at project load
            // (issue #41/B-1). Do NOT key this on preferHost — vue-tsc
            // overlays set preferHost without projectService and OOM if the
            // whole program is materialized.
            const incHostName = includeReasonReferencingHostName(pathStr);
            if (incHostName !== undefined) {
                return getOrCreateSourceFile(incHostName);
            }
            if (!tsserverWalk && fileHasHostSourceContent(pathStr, pathStr)) {
                return getOrCreateSourceFile(pathStr);
            }
            // Identity before stub (see fullSfByName above).
            return fullSfByName.get(hostNameForQuery(pathStr)) ?? getOrCreateLightSourceFile(pathStr);
        },
        getSourceFiles: () => {
            const names = tsgoSourceFileNames(configFilePath, liveProject()).names;
            if (!sourceFilesViewIsStable) return collectSourceFiles(names).files;
            let view = sourceFilesView;
            if (view && view.names === names && view.stubEvictions === _lightStubEvictions) {
                // A host-content file is served what getOrCreateSourceFile
                // serves now (its cache keys on the host's script version);
                // a new SourceFile lands in its slot through registerFullSf.
                for (const [name, slot] of view.hostContent ?? []) {
                    const sf = getOrCreateSourceFile(name);
                    if (slot < 0 ? sf !== undefined : view.files[slot] !== sf) {
                        view = undefined;
                        break;
                    }
                }
            }
            else view = undefined;
            return (sourceFilesView = view ?? collectSourceFiles(names)).files;
        },
        getTypeChecker: () => checker,
        // Stock completion details compare these against the batch export map
        // by object identity, so both symbols stay in the registry domain.
        getCompletionEntryDataSymbols: (fileName: string | undefined, ambientModuleName: string | undefined, exportName: string) => {
            const moduleSymbol = ambientModuleName
                ? checker.tryFindAmbientModule(ambientModuleName)
                : fileName
                    ? checker.getModuleSymbolForSourceFile(thinProgram.getSourceFile(fileName))
                    : undefined;
            if (!moduleSymbol) return undefined;
            const symbol = checker.getExportForCompletionEntryData(exportName, moduleSymbol);
            return symbol ? { moduleSymbol, symbol } : undefined;
        },
        resolveCompletionItemTsgo: (fileName: string, position: number, name: string, source: string | undefined, data: any, formatOptions: any, preferences: any) => {
            const proj = liveProject();
            const result = proj.request("resolveCompletionItem", {
                data: { fileName: tsgoFileArg(fileName), position, name, source, ...data },
                // lsutil.UserPreferences decodes stock's raw `unstable` section
                // (UnmarshalJSONFrom); its generated type names only the parsed fields.
                preferences: { unstable: { ...formatOptions, ...preferences } } as TsgoSync.UserPreferences,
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
        getOptionsDiagnostics: () => [],
        getSemanticDiagnostics: (sourceFile?: any) => {
            const proj = liveProject();
            if (sourceFile?.fileName) return getSemanticDiagnosticsForFile(proj, sourceFile.fileName);
            return mapTsgoDiagnostics(proj.program.getSemanticDiagnostics?.(), getDiagnosticSourceFile);
        },
        getSyntacticDiagnostics: (sourceFile?: any) => {
            const proj = liveProject();
            if (sourceFile?.fileName) return getSyntacticDiagnosticsForFile(proj, sourceFile.fileName);
            return mapTsgoDiagnostics(proj.program.getSyntacticDiagnostics?.(), getDiagnosticSourceFile);
        },
        // Stock contract: options/global-level diagnostics with NO per-file
        // semantic pass — stock returns the checker's deferred global
        // collection, which is options-level on a cold program and only grows
        // with globals discovered by checks already run. The tsgo wire
        // getGlobalDiagnostics forces a whole-program semantic pass (upstream
        // engine design, api/session.go handleGetGlobalDiagnostics — not ours
        // to override), and tsserver calls this on every cold configured-
        // project load via sendConfigFileDiagEvent, so the full pass was paid
        // on a path stock serves for free (~1.5s on hoppscotch-common). tsgo's
        // cheap equivalent is GetProgramDiagnostics (options + program-level
        // diagnostics), memoized by the sibling method. Residual gap: file-less
        // globals tsgo discovers while checking files are not included — the
        // wire has no cheap "pool globals so far" read.
        //
        // Build mode (tsc -b) takes the wire call instead: the builder's two
        // asks per project arrive after updateSnapshot's prefetch has already
        // started the whole-program pass, so the RPC joins it (singleflight)
        // instead of running a second pass — and the memo it seeds is what
        // getDiagnosticsBatch (warm ~3ms vs ~2s cold) and emitBuildInfo
        // (seeded ~11ms vs ~900ms re-check) consume. Delegating here stranded
        // that memo chain: the pass ran twice and elk's vue-tsc -b went 3.5s
        // -> 5.8s wall (bridge.8 regression).
        getGlobalDiagnostics: (options as any).tscBuild
            ? () => {
                const proj = liveProject();
                if (!globalDiagnosticsCache || globalDiagnosticsCache.proj !== proj) {
                    globalDiagnosticsCache = { proj, result: [...unknownLibDiagnostics, ...mapTsgoDiagnostics(proj.program.getGlobalDiagnostics?.(), getDiagnosticSourceFile)] };
                }
                return globalDiagnosticsCache.result;
            }
            : () => thinProgram.getProgramDiagnostics(),
        getSuggestionDiagnostics: (sourceFile?: any) => {
            const raw = sourceFile?.fileName
                ? liveProject().program?.getSuggestionDiagnostics?.(tsgoFileArg(sourceFile.fileName))
                : liveProject().program?.getSuggestionDiagnostics?.();
            return mapTsgoDiagnostics(raw, getDiagnosticSourceFile);
        },
        getDeclarationDiagnostics: (sourceFile?: any) => {
            const proj = liveProject();
            // Per-file requests stay per-file: a whole-program declaration pass
            // covers files (shared includes, cross-project sources) whose decl
            // check the builder never asks for, and measures slower than the
            // union of the per-file calls on many-small-project solutions.
            if (sourceFile?.fileName) {
                return mapTsgoDiagnostics(proj.program.getDeclarationDiagnostics?.(tsgoFileArg(sourceFile.fileName)), getDiagnosticSourceFile);
            }
            // Whole-program requests are memoized per tsgo project object
            // (same invalidation rule as programDiagnosticsCache).
            if (!declarationDiagnosticsCache || declarationDiagnosticsCache.proj !== proj) {
                declarationDiagnosticsCache = { proj, result: mapTsgoDiagnostics(proj.program.getDeclarationDiagnostics?.(), getDiagnosticSourceFile) };
            }
            return declarationDiagnosticsCache.result;
        },
        getDiagnostics: () => [],
        getBindAndCheckDiagnostics: (sourceFile?: any) => {
            const proj = liveProject();
            if (sourceFile?.fileName) {
                return [
                    ...getSyntacticDiagnosticsForFile(proj, sourceFile.fileName),
                    ...getSemanticDiagnosticsForFile(proj, sourceFile.fileName),
                ];
            }
            return [
                ...mapTsgoDiagnostics(proj.program.getSyntacticDiagnostics?.(), getDiagnosticSourceFile),
                ...mapTsgoDiagnostics(proj.program.getSemanticDiagnostics?.(), getDiagnosticSourceFile),
            ];
        },
        getProgramDiagnostics: () => {
            const proj = liveProject();
            if (!programDiagnosticsCache || programDiagnosticsCache.proj !== proj) {
                programDiagnosticsCache = { proj, result: [...unknownLibDiagnostics, ...mapTsgoDiagnostics(proj.program.getProgramDiagnostics?.(), getDiagnosticSourceFile)] };
            }
            return programDiagnosticsCache.result;
        },
        // Go-reported missing paths (batch RPC, epoch-memoized): tsc --watch
        // and tsserver install file watchers from this list
        // (updateMissingFilePathsWatch), and isProgramUptoDate re-checks them.
        getMissingFilePaths: () => getMissingFilePaths(),
        // Vestigial: stock's creation-pipeline name→file lookup. TNB's file
        // lookups go through getSourceFile/getSourceFileByPath (Go is the
        // membership authority); nothing on a TNB path consults this map, and
        // filling it would mean materializing every program SourceFile.
        getFilesByNameMap: () => new Map(),
        // Go binder-collected classifiable-name union (batch RPC,
        // epoch-memoized): the v1 semantic classifier's identifier pre-filter
        // (services getEncodedSemanticClassifications, Original format).
        getClassifiableNames: () => getClassifiableNames(),
        getCommonSourceDirectory: () => "",
        getCurrentDirectory: () => host?.getCurrentDirectory?.() ?? process.cwd(),
        // Same canonicalization rule as canonicalSourceFilePath — the builder
        // uses this for toPath on root names and buildinfo-relative paths, so
        // it must agree with SourceFile.path/resolvedPath or fileInfos keys
        // and referencedMap edges drift apart.
        getCanonicalFileName: (fileName: string) => canonicalSourceFilePath(fileName),
        // BuilderState.create hook: whole-program builder metadata from Go
        // (content-hash versions + referenced-file graph). See the builder-meta
        // block above.
        tnbBuilderFileMetas: () => getBuilderMetaState()?.byPath,
        // Batch auto-import export index (exportInfoMap cold populate).
        // RPC errors propagate: an "undefined = no batch data" result is only
        // legitimate when Go says so — degrading a bridge failure to the
        // per-module fallback once hid a disposed-snapshot read and surfaced
        // downstream as a symbol-identity assert (completion details array).
        getModuleExportMap: () => {
            const proj = liveProject();
            return normalizeExportMapWireNames(proj.checker.getModuleExportMap());
        },
        // Batch auto-import module specifier resolution (collectAutoImports cold path).
        // moduleSymbols === undefined resolves the export map's whole module set
        // Go-side, so the map itself never crosses the wire just to feed ids back.
        getModuleSpecifiersBatch: (importingFileName: string, moduleSymbols: readonly any[] | undefined, preferences: any) => {
            const proj = liveProject();
            return proj.checker.getModuleSpecifiersBatch(
                toTsgoFileName(importingFileName),
                moduleSymbols,
                preferences && {
                    importModuleSpecifierPreference: preferences.importModuleSpecifierPreference,
                    importModuleSpecifierEnding: preferences.importModuleSpecifierEnding,
                    autoImportSpecifierExcludeRegexes: preferences.autoImportSpecifierExcludeRegexes,
                },
            );
        },
        // LS nav bridge (issue #12 batch 1): Go-computed, stock-services-shaped
        // quickinfo / references / definitionAndBoundSpan — one arena call instead
        // of dozens of inner checker RPCs. Services reroute here for tsgo-backed
        // programs; bridge errors propagate (no silent stock fallback).
        getQuickInfoAtPositionTsgo: (fileName: string, position: number, maximumHoverLength?: number, verbosityLevel?: number) => {
            const proj = syncedProjectForQuery(fileName);
            if (!proj?.checker) return undefined;
            const r = proj.request("quickinfo", {
                file: tsgoFileArg(fileName),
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
            const proj = syncedProjectForQuery(fileName);
            if (!proj?.checker) return undefined;
            const symbols = proj.request("references", {
                file: tsgoFileArg(fileName),
                position,
            });
            if (symbols == null) return undefined;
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
        getDefinitionAndBoundSpanTsgo: (fileName: string, position: number) => {
            const proj = syncedProjectForQuery(fileName);
            if (!proj?.checker) return undefined;
            const r = proj.request("definitionAndBoundSpan", {
                file: tsgoFileArg(fileName),
                position,
            });
            if (r == null) return undefined;
            return {
                definitions: r.definitions.map(lsNavDefinitionToStock),
                textSpan: { start: r.start, length: r.length },
            };
        },
        // builder.ts getBuildInfo root serialization hook (no per-file
        // SourceFile materialization / fileIncludeReasons bookkeeping needed).
        tnbIsRootFile: (path: any) => isRootFilePath(path),
        // Emit via tsgo: the Go emitter produces the output text, which we write
        // through the caller's writeFile (or the host's) so --noEmit, Volar output
        // redirection, and build-mode writeFile wrapping stay in the host's control.
        emit: (targetSourceFile?: any, writeFile?: any, _ct?: any, emitOnlyDtsFiles?: boolean, customTransformers?: any, forceDtsEmit?: boolean) => {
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
                return thinProgram.emitBuildInfo(writeFile, _ct);
            }
            // --emitDeclarationOnly is gated Go-side in handleEmit from the
            // wire options (stock program.emit parity) — the JS side only
            // maps the per-call emitOnlyDtsFiles builder state.
            // DocumentIdentifier wire format is plain path string or { uri }, not { fileName }.
            const file = targetSourceFile?.fileName ? tsgoFileArg(targetSourceFile.fileName) : undefined;
            // A forced declaration emit is forceDtsEmit; emitOnly is 0..2 (All/Js/Dts).
            const emitOnly = emitOnlyDtsFiles ? 2 : undefined;
            const res = liveProject().program?.emitToHost?.({ file, emitOnly, forceDtsEmit: !!forceDtsEmit });
            const outputs = res?.outputFiles ?? [];
            const write = typeof writeFile === "function" ? writeFile : host?.writeFile?.bind(host);
            // Match stock emitter.ts — see emitBuildInfo comment above.
            const emittedFiles: string[] | undefined = options.listEmittedFiles ? [] : undefined;
            for (const o of outputs) {
                // Go-computed output path — crosses the wire boundary before
                // reaching writeFile/emittedFiles consumers.
                const outFileName = wireFileNameToHost(o.fileName);
                // Like stock, a write names the one program file it was
                // emitted from (tsgo has no outFile bundle): the builder keys
                // declaration signatures on it, and @volar/typescript maps a
                // plugin file's source maps back to its source through it.
                const sourceFiles = [thinProgram.getSourceFileByPath(canonicalSourceFilePath(wireFileNameToHost(o.sourceFile)))];
                // Builder wrappers mutate data (data.skippedDtsWrite on the
                // dts-unchanged skip path in builder.ts), so a data object
                // must always ride along — stock emitter threads one too.
                if (write) write(outFileName, o.text, !!o.writeByteOrderMark, undefined, sourceFiles, {});
                emittedFiles?.push(outFileName);
            }
            return {
                emitSkipped: res?.emitSkipped ?? false,
                diagnostics: mapTsgoDiagnostics(res?.diagnostics, getDiagnosticSourceFile),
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
        emitBuildInfo: (writeFile?: any, _ct?: any) => {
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
                let builderBuildInfo: any;
                try {
                    builderBuildInfo = thinProgram.getBuildInfo();
                } catch { /* fall through to the Go path */ }
                if (builderBuildInfo?.version) {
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
            // build-mode buildinfo rules on non-incremental projects.
            const res = liveProject().program?.emitBuildInfo?.({ build: !!(options as any).tscBuild });
            const outputs = res?.outputFiles ?? [];
            for (const o of outputs) {
                const outFileName = wireFileNameToHost(o.fileName);
                let buildInfo: any;
                try { buildInfo = JSON.parse(o.text); } catch { /* write text regardless */ }
                if (write) write(outFileName, o.text, !!o.writeByteOrderMark, undefined, undefined, buildInfo !== undefined ? { buildInfo } : undefined);
                emittedFiles?.push(outFileName);
            }
            return {
                emitSkipped: res?.emitSkipped ?? true,
                diagnostics: mapTsgoDiagnostics(res?.diagnostics, getDiagnosticSourceFile),
                emittedFiles,
                sourceMaps: [],
            };
        },
        isSourceFileFromExternalLibrary: (sf: any) => goProgram().isSourceFileFromExternalLibrary(sf),
        isSourceFileDefaultLibrary: (sf: any) => goProgram().isSourceFileDefaultLibrary(sf),
        // getBuildInfo is stock-overridden by createBuilderProgram (the JS
        // builder installs its state-based generator on the program object);
        // the buildinfo actually written comes from emitBuildInfo above, so
        // this default is only reachable outside builder flows. That IS stock
        // parity: Program.getBuildInfo is optional and absent on a base
        // program — createBuilderProgram installs it (builder.ts), and the
        // emitBuildInfo JS-builder bypass above consumes the installed one.
        getBuildInfo: () => undefined,
        // Stock semantics: resolve the triple-slash path relative to the
        // referencing file, then the program's file lookup. Live path:
        // goToDefinition on /// <reference path> and importTracker's
        // per-reference membership probe. The membership gate in getSourceFile
        // is the filesByName miss answer.
        getSourceFileFromReference: (referencingFile: any, ref: any) =>
            thinProgram.getSourceFile(ts.resolveTripleslashReference(ref.fileName, referencingFile?.fileName ?? "")),
        // Go-computed include reasons (batch RPC, epoch-memoized): tsc
        // --explainFiles, FAR on non-module files, module-specifier reuse all
        // read this map. Referencing files get full SourceFiles from
        // getSourceFileByPath once fetched (isIncludeReasonReferencingFile).
        getFileIncludeReasons: () => getFileIncludeReasonsState().map,
        // Vestigial: the cache backing JS-side module resolution. Resolution
        // happens in Go; the only JS consumers (AutoImportProvider root
        // discovery, module-specifier host) pass it to stock resolvers as an
        // optional memo — undefined just recomputes. A JS cache here would be
        // a second, diverging source of resolution truth.
        getModuleResolutionCache: () => undefined,
        // Vestigial: thin file sets carry no project-reference redirects (the
        // LS never redirects — stock Project.getRedirectFromSourceFile answers
        // undefined too — and no thin SourceFile has redirectInfo), so the
        // empty map is the truthful answer, not a degrading default.
        redirectTargetsMap: new Map(),
        // Stock: maybeBind(host, host.getGlobalTypingsCacheLocation) — plain
        // host passthrough.
        getGlobalTypingsCacheLocation: () => host?.getGlobalTypingsCacheLocation?.(),
        // ── Module format / resolution (delegated to tsgo program RPC) ──
        getCompilerOptionsForFile: (file: any) => optionsForFile(file),
        getImpliedNodeFormatForEmit: (file: any) => {
            const id = programFileId(file);
            if (!id) return undefined;
            try { return goProgram()?.getImpliedNodeFormatForEmit?.(id); } catch { return undefined; }
        },
        getDefaultResolutionModeForFile: (file: any) => {
            const id = programFileId(file);
            if (!id) return undefined;
            try { return goProgram()?.getDefaultResolutionModeForFile?.(id); } catch { return undefined; }
        },
        getModeForUsageLocation: (file: any, usage: any) => {
            const id = programFileId(file);
            const pos = usagePosition(usage);
            if (!id || typeof pos !== "number") return undefined;
            try { return goProgram()?.getModeForUsageLocationAtPosition?.(id, pos); } catch { return undefined; }
        },
        getModeForResolutionAtIndex: (file: any, index: number) => {
            if (!file) return undefined;
            ensureFileModuleMeta(file);
            return getModeForResolutionAtIndex(file, index, optionsForFile(file));
        },
        getEmitModuleFormatOfFile: (file: any) => {
            const id = programFileId(file);
            if (!id) return ts.getEmitModuleKind(options);
            try { return goProgram()?.getEmitModuleFormatOfFile?.(id) ?? ts.getEmitModuleKind(options); } catch { return ts.getEmitModuleKind(options); }
        },
        shouldTransformImportCall: (file: any) => shouldTransformImportCallForFile(file),
        getEmitSyntaxForUsageLocation: (file: any, usage: any) => {
            const id = programFileId(file);
            const pos = usagePosition(usage);
            if (!id || typeof pos !== "number") return undefined;
            try { return goProgram()?.getEmitSyntaxForUsageLocation?.(id, pos); } catch { return undefined; }
        },
        // ── ModuleSpecifierResolutionHost / project metadata ──
        useCaseSensitiveFileNames: () => host?.useCaseSensitiveFileNames?.() ?? false,
        fileExists: (fileName: string) => !!(host?.fileExists?.(fileName) ?? host?.fileExists?.(toHostFileName(fileName))),
        // Stock: the updateHostForUseSourceOfProjectReferenceRedirect wrapper
        // falls back to plain host passthrough when the program does not use
        // source-of-project-reference redirects — the thin program never does,
        // so host passthrough is stock's behavior verbatim.
        directoryExists: (path: string) => !!host?.directoryExists?.(path),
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
        getProjectReferences: () => options.projectReferences,
        // Vestigial: project references are resolved by the tsgo session /
        // build orchestrator; the JS program never holds stock
        // ResolvedProjectReference objects. The one JS consumer that needed
        // them (AutoImportProviderProject) synthesizes its own from
        // hostProject.getParsedCommandLine, and Go's include-reason model has
        // no redirect kinds, so --explainFiles never reaches the
        // getResolvedProjectReferences branch of fileIncludeReasonToDiagnostics.
        getResolvedProjectReferences: () => undefined,
        // Vestigial: thin file sets carry no redirects (see redirectTargetsMap
        // above) — undefined/false are the truthful answers, and the LS
        // redirect probes (documentHighlights, sourcemaps) behave as stock
        // does for redirect-free programs.
        getRedirectFromSourceFile: () => undefined,
        getRedirectFromOutput: () => undefined,
        isSourceOfProjectReferenceRedirect: () => false,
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
        // Vestigial: only consulted by the stock checker's module-not-found
        // message elaboration (createModuleNotFoundChain); TNB diagnostics are
        // Go-produced, so no TNB path reads the packages map.
        typesPackageExists: () => false,
        packageBundlesTypes: () => false,
        // Stock delegates the counters to the checker; so does the thin
        // program — the tsgo checker adapter owns the (currently zero) values.
        // tsc --diagnostics reads them off the program.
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
        // Vestigial: the JS-side preprocessing diagnostic container is empty by
        // construction — Go surfaces resolution/processing diagnostics through
        // its own diagnostics RPCs (getProgramDiagnostics). No fork consumer.
        getFileProcessingDiagnostics: () => undefined,
        // Reads the lazily materialized resolution map (getProgramResolutions) —
        // the same data stock's resolvedModules cache answers.
        getResolvedModule: (file: any, moduleName: string, mode: any) =>
            getProgramResolutions().modules.get(file?.path)?.get(moduleName, mode),
        // No resolution cache on the thin program; resolve through the checker
        // (tsgo RPC) so services' getReferenceAtPosition can produce stock's
        // file-start definition for module specifiers.
        getResolvedModuleFromModuleSpecifier: (moduleSpecifier: any, _sourceFile?: any) => {
            try {
                const sym = checker.resolveExternalModuleName?.(moduleSpecifier);
                const decl = sym?.declarations?.[0];
                const sf = decl && (decl.kind === ts.SyntaxKind.SourceFile ? decl : decl.getSourceFile?.());
                const fileName = sf?.fileName;
                if (typeof fileName !== "string" || !fileName) return undefined;
                return {
                    resolvedModule: {
                        resolvedFileName: fileName,
                        extension: extensionFromPathOrTs(fileName),
                        isExternalLibraryImport: fileName.includes("/node_modules/"),
                    },
                    failedLookupLocations: [],
                };
            } catch { return undefined; }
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
        // Vestigial: no JS-side ResolvedProjectReference objects exist (see
        // getResolvedProjectReferences), so there is nothing to iterate.
        forEachResolvedProjectReference: () => undefined,
        getResolvedProjectReferenceByPath: () => undefined,
        // Stock container (config/file-processing diagnostics + common source
        // directory + builder reuseStateFromOldProgram). tsgo owns semantic
        // diagnostics, but builder consumers need a working container for
        // reuseStateFromOldProgram — give them the stock one per program
        // instance instead of throwing.
        getProgramDiagnosticsContainer: () => (diagnosticsContainer ??= ts.createProgramDiagnostics(() => undefined)),
        // Vestigial: only feeds typesPackageExists/packageBundlesTypes (see
        // above) — no TNB path reads the packages map.
        getCurrentPackagesMap: () => undefined,
        structureIsReused,
        // Vestigial: stock populates this during JS module resolution and reads
        // it back only from stock's structure-reuse path — neither runs for a
        // tsgo-backed program.
        sourceFileToPackageName: new Map(),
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
        // Go-aggregated tristate (tiny RPC, epoch-memoized): whether depth-0
        // non-declaration files use node:-prefixed core-module specifiers —
        // the auto-import specifier-style fallback (shouldUseUriStyleNodeCoreModules).
        get usesUriStyleNodeCoreModules() {
            return getUsesUriStyleNodeCoreModules();
        },
        writeFile: host?.writeFile?.bind(host) ?? (() => {}),
        // BuilderProgram support
        structureIsChanged: () => false,
        getFilesWithInvalidatedResolutions: () => new Set(),
        forEachResolvedModule: (callback: any, file?: any) => {
            // Stock contract (program.ts forEachResolution): with a file
            // argument, iterate only THAT file's resolved modules. tsserver's
            // auto-import scan (extractUnresolvedImportsFromSourceFile) calls
            // this once per program file, so a whole-program sweep here is
            // O(files²) with the pnpm path mapping in the inner loop (~2.6s on
            // hoppscotch-common's 2722 files, measured 2026-07-31).
            if (file) {
                getProgramResolutions().modules.get(file.path)?.forEach(
                    (resolution: any, moduleName: string, mode: any) => callback(resolution, moduleName, mode, file.path),
                );
                return;
            }
            // No file argument: the whole-program form only feeds
            // Project.getSymlinkCache (setSymlinksFromResolutions reads just
            // resolution.resolvedModule; the module-name argument is unused
            // there). Seed it with the pnpm symlink pairs stock resolution
            // would have produced (see pnpmOriginalPathFor above) — one sweep
            // per program, not per caller.
            for (const fileName of getSourceFileNames()) {
                const originalPath = pnpmOriginalPathFor(fileName);
                if (originalPath === undefined) continue;
                callback({
                    resolvedModule: {
                        resolvedFileName: fileName,
                        originalPath,
                        extension: extensionFromPathOrTs(fileName),
                    },
                }, /*moduleName*/ "");
            }
        },
        // Stock forEachResolution over the lazily materialized type-reference
        // map (Project.getSymlinkCache seeds from these).
        forEachResolvedTypeReferenceDirective: (callback: any, file?: any) => {
            const typeRefs = getProgramResolutions().typeRefs;
            if (file) {
                typeRefs.get(file.path)?.forEach((resolution: any, name: string, mode: any) => callback(resolution, name, mode, file.path));
            }
            else {
                typeRefs.forEach((resolutions, filePath) => resolutions.forEach((resolution: any, name: string, mode: any) => callback(resolution, name, mode, filePath)));
            }
        },
        // Mode-aware cache of the automatic (@types / types-list) directive
        // resolutions, from the Go resolution batch.
        getAutomaticTypeDirectiveResolutions: () => getProgramResolutions().automaticTypeDirectiveResolutions,
    };

    registerProgramContext(thinProgram, programCtx);
    programCtx.thinProgram = thinProgram;
    _hostProgramRef = thinProgram;

    const proxy = new Proxy(thinProgram, {
        get(target: any, prop: string | symbol, receiver: any) {
            if (prop in target) return Reflect.get(target, prop, receiver);
            if (typeof prop !== "string") return undefined;
            return (..._args: any[]) => {
                traceThrow("Program", prop);
                throw new Error(`tsgoChecker: Program.${prop} is not implemented on the tsgo-backed program`);
            };
        },
        has: (target: any, p) => p in target,
        ownKeys: () => Object.keys(thinProgram),
        getOwnPropertyDescriptor: (target: any, p) => Object.getOwnPropertyDescriptor(target, p),
    });
    // Stock BuilderProgram.getProgram/getProgramOrUndefined return the current
    // program (undefined after release); the tsgo-backed proxy IS that program
    // and has no release semantics.
    thinProgram.getProgram = () => proxy;
    thinProgram.getProgramOrUndefined = () => proxy;
    return proxy;
}

/**
 * Stock binder attaches .symbol on nameless signature decls (Constructor →
 * InternalSymbolName.Constructor, CallSignature → __call, etc.). RemoteNode
 * AST omits binder symbols, and getSymbolAtLocation(decl) does not recover
 * them (stock also requires getSymbolOfDeclaration / the binder slot).
 * Recover via the containing class/interface members table, then fall back
 * to a constructor/signature shim whose `.parent` is the container so
 * createDefinitionFromSignatureDeclaration / symbolMatchesSignature match
 * stock (class + constructor defs for `new GenericClass`).
 */
function memberSymbolDisplayName(m: any): string {
    return unescapeTsgoSymbolName(String(m?.escapedName ?? m?.name ?? ""));
}

function collectContainerMemberSymbols(parentSym: any): any[] {
    const out: any[] = [];
    const seen = new Set<any>();
    const push = (m: any) => {
        if (!m || seen.has(m)) return;
        seen.add(m);
        out.push(m);
    };
    try {
        if (typeof parentSym.getMembers === "function") {
            for (const m of parentSym.getMembers().values()) push(m);
        }
    } catch { /* best-effort */ }
    // Host SymbolObject (post refineNavSymbol) exposes `.members` as a Map /
    // SymbolTable, not getMembers(). Falling back to only getMembers() missed
    // `__constructor` and forced the class-symbol fallback (crash-safe but
    // dropped the class-name definition for `new GenericClass`).
    try {
        const table = parentSym.members;
        if (table && typeof table.values === "function") {
            for (const m of table.values()) push(m);
        }
        else if (table && typeof table === "object") {
            for (const key of Object.keys(table)) push(table[key]);
        }
    } catch { /* best-effort */ }
    try {
        if (typeof parentSym.getExports === "function") {
            for (const m of parentSym.getExports().values()) push(m);
        }
    } catch { /* best-effort */ }
    try {
        const table = parentSym.exports;
        if (table && typeof table.values === "function") {
            for (const m of table.values()) push(m);
        }
        else if (table && typeof table === "object") {
            for (const key of Object.keys(table)) push(table[key]);
        }
    } catch { /* best-effort */ }
    return out;
}

function ensureMemberSymbolParent(member: any, parentSym: any): any {
    if (!member || !parentSym) return member;
    try {
        const existing = symbolParentOf(member);
        if (existing === parentSym) return member;
        // Force parent to the container we resolved. A pre-existing parent with
        // a different object identity breaks symbolMatchesSignature's
        // `s === decl.symbol.parent` check against getRootSymbols(class).
        Object.defineProperty(member, "parent", { value: parentSym, configurable: true });
    } catch { /* best-effort */ }
    return member;
}

/**
 * goToDefinition for `new Foo` matches symbolMatchesSignature then filters
 * definitions with `isClassDeclaration` / `isClassExpression`. Bridge class
 * symbols often expose declaration handles whose `.kind` is still a raw tsgo
 * value (or omit the ClassDeclaration entirely), so the filter drops the
 * class-name span and only the constructor sigInfo remains. Re-anchor the
 * container symbol onto the live ClassDeclaration/ClassExpression node
 * (already kind-remapped via RemoteNode) so the stock filter keeps it.
 */
function ensureContainerDeclarationOnSymbol(parentSym: any, parent: any): void {
    if (!parentSym || !parent) return;
    // Declaration handles may still carry raw tsgo kinds; remap before the
    // fork-kind classLike test so we don't bail on a real ClassDeclaration.
    if (typeof parent.kind === "number") {
        const remappedParentKind = remapKind(parent.kind);
        if (remappedParentKind !== parent.kind) {
            try {
                Object.defineProperty(parent, "kind", {
                    configurable: true,
                    enumerable: true,
                    writable: true,
                    value: remappedParentKind,
                });
            }
            catch {
                try { parent.kind = remappedParentKind; } catch { /* read-only kind */ }
            }
        }
    }
    const classLike =
        parent.kind === SyntaxKind.ClassDeclaration
        || parent.kind === SyntaxKind.ClassExpression
        || parent.kind === SyntaxKind.InterfaceDeclaration;
    if (!classLike) return;
    try {
        // Remap raw tsgo kinds on any existing declaration handles so
        // isClassDeclaration / isClassExpression type-guards fire.
        const declsRaw: any[] = Array.isArray(parentSym.declarations) ? [...parentSym.declarations] : [];
        for (const d of declsRaw) {
            if (!d || typeof d.kind !== "number") continue;
            const remapped = remapKind(d.kind);
            if (remapped === d.kind) continue;
            try {
                Object.defineProperty(d, "kind", {
                    configurable: true,
                    enumerable: true,
                    writable: true,
                    value: remapped,
                });
            }
            catch {
                try { d.kind = remapped; } catch { /* read-only kind */ }
            }
        }
        const decls = declsRaw;
        const already = decls.some((d: any) =>
            d === parent
            || (d
                && d.kind === parent.kind
                && typeof d.pos === "number"
                && d.pos === parent.pos
                && d.end === parent.end),
        );
        if (!already) decls.unshift(parent);
        // Prefer the remapped live node even when a stale handle was present.
        const preferred = decls.filter((d: any) => d && d.kind === parent.kind);
        const rest = decls.filter((d: any) => !d || d.kind !== parent.kind);
        const next = preferred.length ? [...preferred, ...rest] : decls;
        const hasForkClassKind = next.some((d: any) =>
            d
            && (d.kind === SyntaxKind.ClassDeclaration
                || d.kind === SyntaxKind.ClassExpression
                || d.kind === SyntaxKind.InterfaceDeclaration),
        );
        if (!hasForkClassKind) next.unshift(parent);
        try {
            parentSym.declarations = next;
        }
        catch {
            Object.defineProperty(parentSym, "declarations", {
                configurable: true,
                enumerable: true,
                get: () => next,
            });
        }
        if (!parentSym.valueDeclaration) {
            try { parentSym.valueDeclaration = parent; }
            catch {
                try {
                    Object.defineProperty(parentSym, "valueDeclaration", {
                        configurable: true,
                        enumerable: true,
                        get: () => parent,
                    });
                } catch { /* read-only */ }
            }
        }
    } catch { /* best-effort */ }
}

/** Ensure Class/Interface symbols keep a fork-kind class-like declaration. */
function ensureClassLikeSymbolDeclarations(sym: any): any {
    if (!sym) return sym;
    const flags = sym.flags ?? 0;
    if (!(flags & (SymbolFlags.Class | SymbolFlags.Interface))) return sym;
    try {
        const decl = sym.valueDeclaration ?? sym.declarations?.[0];
        if (decl) ensureContainerDeclarationOnSymbol(sym, decl);
        // Stock reads a class's constructor through symbol.members
        // (find-all-references at the `constructor` keyword); a wire class
        // symbol has none, and its remapped host declaration's binder
        // symbol holds them.
        if (flags & SymbolFlags.Class && sym.members === undefined && decl?.symbol?.members) defineValueGetter(sym, "members", decl.symbol.members);
    } catch { /* best-effort */ }
    return sym;
}

function namelessSignatureSymbolShim(n: any, parentSym: any, flags: number, name: string): any {
    // Minimal Symbol-shaped object so getCombinedLocalAndExportSymbolFlags and
    // symbolMatchesSignature (s === decl.symbol.parent) behave like stock.
    return {
        flags,
        name,
        escapedName: name,
        parent: parentSym,
        valueDeclaration: n,
        declarations: [n],
        exportSymbol: undefined,
        getFlags() { return this.flags; },
        getName() { return this.name; },
        getEscapedName() { return this.escapedName; },
        getDeclarations() { return this.declarations; },
    };
}

/**
 * Climb paren / as / satisfies / non-null wrappers to the binding parent.
 * Vue `generic` SFCs emit `const __VLS_export = (<T,>(…) => …);` so the
 * signature declaration's immediate parent is ParenthesizedExpression.
 */
function peelExpressionWrappersForBindingParent(node: any): any {
    let cur = node?.parent;
    while (
        cur
        && (
            cur.kind === SyntaxKind.ParenthesizedExpression
            || cur.kind === SyntaxKind.AsExpression
            || cur.kind === SyntaxKind.SatisfiesExpression
            || cur.kind === SyntaxKind.NonNullExpression
            || cur.kind === SyntaxKind.TypeAssertionExpression
        )
    ) {
        cur = cur.parent;
    }
    return cur;
}

function resolveNamelessDeclarationSymbol(n: any, project: any): any {
    if (!n || !project?.checker) return undefined;
    const parent = peelExpressionWrappersForBindingParent(n) ?? n.parent;
    if (!parent) return undefined;
    let parentSym = parent.symbol;
    if (!parentSym && parent.name) {
        try { parentSym = project.checker.getSymbolAtLocation(parent.name); } catch { /* best-effort */ }
    }
    if (!parentSym && !parent.name) {
        // Anonymous container (TypeLiteral in a .d.ts — e.g. Vue component
        // construct signatures inside `defineComponent`'s return type). Stock
        // binder gives decl.symbol.parent = the type-literal symbol ("__type");
        // recover it through the container's type.
        try { parentSym = project.checker.getTypeAtLocation(parent)?.symbol; } catch { /* best-effort */ }
    }
    if (parentSym) {
        // Keep class-name definitions when symbolMatchesSignature takes the
        // constructor branch (strict isClassDeclaration filter).
        ensureContainerDeclarationOnSymbol(parentSym, parent);
    }

    const isAnonFunction =
        n.kind === SyntaxKind.ArrowFunction || n.kind === SyntaxKind.FunctionExpression;
    const wantFlags =
        n.kind === SyntaxKind.Constructor ? SymbolFlags.Constructor :
        n.kind === SyntaxKind.ConstructSignature || n.kind === SyntaxKind.ConstructorType ? SymbolFlags.Signature :
        n.kind === SyntaxKind.CallSignature || n.kind === SyntaxKind.FunctionType ? SymbolFlags.Signature :
        n.kind === SyntaxKind.IndexSignature ? SymbolFlags.Signature :
        isAnonFunction ? SymbolFlags.Function :
        0;
    const wantNames = new Set<string>([
        "__constructor", "constructor",
        "__call", "call",
        "__new", "new",
        "__index", "index",
        "__function",
    ]);
    const members = collectContainerMemberSymbols(parentSym);
    if (members.length) {
        for (const m of members) {
            const nm = memberSymbolDisplayName(m);
            if (wantNames.has(nm)) return ensureMemberSymbolParent(m, parentSym);
        }
        if (wantFlags) {
            for (const m of members) {
                if (m?.flags & wantFlags) return ensureMemberSymbolParent(m, parentSym);
            }
        }
    }
    // No members table entry (rare): synthesize a constructor/signature symbol
    // with `.parent = class` so symbolMatchesSignature still pulls the class
    // declaration into getDefinitionAtPosition's result list.
    // Anonymous ArrowFunction / FunctionExpression (Vue generic functional
    // components): stock binder uses InternalSymbolName.Function ("__function").
    if (wantFlags) {
        const shimName =
            n.kind === SyntaxKind.Constructor ? "__constructor" :
            n.kind === SyntaxKind.CallSignature || n.kind === SyntaxKind.FunctionType ? "__call" :
            n.kind === SyntaxKind.ConstructSignature || n.kind === SyntaxKind.ConstructorType ? "__new" :
            isAnonFunction ? "__function" :
            "__index";
        return namelessSignatureSymbolShim(n, parentSym, wantFlags, shimName);
    }
    return parentSym;
}

/** JS-side backing store for NodeHandle lazy cache slots (jsDoc, symbol,
 * type, …). Stock NodeObject is a plain mutable object; these slots are
 * written during lazy computation (e.g. services/jsDoc does
 * `node.jsDoc ??= []`). The handle's structural getters are getter-only, so a
 * plain assignment throws ("only a getter") — instead the setter caches here
 * and the getter shadows the Go-side fall-through with the cached value.
 * Module scope is load-bearing: the getters land once on the process-global
 * NodeHandle.prototype and must outlive any single program generation. */
const nodeHandleLazySlots = new WeakMap<object, Record<string, unknown>>();

function installNodeHandleHooks(s: any): void {
    installRemoteNodeTraversalHooks();
    const proc = tnbBridgeProcessState();
    if (proc.nodeHandlePatched) return;
    // Patch kind remapping using a sample RemoteSourceFile from the project.
    // Done here (not at module load) because we need a tsgo instance to walk
    // the prototype chain — the classes aren't exported by the sync API.
    const NodeHandle = s.NodeHandle;
    if (!NodeHandle?.prototype) return;
    // Stash the class (not exported by the sync API) so convertTypeWireShape
    // can materialize declaration handles carried on type records.
    proc.NodeHandleCtor ??= NodeHandle;
    const proto = NodeHandle.prototype;
    // Resolve the handle to its full tsgo RemoteNode once, caching on the
    // instance so repeat reads skip the resolve() walk.
    const resolveSelf = (self: any): any => {
        if (self._resolvedNode === undefined || self._resolvedNode === null) {
            // Prefer the handle's own producing project (NodeHandle.canonicalProject,
            // v7.0.2+): with multiple configured projects open, the global
            // _currentProjectRef may point at a sibling project that doesn't
            // contain this handle's file — resolve() would miss and services
            // then crash on undefined structural fields (e.g.
            // ExportAssignment.expression → isIdentifier(undefined)).
            let resolved: any = null;
            try { resolved = self.resolve() ?? null; } catch { /* handle without canonicalProject */ }
            if (resolved === null) {
                const project = _currentProjectRef.project;
                if (project) {
                    try { resolved = self.resolve(project) ?? null; } catch { /* best-effort */ }
                }
            }
            // Do not memoize failure: a transient miss (project unset during an
            // early call, or a snapshot rotation) must not poison the handle for
            // the rest of the session.
            if (resolved === null) {
                return self._resolvedNode = null;
            }
            self._resolvedNode = resolved;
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
            // and no project; the current project can be unset or a sibling
            // without the file.
            const owner = this.fileOwner;
            if (owner) return owner.record.file ?? this.fetchOwnerFile(owner);
            // Prefer the handle's producing project (v7.0.2 canonicalProject):
            // the global _currentProjectRef may point at a sibling project that
            // doesn't contain this handle's file.
            try {
                const own = this.canonicalProject?.program?.getSourceFile(this.path);
                if (own) return own;
            } catch { /* best-effort */ }
            const project = _currentProjectRef.project;
            if (!project) return undefined;
            return project.program.getSourceFile(this.path);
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
    // RemoteNode AST encoding omits binder symbols. Signature.declaration /
    // named declarations still need .symbol for createDefinitionFromSignatureDeclaration.
    // Fall back to checker.getSymbolAtLocation(node.name) when the resolved
    // node has no own symbol (FunctionDeclaration / MethodDeclaration / etc.).
    // Constructors / call·construct·index signatures have no .name — stock
    // binder still attaches decl.symbol (__constructor / __call / …). Without
    // that, createDefinitionFromSignatureDeclaration passes undefined into
    // getCombinedLocalAndExportSymbolFlags and crashes on .exportSymbol.
    {
        const desc = Object.getOwnPropertyDescriptor(proto, "symbol");
        if (desc?.get) {
            const prevGet = desc.get;
            Object.defineProperty(proto, "symbol", {
                configurable: true,
                get() {
                    const own = prevGet.call(this);
                    if (own) return own;
                    const n = resolveSelf(this);
                    const project = _currentProjectRef.project;
                    if (!n || !project?.checker) {
                        return undefined;
                    }
                    try {
                        const nameNode = n.name;
                        if (nameNode) {
                            const sym = project.checker.getSymbolAtLocation(nameNode);
                            // Class/interface containers: keep a kind-remapped
                            // declaration on the symbol so goToDefinition's
                            // isClassDeclaration filter keeps the class-name span.
                            if (sym) {
                                ensureContainerDeclarationOnSymbol(sym, n);
                                return sym;
                            }
                            // Named binding miss (e.g. generated __VLS_export behind
                            // wrappers): still recover nameless function shims.
                        }
                        const shim = resolveNamelessDeclarationSymbol(n, project);
                        return shim;
                    } catch {
                        // Best-effort: a failed symbol resolution must not crash the getter.
                    }
                    return undefined;
                },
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
        "symbol",             // Declaration.symbol (types.ts:1758)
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
    if (!_kindRemap) _kindRemap = buildKindRemap();
    s.setNodeHandleKindRemap(remapKind);
    proc.nodeHandlePatched = true;
}

/* @internal */
export function createTsgoChecker(program: any): any {
    const programCtx = getProgramContext(program);
    const hostForOverlaySyncLocal = (): any =>
        programCtx?.lsHost ?? programCtx?.overlayHostCtx?.host ?? hostForOverlaySync();

    const options = program.getCompilerOptions();
    let configFilePath = options.configFilePath as string | undefined;
    if (!configFilePath) {
        throw new Error("tsgoChecker: program has no configFilePath — tsgo NAPI backend requires a tsconfig path");
    }
    configFilePath = resolveTsconfigPath(configFilePath);
    options.configFilePath = configFilePath;

    let bridgeAddon = _bridgeAddon;
    let sync = _sync;
    let bridgeFns = _bridgeFns;
    // Set by ensureProject(), which every entry into this checker runs first.
    let project!: TsgoSync.Project;

    function ensureProject(): TsgoSync.Project {
        if (project) {
            // Re-point the module-global active-project ref at THIS checker's
            // project. With several configured projects in one tsserver
            // session, the sibling project's creation leaves the ref pointing
            // at itself; non-adapter consumers (NodeHandle/Type proto hooks,
            // thin-program helpers) then resolve against the wrong project and
            // silently miss (e.g. references returning [] for a file whose
            // sibling project is merely open).
            if (_currentProjectRef.project !== project) {
                _currentProjectRef.project = project;
            }
            return project;
        }

        // Return cached project for this tsconfig if already created. The cache
        // is process-global, so the project may have been created by the other
        // bundle's copy of this module — hydrate this bundle's locals first.
        const cached = _projectCache.get(configFilePath!);
        if (cached) {
            ensureBridgeSession();
            project = cached;
            bridgeAddon = _bridgeAddon; sync = _sync; bridgeFns = _bridgeFns;
            _currentProjectRef.project = project;
            patchSymbolProto(sync);
            patchSignatureProto(sync);
            patchSignatureFlagsRemap(sync, project);
            patchRegistryWireShapes(project);
            installNodeHandleHooks(sync);
            installTsgoBackedSourceFileLoader(() => project);
            return project;
        }

        if (process.env.TSGO_PROFILE === "1") _tsgoLoadStart = Date.now();
        ensureBridgeSession();
        bridgeAddon = _bridgeAddon; sync = _sync; bridgeFns = _bridgeFns;

        // Collect host file content to feed as tsgo overlays — makes the fork
        // host the single source of truth (avoids tsgo double disk read, and
        // enables Volar virtual TS content injection for .vue/.mdx). Only user
        // files are overlaid; lib/node_modules files are read from disk by tsgo
        // (unchanged content, avoids serializing megabytes of lib.d.ts).
        // _pendingOverlays is pre-collected from the host by createTsgoProgram
        // (only files missing on disk — typically Volar virtual documents).
        const openFilesWithContent: any[] = [];
        if (programCtx?.pendingOverlays) {
            openFilesWithContent.push(...programCtx.pendingOverlays);
            programCtx.pendingOverlays = undefined;
        }

        if (programCtx?.pendingExtraFileExtensions) _lastExtraFileExtensions = programCtx.pendingExtraFileExtensions;
        if (programCtx) programCtx.pendingExtraFileExtensions = undefined;

        // Host-computed root set the tsconfig expansion may miss (LS
        // getScriptFileNames shims, glint readDirectory extras) — Go adds them
        // as program roots (deduped by containment); persists per config while
        // the project stays open (see _lastAdditionalFilesByConfig).
        if (programCtx?.pendingAdditionalFiles) {
            _lastAdditionalFilesByConfig.set(configFilePath!, programCtx.pendingAdditionalFiles);
            programCtx.pendingAdditionalFiles = undefined;
        }

        // #49: files the host told us were rewritten on disk (or where a
        // host read diverged from disk at materialization), or deleted. They
        // are NOT pushed as overlays — host text == disk text — instead Go
        // re-reads or forgets them via fileChanges (its disk-file cache entry
        // is marked needsReload). One-shot per collect; not persisted per
        // config.
        const externalChanges = programCtx?.pendingExternalChanges;
        const overlayCloses = programCtx?.pendingOverlayCloses;
        if (programCtx) programCtx.pendingExternalChanges = programCtx.pendingOverlayCloses = undefined;

        const syncHost = hostForOverlaySyncLocal();
        const openFiles = syncHost ? collectTsgoOpenFileNames(syncHost) : [];
        // Release tabs the client closed since the last updateSnapshot: the
        // session's OpenFiles handling only adds refs, so without closeFiles
        // a closed tab keeps its overlay content and its program-root slot
        // (updateAPIRootFiles) indefinitely. The tracker is session-wide (the
        // bridge session is per process), so any project's refresh releases
        // the close for every project in one snapshot.
        let closedTabs: string[] | undefined;
        const tabRegistry = (syncHost as any)?.projectService;
        if (tabRegistry?.openFiles?.forEach) {
            const openTabs = new Set<string>();
            tabRegistry.openFiles.forEach((_root: string, p: string) => {
                const info = tabRegistry.getScriptInfoForPath(p);
                if (info?.isScriptOpen?.() && info.fileName) openTabs.add(resolveHostFileName(info.fileName, syncHost));
            });
            const closed = [..._sessionSentOpenTabs].filter(f => !openTabs.has(f));
            if (closed.length) closedTabs = closed;
            _sessionSentOpenTabs.clear();
            for (const f of openTabs) _sessionSentOpenTabs.add(f);
            // Go drops these overlays with the close — the synced-content memo
            // must forget them too, or the mirror==host skip stops re-pushing a
            // file the bridge no longer has (cross-project "not a module").
            for (const f of closed) forgetSyncedOverlay(f);
        }
        // Build mode: close the previous solution-build project in the same
        // updateSnapshot call that opens this one (see beginBuildProject).
        const buildClose = (options as any).tscBuild
            ? beginBuildProject(configFilePath!)
            : { closeParams: undefined, staleSnapshots: undefined };
        // Build mode: ask tsgo to start the whole-program semantic pass in the
        // background as soon as the project opens — it overlaps with the JS
        // builder's work between this call and getGlobalDiagnostics, which
        // then joins the in-flight pass (Go-side singleflight). Never set for
        // interactive hosts: a full check per keystroke would be pure waste.
        const prefetchDiagnostics = !!(options as any).tscBuild;
        const steady = steadySyncParams(configFilePath!, options, !!programCtx?.overlayHostCtx.useSourceOfProjectReferenceRedirect, openFiles);
        const closeFiles = [...closedTabs ?? [], ...overlayCloses ?? [], ...buildClose.closeParams?.closeFiles ?? []];
        const synced = syncSnapshot(configFilePath!, steady, {
            openFilesWithContent,
            ...(externalChanges ? { fileChanges: externalChanges } : {}),
            ...buildClose.closeParams,
            ...(closeFiles.length ? { closeFiles } : {}),
            prefetchDiagnostics,
        });
        if (programCtx) programCtx.pendingReferencedProjects = undefined;
        project = synced.project;
        releaseStaleBuildSnapshots(buildClose.staleSnapshots);
        // Program files outside the overlay collect (imports, not roots) are
        // first known here, from Go's listing — tsgo already read them from
        // disk. The ones whose host text can differ take the collect's
        // overlay-vs-disk rule in a follow-up updateSnapshot, mirroring stock,
        // where program construction pulls every file through
        // host.getSourceFile: extra-extension files not yet overlaid (Volar
        // virtual TS for a cross-project ../other/foo.vue) and, for a direct
        // createProgram, files whose disk stamp moved (the drain's re-compare,
        // so host text over a rewritten file wins) or that hold a synced
        // overlay (so a host back at disk releases it, and a host that no
        // longer serves the file — deleted — closes it). A language service's
        // own sync owns its overlays — and its getSourceFile would re-enter
        // the program under construction.
        {
            const lateOverlays: any[] = [];
            const lateCloses: string[] = [];
            // names are host-form already (decode-boundary normalized in
            // tsgoSourceFileNames) — no per-entry re-normalization here.
            const programNames = tsgoSourceFileNames(configFilePath!, project).names;
            const stampPass = programCtx?.diskStampPass;
            const lateDiskChanged = stampPass ? restampDiskFiles(programNames, stampPass) : [];
            const lateStampMoved = new Set(lateDiskChanged);
            const collected = programCtx?.overlayCollected;
            for (const hostFileName of programNames) {
                if (!isOverlayCandidatePath(hostFileName)) continue;
                const synced = _syncedOverlayContentByFile.has(hostFileName);
                const redecide = !!stampPass && !collected?.has(hostFileName) && (synced || lateStampMoved.has(hostFileName));
                if (!redecide && (synced || !isExtraExtensionFileName(hostFileName))) continue;
                const content = getHostScriptContent(syncHost ?? programCtx?.overlayHostCtx?.host, hostFileName, options);
                if (content && !content.fromHost) continue;
                const { entry, close } = planOverlayPush(hostFileName, content);
                if (entry) lateOverlays.push(entry);
                if (close) lateCloses.push(hostFileName);
            }
            const lateOverlaid = new Set(lateOverlays.map(f => f.fileName));
            const lateChanges = diskFileChanges(lateDiskChanged.filter(f => !lateOverlaid.has(f)));
            // Go already read these for this snapshot, past the drain — the
            // drain's stable-SF eviction is repeated here.
            for (const f of lateDiskChanged) if (isStableHostSfPath(f)) _hostSfStableGlobal.delete(f);
            if (lateOverlays.length > 0 || lateChanges || lateCloses.length > 0) {
                // This push supersedes the snapshot that carried the
                // build-mode prefetch, and Go cancels a superseded
                // snapshot's in-flight pass — re-request it here so the
                // whole-program check restarts on the virtual-content
                // state and overlaps the remaining builder work instead
                // of running synchronously inside getGlobalDiagnostics.
                const late = syncSnapshot(configFilePath!, steady, {
                    openFilesWithContent: lateOverlays,
                    ...(lateChanges ? { fileChanges: lateChanges } : {}),
                    ...(lateCloses.length ? { closeFiles: lateCloses } : {}),
                    prefetchDiagnostics,
                });
                project = late.project;
            }
        }
        _projectCache.set(configFilePath!, project);
        _overlaySyncByConfig.set(configFilePath!, pushHostOverlayToTsgo);
        _currentProjectRef.project = project;
        patchSymbolProto(sync);
        patchSignatureProto(sync);
        patchSignatureFlagsRemap(sync, project);
        patchRegistryWireShapes(project);
        installNodeHandleHooks(sync);
        // Patch kind remapping using a sample source file from the tsgo project.
        // One-time per process (kindRemapApplied) — skip the sample-file RPC on
        // every subsequent project (a solution build creates hundreds).
        if (!tnbBridgeProcessState().kindRemapApplied) {
            const fileNames = project.program.getSourceFileNames?.() ?? [];
            if (fileNames.length > 0) {
                const sampleSf = project.program.getSourceFile(fileNames[0]);
                if (sampleSf) patchRemoteNodeKinds(sampleSf);
            }
        }
        // tsgo supplies the AST via the getSourceFile wrapper (dense nodes carry
        // parent pointers from the blob), so no real-TS parent wiring is needed.
        installTsgoBackedSourceFileLoader(() => project);
        if (process.env.TSGO_PROFILE === "1") {
            _stats.projectLoadMs += Date.now() - _tsgoLoadStart;
            _stats.projectsLoaded++;
        }
        return project;
    }

    // ── Position → tsgo Node finder (cached per file) ────────────────
    const tsgoSfCache = new Map<string, any>();
    const nodeAtPosCache = new Map<string, Map<string, any>>();
    // ── Snapshot-generation caches ───────────────────────────────────
    // Every memo here holds handles bound to one Go snapshot generation.
    // Each updateSnapshot disposes the previous generation's handle registry,
    // content change or not, so a snapshot bump inside this checker's
    // lifetime (pushHostOverlayToTsgo) replaces the whole object — a new
    // snapshot-bound memo cannot be forgotten by a clear list. The per-file
    // scan caches (tsgoSfCache, nodeIndexCache, nodeAtPosCache) stay outside:
    // they reuse across generations and invalidate per changed file.
    const newSnapshotCaches = () => ({
        // Symbol cache keyed by (fileName, end-offset) — the fast path for
        // getSymbolAtLocation, which resolves the vast majority of the ~30k
        // scope-manager identifier queries without touching the node index.
        symByPos: new Map<string, Map<string, any>>(),
        // refineNavSymbol memo: the same symbol is refined once even when
        // queried from many reference sites (e.g. 100 refs to `foo`). Keyed by
        // symbol object identity (tsgo symbols are id-keyed singletons via
        // objectRegistry; host-bound symbols are real TS symbol objects).
        refinedSymBySym: new WeakMap<any, any>(),
        // Files whose import/export module-specifier symbols were
        // batch-resolved in one getSymbolsAtLocations RPC over the tsgo
        // SourceFile's `imports` list (see
        // ensureModuleSpecifierSymbolsPrefetched). Multi-project lint runners
        // resolve every import literal of every program file (BuilderState
        // dependency walks, cache hashing); per-literal RPC dominates without this.
        moduleSpecPrefetched: new Set<string>(),
        /** getSymbolsInScope memo — keyed (file:start:end:meaning); see adapter. */
        symbolsInScopeCache: new Map<string, any[]>(),
        /** tryFindAmbientModule memo — keyed unquoted module name; null = miss. */
        ambientModuleByNameCache: new Map<string, any | null>(),
        // Light ambient-module batch for builder referenced-files (module names +
        // declaration merge only) via Checker.getAmbientModules. null = fetched
        // and empty; undefined = not fetched.
        ambientModuleBatchCache: undefined as any,
        // Checker-quality ambient symbols for tryFindAmbientModule / export-info
        // rehydrate. Binder-only light symbols lack merged exports and can hang
        // getAliasedSymbol when auto-import walks ambient modules.
        ambientModuleExportBatchCache: undefined as any,
        /** Host→tsgo resolution memo (see rpc()). */
        rpcSymbolCache: new Map<any, any>(),
        nodeTypeCache: new Map<any, any>(),
        typeOfSymbolCache: new Map<any, any>(),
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
        // resolveHostFileName + getScriptVersion + sfCache probe per call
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
    const symCacheFileName = (fileName: string): string => {
        const h = hostForOverlaySyncLocal();
        return resolveHostFileName(fileName, h);
    };
    const getSymFileCache = (fileName: string, create = false): Map<string, any> | undefined => {
        const key = symCacheFileName(fileName);
        let fc = gen.symByPos.get(key);
        if (!fc && create) {
            fc = new Map();
            gen.symByPos.set(key, fc);
        }
        return fc;
    };
    // Exact-span keys only. The old start/end/end-1 triple-key scheme let a
    // token's END key collide with the next token's START key, so a cached
    // `undefined` (no-symbol token, e.g. `(`) poisoned the adjacent
    // identifier's lookup and getSymbolAtLocation returned undefined without
    // ever querying (def for `useCssModule` went empty).
    const probeSymCache = (fileName: string, start: number, end: number): { found: boolean; sym: any } => {
        const fc = getSymFileCache(fileName);
        if (!fc) return { found: false, sym: undefined };
        const key = `${start}:${end}`;
        if (fc.has(key)) return { found: true, sym: fc.get(key) };
        return { found: false, sym: undefined };
    };
    // Mirrors Go tryGetImportFromModuleSpecifier coverage (the sites the
    // allIdentifiers prefetch and SourceFile.imports both include): static
    // import/export, require()/import() calls, and import-type arguments.
    const isModuleSpecifierStringLiteral = (node: any): boolean => {
        if (node?.kind !== SyntaxKind.StringLiteral) return false;
        const p = node.parent;
        if (!p) return false;
        switch (p.kind) {
            case SyntaxKind.ImportDeclaration:
            case SyntaxKind.ExportDeclaration:
                return p.moduleSpecifier === node;
            case SyntaxKind.ExternalModuleReference:
                return p.expression === node;
            case SyntaxKind.CallExpression: {
                const callee = p.expression;
                return callee?.kind === SyntaxKind.ImportKeyword
                    || (callee?.kind === SyntaxKind.Identifier && String(callee.escapedText ?? callee.text ?? "") === "require");
            }
            case SyntaxKind.LiteralType:
                return p.parent?.kind === SyntaxKind.ImportType && p.parent.argument === p;
            default:
                return false;
        }
    };
    const storeSymCache = (fileName: string, start: number, end: number, sym: any): void => {
        const fc = getSymFileCache(fileName, true)!;
        fc.set(`${start}:${end}`, sym);
    };
    // tsserver (projectService) needs full ambient export batch for exportInfoMap;
    // vue-tsc / builder hosts without projectService use the light batch.
    const isProjectServiceProgram = !!(programCtx?.lsHost as any)?.projectService;
    // Per-file index: start position → all tsgo nodes that start there.
    // Built once per file via a single AST walk, after which every
    // findTsgoNodeAtPosition call is an O(1) map lookup + a tiny kind/end
    // filter. This replaces the old per-query full AST walk that dominated
    // wall time (~8s → ~2s) — the hot path issues thousands of
    // getTypeAtLocation / getSymbolAtLocation queries per file.
    const nodeIndexCache = new Map<string, Map<number, any[]>>();
    const nodeIndexGen = ++_nodeIndexGenCounter;
    // Idle drain (B-3 contract): per-generation memos only — promoted indexes
    // re-prime from _nodeIndexBySf, everything else rebuilds per file on
    // demand. The 5s debounce keeps request bursts on the built indexes.
    const evictScanIndexes = (): void => {
        nodeIndexCache.clear();
        nodeAtPosCache.clear();
    };

    /** Client IndexInfo → stock's: `type` beside `valueType`, and the declaration
     * resolved to a node carrying its binder symbol, which
     * createDefinitionFromSignatureDeclaration reads (the decoded AST has none). */
    function toStockIndexInfo(info: TsgoSync.IndexInfo): any {
        fixupType(info.valueType);
        fixupType(info.keyType);
        const resolved: any = info.declaration?.resolve(project);
        if (!resolved) return { ...info, type: info.valueType };
        if (info.declarationSymbol && !resolved.symbol) {
            Object.defineProperty(resolved, "symbol", { value: info.declarationSymbol, configurable: true });
        }
        const stockInfo = { ...info, type: info.valueType, declaration: resolved };
        stockIndexInfoDeclarationHandles.set(stockInfo, info.declaration!);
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

    function resolveTsgoModuleSymbol(moduleSymbol: any, hostFileName: string): any {
        pushHostOverlayToTsgo(hostFileName);
        const tsgoChecker = project.checker;
        const tsgoFile = toTsgoFileName(hostFileName);
        try {
            const sym = tsgoChecker.getSymbolAtPosition(tsgoFile, 0);
            if (sym) return sym;
        } catch { /* host-bound module */ }
        const bridge = resolveRpcSymbol(moduleSymbol);
        if (bridge && typeof bridge.id === "number" && bridge.id !== 0) return bridge;
        return moduleSymbol;
    }

    function resolveHostModuleNamedExports(hostFileName: string): any[] {
        const overlayCtx = programCtx?.overlayHostCtx;
        const host = hostForOverlaySyncLocal();
        const options = overlayCtx?.options;
        if (!host || !options || !isOverlayCandidatePath(hostFileName)) return [];
        pushHostOverlayToTsgo(hostFileName);
        const snapSf = sourceFileFromHostSnapshot(host, hostFileName, hostFileName, options.target ?? 99);
        if (!snapSf) return [];
        ensureHostSourceFileBound(snapSf, options);
        return collectNamedExportsFromModuleSymbol(snapSf.symbol);
    }

    function moduleSymbolUsesHostExportTable(moduleSymbol: any): boolean {
        const hostFileName = moduleSymbolSourceFileName(moduleSymbol);
        if (!hostFileName || !isOverlayCandidatePath(hostFileName)) return false;
        for (const decl of moduleSymbol?.declarations ?? []) {
            if (decl?.getSourceFile?.()?.__tnbHostBound) return true;
        }
        const host = hostForOverlaySyncLocal();
        const overlayCtx = programCtx?.overlayHostCtx;
        if (!host || !overlayCtx?.options) return false;
        const snapSf = sourceFileFromHostSnapshot(host, hostFileName, hostFileName, overlayCtx.options.target ?? 99);
        return !!snapSf?.__tnbHostBound;
    }

    function resolveModuleSymbolForExports(moduleSymbol: any): any {
        if (moduleSymbol?.exports && moduleSymbolUsesHostExportTable(moduleSymbol)) return moduleSymbol;
        const hostFileName = moduleSymbolSourceFileName(moduleSymbol);
        return hostFileName ? resolveTsgoModuleSymbol(moduleSymbol, hostFileName) : moduleSymbol;
    }

    function resolveExportMapModuleSymbol(moduleSymbol: any, moduleFileName?: string): any {
        const fileName = moduleFileName ?? moduleSymbolSourceFileName(moduleSymbol);
        if (moduleSymbolUsesHostExportTable(moduleSymbol)) return moduleSymbol;
        if (fileName && !isOverlayCandidatePath(fileName)) {
            ensureProject();
            pushHostOverlayToTsgo(fileName);
            const tsgoFile = toTsgoFileName(fileName);
            try {
                const sym = project.checker.getSymbolAtPosition(tsgoFile, 0);
                if (sym && typeof sym.id === "number" && sym.id !== 0) return sym;
            } catch { /* fall through */ }
        }
        return resolveModuleSymbolForExports(moduleSymbol);
    }

    function getRpcExportsOfModule(moduleSymbol: any): any[] {
        if (!moduleSymbol) return [];
        ensureProject();
        const bridge = resolveRpcSymbol(moduleSymbol) ?? (isTsgoBridgeSymbol(moduleSymbol) ? moduleSymbol : undefined);
        if (!bridge || typeof bridge.id !== "number" || bridge.id === 0) return [];
        try {
            return rpc().getExportsOfModule(bridge) ?? [];
        } catch {
            return [];
        }
    }

    function forEachNamedExport(_tsgoChecker: any, moduleSymbol: any, cb: (symbol: any, key: string) => void): void {
        let fromExports: any[] = [];
        if (moduleSymbolUsesHostExportTable(moduleSymbol)) {
            fromExports = collectNamedExportsFromModuleSymbol(moduleSymbol);
            if (!fromExports.length) {
                const hostFileName = moduleSymbolSourceFileName(moduleSymbol);
                if (hostFileName) fromExports = resolveHostModuleNamedExports(hostFileName);
            }
        }
        if (!fromExports.length) {
            fromExports = getRpcExportsOfModule(moduleSymbol);
        }
        for (const exported of fromExports) {
            const key = exportMemberKey(exported);
            if (key) cb(exported, key);
        }
    }

    function resolveExternalModuleSymbolImpl(moduleSymbol: any): any {
        if (!moduleSymbol) return moduleSymbol;
        ensureProject();
        const bridge = resolveRpcSymbol(moduleSymbol) ?? (isTsgoBridgeSymbol(moduleSymbol) ? moduleSymbol : undefined);
        if (bridge) {
            const checker = rpc();
            try {
                const resolved = checker.resolveExternalModuleSymbol(bridge);
                // Stock returns the input module symbol when there is no export=;
                // preserve moduleSymbol identity for downstream === checks.
                if (resolved && resolved !== bridge) return resolved;
                if (resolved) {
                    // Authoritative "no export=" from the checker — the
                    // host exports fallback below cannot find one either
                    // (the mirror parsed the same content). Materializing
                    // .exports here cost a getExportsOfSymbol RPC + sorted
                    // Map per module per generation in the auto-import
                    // codefix scan.
                    return moduleSymbol;
                }
            } catch (err) {
                // No host fallback — surface RPC/bridge failures instead of
                // silently skipping export= property enumeration.
                if (!moduleSymbol.exports) throw err;
            }
        }
        if (moduleSymbol.exports) {
            try {
                const exportEquals = moduleSymbol.exports.get("export=");
                if (exportEquals) return resolveHostAliasedSymbol(exportEquals);
            } catch { /* host-bound exports table */ }
        }
        return moduleSymbol;
    }

    function getTypeOfSymbolForExportEquals(exportEquals: any): any {
        if (!exportEquals) return undefined;
        ensureProject();
        const bridge = resolveRpcSymbol(exportEquals);
        if (bridge) {
            try {
                const t = rpc().getTypeOfSymbol(bridge);
                if (t) { fixupType(t); return t; }
            } catch { /* fall through to declaration anchor */ }
        }
        const decls = exportEquals.declarations?.length
            ? exportEquals.declarations
            : exportEquals.valueDeclaration ? [exportEquals.valueDeclaration] : [];
        for (const decl of decls) {
            if (decl?.kind !== SyntaxKind.ExportAssignment || !decl.expression) continue;
            const sf = decl.getSourceFile?.();
            if (!sf || sf.__tnbHostBound) continue;
            const expr = decl.expression;
            let start: number | undefined;
            try { start = expr.getStart(sf); } catch { continue; }
            if (typeof start !== "number") continue;
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, expr.kind);
            if (!tsgoNode) continue;
            try {
                const t = project.checker.getTypeAtLocation(tsgoNode);
                if (t) { fixupType(t); return t; }
            } catch { /* try next declaration */ }
        }
        return undefined;
    }

    function getPropertiesOfTypeForExportEquals(type: any): readonly any[] {
        if (!type) return [];
        ensureProject();
        return memoGet(gen.propertiesCache, type, () => objectRegistryOf(project.checker).fetchPropertiesOfType(type));
    }

    function forEachExportEqualsProperties(moduleSymbol: any, cb: (symbol: any, key: string) => void): void {
        const exportEquals = resolveExternalModuleSymbolImpl(moduleSymbol);
        if (exportEquals === moduleSymbol) return;
        const exportEqualsType = getTypeOfSymbolForExportEquals(exportEquals);
        if (!exportEqualsType || !shouldTreatPropertiesOfExternalModuleAsExports(exportEqualsType)) return;
        for (const sym of getPropertiesOfTypeForExportEquals(exportEqualsType)) {
            const key = exportMemberKey(sym);
            if (key) cb(sym, key);
        }
    }

    function forEachExportAndPropertyOfModuleWorker(moduleSymbol: any, cb: (symbol: any, key: string) => void, moduleFileName?: string): void {
        ensureProject();
        const mod = resolveExportMapModuleSymbol(moduleSymbol, moduleFileName);
        forEachNamedExport(undefined, mod, cb);
        forEachExportEqualsProperties(mod, cb);
    }

    /** Push all open host files that need overlay into tsgo (single updateSnapshot). */
    function pushHostOverlayToTsgo(requestedFileName?: string): void {
        if (_checkerQueryDepth > 0) return;
        ensureProject();
        const ctx = programCtx?.overlayHostCtx;
        if (!ctx || !_api) return;
        const syncHost = hostForOverlaySyncLocal();
        if (!syncHost) return;

        // Drained before the walk so the synced-overlay exclusion sees the
        // mirror the walk is about to reconcile — the same order as the collect.
        const externalChanges = drainExternalFileChanges()?.fileChanges;
        const openFiles = collectTsgoOpenFileNames(syncHost, requestedFileName ? [requestedFileName] : undefined);
        const openFilesWithContent: any[] = [];
        const closeFiles: string[] = [];
        for (const hostFileName of openFiles) {
            if (!isOverlayCandidatePath(hostFileName)) continue;
            const { entry, close } = planOverlayPush(hostFileName, getHostScriptContent(syncHost, hostFileName, ctx.options));
            if (entry) openFilesWithContent.push(entry);
            if (close) closeFiles.push(hostFileName);
        }
        if (!openFiles.length && !openFilesWithContent.length && !externalChanges && !closeFiles.length) return;
        const { project: refreshed, snapshot } = syncSnapshot(ctx.configFilePath, steadySyncParams(ctx.configFilePath, ctx.options, ctx.useSourceOfProjectReferenceRedirect, openFiles), {
            openFilesWithContent,
            ...(externalChanges ? { fileChanges: externalChanges } : {}),
            ...(closeFiles.length ? { closeFiles } : {}),
        });
        if (!snapshot) return;
        project = refreshed;
        // Wire objects route prototype API calls through their registry's
        // project, so a replacement generation must own the live checker
        // before it becomes reachable through the process-global caches.
        (project as TnbFacadeProject).__tnbTypeChecker = checkerProxyRef;
        _projectCache.set(ctx.configFilePath, refreshed);
        _currentProjectRef.project = refreshed;
        installTsgoBackedSourceFileLoader(() => project);
        for (const fileName of [...openFilesWithContent.map(f => f.fileName), ...externalChanges?.changed ?? [], ...externalChanges?.deleted ?? [], ...closeFiles]) {
            tsgoSfCache.delete(fileName);
            nodeIndexCache.delete(fileName);
            nodeAtPosCache.delete(fileName);
            // The Go snapshot advanced; the JS-side host SourceFile caches for
            // this file are now stale (sfCache keys on a constant host version),
            // so drop them too or semantic highlights/diagnostics walk the old
            // AST against the new snapshot.
            programCtx?.thinProgram?.__tnbInvalidateHostSourceFile?.(fileName);
        }
        // Any bump starts a new generation, content change or not (see
        // newSnapshotCaches); syncSnapshot's no-op skip is what keeps this
        // from costing re-resolution on every query.
        rpcTraceEvent(
            "overlay.refresh.clearCaches",
            `files=${openFilesWithContent.length} paths=${openFilesWithContent.map(f => f.fileName).join(",")}`
            + ` symByPosFiles=${gen.symByPos.size} symbolsInScope=${gen.symbolsInScopeCache.size}`
            + ` nodeType=${gen.nodeTypeCache.size} typeOfSymbol=${gen.typeOfSymbolCache.size}`
            + ` properties=${gen.propertiesCache.size}`,
        );
        gen = newSnapshotCaches();
        // Symbol.parent memos are stamped on instances that outlive gen.
        _tnbParentMemoEpoch++;
    }

    function getAmbientModuleBatch(): any {
        if (gen.ambientModuleBatchCache !== undefined) return gen.ambientModuleBatchCache ?? undefined;
        gen.ambientModuleBatchCache = project.checker.getAmbientModuleIndex() ?? null;
        return gen.ambientModuleBatchCache ?? undefined;
    }

    function getAmbientModuleExportBatch(): any {
        if (gen.ambientModuleExportBatchCache !== undefined) return gen.ambientModuleExportBatchCache ?? undefined;
        try {
            gen.ambientModuleExportBatchCache = normalizeExportMapWireNames(project.checker.getModuleExportMap?.()) ?? null;
        }
        catch {
            gen.ambientModuleExportBatchCache = null;
        }
        return gen.ambientModuleExportBatchCache ?? undefined;
    }

    function getTsgoSourceFile(fileName: string): any {
        const hostFileName = toHostFileName(fileName);
        if (tsgoSfCache.has(hostFileName)) return tsgoSfCache.get(hostFileName);
        pushHostOverlayToTsgo(hostFileName);
        const proj = _currentProjectRef.project ?? ensureProject();
        const sf = proj.program.getSourceFile(toTsgoFileName(hostFileName));
        tsgoSfCache.set(hostFileName, sf);
        return sf;
    }

    function buildNodeIndex(fileName: string, sf: any): Map<number, any[]> | undefined {
        const cached = nodeIndexCache.get(fileName);
        if (cached) return cached;
        // Cross-generation reuse: same RemoteSourceFile object ⇒ same index.
        if (sf && typeof sf === "object") {
            const stable = _nodeIndexBySf.get(sf);
            if (stable) {
                nodeIndexCache.set(fileName, stable);
                return stable;
            }
        }
        const t0 = process.env.TSGO_PROFILE === "1" ? Date.now() : 0;
        const idx = new Map<number, any[]>();
        nodeIndexCache.set(fileName, idx);
        const visit = (node: any) => {
            const start = typeof node.getStart === "function" ? node.getStart() : node.pos;
            if (typeof start === "number") {
                let bucket = idx.get(start);
                if (!bucket) { bucket = []; idx.set(start, bucket); }
                bucket.push(node);
            }
            if (typeof node.forEachChild === "function") {
                node.forEachChild(visit);
            }
        };
        if (sf) visit(sf);
        if (sf && typeof sf === "object") {
            // Demand-gated promotion (see _nodeIndexBySf): only a file indexed
            // again in a later generation proves cross-generation demand.
            const stamped = _nodeIndexGenStampByPath.get(fileName);
            if (stamped !== undefined && stamped !== nodeIndexGen) {
                _nodeIndexBySf.set(sf, idx);
                _nodeIndexPromotedPaths.add(sf.fileName);
            }
            _nodeIndexGenStampByPath.set(fileName, nodeIndexGen);
        }
        scheduleScanSfEviction(evictScanIndexes);
        scheduleScanSfEviction(dropUnpromotedShellDecodedAst);
        if (process.env.TSGO_PROFILE === "1") { _stats.indexBuildMs += Date.now() - t0; _stats.indexBuildCount++; }
        return idx;
    }

    /**
     * Batch-resolve the module symbols of every import/export/require/import()
     * specifier in a file with ONE getSymbolsAtLocations RPC, seeded from the
     * tsgo SourceFile's `imports` node list (decoded from the binary blob — no
     * AST walk, no node-index build). Multi-project lint runners (BuilderState
     * referencedMap, dependency cache hashing) call getSymbolAtLocation on every
     * import literal of every program file; per-literal positional RPC plus the
     * node-index fallback dominated lint wall time. Results (including
     * undefined for unresolved modules) are stored positionally so subsequent
     * queries hit gen.symByPos. Returns false when the file has no tsgo mirror.
     */
    function ensureModuleSpecifierSymbolsPrefetched(fileName: string): boolean {
        const cacheName = symCacheFileName(fileName);
        if (gen.moduleSpecPrefetched.has(cacheName)) return true;
        const sf = getTsgoSourceFile(fileName);
        if (!sf) return false;
        gen.moduleSpecPrefetched.add(cacheName);
        const importNodes: readonly any[] = sf.imports ?? [];
        if (!importNodes.length) return true;
        let syms: readonly any[];
        try {
            syms = project.checker.getSymbolAtLocation(importNodes as any[]) ?? [];
        } catch {
            gen.moduleSpecPrefetched.delete(cacheName);
            return false;
        }
        for (let i = 0; i < importNodes.length; i++) {
            const n = importNodes[i];
            const pos = typeof n.pos === "number" ? n.pos : undefined;
            const end = typeof n.end === "number" ? n.end : undefined;
            if (pos === undefined || end === undefined) continue;
            storeSymCache(cacheName, pos, end, refineNavSymbol(syms[i]));
        }
        return true;
    }

    // The tsgo node a property-access predicate is asked at: undefined when the host node
    // has no tsgo counterpart of its kind (the callers then keep every member).
    function tsgoPropertyAccessNode(node: any): any {
        const sf = node.getSourceFile?.();
        if (!sf?.fileName) return undefined;
        let start: number | undefined;
        let end: number | undefined;
        try {
            start = node.getStart(sf);
            end = node.getEnd(sf);
        } catch { return undefined; }
        if (typeof start !== "number") return undefined;
        ensureProject();
        const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, node.kind, end);
        return tsgoNode?.kind === node.kind ? tsgoNode : undefined;
    }

    function findTsgoNodeAtPosition(fileName: string, pos: number, expectedKind?: number, expectedEnd?: number): any {
        const cacheKey = expectedKind != null
            ? `${pos}:${expectedEnd ?? -1}:${expectedKind}`
            : `${pos}`;
        let fileCache = nodeAtPosCache.get(fileName);
        if (fileCache) {
            const hit = fileCache.get(cacheKey);
            if (hit !== undefined) return hit;
        } else {
            fileCache = new Map();
            nodeAtPosCache.set(fileName, fileCache);
        }

        const sf = getTsgoSourceFile(fileName);
        let result: any = undefined;
        if (sf) {
            const idx = buildNodeIndex(fileName, sf);
            const bucket = idx?.get(pos);
            if (bucket && bucket.length) {
                let bestWithKind: any = undefined;
                let bestWithKindAndEnd: any = undefined;
                for (const node of bucket) {
                    if (expectedKind != null && node.kind === expectedKind) {
                        if (!bestWithKind) bestWithKind = node;
                        if (expectedEnd != null) {
                            const end = typeof node.getEnd === "function" ? node.getEnd() : node.end;
                            if (end === expectedEnd) {
                                bestWithKindAndEnd = node;
                                break;
                            }
                        }
                    }
                }
                // Children are pushed after their parent in pre-order
                // traversal, so the last entry sharing a start position is
                // the innermost (deepest) node — matches the old "deepest
                // containing" fallback semantics.
                result = bestWithKindAndEnd ?? bestWithKind ?? bucket[bucket.length - 1];
                // Never map a non-zero position to the file root — LS passes
                // DotToken/etc. that RemoteSourceFile's index may not contain;
                // sending SourceFile to getContextualType panics Go (nil parent).
                if (result?.kind === SyntaxKind.SourceFile && pos > 0) result = undefined;
            }
        }
        fileCache.set(cacheKey, result);
        return result;
    }

    /**
     * Map a host AST node to its tsgo mirror. Stock TypeChecker entry points
     * (getTypeAtLocation / getSignatureFromDeclaration) call getParseTreeNode
     * first so synthesized transform clones still resolve via `.original`.
     * Without that walk, convertToAsyncFunction's renameCollidingVarNames clone
     * misses the tsgo index (pos may be -1 / no fileName) and early-returns.
     */
    function resolveHostNodeToTsgo(node: any, nodeTest?: (n: any) => boolean): any {
        if (!node) return undefined;
        const parseNode = getParseTreeNode(node, nodeTest as any);
        const target = parseNode ?? (!nodeTest ? node : undefined);
        if (!target) return undefined;
        const sf = target.getSourceFile?.();
        if (!sf?.fileName) return undefined;
        // Synthesized nodes that never linked an original have no source span.
        if (typeof target.pos === "number" && target.pos < 0) return undefined;
        let start: number;
        let end: number;
        try {
            start = typeof target.getStart === "function" ? target.getStart(sf) : target.pos;
            end = typeof target.getEnd === "function" ? target.getEnd(sf) : target.end;
        }
        catch {
            return undefined;
        }
        if (typeof start !== "number" || typeof end !== "number" || start < 0) return undefined;
        return findTsgoNodeAtPosition(sf.fileName, start, target.kind, end);
    }

    /**
     * Map a host enclosingDeclaration to its tsgo mirror for NodeBuilder
     * context. signatureHelp's contextual invocations pass *tokens* (e.g. the
     * OpenParenToken of `onEvent(`), which never appear in the tsgo node index
     * (forEachChild skips tokens), so the exact-position lookup misses and Go
     * loses the enclosing context — disabling stock's annotation-reuse branch
     * (`once?: boolean` degrades to `once?: boolean | undefined`). Fall back
     * to the innermost tsgo *node* containing the position; NodeBuilder only
     * needs it for scoping/reuse, not identity.
     */
    function mapHostEnclosingToTsgo(enclosingDeclaration: any): any {
        if (!enclosingDeclaration || typeof enclosingDeclaration.getStart !== "function") return undefined;
        const sf = enclosingDeclaration.getSourceFile?.();
        if (!sf?.fileName) return undefined;
        // A source file is its mirror. By position it would be refused (the
        // lookup never maps a non-zero position to the root, and a file
        // starting with a comment starts past 0) and the descent below would
        // walk every statement to land on the first token's node.
        if (enclosingDeclaration.kind === SyntaxKind.SourceFile) {
            const tsgoSf = getTsgoSourceFile(sf.fileName);
            return tsgoSf?.kind === SyntaxKind.SourceFile ? tsgoSf : undefined;
        }
        const start = enclosingDeclaration.getStart(sf);
        const exact = findTsgoNodeAtPosition(sf.fileName, start, enclosingDeclaration.kind, enclosingDeclaration.getEnd(sf));
        if (exact) return exact;
        const tsgoSf = getTsgoSourceFile(sf.fileName);
        if (!tsgoSf) return undefined;
        let deepest: any;
        let cur: any = tsgoSf;
        for (;;) {
            let next: any;
            cur.forEachChild?.((child: any) => {
                if (next) return;
                const cPos = child.pos ?? child.getFullStart?.();
                const cEnd = typeof child.getEnd === "function" ? child.getEnd() : child.end;
                if (cPos <= start && start < cEnd) next = child;
            });
            if (!next) break;
            deepest = next;
            cur = next;
        }
        return deepest;
    }

    /**
     * Map an enclosingDeclaration to its tsgo mirror, falling back to the
     * symbol's own tsgo declaration's source file when the caller supplied no
     * enclosing context (or a host-bound one with no tsgo mirror). Stock's
     * NodeBuilder accepts a nil enclosingDeclaration and only computes the
     * `import("…")` resolution-mode context lazily; tsgo's `symbolToTypeNode`
     * dereferences the enclosing declaration's source file unconditionally
     * (nodebuilderimpl.go:678) and nil-derefs when it is absent. A symbol whose
     * declared type references an external module — the type-tree plugin's
     * `symbolToParameterDeclaration(prop, undefined)` probe — therefore needs a
     * non-nil enclosing context: the symbol's own declaration's file is the
     * natural scope for serializing its type and carries a tsgo SourceFile the
     * RPC can send.
     */
    function mapEnclosingToTsgoWithSymbolFallback(enclosingDeclaration: any, symbol?: any): any {
        const mapped = mapHostEnclosingToTsgo(enclosingDeclaration);
        if (mapped) return mapped;
        if (!symbol || !isTsgoBridgeSymbol(symbol)) return undefined;
        let decl: any;
        try { decl = symbol.valueDeclaration ?? symbol.declarations?.[0]; } catch { return undefined; }
        // Resolve to the *tsgo* SourceFile, never the host-bound SourceFile:
        // a host-bound declaration's getSourceFile() is a host SF, which
        // getNodeId rejects ("getNodeId requires a RemoteNode"). The tsgo
        // SourceFile for a host-only virtual file is simply absent → undefined
        // → the original nil-enclosing path (harmless without a module type).
        const fileName = decl?.getSourceFile?.()?.fileName;
        return typeof fileName === "string" ? getTsgoSourceFile(fileName) : undefined;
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
        const sf = decl?.getSourceFile?.();
        if (!sf?.fileName) return undefined;
        // SourceFile declarations (module symbols): the tsgo counterpart is the
        // mirror SourceFile itself — resolve it directly instead of walking the
        // whole file to index every node position (auto-import codefix resolves
        // the module symbol of every external module per keystroke; the index
        // build was the dominant cost for project files, whose RemoteSourceFile
        // objects are not retained across generations).
        if (decl.kind === SyntaxKind.SourceFile) {
            const tsgoSf = getTsgoSourceFile(sf.fileName);
            if (!tsgoSf || tsgoSf.kind !== SyntaxKind.SourceFile) return undefined;
            try {
                return project.checker.getSymbolAtLocation(tsgoSf) ?? undefined;
            } catch {
                return undefined;
            }
        }
        // Nameless module default-export declarations — `export default …`
        // ExportAssignment (host binder symbol re-anchored by
        // resolveHostExportDefaultSymbol) and anonymous `export default
        // class/function` declarations. There is no name node to anchor on and
        // the checker returns no symbol for the statement/declaration node
        // itself — recover the tsgo member through the module symbol's exports
        // table instead (the host binder names these symbols "default" /
        // "export=", matching the exports-table key).
        const isNamelessDefaultExport = decl.kind === SyntaxKind.ExportAssignment
            || (!decl.name && !!(decl.modifiers?.some?.((m: any) => m.kind === SyntaxKind.DefaultKeyword)));
        if (isNamelessDefaultExport) {
            const tsgoSf = getTsgoSourceFile(sf.fileName);
            if (!tsgoSf || tsgoSf.kind !== SyntaxKind.SourceFile) return undefined;
            try {
                const memberName = decl.kind === SyntaxKind.ExportAssignment && decl.isExportEquals ? "export=" : "default";
                // Ambient-module export assignments (`declare module '*.foo' {
                // export default … }`) live in the ambient module's exports
                // table, not the file's — resolve the enclosing module
                // declaration first (issue #27).
                for (let p = decl.parent; p; p = p.parent) {
                    if (p.kind !== SyntaxKind.ModuleDeclaration) continue;
                    const modName = p.name;
                    if (modName?.kind !== SyntaxKind.StringLiteral) break;
                    const modStart = modName.getStart(sf);
                    const tsgoModName = findTsgoNodeAtPosition(sf.fileName, modStart, modName.kind, modName.getEnd(sf));
                    const ambientSym = tsgoModName && project.checker.getSymbolAtLocation(tsgoModName);
                    return bridgeSymbolExports(ambientSym || undefined)?.get(memberName);
                }
                const moduleSym = project.checker.getSymbolAtLocation(tsgoSf);
                return bridgeSymbolExports(moduleSym)?.get(memberName);
            } catch {
                return undefined;
            }
        }
        // Anchor on the declaration's name node when present — identifiers sit
        // at identical offsets in the tsgo AST (host text is the overlay
        // source of truth for tsgo).
        const node = decl.kind !== SyntaxKind.SourceFile && decl.name && typeof decl.name.getStart === "function"
            ? decl.name
            : decl;
        let start: number | undefined;
        let end: number | undefined;
        try {
            start = node.getStart(sf);
            end = node.getEnd(sf);
        } catch {
            return undefined;
        }
        if (typeof start !== "number") return undefined;
        const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, node.kind, end);
        // findTsgoNodeAtPosition falls back to the innermost node (or the
        // SourceFile) on a miss; the mapping is only valid when the tsgo node
        // is the same syntax at the same coordinates.
        if (!tsgoNode || tsgoNode.kind !== node.kind) return undefined;
        if (node.kind === SyntaxKind.Identifier || node.kind === SyntaxKind.PrivateIdentifier) {
            const hostText = node.escapedText ?? node.text;
            const remoteText = tsgoNode.escapedText ?? tsgoNode.text;
            if (hostText != null && remoteText != null && String(hostText) !== String(remoteText)) return undefined;
        }
        try {
            return project.checker.getSymbolAtLocation(tsgoNode) ?? undefined;
        } catch {
            return undefined;
        }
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
        if (gen.rpcSymbolCache.has(symbol)) return gen.rpcSymbolCache.get(symbol);
        let resolved: any;
        const decls = symbol.declarations?.length
            ? symbol.declarations
            : symbol.valueDeclaration ? [symbol.valueDeclaration] : [];
        for (const decl of decls) {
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
                    // original-by-resolved: when the checker echoes a resolved
                    // symbol back (self-root, non-export= module, …), hand the
                    // caller its own object so identity comparisons at
                    // reference sites keep working.
                    let originalByResolved: Map<any, any> | undefined;
                    for (let i = 0; i < args.length; i++) {
                        if (isSymbolArg(args[i])) {
                            const resolved = resolveRpcSymbol(args[i]);
                            // A symbol with no tsgo counterpart has no answer
                            // on this checker; undefined is the RPC "no result".
                            if (resolved === undefined) return undefined;
                            if (resolved !== args[i]) {
                                (originalByResolved ??= new Map()).set(resolved, args[i]);
                                args[i] = resolved;
                            }
                        }
                    }
                    const result = val.apply(target, args);
                    if (!originalByResolved) return result;
                    if (originalByResolved.has(result)) return originalByResolved.get(result);
                    if (Array.isArray(result)) {
                        return result.map(r => originalByResolved!.get(r) ?? r);
                    }
                    return result;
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

    const memoGet = <K, V>(cache: Map<K, V>, key: K, compute: () => V): V => {
        if (cache.has(key)) return cache.get(key)!;
        const v = compute();
        cache.set(key, v);
        return v;
    };

    // Stock's type-returning checker methods never return undefined. The rpc()
    // facade returns undefined when a host-bound symbol has no tsgo counterpart
    // (volar virtual-doc host binder SymbolObject), so adapters that answer with
    // a Type must converge that undefined onto a real Type instead of leaking it
    // to stock services (the type-tree plugin does `'intrinsicName' in type`).
    const errorOrAny = (): any => {
        let fallback: any;
        try {
            fallback = typeof project.checker.getErrorType === "function"
                ? project.checker.getErrorType()
                : project.checker.getAnyType?.();
        } catch { fallback = undefined; }
        if (fallback) {
            fixupType(fallback);
            return fallback;
        }
        // Last resort: object shaped enough for tryGetReturnTypeOfFunction
        // (`type.symbol === …`) and definitionFromType (`t.symbol && …`).
        const TF = sync.TypeFlags;
        return {
            flags: TF.Any,
            symbol: undefined,
            getFlags() { return this.flags; },
            getSymbol() { return undefined; },
            getCallSignatures() { return []; },
            getConstructSignatures() { return []; },
            getProperties() { return []; },
            getProperty() { return undefined; },
            getApparentProperties() { return []; },
            getStringIndexType() { return undefined; },
            getNumberIndexType() { return undefined; },
            getBaseTypes() { return []; },
            isUnion() { return false; },
            isIntersection() { return false; },
            isLiteral() { return false; },
            isStringLiteral() { return false; },
            isNumberLiteral() { return false; },
            isTypeParameter() { return false; },
            isClassOrInterface() { return false; },
            isClass() { return false; },
        };
    };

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
        const proj = _currentProjectRef.project;
        if (!pending || !proj || typeof proj.checker.getPropertiesForObjectExpression !== "function") return undefined;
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
        let info: any;
        try {
            info = proj.checker.getPropertiesForObjectExpression(contextualType, completionsType, pending.tsgoNode);
        }
        catch {
            return undefined;
        }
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
        const proj = projectForBridgeObject(type) ?? _currentProjectRef.project;
        if (!proj || !type) return undefined;
        let byName = gen.propertyByNameCache.get(type);
        if (!byName) {
            byName = new Map<string, any>();
            gen.propertyByNameCache.set(type, byName);
        }
        if (byName.has(name)) return byName.get(name);
        // One getPropertiesOfType RPC per type replaces many getPropertyOfType RPCs.
        if (!gen.propertyBulkLoaded.has(type)) {
            gen.propertyBulkLoaded.add(type);
            const props = memoGet(gen.propertiesCache, type, () => objectRegistryOf(proj.checker).fetchPropertiesOfType(type));
            for (const p of props) {
                if (p?.name) byName.set(p.name, p);
            }
            if (byName.has(name)) return byName.get(name);
        }
        const direct = proj.checker.getPropertyOfType(type, name);
        byName.set(name, direct);
        return direct;
    };

    const getSignaturesCached = (type: any, kind: number): readonly any[] => {
        const proj = projectForBridgeObject(type) ?? _currentProjectRef.project;
        if (!proj) return [];
        let byKind = gen.signaturesByKindCache.get(type);
        if (!byKind) { byKind = new Map(); gen.signaturesByKindCache.set(type, byKind); }
        const hit = byKind.get(kind);
        if (hit !== undefined) return hit;
        const r = objectRegistryOf(proj.checker).fetchSignaturesOfType(type, kind);
        byKind.set(kind, r);
        return r;
    };

    const getBaseTypesCached = (type: any): readonly any[] => {
        const proj = projectForBridgeObject(type) ?? _currentProjectRef.project;
        if (!proj) return [];
        return memoGet(gen.baseTypesCache, type, () => objectRegistryOf(proj.checker).fetchBaseTypes(type));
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
    if (programCtx) {
        programCtx.onHostSourceFileServed = peekedNames => {
            for (const fileName of peekedNames) {
                const syms = gen.peekMissSyms.get(fileName);
                if (!syms) continue;
                gen.peekMissSyms.delete(fileName);
                gen.hostBoundSfMemo.delete(fileName);
                for (const sym of syms) gen.refinedSymBySym.delete(sym);
            }
        };
    }
    const getHostBoundSf = (fileName: string): any | undefined => {
        const memo = gen.hostBoundSfMemo.get(fileName);
        if (memo !== undefined) {
            if (memo === null && refineMisses && gen.peekMissSyms.has(fileName)) refineMisses.add(fileName);
            return memo === null ? undefined : memo;
        }
        // Lib files never take the host-parse path (getOrCreateSourceFile
        // gates preferHostSourceFiles on !isHostLibFile), so probing them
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
            && !(programCtx?.hostServesOpenFiles
                && isOverlayCandidatePath(hostFileName)
                && (hostHasScriptSnapshot(hostForOverlaySyncLocal(), hostFileName, hostFileName)
                    || _syncedOverlayContentByFile.has(hostFileName)))) {
            const held = programCtx?.thinProgram?.__tnbPeekHostSourceFile(fileName);
            const sf = isHostParsedSourceFile(held) ? held : null;
            gen.hostBoundSfMemo.set(fileName, sf);
            if (!sf) {
                if (!gen.peekMissSyms.has(fileName)) gen.peekMissSyms.set(fileName, []);
                refineMisses?.add(fileName);
            }
            return sf ?? undefined;
        }
        // Prefer THIS project's thin program: _hostProgramRef is module-global
        // and tracks the most recently created project. With two configured
        // projects open, routing through the sibling's program misses this
        // project's host-bound .vue files, memoizes null, and refineNavSymbol
        // then returns symbols whose declarations stay remote — FAR identity
        // matching silently finds nothing (refs [] on a self-import).
        const getSourceFile = programCtx?.thinProgram?.getSourceFile
            ?? _hostProgramRef?.getSourceFile
            ?? program.getSourceFile;
        const sf = getSourceFile?.(fileName);
        // Soft-P′ soft-bound disk/node_modules files carry binder fields
        // (ExportSpecifier.symbol) without the overlay identity brand.
        if (!isHostParsedSourceFile(sf)) {
            gen.hostBoundSfMemo.set(fileName, null);
            return undefined;
        }
        gen.hostBoundSfMemo.set(fileName, sf);
        return sf;
    };
    const refineNavSymbol = (sym: any) => {
        if (!sym) return sym;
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
        // Completion pulls ~1000 getSymbolsInScope globals per keystroke.
        // Pure lib/ambient symbols with no
        // exportSymbol/Alias and confirmed-no host-bound decls skip Soft-P′ —
        // that was getSourceFile×N. Unresolved decls must take the full path so
        // locals keep stock sortText (symbolHasDeclarationInSourceFile ===).
        if (
            isBridgeWireSymbol(sym)
            && !sym.exportSymbol
            && !((sym.flags ?? 0) & SymbolFlags.Alias)
            && bridgeSymbolConfirmedLibOnlyNoHostRemap(sym, getHostBoundSf)
        ) {
            // Pure lib/ambient globals under a vue/host-bound project.
            // Still apply S′: skipping Soft-P′ remap is fine for completion
            // (no host decls), but FAR `getExportInfo` needs `.parent` as the
            // external module (`exportSymbol.parent`). Without S′, package
            // re-exports (vue→reactivity `ref`) lose cross-`.vue` import refs.
            const light = ensureExportedSymbolModuleParent(
                ensureSymbolContextualDocCompat(sym),
                getHostBoundSf,
            );
            gen.refinedSymBySym.set(sym, light);
            return light;
        }
        const refined = ensureClassLikeSymbolDeclarations(
            ensureSymbolContextualDocCompat(refineHostNavigationSymbol(sym, getHostBoundSf)),
        );
        if (_traceSymEnabled) traceSym(`refineNavSymbol in=${traceSymSymbol(sym)} out=${traceSymSymbol(refined)}`);
        gen.refinedSymBySym.set(sym, refined);
        return refined;
    };

    // Stock checker.getSymbolAtLocation keyword switch: most keywords →
    // undefined; Function/Class/Default/=> resolve via parent declaration.
    // Returns:
    //   { action:"continue" }           — not keyword-governed; keep looking up
    //   { action:"undefined" }          — stock returns undefined
    //   { action:"redirect", node }     — continue lookup with this node instead
    //   { action:"symbol", symbol }     — already resolved
    function classifyKeywordSymbolLookup(node: any):
        | { action: "continue" }
        | { action: "undefined" }
        | { action: "redirect"; node: any }
        | { action: "symbol"; symbol: any } {
        const kind = node?.kind;
        switch (kind) {
            case SyntaxKind.DefaultKeyword:
            case SyntaxKind.FunctionKeyword:
            case SyntaxKind.EqualsGreaterThanToken:
            case SyntaxKind.ClassKeyword: {
                const parent = node.parent;
                if (!parent) return { action: "undefined" };
                // Prefer the declaration name so Soft-P′ remapping / host identity
                // matches Identifier lookups. parent.symbol can retain RemoteSourceFile
                // decls that FAR filters out under documentHighlights filesToSearch.
                if (parent.name && parent.name !== node) return { action: "redirect", node: parent.name };
                if (parent.symbol) return { action: "symbol", symbol: parent.symbol };
                return { action: "undefined" };
            }
            case SyntaxKind.ConstructorKeyword: {
                // The class, through its name like ClassKeyword: the host
                // binder's class symbol is not the checker's, so references
                // compared against it matched nothing.
                const ctor = node.parent;
                if (ctor?.kind !== SyntaxKind.Constructor) return { action: "undefined" };
                if (ctor.parent?.name) return { action: "redirect", node: ctor.parent.name };
                if (ctor.parent?.symbol) return { action: "symbol", symbol: ctor.parent.symbol };
                return { action: "undefined" };
            }
            case SyntaxKind.ExportKeyword: {
                if (node.parent?.kind === SyntaxKind.ExportAssignment && node.parent.symbol) {
                    return { action: "symbol", symbol: node.parent.symbol };
                }
                return { action: "undefined" };
            }
            // This / Super / InstanceOf / MetaProperty need the expression /
            // special paths below — do not short-circuit.
            case SyntaxKind.ThisKeyword:
            case SyntaxKind.SuperKeyword:
            case SyntaxKind.ThisType:
            case SyntaxKind.InstanceOfKeyword:
            case SyntaxKind.MetaProperty:
                return { action: "continue" };
            // Stock: ImportKeyword/NewKeyword resolve only as meta-property
            // keywords (import.meta / new.target); an ImportDeclaration's
            // `import` keyword is undefined, not the module symbol.
            case SyntaxKind.ImportKeyword:
            case SyntaxKind.NewKeyword:
                return node.parent?.kind === SyntaxKind.MetaProperty
                    ? { action: "continue" }
                    : { action: "undefined" };
            // Interpolation punctuation spans (`...${`, `}...${`, `}...`):
            // stock's switch has no case for these tokens → undefined.
            // Positional RPC would latch onto the neighboring interpolated
            // identifier ((parameter) id at a `${` span).
            case SyntaxKind.TemplateHead:
            case SyntaxKind.TemplateMiddle:
            case SyntaxKind.TemplateTail:
                return { action: "undefined" };
            // `{` (object literal braces): stock's switch has no OpenBraceToken
            // case → default undefined. Positional RPC resolves the brace of an
            // export-assigned object literal to the `default` symbol, which made
            // go-to-def on `defineComponent({...})` include the local
            // export-assignment statement as an extra definition.
            case SyntaxKind.OpenBraceToken:
                return { action: "undefined" };
            // Object/array literals themselves (issue #5): stock's switch has
            // no case and these carry no binder symbol → undefined. FAR's
            // getAdjustedLocation maps an `export` keyword to its
            // ExportAssignment's expression (the whole `{}`), which the
            // positional RPC latches to the synthetic `default` symbol —
            // references on the keyword then found the `default` keyword where
            // stock answers none. Same latch class as OpenBraceToken, one AST
            // level up.
            case SyntaxKind.ObjectLiteralExpression:
            case SyntaxKind.ArrayLiteralExpression:
                return { action: "undefined" };
            // JSDocComment only (not the whole FirstJSDocNode..LastJSDocNode
            // range): stock returns undefined for the comment container, and
            // allowing positional/cache hits here poisons quickinfo inside
            // param JSDoc (`/** left */ a`) after an earlier probe warms
            // gen.symByPos. Broader JSDoc* short-circuit breaks component-meta
            // (JSDoc type/tag nodes still need normal resolution).
            case SyntaxKind.JSDocComment:
                return { action: "undefined" };
            default:
                // Remaining keywords (extends, as, type, interface, …): stock
                // default branch returns undefined. Blocking positional RPC here
                // is what restores find-refs asserts + quickinfo empty parity.
                if (typeof kind === "number"
                    && kind >= SyntaxKind.FirstKeyword
                    && kind <= SyntaxKind.LastKeyword) {
                    return { action: "undefined" };
                }
                return { action: "continue" };
        }
    }

    let checkerProxyRef: any;

    function shouldTreatPropertiesOfExternalModuleAsExports(type: any): boolean {
        if (!type) return false;
        const TF = sync.TypeFlags;
        const OF = sync.ObjectFlags;
        if (type.flags & TF.Primitive) return false;
        if (type.objectFlags & OF.Class) return false;
        ensureProject();
        try {
            if (project.checker.isArrayType?.(type)) return false;
            if (project.checker.isTupleType?.(type)) return false;
        } catch { /* conservative */ }
        return true;
    }

    function getMemberInModuleExportsRaw(memberName: any, moduleSymbol: any): any {
        if (moduleSymbol?.exports) {
            const sym = moduleSymbol.exports.get(memberName);
            if (sym) return sym;
            // Fall through on miss: the raw host table holds direct members only,
            // while stock's getExportsOfModule (checker.ts:5155) also resolves
            // `export *` chains — let the Go side answer those. Returning
            // undefined here broke completionEntryDetails fast-path resolution
            // for star-exported members (e.g. `ref` from 'vue' via runtime-dom),
            // dropping into the slow path and tripping stock's collectAutoImports
            // assert ("faster path is available via `data`").
        }
        ensureProject();
        try {
            return rpc().getMemberInModuleExports(moduleSymbol, memberName);
        } catch { return undefined; }
    }

    function tryGetMemberInModuleExportsImpl(memberName: any, moduleSymbol: any): any {
        return refineNavSymbol(getMemberInModuleExportsRaw(memberName, moduleSymbol));
    }

    function getMemberInModuleExportsAndPropertiesRaw(memberName: any, moduleSymbol: any): any {
        const symbol = getMemberInModuleExportsRaw(memberName, moduleSymbol);
        if (symbol) return symbol;

        ensureProject();
        const mod = resolveModuleSymbolForExports(moduleSymbol);
        const exportEquals = resolveExternalModuleSymbolImpl(mod);
        if (exportEquals === mod) return undefined;

        const exportEqualsType = getTypeOfSymbolForExportEquals(exportEquals);
        if (!exportEqualsType || !shouldTreatPropertiesOfExternalModuleAsExports(exportEqualsType)) return undefined;

        return resolvePropertyOfType(exportEqualsType, memberName);
    }

    function tryGetMemberInModuleExportsAndPropertiesImpl(memberName: any, moduleSymbol: any): any {
        return refineNavSymbol(getMemberInModuleExportsAndPropertiesRaw(memberName, moduleSymbol));
    }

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
            let target: any;
            try {
                target = rpc().getImmediateAliasedSymbol(current);
            } catch {
                target = undefined;
            }
            if (!target || target === current) {
                target = current.target;
            }
            if (!target || target === current) break;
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
                const t0 = process.env.TSGO_PROFILE === "1" ? Date.now() : 0;
                const tsgoNode = resolveHostNodeToTsgo(node);
                if (!tsgoNode) {
                    // Stock returns errorType (TypeFlags.Any intrinsic "error").
                    // Prefer getErrorType when wired; else getAnyType (same flags).
                    // fixupType so the returned type is a full stock-shaped Type
                    // (proto methods like getConstructSignatures) even when this
                    // is the first type query in the checker.
                    const fallback = typeof project.checker.getErrorType === "function"
                        ? project.checker.getErrorType()
                        : project.checker.getAnyType?.();
                    if (fallback) fixupType(fallback);
                    if (process.env.TSGO_PROFILE === "1") { const d = Date.now() - t0; _stats.queryCount++; _stats.queryMs += d; _stats.getTypeCount++; _stats.getTypeMs += d; }
                    return fallback;
                }
                const r = computeGetTypeAtLocation(tsgoNode);
                if (process.env.TSGO_PROFILE === "1") { const d = Date.now() - t0; _stats.queryCount++; _stats.queryMs += d; _stats.getTypeCount++; _stats.getTypeMs += d; }
                return r;
            });
        },
        getSymbolAtLocation(node: any): any {
            ensureProject();
            const sf = node.getSourceFile?.();
            if (!sf) return undefined;
            // Stock resolves `a.b` to the symbol of `b`
            // (getSymbolOfNameOrPropertyAccessExpression). Query the name node
            // for the whole pipeline — the position-keyed symbol cache stores
            // identifier entries, so probing with the whole-node span would hit
            // the LHS identifier that shares the node's start position (e.g.
            // signatureHelp call-target `ctx.withThis` displaying `ctx`).
            if (node.kind === SyntaxKind.PropertyAccessExpression && node.name?.getSourceFile) {
                node = node.name;
            }
            const lookupNode = node;
            const finish = (sym: any) => attachResolvedExportSpecifierSymbol(
                lookupNode,
                gateExternalModuleSymbolLookup(lookupNode, sym),
                (name: any) => adapter.getSymbolAtLocation(name),
            );
            // Stock checker.getSymbolAtLocation (switch on node.kind): most
            // keywords return undefined; a few resolve via the parent
            // declaration. Never "symbol at this text position" — positional
            // RPC would latch onto a neighboring identifier (ExtendsKeyword →
            // type param T; AsKeyword / export / type → decl name), which
            // breaks find-all-refs Debug.asserts and quickinfo empty-result
            // parity with stock.
            const kw = classifyKeywordSymbolLookup(node);
            if (kw.action === "undefined") return undefined;
            if (kw.action === "symbol") return finish(refineNavSymbol(kw.symbol));
            if (kw.action === "redirect") node = kw.node;
            // Stock getSymbolAtLocation switch: NamedTupleMember falls through to
            // default → undefined. Positional RPC on the member span (`value: T`)
            // latches onto the element-type identifier (type param T); SymbolDisplay
            // then sets kind="type parameter" with empty displayParts (Type meaning
            // absent at the NamedTupleMember location). QI should use the type
            // fallback path → displayString "T" like stock.
            if (node.kind === SyntaxKind.NamedTupleMember) {
                return undefined;
            }
            const start = typeof node.pos === "number" ? node.pos : node.getStart(sf);
            const end = typeof node.end === "number" ? node.end : node.getEnd(sf);
            // traceSym arguments are built eagerly — every call site on this
            // hot path (50k+ calls per lint run) must be gated so the string
            // work (getText / JSON.stringify) only happens when tracing.
            if (_traceSymEnabled) {
                traceSym(
                    `getSymbolAtLocation enter file=${sf.fileName} start=${start} end=${end} `
                    + `kind=${traceSymKind(node.kind)} parentKind=${traceSymKind(node.parent?.kind)} `
                    + `text=${JSON.stringify(traceSymNodeText(node, sf))}`,
                );
            }
            // component-meta: getSymbolAtLocation(sourceFile) must return the
            // file's module symbol (sf.symbol), not a tsgo position hit on the
            // first statement (e.g. the codegen export const) which lacks the default export.
            if (node.kind === SyntaxKind.SourceFile && sf.symbol) {
                // Return the module symbol directly. Do NOT write gen.symByPos here:
                // this whole-file symbol has no single span, and caching it under
                // position 0 would poison lookups for any real node at pos 0.
                // This branch already short-circuits every SourceFile query, so a
                // cache is unnecessary anyway.
                // Do not refineNavSymbol here — resolveHostExportDefaultSymbol would
                // replace the module symbol with the codegen export const, breaking
                // getExportsOfModule (component-meta needs the module + default export).
                if (_traceSymEnabled) traceSym(`getSymbolAtLocation return path=sourcefile sym=${traceSymSymbol(sf.symbol)}`);
                return finish(sf.symbol);
            }
            const t0 = process.env.TSGO_PROFILE === "1" ? Date.now() : 0;
            const cacheName = symCacheFileName(sf.fileName);
            const recordHit = () => {
                if (process.env.TSGO_PROFILE === "1") {
                    const d = Date.now() - t0;
                    _stats.getSymCount++;
                    _stats.getSymMs += d;
                    _stats.getSymHitCount++;
                }
            };
            const recordRpc = () => {
                if (process.env.TSGO_PROFILE === "1") {
                    const d = Date.now() - t0;
                    _stats.getSymCount++;
                    _stats.getSymMs += d;
                    _stats.getSymRpcCount++;
                }
            };
            // findAllReferences/rename match symbols by object identity
            // (search.includes → contains). On Volar host-bound virtual files the
            // binder SymbolObject is the canonical identity; tsgo bridge Symbol
            // instances for the same site break getRelatedSymbol.
            // Always run refineNavSymbol (remap + canonicalizeSymbolToHostIdentity):
            // returning raw rpc-canonical locals while getRootSymbols() refinesthem
            // to host identity makes search.includes(root) fail (destruct refs /
            // extract free-var).
            if (sf.__tnbHostBound && !isCrossFileImportExportName(node)) {
                const hostSym = getHostBoundSymbolAtLocation(node);
                if (hostSym) {
                    // Prefer tsgo bridge identity when available so FAR
                    // search.includes / getRelatedSymbol stay coherent across
                    // import (RPC) ↔ local (host-first) sites. Preferring bare
                    // host SymbolObject here made fromUse miss the def span
                    // (bridge root ≠ host binder). S′ is restored by
                    // refineNavSymbol → ensureExportedSymbolModuleParent
                    // (numeric exportSymbol cleared/resolved; parent = host
                    // module symbol matching moduleSpecifier getSymbolAtLocation).
                    const rpcSym = resolveRpcSymbol(hostSym);
                    const refined = refineNavSymbol(rpcSym ?? hostSym);
                    storeSymCache(cacheName, start, end, refined);
                    recordHit();
                    if (_traceSymEnabled) {
                        traceSym(
                            `getSymbolAtLocation return path=host-first `
                            + `source=${rpcSym ? "rpc-canonical" : "host-only"} `
                            + `sym=${traceSymSymbol(refined)}`,
                        );
                    }
                    return finish(refined);
                }
            }
            const resolveSymbolRpc = (): any => {
                const tsgoFile = toTsgoFileName(sf.fileName);
                const isHostBound = !!sf.__tnbHostBound;
                const idText = node.kind === SyntaxKind.Identifier || node.kind === SyntaxKind.PrivateIdentifier
                    ? String(node.escapedText ?? node.text ?? "")
                    : "";
                // Host-bound files need the node mapping up front (virtual-doc
                // position remapping below). Plain disk files resolve
                // positionally; the node-index walk is deferred until the
                // positional RPC comes back empty — building the whole-file
                // index eagerly dominated lint on large .d.ts files.
                let tsgoNode = isHostBound
                    ? findTsgoNodeAtPosition(sf.fileName, start, node.kind, end)
                    : undefined;
                if (isHostBound && (!tsgoNode || tsgoNode.kind !== node.kind)) {
                    const tokenStart = typeof node.getStart === "function" ? node.getStart(sf) : undefined;
                    if (typeof tokenStart === "number" && tokenStart !== start) {
                        const retryNode = findTsgoNodeAtPosition(sf.fileName, tokenStart, node.kind, end);
                        if (retryNode?.kind === node.kind) tsgoNode = retryNode;
                    }
                    if ((!tsgoNode || tsgoNode.kind !== node.kind) && end > start) {
                        const tailNode = findTsgoNodeAtPosition(sf.fileName, end - 1, node.kind, end);
                        if (tailNode?.kind === node.kind) tsgoNode = tailNode;
                    }
                }
                // Query the token interior first: `start` is the node's full
                // start, which can sit in leading trivia and miss the token —
                // end-1 is always inside a width>0 token, so the common case
                // resolves in one RPC. `start` stays as the fallback for
                // zero-width nodes and position-shifted host docs.
                let posSym: any = end > start
                    ? project.checker.getSymbolAtPosition(tsgoFile, end - 1)
                    : undefined;
                if (!posSym) {
                    const startSym = project.checker.getSymbolAtPosition(tsgoFile, start);
                    if (startSym) posSym = startSym;
                }
                let sym: any = posSym;
                if (_traceSymEnabled && tsgoNode && isHostBound) {
                    traceSym(
                        `getSymbolAtLocation rpc-map file=${sf.fileName} virtualPos=${start} `
                        + `expectedKind=${traceSymKind(node.kind)} expectedEnd=${end} `
                        + `tsgoKind=${traceSymKind(tsgoNode?.kind)} tsgoParentKind=${traceSymKind(tsgoNode?.parent?.kind)} `
                        + `tsgoStart=${typeof tsgoNode?.getStart === "function" ? tsgoNode.getStart() : tsgoNode?.pos} `
                        + `tsgoEnd=${typeof tsgoNode?.getEnd === "function" ? tsgoNode.getEnd() : tsgoNode?.end} `
                        + `tsgoText=${JSON.stringify(traceSymNodeText(tsgoNode))}`,
                    );
                }
                if (isHostBound && tsgoNode && tsgoNode.kind === node.kind) {
                    const nodeSym = project.checker.getSymbolAtLocation(tsgoNode);
                    if (nodeSym) {
                        sym = nodeSym;
                        if (_traceSymEnabled) {
                            traceSym(
                                `getSymbolAtLocation rpc-prefer-node file=${sf.fileName} `
                                + `text=${JSON.stringify(traceSymNodeText(node, sf))} sym=${traceSymSymbol(sym)}`,
                            );
                        }
                    }
                }
                if (isHostBound && posSym && idText) {
                    const posName = symbolDisplayNameOf(posSym);
                    if (posName && posName !== idText) {
                        if (_traceSymEnabled) {
                            traceSym(
                                `getSymbolAtLocation rpc-pos-mismatch-retry file=${sf.fileName} `
                                + `idText=${JSON.stringify(idText)} posName=${JSON.stringify(posName)} `
                                + `posSym=${traceSymSymbol(posSym)}`,
                            );
                        }
                        if (tsgoNode && tsgoNode.kind === node.kind) {
                            const retrySym = project.checker.getSymbolAtLocation(tsgoNode);
                            sym = retrySym ?? undefined;
                        } else if (sym === posSym) {
                            sym = undefined;
                        }
                    }
                }
                if (!sym) {
                    // Deferred node-index fallback for plain disk files —
                    // reached only when the positional query resolved nothing
                    // (e.g. non-token nodes whose interior token has no symbol).
                    tsgoNode ??= findTsgoNodeAtPosition(sf.fileName, start, node.kind, end);
                    if (tsgoNode) {
                        sym = project.checker.getSymbolAtLocation(tsgoNode);
                    }
                }
                if (!sym) {
                    sym = getHostBoundSymbolAtLocation(node);
                }
                sym = refineNavSymbol(sym);
                storeSymCache(cacheName, start, end, sym);
                recordRpc();
                if (_traceSymEnabled) traceSym(`getSymbolAtLocation return path=rpc sym=${traceSymSymbol(sym)}`);
                return finish(sym);
            };
            let cached = probeSymCache(cacheName, start, end);
            if (cached.found) {
                recordHit();
                if (_traceSymEnabled) traceSym(`getSymbolAtLocation return path=cache sym=${traceSymSymbol(cached.sym)}`);
                return finish(cached.sym);
            }
            // Module-specifier literals: batch-resolve every module reference
            // of the file in one RPC on first miss (import literals are the
            // dominant cross-file query in multi-project lint). If the literal
            // wasn't in the file's imports list (rare — e.g. require() text in
            // a non-module position), fall through to the per-node path.
            if (!sf.__tnbHostBound && !gen.moduleSpecPrefetched.has(cacheName) && isModuleSpecifierStringLiteral(node)) {
                if (ensureModuleSpecifierSymbolsPrefetched(sf.fileName)) {
                    cached = probeSymCache(cacheName, start, end);
                    if (cached.found) {
                        recordHit();
                        if (_traceSymEnabled) traceSym(`getSymbolAtLocation return path=import-prefetch sym=${traceSymSymbol(cached.sym)}`);
                        return finish(cached.sym);
                    }
                }
            }
            // Direct per-position RPC (~18µs on this bridge, measured): the
            // whole-file allIdentifiers prefetch never broke even once its
            // transfer + JS hydration was counted, so it was removed.
            return resolveSymbolRpc();
        },
        getTypeOfSymbolAtLocation(symbol: any, location: any): any {
            ensureProject();
            // Stock's TypeChecker.getTypeOfSymbolAtLocation always returns a Type
            // (never undefined). Returning undefined lets tryGetReturnTypeOfFunction
            // crash on `type.symbol` (cluster E: typeDefinition at `return`).
            // Shared errorOrAny() (defined above) converges undefined onto a real
            // Type, incl. the cold-prefix case before checker intrinsics are wired.
            const sf = location?.getSourceFile?.();
            if (sf) {
                let start: number | undefined;
                let end: number | undefined;
                try {
                    start = location.getStart(sf);
                    end = location.getEnd(sf);
                } catch { /* fall through */ }
                if (typeof start === "number") {
                    try {
                        const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, location.kind, end);
                        if (_traceSymEnabled) traceSym(`getTypeOfSymbolAtLocation sym=${traceSymSymbol(symbol)} locKind=${location.kind} start=${start} hit=${!!tsgoNode} hitKind=${tsgoNode?.kind}`);
                        if (tsgoNode) {
                            const t = rpc().getTypeOfSymbolAtLocation(symbol, tsgoNode);
                            if (_traceSymEnabled) traceSym(`getTypeOfSymbolAtLocation rpc-result flags=${t?.flags} id=${t?.id}`);
                            if (t) { fixupType(t); return t; }
                        }
                    } catch (e) {
                        if (_traceSymEnabled) traceSym(`getTypeOfSymbolAtLocation rpc-throw ${String((e as any)?.message ?? e).split("\n")[0]}`);
                        /* fall through to errorType */
                    }
                }
            }
            // Auto-import completion entries may query export symbols at virtual-doc
            // locations where the host AST node has no tsgo mirror yet — fall back
            // to the location-independent type.
            if (typeof project.checker.getTypeOfSymbol === "function") {
                try {
                    const t = rpc().getTypeOfSymbol(symbol);
                    if (t) { fixupType(t); return t; }
                } catch { /* fall through to errorType */ }
            }
            return errorOrAny();
        },
        getContextualType(node: any, contextFlags?: number): any {
            ensureProject();
            const sf = node.getSourceFile?.();
            if (!sf) return undefined;
            // Punctuation / file roots are not expressions and have no contextual
            // type — stock returns undefined without querying the checker.
            if (node.kind === SyntaxKind.SourceFile
                || node.kind === SyntaxKind.DotToken
                || node.kind === SyntaxKind.QuestionDotToken
                || node.kind === SyntaxKind.EndOfFileToken) {
                return undefined;
            }
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, node.getStart(sf), node.kind, node.getEnd(sf));
            if (_traceSymEnabled) traceSym(`getContextualType file=${sf.fileName} kind=${node.kind} hit=${!!tsgoNode}`);
            if (!tsgoNode || tsgoNode.kind === SyntaxKind.SourceFile) return undefined;
            // ContextFlags (e.g. IgnoreNodeInferences) are implemented natively
            // by tsgo's checker — forward them (issue #5: goToDefinition's
            // object-literal path re-queries with IgnoreNodeInferences to drop
            // the literal's own inferred members).
            const t = project.checker.getContextualType(tsgoNode, contextFlags ?? 0);
            if (t) fixupType(t);
            // Record object-literal / JSX-attributes contextual queries: stock
            // completions asks these right before getPropertiesForObjectExpression,
            // which lets the per-member calls below collapse into one batch RPC.
            if ((node.kind === SyntaxKind.ObjectLiteralExpression || node.kind === SyntaxKind.JsxAttributes) && tsgoNode.kind === node.kind) {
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
            const sf = node.getSourceFile?.();
            if (!sf) return undefined;
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, node.getStart(sf), node.kind, node.getEnd(sf));
            if (!tsgoNode) return undefined;
            return project.checker.getResolvedSignature(tsgoNode);
        },
        // Signature help uses CheckMode.IsForSignatureHelp + cache clear — not
        // the ordinary getResolvedSignature RPC. Stock fills candidatesOutArray
        // as a side effect; we push into the caller-supplied array and return
        // the resolved signature.
        getResolvedSignatureForSignatureHelp(node: any, candidatesOutArray?: any[], argumentCount?: number): any {
            ensureProject();
            const sf = node.getSourceFile?.();
            if (!sf) return undefined;
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, node.getStart(sf), node.kind, node.getEnd(sf));
            if (!tsgoNode) return undefined;
            const { resolved, candidates } = project.checker.getResolvedSignatureForSignatureHelp(tsgoNode, argumentCount);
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
            const sf = element.getSourceFile?.();
            if (!sf) return undefined;
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, element.getStart(sf), element.kind, element.getEnd(sf));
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
            const sf = node.getSourceFile?.();
            if (!sf?.fileName) return false;
            let start: number | undefined;
            let end: number | undefined;
            try {
                start = node.getStart(sf);
                end = node.getEnd(sf);
            } catch { return false; }
            if (typeof start !== "number") return false;
            ensureProject();
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, node.kind, end);
            if (!tsgoNode || tsgoNode.kind !== node.kind) return false;
            return !!project.checker.isOptionalParameter(tsgoNode);
        },
        // symbolDisplay / references: whether a signature decl is the overload
        // implementation body. Host SignatureDeclaration → tsgo mirror.
        isImplementationOfOverload(node: any): boolean {
            if (!node) return false;
            const sf = node.getSourceFile?.();
            if (!sf?.fileName) return false;
            let start: number | undefined;
            let end: number | undefined;
            try {
                start = node.getStart(sf);
                end = node.getEnd(sf);
            } catch { return false; }
            if (typeof start !== "number") return false;
            ensureProject();
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, node.kind, end);
            if (!tsgoNode || tsgoNode.kind !== node.kind) return false;
            return !!project.checker.isImplementationOfOverload(tsgoNode);
        },
        // SymbolDisplay / references: enum member constant value (e.g.
        // "(enum member) Color.Red = 1"). Host AST nodes must be mapped to
        // tsgo RemoteNode — bare getConstantValue RPC dies in getNodeId.
        getConstantValue(node: any): string | number | undefined {
            if (!node) return undefined;
            const sf = node.getSourceFile?.();
            if (!sf?.fileName) return undefined;
            let start: number | undefined;
            let end: number | undefined;
            try {
                start = node.getStart(sf);
                end = node.getEnd(sf);
            } catch { return undefined; }
            if (typeof start !== "number") return undefined;
            ensureProject();
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, node.kind, end);
            if (!tsgoNode || tsgoNode.kind !== node.kind) return undefined;
            try {
                return project.checker.getConstantValue(tsgoNode);
            } catch { return undefined; }
        },
        // SymbolDisplay resolves a type parameter's owning signature from its
        // declaration ("(type parameter) T in pick<...>"). Declarations reaching
        // here are JS-side AST nodes (post declaration-remap); map to the tsgo
        // mirror before the RPC, same as getResolvedSignature above.
        getSignatureFromDeclaration(declaration: any): any {
            if (!declaration) return undefined;
            ensureProject();
            // Stock (checker.ts:1796-1798): getParseTreeNode(declarationIn, isFunctionLike).
            const tsgoNode = resolveHostNodeToTsgo(declaration, isFunctionLike);
            if (!tsgoNode) return undefined;
            return project.checker.getSignatureFromDeclaration(tsgoNode);
        },
        getTypeFromTypeNode(typeNode: any): any {
            // Host type nodes (e.g. async return annotations) must be mapped to
            // RemoteNode before the RPC — getNodeId requires a tsgo node.
            ensureProject();
            let node = typeNode;
            if (typeNode && typeof typeNode.getStart === "function") {
                const sf = typeNode.getSourceFile?.();
                if (sf?.fileName) {
                    let start: number | undefined;
                    let end: number | undefined;
                    try {
                        start = typeNode.getStart(sf);
                        end = typeNode.getEnd(sf);
                    } catch { /* ignore */ }
                    if (typeof start === "number") {
                        const mapped = findTsgoNodeAtPosition(sf.fileName, start, typeNode.kind, end);
                        if (mapped) node = mapped;
                    }
                }
            }
            const t = project.checker.getTypeFromTypeNode(node);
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
                return errorOrAny();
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
            return errorOrAny();
        },
        // Symbol-only queries the scope manager uses — see delegation in the
        // stubs section below (getShorthandAssignmentValueSymbol etc.).

        // Host enclosingDeclaration → tsgo mirror (getNodeId needs RemoteNode).
        // Decoded RemoteNode is hostified so factory/textChanges can mutate pos.
        typeToTypeNode(type: any, enclosingDeclaration?: any, flags?: number): any {
            if (!type) return undefined;
            ensureProject();
            const tsgoLocation = mapHostEnclosingToTsgo(enclosingDeclaration);
            const typeNode = project.checker.typeToTypeNode(type, tsgoLocation, flags);
            if (!typeNode) return undefined;
            attachTypeReferenceSymbols(project.checker, type, typeNode);
            // MultilineObjectLiterals gate of stock NodeBuilder (applyWriteTypeEmitFlagsForFormat).
            // hostifyDecodedTypeNode re-parses via a single-line string writer for
            // mutable AST; emit flags still matter for callers that print before hostify.
            applyWriteTypeEmitFlagsForFormat(typeNode, flags);
            return hostifyDecodedTypeNode(typeNode);
        },
        // Stock typeToString → NodeBuilder uses enclosingDeclaration for
        // alias/`typeof`/indexed-access reuse (UseAliasDefinedOutsideCurrentScope
        // alone is not enough for annotation reuse). Map host → tsgo mirror.
        typeToString(type: any, enclosing?: any, flags?: number): string {
            ensureProject();
            const tsgoLocation = mapHostEnclosingToTsgo(enclosing);
            return project.checker.typeToString(type, tsgoLocation, flags);
        },
        // SymbolDisplay formats type-parameter-typed variables via the checker
        // nodebuilder ("const row: Row extends BaseRow"). The tsgo RPC decodes
        // the built declaration node; host-bound enclosing declarations are
        // mapped to their tsgo mirror (name resolution scope), else omitted.
        typeParameterToDeclaration(parameter: any, enclosingDeclaration?: any, flags?: number): any {
            if (!parameter) return undefined;
            ensureProject();
            const tsgoLocation = mapHostEnclosingToTsgo(enclosingDeclaration);
            const node = project.checker.typeParameterToDeclaration(parameter, tsgoLocation, flags);
            if (node?.name && parameter?.symbol) {
                // The decoded AST has no binder symbols; stock's declaration name carries one.
                (node.name as any).symbol = parameter.symbol;
            }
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
            const tsgoLocation = mapEnclosingToTsgoWithSymbolFallback(enclosingDeclaration, rpcSym);
            const nodes = project.checker.symbolToTypeParameterDeclarations(rpcSym, tsgoLocation, flags) ?? [];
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
            const tsgoLocation = mapEnclosingToTsgoWithSymbolFallback(enclosingDeclaration, rpcSym);
            const node = project.checker.symbolToParameterDeclaration(rpcSym, tsgoLocation, flags);
            if (node?.type) {
                let typeParams: readonly any[] | undefined;
                const paramDecl = rpcSym.valueDeclaration ?? rpcSym.declarations?.[0];
                const parent = paramDecl?.parent;
                if (parent) {
                    const sf = parent.getSourceFile?.();
                    if (sf?.fileName) {
                        const tsgoParent = findTsgoNodeAtPosition(sf.fileName, parent.getStart(sf), parent.kind, parent.getEnd(sf));
                        // findTsgoNodeAtPosition falls back to the innermost node on
                        // a kind miss; getSignatureFromDeclaration unconditionally reads
                        // .Parameters(), so only function-like parents may cross the wire
                        // (type-tree plugin probes transient property symbols whose parent
                        // is a TypeLiteral — stock never calls getSignatureFromDeclaration
                        // here, this enrichment is bridge-only).
                        if (tsgoParent && isFunctionLikeKind(tsgoParent.kind)) {
                            const sig = project.checker.getSignatureFromDeclaration(tsgoParent);
                            typeParams = sig?.typeParameters ?? sig?.target?.typeParameters;
                            if (typeParams) for (const t of typeParams) fixupType(t);
                        }
                    }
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
            const written = project.checker.writeType(type, mapHostEnclosingToTsgo(enclosingDeclaration), flags ?? TypeFormatFlagsWriteTypeDefault, maximumLength, verbosityLevel);
            writeDisplayPartsOnto(writer, written, out);
        },
        writeTypePredicate(predicate: any, enclosingDeclaration?: any, flags?: number, writer?: any): void {
            if (!predicate || !writer) return;
            ensureProject();
            const tsgoLocation = mapHostEnclosingToTsgo(enclosingDeclaration);
            const typeNode = predicate.type
                ? project.checker.typeToTypeNode(predicate.type, tsgoLocation, flags)
                : undefined;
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
            const rpcSym = resolveRpcSymbol(symbol) ?? (isTsgoBridgeSymbol(symbol) ? symbol : undefined);
            if (!rpcSym) {
                // A host-bound symbol with no counterpart in the tsgo program (a
                // package.json auto-import candidate's export, read from a light
                // stub) has no node for Go to build: its name, as before.
                const text = symbolToStringWithChain(symbol, enclosing, flags, getHostBoundSf);
                if (text) writer.writeSymbol(text, symbol);
                return;
            }
            // A host binder symbol carrying exportSymbol is the module-local
            // symbol of an exported declaration (what the completion list's
            // scope lookup returns). It resolves to the exported tsgo symbol;
            // Go writes that declaration's local instead, as stock names it.
            const local = rpcSym !== symbol && !!symbol.exportSymbol;
            const written = project.checker.writeSymbol(rpcSym, mapHostEnclosingToTsgo(enclosing), meaning, flags ?? SymbolFormatFlags.AllowAnyNodeKind, local);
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
            const written = project.checker.writeSignature(signature, mapHostEnclosingToTsgo(enclosing), flags, kind, maximumLength, verbosityLevel);
            writeDisplayPartsOnto(writer, written, out);
        },
        // tsgo has no symbolToString/getFullyQualifiedName RPC. Stock semantics
        // for the common LS consumers (renameInfo displayName/fullDisplayName,
        // definition names) reduce to the unescaped symbol name qualified by
        // the parent chain — both symbol kinds (host SymbolObject and bridge
        // Symbol) carry name/parent, so this is served uniformly in JS.
        symbolToString(symbol: any, enclosing?: any, _meaning?: number, flags?: number): string {
            return symbolToStringWithChain(symbol, enclosing, flags, getHostBoundSf);
        },
        getFullyQualifiedName(symbol: any): string {
            let name = symbolDisplayNameOf(symbol);
            const seen = new Set<any>();
            let parent = symbolParentOf(symbol);
            while (parent && !seen.has(parent)) {
                seen.add(parent);
                const parentName = symbolDisplayNameOf(parent);
                if (!parentName) break;
                name = `${parentName}.${name}`;
                parent = symbolParentOf(parent);
            }
            return name;
        },
        getDocumentationCommentOfSymbol(symbol: any): string {
            if (!symbol) return "";
            ensureProject();
            try {
                return rpc().getDocumentationCommentOfSymbol(symbol) ?? "";
            }
            catch {
                return "";
            }
        },
        getJsDocTagsOfSymbol(symbol: any): readonly any[] {
            if (!symbol) return [];
            ensureProject();
            try {
                const tags = rpc().getJsDocTagsOfSymbol(symbol) ?? [];
                // tsgo's JSDocTagInfo renders `text` as a plain string; stock TS uses
                // SymbolDisplayPart[]. Consumers (displayPartsToString, tsserver
                // protocol mapping) iterate the parts, so a raw string silently
                // flattens to "". Convert at the RPC boundary.
                return tags.map((t: any) =>
                    typeof t?.text === "string"
                        ? { name: t.name, text: t.text.length ? displayPartsFromDocText(t.text) : undefined }
                        : t
                );
            }
            catch {
                return [];
            }
        },
        signatureToString(signature: any, enclosingDeclaration?: any, flags?: number, kind?: number): string {
            ensureProject();
            if (!signature || typeof signature.id !== "number") return "";
            const tsgoLocation = mapHostEnclosingToTsgo(enclosingDeclaration);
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
            const sf = node.getSourceFile?.();
            if (!sf) return false;
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, node.getStart(sf), node.kind, node.getEnd(sf));
            if (!tsgoNode || tsgoNode.kind !== node.kind) return false;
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
            try {
                const t = objectRegistryOf(project.checker).fetchType(signature, "getReturnTypeOfSignature", false);
                if (t) {
                    fixupType(t);
                    // Some tsgo return types omit `.symbol`; definitionFromType
                    // and tryGetReturnTypeOfFunction read it. Ensure the property
                    // exists (value may still be undefined).
                    if (!("symbol" in t)) {
                        try {
                            const sym = typeof t.getSymbol === "function" ? t.getSymbol() : undefined;
                            Object.defineProperty(t, "symbol", {
                                configurable: true,
                                enumerable: true,
                                writable: true,
                                value: sym,
                            });
                        } catch { /* best-effort */ }
                    }
                    return t;
                }
            } catch { /* fall through */ }
            return undefined;
        },
        getBaseConstraintOfType(type: any): any {
            ensureProject();
            if (!type) return undefined;
            // Stock reduces constraint-dependent types (type parameters,
            // substitutions, indexed accesses derived from them) through
            // checker.getBaseConstraintOfType — route every type through the
            // Go RPC, not just type parameters (issue #23).
            const t = project.checker.getBaseConstraintOfType(type);
            if (t) fixupType(t);
            return t;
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
            const t = project.checker.getBigIntLiteralType(value);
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
            const tsgoNode = resolveHostNodeToTsgo(pattern);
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
            const tsgoLocation = resolveHostNodeToTsgo(location);
            if (!tsgoLocation) return undefined;
            const sym = project.checker.getPrivateIdentifierPropertyOfType(leftType, name, tsgoLocation);
            return refineNavSymbol(sym);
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
                        const tsgoNode = resolveHostNodeToTsgo(n);
                        if (!tsgoNode) return false;
                        let t: any;
                        try { t = project.checker.getTypeFromTypeNode(tsgoNode); } catch { return false; }
                        return t === tp;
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
            const sf = node.getSourceFile?.();
            if (!sf?.fileName) return undefined;
            let start: number | undefined;
            let end: number | undefined;
            try {
                start = node.getStart(sf);
                end = node.getEnd(sf);
            } catch { return undefined; }
            if (typeof start !== "number") return undefined;
            ensureProject();
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, node.kind, end);
            if (!tsgoNode || tsgoNode.kind !== node.kind) return undefined;
            const infos = project.checker.getIndexInfosAtLocation(tsgoNode);
            // Stock returns undefined (not []) for non-PA-name; preserve that.
            if (infos == null) return undefined;
            return infos.map(toStockIndexInfo);
        },
        getTypeArguments(type: any): readonly any[] {
            ensureProject();
            if (!type) return [];
            const args = project.checker.getTypeArguments(type);
            if (args) fixupType(args);
            return args ?? [];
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
            try { return !!rpc().symbolIsValue(symbol); } catch { return false; }
        },
        // Go export takes the parameter node only; enclosing is unused on the RPC.
        requiresAddingImplicitUndefined(node: any, _enclosing?: any): boolean {
            if (!node) return false;
            const sf = node.getSourceFile?.();
            if (!sf?.fileName) return false;
            let start: number | undefined;
            let end: number | undefined;
            try {
                start = node.getStart(sf);
                end = node.getEnd(sf);
            } catch { return false; }
            if (typeof start !== "number") return false;
            ensureProject();
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, node.kind, end);
            if (!tsgoNode || tsgoNode.kind !== node.kind) return false;
            return !!project.checker.requiresAddingImplicitUndefined(tsgoNode);
        },
        getTypeOnlyAliasDeclaration(symbol: any): any {
            if (!symbol) return undefined;
            ensureProject();
            try {
                const handle = rpc().getTypeOnlyAliasDeclaration(symbol);
                if (!handle) return undefined;
                if (typeof handle.resolve === "function") {
                    const resolved = handle.resolve(project);
                    if (resolved) return resolved;
                }
                return handle;
            } catch { return undefined; }
        },
        resolveExternalModuleName(moduleSpecifier: any): any {
            if (!moduleSpecifier) return undefined;
            const sf = moduleSpecifier.getSourceFile?.();
            if (!sf?.fileName) return undefined;
            let start: number | undefined;
            let end: number | undefined;
            try {
                start = moduleSpecifier.getStart(sf);
                end = moduleSpecifier.getEnd(sf);
            } catch { return undefined; }
            if (typeof start !== "number") return undefined;
            ensureProject();
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, moduleSpecifier.kind, end);
            if (!tsgoNode) return undefined;
            try {
                return refineNavSymbol(project.checker.resolveExternalModuleName(tsgoNode));
            } catch { return undefined; }
        },
        getPropertySymbolOfDestructuringAssignment(location: any): any {
            if (!location) return undefined;
            const sf = location.getSourceFile?.();
            if (!sf?.fileName) return undefined;
            let start: number | undefined;
            let end: number | undefined;
            try {
                start = location.getStart(sf);
                end = location.getEnd(sf);
            } catch { return undefined; }
            if (typeof start !== "number") return undefined;
            ensureProject();
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, location.kind, end);
            if (!tsgoNode) return undefined;
            try {
                return refineNavSymbol(project.checker.getPropertySymbolOfDestructuringAssignment(tsgoNode));
            } catch { return undefined; }
        },
        isSymbolAccessible(
            symbol: any,
            enclosingDeclaration: any,
            meaning: number,
            shouldComputeAliasesToMakeVisible: boolean,
        ): { accessibility: number; errorSymbolName?: string; errorModuleName?: string } {
            if (!symbol) return { accessibility: 3 /* NotResolved */ };
            ensureProject();
            const rpcSym = resolveRpcSymbol(symbol) ?? (isTsgoBridgeSymbol(symbol) ? symbol : undefined);
            if (!rpcSym) return { accessibility: 3 /* NotResolved */ };
            const tsgoEnclosing = mapHostEnclosingToTsgo(enclosingDeclaration);
            try {
                return project.checker.isSymbolAccessible(
                    rpcSym,
                    tsgoEnclosing,
                    meaning >>> 0,
                    !!shouldComputeAliasesToMakeVisible,
                ) ?? { accessibility: 0 };
            } catch {
                return { accessibility: 3 /* NotResolved */ };
            }
        },
        getIndexInfosOfIndexSymbol(indexSymbol: any, _siblingSymbols?: readonly any[]): any[] {
            if (!indexSymbol) return [];
            ensureProject();
            const rpcSym = resolveRpcSymbol(indexSymbol) ?? (isTsgoBridgeSymbol(indexSymbol) ? indexSymbol : undefined);
            if (!rpcSym) return [];
            // The engine finds the declaration's sibling index signatures itself.
            let infos: TsgoSync.IndexInfo[];
            try {
                infos = project.checker.getIndexInfosOfIndexSymbol(rpcSym);
            } catch { return []; }
            return infos.map(toStockIndexInfo);
        },
        containsArgumentsReference(node: any): boolean {
            if (!node) return false;
            const sf = node.getSourceFile?.();
            if (!sf?.fileName) return false;
            let start: number | undefined;
            let end: number | undefined;
            try {
                start = node.getStart(sf);
                end = node.getEnd(sf);
            } catch { return false; }
            if (typeof start !== "number") return false;
            ensureProject();
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, node.kind, end);
            if (!tsgoNode || tsgoNode.kind !== node.kind) return false;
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
            const sf = name.getSourceFile?.();
            if (!sf?.fileName) return undefined;
            let start: number | undefined;
            let end: number | undefined;
            try {
                start = name.getStart(sf);
                end = name.getEnd(sf);
            } catch { return undefined; }
            if (typeof start !== "number") return undefined;
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, name.kind, end);
            if (!tsgoNode) return undefined;
            try {
                return refineNavSymbol(project.checker.getSuggestedSymbolForNonexistentProperty(tsgoNode, containingType));
            } catch { return undefined; }
        },
        getSuggestedSymbolForNonexistentClassMember(name: string, baseType: any): any {
            if (typeof name !== "string" || !baseType) return undefined;
            ensureProject();
            try {
                return refineNavSymbol(project.checker.getSuggestedSymbolForNonexistentClassMember(name, baseType));
            } catch { return undefined; }
        },
        getSuggestedSymbolForNonexistentJSXAttribute(name: any, containingType: any): any {
            if (!containingType) return undefined;
            ensureProject();
            const strName = typeof name === "string" ? name : (name?.escapedText ?? name?.text ?? name?.getText?.());
            if (typeof strName !== "string" || !strName) return undefined;
            try {
                return refineNavSymbol(project.checker.getSuggestedSymbolForNonexistentJSXAttribute(strName, containingType));
            } catch { return undefined; }
        },
        getSuggestedSymbolForNonexistentModule(name: any, targetModule: any): any {
            if (!name || !targetModule) return undefined;
            ensureProject();
            const rpcMod = resolveRpcSymbol(targetModule) ?? (isTsgoBridgeSymbol(targetModule) ? targetModule : undefined);
            if (!rpcMod) return undefined;
            const sf = name.getSourceFile?.();
            if (!sf?.fileName) return undefined;
            let start: number | undefined;
            let end: number | undefined;
            try {
                start = name.getStart(sf);
                end = name.getEnd(sf);
            } catch { return undefined; }
            if (typeof start !== "number") return undefined;
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, name.kind, end);
            if (!tsgoNode) return undefined;
            try {
                return refineNavSymbol(project.checker.getSuggestedSymbolForNonexistentModule(tsgoNode, rpcMod));
            } catch { return undefined; }
        },
        getSuggestedSymbolForNonexistentSymbol(location: any, name: string, meaning: number): any {
            if (!location || typeof name !== "string") return undefined;
            ensureProject();
            const sf = location.getSourceFile?.();
            if (!sf?.fileName) return undefined;
            let start: number | undefined;
            let end: number | undefined;
            try {
                start = location.getStart(sf);
                end = location.getEnd(sf);
            } catch { return undefined; }
            if (typeof start !== "number") return undefined;
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, location.kind, end);
            if (!tsgoNode) return undefined;
            try {
                return refineNavSymbol(project.checker.getSuggestedSymbolForNonexistentSymbol(tsgoNode, name, meaning >>> 0));
            } catch { return undefined; }
        },
        symbolToExpression(symbol: any, meaning: number, enclosingDeclaration?: any, flags?: number, _internalFlags?: number): any {
            if (!symbol) return undefined;
            ensureProject();
            const rpcSym = resolveRpcSymbol(symbol) ?? (isTsgoBridgeSymbol(symbol) ? symbol : undefined);
            if (!rpcSym) return undefined;
            const tsgoLocation = mapHostEnclosingToTsgo(enclosingDeclaration);
            try {
                const node = project.checker.symbolToExpression(rpcSym, meaning >>> 0, tsgoLocation, flags);
                if (!node) return undefined;
                applySingleLineEmitFlagsToDeclaration(node);
                stampIdentifierEscapedText(node);
                return hostifyDecodedExpression(node) ?? node;
            } catch { return undefined; }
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
            const tsgoLocation = mapHostEnclosingToTsgo(enclosingDeclaration);
            try {
                const node = project.checker.signatureToSignatureDeclaration(
                    signature,
                    kind,
                    tsgoLocation,
                    flags,
                );
                if (!node) return undefined;
                applySingleLineEmitFlagsToDeclaration(node);
                stampIdentifierEscapedText(node);
                // Never fall back to the decoded node — factory.update* needs mutable pos.
                return hostifyDecodedSignatureDeclaration(node, kind);
            }
            catch { return undefined; }
        },
        symbolToNode(symbol: any, meaning: number, enclosingDeclaration?: any, flags?: number, internalFlags?: number): any {
            if (!symbol) return undefined;
            ensureProject();
            const rpcSym = resolveRpcSymbol(symbol) ?? (isTsgoBridgeSymbol(symbol) ? symbol : undefined);
            if (!rpcSym) return undefined;
            const tsgoLocation = mapHostEnclosingToTsgo(enclosingDeclaration);
            try {
                const node = project.checker.symbolToNode(rpcSym, meaning >>> 0, tsgoLocation, flags, internalFlags);
                if (!node) return undefined;
                applySingleLineEmitFlagsToDeclaration(node);
                stampIdentifierEscapedText(node);
                return hostifyDecodedPropertyName(node) ?? hostifyDecodedExpression(node) ?? node;
            } catch { return undefined; }
        },
        symbolToEntityName(symbol: any, meaning: number, enclosingDeclaration?: any, flags?: number, _internalFlags?: number): any {
            if (!symbol) return undefined;
            ensureProject();
            const rpcSym = resolveRpcSymbol(symbol) ?? (isTsgoBridgeSymbol(symbol) ? symbol : undefined);
            if (!rpcSym) return undefined;
            const tsgoLocation = mapHostEnclosingToTsgo(enclosingDeclaration);
            try {
                const node = project.checker.symbolToEntityName(rpcSym, meaning >>> 0, tsgoLocation, flags);
                if (!node) return undefined;
                applySingleLineEmitFlagsToDeclaration(node);
                stampIdentifierEscapedText(node);
                return hostifyDecodedExpression(node) ?? node;
            } catch { return undefined; }
        },
        typePredicateToTypePredicateNode(predicate: any, enclosingDeclaration?: any, flags?: number): any {
            if (!predicate) return undefined;
            ensureProject();
            const tsgoLocation = mapHostEnclosingToTsgo(enclosingDeclaration);
            try {
                const node = project.checker.typePredicateToTypePredicateNode(predicate, tsgoLocation, flags);
                if (!node) return undefined;
                applySingleLineEmitFlagsToDeclaration(node);
                // Shape fixup: decoded parameterName Identifier may lack escapedText.
                const pn: any = node.parameterName;
                const predKind = predicate.kind as number;
                if (pn && (predKind === 1 || predKind === 3)) {
                    const name = String(predicate.parameterName ?? pn.text ?? pn.escapedText ?? "");
                    if (name) {
                        try {
                            Object.defineProperty(pn, "escapedText", { value: name, configurable: true, writable: true, enumerable: true });
                            Object.defineProperty(pn, "text", { value: name, configurable: true, writable: true, enumerable: true });
                        } catch { stampIdentifierEscapedText(pn, name); }
                    }
                }
                stampIdentifierEscapedText(node);
                // Type predicates are illegal in `type T = …`; reparse as a return type.
                return hostifyDecodedTypePredicateNode(node) ?? node;
            } catch { return undefined; }
        },
        indexInfoToIndexSignatureDeclaration(info: any, enclosingDeclaration?: any, flags?: number): any {
            if (!info) return undefined;
            ensureProject();
            const tsgoLocation = mapHostEnclosingToTsgo(enclosingDeclaration);
            try {
                const keyId = info.keyType?.id;
                const valId = (info.type ?? info.valueType)?.id;
                if (typeof keyId !== "number" || typeof valId !== "number") {
                    return undefined;
                }
                const node = project.checker.indexInfoToIndexSignatureDeclaration(toClientIndexInfo(info), tsgoLocation, flags);
                if (!node) {
                    return undefined;
                }
                applySingleLineEmitFlagsToDeclaration(node);
                stampIdentifierEscapedText(node);
                // textChanges.insertMemberAtStart needs a mutable host AST node.
                return hostifyDecodedDeclarationNode(node) ?? node;
            } catch {
                return undefined;
            }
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
        getExactOptionalProperties(type: any): any[] {
            if (!type) return [];
            ensureProject();
            try {
                const props = project.checker.getExactOptionalProperties(type) ?? [];
                // addOptionalPropertyUndefined mutates valueDeclaration.type via
                // textChanges; RemoteNode declarations are read-only → remap to host.
                return props.map((p: any) => refineNavSymbol(p));
            } catch { return []; }
        },
        getJsxNamespace(location?: any): string {
            ensureProject();
            let tsgoLocation: any;
            if (location && typeof location.getStart === "function") {
                const sf = location.getSourceFile?.();
                if (sf?.fileName) {
                    try {
                        tsgoLocation = findTsgoNodeAtPosition(
                            sf.fileName,
                            location.getStart(sf),
                            location.kind,
                            location.getEnd(sf),
                        );
                    } catch { /* optional */ }
                }
            } else if (location && typeof location.id === "number") {
                tsgoLocation = location;
            }
            try {
                return project.checker.getJsxNamespace(tsgoLocation) ?? "";
            } catch { return ""; }
        },
        getJsxFragmentFactory(location: any): string {
            if (!location) return "";
            ensureProject();
            let tsgoLocation: any;
            if (typeof location.getStart === "function") {
                const sf = location.getSourceFile?.();
                if (sf?.fileName) {
                    try {
                        tsgoLocation = findTsgoNodeAtPosition(
                            sf.fileName,
                            location.getStart(sf),
                            location.kind,
                            location.getEnd(sf),
                        );
                    } catch { return ""; }
                }
            } else if (typeof location.id === "number" || typeof location.resolve === "function") {
                tsgoLocation = location;
            }
            if (!tsgoLocation) return "";
            try {
                return project.checker.getJsxFragmentFactory(tsgoLocation) ?? "";
            } catch { return ""; }
        },
        getParameterIdentifierInfoAtPosition(signature: any, position: number): any {
            if (!signature) return undefined;
            ensureProject();
            let info: any;
            try {
                info = project.checker.getParameterIdentifierInfoAtPosition(signature, position);
            } catch { return undefined; }
            if (!info) return undefined;
            let parameter = info.parameter;
            if (parameter && typeof parameter.resolve === "function") {
                const resolved = parameter.resolve(project);
                if (resolved) {
                    // Prefer host Identifier when the declaration file is host-bound
                    // (interactive inlay displayParts need createTextSpanFromNode).
                    parameter = remapDeclarationToHost(resolved, (fileName: string) => {
                        try {
                            const host = hostForOverlaySyncLocal();
                            const overlayCtx = programCtx?.overlayHostCtx;
                            if (!host || !overlayCtx?.options || !fileName) return undefined;
                            const hostFile = resolveHostFileName(fileName, host);
                            return sourceFileFromHostSnapshot(host, hostFile, hostFile, overlayCtx.options.target ?? 99);
                        } catch { return undefined; }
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
                else if (p && typeof p.id === "number") {
                    materialized.push(p);
                }
                else if (p) {
                    const rpcSym = resolveRpcSymbol(p);
                    if (rpcSym && typeof rpcSym.id === "number") materialized.push(rpcSym);
                }
            }
            const typeParamHandles: any[] = [];
            if (typeParameters) {
                for (const tp of typeParameters) {
                    if (tp && typeof tp.id === "number") typeParamHandles.push(tp);
                }
            }
            let thisParamRemote: any;
            if (thisParameter) {
                if (typeof thisParameter.id === "number") thisParamRemote = thisParameter;
                else {
                    const rpcSym = resolveRpcSymbol(thisParameter);
                    if (rpcSym && typeof rpcSym.id === "number") thisParamRemote = rpcSym;
                }
            }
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
                    else if (typeof m.id === "number") {
                        memberSyms.push(m);
                    }
                    else {
                        const rpcSym = resolveRpcSymbol(m);
                        if (rpcSym && typeof rpcSym.id === "number") memberSyms.push(rpcSym);
                    }
                }
            }
            let owner: any;
            if (symbol) {
                if (typeof symbol.id === "number") owner = symbol;
                else owner = resolveRpcSymbol(symbol);
            }
            const indexParts = (indexInfos ?? []).map((info: any) => ({
                keyType: info.keyType,
                valueType: info.type ?? info.valueType,
                isReadonly: !!info.isReadonly,
            }));
            const t = project.checker.createAnonymousTypeFromParts(
                owner && typeof owner.id === "number" ? owner : undefined,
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
            // cannot be mapped via findTsgoNodeAtPosition — extract modifier flags in JS.
            if (!node || !memberSymbol) return 0;
            ensureProject();
            const sf = node.getSourceFile?.();
            if (!sf?.fileName) return 0;
            let start: number | undefined;
            let end: number | undefined;
            try {
                start = node.getStart(sf);
                end = node.getEnd(sf);
            }
            catch { return 0; }
            if (typeof start !== "number") return 0;
            const tsgoClass = findTsgoNodeAtPosition(sf.fileName, start, node.kind, end);
            if (!tsgoClass) return 0;
            const rpcSym = resolveRpcSymbol(memberSymbol)
                ?? (isTsgoBridgeSymbol(memberSymbol) ? memberSymbol : undefined);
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
            try {
                return project.checker.getMemberOverrideModifierStatus(
                    tsgoClass,
                    rpcSym,
                    memberHasOverride,
                    memberHasAbstract,
                    memberIsStatic,
                    memberHasName,
                ) ?? 0;
            }
            catch { return 0; }
        },
        getSymbolOfExpando(node: any, allowDeclaration: boolean): any {
            if (!node) return undefined;
            const sf = node.getSourceFile?.();
            if (!sf?.fileName) return undefined;
            let start: number | undefined;
            let end: number | undefined;
            try {
                start = node.getStart(sf);
                end = node.getEnd(sf);
            }
            catch { return undefined; }
            if (typeof start !== "number") return undefined;
            ensureProject();
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, node.kind, end);
            if (!tsgoNode) return undefined;
            try {
                return refineNavSymbol(project.checker.getSymbolOfExpando(tsgoNode, !!allowDeclaration));
            }
            catch { return undefined; }
        },
        getSymbolWalker(_accept?: (symbol: any) => boolean): any {
            // Narrow bypass: collectVisitedTypeParameters returns only TypeParameter
            // types (consumer filters isTypeParameter). visitedSymbols unused.
            return {
                walkType: (type: any) => {
                    if (!type) return { visitedTypes: [], visitedSymbols: [] };
                    ensureProject();
                    try {
                        const visited = project.checker.collectVisitedTypeParameters(type) ?? [];
                        for (const t of visited) fixupType(t);
                        return { visitedTypes: visited, visitedSymbols: [] };
                    }
                    catch {
                        return { visitedTypes: [], visitedSymbols: [] };
                    }
                },
                walkSymbol: () => ({ visitedTypes: [], visitedSymbols: [] }),
            };
        },
        getModuleSymbolForSourceFile(sourceFile: any): any {
            if (!sourceFile) return undefined;
            // Registry proxies are id-keyed singletons, so they compare === to
            // checker-RPC results (export-info maps). A host-binder facade does
            // not; fall through to the RPC so strict-identity export-info
            // matching (completion entry details) holds.
            if (sourceFile.symbol?.objectRegistry) return sourceFile.symbol;
            ensureProject();
            const host = hostForOverlaySyncLocal();
            const hostFile = resolveHostFileName(sourceFile.fileName, host);
            const candidates = [hostFile, toTsgoFileName(hostFile), sourceFile.fileName];
            for (const file of candidates) {
                if (!file) continue;
                try {
                    const sym = rpc().getModuleSymbolForSourceFile?.(file);
                    if (sym && typeof sym.id === "number" && sym.id !== 0) return sym;
                } catch { /* try next path shape */ }
            }
            return resolveExportMapModuleSymbol(undefined, hostFile) ?? sourceFile.symbol;
        },
        forEachExportAndPropertyOfModule(moduleSymbol: any, cb: (symbol: any, key: string) => void): void {
            const fileName = moduleSymbolSourceFileName(moduleSymbol);
            forEachExportAndPropertyOfModuleWorker(moduleSymbol, cb, fileName);
        },
        getExportsOfModule(moduleSymbol: any): readonly any[] {
            if (!moduleSymbol) return [];
            if (moduleSymbolUsesHostExportTable(moduleSymbol)) {
                let hostExports = collectNamedExportsFromModuleSymbol(moduleSymbol);
                if (!hostExports.length) {
                    const hostFileName = moduleSymbolSourceFileName(moduleSymbol);
                    if (hostFileName) hostExports = resolveHostModuleNamedExports(hostFileName);
                }
                if (hostExports.length) return hostExports;
            }
            const mod = resolveExportMapModuleSymbol(moduleSymbol);
            return getRpcExportsOfModule(mod);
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
        getDiagnostics(sourceFile?: any, _cancellationToken?: any): readonly any[] {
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
                return createSkeletonSourceFile(fn, "", options.target ?? 99, inferScriptKind(fn));
            };
            return [
                ...mapTsgoDiagnostics(project.program.getSyntacticDiagnostics?.(fileArg), getSf),
                ...mapTsgoDiagnostics(project.program.getSemanticDiagnostics?.(fileArg), getSf),
            ];
        },
        getAmbientModules(): readonly any[] {
            ensureProject();
            // Language-service auto-import also calls getAmbientModules while
            // populating exportInfoMap, where binder-only symbols are not
            // sufficient (aliases need the merged export table). The light
            // batch is reserved for non-projectService compiler/builder walks.
            const batch = isProjectServiceProgram
                ? getAmbientModuleExportBatch()
                : getAmbientModuleBatch();
            return (batch?.modules ?? []).filter((m: any) => !m.moduleFileName).map((m: any) => m.moduleSymbol);
        },
        tryFindAmbientModule(moduleName: string): any {
            if (!moduleName) return undefined;
            const key = moduleName.replace(/^"|"$/g, "");
            ensureProject();
            if (gen.ambientModuleByNameCache.has(key)) {
                return gen.ambientModuleByNameCache.get(key) ?? undefined;
            }
            try {
                const batch = getAmbientModuleExportBatch();
                for (const mod of batch?.modules ?? []) {
                    if (mod.moduleFileName) continue;
                    const name = mod.moduleName?.replace(/^"|"$/g, "");
                    if (name === key) {
                        gen.ambientModuleByNameCache.set(key, mod.moduleSymbol);
                        return mod.moduleSymbol;
                    }
                }
            }
            catch { /* empty */ }
            gen.ambientModuleByNameCache.set(key, null);
            return undefined;
        },

        // ── Stubs ──
        getSymbolsInScope(location: any, meaning: number): any[] {
            if (!location) return [];
            const sf = location.getSourceFile?.();
            if (!sf) return [];
            ensureProject();
            // Memoized per (location, meaning): the response marshals every
            // visible symbol (globals included — hundreds), and scope-manager
            // callers re-ask at the same location (e.g. once per constructor
            // parameter property). Snapshot-stable; cleared on overlay refresh.
            const start = location.getStart(sf);
            const end = location.getEnd(sf);
            const scopeKey = `${symCacheFileName(sf.fileName)}:${start}:${end}:${meaning}`;
            const memo = gen.symbolsInScopeCache.get(scopeKey);
            if (memo) return memo;
            let tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, location.kind, end);
            if (!tsgoNode) {
                // Scope anchor can be a token tsgo's index doesn't cover (EOF,
                // synthetic nodes). SourceFile scope still includes globals.
                tsgoNode = getTsgoSourceFile(sf.fileName);
            }
            if (tsgoNode) {
                const raw = project.checker.getSymbolsInScopeDedup(tsgoNode, meaning >>> 0) ?? [];
                hydrateScopeSymbolParents(objectRegistryOf(project.checker), raw);
                let result = raw.map(refineNavSymbol);
                // Host-bound overlays and Soft-P′ soft-bound open files: prefer
                // host binder locals so completion sortText uses === sourceFile.
                if (isHostParsedSourceFile(sf)) {
                    result = mergeHostLocalScopeSymbols(result, location, meaning).map(sym =>
                        gen.refinedSymBySym.has(sym) ? sym : refineNavSymbol(sym),
                    );
                }
                // Stock never puts module-default / re-export aliases into scope;
                // filtering them restores the `default` keyword completion slot.
                result = result.filter((sym: any) => !isStolenDefaultKeywordScopeSymbol(sym));
                gen.symbolsInScopeCache.set(scopeKey, result);
                return result;
            }
            // Genuine host-only virtual files have no tsgo mirror; walk host
            // bindSourceFile locals/exports (no lib globals — tsgo unavailable).
            if (sf.__tnbHostBound) {
                return getHostSymbolsInScope(location, meaning).map(refineNavSymbol);
            }
            return [];
        },
        getExportSpecifierLocalTargetSymbol(node: any): any {
            if (!node) return undefined;
            ensureProject();
            const sf = node.getSourceFile?.();
            if (!sf) return undefined;
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, node.getStart(sf), node.kind, node.getEnd(sf));
            if (!tsgoNode) return undefined;
            try {
                return refineNavSymbol(project.checker.getExportSpecifierLocalTargetSymbol(tsgoNode));
            } catch { return undefined; }
        },
        getShorthandAssignmentValueSymbol(node: any): any {
            if (!node) return undefined;
            if (node.kind === SyntaxKind.ShorthandPropertyAssignment) {
                const sf = node.getSourceFile?.();
                const nameNode = node.name;
                if (sf?.__tnbHostBound && nameNode) {
                    const name = String(nameNode.text ?? nameNode.escapedName);
                    let sym = resolveEntityNameOnHostBoundAst(
                        name,
                        node,
                        SymbolFlags.Value | SymbolFlags.Alias,
                    );
                    if (!sym || ((sym.flags & SymbolFlags.Property)
                        && !(sym.flags & (SymbolFlags.FunctionScopedVariable | SymbolFlags.BlockScopedVariable)))) {
                        const decl = findHostModuleScopedDeclaration(sf, name);
                        if (decl?.symbol) sym = decl.symbol;
                    }
                    if (sym) {
                        const rpcSym = resolveRpcSymbol(sym);
                        // Same as getSymbolAtLocation host-first: must canonicalize
                        // to host binder identity so findAllReferences search.includes
                        // matches getRootSymbols/refineNavSymbol results.
                        const refined = refineNavSymbol(rpcSym ?? sym);
                        if (_traceSymEnabled) {
                            traceSym(
                                `getShorthandAssignmentValueSymbol path=host-fast source=${rpcSym ? "rpc-canonical" : "host-only"} `
                                + `sym=${traceSymSymbol(refined)}`,
                            );
                        }
                        return refined;
                    }
                    traceSym("getShorthandAssignmentValueSymbol path=host-fast sym=undefined");
                }
            }
            ensureProject();
            const sf = node.getSourceFile?.();
            if (!sf) return undefined;
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, node.getStart(sf), node.kind, node.getEnd(sf));
            if (!tsgoNode) return undefined;
            try {
                const rpcSym = refineNavSymbol(project.checker.getShorthandAssignmentValueSymbol(tsgoNode));
                if (_traceSymEnabled) traceSym(`getShorthandAssignmentValueSymbol path=rpc sym=${traceSymSymbol(rpcSym)}`);
                return rpcSym;
            } catch { return undefined; }
        },
        getAliasedSymbol(symbol: any): any {
            ensureProject();
            if (!symbol) return symbol;
            const SF = sync.SymbolFlags;
            if (!(symbol.flags & SF.Alias)) {
                return refineNavSymbol(symbol);
            }
            try {
                return refineNavSymbol(
                    resolveHostAliasedSymbol(rpc().getAliasedSymbol(symbol) ?? resolveHostAliasedSymbol(symbol)),
                );
            } catch {
                return refineNavSymbol(resolveHostAliasedSymbol(symbol));
            }
        },
        getImmediateAliasedSymbol(symbol: any): any {
            ensureProject();
            if (!symbol) return symbol;
            const SF = sync.SymbolFlags;
            if (!(symbol.flags & SF.Alias)) return refineNavSymbol(symbol);
            try {
                const target = rpc().getImmediateAliasedSymbol(symbol);
                if (target) return refineNavSymbol(target);
            } catch { /* fall through to host binder target */ }
            const target = symbol.target;
            // Stock never echoes the input alias back: an unresolvable alias
            // yields undefined (issue #18 shape). Returning `symbol` here
            // makes alias-chain walks non-terminating (issue #27).
            return target && target !== symbol ? refineNavSymbol(target) : undefined;
        },
        tryGetMemberInModuleExports(memberName: any, moduleSymbol: any): any {
            return tryGetMemberInModuleExportsImpl(memberName, moduleSymbol);
        },
        tryGetMemberInModuleExportsAndProperties(memberName: any, moduleSymbol: any): any {
            return tryGetMemberInModuleExportsAndPropertiesImpl(memberName, moduleSymbol);
        },
        // Completion details match this result against the batch export map by
        // object identity; navigation remapping would replace the registry symbol.
        getExportForCompletionEntryData(exportName: any, moduleSymbol: any): any {
            return exportName === InternalSymbolName.ExportEquals
                ? resolveExternalModuleSymbolImpl(moduleSymbol)
                : getMemberInModuleExportsAndPropertiesRaw(exportName, moduleSymbol);
        },
        resolveExternalModuleSymbol(moduleSymbol: any): any {
            return refineNavSymbol(resolveExternalModuleSymbolImpl(moduleSymbol));
        },
        // Merging is a TS-specific concern; tsgo symbols are already merged.
        getMergedSymbol: (s: any) => s,
        getSymbolFlags(symbol: any, excludeLocalMeanings?: boolean): number {
            return getSymbolFlagsImpl(symbol, excludeLocalMeanings);
        },
        // ── Intrinsic-symbol predicates ──
        // Rename (getSymbolKind), symbolDisplay, exportInfoMap and
        // suggestionDiagnostics probe these. The sync client answers them as
        // local id compares against the checker's cached intrinsic symbols;
        // rpc() resolves host symbols first, and a symbol with no tsgo
        // counterpart can never be a checker intrinsic (facade → undefined).
        isUndefinedSymbol(symbol: any): boolean {
            if (!symbol) return false;
            ensureProject();
            try { return !!rpc().isUndefinedSymbol(symbol); } catch { return false; }
        },
        isArgumentsSymbol(symbol: any): boolean {
            if (!symbol) return false;
            ensureProject();
            try { return !!rpc().isArgumentsSymbol(symbol); } catch { return false; }
        },
        isUnknownSymbol(symbol: any): boolean {
            if (!symbol) return false;
            ensureProject();
            try { return !!rpc().isUnknownSymbol(symbol); } catch { return false; }
        },
        // goToDefinition → isDefinitionVisible → DefinitionInfo.isLocal.
        // Kind-mismatched fallback hits from findTsgoNodeAtPosition would
        // yield a wrong verdict, so require an exact node mapping; unmapped
        // (host-only) declarations report not-visible, matching the stock
        // default for unknown declarations.
        isDeclarationVisible(declaration: any): boolean {
            if (!declaration) return false;
            const sf = declaration.getSourceFile?.();
            if (!sf?.fileName) return false;
            let start: number | undefined;
            let end: number | undefined;
            try {
                start = declaration.getStart(sf);
                end = declaration.getEnd(sf);
            } catch { return false; }
            if (typeof start !== "number") return false;
            ensureProject();
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, declaration.kind, end);
            if (!tsgoNode || tsgoNode.kind !== declaration.kind) return false;
            try { return !!project.checker.isDeclarationVisible(tsgoNode); } catch { return false; }
        },
        // Completions property filtering (addTypeProperties, and the export list of a
        // namespace). Each list is one round trip: completion details recomputes the whole
        // member list per request, and a per-member RPC made that 1.7k-3k round trips on a
        // large module or interface. Fallbacks keep the members: dropping them empties the
        // completion list, while the predicate only exists to hide inaccessible
        // (private/protected) members — a rare miss is cosmetic, an empty list is broken.
        filterValidPropertyAccessesForCompletions(node: any, type: any, properties: readonly any[]): any[] {
            if (!node || !type) return [];
            const tsgoNode = tsgoPropertyAccessNode(node);
            if (!tsgoNode) return [...properties];
            const rpcSyms = properties.map(resolveRpcSymbol);
            let valid: boolean[];
            try {
                valid = project.checker.areValidPropertyAccessesForCompletions(tsgoNode, type, rpcSyms.filter(Boolean));
            } catch { return [...properties]; }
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
            const sf = node.getSourceFile?.();
            if (!sf?.fileName) return undefined;
            let start: number | undefined;
            let end: number | undefined;
            try {
                start = node.getStart(sf);
                end = node.getEnd(sf);
            } catch { return undefined; }
            if (typeof start !== "number") return undefined;
            ensureProject();
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, node.kind, end);
            if (!tsgoNode) return undefined;
            const t = project.checker.getTypeArgumentConstraint(tsgoNode);
            if (t) fixupType(t);
            return t;
        },
        // Import/export clause completions — module exports + export= properties.
        getExportsAndPropertiesOfModule(moduleSymbol: any): readonly any[] {
            if (!moduleSymbol) return [];
            ensureProject();
            const rpcSym = resolveRpcSymbol(moduleSymbol) ?? (isTsgoBridgeSymbol(moduleSymbol) ? moduleSymbol : undefined);
            if (!rpcSym) return [];
            return project.checker.getExportsAndPropertiesOfModule(rpcSym) ?? [];
        },
        // JSX intrinsic tag name completions (`<di`).
        getJsxIntrinsicTagNamesAt(location: any): readonly any[] {
            if (!location) return [];
            const sf = location.getSourceFile?.();
            if (!sf?.fileName) return [];
            let start: number | undefined;
            let end: number | undefined;
            try {
                start = location.getStart(sf);
                end = location.getEnd(sf);
            } catch { return []; }
            if (typeof start !== "number") return [];
            ensureProject();
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, location.kind, end);
            if (!tsgoNode) return [];
            return project.checker.getJsxIntrinsicTagNamesAt(tsgoNode) ?? [];
        },
        // Object-literal completion filtering for private/protected members.
        isPropertyAccessible(node: any, isSuper: boolean, isWrite: boolean, containingType: any, property: any): boolean {
            if (!node || !containingType || !property) return false;
            const sf = node.getSourceFile?.();
            if (!sf?.fileName) return true;
            let start: number | undefined;
            let end: number | undefined;
            try {
                start = node.getStart(sf);
                end = node.getEnd(sf);
            } catch { return true; }
            if (typeof start !== "number") return true;
            ensureProject();
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, node.kind, end);
            if (!tsgoNode || tsgoNode.kind !== node.kind) return true;
            const rpcSym = resolveRpcSymbol(property);
            if (!rpcSym) return true;
            try {
                return !!project.checker.isPropertyAccessible(tsgoNode, !!isSuper, !!isWrite, containingType, rpcSym);
            } catch { return true; }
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
            const rpcSym = resolveRpcSymbol(symbol) ?? (isTsgoBridgeSymbol(symbol) ? symbol : undefined);
            if (!rpcSym) return undefined;
            // LS passes the dot token as enclosing for `a.` completions; the
            // tsgo node index has no dot entry. mapHostEnclosingToTsgo falls
            // back to the innermost node containing the position (the
            // PropertyAccessExpression) so the scope walk matches stock's
            // parent-chain walk instead of degrading to globals-only.
            const tsgoEnclosing = mapHostEnclosingToTsgo(enclosingDeclaration);
            return project.checker.getAccessibleSymbolChain(rpcSym, tsgoEnclosing, meaning >>> 0, !!useOnlyExternalAliasing);
        },
        // Call-argument contextual type (object-literal member completions).
        getContextualTypeForArgumentAtIndex(callTarget: any, argIndex: number): any {
            if (!callTarget) return undefined;
            const sf = callTarget.getSourceFile?.();
            if (!sf?.fileName) return undefined;
            let start: number | undefined;
            let end: number | undefined;
            try {
                start = callTarget.getStart(sf);
                end = callTarget.getEnd(sf);
            } catch { return undefined; }
            if (typeof start !== "number") return undefined;
            ensureProject();
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, callTarget.kind, end);
            if (!tsgoNode) return undefined;
            const t = project.checker.getContextualTypeForArgumentAtIndex(tsgoNode, argIndex);
            if (t) fixupType(t);
            return t;
        },
        // JSX attribute value contextual type. Go has no contextFlags; LS omits flags.
        getContextualTypeForJsxAttribute(attribute: any, _contextFlags?: number): any {
            if (!attribute) return undefined;
            const sf = attribute.getSourceFile?.();
            if (!sf?.fileName) return undefined;
            let start: number | undefined;
            let end: number | undefined;
            try {
                start = attribute.getStart(sf);
                end = attribute.getEnd(sf);
            } catch { return undefined; }
            if (typeof start !== "number") return undefined;
            ensureProject();
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, attribute.kind, end);
            if (!tsgoNode) return undefined;
            const t = project.checker.getContextualTypeForJsxAttribute(tsgoNode);
            if (t) fixupType(t);
            return t;
        },
        // Property-access validity by name (distinct from isValidPropertyAccessForCompletions),
        // one round trip per list like filterValidPropertyAccessesForCompletions.
        filterValidPropertyAccesses(node: any, symbols: readonly any[]): any[] {
            if (!node) return [];
            const tsgoNode = tsgoPropertyAccessNode(node);
            if (!tsgoNode) return [...symbols];
            let valid: boolean[];
            try {
                valid = project.checker.areValidPropertyAccesses(tsgoNode, symbols.map(s => s.name));
            } catch { return [...symbols]; }
            return symbols.filter((_, i) => valid[i]);
        },
        isValidPropertyAccess(node: any, propertyName: string): boolean {
            return typeof propertyName === "string" && adapter.filterValidPropertyAccesses(node, [{ name: propertyName }]).length === 1;
        },
        // String-literal argument completions — candidate signatures.
        getCandidateSignaturesForStringLiteralCompletions(call: any, editingArgument: any): readonly any[] {
            if (!call || !editingArgument) return [];
            const sf = call.getSourceFile?.();
            if (!sf?.fileName) return [];
            let callStart: number | undefined;
            let callEnd: number | undefined;
            let argStart: number | undefined;
            let argEnd: number | undefined;
            try {
                callStart = call.getStart(sf);
                callEnd = call.getEnd(sf);
                const argSf = editingArgument.getSourceFile?.() ?? sf;
                argStart = editingArgument.getStart(argSf);
                argEnd = editingArgument.getEnd(argSf);
            } catch { return []; }
            if (typeof callStart !== "number" || typeof argStart !== "number") return [];
            ensureProject();
            const tsgoCall = findTsgoNodeAtPosition(sf.fileName, callStart, call.kind, callEnd);
            const argSf = editingArgument.getSourceFile?.() ?? sf;
            const tsgoArg = findTsgoNodeAtPosition(argSf.fileName, argStart, editingArgument.kind, argEnd);
            if (!tsgoCall || !tsgoArg) return [];
            return project.checker.getCandidateSignaturesForStringLiteralCompletions(tsgoCall, tsgoArg) ?? [];
        },
        // Parameter-property dual symbols (references / codefixes).
        getSymbolsOfParameterPropertyDeclaration(parameter: any, parameterName: string): readonly any[] {
            if (!parameter || typeof parameterName !== "string") return [];
            const sf = parameter.getSourceFile?.();
            if (!sf?.fileName) return [];
            let start: number | undefined;
            let end: number | undefined;
            try {
                start = parameter.getStart(sf);
                end = parameter.getEnd(sf);
            } catch { return []; }
            if (typeof start !== "number") return [];
            ensureProject();
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, parameter.kind, end);
            if (!tsgoNode) return [];
            // The engine names the pair from the declaration itself.
            const { parameter: parameterSymbol, property } = project.checker.getSymbolsOfParameterPropertyDeclaration(tsgoNode);
            return [parameterSymbol, property];
        },
        // Completions (`this.` member lists, #8811): type of `this` at a node.
        tryGetThisTypeAt(node: any, includeGlobalThis: boolean = true, container?: any): any {
            if (!node) return undefined;
            const sf = node.getSourceFile?.();
            if (!sf?.fileName) return undefined;
            let start: number | undefined;
            let end: number | undefined;
            try {
                start = node.getStart(sf);
                end = node.getEnd(sf);
            } catch { return undefined; }
            if (typeof start !== "number") return undefined;
            ensureProject();
            const tsgoNode = findTsgoNodeAtPosition(sf.fileName, start, node.kind, end);
            if (!tsgoNode) return undefined;
            let tsgoContainer: any;
            if (container) {
                const csf = container.getSourceFile?.();
                if (csf?.fileName) {
                    try {
                        const mapped = findTsgoNodeAtPosition(csf.fileName, container.getStart(csf), container.kind, container.getEnd(csf));
                        if (mapped && mapped.kind === container.kind) tsgoContainer = mapped;
                    } catch { /* container is advisory; fall back to tsgo's own container walk */ }
                }
            }
            try {
                const t = project.checker.tryGetThisTypeAt(tsgoNode, includeGlobalThis, tsgoContainer);
                if (t) fixupType(t);
                return t ?? undefined;
            } catch { return undefined; }
        },
        getRootSymbols(symbol: any): any[] {
            if (!symbol) return [];
            ensureProject();
            // Stock: getImmediateRootSymbols returns undefined for non-Transient
            // (Alias included) → [symbol] by identity. Transient (mapped/union
            // synthetic) walks. Bridge: FFI only when flags need tsgo-side walk —
            // Transient always, Alias always (aliased/root resolution).
            // Non-Transient|Alias: skip FFI; still Soft-P′+S′ via refineNavSymbol
            // (bare ensureExportedSymbolModuleParent alone dropped Soft-P′).
            const flags = (symbol.flags ?? 0) as number;
            if (!(flags & (SymbolFlags.Transient | SymbolFlags.Alias))) {
                return [refineNavSymbol(symbol)];
            }
            let roots: readonly any[] | undefined;
            try {
                roots = rpc().getRootSymbols(symbol);
            } catch { /* unresolvable → own root */ }
            return (roots?.length ? [...roots] : [symbol]).map(refineNavSymbol);
        },
        // Stock: getMergedSymbol(symbol.exportSymbol || symbol). Bridge symbols
        // carry exportSymbol as a lazy id resolved via Symbol.getExportSymbol();
        // host-bound symbols expose exportSymbol directly.
        getExportSymbolOfSymbol(symbol: any): any {
            if (!symbol) return symbol;
            if (typeof symbol.getExportSymbol === "function") {
                try {
                    return refineNavSymbol(symbol.getExportSymbol());
                } catch { /* fall through to exportSymbol field */ }
            }
            const exportSym = symbol.exportSymbol;
            return refineNavSymbol(exportSym && exportSym !== symbol ? exportSym : symbol);
        },
        // tsgo bridge-specific symbol RPCs (no stock TS counterpart, no host
        // callers today). Covered explicitly so the unknown-method forward
        // below stays symbol-free by construction.
        getReferencesToSymbolInFile(file: any, symbol: any): any[] {
            ensureProject();
            try { return rpc().getReferencesToSymbolInFile(file, symbol) ?? []; } catch { return []; }
        },
        getMemberInModuleExports(symbol: any, name: string): any {
            ensureProject();
            try { return refineNavSymbol(rpc().getMemberInModuleExports(symbol, name)); } catch { return undefined; }
        },
        // Emit resolver — the lint path doesn't emit; return a minimal
        // stub if code reads properties off it.
        getEmitResolver: () => ({ getExternalModuleIndicator: () => false }),
        resolveName(name: string, location: any, meaning: number, excludeGlobals?: boolean): any {
            ensureProject();
            let tsgoLocation: any = undefined;
            if (location && typeof location.getStart === "function") {
                const sf = location.kind === SyntaxKind.SourceFile
                    ? location
                    : location.getSourceFile?.();
                if (sf?.fileName) {
                    // SourceFile scopes must map to the tsgo SourceFile root — a
                    // positional deepest-node hit at 0 can land inside the first
                    // statement and make resolveName see nested locals (extract
                    // free-var falsely treats parameters as in global scope).
                    if (location.kind === SyntaxKind.SourceFile) {
                        tsgoLocation = getTsgoSourceFile(sf.fileName) ?? undefined;
                    }
                    else {
                        tsgoLocation = findTsgoNodeAtPosition(
                            sf.fileName,
                            location.getStart(sf),
                            location.kind,
                            location.getEnd(sf),
                        );
                    }
                }
            }
            if (tsgoLocation) {
                try {
                    const sym = project.checker.resolveName(name, meaning >>> 0, tsgoLocation, excludeGlobals);
                    if (sym) {
                        const refined = refineNavSymbol(sym);
                        if (_traceSymEnabled) {
                            traceSym(
                                `resolveName name=${JSON.stringify(name)} meaning=${meaning >>> 0} `
                                + `locKind=${traceSymKind(location?.kind)} tsgoKind=${traceSymKind(tsgoLocation?.kind)} `
                                + `→ ${traceSymSymbol(refined)}`,
                            );
                        }
                        return refined;
                    }
                } catch {
                    // fall through to host-bound AST
                }
            }
            if (!tsgoLocation && location == null) {
                // Stock resolveName with an undefined location skips the scope
                // walk and falls straight to the globals table. tsgo's
                // resolveName with a nil node does the same — route it there
                // instead of the host fallback, which can only see host-bound
                // scopes. (typeDefinition enrichment: the
                // getFirstTypeArgumentDefinitions unwrap gate compares
                // resolveName's result against type.target.symbol / the type's
                // aliasSymbol — lib globals like Array/Readonly/Promise.)
                try {
                    const sym = project.checker.resolveName(name, meaning >>> 0, undefined, excludeGlobals);
                    if (sym) {
                        const refined = refineNavSymbol(sym);
                        if (_traceSymEnabled) {
                            traceSym(
                                `resolveName name=${JSON.stringify(name)} meaning=${meaning >>> 0} `
                                + `loc=none → ${traceSymSymbol(refined)} (global)`,
                            );
                        }
                        return refined;
                    }
                } catch {
                    // fall through to host-bound AST
                }
            }
            // Host lexical resolve (file/block scopes) — mirrors stock when the
            // Go location map is missing or returns nothing visible.
            const hostSym = location?.getSourceFile?.()?.__tnbHostBound
                ? resolveEntityNameOnHostBoundAst(String(name), location, meaning >>> 0)
                : resolveNameOnHostBoundAst(name, location);
            const hostResolved = refineNavSymbol(hostSym ?? undefined);
            if (_traceSymEnabled) {
                traceSym(
                    `resolveName name=${JSON.stringify(name)} meaning=${meaning >>> 0} `
                    + `locKind=${traceSymKind(location?.kind)} tsgoKind=${traceSymKind(tsgoLocation?.kind)} `
                    + `→ ${traceSymSymbol(hostResolved)} (host-fallback)`,
                );
            }
            return hostResolved;
        },

        // ── Counts (for getProgramDiagnostics etc.) ──
        getNodeCount: () => 0,
        getIdentifierCount: () => 0,
        getSymbolCount: () => 0,
        getTypeCount: () => 0,
        getInstantiationCount: () => 0,
        getRelationCacheSizes: () => ({ assignable: 0, identity: 0, subtype: 0, strictSubtype: 0 }),

        // Stock TypeChecker: callback receives the checker proxy (see checker.ts).
        // Vue references → getQuickInfoAtPosition → SymbolDisplay uses this API.
        runWithCancellationToken(_token: any, callback: (checker: any) => any): any {
            return callback(checkerProxyRef);
        },
    };

    // Proxy: unknown methods → forward to native checker when present, else throw
    // so missing adapter coverage fails loudly instead of returning undefined.
    ensureProject();

    const wrapCheckerCall = <T extends (...args: any[]) => any>(fn: T): T => {
        return ((...args: any[]) => {
            _checkerQueryDepth++;
            pushActiveProject(project);
            try {
                return fn(...args);
            } finally {
                popActiveProject();
                _checkerQueryDepth--;
            }
        }) as T;
    };

    checkerProxyRef = new Proxy(adapter, {
        get(target: any, prop: string | symbol, receiver: any) {
            if (prop in target) {
                const val = Reflect.get(target, prop, receiver);
                if (typeof val === "function") return wrapCheckerCall(val.bind(target));
                return val;
            }
            if (typeof prop !== "string") return undefined;
            ensureProject();
            const forward = (project.checker as any)[prop];
            if (typeof forward === "function") {
                // Direct forward — symbol-free by construction. Every tsgo
                // checker method that accepts a Symbol argument is covered by
                // an explicit adapter method above that routes through rpc();
                // what reaches here are node/type/signature queries, which
                // must not pay the facade's per-call argument scan (the
                // checker hot path during whole-program lint).
                return wrapCheckerCall(forward.bind(project.checker));
            }
            // Missing on both adapter and native checker — throw instead of
            // silently returning undefined (which hid quick-fix gaps like
            // getSymbolFlags / tryGetMemberInModuleExportsAndProperties).
            return (..._args: any[]) => {
                traceThrow("TypeChecker", prop);
                throw new Error(`tsgoChecker: TypeChecker.${prop} is not implemented in the tsgo adapter`);
            };
        },
        has(target: any, p) { return p in target; },
    });
    // Stash on the tsgo project so module-level prototype hooks route
    // stock-API calls on wire objects to this checker without capturing its
    // generation scope (checkerForBridgeObject). Island-internal: the proxy
    // closes over the adapter, which closes over this project.
    (project as TnbFacadeProject).__tnbTypeChecker = checkerProxyRef;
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
//   "throw"   — implemented by neither; the proxy throws
//               "not implemented in the tsgo adapter" at the call site.
//               Never downgrade a "throw" to a silent no-op — implement it
//               (adapter and/or Go RPC) and reclassify.
//
// This table is documentation plus a compile aid; the runtime source of truth
// remains the adapter object and the proxy in createTsgoCheckerAdapter.
type TnbCheckerCoverage = "adapter" | "tsgo" | "throw";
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
    isContextSensitive: "tsgo",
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
    getTypePredicateOfSignature: "tsgo",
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

// ── Program adapter coverage (compile-time guard) ──
//   "adapter" — explicit thinProgram implementation with real/stock-parity behavior.
//   "stub"    — audited vestigial: the state is tsgo-owned (or never populated
//               on a tsgo-backed program) and no TNB JS path consults it. Every
//               "stub" entry carries an inline justification below and a fuller
//               comment at the implementation site.
//   "throw"   — must not be called on supported paths; proxy throws if missing.
type TnbProgramCoverage = "adapter" | "stub" | "throw";
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _tnbProgramCoverage = {
    getCompilerOptions: "adapter",
    getSourceFile: "adapter",
    getSourceFileByPath: "adapter",
    getCurrentDirectory: "adapter",
    getRootFileNames: "adapter",
    getSourceFiles: "adapter",
    getMissingFilePaths: "adapter",
    // Vestigial: resolution happens in Go; JS consumers pass this only as an
    // optional memo cache (undefined recomputes).
    getModuleResolutionCache: "stub",
    // Vestigial: stock's creation-pipeline lookup; TNB file lookups go through
    // getSourceFile(ByPath), and filling it would materialize every SourceFile.
    getFilesByNameMap: "stub",
    resolvedModules: "adapter",
    resolvedTypeReferenceDirectiveNames: "adapter",
    getResolvedModule: "adapter",
    getResolvedModuleFromModuleSpecifier: "adapter",
    getResolvedTypeReferenceDirective: "adapter",
    getResolvedTypeReferenceDirectiveFromTypeReferenceDirective: "adapter",
    forEachResolvedModule: "adapter",
    forEachResolvedTypeReferenceDirective: "adapter",
    emit: "adapter",
    getOptionsDiagnostics: "adapter",
    getGlobalDiagnostics: "adapter",
    getSyntacticDiagnostics: "adapter",
    getSemanticDiagnostics: "adapter",
    getDeclarationDiagnostics: "adapter",
    getConfigFileParsingDiagnostics: "adapter",
    getSuggestionDiagnostics: "adapter",
    getBindAndCheckDiagnostics: "adapter",
    getProgramDiagnostics: "adapter",
    getTypeChecker: "adapter",
    getCommonSourceDirectory: "adapter",
    // Vestigial: no JS-side bind/check diagnostic cache exists (Go owns
    // diagnostics); undefined is the truthful cache-miss.
    getCachedSemanticDiagnostics: "stub",
    getClassifiableNames: "adapter",
    getNodeCount: "adapter",
    getIdentifierCount: "adapter",
    getSymbolCount: "adapter",
    getTypeCount: "adapter",
    getInstantiationCount: "adapter",
    getRelationCacheSizes: "adapter",
    // Vestigial: Go surfaces processing diagnostics via its diagnostics RPCs;
    // the JS preprocessing container is empty by construction.
    getFileProcessingDiagnostics: "stub",
    getAutomaticTypeDirectiveNames: "adapter",
    getAutomaticTypeDirectiveResolutions: "adapter",
    isSourceFileFromExternalLibrary: "adapter",
    isSourceFileDefaultLibrary: "adapter",
    getModeForUsageLocation: "adapter",
    getModeForResolutionAtIndex: "adapter",
    getDefaultResolutionModeForFile: "adapter",
    getImpliedNodeFormatForEmit: "adapter",
    getEmitModuleFormatOfFile: "adapter",
    shouldTransformImportCall: "adapter",
    structureIsReused: "adapter",
    getSourceFileFromReference: "adapter",
    getLibFileFromReference: "adapter",
    // Vestigial: only stock's structure-reuse path reads it back.
    sourceFileToPackageName: "stub",
    // Vestigial: thin file sets carry no redirects (LS never redirects, thin
    // SourceFiles never carry redirectInfo) — empty is truthful.
    redirectTargetsMap: "stub",
    usesUriStyleNodeCoreModules: "adapter",
    // Vestigial: stock's lib-resolution cache for structure reuse; tsgo owns
    // reuse, and getLibFileFromReference resolves libs directly.
    resolvedLibReferences: "stub",
    getProgramDiagnosticsContainer: "adapter",
    // Vestigial: only feeds typesPackageExists/packageBundlesTypes.
    getCurrentPackagesMap: "stub",
    isEmittedFile: "adapter",
    getFileIncludeReasons: "adapter",
    useCaseSensitiveFileNames: "adapter",
    getCanonicalFileName: "adapter",
    getProjectReferences: "adapter",
    // Vestigial: references are resolved by the tsgo session/build
    // orchestrator; no JS-side ResolvedProjectReference objects exist (the
    // AutoImportProvider synthesizes its own from the host project).
    getResolvedProjectReferences: "stub",
    // Vestigial: no redirects in thin file sets (see redirectTargetsMap).
    getRedirectFromSourceFile: "stub",
    // Vestigial: nothing to iterate while getResolvedProjectReferences is.
    forEachResolvedProjectReference: "stub",
    getResolvedProjectReferenceByPath: "stub",
    getRedirectFromOutput: "stub",
    isSourceOfProjectReferenceRedirect: "stub",
    getCompilerOptionsForFile: "adapter",
    getBuildInfo: "adapter",
    emitBuildInfo: "adapter",
    fileExists: "adapter",
    directoryExists: "adapter",
    readFile: "adapter",
    realpath: "adapter",
    getSymlinkCache: "adapter",
    getModuleSpecifierCache: "adapter",
    getPackageJsonInfoCache: "adapter",
    getGlobalTypingsCacheLocation: "adapter",
    getNearestAncestorDirectoryWithPackageJson: "adapter",
    trace: "adapter",
    writeFile: "adapter",
    getEmitSyntaxForUsageLocation: "adapter",
    // Vestigial: only the stock checker's module-not-found elaboration reads
    // these; TNB diagnostics are Go-produced.
    typesPackageExists: "stub",
    packageBundlesTypes: "stub",
} as const satisfies Record<keyof Program, TnbProgramCoverage>;
