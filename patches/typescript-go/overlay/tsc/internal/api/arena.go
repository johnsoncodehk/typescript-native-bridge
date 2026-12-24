package api

// V8-arena binary transport for the hot query path (part 3). One
// session-scoped, V8-allocated buffer: requests are fixed-shape records at
// offset 0, responses are header + records + packed strings at
// arenaRespOffset. Zero serialization per call on this path; strings are
// interned once per session and cross as uint32 ids. Only the measured hot
// scalar/record query classes ride it — document payloads (updateSnapshot,
// diagnostics, names, builder graph, blobs) stay on the JSON path.
//
// Arena memory is V8-owned (napi_create_buffer): Go writes into it while the
// JS thread blocks in the synchronous NAPI call; no Go pointers escape.
// Sandbox-legal by construction (Electron utility processes included).

import (
	"encoding/binary"
	"fmt"
	"math"
	"strconv"
	"strings"
	"unsafe"

	"github.com/microsoft/TypeScript/tsc/internal/checker"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/project"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
)

const (
	// The JS side allocates the buffer, and a larger one for an answer that does
	// not fit (arenaKindTooSmall).
	arenaRespOffset    = 1 << 20 // responses begin 1 MiB in
	arenaRespHeaderLen = 16      // kind u8 + pad + payloadLen u32 + newStrOff u32 + newStrLen u32
)

const (
	arenaKindNull   = 0
	arenaKindRecord = 1
	arenaKindError  = 4
	// The answer waits for a buffer of at least the u32 bytes at +16 (SetArena).
	arenaKindTooSmall = 5
)

// strref id for "absent" (a nil slice/map field or missing string).
const arenaAbsent = 0

type arena struct {
	buf     []byte
	strTab  map[string]uint32
	strs    []string
	newStrs []string // strings interned by the current call, announced to JS
	// write cursors for the current call: records and packed arrays grow up
	// from arenaRespOffset, strings grow down from the arena end. A write that
	// would cross the other region fails the encode instead of corrupting
	// memory; the cursors go on, so that they say how much room it takes.
	recOff  int // record region cursor (after header)
	packOff int // packed-array region cursor (starts after all fixed records)
	strOff  int // string-pack cursor (grows downward from arena end)
	failed  bool
	waiting any // the answer of the last call when it did not fit
}

// SetArena installs the session's arena from a V8-allocated buffer pointer. An
// answer that waits for a larger one is written into it.
func (s *Session) SetArena(ptr unsafe.Pointer, length int) {
	if length < arenaRespOffset+arenaRespHeaderLen+4096 {
		panic("arena too small")
	}
	buf := unsafe.Slice((*byte)(ptr), length)
	if a := s.arena; a != nil && a.waiting != nil {
		a.buf = buf
		a.answer(a.waiting)
		return
	}
	s.arena = &arena{
		buf:    buf,
		strTab: make(map[string]uint32, 4096),
	}
	s.arena.strs = append(s.arena.strs, "") // id 0 = absent
}

func (a *arena) begin() {
	a.recOff = arenaRespOffset + arenaRespHeaderLen
	a.packOff = arenaRespOffset + arenaRespHeaderLen
	a.strOff = len(a.buf)
	a.newStrs = a.newStrs[:0]
	a.failed = false
	a.waiting = nil
}

// answer writes the result of a call. One that does not fit waits for a larger
// buffer, and the client is told how large (arenaKindTooSmall).
func (a *arena) answer(res any) {
	a.begin()
	a.encodeResult(res)
	if !a.failed {
		return
	}
	size := max(a.recOff, a.packOff) + 4 + len(a.buf) - a.strOff
	for _, s := range a.newStrs {
		size += 4 + len(s)
	}
	a.rewindStrings()
	a.begin()
	a.waiting = res
	a.u32(a.rec(4), uint32(size))
	a.finish(arenaKindTooSmall)
}

// rec/pack reserve n bytes in their region. Writers no-op once failed, so an
// oversize encode stops writing where the regions would meet.
func (a *arena) rec(n int) int {
	off := a.recOff
	a.recOff += n
	if a.recOff > a.strOff {
		a.failed = true
	}
	return off
}

func (a *arena) pack(n int) int {
	off := a.packOff
	a.packOff += n
	if a.packOff > a.strOff {
		a.failed = true
	}
	return off
}

func (a *arena) u32(off int, v uint32) {
	if a.failed || off+4 > a.strOff {
		a.failed = true
		return
	}
	binary.LittleEndian.PutUint32(a.buf[off:], v)
}
func (a *arena) u64(off int, v uint64) {
	if a.failed || off+8 > a.strOff {
		a.failed = true
		return
	}
	binary.LittleEndian.PutUint64(a.buf[off:], v)
}
func (a *arena) i32(off int, v int32) { a.u32(off, uint32(v)) }
func (a *arena) f64(off int, v float64) {
	a.u64(off, math.Float64bits(v))
}
func (a *arena) b(off int, v byte) {
	if a.failed || off+1 > a.strOff {
		a.failed = true
		return
	}
	a.buf[off] = v
}

// intern dedups a string into the session table; id 1-based (0 = absent).
func (a *arena) intern(s string) uint32 {
	if s == "" {
		return arenaAbsent
	}
	if id, ok := a.strTab[s]; ok {
		return id
	}
	id := uint32(len(a.strs))
	a.strTab[s] = id
	a.strs = append(a.strs, s)
	a.newStrs = append(a.newStrs, s)
	return id
}

// writeStr packs bytes into the string region (grows down from the arena end)
// and returns (off,len) for strrefs.
func (a *arena) writeStr(s string) (uint32, uint32) {
	a.strOff -= len(s)
	if a.strOff < a.recOff || a.strOff < a.packOff {
		a.failed = true
		return 0, 0
	}
	copy(a.buf[a.strOff:], s)
	return uint32(a.strOff), uint32(len(s))
}

// strref for interned strings: 32-bit id (or arenaAbsent). Raw strings use the
// (off,len) form and are also interned so repeats cross as ids.
func (a *arena) str(s string) uint32 { return a.intern(s) }

// ── Request decoding ─────────────────────────────────────────────────────

type arenaReq struct{ a *arena }

func (r arenaReq) u64(off int) uint64 { return binary.LittleEndian.Uint64(r.a.buf[off:]) }
func (r arenaReq) u32(off int) uint32 { return binary.LittleEndian.Uint32(r.a.buf[off:]) }
func (r arenaReq) i32(off int) int32  { return int32(r.u32(off)) }
func (r arenaReq) u8(off int) uint32  { return uint32(r.a.buf[off]) }
func (r arenaReq) str(off int) string {
	o, n := r.u32(off), r.u32(off+4)
	if n == 0 {
		return ""
	}
	return string(r.a.buf[o : o+n : o+n])
}

