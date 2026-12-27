# Direct agent conversation

People work with the coding agent through one ordinary project conversation,
including follow-up guidance while a turn is active.
Codex's application result adapter preserves the native run state separately
from its idle/active presentation. A steer rejected before delivery after a
successful completion can become a normal Send with the same message identity;
cancelled, interrupted, failed, timed-out and unknown endings cannot. This uses
the existing routing rejection and shared browser recovery, without interpreting
assistant text or changing saved history.
Routing retains a native send rejection's existing code, so definite input
validation failure remains failed in the shared composer instead of becoming
unknown delivery. Receipt inspection admits the standalone null actor through
the same fresh purpose/access resolver; signed-in identity, selected connection,
active-work and native acceptance checks still fence the original receipt.
Cancel removes only the rejected local attempt and preserves accepted history.
Managed Claude cold initialization has a 90-second bound for managed startup
probes; normal controls retain their separate deadline and failed startup still
requires verified process cleanup.

The application shell hook wraps only Bash command text for session-owned
execution. It preserves the native tool's remaining input, including background
execution, timeout and description, rather than resetting those options when
binding the command to the session. Native engine limits still apply.

Main and temporary Claude conversations follow the workspace's current
authenticated account. Account replacement retains native history, stops the
previous owned process before adopting the new identity, and refuses replacement
when shutdown cannot be verified. Scoped helper ownership checks remain bound to
their requests.
Composer routing updates for the current pending message preserve local queue
admission; unresolved delivery or observation still prevents unsafe submissions.
Allowance reset/check times use the browser locale and time zone with named
months for both Claude and Codex.

Standalone Main and temporary browser conversations use the existing selected
project request context and local-request admission, with a local actor and no
signed-in account. The internal Sessions context grant rechecks that boundary for
reads and subscriptions. Signed-in and Learning conversations retain their current
action-contributor authority; a missing signed-in grant cannot become local access.
Goal Set/Resume resolves that same fresh context grant and retains its actor
identity for subsequent native Pause/Block tools. Standalone's local actor does
not require a signed-in runtime user. The structured controls validate their exact
selected project through the Vibe64 action policy in both modes.

All three native engines use JSKIT's common delivery timing observer, separating
preparation, provider readiness, dispatch, native acknowledgement, saved receipt,
accepted delivery and first response. The application additionally records write
lock wait and complete Send duration. Assistant routing reports one
`vibe64.agent_message.routing_timing` event per Send with its lock, duplicate,
native-state, goal, resolution, save, validation, selection and dispatch phases.
Claude message preparation marks `git-actor` and `genesis-rendered` on JSKIT's
delivery timing observer when JSKIT supplies one; the Main conversation runtime
declares those names as its host delivery stages; otherwise it reports its own
`vibe64.agent_message.preparation_timing` event with those phases. Records contain identities and timings,
not prompts, output or credentials. Slow accepted sends and first responses are
visible at the normal warning log level; faster milestones use information level.
Observer results are not awaited and errors cannot fail native delivery.

A person's Main chat send answers before its delivery ends when that delivery
waits: `sessions.sendMainChatMessage` runs each message id's delivery once in
`heldMessages.js` (`createHeldMessages`, built on core's held work,
`@local/vibe64-core/server/heldWork`), and a send whose delivery has not
settled within two seconds answers `{ ok: true, delivered: false, status:
"queued", waitingFor }`, naming the stage it waits on (`project-open`,
`workspace-preparation`, `conversation-full` or `assistant`). A second send of the same id while it
runs joins that delivery; once it ends, a later send delivers again (Retry
after a refusal). The Main conversation's `inspectDelivery` answers a held
message from that delivery (`pending` with `waitingFor`, then `accepted` or
`not-sent` with the refusal) for 15 minutes after it ends, falling back to
routing's own inspection when the delivery ended without proving either. The
page (`useVibe64ConversationRuntime`, `src/lib/vibe64HeldMessage.js`) keeps the
message pending with the stage in words and follows it through that check until
it settles; a send whose answer was lost (a dropped connection or an edge's
5xx) is followed the same way, so an edge's status code never shows as the
message's error. A reload restores every message still on its way as
unconfirmed (JSKIT's restore); `recoverRestoredMessages` makes each pending
again before it renders and follows it through that check, so a message the
server still holds never shows as unconfirmed: it ends accepted, not sent with
the refusal, removed when cancelled, or unconfirmed in words when the server
knows nothing of it. Shutdown ends a held wait for preparation (the delivery is
refused unsent, `vibe64_agent_message_server_restarting`). A message held past
its answer is also in session metadata `held_agent_messages`
(`heldMessageRecords.js`, `schemaVersion` 1, at most 50 entries for a day),
written before the held answer goes out: marked waiting, dropped when its
delivery ends, and kept with its refusal when it ended unsent. A restarted
editor's delivery check, finding neither the held delivery nor routing's own
record of it, answers from that record: not sent, with its refusal or, for one
still marked waiting (a crash), the restart's, so Retry sends it. Each send logs
`vibe64.agent_message.send_timing` from its arrival with its stage times, at
warn when held or slower than a second, and `vibe64.agent_message.held` when it
answers held. On 24 Nov 2026 a send waited inside its request for a
workspace preparation after a restart and the hosted edge ended it after a
minute ("Request failed with status 504."), although it was delivered once.

A session's AI conversation (its native history) has fixed limits, the same for
everyone (`conversationZap.js`'s `CONVERSATION_SIZE_WARNING_BYTES`, 1 GB, and
`CONVERSATION_SIZE_BLOCK_BYTES`, 2 GB). Each delivery, once the workspace is
prepared, passes `conversationSize.js`'s gate: it finds the native conversation
the message would continue (none once Zap context's replacement is `ready`) and
asks the host's measure, the optional `vibe64.sessions.conversation-size`
capability, which answers from its own cached measurement (a standalone editor
has none, `measureNothing`, and reads nothing). Past 1 GB the chat gets one
warning per conversation (`conversation-size-warning-<engine>-<id>`); at 2 GB
it gets the block notice once (`conversation-size-block-…`) and the delivery
waits at stage `conversation-full`, whose words the page shows on the pending
message, checking every two seconds until the conversation it would continue
changes (Zap context) or measures below 2 GB, and is then sent. Shutdown
refuses a waiting message unsent, as for preparation.

A pass never waits at that limit (`passConversationZap.js`, F50): while
Genesis's status shows a pass run open, routing zaps the conversation itself at
a Main chat turn's end, never during a turn, once it measures
`CONVERSATION_SIZE_ZAP_BYTES` (75% of the limit, F96: from 90%, one step of a
Data pass with reviewers grew past the 2 GB stop before its turn ended; the
chat's warning and the zap's notice name it). A pass request's next step is
then not sent (its request finishes), its Review and Deslop and final check too
(`passRunSteps.js` heldForZap, the request naming the step in `zapNext`, which
the brief names next), and a turn the size watch stopped at 2 GB ends the same
way. Under the turn-end lock it claims the zap in the session's
trusted record `pass_conversation_zap`, once per conversation (a claim whose
editor ended is taken over with its operation id); after the lock it runs Zap
context's own `zapAgentConversation` as the person whose request it follows,
then, under the lock again, sends one brief as a request of Vibe64's own
(`ownRequest`, as `masterPassNextPass.js` does) carrying the open run on with
the pass's status text and the last turn's words, its delivery rendering the
pass's Genesis task. A newer request, one under way, or a held message still
waiting (`heldMessageWaiting`) carries the pass on instead; a failed zap leaves
the chat's Zap context message with its reason. A claim an editor left before
its brief is finished at startup: recovery visits the session (`passZapClaimed`,
serviceTurnRecovery.js) and the chat's reconcile takes it over with its
operation id (`resumeAfterRestart`). The sessions feature hands the
host's measure to routing with `terminals.setConversationLimit`.

Routing's admission section is the boundary of a definite rejection. A new
message refused there, including a busy agent-write lock, an explicit Deslop
during an open goal or an unavailable route, carries `delivery: "not-sent"`, and
Main and temporary Send convert it into the conversation protocol's 4xx
rejection with `details.delivery`. The browser then marks it failed (Edit and
Cancel) instead of uncertain, so it cannot hold the goal controls disabled.
Retries of an existing routed request and failures after a dispatch attempt keep
their own delivery state. The agent-write busy error is a retryable 409 at its
owner, so no caller surfaces it as a server error. Temporary routing waits for
the agent-write lock as long as Main routing, because a sibling chat holds it
through its assistant's startup. Retiring a left-behind conversation's native history
(`retireAgentConversationHistory`) does not hold that lock while it exports,
backs up and deletes the history; it takes it only for its re-check before the
deletion and for recording the retirement, so a message is not refused behind
it.

Stop never waits for a Save or Update: they hold the session's repository lock,
and the agent-write lock only for their start check (Save work's Program). A
write that holds the agent-write lock while the AI works does so through
`writesWhileAssistantWorks` (`writesWhileAssistantWorks.js`); no repository write
does any longer.
Routing's `stop` queues one ordinary cancel for the lock; while such a write holds
it, or as soon as one takes it before that cancel has, Stop instead stops the
request's routing task and
records the request as stopped without the lock (`stopWithoutLock`), as Cancel
does: its workflow messages join `routingState.stopping`, so every routing save
keeps the request stopped until the next locked admission or settle lets go of
them, and the native turn is interrupted at once. Each Stop is applied once, one
way or the other. The write lets the lock go only once that lock-free work is
done (or after thirty seconds), so what waits for the lock reads the stopped
request. Only releasing a routing helper no task is closing waits for the lock.
A steer to the running turn likewise goes straight to it (`steerWithoutLock`),
with the locked path's checks: none while routing closes, a message being
cancelled is not sent, and its turn is stopped if a Cancel arrives during the
send. Its entry in a workflow's steering list joins the request's latest record
in one session mutation, unless the request was stopped or replaced. A message
for no running turn, a cancelled or repeated one, and new requests still wait.
A request's turn is the turn the receipt of the latest message routing
delivered under it names (`receiptTurnId`): its own message, a follow-up or
resume, or a steer, and every check of whether a turn is the request's (its
end, its outcome and check, its interruption) compares with
that one id. Either way the steer joins through `joinSteering`: one its engine
started as a turn of its own (`deliveryMode: "new_turn"`) because the request's
turn it was sent into ended as it went (the engine stopped that turn to change
the signed-in account, say) is the request's turn from then on. The request takes
the new turn's id and goes on working, without the follow-up, error or timed
resume the replaced turn's end prepared, so its agent can report the step's
outcome and the step is decided when that turn ends. The replaced turn's end
then matches no request. A request the person stopped, one that finished, and
one whose next step is being sent or was sent stay as they are.
A steer joins a workflow's request, and the person's own steer (never another
session's message) also joins any request that works the plan (`joinsRequest`,
`worksPlan`), Senior's change to a building plan included. The person's steer
that its engine started as a turn of its own names that turn in its steering
entry; where the request's turn had already decided its step as it ended (it
reported, or queued a plan that started at once: `decidedStep`), the steer never reached that
turn, so the step stands and the turn's end decides it. That step's delivery,
refused because the person's turn runs (`CONVERSATION_BUSY`), stops nothing:
the step stays prepared, unsent (`delivery` pending, `stepWaitsForIdle`, at
every step a turn's end sends: the next stage, the Review and Deslop, a queued
plan's first turn, and the AI turn that runs the final check), and goes when the
engine is idle again, at the end of the turn
that ran, prepared afresh from the conversation then (the pending-step rule at
the top of `endTurn`); where that end never reaches the editor run that holds
the step, the chat's next `reconcile` that finds the engine idle sends it, once
(`sendPendingStepWhenIdle`). The plan's own turn, which its engine started again by
itself after it ended (Claude Code answering a background task's notice), holds
the step the same way (19 Dec 2026: such a resumed second left a plan's Review
and Deslop refused and the plan waiting). The request never takes another turn
as its own (12 Dec 2026: Senior's change to a building plan had reported, the
person's message 9 s later started a turn of its own, and Junior's
implementation, refused beside it, stopped the plan). A refusal beside any
other turn (a goal's, another session's message's) leaves the plan waiting for
the person, saying why.
A steer the request's turn received joins it and leaves the outcome that turn
reported as it is: the AI's report stands until it reports again (22 Dec 2026,
one truth). A workflow turn that ends without a report it can act on (none, a
report naming another turn, a plan that changed after it) moves nothing; a
plan's turn an interruption ended (a failed or timed-out turn, or one its
engine interrupted with a reason: `turnEnding`) and Vibe64 did not resume
leaves the plan waiting for the person instead (`stopTurn`, below) (assistantRequestState.js: a turn's end is no act);
its request stays open, and reads "The AI stopped without saying where it got"
(`requestView` "unreported") with one Continue, while its engine is idle; a
request that asked only for a reply (`requestReports` false: one that works no
plan, at any level and in Auto alike) ends with it
(`reply`), naming a turn that did not complete as its error ("Send a message to
go on."). The steer's reply line asks the AI not to say its answer again at
the turn's end, which showed it twice (`steerReplyLine`).

Claude reads a steer only when its running tool call returns, and the steer's
label says the person sent it. JSKIT's native Claude turn owes
such a message a reply: when its replay arrives while an earlier input of the
loop has begun and has no result yet, the first text Claude writes after it,
streamed or in one frame, is an assistant message with that input's identity,
even when a tool call follows it. The transcript saves it as the reply of the
steer's turn, so the progress after it goes to turns of its own. Narration
after the reply, and text in a loop the message starts itself after the running
loop's result, stay commentary. Claude's saved history reads the same way
(`readClaudeHistory`, which delivery recovery reads after an editor restart),
so the reply does not fold back into progress. Codex records a steer as a user
item of its running turn; JSKIT's Codex live items write the next agent message
after it as that turn's reply in the same way, whether Codex calls it
commentary or, as the DeepSeek, GLM and custom-endpoint providers do, gives it
no phase. A phase-less agent message is progress once another item follows it
and the turn's answer when it ends the turn, so a long or multi-line one, a
reply, and any after one of those wait for that next item; none is dropped.
OpenCode keeps the model's own classification of a mid-turn answer: commentary.

A message the person steers into a running turn (theirs, or an orchestrator's
for them) asks for an answer they can see, the same for every engine: routing's
`dispatchRequest` sends it with one added line (`withSteerReplyRequest` in
`steerReplies.js`) naming its message id and `vibe64-helper reply --to <id>
"<answer>"`, then telling the AI to carry on, and marks its turn
`replyRequested`; the chat's bubble keeps the typed words (`displayMessage`).
Vibe64's own steers (a note, another session's message) and slash commands get
no line. The reply command (`agentReplyCommand.js`, the session command route
`/agent-session-command/reply`) records the text in the steered message's own
turn (`steerReply`: text, time and the AI's turn) in Main chat or a temporary
chat, at most 4000 characters, one reply per message; it refuses an empty or
unknown input, a message not steered, one already answered, and, without `--to`,
a chat whose newest steered message of the current request has its reply. It
publishes the turn as an upsert (`steer-reply-recorded`). Any row saved outside the
engine's own output (that reply, a message to another project, a zap, a repeated
commands summary, a routing or goal notice) reaches no conversation subscription,
since a session change never carries the transcript. So the session change names the
turn it wrote (`conversationTurnChanged`, never its text, `sessionRealtimeEvents.js`).
An open Main chat (`useVibe64ConversationLog.js`'s `conversationLogRowWritten`, for any
reason but the engines' own output) and an open temporary chat
(`useVibe64TemporaryAiRestore.js`, for its own `conversationId`) read their saved turns
again on it, and the row appears without a reload (11 Dec 2026: before, it showed only
after one). Every chat shows the reply as the AI's ordinary
message linked to the steered one (`turnsWithSteerReplies` in
`src/lib/vibe64SteerReplies.js`, `Vibe64SteerReplyNote.vue`); every other
in-turn update stays progress, folded as before. A steered message shows
**Waiting for a reply** until its reply, or a final message after it, answers it.
What a finished turn leaves to routing (`afterTurn`, a reported outcome) queues
for the lock again while such a write holds it, instead of giving up after the
usual minute; everything else, `reconcile` included, still gives up after it.

Before dispatching an idle turn, Codex, Claude and OpenCode share the same
application-owned skill and integration preparation. The format gate uses
Genesis's narrow `inspectProjectFormat` operation through `inspectGenesisProjectFormat`,
retaining explicit-root and Git trust handling without inventorying source or
loading project guidance just to classify the format. The separate skill and
integration checks still run and refresh managed files when necessary.

Codex's `codexProjectTerminalEnv` requests the existing `reusePrepared` environment
path: resource readiness and generated Env files are read afresh, and missing or
changed preparation falls back to the normal source-locked preparation owner.
No environment values are cached across requests; only the Stack's environment
inspection is reused, per project, until a Stack file changes. Its startup gate and Main
context read current session metadata without the unused Git conflict projection;
workspace existence, removal/closing, account and native-delivery checks remain.
Claude and OpenCode already use environment inspection rather than resource
provisioning for their command environments.

The shared assistant transcript displays each available message timestamp with
its calendar date and time in the browser's locale and local timezone.

The existing authorized configuration resolver calls the pure
`packages/vibe64-terminals/src/server/conversationConfiguration.js` mapping after
its unchanged access check. The offline Colleague upgrade reuses that mapping:
native Codex/OpenAI and Claude/Anthropic have no external integration ID. The
pure function grants no account, model or execution authority.

Per-request role instructions distinguish provisional readiness from verified
completion. Once implemented resources are prepared and Preview responds, the
implementer invites the person to try the feature while verification continues.
The implementing agent owns those checks itself at every level, Auto's Junior
included (the owner, 22 Dec 2026: a level is only a choice of model; Auto's
Junior no longer left browser journeys to the plan's Review and Deslop).
Interrupted or unavailable checks remain explicitly unverified.

The original session assistant-selection event refreshes the retained browser
observer through JSKIT’s existing same-ID subscribe operation. Canonical reads
and live updates then use the current authorized native owner even when its
engine namespace changes; loaded history, drafts and delivery receipts remain.
The session/learning scope fence applies before that refresh, including changes
from another view. This observation operation neither admits nor repeats work.

The existing empty-conversation welcome uses the captured Learning attempt to
invite lesson teaching instead of new-project onboarding. It remains display
text and creates no teacher input, question delivery or progress.

Learning Main teaching has a separate internal Sessions WRITE-authority grant.
The original observation grant remains read-only. The same authenticated action
contributor resolves current saved learner/attempt/session authority on every
invocation, refusing ended attempts, foreign bindings and caller authority
snapshots. This grant is not a model tool, HTTP route, native turn admission or
teacher implementation; actual application tools still require the original
native owner and explicit trusted learning composition.

For an explicitly configured Learning Runtime (a practice scope, the only kind:
`validateLearningSessionScope` in `sessionRecordRules.js` refuses any other with
`vibe64_learning_scope_invalid`), one typed Training
teaching facility now supplies the original Codex, OpenCode and supported Claude Main bindings with the same
service-tool catalogue at early readiness and Send. The original Manager forwards
only that Send's server-owned browser authority through its private context
allowlist. Working input/options and control grants cannot provide this authority.
The mapper rechecks the original WRITE grant and actual accepted thread/turn/message
after awaits, while independent Stop remains with the original native owner.
Teaching binding initializes through the same memoized applicationTools property
only when Core retains a new descriptor or performs a genuine replacement.
Ordinary cached reads, subscriptions and sends still prepare and authorize their
original host context, but discarded descriptors cannot retire the live browser
connection or collected observations. Genuine replacement retains the original
wrapper identity and generation retirement fence; there is no second runtime cache.
Routing retains trusted captured question data only for this configured Learning
branch, including its original uncertain-receipt repair; duplicate UUIDs preserve
their first accepted words and association. The original completed native
checkpoint projects exact question delivery.
OpenCode's original final projection now has a closed receipt-capture option.
The default projection return remains its original failure fields; streaming and
reasoning-only projection cannot claim a final receipt. The same retained native
turn exposes a read-only exact key/thread/outer-turn result only after its original
writer and publication succeed and its current-input/admission fences settle.
Empty-answer recovery retains its actual recovery-input/native-item correlation
and original outer turn. Private same-turn companions retain its original target
and shared-process identities captured before observation begins. The getter also
requires that exact current target, unaborted controller, native thread and shared
process; release, same-key reacquisition or process replacement cannot reattach
old evidence. Failure, Stop or observation loss leave no usable result; a getter
does not read history, resume or dispatch model work.
Main adapts its immutable original OpenCode context key to that same owner, while
Codex retains its original session-keyed getter. The callback is omitted when an
older OpenCode owner lacks the facility, preserving the existing early refusal.
Teaching still verifies the exact written assistant output and latest accepted
request; these owner/component additions do not establish a narrated-cue trial,
installed package adoption or Claude teacher composition.

The existing native-context root reader validates the Learning scope against
its durable session. Practicals retain their original source-availability,
environment and worktree branches; the `noExercise === true` branches left in
`runtime.js`, `sessionRuntimeChecks.js`, `sessionCreation.js`,
`mainConversationContext.js` and `claudeConversationEnvironment.js`, and every
branch taken on a root from `mainConversationContext.js`'s
`learningSessionExecutionRoot` (`sessionTurnCheckpoint.js`'s
`learning_session_no_git_checkpoint` among them; the Codex binding paragraphs
below list the rest), served the retired source-less scope and are
unreachable, since no such scope passes `validateLearningSessionScope`. The same completion callback precedes checkpoint
projection for a configured Learning scope. Practicals then retain the original Git
checkpoint task, failure and publication path; ordinary Working callbacks do not
enter Training. This physical-scope correction does not enable practice teaching
tools or prove native/package/browser acceptance.
The existing automatic Workspace setup owner reads the actual Runtime/session.
Native after-turn routing still drains normally; ordinary and practice setup
retain the existing source preparation and result path.
OpenCode reuses its original shared server, native input/tool-use match, originating
receipt and completion monitor. Its existing native message projection supplies
the native-derived output identity required by the same final delivery proof;
tool effects cannot write native output or completion.
Claude's original supplied-store event path returns its actual canonical writer
receipt only after the original publication succeeds. Its same native turn keeps
one private receipt correlated with the accepted native command, current process,
execution and account. Final evidence becomes readable only at successful native
settlement after the original command/background fences, before the original
retained before-state checkpoint; checkpoint ordering and storage are unchanged.
The exact context/thread/turn getter does not read saved history or start native
work. Default sinks, unacknowledged input, failed publication/checkpoint, Stop,
changed accounts/processes and closed/restored entries cannot supply final proof.
Claude's same supplied-store run attaches its existing command/tool schemas only
for configured application tools, without selecting standalone execution release
or swapping the original storage. Its native ACK first awaits the original
canonical writer/publication and active-state update, then the common accepted
request callback before native tool effects. Steering keeps each native tool's
originating message and adopts its own ACK. A new ACK retires old effect custody
while its canonical admission is pending. Main's opt-in current native read
requires the exact live process, account, command and native tuple after its
awaited state read; retained/restored state alone cannot authorize tools.
The same control-pipe executor checks native tool-use ID/name/arguments; the original run joins attached tool work and
clears only its own command. Stale/protocol refusals precede execution; a current
owned executor error reaches the original failure/verified Stop/drain owner.
An already invoked old failure cannot stop its accepted steering successor.
The common ordered tool-work catch attributes a rejected effect only to its
still-current request; the old action retains its own error receipt and is not
replayed, while current effect failure still fails its own run.
Public Claude captures the existing same-owner CONTROL projection at native
process creation and re-enters it for event, failure and application-control
callbacks. Its application event sink also re-enters the exact captured context
for checkpoint and terminal publication. A captured projection never keeps the
request it was taken in (`captureProjectRequestContext`), the send that started
the process or a page's later read of the session: an engine's events, tool
calls and control requests, like every other callback that re-enters a captured
context (Codex's and OpenCode's events, a helper command's binding, a running
process's callbacks), run under no request, and an application action they
dispatch carries its authority's own. This replaces the finite practice
admission’s inherited async context; it does not extend that expired grant or
retain CREATE/WRITE authority. Fresh teaching effects continue through the
original saved-attempt action contributor and preparation barrier. Ordinary
project identity, native history/account ownership and checkpoint order remain
with the existing owners. After verified native cleanup, an interrupted
checkpoint refusal is retained while the shared owner saves and publishes an
inactive interruption; completed-answer checkpoints still gate settlement.

The original Main and temporary browser openers also capture their server-owned
Project CONTROL identity. Their common runtime uses that identity only while
executing the original fresh conversation-context authorization action, so a
request-lived publishing scope cannot expire a retained subscriber. The original
request, current account/lesson/Project admission and exact actor comparison still
run for every event; actual access revocation still removes the subscriber.
No browser opener accepts an incoming replacement for this captured
identity.

Main, temporary and Colleague conversations share one browser transport, so its
data and selection schemas are the union of each product's own definitions: a
shared field's enums and nested fields combine (for example `assistantRouting`
accepts Main's Auto and automatic save and a temporary chat's Fix it with AI),
length bounds loosen, and a field is required only where every product requires
it. Two products declaring one field incompatibly fail setup instead of one
silently replacing the other. Each product's original action still validates
its complete input strictly.

The configured normal CLI adds only the existing SDK
MCP declaration, preserving original source tools and permission defaults.

The lazy Main binding requires both this actual owner's application-tools
capability and exact final reader before admitting Claude teaching. It uses the
original retained native turn for active tool admission, and the native turn's
settled tuple at the original pre-idle checkpoint. The existing Training mapper,
question proof, Helper and progress writers remain unchanged. Only configured
Learning data carries its original captured question/client association. Practice
Claude retains Genesis guidance and its shim, project Env/source and Git, adding
fresh pinned instructions through the same native instruction boundary. Ordinary
Working and scoped/Helper defaults remain unchanged.

The original-file component proof covers supplied-owner ACK/tool custody,
steering, tool-work drain and unchanged default argv. Its new native MCP fixture
uses the original search, exact-contract and execution protocol.
This is component composition, not logged-in CLI acceptance. Actual narrated-cue,
Helper grading, physical-practice and live account/native/browser acceptance
remain required; no supported older owner is silently enabled.

JSKIT's conversation runtime owns native instruction installation and refresh
for Codex, Claude and OpenCode, shared by main chat and Colleague. Vibe64
supplies Genesis-composed project guidance or an application's current
instructions, plus authorized configuration and owned execution resources. Each
idle Claude admission, and each idle Codex instruction read, compares that
guidance with the installed one, so Vibe64 renders it again only when the
session's source changed since its last render (`settledSessionGuidance`): an
answer is kept with the project's HEAD and every changed or untracked file's
modification time and size, read before and after the render, and the same
folder, guidance input and source take it; a render Genesis failed is never
kept. A Claude turn's end, and a Codex Main or temporary turn's checkpoint,
renders the guidance its changes need while the person reads the answer (only
guidance an admission already asked for), so the next idle message takes it, and
a change made between turns is rendered at that message. A render reads every
Program module, whether each source it cites exists and the installed skills and
Stack pieces (some 2,600 file reads for this repository); on a busy server each
read waits its turn on the event loop, so a render of a fifth of a second alone
took over three seconds where other work held the loop 5 ms a turn. Genesis's
generated hooks yield only for a bound managed conversation; independent CLI
conversations in the same project retain standalone Genesis delivery.
Codex's deferred idle instruction composition stays outside the original native
control deadline, retaining only the allowance not already spent on native work.
JSKIT's existing adapter owns this timing and its post-read context fences;
Vibe64 still owns Genesis composition. Healthy active snapshots, genuine control
recovery and the rule against retrying an unknown caller effect remain unchanged.
Vibe64's OpenCode host preparation includes its existing Genesis command shim
when stored history starts the shared service before Main or Colleague. Later
conversations reuse that same service and native identities; their registered
project environments do not replace the service process PATH. Genesis executable
resolution remains an application host prerequisite, not a JSKIT dependency or
a separate server per conversation.
Codex's native thread status and operation-history checks also live in JSKIT.
The same run owner selects the retained provider for Stop and keeps failed
observation attached to its existing owner. It also owns the original in-flight
thread-reconciliation map, loaded-thread restoration and ordinary-readiness
fallback. Fallback remains inside that same pending operation through Vibe64's
authorized context, health/error handling and result projection. Vibe64 supplies
authorized project inventory and cleanup admission. The same native owner keeps
reconciliation generations and drains its pending work before completing shutdown.
Output recovery's retained-provider choice and visible-terminal native acquisition
also use that owner. Vibe64 keeps authorized environment and PTY preparation;
JSKIT retains the distinct lazy options, hook-trust and runtime-acquisition order.
Main and scoped operations reach that owner through the common runtime. Helper
account/profile policy and authorized storage roots stay in Vibe64. Historical
saved Helper receipts retain their existing interrupt/delete cleanup through
that same native owner. JSKIT owns
the original durable Helper record format, revision checks, file locking and
atomic writes. Public supplies its existing strict profile codec and error
contract. The same run owner now holds Helper identity, pending mutation/start
maps and retirement, including provider-retirement cleanup reconciliation.
The same owner restores retained records, revalidates identity around connection
and inventories isolated Helper threads under the original operation gate.
Vibe64 retains lazy authorized session/provider preparation and awaits its
cleanup notices inside that operation. Each session's notice is written on its
own: an archived or missing session gets none, and a refused notice is reported
as a restoration failure without hiding the other sessions' notices. Detached start/ACTIVE/READY transitions
and failure retirement also use that owner through its focused execution module.
Stable-account capture and completion checks also run there, independently of
the retained Helper ledger. Vibe64's result projection keeps profile/output
policy and parsing; the shared owner validates the exact active turn before
mutating completion. Its original conversation commands, delivery, output and
reasoning modules share the same state references and native owner.
JSKIT also serializes ordinary native request settings and interactive CLI
arguments, validates native UUIDs and projects detached native thread IDs.
Vibe64 chooses permission values and its managed/Git launch wrapper. Its
read-only assistant-scope choice uses the shared native settings formatter at
the original lazy preparation point; the application still supplies its
selected model, tool-free configuration and stable instructions.
Its exact-turn renewal wait preserves subscribe-before-reread and saved-answer
recovery. The original handover uses that same run owner for exact predecessor
resume, native snapshot validation, subscription and managed-thread registration
before dispatch. It persists native ownership, installs the detached
watcher before Send and drains the original queue before finalizing the exact
turn. The hidden successor seed uses its separate operation in that owner for
fresh creation/adoption and snapshot validation, retaining its original read-only
dispatch, exact-ID acceptance and reconciliation without Main subscription or
finalization. Vibe64 supplies authorized context, lazy settings and the original
receipt/storage codecs. It keeps handover parsing, hashes, exact ACK validation
and internal renewal metadata writes. The authorized manager invokes the common
runtime's separate handover and hidden-seed operations. Drivers use the same
native owners and original application preparation phases; the service retains
source-write leases and the hidden successor's private reader and ACK transaction.
Hidden seeding creates no ordinary Main handle or publication.
Predecessor/successor process-exit-proof release also uses the manager and configured
common runtime. Codex keeps its original authorization before native lifecycle
acquisition and deferred metadata inside that queue. Claude stops only the work
its owner still retains for that session and forgets those entries; it reads no
saved conversation and needs neither the session's workspace nor its Claude
selection, so an archived predecessor whose source is gone still releases. OpenCode keeps predecessor close before late proof consumption and
successor proof-only cleanup, including original resolved-failure versus rejection
behavior. Manager result projection and successful binding/token retirement remain
application-owned; these trusted cleanup operations create no Main handle or browser
route.
`sessionRenewalHandover` owns request validation, exact predecessor/successor
cleanup authorization and the shared handover/hash/ACK protocol. The focused
`sessionRenewalReceipts` owner applies the Codex and Claude receipt names,
error identity, handover result and hidden ACK transaction through the existing
session store; `openCodeSessionRenewal` does the same for OpenCode and prepares
its renewal turns. The Codex preparation factory captures the existing runtime and
environment facilities; settings, prompts, receipt reads and proof-result projection
keep their original lazy phases. The provider supplies authorized context and keeps
its existing result-error envelope. Claude/OpenCode retain their original application receipt timing;
these historical differences are preserved, not declared permanent requirements.
JSKIT also selects the operation's exact snapshot turn and classifies missing
predecessor history or unrelated successor history; Vibe64 maps those facts to
its unchanged renewal errors and retry policy. Abandoned starting-claim
classification and failed-run persistence use the same shared run owner. Vibe64
supplies only its background-task completion predicate at the original decision
point; the existing prompt-delivery map and 15-second grace remain native-owned.
Native token-usage payload interpretation also lives in JSKIT's event owner;
Vibe64 keeps current-thread/replay validation, saved usage metadata and renewal
advisory deduplication. Shared retained-Helper checks prevent an ordinary request
from reusing a Helper-owned thread and preserve restoration failure details.
Exact predecessor resume and successor creation/adoption also live in
that owner, including native thread/source proof and the narrowly allowed
pre-message status fallback. Vibe64 keeps the renewal deadline, error presentation,
settings and metadata. Its original atomic baseline precedes native creation;
the successor claim and identity are saved before the first snapshot read, so a
retry uses the same claimed thread after a failed read or partial metadata write.
Live goal activity takes precedence over an older interrupted history entry;
native control probes do not become the user's latest turn. Vibe64 retains
session admission, renewal handover records, checkpoints and recovery controls.
Codex instruction changes update native configuration and add an explicit
developer-context revision before new work; compaction rebuilds from the current
configuration. The native environment proof also verifies its instruction revision.
Claude's existing JSKIT turn owner also owns its serialized instruction state.
The same native conversation owner connects its process operations to that
instruction owner and drains its preparation queue before shutdown. It applies
compatible model settings or restarts the same native history when its prompt
changes. The managed Claude wrapper publishes its execution ID before stream
connection, then lends the factory's private stop receipt before initialization.
The shared turn owner retains that receipt without saving or publishing the same
execution twice. Startup cancellation and initialization failure join the existing
cleanup; early stream failure keeps its original exact-ID recovery responsibility.
Both consumers apply authorized provider flags before selecting the model; compatible key
rotation retains the process. JSKIT assembles native flag settings while Vibe64
supplies its managed command hook. Selected connection credentials are installed
through controls after initialization, and returning to native routing clears
the previous overrides. JSKIT disables native prompt snapshot reuse so a resumed
Claude process can actually apply the changed prompt. OpenCode's shared plugin
owns the existing native/host transformer selection, two instruction caches and
host-first event invalidation. Vibe64 supplies only the original registry lookup
and lazy prompt descriptor; the plugin preserves selection followed by the
selected owner's second lookup. Project guidance is read before
each inference; only supplied content with a complete revision can be cached.
OpenCode's native history ordering, admitted-turn boundaries and completion
observation use JSKIT's shared runtime and internal turn owner. That owner follows
native automatic compaction and its continuation within the admitted request. Vibe64
retains its Genesis failure diagnostics, application admission and run projection.
JSKIT decodes the native error envelope before those application diagnostics and
formats the selected model and effort; Vibe64 retains account authorization and
strict execution-profile validation before supplying those values.
Native event summaries, stale-event filtering, conversation-specific errors and
unexpected stream termination also use that owner. The original single
reasoning-only final-answer recovery is shared with the common runtime; the
application flushes its reasoning projection before the recovery input changes.
When steering overlaps that recovery, the same turn owner confirms the exact
native recovery user row before dispatching the newer input. It checks the native
created-time/ID order before accepting that newer final, keeping its application
receipt even if observation fails. The original turn signal and Stop/cleanup
owners remain; transport ACK alone is not native input custody.
JSKIT also retains event readiness and awaited observer closure, bounded native
admission lookup and steering input rollback. Vibe64 keeps application progress
publication, durable delivery records and its original returned identifiers.
Main and detached prompt dispatch use the same JSKIT operation as the common
runtime. The shared OpenCode owner now also coordinates Main's original duplicate
and observation-loss handling, turn allocation, steering selection, event readiness,
rejection drain and admitted receipt ordering on the same maps and monitor. Vibe64
supplies Git/Genesis preparation, actor and routing metadata, attachment policy,
the original receipt write/publication and run projection. The shared owner
selects Main's latest input before native dispatch and reuses its existing admission
gate through the receipt write/publication. Native reads and progress continue;
normal completion projection, retirement and checkpoint wait for that commit and
recheck the exact input and gate after awaited work. Definite rejection restores the prior
input and gate. Unknown admission or admitted persistence failure retains the
actual input and enters the original Stop/error recovery without replay. A retiring
monitor claims inactivity before cleanup; a new Send joins that cleanup before
using the existing next monitor. Detached completion, failed observation and
retryable stop also use one native owner. Vibe64's bounded result projection still
runs before observation closes; its checkpoint runs immediately after confirmed closure,
before completion is published. The original structured helper result and
temporary status fields remain application-owned.
The shared owner also projects native history, retires completed stream rows,
reuses or rebinds the original target, and coordinates pending acquisition,
session/project closure and exit proofs. Vibe64 supplies its actual transcript
store, message identities, reasoning-summary presentation and registry/terminal
cleanup at their original sequence points. The ordinary standalone driver is
joined to that same sender, native admission gate, monitor and Stop owner. Its
application tools wait for their exact authored receipt and rejected steering
retains the previous request. Retained scoped target selection, persistent native
status/admission projection, restored-run reconciliation and the final native
completion read also live in that owner. Vibe64 retains the exact saved-run
equality fence and write transaction, profile/output policy and publication.
The owner also checks cached native readiness and fences a late health response
against the same target, server, workdir and selection. Vibe64 refreshes application
eligibility at that point and keeps native recovery inside its original write lease.
The same shared OpenCode runtime now owns scoped native creation, model/agent
selection, active-turn dispatch, persistent history reads and completion waits
over its original temporary records. Vibe64 supplies authorized context, profile
and prompt policy, native message-ID mapping and the existing registry,
publication and checkpoint effects. Parent admission receipts remain awaited
before native Send; bounded Helper waits retain their original completion.
Explicit scoped deletion uses that same preparation boundary: Vibe64 decides
persistent lookup from the request and its current authorized application scope.
The common driver passes the deletion operation and leaves application scope
interpretation here; reads and Stop retain their existing preparation.
The bounded renewal turn uses the original native history/dispatch/wait sequence
in JSKIT too, including the accepted-input recheck after a wait failure. That same
owner checks the exact predecessor and fresh successor history before evaluating
the approved prompt. Seeding retains the separate freshness and receipt reads,
awaits Vibe64's ACK validation and metadata write, then calls the original retained
cleanup facility. An invalid ACK or failed write does not close the successor;
failed cleanup can retry against the same native receipt without another prompt.
Vibe64 retains the approved source/hash, handover grammar, selection, deadline,
metadata and renewal error presentation. Hidden seeding stays inside its original
private application transaction with deferred publication, using the same selected
process and native turn owner without opening ordinary Main state.

OpenCode server startup, authenticated readiness, version checks and cleanup now
use JSKIT's `/server/opencode-process`. The standalone conversation driver uses
the same server owner. Vibe64 supplies managed execution, resource policy,
credential isolation and interactive terminal presentation. Native storage reads,
child inventories, pagination and retained attachment permissions use JSKIT's
OpenCode client; archived history reads do not initialize a deleted worktree.
That owner also inspects the complete idle native family and exports bounded
native pages with exact message/cursor validation. Its retirement operation owns
the original native inspect/export/read/delete assembly and the shared
preserve/recheck/remove/verify sequence. Vibe64 supplies the authorized shared
process, saved binding, exact-directory control client and durable preservation
policy before native history can be retired.
Failed startup retains execution identity and logs when cleanup is unconfirmed.
JSKIT's shared owner retains that exact native stop operation for retry even
when acquisition never returned a server. Project close and shutdown reach the
same pending cleanup; replacement startup waits for its verified exit proof.
Readiness preserves the original 30-second deadline, strict healthy/version
checks and last health-error cause. The host maps shared failure categories to
the existing application error codes, preserving startup retry behavior. Stop
keeps the original termination policy and full confirmed proof; unsuccessful
cleanup leaves the private root and remains retryable.
When the managed host names the server execution's private directory
(`VIBE64_EXECUTION_PRIVATE_DIR`), the server's startup script keeps OpenCode's
home and XDG configuration, data and state there, so the Stop or release that
ends its execution removes them even after a Vibe64 restart lost this server's
handle. The supplied private root then holds the startup log and any attached
terminal's own state, and JSKIT still removes it after a proven stop. Without a
managed host, and for the catalogue read whose Zen identity JSKIT writes into
its private root before start (`seededPrivateRoot`), OpenCode keeps the supplied
root.
JSKIT's extracted shared runtime also owns the server's acquisition maps, pending
starts, health/credential reuse, last-user release and exact-server recovery.
Vibe64 supplies authorized startup inputs and keeps terminal closure, durable
run completion and environment publication in their existing order. It supplies
the application rows to JSKIT's atomic registry writer, which retains other
consumers' contributions. Native registry reading and environment selection by
directory or parent conversation also use that owner.
The same owner performs Main's native health/session inspection, exact-process
recovery and passive idle confirmation after observation loss. Vibe64 retains
the fresh session-context and closure checks, original exclusive write admission
and saved-run comparison. The shared owner evaluates observation-loss recovery
eligibility against its existing monitor map at both original pre- and post-lease
checks. Vibe64 keeps the fresh saved-run read and full equality fence inside its
storage transaction. Healthy inspection takes no write admission; recovery cannot
replace a newer process or overwrite a newer run.
Colleague's common driver acquires the same owner through the terminal service's
host facility. Its native session and private tool binding remain independent
of main chat. Project closure selects the application's own registered sessions;
it does not retire Colleague. Ordinary Colleague closure likewise retains main
chat's server. Failed native observation can require stopping the shared service
and failing both consumers. The one native plugin routes common instructions and
application tools by native session while preserving project Genesis behavior.
Common coding grants retain the application's existing environment-file read
restrictions; adding application tools does not grant them to ordinary agents.
JSKIT also assembles the original native environment flags and loopback proxy
bypass. Vibe64 retains isolated credentials, its Genesis registry and the
application's Helper/ephemeral configuration.
Its existing OpenCode process-host preparation facility owns authorized account
resolution, managed startup configuration and the original session-environment
map. The shared application command-environment owner supplies project Env and
session command bindings at the original configuration phase. Native acquisition,
reuse, Stop and terminal attachment remain in the same JSKIT owner; this preparation
facility returns configuration and storage effects, not native command callbacks.
The same native process owner reads the credential-free provider/agent catalogue
and bounded public Zen model list, and runs the finite API-key probe. Vibe64's
private OpenCode account facility retains the original catalogue cache, fresh
account visibility and model eligibility; the existing catalogue projector keeps
its pagination and revision rules. Managed execution and outward error codes
remain application-owned. Probe preparation evaluates the existing isolated environment after the
native auth-file write and outside the sanitized command-error boundary; it
returns the original managed command operation. JSKIT supplies native arguments
and limits, classifies its result and removes the temporary credential root in
the original `finally` position. Catalogue cleanup must succeed before either a
result or a captured read error is returned. The catalogue server starts with
package installs disabled: OpenCode would otherwise begin installing its plugin
package into the fresh configuration directory, and a stop that arrives during
that install only aborts it, keeping the process alive until systemd kills it.
The shared server keeps package installs on, for a project's own `.opencode`
folder (whose plugins may import that package), provider packages and language
servers, with npm's audit off: each install otherwise waited for a registry
audit whose report OpenCode never reads. Its own configuration folder, new with
each start and needing nothing since its configuration is inline, is made
read-only by the startup script before OpenCode starts, so OpenCode installs
nothing there. Before, every start installed there again and each project's
first request waited for it: seconds with a warm npm cache, minutes with a cold
one, past the 30 s the editor gives a folder to get ready
(`tooling/proof/opencode-first-turn`).

Vibe64's native OpenCode plugin reads Genesis through a fixed Node composer
inside OpenCode's managed process group, with bounded output and a timeout.
The compiler stays outside OpenCode's plugin process; a failed read prevents
inference rather than delivering cached project guidance.
Ordinary user messages and tool continuations carry no prompt copy.
Claude's retained turn owner now also applies the original native state, verified
Stop, result projection and completion ordering to the same entry. Vibe64 retains
checkpoint, metadata, transcript and goal publication at their original awaited
sequence points. Native exit proof precedes clearing the saved execution; failed
cleanup remains retryable. The conversation execution's exit report carries the
host's process/thread-limit evidence with the code and signal, so an unexpected
Claude exit names its cause. Its original provider-wide entry registry, retained
history restoration, Send/steering, reads, admission inspection and native drain
now belong to the same shared conversation owner. Vibe64 supplies authorized
identity storage, account/profile/prompt preparation and message publication.
Original history-derived resume, native process assignment, execution receipt,
frame reception and failure-to-Stop also live in that owner. Managed environment
preparation remains before the history read; application guidance and launch
configuration remain after it. The Helper execution receipt is still saved and
published before launch returns.
The ordinary driver now uses that same entry owner for native launch, Send,
steering, completion and Stop. Successful disposal retires only the verified
closed entry so the same binding can reopen; failed cleanup stays retryable.
The same owner now decides retained-process readiness, scoped Start and saved-execution
recovery, and coordinates verified Stop, native-history deletion and receipt retirement.
Vibe64 retains profile and main-chat deletion guards, fresh metadata inventory and the
original account/storage effects at their existing points. The owner classifies
native goal/usage updates after raw observer forwarding, prepares interactive
native history/resume and CLI arguments, and stops selected entries through its
existing live inventory. Vibe64 supplies authorized terminal configuration and
performs its managed PTY launch. The native terminal result also supplies its
updater-disable setting after the authorized terminal environment; managed
launch and session/terminal exclusion stay in Vibe64.
The same native owner now performs the original active-turn/closing checks,
authorized account binding and verified Stop before terminal preparation. Vibe64
supplies only its application closing fact and retains the following Git/PTY work.
The Claude terminal's existing before-terminal slot explains this handoff: it
resumes the saved conversation in a new interactive process, refuses an active
chat turn, and blocks chat until Close terminal. Native first-use setup or sign-in
can still appear with a valid saved account; Vibe64 preserves Claude's own setup
and authentication checks rather than bypassing them.
OpenCode terminal attachment grants likewise use its retained native owner;
attachment admission and the subsequent Git/PTY write remain application-owned.
Its shared native owner also records attached terminal identity, checks the
existing PTY snapshot for reuse, and clears matching target bindings after PTY
close resolves. Vibe64 supplies the existing terminal read/close/namespace
facility. Codex and Claude retain their same native owner across the original
account/environment/Git preparation phases; plain PTY operations do not open or
send a chat conversation.
Main, persistent temporary chats, scoped Helpers
and ordinary standalone conversations acquire that same owner through the common
Claude driver. Vibe64 supplies authorized entry acquisition, storage/receipt
effects and broad application cleanup; it no longer returns native Send/read/wait/
Stop operation dictionaries. The shared command lifetime preserves duplicate
admission, accepted-publication completion and tool draining. The application
binding still supplies its original storage, representation and admission policy.
Claude JSONL framing, control requests and ordered event observation use the
internal client of JSKIT's native turn owner. Vibe64 retains managed process
execution and application message admission. Native Claude history
lookup, branch selection and transcript parsing use JSKIT's `/server/claude-history`;
that module also owns the original safe native retirement inventory, branch
export and removal. Vibe64 still authorizes history access and retirement,
preserves archive artifacts and supplies the idle/exclusive-writer proof.
Native Claude command construction and JSON handshake now use JSKIT's
`/server/claude-process`. Public Vibe64 supplies its managed execution facility,
account/model selection and managed command hooks. Its stdio bridge belongs to
the execution gateway and only transports bytes inside that owned scope. Every
session's work runs as the same account and can see the bridge's socket, so the
editor makes a fresh token for each stream, passes it in the bridge's private
environment (never argv; the bridge removes it before starting the engine) and
sends it, then a newline, first on its connection; the bridge serves only the
connection whose token matches and closes every other one.
JSKIT also owns stopping a retained Claude process or recovering its saved
execution identity. Vibe64 records the stop result and publishes run/checkpoint
state only after native cleanup is confirmed; failed cleanup retains the identity
for a later Stop attempt.
The same native turn owner performs control interruption followed by mandatory
drain even when the control pipe fails. A person's Stop in Main (its native-representation
conversation's `cancel`) ends Claude's turn as Esc does and keeps the process, so
background agents and commands run on and report back; the owner withdraws the
turn's unbegun inputs (`cancel_async_message`) first and stops the process only
when Claude does not end the turn in time, an input may still run, or for goal
Pause and Block, a canonical conversation's Stop, close and account changes (JSKIT
assistant-core 0.2.80). A temporary chat's or an AI task's Stop
(`interruptDetachedChatTurn`, `stopTemporaryConversation`) stops its process, and
with it the background work. Vibe64 retains the active-turn guard,
saved execution cleanup and result publication through its original stop entry.
JSKIT also owns native model/allowance queries, their account-bound caches,
shared pending requests and failed-query-process cleanup. Its original native
model/effort projection supplies IDs, names and effort labels without changing
those cached query results. The retained owner supplies its own process inventory
and closing barrier. `claudeConversationAccounts` retains authorized identity,
access, curated model choices, Helper profiles and product error projection;
`claudeConversationEvents` retains the original publication and checkpoint effects.
The accounts catalogue labels the Claude plan provider (`anthropic`) **Claude**,
as AI Accounts names it, so model pickers and the selection error ("Connect
Claude before creating or continuing this session.") use the person's name for
that account. Only the label is product copy; saved selections keep the
`anthropic` id.
The original provider-key digest is exported by that same accounts owner as
`claudeProviderAccountIdentity`; stopped historical conversion uses it to verify
an old receipt before translating it with the shared native connection-pin owner.
This does not change the live accounts caller, saved-key store or validation.
It preserves each saved native frame's message ID and the native owner's exact
live output ID in the canonical writer. Completing a split saved frame retires
that same live output rather than its different saved-frame/local-index ID.
Where the native owner supplies no unambiguous live correlation, the saved
native message ID remains the output identity; the application does not guess
another stream's global block index. The existing canonical format retains
these IDs across reopening. This carrier does not promote lesson delivery or
turn completion from an unfinished streamed reply.
JSKIT classifies native result completion into the existing semantic goal-update
event before resolving the turn. The application no longer reads the native
completion source. It supplies its authorized command hook and timeout; JSKIT
formats the native hook envelope.
A Claude account change only drops the account's cached queries: it closes no
session, stops no running turn and returns without waiting for them. Claude Code
reads its credentials for every request, so a running turn continues on the newly
connected account; after a sign-out its next request ends at once with Claude
Code's "Not logged in" result, which JSKIT reports as "Claude isn't connected.
Sign in to Claude, then send your message again." Server shutdown still drains
queries and retained failed stops before closing sessions.
The existing native account-binding guard also belongs to JSKIT. A changed
signed-in Claude account cannot resume another account's history; an authorized
external-provider key may rotate. Vibe64 supplies the resolved identity and
persists the binding in its existing metadata format.
Claude's native goal status and command sequence also use JSKIT's Claude turn
owner. Vibe64 authorizes the session/account, routes native goal commands through
its normal Send admission and checkpoint path, and publishes the result after
the command. Pause stops the work and retains the goal; Cancel stops the work and
then clears the native goal. Set and Resume can steer an active Claude turn in
the same process; only an existing unfinished goal blocks setting another goal.
Stale goal revisions cannot apply to a newer goal.
Ordinary Claude Main exposes a narrow structured self-pause application action.
The authorized Send action retains its resolved actor/project authority through
Sessions and the agent manager for both new messages and steering. Tool execution
rechecks that authority; entering through the browser action route must behave
like the inner conversation, without trusting authority supplied in message data.
A Main turn that no browser Send carries is Vibe64's own send for the person who
started the work: a workflow's next step (Continue implementation, a review, a
plan's pass), a turn resumed after a restart, a project message. Routing's
dispatch ([service.js](../../../packages/vibe64-terminals/src/server/service.js))
gives it the same retained authority for that person, the routing request's
sender or the project message's actor, as a goal's Set or Resume issues one
([mainTurnAuthority.js](../../../packages/vibe64-terminals/src/server/mainTurnAuthority.js)):
the configured assistant host's action context for them, which resolves them
afresh on every action, and the session's conversation grant read through it. Without it the turn's first
application tool call is refused (`vibe64_main_goal_control_request_required`),
as every Continue implementation turn's was until 24 Nov. A person the
host no longer resolves, or who may no longer open the session, gets no
authority: the turn still runs, `vibe64.agent_message.tool_authority_refused`
records why, and the turn carries that refusal (`turnAuthorityRefusal`), so
each tool call is answered with the real reason (for a person whose access is
gone, `vibe64_assistant_actor_unavailable`), never the missing goal-control
request; a check that failed rather than refused answers that access could not
be confirmed (`vibe64_main_turn_authority_unavailable`). The person's own
message that carries a plan on, Resume or Check delivery is their browser Send
and keeps its authority.
Vibe64's own send runs without any request (`runWithoutActionRequest`), as
everything that follows a turn's end does
([serviceTurnPublication.js](../../../packages/vibe64-terminals/src/server/serviceTurnPublication.js)):
a running engine's turn events run in whichever request last read or used the
session, often an open page's GET of it, which asked for nothing. Its session
timeline line names its step instead of a request (`follow-up:plan-review`,
`follow-up:whole-checks`, `follow-up:resume`, or the stage:
`follow-up:implementation`, `follow-up:review`, `follow-up:queued-start`;
[assistantRoutingDelivery.js](../../../packages/vibe64-terminals/src/server/assistantRoutingDelivery.js)).
Main's copy of the person's Send request names its method and route, which a
Fastify request holds as prototype getters a spread leaves behind
([mainConversationAuthority.js](../../../packages/vibe64-sessions/src/server/mainConversationAuthority.js)),
so their send's line names its route, also when it waits for a running turn.
The existing SDK MCP transport validates the admitted top-level native tool use;
the Main binding rechecks its authored request, actor, project and assistant
access, then derives the native goal identity on the server. It invokes the same
native Pause and inactive-intent writer as the explicit control. The common
runtime retains the application receipt after native cleanup. Colleague,
temporary chats, Learning and child agents do not acquire this capability.
Its counterpart `vibe64.terminals.main-goal.resume`, which Main Claude may use only
when the person explicitly asks to resume or continue the goal, takes the same
admitted-request checks and is refused (`vibe64_main_goal_nothing_to_resume`)
unless the turn's thread holds a paused, blocked or `usageLimited` goal. Claude
calls it mid-turn, while the canonical Resume steers `/goal` into a turn and
waits for its attachment, so the action does not resume at once: it saves a new
active continuation intent marked `resumeRequested`, with the person as actor
(none in standalone Vibe64, which has no signed-in person, as for a restart's
continuation) and the observed native goal, and answers `resuming`. After that Main turn ends,
`resumeGoalAfterTurn`
([serviceGoalChatContinuation.js](../../../packages/vibe64-terminals/src/server/serviceGoalChatContinuation.js))
claims the mark under the goal settings lock and runs the canonical Resume that
the goal's Continue above the message box runs, as that actor, once, on the
current AI connection. Like a
restart's continuation (`continuesIntentId` in `writeAgentGoal`), it waits up to
a minute for the session write lock that the turn's other follow-up work (routing
review, workspace setup) holds, and is withdrawn inside the lock unless its intent
is still the active one; a restart before then continues the active intent through
startup recovery. Pause, Stop or Cancel meanwhile deactivate the intent, so nothing
resumes; a failure is recorded on the goal. Because a retained Pause or Block stands Claude's
own checker down with `/goal clear`, the Claude message policy
([mainConversationMessages.js](../../../packages/vibe64-terminals/src/server/mainConversationMessages.js))
appends to each Main message, while the conversation retains such a goal, a
notice naming its status and objective, saying that a "Goal cleared" line only
means Vibe64 switched that checker off, and giving Resume's exact
`assistant_action_contract` and `assistant_action_execute` calls, so Claude does
not read the goal as gone and resumes it in one step when the person asks. JSKIT
lists the application tools as always loaded (`anthropic/alwaysLoad`), so Claude
calls them without searching for them first.
Advertising these tools only decorates the assistant context. A session without
a durable assistant selection receives no Main tools, so close, interrupt and
renewal cleanup never fail on the missing selection; delivery still requires one.
Such a session (restored from an archive made before the selection became a
trusted record, or copied without its private records) opens with no agent
state: inspecting it shows no agent session and preparing it answers not
started. Its first Main chat message, before admission reads the selection,
records the one a new session would get, from the sessions owner's session
start for the session's saved chat mode and the workspace's routing as the
person sending, and then goes on; an unavailable routing refuses it with its
own reason.
Goal startup installs the same discovery protocol as ordinary Main requests, so
an admitted pause does not require changing a running process's tool settings.
Assistant prose never changes goal intent; blocked prerequisites remain distinct.
Goal recovery without an HTTP request obtains its action context from the
configured assistant host. A composing application supplies an executable fresh-user
resolver; standalone Vibe64 retains its ordinary local actor context. The
original action contributor still checks project access on every tool call,
and Main verifies the exact actor/session/native turn. Recovery never fabricates
a browser session or treats serialized user metadata as signed-in authority.
A goal that cannot continue after restart, including when its actor can no
longer be resolved, records `vibe64.agent_goal.recovery_failed` with its project,
session and the username that set the goal, besides the visible goal error.
Recovery continues a goal on the AI connection its selection has now
(`followConnection` in `writeAgentGoal`), as the goal's Continue and Main chat's
messages do, and holds the rest of that recovery to it: an account changed or reconnected
since the goal ran is told in its entry ("with the AI account connected now"),
and one its actor cannot use fails the pass.
Recovery is one pass over the open projects' sessions, repeated after 30 seconds,
2 minutes and 10 minutes while a pass failed, since the AI can still be busy or
slow to start after the restart; shutdown cancels the next pass. A repeated pass
sends nothing twice: it skips intent this server already continued, and a
continuation that may have been dispatched keeps that server's intent. The
visible error says when another attempt follows, and the continuation's new
intent clears it. The last pass stops a goal it could not continue, unless the
server before still runs it: its intent ends with the error and "Choose
Continue to try again.", Main chat's history gets its red `not-resumed` entry with that
reason (`stopUnrecoverableGoal`), and `vibe64.agent_goal.recovery_stopped` is
logged once, so no later restart retries it unseen; the goal's Continue above
the message box or the person's next message continues it. A goal the server
before still runs keeps its intent, left to that server: the refusal
(`requirePreviousServerStopped`) promises no attempt itself, and after the last
pass the error ends "Choose Continue if the goal does not carry on." instead of
saying Vibe64 tries again.
Main OpenCode's common driver consumes the original shared runtime directly.
Its native-state read selects the existing target/thread, reads the existing PTY
snapshot, then projects the same native turn map. Vibe64 supplies current context,
its historical saved-ID codec and terminal host; canonical session/configuration/
delivery projection remains in the common application binding. Passive reads do
not prepare or start a server.
The binding supplies authorized context, application preparation and result
projection rather than native operation callbacks. It keeps passive status reads
separate from explicit native preparation, captures the existing monitor from
the original acquisition key, and adopts the actual saved user receipt. Streaming,
Stop, admission inspection and failed-cleanup retry use that same shared owner.
That owner retains Main's original turn and monitor maps, five-second Stop
acknowledgement, retryable failure flags and admission release before waiting for
the current monitor. Ordinary Stop requires the native acknowledgement; the
existing observation-loss branch retains its stronger stop proof. Vibe64 selects
the authorized target and prepares the actor-attributed run and reasoning scope.
The same JSKIT owner runs the original Main monitor: admission, native completion,
compaction phase, interruption, failed-observation cleanup and exact monitor
retirement. Vibe64 supplies its existing run writer, transcript projection and
final notices. Event closure still precedes notices and the final run write;
reasoning cleanup starts after monitor removal without delaying settlement.
JSKIT supplies ordered reasoning facts to that presenter, including source
message/part identity, original text, creation time and completion. Vibe64 retains
its stored-message IDs, first-write timestamp formatting, headline policy and
Helper queue; it no longer reads native reasoning-part envelopes.
Target draining uses that same owner and its original temporary records: stop
the exact active threads, abort and release admission, await retained completions,
then release the shared process. Vibe64 still closes PTYs and reasoning scopes
first, publishes registry removal and retains the resulting exit proof.
The terminal service and manager use this same binding. Focused source checks
cover actual service activation, original duplicate/ownership-conflict outcomes,
streaming and retryable Stop. Main's browser facade and supplied retained binding
use that same owner; OpenCode reports native goals as unsupported.

The common runtime uses this same goal owner with its serialized Stop and Send
operations. Goal clear has an ordinary message receipt; failed process cleanup
prevents the clear command. The bound session provider retains its original
application admission/checkpoint pipeline.
Claude's native turn protocol uses JSKIT's `/server/claude-turn`: acknowledgement,
streamed blocks, background-task completion and the interruption barrier for
steering have one shared implementation. Vibe64 persists admitted user messages
and projects normalized events into its existing run, transcript and checkpoint
records. A pipe write alone remains insufficient proof of message delivery.

Claude Code gives the model a message sent during a running turn (a steer)
inside a system reminder, the channel of its own background-task notices,
without saying who sent it. Vibe64's Claude message policy
(`mainConversationMessages.js`) therefore names the sender of every steer in
Main chat, temporary chats and AI tasks: the person's exact text follows a short
line saying they sent it while the agent was working, that it is them talking
and not a tool result or a background notice, and that the agent answers it in
its next message, in plain words, before carrying on. A note from Vibe64
(`turnMetadata.vibe64Note`) follows "[A note from Vibe64, not from the
person.]". Another session's message keeps its own "[Agent message: …]" text,
a slash command goes unchanged, and Colleague's own chat and bounded helpers,
which run tool-free, get no line. Only what Claude receives changes: the chat
keeps showing the exact words sent. Codex needs no line, since `turn/steer`
delivers a steer as a user message. The settings Vibe64 passes to every Claude
chat (`claudeFlagSettings`) also deny `ScheduleWakeup`: the tool is meant for
`/loop`, Monitor and background commands already wake a chat's agent, and a
wakeup would start work outside routing that nobody asked for. The person's own
Claude Code terminal keeps it for their `/loop`.

Claude's streamed blocks are temporary. Completed native snapshots retain the
same identities in live chat and recovered history; block completion removes
the temporary stream rather than saving it as another reply.
The instruction implementation is in `@jskit-ai/assistant-core/server/conversation`;
`tests/server/codexManagedControls.test.js` verifies actual native model requests,
compaction, retained subscribers and unchanged history without an external model.
The numbered `20260928-completed-discussion-plan` upgrade restores the exact
verified completed-plan incident that an earlier discussion turn reset. It
requires matching request and content identities, backs up both owned records,
and preserves all conversation text; normal reads never perform this repair.
Goal read/update, plan allowance and provider balance, session preparation/reconnection, attachment
read/upload/delete and terminal status/control use named actions shared by HTTP
and automation. Actions validate required identities and supply the current
authenticated actor and project context; provider goal revision checks and
session write admission remain in their existing services. Terminal text is
preserved exactly and Git attribution is enabled by the action, never supplied
by a caller. Quiet and snapshot HTTP controls share one snapshot action.
Raw terminal controls are excluded from Colleague tools. Attachment multipart,
binary download and terminal WebSocket framing remain transport adapters.
Non-collapsible mobile terminals expose Exit full screen / Full screen through
`Vibe64TerminalSurface.vue` and its `useVibe64TerminalMobileTakeover.js`.
Leaving the takeover releases background inertness and restores navigation
without closing or interrupting the native terminal.
The separate Close terminal action retains its process-lifecycle meaning.
A host may show a session's running checks in Main chat: it provides a component under `VIBE64_SESSION_CHECKS_KEY`
(`src/lib/vibe64SessionChecks.js`; `NO_SESSION_CHECKS`, which renders nothing, is the default), and
`Vibe64AutopilotChat.vue` renders it once with the session's `projectSlug`, `sessionId` and `iconTarget` immediately
before the next-step card, with no wrapper of its own, so the composer's layout is unchanged when the host shows nothing.
`iconTarget` is the selector of the place for the host's icon: `Vibe64NextStep.vue`'s `checksHostId` span, the first of
its actions (alone there when the row has none) while a next step shows (`tests/client/vibe64NextStep.vitest.js`), else a span in the message box's icon
row, straight after the chat mode button (`Vibe64ChatModeControls.vue`, whose menu activator is the only thing it draws
in the row) and before Add to message (`tests/client/vibe64SessionChecksSlot.vitest.js`). `Vibe64StreamTerminal.vue` is
a read-only terminal over `useVibe64TerminalDisplay.js` (its `scrollbackRows`, 5000 here, and `terminalFollowing`) for
output streamed to it with `append`: a lone LF becomes CRLF (also across chunks), colours are kept, it follows the
newest line until the person scrolls up (`follow-change`, `followLatest`), `text()` copies everything appended, and
nothing typed in it goes anywhere (`tests/client/vibe64StreamTerminal.vitest.js`).
The contracts and adapters are in
`packages/vibe64-terminals/src/server/terminalActions.js`, `inputSchemas.js` and
`registerRoutes.js`; HTTP/direct authority and byte-stream evidence is in
`tests/server/vibe64TerminalActionDispatch.unit.test.js`.
Standalone local-editor sessions do not request the signed-in member-message queue;
AI access still uses its existing check. This avoids an irrelevant sign-in
warning and queue requests in a local editor with no signed-in identity.
Owner settings in main and temporary chat use the Models `canConfigure`
response (its light `view: "main"` read) independently of that queue, so they remain available in the local editor.
The compact mode menu names each mode's effective model and Auto's Router.
Unavailable modes retain their explanation and expose their disabled state to
assistive technology, including when Auto requires a personal connection.
Model labels and restriction reasons wrap fully within the scrollable mode menu.
The mode selector comes first in the composer toolbar. Custom is its first
option and opens the shared Main/temporary picker. The picker presents
Orchestrator, Model and Thinking in order; provider names distinguish models in
the Model list. No second model picker remains on the composer. Visual and
keyboard order match. The session store
snapshots the assistant selection on a new turn. History preserves that snapshot
through normalization, and the adapter supplies per-turn labels and hover details
to the shared transcript. Reply labels show the role first, followed by the
orchestrator and model. This display order applies to existing replies without
rewriting saved history. Replies without a saved selection display "agent";
old history is not backfilled.
Composer spacing closes in narrow panes so the companion control does not push
Send or Stop onto another row. Compact icon widths and horizontal padding keep
all controls together while preserving existing touch-target heights.
Send and Steer render their icons through the button's native icon property.
The approval label uses its text property so an empty slot cannot hide either icon.
OpenCode waits for its project event connection before sending, allowing cold
initialization up to two minutes. A pre-send connection timeout is retryable.
Each attempt retains its own failure notice, so resending the same message
cannot hide a later provider rejection behind the earlier connection failure.
The main chat retains unsent composer text, uploaded attachment references and
unconfirmed deliveries in browser session storage, scoped to the authenticated
viewer, project and conversation. Reload never resends
them automatically: canonical message receipts remove delivered entries, an
active durable routing request owns its status, and other unconfirmed messages
offer explicit Retry/Edit/Cancel with their original message ID. This also
preserves a failed request rejected before server admission. Blocked/full browser
storage leaves the normal in-memory delivery controls usable. Uploads still in
progress must finish before their attachment references can be retained.
Stopping routing before delivery restores the local prompt and its attachments
to the composer, preserving newer draft text and uploads. Reload recovers the same
cancelled draft without resending it; the next explicit Send gets a fresh ID.
Transient chat subscription failures now keep the mounted shared transcript and
show its compact error banner. Main projects the common runtime's existing
accessDenied ref through its conversation-log facade to the shared
errorReloadable presentation flag; the banner uses the original reloadChatPane
action. Colleague uses the same supplied shared adapter and suppresses duplicate
runtime errors in its custom composer. Access denial clears and fences cached
conversation content, and hides that recovery action. No permanent reload icon
is restored beside the avatar. JSKIT's existing subscription owner measures
authentication, action admission, conversation opening, observer attachment,
snapshot reading and acknowledgement sending through runtime.logger; those
timings do not establish the cause of an unmeasured production delay.
The shared element derives its error layout from the existing conversation error:
avatar artwork and retained hidden controls temporarily enter normal flow above
the transcript, and the warning stacks text and Reload. This reserves their own
space without new measurements, preferences or state, preventing the floating
avatar from intercepting the recovery pointer target. The compact natural-height
warning and original loaded history remain; clearing the error restores the
floating layout. The temporary avatar space reduces the visible history height.
The error grid reserves the warning's intrinsic height; a short conversation scrolls
vertically when the avatar, warning and composer cannot fit together. The retained
message body keeps its original independent scroll owner.
A fully cancelled request no longer displays its earlier error above the composer,
including after reload. Pending helper cleanup and unconfirmed delivery retain
their notices. The saved request remains available as operational evidence.
A provider abort after successful helper cleanup is reported as cancellation,
while failed cleanup retains its recovery controls and uncertain native delivery
offers Retry.
Existing assistant status and message-delivery diagnostics include the requesting
user's authenticated username when supplied by the host. Request context takes
precedence over operation options; background work without an actor records
`username: null`. Logs do not include the user's credentials or message text.
Service shutdown closes the main and temporary routing coordinators before
invalidating native providers. That server-shutdown stop runs once: Sessions,
a host feature that needs AI stopped before its own cleanup and Terminals' close
all share its single result and failure. They reject new Send requests, cancel pending
classification through its existing Stop owner, and await helper cleanup and the
saved cancellation. A cleanup failure remains an explicit shutdown failure.
A message already in its delivery is not cancelled: shutdown waits for that
delivery to end and leaves its request as the delivery leaves it, the state a
crash leaves, so the next server's turn recovery resumes it (`task.delivering`
in `assistantRoutingAdmission.js`).
Already admitted native turns keep their existing interruption/reconnect handling;
shutdown does not start a review. An OpenCode turn the shutdown stops is marked
`stoppedByShutdown` and its checkpoint is left to the next server: Main chat's
saved run stays active with the mark, and the next server's readiness or goal
reconciliation records it interrupted, with its checkpoint
([openCodeConversationEvents.js](../../../packages/vibe64-terminals/src/server/openCodeConversationEvents.js));
a temporary chat's record keeps the stopped run and its owed checkpoint, and the
chat's next read reports the run interrupted and makes that checkpoint once
([openCodeScopedPreparation.js](../../../packages/vibe64-terminals/src/server/openCodeScopedPreparation.js)).
A Codex turn follows the same contract through JSKIT's run owner, which hands
each running turn over before any Codex process stops. Main chat's saved run
stays active with the turn's mark, and the next server's recovery ends it
interrupted with the restart notice ("Codex was interrupted by a Vibe64
restart…") and its interrupted checkpoint, and routing resumes it once
([interrupted turn resumption](#interrupted-turn-resumption)). A temporary chat's turn goes to the
owner's `deferCheckpoint`, which writes the same `stoppedByShutdown` record on
the chat whose native thread it is; the chat's next read passes it back and
makes that checkpoint once
([sessionTurnCheckpoint.js](../../../packages/vibe64-terminals/src/server/sessionTurnCheckpoint.js)).
A Codex turn that ends on its own once its owner is closing is left to the next
server the same way, with its own outcome. Both engines share
`shutdownStoppedRun`, the read side of that record.
Each owner closes before anything stops: `terminals.beginShutdown()`, called at
the start of that stop and first by a host that refuses new managed work as its
shutdown begins, reaches every provider's `beginShutdown` operation and JSKIT's
`beginNativeShutdown`, which sets each engine's closing fence and stops nothing
([serviceShutdown.js](../../../packages/vibe64-terminals/src/server/serviceShutdown.js),
[sessionAgentLifecycle.js](../../../packages/vibe64-terminals/src/server/agent/sessionAgentLifecycle.js)).
A turn that then ends on its own, while the host's other work stops, therefore
starts no checkpoint the host would refuse. Claude and OpenCode leave it to the
next server as a turn the shutdown stopped: Claude's saved record keeps the
active turn, and an OpenCode temporary chat's record keeps its run's shutdown
mark ([openCodeScopedPreparation.js](../../../packages/vibe64-terminals/src/server/openCodeScopedPreparation.js)).
The next server decides how the turn ended from the provider's own history,
which JSKIT reads once the turn's process is gone: a turn whose answer had
arrived is completed, with its completed checkpoint, and is neither resumed nor
given a red entry; any other is interrupted with its checkpoint and resumed as
an interrupted turn. A temporary chat's read hands its outcome to the mark's
`ended`, which makes that checkpoint once
([sessionTurnCheckpoint.js](../../../packages/vibe64-terminals/src/server/sessionTurnCheckpoint.js)).
A Git snapshot therefore never holds up shutdown, and a restart is never
reported as the turn's failure.
The development example also awaits backend shutdown inside Vite's native
`closeServer` hook, so Vite cannot exit before Claude execution cleanup is saved.
A Vite configuration restart keeps the backend running.

The shared transcript groups adjacent reasoning summaries across storage rows.
Main chat receives its actual visibility, including temporary chat selection and
pane collapse; the AI task window opens over it without hiding it. Returning to Main resumes the existing latest-message
scroll behavior; scrolling back while Main is visible still preserves that position.
User messages, commentary, answers and system messages separate progress groups.
Vibe64 supplies the existing active execution state as `conversation.working`;
the renderer previews only trailing progress while working. No provider-turn
association or history rewrite is required for grouping, including goal
continuation and loading older history.
For DeepSeek and both GLM billing modes under Codex or Claude, the presentation
adapter maps recorded commentary to thinking and excludes raw thinking from the chat display entirely.
Only the latest commentary is previewed while working; saved roles and final
answers are unchanged. Unknown model attribution retains the ordinary presentation.
Claude Code's own summarized thinking (`--thinking-display summarized`) joins its
successive summaries into one thinking block, a paragraph each, where Codex sends
one summary per message. The same adapter, in Main, temporary chats and AI tasks,
shows each paragraph of a Claude thinking block as its own progress update, so the
update count, the working preview and the expanded list read alike for both engines.
A block holding a code fence stays whole. Saved messages are unchanged; each later
update of a block carries the block's message ID with a `:N` suffix, so transcript
keys and narration tell the updates apart.
Isolated Codex assistants obtain their native hook, feature and MCP restrictions
from JSKIT's `codexToolFreeConfiguration`. Vibe64 supplies the current inventory
and verifies that its connection generation did not change while reading it.
Short Codex agent messages without a phase are saved as commentary too. In native
history without phases, earlier updates separated by tools or reasoning are not
final replies; only the trailing response is final after the turn stops working.
Codex consumes both summary and exposed-content reasoning events, including
completed-only items, and keeps one readable channel per native item. Temporary
native-history reads use summaries when present, otherwise exposed content.
Waiting Codex reasoning fragments share a persistence write. The next commentary,
answer or lifecycle notification closes that batch, preserving event order without
queuing a disk write per token. Native reasoning item start/completion controls
the animated ellipsis in “Assistant is working…”; ordinary waiting, tool use, lost observation
and idle turns do not animate. Reconnection clears an unconfirmed old phase.
Mounted-session checks retain a healthy connection's visible activity while
rechecking it. Assistant selection changes initialize the new connection;
disconnections and failed checks still expose recovery. Session debug logs
identify selection, account, socket and retry triggers separately.
The access composable suppresses its restriction message while the initial
access query is pending. It retains submission guards and displays actual access
denials or load failures once known, avoiding an unavailable flash on tab changes.
Interrupted coding leaves the explicit plan status intact. Auto classifies a
request to continue against the current active plan; questions and scope changes
remain distinct intents.

A Claude turn whose reply is written stays open while commands it started in the
background run (JSKIT's native turn phase `background`): it can continue when they
finish, and Stop still ends it. Main chat says “Still working · waiting on N
background tasks…”, so the turn never looks finished. The count is the native
turn's `backgroundTasks`, which `publishRun` in `claudeConversationEvents.js` adds to
the published turn, again whenever its background tasks change while the turn is
active; a turn without a count says “waiting on background tasks…”, and one whose list
is empty and that gives no count waits on nothing, so it says “Assistant is working…”
(`backgroundTasksLabel` in `src/lib/vibe64BackgroundWorkLabel.js`). Temporary chats
and AI tasks say “waiting on background commands…” without the count. That is the
wording for any work a session waits on in the background: while
the plan's full test suite runs with no AI turn, Main chat's working line shows
“Still working · waiting on background commands (the full test suite, part 2 of
9)…” (the view's `backgroundWork` input; an AI turn's own label keeps priority).

What each engine says of the background work its AI starts, as JSKIT's
assistant-core 0.2.145 drove it (11 Dec 2026, the findings behind vibe64#64's list
with a Stop for each item; 0.2.146 added what the list needs, below):

- **Claude:** its `system` frames name every task (`background_tasks_changed`,
  `task_started`, `task_notification`: `task_id`, `task_type`, `description`), and
  the `stop_task` control stops one. 0.2.145's native turn kept only the ids.
- **Codex:** background shell commands are unified exec sessions. `item/started` and
  `item/completed` of a `commandExecution` with a `processId` and `source:
  "unifiedExecStartup"` give each one's id, command and end, but no start time
  (Vibe64 counts from when it sees the start). `thread/backgroundTerminals/terminate`
  (`{ threadId, processId }`) stops one, which 0.2.145 called only while
  interrupting the whole turn. Subagents are switched off (`multi_agent` and
  `multi_agent_v2` are disabled in `codexIsolation.js`), so there are none to list.
- **OpenCode:** nothing to list or stop one by one. A shell command is an ordinary
  `bash` tool part, and a subagent is a `task` part whose child session's events
  JSKIT's client drops (it keeps only the parent session's). The only stop is
  `POST /session/{id}/abort`, which ends the whole turn. Aborting a child session
  could stop one subagent, but nothing reads its id today. OpenCode's turn also has
  no background phase (JSKIT's monitor knows only working, retrying and
  compacting), so it never waits on background work and never shows the list.

With assistant-core 0.2.146, Main's working turn carries each open item as
`agentSession.turn.backgroundItems` (`{ id, kind, label, startedAt, status }`, at most
50, oldest first, the label the engine's own description cut to 200 characters,
`backgroundItems.js`): Claude's on every `claude-stream-turn-active` publication when
the count, ids or statuses change; Codex's on its turn snapshot, republished as
`codex-background-items` under a new session revision when the list changes (a
presentation change: viewers apply it, and no page reads the session again for it).
Only Main's thread's commands are Main's: a list Codex gives before a turn snapshot is
held for the session (a server start, or after a Main turn ended with nothing listed)
waits under its thread, and the next snapshot takes only its own thread's, so a
helper's commands never show on Main's working line.
A session's read carries the same `backgroundTasks` and `backgroundItems` while its
turn is active (`withShownBackgroundItems` in `backgroundItems.js`, the last list
shown for that turn: Claude's `withBackgroundItems` in `claudeConversationEvents.js`,
Codex's `readTurn` of `createCodexBackgroundItems`): the page reads the session again
after each stop of one item, and a read without them hid every other item until the
next change (12 Dec 2026, Stop on one of two sleeps emptied the list). Claude keeps
the list it shows before its publish's session write, so a read that lands at that
write's revision, whose publish the page then ignores, already shows it (12 Dec 2026
review: a stopped sleep came back as running until the next change).
The quiet-wait watchdog (`quietWaitWatchdog.js`, built in
`serviceCommandServices.js`'s `createRoutedTurnWakes`) follows a Claude
Main turn whose reply is written and that waits only on background items
(`followQuietWait` in `claudeConversationEvents.js`, phase `background`). Once
the items have all been quiet for 10 minutes with no chat event (`state`,
`message`, `text`, `thinking` and the like, or a background-tasks diagnostic,
start a new stretch, as an item's id or status changing does), it sends the
turn one Vibe64 note through Main chat's note path, as the person whose request
it runs: each quiet item by id and label, how long it has been quiet and its
last output line, asking whether
it still works or waits on something never started. Once per stretch: the
note's own admission (`admitted` and the like while `sendNote` delivers it)
never starts a new one, nor does the AI's reply to it (the turn leaves its
background wait to answer, `away`), so the stretch and its label last until the
person, the AI or a task changes something. While the AI answers the note
(`answering`), a message admitted into the turn (`activity` with `admitted`) or
a task's progress (`taskActivity`) ends the wait (`stop`): the turn works, so
no timer counts down meanwhile, and the next `watch`, the turn back in its
background wait, starts a fresh stretch. A helper's own work is seen from
Claude's `task_progress` and `task_updated` frames (`taskProgress` in
`claudeConversationEvents.js`, which JSKIT forwards as `provider-event`s):
each one is that item's activity (`taskActivity`), starting a new stretch, and
its summary, when it carries one, becomes the item's last output line ("none
shown in its progress" for an item seen working without one, "no output yet"
for one never seen); a background command's line comes from its own output, as
its record keeps it (`lastOutput`). So a working helper is normally not woken: a
helper busy in one long step sends no frames meanwhile, so it can be, and so can
a background command, which sends no such frames, at most once a stretch. Its timer lives only in memory in the server owning the turn and stops
with it. Codex and OpenCode turns are not watched. While a stretch is quiet the
turn carries `quietWait: { since, items }`, sent as `null` once it ends so the
page's overlay (`vibe64AgentTurnRealtimeOverlay.js`) drops it, and the working
line reads "waiting on N background tasks, quiet for M min"
(`backgroundTasksLabel`, `quietWaitMinutes`, `useVibe64QuietWaitMinutes`,
whose clock ticks every 30 s only then). The same note path wakes a turn that
loops on one command (Repeated commands).
Whenever the working line speaks for the turn (`backgroundItemsOnWorkingLine`: an
active turn with no reconnection, unconfirmed-stop, compaction, restriction or error
words in its place), so also while Codex's commands run, whose turn has no background
phase, a running-figure icon with the count (`Vibe64BackgroundTasksButton.vue`, none
when an engine that can't list them gives no count either) sits right of the host's
tests icon, beside the
plan line's actions or after the chat mode button, in its place where there is none.
It opens and closes a panel over the chat just above the message box
(`Vibe64BackgroundTasksPanel.vue`, `useVibe64BackgroundItems.js`: headed “Background
tasks · N” with a Close, Escape or a press in the transcript closes it, up to ten
whole rows, fewer where the chat is short, then it scrolls, one shared one-second
clock, closed with the last task; one polite live region says “Stopping …” and
“Stopped …” for each stop, each task that ends on its own, and “All background tasks
finished.”, emptied 5 s later); the working line keeps its one line. Focus that leaves
the icon or the panel stays in that chat (`vibe64ChatFocus.js`): each open session
keeps its chat in the page, hidden but for the one shown. **Stop** on one posts
`/sessions/:sessionId/agent-turn/background-items/stop` with `{ itemId }`
(`vibe64.sessions.agent-turn.background-item.stop`, the turn Stop's member check
before the input is read; `backgroundItemStop.js` calls JSKIT's
`stopPersistentConversationBackgroundTask` and answers each refusal in a sentence:
not running, this AI can't stop one item, the chat isn't open here, the chat closed,
not yours, Claude unreachable, stop not confirmed). Stopping one item, the person's or the AI's
own, leaves the turn's outcome as it was (JSKIT 0.2.146), so the turn ends
completed, never "Stopped before it finished.".

Main chat shows “Compacting conversation context…” for native compaction in all
three orchestrators: Codex's tracked compaction item, OpenCode's current unfinished
summary message, or Claude's streamed compaction status. Completion, terminal
outcomes and a new turn clear the phase; lost observation takes precedence.
Streamed provider progress cannot hide compaction, lost observation or reconnection.
Browser reloads use the current provider/run state. Historical compaction counts never set
this indicator. OpenCode reuses its existing message polling, with no extra network
request. This display does not trigger compaction or rewrite conversation history.
OpenCode follows native automatic-compaction control messages and their continuation
or replay to the actual answer. Internal summaries cannot complete the user's turn
or appear as assistant replies. An ordinary next user message remains a boundary.
After a Codex observer reconnects, its old phase is unknown until a fresh native
signal confirms it; an old stored phase cannot keep the indicator on.
The optional phase belongs to new current-run writes; older records have no phase
and need no historical state upgrade.

Codex's encrypted OpenAI compaction cannot convey readable facts to DeepSeek or
GLM. On a foreign request containing that item, the managed adapter supplies
the saved readable conversation from before the exact native compaction boundary.
Recovery starts from the latest earlier readable native compaction replacement
and includes subsequent recorded items through that boundary. Superseded raw
history is not re-expanded; later encrypted replacements retain that readable
baseline. Current instructions, retained images and native files stay intact.
This also supplies context to native foreign compaction, so returning to Astra
can retain those facts after the foreign model summarizes. It adds no model call
and never rewrites the native rollout. Single-provider requests and ordinary text
summaries trigger no recovery reads; helper models elsewhere do not enable it.
This preserves recorded text, not the originating model's opaque internal state.
For outgoing OpenAI requests, JSKIT's same adapter preserves historical function
calls with incompatible identifiers and their paired results as labelled context
in their original positions. It keeps valid calls and native history unchanged,
rejects ambiguous identity or unsupported content, and adds no tool execution or
model retry. Native compaction and fallback still belong to Codex.

The application transcript of each main or temporary conversation is its
current file, `conversation-log/transcript.jsonl` (`sessionTranscriptLog.js`),
and its history, `conversation-log/history/` (`sessionTranscriptHistory.js`).
JSKIT owns the transaction behavior; Vibe64 holds the existing session mutation
lease and appends what each committed transaction changed to the current file as
one synced line, so a message costs the same however long the chat is. The
current file's first line is a snapshot of the newest turns, at most 64, with a
fixed-size header describing the history (how many turns, their ids as runs, how
many message ids, the generation of its files and the largest revision among its
turns); each later line names the
turns that changed, the messages each keeps and gains, and patches to turn and
chat metadata and the summary. A change no line can say (a turn removed or moved,
rewind markers or the history changed), and the change that would take the lines
after the snapshot past 1/64 of it (64 KiB at least), saves the current file
whole instead: one snapshot line published in one atomic step. The write that
would take the current file past 64 turns moves its oldest 48 to a history
segment first, keeping at least 16 (about 54 messages, more than a page shows).

History holds three kinds of file. A segment, `segment-<position>-<generation>.json`,
holds 48 turns in order and is never rewritten by ordinary writes; a rare change
to an old turn (a late receipt, a reply a background task adds to its original
turn, the interrupted mark at open) saves that one segment again under the next
generation. The index, `index-<generation>.json`, holds each segment's generation
and largest revision, and one character per history turn saying which roles its messages have and
whether it is a completed envelope, so a page chooses its turns and counts them
without opening a segment (`listTurnFacts`). Each turn's facts are JSKIT's for
the turn as `readTurn` returns it: the page roles it holds (system, user,
assistant) and whether it holds any message, its commentary and thinking
included. The character records every role and no rule, so an index any
release or the upgrade wrote reads the same facts (`turnFacts`;
`chatHistorySegmentsUpgrade.unit.test.js`, and JSKIT's storage contract in
`sessionConversationStorage.unit.test.js`). The message-id shards,
`ids-<bits>-<shard>.jsonl`, hold a `[messageId, turnId]` line for every message
id in history, split by the id's hash into shards that double, rebuilt once,
whenever they average more than 1,024 ids. The shards are kept because a message
id must be found absent from the whole chat, not only from its newest turns: an
application notice's id is derived from its problem, so the same id can come back
at any distance and is shown once per chat (`serviceAssistantPreparation.js`'s
`noticeOnce`), OpenCode and Codex recovery notices reuse their own ids the same
way, and admission, the Main chat message writer and Claude's delivery check an
id's existence several times for every message sent. Each lookup reads one shard,
about the same size at any chat length, and checks each hit against its turn, so
a line a stopped write left, or two lines for one id, never gives a wrong answer.
That read is the price of exact dedupe: a message in a chat with history makes
about four more system calls than one in a chat without it (one shard's open,
stat, read and close), the same at 200 turns as at 5,000
(`chatTranscriptLog.unit.test.js`).

The session store's transaction keeps JSKIT's own transaction over the current
turns and reads and writes a history turn through another JSKIT transaction over
the segment that holds it, so every turn has JSKIT's shape and rules wherever it
is kept; segments are read once per transaction and never cached after it. A
change to history writes its new files first, under names no published state
uses, then publishes the current file, which is the commit: a stop before it
leaves the chat as it was. Files that neither the new state nor the one before it
name are then removed, so a reader still on the state before finds its files; a
read that started two history changes ago, and finds a file its current file
names gone, starts once more from the newest current file, and only a second
such refusal reaches the caller (`chatHistorySegments.unit.test.js`).
A page, a turn count, a receipt, a status and a message therefore read the
current file, at most one segment and one shard, at 500 turns as at 12,000
(`chatHistoryBounds.unit.test.js`). The chat's revision is JSKIT's: one more with
each write that changes a turn, stamped on what it changed. It is the larger of
the header's and the current turns', and every write in one transaction, history
turns included, takes the same next one (`readRevision`). The turns changed after
a revision (`readChangesAfter`) are read from the current file and the segments
whose revision is above it, so an engine's send, an AI change and a delivery
check read what that engine missed, the same bounded bytes at 500 turns as at
12,000 (`chatChangeoverBounds.unit.test.js`); JSKIT's own storage and this one
agree on both for every transaction (`chatHistorySegments.unit.test.js`).
Release 12's chats (version 3) have no revisions in their history: this release
reads them, finding each segment's revision by reading it once per process,
and saves one as version 4 at its first write; `20261130-chat-history-revisions`
converts them all offline. Reading every turn stays correct and reads
the whole chat: `readConversationLog`; JSKIT's page by messages and its presentation filter, until
they choose turns from `listTurnFacts`; JSKIT's open of a conversation, which
marks a running turn interrupted; and its completion of a native Codex turn,
which looks for that turn's other rows. The paths above use none of them.
Messages, runtime metadata, tool receipts and per-turn attribution commit
together in one save, or a failed transaction leaves the previous record: a
failed append is cut off, and an append
a crash left unfinished (bytes after the last newline, or a last line that is not
JSON) is ignored by reads and cut off by the next save, as is a shard line a stop
left unfinished. Any earlier unreadable line refuses the chat. The application
retains attachment references, native message versions and integration setup
decisions; decisions remain separate application records. Every changed turn is
validated before it is written, and the replayed record as a whole when it is
read. The current file's parsed form is reused while the file's device, inode,
size and modification time are unchanged; the cache holds current files only, so
what it keeps follows their newest turns, not the chats' histories. It is bounded
by the bytes of the files it was read from (64 MiB; the chat read last stays even
when larger), not by a count, so ten busy sessions' chats stay parsed. Vibe64's
own appends prime that cache. When another writer appended to the same file (same
device and inode, grown past the kept part, still holding its last 256 bytes
where they were), only the appended bytes are read and parsed, onto a copy of the
kept record that validates the turns they change; any other change reads the file
whole (`chatTranscriptTail.unit.test.js`: 10 chats appended in turn parse each
once, then only their lines; an append costs its own size at 1 MB as at 20 MB). Readers that find
the same file identity not yet parsed (every page's first reads after a restart)
share its one read and parse (`chatTranscriptLog.unit.test.js`), and an append
refuses (`vibe64_conversation_storage_changed`) when the file changed after its
transaction read it. Read transactions answer message-ID existence from an index
of the current file's parsed record, and from one shard for history. The bound
main transcript also supplies `findSubmittedTurn`
and `readTurn`, so admission locates one conversation-log entry without reading
the whole log; rewound turns stay hidden from both, from `listTurnIds` and from
`listTurnFacts`, and their message ids still count as sent. Session reads reuse
unchanged agent-run records the same way.
Conversation Undo is not exposed in the UI, HTTP routes or action catalogue.
Historical rewind markers remain readable and are not erased by this removal.
The offline `20261003-conversation-undo-retirement` preflight inspects the same
session/archive inventory and blocks unfinished native Undo without changing
history. Those operations must finish on the previous release before activation.

The numbered offline `20261002-session-conversations` upgrade converts old message
files, attachment/turn metadata and rewind lists, including temporary, closing,
archived and prepared renewal histories. It backs up all original bytes before
publication and retries the prepared replacements. The numbered
`20261124-chat-transcript-log` upgrade then turns each resulting
`transcript.json` into a `transcript.jsonl` whose one snapshot line is the same
record, verified by reading it back, and only after the new one is published
replaces the old file with a note the previous release refuses to open, so that
release, put back after an apply that stopped part way, never shows a converted
chat empty; the next apply prepares again from what the chats then hold.
`20261129-chat-history-segments` then gives each chat its current file and
history, read back and compared with the whole record before anything is staged,
history's files published before the current file; the previous release refuses
the new current file, and this release refuses the previous one's.
`20261130-chat-history-revisions` then makes each release 12 current file
(version 3) version 4, with a new index holding each segment's revision.
Ordinary conversation reads require the upgrades instead of
converting old state. Nested transcript writes
share the mutation queue; AI changeover still compares content to preserve
corrections and missed history.

Session detail has its own query key, so a realtime detail refresh does not also
invalidate access, suggestions and renewal queries. The session-changed
publisher (`sessionRealtimeEvents.js`) owns which client reads a change
invalidates: its `clientRefresh` flags (`includeDetail`, `includeList`,
`includeAccess`, `includeOutputs`) narrow streaming and turn-activity reasons,
and an emitter's explicit flags win. The list, detail and AI-access readers only
read those flags, treating an unmentioned read as invalidated, and accept events
through the one project scope check, `vibe64SessionEventMatchesScope`, so lists
ignore events identified as belonging to another project.
A completed assistant block, whichever engine wrote it (`claude-stream-message`,
`codex-app-server-terminal-assistant-message`,
`opencode-server-assistant-message` and the other per-item reasons),
invalidates no read: the block reaches the session's viewers through their
conversation subscription, and the turn's end and its checkpoint read the
session. A turn's start (`claude-stream-turn-active`,
`codex-app-server-turn-active`, `opencode-server-turn-active`) writes only its
agent run, which the payload carries for the viewers' detail and the list's
turn activity, and reads only AI access, since a running turn steers. Claude
checkpoints its turn just before it writes the run idle, so
`claude-stream-turn-idle` is the last read of the finished turn's detail and
renewal (and access); it reads no list, which holds no agent run. A turn's
checkpoint (`session-turn-checkpoint-updated`) reads the detail and the list,
not AI access, which each engine's turn end reads. An update check
(`session-repository-checked`) carries its result for the repository status and
reads nothing, unless it moved the session's base, which the detail shows. A plan change
(`work-plan-changed`) reaches only the session's viewers and reads nothing: a
plan lives in the session's plans folder, which only the chat's plan view
reads, on this reason, with the payload's `planNotice`, and on a turn's
checkpoint (`session-turn-checkpoint-updated` or `-failed`), since its summary
counts the session's files changed since the plan was last brought up to date
(Update carries that record over, `carryPlanMarkOverUpdate`, so what Update brings
in from main never counts);
every plan write announces itself, a completed plan that cannot be archived
included, and no routing save changes the plan. A change of the plan's state
(entering Checking, waiting for the person, Pause or Resume, Done, or the record dropped by an archive or a
replacement: `recordPlanState` without a part, `dropsPlanState` in
`agentSessionCommand.js` and `serviceAgentConversations.js`, and
`assistantRoutingPlanFinish.js`) also publishes `plan-state-changed`, which reads
only the list (`LIST_ONLY`), since the list shows whether a session's plan is
Checking; a running check's part updates publish only `work-plan-changed`. Routing's saves
(`assistant-routing-changed`) reach only the viewers, no list. A main-chat save
changes only the routing request, which its change carries with the session
revision that holds it (the session store's `writeMetadataValue` answers that
revision; `assistantRoutingRecords.js`), and asks for no AI access: the main chat
shows the request from the change (`useVibe64MountedSessionData`) until a read
of the session at that revision or a later one holds it, so the save reads
neither the viewers' detail nor their renewal state, nor the conversation's goal
(`conversationGoalRealtimeShouldRefresh`). The delivery's switch of the
session's assistant, when it changes the assistant, announces itself
(`assistant-routing-changed` without a request) and reads the detail, renewal,
AI access and goal. A temporary chat's saves, whose request is its
conversation's, routing's goal operations, a chat notice and a save no revision
orders read the detail and AI access as before; a page still running an
earlier client reads its detail and renewal for each main-chat save. The message
accepted (`session-agent-message-accepted`) and a goal change (`claude-goal`,
`codex-goal`) keep the full refresh: the delivery's assistant switch and agent
settings reach the list and AI access with the first, and a goal's status
counts as an active run for AI access, renewal and the list. A typical turn (the
message accepted, five routing saves, plan usage at its start and end, the
engine's delivery, start, ten blocks and end, and the checkpoint) costs the
viewer's page 17 reads for Claude, 9 for Codex and 9 for OpenCode, 3 more when
its delivery switches the session's assistant, and another page with the
project open 3, 2 and 2, where it cost 65/7, 37/5 and 33/4 and, with routing's
saves reading the detail and access, 32, 24 and 24. A delivered Claude message
(`claude-stream-message-delivered`, once per message) still reads the detail,
whose renewal advice counts the turn it adds. A plan usage change
(`codex-plan-usage` on each account rate-limit notification, which reaches
every session observing that account's app-server, `claude-plan-usage` on each
rate limit event, `agent-plan-usage` at a turn's start and end) reaches only
the session's viewers and invalidates none of these reads: the chat's plan
usage display (`Vibe64AgentPlanUsage.vue`) reads its own usage on exactly
those reasons, and nothing else on a page shows usage.
([vibe64SessionChangeReads.vitest.js](../../../tests/client/vibe64SessionChangeReads.vitest.js)
counts the reads each change costs a viewer and a project page.)
A turn's checkpoint change (`session-turn-checkpoint-updated`) carries
`turnChangedPaths`, the source paths the turn changed since the session's previous
checkpoint, which the project summary keeps; it names none when Git cannot say
(a session's first checkpoint, whose parent is HEAD and so misses what the turn
committed, or more than 100 paths). A project page that shows what source files
hold reads again only when that list names one of its files, or names none
([vibe64ProjectSettingsRealtime.js](../../../src/lib/vibe64ProjectSettingsRealtime.js)).
The same publisher decides which pages a change reaches. A browser page
watches, over its realtime connection, each project it has open and each
session it shows, visible or in a background tab (`useVibe64ProjectWatch`:
the repository status registry watches the project, each session runtime host
its session). The `api`-only action `vibe64.sessions.project.watch`
(`projectWatch.js`, `repositoryUpdates.js`) authorizes the watch like any project action and joins the
connection to that project's or session's realtime room until the page leaves,
the scope ends or the connection drops; a reconnected page watches again. The
full `vibe64.session.changed` payload reaches only the session's room. Every
change except streamed work (assistant text, Claude messages, Codex and
OpenCode progress, output targets) also sends the project's room
`vibe64.session.summary.changed`: the session's identity, revision, status,
`clientRefresh` flags, reason, turn activity (`active` only) and the small
notices project pages show (repository check result or failure, canonical
commit, approval sender and id). The session list and its activity, archive
and renewal state, the repository status registry, Project settings, the
owner's approval notice and project message labels read summaries; the
session's own readers keep the full change. A change reaches the pages of the
project its publisher names, or else of the request's project. Work that
outlives its request names its session's project itself: Preview from the
project whose runtime holds the session (`outputTargetLaunchStart.js`), a browser
test from the project that registered the session's assistant commands
(`agentPreviewWorkerRegistry.js`). A change without a project reaches no page. The summary is a second publication of type `entity.summary`, so
server listeners of session changes match `entity.changed` and see each change
once. Of the session a publisher passes, a change's payload names only its
identity, revision and status, so work that publishes after it changed a
session (each step of a save or an update, a repository check, a pull request,
a message's admission, workspace setup) reads those alone, from the session's
manifest and status (`runtime.getSessionChange`, refused as a whole session's
read is), not the session's metadata, agent runs and background tasks: 0.5 ms
and 0.5 KB against 3.8 ms and 76 KB on a session open for two months. A
publisher whose listeners read more of the session (an engine's turn
publisher, whose provider usage reads the session's assistant selection) still
passes the whole session. Evidence:
`tests/server/sessionChangeReads.unit.test.js`. A change never carries the
conversation's live text or transcript patch
(`conversationStream`, `conversationLogPatch`): viewers receive both through
their conversation subscription, and a streamed delta (`assistant-stream`) is
not published as a session change at all. A completed turn reloads the
durable log from its idle reason and turn identity, not from a stream. Deleting a temporary Claude chat
removes its metadata record instead of accumulating empty files that every
session read would reopen.
Claude process restoration reads current saved session metadata, rather than a
snapshot retained by another conversation. Closing a temporary chat cannot later
recreate its deleted execution record during changeover or shutdown. Saved
processes still require verified stop evidence. A Claude entry retains its resolved
assistant selection for later cleanup, including when it originally read that
selection from session metadata. Moving Main to Codex or OpenCode cannot make
shutdown reinterpret the retained Claude process as the new engine. That
changeover also forgets the stopped Claude entries; returning Main to Claude
reopens its saved conversation.
Claude's named application storage adapter preserves its existing session
metadata and scoped receipt format. It supplies the original storage methods to
JSKIT's retained conversation owner and keeps the entry's serialized atomic-save
chain, renewal mutation rules and metadata-mirror ordering. Native entry state,
recovery and verified process/history retirement remain with JSKIT.

The shared conversation subscription overlays realtime upserts received during
each pending history request before publishing that response. Upserts
retain already delivered roles and progress messages, with stable message IDs
allowing corrections. Progress without a message ID uses its role and saved
timestamp, matching the transcript file identity; growing text replaces that
entry instead of appearing as multiple partial paragraphs. Later authoritative
reads remain authoritative replacements. Pending-read
overlays stay scoped to their conversation identity and are discarded when that
request finishes or fails.
An archived session has no live turn, stream or patches, so its history is a
separate read-only reader, `useArchivedVibe64ConversationHistory`: one saved
history read, Load older paging through the shared page helpers, and Reload.
It subscribes to no realtime events. `useVibe64ConversationLog` serves only the
supplied live binding.

Automatic thinking uses the selected curated model's declared default in both
native Codex terminals and app-server turns.

After a backend or native process restart, managed-control recovery reads the
thread's saved model provider and rebuilds its curated connection configuration
before resuming. This uses the normal thread-parameter and history-adapter
owners, preserving the provider without sending an inference request.

When a Codex provider changes, shutdown retains verified exit evidence. If a
server restart already removed the runtime record, managed hosts can prove the
exact previous execution owner's scope empty. A missing file by itself is never
accepted as proof. Runtime sharing and shutdown follow the provider's runtime,
so retaining a different provider does not skip the selected provider's cleanup.

The process-identity inspection and verified process-group shutdown implementation
now comes from JSKIT's execution facility. The shared native runtime validates
its metadata schema and provider before using that proof. Vibe64 supplies its
existing runtime marker names. The moved code still waits for transient identity ambiguity,
checks descendant groups and rechecks identity before each signal or escalation.
Registered executions continue to stop through Vibe64's execution gateway;
inspection cannot replace an unconfirmed managed stop with PID-only signalling.
JSKIT also owns the existing shared runtime coordinator, runtime lock and metadata
read/write implementation. The private descriptor's format and atomic publication
remain unchanged. Its module-level startup map serializes by runtime directory;
waiters recheck their own account and compatibility values. A timed-out liveness
probe remains suspect/reusable, and replacement requires proven retirement. The
same owner handles helper preparation, readiness, publication and failure cleanup.
Vibe64 prepares its attachment root before the lock, supplies scope and compatibility
facts, and performs account-generation checks through its credential owner. Its
execution gateway retains actor policy, runtime packs, resource profiles and
project/session attribution. Both the native provider and external runtime cleanup
operations call this JSKIT owner. The common driver now uses that same native
backend. Colleague supplies the established account/runtime host through its
existing common API. Main Codex, Claude and OpenCode commands enter
`createConversationRuntime` through their original session bindings. Send, receipt
inspection, Stop, status, supported goals, replacement and close reuse the existing native owner, process or account
runtime, transcript and `assistant_changeover` record. The existing Main binding
supplies their original common handle-opening operation and lazy stream read
from the authoritative session store. The session agent manager owns Main Send,
read, delivery inspection, Stop and supported goal dispatch. The provider facets
retain only original request/result representation, including Codex's error and
session projection and Claude's zero-argument Stop. The same manager dispatches
retained Temporary and Helper read, Start, Wait, Stop and Delete after their
original scope and native identity have been admitted. Native creation keeps its
pre-identity preparation. Logical histories, profile policy and successful-cleanup
binding removal stay with their existing owners. Main close also retires the
retained common handle through this manager before the original resource cleanup
fallback, preserving each engine's original close options. Empty Helper scopes
still close directly through their captured native owner. Actor/access, attachment
preparation, goal pins and product policy keep their original positions around
that shared dispatch. The Main binding also supplies Claude and OpenCode's ordered
application notification then canonical publication, resolving the current
namespace after the first awaited notification. Codex retains its application-only
native-goal filtering. Scoped identity adapters retain their original
normalization and separate histories. The server-only native
result representation preserves the original application response and exact
session snapshot; canonical events do not expose that snapshot. Vibe64 keeps
selection, actor/access policy, Genesis and Git admission, attachment storage
and broad session cleanup. Claude retains its one provider entry, original receipt
writer and unbounded main-turn completion. An explicit Claude state read still
selects its native identity without starting a process; opening the common handle
alone does neither. Its raw native goal commands preserve their original authored
messages and exact stale-goal checks. Canonical Claude goal commands now use that
same owner and literal `/goal` sender, adopting the original saved receipt without
changing chat delivery cursors or adding a goal journal. The invocation queue is
released before acknowledgement so Stop remains available. Vibe64 applies its
existing goal pin and display policy to the exact native result before canonical
projection. Canonical Codex goals use the same per-invocation policy after the
original namespace admission releases. They retain native control semantics,
without authored message rows. A passive unavailable result rejects canonical
read without clearing the saved goal pin; raw reads retain their original status.
Status reads cannot reactivate a completed pin or attach another objective's
status to it while a new goal awaits acknowledgement. Accepted Set/Resume owns
replacing or reactivating that pin, including when the assistant changes.
A pin (`assistant_routing_goal`) ends when a read shows its native goal is
over: no native goal makes it `complete`; a native goal with another objective
replaced it, `cancelled`, unless a Set still waits for its pin (an active goal
intent with `pending`); an engine with no goals (`unsupported`) can never
finish it, `cancelled`. A failed read leaves it as it is. `pinnedGoalStatus`
(`serviceGoals.js`) is that rule, and `applyAgentGoalReadResult` writes it and
publishes `assistant-routing-changed`. Zap and native replacement
(`serviceAgentConversations.js`) settle the pin from their own goal read first
and refuse "Finish the routed goal first." only for a pin still live after it;
a read that failed refuses "The goal couldn't be read: …". Before 16 Dec 2026
a pin whose native goal was replaced stayed active, so Zap refused while the
chat showed no goal (support case #89). Tests: `routedGoalPin.unit.test.js`,
`vibe64TerminalSessionWorkAdmission.unit.test.js`.
The Main browser facade now routes canonical goal reads and updates through
internal terminal actions and this same service policy. Those actions use the
shared goal input validator and resolve the actor and project afresh; callers
cannot select a native result representation or provide native goal tuples.
The mounted goal panel uses the retained binding's goal read and command owner.
Its canonical read includes the exact same-read target and declared capabilities,
plus Vibe64's plain objective and pinned selection. The panel retains Auto policy,
capability-driven controls and full-objective preview without a separate goal
cache, poll or POST. Claude and Codex share JSKIT's goal control, keyed to the
existing project/session/actor scope so late admission cannot clear a new draft.
Its red light and chip clock show only while canonical working state reports
work on an active goal; an active goal with nothing working on it reads **Goal
not running**. The clock is native running time: Codex's `timeUsedSeconds`, and
for Claude JSKIT's history sum of the time up to each frame Claude saved itself,
never the wait before an authored message (between turns, paused, or across a
restart), carried across Resume, restart recovery's resend, the clear that
suspends a paused goal, and compaction. The control adds the time since that
sample only while working, from the later of the sample and the turn start it
saw. Recovery controls precede
long objective and blocker text. Standalone common goal delivery is unchanged.
A native-history duplicate with no authored application row retains its exact
native result; canonical callers receive an explicit missing-receipt error instead
of an invented transcript row. Main's supplied browser binding consumes the same
canonical commands for Codex, Claude and OpenCode. JSKIT owns page normalization,
merge, queries and retained delivery; Vibe64 keeps the mounted product presentation.
Temporary uses the same supplied binding through its logical conversation facade.
Renewal invokes the prepared native owners inside its original application
transaction; hidden successor seeding does not open or publish ordinary Main state.

JSKIT also owns the original provider inventory, acquisition tracking, lifecycle
queue, account invalidation and shared recovery sequence. Both consumers acquire
their native providers from it. Inventory and invalidation use the workspace's
runtime root and the selected account; shared fallback recovery uses the exact
runtime directory. That root comes from the server's env (`VIBE64_AGENT_RUNTIME_DIR`,
else `$XDG_RUNTIME_DIR/vibe64/agent-providers`; a host whose `/run` cannot start
programs names a folder on disk, and its exec helper's settings name the same
place, `VIBE64_AGENT_RUNTIME_ROOT`, as `<root>/<workspace>`, or the helper refuses
the provider's folders), and every Codex runtime
directory sits below it: the Codex runtime host adds it to the provider options as
`runtimeRoot`, because a provider's own env is its child's curated env. Vibe64 retains session barriers, stopped-state persistence,
publication and Helper cleanup. Colleague's common runtime persists its native
barrier through the same conversation storage contract. Both host bindings supply
the existing Genesis hook environment, so their shared server has one consistent
configuration. Lifecycle work retains the original owner-local FIFO and shutdown
task tracking. Its shared critical sections serialize only the same exact native
runtime directory, so a held catalogue request in another owner and runtime does
not delay acquisition or cached release here. Catalogue and saved-proof
preparation remain tracked before their runtime key is known. Account filtering,
participant checks and durable invalidation barriers retain the existing owners.
A runtime lock still protects native startup/retirement and exact metadata; it is
not a cross-process observer registry.

The native connection/thread provider also lives in JSKIT. Vibe64's subclass only
supplies these host facilities and its existing diagnostic/error labels. The moved
methods retain helper-account activation and refresh, bounded native inventories,
control recovery, goals, hook trust and exact command interruption. The
native credential parser and invalidation detector come from JSKIT; Vibe64 owns
login generations, access and reconnect markers. JSKIT's bounded native export
stream awaits the preservation sink and verifies the native revision; the editor
still authorizes retirement and owns its preserved archive.

An archived attachment whose payload has been removed returns a Gone response.
Its preview keeps the filename and explains that chat text and the attachment
description remain, with no broken Download action. The host owns expiry policy.

The application attachment owner rechecks the session inside upload admission.
It preserves the original closing reason in its refusal, including archive or
delete, with the same 409 status and code and no created file. The shared runtime
does not own this session lifecycle policy.

Saved composer attachments use the same visible queue as new uploads. The composer
combines saved receipts with its pending upload queue, retains completed uploads
when a saved view closes, and still cancels unfinished uploads. Restored files count
against the normal attachment limit; additions and removals keep numbered text
references consistent. Main chat's send takes its receipts out of the saved draft
with its words, so no composer removal can delete a file a pending, failed or
uncertain message uses; they return only where its words return (a refusal
before the chat keeps the message, a rejected Steer, Stop during routing, Edit).
Temporary chats and an AI task's chat clear only accepted receipts.


The shared transcript package owns the original page/merge helpers, turn and
message normalization, and incremental saved-turn patch merging. Vibe64 supplies
its attachment display policy and integration-setup presentation. The same patch
owner preserves delivered user rows and saved progress during a history request.
The supplied Main subscription owns native transcript updates and reconnect;
product-only invalidations reload that same subscription through the application
binding.


The coding-agent instruction owner supplies the current session-summary and
browser-readiness entry points before application work. The session summary
uses the existing authenticated broker and scoped session-control capability;
it reads current resource readiness and declared setup without a new message
injection lane, secret values or preparation side effects. Re-reading after
resource edits refreshes facts without restarting the native conversation.

## Main-chat approval queue

Main chat runs on the owner's setup. `sessions.sendAgentMessage` intercepts a
request whose `vibe64User` is not the owner, outside that person's own practice
project (`currentRequestIsPracticeProject`), before any dispatch and enqueues it
in session metadata `main_chat_approvals` (`schemaVersion` 1), written only in
`mutateSession` with per-entry revisions. Project messages and internal sends
carry no person and are never queued. An entry moves `waiting` -> `sending` ->
`sent`, or to `declined` / `withdrawn`; a failed send returns to `waiting` with
its error. A client `messageId` becomes the entry id, so a retried enqueue is
idempotent; five waiting entries per sender, 200 kept, attachments refused.

Approve calls the ordinary `sendAgentMessage` as the owner with the owner's
browser authority, a stable `messageId` `approval_<id>_<revision>` and
`turnMetadata.sender`. It passes no submission kind: routing steers a running
turn or starts a request at delivery time, so no separate decision races the
turn. Routing keeps `sender` in turn metadata and the log shows
"{sender} · approved by {owner}" under the delivered message.
The approved delivery is held like the owner's own send (`heldMessages`, keyed
by that `messageId`): an approval whose delivery waits, for the workspace
preparation for example, answers `status: "sending"` with `waitingFor`, the
entry stays `sending`, and the delivery records `sent` or `waiting` with its
error when it ends. Approving again meanwhile joins that delivery; an edit
while it is sending is still refused.

`GET /sessions/:id/main-chat-approvals` returns the entries with the viewer's
role, `practice` and the owner's name; pages read them only there, and the
session list and a session's read leave the metadata record out
(`genesis/program/sessions/workspaces.md`). In a member's lesson (`practice`) the
composer sends directly and names the team AI it runs on. Edit, withdraw (sender), approve and decline (owner)
are human-only actions without assistant tools. Every change publishes a
session change with a `main-chat-approval-*` reason and a project change;
`listWorkspaceProjects` adds `approvalsWaiting` through the registered approval
count reader. The client reader `useVibe64MainChatApprovals` drives the member
composer (Send for approval), the `Vibe64MainChatApprovals` stack or phone
sheet, the owner's header chip, title count and Review snackbar. Review opens the
reviewed chat, and that chat's own session host reveals its messages once it is
shown and its queue read, whichever host showed the snackbar.

## Sources

- `src/lib/vibe64SessionChecks.js`
- `src/components/studio/Vibe64StreamTerminal.vue`
- `packages/vibe64-terminals/src/server/steerReplies.js`
- `packages/vibe64-terminals/src/server/agentReplyCommand.js`
- `src/lib/vibe64SteerReplies.js`
- `src/components/studio/vibe64-session/Vibe64SteerReplyNote.vue`
- `tests/server/steerReplies.unit.test.js`
- `tests/client/vibe64SteerReplies.vitest.js`
- `packages/vibe64-sessions/src/server/mainChatApprovals.js`
- `packages/vibe64-sessions/src/server/heldMessages.js`
- `packages/vibe64-sessions/src/server/conversationSize.js`
- `tests/server/conversationSizeLimit.unit.test.js`
- `packages/vibe64-terminals/src/server/passConversationZap.js`
- `tests/server/passConversationZap.unit.test.js`
- `packages/vibe64-sessions/src/server/heldMessageRecords.js`
- `src/lib/vibe64HeldMessage.js`
- `src/composables/useVibe64MainChatApprovals.js`
- `src/components/studio/vibe64-session/Vibe64MainChatApprovals.vue`
- `tests/server/mainChatApprovals.unit.test.js`
- `tests/client/vibe64MainChatApprovals.vitest.js`

- `packages/vibe64-sessions/src/server/sessionActions.js`
- `tests/server/vibe64ConversationActionDispatch.unit.test.js`

- `packages/vibe64-terminals/src/server/projectMessage.js`
- `packages/vibe64-terminals/src/server/projectPlanQueue.js`
- `packages/vibe64-terminals/src/server/sessionSystemTurn.js`

- `tests/server/agentSessionCommand.unit.test.js`

- `tests/client/useVibe64AssistantAccessCache.vitest.js`

- `tests/client/useVibe64AssistantAccess.vitest.js`

- `tests/client/useVibe64MountedSessionData.vitest.js`

- `tests/client/useVibe64ConversationRuntime.vitest.js`

- `src/lib/vibe64SessionRequestConfig.js`

- `src/composables/useVibe64AssistantAccess.js`

- `src/composables/useVibe64ConversationRuntime.js`

- `src/components/StudioAppShellLayout.vue`
- `src/composables/useVibe64SessionSelection.js`
- `src/composables/useStoredSelection.js`

- `src/lib/vibe64ThinkingPresentation.js`
- `src/lib/vibe64BackgroundWorkLabel.js`
- `packages/vibe64-runtime/src/shared/assistantLabels.js`
- `tests/client/vibe64ThinkingPresentation.vitest.js`
- `tests/fixtures/claudeSummarizedThinking.js`
- `src/lib/vibe64ChatDelivery.js`
- `src/components/studio/vibe64-session/Vibe64ConversationStatus.vue`

- `packages/vibe64-core/src/server/actionContext.js`

- `packages/vibe64-genesis/src/server/hostContextRegistry.js`

- `packages/vibe64-terminals/src/server/assistantRouting.js`
- `packages/vibe64-terminals/src/server/assistantRoutingRequests.js`
- `packages/vibe64-terminals/src/server/assistantRoutingAdmission.js`
- `packages/vibe64-terminals/src/server/assistantRoutingContinue.js`
- `packages/vibe64-terminals/src/server/assistantRoutingPlanFinish.js`
- `packages/vibe64-terminals/src/server/assistantRoutingPlanQueue.js`
- `packages/vibe64-terminals/src/server/assistantRoutingDecisions.js`
- `packages/vibe64-terminals/src/server/assistantRoutingDelivery.js`
- `packages/vibe64-terminals/src/server/assistantRoutingCancellation.js`
- `packages/vibe64-terminals/src/server/assistantRoutingOutcomes.js`
- `packages/vibe64-terminals/src/server/assistantRoutingInterruptions.js`
- `packages/vibe64-terminals/src/server/assistantRoutingHandoffs.js`
- `packages/vibe64-terminals/src/server/planSourceChanges.js`
- `packages/vibe64-terminals/src/server/planReviewOnlyUpgrade.js`
- `packages/vibe64-core/src/server/stateUpgrades/20261205-plan-review-only.js`
- `packages/vibe64-terminals/src/server/requestsNeverWaitUpgrade.js`
- `packages/vibe64-core/src/server/stateUpgrades/20261211-requests-never-wait.js`
- `packages/vibe64-terminals/src/server/planOnFlagUpgrade.js`
- `packages/vibe64-core/src/server/stateUpgrades/20261215-plan-on-flag.js`
- `packages/vibe64-terminals/src/server/afterPlanBase.js`
- `packages/vibe64-terminals/src/server/afterPlanPassesUpgrade.js`
- `packages/vibe64-core/src/server/stateUpgrades/20261114-after-plan-passes.js`
- `packages/vibe64-terminals/src/server/assistantRoutingGoals.js`
- `packages/vibe64-terminals/src/server/serviceAgentConversations.js`
- `tests/server/conversationReplacementLock.unit.test.js`
- `packages/vibe64-terminals/src/server/assistantWorkPlan.js`
- `packages/vibe64-terminals/src/server/assistantWorkPlanFiles.js`
- `packages/vibe64-terminals/src/server/assistantWorkPlanCleanup.js`
- `packages/vibe64-terminals/src/server/workPlanQueue.js`
- `packages/vibe64-terminals/src/server/serviceWorkPlanQueue.js`
- `packages/vibe64-terminals/src/server/assistantWorkPlanAgentWrites.js`
- `packages/vibe64-terminals/src/server/assistantWorkPlanProofs.js`
- `packages/vibe64-terminals/src/server/assistantWorkPlanInstructions.js`
- `packages/vibe64-terminals/src/server/planLeftovers.js`
- `packages/vibe64-terminals/src/server/passLedger.js`
- `packages/vibe64-terminals/src/server/passLedgerReads.js`
- `packages/vibe64-terminals/src/server/readCoverage/readCoverage.js`
- `packages/vibe64-terminals/src/server/readCoverage/readCoverageReads.js`
- `packages/vibe64-terminals/src/server/readCoverage/sessionReadCoverage.js`
- `packages/vibe64-terminals/src/server/readCoverage/agentCoverageCommand.js`
- `packages/vibe64-terminals/src/server/passLedgerCommands.js`
- `packages/vibe64-terminals/src/server/passLedgerDone.js`
- `packages/vibe64-terminals/src/server/passLedgerMoveUpgrade.js`
- `packages/vibe64-core/src/server/stateUpgrades/20261224-pass-ledgers.js`
- `packages/vibe64-terminals/src/server/readCoverage/sourceGit.js`
- `packages/vibe64-terminals/src/server/passLedgerStart.js`
- `packages/vibe64-terminals/src/server/passLedgerRules.js`
- `packages/vibe64-terminals/src/server/passRunPage.js`
- `packages/vibe64-terminals/src/server/masterPassRecord.js`
- `packages/vibe64-terminals/src/server/personActs.js`
- `packages/vibe64-terminals/src/server/serviceSessionRecords.js`
- `packages/vibe64-terminals/src/server/assistantRoutingRecords.js`
- `tests/server/assistantRoutingInterruptions.test.js`
- `packages/vibe64-terminals/src/server/assistantPlanProgressUpgrade.js`
- `packages/vibe64-core/src/server/stateUpgrades/20261008-plan-progress.js`
- `packages/vibe64-core/src/server/stateUpgrades/20261010-assistant-workflow.js`
- `packages/vibe64-terminals/src/shared/assistantWorkPlan.js`
- `packages/vibe64-terminals/src/server/agentPlanCommand.js`
- `packages/vibe64-core/src/server/commandInput.js`
- `packages/vibe64-terminals/src/server/assistantPlanUpgrade.js`
- `src/components/studio/vibe64-session/Vibe64WorkPlan.vue`
- `src/components/studio/vibe64-session/Vibe64WorkPlanQueue.vue`
- `src/components/studio/vibe64-session/Vibe64WorkPlanSections.vue`
- `packages/vibe64-terminals/src/server/terminalActions.js`
- `packages/vibe64-terminals/src/server/mainGoalControl.js`
- `packages/vibe64-terminals/src/server/mainTurnAuthority.js`
- `packages/vibe64-terminals/src/server/registerRoutes.js`
- `packages/vibe64-terminals/src/server/planPasses.js`
- `packages/vibe64-terminals/src/server/passesInPlansUpgrade.js`
- `packages/vibe64-core/src/server/stateUpgrades/20261123-passes-in-plans.js`
- `tests/server/assistantPlanLifecycle.test.js`
- `tests/server/assistantPlanReviewOnly.test.js`
- `tests/server/planReviewOnlyUpgrade.unit.test.js`

- `tests/server/assistantPlanImplementation.test.js`
- `tests/server/assistantPlanWholeChecks.test.js`
- `packages/vibe64-terminals/src/server/assistantRoutingPlanChecks.js`
- `packages/vibe64-terminals/src/shared/planState.js`
- `packages/vibe64-terminals/src/server/hostChecks.js`
- `packages/vibe64-terminals/src/server/planItemChecks.js`
- `packages/vibe64-terminals/src/server/planCheckCopies.js`
- `tests/server/assistantPlanMachine.test.js`
- `tests/server/planStatusLine.unit.test.js`
- `tests/server/assistantNextStep.unit.test.js`
- `tests/server/afterPlanPassesUpgrade.unit.test.js`
- `tests/server/passesInPlansUpgrade.unit.test.js`
- `tests/client/vibe64WorkPlan.vitest.js`
- `tests/server/vibe64PromptHintsApi.unit.test.js`
- `packages/vibe64-runtime/src/shared/assistantRouting.js`
- `packages/vibe64-terminals/src/shared/assistantNextStep.js`
- `packages/vibe64-runtime/src/shared/assistantWholeChecks.js`
- `packages/vibe64-runtime/src/shared/assistantWorkflowUpgrade.js`
- `packages/vibe64-runtime/src/shared/assistantExplicitTask.js`
- `packages/vibe64-runtime/src/shared/assistantFinishing.js`
- `packages/vibe64-runtime/src/shared/assistantRoutingAssignments.js`
- `packages/vibe64-runtime/src/server/codexAppServerProcess.js`
- `tests/server/codexHistoryAdapter.unit.test.js`
- `tests/server/codexProviderSwitch.test.js`
- `src/components/studio/vibe64-session/Vibe64ChatModeControls.vue`

- `src/App.vue`
- `src/composables/useVibe64InAppLinks.js`
- `tests/server/inAppLinks.unit.test.js`
- `src/components/studio/vibe64-session/Vibe64AgentPlanUsage.vue`
- `packages/vibe64-terminals/src/server/agent/providers/claudeConversationHost.js`
- `packages/vibe64-terminals/src/server/claudeConversationStorage.js`
- `packages/vibe64-terminals/src/server/claudeConversationEnvironment.js`
- `packages/vibe64-terminals/src/server/settledSessionGuidance.js`
- `packages/vibe64-terminals/src/server/claudeConversationEvents.js`
- `packages/vibe64-terminals/src/server/quietWaitWatchdog.js`
- `src/lib/vibe64AgentTurnRealtimeOverlay.js`
- `tests/server/quietWaitWatchdog.unit.test.js`
- `tests/client/vibe64AgentTurnRealtimeOverlay.vitest.js`
- `packages/vibe64-terminals/src/server/claudeConversationAccounts.js`
- `packages/vibe64-terminals/src/server/claudeCodeProcess.js`
- `packages/vibe64-execution/src/server/conversationExecution.js`
- `packages/vibe64-execution/src/server/engines/stdioBridge.js`

- `packages/vibe64-core/src/server/sessionRealtimeEvents.js`
- `tests/server/sessionChangeReads.unit.test.js`
- `packages/vibe64-sessions/src/server/projectWatch.js`
- `packages/vibe64-sessions/src/server/repositoryUpdates.js`
- `packages/vibe64-sessions/src/shared/projectWatch.js`
- `src/composables/useVibe64ProjectWatch.js`



- `packages/vibe64-sessions/src/server/inputSchemas.js`
- `packages/vibe64-sessions/src/server/registerRoutes.js`
- `packages/vibe64-sessions/src/server/sessionMessages.js`
- `packages/vibe64-sessions/src/server/sessionAssistant.js`
- `packages/vibe64-runtime/src/server/sessionStore.js`
- `packages/vibe64-runtime/src/server/sessionConversationStore.js`
- `packages/vibe64-runtime/src/shared/conversationAttachments.js`
- `packages/vibe64-runtime/src/shared/assistantSelection.js`
- `packages/vibe64-runtime/src/shared/agentSettings.js`
- `packages/vibe64-runtime/src/shared/promptHints.js`
- `packages/vibe64-runtime/src/server/codexAppServerAgent.js`
- `packages/vibe64-runtime/src/server/codexAppServerSessionBridge.js`
- `packages/vibe64-runtime/src/server/minimumCodexVersion.js`
- `packages/vibe64-genesis/src/server/index.js`
- `packages/vibe64-genesis/src/server/promptContext.js`
- `packages/vibe64-runtime/src/server/agentSessionCommandHook.js`
- `packages/vibe64-execution/src/host/execHelper.js`
- `packages/vibe64-execution/src/host/commandEnvironment.js`
- `packages/vibe64-execution/src/server/request.js`
- `packages/vibe64-execution/src/server/runVibe64Command.js`
- `packages/vibe64-execution/src/server/engines/helperClient.js`
- `packages/vibe64-execution/src/server/engines/capture.js`
- `packages/vibe64-execution/src/server/engines/captureProcess.js`
- `packages/vibe64-execution/src/server/result.js`
- `packages/vibe64-terminals/src/server/codexGitCommand.js`
- `packages/vibe64-terminals/src/server/codexGitCommandOperations.js`
- `packages/vibe64-terminals/src/server/gitInvocation.js`
- `packages/vibe64-terminals/src/server/codexGitCommandPlaces.js`
- `packages/vibe64-terminals/src/server/codexGitCommandToken.js`
- `packages/vibe64-terminals/src/server/codexGitCommandLocal.js`
- `packages/vibe64-terminals/src/server/codexGitCommandIdentity.js`
- `packages/vibe64-terminals/src/server/gitPushCheck.js`
- `packages/vibe64-terminals/src/server/gitPushCheckHooks/pre-push`
- `packages/vibe64-terminals/src/server/codexGitCommandWrappers.js`
- `packages/vibe64-terminals/src/server/codexGitCommandClient.c`
- `packages/vibe64-terminals/src/server/githubTokenGit.js`
- `packages/vibe64-terminals/src/server/unixJsonCommand.js`
- `packages/vibe64-execution/src/server/sessionPeer.js`
- `packages/vibe64-terminals/src/server/agentPreviewCommand.js`
- `packages/vibe64-terminals/src/server/agentPreviewWorkerRegistry.js`
- `packages/vibe64-terminals/src/server/agentPreviewBrowserTests.js`
- `packages/vibe64-terminals/src/server/agentPreviewBrowserWorker.js`
- `packages/vibe64-terminals/src/server/agentEnvCommand.js`
- `packages/vibe64-terminals/src/server/agentEnvCommandText.js`
- `packages/vibe64-terminals/src/server/agentDatabaseCommand.js`
- `packages/vibe64-execution/src/server/runtime/agentPreviewWrapperSource.js`
- `packages/vibe64-terminals/src/server/agentCommandEnvironment.js`
- `packages/vibe64-terminals/src/server/agentHelperCommand.js`
- `packages/vibe64-terminals/src/server/agentSessionCommand.js`
- `packages/vibe64-terminals/src/server/agentSessionCommandRun.js`
- `packages/vibe64-terminals/src/server/agentCommandProjectBinding.js`
- `packages/vibe64-terminals/src/server/conversationActor.js`
- `packages/vibe64-terminals/src/server/agent/providers/opencodeSessionAgentProvider.js`
- `packages/vibe64-terminals/src/server/agent/providers/codexSessionAgentProvider.js`
- `packages/vibe64-terminals/src/server/agent/providers/codexAttachmentDelivery.js`
- `packages/vibe64-terminals/src/server/codexConversationStorage.js`
- `packages/vibe64-terminals/src/server/codexConversationPreparation.js`
- `packages/vibe64-terminals/src/server/codexScopedConversationPreparation.js`
- `packages/vibe64-terminals/src/server/codexLifecyclePreparation.js`
- `packages/vibe64-terminals/src/server/codexRuntimeHost.js`
- `packages/vibe64-terminals/src/server/sessionRenewalReceipts.js`
- `packages/vibe64-terminals/src/server/openCodeSessionRenewal.js`
- `packages/vibe64-terminals/src/server/sessionRenewalHandover.js`
- `packages/vibe64-terminals/src/server/codexSessionProviderHost.js`
- `packages/vibe64-terminals/src/server/codexHelperPreparation.js`
- `packages/vibe64-terminals/src/server/codexSessionEnvironment.js`
- `packages/vibe64-terminals/src/server/codexAccountPreparation.js`
- `packages/vibe64-terminals/src/server/codexAssistantCatalog.js`
- `packages/vibe64-terminals/src/server/codexTerminalAccess.js`
- `packages/vibe64-terminals/src/server/codexInteractiveTerminals.js`
- `packages/vibe64-terminals/src/server/codexStartupHealth.js`
- `packages/vibe64-terminals/src/server/terminalShared.js`
- `packages/vibe64-execution/src/server/engines/terminalSessions.js`
- `packages/vibe64-execution/src/server/engines/terminalSessionClosing.js`
- `packages/vibe64-execution/src/server/engines/terminalSessionRegistry.js`
- `packages/vibe64-terminals/src/server/codexTurnOutcomeNotice.js`
- `packages/vibe64-terminals/src/server/agent/providers/opencodeAssistantCatalog.js`
- `packages/vibe64-terminals/src/server/opencodeServerProcess.js`
- `packages/vibe64-terminals/src/server/openCodeHostPreparation.js`
- `packages/vibe64-genesis/bin/genesis`
- `packages/vibe64-terminals/src/server/opencodeSessionEnvironmentPlugin.js`
- `packages/vibe64-terminals/src/server/openCodeScopedPreparation.js`
- `packages/vibe64-terminals/src/server/openCodeInteractiveTerminals.js`
- `packages/vibe64-terminals/src/server/openCodeLifecyclePreparation.js`
- `packages/vibe64-terminals/src/server/openCodeConversationAccounts.js`
- `packages/vibe64-terminals/src/server/openCodeConversationEvents.js`
- `packages/vibe64-terminals/src/server/openCodeConversationPresentation.js`
- `packages/vibe64-terminals/src/server/openCodeConversationStorage.js`
- `tests/server/opencodeReasoningSummaries.unit.test.js`
- `packages/vibe64-terminals/src/server/service.js`
- `packages/vibe64-terminals/src/server/serviceAgentProviders.js`
- `packages/vibe64-terminals/src/server/serviceTurnPublication.js`
- `packages/vibe64-terminals/src/server/serviceAssistant.js`
- `packages/vibe64-terminals/src/server/serviceAssistantContext.js`
- `packages/vibe64-terminals/src/server/serviceMainConversationHost.js`
- `packages/vibe64-terminals/src/server/serviceGoals.js`
- `packages/vibe64-terminals/src/server/serviceGoalRecovery.js`
- `packages/vibe64-terminals/src/server/serviceGoalInterruptions.js`
- `packages/vibe64-terminals/src/server/serviceGoalAccountWait.js`
- `packages/vibe64-terminals/src/server/serviceTurnRecovery.js`
- `packages/vibe64-terminals/src/server/serviceGoalsAfterAccountSet.js`
- `packages/vibe64-terminals/src/server/turnInterruptions.js`
- `packages/vibe64-terminals/src/shared/turnInterruptionText.js`
- `packages/vibe64-terminals/src/shared/sentenceText.js`
- `src/components/studio/vibe64-session/Vibe64TurnInterruption.vue`
- `tests/server/turnInterruptions.unit.test.js`
- `tests/server/assistantRoutingTurnResume.unit.test.js`
- `tests/server/turnResumeAfterKill.integration.test.js`
- `packages/vibe64-terminals/src/server/serviceGoalLimitReset.js`
- `packages/vibe64-terminals/src/server/serviceGoalChatContinuation.js`
- `tests/server/claudeGoalRestart.unit.test.js`
- `tests/server/claudeGoalRestartControls.unit.test.js`
- `tests/server/claudeGoalUsageLimit.unit.test.js`
- `tests/server/claudeGoalAccountSet.unit.test.js`
- `packages/vibe64-terminals/src/server/codexSessionRegistration.js`
- `packages/vibe64-terminals/src/server/openCodeSessionRegistration.js`
- `packages/vibe64-terminals/src/server/mainConversationBinding.js`
- `packages/vibe64-terminals/src/server/mainConversationContext.js`
- `packages/vibe64-terminals/src/server/mainConversationMessages.js`
- `packages/vibe64-terminals/src/server/nativeConversationRetirement.js`
- Main: `packages/vibe64-terminals/src/server/agent/sessionAgentManager.js`
- `packages/vibe64-terminals/src/server/agent/sessionAgentProviderCalls.js`
- `packages/vibe64-terminals/src/server/agent/sessionAgentConversationOperations.js`
- `packages/vibe64-terminals/src/server/agent/sessionAgentGoals.js`
- `packages/vibe64-terminals/src/server/agent/sessionAgentLifecycle.js`
- `packages/vibe64-terminals/src/server/temporaryConversationRecords.js`
- `packages/vibe64-terminals/src/server/temporaryConversationTurns.js`
- `packages/vibe64-terminals/src/server/projectExecutionEnv.js`
- `packages/vibe64-sessions/src/server/mainBrowserConversations.js`
- `packages/vibe64-sessions/src/server/mainConversationAuthority.js`
- `packages/vibe64-sessions/src/server/Vibe64ConversationsFeature.js`
- `packages/vibe64-sessions/src/server/conversationHost.js`
- `packages/vibe64-sessions/src/server/conversationTransportSchema.js`
- `packages/vibe64-sessions/src/shared/conversationIdentity.js`
- `packages/vibe64-terminals/src/server/providerUsage.js`
- `packages/vibe64-terminals/src/server/assistantChangeover.js`
- `packages/vibe64-terminals/src/server/sessionAttachments.js`
- `packages/vibe64-terminals/src/server/sessionPromptHints.js`
- `packages/vibe64-terminals/src/server/promptHintRequests.js`
- `packages/vibe64-terminals/src/server/promptHintJobs.js`
- `packages/vibe64-terminals/src/server/promptHintContext.js`
- `packages/vibe64-terminals/src/server/promptHintState.js`
- `packages/vibe64-terminals/src/server/promptHintRules.js`
- `packages/vibe64-terminals/src/server/promptHintGenesisFiles.js`
- `packages/vibe64-terminals/src/server/assistantHelperTurn.js`
- `src/composables/useVibe64AssistantCatalog.js`
- `src/composables/useVibe64AutopilotView.js`
- `src/composables/useVibe64AgentTurnState.js`
- `src/composables/useVibe64AutopilotChatPane.js`
- `src/composables/useVibe64MainChatDelivery.js`
- `src/composables/useVibe64PreviewAttachmentState.js`
- `src/composables/useVibe64OpenCodeProgress.js`
- `src/lib/vibe64AutopilotViewProps.js`
- `src/composables/useVibe64ConversationLog.js`
- `src/composables/useArchivedVibe64ConversationHistory.js`
- `src/composables/useVibe64MountedSessionData.js`
- `src/composables/useVibe64SessionRuntimeHost.js`
- `src/composables/useVibe64PromptHints.js`
- `src/composables/useVibe64MainChatPromptHints.js`
- `src/composables/useAgentTerminalAttachments.js`
- `src/components/studio/Vibe64CodexSession.vue`
- `src/composables/useCodexTerminalSession.js`
- `src/composables/useCodexTerminalLifecycle.js`
- `src/composables/useCodexTerminalPresentation.js`
- `src/components/studio/Vibe64InteractiveTerminal.vue`
- `src/components/studio/Vibe64NativeAgentSession.vue`
- `src/composables/useNativeAgentTerminalSession.js`
- `src/components/studio/Vibe64AgentTerminalStartPanel.vue`
- `src/components/studio/Vibe64AgentTerminalDropOverlay.vue`
- `src/composables/useVibe64AgentTerminalDisplay.js`
- `src/composables/useVibe64Terminal.js`
- `src/composables/useVibe64TerminalConnection.js`
- `src/composables/useVibe64TerminalDisplay.js`
- `src/composables/useVibe64TerminalLifecycle.js`
- `src/components/studio/vibe64-session/Vibe64AutopilotPromptTextarea.vue`
- `src/composables/useVibe64PromptAttachments.js`
- `src/components/studio/vibe64-session/Vibe64AutopilotView.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotActivity.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotChat.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotDialogs.vue`
- `src/components/studio/vibe64-session/Vibe64NextStep.vue`
- `tests/client/vibe64NextStep.vitest.js`
- `tests/client/vibe64OneContinue.vitest.js`
- `tests/e2e/plan-waiting.spec.ts`
- `src/components/studio/vibe64-session/Vibe64ConversationLog.vue`
- `src/lib/vibe64ConversationPresentation.js`
- `src/composables/useVibe64ConversationVoice.js`
- `src/components/studio/vibe64-session/Vibe64ConversationAttachments.vue`
- `src/components/studio/vibe64-session/Vibe64AttachmentDialog.vue`
- `tests/client/vibe64AttachmentDialog.vitest.js`
- `src/components/studio/vibe64-session/Vibe64SessionAssistantMenu.vue`
- `src/composables/useVibe64SessionAssistantChoice.js`
- `src/composables/useVibe64SessionAssistantApply.js`
- `src/components/studio/vibe64-session/Vibe64SessionRuntimeHost.vue`
- `src/lib/vibe64AssistantHost.js`
- `src/lib/vibe64AssistantConversation.js`
- `src/lib/vibe64ChatMessage.js`
- `packages/vibe64-runtime/src/shared/integrationSetupRequest.js`
- `src/lib/vibe64WelcomeName.js`
- `vite.config.mjs`
- `tests/server/xtermMinification.unit.test.js`

- `packages/vibe64-terminals/src/server/projectPasses.js`
- `packages/vibe64-terminals/src/server/fullTestSuiteRecord.js`
- `src/composables/useVibe64Passes.js`
- `src/components/studio/vibe64-session/Vibe64PassesMenu.vue`
- `src/components/studio/vibe64-session/Vibe64PassSuggestion.vue`
- `tests/server/projectPasses.unit.test.js`
- `tests/client/vibe64Passes.vitest.js`

## Public contract

Session notifications carry the trusted request context's project slug, then
the session view's, then the payload's. Learning v2 retired the source-less
learning sessions, so the server emits no lesson-scoped (`learningAttemptId`)
session event; practice projects use ordinary project events. An event is no
authority, completion proof or reason to resend work.

The session-owned browser facade supplies Main's original native conversation to
the same JSKIT assistant transport used by optional Colleague. Its transport ID
selects the existing project/session pair; it creates no stored identity or
runtime record. Reads default to the original 20-turn page and use the original
bounded history reader. Live events come from that same runtime subscription.
Every operation and publication rechecks the current actor and project through
the original action-context owner; its internal grant is never returned to the
browser. Main and Temporary handle operations run inside that freshly authorized
project context, including asynchronous reads and subscription registration;
opening a handle alone does not establish context for its later calls. Event
publication retains its existing current-authority checks rather than restoring
the registration's cached context. Send, Stop and assistant selection delegate to the existing session
actions, preserving source-write, routing, renewal and native receipt policy.
Responses retain product acceptance without inventing a native receipt ID.
They preserve the original operation outcome, retry permission and refresh
recommendation as bounded scalar fields, without exposing session or native RPC
objects. Normal Stop keeps its original `operationOutcome: interrupted` result.
Delivery inspection can read an authored receipt while native work continues.
Otherwise it asks the original native admission owner using the retained thread;
native-only acceptance does not create an authored row or borrow a native turn ID.
An idle attempted changeover still recovers through its original owner, which
writes the authored receipt before clearing the existing pending journal.
Inspection rechecks authorization after native I/O and never resubmits a prompt.
Main also consults the original routing inspector after an unknown native
receipt. Failed-request inspection uses the same effective message ID as delivery:
the active input ID when present, otherwise the original saved request ID. The
coordinator does not duplicate that ID into its saved input. Its persisted failed
delivery conclusion can report not-sent only for
the exact original active UUID, without an attempted prompt, helper or running
owner, and with the same submitter, selected destination and fresh account
admission. Canonical acceptance wins first. Missing routing or continuity fields
alone remain unknown; follow-up aliases cannot turn an earlier input into not-sent.
An uncertain or attempted route becomes failed only on the native owner's proof
of non-admission; inspection then reports not-sent and a retry dispatches it
normally. Main's Cancel is decided by the server. JSKIT's delivery cancel aborts
a running check and an unsent request, shows Cancelling… and calls
`POST …/deliveries/:messageId/cancel`, which reaches `cancelAgentMessage`
without opening the native conversation. Routing `cancelMessage` records a
durable tombstone (`assistant_cancelled_messages`), stops the route (`stopped`
and `cancelled`) and its classifier, and interrupts the turn only when the
message was attempted or accepted, or is the chat's newest message. That
interrupt pauses goal continuation the same lock-free way (below). All of
this happens without the agent-write lock, so the answer is prompt while another
chat's assistant starts. Discarding the native changeover attempt then runs
under the lock in the background, or before the next admission. Reads,
inspection (`cancelled`) and admission (`vibe64_assistant_message_cancelled`,
not-sent) honour the tombstone. An orphaned local attempt never stops a newer
turn. A message shown only from its route joins the delivery first, a cancelled
route never returns its text to the draft, and an unreachable server leaves
the message with Cancel again. Accepted history remains. Retry resends after
proof of non-admission even when the route is failed. A delivery refused with
proof that its message never reached the AI (a missing attachment, found while
its input was prepared, even after its attempt was recorded) ends unsent the
same way wherever it was sent from: the first send, the same message sent
again, the person's Continue and a restart's resend. The routed delivery's
dispatch (`assistantRoutingDelivery.js`) drops the recorded attempt for such a
refusal, so the request is failed with Retry, or pending for a step Vibe64
prepared, never uncertain, and holds neither its chat nor Zap.

An unconfirmed message never holds its chat for good. JSKIT's changeover keeps
one native attempt per engine, and while that attempt's receipt is undecided it
answers every other message with the attempt's unconfirmed result before
preparing it. `requireOwnDeliveryResult` (`assistantChangeover.js`, used by
Main's routing dispatch and temporary chats) turns such an answer for a
different message into a definite not-sent refusal
(`vibe64_assistant_earlier_delivery_unconfirmed`, `details.unconfirmedMessageId`)
that names Retry and Cancel; only the attempt's own retry stays unconfirmed. A
cancelled route is replaceable (`assistantRoutingRequestCanBeReplaced`), so
Cancel frees the chat at once, while Stop keeps an unconfirmed attempt holding
it. An inspection that throws is unknown, never a refusal: routing's retry
reports the uncertain receipt with its Retry/Cancel hint, a finished turn whose
receipt cannot be confirmed leaves its route waiting with the same way out
instead of working, and goal recovery reports an unknown command as uncertain
and a command proved not admitted as never sent. A claimed integration
continuation that the AI proved it never received goes through the routed Send
once. OpenCode proves non-admission for Main messages
(`createOpenCodeMainMessagePreparation`): the prompt is absent from the
conversation's complete history and this Vibe64 process's own dispatch of it
either never made the prompt request or made it only to shared OpenCode servers
that have since been replaced, which happens only after their exit is proven. A
turn still dispatching or observing the prompt, an unreadable history and a
dispatch from before a Vibe64 restart stay unknown.

Main’s composer allows attachment uploads and submission during a steerable
active turn, using the existing attachment identities and receipt handling.
Nonsteerable active turns retain their attachment guard; upload readiness and
connection/turn readiness still gate sending.

Router's exact inactive-turn steering rejection uses the common
`conversation_not_steerable` pre-admission code. The shared client retains a failed
request with its original UUID, payload and steering intent, without automatic
conversion to new work. Other routing, transport or provider failures are not
classified by HTTP status or error text. Existing unknown native receipts remain
uncertain; this correction does not manufacture retrospective rejection proof.

One sessions-owned composition provider installs the assistant conversation and
access facilities, whether or not Colleague is enabled. Colleague supplies its
own optional facade and schemas. The shared HTTP and socket owners retain the
same origin checks and private subscriptions. Main's existing custom composer and
transcript now consume the supplied retained browser binding. Its original
actor/project/session storage key and `{draft,attachments,messages}` format feed
the binding's single draft and delivery owner; restoration never resends or
reconstructs a request. Failed Steer recovery keeps the captured request identity,
latest-submission ordering and accepted-prefix removal. The binding also owns the
original per-message HTTP abort, text/voice readers and final-reader cleanup.
Stop cancels every undispatched local follower, including native startup and
steering queues, and prevents new sends while cancellation is being confirmed.
Vibe64 retains source/Save/access admission, Router state and cancellation,
uploaded attachment policy, settings and the existing goal panel. Those mounted
product facilities share the binding's retained scope through its optional
application factory. Goal state and command retries belong to that same binding;
Vibe64 supplies only the existing pinned and Auto presentation policy.
Main has no private native transcript/reconnect reader; product-only integration
and selection invalidations reload the same shared subscription. Archived sessions
still need the original read-only history resource and share the original
integration actions and pending-turn formatting without starting a Main binding.
The Main facade exposes Codex, Claude and OpenCode reads through their existing
native owners. Its canonical goal methods use the original product actions and
service policy. A goal read can target a retained Codex or Claude goal while the
visible chat uses OpenCode; its native capability remains `goals: false`.

The session header gives its room to session names first, then Save, which never
leaves the header, then the status chips (messages waiting for approval; a
private value asked is a card in the chat, never a chip). Temporary AI, Renew session, Pin session, Pull request and
Prepare workspace follow in that priority; when the pane is too narrow, the
lowest-priority actions move into Session actions first. Header actions are JSKIT's
40 px icon buttons with 48 px touch targets; the name strip's room counts 42 px for
each (`HEADER_ACTION_WIDTH`). `splitVibe64SessionHeader` decides what stays: a
status chip stays whole while it fits beside the names cut to their first few
letters (`READABLE_LABEL_WIDTH`) and Session actions, and otherwise waits in
Session actions (rendered out of sight, so it is still measured), from the last;
the actions then stay while they fit beside the full names and the kept chips.
Kept chips never shrink, so the names take what room is left. A session tab's
name sits in a `minmax(0, max-content)` grid track, which adds its whole width
to the tab's natural width and nothing to its minimum, and the tabs, the name
strip and the toolbar keep `min-width: min-content`: names give way to an
ellipsis, and no tab shrinks below its dot and icons, which would draw them over
its neighbours. `tests/e2e/header-fit.spec.ts` fills the app bar and the
session header with their longest contents at 360, 600, 840 and 1280 px.
Update uses the commit icon, a vertical line through a circle, distinct from the
pull-request branch glyph.

Session and temporary-conversation actions resolve their project and acting user
through the shared action boundary. The acting user is trusted context, never
an action argument. HTTP URL selection and explicit action selection must agree;
automation enters the same project context as HTTP. Hosts recheck authentication
and project access before each execution. Ordinary product handlers must invoke
their owning action; custom transports may retain their transport adapter.


Hosts may explicitly replace idle native context using an exact predecessor ID
and a supplied briefing. A saved preparation journal prevents interrupted binding
changes from admitting new assistant work; retries finish the same operation.
The next ordinary Send delivers continuity into a fresh native ID, with existing
receipt recovery, before its predecessor becomes eligible for explicit cleanup.
Visible history, source and session identity remain unchanged. Unfinished goals,
delivery, routing, unfinished historical Undo and active work block replacement.
Native terminal/goal entry waits until the successor has accepted its briefing.

Neutral storage operations enumerate saved bindings and native-only candidates
within evidenced homes/directories, including CLI-created chats and forks. They
retire finalized archived histories or replaced predecessors only after a host
callback proves preservation and exclusive ownership. A predecessor counts as
replaced once its replacement is ready (its process closed, its binding released
and nothing sent to it again), before the next message accepts its successor;
each retired binding carries when it was left behind (`leftAt`). Provider owners check the
entire native deletion family; matching a directory does not establish ownership.
Codex retirement uses JSKIT's existing provider owner for the complete native
family, saved-directory, status and rollout-file checks before preservation and
confirmed deletion. Vibe64 supplies its authorized provider and native home,
then retains the same preservation and application admission gates.
Retirement requires modern paginated history. Its owner streams native
thread, goal, turn and item records plus normalized readable chat text through a
bounded, separate JSKIT connection. Every inspected family member must finish
exporting, and a second export must confirm the same exact content revision.
Listed plain/compressed rollouts remain separate preservation artifacts;
fileless paginated records still require the API export. These are content
recovery evidence, not guaranteed native-resume or database backups. Legacy
history fails with upgrade/migration guidance and is never silently discarded.
Claude and OpenCode expose the same streamed export callback through their own
native readers and existing text normalizers. Text carries branch/message
provenance and available timestamps/models without attachments. OpenCode streams
stable native pages newest first, one message at a time, preserving raw message
parts and model identity, including Vibe64's own `msg_vibe64_` user-message IDs;
incomplete, repeated or oversized pages block deletion. Cold storage requests
use the normal server startup deadline because directory initialization can
continue after global health becomes ready. Claude retains
sidechain and rewind entries with transcript and parent-message provenance; Codex exposes
current visible history. All native families require a complete export and exact
revision recheck. An archived callback can publish that text and recovery files
through the store's scoped artifact batch before authorizing native deletion.
No public retention policy, compression worker or timer is added. Contracts and
acceptance limits live in `docs/session-storage-lifecycle.md`; implementation is
in JSKIT's native-history retirement owner and Claude history module, with
`nativeConversationRetirement.js` retaining Vibe64's saved-binding inventory.
`assistantChangeover.js`, the terminal service and native adapters supply
application lifecycle policy. Focused evidence is in the corresponding retirement,
changeover and session-storage tests.

The session manager exposes a purpose resolver for callers migrating to unified
routing. It loads saved or server-supplied draft configuration, trusted actor
and connection facts, and the exact required catalogue models before invoking
the shared deterministic policy. It does not authorize against the last chat
selection or change a conversation binding. Senior/Junior decisions capture the
whole effective pair; each other role's decision (Router, Colleague, Fix it with
AI, Explain & check, Quick helper) reads only its own dependencies. OpenCode model pages must share one catalogue revision. Unknown
credentials and unavailable catalogues produce unavailable decisions rather
than provider-failure substitution. Execution retains the direct provider
access check, including the captured connection identity at inference admission.
The chat coordinator, Save naming and prompt hints use this resolver. The
session access response now resolves each chat/helper purpose from one saved
configuration snapshot, sharing connection and catalogue reads within that
response only. The response omits private connection identities. Dispatch still
rechecks access. An optional host user resolver refreshes the supplied actor
before purpose resolution and native AI admission, and providers receive that
current user. Signed-in continuations with a missing actor cannot inherit the
current viewer, including unsent requests from before the routing upgrade.
Those requests retain their evidence and require cancellation followed by a
new Send. Recorded submitters still receive fresh admission; inspecting a prior
delivery receipt requires no new inference. Standalone admission without signed-in
users remains supported. Access responses omit the user record. Reads,
Stop and cleanup remain separate from admission of new inference. Source
explanations and Database Copilot use their own resolved Explain & check destination too.

The offline routing upgrade owners validate exact known schema 3/4 state before
legacy conversion; the conversion of a schema 3/4 request to the schema 5
workflow request has its own module, `assistantWorkflowUpgrade.js`, which live
routing never reads. Current schema 4 requests and Custom preferences retain their
captured configuration, native identity, actor and delivery receipts unchanged;
unknown/corrupt records still fail preflight. The appended
`20261006-routing-format-compatibility` boundary invokes the original V2,
role-name and Helper owners read-only, including during explicit apply. Actual
legacy conversion retains the original per-script publication and ledger recovery.
Old numbered scripts remain unchanged; this adds no lazy
repair to live reads or admission. The existing V2 owner gives validated schema
1/2 terminal requests without a captured configuration the same explicit
fresh-admission restriction already used for unfinished legacy requests. Status,
messages and receipts remain terminal and intact as role/Helper conversion
advances the format. Ordinary native requests without configuration remain
invalid; no current record is silently marked legacy.

Main chat saves Custom, Senior, Junior or Auto plus its automatic save
(`autoSave`), Work in parallel (`workInParallel`) and Run full test suite after
plan (`fullTestSuite`) in the existing conversation metadata, in every main-chat
mode. The chat mode only chooses who works.
`assistantFinishing.js` holds `ASSISTANT_FINISHING_DEFAULTS` (save on, Work in
parallel on, full test suite on), `ASSISTANT_NO_FINISHING` (save off, Work in
parallel and full test suite on: chats without the switches keep them on),
`FULL_TEST_SUITE_SETTING`, `WORK_IN_PARALLEL_LINE`, `withParallelWork` and
`PLAN_REVIEW_PASSES` (review, then deslop: the two passes a plan's Review and
Deslop runs); `assistantRoutingAutomation` reads the saved choice or its
default, and `assistantRoutingPreferences` refuses `afterPlan` or
`afterPlanDeep` with `vibe64_assistant_after_plan_retired`: chats have no passes
after a plan. `savedAssistantRouting` refuses a saved record that still holds
them, or an earlier release's switches, with
`vibe64_assistant_routing_upgrade_required`. Fix it with AI, temporary chats and
lessons save with save off (`ASSISTANT_NO_FINISHING`), and none of them runs a
plan's Review and Deslop: admission lets no request of theirs report a plan
finished, nor a lesson's request (`runtime.learningScope`), because Deslop must
never rewrite a learner's code and a lesson teaches Save. The
menu shows a lesson no Chat settings. A mode change that omits a choice keeps
the chat's own, and choosing a Custom model keeps them too. The numbered
`20261107-chat-finishing-steps` upgrade converted the earliest shape, and
`20261114-after-plan-passes` replaced its review, Deslop and UI pass switches
with after-plan ticks and made persisted routing requests schema six
(`afterPlanPassesUpgrade.js`); `20261123-passes-in-plans`
(`passesInPlansUpgrade.js`) made them schema seven. `20261205-plan-review-only`
(`planReviewOnlyUpgrade.js`, behind the same read-only preflight and backups,
never a lazy repair) removes `afterPlan` and `afterPlanDeep` from main chat,
temporary chat and renewal preferences, moves routing requests to schema eight
without their pass, Review pass, plan check or after-plan fields (a request that
reviewed its plan becomes `reviewsPlan`, Senior's review of a plan the plan's
Review and Deslop, `planReview`; a step that no longer exists is never sent: a
pass ends and any other waits for the person's Continue), and strips the
`## Passes` section from current active plans, leaving completed and archived
plans as they are; schema seven is refused at runtime until it runs. `20261211-requests-never-wait` (`requestsNeverWaitUpgrade.js`) ends every saved
request still waiting, complete, everything else kept: a request never waits,
and one left waiting is refused at runtime until it runs; its check leaves a
schema seven request to `20261205-plan-review-only` while that is still to run
in the same apply. The
chat-mode menu shows Automatically save changes under Chat settings, then Work
in parallel, then Run full test suite after plan, each a comfortable switch on a
48px row its label toggles; turning save or the full test
suite off opens the one confirmation dialog (`offConfirm` names which switch,
each with its own text, "Turn off automatic save?" or "Turn off the full test
suite after plans?"), naming what is lost, and Cancel keeps it on. Work in
parallel saves at once, for the next request, as turning either of the others
on does. `assistantRoutingPreferences` refuses a non-boolean `fullTestSuite`
(`vibe64_assistant_full_test_suite_invalid`); a chat saved before the switch
reads it on; renewal carries it; `sessions.inspect` shows it as
`fullTestSuiteEnabled`, and `runsFullTestSuite` (`assistantRoutingRequests.js`)
is its one reader, on by default. Every
request a chat sends leaves through its routing's dispatch (`createAssistantRouting`
in `assistantRouting.js`, main chat's and each temporary chat's alike: the
person's messages, workflow and plan steps, passes and the plan's Review and
Deslop), which sets `workInParallel` on it from the chat's switch
(`worksInParallel`, the default when it has no saved preferences). Each engine
(Codex, Claude Code, OpenCode, `mainConversationMessages.js`) ends a new turn's
prompt with `WORK_IN_PARALLEL_LINE` (split everything first into its smallest
independent pieces, one helper or subagent each, all at once, without giving up
quality, each helper's brief carrying the session guidance's "Checks on test
machines:" paragraph where it has one, `PARALLEL_WORK_CHECKS`; see
[Genesis context](../understanding/genesis-context.md)) after Genesis renders its own
(`withParallelWork`): Genesis finds a pass's run by the request's last
paragraph, so the line never goes inside the request. With the host's helper
limit (`helpersAtOnce`, which `dispatchRequest` in `assistantRouting.js`
asks of the check runner's optional `helperConcurrency()` only for a request
that gets the line, never for a steer or a slash command,
`readHelperConcurrency` in `sessionGuidanceInput.js`, within 2 s, a whole
number of at least 1, else none, as when the limit is not measured yet) the
line says "up to N at once (this
machine's limit), the rest as earlier ones finish" instead of "all at once";
without it the line is unchanged. Either way it says never to wait on a
notification from something not started, and when waiting to say for what and
until when. A steer joins its running
turn as it is, at once, and a slash command goes as typed. Each chat's requests
are dispatched in the order they came (`dispatchOrder`): each takes its place
before any wait, so a quick second request never overtakes one still asking
for the limit.
A pass Genesis runs only when a person names it (`passRunsOnlyWhenNamed` in
`assistantFinishing.js`: its listing recommends it `on-request`, as it does the
Visual identity and the UI masterclass pass, or `first-version`, as a Genesis up
to 1.10.41 does the Visual identity) says **Runs only when you ask for it by
name, on its own: never with other passes.** behind its info button. It is never
suggested, it is listed under **One-off passes** after the regular passes, never
selected (no tick; Select all leaves it out), with its own Run that opens the run
dialog for it alone, and named without a run it reads the whole app. A role resolves to a live, available
selection through the owner's setup, independently of the last native engine;
main chat runs in the Senior's tool.
The mode menu consumes the session's access decisions, including their loading,
failure and retry state. It does not fetch the full routing configuration: the
session reads Models' light `view: "main"` only for `canConfigure`, and the
Models form makes the full read only when opened. Picker labels
use `Orchestrator (model thinking)`, including Auto's Router.
Choosing a mode resolves its saved owner-setup roles through the actor-aware
purpose resolver. Auto validates Router and the pair, then selects Senior for the idle
conversation. The existing selection update checks destination connection
identity, active work and unfinished goals before native changeover and
persistence. Pending delivery/review invokes the existing routing cancellation
owner outside the selection lock, waits for helper cleanup, then revalidates
destination access and native activity under the lock. The captured request ID
prevents cancelling newer work. The browser composer and server reuse the same
replacement eligibility: after cleanup and an explicit assistant change, Send
becomes available without a reload or another delivery check. The notice labels
the old uncertain delivery as a previous attempt and explains how to continue.
Stopped uncertain routing retains its receipt
identity and status; a changed assistant may admit a new request without replaying
it. The same assistant still requires resolving its uncertain receipt.
A failed switch retains the prior selection; the
next ordinary Send supplies the existing conversation catch-up. Custom retains
its exact-model picker, and temporary chats retain their independent controls.
Main passes its existing initializing/reconciling state into the mode menu.
The menu shows Connecting assistant while keeping mode and model choices editable;
the four Chat settings switches wait for the connection. Its existing
settings lock serializes preference saves separately from turn admission. Saving
a preference does not interrupt native startup or the current turn; native
changeover retains the original admission and cleanup checks.
The access inspection resolves saved assignments and current actor/connection
permissions without provider catalogue discovery. Dispatch still validates models
and capabilities against the live catalogue; a removed model can appear in the
menu but Send reports its unavailability.
`packages/vibe64-runtime/src/shared/assistantLabels.js` formats the same visible identity for Main and
temporary replies from their saved selections. Empty thinking displays "default";
absent thinking displays "not recorded". Current settings never relabel history.
Senior and Junior resolve as a pair even when review is off. Auto resolves Router,
Senior and Junior from the same setup: the owner's, or the team setup in a team
member's own lesson, where Colleague serves as Senior and Junior and Quick helper
as Router. No other destination replaces a connection the actor cannot use;
the captured submitter remains the actor for routing, delivery and review.
Goals cannot start in Auto. Choosing Auto during an unfinished goal saves it
for after the goal finishes. Resume and messages retain the existing goal
orchestrator, including when its native status is temporarily unavailable.
Chat modes are `custom`, `senior`, `junior` and `auto`; `fix` is only a temporary
chat's or an AI task conversation's mode. Model assignments additionally include `router`, `colleague`,
`fix`, `explain` and `quickHelper`; none is selectable as a main-chat mode.
Routing configuration uses schema 5 (`assistantRoutingStore.js`) and request
snapshots schema 8 (`ASSISTANT_ROUTING_REQUEST_SCHEMA`). The simplified classifier uses
new reason values in ordinary new requests; existing saved roles, review decisions,
receipts and history remain valid without rewriting or classifying past requests. The numbered stopped-service
role upgrade renames owned routing fields in settings, sessions, temporary chats,
renewal records and transcript attribution, including archived histories. It
preserves model choices, native histories and message text; the live runtime has
no old-role aliases. Actual Auto plan artifacts retain their `workPlan` and
`planRevision` names. These model roles do not restrict work by task type.

Custom records an exact selection in the existing conversation override and
uses its selected orchestrator. It needs no configured Senior, Junior or Router,
and refuses a personal connection the actor cannot use rather than substituting
another model. Actor access and model compatibility are
still validated at dispatch. Its messages and goals use the same routing,
receipts and context handoff as the existing modes. Selecting a named role clears
the custom override and returns to the owner's setup role assignments. Old records
remain valid without rewriting or classifying past requests.

A goal pins its role and model across account reconnection. A new Send or Resume
resolves current actor/account access and captures the current connection identity;
an earlier goal pin's account identity does not reject that new admission.
Pending and uncertain deliveries retain their original connection checks, and a
changed effective model requires an explicit settings choice. Resume commits its
new pin only after native acceptance. No goal, history or account metadata repair
is performed on reads.

Active and paused goals permit Custom model or Senior/Junior changes within the
same orchestrator. The selection writer reads native state once per attempt and
decides "unfinished goal" from one ordered source for both chat-mode and model
changes: the native goal when the tool reports it, else the live session's goal,
else the routing pin. A model change reads it only after destination access is
checked. It then calls `applyGoalSelection`, which
validates current access, applies native future-turn settings and updates the
routing pin without clearing objective, budget or progress. Auto and another
orchestrator are saved for after the current goal. Native settings failures keep
the previous pin and reach the caller. A concurrent pause or replaced objective
is preserved. Startup acknowledgement uses the same settings lock and rereads
preferences so an older goal-start callback cannot erase a newer settings save.

The picker remains editable during active turns, native startup and goal work.
It explains that model and Senior/Junior changes apply to the next goal turn;
other orchestrators and Auto apply after the goal finishes. Exact native goal
identity is retained after role changes: display removes only a recognized role
wrapper for the same objective, and Resume uses the native objective rather than
reconstructing one from the new role. Connection recovery notices use a primary
tint and on-surface text; disabled retry remains legible during preparation.

The Custom dialog starts model catalogue reads for connected engines together
when opened, through the existing capabilities endpoint. It reuses those
queries for 30 seconds; account/connection events invalidate them. The
orchestrator selector stays usable while models load. It shows the three
fields directly, without repeating their values or explaining native handoff.
The manager shares paginated catalogue assembly with Models and rejects mixed revisions. Apply saves the choice;
Cancel changes nothing. Save failures remain visible with the draft for retry.

One icon opens the mode choices, assigned models and the four Chat settings
switches in every main-chat mode; these controls occupy no separate row above the composer. Its icon and
accessible label reflect the selected mode. Owners open the shared Models form
directly in an overlay through the **Models** cog in the menu header; Auto's
missing roles bring the first one into view. The header's close control is an X.
Both icons retain accessible labels and tooltips; there is no bottom
configuration button.
Other users have no configuration action. The mode icon remains reachable when
the current mode is unavailable. Its menu shows the actor's effective destination
and explains unavailable choices; a team member outside their own lesson is told
that main chat runs on the owner's AI.
Routing progress stays on the message bubble, without a duplicate composer banner.
Main chat shows one next step above the composer (`Vibe64NextStep.vue`, built
from the pure `assistantNextStep` in `packages/vibe64-terminals/src/shared/assistantNextStep.js`):
a tonal card that is one row however it waits or runs: its icon, a title-small
headline cut with an ellipsis whose tooltip shows the whole of it
(`useTruncatedTooltip`; a headline leads with its status, "Needs you: 2 of 6
built, 0 tested · …", so the cut takes the work's title, never what waits or runs; a plan waiting on the person reads as its own line
does, "Plan: 11 of 12 built, 9 tested · waits for you on: <each waiting item's title>", `workPlanWaitingWork`), More, and its small JSKIT action buttons; nothing on
the row wraps, and an action's error stays in view as one cut line. Report a problem,
offered when the request has an error, is a button on the row. More opens
the rest: the supporting line, the plan's freshness line, why an action waits,
a closed Details (the request's status label and error), and, on a phone or in
a card narrower than the row needs (`compact`, under 448 px: a narrowed chat
column on a computer too), the actions the row has no room for, View plan and
Report a problem (`movedSecondary`, `reportMoved`); Stop and Pause always stay
on the row (`pinned`). It
closes again whenever the step changes. A request that ended goes on with the
person's next message, so Send is never held by a message whose delivery is
unconfirmed once no turn runs (the owner, 20 Dec 2026: a project's Send stayed
grey until Cancel). JSKIT's conversation runtime owns that (assistant-runtime
0.2.192): once no turn runs it offers Send, and settles each unconfirmed message,
a draft retry included, by the AI's receipt first, never sending it twice:
`accepted` stays delivered, `not-sent` is sent once as itself, `cancelled` leaves
the chat with its words back in the composer, and an unknown or unrecognised
receipt holds Send. The composer shows the runtime's `submitBlockedReason` as its
held reason. It reads only the receipt, so it is the same for every engine. Since 15 Dec 2026 a plan is on until the
person pauses it (`shared/planState.js`; the owner, 7 Dec 2026: "A failure in
the tests should stop things, with the correct message", 8 Dec 2026: "I just
want to be able to *talk* about shit", and 14 Dec 2026: "It's insane that it
asks me to retry"): there is no Stopped card and no Fix it, and the
card reads the plan's view (`workPlanState`: Working, Checking, Waiting for you,
Paused or Done). A plan waiting for the person (`waiting`, the plan still on)
is the one-row `waiting` card: its icon (`$pending`), its line in short plain
words, never a part's internal label (`planWaitingLine`: "Waiting for you:
<why>", or "Waiting for: <what>" for the AI's wait outside the chat, its
`waitsFor`), "Your next message carries the plan on.", Retry as its primary
action (the owner, 21 Dec 2026: every stop shows its reason and Retry), which
is the server's Resume of a waiting plan (`controlPlan`: with nothing running it
goes on with the plan's next step as the person's message would; with a turn or
check running it is refused, unsent), and Pause as its secondary action. While
a turn runs beside the wait (Vibe64's report turn explaining a final check that
couldn't run), that turn is the state: a `running` card, "Plan: working ·
<why>", with Stop and Retry held until it ends, and `sessionWaitsForPerson`
reads no need of the person until it ends (21 Dec 2026, mobilynet: the bar said
"Waiting for you" while that turn polled, with nothing to press). The wait's
own message shows behind More, in Details, only where no AI explains it
(`WAITS_WITHOUT_WHY` excludes a final check's waits, a question and a wait
outside the chat): a final check's wait is explained in the AI's report turn's
reply, and its message, first error lines, check ids and log command stay in
the plan's record for the AI, so the card never pushes the message box out of
view. The AI's numbered questions while the plan is on read "Waiting for you:
<work>" with "It asked 2 questions. Answer below; your reply carries the plan
on." and Pause. A paused plan (`on: false`, which hides why it waited until
Resume) is the `paused` card: "Paused · N of M built" (or "Paused · every item
built"), "Resume carries the plan on." and Resume, never held by a turn, with
Stop beside it while the turn Pause let finish still runs. Working and Checking
rows keep Stop and add Pause (Stop: end the turn now, leaving the plan waiting;
Pause: hold the plan once what runs finishes). Pause and Resume show only where
the person may act on the chat's plan (`planControls`: the owner's Main chat, a
lesson's and Fix it with AI's too, with no goal holding it). A plan with no
record offers Implement plan, built or not, whatever request came last, and a
question beside a plan not yet approved keeps Implement plan as its action
(21 Dec 2026, mobilynet: every stop shows its action). Anything the AI needs from the person (an
answer, an OK, a choice) must be a numbered question; a `wait` is only for
something outside the chat (another session's commit, a deploy finishing, a
test machine, a release). A failed final check's automatic fix never waits:
`recordOutcome` refuses a `wait` from the fix's own turn (`fixTurn`: the plan's
record says its one automatic fix is used, in Implementation, not its AI-run
check turn; `FIX_RECHECKS`, `vibe64_assistant_workflow_fix_rechecks`), and its
words (`fixRequest`'s automatic branch) say never to wait and that a failure
the machine caused gets no change, why in the reply and the plan reported
finished, so its check always runs again (14 Dec 2026). Its Review and Deslop
still reports wait with its Needs you questions.
Its buttons emit the step's own kinds (`press`); the chat sends Pause through
`planPause` and Resume through `planResume` (`useVibe64Passes.js`, a
`planAction`: Pause adds nothing to the chat, and Resume only the request it
starts, shown as "Resume"), and a pressed
secondary Pause keeps its focus (`pendingAction`, `v-pending`). It has at most
one filled action (Implement plan, Check delivery, Resume, a waiting plan's
Retry, an unreported request's, a goal's or lost progress's Continue), which follows the shared disabled-says-why pattern: held
by other chat work, it stays greyed out with its reason as its tooltip and
accessible
description ("available when this answer ends"), while Check delivery, which
only reads the saved attempt, stays available. A request that ended offers no
Continue of its own (10 Dec 2026): it shows its error (a `notice` card, no
action), and the person's next message goes on. Only an open request whose
turn ended without a report it can act on offers one, reading `unreported`
("The AI stopped without saying where it got", Continue sending its step again,
Pause beside it while the plan is on). A refused action (a
Pause, Resume, Implement plan, Check delivery,
or the finished plan's Yes or No) goes through the shell's action feedback to
the snackbar and stays beside its control until the person acts again or the
saved request's id, stage, status or delivery changes; a read that brings back
the same request changes nothing. While it offers an action, Main chat's
prompt hints are neither requested nor shown (`held` in
`useVibe64MainChatPromptHints`). Errors and review
recovery actions remain visible, while a newly interrupted or skipped coding review
uses the shell's brief notification. Restoring a chat does not replay old notices.
Discussion and planning complete without reporting a skipped implementation review.
Saving a mode refreshes main-chat access immediately so Send reflects the new
destination without waiting for a later session event. Main-chat availability
uses the selected mode; steering checks the bound native
connection. `useVibe64AssistantAccess` names ownership in the steering hint
only when that connection is available and the viewer may not use it; an
unavailable connection, including the owner's, gets the unavailable-connection
hint instead. Members regain direct chat after an owner's personal turn finishes
when their configured mode is accessible. Suggestions independently use
`prompt_hint` availability, allowing private drafts through an accessible Quick helper.
An idle routed Send does not require the previous native connection to start.
Unresolved activity or a running turn still prevents changing its destination.
Access and approval query caches separate actor/role, project and session; user
switches also invalidate hint requests and pending queue controls. Account/routing
changes and native turn boundaries refresh access without refreshing on every
streamed message. Missing assignments explain where
to configure them or direct the user to the owner.

Auto picks only the model (22 Dec 2026). An explicitly addressed Senior or
Junior wins for every request, including plan implementation; otherwise making
or changing a plan, questions about one, review, Deslop and hard design
questions default to Senior. Plan implementation and confirmations of open
choices that allow it to proceed default to Junior, as do all other requests.
The helper receives the new
message, the last three visible user/assistant messages in chronological order,
and a bounded current-plan summary. Private thinking and tool output are excluded.
The output contains only a role, never a reason, model or execution details.
Clear `Senior:`/`Junior developer:` addresses are enforced at delivery even if
the classifier suggests the other role; other explicit requests are interpreted
by the classifier. Neither plan presence nor completion changes the chosen role.

Only a request to execute the current plan checks its captured active revision
before delivery, for either role. Missing or completed plans produce an actionable
message without reopening anything. Standalone implementation clears the routing
snapshot of an unrelated current plan and works directly from the request.
Planning plus implementation is one request on one model; it is not an unsent
split workflow, and every level's plan rights are the same.

Explicitly removing or deferring remaining requirements to finish an already
implemented active plan changes the plan, so Router picks Senior for it without
an explicit role; either level may make the change. Router receives the bounded
paired Progress outline and revision alongside the Plan outline. Every turn's
plan guidance requires recording the excluded requirement and agreed timing in
Progress's Deferred work section before removing it from current acceptance
scope, retaining completed evidence and leaving final completion for review.
The existing outcome classifier evaluates the revised full Plan/Progress: every
remaining item checked and supported by implementation evidence is eligible for
`review/ready`, while a blocker belonging only to explicitly deferred work does
not block review. Checkmarks, an unsaved edit or an assistant-suggested deferral
cannot substitute for scope authorisation and evidence. Remaining implementation,
pause, receipt, goal and access gates retain their existing behavior. Deferred
work stays unfinished in the archived pair; no new state format, watcher, task
store or historical repair is introduced.

Main chat owns one paired Plan/Progress artifact outside source Git under the same
session/scoped-conversation plans directory. Immutable Markdown documents live in
plan/<revision>.md and progress/<revision>.md; one current.json atomically selects
both. Archive/<pairIdentity>.json captures the exact pair and time, and the original
session archive/restore/retention owner retains the containing directory. Scope
revision is still the digest of exact Plan text; progress updates change only their
own revision. Unreferenced immutable documents are removed by this owner after
publication and after validating every retained reference; they are not an extra
progress journal. A change that keeps the plan current (write, progress-write,
complete, reopen of the current plan) retires only the documents it replaced, when
no archived plan references them; an archive or a replacement sweeps both folders,
reading and hashing each document, and takes whatever an interrupted change left.
Plan history is kept per plans folder while its `archive/` folder keeps its
identity and names (archived files are content-addressed and never rewritten), so a
first page, summary or write costs the same at 300 archived plans as at 10; a changed
folder checks each archived plan's files again and reads only those that changed,
and a history with a file it could not use is read again each time. The summary
(`read` with `summary`) is one per plan state: every open page asking while the
files it reads (the plans folder, `current.json`, the mark, item checks, state,
`archive/` and `queue/`) keep their identities shares one read, in flight or done;
its `changedSince` keeps its own five-second count per mark
(`planChangesSinceMark`) (`assistantWorkPlanArchiveCost.unit.test.js`,
`planSummaryShared.unit.test.js`). All public current/page/history reads and mutations share the original
per-path lock (`workPlanLock`) for the entire pair read or publication/cleanup; internal owner
reads remain unlocked to avoid recursive lock waits. Reads reject missing,
linked, conflicting or changed documents.
The plan queue lives beside them in `queue/` (`workPlanQueue.js`, under the
same lock): one `<id>.json` per queued plan, `{ schemaVersion: 1, id, title,
text, queuedAt, queuedBy: { id, name, … }, from: { projectSlug, sessionId,
sessionName } | null, position }`, ordered by `position` then `queuedAt`, its
`text` a whole plan as `new` takes it, at most 100 entries; and `state.json`,
`{ schemaVersion: 1, paused, reason?, pausedAt? }`. Entries are not
content-addressed documents, so cleanup never reads or removes them; a missing
folder is an empty queue that runs, and an unreadable entry is left out and
named in the read's `planFileProblems` (with its `warning`). A missing
`state.json` is a queue that runs; one that can't be read or isn't schema 1
reads as paused ("The queue's state can't be read: <problem>"), never as
running. Removing the last entry clears the pause. A temporary chat's plans folder has a queue the
same way, whose plans start only in the main chat. `read` adds `queue: {
entries: [{ id, title, queuedAt, queuedBy: { id, name }, from }], paused, reason }`, without
the plans' text; `read` with only a `queueId` returns that queued plan with its
text (`queued`). `history` is unchanged, and the active-plan reader hosts use
(`readVibe64ActivePlans`) reads none of it. The current plan another session
queued keeps `queued-origin.json` (`{ schemaVersion: 1, id, title, from }`) so
that session is told when it pauses or completes; its archive answers with it
(`queuedOrigin`).
A plan file the owner cannot use never holds the plan up (assistantWorkPlanFiles.js
reads each file and names the ones it cannot use): an unreadable current
record or document refuses with vibe64_work_plan_file_unreadable naming the file
and its fix. An unreadable or changed archive is left out of History and named in
the read's planFileProblems and warning, which the History view shows, while
the current plan and every other archive keep working. Cleanup then removes
nothing, since that archive may still reference documents, and it keeps and
names a stray or unreadable file among the documents instead of failing.

A read pages Plan then Progress as one character stream, 20 KB a page by
default (`PAGE_LIMIT` in `assistantWorkPlanFiles.js`, which the plan command and
`assistantContracts.js` import), a `limit` up to `PLAN_LIMIT`; `all: true`
reads both whole in one answer, and refuses an offset or limit beside it. What
an engine shows decides the shape the agent gets (Claude shows a command's
output whole up to 30,000 characters and cuts a Read line over 2,000; Codex
shows 10 KiB; 23 Dec 2026, a 32 KB page printed about 34,000 characters with
its revision after the text): the plan command prints an answer's revisions,
paging, readThrough and `pass` counts before `text` and `progressText`, and
bounds each list it prints (`shownAnswer` in `agentPlanCommand.js`; the plan
view and the API keep them all): the first 10 items of each `current.step`
list, of `itemChecks`, `planFileProblems` and the queue's `entries`, and the first
3 of `history` in a read's pages (`vibe64-helper plan history` prints every
archived plan, since it is where an agent finds an `archiveId`); the rest are
counted as `<list>More`. A current plan's first page carries `pass`, the open
pass ledger's counts `{ id, read, unread, leftOut }` (null with none; see Pass
ledgers below), read from the ledger alone. A page whose printed answer would pass 28,000 characters
(`PRINTED_LIMIT`, room under Claude's 30,000) is cut there (`shownPage`), its
`hasMore` true and its `nextOffset` where the cut fell, and carries no
readThrough. These functions are one source text (`PRINTED_ANSWER_SOURCE`),
which the command runs and Vibe64 runs too (`printedPageEnd`, compiled with
`node:vm`, since the release's minified bundle renames a module's own
functions), so for each first page of the current plan the plan route sends
(`agentSessionCommand.js`) Vibe64 knows where the agent's printed page ends,
and when that is before `PAGE_LIMIT` (a page cut to print, or a smaller
`limit`) records how much of the Plan and of Progress it held, at their
revisions, the smallest for each (`first-page.json`,
`recordPrintedFirstPage`; a plan replaced or archived drops it). `vibe64-helper plan
read --all`, and a read whose `--input` is `{"all":true}`, writes Plan and
Progress as two Markdown files in a folder of its
own under the process's TMPDIR, named with the revisions, and answers their
paths (`planFile`, `progressFile`) with the revisions and readThrough, so the
agent reads them in lines, never as one printed line; `read --all --input` is
refused ("plan read --all takes no --input"). A write's answer prints no
`text` or `progressText`: its revisions and readThrough are what the next write
needs. The plan command waits 15 s for an answer (`ANSWER_MS`; plan check has
its own answer time), and Vibe64 goes on with a command whose caller stopped
waiting, since the plan route has no abort. So a read or history with no answer
says only that it timed out, but a change with none is judged from the plan
(`afterNoAnswer` in `agentPlanCommand.js`; 23 Dec 2026: a deep run's plan write
took 26 s, the command gave up at 15.2 s saying only "timed out", the write
landed all the same, and the AI wrote again from revisions no longer the
plan's): one `read --all` under its own 15 s wait, then the plan holds what a
new, write or progress-write sent (printed as `landed: true` with the
revisions and readThrough, exit 0), is still at the revisions the change
expected (not landed yet, and it can still land, so wait, read and only then
run it again), or is at others (another change came first and refused it: a
change lands only at the revisions it expected), or could not be read (it
can't be told). outcome, start and queue change nothing the revisions show, so
they read nothing and say it can't be told. Each answer says what to do next
(`agentPlanCommandNoAnswer.unit.test.js`). The person's plan view (`Vibe64WorkPlan.vue`) reads the
plan with `all=true` in one request. Bounds outside those are refused
(vibe64_work_plan_page_bounds_invalid) naming them. Only the page that ends it
(hasMore false) carries readThrough, a digest of the pair's identity, and so
does each write's answer. A write needs only the paired revisions
(expectedRevision, expectedProgressRevision), which refuse a stale one; the
agent's plan command passes `agent: true`, so (`assistantWorkPlanAgentWrites.js`)
a readThrough it gives must be the current pair's
(vibe64_work_plan_read_through_required), and one left out is no refusal (23
Dec 2026: a 225 KB plan took 377 page reads before every tick), except that a
progress-write without one that drops a `## ` heading the current Progress has
is refused naming the headings (vibe64_work_plan_progress_heading_dropped), and
a write or progress-write without one that drops a line which does not end
within a read's first page (`PAGE_LIMIT` characters of the pair, Plan first, or
what the plan command printed of that document at its revision, when less) is
refused naming the lines (vibe64_work_plan_unread_dropped,
`refuseUnreadLinesDropped`; a Review's reread, 23 Dec 2026: a big
plan's printed first page, item checks and all, ended thousands of characters
before `PAGE_LIMIT`, and a Progress written from it dropped the lines in
between unrefused): a Plan's lines compare as `workPlanScopeLines`
gives them, so ticks, State and Checked lines change anywhere, and a repeated
line counts each time the write has it fewer times. So a Plan or Progress built
from one page never loses what later pages held (the Master pass review, 23 Dec
2026: a Plan over 20 KB written from page 1 lost its later items, and a
Progress lost its Review's tail with every heading kept); a write that keeps
them goes through, and giving the readThrough of `read --all` drops them on
purpose. Vibe64's own writes (no `agent`) are not checked. The
plan command's help and the plan guidance (`promptContext.js`) tell the agent
to build a whole-document write from `read --all`. The command refuses a read
argument other than `--input` or `--all` (`--offset 16000`) saying the fields
go in the `--input` JSON, and a read field it doesn't take is refused like any
operation's unread field (`refuseUnreadFields`), naming the ones it reads. The same option
makes `planLeftovers.js` refuse (vibe64_work_plan_leftover_fixable) a
progress-write whose Leftovers list (a Leftovers heading's section, or a
Leftovers: line and its list; fenced code is not read) has an item naming a
test that fails or flakes, and an agent's complete while the current Progress
has one: the guidance's `PLAN_LEFTOVERS_RULE` (`assistantFinishing.js`, read by
every role's plan guidance and every step's endings) says such a test is a
defect to fix, and that what the session can fix is fixed before the plan
completes, so the closing message (`PLAN_CLOSING_MESSAGE`) lists only the
Leftovers that need the person or another repository and offers no plan for
what is left.

Pass ledgers. A pass's files are a ledger beside its plan, never lines of the
plan, and a file is ticked only by a read the editor saw, never on the agent's
word (the owner's design, 24 Dec 2026: the deep-run gate it replaced rechecked
every part's reads against the working tree at every plan read, write and
complete, with own-change versions, outside-commit walks and connected-copy
handling, so plan commands took 80 s and more and sent read files back to be
read again). The plan holds only the work, the readers' batches, the findings
and their fixes: no `Files:` lines, no parts and no `Deep run:` line. The ledger
is `passes/<pass>/` in the session's trusted records in the editor's private
state (`plans/` there, a routed conversation's in its folder beside its record;
`assistantWorkPlan.js` `passLedgerDirectory`), which the session's AI, commands
and Preview have hidden, so only the editor writes it and a line appended
beside the plan, where it was until 25 Dec 2026, is never read
(`20261225-pass-ledgers-private` moved it; `passLedger.js`): `pass.json` the run
(`{ pass, request, run: "first"|"since", base, since, start }`, written last,
so a folder with it holds a whole ledger), `ledger.tsv` one line a file
(`path\tstate\tinfo`, state `unread` or `left-out`, info a reason or a next
run's ranges `a-b,c-d`; added and left-out files are appended, and a path's
latest line is its state) and `ticks.tsv` one appended line a tick
(`path\tat\tagent\ttranscript`; a path's first tick wins). Every append is one
`O_APPEND` write of whole lines, so many writers at once (20 helpers ticking)
never interleave or lose a line, and a line cut short by a crash counts for
nothing; each process keeps a ledger's folded state and refreshes it from the
files' sizes, one stat each when nothing changed, never a re-read per command.

A pass's start, `vibe64-helper pass start --pass <id> --request <the pass's
request, word for word>` (`passLedgerStart.js`), makes its ledger with HEAD as
its base and now as its start; a pass that has one already is refused
(`vibe64_pass_ledger_exists`). A first run lists every file Git shows in the
session's source, tracked and untracked but not ignored (connected copies are
out of its scope), and leaves out, each with its reason: files deleted in the
session, links, entries that are not files (submodules), lockfiles, Genesis's
own files, what the pass itself leaves out, files the project marks generated
or vendored (the `linguist-generated` or `linguist-vendored` attribute in its
`.gitattributes`, set or any value but `false`, as GitHub's linguist reads
them; one `git check-attr` call a batch, `generatedOrVendoredFiles`), empty
files and binaries (a NUL in the first 8 KiB), with one lstat and one read of
at most 8 KiB a file and never a Git call a file (`passLedgerRules.js`). A
Review run, as Genesis words Review's requests (its pass list's runs and
since-base request; `sameRun` matches a request worded "deeply" before Genesis
1.10.63), leaves out the files the source declares as tests in its Stack's
`## Test locations` (Genesis's `inspect tests`, `listGenesisProjectTests`):
Review judges code and the Test pass judges tests; every other pass's run, and
a source that declares none, keeps them (`passLeavesOut`). A next run, once
Genesis records the pass's last run finished at a commit (its done commit,
which Genesis's listing names as the pass's `since-last` run's while HEAD's
history holds it), lists only what changed since that commit, whatever the
request's wording, alone or in a Master pass run again (`runFrom`, the owner,
24 Dec 2026: a Master pass has no catch-ups; running it again is how earlier
passes see later changes); a commit the caller names wins, a pass never done
reads every file, and so does one done at no commit HEAD's history holds
(`git merge-base --is-ancestor`, or a record Genesis lists with no `since-last`
run): its start names the lost commit, or says Vibe64 can't tell what changed
since it last ran. It
is listed as Genesis lists it (`inspect changes --since
<commit> --pass <id>`, `listGenesisProjectChanges`): each changed file with its
changed lines and Genesis's ten lines of context as ranges, a file new since
then whole, and files deleted since dropped; when Genesis says the changes
reach its share of the project's source lines (`fallback`, half of them in
Genesis 1.10.66), the run lists the whole app as a first run does, and its
start says what share they reached. A pass whose ledger is still open is refused
(`vibe64_pass_ledger_exists`); one whose plan ended its ledger (the person's
next run in the same session) gets a new ledger in its place
(`clearEndedPassLedger`, `removePassLedger`, which also drops the process's
folded state of it). The start answers the counts and the words the AI tells
the person at once: how many files it reads and what it leaves out by reason,
with a few of each. Nothing waits for the person.

A file is read when the session's agents, the main one and every helper alike,
received it whole since the pass started (`passLedgerReads.js`, from read
coverage's reads in that window; see Read coverage below): one read from line 1
to the file's line count then, or reads at that same line count joining from
line 1 across agents and transcripts; a next run's ranged line is read once
reads at one line count cover every range. A read counts against the file as it
was when read and is never compared with the file now, so neither the pass's own
fixes nor anyone's change since sends a read file back to be read (changes made
by others during the pass are not its concern). Agents work through the ledger
with `vibe64-helper pass` (`passLedgerCommands.js`, the session control's
`pass` route): `tick [--pass <id>] [<file>...]` asks read coverage
(`readsOf`) about the named unticked files only, or every unread line for a
sweep, 300 to a query, and appends one tick line per file newly read whole,
with that read's time, agent and transcript, never checking the whole plan; a
tick is never undone during the pass;
`status` gives the counts and up to 50 unread files, and up to 50 the AI left
out that wait for the person, from the ledger; a listed unread file no longer
in the session's source (its own change deleted it after the ledger listed it)
can't be read, so `tick`, `status` and the plan's `complete` first append a
left-out line for it with the reason `deleted`, a declared rule that waits for
no one (`leaveOutDeletedFiles` in `passLedgerDone.js`, one lstat an unread
line), and it never counts as unread;
`add <file>...` appends an unread line for each file of the source not listed
yet, or listed left out that the person wants read after all, each a regular
file with something to read reached through no link (the person asks; nothing
waits for them); `leave-out --reason <why>
<file>...` appends a left-out line for each listed unread file, its info the
reason and who it is recorded as. A change through the command is always the
AI's: "the AI", or with `--person` "the AI, at the person's word" (an added
line's info is `added by` the same), since nothing person-authenticated sends
it, and no command records "the person". Since 24 Dec 2026 (the security
pass, the owner's decision 34) a left-out line counts as left out only when it
is settled (`leftOutSettledBy` in `passLedger.js`): its info is a key of
`LEFT_OUT_RULES`, the rules a pass's start leaves files out by (deleted, link,
not-a-file, lockfile, genesis, pass, generated, empty, binary), which need no
one so a pass never stalls overnight on them; or it ends with
` (the person, on the pass's page)`, which only the person's own action writes
(below) and no command can, since the command's lines always end with who the
AI was. Any other left-out line, the AI's leave-out with `--person` or without
and one stored before (an earlier `--person` wrote "(the person)"), is
`waiting`: the ledger's counts are `read`, `unread`, `leftOut` (settled) and
`waiting`, with `unreadPaths` and `waitingPaths`, and a waiting file holds the
pass open until the person decides it. The ledger's format is unchanged: no
line is rewritten, and a stored line is read as waiting with its reason. The
pass is the one named, or the one started last (`currentPass`).

The person decides in the chat's Passes (`passLedgerPerson.js`): the Passes
read (`readSessionPasses`, `projectPasses.js`) carries `ledger`, the open
pass's id, counts and up to 200 waiting files with the AI's reasons (null with
no open pass, or a ledger it can't read), and the Passes menu shows them above
the passes, with a red dot on its button, each with **Leave out** and **Add**
(and **Leave out all**/**Add all**). Each sends
`POST sessions/:sessionId/passes/ledger` `{ pass, decision, files }`, the
action `vibe64.terminals.pass-files.decide`, a person's act (`PERSON_ACT`, not
a tool): the action policy runs it only for the person's own request, never
for Colleague, an orchestrator, an automation or Vibe64's own work. Leave out
writes `left out (the person, on the pass's page)` for files waiting or unread
(`leavePassLedgerFilesOut` with `settling`); Add puts a left-out file (or one
not listed yet) back unread, `added by the person, on the pass's page`
(`addToPass`). A pass other than the open one is refused
(`vibe64_pass_files_pass_changed`), as are paths outside the source and more
than 200 files; a decision that wrote a line refreshes the pass pages
(`refreshSoon`). The published pass page shows only the running pass's
`waiting` count and sends the person to Passes: it runs sandboxed with its own
files and an AI may change it, so it has no button.

Only the person stops a pass: the Passes menu's running-pass row has
**Abandon**, which asks first (the run ends, nothing is recorded, the AI's
work in it stays) and sends `POST sessions/:sessionId/passes/abandon`
`{ pass }`, the action `vibe64.terminals.pass-run.abandon`, a person's act like
Leave out and Add. `abandonPassRun` (`passLedgerPerson.js`) refuses a pass other
than the open one (`vibe64_pass_files_pass_changed`) and runs Genesis's
`pass abandon <pass> --reason "abandoned by the person, on the Passes page"`
(Genesis's abandon takes no `--by`, so the reason says whose it was). The AI's
`vibe64-helper pass abandon` refuses, saying only the person can, with
Abandon in the chat's Passes.

No plan command counts, gates or rechecks a pass's reads. A current plan's
first page carries `pass`, the open pass's counts from its ledger alone
(`openPassCounts` in `passLedgerDone.js`, `readPlanFirstPage` in
`assistantWorkPlan.js`: `{ id, read, unread, leftOut, waiting }`, or null with no open
pass; no read coverage is asked, so a read costs one stat a ledger file however
many helpers read), and `plan write` and `complete` take no gate. Each agent
plan command logs `vibe64.agent_session_command.plan` with its operation,
duration and outcome, never its text; one over 2 s logs it at warn with its
`stages` (`planCommandStages.js`: the session, the wait for the plan's lock
apart from the work under it, the source state, the publish, and `other`),
which never overlap and add up to its time. Every such line, and every slow
or abandoned answer (`vibe64.server.slow_answer`,
`vibe64.server.request_abandoned`, `server/lib/slowRequestLog.js`), carries
`eventLoopDelayMs` (`max`, `p99`): how late the editor's event loop turned
while it ran, from the one 20 ms timer the server starts and stops at its close
(`eventLoopDelay.js` in `@local/vibe64-core`), so a wait reads apart from work
queued on the main thread. A turn's delivery marks each of its waits between
`deliver-validated` and `selection-saved` in its send timing
(`assistantRoutingDelivery.js`: `delivery-goal-read`, `delivery-state-read`,
`continuation-checked`, `execution-plan-read`, `plan-review-message`,
`plan-state-read`, `turn-start-read`, `selection-prepared`, `sending-saved`,
`selection-written`), and a session record write that waits over a second for
its lock logs `vibe64.session_lock.slow_wait` with `waitedMs`, its first callers
(`waiting`) and those of the write queued before it (`behind`)
(`withQueuedSessionLock` in `sessionStoreLocks.js`).
A pass is done when its ledger has no unread or waiting line (`passLedgerDone.js`): the
open pass is the one started last that no completed plan has ended, and its
plan is the first plan made current (new or reopened) after it started, kept by
title in `plan.json` and followed through a write that renames it
(`followPassPlan`; until a plan is made current, whatever plan is current is
the pass's). Its plan's `complete` is refused as `vibe64_work_plan_pass_unread` while a line is
unread, naming up to 20 and the count and saying to tick each once read or
leave one out, which then waits for the person; with none unread, as
`vibe64_work_plan_pass_waiting` while a line waits for the person, naming up
to 20 and the count and saying the person decides each in Passes (or the AI
adds one back to read it). Archiving the completed plan ends the
ledger (`ended.json`, the archive's identity, so a retry names the same pass)
and carries its pass as `archivedPlan.pass`; `finishPlanPass` then has Genesis
record it by id, `passes done <pass> --commit`, through the same record commit
as a request's pass (`recordSessionPasses`). A pass plan archived before it
completes leaves the ledger open for the plan of the same title that goes on
with the pass; any other plan, and a plan with no open ledger, completes as any
plan does and records no pass, since a plan's own words no longer name one.
The state upgrade `20261224-pass-ledgers` (`passLedgerMoveUpgrade.js`) moved
each active session's (and routed chat's) running deep run to its ledger: the
current plan with a `Deep run:` line got its pass's ledger (the pass named by
Genesis 1.10.66's words for its runs), listing the files of the hand ledger the
session kept in its source's `.git/genesis/passes/ledger/<pass>.tsv` in either
layout (`# path\tstatus\ttime\tagent` with `<pass>.leftout.tsv` and
`<pass>.json`, or `path\tstate\ttime\tagent_or_reason` with `<pass>.start`),
its reads as ticks and its left-out files left out, or else `deep-run.json`'s
inventory unticked (a since run's ranges as its lines' ranges); a file to read
the source no longer has was left out as deleted, and one of a part the person
had accepted as it was (`deep-run.json`'s `accepted`) as `accepted as it was`
with their reason. Its start and base came from
there or from `deep-run.json`, which went; the plan lost its `Deep run:` line
and Files: lines (a part that only read went, one with other work stayed a
plain item) as a new document, Progress kept. It runs no Genesis, which the
standalone upgrade command is bundled without. A deep run it can't move (no
pass it knows, no source, file list or start, a ledger already there) stays as
it was, with a warning.

A pass has no parts, so nothing accepts one as it is (the accept act, its
question and the answer read for it went on 24 Dec 2026): its files are on its
ledger, and a file the person wants out is left out there at their word
(`pass leave-out --person`, recorded as "the AI, at the person's word"), which
the AI does for them with no question, and which then waits for the person's
own Leave out in Passes (above). The
pass guidance (`PASS_LEDGER_INSTRUCTIONS` in passLedgerGuidance.js) and the
Main chat's acts instruction (`PERSON_ACTS_INSTRUCTION` in promptContext.js)
both tell the AI so; the person's message reaches it as they wrote it. The
pass guidance also gives a readers' batch item its proof, since no test covers
reading and every full tick needs a passed check or a `Checked: by hand` line:
once `pass tick` has ticked its files, the item is full-ticked with a
`Checked: by hand` line saying they are read and ticked on the ledger, and its
Item coverage line names the ledger's ticks.

The pass-run page (`passRunPage.js`, `vibe64-helper passes page [--run <id>]`,
a group the session command serves) shows a pass or Master pass as it runs,
simply (the owner's request, 24 Dec 2026): it publishes a Vibe64 page once for
each run (the Master pass's, or the pass `--run` names). The page's layout is
`passRunPage/index.html`, which draws what `passRunPage/view.js` makes of the
data `passRunPageData` sends as `data.json`, and nothing else: no catch-up
rounds, plan count, steps, run log, changes, file lists, requests or ids.
- **Data:** `{ run, title, passes, running, generatedAt }`, or
  `{ run, title, empty: true, generatedAt }` for a Master pass with no run
  logged. Each pass is `{ id, title, state, commit, doneAt }`, its state
  `done`, `running` or `not-started`. `running` is null, or the running pass's
  `{ id, title, number, of, unit, ticked, total, waiting, findings, fixes,
  start, lastTickAt }`.
- **Sources, one each:** a Master pass's passes, in order and with their
  titles, come from Genesis's run status (`inspect run`,
  `inspectGenesisPassRun`, schema `genesis.pass-run.v1`). A pass is `done` when
  Genesis's pass record (`listGenesisPasses`: its `lastRun` time and its
  `since-last` run's commit, the done commit, shown short) was written since
  this run started: the run status's `startedAt`, or a single pass's ledger
  start. The running pass is the session's pass started last
  (`startedPasses`), when this run started its ledger and Genesis has not
  recorded it done; none while a Master pass is finished or stopped. Its
  ledger (`readPassLedger`) gives `ticked` of `total`, left-out lines not
  counted, `waiting`, how many its AI left out wait for the person (a count:
  the page lists no file), and its latest tick's `at`. A run since a commit counts changed
  ranges (`ledgerLineRanges`: a ranged line's ranges tick with it, a file new
  since the commit is one, a damaged line one) and says `ranges` while any line
  has some; otherwise `files`. `findings` and `fixes` are the running pass's
  open run's own counts in the run status (its `finding` and `fix` events); a
  pass run alone logs no run, so its page has none (null) and shows none. A
  listing, ledger or plan folder that can't be read leaves the page without it,
  never unsent. Genesis's listing also sizes every pass's runs by walking the
  source (about 200 ms on 6,000 files, growing with them), which the page never
  reads, so `createPassRunPages` keeps each source's last listing by the pass
  record's state (`passRecordState`: HEAD and the text of `genesis/passes.json`
  and `genesis/passes-added.json`) and asks Genesis again only once it changed;
  a source whose state can't be read is asked every time.
- **View:** the header, then **Pass N of M: <name>** (a single pass's page: its
  name; with none running, **N of M passes done**, **All M passes done**, or
  the pass done or not started), summary tiles (a Master pass's passes done,
  and findings found and fixed where recorded; the share read is the bar's
  alone, and a page with no tile shows no tile row), a **Running now** card with one
  progress bar of **X of Y files read** (or **changed ranges**; never 100%
  while one is unread) and when its last file was read, then each pass in one
  list with a status pill and, when done, its short commit and date. Three
  hours with no file read while files are unread show an error pill in words,
  **No file read for 3 h 12 min**, counted from the pass's start before its
  first tick, on the reader's own clock: the page reads its data again and
  redraws each minute, so the time moves on without a new send. While files
  the AI left out wait for the person, an error pill says how many and that
  they Leave out or Add each in the session chat's Passes. Colours come
  only from the stylesheet's variables; the tiles, bar and line have fixed
  heights so a refresh moves nothing.
- **Session metadata:** each run's page is kept in `pass_run_pages` as
  `{ id, version, layout, handMade }`, where `layout` is the two files' hash;
  an earlier editor kept the id alone.
- **Updates:** afterwards a page gets only its data, except that a page nobody
  changed since Vibe64 last wrote it (its version is still Vibe64's) gets a
  newer layout with its data.
- **Hand-made pages:** a page someone changed is `handMade` for good. It keeps
  its layout, its data stays current, a newer layout is logged once, and the
  page answers `keptLayout`, which the Master pass's chat note states
  (`masterPassPageNote`), with what its data now holds and that a layout made
  before 24 Dec 2026, which read Genesis's whole run status, the plan and the
  ledgers' file lists, may show nothing until the page is archived. An
  id-only record counts as hand-made (a project's AI-made page, 20 Dec 2026). A
  page gone or archived is published again. The status lives in the session's
Git directory, which a page's scheduled refresh never sees, so the session
updates it: after each saved agent plan new or write while the session has an
open pass ledger or a Master pass runs (`passPlanChange` in
`agentSessionCommand.js`; a pass's plan has no `Deep run:` line to key on since
24 Dec 2026), and after each `vibe64-helper pass` start, or tick, add or
leave-out that appended to a ledger (once per command,
`createAgentPassCommand`'s `ledgerChanged`), each existing page with its own
run, never waited for, at most every 30 seconds; a change inside them is sent by
one update once they pass. A Master pass needs no command (`passPlanChanged`):
when the session's routing request is a running `master-pass` one, its first
such plan change publishes the Master pass's page, before any ledger starts,
or updates the session's existing one, records the request
(`pass_run_page_master_pass`) so a later change of it only updates, and the
chat's notice **Master pass started** carries the link
(`assistantRoutingPlanFinish.js`'s `masterPassPageShown`, through routing's
`noteMasterPassPage`), with no AI step; a failure is logged and the next plan
change tries again. The AI's pages guidance (`promptContext.js`) says the page
exists and that Vibe64 keeps it current, so a request for an overview of the
run gets its link, never a page of the AI's own or one refreshed with
`--prompt`.

Since 26 Dec 2026 (passes come out of plans) a Master pass is Genesis's pass
queue, verified at its end: each of its passes is a pass request of its own,
each pass's `finish` records it, and the queue's last finish records the Master
pass itself, so Vibe64 records nothing at a request's end and the person's
Retry of a Master pass's record (and its route and action) is gone. While a pass
run is open, the AI's Save and Update wait and automatic saves wait
(`program/source/save-work.md`). The person's message, or their Resume, carries
an open run on whatever request came before it (`carriedPassRun` in
`passRequestAdmission.js`: after Stop, after a message replaced the pass's
request, after a first prompt that never left), and a new pass is refused
unsent while another's run is open (`vibe64_assistant_routing_pass_run_open`),
except a run whose first prompt never left, which is reused or abandoned.

Every Genesis pass task (`assistantTaskPurpose` "pass": a single pass and the
Master pass alike) commits and acts on its plan the same way:
- **Commits:** its role prompt (`assistantModePrompt`'s `pass`, runtime's
  `assistantRouting.js`) says to commit its own work as its deep run says, in
  small commits, none left uncommitted, and never push or deploy; Deslop and
  the UI pass keep "Do not commit".
- **Its plan:** it acts on the plan as Senior (`assistantPlanRole`) and reviews
  its plan; its `plan new` records the plan started (`startPassPlan` in
  `agentSessionCommand.js`, `runningTurnPlan`'s start, so
  `refuseUnstartedBuild` passes its first built tick). A start the routing
  refuses is logged and comes back in the `plan new` answer as
  `planStartRefused`, so the AI hears it at once, never at its first tick.

A Master pass is the session's routing request with task `master-pass`. Three
starts give it: a request sent with `genesisTask: "master-pass"` (Colleague's);
**Run** in Passes with every pass selected, when Genesis's Master pass can run
here and every pass in its order can (`masterRun` in `Vibe64PassesMenu.vue`,
`master` in `useVibe64Passes.js`: the dialog is **Run Master pass** and lists
the Master pass's own passes, wrapped whole, and Run sends its run's request);
and a typed Master pass, the message alone ("Master pass", "Run a Master
pass", "/master-pass", optionally "on the whole app"; `masterPassScope` in
runtime's `assistantExplicitTask.js`), which admission (`explicitPass`) sends
as Genesis's Master pass request for its run (since its last completed run, or
the whole app) while the chat shows the person's words. A message that only
mentions the Master pass is ordinary, and Vibe64 never guesses one from other
words. While it runs, it changes these:
- **Save and Update held:** the AI's, while a pass run of it is open, as
  `program/source/save-work.md` describes whole (`createSessionPassRunOpen` in
  `masterPassRecord.js`); `automaticSaveWait` returns its `pass-run` wait first,
  so automatic saves wait with a notice.
- **One review per pass:** a pass plan's Review and Deslop message is
  `masterPassReviewInstructions` (runtime's `assistantFinishing.js`) with
  Genesis's review of the run's changes, diff by diff, since the plan's base
  (`planReviewRequests`'s `masterPass`, `planPasses.js`), no Deslop request,
  nothing about saving, and the pass's commit rule (its own fixes in small
  commits, none left uncommitted, never pushed or deployed); its final check
  follows the chat's "Run full test suite after plan" as for any plan. A
  review that goes on (after a restart, Continue, Retry, or its own report that
  it goes on: the stage stays the review's, recorded as sent,
  `reviewContinues`) hears only "Continue the plan's review from where it
  stopped." (`prepareFollowup`, `planReviewSent`), as
  a Review and Deslop outside a Master pass does with its own words.
- **No per-pass record or save:** `finishPlan` records no pass
  (`finishPlanPass` is skipped), saves nothing and leaves the request running
  (`assistantRoutingPlanFinish.js`).
- **Pass to pass:** a `plan new` over a completed plan archives it
  (`archiveCurrent`). Once a pass plan is done, `continueMasterPass`
  (`assistantRoutingPlanChecks.js`) sends the request's next turn without the
  person's OK; the request ends only when Genesis's Master pass reports its end.
- **Next pass after another request's pass plan** (`masterPassNextPass.js`, the
  owner, 24 Dec 2026): a pass plan finished outside the Master pass's request
  (the person typed "start the next pass" once it had ended) is saved and its
  pass recorded as any pass plan's is; `followQueue`
  (`assistantRoutingPlanFinish.js`) then calls `startAfterFinish` before the
  plan queue. Genesis's Master pass run status (`inspect run`) is the Master
  pass's record of its passes: `nextMasterPass` starts the first pass still
  `to-do` only while the run is `running`, every pass the plan recorded is
  `settled` there and no pass is running or asking, with no catch-up step
  between passes (Genesis 1.10.67 has none, and folds a catch-up an earlier
  Genesis logged as its pass running). After the last pass nothing starts: the
  Master pass's own request goes on to its end, where Genesis's Master pass
  asks the person once about the whole suite. The start is
  the queue's (`ownRequest`): a request of Vibe64's own in Main chat, under the
  turn-end lock, the Master pass's own request again (task `master-pass`,
  Genesis's request of the run) acting as the finished request's person, with
  the chat line "Starting the Master pass's next pass: <title>." A request under
  way owes the start to its end (`master-pass-next.json` beside the plan,
  started by `owedAtTurnEnd` at each Main chat turn's end); a save that didn't
  run or waited, a failed record, a stopped, finished or waiting Master pass
  and no pass left start nothing.
- **Waits keep it:** a turn that asks, waits or stalls, a plan that waits for
  the person (a failed final check's report) and a next pass whose delivery was
  refused leave the request the open Master pass (`waitInMasterPass` in
  `assistantRoutingRequests.js`, used by `assistantRoutingOutcomes.js` and
  `assistantRoutingPlanChecks.js`): its step's fields go, it asks the person
  (`awaitingAnswer`), nothing records or saves it, and Save and Update stay
  held. A refused step or reply settles its delivery there: `uncertain` where
  its message may have left (Check delivery never sends it twice), otherwise
  `accepted`; `settleRefused` (`assistantRoutingOutcomes.js`) waits the same
  way instead of refusing the request, a prompt the engine rejected
  (`onPromptRejected` in `assistantRoutingDelivery.js`) never ends it first, and
  `reconcile` leaves a waiting Master pass alone, so a status check never reads
  it as interrupted preparation or an ended reply (F1, 23 Dec 2026: a reply
  refused as `conversation_busy` was left `sending`, and the next reconcile
  ended the whole Master pass). Its waiting card offers Stop where a plan's offers Pause
  (`assistantNextStep.js`), since Stop of a request that asked ends it, which
  records and saves it once. `awaitingAnswer` is set whatever the wait, and
  `waitInMasterPass` clears the outcome and error, so with no pass plan
  waiting for something else the card can't tell the AI's question from its
  own wait. A pass plan that waits for anything but an answer (its final check
  stopped or run on stale code, a turn that couldn't start, no progress) shows
  the plan's own waiting line and Retry, with the wait's own message in Details
  where no AI explains it, and Stop beside them (`planWaitsOtherwise`).
  Otherwise a wait whose request carries an error again (two stalled turns, a
  refused next pass or step) reads "Waiting for you: the Master pass" and
  "Your next message carries the Master pass on.", the error in Details with
  Report a problem, and Stop; every other wait reads as a question
  (`asksQuestion`: "It asked you something. Reply below", or the count of the
  numbered questions the chat offers), with Stop: answer choices, a question
  only in the turn's commentary, dismissed questions, and the AI's own `wait`
  too, which only the chat's notice names. The person's own reply carries it on (`carryMasterPass` in
  `assistantRoutingContinue.js`): their words first, then the request's next
  turn, with its task and record; a reply with attachments, a pass, Implement
  plan, Colleague's or another session's message is refused unsent
  (vibe64_assistant_routing_master_pass_running,
  vibe64_assistant_routing_attachments_master_pass) until it ends.
- **The queue waits behind it:** a plan queued during it (its turns queue as
  Senior) never starts beside it: `startNext` (`assistantRoutingPlanQueue.js`)
  answers `masterPass`, the queue's line says the plan waits for the Master
  pass to end, and a finished pass plan's queue follow starts nothing. Once it
  ends, its end save follows the queue as a finished plan's does
  (`followQueue` in `assistantRoutingPlanFinish.js`); one stopped or failed
  pauses the queue instead ("The Master pass ended before it finished"). F4,
  23 Dec 2026: a Master pass turn that queued a plan with nothing current made
  it the request's queued start, and that turn's end ended the Master pass.
  Only the main chat's queue waits so: in a temporary chat `placement` runs
  `startNext` as ever, whose line says queued plans start in the main chat
  only (a Review reread, 23 Dec 2026: the hold skipped `startNext`, the only
  writer of that line, so a temporary chat's plan said it waited for an end
  that would never start it).
- **A failed final check's report waits:** the report turn after a pass plan's
  failed or unrun final check stays a turn of the Master pass's own request
  (`assistantRoutingPlanChecks.js`, its stage kept, its followup marked
  `reportsCheck`), and its message tells it to report wait, its explanation the
  question the person answers (`MASTER_PASS_REPORT` in `reportWords`); a
  complete or handoff it reports anyway is treated as a wait
  (`assistantRoutingOutcomes.js`), so the Master pass never ends there.
- **The end save:** only when the chat's Automatically save changes is on
  (`savesAutomatically`; with it off nothing saves, and Save and Update's
  refusal said so), `saveFinished` with `masterPass` asks `automaticSaveWait`
  to skip only the Master pass's own pass plan: the plan of its chat whose
  record names the request (`record.masterPass`, its `messageId`, which
  `startPassPlan` records), which a Stop mid pass can leave waiting. A plan
  whose record names no Master pass is the person's, also once its `at` moved
  while the Master pass ran (a Pause, then Resume), and so is a pass plan's
  record made before 23 Dec 2026: still waiting or paused, it holds the save,
  which waits with its notice, saying so.

Read coverage (`readCoverage/`). For any of a session's files (paths or
globs from its source's root; a name that is a file is that file, as
`src/pages/[slug].vue` is) it says which its agents received in full,
partly or not at all, as each file is at a commit (`at`, a commit of the
session's source) or, by default, in the working tree. A read counts for a
file when the lines it received are that file's lines there, whenever it was
read; a file is received in full when such reads cover its first line to its
last. Each file comes with every read's evidence (engine, main or helper
agent, transcript, time, range, the file's line count then, a hash of its
lines) and whether it matches. A window (since a marker from `mark`, a time,
or a turn or message, resolved from the session timeline) narrows which reads
count; every agent of the session counts, its helpers too, with no brief
filter (removed 24 Dec 2026: on 23 Dec 214 files were sent back to be read
for one helper brief that missed the run's line). A full commit id is used as it is, never
resolved again; each distinct range of a file is hashed once a query; and the
index is written back only when a refresh found something new. At a commit, the files
reads reached are read at once, by one `git cat-file --batch` (`commitBlobs`,
whose output must line up byte for byte, else each file is read on its own),
never one Git call a file. It knows nothing of plans, passes or Genesis.
Reads come first from each engine's own hook, as they happen
(`readCoverageHooks.js`): Claude Code's and Codex's PostToolUse on Read and
shell calls (`agentSessionCommandHook.js claude|codex`; Codex's through JSKIT's
`readHookCommand`) and OpenCode's `tool.execute.after` in its session plugin,
helper agents' included, hand each event to the session control's
`read-hook` route, which keeps what its lines prove against the file at that
moment in `<session>/read-coverage/hook-reads.jsonl`: the agent's transcript
and its size then (an OpenCode session's log name and the log's place), the
agent, the range and the tool call's id (`call`) where the hook gave one.
Output longer than the engine showed the model whole is
left to the transcript. A refresh reads the log before the transcripts, and a
call a hook proved (`hooks.proven`, its ids per transcript, the latest 1,000)
is not read and hashed again when its result shows in the transcript (a hook
runs before the engine writes the result), unless that Read reads a saved
output on; a proof compares the lines and hashes them once. Engines also plug in as readers of what they keep
(`readCoverageReads.js`): Claude Code's
conversation transcript and its `subagents/agent-*.jsonl`, and Codex's
rollouts from `state_*.sqlite` (`threads.rollout_path`,
`thread_spawn_edges`; a thread's rollouts are kept per database and thread
while the database file and its write-ahead log keep their inode, size and
times, so an unchanged database is opened once). Transcripts and the read log
are read in 1 MB chunks (`eachLine`), never whole. A read is a Read result (ranges join up; a failed Read
is none; a helper agent's transcript keeps only its numbered lines, which count
when they are the file's lines when indexed) or a `cat`, `cat -n`, `nl -ba` or `sed -n 'A,Bp'` print, globs and
`for` loops included, after `cd <dir> &&` or `cd <dir>;` and with a `cd`
inside a loop's body (which moves where its later steps read; one into a
folder that isn't there makes the command none), each path resolved against
the directory in effect where it runs (the shell call's own working
directory: a Codex call with no `workdir` has none, so its relative reads
count for nothing), whose output is exactly the files when indexed; in a
command that does more (a ledger written first, a grep beside it, a loop
step it can't work out such as a `printf` header or a `wc -l`, unless that
step could move where the loop reads or set its variable: a `cd`, `pushd`,
`popd`, `eval`, `source`, `.`, `exec` or the variable's name makes the loop
none), each such
print counts for each file whose lines are in the output whole and in order
(a numbered print's under any numbers that follow on); grep, rg, head, tail
and truncated output never count, and a saved Claude output
counts once the agent Reads the saved file to its end. `readCoverage.js`
keeps one index per session in `<session>/read-coverage/`: `index.json` (schema 3) holds each transcript's byte
cursor, the read log's, the reads' count and `appended`, and `reads.jsonl` beside it every read found, one a line, new
ones appended (a schema-2 index, its reads inline, is taken once and its reads written out; another schema is read again
from the start). This process keeps every queried session's index in memory while the reads files they hold come to at
most 1 GB (the least recently queried let go past it; repeated names held once), used while both files' size and inode
are as it left them, and taken on from the appended tail when another writer only added reads (its count and
`appended` grown by the new lines alone). Each index keeps its reads by file, so a query reads only new transcript lines
and looks at the reads of the files it names only, never every stored read (at a commit, the blobs of files a
read reached). Once the session's hooks record its reads, a query stats only the transcripts its hooks named since the
last one, those that grew in the last minute and those new to the index, and sweeps every other transcript at most once
a minute, so a transcript grown with no hook record (a shell output too long for the hook) counts within a minute; a
session whose hooks recorded nothing has every transcript stat'ed at each query. It sees only the session's recorded transcripts: reads in other
sessions or transcripts an engine no longer keeps are not there, and an engine
without a reader and no hook read recorded is named in `unmeasured`.
Read coverage runs in the editor, which reaches what a session cannot, while
every name it judges comes from the session, so each is held to the session's
source and its listed connected copies (`readCoverage/coveragePlaces.js`, since
the security pass of 24 Dec 2026): a query's path or glob is refused with
`vibe64_read_coverage_path_outside` ("… is outside this session's source: name
files from the source's root, a connected copy's as ../connected/<name>/... .")
when it is absolute or climbs with `..` (a glob's brace choice included) below
the source or `../connected/<listed>/`, before anything is looked up; a hook
event's file or folder, a transcript's read, glob or `cd` counts only when its
real path is inside one of those places (a transcript may also read its own
conversation's `tool-results/`), opened with no link followed and never
waiting on a FIFO; and a file is read only up to 16 MiB (`FILE_MAX_BYTES`), one
byte past it making it unreadable. A hook event with no source records nothing.
`sessionReadCoverage.js` binds a session (its native conversation bindings,
state folder and timeline). Agents ask with `vibe64-helper coverage read
[--at <commit>] [--since-marker|--since-time|--since-turn] [--json]
<path|glob>...` and `coverage mark` (`agentCoverageCommand.js`); the editor
with the read-only `GET sessions/:sessionId/read-coverage` (action
`read-coverage.read`, no assistant tool).

Legacy current.md and archive/<planRevision>.md remain readable unchanged. Mutation
requires the stopped-writer 20261008-plan-progress upgrade, which reuses the original
Runtime session/archive/prepared-renewal inventory and Core verified backup publisher.
It retains exact old Markdown, inline evidence, archive IDs and dates; it does not
infer a split or derive completion from native success. Existing published upgrades
remain unchanged. Ordinary reads and startup perform no conversion.

Direct Senior and Junior receive the same saved-plan format and helper guidance
as plan-related Auto turns. A request to make a plan means a persisted Vibe64
plan unless the user explicitly requests a chat-only draft or another format.
Its stable Markdown starts with a short user-friendly summary and scope checklist,
then a `## Technical details` section with actual owners/files, ordered steps,
constraints, edge cases and verification. This section contains implementation
instructions, not accumulating progress. Junior and review must read and follow
the complete technical section through the same full paired helper read.
Senior reads the current plan and clarifies update versus archive-and-replace
when the user has not chosen. Creation/update claims require a successful helper
response confirming the saved current checklist. Merely dispatching or completing
a planning turn does not create a plan. Unrelated direct requests do not read or
attach the current plan.

The model uses vibe64-helper plan read/history/new/write/complete/archive/reopen,
through the existing bound session command socket. Its outcome reads the
workflow identity a read returns under the same names (`status`, when given,
must match the request's) and refuses any other field. The server derives the
turn's authority from the admitted turn, never a caller's claimed role
(`PLAN_WRITERS` in `assistantWorkPlan.js`): a Senior or Junior turn alike (the
owner, 22 Dec 2026: a level is only a choice of model), a Genesis pass the
person started (the Master pass among them) and a Custom chat's turn, both as
Senior (`assistantPlanRole`), the plan's Review and Deslop and Vibe64's start
of a queued plan make, change, reopen and archive the plan. Checklist items
carry three marks: `[ ]` not done yet, `[~]` built (implemented, and its own
focused checks pass) and `[x]` proven. Any other turn (Deslop or the UI pass
the person typed on its own, a Fix it with AI repair chat, a turn with no
running request) writes paired Progress and moves only marks, State and Checked
lines: its Plan writes mask only those using the fence-aware parser
(`workPlanScope`) and refuse every other content change, including edits to
fenced examples (`vibe64_work_plan_read_only`). Paired revision checks still
apply. Replacing the current plan requires an archive acknowledgement after
the user authorizes replacement and is told which plan will be retained. An
explicit archive-and-replace request supplies that authorization. Archive moves the exact current
record to History. Reopening an archive publishes its body as the active current
plan, then removes the selected history entry; replacing another current plan
archives that other plan first. Reopening the current plan creates no duplicate.
Completion is an
explicit admitted review operation (the plan's Review and Deslop) at exact Plan and Progress revisions. A nonempty scope is required, and every checklist item must be proven (`[x]`): an item at `[ ]` or `[~]` refuses completion with `vibe64_work_plan_items_unproven`, whose message names up to eight such items with each one's mark. The marks gate completion but are not its proof: Senior must review actual evidence against every acceptance requirement. Completion also refuses
while a ticked item has neither a passed check of it as now worded nor a Checked line by hand
(`vibe64_work_plan_checks_stale`, below), and while
Progress has no `## Item coverage` section with a `- N:` line for every checklist item (lines in fenced code count
for nothing; `refuseUncoveredItems` in `assistantWorkPlanProofs.js`, `vibe64_work_plan_coverage_missing`, `details.items`): the
plan's Review and Deslop is told (`planReviewInstructions`, `PLAN_ITEM_COVERAGE` in `assistantFinishing.js`) to
write for every item `- N: <each part of the item's wording> → <the test and assertion, or the by-hand proof, that
checks it>` and to fix any part nothing checks before completing. Every plan needs it, a pass's plan too, which
holds only the work (its batches and fixes; its files are its ledger's), and a pass's plan also refuses while its
ledger has an unread line (Pass ledgers above). Ending a coding or
review turn only ends execution and cannot promote a plan's status.
After the plan's Review and Deslop in which Senior completed the plan ends
successfully, Routing archives an explicitly completed, unchanged scope
through this SAME revision-fenced plan owner. It compares the reviewed scope
bytes with the current completed document before invoking archive; unrelated,
replaced, active, stopped and failed scopes remain current. Progress is captured
at the current paired revision. The bounded canonical transcript tail must also
contain a nonempty final assistant reply in this review turn's span: the review
message's transcript turn, then each later one that a message this request accepted
as steering starts or that has no user message (a receipt the turn's own project
message writes mid-turn, and the turn's later output after it), up to any other
user message. Commentary, a reply before the review message and a reply after
another request's message cannot stand in for the final explanation. A missing
reply leaves the completed pair current with a truthful recovery notice.
There is no inference of acceptance from native
success, historical scan, second writer or storage conversion. Chat receives an
idempotent system notice and a View plan history link, using the existing
conversation writer/publication and native viewer. An archival failure is visible
without declaring an unverified archive successful or launching model work.


Router outcome explanations use the same persisted system-message writer and
canonical upsert-turn publication as other application chat statuses, with a
stable request/turn/decision identity. Repeated callbacks do not duplicate
them; writes and publications retain the selected conversation scope. New messages
survive later routing requests and reload. The original browser
routing projection can show an older saved outcome without rewriting its history,
and suppresses its projected copy once the canonical notice is loaded. The
next step above the composer keeps actionable errors and recovery controls but
no explanation paragraph. System messages do not enter Router's visible assistant/user context.
The history link opens the SAME scoped plan viewer, without source navigation or
an AI request.

The viewer reads canonical current/history pages independently of the latest
routing request or selected chat mode. The document icon sits in the existing
composer toolbar beside the usage percentage, without a separate row. It uses warning tone for
an active plan, neutral tone otherwise, and remains available for completed or
archived plans. Plan and Progress are two tabs inside the SAME current/history viewer.
Plan shows the summary/checklist first and collapses its explicitly marked
Technical details into a standard expansion panel. The existing fence-aware
checklist parser marks that boundary only on the viewer's opt-in read; storage
and agent reads retain the exact full Plan. Unmarked legacy plans and Progress
remain fully visible. Plan/document/archive/session changes reset expansion;
updating only Progress retains expansion of the same Plan.
Progress shows actual work, evidence and blockers. Checklist marks update as the
work goes: the guidance half-ticks an item (`[~]`) as soon as it is implemented
and its own focused checks pass, full-ticks it (`[x]`) as soon as it is
proven: once its plan check passes, or once its Checked line by hand names the
fixer's red-then-green run (its check ids and counts) or, where no automated
check can cover it, how it was proven (`MANUAL_PROOF_FORM`, `Checked: by hand —
<the fixer's red-then-green check ids and counts, or why no automated check can
cover it and how it was proven>`; the owner's decision, 24 Dec 2026).
An agent's write that full-ticks an item with neither is refused, naming it
(`refuseUnprovenTicks`, `vibe64_work_plan_tick_unproven`, `details.items`); an
item already ticked before the write keeps its tick. It
 never writes the whole-project checks as an item, never leaves a built item empty, ticks each item the moment it is
built rather than at the end of the turn, walks the whole checklist when work on
one item builds parts of others, and moves unsupported or regressed
claims back to `[~]` or `[ ]`. Senior writes an indented `Depends on:` line under
every item (`none`, or the numbers of the items it needs built first) and splits a
foundation item that others build on. The implementing turn writes `State:
working` and `State: blocked: <why>` lines under items, and the hand-proof
`Checked:` line under an item proven by hand; `workPlanScope` leaves the marks and those lines to Junior and every other
line, Depends on included, to Senior. `workPlanItems` reads each item's status;
`Vibe64WorkPlanSections` shows it in words beside an icon (Not started, Waiting,
Working on, Needs you with its reason, Built, Built, tests pass, Proven, Proven
by hand: `WORK_PLAN_ITEM_STATUS`) under a legend of the statuses shown, and hides
the State and Checked lines from the prose; an item proven by hand shows how it
was proven, from its Checked line, beside its status. No line of the plan's text makes an item Built, tests
pass: only Vibe64's record of its check does. An agent's write that adds any
other Checked line, one claiming a pass no run recorded, is refused
(`refuseClaimedChecks`, `vibe64_work_plan_check_unrecorded`, naming the hand-proof
form); the hand-proof line lets the item be full-ticked. Senior's `Tests:` line names an
item's test files (or `refactor`). `vibe64-helper plan check --item N`
(`planItemChecks.js`, `checkPlanItem`) resolves the files' runner through
`namedFilesPlan` for each of the Stack's Verification checks (its `## Test files`
entry, else its command), asks the host's check runner (the optional
`vibe64.terminals.check-runner` capability, `{ runNamedFiles, runWhole }`, with
optional `runsBrowserChecks()` (a method answering a promise of a boolean, called
once by each item check that names a browser suite's file, false when it throws or
answers after 10 s), each of the two
answering `{ command, counts, exit, runId, failedFiles }`, `runWhole` also `parts`, or a refusal) to run them green on the
session's tree (each file with the check whose listing names it: a check asked with
the files no earlier one took and refused with `listed` runs those alone, so each
check runs once with its own files, and a file no check lists is refused as "no part of the Verification lists
<file>", pointing to `## Test files` and `vibe64-helper spec test-files`)
and, unless the item is a refactor, red on a worktree of the
commit the plan began at (`planStartCommit`: the recorded after-plan base while the source holds it, even once a Save
rebased past it) in the session's folder beside its source, `check-copies/<name>`
(`sessionCheckCopiesPath`; never inside the project, whose lint and tests walked a
copy left in `.worktrees/`: E61, 8 Dec 2026), with the session's `genesis/stack.md` and `genesis/version` and the item's test files
the source holds put there through Git's own objects, removed after, so both runs
route by the session's Stack; the session's `node_modules` mirrored there as hard
links, never changed, with `red.dependencies` saying when the base's lockfile differs; each connected copy as it was when the
plan began beside it, `check-copies/<name>-connected/<copy>`, a worktree of the copy's start commit (`planStartCopies`:
the `after_plan_connected_bases` metadata `rememberAfterPlanBase` writes with the base, else the
`vibe64.connections.lock.json` pin at the base; ticket #88, 14 Dec 2026: the red run used the copy with the change, so a
connected repository's tests passed before the change too) with the copy's `node_modules` mirrored, given to the host's
runner as `connected` and kept as `red.connected`), and records the run per item in the plan's
`item-checks.json` with the tree's id (each checkout's content and installed
dependencies: `treeIdentityOf` in `checkRecords.js`, the tree's part of a check's key). A copy a crash, a restart or a
failed removal left is removed by `sweepPlanCheckCopies` (`planCheckCopies.js`: before each new copy, and on the host's request), never one a
running check owns, and never another `.worktrees/` folder. A named file the source holds and the base doesn't is new in the plan
and counts as failing there without a run (`red.newOnBase`); so does a file whose Verification part (by label or
command) the base's own Stack, read before the session's is put there, doesn't declare: the green run's parts show
which part ran it (`newPartFiles`, `red.newPartOnBase`). A part the base declares but can't run still refuses with
its reason. A check whose runner
takes only some kinds of file is asked with those alone. Only a passed record of
the item's current title and files makes `[~]` or `[x]` count as tested (the
summary's `step.tested`, the read's `itemChecks`); a red run that passes, a run
that ran nothing (its host's reason, a red one prefixed "Its run before the
change (on <commit>) ran nothing"), an unreadable Stack, a run that threw, an
unknown runner or no host runner leaves it Built with the reason and fix, and a
check that passed on the same tree returns its record. Each run's record keeps
`fileDigests` (`redInputDigests`: sha256, on the tree it ran on, of each named
file, the Stack's `genesis/stack.md` and `genesis/version`, and each npm root's
`package.json`, lockfiles and `node_modules/.package-lock.json`); checked again
on a changed tree, an item whose earlier passed record has a red run on the same
base, with the connected copies at the same start commits (`red.connected`) and
the same digests, reuses that red run (`redReusedFrom`, the earlier record's
time) and runs green only. A passed record stays the item's proof after later
changes, and a Checked line by hand is the item's proof whatever its records
say (the owner, 24 Dec 2026: the fixer's own recorded red-then-green run proves
the item, and no plan check per item is demanded again before handoff):
`staleItems` lists the full-ticked items that name test files (not `Tests:
refactor`, nor an item with a Checked line by hand) that nothing proves:
`failed` (its last check failed) or `unchecked` (no record of its current title
and Tests line). `refuseStaleChecks` refuses with
`vibe64_work_plan_checks_stale` (409, `params.items`, `failed`, `unchecked`:
"Item 5 failed its last check: run vibe64-helper plan check --item N for each,
or write its Checked line by hand naming the fixer's red-then-green run (its
check ids and counts), then report again.") the implementing turn's
report that the plan is finished (`assistantRoutingOutcomes.js`, `plan
outcome`) and the review's `complete` (`agentSessionCommand.js`); ticks are
never taken back. Files a Stack `## Browser
suites` suite runs (under a path its command gives its runner, from its Workdir:
`runnerOf`'s operands) run, red and green like any file, only through a
Verification check whose runner for them is the suite's own, and only when the
host's runner says it runs browser checks (`runsBrowserChecks()`, a test machine);
every other check refuses them (`suiteRoutedRuns`), so an item of specs and Node
tests runs each through its own check. Otherwise they run nothing: the record
names the suite (`browserSuite`) and says to run
`vibe64-helper playwright --target <target> test <files>` (a Playwright suite on
a target, else `vibe64-helper playwright suite <id>`) and full-tick by hand. Records are written one
check at a time, so items checked together each keep theirs. The item's check is
Vibe64's own task, never its caller's (`planCheckRuns.js`, 7 Dec 2026: checks
that waited past an agent command's 30-minute limit were stopped with nothing to
come back to, and started again beside themselves): the command waits for it at
most `PLAN_CHECK_ANSWER_MS` (25 minutes, five under that limit), then answers
`running: true` with the ids the host gave its runs (`onStarted`) and exits 76,
the exit of a host check that outlives its call, while the check goes on, records
its result and publishes the plan's change. A call for an item whose check is
still going waits for that one, never starting another; a check that ended with
no call waiting gives its result to the item's next call while the active plan's
item still has the title and files it checked. Checks of different items run at
once (keyed by the session and the item; 24 Dec 2026, the owner: "never one at a
time per session"), each sending its runs to the host's runner as it starts, which
places each (a free test-machine slot); the help and the plan guidance say to
check every built item together. A host runner with the optional
`endPlanCheck` gets the item's runs marked `itemCheck` with the item's number
(`item`) and is told once, after them, however the check ended
(`checkPlanItem`'s `finally`), with that `item`, so it may keep one place
(machine, slot, turn) for both runs, each item's apart, and the red run never
queues again; a runner without it gets its requests unchanged. For the host's own check, the
terminals feature provides the check policy (`vibe64.terminals.check-policy`,
`createCheckPolicy` in `hostChecks.js`, exported as
`@local/vibe64-terminals/server/hostChecks` with the runner's token), keyed by
session id: `wholeCheckRefusal(sessionId)` refuses the whole Verification while
the plan is in Implementation or Building ("A plan's turns never run the whole
Verification: run an item's own tests with vibe64-helper plan check --item N."),
`namedCheckRecord`/`recordNamedCheck` read and keep the project's check records
(`checkRecords.js`: one record per run for the whole project, under one key of
the command as asked, its folder in its checkout, that checkout's and each
connected copy's content and installed dependencies, and the Development Env's
digest; the tree worked out by Vibe64 itself), so a check given as the host asked
it answers a pass of exactly what it checks and runs nothing, runs only what its
last run failed (as its runner's own report named it: `failedOnly` and
`failedOnlyRun` in `@local/vibe64-genesis/server`, every runner of the table; a
report that doesn't name every failure, a run asked to stop at its first
failures, or a failure in a file the check didn't name runs whole, and a whole
check narrows only through the runner its host gives, its Test files entry,
never as `jskit verify`; such a run keeps no pass) and is recorded with a
warning when it took over half as long again and over 30 s more than its
command's last pass in the same place; a pass is kept only for a run reported
with the key it was asked under; a named check given only as `check` and `files`
gets its passed record, as before. Vibe64's own plan runs meet the same records
around the host's runner (`checkRunnerRecords.js`): an item's run answers a pass
and, on the session's tree after a failure, runs only the files that failed;
the final check's parts that passed go to `runWhole` as `answered`, and its
failed parts, on the same tree or on one changed since only in the files their
runs named as failing, as `narrowed` (their failing files and the line that says
so; their pass completes the part, and on such a changed tree each other test
part's pass carries over, answered: `consultWhole`), and each
part is kept as the host finishes it (`onPartEnd`, so a run right after Stop
goes on where it stopped), a failed one with its failures at the final check's
limit of 20 (reaching it, the part's next check runs whole); the quick
check's pass is kept in the records under the command it ran, and answers the
next one; a run's failed files are read from its output where it gives it. `recordWholeRun(sessionId, { check, command, exit, runId })`
keeps a whole run of one Verification entry the person's agent ran on the
session's own source as that entry's run of no files on the tree, and once every
entry the Stack declares has passed on that tree records the project's full test
suite as passed (`recordFullTestSuitePass`); one entry's pass is not the suite's
([host contract](../../../docs/host-check-runner-contract.md)). Delivery also records where the turn's
transcripts end (`turnShellRuns.start`, `wholeSuiteRuns.js`), and each later look reads only what each transcript
gained since the one before, so a plan outcome costs what the turn wrote since, not its transcripts whole
(`planCommandTranscriptReads.unit.test.js`, at 15 and 150 helpers); a report during
Implementation whose turn ran the whole suite in the shell (`runsWholeSuite`: the
Stack's Verification argv, or a known runner given no files of its own, read
after `cd`, environment words and `timeout`) is refused once, naming the command
(`vibe64_assistant_workflow_whole_suite_run`), and the transcripts' cursor moves
on. The plan owner's reads count `built`
(`[~]` and `[x]`), `checked` (`[x]`) and `total`, which the viewer shows as N
built · M proven of T requirements and Colleague's plan read returns. Historic
marks remain visible. work-plan-changed events and a turn's checkpoint refresh open viewers; stable content
containers preserve scrolling. Complete pagination uses one revision throughout;
a changed document cannot be presented as a mixture of revisions.
Colleague's plan-viewer navigation invokes the same local opening owner. It
refreshes the normal authorized resource, rejects missing data or changed actor
and session identity, and publishes the actual open tab for browser acknowledgement.
The opener uses the button's default selection or the requested Current/History
tab, with no lifecycle mutation or coding request. Implement and
Recover controls are removed. Current plan, History and Queued are labelled Material tabs
with a visible selection indicator. The dialog keeps the same viewport-bounded
width and height across documents, loading, and empty or populated history;
its content scrolls internally. History rows show title, archived date, completion
state and their built, proven and total requirements. An opened archive keeps a read-only context strip
and Back to history action above the scrolling document. Loading uses a skeleton;
action failures use shared feedback and preserve the displayed plan. Archive invokes the authenticated work-plan.archive action at
the displayed current revision, preserves the snapshot without completing it,
and refuses while agent work or its routing handoff is pending; it neither starts
nor pauses the plan queue, and its notice adds "Next queued: <title>. Resume
queue starts it." when a plan waits there. With no current
plan the composer icon opens History directly, or Queued when there is no
history and plans are queued (the Queued tab: Plan queue below). An opened archive then offers
Make current, invoking work-plan.restore with the archive identity. The shared
plan owner reopens it as active and moves it out of History, preserving its
checklist and evidence; the viewer switches to Current plan. The server rejects
an occupied current slot, including competing restores, and active work or
pending review. Neither control starts AI. Other lifecycle and execution
requests use chat. Task instructions are maintained in `docs/colleague-usage/plans.md`, and a
plan's steps and the next step above the message box in `docs/colleague-usage/plan-steps.md`.

Discussion alone changes no plan. Beginning a turn never modifies or invalidates a
plan. The implementing turn preserves delivered work and records actual evidence
in Progress. The plan's Review and Deslop reads both documents and verifies the
agreed requirements. In the plan's Review and Deslop, Auto continues unfinished review or saves substantial necessary
technical rework for Junior, within the agreed outcome, then reviews again.
Changed product requirements need the person's decision. Only the plan's Review
and Deslop explicitly completes a verified plan. Direct roles remain direct. Stop, native questions,
access, uncertain delivery and restart safeguards retain their existing owners.

Deslop is a task with permission to clean up code, not a third role or selectable
chat mode. A standalone `deslop` command uses the configured Senior model in named
modes and the exact selected model in Custom, bypassing classification. Auto's
semantic classifier defaults cleanup to Senior but honors an explicit Junior
request. Saving a commit does not offer a Deslop banner. Cleanup applies the
project's behavior-preserving guidance, preserves unrelated work and staged changes,
and never schedules another review. Dispatch validates the chosen connection
and tool capability through the normal role resolver. Preferences stay unchanged.
A direct Deslop command cannot steer an active turn or change an unfinished goal.
Other steering retains its current-turn semantics and is not reclassified.
Combined implementation and cleanup remains an implementation request, receives
the chat's usual ending (passes only after a completed plan); it is not rejected
as a special mixed routing state. Classifier output is a validated role/reason
pair, never a model, executable command or generated rejection message.

The UI pass is the same kind of task for screens, Genesis's `ui-pass` task.
`assistantExplicitTask` names the task a message starts: a `genesisTask` of
`deslop` or `ui-pass`, a bare “Deslop”, or a UI pass message that
`uiPassRequest` reads — “UI pass” alone for the current task's changes,
“UI pass: <section>” (or on/of/for) for a named section, and “UI pass: the
whole app”. Both tasks share Deslop's admission, Senior resolution, refusals
(each with its own code) and `task` record; `assistantTaskPurpose` maps the
task to its purpose (`deslop`, `ui_pass`), which is also the turn's resolved
mode. Delivery sends a typed UI pass message's scope sentence as the request
Genesis renders, as Deslop's message carries its commit range; a message sent
with `genesisTask`, as Run in Passes sends a run, goes verbatim. A question
about the UI pass is ordinary chat.

Auto captures Router and the effective Senior–Junior pair, the actor, connection
identities and configuration revision before invoking the existing tool-free
classification workload in a separate non-project scope. Quick helper is not an
Auto dependency, except as the Router of a team member's lesson. The classifier sees the submitted text, attachment labels and bounded
three recent visible messages plus the current plan status, revision and bounded outline; it returns only a mode and reason. Its native reference
and any managed execution ID stay in the parent request until verified cleanup.
Helper callbacks merge that reference under the ordinary lock without overwriting
cancellation. A late native start is stopped before delivery; failed cleanup
blocks new work and is retried during reconciliation or explicit cancellation.
Vibe64 then rechecks the captured decision and sends the original request through
ordinary native delivery with a Senior or Junior instruction. Main chat uses both
existing changeover preparation and Send when the routed selection runs in
another orchestrator than the chat's current one. Returning
to Codex looks up its retained native history in the shared workflow storage,
even when the next turn selects a different model provider. Temporary chat scopes
the same owner to its own transcript and retained native bindings. Old provider-specific
bindings are not converted during routing. Failed native resumes retain their
saved identity and expose recovery actions; they never start a replacement thread
or send an automatic recovery prompt.

Live dispatch remains `sending` (or its review/planning equivalent) while its
attempted message ID and native thread are persisted before submission. An
interrupted attempt becomes `uncertain`; ordinary pending delivery never renders
as failure. The shared Main/temporary adapter presents unconfirmed delivery with
Retry and Cancel, and hides Edit until the outcome is known. A same-message
local uncertain receipt survives a conflicting saved failed routing projection;
its Retry action first inspects the common receipt before resubmission.
Live server routing keeps its original pending ownership. Checking reuses
the original message ID and the existing native receipt lookup, never a new send.
A canonical user-message receipt or accepted routing state supersedes a stale
local HTTP error. Recovery also settles saved receipts and clears routing errors
so confirmed delivery cannot keep the composer blocked.

One durable request record owns preparation, admission uncertainty and an optional
review or return-to-planning continuation. Stop cancels preparation and suppresses its late result.
Once cancellation and helper cleanup are saved, the Send response reports that
cancellation without competing with another chat for write admission.
After native admission it uses ordinary interruption. Native receipts prevent
duplicate delivery after a lost HTTP response. A failed classifier is retryable;
uncertain delivery checks acceptance before any resend, including while the
accepted native turn is active. It cannot become an accidental steering request. Unfinished preparation
after a server restart becomes visibly retryable. A new request cannot overtake
an unresolved pending request. Active-turn steering bypasses classification.

The original routing coordinator retains schema-8 workflow state
(`ASSISTANT_ROUTING_REQUEST_SCHEMA`, since `20261205-plan-review-only`) independently
of delivery: working/complete (a request never waits, since
`20261211-requests-never-wait`, which kept schema 8) plus
implementation/review/queued-start. Router picks only the model of a new Auto
request, Senior or Junior (`parseRoutingDecision` accepts `{ mode }` alone and
refuses any other field, a reason included): the owner, 22 Dec 2026, made a level
only a choice of model, for cost and speed, and Auto picks one per message. The
request is then the chosen level's own, admitted exactly as that level's
(`directWork` in admission), and Auto never switches model within it; its
workflow instructions are a Senior chat's (`assistantWorkflowInstructions`), and
the plan's Review and Deslop stays a plan phase on Senior
(`assistantWorkflowRole`). Implement plan, the plan's automatic fix and a queued
plan's build run on Junior in Auto without asking Router. A Senior, Junior,
Custom or Auto request from main chat is an implementation-stage workflow from
admission, and a request that runs a plan's pass is a pass-stage workflow;
generated Junior work, an explicit task in a lesson, temporary chat or Fix it,
an unfinished goal and temporary chats never are. Until 22 Dec 2026 Router also
gave a reason (conversation, planning, implementation or review), which made a
conversation request no workflow, a planning stage that could not implement
(`refusePlanningOutcome`), Auto's own workflow words and stage chain (Senior
plans, Junior builds, Senior reviews), all gone with it.

Router's prompt (`assistantRoutingPrompt`) picks from the latest message first:
Senior for making, changing or extending a plan (with the short replies seen
live misrouted as examples: "OK make the plan!", "IN THE SAME PLAN: …"), for
a question about a plan, for review or cleanup and for a hard design question,
Junior for implementing or continuing work and for everything else; an explicit
Senior or Junior in the message wins. Every turn's plan guidance says that
making, changing or agreeing to a plan never authorises building it
(`workPlanInstructions`). The plan command
acts as the running turn's role (`assistantPlanRole`: the routed role, also for
a turn that only answers, so a Senior chat's "Are you going to do it?" ticks the
plan as Senior and a Junior chat's as Junior; review for the plan's Review and
Deslop; Senior for a Genesis pass the person started and for a Custom chat's
turn, Deslop and the UI pass run by name (`genesisTask`, from Passes) among
them; none, read only, for Deslop or the UI pass typed on its own
(`typedOutsidePlan`, which plan start refuses too) or a turn with no working,
accepted request). Senior and Junior make, change, reopen and archive a plan alike, in any
chat mode, also in a turn that only answers (the owner, 22 Dec 2026: a level is
only a choice of model). Until then a Junior or conversation turn in Auto
handed a plan change to Senior's planning turn (`vibe64-helper plan handoff`,
`planHandoff`, `resumeImplementation`), which is gone with the rule it served. A role outside `PLAN_WRITERS` (none, Fix it with AI) hears
`readOnlyPlanRefusal` (`vibe64_work_plan_read_only`, in
`assistantRoutingRequests.js`) for a new plan, a scope change, reopen or
archive, while its ticks, State lines and Progress are saved: which turn it is
and how the person gets the change. While the plan is Building its chat's
request works it (`worksPlan`): its question or wait, a refusal, stall, Stop,
or a resume after a restart that could not be sent leaves the plan waiting for
the person with why (`waitWithRequest`, `records.waitForPerson`), still on, and
their next message carries it on. A turn that ends without a report it can act
on (none, a failed or interrupted turn, a report naming another turn, a plan
changed since) records no wait and ends nothing: its request stays open and
reads `unreported`, with Continue. So a plan never reads Working with nothing
to build it.

Any turn acts on what it was asked, at once: the act handoff, by which a turn
that might only answer or only plan ran `vibe64-helper plan act` and the same
request went on in a turn that could act (`assistantActHandoff.js`,
`handActionOn`, `actHandoff`, `continueActing`), is gone (the owner, 22 Dec
2026: a cheap conversation turn may act at once). `stopFinishedTurnBackground`
stays for the turn a new message ends (orphanTurn). The plan command refuses
`act` as an unknown operation. A saved request an earlier release left with
`actHandoff`, `planHandoff`, `resumeImplementation` or stage `planning` is
read as is and those fields are never read: nothing upgrades them
([state-upgrades.md](../../../docs/state-upgrades.md)).

A plan stays in Implementation until every item is built. Its implementing
turn reports the plan finished: handoff, or complete, at any level, from an
implementation turn on the active involved plan in Auto or in a Main chat
request that reviews its plan (`reviewsPlan`, set at admission for Senior, Junior
and Custom chats outside a goal, a lesson, Fix it with AI and a temporary chat;
`reportsPlanFinished` in `assistantRoutingOutcomes.js`). `recordOutcome` takes
that complete as a handoff and refuses the report while `workPlanStep` finds an
item still `- [ ]` (`vibe64_assistant_workflow_plan_items_open`, naming it).
Any turn reports any outcome, Senior's or Junior's alike (the owner, 22 Dec
2026); until then Auto's Junior could not complete
(`vibe64_assistant_workflow_completion_senior_only`) and a direct chat's
complete of an involved plan outside its Review and Deslop was refused
(`vibe64_assistant_workflow_plan_handoff_required`). Only the plan's Review and
Deslop completes the plan itself (`vibe64_work_plan_review_completes`).
Plan guidance and implementation turns carry `PLAN_ITEMS_TOGETHER`: items are
small with their real dependencies, every ready item runs at the same time with
its own helper or subagent and is split again into subagents, each helper's
brief carrying the "Checks on test machines:" paragraph where the session
guidance has one, and pieces that share files, a database or a Preview, or need
another's result, run in turn (the same words as `WORK_IN_PARALLEL_LINE`, from
`PARALLEL_WORK_CHECKS` and `PARALLEL_WORK_SHARED_STATE`);
delivery adds a note naming every
ready item to start now (`workPlanStartNote`: every item it depends on built,
not blocked, not already working) and any item blocked on the person, which
holds back only the items that depend on it. The refusal of a finish report
lists every item still `- [ ]`, blocked ones marked. Delivery also records, as
each implementation turn starts with an active plan, its items' key
(`workPlanItemsKey`: marks, State and Checked lines) and the source as it is
(`turnSourceStart`: each repository's HEAD and each changed file's content id)
as the request's `planTurn`; `refuseUnmovedPlan` refuses that turn's continue,
handoff or wait on the plan when the key did not move and a file's content
changed during the turn (`turnChangedFiles`: a file changed now whose content
differs from its recorded one, or from the HEAD of then), naming the files
(`vibe64_assistant_workflow_plan_items_unmoved`). A person's Save during the
turn, and HEAD moved by Save or Update, change no file's content, so they are
never the turn's change, and Progress alone never satisfies it. Implementation turns are also told that no step of a plan runs the whole-project checks
(`workPlanInstructions({ fullTestSuite })`): each item runs its own focused checks; with the chat's
"Run full test suite after plan" switch off they hear that the plan is Done once
its Review and Deslop completes it, or, where the host has a quick check, once
that passes (`PLAN_NO_FULL_TEST_SUITE`), rather than that the suite follows. Only reports
without progress count toward the two turns that stop the work (`stalledTurns`);
no limit counts automatic steps. The person's message that carries a waiting
implementation on, or their Resume, follows the plan as it now is.

Stop ends the turn. A message admitted while the saved request is stopped and
its own native turn still runs (`isStoppedTurn`) is never steered into it:
admission waits for that turn to end (ten seconds at most), then routes the
message as a new request, and refuses it unsent
(`vibe64_assistant_routing_stopped_turn_ending`) when the turn outlasts the
wait. A steer sent without the lock leaves such a message to that admission, and
a steer of a stopped request (`isStoppedRequest`) is admitted as a new request
rather than refused as the steer of a finished turn, since the composer still
offers steering while the stopped turn ends.

Nothing runs by itself at a turn's end, and no pass ever does, with one
exception: the plan's Review and Deslop. Once a reported finish is accepted, the
turn's end (`afterTurn`) starts it, once (`startPlanReview`): the same request
moves to the review stage with `planReview`, on Senior's review purpose (a
Custom chat's on its own model; never configurable), its display message
**Senior reviews and deslops the plan's changes.** Its message
(`assistantPlanReviewMessage` in `assistantFinishing.js`, through
`prepareFollowup`'s `planReviewMessage`) has it read every page of Plan and
Progress, review the plan's changes against them and verify every item against
the code as it is now, fix what it finds within the plan's scope, each fix
proven by a test that failed first, then deslop the same changes without
changing what they do, run the focused tests for what changed and no
whole-project checks, and end Done (every item `- [x]`, the plan completed with
the plan helper, its final reply the plan's one closing message), Needs you
(numbered questions with recommended answers; wait), or with rework moved back
and handed off, whose next finished report starts a fresh Review and Deslop.
Genesis's requests for Review and Deslop over the plan's changes are the
message's last paragraphs (`planReviewRequests` in `planPasses.js`: each pass's
`sinceBase` request from the after-plan base, which Genesis never records), so
Genesis recognises each run; a pass Genesis can't run here is named and the turn
does that part itself. It never sends a pass's own `whole` run, which reads every
file and is a pass run: when the session's history names no base, it sends no
Genesis request, and its `[Vibe64: …]` note (`NO_PLAN_BASE`) tells the turn to run
neither pass over the whole app and to say in its reply that the plan had no
starting commit. Nothing records
either pass for it: a plan's Review and
Deslop never count as those passes (below). Its plan role is
`review` (`assistantPlanRole`). Its complete is refused unless the plan is
completed (`vibe64_assistant_workflow_plan_incomplete`) and its scope is the one
the review found (`vibe64_assistant_workflow_plan_changed_in_review`), so an
item that names the whole run (a plan made before this rule) is rewritten, as a
plan change, into what the review proves, with continue, and ticked in the next
turn. When the review can't start at that turn's end (a chat without automatic
steps, a goal active) or its delivery is refused, the plan waits for the person
there ("its Review and Deslop needs your message to start"). It is never decided
again at a later turn's end: only the person's next message, or their Resume,
starts it. A Review and Deslop that asks the person something makes the plan
wait too (`question`): their reply carries it on, the review starting again
with the reply first (`PERSONS_MESSAGE_FIRST`).

What carries a plan on is described with the plan's state below
(`planActionStep`, its one action `continue`): the person's own message while
the plan is on, or their Resume (`planAction: "resume"`). The plan's old
`passAction` values are refused, unsent (`vibe64_assistant_routing_pass_action_invalid`:
"That plan action is gone: send a message to carry the plan on, or choose
Resume."). At a built plan it starts its Review and Deslop, on Senior in a
Senior, Junior or Auto chat and on a Custom chat's own model; a plan not yet
approved refuses it (`vibe64_assistant_routing_plan_not_approved`). It follows
one rule in every Main chat request, a lesson's and Fix it with AI's too (7 Dec
2026: a lesson's stopped plan had no way on), and a lesson's implementation
goes on at every level, as Main chat's does (the owner, 23 Dec 2026;
`ownWork` in admission); a request that works no plan of the chat's own is
told to choose Auto (`vibe64_assistant_routing_plan_requires_auto`); temporary chats,
generated work, explicit pass runs and a goal never carry a plan on. Pause and
Resume are refused there too, unsent (`vibe64_assistant_routing_plan_action_main_chat_only`,
`vibe64_assistant_routing_plan_action_goal`), as the card never offers them.
Resume beside a turn that isn't the plan's, or a message still being prepared,
is refused unsent ("The AI's turn is still running: choose Resume once it
ends.", `vibe64_assistant_routing_plan_resume_turn_active`), and a waiting
plan's Retry beside any turn, check or preparation the same ("choose Retry once
it ends."): only the plan's own running work, or a paused plan's wait, takes the
flag alone. Colleague's message, like
another session's, never joins a plan between its turns
(`vibe64_assistant_routing_colleague_message_plan_between_turns`), and a request
from either works the plan only when it already does (`planInvolved`;
`worksPlan`). A paused plan starts no Review and Deslop
of its own, also where an earlier editor checked it before that review
(`reviewFirst`): Resume starts it.

`finishPlan` (`assistantRoutingPlanFinish.js`) is how a plan finishes: once the
Review and Deslop reports complete with the plan completed, routing archives it,
records the next plan's base (`rememberAfterPlanBase`) and, while `autoSave` is
on, writes the save notice and calls the Sessions-owned completion handler after
its lock (`saveFinished`), which runs the ordinary Save once, connected copies
included; routing writes its short result note to chat. The plan's changes are the changes since the base
(`afterPlanBase`): the `after_plan_base` metadata commit while HEAD's history
still holds it, else the merge base of HEAD with the session's canonical
commit. A Save that reconciles, or an Update, rebases the session's work and
leaves a recorded commit outside that history, where a diff from it would hold
others' changes too; after a Save the canonical commit is the save commit. The
base is the session's HEAD when a plan is made (`new`, whatever an earlier plan
recorded: E71, 8 Dec 2026, a base from 29 Nov stayed a new plan's after 258 saved
commits came in by Update, and its Review read them all), is recorded when a plan
is reopened with none recorded (through the plan command or Vibe64's own restore),
and when a plan finishes. Each time Vibe64 sends the plan's Review and Deslop
(`planReviewMessage`), it records that it was sent, the time in the
`plan_review_commit` metadata key, which keeps its old name so no record moves
(`rememberPlanReviewSent` in `afterPlanBase.js`; until 24 Dec 2026 it held a
snapshot commit of the working tree, which the deep-run gate read, and a review
sent before then still reads as sent), so a resumed or retried review goes on
from where it stopped (`planReviewSent`); no snapshot is taken and the message
carries no snapshot note; recording a plan's base clears it. Routing reads the plan for every Main chat request
(Auto or a direct chat, a lesson's, a pass's and another session's message
too, those that never report it finished included) and wherever a request
carries it on or names its revision, and an unreadable plan refuses each the
same way (the owner, 23 Dec 2026); a Fix it with AI chat, a temporary chat and
Vibe64's own requests never read it there. Auto's routing no longer checks
Senior's review model before it routes (`resolveAssistantPurpose` in
`assistantRoutingAssignments.js`): the request's own turn checks the model it
needs. When that Save answers `vibe64_session_save_update_required`
(newer saved work under the session or a connected copy), the handler
(`saveAfterCompletedPlan`) runs the ordinary `updateSessionWork`, task and
publications included, then Save again; it stops only when that Update fails,
its note naming the conflict's repository and files (or the Update's own
message) and the Update notice's Fix it with AI.

Every pass turn the person starts (Deslop, the UI pass, any other) covers the
connected repositories the app is built from: in a session with connected
copies, delivery passes their names (`connectedCopyNames`, from
`sessionConnectedCopies`) to `assistantModePrompt`, whose pass instructions
(`connectedPassScope`) name each `../connected/<name>`, take them into the
pass's scope as this repository (a whole-app or section run reads and fixes that
code wherever it is; a run over changes reads the changes made in the copies
too) and ask the final reply to say which repositories it covered. Genesis gets
the copies too: every listing of a session's passes is `listSessionPasses`
(`planPasses.js`), which gives `listGenesisPasses` the copies' roots
(`sessionConnectedRoots`, none when their records are unreadable) beside the
session's source, and the runtime's `renderPrompt` gives `renderGenesisPrompt`
the same roots, so a Genesis that reads them sizes a Deep run and the Master
pass over the copies' files and names the copies in a whole or deep run's PASS
RUN scope, which its checklist follows; an older Genesis ignores them
(`sessionPassListings.unit.test.js` refuses a listing or prompt made anywhere
else).

Whether the chat's request works its plan is the plan's own state's to say
(`worksPlan`, 11 Dec 2026), never the request's fields: Building, the chat's one
request is the plan's, however the plan started (Implement plan, Resume, the
person's message that carried it on, or the AI's `plan start`); Checking, the
request that runs the
check is (an AI check turn's, or the one the host's check started under), and a
message beside the host's check is a request of its own. That one reading decides
whether a message joins the plan, whether Stop, an interruption or a turn's
unfinished end leaves it waiting for the person, and whether a turn's end moves
it on (and only while the plan is on) (11 Dec 2026,
a project: Stop ended a request whose AI had started the plan, and the plan stayed
Building with nothing running, as the request's fields said it wasn't the plan's).
Once the plan is gone (archived), no state is left to say so: a request that was
one of its steps (`wasPlanStep`: `planInvolved` at its Review and Deslop, an
implementation from it, or Senior's start of it from the queue, by its stage alone) can't
outlive that plan, however it ends: `endWithPlan`
completes it and clears its follow-up, outcome, error and answer wait
(`STEP_FIELDS`), so nothing of a plan that is gone is offered. `finishPlan`
ends it so, as does a plan completed during a goal and archived at once. The
person's **Archive** (`changeSessionWorkPlan`, under the session's agent-write
lock, which routing's own writes take) calls routing's `planEnded`, which ends
the saved request when it carries the plan and its turn has ended; one whose
turn runs is refused the archive, and any other request stays as it is. A
turn that archived its own plan (as the person asked it) ends its request at its
end (`endedWithPlan`), whatever it reported; a plan that can't be read is not
taken for ended. Check delivery of a request whose plan is gone ends it the same
way and sends nothing (`{ ok: true, delivered: false, status: "complete" }`). A new plan Senior's own turn makes current in
its place (`new` with `archiveCurrent`) leaves a current plan, from which the
request goes on as its step's rules say: plans carry no identity across
revisions that would tell a replacement from a rewrite.

A plan's state is kept simple (the owner, 7 Dec 2026: "We need to keep the state
machine SIMPLE. Really, really SIMPLE."), and since 15 Dec 2026 a plan is on
until the person pauses it (the owner, 14 Dec 2026: "It's insane that it asks
me to retry"; a project's bar said a plan had stopped while its work was done).
One record beside the plan keeps it (`plans/state.json`, schemaVersion 2,
`readPlanState`/`writePlanState` in `assistantWorkPlan.js`, which refuse any
other schema as unreadable): `{ on, phase: "building" | "checking", at, part?,
waiting?, automaticFix? }` (`shared/planState.js`). `on` is the person's flag:
only Implement plan, the AI's `plan start` on a plan with no record, and Resume
turn it on, only Pause turns it off, and nothing Vibe64 does by itself changes
it (`records.recordPhase` keeps it). `phase` is where the plan is: Building
(its items, then its Review and Deslop) or Checking (its final check, with the
running part as `part`). `waiting` is there only when the plan can't go on by
itself (`planWaiting`: `kind` one of `question`, `ended`, `stalled`,
`interrupted`, `outside`, `check-failed`, `check-not-run`, `check-stopped`,
`check-stale`; `why`, the words after "Waiting for you: ", `PLAN_WAITING_WHY`
by kind or the wait's own, or for `outside` the AI's `waitsFor`; the message
the AI reads; and for a final check the part, its first 20 error lines, the
check's id and log command, and `owed`). `automaticFix: "used"` records the
failed final check's one automatic fix. `records.recordPlanState` writes it and
publishes `work-plan-changed` (and `plan-state-changed`, except for a running
check's part); `records.waitForPerson(context, waiting)` records why it waits
only where a record exists and waits for nothing yet (the first reason stays),
aborting a final check still running (`runningChecks`), in the phase it was in;
`records.setPlanOn` writes the flag. What carries a waiting plan on writes the
record afresh, Building and on, without `waiting` (admission's
`recordPlanState`), or Checking (`records.recordPhase`, which keeps the flag and
`automaticFix` and drops `waiting`). The plan summary's step carries the record (`step.planState`), so the
plan bar and the next step read it with the plan, through one derived view
(`workPlanState`, top wins): `done` (completed with no record), `paused`
(`on: false`, which hides `waiting` until Resume), `waiting`, `checking`,
`working`, or `ready` (no record: Plan ready). No record is a plan not running;
archiving or replacing the plan drops it, and nothing else is read for it (no
reading of an earlier editor's request: there is no past, 10 Dec 2026). The
state upgrade `20261215-plan-on-flag` (`planOnFlagUpgrade.js`) moved every
schemaVersion 1 record before this release reads them: Building and Checking
stay on; a plan the person stopped (or a message stopped) is paused, waiting
with `check-stopped` when it was stopped in its final check (so nothing reads it
as a check still running); a stop's message in Retry words gets this release's
words (`RETRY_WORDS`); the AI's
`wait` is `outside`; every other stop is waiting with its reason as its kind
(and `automaticFix: "used"` after a stop that followed the fix); an earlier
editor's failed `verification.json` became a `check-failed` wait and the file
went; a record it can't read stops the upgrade with its path.

Implement plan, Resume and the person's message that carries the plan on start
it Building, on (admission's `recordPlanState`; Resume at a plan whose next
step is its final check only turns it on, and the check marks itself
Checking). A plan the person approves by asking in chat starts when the turn's
AI runs `vibe64-helper plan start` (no input) before any work on it, as the
plan guidance tells an implementing turn (`workPlanInstructions`), so the plan
bar says Working from the start, never "Plan not started yet" while the plan is
being built (11 Dec 2026: a project's bar said so for the whole turn that built Plan
B). Routing's `startPlan` (`assistantRoutingHandoffs.js`) checks, under the
routing lock, that it is the running request's active native turn and not
Deslop or the UI pass typed on its own (`typedOutsidePlan`,
`vibe64_assistant_plan_start_task`; a Genesis pass the person started, Deslop
and the UI pass run by name from Passes among them, may start its plan, and
every other turn may act, 22 Dec 2026), with an active plan: a plan with no record becomes
Building and on, one already running stays as it is, and a paused plan is
refused (`vibe64_assistant_plan_start_paused`, `PLAN_PAUSED_REFUSAL`: "The
person paused this plan: only their Resume turns it back on."). Building, the
chat's request works the plan (`worksPlan`), so Stop, a turn that ends
unfinished and Pause act on it however it started. Only an explicit start
builds a plan (23 Dec 2026): a Senior or Junior turn's plan write (a Genesis
pass's and a Custom chat's turn's among them, as Senior) that marks
more items built than the plan had, on an active plan with no record, is
refused before anything is saved (`refuseUnstartedBuild` in
`agentSessionCommand.js`, `vibe64_work_plan_not_started`). The refusal tells
the AI to build only when the person asked, to run `plan start` and tick
again, and, asked only to change the plan, to tick nothing built, so the plan
stays ready (23 Dec 2026: a Senior chat asked only to add an item ticked one
built, and the backstop that then started the plan from that tick had it
Building, reviewed and archived with no Implement plan). A turn the person
asked in chat that forgot `plan start` (a project's) hears so at its first built
tick, so its plan is Building from then. A paused plan keeps its ticks and
stays paused; Deslop or the UI pass typed on its own and a repair chat tick as
before. A report never
starts a plan: a turn that only made the plan reports on it too (11 Dec 2026,
a project: a Senior chat's new plan, waiting for approval, went Building on the
report and stopped as the turn ended). So a plan runs only once someone starts
it: the person's Implement plan or Resume, or the AI's `plan start`.

Two decision points read the flag (the gates named after them read it too). (1) A person's
message arrives (`route()` in `assistantRoutingAdmission.js`): while the plan is
on (`planRecord.on === true`), the person's own message (never Colleague's,
`fromColleague`, the request's `orchestrator` marker, nor another session's,
`fromAnotherSession`) with no final check of this server running is the plan's
next turn (`carries`): a running plan turn takes it as steering (`joinsRequest`),
between turns it joins the plan's next turn (`joinPlan`, below), and otherwise
`planActionStep(context, "continue", …)` starts the plan's next step with the
person's words first (`PERSONS_MESSAGE_FIRST`: "The person's message comes
first: answer it or do what it asks, then carry on with the plan."), the chat
showing their words; why the plan waited goes, and so does `automaticFix` when
it waited at a failed final check. While the plan is off, the message is an
ordinary request whose turn hears `PLAN_PAUSED_NOTE` ("This chat's plan is
paused by the person: answer or do what they ask without working the plan, and
don't tick it or report it finished."), and `recordOutcome` refuses such a request's report
that would tick the plan or report it finished ("The plan is paused: only the
person's Resume carries it on"). (2) A turn ends reporting
`continue`, `handoff` or a review's completion (`endOfTurn` in
`assistantRoutingOutcomes.js`): while the plan is on Vibe64 goes on (the next
turn, the Review and Deslop, the final check); while it is off the request ends
(`status: "complete"`) and nothing starts, the phase left as it is. A turn
whose last words ask the person waits for their answer instead, whatever it
reported (`questionAtEnd`). The same
gate guards the handoff to the Review and Deslop, the review's completion to
the check, a final check's automatic fix and report turn, and what a check
owes at a turn's end (`owedAtTurnEnd`).

The person's Pause and Resume are `planAction: "pause" | "resume"` on the
plan's existing route (`controlPlan`, under the session's lock): only the
person's, never Colleague's or another session's
(`vibe64_assistant_routing_plan_action_not_person`). Pause writes nothing to
the chat; Resume writes only the request it starts. Pause turns the flag off and interrupts nothing: a running
turn, or a running final check, finishes and records its result (a check that
passes while paused is Done, archived and saved; one that fails waits, without
the automatic fix or a report turn), and nothing starts after it; with no record it is refused
("There's no running plan to pause."). Resume turns it on; where nothing of the
plan runs (no turn of the plan, no check, no request being prepared, and the
plan not waiting) it starts the plan's next step as a request of the person's
own, with the message "Resume" and no words to answer (`planActionStep`):
implement, review or check. A plan that is on and waits for the person takes
Resume as its Retry: with nothing running it starts the plan's next step the
same way, as the person's message would, and with a turn, a check or a request
being prepared it is refused, unsent ("The AI's turn is still running: choose
Retry once it ends.", `vibe64_assistant_routing_plan_resume_turn_active`).
Otherwise Resume only sets the flag, and the running turn's end goes on, or, for
a paused plan that waited, its wait shows again and the person's next message
(or Retry) carries it on. `planActionStep` chooses the step by one rule: at a failed
final check (`waiting.kind` `check-failed`, outside a Custom chat) one more fix
and check (`fix`, the plan's implementation told what failed, as the automatic
fix is, a completed plan opening again for it); else a plan its Review and
Deslop completed goes to its final check (E75, 8 Dec 2026: a message paused
a project's plan in its Review and Deslop, which then completed it, and going on
reopened it as "Continue implementing", each report starting another Review and
Deslop); else every item proven is its Review and Deslop; else its
implementation (`implementationContinued`). It refuses only where nothing can
go on (`plan_missing`, `plan_not_approved`, `plan_requires_role`; a lesson's
plan goes on at every level, so none asks for Auto). Where the next step is the final check and the person
sent words, one plan turn on Senior answers them first
(`PERSONS_MESSAGE_BEFORE_CHECK`, `checkAfterAnswer`) and its end runs the
check; Resume runs it at once. At a failed check the person's words lead the
fix (`PERSONS_MESSAGE_BEFORE_FIX`). A message during the final check's AI turn,
between that turn's deliveries, is refused unsent ("The plan's final check is
running: send your message again once it ends.").

Building is the plan's implementation turns, each AI `continue` starting the
next with no step limit (unless its last words ask the person), then its Review and Deslop: once the implementing turn
reports the plan finished (every item built), one Senior turn reviews and
deslops its changes, proves each item and completes the plan
(`startPlanReview`); where it can't start by itself (no automatic steps, a
lesson, a goal, Fix it with AI) the plan waits for the person there, and their
next message starts it. Where Building can't go on by itself the plan waits for
the person, still on (`waitWithRequest` in `assistantRoutingPlanChecks.js`:
`records.waitForPerson`, the request ended with the plan, `endWithPlan`): a
question the turn asked (`question`, `NEEDS_ANSWER`: "The AI needs your answer:
your reply in chat carries the plan on."), the AI's `wait`
(`outside`, its `waitsFor`, read as "Waiting for: <what>"), two turns without
progress (`stalled`), the person's Stop (`assistantRoutingCancellation.js`,
`ended`: "you stopped the AI's turn"), a next turn that couldn't start
(`ended`: "the plan's next turn couldn't start"; one whose message may have left
waits for Check delivery instead, and one refused beside the person's own turn,
or the plan's own turn its engine resumed, waits for that turn's end, `stepWaitsForIdle`), or an interrupted turn
Vibe64 did not resume: its engine stopped it (an account change, a usage limit, a sign-out, a crash) or its resume
after a restart couldn't be sent (B2's `assistantRoutingInterruptions.js`, `interrupted`, its why what stopped it:
"the AI engine stopped", say; item 17, 24 Dec 2026: a plan is never left working with no turn running and nothing on
its way). Each ends the request (a running Master pass waits with it), so
nothing continues the plan but the person's next message. A turn that ends
without a confirmed outcome leaves nothing waiting: a turn's end is no act (the
owner, 22 Dec 2026), so its request stays open, the plan as it is, and reads
`unreported` (`requestView`): the AI stopped without saying where it got, with
Continue.

Checking (`assistantRoutingPlanChecks.js`) follows the Review and Deslop's
completion: the host's check runner (the optional
`vibe64.terminals.check-runner` capability; [host contract](../../../docs/host-check-runner-contract.md))
runs the whole Verification after the lock (`runWhole`, with an abort `signal`,
an `onPart` callback, called once per part as its check is made, with "part N of
M" and the part's `checkId`, which the plan bar shows while the plan is
Checking whatever request a message made meanwhile (`reportPart` records
`part: { index, count, label, checkId }`, the record's `at` the part's start,
the flag left as it is, so `plan read` gives the AI the check to follow with
`vibe64-helper check follow <id>`; no person-facing text shows the id), and the
session's `tree`, `treeIdentity`, on which a part that passed doesn't run
again, so the next run goes on at the part where the check stopped: E79, 8 Dec
2026), running every part and reporting every failing part, which the plan's
one wait names with each part's files, first lines and log (`checkStop`; E80, 8
Dec 2026: stopping at the first failing part made one fix round per failure),
until the parts that ran have failed 20 tests between them: the host then runs
no further part (`notRun`) and answers `stoppedAfterFailures`, and `checkStop`
leads the message with "Stopped after 20 failing tests: something systemic is
likely." and makes the line "Waiting for you: the final check stopped after 20
failures" (every part of a whole run also gets `V64_TEST_MAX_FAILURES=20`, so a
runner that reads it stops mid-part); the plan panel names the plan's state in
a word (`workPlanStateWord`: Working, "Checking · part N of M", Waiting for you,
Paused or Done; never "Completed" while its final check runs), and the plan bar
reads "Plan: waiting on background commands · the full test suite, part N of M
(label)" (`workPlanStatusLine`); without a runner one AI turn runs it
(`wholeChecks: { status: "run" }`, the `checks` intent: it runs every entry,
reports every failure, fixes nothing) and its `complete` is the pass, anything
else the failure. Only a plan its Review and Deslop completed is checked: one an
earlier editor sent to its check while still active goes to that review first
(`reviewFirst`), from `beginPlanCheck` or an AI turn's pass, never archived
unreviewed. A check Resume or the person's message starts runs detached from its
request's preparation, tracked as routing's shutdown work, so its answer and the
person's next message never wait for it. A pass is Done: `finishPlan` archives
the plan and saves the work; an error as the check ends (a notice, the archive)
leaves the plan waiting with `check-not-run` and that error. A failure, or a
check that couldn't run, leaves the plan waiting with one message (`checkStop`,
`planWaiting`): the failing part, its first error lines (`firstLines`) and
`vibe64-helper check follow <runId>` for the full log. A check the host answers
`stopped` (the AI's `check stop` at the person's word; the person's own Stop
leaves the plan waiting first, `check-stopped`) waits with `check-stopped`,
"the final check was stopped", and no AI turn explains it: nothing failed, and
the person's next message runs it again (11 Dec 2026: public's "general" was
told its stopped check "couldn't run", and the AI asked why). A pass on a tree
a message's answer changed meanwhile counts for the tree it ran on only: the
plan waits with `check-stale` ("the code changed while the final check ran"),
never rerun by itself. Nothing reruns a part or blames an item. A failure
(`check-failed`) while the plan's one automatic fix is unused, the plan on, a
turn allowed now (`ownTurnWhen`) and the chat not Custom gets that fix (the
owner, 9 Dec 2026: "AI fixes it, re-checks once, AND if it STILL fails, Stop,
but always explained clearly why ... written in the ai message, not in a ...
banner"): `checkEnded` hands it to `fixOnce`, which records `{ on: true,
phase: "building", automaticFix: "used" }` (reopening a completed plan), notes
`AUTOMATIC_FIX_NOTICE` in the chat ("The plan's final check failed: Vibe64 has
the AI fix it once, then runs the check again.") and delivers the fix turn
itself (`prepareFollowup`, `fixRequest`'s automatic branch, `deliver`), as
`startPlanReview` delivers Vibe64's own turns; a delivery it can't make leaves
the plan waiting. The fix goes through its Review and Deslop to the check
again, and the check's next failure, or any failure with `automaticFix: "used"`,
leaves the plan waiting for the person, still on (`CHECK_FAILED_AFTER_FIX`: "the
final check still fails after one fix"); their next message is one more fix and
check, and gives the automatic fix back. A host's run that left the plan
waiting (failed after its fix, or couldn't run) gets one Senior report turn
(`reportFailure`) on the chat's request as it is (the check's own, or the
answered message's that replaced it, E81), shown as "What failed in the final
check?" or "Why couldn't the final check run?". Every message Vibe64 sends the
AI by itself (`deliver`'s automatic follow-up: a plan's next step, its Review
and Deslop, a report turn, the automatic fix; not the person's message or
Resume) is Vibe64's in the chat: its turn carries `actorId` "app"
(`conversationReviewActorMetadata` keeps it over the person who sent the
request) and the chat shows it as Vibe64's row, never the person's bubble
(`conversationTurnPresentation`; 11 Dec 2026, the owner saw "Why couldn't the
final check run?" in their own bubble and asked who wrote it). It checks the
environment first (`CHECK_ENVIRONMENT_FIRST`) and writes in its reply what
failed (the parts and test files), why, what was tried and what the person
should do (`reportWords`: "tell me when it's sorted: your next message carries
the plan on and runs the check again", a decision, a fix outside the code); it
fixes nothing and changes nothing the plan's record says. The automatic fix and
the report turn start only when Vibe64 may take a turn (`ownTurnWhen`: a chat
that takes automatic turns, no goal running) and the plan is on, the fix not in
a Custom chat; while a request of the person's is unresolved (its answer runs,
is being sent, or asked them something) the wait owes them (`waiting.owed:
"fix" | "report"`), and the end of that request's turn starts it through the
same path, once (`owedAtTurnEnd`; the person's Stop of that turn drops it, and a
paused plan keeps it recorded). The AI's own check turn is its own report. With
the chat's "Run full test suite after plan" switch off, a host whose runner has
a quick check (`runQuickCheck`, such as `jskit check`) runs it in Checking
instead of the whole Verification, before Save: its failure gets the same
automatic fix and wait as a failed final check, its pass is no full-suite pass,
and a project without one is Done with the skip notice. Without that
capability, `beginPlanCheck` never enters Checking: the plan is Done at once
(archived, saved as automatic save says, one notice that the suite was off, no
full-suite pass recorded), and a plan carried on at a check that waited
earlier finishes the same way (`verification: "skipped"`). Only an orderly
restart (a planned stop or an update, `restartResumes`) keeps Checking, which
runs the whole check again (`reconcile`); a crash leaves the plan waiting. A
Checking record never outlives its check: startup recovery
(`serviceTurnRecovery.js`) also visits a session whose plan reads Checking
whatever its request says (a message may have replaced the check's request,
E81), and `reconcile` leaves waiting a plan that no check runs or resumes (no
running check, none on this server, and a Checking record written before this
server started, `checkingBefore`, so a check this editor is ending keeps its
own end, and a message this editor answered first changes nothing), with kind
`interrupted` and `CHECK_INTERRUPTED`, "Vibe64 stopped during the final check":
the person's next message runs it again. A passing full test suite (a host's
run, or the AI's check turn reporting `complete`; never a skipped one) is
recorded for the Full test suite reminder (`recordFullTestSuitePass`, see
Passes below); a failed write is logged and never holds the plan up.

Whether a session waits on background commands is read from that one record:
`planChecking` (`assistantWorkPlan.js`, beside `readPlanState`, Main chat only)
is true only for a record in Checking that waits for no one (paused or not: Pause
lets a running check finish), and every place that shows a session's state
reads the same record (the terminals service's `planState(sessionId, { runtime
})`, from which the session list derives `planChecking`, `planWaiting` and
`planPaused`); no other state is written. While it is true, idle-project closing
skips the project (`plan-check-running` in `serviceProjectRuntime.js`), the next
step shows the running card with ▶, Pause and Stop even with no AI turn (right
after Resume included), and Stop stops the check: routing's `cancel` and
`stopWithoutLock` answer true when all the request had running was the host's
check (`onlyHostCheck`) and they left the plan waiting (`check-stopped`), so
`stopRequestAndTurn` interrupts no turn that doesn't exist and reports no
failure; neither touches the flag. The chat's working line reads "Still working
· waiting on background commands (the full test suite, part N of M)…"
(`backgroundWorkLabel` in `src/lib/vibe64BackgroundWorkLabel.js`, from
`workPlanBackgroundWork`; the short form `BACKGROUND_WORK_SHORT`, "Waiting on
background commands", is the session tab's tooltip). A turn that starts while
the plan is Checking hears `PLAN_CHECKING_NOTE` (the check keeps running, only
the person's Stop stops it, and a code change makes its result not count).

The person's message never stops or pauses a plan; only Pause holds it, and
Stop ends the AI's turn, leaving it waiting (items 31-34, 8 Dec 2026, the owner:
"A plan continues when a person speaks"). Steered into the plan's running turn
(the plan on), it joins that turn (`joinSteering`; the AI's report stands until
it reports again, one truth, 22 Dec 2026) and the plan goes on: the turn's end
acts on its report as long as the plan is as the report found it. Steered as
that turn ends, and started by the engine as a turn of its own, it carries the
plan: the step the ended turn decided waits for its end (`stepWaitsForIdle`,
above). One exception: a Review and Deslop that completed
the plan, and whose final reply is there, goes to the final check at its turn's
end, report stale or not (`afterTurn`; the owner, 11 Dec 2026, after a status
question ran public's whole review again). The plan's state decides, and the
check tests the code as it now is. Sent between the plan's turns while it works
(`worksPlan`: the plan is Building and on, Senior's change to it too), it joins
the plan's request as accepted steering (`joinPlan`): the chat shows the bubble
at once (`writeMessage`), no request of its own is dispatched, and the plan's
next turn carries it in its "Accepted steering" line (`steeringLine`,
`prepareFollowup`); where that turn's delivery is unconfirmed (`continuable`),
the message checks it (`continueRequest`), sending the step once as it was
prepared. An entry stays `unanswered` until a turn's delivery receives it; one
no turn will receive (its request ended, its host check runs, or the plan waits
for the person or is paused, `takeUnanswered`) is sent after the turn as one
request of the person's own, "Answer my message above." (`answerJoined`), so a
message is never lost. Between turns, a message with attachments
(`vibe64_assistant_routing_attachments_plan_between_turns`) or a named pass
(`vibe64_assistant_routing_<code>_plan_building`) is refused unsent, since a
follow-up turn carries neither. A message asking to change the plan reaches
the building turn, which changes the plan itself, Senior's or Junior's alike, the
plan Building throughout. While the host runs the
final check (`checkRunning`), a message ends the request working the plan and
goes to the AI as a request of its own, and the check goes on to its end:
`runPlanCheck` applies its result to the plan while it is Checking, with the
check's own request as it was (`pending.request`, never saved over the
message's), and a pass on a tree the answer changed leaves the plan waiting
(`check-stale`; E81, 8 Dec 2026: only Stop stops a check, and Stop reaches a
check running beside a message's answer too). A message from another session
(`projectMessage` in its `turnMetadata`, `fromAnotherSession` in admission)
never carries a plan on, pauses or resumes it, whatever its state or Router's
reading: it is never a plan stage (`stage` null, no workflow, no plan), it never
joins a building plan between turns or reports one finished, steered into the
plan's running turn it reaches that turn and the plan goes on, and, between two of the plan's turns with no
check running, is refused unsent
(`vibe64_assistant_routing_project_message_plan_between_turns`: "Send it again
once the plan's next turn runs or the plan waits for the person.") rather than
end the request working the plan; its turn hears `PROJECT_MESSAGE_NOTE` (8 Dec
2026: another session's "please update" started a plan the owner had not
approved). Colleague's message (`fromColleague`, the `orchestrator` marker its
MCP door sets) never carries a waiting plan on, pauses or resumes it: while the
plan waits it is a request of its own, whose turn hears `PLAN_WAITING_NOTE` and
whose report can't tick the plan or report it finished (`waitingReport`); like the person's, it still reaches a running plan turn as
a steer, and between two of a working plan's turns joins the next one
(`joinPlan`). A fix of a failed final check, the automatic one or the person's
(`fixRequest`), tells the AI the failed message, first lines and log, with
`CHECK_ENVIRONMENT_FIRST` before "Fix what failed" so failures the machine
caused don't send it chasing bugs in the app, and `finalCheckRules` (10 Dec
2026: an AI "fixed" a test machine's overload by undoing a project's seven-part
split): the parts that failed, that nothing changed or only the failing test
files reruns only what failed while any other change reruns every part, that a
failure the machine caused gets no code change but an explanation and the
check runs again, and that the Verification's split into parts is the person's
decision; a plan its Review completed opens again for the fix, whose finished
report goes through the Review and Deslop to the check again (only while the
chat's full test suite switch is on: off, the fix's words promise only the
Review and Deslop). A plan not running with items built and no record (an
earlier editor's half-built plan, or one whose record a failed archive cleared)
offers Implement plan on the plan's line (`assistantNextStep`). The plan's
Review and Deslop stays light and never counts as Genesis's Review or Deslop
pass (the owner, 13 Dec 2026): `finishPlan` records neither, whatever its final
check found, and nothing else does; a pass's record moves only when the pass
itself runs. A host's report of the machine reads each active plan's state
(`readVibe64ActivePlans` in `workingTurns.js`, which reports a waiting or paused
plan as `"stopped"`, so the host's report keeps its contract). The Colleague
guides `docs/colleague-usage/plans.md`, `docs/colleague-usage/plan-steps.md`
and `docs/colleague-usage/full-test-suite.md` explain it to the person, and
`docs/design/simple-plan-machine.md` records the decision.

A pass the person starts is an ordinary request of its own and never joins a
running plan between its turns (refused unsent until that plan is paused or
ends); a Genesis pass makes its own: Run in Passes sends its `genesisTask` with its run (`explicitPass`,
refused unsent with `vibe64_assistant_routing_pass_unknown` or
`vibe64_assistant_routing_pass_unavailable`), Run for several sends `passes` with
one `passRun` (`passesRunRequest` in `planPasses.js`: Genesis's request for each
pass's run, in its Master pass order, one after another in one request), and
both run in their own Senior turn (a Custom chat's on its own model). Deslop
or the UI pass typed on its own (`typedOutsidePlan`) updates a plan's ticks, State
lines and Progress but can't make, start, reopen or archive one or change its
scope (`assistantPlanRole` gives it no plan role; `readOnlyPlanRefusal`); a Genesis
pass, Deslop and the UI pass run by name from Passes among them, makes and builds
its own plan (see the running Master pass above), and a Custom
chat's other turns (a typed Master pass among them; a typed Deslop or UI pass is
read only there too) make and change a plan as Senior (`assistantPlanRole`
checks `typedOutsidePlan` before the chat's mode). A direct implementation turn that
reports complete changed only a plan; one that ends without reporting is an
ordinary reply. A direct request's first turn (`directWorkflowInstructions`,
implementation without a follow-up) is told that an answer, or work that changed
no files or plan with no decision waiting, reports no outcome and says nothing
about saving: it skips the plan read and outcome calls, and routing records the
ordinary reply complete with no Status message. Its follow-up turns always
report. Only the plan's Review and Deslop completes an involved plan; Junior and
Custom never do otherwise.

Work without a plan is not reviewed, deslopped or UI-passed automatically: the
person asks for those checks from Passes or by typing the request, and each
runs as an ordinary request of its own. The one automatic turn after
implementation is the plan's Review and Deslop.

The next step above the composer (`assistantNextStep`) is the one place that
decides whether something waits and what continues it. Nothing that waits
starts again by itself, except a goal at its usage limit, which Vibe64
continues once the limit resets. Precedence, top wins: a decision while the
plan isn't paused (questions the chat shows, or a request awaiting the person's
answer: with the plan on, "Waiting for you: …", "It asked 2 questions. Answer
below; your reply carries the plan on." and Pause, or Stop for a running
Master pass; otherwise "Needs you: …"
("The assistant needs you" without a stage), "It asked 2 questions. Answer
below; your reply goes back to it.", with no Stop: nothing runs, but for a
running Master pass's Stop, where every wait with no error and no pass plan
waiting for something else reads as a question); a running Master pass whose
wait carries an error and no pass plan's wait ("Waiting for you: the Master
pass", "Your next message carries the Master pass on.", the request's error in
Details, and Stop); a plan not yet started ("Plan ready: 3 items", or "Plan ready: 2 of 6 built", "Implement
plan starts …", with Implement plan and View plan); a paused plan ("Paused · N
of M built", "Resume carries the plan on.", Resume, never held by a turn, Stop
beside it while the turn Pause let finish runs); a plan waiting for the person
(`planWaitingLine`: "Waiting for you: <why>", or "Waiting for: <what>", "Your
next message carries the plan on.", Retry and Pause, and the wait's own message in
Details where no AI explains it); a request whose turn ended without a report
it can act on, nothing running (`unreported`: "The AI stopped without saying
where it got", "Continue sends its step again; your next message goes on too.",
Continue, and Pause while the plan is on); the chat's routing request when it shows,
which never waits (10 Dec 2026): a delivery left unconfirmed ("Did the AI get
…?", Check delivery), or a request that ended with an error ("Stopped before it
finished." and why, no action: the person's next message goes on); a request
the person stopped shows no card (its chat's stop entry and the snackbar,
`turnStopSentence`, name who stopped it, never "you"); a goal waiting for Continue
(`assistantGoalWaits`: paused, blocked or `usageLimited`, the server's
`RESUMABLE_GOAL_STATUSES`: "Goal paused", "Goal blocked", "Goal out of credit"
or "Goal waits for the usage limit", with "Continue starts its next turn." or,
for a usage limit that resets, "Vibe64 continues it at 13:35."; in Auto
"Choose Senior or Junior to continue it." and no action); what runs (the plan's
line), with Pause and Stop; the progress Vibe64 lost track of ("Vibe64 lost track of the
assistant", "Continue sends “Continue.” as your message."); a plan not running
with items built or at its Review and Deslop and no record (an earlier editor's
half-built plan), its line with Implement plan; otherwise the plan's line, or
"Plan done". The plan's actions show only where the person may act on the
chat's plan (`planControls`). The work is named as
the plan names it (`workPlanWork`: the item, Review and Deslop, or changing the
plan). Each action's kind says what it carries on: `check`, Check delivery
(`reviewAction: "retry"`, which only an uncertain delivery accepts); `implement`;
`goal` (`changeGoal("resume")`);
the plan's `pause` (`planPause` in `useVibe64Passes.js`, `planAction: "pause"`)
and `resume` (`planResume`, `planAction: "resume"`), which act on the plan
alone; and `lost`
(`continueConversation`, which sends "Continue." as the person's message, or
keeps a draft or attachments for review instead). What runs has Stop as its
secondary action (the owner, 29 Nov 2026: "we STILL need one here"), and Pause
as its primary while a plan works or checks; a waiting plan's secondary is its
Pause. The chat's `stopNextStep` is the composer's own
Stop (`requestAgentInterrupt`) while an answer runs, otherwise the background
work's Stop (`skip-review`, `interruptAgentTurn` in `serviceAssistant.js`);
both reach that one server Stop. Pressed, Stop shows "Stopping…" and stays
focusable (`v-pending`); refused, "It did not stop. Try Stop again." shows beside
it. A pressed
action shows "Continuing…", "Starting…", "Pausing…", "Resuming…" or
"Checking…"; a held one says when it becomes available, as its tooltip
("available when this answer ends", "… once your message is sent", "… once
your spoken message is sent").

The plan's line (`workPlanStatusLine`), which the next step and the problem
report read, comes from the plan itself: the plan summary's `step`
(`workPlanStep`: implementing, with how many items are built and tested and its
items not built by status, working, ready, blocked or waiting; its Review and
Deslop once every item is built; or completed) and the plan's own record
(`step.planState`), never the chat's request. It shows progress, never a
position, and never names an action, which the next step shows: "Plan: 2 of 6 built, 0 tested · working on: A and B · blocked: C",
naming the items State lines mark working (else the ready ones, which the
implementing turn starts together) and those blocked on the person; titles are
plain words (`plainTitle` strips emphasis, code and links), and "tested" counts
only items a test run Vibe64 recorded passed. Every reader of that count takes
the step from `currentPlanStep` (`assistantWorkPlan.js`), which reads the
plan's item checks: the plan view, the line a turn that carries the plan on
hears ("Continue implementing the plan (N of M built, K tested …)") and a
problem report's plan facts alike. A check counts while its item keeps its
number, title and Tests line, so a rewrite that adds items keeps the earlier
items' proofs and drops only a changed item's. "Plan ready" names the ready items
Implement plan starts. It
never says whose turn runs meanwhile: a message the person sends replaces an
ended request, or joins the running turn as a steer, so a turn running beside
one is not a request of theirs. A title its author ended with a full stop keeps
one where the line goes on after it (`workPlanTitleInText`), as does the
completed plan's archive notice. By the plan's view the line reads "Plan:
working · N of M built" (or "Plan: working · Review and Deslop"), the Checking
line above, `planWaitingLine`, "Paused · N of M built" (or "Paused · every item
built"), or "Plan done"; a plan with items built and no record reads "Plan
ready: N of M built", and the next step offers Implement plan where it can
start it. The plan
viewer exposes that step from its summary read, which reloads on every plan
change. While files changed since the plan's last update the line ends with
that count ("· 12 files changed since the plan's last update"), never with the
minutes, so the live status is not read out again as the clock moves.

How current an active plan is rests on facts only (`planSourceChanges`): a
source state is each repository's HEAD (the session's source and each connected
copy) and the paths `git --no-optional-locks status --porcelain=v2` reports
changed or untracked there, each with its modification time and size, at most
1000 per repository (past that a count says "or more"). Files changed since a
state are those HEAD's move touched, those changed now and not then or changed
again, and those changed then and not now. What one commit's move to another
touched never changes, so Git is asked for it once per repository and pair of
commits (`headChanges` keeps the last 256 answers, never a failure), and every
repository's move is read at once: a read after the first asks Git only for
each repository's status. The plan command's `new`, `write`,
`progress-write`, `reopen` and `checked` (`MARKING_OPERATIONS`), run by the AI,
write `plans/updated.json` beside `current.json`: when (the source state's
time, read before Git), how (`updated` or `checked`) and that source state.
`checked` takes the paired revisions and changes nothing else: it is the AI's
explicit answer that nothing needs a new mark. Each document has one name both
ways (`TEXT_OPERATIONS`): a read returns the Plan as `text` and the Progress as
`progressText`, and `new` and `write` take the Plan as `text`, `progress-write`
the Progress as `progressText`, so an agent reusing the name it just read sends
the right one. Each operation reads only its own fields (`OPERATION_FIELDS`:
that document, the paired revisions, `readThrough`, `archiveId`,
`archiveCurrent`, a read's `offset` and `limit`); `refuseUnreadInput` refuses
any other field and a missing or empty document, naming what the operation
takes, so a Progress sent as `text` is never accepted as an empty Progress.
Every turn learns these inputs from the session guidance each engine builds as
it starts or resumes the conversation (`VIBE64_PLAN_COMMAND_INSTRUCTIONS`,
[Genesis context](../understanding/genesis-context.md)), never only from an
earlier turn's plan guidance, which may be an older release's; a plan's pass
turn carries only its pass instructions. The session command server hands the plan route
the agent's own fields (`fields`), without the token, session and generation
that admitted the request. A plan replaced or archived drops
the record; a plan without one (from before it) reports its pair's save time as
`saved`, and an unreadable record leaves the time unknown without making the
plan unreadable. The summary's `current` carries `updatedAt` and `updatedHow`,
and the session's work-plan read adds `changedSince` (`{ files, more }`, read at
most every 5 s per record) for an active plan. `workPlanFreshness` turns them
into "Updated 47 min ago · 12 files changed since", which the viewer shows
beside the plan's progress, out of its live region, and exposes for the status
line; its minutes move on every 30 s.

No plan check runs at a turn's end and no follow-up note asks the AI to walk its
checklist; only the report of a turn that changed files without moving an item
is refused (above). The plan guidance (`workPlanInstructions`) tells every role
to keep the marks, State lines and Progress current itself, the last item too before its turn ends, and an implementation turn that
stops short of reporting the plan finished goes on with its next turn when it
reported continue, and otherwise moves nothing: the plan builds on and the
chat reads "The AI stopped without saying where it got" with Continue, or the
person's next message carries it on to its Review and Deslop (Resume, where
the person had paused it). A Junior chat's turn reports the plan
finished like any other in Main chat's own requests (`reviewsPlan`), so its
built plan goes on to the plan's Review and Deslop on Senior too.

Every workflow turn's instructions (`assistantWorkflowInstructions`, composed
by routing delivery for Auto and direct chats alike) end with how the turn ends
(`assistantWorkflowEnding`). A turn of any level implementing an involved plan
(`assistantContinuationInstruction`), or implementing while the plan it found at
admission is active, which only its outcome can say it involved, is
told that after a continue or handoff the piece of work continues automatically,
so its final reply reports what changed and what was verified without asking the
person to try, publish or deploy the work or offering next steps. Every other
turn keeps its normal ending, and a pass the person starts gets its own pass
instructions in place of the workflow instructions. Save is not a turn, so it adds no such line. Then every workflow turn hears how the
work is saved (`assistantSaveInstruction`), from the same `autoSave` switch the
automatic save reads (`savesAutomatically`): with it on, the agent saves each
finished and checked stage itself with `vibe64-helper session save` (after
`vibe64-helper session update` when the session is behind) and then tells the
other sessions it works with, and its note of what it saved, or that the work
will be saved automatically, comes after the complete reply and never replaces
it; with it off, the command refuses in that chat. A direct answer that reports nothing is told to say nothing about saving.
The plan guidance
(`workPlanInstructions`) is one text for every level, Auto's included, with no
line of its own for Auto (its `autoOutcome` line went with Auto's own workflow,
22 Dec 2026). Every claim about what follows a plan is true
where it is made: the guidance says a plan has no Passes section, that only its
implementing turn's report of every item built starts its Review and Deslop,
and that nothing else starts at a turn's end; a direct chat's outcome
instructions (`directWorkflowInstructions`) tell a request that reviews its plan
(`reviewsPlan`) that its report starts the plan's Review and Deslop, and any
other (a goal's, a lesson's, Fix it with AI's) that the person's Continue starts
it; and every turn is told never to start a pass on its own. They also say that
work finished in the turn, with no plan or in the Review and Deslop that
completed it, reports at once (complete, or handoff when it changed files
outside a Review and Deslop), never continue first, which is only for work
that remains (23 Dec 2026: adding an item reported continue, then complete).

A turn's outcome instructions are one text from one function
(`routingOutcomeInstructions` in
[assistantRoutingRequests.js](../../../packages/vibe64-terminals/src/server/assistantRoutingRequests.js)),
which delivery puts in the turn's opening message. An engine that compacts its
context mid-turn replaces that message with its own summary (16 Dec 2026: an Auto
implementation turn then ended without its outcome), so each engine owner JSKIT
runs (Claude's, Codex's and OpenCode's) gets one `afterCompaction` callback from
`serviceAgentProviders.js`: once it has compacted a running turn, it asks the
chat's routing (`afterCompaction` of
[assistantRouting.js](../../../packages/vibe64-terminals/src/server/assistantRouting.js),
read through that routing's own `open`: Main's session, or a temporary chat's own
record) and JSKIT steers the text back into the same turn as a host note. The text
(`compactionOutcomeInstructions`) is the same one rebuilt from the saved request,
and nothing while no request of that chat is working and accepted, or for a turn
delivery gave none. Claude names the native conversation, which
`claudeConversationHost.js` maps to Main or its temporary chat; Codex names the
session; an OpenCode Main turn's `application.conversationId` is its session. JSKIT
reports no compaction of a Codex or OpenCode temporary chat, which never gets
outcome instructions anyway (Auto is Main chat's only).

The admitted agent uses the existing authenticated session-helper socket's
`plan read` and `plan outcome` operations. The read supplies exact request/turn/stage
identity, including when there is no plan. Outcome accepts continue/handoff/wait/
complete, a bounded concrete explanation and progress boolean. The outcome
instruction, Auto's and a direct chat's alike, says the outcome only informs
Vibe64: the person sees the final response, never reasoning or tool calls, so
the complete reply, including any question, goes there. The owner checks
captured actor/access, active native turn and both involved plan revisions. Any
turn may report any outcome, complete included, at either level. Only the plan's
Review and Deslop completes an involved plan; the server still accepts complete
from a first turn that only answered, which then keeps its Status message. When
the Review and Deslop completes, the involved plan must first be explicitly
completed through its existing lifecycle operation.

After the exact native turn succeeds, continue retains role/stage; handoff moves
a plan reported finished to its Review and Deslop, that review's saved substantial in-scope rework back to
the implementation, and otherwise ends the work as finished ("Work finished", then auto-save per the chat's settings):
any other review's handoff included, since only the plan's Review and Deslop sends rework back, and a review
outside a plan is offered none. Save is a separate choice. A wait ends the request ("Waiting for: <waitsFor>"; a
plan's waits, and the person's next message carries it on); while the plan is paused, a continue or handoff ends the
request and starts nothing; accepted steering invalidates an older outcome and retains the running role; once the steered
turn reports again and succeeds, it advances, completes and saves as an unsteered turn would. Stop prevents late work.
Failed/interrupted turns, missing outcomes and changed plans end a reply-only request (`requestReports` false) with
why; a request that reports stays open, its plan as it is, and reads `unreported` with Continue, except after an
interruption Vibe64 did not resume, which leaves its plan waiting for the person. Missing
final-explanation proof ends the request with why. Two no-progress turns end it the same way (a plan's waits, `stalled`); the
person's message that carries the plan on starts that count again, and no limit counts automatic steps. Making a plan never authorises building it, as every turn's plan guidance says.

The same durable follow-up owner captures fresh message identity, full original
request, accepted steering, involved plan and recent visible messages. Ordinary
account admission, native questions/goals, identity checks, delivery inspection and
helper cleanup remain authoritative. Delivery has routing/pending/sending/uncertain/
accepted/failed states; workflow stage is never encoded into delivery. Saved receipts
win over interrupted transport errors. Retry only inspects the same receipt.
A restart never re-sends a message that may have gone out (uncertain delivery keeps Check delivery); a next step
whose scheduling it cut off is decided once at recovery, and any other step it left unsent ends, saying why (a plan's
waits for the person; Refused automatic steps, below); uncertain delivery keeps Check delivery. Explanations remain
persisted Status messages. Existing and projected outcome messages render collapsed under Workflow details,
without rewriting saved history; the newest one also says where a running, waiting or paused plan is now, in the plan
bar's words (`chatTurnsWithPlanState` in `src/lib/vibe64ChatDelivery.js`, "Plan: waiting on background
commands · the full test suite, part 2 of 4 (unit tests)"). When the current error is that saved outcome
explanation, the composer shows only actions. Separate delivery or cleanup
errors keep their own collapsed details and recovery controls. The submit owner
retains the pending action name so its button immediately reports Starting,
Pausing, Resuming or Checking until delivery settles; duplicate submissions and Stop
are disabled during that submission.

A plan not yet approved (Plan ready, nothing built) offers View plan and
Implement plan once what answered since has ended, in an Auto, Senior or Junior
chat (`approvable`). A Custom chat's turn makes and changes plans, but Vibe64
starts no building turn there, so Implement plan is refused
(`plan_requires_role`), while a turn asked in chat to build the plan still
builds it on the Custom model (`plan start` refuses no chat mode). In a Senior or Junior Main chat Implement plan starts the plan's
implementation on that role, as Resume does there, never through Router (21
Dec 2026, mobilynet: a Senior chat's saved plan read "Plan ready: approve it"
with no way to approve it), a lesson's too (the owner, 23 Dec 2026). View plan opens the existing viewer. Implement plan sends a
new ordinary human message through the retained conversation owner, without
consuming the composer draft, and supplies the existing planRevision contract.
That explicit input chooses implementation deterministically (Junior unless the
message explicitly addresses another role), instead of invoking Router. The
normal coordinator rechecks the active plan revision before dispatch and retains
admission, deduplication and the plan's Review and Deslop. It never bypasses
uncertain delivery, and changes no saved state format.

Only after the exact completing turn's successful native completion and final assistant
explanation does the owner archive its explicitly completed Plan/Progress pair.
Archival failure retains the completed current artifact and truthful manual recovery.
An obsolete callback cannot archive a different plan. No checklist-based completion
or history replay is introduced. The numbered `20261010-assistant-workflow` stopped-
service upgrade uses the existing verified backup/publisher and session-store transform
for Main and temporary metadata. It retains actor, receipt, native identities and
stages, froze unfinished scheduling at waiting (schema 5; `20261211-requests-never-wait` ends any request still
waiting) and refuses unsupported records.
No request-time conversion or automatic continuation authority is granted.

Codex prepares private per-thread provider configuration, detaches and resumes
the same idle native thread, and checks the provider acknowledgement. A native
subscriber retaining the old provider blocks delivery. It does not restart the
shared app-server. New routed histories use the native home; older external-home
histories are not silently moved into a different native home.

Codex Stop also terminates native unified-exec commands started by that turn.
The provider matches observed command items to the native terminal inventory and
waits for the individual termination acknowledgement. Older background commands
and other conversations remain running. A command reported after interruption
is stopped through the same path; an empty inventory during startup is not exit
proof. Unconfirmed termination invokes the existing verified runtime-stop owner,
and the turn's interrupted status cannot hide that failure.

Before interactive Codex starts, the managed leader calls JSKIT's extracted
catalogue and child-process implementation. It exports the installed CLI's raw
model catalogue with `codex debug models` and adds every unique curated DeepSeek
and GLM definition supplied by Vibe64's connection owner. Provider-only homes use
`--bundled` for the native base, without requiring OpenAI credentials. The merged
private runtime file is supplied as `model_catalog_json` at process startup:
Codex's process-wide model manager cannot load catalogue overrides on thread
resume. Thread configuration therefore supplies routing and credentials only.
The snapshot retains native instructions, capabilities and future metadata
fields, and adds curated patch tools and context windows before the first turn.
The Codex sign-in's own provider (`openai`) excludes curated models even though
the runtime knows them; provider connections still govern availability. It is
labelled with the Codex engine's `accountLabel`, **Codex
(OpenAI)**, so the selection error reads "Connect Codex (OpenAI) before creating
or continuing this session."; native model labels are unchanged. Export
failure, malformed or empty catalogues and duplicate native slugs stop startup without exposing raw
CLI output. Runtime identity versioning retires processes using the old startup
contract through existing verified cleanup; saved conversations are untouched.

The native catalogue refreshes at managed-process startup, not while that
process is running. This is an explicit consequence of Codex's static catalogue
interface. New OpenAI metadata requires a managed-process restart; ordinary
switches among already-loaded models reuse the same process and conversation.
`codexModelCatalog.native.test.js` uses the installed CLI and controlled upstreams
to execute patches with real model IDs, check provider keys and context windows,
restore saved history, and load an updated native catalogue after restart.

JSKIT's internal Codex history adapter owns outgoing history translation and
encrypted-compaction recovery. Its native provider definitions own
the fixed protocol routes and qualified model capabilities. Vibe64's catalogue
retains offered models, labels, account restrictions and recommended effort;
the connection store supplies credentials to JSKIT's native configuration builder.
There is one recovery implementation. Engine conformance tests live in JSKIT;
Vibe64 tests its managed process lifetime and account/selection integration.

JSKIT's process-leader implementation starts that local history adapter before
Codex and stops both together. The public executable supplies the managed runtime
token, command and offered models; JSKIT's shared native runtime owns process
reuse and recovery through Vibe64's managed execution facility. Browser/backend
observer reconnects do not own the leader's lifetime.
The native account type selects a fixed OpenAI upstream through per-thread
`openai_base_url`; authentication remains native-owned. On outgoing OpenAI
requests, recognized foreign plaintext reasoning becomes labelled assistant
history in the same position. Original rollout records, opaque provider state,
tool calls/results and valid OpenAI reasoning remain unchanged. This preserves
detailed text without a summarization call and lets DeepSeek or GLM consume its
original history on the return trip. Unknown incompatible reasoning fails visibly.

For the curated DeepSeek route, the same adapter preserves historical Codex
JavaScript `exec` calls as labelled context and retains their exact text/image
results. DeepSeek supports ordinary shell functions but rejects this custom
tool; retaining it as executable-looking tool history caused repeated
`unsupported call: exec` failures after Astra planning. The outgoing translation
also covers those failed historical calls. Current tool definitions and streamed
responses are unchanged, and the original rollout remains intact for Astra.
DeepSeek credentials stay on its fixed upstream; they never use the OpenAI route.

Curated DeepSeek and GLM resumes bind the native thread/read path into the local
adapter URL. That private path never reaches an upstream. Recovery verifies it
inside the managed process's Codex home, checks the rollout's conversation ID,
and matches the exact encrypted boundary. Existing native metadata reads provide
the path; no second history store or background process is introduced. The
adapter scans a fixed-length snapshot in bounded chunks when recovery is needed,
then reads only the latest readable replacement and subsequent items before each
requested boundary. Reconnects and process restarts do not depend on a
reconstruction cache. GLM's ordinary history passes through unchanged.

Recovery labels original readable user/assistant messages, reasoning and tool
records as historical context. It excludes old system/developer instructions and
opaque reasoning. Native agent messages retain readable content, author,
recipient and ordering. Their OpenAI-only encrypted content is represented by
an explicit unavailable-content marker, without forwarding ciphertext or
changing the saved record. Malformed or unknown agent content still rejects
the request. Image-capable destinations receive the original image parts,
with numbered references preserving their position in archived messages and tool
results. Provider-owned file IDs, other unsupported attachments, missing or
ambiguous boundaries, Undo/fork histories, unknown items and oversized histories
stop the foreign request with an explanation. It never discards readable records
to fit. Individual saved records and the recovered and finally translated
requests are bounded at 32 MiB; the lifetime rollout may be larger. Recovery
validates conversation identity, ambiguous boundaries and Undo across the entire
snapshot, including records beyond the requested boundary. Byte counts are not
compared with token windows. The provider owns token counting and rejects
context-window overflow. Continue with the previous model or use a new
conversation when recovery is unsupported. There is no exact cross-provider
token preflight or Vibe64 turn replay on rejection. Native compaction completion,
failure and interruption remain Codex-owned; its start acknowledgement is not a
completed summary. `codexProviderSwitch.test.js` exercises completion, rejection
and interruption in both directions with the installed native Codex and mock
upstreams, including retained pending work and files.

The adapter bounds and decodes request bodies, forwards streamed HTTP responses,
aborts upstream when native delivery disconnects, and adds no inference retry.
It rejects WebSocket upgrades explicitly so the built-in provider falls back to
HTTP. Models and native compaction use the same fixed upstream boundary.
The runtime descriptor is private and tied to its existing process identity;
older runtimes without its thread-bound `v2` route retire once through normal
owned cleanup. The metadata schema and saved conversations are unchanged.
Focused transport tests cover cancellation, stream failure and process shutdown.
The native fixture covers DeepSeek reasoning with opaque state and GLM reasoning
with null opaque state, provider round trips, tools, another conversation and
refusal when another subscriber retains old settings.
Claude acknowledges process-local provider settings and then model
selection before sending, preserving its native conversation. Partial settings
acknowledgement stops that process before another prompt is admitted.
The selected external model supplies the native `[1m]` model id, provider-owned
auto-compaction window, and explicit main/background/subagent model mappings.
JSKIT's `claudeModelConfiguration()` owns those rules; chat and terminal pass their
authorized provider/model and connection through the same helper.
Returning to the Claude plan (`anthropic`) clears those overrides and the external credential.
The native terminal receives the same configuration through its private process
environment; command arguments contain no provider key. Chat and terminal retain
one writer and the same native conversation. Claude owns reasoning-history
compatibility and compaction; Vibe64 does not rewrite that native history or
insert a provider-switch summary. Live Claude → DeepSeek Flash → Claude and
Claude → GLM 5.3 → Claude checks covered tool use, manual compaction and resume;
they do not establish every context size or future provider version.

The composer exposes preparation state and the intended recipient; durable
transcript metadata retains mode and model for each exchange. The current chat
selection does not relabel previous replies. Temporary chats reuse this policy
with their own saved state; internal bounded helpers do not opt into it.

Claude Code uses the unmodified pinned CLI and a bounded streaming JSON reader
inside the existing managed execution owner. Control replies bypass ordered,
bounded chat-event persistence so streaming output cannot block an interrupt
acknowledgement. Claude request and admission waits use a 30-second deadline;
the duration of an assistant task is governed separately. Native admission acknowledgements
and message IDs prevent duplicate sends. Steer interrupts generation before
continuing the same native conversation with the new instruction. Stop verifies
that the owned process scope exited; the next Send resumes native history.
Account identity is persisted with conversation ownership, so a restart preserves
the binding and another signed-in account cannot adopt it. Native terminal and
JSON chat have one writer at a time. JSON sessions explicitly request native
thinking summaries with `--thinking-display summarized`; newer models otherwise
return empty thinking text. Exposed thinking and answers use the shared
transcript. Native frame UUIDs keep thinking and answer blocks distinct when
they share an API message ID, including after history reload. Tool commands
enter the existing session command broker.
Older session snapshots reuse the already-owned main Claude conversation.
Temporary-work checks, shutdown and project close act on the entries Claude's
owner retains and reopen no saved conversation: a Claude
process cannot outlive the server that started it. A session's close reopens only
saved custody an earlier server left (an unproven execution or a turn saved as
active) so a verified stop can retire it. Shutdown leaves a turn still running in
that saved state: it stops the Claude process but writes nothing, so the record
keeps the execution and the active turn, as after a crash. The next server's
recovery of that conversation proves the exit, interrupts the turn and runs its
interrupted checkpoint, so a slow Git checkpoint never holds up shutdown.
Neither these nor restart restoration
selects Claude as the main chat. A main-chat operation binds the selected
Claude identity even when its entry was already restored in memory.
The launcher identifies Claude's own PID for startup git and gh probes that leave
stdin open, so a managed command that takes input never waits on Claude's own.
Local Git reads no stdin through the broker at all: it runs as real Git in the
session with the shell's own stdin; a gh or GitHub command run from a shell-tool
pipeline still forwards its input when it takes some.
The chat control labels Claude by name.
If Claude cannot produce a renewal handover, the shared renewal flow opens its
editable manual handover instead. The original conversation stays intact while
the user reviews the context to carry into the successor session.

Claude uses the shared in-chat model and effort selector. Idle conversations
apply model and effort changes through native JSON controls without restarting
the process. A rejected settings change retires the process before another Send.
The chat toolbar also
shows native goals and subscription allowance. Goals use `/goal` commands,
structured history markers, and `active_goal` refresh events. Pause stops the
current turn while retaining the goal; Resume starts native goal work again.
Cancel stops work and clears the native goal. Claude's form omits token budgets
because the CLI does not provide Codex's hard token-budget control. The pinned
CLI's experimental `get_usage` JSON control supplies current five-hour, weekly,
and available model-specific windows. Missing or expired data is never presented
as a refreshed allowance. JSKIT's account owner keeps one reading per account,
taken only from answers the usage endpoint gave: Claude Code's fallback from its
last response headers can be hours old. It reads through a live conversation
process at most once a minute and, when none is running or the live answer is
unverified, through a temporary process at most every five minutes; it reports
the reading `stale` seven minutes after its check. Every page and session of the
account shares that reading and its five-minute temporary-process limit. Only a
visible chip requests a reading, once a minute; returning to the page, remounting
or reconnecting reads at once only when the last reading is at least a minute
old. Tab switches therefore add no reads, and no server timer or hidden tab
starts Claude.
The chip shows the percentage only for the reading's `currentForMs` after it
arrived, re-checked while shown and when the tab returns; otherwise Claude and
Codex show `?%` with "can't check right now" and, when known, the last checked
time and value in the details. Goal start/resume retains the assistant's access
boundary; reads and pause/cancel remain available without inference admission.
Native subscription allowance is owner-only. Passive goal and allowance lookup failures stay
local to those controls and do not report an app-wide network outage.
Both retain a 30-second read deadline. Goal status refreshes through the shared
subscription and reconnect; the separate plan allowance keeps its polling.
Product account/routing and pinned-goal invalidations refresh that same goal owner.

The shared command environment installs `vibe64-helper` beside the existing
session executables for Codex and OpenCode. Its fixed groups are `preview`,
`playwright`, `env`, `deployment`, `database`, `github`, `pages` and `session`; `--help` lists them, and group help
comes from the existing command owner. The dispatcher replaces itself with
the matching sibling executable, preserving stdin, argv, environment, cwd,
exit status and signal handling; `deployment` is the Env executable asked for
`deployment`, the read-only staging status of the session's project and, where a host allows the session,
how it reaches staging itself (`ssh staging`). Missing groups fail without searching PATH
for a substitute. Each underlying command retains its session binding and
authorization. Every operation that takes input refuses a field it does not
read, a missing one it needs, and input that is not a JSON object, naming the
fields it takes, before anything changes (`refuseUnreadFields` in
`@local/vibe64-core/server/commandInput`, codes `vibe64_command_input_unread`,
`vibe64_command_input_missing` and `vibe64_command_input_not_object`): every
plan operation, outcome and handoff included, `database erd apply` (its batch
and each move), `preview identities save` given an object, and the session
commands, whose routes hand each its own fields and whose client sends each only
those. A field is never ignored while the command answers ok, as plan
`progress-write` once kept an empty Progress for a field it did not read. The
plan client also refuses input that is not an object and the names it adds
itself (`operation`, `token`, `sessionId`, `generationId`) instead of replacing
them. A value a read returns goes back to its write under the same name: the
Plan as `text`, the Progress as `progressText`, an outcome's workflow identity
(`messageId`, `turnId`, `stage`, `status`), an ERD's `revision` and moves
(`table`, `x`, `y`, `pinned`, as `previousMoves` gives them) and the identity
list as `identities`; the paired `revision` a read returns goes back as
`expectedRevision`, the convention of every compare-and-swap. The individual executables stay installed for existing
conversations and scripts; new session guidance uses the common entry point.
The ordinary `vibe64` launcher, managed `git`/`gh`, and internal process helpers
retain their existing roles.
The `session rename "Name"` command changes only the current session's display
label. It shares the store mutation used by the Rename dialog; neither changes
IDs, directories, Git branches or URLs.

The chat column, empty-session column and divider use the same resize width.
The resize controller owns the 320-pixel desktop minimum and 512-pixel default.
Dragging, keyboard resizing and restoring older saved widths all respect that minimum;
the layout does not impose another minimum.

JSKIT owns the suggestion and working-status presentation, debounced suggestion
lifecycle, model-choice controls, goal controls, upload queue, and upload lifecycle.
Vibe64 supplies native state and actions, project-aware suggestion requests,
connected-provider policies, upload storage, attachment opening, and favourite files.
The main composer groups Chat mode, Add, Goal, weekly
allowance, and icon-only Send, with Stop alongside Send while needed. Goal and
available allowance stay visible outside the menus. Its empty textbox uses one
compact row and still grows with entered text. Add contains left-aligned file,
preview, and diagnostics attachment actions. Chat mode opens the role and Custom choices, plus recovery guidance and pending
message requests even when the role or model catalogue is unavailable. Custom
opens the model dialog, with Cancel available unless a save is in progress. The
host tools target and Starred menu (starred pages and files) remain mounted independently of it. The public
companion layer is offered only while Main chat is selected in the active,
unarchived session, and names only that session. Opening a temporary chat
withdraws that layer immediately; its retained submission action also rejects
writing or sending to hidden Main. Returning to Main exposes the same layer and
preserves any unsent draft. Opening the AI task window leaves it in place.
Composer icon
spacing grows with the chat pane's width, within a compact upper limit. The
desktop minimum keeps Send and Stop on the same row as the other controls,
including the host avatar, goal and allowance; the goal timer hides when space
is tight. On narrow screens the chat uses the full available width and keeps
the controls on one row with tighter
horizontal padding and icon widths.
Recovery guidance appears inside Settings,
with an attention badge on its button; when Vibe64 lost track of a turn's
progress, the next step's Continue uses ordinary message delivery ("Continue."), and an existing draft or attachments are kept
for review instead of being sent.
The goal popover shows a bounded objective preview beside the existing status
and Pause/Cancel controls: `Vibe64AgentPlanUsage` gives the control no
`resume`, so it offers no resume of its own, and adds "Continue it above the message
box." for a waiting goal (`assistantGoalWaits`; in Auto, "Choose Senior or
Junior before starting or resuming a goal." instead). The supplied control owns
Codex's command buttons and explanations; the application adds those lines and
the full-goal view.
View full goal opens the exact instruction in a
scrollable dialog with a fixed Close action. Preview truncation affects only
presentation; goal updates still identify the complete original objective.
The goal indicator flashes red while active, uses the app's warning color while paused, and shows
elapsed active time when space permits. Only a running goal's chip shows a
clock; a paused, blocked, usage-limited or budget-limited goal's chip names that
state in a few words (for example **Goal paused**), and its details keep the
elapsed time. A goal waiting at its AI account's usage limit that the server
will continue at the reset carries `resumesAt` (epoch seconds) in its goal read
and reads **Goal waits: usage limit**, its details naming that time; the next
step above the composer says **Vibe64 continues it at 13:35.**, and its
Continue only tries sooner. Without `resumesAt` it reads **Goal paused: usage
limit**, out of credit **Goal paused: no credit**; its details give the reset
time when the engine reports one and what to do.
The application omits goal controls for
assistants without that capability.
The app theme overrides the shared control's hard-coded paused color because
the control does not expose a color prop.

The conversation uses `AssistantConversationElement` from
`@jskit-ai/assistant-core/client/conversation`. Main chat, temporary assistance,
the AI task chat and database copilot share its transcript and composer primitives. Vibe64 owns
selection, uploads, integration actions, model/permission settings, suggestions,
Save and provider execution policy. Its application adapter is documented in
`docs/assistant-application-contract.md`.

The same package owns Codex notification classification, detached-turn watching,
Codex JSON-RPC and OpenCode HTTP/SSE transport, and conversation transcript
policy. The session store supplies the existing filesystem adapter and session
locks. Saved files, history ordering, identity, actor metadata and archive
behavior retain their current format and ownership. No transcript migration or
second durable history is introduced.

JSKIT's `createConversationStreams` accumulates live Codex deltas and OpenCode's
existing 250 ms message snapshots outside durable history. JSKIT's extracted
Codex run owner admits events through Vibe64's session lock against the current
native thread and turn. Vibe64 supplies project/session scope, authorized actor
metadata and publication on its existing realtime channel. The original pending
receipt and observer collections belong to that same run owner; a late provider
acknowledgement cannot create a second authored message or replace a successor. The history read includes the current snapshot
for browser reconnects. The client uses JSKIT's `mergeConversationStream` and
ignores older revisions; chunk events do not refetch history or session details.
The session notification queue combines adjacent text fragments still waiting
for delivery, so a slow authenticated broadcast does not create one pending
storage operation per fragment. Reasoning, completion and turn-state events end
the batch and preserve provider order. Text and reasoning notification handlers
read the agent-run record without hydrating the full session history.
Successful persistence replaces the live item. Stop and verified observation loss
clear unfinished output. Saved replies retain their recovery authority, and a
server-process restart relies on native history rather than a second partial log.

The Codex indicator reads the current main conversation goal through JSKIT's
existing native provider. The extracted run owner also owns the original goal
command sequence: unchanged thread/goal identity guards, observation before native
activation, recovery of saved output and explicit Resume's stopped-barrier handling.
Its existing goal owner also selects first-goal thread readiness before native
conversation acquisition; other controls retain the command's pinned context.
Vibe64 retains Save/renewal admission, readiness health/storage preparation and authorized
selection. Main chat reaches that same owner through its bound common-runtime
entry, preserving the manager's original pinned goal selection even when the
visible assistant selection differs. Goal commands retain their original native
thread, objective and creation expectations and do not add an authored message.
Goal controls require assistant access and accept only
pause/resume/cancel on that session's current thread and unchanged objective/creation
identity. Status-only `thread/goal/set` preserves Codex-owned objective, budget
and usage history. Pause first stops automatic scheduling, then uses the existing
verified Stop operation to stop the current conversation turn. A stop failure
remains explicit; paused scheduling alone is not evidence that work stopped.
Resume uses Codex's native goal scheduler. Completed goals and exhausted token
budgets are not restarted by this control. Cancel uses `thread/goal/clear` for
any unfinished goal, including blocked and budget-limited goals. It removes the
goal without resuming the thread, marking the objective complete, interrupting
the current turn, or deleting conversation history. The existing goal-cleared
reconciliation updates run state and lets the UI offer a new goal. Goal notifications
refresh the binding's protected goal read without another native observer. The same square
retains weekly allowance and exposes goal controls independently of plan data.

When reconnecting to a native goal continuation, live thread activity takes
precedence over a terminal status in turn history. History can lag while the
resumed turn prepares its context. The main-thread bridge requires an observer
before native resume, and provider observers survive replacement of the socket.
Thread preparation and reconnection restore the saved assistant selection and
request concise reasoning summaries in the thread configuration, including when
Codex resumes a goal before the next explicit message. The shared run owner also
performs the original ordinary start and steer dispatch: it races native RPC
acknowledgement with the same durable authored receipt, preserves rejection
cleanup and only adopts the acknowledged turn while its ownership is current.
The application still owns admission, selected settings, Git identity and prompt
content. All callers use the extracted prompt-input helper in the shared provider. Model capability rules and
explicit isolation settings still apply.
The interactive Codex app-server starts with explicit `approval_policy="never"`
and `sandbox_mode="danger-full-access"` configuration overrides. Codex does not
apply its top-level sandbox bypass flag to app-server defaults. Setting those
defaults prevents native work restored without per-turn overrides from falling
back to a network-disabled sandbox that denies managed command sockets. Helper
startup retains its separate isolation. The native paginated-history test runs
the production launcher and verifies the effective defaults and automatic goal
continuation permissions after a cold restart.
Notifications from an obsolete socket cannot reach the current observers.
Reading a saved final answer never resumes a thread.

Each completed final reply is saved and broadcast using its native saved-history
thread, turn and item identity. A live completion triggers a paged history read,
starting with the newest turn and locating the exact completed turn if a goal
has already continued. It replaces that live item's provisional stream in the
same publication. Live item IDs are not durable reply identities: older Codex
threads return different item IDs in saved history. Both live completion and
recovery therefore use the same history-owned identity, without text matching,
an identity mapping store or full-conversation hydration.
Two replies in one provider turn remain separate,
even when their text is equal. A replay is idempotent across controller restarts;
a correction updates only that item's original row. Terminal-origin finals use
this same writer. Commentary retains its separate duplicate-progress policy.
Goal continuation and settlement keep their existing execution owner and do not
gate message visibility. Older events cannot borrow a successor's identity.
Native-history recovery uses the same per-item writer, including while a goal
is active or a verified observation stop awaits explicit continuation.
After observation loss, a failed native-history read rejects continuation and
retains the stopped state until recovery succeeds.

Vibe64 retains the outer chat owner, visible progress and steering while the
provider reports activity. A fresh live observation can repair a falsely failed
or interrupted current turn under the session lock. This does not let delayed
notifications revive completed turns or overwrite a successor. An active goal
alone does not override a confirmed inactive, interrupted turn.


Every agent command control (Git, shell session, Preview, Env and Database) is
one shared per-session Unix control: each listener gets a random token and
generation when it starts, accepts only requests carrying both with its session,
answers its own health route, and never removes a socket that a live, unverified
listener still owns. Managed tool readiness checks native observation and the
live Git, shell, Preview, Env and Database control identities. A connection check that overlaps deliberate closure or
changeover cannot announce readiness or turn that closure into observation loss.
Late replies recheck the same connection before recovery and before publication;
the existing close operation retains ownership of Stop. A failed control check
on a current connection still follows ordinary observation-loss recovery.

On a managed host every session runs as the workspace daemon, so every session
can read every other session's control files and, through `/proc`, its
environment: a token proves nothing about who sent it. Each control route
(health aside, which reveals nothing and is the editor's own check) therefore
also admits only the editor's own process or a process in a unit of one of its
session's executions (`sessionPeer.js`). The caller's process comes from the
connection itself (`SO_PEERPIDFD`, read by a fixed Python program, from a
`python3` only root can change, with the connection as its stdin; the command
spawner hands the program a copy of the connection's descriptor), its unit from
its cgroup (`vibe64-exec-<workspace>-<execution id>.service`, which no session
can leave or join), and the unit's session from the executions this editor
started through the provider (`managedExecution.js`: noted by
`runVibe64Command`, forgotten when a capture ends, when the execution is stopped
by its id, and when the session closes). Codex's app server and OpenCode's
server each run every session's agent turns in one process, so their units serve
every session; an app server an earlier editor started is unknown to this one,
so a managed editor treats it as incompatible and replaces it. A caller that
cannot be read is refused (`vibe64_agent_control_peer_unverified`, 503), one
from another session's work too (`vibe64_agent_control_peer_refused`, 403, and
the warning `vibe64.agent_controls.peer_refused`). A person's own computer
checks nothing: every session there is the person's.
`tests/server/sessionControlPeer.unit.test.js` covers the check in the editor's
process and through the spawner; `tests/server/sessionEscapesHost.unit.test.js`
sends a copied token from one real session unit into another session's control.

A wrapper reads its control's socket, session, token and generation from the
environment the agent received when that names all four, else from the
session's control file, whose path the wrapper is written with
(`agentControlIdentity.js`): `controls/<git|env|database|pages|preview|session>.json`
in the session's helper directory, `0600` in a `0700` folder, rewritten whole
each time the control is prepared. A program the agent starts may run its own
children with secret-looking variables blanked (a project's tests often blank
every `*_TOKEN`), removed or with nothing but PATH; those children are still the
session's, and their `git`, `gh`, `vibe64-env` (and its staging `ssh`),
`vibe64-database`, `vibe64-pages`, `vibe64-preview` (and `vibe64-playwright`),
`vibe64-session` and `vibe64-plan` reach the same control. The file reaches no
process that could not already read that environment: the session's commands
run as the workspace's own account, which alone reads it, and only the session's
helper directory on PATH names it. The control checks what the file names as it
checks the environment, and an environment naming a whole but stale identity is
still refused. The session control's file holds its control token, never the
shell-execution token, so `vibe64-session-command` stays out of a managed
child's reach. `agentControlChildEnvironment.unit.test.js` runs each command in
such children.

A timed-out or otherwise uncertain Unix control health probe fails retryably
without replacing the existing listener or rotating its credentials. Proven dead
socket errors still permit replacement. The shared control owner logs the failed
probe without tokens, and a later healthy probe uses the same identity. This
prevents a slow health check from invalidating inherited child-agent controls;
it does not itself refresh native descendants after a genuine replacement.
Each control request, the probes included, connects anew and closes its
connection with the answer (`agentControlSocketPaths.unit.test.js`): it reaches
whatever listens on the socket path now, never a replaced listener's kept
connection, and leaves no connection holding the server's process up once its
work has ended.

The provider records the environment bound to each thread. Listener replacement
or a valid stale-generation request
triggers one serialized check through that owner; account credentials and Env values
never enter lifecycle logs. Logs correlate session, socket, control generation,
native thread, connection generation, replacement/rejection and recovery outcome.

Codex can retain an old shell environment across an already-loaded resume. To
change it, Vibe64 pauses an active goal, confirms that its turn stopped, detaches
and resumes the same thread, then proves the effective managed environment with a
bounded native shell digest check and authenticates its live control health routes.
The check uses no model, prints no environment values and verifies its exact live
item and turn completion instead of polling saved history. It is excluded from
live chat reconciliation and from the current provider's latest-turn status
snapshot; its shell record remains in native history. Another
native subscriber can retain the old environment, so unsubscribe alone is never
readiness proof. Failed verification leaves work stopped with an actionable error.
Only the same goal paused by this recovery may continue, and a concurrent explicit
Pause or goal change wins. Recovery does not replay a human prompt or tool command.

Each newly observed terminal-origin turn receives its own stable outer identity,
derived from its native thread and turn. It cannot reuse a preceding chat's
checkpoint identity. Genuine goal continuations retain their existing outer owner.
New durable threads explicitly request paginated history. Persistent history reads
use paginated APIs only, and obsolete history cannot enter managed recovery.
Native ephemeral Router and suggestion helpers have no saved history; Codex's
`legacy` history label on those new threads does not trigger the durable-history
guard. Main chat and user-facing temporary chats still require paginated history.
Process restoration uses saved execution identities without the older timestamp
inference. Unsupported runtime metadata requires a stopped-service upgrade; normal
startup neither replaces it using an old PID-only format nor rewrites it.

Session command-environment preparation and closure share a project-scoped admission
boundary. Closure drains admitted preparation and rejects overlapping acquisitions,
stops the assistant before retiring its controls, and uses retained provider identity
rather than preparing controls during cleanup. Browser reconnect checks reuse a
healthy binding. Restricted helpers retain their explicitly empty environment.
Their provider callbacks use the supplied scope and connection without reading a
project session, installing project command controls, or refreshing project
instructions during resume. Catalogue authentication uses the selected provider.
The focused managed-control regression includes the actual native CLI with a local
model fixture, a second subscriber, interrupted goals and preserved files/history.

Codex observation loss is owned by JSKIT's run/provider owners. Transport loss and
notification-processing failures block provider work, persist an observation-loss
barrier, then pause the native goal and interrupt its turn. A fresh idle read
proves a per-thread stop. If control fails, the existing runtime owner must
verify process exit; shared sessions are suspended together. Shared fallback
attempts every registered peer's durable barrier before stopping the server and
reports any failed write under the original failure policy. It does not require
a separate native goal-pause operation for each peer. The barrier prevents
background native resume and stale activity writes. Only explicit Send or Resume
clears it. A healthy stopped control connection remains available for goal reads.
A shared-process fallback may make goal details unavailable until an explicit Send.
The saved main-thread owner is registered before startup connection attempts.
Failed observer attachment and failed history writes use the same stop owner.
Shared-runtime cancellation includes providers that own only temporary chats.
Failed stop-state persistence retains the owner for retry; provider retirement
or release follows that durable write and precedes publication of the stopped
state. Reconciliation cannot prune an unverified stop owner.
Connection acquisition retries a cached observation failure through that same
stop owner. Concurrent attempts share the pending stop; a failed retry retains
the barrier. After a verified stop, acquisition uses the retained healthy provider
or its normally acquired replacement. It does not replay a message or resume a
goal; explicit Send/Resume still owns continuation.
Each provider retains the exact runtime identity acquired during startup through
failed cleanup and connection disposal. If its runtime metadata was removed or
replaced by another owner, shutdown verifies that retained execution through the
existing execution gateway without deleting or stopping the replacement. Missing
files alone are never exit proof; a provider without an identifiable owner stays
blocked. Verified shutdown remains available to later cleanup retries until the
provider acquires a new runtime.
Normal redacted operational logs retain the original observation cause and any
stop failure separately, without requiring session-debug logging.
Startup and ordinary connection checks also reconcile a persisted active
observation-loss barrier, including one missing its turn identity. Under the
agent-write lock, the controller uses the session's known conversation to read
native goal and thread status without resuming it. Only confirmed idle/unloaded
status with no active goal releases the unchanged record; failed reads, unknown
status, missing identity and newer state retain the barrier. The recovered stop
is persisted and broadcast, releasing Save and Update while retaining explicit
Send/Resume for further assistant work.
Save and Update share the repository-write guard: when persisted state is busy,
it calls the selected provider's existing session check and rereads durable
activity under the agent-write lock before admitting a repository mutation.
OpenCode's connection check similarly releases an observation-loss record only
after its native session reports idle and no local monitor owns the turn. It
retains a changed record or failed/unknown status and updates both durable and
in-memory activity after recovery. Its startup stop verification remains in use.

OpenCode opens its SSE observer before prompt admission, including temporary
turns without a UI event callback. Unexpected stream completion, event-handler
failure, or transcript persistence failure triggers the same verified native-abort
or process-stop policy. A failed stop retains active ownership for retry. Late
SSE events are rejected after cancellation, and an explicitly resumed session
gets a fresh cancellation controller after shared-process shutdown. Internal
helper tool restrictions are unchanged.

The composer keeps typing available while sending, stopping, or reconnecting.
External run state updates its delivery controls directly; a verified suspended
state permits a new Send. Pending Stop can settle from its matching realtime
receipt before the original HTTP request completes. An observation-loss state
with unverified cancellation blocks steering and explains that stop verification
is pending. The shared textbox measures after Vue updates and responds to pane
width changes once per animation frame, preserving the draft, caret, and focus.

Codex plan allowance uses `account/rateLimits/read` and
`account/rateLimits/updated` on the existing interactive provider connection.
Only normalized percentages, window durations and reset timestamps reach the
account-access-checked session read endpoint. Account changes and connection
replacement invalidate the in-memory reading; late reads cannot restore a
previous account's values. This native subscription path supplies no allowance
for API connections or unauthorized collaborators. Realtime session events carry invalidation only. The
active Codex chat indicator reads on mount and live invalidations, with a
one-minute visible-page refresh and bounded provider reads. It never starts
an assistant to obtain usage, stores no allowance in project history, and
shows only the percentage remaining for the seven-day window. Missing or
expired weekly readings show `?%` instead of a number until Codex confirms current values.
Hover/tap details include known weekly reset times and the five-hour allowance
and reset time when supplied, without adding them to the visible percentage.

DeepSeek and both GLM billing modes have a separate memory-only snapshot in
`providerUsage.js`, exposed through the same access-checked session read.
The shared service observes main-chat turn start and terminal events from
Claude, Codex and OpenCode, including Auto handoffs. It starts optional queries
without awaiting them; repeated activity for one turn is deduplicated. A key's
account is the same for every session of it, so one key's reads (by credential
store and provider) serve them all and begin at least 30 seconds apart
(`READ_EVERY_MS`): a boundary reads at once when none began within that time,
otherwise asks for one more read once it passes, however many boundaries asked,
and every session that asked is told of the read after its ask. One session's 3
turns cost 3 reads where they cost 6, and 10 sessions of 50 turns 103 where they
cost 1,000 (`tests/server/providerUsage.unit.test.js`). Codex
publishes its durable starting claim before inference dispatch. DeepSeek uses
`GET /user/balance`; Z.AI uses `GET /api/monitor/usage/quota/limit` and only coding
quota windows, excluding tool quotas. Regular GLM pay-as-you-go uses the
undocumented `GET /api/biz/account/query-customer-account-report` with bearer-key
authentication. Only a successful application response with a finite numeric
balance supplies its USD amount; HTTP 200 authentication failures, empty values
and malformed amounts remain unavailable. This optional console endpoint can
reject configured keys, so a successful live monetary reading is not guaranteed.
Requests have a five-second timeout, no retry and no redirect.
Failures make the reading unavailable without changing
turn execution or admission.

The existing native and OpenCode credential stores resolve the selected key.
Snapshots are separated by credential store and provider, matched against the
current key on read, and never return credentials. One key's reads never
overlap, and a replaced key's read never replaces a snapshot: the new key reads
at once. Key usage follows the connection's ordinary access policy;
shared-key users may read its shared account balance. Completion publishes a
session invalidation, not a balance. The browser matches readings to the selected
engine/provider and never polls these providers. Its compact indicator shows
only the currency symbol and amount, or the weekly GLM percentage when supplied
(otherwise the supplied coding window). The details show the provider, currency,
check time and provider usage link. Every reading carries its provider label and
usage link from the server: curated providers' short labels, and the Codex or
Claude plan named by the engine definition. Provider presentation (short label,
key usage, commentary as thinking) is one runtime-shared reader over the curated
provider list. The native subscription Refresh control is
not shown for turn-boundary snapshots. Missing or expired readings hide the value;
zero is displayed only when supplied by the provider. OpenAI API keys have no
snapshot implementation.


Codex places every configuration override after `app-server`, including the
model catalogue appended by its process wrapper. Mixed placement can discard
startup overrides (OpenAI Codex issue #39012), leaving the command hook absent.
The thread configuration trusts the exact hashes of enabled project and managed
session-flag hooks through `hooks.state`; overriding the whole `hooks` table
would remove the startup `PreToolUse` definition. A native regression checks
that code-mode shell execution reaches the session wrapper and inherits its
execution owner, which managed browser testing requires.

Codex and OpenCode pass readable, single-quoted command text to the existing
session command wrapper. Shell quoting preserves literal quotes, substitutions,
multiline text, and whitespace until managed execution. The wrapper encodes the
text for the unchanged socket transport and retains session identity validation,
output, exit status, and session-owned cleanup. Codex displays the wrapper
`VIBE64_WRAPPER` environment variable without embedding a reconnect warning in every command;
control failures remain runtime errors. OpenCode unwraps its canonical quoted
invocations before rewrapping tools or presenting model history.

The shared session command environment exposes `VIBE64_DROP_ZONE`, resolved from
the session store. Main and task conversations may use that directory to exchange
files with the person outside Git; runtime-state protections still apply elsewhere.
Read-only conversations retain their no-write instruction. The exchange is
per-session and expires on successful archival.

Main assistant context describes one explicit final `vibe64-integration` code
block containing only the saved integration slot ID. The conversation renderer
recognizes a complete final assistant block, preserves ordinary prose and
leaves malformed, quoted and non-assistant content as text. Its Configure card
uses the existing project route with the current session and originating turn.
The Integrations page selects that development slot and explains a missing slot.
The ordinary saved assistant message owns request restoration. The runtime
shared parser is used by both the renderer and session store. For explicit
requests the store returns a request fingerprint and a saved decision.
Its skip operation serializes a decision beside the original conversation turn,
rejects changed requests and preserves the result through reopening and archive.
It does not alter provider grants or deliver another assistant message. The
session Skip action takes the actor from authenticated request context and
requires normal assistant access before mutating the store. The card exposes
Skip only for a saved pending request, displays the saved outcome and reports
a refused save. Realtime notification and the HTTP completion reload history;
a response from a departed session cannot replace the current card error.
The store also supports an internal completed decision containing a configuration
hash, verification time and one stable continuation message ID. Concurrent
completion retries return the saved identity; a different configuration is
rejected. Completion cannot overwrite Skip, and Skip cannot erase completion.
Recording it does not send an assistant message. The setup-command service supplies completion after checking
the exact saved request and configuration, and an application-reported
connected result with a verification time. Configure carries the request fingerprint through the project route. Integrations
attaches it only for the matching development session and slot, together with the
loaded configuration hash. Confirmed decisions reload the server conversation;
a check, connection or cancel whose answer carries no decision (the request is
still pending, as in the recovery check each load runs on a visible pending
request) rereads nothing, and a failure rereads only after the setup operation
was sent;
the card renders Setup completed independently of live account status. Completion publishes the existing session-changed event with a refresh reason;
other selected-session conversation models reread durable history rather than
trusting event-provided decision data. Status restoration does not publish another
completion event. After completion, the Integrations screen calls the session-owned
resume action and reloads conversation state, including when delivery is uncertain.
The resume (`POST .../integration-setup/resume`) waits for the session's workspace
setup and then sends the continuation, so it is held (`createHeldWork`, keyed by
project, session, turn and request): it answers with its outcome within two
seconds, and otherwise `{ ok: true, resuming: true, sessionId, turnId, waitingFor }`
(`workspace-setup`, then `continuing`), as the hosted edge ends a request after
about a minute. Both pages send it through `vibe64IntegrationContinuation.js`,
which repeats the same request while it is held and after an answer that never
came back; a repeat joins the running resume, or runs it again once it has
ended, which only inspects a continuation already sent. The Integrations screen
sends it outside its setup command, whose feedback would announce each lost
answer, and its setup controls wait for it. Shutdown waits for held resumes.
The common conversation API can inspect OpenCode admission of an exact message on its original
native thread. A matching user message proves acceptance; absent or unavailable
bounded history leaves admission unknown. Inspection creates no native session,
sends no prompt and returns no conversation content. Integration continuation uses this admission check after uncertain delivery. A controlled test closes the sending
controller after a failed local write and inspects the accepted message with a
fresh controller using the same provider history. Full browser and process-restart recovery remain unverified. Codex can likewise inspect the current bound native
thread for an exact user-message client ID, keeping missing or unreadable history
unknown. Admission inspection remains available without inference access; it
only checks the original receipt and cannot start or redirect a turn.
The completed decision also owns continuation delivery state. A serialized claim
records the original engine and native thread before delivery. An uncertain
delivery requires admission inspection before any other action. An
accepted record cannot be claimed again or rebound to another thread. These
store operations do not themselves contact the assistant. The terminal service
uses the ordinary routing coordinator for generated Junior work, which never
starts a plan's Review and Deslop, with unchanged chat preferences.
 It resolves the submitting actor's effective
Junior destination, including ordinary history changeover.
Its internal pre-send callback claims the domain receipt before native inference;
both transitions use the existing main assistant write lock. Before the first
claim, the sessions feature supplies the source editor's configuration reader;
the terminal service requires the completed configuration hash and slot to still
match. Source edits use that same write lock. A missing reader or changed
configuration leaves the continuation pending without a prompt. Recovery of an
uncertain claim does not depend on current configuration. It sends a fixed
continuation containing only the slot ID, checks provider history after uncertain
delivery, and never resends an uncertain message. A known pre-send failure remains
retryable; a cancelled request cannot be revived. Old claimed deliveries without
a corresponding routing request can only be inspected. The session action takes its actor
from authenticated context and exposes only request identity as input. A controlled
OpenCode service test proves later admission recovery after local persistence fails
and provider history is temporarily unavailable. Two competing service calls
use the real session-store write lock and retain one continuation identity and
one provider prompt. The feature setup test verifies that sessions receives the
source editor's reader through its declared capability. The Integrations screen preserves
the connected account when continuation delivery cannot be confirmed and exposes
the error through its existing connection feedback. A controlled Codex service case closes the original service after a failed
local user-message save and unavailable history. A fresh service confirms native
acceptance from the saved claim and provider history without another prompt or
steer. This uses simulated provider history, not an operating-system crash. The restored
chat card displays pending, unconfirmed, or accepted continuation separately
from Setup completed. Check continuation calls the session resume action directly from the saved
chat request. It does not run an application setup command or require the slot
to still exist. Configure remains a separate navigation action. Skip and
continuation use the conversation model's shared pending/error state; late
responses cannot replace another selected session's feedback. Full browser and process-restart recovery acceptance remain
outstanding.

The command boundary can carry a private release environment-file reference for
a finite application deployment command. It excludes editable project/session
Env and the editor process environment, and rejects local execution when no
managed host can consume the reference. The host helper requires the private,
owner-held `artifact/service/environment` file and a working directory inside
its sibling `workspace`. The execution's runner loads that file as the owner,
never root or systemd on root's behalf; it keeps the host-selected identity and
runtime paths. This is an execution
capability, not a Staging Integrations screen or an active-release selector.
The caller must still select and coordinate the active release.

A local Git command is real Git in the session, so its stdin, stdout, stderr,
terminal, signals and exit status are Git's own (the session's `git`, a native
client or its Node fallback, becomes Git through `execve`:
`codexGitCommandClient.c`, `codexGitCommandWrappers.js`). For gh and Git that
reaches GitHub, which run in the editor,
the managed boundary preserves stdout and stderr bytes, including
NUL-delimited filenames, binary data, and leading or trailing whitespace. Capture
does not trim either stream. The existing base64 output encoding carries bytes
through the JSON socket; the wrapper decodes them and lets output flush before
exiting with the command's status. Human-readable errors and bounded operational
logs decode the transport without changing the returned streams. Display-only
combined output may still be trimmed. Genesis verification therefore remains
current across repeated checks until relevant source or its contract changes.

Managed `gh`, and `git` that reaches GitHub, share a thirty-second budget across
credential lookup and the requested command; a local Git command has the editor's
placement and identity answer within it, then no limit of Vibe64's. The command service deducts elapsed preparation and lookup
time before each gateway call and refuses to start the next call after expiry.
The existing execution gateway owns termination and verified cleanup; admission
and cleanup can extend wall-clock response time. The Unix socket clients limit
connection establishment to the existing two-second health budget and, once
connected, wait for the answer at most the thirty-second budget plus a
five-second margin (`CODEX_GIT_COMMAND_CLIENT_MARGIN_MS`), then report the
response lost; that bounds a stuck editor and raises no limit. An executor timeout stays a timeout,
including during credential lookup. Missing control preserves its transport
errno, stale identity remains distinct, and a lost connected response explicitly
leaves the command outcome unknown. No command is retried automatically. Timeout
diagnostics are appended even when a failed command emitted stderr. The existing
completion event records the stage, timeout flag, underlying failure code and
execution identity when available; credential output is never returned or logged.
Platform-failure stderr also carries a bounded diagnostic with that stage,
underlying code, thirty-second budget, elapsed time and execution reference
(explicitly null when none exists). `commandSubmitted=false` proves the requested
Git/gh action never reached the executor; true records submission, not successful
startup or completion. Credential-lookup timeouts retain their specific message.
Expired pre-submission budgets likewise report that the requested command was not
submitted. Execution timeouts and lost, unreadable or incomplete responses leave
effects unconfirmed and require a read-only state check before repeating a write.
Malformed response envelopes cannot become successful empty command results.
Success and ordinary Git nonzero exits retain their original byte streams;
platform failures append the diagnostic without replacing captured output.

The provider-neutral managed Git session instructions require user-facing
reports to name the failed action, earlier confirmed work, remaining undone or
unconfirmed work and the next safe step. They retain supplied diagnostic references
and distinguish facts from hypotheses, without inferring an authentication,
quota, GitHub-service or suspension cause from a timeout. Reconnection is suggested
only when the reported error calls for it. Main and temporary chats receive the
same rules through their existing context lifecycle; no extra model turn or
automatic retry is introduced. The `managed-git` spec (`vibe64-helper spec
managed-git`), which every platform failure's own output names before a report or
a repeated write, lists the same texts (`VIBE64_MANAGED_GIT_RULES`). Contract tests
verify the supplied instructions, the spec and the failure output's line, not that
every generated model reply will follow them.

The conversation accepts messages, structured answers, attachments, and
steering guidance. It streams commentary and the final response, persists the
conversation in order, restores it after reconnection, and lets the person
interrupt the current turn without deleting the session. Agent questions may
be answered as free text or through suggested choices while the submitted
reply remains ordinary conversation text.
The composer offers answer fields for the agent's questions while nothing it
wrote follows them (conversationQuestions.js
`latestAssistantQuestionsAwaitingUserReply`: JSKIT's read of the completed
final reply with a lookback of one, and only when it is the agent's last words;
the owner, 22 Dec 2026, "Any later words end it", superseding the short closing
line kept by 96b12af22). Nothing is offered while that reply is being written.
A workflow turn that ends with such questions waits for the person's answer
(`awaitingAnswer`), reading the same questions from the saved tail since the
person's latest message, whatever outcome it reported (a `continue` that asks
waits too). At a turn's end its last words count even as commentary
(assistantRoutingOutcomes.js `questionAtEnd`): Claude Code saves a message's
words so when a tool call ends it, and a turn that asked, reported `continue`
in the same message and wrote nothing more ended asking with no reply after its
question, so the plan's next turn started at once (23 Dec 2026, a deep run's
accept question).
The person's next message is a new request (in Auto, Router picks its model), except where a
turn of the plan asked: the question makes the plan wait (`question`,
"Waiting for you: the AI asked you something"), and while the plan is on the
person's answer carries it on, its next turn answering it first (another
session's or Colleague's message stays a request of its own).
Numbered question labels and their suggested choices use the shared inline
Markdown renderer, preserving bold text, code, and links without interpreting
raw HTML. Their file links use the same source-editor navigation as prose.
The application shell handles otherwise-unclaimed ordinary anchor clicks through
Vue Router when their same-origin URL matches a registered page. Root-relative
paths and full URLs preserve their query and fragment without reloading the
document. This applies to rendered Markdown and teleported dialogs as well as
ordinary page content. The shell's not-found route does not turn API, download
or unknown URLs into app navigation. Modified clicks, explicit targets,
downloads and external links keep their existing owners. File links in a chat
transcript are taken first by the shell context's file link listener, which
opens them in Files (source/edit-and-review); the conversation log no longer handles them
itself. The document listener is removed when the shell unmounts.
Explicit numbered questions may include explanatory sentences after the question
mark; those sentences remain attached to their question and do not suppress the
answer fields. Numbered statements alone still do not create answer fields.
The shared hints/status row keeps the same 2.25rem height when empty, loading,
showing suggestions, or reporting assistant activity. It remains a normal grid
row directly above the composer, moving with the input as that input grows or
shrinks. Hint transitions do not resize the conversation area.
Escape returns focus to the composer before dismissing hints, so that focus
change does not immediately regenerate the dismissed suggestions.
The shared Markdown renderer sizes table columns from their content, wraps
prose at word boundaries, and preserves declared column alignment. Table cells
override the inline renderer's arbitrary word breaking; long identifiers remain
bounded. Wide tables scroll inside a labelled, keyboard-focusable container
without widening the conversation. Headers and row separators use theme colors.
OpenCode creates its own native conversation ID. The application storage codec persists it as
`opencode_conversation_id`, separately from the currently selected application's
identity, and uses it for resume, event observation, and the system-prompt registry.
Its native database lives in the persistent service data directory, outside the
temporary process directory removed by daemon restarts.
Sessions without this saved identity start a fresh native conversation; old
caller-supplied IDs are not reused or migrated.
OpenCode connects its turn event stream before submitting a new prompt, retaining
failures raised before a native assistant message exists. An error event does
not by itself prove execution stopped: native idle state or a completed response
settles that failure, and its details become a durable conversation notice.
An acknowledged native abort cancels only that turn's history and event reads,
persists interruption, and releases the controls without waiting for a final
assistant message. An unresponsive abort fails after five seconds and permits
another Stop attempt; it does not claim unconfirmed work has stopped or kill
other conversations sharing the provider process.

Opening Custom loads model catalogues for connected orchestrators concurrently.
Recent results are reused when switching orchestrators or reopening the dialog;
only a first load shows model placeholders. The orchestrator selector stays
available during discovery. Applying a selection still uses the provider's
current catalogue validation. Other paginated catalogue consumers share
identical overview and provider-list queries, including their connected-provider
filter; a provider search or later page remains a separate request.
Codex chat model discovery reuses a successful catalogue for up to thirty
seconds while the account, authentication generation, and runtime context stay
the same. Account transitions discard it. A temporary probe must finish verified
runtime cleanup before its catalogue can be reused; an existing shared assistant
process stays running.

Assistant verification observes an established provider connection without
taking the session's agent-write lock or rebuilding its command environment.
JSKIT's same Codex run owner performs native connection maintenance and loaded
thread restoration, including status/control checks, subscription before resume
and exact run reconciliation. Its provider owner also performs the original
cached-provider selection, replacement, native construction and runtime acquisition,
including observation-stop retry and startup-lock contention handling. The same
owner subscribes to command-control changes and refreshes native project-hook trust
before resume. Vibe64 supplies current authorized account, context, settings and
managed execution preparation. It retains late session/admission
checks, managed registration, ready-health writes and protected-preparation fallback. Authorized resume
settings and the managed workdir are read at their original native dispatch
points, after earlier status and control awaits.
JSKIT's same run owner now owns the original wellbeing timer and runtime lifecycle
state, including the closing fence, session closures and reconciliation tasks.
Its original shutdown still starts invalidation before draining pending work,
shares one shutdown Promise and performs the second invalidation sweep with the
same error priority. Account invalidation enters that owner through the configured
common runtime, preserving the fence before application result formatting.
The same native owner now performs original batch restoration, Helper inventory
under its existing project lock, observation-loss recovery selection, stale
generation pruning and startup unsubscribe/retirement. Vibe64 supplies current
session/metadata reads and its original write-exclusive recovery and readiness
leases. Startup unsubscribe still retains a failed native unsubscribe and retries
client retirement; it does not introduce a server Stop. Vibe64 does not call that
startup unsubscribe: its manager has no unsubscribe operation, and goal recovery after
a restart uses the manager's configured common-runtime reconciliation operation.
The same run owner now coordinates Main readiness and Send preparation. Readiness
acquires the provider outside the existing startup gate; Send acquires it inside
that gate. Vibe64 supplies authorized environment/settings, the gate, identity
storage and health/briefing writes. The owner selects the retained provider,
installs observation, prepares native history, records managed ownership and
recovers abandoned starts in the original order. Ordinary Send uses that same
preparation, preserving its native tool settings and binding on failure.
The existing JSKIT provider owner also runs Main's original native release
sequence: retained-thread unsubscribe, notification drain, shared/cached/persisted
Stop selection and exit-proof classification. It protects retained peers before
changeover releases its provider. Vibe64 resolves the current metadata and supplies
configured managed execution. It supplies lazy authorized Helper-record preparation,
renewal authorization and errors, plus awaited terminal and attachment cleanup.
JSKIT's same run owner coordinates Helper restoration and retirement and the
enclosing session-close lifetime.
The session-agent manager shares overlapping checks after authorizing each
caller. A missing, unloaded, or disconnected provider session goes through its
common runtime's native readiness operation, retaining the application's wait
of up to ten seconds for the agent-write lock. Attachment uploads wait up to thirty
seconds for that lock (`ATTACHMENT_UPLOAD_LOCK_WAIT_MS`), well inside the hosted
edge's minute, and retain it so renewal cannot freeze and clean up a session
while an upload is writing. A holder that keeps it longer (setup preparing the
workspace, Save, Update) refuses in its own words, retryably;
`useVibe64AttachmentCommands` sends the file again after that refusal, after the
storage lock's `vibe64_agent_attachment_busy`, and after an answer that never
came back (status 0, or a 5xx without a code), waiting 1, 2, 3 and then 5
seconds for up to twelve attempts, then says the holder's words or that Vibe64
could not be reached. A cancel ends a wait at once (`delay` from
`vibe64HeldRequest.js`, which `followHeldRequest` also waits with), so the next
queued file does not wait for it. An upload stored but never answered leaves an
unsent file that expires. `uploadFileRequest` never words a failure with its HTTP status. Admission rechecks the session after waiting, so renewal or archive
cannot be bypassed by a queued upload. Vibe64 configures JSKIT's shared attachment
queue for one upload at a time, matching this storage boundary; selected files
appear immediately as queued and proceed automatically. Concurrent requests from
other composers wait at the same server boundary. Provider checks discard late
responses when their session or connection has closed or changed. Codex helper
ownership restoration belongs to startup reconciliation and helper operations,
not main-conversation readiness.
Codex readiness acquires its provider runtime outside the session mutation lock,
while retaining preparation's agent-write admission. Disconnect cleanup may need
to write that same session, so runtime acquisition must not wait for cleanup
while holding its mutation lock. Thread preparation rechecks the session under
the startup gate after acquisition. Observation loss still stops and records
active work and active goals, but preserves completed main and temporary turns.
Codex runtime preparation is shared by runtime directory across session providers;
waiting callers recheck their own authentication and configuration before reuse.
Runtime-lock contention is a retryable reconnect, not observation loss: it retains
the provider and active run, schedules managed-thread recovery, and never invokes
the shared runtime stop procedure merely because another startup holds the lock.
Once an idle process has been verified stopped, the next automatic connection
check can recreate it and resume the existing conversation without replaying a
message or requiring an explicit Resume.

The browser coalesces checks for the same
connection and retries failures after one second, backing off to thirty seconds.
It retains the reported failure in the connection notice until a successful
check. A control-socket path configuration error, failed control recovery, or
unsupported native history stops timed retries and shows the repair instruction
beside explicit Retry. Renew is also available in that failure notice, preserving
the draft and access to the existing manual handover workflow. These actions appear
before the compact checkpoint notice and wrap within narrow chat panes.
Checkpoint diagnostics stay collapsed until requested and scroll within a
bounded area, keeping the conversation and composer visible.
Git, session shell, Env, database, preview and browser command sockets use compact,
process-user-scoped names in the server temporary directory. Their identities
include the full wrapper path and control kind, keeping projects and sessions
separate without placing a long workspace path in the socket address. The shared
path builder checks the OS byte limit before binding; an oversized configured
temporary root reports `vibe64_agent_control_path_too_long` with a repair action.
A command socket answers a refusal with the refusal's own status, such as 400
for invalid JSON and 413 for oversized input; other failures keep their code's status.
The command helpers those sockets serve (the session shell wrapper and runner,
Git, Env, Preview, Playwright and Helper commands) and pending uploads are live
session state, not temporary files: an agent keeps their paths for its whole life.
`codexAttachmentPaths.js` owns their root, `<system root>/attachments`, which the
server names at startup. The terminals feature passes it in every caller's
environment, startup preparation included, so every caller resolves the same
root; an environment that names none uses the local state root. Helpers and their control files are rewritten
idempotently whenever an assistant starts or reconnects. Only the listening sockets stay in temporary space.
A session's final close (its archive, in the stopping phase, or the discard of a
renewal successor that never went live, just before its record is removed)
removes its own `codex-git-command/<hash>/` directory, control files included, and stops its Git control;
renewal, changeover and project runtime closes keep both, because the same
session reconnects and rewrites them.
An archived session, such as a renewed predecessor, prepares no assistant: its
check reports `vibe64_session_archived` and stops timed retries.
An unavailable AI connection is a separate account-attention state: it stops
timed retries, shows the server's refusal, and offers **Go to AI Accounts**
through the existing account dialog. The refusal names the account the selection
needs as AI Accounts does ("Claude isn't connected. Reconnect it in AI Accounts
or choose another model."): each access reader supplies `missingAccountLabel`
(see [Connections and health](../accounts/connections-and-health.md)), and the
shared `unavailableAssistantError` writes the sentence for `assertCanUseVibe64Assistant`,
the routing resolver and the AI setup screen's role errors alike. A signed-out account,
whose reader reports no connection identity, is refused this way, never as a connection
Models no longer recognises ("Review Models" is only for a selection no access reader
answers for). Only a refusal the
reader cannot name says "The selected AI connection is unavailable."; the chat
shows its own generic text only when the refusal carried no message. Every link or button to AI
Accounts reads **Go to AI Accounts**, never "Open AI Accounts", which reads as
the OpenAI brand. Account-change events recheck readiness, including when they arrive
during an older check. Drafts remain intact and no message is sent automatically.
Session detail reads have a twenty-second deadline and honor query cancellation,
so a hung read cannot trap later recovery attempts. Each complete check has a
forty-five-second deadline. Disconnecting or leaving the session cancels that
browser's check and retries without stopping provider work;
old responses cannot overwrite the new connection's status. Hidden browsers
pause recovery retries and resume them when visible. A successful provider check
requires an explicit success response and remains verified if a subsequent
display refresh fails. Failed checks preserve the active conversation and log
their error code for diagnosis.
Selecting an already verified mounted session performs no assistant check or
transcript reload. Reconnection still refreshes missed session/history state and
recovers active provider work. An idle hidden session defers provider preparation
until selected; that read alone does not mark its provider verified. Account and
session-assistant changes are observed by hidden hosts too, so their next selection
cannot reuse invalidated readiness. Known unavailable/restricted/failed states
keep their explicit recovery path rather than retrying on every tab click.
An empty conversation's welcome can use a host-provided reactive name for the
current person. Without that presentation provider it uses the standalone
personal profile. An explicitly empty host name stays generic instead of falling
back to an unrelated profile. This name changes only the welcome, not authored
messages or saved conversation history.
An explicit Possible answers block remains one selectable answer group when
explanatory prose or a numbered recommendation list appears before it. Only
actual numbered questions become separate required fields, so ordinary
numbered content retains its normal Markdown presentation.
When canonical session state reports a completed turn that was not observed
through realtime conversation delivery, the mounted conversation rereads its
durable history. A missed notification therefore cannot leave a completed
answer absent until the person sends another message. It rereads once per
completed turn (`conversationLogCompletedTurnIdentity`: the session and turn,
not the revision), and once more only when that turn works and completes
again: the idle session's later writes (metadata, repository checks, the
turn's checkpoint, goal and routing follow-ups) move its revision alone and
reread nothing, and a completion the realtime change already reread is not
reread when the session's own read arrives at a later revision.
Session and terminal services share one session-event publisher. Each event
carries its trusted project identity, allowing the host to authorize delivery
before conversation patches reach a socket. Mutation services own completion
events; action declarations do not publish the same completion again. Lifecycle
progress remains separate from completion.
Long user messages remain available in full but initially use a compact preview
that each reader can expand or collapse.
The shared composer inserts ordinary `[Image #1]` and `[File #1]` references and
shows the same labels beside uploaded files. Removing an upload removes its
exact reference and renumbers remaining references; edited text remains ordinary
text and never deletes a file. Both Codex and OpenCode use the same upload,
reference, admission and retention implementation. JSKIT's native bindings translate
resolved image descriptors into native image inputs; Codex ordinary sends and
steering use the same authorized-local-image conversion; other files remain
available through trusted file paths in the provider prompt. OpenCode also
records per-conversation native access to those attachment directories so its
file tools can reopen them later, preserving unrelated permission rules.

The session attachment service resolves project- and session-scoped upload IDs
and copies submitted files into the existing session artifacts before delivery.
Files prepared for a submission stay for the session lifetime, including failed
delivery attempts that may be retried, and are included in the session archive.
The temporary upload lease still expires abandoned uploads. A retry can resolve
the same ID from session artifacts after that temporary copy has expired.
Conversation records retain IDs, safe file names, sizes and references without
provider paths or file bytes, preserving paginated history. Clicking a queued or
sent file opens the shared dialog: supported raster images display inline and
other files offer download. A failed image decode falls back to download. The
read route uses the existing project authorization and resolves the attachment
within its session; active document formats such as SVG are download-only.
Send, steering and Resend clear only the upload IDs acknowledged for that
message, preserving newer draft uploads and renumbering their references.
Older conversation records that retained only file details cannot recover bytes
already removed by upload expiry.

All AI features resolve the requesting person's effective destination through
`resolveAssistantPurpose`. Main chat, including Router and Auto, uses the owner's
setup, so a team member's main-chat message outside their own lesson waits for
the owner's approval; their other purposes use the team setup, which refuses a personal connection. Database
and source explanations, prompt hints and save naming use the same policy through
their existing purpose calls. Provider admission rechecks the effective connection.
No fallback grants access to personal credentials.

An active owner-only turn remains bound to its native connection. Collaborators
cannot steer it, submit a proposal, or queue a replacement request. Their composer
is disabled until the turn ends; its draft and attachments remain intact. The
existing realtime access refresh then restores ordinary Send through their
permitted model. Independent helpers remain available during that turn.
Proposal routes, actions, storage writers and review UI have been removed.
Historical proposal artifacts and attachments are left untouched; no startup or
request-time data repair runs. Previously delivered messages retain their history.
Focused policy and lifecycle tests cover shared routing and denied personal
steering; the browser check covers realtime draft preservation without proposals.

New paginated Codex conversations persist their native identity and empty
history before Vibe64 publishes them as ready. Their initial native name is
their conversation id. This one-time initialization reads only the newly
created empty thread; it preserves pagination and does not hydrate an existing
conversation. The first message can therefore resume the same conversation
without requiring an earlier model turn to create its history records.

Vibe64 expands the session's opening project request with Genesis guidance once.
Ordinary follow-ups and active-turn steering remain ordinary conversation
instead of regenerating that complete prompt. An explicit Deslop request uses
the same visible message-delivery path with a narrow task marker so Genesis can
compose cleanup instructions for the selected task changes or explicit commits.

If an inactive conversation still names a Codex thread that the provider
reports as exactly missing, the next message enters the established thread
replacement path. Vibe64 records the replacement, restores the durable visible
conversation into the new provider thread, and then delivers that message once.
An active turn and unrelated invalid provider requests remain failures rather
than being reinterpreted as missing history.

Genesis owns project guidance composition and the standalone integrations for
all three agents: Codex and Claude Code SessionStart hooks and the OpenCode
system-context plugin. Those integrations remain installed for independent CLI
conversations. For a registered managed conversation, the host resolver returns
an explicit delivery result with empty text, yielding to JSKIT's native delivery.
Vibe64 supplies Genesis-composed project guidance, main/temporary identity and
managed-operation capabilities to that runtime. A resolver failure or invalid
ownership record fails instead of silently selecting standalone delivery.
Senior/Junior routing, Auto planning, coding and review/deslop remain Vibe64's
turn-level orchestration. The integration does not change those workflows.

Codex and Claude bind native conversation IDs before work can begin. A new Codex
thread is registered before its first turn; a saved thread is registered before
resume, which can immediately schedule a goal. The runtime-local registry lives
at a stable path outside source and survives controller reconnection. It contains
host context and exact worktree paths, never credentials or authored messages.
Codex's shared process receives the resolver environment; hooks do not inherit
per-thread shell environment. Claude receives it on both JSON and native-terminal
launches. Each managed conversation has one delivery owner; Genesis contributes
content through Vibe64's composition boundary.

JSKIT installs Codex developer instructions and verifies their effective native
configuration. Changed instructions or an unknown installation also receive a
developer-context revision before new work; native compaction rebuilds from the
current configuration. Claude's native turn owns the original instruction queue
and process hooks, reusing compatible processes or restarting against the same
history with current prompt arguments and native prompt snapshot reuse disabled.
OpenCode's shared plugin owns instruction routing and cache invalidation while
Vibe64 retains the fixed composer and its bounds. Its system transform reads project guidance before each
inference and invalidates cached supplied prompts on compaction. Ordinary user
messages and tool continuations receive no repeated static instructions, and
existing native history remains intact. Standalone Genesis hooks continue to
refresh their own guidance at native lifecycle events.

The Vibe64 Genesis executable grants Git trust only to a registered native
session's exact worktree when invoked there. Codex and Claude supply their native
ID on stdin; OpenCode supplies it through the existing hook-input environment.
OpenCode's verified parent IDs also retain trust for native child sessions.
Unregistered sessions and other worktrees keep Genesis's ordinary ownership
checks. This uses scoped compiler trust, with no global Git configuration or
ownership changes.

Vibe64 disables the unused Genesis turn lane with
`GENESIS_TURN_CONTEXT_ENABLED=0`. Idle foreground preparation synchronizes all
three generated integrations under the existing source-write admission, alongside
skills. Goal start/resume uses this same preparation. Claude inspection defers a
new native process until work is submitted, so startup reads the prepared hooks;
it still reconciles already-owned processes without synchronizing source.
It does not migrate authored project contracts. Managed Codex and Claude read
current project guidance during their next conversation preparation; OpenCode
reads it before each inference. Updating an already-loaded OpenCode plugin's code
still requires the next provider instance load. Non-project helpers keep their
bounded task instructions and do not load project hooks.

Non-project, tool-free conversations have no Genesis project plugin. OpenCode's
host plugin therefore installs their validated, host-supplied context directly
in the system lane, replacing coding-agent defaults for that exact native
conversation only. It reads the current context on each model request so a
refreshed host snapshot takes effect without adding a user message. Managed
project conversations use the same JSKIT transform with Genesis-composed guidance.

Every real human turn keeps the person's authored text unchanged. Vibe64 adds
no turn context: no name, actor id, policy identifier, tone, response length,
experience, explanation style, project note, question format, or concealment
instruction. Genesis retains a generic bounded turn-context capability for
hosts that need one, but Vibe64 deliberately does not use it. When Codex mirrors
a user message entered through its native terminal into Vibe64 History, that
history item inherits the actor metadata from the latest Vibe64 UI message.
This human attribution is internal conversation data and is never sent to the model.

Main and temporary chat share JSKIT's `createAssistantMessageDelivery` controller
for optimistic entries, failed sends and canonical receipt matching. Vibe64
supplies its native transport, admission policy and authoritative receipt watcher;
the shared controller has no Vibe64 session or provider dependency. Active-turn
steering opts into its ordered delivery queue. Each submission immediately clears
its draft into a Pending bubble, and the composer stays available for further
text guidance. Transport acceptance or the exact durable receipt advances the
queue. Failures remain in their own bubbles with Retry, retaining the payload and
message ID; later guidance and newer drafts remain intact. Retiring a conversation
discards its unsent queue so it cannot send into a replacement session. This
browser-memory queue does not persist unsent messages across a browser reload.
Message delivery and provider work remain visibly distinct. The composer shows
the initial send while the message is being accepted, then reports the selected
assistant as working for the rest of the active turn. The session tab and
assistant avatar use that same live turn state until completion or interruption.
New Send and Steer submissions clear the draft immediately. Their pending
conversation entry retains the submitted text, and later delivery leaves any
new draft untouched. A rejected Steer restores its original text only when the
composer is still empty and no newer submission exists; otherwise its failed entry keeps the Retry and Edit
actions without replacing the newer draft. Retries retain the same message id.
A durable user-message receipt with the exact submitted message id settles Send
even while the HTTP request remains pending.
Unrelated messages do not acknowledge delivery. Codex records that authored
message from its provider receipt before subsequent answer notifications;
expanded Genesis instructions remain out of visible history. The normal HTTP
completion shares the same write and cannot duplicate the user message.
Codex finishes delivery and its admission bookkeeping from either the exact
persisted receipt or the provider acknowledgement; it does not wait for both.
Once the receipt confirms delivery, the message-delivery path does not repeat
its bookkeeping or resend that message when a late acknowledgement fails.
Stop settles when the matching turn becomes inactive or the interrupt request
returns. Subsequent session reconciliation runs in the background. Recoverable
Git checkpoints retain their lifecycle without holding the composer busy after
the stopped state has been published. A new message may start without waiting
for an already-confirmed message's HTTP response. A later turn can also be
interrupted while an earlier confirmed Stop request is still finishing; the
transport does not discard it as a duplicate in-flight command. Late results from an older
request or a previously selected session cannot overwrite the current draft.
An interruption failure uses the top error banner so it cannot cover the mobile
composer's Stop or Steer controls. Retrying, a changed turn, or leaving the
session clears that failure.
If message delivery fails, the exact error belongs to the failed message with
its Resend, Cancel, and Edit actions inside the scrollable conversation. The
composer does not repeat that raw error below its input or let it displace the
chat layout. If the server disappears after claiming a prompt but before the
provider creates a turn, Vibe64 fails the expired unowned claim automatically
so the next message can start normally.
When an OpenCode provider reports successful completion without a user-facing
response, Vibe64 makes one bounded continuation request for that response. If
the provider again returns no response, the turn fails visibly instead of
appearing to have completed silently.

The chat cog opens a compact selector for the AI used by that session. It shows
only currently connected providers and currently available models, chooses a
compatible conversation agent automatically, and offers the selected model's
thinking choices when present. If a saved model is no longer available, the
draft shown in the cog moves to that provider's available default, then its
first available model, for the person to apply explicitly. If the saved provider
itself is unavailable, the draft offers another connected application/provider
and explains that Apply is required to reconnect. It never saves
that replacement merely because the picker opened. Up to six models
remain immediate buttons; a longer provider list becomes one searchable
autocomplete so the selector stays compact. When a host
exposes configurable model access, the owner sees the same warned unlock switch
as account settings. The cog also exposes a direct return to the host's
recommended model; relocking first moves the current session to that model, and
a session whose prior model was already relocked can still recover because the
target selection is checked independently. A provider-default thinking choice
delegates that setting to the provider instead of substituting another listed
choice.
Applying an engine change checks destination access, stops the old controller
under the existing session write lock, and preserves native history. It does
not need the old account to authorize a new prompt. Codex retains its thread id
and workdir independently of the currently selected engine; OpenCode keeps its
existing deterministic native session id. Returning Codex goals are paused
before native resume, which can otherwise start a goal automatically. After
work in another engine, an ordinary Send must catch Codex up before Goal can
start or resume work.

The ordinary Send path reads the canonical stored bubbles and prepends the
changeover context to that same user request. A new engine receives the latest
30 visible messages; a returning engine receives every missed or corrected
message and the identities of removed messages. User messages, answers,
commentary and system notices supply the context; there is no separate summary
or acknowledgement turn. Each message carries its recorded assistant selection
when available, so the receiving agent can distinguish models such as Astra and
DeepSeek within Codex. Missing historical model attribution stays unknown.
The visible user bubble retains the authored text and
attachments. The filesystem transcript preserves engine attribution and the
original content fingerprints at message creation, so even an immediate edit
before the engine's next Send is detectable. Corrections preserve those original
fingerprints; existing answers acquire one before their first correction. One
`assistant_changeover` metadata record tracks each engine's received content
fingerprints and the chat revision it has seen (`seenThrough`). The Main
binding's transcript reads the changes after that revision, the newest messages
and one message by id (`createMainConversationHistory`), so JSKIT's send, AI
change and delivery check, and Vibe64's own changeover for temporary chats, read
what the engine missed rather than the whole chat; an engine with no revision
yet (every engine of a chat release 12 delivered to) reads it whole once and
saves one. Edits to older bubbles therefore remain detectable across any
number of switches and server restarts. Only the server reads that record:
pages and the assistant's tools receive a session without it
(`genesis/program/sessions/workspaces.md`).

While delivering a changeover request, that record freezes its message id,
prompt, attachments and history snapshot. Each adapter records the native
thread immediately before sending. An explicit native rejection permits retry;
an uncertain receipt is checked against the native message id without replay.
Unconfirmed delivery remains a visible error and does not prevent selecting
another engine. Receipt recovery restores the authored bubble and advances only
the snapshot actually delivered. Operational logs record preparation, acceptance
and uncertainty with engine/thread/message ids and counts, never prompt text.
Hosts may mark account-wide access controls as management-only; only their
enabled model results appear in the cog, while the control itself remains on
the host's account-management surface.
**Start an AI session** shows main chat's saved AI without reading any model
catalogue or starting an AI tool. Its **Change** reuses the Custom picker
(`Vibe64SessionAssistantMenu` with a `saveSelection` callback) for that one new
session; the picker starts its catalogue reads only when opened. The dialog
sends the applied selection as creation's `assistantSelection`, and the
sessions service resolves it against the same live catalogue as Custom's Apply
in an open chat, so the new chat starts Custom on it. Between turns, Custom can
change orchestrator through the existing context handoff. During an active turn,
the picker saves settings for subsequent turns; unfinished goals retain their
current orchestrator. Creating a session on the main AI does not
load model catalogues; opening Custom starts those reads separately from
provider/thread preparation. Distinct OpenCode provider ids remain distinct
model choices, so separate routes or plans from one provider can coexist. People can choose among
already connected AIs even when they cannot manage account connections; only
people who can manage connections see the shortcut to configure more. Loading,
retryable failures, and the absence of a connected AI remain visible in the
relevant selector.

Codex model choices use the running provider's paginated `model/list` catalogue,
including its display names and supported reasoning efforts. If no Codex service
is running, discovery starts one temporarily and verifies its shutdown before
returning. Configured-only reads retain the configured default without model
discovery. Selected model and reasoning ids survive persistence
and turn mapping unchanged; selection validation uses the live catalogue.
Provider-filtered discovery and validation retain the full catalogue identity.
Curated-only dispatch explicitly uses the configured model view so it does not
depend on GPT discovery. Genuine catalogue changes still reject stale selections.

Managed OpenCode requests allow up to 128K output tokens only when the selected
model advertises that capacity. A smaller advertised output limit remains
authoritative, while a missing or invalid limit retains OpenCode's 32K
fallback. OpenCode uses the same managed ceiling when reserving context for the
response and deciding when to compact the conversation.

The AI Terminal follows that fixed session engine without substituting another
one: Codex, OpenCode and Claude sessions expose their own native interactive
terminal. A person starts the interactive terminal explicitly and
sees the complete terminal rather than a collapsed status line. Closing it
terminates and hides the terminal, and a clean terminal exit such as Ctrl-D
hides it without affecting the durable conversation.
JSKIT's Codex CLI codec omits permission overrides for remote resume: the native
client rejects them, and the existing server thread owns its saved permissions.
Local terminal launches retain their explicit policy. Codex's remote client also
checks the server-wide account before resuming; a per-thread external-provider
connection does not bypass its native OpenAI sign-in requirement.
Terminal availability checks the conversation's native connection, independently
of the next routed chat mode. Each open terminal retains the connection it was
started with; input rechecks the current viewer's access and connection identity
without loading full chat history. A changed connection requires closing and
reopening the terminal. Reading,
resizing and closing remain available after AI access is lost.
The shared terminal WebSocket route serializes each connection's incoming
messages through its existing authorized write/resize operations. An asynchronous
access check cannot let later characters or Enter overtake earlier input. Errors
retain their existing visible response and do not discard the connection's later
messages; this transport owns no native conversation or account state.
The running OpenCode terminal accepts picker, dropped and pasted files through
the shared attachment queue. Its server handoff resolves upload IDs into retained
session files, grants that native conversation access to their directories, and
inserts references without an Enter keystroke. Ordinary text paste stays with
the terminal. Upload completion remains bound to the session and terminal that
accepted the files; switching or closing cannot insert them into another terminal.
Failed handoffs remain retryable, and read-only terminals cannot attach files.
Goal reads and pause/cancel controls likewise target the saved goal's connection
independently of the last visible chat selection; starting or resuming still
checks the effective destination's access. In Auto, the goal menu explains the
explicit-mode requirement before submission and omits Start (it never offers
Resume: a waiting goal continues from the next step, which in Auto offers no
Continue until Senior or Junior is chosen); Pause and
Cancel remain available for an existing goal; the wrapper gates them by the
binding's `stopPending`, so a sending or unconfirmed chat message never disables
them, while Set keeps the binding's `pending` and the next step holds the goal's
Continue while a message is sent, never while an answer runs (a goal command
interrupts no turn, so a goal paused mid-answer continues at once). An
unavailable goal observation
never marks a saved goal complete or unlocks Auto. The retained goal binding and
allowance resource separate viewers, and a late goal response cannot update
another viewer's controls. Message-goal retries retain their original UUID and
captured target; uncertain delivery uses inspection rather than automatic resend.

Opening the selected session view prepares that session's chosen provider and
native thread without sending a model prompt or loading the provider catalogue.
Creating a session by itself does not start a provider. Open sessions in one
workspace share a single running Codex service and a single running OpenCode
service according to the assistant each session has selected. Codex and
OpenCode remain independent: a provider service runs while
at least one matching session is open and stops after the final matching
session closes. On a managed host, the provider also remains attached to the
exact Vibe64 server controller that started it; if that controller disappears,
the provider's complete process tree stops rather than surviving as an orphan.
An OpenCode cold start gets one full readiness window rather than churning
through short-lived replacement processes. Prompt admission still happens only
after that service is ready. Native plugin dependency downloads use the workspace's
existing OpenCode cache across process restarts; npm prefers cached packages and
fetches missing ones. Credentials and configuration remain in each private runtime.
An immediate first message joins the same in-flight
provider and native-session preparation instead of starting either operation
again. A startup failure remains attached to the unsent message as a readable
retryable error rather than becoming a generic server response.
Conversation identity, working directory, command environment,
model settings, and provider history remain session-specific even though the
resident provider process is shared. Capability discovery without an open
session may run a bounded command but does not leave another provider service
running. OpenCode and Codex shell commands and any descendants they leave
running are attributed to the originating project session through their
ordinary provider command boundaries, and closing that session drains those
descendants.
The shared OpenCode configuration defines helper subagents for connected
providers, while task admission and native chat/model hooks restrict use to the
registered parent's selected provider and effective Quick helper model. A Quick
helper choice in another tool or provider is not exposed as a native subagent. Resuming a
helper from another parent is rejected. The plugin resolves native child
`parentID` ancestry for command control, history unwrapping and host capabilities;
unknown or unverifiable ancestry fails closed. Helpers gain no extra account or
command permissions.
OpenCode progress broadcasts coalesce to at most one per second per session,
with the first state published immediately. A meaningful reasoning sentence or
completed part can queue one bounded, tool-free summary through effective Quick helper
using the common scoped manager and the submitting actor. This helper may run
under another orchestrator without changing the working OpenCode model. Streaming and final projection share turn-owned entries, so
replayed parts never submit duplicate requests and initial partial words do not
consume a part. The existing completion reader waits for the helper's finished
answer. Main completion persists any missing mechanical headlines before its
answer without waiting for a model request. Turn closure cancels outstanding
summaries and deletes the native helper session. The native run retains only its
exact helper scope, destination, connection identity and execution reference;
failed cleanup is retried before another summary or on session closure, including
by a fresh controller after restart. A restored turn takes its actor from its
previous run or, when the saved routing request sent it (the routed message or
its automatic follow-up), from that request; the routing coordinator answers
that question with its validated request reader. A restored turn without an
evidenced actor uses mechanical headlines instead of requesting a model summary. Full provider
reasoning is not persisted.

Tool-free helper turns run without the session source lock, while provider
thread ownership and terminal admission still protect cleanup and renewal.
Environment inspection retains the same provider identity as interactive chat
without preparing the project again. Writable detached turns keep their source
lock. The helper compatibility gate accepts stable Codex versions at or above
`MINIMUM_CODEX_VERSION`, defined once in
`packages/vibe64-runtime/src/server/minimumCodexVersion.js`. Tests import
that minimum and derive version boundaries from it. Versions compare numerically
by major, minor and patch; newer releases need no allowlist update. Older or
unrecognised versions fail before configuration and hook inventory. Accepted
versions still pass the existing isolation checks, with shell, hook, plugin,
clock, sleep and context-budget features disabled. Model selection remains the
provider-owned Luna-low profile. Minimum-version acceptance does not prove that
every future Codex release preserves the tool-free execution contract.

Contextual prompt suggestions prioritize the current unsent draft, then recent
visible user and assistant messages, grounded in the session's Blueprint. Newer
user corrections supersede earlier plans. Suggestions should develop that
intent without inventing requirements or repeating finished or declined work.
The browser waits for a five-second typing pause and enforces a thirty-second
minimum between generation starts. Unchanged drafts never poll, and focus does
not regenerate dismissed hints. Unavailable submission suppresses suggestions.
The browser cancels superseded requests and
rejects late responses. Cancellation submits only its operation and browser
origin, without resending the private draft. The HTTP route preserves omitted
optional fields so action validation can admit that cancellation. Draft context
is bounded to its latest 4,000 characters;
it is sent only to the tool-free suggestion helper, not saved as a chat message.
The server resolves the requesting actor's effective Quick helper destination
before creating a provider profile; a personal main-chat selection does not block
an accessible Quick helper. Cache identity includes
the actor, exact destination and connection generation, routing revision, draft,
Blueprint and conversation. Routing is rechecked before publishing a result.
Each actual generation uses an independent tool-free scope. Its native
conversation/turn and managed execution IDs are retained in a feature-owned
session artifact until verified cleanup; those records never contain the draft.
Superseding work waits for the old job's cleanup before reusing that actor's
record. A failed cleanup blocks new hint inference for that actor and is retried
by the next request or session close, including after restart. Cancelling a
session also waits for requests still preparing their context.
Successful generation without a draft also stores a shared suggestion snapshot
in the session's private assistant artifact and publishes a session refresh hint.
When the actor's Quick helper is unavailable, the server may return that snapshot
only while its complete conversation/Blueprint basis still matches; this path
does not invoke inference. Draft suggestions remain actor-specific and are never persisted in
this shared artifact. The browser requests hints, including private drafts,
whenever `prompt_hint` is available, using the same path for every actor. Missing,
stale or unreadable shared hints stay absent until authorized generation succeeds.
An empty conversation still uses its Blueprint or draft; generic starters are
reserved for a session with none of those inputs.
Suggestions may preview their full text in an otherwise empty
composer without modifying the draft. Showing or hiding that preview preserves
the composer's geometry, while text the person actually enters still grows the
composer normally. Selecting a suggestion inserts ordinary editable text.
Suggestions must form a complete set of three valid, distinct label/prompt
pairs. Malformed or overfull responses are ignored, not displayed as a filtered
subset. The browser and server share the same normalization contract.

If an OpenCode provider later rejects a previously saved key, or its connection
was removed while the turn was being admitted, the failed turn records a durable
recovery notice that links the owner to AI Accounts without exposing the raw
provider credential error. Other structured OpenCode API
failures preserve the readable provider message and add the same durable
account-management route. Existing conversation and project changes remain
available for either failure, and the person can retry after the account is
recovered. Other OpenCode turn failures preserve their readable error in a
durable conversation notice without sending the person to account settings.
Genesis hook failures format their structured scope, timeout/exit/signal,
elapsed time and bounded stderr into that notice, with a runtime-repair/retry
instruction. Legacy hook failures identify the missing diagnostics and leave
timeout unconfirmed, instead of displaying a Bun stack.

When Codex reports its exact structured usage-limit condition, the durable turn
outcome links directly to Codex usage and billing while preserving completed
project changes. Similar prose alone is not classified as quota exhaustion, so
an unrelated failure cannot gain an account link merely because of its wording.

## Implementation map

### Application conversation and host boundaries

The Public Claude process wrapper reads the existing managed handle's bounded
stderr before confirmed startup cleanup removes its temporary file. The existing
reader marks a truncated tail; the wrapper discards its first partial line so a
credential cut at that boundary is not retained. Non-truncated log shapes stay
unchanged. During initialization only, it applies the existing operation sanitizer, including
exact credential values from the supplied native environment, and retains that
diagnostic privately on the original error. The existing message-delivery
operational event reports it separately; error message/code, HTTP presentation,
native identity and the original single cleanup remain unchanged. Successful
startup and later normal Stop do not capture another startup diagnostic.

The ordinary entry is `service.assistantSessionOptions` / `runMainAgentWrite`,
then the session agent manager's `callSessionProvider` (`agent/sessionAgentProviderCalls.js`) and
`providerOperation` (`agent/sessionAgentConversationOperations.js`), then
JSKIT's common conversation runtime. Main and retained read, Send/Start, Wait,
Stop, Delete and supported goal commands use that dispatcher. The three
`agent/providers/*SessionAgentProvider.js` modules supply
`prepareConversationRequest` / `projectConversationResult` for their existing
input and result shapes; those codecs do not choose another runtime or own a
native command loop.

`mainConversationBinding.js` supplies the one `createSessionConversationBinding`
constructor. The service obtains the selected registered provider through the
manager's existing `conversationProvider` lookup. Each provider's
`prepareConversationHost` supplies its actual native owner, preparation/close
operations and original history projection; it no longer constructs the
application binding. The shared constructor assembles admission, identity,
transcript, selection and delivery reads, preserving passive/native read behavior.
The lower `createMainConversationBinding` storage facet, `openMainConversation`,
`readMainConversationHistory`, lazy `readStream` and scoped authority guard remain
in that same module. `temporaryConversationRecords.js` owns Temporary's
`selectedContext` and `providerInput`, and `temporaryConversationTurns.js` its
`persistentConversationOptions` and `routingContext`: its logical identity and
history remain distinct from Main.
Before a native ID exists, manager `createConversation` completes its original
access/profile checks and invokes the runtime's `createNativeConversation`.
The configured host uses `prepareSessionConversationCreation` to select the
original request codec and native owner without opening a Main binding. The
three drivers call those same creation owners; Claude's owner now also performs
its original UUID/acquire/profile/persistence/two-save sequence. The parent
records the returned identity before Start. `runScopedTurn` retains the Helper
create/receipt/Start/receipt/Wait/Stop sequence without a placeholder identity.

`nativeConversationRetirement.prepareCodexModelRouting` owns the existing saved
provider-home check and pin. The provider registers it as `prepareSelection`;
Main and Temporary selection invoke it through the manager. It preserves an
existing history's storage location and rejects unsupported relocation.

`readSessionConversationContext` in the same binding module owns the original
context validation, snapshot acquisition and workspace/selection gates. Its
closed policies preserve Codex's full matching snapshot, OpenCode's bounded
matching snapshot and Claude's captured/pinned snapshot. Scoped early branches
retain their original project-free behavior. The old context functions only
adapt signatures; they no longer choose or validate the application context.

Explicit Codex, OpenCode and Claude readiness enters the same conversation runtime's
`ensureNativeConversation` API after the manager's original authorization and
coalescing. Its configured host prepares the registered provider's original
application facilities; the driver and existing native owner decide readiness,
recovery, acquisition and native result projection. OpenCode application phases
retain fresh context checks, source-write leases and the unchanged-record commit;
they neither inspect native maps nor select native recovery. Claude retains its
original acquire/readiness sequence inside its driver. Codex's same run owner
chooses observation-loss settlement, passive managed-connection verification or
write-admitted preparation. Its original source-write lease, current-record fence,
health effects, account/Genesis preparation and result projection remain application
facilities at their original phases. Managed/provider capture and connection checks
use the same native maps; passive verification still does not take the source-write
lease. No retained binding is opened and no inference is sent solely for readiness.

Session/scope shutdown uses the common disposal API as described below.
The common application binding now owns the original Main message policy: Codex actor reuse/conflict, Genesis rendering and settings/briefing receipts; OpenCode duplicate inspection, actor admission, opening/explicit rendering and authored receipts; and Claude entry preparation, actor metadata and admission callbacks. Their native owners retain the original Send/steering phases and distinct scope/renewal predicates. OpenCode's original empty-input, context-before-ID and raw-result preparation now live in that existing message owner, preserving monitor capture before duplicate lookup. Historical message IDs come from the existing storage codec; the shared application-error module supplies the original result mapping. The binding imports no process host. Startup reconciliation
and account invalidation use the configured common runtime; their original
native sequence and terminal closure order remain intact.

`publishMainConversationEvent` awaits application publication before canonical
publication and resolves the namespace at that later position. Codex supplies
its public event without `nativeGoal` while the common runtime receives the
original event. `conversationActor.conversationActorMetadata` and
`conversationReviewActorMetadata` own authenticated actor and Vibe64's own
attribution (a note, or a message Vibe64 sent by itself with `actorId: "app"`;
a turn routed as a review stays the person's when their message started it);
each native result caller retains its original metadata precedence.
Its Codex receipt codecs, `codexDeliveredConversationMetadata` and
`codexTerminalConversationMetadata`, preserve delivery-time saved-selection lookup
and terminal echoes' latest UI actor. `sessionTurnCheckpoint` constructs the
original Codex Main/Temporary checkpoint callback: Temporary retains its supplied
outer identity and publishes idle after the checkpoint, while Main rereads its
original current-turn metadata and outcome. Other engines retain their original
checkpoint result projections. `claudeConversationEvents` owns Claude's original
`publishRun`, `publishMessage` and `receiveTurnEvent` bodies, preserving
checkpoint-before-state and stream-removal order through one native event sink. OpenCode `writeRun`, `writeConversationProjection` and
`publishConversationTurn` retain their transaction, fresh-session read and
null-write handling; `projectReasoning` remains cosmetic product presentation.
Those store/event projections do not implement native turn state.

`codexSessionRegistration.createCodexSessionRegistration` constructs one shared native provider/run
owner pair and the existing account, storage, environment, preparation, catalogue,
attachment and terminal facilities. The registered Codex provider assembles its
selected-owner descriptors directly from those instances; there is no intermediate
Codex controller. Service-wide terminal access uses the actual terminal facility,
while ordinary chat operations still dispatch through the common manager/runtime.
The attachment adapter retains one renewal facility per registration as its retry
identity, so terminal lease retries share their original coordination.

`openCodeSessionRegistration.createOpenCodeSessionRegistration` constructs the original shared native
runtime and its named host, account, message, scoped, lifecycle, renewal,
publication and terminal facilities once. The registered provider assembles the
same configured-owner descriptors from those instances; there is no intermediate
OpenCode controller. Account description uses the account facility's original
context read and selected-connection check. Colleague uses the actual host
preparation, while connection verification uses the same account catalogue cache.

The following are specific application or host contracts. They do not make
every operation in the containing engine module a host responsibility. Native
process/thread/turn state, protocol formats, streaming, recovery and retirement
remain with the same JSKIT owners used by the ordinary driver.

**Authorized context and preparation**

| Named application operation | Caller and contract that remains distinct |
| --- | --- |
| [mainConversationContext.js](../../../packages/vibe64-terminals/src/server/mainConversationContext.js): `readSessionConversationContext`, `readClaudeConversationOwnerContext`; [mainConversationBinding.js](../../../packages/vibe64-terminals/src/server/mainConversationBinding.js): `prepareSessionConversationCreation`, `prepareSessionConversationReadiness`, `prepareSessionConversationDisposal`; [mainConversationMessages.js](../../../packages/vibe64-terminals/src/server/mainConversationMessages.js): `createCodexMainMessagePreparation`, `createClaudeConversationMessagePolicy`, `createOpenCodeMainMessagePreparation` | Existing preparation callers share the original context/snapshot authority; Codex namespace admission precedes lookup, OpenCode checks roots before durable selection, and Claude retains explicit pinned selection. Creation and readiness prepare selected request/native facilities only after manager admission; neither constructs a Main binding. Main Codex message policy here preserves actor reuse/conflict, new-turn actor replacement, opening/explicit Genesis rendering and successful settings/briefing receipts at the native owner's existing phases. |
| [codexConversationPreparation.js](../../../packages/vibe64-terminals/src/server/codexConversationPreparation.js): `createCodexConversationPreparation`; [codexAccountPreparation.js](../../../packages/vibe64-terminals/src/server/codexAccountPreparation.js), [codexSessionEnvironment.js](../../../packages/vibe64-terminals/src/server/codexSessionEnvironment.js) and [codexStartupHealth.js](../../../packages/vibe64-terminals/src/server/codexStartupHealth.js); provider `prepareConversationHost` context descriptors | The common context owner invokes the two existing account-home/unavailable-worktree effects at their original phases. Main message facilities discard the opening snapshot and retain environment/account preparation, startup health and failed-message health/worktree handling. `controlPreparation` supplies closing-session Stop facts; the driver invokes the same native control-acquisition owner; `readGoalContext` is passive; `goalPreparation` supplies readiness health/storage preparation and the stored-goal projection while JSKIT chooses native readiness and acquisition using the authorized pinned selection; `inspectionPreparation` checks the original thread before the driver invokes its existing native conversation-acquisition owner. The admission lease and checkpoint effects stay at their original phases. |
| [claudeConversationHost.js](../../../packages/vibe64-terminals/src/server/agent/providers/claudeConversationHost.js): `createClaudeConversationHost`, `prepareEntry`, `checkConfiguration` | The existing Claude owner acquires native entries through authorized context and preserves native closing checks at their original positions. Vibe64 retains replacement/PTY guards, the late session-closing fact, Helper-profile postconditions and Delete-Main protection. Fresh application storage prevents an old captured session from resurrecting a deleted chat; passive retained-turn projection stays inside the native owner. Cleanup and activity reach the owner through `readClaudeConversationOwnerContext`, the session's owner key alone, so a session whose source was never created or was removed can still be closed, archived and inspected. |
| [openCodeLifecyclePreparation.js](../../../packages/vibe64-terminals/src/server/openCodeLifecyclePreparation.js): `createOpenCodeLifecyclePreparation` | Original readiness, interruption, reconciliation and cleanup preparation retains fresh context/account reads, write-admission leases, original run compare-and-write guards, shared process-release effects, PTY cleanup and cosmetic-summary disposal. It captures the actual host, Main, event, presentation and native runtime facilities and creates no native lifecycle state. JSKIT owns native readiness, stopping and retry sequencing. |
| [mainConversationMessages.js](../../../packages/vibe64-terminals/src/server/mainConversationMessages.js): `createOpenCodeMainMessagePreparation` | Main input/context/configuration, observation/publication, result/error policy and exact-thread delivery inspection share the common application owner. The original inspection validates its message and thread before preparing the same host and projecting the native receipt. |
| [openCodeScopedPreparation.js](../../../packages/vibe64-terminals/src/server/openCodeScopedPreparation.js): `createOpenCodeScopedPreparation` | Scoped application preparation preserves profile auditing and bounds, explicit scope and historical message identities, lazy process facts, registry publication, checkpoint and cleanup descriptors. It reuses common context and actual profile/storage/host facilities. Native creation, steering, read-back, Stop and deletion stay in the same shared owner. |

| [openCodeSessionRenewal.js](../../../packages/vibe64-terminals/src/server/openCodeSessionRenewal.js): `createOpenCodeSessionRenewalPreparation` | The original handover/seed application preparation uses the same Main context, host settings and lifecycle release object. Prompt getters, exact native-history constraints, accepted-message errors, ACK write and completion/release order remain unchanged; the shared native runtime performs each renewal turn. |

**Existing identity and storage**

OpenCode's original native-boundary fixture in
`tests/fixtures/opencodeController.js` invokes the common runtime with the
application's actual configured provider and original native owner. Its test
view preserves the original request/result assertions; it does not keep
production controller aliases for scoped operations or create another native
lifecycle. Product commands use the same common handle and native binding.

| Named application operation | Caller and persisted contract |
| --- | --- |
| [codexAppServerSessionBridge.js](../../../packages/vibe64-runtime/src/server/codexAppServerSessionBridge.js): `codexAppServerThreadPreparationForSession`, `codexAppServerThreadIdForSession`, `writeCodexAppServerIdentityMetadata` | Main binding preparation/identity and private renewal use the existing provider-specific metadata. Renewal requires its explicit writer/mutation pair; supplemental fields are restricted to `agent_renewal_*`. Parallel writes preserve the existing empty-string conversion and return metadata without mirroring a captured session. Native settings serialization and isolation verification are JSKIT operations. |
| [codexConversationStorage.js](../../../packages/vibe64-terminals/src/server/codexConversationStorage.js): `createCodexConversationStorage`, identity and native-result projections | Main state and identity reads use the original bounded source descriptor, exact metadata list and shared run-owner reader. Each read stays fresh; initial opening still accepts its captured session, and thread/run/native-result getters remain lazy on the returned snapshot. The original terminal registry supplies terminal presentation. This adapter neither hydrates conversation history nor acquires a provider, owns a native map or caches state. |
| [claudeConversationStorage.js](../../../packages/vibe64-terminals/src/server/claudeConversationStorage.js): `createClaudeConversationStorage` (`select`, `read`, `save`, `remove`, `hasMessage`, `readSessionConversations`, `projectContextRoot`, `modelProviderId`; application-only `metadata`) | The shared Claude owner uses the original session metadata and schema-1 scoped receipt. Metadata writes/deletes are serial; the captured session changes only after success. Scoped saves retain the entry's existing atomic save chain; removal awaits it. The adapter owns no native entry map or cleanup algorithm. The native owner receives the same eight storage functions; the application-only metadata writer remains with renewal and event effects. Validated renewal cleanup rereads its exact hidden successor through the renewal session reader, so discarding a Claude successor does not hit the ordinary reader's privacy refusal. For a renewal successor, `hasMessage` and the metadata writer use the renewal-only transcript check and writers, so briefing the hidden successor does not hit that refusal either. |
| [openCodeConversationStorage.js](../../../packages/vibe64-terminals/src/server/openCodeConversationStorage.js): `writeOpenCodeSessionMetadata`, `recordOpenCodeSessionIdentity`; `opencodeServerProcess.js`: `createOpenCodeHostPreparation`, `storedUpstreamSessionId`, `upstreamSessionOptions.identity.publish` | The shared OpenCode owner reads/writes the existing binding through this historical storage codec. The writer filters absent values, keeps optional mutation/renewal fallback and parallel string writes; the identity receipt retains its four-field comparison and awaited write before updating only the captured OpenCode ID. The original environment-registry publication follows that receipt. Renewal receipts capture the same writer reference at their original phase. These semantics differ from both other writers. |

**Accounts and managed execution**

| Named host operation | Caller and reason |
| --- | --- |
| [codexAppServerAgent.js](../../../packages/vibe64-runtime/src/server/codexAppServerAgent.js): `codexAppServerRuntimeHost`; [codexRuntimeHost.js](../../../packages/vibe64-terminals/src/server/codexRuntimeHost.js): `createCodexSessionRuntimeHost`; [codexSessionProviderHost.js](../../../packages/vibe64-terminals/src/server/codexSessionProviderHost.js): `createCodexSessionProviderHost` | JSKIT's shared account/runtime provider receives authoritative credential identity/generation checks, reconnect recording and the existing managed run/stop facilities. The host selects application roots, resource profile and trusted environment; Helpers omit project/session/user context at the original boundary. Conversations continue sharing that account-scoped server. |
| [claudeConversationAccounts.js](../../../packages/vibe64-terminals/src/server/claudeConversationAccounts.js): `createClaudeConversationAccounts`, `claudeCapabilities` | The account facility supplies authorized native-login/external-key identity, visibility, curated catalogue projection, allowance error mapping and Helper-profile policy. Its single query object comes from the same native owner's `createAccountQueries`; that owner supplies its own inventory and closing state. Native cache, refresh, process reuse and cleanup order are unchanged. |
| [claudeConversationEnvironment.js](../../../packages/vibe64-terminals/src/server/claudeConversationEnvironment.js): `createClaudeConversationEnvironment`; [claudeCodeProcess.js](../../../packages/vibe64-terminals/src/server/claudeCodeProcess.js): `createClaudeCodeProcess`, `claudeFlagSettings` | Helpers use their original credential home/tool-free configuration; ordinary sessions defer command/Genesis preparation until needed. The process module supplies Vibe64 managed execution to JSKIT. Account binding, native arguments, instruction state and process coordination remain in the shared owner. |
| [openCodeHostPreparation.js](../../../packages/vibe64-terminals/src/server/openCodeHostPreparation.js): `createOpenCodeHostPreparation`, `conversationHost`, `prepareSharedProcess`, `prepareProcess`, `writeSessionEnvironmentRegistry`; `agentCommandEnvironment.js`: `prepareOpenCodeSessionCommandEnvironment`; [opencodeServerProcess.js](../../../packages/vibe64-terminals/src/server/opencodeServerProcess.js): `createOpenCodeServerProcess`, `safeOpenCodeEnvironment`, `readOpenCodeCatalog`, `verifyOpenCodeApiKey` | JSKIT's selected-process owner receives authorized connections, private roots, resource policy and the application registry. Colleague's host returns lazy process preparation; the common driver invokes the same native start owner only when its existing reuse/health checks require startup. Catalogue/key checks retain their bounded managed request and product error projection. Native service/API/probe/cleanup mechanics stay JSKIT-owned; the managed server passes on JSKIT's `unexpectedExit`, so the shared owner stops a server that exits on its own at once. [opencodeSessionEnvironmentPlugin.js](../../../packages/vibe64-terminals/src/server/opencodeSessionEnvironmentPlugin.js) `Vibe64SessionEnvironment` supplies Genesis instructions and the exact trusted session-command wrapper to the shared native plugin. |

All three preparations reuse `agentCommandEnvironment.prepareAgentSessionCommandEnvironment`
and `projectExecutionEnv.loadProjectExecutionEnv` where their original contracts
require them. A command a composed host runs in a session for itself (a check, say)
gets the same managed commands through the terminals service's
`prepareSessionCommandEnvironment` (`agentCommandEnvironment.createSessionCommandEnvironment`):
the env naming the session's controls and its wrappers' folder first in `shimDirs`,
which `runVibe64Command` puts first on the command's PATH; the session's close
releases them as it does an engine's. `conversationExecution.createVibe64ConversationExecution` supplies
Claude/OpenCode managed run/stop/inspection; Codex's host uses the same execution
gateway with its account-wide scope. Account access checks and provider `capabilities` /
`resolveExecutionProfile` retain product account visibility, selected-model
and workload limits; `opencodeAssistantCatalog.js` projects those application choices.
Codex's private `codexAssistantCatalog` facility retains the original discovery
budget, caller cancellation and authorized account/runtime preparation around the
same native catalogue and plan-usage owners. Retained-session profile discovery
and account description use the actual common conversation-context and Helper
preparation facilities, preserving their supplied snapshots, lazy restoration and
runtime-option reads. Account access stays in `codexAccountPreparation`, using
the original captured tool home and late provider-options root without a fallback.
These policies neither grant native tools nor substitute for native isolation.

The renewal receipt owner also preserves Claude's fresh context read and saved
ACK/error fields, and OpenCode's two-phase seed receipt: ACK metadata is written
before native shutdown, while the final result includes the subsequent process
exit proof. Those phases remain selected by the same JSKIT native owners. No
receipt implementation changes the hidden successor reader or publication lease.

**Closure and retained resources**

These production sequences run behind the common runtime API. Observing a
different sequence does not establish that an engine requires it. Preserve behavior
during extraction, and distinguish actual resource/state dependencies from application policy and unproven historical differences. The
application supplies its persistence, authorization and terminal facilities;
it must not choose native cleanup steps or retire a binding before all awaited
cleanup effects succeed.

The session agent manager's `closeSession` (`agent/sessionAgentLifecycle.js`) uses the common runtime's `disposeNative` for
retained, unready and uncached native owners. Its configured disposal host prepares
the original application context and options without opening a Main record. The
same JSKIT driver/owner performs cleanup; no provider close fallback remains for
the three common engines. A scope with no native ID keeps its authorized native
owner. Ready retained handles retire only after all awaited completion effects;
unready local handles preserve their original early-retirement fence and use the
configured owner for retryable cleanup. `service.closeAllSessionTerminals` and
`closeProjectRuntime` retain ordered product shutdown; manager `closeProject`
clears matching terminal bindings only after successful provider results. For Codex
and OpenCode, it invokes the configured common runtime project-close operation
without opening a conversation. Claude now uses that same route: its retained
native owner groups the original contexts and closes them sequentially using
current application storage and terminal facilities. Claude account invalidation
also enters the common runtime without a conversation identity. An account change
only drops the account's cached queries; server shutdown fences new work, drains
those queries, then closes conversations; selected-provider cleanup retains its
narrower original behavior. The application
supplies its unchanged account-error conversion. The same native owners preserve
Helper cleanup, shared peer retention and retryable stop failures. Codex and
OpenCode account cleanup also enter this configured runtime operation. Codex
preserves its immediate shutdown fence before result formatting; OpenCode retains
its original pending-start join, target release and failed-start retry operation.
Their closing state belongs to those same native owners. Application guards read
that state at their original admission positions. Goal recovery after a restart
reconciles through `reconcileNativeSessions` on the same configured runtime. The manager keeps
its original engine grouping, per-session access checks and custom-provider
receiver; Codex retains concurrent recovery and generation/pruning, OpenCode
retains per-session failure aggregation, and Claude retains fail-fast sequential
restore/recover. It opens no Main record, creates no new process owner and
replays no submission.

Claude explicit current/native-state reads acquire the original entry and snapshot
inside the common driver. The application reader only appends actual PTY status
and reads saved session metadata. Passive initialization still allocates no native
identity and starts no process.

The preserved order has three distinct sources:

- Resource dependencies require pending preparation and final writes to settle,
  durable ownership to be discovered, and other shared-server users to retain
  their process before common retirement completes.
- Application policy chooses hidden/public access, strict renewal stop proof,
  Helper service retention, explicit forgetting and attachment retention.
- PTY placement before or after native Stop, sequential versus parallel cleanup,
  OpenCode's repeated namespace close and retained-versus-uncached field
  projections have no demonstrated universal necessity. They remain unchanged
  historical behavior; differing sequences alone do not justify new APIs.

Partial failure does not roll every native structure back. OpenCode's original
release removes a target and awaits its registry removal before stopping the
last shared server. If that final Stop fails, the shared process remains and
common retirement fails, but the removed target is not recreated. Aggregate
cleanup retries the retained process/failed startup. Ordinary per-session retry
at that exact intermediate point has not been established by the focused
coverage; earlier abort-failure retries are a different case.

Application startup status is projected by `codexStartupHealth`: the original
background-task ID, health-attempt matching, ready-state deduplication and
publication/error order stay in Vibe64. The shared native readiness owner calls
these same application effects; the projection owns no process or lifecycle map.
Source-bearing Learning keeps the same removed-clone projection after its one
fresh trusted execution-root read. Only the original source-required error with
explicit source-bearing scope and the saved removed marker reaches that existing
Codex handler. Inactive, mismatched and native-directory failures still propagate;
no source reader is skipped or retried.

Its separate unavailable-worktree handler re-reads the session, resolves the current
authorized runtime options and awaits the existing native retirement API before
publishing blocked health. A failed retirement still prevents that publication;
a missing session still receives the original blocked result. It adds no native
cleanup sequence, queue or ownership state.

| Current operation | Caller and observed production sequence |
| --- | --- |
| `codexLifecyclePreparation.js`: `prepareCodexSessionCleanup`, reconciliation and storage facts; `sessionRenewalReceipts.js`: `prepareRenewalProcessExitProof` | Session preparation supplies renewal authorization, deferred metadata and terminal/attachment completion. JSKIT's run owner performs the original pending-close coordination, Helper restoration/retirement and provider release, preserving the same Map/WeakSet references and retryable proof failures. Closing stops live conversations first; a saved Helper record that cannot be restored stays on disk for a later connection and is logged (project closure reports it under `helperRestore.failed`), rather than keeping providers running. Project closure also uses the same run/provider owners for native conversation closure, Helper restoration and project-provider selection. Vibe64 retains authorized project/storage preparation; account shutdown and startup recovery enter the configured common runtime. The same provider owner selects shared-peer retention or persisted process-exit-proof release using the original disk-locked stop; Vibe64 retains exact renewal authorization and result/error projection. Output acquisition, managed-thread registration/recovery and the before-resume observation guard also call the existing native owners directly. Main message selection now builds its native acquisition closure inside the same JSKIT message-command owner; application preparation supplies only the original captured session/thread facts and deferred runtime options. Application preparation supplies the original lazy runtime options and authorized run record; it does not invoke those native commands. |
| `claudeConversationHost.js`: `prepareSessionCleanup`, `prepareConversationHost`; `claudeConversationStorage.readSessionConversations` | Fresh saved receipt decoding stays in the storage adapter. JSKIT restores entries, marks closure, drains native entries before the supplied PTY closure, conditionally forgets successful bindings and clears the marker in `finally`. Project and selected-account policy retain their original predicates. Entry acquisition and account binding/Stop/save now run inside that same owner; preparation supplies authorized context, options and postconditions in their original order. |
| `openCodeLifecyclePreparation.js`: `prepareSessionCleanup` and process-release effects; configured common runtime cleanup | Preparation supplies terminal access, the Helper's shared-process retention policy and reasoning-task completion. JSKIT performs the original terminal-first session-close sequence, target/process drain and result merge with the original partial-failure boundaries described above. Project closure still limits release to the application's registered targets. Scoped deletion reads cleanup preparation only after successful native deletion and the registry write, then invokes that same native session-close owner directly; the deleted scope keeps no exit proof, since no renewal would release it. |

Saved-history inventory and retirement now enter the configured common runtime
through the manager, using the saved `binding.engineId` independently of current
assistant selection. Vibe64 retains authorized storage-provider/directory
preparation, application idle gates and the archive `beforeDelete` transaction.
The same native drivers acquire the existing shared providers and invoke their
original enumeration, export and deletion owners; no retained Main handle is opened.
Claude's native owner applies the original saved-execution, retained-native and
PTY idle checks in order; the application supplies fresh saved receipt and actual
terminal facts, plus the awaited preservation callback. Temporary activity now enters the configured common
runtime through the existing manager and common application preparation, without
opening Main. Original result envelopes and provider/context policy stay here.
Private scoped/activity controller aliases have been removed. Their original
behavioral fixtures use the common runtime and the same native owners; malformed
identity cases remain explicit original-native boundary checks.
Activity likewise comes from the same native owners: Claude first restores fresh saved entries, and OpenCode excludes cosmetic
summary work. Authorized context and session-ID validation remain application
inputs. `generateSessionRenewalHandover` /
`seedSessionRenewalHandover` retain approved handover parsing, hashes, ACK metadata
and the hidden successor's private reader while invoking those same native
owners. Codex `restoreCodexAppServerHelperThreads` supplies authorized record
locations, profile policy and cleanup publication; JSKIT owns durable Helper
records, locks, restoration and retirement. The same native conversation owner performs Helper restoration or ordinary-thread ledger exclusion before admission, and reads its existing map for active temporary work. The native provider owner selects the first eligible provider for plan usage; Vibe64 retains plan-visibility policy. Historical `interruptDetachedChatTurn`
and `deleteDetachedChatThread` commands preserve source-editor cleanup of previously
saved explanation receipts through the service, manager and common runtime. They
retain the saved provider, execution-profile marker and original native IDs without
inventing a scoped identity. The drivers call the existing native control owners;
application providers retain only their original request/context codecs. Detached Send/stream
wrappers are not part of this host contract. Naming, prompt hints and database
tasks use the common scoped runner.

**Interactive terminals**

| Named terminal operation | Caller and preserved native access |
| --- | --- |
| [codexInteractiveTerminals.js](../../../packages/vibe64-terminals/src/server/codexInteractiveTerminals.js): `createCodexInteractiveTerminals`; [codexTerminalAccess.js](../../../packages/vibe64-terminals/src/server/codexTerminalAccess.js): `createCodexGatewayTerminal`, `codexTerminalArgs`, `codexGitCommandShimDirs`, `codexAppTerminalOwnerMetadata`, `activeCodexTerminal`, `activeGlobalCodexTerminal` | The terminal-access facility prepares the original managed PTY request and umask/Git startup shell using the supplied command runner, and reads the existing PTY inventory. JSKIT formats native CLI arguments. Service/manager launch retains authorized environment and account preparation. Full native thread readiness precedes the application source/Git/account/attachment checks; shared-runtime attachment follows the startup gate's fresh session/environment read. Those two native calls use the same JSKIT run/provider owner at their original phases. Global access retains its separate account preflight. |
| [claudeConversationEnvironment.js](../../../packages/vibe64-terminals/src/server/claudeConversationEnvironment.js): `createTerminalAccess`, `configureTerminal` | Service/manager launch rejects active turns/closure, binds the account and stops the retained process before application environment/Git setup. The shared owner prepares native continuation/arguments, then Vibe64 launches its session-owned PTY. |
| `openCodeInteractiveTerminals.js`: `startTerminal`, `terminalSnapshot`, `closeTerminal`, `writeTerminal`; `opencodeServerProcess.js`: `startAttachedTerminal` | Service/manager launch attaches to the selected native history and reuses its live PTY. Close clears the matching reference. Attachment input grants native directory access before inserting bytes; ordinary input does not submit a chat prompt. JSKIT owns native acquisition, session readiness and attach sequencing through the same shared owner; Vibe64 supplies the authorized context, lazy process/session facts and actual PTY facility. |

For every engine, `readTerminal`, `subscribeTerminal`, `writeTerminal`,
`resizeTerminal` and `closeTerminal` use `terminalShared` namespaces and the
existing execution `terminalSessions` owner. Manager retains captured
provider/account/actor access; raw keystrokes avoid session hydration and Main's
write lock. There is one PTY state/I/O/cleanup owner, separate from conversation
Send, while the three interactive entry points remain available.

**Other engine-named modules**

These supporting modules do not own another conversation controller. Account
management is explained in [Connections and health](../accounts/connections-and-health.md);
its user-authorized connection workflow remains separate from ordinary chat.

| Named location and operation | Actual caller and ownership |
| --- | --- |
| `agent/providers/codexSessionAgentProvider.js`, `opencodeSessionAgentProvider.js`, `claudeConversationHost.js` in `vibe64-terminals` | Manager calls their request/result codecs, access/capability/profile projections and named host/terminal operations listed above. The manager, not these codecs, selects ordinary Main/retained commands. Claude's private host constructor composes the existing native owner with application context, storage, account, environment and publication facilities. |
| [codexAttachments.js](../../../packages/vibe64-terminals/src/server/codexAttachments.js): `storeCodexAttachment`, `renewCodexAttachments`, `withUploadedAgentAttachment`; [codexAttachmentExpiry.js](../../../packages/vibe64-terminals/src/server/codexAttachmentExpiry.js): `cleanupCodexAttachments`, `releaseCodexSessionAttachments`; [codexAttachmentFolders.js](../../../packages/vibe64-terminals/src/server/codexAttachmentFolders.js): `withAttachmentDirectoryLock`, `acquireAttachmentSessionLock`; [codexAttachmentPaths.js](../../../packages/vibe64-runtime/src/server/codexAttachmentPaths.js): `codexAttachmentHostRoot`, `prepareCodexAttachmentRoot` | `sessionAttachments`, upload routes, terminal input and session/renewal cleanup use application-owned files, leases, locks, size limits and authorized roots. They do not own model input or native turn delivery. |
| [codexHelperPreparation.js](../../../packages/vibe64-terminals/src/server/codexHelperPreparation.js): `createCodexHelperPreparation` | The application validates the original persisted record against its current project, session and worktree, then supplies lazy account/runtime options and cleanup notices. Restoration and inventory reuse the same provider-host and native run-owner facilities; the original closing fence and observation/resource reads remain deferred until the native owner requests them. This facility creates no ledger, native map or restore/retire loop. |
| [codexHelperThreadLedger.js](../../../packages/vibe64-terminals/src/server/codexHelperThreadLedger.js): `strictExecutionProfile`, `codexAppServerHelperExecutionProfileMatches`, `codexHelperThreadLedgerOwner` | Codex host preparation supplies the existing profile codec/error prefix to JSKIT's actual ledger owner. Record format, atomic storage, locking and Helper lifecycle stay JSKIT-owned. |
| [codexContextRenewalSignals.js](../../../packages/vibe64-terminals/src/server/codexContextRenewalSignals.js): `createCodexContextCompactionRecorder`, `recordCodexContextUsageSignal`, `recordCodexContextRenewalSignal`; [codexTurnOutcomeNotice.js](../../../packages/vibe64-terminals/src/server/codexTurnOutcomeNotice.js): `writeCodexTurnOutcomeNotice` | Native event/result callbacks update current-session usage, deduplicated renewal advice and product notices. The signal owner retains the bounded briefing/current-thread reads and stale-event fence before counting a compaction, the evidence renewal advice reads; it keeps no pending-refresh state, since no prompt carries a refresh. JSKIT decodes native usage/outcomes; these modules own metadata, wording, message IDs and publication. |
| [codexGitCommand.js](../../../packages/vibe64-terminals/src/server/codexGitCommand.js): `createCodexGitCommandService`, `prepareCodexGitCommand` | `service` and `agentCommandEnvironment` use the existing authenticated Git/GitHub command broker, actor/source-root checks and Save policy across engines. Its historical name does not make it an engine protocol owner. |
| [claudeConversationEnvironment.js](../../../packages/vibe64-terminals/src/server/claudeConversationEnvironment.js): `createClaudeConversationEnvironment` | The original managed command/project environment, selected provider configuration and Genesis registry preparation share one private application facility. It creates no native owner or lifecycle state; the same native owner invokes those facts at their original phases. Its private session-environment preparation is also reused by `createTerminalAccess`: native acquisition and confirmed Stop precede application environment/Git effects, native resume/argument preparation and managed PTY launch. Existing terminal methods retain their authorized namespaces. |
| [openCodeConversationEvents.js](../../../packages/vibe64-terminals/src/server/openCodeConversationEvents.js): `createOpenCodeConversationEvents`, `openCodeMessageError` | Application checkpoint, run-record, transcript and realtime effects retain the original awaited order. Native frames, monitoring and error decoding remain JSKIT-owned; this facility supplies Genesis diagnostics, actor attribution, visible notices and cosmetic-summary publication using the existing presentation facility. |
| [openCodeConversationPresentation.js](../../../packages/vibe64-terminals/src/server/openCodeConversationPresentation.js): `createOpenCodeConversationPresentation` | Product progress summaries retain actor-authorized Quick helper selection, durable cleanup receipts, headline formatting and the original publication throttle maps. Summary state still participates in the same native owner inventory; no second process or registry is introduced. |
| [claudeConversationEvents.js](../../../packages/vibe64-terminals/src/server/claudeConversationEvents.js): `createClaudeConversationEvents` | The same synchronous native event sink applies application receipts, run/log/stream publication and checkpoints in their original order. It shares the existing storage, message policy, native snapshot and account-query owners; it creates no queue, native dispatcher or lifecycle state. |
| [codexRuntimeHost.js](../../../packages/vibe64-terminals/src/server/codexRuntimeHost.js): `createCodexRuntimeHost`, `createCodexSessionRuntimeHost` | Codex application preparation reuses its captured environment, normalized provider options and tool-home reference for the original shared-runtime options, provider identity key and saved transport metadata projection. Session facts use the same account/environment facilities and project service for full runtime versus bounded-store reads, late managed-thread identity and saved-runtime presence. Supplied environment still bypasses project preparation; otherwise the original ordered inspection, command environment and account selection remain lazy. These factories create no process, cache, native map or account store. |
| [codexSessionProviderHost.js](../../../packages/vibe64-terminals/src/server/codexSessionProviderHost.js): `createCodexSessionProviderHost` | The application facility supplies the original selected-account and managed-command policy, exact hidden-renewal reader, Genesis thread binding and fresh connection-current checks. It reuses the same runtime/account/environment facilities and lazily references the actual native owner; construction performs no session read or acquisition. Parameter/settings getters and observation-error presentation keep their original phases. JSKIT still owns native provider selection, subscription, resume guards, recovery and retirement. |
| [codexConversationPreparation.js](../../../packages/vibe64-terminals/src/server/codexConversationPreparation.js): `createCodexConversationPreparation` | The application preparation leaf reuses common session-context admission and binding, actual runtime/account/environment facilities, and the existing health writer. It preserves fresh versus supplied snapshots, source-write recovery/readiness gates, health attempts, briefing receipts, and lazy message/control/goal settings. It creates no native owner, state or dispatcher; the original native owners invoke these application phases at their existing positions. |
| [codexScopedConversationPreparation.js](../../../packages/vibe64-terminals/src/server/codexScopedConversationPreparation.js): `createCodexScopedConversationPreparation` | Temporary and Helper preparation reuses the actual Main context, Helper restoration, account, runtime and environment facilities. It retains the original scope/profile guards, actor reference, lazy thread settings, output limit, expired-task response and progress projection over the native owner's existing record. The four deferred preparation entries preserve construction order; JSKIT retains acquisition, thread/turn state, native execution and cleanup. |
| [codexLifecyclePreparation.js](../../../packages/vibe64-terminals/src/server/codexLifecyclePreparation.js): `createCodexLifecyclePreparation` | Application cleanup and recovery preparation preserves the original saved provider selection, public-before-hidden renewal authorization, lazy session/runtime facts and retryable process-proof errors. It uses the same native closing map and restricted-renewal set. Successful native cleanup still awaits PTY close before fresh source and attachment cleanup; native reconciliation, stopping and recovery remain JSKIT-owned. |
| [codexSessionEnvironment.js](../../../packages/vibe64-terminals/src/server/codexSessionEnvironment.js): `createCodexSessionEnvironment` | The application startup facility retains the original fresh-session mutation gate, worktree-closing check, concurrent project/managed-command environment preparation and error projection. It delegates to the existing project environment and shared command owners; it adds no queue or native operation. Attachment-root selection remains a late environment read. Native readiness, terminal launch and health publication call these operations at their original phases. |
| [codexAccountPreparation.js](../../../packages/vibe64-terminals/src/server/codexAccountPreparation.js): `createCodexAccountPreparation` | The original selected-home checks, reconnect-marker/error projection and terminal authentication preflight share the same runtime-host and provider-connection store. Account provisioning keeps its existing saved-selection and required-home policy; preflight delegates to the existing native verifier. The factory reads no account/session, starts no process and adds no native state. Catalogue and authorized project preparation retain their separate phases. |
| [codexRuntimeContext.js](../../../packages/studio-terminal-core/src/server/codexRuntimeContext.js): `codexRuntimeContext`; [claudeRuntime.js](../../../packages/studio-terminal-core/src/server/claudeRuntime.js): `readClaudeCodeAuthStatus` | Accounts and terminal preparation select the application's credential actor, curated environment and managed runtime packs. Claude status uses JSKIT's native reader with the authorized capture runner. |
| [codexAppServerProcess.js](../../../packages/vibe64-runtime/src/server/codexAppServerProcess.js); [minimumCodexVersion.js](../../../packages/vibe64-runtime/src/server/minimumCodexVersion.js) | The managed Codex host invokes the small process entry, which passes its token/environment and curated catalogue to JSKIT `runCodexAppServerProcess`. The session bridge supplies the product's compatibility floor; neither file implements process/protocol coordination. |
| [codexAuthState.js](../../../packages/vibe64-core/src/server/codexAuthState.js): `readCodexAuthStatus`, `readCodexLoginId`, `codexAuthStateSignature`, marker/reconnect writers; [codexAuth.js](../../../packages/vibe64-core/src/shared/codexAuth.js) | Accounts, provider preparation and connection replacement use application connection-generation records and shared reconnect presentation. These are not a native credential parser or login implementation. |
| [curatedCodexProviders.js](../../../packages/vibe64-core/src/shared/curatedCodexProviders.js): `CURATED_CODEX_PROVIDERS`, `curatedCodexProvider`, `curatedCodexModel` | Accounts, routing, settings and capability presentation select product labels, defaults and supported plans. Native provider routes/model capabilities come from JSKIT's `nativeAiProvider` / `nativeAiModel`. |
| [useCodexProviderConnections.js](../../../packages/vibe64-accounts/src/client/composables/useCodexProviderConnections.js); [claude-auth-browser](../../../packages/vibe64-accounts/bin/claude-auth-browser) | Accounts settings use the supplied HTTP resource/command owners. The login browser handoff validates the CLI's authorized URL and writes the private remote-browser handoff; the unmodified CLI owns OAuth exchange and credential storage. |
| [Vibe64CodexSession.vue](../../../src/components/studio/Vibe64CodexSession.vue), [useCodexTerminalSession.js](../../../src/composables/useCodexTerminalSession.js), [useVibe64CodexCommands.js](../../../src/composables/useVibe64CodexCommands.js), [useCodexTerminalLifecycle.js](../../../src/composables/useCodexTerminalLifecycle.js), [useCodexTerminalPresentation.js](../../../src/composables/useCodexTerminalPresentation.js) | `Vibe64SessionRuntimeHost` mounts the actual Codex terminal; its session composable projects the server terminal record and wires the terminal runtime, lifecycle and attachments. Its command shorthand reuses common terminal/attachment commands; the lifecycle composable starts, attaches, reconnects and closes the terminal, and the presentation composable words its start panel. The terminal keeps no activity state of its own: chat admission, inference and completion come from the session's native turn. |
| [codexOutput.js](../../../src/lib/codexOutput.js): `stripTerminalControlSequences`, `terminalLastMeaningfulLine`; [vibe64CodexTerminalAttention.js](../../../src/lib/vibe64CodexTerminalAttention.js): attention/reconnect predicates | Terminal surfaces and session presentation strip terminal control bytes, build bounded summaries and show saved-state attention/reconnect indicators. No native command or chat transport is created. |

`src/assets/codex-device-code-authorize.png` and
`codex-device-code-settings.png` are account-help images.
`vibe64-core/src/server/stateUpgrades/20260923-codex-login-id.js` is the
immutable offline marker upgrade, not a live request/controller path.

[codexProviderConnections.js](../../../packages/vibe64-core/src/server/codexProviderConnections.js)
`createCodexProviderConnectionStore` owns account admission, serialized key
replacement, invalidate-before-write and private persisted connection paths.
Its `change` calls JSKIT's `codexProviderFileConfiguration` and
`verifyCodexProviderKey` through `/server/codex-configuration`, and
`verifyClaudeProviderKey` through `/server/claude-process`. Those existing owners
hold native TOML and Responses/Messages request/result formats. Vibe64 retains
the selected-then-optional check order, private writes and connection generation;
these account-setup operations do not create a conversation runner.

- `codexAppServerRuntimeOptionsForSession()` keeps the Codex process identity
  workspace-wide while carrying each session's directory and environment into
  its thread requests.
- `codexAppServerCommandBaseEnv()` and
  `normalizeCodexAppServerTerminalEnv()` pass the curated host and session
  environment explicitly while withholding the desktop message-bus variables
  that would let a descendant move itself out of the managed Codex execution
  scope. The command runner does not merge the host process environment again,
  and the managed startup shell repeats the exclusion at the final process
  boundary.
- `runCodexAuthPreflight()` recreates the private volatile runtime directory
  before using it, so a shared Codex service can start normally after a host
  reboot has cleared that directory.
- JSKIT's Codex runtime owners (`codexProviderOwner.js` and
  `codexRuntimeLifecycle.js` in assistant-core) serialize provider attachment,
  replacement, and final-runtime shutdown so concurrent session closes make
  one authoritative last-owner decision.
- `stopOwnedCodexAppServerExecution()` stops the exact managed Codex execution
  scope and can prove that scope empty after its ordinary resource-history
  record expires, without treating an unrelated process as the provider.
- `prepareSharedProcess()` (`openCodeHostPreparation.js`) supplies authorized
  inputs to JSKIT's shared runtime. Established session targets and pending starts both retain that
  process; directory-scoped clients and `Vibe64SessionEnvironment` preserve
  each session's working and command boundary. The shared process receives
  only Vibe64's bundled Genesis executable path; the environment plugin adds
  each session's command paths and private control identity when that session
  executes a tool.
- `safeOpenCodeEnvironment()` retains project configuration and plugins while
  disabling OpenCode's unrelated default plugins and loading Vibe64's
  session-environment plugin for command routing. It raises OpenCode's response
  and compaction ceiling only alongside that host plugin.
- `readOpenCodeCatalog()` delegates to JSKIT's existing native process owner to
  start a bounded temporary OpenCode service and read its complete provider and
  agent APIs while the resident session service stays
  asleep. Its non-secret Zen `public` identity makes paid-model metadata visible
  without loading an owner's saved key. The client allowlists safe provider and
  model capability fields before they can enter the catalogue cache. That
  metadata is reconciled with the ids read by JSKIT from Zen's bounded,
  credential-free public model endpoint before presentation or verification; a
  newly advertised id absent from the pinned metadata receives only a minimal
  safe fallback. The temporary service must be proven stopped before the result
  is returned.
- `openCodeConfiguredAssistantCapabilities()` projects saved connection labels,
  access descriptions, preferred-provider status, and verified default models
  without consulting the live OpenCode catalogue. Configured-only capability
  reads, such as the Custom picker's and renewal's orchestrator overview, use
  that projection; session creation checks a chosen model against the live
  catalogue instead, as Custom's Apply does.
- `verifyConnection()` checks the exact current provider and model before
  `verifyOpenCodeApiKey()` delegates one finite, tool-free request to JSKIT's
  native process owner in an isolated credential home. Its synchronous host
  preparation returns the existing managed command with the original resource
  profile; native arguments, result classification and cleanup stay shared.
  It omits provider URL overrides so OpenCode owns native
  routing, bounds time, output, and captured bytes, sanitizes failures, and
  removes the temporary credential root on every outcome.
- `Vibe64SessionEnvironment` presents ordinary shell commands rather than
  Vibe64's transport wrapper in the model-facing instructions and history. At
  execution it recognizes only canonical invocations of the session's exact
  trusted wrapper, removes any repeated copies, and applies that wrapper once;
  persisted provider history remains unchanged. It also clamps the raised
  response allowance to the selected model's advertised output limit and
  restores the 32K fallback when no valid limit is advertised.
- OpenCode's turn monitor detects a successful provider result with no text,
  queues one tool-free request for the missing final response, and records an
  explicit failure if that bounded recovery also returns no text.
- OpenCode's session environment plugin gives a shell its session's
  environment by the conversation OpenCode names (`shell.env`'s `sessionID`, a
  helper's through its registered parent), and only when the shell's directory
  belongs to that same registered session; a shell started in another
  session's directory gets neither session's environment. Without a
  `sessionID` it keeps the lookup by directory, and a directory outside every
  registered workdir gets nothing (security pass, 24 Dec 2026).
- `prepareAgentSessionCommand()` publishes the authenticated session command
  broker. OpenCode's session environment plugin routes commands through that
  boundary before execution, and Codex's `PreToolUse` hook routes Bash commands
  through the same broker. The broker environment applies the same desktop
  message-bus exclusion so a session-owned descendant remains inside its
  managed execution scope.
- `Vibe64SessionRuntimeHost` selects exactly one interactive terminal from the
  session's immutable engine id and has no cross-engine fallback.
- `codexTerminalAccess` prepares the original Codex managed PTY request through
  its supplied command runner, preserving lazy argument and cleanup callbacks,
  environment/credential policy, Git shims and terminal limits. It also reads the
  existing PTY inventory for session and global presentation, preserving namespace/workdir filtering, latest
  live-terminal selection and bounded status fields without owning another
  terminal registry. `sessionAttachments` also owns the original upload-lease
  renewal facade: empty requests finish before storage reads; nonempty requests
  retain the fresh session source and environment lookup. `codexStartupHealth`
  owns the finished-task admission predicate, and `codexTurnOutcomeNotice` owns
  the existing response-delivery and provider-failure wording. Known provider
  failures retain their notice, including usage-limit detail, even when JSKIT
  recovers saved assistant output from that turn; output preservation does not
  replace the terminal outcome. `terminalShared` supplies project-scoped namespaces;
  execution's `terminalSessions` owns PTY admission, I/O, subscribers and cleanup.
  `codexInteractiveTerminals` owns the original session/global launch and access
  workflow around these facilities. It joins the same native run owner before
  session preparation, attaches after the original account/environment/Git phases,
  and preserves namespace admission before terminal-input actor recording. It
  creates no native owner or terminal registry.
- Native interactive launch retains each engine's existing access and identity
  rules. Codex ensures its native thread before managed PTY launch and selects
  its shared app-server through JSKIT; its global terminal keeps separate
  project/account preparation. OpenCode attaches to the selected native history,
  reuses its retained live PTY and clears that reference after close. Claude
  rejects launch during an active turn or session closure, binds the account and
  stops its retained process before preparing native history/resume and launching
  the PTY. JSKIT owns each engine's native arguments and continuation mechanics;
  Vibe64 owns authorized context, Git environment and managed PTY presentation.
  These terminal-specific paths remain separate from conversation dispatch.
- Terminal input keeps its existing fast path: raw keystrokes do not hydrate the
  conversation or acquire Main's operation lock. OpenCode file attachment
  handoff retains its bounded write admission and native directory grant before
  text insertion. Read, resize, subscription and close use the existing PTY owner.
- `Vibe64SessionRuntime.renderPrompt()` owns Genesis prompt composition. It
  gives Genesis the Env that session's commands receive
  (`resolveSessionPromptEnvironment()`, from the project's
  `sessionPromptEnvironment()`: the session's managed resources, Stack defaults
  and Env, never the editor's own environment), so the prompt's resource inputs
  are those commands' inputs, with `pendingResources`, the managed resources
  the host has not created yet (`normalizeResourceEnvironment()` skips them while
  the provider reports nothing prepared), which Genesis reports as created at
  the session's first command instead of missing; a runtime that cannot tell
  gives none, and Genesis reports the inputs unknown.
  Codex and OpenCode call it for the opening request and an explicitly marked
  Deslop request; later ordinary messages are sent without rebuilding the full
  Genesis prompt, and Codex steering continues through its existing direct
  steer path.
- `vibe64HostContextRegistry()` and `vibe64HostContextEnvironment()` bind native
  conversations to the existing Genesis executable bridge. `vibe64Driver()`
  owns the single provider-neutral managed-session contribution.
- `createCodexMainMessagePreparation()` sends an ordinary message's authored
  text as its prompt and renders the Genesis prompt only for the opening
  request or a Genesis task, so no Vibe64 turn context is attached.
- `writeMirroredCodexAppServerTerminalMessage()` copies the latest prior UI
  user's existing actor metadata onto a native-terminal user item in History;
  it does not alter provider input.
- JSKIT's Codex message commands recognize only the provider's exact
  missing-thread response (`codexAppServerThreadIsMissing()`) for an inactive
  conversation; `dispatchCodexAppServerMessage()` then starts the message as a
  new turn through `ensureCodexAppServerThread()` with Vibe64's thread
  preparation, so replacement, durable-history recovery and the identity update
  complete before the pending message starts the new ordinary turn.
- `startAttachedTerminal()` attaches OpenCode's native TUI to the session's
  existing upstream history in a session-owned PTY. The OpenCode interactive
  terminal facility owns its bounded snapshot, stream, input, resize and close;
  ordinary input transport does not repeat assistant-selection authorization.
- `helperOperationForRequest()` keeps assistant PTYs on the project command
  policy instead of the home-only account-login policy, and maps both the
  resident OpenCode service and its credential-free catalogue service to the
  constrained OpenCode provider-workspace policy.
- `resolveAllowedCwd()` admits only the exact Codex or OpenCode provider
  workspace beneath either the catalogue workspace runtime or the target OS
  user's per-user runtime, covering catalogue services and standalone local use
  without granting general access outside managed project roots.
- `runManagedExecutionPayload()` holds a managed service's controller lease and
  terminates the detached service process group if that lease closes: SIGTERM,
  then SIGKILL after five seconds. It reports the stop only once no member of
  that group runs. A member that has exited counts as ended though its parent,
  or init for an orphan, has yet to reap it: a group still there 100 ms on has
  its leader's /proc entry read, and once the leader has exited, every member's,
  then 200, 400, 800 ms after each read. It gives up five seconds
  after SIGKILL and leaves any remainder to the unit's own stop. Its
  receipt then records `controllerLeaseClosed`, and inspection reports it, so
  a stop made because the controller went away is not read as the service failing.
- `vite.config.mjs` minifies the whole build, xterm included: Vite 8's oxc
  minifier keeps xterm 6.0.0's mode-request closure intact, where esbuild's
  re-minification broke it (xtermjs/xterm.js#5800).
  `tests/server/xtermMinification.unit.test.js` minifies xterm with Vite and
  checks its mode-request replies.

Inline integration requests also expose Connect. The conversation client reads
the saved project configuration, invokes the existing app-owned setup command
with the exact request and configuration hash, and offers the returned consent
link plus Check connection and Cancel. Cancel names the current attempt and
then reads status so an older grant remains visible. Per-user accounts direct
the operator to the application's account flow. Server-confirmed completion
uses the existing continuation action. When the card becomes visible after navigation or reload, it requests app
status once for each pending request, sequentially. This restores the current
consent link without creating another attempt or persisting it in browser
storage. Archived/hidden cards do not initiate recovery. Check connection uses
status too; only Connect may start a new attempt. The connector catalog that
tells a configuration-only integration apart (about 2.5 MB of script with its AI
model list) loads when such an action first needs it, not with every session page.

If continuation delivery is unconfirmed, the card retains the completed
connection, reports the continuation error and reloads the durable request.
A configuration read returning after session navigation cannot start Connect
for the session the user left. Focused conversation-client fixtures cover both
boundaries without running provider calls or browsers.

A controlled expanded-browser journey verifies inline Connect, consent recovery
after reload, cancellation, reconnect and one accepted continuation against the
built UI. Provider consent itself is simulated; this is editor interaction
evidence, not live OAuth or native assistant admission proof.

The Genesis session prompt describes the same Configure/Connect/Skip contract:
the final block must name a saved slot, cannot carry secrets or consent URLs,
and does not itself authorize connection. The assistant waits for the separate
server-confirmed setup continuation before treating the account as connected.

Integration continuation enters the ordinary session agent-write boundary before
reading the setup request or consulting a provider. A focused real-store fixture
checks archived and renewal-quiesced sessions: both reject admission and retain
the pending continuation unchanged. No separate integration lifecycle bypass
is available for an old session.


The shared goal control can create a Codex goal with an objective and optional
positive token budget. Vibe64 validates the displayed thread and any completed
goal being replaced, prepares the ordinary main thread if necessary, and
attaches its observer before activation. Creation uses the same agent-write
coordination as Resume. An observation-stopped conversation requires explicit
Resume/Send before a new goal; goal creation does not bypass that stop barrier.
The shared model chooser, file queue, sent-file list, preview and question inputs
provide presentation. Vibe64 retains native model/account policy, authorized
attachment URLs and accepted-file retention, question submission ownership,
favourite files, project access and operation admission.


Legacy Codex conversations may retain separate provider homes and native thread
ids. Routing refuses those unsupported homes before changing their saved storage
location and offers Renew; it never adopts them by rewriting their home to OpenAI.
New routed conversations pin one home and resume the same native thread
across qualified provider choices, as described above. Explicit assistant changes
prepare that home through the routing owner before publishing the selection.
Initialization distinguishes the previous engine's identity from a Codex identity;
an existing OpenCode or Claude conversation cannot skip Codex preparation. Application changeover
continues to use transcript selection snapshots and per-application receipts.
Changing the selection alone sends nothing and is rejected while a turn is active.

Curated provider homes project only their fixed endpoint, key and model
metadata. Main chat, ephemeral tasks and isolated background helpers use that
selected connection. The selection's connection, not its model ID, chooses the
home: both Z.AI connections offer `glm-5.3`, and a helper thread whose
parameters name no provider starts on its routing provider. Helper copies only this server-owned projection into
its existing temporary private home, checks canonical identity before and after
requests, and never activates OpenAI authentication. Its existing no-tool,
no-project-access contract and verified process cleanup still apply.

Initial history loading completes before a restored unsent request is appended.
This gives the transcript its complete initial tail for bottom positioning.
Manual refreshes retain rendered history and do not reset the reader's position.
Main's supplied conversation also retains the original canonical session
completion watcher from `useVibe64ConversationLog`: a missed native
completion notification requests the same binding's reload. The watcher starts
at the session's first detailed record, at mount or after it: a turn completed
by then is already in the binding's subscribed state, so it reloads only when
that state still shows the turn working; each later completed turn reloads. The existing
product event listener records the session/revision/turn key so its later
matching session watcher does not request a duplicate reload; the common
subscription still owns read coalescing, live output, saved
history and error recovery. Neither path creates another transcript cache
or sends model work.
The server's filtered runtime environment explicitly carries the daemon's
`JSKIT_REALTIME_DEBUG` setting into the shared assistant subscription owner.
An absent value remains absent so runtime configuration can supply its default;
an explicit disabled value remains disabled. The flag enables existing private
subscription diagnostics, not a new retry or conversation lifecycle.
Delivery failures and retry controls appear on the unsent bubble once; the lower
notice remains for follow-up recovery and unresolved cancellation cleanup.


### Codex interruption cause presentation

The existing native interruption owner records the exact thread/turn cause before
a known user Stop or genuine managed-control reconfiguration request. Native
completion and snapshot recovery consume that same cause; a queued completion
therefore cannot mislabel an admitted Stop as a provider failure. Unknown native
interruption stays neutral. Explicit service restart, completed-but-missing final
response delivery and confirmed native failure retain their existing distinct
outcomes. The application notice keeps its stable per-thread/turn identity, saved
changes and original continuation instructions. This is new-event presentation,
not a historical notice repair or a persisted-format change.

## Failed automatic handoff recovery

An errored review, planning or implementation handoff with no helper and no
attempted message permits a new chat request. The routing owner replaces only
that unsent handoff after checking there is no active native turn or live routing
task. It retains normal authority and admission for the new request. Unknown
receipts, helper cleanup and active preparation continue to block replacement.
The composer uses the same shared eligibility predicate; output speech is not
an admission condition. Router's existing request-routing workload allows 8,192
output characters, accommodating its bounded review schema including JSON
escaping. The original lifecycle tests now use the actual shared schema validator.

## One truth about whether the AI is busy

The owner's rule (22 Dec 2026): whether the AI is busy is its engine's (a turn
running, read live from the agent's session state), never a request's stored
state; and what was asked and where Vibe64 left it is stored, moving only on an
explicit act. [assistantRequestState.js](../../../packages/vibe64-runtime/src/shared/assistantRequestState.js)
holds both in one table, `REQUEST_MOVES`: each row names who acts (the person,
the AI, Vibe64 acting on one of theirs), the state it leaves (`working`, which
means open, or `complete`) and when; `moveRequest` is the only writer of a
request's `status`. Nothing moves because a turn ended: the engine may start the
same turn again (Claude Code reading a background task's notice), a planned
restart may cut it, a person's message may reach it. What the person sees is
computed when it is read (`requestView`): working while the engine runs or
Vibe64 sends or acts on a reported step (`requestInFlight`), asked when the AI's
numbered question ended it, reported, ended, or, for a request whose turn
reports where it got (`requestReports`: a plan's turn, at any level) and
ended without saying so, unreported: "The AI stopped without saying where it
got" with one Continue, which nothing presses by itself. A question is open only
while nothing the AI wrote follows it (`latestAssistantQuestionsAwaitingUserReply`
in conversationQuestions.js, which the composer, Colleague and the person's acts
read too): at a later end of the turn its engine started again, latest words that
no longer ask, or its report there, move the request on (`pastQuestion`), its
plan no longer waiting for the answer. After a restart a request whose turn the restart cut goes on once
(`resume`); one whose turn had ended moves nothing. A message is an act that makes a
request of its own: beside an ended request's turn, its engine woken again by
a background task's notice (`orphanTurn` in assistantRoutingAdmission.js), it
never joins that turn as steering of the ended request. It stops the background tasks that turn left running (the
engine keeps a turn open while any runs: live on 23 Dec 2026, a Monitor the turn had armed again held the new
request's own turn open after its reply), interrupts the turn, waits for it to end (refused, unsent, if
it outlasts ten seconds) and goes as the chat's new request, at the chat's mode,
answered in a turn of its own (22 Dec 2026, a project: the person's messages
joined such a turn, its plan writes were judged on the ended request's Junior
role while the chat said Senior, and its replies were refused). Vibe64's own
notes and generated work steer it as before. `assistantRequestState.unit.test.js`
walks every row through the real routing and fails when routing code writes a
state outside the table.

The bar above the message box ([assistantNextStep.js](../../../packages/vibe64-terminals/src/shared/assistantNextStep.js))
is the same truth: while the engine runs a turn it is a pure function of the
plan (its record, step and queue), and nothing the request says changes it (its
error, an unconfirmed delivery, a question the AI may say more after); a wait
that holds while the AI works (`WAITS_WHILE_WORKING`: Vibe64's refusals, the
final check's outcome, the AI's wait for something outside the chat, its
reports of no progress) keeps its why in the working line, and a question or an
interrupted turn gives way to the plan's working line. No line it shows is
derived from a turn ending: a wait with no why of its own reads "your next
message carries it on". `assistantNextStep.unit.test.js` holds the bar to the
plan across every request while the engine runs.

The acts only the person does ([personActs.js](../../../packages/vibe64-terminals/src/server/personActs.js),
`PERSON_ACTS`, the owner, 22 Dec 2026): Save (unless the person's own
Automatically save is on), publish to Staging, publish the packages, deploy to
Production. Accepting a deep run's part as it is was one until 24 Dec 2026;
a pass's file the person wants out is now left out at their word, with no
question, and settled only by their own Leave out in Passes, a person's act
with no question either (Pass ledgers above). No assistant tool does any of them. The AI asks with the act's numbered question, word for word (the Main
chat's instructions list them: `PERSON_ACTS_INSTRUCTION` in the Genesis prompt
context), and the person's own typed yes does it before the message goes on:
the Main chat's send (sessionMessages.js `sendMainChatMessage`) passes the
person's own action context only for their own request (`personTyped`: channel
`api`, never Colleague's in-app tools or MCP door), and the terminals' send
(`answeringPersonActs`) runs each act as that person, Save through Save's own
actions and the others through the action each names, then tells the AI
what each did with the message. A yes is an answer that starts with yes. Each
act is read from the AI's open question only (`questionAsked`): a question the
AI's later words followed is no longer asked, so a yes to it does nothing (23
Dec 2026: `[1] Yes\n[2] Yes` to an old question set, looked back for past the
AI's later words, deployed to Production as the person). Each act runs once, from the first question
that asks it, however many of the question set's questions ask it.
`personActs.unit.test.js`.

Each act's action is a `PERSON_ACT` ([actionContext.js](../../../packages/vibe64-core/src/server/actionContext.js)):
the action policy runs it only for the person's own request (`personTyped`),
whatever access another caller acts with, and none is an assistant tool
(`personActTools.unit.test.js` reads every catalogue's tools). Publishing the
packages is the Packages page's own
([publishingActions.js](../../../packages/vibe64-publishing/src/server/publishingActions.js)
`vibe64.publishing.publish.answered`, which a host's publishing registers in
its place): the yes confirms the current plan of every target as the person,
with Publish's checks, and leaves to the page a release preflight stops, one
that needs the person's acknowledgement, and one whose question doesn't name
each package with only its own plan version, a version named for no package
included ([answeredRelease.js](../../../packages/vibe64-packaging/src/server/release/answeredRelease.js)).
No assistant asks for a publish confirmation any more: the AI's question is
the request.

## Refused automatic steps

A follow-up's delivery refuses a step decided before something else reached the chat: a turn still running
(`vibe64_assistant_routing_turn_active`), a pending question or approval (`_question_pending`), or a conversation or
plan changed since the step was prepared (`_continuation_changed`, which compares the five latest visible messages
the follow-up recorded). That protection stays: a step is never delivered over something newer. Every automatic
caller (the turn end's next step, the plan's Review and Deslop, a queued plan's first turn) hands its
refusal to `settleRefusedStep` in
[assistantRoutingOutcomes.js](../../../packages/vibe64-terminals/src/server/assistantRoutingOutcomes.js): the
request ends (`complete`) with the refusal as its error, its delivery `uncertain` when the step's
message may have left (`attemptedMessageId`, so nothing is sent twice), else `pending`. Nothing decides it again
later: no step is owed to a planned restart (the notice holds no step back), none waits for an AI account to be set,
and no message from another session passes it. The owner's words (7 Dec 2026): "A failure ... should stop things,
with the correct message, and then the retry is up to the user."

A next step the server's recovery decides for a turn an earlier server sent and never saw end (a restart cut off its
scheduling) is delivered like any other: the restart kept the state, and the step was the turn's own. A refused step is
never sent later: the person's next message is a new request that replaces it like any unsent handoff (a plan's, while
the plan is on, its next turn from the plan as it now is; a plan's refused step leaves it waiting for the person), and Check delivery of an uncertain step only asks the AI
for the receipt (`continueRequest`). The person's Continue of a plan's step that
its delivery refuses leaves the plan as a refused next step does (`refusedStep`,
review of item 17, 24 Dec 2026): waiting for the person, the refusal's reason in
its wait ("The plan's next turn couldn't start: <reason>"), and the Continue
itself still refused with that reason.

The turn end itself is never lost to a busy lock: in Main chat, `exclusiveAtTurnEnd` queues again for the session's
lock after the usual wait, until it runs or routing closes, as `exclusiveAfterWrites` already did behind a Save or
Update, so no page has to reconcile the session for the request's next step to start.
Focused evidence: `assistantNextStep.unit.test.js`, `assistantRoutingTurnResume.unit.test.js`.

## Learning uses the same native Main owners

The mounted Learning Main uses the original `agent-session.prepare` terminal
action and `ensureAgentSession` service through the same HTTP route builder.

## Assistant preparation answers within two seconds

The page's `POST /sessions/:sessionId/agent-session` (`agent-session.prepare`)
runs `prepareAgentSession` (`heldAgentSessionPreparation.js`): `ensureAgentSession` as
held work (`createHeldWork`, component `vibe64.agent_session_prepare`, keyed by
project, session and user). It answers with the preparation's result within two
seconds, and otherwise `{ ok: true, preparing: true, sessionId, waitingFor }`,
since a cold assistant (setup holding the session's write lock, its provider
starting or resuming) can outlast the hosted edge's minute. A repeat joins the
running preparation. A preparation that ended after its preparing answer is
handed to the next repeat of the same project, session and user, once, within a
minute (`createHeldWork`'s opt-in `handOverMs`): that repeat answers with its
result, or its error, without preparing again, and the page connects. On 25 Dec
2026 preparations of assistants already prepared took 2 to 3 seconds under
load: each answered preparing, ended a moment later, and each repeat, a few
seconds after, started a new one, also answered preparing (50 in 45 minutes),
while the page showed "Loading assistant…". A repeat after the handed-over one
prepares again, which a prepared assistant answers at once. The page's
preparation never waits behind the session's assistant lock: settling what an
earlier server left in the routing (`reconcile`) reads the routing request
without the lock and takes none when nothing is left to settle (no request, or
an ended one with no helper, no delivery in flight and no plan check left
Checking), and otherwise waits at most half a second for it and skips a lock a
Save, a history retirement or a conversation replacement holds
(`skipWhenBusy`); a later reconcile settles what is left, and turn recovery's
own reconcile still waits for the lock. `useVibe64MountedSessionData` sends it through
`followHeldRequest`, repeating while it is held and after an answer that never
came back (status 0, or a 5xx without a code); a cancelled check stops at once,
during a wait too, and sends no repeat. A held answer is repeated at once four
times (a cold start usually ends within those eight seconds), then after waits
that double from one to eight seconds (`HELD_PREPARATION_DELAYS_MS`, through
`followHeldRequest`'s `heldDelay`): ten requests in a 45-second check, where
repeating at once sent twenty-three. A check that times out while the server
still said preparing reads unknown with "The assistant is still starting.",
and the pace carries over to the automatic checks that follow (about five
requests each). After ten automatic checks (about eleven minutes) the page
stops checking by itself and the notice adds "Choose Retry connection to check
again."; Retry connection, a reconnect, an account or selection change, or the
tab shown again checks again, and a verified assistant or a new connection
starts the pace and the count again. A preparation that never ends so costs a
page about sixty requests in all, where it cost about 1,100 an hour for as long
as the tab stayed visible. Turn recovery
still calls `ensureAgentSession` directly and waits for it.
Focused evidence: `heldAgentSessionPreparation.unit.test.js` (a 2.5-second
preparation under the real two-second hold reaches the next repeat),
`agentSessionPreparationLock.unit.test.js` (the page answers within a second
while a Save holds the lock).
Its explicit Learning write grant rechecks the saved learner/attempt/session
before preparation; the Learning transport exposes this one readiness operation
without exposing manual/global terminals, attachments or temporary conversations.
Only practice scopes exist (`noExercise: false`, with the practice source): the
source-less no-exercise scope is retired and the Runtime refuses it
(`vibe64_learning_scope_invalid`). Preparation sends no teaching turn.


An authenticated host may construct the original Runtime/Store with an exact
Training-authorized practice learning scope and fresh instruction owner. The
native context reader calls `getNativeExecutionRoot` for that exact durable active
session; it never accepts a caller purpose flag, metadata cwd or source-path
alias. The original Codex/Claude/OpenCode account access, conversation identity,
message admission, ownership conflict, canonical completion and shared-process
owners remain in charge. Ordinary workspace branches keep their existing source,
Git actor, Genesis and managed-command rules.

A learning session's turns carry no teaching instructions of their own: Learning
v2 retired the Main lesson teacher and its instructions in the runtime and the
Codex, Claude and OpenCode adapters (20 Oct 2026), and `renderPrompt` preserves
the actual user request. Learning is durable Main context, never an ephemeral or
Helper scope.
A practice session's commands get the workspace's managed Git, Env, database
and Preview wrappers as any session's do: `claudeConversationEnvironment.js`
leaves them out only for the retired source-less scope (`noExercise === true`),
which no session reaches.

The bounded Codex native descriptor reads original metadata/status/run files
without transcript hydration. Its cwd is the practice's source root, which
`getNativeExecutionRoot` (`runtime.js`) validates for the exact active learning
session, as `requireSessionSourceRoot` does for any session. JSKIT's existing
output-context callback is awaited before provider reuse so a trusted host can
perform that validation; ordinary synchronous callbacks remain valid. Git
checkpointing is the ordinary one: `learningSessionExecutionRoot`
(`mainConversationContext.js`) answers a root only for the retired source-less
scope, so `sessionTurnCheckpoint.js`'s `learning_session_no_git_checkpoint`
branch, like that reader's other source-less branches (`agentCommandEnvironment.js`,
`claudeConversationEnvironment.js`, `codexConversationPreparation.js`,
`codexLifecyclePreparation.js`, `codexRuntimeHost.js`,
`codexSessionEnvironment.js`, `codexSessionProviderHost.js`,
`mainConversationMessages.js` and `openCodeHostPreparation.js`), is unreachable.

The original interruption caller marks only `interruptTurn` as a closing control
before opening Main. Cleanup, observation recovery and admitted turn completion
may validate the same active practice source root with the explicit server-only
`allowClosing: true` exception of `getNativeExecutionRoot`; fresh admission,
readiness, prompt rendering and teaching instructions continue to refuse
closing sessions. This exception keeps all exact durable actor/attempt/pin,
status and directory checks. The original serial terminal closure still
interrupts before releasing its native owner. Codex cleanup unsubscribes by its
captured cwd/thread identity, leaving shared-account participants attached.
Historical storage controls use the same bounded saved identity without
admitting work, resuming a thread or recreating a directory.

These native prerequisites do not establish the Main Learning launcher, lesson
authorization, practical assessment, installed package adoption or a successful
native/browser/device teaching trial. The host must supply the real pinned brief;
a practice's source operations are the ordinary session's.


## Learning shell and separate remembered selection

The app shell's yellow L plate only opens the Learning environment overlay. The
stored-selection owner keeps only the Working project key and `session` URL
preference; there is no Learning learner and attempt key or `learningSession`
preference.

The existing Core action contributor has a closed server-construction
`admissionScope`: its default `all` retains the catalogue global authority path.
`learning-only` contributes only to non-project Training definitions or actions
with declared learning access and an explicit attempt selector. Ordinary Working
and Colleague operations return an empty contribution before resolving a user,
retaining their original local/null-user policy and saved identity keys. Matched
operations use the same fresh actor, reserved-context, exact attempt, project
exclusion and learner-binding checks. This prerequisite does not derive an OS
actor, install a local host contributor, expose routes or prove native teaching;
the actual host must admit its real local authority without replacing transport
gates. Unsupported construction scopes fail before registration.


## Learning Main client transport prerequisite

`useVibe64ConversationRuntime`, the Mounted and AssistantAccess readers and the session request config select only
project-scoped Working sessions; no client builds a learner/attempt binding,
draft key or `/api/learning/...` path. Session realtime matchers still refuse
events that carry a `learningAttemptId`; the server no longer emits them.

Opted learning Codex bindings retain the shared native application
tool schema hash in their original identity transaction. Early readiness can
receive the same supplied schemas that JSKIT injects for Send; Public does not
build another catalogue or native dispatcher. Fresh reads validate the original
native thread and workdir, and replacement retires the optional hash with that
binding after the original completeness check. Unconfigured threads retain their
original settings. A differing retained manifest fails before resume without
rewriting the saved binding or replacing history. Exact teacher admission,
catalogue composition and installed native acceptance remain separate prerequisites.

Terminals also owns the original retained conversation Helper execution block
moved from Colleague. Its parent supplies a private root and durable receipt
adapter; the same account routing, tool-free profile, native event IDs and
cleanup proof are preserved. Colleague immediately consumes it with its original
summary receipt and Stop controller. Main teaching must still supply its actual
admitted parent receipt and cancellation/close coordination before using it.

## Keyed Learning chat retention

The session panel mounts only the project's Working hosts, with no purpose
filter, keyed Learning records or separate Working/Learning load errors.

The original Codex callback context owner also restores a captured Learning
scope (a practice scope, the only kind left, with its practice source). Its
existing notification queue can then invoke the original Main checkpoint
against that attempt's Runtime and actor after Send returns. Working roots and
unscoped callbacks retain their original behavior; a practice keeps the original
Git checkpoint path. This
necessary new-host adaptation supplies no teaching manifest or completion
promotion, and its source-graph callback proof is not installed native acceptance.

Canonical Learning Send retains the actual resolved actor/session/attempt and
original request projection in private `browserAuthority` options through the
original Sessions service. The Main facade and action reuse one request-context
projection in `mainConversationAuthority.js`. It carries no cached contributor
grant; later effects must call the internal WRITE gate and then recheck their
actual admitted native turn and cancellation. Input JSON cannot supply authority,
and request data never becomes native input or persisted metadata. Working Send
keeps its original two-argument call. This provenance prerequisite does not
register the teacher manifest or complete Main teaching acceptance.


Paired helper read returns both text and progressText within one aggregate Unicode
page budget, and later pages fence both captured revisions. Implementers and reviewers
must actually finish the existing paged helper reads before work/review; an optional
link is not a read. The original private socket still derives role from the admitted
request. Server enforcement proves the returned pair/pages, role and revision fences,
not the model's semantic inspection of stdout or code correctness. The initial Router
retains its bounded classification outline; it is not a full paired read. Follow-up
review obtains the actual full pair through the same paged plan helper and reports
both revisions with its outcome. Current actor, Stop and native receipt checks
remain authoritative. A successful review turn alone never completes the artifact.

Review completion compares the retained plan scope using the same checklist
recognition as Junior edits: real checkbox marks (`[ ]`, `[~]`, `[x]`) and completion status may change,
while wording, technical instructions and fenced examples remain exact. Current
Plan and Progress revisions, explicit Senior completion and the final reply are
still required before the existing automatic archive transition.

#### Retained Main teaching cleanup after application session close

`packages/vibe64-terminals/src/server/serviceSessionTerminals.js` uses its same private
`closeAgentSession` at the two original manager-close callers: assistant
changeover and per-session terminal close (including archive/renewal/Project
cleanup). It first awaits original native closure and keeps native failures.
Only then does the exact supplied Learning runtime, or the original runtime
resolved from current trusted Learning context, retire its original Teaching
connections and drain the retained Helper. Working without a supplied runtime
gains no additional read. Cleanup refusal remains retryable through its durable
Helper receipt; a stopped native manager binding is not claimed retained.
Raw shared-handle disposal, internal replacement and shutdown bypasses remain
separate lifecycle acceptance obligations, not proved by the idle changeover
companion. JSKIT receives no Training dependency or second cleanup registry.


### OpenCode private renewal helper cleanup

The accepted-delivery error continuation remains application-owned: an invalid
structured seed acknowledgement is not converted into success. The original
renewal controller retains its delivery-error record and closes the exact hidden
successor before continuing its existing archive flow. OpenCode disposal carries
the existing validated renewal cleanup context through to progress-summary cleanup.
That owner validates both the supplied and current private session snapshot against
the exact renewal/predecessor relation, reads its retained helper from the existing
private session view, and reuses the original helper deletion and agent-run event
writer within the store's established same-session private mutation lease. Failed
helper deletion retains its record and files. Normal cleanup retains normal store
read/write guards; arbitrary callers cannot read or mutate hidden successors.
This repairs an inherited original cleanup boundary exposed by the composed
renewal case; it is not a new native lifecycle or acknowledgement policy.


### Explicit renewal acknowledgement request

The original shared application seed prompt required a structured acknowledgement
without describing its shape. Codex and Claude additionally supplied the native
output schema, while OpenCode's original bounded prompt did not. The existing
`sessionRenewalSeedPrompt` now includes the exact existing acknowledgement JSON
schema, frozen approved hash and canonical source commit, with a JSON-only/no
Markdown instruction after the handover. Native schema controls remain unchanged;
the strict parser and receipt-before-release sequence still own confirmation.
Already admitted seeds retain their original response/history and use the existing
same-operation reconciliation and delivery-error continuation. This repairs an
inherited ambiguous request; it neither fabricates old ACKs nor resends them.

Claude's Main adapter exposes a completion-only settled-turn projection backed
by its existing exact native-final owner. It reads current saved selection and
thread identity, then requires that same context/thread/turn's completed final;
it never falls back to saved history or the inactive retained snapshot. Active
tools keep the unchanged `readRetainedTurn(..., current: true)` admission guard.
The original before-state checkpoint can therefore join a separate canonical
final carrier while the retained entry still has its pre-checkpoint active state.
No process, account, request lifecycle or native completion ordering is changed.

OpenCode Main acquisition captures the original Project CONTROL context and
supplies its existing re-entry facility to the shared native tool bridge. Later
HTTP tool callbacks therefore survive the finite Send callback without extending
its borrowed practice write grant. Main actions still resolve the saved actor,
lesson pin and exact initial session afresh and re-admit each effect through the
original Learning owner; expired access and revoked accounts remain refusals.

OpenCode’s per-message monitor captures the original Project CONTROL context
before its preparation and observer creation. The shared owner re-enters that
context for the complete retained monitor lifetime, including progress timers,
reasoning publication and the terminal checkpoint. Send and reconciliation use
the same factory; shared process startup and finite WRITE admission stay outside
this boundary. Fresh Main action admission and exact native-final delivery guards
remain unchanged.

Main’s existing settled event invalidates only its current viewer’s existing
Learning progress query whose saved active attempt matches the retained binding.
The actor-tagged cache distinguishes ordinary and author-preview namespaces;
only the matching resource refetches through its original guarded endpoint
observer. Working, other attempts, courses and absent queries are unchanged.
Retired readers cannot invalidate a new actor’s progress. This adds no progress
store, polling, admission or implicit lesson operation.


### Idle continuation after an unknown browser receipt

JSKIT retains the exact uncertain request and inspection-only recovery. Its shared
transcript attaches the exact message-ID notice inside the user bubble, with
small red error text and a compact Retry action. It
suppresses only that matching standalone system status; unrelated system messages
keep their established placement. A ready
backend permits a different explicitly submitted message; the same uncertain ID
or words cannot be submitted as a new composer request. Main’s explicit bubble
Retry instead uses the original coordinator when no matching route is recorded.
While the backend is active or unconfirmed,
uncertainty still blocks followers. A queued follower whose predecessor becomes
uncertain stays unsent. Unknown inspection replaces the stale transport error
with the current recovery explanation. Drafts, attachments and old receipts stay
separate. Goal refreshes follow initial state, native events and reconnects;
window focus and visibility alone perform no goal read.

Main-chat Retry inspects uncertain message IDs before replay and reconciles
accepted receipts. Cancel keeps the local attempt, shown as Cancelling…, until
the server's delivery cancel agrees; it never hides a message on the browser's
own authority. Orphaned local attempts can be dismissed without interrupting
newer work or removing canonical history. The shared transcript exposes
uncertain-message Cancel only for adapters with an explicit
`cancellableDelivery` capability and application cancellation action.

The shared transcript interleaves timestamped messages across saved and native
streaming turns, including steering messages sent during a native turn. Equal
timestamps retain source order and undated notices keep their original slots.
Reasoning groups form after ordering; canonical turn IDs and storage remain intact.

## Messages between projects

Normal assistant replies and commentary keep the shared transcript renderer;
the editor's scoped styles indent their shaded bubbles beneath the name and
cap the row at the same width as human messages. Project messages have separate
neutral outlined bubbles and explicit To/From links.
The message component reads the existing, project-scoped session-list resource
to display the current session name beside its ID in either direction. It shares
the session-list query cache and refreshes names on rename/reconnect events.
Missing or unavailable names fall back to the ID; stored messages and routing
identities do not change.

A Main chat send may carry `messageSource: "lesson"` (sessions agent message
input): a lesson step bar's **Do it for me** sent it as the learner's own
message. The sessions service turns it into turn metadata `source: "lesson"`,
which routing keeps with the request (as it keeps `projectMessage`) and every
engine binding stores on the user turn; the conversation log shows **Sent by
the lesson** under it. It changes no admission, routing or ownership.

`vibe64-helper session message-project <project> [--session <id-or-name>] <message> [message-id]` uses the
existing bound session command socket. `agentSessionCommand.js` supplies the
server-owned source project/session and admitted actor; `projectMessage.js`
resolves the explicit destination session or, when omitted, the current
selected session, and sends through ordinary
Main admission/steering in the background. There is no separate inbox for
closed projects: a message to one is refused, never held. A plan is never sent
as a message: `vibe64-helper plan queue` with `session` puts it in that session's
plan queue (Plan queue below), and the message-project instructions
(`promptContext.js`) say so. Learning sessions cannot use this command. Self-delivery is
rejected before assistant preparation or receipt writes, as is a message ID that
the recipient conversation would refuse (anything but letters, digits, `_` and `-`,
up to 128 characters). The self-delivery refusal tells the assistant to list the
project's sessions and send again with `--session <id-or-name>`, using the one
other active session when exactly one is listed. Explicit addressing never
changes selection or substitutes a missing/inactive destination; preparation
rechecks the addressed session rather than requiring it to be selected.

`addressedSession` resolves a `--session` value against the project's open
session list (`listSessionSummaries({ statusGroup: "open" })`, which already
omits hidden renewal sessions): an open session with that exact ID wins;
otherwise exactly one active, non-closing session whose name matches, ignoring
case and surrounding spaces. Several matches fail with
`vibe64_project_session_ambiguous` and none with
`vibe64_project_session_not_found`; both list the candidate IDs and names in the
message and in `details.candidates`, and neither falls back to the selected
session. An exact ID of a blocked or renewing session still reaches the
inactive-session refusal.

`vibe64-helper session list-project <project> [--json]` uses the same socket,
actor and access check. `listProjectSessions` refuses a closed or closing project
with its own `vibe64_project_sessions_project_closed`, then lists the active,
non-closing sessions with their names, marking the caller's own session (`own`)
and the selected one (`selected`). It reads only: it never selects, renews,
closes or recovers archives. The helper prints one `ID  name` line per session,
and a closing line when no other session can receive a message. Agent instructions and the helper usage tell the assistant to list
before addressing another session by name or as “the other session”, to use the
one other active session when exactly one is listed, and to ask only when
several could be meant.

`vibe64-helper session project-preview <project> [--session <id-or-name>]` uses the same
socket, actor and access check (`authorizeProjectMessage`). `readProjectPreview`
in `projectMessage.js` resolves the destination session as messaging does and
returns that session's current Preview proxy URL from `launchStatus`, re-read on
every call because a restart can move the Preview. It never starts the other
Preview and fails clearly for a closed or closing project
(`vibe64_project_preview_project_closed`), inactive session or own session;
a Preview that is not ready is polled for at most about ten seconds.

Signed-in admission re-reads the actor and checks destination project access. A
closed/closing project, absent selected session or unavailable assistant fails
before delivery. Incoming text visibly names its origin and explicitly retains
existing human approval requirements. A successful receipt immediately identifies the
accepted session and message; it proves neither native delivery nor completion.
The sender does not wait for native start or a reply. Its Main transcript records
an accepted system receipt before dispatch, updating that same message on confirmed
delivery or failure. Existing conversation storage, locks and realtime patches own
these writes; a stable destination/session/message identity avoids duplicate
receipts. Receipt text cannot change when an ID is reused. New turn metadata carries
project-message presentation on both sides through ordinary routing and delivery.
The shared editor's system-message slot renders received cards on the left and
sent cards on the right, with project/session links, an outside robot avatar,
the human bubble width limit, a neutral theme surface, timestamps and delivery state.
The existing shared Markdown parser/renderer displays their bodies; long bodies
offer Read more/Show less with the human transcript's character and line limits.
Native input roles and authorization stay with
the existing delivery owner. No historical rewrite or separate inbox is added.
Later failures also use the workspace operational log with correlated identities.
Agent guidance permits development/release coordination inside existing permission,
asks the person once for a new permission, reports the blocker once and ends that
exchange until a decision. It discourages polling and acknowledgement-only replies.
Requested results, questions and blockers must be sent back using the command;
ordinary chat answers reach only the person. Completed reports need no acknowledgement
unless requested. Guidance asks for natural Markdown and essential evidence, with
tracking IDs in command metadata rather than visible prefixes.
The in-process dispatch does not add durable restart recovery. A reply invokes the
same command with the exact source project and session ID. Reply instructions
include `--session`, so selection and pin changes cannot redirect the reply.

The native context also accepts optional host guidance bounded to 6144 UTF-8
bytes (`VIBE64_HOST_GUIDANCE_MAX_BYTES`: 1280 until a host's rules had been squeezed to fit it, 1700 until the rules for the keys a host holds
took its guidance to that end, then 2400, 2800 and 3584 until 11 Dec 2026, when every hosted session was told
what it can reach, and 4096 until 12 Dec 2026, when sessions were told that the host's deploy command reaches only the host's own Production:
the bound is raised rather than a host's detail trimmed), which a host may also use to describe its own
`vibe64-helper` groups.
Every capability combination with that maximum stays at least 2 KiB under the
session contribution bound the installed Genesis exports
(`HOST_CONTEXT_MAX_BYTES.session`) and passes its instruction composer
(`genesisHostContextRegistry.unit.test.js`). Codex, Claude
and OpenCode pass it from the daemon's host environment through the existing
context registry and driver. The terminals provider explicitly carries this trusted
host key through the filtered runtime environment before constructing any provider.
Public Vibe64 does not define a platform update
policy; hosts without this guidance keep their original instructions.


## Plan queue

Each plans folder keeps a queue of plans waiting after its current plan
(storage: see the plan owner above). It exists so a plan asked for while another
is building starts by itself once that plan is saved, with Vibe64, never the AI,
saying where it stands: an AI's "starts next" was only words, and the plan it
promised was never built (22 Dec 2026).

`vibe64-helper plan queue` takes JSON `{ text, session? }` and nothing else
(`agentPlanCommand.js`; `runningTurnPlan` in `agentSessionCommand.js` refuses any
other field). Only the running turn of the session's routing request may run it
(`queueingRequest`, else `vibe64_assistant_plan_queue_turn_inactive`), and
`refuseQueueing` refuses, saying why: a turn answering another session's message
(`vibe64_assistant_plan_queue_project_message`) or Colleague's
(`vibe64_assistant_plan_queue_colleague`), and any turn whose plan role is not
Senior or Junior (`assistantPlanRole`): Deslop or the UI pass typed on its own,
a Fix it with AI repair chat, the plan's Review and Deslop, or a turn with no
working request (`vibe64_assistant_plan_queue_task`). A Senior or Junior turn
queues a plan alike, also one that only answers (the owner, 22 Dec 2026: a level
is only a choice of model), and so do a Genesis pass the person started and a
Custom chat's turn, which act as Senior (23 Dec 2026).
Anyone who may not start work in the target's main chat is refused, in their
own session too (`refuseQueueingForOthers`: the workspace owner, local Studio,
or a learner in their own practice project may; else
`vibe64_plan_queue_owner_only`, "Only <owner> can queue plans in <session>"),
since a member's main-chat messages wait for the owner's approval and a queued
plan starts work without it. `refuseUnqueueablePlan` then refuses the text `plan
new` refuses on the AI's plan, since a queued plan is proven only once it
starts: a ticked item (`vibe64_work_plan_tick_unproven`), a Checked line
(`vibe64_work_plan_check_unrecorded`). A pass's plan queues like any other:
its files are its ledger's, which the pass's start makes (until 24 Dec 2026 a
deep run's plan, whose parts only its own turns' reads proved, was refused).

Without `session` the plan goes in this session's queue (`queuePlan`, routing's
`assistantRoutingPlanQueue.js`), its queuer the request's `submittedBy`
(`queuerOf`: their id, or username, and the name they go by). With nobody
signed in (local Studio) the queuer is local Studio's owner, named as the chat
names them, with role `local`, which `submitterOf` maps back to no person.
`placement` decides the line Vibe64 writes in the chat as its own notice
(`records.writeNotice`) and returns with `{ ok, queued: { id, position, ahead,
startsNow, paused, reason }, line }`, which the AI repeats and nothing else:
with nothing current, the queue not paused and no other plan queued, it starts the
plan at once, "Queued: <title> starts now.": its first turn starts once the
queueing turn ends when that turn is this chat's own (`continueQueuedStart`), and
at once when another session queued it into an idle chat; a plan queued beside
older ones starts none of them. Otherwise "Queued <ordinal>, after <title of the plan just
ahead>", counting the current plan as first ("Queued 2nd, after Registers made
simple."); beside an active plan not yet started, ", after <title> (it waits for
Implement plan or for that plan to be archived)"; and a paused queue adds " The
queue is paused: <reason>. Resume queue starts it." Every change publishes
`work-plan-changed`.

With `session`, `queueProjectPlan` (`projectPlanQueue.js`) asks routing's
`queueingTurn` for the same turn checks, authorizes the actor with the host's
project check (`authorizeProjectMessage`), and resolves the session with
`addressedSession` as messages do. It refuses an empty address
(`vibe64_plan_queue_session_required`), a closed or closing project
(`vibe64_plan_queue_project_closed`), the sender's own session
(`vibe64_plan_queue_own_session`), an inactive session
(`vibe64_plan_queue_session_unavailable`) and, as above, anyone who may not
start work in that session's main chat (`vibe64_plan_queue_owner_only`). The
entry keeps `from: { projectSlug, sessionId, sessionName }`; routing's
`queueFrom` places it there, and the target's chat gets the plain line
("Queued 2nd, after …"). Only the sender's chat gets it prefixed "In <session>:
", through `writeSessionSystemTurn` (`sessionSystemTurn.js`, also the project
message receipt's writer). No message reaches the target's AI.

What starts the queue: a finished plan once it is saved, or archived with
Automatically save changes off (`followQueue`); the person's Resume queue
(`resumeQueue`); and `placement`, at once, when nothing is current and the plan
just queued is the only one. Nothing else starts it: no timer or poll, and
archiving by hand (`serviceAgentConversations.js`) neither starts nor pauses
it, so plans it leaves queued wait for Resume queue, even when another is
queued after them.

Starting (`startNext`, under the session's routing lock) reads the queue's head
(`queueHead`), never taking it. Nothing starts while the queue is empty or
paused, or while a plan is current: only with no plan, or a completed plan with
no plan-state record (`nothingCurrent`; such a plan is archived as the next
starts). A temporary chat leaves its queue as it is and writes "Queued plans
start in the main chat only." A request of the chat being prepared, under way
or unsettled starts nothing (`busy`), unless it is the running turn that queued
the plan (`duringTurn`). Otherwise the start's request is made as the queuer
(`queuedStartRequest`, resolving their AI as every automatic step's delivery
does, which checks their access again) and saved first; the plan is made
current with `manageWorkPlan` `new` as role `queue`, its Progress starting
"Queued by <name> at <time> (from <session>).", and only then leaves the queue,
so a restart between the two leaves a request saying its preparation was
interrupted, never a lost plan. It is recorded Building, on, and the sender is
told it started.

Its first turn is a fresh request of Vibe64's at stage `queued-start`,
`workflow` true, acting as the queuer (`submitterOf`: a local Studio queuer
starts and builds as local Studio's owner, never as a person), with the notice
"Starting the next queued plan: <title> (queued by <name>)." It resolves
Senior's route in a Senior or Junior chat, and Auto's in Auto, whose purpose
holds Senior. Its instructions (`QUEUED_START_INSTRUCTIONS` in
`assistantWorkPlanInstructions.js`, and the `queued-start` role line in
`assistantRouting.js`) compare every item with the code as it is now and note in
Progress what is already built, with its evidence. It is told to change no
application files, only Progress and Technical details that name moved code, and
it may not complete the plan
(`vibe64_assistant_workflow_queued_start_complete`): it asks a numbered
question and waits when an item can't be built as written, and otherwise hands
off, which builds the plan as Implement plan does (`queuedPlanBuilds`: Junior in
Auto, the chat's own role in a Senior or Junior chat). After a plan that started
during the queueing turn, its first turn starts as that turn ends; a plan that
turn archived, or the person paused meanwhile, starts nothing, and a goal or a
chat mode that builds no plan leaves it waiting for the person, pausing the
queue (`continueQueuedStart`).

The queue pauses (`pauseQueue`) only while plans remain in it, which the
store's `writePaused` checks in the same locked step, so an empty queue is
never paused, and its reason shows in the Queued tab:

- the person's Stop (`assistantRoutingCancellation.js`) or Pause
  (`controlPlan`): "<name> stopped <title>", "<name> paused <title>"
  (`pauseQueueForPlan`); a stop by the application, its shutdown or the time
  limit: "The application stopped <title>", "The application's shutdown stopped
  <title>", "The time limit stopped <title>" (`stoppedPlanDoing`);
- a failed save, with its note ("Automatic save didn't run: …"), or a save
  `automaticSaveWait` held: "<title> isn't saved: automatic save waits for
  <plan>";
- a turn running when the plan was saved, archived or queued, since nothing
  would start the queue after it: "A turn was running when <title> was saved"
  (or archived, or queued);
- a goal running: "A goal is running in this chat: queued plans start once it
  ends and you resume the queue";
- a Custom chat mode: "Queued plans build in Auto, Senior or Junior: choose one
  in Chat mode, then resume the queue";
- the queuer's access refused (`vibe64_assistant_actor_unavailable`,
  `vibe64_assistant_owner_required`, `vibe64_main_chat_approval_required`):
  "<name> no longer has access: <message>"; any other refusal: "<title>
  couldn't start: <message>", or "<title> couldn't become the current plan:
  <message>" when `manageWorkPlan` refuses it;
- a refused first turn: its delivery refused leaves the plan current, waiting
  for the person (`refusedStep`), with the refusal's reason as above;
- an unreadable queue state, which reads as paused: "The queue's state can't be
  read: <problem>". A queue folder that can't be read shows as the queue's
  problem and never fails Stop or the plan view.

Pause pauses the queue, and the plan's own Resume leaves the queue paused, so only
Resume queue resumes it. Every refused start also tells the sender (`refuseStart`).
A queue folder Vibe64 can't read (a link, or one it may not open) is an empty
queue whose folder a read of the plan names among its `planFileProblems`;
queueing into it is refused, and a Stop or Pause that can't pause the queue is
logged and goes on.

Resume queue (`resumeQueue`) clears the pause and, with nothing current, starts
the first plan (`startNext`, which pauses it again, saying why, when it can't);
beside a current plan it only unpauses. It never resumes a paused plan, which
stays the plan's own Resume. With nothing current and a request of the chat
under way, with a plan queued, it refuses before changing anything
(`vibe64_assistant_plan_queue_resume_busy`). Remove (`removeQueued`) refuses a
plan no longer queued (`vibe64_work_plan_queue_entry_missing`). Both are
called only through the routes below, which check who asks.

The sender's chat follows its plan (`noteQueuedPlanToSender` in
`projectPlanQueue.js`, routing's `noteSender`): for an entry with `from` naming
another session, a system turn there when the plan starts ("<title> started
building in <session>."), completes ("<title> was completed and saved in
<session>.", "… was completed and archived in <session>." with automatic save
off, or "… was completed in <session>, but isn't saved: <why>."), pauses
("<title> is paused in <session>: <reason>.", each time, the reason calling the
plan "it": "Ana stopped it", "it couldn't start: …", or "Ana no longer has
access: …"), is removed ("<title> was removed from <session>'s queue by <name>.") or is
archived there by hand ("<title> was archived in <session> by <name>."). A
sender no longer active is skipped, and a note that can't be written is logged;
neither fails the plan's step.

Routes and actions (`registerRoutes.js`, `terminalActions.js`;
`serviceWorkPlanQueue.js`): `GET /sessions/:id/work-plan` returns `queue`, and
`?queueId=` one queued plan's text; `vibe64.terminals.work-plan-queue.read` is a
tool (the queue, or with `queueId` one plan). `POST
/sessions/:id/work-plan/queue/:entryId/move` (`{ direction: "up" | "down" }`,
`…queue.move`, answering `moved` false at an end), `DELETE
/sessions/:id/work-plan/queue/:entryId` (`…queue.remove`) and `POST
/sessions/:id/work-plan/queue/resume` (`…queue.resume`) are `NOT_A_TOOL`, and
`queueChanger` refuses anyone but the workspace owner or a learner in their own
practice project (`vibe64_work_plan_queue_owner_only`). Colleague's `planView`
values are unchanged.

The viewer's Queued tab (`Vibe64WorkPlanQueue.vue`, in `Vibe64WorkPlan.vue`)
lists the entries in order with "queued by <name> <time ago>" and "from
<session>" (`workPlanQueuedLines`, on the plan view's own clock, `now`), and per
row Read (the plan's text, read-only, as History shows an archive), Move up, Move
down and Remove behind a confirmation naming the plan, and the session it came
from only when another session queued it. Every control is `v-pending` while a
request runs, and Move up and Move down are `v-pending` at the ends too (never
disabled), so a plan moved to an end keeps its button's focus. The Remove dialog
has no activator: Cancel or a dismissal gives focus back to the control that
asked, and a removal to the next row's control, or the list. At compact width
the changer's Read, Move up, Move down and Remove sit in a `$moreVert` menu and
the row is no control itself; a reader's row, with no menu, reads its plan when
tapped. Only someone the server's `queueChanger` allows (`canChangeQueue`, the
chat's `useVibe64MainChatApprovals` `canChangeQueue`: the owner, or a learner in
their own practice project) gets Move, Remove and Resume queue. A paused queue with plans shows a tonal warning
with the reason and Resume queue; plans waiting with no current plan, unpaused
(a hand archive), show "Nothing is building" with Resume queue; a paused empty
queue shows nothing. The empty state reads "No plans are queued. Ask for a plan
while another is building, or queue one from another session."; a failed
summary read shows its error with Retry. Failures use the shared action
feedback, and a refused request reads the summary again. Colleague's `openPlan`
opens a session with only queued plans. `assistantNextStep` hands `next` (the
first entry and whether the queue is paused, `nextQueued`) to
`workPlanStatusLine`, which adds "Next: <title>", with "(paused)", to the line
above the message box, alone when no plan is current, and then, unpaused, with
"· Resume queue starts it", since nothing starts it by itself.

## Save and Update notice dismissals

Save and Update notices retain operation-keyed dismissal entries in the existing
project/session browser preference record. The previous single saved dismissal
remains respected; new dismissals do not replace it or one another. Writes merge
other stored entries, and a new operation ID remains visible. This is presentation
state only; operation history and server recovery are unchanged.

## Interrupted turn resumption

Every editor process has a run record, `<systemRoot>/server-runs/<id>.json`
(`createServerRun` in
[turnInterruptions.js](../../../packages/vibe64-terminals/src/server/turnInterruptions.js)):
its pid and that process's start time, when it started, its version (the app
root's package.json, `studioAppVersion`, where a host's release names itself;
never read from a module's own place, which a release bundles), and the
planned stop shutdown records before anything stops
([serviceShutdown.js](../../../packages/vibe64-terminals/src/server/serviceShutdown.js)),
written synchronously as the stop begins: a stop past its deadline exits at once (`server.js`), before an
asynchronous write could land, and its turns would then read as a crash's.
The last 20 are kept, never the run before this one. Each routed delivery saves
its run's id on its request (`serverRunId`); a goal intent's `daemonId` is its
run's id. A later run reads how an earlier one ended: a planned stop of the same
version is a restart, of another version an update, and none a crash, described
by the crash record core's crash watch wrote from that run's start
(`crashForInterruptedTurn`) or, without one, as an unexpected stop. A run whose
process still runs (the same pid and start time, a brief overlap at restart) is
still its turns' owner: recovery and reconciliation leave them, and the chat's
own reconcile settles them when it is next opened.

After every feature has booted, `recoverInterruptedTurns`
([serviceTurnRecovery.js](../../../packages/vibe64-terminals/src/server/serviceTurnRecovery.js))
runs one pass: it reconciles each open project's Main chat and temporary chat
whose request was at work, as its sender, without waiting for anyone to open it.
Each chat is settled on its own; a chat that was not at work is left as it is,
whatever a planned restart's notice told it
([planned restarts](../operations/planned-restarts.md)). A chat's turn the pass
can't settle (its sender no longer authorized, its AI not reconciled, or the run
before still running it) is tried once more after one short wait for the whole
pass (`retryAfterMs`, 5 seconds: at boot the AI engine may not be ready yet, 7
Dec 2026); failing again it is stopped, unless the run before still runs it
then: routing's `stopUnrecovered` leaves
the request ended with "Vibe64 could not resume this turn after the restart:
<reason>. Send a message to go on." (a plan's waits for the person, whose next message carries it on, and a running
Master pass with no plan yet waits for them too, `waitInMasterPass`), writes the red
`not-resumed` entry once, logs `vibe64.turn_resume.recovery_stopped`, and records
the run that sent it (`recoveryStopped`), so later restarts skip that request,
and a Main chat agent run it left marked active, until it is sent again. Nothing
retries the pass beyond that one more try.

Reconciliation ends the old turn; routing's outcomes
([assistantRoutingOutcomes.js](../../../packages/vibe64-terminals/src/server/assistantRoutingOutcomes.js))
then decide through its interruptions
([assistantRoutingInterruptions.js](../../../packages/vibe64-terminals/src/server/assistantRoutingInterruptions.js)),
once per interruption (its request's message and turn, kept in the request's
last few `interruptions`; `recordInterruption`), from what ended it: an earlier
run's end, or a turn of this run that failed (`turnEnding`: the engine stopping,
a lost connection, an overloaded service, a sign-in, a usage limit with the
reset its engine names, any other error). A turn interrupted with a reason of
its own (the engine stopped it to change the signed-in account, say) is the
engine stopping, never an AI error: the person's Stop interrupts with nothing to
say and marks the request stopped. The AI is told nothing when the turn
completed, was cancelled or was a plain Stop. The owner's simple model (7 Dec
2026: "A failure ... should stop things, with the correct message, and then the
retry is up to the user") decides the rest, with one automatic step:

- **A restart keeps the state** (`restartResumes`: an update or an orderly
  restart, which the stopped run recorded). The turn is resumed once
  (`resumeTurn`): a follow-up (`followup.resume`) in the same conversation and
  engine session whose message leads with the planned restart's `resumeNote`
  ("Restarted at …. This was stopped: …") or `resumeNoteForAi`, sent as the
  person it ran for, either followed by `helpersRunningLine`
  (`turnInterruptions.js`): the helpers (Claude's `local_agent` background
  items, which the run keeps as it shows them, `backgroundItems` in
  `claudeConversationEvents.js`) its turn had running, by id and description,
  to resume each by its id with SendMessage rather than start it again; none without helpers, and Codex records none; its entry is the green "carried on" line. A send an earlier
  run left unsent is sent as it was left. A resume that can't be sent (an AI
  account its person can't use now, a refusal) stops it: "Vibe64 could not
  resume this turn after the restart: <reason>. Send a message to go on.",
  its `failed` entry. A plan whose final check was running runs its whole check
  again instead of resuming a turn.
- **Anything else stops it** (`stopTurn`): a crash, the engine stopping, a lost
  connection, an overloaded service, a sign-out, a usage limit, any other error.
  Its red entry (`not-resumed`, `sign-in` or `usage-limit`) is written once. A
  request that works the plan (`worksPlan`) leaves the plan waiting for the
  person, still on, as their Stop does (`planWaits`, kind `interrupted`, its why
  `interruptionStop`'s summary: "the AI engine stopped" after an account change
  stopped it), and ends (`endWithPlan`; a running Master pass waits with it,
  `waitInMasterPass`). Item 17, live 24 Dec 2026: such a request was left open
  with its reported continue, which no turn's end would act on, so the plan sat
  between its turns with no Continue, the person's messages joined a turn that
  never came or were refused (`_message_plan_between_turns`), and recovery
  found nothing to do. A running Master pass with no plan yet (its first
  turn, or a pass's before its plan new) waits for the person too
  (`waitInMasterPass`, with the same error), as a stall or a refused step
  leaves it, and so after a resume that can't be sent: an engine stop never
  records and saves a Master pass mid-run. Any other request ends, with one plain
  error (`interruptionStop`: what ended it, then "Send a message to go on.",
  "Sign in to it again in AI Accounts, then send a message." after a sign-out,
  "Once the limit resets, send a message." at a usage limit). A plan is left
  waiting for the person, still on (`planWaits`: `records.waitForPerson`, kind
  `interrupted`, "the turn could not be resumed after the restart") also when
  Vibe64 could not resume its turn: a resume that can't be sent, or a turn
  recovery could not settle (`stopUnrecovered`); its request ends, its one
  message saying to send a message. A send an earlier run left unsent keeps its
  delivery, so an uncertain one is checked, never sent twice. Nothing is
  scheduled: no backoff, no wait for a usage limit's reset, no continuation when
  an AI account is set, and no loop rule, since nothing repeats by itself. The
  person's Continue or next message (which carries a waiting plan on) is the
  only way on, and the AI reads
  the red entry with the conversation; a message the AI account still refuses
  is refused unsent with that reason.

A turn this editor run sent whose end event never arrived is settled by the
chat's `reconcile` once the engine is idle, from what the engine names (both
engines keep naming a turn after it ends, so a late end still finds its own
turn and is decided as that turn's end): a turn that reported its step, while
the engine names no turn or another, is an engine stop nothing resumes
(`LOST_TURN_END`: "The AI engine stopped at <time>: it runs no turn now, and
this turn's end never reached Vibe64."), so its plan waits for the person as
above; a running Master pass with nothing reported waits for them
(`waitInMasterPass`) rather than ending as a finished reply (review of item 17,
24 Dec 2026). Focused evidence: `planBetweenTurnsStuck.unit.test.js`.

While the latest interruption's usage limit holds (its `resetAt`, which its
engine named, is still to come), a turn that ends because its conversation no
longer fits the context ("Prompt is too long", Codex's "ran out of room in the
model's context window") is that limit: the engine could not compact its
context while its account refuses every request. "Context limit reached" is
never a usage limit. A person's Stop, a cancelled request, a goal turn (its goal
recovery decides) and an AI task's turn (its runner decides) are never decided
here. A send that may have reached the AI is inspected and never resent.

An AI account set (vibe64-accounts' `aiAccountWasSet`: a sign-in or account
connected now, an API key saved, an OpenCode provider connected; never GitHub, a
sign-out or a removal) continues only a Main chat goal that waits for one
(`continueGoalsAfterAccountSet`,
[serviceGoalsAfterAccountSet.js](../../../packages/vibe64-terminals/src/server/serviceGoalsAfterAccountSet.js),
`goalWaitsForAccount`, below); a chat's request is never continued by it. The
sweep judges each open session from the saved intent its listing carries, so
it reads again only a session whose goal waits.

Each decision writes one system message in the chat's history, its id
`vibe64-turn-interrupted:<interruption>:<outcome>` so a second writer adds
nothing, its text in UTC and its turn's metadata `vibe64TurnInterruption`
({cause, at, outcome, crash message, detail}); the chat draws it from that metadata
with the viewer's own clock, in the theme's error colour, or, for a planned stop
the work carried on through (`turnInterruptionCarriedOn`), as one line in its
success colour such as "Vibe64 was updated at 7:54 PM; the goal carried on."
([Vibe64TurnInterruption.vue](../../../src/components/studio/vibe64-session/Vibe64TurnInterruption.vue),
[turnInterruptionText.js](../../../packages/vibe64-terminals/src/shared/turnInterruptionText.js)).
A crash's record counts the turns it interrupted that were resumed
(`recordVibe64CrashResumedTurns`). Goal recovery
([serviceGoals.js](../../../packages/vibe64-terminals/src/server/serviceGoals.js),
[serviceGoalInterruptions.js](../../../packages/vibe64-terminals/src/server/serviceGoalInterruptions.js))
keeps its own rule for a goal's intents: it writes the entry and continues the
goal, carrying the interruptions into the new intent, or pauses it when its loop
rule (`nextTurnInterruptions`) stops it. Both recoveries log, at warn so production keeps them, their start, each
session's outcome and their totals with each skipped session and why.

## Recovery snapshot notice

The existing `codex_turn_checkpoint` task reports whether the latest observed
assistant-turn checkpoint succeeded. `useVibe64AutopilotView` reads that task and
uses its existing per-project/session browser dismissal storage for the exact
turn, update timestamp and error. `Vibe64AutopilotView` explains interrupted
snapshot commands, retains Technical details, and provides Dismiss. Dismissal
changes presentation only; new failures reappear and a successful checkpoint
removes the notice. A new Send alone does not claim a checkpoint was created.

Goal-command bubbles use the existing exact routing-prompt decoder to present
`/goal` with the person's objective, hiding the generated role envelope. This
read-only presentation also applies to earlier messages; canonical and native
history remain unchanged, and ordinary authored goal text is preserved.

The Claude goal dialog closes only when its Set command succeeds for the same
project, session and viewer. Pending or failed commands preserve the objective
and open dialog; a late response cannot dismiss another conversation's dialog.

While the assistant works (`chatTurnsWithRouting`'s `working`), the routed
request's own message stops being Pending once the server has sent its prompt to
the running turn (delivery `sending` with its `attemptedMessageId`): routing
refuses a send beside a running turn, so that turn is the message's own, and its
bubble shows the turn working rather than "awaiting receipt"; a receipt that
never comes still makes it unconfirmed. Any other Pending message the assistant
has not taken says what it waits for: "Sending to the assistant's current turn"
for a steer, otherwise "Waiting for the assistant's current turn to end",
replacing a held send's "Waiting for the assistant to start" and keeping the
page's own deferral reason. A draft the send arrow cannot take during a turn says
why in a status line above the composer (`composerHeldReason`): the turn has not
started, the answer is ending, a message with files waits for the answer to end,
Stop is being confirmed, or Save or Update is running; connection, recovery and
routing states keep their own labels.

A local same-identity retry remains Pending while saved routing metadata still
contains the previous failure. The routing presentation and retry/edit guards
use that pending state until the new attempt settles; receipt confirmation still
wins, and a subsequent failure or uncertain result retains normal recovery.

### Steering at turn completion

The Main routing owner distinguishes a turn that finished before steer admission
from general steering refusals. Shared conversation delivery can then submit the
same queued message once as ordinary Send, preserving its message ID, text,
attachments and application data. It retains that Send intent for explicit Retry
if the ordinary request fails. Unknown delivery still checks its existing receipt;
accepted messages are not replayed. Natural Claude completion qualifies for this
specific rejection, while explicit Stop and cancellation do not restart work.
The existing serialized queue and native/common receipt owners retain ordering
and duplicate protection for both Claude and Codex.

Claude internal command notifications retain the originating user input's receipt
owner. JSKIT retires completed command IDs and still requires the result and
background-work drain before settling. This avoids a stale busy turn making a
later goal wait for an interruption of an already finished generation.

Goal presentation uses explicit Claude command provenance for synthetic assistant
and successful result-only confirmations, including set, clear and status output.
Only goal-command stdout is hidden; stderr and other commands remain visible.
The earlier exact generated-envelope projection still applies to records it can
identify. Ordinary replies with the same wording stay visible. Native history
and command text remain intact. Older records without provenance require separate
verified historical repair; new writes do not silently backfill them.

A failed pre-write Claude interruption preserves definite non-delivery only after
the retained process cleanup succeeds; cleanup refusal keeps execution custody.
The native interrupt deadline has a recoverable error code instead of a generic
HTTP500. No automatic resend follows unknown delivery or failed stop proof.

The Public Claude process wrapper records one slow-success startup warning after
five seconds, splitting managed stream readiness from subsequent native
initialization. These content-free durations reuse its existing startup event;
normal starts remain informational and failure cleanup retains its original owner.
At the existing debug log level, startup records also identify temporary account
catalogue/usage queries. Managed Git's existing completion event adds cumulative
phase timings, separating admission from command execution without changing
authorization, execution budgets or retry behavior.

Goal management presentation uses `assistantGoalManagementMessage` beside the
existing exact-envelope decoder. Native-admitted Claude `/goal` user records,
exact generated confirmations and protocol-proven local command outputs are
hidden consistently in chat and context snapshots. Failed or uncertain delivery,
authored examples and genuine assistant work stay visible; no retained record is
rewritten. The existing native event and transcript owners retain command-output
provenance in message data for new writes, independently of goal state.
Session routing preserves native terminal status so only proven completed turns
permit the stale-steer fallback.

Goal preparation passes the plain user objective to the native evaluator and
pins the selected model/role separately. Existing host and per-turn instructions
remain unchanged; starting a busy Claude goal does not replace its system prompt
or restart its process. Resume preserves the exact native goal identity, including
older conditions, until an explicit goal replacement.

Main goal continuation uses `assistant_goal_intent` metadata beside the existing
accepted routing pin. Set/Resume records actor, connection and exact native goal
identity; canonical in-flight commands retain their existing receipt ID. Observed
native paused status cannot erase active intent. Explicit Stop/Pause/Cancel does.
A message Cancel's interrupt never waits on the `assistant-settings` lock that
guards this intent: it aborts the intent's in-flight goal admission, records
`assistant_goal_stop_request` naming the intent, and answers. Every intent read
(restart recovery, dormancy, Set/Resume and acknowledgement) treats the named
intent as stopped, and the next change under that lock, first Cancel's own
background save, saves the stop and clears the request.
The Terminals on-ready sweep visits open project sessions once per daemon, checks
fresh project/account access, requires native reconciliation to prove old process
cleanup, and invokes the ordinary canonical Resume owner. Unknown receipt or
identity evidence blocks continuation. This does not replay ordinary messages,
repair historical state, or enroll older goals. Development copies drop intent.
Temporary-chat restart continuation remains separate unfinished work.
A goal whose turn its AI account stopped waits for an account the same way
([serviceGoalAccountWait.js](../../../packages/vibe64-terminals/src/server/serviceGoalAccountWait.js)):
a sign-out that ends a Main turn while the goal's intent still continues
(`waitGoalForAccountAfterTurn`, after each Main turn; Claude's goal can't be read
while it is signed out, so the intent decides; marked quietly first, then the
account is asked as the goal's person, and one that person can use continues it
at once through `continueGoalAfterAccountSet`, unless `signInRefusedAgain`), the
last restart pass whose continuation the account refused (`ACCOUNT_REFUSALS`)
instead of stopping it, and a Codex account change, which pauses a running goal natively on
the runtime that keeps its turn; once that runtime stopped, JSKIT calls the
Terminals `continueGoalAfterAccountChange(sessionId, { threadId })`, which marks
that thread's goal and continues it at once through the same continuation. The
mark is the goal intent's latest `interruptions` entry carrying `awaitsAccount`
set to the intent's id (`awaitsAccount` in turnInterruptions.js reads both kinds),
with the goal's error saying why ("Sign in to the AI account again in AI Accounts,
and Vibe64 continues the goal.", "<refusal>. Vibe64 continues the goal once an
AI account you can use is set in AI Accounts." or, refused again while AI
Accounts shows the account connected, "The AI still says it isn't signed in,
although AI Accounts shows the account connected. Sign in to it again in AI
Accounts, and Vibe64 continues the goal, or choose Continue to try again
now.") and its red `account` entry written once. `continueGoalsAfterAccountSet` visits each open session's waiting goal
and calls `continueGoalAfterAccountSet`: under the goal settings
lock the mark is cleared and `resumedAt` set, so a second event, pass or server
finds nothing. A goal an earlier server ran (a restart found it waiting, or left
it so) then goes through that restart's own continuation (`recoverSessionGoal`),
which verifies the earlier run stopped first. Otherwise, as the person who set it,
an account they still can't use marks it again, a Claude goal a turn already
carries on needs nothing, and an active or paused goal goes through `resumeGoal`
([serviceGoalInterruptions.js](../../../packages/vibe64-terminals/src/server/serviceGoalInterruptions.js)),
the resume a restart's continuation takes, with "Resumed after …, with the AI
account connected now." and its history kept for the loop rule. Restart recovery
leaves a waiting goal alone (`waiting-for-account`), and the person's Pause, Stop
or Cancel ends its intent and with it the wait.
The shared native reader also preserves Claude's structured impossible-goal
evaluation and explicit repeated-stop-hook termination as `blocked`. Main restart recovery retains the goal and its intent
without sending Resume for that native state. The existing goal controls show
its reason and offer explicit Resume/Cancel. An assistant's prose is not pause
or blocker evidence; conversational pause control remains a separate gap.

Connection recovery stays in a compact top row: the action sits to the left of
wrapping status text, and the draft-kept explanation remains visible. The shared
transcript warning reserves only its own height above the floating avatar, so
avatar size cannot move Reload below the conversation header. Reloading and
connection-check controls retain their existing disabled and recovery behavior.

Claude goal admission and native goal attachment are separate events. The shared
native history owner correlates the attachment with its authored command UUID;
Main records continuation identity only after that proof, never from the previous
goal snapshot or matching condition text. Restart recovery can resolve an accepted
pending command through the same proof. Stop and replacement keep the existing
intent-generation fence, and missing attachment evidence remains actionable.
Claude re-attaches an unfinished goal after compacting its context, with a
sentinel that no authored command follows; JSKIT keeps that goal's `createdAt`,
id and command, so recovery's identity check still matches it. Before that fix
any restart after a goal's auto-compaction failed every pass with "The native
goal changed after continuation was requested."


The numbered `20261016-claude-command-messages` repair restores presentation
provenance for saved command output through the original session/archive owner.
[assistantClaudeCommandUpgrade.js](../../../packages/vibe64-terminals/src/server/assistantClaudeCommandUpgrade.js)
matches exact canonical message IDs and text against JSKIT native command
evidence; unproven records stay intact and conflicting evidence refuses repair.
`prepareConversationMessageDataUpgrade` changes only supplied message data,
retaining every other record field. The existing offline publisher backs up
original records/archives and resumes frozen replacements after interruption.
This is an operator upgrade, never a history-read or startup side effect.


### Bounded Main history on provider switching

`mainConversationBinding.js` supplies the existing JSKIT changeover owner with a
lazy byte allowance for ordinary Claude/Codex Main chat. It selects the complete
visible history, excluding reasoning through the original transcript projection.
Whole oldest messages are removed from the transfer only when necessary. The
shared cursor and exact pending prompt keep their original retry/reload semantics.
Learning's admitted tool configuration and temporary/Colleague policies are separate.

Claude's first provider turn reuses the existing session briefing-delivered and
renewal-handover markers when deciding whether an opening prompt is needed.
Previously delivered project guidance does not cause transferred conversation
history to be re-rendered as a Genesis task request. Explicit Genesis tasks keep
their existing rendering path.

Claude's existing native owner reports current usage and the auto-compaction
threshold. Codex uses its existing thread readiness/shared runtime, exact current
thread usage metadata and the runtime catalogue's normal effective model window;
it never substitutes the extended maximum. Without a valid usage receipt, only a
natively verified empty thread may use zero. Missing facts stop dispatch.

The policy reserves the larger of 32,768 tokens or 20% of the usable window for
instructions/tools and continued work, plus current request/handover UTF-8 bytes
and 4,096 bytes for the envelope. The remaining count is a conservative UTF-8 byte
ceiling, not a token estimate. It adds no tokenizer, process owner or persistence.
Native preparation occurs only for new catch-up, not ordinary input or exact retries.

`sessionContextUsageFromMetadata` moved unchanged in purpose from Sessions'
`sessionRenewalAdvisory.js` to Terminals' existing `codexContextRenewalSignals.js`,
next to its writer. Both renewal advice and budget admission use that reader via
`@local/vibe64-terminals/server/context-usage`. Malformed or missing counts now
return unavailable instead of being interpreted as zero. Original provenance
assertions remain in `sessionRenewalAdvisory.unit.test.js`; the Main provider and
native-owner tests cover exact thread selection and shared process/thread reuse.


Explicit Claude Pause retains the native goal objective and identity in the
existing conversation storage before process interruption. The shared native owner
removes the checker with a local clear command beside that Pause or Block, on the
process still running, when Claude paused or blocked the goal itself (its turn is
interrupted first) or was idle; otherwise, or when that clear fails, it removes
the restored checker with a verified local clear command when the process next
starts, before ordinary input is admitted. So no "Goal cleared" lands above the
person's next message unless the Pause came during a turn. Ordinary chat and application restart therefore preserve Pause;
Resume and Cancel update the retained goal only after their exact native receipt.
Pause sends nothing to Claude and starts no process, so it takes effect at once
even when the account is out of credit or at its usage limit; the later local
`/goal clear` is handled by Claude Code without a model request, as is Cancel's.
Only that retained Pause reads as paused. A goal whose turn ended any other way
(Stop, a process or server restart) keeps Claude's checker armed: the next turn
continues it and startup recovery resumes an active continuation intent, so it
reads active, with Pause available. Stop, or Cancel of a sending message, ends
the continuation intent, so a restart after it continues nothing. The person's
next delivered message continues the still-active native goal and enrolls the
same intent again (`continueGoalIntentAfterMessage` in
[serviceGoalChatContinuation.js](../../../packages/vibe64-terminals/src/server/serviceGoalChatContinuation.js)),
only when that goal is the intent's exact thread, creation time and objective,
so a restart during or after that turn continues it once. Automatic workflow
turns and duplicate deliveries enroll nothing. When Claude's own history ends the goal's
turn with its usage-limit message, JSKIT reads the goal as `usageLimited` with
that message's reset time, and its credit-balance message as `usageLimited` with
`outOfCredit`; a later answer makes it active again. Startup recovery sends no
turn into a `usageLimited` or `budgetLimited` goal for Claude and Codex alike, as
it skips a blocked one; the continuation intent stays recorded. A `usageLimited`
goal (not out of credit) whose reset time is known continues by itself: the
reset Claude's message names, else for Codex the latest reset among the plan
usage windows with nothing remaining.
[serviceGoalLimitReset.js](../../../packages/vibe64-terminals/src/server/serviceGoalLimitReset.js)
schedules it after each Main turn (`continueGoalWhenLimitResets`) and accepted
Set or Resume, and startup recovery in
[serviceGoals.js](../../../packages/vibe64-terminals/src/server/serviceGoals.js)
schedules it from the same saved transcript or plan usage, so a server killed
without its shutdown hooks reschedules it on its next start, and a reset already
past continues at once. It keeps one timer per session, in memory only, for the
waiting intent, firing one minute after the
reset (`LIMIT_RESET_MARGIN_MS`, against clock skew). At that time the goal is
continued once through the canonical Resume with the intent's actor reauthorized,
only while the same intent is active, not pending, still `usageLimited` and not
out of credit, the session is open and no turn is running; Pause, Stop, Cancel or
the person's Resume meanwhile leave it alone. When a continuation meets the same
reset again, or fails (its error recorded on the intent), the next waits the
startup retry spacing (30 seconds, 2 minutes, 10 minutes), after which the goal
waits for the person: a failure's error ends "Vibe64 tries again shortly." while
a try follows, and "Choose Continue to try again." after the last. Goal reads
carry `resumesAt` while that timer is pending.
Out of credit, or with no known reset, Resume stays the person's choice.
Cancel, and for Claude Pause, work while it waits. Before JSKIT's fix a usage-limited goal
read paused whenever no turn was running, while the next deploy's recovery
resumed it into about twenty turns.


Main Claude's instructions direct explicit goal-creation requests to the chat's
Set goal / Start goal controls and offer a pasteable objective. Its application
tools do not create goals. Existing unfinished goals use Resume or Cancel before
a replacement, through the same UI owner.

Main Claude may report an external prerequisite through the bound structured
`vibe64.terminals.main-goal.block` action. The original shared native goal owner
retains the goal and reason, stops execution and disarms its checker before
ordinary chat. Block is distinct from human Pause; active continuation intent
remains recorded but startup recovery skips the blocked goal. Explicit Resume
reinstalls the objective. Running delegated work is not an external blocker.
No prose interpretation or second scheduler participates in this control.

Set and Resume preserve the same trusted actor CONTROL context as ordinary Send,
including automatic recovery's freshly authorized actor. The manager forwards it
to the admitted native request, allowing its later goal tools to recheck current
project/model access without requiring a separate chat message first.

Goal Set/Resume retains the original action request metadata for signed-in session
reauthorization and uses the host action identity (uid where present). A copied
user record alone is not browser authentication.

For an unfinished pinned goal, message dispatch and definite-rejection receipt
inspection compare the current pinned orchestrator, matching request preparation.
A deferred preference for the next goal does not invalidate this goal’s messages;
selection, actor, access and native activity checks still apply.


Blocked Claude goals expose Pause as well as Resume in the shared Goal control.
Explicit Pause uses the retained native goal owner and disables automatic
scheduling while preserving the objective. Model prose does not change this state.

## Passes

The Passes button in Main chat's composer row lists the improvement passes
Genesis offers for the session's source, each with its title, one-line
description, recommendation hint, `lastRun`, Genesis's committed record of
its last completed run in the project, `runs`, the runs Genesis offers for it
now, `sinceBase`, the request for the changes since a base commit and its deep
form (null when the pass can't run), and `unavailable` (`listGenesisPasses`, Genesis's `inspectPasses` for that
source and the session's connected copies, through `listSessionPasses`, contract `genesis.passes.v1`). The listing walks
the source to size each run, so `projectPasses.js` keeps it per source while the source's HEAD, its pass record files
and each connected copy's HEAD are unchanged, and reads that overlap share it; a session without a source, or whose
state can't be read, lists every time, and a failed listing is not kept. A pass's own last
step records its run with `genesis passes done <id>`; Vibe64 never writes that
record, and reads it only through Genesis's list;
a malformed record fails the list (`PASS_RECORD_INVALID`), and the Passes list
shows that error with Retry instead of an empty list.
Each run is Genesis's: an `id`, a `label` such as `Whole app` or `Since last
completed (abc1234, 42 commits)`, the `request` it sends and, on the `since-last`
run, the `commit` it starts from (the commit the pass's last completed run
started from, offered only while HEAD's history holds it). Genesis decides
which runs a pass has, what each covers and that only those requests record the
pass. The list (`Vibe64PassesMenu`, `groups`) is compact: the regular passes in the order
they run (Genesis's Master pass order, `order`, as Run runs them), then the passes it runs
only when named under **One-off passes**, by `passRunsOnlyWhenNamed`, never by title. One line per pass with a tick (a
one-off pass has its own Run instead), its
title, when it last completed and an info button that opens its description (and
why it can't run, or that it runs only when named); nothing on the line wraps.
Passes are selected as emails are: the tick or the line (`toggle`); a pass with no
run, or a one-off pass, can't be. The bar above the list keeps one line: its tick selects every pass
of Genesis's order when none is selected and clears the selection otherwise
(`toggleAll`), then `N selected` and Run. Run opens a dialog with two choices:
**Since it last ran**, the default, and **Read every file again**. One pass sends its
`since-last` run, or its `whole` run when it has none (it never completed, or
its last record names no commit in the app's history) or Read every file again is
chosen; the dialog says such a pass covers the full codebase (it never ran, or
Vibe64 can't tell what changed since it last ran), and with several names each
(`wholeApp` in `Vibe64PassesMenu.vue`). Which files the run reads is its
ledger's, from the pass's done commit (`runFrom` in `passLedgerStart.js`), not
the request's: a pass done before reads only its changes since then, unless the
person chose Read every file again, whose whole run carries a line
(`EVERY_FILE`, `passRunMessage` in `planPasses.js`, for one pass in
`explicitPass` and for several in `passesRunRequest`) that has the AI start each
ledger with `vibe64-helper pass start --every-file`, which counts from no
commit (`since: null`). The dialog has no option
of its own for a `deep` run and labels nothing Deep: it sends Genesis's
`since-last` and `whole` runs as Genesis gives them. `passRun` takes only
`whole` and `since-last` (`inputSchemas.js`, `RUN_SCOPES` in `planPasses.js`); any
other is refused unsent with **Choose Whole app or Since last completed.**
(`vibe64_assistant_routing_pass_run_invalid`). The Genesis serving the project decides which passes it can run: Vibe64's
own for every project, whatever `genesis-compiler` its source declares, which
runs every pass, and only for Genesis's own source repository that source. When
it cannot run one, that pass's `unavailable` says why and its `runs` are empty,
and the list's own `unavailable` says why when it runs none. The list shows that reason above the
passes, or under a pass when only that pass is missing; such a pass is never
suggested, and admission refuses a run of it sent with `genesisTask` with
Genesis's reason (`vibe64_assistant_routing_pass_unavailable`). A typed bare
Deslop or UI pass is Genesis's task over the agent's own changes and is not
refused this way.
The list's `master` is Genesis's whole Master pass entry (`projectPasses.js`:
its `passes` order, with its `runs` and `unavailable`), which Run sends when
every pass is selected (the running Master pass, above). Run
with several selected otherwise sends `passes` (the selected ids, in that order) and
`passRun` (`since-last` or `whole`) with a message such as **Run Security pass,
Data pass and Deslop since their last completed run.** (`seriesMessage` in
`useVibe64Passes.js`), one request of its own, refused unsent between a running
plan's turns (`vibe64_assistant_routing_<code>_plan_building`); a pass
that never completed reads the whole app for `since-last` (`passesRunRequest`). Nothing in the list marks a
pass done: the read carries no such field and no route records one. A plan's Pause and Resume are the next step's,
never the list's. During a goal the list says **A pass can't start during a
goal. Continue it above the message box, or cancel it in Goal, first.** The
person's message at a built plan while it is on, or their Resume of it paused,
starts its Review and Deslop as a request of its own on Senior (`planActionStep`). Several passes are never suggested.
The session's `passes` read adds each pass's `filesSince` (`countChangedFiles` in
`projectPasses.js`): the files that differ between its `since-last` run's
`commit` and HEAD (`git diff --name-only`), every file in HEAD (`git ls-tree -r`)
for a pass that never completed, and null for one with a `lastRun` but no
`since-last` run (a record with only a time, or a commit no longer in HEAD's
history), never a count guessed from its time; passes that count from the same
commit share one Git call. A Save folds a session's work into one commit (or one
more for each pass's record it holds), so commits said nothing of how much changed. The list shows `Last: <date and time> ·
<n> files changed since` (`lastRunLabel`; `runTime` and `counted` in
`useVibe64Passes.js`: the person's own clock and number format), `Last: <date and
time>` with no count, or `Never completed`. A run's button sends that run's
`request` verbatim with `genesisTask` set to the pass's id and `passRun` through
the ordinary Main chat send, so it shows as the person's message, Stop pauses
it, and admission refuses it while a turn runs or a goal is unfinished. Admission
accepts only a pass Genesis lists for the session's source and runs it as a
request of its own (refused between a running plan's turns, never joining it),
in its own Senior turn (a Custom chat's on its own model) with Genesis's
composed prompt for that task, Deslop and the UI pass included; a Genesis pass
makes and builds its own plan.

Vibe64 picks each pass's interval from Genesis's `recommend.when` hint
(`PASS_INTERVALS` in `projectPasses.js`: after-change 7 days and 20 changes,
periodic, and any hint it does not know, 21 days and 30 changes; a pass that
runs only when named has none and is never due). A pass's changes are its
`filesSince`, the full test suite's its `commitsSince` (`changes`, which
`readPasses` gives `passRecommendation`). A pass is due once its interval's days have passed since
its `lastRun` and its files changed since reach the interval's changes; a pass
that never completed needs only the files, counted over all of HEAD; a pass with
no count is never due. Of the passes
due, one that never completed comes first, then the most overdue for its interval,
with Genesis's order breaking ties; it heads the list with Run (its run since
its last completion when it has one, otherwise the full codebase: `scopeRun`), Later and
Dismiss, and is suggested above the composer too (`Vibe64PassSuggestion`), with the same Run, while the
chat is idle, has no draft and no goal. The project's `settings/pass-suggestions.json`
holds only the suggestion's state: Later snoozes it for seven days, and Dismiss
hides it until a `lastRun` later than the dismissal. The suggestion never
starts a pass itself. No pass ever runs
by itself: only a run's button and a typed request start one. A finished plan's
Review and Deslop sends Genesis's `sinceBase` requests for those two passes (the
changes since the after-plan base), which record neither pass: a completed plan
records only its pass ledger's pass (Pass ledgers above). Team members, whose messages wait for approval, get neither the list nor
suggestions.

The project's full test suite competes for that one suggestion under the
reserved id `full-test-suite` (it is not a Genesis pass): `readPasses` adds
`fullTestSuite: { lastPassedAt, commitsSince, snoozedUntil, dismissed }`, from
the project's `settings/full-test-suite.json` (`fullTestSuiteRecord.js`, written
by a plan's passing final check and by the check policy's `recordWholeRun` once
every Verification entry passed on one tree), and asks `passRecommendation` with
it as an after-change pass, so it is due after 7 days and 20 commits since its
last pass (20 commits in all with no recorded pass, and then first): its record
keeps only a time, so it counts commits (`countSessionCommits`), never files. Its
suggestion reads "The full test suite hasn't passed on this app for N days and M
commits. Run it?" (or "Vibe64 has no record of the full test suite passing on
this app. Run it? M commits so far."), and the list heads with "Full test suite
is due" when it is the suggestion, otherwise shows a "Full test suite" row (its
last pass, or "No passing run recorded") above the passes. Later and Dismiss
take the reserved id (Dismiss lasts until the suite passes again). Its Run
(`runFullTestSuite`) sends one Main chat request with `fullTestSuite: true`,
which admission answers as a request of its own on Senior with
`ASSISTANT_FULL_TEST_SUITE_MESSAGE` (each Verification entry once, every entry
even after one fails, the environment first, fix nothing, report each part; the
person's Run is their OK for a whole run), refused while the plan's suite runs
or wherever `wholeCheckRefusal` refuses a whole run, each refusal in words for the
person who pressed Run (never the AI's plan-check instruction).
