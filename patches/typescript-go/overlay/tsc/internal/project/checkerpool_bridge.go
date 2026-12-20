package project

import (
	"context"
	"slices"

	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/checker"
)

// QueryCheckerSlots returns the number of query checker slots (MaxCheckers-1).
// compiler.Program's whole-program diagnostics pass shards files into at most
// this many deterministic groups so no slot ever serves two groups (issue #42).
func (p *checkerPool) QueryCheckerSlots() int {
	return p.opts.MaxCheckers - 1
}

// LeasePassCheckers leases one distinct query checker per file group for
// compiler.Program's whole-program diagnostics pass, which keeps all of them
// until every group has finished (issue #51).
//
// Holding several slots while waiting for more is safe only for one holder at
// a time, so the leases are taken as one step under passSem: a pass between its
// first and last lease waits only on single-slot leases and on passes that
// already hold all of theirs, and both release. Two passes on one pool used to
// each take part of the slots and wait for the rest forever — the `tsc --build`
// hang, where the build-mode prefetch and emitBuildInfo checked the same
// program.
//
// The leases are query checkers whatever the context's lifetime or request:
// the diagnostics and API lifetimes have one slot each, which a pass of two or
// more groups would wait on for itself, and request affinity would hand every
// group of a request the same checker.
//
// Each group's files are recorded as affine to its checker, so the per-file
// diagnostic RPCs after the pass (build-mode getDiagnosticsBatch, declaration
// emit) reacquire the warm checker instead of re-resolving every file on a
// cold one (~1.5s on elk's app project). Affinity never decides which checker
// checks which file during the pass, so determinism is unaffected.
func (p *checkerPool) LeasePassCheckers(ctx context.Context, groups [][]*ast.SourceFile) ([]*checker.Checker, func()) {
	checkers := make([]*checker.Checker, len(groups))
	releases := make([]func(), len(groups))
	p.passSem <- struct{}{}
	for g := range groups {
		checkers[g], releases[g] = p.getQueryChecker(ctx, "", nil)
	}
	<-p.passSem

	p.mu.Lock()
	for g, files := range groups {
		index := slices.Index(p.checkers, checkers[g])
		for _, file := range files {
			p.fileAssociations[file] = index
		}
	}
	p.mu.Unlock()

	return checkers, func() {
		for _, release := range releases {
			release()
		}
	}
}
