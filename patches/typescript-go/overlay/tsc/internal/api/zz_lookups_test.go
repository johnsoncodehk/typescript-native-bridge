package api

import (
	"slices"
	"testing"

	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/json"
	"github.com/microsoft/TypeScript/tsc/internal/project"
	"gotest.tools/v3/assert"
)

// lookAgain is what a client does before it asks for the next program: it takes
// the names that the last one looked up, and has them looked up again.
func (c *programInputClient) lookAgain(response *CreateSnapshotResponse) *ChangedLookupsResponse {
	c.t.Helper()
	handle := c.project(response).Handle()
	locations, err := c.session.handleGetLookupLocations(c.t.Context(), &GetLookupLocationsParams{Snapshot: response.Snapshot, Project: handle})
	assert.NilError(c.t, err)
	params := &GetChangedLookupsParams{Snapshot: response.Snapshot, Project: handle}
	for _, folder := range locations.Folders {
		params.Folders = append(params.Folders, DocumentIdentifier{FileName: folder.Directory})
	}
	changed, err := c.session.handleGetChangedLookups(c.t.Context(), params)
	assert.NilError(c.t, err)
	slices.Sort(changed.Changed)
	slices.Sort(changed.Created)
	return changed
}

func (c *programInputClient) write(files map[string]string) {
	c.t.Helper()
	for name, text := range files {
		assert.NilError(c.t, c.fs.WriteFile(c.session.toFileName(DocumentIdentifier{FileName: name}), text))
	}
}

// updateFrom gives Go the lookups that end otherwise, as a client does.
func (c *programInputClient) updateFrom(response *CreateSnapshotResponse, changed *ChangedLookupsResponse) *CreateSnapshotResponse {
	c.t.Helper()
	notifications, err := json.Marshal(changed)
	assert.NilError(c.t, err)
	updated, err := c.update(response, `{"fileNotifications":`+string(notifications)+`}`)
	assert.NilError(c.t, err)
	return updated
}

const lookupOptions = `"compilerOptions":{"noLib":true,"module":99,"moduleResolution":100`

// Before, a changed lookup was one of the language server's present snapshot:
// a program that a client had made itself had none.
func TestChangedLookupsAreThoseOfTheGivenSnapshot(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts":              `import { v } from "dep"; import { near } from "./near.js"; export const text: string = v; export const n: number = near;`,
		"/p/near.d.ts":             `export declare const near: number;`,
		"/p/node_modules/other.ts": ``,
	})
	const program = `{"createPrograms":[{"rootFiles":["/p/index.ts"],` + lookupOptions + `}}]}`
	without, err := client.create(program)
	assert.NilError(t, err)
	assert.DeepEqual(t, client.semanticErrors(without), []string{"Cannot find module 'dep' or its corresponding type declarations."})
	assert.DeepEqual(t, client.lookAgain(without), &ChangedLookupsResponse{})

	client.write(map[string]string{
		"/p/node_modules/dep/package.json": `{"name":"dep","version":"1.0.0","types":"index.d.ts"}`,
		"/p/node_modules/dep/index.d.ts":   `export declare const v: number;`,
	})
	installed := client.lookAgain(without)
	assert.DeepEqual(t, installed, &ChangedLookupsResponse{Created: []string{"/p/node_modules/dep"}})
	with := client.updateFrom(without, installed)
	assert.DeepEqual(t, client.semanticErrors(with), []string{"Type 'number' is not assignable to type 'string'."})
	assert.DeepEqual(t, client.lookAgain(with), &ChangedLookupsResponse{})

	// A file that the import prefers to the one it found.
	client.write(map[string]string{"/p/near.ts": `export const near = "";`})
	preferred := client.lookAgain(with)
	assert.DeepEqual(t, preferred, &ChangedLookupsResponse{Changed: []string{"/p/near.ts"}})
	assert.DeepEqual(t, client.semanticErrors(client.updateFrom(with, preferred)), []string{"Type 'number' is not assignable to type 'string'.", "Type 'string' is not assignable to type 'number'."})

	// The earlier program looked before the package was there, and still did.
	assert.DeepEqual(t, client.lookAgain(without), &ChangedLookupsResponse{Changed: []string{"/p/near.ts"}, Created: []string{"/p/node_modules/dep"}})
}

