package project

// TNB additions to package project, kept out of snapshothost.go so its in-place patch
// carries only edits to upstream code.

import (
	"context"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/microsoft/TypeScript/tsc/internal/bundled"
	"github.com/microsoft/TypeScript/tsc/internal/collections"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/ls/autoimport"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsconv"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsutil"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/project/logging"
	"github.com/microsoft/TypeScript/tsc/internal/tracing"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs"
)

// Files is what the snapshot has read of the file system.
func (s *Snapshot) Files() *SnapshotFS {
	return s.fs
}

// AddDiskChanges adds to changes what the disk has now where the snapshot has read
// something else: of names; with all, of every file that was read and every lookup
// of the programs. lookups is for a client that tells of the programs' own files
// only, at each edit: it compares the other files that were read, and looks at
// all if one of those changed, or if a program has another answer where TypeScript 6
// looks again too.
//
// A program that reconfigured gives other files or options is made anew, and looks
// everything up itself: a snapshot keeps the answers for its own programs only. What
// it takes over from the snapshot is the texts and the configs of its references.
func (s *Snapshot) AddDiskChanges(fs vfs.FS, all bool, lookups bool, names []tspath.RootedFilePath, reconfigured []*APIReconfigureProgramRequest, changes *FileChangeSummary) {
	projects := s.ProjectCollection.Projects()
	isOwn := func(path tspath.PathKey) bool {
		return slices.ContainsFunc(projects, func(p *Project) bool { return p.containsFile(path) })
	}
	s.fs.addDiskChanges(fs, &s.host.diskTexts, bundled.LibPath(), func(path tspath.PathKey) bool {
		return all || lookups && !isOwn(path)
	}, names, s.lookedUp, changes)
	goOn := core.Filter(projects, func(p *Project) bool { return !slices.ContainsFunc(reconfigured, p.isMadeAnewBy) })
	if lookups && !all && len(goOn) > 0 {
		paths := func(uris collections.Set[lsproto.DocumentUri]) []tspath.PathKey {
			paths := make([]tspath.PathKey, 0, uris.Len())
			for uri := range uris.Keys() {
				paths = append(paths, uri.PathKey(s.fs.caseSensitivity))
			}
			return paths
		}
		changed := paths(changes.Changed)
		all = changes.Created.Len()+changes.Deleted.Len() > 0 || !core.Every(changed, isOwn) ||
			slices.ContainsFunc(goOn, func(p *Project) bool { return p.looksUpOtherwise(changed, fs) })
	}
	if all {
		for _, p := range goOn {
			changed, created := s.ChangedLookups(p, nil, nil)
			for _, name := range changed {
				changes.Changed.Add(lsconv.FileNameToDocumentURI(tspath.RootedFilePath(name)))
			}
			for _, name := range created {
				changes.Created.Add(lsconv.FileNameToDocumentURI(tspath.RootedFilePath(name)))
			}
		}
	}
	if all || lookups {
		s.addConfigChanges(fs, changes)
	}
	if changes.Changed.Len()+changes.Created.Len() > 0 {
		changes.IncludesWatchChangeOutsideNodeModules = true
	}
}

// isMadeAnewBy reports whether the request gives the project a command line that
// makes a program without the structure of the one that it has.
func (p *Project) isMadeAnewBy(request *APIReconfigureProgramRequest) bool {
	return p.ID() == request.ProgramID.AsID() && p.CommandLine != nil &&
		(!slices.Equal(p.CommandLine.FileNames(), request.RootFileNames) || request.CompilerOptions != nil && !p.CommandLine.CompilerOptions().Equals(request.CompilerOptions))
}

// addConfigChanges adds to changes the configs of project references, which a new
// program takes from the snapshot, where the disk makes something else of them now: a
// config, or one that it extends, was missing, or it includes other files. TypeScript 6
// parses these configs for each program. The texts that were read are compared with all
// others.
func (s *Snapshot) addConfigChanges(fs vfs.FS, changes *FileChangeSummary) {
	for path, config := range s.ConfigFileRegistry.configs {
		if s.fs.cacheFiles[path] == nil {
			if fs.FileExists(config.fileName) {
				changes.Created.Add(lsconv.FileNameToDocumentURI(config.fileName))
			}
		} else if config.commandLine != nil {
			before, now := config.commandLine.FileNames(), config.commandLine.ReloadFileNamesOfParsedCommandLine(fs).FileNames()
			if slices.Equal(before, now) {
				continue
			}
			addOthers := func(files, others []tspath.RootedFilePath, to *collections.Set[lsproto.DocumentUri]) {
				known := collections.NewSetFromItems(others...)
				for _, fileName := range files {
					if !known.Has(fileName) {
						to.Add(lsconv.FileNameToDocumentURI(fileName))
					}
				}
			}
			addOthers(now, before, &changes.Created)
			addOthers(before, now, &changes.Deleted)
		}
	}
}

// looksUpOtherwise reports whether a program that goes on with the structure of the
// project's has another answer in fileSystem: a package.json where there was none and
// where it gives files their module format, or what TypeScript 6 looks up again.
func (p *Project) looksUpOtherwise(changed []tspath.PathKey, fileSystem vfs.FS) bool {
	if p.Program == nil || p.host == nil || p.host.sourceFS.lookups == nil {
		return false
	}
	lookups, found := p.host.sourceFS.lookups, false
	lookups.settle(p.host.sourceFS.seenFiles, p.containsFile)
	kind := p.Program.Options().GetModuleResolutionKind()
	ofEachFile := core.ModuleResolutionKindNode16 <= kind && kind <= core.ModuleResolutionKindNodeNext
	lookups.missingPackages.Range(func(path tspath.PathKey) bool {
		found = (ofEachFile || strings.Contains(string(path), "/node_modules/")) && fileSystem.FileExists(tspath.RootedFilePath(path))
		return !found
	})
	return found || p.Program.LooksUpOtherwise(changed, fileSystem)
}

// textsRead returns the files that the configs of the registry were parsed from: a
// client asks to compare the disk with them. An extended config keeps its entry
// when the one that extends it goes, so the entries alone do not tell.
func (c *ConfigFileRegistry) textsRead(caseSensitivity tspath.CaseSensitivity) (files collections.Set[tspath.PathKey]) {
	for path, entry := range c.configs {
		if entry.commandLine == nil {
			continue
		}
		files.Add(path)
		for _, extended := range entry.commandLine.ExtendedSourceFiles() {
			files.Add(caseSensitivity.PathKey(tspath.RootedPath(extended)))
		}
	}
	return files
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

// CloneSnapshotWithOutdatedAutoImports marks what changed on disk of what the
// auto-imports of the snapshot were made from. The registry keeps what serves importingFiles.
func (h *SnapshotHost) CloneSnapshotWithOutdatedAutoImports(ctx context.Context, baseSnapshot *Snapshot, outdated autoimport.Outdated, importingFiles map[tspath.PathKey]tspath.RootedFilePath) *Snapshot {
	return baseSnapshot.Clone(ctx, SnapshotChange{
		reason:             UpdateReasonRequestedLanguageServiceWithAutoImports,
		fs:                 baseSnapshot.fs.uncached(),
		fileSystemOverride: baseSnapshot.fileSystemOverride,
		ResourceRequest:    ResourceRequest{AutoImportFiles: importingFiles, AutoImportsOutdated: outdated},
	}, baseSnapshot.overlays(), nil, nil)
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
		fs:                 baseSnapshot.fs.uncached(), // see AutoImportsOutdated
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
