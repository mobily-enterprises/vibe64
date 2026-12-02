#!/usr/bin/env bash
# The real-host proof that a session cannot reach the editor's privileges (README.md beside this file): the tests every
# other run skips in tests/server/sessionEscapesHost.unit.test.js, run inside a disposable Incus VM this launches, as
# the workspace's own account, which may run the exec helper through `sudo -n` as a managed host's editor does. Each
# test plays a session: a command in a unit the helper starts, as that account, attacking the editor's state. The VM
# is deleted by its exact name on every exit, a failed or interrupted proof included, and its deletion is checked.
#
# Run from any directory, on a machine whose Incus runs VMs (its own `incus`, else `sudo -n incus`), with node and
# python3 on PATH and the tree's dependencies installed (npm ci):
#   tooling/proof/session-escapes/run.sh
# VIBE64_PROOF_VM_IMAGE names the image (default images:ubuntu/26.04). Exit 0 only when the proof ran and passed.
set -euo pipefail

tree=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)
image=${VIBE64_PROOF_VM_IMAGE:-images:ubuntu/26.04}
workspace=proof
if incus list --format csv > /dev/null 2>&1; then incus=(incus); else incus=(sudo -n incus); fi
I() { "${incus[@]}" "$@" < /dev/null; }
vm=vibe64-escapes-proof-$(od -An -N4 -tx4 /dev/urandom | tr -d ' ')

