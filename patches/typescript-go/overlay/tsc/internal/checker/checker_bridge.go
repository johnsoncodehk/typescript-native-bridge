package checker

// TNB additions to package checker, kept out of checker.go so its in-place patch
// carries only edits to upstream code.

import (
	"context"
	"slices"

	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/core"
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

// recordDiscarded keeps an error that was found while a type was printed for the
// message of an error that was itself found while a type was printed. Its own
// message says "?" for every type, so TypeScript 7 does not report it.
func (c *Checker) recordDiscarded(diagnostic *ast.Diagnostic) {
	if file := diagnostic.File(); file != nil {
		if c.discardedDiagnostics == nil {
			c.discardedDiagnostics = make(map[*ast.SourceFile][]*ast.Diagnostic)
		}
		c.discardedDiagnostics[file] = append(c.discardedDiagnostics[file], diagnostic)
	}
}

// recoverDiscarded reports the discarded errors of a checked file that its check
// did not find again. It does not when the type they were found for is cached by
// then, so without this the errors of a file depend on the files that the checker
// saw before, and on the order of its own statements. A new checker has nothing
// cached. It begins with the statements and class members of the lost errors, so
// it does not come to them while it prints a type.
//
// Ledger(tsgo-errors-while-printing) — README behavior table row.
func (c *Checker) recoverDiscarded(ctx context.Context, file *ast.SourceFile) {
	discarded := c.discardedDiagnostics[file]
	if len(discarded) == 0 || c.wasCanceled {
		return
	}
	delete(c.discardedDiagnostics, file)
	isIn := func(list []*ast.Diagnostic) func(*ast.Diagnostic) bool {
		return func(a *ast.Diagnostic) bool {
			return slices.ContainsFunc(list, func(b *ast.Diagnostic) bool { return a.Loc() == b.Loc() && a.Code() == b.Code() })
		}
	}
	lost := slices.DeleteFunc(discarded, isIn(c.diagnostics.GetDiagnosticsForFile(file)))
	for len(lost) > 0 {
		other, _ := NewChecker(c.program, nil)
		other.ctx = ctx
		for _, diagnostic := range lost {
			other.checkSourceElement(ast.FindAncestor(ast.GetNodeAtPosition(file, diagnostic.Pos(), false /*includeJSDoc*/), func(node *ast.Node) bool {
				return ast.IsStatement(node) || ast.IsClassElement(node)
			}))
			other.checkDeferredNodes(file)
		}
		if other.isCanceled() {
			c.wasCanceled = true
			return
		}
		found := other.diagnostics.GetDiagnosticsForFile(file)
		for _, diagnostic := range core.Filter(found, isIn(lost)) {
			c.diagnostics.Add(diagnostic)
		}
		// One of the others can be lost again while the ones before it are checked.
		// The first cannot.
		lost = slices.DeleteFunc(lost[1:], isIn(found))
	}
}
