#!/usr/bin/env bash
# The engine units proof (README.md beside this file): the three AI engines (Claude Code, Codex, OpenCode), each
# signed in, started and given a turn through public Vibe64's own launchers and the exec helper's real units, inside a
# disposable Incus VM this launches, as the workspace's own account, which may run the helper through `sudo -n` as a
# managed host's editor does. proof.mjs plays that editor; every check is a line of its log. The VM is deleted by its
# exact name on every exit, a failed or interrupted proof included, and its deletion is checked.
#
# Run from any directory, on a machine whose Incus runs VMs (its own `incus`, else `sudo -n incus`), with node and
# npm on PATH and the tree's dependencies installed (npm ci):
#   tooling/proof/engine-units/run.sh
# The engines' CLIs are installed with npm on this machine once, into the tree's node_modules/.cache (or the folder
# VIBE64_ENGINE_PROOF_CLIS_DIR names), and copied into the VM's runtime pack folder, root's and read-only. Each is the
# version VIBE64_ENGINE_PROOF_CLIS names (default below). VIBE64_PROOF_VM_IMAGE names the image (default
# images:ubuntu/26.04); VIBE64_ENGINE_PROOF_ENGINES the engines to run (default claude,codex,opencode). Exit 0 only
# when the proof ran and every check passed.
set -euo pipefail

tree=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)
here=$tree/tooling/proof/engine-units
image=${VIBE64_PROOF_VM_IMAGE:-images:ubuntu/26.04}
clis=${VIBE64_ENGINE_PROOF_CLIS:-@anthropic-ai/claude-code@2.1.308 @openai/codex@0.162.1 opencode-ai@1.18.31}
clis_dir=${VIBE64_ENGINE_PROOF_CLIS_DIR:-$tree/node_modules/.cache/vibe64-engine-proof-clis}
engines=${VIBE64_ENGINE_PROOF_ENGINES:-claude,codex,opencode}
workspace=proof
# The runtime pack folder: root's, read-only to the workspace's account, as a host's runtime packs are.
packs=/opt/vibe64-proof-packs
if incus list --format csv > /dev/null 2>&1; then incus=(incus); else incus=(sudo -n incus); fi
I() { "${incus[@]}" "$@" < /dev/null; }
vm=vibe64-engines-proof-$(od -An -N4 -tx4 /dev/urandom | tr -d ' ')

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  "${incus[@]}" delete --force "$vm" > /dev/null 2>&1 < /dev/null || true
  if I list "^${vm}\$" --columns n --format csv | grep -q .; then
    echo "proof: $vm was not deleted" >&2
    exit 1
  fi
  echo "proof: deleted $vm"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

[ -e "$tree/node_modules/@local/vibe64-atomic-file/package.json" ] || {
  echo "proof: install the tree's dependencies first (npm ci in $tree)" >&2; exit 2; }

# The engines' CLIs, installed once with this machine's npm; a different list installs again.
if [ "$(cat "$clis_dir/.proof-clis" 2> /dev/null || true)" != "$clis" ]; then
  echo "proof: installing $clis into $clis_dir"
  rm -rf "$clis_dir.new"
  # shellcheck disable=SC2086 # the list is a set of npm package specs
  npm install --global --prefix "$clis_dir.new" --no-fund --no-audit --loglevel=error $clis
  printf '%s\n' "$clis" > "$clis_dir.new/.proof-clis"
  rm -rf "$clis_dir"
  mv "$clis_dir.new" "$clis_dir"
fi
for cli in claude codex opencode; do
  [ -x "$clis_dir/bin/$cli" ] || { echo "proof: $clis_dir/bin/$cli is missing" >&2; exit 2; }
done

prefix=$(node --input-type=module -e \
  "process.stdout.write((await import('$tree/packages/vibe64-execution/src/host/hostAccounts.js')).DAEMON_USERNAME_PREFIX)")
owner=$prefix$workspace
helper=$tree/packages/vibe64-execution/src/host/execHelper.js

echo "proof: launching $vm from $image"
I launch "$image" "$vm" --vm -c limits.cpu=4 -c limits.memory=6GiB -d root,size=16GiB > /dev/null
up=0
for _ in $(seq 1 90); do I exec "$vm" -- true 2> /dev/null && { up=1; break; }; sleep 2; done
[ "$up" = 1 ] || { echo "proof: $vm's agent never answered" >&2; exit 1; }

# This machine's node, and the tree (its node_modules included, never .git or the CLIs) at the same path, root's and
# read-only to the workspace's account, as a host's release is. The helper is run as a file, as a host's installed
# helper is. The CLIs go into the runtime pack folder: the operator CLIs' pack, Node's, and `mn` (the stand-in) in the
# pack's managed commands, which every session's PATH has.
"${incus[@]}" file push --quiet --mode 0755 "$(command -v node)" "$vm/usr/local/bin/node"
tar -C "$tree" --exclude=./.git --exclude=./node_modules/.cache/vibe64-engine-proof-clis -cf - . | "${incus[@]}" exec "$vm" -- bash -c \
  "mkdir -p '$tree' && tar -C '$tree' --no-same-owner -xf - && chmod -R go-w '$tree' && chmod 0755 '$helper'"
