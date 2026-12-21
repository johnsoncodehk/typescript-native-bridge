// Package main is the NAPI bridge for typescript-go.
//
// It builds as a NAPI addon (`go build -buildmode=c-shared` → bridge.node,
// see napi_shim.c) that Node.js loads directly via require(). The bridge
// reuses the exact same api.Session / project.Session machinery that the IPC
// stdio server uses — every type/symbol/source-file query goes through
// Session.HandleRequest, so there is zero handler duplication. The only thing
// we remove is the IPC transport: calls are direct in-process function calls.
//
// Two call paths, both envelope-free:
//   - BridgeCall        -> { kind, data }: null/bool results ride the kind
//     tag, JSON payloads cross as raw doc strings (JS parses the payload,
//     never a wrapper), errors are thrown by the shim as napi exceptions
//   - BridgeCallBinary  -> raw bytes (for getSourceFile etc.), copied into a
//     V8-allocated Node Buffer with one memcpy
//
// Memory model: text results reuse a per-session C buffer (the NAPI shim
// copies to V8 synchronously before the session's next call). Per-session,
// not process-global: worker_threads hosts (ESLint --concurrency) run one
// session per thread in the same process, and a shared buffer is a data
// race — one thread's realloc/free lands mid-copy of another thread's
// response (heap corruption, interleaved JSON). Binary results pin the Go
// slice for the duration of the call; the shim copies it into a
// V8-allocated buffer and releases the pin synchronously — one memcpy, the
// irreducible sandbox crossing. Zero-copy external buffers are off the
// table: V8's sandbox (always on in Electron utility processes, e.g. VS
// Code's tsserver host) rejects external buffers backed by non-sandbox
// memory, and a Go heap pointer is never sandbox memory.
// napi_create_external_buffer then fails silently (undefined for every
// binary call — issue: every RemoteSourceFile decode and NodeHandle resolve
// dies session-wide).
package main

/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

// BridgeText is returned by value from BridgeCall, BridgeBinary from
// BridgeCallBinary. Layouts match napi_shim.c's declarations. For text, kind
// is 0=JSON doc, 1=null, 2=true, 3=false, 4=error (data is the message). For
// binary, kind is 0=ok or 4=error; data is a view into the pinned Go slice
// and handle releases the pin via BridgeReleaseBinary (called synchronously
// by the shim right after its copy).
struct BridgeText { char* data; long long kind; };
struct BridgeBinary { void* data; long long len; unsigned long long handle; long long kind; };
*/
import "C"

import (
	"context"
	"os"
	"runtime"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"github.com/microsoft/TypeScript/tsc/internal/api"
	"github.com/microsoft/TypeScript/tsc/internal/bundled"
	"github.com/microsoft/TypeScript/tsc/internal/json"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/project"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs/osvfs"
	"github.com/microsoft/TypeScript/tsc/internal/vfs/wrapvfs"
)

var (
	mu       sync.Mutex
	nextID   int64
	sessions = make(map[int64]*sessionEntry, 4)

	// errInvalidSession backs the one text response that has no session to
	// own a buffer. Allocated once, never written again — safe from any
	// thread.
	errInvalidSession = C.CString(invalidSessionMsg)
	// errForeignThread backs the affinity-guard error; same static treatment.
	errForeignThread = C.CString(foreignThreadMsg)
)

const invalidSessionMsg = "invalid session handle"
const foreignThreadMsg = "session belongs to a different thread"

// arenaErrorPrefix marks arena-path errors (missing/foreign session) returned
// by BridgeSetArena/BridgeCallArena. A genuine JSON escape doc always starts
// with '{', so the prefix can never collide with a result; napi_shim.c checks
// it on the returned doc and throws the message with the prefix stripped
// (fn_call_arena), or throws it directly (fn_set_arena). Without this, a
// missing/foreign session silently returned undefined and the JS side decoded
// a stale response out of its own arena buffer.
const arenaErrorPrefix = "tnb-error:"

