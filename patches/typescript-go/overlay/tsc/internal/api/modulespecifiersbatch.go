package api

import (
	"cmp"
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
	Snapshot SnapshotID          `json:"snapshot"`
	Project  project.Handle      `json:"project"`
	File     *DocumentIdentifier `json:"file"`
	// ResolutionMode is the mode of the imports in File when the program does
	// not have File: the refactorings that move code ask for the file they are
	// about to create.
	ResolutionMode *ResolutionMode   `json:"resolutionMode,omitempty"`
	ModuleSymbols  []SymbolReference `json:"moduleSymbols"`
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

// futureSourceFile is a file the program does not have yet. It imports nothing.
type futureSourceFile struct{ ast.HasFileName }

func (f futureSourceFile) Imports() []*ast.StringLiteralLike { return nil }
func (f futureSourceFile) IsJS() bool                        { return f.FileName().HasJSFileExtension() }

// futureSourceFileHost is the program for a futureSourceFile, whose mode the
// program cannot know.
type futureSourceFileHost struct {
	*compiler.Program
	mode core.ResolutionMode
}

func (h futureSourceFileHost) GetDefaultResolutionModeForFile(ast.HasFileName) core.ResolutionMode {
	return h.mode
}

// importingFile is the file that params ask the specifiers for, and the host
// that answers for it.
func (params *GetModuleSpecifiersBatchParams) importingFile(program *compiler.Program) (modulespecifiers.SourceFileForSpecifierGeneration, modulespecifiers.ModuleSpecifierGenerationHost, error) {
	fileName := params.File.ToFileName(program.BaseDirectory())
	if sourceFile := program.GetSourceFile(fileName); sourceFile != nil {
		return sourceFile, program, nil
	}
	mode, err := parseResolutionMode(params.ResolutionMode)
	if err != nil {
		return nil, nil, err
	}
	file := futureSourceFile{ast.NewHasFileName(fileName, program.CaseSensitivity().PathKey(tspath.RootedPath(fileName)))}
	return file, futureSourceFileHost{program, mode}, nil
}

func computeModuleSpecifiersBatch(
	ctx context.Context,
	program *compiler.Program,
	importingSourceFile modulespecifiers.SourceFileForSpecifierGeneration,
	host modulespecifiers.ModuleSpecifierGenerationHost,
	moduleSymbols []*ast.Symbol,
	preferences modulespecifiers.UserPreferences,
	sd *snapshotData,
	canonicalProject project.Handle,
) (*ModuleSpecifiersBatchResponse, error) {
	chk, done := program.GetTypeChecker(ctx)
	defer done()

	resp := &ModuleSpecifiersBatchResponse{
		Results: make([]*ModuleSpecifiersBatchEntry, 0, len(moduleSymbols)),
	}
	compilerOptions := program.Options()

	unique := slices.Clone(moduleSymbols)
	slices.SortFunc(unique, func(a, b *ast.Symbol) int { return cmp.Compare(SymbolHandle(a), SymbolHandle(b)) })
	unique = slices.Compact(unique)

	for _, moduleSymbol := range unique {
		result := modulespecifiers.GetModuleSpecifiersWithInfo(
			moduleSymbol,
			chk,
			compilerOptions,
			importingSourceFile,
			host,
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
