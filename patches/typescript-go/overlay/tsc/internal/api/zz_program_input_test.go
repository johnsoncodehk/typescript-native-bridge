package api

import (
	"strings"
	"testing"
	"unsafe"

	"github.com/microsoft/TypeScript/tsc/internal/bundled"
	"github.com/microsoft/TypeScript/tsc/internal/compiler"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/json"
	"github.com/microsoft/TypeScript/tsc/internal/locale"
	"github.com/microsoft/TypeScript/tsc/internal/project"
	"github.com/microsoft/TypeScript/tsc/internal/testutil/projecttestutil"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs"
	"gotest.tools/v3/assert"
)

// What a program of createSnapshot takes from its host beside root files,
// options and texts: the extensions the host serves, the kind of a text, the
// config file the options came from; and what a snapshot of such programs keeps
// for its requests. The requests go through their JSON, as a client sends them.

type programInputClient struct {
	t       *testing.T
	session *Session
	// fs is the disk.
	fs vfs.FS
}

func newProgramInputClient(t *testing.T, files map[string]any) *programInputClient {
	t.Helper()
	return newProgramInputClientWithOptions(t, files, nil)
}

func newProgramInputClientWithOptions(t *testing.T, files map[string]any, options *project.SessionOptions) *programInputClient {
	t.Helper()
	return newProgramInputClientOf(t, files, options, func(fs vfs.FS) vfs.FS { return fs })
}

// newProgramInputClientOf wraps the disk.
func newProgramInputClientOf(t *testing.T, files map[string]any, options *project.SessionOptions, wrap func(vfs.FS) vfs.FS) *programInputClient {
	t.Helper()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	init, _ := projecttestutil.GetSessionInitOptions(files, options, &projecttestutil.TypingsInstallerOptions{})
	init.FS = wrap(init.FS)
	session := NewStandaloneSession(init, nil)
	t.Cleanup(session.Close)
	return &programInputClient{t: t, session: session, fs: init.FS}
}

func (c *programInputClient) create(changes string) (*CreateSnapshotResponse, error) {
	c.t.Helper()
	params, err := unmarshalPayload(string(MethodCreateSnapshot), json.Value(changes))
	assert.NilError(c.t, err)
	return c.session.handleCreateSnapshot(c.t.Context(), params.(*CreateSnapshotParams))
}

// update applies changes and brings the program up to date, as a client that
// asks it next.
func (c *programInputClient) update(base *CreateSnapshotResponse, changes string) (*CreateSnapshotResponse, error) {
	c.t.Helper()
	snapshot, err := json.Marshal(base.Snapshot)
	assert.NilError(c.t, err)
	params, err := unmarshalPayload(string(MethodUpdateSnapshot), json.Value(`{"snapshot":`+string(snapshot)+`,"changes":{"ensurePrograms":true,`+strings.TrimPrefix(changes, "{")+`}`))
	assert.NilError(c.t, err)
	return c.session.handleUpdateSnapshot(c.t.Context(), params.(*UpdateSnapshotParams))
}

func (c *programInputClient) data(response *CreateSnapshotResponse) *snapshotData {
	c.t.Helper()
	sd, err := c.session.getSnapshotData(response.Snapshot)
	assert.NilError(c.t, err)
	return sd
}

func (c *programInputClient) project(response *CreateSnapshotResponse) *project.Project {
	c.t.Helper()
	projects := c.data(response).snapshot.ProjectCollection.SyntheticProjects()
	assert.Equal(c.t, len(projects), 1)
	return projects[0]
}

func (c *programInputClient) program(response *CreateSnapshotResponse) *compiler.Program {
	c.t.Helper()
	return c.project(response).GetProgram()
}

// completions asks for the completions at the end of text, the first time it is in the file.
func (c *programInputClient) completions(response *CreateSnapshotResponse, fileName tspath.RootedFilePath, text string) *CompletionInfoResponse {
	c.t.Helper()
	sourceFile := c.program(response).GetSourceFile(fileName)
	position := strings.Index(sourceFile.Text(), text)
	assert.Assert(c.t, position >= 0, text)
	completions, err := c.session.handleGetCompletionsAtPosition(c.t.Context(), &GetCompletionsAtPositionParams{Snapshot: response.Snapshot, Project: c.project(response).Handle(), File: DocumentIdentifier{FileName: string(fileName)}, Position: uint32(position + len(text))})
	assert.NilError(c.t, err)
	return completions
}

