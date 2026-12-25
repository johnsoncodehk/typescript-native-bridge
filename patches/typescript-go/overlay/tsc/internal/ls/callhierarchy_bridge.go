package ls

import (
	"context"

	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/astnav"
	"github.com/microsoft/TypeScript/tsc/internal/checker"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsutil"
	"github.com/microsoft/TypeScript/tsc/internal/scanner"
)

// IncomingCallPayload mirrors Strada's CallHierarchyIncomingCall, whose calls
// are in the file of From.
type IncomingCallPayload struct {
	From      CallHierarchyItemPayload
	FromSpans []core.TextRange
}

// CallHierarchyItemPayload mirrors Strada's CallHierarchyItem.
type CallHierarchyItemPayload struct {
	File          *ast.SourceFile
	Name          string
	Kind          string
	KindModifiers string
	ContainerName string
	Span          core.TextRange
	SelectionSpan core.TextRange
}

// IncomingCallsForAPI mirrors Strada's getIncomingCalls for the declaration with
// this name, which can be the `default` of one that has no name.
func (l *LanguageService) IncomingCallsForAPI(ctx context.Context, file *ast.SourceFile, name core.TextRange) []*IncomingCallPayload {
	node := astnav.GetTouchingPropertyName(file, name.Pos())
	for node.End() < name.End() {
		node = node.Parent
	}
	var calls []*IncomingCallPayload
	callers := make(map[*ast.Node]*IncomingCallPayload)
	for _, symbol := range l.GetReferencedSymbolsForNode(ctx, 0, node, l.program.GetSourceFiles()) {
		for _, entry := range symbol.References() {
			site := convertEntryToCallSite(entry)
			if site == nil {
				continue
			}
			call := callers[site.declaration]
			if call == nil {
				call = &IncomingCallPayload{From: l.callHierarchyItemForAPI(ctx, site.declaration)}
				callers[site.declaration] = call
				calls = append(calls, call)
			}
			call.FromSpans = append(call.FromSpans, site.textRange)
		}
	}
	return calls
}

func (l *LanguageService) callHierarchyItemForAPI(ctx context.Context, node *ast.Node) CallHierarchyItemPayload {
	file := ast.GetSourceFileOfNode(node)
	c, done := l.program.GetTypeCheckerForFile(ctx, file)
	defer done()
	name, pos, end := getCallHierarchyItemName(l.program, node)
	if ast.IsSourceFile(node) {
		name = string(file.FileName())
	} else if own := node.Name(); own != nil && (ast.IsPrivateIdentifier(own) || ast.HasDynamicName(node)) {
		if symbol := c.GetSymbolAtLocation(own); symbol != nil {
			name = c.SymbolToStringEx(symbol, node, ast.SymbolFlagsAll, checker.SymbolFormatFlagsAllowAnyNodeKind)
		}
	}
	return CallHierarchyItemPayload{
		File:          file,
		Name:          name,
		Kind:          getNodeKind(node),
		KindModifiers: lsutil.GetNodeModifiersText(c, node),
		ContainerName: getCallHierarchyItemContainerName(l.program, node),
		Span:          core.NewTextRange(scanner.SkipTriviaEx(file.Text(), node.Pos(), &scanner.SkipTriviaOptions{StopAtComments: true}), node.End()),
		SelectionSpan: core.NewTextRange(pos, end),
	}
}
