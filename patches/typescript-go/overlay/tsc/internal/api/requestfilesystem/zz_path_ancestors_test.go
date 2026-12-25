package requestfilesystem

import (
	"slices"
	"testing"

	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"gotest.tools/v3/assert"
)

// The walk from the root down has the same steps as the parents from the path up:
// one that is left out or spelled otherwise would not find what the client gave.
func TestPathAncestorsAreTheParents(t *testing.T) {
	t.Parallel()
	for _, path := range []tspath.PathKey{"/", "/a", "/a/b.ts", "/a/b/c/package.json", "c:/", "c:/a/b.ts", "//server/", "//server/share/a.ts", "^/untitled/ts-nul-authority/a", "file:///a/b.ts", "a", ""} {
		parents := []tspath.PathKey{path}
		for path.Parent() != path {
			path = path.Parent()
			parents = append(parents, path)
		}
		slices.Reverse(parents)
		assert.DeepEqual(t, slices.Collect(requestPathAncestors(parents[len(parents)-1])), parents)
	}
}
