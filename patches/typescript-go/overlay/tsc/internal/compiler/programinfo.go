package compiler

// Wire DTO builders for the bridge's program-info RPCs (TNB fork). The JS thin
// program materializes stock-shaped Program state (include reasons, resolution
// caches, missing paths, classifiable names) from these payloads; they are the
// only Go-side readers of the unexported processing state, keeping internal/api
// free of compiler-package internals.

import (
	"maps"
	"slices"
	"strings"

	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/collections"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/module"
	"github.com/microsoft/TypeScript/tsc/internal/scanner"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
)

// Stock FileIncludeKind numbering (typescript/src/compiler/types.ts). The wire
// contract speaks stock enum values so the JS side materializes reasons with
// no translation table. Go has no project-reference-redirect reason kinds —
// tsgo's include-reason model predates them — so Source/OutputFromProject-
// Reference never appear on the wire.
const (
	wireFileIncludeKindRootFile                   = 0
	wireFileIncludeKindImport                     = 3
	wireFileIncludeKindReferenceFile              = 4
	wireFileIncludeKindTypeReferenceDirective     = 5
	wireFileIncludeKindLibFile                    = 6
	wireFileIncludeKindLibReferenceDirective      = 7
	wireFileIncludeKindAutomaticTypeDirectiveFile = 8
)

// PackageIdWire mirrors stock's PackageId field names.
type PackageIdWire struct {
	Name             string `json:"name"`
	SubModuleName    string `json:"subModuleName,omitempty"`
	Version          string `json:"version,omitempty"`
	PeerDependencies string `json:"peerDependencies,omitempty"`
}

func packageIdWire(p module.PackageId) *PackageIdWire {
	if p.Name == "" {
		return nil
	}
	return &PackageIdWire{
		Name:             p.Name,
		SubModuleName:    p.SubModuleName,
		Version:          p.Version,
		PeerDependencies: p.PeerDependencies,
	}
}

// FileIncludeReasonWire is one stock-shaped FileIncludeReason. Index is a
// pointer so a legitimate 0 survives encoding (omitempty would drop it).
//
// A reference has its place in the referencing file (in UTF-16 code units) and
// its text, so that a reader needs no SourceFile of each file that refers to
// another one. An import that no file writes (importHelpers, the jsx runtime)
// has no place, and its text is the module name.
//
// An import has no index: file.Imports is not stock's list. A JSDoc @import is
// in the order of the text here and after the statements there, and a dynamic
// import or import type is here once more for each "import" or "require" in its
// path or in a comment before it.
type FileIncludeReasonWire struct {
	Kind          int            `json:"kind"`
	File          string         `json:"file,omitempty"` // referencing file (referenced kinds)
	Index         *int           `json:"index,omitempty"`
	Pos           *int           `json:"pos,omitempty"`
	End           *int           `json:"end,omitempty"`
	Text          string         `json:"text,omitempty"`
	TypeReference string         `json:"typeReference,omitempty"`
	PackageId     *PackageIdWire `json:"packageId,omitempty"`
}

// FileIncludeReasonsForFileWire pairs one included file with its reasons, and
// says whether it is a module: `tsc --explainFiles` prints both for every file.
type FileIncludeReasonsForFileWire struct {
	File     string                   `json:"file"`
	IsModule bool                     `json:"isModule,omitempty"`
	Reasons  []*FileIncludeReasonWire `json:"reasons" nonnil:"true"`
}

