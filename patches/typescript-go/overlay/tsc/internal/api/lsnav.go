package api

// LS navigation payloads (TNB issue #12, batch 1): quickinfo / references /
// definitionAndBoundSpan computed Go-side (internal/ls) and returned as
// stock-services-shaped records, over both transports (JSON and V8-arena).
// Spans cross as UTF-16 offsets (tsserver/JS convention); the ls layer works in
// UTF-8 and is converted here per file position map.

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/collections"
	"github.com/microsoft/TypeScript/tsc/internal/compiler"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/json"
	"github.com/microsoft/TypeScript/tsc/internal/ls"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsutil"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/module"
	"github.com/microsoft/TypeScript/tsc/internal/modulespecifiers"
	"github.com/microsoft/TypeScript/tsc/internal/project"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs"
)

// ── Params ─────────────────────────────────────────────────────────────────

// QuickinfoParams are the parameters for the quickinfo method.
type QuickinfoParams struct {
	Snapshot           SnapshotID         `json:"snapshot"`
	Project            project.Handle     `json:"project"`
	File               DocumentIdentifier `json:"file"`
	Position           uint32             `json:"position"`
	MaximumHoverLength int32              `json:"maximumHoverLength,omitempty"` // <=0: undefined (stock default 500)
	VerbosityLevel     *int32             `json:"verbosityLevel,omitempty"`     // nil: undefined
}

// ReferencesParams are the parameters for the references method.
type ReferencesParams struct {
	Snapshot SnapshotID         `json:"snapshot"`
	Project  project.Handle     `json:"project"`
	File     DocumentIdentifier `json:"file"`
	Position uint32             `json:"position"`
}

// DefinitionAndBoundSpanParams are the parameters for the definitionAndBoundSpan method.
type DefinitionAndBoundSpanParams struct {
	Snapshot SnapshotID         `json:"snapshot"`
	Project  project.Handle     `json:"project"`
	File     DocumentIdentifier `json:"file"`
	Position uint32             `json:"position"`
}

// ── Responses ──────────────────────────────────────────────────────────────

// DisplayPartResponse mirrors Strada's SymbolDisplayPart.
type DisplayPartResponse struct {
	Text string `json:"text"`
	Kind string `json:"kind"`
}

// JSDocTagResponse mirrors Strada's JSDocTagInfo.
type JSDocTagResponse struct {
	Name string                `json:"name"`
	Text []DisplayPartResponse `json:"text,omitempty"`
}

// QuickinfoResponse mirrors the stock QuickInfo consumed by the session
// (displayParts pre-flattened to displayString).
type QuickinfoResponse struct {
	Kind                      string                `json:"kind"`
	KindModifiers             string                `json:"kindModifiers"`
	Start                     uint32                `json:"start"`
	Length                    uint32                `json:"length"`
	DisplayString             string                `json:"displayString"`
	DisplayParts              []DisplayPartResponse `json:"displayParts,omitempty"`
	Documentation             []DisplayPartResponse `json:"documentation,omitempty"`
	Tags                      []JSDocTagResponse    `json:"tags,omitempty"`
	CanIncreaseVerbosityLevel *bool                 `json:"canIncreaseVerbosityLevel,omitzero"`
	NoDocumentation           bool                  `json:"noDocumentation,omitzero"`
}

// DocumentSpanResponse mirrors Strada's DocumentSpan with the span decomposed
// (UTF-16 offsets; context span absent when contextStart/contextLength are nil).
type DocumentSpanResponse struct {
	FileName      string  `json:"fileName"`
	Start         uint32  `json:"start"`
	Length        uint32  `json:"length"`
	ContextStart  *uint32 `json:"contextStart,omitzero"`
	ContextLength *uint32 `json:"contextLength,omitzero"`
}

// DefinitionInfoResponse mirrors Strada's DefinitionInfo /
// ReferencedSymbolDefinitionInfo.
type DefinitionInfoResponse struct {
	DocumentSpanResponse
	Kind                  string                `json:"kind"`
	Name                  string                `json:"name"`
	ContainerKind         *string               `json:"containerKind,omitzero"`
	ContainerName         *string               `json:"containerName,omitzero"`
	DisplayParts          []DisplayPartResponse `json:"displayParts,omitempty"`
	Unverified            *bool                 `json:"unverified,omitzero"`
	IsLocal               *bool                 `json:"isLocal,omitzero"`
	IsAmbient             *bool                 `json:"isAmbient,omitzero"`
	FailedAliasResolution *bool                 `json:"failedAliasResolution,omitzero"`
}

// ReferenceEntryResponse mirrors Strada's ReferencedSymbolEntry.
type ReferenceEntryResponse struct {
	DocumentSpanResponse
	IsWriteAccess bool  `json:"isWriteAccess"`
	IsDefinition  *bool `json:"isDefinition,omitzero"`
	IsInString    *bool `json:"isInString,omitzero"`
}

// ReferencedSymbolResponse mirrors Strada's ReferencedSymbol.
type ReferencedSymbolResponse struct {
	Definition *DefinitionInfoResponse   `json:"definition"`
	References []*ReferenceEntryResponse `json:"references"`
}

// FileReferencesParams are the parameters for the fileReferences method.
type FileReferencesParams struct {
	Snapshot SnapshotID         `json:"snapshot"`
	Project  project.Handle     `json:"project"`
	File     DocumentIdentifier `json:"file"`
}

// FileReferencesResponse has the references to a module.
type FileReferencesResponse struct {
	References []*ReferenceEntryResponse `json:"references" nonnil:"true"`
}

// RenamedImportsParams are the parameters for the renamedImports method: the files of the program that move, and the old
// path of the file or folder that gets another name.
type RenamedImportsParams struct {
	Snapshot SnapshotID           `json:"snapshot"`
	Project  project.Handle       `json:"project"`
	Moved    []DocumentIdentifier `json:"moved"`
	OldPath  DocumentIdentifier   `json:"oldPath"`
}

