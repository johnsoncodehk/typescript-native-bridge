package api

import (
	"cmp"
	"slices"
	"strings"

	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/compiler"
	"github.com/microsoft/TypeScript/tsc/internal/project"
)

// GetAmbientModulesParams are parameters for the getAmbientModules method.
type GetAmbientModulesParams struct {
	Snapshot SnapshotID     `json:"snapshot"`
	Project  project.Handle `json:"project"`
}

// AmbientModulesResponse is the lightweight ambient-module index for a program.
type AmbientModulesResponse struct {
	Modules []*AmbientModuleResponse `json:"modules"`
}

// AmbientModuleResponse contains only the fields needed by checker
// getAmbientModules and tryFindAmbientModule.
type AmbientModuleResponse struct {
	ModuleName   string               `json:"moduleName"`
	ModuleSymbol *LightSymbolResponse `json:"moduleSymbol"`
}

// computeAmbientModules enumerates ambient modules without constructing a full
// type checker. Builder/referenced-files callers only need merged declaration
// sets (to detect cross-file ambient edges); paying NewChecker here dominated
// Elk cold builds (~700ms) even after stripping export-map work.
func computeAmbientModules(program *compiler.Program, sd *snapshotData, project project.Handle) (*AmbientModulesResponse, error) {
	program.BindSourceFiles()

	byName := make(map[string]*ast.Symbol)
	for _, file := range program.SourceFiles() {
		if file == nil || ast.IsExternalOrCommonJSModule(file) {
			continue
		}
		for _, symbol := range file.Locals.All() {
			if symbol == nil || symbol.Name() == "" || !ast.IsAmbientModuleSymbolName(symbol.Name()) {
				continue
			}
			if containsWildcard(symbol.Name()) {
				continue
			}
			mergeAmbientModule(byName, symbol)
		}
	}

	resp := &AmbientModulesResponse{}
	seen := make(map[*ast.Symbol]bool)
	addModule := func(moduleSymbol *ast.Symbol) {
		if moduleSymbol == nil || moduleSymbol.Name() == "" || seen[moduleSymbol] {
			return
		}
		seen[moduleSymbol] = true
		resp.Modules = append(resp.Modules, &AmbientModuleResponse{
			ModuleName:   moduleSymbol.Name(),
			ModuleSymbol: sd.newLightSymbolResponse(moduleSymbol, project),
		})
	}

	// Go map iteration order varies per run — sort so the wire order is
	// deterministic (same class as moduleexportmap.go; issue #42).
	ambients := make([]*ast.Symbol, 0, len(byName))
	for _, ambient := range byName {
		ambients = append(ambients, ambient)
	}
	slices.SortStableFunc(ambients, func(a, b *ast.Symbol) int {
		return strings.Compare(a.Name(), b.Name())
	})

	for _, ambient := range ambients {
		addModule(ambient)

		// Preserve the node: alias coverage of the previous export-map-backed
		// ambient index without computing any exports.
		raw := strings.Trim(ambient.Name(), `"`)
		var altName string
		if strings.HasPrefix(raw, "node:") {
			altName = `"` + strings.TrimPrefix(raw, "node:") + `"`
		} else {
			altName = `"node:` + raw + `"`
		}
		addModule(byName[altName])
	}

	return resp, nil
}

func mergeAmbientModule(byName map[string]*ast.Symbol, symbol *ast.Symbol) {
	existing := byName[symbol.Name()]
	if existing == nil {
		byName[symbol.Name()] = symbol
		return
	}
	if existing == symbol {
		return
	}

	// Never mutate binder symbols: synthesize a transient merge for the ambient
	// index so later NewChecker can merge originals independently.
	if existing.Flags()&ast.SymbolFlagsTransient == 0 {
		merged := ast.NewSymbol()
		merged.SetFlags(existing.Flags() | ast.SymbolFlagsTransient | symbol.Flags())
		merged.SetName(existing.Name())
		merged.SetDeclarations(append(slices.Clone(existing.Declarations()), symbol.Declarations()...))
		merged.SetValueDeclaration(cmp.Or(existing.ValueDeclaration(), symbol.ValueDeclaration()))
		var extra ast.SymbolExtraArena
		merged.SetMembers(existing.Members(), &extra)
		merged.SetExports(existing.Exports(), &extra)
		merged.SetParent(existing.Parent())
		merged.SetExportSymbol(existing.ExportSymbol(), &extra)
		byName[symbol.Name()] = merged
		return
	}

	existing.SetFlags(existing.Flags() | symbol.Flags())
	existing.SetDeclarations(append(existing.Declarations(), symbol.Declarations()...))
	existing.SetValueDeclaration(cmp.Or(existing.ValueDeclaration(), symbol.ValueDeclaration()))
}
