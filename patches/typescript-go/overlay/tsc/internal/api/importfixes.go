package api

import (
	"context"
	"errors"
	"fmt"

	"github.com/microsoft/TypeScript/tsc/internal/ls"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsconv"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsutil"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/project"
)

type GetImportFixesParams struct {
	Snapshot    SnapshotID             `json:"snapshot"`
	Project     project.Handle         `json:"project"`
	File        DocumentIdentifier     `json:"file"`
	Position    uint32                 `json:"position"`
	Preferences lsutil.UserPreferences `json:"preferences"`
}

// ImportFixResponse is one import fix as data; the client writes the edit. The
// enums are numbered as stock's (ImportFixKind, ImportKind, AddAsTypeOnly).
type ImportFixResponse struct {
	Kind            lsproto.AutoImportFixKind `json:"kind"`
	Name            string                    `json:"name"`
	ModuleSpecifier string                    `json:"moduleSpecifier"`
	ImportKind      lsproto.ImportKind        `json:"importKind"`
	AddAsTypeOnly   lsproto.AddAsTypeOnly     `json:"addAsTypeOnly"`
	UseRequire      bool                      `json:"useRequire,omitempty"`
	NamespacePrefix string                    `json:"namespacePrefix,omitempty"`
	// ExistingImportEnd is where the module specifier of the import to add to ends.
	ExistingImportEnd uint32 `json:"existingImportEnd,omitempty"`
	OutsideProgram    bool   `json:"outsideProgram,omitempty"`
}

// handleGetImportFixes answers the quick fix for an unresolved name from the
// auto-import registry, which it prepares as a completion does.
func (s *Session) handleGetImportFixes(ctx context.Context, params *GetImportFixesParams) ([]ImportFixResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	fixes, err := importFixesIn(ctx, sd.snapshot, params)
	if errors.Is(err, ls.ErrNeedsAutoImports) {
		requested, projErr := sd.getProject(params.Project)
		if projErr != nil {
			return nil, projErr
		}
		// Ledger(tsgo-autoimport-requested-project) — README behavior table row.
		uri := lsconv.FileNameToDocumentURI(params.File.ToFileName(requested.GetProgram().BaseDirectory()))
		prepared := s.snapshotHost.CloneSnapshotWithAutoImportsForProject(ctx, sd.snapshot, uri, requested.ID(), &params.Preferences, nil)
		if s.projectSession != nil {
			s.projectSession.TryAdoptSnapshotInBackground(sd.snapshot, prepared)
		}
		defer prepared.Deref()
		if err = ctx.Err(); err != nil {
			return nil, err
		}
		fixes, err = importFixesIn(ctx, prepared, params)
	}
	return fixes, err
}

func importFixesIn(ctx context.Context, snapshot *project.Snapshot, params *GetImportFixesParams) ([]ImportFixResponse, error) {
	proj := snapshot.ProjectCollection.GetProjectByHandle(params.Project)
	if proj == nil || proj.GetProgram() == nil {
		return nil, fmt.Errorf("%w: project %d not found", ErrClientError, params.Project)
	}
	program := proj.GetProgram()
	file := program.GetSourceFile(params.File.ToFileName(program.BaseDirectory()))
	if file == nil {
		return nil, fmt.Errorf("%w: source file not found: %v", ErrClientError, params.File)
	}
	positions := file.GetPositionMap()
	langSvc := ls.NewLanguageService(proj.ID(), program, &requestPrefsHost{Host: snapshot, prefs: params.Preferences}, "")
	fixes, err := langSvc.GetImportFixes(ctx, file, positions.UTF16ToUTF8(int(params.Position)))
	if err != nil {
		return nil, err
	}
	result := make([]ImportFixResponse, len(fixes))
	for i, fix := range fixes {
		result[i] = ImportFixResponse{
			Kind:            fix.Kind,
			Name:            fix.Name,
			ModuleSpecifier: fix.ModuleSpecifier,
			ImportKind:      fix.ImportKind,
			AddAsTypeOnly:   fix.AddAsTypeOnly,
			UseRequire:      fix.UseRequire,
			NamespacePrefix: fix.NamespacePrefix,
			OutsideProgram:  fix.OutsideProgram,
		}
		if fix.Kind == lsproto.AutoImportFixKindAddToExisting {
			result[i].ExistingImportEnd = uint32(positions.UTF8ToUTF16(file.Imports()[fix.ImportIndex].End()))
		}
	}
	return result, nil
}
