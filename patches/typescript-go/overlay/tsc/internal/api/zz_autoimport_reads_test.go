package api

import (
	"slices"
	"testing"
	"time"

	"github.com/microsoft/TypeScript/tsc/internal/ls/autoimport"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsconv"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs/vfstest"
	"gotest.tools/v3/assert"
)

// What changes on disk of what the auto-imports were made from, and no program has
// a part in. Before, the completion went on with what was there first.
// Ledger(tsgo-autoimport-follows-reads).

const autoImportsOf = `{"userPreferences":{"includeCompletionsForModuleExports":true},"createPrograms":[{"rootFiles":["`

type autoImportClient struct {
	*programInputClient
	response *CreateSnapshotResponse
	mainName tspath.RootedFilePath
}

func newAutoImportClient(t *testing.T, files map[string]any, mainName tspath.RootedFilePath, options string) *autoImportClient {
	t.Helper()
	files[mainName.AsString()] = `uniq`
	client := newProgramInputClient(t, files)
	response, err := client.create(autoImportsOf + mainName.AsString() + `"],"compilerOptions":{"noLib":true,"module":99,"moduleResolution":100}` + options + `}]}`)
	assert.NilError(t, err)
	return &autoImportClient{client, response, mainName}
}

func (c *autoImportClient) offers(want ...string) {
	c.t.Helper()
	names := []string{}
	for _, entry := range c.completions(c.response, c.mainName, "uniq").Entries {
		if entry.Source != "" {
			names = append(names, entry.Name)
		}
	}
	slices.Sort(names)
	assert.DeepEqual(c.t, names, append([]string{}, want...))
}

// tell has the program made anew only if something of it changed, as a client does.
func (c *autoImportClient) tell(directory string, names ...string) {
	c.t.Helper()
	if changed := c.programInputClient.tell(c.response, directory, names...); len(changed.Changed)+len(changed.Created) > 0 {
		c.response = c.updateFrom(c.response, changed)
	}
}

// locations is what a client asks for to have its watchers there.
func (c *autoImportClient) locations() *LookupLocationsResponse {
	c.t.Helper()
	locations, err := c.session.handleGetLookupLocations(c.t.Context(), &GetLookupLocationsParams{Snapshot: c.response.Snapshot, Project: c.project(c.response).Handle()})
	assert.NilError(c.t, err)
	return locations
}

func (c *autoImportClient) outdated() []string {
	outdated := c.data(c.response).autoImports.outdatedNow()
	readers := []string{}
	for reader := range outdated.Readers.Keys() {
		readers = append(readers, reader)
	}
	return readers
}

func TestAutoImportsFollowAPackageThatNothingImports(t *testing.T) {
	t.Parallel()
	c := newAutoImportClient(t, map[string]any{
		"/w/package.json":                         `{"dependencies":{"lone":"1","later":"1"}}`,
		"/w/node_modules/lone/package.json":       `{"name":"lone","types":"index.d.ts"}`,
		"/w/node_modules/lone/index.d.ts":         `export declare const uniqA: number;`,
		"/w/node_modules/lone/next.d.ts":          `export declare const uniqNext: number;`,
		"/w/node_modules/unlisted/package.json":   `{"name":"unlisted","types":"index.d.ts"}`,
		"/w/node_modules/unlisted/index.d.ts":     `export declare const uniqUnlisted: number;`,
		"/w/node_modules/.vite/deps/package.json": `{}`,
	}, "/w/main.ts", "")
	c.offers("uniqA")

	// Files that the registry has not read cost nothing.
	c.write(map[string]string{"/w/node_modules/.vite/deps/chunk.js": ``, "/w/node_modules/.package-lock.json": `{}`, "/w/node_modules/unlisted/other.d.ts": ``})
	c.tell("/w/node_modules/.vite/deps", "chunk.js")
	c.tell("/w/node_modules", ".vite", ".package-lock.json")
	c.tell("/w/node_modules/unlisted", "other.d.ts")
	c.tell("/w", "node_modules.txt")
	assert.DeepEqual(t, c.outdated(), []string{})

	// It is replaced, tells of other types, goes and comes back.
	c.write(map[string]string{"/w/node_modules/lone/index.d.ts": `export declare const uniqB: number;`})
	c.tell("/w/node_modules", "lone")
	c.offers("uniqB")
	c.write(map[string]string{"/w/node_modules/lone/package.json": `{"name":"lone","types":"next.d.ts"}`})
	c.tell("/w/node_modules/lone", "package.json")
	c.offers("uniqNext")
	assert.NilError(t, c.fs.Remove("/w/node_modules/lone"))
	c.tell("/w/node_modules", "lone")
	c.offers()
	c.write(map[string]string{"/w/node_modules/lone/package.json": `{"name":"lone","types":"index.d.ts"}`, "/w/node_modules/lone/index.d.ts": `export declare const uniqA: number;`})
	c.tell("/w/node_modules/lone", "index.d.ts")
	c.offers("uniqA")

	// One that the package.json lists already, and one that it lists later.
	c.write(map[string]string{"/w/node_modules/later/package.json": `{"name":"later","types":"index.d.ts"}`, "/w/node_modules/later/index.d.ts": `export declare const uniqLater: number;`})
	c.tell("/w/node_modules", "later")
	c.offers("uniqA", "uniqLater")
	c.write(map[string]string{"/w/package.json": `{"dependencies":{"lone":"1","unlisted":"1"}}`})
	c.tell("/w", "package.json")
	c.offers("uniqA", "uniqUnlisted")

	// Nobody has told of what was written before the client had its watchers.
	c.locations()
	c.write(map[string]string{"/w/node_modules/lone/package.json": `{"name":"lone","types":"last.d.ts"}`, "/w/node_modules/lone/last.d.ts": `export declare const uniqLast: number;`})
	c.lookAgain(c.response)
	c.offers("uniqLast", "uniqUnlisted")
}

