package tsoptions

// TNB additions to package tsoptions, kept out of parsedcommandline.go so its in-place patch
// carries only edits to upstream code.

import (
	"slices"

	"github.com/microsoft/TypeScript/tsc/internal/ast"
	"github.com/microsoft/TypeScript/tsc/internal/collections"
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"github.com/microsoft/TypeScript/tsc/internal/vfs"
)

// FileExtensionInfo is stock's extraFileExtensions entry: an extension a host
// (a language plugin such as Volar's `.vue`) registers, served by the host as
// a script of ScriptKind. It is not a content mapper: the host owns the text,
// and resolution and emit naming follow stock, not the mapper rules.
type FileExtensionInfo struct {
	Extension  string
	ScriptKind core.ScriptKind
}

func (p *ParsedCommandLine) ExtraFileExtensions() []FileExtensionInfo {
	if p == nil {
		return nil
	}
	return p.extraFileExtensions
}

// SupportedExtraExtensions is every extension beyond the built-in script ones
// that a program over this command line takes as a root or import: its content
// mappers' and its host extensions.
func (p *ParsedCommandLine) SupportedExtraExtensions() []string {
	return withHostExtensions(p.ContentMapperExtensions(), p.CompilerOptions(), p.ExtraFileExtensions())
}

// HostExtensions are the host's extraFileExtensions a program takes as input:
// every registered extension, except one served as JavaScript without allowJs
// (stock's getSupportedExtensions rule, keyed on the kind the host serves).
func (p *ParsedCommandLine) HostExtensions() []string {
	return withHostExtensions(nil, p.CompilerOptions(), p.ExtraFileExtensions())
}

func withHostExtensions(contentMapperExtensions []string, options *core.CompilerOptions, extraFileExtensions []FileExtensionInfo) []string {
	if len(extraFileExtensions) == 0 {
		return contentMapperExtensions
	}
	allowJS := options.GetAllowJS()
	result := slices.Clone(contentMapperExtensions)
	for _, x := range extraFileExtensions {
		if allowJS || x.ScriptKind != core.ScriptKindJS && x.ScriptKind != core.ScriptKindJSX {
			result = append(result, x.Extension)
		}
	}
	return core.Deduplicate(result)
}

// ParseJsonSourceFileConfigFileContentWithExtraFileExtensions is
// ParseJsonSourceFileConfigFileContent for a host that registers
// extraFileExtensions (stock's parameter of the same name, which tsgo's
// signature dropped): the config's include specs match them too, and the
// command line carries them to the program.
// Ledger(tsgo-extra-file-extensions) — README behavior table row.
func ParseJsonSourceFileConfigFileContentWithExtraFileExtensions(
	sourceFile *TsConfigSourceFile,
	host ParseConfigHost,
	basePath tspath.RootedDirectoryPath,
	existingOptions *core.CompilerOptions,
	existingOptionsRaw *collections.OrderedMap[string, any],
	resolutionStack []tspath.PathKey,
	extraFileExtensions []FileExtensionInfo,
	extendedConfigCache ExtendedConfigCache,
) *ParsedCommandLine {
	return parseJsonConfigFileContentWorker(nil /*json*/, sourceFile, host, basePath, existingOptions, existingOptionsRaw, sourceFile.SourceFile.FileName(), resolutionStack, extraFileExtensions, extendedConfigCache)
}

// GetScriptKindForFileName returns the script kind for a file name, consulting
// built-in extension rules first, then the host's extraFileExtensions.
func GetScriptKindForFileName(fileName tspath.RootedFilePath, extraFileExtensions []FileExtensionInfo) core.ScriptKind {
	if sk := core.GetScriptKindFromFileName(fileName); sk != core.ScriptKindUnknown {
		return sk
	}
	ext := tspath.TryGetExtensionFromPath(fileName.AsString())
	if ext == "" {
		return core.ScriptKindUnknown
	}
	for _, info := range extraFileExtensions {
		if info.Extension == ext {
			return info.ScriptKind
		}
	}
	return core.ScriptKindUnknown
}

