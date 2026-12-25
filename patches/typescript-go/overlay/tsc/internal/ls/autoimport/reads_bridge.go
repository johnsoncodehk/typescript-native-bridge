package autoimport

// TNB additions to package autoimport: which buckets of node_modules a change on
// disk makes out of date. Ledger(tsgo-autoimport-follows-reads).

import (
	"maps"
	"slices"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/microsoft/TypeScript/tsc/internal/collections"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/module"
	"github.com/microsoft/TypeScript/tsc/internal/project/dirty"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs"
	"github.com/zeebo/xxh3"
)

// Asked is how a registry asked for a path.
type Asked uint8

const (
	// AskedFile: the file was there.
	AskedFile Asked = 1 << iota
	AskedMissingFile
	AskedMissingDirectory
	// AskedNames: the names in the directory were taken.
	AskedNames
	// AskedPackage: the directory of a package in a node_modules. What was read in
	// it is not told one by one: an installer replaces a package as a whole.
	AskedPackage
	// AskedPackageJson: the directory of the package has a package.json.
	AskedPackageJson

	// what comes below one of these belongs to it
	askedWhole = AskedMissingDirectory | AskedPackage
)

// Lookup is what a registry was made from: a question to the disk, and the answer.
type Lookup struct {
	Name  tspath.RootedPath
	Asked Asked
	// Answer is the hash of a file's text (AskedFile; zero if it was only asked
	// whether the file is there), of the names in a directory (AskedNames,
	// HashOfNames), or of where the directory of a package is (AskedPackage).
	Answer xxh3.Uint128
}

// TextOf returns the hash of the text that a file has now. isLayer tells of a text
// that a client gave, of which it tells by itself.
type TextOf func(name tspath.RootedFilePath) (hash xxh3.Uint128, exists bool, isLayer bool)

// hasOtherAnswer asks again.
func (l Lookup) hasOtherAnswer(fs vfs.FS, textOf TextOf) bool {
	switch l.Asked {
	case AskedMissingFile:
		return fs.FileExists(tspath.RootedFilePath(l.Name))
	case AskedMissingDirectory:
		return fs.DirectoryExists(tspath.RootedDirectoryPath(l.Name))
	case AskedNames:
		return HashOfNames(fs.GetAccessibleEntries(tspath.RootedDirectoryPath(l.Name))) != l.Answer
	case AskedPackage:
		return hashOfName(fs.Realpath(l.Name)) != l.Answer
	}
	if l.Answer == (xxh3.Uint128{}) {
		return !fs.FileExists(tspath.RootedFilePath(l.Name))
	}
	hash, exists, isLayer := textOf(tspath.RootedFilePath(l.Name))
	return !exists || !isLayer && hash != l.Answer
}

// HashOfNames is the answer for a directory whose names were taken.
func HashOfNames(entries vfs.Entries) xxh3.Uint128 {
	names := slices.Concat(entries.Files, entries.Directories)
	slices.Sort(names)
	return xxh3.HashString128(strings.Join(names, "\x00"))
}

func hashOfName(name tspath.RootedPath) xxh3.Uint128 {
	return xxh3.HashString128(name.AsString())
}

// anyPackage is who reads for the packages that are only made again together with
// all others. The other readers are the names of local packages: each is made again
// alone (updateNodeModulesBucket), and has a host of its own (RegistryCloneHost.For).
const anyPackage = ""

// Outdated is what a registry has to make again.
type Outdated struct {
	// Readers are local packages by name; anyPackage stands for every bucket.
	Readers collections.Set[string]
	// Directories are those above importing files whose package.json changed. A
	// bucket follows when it lists other dependencies.
	Directories collections.Set[tspath.PathKey]
}

func (o *Outdated) IsEmpty() bool {
	return o.Readers.Len()+o.Directories.Len() == 0
}

func (o *Outdated) Add(other *Outdated) {
	o.Readers.Union(&other.Readers)
	o.Directories.Union(&other.Directories)
}

func (o *Outdated) Clone() Outdated {
	return Outdated{Readers: *o.Readers.Clone(), Directories: *o.Directories.Clone()}
}

