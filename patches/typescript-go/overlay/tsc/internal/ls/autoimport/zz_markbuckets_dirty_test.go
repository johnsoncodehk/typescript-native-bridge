package autoimport

import (
	"testing"

	"github.com/microsoft/TypeScript/tsc/internal/collections"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/project/dirty"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
)

type testProjectID string

func (id testProjectID) String() string { return string(id) }

// Two files of one project changing in one update must both be marked: with
// only one of them recorded, the exports of the other stay as they were in
// auto-import completions (Volar #5847). TypeScript 7.1 marks the bucket for a
// full rebuild; its own tests change one file per update.
func TestMarkBucketsDirtyTwoFilesInOneUpdate(t *testing.T) {
	const id = testProjectID("/p/tsconfig.json")
	projects := dirty.NewMap[ProjectID, *RegistryBucket](nil)
	projects.Add(id, &RegistryBucket{Paths: map[tspath.PathKey]string{"/p/a.ts": "", "/p/b.ts": ""}})
	b := &registryBuilder{
		base:        &Registry{caseSensitivity: tspath.CaseSensitive},
		projects:    projects,
		nodeModules: dirty.NewMap[tspath.PathKey, *RegistryBucket](nil),
	}
	b.markBucketsDirty(RegistryChange{
		Changed: *collections.NewSetFromItems[lsproto.DocumentUri]("file:///p/a.ts", "file:///p/b.ts"),
	}, nil)

	entry, _ := projects.Get(id)
	if state := entry.Value().state; !state.multipleFilesDirty {
		t.Fatalf("only %q is marked dirty, want both files", state.dirtyFile)
	}
}
