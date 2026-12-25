package api

// TNB additions to package api, kept out of session.go so its in-place patch
// carries only edits to upstream code.

import (
	"context"
	"encoding/base64"
	"fmt"
	"maps"
	"reflect"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/microsoft/TypeScript/tsc/internal/api/encoder"
	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/astnav"
	"github.com/microsoft/TypeScript/tsc/internal/bundled"
	"github.com/microsoft/TypeScript/tsc/internal/checker"
	"github.com/microsoft/TypeScript/tsc/internal/collections"
	"github.com/microsoft/TypeScript/tsc/internal/compiler"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/execute/incremental"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsconv"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsutil"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/nodebuilder"
	"github.com/microsoft/TypeScript/tsc/internal/printer"
	"github.com/microsoft/TypeScript/tsc/internal/project"
	"github.com/microsoft/TypeScript/tsc/internal/tsoptions"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs"
)

// incrementalProgramEntry guards one-time construction of an incremental
// wrapper per program: buildinfo read + changed-files delta computation is
// expensive, so concurrent diagnostic RPCs must share a single build without
// serializing wrapper creation of unrelated projects.
type incrementalProgramEntry struct {
	once    sync.Once
	program *incremental.Program
}

// getIncrementalProgram returns the incremental.Program serving build-state
// diagnostics for an incremental-capable project, creating it on first use
// exactly like the native CLI load path (execute/tsc.go
// performIncrementalCompilation): ReadBuildInfoProgram restores the prior
// per-file state from disk and NewProgram computes the changed-files delta
// against the live program. Non-incremental projects return nil and stay on
// the plain-program path, mirroring the native IsIncremental gate.
func (sd *snapshotData) getIncrementalProgram(program *compiler.Program) *incremental.Program {
	if !program.Options().IsIncremental() {
		return nil
	}
	sd.incrementalProgramsMu.Lock()
	if sd.incrementalPrograms == nil {
		sd.incrementalPrograms = make(map[*compiler.Program]*incrementalProgramEntry)
	}
	entry := sd.incrementalPrograms[program]
	if entry == nil {
		entry = &incrementalProgramEntry{}
		sd.incrementalPrograms[program] = entry
	}
	sd.incrementalProgramsMu.Unlock()
	entry.once.Do(func() {
		host := program.Host()
		oldProgram := incremental.ReadBuildInfoProgram(program.CommandLine(), incremental.NewBuildInfoReader(host), host)
		entry.program = incremental.NewProgram(program, oldProgram, incremental.CreateHost(host), time.Now, false)
	})
	return entry.program
}

// builderFileGraph returns the builder file graph for the program, serving it
// from the incremental wrapper's snapshot when one exists (programToSnapshot
// already ran the identical per-file hash + referenced-files walk to build
// it — recomputing doubled that whole-program cost per project on warm
// vue-tsc -b runs). Results are memoized per program identity; the graph is
// a pure function of the immutable program.
func (sd *snapshotData) builderFileGraph(program *compiler.Program) []incremental.BuilderFileGraphEntry {
	sd.builderGraphMemoMu.Lock()
	if entries, ok := sd.builderGraphMemo[program]; ok {
		sd.builderGraphMemoMu.Unlock()
		return entries
	}
	sd.builderGraphMemoMu.Unlock()

	var entries []incremental.BuilderFileGraphEntry
	if incrementalProgram := sd.getIncrementalProgram(program); incrementalProgram != nil {
		entries = incrementalProgram.BuilderFileGraph()
	}
	if entries == nil {
		entries = incremental.ComputeBuilderFileGraph(program)
	}

	sd.builderGraphMemoMu.Lock()
	if sd.builderGraphMemo == nil {
		sd.builderGraphMemo = make(map[*compiler.Program][]incremental.BuilderFileGraphEntry)
	}
	sd.builderGraphMemo[program] = entries
	sd.builderGraphMemoMu.Unlock()
	return entries
}

// fullSemanticPass runs (or reuses) a whole-program semantic check on the
// given program, returning per-file diagnostics without noEmit filtering —
// the exact form the incremental builder caches per file. The result is
// memoized on the snapshot; canceled passes are not cached.
func (sd *snapshotData) fullSemanticPass(ctx context.Context, program *compiler.Program) map[*ast.SourceFile][]*ast.Diagnostic {
	for {
		sd.semanticDiagMemoMu.Lock()
		if memo := sd.semanticDiagMemo[program]; memo != nil {
			sd.semanticDiagMemoMu.Unlock()
			return memo
		}
		if inflight := sd.semanticDiagInflight[program]; inflight != nil {
			// Another goroutine (build-mode prefetch or a concurrent RPC) is
			// already running the pass — wait for it and re-check the memo.
			sd.semanticDiagMemoMu.Unlock()
			select {
			case <-inflight:
				continue
			case <-ctx.Done():
				return nil
			}
		}
		done := make(chan struct{})
		if sd.semanticDiagInflight == nil {
			sd.semanticDiagInflight = make(map[*compiler.Program]chan struct{})
		}
		sd.semanticDiagInflight[program] = done
		sd.semanticDiagMemoMu.Unlock()

		result := program.GetSemanticDiagnosticsForIncremental(ctx, program.GetSourceFiles())
		sd.semanticDiagMemoMu.Lock()
		if ctx.Err() == nil {
			if sd.semanticDiagMemo == nil {
				sd.semanticDiagMemo = make(map[*compiler.Program]map[*ast.SourceFile][]*ast.Diagnostic)
			}
			sd.semanticDiagMemo[program] = result
		}
		delete(sd.semanticDiagInflight, program)
		sd.semanticDiagMemoMu.Unlock()
		close(done)
		if ctx.Err() != nil {
			return nil
		}
		return result
	}
}

// symbolHasGlobalExports reports whether any declaration of symbol belongs to
// a source file whose module symbol is symbol itself and whose global-exports
// table is non-empty. Stock sets file.symbol.globalExports only for
// `export as namespace` (UMD) modules (bindNamespaceExportDeclaration); tsgo
// keeps the table on the SourceFile (ast.SourceFile.GlobalExports), so the
// wire flag has to be derived here — the JS side installs the globalExports
// accessor exactly when this is true.
func symbolHasGlobalExports(symbol *ast.Symbol) bool {
	for _, decl := range symbol.Declarations() {
		sf := ast.GetSourceFileOfNode(decl)
		if sf != nil && sf.Symbol == symbol && sf.GlobalExports.Len() > 0 {
			return true
		}
	}
	return false
}

func (setup checkerSetup) resolveTypeHandles(ids []TypeID) ([]*checker.Type, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	out := make([]*checker.Type, len(ids))
	for i, id := range ids {
		t, err := setup.resolveTypeHandle(id)
		if err != nil {
			return nil, err
		}
		out[i] = t
	}
	return out, nil
}

// applyOverlayEdits splices a delta push's edits into the session's stored
// overlay text and returns the resulting full content. baseVersion must equal
// the session's count of delta pushes already applied to the file — a
// mismatch means the client and the bridge disagree on the base text, and
// splicing forward would corrupt it silently, so it is an error.
func (s *Session) applyOverlayEdits(path tspath.PathKey, fileName string, f OpenFileWithContent) (string, error) {
	if f.BaseVersion == nil {
		return "", fmt.Errorf("%w: openFilesWithContent edits for %s missing baseVersion", ErrClientError, fileName)
	}
	if s.overlayVersions == nil {
		s.overlayVersions = make(map[tspath.PathKey]int)
	}
	version, ok := s.overlayVersions[path]
	if !ok {
		return "", fmt.Errorf("%w: openFilesWithContent edits for %s have no overlay base (full content never sent)", ErrClientError, fileName)
	}
	if *f.BaseVersion != version {
		return "", fmt.Errorf("%w: openFilesWithContent edits for %s baseVersion %d, session holds %d (host/bridge overlay desync)", ErrClientError, fileName, *f.BaseVersion, version)
	}
	base, ok := s.projectSession.OverlayContent(path)
	if !ok {
		return "", fmt.Errorf("%w: openFilesWithContent edits for %s have no overlay base (full content never sent)", ErrClientError, fileName)
	}
	text := base
	for _, e := range f.Edits {
		var err error
		text, err = spliceUTF16(text, e.Start, e.DeleteLength, e.InsertText)
		if err != nil {
			return "", fmt.Errorf("%w: openFilesWithContent edit for %s out of range: %v", ErrClientError, fileName, err)
		}
	}
	s.overlayVersions[path] = version + 1
	return text, nil
}

// spliceUTF16 applies one edit in UTF-16 code units (stock ScriptInfo's
// native domain) to a Go string. Byte offsets are resolved with a single
// rune walk per boundary — astral characters count as two units.
func spliceUTF16(text string, start, deleteLength int, insert string) (string, error) {
	if start < 0 || deleteLength < 0 {
		return "", fmt.Errorf("negative start/deleteLength (%d/%d)", start, deleteLength)
	}
	startByte, ok := utf16UnitOffsetToByteOffset(text, start)
	if !ok {
		return "", fmt.Errorf("start %d beyond text", start)
	}
	endByte, ok := utf16UnitOffsetToByteOffset(text[startByte:], deleteLength)
	if !ok {
		return "", fmt.Errorf("delete end %d beyond text", start+deleteLength)
	}
	var b strings.Builder
	b.Grow(len(text) - endByte + len(insert))
	b.WriteString(text[:startByte])
	b.WriteString(insert)
	b.WriteString(text[startByte+endByte:])
	return b.String(), nil
}

// utf16UnitOffsetToByteOffset converts a UTF-16 code-unit offset to a byte
// offset; ok=false when the text has fewer units.
func utf16UnitOffsetToByteOffset(s string, units int) (int, bool) {
	if units == 0 {
		return 0, true
	}
	u := 0
	for i, r := range s {
		if u >= units {
			return i, true
		}
		if r > 0xFFFF {
			u += 2
		} else {
			u++
		}
	}
	if u == units {
		return len(s), true
	}
	return 0, false
}

// IsDiskStableDeclarationFileName reports whether fileName names a
// declaration file whose on-disk content is stable for the life of the
// process: node_modules .d.ts and the shipped lib set (bundled:// in embed
// builds, LibPath() files on disk in noembed builds). The parse and encode
// caches key off this single predicate — a changed file re-parses into a
// new AST and misses both caches under its new identity.
func IsDiskStableDeclarationFileName(fileName tspath.RootedFilePath) bool {
	name := fileName.AsString()
	if !tspath.IsDeclarationFileName(name) {
		return false
	}
	if strings.Contains(name, "/node_modules/") || strings.HasPrefix(name, "bundled://") {
		return true
	}
	return strings.HasPrefix(name, bundled.LibPath().AsString()+"/")
}

// encodeSourceFileCached encodes a source file AST into the binary wire format
// with its source file ID set, memoizing the result for disk-stable
// declaration files (see encodedSourceFiles).
func (s *Session) encodeSourceFileCached(sourceFile *ast.SourceFile) ([]byte, error) {
	fileName := sourceFile.FileName()
	cacheable := IsDiskStableDeclarationFileName(fileName)
	if cacheable {
		if cached, ok := s.encodedSourceFiles.Load(sourceFile); ok {
			return cached.([]byte), nil
		}
	}
	data, _, err := encoder.EncodeSourceFile(sourceFile)
	if err != nil {
		return nil, err
	}
	// The ID is the AST's node id, fixed for the cache key's lifetime: set it
	// before the bytes are shared.
	encoder.SetSourceFileID(data, sourceFileNodeID(sourceFile))
	if cacheable {
		s.encodedSourceFiles.Store(sourceFile, data)
	}
	return data, nil
}

// handleGetSymbolsInScopeDedup is getSymbolsInScope in the
// GetSymbolsInScopeResponse split shape: full payloads only for symbols not
// previously delivered by a dedup response on this snapshot. Scope results
// are dominated by globals shared across every query location, so after the
// first call per project the response is mostly bare ids.
func (s *Session) handleGetSymbolsInScopeDedup(ctx context.Context, params *GetSymbolsInScopeParams) (*GetSymbolsInScopeResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	location, err := setup.resolveLocation(params.Location, params.File, params.Position)
	if err != nil {
		return nil, err
	}
	if location == nil {
		return nil, fmt.Errorf("%w: getSymbolsInScopeDedup requires a location", ErrClientError)
	}

	symbols := setup.checker.GetSymbolsInScope(location, ast.SymbolFlags(params.Meaning))
	sd := setup.sd
	resp := &GetSymbolsInScopeResponse{}
	// Partition under one lock pass: ids already sent go to Known; the rest
	// are marked sent now and marshalled in full below (newSymbolResponse
	// re-takes the registry lock, so keep the marshal outside this section).
	var fresh []*ast.Symbol
	sd.symbolRegistryMu.Lock()
	for _, symbol := range symbols {
		id := SymbolHandle(symbol)
		if _, sent := sd.scopeSentSymbols[id]; sent {
			resp.Known = append(resp.Known, id)
		} else {
			sd.scopeSentSymbols[id] = struct{}{}
			fresh = append(fresh, symbol)
		}
	}
	sd.symbolRegistryMu.Unlock()
	if len(fresh) > 0 {
		resp.Symbols = make([]*SymbolResponse, len(fresh))
		for i, symbol := range fresh {
			resp.Symbols[i] = setup.newSymbolResponse(symbol)
		}
	}
	return resp, nil
}

// handleGetResolvedSignatureForSignatureHelp resolves a call-like expression
// under CheckMode.IsForSignatureHelp (with resolved-signature cache cleared).
// ArgumentCount -1 means undefined → use the call's argument-list length
// (stock apparentArgumentCount === undefined falls back to args.length).
func (s *Session) handleGetResolvedSignatureForSignatureHelp(ctx context.Context, params *GetResolvedSignatureForSignatureHelpParams) (*GetResolvedSignatureForSignatureHelpResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	node, err := setup.sd.resolveNodeHandle(setup.program, params.Location)
	if err != nil {
		return nil, err
	}
	if node == nil {
		return &GetResolvedSignatureForSignatureHelpResponse{Candidates: []*SignatureResponse{}}, nil
	}

	argCount := int(params.ArgumentCount)
	if argCount < 0 {
		argCount = len(node.Arguments())
	}

	sig, candidates := checker.GetResolvedSignatureForSignatureHelp(node, argCount, setup.checker)
	resp := &GetResolvedSignatureForSignatureHelpResponse{
		Resolved:   setup.newSignatureResponse(sig),
		Candidates: make([]*SignatureResponse, len(candidates)),
	}
	for i, c := range candidates {
		resp.Candidates[i] = setup.newSignatureResponse(c)
	}
	return resp, nil
}

// handleGetExpandedParameters expands a signature's parameters (including
// union/rest expansion) into groups of full symbol payloads, each owned the way
// newSymbolResponse classifies it.
func (s *Session) handleGetExpandedParameters(ctx context.Context, params *GetExpandedParametersParams) ([][]*SymbolResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	sig, err := setup.resolveSignatureHandle(params.Signature)
	if err != nil {
		return nil, err
	}
	if sig == nil {
		return nil, nil
	}

	groups := setup.checker.GetExpandedParameters(sig, params.SkipUnionExpanding)
	result := make([][]*SymbolResponse, len(groups))
	for i, group := range groups {
		result[i] = make([]*SymbolResponse, len(group))
		for j, sym := range group {
			result[i][j] = setup.newSymbolResponse(sym)
		}
	}
	return result, nil
}

