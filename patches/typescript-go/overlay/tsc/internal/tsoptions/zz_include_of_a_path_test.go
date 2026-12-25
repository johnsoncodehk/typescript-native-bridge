package tsoptions_test

import (
	"testing"

	"github.com/microsoft/TypeScript/tsc/internal/tsoptions"
	"github.com/microsoft/TypeScript/tsc/internal/tsoptions/tsoptionstest"
	"github.com/microsoft/TypeScript/tsc/internal/tspath"
	"gotest.tools/v3/assert"
)

// On Windows an event says `c:/p/src/new.ts` where the config is `C:/p/tsconfig.json`: the
// files of the config were not listed again, and a program took the source of a referenced
// project in place of its output.
func TestAConfigIncludesAFileByItsPath(t *testing.T) {
	t.Parallel()
	for _, test := range []struct {
		caseSensitivity tspath.CaseSensitivity
		config          tspath.RootedDirectoryPath
		file            tspath.RootedFilePath
		isIncluded      bool
	}{
		{tspath.CaseInsensitive, "C:/p", "c:/p/src/new.ts", true},
		{tspath.CaseInsensitive, "C:/p", "C:/P/Src/deep/New.TS", true},
		{tspath.CaseInsensitive, "C:/p", "c:/p/other/new.ts", false},
		{tspath.CaseSensitive, "/P", "/P/src/New.ts", true},
		{tspath.CaseSensitive, "/P", "/p/src/New.ts", false},
	} {
		configFile := test.config.ResolveFile("tsconfig.json")
		commandLine := tsoptions.ParseJsonSourceFileConfigFileContent(
			tsoptions.NewTsconfigSourceFileFromFilePath(configFile, test.caseSensitivity.PathKey(configFile.AsPath()), `{ "include": ["src"] }`),
			tsoptions.NewDefaultParseConfigHost(tsoptionstest.NewVFS(map[string]string{}, test.caseSensitivity)),
			test.config, nil, nil, nil, nil,
		)
		assert.Equal(t, commandLine.PossiblyMatchesFileName(test.file), test.isIncluded, "%s in %s", test.file, test.config)
	}
}
