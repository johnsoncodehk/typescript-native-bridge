package ls_test

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"github.com/microsoft/TypeScript/tsc/internal/bundled"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/testutil/projecttestutil"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"gotest.tools/v3/assert"
	"gotest.tools/v3/assert/cmp"
)

// GetQuickInfoForAPI answers stock-shaped quickinfo (Ledger(tsgo-ls-stock-display-parts)):
// expectations are stock TypeScript 6.0.3's tsserver `quickinfo-full` on the same
// files. The writer the engine's hover path uses for classified output is Visual
// Studio's single-line one, which printed `function fn(n: number): Box;` and
// `type Alias = { a: string; }`, kinded a function `methodName` and kept edge
// spaces inside keyword parts; an alias imported from another file also lost its
// target's JSDoc tags. Cells from main.ts keep tsgo's own alias display (no
// `import X` line, the target's name), so they pin tsgo's hover string and
// stock's tags.
const (
	mainFile = "/home/src/p/main.ts"
	libFile  = "/home/src/p/node_modules/libq/dist/index.d.ts"
)

const libText = `/** fn doc @param n the n */
export declare function fn(n: number): Box;
export declare const cst: Box;
export declare class Cls { value: number; }
export interface Box { value: number }
export type Alias = { a: string };
export declare enum En { A, B }
export declare namespace Ns { const x: number; }
export { fn as reFn };
/** nest doc
 * @param o the o
 * @returns nothing */
export declare function nest(o: { a: string; b: { c: number } }): { r: boolean };
export type Gen<T> = { v: T; w: string };
`

const mainText = `import { fn, cst, Cls, Box, Alias, En, Ns, reFn, nest, Gen } from "libq";
const a: Box = fn(1); cst; new Cls(); const b: Alias = { a: "" }; En.A; Ns.x; reFn(2); nest(); let g: Gen<number>;
`

type quickInfoCell struct {
	name     string
	file     tspath.RootedFilePath
	at, word string
	display              string
	parts                []string // nil: not compared (tsgo's own alias display)
	tags                 []string
}