// handleHasEffectiveRestParameter reports whether a signature has an effective rest parameter.
func (s *Session) handleHasEffectiveRestParameter(ctx context.Context, params *HasEffectiveRestParameterParams) (bool, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return false, err
	}
	defer setup.done()

	sig, err := setup.resolveSignatureHandle(params.Signature)
	if err != nil {
		return false, err
	}
	if sig == nil {
		return false, nil
	}
	return setup.checker.HasEffectiveRestParameter(sig), nil
}

// handleGetLocalTypeParametersOfClassOrInterfaceOrTypeAlias returns the local
// type parameters of a class/interface/type-alias symbol. Empty → nil
// (stock undefined).
func (s *Session) handleGetLocalTypeParametersOfClassOrInterfaceOrTypeAlias(ctx context.Context, params *CheckerSymbolParams) ([]*TypeResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	symbol, err := setup.resolveSymbolHandle(params.Symbol)
	if err != nil {
		return nil, err
	}
	if symbol == nil {
		return nil, nil
	}

	tps := setup.checker.GetLocalTypeParametersOfClassOrInterfaceOrTypeAlias(symbol)
	if len(tps) == 0 {
		return nil, nil
	}
	results := make([]*TypeResponse, len(tps))
	for i, t := range tps {
		results[i] = setup.newTypeResponse(t)
	}
	return results, nil
}

// handleGetContextualTypeForObjectLiteralElement returns the contextual type
// for an object-literal element (property/method/shorthand/spread).
func (s *Session) handleGetContextualTypeForObjectLiteralElement(ctx context.Context, params *GetContextualTypeForObjectLiteralElementParams) (*TypeResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	node, err := setup.sd.resolveNodeHandle(setup.program, params.Location)
	if err != nil {
		return nil, err
	}
	if node == nil {
		return nil, nil
	}

	t := setup.checker.GetContextualTypeForObjectLiteralElement(node, checker.ContextFlags(params.ContextFlags))
	if t == nil {
		return nil, nil
	}
	return setup.newTypeResponse(t), nil
}

// handleGetGlobalExportsOfSymbol returns the values of the global-exports
// table of the source file whose module symbol is params.Symbol — the
// `export as namespace` (UMD) case, where stock surfaces the table as
// file.symbol.globalExports. The source file is recovered from the symbol's
// declarations. The table keeps insertion order (TypeScript 7.1's ordered
// symbol tables), so the wire order is run-stable (issue #42).
func (s *Session) handleGetGlobalExportsOfSymbol(ctx context.Context, params *GetSymbolPropertyParams) ([]*SymbolResponse, error) {
	return s.resolveSymbolTablePropertyOfSymbol(ctx, params, func(symbol *ast.Symbol) ast.SymbolTable {
		for _, decl := range symbol.Declarations() {
			if sf := ast.GetSourceFileOfNode(decl); sf != nil && sf.Symbol == symbol && sf.GlobalExports.Len() > 0 {
				return sf.GlobalExports
			}
		}
		return nil
	})
}

// handleGetSymbolDeclarations resolves a symbol by id and returns its full
// response (id/name/flags PLUS declarations + valueDeclaration). This is the
// lazy-upgrade path for "light" symbols (ambient-module and scope
// payloads), which omit declarations to keep the wire small. The symbol is
// already registered in the snapshot registry (newLightSymbolResponse called
// registerSymbol), so no checker/project acquisition is required.
func (s *Session) handleGetSymbolDeclarations(_ context.Context, params *GetSymbolPropertyParams) (*SymbolResponse, error) {
	symbol, sd, projectHandle, release, err := s.resolveSymbolReference(params.Symbol)
	if err != nil {
		return nil, err
	}
	defer release()
	if sd == nil {
		return newFileSymbolResponse(symbol), nil
	}
	return sd.newSymbolResponse(symbol, projectHandle), nil
}

// handleGetSymbolsDeclarations batch-resolves declaration payloads for light
// prefetch symbols. Same registry-only path as handleGetSymbolDeclarations.
func (s *Session) handleGetSymbolsDeclarations(ctx context.Context, params *GetSymbolsDeclarationsParams) ([]*SymbolResponse, error) {
	results := make([]*SymbolResponse, len(params.Symbols))
	for i, ref := range params.Symbols {
		response, err := s.handleGetSymbolDeclarations(ctx, &GetSymbolPropertyParams{Symbol: ref})
		if err != nil {
			return nil, err
		}
		results[i] = response
	}
	return results, nil
}

// handleGetNonOptionalType returns the type with the optional-type marker removed
// (stock checker getNonOptionalType / removeOptionalTypeMarker).
func (s *Session) handleGetNonOptionalType(ctx context.Context, params *GetNonOptionalTypeParams) (*TypeResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return nil, err
	}

	result := setup.checker.GetNonOptionalType(t)
	if result == nil {
		return nil, nil
	}

	return setup.newTypeResponse(result), nil
}

// handleGetUnionType combines types using stock union reduction semantics.
func (s *Session) handleGetUnionType(ctx context.Context, params *GetUnionTypeParams) (*TypeResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	types, err := setup.resolveTypeHandles(params.Types)
	if err != nil {
		return nil, err
	}
	if len(types) == 0 {
		return setup.newTypeResponse(setup.checker.GetNeverType()), nil
	}
	if len(types) == 1 {
		return setup.newTypeResponse(types[0]), nil
	}

	reduction := checker.UnionReduction(params.UnionReduction)
	if reduction < checker.UnionReductionNone || reduction > checker.UnionReductionSubtype {
		return nil, fmt.Errorf("%w: unknown getUnionType unionReduction %d", ErrClientError, params.UnionReduction)
	}
	result := setup.checker.GetUnionTypeEx(types, reduction)
	if result == nil {
		return nil, nil
	}
	return setup.newTypeResponse(result), nil
}

// handleGetPromisedTypeOfPromise returns the awaited value type of a promise-like type.
func (s *Session) handleGetPromisedTypeOfPromise(ctx context.Context, params *CheckerTypeParams) (*TypeResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return nil, err
	}

	result := setup.checker.GetPromisedTypeOfPromise(t)
	if result == nil {
		return nil, nil
	}
	return setup.newTypeResponse(result), nil
}

// handleGetAllPossiblePropertiesOfTypes returns merged properties for a union.
func (s *Session) handleGetAllPossiblePropertiesOfTypes(ctx context.Context, params *CheckerTypesParams) ([]*SymbolResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	types, err := setup.resolveTypeHandles(params.Types)
	if err != nil {
		return nil, err
	}
	if len(types) == 0 {
		return nil, nil
	}

	props := setup.checker.GetAllPossiblePropertiesOfTypes(types)
	if len(props) == 0 {
		return nil, nil
	}

	results := make([]*SymbolResponse, len(props))
	for i, prop := range props {
		results[i] = setup.newSymbolResponse(prop)
	}
	return results, nil
}

// handleIsTypeInvalidDueToUnionDiscriminant mirrors stock checker filtering for union completions.
func (s *Session) handleIsTypeInvalidDueToUnionDiscriminant(ctx context.Context, params *IsTypeInvalidDueToUnionDiscriminantParams) (bool, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return false, err
	}
	defer setup.done()

	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return false, err
	}
	node, err := setup.sd.resolveNodeHandle(setup.program, params.Location)
	if err != nil {
		return false, err
	}
	if node == nil || (node.Kind != ast.KindObjectLiteralExpression && node.Kind != ast.KindJsxAttributes) {
		return false, nil
	}

	return setup.checker.IsTypeInvalidDueToUnionDiscriminant(t, node), nil
}

// handleTypeHasCallOrConstructSignatures reports whether a type is callable/constructable.
func (s *Session) handleTypeHasCallOrConstructSignatures(ctx context.Context, params *CheckerTypeParams) (bool, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return false, err
	}
	defer setup.done()

	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return false, err
	}

	return setup.checker.TypeHasCallOrConstructSignatures(t), nil
}

// handleGetPropertiesForObjectExpression mirrors the whole stock
// Completions.getPropertiesForObjectExpression + getApparentProperties pipeline
// (see typescript-go/internal/ls/completions.go) in one round trip, returning
// every intermediate verdict so the client can seed its per-call caches: the
// stock services code still drives the same sequence of checker calls, but each
// of them becomes a cache hit instead of a synchronous NAPI round trip.
func (s *Session) handleGetPropertiesForObjectExpression(ctx context.Context, params *GetPropertiesForObjectExpressionParams) (*GetPropertiesForObjectExpressionResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	contextualType, err := setup.resolveTypeHandle(params.ContextualType)
	if err != nil {
		return nil, err
	}
	var completionsType *checker.Type
	if params.CompletionsType != 0 {
		completionsType, err = setup.resolveTypeHandle(params.CompletionsType)
		if err != nil {
			return nil, err
		}
	}
	node, err := setup.sd.resolveNodeHandle(setup.program, params.Location)
	if err != nil {
		return nil, err
	}
	if node == nil || (node.Kind != ast.KindObjectLiteralExpression && node.Kind != ast.KindJsxAttributes) {
		return nil, nil
	}

	ch := setup.checker
	containsNonPublicProperties := func(props []*ast.Symbol) bool {
		for _, p := range props {
			if checker.GetDeclarationModifierFlagsFromSymbol(p)&ast.ModifierFlagsNonPublicAccessibilityModifier != 0 {
				return true
			}
		}
		return false
	}

	var members []*checker.Type
	if contextualType.IsUnion() {
		members = contextualType.Types()
	} else {
		members = []*checker.Type{contextualType}
	}

	resp := &GetPropertiesForObjectExpressionResponse{}
	promiseFiltered := make([]*checker.Type, 0, len(members))
	for _, m := range members {
		promised := ch.GetPromisedTypeOfPromise(m)
		resp.Members = append(resp.Members, &ObjectExpressionMemberResponse{
			Type:         setup.newTypeResponse(m),
			PromisedType: setup.newTypeResponse(promised),
		})
		if promised == nil {
			promiseFiltered = append(promiseFiltered, m)
		}
	}
	promiseFilteredType := ch.GetUnionType(promiseFiltered)
	resp.PromiseFilteredType = setup.newTypeResponse(promiseFilteredType)

	finalType := promiseFilteredType
	hasCompletionsType := completionsType != nil && completionsType != contextualType
	if hasCompletionsType && completionsType.Flags()&checker.TypeFlagsAnyOrUnknown == 0 {
		finalType = ch.GetUnionType([]*checker.Type{promiseFilteredType, completionsType})
		resp.MergedType = setup.newTypeResponse(finalType)
	}

	var properties []*ast.Symbol
	if finalType.IsUnion() {
		finalMembers := finalType.Types()
		filtered := make([]*checker.Type, 0, len(finalMembers))
		for _, m := range finalMembers {
			fm := &ObjectExpressionFinalMemberResponse{Type: setup.newTypeResponse(m)}
			resp.FinalMembers = append(resp.FinalMembers, fm)
			// Stock short-circuits on primitives before any checker call, so
			// skip the verdicts it will never ask for.
			if m.Flags()&checker.TypeFlagsPrimitive != 0 {
				continue
			}
			fm.IsArrayLike = ch.IsArrayLikeType(m)
			fm.InvalidDueToDiscriminant = ch.IsTypeInvalidDueToUnionDiscriminant(m, node)
			fm.HasCallOrConstruct = ch.TypeHasCallOrConstructSignatures(m)
			classNonPublic := false
			if m.IsClass() {
				apparent := ch.GetApparentProperties(m)
				fm.ApparentProperties = make([]*SymbolResponse, len(apparent))
				for i, p := range apparent {
					fm.ApparentProperties[i] = setup.newSymbolResponse(p)
				}
				classNonPublic = containsNonPublicProperties(apparent)
			}
			if fm.IsArrayLike || fm.InvalidDueToDiscriminant || fm.HasCallOrConstruct || classNonPublic {
				continue
			}
			filtered = append(filtered, m)
			resp.FilteredTypes = append(resp.FilteredTypes, fm.Type.Id)
		}
		properties = ch.GetAllPossiblePropertiesOfTypes(filtered)
	} else {
		properties = ch.GetApparentProperties(finalType)
	}
	resp.Properties = make([]*SymbolResponse, len(properties))
	for i, p := range properties {
		resp.Properties[i] = setup.newSymbolResponse(p)
	}
	return resp, nil
}

// handleIsDeclarationVisible reports whether a declaration node is visible for
// declaration-emit purposes (TypeChecker.isDeclarationVisible in Strada).
func (s *Session) handleIsDeclarationVisible(ctx context.Context, params *CheckerNodeParams) (bool, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return false, err
	}
	defer setup.done()

	node, err := setup.sd.resolveNodeHandle(setup.program, params.Location)
	if err != nil {
		return false, err
	}
	if node == nil {
		return false, nil
	}

	return setup.checker.NewEmitResolver(printer.NewEmitContext()).IsDeclarationVisible(node), nil
}

// handleTryGetThisTypeAt returns the type of `this` at a node location, if any.
func (s *Session) handleTryGetThisTypeAt(ctx context.Context, params *TryGetThisTypeAtParams) (*TypeResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	node, err := setup.sd.resolveNodeHandle(setup.program, params.Location)
	if err != nil {
		return nil, err
	}
	if node == nil {
		return nil, nil
	}

	var container *ast.Node
	if params.Container != "" {
		container, err = setup.sd.resolveNodeHandle(setup.program, params.Container)
		if err != nil {
			return nil, err
		}
	}

	t := setup.checker.TryGetThisTypeAtEx(node, params.IncludeGlobalThis, container)
	if t == nil {
		return nil, nil
	}

	return setup.newTypeResponse(t), nil
}

// handleAreValidPropertyAccessesForCompletions reports, per property symbol,
// whether it is accessible from a property-access location (completion
// filtering). A whole member list is one request.
func (s *Session) handleAreValidPropertyAccessesForCompletions(ctx context.Context, params *AreValidPropertyAccessesForCompletionsParams) ([]bool, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	valid := make([]bool, len(params.Symbols))
	node, err := setup.sd.resolveNodeHandle(setup.program, params.Location)
	if err != nil {
		return nil, err
	}
	if node == nil {
		return valid, nil
	}

	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return nil, err
	}

	for i, id := range params.Symbols {
		symbol, err := setup.resolveSymbolHandle(id)
		if err != nil {
			return nil, err
		}
		valid[i] = symbol != nil && setup.checker.IsValidPropertyAccessForCompletions(node, t, symbol)
	}
	return valid, nil
}

// handleGetTypeArgumentConstraint returns the constraint type for a type-argument TypeNode.
func (s *Session) handleGetTypeArgumentConstraint(ctx context.Context, params *CheckerNodeParams) (*TypeResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	node, err := setup.sd.resolveNodeHandle(setup.program, params.Location)
	if err != nil {
		return nil, err
	}
	if node == nil {
		return nil, nil
	}

	t := setup.checker.GetTypeArgumentConstraint(node)
	if t == nil {
		return nil, nil
	}
	return setup.newTypeResponse(t), nil
}

// handleGetExportsAndPropertiesOfModule returns module exports plus export=
// value properties (stock getExportsAndPropertiesOfModule).
func (s *Session) handleGetExportsAndPropertiesOfModule(ctx context.Context, params *CheckerSymbolParams) ([]*SymbolResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	symbol, err := setup.resolveSymbolHandle(params.Symbol)
	if err != nil {
		return nil, err
	}
	if symbol == nil {
		return nil, nil
	}

	exports := setup.checker.GetExportsAndPropertiesOfModule(symbol)
	results := make([]*SymbolResponse, len(exports))
	for i, exp := range exports {
		results[i] = setup.newSymbolResponse(exp)
	}
	return results, nil
}

