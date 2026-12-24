<!-- jskit:begin app guidance (written by npx jskit agents; edit outside this block) -->
## JSKIT

This app is built on JSKIT. Its guide,
`https://mobily-enterprises.github.io/jskit-ai/guide/`, and its pattern
library, `https://mobily-enterprises.github.io/jskit-ai/patterns/`, describe
the current JSKIT release. `@jskit-ai/agent-docs` is not an app dependency, so
the guide has no copy under `node_modules`. `npm run jskit:update` moves the app
to the current release, so the two agree, unless this project's own rules say
who moves its JSKIT versions: then follow them. Told to update, upgrade or bump
JSKIT, or anything like it, run `npm run jskit:update`, or follow those rules,
and move no JSKIT version by hand: never edit an `@jskit-ai/*` version in a
`package.json` or run `npm install @jskit-ai/<package>@<version>`; add one with
`npx jskit add <package>`. A pattern whose owner runtime package is installed is
also in that package's `patterns/` folder, at the app's version. Never install a
runtime package only to read its documentation.

Read the guide's page before the work it covers:

- code that reads or writes a database table:
  `https://mobily-enterprises.github.io/jskit-ai/guide/framework/data-access`
- server code (a feature, provider, action, service, repository, route, error
  or test):
  `https://mobily-enterprises.github.io/jskit-ai/guide/framework/typed-features`
- client code (a composable, component, client factory or client provider):
  `https://mobily-enterprises.github.io/jskit-ai/guide/framework/client-features`
- code that sends email, SMS, push notifications or payments, calls another
  system, or depends on where the app runs (`APP_ENV`):
  `https://mobily-enterprises.github.io/jskit-ai/guide/framework/environments`
- a screen:
  `https://mobily-enterprises.github.io/jskit-ai/guide/framework/material-3`
- tests:
  `https://mobily-enterprises.github.io/jskit-ai/guide/framework/typed-features#test-files-run-in-parallel`,
  browser tests:
  `https://mobily-enterprises.github.io/jskit-ai/guide/framework/ui-operations#browser-verification`,
  and a slow or failing suite, run whole first:
  `https://mobily-enterprises.github.io/jskit-ai/guide/framework/test-pass`
- a new capability: the pattern library; read the narrow pattern completely
  before implementing.

`npm run verify` runs the checks listed in
`https://mobily-enterprises.github.io/jskit-ai/guide/framework/typed-features#running-the-checks`.
`npm test -- <file>` runs exactly that file, and `npm test` every Node test
file, unless this project's own rules say how its tests run and when the whole
suite does: then follow them. Each finding links the guide section that
explains it: fix it in the code, and excuse one only with the guide's
`readable-check: allow` comment and reason prefix.

To fix a slow or failing suite, first run it whole, keeping each file's and
test's time, and read that run, as the test pass guide above says, unless this
project's own rules say when the whole suite runs: then follow them. A check
that passed on the exact tree is never run again.

Watch a long run's log (a test run, build, migration or CI job) as it runs. A
process quiet far longer than its work needs has stalled: stop it by the
process id you started, never by name, find out why and report what its log
showed; never wait on it.

Where the host provides a managed browser runner, such as Vibe64's, every
Playwright suite runs through it from the first run, on a declared test target:
give the runner the package script (on Vibe64,
`vibe64-helper playwright --target test-app npm-run test:e2e`), and never start
`npx playwright test`, `playwright test` or `npm run test:e2e` yourself. Specs
that write run only on a test target with its own database, never on the
person's development target or database. The browser tests guide above shows
the test target's declaration.
<!-- jskit:end app guidance -->

# Vibe64 Agent Notes

## Where you're running

This repository is developed inside the platform repository that holds it in
its `public/` folder, beside the platform's own code; its `main` is written
only by that repository's export, one public commit for each platform commit
that changed `public/`. Edit it there, never here: in a session of that
repository, or in a laptop worktree of it. Pull requests opened here by
outside contributors are imported there, reviewed and merged under `public/`,
and closed here with a link once their commit is published.

Development normally happens inside a Vibe64 session, often with connected
repositories listed in `.development/connected.json`. Agents also run directly in a
checkout on the person's laptop. The Git workflow depends on which:

