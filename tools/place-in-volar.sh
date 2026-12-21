#!/usr/bin/env bash
# Put this checkout's package files into a built volar tree's store entry of
# typescript-native-bridge, the way an install has them: a real directory under
# node_modules (code that recognizes TypeScript by its /node_modules/ path, such
# as volar's typescript-services-types lint rule, only does so then), not the
# link to $GITHUB_WORKSPACE that the cached tree holds. Needs the built outputs
# (lib, vendor, native) next to package.json.
#   tools/place-in-volar.sh <volar-dir>
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
shopt -s nullglob
entries=("$1"/node_modules/.pnpm/typescript-native-bridge@*/node_modules/typescript-native-bridge)
((${#entries[@]})) || { echo "place-in-volar: no typescript-native-bridge entry in $1" >&2; exit 1; }
for d in "${entries[@]}"; do
	rm "$d"
	mkdir "$d"
	(cd "$repo" && cp -R package.json bin lib vendor native "$d/")
done
