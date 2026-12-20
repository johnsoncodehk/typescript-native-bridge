package api

// The checker's writer-taking methods (Strada writeType / writeSignature /
// writeSymbol) for the bridge's services display: stock's symbol display, run
// in JS on the bridge checker for completion details, hands the checker its
// display-part writer. The node is built and printed here, where each
// identifier keeps its symbol, and returned as the stock-shaped parts the JS
// side replays onto that writer.

import (
	"context"

	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/checker"
	"github.com/microsoft/TypeScript/tsc/internal/ls"
	"github.com/microsoft/TypeScript/tsc/internal/printer"
	"github.com/microsoft/TypeScript/tsc/internal/project"
)

// WriteTypeParams are the parameters for the writeType method.
type WriteTypeParams struct {
	Snapshot       SnapshotID     `json:"snapshot"`
	Project        project.Handle `json:"project"`
	Type           TypeID         `json:"type"`
	Location       NodeHandle     `json:"location,omitempty"`
	Flags          int32          `json:"flags,omitempty"`
	MaximumLength  int32          `json:"maximumLength,omitempty"`  // 0: undefined
	VerbosityLevel *int32         `json:"verbosityLevel,omitempty"` // nil: undefined
}

// WriteSignatureParams are the parameters for the writeSignature method; Kind
// is Strada's SignatureKind argument.
type WriteSignatureParams struct {
	Snapshot       SnapshotID     `json:"snapshot"`
	Project        project.Handle `json:"project"`
	Signature      SignatureID    `json:"signature"`
	Kind           int32          `json:"kind,omitempty"`
	Location       NodeHandle     `json:"location,omitempty"`
	Flags          int32          `json:"flags,omitempty"`
	MaximumLength  int32          `json:"maximumLength,omitempty"`
	VerbosityLevel *int32         `json:"verbosityLevel,omitempty"`
}

// WriteSymbolParams are the parameters for the writeSymbol method. Local: the
// caller holds the module-local symbol of an exported declaration (the binder's
// local carrying ExportValue, which a scope lookup such as the completion list
// returns), whose handle resolves to the exported symbol; the local is written.
type WriteSymbolParams struct {
	Snapshot SnapshotID      `json:"snapshot"`
	Project  project.Handle  `json:"project"`
	Symbol   SymbolReference `json:"symbol"`
	Local    bool            `json:"local,omitempty"`
	Meaning  int32           `json:"meaning,omitempty"`
	Location NodeHandle      `json:"location,omitempty"`
	Flags    int32           `json:"flags,omitempty"`
}

// WriteDisplayPartsResponse is what the writer received. The two flags are
// Strada's WriterContextOut, reported when the call passed a length or a
// verbosity level.
type WriteDisplayPartsResponse struct {
	Parts                     []DisplayPartResponse `json:"parts" nonnil:"true"`
	CanIncreaseExpansionDepth bool                  `json:"canIncreaseExpansionDepth,omitempty"`
	Truncated                 bool                  `json:"truncated,omitempty"`
}

func (setup checkerSetup) resolveOptionalNodeHandle(handle NodeHandle) (*ast.Node, error) {
	if handle == "" {
		return nil, nil
	}
	return setup.sd.resolveNodeHandle(setup.program, handle)
}

// writerVerbosity mirrors the quickinfo handler: no length and no level is
// Strada's undefined pair, which the node builder reads as a nil context.
func writerVerbosity(maximumLength int32, verbosityLevel *int32) *checker.VerbosityContext {
	if maximumLength <= 0 && verbosityLevel == nil {
		return nil
	}
	vc := &checker.VerbosityContext{MaxTruncationLength: int(maximumLength)}
	if verbosityLevel != nil && *verbosityLevel > 0 {
		vc.Level = int(*verbosityLevel)
	}
	return vc
}

func writeDisplayPartsResponse(vc *checker.VerbosityContext, write func(printer.EmitTextWriter)) *WriteDisplayPartsResponse {
	resp := &WriteDisplayPartsResponse{Parts: displayParts(ls.StockDisplayParts(write))}
	if resp.Parts == nil {
		resp.Parts = []DisplayPartResponse{}
	}
	if vc != nil {
		resp.CanIncreaseExpansionDepth = vc.CanIncreaseVerbosity
		resp.Truncated = vc.Truncated
	}
	return resp
}

// localSymbolOfExported is the binder's module-local symbol of an exported
// declaration of symbol (Strada's node.localSymbol), the symbol itself when no
// declaration has one. Stock's symbol display names that local, whose
// ExportValue-only flags print the name as text.
func localSymbolOfExported(symbol *ast.Symbol) *ast.Symbol {
	for _, decl := range symbol.Declarations() {
		if local := decl.LocalSymbol(); local != nil {
			return local
		}
	}
	return symbol
}

func (s *Session) handleWriteType(ctx context.Context, params *WriteTypeParams) (*WriteDisplayPartsResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()
	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return nil, err
	}
	enclosing, err := setup.resolveOptionalNodeHandle(params.Location)
	if err != nil {
		return nil, err
	}
	vc := writerVerbosity(params.MaximumLength, params.VerbosityLevel)
	return writeDisplayPartsResponse(vc, func(w printer.EmitTextWriter) {
		setup.checker.WriteType(t, enclosing, checker.TypeFormatFlags(params.Flags), vc, w)
	}), nil
}

func (s *Session) handleWriteSignature(ctx context.Context, params *WriteSignatureParams) (*WriteDisplayPartsResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()
	sig, err := setup.resolveSignatureHandle(params.Signature)
	if err != nil {
		return nil, err
	}
	enclosing, err := setup.resolveOptionalNodeHandle(params.Location)
	if err != nil {
		return nil, err
	}
	vc := writerVerbosity(params.MaximumLength, params.VerbosityLevel)
	return writeDisplayPartsResponse(vc, func(w printer.EmitTextWriter) {
		setup.checker.WriteSignature(sig, enclosing, checker.TypeFormatFlags(params.Flags), checker.SignatureKind(params.Kind), vc, w)
	}), nil
}

func (s *Session) handleWriteSymbol(ctx context.Context, params *WriteSymbolParams) (*WriteDisplayPartsResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()
	symbol, err := setup.resolveSymbolHandle(params.Symbol)
	if err != nil {
		return nil, err
	}
	if params.Local {
		symbol = localSymbolOfExported(symbol)
	}
	enclosing, err := setup.resolveOptionalNodeHandle(params.Location)
	if err != nil {
		return nil, err
	}
	return writeDisplayPartsResponse(nil, func(w printer.EmitTextWriter) {
		setup.checker.WriteSymbol(symbol, enclosing, ast.SymbolFlags(params.Meaning), checker.SymbolFormatFlags(params.Flags), w)
	}), nil
}
