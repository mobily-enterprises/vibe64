# Project catalog

People can create, select, and reopen the projects available to their Vibe64
workspace.

## Sources

- Main: `packages/vibe64-project/src/server/service.js`
- `packages/vibe64-project/src/server/projectSelection.js`
- `packages/vibe64-project/src/server/projectOnboarding.js`
- `packages/vibe64-project/src/server/projectDevelopmentDatabase.js`
- `packages/vibe64-project/src/server/projectActions.js`
- `packages/vibe64-project/src/server/inputSchemas.js`
- `packages/vibe64-project/src/server/settingsAssistantContracts.js`
- `tests/server/vibe64SettingsActionTools.unit.test.js`
- `packages/vibe64-project/src/server/onboardingAssistantContracts.js`
- `packages/vibe64-project/src/shared/onboardingRequest.js`
- `tests/server/vibe64OnboardingActionTools.unit.test.js`
- `tests/server/vibe64ProjectActionDispatch.unit.test.js`
- `tests/server/vibe64ActionIdentityFields.unit.test.js`
- `packages/vibe64-project/src/server/managedProject.js`
- `packages/vibe64-project/src/server/managedRepository.js`
- `packages/vibe64-training/src/server/preparation.js`
- `packages/vibe64-training/src/server/Vibe64TrainingFeature.js`
- `packages/vibe64-terminals/src/server/workspaceSetup.js`
- `packages/vibe64-terminals/src/server/workspaceSetupStart.js`
- `tests/server/vibe64ManagedProject.unit.test.js`
- `tests/server/vibe64TrainingPreparation.unit.test.js`
- `tests/server/vibe64WorkspaceSetup.unit.test.js`
- `tests/server/vibe64TerminalSessionWorkAdmission.unit.test.js`
- `packages/vibe64-genesis/src/server/index.js`
- `src/components/studio/vibe64-session/Vibe64ProjectOnboarding.vue`
- `docs/colleague-usage/starter-apps.md`
- `src/components/studio/vibe64-session/Vibe64AutopilotView.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotProjectPanel.vue`
- `packages/vibe64-core/src/server/studioProjectContext.js`
- `server.js`
- `packages/vibe64-core/src/server/logging.js`
- `tests/server/serverShutdown.unit.test.js`
- `tests/server/vibe64Logging.unit.test.js`
- `packages/vibe64-core/src/server/projectState.js`
- `packages/vibe64-core/src/shared/projectSlug.js`
- `packages/vibe64-core/src/server/stateUpgrades/20261025-retired-project-bootstrap.js`
- `tests/server/retiredProjectBootstrapUpgrade.unit.test.js`
- `packages/vibe64-core/src/server/stateUpgrades/20261224-project-records-private.js`
- `packages/vibe64-core/src/server/projectRequestContext.js`
- `packages/vibe64-core/src/server/practiceContext.js`
- `packages/vibe64-core/src/server/actionContext.js`
- `packages/vibe64-core/src/server/Vibe64ActionPolicyProvider.js`
- `tests/server/vibe64ActionPolicy.unit.test.js`
- `packages/vibe64-core/src/server/learningMode.js`
- `packages/vibe64-core/src/server/teamAiGate.js`
- `packages/vibe64-accounts/src/server/teamAiReadiness.js`
- `src/components/studio/Vibe64TeamAiGate.vue`
- `tests/server/teamAiGate.unit.test.js`
- `tests/client/projectSelectionGate.vitest.js`
- `docs/colleague-usage/team-ai-access.md`
- `tests/server/vibe64ActionContext.unit.test.js`
- `tests/server/vibe64ProjectActions.unit.test.js`
- `packages/vibe64-training/src/server/learnerState.js`
- `tests/server/studioProjectContext.unit.test.js`
- `tests/server/vibe64TrainingLearnerState.unit.test.js`
- `tests/server/vibe64TrainingLearnerAttempts.unit.test.js`
- `tests/server/assistantRoutingStateInventory.unit.test.js`
- `src/composables/useVibe64ProjectsResource.js`
- `src/composables/useProjectSelectionGate.js`
- `src/composables/useVibe64AppPage.js`
- `src/components/StudioAppShellLayout.vue`
- `src/pages/app/project/[slug].vue`
- `tests/server/mobilePaneSwipe.unit.test.js`
- `src/components/studio/ProjectSelectionGate.vue`
- `src/composables/useVibe64DevelopmentDatabaseSettings.js`
- `packages/vibe64-terminals/src/server/serviceProjectRuntime.js`
- `packages/vibe64-terminals/src/server/projectRuntimeDormancy.js`
- `packages/vibe64-core/src/server/projectRuntimeOpenState.js`
- `packages/vibe64-terminals/src/shared/projectRuntimeDormancy.js`

## Public contract