// nodeHandle decodes a request node record (index u32 @0, kind u32 @4,
// source file node id u64 @8) into upstream's request handle
// "index.#sourceFileID"; an all-zero record (file id 0) is absent and
// decodes to "".
func (r arenaReq) nodeHandle(off int) NodeHandle {
	fileID := r.u64(off + 8)
	if fileID == 0 {
		return ""
	}
	return NodeHandle(fmt.Sprintf("%d.#%d", r.u32(off), fileID))
}

// symbolReferenceRecordSize is the request symbol reference record: id u64
// @0, owner kind u32 @8, pad, snapshot u64 @16, project handle u64 @24,
// owner file descriptor (off u32, len u32) @32 (packSourceFileDescriptor;
// empty for a snapshot-owned symbol). It carries the whole SymbolReference
// the client holds, so the arena resolves a symbol exactly as the JSON
// transport does — a file-owned reference has no snapshot to fall back on.
const symbolReferenceRecordSize = 40

func (r arenaReq) symbolReference(off int) (SymbolReference, error) {
	ref := SymbolReference{
		SymbolOwner: SymbolOwner{
			Kind:     SymbolOwnerKind(r.u32(off + 8)),
			Snapshot: SnapshotID(r.u64(off + 16)),
			Project:  project.Handle(r.u64(off + 24)),
		},
		Id: SymbolID(r.u64(off)),
	}
	if packed := r.str(off + 32); packed != "" {
		file, err := unpackSourceFileDescriptor(packed)
		if err != nil {
			return SymbolReference{}, err
		}
		ref.File = file
	}
	return ref, nil
}

// symbolReferences decodes a (ptr,count) array of symbolReferenceRecordSize
// records at off.
func (r arenaReq) symbolReferences(off int) ([]SymbolReference, error) {
	count := r.u32(off + 4)
	if count == 0 {
		return nil, nil
	}
	p := int(r.u32(off))
	refs := make([]SymbolReference, count)
	for i := range refs {
		ref, err := r.symbolReference(p + symbolReferenceRecordSize*i)
		if err != nil {
			return nil, err
		}
		refs[i] = ref
	}
	return refs, nil
}

// ── Response framing ─────────────────────────────────────────────────────

// finish writes the response header and the newStrings block. payloadLen
// covers [arenaRespOffset+16, newStringsStart).
func (a *arena) finish(kind byte) {
	// newStrings block: [count u32][(len u32)(bytes)…]
	nsOff := max(a.recOff, a.packOff)
	a.u32(nsOff, uint32(len(a.newStrs)))
	p := nsOff + 4
	for _, s := range a.newStrs {
		if p+4+len(s) > a.strOff {
			a.failed = true
			return
		}
		a.u32(p, uint32(len(s)))
		copy(a.buf[p+4:], s)
		p += 4 + len(s)
	}
	if a.failed {
		return
	}
	nsLen := p - nsOff
	a.b(arenaRespOffset, kind)
	a.u32(arenaRespOffset+4, uint32(nsOff-(arenaRespOffset+arenaRespHeaderLen)))
	a.u32(arenaRespOffset+8, uint32(nsOff))
	a.u32(arenaRespOffset+12, uint32(nsLen))
}

func (a *arena) finishError(msg string) {
	a.rewindStrings()
	a.begin()
	o, n := a.writeStr(msg)
	off := a.rec(8)
	a.u32(off, o)
	a.u32(off+4, n)
	a.finish(arenaKindError)
}

// rewindStrings drops strings interned by the current call that were never
// announced to JS (abandoned encode), keeping id assignment in lockstep with
// the JS-side table. Ids are sequential, so truncation is exact.
func (a *arena) rewindStrings() {
	for _, s := range a.newStrs {
		delete(a.strTab, s)
	}
	a.strs = a.strs[:len(a.strs)-len(a.newStrs)]
	a.newStrs = a.newStrs[:0]
}

// ── Record encoders ──────────────────────────────────────────────────────

// Array fields are (dataOff u32, count u32) with the elements allocated from
// the pack region — after ALL fixed records, so the JS side reads records at
// a fixed stride.

func (a *arena) typeIDs(off int, vals []TypeID) {
	a.u32(off, 0)
	a.u32(off+4, uint32(len(vals)))
	if len(vals) == 0 {
		return
	}
	p := a.pack(4 * len(vals))
	a.u32(off, uint32(p))
	for i, v := range vals {
		a.u32(p+4*i, uint32(v))
	}
}

func (a *arena) strArray(off int, vals []string) {
	a.u32(off, 0)
	a.u32(off+4, uint32(len(vals)))
	if len(vals) == 0 {
		return
	}
	p := a.pack(4 * len(vals))
	a.u32(off, uint32(p))
	for i, v := range vals {
		a.u32(p+4*i, a.str(v))
	}
}

func (a *arena) u8Array(off int, vals []checker.ElementFlags) {
	a.u32(off, 0)
	a.u32(off+4, uint32(len(vals)))
	if len(vals) == 0 {
		return
	}
	p := a.pack(len(vals))
	a.u32(off, uint32(p))
	for i, v := range vals {
		a.b(p+i, byte(v))
	}
}

func (a *arena) nodeHandleRec(off int, h NodeHandle) {
	if h == "" { // absent → the zero record (source file id 0)
		a.u32(off, 0)
		a.u32(off+4, 0)
		a.u32(off+8, 0)
		a.u32(off+12, 0)
		return
	}
	idx, kind, fileID, path := parseNodeHandleParts(h)
	if fileID > math.MaxUint32 {
		panic(fmt.Sprintf("arena node record: source file node id %d exceeds u32", fileID))
	}
	a.u32(off, uint32(idx))
	a.u32(off+4, uint32(kind))
	a.u32(off+8, a.str(path))
	a.u32(off+12, uint32(fileID))
}

// count 16-byte handle records; "" elements become zero records so sparse
// arrays keep their holes positional (they decode back to "").
func (a *arena) nodeHandleArray(off int, vals []NodeHandle) {
	a.u32(off, 0)
	a.u32(off+4, uint32(len(vals)))
	if len(vals) == 0 {
		return
	}
	p := a.pack(16 * len(vals))
	a.u32(off, uint32(p))
	for i, h := range vals {
		a.nodeHandleRec(p+16*i, h)
	}
}