func TestAutoImportsFollowALocalPackage(t *testing.T) {
	t.Parallel()
	c := newAutoImportClient(t, map[string]any{
		"/w/packages/app/package.json":       `{"dependencies":{"@m/lib":"*","@m/all":"*","lone":"1"}}`,
		"/w/node_modules/lone/package.json":  `{"name":"lone","types":"index.d.ts"}`,
		"/w/node_modules/lone/index.d.ts":    `export declare const uniqLone: number;`,
		"/w/node_modules/@m/lib":             vfstest.Symlink("/w/packages/lib"),
		"/w/node_modules/@m/all":             vfstest.Symlink("/w/packages/all"),
		"/w/packages/lib/package.json":       `{"name":"@m/lib","types":"src/index.ts"}`,
		"/w/packages/lib/src/index.ts":       `export * from "./util"; export * from "./later";`,
		"/w/packages/lib/src/util.ts":        `export const uniqA = 1;`,
		"/w/packages/lib/src/index.test.txt": ``,
		"/w/packages/all/package.json":       `{"name":"@m/all","types":"index.ts"}`,
		"/w/packages/all/index.ts":           `export * from "@m/lib"; export const uniqAll = 1;`,
	}, "/w/packages/app/main.ts", "")
	c.offers("uniqA", "uniqA", "uniqAll", "uniqLone") // the one package has what the other has

	c.tell("/w/packages/lib/src", "index.test.txt")
	assert.DeepEqual(t, c.outdated(), []string{})
	c.write(map[string]string{"/w/packages/lib/src/util.ts": `export const uniqB = 1;`})
	c.tell("/w/packages/lib/src", "util.ts")
	// The other packages stay as they are.
	readers := c.outdated()
	slices.Sort(readers)
	assert.DeepEqual(t, readers, []string{"@m/all", "@m/lib"})
	c.offers("uniqAll", "uniqB", "uniqB", "uniqLone")
	c.write(map[string]string{"/w/packages/lib/src/later.ts": `export const uniqLater = 1;`})
	c.tell("/w/packages/lib/src", "later.ts")
	c.offers("uniqAll", "uniqB", "uniqB", "uniqLater", "uniqLater", "uniqLone")

	// The same by the name of the link.
	c.write(map[string]string{"/w/packages/lib/src/later.ts": `export const uniqLast = 1;`})
	c.tell("/w/node_modules/@m/lib/src", "later.ts")
	assert.Assert(t, !slices.Contains(c.outdated(), ""))
	c.offers("uniqAll", "uniqB", "uniqB", "uniqLast", "uniqLast", "uniqLone")

	// It has no entry point for a time.
	c.write(map[string]string{"/w/packages/lib/package.json": `{"name":"@m/lib","types":"dist/index.d.ts"}`})
	c.tell("/w/packages/lib", "package.json")
	c.offers("uniqLone") // TypeScript 7 takes nothing from a file that also has an `export *` of what is not there
	c.write(map[string]string{"/w/packages/lib/dist/index.d.ts": `export declare const uniqBuilt: number;`})
	c.tell("/w/packages/lib", "dist")
	c.offers("uniqAll", "uniqBuilt", "uniqBuilt", "uniqLone")
}