// reads is what the buckets of node_modules were made from. A project bucket
// follows its program instead (markFilesOfProgram). It is immutable.
type reads struct {
	places map[tspath.PathKey]place
	// lookups are what each reader asked, for OutdatedNow. No time tells what was
	// written since: an installer gives its files any time.
	lookups map[string][]Lookup
	// packageJsons are the hashes of the texts in Registry.directories.
	packageJsons map[tspath.PathKey]xxh3.Uint128
	// links has where a package is whose directory in a node_modules is a link out of every node_modules.
	links map[tspath.PathKey]tspath.RootedDirectoryPath
	// version is another one when the names in places are.
	version int64
}

var readsVersion atomic.Int64

type place struct {
	// name is the path as it was asked for.
	name    tspath.RootedPath
	asked   Asked
	readers []string
	// below are the readers of what is below it.
	below []string
	// real is where the directory of a package is, if that is somewhere else.
	real tspath.RootedPath
}

// placesOf collects what a host was asked for. The registry keeps the reads alone:
// the builder has the programs and the registry before.
type placesOf struct {
	*reads
	builder   *registryBuilder
	realpaths map[tspath.RootedDirectoryPath]tspath.RootedDirectoryPath
}

func (b *placesOf) add(reader string, lookup Lookup) {
	name, asked := lookup.Name, lookup.Asked
	directory := tspath.RootedDirectoryPath(name)
	if asked&(AskedMissingDirectory|AskedNames) == 0 {
		directory = name.Directory()
	}
	root := module.NodeModulePackageRootForDirectory(directory)
	if asked == AskedNames && (directory.BaseName() == "node_modules" || isScope(directory)) {
		return // see hasOtherPackages
	}
	b.lookups[reader] = append(b.lookups[reader], lookup)
	if root == "" || isScope(root) {
		b.addPlace(reader, name, asked)
		return
	}
	real, ok := b.realpaths[root]
	if !ok {
		real = tspath.RootedDirectoryPathFromPath(b.builder.host.FS().Realpath(root.AsPath()))
		b.realpaths[root] = real
		b.lookups[anyPackage] = append(b.lookups[anyPackage], Lookup{Name: root.AsPath(), Asked: AskedPackage, Answer: hashOfName(real.AsPath())})
	}
	isPackageJson := asked == AskedFile && name == root.ResolveFile("package.json").AsPath()
	isLinkOut := real != root && module.NodeModulePackageRootForDirectory(real) == ""
	if !isLinkOut && directory.BaseName() == "node_modules" {
		// `.pnpm/a@1.0.0/node_modules` is in no package.
		b.addPlace(reader, name, asked)
		return
	}
	of := AskedPackage
	if isPackageJson {
		of |= AskedPackageJson
	} else if name == root.AsPath() {
		of |= asked & AskedMissingDirectory
	}
	b.addPlace(anyPackage, root.AsPath(), of)
	if real != root {
		b.setReal(root.AsPath(), real.AsPath())
	}
	if isLinkOut {
		b.links[b.pathKey(root.AsPath())] = real
		if local, ok := b.builder.localPackages[real]; ok && isPackageJson && reader == anyPackage {
			reader = local // it was looked at before the package had a host of its own
		}
		b.addPlace(reader, real.AsPath()+name[len(root):], asked)
	} else if real != root {
		b.addPlace(anyPackage, module.NodeModulePackageRootForDirectory(real).AsPath(), AskedPackage)
	}
}

func (b *placesOf) pathKey(name tspath.RootedPath) tspath.PathKey {
	return b.builder.base.caseSensitivity.PathKey(name)
}

func (b *placesOf) addPlace(reader string, name tspath.RootedPath, asked Asked) {
	path := b.pathKey(name)
	at := b.places[path]
	at.name = name
	at.asked |= asked
	at.readers = withReader(at.readers, reader)
	b.places[path] = at
	for path.Parent() != path {
		path = path.Parent()
		above := b.places[path]
		if slices.Contains(above.below, reader) {
			return
		}
		above.below = withReader(above.below, reader)
		b.places[path] = above
	}
}

func (b *placesOf) setReal(name tspath.RootedPath, real tspath.RootedPath) {
	path := b.pathKey(name)
	at := b.places[path]
	at.real = real
	b.places[path] = at
}

// withReader does not write to readers: places of an earlier registry share it.
func withReader(readers []string, reader string) []string {
	if slices.Contains(readers, reader) {
		return readers
	}
	return append(slices.Clip(readers), reader)
}

// isScope is for `node_modules/@scope` itself, which is no package.
func isScope(root tspath.RootedDirectoryPath) bool {
	return strings.HasPrefix(root.BaseName(), "@") && root.AsPath().Directory().BaseName() == "node_modules"
}

