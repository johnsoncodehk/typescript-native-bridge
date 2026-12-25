package project

// TNB additions to package project, kept out of autoimport.go so its in-place
// patch carries only edits to upstream code.

import (
	"github.com/microsoft/TypeScript/tsc/internal/ls/autoimport"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs"
	"github.com/zeebo/xxh3"
)

// newRegistryFS returns the file system that a registry is made with. It writes
// down what it is asked for, like that of a program build (lookupRecord), and each
// answer as it comes: no snapshot keeps them, for it does not keep the files.
func newRegistryFS(source *autoImportBuilderFS) *sourceFS {
	fs := newSourceFS(true, source)
	fs.lookups.built = true
	return fs
}

// For implements autoimport.RegistryCloneHost.
func (a *autoImportRegistryCloneHost) For(packageName string) autoimport.RegistryCloneHost {
	own := a.packages[packageName]
	if own == nil {
		own = &autoImportRegistryCloneHost{projectCollection: a.projectCollection, parseCache: a.parseCache, fs: newRegistryFS(a.fs.source.(*autoImportBuilderFS))}
		if a.packages == nil {
			a.packages = make(map[string]*autoImportRegistryCloneHost)
		}
		a.packages[packageName] = own
	}
	return own
}

// Asked implements autoimport.RegistryCloneHost.
func (a *autoImportRegistryCloneHost) Asked(visit func(reader string, lookup autoimport.Lookup)) {
	a.fs.asked(func(lookup autoimport.Lookup) { visit("", lookup) })
	for packageName, own := range a.packages {
		own.fs.asked(func(lookup autoimport.Lookup) { visit(packageName, lookup) })
	}
}

func (fs *sourceFS) asked(visit func(lookup autoimport.Lookup)) {
	source := fs.source.(*autoImportBuilderFS)
	fs.seenFiles.Range(func(path tspath.PathKey, fileName tspath.RootedFilePath) bool {
		lookup := autoimport.Lookup{Name: fileName.AsPath(), Asked: autoimport.AskedFile}
		if entries, ok := fs.lookups.listed.Load(path); ok {
			lookup.Asked, lookup.Answer = autoimport.AskedNames, autoimport.HashOfNames(entries)
		} else if fs.lookups.missingFiles.Has(path) {
			lookup.Asked = autoimport.AskedMissingFile
		} else {
			lookup.Answer = source.hashOf(path)
		}
		visit(lookup)
		return true
	})
	fs.missingDirectories.Range(func(path tspath.PathKey) bool {
		visit(autoimport.Lookup{Name: tspath.RootedPath(fs.missingSpelling(path)), Asked: autoimport.AskedMissingDirectory})
		return true
	})
}

// hashOf returns the hash of the text that the file was read with, zero if nothing
// has read it.
func (a *autoImportBuilderFS) hashOf(path tspath.PathKey) (hash xxh3.Uint128) {
	if cached, ok := a.snapshotFSBuilder.cacheFiles.Load(path); ok {
		if file := cached.Value(); file != nil && !file.needsReload {
			return file.Hash()
		}
	} else if file, ok := a.untrackedFiles.Load(path); ok && file != nil {
		return file.Hash()
	}
	return hash
}

// OutdatedAutoImports adds to outdated what the auto-imports of the snapshot were
// made from, where files or directories with these names came, went or were written.
func (s *Snapshot) OutdatedAutoImports(events []LookupEvents, outdated *autoimport.Outdated) {
	for _, event := range events {
		s.AutoImports.OutdatedBy(s.fs.uncached(), event.Directory, event.Names, outdated)
	}
}

// AutoImportsOutdatedNow is OutdatedAutoImports for what nobody has told of.
func (s *Snapshot) AutoImportsOutdatedNow(outdated *autoimport.Outdated) {
	fs := s.fs.uncached()
	s.AutoImports.OutdatedNow(fs, s.textsOf(fs), outdated)
}

// AutoImportsOutdatedOf is OutdatedAutoImports for files that may be as before.
func (s *Snapshot) AutoImportsOutdatedOf(files []tspath.RootedFilePath, outdated *autoimport.Outdated) {
	fs := s.fs.uncached()
	s.AutoImports.OutdatedOf(fs, s.textsOf(fs), files, outdated)
}

func (s *Snapshot) textsOf(fs vfs.FS) autoimport.TextOf {
	return func(name tspath.RootedFilePath) (hash xxh3.Uint128, exists bool, isLayer bool) {
		return s.host.diskTexts.hashOf(fs, s.fs.caseSensitivity.PathKey(name.AsPath()), name)
	}
}