// RenamedImportsResponse is a file to look at (ls.RenamedImportsForAPI).
type RenamedImportsResponse struct {
	File    string                   `json:"file"`
	Imports []*RenamedImportResponse `json:"imports" nonnil:"true"`
}

// RenamedImportResponse is the import whose specifier ends there, and the file that it leads to.
type RenamedImportResponse struct {
	End    uint32 `json:"end"`
	Target string `json:"target,omitzero"`
}

// ImplementationsParams are the parameters for the implementations method. Without File it goes on with the last search.
type ImplementationsParams struct {
	Snapshot SnapshotID          `json:"snapshot"`
	Project  project.Handle      `json:"project"`
	File     *DocumentIdentifier `json:"file,omitempty"`
	Position uint32              `json:"position,omitempty"`
}

// ImplementationsResponse is the end of a search.
type ImplementationsResponse struct {
	Implementations []*ImplementationResponse `json:"implementations,omitzero"`
}

// ImplementationResponse mirrors Strada's ImplementationLocation.
type ImplementationResponse struct {
	DocumentSpanResponse
	Kind         string                `json:"kind"`
	DisplayParts []DisplayPartResponse `json:"displayParts,omitempty"`
}

// DefinitionAndBoundSpanResponse mirrors Strada's DefinitionInfoAndBoundSpan.
type DefinitionAndBoundSpanResponse struct {
	Definitions []*DefinitionInfoResponse `json:"definitions"`
	Start       uint32                    `json:"start"`
	Length      uint32                    `json:"length"`
}

// ── Payload conversion (UTF-8 spans → UTF-16 wire spans) ───────────────────

type lsNavContext struct {
	program *compiler.Program
}

func (c lsNavContext) span(fileName tspath.RootedFilePath, r core.TextRange) (uint32, uint32) {
	start, end := int(r.Pos()), int(r.End())
	if sf := c.program.GetSourceFile(fileName); sf != nil {
		pm := sf.GetPositionMap()
		u16s := int(pm.UTF8ToUTF16(start))
		u16e := int(pm.UTF8ToUTF16(end))
		return uint32(u16s), uint32(u16e - u16s)
	}
	return uint32(start), uint32(end - start)
}

func (c lsNavContext) documentSpan(d ls.DocumentSpanPayload) DocumentSpanResponse {
	start, length := c.span(d.FileName, d.TextSpan)
	out := DocumentSpanResponse{FileName: string(d.FileName), Start: start, Length: length}
	if d.HasContextSpan {
		cs, cl := c.span(d.FileName, d.ContextSpan)
		out.ContextStart = &cs
		out.ContextLength = &cl
	}
	return out
}

func displayParts(parts []ls.DisplayPart) []DisplayPartResponse {
	if len(parts) == 0 {
		return nil
	}
	out := make([]DisplayPartResponse, len(parts))
	for i, p := range parts {
		out[i] = DisplayPartResponse{Text: p.Text, Kind: p.Kind}
	}
	return out
}

func (c lsNavContext) referenceEntry(entry *ls.ReferenceEntryPayload) *ReferenceEntryResponse {
	return &ReferenceEntryResponse{
		DocumentSpanResponse: c.documentSpan(entry.DocumentSpanPayload),
		IsWriteAccess:        entry.IsWriteAccess,
		IsDefinition:         entry.IsDefinition,
		IsInString:           entry.IsInString,
	}
}

func (c lsNavContext) definitionInfo(d *ls.DefinitionInfoPayload) *DefinitionInfoResponse {
	if d == nil {
		return nil
	}
	return &DefinitionInfoResponse{
		DocumentSpanResponse:  c.documentSpan(d.DocumentSpanPayload),
		Kind:                  d.Kind,
		Name:                  d.Name,
		ContainerKind:         d.ContainerKind,
		ContainerName:         d.ContainerName,
		DisplayParts:          displayParts(d.DisplayParts),
		Unverified:            d.Unverified,
		IsLocal:               d.IsLocal,
		IsAmbient:             d.IsAmbient,
		FailedAliasResolution: d.FailedAliasResolution,
	}
}

// ── Handlers ───────────────────────────────────────────────────────────────

// fileAndPosition is the file a language-service request asks about and the
// position in tsgo's offsets. A file the program does not hold is an error, as in
// stock (getValidSourceFile): no answer would say that there is nothing here.
func fileAndPosition(program *compiler.Program, file DocumentIdentifier, position uint32) (*ast.SourceFile, int, error) {
	fileName := file.ToFileName(program.BaseDirectory())
	sourceFile := program.GetSourceFile(fileName)
	if sourceFile == nil {
		return nil, 0, fmt.Errorf("Could not find source file: '%s'.", fileName)
	}
	return sourceFile, int(sourceFile.GetPositionMap().UTF16ToUTF8(int(position))), nil
}

// @gen-proto-nullable
func (s *Session) handleQuickinfo(ctx context.Context, params *QuickinfoParams) (*QuickinfoResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}
	sourceFile, internalPos, err := fileAndPosition(program, params.File, params.Position)
	if err != nil {
		return nil, err
	}
	langSvc, err := s.setupLanguageService(sd.snapshot, program, params.Project, "")
	if err != nil {
		return nil, err
	}
	verbosity := -1
	if params.VerbosityLevel != nil {
		verbosity = int(*params.VerbosityLevel)
	}
	qi := langSvc.GetQuickInfoForAPI(ctx, sourceFile, internalPos, int(params.MaximumHoverLength), verbosity)
	if qi == nil {
		return nil, nil
	}
	conv := lsNavContext{program}
	start, length := conv.span(sourceFile.FileName(), qi.Span)
	var tags []JSDocTagResponse
	for _, t := range qi.Tags {
		tags = append(tags, JSDocTagResponse{Name: t.Name, Text: displayParts(t.Text)})
	}
	return &QuickinfoResponse{
		Kind:                      qi.Kind,
		KindModifiers:             qi.KindModifiers,
		Start:                     start,
		Length:                    length,
		DisplayString:             qi.DisplayString,
		DisplayParts:              displayParts(qi.DisplayParts),
		Documentation:             displayParts(qi.Documentation),
		Tags:                      tags,
		CanIncreaseVerbosityLevel: qi.CanIncreaseVerbosityLevel,
		NoDocumentation:           qi.NoDocumentation,
	}, nil
}