Official JSKIT starter choices are Basic app, App with no users, but a database,
App with users and Accounts hub, as the pinned Genesis template catalogue lists
them.
They include server/client/browser tests and a declared `test-app` target that
serves the production build (`jskit browser-test-server`), one app server per
Playwright worker;
Database adds MySQL migrations without login, while Accounts adds authentication
and account-persistence tests, and Accounts hub is the person's own accounts
service (an OpenID Connect issuer) that their other apps sign people in through.
Import and Workspace setup remain separate.
The task guide is `docs/colleague-usage/starter-apps.md`.

A practice project is an ordinary project of its learner, and its sessions are
ordinary sessions, but it lives in the learner's learning space rather than the
catalogue (see **Practice projects** below).

Practice admission uses the same Project context, record creation, rollback and
request-context storage as any project. Core `runWithPracticeProjectScope` is
the one scope on both hosts: it derives the namespace from the learning space
root, learner key and practice ID, and requires the immutable training marker
and managed Git policy. Runtime roots remain in the original
`system/projects/<slug>` tree so upgrade inventory, canonical repository,
restart recovery, resource policies and cleanup ownership remain intact.
Existing unmarked, mismatched or aliased storage is refused without repair.
The private grant survives exact nested Project resolution but expires with its
owning callback; it cannot come from HTTP fields. Ordinary local catalogue and
route refusals remain unchanged.

The original managed repository creation and exact exercise source verification
operations now live beside the original Public managed initializer. A host calls
that same owner, retaining its own slug prevalidation and one configuration
facility for its existing development database defaults. Standalone composition
supplies no managed database policy. The original initial commit, source exclusion,
identity checks and atomic rollback remain with their original owners. Private
creation obtains its exact root through Core rather than a catalogue-path guess.
The same initializer also creates an empty canonical repository for a runtime
root (`createEmptyCanonicalRepository`), so a host that fills canonical storage
from existing history uses this one owner instead of its own copy. The
canonical repository, its `backups.git` and the initial project's temporary
repository have `maintenance.auto=false` in their own config: no Git, a push's
included, starts maintenance there, and Vibe64 runs it itself after each Save
and Update (Review and publish session work, Git upkeep).

The same preparation coordinator enters this Core scope around its original
exercise effect block, inside the already-held non-reentrant learner barrier.
It preserves the server-reserved project/session identities and pinned source
commit. Missing preparation facilities retain the original early refusal, and
pending Workspace setup remains pending rather than lesson or Preview readiness.
No old pin, progress or project record is migrated.

Core captures an admitted practice context as exact same-owner observation/control
only. The original delayed Workspace execution/completion observers and Codex
context captures retain that projection after the request callback returns.
Original record/marker/path checks still apply to reads, including later aliases.
Fresh session/repository creation, user sends, temporary sends, terminal starts/
writes and goal set/resume require a new create/write admission. The original
naming, review, native goal continuations, Stop and reconciliation owners retain
their admitted control flow; neutral source locks are not new-effect admissions.
Ordinary project context capture and admission are unchanged.

Working-project actions retain only their original request metadata under a
private Core symbol through the existing in-memory context capture. Delayed
setup can use that request to dispatch a freshly authorized receiving action;
the previous action's authority is never retained with it. Each action replaces
or clears the metadata, and Learning/practice contexts exclude it. The symbol
is omitted from JSON and is not a saved permission or credential store.

Focused component evidence covers private canonical creation/source cloning,
held-barrier preparation, accepted delayed Workspace completion and denied fresh
user effects. Practice projects and their sessions are ordinary since Learning
v2; all-provider native lifetime acceptance is still required. Source renewal remains unsupported for this practice increment;
its existing ordinary policy is unchanged. This is not installed/browser proof.

