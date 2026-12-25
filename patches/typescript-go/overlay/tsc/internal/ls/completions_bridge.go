package ls

import (
	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/ls/autoimport"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
)

// AutoImportModule is the module of an auto-import candidate as stock's
// completion pipeline sees it.
type AutoImportModule struct {
	// FileName is the module file stock's export map keys the export by
	// (CompletionEntryData.fileName); "" for an ambient module.
	FileName tspath.RootedFilePath
	// AmbientName names the ambient module when FileName is ""
	// (CompletionEntryData.ambientModuleName).
	AmbientName string
	// ExportName is the export's own name in the module, "default" or "export="
	// where the entry shows a local one (CompletionEntryData.exportName).
	ExportName string
	// path is that of FileName.
	path   tspath.PathKey
	export *autoimport.Export
}

// DeclaredInAny reports whether matches holds for a file that declares the
// module: the module file, or one of those that declare the ambient module. The
// project and several packages can declare the same one.
func (m *AutoImportModule) DeclaredInAny(matches func(tspath.PathKey) bool) bool {
	if m.FileName != "" {
		return matches(m.path)
	}
	for path := range m.export.Paths() {
		if matches(path) {
			return true
		}
	}
	return false
}

func (l *LanguageService) autoImportModule(e *autoimport.Export) AutoImportModule {
	if fileName := l.stockModuleFileName(e); fileName != "" {
		return AutoImportModule{FileName: fileName, ExportName: e.ExportName, path: l.CaseSensitivity().PathKey(fileName.AsPath())}
	}
	return AutoImportModule{AmbientName: e.AmbientModuleName(), ExportName: e.ExportName, export: e}
}

// stockModuleFileName is the module file stock's export map keys an
// auto-import export by (stock CompletionEntryData.fileName). tsgo records the
// exports of a bare-name module augmentation (`declare module "express"`
// inside a module file) as an ambient module of that name with no file; stock
// merges them into the augmented module, so its entry names the file the
// augmentation resolves to. Without that file the entry is not resolvable by
// stock's completion-details path (issue #85).
// When several files of the program augment the module, the one with the lowest
// path answers, whichever the registry found first.
func (l *LanguageService) stockModuleFileName(e *autoimport.Export) tspath.RootedFilePath {
	name := e.AmbientModuleName()
	if e.ModuleFileName != "" || name == "" {
		return e.ModuleFileName
	}
	program := l.GetProgram()
	var fileName tspath.RootedFilePath
	var augmentedIn tspath.PathKey
	for path := range e.Paths() {
		file := program.GetSourceFileByPath(path)
		if file == nil || (fileName != "" && augmentedIn < path) {
			continue
		}
		for _, augmentation := range file.ModuleAugmentations {
			if augmentation.Text() != name {
				continue
			}
			resolved := program.GetResolvedModule(file, name, program.GetModeForUsageLocation(file, augmentation))
			if resolved.IsResolved() {
				fileName, augmentedIn = resolved.ResolvedFileName, path
				break
			}
		}
	}
	return fileName
}

// textBefore is the text up to the position. A client whose text is ahead of
// this one asks behind the end: as in stock, no word and no dot ends there.
// Ledger(tsgo-completion-behind-the-end) — README behavior table row.
func textBefore(file *ast.SourceFile, position int) string {
	if position > len(file.Text()) {
		return ""
	}
	return file.Text()[:position]
}