func (c *programInputClient) semanticErrors(response *CreateSnapshotResponse) []string {
	c.t.Helper()
	diagnostics, err := c.session.handleGetSemanticDiagnostics(c.t.Context(), &GetDiagnosticsParams{Snapshot: response.Snapshot, Project: c.project(response).Handle()})
	assert.NilError(c.t, err)
	texts := []string{}
	for _, d := range diagnostics {
		texts = append(texts, d.Text)
	}
	return texts
}

// Before, a program without a config file had no such extensions: the import of
// a `.vue` file failed to resolve and a `.vue` root file was not in the program.
// Ledger(tsgo-extra-file-extensions).
func TestCreatedProgramTakesExtraFileExtensions(t *testing.T) {
	t.Parallel()
	const extensions = `"extraFileExtensions":[{"extension":"vue","isMixedContent":true,"scriptKind":4}]`
	const program = `"createPrograms":[{"rootFiles":["/p/index.ts","/p/root.vue"],"compilerOptions":{"noLib":true,"allowArbitraryExtensions":true,"jsx":1}`
	const known = `,"options":{"importedExtensions":[".vue"],"rootExtensions":[".vue"]}}]`
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts":     `import { imported } from "./imported.vue"; export const text: string = imported;`,
		"/p/root.vue":     `export const root = 1;`,
		"/p/imported.vue": `export const imported: number = 1;`,
	})
	kindOf := func(response *CreateSnapshotResponse, fileName tspath.RootedFilePath) core.ScriptKind {
		if file := client.program(response).GetSourceFile(fileName); file != nil {
			return file.ScriptKind
		}
		return core.ScriptKindUnknown
	}
	response, err := client.create(`{` + extensions + `,` + program + known + `}`)
	assert.NilError(t, err)
	assert.Equal(t, kindOf(response, "/p/root.vue"), core.ScriptKindTSX)
	assert.Equal(t, kindOf(response, "/p/imported.vue"), core.ScriptKindTSX)
	assert.DeepEqual(t, client.semanticErrors(response), []string{"Type 'number' is not assignable to type 'string'."})

	// An update that does not name them keeps them.
	kept, err := client.update(response, `{"fileNotifications":{"changed":["/p/index.ts"]}}`)
	assert.NilError(t, err)
	assert.Equal(t, kindOf(kept, "/p/imported.vue"), core.ScriptKindTSX)

	// A registration that arrives later applies to the program already there.
	without, err := client.create(`{` + program + known + `}`)
	assert.NilError(t, err)
	assert.Equal(t, kindOf(without, "/p/imported.vue"), core.ScriptKindTS)
	later, err := client.update(without, `{`+extensions+`}`)
	assert.NilError(t, err)
	assert.Equal(t, kindOf(later, "/p/root.vue"), core.ScriptKindTSX)
	assert.Equal(t, kindOf(later, "/p/imported.vue"), core.ScriptKindTSX)

	// The registration alone lets in neither a root file nor an import, as for stock.
	registered, err := client.create(`{` + extensions + `,` + program + `}]}`)
	assert.NilError(t, err)
	assert.Equal(t, kindOf(registered, "/p/root.vue"), core.ScriptKindUnknown)
	assert.Equal(t, kindOf(registered, "/p/imported.vue"), core.ScriptKindUnknown)
}

