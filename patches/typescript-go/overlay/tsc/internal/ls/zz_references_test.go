package ls_test

import (
	"context"
	"strings"
	"testing"

	"github.com/microsoft/TypeScript/tsc/internal/bundled"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/testutil/projecttestutil"
	"gotest.tools/v3/assert"
)

// FindReferencesForAPI inside a triple-slash reference comment answers like the
// engine's own references request: no locations. The engine leaves the file of
// such a definition unset and only its LSP conversion checked for that, so the
// bridge's reader dereferenced nil and took the whole tsserver down. A comment
// that resolves to a global file has no symbol to search for (path, types and
// lib alike); one that resolves to a module lists that module's references.
func TestFindReferencesForAPITripleSlash(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	const file = "/home/src/r/main.ts"
	const text = `/// <reference path="./globals.d.ts" />
/// <reference types="typed" />
/// <reference lib="es2015.promise" />
/// <reference path="./mod.ts" />
/// <reference path="./missing.d.ts" />
let x = GLOBAL + TYPED;
`
	session, _ := projecttestutil.Setup(map[string]any{
		"/home/src/r/tsconfig.json":                   `{"compilerOptions":{"module":"esnext","strict":true,"noEmit":true,"types":[]}}`,
		"/home/src/r/globals.d.ts":                    `declare const GLOBAL: string;`,
		"/home/src/r/mod.ts":                          `export const m = 1;`,
		"/home/src/r/node_modules/typed/package.json": `{"name":"typed","version":"1.0.0","types":"index.d.ts"}`,
		"/home/src/r/node_modules/typed/index.d.ts":   `declare const TYPED: string;`,
		file: text,
	})
	ctx := projecttestutil.WithRequestID(context.Background())
	uri := lsproto.DocumentUri("file://" + file)
	session.DidOpenFile(ctx, uri, 1, text, lsproto.LanguageKindTypeScript)
	languageService, err := session.GetLanguageService(ctx, uri)
	assert.NilError(t, err)
	sourceFile := languageService.GetProgram().GetSourceFile(file)

	for _, cell := range []struct {
		name        string
		definitions int
		references  int
	}{
		{"./globals.d.ts", 1, 0},
		{"typed", 1, 0},
		{"es2015.promise", 1, 0},
		{"./mod.ts", 1, 1},
		{"./missing.d.ts", 0, 0},
	} {
		position := strings.Index(text, cell.name) + 1
		symbols := languageService.FindReferencesForAPI(ctx, sourceFile, position)
		assert.Equal(t, len(symbols), cell.definitions, cell.name)
		references := 0
		for _, symbol := range symbols {
			references += len(symbol.References)
			if cell.references == 0 {
				assert.Equal(t, string(symbol.Definition.FileName), file, cell.name)
				span := symbol.Definition.TextSpan
				assert.Equal(t, text[span.Pos():span.End()], cell.name)
			}
		}
		assert.Equal(t, references, cell.references, cell.name)
	}
}
