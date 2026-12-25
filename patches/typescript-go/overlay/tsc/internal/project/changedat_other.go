//go:build !linux && !darwin

package project

import (
	"time"

	"github.com/microsoft/TypeScript/tsc/internal/vfs"
)

// changedAt returns when the file was modified. Go does not tell on Windows when the
// file system changed a file last: one that is written in its place, with as many
// bytes, and gets its old time back, is taken for the same.
func changedAt(info vfs.FileInfo) time.Time {
	return info.ModTime()
}