// An edit does not change what the edited file itself can import. The package that the
// file is of was made again for each completion while somebody typed in it: with all of
// the files that it exports, in a repository whose root links to its packages. Where a
// package that is not local reads the file, the entire bucket was.
func TestAutoImportsOfAPackageWaitForAnotherFile(t *testing.T) {
	t.Parallel()
	t.Run("a local package", func(t *testing.T) { testAutoImportsWaitForAnotherFile(t, "@m/lib") })
	t.Run("every package", func(t *testing.T) { testAutoImportsWaitForAnotherFile(t, "dep") })
}

func testAutoImportsWaitForAnotherFile(t *testing.T, source string) {
	t.Parallel()
	files := map[string]any{
		"/w/package.json":              `{"dependencies":{"@m/lib":"*","dep":"*"}}`,
		"/w/app.ts":                    `uniq`,
		"/w/node_modules/@m/lib":       vfstest.Symlink("/w/packages/lib"),
		"/w/packages/lib/package.json": `{"name":"@m/lib","types":"index.ts"}`,
		"/w/packages/lib/index.ts":     `export * from "./one"; export * from "./two";`,
		"/w/packages/lib/one.ts":       `uniq; export const uniqOne = 1;`,
		"/w/packages/lib/two.ts":       `uniq; export const uniqTwo = 1;`,
	}
	if source == "dep" {
		files["/w/node_modules/dep/package.json"] = `{"name":"dep","types":"index.d.ts"}`
		files["/w/node_modules/dep/index.d.ts"] = `export * from "@m/lib";`
	}
	client := newProgramInputClient(t, files)
	response, err := client.create(autoImportsOf + `/w/app.ts","/w/packages/lib/one.ts","/w/packages/lib/two.ts"],"compilerOptions":{"noLib":true,"module":99,"moduleResolution":100}}]}`)
	assert.NilError(t, err)
	edit := func(file string, text string) {
		t.Helper()
		response, err = client.update(response, `{"fileSystem":{"kind":"layer","files":{"`+file+`":"`+text+`"}},"fileNotifications":{"changed":["`+file+`"]}}`)
		assert.NilError(t, err)
	}
	offers := func(want ...string) {
		t.Helper()
		names := []string{}
		for _, entry := range client.completions(response, "/w/app.ts", "uniq").Entries {
			if entry.Source == source {
				names = append(names, entry.Name)
			}
		}
		slices.Sort(names)
		assert.DeepEqual(t, names, want)
	}
	// waits reports whether something is still to be made again after a request in the file.
	waits := func(file tspath.RootedFilePath) bool {
		t.Helper()
		client.completions(response, file, "uniq")
		snapshot, _, _ := client.session.retainPrepared(client.data(response))
		defer snapshot.Deref()
		buckets := snapshot.AutoImportRegistry().GetCacheStats().NodeModulesBuckets
		assert.Equal(t, len(buckets), 1)
		return buckets[0].State.Dirty()
	}
	const one, two = "/w/packages/lib/one.ts", "/w/packages/lib/two.ts"
	offers("uniqOne", "uniqTwo")
	assert.Assert(t, !waits(one))

	// Nothing is made again while one.ts is edited and asks.
	edit(one, "uniq; export const uniqOther = 1;")
	assert.Assert(t, waits(one))
	edit(one, "uniq; export const uniqNext = 1;")
	assert.Assert(t, waits(one))
	offers("uniqNext", "uniqTwo")
	assert.Assert(t, !waits(one))

	// An edit of another file does count.
	edit(two, "uniq; export const uniqLast = 1;")
	edit(one, "uniq; export const uniqOne = 1;")
	assert.Assert(t, !waits(one))
	offers("uniqLast", "uniqOne")

	// So does a file that came.
	edit(one, "uniq; export const uniqOne = 2;")
	assert.Assert(t, waits(one))
	client.write(map[string]string{"/w/packages/lib/three.ts": `export const uniqThree = 1;`, "/w/packages/lib/index.ts": `export * from "./one"; export * from "./three";`})
	response = client.updateFrom(response, &ChangedLookupsResponse{Created: []string{"/w/packages/lib/three.ts"}, Changed: []string{"/w/packages/lib/index.ts"}})
	assert.Assert(t, !waits(one))
	offers("uniqOne", "uniqThree")
}

