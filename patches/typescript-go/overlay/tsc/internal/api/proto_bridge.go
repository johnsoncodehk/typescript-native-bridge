package api

// TNB additions to package api, kept out of proto.go so its in-place patch
// carries only edits to upstream code.

import (
	"context"
	"reflect"
	"slices"

	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsutil"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/project"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
)

// OpenProjectParams pairs a tsconfig with the client's effective compiler
// options and project references (a snapshot request's projectOptions).
//
// CompilerOptions is the client host's merged CLI + tsconfig + extends parse
// (stock parseCommandLine result). CLI-only flags never appear in the on-disk
// tsconfig, so a Go program built from the disk parse alone silently diverges
// from the client's (`tsc --strict` against a `"strict": false` tsconfig
// reported nothing). When present, the wire options REPLACE the disk-parsed
// options for this project (file expansion still comes from the disk config),
// and so do the references: a client that gives none has none, as in stock's
// createProgram, whatever the tsconfig says. A project without an entry keeps
// the disk parse.
type OpenProjectParams struct {
	File            DocumentIdentifier    `json:"file"`
	CompilerOptions *core.CompilerOptions `json:"compilerOptions,omitempty"`
	// ProjectReferences has the shape of createPrograms' projectReferences.
	ProjectReferences []*core.ProjectReference `json:"projectReferences,omitempty"`
	// ExtraFileExtensions are the extensions beyond TypeScript's that the client's root files have. The
	// field of the same name beside the changes is for the configs of the whole session.
	ExtraFileExtensions []ExtraFileExtensionWire `json:"extraFileExtensions,omitempty"`
	// ImportedExtensions are the extensions beyond TypeScript's that the client's module resolution resolves imports to.
	ImportedExtensions []string `json:"importedExtensions,omitempty"`
	// RootExtensions are the extensions that the client's compiler has for its own: a root file or a
	// reference may have one without allowNonTsExtensions.
	RootExtensions []string `json:"rootExtensions,omitempty"`
	// TypingsLocation is where the client's typings installer puts the types it installs.
	TypingsLocation string `json:"typingsLocation,omitempty"`
	// ReferencedProjects are those of the projects that this one references, directly or through another one, whose
	// options in the client's host are not what their configs say: `tsc -b` puts its flags over each. Without options,
	// they are those that an earlier request gave for the file: many projects reference the same one.
	ReferencedProjects []ReferencedProjectParams `json:"referencedProjects,omitempty"`
}

type ReferencedProjectParams struct {
	File            DocumentIdentifier    `json:"file"`
	CompilerOptions *core.CompilerOptions `json:"compilerOptions,omitempty"`
}

// ExtraFileExtensionWire is the JSON form of tsoptions.FileExtensionInfo for updateSnapshot.
type ExtraFileExtensionWire struct {
	Extension  string `json:"extension"`
	ScriptKind int    `json:"scriptKind"`
}

// OpenFileWithContent pairs a file name with its content and script kind for
// host-fed overlays (mirrors LSP textDocument/didOpen with content).
type OpenFileWithContent struct {
	FileName   string `json:"fileName"`
	Content    string `json:"content"`
	ScriptKind int    `json:"scriptKind"` // core.ScriptKind: 0 (infer from the name), JS, JSX, TS, TSX or JSON; any other value is rejected
	// Edits carries an incremental update to the overlay the session already
	// holds: instead of re-sending full content per host edit, the client
	// forwards the tsserver change deltas (UTF-16 code units, stock
	// ScriptInfo.editContent's native domain). Content is empty when Edits
	// is set; the session splices them into its stored overlay text.
	Edits []TextEditWire `json:"edits,omitempty"`
	// BaseVersion is the client-side count of delta pushes already applied to
	// this file's overlay (0 right after a full-content push). The session
	// rejects a mismatch loudly: a silent gap would corrupt every later text.
	BaseVersion *int `json:"baseVersion,omitempty"`
}

// LightSymbolResponse is a symbol wire shape without declarations (cheap to
// serialize). It carries the same owner a SymbolResponse would: the client
// interns a symbol in its owner's table (a file-owned symbol in its source
// file's), so a symbol first seen light and later in full is one object.
type LightSymbolResponse struct {
	Reference  SymbolReference         `json:"reference"`
	Name       string                  `json:"name"`
	Flags      uint32                  `json:"flags"`
	CheckFlags uint32                  `json:"checkFlags"`
	Parent     *CompactSymbolReference `json:"parent,omitempty"`
}

// GetBuilderFileGraphParams are parameters for the getBuilderFileGraph method,
// which returns builder-state metadata (content-hash version, referenced-file
// edges, global-scope effect, implied format) for every file in the program.
type GetBuilderFileGraphParams struct {
	Snapshot SnapshotID     `json:"snapshot"`
	Project  project.Handle `json:"project"`
}

// BuilderFileGraphResponse is the response of getBuilderFileGraph. Paths are the
// canonical tsgo paths that are referenced, each of them once: a program has many
// more references than files, and the host keeps them as long as the program.
type BuilderFileGraphResponse struct {
	Paths []string                 `json:"paths" nonnil:"true"`
	Files []*BuilderFileGraphEntry `json:"files" nonnil:"true"`
}

// BuilderFileGraphEntry is one file of getBuilderFileGraph. Refs are indexes of
// Paths; FileName preserves original casing.
type BuilderFileGraphEntry struct {
	FileName           string  `json:"fileName"`
	Version            string  `json:"version"`
	AffectsGlobalScope bool    `json:"affectsGlobalScope,omitempty"`
	ImpliedNodeFormat  int32   `json:"impliedNodeFormat,omitempty"`
	Refs               []int32 `json:"refs,omitempty"`
}

// GetProgramInfoParams are parameters for the program-info methods that need
// only a snapshot and a project: getMissingFilePaths, getDuplicatePackageFiles, getFileIncludeReasons, getProgramResolutionInfo, getUnresolvedImports, getClassifiableNames and
// getUsesUriStyleNodeCoreModules. Response payloads are the wire DTOs built in
// internal/compiler/programinfo.go.
type GetProgramInfoParams struct {
	Snapshot SnapshotID     `json:"snapshot"`
	Project  project.Handle `json:"project"`
}

// WarmAutoImportsParams names a file that the user edits. Its auto-imports are
// prepared in the background once the updated snapshot is not replaced for a while,
// for the completion that may follow, with the preferences that it will ask with.
type WarmAutoImportsParams struct {
	File            tspath.RootedFilePath   `json:"file"`
	UserPreferences *lsutil.UserPreferences `json:"userPreferences,omitempty"`
}

// onlyCompares reports whether the request asks for nothing but what the disk has
// otherwise than base. A program that an earlier update left out of date is made.
func (p CreateSnapshotParams) onlyCompares(base *project.Snapshot) bool {
	if p.CompareFiles == nil && !p.CompareDisk || slices.ContainsFunc(base.ProjectCollection.Projects(), (*project.Project).IsDirty) {
		return false
	}
	p.CompareFiles, p.CompareDisk, p.EnsurePrograms, p.PrefetchDiagnostics = nil, false, nil, false
	return reflect.DeepEqual(p, CreateSnapshotParams{})
}

