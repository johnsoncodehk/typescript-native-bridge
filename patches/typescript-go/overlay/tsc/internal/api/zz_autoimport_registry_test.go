package api

import (
	"context"
	"testing"
	"testing/synctest"
	"time"

	"github.com/microsoft/TypeScript/tsc/internal/bundled"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/ls/autoimport"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsconv"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsutil"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/project"
	"github.com/microsoft/TypeScript/tsc/internal/testutil/projecttestutil"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"gotest.tools/v3/assert"
)

// Repro for volar #5847: an overlay content update via openFilesWithContent
// (the updateOpen-with-content flow) must invalidate the auto-import registry
// the same way a textDocument/didChange does. Before the fix, the registry
// kept the empty-era export set and completions never offered the new export.
func TestOverlayContentUpdateInvalidatesAutoImportRegistry(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	const configFileName = "/home/projects/p/tsconfig.json"
	const fixtureName = "/home/projects/p/fixture.ts"
	const mainName = "/home/projects/p/main.ts"
	files := map[string]any{
		configFileName: `{ "compilerOptions": { "strict": true, "module": "esnext", "moduleResolution": "bundler" }, "include": ["**/*"] }`,
		fixtureName:    ``,
		mainName:       `testFn;`,
	}
	projectSession, _ := projecttestutil.Setup(files)
	defer projectSession.Close()
	session := NewLSPSession(projectSession, nil)
	defer session.Close()
	ctx := context.Background()

	overlay := func(content string) *CreateSnapshotResponse {
		resp, err := session.handleGetCurrentLanguageServerSnapshot(ctx, &GetCurrentLanguageServerSnapshotParams{
			Changes: &LanguageServerSnapshotChanges{SnapshotRequestChangesParams{OpenProjects: []DocumentIdentifier{{FileName: configFileName}}}},
			OpenFilesWithContent: []OpenFileWithContent{{
				FileName:   string(fixtureName),
				Content:    content,
				ScriptKind: int(core.ScriptKindTS),
			}},
		})
		assert.NilError(t, err)
		return resp
	}

	prefs := lsutil.NewDefaultUserPreferences()
	prefs.IncludeCompletionsForModuleExports = core.TSTrue

	// Era 1: fixture.ts is empty — build the registry for mainFile's project.
	overlay("")
	mainURI := lsconv.FileNameToDocumentURI(mainName)
	_, err := projectSession.GetCurrentLanguageServiceWithAutoImports(ctx, mainURI)
	assert.NilError(t, err)
	snapshot := projectSession.Snapshot()
	defaultProject := snapshot.GetDefaultProject(mainURI)
	assert.Assert(t, defaultProject != nil)
	projectID := defaultProject.ID()
	assert.Assert(t, snapshot.AutoImportRegistry().IsPreparedForImportingFile(mainName, projectID, prefs))

	// Era 2: same file, new content via the overlay channel (updateOpen-with-content shape).
	overlay("export function testFn() { console.log('testFn'); }\n")
	_, err = projectSession.GetCurrentLanguageServiceWithAutoImports(ctx, mainURI)
	assert.NilError(t, err)
	snapshot = projectSession.Snapshot()
	registry := snapshot.AutoImportRegistry()
	assert.Assert(t, registry.IsPreparedForImportingFile(mainName, projectID, prefs),
		"registry must re-prepare after the overlay content update")
	mainSF := defaultProject.GetProgram().GetSourceFile(mainName)
	mainChecker, done := defaultProject.GetProgram().GetTypeChecker(ctx)
	defer done()
	view := autoimport.NewView(registry, mainSF, projectID, defaultProject.GetProgram(), mainChecker, prefs.ModuleSpecifierPreferences())
	found := false
	for _, e := range view.Search("testFn", autoimport.QueryKindExactMatch) {
		if e.Name() == "testFn" {
			found = true
		}
	}
	assert.Assert(t, found, "auto-import registry must offer testFn after the overlay content update")
}

