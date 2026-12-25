package requestfilesystem

import (
	"testing"
	"unsafe"

	"github.com/microsoft/TypeScript/tsc/internal/project"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs/vfstest"
	"gotest.tools/v3/assert"
)

// A client that has the programs before an edit keeps their files. With a copy
// of each text for the layer and one for the snapshot, 60 edits of a file of
// 1 MB kept 120 MB.
func TestTheLayerAndTheSnapshotHaveOneCopyOfAText(t *testing.T) {
	t.Parallel()
	base, err := NewForUpdate(&RequestFileSystem{Kind: KindLayer, Files: map[string]string{"/a.ts": "const a = 1;"}}, vfstest.FromMap(map[string]string{}, tspath.CaseSensitive), "/", &project.FileChangeSummary{})
	assert.NilError(t, err)
	params, err := (&RequestFileSystem{Kind: KindLayer, Edits: map[string]RequestFileEdit{"/a.ts": {Start: 10, Length: 1, NewText: "2"}}}).WithEdits(base, base, "/")
	assert.NilError(t, err)
	edited, err := NewForUpdate(params, base, "/", &project.FileChangeSummary{})
	assert.NilError(t, err)
	for _, layer := range []*requestFileSystem{getRequestFileSystem(base), getRequestFileSystem(edited)} {
		text, ok := layer.ReadFile("/a.ts")
		assert.Assert(t, ok)
		assert.Equal(t, unsafe.StringData(text), unsafe.StringData(layer.GetFile("/a.ts").Content()), text)
	}
}