// GetSourceFileStatesParams are parameters for the getSourceFileStates method.
type GetSourceFileStatesParams struct {
	Snapshot SnapshotID     `json:"snapshot"`
	Project  project.Handle `json:"project"`
	// Files are those to tell of: all files of the program, in the order of
	// getSourceFileNames, if there is none.
	Files []tspath.RootedFilePath `json:"files,omitempty"`
}

// SourceFileStates is the getSourceFileStates payload.
type SourceFileStates struct {
	// Versions are the hashes of the texts, "" for a file that the program does not
	// have. Two programs have the same text for a file where the hashes are the same.
	Versions []string `json:"versions" nonnil:"true"`
	// Formats are the implied node formats, left out where no file has one.
	Formats []int32 `json:"formats,omitempty"`
}

// GetFileTextsParams are parameters for the getFileTexts method.
type GetFileTextsParams struct {
	Snapshot SnapshotID              `json:"snapshot"`
	Files    []tspath.RootedFilePath `json:"files"`
}

// GetFilesChangedOnDiskParams are parameters for the getFilesChangedOnDisk method.
type GetFilesChangedOnDiskParams struct {
	Files []DocumentIdentifier `json:"files"`
}

// StartTracingParams are parameters for the startTracing method: the directory,
// a part of the files' names where several projects write to it, and the config.
type StartTracingParams struct {
	TraceDir       string `json:"traceDir"`
	Name           string `json:"name,omitempty"`
	ConfigFilePath string `json:"configFilePath,omitempty"`
}

// GetLookupLocationsParams are parameters for the getLookupLocations method.
// Known is the Key of the caller's last answer: when the locations still hash
// to it, the response carries the key alone.
type GetLookupLocationsParams struct {
	Snapshot SnapshotID     `json:"snapshot"`
	Project  project.Handle `json:"project"`
	Known    string         `json:"known,omitempty"`
}

// LookupLocationsResponse is the getLookupLocations payload
// (project.LookupLocations). Both lists are absent when the key is the caller's
// Known one.
type LookupLocationsResponse struct {
	Key string `json:"key"`
	// Since is in milliseconds of the epoch.
	Since   int64                   `json:"since"`
	Read    []string                `json:"read,omitempty"`
	Folders []*project.LookupFolder `json:"folders,omitempty"`
}

// GetChangedLookupsParams are parameters for the getChangedLookups method.
type GetChangedLookupsParams struct {
	Snapshot SnapshotID           `json:"snapshot"`
	Project  project.Handle       `json:"project"`
	Folders  []DocumentIdentifier `json:"folders"`
	// Files are files of the program that nobody has watched since it read them.
	Files []DocumentIdentifier `json:"files,omitempty"`
}

// ChangedLookupsResponse is the getChangedLookups payload
// (project.Snapshot.ChangedLookups).
type ChangedLookupsResponse struct {
	Changed []string `json:"changed,omitempty"`
	Created []string `json:"created,omitempty"`
}

// GetSymbolsInScopeResponse is the dedup response shape for getSymbolsInScope.
// Known lists ids of symbols an earlier dedup response against the same
// snapshot carried in full; the client looks them up among the payloads it
// kept (a client that kept none asks upstream's getSymbolsInScope). Symbols
// carries the full payload for first-seen symbols.
type GetSymbolsInScopeResponse struct {
	Known   []SymbolID        `json:"known,omitempty"`
	Symbols []*SymbolResponse `json:"symbols,omitempty"`
}

// GetSymbolsDeclarationsParams batch-upgrades light prefetch symbols to full
// declaration payloads in one RPC (snapshot registry only; no checker).
type GetSymbolsDeclarationsParams struct {
	Symbols []SymbolReference `json:"symbols"`
}

// CompletionEntryDataResponse mirrors the stock CompletionEntryData payload:
// present exactly on auto-import (sourced) entries, where consumers either
// send it back to getCompletionEntryDetails or key their own metadata on it
// (volar's getAutoImportSuggestions filters on data presence).
type CompletionEntryDataResponse struct {
	ExportName        string                     `json:"exportName,omitempty"`
	FileName          string                     `json:"fileName,omitempty"`
	ModuleSpecifier   string                     `json:"moduleSpecifier,omitempty"`
	AmbientModuleName string                     `json:"ambientModuleName,omitempty"`
	TnbCompletionData *TnbCompletionDataResponse `json:"tnbCompletionData,omitempty"`
}

// GetNonOptionalTypeParams are the parameters for the getNonOptionalType method.
type GetNonOptionalTypeParams struct {
	Snapshot SnapshotID     `json:"snapshot"`
	Project  project.Handle `json:"project"`
	Type     TypeID         `json:"type"`
}

// GetUnionTypeParams combines multiple types into a union.
type GetUnionTypeParams struct {
	Snapshot       SnapshotID     `json:"snapshot"`
	Project        project.Handle `json:"project"`
	Types          []TypeID       `json:"types"`
	UnionReduction int32          `json:"unionReduction,omitempty"`
}

// CheckerTypesParams are parameters for checker methods that operate on multiple types.
type CheckerTypesParams struct {
	Snapshot SnapshotID     `json:"snapshot"`
	Project  project.Handle `json:"project"`
	Types    []TypeID       `json:"types"`
}

// IsTypeInvalidDueToUnionDiscriminantParams checks whether a union discriminant
// makes an object-literal property invalid for completion filtering.
type IsTypeInvalidDueToUnionDiscriminantParams struct {
	Snapshot SnapshotID     `json:"snapshot"`
	Project  project.Handle `json:"project"`
	Type     TypeID         `json:"type"`
	Location NodeHandle     `json:"location"`
}

// GetPropertiesForObjectExpressionParams runs the whole stock
// Completions.getPropertiesForObjectExpression pipeline (promise filtering,
// union reduction, union-member filtering, property merge) in one round trip.
// Location must be the ObjectLiteralExpression or JsxAttributes being completed.
type GetPropertiesForObjectExpressionParams struct {
	Snapshot        SnapshotID     `json:"snapshot"`
	Project         project.Handle `json:"project"`
	ContextualType  TypeID         `json:"contextualType"`
	CompletionsType TypeID         `json:"completionsType,omitempty"`
	Location        NodeHandle     `json:"location"`
}

// ObjectExpressionMemberResponse carries the promise verdict for one member of
// the contextual type (or the contextual type itself when it is not a union).
type ObjectExpressionMemberResponse struct {
	Type         *TypeResponse `json:"type"`
	PromisedType *TypeResponse `json:"promisedType,omitempty"`
}