// @gen-proto-nullable
func (s *Session) handleReferences(ctx context.Context, params *ReferencesParams) ([]*ReferencedSymbolResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}
	sourceFile, internalPos, err := fileAndPosition(program, params.File, params.Position)
	if err != nil {
		return nil, err
	}
	langSvc, err := s.setupLanguageService(sd.snapshot, program, params.Project, "")
	if err != nil {
		return nil, err
	}
	symbols := langSvc.FindReferencesForAPI(ctx, sourceFile, internalPos)
	if symbols == nil {
		return nil, nil
	}
	conv := lsNavContext{program}
	out := make([]*ReferencedSymbolResponse, 0, len(symbols))
	for _, sym := range symbols {
		payload := &ReferencedSymbolResponse{
			Definition: conv.definitionInfo(sym.Definition),
			References: make([]*ReferenceEntryResponse, 0, len(sym.References)),
		}
		for _, entry := range sym.References {
			payload.References = append(payload.References, conv.referenceEntry(entry))
		}
		out = append(out, payload)
	}
	return out, nil
}

// handleFileReferences answers null for a file that is no module.
// @gen-proto-nullable
func (s *Session) handleFileReferences(ctx context.Context, params *FileReferencesParams) (*FileReferencesResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}
	file := program.GetSourceFile(params.File.ToFileName(program.BaseDirectory()))
	if file == nil {
		return nil, nil
	}
	langSvc, err := s.setupLanguageService(sd.snapshot, program, params.Project, "")
	if err != nil {
		return nil, err
	}
	references, isModule := langSvc.FileReferencesForAPI(ctx, file)
	if !isModule {
		return nil, nil
	}
	return &FileReferencesResponse{core.Map(references, lsNavContext{program}.referenceEntry)}, nil
}

func (s *Session) handleRenamedImports(ctx context.Context, params *RenamedImportsParams) ([]*RenamedImportsResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}
	langSvc, err := s.setupLanguageService(sd.snapshot, program, params.Project, "")
	if err != nil {
		return nil, err
	}
	directory := program.BaseDirectory()
	moved := core.Map(params.Moved, func(file DocumentIdentifier) tspath.RootedFilePath { return file.ToFileName(directory) })
	out := []*RenamedImportsResponse{}
	for file, imports := range langSvc.RenamedImportsForAPI(ctx, moved, params.OldPath.ToFileName(directory).AsPath()) {
		positions := file.GetPositionMap()
		out = append(out, &RenamedImportsResponse{string(file.FileName()), core.Map(imports, func(i ls.RenamedImport) *RenamedImportResponse {
			response := &RenamedImportResponse{End: uint32(positions.UTF8ToUTF16(i.Specifier.End()))}
			if i.Target != nil {
				response.Target = string(i.Target.FileName())
			}
			return response
		})})
	}
	return out, nil
}

// handleImplementations answers null as long as the search goes on: the client asks again.
// @gen-proto-nullable
func (s *Session) handleImplementations(ctx context.Context, params *ImplementationsParams) (*ImplementationsResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}
	if params.File != nil {
		sourceFile, internalPos, err := fileAndPosition(program, *params.File, params.Position)
		if err != nil {
			return nil, err
		}
		langSvc, err := s.setupLanguageService(sd.snapshot, program, params.Project, "")
		if err != nil {
			return nil, err
		}
		sd.implementations = langSvc.SearchImplementationsForAPI(ctx, sourceFile, internalPos)
	}
	if !sd.implementations.Run(ctx, 100*time.Millisecond) {
		return nil, nil
	}
	answers := sd.implementations.Answers(ctx)
	sd.implementations = nil
	conv := lsNavContext{program}
	return &ImplementationsResponse{core.Map(answers, func(d *ls.ImplementationPayload) *ImplementationResponse {
		return &ImplementationResponse{DocumentSpanResponse: conv.documentSpan(d.DocumentSpanPayload), Kind: d.Kind, DisplayParts: displayParts(d.DisplayParts)}
	})}, nil
}

// @gen-proto-nullable
func (s *Session) handleDefinitionAndBoundSpan(ctx context.Context, params *DefinitionAndBoundSpanParams) (*DefinitionAndBoundSpanResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}
	sourceFile, internalPos, err := fileAndPosition(program, params.File, params.Position)
	if err != nil {
		return nil, err
	}
	langSvc, err := s.setupLanguageService(sd.snapshot, program, params.Project, "")
	if err != nil {
		return nil, err
	}
	result := langSvc.GetDefinitionAndBoundSpanForAPI(ctx, sourceFile, internalPos)
	if result == nil {
		return nil, nil
	}
	conv := lsNavContext{program}
	defs := make([]*DefinitionInfoResponse, 0, len(result.Definitions))
	for _, d := range result.Definitions {
		defs = append(defs, conv.definitionInfo(d))
	}
	start, length := conv.span(sourceFile.FileName(), result.TextSpan)
	return &DefinitionAndBoundSpanResponse{
		Definitions: defs,
		Start:       start,
		Length:      length,
	}, nil
}

// lspRangeToSpan converts a range that the language service answered with to a
// UTF-16 (start, length) span. The snapshot's converters made the range, and only
// they know how it counts lines and characters (here: UTF-8, BridgeNewSession).
func (sd *snapshotData) lspRangeToSpan(sourceFile *ast.SourceFile, r lsproto.Range) (uint32, uint32) {
	pm := sourceFile.GetPositionMap()
	textRange := sd.snapshot.Converters().FromLSPRangeToOriginal(sourceFile, r)
	start := pm.UTF8ToUTF16(textRange.Pos())
	return uint32(start), uint32(pm.UTF8ToUTF16(textRange.End()) - start)
}