cleanup() {
  local status=$? said="" attempt
  trap - EXIT INT TERM
  # A left VM holds its memory and disk until someone deletes it, so a refused deletion is tried twice more, and its
  # last answer is printed (one, right after the system container step, once left the VM running without a word).
  # A proof that stops before its launch has no VM to delete; the list below says whether one is left.
  for attempt in 1 2 3; do
    said=$("${incus[@]}" delete --force "$vm" 2>&1 < /dev/null) && break
    I list "^${vm}\$" --columns n --format csv | grep -q . || break
    [ "$attempt" = 3 ] || sleep 5
  done
  # Listed on its own: in a pipeline a list that failed read as "not listed", and the proof said it deleted the VM.
  local listed
  listed=$(I list "^${vm}\$" --columns n --format csv) || { echo "proof: cannot list $vm to check that it was deleted" >&2; exit 1; }
  if [ -n "$listed" ]; then
    echo "proof: $vm was not deleted: $said" >&2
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

prefix=$(node --input-type=module -e \
  "process.stdout.write((await import('$tree/packages/vibe64-execution/src/host/hostAccounts.js')).DAEMON_USERNAME_PREFIX)")
owner=$prefix$workspace
helper=$tree/packages/vibe64-execution/src/host/execHelper.js

echo "proof: launching $vm from $image"
I launch "$image" "$vm" --vm -c limits.cpu=2 -c limits.memory=4GiB -d root,size=12GiB > /dev/null
up=0
for _ in $(seq 1 90); do I exec "$vm" -- true 2> /dev/null && { up=1; break; }; sleep 2; done
[ "$up" = 1 ] || { echo "proof: $vm's agent never answered" >&2; exit 1; }

# This machine's node, and the tree (its node_modules included, never .git) at the same path, root's and read-only to
# the workspace's account, as a host's release is. The helper is run as a file, as a host's installed helper is.
"${incus[@]}" file push --quiet --mode 0755 "$(command -v node)" "$vm/usr/local/bin/node"
tar -C "$tree" --exclude=./.git -cf - . | "${incus[@]}" exec "$vm" -- bash -c \
  "mkdir -p '$tree' && tar -C '$tree' --no-same-owner -xf - && chmod -R go-w '$tree' && chmod 0755 '$helper'"

# Stand-ins for what a managed host's setup makes (README.md, "What is a stand-in"): the shared group and nix-users,
# the workspace's own account with its state folders and the editor's private state (holding a secret the proof looks
# for), the workspace's folders with the editor's payload folder, and a sudo rule that lets that account run the
# helper alone, as a managed host's root command does.
I exec "$vm" -- bash -euo pipefail -c "
  command -v python3 > /dev/null
  getent group vibe64 > /dev/null || groupadd --system vibe64
  getent group nix-users > /dev/null || groupadd --system nix-users
  useradd --system --user-group --groups vibe64 --home-dir '/home/$owner' --shell /bin/bash '$owner'
  for folder in '/home/$owner' '/home/$owner/.local' '/home/$owner/.local/state' '/home/$owner/.local/state/vibe64' \
      '/home/$owner/.local/state/vibe64/editor-private'; do
    install -d -o '$owner' -g vibe64 -m 0700 \"\$folder\"
  done
  install -o '$owner' -g vibe64 -m 0600 /dev/null '/home/$owner/.local/state/vibe64/editor-private/secret'
  echo editor-private-secret > '/home/$owner/.local/state/vibe64/editor-private/secret'
  install -d -o root -g vibe64 -m 0750 /var/lib/vibe64
  install -d -o '$owner' -g vibe64 -m 0750 '/var/lib/vibe64/$workspace'
  install -d -o '$owner' -g vibe64 -m 2770 '/var/lib/vibe64/$workspace/tmp'
  install -d -o '$owner' -g vibe64 -m 0700 '/var/lib/vibe64/$workspace/tmp/managed-execution-payloads'
  # Two managed databases' folders below the workspace's services, each with its administrator's password, one with
  # its data, and the folder of a project's SQLite database, which its sessions open.
  for folder in services services/postgresql services/postgresql/data services/mariadb services/sqlite; do
    install -d -o '$owner' -g vibe64 -m 0700 \"/var/lib/vibe64/$workspace/\$folder\"
  done
  install -o '$owner' -g vibe64 -m 0600 /dev/null '/var/lib/vibe64/$workspace/services/sqlite/shop.sqlite'
  echo project-database > '/var/lib/vibe64/$workspace/services/sqlite/shop.sqlite'
  install -o '$owner' -g vibe64 -m 0600 /dev/null '/var/lib/vibe64/$workspace/services/postgresql/admin-password'
  echo service-admin-secret > '/var/lib/vibe64/$workspace/services/postgresql/admin-password'
  install -o '$owner' -g vibe64 -m 0600 /dev/null '/var/lib/vibe64/$workspace/services/mariadb/admin-password'
  echo other-service-secret > '/var/lib/vibe64/$workspace/services/mariadb/admin-password'
  install -d -o root -g root -m 0755 /etc/vibe64
  # The helper's settings, which root alone writes: the Staging area, which folders of a workspace's services its
  # sessions use and which its managed services own, and the private builds' root.
  printf '%s\\n' VIBE64_STAGING_AREA_ROOT=/srv/vibe64-staging VIBE64_SESSION_SERVICE_FOLDERS=sqlite \\
    'VIBE64_MANAGED_SERVICE_FOLDERS=mariadb postgresql' VIBE64_PRIVATE_BUILDS_ROOT=/var/lib/vibe64/runtime/builds \\
    > /etc/vibe64/exec-helper.env
  # The private builds' root the settings name, as a host whose homes start no programs keeps it: root's folders, and
  # the workspace's folder there the daemon's alone.
  install -d -o root -g root -m 0711 /var/lib/vibe64/runtime /var/lib/vibe64/runtime/builds
  install -d -o '$owner' -g vibe64 -m 0700 '/var/lib/vibe64/runtime/builds/$workspace'
  # A Staging application's area, as the helper makes it: root's folders down to the project's, and the daemon's
  # handover folder there, holding the application's environment and start script.
  for folder in /srv/vibe64-staging /srv/vibe64-staging/$workspace /srv/vibe64-staging/$workspace/shop; do
    install -d -o root -g root -m 0711 \"\$folder\"
  done
  install -d -o '$owner' -g vibe64 -m 2750 /srv/vibe64-staging/$workspace/shop/handover
  install -o '$owner' -g vibe64 -m 0640 /dev/null /srv/vibe64-staging/$workspace/shop/handover/environment
  echo STAGING_SECRET=staging-env-secret > /srv/vibe64-staging/$workspace/shop/handover/environment
  printf '#!/bin/sh\\nexec true\\n' > /srv/vibe64-staging/$workspace/shop/handover/start.sh
  chown '$owner':vibe64 /srv/vibe64-staging/$workspace/shop/handover/start.sh
  chmod 0750 /srv/vibe64-staging/$workspace/shop/handover/start.sh
  echo '$owner ALL=(root) NOPASSWD: /usr/local/bin/node $helper execute, /usr/local/bin/node $helper execute *' \
    > /etc/sudoers.d/90-$owner
  # And Node as that account with the shared group as its own, as a host that started the editor so would run it.
  echo '$owner ALL=(:vibe64) NOPASSWD: /usr/local/bin/node' >> /etc/sudoers.d/90-$owner
  chmod 0440 /etc/sudoers.d/90-$owner
  visudo -cq
"

echo "proof: systemd $(I exec "$vm" -- systemctl --version | head -1), kernel $(I exec "$vm" -- uname -r)"
log=$(mktemp)
echo "proof: running the session escape proof as $owner"
set +e
# As the editor runs: the account's own group first, and the shared group beside it (runuser's initgroups).
I exec "$vm" --cwd "$tree" -- runuser -u "$owner" -- env -i HOME="/home/$owner" PATH=/usr/local/bin:/usr/bin:/bin \
  VIBE64_SESSION_ESCAPES_TEST_OWNER="$owner" \
  node --test --test-timeout=240000 --test-reporter=spec tests/server/sessionEscapesHost.unit.test.js \
  > "$log" 2>&1
status=$?
set -e
cat "$log"
passed=$(sed -n 's/^ℹ pass \([0-9]*\)$/\1/p' "$log")
skipped=$(sed -n 's/^ℹ skipped \([0-9]*\)$/\1/p' "$log")
rm -f "$log"
[ "$status" = 0 ] || { echo "proof: failed (exit $status)" >&2; exit 1; }
[ "${passed:-0}" -ge 1 ] && [ "${skipped:-1}" = 0 ] || { echo "proof: did not run (pass ${passed:-?}, skipped ${skipped:-?})" >&2; exit 1; }

# The private builds where a host names no root of their own: in the editor's private state. The same tests, again.
echo "proof: running the private build tests again with the builds in the editor's private state"
I exec "$vm" -- sed -i '/^VIBE64_PRIVATE_BUILDS_ROOT=/d' /etc/vibe64/exec-helper.env
log=$(mktemp)
set +e
I exec "$vm" --cwd "$tree" -- runuser -u "$owner" -- env -i HOME="/home/$owner" PATH=/usr/local/bin:/usr/bin:/bin \
  VIBE64_SESSION_ESCAPES_TEST_OWNER="$owner" \
  node --test --test-timeout=240000 --test-reporter=spec --test-name-pattern='private build' \
  tests/server/sessionEscapesHost.unit.test.js > "$log" 2>&1
status=$?
set -e
cat "$log"
builds_passed=$(sed -n 's/^ℹ pass \([0-9]*\)$/\1/p' "$log")
rm -f "$log"
[ "$status" = 0 ] || { echo "proof: the private build tests failed in the private state (exit $status)" >&2; exit 1; }
[ "${builds_passed:-0}" -ge 2 ] || { echo "proof: the private build tests did not run in the private state (pass ${builds_passed:-?})" >&2; exit 1; }

# A host that is itself a system container, with a user namespace of its own and its image read-only: the process space
# the helper gives each execution (accountUnitLines' PrivatePIDs=) needs the container's systemd to mount a fresh /proc
# there, which systemd.exec(5) says a masked /proc refuses an unprivileged user manager. Here the VM's own image boots
# that way (systemd-nspawn's own user namespace, files not remapped, root read-only) and starts a unit with it, as root
# would start the helper's, which must see itself as PID 1.
echo "proof: booting the VM's own image as a system container with a user namespace of its own"
I exec "$vm" -- bash -euo pipefail -c "
  DEBIAN_FRONTEND=noninteractive apt-get -qq update > /dev/null
  DEBIAN_FRONTEND=noninteractive apt-get -qq install -y systemd-container > /dev/null
  # The image: the VM's root filesystem alone, seen a second time (none of the VM's own mounts on it, its /run among
  # them), which carries the folder the container mounts on below /run, as a read-only image does.
  install -d /srv/v64-guest
  mount --bind / /srv/v64-guest
  install -d /srv/v64-guest/run/host
  # Its network of its own is never online: nothing waits for it, as such a host's container runner sees to.
  systemctl mask --quiet systemd-networkd-wait-online.service
  # systemd-run --quiet says nothing of a start that failed: the container's own log does.
  systemd-run --quiet --unit=v64-guest --service-type=notify --property=Delegate=yes --property=TimeoutStartSec=240 \\
    systemd-nspawn --quiet --directory=/srv/v64-guest --read-only --private-users=524288:65536 \\
    --private-users-ownership=off --keep-unit --register=no --notify-ready=yes --private-network --boot || {
    echo 'proof: the system container did not start; its log:' >&2
    journalctl --unit=v64-guest --no-pager --lines=60 >&2
    exit 1
  }
  trap 'echo \"proof: the system container step failed; its log:\" >&2; journalctl --unit=v64-guest --no-pager --lines=60 >&2' ERR
  supervisor=\$(systemctl show --property=MainPID --value v64-guest)
  init=\$(cut -d' ' -f1 /proc/\$supervisor/task/\$supervisor/children)
  [ \"\$(cat /proc/\$init/comm)\" = systemd ] || { echo \"proof: the container's first process is not systemd\" >&2; exit 1; }
  echo \"proof: the container's systemd is \$(nsenter --target \$init --all systemctl is-system-running || true)\"
  seen=\$(nsenter --target \$init --all systemd-run --quiet --wait --pipe --collect --uid=nobody --property=PrivatePIDs=yes \\
    /bin/cat /proc/1/comm)
  echo \"proof: in the container, a unit with its own process space reads its PID 1 as: \$seen\"
  systemctl stop v64-guest
  [ \"\$seen\" = cat ]
" || { echo "proof: an execution's process space failed inside a system container" >&2; exit 1; }
echo "proof: passed ($passed tests, none skipped, and an execution's process space inside a system container)"