type sessionEntry struct {
	api *api.Session
	// owner is the OS thread that created the session. Every session call
	// must come from it — the per-session result buffer is unguarded by
	// design, so a cross-thread call is the exact race the buffer split was
	// meant to kill. Checked on entry: misuse gets a loud error instead of
	// silently torn JSON or heap corruption.
	owner uint64

	// resultBuf is the session's reusable C buffer for text responses (JSON
	// docs and error messages). Sessions are single-threaded by contract
	// (each JS thread owns its own session), so no lock guards it.
	resultBuf    *C.char
	resultBufLen C.size_t
}

// foreignThread reports whether the calling thread is not the session's owner.
func (e *sessionEntry) foreignThread() bool { return currentTid() != e.owner }

// Wire kinds shared with napi_shim.c: null/bool results ride the tag so JS
// never parses a wrapper; textDoc carries the raw result JSON; textError
// carries the message the shim throws as a napi exception.
const (
	textDoc C.longlong = iota
	textNull
	textTrue
	textFalse
	textError
)

// returnText writes b into the session's reusable result buffer, returning a
// pointer to that buffer with the given kind. The pointer remains valid until
// the session's next bridge call.
func (e *sessionEntry) returnText(b []byte, kind C.longlong) C.struct_BridgeText {
	need := C.size_t(len(b) + 1)
	if e.resultBuf == nil || e.resultBufLen < need {
		if e.resultBuf != nil {
			C.free(unsafe.Pointer(e.resultBuf))
		}
		e.resultBuf = (*C.char)(C.malloc(need))
		e.resultBufLen = need
	}
	if len(b) > 0 {
		C.memcpy(unsafe.Pointer(e.resultBuf), unsafe.Pointer(&b[0]), C.size_t(len(b)))
	}
	(*[1 << 30]byte)(unsafe.Pointer(e.resultBuf))[len(b)] = 0
	return C.struct_BridgeText{data: e.resultBuf, kind: kind}
}

// bridgeCheckerPoolOptions returns checker pool sizing for the in-process bridge.
// MaxCheckers=5 (1 diagnostics + 4 query) aligns with tsgo CLI parallelism.
func bridgeCheckerPoolOptions() project.CheckerPoolOptions {
	return project.CheckerPoolOptions{MaxCheckers: 5}
}

// pinnedParseCacheKey reports whether a parse-cache entry should be pinned for
// the process lifetime: disk-stable declaration files (node_modules and the
// shipped lib set — one predicate, api.IsDiskStableDeclarationFileName). During
// a solution build (tsc -b), consecutive projects share most of these; without
// pinning, closing project N derefs its files and any file that project N+1
// doesn't reference is evicted — then re-parsed and re-bound when project N+2
// wants it. Correctness is unaffected: the cache key includes the content hash,
// so changed files miss and re-parse under a new key. Cost is memory, bounded
// by the union of node_modules/lib declaration files seen by the session (what
// a tsslint-style process-global cache holds).
func pinnedParseCacheKey(key project.ParseCacheKey) bool {
	return api.IsDiskStableDeclarationFileName(key.FileName)
}

var watchdogOnce sync.Once

// startOrphanWatchdog kills this process if its parent dies. This is the only
// mechanism that works when the Node main thread is blocked inside a
// synchronous NAPI call: JS timers and the tinypool IPC-disconnect handler all
// need the event loop, but this goroutine runs on its own Go thread.
func startOrphanWatchdog() {
	watchdogOnce.Do(func() {
		if os.Getppid() <= 1 {
			return // already reparented at startup; don't arm
		}
		go func() {
			for {
				time.Sleep(2 * time.Second)
				if os.Getppid() == 1 {
					// Parent died. Hard-kill ourselves: skips Node's atexit
					// (ResetStdio) entirely, so the storm can never re-arm,
					// and the OS reclaims all session memory. killSelf is
					// platform-split (syscall.Kill is Unix-only).
					killSelf()
				}
			}
		}()
	})
}

