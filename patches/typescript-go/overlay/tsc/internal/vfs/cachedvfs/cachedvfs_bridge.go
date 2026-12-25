package cachedvfs

// TNB additions to package cachedvfs, kept out of cachedvfs.go.

import (
	"slices"

	"github.com/microsoft/TypeScript/tsc/internal/collections"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs"
	"github.com/zeebo/xxh3"
)

// KnownFileExists is the answer that FileExists has given for the name; ok is
// false if nobody asked.
func (fsys *FS) KnownFileExists(path tspath.RootedFilePath) (exists, ok bool) {
	return fsys.fileExistsCache.Load(path)
}

// KnownRealpath is the answer that Realpath has given for the name; ok is false
// if nobody asked.
func (fsys *FS) KnownRealpath(path tspath.RootedPath) (realpath tspath.RootedPath, ok bool) {
	return fsys.realpathCache.Load(path)
}

// NoteFileExists gives the answer to FileExists for the name, where the caller has
// found it out by another question.
func (fsys *FS) NoteFileExists(path tspath.RootedFilePath, exists bool) {
	if fsys.enabled.Load() {
		fsys.fileExistsCache.Store(path, exists)
	}
}

// Answered is a file system that goes on with the answers of an FS and asks the one
// below for the rest. A program looks up thousands of names, most of them of files
// that are not there, and a client can have one closed program for each file of its
// project: so this has eight bytes for a name, where the cache takes about 200.
type Answered struct {
	vfs.FS
	files, directories, realpaths yesOrNo
	// links are the real paths that are not the path asked for.
	links   map[tspath.RootedPath]tspath.RootedPath
	entries map[tspath.RootedDirectoryPath]vfs.Entries
	stats   map[tspath.RootedPath]vfs.FileInfo
}

// Answered returns the answers so far, over the file system that this one is a cache of.
func (fsys *FS) Answered() *Answered {
	a := &Answered{
		FS:          fsys.fs,
		files:       yesOrNoOf(&fsys.fileExistsCache),
		directories: yesOrNoOf(&fsys.directoryExistsCache),
		links:       map[tspath.RootedPath]tspath.RootedPath{},
		entries:     map[tspath.RootedDirectoryPath]vfs.Entries{},
		stats:       map[tspath.RootedPath]vfs.FileInfo{},
	}
	fsys.realpathCache.Range(func(path, realpath tspath.RootedPath) bool {
		if path != realpath {
			a.links[path] = realpath
		}
		a.realpaths = append(a.realpaths, keyOf(path, path == realpath))
		return true
	})
	slices.Sort(a.realpaths)
	fsys.getAccessibleEntriesCache.Range(func(path tspath.RootedDirectoryPath, entries vfs.Entries) bool {
		a.entries[path] = entries
		return true
	})
	fsys.statCache.Range(func(path tspath.RootedPath, info vfs.FileInfo) bool {
		a.stats[path] = info
		return true
	})
	return a
}

func (a *Answered) FileExists(path tspath.RootedFilePath) bool {
	if exists, ok := answerOf(a.files, path); ok {
		return exists
	}
	return a.FS.FileExists(path)
}

func (a *Answered) DirectoryExists(path tspath.RootedDirectoryPath) bool {
	if exists, ok := answerOf(a.directories, path); ok {
		return exists
	}
	return a.FS.DirectoryExists(path)
}

func (a *Answered) Realpath(path tspath.RootedPath) tspath.RootedPath {
	if isItself, ok := answerOf(a.realpaths, path); !ok {
		return a.FS.Realpath(path)
	} else if isItself {
		return path
	}
	return a.links[path]
}

func (a *Answered) GetAccessibleEntries(path tspath.RootedDirectoryPath) vfs.Entries {
	if entries, ok := a.entries[path]; ok {
		return entries
	}
	return a.FS.GetAccessibleEntries(path)
}

func (a *Answered) Stat(path tspath.RootedPath) vfs.FileInfo {
	if info, ok := a.stats[path]; ok {
		return info
	}
	return a.FS.Stat(path)
}

// yesOrNo are answers in order: the hash of the name, with the answer in its last bit.
type yesOrNo []uint64

func keyOf[P ~string](path P, answer bool) uint64 {
	key := xxh3.HashString(string(path)) &^ 1
	if answer {
		key |= 1
	}
	return key
}

func yesOrNoOf[P ~string](cache *collections.SyncMap[P, bool]) (answers yesOrNo) {
	cache.Range(func(path P, answer bool) bool {
		answers = append(answers, keyOf(path, answer))
		return true
	})
	slices.Sort(answers)
	return slices.Clip(answers)
}

func answerOf[P ~string](answers yesOrNo, path P) (answer, ok bool) {
	key := keyOf(path, false)
	i, _ := slices.BinarySearch(answers, key)
	if i == len(answers) || answers[i]&^1 != key {
		return false, false
	}
	return answers[i]&1 == 1, true
}