// A referenced project counts as built. What it writes is up to its config.
func TestAutoImportsFollowTheConfigOfAReference(t *testing.T) {
	t.Parallel()
	config := func(outDir string) string {
		return `{"compilerOptions":{"composite":true,"noLib":true,"rootDir":"src","outDir":"` + outDir + `"},"include":["src"]}`
	}
	c := newAutoImportClient(t, map[string]any{
		"/w/packages/app/package.json":  `{"dependencies":{"@m/lib":"*"}}`,
		"/w/node_modules/@m/lib":        vfstest.Symlink("/w/packages/lib"),
		"/w/packages/lib/package.json":  `{"name":"@m/lib","types":"dist/index.d.ts"}`,
		"/w/packages/lib/tsconfig.json": config("dist"),
		"/w/packages/lib/src/index.ts":  `export const uniqLib = 1;`,
	}, "/w/packages/app/main.ts", `,"options":{"projectReferences":[{"path":"/w/packages/lib/tsconfig.json"}]}`)
	c.offers("uniqLib")
	changed := func() {
		c.response = c.updateFrom(c.response, &ChangedLookupsResponse{Changed: []string{"/w/packages/lib/tsconfig.json"}})
	}
	for range 2 {
		c.write(map[string]string{"/w/packages/lib/tsconfig.json": config("other")})
		changed()
		c.offers()
		c.write(map[string]string{"/w/packages/lib/tsconfig.json": config("dist")})
		changed()
		c.offers("uniqLib")
		assert.NilError(t, c.fs.Remove("/w/packages/lib/tsconfig.json"))
		changed()
		c.offers()
		c.write(map[string]string{"/w/packages/lib/tsconfig.json": config("dist")})
		changed()
		c.offers("uniqLib")
	}
}

// What a registry reads is known when it is made, and the disk does not wait for it.
func TestAutoImportsFollowWhatChangesWhileTheyArePrepared(t *testing.T) {
	t.Parallel()
	c := newAutoImportClient(t, map[string]any{
		"/w/package.json":                   `{"dependencies":{"lone":"1"}}`,
		"/w/node_modules/lone/package.json": `{"name":"lone","types":"index.d.ts"}`,
		"/w/node_modules/lone/index.d.ts":   `export declare const uniqA: number;`,
	}, "/w/main.ts", "")
	sd := c.data(c.response)
	preferences := sd.snapshot.UserPreferences()
	importingFiles := map[tspath.PathKey]tspath.RootedFilePath{"/w/main.ts": "/w/main.ts"}
	sd.autoImports.setPreparing(true)
	prepared := c.session.snapshotHost.CloneSnapshotWithAutoImportsForProject(t.Context(), sd.snapshot, lsconv.FileNameToDocumentURI("/w/main.ts"), c.project(c.response).ID(), &preferences, importingFiles, nil)
	c.write(map[string]string{"/w/node_modules/lone/index.d.ts": `export declare const uniqB: number;`})
	c.tell("/w/node_modules/lone", "index.d.ts")
	assert.DeepEqual(t, c.outdated(), []string{})
	sd.autoImports.replace(prepared, importingFiles)
	sd.autoImports.setPreparing(false)
	c.offers("uniqB")
}