tar -C "$clis_dir" -cf - . | "${incus[@]}" exec "$vm" -- bash -euo pipefail -c "
  install -d -o root -g root -m 0755 '$packs' '$packs/operator-clis' '$packs/managed-bin' '$packs/node26' '$packs/node26/bin'
  tar -C '$packs/operator-clis' --no-same-owner -xf -
  ln -s /usr/local/bin/node '$packs/node26/bin/node'
  install -o root -g root -m 0755 '$here/mn-stand-in.mjs' '$packs/managed-bin/mn'
  chmod -R go-w '$packs'
"

# Stand-ins for what a managed host's setup makes (README.md, "What is a stand-in"): the shared group and nix-users,
# the workspace's own account with its state folders and the editor's private state, the workspace's folders with the
# editor's payload folder and its services folder, the helper's settings (the runtime packs, and the folder of the
# account's home a host names for sessions: mn's, which keeps the keys it lends the workspace), and a sudo rule that
# lets that account run the helper alone, as a managed host's root command does. Git and Python come from the image's
# packages when it lacks them: public Vibe64 keeps sessions' sources in Git, and reads a session control's caller
# with python3.
I exec "$vm" -- bash -euo pipefail -c "
  if ! command -v git > /dev/null || ! command -v python3 > /dev/null || ! command -v script > /dev/null; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq > /dev/null
    apt-get install -y -qq git python3 util-linux ca-certificates > /dev/null
  fi
  getent group vibe64 > /dev/null || groupadd --system vibe64
  getent group nix-users > /dev/null || groupadd --system nix-users
  useradd --system --user-group --groups vibe64 --home-dir '/home/$owner' --shell /bin/bash '$owner'
  for folder in '/home/$owner' '/home/$owner/.local' '/home/$owner/.local/state' '/home/$owner/.local/state/vibe64' \
      '/home/$owner/.local/state/vibe64/editor-private'; do
    install -d -o '$owner' -g vibe64 -m 0700 \"\$folder\"
  done
  printf '[user]\n\tname = Proof Person\n\temail = person@example.test\n' > '/home/$owner/.gitconfig'
  chown '$owner':vibe64 '/home/$owner/.gitconfig'
  install -d -o root -g vibe64 -m 0750 /var/lib/vibe64
  install -d -o '$owner' -g vibe64 -m 0750 '/var/lib/vibe64/$workspace'
  install -d -o '$owner' -g vibe64 -m 2770 '/var/lib/vibe64/$workspace/tmp'
  install -d -o '$owner' -g vibe64 -m 0700 '/var/lib/vibe64/$workspace/tmp/managed-execution-payloads'
  install -d -o '$owner' -g vibe64 -m 0700 '/var/lib/vibe64/$workspace/services' '/var/lib/vibe64/$workspace/services/opencode'
  install -d -o root -g root -m 0755 /etc/vibe64
  printf '%s\\n' VIBE64_RUNTIME_PACK_ROOT=$packs VIBE64_SESSION_HOME_FOLDERS=.config/mn > /etc/vibe64/exec-helper.env
  echo '$owner ALL=(root) NOPASSWD: /usr/local/bin/node $helper execute, /usr/local/bin/node $helper execute *' \
    > /etc/sudoers.d/90-$owner
  chmod 0440 /etc/sudoers.d/90-$owner
  visudo -cq
"

echo "proof: systemd $(I exec "$vm" -- systemctl --version | head -1), kernel $(I exec "$vm" -- uname -r)"
# OpenCode installs its plugin and model provider packages from npm as it loads them, as on a host.
if I exec "$vm" -- timeout 15 python3 -c "import urllib.request; urllib.request.urlopen('https://registry.npmjs.org/-/ping', timeout=10)" \
    > /dev/null 2>&1; then echo "proof: the VM reaches the npm registry"; else echo "proof: the VM does not reach the npm registry"; fi
echo "proof: engines $(I exec "$vm" -- sh -c "for cli in claude codex opencode; do printf '%s ' \"\$cli \$('$packs/operator-clis/bin/'\$cli --version 2>&1 | head -1)\"; done")"
log=$(mktemp)
echo "proof: running the engine units proof as $owner ($engines)"
set +e
# As the editor runs: the account's own group first, and the shared group beside it (runuser's initgroups), with the
# workspace's temporary folder as its TMPDIR.
I exec "$vm" --cwd "$tree" -- runuser -u "$owner" -- env -i HOME="/home/$owner" PATH=/usr/local/bin:/usr/bin:/bin \
  LANG=C.UTF-8 TMPDIR="/var/lib/vibe64/$workspace/tmp" VIBE64_ENGINE_PROOF_PACK_ROOT="$packs" \
  VIBE64_ENGINE_PROOF_ENGINES="$engines" timeout 1500 node "$here/proof.mjs" > "$log" 2>&1
status=$?
set -e
cat "$log"
passed=$(grep -c '^PASS ' "$log" || true)
failed=$(grep -c '^FAIL ' "$log" || true)
rm -f "$log"
if [ "$status" = 0 ] && [ "${failed:-0}" = 0 ] && [ "${passed:-0}" -ge 1 ]; then
  echo "proof: passed ($passed checks)"
  exit 0
fi
echo "proof: failed (exit $status, $passed passed, $failed failed)" >&2
exit 1
