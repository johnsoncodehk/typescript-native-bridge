package api

import (
	"encoding/binary"
	"fmt"
	"runtime"
	"strings"
	"testing"

	"github.com/microsoft/TypeScript/tsc/internal/json"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs/vfstest"
	"gotest.tools/v3/assert"
)

// A client that makes one program after another closes the one before. What it
// may still ask of the closed one: the texts of its files, and, with the program
// made again, the answers that it gave.

func (c *programInputClient) textOf(response *CreateSnapshotResponse, fileName tspath.RootedFilePath) string {
	c.t.Helper()
	result, err := c.session.handleGetFileTexts(c.t.Context(), &GetFileTextsParams{Snapshot: response.Snapshot, Files: []tspath.RootedFilePath{"/p/none.ts", fileName}})
	assert.NilError(c.t, err)
	data := result.(RawBinary)
	assert.Equal(c.t, int32(binary.LittleEndian.Uint32(data)), int32(-1))
	if length := int32(binary.LittleEndian.Uint32(data[4:])); length < 0 {
		return "<none>"
	} else {
		assert.Equal(c.t, len(data), 8+int(length))
	}
	return string(data[8:])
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

// A program that is made again has the errors that it had, whatever came since. Before,
// the answers took about 200 bytes for each name: a client that adds one root file
// after the other closes a program for each, and the memory grew with the square of them.
func TestClosedProgramKeepsItsAnswersInAFewBytes(t *testing.T) {
	const modules, closed = 200, 40
	var imports strings.Builder
	for i := range modules {
		fmt.Fprintf(&imports, "import './folder/missing%d';\n", i)
	}
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts":              `import { linked } from "linked"; import { a } from "./late"; import { b } from "./dir/late"; import { c } from "late"; export const text: string = linked; [a, b, c];`,
		"/p/many.ts":               imports.String(),
		"/p/folder/other.ts":       `export {};`,
		"/store/linked/index.d.ts": `export declare const linked: number;`,
		"/p/node_modules/linked":   vfstest.Symlink("/store/linked"),
	})
	const program = `"createPrograms":[{"rootFiles":["/p/index.ts"],` + lookupOptions + `}}]`
	response, err := client.create(`{` + program + `}`)
	assert.NilError(t, err)
	errors, names := client.semanticErrors(response), client.program(response).GetSourceFiles()
	assert.Equal(t, len(errors), 4)
	client.release(response, true)
	client.write(map[string]string{"/p/late.ts": `export {};`, "/p/dir/late.ts": `export {};`, "/p/node_modules/late/index.d.ts": `export {};`, "/p/node_modules/linked.d.ts": `export declare const linked: string;`})
	// Another program has one of them: its text tells whether the file is there.
	_, err = client.create(`{"createPrograms":[{"rootFiles":["/p/late.ts"],` + lookupOptions + `}}]}`)
	assert.NilError(t, err)
	handle, err := json.Marshal(response.Snapshot)
	assert.NilError(t, err)
	again, err := client.create(`{"filesOf":` + string(handle) + `,` + program + `}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, client.semanticErrors(again), errors)
	assert.Equal(t, len(client.program(again).GetSourceFiles()), len(names))
	client.release(again, false)

	heap := func() int64 {
		var stats runtime.MemStats
		runtime.GC()
		runtime.GC()
		runtime.ReadMemStats(&stats)
		return int64(stats.HeapAlloc)
	}
	many := func() *CreateSnapshotResponse {
		response, err := client.create(`{"createPrograms":[{"rootFiles":["/p/many.ts"],` + lookupOptions + `}}]}`)
		assert.NilError(t, err)
		return response
	}
	client.release(many(), true)
	before := heap()
	for range closed {
		client.release(many(), true)
	}
	// Each module is looked for with five extensions at least, and as a directory.
	perName := (heap() - before) / (closed * modules * 6)
	assert.Assert(t, perName < 40, "%d bytes for each name that a closed program has looked for", perName)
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

// An editor sends a keystroke, and not the text of the file. The range is one of the
// text that the updated snapshot has, whatever other snapshots of it are there.
func TestAnEditIsOfTheTextOfTheUpdatedSnapshot(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{"/p/a.ts": `disk`})
	update := func(base *CreateSnapshotResponse, fileSystem string) *CreateSnapshotResponse {
		response, err := client.update(base, `{"fileSystem":{"kind":"layer","files":{},`+fileSystem+`}}`)
		assert.NilError(t, err)
		return response
	}
	first, err := client.create(`{"fileSystem":{"kind":"layer","files":{"/p/a.ts":"const face = \"😀\", x = 1;"}},"createPrograms":[{"rootFiles":["/p/a.ts"],"compilerOptions":{"noLib":true}}]}`)
	assert.NilError(t, err)
	second := update(first, `"edits":{"/p/a.ts":{"start":19,"length":1,"newText":"yy"}}`)
	third := update(second, `"edits":{"/p/a.ts":{"start":25,"length":0,"newText":"0"}},"scriptKinds":{"/p/a.ts":3}`)
	other := update(first, `"edits":{"/p/a.ts":{"start":23,"length":1,"newText":""}}`)
	assert.Equal(t, client.textOf(first, "/p/a.ts"), `const face = "😀", x = 1;`)
	assert.Equal(t, client.textOf(second, "/p/a.ts"), `const face = "😀", yy = 1;`)
	assert.Equal(t, client.textOf(third, "/p/a.ts"), `const face = "😀", yy = 10;`)
	assert.Equal(t, client.textOf(other, "/p/a.ts"), `const face = "😀", x = ;`)

	released := update(third, `"releasedPaths":["/p/a.ts"]`)
	_, err = client.update(released, `{"fileSystem":{"kind":"layer","files":{},"edits":{"/p/a.ts":{"start":0,"length":0,"newText":"x"}}}}`)
	assert.ErrorContains(t, err, "no text that it is of")

	// A file is opened with the text that the snapshot has read, and nobody sends it: 2.3 MB
	// for lib.dom.d.ts, to every project. The disk has another one since.
	assert.NilError(t, client.fs.WriteFile("/p/a.ts", `written since`))
	opened := update(released, `"edits":{"/p/a.ts":{"start":0,"length":0,"newText":""}}`)
	assert.Equal(t, client.textOf(opened, "/p/a.ts"), `disk`)
	typed := update(opened, `"edits":{"/p/a.ts":{"start":4,"length":0,"newText":"s"}}`)
	assert.Equal(t, client.textOf(typed, "/p/a.ts"), `disks`)
}

// Before, the chains of the process shared one note of which time stamp of a
// file had been looked at: the first chain that asked about a write took it away
// from the others, which went on with the old text. And a chain has the text that
// it read until its client says that the file may have changed.
func TestEveryChainLearnsOfAWrite(t *testing.T) {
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
	update := func(base *CreateSnapshotResponse, changes string) *CreateSnapshotResponse {
		response, err := client.update(base, changes)
		assert.NilError(t, err)
		return response
	}
	first, second := create(), create()
	assert.NilError(t, client.fs.WriteFile("/p/index.ts", `export const n = 2;`))
	for _, chain := range []*CreateSnapshotResponse{first, second} {
		untold := update(chain, `{"fileNotifications":{"changed":["/p/other.ts"]}}`)
		assert.Equal(t, client.textOf(untold, "/p/index.ts"), `export const n = 1;`)
		assert.Equal(t, client.textOf(update(untold, `{"compareFiles":["/p/index.ts"]}`), "/p/index.ts"), `export const n = 2;`)
	}
}
