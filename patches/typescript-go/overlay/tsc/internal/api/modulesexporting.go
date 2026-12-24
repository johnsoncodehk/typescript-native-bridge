package api

import (
	"context"

	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/checker"
)

// Numbered as stock's ExportKind in services/exportInfoMap.
const (
	exportKindNamed        int32 = 0
	exportKindDefault      int32 = 1
	exportKindExportEquals int32 = 2
)

// ModuleExportingSymbol is a module an import of the symbol can name.
type ModuleExportingSymbol struct {
	// ModuleFileName is absent for `declare module "name"`.
	ModuleFileName string          `json:"moduleFileName,omitempty"`
	ModuleSymbol   *SymbolResponse `json:"moduleSymbol"`
	// Symbol is the export: the symbol asked for, or an alias of it.
	Symbol     *SymbolResponse `json:"symbol"`
	ExportKind int32           `json:"exportKind"`
}

// handleGetModulesExportingSymbol lists the modules that export a symbol, under
// the given name or as what the module itself stands for (default, `export =`).
func (s *Session) handleGetModulesExportingSymbol(ctx context.Context, params *GetMemberInModuleExportsParams) ([]*ModuleExportingSymbol, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	symbol, err := setup.resolveSymbolHandle(params.Symbol)
	if err != nil {
		return nil, err
	}
	target := func(s *ast.Symbol) *ast.Symbol { return setup.checker.GetMergedSymbol(setup.checker.SkipAlias(s)) }
	wanted := target(symbol)

	result := []*ModuleExportingSymbol{}
	add := func(module *ast.Symbol, fileName string) {
		own, kind := getDefaultLikeExport(setup.checker, module)
		named := setup.checker.TryGetMemberInModuleExportsAndProperties(params.Name, module)
		for _, export := range []struct {
			symbol *ast.Symbol
			kind   int32
		}{{own, kind}, {named, exportKindNamed}} {
			if export.symbol == nil || export.kind == exportKindNamed && export.symbol == own || target(export.symbol) != wanted {
				continue
			}
			result = append(result, &ModuleExportingSymbol{
				ModuleFileName: fileName,
				ModuleSymbol:   setup.newSymbolResponse(module),
				Symbol:         setup.newSymbolResponse(export.symbol),
				ExportKind:     export.kind,
			})
		}
	}
	for _, module := range setup.checker.GetAmbientModules() {
		add(module, "")
	}
	for _, file := range setup.program.SourceFiles() {
		if ast.IsExternalOrCommonJSModule(file) {
			add(setup.checker.GetMergedSymbol(file.Symbol), file.FileName().AsString())
		}
	}
	return result, nil
}

// getDefaultLikeExport returns the default export of a module or its `export =`.
func getDefaultLikeExport(c *checker.Checker, module *ast.Symbol) (*ast.Symbol, int32) {
	exportEquals := c.ResolveExternalModuleSymbol(module)
	if symbol := c.TryGetMemberInModuleExports(ast.InternalSymbolNameDefault, exportEquals); symbol != nil {
		return symbol, exportKindDefault
	}
	if exportEquals != module {
		return exportEquals, exportKindExportEquals
	}
	return nil, exportKindNamed
}
