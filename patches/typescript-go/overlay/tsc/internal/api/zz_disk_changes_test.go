package api

import (
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/microsoft/TypeScript/tsc/internal/json"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs"
	"gotest.tools/v3/assert"
)

// A client that makes one program after another, or that heard of a change which
// may be none, does not know what the disk has now. Before, it compared stamps of
// its own of every file, read the text again where they differed, and looked the
// names up again; what it missed stayed wrong for good.

func (c *programInputClient) statesOf(response *CreateSnapshotResponse, files ...tspath.RootedFilePath) *SourceFileStates {
	c.t.Helper()
	states, err := c.session.handleGetSourceFileStates(c.t.Context(), &GetSourceFileStatesParams{Snapshot: response.Snapshot, Project: c.project(response).Handle(), Files: files})
	assert.NilError(c.t, err)
	return states
}

func TestCompareDiskFindsWhatNobodyToldOf(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts":                      `import { v } from "dep"; import { near } from "./near.js"; export const text: string = v; export const n: number = near;`,
		"/p/near.d.ts":                     `export declare const near: number;`,
		"/p/node_modules/dep/package.json": `{"name":"dep","version":"1.0.0","types":"index.d.ts"}`,
		"/p/node_modules/dep/index.d.ts":   `export declare const v: number;`,
	})
	const wrong, near = "Type 'number' is not assignable to type 'string'.", "Type 'string' is not assignable to type 'number'."
	first, err := client.create(`{"createPrograms":[{"rootFiles":["/p/index.ts"],` + lookupOptions + `}}]}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, client.semanticErrors(first), []string{wrong})

	// Nothing has changed: it is the same snapshot, and each answer is released once.
	same, err := client.update(first, `{"compareDisk":true}`)
	assert.NilError(t, err)
	assert.Equal(t, same.Snapshot, first.Snapshot)
	client.release(same, false)
	assert.DeepEqual(t, client.semanticErrors(first), []string{wrong})

	// A file of a package, with the time and the size that it had.
	info := client.fs.Stat("/p/node_modules/dep/index.d.ts")
	client.write(map[string]string{"/p/node_modules/dep/index.d.ts": `export declare const v: string;`})
	assert.NilError(t, client.fs.Chtimes("/p/node_modules/dep/index.d.ts", time.Time{}, info.ModTime()))
	repaired, err := client.update(first, `{"compareDisk":true}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, client.semanticErrors(repaired), []string{})

	// A file that the import prefers to the one that it found.
	client.write(map[string]string{"/p/near.ts": `export const near = "";`})
	preferred, err := client.update(repaired, `{"compareDisk":true}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, client.semanticErrors(preferred), []string{near})

	// One that is gone.
	assert.NilError(t, client.fs.Remove("/p/near.ts"))
	gone, err := client.update(preferred, `{"compareDisk":true}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, client.semanticErrors(gone), []string{})
}