// ObjectExpressionFinalMemberResponse carries the per-member filter verdicts
// stock getApparentProperties computes for each union constituent.
type ObjectExpressionFinalMemberResponse struct {
	Type                     *TypeResponse `json:"type"`
	IsArrayLike              bool          `json:"isArrayLike,omitempty"`
	InvalidDueToDiscriminant bool          `json:"invalidDueToUnionDiscriminant,omitempty"`
	HasCallOrConstruct       bool          `json:"hasCallOrConstructSignatures,omitempty"`
	// Apparent properties, populated only for class members (stock checks
	// containsNonPublicProperties on them client-side).
	ApparentProperties []*SymbolResponse `json:"apparentProperties,omitempty"`
}

// GetPropertiesForObjectExpressionResponse is the composite result used by the
// client to seed its per-call caches so the stock completions path costs one RPC.
type GetPropertiesForObjectExpressionResponse struct {
	Members             []*ObjectExpressionMemberResponse      `json:"members"`
	PromiseFilteredType *TypeResponse                          `json:"promiseFilteredType"`
	MergedType          *TypeResponse                          `json:"mergedType,omitempty"`
	FinalMembers        []*ObjectExpressionFinalMemberResponse `json:"finalMembers,omitempty"`
	// Final union members that survive the filter, in union order (matches the
	// argument stock passes to getAllPossiblePropertiesOfTypes).
	FilteredTypes []TypeID          `json:"filteredTypes,omitempty"`
	Properties    []*SymbolResponse `json:"properties,omitempty"`
}

// GetResolvedSignatureForSignatureHelpParams are the parameters for
// getResolvedSignatureForSignatureHelp. ArgumentCount of -1 means undefined
// (stock falls back to the call's argument-list length).
type GetResolvedSignatureForSignatureHelpParams struct {
	Snapshot      SnapshotID     `json:"snapshot"`
	Project       project.Handle `json:"project"`
	Location      NodeHandle     `json:"location"`
	ArgumentCount int32          `json:"argumentCount"`
}

// GetResolvedSignatureForSignatureHelpResponse carries the resolved signature
// plus overload candidates (stock fills an out-array; the bridge returns both).
type GetResolvedSignatureForSignatureHelpResponse struct {
	Resolved   *SignatureResponse   `json:"resolved"`
	Candidates []*SignatureResponse `json:"candidates"`
}

// GetExpandedParametersParams are the parameters for getExpandedParameters.
type GetExpandedParametersParams struct {
	Snapshot           SnapshotID     `json:"snapshot"`
	Project            project.Handle `json:"project"`
	Signature          SignatureID    `json:"signature"`
	SkipUnionExpanding bool           `json:"skipUnionExpanding,omitempty"`
}

// HasEffectiveRestParameterParams are the parameters for hasEffectiveRestParameter.
type HasEffectiveRestParameterParams struct {
	Snapshot  SnapshotID     `json:"snapshot"`
	Project   project.Handle `json:"project"`
	Signature SignatureID    `json:"signature"`
}

// GetContextualTypeForObjectLiteralElementParams are the parameters for
// getContextualTypeForObjectLiteralElement.
type GetContextualTypeForObjectLiteralElementParams struct {
	Snapshot     SnapshotID     `json:"snapshot"`
	Project      project.Handle `json:"project"`
	Location     NodeHandle     `json:"location"`
	ContextFlags int32          `json:"contextFlags,omitempty"`
}

// CheckerNodeOptionalParams are parameters for checker methods with an optional node.
type CheckerNodeOptionalParams struct {
	Snapshot SnapshotID     `json:"snapshot"`
	Project  project.Handle `json:"project"`
	Location NodeHandle     `json:"location,omitempty"`
}

// GetParameterIdentifierInfoAtPositionParams are parameters for getParameterIdentifierInfoAtPosition.
type GetParameterIdentifierInfoAtPositionParams struct {
	Snapshot  SnapshotID     `json:"snapshot"`
	Project   project.Handle `json:"project"`
	Signature SignatureID    `json:"signature"`
	Position  int32          `json:"position"`
}

// ParameterIdentifierInfoResponse is the JSON shape for getParameterIdentifierInfoAtPosition.
// parameter is a NodeHandle for the Identifier (stock: Identifier, not Symbol).
type ParameterIdentifierInfoResponse struct {
	Parameter       NodeHandle `json:"parameter,omitempty"`
	ParameterName   string     `json:"parameterName"`
	IsRestParameter bool       `json:"isRestParameter"`
}

// CreateTransientSymbolWithTypeParams are parameters for createTransientSymbolWithType.
type CreateTransientSymbolWithTypeParams struct {
	Snapshot SnapshotID     `json:"snapshot"`
	Project  project.Handle `json:"project"`
	Flags    uint32         `json:"flags"`
	Name     string         `json:"name"`
	Type     TypeID         `json:"type,omitempty"`
}

// CreateSignatureFromPartsParams are parameters for createSignatureFromParts.
type CreateSignatureFromPartsParams struct {
	Snapshot         SnapshotID        `json:"snapshot"`
	Project          project.Handle    `json:"project"`
	Parameters       []SymbolReference `json:"parameters"`
	ReturnType       TypeID            `json:"returnType"`
	MinArgumentCount int32             `json:"minArgumentCount"`
	Flags            uint32            `json:"flags"`
	TypeParameters   []TypeID          `json:"typeParameters,omitempty"`
	ThisParameter    *SymbolReference  `json:"thisParameter,omitempty"`
}

// IndexInfoPartWire is the wire shape for an index info in createAnonymousTypeFromParts.
type IndexInfoPartWire struct {
	KeyType    TypeID `json:"keyType"`
	ValueType  TypeID `json:"valueType"`
	IsReadonly bool   `json:"isReadonly"`
}

// CreateAnonymousTypeFromPartsParams are parameters for createAnonymousTypeFromParts.
type CreateAnonymousTypeFromPartsParams struct {
	Snapshot            SnapshotID          `json:"snapshot"`
	Project             project.Handle      `json:"project"`
	Symbol              *SymbolReference    `json:"symbol,omitempty"`
	Members             []SymbolReference   `json:"members"`
	CallSignatures      []SignatureID       `json:"callSignatures"`
	ConstructSignatures []SignatureID       `json:"constructSignatures"`
	IndexInfos          []IndexInfoPartWire `json:"indexInfos"`
}

// GetMemberOverrideModifierStatusParams are parameters for getMemberOverrideModifierStatus.
type GetMemberOverrideModifierStatusParams struct {
	Snapshot          SnapshotID      `json:"snapshot"`
	Project           project.Handle  `json:"project"`
	ClassLike         NodeHandle      `json:"classLike"`
	Symbol            SymbolReference `json:"symbol"`
	MemberHasOverride bool            `json:"memberHasOverride"`
	MemberHasAbstract bool            `json:"memberHasAbstract"`
	MemberIsStatic    bool            `json:"memberIsStatic"`
	MemberHasName     bool            `json:"memberHasName"`
}

// GetSymbolOfExpandoParams are parameters for getSymbolOfExpando.
type GetSymbolOfExpandoParams struct {
	Snapshot         SnapshotID     `json:"snapshot"`
	Project          project.Handle `json:"project"`
	Location         NodeHandle     `json:"location"`
	AllowDeclaration bool           `json:"allowDeclaration"`
}

