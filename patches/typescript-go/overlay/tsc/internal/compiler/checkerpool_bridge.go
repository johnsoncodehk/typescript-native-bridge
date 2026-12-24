package compiler

import (
	"context"

	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/checker"
)

// passCheckerPool is what the strided whole-program pass
// (collectCheckerDiagnosticsFromFiles) and GetGlobalDiagnostics need from an
// external checker pool. The project pool is the only one; a pool without it
// fails their type assertion instead of getting some other answer.
type passCheckerPool interface {
	CheckerPool
	// QueryCheckerSlots bounds the number of groups: each group holds its own
	// query checker for the whole pass.
	QueryCheckerSlots() int
	// LeasePassCheckers leases one distinct checker per file group in a
	// single step and returns them with one release for all of them.
	LeasePassCheckers(ctx context.Context, groups [][]*ast.SourceFile) ([]*checker.Checker, func())
	// InitialGlobals returns the errors without a file that every checker of the
	// program has as soon as it is created (checker.InitialGlobals).
	InitialGlobals(ctx context.Context) []*ast.Diagnostic
}