// nextReads returns what the buckets are made from that the builder has made or
// kept: with a bucket that was kept, what the earlier registry had read stays,
// except for the local packages that were made again.
func (b *registryBuilder) nextReads(directories map[tspath.PathKey]*directory, nodeModules map[tspath.PathKey]*RegistryBucket) *reads {
	base := b.base.reads
	next := placesOf{
		reads: &reads{
			places:       make(map[tspath.PathKey]place),
			links:        make(map[tspath.PathKey]tspath.RootedDirectoryPath),
			lookups:      make(map[string][]Lookup),
			packageJsons: make(map[tspath.PathKey]xxh3.Uint128, len(directories)),
		},
		builder:   b,
		realpaths: make(map[tspath.RootedDirectoryPath]tspath.RootedDirectoryPath),
	}
	b.host.Asked(func(reader string, lookup Lookup) {
		if path := next.pathKey(lookup.Name).Parent(); directories[path] != nil && reader == anyPackage && lookup.Name.BaseName() == "package.json" {
			next.packageJsons[path] = lookup.Answer // see Outdated.Directories
			return
		}
		next.add(reader, lookup)
	})
	for path, directory := range directories {
		if base != nil && directory == b.base.directories[path] {
			next.packageJsons[path] = base.packageJsons[path] // it was not read for this
		}
	}
	if base == nil {
		next.version = readsVersion.Add(1)
		return next.reads
	}
	keeps := b.rebuilt.Len() == 0
	for dirPath, bucket := range nodeModules {
		keeps = keeps || !bucket.state.multipleFilesDirty && !b.rebuilt.Has(dirPath)
	}
	if keeps && len(b.localPackages) == 0 && next.isPartOf(base) {
		// An edit: only the directories above the importing files were looked at.
		isWatchedLike := maps.EqualFunc(directories, b.base.directories, (*directory).isWatchedLike)
		if isWatchedLike && maps.Equal(next.packageJsons, base.packageJsons) {
			return base
		}
		packageJsons := next.packageJsons
		*next.reads = *base
		next.packageJsons = packageJsons
		if !isWatchedLike {
			next.version = readsVersion.Add(1)
		}
		return next.reads
	}
	if keeps {
		again := collections.Set[string]{}
		for _, name := range b.localPackages {
			again.Add(name)
		}
		for reader, lookups := range base.lookups {
			if !again.Has(reader) {
				next.lookups[reader] = withLookups(lookups, next.lookups[reader])
			}
		}
		for path, real := range base.links {
			if _, ok := next.links[path]; !ok {
				next.links[path] = real
			}
		}
		for path, at := range base.places {
			asked, real := at.asked, at.real
			if next.places[path].asked != 0 {
				asked, real = 0, next.places[path].real // what it is now counts
			}
			for _, reader := range at.readers {
				if !again.Has(reader) {
					next.addPlace(reader, at.name, asked)
					next.setReal(at.name, real)
				}
			}
		}
	}
	next.version = base.version
	if !next.isPartOf(base) || !base.isPartOf(next.reads) || !maps.EqualFunc(directories, b.base.directories, (*directory).isWatchedLike) {
		next.version = readsVersion.Add(1)
	}
	return next.reads
}

// withLookups adds to what a reader that is kept has asked before. The answers that
// it was made from count, also where there is another one now.
func withLookups(before []Lookup, now []Lookup) []Lookup {
	if len(now) == 0 {
		return before
	}
	type question struct {
		name  tspath.RootedPath
		asked Asked
	}
	known := make(map[question]struct{}, len(before))
	for _, lookup := range before {
		known[question{lookup.Name, lookup.Asked}] = struct{}{}
	}
	all := slices.Clip(before)
	for _, lookup := range now {
		if _, ok := known[question{lookup.Name, lookup.Asked}]; !ok {
			all = append(all, lookup)
		}
	}
	return all
}

func (d *directory) isWatchedLike(other *directory) bool {
	return d.hasNodeModules == other.hasNodeModules && d.packageJson.Exists() == other.packageJson.Exists()
}

// isPartOf compares what was asked, and by whom.
func (r *reads) isPartOf(other *reads) bool {
	for path, at := range r.places {
		in, ok := other.places[path]
		if !ok || at.asked&^in.asked != 0 || at.real != in.real || slices.ContainsFunc(at.readers, func(reader string) bool { return !slices.Contains(in.readers, reader) }) {
			return false
		}
	}
	for path, real := range r.links {
		if other.links[path] != real {
			return false
		}
	}
	return true
}

