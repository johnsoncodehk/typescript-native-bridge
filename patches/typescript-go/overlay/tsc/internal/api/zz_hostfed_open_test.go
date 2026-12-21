package api

import (
	"context"
	"testing"

	"github.com/microsoft/TypeScript/tsc/internal/bundled"
	"github.com/microsoft/TypeScript/tsc/internal/json"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsconv"
	"github.com/microsoft/TypeScript/tsc/internal/project"
	"github.com/microsoft/TypeScript/tsc/internal/testutil/projecttestutil"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs/vfstest"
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

// A host-fed file under no tsconfig (Volar's win32 drive-letter overlay) goes
// to the inferred project like a didOpen'ed file; that it is "supported in an
// inferred project" does not mean it is in one.
func TestHostFedContentWithoutConfigIsInferred(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	const configFileName = "/home/projects/w/tsconfig.json"
	const fileName = "D:/tnb-win-drive/component.ts"
	files := map[string]any{
		configFileName: `{ "compilerOptions": { "noEmit": true }, "include": ["**/*"] }`,
	}
	// A case-sensitive host (Linux), where the drive letter's spelling is kept.
	init, _ := projecttestutil.GetSessionInitOptions(files, nil, nil)
	init.FS = bundled.WrapFS(vfstest.FromMap(files, tspath.CaseSensitive))
	projectSession := project.NewSession(init)
	defer projectSession.Close()
	session := NewLSPSession(projectSession, nil)
	defer session.Close()

	const fed = "export const Foo = 1;\n"
	payload := `{"changes":{"openProjects":["` + configFileName + `"]},` +
		`"openFilesWithContent":[{"fileName":"` + fileName + `","content":"export const Foo = 1;\n","scriptKind":3}]}`
	parsed, err := unmarshalPayload(string(MethodGetCurrentLanguageServerSnapshot), json.Value(payload))
	assert.NilError(t, err)
	_, err = session.handleGetCurrentLanguageServerSnapshot(context.Background(), parsed.(*GetCurrentLanguageServerSnapshotParams))
	assert.NilError(t, err)

	uri := lsconv.FileNameToDocumentURI(fileName)
	project := projectSession.Snapshot().GetDefaultProject(uri)
	assert.Assert(t, project != nil, "the host-fed file has no default project")
	// Filed under the URI's spelling of the name (drive letter in lower case).
	sf := project.GetProgram().GetSourceFile(uri.FileName())
	assert.Assert(t, sf != nil, "the default program does not contain the host-fed file")
	assert.Equal(t, sf.Text(), fed)
}
