#!/usr/bin/env node
// The harness of triage-checker-differential over every node of its corpus.
// Beside the curated questions it reads each primary type's lazy fields one
// level down (the reads that hit Go's nil casts, issues #69-#71). Every corpus
// file gets a TNB child of its own, so a panic in one does not hide the rest.
// Two censuses fail it too: an RPC the adapter can call and the walk never
// reached, and a kind of type (TypeFlags/ObjectFlags) the corpus never makes.
process.argv.push('--full-walk');
await import('./triage-checker-differential.mjs');