// A file that only the client has is where it was, although the disk has none.
func TestChangedLookupsSeeTheFilesOfTheClient(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts": `import { a } from "./a"; import { v } from "dep"; export const n: number = a; export const m: number = v;`,
	})
	response, err := client.create(`{"createPrograms":[{"rootFiles":["/p/index.ts"],` + lookupOptions + `}}],"fileSystem":{"kind":"layer","files":{"/p/a.ts":"export const a = 1;","/p/node_modules/dep/package.json":"{\"types\":\"i.d.ts\"}","/p/node_modules/dep/i.d.ts":"export declare const v: number;"}}}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, client.semanticErrors(response), []string{})
	assert.DeepEqual(t, client.lookAgain(response), &ChangedLookupsResponse{})
}

// The snapshot does not ask the disk about a file that it was told is deleted,
// so its file system has no answer for it.
func TestChangedLookupsSeeADeletedFile(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts": `import { a } from "./a.js"; export const n: number = a;`,
		"/p/a.ts":     `export const a = 1;`,
	})
	response, err := client.create(`{"createPrograms":[{"rootFiles":["/p/index.ts"],` + lookupOptions + `}}]}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, client.semanticErrors(response), []string{})

	assert.NilError(t, client.fs.Remove("/p/a.ts"))
	without, err := client.update(response, `{"fileNotifications":{"deleted":["/p/a.ts"]}}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, client.semanticErrors(without), []string{"Cannot find module './a.js' or its corresponding type declarations."})
	assert.DeepEqual(t, client.lookAgain(without), &ChangedLookupsResponse{})

	client.write(map[string]string{"/p/a.ts": `export const a = "";`})
	back := client.lookAgain(without)
	assert.DeepEqual(t, back, &ChangedLookupsResponse{Changed: []string{"/p/a.ts"}})
	assert.DeepEqual(t, client.semanticErrors(client.updateFrom(without, back)), []string{"Type 'string' is not assignable to type 'number'."})
}

// Before, only the first `@types` package that was installed was seen where
// `types` is `["*"]`: with the second one, no directory was missing.
func TestChangedLookupsSeeAnotherTypesPackage(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts": `export const one: number = first; export const two: number = second;`,
		"/p/node_modules/@types/first/index.d.ts": `declare const first: number;`,
	})
	response, err := client.create(`{"createPrograms":[{"rootFiles":["/p/index.ts"],` + lookupOptions + `,"types":["*"],"typeRoots":["/p/node_modules/@types"]}}]}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, client.semanticErrors(response), []string{"Cannot find name 'second'."})
	assert.DeepEqual(t, client.lookAgain(response), &ChangedLookupsResponse{})

	client.write(map[string]string{"/p/node_modules/@types/second/index.d.ts": `declare const second: number;`})
	installed := client.lookAgain(response)
	assert.DeepEqual(t, installed, &ChangedLookupsResponse{Created: []string{"/p/node_modules/@types"}})
	assert.DeepEqual(t, client.semanticErrors(client.updateFrom(response, installed)), []string{})
}

// The answer that the client has already is not sent again.
func TestLookupLocationsStayWithAnEdit(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{"/p/index.ts": `import "none"; export const n = 1;`})
	response, err := client.create(`{"createPrograms":[{"rootFiles":["/p/index.ts"],` + lookupOptions + `}}]}`)
	assert.NilError(t, err)
	locations := func(response *CreateSnapshotResponse, known string) *LookupLocationsResponse {
		t.Helper()
		answer, err := client.session.handleGetLookupLocations(t.Context(), &GetLookupLocationsParams{Snapshot: response.Snapshot, Project: client.project(response).Handle(), Known: known})
		assert.NilError(t, err)
		return answer
	}
	first := locations(response, "")
	assert.Assert(t, core.Some(first.Folders, func(folder *project.LookupFolder) bool {
		return folder.Directory == "/p" && slices.Contains(folder.MissingDirectories, "node_modules")
	}))
	edited, err := client.update(response, `{"fileSystem":{"kind":"layer","files":{"/p/index.ts":"import \"none\"; export const n = 2;"}},"fileNotifications":{"changed":["/p/index.ts"]}}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, locations(edited, first.Key), &LookupLocationsResponse{Key: first.Key, Since: first.Since})
}
