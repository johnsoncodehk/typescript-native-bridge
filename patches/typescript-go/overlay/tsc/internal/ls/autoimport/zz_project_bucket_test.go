package autoimport_test

import (
	"context"
	"testing"

	"github.com/microsoft/TypeScript/tsc/internal/ls/autoimport"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/testutil/projecttestutil"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"gotest.tools/v3/assert"
)

// A project bucket is outdated exactly when the files of the program are not
// those that it was built from. TypeScript 7.1 marks it by single events: it
// does not see a file that the program no longer has, forgets an added one at
// the next update with the same files, and keeps an edit that was undone.
func TestProjectBucketFollowsProgram(t *testing.T) {
	t.Parallel()
	const root = "/home/src/bucket-follows-program"
	const main, other = "/main.ts", "/other.ts"
	const mainText = "import { used } from \"./used\";\n"
	config := func(include string) string {
		return `{"compilerOptions": {"module": "esnext", "strict": true, "types": []}, "include": [` + include + `]}`
	}
	uri := func(name string) lsproto.DocumentUri { return lsproto.DocumentUri("file://" + root + name) }

	type fixture struct {
		write func(texts map[string]string)
		edit  func(text string)
		// bucket is the state after the program was updated; with prepare, after a request for auto-imports.
		bucket func(prepare bool) autoimport.BucketStats
	}
	setup := func(t *testing.T, include string) fixture {
		ctx := context.Background()
		session, utils := projecttestutil.Setup(map[string]any{
			root + "/tsconfig.json": config(include),
			root + main:             mainText,
			root + "/used.ts":       "export const used = 1;",
			root + other:            "export const other = 1;",
		})
		t.Cleanup(session.Close)
		session.DidOpenFile(ctx, uri(main), 1, mainText, lsproto.LanguageKindTypeScript)
		version := int32(1)
		f := fixture{
			write: func(texts map[string]string) {
				var events []*lsproto.FileEvent
				for name, text := range texts {
					assert.NilError(t, utils.FS().WriteFile(tspath.RootedFilePathFromAbsolute(root+name), text))
					events = append(events, &lsproto.FileEvent{Type: lsproto.FileChangeTypeChanged, Uri: uri(name)})
				}
				session.DidChangeWatchedFiles(ctx, events)
			},
			edit: func(text string) {
				version++
				session.DidChangeFile(ctx, uri(main), version, []lsproto.TextDocumentContentChangePartialOrWholeDocument{
					{WholeDocument: &lsproto.TextDocumentContentChangeWholeDocument{Text: text}},
				})
			},
			bucket: func(prepare bool) autoimport.BucketStats {
				var err error
				if prepare {
					_, err = session.GetCurrentLanguageServiceWithAutoImports(ctx, uri(main))
				} else {
					_, err = session.GetLanguageService(ctx, uri(main))
				}
				assert.NilError(t, err)
				return singleBucket(t, autoImportStats(t, session).ProjectBuckets)
			},
		}
		f.bucket(true)
		return f
	}

	t.Run("a file is added, then the program is rebuilt with the same files", func(t *testing.T) {
		t.Parallel()
		f := setup(t, `"main.ts"`)
		f.write(map[string]string{"/tsconfig.json": config(`"*.ts"`)})
		f.bucket(false)
		f.edit(mainText + "import {} from \"./other\";\n")
		f.bucket(false)
		assert.Equal(t, f.bucket(true).FileCount, 3)
	})

	t.Run("a file is removed", func(t *testing.T) {
		t.Parallel()
		f := setup(t, `"*.ts"`)
		f.write(map[string]string{"/tsconfig.json": config(`"main.ts"`)})
		assert.Equal(t, f.bucket(true).FileCount, 2)
	})

	// With only one of them recorded, the exports of the other stay as they
	// were (Volar #5847).
	t.Run("two files change in one update", func(t *testing.T) {
		t.Parallel()
		f := setup(t, `"*.ts"`)
		f.write(map[string]string{other: "export const other2 = 1;", "/used.ts": "export const used = 2;"})
		state := f.bucket(false).State
		assert.Assert(t, state.Dirty())
		assert.Equal(t, state.DirtyFile(), tspath.PathKey(""))
	})

	t.Run("an edit is undone", func(t *testing.T) {
		t.Parallel()
		f := setup(t, `"*.ts"`)
		f.edit(mainText + "// comment\n")
		assert.Assert(t, f.bucket(false).State.Dirty())
		f.edit(mainText)
		assert.Assert(t, !f.bucket(false).State.Dirty())
	})
}
