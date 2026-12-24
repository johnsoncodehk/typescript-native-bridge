package checker

// TNB additions to package checker, kept out of checker.go so its in-place patch
// carries only edits to upstream code.

import (
	"slices"

	"github.com/microsoft/TypeScript/tsc/internal/ast"
)

// ThisType returns the polymorphic this-type of a class/interface or tuple
// target (stock InterfaceType.thisType); nil for other type kinds. Gate on
// the type kind (its data shape), not objectFlags: a reference re-created from a tuple's
// objectFlags carries the Tuple flag while its data stays *TypeReference
// (issues #69/#70), and stock keeps such references field-less.
func (t *Type) ThisType() *Type {
	if iface := t.AsInterfaceType(); iface != nil {
		return iface.thisType
	}
	return nil
}

// An error without a file (`Cannot find global type 'Disposable'`) is found
// either while the checker is created or by the check of the first file that
// needs the type. Every checker finds the first kind, so they are the
// program's; the second kind belongs to that file's diagnostics. Both are kept
// where they are found: the errors a checker has at some later moment depend on
// what it was asked before.

// InitialGlobals returns the errors without a file that every checker of the
// program has as soon as it is created.
func (c *Checker) InitialGlobals() []*ast.Diagnostic {
	return c.initialGlobals
}

// GlobalsFoundInFile returns the errors without a file that this checker found
// while it checked the file.
func (c *Checker) GlobalsFoundInFile(file *ast.SourceFile) []*ast.Diagnostic {
	return c.sourceFileLinks.Get(file).foundGlobals
}

// recordFoundGlobals adds what is found until the returned function runs to the
// file's links.
func (c *Checker) recordFoundGlobals(links *SourceFileLinks) func() {
	known := c.diagnostics.GetGlobalDiagnostics()
	return func() {
		for _, diagnostic := range c.diagnostics.GetGlobalDiagnostics() {
			if _, ok := slices.BinarySearchFunc(known, diagnostic, ast.CompareDiagnostics); !ok {
				links.foundGlobals = append(links.foundGlobals, diagnostic)
			}
		}
	}
}