- **Inside a Vibe64 session**: the session's source checkout is your working
  copy. Vibe64 creates it with the session and, on archive, preserves its work
  in the recovery archive before removing it; do not create, replace or delete
  it yourself. The session also keeps its own copy of each connected repository
  (see **Connected repositories**). Bring work into main with the session's
  **Save**, which saves each copy that has work straight to its repository's
  main before the session's own repository. Keep the session and its copies
  current with **Update this session (rebase)**: when status says the session is
  behind, run `vibe64-helper session update` before building on the old code, at
  a point where you can resolve a conflict (or leave it and tell the person);
  Save still needs the person. Do not fetch, pull, reset or rebase these
  checkouts yourself.
- **On a laptop**: the main checkout is a read-only home base. A session-start
  fast-forward keeps it current, only when it has no local commits; never merge,
  reset or rebase it, and leave its local edits alone. Make each change in a
  `git worktree` created from current `origin/main`, push it, then remove your
  worktree. Your own worktree has no other owner. Run its tests where the
  person's setup says: on their test hosts when they have them (then never on
  the laptop), otherwise in the worktree.

Either way, never discard or overwrite another person's or agent's work.

Never use `git stash`, in any repository. Every worktree of a repository shares
one stash, so an agent in another worktree can pop your changes, or you
theirs, without either noticing. To set work aside, commit it on your own
branch (change or drop that commit before pushing), or write a patch file
outside the checkout (`git diff > <path>.patch`) and apply it back.

## Standing permission for JSKIT development

The person authorizes coding agents working on Vibe64 to make the JSKIT source,
documentation and focused test changes necessary to complete an already-authorized
development task. Do not ask again merely because the fix belongs in JSKIT. This
supersedes a project-only editing restriction for that dependency work; a later
explicit human restriction still takes precedence.

This repository connects neither JSKIT nor Genesis (its
`vibe64.connections.json` lists none), so a session of it has no copy of
either. Edit JSKIT or Genesis in a Vibe64 session of that repository, or on a
laptop in a worktree of its own checkout, as **Where you're running**
describes. A change reaches this repository once that repository releases it
and the pins move here (**Who moves JSKIT pins**).
Preserve existing work and coordinate overlapping files with any other agent
changing them. Coordination establishes who edits and tests; it is not another
permission request. Do not bypass the execution boundary or describe its
refusal as missing human consent. These relevant checks do not need another
human approval.

This permission alone does not authorize npm publication, deployment,
destructive Git operations or unrelated framework work. Existing architectural
boundaries and test-scope requirements still apply.

### Who moves JSKIT pins

A project's JSKIT pins are the `@jskit-ai/*` versions in its `package.json`
and `package-lock.json`.

- This repository and the platform that holds it move their JSKIT and Genesis
  pins together after each JSKIT or Genesis release, in one session of that
  platform, which moves both in one run and saves them in one Save. Never
  move them in this repository alone, or by hand
  in development (a hand-run `jskit-release pin`, `npm install` or
  `npm run jskit:update` of a JSKIT or Genesis package). A platform's own
  release ships the pins it finds: it releases and pins neither JSKIT nor
  Genesis. The maintainers' pin-run command stays their fallback when no
  session can do it.
- The JSKIT starter apps move in the same Save: they are folders of
  vibe64-dev/seed-jskit's `main` (`public`, `database`, `accounts`,
  `accounts-hub`), which Genesis's catalogue copies into each new JSKIT
  project, and a connected repository of that platform session too, so a new
  project never starts on an older JSKIT than this repository.
- A user project moves its own JSKIT pins only with `npm run jskit:update`;
  how a JSKIT copy connected to it meets those pins is in
  [`docs/colleague-usage/connected-jskit-pins.md`](docs/colleague-usage/connected-jskit-pins.md).

## Connected repositories

A project's `vibe64.connections.json` lists the repositories it develops with,
for example a library it uses or a repository it composes; this repository's
lists none. Every session keeps its own copy of each one in
`connected/<name>` beside its source, and `.development/connected.json` lists
each copy's `sourceRoot`. No other session sees or changes this session's
copies. Another session's work on the same repository arrives as new commits on
that repository's main, like any other saved work.

