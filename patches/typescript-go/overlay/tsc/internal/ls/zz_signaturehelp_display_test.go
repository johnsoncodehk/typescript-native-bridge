package ls_test

import (
	"context"
	"strings"
	"testing"

	"github.com/microsoft/TypeScript/tsc/internal/bundled"
	"github.com/microsoft/TypeScript/tsc/internal/ls"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/testutil/projecttestutil"
	"gotest.tools/v3/assert"
	"gotest.tools/v3/assert/cmp"
)

// Signature help and quickinfo's type path answer stock-shaped display parts
// (Ledger(tsgo-ls-stock-display-parts)): expectations are stock TypeScript 6.0.3's
// tsserver `signatureHelp` and `quickinfo-full` on the same files. Signature help
// printed through Visual Studio's classified writer, whose return type carried no
// symbols (`text:Box`, a predicate as one `text:x is Box` part), named a function
// call target `methodName`, and kinded a tuple element's parameter name
// `localName`, and left the call's parameter list out of a type-argument item's
// suffix; the type path sent no parts at all (the JS side's one text part) and
// printed object types on one line.
const (
	shMainFile = "/home/src/s/main.ts"
	shLibFile  = "/home/src/s/node_modules/libd/dist/index.d.ts"
)

const shLibText = `
/** fn doc @param n the n */
export declare function fn(n: number): Box;
export interface Box { value: number }
/**
 * gen doc
 * @param x the x
 * @param rest the rest
 * @returns same
 */
export declare function gen<T extends object>(x: T, ...rest: string[]): T[];
export declare function opt(a: string, b?: number, ...c: boolean[]): void;
/** ov string */
export declare function ov(a: string): void;
/** ov number */
export declare function ov(a: number, b?: { x: 1 }): void;
export declare class Cls {
  /** ctor doc
   * @param v the v */
  constructor(v: number, w?: string);
  /** method doc
   * @param s the s */
  method<K extends keyof Box>(s: K, ...n: number[]): Box[K];
}
export declare function nest(o: { a: string; b: { c: number } }): { r: boolean };
export declare function autoOnly(q: Box): Promise<Box>;
export declare namespace NsF { function f(a: number): string; }
export declare function isBox(x: unknown): x is Box;
export declare const sym: unique symbol;
export declare function getSym(): typeof sym;
export declare function tup(...args: [a: string, b?: number]): void;
export declare enum E { A }
export declare function getE(): E.A;
export declare function des({ a, b: [c] }: { a: number; b: [string] }, d?: number): void;
`

const shMainText = `import { fn, fn as aliasFn, gen, opt, ov, Cls, nest, type Box, NsF, isBox, getSym, tup, getE, des } from "libd";
/**
 * local doc
 * @param p the p
 * @deprecated use other
 */
function local(p: Box, q?: number): Box { return p; }
class Loc extends Cls { m() { return this; } k() { super.method("value"); } }
declare const anyv: any;
type Tup = [first: string, second?: number, obj: { a: number; b: { c: string } }];
fn(1); aliasFn(1); gen({ a: 1 }); opt(""); ov(""); ov(1, 2, 3); new Cls(1); new Cls(1).method("value"); nest(); local(); new Loc().m();
anyv.foo; import.meta; NsF.f(1); isBox(1); getSym(); tup(""); getE(); des();
autoOnl;
gen<{ a: 1 }>({ a: 1 });
type Picked = Pick<Box, "value">;
`

type sigItem struct {
	pre, suf string
	params   []string
}

func displayPartsString(parts []ls.DisplayPart) string {
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		out = append(out, part.Kind+":"+part.Text)
	}
	return strings.Join(out, " | ")
}

