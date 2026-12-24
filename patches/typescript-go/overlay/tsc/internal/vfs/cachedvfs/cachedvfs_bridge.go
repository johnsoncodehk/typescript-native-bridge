package cachedvfs

// TNB additions to package cachedvfs, kept out of cachedvfs.go.

import "github.com/microsoft/TypeScript/tsc/internal/tspath"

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
