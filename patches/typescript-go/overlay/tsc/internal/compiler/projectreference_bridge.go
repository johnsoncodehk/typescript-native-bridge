package compiler

import (
	"slices"
	"strings"

	"github.com/microsoft/TypeScript/tsc/internal/module"
	"github.com/microsoft/TypeScript/tsc/internal/tsoptions"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs"
)

// ResolutionHost is host as the imports of the program are resolved with it:
// what the referenced projects write is there, built or not.
func (p *Program) ResolutionHost(host module.ResolutionHost) module.ResolutionHost {
	return p.projectReferenceFileMapper.resolutionHost(host)
}

// ProjectReferencesByOutputDts maps what the referenced projects write, those
// of a reference too, to the sources.
func (p *Program) ProjectReferencesByOutputDts() map[tspath.PathKey]*tsoptions.SourceOutputAndProjectReference {
	return p.projectReferenceFileMapper.outputDtsToProjectReference
}

// outputDirectories lists the directories of the declaration files that
// referenced projects write.
func (mapper *projectReferenceFileMapper) outputDirectories(caseSensitivity tspath.CaseSensitivity) map[tspath.PathKey]vfs.Entries {
	directories := make(map[tspath.PathKey]vfs.Entries)
	for _, reference := range mapper.outputDtsToProjectReference {
		directory := reference.OutputDts.Directory()
		entries, known := directories[caseSensitivity.PathKey(directory.AsPath())]
		entries.Files = append(entries.Files, reference.OutputDts.BaseName())
		directories[caseSensitivity.PathKey(directory.AsPath())] = entries
		for !known && directory.AsPath().Directory() != directory {
			parent := directory.AsPath().Directory()
			entries, known = directories[caseSensitivity.PathKey(parent.AsPath())]
			entries.Directories = append(entries.Directories, directory.BaseName())
			directories[caseSensitivity.PathKey(parent.AsPath())] = entries
			directory = parent
		}
	}
	return directories
}

// accessibleEntriesUsingSource lists a directory with what referenced projects
// write there. The entry points of a package need it, for `exports` with a
// wildcard; imports are resolved without a listing.
func (fs *projectReferenceDtsFakingVfs) accessibleEntriesUsingSource(directory tspath.RootedDirectoryPath) vfs.Entries {
	entries := fs.host.FS().GetAccessibleEntries(directory)
	path := directory.AsPath()
	if link := module.NodeModulePackageRootForDirectory(directory); link != "" {
		path = fs.host.FS().Realpath(link.AsPath()) + tspath.RootedPath(strings.TrimPrefix(directory.AsString(), link.AsString()))
	}
	if written, ok := fs.outputDirectories()[fs.pathKey(path)]; ok {
		entries.Files = withNames(entries.Files, written.Files)
		entries.Directories = withNames(entries.Directories, written.Directories)
	}
	return entries
}

func withNames(names, more []string) []string {
	names = slices.Concat(names, more)
	slices.Sort(names)
	return slices.Compact(names)
}
