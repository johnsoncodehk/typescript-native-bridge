package checker

// TNB additions to package checker, kept out of printer.go so its in-place patch
// carries only edits to upstream code.

import (
	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/nodebuilder"
	"github.com/microsoft/TypeScript/tsc/internal/printer"
)

func (c *Checker) TypeParameterToDeclaration(t *Type, enclosingDeclaration *ast.Node, flags nodebuilder.Flags) *ast.Node {
	nodeBuilder, release := c.getNodeBuilder()
	defer release()
	return nodeBuilder.TypeParameterToDeclaration(t, enclosingDeclaration, flags, nodebuilder.InternalFlagsNone, nil)
}

func (c *Checker) SymbolToTypeParameterDeclarations(symbol *ast.Symbol, enclosingDeclaration *ast.Node, flags nodebuilder.Flags) []*ast.Node {
	nodeBuilder, release := c.getNodeBuilder()
	defer release()
	return nodeBuilder.SymbolToTypeParameterDeclarations(symbol, enclosingDeclaration, flags, nodebuilder.InternalFlagsNone, nil)
}

func (c *Checker) SymbolToParameterDeclaration(symbol *ast.Symbol, enclosingDeclaration *ast.Node, flags nodebuilder.Flags) *ast.Node {
	nodeBuilder, release := c.getNodeBuilder()
	defer release()
	return nodeBuilder.SymbolToParameterDeclaration(symbol, enclosingDeclaration, flags, nodebuilder.InternalFlagsNone, nil)
}

func (c *Checker) SymbolToExpression(symbol *ast.Symbol, meaning ast.SymbolFlags, enclosingDeclaration *ast.Node, flags nodebuilder.Flags, internalFlags nodebuilder.InternalFlags) *ast.Node {
	nodeBuilder, release := c.getNodeBuilder()
	defer release()
	return nodeBuilder.SymbolToExpression(symbol, meaning, enclosingDeclaration, flags, internalFlags, nil)
}

func (c *Checker) SymbolToNode(symbol *ast.Symbol, meaning ast.SymbolFlags, enclosingDeclaration *ast.Node, flags nodebuilder.Flags, internalFlags nodebuilder.InternalFlags) *ast.Node {
	nodeBuilder, release := c.getNodeBuilder()
	defer release()
	return nodeBuilder.SymbolToNode(symbol, meaning, enclosingDeclaration, flags, internalFlags, nil)
}

func (c *Checker) SymbolToEntityName(symbol *ast.Symbol, meaning ast.SymbolFlags, enclosingDeclaration *ast.Node, flags nodebuilder.Flags, internalFlags nodebuilder.InternalFlags) *ast.Node {
	nodeBuilder, release := c.getNodeBuilder()
	defer release()
	return nodeBuilder.SymbolToEntityName(symbol, meaning, enclosingDeclaration, flags, internalFlags, nil)
}

// TypePredicateToTypePredicateNodeFromParts reconstructs a TypePredicate from
// wire fields (no TypePredicate handle registry) and builds the AST node.
func (c *Checker) TypePredicateToTypePredicateNodeFromParts(kind TypePredicateKind, parameterName string, parameterIndex int32, t *Type, enclosingDeclaration *ast.Node, flags nodebuilder.Flags) *ast.Node {
	pred := c.newTypePredicate(kind, parameterName, parameterIndex, t)
	nodeBuilder, release := c.getNodeBuilder()
	defer release()
	return nodeBuilder.TypePredicateToTypePredicateNode(pred, enclosingDeclaration, flags, nodebuilder.InternalFlagsNone, nil)
}

// IndexInfoToIndexSignatureDeclaration reconstructs IndexInfo from wire fields
// (key/value/readonly/declaration; no IndexInfo handle) and builds the AST.
func (c *Checker) IndexInfoToIndexSignatureDeclaration(keyType, valueType *Type, isReadonly bool, declaration, enclosingDeclaration *ast.Node, flags nodebuilder.Flags) *ast.Node {
	info := c.newIndexInfo(keyType, valueType, isReadonly, declaration, nil)
	nodeBuilder, release := c.getNodeBuilder()
	defer release()
	return nodeBuilder.IndexInfoToIndexSignatureDeclaration(info, enclosingDeclaration, flags, nodebuilder.InternalFlagsNone, nil)
}

// SetVerbosity gives a builder from NewNodeBuilderEx the hover verbosity context
// typeToStringEx gives its own: expansion depth in, CanIncreaseVerbosity out.
func (b *NodeBuilder) SetVerbosity(vc *VerbosityContext) {
	b.verbosity = vc
}

