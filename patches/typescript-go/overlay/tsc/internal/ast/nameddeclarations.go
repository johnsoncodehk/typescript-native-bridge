package ast

import "github.com/microsoft/TypeScript/tsc/internal/core"

// NamedDeclarations are the declarations in a file that have the same name.
type NamedDeclarations struct {
	Name  string
	Nodes []*Node
}

// GetNamedDeclarations mirrors Strada's SourceFile.getNamedDeclarations: which
// declarations it has and in which order. GetDeclarationMap has fewer of them
// (no `export { a }`, no `import a from`) and no order.
func (node *SourceFile) GetNamedDeclarations() []NamedDeclarations {
	node.declarationMapMu.Lock()
	defer node.declarationMapMu.Unlock()
	if node.namedDeclarations == nil {
		node.namedDeclarations = node.computeNamedDeclarations()
	}
	return node.namedDeclarations
}

func (node *SourceFile) computeNamedDeclarations() []NamedDeclarations {
	result := []NamedDeclarations{}
	places := make(map[string]int)
	declarationsOf := func(name string) *[]*Node {
		place, ok := places[name]
		if !ok {
			place = len(result)
			places[name] = place
			result = append(result, NamedDeclarations{Name: name})
		}
		return &result[place].Nodes
	}
	add := func(declaration *Node, name string) {
		if name != "" {
			declarations := declarationsOf(name)
			*declarations = append(*declarations, declaration)
		}
	}

	var visit func(*Node) bool
	visitSpecifiers := func(elements []*Node) {
		for _, element := range elements {
			visit(element)
		}
	}
	visit = func(node *Node) bool {
		if node.Flags&NodeFlagsReparsed != 0 {
			// The types of a JSDoc comment are no children in Strada. A cast has the expression in it.
			if IsAsExpression(node) || IsSatisfiesExpression(node) {
				visit(node.Expression())
			}
			return false
		}
		switch node.Kind {
		case KindFunctionDeclaration, KindFunctionExpression, KindMethodDeclaration, KindMethodSignature:
			if name := GetDeclarationName(node); name != "" {
				declarations := declarationsOf(name)
				// The signatures of a function are one declaration: the one with the body, or the first.
				if last := core.LastOrNil(*declarations); last != nil && node.Parent == last.Parent && node.Symbol() == last.Symbol() {
					if node.Body() != nil && last.Body() == nil {
						(*declarations)[len(*declarations)-1] = node
					}
				} else {
					*declarations = append(*declarations, node)
				}
			}
			node.ForEachChild(visit)
		case KindClassDeclaration, KindClassExpression, KindInterfaceDeclaration, KindTypeAliasDeclaration, KindEnumDeclaration, KindModuleDeclaration,
			KindImportEqualsDeclaration, KindExportSpecifier, KindImportSpecifier, KindNamespaceImport, KindGetAccessor, KindSetAccessor:
			add(node, GetDeclarationName(node))
			node.ForEachChild(visit)
		case KindParameter, KindVariableDeclaration, KindBindingElement:
			if node.Kind == KindParameter && !HasSyntacticModifier(node, ModifierFlagsParameterPropertyModifier) {
				break
			}
			if name := node.Name(); name != nil && IsBindingPattern(name) {
				name.ForEachChild(visit)
				break
			}
			if node.Initializer() != nil {
				visit(node.Initializer())
			}
			add(node, GetDeclarationName(node))
		case KindEnumMember, KindPropertyDeclaration, KindPropertySignature:
			add(node, GetDeclarationName(node))
		case KindExportDeclaration:
			if clause := node.AsExportDeclaration().ExportClause; clause != nil && IsNamedExports(clause) {
				visitSpecifiers(clause.Elements())
			}
		case KindImportDeclaration:
			if clause := node.AsImportDeclaration().ImportClause; clause != nil {
				if name := clause.Name(); name != nil {
					add(name, name.Text())
				}
				if bindings := clause.AsImportClause().NamedBindings; bindings != nil {
					if IsNamespaceImport(bindings) {
						add(bindings, GetDeclarationName(bindings))
					} else {
						visitSpecifiers(bindings.Elements())
					}
				}
			}
		case KindBinaryExpression:
			if name := getAssignedPropertyName(node); name != nil {
				add(node, name.Text())
			}
			node.ForEachChild(visit)
		default:
			node.ForEachChild(visit)
		}
		return false
	}
	node.ForEachChild(visit)
	return result
}

// getAssignedPropertyName returns the name of an assignment that is a declaration
// in Strada: one to a property of something with a name, `F.x`, `F[0].x`, and in
// JavaScript also to one of `this`, `exports` and a prototype.
func getAssignedPropertyName(node *Node) *Node {
	left := node.AsBinaryExpression().Left
	value := GetRightMostAssignedExpression(node)
	if node.AsBinaryExpression().OperatorToken.Kind != KindEqualsToken || !IsAccessExpression(left) || IsVoidZero(value) || IsModuleExportsAccessExpression(left) {
		return nil
	}
	name, object := GetElementOrPropertyAccessName(left), left.Expression()
	if object.Kind == KindThisKeyword {
		if !IsInJSFile(node) {
			return nil
		}
		if IsPropertyAccessExpression(left) {
			return left.Name() // also #x
		}
		return name
	}
	if name == nil || !IsBindableStaticNameExpression(object, true /*excludeThisKeyword*/) || name.Text() == "prototype" && IsObjectLiteralExpression(value) {
		return nil
	}
	if !IsInJSFile(node) && (IsPrototypeAccess(object) || IsAccessOfExports(left)) {
		return nil
	}
	return name
}

// IsAccessOfExports says whether an access starts with `exports.x` or `module.exports`.
func IsAccessOfExports(access *Node) bool {
	for IsAccessExpression(access.Expression()) {
		access = access.Expression()
	}
	return IsExportsIdentifier(access.Expression()) || IsModuleExportsAccessExpression(access)
}