// handleIsPropertyAccessible reports whether a property is accessible from a node.
func (s *Session) handleIsPropertyAccessible(ctx context.Context, params *IsPropertyAccessibleParams) (bool, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return false, err
	}
	defer setup.done()

	node, err := setup.sd.resolveNodeHandle(setup.program, params.Location)
	if err != nil {
		return false, err
	}
	if node == nil {
		return false, nil
	}

	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return false, err
	}

	symbol, err := setup.resolveSymbolHandle(params.Symbol)
	if err != nil {
		return false, err
	}
	if symbol == nil {
		return false, nil
	}

	return setup.checker.IsPropertyAccessible(node, params.IsSuper, params.IsWrite, t, symbol), nil
}

// handleGetAccessibleSymbolChain returns an accessible alias chain, or nil when
// no chain exists (stock undefined — not an empty array).
func (s *Session) handleGetAccessibleSymbolChain(ctx context.Context, params *GetAccessibleSymbolChainParams) ([]*SymbolResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	symbol, err := setup.resolveSymbolHandle(params.Symbol)
	if err != nil {
		return nil, err
	}
	if symbol == nil {
		return nil, nil
	}

	var enclosing *ast.Node
	if params.EnclosingDeclaration != "" {
		enclosing, err = setup.sd.resolveNodeHandle(setup.program, params.EnclosingDeclaration)
		if err != nil {
			return nil, err
		}
	}

	chain := setup.checker.GetAccessibleSymbolChain(symbol, enclosing, ast.SymbolFlags(params.Meaning), params.UseOnlyExternalAliasing)
	// Stock returns undefined when no chain exists — Go may yield nil or empty
	// slice; both must marshal as JSON null so the JS client returns undefined
	// (not []). A real empty chain does not occur for accessible lookups.
	if len(chain) == 0 {
		return nil, nil
	}
	results := make([]*SymbolResponse, len(chain))
	for i, sym := range chain {
		results[i] = setup.newSymbolResponse(sym)
	}
	return results, nil
}

// handleGetContextualTypeForJsxAttribute returns the contextual type of a JSX
// attribute (Go has no contextFlags; LS callers omit flags).
func (s *Session) handleGetContextualTypeForJsxAttribute(ctx context.Context, params *CheckerNodeParams) (*TypeResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	node, err := setup.sd.resolveNodeHandle(setup.program, params.Location)
	if err != nil {
		return nil, err
	}
	if node == nil {
		return nil, nil
	}

	t := setup.checker.GetContextualTypeForJsxAttribute(node)
	if t == nil {
		return nil, nil
	}
	return setup.newTypeResponse(t), nil
}

// handleAreValidPropertyAccesses reports, per property name, whether it is a
// valid property access on a node. A whole member list is one request.
func (s *Session) handleAreValidPropertyAccesses(ctx context.Context, params *AreValidPropertyAccessesParams) ([]bool, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	valid := make([]bool, len(params.PropertyNames))
	node, err := setup.sd.resolveNodeHandle(setup.program, params.Location)
	if err != nil {
		return nil, err
	}
	if node == nil {
		return valid, nil
	}

	for i, name := range params.PropertyNames {
		valid[i] = setup.checker.IsValidPropertyAccess(node, name)
	}
	return valid, nil
}

// handleGetCandidateSignaturesForStringLiteralCompletions returns candidate
// signatures for string-literal argument completions.
func (s *Session) handleGetCandidateSignaturesForStringLiteralCompletions(ctx context.Context, params *GetCandidateSignaturesForStringLiteralCompletionsParams) ([]*SignatureResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	call, err := setup.sd.resolveNodeHandle(setup.program, params.Call)
	if err != nil {
		return nil, err
	}
	if call == nil {
		return nil, nil
	}

	editing, err := setup.sd.resolveNodeHandle(setup.program, params.EditingArgument)
	if err != nil {
		return nil, err
	}
	if editing == nil {
		return nil, nil
	}

	sigs := setup.checker.GetCandidateSignaturesForStringLiteralCompletions(call, editing)
	results := make([]*SignatureResponse, len(sigs))
	for i, sig := range sigs {
		results[i] = setup.newSignatureResponse(sig)
	}
	return results, nil
}

// handleIsNullableType reports whether a type is nullable.
func (s *Session) handleIsNullableType(ctx context.Context, params *CheckerTypeParams) (bool, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return false, err
	}
	defer setup.done()

	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return false, err
	}
	return setup.checker.IsNullableType(t), nil
}

// handleGetElementTypeOfArrayType returns the element type of an array type.
func (s *Session) handleGetElementTypeOfArrayType(ctx context.Context, params *CheckerTypeParams) (*TypeResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return nil, err
	}

	result := setup.checker.GetElementTypeOfArrayType(t)
	if result == nil {
		return nil, nil
	}
	return setup.newTypeResponse(result), nil
}

// handleGetTypeOfPropertyOfContextualType returns the type of a named property of a contextual type.
func (s *Session) handleGetTypeOfPropertyOfContextualType(ctx context.Context, params *GetPropertyOfTypeParams) (*TypeResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return nil, err
	}

	result := setup.checker.GetTypeOfPropertyOfContextualType(t, params.Name)
	if result == nil {
		return nil, nil
	}
	return setup.newTypeResponse(result), nil
}

// handleFillMissingTypeArguments fills missing type arguments using defaults.
func (s *Session) handleFillMissingTypeArguments(ctx context.Context, params *FillMissingTypeArgumentsParams) ([]*TypeResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	typeArgs, err := setup.resolveTypeHandles(params.TypeArguments)
	if err != nil {
		return nil, err
	}
	typeParams, err := setup.resolveTypeHandles(params.TypeParameters)
	if err != nil {
		return nil, err
	}

	filled := setup.checker.FillMissingTypeArguments(typeArgs, typeParams, int(params.MinTypeArgumentCount), params.IsJavaScriptImplicitAny)
	if filled == nil {
		return []*TypeResponse{}, nil
	}
	results := make([]*TypeResponse, len(filled))
	for i, t := range filled {
		results[i] = setup.newTypeResponse(t)
	}
	return results, nil
}

// handleGetWidenedLiteralType returns the widened literal type.
func (s *Session) handleGetWidenedLiteralType(ctx context.Context, params *CheckerTypeParams) (*TypeResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return nil, err
	}

	result := setup.checker.GetWidenedLiteralType(t)
	if result == nil {
		return nil, nil
	}
	return setup.newTypeResponse(result), nil
}

// handleGetUnmatchedProperties returns properties on target unmatched by source.
func (s *Session) handleGetUnmatchedProperties(ctx context.Context, params *GetUnmatchedPropertiesParams) ([]*SymbolResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	source, err := setup.resolveTypeHandle(params.Source)
	if err != nil {
		return nil, err
	}
	target, err := setup.resolveTypeHandle(params.Target)
	if err != nil {
		return nil, err
	}

	props := setup.checker.GetUnmatchedProperties(source, target, params.RequireOptionalProperties, params.MatchDiscriminantProperties)
	results := make([]*SymbolResponse, len(props))
	for i, prop := range props {
		results[i] = setup.newSymbolResponse(prop)
	}
	return results, nil
}

// handleIsEmptyAnonymousObjectType reports whether a type is an empty anonymous object.
func (s *Session) handleIsEmptyAnonymousObjectType(ctx context.Context, params *CheckerTypeParams) (bool, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return false, err
	}
	defer setup.done()

	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return false, err
	}
	return setup.checker.IsEmptyAnonymousObjectType(t), nil
}

// handleIsLibType reports whether a type is declared in a lib file.
func (s *Session) handleIsLibType(ctx context.Context, params *CheckerTypeParams) (bool, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return false, err
	}
	defer setup.done()

	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return false, err
	}
	return setup.checker.IsLibType(t), nil
}

// handleSymbolIsValue reports whether a symbol is a value.
func (s *Session) handleSymbolIsValue(ctx context.Context, params *CheckerSymbolParams) (bool, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return false, err
	}
	defer setup.done()

	symbol, err := setup.resolveSymbolHandle(params.Symbol)
	if err != nil {
		return false, err
	}
	if symbol == nil {
		return false, nil
	}
	return setup.checker.SymbolIsValue(symbol), nil
}

// handleGetModuleSymbolForSourceFile returns the module symbol bound to an external source file.
func (s *Session) handleGetModuleSymbolForSourceFile(ctx context.Context, params *GetSourceFileParams) (*SymbolResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	sourceFile := setup.program.GetSourceFile(params.File.ToFileName(setup.program.BaseDirectory()))
	if sourceFile == nil || sourceFile.Symbol == nil {
		return nil, nil
	}

	return setup.newSymbolResponse(sourceFile.Symbol), nil
}

// handleResolveExternalModuleSymbol resolves a module symbol to its export= target
// (with CJS merge), matching stock checker.resolveExternalModuleSymbol.
func (s *Session) handleResolveExternalModuleSymbol(ctx context.Context, params *CheckerSymbolParams) (*SymbolResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	symbol, err := setup.resolveSymbolHandle(params.Symbol)
	if err != nil {
		return nil, err
	}
	if symbol == nil {
		return nil, nil
	}

	resolved := setup.checker.ResolveExternalModuleSymbol(symbol)
	if resolved == nil {
		return nil, nil
	}

	return setup.newSymbolResponse(resolved), nil
}

// handleEmit runs the program emitter and returns the produced files for the JS
// host to write — keeping --noEmit, Volar output redirection, and build-mode
// writeFile wrapping under the host's control rather than writing from Go.
func (s *Session) handleEmitToHost(ctx context.Context, params *EmitToHostParams) (*EmitToHostResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}
	sourceFile, err := s.resolveOptionalSourceFile(program, params.File)
	if err != nil {
		return nil, err
	}

	// Emit gates stock applies in program.emit, driven by the program's
	// options (which the client host's effective options now feed — CLI-only
	// flags included): --noEmit skips emit outright (forced d.ts emit of
	// referenced projects excepted), --emitDeclarationOnly narrows the default
	// EmitOnly to declarations.
	options := program.Options()
	if options.NoEmit.IsTrue() && !params.ForceDtsEmit {
		return &EmitToHostResponse{EmitSkipped: true}, nil
	}

	emitOnly := compiler.EmitAll
	if params.EmitOnly != nil && compiler.EmitOnly(*params.EmitOnly) == compiler.EmitOnlyBuilderSignature {
		emitOnly = compiler.EmitOnlyBuilderSignature
	} else if params.ForceDtsEmit {
		// Forced declaration emit: TypeScript 7.1 spells 7.0's
		// EmitOnlyForcedDts as declarations plus ForceEmit.
		emitOnly = compiler.EmitOnlyDts
	} else if params.EmitOnly != nil {
		switch only := compiler.EmitOnly(*params.EmitOnly); only {
		case compiler.EmitAll, compiler.EmitOnlyJs, compiler.EmitOnlyDts:
			emitOnly = only
		default:
			return nil, fmt.Errorf("%w: emitOnly %d", ErrClientError, *params.EmitOnly)
		}
	} else if options.EmitDeclarationOnly.IsTrue() {
		emitOnly = compiler.EmitOnlyDts
	}
	var targetSourceFiles []*ast.SourceFile
	if sourceFile != nil {
		targetSourceFiles = []*ast.SourceFile{sourceFile}
	}

	emit := program.Emit
	if params.ForBuildInfo {
		if sourceFile == nil {
			return nil, fmt.Errorf("%w: an emit for the build info names its file", ErrClientError)
		}
		if incrementalProgram := sd.getIncrementalProgram(program); incrementalProgram != nil {
			emit = func(ctx context.Context, options compiler.EmitOptions) *compiler.EmitResult {
				return incrementalProgram.EmitForHost(ctx, sourceFile, options, params.Force)
			}
		}
	}

	var mu sync.Mutex
	var outputs []*EmitToHostOutputFile
	result := emit(ctx, compiler.EmitOptions{
		TargetSourceFiles: targetSourceFiles,
		EmitOnly:          emitOnly,
		ForceEmit:         params.ForceDtsEmit,
		WriteFile: func(fileName tspath.RootedFilePath, text string, data *compiler.WriteFileData) error {
			text, byteOrderMark := strings.CutPrefix(text, "\uFEFF")
			output := &EmitToHostOutputFile{
				FileName:           string(fileName),
				Text:               text,
				WriteByteOrderMark: byteOrderMark,
				SourceFile:         string(data.SourceFile.FileName()),
				Diagnostics:        NewDiagnosticResponses(data.Diagnostics),
			}
			if data.SourceMapUrlPos != -1 {
				pos := int(core.UTF16Len(text[:data.SourceMapUrlPos]))
				output.SourceMapUrlPos = &pos
			}
			mu.Lock()
			outputs = append(outputs, output)
			mu.Unlock()
			return nil
		},
	})
	if result == nil {
		return &EmitToHostResponse{EmitSkipped: true}, nil
	}
	return &EmitToHostResponse{
		EmitSkipped:  result.EmitSkipped,
		Diagnostics:  NewDiagnosticResponses(result.Diagnostics),
		EmittedFiles: core.Map(result.EmittedFiles, tspath.RootedFilePath.AsString),
		OutputFiles:  outputs,
	}, nil
}

// handleGetTextVersion answers the version that a .tsbuildinfo has for a file with
// this text, so that the JS solution builder can see that a file with a newer time
// has not changed.
func (s *Session) handleGetTextVersion(params *GetTextVersionParams) (string, error) {
	return incremental.ComputeHash(params.Text, false), nil
}

// handleEmitBuildInfo serializes the project's incremental build state to
// .tsbuildinfo content and returns it for the JS host to write — mirroring
// handleEmit's contract (host owns file I/O). It reuses the execute/incremental
// machinery end to end: the prior buildinfo is read from disk to seed the old
// state (so unchanged-file diagnostics/signatures are reused exactly like
// `tsgo --build`), the snapshot's semantic-diagnostics cache is populated via
// the incremental affected-files path, and snapshotToBuildInfo does the
// serialization. No buildinfo logic is duplicated here.
func (s *Session) handleEmitBuildInfo(ctx context.Context, params *EmitBuildInfoParams) (*EmitToHostResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}

	// Incremental-capable projects serialize the same wrapper that served
	// this run's diagnostic RPCs (getIncrementalProgram): its per-file cache
	// already holds the buildinfo-restored diagnostics plus any re-checked
	// affected files, so no state is rebuilt or re-read here.
	incrementalProgram := sd.getIncrementalProgram(program)
	if incrementalProgram == nil {
		config := program.CommandLine()
		// In `tsc -b` the build flag reaches every project's options via the CLI
		// merge; API projects are parsed from the tsconfig alone, so layer it here.
		// Without it GetBuildInfoFileName resolves to "" for non-incremental
		// projects and no buildinfo would ever be produced in build mode.
		if params.Build && !config.CompilerOptions().Build.IsTrue() {
			buildOptions := config.CompilerOptions().Clone()
			buildOptions.Build = core.TSTrue
			config = config.WithCompilerOptions(buildOptions)
		}
		host := program.Host()
		oldProgram := incremental.ReadBuildInfoProgram(config, incremental.NewBuildInfoReader(host), host)
		incrementalProgram = incremental.NewProgramWithOptions(program, oldProgram, incremental.CreateHost(host), config.CompilerOptions())

		// Reuse the whole-program semantic pass already computed on this live
		// program during this run (getDiagnosticsBatch waits for it): seed the
		// snapshot's per-file diagnostics cache from it instead of re-checking.
		// GetSemanticDiagnostics below then only performs the incremental
		// affected-files bookkeeping and fills any files the pass didn't cover.
		// Files left uncached would be encoded as check-pending in the buildinfo
		// and defeat up-to-date detection.
		sd.seedFromSemanticDiagMemo(incrementalProgram, program)
	}
	incrementalProgram.GetSemanticDiagnostics(ctx, nil)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}

	if program.Options().IsIncremental() {
		for i := range params.NotWritten {
			file, err := s.resolveOptionalSourceFile(program, &params.NotWritten[i])
			if err != nil {
				return nil, err
			}
			incrementalProgram.MarkNotWritten(file)
		}
	}

	// The JS builder owns the emit-pending decision and only issues this RPC
	// when a buildinfo write is due (stock Program.emitBuildInfo also writes
	// unconditionally at this layer). Forcing the write keeps the buildinfo
	// mtime fresh, which the solution builder's up-to-date checks rely on.
	incrementalProgram.MarkBuildInfoEmitPending()

	var mu sync.Mutex
	var outputs []*EmitToHostOutputFile
	result := incrementalProgram.EmitBuildInfoFile(ctx, compiler.EmitOptions{
		WriteFile: func(fileName tspath.RootedFilePath, text string, _ *compiler.WriteFileData) error {
			mu.Lock()
			outputs = append(outputs, &EmitToHostOutputFile{FileName: string(fileName), Text: text})
			mu.Unlock()
			return nil
		},
	})
	if result == nil {
		// Nothing pending: prior buildinfo on disk is already current.
		return &EmitToHostResponse{EmitSkipped: true}, nil
	}
	return &EmitToHostResponse{
		EmitSkipped:  result.EmitSkipped,
		Diagnostics:  NewDiagnosticResponses(result.Diagnostics),
		EmittedFiles: core.Map(result.EmittedFiles, tspath.RootedFilePath.AsString),
		OutputFiles:  outputs,
	}, nil
}

