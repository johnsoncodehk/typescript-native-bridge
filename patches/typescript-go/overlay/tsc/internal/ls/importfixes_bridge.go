package ls

import (
	"context"
	"reflect"
	"slices"

	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/astnav"
	"github.com/microsoft/TypeScript/tsc/internal/diagnostics"
	"github.com/microsoft/TypeScript/tsc/internal/ls/autoimport"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsutil"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
)

// ImportFix is an import that resolves a name, as TypeScript 7's quick fix
// finds it.
type ImportFix struct {
	*autoimport.Fix
	// NamespacePrefix qualifies the name: the namespace import that is there, or
	// the name to bind with `import x = require()`.
	NamespacePrefix string
	// OutsideProgram says that the program does not have the module yet.
	OutsideProgram bool
}

// GetImportFixes returns the import fixes for the unresolved name at pos, the
// preferred one first. It needs a registry prepared for file.
func (l *LanguageService) GetImportFixes(ctx context.Context, file *ast.SourceFile, pos int) ([]ImportFix, error) {
	program := l.GetProgram()
	ch, done := program.GetTypeChecker(ctx)
	defer done()
	infos, err := getFixInfos(ch, &CodeFixContext{SourceFile: file, Program: program, LS: l}, diagnostics.Cannot_find_name_0.Code(), pos)
	if err != nil {
		return nil, err
	}
	meaning := getMeaningFromLocation(astnav.GetTokenAtPosition(file, pos))
	view := l.getCurrentAutoImportView(file, ch)
	fixes := make([]ImportFix, 0, len(infos))
	for _, info := range infos {
		// Ledger(tsgo-import-fix-meaning) — README behavior table row.
		if !info.export.IsUnresolvedAlias() && !symbolFlagsHaveMeaning(info.export.Flags, meaning) {
			continue
		}
		fix := ImportFix{Fix: info.fix, NamespacePrefix: info.fix.NamespacePrefix, OutsideProgram: !view.InProgram(info.export)}
		// Ledger(tsgo-import-fix-require-member) — README behavior table row.
		if fix.Kind == lsproto.AutoImportFixKindAddNew && fix.ImportKind == lsproto.ImportKindCommonJS && !info.export.IsRenameable() {
			fix.NamespacePrefix = namespaceNameOf(info.export, view)
		}
		// TypeScript 7 gives the same action once: ProvideCodeActions
		// (codeactions.go) drops a later one by CodeAction.Compare. The bridge
		// takes the fixes before they are made into actions, so it does that here.
		// The registry has a module twice when a file of the project and a package
		// both provide it.
		if i := slices.IndexFunc(fixes, fix.writesSameImport); i >= 0 {
			fixes[i].OutsideProgram = fixes[i].OutsideProgram && fix.OutsideProgram
			continue
		}
		fixes = append(fixes, fix)
	}
	return fixes, nil
}

func (f ImportFix) writesSameImport(other ImportFix) bool {
	return f.NamespacePrefix == other.NamespacePrefix && reflect.DeepEqual(f.AutoImportFix, other.AutoImportFix)
}

// namespaceNameOf names the module of a member: what its `export =` is called,
// or the module itself.
func namespaceNameOf(member *autoimport.Export, view *autoimport.View) string {
	for _, e := range view.SearchByExportID(autoimport.ExportID{ModuleID: member.ModuleID, ExportName: ast.InternalSymbolNameExportEquals}) {
		return e.Name()
	}
	moduleName := member.AmbientModuleName()
	if moduleName == "" {
		moduleName = member.ModuleFileName.AsString()
	}
	return lsutil.ModuleSpecifierToValidIdentifier(moduleName, false /*forceCapitalize*/)
}
