package project

// TNB additions to package project, kept out of snapshotfs.go so its in-place patch
// carries only edits to upstream code.

import (
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unique"

	"github.com/microsoft/TypeScript/tsc/internal/collections"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsconv"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs"
	"github.com/zeebo/xxh3"
)

// diskTexts keeps for each file what the disk had when it was last compared with
// a snapshot. All chains of snapshots share it: what one of them has learned of
// the disk says nothing about which text another holds, so each compares the
// hash with its own.
type diskTexts struct {
	known collections.SyncMap[tspath.PathKey, diskText]
}

type diskText struct {
	info vfs.FileInfo
	// readAt is a time before the text was read.
	readAt time.Time
	hash   xxh3.Uint128
}

// isStill reports whether the disk has this text as long as it says info of the
// file. The time alone does not tell: a package manager gives its files any time,
// and a copy may keep the old one. Nor does it for a file that was written shortly
// before it was read, since a later write can have the same time: the clock of a
// file system ticks every few milliseconds, and some keep whole seconds or every
// second one only.
func (t diskText) isStill(info vfs.FileInfo) bool {
	modified, tick := t.info.ModTime(), 50*time.Millisecond
	if modified.Nanosecond() == 0 {
		tick = 2 * time.Second
	}
	return info.Size() == t.info.Size() && info.ModTime().Equal(modified) && modified.Before(t.readAt.Add(-tick)) && os.SameFile(info, t.info)
}

// hashOf returns the hash of the text that the disk has for a file now. isLayer
// tells of a text that the client gave, which has no time and is not the disk's.
func (d *diskTexts) hashOf(fs vfs.FS, path tspath.PathKey, fileName tspath.RootedFilePath) (hash xxh3.Uint128, exists bool, isLayer bool) {
	info := fs.Stat(fileName.AsPath())
	if info == nil {
		return hash, false, false
	}
	if info.ModTime().IsZero() {
		return hash, true, true
	}
	if text, ok := d.known.Load(path); ok && text.isStill(info) {
		return text.hash, true, false
	}
	text := diskText{info: info, readAt: time.Now()}
	content, ok := fs.ReadFile(fileName)
	if !ok {
		return hash, false, false
	}
	// Windows finds out which file it is on the first question, and by the name.
	os.SameFile(info, info)
	text.hash = xxh3.HashString128(content)
	d.known.Store(path, text)
	return text.hash, true, false
}

// addDiskChanges adds to changes the files whose text on disk is not the one that
// the snapshot has read. A write that nobody tells of, one of a command line tool
// or of an editor outside of the session, would stay unseen otherwise, with
// everything built on the text (volar #5847). Files of packages are left out: they
// have watchers, or a client that names what may have changed (names), or one that
// makes a new program and wants what is there now (all). An entry already marked
// for reload is read on its next use anyway. Of a named file that the snapshot has
// not read, lookedUp says whether a build looked for it, or for a directory above
// it that was missing.
func (s *SnapshotFS) addDiskChanges(fs vfs.FS, disk *diskTexts, bundledLibRoot tspath.RootedDirectoryPath, all bool, names []tspath.RootedFilePath, lookedUp func(tspath.PathKey) (file bool, directory bool), changes *FileChangeSummary) {
	var mu sync.Mutex
	add := func(set *collections.Set[lsproto.DocumentUri], fileName tspath.RootedFilePath) {
		mu.Lock()
		defer mu.Unlock()
		set.Add(lsconv.FileNameToDocumentURI(fileName))
		changes.IncludesWatchChangeOutsideNodeModules = true
	}
	compare := func(held *cachedFile) {
		fileName := held.FileName()
		hash, exists, isLayer := disk.hashOf(fs, s.caseSensitivity.PathKey(fileName.AsPath()), fileName)
		if !exists {
			add(&changes.Deleted, fileName)
		} else if !isLayer && hash != held.Hash() {
			add(&changes.Changed, fileName)
		}
	}
	wg := core.NewWorkGroup(0)
	for chunk := range slices.Chunk(names, diskCompareChunk) {
		wg.Queue(func() {
			for _, fileName := range chunk {
				path := s.caseSensitivity.PathKey(fileName.AsPath())
				if cached := s.cacheFiles[path]; cached != nil && !cached.needsReload {
					compare(cached)
				} else if file, directory := lookedUp(path); !file && !directory {
					// No program of the snapshot has to do with it.
				} else if exists := fs.FileExists(fileName); exists && file {
					add(&changes.Changed, fileName)
				} else if exists {
					add(&changes.Created, fileName)
				} else if file {
					add(&changes.Deleted, fileName)
				}
			}
		})
	}
	files := make([]*cachedFile, 0, len(s.cacheFiles))
	for path, cached := range s.cacheFiles {
		if cached == nil || cached.needsReload || strings.HasPrefix(cached.FileName().AsString(), string(bundledLibRoot)) || !all && strings.Contains(string(path), "/node_modules/") {
			continue
		}
		files = append(files, cached)
	}
	for chunk := range slices.Chunk(files, diskCompareChunk) {
		wg.Queue(func() {
			for _, cached := range chunk {
				compare(cached)
			}
		})
	}
	wg.RunAndWait()
}

