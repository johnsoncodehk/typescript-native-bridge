package checker

// TNB additions to package checker, kept out of checker.go so its in-place patch
// carries only edits to upstream code.

import (
	"slices"
	"sync"

	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/collections"
)

// resolvedPropertiesCache is a program-level memo for the member list of a
// union/intersection type. Checkers are pooled by lifetime (diagnostics, query,
// API) and each owns its own type store, so the per-type resolvedProperties
// field on UnionOrIntersectionType is recomputed once per checker lifetime.
// Only results whose symbols are all real declaration symbols (no
// SymbolFlagsTransient) are shared: synthetic union/intersection properties
// carry per-checker valueSymbolLinks (containingType, resolvedType) and must
// never cross a checker boundary.
type ResolvedPropertiesCache struct {
	mu    sync.Mutex
	items map[CacheHashKey][]*ast.Symbol
}

func (m *ResolvedPropertiesCache) load(key CacheHashKey) []*ast.Symbol {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.items[key]
}

func (m *ResolvedPropertiesCache) storeIfShareable(key CacheHashKey, props []*ast.Symbol) {
	if !resolvedPropertiesShareable(props) {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.items == nil {
		m.items = make(map[CacheHashKey][]*ast.Symbol)
	}
	m.items[key] = props
}

// resolvedPropertiesShareable reports whether every symbol is a real
// declaration symbol (safe to reuse across checkers). Synthetic
// union/intersection properties are marked SymbolFlagsTransient and hold
// per-checker valueSymbolLinks.
func resolvedPropertiesShareable(props []*ast.Symbol) bool {
	for _, prop := range props {
		if prop.Flags()&ast.SymbolFlagsTransient != 0 {
			return false
		}
	}
	return true
}

type resolvedPropertiesCacheProvider interface {
	GetResolvedPropertiesCache() *ResolvedPropertiesCache
}

func (c *Checker) getResolvedPropertiesCache() *ResolvedPropertiesCache {
	if provider, ok := c.program.(resolvedPropertiesCacheProvider); ok {
		return provider.GetResolvedPropertiesCache()
	}
	return nil
}

// resolvedPropertiesProgramKey returns a cross-checker-stable key for a
// union/intersection type whose constituents are all plain binder symbols
// (non-generic named types). The second result is false when no stable key
// exists, in which case the result must stay in the per-checker memo.
func (c *Checker) resolvedPropertiesProgramKey(t *Type) (CacheHashKey, bool) {
	d := t.AsUnionOrIntersectionType()
	var b keyBuilder
	if t.flags&TypeFlagsIntersection != 0 {
		b.writeByte('&')
	} else {
		b.writeByte('|')
	}
	for _, current := range d.types {
		if current.symbol == nil || current.symbol.Flags()&ast.SymbolFlagsTransient != 0 {
			return CacheHashKey{}, false
		}
		// A constituent whose identity is not fully captured by its declaration
		// symbol (a generic instantiation, mapped type, or other instantiated
		// type) cannot be keyed stably across checkers: distinct instantiations
		// share one symbol and would collide in the program-level cache, serving
		// the wrong member list (e.g. `Partial<{}>` vs `Partial<{ x: string }>`).
		if current.objectFlags&(ObjectFlagsReference|ObjectFlagsMapped|ObjectFlagsInstantiated) != 0 {
			return CacheHashKey{}, false
		}
		b.writeSymbol(current.symbol)
	}
	return b.hash(), true
}

func (c *Checker) computePropertiesOfUnionOrIntersectionType(t *Type, d *UnionOrIntersectionType) []*ast.Symbol {
	var checked collections.Set[string]
	props := []*ast.Symbol{}
	types := d.types
	if t.flags&TypeFlagsUnion != 0 {
		// Find the constituent type of the union with the fewest properties and no index signature. This type will be used
		// as the representative for checking properties of the union, as all properties must be present in all constituent types.
		var smallestType *Type
		var smallestPropertyCount int
		for _, current := range d.types {
			if len(c.getIndexInfosOfType(current)) == 0 {
				if count := c.getPropertyCountOfType(current); smallestType == nil || count < smallestPropertyCount {
					smallestType = current
					smallestPropertyCount = count
					if count == 0 {
						break
					}
				}
			}
		}
		if smallestType != nil {
			types = []*Type{smallestType}
		}
	}
	for _, current := range types {
		for _, prop := range c.getPropertiesOfType(current) {
			if !checked.Has(prop.Name()) {
				checked.Add(prop.Name())
				combinedProp := c.getPropertyOfUnionOrIntersectionType(t, prop.Name(), t.flags&TypeFlagsIntersection != 0 /*skipObjectFunctionPropertyAugment*/)
				if combinedProp != nil {
					props = append(props, combinedProp)
				}
			}
		}
	}
	return props
}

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
