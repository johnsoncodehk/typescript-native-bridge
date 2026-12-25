package api

import (
	"context"

	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/compiler"
)

// FileDiagnosticsBatchEntry pairs one program file with its semantic diagnostics.
type FileDiagnosticsBatchEntry struct {
	FileName string                `json:"fileName"`
	Semantic []*DiagnosticResponse `json:"semantic" nonnil:"true"`
}

// handleGetDiagnosticsBatch returns the semantic diagnostics of the files, or of
// all files if there are none, in one response. It is for a builder, which knows
// which files it needs next and would ask for them one after another: here the
// checkers share them. Each entry is computed as handleGetSemanticDiagnostics does
// for one file, which finds the file checked.
func (s *Session) handleGetDiagnosticsBatch(ctx context.Context, params *GetDiagnosticsParams) ([]*FileDiagnosticsBatchEntry, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}

	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}

	files := program.GetSourceFiles()
	if params.Files != nil {
		files = make([]*ast.SourceFile, len(params.Files))
		for i := range params.Files {
			if files[i], err = s.resolveOptionalSourceFile(program, &params.Files[i]); err != nil {
				return nil, err
			}
		}
	}

	getter := (*compiler.Program).GetSemanticDiagnostics
	if params.FromBuildInfo {
		getter = sd.semanticDiagnosticsFromBuildInfo
	}
	if incrementalProgram := sd.getIncrementalProgram(program); params.FromBuildInfo && incrementalProgram != nil {
		// It checks what differs from the build info.
		incrementalProgram.GetSemanticDiagnostics(ctx, nil)
	} else if len(files) == len(program.GetSourceFiles()) {
		// Join the prefetched pass, whose result emitBuildInfo uses, too.
		sd.fullSemanticPass(ctx, program)
	} else {
		program.GetSemanticDiagnosticsForIncremental(ctx, files)
	}

	entries := make([]*FileDiagnosticsBatchEntry, len(files))
	for i, file := range files {
		semantic := getter(program, ctx, file)
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		entries[i] = &FileDiagnosticsBatchEntry{FileName: string(file.FileName()), Semantic: NewDiagnosticResponses(semantic)}
	}
	return entries, nil
}

// handleGetFileProgramDiagnostics returns the program's own diagnostics that
// have a place in one of its files (a reference to a missing file). The semantic
// diagnostics of the file contain them too; a builder keeps the two apart.
func (s *Session) handleGetFileProgramDiagnostics(ctx context.Context, params *GetProjectDiagnosticsParams) ([]*DiagnosticResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}
	var diagnostics []*ast.Diagnostic
	for _, file := range program.GetSourceFiles() {
		diagnostics = append(diagnostics, program.GetIncludeProcessorDiagnostics(file)...)
	}
	return NewDiagnosticResponses(diagnostics), nil
}