// The config of a referenced project is read with the host's extensions too.
// Ledger(tsgo-extra-file-extensions).
func TestExtraFileExtensionsApplyToProjectReferences(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/app/index.ts":      `import { value } from "../lib/a.vue"; export const text: string = value;`,
		"/lib/tsconfig.json": `{"compilerOptions":{"composite":true,"noLib":true,"rootDir":".","outDir":"dist"},"include":["**/*"]}`,
		"/lib/a.vue":         `export const value: number = 1;`,
	})
	const program = `"createPrograms":[{"rootFiles":["/app/index.ts"],"compilerOptions":{"noLib":true,"allowArbitraryExtensions":true},"options":{"projectReferences":[{"path":"/lib/tsconfig.json"}]}}]`
	without, err := client.create(`{` + program + `}`)
	assert.NilError(t, err)
	fileNames := func(response *CreateSnapshotResponse) []tspath.RootedFilePath {
		references := client.program(response).GetResolvedProjectReferences()
		assert.Equal(t, len(references), 1)
		return references[0].FileNames()
	}
	assert.Equal(t, len(fileNames(without)), 0)
	with, err := client.update(without, `{"extraFileExtensions":[{"extension":".vue","isMixedContent":true,"scriptKind":7}]}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, fileNames(with), []tspath.RootedFilePath{"/lib/a.vue"})
}

// What a host's own module resolution and its solution builder decide: the
// extension of a file that is only imported, the types that were installed for
// a JavaScript package, the options of a referenced project.
// Ledger(tsgo-extra-file-extensions).
func TestCreatedProgramTakesWhatItsHostResolves(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts": `import { a } from "./a.vue"; import { b } from "installed"; export const text: string = a; export const installed: string = b;`,
		"/p/a.vue":    `export const a: number = 1;`,
		"/cache/node_modules/@types/installed/index.d.ts": `export declare const b: string;`,
		"/lib/tsconfig.json":                              `{"compilerOptions":{"composite":true,"noLib":true}}`,
		"/lib/index.ts":                                   `export {};`,
	})
	const program = `"rootFiles":["/p/index.ts"],"compilerOptions":{"noLib":true,"module":99,"moduleResolution":100,"allowArbitraryExtensions":true},"options":{"projectReferences":[{"path":"/lib/tsconfig.json"}]`
	const host = `,"importedExtensions":[".vue"],"typingsLocation":"/cache","referencedProjects":[{"file":"/lib/tsconfig.json","compilerOptions":{"composite":true,"noLib":true,"noEmit":true}}]`
	check := func(response *CreateSnapshotResponse, hasHost bool) {
		t.Helper()
		made := client.program(response)
		assert.Equal(t, made.GetSourceFile("/p/a.vue") != nil, hasHost)
		assert.Equal(t, made.GetSourceFile("/cache/node_modules/@types/installed/index.d.ts") != nil, hasHost)
		assert.Equal(t, made.GetResolvedProjectReferences()[0].CompilerOptions().NoEmit.IsTrue(), hasHost)
	}
	reconfigure := func(response *CreateSnapshotResponse, options string) *CreateSnapshotResponse {
		t.Helper()
		updated, err := client.update(response, `{"reconfigurePrograms":[{"id":"`+string(client.project(response).ID())+`",`+program+options+`}}]}`)
		assert.NilError(t, err)
		return updated
	}

	without, err := client.create(`{"createPrograms":[{` + program + `}}]}`)
	assert.NilError(t, err)
	check(without, false)

	with, err := client.create(`{"createPrograms":[{` + program + host + `}}]}`)
	assert.NilError(t, err)
	check(with, true)
	assert.DeepEqual(t, client.semanticErrors(with), []string{"Type 'number' is not assignable to type 'string'."})

	// A new text of the imported file counts as one of a TypeScript file does.
	edited, err := client.update(with, `{"fileSystem":{"kind":"layer","files":{"/p/a.vue":"export const a: string = '';"}},"fileNotifications":{"changed":["/p/a.vue"]}}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, client.semanticErrors(edited), []string{})

	// A host that changes its mind is a new program; one that does not keeps it.
	check(reconfigure(with, ``), false)
	check(reconfigure(without, host), true)
	assert.Assert(t, client.program(reconfigure(with, host)) == client.program(with))
}

