// Process-global bridge state. lib/typescript.js and lib/_tsc.js each bundle
// their own copy of the tsgo modules; everything the two copies must share
// (the NAPI addon, the session, per-process caches) hangs off one globalThis
// slot.

import type * as TsgoSync from "../../../vendor/native-preview/dist/api/sync/api.js";
import type { BridgeClient } from "./tsgoTransport.js";

const TNB_BRIDGE_STATE_KEY = Symbol.for("typescript-native-bridge.bridgeState");

/** A file on disk as Go last read it (_diskStampByFile). */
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

export type TnbBridgeProcessState = {
    bridgeAddon?: any;
    sync?: typeof TsgoSync;
    bridgeFns?: any;
    client?: BridgeClient;
    api?: TsgoSync.API<true>;
    useCaseSensitive?: boolean;
    version?: string;
    debugAnnounced?: boolean;
    /** tsgo Project per resolved tsconfig path. Projects are snapshots of the
     * process-wide bridge session, so a per-bundle cache would let the two
     * bundles hold diverging Project snapshots for the same tsconfig. */
    projectCache?: Map<string, TsgoSync.Project>;
    /** Routing target for the NodeHandle/Symbol/Signature prototype hooks.
     * The native-preview prototypes are process-global (shared require cache),
     * so the project ref those hooks consult must be process-global too. */
    currentProjectRef?: { project: TsgoSync.Project | undefined };
    /** RemoteNode prototype kind getters are wrapped exactly once per process —
     * a second wrap would remap SyntaxKind values twice. */
    kindRemapApplied?: boolean;
    /** ProjectObjectRegistry.getOrCreateSignature is wrapped exactly once per
     * process — a second wrap would remap SignatureFlags values twice. */
    sigFlagsRemapApplied?: boolean;
    /** Registry getOrCreateType/getOrCreateSymbol are wrapped exactly once per
     * process — the wrap converts raw nested wire handles to lazy accessors,
     * and a second wrap would bury the first one's memoized reads. */
    wireShapeWrapApplied?: boolean;
    /** NodeHandle.prototype hooks are installed exactly once per process —
     * the prototype is shared across lib/typescript.js and lib/_tsc.js bundles. */
    nodeHandlePatched?: boolean;
    /** Bundle Type/Symbol/Signature prototype hooks are installed exactly
     * once per process, never once per program generation: a hook closure
     * defined inside a generation's createTsgoChecker scope pins that whole
     * generation island (V8 keeps a closure's entire defining context
     * alive), and a re-install that wraps the previous hook chains one
     * island per generation. The hooks live at module scope and route to
     * the live checker through project.__tnbTypeChecker. */
    typeProtoPatched?: boolean;
    symbolProtoPatched?: boolean;
    signatureProtoPatched?: boolean;
    /** RemoteNode.prototype getChildren for LS token walks (findAllReferences/rename). */
    remoteNodeTraversalPatched?: boolean;
    /** SignalExit bypass listeners installed exactly once per process. */
    signalExitBypassInstalled?: boolean;
    /** Host text last pushed to the (process-wide) tsgo session per file. */
    syncedOverlayContentByFile?: Map<string, string>;
    /** Delta-push count per file the bridge session has applied. */
    syncedOverlayVersionByFile?: Map<string, number>;
    /** The options that the bridge session holds for a referenced project, by its config. */
    syncedReferenceOptions?: Map<string, object>;
    /** Host edit deltas (ScriptInfo.editContent) awaiting the next overlay sync. */
    pendingOverlayEditsByFile?: Map<string, { start: number; deleteLength: number; insertText: string }[]>;
    /** Files an external-change signal fired on since the last overlay
     * collect (see _pendingExternalChangePaths) — the collect drains this into
     * updateSnapshot fileChanges.changed/deleted / overlay pushes (issue #49). */
    pendingExternalChangePaths?: Set<string>;
    /** Paths created under a directory Go's program build found missing (see
     * _pendingCreatedPaths) — drained into updateSnapshot fileChanges.created. */
    pendingCreatedPaths?: Set<string>;
    /** Go reads every file again at the next overlay collect (see tnbNoteEveryFileMayHaveChanged). */
    everyFileMayHaveChanged?: true;
    /** Disk stamp per file Go serves from disk, for direct createProgram
     * programs (see _diskStampByFile). */
    diskStampByFile?: Map<string, DiskStamp>;
    /** Counts the moves of those stamps. */
    diskStampMoves?: number;
    /** Solution-build (tsc -b / vue-tsc -b) active-project tracker. The build
     * orchestrator finishes each project completely before the next program is
     * created, so the previously opened tsgo project can be closed when the
     * next one opens — keeping the tsgo session's open project/file set O(1)
     * instead of O(#projects built so far). */
    buildModeRef?: { active?: TnbActiveBuildProject };
    /** The programs that the language services of this process hold now: a project of Go is closed with
     * the last one of its config (closeProject). Held weakly: a service can go without a `dispose`. */
    servicePrograms?: Set<{ deref(): TnbServiceProgram | undefined; }>;
};

export type TnbServiceProgram = {
    overlayHostCtx: { configFilePath: string; };
    /** Files whose text the service's host gave. */
    ownTextFiles: ReadonlySet<string>;
};

/** One solution-build project currently open in the tsgo session. */
export type TnbActiveBuildProject = {
    configFilePath: string;
    /** Files opened (with or without content) in tsgo for this project. */
    openedFiles: Set<string>;
};

export function tnbBridgeProcessState(): TnbBridgeProcessState {
    const g = globalThis as any;
    if (!g[TNB_BRIDGE_STATE_KEY]) g[TNB_BRIDGE_STATE_KEY] = {};
    return g[TNB_BRIDGE_STATE_KEY];
}