// WithCompilerOptions returns a copy of this command line with the compiler
// options replaced, preserving config metadata (ConfigFile, project references,
// extra file extensions, literal file names). Fork-added: used by the API
// bridge to layer command-line-only flags (e.g. --build, which in `tsc -b`
// arrives via the CLI and never appears in the tsconfig this project was
// parsed from) on top of the parsed config.
func (p *ParsedCommandLine) WithCompilerOptions(options *core.CompilerOptions) *ParsedCommandLine {
	result := p.WithFileNames(p.FileNames())
	result.ParsedConfig.CompilerOptions = options
	return result
}

// GetParsedCommandLineOfConfigFilePathWithExtraFileExtensions is
// GetParsedCommandLineOfConfigFilePath for a host that registers
// extraFileExtensions.
// Ledger(tsgo-extra-file-extensions) — README behavior table row.
func GetParsedCommandLineOfConfigFilePathWithExtraFileExtensions(
	configFileName tspath.RootedFilePath,
	path tspath.PathKey,
	options *core.CompilerOptions,
	optionsRaw *collections.OrderedMap[string, any],
	host ParseConfigHost,
	extraFileExtensions []FileExtensionInfo,
	extendedConfigCache ExtendedConfigCache,
) (*ParsedCommandLine, []*ast.Diagnostic) {
	configFileText, errors := tryReadFile(configFileName, host.FS().ReadFile, nil)
	if len(errors) > 0 {
		return nil, errors
	}
	tsConfigSourceFile := NewTsconfigSourceFileFromFilePath(configFileName, path, configFileText)
	return ParseJsonSourceFileConfigFileContentWithExtraFileExtensions(tsConfigSourceFile, host, configFileName.Directory(), options, optionsRaw, nil, extraFileExtensions, extendedConfigCache), nil
}

// WithExtraFileExtensions returns a copy of this command line for a host that
// registers extraFileExtensions.
// Ledger(tsgo-extra-file-extensions) — README behavior table row.
func (p *ParsedCommandLine) WithExtraFileExtensions(extraFileExtensions []FileExtensionInfo) *ParsedCommandLine {
	result := p.WithFileNames(p.FileNames())
	result.extraFileExtensions = extraFileExtensions
	return result
}

// WithConfigFile returns a copy of this command line that knows the config file
// its options and root files came from. The file decides neither: it is where
// errors about an option point to, what the reason of a root file names, and
// the directory that automatic type directives and type roots start from.
func (p *ParsedCommandLine) WithConfigFile(fileName tspath.RootedFilePath, text string, fs vfs.FS) *ParsedCommandLine {
	source := NewTsconfigSourceFileFromFilePath(fileName, p.caseSensitivity.PathKey(fileName.AsPath()), text)
	config := ParseJsonSourceFileConfigFileContent(source, &defaultParseConfigHost{fs: noListingFS{fs}}, fileName.Directory(), nil /*existingOptions*/, nil /*existingOptionsRaw*/, nil /*resolutionStack*/, nil /*extendedConfigCache*/)
	result := config.WithFileNames(p.FileNames())
	result.ParsedConfig = p.ParsedConfig
	result.Errors = p.Errors
	result.Raw = p.Raw
	result.CompileOnSave = p.CompileOnSave
	result.literalFileNamesLen = 0
	result.extraFileExtensions = p.extraFileExtensions
	return result
}

// SameConfigFile reports whether two command lines came from the same text of
// the same config file, or both from none.
func SameConfigFile(a, b *ParsedCommandLine) bool {
	if a.ConfigFile == nil || b.ConfigFile == nil {
		return a.ConfigFile == b.ConfigFile
	}
	return a.ConfigName() == b.ConfigName() && a.ConfigFile.SourceFile.Text() == b.ConfigFile.SourceFile.Text()
}

// noListingFS reads files and lists no directory: the specs of a config are
// wanted, not the files they match.
type noListingFS struct{ vfs.FS }

func (noListingFS) GetAccessibleEntries(tspath.RootedDirectoryPath) vfs.Entries {
	return vfs.Entries{}
}
