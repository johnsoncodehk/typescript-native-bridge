package project

// TNB additions to package project, kept out of projectcollectionbuilder.go so its in-place patch
// carries only edits to upstream code.

import (
	"slices"

	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/project/dirty"
	"github.com/microsoft/TypeScript/tsc/internal/project/logging"
	"github.com/microsoft/TypeScript/tsc/internal/tsoptions"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
)

// loadAPIRequestProjects builds the programs of the projects the request opens,
// then the extra roots of every API-opened project: which files are extra, and
// the files that come with a project, are found in its program. The search for
// the project of a file starts at the nearest tsconfig.json, so it does not
// reach a config of another name or directory (`tsc -p tsconfig.app.json`), or
// loads a second project that has the file too.
func (b *ProjectCollectionBuilder) loadAPIRequestProjects(apiRequest *APISnapshotRequest, logger *logging.LogTree) {
	for configFileName := range apiRequest.OpenProjects.Keys() {
		if entry, ok := b.configuredProjects.Load(ConfiguredProjectIDFromPathKey(b.toPathKey(configFileName))); ok {
			b.updateProgram(entry, logger)
		}
	}
	b.updateAPIRootFiles(logger)
}

// updateAPIRootFiles computes, for each API-opened configured project, the set
// of API-opened files that should be added as extra program roots because the
// tsconfig's file list misses them, and rebuilds programs whose set changed.
// A file qualifies when its nearest config file is an API-opened project with a
// non-empty root set (solution-style configs are skipped) and the project's
// program does not already contain it. Previously added roots are kept while
// the file stays API-open so the set is stable across snapshots; closing the
// file removes it.
func (b *ProjectCollectionBuilder) updateAPIRootFiles(logger *logging.LogTree) {
	desired := make(map[tspath.PathKey][]tspath.RootedFilePath)
	// API-supplied extra roots (additionalFiles): host-computed root files the
	// tsconfig expansion misses (e.g. LanguageService getScriptFileNames shim
	// d.ts). Added regardless of the default-project search's node_modules
	// boundary, and also where the config lists no file of its own — the client
	// asserted them as program roots explicitly.
	for configPath, files := range b.apiState.additionalFiles {
		if _, isAPIOpen := b.apiState.openProjects[configPath]; !isAPIOpen {
			continue
		}
		entry, ok := b.configuredProjects.Load(ConfiguredProjectIDFromPathKey(configPath))
		if !ok || entry.Value() == nil {
			continue
		}
		project := entry.Value()
		if project.CommandLine == nil {
			continue
		}
		for _, f := range files {
			// Keep while API-open: a file already added as an extra root must
			// stay in desired or the setAPIRootFiles replacement below drops it
			// on the very next snapshot (svelte2tsx shim d.ts, #5847). Skip
			// only when the program covers the file without an extra root
			// (tsconfig expansion or a normal dependency edge).
			if project.containsFile(b.toPathKey(f)) && !slices.Contains(project.apiRootFiles, f) {
				continue
			}
			desired[configPath] = append(desired[configPath], f)
		}
	}
	if len(b.apiState.openProjects) > 0 {
		for path, file := range b.apiState.openFiles {
			configFileName := b.configFileRegistryBuilder.getConfigFileNameForFile(file.fileName, path, logger)
			if configFileName == "" {
				continue
			}
			configPath := b.toPathKey(configFileName)
			if _, isAPIOpen := b.apiState.openProjects[configPath]; !isAPIOpen {
				continue
			}
			entry, ok := b.configuredProjects.Load(ConfiguredProjectIDFromPathKey(configPath))
			if !ok || entry.Value() == nil {
				continue
			}
			project := entry.Value()
			if project.CommandLine == nil || len(project.CommandLine.FileNames()) == 0 {
				continue
			}
			if slices.Contains(project.apiRootFiles, file.fileName) || !project.containsFile(path) {
				desired[configPath] = append(desired[configPath], file.fileName)
			}
		}
	}
	b.configuredProjects.Range(func(entry *dirty.SyncMapEntry[ConfiguredProjectID, *Project]) bool {
		want := desired[entry.Key().PathKey()]
		// A host's root file that is open too is one root.
		slices.Sort(want)
		want = slices.Compact(want)
		if slices.Equal(entry.Value().apiRootFiles, want) {
			return true
		}
		if logger != nil {
			logger.Logf("Updating API root files for project %s: %v", entry.Key(), want)
		}
		entry.Change(func(p *Project) {
			p.setAPIRootFiles(want)
		})
		b.updateProgram(entry, logger)
		return true
	})
}