// parseNodeHandleParts splits a response handle "index.kind.#fileID.path"
// without the error path (the encoder wrote it, so it is well-formed).
func parseNodeHandleParts(h NodeHandle) (idx uint64, kind uint64, fileID uint64, path string) {
	s := string(h)
	idxText, s, _ := strings.Cut(s, ".")
	kindText, s, _ := strings.Cut(s, ".")
	fileText, path, _ := strings.Cut(strings.TrimPrefix(s, "#"), ".")
	idx, _ = strconv.ParseUint(idxText, 10, 64)
	kind, _ = strconv.ParseUint(kindText, 10, 64)
	fileID, _ = strconv.ParseUint(fileText, 10, 64)
	return idx, kind, fileID, path
}

// encodeTypeResponse writes a TypeResponse record (typeRecordSize bytes fixed).
// The record stride is the single source of truth for the type-record
// layout: encodeResult's records() call and the JS arenaReaders stride
// (tsgoChecker.ts) and the arena-parity witness mirror must match.
const typeRecordSize = 200

func (a *arena) encodeTypeResponse(r *TypeResponse) {
	off := a.rec(typeRecordSize)
	a.u32(off+0, uint32(r.Id))
	a.u32(off+4, r.Flags)
	a.u32(off+8, r.ObjectFlags)
	a.u32(off+12, uint32(r.Target))
	a.u32(off+16, uint32(r.FreshType))
	a.u32(off+20, uint32(r.RegularType))
	a.u32(off+24, uint32(r.ObjectType))
	a.u32(off+28, uint32(r.IndexType))
	a.u32(off+32, uint32(r.CheckType))
	a.u32(off+36, uint32(r.ExtendsType))
	a.u32(off+40, uint32(r.BaseType))
	a.u32(off+44, uint32(r.SubstConstraint))
	a.u64(off+48, uint64(compactSymbolID(r.Symbol)))
	a.u64(off+56, uint64(compactSymbolID(r.AliasSymbol)))
	var f2 byte
	if r.IsThisType {
		f2 |= 1
	}
	if r.IsTupleType {
		f2 |= 16
	}
	if r.FixedLength != nil {
		f2 |= 2
		a.i32(off+64, int32(*r.FixedLength))
	}
	// readonly is tri-state (absent / false / true): JSON emits it whenever the
	// pointer is non-nil — mutable tuples included (bit2 present, bit3 value).
	if r.TupleReadonly != nil {
		f2 |= 4
		if *r.TupleReadonly {
			f2 |= 8
		}
	}
	a.b(off+68, f2)
	// value: 0 absent, 1 string, 2 number(f64), 3 bool — bigint literals
	// already crossed literalValueToJSON as decimal strings (kind 1).
	switch v := r.Value.(type) {
	case nil:
		a.b(off+69, 0)
	case string:
		a.b(off+69, 1)
		a.u32(off+72, a.str(v))
	case float64:
		a.b(off+69, 2)
		a.f64(off+80, v)
	case bool:
		a.b(off+69, 3)
		// The arena buffer is reused across calls without zeroing: write the
		// value byte unconditionally or a `false` reads back a stale 1.
		a.b(off+80, 0)
		if v {
			a.b(off+80, 1)
		}
	default:
		a.b(off+69, 0)
	}
	a.u32(off+88, a.str(r.IntrinsicName))
	a.typeIDs(off+92, r.TypeParameters)
	a.typeIDs(off+100, r.OuterTypeParameters)
	a.typeIDs(off+108, r.LocalTypeParameters)
	a.typeIDs(off+116, r.AliasTypeArguments)
	a.strArray(off+124, r.Texts)
	a.u8Array(off+132, r.ElementFlags)
	a.nodeHandleArray(off+140, r.LabeledElementDeclarations)
	a.u32(off+148, uint32(r.ThisType))
	a.u32(off+152, a.str(r.EscapedName))
	a.u32(off+156, uint32(r.Origin))
	a.u32(off+160, uint32(r.TypeParameter))
	a.u32(off+164, uint32(r.ConstraintType))
	a.u32(off+168, uint32(r.NameType))
	a.u32(off+172, uint32(r.TemplateType))
	a.u32(off+176, a.str(compactSymbolFile(r.Symbol)))
	a.u32(off+180, a.str(compactSymbolFile(r.AliasSymbol)))
	a.nodeHandleRec(off+184, r.ConditionalRootNode)
	// offset map (u32 unless noted):
	//   0 id / 4 flags / 8 objectFlags / 12 target / 16 freshType / 20 regularType
	//   24 objectType / 28 indexType / 32 checkType / 36 extendsType / 40 baseType
	//   44 substConstraint / 48 symbol u64 / 56 aliasSymbol u64 / 64 fixedLength i32
	//   68 flags2 (1 thisType, 2 fixedLength, 4|8 readonly, 16 isTupleType) / 69 valueKind / 70-71 pad / 72 valueStr u32 / 76 pad
	//   80 valueF64 f64 / 88 intrinsicName / 92 typeParameters / 100 outer
	//   108 local / 116 aliasTypeArguments / 124 texts / 132 elementFlags
	//   140 labeledElementDeclarations / 148 thisType / 152 escapedName
	//   156 origin / 160 typeParameter / 164 constraintType / 168 nameType
	//   172 templateType / 176 symbol file / 180 aliasSymbol file
	//   184 conditionalRootNode handle (16)
}

// Fixed record strides for the symbol/signature record runs. Each stride is
// mirrored in encodeResult's records() call (arena_dispatch.go) and the JS
// arenaReaders strides (tsgoChecker.ts) and the arena-parity witness stride
// (tools/triage-arena-parity.mjs) — a size change must land in all three.
const symbolRecordSize = 96
const signatureRecordSize = 64

// encodeSymbolResponse writes a SymbolResponse record (symbolRecordSize bytes fixed).
func (a *arena) encodeSymbolResponse(r *SymbolResponse) {
	a.encodeSymbolResponseAt(a.rec(symbolRecordSize), r)
}