// scriptKindToLanguageKind decodes an openFilesWithContent entry's script
// kind (a core.ScriptKind value) to the overlay's LanguageKind. When the host
// sends virtual TS for a .vue path the kind must be honoured — the file
// extension alone is not enough. Unknown (0) leaves the kind to the file
// name. No host serves content as 7 (stock's Deferred, reserved by
// TypeScript 7.1) or External: those and any other value are an error.
func scriptKindToLanguageKind(fileName string, scriptKind int) (lsproto.LanguageKind, error) {
	switch core.ScriptKind(scriptKind) {
	case core.ScriptKindUnknown:
		return "", nil
	case core.ScriptKindTS:
		return lsproto.LanguageKindTypeScript, nil
	case core.ScriptKindJS:
		return lsproto.LanguageKindJavaScript, nil
	case core.ScriptKindJSX:
		return lsproto.LanguageKindJavaScriptReact, nil
	case core.ScriptKindTSX:
		return lsproto.LanguageKindTypeScriptReact, nil
	case core.ScriptKindJSON:
		return lsproto.LanguageKindJSON, nil
	default:
		return "", fmt.Errorf("%w: openFilesWithContent %s: unsupported script kind %d", ErrClientError, fileName, scriptKind)
	}
}

// scriptKindDeferredWire is stock's ScriptKind.Deferred, the kind Volar
// registers its extensions with. TypeScript 7.1 removed the kind and keeps
// the value reserved; the bridge serves such files as TS.
const scriptKindDeferredWire = 7

// decodeExtraFileExtensions is the one decode point of the host's extension
// registration (stock's extraFileExtensions). Extensions are normalized to a
// leading dot: Volar's registration carries "vue", the root-name scan ".vue".
func decodeExtraFileExtensions(wire []ExtraFileExtensionWire) ([]tsoptions.FileExtensionInfo, error) {
	if wire == nil {
		return nil, nil
	}
	extras := make([]tsoptions.FileExtensionInfo, 0, len(wire))
	for _, e := range wire {
		kind := core.ScriptKind(e.ScriptKind)
		switch kind {
		case core.ScriptKindJS, core.ScriptKindJSX, core.ScriptKindTS, core.ScriptKindTSX:
		case scriptKindDeferredWire:
			kind = core.ScriptKindTS
		default:
			return nil, fmt.Errorf("%w: extraFileExtensions %q: unsupported script kind %d", ErrClientError, e.Extension, e.ScriptKind)
		}
		extension := e.Extension
		if !strings.HasPrefix(extension, ".") {
			extension = "." + extension
		}
		extras = append(extras, tsoptions.FileExtensionInfo{Extension: extension, ScriptKind: kind})
	}
	return extras, nil
}

func (s *Session) apiReferences(params []ReferencedProjectParams) (map[tspath.PathKey]*project.APIReference, error) {
	if len(params) == 0 {
		return nil, nil
	}
	s.referenceOptionsMu.Lock()
	defer s.referenceOptionsMu.Unlock()
	if s.referenceOptions == nil {
		s.referenceOptions = make(map[tspath.PathKey]*project.APIReference)
	}
	references := make(map[tspath.PathKey]*project.APIReference, len(params))
	for _, p := range params {
		fileName := p.File.ToFileName(s.currentDirectory())
		path := s.pathKey(fileName)
		held := s.referenceOptions[path]
		if p.CompilerOptions != nil {
			p.CompilerOptions.ConfigFilePath = fileName
			// The same options stay the same reference: another one rebuilds the programs.
			if held == nil || !reflect.DeepEqual(held.Options, p.CompilerOptions) {
				held = &project.APIReference{Options: p.CompilerOptions}
				s.referenceOptions[path] = held
			}
		} else if held == nil {
			return nil, fmt.Errorf("%w: referencedProjects: no options were given for %s", ErrClientError, fileName)
		}
		references[path] = held
	}
	return references, nil
}

// addBridgeSnapshotRequest adds what the bridge's requests carry beyond
// upstream's: the client's effective compiler options and references per project, and
// host-computed root files for every project this request keeps open (new
// ref or already held).
func (s *Session) addBridgeSnapshotRequest(changes *SnapshotRequestChangesParams, apiRequest *project.APISnapshotRequest) error {
	for _, p := range changes.ProjectOptions {
		if p.CompilerOptions == nil {
			continue
		}
		extras, err := decodeExtraFileExtensions(p.ExtraFileExtensions)
		if err != nil {
			return err
		}
		if apiRequest.ProjectOptions == nil {
			apiRequest.ProjectOptions = make(map[tspath.RootedFilePath]*project.APIProjectOptions, len(changes.ProjectOptions))
		}
		references, err := s.apiReferences(p.ReferencedProjects)
		if err != nil {
			return err
		}
		apiRequest.ProjectOptions[p.File.ToFileName(s.currentDirectory())] = &project.APIProjectOptions{
			CompilerOptions:     p.CompilerOptions,
			ProjectReferences:   p.ProjectReferences,
			ExtraFileExtensions: extras,
			HostExtensions:      p.ImportedExtensions,
			RootExtensions:      p.RootExtensions,
			TypingsLocation:     tspath.RootedDirectoryPath(p.TypingsLocation),
			References:          references,
		}
	}
	if changes.AdditionalFiles != nil && len(changes.OpenProjects) > 0 {
		files := make([]tspath.RootedFilePath, 0, len(changes.AdditionalFiles))
		for _, f := range changes.AdditionalFiles {
			files = append(files, f.ToFileName(s.currentDirectory()))
		}
		apiRequest.AdditionalFiles = make(map[tspath.RootedFilePath][]tspath.RootedFilePath, len(changes.OpenProjects))
		for _, p := range changes.OpenProjects {
			apiRequest.AdditionalFiles[p.ToFileName(s.currentDirectory())] = files
		}
	}
	return nil
}

// applyLanguageServerBridgeChanges applies the session-state part of a
// language-server snapshot request before the update builds the snapshot:
// the host's extension registration, and host-fed file content as overlays
// enqueued on the project session, so the update flushes them all at once
// and builds ONE snapshot (not one per DidOpenFile). This makes the client
// host the single source of truth for file content (no disk double-read, and
// Volar's virtual TS for .vue/.mdx can be injected). ContentOverride replaces
// on-disk content for files the tsconfig already lists instead of treating
// them as separate LSP opens. Runs under languageServerUpdateMu, after the
// request's opens and closes were reconciled with the session's.
func (s *Session) applyLanguageServerBridgeChanges(changes *GetCurrentLanguageServerSnapshotParams, update *languageServerSnapshotUpdate) error {
	if len(changes.ExtraFileExtensions) > 0 {
		extras, err := decodeExtraFileExtensions(changes.ExtraFileExtensions)
		if err != nil {
			return err
		}
		s.projectSession.SetAPIExtraFileExtensions(extras)
	}

	apiRequest := update.request
	apiRequest.UserPreferences = changes.UserPreferences
	apiRequest.CompareDisk = changes.CompareDisk
	// A file this session fed content for that the request closes: enqueue an
	// LSP-style close so the overlay goes with this snapshot.
	var closeChanges []project.FileChange
	for path := range apiRequest.CloseFiles.Keys() {
		if uri, ok := s.overlayOpenFiles[path]; ok {
			closeChanges = append(closeChanges, project.FileChange{Kind: project.FileChangeKindClose, URI: uri})
			delete(s.overlayOpenFiles, path)
			delete(s.overlayVersions, path)
		}
	}

	var openChanges []project.FileChange
	for _, f := range changes.OpenFilesWithContent {
		// The overlay is filed under its URI's file name, and a URI spells a
		// drive letter in lower case: key the request by that same name, or on a
		// case-sensitive host "D:/x.ts" is opened while the overlay is "d:/x.ts".
		uri := lsconv.FileNameToDocumentURI(tspath.ToRootedFilePath(f.FileName, s.currentDirectory()))
		fileName := uri.FileName()
		path := s.pathKey(fileName)
		languageKind, err := scriptKindToLanguageKind(f.FileName, f.ScriptKind)
		if err != nil {
			return err
		}
		content := f.Content
		if len(f.Edits) > 0 {
			content, err = s.applyOverlayEdits(path, string(fileName), f)
			if err != nil {
				return err
			}
		} else {
			if s.overlayVersions == nil {
				s.overlayVersions = make(map[tspath.PathKey]int)
			}
			s.overlayVersions[path] = 0
		}
		// API-open the file so it is assigned to a configured project (as
		// textDocument/didOpen does): an overlay alone does not add root
		// files such as .vue that tsconfig discovery skips.
		if !update.openState.openFiles.Has(path) {
			if apiRequest.OpenFiles == nil {
				apiRequest.OpenFiles = make(map[tspath.PathKey]tspath.RootedFilePath, len(changes.OpenFilesWithContent))
				apiRequest.EnsureFiles = make(map[tspath.PathKey]tspath.RootedFilePath, len(changes.OpenFilesWithContent))
			}
			apiRequest.OpenFiles[path] = fileName
			apiRequest.EnsureFiles[path] = fileName
			update.openState.openFiles.Add(path)
		}
		openChanges = append(openChanges, project.FileChange{
			Kind:            project.FileChangeKindOpen,
			URI:             uri,
			Version:         1,
			Content:         content,
			ContentOverride: s.FS().FileExists(fileName),
			LanguageKind:    languageKind,
		})
		if s.overlayOpenFiles == nil {
			s.overlayOpenFiles = make(map[tspath.PathKey]lsproto.DocumentUri)
		}
		s.overlayOpenFiles[path] = uri
	}
	// Closes first: a file closed (previous project) and reopened (current
	// project) in the same request must be processed close-then-open.
	s.projectSession.EnqueueOpenFiles(closeChanges)
	s.projectSession.EnqueueOpenFiles(openChanges)
	return nil
}

// prefetchDiagnostics starts, for a build-mode client (prefetchDiagnostics),
// the whole-program semantic pass of the affected projects in the
// background, so it overlaps with the client's work between this response
// and its getDiagnosticsBatch RPC (which then joins the in-flight pass via
// fullSemanticPass's singleflight). Non-incremental projects only:
// incremental ones are served through the buildinfo-backed wrapper, which is
// not safe to run concurrently.
//
// A project qualifies when this request opened it, or when its program was
// rebuilt since the base snapshot: a host that learns new file membership
// from the first snapshot's own responses (TNB's tsc -b overlay discovering
// node_modules .vue files via getSourceFileNames) pushes a follow-up edit
// snapshot before the first diagnostics producer arrives — prefetching only
// on project-open would leave that pass to run synchronously inside
// getDiagnosticsBatch.
//
// The previous language-server snapshot's program is dead once this one
// supersedes it: its in-flight prefetches are cancelled so they stop holding
// checker slots (an orphaned prefetch stretched elk's live build pass
// ~1.3s -> ~2.1s). Runs under languageServerUpdateMu.
func (s *Session) prefetchDiagnostics(ctx context.Context, changes *GetCurrentLanguageServerSnapshotParams, update *languageServerSnapshotUpdate, snapshot *project.Snapshot, base *project.Snapshot) {
	handle := snapshotHandle(snapshot)
	s.snapshotsMu.Lock()
	if prev := s.snapshots[s.languageServerSnapshot]; prev != nil && s.languageServerSnapshot != handle {
		prev.cancelPrefetches()
	}
	sd := s.snapshots[handle]
	s.snapshotsMu.Unlock()
	s.languageServerSnapshot = handle
	if !changes.PrefetchDiagnostics || sd == nil {
		return
	}

	opened := collections.NewSetWithSizeHint[tspath.PathKey](update.request.OpenProjects.Len())
	for configFileName := range update.request.OpenProjects.Keys() {
		opened.Add(s.pathKey(configFileName))
	}
	for _, proj := range snapshot.ProjectCollection.Projects() {
		// Only configured projects have a config path; the collection holds
		// inferred ones whenever open files fell outside every configured
		// project.
		if proj.Kind != project.KindConfigured {
			continue
		}
		program := proj.GetProgram()
		if program == nil || program.Options().IsIncremental() {
			continue
		}
		configPath := proj.ConfigFilePath()
		if !opened.Has(configPath) {
			if base == nil {
				continue
			}
			if prevProj := base.ProjectCollection.ConfiguredProject(configPath); prevProj != nil && prevProj.GetProgram() == program {
				continue
			}
		}
		s.prefetchProgram(ctx, sd, program)
	}
}

// prefetchPrograms is prefetchDiagnostics for an independent snapshot: the pass
// starts for every program the request created or rebuilt. Nothing supersedes
// such a snapshot but its client's release, which cancels the pass.
func (s *Session) prefetchPrograms(ctx context.Context, sd *snapshotData, base *project.Snapshot) {
	for _, proj := range sd.snapshot.ProjectCollection.SyntheticProjects() {
		program := proj.GetProgram()
		if program == nil || program.Options().IsIncremental() {
			continue
		}
		if base != nil {
			if prev := base.ProjectCollection.GetProject(proj.ID()); prev != nil && prev.GetProgram() == program {
				continue
			}
		}
		s.prefetchProgram(ctx, sd, program)
	}
}

func (s *Session) prefetchProgram(ctx context.Context, sd *snapshotData, program *compiler.Program) {
	pctx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	s.snapshotsMu.Lock()
	defer s.snapshotsMu.Unlock()
	if sd.prefetchDead {
		cancel()
		return
	}
	sd.prefetchCancels = append(sd.prefetchCancels, cancel)
	go sd.fullSemanticPass(pctx, program)
}

// semanticDiagnostics answers semantic diagnostics on the program's query
// checkers (not one diagnostics-lifetime checker: the bridge pool runs the
// pass in parallel). Incremental-capable projects answer from the
// buildinfo-backed wrapper: unchanged files return their cached per-file
// diagnostics and only affected files hit the checker — the same path
// `tsgo --incremental` serves diagnostics from.
func (sd *snapshotData) semanticDiagnostics(program *compiler.Program, ctx context.Context, file *ast.SourceFile) []*ast.Diagnostic {
	if incrementalProgram := sd.getIncrementalProgram(program); incrementalProgram != nil {
		return incrementalProgram.GetSemanticDiagnostics(ctx, file)
	}
	return program.GetSemanticDiagnostics(ctx, file)
}

