package ls

import "github.com/microsoft/TypeScript/tsc/internal/ast"

// getNodeKind mirrors Strada's getNodeKind for declarations and for what they are in.
func getNodeKind(node *ast.Node) string {
	switch node.Kind {
	case ast.KindSourceFile:
		if ast.IsExternalModule(node.AsSourceFile()) {
			return "module"
		}
		return "script"
	case ast.KindModuleDeclaration:
		return "module"
	case ast.KindClassDeclaration, ast.KindClassExpression:
		return "class"
	case ast.KindInterfaceDeclaration:
		return "interface"
	case ast.KindTypeAliasDeclaration:
		return "type"
	case ast.KindEnumDeclaration:
		return "enum"
	case ast.KindVariableDeclaration, ast.KindBindingElement:
		if root := ast.GetRootDeclaration(node); ast.IsVarConst(root) {
			return "const"
		} else if ast.IsLet(root) {
			return "let"
		}
		return "var"
	case ast.KindArrowFunction, ast.KindFunctionDeclaration, ast.KindFunctionExpression:
		return "function"
	case ast.KindGetAccessor:
		return "getter"
	case ast.KindSetAccessor:
		return "setter"
	case ast.KindMethodDeclaration, ast.KindMethodSignature:
		return "method"
	case ast.KindClassStaticBlockDeclaration:
		return "constructor"
	case ast.KindPropertyDeclaration, ast.KindPropertySignature, ast.KindParameter:
		return "property"
	case ast.KindEnumMember:
		return "enum member"
	case ast.KindImportEqualsDeclaration, ast.KindImportSpecifier, ast.KindExportSpecifier, ast.KindNamespaceImport, ast.KindIdentifier:
		return "alias"
	}
	return ""
}