// encodeSymbolResponseAt writes a SymbolResponse record at off (pack region).
// Fixed layout: id u64 @0, project handle u32 @8 (0 for a file-owned
// symbol), name str @12, flags @16,
// checkFlags @20, declarations (ptr,count) @24/28, valueDeclaration handle
// @32, parent u64 @48, exportSymbol u64 @56, globalExports flags u32 @64
// (bit0 = HasGlobalExports), owner file descriptor str @68
// (packSourceFileDescriptor; 0 = snapshot-owned), snapshot u64 @72 (0 for a
// file-owned symbol), owner kind u32 @80, parent file str @84, exportSymbol
// file str @88, pad @92.
func (a *arena) encodeSymbolResponseAt(off int, r *SymbolResponse) {
	a.u64(off+0, uint64(r.Reference.Id))
	a.u32(off+8, arenaProjectHandle(r.Reference.Project))
	a.u32(off+12, a.str(r.Name))
	a.u32(off+16, r.Flags)
	a.u32(off+20, r.CheckFlags)
	a.u32(off+24, 0)
	a.u32(off+28, uint32(len(r.Declarations)))
	if len(r.Declarations) > 0 {
		p := a.pack(16 * len(r.Declarations))
		a.u32(off+24, uint32(p))
		for i, d := range r.Declarations {
			a.nodeHandleRec(p+16*i, d)
		}
	}
	a.nodeHandleRec(off+32, r.ValueDeclaration)
	a.u64(off+48, uint64(compactSymbolID(r.Parent)))
	a.u64(off+56, uint64(compactSymbolID(r.ExportSymbol)))
	// The arena buffer is reused without zeroing: write the flag byte
	// unconditionally or a `false` reads back a stale 1 (same discipline as
	// the type record's flags2/value-kind bytes).
	var gxFlags uint32
	if r.HasGlobalExports {
		gxFlags = 1
	}
	a.u32(off+64, gxFlags)
	a.u32(off+68, a.str(packSourceFileDescriptor(r.Reference.File)))
	a.u64(off+72, uint64(r.Reference.Snapshot))
	a.u32(off+80, uint32(r.Reference.Kind))
	a.u32(off+84, a.str(compactSymbolFile(r.Parent)))
	a.u32(off+88, a.str(compactSymbolFile(r.ExportSymbol)))
	a.u32(off+92, 0)
}

// encodeSignatureResponse writes a SignatureResponse record (signatureRecordSize bytes fixed).
func (a *arena) encodeSignatureResponse(r *SignatureResponse) {
	off := a.rec(signatureRecordSize)
	a.u64(off+0, uint64(r.Id))
	a.u32(off+8, r.Flags)
	a.nodeHandleRec(off+12, r.Declaration)
	a.typeIDs(off+28, r.TypeParameters)
	a.u32(off+36, 0)
	a.u32(off+40, uint32(len(r.Parameters)))
	if len(r.Parameters) > 0 {
		p := a.pack(compactSymbolReferenceRecordSize * len(r.Parameters))
		a.u32(off+36, uint32(p))
		for i := range r.Parameters {
			a.u64(p+compactSymbolReferenceRecordSize*i, uint64(r.Parameters[i].Id))
			a.u32(p+compactSymbolReferenceRecordSize*i+8, a.str(r.Parameters[i].File))
		}
	}
	a.u64(off+44, uint64(compactSymbolID(r.ThisParameter)))
	a.u64(off+52, uint64(r.Target))
	a.u32(off+60, a.str(compactSymbolFile(r.ThisParameter)))
	// offset map: 0 id u64 / 8 flags / 12 declaration handle (16)
	//   28 typeParameters (ptr,count) / 36 parameters (ptr,count of
	//   compact references: id u64, file str) / 44 thisParameter id u64
	//   52 target u64 / 60 thisParameter file
}

// compactSymbolReferenceRecordSize is a packed compact reference: id u64,
// owner file node id str u32.
const compactSymbolReferenceRecordSize = 12

// ── LS navigation payloads (issue #12) ─────────────────────────────────────
// The arena buffer is reused without zeroing: every defined field is written
// unconditionally (stale bytes must never read back as data).

const (
	quickinfoRecordSize        = 48
	displayPartRecordSize      = 8
	tagRecordSize              = 12
	definitionRecordSize       = 48
	referenceEntryRecordSize   = 24
	referencedSymbolRecordSize = 56
	dabsRecordSize             = 16
)

// displayParts writes a (ptr,count) pair of {text strId, kind strId} records.
func (a *arena) displayParts(off int, parts []DisplayPartResponse) {
	a.u32(off, 0)
	a.u32(off+4, uint32(len(parts)))
	if len(parts) == 0 {
		return
	}
	p := a.pack(displayPartRecordSize * len(parts))
	a.u32(off, uint32(p))
	for i, part := range parts {
		a.u32(p+displayPartRecordSize*i, a.str(part.Text))
		a.u32(p+displayPartRecordSize*i+4, a.str(part.Kind))
	}
}

// encodeQuickinfoResponse writes a QuickinfoResponse record (48 bytes fixed).
func (a *arena) encodeQuickinfoResponse(r *QuickinfoResponse) {
	off := a.rec(quickinfoRecordSize)
	a.u32(off+0, a.str(r.Kind))
	a.u32(off+4, a.str(r.KindModifiers))
	a.u32(off+8, r.Start)
	a.u32(off+12, r.Length)
	a.u32(off+16, a.str(r.DisplayString))
	a.displayParts(off+20, r.Documentation)
	a.u32(off+28, 0)
	a.u32(off+32, uint32(len(r.Tags)))
	if len(r.Tags) > 0 {
		p := a.pack(tagRecordSize * len(r.Tags))
		a.u32(off+28, uint32(p))
		for i, t := range r.Tags {
			a.u32(p+tagRecordSize*i, a.str(t.Name))
			a.displayParts(p+tagRecordSize*i+4, t.Text)
		}
	}
	var flags byte
	if r.CanIncreaseVerbosityLevel != nil {
		flags |= 1
		if *r.CanIncreaseVerbosityLevel {
			flags |= 2
		}
	}
	if r.NoDocumentation {
		flags |= 4
	}
	a.b(off+36, flags)
	a.b(off+37, 0)
	a.b(off+38, 0)
	a.b(off+39, 0)
	a.displayParts(off+40, r.DisplayParts)
	// offset map (u32 unless noted):
	//   0 kind / 4 kindModifiers / 8 start / 12 length / 16 displayString
	//   20 documentation (ptr,count) / 28 tags (ptr,count) / 36 flags u8 (1 has
	//   canIncreaseVerbosityLevel, 2 its value, 4 noDocumentation) / 37-39 pad
	//   40 displayParts (ptr,count)
}

