#!/usr/bin/env bash
# Runs every connected-development proof whose toolchain is installed. Each list names every tool its
# proof runs beyond the core utilities (sed, cut, cmp, sha256sum), so a missing one is a SKIP, not a FAIL.
# Usage: run-all.sh [type...]   (default: every directory with a prove.sh)
# No -e: a failing proof is reported and the next one still runs.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
declare -A needs=(
  [npm]="node npm tar git" [composer]="node git php composer python3" [pip]="node git python3" [bundler]="node git ruby bundle"
  [gomod]="node git go zip tar" [cargo]="node git cargo rustc tar" [maven]="node git java mvn"
  [gradle]="node git java javac gradle python3" [nuget]="node git dotnet" [custom-cmake]="cmake c++ git python3"
)
# A toolchain too old for its proof's fixtures is a SKIP as well.
declare -A probes=(
  [cargo]="cargo --version | awk '{ split(\$2, v, \".\"); exit !(v[1] > 1 || v[2] >= 97) }'"
  [nuget]="dotnet --list-sdks | grep -Eq '^(1[0-9]|[2-9][0-9])[.]'"
)
declare -A probe_needs=([cargo]="Cargo 1.97 or newer" [nuget]="a .NET SDK 10 or newer")
types=("$@")
[ ${#types[@]} -gt 0 ] || for d in "$here"/*/prove.sh; do types+=("$(basename "$(dirname "$d")")"); done
# One log folder for this run, so two runs (or two users) never write each other's logs: removed when every proof
# passed or was skipped, and named on a FAIL.
logs="$(mktemp -d "${TMPDIR:-/tmp}/connected-proofs.XXXXXX")"
failed=0
for type in "${types[@]}"; do
  missing=""
  for tool in ${needs[$type]:-}; do command -v "$tool" >/dev/null || missing="$missing $tool"; done
  if [ -n "$missing" ]; then echo "SKIP $type (missing:$missing)"; continue; fi
  if [ -n "${probes[$type]:-}" ] && ! bash -c "${probes[$type]}"; then echo "SKIP $type (needs ${probe_needs[$type]})"; continue; fi
  if bash "$here/$type/prove.sh" > "$logs/$type.log" 2>&1; then
    echo "PASS $type"
  else
    echo "FAIL $type (log: $logs/$type.log)"; failed=1
  fi
done
[ "$failed" -eq 0 ] && rm -rf "$logs"
exit $failed
