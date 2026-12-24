package api

import (
	"context"
	"testing"

	"github.com/microsoft/TypeScript/tsc/internal/bundled"
	"github.com/microsoft/TypeScript/tsc/internal/json"
	"github.com/microsoft/TypeScript/tsc/internal/testutil/projecttestutil"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"gotest.tools/v3/assert"
)

// An import of a .vue file that is no root file: only the client's resolution can tell that it is one, so the
// project says which files it found and did not take, one for each extension. Once the client gives the
// extension, the program has the files, and a text of one that nothing imports any more is no error.
func TestUnknownExtensionFiles(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	const dir = "/home/projects/w/"
	const configFileName = dir + "tsconfig.json"
	projectSession, _ := projecttestutil.Setup(map[string]any{
		configFileName:                          `{ "include": ["**/*"] }`,
		dir + "main.ts":                         "import './app.service';\nimport './missing.vue';\nimport './Declared.vue';\nimport 'pkg';\n",
		dir + "other.ts":                        "import './App.vue';\nimport './style.css';\n",
		dir + "app.service.ts":                  "export {};\n",
		dir + "App.vue":                         "<template></template>\n",
		dir + "Unused.vue":                      "<template></template>\n",
		dir + "Declared.vue":                    "<template></template>\n",
		dir + "Declared.d.vue.ts":               "export {};\n",
		dir + "style.css":                       "p {}\n",
		dir + "node_modules/pkg/package.json":   `{ "name": "pkg", "exports": "./src/Button.vue" }`,
		dir + "node_modules/pkg/src/Button.vue": "<template></template>\n",
		dir + "node_modules/pkg/src/unused.tsx": "export {};\n",
	})
	defer projectSession.Close()
	session := NewLSPSession(projectSession, nil)
	defer session.Close()

	send := func(options string, more string) *ProjectResponse {
		t.Helper()
		parsed, err := unmarshalPayload(string(MethodGetCurrentLanguageServerSnapshot), json.Value(`{"changes":{"openProjects":["`+configFileName+`"],`+
			`"projectOptions":[{"file":"`+configFileName+`","compilerOptions":{"noEmit":true,"module":99,"moduleResolution":100,"allowArbitraryExtensions":true}`+options+`}]}`+more+`}`))
		assert.NilError(t, err)
		result, err := session.handleGetCurrentLanguageServerSnapshot(context.Background(), parsed.(*GetCurrentLanguageServerSnapshotParams))
		assert.NilError(t, err)
		projects := result.Projects
		assert.Equal(t, len(projects), 1)
		return projects[0]
	}
	has := func(name tspath.RootedFilePath) bool {
		return projectSession.Snapshot().ProjectCollection.ConfiguredProjects()[0].GetProgram().GetSourceFile(dir+name) != nil
	}

	project := send("", "")
	assert.DeepEqual(t, project.UnknownExtensionFiles, []tspath.RootedFilePath{dir + "node_modules/pkg/src/Button.vue", dir + "style.css"})
	assert.Assert(t, !has("App.vue"))
	assert.Assert(t, has("Declared.d.vue.ts"))

	project = send(`,"importedExtensions":[".vue"]`, "")
	assert.DeepEqual(t, project.UnknownExtensionFiles, []tspath.RootedFilePath{dir + "style.css"})
	assert.Assert(t, has("App.vue"))
	assert.Assert(t, has("node_modules/pkg/src/Button.vue"))
	assert.Assert(t, has("Declared.d.vue.ts") && !has("Declared.vue"))
	assert.Assert(t, !has("Unused.vue"), "the extension of an import brings no root files")

	send(`,"importedExtensions":[".vue"]`, `,"openFilesWithContent":[{"fileName":"`+dir+`App.vue","content":"export {};\n","scriptKind":3}]`)
	assert.Assert(t, has("App.vue"))
	project = send(`,"importedExtensions":[".vue"]`, `,"openFilesWithContent":[{"fileName":"`+dir+`other.ts","content":"export {};\n","scriptKind":3},`+
		`{"fileName":"`+dir+`App.vue","content":"export const x = 1;\n","scriptKind":3}]`)
	assert.Assert(t, !has("App.vue"))
	assert.Equal(t, len(project.UnknownExtensionFiles), 0)
}