// An installer writes between the first completion and the watchers, for which it
// tells where they have to be, and gives its files the time that they had when they
// were published.
func TestAutoImportsFollowWhatChangesBeforeTheClientWatches(t *testing.T) {
	t.Parallel()
	c := newAutoImportClient(t, map[string]any{
		// The program reads only the nearest package.json.
		"/w/app/package.json":                     `{}`,
		"/w/package.json":                         `{"dependencies":{"lone":"1","other":"1"}}`,
		"/w/node_modules/lone/package.json":       `{"name":"lone","types":"index.d.ts"}`,
		"/w/node_modules/lone/index.d.ts":         `export * from "./deep/file";`,
		"/w/node_modules/lone/deep/file.d.ts":     `export declare const uniqA: number;`,
		"/w/node_modules/lone/next.d.ts":          `export declare const uniqNext: number;`,
		"/w/node_modules/other/package.json":      `{"name":"other","exports":{"./*":"./all/*.d.ts"}}`,
		"/w/node_modules/other/all/one.d.ts":      `export declare const uniqOne: number;`,
		"/w/node_modules/unlisted/package.json":   `{"name":"unlisted","types":"index.d.ts"}`,
		"/w/node_modules/unlisted/index.d.ts":     `export declare const uniqUnlisted: number;`,
		"/w/node_modules/.vite/deps/package.json": `{}`,
	}, "/w/app/main.ts", "")
	published := time.Date(1985, 10, 26, 8, 15, 0, 0, time.UTC)
	install := func(files map[string]string) {
		t.Helper()
		c.write(files)
		for name := range files {
			for path := tspath.RootedPath(name); path != "/w" && path != "/"; path = path.Directory().AsPath() {
				assert.NilError(t, c.fs.Chtimes(path, published, published))
			}
		}
	}
	// watch is what a client does once it has watchers.
	watch := func() {
		t.Helper()
		c.locations()
		if changed := c.changedLookups(c.response, nil); len(changed.Changed)+len(changed.Created) > 0 {
			c.response = c.updateFrom(c.response, changed)
		}
	}
	c.offers("uniqA", "uniqOne")
	install(map[string]string{"/w/node_modules/unlisted/index.d.ts": `export declare const uniqOther: number;`, "/w/node_modules/.vite/deps/chunk.js": ``})
	watch()
	assert.DeepEqual(t, c.outdated(), []string{})

	for _, step := range []struct {
		files map[string]string
		want  []string
	}{
		{map[string]string{"/w/node_modules/lone/deep/file.d.ts": `export declare const uniqB: number;`}, []string{"uniqB", "uniqOne"}},
		{map[string]string{"/w/node_modules/lone/deep/file.ts": `export const uniqC = 1;`}, []string{"uniqC", "uniqOne"}},
		{map[string]string{"/w/node_modules/lone/package.json": `{"name":"lone","types":"next.d.ts"}`}, []string{"uniqNext", "uniqOne"}},
		{map[string]string{"/w/node_modules/other/all/two.d.ts": `export declare const uniqTwo: number;`}, []string{"uniqNext", "uniqOne", "uniqTwo"}},
		{map[string]string{"/w/package.json": `{"dependencies":{"unlisted":"1"}}`}, []string{"uniqOther"}},
	} {
		// The client has no watchers at what is new, so it compares again.
		c.data(c.response).autoImports.compared = 0
		install(step.files)
		watch()
		c.offers(step.want...)
	}
}

// The registry is marked in the background, in a pause of the typing. An update that
// comes before the marked one is there derives from the one that is not marked.
func TestAutoImportsFollowWhatAnUpdateFindsBeingMarked(t *testing.T) {
	t.Parallel()
	c := newAutoImportClient(t, map[string]any{
		"/w/package.json":                   `{"dependencies":{"lone":"1"}}`,
		"/w/node_modules/lone/package.json": `{"name":"lone","types":"index.d.ts"}`,
		"/w/node_modules/lone/index.d.ts":   `export declare const uniqA: number;`,
	}, "/w/main.ts", "")
	c.offers("uniqA")
	c.write(map[string]string{"/w/node_modules/lone/index.d.ts": `export declare const uniqB: number;`})
	c.tell("/w/node_modules/lone", "index.d.ts")

	before, sd := c.response, c.data(c.response)
	sd.autoImports.preparing.Lock()
	outdated := sd.autoImports.startMarking()
	assert.Equal(t, outdated.Readers.Len(), 1)
	c.write(map[string]string{"/w/main.ts": `uniq `})
	c.response = c.updateFrom(before, &ChangedLookupsResponse{Changed: []string{"/w/main.ts"}})
	c.offers("uniqB")

	base, importingFiles, _ := c.session.retainPrepared(sd)
	sd.autoImports.replace(c.session.snapshotHost.CloneSnapshotWithOutdatedAutoImports(t.Context(), base, outdated, importingFiles), importingFiles)
	base.Deref()
	sd.autoImports.preparing.Unlock()
	c.response = before
	assert.DeepEqual(t, c.outdated(), []string{})
	c.offers("uniqB")
}

