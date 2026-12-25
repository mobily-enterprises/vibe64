#!/usr/bin/env bash
# Proves Vibe64's Bundler treatment from scratch, offline: the app's bundle takes the connected
# checkout in place of the published gem, and no tracked file changes.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
adapter="$here/../vibe64-adapter.mjs"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
# Gem and Bundler state stay in the throwaway directory. Every proxy points at
# a closed local port, so any attempt to reach rubygems.org fails: the
# connected gem must come from its local checkout only.
export GEM_HOME="$work/gems" BUNDLE_USER_HOME="$work/bundle-home" BUNDLE_PATH="$work/gems"
export http_proxy=http://127.0.0.1:9 https_proxy=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 HTTPS_PROXY=http://127.0.0.1:9
unset BUNDLE_GEMFILE RUBYOPT
cp -R "$here/library" "$work/library"; cp -R "$here/app" "$work/app"
cd "$work/app"
# One line each, so set -e stops the proof at a step that fails: left of an && it ignored the failure.
git init -q
git add -A
git -c user.name=proof -c user.email=proof@example.com commit -qm baseline
before="$(sha256sum Gemfile Gemfile.lock)"
# Simulate an unpublished local change in the connected checkout.
sed -i 's/"library 1.0.0"/"library 1.0.0 + local change"/' "$work/library/lib/acme_library.rb"
mkdir -p .development
printf '{"schema":"vibe64.connected-sources.v2","sessionId":"proof","repositories":[{"name":"Library","repository":"https://github.com/example/library","relationship":"dependency","type":"bundler","sourceRoot":"%s"}]}\n' "$work/library" > .development/connected.json
node "$adapter" apply .development/connected.json
node "$adapter" apply .development/connected.json
node "$adapter" proof .development/connected.json
# Run the app through Bundler as normal: `bundle exec` reads the local
# `gemfile` setting Vibe64 wrote.
out="$(bundle exec ruby app.rb)"; echo "bundle exec ruby app.rb prints: $out"
[ "$out" = "library 1.0.0 + local change" ] || { echo "FAIL: bundle exec did not use the connected source" >&2; exit 1; }
# A launch outside the bundle CLI selects the derived Gemfile explicitly.
out="$(BUNDLE_GEMFILE="$PWD/Gemfile.connected" ruby app.rb)"; echo "BUNDLE_GEMFILE=Gemfile.connected ruby app.rb prints: $out"
[ "$out" = "library 1.0.0 + local change" ] || { echo "FAIL: BUNDLE_GEMFILE launch did not use the connected source" >&2; exit 1; }
# Documented limitation: plain `ruby app.rb` ignores .bundle/config's gemfile
# and uses the tracked Gemfile.lock (the published gem, not installed here).
# Plain ruby must fail on the missing published gem: a Ruby that runs it fine, or fails otherwise, is not the limitation.
if out="$(ruby app.rb 2>&1)"; then echo "FAIL: plain ruby app.rb ran, so the limitation no longer holds: $out" >&2; exit 1; fi
printf '%s\n' "$out" | grep -q 'acme_library' || { echo "FAIL: plain ruby app.rb failed, but not on the published gem: $out" >&2; exit 1; }
echo "plain ruby app.rb (limitation) uses the tracked lock: $(printf '%s\n' "$out" | head -1)"
[ "$before" = "$(sha256sum Gemfile Gemfile.lock)" ] || { echo "FAIL: tracked Gemfile/Gemfile.lock changed" >&2; exit 1; }
# Read first: inside [ ] a git status that failed read as a clean tree.
changes="$(git status --porcelain)"
[ -z "$changes" ] || { echo "FAIL: working tree not clean:" >&2; printf '%s\n' "$changes" >&2; exit 1; }
# Undo the connection: drop the local setting, so bundle exec uses the tracked Gemfile again.
bundle config unset --local gemfile
if node "$adapter" proof .development/connected.json 2>"$work/refused.log"; then echo "FAIL: the proof passed with the connection undone" >&2; exit 1; fi
# Refused for this reason: a crash of the proof itself would also exit nonzero.
grep -q 'does not select Gemfile.connected' "$work/refused.log" || { echo "FAIL: the proof was refused for another reason:" >&2; cat "$work/refused.log" >&2; exit 1; }
echo "proof refused: $(tail -n1 "$work/refused.log")"
echo "PASS bundler"
