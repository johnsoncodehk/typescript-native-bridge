package ls

import (
	"strings"

	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/checker"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/printer"
)

// Stock-shaped display parts for the bridge (Ledger(tsgo-ls-stock-display-parts)).
// The classified (vsCapability) writer is built for Visual Studio's single-line
// labels: line breaks print as a space, the printer's trailing semicolon is
// emitted, and runs carry Roslyn classifications (a function is a "method name").
// Stock's quickinfo is Strada's display-part writer instead: line breaks and
// indentation as their own parts, a signature's trailing semicolon deferred until
// something follows it (getTrailingSemicolonDeferringWriter, so the end of a
// signature drops it), and SymbolDisplayPartKind names. A writer carrying
// stockParts records runs in that shape: the run's ClassificationTypeName holds
// the stock part kind.
type stockParts struct {
	indent           int
	lineStart        bool
	pendingSemicolon bool
}

func newStockDisplayPartsWriter() *displayPartsWriter {
	w := newDisplayPartsWriter(true)
	w.stock = &stockParts{lineStart: true}
	return w
}

// fork returns an empty writer of the same shape, for a nested print whose
// result is merged back with WriteFrom.
func (w *displayPartsWriter) fork() *displayPartsWriter {
	if w.stock != nil {
		return newStockDisplayPartsWriter()
	}
	return newDisplayPartsWriter(true)
}

// addStockRun writes text as stock's writeKind does, after committing a deferred
// semicolon and the line's indentation. Edge whitespace of a literal such as
// "const " or " = " becomes its own space part, as stock's symbol display pushes
// spacePart() beside the keyword; a whitespace-only run is a space part, or
// stock's lineBreak part when it holds a newline.
func (w *displayPartsWriter) addStockRun(kind string, text string) {
	if text == "" {
		return
	}
	w.commitStockSemicolon()
	if strings.TrimSpace(text) == "" {
		if strings.Contains(text, "\n") {
			w.appendStockPart("lineBreak", text)
			w.stock.lineStart = true
			return
		}
		w.writeStockIndent()
		w.appendStockPart("space", text)
		return
	}
	w.writeStockIndent()
	body := strings.TrimLeft(text, " ")
	if lead := text[:len(text)-len(body)]; lead != "" {
		w.appendStockPart("space", lead)
	}
	trimmed := strings.TrimRight(body, " ")
	w.appendStockPart(kind, trimmed)
	if trail := body[len(trimmed):]; trail != "" {
		w.appendStockPart("space", trail)
	}
}

func (w *displayPartsWriter) appendStockPart(kind string, text string) {
	w.runs = append(w.runs, &lsproto.VSClassifiedTextRun{ClassificationTypeName: kind, Text: text})
	w.lastWritten = text
	w.builder.WriteString(text)
}

func (w *displayPartsWriter) writeStockIndent() {
	if w.stock.lineStart {
		w.stock.lineStart = false
		if w.stock.indent > 0 {
			w.appendStockPart("space", strings.Repeat("    ", w.stock.indent))
		}
	}
}

func (w *displayPartsWriter) commitStockSemicolon() {
	if w.stock.pendingSemicolon {
		w.stock.pendingSemicolon = false
		w.writeStockIndent()
		w.appendStockPart("punctuation", ";")
	}
}

func (w *displayPartsWriter) writeStockLine() {
	w.commitStockSemicolon()
	w.appendStockPart("lineBreak", "\n")
	w.stock.lineStart = true
}

// stockSymbolPartKind mirrors Strada's displayPartKind (services/utilities.ts symbolPart).
func stockSymbolPartKind(symbol *ast.Symbol) string {
	switch symbol {
	case nil, checker.StockTextNameSymbol:
		return "text"
	case checker.StockParameterNameSymbol:
		return "parameterName"
	}
	flags := symbol.Flags()
	switch {
	case flags&ast.SymbolFlagsVariable != 0:
		if isFirstDeclarationOfSymbolParameterStock(symbol) {
			return "parameterName"
		}
		return "localName"
	case flags&(ast.SymbolFlagsProperty|ast.SymbolFlagsGetAccessor|ast.SymbolFlagsSetAccessor) != 0:
		return "propertyName"
	case flags&ast.SymbolFlagsEnumMember != 0:
		return "enumMemberName"
	case flags&ast.SymbolFlagsFunction != 0:
		return "functionName"
	case flags&ast.SymbolFlagsClass != 0:
		return "className"
	case flags&ast.SymbolFlagsInterface != 0:
		return "interfaceName"
	case flags&ast.SymbolFlagsEnum != 0:
		return "enumName"
	case flags&ast.SymbolFlagsModule != 0:
		return "moduleName"
	case flags&ast.SymbolFlagsMethod != 0:
		return "methodName"
	case flags&ast.SymbolFlagsTypeParameter != 0:
		return "typeParameterName"
	case flags&(ast.SymbolFlagsTypeAlias|ast.SymbolFlagsAlias) != 0:
		return "aliasName"
	default:
		return "text"
	}
}

// isFirstDeclarationOfSymbolParameterStock mirrors Strada's: the first declaration
// sits in a parameter, through binding patterns.
func isFirstDeclarationOfSymbolParameterStock(symbol *ast.Symbol) bool {
	if len(symbol.Declarations()) == 0 {
		return false
	}
	for n := symbol.Declarations()[0]; n != nil; n = n.Parent {
		switch {
		case ast.IsParameterDeclaration(n):
			return true
		case ast.IsBindingElement(n), ast.IsObjectBindingPattern(n), ast.IsArrayBindingPattern(n):
			continue
		default:
			return false
		}
	}
	return false
}

// stockDisplayParts reads a stock-shaped writer's runs as display parts.
func stockDisplayParts(w *displayPartsWriter) []DisplayPart {
	out := make([]DisplayPart, 0, len(w.runs))
	for _, run := range w.runs {
		out = append(out, DisplayPart{Text: run.Text, Kind: run.ClassificationTypeName})
	}
	return out
}

// StockDisplayParts returns what write prints into a stock-shaped writer: the
// checker's writeType / writeSignature / writeSymbol as the bridge's services
// display (completion details) reads them, classified like quickinfo's parts.
func StockDisplayParts(write func(printer.EmitTextWriter)) []DisplayPart {
	w := newStockDisplayPartsWriter()
	write(w)
	return stockDisplayParts(w)
}
