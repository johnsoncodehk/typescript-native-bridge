// Process-global bridge state. lib/typescript.js and lib/_tsc.js each bundle
// their own copy of the tsgo modules; everything the two copies must share
// (the NAPI addon, the session, per-process caches) hangs off one globalThis
// slot.

import type * as TsgoSync from "../../../vendor/native-preview/dist/api/sync/api.js";
import type { SessionRecord } from "./tsgoProgramRecord.js";
import type { BridgeClient } from "./tsgoTransport.js";

const TNB_BRIDGE_STATE_KEY = Symbol.for("typescript-native-bridge.bridgeState");

export type TnbBridgeProcessState = {
    bridgeAddon?: any;
    sync?: typeof TsgoSync;
    bridgeFns?: any;
    client?: BridgeClient;
    api?: TsgoSync.API<true>;
    useCaseSensitive?: boolean;
    version?: string;
    debugAnnounced?: boolean;
    /** What the adapter knows of the Go session (tsgoProgramRecord.ts). */
    session?: SessionRecord;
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
};

export function tnbBridgeProcessState(): TnbBridgeProcessState {
    const g = globalThis as any;
    if (!g[TNB_BRIDGE_STATE_KEY]) g[TNB_BRIDGE_STATE_KEY] = {};
    return g[TNB_BRIDGE_STATE_KEY];
}