// A language service hears of its host's files only: what else a program was made of
// is looked at for the next one. A changed file that the client has not told of stays
// as it was, as the client holds its text.
func TestCompareLookupsSeesAllButTheProgramsOwnFiles(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/package.json": `{"name":"p"}`,
		"/p/index.ts":     `import { v } from "./sub/other.js"; export const text: string = v;`,
		"/p/sub/other.ts": `export const v = "";`,
	})
	response, err := client.create(`{"createPrograms":[{"rootFiles":["/p/index.ts"],"compilerOptions":{"noLib":true,"module":199}}]}`)
	assert.NilError(t, err)
	formats := func(response *CreateSnapshotResponse) []int32 {
		return client.statesOf(response, "/p/index.ts", "/p/sub/other.ts").Formats
	}
	assert.DeepEqual(t, formats(response), []int32{1, 1})
	client.write(map[string]string{"/p/sub/other.ts": `export const v = 1;`})
	same, err := client.update(response, `{"compareLookups":true}`)
	assert.NilError(t, err)
	assert.Equal(t, same.Snapshot, response.Snapshot)

	client.write(map[string]string{"/p/package.json": `{"name":"p","type":"module"}`})
	module, err := client.update(response, `{"compareLookups":true}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, formats(module), []int32{99, 99})
	client.write(map[string]string{"/p/sub/package.json": `{}`})
	nested, err := client.update(module, `{"compareLookups":true}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, formats(nested), []int32{99, 1})

	assert.DeepEqual(t, client.semanticErrors(nested), []string{})
	client.write(map[string]string{"/p/sub/other.js": `export const v = 2;`, "/p/sub/other.d.ts": `export declare const v: boolean;`})
	unmoved, err := client.update(nested, `{"compareLookups":true}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, client.semanticErrors(unmoved), []string{})
}

// TypeScript 6 goes on with the structure of the program before while only texts change:
// it looks again for the imports of the files that were edited, not for those of the others.
func TestAnEditLooksAgainForTheImportsOfTheFile(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/a.ts":                          `import "late";`,
		"/p/b.ts":                          `import "other";`,
		"/p/node_modules/other/index.d.ts": `export {};`,
	})
	response, err := client.create(`{"createPrograms":[{"rootFiles":["/p/a.ts","/p/b.ts"],"compilerOptions":{"noLib":true,"module":199}}]}`)
	assert.NilError(t, err)
	edit := func(file string, text string) *CreateSnapshotResponse {
		t.Helper()
		updated, err := client.update(response, `{"compareLookups":true,"fileSystem":{"kind":"layer","files":{"`+file+`":"`+text+`"}},"fileNotifications":{"changed":["`+file+`"]}}`)
		assert.NilError(t, err)
		return updated
	}
	hasLate := func(response *CreateSnapshotResponse) bool {
		return client.program(response).GetSourceFile("/p/node_modules/late/index.d.ts") != nil
	}
	client.write(map[string]string{"/p/node_modules/late/index.d.ts": `export {};`})
	assert.Assert(t, !hasLate(edit("/p/b.ts", `import 'other'; export {};`)))
	assert.Assert(t, hasLate(edit("/p/a.ts", `import 'late'; export {};`)))
	assert.Assert(t, hasLate(edit("/p/b.ts", `import 'other'; import './a';`)))
	// The client knows of another reason for TypeScript 6 to look again.
	all, err := client.update(response, `{"compareLookups":true,"compareAllLookups":true}`)
	assert.NilError(t, err)
	assert.Assert(t, hasLate(all))
}

// Nobody tells of a file while no program has it. Before, a program that got one
// back took the text of the first time, and the options of a reference likewise.
// Ledger(tsgo-forget-dropped-files).
func TestWhatAProgramGetsBackIsReadAgain(t *testing.T) {
	t.Parallel()
	const config = `{"compilerOptions":{"composite":true,"noLib":true,"strict":false}}`
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts":        `import { near } from "./near"; export const text: string = near;`,
		"/p/near.ts":         `export const near = 1;`,
		"/lib/tsconfig.json": `{"extends":"./base.json"}`,
		"/lib/base.json":     config,
		"/lib/index.ts":      `export {};`,
	})
	const program, reference = `"rootFiles":["/p/index.ts"],"compilerOptions":{"noLib":true}`, `,"options":{"projectReferences":[{"path":"/lib/tsconfig.json"}]}`
	reconfigure := func(response *CreateSnapshotResponse, index string, options string) *CreateSnapshotResponse {
		t.Helper()
		updated, err := client.update(response, `{"reconfigurePrograms":[{"id":"`+string(client.project(response).ID())+`",`+program+options+`}],"fileSystem":{"kind":"layer","files":{"/p/index.ts":"`+index+`"}},"fileNotifications":{"changed":["/p/index.ts"]}}`)
		assert.NilError(t, err)
		return updated
	}
	isStrict := func(response *CreateSnapshotResponse) bool {
		return client.program(response).GetResolvedProjectReferences()[0].CompilerOptions().Strict.IsTrue()
	}
	first, err := client.create(`{"createPrograms":[{` + program + reference + `}]}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, client.semanticErrors(first), []string{"Type 'number' is not assignable to type 'string'."})
	assert.Assert(t, !isStrict(first))

	without := reconfigure(first, `export {};`, ``)
	assert.Equal(t, len(client.program(without).GetSourceFiles()), 1)
	strict := strings.Replace(config, "false", "true", 1)
	client.write(map[string]string{"/p/near.ts": `export const near = '';`, "/lib/base.json": strict})
	again := reconfigure(without, `import { near } from './near'; export const text: string = near;`, reference)
	assert.DeepEqual(t, client.semanticErrors(again), []string{})
	assert.Assert(t, isStrict(again))

	// While a program references it, the disk is compared with what was read of the config.
	client.write(map[string]string{"/lib/base.json": config})
	compared, err := client.update(again, `{"compareDisk":true}`)
	assert.NilError(t, err)
	assert.Assert(t, !isStrict(compared))
}