// Before, the kind of a file came from its name only.
func TestRequestFileTakesTheScriptKindOfItsHost(t *testing.T) {
	t.Parallel()
	const options = `"compilerOptions":{"noLib":true,"allowArbitraryExtensions":true,"jsx":1}`
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts": `import { a } from "./a.vue"; export const n = a;`,
		"/p/a.vue":    `<template></template>`,
	})
	kindOf := func(response *CreateSnapshotResponse) core.ScriptKind {
		return client.program(response).GetSourceFile("/p/a.vue").ScriptKind
	}
	layer := func(files string, scriptKinds string) string {
		return `{"fileSystem":{"kind":"layer","files":{` + files + `},"scriptKinds":{` + scriptKinds + `}},"fileNotifications":{"changed":["/p/a.vue"]}}`
	}
	const text = `"/p/a.vue":"declare const x: any; export const a = <T,>(value: T) => value;"`

	disk, err := client.create(`{"extraFileExtensions":[{"extension":".vue","isMixedContent":true,"scriptKind":7}],"createPrograms":[{"rootFiles":["/p/index.ts"],` + options + `,"options":{"importedExtensions":[".vue"]}}]}`)
	assert.NilError(t, err)
	assert.Equal(t, kindOf(disk), core.ScriptKindTS)

	tsx, err := client.update(disk, layer(text, `"/p/a.vue":4`))
	assert.NilError(t, err)
	assert.Equal(t, kindOf(tsx), core.ScriptKindTSX)
	assert.Equal(t, len(client.program(tsx).GetSourceFile("/p/a.vue").Diagnostics()), 0)

	// The kind stays with the text through updates that do not name the file.
	other, err := client.update(tsx, `{"fileSystem":{"kind":"layer","files":{"/p/index.ts":"import { a } from \"./a.vue\"; export const m = a;"}},"fileNotifications":{"changed":["/p/index.ts"]}}`)
	assert.NilError(t, err)
	assert.Equal(t, kindOf(other), core.ScriptKindTSX)
	assert.Assert(t, client.program(other).GetSourceFile("/p/a.vue") == client.program(tsx).GetSourceFile("/p/a.vue"))

	// The same text as another kind is another source file.
	ts, err := client.update(other, layer(text, `"/p/a.vue":3`))
	assert.NilError(t, err)
	assert.Equal(t, kindOf(ts), core.ScriptKindTS)

	// A text without a kind takes the one of its extension again.
	back, err := client.update(tsx, layer(text, ``))
	assert.NilError(t, err)
	assert.Equal(t, kindOf(back), core.ScriptKindTS)

	// A name of a standard extension does not outweigh the host either.
	javaScript, err := client.update(disk, `{"fileSystem":{"kind":"layer","files":{"/p/index.ts":"export const n = 1;"},"scriptKinds":{"/p/index.ts":1}},"fileNotifications":{"changed":["/p/index.ts"]}}`)
	assert.NilError(t, err)
	assert.Equal(t, client.program(javaScript).GetSourceFile("/p/index.ts").ScriptKind, core.ScriptKindJS)

	_, err = client.update(disk, layer(``, `"/p/a.vue":4`))
	assert.ErrorContains(t, err, "no text")
	_, err = client.update(disk, layer(text, `"/p/a.vue":7`))
	assert.ErrorContains(t, err, "unsupported script kind")
}