// FileIncludeReasonsWire flattens the program's fileIncludeReasons.
func (p *Program) FileIncludeReasonsWire() []*FileIncludeReasonsForFileWire {
	out := make([]*FileIncludeReasonsForFileWire, 0, len(p.fileIncludeReasons))
	for path, reasons := range p.fileIncludeReasons {
		file := p.filesByPath[path]
		entry := &FileIncludeReasonsForFileWire{File: string(path), IsModule: file != nil && ast.IsExternalOrCommonJSModule(file)}
		for _, r := range reasons {
			w := &FileIncludeReasonWire{}
			switch r.kind {
			case fileIncludeKindImport:
				location := p.referenceWire(w, r)
				w.PackageId = packageIdWire(location.packageId)
				w.Kind = wireFileIncludeKindImport
				if location.isSynthetic {
					w.Text = location.node.Text()
				} else if index := r.asReferencedFileData().index; slices.Index(location.file.Imports(), location.node) != index {
					continue
				}
			case fileIncludeKindReferenceFile:
				p.referenceWire(w, r)
				w.Kind = wireFileIncludeKindReferenceFile
				w.Index = &r.asReferencedFileData().index
			case fileIncludeKindTypeReferenceDirective:
				location := p.referenceWire(w, r)
				w.PackageId = packageIdWire(p.GetResolvedTypeReferenceDirectiveFromTypeReferenceDirective(location.ref, location.file).PackageId)
				w.Kind = wireFileIncludeKindTypeReferenceDirective
				w.Index = &r.asReferencedFileData().index
			case fileIncludeKindLibReferenceDirective:
				p.referenceWire(w, r)
				w.Kind = wireFileIncludeKindLibReferenceDirective
				w.Index = &r.asReferencedFileData().index
			case fileIncludeKindRootFile:
				w.Kind = wireFileIncludeKindRootFile
				index := r.asIndex()
				w.Index = &index
			case fileIncludeKindLibFile:
				w.Kind = wireFileIncludeKindLibFile
				if index, ok := r.asLibFileIndex(); ok {
					w.Index = &index
				}
			case fileIncludeKindAutomaticTypeDirectiveFile:
				d := r.asAutomaticTypeDirectiveFileData()
				w.Kind = wireFileIncludeKindAutomaticTypeDirectiveFile
				w.TypeReference = d.typeReference
				w.PackageId = packageIdWire(d.packageId)
			default:
				continue
			}
			entry.Reasons = append(entry.Reasons, w)
		}
		if len(entry.Reasons) != 0 {
			out = append(out, entry)
		}
	}
	slices.SortFunc(out, func(a, b *FileIncludeReasonsForFileWire) int {
		return strings.Compare(a.File, b.File)
	})
	return out
}

// referenceWire fills in which file refers to another one, where and how.
func (p *Program) referenceWire(w *FileIncludeReasonWire, r *FileIncludeReason) *referenceFileLocation {
	location := r.getReferencedLocation(p)
	w.File = string(r.asReferencedFileData().file)
	if location.isSynthetic {
		return location
	}
	var place core.TextRange
	if location.node != nil {
		place = core.NewTextRange(scanner.SkipTrivia(location.file.Text(), location.node.Pos()), location.node.End())
	} else {
		place = location.ref.TextRange
	}
	positions := location.file.GetPositionMap()
	pos, end := positions.UTF8ToUTF16(place.Pos()), positions.UTF8ToUTF16(place.End())
	w.Pos, w.End, w.Text = &pos, &end, location.text()
	return location
}

// MissingFilePaths returns the paths that were referenced during program
// creation but not found — the watch layer installs file watchers on these so
// a later-created file invalidates the program (stock updateMissingFilePathsWatch).
func (p *Program) MissingFilePaths() []string {
	out := make([]string, 0, p.missingFiles.Len())
	for path := range p.missingFiles.Keys() {
		out = append(out, string(path))
	}
	slices.Sort(out)
	return out
}

// UnknownExtensionFiles returns the files that an import names, that exist, and that this program does not
// have because it does not know their extension: one for each extension, in the order of the program. A host
// may resolve such an import (Volar's, one of a .vue file); it then gives the extension as one of its own
// (tsoptions.ParsedCommandLine.HostExtensions).
func (p *Program) UnknownExtensionFiles() []tspath.RootedFilePath {
	return p.unknownExtensionFiles
}

// DuplicatePackageFileWire is a file of a package that is installed twice with
// the same version. The program has the file of the first copy for it. Index is
// its place in the list of the program's files with these files among them.
type DuplicatePackageFileWire struct {
	FileName string `json:"fileName"`
	Target   string `json:"target"`
	Index    int    `json:"index"`
}

