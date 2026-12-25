package compiler

// TNB additions to package compiler, kept out of fileloader.go so its in-place patch
// carries only edits to upstream code.

import (
	"slices"

	"github.com/microsoft/TypeScript/tsc/internal/module"
	"github.com/microsoft/TypeScript/tsc/internal/tsoptions"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs"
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

// LooksUpOtherwise reports whether fileSystem has another answer for what TypeScript 6
// looks up again before a new program goes on with the structure of the one before: the
// files that were missing, the automatic type directives, and the imports and type
// references of the files with another text. It asks for nothing that an unchanged file
// imports.
func (p *Program) LooksUpOtherwise(changed []tspath.PathKey, fileSystem vfs.FS) bool {
	for path := range p.missingFiles.Keys() {
		if fileSystem.FileExists(tspath.RootedFilePath(path)) {
			return true
		}
	}
	host := p.projectReferenceFileMapper.resolutionHost(&otherFileSystemHost{fileSystem, p.BaseDirectory()})
	automatic := module.GetAutomaticTypeDirectiveNames(p.Options(), p.BaseDirectory(), host.FS())
	automaticPath := p.caseSensitivity.PathKey(p.BaseDirectory().ResolveFile(module.InferredTypesContainingFile).AsPath())
	resolved := p.typeResolutionsInFile[automaticPath]
	if len(automatic) != len(resolved) || slices.ContainsFunc(automatic, func(name string) bool {
		return resolved[module.ModeAwareCacheKey{Name: name}] == nil
	}) {
		return true
	}
	if len(automatic) > 0 {
		changed = append(slices.Clone(changed), automaticPath)
	}
	if len(changed) == 0 {
		return false
	}
	resolver := p.resolutionData.NewResolverThatReadsAgain(host)
	return slices.ContainsFunc(changed, func(path tspath.PathKey) bool { return p.resolvesOtherwise(path, resolver) })
}

func (p *Program) resolvesOtherwise(path tspath.PathKey, resolver *module.DefaultResolver) bool {
	fileName := p.BaseDirectory().ResolveFile(module.InferredTypesContainingFile)
	var redirect *tsoptions.ParsedCommandLine
	var ambientModuleNames []string
	if file := p.filesByPath[path]; file != nil {
		redirect, fileName = p.projectReferenceFileMapper.getRedirectForResolution(file)
		ambientModuleNames = file.AmbientModuleNames
	}
	for key, before := range p.resolvedModules[path] {
		if slices.Contains(ambientModuleNames, key.Name) {
			continue
		}
		now, _, _ := resolver.ResolveModuleName(key.Name, fileName, key.Mode, redirect)
		if now == nil {
			now = &module.ResolvedModule{}
		}
		if now.ResolvedPath != before.ResolvedPath || now.UnknownExtensionFile != before.UnknownExtensionFile {
			return true
		}
	}
	for key, before := range p.typeResolutionsInFile[path] {
		now, _ := resolver.ResolveTypeReferenceDirective(key.Name, fileName, key.Mode, redirect)
		if now.ResolvedPath != before.ResolvedPath {
			return true
		}
	}
	return false
}

// otherFileSystemHost resolves names in a file system that is not the one of the program.
type otherFileSystemHost struct {
	fileSystem       vfs.FS
	currentDirectory tspath.RootedDirectoryPath
}

func (h *otherFileSystemHost) FS() vfs.FS { return h.fileSystem }
func (h *otherFileSystemHost) GetCurrentDirectory() tspath.RootedDirectoryPath {
	return h.currentDirectory
}
