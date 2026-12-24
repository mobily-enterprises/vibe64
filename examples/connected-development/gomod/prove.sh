#!/usr/bin/env bash
# Acceptance proof of Vibe64's gomod adapter: a Go consumer builds against an unpublished change in a
# connected library checkout through an untracked go.work, without touching its tracked go.mod or
# go.sum; on Save they move to the checkout's new version tag only once the module proxy has it.
# Needs `go`, `git`, `zip`, `tar` and `node` (with this repository's packages installed) on PATH. Offline.
set -euo pipefail

FIXTURE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
ADAPTER="$FIXTURE/../vibe64-adapter.mjs"
WORK=$(mktemp -d "${TMPDIR:-/tmp}/connected-gomod.XXXXXX")

cleanup() {
  # The module cache is read-only by design; let Go remove it.
  # Kept: go may be missing when the proof stops early; rm -rf below still fails on a cache it cannot remove.
  GOMODCACHE="$WORK/modcache" go clean -modcache >/dev/null 2>&1 || true
  rm -rf -- "$WORK"
}
trap cleanup EXIT

say() { printf '\n== %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

unset GOWORK GOFLAGS
export GOMODCACHE="$WORK/modcache" GOPATH="$WORK/gopath"
export GOCACHE="${GOCACHE:-$WORK/gocache}"
export GOTOOLCHAIN=local GOSUMDB=off GONOSUMDB= GOPRIVATE= GONOPROXY=
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
git_q() { git -c user.name=proof -c user.email=proof@example.invalid "$@"; }

PUBLISHED='library 1.0.0 published'
MODIFIED='library 1.0.0 + unpublished connected change'
PUBLISHED_11='library 1.1.0 published'

# Vibe64's own steps, run from the consumer checkout as preparation, Save and a disconnection run them.
connected() { node "$ADAPTER" "$1" .development/connected.json; }

# publish VERSION DIR: puts DIR's module into the file:// module proxy as example.com/library@VERSION.
publish() {
  local stage="$WORK/stage/example.com/library@$1" at="$WORK/proxy/example.com/library/@v"
  mkdir -p "$stage" "$at"
  if [ -d "$2/.git" ]; then git -C "$2" archive HEAD | tar -x -C "$stage"; else cp -R "$2/." "$stage/"; fi
  ( cd "$WORK/stage" && zip -qrX "$at/$1.zip" "example.com/library@$1" )
  cp "$stage/go.mod" "$at/$1.mod"
  printf '{"Version":"%s","Time":"2026-01-01T00:00:00Z"}\n' "$1" > "$at/$1.info"
  printf '%s\n' "$1" >> "$at/list"
}

say "tools"
go version
git --version
node --version

say "publish example.com/library v1.0.0 to a file:// module proxy"
publish v1.0.0 "$FIXTURE/library"

say "consumer checkout: resolve the published dependency, commit go.mod and go.sum"
cp -R "$FIXTURE/app" "$WORK/app"
cd "$WORK/app"
GOPROXY="file://$WORK/proxy" GOFLAGS=-mod=mod go mod tidy
grep -q '^example.com/library v1.0.0 h1:' go.sum || fail "go.sum did not record the published module"
out=$(GOPROXY="file://$WORK/proxy" go run .)
[ "$out" = "$PUBLISHED" ] || fail "baseline printed '$out'"
echo "baseline output: $out"
git init -q -b main
git add -A
git_q commit -qm "consumer at published library v1.0.0"
git ls-files

say "go offline and forget the published module"
export GOPROXY=off
go clean -modcache
if go build ./... >/dev/null 2>&1; then fail "build succeeded without the module cache or the connection"; fi
echo "without the connection the build cannot obtain example.com/library (expected)"

say "connected library checkout (the session's copy, at its v1.0.0 tag) with an unpublished change"
cp -R "$FIXTURE/library" "$WORK/library"
git -C "$WORK/library" init -q -b main
git -C "$WORK/library" add -A
git_q -C "$WORK/library" commit -qm "library v1.0.0"
git -C "$WORK/library" tag v1.0.0
sed -i "s/$PUBLISHED/$MODIFIED/" "$WORK/library/library.go"
grep -q "$MODIFIED" "$WORK/library/library.go" || fail "marker edit did not apply"

mkdir -p .development
cat > .development/connected.json <<JSON
{"schema":"vibe64.connected-sources.v2","sessionId":"proof-session","repositories":[
  {"name":"Library","repository":"https://github.com/acme/library","relationship":"dependency","type":"gomod","sourceRoot":"$WORK/library"}
]}
JSON

say "apply (first)"
connected apply
cp go.work "$WORK/go.work.first"
say "apply (second, must be idempotent)"
connected apply
cmp -s go.work "$WORK/go.work.first" || fail "second apply produced a different go.work"
cat go.work

say "proof"
connected proof

say "run the consumer"
out=$(go run .)
echo "output: $out"
[ "$out" = "$MODIFIED" ] || fail "consumer printed '$out', want '$MODIFIED'"

say "tracked files untouched (go.work and go.work.sum are kept out of Git by Vibe64, not by .gitignore)"
status=$(git status --porcelain --untracked-files=all)
[ -z "$status" ] || { echo "$status"; fail "checkout is not clean"; }
git diff --exit-code HEAD -- go.mod go.sum >/dev/null || fail "go.mod or go.sum changed"
grep -A4 'connected gomod packages' .git/info/exclude
echo "git status --porcelain --untracked-files=all: clean"

say "the proof must fail without the connection"
mv go.work "$WORK/go.work.saved"
if connected proof 2>"$WORK/neg.err"; then
  fail "the proof passed without go.work"
fi
echo "proof refused: $(tail -n1 "$WORK/neg.err")"
mv "$WORK/go.work.saved" go.work

say "Save: the checkout's new tag v1.1.0 is not published yet, so go.mod stays"
sed -i "s/$MODIFIED/$PUBLISHED_11/" "$WORK/library/library.go"
git_q -C "$WORK/library" commit -qam "library v1.1.0"
git -C "$WORK/library" tag v1.1.0
GOPROXY="file://$WORK/proxy" connected bump | tee "$WORK/save1.log"
grep -qx "\[Connected\] Library: example.com/library v1.1.0 is not published, so Staging and Production keep v1.0.0." "$WORK/save1.log" ||
  fail "an unpublished tag was not reported"
grep -qx "\[Connected\] Library: this session runs the connected example.com/library; Staging and Production use the published v1.0.0." "$WORK/save1.log" ||
  fail "Save did not say what Staging and Production use"
git diff --exit-code HEAD -- go.mod go.sum >/dev/null || fail "go.mod or go.sum moved to an unpublished version"

say "Save once v1.1.0 is published: go.mod and go.sum move to it, and the connection stays in effect"
publish v1.1.0 "$WORK/library"
GOPROXY="file://$WORK/proxy" connected bump | tee "$WORK/save2.log"
grep -qx "\[Connected\] Library: Staging and Production now use the published example.com/library v1.1.0." "$WORK/save2.log" || fail "no bump reported"
grep -qx "\[Connected\] Library: this session runs the connected example.com/library; Staging and Production use the published v1.1.0." "$WORK/save2.log" ||
  fail "Save did not say what Staging and Production now use"
grep -q '^require example.com/library v1.1.0$' go.mod || fail "go.mod does not require v1.1.0"
grep -q '^example.com/library v1.1.0 h1:' go.sum || fail "go.sum has no checksum of v1.1.0"
[ "$(git status --porcelain --untracked-files=all)" = "$(printf ' M go.mod\n M go.sum')" ] || { git status --porcelain; fail "the bump changed more than go.mod and go.sum"; }
connected proof
LIVE='library 1.1.0 + a change after the tag'
sed -i "s/$PUBLISHED_11/$LIVE/" "$WORK/library/library.go"
out=$(go run .)
[ "$out" = "$LIVE" ] || fail "connected consumer printed '$out', want '$LIVE'"
out=$(GOWORK=off GOPROXY="file://$WORK/proxy" go run .)
echo "Staging's view (GOWORK=off, published modules only): $out"
[ "$out" = "$PUBLISHED_11" ] || fail "the tracked go.mod built '$out', want '$PUBLISHED_11'"
GOPROXY="file://$WORK/proxy" connected bump | tee "$WORK/save3.log"
if grep -q "now use the published" "$WORK/save3.log"; then fail "a second Save bumped again"; fi
grep -qx "\[Connected\] Library: this session runs the connected example.com/library; Staging and Production use the published v1.1.0, and the connected copy has unreleased changes at the same version: publish a new version, which Save then moves this project to." "$WORK/save3.log" ||
  fail "Save did not show the change made after the published tag"

say "disconnect: the next preparation's restore removes go.work"
printf '{"schema":"vibe64.connected-sources.v2","sessionId":"proof-session","repositories":[]}\n' > .development/connected.json
connected restore
[ ! -e go.work ] || fail "go.work is still there"
out=$(go run .)
echo "disconnected output: $out"
[ "$out" = "$PUBLISHED_11" ] || fail "the disconnected consumer printed '$out'"
[ "$(git status --porcelain --untracked-files=all)" = "$(printf ' M go.mod\n M go.sum')" ] || { git status --porcelain; fail "restore left files behind"; }

echo
echo "PASS gomod connected development"