// OutdatedBy adds to outdated what the registry was made from, where files or
// directories with these names came, went or were written in a directory. fs is
// the disk as it is now.
func (r *Registry) OutdatedBy(fs vfs.FS, directory tspath.RootedDirectoryPath, names []string, outdated *Outdated) {
	if r == nil || r.reads == nil {
		return
	}
	key := r.caseSensitivity.PathKey
	add := func(readers []string) {
		for _, reader := range readers {
			outdated.Readers.Add(reader)
		}
	}
	dirPath := key(directory.AsPath())
	var readers []string // of everything in the directory
	below, isLink := "", false
	for path, name := dirPath, directory; ; path, name = path.Parent(), name.AsPath().Directory() {
		if real, ok := r.reads.links[path]; ok && !isLink {
			// The same files have a name behind the link.
			isLink, readers = true, nil
			directory = real.ResolveDirectory(below)
			dirPath = key(directory.AsPath())
			path, name = dirPath, directory
		}
		if at := r.reads.places[path]; at.asked&askedWhole != 0 {
			readers = slices.Concat(readers, at.readers)
		}
		if name.BaseName() == "node_modules" {
			if above := r.directories[path.Parent()]; above != nil && !above.hasNodeModules {
				outdated.Directories.Add(path.Parent())
			}
		}
		if path.Parent() == path {
			break
		}
		below = tspath.CombinePaths(name.BaseName(), below)
	}
	if at := r.reads.places[dirPath]; at.asked&AskedNames != 0 {
		readers = slices.Concat(readers, at.readers)
	}
	add(readers)
	_, isAboveImporting := r.directories[dirPath]
	for _, name := range names {
		path := key(directory.ResolveDirectory(name).AsPath())
		if isAboveImporting && (name == "package.json" || name == "node_modules") {
			outdated.Directories.Add(dirPath)
		}
		if _, ok := r.directories[path]; ok {
			for other := range r.directories {
				if path.ContainsPath(other) {
					outdated.Directories.Add(other)
				}
			}
		}
		at := r.reads.places[path]
		add(at.readers)
		add(at.below)
	}
	if !outdated.Readers.Has(anyPackage) && r.hasOtherPackages(fs, directory, dirPath) {
		outdated.Readers.Add(anyPackage)
	}
}

// hasOtherPackages reports whether the packages in a `node_modules`, or in one of
// its scopes, are others than those that its bucket has listed.
func (r *Registry) hasOtherPackages(fs vfs.FS, directory tspath.RootedDirectoryPath, dirPath tspath.PathKey) bool {
	if strings.HasPrefix(directory.BaseName(), "@") {
		directory, dirPath = directory.AsPath().Directory(), dirPath.Parent()
	}
	if directory.BaseName() != "node_modules" {
		return false
	}
	bucket := r.nodeModules[dirPath.Parent()]
	if bucket == nil || bucket.state.multipleFilesDirty {
		return false
	}
	names := getPackageNamesInNodeModules(directory, fs)
	if names.Len() != len(bucket.PackageFiles) {
		return true
	}
	for name := range bucket.PackageFiles {
		if !names.Has(name) {
			return true
		}
	}
	return false
}

// OutdatedNow adds to outdated what the disk answers otherwise than when the
// registry was made, for a host that was told only now where to look (Watched).
func (r *Registry) OutdatedNow(fs vfs.FS, textOf TextOf, outdated *Outdated) {
	r.askAgain(fs, textOf, func(tspath.PathKey) bool { return true }, outdated)
}

// OutdatedOf is OutdatedNow for these files alone. It is for a host that names a file
// which may be as before: one that it has told of already, or that it knows nothing of.
func (r *Registry) OutdatedOf(fs vfs.FS, textOf TextOf, files []tspath.RootedFilePath, outdated *Outdated) {
	if r == nil || r.reads == nil || len(files) == 0 {
		return
	}
	key := r.caseSensitivity.PathKey
	// A package that is a link was asked for by one of its names, which may be another.
	links := make(map[tspath.PathKey][]tspath.RootedPath)
	for _, at := range r.reads.places {
		if at.real != "" {
			links[key(at.real)] = append(links[key(at.real)], at.name)
		}
	}
	// A file is in the answers for the directories above it too.
	paths := collections.Set[tspath.PathKey]{}
	addWithParents := func(path tspath.PathKey) {
		for ; !paths.Has(path); path = path.Parent() {
			paths.Add(path)
		}
	}
	for _, file := range files {
		name := file.AsPath()
		addWithParents(key(name))
		for above := name; above.Directory().AsPath() != above; above = above.Directory().AsPath() {
			real, below := above, name[len(above):]
			if at := r.reads.places[key(above)]; at.real != "" {
				real = at.real
				addWithParents(key(real + below))
			}
			for _, link := range links[key(real)] {
				addWithParents(key(link + below))
			}
		}
	}
	r.askAgain(fs, textOf, paths.Has, outdated)
}

