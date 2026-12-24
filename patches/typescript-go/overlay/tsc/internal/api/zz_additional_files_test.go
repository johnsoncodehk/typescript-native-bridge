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

// Host-computed root files (additionalFiles: a LanguageService host's
// getScriptFileNames() beyond the tsconfig, e.g. svelte-check's svelte2tsx
// shim d.ts under node_modules) are roots of the configured project from the
// first snapshot request that opens it, whether or not that request opens files
// too. The roots were computed before the project had a program, so a new
// project got none and its files could not see the shim's globals
// (svelte-check: "Cannot find name 'svelteHTML'").
func TestAdditionalFilesAreRootsOfANewlyOpenedProject(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	const configFileName = "/home/projects/w/tsconfig.json"
	const srcFileName = "/home/projects/w/src/a.ts"
	const shimFileName = "/home/projects/w/node_modules/svelte-check/dist/src/shim.d.ts"
	files := map[string]any{
		configFileName: `{ "compilerOptions": { "noEmit": true, "types": [] }, "include": ["src/**/*.ts"] }`,
		srcFileName:    "export const n: number = shimGlobal;\n",
		shimFileName:   "declare const shimGlobal: number;\n",
	}
	for name, openFiles := range map[string]string{
		"with open files":    `"openFiles":["` + srcFileName + `","` + shimFileName + `"],`,
		"without open files": "",
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			projectSession, _ := projecttestutil.Setup(files)
			defer projectSession.Close()
			session := NewLSPSession(projectSession, nil)
			defer session.Close()

			// Reports whether the shim is in the program after the request.
			request := func(additionalFiles string) bool {
				payload := `{"changes":{"openProjects":["` + configFileName + `"],` +
					`"projectOptions":[{"file":"` + configFileName + `","compilerOptions":{"noEmit":true,"types":[],"configFilePath":"` + configFileName + `"}}],` +
					openFiles + `"additionalFiles":[` + additionalFiles + `]}}`
				parsed, err := unmarshalPayload(string(MethodGetCurrentLanguageServerSnapshot), json.Value(payload))
				assert.NilError(t, err)
				_, err = session.handleGetCurrentLanguageServerSnapshot(context.Background(), parsed.(*GetCurrentLanguageServerSnapshotParams))
				assert.NilError(t, err)
				project := projectSession.Snapshot().GetDefaultProject(lsconv.FileNameToDocumentURI(srcFileName))
				assert.Assert(t, project != nil)
				assert.Equal(t, string(project.ConfigFileName()), configFileName)
				return project.GetProgram().GetSourceFile(shimFileName) != nil
			}
			assert.Assert(t, request(`"`+srcFileName+`","`+shimFileName+`"`), "the configured program does not contain the shim")
			if openFiles == "" {
				assert.Assert(t, !request(`"`+srcFileName+`"`), "the shim is no root of the host any more, and still in the program")
			}
		})
	}
}
