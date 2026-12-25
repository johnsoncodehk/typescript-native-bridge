package autoimport

import "github.com/microsoft/TypeScript/tsc/internal/tspath"

// What the fork adds to RegistryCloneHost, for upstream's fakeCloneHost.

func (h *fakeCloneHost) For(string) RegistryCloneHost { return h }

func (h *fakeCloneHost) Asked(func(string, tspath.RootedPath, Asked)) {}
