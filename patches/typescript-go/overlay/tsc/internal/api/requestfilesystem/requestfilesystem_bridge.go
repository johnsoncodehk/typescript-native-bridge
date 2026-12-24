package requestfilesystem

// TNB additions to package requestfilesystem, kept out of requestfilesystem.go
// so its in-place patch carries only edits to upstream code.

import (
	"fmt"

	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
)

// setScriptKinds gives the files of the request their kinds. A kind belongs to
// a text of the same request: one without the other is an error, so a later
// request cannot leave a file with the kind of an earlier text.
func (s *requestFileSystem) setScriptKinds(scriptKinds map[string]core.ScriptKind) error {
	for fileName, kind := range scriptKinds {
		switch kind {
		case core.ScriptKindJS, core.ScriptKindJSX, core.ScriptKindTS, core.ScriptKindTSX, core.ScriptKindJSON:
		default:
			return fmt.Errorf("request filesystem file %q: unsupported script kind %d", fileName, kind)
		}
		node, _ := s.paths.lookup(s.caseSensitivity.PathKey(tspath.RootedFilePathFromPath(s.toAbsolutePath(fileName)).AsPath()))
		if node == nil {
			return fmt.Errorf("request filesystem has a script kind but no text for %q", fileName)
		}
		file, ok := node.entry.(*requestFile)
		if !ok {
			return fmt.Errorf("request filesystem has a script kind but no text for %q", fileName)
		}
		file.kind = kind
	}
	return nil
}
