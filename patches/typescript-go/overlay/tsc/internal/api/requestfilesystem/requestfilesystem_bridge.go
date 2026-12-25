package requestfilesystem

// TNB additions to package requestfilesystem, kept out of requestfilesystem.go
// so its in-place patch carries only edits to upstream code.

import (
	"fmt"
	"maps"
	"strings"

	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/project"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs"
)

// RequestFileEdit puts other text in the place of a range, in UTF-16 code units.
type RequestFileEdit struct {
	Start   int    `json:"start"`
	Length  int    `json:"length"`
	NewText string `json:"newText"`
}

// WithEdits returns the layer with the texts that its edits make, of those that the
// updated snapshot has from the client, in base. An empty edit is also for a text that
// the snapshot has read from disk, in contents: it is the layer's from then on.
func (r *RequestFileSystem) WithEdits(base vfs.FS, contents vfs.FS, currentDirectory tspath.RootedDirectoryPath) (*RequestFileSystem, error) {
	if len(r.Edits) == 0 {
		return r, nil
	}
	result := *r
	result.Files = make(map[string]string, len(r.Files)+len(r.Edits))
	maps.Copy(result.Files, r.Files)
	previous := getRequestFileSystem(base)
	textOf := func(fileName tspath.RootedFilePath, edit RequestFileEdit) (string, bool) {
		if previous != nil {
			if node, _ := previous.paths.lookup(previous.caseSensitivity.PathKey(fileName.AsPath())); node != nil {
				if file, ok := node.entry.(*requestFile); ok {
					return file.content, true
				}
			}
		}
		if edit != (RequestFileEdit{}) {
			return "", false
		}
		return contents.ReadFile(fileName)
	}
	for fileName, edit := range r.Edits {
		text, ok := textOf(tspath.ToRootedFilePath(fileName, currentDirectory), edit)
		if !ok {
			return nil, fmt.Errorf("request filesystem has an edit for %q, but no text that it is of", fileName)
		}
		edited, err := spliceUTF16(text, edit.Start, edit.Length, edit.NewText)
		if err != nil {
			return nil, fmt.Errorf("request filesystem edit of %q: %w", fileName, err)
		}
		result.Files[fileName] = edited
	}
	return &result, nil
}

// newRequestFile keeps the copy of the text that the snapshots will read: a
// client that keeps the programs of its edits has each text once.
func newRequestFile(fileName tspath.RootedFilePath, content string) *requestFile {
	text := project.SharedText(content)
	return &requestFile{fileName: fileName, content: text.Text, text: text}
}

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

// setRealpathsOfHost: see RequestFileSystem.RealpathsOfHost. A directory that the request lists is its own.
func (node *requestPathNode) setRealpathsOfHost() {
	switch entry := node.entry.(type) {
	case *requestFile:
		entry.realpathOfHost = true
	case *requestDirectory:
		entry.realpathOfHost = entry.listing == nil
	}
	for _, child := range node.children {
		child.setRealpathsOfHost()
	}
}

func (s requestFileSystem) hasRealpathOfHost(lookup requestPathLookup) bool {
	if s.kind != KindLayer || s.base == nil || s.blocksFallback(lookup.path) {
		return false
	}
	switch entry := lookup.info.(type) {
	case *requestFile:
		return entry.realpathOfHost
	case *requestDirectory:
		return entry.realpathOfHost
	}
	return false
}

// spliceUTF16 applies one edit in UTF-16 code units (stock ScriptInfo's
// native domain) to a Go string. Byte offsets are resolved with a single
// rune walk per boundary — astral characters count as two units.
func spliceUTF16(text string, start, deleteLength int, insert string) (string, error) {
	if start < 0 || deleteLength < 0 {
		return "", fmt.Errorf("negative start/deleteLength (%d/%d)", start, deleteLength)
	}
	if deleteLength == 0 && insert == "" {
		return text, nil
	}
	startByte, ok := utf16UnitOffsetToByteOffset(text, start)
	if !ok {
		return "", fmt.Errorf("no character of the text starts at %d", start)
	}
	endByte, ok := utf16UnitOffsetToByteOffset(text[startByte:], deleteLength)
	if !ok {
		return "", fmt.Errorf("no character of the text ends at %d", start+deleteLength)
	}
	var b strings.Builder
	b.Grow(len(text) - endByte + len(insert))
	b.WriteString(text[:startByte])
	b.WriteString(insert)
	b.WriteString(text[startByte+endByte:])
	return b.String(), nil
}

// utf16UnitOffsetToByteOffset converts a UTF-16 code-unit offset to a byte
// offset; ok=false when the text has fewer units, or a character has units on
// both sides of the offset (the client sends whole characters).
func utf16UnitOffsetToByteOffset(s string, units int) (int, bool) {
	if units == 0 {
		return 0, true
	}
	u := 0
	for i, r := range s {
		if u >= units {
			return i, u == units
		}
		if r > 0xFFFF {
			u += 2
		} else {
			u++
		}
	}
	if u == units {
		return len(s), true
	}
	return 0, false
}