func TestCompareFilesOnlyCountsWhatDiffers(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts":                      `import { v } from "dep"; import { later } from "./later"; export const text: string = v;`,
		"/p/node_modules/dep/package.json": `{"name":"dep","version":"1.0.0","types":"index.d.ts"}`,
		"/p/node_modules/dep/index.d.ts":   `export declare const v: number;`,
	})
	const missing, wrong = "Cannot find module './later' or its corresponding type declarations.", "Type 'number' is not assignable to type 'string'."
	first, err := client.create(`{"createPrograms":[{"rootFiles":["/p/index.ts"],` + lookupOptions + `}}]}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, client.semanticErrors(first), []string{missing, wrong})

	// A signal for a file that is as before.
	same, err := client.update(first, `{"compareFiles":["/p/index.ts","/p/node_modules/dep/index.d.ts"]}`)
	assert.NilError(t, err)
	assert.Equal(t, same.Snapshot, first.Snapshot)
	client.release(same, false)

	// One that has changed, one that a lookup missed.
	client.write(map[string]string{"/p/node_modules/dep/index.d.ts": `export declare const v: string;`, "/p/later.ts": `export const later = 1;`})
	repaired, err := client.update(first, `{"compareFiles":["/p/node_modules/dep/index.d.ts","/p/later.ts"]}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, client.semanticErrors(repaired), []string{})

	// Files that no lookup was for, and one below a directory that was missing.
	client.write(map[string]string{"/p/other.ts": `export {};`})
	unrelated, err := client.update(repaired, `{"compareFiles":["/p/other.ts","/p/gone.ts"]}`)
	assert.NilError(t, err)
	assert.Equal(t, unrelated.Snapshot, repaired.Snapshot)
	client.release(unrelated, false)

	// The disk is not asked about a text of the client.
	held, err := client.update(repaired, `{"fileSystem":{"kind":"layer","files":{"/p/later.ts":"export const other = 1;"}}}`)
	assert.NilError(t, err)
	still, err := client.update(held, `{"compareFiles":["/p/later.ts"],"compareDisk":true}`)
	assert.NilError(t, err)
	assert.Equal(t, still.Snapshot, held.Snapshot)
}

// A package that is installed is a directory which a lookup missed, not a file.
func TestCompareFilesFindsWhatIsBelowAMissingDirectory(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts": `import { v } from "dep"; export const text: string = v;`,
	})
	first, err := client.create(`{"createPrograms":[{"rootFiles":["/p/index.ts"],` + lookupOptions + `}}]}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, client.semanticErrors(first), []string{"Cannot find module 'dep' or its corresponding type declarations."})
	client.write(map[string]string{
		"/p/node_modules/dep/package.json": `{"name":"dep","version":"1.0.0","types":"index.d.ts"}`,
		"/p/node_modules/dep/index.d.ts":   `export declare const v: string;`,
	})
	installed, err := client.update(first, `{"compareFiles":["/p/node_modules/dep/index.d.ts"]}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, client.semanticErrors(installed), []string{})
}

