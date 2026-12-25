package project

// TNB additions to package project, kept out of snapshotfs.go so its in-place patch
// carries only edits to upstream code.

import (
	"maps"
	"os"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"weak"

	"github.com/microsoft/TypeScript/tsc/internal/collections"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsconv"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/project/dirty"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs"
	"github.com/microsoft/TypeScript/tsc/internal/vfs/cachedvfs"
	"github.com/zeebo/xxh3"
)

// diskTexts keeps for each file what the disk had when it was last read or compared
// with a snapshot. All chains of snapshots share it: what one of them has learned of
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
	// text is there as long as a snapshot has it.
	text weak.Pointer[HeldText]
}

// HeldText is the process's one copy of a text. It is there as long as somebody holds it.
type HeldText struct {
	Text string
	hash xxh3.Uint128
}

// isStill reports whether the disk has this text as long as it says info of the
// file. The time that it was modified does not tell: a package manager gives its
// files any time, a copy may keep the old one, and a file that replaces another can
// get its number. The time of the last change of all that (changedAt) is the file
// system's own. It moves too when a store links the file once more, so that another
// one means only that the text has to be read. It does not tell for a file that was
// written shortly before it was read, since a later write can have the same time:
// the clock of a file system ticks every few milliseconds, and some keep whole
// seconds or every second one only.
func (t diskText) isStill(info vfs.FileInfo) bool {
	changed, tick := changedAt(t.info), 50*time.Millisecond
	if changed.Nanosecond() == 0 {
		tick = 2 * time.Second
	}
	return info.Size() == t.info.Size() && info.ModTime().Equal(t.info.ModTime()) && changedAt(info).Equal(changed) && changed.Before(t.readAt.Add(-tick)) && os.SameFile(info, t.info)
}

// diskFS is the disk for all chains of snapshots of a host. A chain starts with no
// texts, and a project of tsserver, or a program made anew, is one: each file that it
// reads is taken from another snapshot that still holds the text, where the disk says
// that it still has that one (isStill).
type diskFS struct {
	vfs.FS
	texts *diskTexts
}

var _ FileHandleSource = diskFS{}

func (d diskFS) GetFile(fileName tspath.RootedFilePath) FileHandle {
	return d.GetFileByPath(fileName, d.CaseSensitivity().PathKey(fileName.AsPath()))
}

func (d diskFS) GetFileByPath(fileName tspath.RootedFilePath, path tspath.PathKey) FileHandle {
	info, readAt := d.Stat(fileName.AsPath()), time.Now()
	hasTime := info != nil && !info.ModTime().IsZero()
	known, _ := d.texts.known.Load(path)
	held := known.text.Value()
	if held != nil && hasTime && known.isStill(info) {
		return &cachedFile{fileName: fileName, content: held.Text, hash: held.hash, kind: core.GetScriptKindFromFileName(fileName), text: held}
	}
	content, ok := d.ReadFile(fileName)
	if !ok {
		return nil
	}
	file := newCachedFile(fileName, content)
	if held != nil && file.hash == known.hash {
		file.text = held // touched, or linked once more
	}
	if hasTime {
		d.texts.note(path, diskText{info: info, readAt: readAt, hash: file.hash, text: weak.Make(file.text)})
	}
	return file
}

// sharedTexts are the texts that the snapshots hold, for one that reads fs. None for
// the files of a closed program: one that it did not find is not there for it, also
// when it came since and another snapshot has its text.
func (h *SnapshotHost) sharedTexts(fs vfs.FS) *diskTexts {
	if _, isClosed := fs.(*closedFileSystem); isClosed {
		return nil
	}
	return &h.diskTexts
}

// holds reports whether a snapshot holds a text of the file.
func (d *diskTexts) holds(path tspath.PathKey) bool {
	if d == nil {
		return false
	}
	known, _ := d.known.Load(path)
	return known.text.Value() != nil
}

