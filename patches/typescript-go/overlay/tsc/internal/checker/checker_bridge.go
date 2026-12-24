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

// TypeScript 7 drops an error in two cases, both while the message of another one
// is made: when the types of the message lead to it at the second level (its own
// message would say "?" for every type), and when it is a missing property or a
// type that is not iterable. Those wait in a list until the file is checked, and
// the ones that come while the list is worked off are forgotten.

// discardDeferredDiagnostics works off the forgotten ones. What they report counts
// as discarded, except for an error without a file: a missing global type is found
// once, and no check of a file would bring it back.
func (c *Checker) discardDeferredDiagnostics(from int) {
	c.discarding = true
	for i := from; i < len(c.deferredDiagnosticCallbacks); i++ {
		c.deferredDiagnosticCallbacks[i]()
	}
	c.discarding = false
}

// recordDiscarded remembers an error that is not reported.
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
// then. A new checker has nothing cached, so a file has at least every error that
// TypeScript 7 finds when a new checker checks it, whatever this one saw before.
// An error that the new checker discards itself stays unreported, as in tsc.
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
	if len(lost) == 0 {
		return
	}
	other, _ := NewChecker(c.program, nil)
	other.checkSourceFile(ctx, file, false /*checkUnused*/)
	c.wasCanceled = other.wasCanceled
	for _, diagnostic := range core.Filter(other.diagnostics.GetDiagnosticsForFile(file), isIn(lost)) {
		c.diagnostics.Add(diagnostic)
	}
}