// Before, a completion in a program of an independent snapshot looked for the
// file's own config, loaded that project beside the client's, and threw the
// registry away with the answer: the next completion built everything again.
// Ledger(tsgo-autoimport-requested-project).
func TestIndependentSnapshotKeepsAutoImports(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		// Not the client's: its program is the one below.
		"/p/tsconfig.json":                 `{"compilerOptions":{"module":"esnext","moduleResolution":"bundler"}}`,
		"/p/package.json":                  `{"dependencies":{"pkg":"1.0.0"}}`,
		"/p/index.ts":                      `someV`,
		"/p/export.ts":                     `export const someValue = 1;`,
		"/p/node_modules/pkg/package.json": `{"name":"pkg","version":"1.0.0","types":"index.d.ts"}`,
		"/p/node_modules/pkg/index.d.ts":   `export declare const someValuePackage: number;`,
	})
	response, err := client.create(`{"userPreferences":{"includeCompletionsForModuleExports":true},"createPrograms":[{"rootFiles":["/p/index.ts","/p/export.ts"],"compilerOptions":{"module":99,"moduleResolution":100}}]}`)
	assert.NilError(t, err)

	complete := func(response *CreateSnapshotResponse) {
		t.Helper()
		names := map[string]bool{}
		for _, entry := range client.completions(response, "/p/index.ts", "someV").Entries {
			names[entry.Name] = true
		}
		assert.Assert(t, names["someValue"], "no auto-import from the program")
		assert.Assert(t, names["someValuePackage"], "no auto-import from node_modules")
	}
	isPrepared := func(snapshot *project.Snapshot, response *CreateSnapshotResponse) bool {
		proj := snapshot.ProjectCollection.GetProject(client.project(response).ID())
		return snapshot.AutoImportRegistry().IsPreparedForImportingFile("/p/index.ts", proj.ID(), snapshot.UserPreferences())
	}
	prepared := func(response *CreateSnapshotResponse) *project.Snapshot {
		return client.data(response).autoImports.prepared
	}

	complete(response)
	first := prepared(response)
	assert.Assert(t, first != nil)
	assert.Equal(t, len(first.ProjectCollection.ConfiguredProjects()), 0, "the completion loaded a project the client did not ask for")
	assert.Assert(t, first.ProjectCollection.SyntheticProjects()[0].GetProgram() == client.program(response), "the completion built the program again")

	// The next one in the same snapshot finds the registry ready.
	complete(response)
	assert.Assert(t, prepared(response) == first)

	// So does the first one after an edit that adds no export.
	edited, err := client.update(response, `{"fileSystem":{"kind":"layer","files":{"/p/index.ts":"someV "}},"fileNotifications":{"changed":["/p/index.ts"]}}`)
	assert.NilError(t, err)
	assert.Assert(t, isPrepared(client.data(edited).snapshot, edited), "the edit dropped the auto-imports")
	complete(edited)
	assert.Assert(t, prepared(edited) == nil)

	// Closing the file ends it.
	closed, err := client.update(edited, `{"closeFiles":["/p/index.ts"]}`)
	assert.NilError(t, err)
	assert.Assert(t, !isPrepared(client.data(closed).snapshot, closed))
	assert.Equal(t, len(client.data(closed).autoImports.importingFiles), 0)
	complete(closed)

	// The snapshot that was released gives its registry back.
	sd := client.data(response)
	assert.NilError(t, client.session.releaseSnapshot(response.Snapshot))
	assert.Assert(t, sd.autoImports.prepared == nil)
}

// Before, only the language server's own snapshot started the semantic pass.
func TestCreatedProgramsPrefetchDiagnostics(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts": `export const text: string = 1;`,
		"/q/index.ts": `export const text: string = 1;`,
	})
	checked := func(response *CreateSnapshotResponse) int {
		sd := client.data(response)
		client.session.snapshotsMu.Lock()
		defer client.session.snapshotsMu.Unlock()
		return len(sd.prefetchCancels)
	}
	const programs = `"createPrograms":[{"rootFiles":["/p/index.ts"],"compilerOptions":{"noLib":true}},{"rootFiles":["/q/index.ts"],"compilerOptions":{"noLib":true}}]`
	without, err := client.create(`{` + programs + `}`)
	assert.NilError(t, err)
	assert.Equal(t, checked(without), 0)

	response, err := client.create(`{"prefetchDiagnostics":true,` + programs + `}`)
	assert.NilError(t, err)
	assert.Equal(t, checked(response), 2)

	// Only the program the edit rebuilt.
	edited, err := client.update(response, `{"prefetchDiagnostics":true,"fileSystem":{"kind":"layer","files":{"/p/index.ts":"export const text: string = 2;"}},"fileNotifications":{"changed":["/p/index.ts"]}}`)
	assert.NilError(t, err)
	assert.Equal(t, checked(edited), 1)
}

