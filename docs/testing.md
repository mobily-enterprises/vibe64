# How this repository's tests run

`AGENTS.md` → **Test Execution Safety** holds the rules agents follow. This
page explains the machinery behind them.

## Concurrency

Test suites run in parallel by default, bounded by the machine's test budget,
JSKIT's `testConcurrency()` from `@jskit-ai/jskit-catalog/test-budget`:
`V64_TEST_CONCURRENCY` when set to a whole number (a test runner sharing a
machine sets it for each of its slots), otherwise half the CPUs, at least one.
`npm run test:full` and `npm run test:client` run that many test files at
once. Playwright runs on JSKIT's browser-test harness, `browserTestConfig()`
from `@jskit-ai/jskit-catalog/browser-tests`, with one worker and app server
for every two of those threads, at least one, as each worker also runs a
browser.

## Time budgets

Every test file, and each suite's files together, have a coarse time budget in
`tooling/test-time-budgets.json`: about five times the measured time, with a
floor for small files, and each suite's run a wall-clock bound of about three
times its parallel run on a busy test host. Each suite prints its ten slowest
files against their budgets.

Each browser test also has JSKIT's own budget in `test-time-bounds.json`:
`browser.testMs` (JSKIT's 30 s), or its measured exception in `browser.tests`,
by spec and title, with its measured time and reason. JSKIT's browser test time
reporter, one of `browserTestConfig()`'s reporters, fails a run naming each
test past its budget. A `--reporter` on Playwright's command line replaces the
config's reporters, so a run that passes one names that one too.

## Hangs

A hang fails fast instead of holding a run. A single-file run
(`npm test -- <file>`) is JSKIT's `jskit test` under `test-time-bounds.json`:
each test fails by name at `testMs` there (JSKIT's 10 s), or at its file's
own bound when the file has one, a file is stopped by name at twice its bound
(30 s for a file without its own entry), and a file whose process is still
alive `lingerMs` (3 s) after its last test and `after` hooks is stopped, naming
what it left open; a file that needs longer has its own measured entry there,
with its reason (`{ "ms": <ms>, "reason": "<why, measured>" }`), which plain
`jskit check` asks of a bound added or raised.
A single client file (`npm run test:client:file -- <file>`) fails a stuck test
at 5 s and a stuck hook at 10 s (Vitest's `testTimeout` and `hookTimeout`), and
stops at its budget when its import never settles.

In `npm run test:full`, each test
has the server suite's `testMs` as a hard deadline and fails by name past it;
its file then ends with its other tests, even when the hung test left a server
or timer open, and its whole report still reaches the runner: a file whose
report ends before its summary fails the run instead of losing its last tests
silently. A file that never ends otherwise, because its module never reaches
its tests or its `after` hooks never finish, is stopped by name at twice its
budget by JSKIT's file stop, the one `jskit test` uses. A test counts under the file whose process ran it (Node's
`entryFile`, from 26.6), so tests a file imports from another test file, which
its CI shard may not run, never look cut. The whole run stops at its wall-clock bound, and each CI job has a
`timeout-minutes` above the bounds of the suites it runs. A test that waits for
a hold, a child or an event also stops waiting when the work it waits on has
already ended.

## A whole run once per tree

`npm run verify` is `jskit verify` (JSKIT's guide,
[A check runs once per tree](https://mobily-enterprises.github.io/jskit-ai/guide/framework/typed-features#a-check-runs-once-per-tree)):
it runs the parts package.json's `jskitVerify` declares (lint, the Genesis
check, the server suite, the client suite, the browser suite, the build and the
package boundaries) in order, stopping at the first that fails. A whole run that passes
records exactly what it checked: the tree of `HEAD` with no working change, the
installed dependencies, the `VIBE64_*` settings (one that names a checkout, such
as a selected JSKIT or Genesis source, by that checkout's tree), Node's version
and the parts, in `node_modules/.cache/jskit/verify-passes/`. The next whole run
on the same inputs prints that record and runs nothing. A checkout with working
changes, a failed or interrupted run, a tree that changed while it ran and a
run given files (`npm run verify -- <file>`, which go to the last part) run and
record nothing. Remove the record to run the check again.

## CI

CI runs every check of `npm run verify` in parallel jobs, the server and browser
suites in shards: `npm run test:full -- --shard=I/N` runs every Nth server test
file from the Ith (Node's `--test-shard`), so the N shards together run every
file once, and `npm run test:e2e -- --shard=I/N` runs its share of the browser
tests (Playwright splits by test, since the config is `fullyParallel`). No
nightly run repeats the browser suite: every push runs it.

In a session, the Stack's `## Verification` declares each of these parts as its
own entry (`lint`, `genesis`, `server`, `client`, `browser`, `build`,
`packages`), so a whole run, a plan's final check among them, runs them side by
side on the test machines. A test script names no test file or folder (the
folder is only in its runner's config), so a check of named files runs exactly
the files given (`tests/server/testCommand.unit.test.js` refuses one that does).

## What every test process loads

- `tooling/test-host-path-guard.mjs`, in every test process,
  `npm run test:full` and `npm run test:client` included, which run with
  `APP_ENV=test`, as `jskit test` gives it, whatever the shell says (a shell
  whose `APP_ENV` is `staging` or `production` runs none). It allows a test's own `TMPDIR` and
  checkout wherever a host keeps them, and the run's `TMPDIR` too, which the
  runner names in the guard's `NODE_OPTIONS` entry (`withHostPathGuard`): a
  command a test starts with a `TMPDIR` of its own (a session's Preview) still
  changes the folders the test gave it there; a sibling, or a system root
  named as either, stays refused. Nor may a test change Vibe64 state it did
  not make (7 and 8 Dec 2026: test runs in a workspace's session wrote their
  throwaway projects' session records into its real
  `~/.local/state/vibe64/projects`): the guard refuses any change below the
  account's state roots, those of its passwd home and those the runner names
  in the guard's entry from the environment it started with
  (`accountStateRoots`: `VIBE64_SYSTEM_ROOT`, the folder below
  `VIBE64_PROJECTS_ROOT`, `XDG_STATE_HOME` and `HOME`), and below the run
  home's own `.local/state/vibe64`, which a test naming no state root would
  share with every other file. A test gives the code under test its own roots
  (`explicitSystemRoot`, `projectRuntimeRoot` inside `withTemporaryRoot`,
  `env: {}` with its own `home`). A host project's runs load the same guard in its
  state scope alone (`withStateRootGuard`, `scope=state`).
- `tooling/test-skip-disk-flush.mjs`, in every server test process and each
  Node child it starts: a durable write's flush (fsync, fdatasync) still checks
  its descriptor but no longer waits for the disk. Nothing a test writes has to
  survive a power cut, and on a shared test host those waits were most of a
  session test's time. A test that proves a write durable still sees every
  flush call, in order (`tests/server/durableWriteTrace.js`).
- An environment without the Vibe64 session the shell belongs to, from every
  runner (`withoutHostSession` in `tooling/run-targeted-tests.mjs`; the client
  runners take it, with the run home below, from `clientTestEnvironment` in
  `tooling/run-client-tests.mjs`): no
  `VIBE64_SYSTEM_ROOT`, `GENESIS_*` or `VIBE64_CODEX_GIT_COMMAND_*`, and no
  managed Git wrapper on `PATH`. A test that needs one of these sets its own.
- A home of the run's own, from every runner (`withRunHome` in
  `tooling/run-targeted-tests.mjs`): `HOME`, the XDG config, cache, data and
  state folders (which follow `HOME`) and npm's cache inside the run's `TMPDIR`, removed when the
  runner ends, so no test reads the account's Git identity, npm or tool
  settings. Its Git reads no system settings either (`GIT_CONFIG_NOSYSTEM=1`),
  and no `GIT_*` variable of the account's reaches a test: neither the
  settings an environment passes Git (`GIT_CONFIG_COUNT` with its keys and
  values, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_GLOBAL`), nor those that act as
  settings (`GIT_TEMPLATE_DIR`), nor a Git identity (`GIT_AUTHOR_*`,
  `GIT_COMMITTER_*`), nor the repository a runner started from a Git hook
  inherits (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and the rest), so no
  test needs Git isolation of its own. A test that needs a Git identity, or a person's home, gives its
  own. Only Playwright's browsers stay the account's (`PLAYWRIGHT_BROWSERS_PATH`),
  and the guard lets a test start a browser from that folder, as it lets it
  start the Node running it.
- `APP_ENV=test`, whatever the shell says, as `jskit test` gives it: the server
  runners (`withTestAppEnvironment` in `tooling/run-targeted-tests.mjs`),
  Vitest's `test.env` in `vite.config.mjs`, and `playwright.config.mjs`, which
  Playwright's runner and each worker load. A shell whose `APP_ENV` is staging
  or production is refused. A Vibe64 session's shell carries development, so
  only CI, which sets none, shows a place that gives none. A runtime a test
  builds itself takes no environment from its process: one with JSKIT's
  realtime provider gives it `"runtime.env": { APP_ENV: "test" }`, or the
  provider refuses to start (`tests/server/testRunAppEnv.unit.test.js` proves
  each).

## Tools a Linux test host needs

The managed-source ACL contract
([`managed-session-filesystem-contract.md`](managed-session-filesystem-contract.md))
is proved with `getfacl` and `setfacl` (the `acl` package). A test that runs
either asks `linuxAclToolsPresent` (`tests/server/linuxAclTestHelpers.js`)
first: off Linux it skips, as there is nothing to prove, and on a Linux host
without them it fails, naming the missing tool, so the host gets the package
instead of a pass without the proof. `tests/server/aclToolsRule.unit.test.js`
refuses a test that runs an ACL tool without asking.

## A test an operator runs on a prepared host

`tests/server/vibe64StagingSandboxAllowances.integration.test.js` proves a
Deployment's `Sandbox allows:` on a real host: it runs the exact unit lines the
exec helper gives an application's commands (`accountUnitLines` in
`packages/vibe64-execution/src/host/systemdUnits.js`) as transient systemd units
through sudo, and shows that `fuse` and `gvisor` each allow what they name and
need every namespace, system call group and device they add. It needs
passwordless sudo, systemd, util-linux's `unshare` and `mount`, `/dev/fuse`,
unprivileged user namespaces and gVisor's `runsc`, which no test machine has, so
every other run skips it and says why. The unit tests
(`tests/server/vibe64ExecutionStagingAccounts.unit.test.js`) compare those lines
as text, so only this run notices a line systemd no longer honours. Run it on a
host with those prerequisites after changing the sandbox lines in
`systemdUnits.js` or the allowances the exec helper accepts, and after a host
moves to another systemd, kernel or gVisor release:

```sh
VIBE64_TEST_STAGING_SANDBOX=1 VIBE64_TEST_RUNSC=/path/to/runsc \
  npm test -- tests/server/vibe64StagingSandboxAllowances.integration.test.js
```

## Tests an operator opts into

Two integration tests run a real outside service and are skipped unless an
operator sets their variable, so no automatic run reaches them:

- `tests/server/packagingAndroidSideload.integration.test.js`
  (`VIBE64_TEST_ANDROID=1`) builds an APK with Gradle, signs it with a sideload
  key made for the test and checks it with `apksigner`. It downloads Gradle
  dependencies, and keeps its JDK and Gradle/npm cache in
  `~/.cache/vibe64-publish-spike` unless `VIBE64_TEST_ANDROID_TOOLCHAINS` and
  `VIBE64_TEST_ANDROID_CACHE` name folders of the run's own; it needs
  `VIBE64_TEST_ANDROID_HOME`, an SDK installed after accepting its licence.
- `tests/server/packagingGithubReleases.integration.test.js`
  (`VIBE64_TEST_GITHUB_RELEASES=1`) creates and deletes a private repository
  with `gh`, so it needs a signed-in `gh` that may do that.

Run each by hand on a prepared host, naming the file as in the section above,
after changing `packages/vibe64-packaging`'s Android or GitHub Releases
destinations, the Capacitor shell template or the toolchain installers, and
before a release that changes them. The unit tests beside them
(`packagingGithubReleasesStandIn.unit.test.js`, `packagingAndroidPreflight.unit.test.js`)
cover only the requests and checks those destinations make.

The Verdaccio and pypiserver integration tests (`packagingNpm.integration.test.js`,
`packagingPypi.integration.test.js`) are part of every full run. They install
their registries once into `node_modules/.cache/vibe64-test-tools` from the real
npm and PyPI registries; a run that has not installed them and cannot reach
those registries (outbound network refused) skips them, naming the run that
covers them: Vibe64 Verify's server tests, which have network.

## Tests that start Playwright

A test that starts Playwright, or a wrapper or fixture that runs it, gives the
child `playwrightChildEnvironment(own)` from
`tests/server/playwrightChildEnvironment.js`, never `{ ...process.env, ... }`.
A test host's lane or an outer suite exports Playwright and JSKIT browser-test
settings, such as `PLAYWRIGHT_PORT` or `PLAYWRIGHT_WORKER_TARGETS`, which JSKIT's
harness reads as the child's own. The helper drops every `PLAYWRIGHT_` and
`JSKIT_BROWSER_` name the test process has except `PLAYWRIGHT_BROWSERS_PATH`,
then sets the child's own on top.