// requestPrefsHost wraps the snapshot host with per-request preferences the
// tsserver session forwards (issue #12); the bridge's project session is never
// re-configured, so its own preferences are the LSP defaults.
type requestPrefsHost struct {
	ls.Host
	prefs lsutil.UserPreferences
}

func (h *requestPrefsHost) GetPreferences(string) lsutil.UserPreferences {
	return h.prefs
}

func ptrTrue() *bool { t := true; return &t }

// ── Completion candidate filter + ordering (stock parity) ─────────────────

// filterAutoImportItemsByPackageJsonVisibility mirrors stock's auto-import
// candidate rule (getPackageJsonsVisibleToFile): a candidate declared in a
// package is offered only when the package appears in a package.json visible
// from the importing file — any of dependencies/devDependencies/optionalDependencies/
// peerDependencies, @types names canonicalized to the base package. tsgo's
// view additionally unions program-resolved packages (ResolvedPackageNames),
// which stock does not offer (verified against stock tsserver: a package
// imported by the program but absent from package.json is not suggested).
// It also returns the dependencies/peerDependencies-only set, which marks
// stock's provider-covered (isPackageJsonImport) candidates.
func filterAutoImportItemsByPackageJsonVisibility(items []*ls.CompletionItem, fileName string, fsys vfs.FS) ([]*ls.CompletionItem, *collections.Set[string]) {
	needsFilter := false
	for _, item := range items {
		if item.Data != nil && item.Data.Source != "" {
			needsFilter = true
			break
		}
	}
	if !needsFilter {
		return items, nil
	}
	var allowed *collections.Set[string]
	var providerDeps *collections.Set[string]
	for dir := tspath.GetDirectoryPath(fileName); ; {
		if contents, ok := fsys.ReadFile(tspath.RootedFilePath(tspath.CombinePaths(dir, "package.json"))); ok {
			var pj struct {
				Dependencies         map[string]string `json:"dependencies"`
				DevDependencies      map[string]string `json:"devDependencies"`
				OptionalDependencies map[string]string `json:"optionalDependencies"`
				PeerDependencies     map[string]string `json:"peerDependencies"`
			}
			if err := json.Unmarshal([]byte(contents), &pj); err == nil {
				if allowed == nil {
					allowed = &collections.Set[string]{}
				}
				for _, deps := range []map[string]string{pj.Dependencies, pj.DevDependencies, pj.OptionalDependencies, pj.PeerDependencies} {
					for name := range deps {
						if name != "" && name[0] != '.' {
							allowed.Add(module.GetPackageNameFromTypesPackageName(name))
						}
					}
				}
				if providerDeps == nil && (len(pj.Dependencies) > 0 || len(pj.PeerDependencies) > 0) {
					providerDeps = &collections.Set[string]{}
				}
				for _, deps := range []map[string]string{pj.Dependencies, pj.PeerDependencies} {
					for name := range deps {
						if name != "" && name[0] != '.' {
							providerDeps.Add(module.GetPackageNameFromTypesPackageName(name))
						}
					}
				}
			}
		}
		parent := tspath.GetDirectoryPath(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	if allowed == nil {
		// No package.json on the spine: both engines offer everything.
		return items, nil
	}
	out := make([]*ls.CompletionItem, 0, len(items))
	for _, item := range items {
		if item.Data != nil && item.Data.Source != "" && item.Data.AutoImport != nil && !packageJsonAllowsImporting(allowed, &item.AutoImportModule) {
			continue
		}
		out = append(out, item)
	}
	return out, providerDeps
}

// packageJsonAllowsImporting is stock's createPackageJsonImportFilter verdict
// (getSourceFileInfo, allowsImportingAmbientModule), which judges the file the
// candidate is declared in, not the specifier it is imported by: a file
// outside node_modules is always importable (a project ambient module, a
// `paths` alias), a package's file when its package is listed, and an ambient
// module a package declares also when its own name is listed.
func packageJsonAllowsImporting(allowed *collections.Set[string], m *ls.AutoImportModule) bool {
	if m.DeclaredInAny(func(path tspath.PathKey) bool {
		pkg := declaringPackageName(path)
		return pkg == "" || allowed.Has(pkg)
	}) {
		return true
	}
	ambientPackage, _ := module.ParsePackageName(m.AmbientName)
	return ambientPackage != "" && allowed.Has(module.GetPackageNameFromTypesPackageName(ambientPackage))
}

// declaringPackageName is the package (@types names canonicalized to the base
// package) whose node_modules directory holds a candidate's declaring file;
// "" for a file outside node_modules. Read off the path; stock derives it
// through the module specifier it would generate for the file.
func declaringPackageName(path tspath.PathKey) string {
	return module.GetPackageNameFromTypesPackageName(modulespecifiers.GetPackageNameFromDirectory(tspath.RootedPath(path)))
}

func autoImportModuleSpecifier(item *ls.CompletionItem) string {
	if item.Data != nil && item.Data.AutoImport != nil {
		return item.Data.AutoImport.ModuleSpecifier
	}
	return ""
}

// sortCompletionItems mirrors stock's compareCompletionEntries: sortText, then
// name, then auto-import module-specifier directory depth; stable on ties
// (stock's full-tie reversal only matters for identical keys, which do not
// occur in practice).
func sortCompletionItems(items []*ls.CompletionItem) {
	// The keys side by side: read through the items they cost a cache miss each.
	type key struct {
		sortText, name, specifier string
		depth, index              int
	}
	keys := make([]key, len(items))
	for i, item := range items {
		keys[i] = key{sortText: strVal(item.SortText), name: item.Label, depth: -1, index: i}
		if specifier := autoImportModuleSpecifier(item); specifier != "" {
			keys[i].specifier, keys[i].depth = specifier, strings.Count(specifier, "/")
		}
	}
	slices.SortFunc(keys, func(a, b key) int {
		if c := compareCollationUI(a.sortText, b.sortText); c != 0 {
			return c
		}
		if c := compareCollationUI(a.name, b.name); c != 0 {
			return c
		}
		return cmp.Or(a.depth-b.depth, strings.Compare(a.specifier, b.specifier), a.index-b.index)
	})
	unsorted := slices.Clone(items)
	for i, key := range keys {
		items[i] = unsorted[key.index]
	}
}

// compareCollationUI approximates stock's Intl.Collator({usage:"sort",
// sensitivity:"variant", numeric:true}) used to order completion entries:
// case-insensitive primary with numeric digit runs, then a lowercase-before-
// uppercase tertiary (ICU case ordering). Exact for the ASCII identifiers and
// sortTexts completions carry; non-ASCII accent orderings may diverge.
func compareCollationUI(a, b string) int {
	if a == b {
		return 0
	}
	if c := compareFoldedNumeric(a, b); c != 0 {
		return c
	}
	ar, br := []rune(a), []rune(b)
	for i := 0; i < len(ar) && i < len(br); i++ {
		x, y := ar[i], br[i]
		if x == y {
			continue
		}
		lx, ly := unicode.ToLower(x) == x, unicode.ToLower(y) == y
		if lx != ly {
			if lx {
				return -1
			}
			return 1
		}
		if x < y {
			return -1
		}
		return 1
	}
	return len(ar) - len(br)
}

func compareFoldedNumeric(a, b string) int {
	ai, bi := 0, 0
	for ai < len(a) && bi < len(b) {
		if isASCIIDigit(a[ai]) && isASCIIDigit(b[bi]) {
			za, ea := scanDigits(a, ai)
			zb, eb := scanDigits(b, bi)
			if c := compareDigitRuns(a[za:ea], b[zb:eb]); c != 0 {
				return c
			}
			ai, bi = ea, eb
			continue
		}
		ra, sa := utf8.DecodeRuneInString(a[ai:])
		rb, sb := utf8.DecodeRuneInString(b[bi:])
		ua, ub := unicode.ToUpper(ra), unicode.ToUpper(rb)
		if ua != ub {
			if ua < ub {
				return -1
			}
			return 1
		}
		ai, bi = ai+sa, bi+sb
	}
	switch {
	case ai < len(a):
		return 1
	case bi < len(b):
		return -1
	}
	return 0
}

func isASCIIDigit(c byte) bool { return c >= '0' && c <= '9' }

func scanDigits(s string, start int) (int, int) {
	end := start
	for end < len(s) && isASCIIDigit(s[end]) {
		end++
	}
	return start, end
}

// compareDigitRuns compares two digit runs by numeric value without overflow.
func compareDigitRuns(a, b string) int {
	ta, tb := strings.TrimLeft(a, "0"), strings.TrimLeft(b, "0")
	if len(ta) != len(tb) {
		return len(ta) - len(tb)
	}
	if c := strings.Compare(ta, tb); c != 0 {
		return c
	}
	// Same numeric value: fewer leading zeros first ("2" before "02", matching
	// Intl.Collator numeric ordering).
	return len(a) - len(b)
}

// ── SignatureHelp (issue #12 batch 2) ─────────────────────────────────────

// IncomingCallsParams are the parameters for the incomingCalls method. The name is that of a declaration.
type IncomingCallsParams struct {
	Snapshot SnapshotID         `json:"snapshot"`
	Project  project.Handle     `json:"project"`
	File     DocumentIdentifier `json:"file"`
	Position uint32             `json:"position"`
	End      uint32             `json:"end"`
}

// IncomingCallResponse mirrors Strada's CallHierarchyIncomingCall.
type IncomingCallResponse struct {
	From      CallHierarchyItemResponse `json:"from"`
	FromSpans []TextSpanWire            `json:"fromSpans"`
}

// CallHierarchyItemResponse mirrors Strada's CallHierarchyItem.
type CallHierarchyItemResponse struct {
	File          string       `json:"file"`
	Kind          string       `json:"kind"`
	KindModifiers string       `json:"kindModifiers"`
	Name          string       `json:"name"`
	ContainerName string       `json:"containerName,omitzero"`
	Span          TextSpanWire `json:"span"`
	SelectionSpan TextSpanWire `json:"selectionSpan"`
}

func (s *Session) handleIncomingCalls(ctx context.Context, params *IncomingCallsParams) ([]*IncomingCallResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}
	sourceFile, internalPos, err := fileAndPosition(program, params.File, params.Position)
	if err != nil {
		return nil, err
	}
	name := core.NewTextRange(internalPos, sourceFile.GetPositionMap().UTF16ToUTF8(int(params.End)))
	langSvc, err := s.setupLanguageService(sd.snapshot, program, params.Project, "")
	if err != nil {
		return nil, err
	}
	conv := lsNavContext{program}
	return core.Map(langSvc.IncomingCallsForAPI(ctx, sourceFile, name), func(call *ls.IncomingCallPayload) *IncomingCallResponse {
		from := call.From
		span := func(r core.TextRange) TextSpanWire {
			start, length := conv.span(from.File.FileName(), r)
			return TextSpanWire{start, length}
		}
		return &IncomingCallResponse{
			From: CallHierarchyItemResponse{
				File: string(from.File.FileName()), Kind: from.Kind, KindModifiers: from.KindModifiers, Name: from.Name, ContainerName: from.ContainerName,
				Span: span(from.Span), SelectionSpan: span(from.SelectionSpan),
			},
			FromSpans: core.Map(call.FromSpans, span),
		}
	}), nil
}

// SignatureHelpParams are the parameters for the signatureHelp method.
type SignatureHelpParams struct {
	Snapshot      SnapshotID         `json:"snapshot"`
	Project       project.Handle     `json:"project"`
	File          DocumentIdentifier `json:"file"`
	Position      uint32             `json:"position"`
	TriggerReason *string            `json:"triggerReason,omitempty"`
}

// TextSpanWire mirrors Strada's TextSpan.
type TextSpanWire struct {
	Start  uint32 `json:"start"`
	Length uint32 `json:"length"`
}

// SignatureHelpItemsResponse mirrors the stock SignatureHelpItems body.
type SignatureHelpItemsResponse struct {
	Items             []*SignatureHelpItemResponse `json:"items"`
	ApplicableSpan    TextSpanWire                 `json:"applicableSpan"`
	SelectedItemIndex uint32                       `json:"selectedItemIndex"`
	ArgumentIndex     uint32                       `json:"argumentIndex"`
	ArgumentCount     uint32                       `json:"argumentCount"`
}

// SignatureHelpItemResponse mirrors Strada's SignatureHelpItem.
type SignatureHelpItemResponse struct {
	IsVariadic    bool                              `json:"isVariadic"`
	Prefix        []DisplayPartResponse             `json:"prefixDisplayParts"`
	Suffix        []DisplayPartResponse             `json:"suffixDisplayParts"`
	Separator     []DisplayPartResponse             `json:"separatorDisplayParts"`
	Parameters    []*SignatureHelpParameterResponse `json:"parameters"`
	Documentation []DisplayPartResponse             `json:"documentation"`
	Tags          []JSDocTagResponse                `json:"tags"`
}

// SignatureHelpParameterResponse mirrors Strada's SignatureHelpParameter.
type SignatureHelpParameterResponse struct {
	Name          string                `json:"name"`
	Documentation []DisplayPartResponse `json:"documentation"`
	DisplayParts  []DisplayPartResponse `json:"displayParts"`
	IsOptional    bool                  `json:"isOptional"`
	IsRest        bool                  `json:"isRest"`
}

// @gen-proto-nullable
func (s *Session) handleSignatureHelp(ctx context.Context, params *SignatureHelpParams) (*SignatureHelpItemsResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}
	sourceFile, internalPos, err := fileAndPosition(program, params.File, params.Position)
	if err != nil {
		return nil, err
	}
	langSvc, err := s.setupLanguageService(sd.snapshot, program, params.Project, "")
	if err != nil {
		return nil, err
	}
	reason := ""
	if params.TriggerReason != nil {
		reason = *params.TriggerReason
	}
	payload := langSvc.GetSignatureHelpForAPI(ctx, sourceFile, internalPos, reason)
	if payload == nil {
		return nil, nil
	}
	conv := lsNavContext{program}
	resp := &SignatureHelpItemsResponse{
		SelectedItemIndex: payload.SelectedItemIndex,
		ArgumentIndex:     payload.ArgumentIndex,
		ArgumentCount:     payload.ArgumentCount,
	}
	spanStart, spanLength := conv.span(sourceFile.FileName(), payload.ApplicableSpan)
	resp.ApplicableSpan = TextSpanWire{Start: spanStart, Length: spanLength}
	for _, item := range payload.Items {
		ir := &SignatureHelpItemResponse{
			IsVariadic:    item.IsVariadic,
			Prefix:        displayParts(item.Prefix),
			Suffix:        displayParts(item.Suffix),
			Separator:     displayParts(item.Separator),
			Documentation: displayParts(item.Documentation),
		}
		for _, t := range item.Tags {
			ir.Tags = append(ir.Tags, JSDocTagResponse{Name: t.Name, Text: displayParts(t.Text)})
		}
		for _, p := range item.Parameters {
			ir.Parameters = append(ir.Parameters, &SignatureHelpParameterResponse{
				Name:          p.Name,
				Documentation: displayParts(p.Documentation),
				DisplayParts:  displayParts(p.DisplayParts),
				IsOptional:    p.IsOptional,
				IsRest:        p.IsRest,
			})
		}
		resp.Items = append(resp.Items, ir)
	}
	return resp, nil
}