// encodeDefinitionInfoResponse writes a DefinitionInfoResponse record (48 bytes)
// at off (inline in a parent record or in a pack-region run).
func (a *arena) encodeDefinitionInfoResponse(off int, r *DefinitionInfoResponse) {
	a.u32(off+0, a.str(r.FileName))
	a.u32(off+4, r.Start)
	a.u32(off+8, r.Length)
	var contextStart, contextLength uint32
	if r.ContextStart != nil {
		contextStart = *r.ContextStart
	}
	if r.ContextLength != nil {
		contextLength = *r.ContextLength
	}
	a.u32(off+12, contextStart)
	a.u32(off+16, contextLength)
	a.u32(off+20, a.str(r.Kind))
	a.u32(off+24, a.str(r.Name))
	var containerKind, containerName string
	if r.ContainerKind != nil {
		containerKind = *r.ContainerKind
	}
	if r.ContainerName != nil {
		containerName = *r.ContainerName
	}
	a.u32(off+28, a.str(containerKind))
	a.u32(off+32, a.str(containerName))
	a.displayParts(off+36, r.DisplayParts)
	var f1, f2 byte
	if r.ContextStart != nil {
		f1 |= 1
	}
	if r.ContainerKind != nil {
		f1 |= 2
	}
	if r.ContainerName != nil {
		f1 |= 4
	}
	if r.Unverified != nil {
		f1 |= 8
		if *r.Unverified {
			f2 |= 1
		}
	}
	if r.IsLocal != nil {
		f1 |= 16
		if *r.IsLocal {
			f2 |= 2
		}
	}
	if r.IsAmbient != nil {
		f1 |= 32
		if *r.IsAmbient {
			f2 |= 4
		}
	}
	if r.FailedAliasResolution != nil {
		f1 |= 64
		if *r.FailedAliasResolution {
			f2 |= 8
		}
	}
	a.b(off+44, f1)
	a.b(off+45, f2)
	a.b(off+46, 0)
	a.b(off+47, 0)
	// offset map (u32 unless noted):
	//   0 file / 4 start / 8 length / 12 contextStart / 16 contextLength
	//   20 kind / 24 name / 28 containerKind / 32 containerName
	//   36 displayParts (ptr,count) / 44 presenceFlags u8 / 45 valueFlags u8 / 46-47 pad
}

// zeroDefinitionInfo zeroes an inline definition slot (nil definition in a
// referenced-symbol record) so stale buffer contents never read back as data.
func (a *arena) zeroDefinitionInfo(off int) {
	for i := 0; i < definitionRecordSize; i += 4 {
		a.u32(off+i, 0)
	}
}

// encodeReferenceEntryResponse writes a ReferenceEntryResponse record (24 bytes).
func (a *arena) encodeReferenceEntryResponse(off int, r *ReferenceEntryResponse) {
	a.u32(off+0, a.str(r.FileName))
	a.u32(off+4, r.Start)
	a.u32(off+8, r.Length)
	var contextStart, contextLength uint32
	if r.ContextStart != nil {
		contextStart = *r.ContextStart
	}
	if r.ContextLength != nil {
		contextLength = *r.ContextLength
	}
	a.u32(off+12, contextStart)
	a.u32(off+16, contextLength)
	var flags byte
	if r.ContextStart != nil {
		flags |= 1
	}
	if r.IsWriteAccess {
		flags |= 2
	}
	if r.IsDefinition != nil {
		flags |= 4
		if *r.IsDefinition {
			flags |= 8
		}
	}
	if r.IsInString != nil && *r.IsInString {
		flags |= 16
	}
	a.b(off+20, flags)
	a.b(off+21, 0)
	a.b(off+22, 0)
	a.b(off+23, 0)
	// offset map: 0 file / 4 start / 8 length / 12 contextStart / 16 contextLength
	//   20 flags u8 (bit0 hasContext, bit1 isWriteAccess, bit2 hasIsDefinition,
	//   bit3 isDefinition, bit4 isInString) / 21-23 pad
}

// encodeReferencedSymbolResponse writes a ReferencedSymbolResponse record
// (56 bytes: inline definition at +0..47, references (ptr,count) at +48).
func (a *arena) encodeReferencedSymbolResponse(r *ReferencedSymbolResponse) {
	off := a.rec(referencedSymbolRecordSize)
	if r.Definition != nil {
		a.encodeDefinitionInfoResponse(off, r.Definition)
	} else {
		a.zeroDefinitionInfo(off)
	}
	a.u32(off+48, 0)
	a.u32(off+52, uint32(len(r.References)))
	if len(r.References) > 0 {
		p := a.pack(referenceEntryRecordSize * len(r.References))
		a.u32(off+48, uint32(p))
		for i, e := range r.References {
			a.encodeReferenceEntryResponse(p+referenceEntryRecordSize*i, e)
		}
	}
}

// encodeDefinitionAndBoundSpanResponse writes a DefinitionAndBoundSpanResponse
// record (16 bytes: span start/length, definitions (ptr,count)).
func (a *arena) encodeDefinitionAndBoundSpanResponse(r *DefinitionAndBoundSpanResponse) {
	off := a.rec(dabsRecordSize)
	a.u32(off+0, r.Start)
	a.u32(off+4, r.Length)
	a.u32(off+8, 0)
	a.u32(off+12, uint32(len(r.Definitions)))
	if len(r.Definitions) > 0 {
		p := a.pack(definitionRecordSize * len(r.Definitions))
		a.u32(off+8, uint32(p))
		for i, d := range r.Definitions {
			a.encodeDefinitionInfoResponse(p+definitionRecordSize*i, d)
		}
	}
}

const jsdocTagRecordSize = 8

// ambientModuleRecordSize is the inner AmbientModuleResponse record
// (moduleName strId, pad, inline light symbol).
const ambientModuleRecordSize = 8 + lightSymbolRecordSize

// ambientModulesRecordSize is the outer 8-byte AmbientModulesResponse record
// ({modules ptr, modules count}); same three-way mirror as symbolRecordSize.
const ambientModulesRecordSize = 8

// encodeJSDocTag writes a JSDocTagInfo record ({name strId, text strId}, 8 bytes).
func (a *arena) encodeJSDocTag(t *JSDocTagInfo) {
	off := a.rec(jsdocTagRecordSize)
	a.u32(off+0, a.str(t.Name))
	a.u32(off+4, a.str(t.Text))
}

// zeroSymbolRecord zeroes one symbolRecordSize slot (a nil element in a symbols run
// reads back as JS null — getSymbolsDeclarations holes).
func (a *arena) zeroSymbolRecord(off int) {
	for i := 0; i < symbolRecordSize; i += 4 {
		a.u32(off+i, 0)
	}
}

// lightSymbolRecordSize is the fixed stride of an inline light symbol.
const lightSymbolRecordSize = 56

