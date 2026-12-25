package autoimport

import (
	"github.com/microsoft/TypeScript/tsc/internal/compiler"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsutil"
	"github.com/zeebo/xxh3"
)

// sameSpecifierPreferences reports whether the specifiers computed with one set
// of preferences (Registry.specifierCache) are those of the other.
func sameSpecifierPreferences(a, b lsutil.UserPreferences) bool {
	return a.ImportModuleSpecifierPreference == b.ImportModuleSpecifierPreference &&
		a.ImportModuleSpecifierEnding == b.ImportModuleSpecifierEnding &&
		core.UnorderedEqual(a.AutoImportSpecifierExcludeRegexes, b.AutoImportSpecifierExcludeRegexes)
}

// markFilesOfProgram marks the files that differ between program and what the
// bucket was built from: edited, added or removed. It should only be called
// within a Change call on the dirty map, and only for project buckets.
func (b *RegistryBucket) markFilesOfProgram(program *compiler.Program) {
	b.state.program = program
	if b.files == nil {
		return // not built yet
	}
	b.state.dirtyFile = ""
	b.state.multipleFilesDirty = false
	known := 0
	for _, file := range program.GetSourceFiles() {
		if file.IsContentMapperSupplemental() {
			continue // comes from the text of its canonical file
		}
		hash, ok := b.files[file.PathKey()]
		if ok {
			known++
			if hash == file.Hash || hash == (xxh3.Uint128{}) {
				continue
			}
		} else if file.FileName().ContainsLowercaseDirectorySequence("/node_modules/") || isIgnoredFile(program, file) {
			continue
		}
		b.markProjectFileDirty(file.PathKey())
		if b.state.multipleFilesDirty {
			return
		}
	}
	if known == len(b.files) {
		return
	}
	for path, hash := range b.files {
		if hash != (xxh3.Uint128{}) && program.GetSourceFileByPath(path) == nil {
			b.markProjectFileDirty(path)
		}
	}
}