// bridgeVersion is the typescript-native-bridge package version this binary
// was built from, stamped by tools/build-bridge.js (-ldflags -X). The JS
// loader refuses a bridge whose stamp differs from its own package.json: a
// stale platform package would otherwise pair one release's JS with
// another's wire format and fail far from the cause.
var bridgeVersion string

// BridgeVersion returns bridgeVersion as a malloc'd string the shim frees.
//
//export BridgeVersion
func BridgeVersion() *C.char {
	return C.CString(bridgeVersion)
}

// BridgeSetLibPath hands the JS host's bundled-lib dir to Go — the only
// channel that reaches Go from every host thread (issue #37: worker
// process.env writes never touch the environ Go reads, so an env-var
// handoff is structurally dead there). The loader calls it right after
// require("bridge.node"), before any session. Returns NULL, or a malloc'd
// error message the shim frees after throwing.
//
//export BridgeSetLibPath
func BridgeSetLibPath(dir *C.char) *C.char {
	if err := bundled.SetLibPath(C.GoString(dir)); err != nil {
		return C.CString(err.Error())
	}
	return nil
}

// BridgeNewSession creates a project session + api session rooted at cwd.
// Returns the session handle.
//
// useCaseSensitiveFileNames is the JS host's decision (stock sys.ts: does
// the typescript bundle's own __filename exist under swapped case), and the
// session's file system answers with it instead of osvfs's probe. Both
// probes ask "is the volume this code lives on case-sensitive?", but
// in-process osvfs probes os.Executable() — node or the editor's Electron
// helper, not the package — so a package on a case-sensitive volume under
// a case-insensitive system volume (macOS /Volumes/<case-sensitive APFS>)
// got two answers: the host kept /Volumes/X paths while tsgo folded them to
// /volumes/x, and tsserver filed the folded spelling as a second file
// (issue #84). Pristine tsgo probes its own binary in the package, which is
// the question stock asks; one answer, made by the host, restores that.
// Ledger(bridge-host-case-sensitivity) — README behavior table row.
//
//export BridgeNewSession
func BridgeNewSession(cwd *C.char, useCaseSensitiveFileNames C.int) C.int64_t {
	startOrphanWatchdog()

	cwdStr := C.GoString(cwd)

	caseSensitivity := tspath.CaseInsensitive
	if useCaseSensitiveFileNames != 0 {
		caseSensitivity = tspath.CaseSensitive
	}
	fs := bundled.WrapFS(wrapvfs.Wrap(osvfs.FS(), wrapvfs.Replacements{
		CaseSensitivity: func() tspath.CaseSensitivity { return caseSensitivity },
	}))

	parseCache := project.NewParseCache(project.RefCountCacheOptions{})
	parseCache.SetPin(pinnedParseCacheKey)

	ps := project.NewSession(&project.SessionInit{
		BackgroundCtx: context.Background(),
		FS:            fs,
		ParseCache:    parseCache,
		Options: &project.SessionOptions{
			CurrentDirectory:   tspath.RootedDirectoryPathFromAbsolute(cwdStr),
			DefaultLibraryPath: bundled.LibPath(),
			PositionEncoding:   lsproto.PositionEncodingKindUTF8,
			CheckerPoolOptions: bridgeCheckerPoolOptions(),
		},
	})

	// UseBinaryResponses=true makes getSourceFile/echo return api.RawBinary
	// (raw bytes) instead of a base64 JSON object, so BridgeCallBinary can
	// hand the bytes straight to JS with no base64 round-trip. Other handlers
	// are unaffected by this flag.
	as := api.NewLSPSession(ps, &api.SessionOptions{
		UseBinaryResponses: true,
	})

	mu.Lock()
	nextID++
	id := nextID
	sessions[id] = &sessionEntry{api: as, owner: currentTid()}
	mu.Unlock()

	return C.int64_t(id)
}

