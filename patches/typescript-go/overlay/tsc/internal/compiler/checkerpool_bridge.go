package compiler

import (
	"context"
	"slices"
	"sync"

	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/checker"
)

// passCheckerPool is what the whole-program pass
// (collectCheckerDiagnosticsFromFiles), GetGlobalDiagnostics and the counts of a
// program need from an external checker pool. The project pool is the only one; a pool without it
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
	// ForEachChecker calls back for every checker there is, one after the other.
	ForEachChecker(cb func(idx int, c *checker.Checker))
}

// passGroups shares out the files that are to be checked over at most count
// checkers, as indices into files. Every checker works out for itself the types
// that its files use, and files that stand together in a program, mostly those of
// one folder, use the same ones: each group is a run of neighbours, and the runs
// have about the same weight.
//
// TypeScript 7's own `tsc` puts files together by their imports
// (getCheckerAssociationsInOrder). That took more CPU time in each of eleven
// projects, from 1 % more in VS Code to 21 % more in Element Plus.
func (p *Program) passGroups(files []*ast.SourceFile, count int) [][]int {
	weights := make([]int, len(files))
	total := 0
	for i, file := range files {
		if !p.SkipTypeChecking(file, false) {
			weights[i] = getCheckerAssociationBaseWeight(file.NodeCount, len(file.Text()))
			total += weights[i]
		}
	}
	groups := make([][]int, count)
	before := 0
	for i, weight := range weights {
		if weight > 0 {
			// The run in which the middle of the file lies.
			g := (2*before + weight) * count / (2 * total)
			groups[g] = append(groups[g], i)
			before += weight
		}
	}
	return slices.DeleteFunc(groups, func(group []int) bool { return len(group) == 0 })
}

// GetTypeCheckerForReferences returns a checker that resolves the imports of a file.
// Ledger(tsgo-checker-pool-groups) — README behavior table row.
// The project pool gives a file the checker that it had before, and all files are
// asked for their imports at once. If that counted, the scheduling of goroutines
// would decide which checker checks a file later, when a builder asks file by
// file: up to four checkers made the same types, another number in each run.
func (p *Program) GetTypeCheckerForReferences(ctx context.Context, file *ast.SourceFile) (*checker.Checker, func()) {
	if p.compilerCheckerPool != nil {
		return p.compilerCheckerPool.getCheckerForFileExclusive(ctx, file)
	}
	return p.checkerPool.GetChecker(ctx, nil)
}

// RelationCacheSizes adds up the caches of the program's checkers, as TypeCount
// and the other counts do.
func (p *Program) RelationCacheSizes() (sum checker.RelationCacheSizes) {
	var mu sync.Mutex
	p.ForEachCheckerParallel(func(_ int, c *checker.Checker) {
		sizes := c.GetRelationCacheSizes()
		mu.Lock()
		defer mu.Unlock()
		sum.Assignable += sizes.Assignable
		sum.Identity += sizes.Identity
		sum.Subtype += sizes.Subtype
		sum.StrictSubtype += sizes.StrictSubtype
	})
	return sum
}
