# typescript-native-bridge (TNB)

> Published on npm as [`typescript-native-bridge`](https://www.npmjs.com/package/typescript-native-bridge).

**A drop-in `typescript` replacement that type-checks on Go.** Swap the `typescript`
package for this fork and keep using `tsc`, `vue-tsc`, `svelte-check`, `astro-check`,
`glint`, ESLint, and your editor exactly as before — the checker runs on **tsgo**
(Microsoft's Go TypeScript compiler) in-process instead of JavaScript. No new CLI, no
new LSP, no per-tool config, no code changes.

---

## Why not just use TypeScript 7 (tsgo)?

`typescript@7` is Microsoft's Go-native rewrite — but it doesn't drop into the tools you
actually use:

- **`vue-tsc` / `astro-check` / `svelte-check` / `glint`** are built on the **classic**
  `typescript` programmatic API (`createProgram`, Volar hooks, custom hosts). v7's
  programmatic surface is the new tsgo API — not a drop-in replacement for the classic
  one, so those tools can't just move to it.
- **ESLint (typescript-eslint)** imports the classic `typescript` API and calls
  `getTypeChecker()` — same API mismatch.
- **Editors** run `tsserver` + Language Service Plugins (`@vue/typescript-plugin` for
  `.vue`) — tsgo's LSP doesn't support that plugin model.

TNB keeps the **classic package surface** and puts the v7 engine (tsgo 7.x) behind it
in-process — so one `typescript` override moves all of them to it at once. Checking gets
faster; type-aware ESLint gets slower (see [Performance](#performance)).

---

## Install

### pnpm (monorepos)

```yaml
# pnpm-workspace.yaml
overrides:
  typescript: npm:typescript-native-bridge@<version>
```

```bash
pnpm install
pnpm exec vue-tsc -b --noEmit    # or your project's typecheck script
```

If packages depend on `typescript` via `catalog:`, update the **catalog entry too**,
or those packages still resolve stock TypeScript:

```yaml
catalog:
  typescript: npm:typescript-native-bridge@<version>
overrides:
  typescript: npm:typescript-native-bridge@<version>
```

### npm

```jsonc
// package.json
{
  "devDependencies": {
    "typescript": "npm:typescript-native-bridge@<version>"
  },
  "overrides": {
    "typescript": "$typescript"
  }
}
```

Use the alias **and** the `$typescript` override reference as shown — putting
`npm:typescript-native-bridge@…` directly inside `overrides` is rejected or mis-resolved
by some npm versions (issue #8). `<version>` is an exact version
(e.g. `6.0.3-tsgo.7.1.2.bridge.0` — `<stock TypeScript>-tsgo.<TypeScript 7>.bridge.<N>`:
the stock JS API in front, the tsgo checker behind it, the bridge's release last; pin
exactly: `^6.0.3` matches no release, and a caret range on a full version also takes later
releases, on a newer TypeScript 7 too) or the `latest` dist-tag.

### yarn

```jsonc
// package.json
{
  "resolutions": {
    "typescript": "npm:typescript-native-bridge@<version>"
  }
}
```

```yaml
# .yarnrc.yml — Yarn 2 and later
nodeLinker: node-modules
```

`nodeLinker` is needed because Plug'n'Play, Yarn's default, does not work: TypeScript 7
does not read packages through it, so every import of a dependency would be an error.

Yarn 4 may print `YN0066: … Cannot apply hunk` for `typescript@patch:…`. This is only a
warning: Yarn tries its own Plug'n'Play patch for TypeScript, and installs the package
unchanged when the patch does not fit.

### Local path (pinning a git checkout)

```yaml
# pnpm-workspace.yaml
overrides:
  typescript: link:../typescript-native-bridge
```

The checkout must be built first: `npm run setup` in the TNB repo (needs Go and a C compiler).

**After any override change: reinstall.** The override applies repo-wide — `vue-tsc`,
`@typescript-eslint/parser`, and every other transitive `typescript` consumer picks up
the fork.

---

## Confirm it's working

On the **first** type-check in a process, TNB prints one dimmed line to **stderr**:

```
▎ TNB ACTIVE — `typescript` is the tsgo-backed fork
```

**No banner:** stock `typescript` is still loaded (see [Troubleshooting](#troubleshooting)),
or what you ran has no `tsconfig.json` (see [the next section](#what-is-checked-by-typescript-7)).

```bash
node -e "console.log(require.resolve('typescript'))"
# should point at typescript-native-bridge, not node_modules/typescript@6.x
```

---

## What is checked by TypeScript 7

**Programs that come from a config file.** A program without one is checked by the
JavaScript checker of TypeScript 6, which is in this package too: it gives TypeScript 6's
errors, at TypeScript 6's speed, and prints no banner.

| How it is run | Checked by |
|---|---|
| `tsc -p`, `tsc` in a folder with a `tsconfig.json`, `tsc -b`, and tools that read one (`vue-tsc`, `svelte-check`, ESLint with `project`, …) | TypeScript 7 |
| Editor: a file of a project with a `tsconfig.json` or `jsconfig.json` | TypeScript 7 |
| `ts.createProgram`, `ts.createWatchProgram`, `ts.createLanguageService` with the options that TypeScript read from a config file | TypeScript 7 |
| `tsc a.ts`, `tsc --ignoreConfig` | TypeScript 6 |
| Editor: a file that no config file includes (an inferred project), and a project that the editor describes itself (`openExternalProject`) | TypeScript 6 |
| The same API with options that you wrote yourself | TypeScript 6 |
| `ts.transpileModule`, `ts.transpileDeclaration`, `ts.createSourceFile` | nothing: they do not check types, and run TypeScript 6's JavaScript |

In the API the sign is `options.configFilePath`. `ts.getParsedCommandLineOfConfigFile` sets it;
`ts.parseJsonConfigFileContent` and `ts.convertCompilerOptionsFromJson` set it when they are
given the name of the config file.

---

## Verified compatible tools

Verified means: the tool runs on the fork and its behavior matches tsgo's on the
stated workload (no crash, no silent under-reporting, no false positives beyond
the [differences from tsgo](#behavior-and-differences-from-tsgo)).

| Tool | Status | Verified on |
|---|---|---|
| `tsc` | ✅ | compiler test corpus |
| `vue-tsc` | ✅ | elk.zone monorepo (~2,000 files): **emitted-error parity** with stock, ~3× faster |
| `astro-check` | ✅ | fixture project: output identical to stock |
| `svelte-check` | ✅ | fixture project: output identical to stock (incl. `svelteHTML` ambient shims) |
| `glint` | ✅ | fixture project: same error set as stock (transformed `.gts` virtual files) |
| `mdx-tsc` | ✅ | fixture project: diagnostic output identical to stock (Volar `runTsc`, errors mapped to MDX source spans) |
| ESLint + typescript-eslint (type-aware rules) | ✅ | 1,000-file type-aware corpus: lint output byte-identical to stock; vuejs/core with every type-aware rule: 28 of 12,461 messages differ, where TypeScript 7 finds another type, and 70 have a type written in another way. [Slower than stock](#performance) |
| `tsserver` + `@vue/typescript-plugin` | ✅ | the volar language-tools test suite passes |
| `tsslint` | ✅ | runs as the volar repo's own linter |

Continuous verification: a CI gate (every push/PR and nightly) replays the language-service probe
corpus (quickinfo / definition / references / diagnostics) against the
same stock build — no new divergences allowed. If your tool isn't listed, try it and
file an issue; the fork covers any tool that drives the standard `typescript`
Compiler API.

### Framework specifics

- `.vue`, `.svelte`, `.astro`, `.mdx`, `.gts` etc. via the standard
  `extraFileExtensions` contract — no hard-coded per-framework special case.
- Host-injected **virtual content** (Volar virtual TS, glint's transformed modules,
  svelte's ambient shims) reaches the Go checker.
- An import reaches a file of such an extension only where the tool's own module
  resolution takes it there, as in stock, whether the file is a root file or only
  imported. Volar's tools and svelte-check do. ESLint does
  not: there `X` of `import X from "./X.vue"` has the type that a `declare module "*.vue"`
  gives it, and is `any` without one. For the tools that do, `allowArbitraryExtensions` is
  inferred `true` when tsconfig leaves it unset; explicit `false` opts out.
- **Not supported:** custom `resolveModuleNames` / `resolveModuleNameLiterals` that
  remap an import to a different physical file (the bridge is synchronous JS→Go; tsgo
  cannot call back into JS resolvers).
- **In-memory `CompilerHost`s implement `getScriptSnapshot`.** A host that hands
  `createProgram` text a file on disk does not have (unsaved edits, generated
  content under a real path) must also answer `getScriptSnapshot` for it; that
  text is then checked in every program, as in stock. A host with only
  `readFile` / `getSourceFile` is read as a disk host: its text for such a file
  reaches the checker one program late if you read the file through the
  program, and never if you don't (a dependency). Programs without a
  `configFilePath`, language services, tsserver and watch programs are unaffected.
- **Known gap: `impliedNodeFormat` of an earlier program.** When the `"type"` of a
  `package.json` changes, a program that was made before the change gives the new
  format for its files too. In stock it keeps the old one.
- **Known gap: a library file has two objects.** `getSourceFiles()` lists a
  `lib.*.d.ts` as one object, and `getSourceFile()` gives another one, which takes
  its place in the list from then on. In stock they are the same one.
- **Known gap: a syntax tree that a tool changes.** A file gives up its tree after 5
  seconds, and is parsed again when it is read, unless the present program was asked
  for it by name. If a tool has put another value into `statements` or `flags`, that
  value is gone, unless the tool still holds a node of the tree. What it writes into
  `text`, or into a field of its own, stays.

---

## Performance

Measured in August 2026 with `6.0.3-bridge.8.tsgo.7.0.2` on Apple Silicon. Not measured
again since the move to TypeScript 7.1. Your repo will differ — measure:

| Workload | Stock `typescript` | TNB | |
|---|---|---|---|
| `vue-tsc -b` full check (elk.zone, ~2,000 files) | 9.7s | **3.2s** | ~3× |
| peak RSS, whole-process (vue-tsc -b; TNB's includes the in-process Go checker) | 1.8GB | 3.3GB | ~1.9× — structural |

**Type-aware ESLint is slower than with stock.** Measured in December 2026 on
vuejs/core v3.5.48 (442 files, one run, Linux with 4 cores) with ESLint 9.27.0 and
typescript-eslint 8.56.1; median of 7 runs:

| Rules | | TypeScript 6.0.3 | `6.0.3-tsgo.7.1.2.bridge.2` | the version after it |
|---|---|---|---|---|
| `recommended-type-checked` | time | 29.4s | 44.9s (+53%) | 41.1s (+40%) |
| | memory of the process | 2.2GB | 2.6GB | 2.3GB |
| every type-aware rule | time | 37.0s | 73.2s (+99%) | 62.5s (+69%) |
| | memory of the process | 2.3GB | 2.9GB | 2.6GB |

A rule asks about one expression at a time, and each question goes from JavaScript to Go
and back: 2.2 million questions with the recommended rules. `no-misused-promises` alone
takes 10 of the 13 seconds that the recommended rules take longer. ESLint without type
information is not affected.

**The rule is simple: where one request has a whole program or file checked, TNB is
faster; where a tool asks about every expression by itself, it is slower.**

**`vue-tsc -b` (checker-dominated — the big win):** the whole-program semantic
pass drops from ~5.5s (JS checker) to ~1.5s (Go checker), and most of stock's
~2.6s full-program parse+bind never happens — TNB's thin program materializes
files lazily, on demand. The rest is Volar codegen and JS-side work both sides
pay. The Go checker's in-process program state is also why TNB's whole-process
RSS runs higher than stock's on this workload — JS heap stays lower; RSS is the
honest whole-process figure.

**Editor / LS path (Volar + tsserver):** the V8-arena transport (fixed-layout
records written straight into V8 memory, DataView reads, interned strings) keeps
per-keystroke work near the transport floor. Measured on a 5,537-request roam
over the volar corpus (one long-lived session): **~1.0 bridge RPC per request**;
p50 quickinfo **0.16ms**, completionInfo **0.23ms**, references **1.5ms** (p95
7.4 / 9.0 / 48ms — means are tail-dominated). Per-request byte figures in older
revisions of this section described the bridge-internal JS↔Go channel, not the
editor-facing tsserver wire.

---

## Editor / tsserver (VS Code, Cursor)

CLI typecheck picks up TNB automatically. **The editor does not** — VS Code ships its
own TypeScript and only uses yours when you opt in.

**1. Workspace settings** (commit `.vscode/settings.json` for the team):

```jsonc
{
  "js/ts.tsdk.path": "node_modules/typescript/lib",
  "js/ts.tsdk.promptToUseWorkspaceVersion": true
}
```

Use a path relative to the workspace folder that contains `node_modules`.

**2. Switch to the workspace version** (once per machine):

Command Palette → **TypeScript: Select TypeScript Version** → **Use Workspace Version**.

**3. Verify:** the version picker shows a path under `node_modules/typescript/lib`; the
Output → TypeScript channel may show **TNB ACTIVE** on first project load. Vue/Nuxt users:
keep `@vue/typescript-plugin` in `tsconfig` `compilerOptions.plugins` as today — it runs
as a tsserver LS Plugin on this fork.

| | CLI | Editor |
|---|---|---|
| Override needed | Yes | Yes (same `node_modules/typescript`) |
| Extra config | No | `js/ts.tsdk.path` + Use Workspace Version |

---

## Behavior and differences from tsgo

The checker's behavior is **TypeScript 7.1.2's** (Microsoft's Go TypeScript, tsgo), not stock
TypeScript 6.0.3's — migrating from stock means inheriting tsgo's diagnostics,
bundled libs, and display output as-is.

TNB's own changes to tsgo behavior. Each one is marked in the patches, and CI checks that
every mark has a row here and every row a mark:

| Change | Why | Upstream | Removal |
|---|---|---|---|
| `tsgo-immaliased-nil` — bridge-only guard (no tsgo behavior change): getImmediateAliasedSymbol returns nil instead of panicking for declaration-less synthetic aliases; only the bridge's exposed API can hit the branch — tsgo's own callers already nil-check the result | A Go panic on the bridge's NAPI boundary is process-fatal where stock's failure is a catchable JS throw | — | — |
| `tsgo-instsymbol-active-guard` — bridge-only guard (no tsgo behavior change): getTypeOfInstantiatedSymbol/getWriteTypeOfInstantiatedSymbol dispatch by flags when cross-checker reuse yields a nil target or a cyclic instantiation chain; the guards never fire on stock-shaped data | Per-checker valueSymbolLinks go empty/cyclic only when the bridge reuses a SymbolHandle across checkers | — | — |
| `tsgo-ctx-initializer-nil-guard` — bridge-only guard (no tsgo behavior change): getContextualType returns nil for a parentless node instead of nil-dereferencing; parsed trees always parent non-root nodes, so only the bridge's GetContextualType RPC can supply one | The bridge runs stock-derived callers that can pass synthetic/parentless nodes | — | — |
| `tsgo-extra-file-extensions` — extraFileExtensions resolution surface (stock parity): host-registered extensions (e.g. `.vue`) are threaded through program loading, triple-slash/type-reference/module resolution, string-completion extension search, parse script-kind inference, and the checked-file completion path; an import reaches a file of such an extension only where the host's own module resolution takes it there (Volar's and svelte-check's do, typescript-eslint's does not), also when no root file has the extension: a project names the files it found and did not take for their extension, one of each, and the host is asked about them; a root file or a `/// <reference path>` has such an extension only with `allowNonTsExtensions`, or where the compiler has it for its own (vue-tsc), and is TS6054 otherwise; and `allowArbitraryExtensions` is inferred for those hosts when unset; an independent snapshot takes them as `extraFileExtensions` for its programs and the configs of their project references; typeRoot resolutions carry stock's PackageId; an extra-extension source emits its declaration as stock's `Button.vue.d.ts`, not tsgo's import-lookup form `Button.vue.d.vue.ts`, and the output names a project reference redirects to (and module specifiers point at) are those emitted files | Volar/svelte-check-style language plugins register extraFileExtensions; stock resolves the registered host file and completes inside it, tsgo previously ignored the option (nil everywhere) and misclassified/resolved these files, vue-tsc declaration builds wrote unimportable `.d.vue.ts` names (issue #63), and tsgo's ChangeExtension returned a `.vue` source path unchanged as its own declaration, so `vue-tsc -b` redirected an import of a referenced project's `Comp.vue` to itself and reported TS6305 (issue #86; runTsc patches stock's changeExtension to `Comp.vue.d.ts`) — pristine tsgo rejects a non-script root (TS6054) and never emits one, so that name is reachable only through this surface, not an upstream emit bug | upstream issue pending | When upstream implements the extraFileExtensions surface |
| `tsgo-checker-pool-groups` — whole-program diagnostics give each run of neighbouring files, all of about the same weight, to one checker (at most four, as in `tsc`), each group's query checker leased in one step per pool (one pass leasing at a time, whatever the request's checker lifetime) and released after all groups have finished, instead of goroutine-scheduled queue pickup | What a checker reports depends on the files that it saw before (merged-global heritage resolution, report dedup), so per-file blame appeared and disappeared across identical runs (issues #42/#51). `tsc` puts files together by their imports, which took 1 % to 21 % more CPU time in eleven projects. The rare error that depends on the order can therefore differ from `tsc`'s, as it does between two values of `--checkers`: 1 of 12,920 lines in webpack with every strict flag (TS6196), none in six other projects | upstream issue pending | When tsgo's whole-program pass is run-stable by construction |
| `tsgo-ls-stock-display-parts` — bridge-only (no tsgo behavior change): the quickinfo display worker takes its display-parts writer from the caller, and the bridge passes a stock-shaped one — line breaks and indentation as their own parts, a signature's trailing semicolon deferred until something follows it, stock's part kinds (`functionName`, `enumMemberName`, spaces split from keywords and punctuation; a name Strada's builder leaves without a symbol takes the kind of its position — a method signature's or an accessor's name `text`, every identifier of a parameter name `parameterName`; a module-local export, which a completion entry is, written as its local symbol, `text`; quickinfo of a type with no symbol without documentation), printed with tsgo's hover's verbosity context (its truncation budget) and without the source comments a reused type node carries, as tsgo's own hover prints; signature help's parts, quickinfo's no-symbol type path, and the checker's writeType / writeSignature / writeSymbol (which completion details' symbol display calls) print through the same writer; tsgo's own hover and Visual Studio paths keep their writers | The classified writer the bridge used is Visual Studio's single-line label writer: tsserver quickinfo showed `function fn(n: number): Box;` and `type A = { a: string; }` where stock (and tsgo's own hover) show no semicolon and a multi-line literal; signature help's return type came as `text:Box`, quickinfo on a symbol-less node (`anyv.foo`, a tuple label) as one text part, and completion details had a signature as one text part and a namespace member without its qualifier (`function f` for `NsF.f`); an object literal method in a type read `propertyName`, a destructured or tuple-expanded parameter `propertyName`/`localName`, an exported declaration's name in its own file `functionName`/`className` where stock writes `text`; quickinfo on a symbol-less type (`anyv.foo`) had `documentation: []` where stock has none; and the classified path built types with the node builder's default budget and kept comments, so a 30-member object read `... 20 more ...` where tsgo's hover lists every member, and a member's `// comment` appeared inside the type | — | — |
| `tsgo-autoimport-kind-alias` — auto-import createExport presents the export-map entry's ScriptElementKind as alias (the entry's own kind) instead of the target symbol's kind; `export = f` has no name of its own and keeps the kind of `f` | Auto-import entries showed the target's kind (e.g. class) where stock shows alias; kind drives the completion icon editors render | upstream issue pending | When upstream fixes the export-map entry kind |
| `tsgo-autoimport-inprogram-gate` — auto-import search only surfaces a package's modules when the package is a package.json-listed dependency or the program has the file that declares the module | Without the gate, a dependency's exports-subpath modules (never in the program, never provider-covered) leaked in as auto-import candidates stock never offers | upstream issue pending | When upstream implements stock's coverage split |
| `tsgo-autoimport-unbuilt-reference` — auto-import offers what a package exports that is a referenced project nobody has built yet: its entry points are found as the program finds its imports, with the outputs of referenced projects in place, and read from the sources | Without it a monorepo that was just cloned got no import of its own packages from the quick fix or from completions: their sources are left to the `node_modules` bucket, which looks for the entry points in `dist` | upstream issue pending | When upstream resolves the entry points of a package with the program's resolution host |
| `tsgo-typeat-nil-parent-guard` — bridge-only guard (no tsgo behavior change): GetTypeOfSymbolAtLocation nil-checks location.Parent before JSX/set-accessor classification; parsed trees always parent non-root nodes, so only the bridge's GetTypeOfSymbolAtLocation RPC can supply a parentless location | A Go nil-dereference on the bridge's NAPI boundary is process-fatal where stock's failure is a catchable JS throw | — | — |
| `tsgo-osvfs-executable-fallback` — isFileSystemCaseSensitive silently falls back (case-insensitive on darwin/windows, case-sensitive elsewhere) when os.Executable fails, instead of panicking | Forked Node workers (vitest pool=forks) may not resolve argv0 on macOS, and the panic is process-fatal on the bridge where stock's sys.ts is equally best-effort about __filename | upstream issue pending | When upstream lands a non-panicking fallback |
| `bridge-host-case-sensitivity` — the bridge session's file system answers UseCaseSensitiveFileNames with the host's rule (stock sys.ts: does the typescript bundle's own file exist under swapped case), handed over at session creation, instead of osvfs's probe of os.Executable(); tsgo's code is unchanged | In-process, os.Executable() is node or the editor's Electron helper, not the package, so a project and package on a case-sensitive APFS volume under macOS's case-insensitive /Volumes got two answers: the host kept `/Volumes/X/…` while tsgo folded paths to `/volumes/x/…`, tsserver filed the folded spelling as a second file and the open file fell into an inferred project (issue #84). Pristine tsgo probes its own binary inside the package — stock's question — so one host-made answer is what both engines would decide on their own | — (bridge embedding; pristine tsgo is unaffected) | — |
| `tsgo-declaredtype-nil-symbol` — bridge-only guard (no tsgo behavior change): tryGetDeclaredTypeOfSymbol returns nil for a nil symbol instead of nil-dereferencing; a type-only ImportClause is an IsTypeDeclaration node the binder never gives a symbol, and only the bridge's GetTypeAtLocation RPC supplies such nodes — tsgo's own LSP routes hover types through shouldGetType's kind allowlist, which excludes ImportClause (issue #71) | A Go panic on the bridge's NAPI boundary is process-fatal where stock's failure is a catchable JS throw | — | — |
| `tsgo-typenode-nil-context` — bridge-only guard (no tsgo behavior change): the node builder takes a request without an enclosing declaration as one from a file of no module format, as stock does (`contextFile?.impliedNodeFormat`), when it looks for another way to name a type that only a path through `node_modules` reaches under `node16`/`nodenext` | `checker.typeToTypeNode(type, undefined)` is a normal request to stock's API, tsgo's own callers always have a place, and a Go panic on the bridge's NAPI boundary is process-fatal | — | — |
| `tsgo-tuple-base-type-target` — bridge-only guard (no tsgo behavior change): getBaseTypes resolves a tuple through its target and getTupleBaseType reads the readonly modifier off the type the caller asked about, so the arity-0 array-literal clone (Tuple in its own objectFlags, *TypeReference data — no tuple data, no readonly field, exactly what stock reads as undefined) answers the mutable `never[]` while a declared `readonly []` keeps `readonly never[]`; the nil-data arm returns no base types instead of dereferencing nil | A Go panic on the bridge's NAPI boundary is process-fatal where stock answers, and the exposed GetBaseTypes RPC accepts any type — tsgo's own callers only pass types they already know to be class or interface (issue #73) | [microsoft/TypeScript#63869](https://github.com/microsoft/TypeScript/issues/63869) — fixed by the merged [#64080](https://github.com/microsoft/TypeScript/pull/64080), which guards tuple data at the proto SERIALIZER only and leaves getBaseTypes untouched; the getBaseTypes hole is unfixed upstream at main. The unmerged [typescript-go#4803](https://github.com/microsoft/typescript-go/pull/4803) / [#4870](https://github.com/microsoft/typescript-go/pull/4870) proposed the same target read | When `tools/check-pristine-attribution.mjs` reports UPSTREAM-FIXED for this key — i.e. the pristine clone at the pin no longer panics on the repro test |
| `tsgo-errors-without-file` — a project's global diagnostics are the errors without a file that every checker has from the start (`Cannot find global type 'Array'` under `noLib`), answered without checking a file; the ones a file's check finds (`Disposable` for a `using` under an older `lib`) are part of that file's semantic diagnostics, however often they are asked for | tsgo's API checks the whole program to answer the first and leaves the second out of a file's diagnostics. Stock's contract, which `tsc`, the builders and tsserver are written against, is the one described here: without it `tsc -p` and `tsc -b` printed nothing and exited 0 where stock and tsgo's own `tsc` report the errors | — (API contract; tsgo's own `tsc` reports the same errors) | — |
| `tsgo-errors-while-printing` — a file has at least every error that TypeScript 7 finds when a new checker checks it, whatever was checked before | TypeScript 7 drops an error that the checker finds while it prints a type for the message of another error, itself found while a type was printed. It also drops a missing property that it finds while it reports another one. The check of the file does not find it again, because the type is cached. So which errors are missing depends on the files that the same checker saw before. TypeScript 7's `tsc` gives the files of a program to four checkers in a fixed way, but an API or an editor asks for one file after the other, in any order, and one checker answers. An error that is dropped while the file itself is checked stays missing, as in `tsc` | upstream issue pending | When TypeScript 7 reports these errors |
| `tsgo-clone-missing-directories` — when an edit lets a project clone its program (file contents changed, imports did not), the new program's host keeps the old host's missing directories, as it already kept its seen files | Silent wrong result on the headline path: after one edit to any open file, installing a missing package into a missing `node_modules` no longer dirtied the project, and `Cannot find module` (TS2307) stayed until a restart — stock clears it. Pristine tsgo's own LSP (typescript@next 7.2.0-dev.20261204.2) shows the same with the client's file events delivered | upstream issue pending | When upstream keeps the missing directories across a clone |
| `tsgo-autoimport-requested-project` — an API request that names its project (completions, import fixes, import-adder edits) prepares the auto-import registry for that project instead of the file's default project, and the registry keeps that project's bucket while the project has a program (a default project's bucket stays while its file is open); no other project is loaded for the request, and an independent snapshot keeps the prepared registry for its next requests and for the snapshots updated from it, until `closeFiles` names the file | With a file in two projects, a request for the project that is not the file's default stayed unprepared after the retry: completions failed with "completion list needs auto imports" (no entries, no replacement span); dropped on the next snapshot, the bucket was built again for every completion | upstream issue pending | When upstream's API prepares the requested project |
| `tsgo-autoimport-request-preferences` — a completion request, and an edit after which the registry is prepared in the background, prepare the auto-import registry with the preferences they carry, not the snapshot's, and the module specifiers computed for a file are dropped when `importModuleSpecifierPreference` or `importModuleSpecifierEnding` changed, not only when `autoImportSpecifierExcludeRegexes` did | In stock the preferences come with each request, and tsserver has them per file. Without them an edit prepared the registry for an editor with auto-imports off, and for `vue-tsc --watch`, which has no editor; a request with `autoImportFileExcludePatterns` stays unprepared after the retry; and after a changed import preference the list kept the old specifiers — pristine tsgo's own LSP (typescript@7.1.2) keeps them too | upstream issue pending | When upstream drops the specifiers for these two preferences, the second half goes |
| `tsgo-autoimport-after-pause` — the auto-import registry is prepared in the background 500 ms after the last edit of an open file (tsgo's own `DebounceDelay`), not right after every edit; a completion that comes earlier prepares it itself, and then nothing is prepared in the background | While the user types, the next edit cancels the work and it starts over: an edit of a component in a large Vue project cost 118 ms of CPU instead of 30. Pristine tsgo's own LSP starts it after every edit too | — | — |
| `tsgo-import-fix-meaning` — the quick fix that adds a missing import leaves out an export that cannot be used at the place: one that is only a type where a value is needed, and the reverse | `<Button />` was offered `import { Button } from "./types"`, an interface, and "Add all missing imports" takes the first offer — pristine tsgo's own LSP (typescript@7.1.2) does so; stock leaves them out | upstream issue pending | When upstream looks at how the name is used |
| `tsgo-import-fix-require-member` — in a CommonJS file with `verbatimModuleSyntax`, the quick fix for a named export `plain` of `./n` writes `import n = require("./n")` and `n.plain` | pristine tsgo's own LSP writes `import plain = require("./n")`, where `plain` is the whole module; stock writes the first form | upstream issue pending | When upstream qualifies the name (the lines are there, commented out) |
| `tsgo-config-eviction-at-finalize` — a snapshot request that closes files or projects evicts the configs nothing holds anymore once, when the new snapshot is finished, instead of in the middle of the request | The request that goes on to the next project of a build opens that project and closes the previous one and its files. The new project holds its own config, and those it references, only once its program is built; evicted in between, a config could not be loaded again by the same request, and the nil entry ended the process: `vue-tsc -b` in a fresh Vite Vue project (issue #141). Pristine TypeScript 7.1.2 ends the same way through its own API when two projects reference a third | upstream issue pending | When upstream can acquire a config it evicted earlier in the same request |
| `tsgo-rename-in-strings-and-comments` — a rename with `findInStrings` or `findInComments` also changes the name in strings and in comments, except in a `/// <reference>` | The language service and tsserver's `rename` take both arguments. tsgo has the lines, commented out as not implemented, and its own LSP has nothing to ask for them with, so it behaves as before. TNB took the arguments and changed only the symbol | upstream issue pending | When upstream implements them |
| `tsgo-context-spans` — a reference carries the text around it (`contextSpan`) also at the path of a module (the whole import, export, `import()` or `require`), at a variable of `for…of` and `for…in` (the head of the loop), at the right side of `module.exports = b` and in a computed name | Editors show that text in the list of references and in the preview of a rename. tsgo passed over these places: its test for a declaration also holds for an import, a call and an assignment, and the head of a loop is not implemented. Its LSP sends no such span for a reference | upstream issue pending | When upstream finds these contexts |
| `tsgo-program-counts` — the counts of a program (symbols, types, instantiations, sizes of the relation caches) add up all checkers of a program that belongs to a project, and the API's `getProgramStatistics` answers with them | `tsc --diagnostics` prints them. A project's program has other checkers than the one that answers the API's questions, and they check the files: that one alone counts 85 types and no instantiation after a whole check, where the `tsc` of TypeScript 7 counts all of its checkers | upstream issue pending | When `getProgramStatistics` counts every checker |
| `tsgo-directory-order` — a directory that is listed again while its files are open or were read before is listed in the order of the disk, by name | The files of a config that uses `include`, and the `@types` packages of `"types": ["*"]`, are in the order of that listing. It came out of a Go map, so after a change of `tsconfig.json` the order was another one each time. When two files declare the same global, its type and the file that has the error (TS2403) moved with it. Pristine typescript@7.1.2 does the same in the editor, also when a file is added | upstream issue pending | When upstream sorts the listings it merges |

TypeScript 7 behavior that differs from stock 6.0.3 where TNB's own checks compare
the two (not a TNB change; the check expects exactly this difference):

| TypeScript 7 behavior | Stock 6.0.3 | Shown on `typescript@7.1.2` |
|---|---|---|
| `ts7-deprecated-default-export` — the auto-import completion of a `@deprecated` `export default <expression>` is marked deprecated (modifier `deprecated`, struck through in editors) and keeps the auto-import sort text `16` | No `deprecated` modifier, and sort text `z16`: listed last, not struck through | `tsc --lsp --stdio`: the completion item has `tags: [1]` (deprecated) and `sortText: "16"` |
| `ts7-heritage-qualifier-type` — `getTypeAtLocation` on the namespace part of a heritage type (`A` in `implements A.B`, or in an interface's `extends A.B`) answers `any`, as in any other type reference | `typeof A` | the `typescript/sync` API: `checker.getTypeAtLocation` on the same node answers `any` |
| `ts7-completion-insert-text` — completion entries always come with their insert text (`?.field`, `["a-b"]`), also where the client turned `includeCompletionsWithInsertText` off | Without the preference, entries that need an insert text are left out or come without it | `tsc --lsp --stdio`: there is no such preference, and `m.` on a possibly undefined `m` answers `insertText: "?.field"` |
| `ts7-rename-package-path` — renaming at the path of a package (`'pkg'` in `import … from 'pkg'`) is refused with "You cannot rename elements that are defined in a 'node_modules' folder." | Refused with "You cannot rename a module via a global import.", or "You cannot rename this element." when `allowRenameOfImportPath` is not set | `tsc --lsp --stdio`: `textDocument/prepareRename` at the path answers with this message |
| `ts7-signature-help-in-jsx-tag` — in the tag of a JSX element that is inside the arguments of a call, signature help shows that call: `map(…)` at `<Row` in `rows.map(r => <Row r={r} />)` | The component: `Row(props: …)`; nothing for an element without a type | `tsc --lsp --stdio`, `textDocument/signatureHelp` with `triggerKind: 1` |
| `ts7-hover-text` — the hover of an imported name says what was exported: `(alias) function add(a: number): number`, and for a default export without a name `(alias) class default`, `(alias) constructor default(): Abs`. The hover of a called variable is its signature: `const c: (x: string) => number` | The name in the importing file and a second line: `(alias) add(a: number): number` / `import add`, `(alias) new Abs(): Abs` / `import Abs`. The type's name before the signature: `const c: Callable` / `(x: string) => number` | `tsc --lsp --stdio`, `textDocument/hover` |
| `ts7-auto-import-re-exports` — an auto-import is offered from every file that exports the name: for `./origin` and an `index.ts` with `export * from './origin'` the completion list has two entries | One entry, from one of these files | `tsc --lsp --stdio`, `textDocument/completion`: the same entries |
| `ts7-autoimport-exports` — completions also offer what a package names only in its `exports` when the project sets `moduleResolution: node10` or `resolvePackageJsonExports: false`. The details of such an entry add the import, and show no type or documentation. With `resolvePackageJsonExports: false` the import of a subpath that is no file of the package is then an error (TS2307) | Not offered | `tsc --lsp --stdio`, `textDocument/completion` and `completionItem/resolve` |
| `ts7-import-fix-list` — the quick fix that adds a missing import also offers a package that another file of the project imports but `package.json` does not list, and `fs` after `node:fs` in a project that writes `node:`; `node:path` comes before `path`. It does not offer a file of a package that only the package itself imports, nor the properties of `export = { a, b }`, nor the source of another package by its path, nor a default export by the name of its file when the exported value has a name: for `const store = …; export default store` in `useStore.ts` there is a fix at `store` and none at `useStore`. (A default export without a name, such as `export default { … }`, is found by the name of its file. The completion list was always like this: it has `store`, not `useStore`.) | The package that is not listed and the second form are not offered, `path` comes first, and the other four are offered | `tsc --lsp --stdio`, `textDocument/codeAction` at the error |
| `ts7-shared-file-project` — a file that no `tsconfig.json` lists and that two projects import stays in the project that it was opened in for as long as it is open: open a file of `a` and `shared/s.ts`, close the one of `a`, open one of `b`, and `s.ts` is still checked with the options of `a` | It goes over to `b` | `tsc --lsp --stdio`, `textDocument/diagnostic` for `s.ts` after these steps |
| `ts7-unsaved-file-project` — a new file that is open in the editor and not on disk yet belongs to the project whose `include` takes it: it has the options and the globals of the project, and the project has its exports and its globals | It is in a project of its own until it is saved | `tsc --lsp --stdio`, `textDocument/diagnostic` for a file that `textDocument/didOpen` named and that is not on disk, inside and outside of `include` |
| `ts7-build-other-inputs` — `tsc -b` (also with `--watch`) builds a project again when a file changed that it only imports: a source file outside of `include`, a declaration file or the `package.json` of a package. With `incremental` or `composite`, except for the `package.json` | The project is "up to date", also when it now has errors, until a file that its config lists changes | `tsc -b --verbose` after an edit of such a file: "is out of date because output … is older than input …" |
| `ts7-jsx-runtime-edit` — `tsc --incremental` does not check a `.tsx` file again when its JSX runtime changed and is a file of the project (`jsxImportSource` with `paths`). Delete the build info, or run without `--incremental`, to see the errors | The `.tsx` file is checked again, and its errors are reported | `tsc -p .` twice with an edit of the runtime in between: the second run reports no error, a run after `outDir` is deleted does |

Anything else that looks like a difference from stock 6.0.3 but isn't listed here is
tsgo's own behavior, not TNB's. Found an actual TNB-only divergence? File an
issue with a minimal repro.

---

## Platform support

The bridge binary ships as per-platform optional dependencies; `npm install` pulls only
the one matching your machine (the main package is pure JS). To install for another one,
name all three: `npm install --os=linux --cpu=x64 --libc=glibc`.

| Platform | Sub-package |
|---|---|
| macOS Apple Silicon | `@typescript-native-bridge/darwin-arm64` |
| macOS Intel | `@typescript-native-bridge/darwin-x64` |
| Linux x64 | `@typescript-native-bridge/linux-x64` |
| Linux arm64 | `@typescript-native-bridge/linux-arm64` |
| Linux arm (32-bit) | `@typescript-native-bridge/linux-arm` |
| Windows x64 | `@typescript-native-bridge/win32-x64` |
| Windows arm64 | `@typescript-native-bridge/win32-arm64` |

Linux packages target glibc 2.35 and are rejected by the release gate if they
acquire a newer symbol requirement. (They targeted 2.31 until bridge.17, built
on `debian:bullseye-slim`; Debian retired those packages from the
bullseye-security pool in 2026-09 so the image can no longer install its own
build dependencies, and the successor floor is Ubuntu 22.04 / jammy.)
**Alpine/musl is not supported**, and no sub-package is installed there: Go's
`-buildmode=c-shared` runtime crashes at load on musl libc — even a trivial
hello-world c-shared library segfaults, on Go 1.22 through 1.26 alike
([golang/go#13492](https://github.com/golang/go/issues/13492), a 10-year-open
upstream issue with an active fix in
[golang/go#75048](https://github.com/golang/go/issues/75048); tsgo's own CLI
works on Alpine only because it ships CGO-free static binaries, and a NAPI
bridge cannot be CGO-free). Workaround: run the typecheck/lint step in a
glibc-based image (`node:24` or `node:24-bookworm-slim`) and deploy into the
Alpine stage of your multi-stage build; `apk add gcompat` does not help.

On an unsupported platform the loader fails with a clear "unsupported platform or
missing optional dependency" error. On one with glibc, or another Unix, you can build from
source: clone the repo and run `npm run setup` (needs Go and a C compiler). That does not
help on Alpine.

---

## Troubleshooting

### No banner appears

| Check | Action |
|---|---|
| Override at workspace **root** | Monorepo: `pnpm-workspace.yaml`, not a leaf package |
| pnpm 11 | Move `package.json` → `pnpm.overrides` to `pnpm-workspace.yaml` → `overrides:` (pnpm 11 no longer reads the `pnpm` field — silently ignored) |
| `catalog:` pin | Update catalog **and** overrides |
| Stale install | `pnpm install` again; clear CI cache if needed |
| Wrong resolution | `node -e "console.log(require.resolve('typescript'))"` |

### CLI works, editor doesn't (or vice versa)

- **CLI OK, editor not:** add the [tsdk settings](#editor--tsserver-vs-code-cursor) and
  run **TypeScript: Select TypeScript Version → Use Workspace Version**. The override
  alone is not enough for the editor.
- **Editor OK, CLI not:** check `require.resolve('typescript')` — should point at TNB.
  Reinstall after changing overrides.

### Type errors differ from stock

Expected — the checker's behavior is TypeScript 7.1.2's, not stock 6.0.3's, so output
can differ from stock (see [Behavior and differences from
tsgo](#behavior-and-differences-from-tsgo)). What **is** a bug: output that
differs from tsgo itself — file an issue with a minimal repro.

### Missing native bridge

"bridge shared library not found" → see [Platform support](#platform-support) (build
from source, or use a `link:` install built with `npm run setup`).

"bridge.node was built for typescript-native-bridge X, this bundle is Y" → the loaded
native bridge comes from another release (typically a stale
`@typescript-native-bridge/<platform>-<arch>` left in a package-manager store). Reinstall
so the platform package matches the main package; from a source checkout, run
`npm run build:bridge`.

### Debug a slow run

`TSGO_PROFILE=1` prints a `[tsgo-profile]` RPC/timing summary to stderr on process exit.

---

## Uninstall / rollback

Remove the `typescript` override, reinstall, confirm:

```bash
pnpm install
node -e "console.log(require.resolve('typescript'))"   # stock typescript@6.x again
```

No source changes required.

---

## FAQ

**Do I need to change my code?** No.

**Do I configure `vue-tsc` / ESLint / my editor plugin separately?** No. They import
`typescript`; one override covers them.

**Is this the same as TypeScript 7 / tsgo?** Same engine, different package. TNB pins
tsgo 7.x as its checker (the version names both, e.g. `6.0.3-tsgo.7.1.2.bridge.0`:
stock 6.0.3's API in front of TypeScript 7.1.2's checker), but keeps the classic `typescript` API and `tsserver` in front of it. `typescript@7` gives you the new tsgo
API and its own LSP instead — see [Why not just use TypeScript 7?](#why-not-just-use-typescript-7-tsgo)

**How much faster is it?** See [Performance](#performance) — biggest on `vue-tsc`-style
full-program workloads; type-aware ESLint is slower. Measure on your own repo.

---

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

This package is a derivative work of [Microsoft TypeScript](https://github.com/microsoft/TypeScript)
and [microsoft/typescript-go](https://github.com/microsoft/typescript-go).
