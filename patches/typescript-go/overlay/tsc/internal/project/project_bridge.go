package project

// TNB additions to package project, kept out of project.go so its in-place
// patch carries only edits to upstream code.

import (
	"fmt"
	"slices"
	"time"

	"github.com/microsoft/TypeScript/tsc/internal/bundled"
	"github.com/microsoft/TypeScript/tsc/internal/collections"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/zeebo/xxh3"
)

// LookupLocations is what the build of a project's program looked up without
// the program holding it — failed module and type-reference lookups,
// package.json files — by directory. It is what markFilesChanged keys on: a
// changed or deleted path dirties the project when SeenFile holds it, a created
// one also when a missing directory is its ancestor. A bridge host has no LSP
// file watching, so it finds out about them itself: createWatchProgram and
// tsserver watch the names, and a host that creates one program after another
// looks at the times of the directories (a directory changes when a name comes
// or goes, and is another one when a link to it moves) and of the files in Read.
type LookupLocations struct {
	// Key stays while the names do, and what was found of them. Since is when the lookups began.
	Key   string
	Since time.Time
	// Read are the files whose text the build took, by their full names.
	Read    []string
	Folders []*LookupFolder
}

// LookupFolder has the names that were looked up in a directory, spelled as
// they were (sourceFS.seenFiles, missingSpelling) and not as paths: the host's
// watchers are named from them, as stock's are from a failed lookup.
type LookupFolder struct {
	Directory string `json:"directory"`
	// Listed: all names in the directory were the lookup.
	Listed             bool     `json:"listed,omitempty"`
	FoundFiles         []string `json:"foundFiles,omitempty"`
	MissingFiles       []string `json:"missingFiles,omitempty"`
	MissingDirectories []string `json:"missingDirectories,omitempty"`
}

type lookupLocationsEntry struct {
	seenSize, missingSize int
	locations             *LookupLocations
}

// SharesStructure reports whether the programs of both projects are of the same
// build: a clone keeps the files, the resolutions, and the record of the lookups.
func (p *Project) SharesStructure(other *Project) bool {
	return p.host != nil && other.host != nil && p.host.sourceFS.lookups != nil && p.host.sourceFS.lookups == other.host.sourceFS.lookups
}

// LookupLocations returns the project's lookup locations; see the type. The
// answer is kept with the lookups, as the host asks after every edit and an edit
// almost always clones the program, which keeps them. The sets only grow, and
// one may still grow after an answer was served: a later builder's clone host
// tracks into it until that snapshot freezes. The program side of the answer
// (seen paths the program does not hold) is the same along the chain: a clone
// holds the same files.
func (p *Project) LookupLocations() *LookupLocations {
	if p.host == nil || p.host.sourceFS.lookups == nil {
		return &LookupLocations{}
	}
	fs, lookups := p.host.sourceFS, p.host.sourceFS.lookups
	lookups.settle(fs.seenFiles, p.containsFile)
	seenSize, missingSize := fs.seenFiles.Size(), fs.missingDirectories.Size()
	if e := lookups.locations.Load(); e != nil && e.seenSize == seenSize && e.missingSize == missingSize {
		return e.locations
	}
	locations := &LookupLocations{Since: lookups.since}
	folders := make(map[tspath.PathKey]*LookupFolder)
	// The names come in no order.
	var count int
	var hash uint64
	folderAt := func(path tspath.PathKey, directory tspath.RootedDirectoryPath) *LookupFolder {
		folder := folders[path]
		if folder == nil {
			folder = &LookupFolder{Directory: directory.AsString()}
			folders[path] = folder
			locations.Folders = append(locations.Folders, folder)
		}
		return folder
	}
	folderOf := func(path tspath.PathKey, name tspath.RootedPath) *LookupFolder {
		count++
		hash += xxh3.HashString(name.AsString())
		return folderAt(path.Parent(), name.Directory())
	}
	fs.seenFiles.Range(func(path tspath.PathKey, fileName tspath.RootedFilePath) bool {
		if _, ok := lookups.listed.Load(path); ok {
			folderAt(path, tspath.RootedDirectoryPath(fileName)).Listed = true
			hash += xxh3.HashStringSeed(fileName.AsString(), 2)
			return true
		}
		if p.containsFile(path) {
			return true
		}
		folder := folderOf(path, fileName.AsPath())
		if lookups.missingFiles.Has(path) {
			folder.MissingFiles = append(folder.MissingFiles, fileName.BaseName())
			hash += xxh3.HashStringSeed(fileName.AsString(), 3)
		} else {
			folder.FoundFiles = append(folder.FoundFiles, fileName.BaseName())
		}
		if lookups.readFiles.Has(path) {
			locations.Read = append(locations.Read, fileName.AsString())
			hash += xxh3.HashStringSeed(fileName.AsString(), 1)
		}
		return true
	})
	fs.missingDirectories.Range(func(path tspath.PathKey) bool {
		name := tspath.RootedPath(fs.missingSpelling(path))
		folder := folderOf(path, name)
		folder.MissingDirectories = append(folder.MissingDirectories, name.BaseName())
		return true
	})
	locations.Key = fmt.Sprintf("%d:%x", count, hash)
	lookups.locations.Store(&lookupLocationsEntry{seenSize, missingSize, locations})
	return locations
}

