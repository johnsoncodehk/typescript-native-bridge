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
        const stamp = _asking ? stampOf(fileName) : undefined;
        const text = reader(fileName, encoding);
        if (stamp !== undefined && text !== undefined) _lastRead = { fileName, stamp, text };
        return text;
    }) as T;
    _readers.set(read, "disk");
    _readDisk ??= read;
    return read;
}
/** @internal The text of a file on disk, as TypeScript reads it. */
export function readDiskText(fileName: string): string | undefined {
    return _readDisk?.(fileName);
}
/** What a host has just read, so that the disk is not read again to compare. */
let _lastRead: { readonly fileName: string; readonly stamp: string; readonly text: string; } | undefined;
/**
 * Moves with every change of a file on disk, and when a store links it once more; undefined where there is none. An installer
 * gives its files any `mtime`, and a file can get the number of the one that it replaces: nobody can set the `ctime`.
 */
function stampOf(fileName: string): string | undefined {
    const stat = (require("fs") as typeof import("fs")).statSync(fileName, { throwIfNoEntry: false });
    return stat && `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.ino}`;
}
/**
 * @internal Stands for what a host gave for a file: a file object, or a snapshot. A program knows by it whether the next answer is the
 * same one, and does not keep the answer: a file object has its whole tree, which TypeScript 7 does not use. It is no WeakRef,
 * since that keeps a file until the job ends, and a command is one job.
 */
export interface Given {
    /** Its text is the one that the disk had with this stamp. */
    diskStamp?: string;
    /** TypeScript 7's hash of its text, where a program was found to have read the same one. */
    version?: string;
    /** The file object, for a host that is told when a program does not have it any more. Such a host keeps it until then. */
    file?: SourceFile;
}
const _given = new WeakMap<object, Given>();
/** @internal */
export function givenOf(answer: object): Given {
    let given = _given.get(answer);
    if (!given) _given.set(answer, given = {});
    return given;
}
/** @internal Whether the text of what a host gave, which never changes, is the one on disk now. It is compared once for each state of the disk. */
export function isTextOnDisk(given: Given, fileName: string, textOf: () => string): boolean {
    const stamp = stampOf(fileName);
    if (stamp === undefined) return false;
    if (given.diskStamp === stamp) return true;
    const read = _lastRead;
    _lastRead = undefined;
    if (textOf() !== (read?.fileName === fileName && read.stamp === stamp ? read.text : readDiskText(fileName))) return false;
    given.diskStamp = stamp;
    return true;
}
/** @internal The same, where it is known without a look at the text. */
export function isTextStillOnDisk({ diskStamp }: Given, fileName: string): boolean {
    return diskStamp !== undefined && diskStamp === stampOf(fileName);
}
/** @internal Whether what a host reads with is TypeScript's own down to the system. */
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
    /** Whether the file has no text yet. */
    isUnread(file: SourceFile): boolean;
}
let _files: UnreadFiles | undefined;
/** @internal */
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

/** @internal What a host gives for a file. `isThere`: the file is on disk. */
export function askHostForFile(host: { getSourceFile: Reader; }, fileName: string, languageVersion: ScriptTarget, shouldCreateNewSourceFile: boolean, isThere: boolean): SourceFile | undefined {
    _asking = true;
    _isThere = isThere;
    _lastRead = undefined;
    try {
        return host.getSourceFile(fileName, languageVersion, /*onError*/ undefined, shouldCreateNewSourceFile) as SourceFile | undefined;
    }
    finally {
        _asking = false;
    }
}
/** @internal Whether nobody has looked into what a host gave for a file, and TypeScript's own functions read it from disk when somebody does. */
export function isUnreadOnDisk(file: SourceFile): boolean {
    return readsDisk(_unreadFiles.get(file)) && _files!.isUnread(file);
}