// WriteType, WriteSignature and WriteSymbol are Strada's writer-taking forms of
// typeToString, signatureToString and symbolToString (the checker's writeType,
// writeSignature and writeSymbol): the built node is printed into the caller's
// writer with each identifier's symbol, so a display-part writer classifies the
// names as stock's symbol display does. The string forms above print without
// symbols and truncate the returned text; here the writer does its own limiting.
func (c *Checker) WriteType(t *Type, enclosingDeclaration *ast.Node, flags TypeFormatFlags, vc *VerbosityContext, writer printer.EmitTextWriter) {
	noTruncation := ((vc == nil || vc.MaxTruncationLength == 0) && c.compilerOptions.NoErrorTruncation == core.TSTrue) || flags&TypeFormatFlagsNoTruncation != 0
	combinedFlags := toNodeBuilderFlags(flags) | nodebuilder.FlagsIgnoreErrors
	if noTruncation {
		combinedFlags |= nodebuilder.FlagsNoTruncation
	}
	nodeBuilder, p, done := c.symbolPrintingNodeBuilder(vc, printer.PrinterOptions{RemoveComments: t != c.unresolvedType})
	defer done()
	typeNode := nodeBuilder.TypeToTypeNode(t, enclosingDeclaration, combinedFlags, nodebuilder.InternalFlagsNone, nil)
	StockDisplayNameSymbols(typeNode, p.IdToSymbol)
	p.Write(typeNode, sourceFileOfEnclosing(enclosingDeclaration), writer, nil)
}

// WriteSignature takes Strada's SignatureKind: only Construct prints a construct
// signature, whatever the signature's own flags.
func (c *Checker) WriteSignature(signature *Signature, enclosingDeclaration *ast.Node, flags TypeFormatFlags, kind SignatureKind, vc *VerbosityContext, writer printer.EmitTextWriter) {
	arrow := flags&TypeFormatFlagsWriteArrowStyleSignature != 0
	var sigOutput ast.Kind
	switch {
	case kind == SignatureKindConstruct && arrow:
		sigOutput = ast.KindConstructorType
	case kind == SignatureKindConstruct:
		sigOutput = ast.KindConstructSignature
	case arrow:
		sigOutput = ast.KindFunctionType
	default:
		sigOutput = ast.KindCallSignature
	}
	nodeBuilder, p, done := c.symbolPrintingNodeBuilder(vc, printer.PrinterOptions{RemoveComments: true})
	defer done()
	sig := nodeBuilder.SignatureToSignatureDeclaration(signature, sigOutput, enclosingDeclaration, toNodeBuilderFlags(flags)|nodebuilder.FlagsIgnoreErrors|nodebuilder.FlagsWriteTypeParametersInQualifiedName, nodebuilder.InternalFlagsNone, nil)
	StockDisplayNameSymbols(sig, p.IdToSymbol)
	p.Write(sig, sourceFileOfEnclosing(enclosingDeclaration), getTrailingSemicolonDeferringWriter(writer), nil)
}

func (c *Checker) WriteSymbol(symbol *ast.Symbol, enclosingDeclaration *ast.Node, meaning ast.SymbolFlags, flags SymbolFormatFlags, writer printer.EmitTextWriter) {
	nodeFlags := nodebuilder.FlagsIgnoreErrors
	internalNodeFlags := nodebuilder.InternalFlagsNone
	if flags&SymbolFormatFlagsUseOnlyExternalAliasing != 0 {
		nodeFlags |= nodebuilder.FlagsUseOnlyExternalAliasing
	}
	if flags&SymbolFormatFlagsWriteTypeParametersOrArguments != 0 {
		nodeFlags |= nodebuilder.FlagsWriteTypeParametersInQualifiedName
	}
	if flags&SymbolFormatFlagsUseAliasDefinedOutsideCurrentScope != 0 {
		nodeFlags |= nodebuilder.FlagsUseAliasDefinedOutsideCurrentScope
	}
	if flags&SymbolFormatFlagsDoNotIncludeSymbolChain != 0 {
		internalNodeFlags |= nodebuilder.InternalFlagsDoNotIncludeSymbolChain
	}
	if flags&SymbolFormatFlagsWriteComputedProps != 0 {
		internalNodeFlags |= nodebuilder.InternalFlagsWriteComputedProps
	}
	options := printer.PrinterOptions{RemoveComments: true}
	if enclosingDeclaration != nil && enclosingDeclaration.Kind == ast.KindSourceFile {
		options.NeverAsciiEscape = true
	}
	nodeBuilder, p, done := c.symbolPrintingNodeBuilder(nil, options)
	defer done()
	var entity *ast.Node
	if flags&SymbolFormatFlagsAllowAnyNodeKind != 0 {
		entity = nodeBuilder.SymbolToNode(symbol, meaning, enclosingDeclaration, nodeFlags, internalNodeFlags, nil)
	} else {
		entity = nodeBuilder.SymbolToEntityName(symbol, meaning, enclosingDeclaration, nodeFlags, internalNodeFlags, nil)
	}
	p.Write(entity, sourceFileOfEnclosing(enclosingDeclaration), writer, nil)
}

