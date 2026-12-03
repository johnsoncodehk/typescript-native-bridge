package ls

import (
	"github.com/microsoft/typescript-go/internal/ls/autoimport"
)

// stockModuleFileName is the module file stock's export map keys an
// auto-import export by (stock CompletionEntryData.fileName). tsgo records the
// exports of a bare-name module augmentation (`declare module "express"`
// inside a module file) as an ambient module of that name with no file; stock
// merges them into the augmented module, so its entry names the file the
// augmentation resolves to. Without that file the entry is not resolvable by
// stock's completion-details path (issue #85).
func (l *LanguageService) stockModuleFileName(e *autoimport.Export) string {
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
