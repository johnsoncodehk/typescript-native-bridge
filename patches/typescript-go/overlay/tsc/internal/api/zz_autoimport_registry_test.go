package api

import (
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/microsoft/TypeScript/tsc/internal/bundled"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsutil"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/project"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"gotest.tools/v3/assert"
)

// Two files that change in one update (volar #5847): the registry forgot the
// second one, or both, and the completion never offered the new exports. The
// completion after that one waited for ever.
func TestAnEditGivesItsExportsToTheAutoImports(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/a.ts":    ``,
		"/p/b.ts":    ``,
		"/p/main.ts": `exported`,
	})
	offered := func(response *CreateSnapshotResponse) (names []string) {
		for _, entry := range client.completions(response, "/p/main.ts", "exported").Entries {
			if entry.Source != "" {
				names = append(names, entry.Name)
			}
		}
		slices.Sort(names)
		return names
	}
	response, err := client.create(`{"userPreferences":{"includeCompletionsForModuleExports":true},"createPrograms":[{"rootFiles":["/p/main.ts","/p/a.ts","/p/b.ts"],"compilerOptions":{"noLib":true,"module":99,"moduleResolution":100}}]}`)
	assert.NilError(t, err)
	assert.Equal(t, len(offered(response)), 0)
	response, err = client.update(response, `{"fileSystem":{"kind":"layer","files":{"/p/a.ts":"export const exportedByA = 1;","/p/b.ts":"export const exportedByB = 1;"}},"fileNotifications":{"changed":["/p/a.ts","/p/b.ts"]}}`)
	assert.NilError(t, err)
	for range 3 {
		assert.DeepEqual(t, offered(response), []string{"exportedByA", "exportedByB"})
	}
}

// What is kept for the auto-imports of one file serves every file of the project,
// but module specifiers are cached for each importing file: a second one is
// prepared too. Taken as prepared, it crashed on the missing cache.
// Ledger(tsgo-autoimport-requested-project).
func TestKeptAutoImportsServeAnotherFile(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/export.ts": "export const someValue = 1;",
		"/p/first.ts":  "someV",
		"/p/second.ts": "someV",
	})
	response, err := client.create(`{"userPreferences":{"includeCompletionsForModuleExports":true},"createPrograms":[{"rootFiles":["/p/export.ts","/p/first.ts","/p/second.ts"],"compilerOptions":{"noLib":true,"module":99,"moduleResolution":100}}]}`)
	assert.NilError(t, err)
	for _, fileName := range []tspath.RootedFilePath{"/p/first.ts", "/p/second.ts"} {
		found := false
		for _, entry := range client.completions(response, fileName, "someV").Entries {
			found = found || entry.Name == "someValue"
		}
		assert.Assert(t, found, "%s: no auto-import of someValue", fileName)
	}
}

// Ledger(tsgo-autoimport-after-pause): the registry is prepared once, when the
// user stops typing, and with the preferences that the editor asks with. Prepared
// after every edit it was thrown away by the next; prepared with others it was
// thrown away by the completion, or never used.
func TestClientSnapshotPreparesAutoImportsAfterAPause(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	const mainName, options = "/p/main.ts", `"compilerOptions":{"strict":true,"module":99,"moduleResolution":100}`
	synctest.Test(t, func(t *testing.T) {
		client := newProgramInputClientWithOptions(t, map[string]any{
			"/p/exporter.ts": `export function testFn() {}`,
			mainName:         ``,
		}, &project.SessionOptions{
			CurrentDirectory:   tspath.RootedDirectoryPathFromNormalized("/"),
			DefaultLibraryPath: bundled.LibPath(),
			PositionEncoding:   lsproto.PositionEncodingKindUTF8,
			DebounceDelay:      500 * time.Millisecond,
		})
		response, err := client.create(`{"createPrograms":[{"rootFiles":["/p/main.ts","/p/exporter.ts"],` + options + `}]}`)
		assert.NilError(t, err)
		preferences := func(name string) lsutil.UserPreferences {
			prefs := lsutil.NewDefaultUserPreferences()
			prefs.AutoImportFileExcludePatterns = []string{name}
			return prefs
		}
		prepared := func(prefs lsutil.UserPreferences) bool {
			synctest.Wait()
			snapshot, _, _ := client.session.retainPrepared(client.data(response))
			defer snapshot.Deref()
			return snapshot.AutoImportRegistry().IsPreparedForImportingFile(mainName, client.project(response).ID(), prefs)
		}
		// The client has its watchers there before the user asks for a completion.
		isPreparing := func() bool {
			locations, err := client.session.handleGetLookupLocations(t.Context(), &GetLookupLocationsParams{Snapshot: response.Snapshot, Project: client.project(response).Handle()})
			assert.NilError(t, err)
			return locations.IsPreparing
		}
		edit := func(content string, warm string) {
			next, err := client.update(response, `{"fileSystem":{"kind":"layer","files":{"/p/main.ts":"`+content+`"}}`+warm+`}`)
			assert.NilError(t, err)
			client.release(response, false)
			response = next
			time.Sleep(300 * time.Millisecond)
		}
		const warm = `,"warmAutoImports":{"file":"/p/main.ts","userPreferences":{"autoImportFileExcludePatterns":["one"]}}`
		edit("t", `,"warmAutoImports":{"file":"/p/main.ts","userPreferences":{"includeCompletionsForModuleExports":false}}`)
		time.Sleep(time.Second)
		assert.Assert(t, !prepared(lsutil.NewDefaultUserPreferences()), "prepared for an editor that does not ask for auto-imports")
		for _, content := range []string{"te", "tes", "test"} {
			edit(content, warm)
			assert.Assert(t, !prepared(preferences("one")), "prepared between two edits")
		}
		time.Sleep(300 * time.Millisecond)
		assert.Assert(t, prepared(preferences("one")), "not prepared after the pause, or with other preferences")

		// An edit without a pause after it, and the release.
		edit("testF", warm)
		client.release(response, false)
		time.Sleep(time.Second)
		synctest.Wait()

		// The first program of a project: the user has opened the file.
		response, err = client.create(`{"createPrograms":[{"rootFiles":["/p/main.ts","/p/exporter.ts"],` + options + `}]` + warm + `}`)
		assert.NilError(t, err)
		assert.Assert(t, !prepared(preferences("one")), "prepared before the errors that the editor asks for first")
		assert.Assert(t, isPreparing())
		time.Sleep(time.Second)
		assert.Assert(t, prepared(preferences("one")), "not prepared after the first program")
		assert.Assert(t, !isPreparing())

		// The user opens a file of a project, and soon after a file of another one.
		response, err = client.create(`{"createPrograms":[{"rootFiles":["/p/main.ts"],` + options + `}]` + warm + `}`)
		assert.NilError(t, err)
		passed := response
		time.Sleep(300 * time.Millisecond)
		response, err = client.create(`{"createPrograms":[{"rootFiles":["/p/main.ts","/p/exporter.ts"],` + options + `}]` + strings.Replace(warm, "main.ts", "exporter.ts", 1) + `}`)
		assert.NilError(t, err)
		time.Sleep(time.Second)
		synctest.Wait()
		assert.Assert(t, client.data(response).autoImports.prepared != nil, "not prepared for the file that was opened last")
		assert.Assert(t, client.data(passed).autoImports.prepared == nil, "prepared for a file that the user has only passed")
	})
}
