package api

import (
	"slices"
	"testing"
	"time"

	"github.com/microsoft/TypeScript/tsc/internal/json"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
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