func TestQuickInfoForAPIStockDisplay(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	cells := []quickInfoCell{
		{name: "lib:fn", file: libFile, at: "function fn(", word: "fn",
			display: "function fn(n: number): Box",
			parts:   []string{"keyword:function", "space: ", "functionName:fn", "punctuation:(", "parameterName:n", "punctuation::", "space: ", "keyword:number", "punctuation:)", "punctuation::", "space: ", "interfaceName:Box"},
			tags:    []string{"param n the n"}},
		{name: "lib:cst", file: libFile, at: "const cst", word: "cst",
			display: "const cst: Box",
			parts:   []string{"keyword:const", "space: ", "localName:cst", "punctuation::", "space: ", "interfaceName:Box"},
			tags:    []string{}},
		{name: "lib:Cls", file: libFile, at: "class Cls", word: "Cls",
			display: "class Cls",
			parts:   []string{"keyword:class", "space: ", "className:Cls"},
			tags:    []string{}},
		{name: "lib:Box", file: libFile, at: "interface Box", word: "Box",
			display: "interface Box",
			parts:   []string{"keyword:interface", "space: ", "interfaceName:Box"},
			tags:    []string{}},
		{name: "lib:Alias", file: libFile, at: "type Alias", word: "Alias",
			display: "type Alias = {\n    a: string;\n}",
			parts:   []string{"keyword:type", "space: ", "aliasName:Alias", "space: ", "operator:=", "space: ", "punctuation:{", "lineBreak:\n", "space:    ", "propertyName:a", "punctuation::", "space: ", "keyword:string", "punctuation:;", "lineBreak:\n", "punctuation:}"},
			tags:    []string{}},
		{name: "lib:En", file: libFile, at: "enum En", word: "En",
			display: "enum En",
			parts:   []string{"keyword:enum", "space: ", "enumName:En"},
			tags:    []string{}},
		{name: "lib:Ns", file: libFile, at: "namespace Ns", word: "Ns",
			display: "namespace Ns",
			parts:   []string{"keyword:namespace", "space: ", "moduleName:Ns"},
			tags:    []string{}},
		{name: "lib:nest", file: libFile, at: "function nest(", word: "nest",
			display: "function nest(o: {\n    a: string;\n    b: {\n        c: number;\n    };\n}): {\n    r: boolean;\n}",
			parts:   []string{"keyword:function", "space: ", "functionName:nest", "punctuation:(", "parameterName:o", "punctuation::", "space: ", "punctuation:{", "lineBreak:\n", "space:    ", "propertyName:a", "punctuation::", "space: ", "keyword:string", "punctuation:;", "lineBreak:\n", "space:    ", "propertyName:b", "punctuation::", "space: ", "punctuation:{", "lineBreak:\n", "space:        ", "propertyName:c", "punctuation::", "space: ", "keyword:number", "punctuation:;", "lineBreak:\n", "space:    ", "punctuation:}", "punctuation:;", "lineBreak:\n", "punctuation:}", "punctuation:)", "punctuation::", "space: ", "punctuation:{", "lineBreak:\n", "space:    ", "propertyName:r", "punctuation::", "space: ", "keyword:boolean", "punctuation:;", "lineBreak:\n", "punctuation:}"},
			tags:    []string{"param o the o", "returns nothing"}},
		{name: "lib:Gen", file: libFile, at: "type Gen", word: "Gen",
			display: "type Gen<T> = {\n    v: T;\n    w: string;\n}",
			parts:   []string{"keyword:type", "space: ", "aliasName:Gen", "punctuation:<", "typeParameterName:T", "punctuation:>", "space: ", "operator:=", "space: ", "punctuation:{", "lineBreak:\n", "space:    ", "propertyName:v", "punctuation::", "space: ", "typeParameterName:T", "punctuation:;", "lineBreak:\n", "space:    ", "propertyName:w", "punctuation::", "space: ", "keyword:string", "punctuation:;", "lineBreak:\n", "punctuation:}"},
			tags:    []string{}},
		{name: "main:fn", file: mainFile, at: "fn(1)", word: "fn",
			display: "(alias) function fn(n: number): Box", tags: []string{"param n the n"}},
		{name: "main:reFn", file: mainFile, at: "reFn(2)", word: "reFn",
			display: "(alias) function fn(n: number): Box", tags: []string{"param n the n"}},
		{name: "main:nest", file: mainFile, at: "nest()", word: "nest",
			display: "(alias) function nest(o: {\n    a: string;\n    b: {\n        c: number;\n    };\n}): {\n    r: boolean;\n}", tags: []string{"param o the o", "returns nothing"}},
		{name: "main:Alias", file: mainFile, at: "Alias = {", word: "Alias",
			display: "(alias) type Alias = {\n    a: string;\n}", tags: []string{}},
		{name: "lib:reFn", file: libFile, at: "as reFn", word: "reFn",
			display: "(alias) function fn(n: number): Box", tags: []string{"param n the n"}},
	}

	session, _ := projecttestutil.Setup(map[string]any{
		"/home/src/p/tsconfig.json":                     `{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","strict":true,"noEmit":true}}`,
		"/home/src/p/main.ts":                           mainText,
		"/home/src/p/node_modules/libq/package.json":    `{"name":"libq","version":"1.0.0","types":"dist/index.d.ts"}`,
		"/home/src/p/node_modules/libq/dist/index.d.ts": libText,
	})
	ctx := projecttestutil.WithRequestID(context.Background())
	session.DidOpenFile(ctx, "file://"+mainFile, 1, mainText, lsproto.LanguageKindTypeScript)
	languageService, err := session.GetLanguageService(ctx, lsproto.DocumentUri("file://"+mainFile))
	assert.NilError(t, err)
	program := languageService.GetProgram()

	for _, cell := range cells {
		text := mainText
		if cell.file == libFile {
			text = libText
		}
		at := strings.Index(text, cell.at)
		assert.Assert(t, at >= 0, cell.name)
		position := at + strings.Index(cell.at, cell.word)
		info := languageService.GetQuickInfoForAPI(ctx, program.GetSourceFile(cell.file), position, 0, -1)
		assert.Assert(t, info != nil, cell.name)
		assert.Check(t, cmp.Equal(info.DisplayString, cell.display), cell.name)
		if cell.parts != nil {
			parts := make([]string, 0, len(info.DisplayParts))
			for _, part := range info.DisplayParts {
				parts = append(parts, part.Kind+":"+part.Text)
			}
			assert.Check(t, cmp.Equal(strings.Join(parts, " | "), strings.Join(cell.parts, " | ")), cell.name)
		}
		tags := []string{}
		for _, tag := range info.Tags {
			var b strings.Builder
			for _, part := range tag.Text {
				b.WriteString(part.Text)
			}
			tags = append(tags, tag.Name+" "+b.String())
		}
		assert.Check(t, cmp.Equal(strings.Join(tags, " | "), strings.Join(cell.tags, " | ")), cell.name)
	}
}

