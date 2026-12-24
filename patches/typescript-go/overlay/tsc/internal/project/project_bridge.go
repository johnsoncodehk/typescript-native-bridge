package project

// TNB additions to package project, kept out of project.go so its in-place
// patch carries only edits to upstream code.

import (
	"fmt"
	"hash/fnv"
	"runtime"
	"slices"
	"sync"
	"weak"

	"github.com/microsoft/TypeScript/tsc/internal/collections"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/tsoptions"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
)

// LookupLocations is what the build of a project's program probed without the
// program holding it — failed module and type-reference lookups, package.json
// reads — and the directories the build found missing, both sorted, with Key
// naming them (counts and FNV-64a of the lists). They are what
// markFilesChanged keys on: a changed or deleted path dirties the project
// when SeenFile holds it, a created one also when a missing directory is its
// ancestor. A bridge host that has no LSP file watching (createWatchProgram,
// tsserver) watches them so the events that dirty the project reach Go. Each
// is the name it was looked up under (sourceFS.spelling), not its path: the
// host's watchers are named from it, as stock's are from a failed lookup.
type LookupLocations struct {
	Key                string
	Files              []string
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
		return newLookupLocations(nil, nil)
	}
	seen, missing := p.host.sourceFS.seenFiles, p.host.sourceFS.missingDirectories
	sets := lookupSets{weak.Make(seen), weak.Make(missing)}
	seenSize, missingSize := seen.Size(), missing.Size()
	if e, ok := lookupLocationsCache.Load(sets); ok {
		if e := e.(*lookupLocationsEntry); e.seenSize == seenSize && e.missingSize == missingSize {
			return e.locations
		}
	}
	var files, missingDirectories []string
	seen.Range(func(path tspath.PathKey, fileName tspath.RootedFilePath) bool {
		if p.Program == nil || p.Program.GetSourceFileByPath(path) == nil {
			files = append(files, fileName.AsString())
		}
		return true
	})
	missing.Range(func(path tspath.PathKey) bool {
		missingDirectories = append(missingDirectories, p.host.sourceFS.missingSpelling(path))
		return true
	})
	slices.Sort(files)
	slices.Sort(missingDirectories)
	locations := newLookupLocations(files, missingDirectories)
	if _, loaded := lookupLocationsCache.Swap(sets, &lookupLocationsEntry{seenSize, missingSize, locations}); !loaded {
		runtime.AddCleanup(seen, func(sets lookupSets) { lookupLocationsCache.Delete(sets) }, sets)
	}
	return locations
}

func newLookupLocations(files, missingDirectories []string) *LookupLocations {
	h := fnv.New64a()
	for _, f := range files {
		h.Write([]byte(f))
		h.Write([]byte{0})
	}
	h.Write([]byte{1})
	for _, d := range missingDirectories {
		h.Write([]byte(d))
		h.Write([]byte{0})
	}
	return &LookupLocations{
		Key:                fmt.Sprintf("%d:%d:%x", len(files), len(missingDirectories), h.Sum64()),
		Files:              files,
		MissingDirectories: missingDirectories,
	}
}

// APIProjectOptions is what an API client gives for a project it opens, in
// place of what the project's config on disk says (see api.OpenProjectParams).
type APIProjectOptions struct {
	CompilerOptions     *core.CompilerOptions
	ProjectReferences   []*core.ProjectReference
	ExtraFileExtensions []tsoptions.FileExtensionInfo
	HostExtensions      []string
	RootExtensions      []string
	TypingsLocation     tspath.RootedDirectoryPath
	// References are the options of the projects that this one references, directly or through another
	// one, where they are not what the config says.
	References map[tspath.PathKey]*core.CompilerOptions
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

// apiReferences puts the options that an API client gives for the projects that
// a project references in place of those that the registry read from disk. A
// program asks for a reference more than once and compares the answers.
type apiReferences struct {
	options map[tspath.PathKey]*core.CompilerOptions
	mu      sync.Mutex
	wraps   map[tspath.PathKey]apiReferenceWrap
}

type apiReferenceWrap struct {
	source  *tsoptions.ParsedCommandLine
	wrapped *tsoptions.ParsedCommandLine
}

func newAPIReferences(options map[tspath.PathKey]*core.CompilerOptions) *apiReferences {
	if len(options) == 0 {
		return nil
	}
	return &apiReferences{options: options, wraps: make(map[tspath.PathKey]apiReferenceWrap, len(options))}
}

func (r *apiReferences) commandLineOf(path tspath.PathKey, source *tsoptions.ParsedCommandLine) *tsoptions.ParsedCommandLine {
	if r == nil || source == nil || r.options[path] == nil {
		return source
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.wraps[path].source != source {
		r.wraps[path] = apiReferenceWrap{source: source, wrapped: source.WithCompilerOptions(r.options[path])}
	}
	return r.wraps[path].wrapped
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
