package autoimport

import "github.com/microsoft/TypeScript/tsc/internal/tspath"

// Ledger(tsgo-autoimport-inprogram-gate) — README behavior table row.
// inProgram reports whether fileName is one of the program's own source files
// (stock's main-path coverage for program-imported packages).
func (v *View) inProgram(fileName tspath.RootedFilePath) bool {
	return fileName != "" && v.program.GetSourceFile(fileName) != nil
}
