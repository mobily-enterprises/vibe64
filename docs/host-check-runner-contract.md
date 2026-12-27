# Host check runner contract

Vibe64 decides when a plan's tests run and what their results mean; a host runs
them. A host that runs checks (on test machines, or where the session is)
provides Vibe64 a **check runner**, and its own `vibe64-helper check` group
calls Vibe64's **check policy** before and after each run. Without a check
runner, Vibe64 runs no test itself: an item's own check says the host runs no
checks, and one AI turn runs the plan's final check, the same Checking state,
reporting pass or fail.

What Vibe64 does with them is in the Program
(`genesis/program/conversation/direct-chat.md`) and, for the person, in
`docs/colleague-usage/plans.md` and `docs/colleague-usage/full-test-suite.md`.

## Imports and tokens

Everything comes from one module:

```js
import {
  TERMINALS_CHECK_RUNNER_TOKEN, // "vibe64.terminals.check-runner": the runner the host provides
  TERMINALS_CHECK_POLICY_TOKEN, // "vibe64.terminals.check-policy": the policy Vibe64 provides the host
  NO_CHECK_RUNNER,              // null: no runner
  assertCheckRunner             // the check Vibe64 makes of a runner when it receives one
} from "@local/vibe64-terminals/server/hostChecks";
```

- The host's feature **provides** its runner under `TERMINALS_CHECK_RUNNER_TOKEN`.
  The terminals feature takes it as an optional capability and checks it with
  `assertCheckRunner` at setup: an object with the functions `runNamedFiles`
  and `runWhole`, and optionally `endPlanCheck`, `runQuickCheck`,
  `runsBrowserChecks` and `runSuiteFiles`, or nothing.
- The terminals feature **provides** the check policy under
  `TERMINALS_CHECK_POLICY_TOKEN`. The host's feature requires it (or takes it
  as optional) and calls it from its own `vibe64-helper check` group.

## The check runner

### `runNamedFiles(request)`

Runs exactly the named test files of one Verification check. Vibe64 calls it
for an item's own check (`vibe64-helper plan check --item N`): once on the
session's tree (green) and, for an item that adds behaviour, once on the
before-change worktree (red).

Its `request` holds:

| Field | Type | Meaning |
|---|---|---|
| `session` | object | The session: `sessionId` (and `id`), its source descriptor's fields and its `metadata` (`source_path`, `connected_copies`, …). |
| `label` | string | The Verification check's label in the Stack's `## Verification`. |
| `argv` | string[] | The check's command for named files: its `## Test files` entry, or else its Verification command. |
| `files` | string[] | The test files, relative to the session source's root, sorted as the item names them. A name the session's source doesn't hold may still be a file of the check: a runner's own name for a file of another checkout (a connected repository's tests, say). A check whose runner lists its files decides by its listing; one whose runner takes its operands as they are refuses it as missing. |
| `runArgv` | string[] | The command that runs exactly those files (`namedFilesPlan` in `@local/vibe64-genesis/server`): `argv` with the files after it (after `--` for an npm script). |
| `resultsArgv` | string[], optional | `runArgv` with the options its runner's per-test report needs (node's JUnit report on stderr, vitest's verbose report, Playwright's list report; `namedFilesPlan`'s `resultsArgv`). Run it in place of `runArgv` where given, and answer its whole `output`: Vibe64 reads the run's verdict from that report. |
| `listArgv` | string[] \| null | The runner's own listing, which runs no test: run it first, and run `runArgv` only when it lists exactly `files`. Null: the runner takes exactly the operands it is given (`node --test`), so they are its listing. |
| `cwd` | string | The absolute folder to run in: the session source's root, or the before-change worktree beside it, in the session's `check-copies` (below). |
| `red` | boolean | True for the before-change run: Vibe64 expects it to fail. |
| `connected` | `{ name, path }[]`, optional | Red runs only: the session's connected copies as they were when the plan began, each a worktree Vibe64 made beside the source (below). Run with each `path` in place of the session's copy of that `name` (`connected/<name>` beside the source), as that copy would be sent and laid out; a copy it doesn't name is used as it is. |
| `itemCheck` | boolean, optional | True for a run of an item's own check, sent only to a runner that has `endPlanCheck` (below). |
| `item` | integer, optional | The item's number (1 for the first), sent with `itemCheck`. |
| `proof` | boolean, optional | True for a pass's fix check's runs (`vibe64-helper pass fix check`). Vibe64 never answers such a run from a stored pass; a host runs it as any other. |
| `onStarted` | function, optional | Call it with the run's id (the `runId` it will answer) as soon as the host has made the run, before it waits or runs: a plan check that answers before its runs end names the checks it is still running. A host that never calls it still works; the answer then names no check. |

It answers one of:

- `{ command, counts, exit, runId, failedFiles }`, what ran:
  - `command` (string): the command line as the host ran it, for the person.
  - `counts` (object): the runner's counts. Give `{ passed, failed, skipped }`
    (numbers) where the runner reports them. Vibe64 records and shows the
    object as it is.
  - `exit` (integer): the run's exit status. `0` is a pass; anything else fails.
  - `runId` (string): the host's id of the run, which the person can follow
    (`vibe64-helper check follow <id>`).
  - `failedFiles` (string[]): the test files the runner's own output names as
    failed, as it printed them (a path from its own folder is fine); `[]` when
    it named none. Never a guess: a run that failed before naming a file (a
    setup step, a crash, a time limit) answers `[]`. When the answer carries
    `output`, Vibe64 reads the failed files from it itself and this is not read.
  - `output` (string): the run's whole output, passed or failed: its
    runner's per-test report begins with the run, so an end of it reads only
    its last tests.
    Vibe64 reads the run's verdict from the tests it names, never from `exit`
    alone: red holds only when a named test ran and failed, green only when
    every named file ran a test and all passed, and a run that ran none of the
    named tests ("runner <runner> ran none of <files>"), or whose results can't
    be read (no `output`), proves nothing, so the item stays **Built** and a
    fix check is refused. Vibe64 also reads what failed from it with the
    runner's own knowledge (below), so an item's run on the session's tree
    whose last run failed runs only the files that failed.
- `{ refusal: { reason, fix, listed } }`, nothing ran: the listing did not list
  exactly `files`, a file is missing, or the host can't run the check. When the
  listing names only some of `files`, `listed` (optional, string[]) names those
  it does, as they were given. Each file goes to the check whose listing names
  it: Vibe64 asks each Verification check with the files no earlier one took,
  runs a check that refused with `listed` again with exactly those, so each
  check runs once with its own files, and refuses a file no check lists by name
  ("no part of the Verification lists …", pointing to `## Test files` and
  `vibe64-helper spec test-files`). A check
  whose runner takes only some kinds of file (go test, only `_test.go` files) is
  asked only with those. An item of several checks' files answers their
  commands joined by `; `, the first failing exit, their counts summed, their
  run ids and each check's own answer in `parts`. Files a check refused for a reason of its own (it listed them and
  then ran nothing, or never sent `listed`) are refused with that check's
  `reason` and `fix`, which the item shows, staying **Built**.
  A listing that ran and exited otherwise than 0 adds `listing` (optional,
  `{ exit, output, runId }`: its exit code, its output's end and the refused
  check's id). On a red run only, Vibe64 reads it with the runner's own
  knowledge (Genesis's `listingLoadFailures`, for a runner whose listing loads
  the files): when every error it printed names a named file, a module that
  file imports or a name it imports from one, the files that couldn't load
  failed there, and the red run holds with the listing's exit, its check id and
  each file's error lines. Any other failed listing, and every green one, stays
  a refusal.

The host runs only the Stack's declared check, planned and listed as above,
never `argv` as it is: a request whose check the Stack in `cwd` doesn't declare
is a refusal, since its exit would prove an item.

### `endPlanCheck({ session, item })` (optional)

Vibe64 calls it once when an item's own check ends, after all its runs,
however it ended: green failed, no red run was needed, a run was refused or
threw, or both ran. `session` is as above; `item` is the item's number, as its
runs sent it. It may answer a promise, which Vibe64 awaits.

It lets a host keep one place for an item's runs. Between a run with
`itemCheck: true` and this call, the host may keep that run's place (its
machine, its slot, the session's turn where the session's checks take turns)
for the check's next run. That run then takes the place at once instead of
queuing again behind other checks. This call lets the kept place go. A host
should also let it go after a bounded time of its own, since a check whose
process ends early never calls it.

Checks of different items of one session run at once, each sending its runs
as soon as it starts, so the host places each as any check (a free
test-machine slot). A second check of an item whose check is running joins
it and sends nothing. A host keeps each item's place apart, by the session
and `item`: one place for the whole session would let one item's check end
or take another's.

A runner without `endPlanCheck` gets no `itemCheck` or `item` field, and
nothing else changes.

### `runsBrowserChecks()`, optional

