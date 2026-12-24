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

// resolveWireOptionPaths normalizes the path-valued compiler options a client
// may legitimately send in relative form (a hand-rolled LanguageService host
// passes tsconfig text values verbatim — e.g. tsBuildInfoFile "./.tsbuildinfo")
// against the config directory, mirroring what Go's own tsconfig parse does
// with IsFilePath options (normalizeNonListOptionValue). Stock parseCommandLine
// output is already absolute and passes through unchanged. Field list mirrors
// the IsFilePath declarations in tsoptions (scalar + list-element paths);
// mapRoot/sourceRoot stay verbatim, as in both parsers.
func resolveWireOptionPaths(options *core.CompilerOptions, configFileName tspath.RootedFilePath) *core.CompilerOptions {
	configDir := configFileName.Directory()
	dir := func(value tspath.RootedDirectoryPath) tspath.RootedDirectoryPath {
		if value == "" {
			return value
		}
		return configDir.ResolveDirectory(string(value))
	}
	file := func(value tspath.RootedFilePath) tspath.RootedFilePath {
		if value == "" {
			return value
		}
		return configDir.ResolveFile(string(value))
	}
	dirs := func(values []tspath.RootedDirectoryPath) []tspath.RootedDirectoryPath {
		if values == nil {
			return nil
		}
		out := make([]tspath.RootedDirectoryPath, len(values))
		for i, v := range values {
			out[i] = dir(v)
		}
		return out
	}
	options.ConfigFilePath = configFileName
	options.OutDir = dir(options.OutDir)
	options.RootDir = dir(options.RootDir)
	options.DeclarationDir = dir(options.DeclarationDir)
	options.OutFile = file(options.OutFile)
	options.TsBuildInfoFile = file(options.TsBuildInfoFile)
	options.BaseUrl = dir(options.BaseUrl)
	options.PathsBasePath = dir(options.PathsBasePath)
	options.TypeRoots = dirs(options.TypeRoots)
	options.RootDirs = dirs(options.RootDirs)
	return options
}

// loadAPIRequestProjects builds the programs of the projects the request opens,
// with their extra roots: the files that come with a project are found in its
// program. The search for the project of a file starts at the nearest
// tsconfig.json, so it does not reach a config of another name or directory
// (`tsc -p tsconfig.app.json`), or loads a second project that has the file too.
func (b *ProjectCollectionBuilder) loadAPIRequestProjects(apiRequest *APISnapshotRequest, logger *logging.LogTree) {
	if apiRequest.OpenProjects == nil {
		return
	}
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
	// boundary — the client asserted them as program roots explicitly.
	for configPath, files := range b.apiState.additionalFiles {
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
		slices.Sort(want)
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

// withHostInput completes the command line of a program the client describes
// with what stock takes from the host: the config file the options came from,
// and the extensions the host registered. The second applies to the configs of
// its project references too (configFileRegistryBuilder), so it belongs to the
// snapshot, not to the program.
// Ledger(tsgo-extra-file-extensions) — README behavior table row.
func (b *ProjectCollectionBuilder) withHostInput(commandLine *tsoptions.ParsedCommandLine, configFile *APIConfigFile) *tsoptions.ParsedCommandLine {
	if configFile != nil {
		commandLine = commandLine.WithConfigFile(configFile.FileName, configFile.Text, b.fs.fs)
	}
	return commandLine.WithExtraFileExtensions(b.configFileRegistryBuilder.extraFileExtensions)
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
