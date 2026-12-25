package project

// TNB additions to package project, kept out of snapshothost.go so its in-place patch
// carries only edits to upstream code.

import (
	"context"
	"sync/atomic"
	"time"

	"github.com/microsoft/TypeScript/tsc/internal/bundled"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsconv"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsutil"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/project/logging"
	"github.com/microsoft/TypeScript/tsc/internal/tracing"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs"
)

// Files is what the snapshot has read of the file system, and the answers that
// it got to its lookups. It outlives the snapshot, and holds none of its programs.
func (s *Snapshot) Files() *SnapshotFS {
	return s.fs
}

// AddDiskChanges adds to changes what the disk has now where the snapshot has read
// something else: of names; with packages, of every package.json that the programs
// looked for; and with all, where nobody has told of anything since the snapshot
// was made, of every file and of the lookups of the programs.
func (s *Snapshot) AddDiskChanges(fs vfs.FS, all bool, packages bool, names []tspath.RootedFilePath, changes *FileChangeSummary) {
	if packages && !all {
		for _, p := range s.ProjectCollection.Projects() {
			locations := p.LookupLocations()
			for _, name := range locations.Read {
				names = append(names, tspath.RootedFilePath(name))
			}
			for _, name := range locations.missingPackages {
				if fs.FileExists(name) {
					changes.Created.Add(lsconv.FileNameToDocumentURI(name))
					changes.IncludesWatchChangeOutsideNodeModules = true
				}
			}
		}
	}
	s.fs.addDiskChanges(fs, &s.host.diskTexts, bundled.LibPath(), all, names, s.lookedUp, changes)
	if !all {
		return
	}
	for _, p := range s.ProjectCollection.Projects() {
		changed, created := s.ChangedLookups(p, nil, nil)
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

// apiTracing is what an API client that is `tsc --generateTrace` has started.
type apiTracing struct {
	current atomic.Pointer[tracing.Tracing]
	// legend lists the files of the earlier projects of `tsc -b`. It is not the
	// tracings themselves: they hold every type of their checkers.
	legend []tracing.TraceRecord
}

// StartAPITracing records the programs created from now on, and their
// checkers, until StopAPITracing. Tracings with a name share the directory.
func (h *SnapshotHost) StartAPITracing(traceDir tspath.RootedDirectoryPath, name string, configFilePath string) error {
	if name == "" {
		h.apiTracing.legend = nil
	}
	tr, err := tracing.StartNextTracing(h.fs, traceDir, name, configFilePath, h.apiTracing.legend)
	if err == nil {
		h.apiTracing.current.Store(tr)
	}
	return err
}

// StopAPITracing writes the files. No checker may work meanwhile.
func (h *SnapshotHost) StopAPITracing() error {
	tr := h.apiTracing.current.Swap(nil)
	if tr == nil {
		return nil
	}
	err := tr.StopTracing()
	h.apiTracing.legend = tr.Legend()
	return err
}

// CloneSnapshotWithAutoImportsForProject prepares uri's auto-imports for the
// given project rather than the file's default project, and with the given
// preferences rather than the snapshot's: an API request names its project and
// carries its preferences, and a registry prepared for another project or with
// other exclusions leaves the request unprepared (ErrNeedsAutoImports after the
// retry). Only that project is brought up to date: looking for the file's
// default project would load the config found above the file into a snapshot
// whose program the client described. The registry keeps what serves
// importingFiles, as it does for open files.
// Ledger(tsgo-autoimport-requested-project).
func (h *SnapshotHost) CloneSnapshotWithAutoImportsForProject(ctx context.Context, baseSnapshot *Snapshot, uri lsproto.DocumentUri, project ID, preferences *lsutil.UserPreferences, importingFiles map[tspath.PathKey]tspath.RootedFilePath, logger logging.Logger) *Snapshot {
	change := SnapshotChange{
		reason:             UpdateReasonRequestedLanguageServiceWithAutoImports,
		fs:                 baseSnapshot.fs.fs,
		fileSystemOverride: baseSnapshot.fileSystemOverride,
		ResourceRequest: ResourceRequest{
			Projects:               []ID{project},
			AutoImports:            uri,
			AutoImportsProject:     project,
			AutoImportsPreferences: preferences,
			AutoImportFiles:        importingFiles,
		},
	}
	return baseSnapshot.Clone(ctx, change, baseSnapshot.overlays(), logger, nil)
}
