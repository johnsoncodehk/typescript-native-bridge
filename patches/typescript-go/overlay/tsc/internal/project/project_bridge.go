package project

// TNB additions to package project, kept out of project.go so its in-place
// patch carries only edits to upstream code.

import (
	"fmt"
	"hash/fnv"
	"maps"
	"runtime"
	"slices"
	"sync"
	"time"
	"weak"

	"github.com/microsoft/TypeScript/tsc/internal/collections"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/tsoptions"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
)

// LookupLocations is what the build of a project's program probed without the
// program holding it — failed module and type-reference lookups, package.json
// reads — the directories whose names it took (Listed) and those it found
// missing, all sorted, with Key naming them (counts and FNV-64a of the lists).
// They are what
// markFilesChanged keys on: a changed or deleted path dirties the project
// when SeenFile holds it, a created one also when a missing directory is its
// ancestor. A bridge host that has no LSP file watching (createWatchProgram,
// tsserver) watches them so the events that dirty the project reach Go. Each
// is the name it was looked up under (sourceFS.spelling), not its path: the
// host's watchers are named from it, as stock's are from a failed lookup.
type LookupLocations struct {
	Key                string
	Files              []string
	Listed             []string
	MissingDirectories []string
}

// lookupSets names the tracked sets of one program build: a cloned program's
// host takes over its predecessor's sets (updateProgram, and the
// missing-directories stopgap), so every program of a chain of clones answers
// from the same pair.
type lookupSets struct {
	seen    weak.Pointer[collections.SyncMap[tspath.PathKey, tspath.RootedFilePath]]
	missing weak.Pointer[collections.SyncSet[tspath.PathKey]]
}

type lookupLocationsEntry struct {
	seenSize, missingSize int
	locations             *LookupLocations
}

// lookupLocationsCache holds the answer per pair of sets, so the host's ask
// after every edit (an edit almost always clones) does not redo the walk,
// sort and hash (~1 ms on 1,700 lookups). An entry is valid while the sets
// have the sizes it was computed at: the sets only grow, and one may still
// grow after an answer was served — a later builder's clone host tracks into
// it until that snapshot freezes. The program side of the answer (seen paths
// the program does not hold) is the same along the chain: a clone holds the
// same files. An entry goes when its seen set is collected.
var lookupLocationsCache sync.Map // lookupSets -> *lookupLocationsEntry

// LookupLocations returns the project's lookup locations; see the type.
func (p *Project) LookupLocations() *LookupLocations {
	if p.host == nil || p.host.sourceFS.seenFiles == nil {
		return newLookupLocations(nil, nil, nil)
	}
	seen, missing := p.host.sourceFS.seenFiles, p.host.sourceFS.missingDirectories
	sets := lookupSets{weak.Make(seen), weak.Make(missing)}
	seenSize, missingSize := seen.Size(), missing.Size()
	if e, ok := lookupLocationsCache.Load(sets); ok {
		if e := e.(*lookupLocationsEntry); e.seenSize == seenSize && e.missingSize == missingSize {
			return e.locations
		}
	}
	var files, listed, missingDirectories []string
	seen.Range(func(path tspath.PathKey, fileName tspath.RootedFilePath) bool {
		if _, ok := p.host.sourceFS.lookups.listed.Load(path); ok {
			listed = append(listed, fileName.AsString())
		} else if p.Program == nil || p.Program.GetSourceFileByPath(path) == nil {
			files = append(files, fileName.AsString())
		}
		return true
	})
	missing.Range(func(path tspath.PathKey) bool {
		missingDirectories = append(missingDirectories, p.host.sourceFS.missingSpelling(path))
		return true
	})
	slices.Sort(files)
	slices.Sort(listed)
	slices.Sort(missingDirectories)
	locations := newLookupLocations(files, listed, missingDirectories)
	if _, loaded := lookupLocationsCache.Swap(sets, &lookupLocationsEntry{seenSize, missingSize, locations}); !loaded {
		runtime.AddCleanup(seen, func(sets lookupSets) { lookupLocationsCache.Delete(sets) }, sets)
	}
	return locations
}

func newLookupLocations(files, listed, missingDirectories []string) *LookupLocations {
	h := fnv.New64a()
	for _, names := range [][]string{files, listed, missingDirectories} {
		for _, name := range names {
			h.Write([]byte(name))
			h.Write([]byte{0})
		}
		h.Write([]byte{1})
	}
	return &LookupLocations{
		Key:                fmt.Sprintf("%d:%d:%d:%x", len(files), len(listed), len(missingDirectories), h.Sum64()),
		Files:              files,
		Listed:             listed,
		MissingDirectories: missingDirectories,
	}
}

// LookupFolders is where the disk has to be looked at again to know whether the
// lookups of a program's build would end as they did: Read are the files whose
// text the build took without the program holding them (package.json), Folders
// the directories of all else it looked up, since a directory changes when a
// name comes or goes and is another one when a link to it moves. In
// element-plus these are 600 directories for 8,000 names. Since is when the
// lookups began, Key names them.
type LookupFolders struct {
	Key     string
	Since   time.Time
	Read    []string
	Folders []string
}