// DuplicatePackageFiles returns the files that the program found but has under
// the name of another copy, in the order in which it found them.
func (p *Program) DuplicatePackageFiles() []DuplicatePackageFileWire {
	files := slices.SortedFunc(maps.Values(p.redirectFilesByPath), func(a, b *redirectsFile) int {
		return a.index - b.index
	})
	out := make([]DuplicatePackageFileWire, len(files))
	for i, file := range files {
		out[i] = DuplicatePackageFileWire{FileName: string(file.fileName), Target: string(p.filesByPath[file.path].FileName()), Index: file.index}
	}
	return out
}

// AggregateUsesUriStyleNodeCoreModules folds the per-file parse flags into
// stock's program-level tristate: true when any non-declaration, non-external
// file uses a node:-prefixed core-module specifier (sticky), else false when
// any uses an unprefixed core module, else undefined. Stock gates on
// currentNodeModulesDepth === 0; the sourceFilesFoundSearchingNodeModules set
// is the same population (depth increments exactly when a file is found by a
// node_modules search). p.usesUriStyleNodeCoreModules is never assigned in
// tsgo (per-file flags are the live state), so the aggregate is computed here.
func (p *Program) AggregateUsesUriStyleNodeCoreModules() core.Tristate {
	result := core.TSUnknown
	for _, file := range p.files {
		if file.IsDeclarationFile || p.sourceFilesFoundSearchingNodeModules.Has(file.PathKey()) {
			continue
		}
		switch file.UsesUriStyleNodeCoreModules {
		case core.TSTrue:
			return core.TSTrue
		case core.TSFalse:
			result = core.TSFalse
		}
	}
	return result
}

// ClassifiableNamesUnion is stock's Program.getClassifiableNames over all
// program files. Lib files live outside p.files in tsgo but contribute to
// stock's set, so they are folded in from filesByPath.
func (p *Program) ClassifiableNamesUnion() []string {
	var set collections.Set[string]
	for _, file := range p.files {
		addClassifiableNames(&set, file)
	}
	for _, file := range p.filesByPath {
		addClassifiableNames(&set, file)
	}
	out := make([]string, 0, set.Len())
	for name := range set.Keys() {
		out = append(out, name)
	}
	slices.Sort(out)
	return out
}

// addClassifiableNames adds the names stock's binder records for a file: every
// declaration of a class, enum, type alias, interface, type parameter,
// namespace or alias, and every named class expression. tsgo 7.1 no longer
// records them in its binder, so they are read off the bound declarations.
func addClassifiableNames(set *collections.Set[string], file *ast.SourceFile) {
	const classifiable = ast.SymbolFlagsClass | ast.SymbolFlagsEnum | ast.SymbolFlagsTypeAlias | ast.SymbolFlagsInterface | ast.SymbolFlagsTypeParameter | ast.SymbolFlagsModule | ast.SymbolFlagsAlias
	var visit func(node *ast.Node) bool
	visit = func(node *ast.Node) bool {
		if node.Kind == ast.KindClassExpression {
			if name := node.Name(); name != nil {
				set.Add(name.Text())
			}
		} else if symbol := node.Symbol(); symbol != nil && symbol.Flags()&classifiable != 0 && ast.IsDeclaration(node) {
			set.Add(symbol.Name())
		}
		node.ForEachChild(visit)
		return false
	}
	file.AsNode().ForEachChild(visit)
}

// ModuleResolutionWire is one stock-shaped ResolvedModuleWithFailedLookupLocations
// entry (failedLookupLocations is a JS-side constant — tsgo does not track them).
type ModuleResolutionWire struct {
	ModuleName               string         `json:"moduleName"`
	Mode                     int32          `json:"mode"` // core.ResolutionMode: 0 (none), 1 (CommonJS), 99 (ESNext)
	ResolvedFileName         string         `json:"resolvedFileName,omitempty"`
	OriginalPath             string         `json:"originalPath,omitempty"`
	Extension                string         `json:"extension,omitempty"`
	IsExternalLibraryImport  bool           `json:"isExternalLibraryImport,omitempty"`
	PackageId                *PackageIdWire `json:"packageId,omitempty"`
	ResolvedUsingTsExtension bool           `json:"resolvedUsingTsExtension,omitempty"`
	AlternateResult          string         `json:"alternateResult,omitempty"`
}

