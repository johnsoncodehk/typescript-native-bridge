package project

import (
	"testing"

	"github.com/microsoft/TypeScript/tsc/internal/collections"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsconv"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs/vfstest"
	"gotest.tools/v3/assert"
)

// The programs of a new snapshot are made while the cached directories are still those
// of the snapshot before. A type root listed what was deleted since, each time as a
// folder, and `"types": ["*"]` asked for a type package of that name: TS2688, until
// something else made another program. Ledger(tsgo-listing-of-deleted).
func TestAListingHasNothingThatWasDeleted(t *testing.T) {
	t.Parallel()
	const here = "export {};"
	files := []tspath.RootedFilePath{"/types/gone/index.d.ts", "/types/gone/deep/more.d.ts", "/types/loose.d.ts", "/types/half/gone.d.ts", "/types/half/here.d.ts", "/types/here/index.d.ts"}
	deleted := files[:4]
	for name, tell := range map[string]func(builder *snapshotFSBuilder){
		"told of each file": func(builder *snapshotFSBuilder) {
			var uris collections.Set[lsproto.DocumentUri]
			for _, file := range deleted {
				uris.Add(lsconv.FileNameToDocumentURI(file))
			}
			builder.markDirtyFiles(FileChangeSummary{Deleted: uris})
		},
		"told that anything can have changed": func(builder *snapshotFSBuilder) { builder.invalidateCache() },
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			disk := vfstest.FromMap(map[string]string{}, tspath.CaseSensitive)
			for _, file := range files {
				assert.NilError(t, disk.WriteFile(file, here))
			}
			next := func(last *SnapshotFS) *snapshotFSBuilder {
				return newSnapshotFSBuilderFromSource(newTestLayeredFileSystem(disk), last.cacheFiles, last.cacheDirectories, last.nodeModulesRealpathAliases)
			}
			first := next(&SnapshotFS{})
			for _, file := range files {
				assert.Assert(t, first.GetFile(file) != nil)
			}
			snapshot, _ := first.Finalize()
			for _, path := range []tspath.RootedPath{"/types/gone", "/types/loose.d.ts", "/types/half/gone.d.ts"} {
				assert.NilError(t, disk.Remove(path))
			}

			// A builder that nobody tells of it goes on with what the snapshot has read.
			untold := next(snapshot).GetAccessibleEntries("/types")
			assert.DeepEqual(t, untold.Directories, []string{"gone", "half", "here"})
			assert.DeepEqual(t, untold.Files, []string{"loose.d.ts"})

			told := next(snapshot)
			tell(told)
			entries := told.GetAccessibleEntries("/types")
			assert.DeepEqual(t, entries.Directories, []string{"half", "here"})
			assert.Equal(t, len(entries.Files), 0, "%v", entries.Files)
			half := told.GetAccessibleEntries("/types/half")
			assert.Equal(t, len(half.Directories), 0, "%v", half.Directories)
			assert.DeepEqual(t, half.Files, []string{"here.d.ts"})
		})
	}
}
