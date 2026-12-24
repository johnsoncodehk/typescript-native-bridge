package checker

// TNB additions to package checker, kept out of checker.go so its in-place patch
// carries only edits to upstream code.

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