const diskCompareChunk = 64

// compareWithDisk adds to changes every cached disk file whose text is not that of
// the disk, and those that are gone. addDiskChanges goes by time and leaves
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

// uncached is what the snapshot looks names up in, the client's files over the
// disk, without the answers that it keeps.
func (s *SnapshotFS) uncached() LayeredFileSystem {
	return s.fs.(*cachedLayeredFileSystem).layered
}

// lookupRecord is what the lookups of a program build leave for LookupLocations
// and ChangedLookups besides upstream's seenFiles and missingDirectories. Only a
// watcher, or a client that makes one program after another, asks for those; a
// build that runs once does not, so it writes down no more than what is lost
// otherwise. The snapshot keeps the answers that the build got (settle).
type lookupRecord struct {
	// since is when the first lookup may have begun.
	since time.Time
	// listed are the names that a lookup found in a directory (a type root of
	// `"types": ["*"]`). The directory is among the seen files, so that a change
	// of it dirties the project.
	listed collections.SyncMap[tspath.PathKey, vfs.Entries]
	// missingSpellings keeps the name a missing directory was probed under,
	// where the path does not say it.
	missingSpellings collections.SyncMap[tspath.PathKey, tspath.RootedDirectoryPath]
	// built is set when the snapshot of the build is there. Lookups after that
	// are of a cloned program, whose resolutions were made without them.
	built bool
	// later are the names that only a cloned program looked up, in a snapshot of
	// its own: their answers are written down as they come.
	later collections.SyncSet[tspath.PathKey]

	mu sync.Mutex
	// source is the snapshot of the build, until its answers are settled.
	source *SnapshotFS
	// missingFiles are the seen files that a lookup did not find. One that a
	// later lookup of a cloned program finds stays: the resolutions that the
	// clone keeps were made without it.
	missingFiles collections.SyncSet[tspath.PathKey]
	// readFiles are the seen files, none of the program, whose text was taken,
	// not only found: each package.json.
	readFiles collections.SyncSet[tspath.PathKey]
	// realpaths are the answers for seen files that may be reached by a link.
	realpaths collections.SyncMap[tspath.PathKey, tspath.RootedPath]
	locations atomic.Pointer[lookupLocationsEntry]
}

// noteBuilt is told of the snapshot of each program that has the record: the
// first is the one of the build, the others are of its clones.
func (r *lookupRecord) noteBuilt(snapshotFS *SnapshotFS) {
	if !r.built {
		r.built, r.source = true, snapshotFS
	}
}