// LookupFolders returns the project's lookup folders; see the type. The answer
// carries no lists when known is still the key.
func (p *Project) LookupFolders(known string) *LookupFolders {
	if p.host == nil || p.host.sourceFS.lookups == nil {
		return &LookupFolders{}
	}
	fs, lookups := p.host.sourceFS, p.host.sourceFS.lookups
	result := &LookupFolders{
		// The sets of a chain of clones may grow.
		Key:   fmt.Sprintf("%d:%d:%d", lookups.since.UnixNano(), fs.seenFiles.Size(), fs.missingDirectories.Size()),
		Since: lookups.since,
	}
	if result.Key == known {
		return result
	}
	folders := make(map[tspath.PathKey]string)
	fs.seenFiles.Range(func(path tspath.PathKey, fileName tspath.RootedFilePath) bool {
		if _, ok := lookups.listed.Load(path); ok {
			folders[path] = fileName.AsString()
		} else if p.Program == nil || p.Program.GetSourceFileByPath(path) == nil {
			if parent := path.Parent(); folders[parent] == "" {
				folders[parent] = fileName.Directory().AsString()
			}
			if lookups.readFiles.Has(path) {
				result.Read = append(result.Read, fileName.AsString())
			}
		}
		return true
	})
	fs.missingDirectories.Range(func(path tspath.PathKey) bool {
		if parent := path.Parent(); folders[parent] == "" {
			folders[parent] = tspath.RootedFilePath(fs.missingSpelling(path)).Directory().AsString()
		}
		return true
	})
	result.Folders = slices.Collect(maps.Values(folders))
	return result
}

// ChangedLookups looks up again, on disk, the names in the given folders that
// the build of the project's program looked up, and returns those that end
// otherwise: files (and listed directories) as changed, directories that were
// missing as created. The text of a file is not compared.
func (s *Session) ChangedLookups(project ID, folders []tspath.RootedDirectoryPath) (changed, created []string) {
	snapshot := s.Snapshot()
	p := snapshot.ProjectCollection.GetProject(project)
	if p == nil || p.host == nil || p.host.sourceFS.lookups == nil {
		return nil, nil
	}
	fs, lookups, disk := p.host.sourceFS, p.host.sourceFS.lookups, s.fs
	in := collections.NewSetWithSizeHint[tspath.PathKey](len(folders))
	for _, folder := range folders {
		in.Add(fs.caseSensitivity.PathKey(folder.AsPath()))
	}
	fs.seenFiles.Range(func(path tspath.PathKey, fileName tspath.RootedFilePath) bool {
		if names, ok := lookups.listed.Load(path); ok {
			if in.Has(path) && !slices.Equal(names, listedNames(disk.GetAccessibleEntries(tspath.RootedDirectoryPath(fileName)))) {
				changed = append(changed, fileName.AsString())
			}
			return true
		}
		if !in.Has(path.Parent()) || p.Program != nil && p.Program.GetSourceFileByPath(path) != nil {
			return true
		}
		if disk.FileExists(fileName) == lookups.missingFiles.Has(path) {
			changed = append(changed, fileName.AsString())
		} else if real, ok := lookups.realpaths.Load(path); ok && disk.Realpath(fileName.AsPath()) != real {
			changed = append(changed, fileName.AsString())
		}
		return true
	})
	fs.missingDirectories.Range(func(path tspath.PathKey) bool {
		if name := fs.missingSpelling(path); in.Has(path.Parent()) && disk.DirectoryExists(tspath.RootedDirectoryPath(name)) {
			created = append(created, name)
		}
		return true
	})
	return changed, created
}

// APIProjectOptions is what an API client gives for a project it opens, in
// place of what the project's config on disk says (see api.OpenProjectParams).
type APIProjectOptions struct {
	CompilerOptions   *core.CompilerOptions
	ProjectReferences []*core.ProjectReference
	HostExtensions    []string
	TypingsLocation   tspath.RootedDirectoryPath
}

// apiOptionsWrapMemo keys a ParsedCommandLine.WithClientOptions result by
// the exact (registry command line, client options) pointer pair it was
// built from. Both pointers are stable while their sources are unchanged:
// the registry reparses on tsconfig change, and HandleAPIRequest dedups the
// client options by value.
type apiOptionsWrapMemo struct {
	source  *tsoptions.ParsedCommandLine
	options *APIProjectOptions
	wrapped *tsoptions.ParsedCommandLine
}

// setAPIRootFiles replaces the API-added root file set and invalidates the
// memoized augmented command line so the next program update rebuilds with the
// new roots. Must be called within a dirty entry Change().
func (p *Project) setAPIRootFiles(fileNames []tspath.RootedFilePath) {
	p.apiRootFiles = fileNames
	p.commandLineWithTypingsFiles = nil
	p.commandLineWithTypingsFilesOnce = sync.Once{}
	p.dirty = true
	p.dirtyFilePath = ""
}
