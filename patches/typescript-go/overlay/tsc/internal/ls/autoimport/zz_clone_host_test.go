package autoimport

// What the fork adds to RegistryCloneHost, for upstream's fakeCloneHost.

func (h *fakeCloneHost) For(string) RegistryCloneHost { return h }

func (h *fakeCloneHost) Asked(func(string, Lookup)) {}
