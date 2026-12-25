// Whether a CompilerHost's files are the ones on disk.
//
// TypeScript 7 reads a file from disk itself, faster than a host could give it. A host can have another text for it: a linter
// has the text that is typed, a plugin of a framework has TypeScript for a file that is none. Stock asks the host for every
// file. So does TNB, but not one whose functions are TypeScript's own down to the disk; and TypeScript's own reader gives a
// file here that is read and parsed when somebody looks into it (createUnreadFile), so that asking costs little where a
// host only passes most files on.

import type { CreateSourceFileOptions } from "./parser.js";
import type { ScriptKind, ScriptTarget, SourceFile } from "./types.js";

type Reader = (...args: any[]) => unknown;
/** TypeScript's own functions of a host, and what each asks in turn; "disk" for the one of the system. */
const _readers = new WeakMap<Reader, (() => Reader | undefined) | "disk">();
let _readDisk: ((fileName: string) => string | undefined) | undefined;

/** @internal Marks a function of TypeScript that gives what `next` gives. */
export function tnbReadsThrough<T extends Reader>(reader: T, next: () => Reader | undefined): T {
    _readers.set(reader, next);
    return reader;
}
/** @internal Marks the system's function that reads a file. */
export function tnbReadsDisk<T extends (fileName: string, encoding?: string) => string | undefined>(reader: T): T {
    const read = ((fileName, encoding) => {
        const text = reader(fileName, encoding);
        if (_asking) _lastRead = { fileName, text };
        return text;
    }) as T;
    _readers.set(read, "disk");
    _readDisk ??= read;
    return read;
}
/** What a host has just read, so that the disk is not read again to compare. */
let _lastRead: { readonly fileName: string; readonly text: string | undefined; } | undefined;
/** The text of a file on disk, as TypeScript reads it. */
export function readDiskText(fileName: string): string | undefined {
    return _readDisk?.(fileName);
}
/** Whether what a host reads with is TypeScript's own down to the system. */
export function readsDisk(reader: Reader | undefined): boolean {
    while (reader) {
        const next = _readers.get(reader);
        if (next === "disk") return true;
        reader = next?.();
    }
    return false;
}

let _asking = false;
/** @internal Whether a host is asked for the text that it has for a file now, and not for the file. */
export function tnbIsAsking(): boolean {
    return _asking;
}
/** The reader of a file that TypeScript's own function has given while a host was asked. */
const _unreadFiles = new WeakMap<object, Reader>();
/** This module is loaded before the system: the one of the file objects (tsgoFiles.ts) gives it these. */
interface UnreadFiles {
    create(fileName: string, readText: () => string, languageVersionOrOptions: ScriptTarget | CreateSourceFileOptions, setParentNodes: boolean | undefined): SourceFile;
    isWritten(file: SourceFile): boolean;
}
let _files: UnreadFiles | undefined;
export function setUnreadFiles(files: UnreadFiles): void {
    _files = files;
}

/** @internal What TypeScript's own getSourceFile gives while a host is asked. */
export function tnbUnreadFile(fileName: string, readFile: (fileName: string) => string | undefined, languageVersionOrOptions: ScriptTarget | CreateSourceFileOptions, setParentNodes: boolean | undefined): SourceFile | undefined {
    const read = () => {
        try {
            return readFile(fileName);
        }
        catch {
            return "";
        }
    };
    const text = _isThere ? undefined : read();
    if (!_isThere && text === undefined) return undefined;
    const file = _files!.create(fileName, () => text ?? read() ?? "", languageVersionOrOptions, setParentNodes);
    _unreadFiles.set(file, readFile);
    return file;
}
/** TypeScript 7 has found the file on disk. */
let _isThere = false;

/**
 * The text and the script kind that a host has for a file; undefined where that is the disk's for sure, and where the host has
 * no such file. `isThere`: the file is on disk.
 */
export function askHostForText(host: { getSourceFile: Reader; }, fileName: string, languageVersion: ScriptTarget, isThere: boolean): { readonly text: string; readonly scriptKind: ScriptKind | undefined; } | undefined {
    _asking = true;
    _isThere = isThere;
    try {
        const file = host.getSourceFile(fileName, languageVersion) as SourceFile | undefined;
        if (!file || readsDisk(_unreadFiles.get(file)) && !_files!.isWritten(file)) return undefined;
        const { text, scriptKind } = file;
        return _lastRead?.fileName === fileName && _lastRead.text === text ? undefined : { text, scriptKind };
    }
    finally {
        _asking = false;
        _lastRead = undefined;
    }
}
