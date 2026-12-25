package project

// TNB additions to package project, kept out of projectcollectionbuilder.go so its in-place patch
// carries only edits to upstream code.

import (
	"maps"
	"reflect"
	"slices"
	"sync"

	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/project/dirty"
	"github.com/microsoft/TypeScript/tsc/internal/tsoptions"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
)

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
	// ImportedExtensions are the extensions beyond TypeScript's that the client's module
	// resolution resolves imports to.
	ImportedExtensions []string
	// RootExtensions are the extensions that the client's compiler has for its own: a root
	// file or a reference may have one without allowNonTsExtensions.
	RootExtensions []string
	// UnfoundFiles are files of the client that no import leads to. They are in the program
	// as root files.
	UnfoundFiles []tspath.RootedFilePath
	// TypingsLocation is where the client's typings installer puts the types it installs.
	TypingsLocation tspath.RootedDirectoryPath
	// References are the projects that this one references, directly or through another one,
	// whose options are not what their configs say.
	References map[tspath.PathKey]*APIReference
}

func (h *APIProgramHost) equals(other *APIProgramHost) bool {
	if h == nil || other == nil {
		return h == other
	}
	return reflect.DeepEqual(h.ConfigFile, other.ConfigFile) &&
		slices.Equal(h.ImportedExtensions, other.ImportedExtensions) &&
		slices.Equal(h.RootExtensions, other.RootExtensions) &&
		slices.Equal(h.UnfoundFiles, other.UnfoundFiles) &&
		h.TypingsLocation == other.TypingsLocation &&
		maps.EqualFunc(h.References, other.References, func(a, b *APIReference) bool {
			return reflect.DeepEqual(a.Options, b.Options)
		})
}

// APIReference puts the options that an API client gives for a referenced
// project in place of those that the registry read from disk. The program asks
// for it more than once and compares the answers.
type APIReference struct {
	Options *core.CompilerOptions
	mu      sync.Mutex
	source  *tsoptions.ParsedCommandLine
	wrapped *tsoptions.ParsedCommandLine
}

func (r *APIReference) commandLineOf(source *tsoptions.ParsedCommandLine) *tsoptions.ParsedCommandLine {
	if r == nil || source == nil {
		return source
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.source != source {
		r.source, r.wrapped = source, source.WithCompilerOptions(r.Options)
	}
	return r.wrapped
}

// references are the options that an API client gives for the projects that this one references.
func (p *Project) references() map[tspath.PathKey]*APIReference {
	if p.apiHost == nil {
		return nil
	}
	return p.apiHost.References
}

// withHostInput completes the command line of a program the client describes
// with what stock takes from the host. The extensions the host registered apply
// to the configs of its project references too (configFileRegistryBuilder), so
// they belong to the snapshot, not to the program.
// Ledger(tsgo-extra-file-extensions).
func (b *ProjectCollectionBuilder) withHostInput(commandLine *tsoptions.ParsedCommandLine, host *APIProgramHost) *tsoptions.ParsedCommandLine {
	if host != nil {
		if host.ConfigFile != nil {
			commandLine = commandLine.WithConfigFile(host.ConfigFile.FileName, host.ConfigFile.Text, b.fs.fs)
		}
		commandLine = commandLine.WithHostExtensions(host.ImportedExtensions, host.RootExtensions)
		if len(host.UnfoundFiles) > 0 {
			commandLine = commandLine.WithUnfoundFiles(host.UnfoundFiles)
		}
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