// APIConfigFile is the config file a client took the options of a program from.
type APIConfigFile struct {
	FileName tspath.RootedFilePath
	Text     string
}

// APIProgramHost is what a program that a client describes takes from the
// client's host, beside root files, options and texts.
type APIProgramHost struct {
	// ConfigFile is the config file the client took the options from, if any.
	ConfigFile *APIConfigFile
	// ImportedExtensions and RootExtensions: see APIProjectOptions'
	// HostExtensions and RootExtensions.
	ImportedExtensions []string
	RootExtensions     []string
	TypingsLocation    tspath.RootedDirectoryPath
	References         map[tspath.PathKey]*core.CompilerOptions
}

// setAPIHost takes what of the client's host is not in the command line. Must
// be called on a new project or within a dirty entry Change().
func (p *Project) setAPIHost(host *APIProgramHost) {
	p.apiHost = host
	p.apiReferences = nil
	if host != nil {
		p.apiReferences = newAPIReferences(host.References)
	}
}

// withHostInput completes the command line of a program the client describes
// with what stock takes from the host. The extensions the host registered apply
// to the configs of its project references too (configFileRegistryBuilder), so
// they belong to the snapshot, not to the program.
// Ledger(tsgo-extra-file-extensions) — README behavior table row.
func (b *ProjectCollectionBuilder) withHostInput(commandLine *tsoptions.ParsedCommandLine, host *APIProgramHost) *tsoptions.ParsedCommandLine {
	if host != nil {
		if host.ConfigFile != nil {
			commandLine = commandLine.WithConfigFile(host.ConfigFile.FileName, host.ConfigFile.Text, b.fs.fs)
		}
		commandLine = commandLine.WithHostExtensions(host.ImportedExtensions, host.RootExtensions)
	}
	return commandLine.WithExtraFileExtensions(b.configFileRegistryBuilder.extraFileExtensions)
}

// requestedExtensions are the extensions that API requests gave: those that the
// host registered and those that the imports of the described programs reach.
func (s *Snapshot) requestedExtensions(extraFileExtensions []tsoptions.FileExtensionInfo) []string {
	extensions := core.Map(extraFileExtensions, func(x tsoptions.FileExtensionInfo) string { return x.Extension })
	for _, p := range s.ProjectCollection.SyntheticProjects() {
		if p.apiHost != nil {
			extensions = append(extensions, p.apiHost.ImportedExtensions...)
		}
	}
	return extensions
}

// didChangeExtraFileExtensions applies a new extension registration to what the
// old one was applied to: the configs already parsed and the command lines of
// the programs the client described.
func (b *ProjectCollectionBuilder) didChangeExtraFileExtensions() {
	b.configFileRegistryBuilder.configs.Range(func(entry *dirty.SyncMapEntry[tspath.PathKey, *configFileEntry]) bool {
		entry.Change(func(config *configFileEntry) { config.pendingReload = PendingReloadFull })
		return true
	})
	b.syntheticProjects.Range(func(entry *dirty.SyncMapEntry[SyntheticProjectID, *Project]) bool {
		entry.Change(func(p *Project) {
			p.SetCommandLine(p.CommandLine.WithExtraFileExtensions(b.configFileRegistryBuilder.extraFileExtensions))
		})
		return true
	})
}
