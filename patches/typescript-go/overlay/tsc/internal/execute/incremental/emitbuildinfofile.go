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

// SetHasEmitDiagnostics records for the build info of a program that is not
// incremental whether the emit of a file had errors. Emit records that itself; a
// host that emitted file by file has to say it.
func (p *Program) SetHasEmitDiagnostics(has bool) {
	p.snapshot.hasEmitDiagnostics = has
}

// SetHasSemanticErrors records for the build info of a program that is not
// incremental whether a file has errors of its types, and reports whether the
// build info can be written without a check of the files: also if the caller does
// not know (nil) when the program itself has errors, which are said first.
func (p *Program) SetHasSemanticErrors(ctx context.Context, has *bool) bool {
	p.panicIfNoProgram("SetHasSemanticErrors")
	p.ensureHasErrorsForState(ctx, p.program)
	if p.snapshot.hasErrors.IsTrue() {
		return true
	}
	if has == nil {
		p.snapshot.hasErrors = core.TSUnknown
		return false
	}
	p.snapshot.hasSemanticErrors = *has
	return true
}

// EmitForHost emits file for a host that asks file by file and writes the
// outputs itself (the JS solution builder, whose own state starts empty in every
// process). Like Emit it hands over what is pending of the file only, and no
// declaration file of a composite project that did not change: a rewritten one
// would have the projects that reference this one built again. A forced build
// gets every output. It records in the build state what Emit records: what of
// the file is not pending anymore, the signature of its declarations and the
// errors of its emit.
//
// Without a file it emits the program, for a builder that does not keep track of
// what is pending: each file has every output, also one that is not pending.
func (p *Program) EmitForHost(ctx context.Context, file *ast.SourceFile, options compiler.EmitOptions, force bool) *compiler.EmitResult {
	p.panicIfNoProgram("EmitForHost")
	collectAllAffectedFiles(ctx, p)
	if ctx.Err() != nil {
		return nil
	}
	if file != nil {
		result, record := p.emitFileForHost(ctx, file, options, false, force)
		if ctx.Err() != nil {
			return nil
		}
		record()
		return result
	}

	if !options.ForceEmit {
		// With an error and noEmitOnError nothing is emitted, and all stays pending.
		if result := compiler.HandleNoEmitOptions(ctx, p, nil, nil); result != nil || ctx.Err() != nil {
			return result
		}
	}
	files := p.program.GetSourceFiles()
	results := make([]*compiler.EmitResult, len(files))
	records := make([]func(), len(files))
	wg := core.NewWorkGroup(core.WorkGroupConcurrency(p.program.SingleThreaded()))
	for i, file := range files {
		wg.Queue(func() {
			results[i], records[i] = p.emitFileForHost(ctx, file, options, true, force)
		})
	}
	wg.RunAndWait()
	if ctx.Err() != nil {
		return nil
	}
	for _, record := range records {
		record()
	}
	return compiler.CombineEmitResults(results)
}

// emitFileForHost also gives what is to be recorded in the build state, which is not safe to do for two files at once.
func (p *Program) emitFileForHost(ctx context.Context, file *ast.SourceFile, options compiler.EmitOptions, everyOutput bool, force bool) (*compiler.EmitResult, func()) {
	path := file.PathKey()
	emitKind := GetFileEmitKind(p.snapshot.options)
	pending, _ := p.snapshot.affectedFilesPendingEmit.Load(path)
	// The errors of an emit are not kept for the host: it is told by the emit.
	if _, hasErrors := p.snapshot.emitDiagnosticsPerFile.Load(path); !everyOutput && !force && !hasErrors {
		emitKind = pending
	}
	switch options.EmitOnly {
	case compiler.EmitOnlyJs:
		emitKind &= FileEmitKindAllJs
	case compiler.EmitOnlyDts:
		emitKind &= FileEmitKindAllDts
	}
	switch js, dts := emitKind&FileEmitKindAllJs != 0, emitKind&FileEmitKindAllDts != 0; {
	case js && dts:
		options.EmitOnly = compiler.EmitAll
	case js:
		options.EmitOnly = compiler.EmitOnlyJs
	case dts:
		options.EmitOnly = compiler.EmitOnlyDts
	default:
		return &compiler.EmitResult{}, func() {}
	}

	options.TargetSourceFiles = []*ast.SourceFile{file}
	handler := &emitFilesHandler{ctx: ctx, program: p}
	recorded := handler.getEmitOptions(options)
	if force {
		recordedWriteFile := recorded.WriteFile
		recorded.WriteFile = func(fileName tspath.RootedFilePath, text string, data *compiler.WriteFileData) error {
			err := recordedWriteFile(fileName, text, data)
			if data.SkippedDtsWrite {
				data.SkippedDtsWrite = false
				err = options.WriteFile(fileName, text, data)
			}
			return err
		}
	}
	result := p.program.Emit(ctx, recorded)

	return result, func() {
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
		if pending := getPendingEmitKind(pending, emitKind); pending == FileEmitKindNone {
			p.snapshot.affectedFilesPendingEmit.Delete(path)
		} else {
			p.snapshot.affectedFilesPendingEmit.Store(path, pending)
		}
		if result != nil && len(result.Diagnostics) != 0 {
			p.snapshot.emitDiagnosticsPerFile.Store(path, &DiagnosticsOrBuildInfoDiagnosticsWithFileName{diagnostics: result.Diagnostics})
		}
	}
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