// ── Rename (issue #12 batch 2) ────────────────────────────────────────────

// NavigateToScopeParams say what "Go to symbol" searches: one file, or the program without what is excluded.
type NavigateToScopeParams struct {
	Snapshot                SnapshotID          `json:"snapshot"`
	Project                 project.Handle      `json:"project"`
	File                    *DocumentIdentifier `json:"file,omitempty"`
	ExcludeDeclarationFiles bool                `json:"excludeDeclarationFiles,omitempty"`
	ExcludeLibraryFiles     bool                `json:"excludeLibraryFiles,omitempty"`
}

// NavigateToNamesParams are the parameters for the navigateToNames method.
type NavigateToNamesParams struct {
	NavigateToScopeParams
	Pattern string `json:"pattern"`
}

// NavigateToItemsParams are the parameters for the navigateToItems method. Names are in groups of those that stand together.
type NavigateToItemsParams struct {
	NavigateToScopeParams
	Names [][]string `json:"names"`
	Limit int        `json:"limit"`
}

// NavigateToItemResponse mirrors Strada's NavigateToItem without how well it matches.
type NavigateToItemResponse struct {
	Name          string `json:"name"`
	Kind          string `json:"kind"`
	KindModifiers string `json:"kindModifiers"`
	FileName      string `json:"fileName"`
	Start         uint32 `json:"start"`
	Length        uint32 `json:"length"`
	ContainerName string `json:"containerName"`
	ContainerKind string `json:"containerKind"`
}

