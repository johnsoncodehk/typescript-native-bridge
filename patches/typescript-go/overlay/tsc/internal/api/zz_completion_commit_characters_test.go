package api

import (
	"context"
	"strings"
	"testing"

	"github.com/microsoft/TypeScript/tsc/internal/bundled"
	"github.com/microsoft/TypeScript/tsc/internal/json"
	"github.com/microsoft/TypeScript/tsc/internal/testutil/projecttestutil"
	"gotest.tools/v3/assert"
)

// Which characters accept a completion, and whether something new can be typed
// there: expectations are stock TypeScript 6.0.3's. Without them an editor takes
// its own default, and `.` in the path of an import accepted the first entry.
func TestCompletionsSayWhichCharactersAcceptThem(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	const fileName = "/home/projects/p/main.ts"
	const text = `import "./other";
type Mode = "on" | "off";
const mode: Mode = "on";
mode.length;
`
	projectSession, _ := projecttestutil.Setup(map[string]any{
		"/home/projects/p/tsconfig.json": `{ "compilerOptions": { "module": "esnext", "moduleResolution": "bundler", "target": "esnext" } }`,
		"/home/projects/p/other.ts":      "export {};",
		fileName:                         text,
	})
	defer projectSession.Close()
	session := NewLSPSession(projectSession, nil)
	defer session.Close()
	parsed, err := unmarshalPayload(string(MethodGetCurrentLanguageServerSnapshot), json.Value(`{"changes":{"openProjects":["/home/projects/p/tsconfig.json"]}}`))
	assert.NilError(t, err)
	resp, err := session.handleGetCurrentLanguageServerSnapshot(context.Background(), parsed.(*GetCurrentLanguageServerSnapshotParams))
	assert.NilError(t, err)
	assert.Equal(t, len(resp.Projects), 1)

	for _, cell := range []struct {
		before, entry, kindModifiers string
		commitCharacters             []string
		isNewIdentifierLocation      bool
	}{
		{before: `import "./`, entry: "other", kindModifiers: ".ts", commitCharacters: []string{}, isNewIdentifierLocation: true},
		{before: `const mode: Mode = "`, entry: "off", commitCharacters: []string{".", ",", ";"}},
		{before: `mode.`, entry: "charAt", kindModifiers: "declare", commitCharacters: []string{".", ",", ";"}},
	} {
		position := strings.Index(text, cell.before) + len(cell.before)
		completions, err := session.handleGetCompletionsAtPosition(t.Context(), &GetCompletionsAtPositionParams{Snapshot: resp.Snapshot, Project: resp.Projects[0].Handle, File: DocumentIdentifier{FileName: fileName}, Position: uint32(position)})
		assert.NilError(t, err)
		assert.DeepEqual(t, completions.DefaultCommitCharacters, cell.commitCharacters)
		assert.Equal(t, completions.IsNewIdentifierLocation, cell.isNewIdentifierLocation, cell.before)
		found := false
		for _, entry := range completions.Entries {
			if entry.Name == cell.entry {
				found = true
				assert.Equal(t, entry.KindModifiers, cell.kindModifiers, cell.before)
			}
		}
		assert.Assert(t, found, "%s: no entry %s", cell.before, cell.entry)
	}
}
