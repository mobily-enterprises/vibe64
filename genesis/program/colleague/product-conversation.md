# Colleague product conversation

Colleague gives the user a continuing conversation for discussing intentions and
operating Vibe64, independently of any development session.

The same shared assistant transcript displays available message timestamps with
both calendar date and time in the browser's locale and local timezone.

Colleague can inspect the actor's configured coding destinations and change the
requested session's chat mode or assistant through the existing selection action.
Its bounded inspection distinguishes saved `chatMode` and review
preferences from the mode of the previous/current routing request and its selected
model. Changing preferences alone does not send work or claim that a running
model changed. Mode inputs expose Senior, Junior and Auto explicitly; the service
retains goal, access, pending-work and engine-changeover guards. The access
projection reports configured roles, the setup each purpose uses, any Same as role
followed, effective selections, owner-approval need and missing prerequisites without connection bindings or execution profiles.

Colleague reads Main's Auto work plan through its canonical paged action. It
must finish all pages of one revision before describing the complete document;
a changed revision restarts the read. The user's approval, including explicit
delegation to approve an in-scope assignment plan, authorizes sending that exact
revision as `planRevision` through the existing Main Send action. Readiness,
active work, role, goal and access checks remain in the existing routing owner.

Reopening a native request that failed before dispatch keeps its reservation and
history, but does not show an uncertain-delivery banner. The shared runtime uses
the same dispatch evidence for status, pending delivery and its displayed error.
Attempted and inspection-only requests retain their receipt-inspection controls;
no saved request or application operation is replayed merely by reopening.
The browser facade's `cancelDelivery` always answers: a message the
application already accepted stays history, and any other is passed to the
JSKIT conversation's own delivery cancel, fenced like every other facade
operation (`packages/vibe64-colleague/src/server/browserConversations.js`).

Browser focus uses the existing realtime connection and original `focus.update`
action authorization. Its transient binding releases on socket disconnect or
component unmount and retires its pending navigation command. The release is fenced against a
newer connection for the same client; one tab cannot release another. Reconnect
registers current focus only, without replaying stale focus or resuming watches.

## Sources

- `packages/vibe64-colleague/src/server/Vibe64ColleagueFeature.js`
- `packages/vibe64-colleague/src/server/registerRoutes.js`
- `packages/vibe64-colleague/src/server/registerColleagueFocus.js`
- `packages/vibe64-colleague/src/client/colleagueFocusBinding.js`
- `packages/vibe64-sessions/src/server/Vibe64ConversationsFeature.js`
- `packages/vibe64-sessions/src/server/conversationHost.js`
- `packages/vibe64-colleague/src/server/colleagueActions.js`
- `packages/vibe64-colleague/src/server/colleagueSchemas.js`
- Main: `packages/vibe64-colleague/src/server/service.js`
- `packages/vibe64-colleague/src/server/colleagueServiceState.js`
- `packages/vibe64-colleague/src/server/colleagueName.js`
- `packages/vibe64-colleague/src/server/colleagueRecords.js`
- `packages/vibe64-colleague/src/server/colleagueThreads.js`
- `packages/vibe64-colleague/src/server/colleagueConversations.js`
- `packages/vibe64-colleague/src/server/colleagueWorker.js`
- `packages/vibe64-colleague/src/server/colleagueWatches.js`
- `packages/vibe64-colleague/src/server/watchSources.js`
- `packages/vibe64-core/src/server/watchObservations.js`
- `packages/vibe64-colleague/src/server/colleagueHistory.js`
- `packages/vibe64-colleague/src/server/focusAndNavigation.js`
- `packages/vibe64-colleague/src/server/navigationCoordination.js`
- `packages/vibe64-colleague/src/server/browserConversations.js`
- `packages/vibe64-colleague/src/server/colleagueTurns.js`
- `packages/vibe64-colleague/src/server/colleagueTurnInputs.js`
- `packages/vibe64-colleague/src/server/colleaguePresentation.js`
- `packages/vibe64-colleague/src/server/colleagueFailure.js`
- `packages/vibe64-colleague/src/server/attention.js`
- `packages/vibe64-colleague/src/server/assignments.js`
- `packages/vibe64-colleague/src/server/conversationSummary.js`
- `packages/vibe64-colleague/src/server/protocol.js`
- `packages/vibe64-colleague/src/server/usageKnowledge.js`
- `docs/colleague-usage/colleague.md`
- `docs/colleague-usage/lesson-authoring.md`
- `docs/colleague-usage/learning-with-colleague.md`
- `packages/vibe64-core/src/server/actionContext.js`
- `packages/vibe64-core/src/server/learningMode.js`
- `packages/vibe64-core/src/server/learnThreads.js`
- `packages/vibe64-colleague/src/server/conversationRecord.js`
- `packages/vibe64-colleague/src/server/archivedChatsUpgrade.js`
- `packages/vibe64-core/src/server/stateUpgrades/20261227-colleague-archived-chats.js`
- `packages/vibe64-colleague/src/server/parseConversationState.js`
- `packages/vibe64-colleague/src/shared/learningFocus.js`
- `packages/vibe64-colleague/src/shared/navigationPanes.js`
- `packages/vibe64-colleague/src/client/Vibe64Colleague.vue`
- `packages/vibe64-colleague/src/client/useColleagueConversation.js`
- `packages/vibe64-colleague/src/client/useColleagueLearning.js`
- `packages/vibe64-colleague/src/client/useColleagueTeachMe.js`
- `packages/vibe64-colleague/src/client/useColleagueFreshStart.js`
- `packages/vibe64-colleague/src/client/ColleagueFreshDialog.vue`
- `packages/vibe64-colleague/src/client/useColleagueHistory.js`
- `packages/vibe64-colleague/src/client/useColleagueWatchesAndOperations.js`
- `packages/vibe64-colleague/src/client/ColleagueWatchesDialog.vue`
- `packages/vibe64-colleague/src/client/ColleagueOperationsDialog.vue`
- `packages/vibe64-colleague/src/client/colleagueModel.js`
- `packages/vibe64-colleague/src/client/colleagueNavigation.js`
- `src/composables/useVibe64ColleagueNavigation.js`
- `src/components/Vibe64LocalColleagueHost.vue`
- `packages/vibe64-colleague/src/client/colleagueLearningRequests.js`
- `src/components/Vibe64ColleagueLauncherTarget.vue`
- `src/lib/vibe64AssistantHost.js`
- `src/components/StudioAppShellLayout.vue`
- `src/components/ShellLayout.vue`
- `src/components/studio/vibe64-session/Vibe64SessionAssistantMenu.vue`
- `src/composables/useVibe64SessionAssistantChoice.js`
- `src/composables/useVibe64SessionAssistantApply.js`
- `src/composables/useVibe64AssistantCatalog.js`
- `src/lib/studioUrls.js`
- `src/composables/useVibe64TemporaryAiColleagueView.js`
- `packages/vibe64-terminals/src/server/service.js`
- `packages/vibe64-terminals/src/server/serviceState.js`
- `packages/vibe64-terminals/src/server/serviceHostSlots.js`
- `packages/vibe64-colleague/src/server/conversationUpgrade.js`
- `packages/vibe64-colleague/src/server/learningWatchUpgrade.js`
- `packages/vibe64-colleague/src/server/nativeConversationUpgrade.js`
- `packages/vibe64-colleague/src/server/nativeContinuityRepairs.js`
- `packages/vibe64-colleague/src/server/retiredOperationUpgrade.js`
- `packages/vibe64-colleague/src/server/watchSourceRename.js`
- `packages/vibe64-publishing/src/server/publicationWatch.js`

## Public contract

Colleague has one conversation thread per mode. Each thread's transcript is in
the editor's private state (`<sys>/editor-private`, Core's `privateStores.js`),
which no session, agent or Preview reads; its engines work in the thread's own
folder below `<sys>/colleague/` (Develop's `colleague/<key>/`, a Learn thread's
`colleague/<learnerKey>/learn/<attemptId|lobby>/`, `learnThreadRuntimeRoot`).
**Develop** keeps the person's
one conversation (`colleague/<key>/conversation.json` there, owner key `<key>`)
with its previous conversations, watches and assignments unchanged. **Learn**
has a teacher thread per lesson attempt (`colleague/<learnerKey>/learn/<attemptId>.json`,
owner key `<learnerKey>:learn:<attemptId>`) and one learner-level lobby thread
(`learn/lobby.json`, `<learnerKey>:learn`) for Learn mode without a lesson. The
thread is chosen on the server only, from core `readLearningModeFor` (never from
client input); Learn threads use the same schema 3 record, validation, start
fresh and history, and keep their runtime work in `learn/<attemptId>/` beside
the file. The learner key is Training's (`learnThreadLearnerKey`: the signed-in
actor, or the local editor's OS user). `state.read` returns
`thread: {kind, attemptId?}`; the client rereads on
`vibe64.training.learner.changed` with reason `learning-mode` or `lesson`, and a
thread change never raises the other-tab notice or carries the draft across.

