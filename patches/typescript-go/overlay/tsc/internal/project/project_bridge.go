package project

// TNB additions to package project, kept out of project.go so its in-place
// patch carries only edits to upstream code.

import (
	"fmt"
	"slices"

	"github.com/microsoft/TypeScript/tsc/internal/bundled"
	"github.com/microsoft/TypeScript/tsc/internal/collections"
	"github.com/microsoft/TypeScript/tsc/internal/ls/autoimport"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/zeebo/xxh3"
)

// LookupLocations is where a client has to watch the disk for a project of a
// snapshot, as a bridge host has no LSP file watching: what the program's build
// looked up without the program holding it — failed module and type-reference
// lookups, package.json files —, and what the auto-imports were made from. The
// client tells of every event there, and ChangedLookups says what it means. The
// configs are not among them: the client parses those itself, watches them, and
// names the ones that changed.
type LookupLocations struct {
	// Key stays while the locations do.
	Key     string
	Folders []*LookupFolder
	// Packages are the outermost node_modules of the packages that the auto-imports
	// were made from.
	Packages []string
}

// LookupFolder has the names that were looked up in a directory, spelled as
// they were (sourceFS.seenFiles, missingSpelling) and not as paths: the host's
// watchers are named from them, as stock's are from a failed lookup.
type LookupFolder struct {
	Directory string `json:"directory"`
	// Listed: all names in the directory were the lookup.
	Listed bool `json:"listed,omitempty"`
	// ReadFiles are files that are on disk.
	ReadFiles          []string `json:"readFiles,omitempty"`
	MissingFiles       []string `json:"missingFiles,omitempty"`
	MissingDirectories []string `json:"missingDirectories,omitempty"`
}

// LookupEvents are the names of files and directories that came, went or were
// written in a directory.
type LookupEvents struct {
	Directory tspath.RootedDirectoryPath
	Names     []string
}

// SharesStructure reports whether the programs of both projects are of the same
// build: a clone keeps the files, the resolutions, and the record of the lookups.
func (p *Project) SharesStructure(other *Project) bool {
	return p.host != nil && other.host != nil && p.host.sourceFS.lookups != nil && p.host.sourceFS.lookups == other.host.sourceFS.lookups
}

type lookupLocationsEntry struct {
	seenSize, missingSize int
	key                   string
	folders               []*LookupFolder
	// above are the directories that have something at or below them that was looked up.
	above collections.Set[tspath.PathKey]
}

type lookupFolders struct {
	folders []*LookupFolder
	at      map[string]*LookupFolder
}

func (f *lookupFolders) of(directory tspath.RootedDirectoryPath) *LookupFolder {
	folder := f.at[directory.AsString()]
	if folder == nil {
		folder = &LookupFolder{Directory: directory.AsString()}
		if f.at == nil {
			f.at = make(map[string]*LookupFolder)
		}
		f.at[folder.Directory] = folder
		f.folders = append(f.folders, folder)
	}
	return folder
}

