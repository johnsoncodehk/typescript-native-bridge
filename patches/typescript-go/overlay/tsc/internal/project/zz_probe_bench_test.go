package project

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs/osvfs"
)

// Perf self-check for the disk-staleness probe: the per-snapshot cost is one
// Stat per cached disk file (mtime pre-filter; content reads only on mtime
// change). 1000 cached files should cost single-digit ms per snapshot.
func TestDiskStalenessProbeStatScanCost(t *testing.T) {
	if testing.Short() {
		t.Skip("perf probe")
	}
	dir := t.TempDir()
	n := 1000
	sfs := &SnapshotFS{
		caseSensitivity: tspath.CaseSensitive,
		cacheFiles:      make(map[tspath.PathKey]*cachedFile, n),
	}
	for i := 0; i < n; i++ {
		name := filepath.Join(dir, fmt.Sprintf("f%04d.ts", i))
		content := fmt.Sprintf("export const v%d = %d;\n", i, i)
		if err := os.WriteFile(name, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		fileName := tspath.RootedFilePathFromAbsolute(name)
		sfs.cacheFiles[sfs.caseSensitivity.PathKey(fileName.AsPath())] = newCachedFile(fileName, content)
	}
	disk := &diskTexts{}
	fs := osvfs.FS()

	// First pass: full validation (re-read every file once).
	start := time.Now()
	compare := func() int {
		var changes FileChangeSummary
		sfs.addDiskChanges(fs, disk, "/nonexistent-bundled-root", func(tspath.PathKey) bool { return true }, nil, nil, &changes)
		return changes.Changed.Len() + changes.Deleted.Len()
	}
	stale := compare()
	first := time.Since(start)
	if stale != 0 {
		t.Fatalf("unexpected stale files: %d", stale)
	}

	// Steady state: pure mtime scan, once the last write is old enough to be told
	// from the next by its time.
	time.Sleep(60 * time.Millisecond)
	compare()
	const rounds = 20
	start = time.Now()
	for i := 0; i < rounds; i++ {
		stale = compare()
	}
	steady := time.Since(start) / rounds
	if stale != 0 {
		t.Fatalf("unexpected stale files on steady pass: %d", stale)
	}
	t.Logf("probe cost: first-pass(full validation)=%v, steady-state(mtime scan)=%v over %d files", first, steady, n)
}
