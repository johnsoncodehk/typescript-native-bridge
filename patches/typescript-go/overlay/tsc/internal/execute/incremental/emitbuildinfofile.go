package incremental

// TNB bridge addition: exposes buildinfo-only emit to the API session
// (internal/api handleEmitBuildInfo) without going through Program.Emit, which
// would also run the JS/d.ts emitters. The stock tsc -b / vue-tsc -b solution
// builder drives buildinfo emit as its own step (BuilderProgram.emitBuildInfo),
// so the bridge needs the same granularity.

import (
	"context"

	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/compiler"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
)

// NewProgramWithOptions is NewProgram with an explicit compiler-options view
// for build-state decisions. The API bridge uses it to layer command-line-only
// flags (--build) over the tsconfig options its programs were parsed with,
// matching how `tsgo -b` merges CLI options into every project config.
func NewProgramWithOptions(program *compiler.Program, oldProgram *Program, host Host, options *core.CompilerOptions) *Program {
	return &Program{
		snapshot: programToSnapshotWithOptions(program, oldProgram, options, false),
		program:  program,
		host:     host,
	}
}

// MarkBuildInfoEmitPending forces the next EmitBuildInfoFile to serialize and
// return the buildinfo even when the incremental state is unchanged from what
// was read back from disk. The stock JS builder owns the emit-pending decision
// (it always rewrites the buildinfo after a build, refreshing its mtime so
// mtime-based up-to-date checks recover); the bridge mirrors that by forcing
// the write when the JS side has already decided one is due.
func (p *Program) MarkBuildInfoEmitPending() {
	p.snapshot.buildInfoEmitPending.Store(true)
}

// SeedSemanticDiagnostics pre-populates the snapshot's per-file semantic
// diagnostics cache with results already computed on the live program during
// this run (the API session's whole-program diagnostics pass). The entries are
// stored in exactly the form collectSemanticDiagnosticsOfAffectedFiles would
// store them (unfiltered checker diagnostics), including the checkPending
// bookkeeping, so a subsequent GetSemanticDiagnostics only has to handle
// affected-files invalidation instead of re-running the full check.
func (p *Program) SeedSemanticDiagnostics(diagnosticsPerFile map[*ast.SourceFile][]*ast.Diagnostic) {
	p.panicIfNoProgram("SeedSemanticDiagnostics")
	for file, diagnostics := range diagnosticsPerFile {
		p.snapshot.semanticDiagnosticsPerFile.Store(file.PathKey(), &DiagnosticsOrBuildInfoDiagnosticsWithFileName{diagnostics: diagnostics})
	}
	if p.snapshot.semanticDiagnosticsPerFile.Size() == len(p.program.GetSourceFiles()) && p.snapshot.checkPending && !p.snapshot.options.NoCheck.IsTrue() {
		p.snapshot.checkPending = false
	}
}

// EmitForHost emits one file for a host that picks the files and writes their
// outputs itself (the JS solution builder), and records in the build state what
// Emit records: that nothing of the file is pending anymore, the signature of
// its declarations and the errors of its emit. Unlike Emit it hands over a
// declaration file that did not change too: the host may want it written because
// it is gone from the disk or the build is a forced one.
func (p *Program) EmitForHost(ctx context.Context, options compiler.EmitOptions) *compiler.EmitResult {
	p.panicIfNoProgram("EmitForHost")
	collectAllAffectedFiles(ctx, p)
	if ctx.Err() != nil {
		return nil
	}

	handler := &emitFilesHandler{ctx: ctx, program: p}
	recorded := handler.getEmitOptions(options)
	recordedWriteFile := recorded.WriteFile
	recorded.WriteFile = func(fileName tspath.RootedFilePath, text string, data *compiler.WriteFileData) error {
		err := recordedWriteFile(fileName, text, data)
		if data.SkippedDtsWrite {
			data.SkippedDtsWrite = false
			err = options.WriteFile(fileName, text, data)
		}
		return err
	}
	result := p.program.Emit(ctx, recorded)
	if ctx.Err() != nil {
		return nil
	}

	emitted := GetFileEmitKind(p.snapshot.options)
	switch options.EmitOnly {
	case compiler.EmitOnlyJs:
		emitted &= FileEmitKindAllJs
	case compiler.EmitOnlyDts:
		emitted &= FileEmitKindAllDts
	}
	for _, file := range options.TargetSourceFiles {
		path := file.PathKey()
		if signature, ok := handler.signatures.Load(path); ok {
			info, _ := p.snapshot.fileInfos.Load(path)
			info.signature = signature
		}
		if signature, ok := handler.emitSignatures.Load(path); ok {
			p.snapshot.emitSignatures.Store(path, signature)
		}
		if declarationFile, ok := handler.latestChangedDtsFiles.Load(path); ok {
			p.snapshot.latestChangedDtsFile = declarationFile
			p.snapshot.hasChangedDtsFile = true
		}
		if pending, ok := p.snapshot.affectedFilesPendingEmit.Load(path); ok {
			if pending = getPendingEmitKind(pending, emitted); pending == FileEmitKindNone {
				p.snapshot.affectedFilesPendingEmit.Delete(path)
			} else {
				p.snapshot.affectedFilesPendingEmit.Store(path, pending)
			}
		}
		if result != nil && len(result.Diagnostics) != 0 {
			p.snapshot.emitDiagnosticsPerFile.Store(path, &DiagnosticsOrBuildInfoDiagnosticsWithFileName{diagnostics: result.Diagnostics})
		}
	}
	return result
}

// MarkNotWritten takes back what EmitForHost recorded about a file the host
// could not write: it is pending again and its declarations are not emitted.
func (p *Program) MarkNotWritten(file *ast.SourceFile) {
	p.snapshot.addFileToAffectedFilesPendingEmit(file.PathKey(), GetFileEmitKind(p.snapshot.options))
	p.snapshot.emitSignatures.Delete(file.PathKey())
}

// EmitBuildInfoFile emits only the .tsbuildinfo for this program, honoring
// options.WriteFile like Emit does. Returns nil when no buildinfo emit is
// pending (the on-disk buildinfo is already current) or the project has no
// buildinfo path.
func (p *Program) EmitBuildInfoFile(ctx context.Context, options compiler.EmitOptions) *compiler.EmitResult {
	p.panicIfNoProgram("EmitBuildInfoFile")
	return p.emitBuildInfo(ctx, options)
}
