package ls

// Requests about a file and not about a place in one, for the NAPI bridge.

import (
	"context"

	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/collections"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
)

// FileReferencesForAPI mirrors Strada's getReferencesForFileName for a module,
// and says whether file is one. References to the others are among the reasons
// for which the program has them.
func (l *LanguageService) FileReferencesForAPI(ctx context.Context, file *ast.SourceFile) ([]*ReferenceEntryPayload, bool) {
	c, done := l.program.GetTypeChecker(ctx)
	defer done()
	if file.Symbol == nil {
		return nil, false
	}
	sourceFiles := l.program.GetSourceFiles()
	fileNames := collections.NewSetWithSizeHint[tspath.RootedFilePath](len(sourceFiles))
	for _, sourceFile := range sourceFiles {
		fileNames.Add(sourceFile.FileName())
	}
	var out []*ReferenceEntryPayload
	for _, symbol := range l.getReferencedSymbolsForModule(c, l.program, file.Symbol, false /*excludeImportTypeOfExportEquals*/, sourceFiles, fileNames) {
		out = append(out, core.Map(symbol.references, func(entry *ReferenceEntry) *ReferenceEntryPayload { return referenceEntryForAPI(entry, nil) })...)
	}
	return out, true
}

// RenamedImport is an import that can need another path when a file is renamed.
// Target is the file of the module that it leads to, if there is one.
type RenamedImport struct {
	Specifier *ast.Node
	Target    *ast.SourceFile
}

// RenamedImportsForAPI returns the files where the new name of a file or folder
// can change something, with the imports that it can change. Which path an import
// gets then is up to Strada's getEditsForFileRename.
//
// These are the files that move, with all of their imports, and those with a
// reference or an import that leads to a file that moves or that names a file
// under oldPath. An import that leads to no module may have led to such a file
// before that got its new name, and only a resolver can say where it was looked for.
// TypeScript 6 leaves one with a bare name alone when no file has its new name yet.
func (l *LanguageService) RenamedImportsForAPI(ctx context.Context, moved []tspath.RootedFilePath, oldPath tspath.RootedPath) map[*ast.SourceFile][]RenamedImport {
	c, done := l.program.GetTypeChecker(ctx)
	defer done()
	var movedFiles collections.Set[*ast.SourceFile]
	for _, fileName := range moved {
		movedFiles.Add(l.program.GetSourceFile(fileName))
	}
	isRenamed := func(fileName tspath.RootedFilePath) bool {
		return l.CaseSensitivity().ContainsPath(tspath.RootedDirectoryPathFromPath(oldPath), fileName.AsPath())
	}
	hasMoved := core.Some(moved, func(fileName tspath.RootedFilePath) bool { return !isRenamed(fileName) })
	canChange := func(file *ast.SourceFile, specifier *ast.Node) bool {
		resolved := l.program.GetResolvedModuleFromModuleSpecifier(file, specifier)
		if !resolved.IsResolved() {
			return hasMoved || tspath.IsExternalModuleNameRelative(specifier.Text())
		}
		if target := l.program.GetSourceFileForResolvedModule(resolved); target != nil && (movedFiles.Has(target) || ast.IsExternalOrCommonJSModule(target) || ast.IsJsonSourceFile(target)) {
			return movedFiles.Has(target)
		}
		return isRenamed(resolved.ResolvedFileName) || !resolved.IsExternalLibraryImport && (hasMoved || tspath.IsExternalModuleNameRelative(specifier.Text()))
	}
	out := make(map[*ast.SourceFile][]RenamedImport)
	for _, file := range l.program.GetSourceFiles() {
		isMoved := movedFiles.Has(file)
		if isMoved || core.Some(file.ReferencedFiles, func(ref *ast.FileReference) bool {
			target := l.program.GetSourceFileFromReference(file, ref)
			return target != nil && movedFiles.Has(target) || isRenamed(file.FileName().Directory().ResolveFile(ref.FileName))
		}) {
			out[file] = nil
		}
		for _, specifier := range file.Imports() {
			if !isMoved && !canChange(file, specifier) {
				continue
			}
			symbol := c.GetSymbolAtLocation(specifier)
			if isAmbientModuleSymbol(symbol) {
				continue
			}
			renamed := RenamedImport{Specifier: specifier}
			if symbol != nil {
				renamed.Target = ast.GetSourceFileOfNode(core.Find(symbol.Declarations(), ast.IsSourceFile))
			}
			out[file] = append(out[file], renamed)
		}
	}
	return out
}
