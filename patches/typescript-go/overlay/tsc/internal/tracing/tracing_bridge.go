package tracing

import (
	"slices"

	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs"
)

// StartNextTracing is StartNamedTracing where the directory has the files of
// earlier ones, which stay in the legend: `tsc -b` traces project by project.
func StartNextTracing(fs vfs.FS, traceDir tspath.RootedDirectoryPath, name string, configFilePath string, earlier []TraceRecord) (*Tracing, error) {
	tr, err := StartNamedTracing(fs, traceDir, name, configFilePath, false /*deterministic*/)
	if err == nil {
		tr.legend = slices.Clone(earlier)
	}
	return tr, err
}

// Legend lists the files, those of earlier tracings with them.
func (tr *Tracing) Legend() []TraceRecord {
	return tr.legend
}

// NextCheckerIndex is the index of a tracer that is still to be created.
func (tr *Tracing) NextCheckerIndex() int {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	return len(tr.tracers)
}