// askAgain asks what the registry was made from again, as far as isAsked says so.
func (r *Registry) askAgain(fs vfs.FS, textOf TextOf, isAsked func(path tspath.PathKey) bool, outdated *Outdated) {
	if r == nil || r.reads == nil {
		return
	}
	key := r.caseSensitivity.PathKey
	var mu sync.Mutex
	wg := core.NewWorkGroup(0)
	for reader, lookups := range r.reads.lookups {
		var isOther atomic.Bool
		for chunk := range slices.Chunk(lookups, 64) {
			wg.Queue(func() {
				for _, lookup := range chunk {
					if isOther.Load() {
						return
					}
					if isAsked(key(lookup.Name)) && lookup.hasOtherAnswer(fs, textOf) && !isOther.Swap(true) {
						mu.Lock()
						outdated.Readers.Add(reader)
						mu.Unlock()
					}
				}
			})
		}
	}
	wg.RunAndWait()
	for path, directory := range r.directories {
		packageJson := Lookup{Name: directory.name.ResolveFile("package.json").AsPath(), Asked: AskedMissingFile}
		if directory.packageJson.Exists() {
			packageJson.Asked, packageJson.Answer = AskedFile, r.reads.packageJsons[path]
		}
		nodeModules, nodeModulesPath := directory.name.ResolveDirectory("node_modules"), path.AppendCanonicalComponent("node_modules")
		if isAsked(key(packageJson.Name)) && packageJson.hasOtherAnswer(fs, textOf) || isAsked(nodeModulesPath) && fs.DirectoryExists(nodeModules) != directory.hasNodeModules {
			outdated.Directories.Add(path)
		}
		if !outdated.Readers.Has(anyPackage) && isAsked(nodeModulesPath) && r.hasOtherPackages(fs, nodeModules, nodeModulesPath) {
			outdated.Readers.Add(anyPackage)
		}
	}
}

// WatchedVersion stays while Watched does.
func (r *Registry) WatchedVersion() int64 {
	if r == nil || r.reads == nil {
		return 0
	}
	return r.reads.version
}

// Watched calls visit for what a host has to watch, so that it can tell the
// registry of the changes there (OutdatedBy).
func (r *Registry) Watched(visit func(name tspath.RootedPath, asked Asked)) {
	if r == nil || r.reads == nil {
		return
	}
	for _, directory := range r.directories {
		packageJson := directory.name.ResolveFile("package.json").AsPath()
		if directory.packageJson.Exists() {
			visit(packageJson, AskedFile)
		} else {
			visit(packageJson, AskedMissingFile)
		}
		if nodeModules := directory.name.ResolveDirectory("node_modules").AsPath(); directory.hasNodeModules {
			visit(nodeModules, AskedPackage)
		} else {
			visit(nodeModules, AskedMissingDirectory)
		}
	}
	for _, at := range r.reads.places {
		if at.asked != 0 {
			visit(at.name, at.asked)
		}
	}
}

// markOutdated marks what a change makes out of date in the buckets of node_modules.
func (b *registryBuilder) markOutdated(change RegistryChange) {
	outdated := change.Outdated.Clone()
	tell := func(uris collections.Set[lsproto.DocumentUri], isEdit bool) {
		for uri := range uris.Keys() {
			if uri.FileName().IsDynamic() {
				continue
			}
			name, by := uri.FileName().AsPath(), Outdated{}
			b.base.OutdatedBy(b.host.FS(), name.Directory(), []string{name.BaseName()}, &by)
			outdated.Directories.Union(&by.Directories)
			if isEdit {
				b.markReaders(&by.Readers, b.base.caseSensitivity.PathKey(name))
			} else {
				outdated.Readers.Union(&by.Readers)
			}
		}
	}
	tell(change.Changed, true)
	tell(change.Created, false)
	tell(change.Deleted, false)
	b.markReaders(&outdated.Readers, "")
	if outdated.Directories.Len() > 0 {
		// The projects may depend on other packages: the next request for one looks
		// (updateIndexes), also if no program was made again.
		b.projects.Range(func(entry *dirty.MapEntry[ProjectID, *RegistryBucket]) bool {
			entry.Change(func(bucket *RegistryBucket) { bucket.state.newProgramStructure = true })
			return true
		})
	}
}