// BridgeCall invokes api.Session.HandleRequest(method, params) directly.
// paramsJson may be NULL (treated as "null"). On success, data is the handler's
// raw JSON result; null/bool results ride the kind tag instead so JS never
// parses a wrapper.
//
//export BridgeCall
func BridgeCall(session C.int64_t, method *C.char, paramsJson *C.char) C.struct_BridgeText {
	mu.Lock()
	entry, ok := sessions[int64(session)]
	mu.Unlock()
	if !ok {
		return C.struct_BridgeText{data: errInvalidSession, kind: textError}
	}
	if entry.foreignThread() {
		return C.struct_BridgeText{data: errForeignThread, kind: textError}
	}

	methodStr := C.GoString(method)

	var params json.Value
	if paramsJson != nil {
		params = json.Value(append([]byte(nil), C.GoString(paramsJson)...))
	} else {
		params = json.Value(append([]byte(nil), []byte("null")...))
	}

	res, err := entry.api.HandleRequest(context.Background(), methodStr, params)
	if err != nil {
		return entry.returnText([]byte(err.Error()), textError)
	}
	if res == nil {
		return C.struct_BridgeText{kind: textNull}
	}

	dataBytes, err := json.Marshal(res)
	if err != nil {
		return entry.returnText([]byte("marshal result: "+err.Error()), textError)
	}
	switch string(dataBytes) {
	case "null":
		return C.struct_BridgeText{kind: textNull}
	case "true":
		return C.struct_BridgeText{kind: textTrue}
	case "false":
		return C.struct_BridgeText{kind: textFalse}
	}
	return entry.returnText(dataBytes, textDoc)
}

// BridgeCallBinary invokes HandleRequest and returns the result as raw bytes.
// For getSourceFile (UseBinaryResponses=true), the handler returns
// api.RawBinary which is handed straight through with no base64. For non-binary
// methods, the JSON-marshaled bytes are returned (caller can JSON.parse).
//
// Returns a struct by value: { void* data; int64_t len; uint64_t handle;
// int64_t kind }. kind 0 = ok: data points INTO the Go slice (no copy); the
// slice is pinned via runtime.Pinner so Go's (non-moving) GC keeps it valid.
// The NAPI shim copies it into a V8-allocated buffer and calls
// BridgeReleaseBinary synchronously right after — the pin never escapes to a
// finalizer. len is 0 for nil/empty results (handle is 0 then; nothing to
// release). kind 4 = error: data/len hold the message in the session's
// result buffer and the shim throws it.
//
//export BridgeCallBinary
func BridgeCallBinary(session C.int64_t, method *C.char, paramsJson *C.char) C.struct_BridgeBinary {
	empty := C.struct_BridgeBinary{data: nil, len: 0, handle: 0}

	mu.Lock()
	entry, ok := sessions[int64(session)]
	mu.Unlock()
	if !ok {
		return C.struct_BridgeBinary{
			data: unsafe.Pointer(errInvalidSession),
			len:  C.longlong(len(invalidSessionMsg)),
			kind: textError,
		}
	}
	if entry.foreignThread() {
		return C.struct_BridgeBinary{
			data: unsafe.Pointer(errForeignThread),
			len:  C.longlong(len(foreignThreadMsg)),
			kind: textError,
		}
	}

	methodStr := C.GoString(method)

	var params json.Value
	if paramsJson != nil {
		params = json.Value(append([]byte(nil), C.GoString(paramsJson)...))
	} else {
		params = json.Value(append([]byte(nil), []byte("null")...))
	}

	res, err := entry.api.HandleRequest(context.Background(), methodStr, params)
	if err != nil {
		return entry.returnBinaryError(err.Error())
	}

	var bytes []byte
	switch r := res.(type) {
	case nil:
		bytes = nil
	case api.RawBinary:
		bytes = []byte(r)
	default:
		bytes, err = json.Marshal(res)
		if err != nil {
			return entry.returnBinaryError("marshal result: " + err.Error())
		}
	}

	if len(bytes) == 0 {
		return empty
	}
	return pinBinary(bytes)
}