// TryGetThisTypeAtParams are parameters for tryGetThisTypeAt.
type TryGetThisTypeAtParams struct {
	Snapshot          SnapshotID     `json:"snapshot"`
	Project           project.Handle `json:"project"`
	Location          NodeHandle     `json:"location"`
	IncludeGlobalThis bool           `json:"includeGlobalThis"`
	Container         NodeHandle     `json:"container,omitempty"`
}

// AreValidPropertyAccessesForCompletionsParams are parameters for
// areValidPropertyAccessesForCompletions: one verdict per symbol, in order.
type AreValidPropertyAccessesForCompletionsParams struct {
	Snapshot SnapshotID        `json:"snapshot"`
	Project  project.Handle    `json:"project"`
	Location NodeHandle        `json:"location"`
	Type     TypeID            `json:"type"`
	Symbols  []SymbolReference `json:"symbols"`
}

// IsPropertyAccessibleParams are parameters for isPropertyAccessible.
type IsPropertyAccessibleParams struct {
	Snapshot SnapshotID      `json:"snapshot"`
	Project  project.Handle  `json:"project"`
	Location NodeHandle      `json:"location"`
	IsSuper  bool            `json:"isSuper"`
	IsWrite  bool            `json:"isWrite"`
	Type     TypeID          `json:"type"`
	Symbol   SymbolReference `json:"symbol"`
}

// GetAccessibleSymbolChainParams are parameters for getAccessibleSymbolChain.
type GetAccessibleSymbolChainParams struct {
	Snapshot                SnapshotID      `json:"snapshot"`
	Project                 project.Handle  `json:"project"`
	Symbol                  SymbolReference `json:"symbol"`
	EnclosingDeclaration    NodeHandle      `json:"enclosingDeclaration,omitempty"`
	Meaning                 uint32          `json:"meaning"`
	UseOnlyExternalAliasing bool            `json:"useOnlyExternalAliasing"`
}

// AreValidPropertyAccessesParams are parameters for areValidPropertyAccesses:
// one verdict per property name, in order.
type AreValidPropertyAccessesParams struct {
	Snapshot      SnapshotID     `json:"snapshot"`
	Project       project.Handle `json:"project"`
	Location      NodeHandle     `json:"location"`
	PropertyNames []string       `json:"propertyNames"`
}

// GetCandidateSignaturesForStringLiteralCompletionsParams are parameters for
// getCandidateSignaturesForStringLiteralCompletions.
type GetCandidateSignaturesForStringLiteralCompletionsParams struct {
	Snapshot        SnapshotID     `json:"snapshot"`
	Project         project.Handle `json:"project"`
	Call            NodeHandle     `json:"call"`
	EditingArgument NodeHandle     `json:"editingArgument"`
}

// FillMissingTypeArgumentsParams are parameters for fillMissingTypeArguments.
type FillMissingTypeArgumentsParams struct {
	Snapshot                SnapshotID     `json:"snapshot"`
	Project                 project.Handle `json:"project"`
	TypeArguments           []TypeID       `json:"typeArguments"`
	TypeParameters          []TypeID       `json:"typeParameters"`
	MinTypeArgumentCount    int32          `json:"minTypeArgumentCount"`
	IsJavaScriptImplicitAny bool           `json:"isJavaScriptImplicitAny"`
}

// GetUnmatchedPropertiesParams are parameters for getUnmatchedProperties.
type GetUnmatchedPropertiesParams struct {
	Snapshot                    SnapshotID     `json:"snapshot"`
	Project                     project.Handle `json:"project"`
	Source                      TypeID         `json:"source"`
	Target                      TypeID         `json:"target"`
	RequireOptionalProperties   bool           `json:"requireOptionalProperties"`
	MatchDiscriminantProperties bool           `json:"matchDiscriminantProperties"`
}

// IsSymbolAccessibleParams are parameters for isSymbolAccessible.
type IsSymbolAccessibleParams struct {
	Snapshot                          SnapshotID      `json:"snapshot"`
	Project                           project.Handle  `json:"project"`
	Symbol                            SymbolReference `json:"symbol"`
	EnclosingDeclaration              NodeHandle      `json:"enclosingDeclaration,omitempty"`
	Meaning                           uint32          `json:"meaning"`
	ShouldComputeAliasesToMakeVisible bool            `json:"shouldComputeAliasesToMakeVisible"`
}

// SymbolAccessibilityResultResponse is the JSON shape for isSymbolAccessible.
type SymbolAccessibilityResultResponse struct {
	Accessibility   int32  `json:"accessibility"`
	ErrorSymbolName string `json:"errorSymbolName,omitempty"`
	ErrorModuleName string `json:"errorModuleName,omitempty"`
}

// GetIndexInfosOfIndexSymbolParams are parameters for getIndexInfosOfIndexSymbol.
type GetIndexInfosOfIndexSymbolParams struct {
	Snapshot SnapshotID      `json:"snapshot"`
	Project  project.Handle  `json:"project"`
	Symbol   SymbolReference `json:"symbol"`
}

// GetSuggestedSymbolForNonexistentPropertyParams — name is a MemberName node.
type GetSuggestedSymbolForNonexistentPropertyParams struct {
	Snapshot SnapshotID     `json:"snapshot"`
	Project  project.Handle `json:"project"`
	Location NodeHandle     `json:"location"`
	Type     TypeID         `json:"type"`
}

// GetSuggestedSymbolForNonexistentClassMemberParams — name is a plain string.
type GetSuggestedSymbolForNonexistentClassMemberParams struct {
	Snapshot SnapshotID     `json:"snapshot"`
	Project  project.Handle `json:"project"`
	Name     string         `json:"name"`
	Type     TypeID         `json:"type"`
}

// GetSuggestedSymbolForNonexistentJSXAttributeParams — name is a string (idText).
type GetSuggestedSymbolForNonexistentJSXAttributeParams struct {
	Snapshot SnapshotID     `json:"snapshot"`
	Project  project.Handle `json:"project"`
	Name     string         `json:"name"`
	Type     TypeID         `json:"type"`
}

// GetSuggestedSymbolForNonexistentModuleParams — name node + module symbol.
type GetSuggestedSymbolForNonexistentModuleParams struct {
	Snapshot SnapshotID      `json:"snapshot"`
	Project  project.Handle  `json:"project"`
	Location NodeHandle      `json:"location"`
	Symbol   SymbolReference `json:"symbol"`
}

// GetSuggestedSymbolForNonexistentSymbolParams — location + name + meaning.
type GetSuggestedSymbolForNonexistentSymbolParams struct {
	Snapshot SnapshotID     `json:"snapshot"`
	Project  project.Handle `json:"project"`
	Location NodeHandle     `json:"location"`
	Name     string         `json:"name"`
	Meaning  int32          `json:"meaning"`
}