func (s *Session) navigateToScope(params *NavigateToScopeParams) (scope ls.NavigateToScope, err error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return scope, err
	}
	program, err := sd.getProgram(params.Project)
	if err != nil {
		return scope, err
	}
	scope = ls.NavigateToScope{Program: program, ExcludeDeclarationFiles: params.ExcludeDeclarationFiles, ExcludeLibraryFiles: params.ExcludeLibraryFiles}
	if params.File != nil {
		scope.File, _, err = fileAndPosition(program, *params.File, 0)
	}
	return scope, err
}

func (s *Session) handleNavigateToNames(ctx context.Context, params *NavigateToNamesParams) ([]string, error) {
	scope, err := s.navigateToScope(&params.NavigateToScopeParams)
	if err != nil {
		return nil, err
	}
	return scope.Names(params.Pattern), nil
}

func (s *Session) handleNavigateToItems(ctx context.Context, params *NavigateToItemsParams) ([]*NavigateToItemResponse, error) {
	scope, err := s.navigateToScope(&params.NavigateToScopeParams)
	if err != nil {
		return nil, err
	}
	conv := lsNavContext{scope.Program}
	return core.Map(scope.Items(ctx, params.Names, params.Limit), func(item *ls.NavigateToItemPayload) *NavigateToItemResponse {
		start, length := conv.span(item.File.FileName(), item.TextSpan)
		return &NavigateToItemResponse{item.Name, item.Kind, item.KindModifiers, string(item.File.FileName()), start, length, item.ContainerName, item.ContainerKind}
	}), nil
}

