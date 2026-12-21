package project

import (
	"context"
	"testing"
	"testing/synctest"

	"github.com/microsoft/TypeScript/tsc/internal/bundled"
	"github.com/microsoft/TypeScript/tsc/internal/compiler"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/tsoptions"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs/vfstest"
)

// The strided whole-program pass holds one query checker per group until
// every group has finished (issue #51), so its leases must never interleave
// with another pass's: two passes that each hold part of the pool and wait for
// the rest never finish. That is the `tsc --build` hang, where the build-mode
// prefetch and emitBuildInfo's own pass ran on the same program.
//
// synctest makes both the interleaving and the verdict deterministic: the
// queued slot requests are ordered through the query semaphore's FIFO
// (single-threaded passes issue their group leases one after another), and a
// deadlock is the bubble's "all goroutines are blocked" panic, not a timeout.
func newPassTestProgram(t *testing.T, create func(*compiler.Program) compiler.CheckerPool) *compiler.Program {
	t.Helper()
	files := map[string]any{
		"/src/a.ts": "export const a: number = 1;",
		"/src/b.ts": "export const b: string = 'b';",
	}
	fs := bundled.WrapFS(vfstest.FromMap(files, tspath.CaseInsensitive))
	program, err := compiler.NewProgram(t.Context(), compiler.ProgramOptions{
		Config: tsoptions.NewParsedCommandLine(
			&core.CompilerOptions{NoLib: core.TSTrue},
			[]tspath.RootedFilePath{"/src/a.ts", "/src/b.ts"},
			nil,
			"/src",
			fs.CaseSensitivity(),
		),
		Host:              compiler.NewCompilerHost(fs, bundled.LibPath(), nil, nil, nil),
		SingleThreaded:    core.TSTrue,
		CreateCheckerPool: create,
	})
	if err != nil {
		t.Fatal(err)
	}
	return program
}

func TestWholeProgramPassesOnOnePoolDoNotDeadlock(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		var pool *checkerPool
		program := newPassTestProgram(t, func(p *compiler.Program) compiler.CheckerPool {
			pool = newTestCheckerPool(p, CheckerPoolOptions{MaxCheckers: 3}) // two query slots
			return pool
		})
		ctx := context.Background()
		files := program.GetSourceFiles()

		// Hold both query slots so the passes queue on the semaphore.
		_, releaseFirst := pool.GetChecker(ctx, nil)
		_, releaseSecond := pool.GetChecker(ctx, nil)

		pass := func(done chan<- struct{}) {
			program.GetSemanticDiagnosticsForIncremental(ctx, files)
			close(done)
		}
		doneA, doneB := make(chan struct{}), make(chan struct{})
		go pass(doneA)
		synctest.Wait()
		go pass(doneB)
		synctest.Wait()

		// Without lease atomicity: the first slot goes to A's first group, whose
		// second lease then queues behind B's first; the second slot goes to B.
		releaseFirst()
		synctest.Wait()
		releaseSecond()
		<-doneA
		<-doneB
	})
}

// A whole-program pass reached with the diagnostics lifetime (the API's
// getSuggestionDiagnostics without a file) used to lease every group from the
// single diagnostics slot: the second group waited for the first group's
// deferred release, i.e. for itself.
func TestWholeProgramPassUnderDiagnosticsLifetimeDoesNotDeadlock(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		program := newPassTestProgram(t, func(p *compiler.Program) compiler.CheckerPool {
			return newTestCheckerPool(p, CheckerPoolOptions{MaxCheckers: 3})
		})
		ctx := core.WithCheckerLifetime(context.Background(), core.CheckerLifetimeDiagnostics)
		program.GetSuggestionDiagnostics(ctx, nil)
	})
}