// The client keeps what it knows of the files that the answer does not name.
// Before, a file whose module format alone had changed was not named.
func TestAnUpdateNamesTheFilesOfAnotherModuleFormat(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts":     `import { a } from "./a.js"; export const text = a;`,
		"/p/a.ts":         `export const a = 1;`,
		"/p/b.mts":        `export const b = 1;`,
		"/p/package.json": `{"type":"module"}`,
	})
	first, err := client.create(`{"createPrograms":[{"rootFiles":["/p/index.ts","/p/b.mts"],"compilerOptions":{"noLib":true,"module":199}}]}`)
	assert.NilError(t, err)
	client.write(map[string]string{"/p/package.json": `{"type":"commonjs"}`})
	changed, err := client.update(first, `{"compareFiles":["/p/package.json"]}`)
	assert.NilError(t, err)
	files := changed.Changes.ChangedProjects[client.project(changed).ID()].ChangedFiles
	slices.Sort(files)
	assert.DeepEqual(t, files, []tspath.PathKey{"/p/a.ts", "/p/index.ts"})
	assert.DeepEqual(t, client.statesOf(changed, "/p/a.ts", "/p/b.mts").Formats, []int32{1, 99})
}

// Before, the update did not say that the program is another one, and the client went
// on with what it knew of the imports.
func TestAnUpdateNamesAProgramWithAnotherResolution(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts":                    `import "x";`,
		"/p/node_modules/x/a.d.ts":       `export {};`,
		"/p/node_modules/x/b.d.ts":       `export {};`,
		"/p/node_modules/x/package.json": `{"name":"x","types":"a.d.ts"}`,
	})
	first, err := client.create(`{"createPrograms":[{"rootFiles":["/p/index.ts","/p/node_modules/x/a.d.ts","/p/node_modules/x/b.d.ts"],"compilerOptions":{"noLib":true,"module":99,"moduleResolution":100}}]}`)
	assert.NilError(t, err)
	client.write(map[string]string{"/p/node_modules/x/package.json": `{"name":"x","types":"b.d.ts"}`})
	changed, err := client.update(first, `{"compareFiles":["/p/node_modules/x/package.json"]}`)
	assert.NilError(t, err)
	report := changed.Changes.ChangedProjects[client.project(changed).ID()]
	assert.Assert(t, report != nil)
	assert.Equal(t, len(report.ChangedFiles)+len(report.AddedFiles)+len(report.DeletedFiles), 0)
	assert.Assert(t, !report.KeepsStructure)
}

// The client keeps the list of the files of a program, the ones that are missing and the other copies of packages'
// files when it is told that the next program has the same. Before, it asked for them after every edit.
func TestAnUpdateTellsThatTheStructureIsTheSame(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts":                        `import "x"; import "./sub/other.js"; import "./gone.js";`,
		"/p/sub/other.ts":                    `import "x";`,
		"/p/node_modules/x/index.d.ts":       `export {};`,
		"/p/node_modules/x/package.json":     `{"name":"x","version":"1.0.0"}`,
		"/p/sub/node_modules/x/index.d.ts":   `export {};`,
		"/p/sub/node_modules/x/package.json": `{"name":"x","version":"1.0.0"}`,
	})
	response, err := client.create(`{"createPrograms":[{"rootFiles":["/p/index.ts","/p/missing.ts"],"compilerOptions":{"noLib":true,"module":99,"moduleResolution":100}}]}`)
	assert.NilError(t, err)
	for _, step := range []struct {
		text string
		same bool
	}{
		{`import "x"; import "./sub/other.js"; import "./gone.js"; export const a = 1;`, true},
		{`import "./sub/other.js"; import "x"; import "./gone.js"; export const a = 1;`, false},
		{`import "./sub/other.js"; import "x"; import "./gone.js"; export const a = 2;`, true},
		{`import "./sub/other.js";`, false},
	} {
		next, err := client.update(response, `{"fileSystem":{"kind":"layer","files":{"/p/index.ts":`+strconv.Quote(step.text)+`}}}`)
		assert.NilError(t, err)
		report := next.Changes.ChangedProjects[client.project(next).ID()]
		assert.Equal(t, report.KeepsStructure, step.same, step.text)
		if before, after := client.program(response), client.program(next); step.same {
			assert.Assert(t, before.HasSameFileNames(after))
			assert.DeepEqual(t, before.MissingFilePaths(), after.MissingFilePaths())
			assert.DeepEqual(t, before.DuplicatePackageFiles(), after.DuplicatePackageFiles())
		}
		response = next
	}
}