Each project's record, `project.json` (its repository, and so who may open the
project and where its Save pushes, a practice project's learner, its development
database and its deletion), is kept in the project's private folder in the
editor's private state, `editor-private/projects/<key>/project.json`
(`projectState.js`'s `resolveProjectRecordPath`, through
`trustedSessionRecords.js`'s `trustedProjectRecordRoot`), which every session,
agent and Preview has hidden though each runs as the editor's own account. Until
24 Dec 2026 it was beside the project's runtime state,
`projects/<key>/project.json`, where any session's AI could point the project at
another repository or open it to every member; `20261224-project-records-private`
moved each one by rename, and a record left or planted in the old place is never
read: the catalogue lists a project only by its own record. A runtime root with
no private state (not below a state root's `projects/`: a test's) keeps its
record beside it, and so does an upgrade ordered before the move. Removing a
project, a failed creation and the startup sweep of an orphaned runtime root
remove the record with the rest of its private state.

Core’s exact project-slug validator and read-only runtime-root inventory live in
`projectState.js`. The slug rule itself (pattern and 48-character maximum) is
Core's browser-safe `shared/projectSlug.js`, so forms that name a project check
the same rule before asking the server. The live Project context retains its original exports and
callers. Offline Training state upgrades use the same implementations without
loading live Project execution or Genesis dependencies.

Every project HTTP operation dispatches its own named `vibe64.project.*` action.
The canonical inputs enforce required fields and exclude caller-supplied actors;
HTTP and direct callers resolve fresh identity and project access before entering
the existing project service. GitHub credentials, repository/PR review checks,
source mutation locks and resource admission remain with their existing owners.
Secret reveal keeps its uncached HTTP response around the same owner-only action.
Project refresh events identify the affected result project, including creation
from a different requesting project. Selection selects only the project its URL
authorized: a body `slug` naming any other project is refused with
`vibe64_action_project_mismatch` before anything is selected, and the project
picker (`useProjectSelectionGate.js`) posts each selection to that project's own
address. Action registration alone does not expose these operations to
Colleague; bounded assistant contracts are separate.

Colleague can read the current Project settings and change the requested GitHub
pull-request requirement or managed development database scope through the same
canonical actions. Both are owner-only (`PROJECT_OWNER_OPERATION`; Settings reads
each one's `canEdit`), and the workflow setting is GitHub-specific.
Database scope retains the existing installation and open-session guards (a
shared database switches to one per session while sessions are open, each session
getting its own at its next setup and the shared one kept; switching to a shared
database needs every session closed: `developmentDatabasePolicy` `canChange`); a
refusal never authorizes archiving a session to make the change possible. Its
bounded result reports the saved policy or the actual blocker, without credentials.
Changing policy does not migrate application data or change unsaved session source.

The compact project shell opens a session tool's dashboard address (Session
info, Current changes, Git log, Files, Database, Architecture, AI Terminal;
`vibe64SessionToolIdFromDashboardPath` in `src/lib/vibe64SessionToolDefinitions.js`)
on the project side from its first frame, before the session loads, rather than
on chat. It shares its chat/project pane state with
touch navigation. A deliberate single-finger horizontal swipe left reveals the
currently selected Preview or Dashboard; right reveals chat, without route
changes or remounting either side. The shared header accepts swipes above the
embedded preview; suitable chat/dashboard content does too. Form controls,
editors, terminals, horizontal scrollers, selected text, multi-touch, long holds,
vertical gestures and browser screen-edge gestures remain outside this action.
The embedded application's own gestures stay inside its iframe. Header taps and
the existing pane-switch buttons retain their ordinary actions.

The catalog lists stable project identities, creates projects, and selects one
project as the current context. The default creation path produces one real Git
commit containing a technology-neutral, current-format Genesis foundation; a
trusted technology template is materialized only when a caller selects it
explicitly. Selection changes the active project without rewriting its
application source. A catalogue project namespace may contain repository mirrors
and session state without itself being a Git worktree; only an explicit checkout
is treated as inspectable source.

The Preview pane uses Genesis's read-only inspection of the current session:
empty/bootstrap source offers explicit starter choices or conversation; existing
source without a completed Genesis description asks what the project does;
current described projects show their outputs; outdated or incomplete Genesis
configuration shows the specific repair needed. Missing Genesis files never
authorize overwriting an existing application.
Both existing-project setup requests ask the coding agent to initiate Preview
identity setup when the application has authenticated web pages. Account and role
choices come from the person before configuration, with prior answers reused;
the request neither supplies credentials nor authorizes creating users or changing
roles. Public/non-web projects skip this, and a deferred choice stays pending.
Opening inspections and their refresh subscriptions run only for the visible
Preview in an active session. Hiding Preview keeps already-rendered outputs
mounted and running; returning refreshes inspection through the same resource.
An admitted starter operation may finish while hidden or after leaving the
project, but it does not request another inspection from the hidden or disposed
view. Returning to Preview performs its normal fresh inspection.
Finishing a temporary coding conversation, or a `project-setup` AI task ending
Done, refreshes visible setup for that exact project and session, including work
delegated by Colleague. Once setup is ready,
the same pane reveals its outputs without a page reload. Streaming messages and
other sessions do not cause setup inspections.

Starter catalogues are owned by Genesis and map a namespace-qualified choice to
one technology repository and branch. Applying a choice uses the ordinary
session and project source-write locks, preserves Git history and existing
bootstrap preferences, and leaves the added source for the normal Save flow.
After the locks are released, Project hands the session to its owner, which
first announces the session change as `session-starter-applied`, so repository
status re-inspects the session and Save, the toolbar and the archive
confirmation count the starter's files as unsaved work, and then
starts ordinary workspace preparation (dependencies and host-managed resources
such as a managed database); otherwise a declared managed resource would keep
the outputs unavailable with nothing left to prepare it.
Selection waits up to ten seconds for brief source-lock contention, then
rechecks the active session and assistant work before importing.
The browser sends only the selected catalogue ID. Neither session startup nor
inspection runs application verification or workspace preparation.
The Preview's setup check (`Vibe64ProjectOnboarding.vue`) reads again when it
shows, after the main chat's work and each Update outcome, after a temporary
chat's turn, and on a project change that names no reason: an action's save
(Env values, a starter, Project settings). A project change that names one
(the runtime opening or closing, a GitHub refresh or issue comment, the pull
request workflow, main chat's approvals) cannot change the source, Env or
prepared resources the check reads, and reads nothing. Each read runs Genesis's
inspection and its Git commands on the host, so coming back to the tab reads
again at most once a minute
(`tests/client/vibe64ProjectOnboardingReads.vitest.js`).
All onboarding conversation actions start the `project-setup`
[AI task](../conversation/ai-tasks.md) with the request's mode and entered purpose;
the server reads the current diagnostics and builds the same request itself, and
the task's check re-reads this inspection until it no longer needs setup.
Colleague reads the same `vibe64.project.onboarding.read` action for setup state,
bounded diagnostics, compact available request kinds and configured starter
identities; the action also accepts a purpose, which offers adopt. Reading never
starts an agent. After direct authorization, Colleague starts the agreed request as
the same `project-setup` AI task the UI starts, with its mode and purpose, and the
task's own check rereads setup when the AI finishes. Starter
selection uses the same `vibe64.project.templates.apply` action and source locks.
The tool pages starters ten at a time and excludes repository locations and
environment values. Application readiness still requires inspecting its outputs;
a successful setup request is not a launch or Save.
Main-assistant activity does not disable help, including failed inspections and
newer-format warnings. Direct assistant access, an active unarchived session,
and duplicate-click protection still apply. Starter import retains its separate
source-work busy guard. Help leaves the main draft and History untouched; the
person can recheck setup after the task finishes.
Starter command failures use the shared action feedback and leave the choice
available for retry. Import success is returned independently of the subsequent
read-only setup check, so a later inspection failure cannot report copied
source as a failed import. Pending UI state includes that separate refresh while
Preview remains visible; an inspection failure uses the existing setup warning
and recheck action.

The catalogue project namespace is the catalog authority. A catalog read never
deletes anything: a project whose namespace has been removed outside Vibe64 is
simply not listed, and if it was selected, that read retires the selection; an
explicit external source folder remains independent of the catalog, and
a listing cannot retire a different target selected while it was reading.
Server startup runs the one explicit maintenance step,
`sweepOrphanProjectRuntimeRoots`, which removes the stale private state of each
such project, one at a time and with a logged list of slugs, so the deleted
project cannot keep blocking recreation after the next start. It rechecks the
exact namespace and record before deleting suspected orphan state, and deletes
nothing unless the projects root proves it is the real one by still holding at
least one recorded catalogue project: a root that is missing, or an empty folder
(made in its place by the project list, or an unmounted mount point), says
nothing about any one project. A project whose record says the person began
deleting it (`deletion`) needs no such proof once the root is a folder: its
deletion stopped part-way, removing its state is what was asked, and so a
workspace whose only project stopped that way can take its name again. A record
that cannot be read says no deletion began, so it keeps its state only while the
root is unproven; in a proven root its project is removed like any other orphan.

Durable project mutations publish one shared project refresh event. Consumers
use it only to invalidate their project list, selection, settings, repository,
access reads, or session creation eligibility; the HTTP resources remain authoritative.
The routed shell and selection gate share the query for that route's scoped
project response. The gate owns its refresh-event subscription and invalidates
that shared query once, even while both readers are mounted. Its cache identity
remains separate from the global catalog, whose selected project may differ
from the current browser route.
Opening a project URL confirms that its runtime has reopened before mounting
session, assistant and preview controls, including with cached project data.
Selecting the current project retries that opening without a browser reload.
Duplicate navigation retries opening only when the current opening has failed;
clicking an already-active dashboard tab leaves the project and chat mounted.
Returning from Preview to Dash reopens the last dashboard route with its query
and hash, such as Database's selected view, without the Lesson flag; with none
seen in the project it opens Env.
Failed opening offers an inline retry; late
responses from another project cannot unlock the current project's controls.
Project-data and opening failures share one inline Try again action. It awaits
any host-supplied access recheck, reloads the selection, then requests another
runtime opening. Repeated failures retain the action, concurrent clicks share
the pending attempt, and clearing an error restores ready state even when the
refreshed data is unchanged. An already-open session remains mounted while its
selection refresh reports an error.
Runtime lifecycle publication uses that same project-event owner. Deletion
publishes only a catalog refresh hint, so clients can remove a deleted project
without exposing its former identity to a broader audience.
Opening a runtime publishes only its closed-to-open transition. Repeated tab
opens still refresh the persisted runtime timestamp for dormancy, but do not
invalidate every open tab's project resources. The terminal service serializes
opens per runtime root so simultaneous visits observe one transition.

On SIGTERM or SIGINT the server is gone within a second (`server.js`
`createSignalShutdownHandler`). Its stop begins before anything else
(`@local/vibe64-execution/server/serverStop` `beginServerStop`): from then on
the command gateway (`runVibe64Command`) starts nothing and answers
`vibe64_server_stopping`, the terminals service records the planned stop the
next run reads (so the turns it interrupts resume as after a restart) and every
AI engine closes its fence, and a host subscribes its own work with
`onServerStopBegins`. The listener closes at once. A request that still reaches
the server runs nothing and is answered 503 with `Connection: close`,
`Retry-After: 1` and `x-vibe64-stopping: 1` (`server/lib/stopGate.js`), which
tells the page it may send it again, writes included; every answer sent while
stopping closes its connection. The runtime terminals and capability features
stop together, then Fastify closes. Requests in flight, the commands running
when the stop began and the runtime terminals have 350 ms (`STOP_DRAIN_MS`),
which leaves most of the stop's second for a loaded machine. Then, from the
drain's own timer, those connections close, the terminals' process groups, sent
SIGTERM as their closes began with the stop, get SIGKILL
(`killRuntimeTerminals`; a terminal close's own SIGKILL waits 3 s) and those
commands' process groups end (`endCommands`, every finite command the server
started: SIGTERM, then SIGKILL). The drain's timer fires before the deadline's
on any machine, however starved, so a terminal that ignores SIGTERM never
outlives the server. Before it exits the server ends every command it started
that still runs, so none outlives it, and however it ends, its command
spawner then ends any command still running (SIGTERM, then SIGKILL after 3 s). At
850 ms (`DEFAULT_SHUTDOWN_TIMEOUT_MS`) whatever still runs is ended, the overrun
is logged and the process exits 1. An overrun is still the
stop that was asked for, ending what runs on its schedule, so it records no
crash (`onStopOverran` ends the crash watch as a clean stop does); a stop
operation that fails is recorded. The planned stop is already recorded, so
turns still resume as after a restart. `vibe64.server.stopping` and
`vibe64.server.stopped` are logged at warn, which a hosted editor's default
level keeps. Every stop event
(`vibe64.server.stopped`, `vibe64.server.stop_failed` and
`vibe64.server.shutdown_timeout`) carries its `durationMs`, `commandsEnded` and
the capability runtime's `providerShutdowns` (each provider's status and
duration). A timeout also names its `pendingOperations`; a failure names its
`failedOperations`, and operational logs keep each failure's inner errors and
causes, redacted, so the provider and its reason are visible.
`tests/server/serverStopBudget.integration.test.js` stops a busy real server
(a request waiting on a long command, a background command, a poller and a
terminal that ignores SIGTERM and SIGHUP) and holds it to all of this from the
server's own timeline (the stop's first moment, each signal it sends a process
group and its exit, in the order the server lived them), so a starved machine
changes how long the stop takes, which it reports, but not what it proves. It
also stops one whose Fastify close never ends, with its deadline at the drain's
own moment, to hold an overrun to its exit 1 with no crash record and its
terminal killed by the drain first.