// cancelPrefetches stops the snapshot's build-mode prefetches and makes
// later launches exit instead of starting. Caller holds s.snapshotsMu.
func (sd *snapshotData) cancelPrefetches() {
	sd.prefetchDead = true
	for _, cancel := range sd.prefetchCancels {
		cancel()
	}
	sd.prefetchCancels = nil
}

// seedFromSemanticDiagMemo seeds an incremental program wrapper's per-file
// diagnostics cache from the memoized whole-program pass, if one was computed
// for this program during this run. No pass is forced here: when the memo is
// absent (emitBuildInfo without prior whole-program diagnostics), the
// incremental wrapper's own affected-files path remains the cheapest route.
func (sd *snapshotData) seedFromSemanticDiagMemo(incrementalProgram *incremental.Program, program *compiler.Program) {
	sd.semanticDiagMemoMu.Lock()
	memo := sd.semanticDiagMemo[program]
	sd.semanticDiagMemoMu.Unlock()
	if memo != nil {
		incrementalProgram.SeedSemanticDiagnostics(memo)
	}
}

// newLightSymbolResponse returns a symbol's reference, name and flags only (no
// declarations). Ownership is classified exactly as newSymbolResponse does: a
// snapshot-owned symbol is registered on the snapshot, a file-owned one is
// resolved through its file.
func (sd *snapshotData) newLightSymbolResponse(symbol *ast.Symbol, canonicalProject project.Handle) *LightSymbolResponse {
	if symbol == nil {
		return nil
	}
	var reference SymbolReference
	if file := symbolOwnerFile(symbol); file != nil {
		descriptor := newSourceFileDescriptor(file)
		reference = SymbolReference{Id: SymbolHandle(symbol), Kind: SymbolOwnerKindFile, File: &descriptor}
	} else {
		id, project := sd.registerSymbol(symbol, canonicalProject)
		reference = SymbolReference{Id: id, Kind: SymbolOwnerKindSnapshot, Snapshot: sd.handle, Project: project}
	}
	return &LightSymbolResponse{
		Reference:  reference,
		Name:       ast.EscapeSymbolName(symbol.Name()),
		Flags:      uint32(symbol.Flags()),
		CheckFlags: uint32(symbol.CheckFlags()),
		Parent:     newSymbolReference(symbol.Parent()),
	}
}

// handleGetBuilderFileGraph returns builder-state metadata for every program
// file in one batch: content-hash version, referenced-file edges, global-scope
// effect and implied module format. The JS-side BuilderProgram (tsslint layer-2
// type-aware cache, solution-build state) consumes this instead of re-deriving
// the graph through per-import checker RPCs — the computation is shared with
// programToSnapshot, so the external builder invalidates exactly like tsgo's
// own --incremental. No semantic pass runs: import resolution is alias-level.
func (s *Session) handleGetBuilderFileGraph(ctx context.Context, params *GetBuilderFileGraphParams) (*BuilderFileGraphResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}

	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}

	entries := sd.builderFileGraph(program)
	response := &BuilderFileGraphResponse{Files: make([]*BuilderFileGraphEntry, len(entries))}
	indexes := make(map[string]int32, len(entries))
	for i := range entries {
		e := &entries[i]
		refs := make([]int32, len(e.ReferencedFiles))
		for j, path := range e.ReferencedFiles {
			index, ok := indexes[path]
			if !ok {
				index = int32(len(response.Paths))
				indexes[path] = index
				response.Paths = append(response.Paths, path)
			}
			refs[j] = index
		}
		response.Files[i] = &BuilderFileGraphEntry{
			FileName:           string(e.File.FileName()),
			Version:            e.Version,
			AffectsGlobalScope: e.AffectsGlobalScope,
			ImpliedNodeFormat:  int32(e.ImpliedNodeFormat),
			Refs:               refs,
		}
	}
	return response, nil
}

// handleGetFilesChangedOnDisk lists those of the files that the disk does not
// have as the language server read them.
func (s *Session) handleGetFilesChangedOnDisk(ctx context.Context, params *GetFilesChangedOnDiskParams) ([]string, error) {
	if s.projectSession == nil {
		return nil, fmt.Errorf("%w: getFilesChangedOnDisk requires an LSP-connected API session", ErrClientError)
	}
	cwd := s.GetCurrentDirectory()
	fileNames := core.Map(params.Files, func(file DocumentIdentifier) tspath.RootedFilePath { return file.ToFileName(cwd) })
	var changed []string
	for i, matches := range s.projectSession.MatchDisk(fileNames) {
		if !matches {
			changed = append(changed, params.Files[i].String())
		}
	}
	return changed, nil
}

// handleStartTracing starts the trace of `tsc --generateTrace`, for the programs
// created after it.
func (s *Session) handleStartTracing(params *StartTracingParams) (any, error) {
	if s.projectSession == nil {
		return nil, fmt.Errorf("%w: startTracing requires an LSP-connected API session", ErrClientError)
	}
	traceDir := tspath.ToRootedDirectoryPath(params.TraceDir, s.GetCurrentDirectory())
	return nil, s.projectSession.StartAPITracing(traceDir, params.Name, params.ConfigFilePath)
}

func (s *Session) handleStopTracing() (any, error) {
	if s.projectSession == nil {
		return nil, fmt.Errorf("%w: stopTracing requires an LSP-connected API session", ErrClientError)
	}
	return nil, s.projectSession.StopAPITracing()
}

// handleGetSourceFileStates returns what tells one text of a program's file from
// another, and the module format that the file has in this program.
func (s *Session) handleGetSourceFileStates(ctx context.Context, params *GetSourceFileStatesParams) (*SourceFileStates, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}

	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}

	files := program.GetSourceFiles()
	if len(params.Files) > 0 {
		files = core.Map(params.Files, program.GetSourceFile)
	}
	states := &SourceFileStates{Versions: make([]string, len(files))}
	formats := make([]int32, len(files))
	for i, file := range files {
		if file == nil {
			continue
		}
		states.Versions[i] = encoder.SourceFileHash(file)
		formats[i] = int32(program.GetSourceFileMetaData(file.PathKey()).ImpliedNodeFormat)
		if formats[i] != 0 {
			states.Formats = formats
		}
	}
	return states, nil
}

// addDiskChanges adds to fileChanges what the disk has otherwise than snapshot, an
// updated one, in the files that the client asks about.
func (s *Session) addDiskChanges(snapshot *project.Snapshot, fileSystem vfs.FS, changes *CreateSnapshotParams, fileChanges *project.FileChangeSummary) {
	if fileSystem == nil {
		fileSystem = s.FS()
	}
	snapshot.AddDiskChanges(fileSystem, changes.CompareDisk, core.Map(changes.CompareFiles, s.toFileName), fileChanges)
}

// fileTable is what is left of a snapshot that the client has closed: the files
// that it read, with the answers to its lookups. The texts are the ones that all
// snapshots share (project.sharedText).
type fileTable struct {
	files *project.SnapshotFS
	// fileSystem is the client's layer, which an update of a snapshot made of
	// the table goes on with.
	fileSystem vfs.FS
}

// closeSnapshot releases a snapshot and keeps its file table.
func (s *Session) closeSnapshot(handle SnapshotID) error {
	s.snapshotsMu.Lock()
	if sd := s.snapshots[handle]; sd != nil {
		s.fileTables[handle] = fileTable{files: sd.snapshot.Files(), fileSystem: sd.fileSystem}
	}
	s.snapshotsMu.Unlock()
	return s.releaseSnapshot(handle)
}

func (s *Session) fileTable(handle SnapshotID) (fileTable, bool) {
	s.snapshotsMu.RLock()
	defer s.snapshotsMu.RUnlock()
	table, ok := s.fileTables[handle]
	return table, ok
}

func (s *Session) releaseFileTable(handle SnapshotID) bool {
	s.snapshotsMu.Lock()
	defer s.snapshotsMu.Unlock()
	_, ok := s.fileTables[handle]
	delete(s.fileTables, handle)
	return ok
}

// handleGetFileTexts returns the texts that a snapshot has of files, null for a
// file that it has none of. The snapshot may be closed (ReleaseParams.KeepFiles).
func (s *Session) handleGetFileTexts(ctx context.Context, params *GetFileTextsParams) ([]*string, error) {
	var files *project.SnapshotFS
	if table, ok := s.fileTable(params.Snapshot); ok {
		files = table.files
	} else if sd, err := s.getSnapshotData(params.Snapshot); err == nil {
		files = sd.snapshot.Files()
	} else {
		return nil, err
	}
	return core.Map(params.Files, func(fileName tspath.RootedFilePath) *string {
		if file := files.GetFile(fileName); file != nil {
			return new(file.Content())
		}
		return nil
	}), nil
}

// handleGetMissingFilePaths returns the paths referenced during program
// creation but not found on disk; the JS watch layer installs watchers on
// them (stock updateMissingFilePathsWatch).
func (s *Session) handleGetMissingFilePaths(ctx context.Context, params *GetProgramInfoParams) ([]string, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}

	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}

	return program.MissingFilePaths(), nil
}

// handleGetDuplicatePackageFiles returns the files of packages that are
// installed twice with the same version (Program.DuplicatePackageFiles).
func (s *Session) handleGetDuplicatePackageFiles(ctx context.Context, params *GetProgramInfoParams) ([]compiler.DuplicatePackageFileWire, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}

	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}

	return program.DuplicatePackageFiles(), nil
}

// handleGetLookupLocations returns what the project's program build looked up
// without the program holding it (Project.LookupLocations), so that a created
// import target or an installed package reaches Go. The host asks after every
// program update, and an edit usually leaves the locations as they were (a
// cloned program keeps its build's): the key lets the answer skip resending
// them.
func (s *Session) handleGetLookupLocations(ctx context.Context, params *GetLookupLocationsParams) (*LookupLocationsResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	proj, err := sd.getProject(params.Project)
	if err != nil {
		return nil, err
	}
	locations := proj.LookupLocations()
	if locations.Key == params.Known {
		return &LookupLocationsResponse{Key: locations.Key, Since: locations.Since.UnixMilli()}, nil
	}
	return &LookupLocationsResponse{Key: locations.Key, Since: locations.Since.UnixMilli(), Read: locations.Read, Folders: locations.Folders}, nil
}

// handleGetChangedLookups returns the lookups in the folders that would end
// otherwise now, and the files that have another text (Snapshot.ChangedLookups).
func (s *Session) handleGetChangedLookups(ctx context.Context, params *GetChangedLookupsParams) (*ChangedLookupsResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	proj, err := sd.getProject(params.Project)
	if err != nil {
		return nil, err
	}
	cwd := s.GetCurrentDirectory()
	folders := core.Map(params.Folders, func(folder DocumentIdentifier) tspath.RootedDirectoryPath {
		return tspath.RootedDirectoryPath(folder.ToFileName(cwd))
	})
	changed, created := sd.snapshot.ChangedLookups(proj, folders, core.Map(params.Files, s.toFileName))
	return &ChangedLookupsResponse{Changed: changed, Created: created}, nil
}

// handleGetFileIncludeReasons returns the stock-shaped include reasons for
// every program file (tsc --explainFiles, FAR non-module references,
// module-specifier reuse). Payload DTOs come from
// internal/compiler/programinfo.go.
func (s *Session) handleGetFileIncludeReasons(ctx context.Context, params *GetProgramInfoParams) ([]*compiler.FileIncludeReasonsForFileWire, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}

	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}

	return program.FileIncludeReasonsWire(), nil
}

// handleGetProgramResolutionInfo returns the program's full resolution state
// (per-file module and type-reference-directive caches plus automatic type
// directive resolutions) for the JS thin program's lazily materialized
// resolvedModules / resolvedTypeReferenceDirectiveNames.
func (s *Session) handleGetProgramResolutionInfo(ctx context.Context, params *GetProgramInfoParams) (*compiler.ResolutionsWire, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}

	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}

	return program.ResolutionsWire(), nil
}

// handleGetUnresolvedImports returns the module names that no types were
// found for, which the client's typings installer looks for. A module that is
// declared in the program is none of them, as in stock.
func (s *Session) handleGetUnresolvedImports(ctx context.Context, params *GetProgramInfoParams) ([]string, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	var names []string
	for name := range setup.program.GetUnresolvedImports().Keys() {
		if setup.checker.TryFindAmbientModule(name) == nil {
			names = append(names, name)
		}
	}
	return names, nil
}

// handleGetClassifiableNames returns the union of every program file's
// binder-collected classifiable names — the pre-filter set the stock v1
// semantic classifier gates identifier classification on.
func (s *Session) handleGetClassifiableNames(ctx context.Context, params *GetProgramInfoParams) ([]string, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}

	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}

	return program.ClassifiableNamesUnion(), nil
}

// handleGetUsesUriStyleNodeCoreModules returns stock's program-level tristate
// for node:-prefixed core-module specifiers (auto-import specifier style).
// nil on the wire is stock's undefined.
func (s *Session) handleGetUsesUriStyleNodeCoreModules(ctx context.Context, params *GetProgramInfoParams) (*bool, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}

	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}

	switch program.AggregateUsesUriStyleNodeCoreModules() {
	case core.TSTrue:
		result := true
		return &result, nil
	case core.TSFalse:
		result := false
		return &result, nil
	default:
		return nil, nil
	}
}

// handleGetAmbientModules returns only ambient module names and light symbols.
// It creates no type checker.
func (s *Session) handleGetAmbientModuleIndex(ctx context.Context, params *GetAmbientModulesParams) (*AmbientModulesResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}

	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}

	return computeAmbientModules(program, sd, params.Project)
}

func resolutionModeResponse(mode core.ResolutionMode) *ResolutionModeResponse {
	if mode == core.ModuleKindNone {
		return &ResolutionModeResponse{Mode: nil}
	}
	v := int32(mode)
	return &ResolutionModeResponse{Mode: &v}
}

func stringLiteralLikeAtPosition(sourceFile *ast.SourceFile, position int) *ast.Node {
	pm := sourceFile.GetPositionMap()
	pos := pm.UTF16ToUTF8(int(position))
	node := astnav.GetTouchingPropertyName(sourceFile, pos)
	for node != nil {
		if ast.IsStringLiteralLike(node) {
			return node
		}
		node = node.Parent
	}
	return nil
}

// handleGetCompilerOptionsForFile returns effective compiler options for a file,
// including project-reference redirect overrides.
func (s *Session) handleGetCompilerOptionsForFile(ctx context.Context, params *FileQueryParams) (*core.CompilerOptions, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}
	sourceFile, err := s.resolveOptionalSourceFile(program, params.File)
	if err != nil {
		return nil, err
	}
	if sourceFile == nil {
		return program.Options(), nil
	}
	return program.GetCompilerOptionsForFile(sourceFile), nil
}

func (s *Session) handleGetImpliedNodeFormatForEmit(ctx context.Context, params *FileQueryParams) (*ResolutionModeResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}
	sourceFile, err := s.resolveOptionalSourceFile(program, params.File)
	if err != nil || sourceFile == nil {
		return nil, err
	}
	return resolutionModeResponse(program.GetImpliedNodeFormatForEmit(sourceFile)), nil
}

func (s *Session) handleGetDefaultResolutionModeForFile(ctx context.Context, params *FileQueryParams) (*ResolutionModeResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}
	sourceFile, err := s.resolveOptionalSourceFile(program, params.File)
	if err != nil || sourceFile == nil {
		return nil, err
	}
	return resolutionModeResponse(program.GetDefaultResolutionModeForFile(sourceFile)), nil
}