// encodeLightSymbol writes a LightSymbolResponse record (lightSymbolRecordSize
// bytes): id u64 @0, project handle u32 @8 (0 = file-owned), name str @12,
// flags @16, checkFlags @20, parent id u64 @24, owner file descriptor str @32
// (packSourceFileDescriptor; 0 = snapshot-owned), parent's owner file node id
// str @36 (0 = snapshot-owned or none), snapshot u64 @40 (0 = file-owned),
// owner kind u32 @48, pad @52.
func (a *arena) encodeLightSymbol(off int, s *LightSymbolResponse) {
	if s == nil {
		for i := 0; i < lightSymbolRecordSize; i += 4 {
			a.u32(off+i, 0)
		}
		return
	}
	a.u64(off+0, uint64(s.Reference.Id))
	a.u32(off+8, arenaProjectHandle(s.Reference.Project))
	a.u32(off+12, a.str(s.Name))
	a.u32(off+16, s.Flags)
	a.u32(off+20, s.CheckFlags)
	a.u64(off+24, uint64(compactSymbolID(s.Parent)))
	a.u32(off+32, a.str(packSourceFileDescriptor(s.Reference.File)))
	a.u32(off+36, a.str(compactSymbolFile(s.Parent)))
	a.u64(off+40, uint64(s.Reference.Snapshot))
	a.u32(off+48, uint32(s.Reference.Kind))
	a.u32(off+52, 0)
}

// packSourceFileDescriptor joins a file owner's descriptor into one string
// (nodeId, fileName, path, contentHash, parseOptionsKey, scriptKind, NUL
// separated) so a binary record carries it in one interned string slot: every
// symbol of one file shares the entry. "" for a snapshot-owned symbol.
func packSourceFileDescriptor(d *SourceFileDescriptor) string {
	if d == nil {
		return ""
	}
	return d.NodeID + "\x00" + string(d.FileName) + "\x00" + string(d.Path) + "\x00" + d.ContentHash + "\x00" + d.ParseOptionsKey + "\x00" + strconv.Itoa(int(d.ScriptKind))
}

// unpackSourceFileDescriptor is the inverse of packSourceFileDescriptor (a
// request's symbol reference owner).
func unpackSourceFileDescriptor(packed string) (*SourceFileDescriptor, error) {
	parts := strings.Split(packed, "\x00")
	if len(parts) != 6 {
		return nil, fmt.Errorf("%w: arena: malformed source file descriptor (%d fields)", ErrClientError, len(parts))
	}
	scriptKind, err := strconv.Atoi(parts[5])
	if err != nil {
		return nil, fmt.Errorf("%w: arena: malformed source file descriptor script kind %q", ErrClientError, parts[5])
	}
	return &SourceFileDescriptor{
		NodeID:          parts[0],
		FileName:        tspath.RootedFilePath(parts[1]),
		Path:            tspath.PathKey(parts[2]),
		ContentHash:     parts[3],
		ParseOptionsKey: parts[4],
		ScriptKind:      core.ScriptKind(scriptKind),
	}, nil
}

func compactSymbolFile(ref *CompactSymbolReference) string {
	if ref == nil {
		return ""
	}
	return ref.File
}

// encodeAmbientModule writes an AmbientModuleResponse record
// (ambientModuleRecordSize bytes: moduleName strId, pad, inline light symbol).
func (a *arena) encodeAmbientModule(off int, m *AmbientModuleResponse) {
	a.u32(off+0, a.str(m.ModuleName))
	a.u32(off+4, 0)
	a.encodeLightSymbol(off+8, m.ModuleSymbol)
}

// encodeAmbientModulesResponse writes an AmbientModulesResponse as a single
// ambientModulesRecordSize record {modules ptr, modules count} with
// ambientModuleRecordSize module records packed.
func (a *arena) encodeAmbientModulesResponse(r *AmbientModulesResponse) {
	off := a.rec(ambientModulesRecordSize)
	a.u32(off+0, 0)
	a.u32(off+4, uint32(len(r.Modules)))
	if len(r.Modules) > 0 {
		p := a.pack(ambientModuleRecordSize * len(r.Modules))
		a.u32(off+0, uint32(p))
		for i, m := range r.Modules {
			a.encodeAmbientModule(p+ambientModuleRecordSize*i, m)
		}
	}
}

// expandedParamsRecordSize is the outer 8-byte {ptr,count} record of the
// getExpandedParameters result; same three-way mirror as symbolRecordSize.
const expandedParamsRecordSize = 8

// encodeExpandedParameters writes a [][]*SymbolResponse as an outer (ptr,count)
// array of inner (ptr,count) runs of symbol records (the getExpandedParameters
// result).
func (a *arena) encodeExpandedParameters(v [][]*SymbolResponse) {
	off := a.rec(expandedParamsRecordSize)
	a.u32(off+0, 0)
	a.u32(off+4, uint32(len(v)))
	if len(v) == 0 {
		a.finish(arenaKindRecord)
		return
	}
	// Like records(): the pack region starts after all fixed records.
	a.packOff = a.recOff
	p := a.pack(8 * len(v))
	a.u32(off+0, uint32(p))
	for i, inner := range v {
		a.u32(p+8*i, 0)
		a.u32(p+8*i+4, uint32(len(inner)))
		if len(inner) > 0 {
			q := a.pack(symbolRecordSize * len(inner))
			a.u32(p+8*i, uint32(q))
			for j, symbol := range inner {
				a.encodeSymbolResponseAt(q+symbolRecordSize*j, symbol)
			}
		}
	}
	a.finish(arenaKindRecord)
}

// ── Completions (issue #12) ───────────────────────────────────────────────

const (
	completionInfoRecordSize  = 32
	completionEntryRecordSize = 96
	autoImportFixRecordSize   = 32
)