// SymbolToNodeBuilderParams — shared by symbolToExpression/Node/EntityName.
type SymbolToNodeBuilderParams struct {
	Snapshot      SnapshotID      `json:"snapshot"`
	Project       project.Handle  `json:"project"`
	Symbol        SymbolReference `json:"symbol"`
	Meaning       int32           `json:"meaning"`
	Location      NodeHandle      `json:"location,omitempty"`
	Flags         int32           `json:"flags,omitempty"`
	InternalFlags int32           `json:"internalFlags,omitempty"`
}

// TypePredicateToTypePredicateNodeParams — reconstruct TypePredicate from wire fields.
type TypePredicateToTypePredicateNodeParams struct {
	Snapshot       SnapshotID     `json:"snapshot"`
	Project        project.Handle `json:"project"`
	Kind           int32          `json:"kind"`
	ParameterIndex int32          `json:"parameterIndex"`
	ParameterName  string         `json:"parameterName,omitempty"`
	Type           TypeID         `json:"type,omitempty"`
	Location       NodeHandle     `json:"location,omitempty"`
	Flags          int32          `json:"flags,omitempty"`
}

// GetModeForUsageLocationAtPositionParams locate a module-specifier string literal.
type GetModeForUsageLocationAtPositionParams struct {
	Snapshot SnapshotID         `json:"snapshot"`
	Project  project.Handle     `json:"project"`
	File     DocumentIdentifier `json:"file"`
	Position uint32             `json:"position"`
}

// ResolutionModeResponse is ESNext/CommonJS, or null when stock would return undefined.
type ResolutionModeResponse struct {
	Mode *int32 `json:"mode"`
}

// ModuleKindResponse is the emit module format for a source file.
type ModuleKindResponse struct {
	Kind int32 `json:"kind"`
}

// EmitToHostParams are parameters for the emit method.
type EmitToHostParams struct {
	Snapshot SnapshotID          `json:"snapshot"`
	Project  project.Handle      `json:"project"`
	File     *DocumentIdentifier `json:"file,omitempty"`
	// EmitOnly maps to compiler.EmitOnly (0=All, 1=Js, 2=Dts, 3=BuilderSignature). nil = All.
	// Forced declaration emit is ForceDtsEmit.
	EmitOnly     *int `json:"emitOnly,omitempty"`
	ForceDtsEmit bool `json:"forceDtsEmit,omitempty"`
	// ForBuildInfo is set by the solution builder, which emits file by file and
	// then asks for the build info: that has to say what was emitted.
	ForBuildInfo bool `json:"forBuildInfo,omitempty"`
	// Force (with ForBuildInfo) emits a file of which nothing is pending too:
	// `tsc -b --force`.
	Force bool `json:"force,omitempty"`
}

// EmitToHostOutputFile is one file produced by emit; the JS host writes it to disk so
// --noEmit, Volar output redirection, and build-mode writeFile wrapping are honored.
type EmitToHostOutputFile struct {
	FileName           string `json:"fileName"`
	Text               string `json:"text"`
	WriteByteOrderMark bool   `json:"writeByteOrderMark"`
	// SourceFile is the file the output was emitted from: stock's writeFile
	// names it, and hosts (the builder, @volar/typescript) act on it.
	SourceFile string `json:"sourceFile"`
	// SourceMapUrlPos (in UTF-16 code units) and Diagnostics are what stock's writeFile gets as data: a builder's
	// signature of a declaration file leaves out the comment that names the map, and takes in the errors.
	SourceMapUrlPos *int                  `json:"sourceMapUrlPos,omitempty"`
	Diagnostics     []*DiagnosticResponse `json:"diagnostics,omitempty"`
}

// EmitToHostResponse is the API response for the emit method.
type EmitToHostResponse struct {
	EmitSkipped  bool                    `json:"emitSkipped"`
	Diagnostics  []*DiagnosticResponse   `json:"diagnostics,omitempty"`
	EmittedFiles []string                `json:"emittedFiles,omitempty"`
	OutputFiles  []*EmitToHostOutputFile `json:"outputFiles,omitempty"`
}

// GetTextVersionParams are parameters for the getTextVersion method: the text of
// a file as the host reads it.
type GetTextVersionParams struct {
	Text string `json:"text"`
}

// EmitBuildInfoParams are parameters for the emitBuildInfo method. The response
// is an EmitToHostResponse whose outputFiles carry the serialized .tsbuildinfo for
// the JS host to write.
type EmitBuildInfoParams struct {
	Snapshot SnapshotID     `json:"snapshot"`
	Project  project.Handle `json:"project"`
	// Build mirrors the `tsc -b` command-line flag: the solution builder passes
	// build-mode via the command line (never the tsconfig on disk that this
	// project was loaded from), and buildinfo emit for non-incremental projects
	// only happens under that flag.
	Build bool `json:"build,omitempty"`
	// NotWritten are the emitted files with an output the host could not write.
	NotWritten []DocumentIdentifier `json:"notWritten,omitempty"`
}

// TextEditWire is one host edit delta in UTF-16 code units.
type TextEditWire struct {
	Start        int    `json:"start"`
	DeleteLength int    `json:"deleteLength"`
	InsertText   string `json:"insertText"`
}

// withClientCapabilities gives a completion request the capabilities its client
// states in it; the completion code reads them from the context.
func (p *GetCompletionsAtPositionParams) withClientCapabilities(ctx context.Context) context.Context {
	var capabilities lsproto.ResolvedClientCapabilities
	completion := &capabilities.TextDocument.Completion
	completion.CompletionItem.SnippetSupport = p.SnippetText
	completion.CompletionItem.LabelDetailsSupport = p.LabelDetails
	// tsgo asks before it says which characters accept a completion. A client
	// of tsserver has nothing to declare: it always gets them.
	completion.CompletionItem.CommitCharactersSupport = true
	completion.CompletionList.ItemDefaults = []string{"commitCharacters"}
	return lsproto.WithClientCapabilities(ctx, &capabilities)
}

type TnbCompletionDataResponse struct {
	AutoImport *lsproto.AutoImportFix `json:"autoImport,omitempty"`
}

