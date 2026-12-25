package project

import (
	"syscall"
	"time"

	"github.com/microsoft/TypeScript/tsc/internal/vfs"
)

// changedAt returns when the file system changed the file last, its text, its times
// or its links. Nobody can set it.
func changedAt(info vfs.FileInfo) time.Time {
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		return time.Unix(stat.Ctimespec.Unix())
	}
	return info.ModTime()
}