// Before, the client had the hashes of all files of a program only, and asked for
// the module format of each file on its own.
func TestAFileOfAnyExtensionThatWasReadCanChange(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts": `/// <reference path="./a.vue" />`,
		"/p/a.vue":    `<template/>`,
	})
	first, err := client.create(`{"createPrograms":[{"rootFiles":["/p/index.ts"],"compilerOptions":{"noLib":true,"allowNonTsExtensions":true}}]}`)
	assert.NilError(t, err)
	changed, err := client.update(first, `{"fileSystem":{"kind":"layer","files":{"/p/a.vue":"declare const a: number;"}}}`)
	assert.NilError(t, err)
	report := changed.Changes.ChangedProjects[client.project(changed).ID()]
	assert.Assert(t, report != nil)
	assert.DeepEqual(t, report.ChangedFiles, []tspath.PathKey{"/p/a.vue"})
}

func TestSourceFileStates(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts":     `import { a } from "./a.cjs"; export const text = a;`,
		"/p/a.cts":        `export const a = 1;`,
		"/p/b.ts":         `export const a = 1;`,
		"/p/package.json": `{"type":"module"}`,
	})
	const program = `{"createPrograms":[{"rootFiles":["/p/index.ts","/p/b.ts"],"compilerOptions":{"noLib":true,"module":199}}]}`
	response, err := client.create(program)
	assert.NilError(t, err)
	states := client.statesOf(response, "/p/index.ts", "/p/a.cts", "/p/b.ts", "/p/none.ts")
	assert.DeepEqual(t, states.Formats, []int32{99, 1, 99, 0})
	assert.Equal(t, states.Versions[1], states.Versions[2])
	assert.Assert(t, states.Versions[0] != states.Versions[1])
	assert.Equal(t, states.Versions[3], "")

	all := client.statesOf(response)
	names, err := client.session.handleGetSourceFileNames(t.Context(), &GetSourceFileNamesParams{Snapshot: response.Snapshot, Project: client.project(response).Handle()})
	assert.NilError(t, err)
	assert.Equal(t, len(all.Versions), len(names))
	payload, err := json.Marshal(all)
	assert.NilError(t, err)
	assert.Assert(t, len(payload) > 0)
}

// countingFS counts how often a file was asked for.
type countingFS struct {
	vfs.FS
	mu    sync.Mutex
	asked map[tspath.RootedFilePath]int
}

func (fs *countingFS) FileExists(fileName tspath.RootedFilePath) bool {
	fs.mu.Lock()
	fs.asked[fileName]++
	fs.mu.Unlock()
	return fs.FS.FileExists(fileName)
}

