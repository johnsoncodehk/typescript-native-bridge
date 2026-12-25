package project_test

import (
	"context"
	"slices"
	"strings"
	"testing"

	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/testutil/projecttestutil"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"gotest.tools/v3/assert"
)

// The bridge's lookup watch (createTnbLookupWatch) names the directories it
// watches from these locations by stock's rule, and a watch host matches
// events against the directories it was given as spelled. On a
// case-insensitive host (macOS) a folded path names a directory no spelled
// event is under: a missing import created outside the config's directory
// never reached Go, and the watch program kept its TS2307 (nightly
// macos-smoke, triage-external-edits watchreuse created-outside-import).
// projecttestutil's file system is case-insensitive, like macOS's.
func TestLookupLocationsKeepSpelling(t *testing.T) {
	t.Parallel()
	files := map[string]any{
		"/home/projects/TS/App/tsconfig.json": `{"compilerOptions": {"noLib": true, "module": "esnext", "moduleResolution": "bundler"}, "include": ["src"]}`,
		"/home/projects/TS/App/src/main.ts":   `import { o } from "../../Lib/o"; import { p } from "Pkg";`,
		"/home/projects/TS/Lib/other.ts":      `export const other = 1;`,
	}
	session, _ := projecttestutil.Setup(files)
	uri := lsproto.DocumentUri("file:///home/projects/TS/App/src/main.ts")
	session.DidOpenFile(context.Background(), uri, 1, files["/home/projects/TS/App/src/main.ts"].(string), lsproto.LanguageKindTypeScript)
	_, err := session.GetLanguageService(context.Background(), uri)
	assert.NilError(t, err)

	snapshot := session.Snapshot()
	project := snapshot.ProjectCollection.ConfiguredProject(tspath.PathKey("/home/projects/ts/app/tsconfig.json"))
	assert.Assert(t, project != nil)
	locations := snapshot.LookupLocations(project, snapshot, "")
	names := func(directory string) (files, missingDirectories []string) {
		for _, folder := range locations.Folders {
			assert.Assert(t, !strings.HasPrefix(folder.Directory, "/home/projects/ts/"), "folded: %s", folder.Directory)
			if folder.Directory == directory {
				files, missingDirectories = append(files, folder.MissingFiles...), append(missingDirectories, folder.MissingDirectories...)
			}
		}
		return files, missingDirectories
	}
	lookedUp, _ := names("/home/projects/TS/Lib")
	assert.Assert(t, slices.Contains(lookedUp, "o.ts"), "files: %v", lookedUp)
	_, missingDirectories := names("/home/projects/TS/App")
	assert.Assert(t, slices.Contains(missingDirectories, "node_modules"), "missing directories: %v", missingDirectories)
}