// A client names files that may be as before: those of a program that it has no word of,
// and one that a watcher told of, which no program has. Only the registry knows what the
// auto-imports were made from.
func TestAutoImportsStayWhereComparedFilesAreTheSame(t *testing.T) {
	t.Parallel()
	c := newAutoImportClient(t, map[string]any{
		"/w/package.json":                   `{"dependencies":{"@m/lib":"*","used":"1","lone":"1"}}`,
		"/w/node_modules/lone/package.json": `{"name":"lone","types":"index.d.ts"}`,
		"/w/node_modules/lone/index.d.ts":   `export declare const uniqA: number; export * from "./later";`,
		"/w/node_modules/lone/later.d.ts":   `export {};`,
		"/w/node_modules/used/package.json": `{"name":"used","types":"index.d.ts"}`,
		"/w/node_modules/used/index.d.ts":   `export declare const uniqUsed: number;`,
		"/w/node_modules/@m/lib":            vfstest.Symlink("/w/packages/lib"),
		"/w/packages/lib/package.json":      `{"name":"@m/lib","types":"index.ts"}`,
		"/w/packages/lib/index.ts":          `export const uniqLib = 1;`,
	}, "/w/main.ts", "")
	c.offers("uniqA", "uniqLib", "uniqUsed")

	registry := func() *autoimport.Registry {
		snapshot, _, _ := c.session.retainPrepared(c.data(c.response))
		defer snapshot.Deref()
		return snapshot.AutoImportRegistry()
	}
	compare := func(files string) {
		t.Helper()
		response, err := c.update(c.response, `{"compareFiles":[`+files+`]}`)
		assert.NilError(t, err)
		if response.Snapshot == c.response.Snapshot {
			c.release(response, false)
		}
		c.response = response
	}
	// stays: no package is looked at again.
	stays := func(files string, want ...string) {
		t.Helper()
		before := registry()
		compare(files)
		c.offers(want...)
		assert.Assert(t, registry() == before)
	}
	const lone = `"/w/node_modules/lone/index.d.ts"`
	const all = lone + `,"/w/main.ts","/w/node_modules/used/index.d.ts","/w/packages/lib/index.ts","/w/node_modules/none/index.d.ts"`
	stays(all, "uniqA", "uniqLib", "uniqUsed")

	// The watcher tells, and then the update that the client makes for it.
	c.write(map[string]string{"/w/node_modules/lone/index.d.ts": `export declare const uniqB: number; export * from "./later";`})
	c.tell("/w/node_modules/lone", "index.d.ts")
	c.offers("uniqB", "uniqLib", "uniqUsed")
	stays(all, "uniqB", "uniqLib", "uniqUsed")

	// The update alone: another text, by the name of the link or its own, a file that went and one that came.
	c.write(map[string]string{"/w/node_modules/lone/index.d.ts": `export declare const uniqC: number; export * from "./later";`})
	compare(lone)
	c.offers("uniqC", "uniqLib", "uniqUsed")
	c.write(map[string]string{"/w/packages/lib/index.ts": `export const uniqOwn = 1;`})
	compare(`"/w/packages/lib/index.ts"`)
	c.offers("uniqC", "uniqOwn", "uniqUsed")
	c.write(map[string]string{"/w/packages/lib/index.ts": `export const uniqLink = 1;`})
	compare(`"/w/node_modules/@m/lib/index.ts"`)
	c.offers("uniqC", "uniqLink", "uniqUsed")
	c.write(map[string]string{"/w/node_modules/came/package.json": `{"name":"came","types":"index.d.ts"}`, "/w/node_modules/came/index.d.ts": `export declare const uniqCame: number;`, "/w/package.json": `{"dependencies":{"@m/lib":"*","used":"1","lone":"1","came":"1"}}`})
	compare(`"/w/package.json","/w/node_modules/came/package.json"`)
	c.offers("uniqC", "uniqCame", "uniqLink", "uniqUsed")
	stays(all, "uniqC", "uniqCame", "uniqLink", "uniqUsed")

	// While the registry is made again.
	sd := c.data(c.response)
	sd.autoImports.setPreparing(true)
	c.write(map[string]string{"/w/node_modules/lone/index.d.ts": `export declare const uniqD: number;`})
	compare(lone)
	sd.autoImports.mu.Lock()
	assert.DeepEqual(t, sd.autoImports.meanwhileFiles, []tspath.RootedFilePath{"/w/node_modules/lone/index.d.ts"})
	sd.autoImports.mu.Unlock()
	sd.autoImports.setPreparing(false)
	c.offers("uniqCame", "uniqD", "uniqLink", "uniqUsed")
}
