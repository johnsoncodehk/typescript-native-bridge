package project

// TNB additions to package project, kept out of project.go so its in-place
// patch carries only edits to upstream code.

import (
	"slices"

	"github.com/microsoft/typescript-go/internal/tspath"
)

// LookupLocations returns what the build of this project's program probed
// without the program holding it — failed module and type-reference lookups,
// package.json reads — and the directories the build found missing. They are
// what markFilesChanged keys on: a changed or deleted path dirties the project
// when SeenFile holds it, a created one also when a missing directory is its
// ancestor. A bridge host that has no LSP file watching (createWatchProgram,
// tsserver) watches them so the events that dirty the project reach Go.
func (p *Project) LookupLocations() (files []string, missingDirectories []string) {
	if p.host == nil {
		return nil, nil
	}
	fs := p.host.sourceFS
	if fs.seenFiles != nil {
		fs.seenFiles.Range(func(path tspath.Path) bool {
			if p.Program == nil || p.Program.GetSourceFileByPath(path) == nil {
				files = append(files, string(path))
			}
			return true
		})
	}
	if fs.missingDirectories != nil {
		fs.missingDirectories.Range(func(path tspath.Path) bool {
			missingDirectories = append(missingDirectories, string(path))
			return true
		})
	}
	slices.Sort(files)
	slices.Sort(missingDirectories)
	return files, missingDirectories
}