Workspace preparation (on session creation, after **Update this session
(rebase)** and on **Prepare workspace**) makes each copy the session is missing;
it never fetches, resets or replaces an existing one. **Update this session
(rebase)** brings each copy onto its repository's main, carrying its edits, as
it does the session's own repository. A copy that conflicts stays unchanged and
gets the same conflict review and **Fix it with AI** repair. Save refuses while
any copy, or the session's own repository when it has work, is behind its main;
it then pushes each copy that has work straight to its main before the
session's own repository. Do not fetch, pull, reset, rebase or push a copy
yourself.

Agents in one session share its copies as they share its source. Agree who owns
overlapping files before either agent edits them; independent, nonoverlapping
edits may proceed. Include shared contracts when identifying possible overlaps,
not just filenames. Preserve other agents' work and report changed files and
verification results when handing ownership back.

Keep large independent plans in separate sessions, each with its own copies.
Bring completed, tested slices back through the normal review and publication
workflow. When another session saves to a repository this session also changes,
**Update this session (rebase)** brings that work into the copy; resolve any
conflict there before saving. Address a particular colleague and replies by
exact session ID; use the project default only when its selected owner is the
intended recipient. If the recipient is unclear, ask instead of guessing.

## Ownership Extractions

NO REIMPLEMENTATION FROM SCRATCH. An ownership move starts from the existing
implementation and its behavioral tests. Classify each piece before extracting:
move to the shared owner, stay in the application, or supply as a host facility.
Changes in how the code works are allowed when necessary to keep ownership
correct; identify that necessity explicitly. Preserve established process sharing,
account isolation, recovery and lifecycle guarantees. Do not build a parallel
implementation and use new tests to justify replacing the original. Keep genuine
new facilities that have no existing counterpart. Preserve a reviewable reference
and current work before corrective extraction.

The user-confirmed production implementation is the reference: it has been used,
tested and tuned over days. Smaller replacement code is not evidence of parity.
The conversation-runtime extraction must also meet the seven requirements in
[`docs/conversation-runtime-extraction-requirements.md`](docs/conversation-runtime-extraction-requirements.md);
read them before working on it.

For each extraction, record the original source, destination, necessary ownership
adaptation and original test evidence before calling it complete. A new test suite
cannot replace that evidence. Discuss any material redesign before implementing it.

When moving a consumer onto shared code, move the coordination that consumer
relied on at the same time, and check every other user of the same resource.

## Repository boundaries

This repository is implemented with JSKIT runtime APIs and package-owned source
patterns, but the product is Vibe64. JSKIT has no general source-authoring CLI;
its supported commands only manage and check the package graph. Use the
repository's npm scripts, selected Genesis Stack guidance, and JSKIT's
authoritative documentation and package-owned patterns for maintenance and
verification.

- This repository's source is the `public/` folder of the platform repository
  that holds it, and its `main` is that folder as exported; edit it only as
  described in **Where you're running**.
- Genesis owns project intent, technology guidance, explanatory Program, agent skills, hooks, verification guidance, and Machine/Program Cities. Its portable files live below `genesis/`, `.genesis/`, `.agents/skills/`, `.codex/hooks.json`, `.claude/settings.json`, and the generated `.opencode/plugins/genesis-project-guidance.js`.
- `.vibe64/` is not product, prompt, Stack, Program, indexing, or City authority. Keep only narrowly declared application helpers such as a Vibe64 Launch preview-identity executable when required.
- Runtime/session state is Vibe64-owned runtime-local state, not source-owned repository content.
- Do not create loose workboard files.
- Server code follows JSKIT's typed features guide
  (`https://mobily-enterprises.github.io/jskit-ai/guide/framework/typed-features`);
  `npm run lint` checks it, and each finding links its section. A rule that
  applies to every JSKIT application changes in that guide and in
  `@jskit-ai/config-eslint`, never as a local rule here.
- Session source permissions on a host shared by several Unix identities must be
  correct when files are created; never add recursive permission repair after
  Git, agent, package or preview work. See
  [`docs/managed-session-filesystem-contract.md`](docs/managed-session-filesystem-contract.md).
