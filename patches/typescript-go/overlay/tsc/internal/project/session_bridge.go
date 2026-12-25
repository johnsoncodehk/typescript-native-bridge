package project

// TNB additions to package project, kept out of session.go so its in-place patch
// carries only edits to upstream code.

import (
	"sync/atomic"

	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/tracing"
	"github.com/microsoft/TypeScript/tsc/internal/tsoptions"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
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
	snapshot := s.Snapshot()
	held := snapshot.fs
	overlays := held.fs.Overlays()
	matches := make([]bool, len(fileNames))
	wg := core.NewWorkGroup(0)
	for i, fileName := range fileNames {
		path := held.caseSensitivity.PathKey(fileName.AsPath())
		var text string
		if overlay := overlays[path]; overlay != nil {
			text = overlay.Content()
		} else if cached := held.cacheFiles[path]; cached != nil && !cached.needsReload {
			text = cached.Content()
		} else if config, ok := s.configText(snapshot, path); ok {
			text = config
		} else {
			continue
		}
		wg.Queue(func() {
			content, ok := s.fs.host.ReadFile(fileName)
			matches[i] = ok && content == text
		})
	}
	wg.RunAndWait()
	return matches
}

// configText returns the text that a config, or one that a config extends, was
// parsed from. No program sees these files, so the file cache drops them first.
func (s *Session) configText(snapshot *Snapshot, path tspath.PathKey) (string, bool) {
	config := snapshot.ConfigFileRegistry.configs[path]
	if config == nil {
		return "", false
	}
	if config.pendingReload != PendingReloadFull && config.commandLine != nil && config.commandLine.ConfigFile != nil {
		return config.commandLine.ConfigFile.SourceFile.Text(), true
	}
	if extended, ok := s.extendedConfigCache.entries.Load(path); ok {
		extended.mu.Lock()
		defer extended.mu.Unlock()
		return extended.value.Text()
	}
	return "", false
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
