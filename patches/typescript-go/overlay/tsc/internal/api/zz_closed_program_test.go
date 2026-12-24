package api

import (
	"testing"

	"github.com/microsoft/TypeScript/tsc/internal/json"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"gotest.tools/v3/assert"
)

// A client that makes one program after another closes the one before. What it
// may still ask of the closed one: the texts of its files, and, with the program
// made again, the answers that it gave.

func (c *programInputClient) textOf(response *CreateSnapshotResponse, fileName tspath.RootedFilePath) string {
	c.t.Helper()
	texts, err := c.session.handleGetFileTexts(c.t.Context(), &GetFileTextsParams{Snapshot: response.Snapshot, Files: []tspath.RootedFilePath{fileName, "/p/none.ts"}})
	assert.NilError(c.t, err)
	assert.Equal(c.t, len(texts), 2)
	assert.Assert(c.t, texts[1] == nil)
	if texts[0] == nil {
		return "<none>"
	}
	return *texts[0]
}

func (c *programInputClient) release(response *CreateSnapshotResponse, keepFiles bool) {
	c.t.Helper()
	_, err := c.session.handleRelease(c.t.Context(), &ReleaseParams{Snapshot: response.Snapshot, KeepFiles: keepFiles})
	assert.NilError(c.t, err)
}

// Before, a released snapshot took its texts along: the client had to read the
// disk again, and got what is there now.
func TestClosedProgramKeepsItsFiles(t *testing.T) {
	t.Parallel()
	const program = `"createPrograms":[{"rootFiles":["/p/index.ts"],"compilerOptions":{"noLib":true}}]`
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts":    `import { imported } from "./imported"; import { sent } from "./sent"; export const text: string = imported + sent;`,
		"/p/imported.ts": `export const imported: number = 1;`,
	})
	response, err := client.create(`{"fileSystem":{"kind":"layer","files":{"/p/sent.ts":"export const sent = 1;"}},` + program + `}`)
	assert.NilError(t, err)
	errors := client.semanticErrors(response)
	assert.DeepEqual(t, errors, []string{"Type 'number' is not assignable to type 'string'."})

	client.release(response, true)
	_, err = client.session.getSnapshotData(response.Snapshot)
	assert.Assert(t, err != nil, "the snapshot is still there")
	assert.NilError(t, client.fs.WriteFile("/p/imported.ts", `export const imported: string = "";`))
	assert.NilError(t, client.fs.WriteFile("/p/sent.ts", `export const sent: string = "";`))
	assert.Equal(t, client.textOf(response, "/p/imported.ts"), `export const imported: number = 1;`)
	assert.Equal(t, client.textOf(response, "/p/sent.ts"), `export const sent = 1;`)

	handle, err := json.Marshal(response.Snapshot)
	assert.NilError(t, err)
	filesOf := `{"filesOf":` + string(handle) + `,` + program + `}`
	again, err := client.create(filesOf)
	assert.NilError(t, err)
	assert.DeepEqual(t, client.semanticErrors(again), errors)

	// The second release ends it.
	client.release(response, false)
	_, err = client.session.handleGetFileTexts(t.Context(), &GetFileTextsParams{Snapshot: response.Snapshot})
	assert.Assert(t, err != nil)
	_, err = client.create(filesOf)
	assert.Assert(t, err != nil)
	assert.DeepEqual(t, client.semanticErrors(again), errors)
	client.release(again, false)
	assert.Equal(t, len(client.session.fileTables), 0)
}

// Before, a layer could replace a text or say that the file is gone, but not
// that the disk has the file again: a file closed after a save kept the text of
// the editor for good.
func TestLayerReleasesAFile(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts": `import { a } from "./a"; import { b } from "./b"; export const text: string = a + b;`,
		"/p/a.ts":     `export const a: string = "";`,
	})
	response, err := client.create(`{"fileSystem":{"kind":"layer","files":{"/p/a.ts":"export const a = 1;","/p/b.ts":"export const b = 1;"}},"createPrograms":[{"rootFiles":["/p/index.ts"],"compilerOptions":{"noLib":true}}]}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, client.semanticErrors(response), []string{"Type 'number' is not assignable to type 'string'."})
	released, err := client.update(response, `{"fileSystem":{"kind":"layer","files":{},"releasedPaths":["/p/a.ts","/p/b.ts"]}}`)
	assert.NilError(t, err)
	assert.Equal(t, client.textOf(released, "/p/a.ts"), `export const a: string = "";`)
	assert.Equal(t, client.textOf(released, "/p/b.ts"), "<none>")
	assert.Assert(t, client.program(released).GetSourceFile("/p/b.ts") == nil)

	// It is the disk's from now on.
	assert.NilError(t, client.fs.WriteFile("/p/a.ts", `export const a = 2;`))
	changed, err := client.update(released, `{"fileNotifications":{"changed":["/p/a.ts"]}}`)
	assert.NilError(t, err)
	assert.Equal(t, client.textOf(changed, "/p/a.ts"), `export const a = 2;`)
}

// Before, the chains of the process shared one note of which time stamp of a
// file had been looked at: the first chain that saw a write nobody told of took
// it away from the others, which went on with the old text.
func TestEveryChainLearnsOfAnUntoldWrite(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts": `export const n = 1;`,
		"/p/other.ts": `export const m = 1;`,
	})
	create := func() *CreateSnapshotResponse {
		response, err := client.create(`{"createPrograms":[{"rootFiles":["/p/index.ts","/p/other.ts"],"compilerOptions":{"noLib":true}}]}`)
		assert.NilError(t, err)
		return response
	}
	update := func(base *CreateSnapshotResponse) *CreateSnapshotResponse {
		response, err := client.update(base, `{"fileNotifications":{"changed":["/p/other.ts"]}}`)
		assert.NilError(t, err)
		return response
	}
	first, second := update(create()), update(create())
	assert.NilError(t, client.fs.WriteFile("/p/index.ts", `export const n = 2;`))
	for _, chain := range []*CreateSnapshotResponse{first, second} {
		assert.Equal(t, client.textOf(update(chain), "/p/index.ts"), `export const n = 2;`)
	}
}