Only the visible thread keeps a live runtime: when a person's request resolves
to another thread, the previous one is released after its running turn settles
(the turn is never interrupted), and the service's `wait` for that thread
resolves only once its handle is released. A turn's own operations carry its server-built
`threadKey`, so they stay with their thread whatever the mode is now. Watch
polling continues for a hidden Develop thread; its observations wait and wake
only when Develop is visible again. Training closes an attempt, once it has
ended, through core `releaseLearnThread` (`learnThreads.js`): Colleague stops that thread (aborting
and cancelling a running turn without awaiting it, since the turn may be the
very `lesson.finish` call), flushes its saves, never writes its file again,
disposes the handle once the turn settles and removes its runtime work, and
never reopens that attempt's thread (until the attempt ends, Learn shows the
lobby); Training then moves or removes the file. Training never imports Colleague.
The runtime's `authorize` admits a handle's `cancel` and `dispose` for the
current conversation it opened for that person without the thread or login
checks that admit work: only Colleague holds handles and stops or releases one
after its own admission (Stop, a lesson's close, hiding a thread, a Claude
account change, shutdown), so a released thread's turn, and a turn whose
starting request the host no longer resolves to a user, still stop, and their
handles are still released.
`close()` stops each thread on its own and closes both runtimes, then reports
every failure together (`AggregateError`).
A running turn is no session's agent run, so Colleague tells the terminals
service of it (`turnRunningIn(projectSlug)`, filled into
`setColleagueTurnRunning` at setup and cleared at shutdown): a turn working in
that project, or in none, keeps the project in use, and idle cleanup leaves it
open.

Learn threads use `learnInstructions` (teaching, notes, lesson lifecycle and the
Learn refusal); Develop uses `instructions`, which only points to **L**. The
common catalogue predicate hides `vibe64.training.*` (except
`learning-mode.read`/`learning-mode.set`) and `navigation.open-learning` in
Develop, and `assignment.create` in Learn; it governs direct
schemas, search, contracts and execution, retaining the original
assignment-only background mutation rule. No saved history is rewritten.