## Practice projects

Practice projects live only in the learning space, apart from normal projects,
by the same mechanism on both hosts. Core `learningSpace.js` owns the space: the
`training-<32 hex>` slug and its practice ID (a UUID; the attempt that first
creates the project supplies it), the immutable marker `training`
`{schemaVersion: 2, learnerKey, practiceId, pin, exercise}` (only schema 2 is
accepted), the layout and `PRACTICE_PROJECT_DELETED_CODE`.

| | Path |
|---|---|
| Learning space root | `createStudioProjectContext({learningSpace: {root}})`; standalone default `<managedSourceRoot>/.learning`, or the root a host passes |
| Project namespace and session source root | `<root>/<learnerKey>/<practiceId>/<slug>` |
| Runtime root | `<systemRoot>/projects/<slug>` (the shared runtime inventory) |

The space sits inside the managed source tree, so agents, Preview and Files
reach it like any managed source. On a host that shares project files through
one group, the managed-source contract (group, default ACL and umask) applies;
on a person's own computer practice folders keep the person's private modes.
Practice directories get no explicit mode, except the runtime root under the
daemon-private system root. The local CLI (`bin/server.js`
`prepareLocalSystemRoot`) creates the default system root (mode 0700) before
starting; an explicit `VIBE64_SYSTEM_ROOT` must already exist. The default managed source root is the
real `~/Vibe64` folder in the person's home, so in a Node test
process (`NODE_TEST_CONTEXT`) a context with neither `explicitManagedSourceRoot`
nor `learningSpace.root` refuses to read or create practice storage instead of
reaching the real space. `.learning` is not a valid slug, so the
catalogue never lists it. `listWorkspaceProjects` never shows a practice
project, and the startup orphan-runtime sweep leaves every `training-<hex>` runtime
whose record has a training marker (a warning when its learning-space project
is missing). A catalogue entry whose record carries a retired or invalid
training marker (an old practice project awaiting the 20261022 scrap
upgrade) is left out of the listing, never failing it for the other projects,
and opening its slug is `vibe64_practice_project_deleted` (404). Every such skip
warns once per process, not on every listing. `createWorkspaceProjectRecord` and `assertWorkspaceProjectAvailable`
refuse a new catalogue project with a `training-<hex>` name
(`vibe64_project_slug_reserved`); a pre-existing one still opens.
`listLearningSpaceProjects({learnerKey?})` returns
`{slug, learnerKey, practiceId, training}` for each valid project and skips an
unsafe or invalid entry with a warning; `readLearningSpaceProject(slug)` reads
one.