func TestSignatureHelpAndTypeQuickInfoStockDisplay(t *testing.T) {
	t.Parallel()
	if !bundled.Embedded {
		t.Skip("bundled files are not embedded")
	}
	session, _ := projecttestutil.Setup(map[string]any{
		"/home/src/s/tsconfig.json":                     `{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","strict":true,"noEmit":true,"target":"es2022"}}`,
		"/home/src/s/main.ts":                           shMainText,
		"/home/src/s/node_modules/libd/package.json":    `{"name":"libd","version":"1.0.0","types":"dist/index.d.ts"}`,
		"/home/src/s/node_modules/libd/dist/index.d.ts": shLibText,
	})
	ctx := projecttestutil.WithRequestID(context.Background())
	session.DidOpenFile(ctx, "file://"+shMainFile, 1, shMainText, lsproto.LanguageKindTypeScript)
	languageService, err := session.GetLanguageService(ctx, lsproto.DocumentUri("file://"+shMainFile))
	assert.NilError(t, err)
	file := languageService.GetProgram().GetSourceFile(shMainFile)
	callsFrom := strings.Index(shMainText, "fn(1)")

	sigCells := []struct {
		call  string
		items []sigItem
	}{
		{call: "fn(", items: []sigItem{{pre: "aliasName:fn | punctuation:(", suf: "punctuation:) | punctuation:: | space:  | aliasName:Box", params: []string{"parameterName:n | punctuation:: | space:  | keyword:number"}}}},
		{call: "aliasFn(", items: []sigItem{{pre: "aliasName:aliasFn | punctuation:(", suf: "punctuation:) | punctuation:: | space:  | aliasName:Box", params: []string{"parameterName:n | punctuation:: | space:  | keyword:number"}}}},
		{call: "gen(", items: []sigItem{{pre: "aliasName:gen | punctuation:(", suf: "punctuation:) | punctuation:: | space:  | punctuation:{ | space:  | propertyName:a | punctuation:: | space:  | keyword:number | punctuation:; | space:  | punctuation:} | punctuation:[ | punctuation:]", params: []string{"parameterName:x | punctuation:: | space:  | punctuation:{ | space:  | propertyName:a | punctuation:: | space:  | keyword:number | punctuation:; | space:  | punctuation:}", "punctuation:... | parameterName:rest | punctuation:: | space:  | keyword:string | punctuation:[ | punctuation:]"}}}},
		{call: "opt(", items: []sigItem{{pre: "aliasName:opt | punctuation:(", suf: "punctuation:) | punctuation:: | space:  | keyword:void", params: []string{"parameterName:a | punctuation:: | space:  | keyword:string", "parameterName:b | punctuation:? | punctuation:: | space:  | keyword:number", "punctuation:... | parameterName:c | punctuation:: | space:  | keyword:boolean | punctuation:[ | punctuation:]"}}}},
		{call: "ov(\"\"", items: []sigItem{{pre: "aliasName:ov | punctuation:(", suf: "punctuation:) | punctuation:: | space:  | keyword:void", params: []string{"parameterName:a | punctuation:: | space:  | keyword:string"}}, {pre: "aliasName:ov | punctuation:(", suf: "punctuation:) | punctuation:: | space:  | keyword:void", params: []string{"parameterName:a | punctuation:: | space:  | keyword:number", "parameterName:b | punctuation:? | punctuation:: | space:  | punctuation:{ | space:  | propertyName:x | punctuation:: | space:  | stringLiteral:1 | punctuation:; | space:  | punctuation:}"}}}},
		{call: "ov(1, 2", items: []sigItem{{pre: "aliasName:ov | punctuation:(", suf: "punctuation:) | punctuation:: | space:  | keyword:void", params: []string{"parameterName:a | punctuation:: | space:  | keyword:string"}}, {pre: "aliasName:ov | punctuation:(", suf: "punctuation:) | punctuation:: | space:  | keyword:void", params: []string{"parameterName:a | punctuation:: | space:  | keyword:number", "parameterName:b | punctuation:? | punctuation:: | space:  | punctuation:{ | space:  | propertyName:x | punctuation:: | space:  | stringLiteral:1 | punctuation:; | space:  | punctuation:}"}}}},
		{call: "Cls(", items: []sigItem{{pre: "aliasName:Cls | punctuation:(", suf: "punctuation:) | punctuation:: | space:  | aliasName:Cls", params: []string{"parameterName:v | punctuation:: | space:  | keyword:number", "parameterName:w | punctuation:? | punctuation:: | space:  | keyword:string"}}}},
		{call: "method(", items: []sigItem{{pre: "methodName:method | punctuation:(", suf: "punctuation:) | punctuation:: | space:  | keyword:number", params: []string{"parameterName:s | punctuation:: | space:  | stringLiteral:\"value\"", "punctuation:... | parameterName:n | punctuation:: | space:  | keyword:number | punctuation:[ | punctuation:]"}}}},
		{call: "nest(", items: []sigItem{{pre: "aliasName:nest | punctuation:(", suf: "punctuation:) | punctuation:: | space:  | punctuation:{ | space:  | propertyName:r | punctuation:: | space:  | keyword:boolean | punctuation:; | space:  | punctuation:}", params: []string{"parameterName:o | punctuation:: | space:  | punctuation:{ | space:  | propertyName:a | punctuation:: | space:  | keyword:string | punctuation:; | space:  | propertyName:b | punctuation:: | space:  | punctuation:{ | space:  | propertyName:c | punctuation:: | space:  | keyword:number | punctuation:; | space:  | punctuation:} | punctuation:; | space:  | punctuation:}"}}}},
		{call: "local(", items: []sigItem{{pre: "functionName:local | punctuation:(", suf: "punctuation:) | punctuation:: | space:  | aliasName:Box", params: []string{"parameterName:p | punctuation:: | space:  | aliasName:Box", "parameterName:q | punctuation:? | punctuation:: | space:  | keyword:number"}}}},
		{call: "super.method(", items: []sigItem{{pre: "methodName:method | punctuation:(", suf: "punctuation:) | punctuation:: | space:  | keyword:number", params: []string{"parameterName:s | punctuation:: | space:  | stringLiteral:\"value\"", "punctuation:... | parameterName:n | punctuation:: | space:  | keyword:number | punctuation:[ | punctuation:]"}}}},
		{call: "NsF.f(", items: []sigItem{{pre: "functionName:f | punctuation:(", suf: "punctuation:) | punctuation:: | space:  | keyword:string", params: []string{"parameterName:a | punctuation:: | space:  | keyword:number"}}}},
		{call: "isBox(", items: []sigItem{{pre: "aliasName:isBox | punctuation:(", suf: "punctuation:) | punctuation:: | space:  | text:x | space:  | keyword:is | space:  | aliasName:Box", params: []string{"parameterName:x | punctuation:: | space:  | keyword:unknown"}}}},
		{call: "getSym(", items: []sigItem{{pre: "aliasName:getSym | punctuation:(", suf: "punctuation:) | punctuation:: | space:  | keyword:unique | space:  | keyword:symbol", params: []string{}}}},
		{call: "tup(", items: []sigItem{{pre: "aliasName:tup | punctuation:(", suf: "punctuation:) | punctuation:: | space:  | keyword:void", params: []string{"parameterName:a | punctuation:: | space:  | keyword:string", "parameterName:b | punctuation:? | punctuation:: | space:  | keyword:number | space:  | punctuation:| | space:  | keyword:undefined"}}}},
		{call: "gen<", items: []sigItem{{pre: "aliasName:gen | punctuation:<", suf: "punctuation:> | punctuation:( | parameterName:x | punctuation:: | space:  | punctuation:{ | space:  | propertyName:a | punctuation:: | space:  | stringLiteral:1 | punctuation:; | space:  | punctuation:} | punctuation:, | space:  | punctuation:... | parameterName:rest | punctuation:: | space:  | keyword:string | punctuation:[ | punctuation:] | punctuation:) | punctuation:: | space:  | punctuation:{ | space:  | propertyName:a | punctuation:: | space:  | stringLiteral:1 | punctuation:; | space:  | punctuation:} | punctuation:[ | punctuation:]", params: []string{"typeParameterName:T | space:  | keyword:extends | space:  | keyword:object"}}}},
		{call: "Pick<", items: []sigItem{{pre: "aliasName:Pick | punctuation:<", suf: "punctuation:>", params: []string{"typeParameterName:T", "typeParameterName:K | space:  | keyword:extends | space:  | keyword:keyof | space:  | typeParameterName:T"}}}},
		{call: "getE(", items: []sigItem{{pre: "aliasName:getE | punctuation:(", suf: "punctuation:) | punctuation:: | space:  | enumName:E", params: []string{}}}},
	}
	for _, cell := range sigCells {
		from := callsFrom
		if strings.HasPrefix(cell.call, "super.") {
			from = 0
		}
		at := strings.Index(shMainText[from:], cell.call)
		assert.Assert(t, at >= 0, cell.call)
		help := languageService.GetSignatureHelpForAPI(ctx, file, from+at+len(cell.call), "")
		assert.Assert(t, help != nil, cell.call)
		assert.Assert(t, cmp.Len(help.Items, len(cell.items)), cell.call)
		for i, want := range cell.items {
			item := help.Items[i]
			assert.Check(t, cmp.Equal(displayPartsString(item.Prefix), want.pre), cell.call)
			assert.Check(t, cmp.Equal(displayPartsString(item.Suffix), want.suf), cell.call)
			params := make([]string, 0, len(item.Parameters))
			for _, param := range item.Parameters {
				params = append(params, displayPartsString(param.DisplayParts))
			}
			assert.Check(t, cmp.DeepEqual(params, want.params), cell.call)
		}
	}

	// isOptional is stock's checker.isOptionalParameter of the declaration;
	// the bridge read the symbol's check flags, false for a declared `b?`.
	optionalCells := map[string][][]bool{
		"opt(":    {{false, true, false}},
		"ov(1, 2": {{false}, {false, true}},
		"Cls(":    {{false, true}},
		"local(":  {{false, true}},
		"tup(":    {{false, false}},
		"des(":    {{false, true}},
	}
	for call, want := range optionalCells {
		at := strings.Index(shMainText[callsFrom:], call)
		assert.Assert(t, at >= 0, call)
		help := languageService.GetSignatureHelpForAPI(ctx, file, callsFrom+at+len(call), "")
		assert.Assert(t, help != nil, call)
		got := make([][]bool, 0, len(help.Items))
		for _, item := range help.Items {
			optional := make([]bool, 0, len(item.Parameters))
			for _, param := range item.Parameters {
				optional = append(optional, param.IsOptional)
			}
			got = append(got, optional)
		}
		assert.Check(t, cmp.DeepEqual(got, want), call)
	}

	typeCells := []struct {
		name, display, parts string
	}{
		{name: "anyv.foo", display: "any", parts: "keyword:any"},
		{name: "tuple:first", display: "string", parts: "keyword:string"},
		{name: "tuple:obj", display: "{\n    a: number;\n    b: {\n        c: string;\n    };\n}", parts: "punctuation:{ | lineBreak:\n | space:     | propertyName:a | punctuation:: | space:  | keyword:number | punctuation:; | lineBreak:\n | space:     | propertyName:b | punctuation:: | space:  | punctuation:{ | lineBreak:\n | space:         | propertyName:c | punctuation:: | space:  | keyword:string | punctuation:; | lineBreak:\n | space:     | punctuation:} | punctuation:; | lineBreak:\n | punctuation:}"},
	}
	typeAt := map[string]int{
		"anyv.foo":    strings.Index(shMainText, "anyv.foo") + len("anyv."),
		"tuple:first": strings.Index(shMainText, "first:"),
		"tuple:obj":   strings.Index(shMainText, "obj:"),
	}
	for _, cell := range typeCells {
		info := languageService.GetQuickInfoForAPI(ctx, file, typeAt[cell.name], 0, -1)
		assert.Assert(t, info != nil, cell.name)
		assert.Check(t, cmp.Equal(info.Kind, ""), cell.name)
		assert.Check(t, cmp.Equal(info.DisplayString, cell.display), cell.name)
		assert.Check(t, cmp.Equal(displayPartsString(info.DisplayParts), cell.parts), cell.name)
	}
}