// TNB's RPC methods. Upstream's own methods, and the ones upstream now
// implements under the same name, live in proto.go.
const (
	MethodGetBuilderFileGraph                                 Method = "getBuilderFileGraph"
	MethodGetFilesChangedOnDisk                               Method = "getFilesChangedOnDisk"
	MethodStartTracing                                        Method = "startTracing"
	MethodStopTracing                                         Method = "stopTracing"
	MethodGetFileTexts                                        Method = "getFileTexts"
	MethodGetSourceFileStates                                 Method = "getSourceFileStates"
	MethodGetMissingFilePaths                                 Method = "getMissingFilePaths"
	MethodGetDuplicatePackageFiles                            Method = "getDuplicatePackageFiles"
	MethodGetLookupLocations                                  Method = "getLookupLocations"
	MethodGetChangedLookups                                   Method = "getChangedLookups"
	MethodGetFileIncludeReasons                               Method = "getFileIncludeReasons"
	MethodGetProgramResolutionInfo                            Method = "getProgramResolutionInfo"
	MethodGetUnresolvedImports                                Method = "getUnresolvedImports"
	MethodGetClassifiableNames                                Method = "getClassifiableNames"
	MethodGetUsesUriStyleNodeCoreModules                      Method = "getUsesUriStyleNodeCoreModules"
	MethodGetModulesExportingSymbol                           Method = "getModulesExportingSymbol"
	MethodGetCompilerOptionsForFile                           Method = "getCompilerOptionsForFile"
	MethodGetImpliedNodeFormatForEmit                         Method = "getImpliedNodeFormatForEmit"
	MethodGetDefaultResolutionModeForFile                     Method = "getDefaultResolutionModeForFile"
	MethodGetEmitModuleFormatOfFile                           Method = "getEmitModuleFormatOfFile"
	MethodGetEmitSyntaxForUsageLocation                       Method = "getEmitSyntaxForUsageLocation"
	MethodGetResolvedSignatureForSignatureHelp                Method = "getResolvedSignatureForSignatureHelp"
	MethodGetExpandedParameters                               Method = "getExpandedParameters"
	MethodHasEffectiveRestParameter                           Method = "hasEffectiveRestParameter"
	MethodGetLocalTypeParametersOfClassOrInterfaceOrTypeAlias Method = "getLocalTypeParametersOfClassOrInterfaceOrTypeAlias"
	MethodGetContextualTypeForObjectLiteralElement            Method = "getContextualTypeForObjectLiteralElement"
	MethodGetGlobalExportsOfSymbol                            Method = "getGlobalExportsOfSymbol"
	MethodGetSymbolDeclarations                               Method = "getSymbolDeclarations"
	MethodGetSymbolsDeclarations                              Method = "getSymbolsDeclarations"
	MethodGetNonOptionalType                                  Method = "getNonOptionalType"
	MethodGetUnionType                                        Method = "getUnionType"
	MethodGetPromisedTypeOfPromise                            Method = "getPromisedTypeOfPromise"
	MethodGetAllPossiblePropertiesOfTypes                     Method = "getAllPossiblePropertiesOfTypes"
	MethodIsTypeInvalidDueToUnionDiscriminant                 Method = "isTypeInvalidDueToUnionDiscriminant"
	MethodTypeHasCallOrConstructSignatures                    Method = "typeHasCallOrConstructSignatures"
	MethodGetPropertiesForObjectExpression                    Method = "getPropertiesForObjectExpression"
	MethodWriteType                                           Method = "writeType"
	MethodWriteSignature                                      Method = "writeSignature"
	MethodWriteSymbol                                         Method = "writeSymbol"
	MethodGetIndexInfosAtLocation                             Method = "getIndexInfosAtLocation"
	MethodGetRecursionIdentity                                Method = "getRecursionIdentity"
	MethodGetModuleSymbolForSourceFile                        Method = "getModuleSymbolForSourceFile"
	MethodResolveExternalModuleSymbol                         Method = "resolveExternalModuleSymbol"
	MethodIsDeclarationVisible                                Method = "isDeclarationVisible"
	MethodTryGetThisTypeAt                                    Method = "tryGetThisTypeAt"
	MethodAreValidPropertyAccessesForCompletions              Method = "areValidPropertyAccessesForCompletions"
	MethodGetTypeArgumentConstraint                           Method = "getTypeArgumentConstraint"
	MethodGetExportsAndPropertiesOfModule                     Method = "getExportsAndPropertiesOfModule"
	MethodIsPropertyAccessible                                Method = "isPropertyAccessible"
	MethodGetAccessibleSymbolChain                            Method = "getAccessibleSymbolChain"
	MethodGetContextualTypeForJsxAttribute                    Method = "getContextualTypeForJsxAttribute"
	MethodAreValidPropertyAccesses                            Method = "areValidPropertyAccesses"
	MethodGetCandidateSignaturesForStringLiteralCompletions   Method = "getCandidateSignaturesForStringLiteralCompletions"
	MethodIsNullableType                                      Method = "isNullableType"
	MethodGetElementTypeOfArrayType                           Method = "getElementTypeOfArrayType"
	MethodGetTypeOfPropertyOfContextualType                   Method = "getTypeOfPropertyOfContextualType"
	MethodFillMissingTypeArguments                            Method = "fillMissingTypeArguments"
	MethodGetWidenedLiteralType                               Method = "getWidenedLiteralType"
	MethodGetUnmatchedProperties                              Method = "getUnmatchedProperties"
	MethodIsEmptyAnonymousObjectType                          Method = "isEmptyAnonymousObjectType"
	MethodIsLibType                                           Method = "isLibType"
	MethodSymbolIsValue                                       Method = "symbolIsValue"
	MethodRequiresAddingImplicitUndefined                     Method = "requiresAddingImplicitUndefined"
	MethodGetTypeOnlyAliasDeclaration                         Method = "getTypeOnlyAliasDeclaration"
	MethodResolveExternalModuleName                           Method = "resolveExternalModuleName"
	MethodIsSymbolAccessible                                  Method = "isSymbolAccessible"
	MethodGetIndexInfosOfIndexSymbol                          Method = "getIndexInfosOfIndexSymbol"
	MethodContainsArgumentsReference                          Method = "containsArgumentsReference"
	MethodGetAugmentedPropertiesOfType                        Method = "getAugmentedPropertiesOfType"
	MethodGetSuggestedSymbolForNonexistentProperty            Method = "getSuggestedSymbolForNonexistentProperty"
	MethodGetSuggestedSymbolForNonexistentClassMember         Method = "getSuggestedSymbolForNonexistentClassMember"
	MethodGetSuggestedSymbolForNonexistentJSXAttribute        Method = "getSuggestedSymbolForNonexistentJSXAttribute"
	MethodGetSuggestedSymbolForNonexistentModule              Method = "getSuggestedSymbolForNonexistentModule"
	MethodGetSuggestedSymbolForNonexistentSymbol              Method = "getSuggestedSymbolForNonexistentSymbol"
	MethodSymbolToNode                                        Method = "symbolToNode"
	MethodTypePredicateToTypePredicateNode                    Method = "typePredicateToTypePredicateNode"
	MethodGetPromiseType                                      Method = "getPromiseType"
	MethodGetPromiseLikeType                                  Method = "getPromiseLikeType"
	MethodGetAnyAsyncIterableType                             Method = "getAnyAsyncIterableType"
	MethodGetExactOptionalProperties                          Method = "getExactOptionalProperties"
	MethodGetJsxNamespace                                     Method = "getJsxNamespace"
	MethodGetJsxFragmentFactory                               Method = "getJsxFragmentFactory"
	MethodGetParameterIdentifierInfoAtPosition                Method = "getParameterIdentifierInfoAtPosition"
	MethodCreateArrayType                                     Method = "createArrayType"
	MethodCreatePromiseType                                   Method = "createPromiseType"
	MethodCreateTransientSymbolWithType                       Method = "createTransientSymbolWithType"
	MethodCreateSignatureFromParts                            Method = "createSignatureFromParts"
	MethodCreateAnonymousTypeFromParts                        Method = "createAnonymousTypeFromParts"
	MethodGetMemberOverrideModifierStatus                     Method = "getMemberOverrideModifierStatus"
	MethodGetSymbolOfExpando                                  Method = "getSymbolOfExpando"
	MethodCollectVisitedTypeParameters                        Method = "collectVisitedTypeParameters"
	MethodResolveCompletionItem                               Method = "resolveCompletionItem"
	MethodGetImportFixes                                      Method = "getImportFixes"
	MethodQuickinfo                                           Method = "quickinfo"
	MethodReferences                                          Method = "references"
	MethodDefinitionAndBoundSpan                              Method = "definitionAndBoundSpan"
	MethodSignatureHelp                                       Method = "signatureHelp"
	MethodGetRenameInfo                                       Method = "getRenameInfo"
	MethodGetEditsForRename                                   Method = "getEditsForRename"
	MethodGetDiagnosticsBatch                                 Method = "getDiagnosticsBatch"
	MethodGetFileProgramDiagnostics                           Method = "getFileProgramDiagnostics"
	MethodEmitBuildInfo                                       Method = "emitBuildInfo"
	MethodGetTextVersion                                      Method = "getTextVersion"
	MethodGetErrorType                                        Method = "getErrorType"
	MethodGetOptionalType                                     Method = "getOptionalType"
	MethodEmitToHost                                          Method = "emitToHost"
	MethodGetAmbientModuleIndex                               Method = "getAmbientModuleIndex"
	MethodGetModeForUsageLocationAtPosition                   Method = "getModeForUsageLocationAtPosition"
	MethodGetSymbolsInScopeDedup                              Method = "getSymbolsInScopeDedup"
)