// RenameInfoParams are the parameters for the getRenameInfo method.
type RenameInfoParams struct {
	Snapshot                            SnapshotID         `json:"snapshot"`
	Project                             project.Handle     `json:"project"`
	File                                DocumentIdentifier `json:"file"`
	Position                            uint32             `json:"position"`
	AllowRenameOfImportPath             *bool              `json:"allowRenameOfImportPath,omitempty"`
	ProvidePrefixAndSuffixTextForRename *bool              `json:"providePrefixAndSuffixTextForRename,omitempty"`
}

// RenameInfoResponse mirrors Strada's RenameInfo (success or failure).
type RenameInfoResponse struct {
	CanRename             bool          `json:"canRename"`
	FileToRename          string        `json:"fileToRename,omitempty"`
	DisplayName           string        `json:"displayName,omitempty"`
	FullDisplayName       string        `json:"fullDisplayName,omitempty"`
	Kind                  string        `json:"kind,omitempty"`
	KindModifiers         *string       `json:"kindModifiers,omitempty"`
	TriggerSpan           *TextSpanWire `json:"triggerSpan,omitempty"`
	LocalizedErrorMessage string        `json:"localizedErrorMessage,omitempty"`
}

// EditsForRenameParams are the parameters for the getEditsForRename method.
type EditsForRenameParams struct {
	Snapshot                            SnapshotID         `json:"snapshot"`
	Project                             project.Handle     `json:"project"`
	File                                DocumentIdentifier `json:"file"`
	Position                            uint32             `json:"position"`
	FindInStrings                       bool               `json:"findInStrings,omitempty"`
	FindInComments                      bool               `json:"findInComments,omitempty"`
	ProvidePrefixAndSuffixTextForRename *bool              `json:"providePrefixAndSuffixTextForRename,omitempty"`
	QuotePreference                     string             `json:"quotePreference,omitempty"`
}

// RenameLocationResponse mirrors Strada's RenameLocation entry.
type RenameLocationResponse struct {
	DocumentSpanResponse
	PrefixText string `json:"prefixText,omitempty"`
	SuffixText string `json:"suffixText,omitempty"`
}

func (s *Session) handleGetRenameInfo(ctx context.Context, params *RenameInfoParams) (*RenameInfoResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}
	sourceFile, internalPos, err := fileAndPosition(program, params.File, params.Position)
	if err != nil {
		return nil, err
	}
	proj := sd.snapshot.ProjectCollection.GetProjectByHandle(params.Project)
	if proj == nil {
		return nil, fmt.Errorf("%w: project not found", ErrClientError)
	}
	// tsgo reads both preferences from the language service. Stock reads an unset
	// one as off, while the project session holds the LSP defaults (on).
	prefs := sd.snapshot.GetPreferences("")
	prefs.ProvidePrefixAndSuffixTextForRename = core.BoolToTristate(params.ProvidePrefixAndSuffixTextForRename != nil && *params.ProvidePrefixAndSuffixTextForRename)
	prefs.AllowRenameOfImportPath = core.BoolToTristate(params.AllowRenameOfImportPath != nil && *params.AllowRenameOfImportPath)
	langSvc := ls.NewLanguageService(proj.ID(), program, &requestPrefsHost{Host: sd.snapshot, prefs: prefs}, "")
	payload := langSvc.GetRenameInfoForAPI(ctx, sourceFile, internalPos)
	resp := &RenameInfoResponse{
		CanRename:             payload.CanRename,
		FileToRename:          payload.FileToRename,
		DisplayName:           payload.DisplayName,
		FullDisplayName:       payload.FullDisplayName,
		Kind:                  payload.Kind,
		LocalizedErrorMessage: payload.LocalizedErrorMessage,
	}
	if payload.CanRename {
		resp.KindModifiers = &payload.KindModifiers
		start, length := lsNavContext{program}.span(sourceFile.FileName(), payload.TriggerSpan)
		resp.TriggerSpan = &TextSpanWire{Start: start, Length: length}
	}
	return resp, nil
}

// @gen-proto-nullable
func (s *Session) handleGetEditsForRename(ctx context.Context, params *EditsForRenameParams) ([]*RenameLocationResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}
	sourceFile, internalPos, err := fileAndPosition(program, params.File, params.Position)
	if err != nil {
		return nil, err
	}
	langSvc, err := s.setupLanguageService(sd.snapshot, program, params.Project, "")
	if err != nil {
		return nil, err
	}
	providePrefixSuffix := params.ProvidePrefixAndSuffixTextForRename != nil && *params.ProvidePrefixAndSuffixTextForRename
	locs := langSvc.FindRenameLocationsForAPI(ctx, sourceFile, internalPos, params.FindInStrings, params.FindInComments, providePrefixSuffix, lsutil.QuotePreference(params.QuotePreference))
	if locs == nil {
		return nil, nil
	}
	conv := lsNavContext{program}
	out := make([]*RenameLocationResponse, 0, len(locs))
	for _, loc := range locs {
		out = append(out, &RenameLocationResponse{
			DocumentSpanResponse: conv.documentSpan(loc.DocumentSpanPayload),
			PrefixText:           loc.PrefixText,
			SuffixText:           loc.SuffixText,
		})
	}
	return out, nil
}