// lookAtDisk reports whether a file is there whose text another snapshot holds. A
// program that finds the file reads it next, and one look at the disk tells both.
// The text is no file of the snapshot before somebody reads it: the next snapshot
// goes on with those, and nobody tells it of a change of a file that was only
// looked for.
func (s *snapshotFSBuilder) lookAtDisk(fileName tspath.RootedFilePath, path tspath.PathKey) bool {
	answers := s.fs.(*cachedLayeredFileSystem)
	if exists, known := answers.KnownFileExists(fileName); known {
		return exists
	}
	file := s.fs.GetFileByPath(fileName, path)
	if file != nil {
		s.looked.Store(path, file)
	}
	answers.NoteFileExists(fileName, file != nil)
	return file != nil
}

// takeLooked returns the text that lookAtDisk has found, for the first reader.
func (s *snapshotFSBuilder) takeLooked(path tspath.PathKey) FileHandle {
	file, ok := s.looked.Load(path)
	if !ok {
		return nil
	}
	s.looked.Delete(path)
	return file
}

func (d *diskTexts) note(path tspath.PathKey, text diskText) {
	// Windows finds out which file it is on the first question, and by the name.
	os.SameFile(text.info, text.info)
	d.known.Store(path, text)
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
	known, _ := d.known.Load(path)
	if known.info != nil && known.isStill(info) {
		return known.hash, true, false
	}
	text := diskText{info: info, readAt: time.Now()}
	content, ok := fs.ReadFile(fileName)
	if !ok {
		return hash, false, false
	}
	if text.hash = xxh3.HashString128(content); text.hash == known.hash {
		text.text = known.text
	}
	d.note(path, text)
	return text.hash, true, false
}

