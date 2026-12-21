package outputpaths

import "github.com/microsoft/TypeScript/tsc/internal/tspath"

// Ledger(tsgo-extra-file-extensions) — README behavior table row.
// The output names a project reference redirects to (and module specifiers
// point at) must be the files the emitter writes, which append the output
// extension after RemoveFileExtension. ChangeExtension agrees for every
// script and JSON input but returns a path whose extension it does not know
// unchanged, so a registered extra-extension source named itself as its own
// output: the referencing program redirected `Comp.vue` to itself and reported
// TS6305 (issue #86). runTsc patches stock's changeExtension to the same
// append for the extensions it registers.
func changeToOutputExtension(path tspath.RootedFilePath, extension string) tspath.RootedFilePath {
	return path.RemoveFileExtension().AppendSuffix(extension)
}
