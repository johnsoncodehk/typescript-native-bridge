package autoimport

// Ledger(tsgo-autoimport-inprogram-gate) — README behavior table row.
// InProgram reports whether the program has the file the export was found in
// (stock's main-path coverage for program-imported packages). A module that is
// declared by name (`declare module "fs"`) has no file of its own.
func (v *View) InProgram(export *Export) bool {
	return v.program.GetSourceFileByPath(export.Path) != nil
}
