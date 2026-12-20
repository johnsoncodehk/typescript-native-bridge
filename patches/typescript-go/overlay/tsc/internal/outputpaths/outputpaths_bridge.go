package outputpaths

import "github.com/microsoft/TypeScript/tsc/internal/tspath"

// Ledger(tsgo-extra-file-extensions) — README behavior table row.
// A source file only reaches emit with a non-script extension through a
// host-registered extraFileExtensions entry; stock names its declaration
// file.ext.d.ts (getDeclarationEmitExtensionForPath answers .d.ts for every
// extension but .mts/.cts/.json). tsgo's .d.ext.ts is the arbitrary-extension
// declaration a module import looks up, not an emit target.
func declarationEmitExtensionForPath(path string) string {
	if tspath.HasTSFileExtension(path) || tspath.HasJSFileExtension(path) || tspath.HasJSONFileExtension(path) {
		return tspath.GetDeclarationEmitExtensionForPath(path)
	}
	return tspath.ExtensionDts
}

// Ledger(tsgo-extra-file-extensions) — README behavior table row.
// The output names a project reference redirects to (and module specifiers
// point at) must be the files the emitter writes, which append the output
// extension after RemoveFileExtension. tspath.ChangeExtension agrees for every
// script and JSON input but returns a path whose extension it does not know
// unchanged, so a registered extra-extension source named itself as its own
// output: the referencing program redirected `Comp.vue` to itself and reported
// TS6305 (issue #86). runTsc patches stock's changeExtension to the same
// append for the extensions it registers.
func changeToOutputExtension(path string, extension string) string {
	return tspath.RemoveFileExtension(path) + extension
}
