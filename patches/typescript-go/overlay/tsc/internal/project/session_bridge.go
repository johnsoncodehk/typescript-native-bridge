package project

// TNB additions to package project, kept out of session.go so its in-place patch
// carries only edits to upstream code.

import (
	"sync/atomic"
	"time"

	"github.com/microsoft/TypeScript/tsc/internal/bundled"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsconv"
	"github.com/microsoft/TypeScript/tsc/internal/tracing"
	"github.com/microsoft/TypeScript/tsc/internal/tsoptions"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs"
)

// OverlayContent returns the session's current overlay text for path —
// the base a delta push (openFilesWithContent edits) splices into.
func (s *Session) OverlayContent(path tspath.PathKey) (string, bool) {
	s.fs.mu.RLock()
	defer s.fs.mu.RUnlock()
	if o, ok := s.fs.overlays[path]; ok {
		return o.Content(), true
	}
	return "", false
}

// MatchDisk tells for each file whether the disk has the text the session holds
// for it. A file the session holds no text for never matches: a lookup may
// have missed it.
func (s *Session) MatchDisk(fileNames []tspath.RootedFilePath) []bool {
	held := s.Snapshot().fs
	overlays := held.fs.Overlays()
	matches := make([]bool, len(fileNames))
	wg := core.NewWorkGroup(0)
	for i, fileName := range fileNames {
		path := held.caseSensitivity.PathKey(fileName.AsPath())
		var file FileHandle
		if overlay := overlays[path]; overlay != nil {
			file = overlay
		} else if cached := held.cacheFiles[path]; cached != nil && !cached.needsReload {
			file = cached
		} else {
			continue
		}
		wg.Queue(func() {
			content, ok := s.fs.host.ReadFile(fileName)
			matches[i] = ok && content == file.Content()
		})
	}
	wg.RunAndWait()
	return matches
}

func (s *Session) SetAPIExtraFileExtensions(extras []tsoptions.FileExtensionInfo) {
	s.apiExtraFileExtensions.Store(&extras)
}

func (h *SnapshotHost) APIExtraFileExtensions() []tsoptions.FileExtensionInfo {
	if extras := h.apiExtraFileExtensions.Load(); extras != nil {
		return *extras
	}
	return nil
}

// hostFileExtensions is the registration in force for a snapshot: the one its
// API requests gave, else the host's.
func (h *SnapshotHost) hostFileExtensions(requested []tsoptions.FileExtensionInfo) []tsoptions.FileExtensionInfo {
	if requested != nil {
		return requested
	}
	return h.APIExtraFileExtensions()
}

// Files is what the snapshot has read of the file system, and the answers that
// it got to its lookups. It outlives the snapshot, and holds none of its programs.
func (s *Snapshot) Files() *SnapshotFS {
	return s.fs
}

// AddDiskChanges adds to changes what the disk has now where the snapshot has read
// something else: names, and the files that are not of a package. With all, nobody
// has told of anything since the snapshot was made: the files of packages count
// too, and the lookups of the programs that end otherwise now.
func (s *Snapshot) AddDiskChanges(fs vfs.FS, all bool, names []tspath.RootedFilePath, changes *FileChangeSummary) {
	s.fs.addDiskChanges(fs, &s.host.diskTexts, bundled.LibPath(), all, names, s.lookedUp, changes)
	if !all {
		return
	}
	for _, p := range s.ProjectCollection.Projects() {
		changed, created := s.ChangedLookups(p, nil)
		for _, name := range changed {
			changes.Changed.Add(lsconv.FileNameToDocumentURI(tspath.RootedFilePath(name)))
		}
		for _, name := range created {
			changes.Created.Add(lsconv.FileNameToDocumentURI(tspath.RootedFilePath(name)))
		}
		if len(changed)+len(created) > 0 {
			changes.IncludesWatchChangeOutsideNodeModules = true
		}
	}
}

// lookedUp reports whether a program of the snapshot was built with the answer for
// a file, or with a directory above it missing.
func (s *Snapshot) lookedUp(path tspath.PathKey) (file bool, directory bool) {
	if _, ok := s.ConfigFileRegistry.configs[path]; ok {
		return true, false
	}
	for _, p := range s.ProjectCollection.Projects() {
		if p.containsFile(path) || p.host != nil && p.host.sourceFS.SeenFile(path) {
			return true, false
		}
		directory = directory || p.host != nil && p.host.sourceFS.SeenFileOrMissingParentDirectory(path)
	}
	return false, directory
}

// DebounceDelay is the pause after which the user has stopped typing.
func (h *SnapshotHost) DebounceDelay() time.Duration {
	return h.options.DebounceDelay
}

// NewSnapshotOfFiles creates an independent root snapshot that has read these files.
func (h *SnapshotHost) NewSnapshotOfFiles(files *SnapshotFS) *Snapshot {
	root := h.NewRootSnapshot()
	root.fs = files
	return root
}

// EnqueueOpenFiles adds open-file overlays to the pending changes queue
// WITHOUT flushing or building a snapshot. The caller (e.g. APIUpdate)
// is responsible for flushing. This enables batch-feeding host content
// for many files in one snapshot build instead of N individual DidOpenFile
// calls (each of which builds a snapshot).
func (s *Session) EnqueueOpenFiles(changes []FileChange) {
	if len(changes) == 0 {
		return
	}
	s.cancelScheduledSnapshotUpdate()
	s.pendingFileChangesMu.Lock()
	s.pendingFileChanges = append(s.pendingFileChanges, changes...)
	s.pendingFileChangesMu.Unlock()
}

// apiTracing is what an API client that is `tsc --generateTrace` has started.
type apiTracing struct {
	current atomic.Pointer[tracing.Tracing]
	// legend lists the files of the earlier projects of `tsc -b`. It is not the
	// tracings themselves: they hold every type of their checkers.
	legend []tracing.TraceRecord
}

// StartAPITracing records the programs created from now on, and their
// checkers, until StopAPITracing. Tracings with a name share the directory.
func (s *Session) StartAPITracing(traceDir tspath.RootedDirectoryPath, name string, configFilePath string) error {
	if name == "" {
		s.apiTracing.legend = nil
	}
	tr, err := tracing.StartNextTracing(s.fs.host, traceDir, name, configFilePath, s.apiTracing.legend)
	if err == nil {
		s.apiTracing.current.Store(tr)
	}
	return err
}

// StopAPITracing writes the files. No checker may work meanwhile.
func (s *Session) StopAPITracing() error {
	tr := s.apiTracing.current.Swap(nil)
	if tr == nil {
		return nil
	}
	err := tr.StopTracing()
	s.apiTracing.legend = tr.Legend()
	return err
}
