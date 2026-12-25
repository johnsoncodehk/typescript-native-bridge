// Host↔tsgo lib path helpers. Under noembed, tsgo reads packageRoot/lib from
// disk (handed over via the bridge's setLibPath); toTsgoFileName is identity.
// bundled:/// helpers remain defensive.

/* eslint-disable @typescript-eslint/no-require-imports */

import { getNormalizedAbsolutePath, pathIsAbsolute } from "./_namespaces/ts.js";

const BUNDLED_LIB_PREFIX = "bundled:///libs/";

let _nodePath: typeof import("path") | undefined;
function nodePath(): typeof import("path") {
    return _nodePath ??= require("path");
}

export function getTnbPackageRoot(): string {
    return nodePath().resolve(__dirname, "..");
}

export function isBundledLibPath(fileName: string): boolean {
    return fileName.startsWith(BUNDLED_LIB_PREFIX);
}

export function bundledLibPathToHostPath(bundledPath: string): string {
    const libFile = bundledPath.slice(BUNDLED_LIB_PREFIX.length);
    // path.join would emit backslashes on Windows.
    return nodePath().join(getTnbPackageRoot(), "lib", libFile).replace(/\\/g, "/");
}

export function toHostFileName(fileName: string): string {
    return isBundledLibPath(fileName) ? bundledLibPathToHostPath(fileName) : fileName;
}

/**
 * THE Go→JS wire file-name boundary. Every file name decoded from a bridge
 * payload — JSON transport results, RemoteSourceFile blob strings, arena
 * records — must pass through here before entering the TS object graph, and
 * call sites never re-normalize: a decode path that forgets this call is how
 * the Windows path family bugs (drive-letter case, backslashes, bundled
 * specifiers) keep recurring. Wire contract: absolute forward-slash tsgo
 * paths (plus bundled:/// lib specifiers), so an already-normalized name
 * returns as-is — the hot decode loops allocate nothing per name.
 * Case folding for keys is a separate step (canonicalSourceFilePath);
 * JS→Go input resolution is resolveHostFileName.
 */
export function wireFileNameToHost(fileName: string): string {
    const mapped = toHostFileName(fileName);
    return mapped.indexOf("\\") === -1 ? mapped : mapped.replace(/\\/g, "/");
}

/** A name that a host gives, in the form that TypeScript has for it: absolute, with forward slashes. The case stays (canonicalSourceFilePath). */
export function resolveHostFileName(fileName: string, host?: { getCurrentDirectory?: () => string }): string {
    const name = toHostFileName(fileName);
    return getNormalizedAbsolutePath(name, pathIsAbsolute(name) ? undefined : host?.getCurrentDirectory?.() ?? process.cwd());
}

/** Identity under noembed — tsgo reads packageRoot/lib from disk (setLibPath handoff). */
export function toTsgoFileName(fileName: string): string {
    return fileName;
}

// Hot path: called per declaration during scope-symbol refinement. The libDir
// prefix is constant per process; compare case-insensitively because tsgo
// canonicalizes paths to lower case on case-insensitive file systems, and a
// case-sensitive prefix test silently disabled lib-file detection (and with it
// cross-snapshot retention of lib RemoteSourceFiles) for such paths.
let _libDirPrefixLower: string | undefined;
function getLibDirPrefixLower(): string {
    if (_libDirPrefixLower === undefined) {
        const path = require("path") as typeof import("path");
        // Forward-slash form — candidates arrive in stock/Go forward-slash
        // form; path.join + sep would emit backslashes on Windows.
        _libDirPrefixLower = (path.join(getTnbPackageRoot(), "lib") + "/").replace(/\\/g, "/").toLowerCase();
    }
    return _libDirPrefixLower;
}

export function isHostLibFile(fileName: string): boolean {
    if (isBundledLibPath(fileName)) return true;
    if (!/[/\\]lib\.(?:[^/\\]+\.)?d\.ts$/i.test(fileName)) return false;
    const candidate = fileName.replace(/\\/g, "/");
    const prefix = getLibDirPrefixLower();
    return candidate.length > prefix.length && candidate.slice(0, prefix.length).toLowerCase() === prefix;
}
