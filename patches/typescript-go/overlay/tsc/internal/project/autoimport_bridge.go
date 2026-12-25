package project

// TNB additions to package project, kept out of autoimport.go so its in-place
// patch carries only edits to upstream code.

import (
	"github.com/microsoft/TypeScript/tsc/internal/ls/autoimport"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
)

// newRegistryFS returns the file system that a registry is made with. It writes
// down what it is asked for, like that of a program build (lookupRecord), and each
// answer as it comes: no snapshot keeps them, for it does not keep the files.
func newRegistryFS(source FileSource) *sourceFS {
	fs := newSourceFS(true, source)
	fs.lookups.built = true
	return fs
}

// For implements autoimport.RegistryCloneHost.
func (a *autoImportRegistryCloneHost) For(packageName string) autoimport.RegistryCloneHost {
	own := a.packages[packageName]
	if own == nil {
		own = &autoImportRegistryCloneHost{projectCollection: a.projectCollection, parseCache: a.parseCache, fs: newRegistryFS(a.fs.source)}
		if a.packages == nil {
			a.packages = make(map[string]*autoImportRegistryCloneHost)
		}
		a.packages[packageName] = own
	}
	return own
}

// Asked implements autoimport.RegistryCloneHost.
func (a *autoImportRegistryCloneHost) Asked(visit func(reader string, name tspath.RootedPath, asked autoimport.Asked)) {
	a.fs.asked(func(name tspath.RootedPath, asked autoimport.Asked) { visit("", name, asked) })
	for packageName, own := range a.packages {
		own.fs.asked(func(name tspath.RootedPath, asked autoimport.Asked) { visit(packageName, name, asked) })
	}
}

func (fs *sourceFS) asked(visit func(name tspath.RootedPath, asked autoimport.Asked)) {
	fs.seenFiles.Range(func(path tspath.PathKey, fileName tspath.RootedFilePath) bool {
		asked := autoimport.AskedFile
		if _, ok := fs.lookups.listed.Load(path); ok {
			asked = autoimport.AskedNames
		} else if fs.lookups.missingFiles.Has(path) {
			asked = autoimport.AskedMissingFile
		}
		visit(fileName.AsPath(), asked)
		return true
	})
	fs.missingDirectories.Range(func(path tspath.PathKey) bool {
		visit(tspath.RootedPath(fs.missingSpelling(path)), autoimport.AskedMissingDirectory)
		return true
	})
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
	s.AutoImports.OutdatedNow(s.fs.uncached(), outdated)
}