// Sanity: the same flow through a didChange whole-document edit (the `change`
// command path) already works and must keep working. A bare didOpen does not
// prepare the registry, so era 1 prepares it explicitly via
// GetCurrentLanguageServiceWithAutoImports; the era-2 edit must then
// invalidate the prepared state (checked after a plain flush, before any
// re-prepare) and the re-prepared registry must offer the new export.
func TestDidChangeWholeDocumentInvalidatesAutoImportRegistry(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	const configFileName = "/home/projects/p/tsconfig.json"
	const fixtureName = "/home/projects/p/fixture.ts"
	const mainName = "/home/projects/p/main.ts"
	files := map[string]any{
		configFileName: `{ "compilerOptions": { "strict": true, "module": "esnext", "moduleResolution": "bundler" }, "include": ["**/*"] }`,
		fixtureName:    ``,
		mainName:       `testFn;`,
	}
	projectSession, _ := projecttestutil.Setup(files)
	defer projectSession.Close()
	ctx := context.Background()

	uri := lsconv.FileNameToDocumentURI(fixtureName)
	mainURI := lsconv.FileNameToDocumentURI(mainName)
	prefs := lsutil.NewDefaultUserPreferences()
	prefs.IncludeCompletionsForModuleExports = core.TSTrue

	projectSession.DidOpenFile(ctx, uri, 1, "", lsproto.LanguageKindTypeScript)
	// Era 1: prepare the registry against the empty fixture.
	_, err := projectSession.GetCurrentLanguageServiceWithAutoImports(ctx, mainURI)
	assert.NilError(t, err)
	snapshot := projectSession.Snapshot()
	defaultProject := snapshot.GetDefaultProject(mainURI)
	assert.Assert(t, defaultProject != nil)
	projectID := defaultProject.ID()
	assert.Assert(t, snapshot.AutoImportRegistry().IsPreparedForImportingFile(mainName, projectID, prefs))

	projectSession.DidChangeFile(ctx, uri, 2, []lsproto.TextDocumentContentChangePartialOrWholeDocument{
		{WholeDocument: &lsproto.TextDocumentContentChangeWholeDocument{Text: "export function testFn() { console.log('testFn'); }\n"}},
	})
	// Flush the pending edit without re-preparing; the registry must be stale.
	_, err = projectSession.GetLanguageService(ctx, mainURI)
	assert.NilError(t, err)
	assert.Assert(t, !projectSession.Snapshot().AutoImportRegistry().IsPreparedForImportingFile(mainName, projectID, prefs),
		"registry must be invalidated by the didChange")

	// Era 2: re-prepare; the new export must be offered.
	_, err = projectSession.GetCurrentLanguageServiceWithAutoImports(ctx, mainURI)
	assert.NilError(t, err)
	snapshot = projectSession.Snapshot()
	registry := snapshot.AutoImportRegistry()
	assert.Assert(t, registry.IsPreparedForImportingFile(mainName, projectID, prefs))
	defaultProject = snapshot.GetDefaultProject(mainURI)
	mainSF := defaultProject.GetProgram().GetSourceFile(mainName)
	mainChecker, done := defaultProject.GetProgram().GetTypeChecker(ctx)
	defer done()
	view := autoimport.NewView(registry, mainSF, projectID, defaultProject.GetProgram(), mainChecker, prefs.ModuleSpecifierPreferences())
	found := false
	for _, e := range view.Search("testFn", autoimport.QueryKindExactMatch) {
		if e.Name() == "testFn" {
			found = true
		}
	}
	assert.Assert(t, found, "auto-import registry must offer testFn after didChange")
}

