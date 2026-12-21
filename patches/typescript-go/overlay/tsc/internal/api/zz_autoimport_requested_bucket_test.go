package api

import (
	"context"
	"strconv"
	"testing"

	"github.com/microsoft/TypeScript/tsc/internal/bundled"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/json"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsutil"
	"github.com/microsoft/TypeScript/tsc/internal/testutil/projecttestutil"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"gotest.tools/v3/assert"
)

// Completions in a project that is not the file's default (a file in two
// projects; the client asks for the other one): the first request prepares
// that project's auto-import bucket, and the bucket stays prepared in the
// snapshots the following edits make. Before, every snapshot dropped it (only
// open files' default projects were kept) and every completion built the
// project's bucket again.
// Ledger(tsgo-autoimport-requested-project) — README behavior table row.
func TestRequestedProjectAutoImportsStayPreparedAcrossEdits(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	const fileName = "/home/projects/shared/index.ts"
	const options = `"compilerOptions": { "module": "esnext", "target": "esnext" }`
	projectSession, _ := projecttestutil.Setup(map[string]any{
		"/home/projects/a/tsconfig.json":  `{ ` + options + `, "files": ["../shared/index.ts", "../shared/export.ts"] }`,
		"/home/projects/b/tsconfig.json":  `{ ` + options + `, "files": ["../shared/index.ts", "../shared/export.ts"] }`,
		"/home/projects/shared/export.ts": "export const someValue = 1;",
		fileName:                          "someV",
	})
	defer projectSession.Close()
	projectSession.Configure(lsutil.UserPreferences{IncludeCompletionsForModuleExports: core.TSTrue, IncludeCompletionsForImportStatements: core.TSTrue})
	session := NewLSPSession(projectSession, nil)
	defer session.Close()

	var base string
	for round := range 4 {
		content := "someV"
		for range round {
			content = " " + content
		}
		payload := `{` + base + `"changes":{"openProjects":["/home/projects/a/tsconfig.json","/home/projects/b/tsconfig.json"],"openFiles":["` + fileName + `"]},` +
			`"openFilesWithContent":[{"fileName":"` + fileName + `","content":"` + content + `","scriptKind":3}]}`
		parsed, err := unmarshalPayload(string(MethodGetCurrentLanguageServerSnapshot), json.Value(payload))
		assert.NilError(t, err)
		resp, err := session.handleGetCurrentLanguageServerSnapshot(context.Background(), parsed.(*GetCurrentLanguageServerSnapshotParams))
		assert.NilError(t, err)
		base = `"baseSnapshot":` + strconv.FormatUint(uint64(resp.Snapshot), 10) + `,`
		defaultProject, err := session.handleGetDefaultProjectForFile(t.Context(), &GetDefaultProjectForFileParams{Snapshot: resp.Snapshot, File: DocumentIdentifier{FileName: fileName}})
		assert.NilError(t, err)
		var other *ProjectResponse
		for _, p := range resp.Projects {
			if p.ConfigFileName != nil && p.Handle != defaultProject.Handle {
				other = p
			}
		}
		assert.Assert(t, other != nil, "expected a configured project other than the file's default")

		// From the third snapshot on (built on the second request's adopted
		// prepared snapshot), the edit's snapshot is prepared without a retry.
		if round >= 2 {
			sd, err := session.getSnapshotData(resp.Snapshot)
			assert.NilError(t, err)
			proj := sd.snapshot.ProjectCollection.GetProjectByHandle(other.Handle)
			assert.Assert(t, sd.snapshot.AutoImportRegistry().IsPreparedForImportingFile(tspath.RootedFilePath(fileName), proj.ID(), sd.snapshot.UserPreferences()),
				"round %d: auto-imports of the requested project were dropped by the edit's snapshot", round)
		}
		completions, err := session.handleGetCompletionsAtPosition(t.Context(), &GetCompletionsAtPositionParams{Snapshot: resp.Snapshot, Project: other.Handle, File: DocumentIdentifier{FileName: fileName}, Position: uint32(len(content))})
		assert.NilError(t, err)
		found := false
		for _, entry := range completions.Entries {
			found = found || entry.Name == "someValue"
		}
		assert.Assert(t, found, "round %d: expected the auto-import completion for someValue", round)
		// The retry's prepared snapshot is adopted on the background queue; an
		// edit that arrives first builds on the older snapshot either way.
		projectSession.WaitForBackgroundTasks()
	}
}

// The kept bucket serves every file of the project, but module specifiers are
// cached per importing file, and only for open files and the requested one. A
// completion in a second file, which is not open, must prepare that file too:
// taken as prepared because the bucket was there, it crashed the server on the
// missing cache.
// Ledger(tsgo-autoimport-requested-project) — README behavior table row.
func TestKeptAutoImportBucketServesAnotherFile(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	const configFileName = "/home/projects/p/tsconfig.json"
	const first = "/home/projects/p/first.ts"
	const second = "/home/projects/p/second.ts"
	projectSession, _ := projecttestutil.Setup(map[string]any{
		configFileName:               `{ "compilerOptions": { "module": "esnext", "target": "esnext" } }`,
		"/home/projects/p/export.ts": "export const someValue = 1;",
		first:                        "someV",
		second:                       "someV",
	})
	defer projectSession.Close()
	projectSession.Configure(lsutil.UserPreferences{IncludeCompletionsForModuleExports: core.TSTrue, IncludeCompletionsForImportStatements: core.TSTrue})
	session := NewLSPSession(projectSession, nil)
	defer session.Close()

	for _, fileName := range []string{first, second} {
		payload := `{"changes":{"openProjects":["` + configFileName + `"]}}`
		parsed, err := unmarshalPayload(string(MethodGetCurrentLanguageServerSnapshot), json.Value(payload))
		assert.NilError(t, err)
		resp, err := session.handleGetCurrentLanguageServerSnapshot(context.Background(), parsed.(*GetCurrentLanguageServerSnapshotParams))
		assert.NilError(t, err)
		assert.Equal(t, len(resp.Projects), 1)
		completions, err := session.handleGetCompletionsAtPosition(t.Context(), &GetCompletionsAtPositionParams{Snapshot: resp.Snapshot, Project: resp.Projects[0].Handle, File: DocumentIdentifier{FileName: fileName}, Position: uint32(len("someV"))})
		assert.NilError(t, err)
		found := false
		for _, entry := range completions.Entries {
			found = found || entry.Name == "someValue"
		}
		assert.Assert(t, found, "%s: expected the auto-import completion for someValue", fileName)
		projectSession.WaitForBackgroundTasks()
	}
}