// A program with one more root file is made anew, and asks the disk for every name.
// Before, all names were asked for two times more: before that program was made, and
// after it. A client that adds one root file after the other (ts-loader) waited twice as long.
func TestAProgramMadeAnewAsksTheDiskOnce(t *testing.T) {
	t.Parallel()
	disk := &countingFS{asked: map[tspath.RootedFilePath]int{}}
	client := newProgramInputClientOf(t, map[string]any{
		"/p/a.ts": `import { missing } from "./missing"; missing;`,
		"/p/b.ts": `export {};`,
		"/p/c.ts": `export {};`,
	}, nil, func(fs vfs.FS) vfs.FS {
		disk.FS = fs
		return disk
	})
	response, err := client.create(`{"createPrograms":[{"rootFiles":["/p/a.ts"],` + lookupOptions + `}}]}`)
	assert.NilError(t, err)
	for _, roots := range []string{`"/p/a.ts","/p/b.ts"`, `"/p/a.ts","/p/b.ts","/p/c.ts"`} {
		clear(disk.asked)
		response, err = client.update(response, `{"compareLookups":true,"fileNotifications":{"created":["/p/b.ts","/p/c.ts"]},"reconfigurePrograms":[{"id":"`+string(client.project(response).ID())+`","rootFiles":[`+roots+`],`+lookupOptions+`}}]}`)
		assert.NilError(t, err)
		assert.Equal(t, disk.asked["/p/missing.ts"], 1)
		assert.Equal(t, disk.asked["/p/missing.d.ts"], 1)
	}

	// What is there now is found, without a word from the client.
	client.write(map[string]string{"/p/missing.ts": `export const missing = 1;`})
	response, err = client.update(response, `{"compareLookups":true,"reconfigurePrograms":[{"id":"`+string(client.project(response).ID())+`","rootFiles":["/p/a.ts"],`+lookupOptions+`}}]}`)
	assert.NilError(t, err)
	assert.DeepEqual(t, client.semanticErrors(response), []string{})
}

// The configs of project references go over from one program to the next. Before, one
// that had been missing stayed so. The client tells which files one includes now: without
// that, an import of a new file leads to its source, and not to the output.
func TestTheConfigsOfReferencesAreAsTheDiskHasThem(t *testing.T) {
	t.Parallel()
	client := newProgramInputClient(t, map[string]any{
		"/p/index.ts":     `import { v } from "../lib/src/v"; export const text: string = v;`,
		"/lib/src/v.ts":   `export const v = 1;`,
		"/lib/out/v.d.ts": `export declare const v: string;`,
	})
	const program = `"rootFiles":["/p/index.ts"],"options":{"projectReferences":[{"path":"/lib/tsconfig.json"}]},` + lookupOptions + `,"disableSourceOfProjectReferenceRedirect":true}}]}`
	response, err := client.create(`{"createPrograms":[{` + program)
	assert.NilError(t, err)
	has := func(file tspath.RootedFilePath) bool { return client.program(response).GetSourceFile(file) != nil }
	assert.Assert(t, has("/lib/src/v.ts"))
	write := func(files map[string]string, index string, included ...string) {
		t.Helper()
		client.write(files)
		created, _ := json.Marshal(append([]string{}, included...))
		response, err = client.update(response, `{"compareLookups":true,"fileSystem":{"kind":"layer","files":{"/p/index.ts":`+strconv.Quote(index)+`}},"fileNotifications":{"changed":["/p/index.ts"],"created":`+string(created)+`}}`)
		assert.NilError(t, err)
	}
	const index = `import { v } from "../lib/src/v"; export const text: string = v;`
	write(map[string]string{"/lib/tsconfig.json": `{"extends":"./base.json","compilerOptions":{"composite":true,"noLib":true,"rootDir":"./src"},"include":["src"]}`}, index+`export const other = 1;`)
	assert.DeepEqual(t, client.semanticErrors(response), []string{"Output file '/lib/src/v.d.ts' has not been built from source file '/lib/src/v.ts'."})
	write(map[string]string{"/lib/base.json": `{"compilerOptions":{"outDir":"./out"}}`}, index+`export const other = 2;`)
	assert.Assert(t, has("/lib/out/v.d.ts") && !has("/lib/src/v.ts"))
	write(map[string]string{"/lib/src/new.ts": `export const n = 1;`, "/lib/out/new.d.ts": `export declare const n: string;`}, index+`import { n } from "../lib/src/new"; export const other: string = n;`, "/lib/src/new.ts")
	assert.Assert(t, has("/lib/out/new.d.ts") && !has("/lib/src/new.ts"))
	assert.DeepEqual(t, client.semanticErrors(response), []string{})
}
