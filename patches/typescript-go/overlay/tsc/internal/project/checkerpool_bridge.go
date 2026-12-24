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

// InitialGlobals answers from any checker there is: the errors are the same in
// all of them, so the question neither waits for a pass that holds the query
// slots nor creates a checker beside it. Without one, the query checker it
// creates is the one the next diagnostics use.
func (p *checkerPool) InitialGlobals(ctx context.Context) []*ast.Diagnostic {
	p.mu.Lock()
	for _, c := range append(slices.Clone(p.checkers), p.persistentChecker) {
		if c != nil {
			p.mu.Unlock()
			return c.InitialGlobals()
		}
	}
	p.mu.Unlock()
	c, release := p.GetChecker(ctx, nil)
	defer release()
	return c.InitialGlobals()
}

// ForEachChecker calls back while no checker works: it takes every slot. The
// API's checker comes first and the passes last, the order in which a request
// that holds one of them goes on to need another.
func (p *checkerPool) ForEachChecker(cb func(idx int, c *checker.Checker)) {
	for _, slots := range []chan struct{}{p.persistentSem, p.diagSem, p.passSem, p.querySem} {
		for range cap(slots) {
			slots <- struct{}{}
			defer func() { <-slots }()
		}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	for i, c := range append(slices.Clone(p.checkers), p.persistentChecker) {
		if c != nil {
			cb(i, c)
		}
	}
}

// newTracer records the types and checks of the next checker where the program
// is traced (--generateTrace). Each checker writes its own list of types, also
// one that takes the slot of a disposed one.
func (p *checkerPool) newTracer() *checker.Tracer {
	tr := p.program.Tracing()
	if tr == nil {
		return nil
	}
	return checker.NewTracer(tr, tr.NextCheckerIndex())
}