- Public Vibe64 is every host's editor and names no hosting platform: no
  platform's system folders, workspace variables, machines, customers,
  repositories, accounts or pages, and no private project by name, not even as
  a test fixture (use an example project such as `shop`). Say a machine ("a
  machine restart"), a workspace and a host.
  `tests/server/hostNeutrality.unit.test.js` refuses the platform words and
  names the neutral one for each. It lists no private name: a host's own checks
  refuse its projects', people's, accounts' and machines' names here, since a
  list of them in a public file would publish them.
- Never deploy unless the user explicitly requests deployment.

## Deployment Terminology

- Vibe64 names three environments, and never confuses them. Nothing a host
  publishes from the workspace is called production. `APP_ENV` is the one
  switch: every decision about where an application runs reads it, and
  `NODE_ENV` only picks optimised builds and library modes. Vibe64 gives
  everything a session runs `APP_ENV=development`; a host gives each
  deployment its own, which neither Env nor a Deployment step can set.

|  | Development | Staging | Production |
|---|---|---|---|
| What | sessions, Preview and a developer's own machine | what a host publishes from the workspace, to check it outside development | a separate production deploy that a host offers |
| `APP_ENV` | `development` (`test` in automated test runs) | `staging` | `production` |
| `NODE_ENV` | `development` in Preview | `production` | `production` |
| Settings | Development Env | Staging Env | Production Env |
| Databases | development | staging | production |
| Email and SMS | logged, not sent | sent only to `STAGING_EMAIL_TO` and `STAGING_SMS_TO`; logged when unset; to the people they are for when the host gives `STAGING_REACHES_REAL_PEOPLE=true` (real people use it) | sent |
| Push notifications, webhooks, connector writes | logged | logged | real |
| Payments | the provider's sandbox | the provider's sandbox | live |
| Banner on every page | "Development" | "Staging" | none |
| Development shortcuts (development sign-in, relaxed cookies, test databases) | allowed | refused | refused |

- The Publish feature publishes the selected user's project to its Staging
  (**Publish to staging**) from its Vibe64-owned Deployment contract;
  Production is a host's **Deploy to production**, run by this repository's
  Deploy engine (`@local/vibe64-deploy`). A person reads Staging and Production
  for the environments; the host's pages for those actions are **Staging** and
  **Production**, and the editor's page for phone apps and installable
  packages is **Packages**. Each page's name lives in one constant
  (`@local/vibe64-core/shared/pageNames` for Packages; the host's own for
  Staging and Production), and text naming a host's page reads its Dashboard link. Genesis
  composes and returns that Stack section as opaque text; it does not define
  deployment.
- Names follow the environments, in code, routes, panes, stored state and text
  alike: Staging's are `staging` (accounts `v64s_`, helper ops
  `staging-account` and `staging-unit`, `vibe64-helper staging`,
  `stagingAccount`, `stagingEnvironmentFile`, envPolicy `staging`,
  `RUNTIME_CONFIG_PHASES.STAGING_PUBLISH`, `projects/<slug>/staging`),
  Production's `production_deploy_*`; folders that only hold work in progress
  are `incoming`, `.packing`, `.unpacking-*` or `.partial-*`, never `staging`.
  Nothing keeps an old name or answers to one. Kept on purpose: the
  `## Deployment` Stack section (it declares how the app runs, on Staging and
  Production alike), the package `@local/vibe64-deploy`, the route
  `/dashboard/deploy`, Save's `publishing` stage, Pages' publish and Packages'
  releases ("publish" there is a package's own word).
- This repository's `## Deployment` section describes only how this public
  Vibe64 application itself may run as a managed application. Its schema is
  interpreted mechanically by `@local/vibe64-genesis`, not by Genesis.

Keep these scopes separate even though they share the word "deploy."

## Colleague Usage Documentation

Every application change must update the affected Colleague usage documentation
in the same change; this is part of completion, not a later documentation task.
It covers features, labels, navigation, permissions, prerequisites, defaults,
outcomes, errors and recovery. Create a missing usage topic when necessary.

Keep task-oriented guides under `docs/colleague-usage/` in the repository that
owns the behavior: shared editor guides belong here; hosts own their additional
guides. Ship them with the matching release. Describe exact visible controls and
steps, relevant desktop/mobile differences, expected results, recovery, and which
steps Colleague can perform or require the person's interaction. Verify them
against the actual UI and actions. Blueprint, Program and action schemas do not
replace usage guides.

Colleague must answer how-to questions with useful instructions and offer to
perform the supported task. A how-to question or an offer does not authorize
execution; an accepted offer or direct request uses the existing actions,
permissions and confirmation rules. Keep human-only steps explicit. Usage
knowledge grants no source, shell or screenshot access.

## Persisted State Upgrades

For a persisted application-data or metadata format change (including message
history), or a historical repair, read
[`docs/state-upgrades.md`](docs/state-upgrades.md). Add a numbered upgrade to
`packages/vibe64-core/src/server/stateUpgrades/` and its ordered registry.
Deployments run these with writers stopped; successful IDs are recorded once.
Do not add lazy backfills to account reads, request handlers, project opening,
or normal startup. New writes must produce the current format. Upgrades need
read-only preflight, actionable warnings/errors, backup, safe retry and focused
tests. Published upgrade scripts and ordering are immutable; fixes use a new
script. The implemented API is `{ id, run }`; each script currently owns its
backups. The guide distinguishes this from the proposed, unimplemented
`prepare()`/`backupPaths` API. Do not assume the runner or deployment creates
backups for you.

A change to how stored data is written ships in two releases: the first reads
both formats and converts all of it on every receiver, archives and backups
included; a later release drops the old format. A change to where data is kept
is not a format change: one release, one move. The store's folder, or its
single file, is renamed into place on the same filesystem, then given its owner
and mode; nothing is copied and no old copy is kept, since once the move has
begun no earlier release can start on that state (the runner records an
upgrade as begun in the ledger before its first change, which every earlier
release refuses). Places on different filesystems are refused, never copied.
Two releases are kept for a location change only where something that must keep
working reads the old place and the ledger does not hold it back (a component
released on its own): the first release points it at the new place, the second
moves the data, still by rename.

An upgrade's cost follows what it changes, never what is stored. It reads only
the files it changes or must decide on, at most once per run (its apply reuses
its check's plan, or decides from names, sizes and link counts), and never
hashes, copies or re-reads what it leaves unchanged. A change of place is a
rename. Every upgrade has a test at realistic size that runs its check and
apply on a small state and on one with GBs of archives and thousands of files,
and asserts that bytes read, wall time and peak memory do not grow with what it
leaves unchanged (`tests/server/privateStoresBounds.unit.test.js` is the
pattern). Its section in the guide states its cost per changed item and the
largest workspace's estimate against the host's start limit.

## Test Execution Safety

[`docs/testing.md`](docs/testing.md) explains the machinery below: the
test budget, time budgets, hang handling, CI shards and what every test
process loads.

Do not start tests unless they are relevant to the current work. Never start
a broad run (`npm run test:full`, `npm run verify`, a whole browser suite) while
another is active for this checkout; single-file runs may run beside anything,
since every test file owns its state.

- During development, run exactly one relevant test file with
  `npm test -- tests/server/<name>.test.js` (a client file with
  `npm run test:client:file -- tests/client/<name>.vitest.js`). The root test
  command refuses to run without exactly one explicit test file. Write optional Node test runner
  arguments in `--option=value` form. It runs through `jskit test`, which
  fails a test by name at 10 s and stops a file at 30 s, or at twice its own
  measured bound in `test-time-bounds.json`, and one still alive 3 s after its
  last test, naming what it left open.
- Do not pass a glob, directory, or multiple test files to `npm test`, and do
  not bypass this guard with a direct broad `node --test` command.
- Test suites run their files in parallel within the machine's test budget
  (JSKIT's `testConcurrency()`, `V64_TEST_CONCURRENCY` where a host sets it).
  No script or command fixes its own concurrency. Every test file owns its
  ports, temporary folders, databases and other state, so it can run beside
  any other; fix a collision where it happens instead of making a file run
  alone.
- Inside a Vibe64 session, browser suites run through `vibe64-helper
  playwright` (`vibe64-helper playwright npm-run test:e2e`, or
  `vibe64-helper playwright test <args>` for chosen specs), never through
  `npx playwright`, `playwright test` or `npm run test:e2e` directly.
- Every test file and suite has a coarse time budget in
  `tooling/test-time-budgets.json`, which fails only a run that is clearly
  broken. When a run is over budget, find what got slow and fix it. Change a
  budget, or a bound in `test-time-bounds.json`, only when the work itself
  grew, with the new measurement, in the same change.
- `npm run verify` is `jskit verify`: it runs the parts package.json's
  `jskitVerify` declares, in order, and never runs them again on a tree and
  inputs they passed on (JSKIT's
  [A check runs once per tree](https://mobily-enterprises.github.io/jskit-ai/guide/framework/typed-features#a-check-runs-once-per-tree)).
  A whole run that passes records the tree, the installed dependencies, the
  `VIBE64_*` settings (a checkout one names by its tree), Node's version and
  the parts in `node_modules/.cache/jskit/verify-passes/`; the next whole run
  with the same inputs prints the record and runs nothing. Working changes, a
  failed or interrupted run and a run of named files record nothing; remove a
  record to run that check again.
- `npm run verify` runs the project's own `genesis check` with the pinned
  Genesis (`npm run verify:genesis`, `tooling/verify-genesis-check.mjs`): an
  invalid Program module or managed Agent Skill copies that are not that
  Genesis's fail it. Refresh them with the same pinned Genesis,
  `npm exec --no -- genesis skills sync`, never a `genesis` on PATH, whose
  newer copies this check refuses. The same step then runs Vibe64's Stack
  check (`vibe64 spec --check`, `vibe64-helper spec --check` in a session):
  Genesis carries Vibe64's own Stack sections (Deployment, Outputs, Workspace
  setup and the rest `vibe64 spec` lists) as opaque text, so only this check
  reads each with its grammar and refuses a bad entry, naming its line and the
  entries allowed there.
- Tests run with `APP_ENV=test` whatever the shell says; a shell whose
  `APP_ENV` is `staging` or `production` runs no tests.
- A test removes every temporary folder it creates by the time it ends, so a
  passing run leaves nothing in the temp directory. It removes a folder only
  once nothing writes in it: an editor it started has closed, and the session
  timeline has appended the lines it queued there (`flushSessionTimeline`), or
  a late write fails the removal (ENOTEMPTY). It keeps an evidence folder
  (screenshots, traces, logs) only when it fails, and prints where it is.
- `npm run test:full` and `npm run verify` are broad verification commands.
  Run them only after the human has confirmed that the feature works and has
  explicitly approved full verification: ask once, at the end, after focused
  checks pass, saying what will run and roughly how long. Run every check in
  the session: never detach one yourself to outlive it. A host's own check
  runner may keep a check going after the call that started it ends, when the
  agent can still follow it to its real exit and stop it. Explain every
  failure; never call one pre-existing or environmental: a missing tool or an
  environment's refusal is a defect to fix, reported with what is missing.
- Focused local tests are not the whole proof. After a session's Save or a
  push to `main`, check that repository's GitHub CI run (`gh run list`,
  `gh run watch`) and, if it is red, fix it before moving on.

## Finding The Same Bug Elsewhere

A bug found is one instance of a wrong assumption. Before calling it fixed,
find the other instances of the same class and fix or rule out each one.

1. **Name the class, not the symptom.** Say the wrong assumption in one
   sentence ("a key pressed as soon as a menu shows can come before the menu
   listens", "a zombie leader means the process ended", "a whole suite fits
   one process tree's task limit"). That sentence, not the stack trace, is
   what you search for.
2. **Search its shapes.** The same call, literal, comparison or idiom
   (`git grep -n`, one pass over the tree); every other caller of the
   function involved and every other producer and reader of the same field,
   file, environment variable or event; parallel code that does the same job
   in other words, in another package, engine, resource kind, execution kind
   or host; the same assumption in tests, fixtures, docs and agent guidance;
   and the other repository a change crosses (a connected copy, or the
   repository that consumes this one).
3. **Check each hit.** Decide from the code (or a test) whether it has the
   bug, and record the hits ruled out with the reason. A hit you can't decide
   gets a test, not a guess.
4. **Fix the class in one place.** Prefer one owner (a function, a shared
   test helper) that every instance goes through over the same patch repeated
   at each site, so the next instance can't be written the old way.
5. **Keep it fixed.** When the class can come back by someone writing the
   old shape again, add a rule test that reads every source and test file and
   refuses that shape outside its owner, with a reason for each allowed
   exception: `tests/server/processEndedRule.unit.test.js`,
   `commandFailureDetailRule.unit.test.js` and
   `embeddedFunctionsRule.unit.test.js` are the pattern. When the shape can't
   be matched in text, the owner's own test proves the behavior for every
   instance it serves.
6. **Report it.** The class in one sentence, where you searched, the
   instances fixed, those ruled out and why, and the rule test or owner that
   keeps it fixed.

Genesis's sanity checks (`.agents/skills/genesis-project/references/sanity-checks.md`)
and its review and deslop skills find repeated helpers and unowned rules
generally; this section is for the one bug in hand.
