package module

// TNB additions to package module, kept out of resolver.go so its in-place patch
// carries only edits to upstream code.

import "github.com/microsoft/TypeScript/tsc/internal/packagejson"

// NewResolverThatReadsAgain resolves like the resolver of the data, and reads
// every package.json again.
func (c *ResolutionData) NewResolverThatReadsAgain(host ResolutionHost) *DefaultResolver {
	data := *c
	data.packageJsonInfoCache = packagejson.NewInfoCache(host.FS().CaseSensitivity())
	return data.NewResolver(host)
}