func (s *Session) handleGetEmitModuleFormatOfFile(ctx context.Context, params *FileQueryParams) (*ModuleKindResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}
	sourceFile, err := s.resolveOptionalSourceFile(program, params.File)
	if err != nil || sourceFile == nil {
		return nil, err
	}
	return &ModuleKindResponse{Kind: int32(program.GetEmitModuleFormatOfFile(sourceFile))}, nil
}

func (s *Session) handleGetModeForUsageLocationAtPosition(ctx context.Context, params *GetModeForUsageLocationAtPositionParams) (*ResolutionModeResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}
	sourceFile := program.GetSourceFile(params.File.ToFileName(program.BaseDirectory()))
	if sourceFile == nil {
		return nil, fmt.Errorf("%w: source file not found: %v", ErrClientError, params.File)
	}
	usage := stringLiteralLikeAtPosition(sourceFile, int(params.Position))
	if usage == nil {
		return resolutionModeResponse(core.ModuleKindNone), nil
	}
	return resolutionModeResponse(program.GetModeForUsageLocation(sourceFile, usage)), nil
}

func (s *Session) handleGetEmitSyntaxForUsageLocation(ctx context.Context, params *GetModeForUsageLocationAtPositionParams) (*ResolutionModeResponse, error) {
	sd, err := s.getSnapshotData(params.Snapshot)
	if err != nil {
		return nil, err
	}
	program, err := sd.getProgram(params.Project)
	if err != nil {
		return nil, err
	}
	sourceFile := program.GetSourceFile(params.File.ToFileName(program.BaseDirectory()))
	if sourceFile == nil {
		return nil, fmt.Errorf("%w: source file not found: %v", ErrClientError, params.File)
	}
	usage := stringLiteralLikeAtPosition(sourceFile, int(params.Position))
	if usage == nil {
		return resolutionModeResponse(core.ModuleKindNone), nil
	}
	return resolutionModeResponse(program.GetEmitSyntaxForUsageLocation(sourceFile, usage)), nil
}

// handleRequiresAddingImplicitUndefined reports whether a parameter needs implicit undefined.
func (s *Session) handleRequiresAddingImplicitUndefined(ctx context.Context, params *CheckerNodeParams) (bool, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return false, err
	}
	defer setup.done()

	node, err := setup.sd.resolveNodeHandle(setup.program, params.Location)
	if err != nil {
		return false, err
	}
	if node == nil {
		return false, nil
	}
	return setup.checker.RequiresAddingImplicitUndefined(node), nil
}

// handleGetTypeOnlyAliasDeclaration returns the type-only alias declaration for a symbol.
func (s *Session) handleGetTypeOnlyAliasDeclaration(ctx context.Context, params *CheckerSymbolParams) (NodeHandle, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return "", err
	}
	defer setup.done()

	symbol, err := setup.resolveSymbolHandle(params.Symbol)
	if err != nil {
		return "", err
	}
	if symbol == nil {
		return "", nil
	}

	node := setup.checker.GetTypeOnlyAliasDeclaration(symbol)
	if node == nil {
		return "", nil
	}
	return nodeHandleFrom(node), nil
}

// handleResolveExternalModuleName resolves an external module name to a symbol.
func (s *Session) handleResolveExternalModuleName(ctx context.Context, params *CheckerNodeParams) (*SymbolResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	node, err := setup.sd.resolveNodeHandle(setup.program, params.Location)
	if err != nil {
		return nil, err
	}
	if node == nil {
		return nil, nil
	}

	symbol := setup.checker.ResolveExternalModuleName(node, nil)
	if symbol == nil {
		return nil, nil
	}
	return setup.newSymbolResponse(symbol), nil
}

// handleIsSymbolAccessible reports symbol accessibility from an enclosing declaration.
func (s *Session) handleIsSymbolAccessible(ctx context.Context, params *IsSymbolAccessibleParams) (*SymbolAccessibilityResultResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	symbol, err := setup.resolveSymbolHandle(params.Symbol)
	if err != nil {
		return nil, err
	}
	if symbol == nil {
		return nil, nil
	}

	var enclosing *ast.Node
	if params.EnclosingDeclaration != "" {
		enclosing, err = setup.sd.resolveNodeHandle(setup.program, params.EnclosingDeclaration)
		if err != nil {
			return nil, err
		}
	}

	result := setup.checker.IsSymbolAccessible(symbol, enclosing, ast.SymbolFlags(params.Meaning), params.ShouldComputeAliasesToMakeVisible)
	return &SymbolAccessibilityResultResponse{
		Accessibility:   int32(result.Accessibility),
		ErrorSymbolName: result.ErrorSymbolName,
		ErrorModuleName: result.ErrorModuleName,
	}, nil
}

// handleGetIndexInfosOfIndexSymbol returns index infos for an index symbol.
func (s *Session) handleGetIndexInfosOfIndexSymbol(ctx context.Context, params *GetIndexInfosOfIndexSymbolParams) ([]*IndexInfoResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	symbol, err := setup.resolveSymbolHandle(params.Symbol)
	if err != nil {
		return nil, err
	}
	if symbol == nil {
		return nil, nil
	}

	// The checker finds the index symbol's sibling declarations itself.
	infos := setup.checker.GetIndexInfosOfIndexSymbol(symbol)
	results := make([]*IndexInfoResponse, len(infos))
	for i, info := range infos {
		results[i] = setup.newIndexInfoResponse(info)
	}
	return results, nil
}

// handleContainsArgumentsReference reports whether a node contains an arguments reference.
func (s *Session) handleContainsArgumentsReference(ctx context.Context, params *CheckerNodeParams) (bool, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return false, err
	}
	defer setup.done()

	node, err := setup.sd.resolveNodeHandle(setup.program, params.Location)
	if err != nil {
		return false, err
	}
	if node == nil {
		return false, nil
	}
	return setup.checker.ContainsArgumentsReference(node), nil
}

// handleGetAugmentedPropertiesOfType returns augmented (apparent) properties of a type.
func (s *Session) handleGetAugmentedPropertiesOfType(ctx context.Context, params *CheckerTypeParams) ([]*SymbolResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return nil, err
	}

	props := setup.checker.GetAugmentedPropertiesOfType(t)
	results := make([]*SymbolResponse, len(props))
	for i, prop := range props {
		results[i] = setup.newSymbolResponse(prop)
	}
	return results, nil
}

func (s *Session) handleGetSuggestedSymbolForNonexistentProperty(ctx context.Context, params *GetSuggestedSymbolForNonexistentPropertyParams) (*SymbolResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	node, err := setup.sd.resolveNodeHandle(setup.program, params.Location)
	if err != nil {
		return nil, err
	}
	if node == nil {
		return nil, nil
	}
	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return nil, err
	}
	symbol := setup.checker.GetSuggestedSymbolForNonexistentProperty(node, t)
	if symbol == nil {
		return nil, nil
	}
	return setup.newSymbolResponse(symbol), nil
}

func (s *Session) handleGetSuggestedSymbolForNonexistentClassMember(ctx context.Context, params *GetSuggestedSymbolForNonexistentClassMemberParams) (*SymbolResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return nil, err
	}
	symbol := setup.checker.GetSuggestedSymbolForNonexistentClassMember(params.Name, t)
	if symbol == nil {
		return nil, nil
	}
	return setup.newSymbolResponse(symbol), nil
}

func (s *Session) handleGetSuggestedSymbolForNonexistentJSXAttribute(ctx context.Context, params *GetSuggestedSymbolForNonexistentJSXAttributeParams) (*SymbolResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return nil, err
	}
	symbol := setup.checker.GetSuggestedSymbolForNonexistentJSXAttribute(params.Name, t)
	if symbol == nil {
		return nil, nil
	}
	return setup.newSymbolResponse(symbol), nil
}

func (s *Session) handleGetSuggestedSymbolForNonexistentModule(ctx context.Context, params *GetSuggestedSymbolForNonexistentModuleParams) (*SymbolResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	node, err := setup.sd.resolveNodeHandle(setup.program, params.Location)
	if err != nil {
		return nil, err
	}
	if node == nil {
		return nil, nil
	}
	mod, err := setup.resolveSymbolHandle(params.Symbol)
	if err != nil {
		return nil, err
	}
	if mod == nil {
		return nil, nil
	}
	symbol := setup.checker.GetSuggestedSymbolForNonexistentModule(node, mod)
	if symbol == nil {
		return nil, nil
	}
	return setup.newSymbolResponse(symbol), nil
}

func (s *Session) encodeBuiltNode(node *ast.Node, what string) (any, error) {
	if node == nil {
		return nil, nil
	}
	data, _, err := encoder.EncodeNode(node, nil)
	if err != nil {
		return nil, fmt.Errorf("failed to encode %s: %w", what, err)
	}
	if s.useBinaryResponses {
		return RawBinary(data), nil
	}
	return &SourceFileResponse{
		Data: base64.StdEncoding.EncodeToString(data),
	}, nil
}

// @gen-proto-result: SourceFileResponse
// @gen-proto-nullable
func (s *Session) handleSymbolToNode(ctx context.Context, params *SymbolToNodeBuilderParams) (any, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	symbol, err := setup.resolveSymbolHandle(params.Symbol)
	if err != nil {
		return nil, err
	}
	var enclosing *ast.Node
	if params.Location != "" {
		enclosing, err = setup.sd.resolveNodeHandle(setup.program, params.Location)
		if err != nil {
			return nil, err
		}
	}
	node := setup.checker.SymbolToNode(symbol, ast.SymbolFlags(params.Meaning), enclosing, nodebuilder.Flags(params.Flags), nodebuilder.InternalFlags(params.InternalFlags))
	return s.encodeBuiltNode(node, "symbolToNode")
}

// @gen-proto-result: SourceFileResponse
// @gen-proto-nullable
func (s *Session) handleTypePredicateToTypePredicateNode(ctx context.Context, params *TypePredicateToTypePredicateNodeParams) (any, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	var t *checker.Type
	if params.Type != 0 {
		t, err = setup.resolveTypeHandle(params.Type)
		if err != nil {
			return nil, err
		}
	}
	var enclosing *ast.Node
	if params.Location != "" {
		enclosing, err = setup.sd.resolveNodeHandle(setup.program, params.Location)
		if err != nil {
			return nil, err
		}
	}
	node := setup.checker.TypePredicateToTypePredicateNodeFromParts(
		checker.TypePredicateKind(params.Kind),
		params.ParameterName,
		params.ParameterIndex,
		t,
		enclosing,
		nodebuilder.Flags(params.Flags),
	)
	return s.encodeBuiltNode(node, "typePredicateToTypePredicateNode")
}

// handleGetExactOptionalProperties returns optional properties that contain the missing type.
func (s *Session) handleGetExactOptionalProperties(ctx context.Context, params *CheckerTypeParams) ([]*SymbolResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return nil, err
	}

	props := setup.checker.GetExactOptionalProperties(t)
	results := make([]*SymbolResponse, len(props))
	for i, prop := range props {
		results[i] = setup.newSymbolResponse(prop)
	}
	return results, nil
}

// handleGetJsxNamespace returns the JSX namespace string for an optional location.
func (s *Session) handleGetJsxNamespace(ctx context.Context, params *CheckerNodeOptionalParams) (string, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return "", err
	}
	defer setup.done()

	var location *ast.Node
	if params.Location != "" {
		location, err = setup.sd.resolveNodeHandle(setup.program, params.Location)
		if err != nil {
			return "", err
		}
	}
	return setup.checker.GetJsxNamespace(location), nil
}

// handleGetJsxFragmentFactory returns the JSX fragment factory name for a location.
func (s *Session) handleGetJsxFragmentFactory(ctx context.Context, params *CheckerNodeParams) (string, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return "", err
	}
	defer setup.done()

	node, err := setup.sd.resolveNodeHandle(setup.program, params.Location)
	if err != nil {
		return "", err
	}
	if node == nil {
		return "", nil
	}
	return setup.checker.GetJsxFragmentFactory(node), nil
}

// handleGetParameterIdentifierInfoAtPosition returns parameter identifier info at an argument position.
func (s *Session) handleGetParameterIdentifierInfoAtPosition(ctx context.Context, params *GetParameterIdentifierInfoAtPositionParams) (*ParameterIdentifierInfoResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	sig, err := setup.resolveSignatureHandle(params.Signature)
	if err != nil {
		return nil, err
	}
	if sig == nil {
		return nil, nil
	}

	info := setup.checker.GetParameterIdentifierInfoAtPosition(sig, int(params.Position))
	if info == nil {
		return nil, nil
	}
	resp := &ParameterIdentifierInfoResponse{
		ParameterName:   info.ParameterName,
		IsRestParameter: info.IsRestParameter,
	}
	if info.Parameter != nil {
		resp.Parameter = nodeHandleFrom(info.Parameter)
	}
	return resp, nil
}

// handleCreatePromiseType returns Promise<T> for type T.
func (s *Session) handleCreatePromiseType(ctx context.Context, params *CheckerTypeParams) (*TypeResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return nil, err
	}
	result := setup.checker.CreatePromiseType(t)
	if result == nil {
		return nil, nil
	}
	return setup.newTypeResponse(result), nil
}

// handleCreateTransientSymbolWithType creates a transient symbol with a pinned type.
func (s *Session) handleCreateTransientSymbolWithType(ctx context.Context, params *CreateTransientSymbolWithTypeParams) (*SymbolResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	var t *checker.Type
	if params.Type != 0 {
		t, err = setup.resolveTypeHandle(params.Type)
		if err != nil {
			return nil, err
		}
	}
	symbol := setup.checker.CreateTransientSymbolWithType(ast.SymbolFlags(params.Flags), params.Name, t)
	return setup.newSymbolResponse(symbol), nil
}

// handleCreateSignatureFromParts assembles a Signature from parameter symbols + return type.
func (s *Session) handleCreateSignatureFromParts(ctx context.Context, params *CreateSignatureFromPartsParams) (*SignatureResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	parameters := make([]*ast.Symbol, 0, len(params.Parameters))
	for _, id := range params.Parameters {
		sym, err := setup.resolveSymbolHandle(id)
		if err != nil {
			return nil, err
		}
		if sym != nil {
			parameters = append(parameters, sym)
		}
	}
	returnType, err := setup.resolveTypeHandle(params.ReturnType)
	if err != nil {
		return nil, err
	}
	typeParameters, err := setup.resolveTypeHandles(params.TypeParameters)
	if err != nil {
		return nil, err
	}
	var thisParameter *ast.Symbol
	if params.ThisParameter != nil {
		thisParameter, err = setup.resolveSymbolHandle(*params.ThisParameter)
		if err != nil {
			return nil, err
		}
	}
	sig := setup.checker.CreateSignatureFromParts(
		parameters,
		returnType,
		int(params.MinArgumentCount),
		checker.SignatureFlags(params.Flags),
		typeParameters,
		thisParameter,
	)
	return setup.newSignatureResponse(sig), nil
}

