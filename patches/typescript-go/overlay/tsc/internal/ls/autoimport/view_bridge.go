package autoimport

import (
	"iter"

	"github.com/microsoft/TypeScript/tsc/internal/tspath"
)

// Paths yields every file where the export was found, in no particular order.
// More than two files can have it, and then it was merged more than once.
func (e *Export) Paths() iter.Seq[tspath.PathKey] {
	return func(yield func(tspath.PathKey) bool) {
		for found := e; found != nil; found = found.MergedWith {
			if !yield(found.Path) {
				return
			}
		}
	}
}

// Ledger(tsgo-autoimport-inprogram-gate) — README behavior table row.
// InProgram reports whether the program has the file the export was found in
// (stock's main-path coverage for program-imported packages). A module that is
// declared by name (`declare module "fs"`) has no file of its own.
func (v *View) InProgram(export *Export) bool {
	return v.program.GetSourceFileByPath(export.Path) != nil
}