// Before, an error about an option of a program without a config file had no
// place, and the reason of a root file did not name the config.
func TestCreatedProgramReportsOptionErrorsInItsConfigFile(t *testing.T) {
	t.Parallel()
	const config = `{
	// comment
	"extends": "./base.json",
	"compilerOptions": {
		"noLib": true,
		"declarationMap": true
	},
	"include": ["src"]
}`
	client := newProgramInputClient(t, map[string]any{
		// The client's text wins over the file.
		"/p/tsconfig.json": `{}`,
		"/p/base.json":     `{"compilerOptions":{"strict":true}}`,
		"/p/src/index.ts":  `export const n = 1;`,
		"/p/src/other.ts":  `export const m = 1;`,
	})
	quoted, err := json.Marshal(config)
	assert.NilError(t, err)
	programWith := func(options string) string {
		return `{"createPrograms":[{"rootFiles":["/p/src/index.ts"],"compilerOptions":{"noLib":true,"declarationMap":true},"options":{` + options + `}}]}`
	}
	optionErrors := func(response *CreateSnapshotResponse) []*DiagnosticResponse {
		diagnostics, err := client.session.handleGetProgramDiagnostics(t.Context(), &GetProjectDiagnosticsParams{Snapshot: response.Snapshot, Project: client.project(response).Handle()})
		assert.NilError(t, err)
		assert.Equal(t, len(diagnostics), 1)
		return diagnostics
	}

	without, err := client.create(programWith(``))
	assert.NilError(t, err)
	assert.Equal(t, string(optionErrors(without)[0].FileName), "")

	response, err := client.create(programWith(`"configFile":{"fileName":"/p/tsconfig.json","text":` + string(quoted) + `}`))
	assert.NilError(t, err)
	diagnostic := optionErrors(response)[0]
	assert.Equal(t, string(diagnostic.FileName), "/p/tsconfig.json")
	assert.Equal(t, diagnostic.Pos, strings.Index(config, `"declarationMap"`))

	// It decides neither the options nor the root files.
	program := client.program(response)
	assert.Assert(t, program.GetSourceFile("/p/src/other.ts") == nil)
	assert.Equal(t, program.Options().Strict, core.TSUnknown)
	assert.Equal(t, len(client.data(response).snapshot.ProjectCollection.ConfiguredProjects()), 0)

	// The reason of the root file is found in the config's specs.
	var reasons strings.Builder
	program.ExplainFiles(t.Context(), &reasons, locale.Default, "/p")
	assert.Assert(t, strings.Contains(reasons.String(), "Matched by include pattern 'src' in 'tsconfig.json'"), reasons.String())

	// Another text of the same config moves the error.
	moved, err := client.update(response, `{"reconfigurePrograms":[{"id":"`+string((*response.Operation.CreatedPrograms)[0])+`","rootFiles":["/p/src/index.ts"],"compilerOptions":{"noLib":true,"declarationMap":true},"options":{"configFile":{"fileName":"/p/tsconfig.json","text":"{\"compilerOptions\":{\"declarationMap\":true}}"}}}]}`)
	assert.NilError(t, err)
	assert.Equal(t, optionErrors(moved)[0].Pos, strings.Index(`{"compilerOptions":{"declarationMap":true}}`, `"declarationMap"`))
}

// Before, every program held its own copy of the text of each library and
// dependency: 40 projects over the same 3 MB of declarations kept 120 MB.
func TestIndependentSnapshotsShareTheTextOfAFile(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/shared.d.ts": `export declare const shared: number;`,
		"/p/a.ts":        `import { shared } from "./shared"; export const a = shared;`,
		"/p/b.ts":        `import { shared } from "./shared"; export const b = shared;`,
	})
	texts := make([]*byte, 0, 2)
	for _, root := range []string{"/p/a.ts", "/p/b.ts"} {
		response, err := client.create(`{"createPrograms":[{"rootFiles":["` + root + `"],"compilerOptions":{"noLib":true}}]}`)
		assert.NilError(t, err)
		text, ok := client.data(response).snapshot.ReadFile("/p/shared.d.ts")
		assert.Assert(t, ok)
		texts = append(texts, unsafe.StringData(text))
	}
	assert.Equal(t, texts[0], texts[1])
}