// markReaders is given the file if an edit of it is all that has changed.
func (b *registryBuilder) markReaders(readers *collections.Set[string], editedFile tspath.PathKey) {
	if readers.Len() == 0 {
		return
	}
	for dirPath := range maps.Clone(b.base.nodeModules) {
		entry, ok := b.nodeModules.Get(dirPath)
		if !ok || entry.Value().state.multipleFilesDirty {
			continue
		}
		for reader := range readers.Keys() {
			if reader == anyPackage || !entry.Value().hasPackage(reader) {
				continue
			}
			packageName := reader
			if !entry.Value().canMakeAgainAlone(reader) {
				packageName = anyPackage
			}
			entry.Change(func(bucket *RegistryBucket) { bucket.markNodeModulesDirty(packageName, editedFile) })
		}
		if readers.Has(anyPackage) {
			entry.Change(func(bucket *RegistryBucket) { bucket.markNodeModulesDirty(anyPackage, editedFile) })
		}
	}
}

// hasDirtyPackagesFor reports whether a request in the file needs a package made
// again. An edit does not change what the edited file itself can import: the rule of
// a project bucket (hasDirtyFileBesides), here for the package that the file is of.
func (b BucketState) hasDirtyPackagesFor(file tspath.PathKey) bool {
	return b.dirtyPackages.Len() > 0 && b.packagesEditedIn != file
}

func (b *RegistryBucket) hasPackage(name string) bool {
	_, ok := b.PackageFiles[name]
	return ok
}

// canMakeAgainAlone reports whether an update of the bucket finds all that it has
// of the package: by Paths, which has the files of local packages only.
func (b *RegistryBucket) canMakeAgainAlone(name string) bool {
	for path := range b.PackageFiles[name] {
		if b.Paths[path] != name {
			return false
		}
	}
	return true
}

// markOtherOutputs marks the packages that were made with what the referenced
// projects wrote before (projectReferenceOutputs), where that is something else now:
// another outDir, a reference more or less, a config that came or went.
func (b *registryBuilder) markOtherOutputs(outputs map[tspath.PathKey]tspath.RootedFilePath) {
	b.projectReferenceOutputs = outputs
	if b.base.reads == nil {
		return
	}
	var outdated Outdated
	tell := func(name tspath.RootedPath) {
		b.base.OutdatedBy(b.host.FS(), name.Directory(), []string{name.BaseName()}, &outdated)
	}
	compare := func(one, other map[tspath.PathKey]tspath.RootedFilePath) {
		for output, source := range one {
			if other[output] != source {
				tell(tspath.RootedPath(output))
				tell(source.AsPath())
			}
		}
	}
	compare(outputs, b.base.projectReferenceOutputs)
	compare(b.base.projectReferenceOutputs, outputs)
	b.markReaders(&outdated.Readers, "")
}

// forPackage returns the builder to extract a package with. What a local package is
// made from is written down apart from the others, as it can be made again alone.
func (b *registryBuilder) forPackage(pkg *discoveredPackage) *registryBuilder {
	if !pkg.isLocal {
		return b
	}
	if b.localPackages == nil {
		b.localPackages = make(map[tspath.RootedDirectoryPath]string)
	}
	b.localPackages[pkg.realpath] = pkg.packageName
	own := *b
	own.host = b.host.For(pkg.packageName)
	own.resolutionHost = own.newResolutionHost()
	return &own
}

// newResolutionHost returns the host to resolve the imports of packages with: it
// has what the projects write that the programs reference, built or not.
// Ledger(tsgo-autoimport-unbuilt-reference) — README behavior table row.
func (b *registryBuilder) newResolutionHost() module.ResolutionHost {
	var host module.ResolutionHost = &resolutionHost{fs: b.host.FS(), currentDirectory: b.currentDirectory}
	for _, program := range b.programs {
		host = program.ResolutionHost(host)
	}
	return host
}