// FileModuleResolutionsWire pairs one file with its module resolution cache.
type FileModuleResolutionsWire struct {
	File        string                  `json:"file"`
	Resolutions []*ModuleResolutionWire `json:"resolutions" nonnil:"true"`
}

// TypeRefResolutionWire is one stock-shaped
// ResolvedTypeReferenceDirectiveWithFailedLookupLocations entry.
type TypeRefResolutionWire struct {
	Name                    string         `json:"name"`
	Mode                    int32          `json:"mode"`
	ResolvedFileName        string         `json:"resolvedFileName,omitempty"`
	OriginalPath            string         `json:"originalPath,omitempty"`
	Primary                 bool           `json:"primary"`
	IsExternalLibraryImport bool           `json:"isExternalLibraryImport,omitempty"`
	PackageId               *PackageIdWire `json:"packageId,omitempty"`
}

// FileTypeRefResolutionsWire pairs one file with its type-reference-directive
// resolution cache.
type FileTypeRefResolutionsWire struct {
	File        string                   `json:"file"`
	Resolutions []*TypeRefResolutionWire `json:"resolutions" nonnil:"true"`
}

// ResolutionsWire is the full program resolution state: per-file module and
// type-reference-directive caches plus the automatic (@types / types-list)
// directive resolutions, which tsgo stores under the synthetic inferred-types
// containing file.
type ResolutionsWire struct {
	Modules                           []*FileModuleResolutionsWire  `json:"modules" nonnil:"true"`
	TypeReferenceDirectives           []*FileTypeRefResolutionsWire `json:"typeReferenceDirectives" nonnil:"true"`
	AutomaticTypeDirectiveNames       []string                      `json:"automaticTypeDirectiveNames" nonnil:"true"`
	AutomaticTypeDirectiveResolutions []*TypeRefResolutionWire      `json:"automaticTypeDirectiveResolutions" nonnil:"true"`
}

// FileImportsWire is a file with the names of the modules that it imports.
type FileImportsWire struct {
	File  string   `json:"file"`
	Names []string `json:"names" nonnil:"true"`
	// Modes are the resolution modes of Names. None when no name has one.
	Modes []int32 `json:"modes,omitempty"`
}

// ImportsSince returns the imports of each file that earlier does not have, or
// has with another text, or with an import that leads elsewhere. Without
// earlier, it is every file with imports. sharesStructure says that both
// programs have the same files, and that no import leads elsewhere.
func (p *Program) ImportsSince(earlier *Program, sharesStructure bool) []*FileImportsWire {
	files := []*FileImportsWire{}
	for _, file := range p.files {
		path := file.PathKey()
		resolutions := p.resolvedModules[path]
		if len(resolutions) == 0 {
			continue
		}
		if earlier != nil && earlier.filesByPath[path] == file && (sharesStructure || maps.EqualFunc(earlier.resolvedModules[path], resolutions, leadToSameFile)) {
			continue
		}
		entry := &FileImportsWire{File: string(path), Names: make([]string, 0, len(resolutions))}
		keys := slices.SortedFunc(maps.Keys(resolutions), func(a, b module.ModeAwareCacheKey) int {
			if c := strings.Compare(a.Name, b.Name); c != 0 {
				return c
			}
			return int(a.Mode - b.Mode)
		})
		hasModes := false
		for _, key := range keys {
			entry.Names = append(entry.Names, key.Name)
			hasModes = hasModes || key.Mode != core.ResolutionModeNone
		}
		if hasModes {
			for _, key := range keys {
				entry.Modes = append(entry.Modes, int32(key.Mode))
			}
		}
		files = append(files, entry)
	}
	return files
}

func leadToSameFile(a, b *module.ResolvedModule) bool {
	if a == nil || b == nil {
		return a == b
	}
	return a.ResolvedFileName == b.ResolvedFileName
}

func moduleResolutionWire(name string, mode core.ResolutionMode, r *module.ResolvedModule) *ModuleResolutionWire {
	w := &ModuleResolutionWire{ModuleName: name, Mode: int32(mode)}
	if r == nil {
		return w
	}
	w.ResolvedFileName = r.ResolvedFileName.AsString()
	w.OriginalPath = r.OriginalPath.AsString()
	w.Extension = r.Extension
	w.IsExternalLibraryImport = r.IsExternalLibraryImport
	w.PackageId = packageIdWire(r.PackageId)
	w.ResolvedUsingTsExtension = r.ResolvedUsingTsExtension
	w.AlternateResult = r.AlternateResult.AsString()
	return w
}