`resolveProjectRequestContext` admits every `training-<hex>` slug through core
`admitPracticeProject` before the explicit, local or catalogue branch. A person
(an actor, or a request that carries headers) opens only their own practice
project; anything else, including another learner's and the workspace owner's
request, is `vibe64_practice_project_deleted` (404). Work without a person
(agent turns after the browser closes, maintenance, archive) is admitted as the
marker's learner. Admission reads the marker, not an attempt. A local host
supplies the person of its local transport through `registerPracticeRequestActor`.
Each Vibe64 action declares its scope as data, `extensions.vibe64`
(`PROJECT_OPERATION`, `PROJECT_OWNER_OPERATION`, `WORKSPACE_OPERATION` or
`WORKSPACE_OWNER_OPERATION` from core `actionContext.js`), and core
`Vibe64ActionPolicyProvider` supplies the one rule that applies it to JSKIT's
action catalogue as `runtime.actions.policy`. At registration the rule removes
`vibe64User` from the input and gives a project action an optional
`projectSlug`, and it refuses to register an action without `extensions.vibe64`
whose input declares an identity only the context supplies
(`CONTEXT_IDENTITY_FIELDS`, `vibe64User`), since nothing would strip a caller's;
`tests/server/vibe64ActionIdentityFields.unit.test.js` walks every feature's
action definitions through that rule; at each execution, after JSKIT's checks,
it refuses a non-owner an owner operation (`vibe64_owner_required`, except a
standalone local owner; `isWorkspaceOwner()` is that check, exported for a host
that changes the same things outside an operation; a service's own owner check
applies `actsAsWorkspaceOwner(user)`, under which no signed-in person is the owner
only on the standalone editor (`noPersonIsLocalOwner`: no project catalog), and on a
host with people is nobody), replaces any transport user
with the authenticated one, resolves and checks the project slug
(`vibe64_action_project_mismatch` when the input's slug differs from the URL's,
`vibe64_action_authorized_project_mismatch` when the host-resolved project
differs), applies the Colleague mode and team AI gates, and runs the action
inside the project request context.
An action that resolves its own project (the policy without a host-resolved
project) keeps the person's original request, so a local browser action is
admitted only for that person's own practice project; only an action with no
request runs as the marker's learner.
When the learning space has no such project, only a pre-existing project of that
name (the explicit local project or `<projectsRoot>/<slug>`) opens.