// lookupLocations returns what the program's build looked up. The
// answer is kept with the lookups, as the host asks after every edit and an edit
// almost always clones the program, which keeps them. The sets only grow, and
// one may still grow after an answer was served: a later builder's clone host
// tracks into it until that snapshot freezes. The program side of the answer
// (seen paths the program does not hold) is the same along the chain: a clone
// holds the same files. Nil if the project has no program of its own lookups.
func (p *Project) lookupLocations() *lookupLocationsEntry {
	if p.host == nil || p.host.sourceFS.lookups == nil {
		return nil
	}
	fs, lookups := p.host.sourceFS, p.host.sourceFS.lookups
	lookups.settle(fs.seenFiles, p.containsFile)
	seenSize, missingSize := fs.seenFiles.Size(), fs.missingDirectories.Size()
	if e := lookups.locations.Load(); e != nil && e.seenSize == seenSize && e.missingSize == missingSize {
		return e
	}
	locations := &lookupLocationsEntry{seenSize: seenSize, missingSize: missingSize}
	var folders lookupFolders
	// The names come in no order.
	var count int
	var hash uint64
	note := func(name string, kind uint64) {
		count++
		hash += xxh3.HashStringSeed(name, kind)
	}
	noteAbove := func(path tspath.PathKey) {
		for path = path.Parent(); locations.above.AddIfAbsent(path) && path.Parent() != path; {
			path = path.Parent()
		}
	}
	fs.seenFiles.Range(func(path tspath.PathKey, fileName tspath.RootedFilePath) bool {
		noteAbove(path)
		folder, name := fileName.Directory(), fileName.BaseName()
		if _, ok := lookups.listed.Load(path); ok {
			folders.of(tspath.RootedDirectoryPath(fileName)).Listed = true
			note(fileName.AsString(), 1)
		} else if p.containsFile(path) {
			return true
		} else if lookups.missingFiles.Has(path) {
			folders.of(folder).MissingFiles = append(folders.of(folder).MissingFiles, name)
			note(fileName.AsString(), 2)
		} else if lookups.readFiles.Has(path) && name == "package.json" { // the others are configs, see LookupLocations
			folders.of(folder).ReadFiles = append(folders.of(folder).ReadFiles, name)
			note(fileName.AsString(), 3)
		} else {
			note(fileName.AsString(), 4)
		}
		return true
	})
	fs.missingDirectories.Range(func(path tspath.PathKey) bool {
		name := tspath.RootedPath(fs.missingSpelling(path))
		folder := folders.of(name.Directory())
		folder.MissingDirectories = append(folder.MissingDirectories, name.BaseName())
		note(name.AsString(), 5)
		noteAbove(path)
		return true
	})
	locations.key, locations.folders = fmt.Sprintf("%d:%x", count, hash), folders.folders
	lookups.locations.Store(locations)
	return locations
}

// LookupLocations returns the locations for the project of the snapshot; see the
// type. known is the key of those that the client has: it gets the key alone if they are the
// same. autoImports is the snapshot with the auto-imports that were prepared last.
func (s *Snapshot) LookupLocations(p *Project, autoImports *Snapshot, known string) *LookupLocations {
	program := p.lookupLocations()
	if program == nil {
		return &LookupLocations{}
	}
	registry := autoImports.AutoImports
	locations := &LookupLocations{Key: fmt.Sprintf("%s:%d", program.key, registry.WatchedVersion())}
	if locations.Key == known {
		return locations
	}
	var reads lookupFolders
	var packages collections.Set[string]
	registry.Watched(func(name tspath.RootedPath, asked autoimport.Asked) {
		if asked&autoimport.AskedPackage != 0 {
			_, nodeModules, _ := s.CaseSensitivity().SplitFilePathAtComponent(tspath.RootedDirectoryPath(name).ResolveFile("package.json"), "node_modules")
			packages.Add(nodeModules.AsString())
			if asked&autoimport.AskedPackageJson != 0 {
				folder := reads.of(tspath.RootedDirectoryPath(name))
				folder.ReadFiles = append(folder.ReadFiles, "package.json")
			}
			return
		}
		if asked&autoimport.AskedNames != 0 {
			reads.of(tspath.RootedDirectoryPath(name)).Listed = true
			return
		}
		switch folder, base := reads.of(name.Directory()), name.BaseName(); {
		case asked&autoimport.AskedMissingDirectory != 0:
			folder.MissingDirectories = append(folder.MissingDirectories, base)
		case asked&autoimport.AskedMissingFile != 0:
			folder.MissingFiles = append(folder.MissingFiles, base)
		default:
			folder.ReadFiles = append(folder.ReadFiles, base)
		}
	})
	locations.Folders = slices.Concat(program.folders, reads.folders)
	for name := range packages.Keys() {
		locations.Packages = append(locations.Packages, name)
	}
	return locations
}

// changedPlaces are the paths that a lookup can end otherwise for.
type changedPlaces struct {
	// all is for a client that does not know what has changed.
	all bool
	// at is for these paths, below also for what is below them.
	at, below collections.Set[tspath.PathKey]
}

func (c *changedPlaces) has(path tspath.PathKey) bool {
	if c.all || c.at.Has(path) {
		return true
	}
	if c.below.Len() == 0 {
		return false
	}
	_, found := path.ForEachAncestorDirectory(func(path tspath.PathKey) (struct{}, bool) { return struct{}{}, c.below.Has(path) })
	return found
}