Answers a promise of `true` when the host runs a Browser suite's test files
now (through a Verification check that runs the suite, or with
`runSuiteFiles` through the suite's own command), on a test machine with a
browser and the check's own databases, and `false` otherwise: a host with test machines
answers whether one takes the workspace's checks now, since machines come and
go. Vibe64 calls it once in each item's check or fix proof that names a Browser
suite's file, and never in one that names none. A call that throws, rejects or hasn't
answered after 10 seconds counts as `false`. A runner without it runs no
browser test file.

An item's named file under a Stack Browser suite (a path its command gives its
runner, or its Playwright config's `testDir`) runs only through a Verification
check whose runner for it is the suite's own (JSKIT's `npm run test:e2e`,
Playwright's): when `runsBrowserChecks()` answers `true`, its item check asks
that check with it through `runNamedFiles`, green on the session's tree and
red on the before-change worktree, as any file, and the item's other files through their
own checks; no other check is asked with it, since another runner (a Node
one) would take it as it is and fail it. A spec new in the plan fails on the
base without a run, as any new file. A check of named files is never split
into shards: a part `## Test files` declares sharded (`Shards of`) runs its
declared command with the files, as a narrowed part of a whole run does.

When no Verification check runs the suite (the Stack declares its specs only
under `## Browser suites`), a runner with `runSuiteFiles` runs them through
the suite's own command (below).

Otherwise the item's check runs nothing and records why (`browserSuite`), with
the by-hand fix.

### `runSuiteFiles(request)`, optional

Runs exactly the named test files of one Stack Browser suite through the
suite's own command (its `Run`, in its `Workdir`), as `runNamedFiles` runs a
Verification check's: Vibe64 asks it only while `runsBrowserChecks()` answers
`true`, for a suite's file that no Verification check runs, in an item's check
and a pass's fix proof alike, green and red. Its `request` holds `session`,
`cwd`, `red`, `connected`, `itemCheck`, `item` and `proof` as `runNamedFiles`'
does, and:

| Field | Type | Meaning |
|---|---|---|
| `suite` | string | The suite's id in the Stack's `## Browser suites`. |
| `workdir` | string | The suite's Workdir, relative to `cwd`, where its command runs. |
| `files` | string[] | The test files, relative to `workdir`, as the suite's command takes them after it. |
| `runArgv` | string[] | The suite's command with the files after it (`namedFilesPlan`). |
| `resultsArgv` | string[], optional | `runArgv` with its runner's per-test report options (Playwright's `--reporter=list`): run it in place of `runArgv` and answer its whole `output`. |
| `listArgv` | string[] \| null | The runner's own listing (Playwright's `--list`), run first in `workdir`: run the files only when it lists exactly them. |

It runs on the host's test machine, never where the session's own commands
run, so the suite's own servers start from the tree under test (JSKIT's local
browser mode builds it), never a test target's: a change reverted on the red
side reaches what the spec drives. It answers as `runNamedFiles` does, a
refused listing's `listing` included; Vibe64 reads the run's paths from
`workdir`.

### `runQuickCheck(request)`, optional

The project's quick check, which Vibe64 runs instead of the whole
Verification when the chat's **Run full test suite after plan** is off, before
the plan is saved. The host runs it in the session's workspace, where its
source is, never queued for a separate test machine: it takes seconds, and the
chat's switch tells the person it runs there. Its `request` is `runWhole`'s,
and it answers as `runWhole` does (one part, by the check's label), or
`{ none: true }` for a project that has no quick check: the plan is then Done
without one. Its failure is a failed
final check's (the plan's one automatic fix, then the plan waits for the
person), for example `jskit check` in a source with
JSKIT installed. Its part may carry `argv` (string[]), the command it ran:
Vibe64 keeps its pass under it, so the next quick check on exactly the same
inputs is answered without running (without `argv`, Vibe64 reads it from
`command` after its `--`). A runner without it: with the switch off, nothing
runs.

### `runWhole(request)`

Runs the project's whole Verification once, as the plan's final check (its
Checking state): every `- Verify` entry of the Stack, each through its own
command, in the Stack's order, as one whole run of `vibe64-helper check` does,
**running every part even after one fails**, so the plan waits for the person
once with every failure, until the parts that ran have failed 20 tests or more: that many
means something systemic, so no further part starts (`notRun`,
`stoppedAfterFailures` below). Every part's run gets
`V64_TEST_MAX_FAILURES=20` in its environment, as it gets
`V64_TEST_CONCURRENCY`, so a runner that reads it stops itself mid-part; a
check of named files never gets it. Vibe64 calls it once the plan's
Review and Deslop has completed the plan, and again only after the plan's one
automatic fix, when the person's next message carries on a plan waiting at its
final check, when they press **Retry** on a plan that is on and waits at its
final check (the Resume of that waiting plan, which goes on with its next step
at once), when their Resume goes on with a paused plan whose next step is
its final check, or after an orderly restart (a planned stop or an update) while
it ran; never after a crash, and never for a part or an item's files after a
failure: a failed part reruns only what failed within this call (`narrowed`
below).

Its `request` holds:

| Field | Type | Meaning |
|---|---|---|
| `session` | object | As above. |
| `signal` | AbortSignal | Aborts when the plan starts waiting for the person while the check runs (the person pressed Stop; a message or Pause never stops a running check). Stop the run and answer a refusal with the parts finished so far (`parts`, below): Vibe64 keeps their passes, so the next run goes on where it stopped. |
| `onPart` | function, optional | Call it once per part, as the part's check is made, with `{ label, index, count, checkId? }` (`index` 1-based, `count` the declared parts, `checkId` the part's check, which `vibe64-helper check follow <checkId>` follows): the plan's record keeps it with the part's start, which `plan read` gives the AI (no person-facing text shows the id); the plan bar shows "Plan: waiting on background commands · the full test suite, part N of M (label)", and the chat's working line "Still working · waiting on background commands (the full test suite, part N of M)…". |
| `tree` | string | The session's tree as one id (each checkout's content and installed dependencies, the tree's part of a check's key below), "" when it can't be read. For the host's information: which parts need not run again is `answered`'s. |
| `onPartEnd` | function, optional | Call it with each part's run as that part ends, before the next one starts: `{ label, command, exit, counts, runId, failedFiles, output? }`, as in `parts` below (it may return a promise; waiting for it is the host's choice). Vibe64 keeps the part's pass at once, so a run right after Stop (the person's next message) answers the parts finished so far even while the stopped part is still being torn down. A part it was not given is kept from `parts` when the check answers. A failed part's failures are kept too, counting as cut short at the final check's limit (20), so the agent's check of that part asked again runs only what failed. |
| `answered` | object | The parts that passed on exactly what they check (the project's check records, which Vibe64 keeps from every part that ran to its exit, also before a stop), or whose pass carried over to a tree that changed only in the failed parts' failing test files, by label: each `{ command, counts, exit: 0, runId, failedFiles: [] }`, that pass's run. Answer it in `parts` as the part's run and don't run the part, so the next run (the automatic fix's, the person's next message or their Resume) goes on where the check stopped; call `onPart` only for the parts that run. A runner that ignores it runs every part. |
| `narrowed` | object | The parts that run only what failed (the final check's rule under [The project's check records](#the-projects-check-records)), by label: each `{ files: string[], line: string }`. `files` are the failing files from the part's last run, relative to the session's source root, as its runner named them (a runner that names failing tests gives their files, each rerun whole). Run such a part as `runNamedFiles` runs a check of named files: its declared Verification command, then `--`, then the files, planned by the host's named-files machinery from the Stack's `## Test files` entry; print `line` first (it says what reruns and why), call `onPart` and `onPartEnd` for it, and answer it under its label in `parts` as usual, with `argv` (string[]) the command it ran when it can. Vibe64 records the part's run as narrowed when the command it ran (its `argv`, else the words after `--` in its `command`) is not the declared one; its pass completes the part's pass. A runner that ignores it runs the part whole, which records as a whole run, as before, so nothing breaks. No command line crosses the contract: Vibe64 sends files, the host plans their run. A part the Stack's `## Test files` declares sharded (`Shards of`) that a host ran as shards answers its shards in `parts` as `shards: [{ k, n, exit, runId, counts }]`; when its report named no failing files, its entry here is `{ files: [], shards: { n, failed: number[] }, line }`: run only those shards, each with the `n` it ran with, never split again. |

It answers one of:

- `{ command, counts, exit, runId, failedFiles, parts, notRun?, stoppedAfterFailures? }`, with
  `command`, `counts`, `exit`, `runId` and `failedFiles` as above (`exit` the
  first failing part's), and:
  - `parts` (array): each part that ran, in the Stack's order:
    `{ label, command, exit, counts, runId, failedFiles, firstLines? }`,
    `label` as the Stack declares it. `firstLines` (string[], optional): a
    failed part's first error lines from its own output, at most 20, colours
    removed. `output` (string, optional): a failed part's last 256 KiB of
    output, which Vibe64 keeps what failed from, so the agent's whole check of
    that part asked again runs only what failed.
  - `notRun` (string[], optional): the labels of the parts not run because the
    parts before them failed 20 tests or more between them. The next run (the
    person's next message carries the plan on) runs them: a part not run is
    never recorded as passed.
  - `stoppedAfterFailures` (number, optional): the failing tests (20) after
    which the run stopped, when it did; a part whose counts can't be read adds
    none. The plan's message then leads with "Stopped after 20 failing tests:
    something systemic is likely." and its line says "Waiting for you: the
    final check stopped after 20 failures".
- `{ refusal: { reason, fix, part?, runId? }, parts? }`, the check couldn't go
  on (refused, lost, stopped by a time limit or by Stop): `part` the part it was
  in, `runId` the run to follow, and `parts` the parts that ran to their exit
  before it, as above, whose passes Vibe64 keeps.

Vibe64 reads every failing part (or the refusal): the plan waits for the person
with one message naming each failing part, its command and exit, the files its output
named and `vibe64-helper check follow <runId>` (the part's `runId`) for its full
log, with their `firstLines`, and any parts `notRun`. A pass finishes the plan.

### Timeouts and cancellation

Vibe64 passes the runner no time limit; `runWhole` gets an abort `signal`
(above). The host bounds each run with its own limits, as its `check` does, and
answers `{ refusal }` when it stops a run (a time limit, the session closing, a
machine lost). An answer that never comes keeps the plan Checking until the
person's Stop; a thrown error counts as a refusal (the plan waits for the
person: the check couldn't run), and an item's check records it on the item.

An item's check is Vibe64's own task, never its caller's: `vibe64-helper plan
check --item N` waits for it at most 25 minutes, five under an agent command's
30-minute limit. When the check is still going then, the command prints the
ids its runs gave through `onStarted` and exits 76, the exit a host's own
`vibe64-helper check` gives when its check outlives its call; the check goes
on and records its result. Running the command again for that item waits for
that check and gives its result, never starting a second one beside it.

### Where the runs happen

The host runs each request where its `check` would run that check: on a test
machine that serves the session, or where the session is. `cwd` is the session
source's root, or the before-change worktree beside it (with its `connected`
worktrees), so a host that sends checks to another machine sends that tree, as `vibe64-helper spec checks` describes ("A helper's
worktree"). The check gets what `vibe64-helper spec checks` lists under "What a
check gets": the tree as it is, the Workspace setup's Prepare steps, the test
budget (`V64_TEST_CONCURRENCY`, `PLAYWRIGHT_WORKERS`), a whole run's failure
limit (`V64_TEST_MAX_FAILURES`, each part of a whole run only), `APP_ENV=development`
and the Stack's declared names from the Development Env, and its databases
(`TEST_DB_NAME`, `BROWSER_TEST_DB_NAME`) from the host's development
provisioning, a set of its own on another machine.

Every command the host runs for a check, a listing included, gets the check's
id as `VIBE64_CHECK_ID`. Vibe64's own test runners (`npm test`, `npm run
test:full`, `npm run test:client:file`) refuse to run in the shell of a session
whose `vibe64-helper` has a `check` group unless it is set, printing the check
to run instead: there, tests run only through the host's check, every file in
one check, which the session's check terminal shows.

### The before-change worktree

For an item that adds behaviour, Vibe64 prepares the red run's worktree itself,
before calling `runNamedFiles` with `red: true`:

- It is at `check-copies/plan-check-<8 hex digits>` in the session's folder,
  beside the source and never inside it, a detached Git worktree of the
  commit the plan began at, recorded when it became current, even once a Save
  or Update rebased the session's work past it (else where the session's work
  leaves its canonical history, or HEAD).
- Each connected copy gets one too, at
  `check-copies/plan-check-<8 hex digits>-connected/<name>`: a detached
  worktree of the copy's commit when the plan began, which Vibe64 records with
  the plan's base (for a plan begun before it did, the commit the project's
  `vibe64.connections.lock.json` pinned at that base; a copy with neither is
  not given, and its run uses the copy as it is). It reuses the copy's
  installed dependencies as the source's worktree does. They reach the runner
  as `connected`; the runner uses each in place of that copy, so a test that
  lives in a connected repository runs on it as it was before the change.
- It holds that commit's files plus, as the session has them now, its Stack
  (`genesis/stack.md` and `genesis/version`) and the item's named test files
  the session's source holds, written through Git's own objects
  (`git hash-object -w`, then `git update-index` and `git checkout-index` in
  the worktree). Both runs so go by the session's Stack, its `## Test files`
  and Verification commands. Vibe64 reads the base's own Stack first, before
  putting the session's there.
- A named file the session's source holds and that commit doesn't is new in
  the plan: it is not run there and counts as failing, as the behaviour it
  tests didn't exist either. When every named file is new, no worktree is made
  and no red run is asked.
- A named file whose Verification part the base's own Stack doesn't declare
  (neither its label nor its command: a part the plan added) is not run there
  either and counts as failing, the same way. The green run shows which part
  ran the file. When the base's Stack can't be read or declares no
  Verification, every file runs.
- It reuses the session's installed dependencies (`node_modules`) in every
  npm root of the source (each folder whose tracked `package.json` has an
  installed `node_modules` beside it, the source itself or a subfolder) that
  the base holds and that has none there: a mirror of real folders whose
  files are hard links to the installed ones, so what a run adds or removes
  there stays in the worktree and the session's dependencies are never moved,
  removed or replaced. When a reused root's lockfile (`package-lock.json`,
  `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml`) differs from the
  base's, the run still goes, and the item's red result says "base
  dependencies differ from the session's (<lockfile>)", each lockfile named
  by its path in the source (`app/package-lock.json`).
- Everything else is the base's: its code, its `package.json` and the scripts
  in it. A part the base declares but whose runner can't run there (a runner
  script the plan changed, say) fails its listing, and the red run is refused,
  saying so on the item. When several checks refuse files without
  saying which they list, the item shows the first one's reason.

The host runs its Workspace setup's Prepare steps there, as for any worktree
or test machine (installing dependencies, say), then the listing and the run.
It removes nothing Vibe64 owns: Vibe64 removes the worktrees
(`git worktree remove --force`, then `git worktree prune`, in the source and
each copy) once `runNamedFiles` answers.

### How results map to items

Each plan item names its tests on its Tests line, `` Tests: `file`, `file` ``,
or `Tests: refactor` for an item that changes no behaviour, which names none
and runs no item check.

- **An item's own check** passes when its green run exits `0` and its red run
  fails: it exits other than `0`, or a named file is new in the plan or runs
  in a part the base's Stack doesn't declare. Only
  that makes the item **Built, tests pass**. A red run that passes too leaves
  the item **Built**: "Its tests pass before the change too". A red run that
  ran nothing leaves it **Built** with "Its run before the change (on
  <commit>) ran nothing: <the host's reason>". Every check that doesn't pass
  records why on the item: a Stack that can't be read, a run that threw, a
  worktree that couldn't be made.
- **The plan's final check** maps to no item: its failing parts, or its
  refusal, leave the whole plan waiting for the person with one message
  (above), which the plan keeps for the AI; the card shows only its line. A
  first failure gets the plan's one automatic fix (the AI fixes what failed,
  then the plan's Review and Deslop and the final check run again); a failure
  after it, or a check that couldn't run, gets one report turn that fixes
  nothing. Nothing else runs again by itself: the person's next message, or
  their **Retry** on the waiting plan's card, carries the plan on (one more fix
  and check after a failure, the final check again otherwise).

## The project's check records

Vibe64 keeps a record of every check a host ran, for the whole project (a
workspace's sessions are not walled off from one another), under one key of
exactly what the check checks: its command as asked, its files included; its
folder in its checkout (the session's source, or a checkout inside it); that
checkout's and each connected copy's content (HEAD's tree, every file Git
reports changed or untracked by its content and mode, a link as its target, a
repository inside it as its own content, and the `.env` files at its root,
which Git usually ignores and the app reads) and installed dependencies
(`node_modules/.package-lock.json`; other ecosystems' lockfiles, such as
`composer.lock`, `poetry.lock`, `Gemfile.lock`, `go.sum` or `Cargo.lock`, are
tracked files, so their content is in the key already); the Node.js that runs
Vibe64, and the host's tool set when the host names it (`toolset`); and a
digest of the session's Development Env values, never kept. A pass is the
Env's: a session with other Env values never gets another's, so passes are
rarely shared between sessions. The tree's part of the key is the plan's "same
tree". A folder outside its checkout, a checkout Git can't read, or connected
copies whose records can't be read have no key: the check runs and keeps no
pass. The records live in the project's state (`checks/check-runs.json`),
written under the project's lock by atomic replacement; one that can't be read
is moved aside with a warning, never replaced unseen. Records of the checks
before these (`named-checks.json`, and a host's own) are not read, so each
check runs once more after the upgrade. Four rules read the records, for every
check a host runs and every run of Vibe64's own plan (an item's runs, the final
check and the quick check, which Vibe64 answers and records itself around the
host's runner):

- **A check that passed is never run again on exactly what it checked.** A
  check with the same key answers that pass and runs nothing. A run reported
  without the `key` it was asked under, or whose inputs changed while it ran
  (an edit during the run), keeps no pass.
- **A failed check runs only what failed.** Asked again from the same folder of
  the same checkout with the same command, whatever it holds now, a check whose
  last run failed runs only what its runner's own end-of-run report named
  (`failedOnly` and `failedOnlyRun` in `@local/vibe64-genesis/server`): the
  failing tests where the runner names each one in a form it takes back
  (Playwright's `file:line:col`, its file escaped and anchored; pytest's node
  ids; rspec's `file:line`; PHPUnit's `Class::method` through `--filter`;
  vitest's test names through `-t` with their files; go test's names through
  `-run=^(…)$` with their packages; cargo test's names with `--exact`), else the
  failing files (node --test, jskit test, jest, Pest). A location runner runs a
  whole file whose content changed since the failed run, or that can't be read
  now or then (a file the runner names from its own test folder is looked for
  in the checkout). A report that doesn't name every failure (no summary: a
  crash, a global setup or web server that failed; a run cut short, by a
  command that asks its runner to stop at its first failures, such as jest's
  `--bail`, rspec's `--fail-fast`, vitest's `--bail`, go test's `-failfast`,
  PHPUnit's `--stop-on-*`, Pest's `--bail`, pytest's `-x` or Playwright's `-x`,
  or by a summary that counts fewer tests run than it has; an error outside any
  test), a failure placed in a file that is no test file (Pest's `at` line in
  the code under test, a PHPUnit trace that never reaches the test class's own
  file, a class's setup error), a runner ended by a signal, a runner the table
  doesn't know, or a command with operands of its own runs whole. A whole check
  runs only what failed through the runner its host gives as `command` (for a
  Verification check, its `## Test files` entry), never as a command of several
  parts (`jskit verify` gives its files to one part): without one it runs
  whole. A check of named files runs only those of them that failed; it runs
  whole when a failure is in a file it didn't name (a helper, the code under
  test), and, for a runner that names files only, as asked when every named
  file failed. Such a run keeps no pass and counts toward no full test suite,
  so the check asked again after it passes runs whole once; a run before an
  item's change never runs only what failed. An item's run narrows by files
  through `runNamedFiles`. A record keeps at most 100 failing tests (past
  that, their files) and 50 failing files (past that, nothing: the check runs
  whole).
- **The plan's final check reruns only what failed too.** A part whose last
  run failed on exactly the same key runs only its failing files (`narrowed`
  in `runWhole`'s request; for a runner that names failing tests, their files).
  So does each failed part when the session's tree changed since only in the
  files the failed parts' last runs named as failing, compared by content,
  with everything else in the key as it was (folder, command, Development Env,
  tool set, installed dependencies, connected copies); then each other part
  that passed on that tree, whose runner the runner table knows (`runnerOf` on
  its Test files entry or its command), keeps that pass: it is `answered`
  without running, and recorded as carried over (`carried`). A part that
  isn't a test runner (a lint, a type check, `jskit check`, a command the
  table doesn't know) reads every file, so it runs whole; any other change
  (the app's code, a shared helper, configuration, a lockfile, Env) runs every
  part as before. A narrowed part's pass completes the whole run it follows
  (`completes`): it is the part's pass, which answers the next final check and
  counts toward the full test suite. Its failure keeps no pass, and the next
  final check narrows again from that failure. A failed part's record keeps
  the tree's contents (each checkout's HEAD tree and working changes by
  content id), which the next final check compares with Git; a tree that
  can't be read runs as before. A report that doesn't name every failure (a
  crash, a global setup, a run stopped at the failure limit, a runner the
  table doesn't know, a command with operands of its own) runs the part
  whole.
- **A check that grows slow says so.** A run that took over half as long again
  as its command's last pass from the same folder in the same place (the
  host's `where`), and over 30 s more, is recorded with a warning naming both
  times. It warns only.

## The check policy

The host's own `vibe64-helper check` calls the policy, keyed by session id,
from its group's `run`: inside the session's project, where Vibe64 opens the
session's store by id. The policy reads the session's plan and works out the
session's tree itself, from its source and its connected copies, as
`vibe64-helper plan check` does. The host never passes a tree id, and both
sides agree on "the same tree". A host that gives the policy each check as it
asked it (`argv`, `cwd`, `treeRoot`) gets the records' rules for every check it
runs; one that gives only a named check (`check`, `files`) gets that check's
passed record, as before.

### `wholeCheckRefusal(sessionId, { treeRoot })`

Call it before running a whole Verification (`vibe64-helper check -- <command>`
with no files), with `treeRoot`, the checkout the check runs from.

- Answers `{ refusal: { reason, fix } }` while the session's plan is in
  Implementation (an item not built or not proven yet), or, once every item is
  proven, while it works (its Review and Deslop, or a fix after a failed final
  check; not while it waits for the person or is paused). The host prints
  both and runs nothing (exit 2, as for its other refusals). `reason`, in
  both: "A plan's turns never run the whole Verification: run an item's own
  tests with vibe64-helper plan check --item N.", followed, where the plan
  has a starting commit, by "Only the code before the plan's changes runs
  whole: from a worktree of <commit>, its starting commit, with nothing
  changed." `fix`: "run an item's own tests with vibe64-helper plan check
  --item N".
- Answers `null` when `treeRoot` is the plan's starting tree (a checkout of
  the commit its changes start from, with nothing changed or added): any plan
  may measure the code before its changes. Its record answers a run of the same
  code after.
- Answers `null` otherwise: the host runs it.

### `namedCheckRecord(sessionId, check)`

Call it before running any check: given the check as asked, for every check
the host runs (its agent's, never Vibe64's own plan runs, which Vibe64 answers
itself); given only `check` and `files`, before a check of named files.

- `argv` (string[]): the check's command as asked, its files included.
- `cwd` (string): the absolute folder it runs from; `treeRoot` (string): the
  checkout that folder is in (the session's source, or a checkout inside it).
- `narrowable` (boolean): whether it may run only what failed: a check the
  Stack declares (a Verification check, whole, of named files or narrowed by
  its runner's test-name filter, or a browser suite), never a run before an
  item's change. With it, `command` (string[]): the runner that runs what
  failed, before any files: for a Verification check its `## Test files` entry
  (for named files without one, its own command); for a whole Verification
  check without one, nothing, or its own command only when that is one runner
  (a command of several parts, `jskit verify`, never narrows whole); for a
  browser suite its own command. `filter` (string[]): its test-name filter
  words (Playwright's `-g`, node's `--test-name-pattern=`), which a narrowed
  run keeps; `files` (string[]): its named files, as asked.
- `toolset` (string, optional): the host's tool set where the check runs, when
  the host knows it before the run; part of the key.
- `check` (string[] or null): the Verification command as declared, for a
  named check or whole entry of the session's own source; null otherwise.
  `files` (string[]): the named files, from the session source's root.
- Given `argv`, answers one of, each with `key` (the check's key, or null),
  which goes back with the run's record:
  - `{ answer, key }`: `answer` is the record of the pass of exactly what it
    checks, `{ key, tree, command, counts, exit, runId, at, report?, … }`. The
    host prints it, says it is that earlier run's result, and runs nothing (exit
    0). `report`, kept for a whole Verification part's pass (one reported with
    `failureCap`), is the end of its output, where its runner's end-of-run report
    is (its wall time and slowest files): the host prints it too, so a run it
    answers still gives its times.
  - `{ narrow, key }`: its last run failed. `narrow` holds `runArgv` (the
    command that runs only what failed: run it instead of the check's own,
    after the check's listing of its named files, if any; for a whole check
    narrowed by files, list them with the check's Test files entry first and
    run it whole if the listing doesn't take them all), `after` (the failed
    run's id), `files` (what failed, by file), `tests` (by test, when the
    runner names them) and `line` (what to print: "rerunning only …").
  - `{ run: true, key }`: run the check as asked.
- Given only `check` and `files`, answers the record of a run of the same
  `check` and `files` that passed on the session's tree as it is now, or
  `null`.

### `recordNamedCheck(sessionId, run)`

Call it after every check the host ran to its exit, passed or not, but a whole
run of a Verification entry of the session's own source (`recordWholeRun`):
given the check as asked when `namedCheckRecord` answered with `run`,
`narrow` or `answer`, else (only `check` and `files`) after a check of named
files.

- `check`, `files`, `argv`, `cwd` and `treeRoot`: as for `namedCheckRecord`;
  `key`: as it answered.
- `command`, `counts`, `exit` and `runId`: as the runner's answer above.
- `output` (string): the last 256 KiB of its output; `runnerCommand`
  (string[]): its runner's command before any files (`command` above), which
  reads what failed from it; `narrowed`: the `narrow` it ran, when it ran only
  what failed; `durationMs` (number): how long its tests ran; `where`
  (string): where they ran (a machine's name and CPUs, or the host's own
  place), so only runs in the same place are compared; `failureCap`
  (number, optional): the failure limit the host ran it with, for a whole
  Verification part. Without it the record keeps no `report`, so a run it
  answers prints no times, and a run that stopped at the limit is taken for
  one that ran every test, so the next check runs only what it saw fail
  rather than the whole part.
- Answers the record it kept, with the tree Vibe64 worked out (`tree`, a
  64-hex-digit id), and `warning` (string) when the run took noticeably longer
  than its command's last pass: print it. Only a record with `exit` `0`, not
  narrowed (or a final check's narrowed part that completes its whole run) and
  on inputs still as they were at `key` is a pass.

### `recordWholeRun(sessionId, run)`

Call it after every whole run of one Verification entry the person's agent ran
(`vibe64-helper check -- <command>` with no files) on the session's own source,
passed or not; never for Vibe64's own plan check, a check of named files, a
Browser suite or a check from a worktree.

- `check` (string[]): the Verification entry's command as declared.
- `command`, `exit` and `runId`: as the runner's answer above; the check as
  asked and its run's report as for `recordNamedCheck`.
- Vibe64 keeps it as that check of no files on the session's tree as it is
  now (`namedCheckRecord(sessionId, { check, files: [] })` returns it once it
  passed). Once every entry the Stack's Verification declares has passed on
  that tree, the project's full test suite passed: Vibe64 records when, for
  its "Full test suite is due" reminder. One entry's pass is not the suite's.
- Answers the record it kept, as `recordNamedCheck` does.

## Minimal example

```js
import { TERMINALS_CHECK_POLICY_TOKEN, TERMINALS_CHECK_RUNNER_TOKEN } from "@local/vibe64-terminals/server/hostChecks";

export const HostChecksFeature = {
  id: "host.checks",
  requires: { checkPolicy: TERMINALS_CHECK_POLICY_TOKEN },
  provides: { checkRunner: TERMINALS_CHECK_RUNNER_TOKEN },
  setup({ checkPolicy }) {
    const checkRunner = {
      async runNamedFiles({ session, runArgv, listArgv, files, cwd }) {
        await prepareWorkspace(session, cwd); // the Workspace setup's Prepare steps for this tree
        if (listArgv && !sameFiles(await listFiles(session, listArgv, cwd), files)) {
          return { refusal: { reason: `${listArgv.join(" ")} did not list exactly ${files.join(", ")}`, fix: "name the files the runner runs" } };
        }
        const run = await runCheck(session, runArgv, cwd); // on a test machine, with its own databases and budget
        return { command: runArgv.join(" "), counts: run.counts, exit: run.exit, runId: run.id, failedFiles: run.failedFiles };
      },
      async runWhole({ session }) {
        const run = await runVerification(session); // every Verify entry, once
        return { command: run.command, counts: run.counts, exit: run.exit, runId: run.id, failedFiles: run.failedFiles, parts: run.parts };
      }
    };
    // In the host's own `vibe64-helper check` group, inside its run():
    //   const refused = files.length ? null : await checkPolicy.wholeCheckRefusal(request.sessionId, { treeRoot });
    //   if (refused) { output.stderr(`${refused.refusal.reason}\n`); return { exit: 2 }; }
    //   const earlier = files.length ? await checkPolicy.namedCheckRecord(request.sessionId, { check, files }) : null;
    //   if (earlier) { output.stdout(`Passed on this tree already: ${earlier.command} (run ${earlier.runId})\n`); return { exit: 0 }; }
    //   const run = await runCheck(...);
    //   if (files.length) await checkPolicy.recordNamedCheck(request.sessionId, { check, files, ...run });
    //   else await checkPolicy.recordWholeRun(request.sessionId, { check, ...run });
    return { checkRunner };
  }
};
```

`prepareWorkspace`, `listFiles`, `sameFiles`, `runCheck` and
`runVerification` stand for the host's own machinery.