// volar #5847 bug 2: fixture.ts changes ON DISK without any host event (the
// "host==disk" channel — CLI tool or out-of-session editor write; no overlay
// push, no editContent delta, no forwarded watch event). The next snapshot
// build must detect the stale cached read (mtime pre-filter + content hash)
// and fold it into Changed, or the auto-import registry built from the empty
// era stays stale forever and completions never offer the new export.
func TestDiskWriteWithoutHostEventInvalidatesAutoImportRegistry(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	const configFileName = "/home/projects/p/tsconfig.json"
	const fixtureName = "/home/projects/p/fixture.ts"
	const mainName = "/home/projects/p/main.ts"
	files := map[string]any{
		configFileName: `{ "compilerOptions": { "strict": true, "module": "esnext", "moduleResolution": "bundler" }, "include": ["**/*"] }`,
		fixtureName:    ``,
		mainName:       `testFn;`,
	}
	projectSession, _ := projecttestutil.Setup(files)
	defer projectSession.Close()
	ctx := context.Background()
	mainURI := lsconv.FileNameToDocumentURI(mainName)
	prefs := lsutil.NewDefaultUserPreferences()
	prefs.IncludeCompletionsForModuleExports = core.TSTrue

	// Era 1: prepare the registry against the empty fixture; testFn absent.
	_, err := projectSession.GetCurrentLanguageServiceWithAutoImports(ctx, mainURI)
	assert.NilError(t, err)
	snapshot := projectSession.Snapshot()
	defaultProject := snapshot.GetDefaultProject(mainURI)
	assert.Assert(t, defaultProject != nil)
	projectID := defaultProject.ID()
	assert.Assert(t, snapshot.AutoImportRegistry().IsPreparedForImportingFile(mainName, projectID, prefs))

	// Disk write with no host event of any kind.
	assert.NilError(t, projectSession.FS().WriteFile(fixtureName, "export function testFn() { console.log('testFn'); }\n"))

	// Era 2: the auto-imports request builds a fresh snapshot; the staleness
	// probe must fold the fixture into Changed so the registry re-prepares
	// with the new content.
	_, err = projectSession.GetCurrentLanguageServiceWithAutoImports(ctx, mainURI)
	assert.NilError(t, err)
	snapshot = projectSession.Snapshot()
	registry := snapshot.AutoImportRegistry()
	assert.Assert(t, registry.IsPreparedForImportingFile(mainName, projectID, prefs))
	defaultProject = snapshot.GetDefaultProject(mainURI)
	mainSF := defaultProject.GetProgram().GetSourceFile(mainName)
	mainChecker, done := defaultProject.GetProgram().GetTypeChecker(ctx)
	defer done()
	view := autoimport.NewView(registry, mainSF, projectID, defaultProject.GetProgram(), mainChecker, prefs.ModuleSpecifierPreferences())
	found := false
	for _, e := range view.Search("testFn", autoimport.QueryKindExactMatch) {
		if e.Name() == "testFn" {
			found = true
		}
	}
	assert.Assert(t, found, "auto-import registry must offer testFn after a host-less disk write")
}

// deletion: when TWO project files change in one update batch, the first mark
// deleted the bucket from the clean set, so the second file's dirty mark was
// eaten (map-order dependent — volar #5847's 50% flake). Both must land.
func TestBatchTwoFileChangesBothInvalidateRegistry(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	const configFileName = "/home/projects/p/tsconfig.json"
	const aName = "/home/projects/p/a.ts"
	const bName = "/home/projects/p/b.ts"
	const mainName = "/home/projects/p/main.ts"
	files := map[string]any{
		configFileName: `{ "compilerOptions": { "strict": true, "module": "esnext", "moduleResolution": "bundler" }, "include": ["**/*"] }`,
		aName:          ``,
		bName:          ``,
		mainName:       `exportA; exportB;`,
	}
	projectSession, _ := projecttestutil.Setup(files)
	defer projectSession.Close()
	session := NewLSPSession(projectSession, nil)
	defer session.Close()
	ctx := context.Background()
	mainURI := lsconv.FileNameToDocumentURI(mainName)
	prefs := lsutil.NewDefaultUserPreferences()
	prefs.IncludeCompletionsForModuleExports = core.TSTrue

	overlay := func(entries ...OpenFileWithContent) *CreateSnapshotResponse {
		resp, err := session.handleGetCurrentLanguageServerSnapshot(ctx, &GetCurrentLanguageServerSnapshotParams{
			Changes:              &LanguageServerSnapshotChanges{SnapshotRequestChangesParams{OpenProjects: []DocumentIdentifier{{FileName: configFileName}}}},
			OpenFilesWithContent: entries,
		})
		assert.NilError(t, err)
		return resp
	}
	entry := func(name tspath.RootedFilePath, content string) OpenFileWithContent {
		return OpenFileWithContent{FileName: string(name), Content: content, ScriptKind: int(core.ScriptKindTS)}
	}

	// Era 1: both files empty — build the registry.
	overlay(entry(aName, ""), entry(bName, ""))
	_, err := projectSession.GetCurrentLanguageServiceWithAutoImports(ctx, mainURI)
	assert.NilError(t, err)
	snapshot := projectSession.Snapshot()
	defaultProject := snapshot.GetDefaultProject(mainURI)
	assert.Assert(t, defaultProject != nil)
	projectID := defaultProject.ID()
	assert.Assert(t, snapshot.AutoImportRegistry().IsPreparedForImportingFile(mainName, projectID, prefs))

	// Era 2: BOTH files change in ONE update batch (the mark-eating shape).
	overlay(
		entry(aName, "export const exportA: number = 1;\n"),
		entry(bName, "export const exportB: number = 2;\n"),
	)
	_, err = projectSession.GetCurrentLanguageServiceWithAutoImports(ctx, mainURI)
	assert.NilError(t, err)
	snapshot = projectSession.Snapshot()
	registry := snapshot.AutoImportRegistry()
	assert.Assert(t, registry.IsPreparedForImportingFile(mainName, projectID, prefs))
	mainSF := defaultProject.GetProgram().GetSourceFile(mainName)
	mainChecker, done := defaultProject.GetProgram().GetTypeChecker(ctx)
	defer done()
	view := autoimport.NewView(registry, mainSF, projectID, defaultProject.GetProgram(), mainChecker, prefs.ModuleSpecifierPreferences())
	names := map[string]bool{}
	for _, e := range view.Search("export", autoimport.QueryKindWordPrefix) {
		names[e.Name()] = true
	}
	assert.Assert(t, names["exportA"], "exportA must be offered after a same-batch content change")
	assert.Assert(t, names["exportB"], "exportB must be offered after a same-batch content change (its mark was eaten before the fix)")
}