// changedBy returns the places where the program's lookups, or the files that it
// has, are not certain after the events: most events are of files that nobody has
// looked for.
func (p *Project) changedBy(events []LookupEvents) *changedPlaces {
	changed, locations, fs := &changedPlaces{}, p.lookupLocations(), p.host.sourceFS
	for _, event := range events {
		directory := fs.caseSensitivity.PathKey(event.Directory.AsPath())
		// What is in a directory that was missing.
		for path := directory; path.Parent() != path; path = path.Parent() {
			if fs.missingDirectories.Has(path) {
				changed.at.Add(path)
			}
		}
		if _, ok := fs.lookups.listed.Load(directory); ok {
			changed.at.Add(directory)
		}
		for _, name := range event.Names {
			path := fs.caseSensitivity.PathKey(event.Directory.ResolveDirectory(name).AsPath())
			if locations.above.Has(path) {
				changed.below.Add(path)
			} else {
				changed.at.Add(path)
			}
		}
	}
	return changed
}

// ChangedLookups looks up again what the project of the snapshot was made from,
// where the client tells of events; everywhere, if events is nil. It returns what
// ends otherwise now: files as changed, and as created too if they were missing;
// directories that were missing, or that have other names now where all names were the
// lookup, as created. files are files of the program that nobody has watched since it
// read them.
func (s *Snapshot) ChangedLookups(p *Project, events []LookupEvents, files []tspath.RootedFilePath) (changed, created []string) {
	if p.host == nil || p.host.sourceFS.lookups == nil {
		return nil, nil
	}
	places := &changedPlaces{all: true}
	if events != nil {
		places = p.changedBy(events)
	}
	fs, lookups, now := p.host.sourceFS, p.host.sourceFS.lookups, s.fs.uncached()
	lookups.settle(fs.seenFiles, p.containsFile)
	lookAt := func(path tspath.PathKey, fileName tspath.RootedFilePath) {
		if entries, ok := lookups.listed.Load(path); ok {
			if !slices.Equal(listedNames(entries), listedNames(now.GetAccessibleEntries(tspath.RootedDirectoryPath(fileName)))) {
				created = append(created, fileName.AsString())
			}
		} else if p.containsFile(path) {
			if !places.all {
				files = append(files, fileName)
			}
		} else if wasMissing := lookups.missingFiles.Has(path); now.FileExists(fileName) == wasMissing {
			changed = append(changed, fileName.AsString())
			if wasMissing {
				created = append(created, fileName.AsString()) // the config of a reference can include it
			}
		} else if real, ok := lookups.realpaths.Load(path); ok && now.Realpath(fileName.AsPath()) != real {
			changed = append(changed, fileName.AsString())
		} else if lookups.readFiles.Has(path) && !places.all {
			files = append(files, fileName)
		}
	}
	lookAtMissing := func(path tspath.PathKey) {
		if name := fs.missingSpelling(path); now.DirectoryExists(tspath.RootedDirectoryPath(name)) {
			created = append(created, name)
		}
	}
	if places.all || places.below.Len() > 0 {
		fs.seenFiles.Range(func(path tspath.PathKey, fileName tspath.RootedFilePath) bool {
			if places.has(path) {
				lookAt(path, fileName)
			}
			return true
		})
		fs.missingDirectories.Range(func(path tspath.PathKey) bool {
			if places.has(path) {
				lookAtMissing(path)
			}
			return true
		})
	} else {
		for path := range places.at.Keys() {
			if fileName, ok := fs.seenFiles.Load(path); ok {
				lookAt(path, fileName)
			}
			if fs.missingDirectories.Has(path) {
				lookAtMissing(path)
			}
		}
	}
	var texts FileChangeSummary
	s.fs.addDiskChanges(now, &s.host.diskTexts, bundled.LibPath(), nil, files, s.lookedUp, &texts)
	for _, set := range []collections.Set[lsproto.DocumentUri]{texts.Changed, texts.Deleted} {
		for uri := range set.Keys() {
			changed = append(changed, uri.FileName().AsString())
		}
	}
	return changed, created
}
