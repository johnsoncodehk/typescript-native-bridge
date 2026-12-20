package api

import (
	"context"
	"testing"

	"github.com/microsoft/TypeScript/tsc/internal/bundled"
	"github.com/microsoft/TypeScript/tsc/internal/json"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsconv"
	"github.com/microsoft/TypeScript/tsc/internal/testutil/projecttestutil"
	"gotest.tools/v3/assert"
)

// A host-fed file that exists on disk (Volar's virtual TS for a .vue file the
// tsconfig lists through the host's extension registration) is an overlay no
// didOpen placed: the snapshot request that feeds it must place it in its
// configured project and serve the fed text, not fail with "no project found
// for opened file" (TypeScript 7.1 skips placement for every open file).
func TestHostFedContentOfDiskFileIsPlaced(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	const configFileName = "/home/projects/w/p/tsconfig.json"
	const vueFileName = "/home/projects/w/p/main.vue"
	files := map[string]any{
		"/home/projects/w/tsconfig.base.json": `{ "compilerOptions": { "allowJs": true, "noEmit": true }, "include": [] }`,
		configFileName:                        `{ "extends": "../tsconfig.base.json", "include": ["**/*"] }`,
		vueFileName:                           "<template>\n\t<div></div>\n</template>\n",
	}
	projectSession, _ := projecttestutil.Setup(files)
	defer projectSession.Close()
	session := NewLSPSession(projectSession, nil)
	defer session.Close()

	// The request tsserver's bridge sends for the opened .vue file.
	const fed = "export {};\nconst x = 1;\n"
	payload := `{"changes":{"openProjects":["` + configFileName + `"],` +
		`"projectOptions":[{"file":"` + configFileName + `","compilerOptions":{"allowJs":true,"noEmit":true,"allowNonTsExtensions":true,"allowArbitraryExtensions":true}}],` +
		`"openFiles":["` + vueFileName + `"],"additionalFiles":["` + vueFileName + `"]},` +
		`"openFilesWithContent":[{"fileName":"` + vueFileName + `","content":"export {};\nconst x = 1;\n","scriptKind":3}],` +
		`"extraFileExtensions":[{"extension":".vue","scriptKind":7}]}`
	parsed, err := unmarshalPayload(string(MethodGetCurrentLanguageServerSnapshot), json.Value(payload))
	assert.NilError(t, err)
	_, err = session.handleGetCurrentLanguageServerSnapshot(context.Background(), parsed.(*GetCurrentLanguageServerSnapshotParams))
	assert.NilError(t, err)

	project := projectSession.Snapshot().GetDefaultProject(lsconv.FileNameToDocumentURI(vueFileName))
	assert.Assert(t, project != nil, "the .vue file has no default project")
	assert.Equal(t, string(project.ConfigFileName()), configFileName)
	sf := project.GetProgram().GetSourceFile(vueFileName)
	assert.Assert(t, sf != nil, "the configured program does not contain the .vue file")
	assert.Equal(t, sf.Text(), fed)
}
