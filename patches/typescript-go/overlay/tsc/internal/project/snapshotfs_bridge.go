package project

// TNB additions to package project, kept out of snapshotfs.go so its in-place patch
// carries only edits to upstream code.

import (
	"strings"
	"time"

	"github.com/microsoft/TypeScript/tsc/internal/collections"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsconv"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs"
	"github.com/zeebo/xxh3"
)

// detectStaleDiskFiles returns cached disk files whose on-disk content
// changed since the cached read (mtime pre-filter, xxh3 hash confirm). A disk
// write that never surfaces as a host event — a plain fs write from a CLI
// tool or an editor outside the session — leaves no Changed entry behind, so
// without this probe the cached read and everything built on it (the
// auto-import registry above all) stays stale forever (volar #5847).
// node_modules and the bundled lib are skipped: both are stable on disk. An
// entry already marked for reload is re-read on its next use anyway.
func (s *SnapshotFS) detectStaleDiskFiles(fs vfs.FS, memo map[tspath.PathKey]time.Time, bundledLibRoot tspath.RootedDirectoryPath) []tspath.RootedFilePath {
	var stale []tspath.RootedFilePath
	for path, cached := range s.cacheFiles {
		if cached == nil || cached.needsReload {
			continue
		}
		fileName := cached.FileName()
		if strings.Contains(string(path), "/node_modules/") || strings.HasPrefix(fileName.AsString(), string(bundledLibRoot)) {
			continue
		}
		var mtime time.Time
		if info := fs.Stat(fileName.AsPath()); info != nil {
			mtime = info.ModTime()
		}
		if prev, ok := memo[path]; ok && !mtime.After(prev) {
			continue
		}
		contents, ok := fs.ReadFile(fileName)
		if !ok {
			// Vanished from disk: feed it into Changed so consumers re-resolve
			// (the change feed has no Deleted path for this probe).
			stale = append(stale, fileName)
			memo[path] = mtime
			continue
		}
		if xxh3.HashString128(contents) != cached.Hash() {
			stale = append(stale, fileName)
		}
		memo[path] = mtime
	}
	return stale
}

// compareWithDisk adds to changes every cached disk file whose text is not that of
// the disk, and those that are gone. detectStaleDiskFiles goes by time and leaves
// node_modules to the client's watchers; here nobody has watched, and a package
// manager gives its files any time. A project that is opened then reads what is
// there now, and one that has the same file already is told of the change.
func (s *SnapshotFS) compareWithDisk(fs vfs.FS, bundledLibRoot tspath.RootedDirectoryPath, changes *FileChangeSummary) {
	var changed, deleted collections.SyncSet[lsproto.DocumentUri]
	wg := core.NewWorkGroup(0)
	for _, cached := range s.cacheFiles {
		if cached == nil || cached.needsReload || strings.HasPrefix(cached.FileName().AsString(), string(bundledLibRoot)) {
			continue
		}
		wg.Queue(func() {
			uri := lsconv.FileNameToDocumentURI(cached.FileName())
			if content, ok := fs.ReadFile(cached.FileName()); !ok {
				deleted.Add(uri)
			} else if content != cached.Content() {
				changed.Add(uri)
			}
		})
	}
	wg.RunAndWait()
	for uri := range changed.Keys() {
		changes.Changed.Add(uri)
		changes.IncludesWatchChangeOutsideNodeModules = true
	}
	for uri := range deleted.Keys() {
		changes.Deleted.Add(uri)
		changes.IncludesWatchChangeOutsideNodeModules = true
	}
}

// missingSpelling is the name a missing directory was first probed under.
// LookupLocations answers names, not paths: the host watches them with
// stock's directory rule, which takes the directory's name from them, and a
// watch host matches the directories it was given as spelled (stock gives
// the spelled name; on a case-insensitive host the path is folded, a
// directory no spelled event is under). Seen files keep their names upstream
// (sourceFS.seenFiles); missing directories are a set of paths there.
func (fs *sourceFS) missingSpelling(path tspath.PathKey) string {
	if name, ok := fs.missingSpellings.Load(path); ok {
		return name.AsString()
	}
	return string(path)
}