Teaching uses only client state and existing operations. Both hosts report
`learningOpen` (Courses is open), `learningSurface` (`courses`, `progress`,
`archived` or `lesson`), `learningAttemptId` (the mode's `currentAttemptId`) and
`learningStepId` in focus from the shared Learning controller, so Colleague
knows the current step even while Courses is closed. Both derive those fields,
apply a command's `learning` part and confirm it with the one shared rule in `shared/learningFocus.js` (`learningPanelFocus`,
`applyLearningNavigation`, `learningPanelMatches`). Opening calls the
controller's `show({attemptId, stepId})`, so Courses shows exactly that lesson
step; closing (and opening an app place while Courses is open) calls
`minimise()`, which keeps Courses' place and is not the learner's own close, so
a phone's Colleague dialog does not come back afterwards. `openCourses()` and
`closeCourses()` stay the learner's own Courses button and close. **Teach me** records one
request on that controller; `colleagueLearningRequests.js` consumes it once for
the same signed-in person, reveals Colleague, rereads its state (`useColleagueTeachMe.js`, so the send
goes to the lesson's Learn thread) and sends the fixed text "Teach me this
step." through the ordinary send. When that read reports `modelSetupRequired`,
nothing is sent: the setup warning says to connect an AI and press Teach me
again, and offers **Set up your AI**. `navigation.open-learning` (no project) opens
Courses at an attempt/step or closes it; `navigation.guide` points at a real
place or opens it ("show me"). Both acknowledge truthfully with the guide receipt
`{shown, step?, reason?}`. On a phone the dialog minimises itself before
opening Courses or ringing a control, and when the person follows a link in the
conversation (the adapter's `openLink`: a plain click on a link that is not
`#…`), so the file or page it opens is what shows. Previous conversations cover
the page at every width: a link followed in one hides them (`hideHistory`,
which keeps that conversation; the history button's `reopenHistory` returns to
it, and only closing them starts again at the list), and on a phone the
conversation under them gives way too; after it gave way to Courses (a Courses
command or **Open in Learning**), the learner's own hiding of Courses
(controller `hiddenBy === "learner"`) reopens the dialog (`useColleagueLearning.js`), while Show me and
other app navigation leave the app visible.
In Learn mode, while an attempt is not ended, Colleague's header row (`useColleagueLearning.js`; drawer,
phone dialog, voice inside the same panel; not when minimised) shows a compact
**Step N/M** button (school icon, check once passed; name "Show the current
lesson step: <title>", title "Current lesson step: <title>") read from the
Learning controller only; Develop shows none. It shows the Lesson pane at that
step through the Learning controller (`showLearningStep`); on a phone, which
shows one surface, Colleague's full-screen dialog minimises first and the
avatar brings it back. Every action is a Learning controller call, so Courses,
focus and tabs stay in step; it has no server coupling. The Learn protocol makes Colleague
read the lesson with `lesson.read`, read and rewrite the learner's private notes
(`learner-notes.read`/`learner-notes.update`), report `step.check.run` results
as diagnostics, never claim a pass and never reveal a choice answer, tell the
person what a guide actually showed (or why not) in plain words rather than
quoting receipt fields or IDs, say plainly when a step's guide could not be
opened, and never ask the person to repeat a step that `lesson.read` already
shows passed. One lesson is in progress at a time: `practice.list` reads it and
the archived lessons; starting another passes `archiveCurrent` only after the
person agreed; `lesson.finish` archives a completed attempt with its project
and conversation; `lesson.restart`, `lesson.delete` and
`practice.archived.delete` run only on the person's request and require
`confirmed` after Colleague named that exact lesson and what is kept. Focus
accepts only the current field names; a retired focus field (such as the Rev 3
`practice` surface) is refused rather than translated.

The project assertion follows the turn's thread (core `learningMode.js`,
`readLearningModeFor(actor, { thread })`): a Learn thread opens only the
person's practice project ("You're in Learn mode. Press L to go back to your
projects."), a Develop thread refuses it ("This is a practice project. Press L
to switch to Learn."), both with code `vibe64_learning_mode_project`. The core
action context (and a host's `authorizeProject`) checks it before resolving
the project, from `context.colleague.thread`, so a turn running when the
person presses L finishes in its own thread's mode; the next request uses the
new thread. Switching is `learning-mode.set`, only on the person's direct
request or accepted offer.


Colleague uses JSKIT's `createConversationRuntime` for model turns, application
tools, native history, admission, cancellation and model replacement. Its service
owns product instructions, focused targets, watches, assignments and authorization.
Initial selection resolves the person's Colleague role: the owner's setup, after
saving its recommendations, for the owner; the team setup for others. When it has
no available route, the service records the
existing setup failure without admitting a model request and projects a bounded
`modelSetupRequired` presentation fact. Before a selection is committed, a read
also projects it when ordinary selection finds no usable Colleague route (an
unset role still counts when an AI is connected; no failure is recorded), so the composer and Teach me know before any send. The client keeps the original JSKIT draft
and offers the existing account owner: a host may navigate to its own AI
accounts page, while standalone dispatches its existing Account settings request. The
control sends no message, changes no selection and performs no credential action.
After setup, the person's next explicit Send retries through ordinary selection
and admission; the UI does not promise an unavailable response.
Its initial native history retains the original 24-row window with each
text excerpt limited to 2,000 characters. Pending product rows occupy that window
before the drained batch is excluded from its seed; autonomous input adds no row. The service
supplies these limits to the existing shared native continuity owner; saved text,
the current input, attachment references and delivery fingerprints remain intact.
Returning engines still receive all missed or corrected messages without this
initial seed clipping. Generic native defaults and direct-API continuity are unchanged.
Native Colleague preserves the original application pending worker: each Send
saves its own actual user row, ID and captured focus immediately on admission.
First model preparation remains in that tracked worker's original cancellation
and setup-failure lifetime. The prepared owner determines API versus native
admission; unavailable setup returns the original unsent result, and shutdown
joins preparation without admitting the request. Later native requests retain
the independent application admission and captured focus described below.
While a response is in flight, later rows wait without native steering or Stop.
The product drains them into the next completed response together, retaining
cumulative authored IDs as application authority. Its internal native response
has a distinct verified receipt; app acceptance never fabricates native user ACKs.
Browser navigators share one result contract: navigation returns the settled
focus itself, which the shared receipt builder acknowledges unchanged. Every
host builds its page focus and browser navigator with one composable,
`useVibe64ColleagueNavigation`: it validates a command's pane, session,
Database, Integrations and Plan combination before routing, starts the
requested view from a clean query, waits up to 15 seconds for that exact view,
and lets a newer navigation supersede an older one. A host may add its own
dashboard panes, name the pane of a non-project page by its route, require one
signed-in actor across a navigation, and keep the selected conversation in the
URL; without that, navigation opens the conversation itself. With it, only the page
and the URL's own session, conversation and chat move the URL's conversation into the
session view: an address that adds something else, such as an AI task window opening
as the view's selection, never reads as the URL asking for the conversation it named
before.
A failed Colleague turn shows its product error even when the native snapshot
reports none.
Before parsing or executing, the product settlement checks pending rows and
discards an obsolete completed response. A late admission after final publication
continues the same worker allowance. Public owns this pending/focus/assignment
coordination; JSKIT's existing `runBoundedAssistantToolLoop` owns the fixed parser,
24 completed-response allowance (including discarded responses) and two
cumulative invalid-response corrections. Its prepared native response retains the existing
durable tool executor as the sole effect owner, with fresh product authority.
The native worker retains the original catalogue tool set across response exchanges,
so loading an exact discovery contract permits the following execute response.
Its lifetime ends with the worker or a change of focused project, interactive versus
autonomous policy, or autonomous read-only policy. Public supplies that set to the
existing prepared response executor; JSKIT keeps each native response's own durable
operation ID and rechecks current authority and action availability. Loaded contracts
are not persisted, shared with another worker, or substituted for permission checks.

The fixed native envelope validates decoded replies up to 16,000 characters,
progress up to 280, tool names up to 256 and arguments up to 262,144. Its separate
finite native wire capacity is 1,670,455 characters; ordinary/API/Main limits stay
unchanged. Native application-wake input has a separate 1,572,864 UTF-16-unit
serialization budget: the existing 262,144 context/framing allowance, twice that
for the retained raw argument string, once for its result object and twice for
that result copied into feedback. Both argument and result payload byte guards
stay at 262,144; the product keeps full previous-operation arguments, result and
feedback rather than dropping accepted data. This finite transport allowance
does not impose a new aggregate batching policy or guarantee arbitrary-sized
original batched context. The product supplies protocol
instructions and correction feedback. Shared private marked carriers remain in
the original store but are excluded before human paging and native catch-up.
The verified decoded final is written through the prepared response's original
same-store publisher. No second history or browser-only hiding owns that final.
When a person sends B/C while native A is still active, the shared Codex writer
resolves A's existing private authorship before appending its final, commentary or
thinking. Native message/output IDs and explicit correction targets remain exact;
new human rows cannot acquire A's raw envelope. The original queued companion now
holds native completion, admits B/C, and only then releases A, rather than holding
a response after its canonical write already finished. Ordinary unpinned transcript
pairing remains unchanged; this adds no history repair or native steering.
Its existing partial-reply and browser-stream projections reuse the
original trailing-high-surrogate guard for display only, leaving completed events
and canonical text unchanged. The terminal service supplies authorized account resolution and
managed execution. Each person has an independent native scope.
The standalone Codex driver retains the first exact admitted application-tool
failure across direct interruption and delayed native completion. Only the same
latched error with current provider/thread/turn fences enters the existing
observation-stop owner, which pauses and verifies the same goal and persists the
stopped barrier before the original pending recovery joins. Confirmed native
cleanup retains the original application-tool failure; it is not classified as a
provider failure or unconfirmed cleanup. Actual Stop refusal or recovery failure
still retains the unavailable barrier. An uncertain effect receipt remains
uncertain and is never resent by cleanup. Supplied native ownership, ordinary
Stop and account invalidation keep their existing guards; no new recovery owner
or repeated application effect is introduced.
The shared host preserves the native Claude profile lookup used by Main;
it inherits an explicit configuration directory without inventing a default override.
Colleague explicitly opts its workspace-owned host into the original Claude
account-change policy. A Claude account change stops and waits on no Colleague
conversation: an answer in progress continues on the newly connected account,
or ends at once as signed out. The thread keeps its history and applies the
current account with its next message. Verified old-process retirement precedes current-account
binding and same-history resume. Generic hosts remain strict by default, and
completed response receipts retain their original identity checks. Hydrating a
saved Colleague error keeps its inline presentation and recovery controls without
issuing a global page-load toast; explicit action failures retain their notices.
The shared Claude driver also retains the original distinction between the private
logical scope and credential-home native history: an explicitly supplied scoped
binding must match both trusted host paths and retains its saved native UUID under
the shared account guard. Ordinary bindings retain their workdir checks.
During native initialization, the factory shares its existing private stop closure
through the trusted startup callback. The shared owner retains an exact-ID,
in-memory cleanup receipt until native-handle transfer or confirmed release;
startup cancellation and initialization failure join that same cleanup owner.
An unconfirmed stop or release failure retains the receipt for retry. Native
account/workdir guards, historical recovery and foreign execution refusal remain
unchanged; no startup receipt is serialized or inferred from missing processes.
This driver facility does not import retired product bindings; their verified conversion remains the
application's stopped, numbered-upgrade responsibility. The new
`20261009-colleague-native-continuity` owner converts settled original native
bindings with unchanged selection and one actor-private scope. Claude additionally
requires its completed scoped receipt and original account pins, exact credential
HOME and an unambiguous complete native history ending at that receipt's user ID.
The existing reader's strict-tail option is used only for stopped inspection;
ordinary live reads continue to tolerate a writer's partial last frame. Its
stopped opt-ins return raw authored inputs and native final carriers from the
same existing branch loop. Successful results retain the live final semantics;
StructuredOutput inputs are candidates qualified jointly by the original
completed scoped receipt and exact canonical final. Recorded terminal failures
and conflicting candidates refuse; default history shape is unchanged. Active
goals, foreign/multiple Colleague claims, unknown operations and missing or changed
receipts fail before publication. It preserves canonical rows and the original
retired/native receipts; no old request journal, inference or auth query is made.
It maps the exact digest format into the unchanged fresh native-account guard,
without an external integration shortcut. The existing backup publisher retains
exact before/after bytes; retries reinspect native evidence and compare the full
expected product to the immutable replacement, retaining its prepared segment ID.
Normal admission supplies current instructions before the next request.
This is scoped stopped conversion evidence, not authentic upstream acceptance
or platform-wide native UUID inventory. External Claude conversion verifies
all original provider pins using the original `claudeProviderAccountIdentity`
owner, then calls the shared `claudeConnectionIdentity` owner for the existing
endpoint-aware native binding; no key is copied or remotely validated. OpenCode
conversion uses the existing native session/message/part projection and last-input
reader over a stopped read-only SQLite snapshot. The exact original
`openCodeDetachedPrompt` suffix and frozen schema are persisted compatibility
data; only that byte-exact suffix is removed from the inspected prompt before
application-envelope decoding. Native bytes remain unchanged. Exact private scope, latest
admitted input and final reply must match the written product evidence. Pending
native inputs or SQLite sidecars refuse before backups. Its original absence of
a historical thread-key digest is preserved; current fresh native admission
owns present connection authorization and pinning. These are existing-owner
format adaptations, not authentic upstream conversion acceptance.
For original Codex, the existing managed runtime context supplies the trusted
native home and SQLite override; the shared raw rollout iterator and separate
native goal reader supply native format. The application validates exact UUID,
private cwd, original input and completed run/final reply, no newer native work,
and absent/paused/complete goals before retaining the empty original tool policy.
A missing goal store, native journal, unsupported fork/Undo/compressed
rollout or foreign native claim refuses without changing original files. The original empty-input tool/schema continuations retain the most recent
nonempty authored batch, whose last item must match the canonical person reply.
Native terminal errors and missing final turn context refuse. Historical
compaction retains raw rows; supported0.151/0.156/0.159 field/order predicates do
not gate on creation version. Original autonomous updates require the exact
system marker, native autonomous input and completed final, not a stale human
currentTurnId. No old account digest is fabricated; normal fresh account checks remain before work.

The private `conversation.json` remains the authoritative product record. JSKIT's
record transactions commit its canonical transcript and runtime metadata through
the existing atomic writer, together with watches and assignments. There is no
reconstructed in-memory transcript. Turn metadata survives restart. Each save
(after each JSKIT transaction and each service change) serializes and
atomically rewrites the record (a save whose text is unchanged is skipped), so
the record holds only the current chat and, for each retained previous
conversation, its index entry (`archivedChatIndex`: scope and runtime IDs, model
choice, archive time, the Start fresh that kept it and its unconfirmed count).
Each retained conversation is its own file beside the record (Core's
`archivedChatsFolder`: `conversation-previous/<scopeId>.json`, a Learn thread's
`learn/<thread>-previous/`), written once at Start fresh and never changed, with
every retained conversation's message IDs in `message-ids.json` there. Nothing
limits how many a thread keeps, and a save's cost no longer grows with them.
Records an earlier release kept with each retained conversation whole are moved
by the stopped-service `20261227-colleague-archived-chats` upgrade; opening one
before it refuses, asking for the upgrade. The earlier schema-version-2 upgrade retains the old transcript and retires the previous native binding through the
numbered stopped-service upgrade `20261002-colleague-conversation`; opening a
legacy record refuses to mutate it or run inference.
Opening a genuinely missing record creates only a new in-memory chat until a
normal write is admitted. Invalid JSON or an unsupported record shape is never
replaced with an empty chat: the read reports an actionable error, leaves exact
bytes untouched and drops only the failed in-memory load promise. After the owner
repairs or restores the file, the next read retries it without a service restart.

Explicit **Start fresh** recovery retains the previous chat as read-only history
(its own file, written before the record names it, so a stopped rotation leaves
only a file its retry writes again) and installs a genuinely new public and
backend identity in the same private record. It preserves the person's model preference, watches, assignments and
captured project destinations, and never resends an old message. The original
admission and atomic writer own rotation; the original common runtime retires only
the settled chat. Active turns, summaries and stop operations must finish first;
a summary receipt left by an unconfirmed close does not block rotation.
A pending directory-only read retains the original post-mkdir identity fence,
so it cannot cache an old host after rotation. The opening guard covers actual
runtime acquisition and subscriptions, rather than preventing that safe rotation.
A recovery operation ID retains its exact successor receipt across lost responses
and restart. Old facade operations fail before admission; an old voice binding
cannot silently enter the new chat. Product invalidation refreshes other tabs'
active identity while retiring their old transcript subscriptions.
Previous-conversation queries use the original paged transcript and product
visibility rules without opening a model, supplying a composer or granting tool
execution; the list reads the record's index, and a page reads its one
conversation's file. A send refuses a retained conversation's message ID from
`message-ids.json`, read once per thread. Bounded client-reported unconfirmed submissions remain labelled as
unconfirmed annotations, never canonical receipts or executable requests. An
existing canonical receipt is displayed once. Assignment authorization resolves
its exact original message IDs across retained chats without replaying work.
The stopped-service `20261006-colleague-conversation-history` upgrade adds schema
version 3, retaining each existing chat's exact original runtime identity and all
history. It backs up the whole user record; normal reads never convert old formats.

Stable instructions remain installed through JSKIT's engine adapters. Focus,
observations, user-request identities and assignment summaries travel as bounded
application data alongside a turn, without changing the system prompt. Ordinary
user text remains readable in the transcript. Tools use the shared action catalogue,
with current permissions checked again at execution. Autonomous turns expose only
queries and, where an existing assignment authorizes them, its bounded commands.
An unavailable tool call cannot grant itself authority or cause automatic retries.

The server exposes state, focus, message admission, stop and context operations.
Its browser-conversation facade supplies the existing JSKIT assistant integration
with the same runtime and authored receipts. Reads before model setup use the
saved transcript without starting a native engine. Send and Cancel delegate to
the existing Colleague actions. A follow-up cancels and awaits the current response
before starting the new request, retaining captured focus, watches and cleanup.
Releasing a browser subscription does not stop the turn.
Explicit history queries pass only `beforeTurnId` and `limit` to the existing
JSKIT transcript page reader, before or after model setup. Ordinary reads keep
their full-history default. Both paths retain the same product visibility and
current authorization; no second paginator or history copy is introduced.
The model picker also uses that shared authenticated facade. Its declared
selection input reaches the original `model.select` action, which retains
catalogue revision, account access, active-work guards and the atomic selection
commit with the runtime configuration. The former private model route is removed;
there is no second selection implementation or browser access to native settings.
Prepared selections first inspect the common runtime's current native status;
an unchanged selection also crosses its configuration guard before its product
preference is committed. This preserves the native
binding while requiring explicit Stop after unconfirmed native cleanup, even
when the product worker has already settled as failed.
The generic Codex observer forwards a non-retrying, nonempty native error to
its existing driver signal owner. That driver checks the current native
thread/turn, uses the original active-turn recovery to inspect its actual saved
status, and recovers an exact completed answer before reporting failure. An
active failed request rejects its waiter while retaining truthful native activity;
the original driver cleanup then owns interruption. Retrying errors and foreign
or late predecessor turn IDs cannot cancel the current request. Main's supplied
native owner keeps its existing notification callback and outcome policy.
Colleague supplies its original 500ms missing-final grace through the common
runtime's server-owned `limits.codexFinalizingGraceMs`. The generic Codex driver
passes it to its existing run owner and journal; Main's supplied owner and the
standalone default retain 10000ms. Colleague also explicitly enables
`limits.codexFinalizingGraceAfterHistoryRead`, starting its interval after the
first exact history read as the original detached watcher did. The existing
timer retains that first local clock through repeated or held expiry reads;
current turn, Stop, successor and goal checks prevent obsolete recovery. Main
and the standalone default keep their completion-based clock. Native completion
timestamps and persisted metadata are unchanged. Colleague also selects its
original 500ms failed/interrupted-status detail interval through server-owned
`limits.codexFailureDetailGraceMs`. The existing exact-turn timer and notification
FIFO retain the first deadline and return the status task immediately so a later
nonretrying error can supply its exact detail. Exact error identity passes through
active reconciliation; blank failed history cannot erase a received error.
Already-failed initial history, user cancellation and control reconfiguration
remain immediate. Repeated status or a successful-final-to-failure transition
cannot regrant the interval, and a held successful history read yields to the
pending failure operation. Main and standalone defaults retain immediate failure.
No second timer owner or watcher is introduced.
On missing-result expiry, the generic driver projects the original
`response_delivery_failure` checkpoint as failed delivery and rejects its waiter
with the native owner's missing-text error. The native turn remains completed;
an absent answer is not projected as a completed common response. Supplied Main
owners keep their existing projection. This prevents the product from attempting
to display an absent assistant reply and reporting a JavaScript dereference error.
Each operation and live observation rechecks the original request's current
authority; an actor change cannot reuse an earlier person's conversation scope.
The sessions-owned conversation provider supplies the local request guard and
action context to the one assistant feature. Colleague contributes its existing
facade and declared schemas as an optional capability; Main does not depend on
Colleague being enabled. Colleague's conversation IDs, routes and product policy
remain unchanged, and neither product registers a second transport.
The facade retains Colleague's history visibility: internal wake prompts,
tool receipts and incomplete saved answers are not exposed as completed chat.
The exact completed watch notice remains visible through the existing system
message renderer; its projection excludes private wake data and arbitrary system text.
Transient snapshots retain authored identity and request origin; autonomous tool
commentary retires any earlier unclassified partial without becoming a spoken
progress acknowledgement. Browser configuration does not include Colleague's
internal system prompt. These projections do not rewrite stored history.
The drawer uses JSKIT's retained conversation binding for draft, delivery,
transcript, live updates and cancellation. Its model picker, watches, navigation
receipts and custom toolbar remain product presentation. Text and voice retain
one exact actor/conversation target. Live recording preview is applied after
canonical delivery and cannot acknowledge an unaccepted message. Product reads
refresh on invalidation, reconnect and opening; window focus performs no read
and no browser polling runs.
The same JSKIT application-tool records supply a bounded recent-operation
projection. At the first durable reservation, Public adds only a human label and
the admitted focus's exact project/session/conversation target; later result
writes preserve that annotation on the same call. The browser maps running,
completed, verified failure and unknown outcome separately, without exposing
arguments or result payloads. Catalogue search/contract calls are omitted from
product receipts. Opening a target uses the existing host navigation and never
replays the call. Failure and uncertainty controls only prepare an explicit
person-reviewed follow-up draft; uncertainty asks for inspection and forbids
blind repetition. No operation registry, automatic retry or browser authority is
introduced.
Opening or restoring the Colleague surface transfers keyboard focus to the
binding-owned composer after its presentation target is mounted. Minimize,
Close and Escape return focus to the existing launcher; the phone presentation
retains the dialog's focus containment. This keeps keyboard interaction within
the visible conversation without adding another focus owner.
The product composition gives the shared upper-right avatar and voice controls
their own layout row, including the smaller hidden-avatar control, so scrolling
conversation content can never move underneath them.
An unfinished pre-receipt application-tool record remains visible after restart
as an unknown legacy operation. It has no invented target, cannot be presented as
executing and cannot prepare a retry. This read-time presentation does not rewrite
the historical record or replay its effect.
Application invalidation also reloads the existing shared conversation binding,
so a worker's final ready state restores model and Stop controls after its
earlier native-settled event. The canonical coalesced read retains the same
actor/conversation authority; metadata refresh alone cannot update these controls.
The same original body supplies the combined view through one binding-owned local
target in the root voice host's existing presentation slot. It keeps the core
transcript and custom composer, adding the extracted voice controls beside the
upper-right avatar overlay and keeping review in the feedback area. No second reader or controller is acquired. Recorded
speech stays separate from the editable typed draft; continuous hands-free capture
keeps typed Send independent, while one-off capture and startup retain their guards.
The transcript opts into hidden-view retention, preserving the reader's position
across minimise/reopen through the shared scroll owner. The body has no Talk/Text navigation, and remains available
for typing when voice setup fails. Minimize/reopen retains the same target and
body; actor loss and unmount keep the original cleanup fences.
Its query actions `vibe64.colleague.usage.topics.read` and
`vibe64.colleague.usage.guide.read` discover and read task guides shipped under
the application root's `docs/colleague-usage/`. The topic index is searchable and
paged, and returns bounded metadata without guide bodies. A guide read returns
one complete document of at most 48,000 Unicode characters (the owner raised it from
24,000 to 32,000 on 30 Nov 2026 so that guides keep their detail, and to 48,000 on
11 Dec 2026 when a guide passed 32,000; a guide that outgrows it means raising it
again, never trimming or splitting the guide) and refuses a larger,
untitled or unreadable guide. A larger guide's refusal says so: "The `<topic>` usage
guide is longer than the 48,000 characters Colleague reads whole. Its application
release needs a higher limit." The index isolates such a refusal: it lists that
topic ID with its reason instead of a title, logs one warning naming the file
and its size, and keeps every other guide available. Guides are never truncated;
public's guide test fails when a shipped guide exceeds the limit. Topic IDs cannot
choose arbitrary files or follow file links. Lookup needs authenticated access
but no selected project; it opens no session and starts no inference.
Colleague reads the relevant guide before naming exact controls, explains useful
steps and offers supported execution. How-to questions and offers remain
informational; accepted offers and direct requests retain native target,
permission and confirmation rules. Guides cannot authorize actions or provide
source, shell or screenshot tools. Missing documentation is reported without
inventing UI. Hosts ship their guides through the same application directory.
A host authenticates the person at the shared action boundary; public local mode
uses its local identity. Separate people have separate state. New conversations
use a private empty native scope and an accessible configured Senior model. They
have no repository context or coding tools. Product operations use JSKIT's native
action catalogue and each operation's own authorization, validation and results.
The shared project context accepts deleting projects only when the operation
declares that lifecycle scope; callers cannot grant it through input fields.
JSKIT admits complete native tool requests, saves their reservation before
execution, then saves the result before further inference. Interrupted reservations
and uncertain server failures remain inspectable and are not executed again. Model
output alone does not establish that an application action succeeded. The same
shared executor serves all supported engines.
Unavailable autonomous commands remain excluded from the tool schemas. Their
verified no-effect refusal is saved by the shared catalogue and returned to the
model for a real final reply; provider failures and uncertain effects still stop.
Colleague cannot upload a file and is never shown an attachment's id, so its view
of the catalogue (`colleagueToolActions` in `colleagueRecords.js`) offers the
temporary-chat turn (`vibe64.terminals.temporary-conversation.turn.start`)
without `attachmentIds`, and refuses a call that sends them before it runs
("Colleague cannot send attachments to a temporary chat.",
`vibe64_colleague_attachments_unsupported`); the person's own temporary chat
sends attachments through the same action unchanged.

Product snapshots show user text, completed replies, commentary and the fixed
completed watch notice; unfinished wakes remain hidden. Streaming uses JSKIT's
normalized message
events. Partial tool arguments and reasoning are not exposed as assistant text.
Realtime updates remain actor-private, coalesced over 25 ms, with
stream epoch/revision checks. HTTP refresh and socket reconnection reconcile the
same conversation. The shared voice binding consumes that projection and canonical
completion. Neither projection edits the typed draft.

Tool progress is commentary, separate from the final answer. Product instructions
request a short sentence for the first interactive lookup. The original first-only
acknowledgement is selected at the shared tool owner's reserved, pre-execution
event. A completed reply from that exact authored turn supplies its text; otherwise
the original “Let me check that.” fallback applies. The selected `interimReply`
is transient product presentation on the same authorized read/subscription, not
another stored assistant answer. A single generation-fenced projector runs before
both product and browser publication, independent of subscription callback order.
Colleague supplies the shared runtime's server-owned `persistCommentary: false`
policy. The existing final and recovered-output writers exclude commentary;
Codex's original live output owner completes/publishes the stream without a
canonical row and retains native item/fingerprint deduplication. Other consumers
keep persistence by default. No existing rows are deleted, and native provider
history, reasoning and action receipts are unchanged. The existing Codex store
resolves exact native thread/turn/outer-request/segment ownership to the canonical
authored row. Its transient stream retains that per-item custody privately;
completion resolves pending custody only to that same admitted row. Exact completed
text is published once through the existing message event after accepted and
before the original delivery commit permits tools, using the request's existing
progress custody for an early completion. Fresh subscriber authorization also
checks the captured owner/segment and unsealed request. Ordinary reads, repeated completions and duplicate cleanup do not replay
it, and a saved patch for the same output keeps its original canonical identity.
Pending origin alone and first-seen unproven completions cannot manufacture an
authored row; captured predecessor output cannot become successor progress.
This carrier alone does not authorize an effect. Native completed-envelope
Colleague instead uses the exact validated response's reserved tool receipt for
its first intent, with the shared parser's 280-character pre-effect bound. The
API path retains `maxApiToolProgressCharacters`; final replies remain16000.
Ordinary Main native tool behavior is unchanged.
Autonomous notifications suppress progress in the live projection. Stop, superseding user instructions and
failure clear transient output. An accepted application wake is retained even when
its watch is cancelled; cancellation stops that notification, suppresses its late
reply and leaves the watched coding agent running.

A known message ID is admitted once. Credentials and HTTP requests are never
persisted. Fresh authenticated access is required to continue after restart.
Uncertain native delivery must be inspected before another submission; neither
reopening nor recovery replays it. Failed record writes preserve the last committed
history and prevent the unsaved request from starting.
The shared inspection owner distinguishes an exact settled native no-admission
record from an unknown acknowledgement. Its typed not-sent result releases only
that request's restored client uncertainty barrier, retaining the draft, payload,
history and every genuinely unknown request. Current and retired no-admission
records require explicit false attempt markers without conflicting copies,
in-flight dispatch, replacement or storage/execution uncertainty. No native work,
canonical receipt, predecessor mutation or replay is manufactured. The original
retired-ID guard still requires a new authored message for a successor.

An accepted request captures its UI focus. Subsequent navigation does not silently
redirect its operations. New steering can arrive while a model response is active;
code checks it before dispatching that response's tool. Stopping Colleague stops
its native turn and preserves history; it does not operate a coding-session Stop
or any audio playback. Tools themselves retain their ordinary cancellation rules.
New steering carries its own captured focus into the next decision boundary;
merely opening a different project does not change an earlier request's target.

The host can mount the reusable text drawer outside routed project content.
Its shared chat element accepts messages and steering while a turn is active.
The host supplies the existing avatar, application voice configuration and
display name (default Colleague). A host provides its name resolver as the
optional `vibe64.colleague.name-resolver` capability, and the service includes
its current value as data in each model turn. Changing the name
updates labels and future replies without replacing native history or typed drafts.
Colleague owns a mounted 380-pixel right-hand desktop navigation drawer. Its
Vuetify layout registration reserves space beside the existing workspace and
Preview, below the app bar, with no scrim or route-driven dismissal. JSKIT's
existing inline ConversationDialog holds the desktop panel; its fullscreen dialog
holds the phone panel. One original body Teleport selects the responsive target,
retaining the root target-switch slot when needed. The adapter, runtime, composer
and outer body survive resize, minimize and reopen, preserving drafts, history
and the existing voice session. The default inner Transcript scroll DOM remounts
and follows latest on reopening; the host does not opt into hidden-reader retention.
There are no Talk/Text tabs on that adapter path. Opening starts neither capture
nor read-aloud. Tap Talk starts hands-free; a hold records push-to-talk and release
sends, with automatic connection setup. Its existing portrait control hides or
reveals the face, while short containers can clamp the artwork.
JSKIT's existing canonical speech queue preserves the original cleanup order:
an 8,000-character raw Markdown window feeds the unchanged normalizer, and spoken
output is bounded at 4,000 normalized characters. Code within that window leaves
room for the following explanation. The streaming owner retains raw consumed
offsets for revision checks and limits phrases against normalized consumed
prefixes, including intervening whitespace; it also bounds total appended text.
Reaching the spoken limit ends synthesis without claiming completion before the
canonical final and actual playback drain. Optional Main activity narration keeps
its separate original observed-delta cap. Application history, output identity
and personal preferences remain in their existing owners.
The cog holds personal voice selection. The frame's minus minimizes; X/Escape
within the conversation closes and releases audio, discarding unsent speech. The header avatar owns the minimized-session
badge and reopening of the existing target, with a microphone cue while listening
and an adjacent Stop voice button. Clicking that avatar while the conversation is
open minimizes without ending audio. Desktop workspace clicks do not dismiss
the drawer. The phone keeps the original shared dialog focus and dismissal owner.
Relocating the original body preserves its typed draft and state; failed voice
setup leaves that body usable. Main uses the same host artwork and collapsible
overlay in its existing text view; its retained target keeps the caption fallback
when that view is unavailable.
The host supplies artwork and display preferences, not another voice slot
or controller. A 350ms hold on the launcher opens the same voice session and records
for explicit review; release finishes, and lost capture cancels. The trailing click
cannot also open the text panel. Keyboard hold and pointer ownership are handled
by the shared launcher. Public Vibe64 supplies live state, captured focus, stable
message identity, canonical admission and cancellation to the binding.
Colleague's persistent instructions still request brief replies, with detail when
asked. Model, Stop and Send/Steer retain their exact original composer toolbar.
The avatar and voice tools form a fixed upper-right overlay over scrolling
text, starting shown or collapsed as the root voice host's colleague avatar
visibility says, and collapse without ending the voice session. The collapsed
row has passive Listening and Speaking indicators from the exact current voice
session; Show avatar is its only action. Muted capture does not display Listening,
and speaker preference alone does not display Speaking. Pending speech review
remains outside that overlay. Tab from a
sendable draft focuses Send/Steer without propagating to the dialog focus trap.
Colleague's retained browser binding resolves `admitWhileWorking` for actual
native snapshots and `deferWhileWorking` for API or unresolved snapshots, through
the same serial delivery tail. Typed and spoken requests keep separate IDs/data;
voice does not merge queued messages or consume the typed draft. The facade
advertises `steering:false`: native follow-ups use application admission, not
native steer. API followers wait for the same subscription's ready state. The
current policy is rechecked before an application-admission follower dispatches;
a changed backend cannot inherit its captured native permission. Stop cancels
local undispatched followers; actor/access retirement and unknown-receipt guards
remain. Product admission is distinct from each internal native response receipt.

Idle model selection uses the original access/configuration and replacement
journal. Native→API transfer removes only the native output schema through the
current authorized configure guard before verified disposal and same-store open;
it does not widen ordinary output bounds or send model work. The authorized
browser read retains runtime controls and uses the existing application transcript
presentation page under the ordinary owner, filtering private carriers before
counts/cursors. Native-owner pages keep their shared presentation policy. Exact
scope is rechecked after reads; raw preservation and product history remain.
Voice submissions use the same message-ID admission as text, carry their
recording's original focus, and never alter the typed draft. Colleague's API stays global when the
selected project changes. Opening a view sends a command only to the initiating
browser; the actual router and conversation owners acknowledge its result.
An unacknowledged or failed navigation is reported as failure, not completion.
Connection failures use the existing footer status and clear on a current
successful refresh. Stale failed reads cannot restore a recovered error.
Command and model failures use shared transient action feedback without adding
an error block to the drawer; an unchanged retained model error is not announced
again on every refresh. Failed text submission preserves its draft and retry identity.

JSKIT retains each native binding and its exact execution identity in the same
conversation metadata. Reopening observes or stops an owned orphan before further
work; no process is reclaimed by guessing its PID. Failed cleanup stays visible.
The model picker uses the existing actor-aware catalogue. Switching is unavailable
during active work. A selection checks access, then uses the shared replacement
journal to preserve logical history and prepare the destination native conversation.
Model selection is committed with the replacement metadata. An interrupted switch
requires selecting the same destination again to finish that operation. Switching
starts no inference and does not change coding-session routing.
Colleague compares its original five selection fields: engine, model provider,
model, agent and variant. An identical choice retains the current segment; a
changed choice requests a fresh native binding through the shared transaction,
including changes within one provider. Other consumers retain JSKIT's default
selection policy. A pending switch retries its recorded retirement policy,
including an older request's missing field, without changing the operation.
The product choice is published only after the replacement commits, even when
agent or variant changes leave the runtime configuration equal. Colleague's
logical conversation, transcript and uncertain predecessor receipts remain;
the next authored message uses the existing native history catch-up. The native
account identity guard remains enforced rather than relabelling an old thread.

Conversation watches are ordinary create/list/cancel/resume actions. Each thread
(the Develop thread, or one Learn attempt's thread), whose record holds its
watches, can retain up to 16 active, paused or pending (fired, its report not yet
delivered) watches, conversation and state watches together; the 17th is refused with
`vibe64_colleague_watch_limit` ("Cancel an existing watch before adding another"),
and cancelling one admits the next. Each watch has an exact project/session and
optional temporary-conversation identity. Conditions cover completed replies,
finished turns and explicit attention states; failures are reported for every
condition. Ordinary reply watches accept canonical completed assistant/commentary
responses during active work, preserving truthful `working` and `settled` facts.
Partial text, thinking and tool output remain excluded. This deliberately extends
the original settled-only reply predicate for ongoing-goal steering; it does not
declare the work complete. One-shot watches report the next response, which can be
progress rather than a resolved question. Assignment watches retain their native
completion boundary. An unreported reply does not advance its answer cursor,
so a final answer saved before the native idle event remains eligible afterward.
An existing completed response is reported immediately. Quiet output
does not imply that an agent is blocked. One-shot watches retire after delivery;
ongoing watches compare run, message and status cursors to suppress duplicates.
Auto implementation handoffs count as working until admitted or interrupted.
A session whose plan is Checking (`planChecking` on `vibe64.sessions.inspect`: its full test suite runs with no AI
turn) reads `background` (`readWatchedConversation` in `attention.js`, never for an archived session or over a working
AI turn's own status), which `watchObservations.js` counts as working and not settled: a finished watch fires once the
check ends (Done, or waiting for the person), and an assignment's reply, which needs a settled reading, waits for it too.
Uncertain continuation delivery and settled incomplete outcomes need attention;
the coding model's partial final reply does not clear that waiting state.
Hosts can register an authorized reader for a named workspace conversation source.
Those watches use the same scheduler, cursors, budget, cancellation and notification
flow without a project/session. Only the owning host action supplies that source;
ordinary watch input cannot choose it. New records retain the optional source name;
existing records without it remain coding-conversation watches without rewriting.
Unknown sources pause rather than falling back to a coding session. Reusing a
watch ID for a different target, source, condition or question is refused.

There is no `learning-task` watch source; the numbered practice-sessions upgrade
removes saved Learning watches and their observations.

Watch sources (`watchSources.js`) are one registry for everything Colleague can
watch besides a project's own coding conversations, extended by owners through
composition. `registerConversationSource(name, read)` adds a conversation source
(above). `registerWatchSource({ id, label, description, scope, input,
conditions, read, entity? })` adds a state source: `read(input, context)`
answers `{ fingerprint, summary, conditionsMet }` through ordinary actions under
the watcher's authority. `scope: "project"` sources take `input.projectSlug`,
whose access and Learn/Develop rule apply to every read. `entity` names the
realtime entity whose `entity.changed` events (entityId = project slug) trigger
an early read. The assistant lists state sources with `watch.sources.read` and
watches one with `watch.source.create` (`source`, exactly its `input` fields,
one of its `conditions`); `watch.create` stays the coding-conversation
contract and never accepts a source. A state watch records `source`, `input`
and `projectSlug`; its cursor is `{ fingerprint, conditionsMet }`. `changed`
reports the next fingerprint change. Any other condition reports when it
becomes true, at once if it already holds. Scheduling, cursors persistence,
the 16-watch budget, pause/resume/cancel and wake delivery are shared with
conversation watches. Public Publishing registers the `publication` source, and
a composed host may register its own. Application usage
("stats") has no source until something records usage.

An owner that renames a source it registers, and perhaps some of its
conditions, moves saved watches with it through `renameColleagueWatchSource({
systemRoot, apply, backupRoot, report, from, to, conditions })`
(`watchSourceRename.js`, exported by `conversationUpgrade.js`), called from
that owner's numbered stopped-service upgrade. On every watch whose `source`
is `from` it sets `to`, and renames a condition named in `conditions` (a plain
map of old to new condition names) in the watch's `condition`, its cursor's
`conditionsMet` and the `reason` of each queued observation it made, which
also takes the new `source`; a watch on another source keeps its conditions,
and a condition the map leaves out is kept. It reads each person's Develop
record and Learn threads with their owner keys in the editor's private state
(every upgrade that calls it follows `20261201-private-secret-stores`; a record
left where earlier editors kept them is never read) and keeps the rest of each
record. Each record is validated before and after, and a record of the wrong
shape refuses the whole upgrade, naming its file, before anything is written.
Check reports how many watches move in each project and writes nothing; apply
publishes the changed records through `publishStateUpgradeFiles` with a
backup under `backupRoot`, and a second run changes nothing. It returns
`{ watches }`, how many watches were still on `from` when it began (0 once all
are renamed). `from` and `to` must be two different valid source names, and
`conditions` valid condition names with no new name given twice. Public
registers no renamed source, so no public upgrade calls it.

Learn threads may create watches, of either kind, only on their own lesson
attempt's practice project (the mode's `currentAttemptId` must be the thread's
attempt and the target its `practiceSlug`); the lobby and every other target
are refused. A Learn thread's watches end with the attempt: releasing the
thread stops its scheduler, and its record moves or is removed with the
attempt's thread file. A watch only reports. A step passes only through its own
check (a `fact` check reads the same owner's reader), and assignments stay
Develop-only.

The existing session event bus asks the watch scheduler to schedule coalesced
reads outside the publisher's write lock. A 30-second code-only reconciliation
catches missing events while a watch is active. No watches, unrelated events,
unchanged state and partial tokens start no model calls. Watches and pending
observations persist, but credentials do not. Reads resume after authentication,
recheck target access, and pause visibly
on a read failure. Resume reconciles from the retained cursor. Notifications also
recheck target access before sending their bounded observation to the model,
including the current host authority for a workspace conversation. Waiting for
these changes does not occupy Colleague's model turn; the user can keep talking.

Updates wait for a decision boundary when Colleague is busy. Ordinary autonomous reports
use the same JSKIT catalogue filtered to query actions, so they cannot assign
work or stop an agent. New user steering takes priority and captures its own
focus. Reports get their own canonical system/assistant turn, preserving the
user's previous answer. Cancelling a pending watch suppresses its late report;
it does not stop the watched agent. A compact eye-and-count composer button opens watch and assignment details
in an application-owned Vuetify dialog (`ColleagueWatchesDialog.vue`; recent operation receipts in
`ColleagueOperationsDialog.vue`, both fed by `useColleagueWatchesAndOperations.js`). No watch panels consume height below
chat. Resume/Cancel remain the existing actions, and closing details returns to
the same chat/draft. The client continues fetching state while minimized with
an active watch.
Large-range conversation reads use the reader's Quick helper with the existing
tool-free `conversation_summary` execution profile. The operation reads at most
20 Main turns or 12 temporary messages, caps input at 120,000 characters and
marks omitted content. Ranges of up to 8,000 characters return directly without
inference. Larger ranges return a bounded summary with citations validated against
the supplied message identities. Invalid answers, unavailable models and execution
failures return explicitly labeled bounded excerpts instead. Helper identity,
execution and cleanup state are retained before work starts; failed cleanup must
finish before another Helper can start. Stop Colleague aborts and cleans up that
Helper too. Further non-conversation sources remain to be added through the same
registered-source boundary.
JSKIT owns capture, playback, local recognizer decisions and speech controls.
Public Vibe64's Colleague binding uses ordinary message admission; there is no
separate readiness/classification API or Helper inference. Spoken questions and
corrections retain the selected model, tools and identity/focus/retry contract.
Conversation summaries retain their existing Helper lifecycle,
including cleanup of retained historical executions.
The original retained Helper execution block now belongs to Terminals'
`retainedConversationHelper` owner. Colleague supplies its unchanged private
summary root, existing `summaryHelper` receipt publication and `summary` scope prefix.
The owner and execution each summary turn reports, which alone its close uses
(`helperExecutions.js`), are kept beside the history in the editor's private
state (`conversation-summaries/`, or a Learn thread's `<thread>-summaries/`),
never in the working folder below `colleague/`, which a session can write.
The shared block retains the original tool-free profile, account connection,
native ID publication, timeout, cancellation and cleanup-before-reuse contract.
Excerpt/citation policy and Stop serialization remain in Colleague. This move
does not create another progress/Helper runtime.
An unconfirmed Helper close keeps its receipt and raises a coded
(`vibe64_retained_helper_cleanup_failed`) error naming the parent's Helper and the
native owner's reason; a failed run keeps its own error with that cleanup failure
as its cause. Colleague's Stop is saved before that cleanup, and a kept
`summaryHelper` receipt does not refuse Start fresh: the next summary retries it.
Server shutdown stops each thread independently and concurrently. Only a thread
with a running turn or summary goes through Stop; a summary receipt alone is
left for the next summary's cleanup-before-reuse, so idle threads keep their
status and waiting assignments. A thread that cannot stop is reported by its key
in Colleague's aggregate shutdown error, and both conversation runtimes still close.
The client emits the local message-submission identity synchronously before
sending. Voice hosts use it to distinguish a fresh invitation from a delayed
canonical acknowledgement after Stop speaking; it changes no stored history.
Live reply events use the same Colleague scope identity as HTTP snapshots,
rather than the native provider conversation identity. The shared transcript's
scroll key and display cache therefore stay stable across the two transports.

Assignments retain an actual user message and its original request, criteria,
exact project/session/implementer identity, subsequent user amendments, turn
allowance, receipts, summary and evidence in the same private Colleague record.
An absent assignment list means none were created; historical conversations are
not reclassified. Each model exchange receives a compact overview of open and
currently observed assignments, omitting full requests and evidence. The detail
action supplies those when needed. The drawer lists open assignments separately
from ordinary watches and receives their changes while minimized. The server
watch scheduler still observes its targets; the browser does not poll.

Assignment sends invoke the existing Main or temporary-conversation actions,
reserve an agent-directed turn before dispatch and automatically attach an
existing one-shot watch with its pre-send cursor and message identity. Repeated
send IDs do not spend another turn or send again. Unknown admissions retain their
reservation and require an observed user-message identity before continuation.
Quota exhaustion becomes needs-user; only a new user instruction can extend it.
Default allowance is eight turns, including approval, follow-ups and review.

An assignment observation grants only its own bounded continuation commands
through the same JSKIT catalogue, including discovery-mode execution. Explicitly
linked mediation has the separate, bounded relay permission below. Ordinary
watches still expose query actions only. The assignment owner checks the retained
target and allowance before invoking product actions; those actions recheck current
actor/project access. Replies to a different user message pause follow-through.
New user steering supersedes pending model tools. Stop Colleague suspends open
assignments, while assignment cancellation does not stop coding agents or speech.
After restart, fresh authentication is required; interrupted mutations need
inspection and are never automatically resent.

After implementation answers, review runs as the session's `colleague-review`
[AI task](../conversation/ai-tasks.md), named by the assignment, with its own
conversation, configured routing and the shared worktree. It is finished when the
work is ready and cancelled otherwise. Assignment
work waits for its current participants to settle before sending another turn.
Readiness for human testing requires recorded evidence and a completed review
after the latest implementation send. The model must compare every original
criterion with that evidence, distinguish reported checks from observed results
and return material product decisions to the user. This does not prove source
correctness merely because the agents agree. Separate sessions retain separate
worktrees; assignment messaging never implicitly transfers source.

The current user's instruction can link two existing assignments for a stated
communication purpose. Links retain that actual instruction and do not grant
transitive authority. On either participant's observed reply, Colleague may relay
an observed answer to the other implementer. The relay checks current access to
both projects, identifies the originating assignment/session/conversation and
answer, retains those references in the send receipt, and spends the receiver's
allowance through the existing send/watch path. Links never authorize ordinary
cross-assignment sends, new scope, extra turns or resuming a paused/cancelled task.
Busy recipients wait for their existing native turn; there is no extra scheduler.

An assignment may record that it is waiting for another directly linked task.
The source's existing watch supplies the wake; a relay resolves the wait without
model polling. Circular waits are rejected. When a prerequisite is cancelled or
needs the user, runtime checkpoints suspend its waiting dependents, including
chains, without another model call. They retain the dependency for the user's
decision and do not resume automatically. Cancelling one assignment leaves
unrelated work and its native agents alone. Linked completed records remain retained while an open task references
them, and link/wait/send identities survive the same authenticated restart path.


Pointing at or opening a named place uses `vibe64.colleague.navigation.guide`
with a place of the learning vocabulary: public's built-in places plus those
the host registered (for example its own studio pages, opened at their route).
Arbitrary URLs are not accepted, and an owner-only place is refused to anyone
else. A project place opens in the project and session the initiating browser
already has open. The initiating browser must acknowledge the exact pending
command (its settled focus and what it highlighted) before Colleague reports
it. Project/session navigation retains its separate project-authorized
action. Opening a settings page does not authorize changing its settings.

Project navigation accepts an enumerated project/dashboard pane. One shared
list in `shared/navigationPanes.js` names them: `navigation.open` offers exactly
those, and every host's browser navigator opens each of them. A composed host
adds its own views to both sides: on the server by providing the optional
`vibe64.colleague.navigation-panes` capability (`{ pane, meaning }` each, which
also extends the tool's description), and in the browser through
`useVibe64ColleagueNavigation({ panes })`. A pane outside a host's list is
refused as unavailable. Session views, temporary conversations and AI task
conversations require an exact session ID. When a session is supplied, omitting the
conversation selects Main and hides an open AI task window; keeping a temporary chat
selected requires its ID, and naming the session's AI task opens it in its window.
A conversation that is neither is refused. The host acknowledges the
actual route and loaded conversation. This capability opens existing views without giving Colleague
repository contents, a terminal or screen access.
The same action accepts an optional planView (default, current or history) for
an exact session's Main chat, without another pane, temporary conversation or AI
task conversation.
The native Plan and history owner reads fresh authorized data and opens its own
dialog. Default follows the button's current-or-history choice. Acknowledgement
reports the actual current/history tab only while that matching dialog is open.
Missing plans, load failures or changed selections return failure; opening
neither mutates a plan nor starts a coding turn.
The shared discovery contract identifies each action and executes it with
actionId plus nested input. A rejected malformed call is not evidence that an advertised
action is absent. JSKIT still validates and executes the unchanged request;
Colleague adds no argument repair or alternative dispatch path.
For Integrations, an optional exact integration ID requires the Integrations
pane and either a development session or the staging environment. The browser
selects that slot through the existing panel owner, even when the same URL is
already open. Acknowledgement
waits for the matching panel to load and contain the slot; missing slots, failed
loads or changed selections fail. This does not start or complete provider consent.
The active panel publishes only its selection, environment and draft state to
Colleague, never configuration values or connection URLs. Focus includes
environment and draft state only for the matching loaded project and, for
development, session. A slot ID additionally requires an available selected slot;
manual changes update them independently of old URL parameters. Hidden or disposed
panels withdraw their selection. A displayed draft is not saved-state or provider
readiness evidence.
Reopening the already selected slot explicitly refreshes connection
status through the existing setup owner. Its request identity invalidates older
responses and the existing busy-command handling schedules the status read after
an active command settles. It never repeats Connect or Disconnect. Draft,
source-suspension, per-user and active-view guards still apply; failures remain
visible without automatic retries. Opening acknowledges the selection, not a
successful provider check.
An explicit integration selection also brings its detail into view after the
panel renders, including a repeated request for the same slot. It does not move
keyboard focus or animate scrolling. The request is local to that panel's
project/session/environment and is cancelled by a different selection; inactive
panels defer it. Missing slots do not scroll, and subsequent connection/status
updates do not repeatedly move the page.

Integration navigation also accepts an explicit development or staging
environment. Development requires the exact session; a host's published view
needs only the project. The existing panel selection owner and URL carry the
requested environment and optional slot through reload and Back/Forward. The
host waits for the loaded environment and requested slot, including on an already
open URL. Empty loaded configuration can acknowledge the environment alone.
Staging focus is independent of a development session; no configuration,
credentials or consent URLs enter Colleague's focus.

The existing app-page layout owner publishes its ready project and pane visibility
to the host. An explicit project view reveals that pane on compact screens;
session/conversation navigation without a pane reveals chat. A project-only open
reveals Preview. Navigation waits for the matching ready layout and releases its
watchers afterward. Captured focus reports `pane=chat` when the compact project
pane is hidden, omitting its Preview and integration detail. An unready or missing
layout reports no displayed pane. Publication ends with the layout's lifetime;
no new layout controller or persisted preference is introduced.
The selected session's conversation owner remains available when chat is hidden;
visibility still controls its ordinary UI activity. Selecting another session or
disposing the workspace withdraws that owner and rejects late navigation.
The active Preview publishes its displayed setup state separately from the
route name: new project, existing project awaiting setup, checking setup, or
output controls with or without a setup warning. The host includes that state
only when its project and session match the current Preview selection. Hidden
or disposed views withdraw it. Typed messages and recordings capture this view
along with their target, so later navigation cannot relabel an earlier request.
These are semantic UI states, not screen or repository access; output controls
alone do not prove an application is running.

Database navigation can include `databaseView` (`overview`, `erd` or `data`) with
an exact session and the Database pane. The host carries it in the URL and waits
for the actual workspace to load that view, reporting failed loads or changed
selections instead of claiming success. Captured focus reports `databaseScreen`
for loading, unavailable or workspace, with `databaseView` only for a loaded
workspace. It follows the active panel, not stale query parameters, and omits that
state for foreign project/session owners or hidden compact project content.
For Data, `databaseTable` captures the actual selected table identity. Navigation
can supply that fully qualified name with `databaseView=data` to use the native
table opener. Missing tables and busy queries fail; acknowledgement verifies
selection rather than successful query execution. Table drafts/results survive
switches within the mounted workspace, while reload restores the ordinary initial
table. Unknown identities and SQL/schema investigation go to coding agents.
These fields contain no SQL, table contents or credentials, and do not prove
connection health. Opening Data retains the UI's normal automatic table reads.

Shared Model routing is available through its existing global Accounts actions.
Colleague can read assignments and effective routes, search the choices offered
for an exact workflow/role in 20-item pages, preview proposed changes, and save
only user-requested patches with the current revision. Native owner, access,
role compatibility and concurrent-change rules apply. It receives no credentials
or connection identities. Saved routing affects future work across conversations;
Colleague's own model and the current session's mode remain separate operations.

Database status, schema refresh and exact-query cancellation are available through
their existing authorized actions. Results contain bounded identity, schema counts,
refresh time and active query IDs, never SQL, rows, credentials or full schema.
Activity comes from the query executor's project/session reservations, including
pending acquisition and Database Copilot SQL. Cancellation is a driver request;
Colleague must reread activity before claiming the query has left that owner and
must not infer rollback or undone writes. An empty list says nothing about other
sessions, external database clients or coding-agent work. SQL/schema authoring,
row editing and source investigation remain delegated engineering tasks.

The existing session rename, archive and workspace-preparation retry actions are
also available through bounded session summaries. They use the same current
actor/project boundary and service guards as the UI. Archiving is an explicit
session-close request, distinct from stopping an agent or Colleague; it removes
the working workspace and temporary chats and ends the session's open AI task as
Not done, while retaining ordinary archive history. Preparation acceptance is reported as its current status, not as a
completed setup. Private paths, metadata and full logs are omitted from these
tool results.

The six existing renewal actions provide handover inspection, draft request/edit,
confirmation, cancellation and retry. Inspection returns the complete domain-bounded
draft with its exact hash and draft revision. Mutations return concise status and
guard values without repeating the draft. Colleague must obtain approval for the
current draft and workflow before confirmation; the renewal service still enforces
operation identity, stale-review checks and source/conversation revalidation.
Private provider/basis records and actor metadata are omitted from the tool
projection; the draft's canonical Saved source section remains intact for review.
The tool exchange permits up to 256 KiB so a valid 20,000-code-point
handover fits even with JSON-escaped Unicode; each action retains its own narrower
field bounds. Ordinary conversation results and watch summaries keep their existing
limits. The expanded catalogue uses JSKIT's native discovery instead of sending
every tool definition on each model request.


## Fresh/history client presentation

The original Colleague element keeps the shared transcript's uncertainty status and
Retry delivery check action, and adds an explicit Start fresh button beside them:
on the user message an uncertain delivery belongs to (the transcript's
`user-message-actions` slot, since the shared transcript shows that delivery on
its message), or on a delivery-only system message. Start fresh opens its
confirmation (`ColleagueFreshDialog.vue`, operated by
`useColleagueFreshStart.js`). The confirmation
explains that the old voice conversation ends, nothing is resent, history remains
readable and watches/assignments continue. Active admission, Stop, voice setup,
capture or sending must resolve first. Only the matching pending uncertain speech
may retire after an exact successful archive receipt. Newer known-unsent speech
remains discardable by its own ID despite another uncertain delivery; pausing the
microphone before its X lets the original capture owner become idle without
silently archiving those words.

The client retains one pending fresh operation and its exact body for lost-response
retry, suppressing background product retargeting until resolved. Actor, original
runtime and matching voice binding fences prevent a late response from ending a
different conversation or copying another person's draft. On confirmed success
it follows the current product pointer, preserves the latest typed draft through
the original setDraft owner, and leaves personal voice preferences unchanged. It
does not restart speech or submit the draft. Once the archive is committed and
the current pointer is applied, it reuses openVoice to restore the original
controls with a new paused matching session only when the root controller is
empty, not busy and has no pending target. A competing target remains untouched.
Voice-presentation failure reports separately and retains the committed text
chat/draft without restoring the archive operation. A late openVoice result
cannot hide a different actor or conversation view.

Previous conversations (`useColleagueHistory.js`) reuses the original responsive conversation dialog and
transcript renderer with the existing page normalizer/merge owner. Archived reads
create no runtime subscription, composer, model selection, voice connection or
delivery action. The archived-page caller forwards the shared transcript completion
callback and completes it before rendering the accepted page; rejected, busy and
obsolete requests release it without changing the page. Original cursors survive filtered-only pages. Client-reported
unconfirmed words remain separate plain-text annotations; they are never delivery
inputs. Actor changes and dialog closure fence late history responses. Its list
provides Start fresh independently of uncertain-delivery bubbles, including after
terminal provider failure. The entry uses the original busy/block reasons and
showFreshConfirmation, closes history through closeHistory and performs no mutation
until explicit confirmation calls the unchanged startFresh owner. History/voice,
draft, assignments and durable recovery semantics remain with those owners.

An external current-pointer change is held before the original retained voice
runtime and bubbles become hidden while hasUnsentSpeech remains true. A notice
requires original resolution or explicit voice close, then explicit Refresh
conversation; background reads cannot silently retarget after that notice.
Same-actor pointer changes preserve the current draft through the original
setDraft owner. Actor/access availability semantics remain with the original
runtime and controller; the UI does not forge an available binding.

Colleague supplies the existing shared runtime draftStorage host seam with
window.sessionStorage and an actor+conversation-scoped v1 key. The original
runtime alone owns its opaque byte shape, unknown-status restoration and writes.
This retains exact uncertain payloads when the final old runtime reader disposes,
without copying those messages into the new delivery owner or reopening archived
runtimes. The retention is local to the browser tab when storage is available;
there is no new server journal or cross-tab archive protocol.

### Lesson authoring through existing operations

The release's `lesson-authoring` guide connects existing assignment creation,
receipt/watch follow-through and same-session review with native requested
Save/PR publication. Colleague remains a coordinator without source or shell
access; the coding owner authors and runs the original Training CLI. Git source
publication is supported through existing permission/review/recovery owners,
while installation/enablement remains an explicit local operator operation.
Read-only how-to or quoted guide examples supply no mutation authority.

The product instructions route lesson template/source inspection and Training
validation/bundling directly to the existing coding assignment. Colleague loads
the create/send contracts for the supplied exact target instead of searching for
source access or preflighting later review/publication before delegation. This is
coordination guidance, not another action, a larger tool budget or new authority;
the original assignment receipts and later review/Save owners remain required.

Usage discovery reads each release-matched topic whole, through the guide read's
48,000-character bound above. The teaching guide is split into task topics because
each is its own task, not to fit that bound, and the reader is unchanged. No new
runtime action, state format, conversation loop or browser authoring control is
introduced.


