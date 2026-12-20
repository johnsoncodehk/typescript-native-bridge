package api

import (
	"context"
	"slices"

	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/compiler"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/modulespecifiers"
	"github.com/microsoft/TypeScript/tsc/internal/project"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
)

// ModuleSpecifiersBatchPreferences mirrors JS UserPreferences fields used for
// auto-import module specifier generation.
type ModuleSpecifiersBatchPreferences struct {
	ImportModuleSpecifierPreference   string   `json:"importModuleSpecifierPreference,omitempty"`
	ImportModuleSpecifierEnding       string   `json:"importModuleSpecifierEnding,omitempty"`
	AutoImportSpecifierExcludeRegexes []string `json:"autoImportSpecifierExcludeRegexes,omitempty"`
}

// GetModuleSpecifiersBatchParams are parameters for getModuleSpecifiersBatch.
type GetModuleSpecifiersBatchParams struct {
	Snapshot      SnapshotID          `json:"snapshot"`
	Project       project.Handle      `json:"project"`
	File          *DocumentIdentifier `json:"file"`
	ModuleSymbols []SymbolID          `json:"moduleSymbols"`
	// AllModules resolves specifiers for every module in the program's export
	// map (ModuleSymbols ignored) — the export map stays on the Go side.
	AllModules  bool                              `json:"allModules,omitempty"`
	Preferences *ModuleSpecifiersBatchPreferences `json:"preferences,omitempty"`
}

// ModuleSpecifiersBatchEntry is one module's auto-import specifier candidates.
type ModuleSpecifiersBatchEntry struct {
	ModuleSymbol     *LightSymbolResponse `json:"moduleSymbol"`
	Kind             string               `json:"kind,omitempty"`
	ModuleSpecifiers []string             `json:"moduleSpecifiers"`
}

// ModuleSpecifiersBatchResponse is the batch auto-import specifier result.
type ModuleSpecifiersBatchResponse struct {
	Results []*ModuleSpecifiersBatchEntry `json:"results"`
}

func toModuleSpecifiersUserPreferences(p *ModuleSpecifiersBatchPreferences) modulespecifiers.UserPreferences {
	if p == nil {
		return modulespecifiers.UserPreferences{}
	}
	return modulespecifiers.UserPreferences{
		ImportModuleSpecifierPreference:   modulespecifiers.ImportModuleSpecifierPreference(p.ImportModuleSpecifierPreference),
		ImportModuleSpecifierEnding:       modulespecifiers.ImportModuleSpecifierEndingPreference(p.ImportModuleSpecifierEnding),
		AutoImportSpecifierExcludeRegexes: p.AutoImportSpecifierExcludeRegexes,
	}
}

func resultKindWire(k modulespecifiers.ResultKind) string {
	switch k {
	case modulespecifiers.ResultKindAmbient:
		return "ambient"
	case modulespecifiers.ResultKindNodeModules:
		return "node_modules"
	case modulespecifiers.ResultKindPaths:
		return "paths"
	case modulespecifiers.ResultKindRedirect:
		return "redirect"
	case modulespecifiers.ResultKindRelative:
		return "relative"
	default:
		return ""
	}
}

func computeModuleSpecifiersBatch(
	ctx context.Context,
	program *compiler.Program,
	importingSourceFile *ast.SourceFile,
	moduleSymbolIDs []SymbolID,
	preferences modulespecifiers.UserPreferences,
	sd *snapshotData,
	canonicalProject project.Handle,
) (*ModuleSpecifiersBatchResponse, error) {
	chk, done := program.GetTypeChecker(ctx)
	defer done()

	resp := &ModuleSpecifiersBatchResponse{
		Results: make([]*ModuleSpecifiersBatchEntry, 0, len(moduleSymbolIDs)),
	}
	compilerOptions := program.Options()

	unique := slices.Clone(moduleSymbolIDs)
	slices.Sort(unique)
	unique = slices.Compact(unique)

	for _, symID := range unique {
		moduleSymbol, err := sd.resolveSymbolHandle(symID)
		if err != nil || moduleSymbol == nil {
			continue
		}
		result := modulespecifiers.GetModuleSpecifiersWithInfo(
			moduleSymbol,
			chk,
			compilerOptions,
			importingSourceFile,
			program,
			preferences,
			modulespecifiers.ModuleSpecifierOptions{},
			true, /* forAutoImport */
		)
		resp.Results = append(resp.Results, &ModuleSpecifiersBatchEntry{
			ModuleSymbol:     sd.newLightSymbolResponse(moduleSymbol, canonicalProject),
			Kind:             resultKindWire(result.Kind),
			ModuleSpecifiers: core.Map(result.Specifiers, func(s tspath.ModuleSpecifier) string { return string(s) }),
		})
	}
	return resp, nil
}