// ChangedLookups looks up again the names in the given directories (in all, if nil)
// that the build of the program of the snapshot's project p looked up, and returns those
// that end otherwise now: files as changed, directories that were missing, or
// that have other names now where all names were the lookup, as created. files are
// files of the program: the ones with another text now are among the changed.
func (s *Snapshot) ChangedLookups(p *Project, folders []tspath.RootedDirectoryPath, files []tspath.RootedFilePath) (changed, created []string) {
	var changes FileChangeSummary
	s.fs.addDiskChanges(s.fs.uncached(), &s.host.diskTexts, bundled.LibPath(), nil, files, s.lookedUp, &changes)
	for _, set := range []collections.Set[lsproto.DocumentUri]{changes.Changed, changes.Deleted} {
		for uri := range set.Keys() {
			changed = append(changed, uri.FileName().AsString())
		}
	}
	if p.host == nil || p.host.sourceFS.lookups == nil {
		return nil, nil
	}
	fs, lookups, now := p.host.sourceFS, p.host.sourceFS.lookups, s.fs.uncached()
	lookups.settle(fs.seenFiles, p.containsFile)
	asked := collections.NewSetWithSizeHint[tspath.PathKey](len(folders))
	for _, folder := range folders {
		asked.Add(fs.caseSensitivity.PathKey(folder.AsPath()))
	}
	in := func(folder tspath.PathKey) bool { return folders == nil || asked.Has(folder) }
	fs.seenFiles.Range(func(path tspath.PathKey, fileName tspath.RootedFilePath) bool {
		if entries, ok := lookups.listed.Load(path); ok {
			if in(path) && !slices.Equal(listedNames(entries), listedNames(now.GetAccessibleEntries(tspath.RootedDirectoryPath(fileName)))) {
				created = append(created, fileName.AsString())
			}
			return true
		}
		if !in(path.Parent()) || p.containsFile(path) {
			return true
		}
		if now.FileExists(fileName) == lookups.missingFiles.Has(path) {
			changed = append(changed, fileName.AsString())
		} else if real, ok := lookups.realpaths.Load(path); ok && now.Realpath(fileName.AsPath()) != real {
			changed = append(changed, fileName.AsString())
		}
		return true
	})
	fs.missingDirectories.Range(func(path tspath.PathKey) bool {
		if name := fs.missingSpelling(path); in(path.Parent()) && now.DirectoryExists(tspath.RootedDirectoryPath(name)) {
			created = append(created, name)
		}
		return true
	})
	return changed, created
}
