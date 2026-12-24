package project

// TNB additions to package project, kept out of project.go so its in-place
// patch carries only edits to upstream code.

import (
	"fmt"
	"hash/fnv"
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
// reads — and the directories the build found missing, both sorted, with Key
// naming them (counts and FNV-64a of the lists). A file is Missing where a
// lookup did not find it, whatever the disk has by now, Read where one read it
// and Found where it only was there; Since is when the lookups began. They are what
// markFilesChanged keys on: a changed or deleted path dirties the project
// when SeenFile holds it, a created one also when a missing directory is its
// ancestor. A bridge host that has no LSP file watching (createWatchProgram,
// tsserver) watches them so the events that dirty the project reach Go. Each
// is the name it was looked up under (sourceFS.spelling), not its path: the
// host's watchers are named from it, as stock's are from a failed lookup.
type LookupLocations struct {
	Key                string
	Since              time.Time
	Read               []string
	Found              []string
	Missing            []string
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
	sizes     [4]int
	locations *LookupLocations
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
		return newLookupLocations(time.Time{}, nil, nil, nil, nil)
	}
	seen, missing, lookups := p.host.sourceFS.seenFiles, p.host.sourceFS.missingDirectories, p.host.sourceFS.lookups
	sets := lookupSets{weak.Make(seen), weak.Make(missing)}
	sizes := [4]int{seen.Size(), lookups.readFiles.Size(), lookups.missingFiles.Size(), missing.Size()}
	if e, ok := lookupLocationsCache.Load(sets); ok {
		if e := e.(*lookupLocationsEntry); e.sizes == sizes {
			return e.locations
		}
	}
	var read, found, missingFiles, missingDirectories []string
	seen.Range(func(path tspath.PathKey, fileName tspath.RootedFilePath) bool {
		if p.Program != nil && p.Program.GetSourceFileByPath(path) != nil {
			return true
		}
		switch name := fileName.AsString(); {
		case lookups.missingFiles.Has(path):
			missingFiles = append(missingFiles, name)
		case lookups.readFiles.Has(path):
			read = append(read, name)
		default:
			found = append(found, name)
		}
		return true
	})
	missing.Range(func(path tspath.PathKey) bool {
		missingDirectories = append(missingDirectories, p.host.sourceFS.missingSpelling(path))
		return true
	})
	slices.Sort(read)
	slices.Sort(found)
	slices.Sort(missingFiles)
	slices.Sort(missingDirectories)
	locations := newLookupLocations(lookups.since, read, found, missingFiles, missingDirectories)
	if _, loaded := lookupLocationsCache.Swap(sets, &lookupLocationsEntry{sizes, locations}); !loaded {
		runtime.AddCleanup(seen, func(sets lookupSets) { lookupLocationsCache.Delete(sets) }, sets)
	}
	return locations
}

func newLookupLocations(since time.Time, read, found, missing, missingDirectories []string) *LookupLocations {
	h := fnv.New64a()
	for _, names := range [][]string{read, found, missing, missingDirectories} {
		for _, name := range names {
			h.Write([]byte(name))
			h.Write([]byte{0})
		}
		h.Write([]byte{1})
	}
	return &LookupLocations{
		Key:                fmt.Sprintf("%d:%d:%d:%d:%x", len(read), len(found), len(missing), len(missingDirectories), h.Sum64()),
		Since:              since,
		Read:               read,
		Found:              found,
		Missing:            missing,
		MissingDirectories: missingDirectories,
	}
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
