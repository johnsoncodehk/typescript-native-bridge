//go:build linux || darwin

package project

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs"
	"github.com/microsoft/TypeScript/tsc/internal/vfs/osvfs"
	"gotest.tools/v3/assert"
)

type readCountingFS struct {
	vfs.FS
	reads int
}

func (fs *readCountingFS) ReadFile(name tspath.RootedFilePath) (string, bool) {
	fs.reads++
	return fs.FS.ReadFile(name)
}

// What a package manager does to a file: it writes another text with the size, the
// number and the time that the file had, and it links the same file into another
// project. The first was taken for the same text before.
func TestDiskTextsWithTheTimeOfAPackage(t *testing.T) {
	t.Parallel()
	published := time.Date(1985, 10, 26, 8, 15, 0, 0, time.UTC)
	name := filepath.Join(t.TempDir(), "index.d.ts")
	fileName := tspath.RootedFilePathFromAbsolute(name)
	fs, disk := &readCountingFS{FS: osvfs.FS()}, &diskTexts{}
	path := fs.CaseSensitivity().PathKey(fileName.AsPath())
	write := func(text string) {
		t.Helper()
		assert.NilError(t, os.WriteFile(name, []byte(text), 0o644))
		assert.NilError(t, os.Chtimes(name, published, published))
		time.Sleep(100 * time.Millisecond) // the time of a change tells only after that
	}
	hash := func(reads int) any {
		t.Helper()
		fs.reads = 0
		hash, exists, isLayer := disk.hashOf(fs, path, fileName)
		assert.Assert(t, exists && !isLayer)
		assert.Equal(t, fs.reads, reads)
		return hash
	}
	write("export declare const uniqA: 1;")
	first := hash(1)
	assert.Equal(t, hash(0), first)

	before, err := os.Stat(name)
	assert.NilError(t, err)
	write("export declare const uniqB: 1;")
	after, err := os.Stat(name)
	assert.NilError(t, err)
	assert.Assert(t, os.SameFile(before, after) && before.Size() == after.Size() && before.ModTime().Equal(after.ModTime()))
	second := hash(1)
	assert.Assert(t, second != first)

	assert.NilError(t, os.Link(name, name+".linked"))
	time.Sleep(100 * time.Millisecond)
	assert.Equal(t, hash(1), second)
	assert.Equal(t, hash(0), second)
}
