//go:build linux || darwin

package project

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/lsp/lsproto"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs"
	"github.com/microsoft/TypeScript/tsc/internal/vfs/osvfs"
	"github.com/zeebo/xxh3"
	"gotest.tools/v3/assert"
)

type readCountingFS struct {
	vfs.FS
	reads, looks int
}

func (fs *readCountingFS) Stat(name tspath.RootedPath) vfs.FileInfo {
	fs.looks++
	return fs.FS.Stat(name)
}

func (fs *readCountingFS) FileExists(name tspath.RootedFilePath) bool {
	fs.looks++
	return fs.FS.FileExists(name)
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

// Every project of an editor, and every program made anew, read all of its files from
// the disk, also those that another one had just read.
func TestSnapshotsShareTheTextsOfTheDisk(t *testing.T) {
	t.Parallel()
	name := filepath.Join(t.TempDir(), "shared.ts")
	fileName := tspath.RootedFilePathFromAbsolute(name)
	counting := &readCountingFS{FS: osvfs.FS()}
	host := NewSnapshotHost(&SessionInit{Options: &SessionOptions{CurrentDirectory: fileName.Directory(), PositionEncoding: lsproto.PositionEncodingKindUTF8}, FS: counting})
	open := func(fileName tspath.RootedFilePath) FileHandle {
		t.Helper()
		snapshot, err := host.CloneSnapshot(t.Context(), host.NewRootSnapshot(), FileChangeSummary{}, nil)
		assert.NilError(t, err)
		return snapshot.GetFile(fileName)
	}
	write := func(text string) {
		t.Helper()
		assert.NilError(t, os.WriteFile(name, []byte(text), 0o644))
		time.Sleep(100 * time.Millisecond) // the time of a change tells only after that
	}
	read := func(text string, reads int) *cachedFile {
		t.Helper()
		counting.reads = 0
		file := open(fileName).(*cachedFile)
		assert.Equal(t, file.Content(), text)
		assert.Equal(t, file.Hash(), xxh3.HashString128(text))
		assert.Equal(t, file.Kind(), core.ScriptKindTS)
		assert.Equal(t, counting.reads, reads)
		return file
	}
	const one, two = "export const shared = 1;\n", "export const shared = 2;\n"
	write(one)
	first := read(one, 1)
	clone := read(one, 0).Clone()
	runtime.KeepAlive(first)
	runtime.GC()
	read(one, 0)

	// A program looks whether a file is there, and reads it: that is one look.
	builder := newSnapshotFSBuilderFromSource(layerOverlayFileSystem(host.fs, nil, host.options.PositionEncoding), nil, nil, nil)
	builder.diskTexts = &host.diskTexts
	path := host.caseSensitivity.PathKey(fileName.AsPath())
	counting.reads, counting.looks = 0, 0
	assert.Assert(t, builder.FileExists(fileName, path))
	// The next snapshot goes on with the files that this one has read, and hears of no change of the others.
	_, isFile := builder.cacheFiles.Load(path)
	assert.Assert(t, !isFile)
	assert.Equal(t, builder.GetFileByPath(fileName, path).Content(), one)
	assert.Equal(t, counting.reads, 0)
	assert.Equal(t, counting.looks, 1)

	write(two)
	assert.Equal(t, clone.Content(), one)
	runtime.KeepAlive(clone)

	// Read by who compares, and by nobody who holds it.
	hash, exists, _ := host.diskTexts.hashOf(counting, host.caseSensitivity.PathKey(fileName.AsPath()), fileName)
	assert.Assert(t, exists && hash == xxh3.HashString128(two))
	last := read(two, 1)
	read(two, 0)

	// A package manager links the file into another project: it is read once more, and
	// that one need not stay for the others to have the text.
	assert.NilError(t, os.Link(name, name+".linked"))
	time.Sleep(100 * time.Millisecond)
	read(two, 1)
	runtime.GC()
	read(two, 0)
	runtime.KeepAlive(last)

	// No snapshot holds the text: this does not keep it.
	runtime.GC()
	runtime.GC()
	read(two, 1)

	assert.NilError(t, os.Remove(name))
	assert.Assert(t, open(fileName) == nil)
	assert.Assert(t, open(tspath.RootedFilePathFromAbsolute(filepath.Dir(name))) == nil)
}