Each person is in Develop or Learn mode (core `learningMode.js`, read through
the host's registered Training reader). For a person's request (one carrying
headers), `resolveProjectRequestContext` applies the mode after practice
admission: Learn opens only an admitted practice project ("You're in Learn
mode. Press L to go back to your projects."), Develop refuses one ("This is a
practice project. Press L to switch to Learn."), both `vibe64_learning_mode_project`
(403). A catalogue `training-<hex>` project that the learning space does not
hold is not practice, so it opens in Develop. A reader failure counts as
Develop; without a registered reader nothing is limited; internal work is never
limited. Callers without admission (Colleague's pre-check, `projects.select`)
treat only the mode's current `practiceSlug` as practice. In Learn,
`vibe64.project.projects.create` is refused with the Learn reason.

A team member also needs team AI: after the mode, `resolveProjectRequestContext`
calls core `teamAiGate.js` (`assertTeamAiAllowsProject`) for both the practice
and catalogue paths, the one project-admission check. A person's request from a
non-owner is refused with `vibe64_team_ai_required` (403, "Ask {owner} to set up
AI for team members.", `ownerName` and `details.ownerName` from the host's
workspace team reader, "the workspace owner" without a name) until the team
setup has a Workspace-use model. Accounts registers the one readiness reader
(`teamAiReadiness.js`): some team role, after one level of Same as, is a
selection whose live access (the terminals selection-access reader) is
available and not personal; the answer is kept per routing revision until an
accounts or connections change event. The owner, local mode (no person), internal
work and hosts without a registered reader are never gated. Feature routes carry
the code and `details`. The owner's `projects.list` adds `teamAi`
(`available`, `ownerName`, `memberCount`, `ready`). `useProjectSelectionGate`
exposes `teamAiBlocked`, `teamAiOwnerName` and `teamAiOwnerPrompt`;
`ProjectSelectionGate.vue` shows `Vibe64TeamAiGate.vue` ("Team AI isn't set up
yet", Check again re-reads the selection, All projects only where the host
names a project list through `projectListPath()` in `vibe64ProjectScope.js`;
local Vibe64 names none) in place of the project and of a load error, the
owner prompt "Team members can't open projects yet" with Set up team AI (opens
AI Accounts at `section: "team"`) above the picker's list, and a project row's
`approvalsWaiting` as "N waiting".

People see a practice project by its lesson, never its `training-<practice ID>`
slug, which stays the address. The client `vibe64PracticeProjectName.js`
(`projectDisplayName`, `practiceProjectName`) is the one naming rule for both
hosts: **Practice:** plus the lesson title where the client knows it (the open
lesson's own practice project in `useVibe64AppPage`'s `projectHeaderTitle`; each
`practice.list` row's lesson as the Learning controller's `readPractice` normalizes it), else that
lesson's code, else "Practice project" for a bare practice slug; no catalogue
marker is read. Headers, the project
switcher, both Practice lists and a host's management pages use it; Colleague's
protocol names practice projects the same way. On phones (≤600px) the project
page heading takes only the room the header actions leave: the pane controls
and the session controls teleported into the title area (new session, local Git
branch, GitHub actor) keep their size and are never clipped; only the
`.studio-home-shell-project-name` wrapper around the project's title (the bar's
h1, JSKIT's `ShellPageTitle`, whose slot holds the **Switch project** menu's
text button, so the name and its arrow are one control in the h1) is clipped,
and is the `@container` that hides it below 4rem rather than show a sliver;
the name itself ends in JSKIT's button ellipsis. The GitHub actor
shows its icon (account kept in its title and accessible name), the session
controls leave the bar while the project pane is shown, and at ≤480px the
next-pane button becomes a pane icon that keeps its "Go to …" name.
`vibe64.project.projects.create` is `ownerRequired`: members get practice
projects only through lessons. A GitHub repository the request names is person
input that Git later clones, fetches and pushes, so `createWorkspaceProject`
checks it first (`assertPersonGithubRepository` in `studioProjectRecords.js`)
and creates nothing otherwise: its `fullName` (or `owner`/`name`) must be one
GitHub owner and one repository name, never `.` or `..` ("Name the GitHub
repository as owner/name."), and its `cloneUrl` and `url` must each be
`https://github.com/<that owner>/<that name>`, `.git` optional ("The GitHub
repository's cloneUrl must be https://github.com/…"), all
`vibe64_project_github_remote_invalid` (400). Records Vibe64 reads from GitHub
itself (a host's GitHub connect, a local project's remotes) are not person
input and keep their own writers. The GitHub mirror's refresh passes every
remote URL after `--` (`repositoryStorage.js`), so a stored URL Git would read
as an option is refused there too.

Archiving and deleting a practice project belong to Training's learning-space
owner, which uses the shared project archive service inside the learner's
practice scope.

A page left open on a deleted practice project is a clean not-found on both
hosts: core `practiceProjectDeletedError` (`vibe64_practice_project_deleted`,
404, "This practice project was deleted. Its lesson is still in Learning.") is
thrown by the page admission (`resolveProjectRequestContext` passes
`requireProject` to `runWithPracticeProjectScope`) for a practice project whose
record is missing or carries the deletion marker (an exact delete request with
`allowDeleting` still resumes), checked before the ownership refusal so storage
recreated by a late request is not a 500. Other practice scopes keep refusing
unmarked leftover storage. Feature routes and a host's gate map the code to 404
with a top-level `code`; `useProjectSelectionGate` exposes `practiceDeleted` for
the routed project page. That page re-reads its selection without a reload on
the project-changed event (the catalogue delete publishes the catalogue change), on
Learning's own `vibe64.training.learner.changed` notice with reason `practice`
(Learning's archive or delete on both hosts; other reasons are ignored), and whenever any
other query of the page fails with the deleted code (a query-cache subscription
in the gate). `ProjectSelectionGate` then shows **This practice project
is gone** with **Open Courses** instead of the error.
The delete's own `runtime-closed` event (reason `project-delete`) does not move
an open practice page (`useVibe64AppPage`). Ordinary projects leave on it: to
the host's project list from `projectListPath()` with `projectClosed`, or to
`/app` where the host names none (local Vibe64). An idle close
(`runtimeDormantClose`) keeps the page instead while a mounted chat holds words
not yet delivered: the page provides `VIBE64_UNSENT_CHATS_KEY`, a set of checks
each `useVibe64ConversationRuntime` adds while mounted (true for a draft, draft
attachments, or a delivery that is not `accepted`). The page then shows
`projectClosedNotice` with **Reopen** (`reopenProject`, the ordinary open
request), keeps the gate and chat mounted, and ignores further `runtime-closed`
events (the page's own reads of the closed project) until the notice clears: on
a successful Reopen, on that project's `runtime-opened` event (a sent message
reopens it on the server), or on a project change.
What keeps a project in use is one read, `projectRuntimeKeepAwake` (one project, in
its context) and `projectRuntimeKeepAwakeAll` (every open project, in one pass over
the projects idle cleanup lists: the catalogue's open ones and the practice
projects) on the terminals service. Each project's `{ reasons, lastActivityAt,
wakeAt, open }` names what keeps it in use: a running goal (`goal`: its start, a
Set, Resume or continuation, on its way to its AI; its turn is its `agent-run`),
a pinned session (`pin`), a running AI turn (`agent-run`), activity within the
30 minutes (`recent-activity`), a Colleague turn running for it or for no
project (`colleague`; Colleague fills `setColleagueTurnRunning` from the threads
whose turn runs, waiting for no thread's load, as its turns are no session's
agent runs), and, read only when nothing before but a pin keeps it in use (so
under a pin too), a working temporary chat, AI task or plan's final check
(`temporary-chat`, `ai-task`, `plan-check`). A goal that waits is no reason: one
at its AI account's usage limit gives `wakeAt`, when the earliest continues by
itself, and one blocked, out of credit, at its budget or past its retries waits
for the person and gives neither; `activeGoalIntent` says a session has an
active goal, running or waiting. Idle cleanup closes a project only when that
read names no reason and no goal intent is active (any active goal intent keeps
it open, as before), and keeps it open
rather than closing on a guess while a session's state is unreadable. A host decides from the same read
whether the whole workspace is in use; a pin keeps a project open, but the host may
treat it as no use of the machine.
A close records why in `runtime/closed.json` (`{ reason, closedAt }`, written by
`clearProjectRuntimeOpenState` before it removes the open marker, so no read sees the project closed without
its reason; removed when the project opens again), so the
projects read reports `runtime: { open: false, closeReason }` (`""` when nothing
readable was recorded) and Preview's closed status names it. A read that finds the
open marker missing (Preview's output status) keeps a reason already recorded and
otherwise records `project-runtime-marker-missing`, so a project closed before
reasons were kept reads `""` only until that read. The page itself catches up
when the person comes back, because a close that happened while its connection was
down never reached it: a realtime `connect` after a `disconnect` while the tab is
visible, or the tab shown again after such a reconnect came while it was hidden,
reads the projects once (joining the reconnect recovery's read); showing a tab
whose connection never dropped reads nothing. An idle close that arrives live while the tab is hidden keeps the
page and owes that return, so the project reopens when the tab is shown. Only idle cleanup's own close can
record `idle-timeout`: any other close naming it records `project-close`. A project closed for `idle-timeout`
(`PROJECT_RUNTIME_IDLE_TIMEOUT_REASON`) reopens through `reopenProject`, and a
failed reopen leaves `projectClosedNotice` with its Reopen. Any other reason, or
none, goes the ordinary closed path above and never reopens; a hidden tab waits
until it is shown.
Evidence: `tests/server/projectRuntimeOpenState.unit.test.js`,
`tests/server/projectRuntimeDormancySweep.unit.test.js`.
Evidence: `tests/server/studioProjectContext.unit.test.js`,
`tests/server/vibe64FeatureRoutes.unit.test.js`,
`tests/client/vibe64PracticeProjectDeleted.vitest.js`,
`tests/client/vibe64ProjectOpening.vitest.js` and
`tests/client/useVibe64ConversationRuntime.vitest.js`.

Project metadata accepts only its current fields (deletion, development
database name and scope, `allowSharedDatabaseSessions`, repository and
training) and refuses any other, including the retired `bootstrap` creation
record; `20261025-retired-project-bootstrap` removes that field from saved
records.

Project metadata optionally stores `allowSharedDatabaseSessions`, defaulting to
false without rewriting old records. The existing locked database settings action
may change this override with open sessions while retaining the scope-change guard.
The shared session-admission policy uses the normal three-session limit when it
is enabled; disabling preserves sessions and blocks additional creation under
project scope. Settings shows the checkbox and shared-data warning only for
project scope; the warning says sessions with different code share one schema,
so one session's unsaved migrations stop the others' setup until that work is
saved. Colleague uses the same action and reports the saved override.
