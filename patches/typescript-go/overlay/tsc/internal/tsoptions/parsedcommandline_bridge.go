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
// that a program over this command line can have a file of: its content
// mappers' and its host's, whether from a root file or from an import.
func (p *ParsedCommandLine) SupportedExtraExtensions() []string {
	return core.Deduplicate(slices.Concat(withHostExtensions(p.ContentMapperExtensions(), p.CompilerOptions(), p.ExtraFileExtensions()), p.hostExtensions))
}

// SupportedRootExtensions are those of SupportedExtraExtensions that a root file
// or a reference may have without allowNonTsExtensions: its content mappers' and
// the ones that the client's compiler has for its own (vue-tsc's has `.vue`).
// Another one is an unsupported extension there (TS6054), as for stock, and an
// import may still reach the file.
func (p *ParsedCommandLine) SupportedRootExtensions() []string {
	return core.Deduplicate(slices.Concat(p.ContentMapperExtensions(), p.rootExtensions))
}

// HostExtensions are the extensions that an import resolves to: those that the
// host's own module resolution knows. One of them is in ExtraFileExtensions
// only where a root file has it, so that the config includes no file for an import.
func (p *ParsedCommandLine) HostExtensions() []string {
	return p.hostExtensions
}

// withHostExtensions adds every registered extension, except one served as
// JavaScript without allowJs (stock's getSupportedExtensions rule, keyed on the
// kind the host serves).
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

// WithClientOptions returns a copy of this command line with the compiler
// options, the project references and the extensions that an API client gives.
// The config was read with the extensions of every client program so far: a
// file with one that this program does not have is not its input.
func (p *ParsedCommandLine) WithClientOptions(
	options *core.CompilerOptions,
	projectReferences []*core.ProjectReference,
	extraFileExtensions []FileExtensionInfo,
	hostExtensions []string,
	rootExtensions []string,
) *ParsedCommandLine {
	var foreign []string
	for _, x := range p.extraFileExtensions {
		if !slices.ContainsFunc(extraFileExtensions, func(own FileExtensionInfo) bool { return own.Extension == x.Extension }) {
			foreign = append(foreign, x.Extension)
		}
	}
	result := p.WithFileNames(core.Filter(p.FileNames(), func(fileName tspath.RootedFilePath) bool {
		return !fileName.ExtensionIsOneOf(foreign)
	}))
	result.ParsedConfig.CompilerOptions = options
	result.ParsedConfig.ProjectReferences = projectReferences
	result.extraFileExtensions = extraFileExtensions
	result.hostExtensions = hostExtensions
	result.rootExtensions = rootExtensions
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

// WithHostExtensions returns a copy of this command line for a host whose
// module resolution knows hostExtensions and whose compiler has rootExtensions
// for its own (see HostExtensions and SupportedRootExtensions).
// Ledger(tsgo-extra-file-extensions) — README behavior table row.
func (p *ParsedCommandLine) WithHostExtensions(hostExtensions []string, rootExtensions []string) *ParsedCommandLine {
	result := p.WithFileNames(p.FileNames())
	result.hostExtensions = hostExtensions
	result.rootExtensions = rootExtensions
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
	return result
}

// noListingFS reads files and lists no directory: the specs of a config are
// wanted, not the files they match.
type noListingFS struct{ vfs.FS }

func (noListingFS) GetAccessibleEntries(tspath.RootedDirectoryPath) vfs.Entries {
	return vfs.Entries{}
}