// StockDisplayNameSymbols gives the names of a built node the part kinds
// Strada's display gives them, for a stock-shaped display-part writer
// (Ledger(tsgo-ls-stock-display-parts)). Strada's builder creates these names
// with no symbol, and its printer writes them by position: a property
// signature's name as a property, a parameter's name (every identifier of a
// binding pattern included) as a parameter, a method signature's or an
// accessor's name as plain text. tsgo's builder records a symbol on them, whose
// flags then pick the kind (an object literal method reads as a property, a
// destructured property as a property, a tuple-expanded parameter with no
// declaration as a local), and its printer writes an unrecorded property name
// as a property. So a property signature's name drops its symbol and the other
// names are recorded with the marker symbol of their kind.
func StockDisplayNameSymbols(node *ast.Node, idToSymbol map[*ast.IdentifierNode]*ast.Symbol) {
	if node == nil || idToSymbol == nil {
		return
	}
	var markParameterName func(n *ast.Node) bool
	markParameterName = func(n *ast.Node) bool {
		if ast.IsIdentifier(n) {
			idToSymbol[n] = StockParameterNameSymbol
		}
		n.ForEachChild(markParameterName)
		return false
	}
	var visit func(n *ast.Node) bool
	visit = func(n *ast.Node) bool {
		switch n.Kind {
		case ast.KindPropertySignature, ast.KindMethodSignature, ast.KindGetAccessor, ast.KindSetAccessor:
			if name := n.Name(); name != nil && ast.IsIdentifier(name) {
				if n.Kind == ast.KindPropertySignature {
					delete(idToSymbol, name)
				} else {
					idToSymbol[name] = StockTextNameSymbol
				}
			}
		case ast.KindParameter:
			if name := n.Name(); name != nil {
				markParameterName(name)
			}
		}
		n.ForEachChild(visit)
		return false
	}
	visit(node)
}

// Marker symbols of StockDisplayNameSymbols: a stock-shaped display-part
// writer classifies a name written with one as that kind.
var (
	StockTextNameSymbol      = &ast.Symbol{Name: "__stockTextName"}
	StockParameterNameSymbol = &ast.Symbol{Name: "__stockParameterName"}
)

// symbolPrintingNodeBuilder returns the checker's reused node builder (the
// one typeToString takes, so its allocations and module specifier cache carry
// over between calls, as Strada's checker-wide node builder does) recording the
// symbol of each identifier it creates into a map of this call, and a printer
// on its emit context that writes those identifiers through the writer's
// WriteSymbol. done restores the builder; call it after printing.
func (c *Checker) symbolPrintingNodeBuilder(vc *VerbosityContext, options printer.PrinterOptions) (*NodeBuilder, *printer.Printer, func()) {
	nodeBuilder, release := c.getNodeBuilder()
	idToSymbol := make(map[*ast.IdentifierNode]*ast.Symbol)
	savedIdToSymbol, savedVerbosity := nodeBuilder.impl.idToSymbol, nodeBuilder.verbosity
	nodeBuilder.impl.idToSymbol = idToSymbol
	nodeBuilder.verbosity = vc
	options.NewLine = core.NewLineKindLF
	p := printer.NewPrinter(options, printer.PrintHandlers{}, nodeBuilder.EmitContext())
	p.IdToSymbol = idToSymbol
	return nodeBuilder, p, func() {
		nodeBuilder.impl.idToSymbol = savedIdToSymbol
		nodeBuilder.verbosity = savedVerbosity
		release()
	}
}

func sourceFileOfEnclosing(enclosingDeclaration *ast.Node) *ast.SourceFile {
	if enclosingDeclaration == nil {
		return nil
	}
	return ast.GetSourceFileOfNode(enclosingDeclaration)
}