// handleCreateAnonymousTypeFromParts assembles an anonymous type from parts.
func (s *Session) handleCreateAnonymousTypeFromParts(ctx context.Context, params *CreateAnonymousTypeFromPartsParams) (*TypeResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	var symbol *ast.Symbol
	if params.Symbol != nil {
		symbol, err = setup.resolveSymbolHandle(*params.Symbol)
		if err != nil {
			return nil, err
		}
	}
	members := make([]*ast.Symbol, 0, len(params.Members))
	for _, id := range params.Members {
		sym, err := setup.resolveSymbolHandle(id)
		if err != nil {
			return nil, err
		}
		if sym != nil {
			members = append(members, sym)
		}
	}
	callSigs := make([]*checker.Signature, 0, len(params.CallSignatures))
	for _, id := range params.CallSignatures {
		sig, err := setup.resolveSignatureHandle(id)
		if err != nil {
			return nil, err
		}
		if sig != nil {
			callSigs = append(callSigs, sig)
		}
	}
	ctorSigs := make([]*checker.Signature, 0, len(params.ConstructSignatures))
	for _, id := range params.ConstructSignatures {
		sig, err := setup.resolveSignatureHandle(id)
		if err != nil {
			return nil, err
		}
		if sig != nil {
			ctorSigs = append(ctorSigs, sig)
		}
	}
	indexParts := make([]checker.IndexInfoPart, 0, len(params.IndexInfos))
	for _, part := range params.IndexInfos {
		keyType, err := setup.resolveTypeHandle(part.KeyType)
		if err != nil {
			return nil, err
		}
		valueType, err := setup.resolveTypeHandle(part.ValueType)
		if err != nil {
			return nil, err
		}
		indexParts = append(indexParts, checker.IndexInfoPart{
			KeyType:    keyType,
			ValueType:  valueType,
			IsReadonly: part.IsReadonly,
		})
	}
	result := setup.checker.CreateAnonymousTypeFromParts(symbol, members, callSigs, ctorSigs, indexParts)
	if result == nil {
		return nil, nil
	}
	return setup.newTypeResponse(result), nil
}

// handleGetMemberOverrideModifierStatus returns whether a class member needs/has an override modifier.
func (s *Session) handleGetMemberOverrideModifierStatus(ctx context.Context, params *GetMemberOverrideModifierStatusParams) (int32, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return 0, err
	}
	defer setup.done()

	classLike, err := setup.sd.resolveNodeHandle(setup.program, params.ClassLike)
	if err != nil {
		return 0, err
	}
	if classLike == nil {
		return 0, nil
	}
	symbol, err := setup.resolveSymbolHandle(params.Symbol)
	if err != nil {
		return 0, err
	}
	status := setup.checker.GetMemberOverrideModifierStatusOfFlags(
		classLike,
		symbol,
		params.MemberHasOverride,
		params.MemberHasAbstract,
		params.MemberIsStatic,
		params.MemberHasName,
	)
	return int32(status), nil
}

// handleGetSymbolOfExpando returns the symbol for an expando property assignment target.
func (s *Session) handleGetSymbolOfExpando(ctx context.Context, params *GetSymbolOfExpandoParams) (*SymbolResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	node, err := setup.sd.resolveNodeHandle(setup.program, params.Location)
	if err != nil {
		return nil, err
	}
	if node == nil {
		return nil, nil
	}
	symbol := setup.checker.GetSymbolOfExpando(node, params.AllowDeclaration)
	if symbol == nil {
		return nil, nil
	}
	return setup.newSymbolResponse(symbol), nil
}

// handleCollectVisitedTypeParameters walks a type and returns visited type parameters.
func (s *Session) handleCollectVisitedTypeParameters(ctx context.Context, params *CheckerTypeParams) ([]*TypeResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return nil, err
	}
	visited := setup.checker.CollectVisitedTypeParameters(t)
	if len(visited) == 0 {
		return nil, nil
	}
	results := make([]*TypeResponse, len(visited))
	for i, vt := range visited {
		results[i] = setup.newTypeResponse(vt)
	}
	return results, nil
}

// handleGetIndexInfosAtLocation returns index infos applicable at a property-
// access name (stock getIndexInfosAtLocation). Non-PA-name → null (undefined);
// PA-name with no matches → empty array.
func (s *Session) handleGetIndexInfosAtLocation(ctx context.Context, params *CheckerNodeParams) ([]*IndexInfoResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	node, err := setup.sd.resolveNodeHandle(setup.program, params.Location)
	if err != nil {
		return nil, err
	}
	if node == nil {
		return nil, nil
	}

	infos, ok := setup.checker.GetIndexInfosAtLocation(node)
	if !ok {
		// Untyped nil → JSON null → JS undefined (stock non-PA-name semantics).
		return nil, nil
	}

	results := make([]*IndexInfoResponse, len(infos))
	for i, info := range infos {
		results[i] = setup.newIndexInfoResponse(info)
	}

	return results, nil
}

// handleGetRecursionIdentity returns a stable string identity for stock's
// getRecursionIdentity(type) — consumers only ever use it as a Set/Map key,
// so a pointer-stable encoding of the underlying node/symbol/type is enough.
func (s *Session) handleGetRecursionIdentity(ctx context.Context, params *CheckerTypeParams) (string, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return "", err
	}
	defer setup.done()

	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return "", err
	}

	id := setup.checker.GetRecursionIdentity(t)
	return fmt.Sprintf("%p", id), nil
}

// handleBridgeRequest dispatches TNB's RPC methods; HandleRequest's switch
// falls through to it for every method upstream does not define.
func (s *Session) handleBridgeRequest(ctx context.Context, method string, parsed any) (any, error) {
	switch method {
	case string(MethodGetBuilderFileGraph):
		return s.handleGetBuilderFileGraph(ctx, parsed.(*GetBuilderFileGraphParams))
	case string(MethodGetFilesChangedOnDisk):
		return s.handleGetFilesChangedOnDisk(ctx, parsed.(*GetFilesChangedOnDiskParams))
	case string(MethodStartTracing):
		return s.handleStartTracing(parsed.(*StartTracingParams))
	case string(MethodStopTracing):
		return s.handleStopTracing()
	case string(MethodGetFileTexts):
		return s.handleGetFileTexts(ctx, parsed.(*GetFileTextsParams))
	case string(MethodGetSourceFileStates):
		return s.handleGetSourceFileStates(ctx, parsed.(*GetSourceFileStatesParams))
	case string(MethodGetMissingFilePaths):
		return s.handleGetMissingFilePaths(ctx, parsed.(*GetProgramInfoParams))
	case string(MethodGetDuplicatePackageFiles):
		return s.handleGetDuplicatePackageFiles(ctx, parsed.(*GetProgramInfoParams))
	case string(MethodGetLookupLocations):
		return s.handleGetLookupLocations(ctx, parsed.(*GetLookupLocationsParams))
	case string(MethodGetChangedLookups):
		return s.handleGetChangedLookups(ctx, parsed.(*GetChangedLookupsParams))
	case string(MethodGetFileIncludeReasons):
		return s.handleGetFileIncludeReasons(ctx, parsed.(*GetProgramInfoParams))
	case string(MethodGetProgramResolutionInfo):
		return s.handleGetProgramResolutionInfo(ctx, parsed.(*GetProgramInfoParams))
	case string(MethodGetUnresolvedImports):
		return s.handleGetUnresolvedImports(ctx, parsed.(*GetProgramInfoParams))
	case string(MethodGetClassifiableNames):
		return s.handleGetClassifiableNames(ctx, parsed.(*GetProgramInfoParams))
	case string(MethodGetUsesUriStyleNodeCoreModules):
		return s.handleGetUsesUriStyleNodeCoreModules(ctx, parsed.(*GetProgramInfoParams))
	case string(MethodGetModulesExportingSymbol):
		return s.handleGetModulesExportingSymbol(ctx, parsed.(*GetMemberInModuleExportsParams))
	case string(MethodGetCompilerOptionsForFile):
		return s.handleGetCompilerOptionsForFile(ctx, parsed.(*FileQueryParams))
	case string(MethodGetImpliedNodeFormatForEmit):
		return s.handleGetImpliedNodeFormatForEmit(ctx, parsed.(*FileQueryParams))
	case string(MethodGetDefaultResolutionModeForFile):
		return s.handleGetDefaultResolutionModeForFile(ctx, parsed.(*FileQueryParams))
	case string(MethodGetEmitModuleFormatOfFile):
		return s.handleGetEmitModuleFormatOfFile(ctx, parsed.(*FileQueryParams))
	case string(MethodGetEmitSyntaxForUsageLocation):
		return s.handleGetEmitSyntaxForUsageLocation(ctx, parsed.(*GetModeForUsageLocationAtPositionParams))
	case string(MethodGetResolvedSignatureForSignatureHelp):
		return s.handleGetResolvedSignatureForSignatureHelp(ctx, parsed.(*GetResolvedSignatureForSignatureHelpParams))
	case string(MethodGetExpandedParameters):
		return s.handleGetExpandedParameters(ctx, parsed.(*GetExpandedParametersParams))
	case string(MethodHasEffectiveRestParameter):
		return s.handleHasEffectiveRestParameter(ctx, parsed.(*HasEffectiveRestParameterParams))
	case string(MethodGetLocalTypeParametersOfClassOrInterfaceOrTypeAlias):
		return s.handleGetLocalTypeParametersOfClassOrInterfaceOrTypeAlias(ctx, parsed.(*CheckerSymbolParams))
	case string(MethodGetContextualTypeForObjectLiteralElement):
		return s.handleGetContextualTypeForObjectLiteralElement(ctx, parsed.(*GetContextualTypeForObjectLiteralElementParams))
	case string(MethodGetGlobalExportsOfSymbol):
		return s.handleGetGlobalExportsOfSymbol(ctx, parsed.(*GetSymbolPropertyParams))
	case string(MethodGetSymbolDeclarations):
		return s.handleGetSymbolDeclarations(ctx, parsed.(*GetSymbolPropertyParams))
	case string(MethodGetSymbolsDeclarations):
		return s.handleGetSymbolsDeclarations(ctx, parsed.(*GetSymbolsDeclarationsParams))
	case string(MethodGetNonOptionalType):
		return s.handleGetNonOptionalType(ctx, parsed.(*GetNonOptionalTypeParams))
	case string(MethodGetUnionType):
		return s.handleGetUnionType(ctx, parsed.(*GetUnionTypeParams))
	case string(MethodGetPromisedTypeOfPromise):
		return s.handleGetPromisedTypeOfPromise(ctx, parsed.(*CheckerTypeParams))
	case string(MethodGetAllPossiblePropertiesOfTypes):
		return s.handleGetAllPossiblePropertiesOfTypes(ctx, parsed.(*CheckerTypesParams))
	case string(MethodIsTypeInvalidDueToUnionDiscriminant):
		return s.handleIsTypeInvalidDueToUnionDiscriminant(ctx, parsed.(*IsTypeInvalidDueToUnionDiscriminantParams))
	case string(MethodTypeHasCallOrConstructSignatures):
		return s.handleTypeHasCallOrConstructSignatures(ctx, parsed.(*CheckerTypeParams))
	case string(MethodGetPropertiesForObjectExpression):
		return s.handleGetPropertiesForObjectExpression(ctx, parsed.(*GetPropertiesForObjectExpressionParams))
	case string(MethodWriteType):
		return s.handleWriteType(ctx, parsed.(*WriteTypeParams))
	case string(MethodWriteSignature):
		return s.handleWriteSignature(ctx, parsed.(*WriteSignatureParams))
	case string(MethodWriteSymbol):
		return s.handleWriteSymbol(ctx, parsed.(*WriteSymbolParams))
	case string(MethodGetIndexInfosAtLocation):
		return s.handleGetIndexInfosAtLocation(ctx, parsed.(*CheckerNodeParams))
	case string(MethodGetRecursionIdentity):
		return s.handleGetRecursionIdentity(ctx, parsed.(*CheckerTypeParams))
	case string(MethodGetModuleSymbolForSourceFile):
		return s.handleGetModuleSymbolForSourceFile(ctx, parsed.(*GetSourceFileParams))
	case string(MethodResolveExternalModuleSymbol):
		return s.handleResolveExternalModuleSymbol(ctx, parsed.(*CheckerSymbolParams))
	case string(MethodIsDeclarationVisible):
		return s.handleIsDeclarationVisible(ctx, parsed.(*CheckerNodeParams))
	case string(MethodTryGetThisTypeAt):
		return s.handleTryGetThisTypeAt(ctx, parsed.(*TryGetThisTypeAtParams))
	case string(MethodAreValidPropertyAccessesForCompletions):
		return s.handleAreValidPropertyAccessesForCompletions(ctx, parsed.(*AreValidPropertyAccessesForCompletionsParams))
	case string(MethodGetTypeArgumentConstraint):
		return s.handleGetTypeArgumentConstraint(ctx, parsed.(*CheckerNodeParams))
	case string(MethodGetExportsAndPropertiesOfModule):
		return s.handleGetExportsAndPropertiesOfModule(ctx, parsed.(*CheckerSymbolParams))
	case string(MethodIsPropertyAccessible):
		return s.handleIsPropertyAccessible(ctx, parsed.(*IsPropertyAccessibleParams))
	case string(MethodGetAccessibleSymbolChain):
		return s.handleGetAccessibleSymbolChain(ctx, parsed.(*GetAccessibleSymbolChainParams))
	case string(MethodGetContextualTypeForJsxAttribute):
		return s.handleGetContextualTypeForJsxAttribute(ctx, parsed.(*CheckerNodeParams))
	case string(MethodAreValidPropertyAccesses):
		return s.handleAreValidPropertyAccesses(ctx, parsed.(*AreValidPropertyAccessesParams))
	case string(MethodGetCandidateSignaturesForStringLiteralCompletions):
		return s.handleGetCandidateSignaturesForStringLiteralCompletions(ctx, parsed.(*GetCandidateSignaturesForStringLiteralCompletionsParams))
	case string(MethodIsNullableType):
		return s.handleIsNullableType(ctx, parsed.(*CheckerTypeParams))
	case string(MethodGetElementTypeOfArrayType):
		return s.handleGetElementTypeOfArrayType(ctx, parsed.(*CheckerTypeParams))
	case string(MethodGetTypeOfPropertyOfContextualType):
		return s.handleGetTypeOfPropertyOfContextualType(ctx, parsed.(*GetPropertyOfTypeParams))
	case string(MethodFillMissingTypeArguments):
		return s.handleFillMissingTypeArguments(ctx, parsed.(*FillMissingTypeArgumentsParams))
	case string(MethodGetWidenedLiteralType):
		return s.handleGetWidenedLiteralType(ctx, parsed.(*CheckerTypeParams))
	case string(MethodGetUnmatchedProperties):
		return s.handleGetUnmatchedProperties(ctx, parsed.(*GetUnmatchedPropertiesParams))
	case string(MethodIsEmptyAnonymousObjectType):
		return s.handleIsEmptyAnonymousObjectType(ctx, parsed.(*CheckerTypeParams))
	case string(MethodIsLibType):
		return s.handleIsLibType(ctx, parsed.(*CheckerTypeParams))
	case string(MethodSymbolIsValue):
		return s.handleSymbolIsValue(ctx, parsed.(*CheckerSymbolParams))
	case string(MethodRequiresAddingImplicitUndefined):
		return s.handleRequiresAddingImplicitUndefined(ctx, parsed.(*CheckerNodeParams))
	case string(MethodGetTypeOnlyAliasDeclaration):
		return s.handleGetTypeOnlyAliasDeclaration(ctx, parsed.(*CheckerSymbolParams))
	case string(MethodResolveExternalModuleName):
		return s.handleResolveExternalModuleName(ctx, parsed.(*CheckerNodeParams))
	case string(MethodIsSymbolAccessible):
		return s.handleIsSymbolAccessible(ctx, parsed.(*IsSymbolAccessibleParams))
	case string(MethodGetIndexInfosOfIndexSymbol):
		return s.handleGetIndexInfosOfIndexSymbol(ctx, parsed.(*GetIndexInfosOfIndexSymbolParams))
	case string(MethodContainsArgumentsReference):
		return s.handleContainsArgumentsReference(ctx, parsed.(*CheckerNodeParams))
	case string(MethodGetAugmentedPropertiesOfType):
		return s.handleGetAugmentedPropertiesOfType(ctx, parsed.(*CheckerTypeParams))
	case string(MethodGetSuggestedSymbolForNonexistentProperty):
		return s.handleGetSuggestedSymbolForNonexistentProperty(ctx, parsed.(*GetSuggestedSymbolForNonexistentPropertyParams))
	case string(MethodGetSuggestedSymbolForNonexistentClassMember):
		return s.handleGetSuggestedSymbolForNonexistentClassMember(ctx, parsed.(*GetSuggestedSymbolForNonexistentClassMemberParams))
	case string(MethodGetSuggestedSymbolForNonexistentJSXAttribute):
		return s.handleGetSuggestedSymbolForNonexistentJSXAttribute(ctx, parsed.(*GetSuggestedSymbolForNonexistentJSXAttributeParams))
	case string(MethodGetSuggestedSymbolForNonexistentModule):
		return s.handleGetSuggestedSymbolForNonexistentModule(ctx, parsed.(*GetSuggestedSymbolForNonexistentModuleParams))
	case string(MethodGetSuggestedSymbolForNonexistentSymbol):
		return s.handleGetSuggestedSymbolForNonexistentSymbol(ctx, parsed.(*GetSuggestedSymbolForNonexistentSymbolParams))
	case string(MethodSymbolToNode):
		return s.handleSymbolToNode(ctx, parsed.(*SymbolToNodeBuilderParams))
	case string(MethodTypePredicateToTypePredicateNode):
		return s.handleTypePredicateToTypePredicateNode(ctx, parsed.(*TypePredicateToTypePredicateNodeParams))
	case string(MethodGetPromiseType):
		return s.handleGetIntrinsicType(ctx, parsed.(*GetIntrinsicTypeParams), (*checker.Checker).GetPromiseType)
	case string(MethodGetPromiseLikeType):
		return s.handleGetIntrinsicType(ctx, parsed.(*GetIntrinsicTypeParams), (*checker.Checker).GetPromiseLikeType)
	case string(MethodGetAnyAsyncIterableType):
		return s.handleGetAnyAsyncIterableType(ctx, parsed.(*GetIntrinsicTypeParams))
	case string(MethodGetExactOptionalProperties):
		return s.handleGetExactOptionalProperties(ctx, parsed.(*CheckerTypeParams))
	case string(MethodGetJsxNamespace):
		return s.handleGetJsxNamespace(ctx, parsed.(*CheckerNodeOptionalParams))
	case string(MethodGetJsxFragmentFactory):
		return s.handleGetJsxFragmentFactory(ctx, parsed.(*CheckerNodeParams))
	case string(MethodGetParameterIdentifierInfoAtPosition):
		return s.handleGetParameterIdentifierInfoAtPosition(ctx, parsed.(*GetParameterIdentifierInfoAtPositionParams))
	case string(MethodCreateArrayType):
		return s.handleCreateArrayType(ctx, parsed.(*CheckerTypeParams))
	case string(MethodCreatePromiseType):
		return s.handleCreatePromiseType(ctx, parsed.(*CheckerTypeParams))
	case string(MethodCreateTransientSymbolWithType):
		return s.handleCreateTransientSymbolWithType(ctx, parsed.(*CreateTransientSymbolWithTypeParams))
	case string(MethodCreateSignatureFromParts):
		return s.handleCreateSignatureFromParts(ctx, parsed.(*CreateSignatureFromPartsParams))
	case string(MethodCreateAnonymousTypeFromParts):
		return s.handleCreateAnonymousTypeFromParts(ctx, parsed.(*CreateAnonymousTypeFromPartsParams))
	case string(MethodGetMemberOverrideModifierStatus):
		return s.handleGetMemberOverrideModifierStatus(ctx, parsed.(*GetMemberOverrideModifierStatusParams))
	case string(MethodGetSymbolOfExpando):
		return s.handleGetSymbolOfExpando(ctx, parsed.(*GetSymbolOfExpandoParams))
	case string(MethodCollectVisitedTypeParameters):
		return s.handleCollectVisitedTypeParameters(ctx, parsed.(*CheckerTypeParams))
	case string(MethodResolveCompletionItem):
		return s.handleResolveCompletionItem(ctx, parsed.(*ResolveCompletionItemParams))
	case string(MethodGetImportFixes):
		return s.handleGetImportFixes(ctx, parsed.(*GetImportFixesParams))
	case string(MethodQuickinfo):
		return s.handleQuickinfo(ctx, parsed.(*QuickinfoParams))
	case string(MethodReferences):
		return s.handleReferences(ctx, parsed.(*ReferencesParams))
	case string(MethodDefinitionAndBoundSpan):
		return s.handleDefinitionAndBoundSpan(ctx, parsed.(*DefinitionAndBoundSpanParams))
	case string(MethodSignatureHelp):
		return s.handleSignatureHelp(ctx, parsed.(*SignatureHelpParams))
	case string(MethodGetRenameInfo):
		return s.handleGetRenameInfo(ctx, parsed.(*RenameInfoParams))
	case string(MethodGetEditsForRename):
		return s.handleGetEditsForRename(ctx, parsed.(*EditsForRenameParams))
	case string(MethodGetDiagnosticsBatch):
		return s.handleGetDiagnosticsBatch(ctx, parsed.(*GetProjectDiagnosticsParams))
	case string(MethodGetFileProgramDiagnostics):
		return s.handleGetFileProgramDiagnostics(ctx, parsed.(*GetProjectDiagnosticsParams))
	case string(MethodEmitBuildInfo):
		return s.handleEmitBuildInfo(ctx, parsed.(*EmitBuildInfoParams))
	case string(MethodGetTextVersion):
		return s.handleGetTextVersion(parsed.(*GetTextVersionParams))
	case string(MethodGetErrorType):
		return s.handleGetIntrinsicType(ctx, parsed.(*GetIntrinsicTypeParams), (*checker.Checker).GetErrorType)
	case string(MethodGetOptionalType):
		return s.handleGetIntrinsicType(ctx, parsed.(*GetIntrinsicTypeParams), (*checker.Checker).GetOptionalType)
	case string(MethodEmitToHost):
		return s.handleEmitToHost(ctx, parsed.(*EmitToHostParams))
	case string(MethodGetAmbientModuleIndex):
		return s.handleGetAmbientModuleIndex(ctx, parsed.(*GetAmbientModulesParams))
	case string(MethodGetModeForUsageLocationAtPosition):
		return s.handleGetModeForUsageLocationAtPosition(ctx, parsed.(*GetModeForUsageLocationAtPositionParams))
	case string(MethodGetSymbolsInScopeDedup):
		return s.handleGetSymbolsInScopeDedup(ctx, parsed.(*GetSymbolsInScopeParams))
	default:
		return nil, fmt.Errorf("unknown method: %s", method)
	}
}