// Ledger(tsgo-autoimport-after-pause): the registry is prepared once, when the
// user stops typing, and with the preferences that the editor asks with. Prepared
// after every edit it was thrown away by the next; prepared with others it was
// thrown away by the completion, or never used.
func TestAutoImportRegistryIsPreparedAfterAPause(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	const configFileName = "/home/projects/p/tsconfig.json"
	const mainName = "/home/projects/p/main.ts"
	synctest.Test(t, func(t *testing.T) {
		projectSession, _ := projecttestutil.SetupWithOptions(map[string]any{
			configFileName:                 `{ "compilerOptions": { "strict": true, "module": "esnext", "moduleResolution": "bundler" }, "include": ["**/*"] }`,
			"/home/projects/p/exporter.ts": `export function testFn() {}`,
			mainName:                       ``,
		}, &project.SessionOptions{
			CurrentDirectory:   tspath.RootedDirectoryPathFromNormalized("/"),
			DefaultLibraryPath: bundled.LibPath(),
			PositionEncoding:   lsproto.PositionEncodingKindUTF8,
			DebounceDelay:      500 * time.Millisecond,
		})
		defer projectSession.Close()
		session := NewLSPSession(projectSession, nil)
		defer session.Close()
		ctx := context.Background()
		mainURI := lsconv.FileNameToDocumentURI(mainName)
		prepared := func(prefs lsutil.UserPreferences) bool {
			synctest.Wait()
			snapshot := projectSession.Snapshot()
			return snapshot.AutoImportRegistry().IsPreparedForImportingFile(mainName, snapshot.GetDefaultProject(mainURI).ID(), prefs)
		}
		edit := func(content string, prefs *lsutil.UserPreferences) {
			_, err := session.handleGetCurrentLanguageServerSnapshot(ctx, &GetCurrentLanguageServerSnapshotParams{
				Changes:              &LanguageServerSnapshotChanges{SnapshotRequestChangesParams{OpenProjects: []DocumentIdentifier{{FileName: configFileName}}}},
				OpenFilesWithContent: []OpenFileWithContent{{FileName: mainName, Content: content, ScriptKind: int(core.ScriptKindTS)}},
				UserPreferences:      prefs,
			})
			assert.NilError(t, err)
			time.Sleep(300 * time.Millisecond)
		}
		on := lsutil.NewDefaultUserPreferences()
		off := on
		off.IncludeCompletionsForModuleExports = core.TSFalse
		excluding := on
		excluding.AutoImportFileExcludePatterns = []string{"**/hidden/**"}

		edit("", &off)
		edit("t", &off)
		time.Sleep(time.Second)
		assert.Assert(t, !prepared(on), "prepared for an editor that does not ask for auto-imports")
		for _, content := range []string{"te", "tes", "test"} {
			edit(content, &excluding)
			assert.Assert(t, !prepared(excluding), "prepared between two edits")
		}
		time.Sleep(300 * time.Millisecond)
		assert.Assert(t, prepared(excluding), "not prepared after the pause, or with other preferences")
		edit("testF", nil)
		time.Sleep(300 * time.Millisecond)
		assert.Assert(t, prepared(excluding), "the preferences of before are gone after an edit that names none")

		excluding.AutoImportFileExcludePatterns = []string{"**/other/**"}
		edit("testFn", &excluding)
		snapshot := projectSession.Snapshot()
		request := projectSession.CloneSnapshotWithAutoImportsForProject(ctx, snapshot, mainURI, snapshot.GetDefaultProject(mainURI).ID(), &excluding, nil, nil)
		defer request.Deref()
		time.Sleep(time.Second)
		assert.Assert(t, !prepared(excluding), "prepared a second time while a request prepares it")
	})
}

