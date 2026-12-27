# Recover coding-agent connections and delivery

Use these steps for Main chat, temporary chats and AI tasks' Chat. Keep the original request
and inspect its delivery before retrying. For ordinary controls, see
[Coding agents](coding-agents.md).

OpenCode can receive a message before Vibe64 finishes saving it. An early reply
does not confirm that the message was saved. If saving fails, keep the same
request and use **Retry** to check its receipt. Ask the operator
to restore storage if needed, or resolve the reported **Stop** failure first;
neither recovery repeats the prompt.
After OpenCode restarts, opening a conversation can take longer while its working
directory is prepared. Wait for preparation to finish before using the chat.
If preparation fails, resolve the reported error and retry; the saved conversation
is retained and preparation does not send a message. Colleague can explain the
error; an installation problem requires the workspace operator.

In Main chat, a message whose answer is lost on the way (a dropped connection,
or the hosted editor's front end giving up after a minute) stays pending with
**Checking whether the editor received this message** while Vibe64 checks its
delivery by itself. It becomes sent once it is confirmed; if Vibe64 cannot
confirm it, the message says so in words and **Retry** checks its receipt
before sending it again. Reloading the page while a message is on its way does
the same: the message stays pending, shows what it waits for, and is never
sent twice.

## When a turn is interrupted

A chat's turn (Main chat or a temporary chat) that ends without finishing, and
without you stopping it, does one of two things.

**After an update or an orderly restart** (a release, a rollback, a server
restart or a move) Vibe64 keeps where the work was: it resumes the turn by
itself, once, in the same conversation with the same AI session, as the person
who sent it, even while your message was still being sent. It does not wait for
anyone to open the chat. Its message to the AI starts with a short Vibe64 note
saying what interrupted it (after a planned restart, what the restart stopped)
and asks the AI to check the state of what it was doing (files, Git, commands
it started) before repeating any step. When the turn had Claude helper agents running,
the note names each by its id and description (**These helpers were running:
a1b2c3 (Read batch 7), …**) and tells the AI to resume each by its id rather
than starting it again; with none, it says
nothing of helpers. Nothing went wrong, so the chat's history
shows one green line, for example **Vibe64 was updated at 7:54 PM; this turn
carried on.** A plan whose final check was running runs its whole check again
instead. If the resume can't be sent (for example the AI account can't be used
now), the turn stops, saying why: **Vibe64 could not resume this turn after the
restart: … Send a message to go on.** (a plan's turn leaves its plan waiting
for you, and your next message carries it on). A message you send as Vibe64 comes
back, before the turn is resumed, takes the resumed turn's place: the AI answers
it, and a plan goes on from that turn, with nothing stopped and your message
never marked failed.

**After the signed-in AI account changed** (another account signed in while
the turn ran, so the AI's engine stopped it) Vibe64 resumes the turn by itself
in the same way, on the account connected now, with no message needed: a plain
request as itself, a pass's turn at its run's step, a plan's turn as the plan's
step. Its red entry reads **The AI account changed at 4:18 PM, which stopped
this turn.**, then **Resumed after the AI account changed at 4:18 PM.** It is
resumed once for each request: if another account change cuts the resumed turn,
it stops as below (**Not resumed.**; a plan waits for you with **the AI account
changed**).

**Anything else stops the turn**, and nothing starts it again by itself: a
crash, the AI's engine stopping (or stopping the turn itself with a reason of
its own), a lost connection, an overloaded AI
service, an AI account that was signed out, a usage limit, or an error the AI
reported. The chat's history shows a red entry, on your own clock: what
happened and when, for example **Vibe64 crashed at 12:18: read ECONNRESET.** or
**The connection to the AI was lost at 13:32.**, then **Not resumed.** (**Not
resumed: sign in to the AI account again in AI Accounts.** after a sign-out;
at a usage limit, **Not resumed yet: Vibe64 resumes it when the limit resets at
4:00 PM, or once the AI account changes.**, see below). The
entry stays after a reload and every member of the session sees it. A request
that asked only for a reply ended: in Main chat the next step above the message
box says **Stopped before it finished.** with the same reason in one plain
sentence, ending **Send a message to go on.**, and no button. A plan's turn
leaves the plan waiting for you, still on, as **Stop** does: its card reads
**Waiting for you:** with what stopped the turn (such as **the AI engine
stopped**), with **Retry** and
**Pause**, and your next message carries the plan on. A plan is never left
working with nothing running and nothing on its way (see [Plan
steps](plan-steps.md)).