func typeRefResolutionWire(name string, mode core.ResolutionMode, r *module.ResolvedTypeReferenceDirective) *TypeRefResolutionWire {
	w := &TypeRefResolutionWire{Name: name, Mode: int32(mode)}
	if r == nil {
		return w
	}
	w.ResolvedFileName = r.ResolvedFileName.AsString()
	w.OriginalPath = r.OriginalPath.AsString()
	w.Primary = r.Primary
	w.IsExternalLibraryImport = r.IsExternalLibraryImport
	w.PackageId = packageIdWire(r.PackageId)
	return w
}

// ResolutionsWire builds the program's full resolution payload. Unresolved
// entries ride along (stock caches failures too — JS maps them to
// { resolvedModule: undefined }).
func (p *Program) ResolutionsWire() *ResolutionsWire {
	wire := &ResolutionsWire{}
	for path, cache := range p.resolvedModules {
		if len(cache) == 0 {
			continue
		}
		entry := &FileModuleResolutionsWire{File: string(path)}
		for key, resolution := range cache {
			entry.Resolutions = append(entry.Resolutions, moduleResolutionWire(key.Name, key.Mode, resolution))
		}
		slices.SortFunc(entry.Resolutions, func(a, b *ModuleResolutionWire) int {
			if c := strings.Compare(a.ModuleName, b.ModuleName); c != 0 {
				return c
			}
			return int(a.Mode - b.Mode)
		})
		wire.Modules = append(wire.Modules, entry)
	}
	slices.SortFunc(wire.Modules, func(a, b *FileModuleResolutionsWire) int {
		return strings.Compare(a.File, b.File)
	})

	automaticTypeDirectiveNames := collections.Set[string]{}
	for path, cache := range p.typeResolutionsInFile {
		if len(cache) == 0 {
			continue
		}
		// Automatic type directives resolve against the synthetic inferred-types
		// containing file; stock keeps them in a separate program-level cache.
		if strings.HasSuffix(string(path), "/"+module.InferredTypesContainingFile) {
			for key, resolution := range cache {
				wire.AutomaticTypeDirectiveResolutions = append(wire.AutomaticTypeDirectiveResolutions, typeRefResolutionWire(key.Name, key.Mode, resolution))
				automaticTypeDirectiveNames.Add(key.Name)
			}
			continue
		}
		entry := &FileTypeRefResolutionsWire{File: string(path)}
		for key, resolution := range cache {
			entry.Resolutions = append(entry.Resolutions, typeRefResolutionWire(key.Name, key.Mode, resolution))
		}
		slices.SortFunc(entry.Resolutions, func(a, b *TypeRefResolutionWire) int {
			if c := strings.Compare(a.Name, b.Name); c != 0 {
				return c
			}
			return int(a.Mode - b.Mode)
		})
		wire.TypeReferenceDirectives = append(wire.TypeReferenceDirectives, entry)
	}
	slices.SortFunc(wire.TypeReferenceDirectives, func(a, b *FileTypeRefResolutionsWire) int {
		return strings.Compare(a.File, b.File)
	})
	slices.SortFunc(wire.AutomaticTypeDirectiveResolutions, func(a, b *TypeRefResolutionWire) int {
		return strings.Compare(a.Name, b.Name)
	})
	for name := range automaticTypeDirectiveNames.Keys() {
		wire.AutomaticTypeDirectiveNames = append(wire.AutomaticTypeDirectiveNames, name)
	}
	slices.Sort(wire.AutomaticTypeDirectiveNames)
	return wire
}

// GetCompilerOptionsForFile answers the options a file is checked under: its
// referenced project's when it is a project-reference source, else the
// program's.
func (p *Program) GetCompilerOptionsForFile(file ast.HasFileName) *core.CompilerOptions {
	return p.projectReferenceFileMapper.getCompilerOptionsForFile(file)
}