// The same for the snapshots that a client makes, one after the other: no session
// adopts them.
func TestClientSnapshotPreparesAutoImportsAfterAPause(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	const mainName, options = "/p/main.ts", `"compilerOptions":{"strict":true,"module":99,"moduleResolution":100}`
	synctest.Test(t, func(t *testing.T) {
		projectSession, utils := projecttestutil.SetupWithOptions(map[string]any{
			"/p/exporter.ts": `export function testFn() {}`,
			mainName:         ``,
		}, &project.SessionOptions{
			CurrentDirectory:   tspath.RootedDirectoryPathFromNormalized("/"),
			DefaultLibraryPath: bundled.LibPath(),
			PositionEncoding:   lsproto.PositionEncodingKindUTF8,
			DebounceDelay:      500 * time.Millisecond,
		})
		defer projectSession.Close()
		session := NewLSPSession(projectSession, nil)
		defer session.Close()
		client := &programInputClient{t: t, session: session, fs: utils.FS()}
		response, err := client.create(`{"createPrograms":[{"rootFiles":["/p/main.ts","/p/exporter.ts"],` + options + `}]}`)
		assert.NilError(t, err)
		preferences := func(name string) lsutil.UserPreferences {
			prefs := lsutil.NewDefaultUserPreferences()
			prefs.AutoImportFileExcludePatterns = []string{name}
			return prefs
		}
		prepared := func(prefs lsutil.UserPreferences) bool {
			synctest.Wait()
			snapshot, _ := session.retainPrepared(client.data(response))
			defer snapshot.Deref()
			return snapshot.AutoImportRegistry().IsPreparedForImportingFile(mainName, client.project(response).ID(), prefs)
		}
		edit := func(content string, warm string) {
			next, err := client.update(response, `{"fileSystem":{"kind":"layer","files":{"/p/main.ts":"`+content+`"}}`+warm+`}`)
			assert.NilError(t, err)
			client.release(response, false)
			response = next
			time.Sleep(300 * time.Millisecond)
		}
		const warm = `,"warmAutoImports":{"file":"/p/main.ts","userPreferences":{"autoImportFileExcludePatterns":["one"]}}`
		edit("t", `,"warmAutoImports":{"file":"/p/main.ts","userPreferences":{"includeCompletionsForModuleExports":false}}`)
		time.Sleep(time.Second)
		assert.Assert(t, !prepared(lsutil.NewDefaultUserPreferences()), "prepared for an editor that does not ask for auto-imports")
		for _, content := range []string{"te", "tes", "test"} {
			edit(content, warm)
			assert.Assert(t, !prepared(preferences("one")), "prepared between two edits")
		}
		time.Sleep(300 * time.Millisecond)
		assert.Assert(t, prepared(preferences("one")), "not prepared after the pause, or with other preferences")

		// An edit without a pause after it, and the release.
		edit("testF", warm)
		client.release(response, false)
		time.Sleep(time.Second)
		synctest.Wait()
	})
}
