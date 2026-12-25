package module

// TNB additions to package module, kept out of resolver.go so its in-place patch
// carries only edits to upstream code.

import (
	"github.com/microsoft/TypeScript/tsc/internal/packagejson"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
)

// NewResolverThatReadsAgain resolves like the resolver of the data, and looks again
// for what that did not find. It keeps each package.json that was read: the caller
// has compared those with the disk.
func (c *ResolutionData) NewResolverThatReadsAgain(host ResolutionHost) *DefaultResolver {
	data := *c
	data.packageJsonInfoCache = packagejson.NewInfoCache(host.FS().CaseSensitivity())
	c.PackageJsonCacheEntries(func(_ tspath.PathKey, entry *packagejson.InfoCacheEntry) bool {
		if entry.Exists() {
			data.packageJsonInfoCache.Set(entry.PackageDirectory, entry)
		}
		return true
	})
	return data.NewResolver(host)
}