The one exception is a pass's turn (a Genesis pass or a Master pass) that
Vibe64's side cut: Vibe64 lost the AI engine's events (a lost connection) or
the engine's process stopped unexpectedly. Vibe64 resumes that turn by itself,
once for the step the pass is at, and the red entry ends **Resumed after the
connection to the AI was lost at 13:32.** (or **after the AI engine
stopped**); cut the same way again at the same step, it reads **Not resumed.**
as above (see [When the AI engine stops during a
pass](passes.md#when-the-ai-engine-stops-during-a-pass)).

A turn the AI account's **usage limit** cut is the other exception: Vibe64
resumes it by itself, once, as soon as either happens:
- the AI account its chat uses changes: another account signed in, a new API
  key saved, or the workspace switched to another provider account in **AI
  Accounts**;
- the limit's reset time, when the AI named one (such as **resets 4pm (UTC)**),
  has passed (Vibe64 waits a minute past it).

No message is needed and nobody has to open the chat. The resume goes on as
the turn was: a plain request as itself, a pass's turn at its run's step, a
plan's turn as the plan's step (the plan's **Waiting for you:** card goes back
to working). The red entry's second line becomes **Resumed after the usage
limit reset.** or **Resumed with the AI account connected now.** It is never
resumed while another turn runs in that chat (that turn's end resumes it), never
after your own message already carried the work on, never after you stopped it
or paused its plan, and only once, whichever editor or restart notices it first.
If the limit cuts it again, it waits for the next account change or reset. The
next step above the message box says **Vibe64 resumes it once the limit resets
or the AI account changes, or send a message to go on now.**: you can always
send a message instead of waiting.

Going on is always yours otherwise: your next message goes on (a waiting plan's next
turn answers it first, then carries the plan on), and the AI reads the conversation, the red entry included. Setting an
AI account in **AI Accounts** or the connection coming back starts nothing else
by itself. If the AI account still can't be used when
you send, nothing is sent and the message says why; send it again once the
account can be used. While the AI's usage limit holds, Claude can't compact
a long conversation, so it may answer **Prompt is too long**: the entry then
names the usage limit, not a context error. A message that may have reached the
AI is never sent twice: when Vibe64 cannot confirm it arrived, the next step
says so and **Check delivery** asks again without sending it twice.

A message of yours left **Delivery could not be confirmed** never greys out
**Send** once the turn has ended, even when its own words are back in the
message box. Pressing **Send** first asks the AI whether it got that message,
never sending it twice:
- If the AI got it, it shows as delivered, and anything new you typed is sent.
- If the AI provably never got it, it is sent again, once.
- Only when the AI's receipt still can't tell does Send hold your message, and
  it says why beside the message box: **Retry** on that message checks again,
  and **Cancel** drops it.

This works the same for every AI a session uses.

A turn you stopped, or one that had finished, is never resumed. When Vibe64
cannot settle a chat's turn after a restart at all (for example because the
person who sent it can no longer use the project), it stops it at once: the
entry reads **Not resumed:** with the reason, the request ends (a plan's waits
for you), and later restarts leave it alone until someone sends a new
message. A Main chat goal
and an AI task keep their own recovery (see [Coding agent
goals](coding-agent-goals.md)). In Main chat a Codex turn may also read **Codex
was interrupted by a Vibe64 restart before it could finish**; the entry after it
says what Vibe64 did. While a resumed turn runs, Save and Update wait for the AI
as for any other turn; once a turn has stopped, nothing shows it as still
working. Colleague can explain an entry and send the next message for you when
you ask; a message Colleague sends is a request of its own, and never carries a
waiting plan on: your own message does.

For an operator investigation, each start of Vibe64 checks once for the turns the
previous server was running and logs it as warnings, which production keeps:
`vibe64.turn_resume.recovery_started` and `vibe64.agent_goal.recovery_started`
with the projects checked, one `recovery_outcome` line per turn or goal
(resumed, stopped, or skipped and why), `vibe64.turn_resume.resumed`,
`vibe64.turn_resume.stopped` (with its `reason`, the interruption's cause) or
`vibe64.turn_resume.skipped` for each Main and temporary chat turn
(`vibe64.agent_goal.waiting_for_account` for a goal its AI account stopped, and
`vibe64.turn_resume.account_set` when an account set continues it;
`vibe64.turn_resume.limit_resumed`, with `reason` `account-changed` or
`limit-reset`, when a turn the usage limit cut is resumed), and
`recovery_finished` with the totals and each session it skipped with why
(`skipped`: its project, session, chat when it names one, and `reason`, such as
`nothing-working`, `session-not-open` or, for goals, `no-active-goal` or
`waiting-for-account`). A crash's record counts the turns it interrupted that
Vibe64 resumed (after a crash, none). A chat turn or a goal that no attempt after
a restart could continue logs `vibe64.turn_resume.recovery_stopped` or
`vibe64.agent_goal.recovery_stopped` once.

## A message that was not confirmed

These steps cover a Main chat message whose delivery Vibe64 has not confirmed. For
sending, steering and stopping, see [Coding agents](coding-agents.md).

An unconfirmed message shows small red error text, **Retry** and **Cancel**
inside its own bubble. The notice belongs to
those exact words; it does not describe the previous assistant reply. The layout
is the same on desktop and phones.

A message rejected before sending, including text beyond the input limit, stays
failed with its original error. Use **Edit** to shorten it or **Cancel** to remove
that rejected attempt. Cancel does not send the message, remove accepted history,
or bring the failed bubble back after a reload. These controls work the same
after a reload or reconnect. A lost delivery acknowledgement
still requires checking the exact request; it is not treated as a rejection.

If **Retry** reports that delivery is still unknown, the old message
remains visible with **Retry** and **Cancel**. It is never resent: each **Retry**
only checks whether the AI received it. While it stays unconfirmed, a different
message you **Send** to that chat is not sent either. Its bubble shows that it
was not sent and names the way out: **Retry** the earlier message to check it
again, or **Cancel** it, then send your new message again. **Cancel** gives the
earlier message up for good (it never comes back as a draft), stops any turn it
may have started, and frees the chat at once. Choosing another AI also works
while a message is unconfirmed.

When the AI can prove that the earlier message never arrived, it counts as not
sent: **Retry** sends it once, and newer messages go through without Cancel.
Claude proves this when its work has settled without the message in its
history. In Main chat, OpenCode proves it when the message is missing from the
conversation's history and the OpenCode server that could have received it has stopped, for
example after it was restarted; while that same server keeps running, or after
Vibe64 itself restarted, the delivery stays unknown and **Cancel** is the way
out. Active or unresolved server work still blocks continuation. Checking again
reports the latest result rather than keeping an earlier connection error.
Colleague can explain recovery; sending a new message, checking delivery or
cancelling remains your explicit action.

Claude cold startup can wait up to 90 seconds for its initialization handshake
while managed startup probes finish. **Pending** means the message has not yet
been acknowledged. Keep the bubble in place; use its **Retry** action after a
failure rather than sending another copy. Stop and other normal controls retain
their existing deadlines.

For a slow Claude start, an operator can inspect the private startup diagnostic.
A successful start taking over five seconds records one warning with total time,
time until the managed process stream was ready, and time spent initializing
Claude afterward. This separates process launch from native initialization;
the timing record contains no prompt, credentials or native output. A warning
does not mean delivery failed: the message's acknowledgement remains authoritative.

If Claude rejects an input before writing it to the native process, its retained
request becomes retryable after delivery inspection. Use **Retry** on that exact
message. An uncertain acknowledgement still uses **Retry delivery check** first;
that action checks the existing receipt and does not submit a duplicate.

## Other recovery
A turn that finishes while Vibe64 is stopping keeps its reply, and its recovery
snapshot is likewise saved once Vibe64 runs again. When the AI's own saved
history holds that reply, the turn reads as finished: it is not resumed and gets
no red entry. A Claude or OpenCode turn whose reply is not in that history reads
as interrupted by the restart and is resumed as above; a Claude turn shows
**Claude was interrupted when Vibe64 disconnected.**
When Claude or OpenCode reports a model or execution failure, read the reported
conversation status and check any reply before deciding whether to send another
request. Reply text by itself does not prove that the turn completed successfully.
If the conversation reports **Claude stopped unexpectedly**, its Claude process
ended without anyone stopping it, and its subagents' running commands were
cancelled. The message names the recorded cause: **process/thread limit
reached** means the server refused Claude more processes or threads, while a
signal or exit code is reported otherwise. The saved conversation is retained.
Send a message, or choose **Continue** above the message box for a goal, to continue; repeated stops with a
limit cause require the workspace operator. Colleague can explain the reported
cause; changing limits is an operator task.
If cleanup cannot be confirmed, the conversation reports the problem before
starting replacement work. This also applies when startup failed before a reply
appeared. While Claude is starting, **Stop** joins that process's existing
cleanup. Its execution is recorded once; waiting for initialization does not
disable Stop. Restore the execution service and use **Stop** again. Wait for
Stop to succeed before starting replacement work; do not resubmit an uncertain
request to work around that failure. Closing the project with **Close** also
retries its pending cleanup and reports a failure if exit is still unconfirmed;
do not treat a failed Close as successful cleanup.

If chat reports **Claude Code account status could not be checked**, read the
reported cause. A permission, startup or timeout failure does not mean you signed
out. Ask the workspace operator to repair the Claude installation or execution
service, then refresh readiness in **AI Accounts** and retry the original request.
Colleague can explain and recheck readiness; installation repair requires the
operator. Only an actual signed-out status asks you to sign in again.
Reconnecting cancels older model-list and usage checks. If one reports that it
was cancelled for reconnection, refresh after reconnection completes.
While Claude is working, automatic status checks keep its current instructions.
Changed project guidance applies when it is idle; checking status does not require
stopping a turn. If a connection error remains after the operator repairs it,
select **Retry connection**, then check delivery before retrying your message.
Colleague can explain this recovery on desktop and mobile.

Claude can continue automatically when a background task reports back. The
working indicator and **Stop** remain available for that work, even after an
earlier answer. Sending guidance while only background work remains starts the
next native instruction without waiting for the finished main reply to stop.
These controls behave the same on desktop and mobile. Colleague can explain the
state and perform supported Stop or Send actions when you ask.
If Claude disconnects and cleanup cannot yet be confirmed, the chat shows
**Assistant stop not yet confirmed** instead of claiming it is working.
Restore the execution service and retry **Stop**. An unexpected parent-process
exit is detected even if a child still holds the output connection open.

The first send after a restart can remain **Pending** while Claude starts.
Startup improvements do not eliminate provider initialization time.
Wait for delivery to settle; if the request becomes uncertain,
use its existing **Retry** receipt check instead of submitting another copy.

For an operator investigation, retain the request time and session identity.
Server events named `vibe64.claude.startup` report startup stages and failures;
`vibe64.claude.lifecycle` reports activity, task counts and steering results.
They correlate conversation, turn and execution IDs without recording prompts,
responses or task descriptions. Startup failure diagnostics retain bounded,
redacted native stderr. Colleague does not have raw server-log access.
The session's own [timeline](session-timeline.md) (`npx vibe64 timeline <session id>`)
lists its turns, cancels and stops with their reasons, engine processes and
browser connections in order, without message text.

For interrupted renewal, an accepted prompt is not repeated automatically.
Recovery requires a confirmed completed turn; partial text alone is insufficient.
If completion cannot be confirmed, use the reported manual handover recovery.
Claude tool progress remains commentary even when its text and tool call arrive
separately; the final answer is saved when its message completes.

If Codex reports lost observation, wait for it to confirm that work stopped.
A failed application-tool call can also require confirmed native cleanup.
Changing the model does not clear that responsibility; finish **Stop** before
sending more work, and inspect the retained reply or error before retrying.
If Stop cannot be confirmed, restore the connection and select **Stop** again;
the same conversation retains its cleanup responsibility. Checking or reopening
the conversation does not resend the request. A recovered reply appears in its
original chat; read it before deciding whether to repeat a message. Use **Send** when
you intend to continue. Colleague can explain the reported state; continuing or
stopping work still needs your instruction. These steps apply on desktop and
compact screens.
Changing Codex models keeps saved history. Earlier incompatible tool calls are
context, not new work. A compaction error does not undo saved file changes.
Colleague can explain the notice; retrying or changing models still needs your
instruction.
When OpenCode's shared service fails, other affected conversations can also stop.
Inspect their status and existing work before selecting **Send** again; recovery
does not automatically repeat their requests. An ordinary conversation close
keeps the shared service available to its other conversations. Colleague and
project chat share this service: closing either one leaves the other available.
If recovery has to stop the shared service, inspect both chats before retrying.
A failed OpenCode **Stop** leaves the current turn available for another **Stop**
attempt. After Stop succeeds, **Send** starts the next turn in the same conversation.
The same Stop and retry rules apply to temporary chats and in an AI task's Chat.
Genesis failing or not answering does not stop OpenCode: the project's Genesis
hook adds nothing, and the conversation goes on with Vibe64's own guidance.
If OpenCode still reports **Project guidance could not load**, its project instructions
were unavailable; this is not confirmation that your API key failed. Ask the
installation owner to check the installed Genesis runtime and project hook. Once
that prerequisite is repaired and the conversation is ready, enter a new message
in the same conversation and select **Send**. The failed message remains in its
history; its composer draft is not retained. Colleague can explain the notice,
but repairing the installed runtime requires the installation owner.
The same recovery applies on desktop and mobile.
Genesis never fails a conversation for an oversized host session
contribution: from the release after 1.10.27 it takes up to 32 KiB, and cuts a
larger one after its last whole line that fits, keeping its own project
guidance whole. The editor's log then names the size
(`vibe64.agent_guidance.host_guidance_cut`); give that line to the
installation owner, who shortens the host guidance. Colleague can explain it.
A message in a temporary chat or an AI task's Chat may appear before the assistant confirms receiving it.
If it still shows **Retry**, use that control and keep the same request;
its visible bubble alone is not confirmation. An unavailable receipt stays
unconfirmed and keeps its files and any newer composer draft. Checking does not
submit another native turn. Colleague can explain the reported state; a new
request still needs your instruction.


## Command access after a connection change

If command access reports **Managed assistant control health could not be verified**,
retry the assistant connection. A slow check retains existing command credentials;
it does not replace the listener merely because the check timed out. No rejected
command is automatically repeated.

If an assistant reports **Vibe64 session command identity is invalid**, reconnect
the affected assistant before retrying its command. When only a child agent is
blocked, ask its parent to replace that child with a handover of its unfinished
work. Keep the original files and saved conversation. Repeating the same rejected
command does not refresh that child's credentials. Colleague can explain the
error; it cannot replace coding-agent credentials or disable their checks.