func init() {
	for method, unmarshal := range map[Method]func([]byte) (any, error){
		MethodGetBuilderFileGraph:                                 unmarshallerFor[GetBuilderFileGraphParams],
		MethodGetFilesChangedOnDisk:                               unmarshallerFor[GetFilesChangedOnDiskParams],
		MethodStartTracing:                                        unmarshallerFor[StartTracingParams],
		MethodStopTracing:                                         noParams,
		MethodGetFileTexts:                                        unmarshallerFor[GetFileTextsParams],
		MethodGetSourceFileStates:                                 unmarshallerFor[GetSourceFileStatesParams],
		MethodGetMissingFilePaths:                                 unmarshallerFor[GetProgramInfoParams],
		MethodGetDuplicatePackageFiles:                            unmarshallerFor[GetProgramInfoParams],
		MethodGetLookupLocations:                                  unmarshallerFor[GetLookupLocationsParams],
		MethodGetChangedLookups:                                   unmarshallerFor[GetChangedLookupsParams],
		MethodGetFileIncludeReasons:                               unmarshallerFor[GetProgramInfoParams],
		MethodGetProgramResolutionInfo:                            unmarshallerFor[GetProgramInfoParams],
		MethodGetUnresolvedImports:                                unmarshallerFor[GetProgramInfoParams],
		MethodGetClassifiableNames:                                unmarshallerFor[GetProgramInfoParams],
		MethodGetUsesUriStyleNodeCoreModules:                      unmarshallerFor[GetProgramInfoParams],
		MethodGetModulesExportingSymbol:                           unmarshallerFor[GetMemberInModuleExportsParams],
		MethodGetCompilerOptionsForFile:                           unmarshallerFor[FileQueryParams],
		MethodGetImpliedNodeFormatForEmit:                         unmarshallerFor[FileQueryParams],
		MethodGetDefaultResolutionModeForFile:                     unmarshallerFor[FileQueryParams],
		MethodGetEmitModuleFormatOfFile:                           unmarshallerFor[FileQueryParams],
		MethodGetEmitSyntaxForUsageLocation:                       unmarshallerFor[GetModeForUsageLocationAtPositionParams],
		MethodGetResolvedSignatureForSignatureHelp:                unmarshallerFor[GetResolvedSignatureForSignatureHelpParams],
		MethodGetExpandedParameters:                               unmarshallerFor[GetExpandedParametersParams],
		MethodHasEffectiveRestParameter:                           unmarshallerFor[HasEffectiveRestParameterParams],
		MethodGetLocalTypeParametersOfClassOrInterfaceOrTypeAlias: unmarshallerFor[CheckerSymbolParams],
		MethodGetContextualTypeForObjectLiteralElement:            unmarshallerFor[GetContextualTypeForObjectLiteralElementParams],
		MethodGetGlobalExportsOfSymbol:                            unmarshallerFor[GetSymbolPropertyParams],
		MethodGetSymbolDeclarations:                               unmarshallerFor[GetSymbolPropertyParams],
		MethodGetSymbolsDeclarations:                              unmarshallerFor[GetSymbolsDeclarationsParams],
		MethodGetNonOptionalType:                                  unmarshallerFor[GetNonOptionalTypeParams],
		MethodGetUnionType:                                        unmarshallerFor[GetUnionTypeParams],
		MethodGetPromisedTypeOfPromise:                            unmarshallerFor[CheckerTypeParams],
		MethodGetAllPossiblePropertiesOfTypes:                     unmarshallerFor[CheckerTypesParams],
		MethodIsTypeInvalidDueToUnionDiscriminant:                 unmarshallerFor[IsTypeInvalidDueToUnionDiscriminantParams],
		MethodTypeHasCallOrConstructSignatures:                    unmarshallerFor[CheckerTypeParams],
		MethodGetPropertiesForObjectExpression:                    unmarshallerFor[GetPropertiesForObjectExpressionParams],
		MethodWriteType:                                           unmarshallerFor[WriteTypeParams],
		MethodWriteSignature:                                      unmarshallerFor[WriteSignatureParams],
		MethodWriteSymbol:                                         unmarshallerFor[WriteSymbolParams],
		MethodGetIndexInfosAtLocation:                             unmarshallerFor[CheckerNodeParams],
		MethodGetRecursionIdentity:                                unmarshallerFor[CheckerTypeParams],
		MethodGetModuleSymbolForSourceFile:                        unmarshallerFor[GetSourceFileParams],
		MethodResolveExternalModuleSymbol:                         unmarshallerFor[CheckerSymbolParams],
		MethodIsDeclarationVisible:                                unmarshallerFor[CheckerNodeParams],
		MethodTryGetThisTypeAt:                                    unmarshallerFor[TryGetThisTypeAtParams],
		MethodAreValidPropertyAccessesForCompletions:              unmarshallerFor[AreValidPropertyAccessesForCompletionsParams],
		MethodGetTypeArgumentConstraint:                           unmarshallerFor[CheckerNodeParams],
		MethodGetExportsAndPropertiesOfModule:                     unmarshallerFor[CheckerSymbolParams],
		MethodIsPropertyAccessible:                                unmarshallerFor[IsPropertyAccessibleParams],
		MethodGetAccessibleSymbolChain:                            unmarshallerFor[GetAccessibleSymbolChainParams],
		MethodGetContextualTypeForJsxAttribute:                    unmarshallerFor[CheckerNodeParams],
		MethodAreValidPropertyAccesses:                            unmarshallerFor[AreValidPropertyAccessesParams],
		MethodGetCandidateSignaturesForStringLiteralCompletions:   unmarshallerFor[GetCandidateSignaturesForStringLiteralCompletionsParams],
		MethodIsNullableType:                                      unmarshallerFor[CheckerTypeParams],
		MethodGetElementTypeOfArrayType:                           unmarshallerFor[CheckerTypeParams],
		MethodGetTypeOfPropertyOfContextualType:                   unmarshallerFor[GetPropertyOfTypeParams],
		MethodFillMissingTypeArguments:                            unmarshallerFor[FillMissingTypeArgumentsParams],
		MethodGetWidenedLiteralType:                               unmarshallerFor[CheckerTypeParams],
		MethodGetUnmatchedProperties:                              unmarshallerFor[GetUnmatchedPropertiesParams],
		MethodIsEmptyAnonymousObjectType:                          unmarshallerFor[CheckerTypeParams],
		MethodIsLibType:                                           unmarshallerFor[CheckerTypeParams],
		MethodSymbolIsValue:                                       unmarshallerFor[CheckerSymbolParams],
		MethodRequiresAddingImplicitUndefined:                     unmarshallerFor[CheckerNodeParams],
		MethodGetTypeOnlyAliasDeclaration:                         unmarshallerFor[CheckerSymbolParams],
		MethodResolveExternalModuleName:                           unmarshallerFor[CheckerNodeParams],
		MethodIsSymbolAccessible:                                  unmarshallerFor[IsSymbolAccessibleParams],
		MethodGetIndexInfosOfIndexSymbol:                          unmarshallerFor[GetIndexInfosOfIndexSymbolParams],
		MethodContainsArgumentsReference:                          unmarshallerFor[CheckerNodeParams],
		MethodGetAugmentedPropertiesOfType:                        unmarshallerFor[CheckerTypeParams],
		MethodGetSuggestedSymbolForNonexistentProperty:            unmarshallerFor[GetSuggestedSymbolForNonexistentPropertyParams],
		MethodGetSuggestedSymbolForNonexistentClassMember:         unmarshallerFor[GetSuggestedSymbolForNonexistentClassMemberParams],
		MethodGetSuggestedSymbolForNonexistentJSXAttribute:        unmarshallerFor[GetSuggestedSymbolForNonexistentJSXAttributeParams],
		MethodGetSuggestedSymbolForNonexistentModule:              unmarshallerFor[GetSuggestedSymbolForNonexistentModuleParams],
		MethodGetSuggestedSymbolForNonexistentSymbol:              unmarshallerFor[GetSuggestedSymbolForNonexistentSymbolParams],
		MethodSymbolToNode:                                        unmarshallerFor[SymbolToNodeBuilderParams],
		MethodTypePredicateToTypePredicateNode:                    unmarshallerFor[TypePredicateToTypePredicateNodeParams],
		MethodGetPromiseType:                                      unmarshallerFor[GetIntrinsicTypeParams],
		MethodGetPromiseLikeType:                                  unmarshallerFor[GetIntrinsicTypeParams],
		MethodGetAnyAsyncIterableType:                             unmarshallerFor[GetIntrinsicTypeParams],
		MethodGetExactOptionalProperties:                          unmarshallerFor[CheckerTypeParams],
		MethodGetJsxNamespace:                                     unmarshallerFor[CheckerNodeOptionalParams],
		MethodGetJsxFragmentFactory:                               unmarshallerFor[CheckerNodeParams],
		MethodGetParameterIdentifierInfoAtPosition:                unmarshallerFor[GetParameterIdentifierInfoAtPositionParams],
		MethodCreateArrayType:                                     unmarshallerFor[CheckerTypeParams],
		MethodCreatePromiseType:                                   unmarshallerFor[CheckerTypeParams],
		MethodCreateTransientSymbolWithType:                       unmarshallerFor[CreateTransientSymbolWithTypeParams],
		MethodCreateSignatureFromParts:                            unmarshallerFor[CreateSignatureFromPartsParams],
		MethodCreateAnonymousTypeFromParts:                        unmarshallerFor[CreateAnonymousTypeFromPartsParams],
		MethodGetMemberOverrideModifierStatus:                     unmarshallerFor[GetMemberOverrideModifierStatusParams],
		MethodGetSymbolOfExpando:                                  unmarshallerFor[GetSymbolOfExpandoParams],
		MethodCollectVisitedTypeParameters:                        unmarshallerFor[CheckerTypeParams],
		MethodResolveCompletionItem:                               unmarshallerFor[ResolveCompletionItemParams],
		MethodGetImportFixes:                                      unmarshallerFor[GetImportFixesParams],
		MethodQuickinfo:                                           unmarshallerFor[QuickinfoParams],
		MethodReferences:                                          unmarshallerFor[ReferencesParams],
		MethodDefinitionAndBoundSpan:                              unmarshallerFor[DefinitionAndBoundSpanParams],
		MethodSignatureHelp:                                       unmarshallerFor[SignatureHelpParams],
		MethodGetRenameInfo:                                       unmarshallerFor[RenameInfoParams],
		MethodGetEditsForRename:                                   unmarshallerFor[EditsForRenameParams],
		MethodGetDiagnosticsBatch:                                 unmarshallerFor[GetProjectDiagnosticsParams],
		MethodGetFileProgramDiagnostics:                           unmarshallerFor[GetProjectDiagnosticsParams],
		MethodEmitBuildInfo:                                       unmarshallerFor[EmitBuildInfoParams],
		MethodGetTextVersion:                                      unmarshallerFor[GetTextVersionParams],
		MethodGetErrorType:                                        unmarshallerFor[GetIntrinsicTypeParams],
		MethodGetOptionalType:                                     unmarshallerFor[GetIntrinsicTypeParams],
		MethodEmitToHost:                                          unmarshallerFor[EmitToHostParams],
		MethodGetAmbientModuleIndex:                               unmarshallerFor[GetAmbientModulesParams],
		MethodGetModeForUsageLocationAtPosition:                   unmarshallerFor[GetModeForUsageLocationAtPositionParams],
		MethodGetSymbolsInScopeDedup:                              unmarshallerFor[GetSymbolsInScopeParams],
	} {
		if _, ok := unmarshalers[method]; ok {
			panic("bridge method shadows an upstream method: " + string(method))
		}
		unmarshalers[method] = unmarshal
	}
}

// FileQueryParams name one file of a project's program, or none for the
// program itself (stock's per-file program queries take an optional file).
type FileQueryParams struct {
	Snapshot SnapshotID          `json:"snapshot"`
	Project  project.Handle      `json:"project"`
	File     *DocumentIdentifier `json:"file,omitempty"`
}

// ProgramConfigFile is a config file as its client read it.
type ProgramConfigFile struct {
	FileName DocumentIdentifier `json:"fileName"`
	Text     string             `json:"text"`
}
