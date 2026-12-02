# The session escape proof on a real systemd

A session (an agent, an AI terminal, a Preview, a project's own packages) runs
as the workspace's own account, the account the editor runs as, in a unit the
exec helper starts. `tests/server/sessionEscapesHost.unit.test.js` plays one:
each test starts a unit through the helper, as a managed host's editor does
(`sudo -n` the helper, for that account), and attacks the editor's state from
inside it. Every other run, CI included, skips those tests, because none has
root's systemd, the helper's `sudo -n` rule or a workspace account.

`run.sh` runs them where they can run: inside a disposable Incus VM it
launches, then deletes by its exact name on every exit, failures and
interruptions included, and checks the VM is gone. It needs a machine whose
Incus runs VMs (its own `incus`, else `sudo -n incus`), `node` on PATH and the
tree's dependencies installed (`npm ci`), which the VM gets with the tree:

```sh
tooling/proof/session-escapes/run.sh
```

`VIBE64_PROOF_VM_IMAGE` names the image (default `images:ubuntu/26.04`). It
prints the VM's systemd and kernel versions, and exits 0 only when the tests ran
and passed; a skip fails it.

## What it covers, and what is a stand-in

Inside the VM, `run.sh` makes by hand what a managed host's setup would make:

- **The workspace's own account** (the helper's `DAEMON_USERNAME_PREFIX` and
  `proof`), the shared `vibe64` group and `nix-users`, which every daemon unit
  joins.
- **The account's state folders** (`~/.local/state/vibe64`) and the editor's
  private state below them, holding a secret the tests look for, and the
  workspace's folders (`proof` in the helper's `MANAGED_ROOT`, its `tmp` and
  the editor's payload folder there), with a managed host's owners and modes.
- **Two managed databases' folders** below the workspace's `services`, each
  with an administrator's password, one with a `data` folder, and a project's
  SQLite database in `services/sqlite`.
- **The helper's settings** (`exec-helper.env` in its `HOST_SETTINGS_ROOT`):
  the Staging area (`VIBE64_STAGING_AREA_ROOT`), the services folders sessions
  use (`VIBE64_SESSION_SERVICE_FOLDERS=sqlite`), those managed services own
  (`VIBE64_MANAGED_SERVICE_FOLDERS=mariadb postgresql`) and the private builds'
  root (`VIBE64_PRIVATE_BUILDS_ROOT=/var/lib/vibe64/runtime/builds`, root's
  `0711` folders, the workspace's folder there the account's `0700`), as a host
  whose homes start no programs names it. After the whole file has run, `run.sh`
  drops that setting and runs the private build tests again, with the builds in
  the editor's private state.
- **A Staging application's area** below it: root's folders down to the
  project's, and the daemon's handover folder there, holding the application's
  environment and start script.
- **A sudo rule** that lets that account run the helper's `execute` alone, as a
  managed host's root command does. The tests run as that account, as the
  editor does: its own group first, the shared group beside it.
- **The editor's controller lease**, which a Preview's runner holds while it
  runs: the tests listen on it themselves, in the daemon's runtime folder,
  which the helper makes at an execution's start.
- **Node as that account with the shared group as its own** (`sudo -g vibe64`),
  standing in for a host that started the editor that way, which a managed
  editor refuses, and for a managed service, which runs that way: the tests
  show it reads the first and not the editor, and that a session, in its own
  process space, reads neither.

Then the VM boots its own image as a system container (`systemd-nspawn` with
a user namespace of its own, files not remapped, the root read-only), as a
host that is itself a container runs, and starts a unit with the process space
the helper gives each execution (`PrivatePIDs=yes`), which must see itself as
PID 1: `systemd.exec(5)` says an unprivileged user manager is refused one when
`/proc` is masked, as `systemd-nspawn` masks it, and a host refused one would
start no execution at all.

The proof covers public's helper and the units it starts on a real systemd and
kernel. It does not prove how a host makes the account, its folders or its sudo
rule.
