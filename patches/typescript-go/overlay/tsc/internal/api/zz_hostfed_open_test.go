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
		`"projectOptions":[{"file":"` + configFileName + `","compilerOptions":{"allowJs":true,"noEmit":true,"allowNonTsExtensions":true,"allowArbitraryExtensions":true},"extraFileExtensions":[{"extension":".vue","scriptKind":7}]}],` +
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

// `vue-tsc -p tsconfig.app.json`: the search for the project of a file starts at
// the nearest tsconfig.json, which leaves the file out here or does not exist.
// The project that the request opens has the file, and no other one is loaded.
func TestHostFedContentOfProjectWithAnotherConfigName(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	const configFileName = "/home/projects/w/tsconfig.app.json"
	const vueFileName = "/home/projects/w/src/main.vue"
	const extraFileName = "/home/projects/extra/other.vue"
	for name, nearest := range map[string]string{
		"left out by the nearest tsconfig.json": `{ "compilerOptions": { "noEmit": true }, "include": ["vite.config.ts"] }`,
		"in the nearest tsconfig.json too":      `{ "compilerOptions": { "noEmit": true }, "include": ["**/*"] }`,
		"no tsconfig.json":                      "",
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			files := map[string]any{
				configFileName:                    `{ "compilerOptions": { "noEmit": true }, "include": ["src"] }`,
				"/home/projects/w/vite.config.ts": "export {};\n",
				vueFileName:                       "<template></template>\n",
				extraFileName:                     "<template></template>\n",
			}
			if nearest != "" {
				files["/home/projects/w/tsconfig.json"] = nearest
			}
			projectSession, _ := projecttestutil.Setup(files)
			defer projectSession.Close()
			session := NewLSPSession(projectSession, nil)
			defer session.Close()

			payload := `{"changes":{"openProjects":["` + configFileName + `"],` +
				`"projectOptions":[{"file":"` + configFileName + `","compilerOptions":{"noEmit":true},` +
				`"extraFileExtensions":[{"extension":".vue","scriptKind":7}],"rootExtensions":[".vue"]}],` +
				`"openFiles":["` + vueFileName + `","` + extraFileName + `"],"additionalFiles":["` + extraFileName + `"]},` +
				`"openFilesWithContent":[{"fileName":"` + vueFileName + `","content":"export {};\n","scriptKind":3},` +
				`{"fileName":"` + extraFileName + `","content":"export {};\n","scriptKind":3}],` +
				`"extraFileExtensions":[{"extension":".vue","scriptKind":7}]}`
			parsed, err := unmarshalPayload(string(MethodGetCurrentLanguageServerSnapshot), json.Value(payload))
			assert.NilError(t, err)
			_, err = session.handleGetCurrentLanguageServerSnapshot(context.Background(), parsed.(*GetCurrentLanguageServerSnapshotParams))
			assert.NilError(t, err)

			projects := projectSession.Snapshot().ProjectCollection.ConfiguredProjects()
			assert.Equal(t, len(projects), 1)
			assert.Equal(t, string(projects[0].ConfigFileName()), configFileName)
			for _, fileName := range []tspath.RootedFilePath{vueFileName, extraFileName} {
				assert.Assert(t, projects[0].GetProgram().GetSourceFile(fileName) != nil, "the program does not contain %s", fileName)
			}
		})
	}
}

// `vue-tsc -b`: one request closes a project of the solution and opens the next,
// which has the same .vue file. The file is placed in the project that is opened,
// so the closed one is gone, with its program and its checkers.
func TestHostFedContentOfFileInClosedProject(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	const vueFileName = "/home/projects/w/src/main.vue"
	configFileNames := []string{"/home/projects/w/tsconfig.web.json", "/home/projects/w/tsconfig.play.json", "/home/projects/w/tsconfig.vitest.json"}
	files := map[string]any{
		"/home/projects/w/tsconfig.json": `{ "files": [], "references": [{ "path": "./tsconfig.web.json" }, { "path": "./tsconfig.play.json" }, { "path": "./tsconfig.vitest.json" }] }`,
		vueFileName:                      "<template></template>\n",
	}
	for _, configFileName := range configFileNames {
		files[configFileName] = `{ "compilerOptions": { "composite": true }, "include": ["src"] }`
	}
	projectSession, _ := projecttestutil.Setup(files)
	defer projectSession.Close()
	session := NewLSPSession(projectSession, nil)
	defer session.Close()

	closing := ""
	for _, configFileName := range configFileNames {
		payload := `{"changes":{"openProjects":["` + configFileName + `"],` + closing +
			`"projectOptions":[{"file":"` + configFileName + `","compilerOptions":{"composite":true},` +
			`"extraFileExtensions":[{"extension":".vue","scriptKind":7}],"rootExtensions":[".vue"]}]},` +
			`"openFilesWithContent":[{"fileName":"` + vueFileName + `","content":"export {};\n","scriptKind":3}],` +
			`"extraFileExtensions":[{"extension":".vue","scriptKind":7}]}`
		parsed, err := unmarshalPayload(string(MethodGetCurrentLanguageServerSnapshot), json.Value(payload))
		assert.NilError(t, err)
		_, err = session.handleGetCurrentLanguageServerSnapshot(context.Background(), parsed.(*GetCurrentLanguageServerSnapshotParams))
		assert.NilError(t, err)

		projects := projectSession.Snapshot().ProjectCollection.ConfiguredProjects()
		assert.Equal(t, len(projects), 1, "the projects after opening %s", configFileName)
		assert.Equal(t, string(projects[0].ConfigFileName()), configFileName)
		assert.Assert(t, projects[0].GetProgram().GetSourceFile(vueFileName) != nil, "the program of %s does not contain the .vue file", configFileName)
		closing = `"closeProjects":["` + configFileName + `"],"closeFiles":["` + vueFileName + `"],`
	}
}

