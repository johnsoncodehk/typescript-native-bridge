package compiler

// TNB additions to package compiler, kept out of fileloader.go so its in-place patch
// carries only edits to upstream code.

import (
	"github.com/microsoft/TypeScript/tsc/internal/tsoptions"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
)

// isSupportedRootExtension is isSupportedExtension for a root file or a
// reference, where an extension that only the host knows is not enough.
func (p *fileLoader) isSupportedRootExtension(canonicalFileName tspath.PathKey) bool {
	config := p.opts.Config
	return p.isSupportedExtension(canonicalFileName) &&
		(canonicalFileName.ExtensionIsOneOf(config.SupportedRootExtensions()) || !canonicalFileName.ExtensionIsOneOf(config.SupportedExtraExtensions()))
}

// supportedRootExtensions are the extensions that TS6054 names.
func (p *fileLoader) supportedRootExtensions() [][]string {
	return tsoptions.GetSupportedExtensions(p.opts.Config.CompilerOptions(), p.opts.Config.SupportedRootExtensions())
}