// addDiskChanges adds to changes the files whose text on disk is not the one that
// the snapshot has read: of names, which are files that may have changed, and of
// those that also says, if it is given. An entry already marked for reload is read
// on its next use anyway. Of a named file that the snapshot has not read,
// lookedUp says whether a build looked for it, or for a directory above it that was
// missing.
func (s *SnapshotFS) addDiskChanges(fs vfs.FS, disk *diskTexts, bundledLibRoot tspath.RootedDirectoryPath, also func(tspath.PathKey) bool, names []tspath.RootedFilePath, lookedUp func(tspath.PathKey) (file bool, directory bool), changes *FileChangeSummary) {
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
	var files []*cachedFile
	if also != nil {
		for path, cached := range s.cacheFiles {
			if cached != nil && !cached.needsReload && also(path) && !strings.HasPrefix(cached.FileName().AsString(), string(bundledLibRoot)) {
				files = append(files, cached)
			}
		}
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

// uncached is what the snapshot looks names up in, the client's files over the
// disk, without the answers that it keeps.
func (s *SnapshotFS) uncached() LayeredFileSystem {
	return s.fs.(*cachedLayeredFileSystem).layered
}

// closedFileSystem has the answers that a snapshot got to its lookups.
type closedFileSystem struct {
	*cachedvfs.Answered
	layered LayeredFileSystem
}

func (fs *closedFileSystem) GetFile(fileName tspath.RootedFilePath) FileHandle {
	return fs.layered.GetFile(fileName)
}

func (fs *closedFileSystem) GetFileByPath(fileName tspath.RootedFilePath, path tspath.PathKey) FileHandle {
	return fs.layered.GetFileByPath(fileName, path)
}

func (fs *closedFileSystem) Overlays() map[tspath.PathKey]*Overlay {
	return fs.layered.Overlays()
}

// Closed is what is left of the files when the snapshot is gone: the texts, and the
// answers to its lookups. It holds none of the programs.
func (s *SnapshotFS) Closed() *SnapshotFS {
	fs := s.fs.(*cachedLayeredFileSystem)
	closed := &SnapshotFS{
		caseSensitivity:            s.caseSensitivity,
		fs:                         &closedFileSystem{Answered: fs.Answered(), layered: fs.layered},
		cacheFiles:                 s.cacheFiles,
		cacheDirectories:           s.cacheDirectories,
		nodeModulesRealpathAliases: s.nodeModulesRealpathAliases,
	}
	s.readFiles.Range(func(path tspath.PathKey, file memoizedCachedFile) bool {
		closed.readFiles.Store(path, file)
		return true
	})
	return closed
}

// lookupRecord is what the lookups of a program build leave for LookupLocations
// and ChangedLookups besides upstream's seenFiles and missingDirectories. Only a
// watcher, or a client that makes one program after another, asks for those; a
// build that runs once does not, so it writes down no more than what is lost
// otherwise. The snapshot keeps the answers that the build got (settle).
type lookupRecord struct {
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
	// missingPackages are those of them that are a package.json.
	missingPackages collections.SyncSet[tspath.PathKey]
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
			r.noteMissingFile(path)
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
		fs.lookups.noteMissingFile(path)
	}
}

func (r *lookupRecord) noteMissingFile(path tspath.PathKey) {
	r.missingFiles.Add(path)
	if strings.HasSuffix(string(path), "/package.json") {
		r.missingPackages.Add(path)
	}
}

func (fs *sourceFS) noteMissingDirectory(path tspath.PathKey, directory tspath.RootedDirectoryPath) {
	if string(path) != directory.AsString() {
		fs.lookups.missingSpellings.LoadOrStore(path, directory)
	}
}

// withoutDeleted leaves out of the names that a directory has from the cached files
// those that no cached file stands for any more. The cached directories follow the
// files only when the snapshot is made (Finalize), after its programs: until then a
// file or a folder that is gone was listed, as a folder. Ledger(tsgo-listing-of-deleted).
func (s *snapshotFSBuilder) withoutDeleted(names dirty.CloneableMap[tspath.PathKey, string]) dirty.CloneableMap[tspath.PathKey, string] {
	names = names.Clone()
	maps.DeleteFunc(names, func(path tspath.PathKey, _ string) bool { return !s.hasCached(path) })
	return names
}

// hasCached reports whether the cache answers for the file, or for one below the
// directory, without asking the disk.
func (s *snapshotFSBuilder) hasCached(path tspath.PathKey) (found bool) {
	if file, ok := s.cacheFiles.LoadClean(path); ok {
		return file != nil && file.MatchesDiskText()
	}
	if entry, ok := s.cacheFiles.Load(path); ok {
		entry.Locked(func(e dirty.Value[*cachedFile]) { found = e.Value() != nil && e.Value().MatchesDiskText() })
		return found
	}
	if directory, ok := s.cacheDirectories.Get(path); ok {
		for child := range directory.Value() {
			if s.hasCached(child) {
				return true
			}
		}
	}
	return false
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
	f.text = nil
	if file, ok := source.(*cachedFile); ok {
		f.text = file.text
	}
	f.needsReload = false
}

// SharedText returns the process's one copy of a text. Snapshots that derive
// from each other share their cached files; those that do not, one chain per
// program of the client, read the same libraries and dependencies each for
// themselves, and the syntax tree they share keeps only the first copy.
func SharedText(content string) *HeldText {
	text := &HeldText{Text: content, hash: xxh3.HashString128(content)}
	entry := weak.Make(text)
	for {
		other, isThere := sharedTexts.LoadOrStore(text.hash, entry)
		if !isThere {
			runtime.AddCleanup(text, func(hash xxh3.Uint128) { sharedTexts.CompareAndDelete(hash, entry) }, text.hash)
			return text
		}
		if held := other.(weak.Pointer[HeldText]).Value(); held != nil {
			return held
		}
		// Nobody holds that one any more, and its cleanup has not run yet.
		sharedTexts.CompareAndDelete(text.hash, other)
	}
}

// sharedTexts has a weak.Pointer[HeldText] by the hash of the text. Not unique.Make,
// which copies the text of each file that is read.
var sharedTexts sync.Map

// NewCachedFileHandleWithKind is NewCachedFileHandle for a text whose kind the
// client gives: the TSX of a `.vue` file, a `.js` file it reads as TypeScript.
func NewCachedFileHandleWithKind(fileName tspath.RootedFilePath, content string, kind core.ScriptKind) FileHandle {
	file := newCachedFile(fileName, content)
	file.kind = kind
	return file
}