// Nobody watches the files of a project that the client closed. It goes away although a
// host-fed file of it stays open for another project, and when it is opened again it has
// the packages that are on disk then.
func TestClosedProjectIsReadAgain(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	const (
		a           = "/home/projects/a/tsconfig.json"
		b           = "/home/projects/b/tsconfig.json"
		both        = "/home/projects/both.ts"
		packageFile = "/home/projects/a/node_modules/pkg/index.d.ts"
	)
	projectSession, utils := projecttestutil.Setup(map[string]any{
		a:                          `{ "files": ["main.ts"] }`,
		"/home/projects/a/main.ts": "import '../both';\nimport 'pkg';\n",
		packageFile:                "export declare const v: number;\n",
		"/home/projects/a/node_modules/pkg/package.json": `{ "name": "pkg", "version": "1.0.0", "types": "index.d.ts" }`,
		b:                          `{ "files": ["main.ts"] }`,
		"/home/projects/b/main.ts": "import '../both';\n",
		both:                       "export {};\n",
	})
	defer projectSession.Close()
	session := NewLSPSession(projectSession, nil)
	defer session.Close()
	request := func(payload string) {
		t.Helper()
		parsed, err := unmarshalPayload(string(MethodGetCurrentLanguageServerSnapshot), json.Value(payload))
		assert.NilError(t, err)
		_, err = session.handleGetCurrentLanguageServerSnapshot(context.Background(), parsed.(*GetCurrentLanguageServerSnapshotParams))
		assert.NilError(t, err)
	}
	projectOf := func(configFileName string) *project.Project {
		return projectSession.Snapshot().ProjectCollection.ConfiguredProject(tspath.PathKeyFromCanonical(configFileName))
	}

	request(`{"changes":{"openProjects":["` + a + `"]},"openFilesWithContent":[{"fileName":"` + both + `","content":"export const fed = 1;\n","scriptKind":3}]}`)
	request(`{"changes":{"openProjects":["` + b + `"]}}`)
	request(`{"changes":{"closeProjects":["` + a + `"]}}`)
	assert.Assert(t, projectOf(a) == nil, "a file of another project keeps the closed project")
	assert.Equal(t, projectOf(b).GetProgram().GetSourceFile(both).Text(), "export const fed = 1;\n")

	const installed = "export declare const v: string;\n"
	assert.NilError(t, utils.FS().WriteFile(packageFile, installed))
	request(`{"changes":{"openProjects":["` + a + `"]}}`)
	assert.Equal(t, projectOf(a).GetProgram().GetSourceFile(packageFile).Text(), installed)
}

// A client that has watched nothing opens a project: what it shares with another one
// is compared with the disk, and the other one is told.
func TestOpenedProjectComparesWithDisk(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	const (
		a       = "/home/projects/a/tsconfig.json"
		b       = "/home/projects/b/tsconfig.json"
		changed = "/home/projects/node_modules/changed/index.d.ts"
		deleted = "/home/projects/node_modules/deleted/index.d.ts"
	)
	const main = "import 'changed';\nimport 'deleted';\n"
	projectSession, utils := projecttestutil.Setup(map[string]any{
		a:                          `{ "files": ["main.ts"] }`,
		"/home/projects/a/main.ts": main,
		b:                          `{ "files": ["main.ts"] }`,
		"/home/projects/b/main.ts": main,
		changed:                    "export declare const v: number;\n",
		deleted:                    "export declare const v: number;\n",
	})
	defer projectSession.Close()
	session := NewLSPSession(projectSession, nil)
	defer session.Close()
	open := func(configFileName string, compareDisk string) *project.Project {
		t.Helper()
		parsed, err := unmarshalPayload(string(MethodGetCurrentLanguageServerSnapshot), json.Value(`{"changes":{"openProjects":["`+configFileName+`"]},"compareDisk":`+compareDisk+`}`))
		assert.NilError(t, err)
		_, err = session.handleGetCurrentLanguageServerSnapshot(context.Background(), parsed.(*GetCurrentLanguageServerSnapshotParams))
		assert.NilError(t, err)
		return projectSession.Snapshot().ProjectCollection.ConfiguredProject(tspath.PathKeyFromCanonical(configFileName))
	}

	assert.Assert(t, open(b, "false").GetProgram().GetSourceFile(deleted) != nil)
	const installed = "export declare const v: string;\n"
	assert.NilError(t, utils.FS().WriteFile(changed, installed))
	assert.NilError(t, utils.FS().Remove(deleted))
	for _, configFileName := range []string{a, b} {
		program := open(configFileName, "true").GetProgram()
		assert.Equal(t, program.GetSourceFile(changed).Text(), installed, configFileName)
		assert.Assert(t, program.GetSourceFile(deleted) == nil, configFileName)
	}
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
