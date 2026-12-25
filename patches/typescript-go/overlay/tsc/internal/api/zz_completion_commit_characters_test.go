package api

import (
	"testing"

	"gotest.tools/v3/assert"
)

// Which characters accept a completion, and whether something new can be typed
// there: expectations are stock TypeScript 6.0.3's. Without them an editor takes
// its own default, and `.` in the path of an import accepted the first entry.
func TestCompletionsSayWhichCharactersAcceptThem(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/other.ts": "export {};",
		"/p/main.ts": `import "./other";
type Mode = "on" | "off";
const mode: Mode = "on";
mode.length;
`,
	})
	response, err := client.create(`{"createPrograms":[{"rootFiles":["/p/main.ts","/p/other.ts"],"compilerOptions":{"module":99,"moduleResolution":100,"target":99}}]}`)
	assert.NilError(t, err)

	for _, cell := range []struct {
		before, entry, kindModifiers string
		commitCharacters             []string
		isNewIdentifierLocation      bool
	}{
		{before: `import "./`, entry: "other", kindModifiers: ".ts", commitCharacters: []string{}, isNewIdentifierLocation: true},
		{before: `const mode: Mode = "`, entry: "off", commitCharacters: []string{".", ",", ";"}},
		{before: `mode.`, entry: "charAt", kindModifiers: "declare", commitCharacters: []string{".", ",", ";"}},
	} {
		completions := client.completions(response, "/p/main.ts", cell.before)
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