// settle takes the answers for the files that the build looked up from the
// snapshot it was made in, and lets go of that snapshot. contains says whether
// the program has the file: such a lookup is none of those that are asked for.
func (r *lookupRecord) settle(seenFiles *collections.SyncMap[tspath.PathKey, tspath.RootedFilePath], contains func(tspath.PathKey) bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.source == nil {
		return
	}
	files, answers := r.source.cacheFiles, r.source.fs.(*cachedLayeredFileSystem)
	overlays := answers.Overlays()
	seenFiles.Range(func(path tspath.PathKey, fileName tspath.RootedFilePath) bool {
		if _, listed := r.listed.Load(path); listed || r.later.Has(path) || contains(path) {
			return true
		}
		// The builder looks for a file among those that it has read, and then asks
		// the file system, which keeps its answer. Where neither has one, the
		// lookup was for the text, or for a file that is gone since, and found none.
		if files[path] != nil || overlays[path] != nil {
			r.readFiles.Add(path)
		} else if exists, _ := answers.KnownFileExists(fileName); !exists {
			r.missingFiles.Add(path)
		}
		if realpath, ok := answers.KnownRealpath(fileName.AsPath()); ok {
			r.realpaths.Store(path, realpath)
		}
		return true
	})
	r.source = nil
}

// noteLater writes down the answer for a file that only a cloned program looked up.
func (fs *sourceFS) noteLater(path tspath.PathKey, exists bool) {
	if fs.tracking && fs.lookups.built && !exists && fs.lookups.later.Has(path) {
		fs.lookups.missingFiles.Add(path)
	}
}

func (fs *sourceFS) noteMissingDirectory(path tspath.PathKey, directory tspath.RootedDirectoryPath) {
	if string(path) != directory.AsString() {
		fs.lookups.missingSpellings.LoadOrStore(path, directory)
	}
}

func (fs *sourceFS) noteListing(directory tspath.RootedDirectoryPath, entries vfs.Entries) vfs.Entries {
	if fs.tracking {
		path := fs.caseSensitivity.PathKey(directory.AsPath())
		fs.lookups.listed.LoadOrStore(path, entries)
		fs.track(tspath.RootedFilePath(directory), path)
	}
	return entries
}

func listedNames(entries vfs.Entries) []string {
	names := slices.Concat(entries.Files, entries.Directories)
	slices.Sort(names)
	return names
}

// missingSpelling is the name a missing directory was first probed under.
// LookupLocations answers names, not paths: the host watches them with
// stock's directory rule, which takes the directory's name from them, and a
// watch host matches the directories it was given as spelled (stock gives
// the spelled name; on a case-insensitive host the path is folded, a
// directory no spelled event is under). Seen files keep their names upstream
// (sourceFS.seenFiles); missing directories are a set of paths there.
func (fs *sourceFS) missingSpelling(path tspath.PathKey) string {
	if name, ok := fs.lookups.missingSpellings.Load(path); ok {
		return name.AsString()
	}
	return string(path)
}

// load takes the text and the kind of the file from the source file system.
func (f *cachedFile) load(source FileHandle) {
	f.content = source.Content()
	f.hash = source.Hash()
	f.kind = source.Kind()
	f.text = unique.Handle[string]{}
	if file, ok := source.(*cachedFile); ok {
		f.text = file.text
	}
	f.needsReload = false
}

// sharedText returns the process's one copy of a text. Snapshots that derive
// from each other share their cached files; those that do not, one chain per
// program of the client, read the same libraries and dependencies each for
// themselves, and the syntax tree they share keeps only the first copy.
func sharedText(content string) unique.Handle[string] {
	return unique.Make(content)
}

// NewCachedFileHandleWithKind is NewCachedFileHandle for a text whose kind the
// client gives: the TSX of a `.vue` file, a `.js` file it reads as TypeScript.
func NewCachedFileHandleWithKind(fileName tspath.RootedFilePath, content string, kind core.ScriptKind) FileHandle {
	file := newCachedFile(fileName, content)
	file.kind = kind
	return file
}
