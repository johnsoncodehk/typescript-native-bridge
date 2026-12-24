package ls

import (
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
	// DeclaringPath is the file stock's package.json filter and program
	// coverage judge the candidate by: the module file, or the file that
	// declares the ambient module.
	DeclaringPath tspath.PathKey
	// ExportName is the export's own name in the module, "default" or "export="
	// where the entry shows a local one (CompletionEntryData.exportName).
	ExportName string
}

func (l *LanguageService) autoImportModule(e *autoimport.Export) AutoImportModule {
	if fileName := l.stockModuleFileName(e); fileName != "" {
		return AutoImportModule{FileName: fileName, DeclaringPath: l.CaseSensitivity().PathKey(fileName.AsPath()), ExportName: e.ExportName}
	}
	return AutoImportModule{AmbientName: e.AmbientModuleName(), DeclaringPath: e.Path, ExportName: e.ExportName}
}

// stockModuleFileName is the module file stock's export map keys an
// auto-import export by (stock CompletionEntryData.fileName). tsgo records the
// exports of a bare-name module augmentation (`declare module "express"`
// inside a module file) as an ambient module of that name with no file; stock
// merges them into the augmented module, so its entry names the file the
// augmentation resolves to. Without that file the entry is not resolvable by
// stock's completion-details path (issue #85).
func (l *LanguageService) stockModuleFileName(e *autoimport.Export) tspath.RootedFilePath {
	name := e.AmbientModuleName()
	if e.ModuleFileName != "" || name == "" {
		return e.ModuleFileName
	}
	program := l.GetProgram()
	file := program.GetSourceFileByPath(e.Path)
	if file == nil {
		return ""
	}
	for _, augmentation := range file.ModuleAugmentations {
		if augmentation.Text() != name {
			continue
		}
		resolved := program.GetResolvedModule(file, name, program.GetModeForUsageLocation(file, augmentation))
		if resolved.IsResolved() {
			return resolved.ResolvedFileName
		}
	}
	return ""
}
