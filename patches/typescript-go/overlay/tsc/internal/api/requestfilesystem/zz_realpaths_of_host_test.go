package requestfilesystem

import (
	"testing"

	"github.com/microsoft/TypeScript/tsc/internal/project"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs"
	"github.com/microsoft/TypeScript/tsc/internal/vfs/vfstest"
	"gotest.tools/v3/assert"
)

// A package of the workspace is open by its name in node_modules. With the tab's
// text its file was its own real path, so the files that import the package took
// the tab instead of the package's file.
func TestAFileWithATextHasTheRealPathOfTheHost(t *testing.T) {
	t.Parallel()
	host := vfstest.FromMap(map[string]any{
		"/node_modules/pkg":  vfstest.Symlink("/pkg"),
		"/pkg/index.ts":      "disk",
		"/pkg/other/file.ts": "disk",
	}, tspath.CaseSensitive)
	update := func(base vfs.FS, layer RequestFileSystem) vfs.FS {
		layer.Kind = KindLayer
		params, err := layer.WithEdits(base, base, "/")
		assert.NilError(t, err)
		result, err := NewForUpdate(params, base, "/", &project.FileChangeSummary{})
		assert.NilError(t, err)
		return result
	}
	check := func(fileSystem vfs.FS, text string) {
		t.Helper()
		content, ok := fileSystem.ReadFile("/node_modules/pkg/index.ts")
		assert.Assert(t, ok)
		assert.Equal(t, content, text)
		for path, real := range map[tspath.RootedPath]string{
			"/node_modules/pkg/index.ts":      "/pkg/index.ts",
			"/node_modules/pkg":               "/pkg",
			"/node_modules/pkg/other/file.ts": "/pkg/other/file.ts",
			"/node_modules":                   "/node_modules",
			"/pkg/index.ts":                   "/pkg/index.ts",
		} {
			assert.Equal(t, fileSystem.Realpath(path).AsString(), real)
		}
	}

	opened := update(host, RequestFileSystem{Files: map[string]string{"/node_modules/pkg/index.ts": "tab"}, RealpathsOfHost: true})
	check(opened, "tab")
	typed := update(opened, RequestFileSystem{Edits: map[string]RequestFileEdit{"/node_modules/pkg/index.ts": {NewText: "a "}}, RealpathsOfHost: true})
	check(typed, "a tab")
	check(update(typed, RequestFileSystem{ReleasedPaths: []string{"/node_modules/pkg/index.ts"}, RealpathsOfHost: true}), "disk")

	// A file that the host does not have is its own real path.
	created := update(typed, RequestFileSystem{Files: map[string]string{"/src/new.ts": "new"}, RealpathsOfHost: true})
	check(created, "a tab")
	assert.Equal(t, created.Realpath("/src/new.ts").AsString(), "/src/new.ts")
	assert.Equal(t, created.Realpath("/src").AsString(), "/src")

	// So is one that another request describes as a file, and one whose place is taken away from the host.
	described := update(typed, RequestFileSystem{Files: map[string]string{"/node_modules/pkg/index.ts": "own"}})
	assert.Equal(t, described.Realpath("/node_modules/pkg/index.ts").AsString(), "/node_modules/pkg/index.ts")
	assert.Equal(t, described.Realpath("/node_modules/pkg").AsString(), "/node_modules/pkg")
	removed := update(host, RequestFileSystem{RemovedPaths: []string{"/node_modules/pkg"}, Files: map[string]string{"/node_modules/pkg/index.ts": "own"}, RealpathsOfHost: true})
	assert.Equal(t, removed.Realpath("/node_modules/pkg/index.ts").AsString(), "/node_modules/pkg/index.ts")
}
