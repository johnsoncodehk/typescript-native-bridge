package api

import (
	"context"
	"fmt"

	"github.com/microsoft/TypeScript/tsc/internal/ls"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsutil"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/project"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
)

type ResolveCompletionItemParams struct {
	Snapshot    SnapshotID                 `json:"snapshot"`
	Project     project.Handle             `json:"project"`
	Data        lsproto.CompletionItemData `json:"data"`
	Preferences lsutil.UserPreferences     `json:"preferences"`
}

type ResolvedCompletionItemResponse struct {
	Detail      string               `json:"detail"`
	TextChanges []TextChangeResponse `json:"textChanges" nonnil:"true"`
}

type TextChangeResponse struct {
	Start   uint32 `json:"start"`
	Length  uint32 `json:"length"`
	NewText string `json:"newText"`
}

func (s *Session) handleResolveCompletionItem(ctx context.Context, params *ResolveCompletionItemParams) (*ResolvedCompletionItemResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}
	proj := sd.snapshot.ProjectCollection.GetProjectByHandle(params.Project)
	if proj == nil {
		return nil, fmt.Errorf("%w: project %d not found", ErrClientError, params.Project)
	}
	fileName := tspath.RootedFilePath(params.Data.FileName)
	langSvc := ls.NewLanguageService(proj.ID(), program, &requestPrefsHost{Host: sd.snapshot, prefs: params.Preferences}, "")
	sourceFile, position, err := fileAndPosition(program, DocumentIdentifier{FileName: params.Data.FileName}, uint32(params.Data.Position))
	if err != nil {
		return nil, err
	}
	data := params.Data
	data.Position = int32(position)
	item, err := langSvc.ResolveCompletionItem(ctx, &lsproto.CompletionItem{Label: data.Name}, &data, fileName)
	if err != nil {
		return nil, err
	}
	response := &ResolvedCompletionItemResponse{TextChanges: []TextChangeResponse{}}
	if item.Detail != nil {
		response.Detail = *item.Detail
	}
	if item.AdditionalTextEdits != nil {
		response.TextChanges = make([]TextChangeResponse, len(*item.AdditionalTextEdits))
		for i, edit := range *item.AdditionalTextEdits {
			start, length := sd.lspRangeToSpan(sourceFile, edit.Range)
			response.TextChanges[i] = TextChangeResponse{Start: start, Length: length, NewText: edit.NewText}
		}
	}
	return response, nil
}