// returnBinaryError reports msg on the binary path: the message rides the
// session's text buffer and kind 4 tells the shim to throw it.
func (e *sessionEntry) returnBinaryError(msg string) C.struct_BridgeBinary {
	t := e.returnText([]byte(msg), textError)
	return C.struct_BridgeBinary{data: unsafe.Pointer(t.data), len: C.longlong(len(msg)), kind: textError}
}

// pinBinary pins b via runtime.Pinner (the cgo-legal way to return a Go heap
// pointer: cgo.Handle would keep the object alive but does NOT mark the
// pointer pinned, and the runtime's cgoCheckResult panics on it) and returns
// the view + a registry id for BridgeReleaseBinary.
var (
	binPinnerNext uint64
	binPinners    sync.Map // uint64 -> *runtime.Pinner
)

func pinBinary(b []byte) C.struct_BridgeBinary {
	p := &runtime.Pinner{}
	p.Pin(&b[0])
	id := atomic.AddUint64(&binPinnerNext, 1)
	binPinners.Store(id, p)
	return C.struct_BridgeBinary{
		data:   unsafe.Pointer(&b[0]),
		len:    C.longlong(len(b)),
		handle: C.ulonglong(id),
	}
}

// BridgeReleaseBinary releases a pin from pinBinary. Called exactly once per
// BridgeCallBinary result — synchronously from the NAPI shim right after its
// copy, so the pin's lifetime is bounded by the call, not by JS GC.
//
//export BridgeReleaseBinary
func BridgeReleaseBinary(handle C.ulonglong) {
	if p, ok := binPinners.LoadAndDelete(uint64(handle)); ok {
		p.(*runtime.Pinner).Unpin()
	}
}

// BridgeSetArena installs the session's V8-allocated arena (part 3): the JS
// side allocates one 4 MiB buffer per session and hands its pointer here. Go
// writes hot-path responses into it in place; the buffer is rooted JS-side
// for the session's lifetime and additionally ref'd by the shim. Returns
// NULL, or a malloc'd sentinel-prefixed error (missing/foreign session) the
// shim throws and frees.
//
//export BridgeSetArena
func BridgeSetArena(session C.int64_t, ptr unsafe.Pointer, length C.int) *C.char {
	mu.Lock()
	entry, ok := sessions[int64(session)]
	mu.Unlock()
	if !ok {
		return C.CString(arenaErrorPrefix + invalidSessionMsg)
	}
	if entry.foreignThread() {
		return C.CString(arenaErrorPrefix + foreignThreadMsg)
	}
	entry.api.SetArena(ptr, int(length))
	return nil
}

// BridgeCallArena invokes one arena-capable hot query. The request record is
// read from the arena at offset 0; the response header is written back at
// arenaRespOffset for the JS side to decode — no bytes cross either way. An
// oversize response escapes as the returned JSON doc (freed by the shim). A
// missing/foreign session returns a malloc'd sentinel-prefixed error instead
// of nil, so the shim throws instead of letting JS decode a stale arena.
//
//export BridgeCallArena
func BridgeCallArena(session C.int64_t, method *C.char) *C.char {
	mu.Lock()
	entry, ok := sessions[int64(session)]
	mu.Unlock()
	if !ok {
		return C.CString(arenaErrorPrefix + invalidSessionMsg)
	}
	if entry.foreignThread() {
		return C.CString(arenaErrorPrefix + foreignThreadMsg)
	}
	if doc := entry.api.HandleArenaRequest(C.GoString(method)); doc != "" {
		return C.CString(doc)
	}
	return nil
}

// BridgeDisposeSession closes the session and releases all refs.
//
//export BridgeDisposeSession
func BridgeDisposeSession(session C.int64_t) {
	mu.Lock()
	entry, ok := sessions[int64(session)]
	foreign := ok && entry.foreignThread()
	if ok && !foreign {
		delete(sessions, int64(session))
	}
	mu.Unlock()
	if !ok || foreign {
		return
	}
	entry.api.Close()
	if entry.resultBuf != nil {
		C.free(unsafe.Pointer(entry.resultBuf))
		entry.resultBuf = nil
	}
}

func main() {}