// encodeCompletionEntry writes a CompletionEntryResponse record (96 bytes fixed).
func (a *arena) encodeCompletionEntry(off int, r *CompletionEntryResponse) {
	a.u32(off+0, a.str(r.Name))
	a.u32(off+4, a.str(r.ElementKind))
	a.u32(off+8, a.str(r.KindModifiers))
	a.u32(off+12, a.str(strVal(r.SortText)))
	a.u32(off+16, a.str(strVal(r.InsertText)))
	a.u32(off+20, a.str(strVal(r.FilterText)))
	a.u32(off+24, a.str(r.Source))
	a.u32(off+28, a.str(strVal(r.Detail)))
	var ldDetail, ldDesc string
	if r.LabelDetails != nil {
		ldDetail = strVal(r.LabelDetails.Detail)
		ldDesc = strVal(r.LabelDetails.Description)
	}
	a.u32(off+32, a.str(ldDetail))
	a.u32(off+36, a.str(ldDesc))
	var repStart, repLen uint32
	if r.ReplacementStart != nil {
		repStart = *r.ReplacementStart
	}
	if r.ReplacementLength != nil {
		repLen = *r.ReplacementLength
	}
	a.u32(off+40, repStart)
	a.u32(off+44, repLen)
	a.strArray(off+48, r.CommitCharacters)
	a.u32(off+56, 0)
	if r.Symbol != nil {
		p := a.pack(symbolRecordSize)
		a.u32(off+56, uint32(p))
		a.encodeSymbolResponseAt(p, r.Symbol)
	}
	a.u32(off+60, r.Kind)
	var flags byte
	if r.HasAction != nil && *r.HasAction {
		flags |= 1
	}
	if r.IsRecommended != nil && *r.IsRecommended {
		flags |= 2
	}
	if r.ReplacementStart != nil {
		flags |= 4
	}
	if r.LabelDetails != nil {
		flags |= 8
	}
	if r.Symbol != nil {
		flags |= 16
	}
	var dataExportName, dataFileName, dataModuleSpecifier, dataAmbientModuleName string
	var autoImportFix *lsproto.AutoImportFix
	if r.Data != nil {
		flags |= 32
		dataExportName = r.Data.ExportName
		dataFileName = r.Data.FileName
		dataModuleSpecifier = r.Data.ModuleSpecifier
		dataAmbientModuleName = r.Data.AmbientModuleName
		if r.Data.TnbCompletionData != nil {
			autoImportFix = r.Data.TnbCompletionData.AutoImport
		}
	}
	if r.IsPackageJsonImport != nil && *r.IsPackageJsonImport {
		flags |= 64
	}
	var flags2 byte
	if r.IsSnippet {
		flags2 |= 1
	}
	a.b(off+64, flags)
	a.b(off+65, flags2)
	a.b(off+66, 0)
	a.b(off+67, 0)
	a.u32(off+68, a.str(dataModuleSpecifier))
	a.u32(off+72, a.str(dataExportName))
	a.u32(off+76, a.str(dataFileName))
	a.displayParts(off+80, r.SourceDisplay)
	a.u32(off+92, a.str(dataAmbientModuleName))
	if autoImportFix != nil {
		flags |= 128
		a.b(off+64, flags)
		fixOff := a.pack(autoImportFixRecordSize)
		a.u32(off+88, uint32(fixOff))
		a.u32(fixOff+0, uint32(autoImportFix.Kind))
		a.u32(fixOff+4, uint32(autoImportFix.ImportKind))
		a.u32(fixOff+8, uint32(autoImportFix.AddAsTypeOnly))
		a.u32(fixOff+12, uint32(autoImportFix.ImportIndex))
		a.u32(fixOff+16, a.str(autoImportFix.NamespacePrefix))
		var fixFlags uint32
		if autoImportFix.UseRequire {
			fixFlags |= 1
		}
		if autoImportFix.UsagePosition != nil {
			fixFlags |= 2
			a.u32(fixOff+20, autoImportFix.UsagePosition.Line)
			a.u32(fixOff+24, autoImportFix.UsagePosition.Character)
		}
		a.u32(fixOff+28, fixFlags)
	}
	// offset map (u32 unless noted):
	//   0 name / 4 elementKind / 8 kindModifiers / 12 sortText / 16 insertText
	//   20 filterText / 24 source / 28 detail / 32 labelDetail.detail
	//   36 labelDetail.description / 40 replacementStart / 44 replacementLength
	//   48 commitCharacters (ptr,count) / 56 symbolPtr / 60 kindU32 / 64 flags u8
	//   65 flags2 u8 (isSnippet) / 66-67 pad / 68 dataModuleSpecifier / 72 dataExportName / 76 dataFileName
	//   80 sourceDisplay (ptr,count of {text,kind} records)
	//   88 autoImportFix pointer / 92 dataAmbientModuleName. The packed fix record is:
	//   0 kind / 4 importKind / 8 addAsTypeOnly / 12 importIndex
	//   16 namespacePrefix / 20 usageLine / 24 usageChar / 28 flags
	//   (useRequire, hasUsagePosition). Its name and its module specifier are
	//   those of the entry and of the entry's data.
}

// encodeCompletionsResponse writes a CompletionInfoResponse record (32 bytes).
func (a *arena) encodeCompletionsResponse(r *CompletionInfoResponse) {
	off := a.rec(completionInfoRecordSize)
	var f1, f2 byte
	if r.IsGlobalCompletion {
		f1 |= 1
	}
	if r.IsMemberCompletion {
		f1 |= 2
	}
	if r.IsNewIdentifierLocation {
		f1 |= 4
	}
	if r.IsIncomplete {
		f1 |= 8
	}
	if r.Flags != nil {
		f2 |= 1
	}
	if r.OptionalSpanStart != nil {
		f2 |= 2
	}
	if r.DefaultCommitCharacters != nil {
		f2 |= 4
	}
	a.b(off+0, f1)
	a.b(off+1, f2)
	a.b(off+2, 0)
	a.b(off+3, 0)
	var flagsField, spanStart, spanLen uint32
	if r.Flags != nil {
		flagsField = *r.Flags
	}
	if r.OptionalSpanStart != nil {
		spanStart = *r.OptionalSpanStart
	}
	if r.OptionalSpanLength != nil {
		spanLen = *r.OptionalSpanLength
	}
	a.u32(off+4, flagsField)
	a.u32(off+8, spanStart)
	a.u32(off+12, spanLen)
	a.strArray(off+16, r.DefaultCommitCharacters)
	a.u32(off+24, 0)
	a.u32(off+28, uint32(len(r.Entries)))
	if len(r.Entries) > 0 {
		p := a.pack(completionEntryRecordSize * len(r.Entries))
		a.u32(off+24, uint32(p))
		for i, e := range r.Entries {
			a.encodeCompletionEntry(p+completionEntryRecordSize*i, e)
		}
	}
	// offset map: 0-1 flags / 2-3 pad / 4 flagsField / 8 optionalSpanStart
	//   12 optionalSpanLength / 16 defaultCommitCharacters (ptr,count) / 24 entries (ptr,count)
}

