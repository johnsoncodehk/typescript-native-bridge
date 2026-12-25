package api

import (
	"testing"

	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"gotest.tools/v3/assert"
)

// An import of a .vue file that is no root file: only the client's resolution can tell that it is one, so the
// project says which files it found and did not take, one for each extension. Once the client gives the
// extension, the program has the files, and a text of one that nothing imports any more is no error.
func TestUnknownExtensionFiles(t *testing.T) {
	t.Parallel()
	const dir = "/w/"
	client := newProgramInputClient(t, map[string]any{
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
	program := func(options string) string {
		return `"rootFiles":["` + dir + `main.ts","` + dir + `other.ts"],"compilerOptions":{"noEmit":true,"module":99,"moduleResolution":100,"allowArbitraryExtensions":true},"options":{` + options + `}`
	}
	has := func(response *CreateSnapshotResponse, name tspath.RootedFilePath) bool {
		return client.program(response).GetSourceFile(dir+name) != nil
	}
	unknown := func(response *CreateSnapshotResponse) []tspath.RootedFilePath {
		assert.Equal(t, len(response.Projects), 1)
		return response.Projects[0].UnknownExtensionFiles
	}

	response, err := client.create(`{"createPrograms":[{` + program(``) + `}]}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, unknown(response), []tspath.RootedFilePath{dir + "node_modules/pkg/src/Button.vue", dir + "style.css"})
	assert.Assert(t, !has(response, "App.vue"))
	assert.Assert(t, has(response, "Declared.d.vue.ts"))

	response, err = client.update(response, `{"reconfigurePrograms":[{"id":"`+string(client.project(response).ID())+`",`+program(`"importedExtensions":[".vue"]`)+`}]}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, unknown(response), []tspath.RootedFilePath{dir + "style.css"})
	assert.Assert(t, has(response, "App.vue"))
	assert.Assert(t, has(response, "node_modules/pkg/src/Button.vue"))
	assert.Assert(t, has(response, "Declared.d.vue.ts") && !has(response, "Declared.vue"))
	assert.Assert(t, !has(response, "Unused.vue"), "the extension of an import brings no root files")

	const layer, changed = `{"fileSystem":{"kind":"layer","files":{"` + dir + `App.vue":"export {};\n"`, `"fileNotifications":{"changed":["` + dir + `App.vue","` + dir + `other.ts"]}}`
	response, err = client.update(response, layer+`}},`+changed)
	assert.NilError(t, err)
	assert.Assert(t, has(response, "App.vue"))
	response, err = client.update(response, layer+`,"`+dir+`other.ts":"export {};\n"}},`+changed)
	assert.NilError(t, err)
	assert.Assert(t, !has(response, "App.vue"))
	assert.Equal(t, len(unknown(response)), 0)
}