// GetQuickInfoForAPI shows what tsgo's own hover shows. The hover prints through
// typeToStringEx / signatureToStringEx, which build with the hover's verbosity
// context (a 500-character truncation budget) and strip source comments; the
// bridge's display-part path built with the node builder's default budget and
// kept the comments of a reused type node, so a 30-member object read
// `... 20 more ...` where the hover lists every member, and a member's
// `// the reason` comment appeared in the type.
func TestQuickInfoForAPIMatchesHover(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	const file = "/home/src/q/main.ts"
	var members strings.Builder
	for i := range 30 {
		if i > 0 {
			members.WriteString(", ")
		}
		fmt.Fprintf(&members, "p%02d: \"v%d\"", i, i)
	}
	text := "export const big = { " + members.String() + " } as const;\n" + `export const withComments = {
    verification: {
        // the reason
        shouldReport: (code: number) => code > 0,
    },
};
export function make() {
    return { ...withComments, big, extra: 1 };
}
`
	session, _ := projecttestutil.Setup(map[string]any{
		"/home/src/q/tsconfig.json": `{"compilerOptions":{"module":"esnext","strict":true,"noEmit":true}}`,
		file:                        text,
	})
	ctx := projecttestutil.WithRequestID(context.Background())
	uri := lsproto.DocumentUri("file://" + file)
	session.DidOpenFile(ctx, uri, 1, text, lsproto.LanguageKindTypeScript)
	languageService, err := session.GetLanguageService(ctx, uri)
	assert.NilError(t, err)
	sourceFile := languageService.GetProgram().GetSourceFile(file)

	for _, cell := range []struct{ at, word string }{
		{"const big", "big"},
		{"const withComments", "withComments"},
		{"verification: {", "verification"},
		{"function make", "make"},
	} {
		at := strings.Index(text, cell.at)
		assert.Assert(t, at >= 0, cell.at)
		position := at + strings.Index(cell.at, cell.word)
		info := languageService.GetQuickInfoForAPI(ctx, sourceFile, position, 0, -1)
		assert.Assert(t, info != nil, cell.at)
		before := text[:position]
		hover, err := languageService.ProvideHover(ctx, &lsproto.HoverParams{
			TextDocument: lsproto.TextDocumentIdentifier{Uri: uri},
			Position:     lsproto.Position{Line: uint32(strings.Count(before, "\n")), Character: uint32(position - strings.LastIndex(before, "\n") - 1)},
		})
		assert.NilError(t, err)
		assert.Assert(t, hover.Hover != nil && hover.Hover.Contents.MarkupContent != nil, cell.at)
		assert.Check(t, cmp.Equal(info.DisplayString, hover.Hover.Contents.MarkupContent.Value), cell.at)
	}
}