// strVal dereferences an optional string ("" when nil).
func strVal(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// ── SignatureHelp (issue #12 batch 2) ─────────────────────────────────────

const (
	signatureHelpItemRecordSize      = 52
	signatureHelpParameterRecordSize = 24
	signatureHelpTopRecordSize       = 28
)

// encodeSignatureHelpParameter writes a SignatureHelpParameterResponse record
// (24 bytes: name strId, documentation (ptr,count), displayParts (ptr,count), flags).
func (a *arena) encodeSignatureHelpParameter(off int, p *SignatureHelpParameterResponse) {
	a.u32(off+0, a.str(p.Name))
	a.displayParts(off+4, p.Documentation)
	a.displayParts(off+12, p.DisplayParts)
	var flags byte
	if p.IsOptional {
		flags |= 1
	}
	if p.IsRest {
		flags |= 2
	}
	a.b(off+20, flags)
	a.b(off+21, 0)
	a.b(off+22, 0)
	a.b(off+23, 0)
}

// encodeSignatureHelpItem writes a SignatureHelpItemResponse record (48 bytes).
func (a *arena) encodeSignatureHelpItem(off int, r *SignatureHelpItemResponse) {
	a.displayParts(off+0, r.Prefix)
	a.displayParts(off+8, r.Suffix)
	a.displayParts(off+16, r.Separator)
	a.u32(off+24, 0)
	a.u32(off+28, uint32(len(r.Parameters)))
	if len(r.Parameters) > 0 {
		p := a.pack(signatureHelpParameterRecordSize * len(r.Parameters))
		a.u32(off+24, uint32(p))
		for i, param := range r.Parameters {
			a.encodeSignatureHelpParameter(p+signatureHelpParameterRecordSize*i, param)
		}
	}
	a.displayParts(off+32, r.Documentation)
	a.u32(off+40, 0)
	a.u32(off+44, uint32(len(r.Tags)))
	if len(r.Tags) > 0 {
		p := a.pack(tagRecordSize * len(r.Tags))
		a.u32(off+40, uint32(p))
		for i, t := range r.Tags {
			a.u32(p+tagRecordSize*i, a.str(t.Name))
			a.displayParts(p+tagRecordSize*i+4, t.Text)
		}
	}
	var flags byte
	if r.IsVariadic {
		flags |= 1
	}
	a.b(off+48, flags)
	a.b(off+49, 0)
	a.b(off+50, 0)
	a.b(off+51, 0)
	// offset map: 0 prefix / 8 suffix / 16 separator (each (ptr,count))
	//   24 parameters (ptr,count) / 32 documentation (ptr,count) / 40 tags (ptr,count)
	//   48 flags u8 / 49-51 pad
}

// encodeSignatureHelpItemsResponse writes a SignatureHelpItemsResponse record (28 bytes).
func (a *arena) encodeSignatureHelpItemsResponse(r *SignatureHelpItemsResponse) {
	off := a.rec(signatureHelpTopRecordSize)
	a.u32(off+0, r.ApplicableSpan.Start)
	a.u32(off+4, r.ApplicableSpan.Length)
	a.u32(off+8, r.SelectedItemIndex)
	a.u32(off+12, r.ArgumentIndex)
	a.u32(off+16, r.ArgumentCount)
	a.u32(off+20, 0)
	a.u32(off+24, uint32(len(r.Items)))
	if len(r.Items) > 0 {
		p := a.pack(signatureHelpItemRecordSize * len(r.Items))
		a.u32(off+20, uint32(p))
		for i, item := range r.Items {
			a.encodeSignatureHelpItem(p+signatureHelpItemRecordSize*i, item)
		}
	}
}

// ── Rename (issue #12 batch 2) ────────────────────────────────────────────

const (
	renameInfoRecordSize     = 36
	renameLocationRecordSize = 32
)

// encodeRenameInfoResponse writes a RenameInfoResponse record (36 bytes).
func (a *arena) encodeRenameInfoResponse(r *RenameInfoResponse) {
	off := a.rec(renameInfoRecordSize)
	var flags byte
	if r.CanRename {
		flags |= 1
	}
	if r.KindModifiers != nil {
		flags |= 2
	}
	a.b(off+0, flags)
	a.b(off+1, 0)
	a.b(off+2, 0)
	a.b(off+3, 0)
	a.u32(off+4, a.str(r.FileToRename))
	a.u32(off+8, a.str(r.DisplayName))
	a.u32(off+12, a.str(r.FullDisplayName))
	a.u32(off+16, a.str(r.Kind))
	a.u32(off+20, a.str(strVal(r.KindModifiers)))
	var spanStart, spanLen uint32
	if r.TriggerSpan != nil {
		spanStart = r.TriggerSpan.Start
		spanLen = r.TriggerSpan.Length
	}
	a.u32(off+24, spanStart)
	a.u32(off+28, spanLen)
	a.u32(off+32, a.str(r.LocalizedErrorMessage))
	// offset map: 0 flags / 4 fileToRename / 8 displayName / 12 fullDisplayName
	//   16 kind / 20 kindModifiers / 24 triggerSpanStart / 28 triggerSpanLength / 32 localizedErrorMessage
}

// encodeRenameLocationResponse writes a RenameLocationResponse record (32 bytes).
func (a *arena) encodeRenameLocationResponse(off int, r *RenameLocationResponse) {
	a.u32(off+0, a.str(r.FileName))
	a.u32(off+4, r.Start)
	a.u32(off+8, r.Length)
	var contextStart, contextLength uint32
	if r.ContextStart != nil {
		contextStart = *r.ContextStart
	}
	if r.ContextLength != nil {
		contextLength = *r.ContextLength
	}
	a.u32(off+12, contextStart)
	a.u32(off+16, contextLength)
	a.u32(off+20, a.str(r.PrefixText))
	a.u32(off+24, a.str(r.SuffixText))
	var flags byte
	if r.ContextStart != nil {
		flags |= 1
	}
	a.b(off+28, flags)
	a.b(off+29, 0)
	a.b(off+30, 0)
	a.b(off+31, 0)
}

// compactSymbolID is the id of a compact symbol reference, 0 for none; its
// owner file node id crosses in a str slot beside it (compactSymbolFile).
func compactSymbolID(ref *CompactSymbolReference) SymbolID {
	if ref == nil {
		return 0
	}
	return ref.Id
}

// arenaProjectHandle narrows a project handle to the record's u32 slot.
// Handles count up from 1 per process; one past u32 fails loudly rather than
// aliasing another project.
func arenaProjectHandle(h project.Handle) uint32 {
	if h > math.MaxUint32 {
		panic(fmt.Sprintf("arena symbol record: project handle %d exceeds u32", h))
	}
	return uint32(h)
}
