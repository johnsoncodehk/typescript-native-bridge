#!/usr/bin/env bash
# Run witnesses sequentially from an isolated tools copy, as CI does:
#   tools/ci-run-witnesses.sh <label> <witness>...
# Used by ci.yml's witness matrix (label wg<N>) and nightly's macos-smoke job.
# Log: /tmp/tnb-<label>.log. Exit 1 if any witness failed.
#
# The harness lock lives at <toolsDir>/../.tnb-harness.lock, so the copy at
# /tmp/tnb-<label> keeps one job's witnesses under one lock. vendor/ lib/
# native/ are symlinked into it for tools that boot the bridge in-process
# (they resolve the repo from import.meta.dirname/..); README.md + patches/
# too — the ledger gate reads them for the patch<->README reconciliation;
# bin/ too — triage-nuxtui-exportstar shells out to repoRoot/bin/tsc.
set -uo pipefail
label=$1
shift
(($#)) || { echo "ci-run-witnesses: no witnesses for $label"; exit 1; }
repo=$(cd "$(dirname "$0")/.." && pwd)
dir=/tmp/tnb-$label
log=/tmp/tnb-$label.log
rm -rf "$dir"
mkdir -p "$dir"
cp -R "$repo/tools" "$dir/tools"
for p in vendor lib native README.md patches bin; do ln -sfn "$repo/$p" "$dir/$p"; done
# Stock comparisons run stock over TNB's lib files (stock-with-tnb-libs.mjs).
if [[ -n "${STOCK_TSSERVER_PATH:-}" ]]; then
	STOCK_TSSERVER_PATH=$(node "$repo/tools/stock-with-tnb-libs.mjs" "$STOCK_TSSERVER_PATH") || exit 1
	export STOCK_TSSERVER_PATH
fi
rc=0
{
	failed=()
	for w in "$@"; do
		echo "=== [$label] $w ==="
		SECONDS=0
		(cd "$dir/tools" && node "$w.mjs") || failed+=("$w")
		echo "--- $w: ${SECONDS}s"
	done
	if ((${#failed[@]})); then
		echo "$label FAILURES (${#failed[@]}): ${failed[*]}"
		exit 1
	fi
} 2>&1 | tee "$log" || rc=$?
if ((rc)); then
	# Surface diff lines with their stock/tnb context: the streamed log can be
	# thousands of lines, and a bare tail can land on a KNOWN-exemption pair
	# and hide the real failure keys (run 30062511367 misread this way).
	echo "=== $label (failure lines) ==="
	grep -E -A2 "^DIFF |^FAIL |VERDICT: FAIL|FAILURES \(|verdict=DIFF" "$log" || true
fi
exit $rc