// triBool decodes a tri-state byte (0=unset, 1=true, 2=false).
func triBool(b uint32) *bool {
	switch b {
	case 1:
		t := true
		return &t
	case 2:
		f := false
		return &f
	default:
		return nil
	}
}

// completionInfoResponse shapes a completion list as stock tsserver reports
// it: entries sorted and named like stock (no "?" on optional members),
// element kinds and modifiers, stock's sourced auto-import entries (source,
// sourceDisplay, data, hasAction, isPackageJsonImport), replacement spans and
// commit characters.
func (s *Session) completionInfoResponse(sd *snapshotData, params *GetCompletionsAtPositionParams, program *compiler.Program, sourceFile *ast.SourceFile, result *ls.CompletionList) *CompletionInfoResponse {
	fileName := params.File.ToFileName(program.BaseDirectory())
	inProgram := func(item *ls.CompletionItem) bool {
		return item.AutoImportModule.DeclaredInAny(func(path tspath.PathKey) bool { return program.GetSourceFileByPath(path) != nil })
	}
	offered := result.Items
	if params.ProgramModulesOnly {
		offered = core.Filter(offered, func(item *ls.CompletionItem) bool {
			return item.Data == nil || item.Data.AutoImport == nil || inProgram(item)
		})
	}
	items, providerDeps := filterAutoImportItemsByPackageJsonVisibility(offered, string(fileName), s.FS())
	for _, item := range items {
		// The vscode-derived LSP layer appends "?" to optional members for its
		// client UI; stock tsserver never does — strip it for protocol parity
		// (name only; insertText/filterText were captured before the suffix).
		if item.KindModifiers&lsutil.ScriptElementKindModifierOptional != 0 {
			item.Label = strings.TrimSuffix(item.Label, "?")
		}
	}
	sortCompletionItems(items)
	entries := make([]*CompletionEntryResponse, 0, len(items))
	for _, item := range items {
		entry := &CompletionEntryResponse{
			Name:          item.Label,
			SortText:      item.SortText,
			InsertText:    item.InsertText,
			FilterText:    item.FilterText,
			Detail:        item.Detail,
			ElementKind:   ls.ScriptElementKindString(item.ElementKind),
			KindModifiers: item.KindModifiersText,
		}
		if item.Kind != nil {
			entry.Kind = uint32(*item.Kind)
		}
		if item.LabelDetails != nil && (item.Data == nil || item.Data.AutoImport == nil) {
			// Stock omits labelDetails on auto-import entries — it uses
			// sourceDisplay instead.
			entry.LabelDetails = &CompletionEntryLabelDetailsResponse{
				Detail:      item.LabelDetails.Detail,
				Description: item.LabelDetails.Description,
			}
		}
		if item.Symbol != nil {
			entry.Symbol = sd.newSymbolResponse(item.Symbol, params.Project)
		}
		if item.Data != nil {
			entry.Source = item.Data.Source
			// Stock attaches a data payload to every auto-import entry; consumers
			// key on its presence (volar) or post it back to
			// getCompletionEntryDetails (stock resolves the module via
			// data.fileName + data.exportName). Another entry with a source
			// (`this.` properties, method snippets, switch cases) has neither
			// data nor a sourceDisplay.
			if fix := item.Data.AutoImport; fix != nil {
				entry.HasAction = ptrTrue()
				entry.SourceDisplay = []DisplayPartResponse{{Text: fix.ModuleSpecifier, Kind: "text"}}
				// Provider-covered packages can also be visible in the host
				// program; host-origin candidates must resolve through the host,
				// not the smaller package-json provider.
				if providerDeps != nil &&
					item.AutoImportModule.DeclaredInAny(func(path tspath.PathKey) bool { return providerDeps.Has(declaringPackageName(path)) }) &&
					!inProgram(item) {
					entry.IsPackageJsonImport = ptrTrue()
				}
				entry.Data = &CompletionEntryDataResponse{
					ExportName:        item.AutoImportModule.ExportName,
					FileName:          string(item.AutoImportModule.FileName),
					AmbientModuleName: item.AutoImportModule.AmbientName,
					ModuleSpecifier:   fix.ModuleSpecifier,
					TnbCompletionData: &TnbCompletionDataResponse{AutoImport: fix},
				}
			}
		}
		if item.Preselect != nil && *item.Preselect {
			entry.IsRecommended = ptrTrue()
		}
		entry.IsSnippet = item.InsertTextFormat != nil && *item.InsertTextFormat == lsproto.InsertTextFormatSnippet
		if item.TextEdit != nil && item.TextEdit.TextEdit != nil {
			start, length := sd.lspRangeToSpan(sourceFile, item.TextEdit.TextEdit.Range)
			entry.ReplacementStart = &start
			entry.ReplacementLength = &length
		}
		if item.CommitCharacters != nil {
			entry.CommitCharacters = *item.CommitCharacters
		}
		entries = append(entries, entry)
	}
	resp := &CompletionInfoResponse{
		IsIncomplete:            result.IsIncomplete,
		Entries:                 entries,
		IsGlobalCompletion:      result.IsGlobalCompletion,
		IsMemberCompletion:      result.IsMemberCompletion,
		IsNewIdentifierLocation: result.IsNewIdentifierLocation,
	}
	if result.OptionalReplacementSpan != nil {
		start, length := sd.lspRangeToSpan(sourceFile, *result.OptionalReplacementSpan)
		resp.OptionalSpanStart = &start
		resp.OptionalSpanLength = &length
	}
	if result.ItemDefaults != nil && result.ItemDefaults.CommitCharacters != nil {
		resp.DefaultCommitCharacters = *result.ItemDefaults.CommitCharacters
	}
	return resp
}