// newTypeResponse registers t in the setup's project registry.
func (setup checkerSetup) newTypeResponse(t *checker.Type) *TypeResponse {
	return setup.sd.newTypeResponse(setup.projectID, t, setup.checker)
}

func (s *Session) handleGetSuggestedSymbolForNonexistentSymbol(ctx context.Context, params *GetSuggestedSymbolForNonexistentSymbolParams) (*SymbolResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	node, err := setup.resolveLocation(params.Location, nil, nil)
	if err != nil || node == nil {
		return nil, err
	}
	symbol := setup.checker.GetSuggestedSymbolForNonexistentSymbol(node, params.Name, ast.SymbolFlags(params.Meaning))
	if symbol == nil {
		return nil, nil
	}
	return setup.newSymbolResponse(symbol), nil
}

// handleGetAnyAsyncIterableType returns AsyncIterable<any,any,any> or nil.
func (s *Session) handleGetAnyAsyncIterableType(ctx context.Context, params *GetIntrinsicTypeParams) (*TypeResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	t := setup.checker.GetAnyAsyncIterableType()
	if t == nil {
		return nil, nil
	}
	return setup.newTypeResponse(t), nil
}

// handleCreateArrayType returns T[] for element type T.
func (s *Session) handleCreateArrayType(ctx context.Context, params *CheckerTypeParams) (*TypeResponse, error) {
	setup, err := s.setupChecker(ctx, params.Snapshot, params.Project)
	if err != nil {
		return nil, err
	}
	defer setup.done()

	t, err := setup.resolveTypeHandle(params.Type)
	if err != nil {
		return nil, err
	}
	return setup.newTypeResponse(setup.checker.CreateArrayType(t)), nil
}

// toAPIProgramHost decodes what a program the client describes takes from the
// client's host.
func (s *Session) toAPIProgramHost(options *CreateProgramOptions) (*project.APIProgramHost, error) {
	references, err := s.apiReferences(options.ReferencedProjects)
	if err != nil {
		return nil, err
	}
	host := &project.APIProgramHost{
		ImportedExtensions: options.ImportedExtensions,
		RootExtensions:     options.RootExtensions,
		TypingsLocation:    tspath.RootedDirectoryPath(options.TypingsLocation),
		References:         references,
	}
	if options.ConfigFile != nil {
		host.ConfigFile = &project.APIConfigFile{FileName: s.toFileName(options.ConfigFile.FileName), Text: options.ConfigFile.Text}
	}
	return host, nil
}

// preparedAutoImports is what a snapshot keeps of the auto-import registry its
// requests prepared. A language server session adopts a prepared snapshot; an
// independent one has no session, so without this every completion would build
// the registry again.
type preparedAutoImports struct {
	// preparing is held while one is prepared. Who asks for the same meanwhile
	// waits for it, instead of doing the work a second time.
	preparing sync.Mutex

	mu sync.Mutex
	// prepared is the snapshot with the registry of the last request that
	// needed one: the same programs, and the base of the next preparation and
	// of an update. Nil until a request needed it.
	prepared *project.Snapshot
	// importingFiles are the files whose auto-imports were prepared here or in
	// a snapshot this one was updated from, until closeFiles names them.
	importingFiles map[tspath.PathKey]tspath.RootedFilePath
	released       bool
}

func (a *preparedAutoImports) setImportingFiles(files map[tspath.PathKey]tspath.RootedFilePath) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.importingFiles = files
}

// replace takes over one reference to prepared, or drops it when the snapshot
// was released meanwhile.
func (a *preparedAutoImports) replace(prepared *project.Snapshot, importingFiles map[tspath.PathKey]tspath.RootedFilePath) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.released {
		prepared.Deref()
		return
	}
	if a.prepared != nil {
		a.prepared.Deref()
	}
	a.prepared, a.importingFiles = prepared, importingFiles
}

func (a *preparedAutoImports) release() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.released = true
	if a.prepared != nil {
		a.prepared.Deref()
		a.prepared = nil
	}
}

// retainPrepared returns the snapshot to answer an auto-import request from and
// to derive an update from, and its importing files. The caller releases it.
func (s *Session) retainPrepared(sd *snapshotData) (*project.Snapshot, map[tspath.PathKey]tspath.RootedFilePath) {
	sd.autoImports.mu.Lock()
	defer sd.autoImports.mu.Unlock()
	snapshot := sd.autoImports.prepared
	if snapshot == nil {
		snapshot = sd.snapshot
	}
	s.snapshotHost.RetainSnapshot(snapshot)
	return snapshot, sd.autoImports.importingFiles
}

// prepareAutoImports derives from the snapshot (retainPrepared) one with the
// file's auto-imports ready in the project, and keeps it for the next request. The
// caller releases the result.
// Ledger(tsgo-autoimport-requested-project) — README behavior table row.
func (s *Session) prepareAutoImports(ctx context.Context, sd *snapshotData, fileName tspath.RootedFilePath, projectID project.ID, preferences *lsutil.UserPreferences) *project.Snapshot {
	sd.autoImports.preparing.Lock()
	defer sd.autoImports.preparing.Unlock()
	base, importingFiles := s.retainPrepared(sd)
	if registry := base.AutoImportRegistry(); registry != nil && registry.IsPreparedForImportingFile(fileName, projectID, *preferences) {
		return base
	}
	defer base.Deref()
	importingFiles = maps.Clone(importingFiles)
	if importingFiles == nil {
		importingFiles = make(map[tspath.PathKey]tspath.RootedFilePath)
	}
	importingFiles[s.pathKey(fileName)] = fileName

	prepared := s.snapshotHost.CloneSnapshotWithAutoImportsForProject(ctx, base, lsconv.FileNameToDocumentURI(fileName), projectID, preferences, importingFiles, nil)
	if s.projectSession != nil {
		s.projectSession.TryAdoptSnapshotInBackground(base, prepared)
	}
	if ctx.Err() == nil {
		s.snapshotHost.RetainSnapshot(prepared)
		sd.autoImports.replace(prepared, importingFiles)
	}
	return prepared
}

// warmAutoImports prepares the auto-imports of the file that the user edits, for
// the completion that may follow. Work that the next edit throws away is not worth
// starting while the user types, so it waits for a pause; the release of the
// snapshot ends it.
// Ledger(tsgo-autoimport-after-pause) — README behavior table row.
func (s *Session) warmAutoImports(ctx context.Context, sd *snapshotData, params *WarmAutoImportsParams) {
	if params == nil {
		return
	}
	preferences := sd.snapshot.UserPreferences()
	// Ledger(tsgo-autoimport-request-preferences) — README behavior table row.
	if params.UserPreferences != nil {
		preferences = *params.UserPreferences
	}
	projects := sd.snapshot.ProjectCollection.SyntheticProjects()
	i := slices.IndexFunc(projects, func(p *project.Project) bool {
		return p.GetProgram() != nil && p.GetProgram().GetSourceFile(params.File) != nil
	})
	if i < 0 || preferences.IncludeCompletionsForModuleExports.IsFalse() {
		return
	}
	warmCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	s.snapshotsMu.Lock()
	defer s.snapshotsMu.Unlock()
	if sd.prefetchDead {
		cancel()
		return
	}
	sd.prefetchCancels = append(sd.prefetchCancels, cancel)
	go func() {
		select {
		case <-time.After(s.snapshotHost.DebounceDelay()):
		case <-warmCtx.Done():
			return
		}
		if held, err := s.retainSnapshotData(sd.handle); err != nil || held != sd {
			return
		}
		defer func() { _ = s.releaseSnapshot(sd.handle) }()
		s.prepareAutoImports(warmCtx, sd, params.File, projects[i].ID(), &preferences).Deref()
	}()
}

// filesOfOtherFormat returns the files that the two programs of a project have
// alike but for the module format: `"type"` of a package.json has changed.
func filesOfOtherFormat(old, new *compiler.Program) []tspath.PathKey {
	if old == nil || new == nil || old == new {
		return nil
	}
	var paths []tspath.PathKey
	oldFiles := old.FilesByPath()
	for path, file := range new.FilesByPath() {
		if oldFiles[path] == file && old.GetSourceFileMetaData(path).ImpliedNodeFormat != new.GetSourceFileMetaData(path).ImpliedNodeFormat {
			paths = append(paths, path)
		}
	}
	return paths
}

// withoutFiles returns files without the closed ones.
func (s *Session) withoutFiles(files map[tspath.PathKey]tspath.RootedFilePath, closed []DocumentIdentifier) map[tspath.PathKey]tspath.RootedFilePath {
	if len(files) == 0 || len(closed) == 0 {
		return files
	}
	files = maps.Clone(files)
	for _, file := range closed {
		delete(files, s.toURI(file).PathKey(s.caseSensitivity()))
	}
	return files
}
