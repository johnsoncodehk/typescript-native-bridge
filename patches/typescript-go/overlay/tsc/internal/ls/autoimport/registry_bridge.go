package autoimport

import (
	"github.com/microsoft/TypeScript/tsc/internal/core"
	"github.com/microsoft/TypeScript/tsc/internal/ls/lsutil"
)

// sameSpecifierPreferences reports whether the specifiers computed with one set
// of preferences (Registry.specifierCache) are those of the other.
func sameSpecifierPreferences(a, b lsutil.UserPreferences) bool {
	return a.ImportModuleSpecifierPreference == b.ImportModuleSpecifierPreference &&
		a.ImportModuleSpecifierEnding == b.ImportModuleSpecifierEnding &&
		core.UnorderedEqual(a.AutoImportSpecifierExcludeRegexes, b.AutoImportSpecifierExcludeRegexes)
}
