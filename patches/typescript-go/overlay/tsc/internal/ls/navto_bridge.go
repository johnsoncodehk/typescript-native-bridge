package ls

// "Go to symbol" (navto) for the NAPI bridge. What a name has to do with the
// text that is searched for is up to Strada's patternMatcher.ts, as is the order
// of the names, so the client asks twice: for the names, and for the declarations
// of the first ones that match.

import (
	"context"
	"slices"
	"strings"
	"unicode"

	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/astnav"
	"github.com/microsoft/TypeScript/tsc/internal/checker"
	"github.com/microsoft/TypeScript/tsc/internal/collections"
	"github.com/microsoft/TypeScript/tsc/internal/compiler"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsutil"
)

// NavigateToScope says which files of a program are searched: one, or all but
// those that are excluded.
type NavigateToScope struct {
	Program                 *compiler.Program
	File                    *ast.SourceFile
	ExcludeDeclarationFiles bool
	ExcludeLibraryFiles     bool
}

func (s NavigateToScope) files() []*ast.SourceFile {
	files := s.Program.GetSourceFiles()
	if s.File != nil {
		files = []*ast.SourceFile{s.File}
	}
	return core.Filter(files, func(file *ast.SourceFile) bool {
		return !(s.ExcludeDeclarationFiles && file.IsDeclarationFile) && !s.excludes(file)
	})
}

func (s NavigateToScope) excludes(file *ast.SourceFile) bool {
	return file != s.File && shouldExcludeFile(file, s.Program, s.ExcludeLibraryFiles)
}

// Names returns the names of declarations that can match pattern: with the
// letters of one of its words, in this order and in either case. Of the names in
// a large program few are left of these, and patternMatcher.ts matches no others.
// It takes most of what is not ASCII for letters: such a pattern leaves all names.
func (s NavigateToScope) Names(pattern string) []string {
	var words []string
	if !strings.ContainsFunc(pattern, func(r rune) bool { return r > unicode.MaxASCII }) {
		words = strings.FieldsFunc(strings.ToLower(pattern), func(r rune) bool {
			return r != '_' && r != '$' && !unicode.IsLetter(r) && !unicode.IsDigit(r)
		})
	}
	// Which signatures are those of one function is seen in their symbols.
	s.Program.BindSourceFiles()
	files := s.files()
	found := make([][]string, len(files))
	work := core.NewWorkGroup(core.WorkGroupConcurrency(false))
	for i, file := range files {
		work.Queue(func() {
			for _, declarations := range file.GetNamedDeclarations() {
				if len(words) == 0 || slices.ContainsFunc(words, func(word string) bool { return hasLetters(declarations.Name, word) }) {
					found[i] = append(found[i], declarations.Name)
				}
			}
		})
	}
	work.RunAndWait()
	var seen collections.Set[string]
	var names []string
	for _, name := range slices.Concat(found...) {
		if seen.AddIfAbsent(name) {
			names = append(names, name)
		}
	}
	return names
}

func hasLetters(name string, word string) bool {
	next := 0
	for _, r := range name {
		if unicode.ToLower(r) == rune(word[next]) {
			if next++; next == len(word) {
				return true
			}
		}
	}
	return false
}

// NavigateToItemPayload mirrors Strada's NavigateToItem without how well it matches.
type NavigateToItemPayload struct {
	Name          string
	Kind          string
	KindModifiers string
	File          *ast.SourceFile
	TextSpan      core.TextRange
	ContainerName string
	ContainerKind string
}

// Items returns the declarations of names, at most limit of them. The names of
// one group stand together, in the order of their files.
func (s NavigateToScope) Items(ctx context.Context, names [][]string, limit int) []*NavigateToItemPayload {
	groups := make(map[string]int)
	for i, group := range names {
		for _, name := range group {
			groups[name] = i
		}
	}
	type declaration struct {
		file *ast.SourceFile
		name string
		node *ast.Node
	}
	found := make([][]declaration, len(names))
	for _, file := range s.files() {
		for _, declarations := range file.GetNamedDeclarations() {
			if i, ok := groups[declarations.Name]; ok {
				for _, node := range declarations.Nodes {
					found[i] = append(found[i], declaration{file, declarations.Name, node})
				}
			}
		}
	}
	c, done := s.Program.GetTypeChecker(ctx)
	defer done()
	var items []*NavigateToItemPayload
	for _, d := range slices.Concat(found...) {
		if len(items) >= limit {
			break
		}
		if !s.keeps(c, d.node) {
			continue
		}
		item := &NavigateToItemPayload{
			Name:          d.name,
			Kind:          getNavigateToKind(d.node),
			KindModifiers: lsutil.GetNodeModifiersText(c, d.node),
			File:          d.file,
			TextSpan:      core.NewTextRange(astnav.GetStartOfNode(d.node, d.file, false /*includeJSDoc*/), d.node.End()),
		}
		if container := getContainerNode(d.node); container != nil && container.Kind != ast.KindSourceFile {
			if name := ast.GetNameOfDeclaration(container); name != nil {
				item.ContainerKind = getNodeKind(container)
				if ast.IsPropertyName(name) && !ast.IsComputedPropertyName(name) {
					item.ContainerName = name.Text()
				}
			}
		}
		items = append(items, item)
	}
	return items
}

// keeps mirrors Strada's shouldKeepItem: an import is found by a name of its own.
func (s NavigateToScope) keeps(c *checker.Checker, node *ast.Node) bool {
	if !ast.IsImportSpecifier(node) && !ast.IsImportEqualsDeclaration(node) {
		return true
	}
	importer := c.GetSymbolAtLocation(node.Name())
	imported := c.GetAliasedSymbol(importer)
	return importer.Name() != imported.Name() &&
		(len(imported.Declarations()) == 0 || !core.Every(imported.Declarations(), func(d *ast.Node) bool { return s.excludes(ast.GetSourceFileOfNode(d)) }))
}

// getNavigateToKind is getNodeKind with the assignments that are declarations in Strada.
func getNavigateToKind(node *ast.Node) string {
	if !ast.IsAssignmentExpression(node, true /*excludeCompoundAssignment*/) || !ast.IsAccessExpression(node.AsBinaryExpression().Left) {
		return getNodeKind(node)
	}
	left, right := node.AsBinaryExpression().Left, node.AsBinaryExpression().Right
	if ast.IsAccessOfExports(left) {
		if kind := getNavigateToKind(right); kind != "" && !ast.IsIdentifier(right) {
			return kind
		}
		return "const"
	}
	if ast.IsFunctionExpression(right) && left.Expression().Kind != ast.KindThisKeyword {
		return "method"
	}
	return "property"
}
