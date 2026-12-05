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

When Vibe64 is updated, restarted in order (a release, a rollback, a server
restart or a move) or crashes while the AI is working (even while your message
is still being sent to it), or the AI's engine stops (or stops the turn itself,
for example because the signed-in AI account changed) or its connection is lost,
Vibe64 resumes the turn by itself in the same conversation with the same AI
session, in Main chat, temporary chats and AI tasks, as the person who sent it.
It does not wait for anyone to open the chat. Its message to the AI starts with
a short Vibe64 note saying what interrupted it, and asks the AI to check the
state of what it was doing (files, Git, commands it started) before repeating
any step. The chat's history says so where the turn stopped, on your own clock;
the entry stays after a reload and every member of the session sees it.

An update or an orderly restart is planned: nothing went wrong, so the entry is
one green line, for example **Vibe64 was updated at 7:54 PM; this turn carried
on.** (**the goal carried on** for a goal). Anything else is told in red: what
happened and when, then whether Vibe64 resumed the turn or why not. A crash
names its cause, for example **Vibe64 crashed at 12:18: read ECONNRESET.**, and
the second line reads **Resumed after Vibe64 restarted at 12:18.** (or after the
engine stopping, the lost connection). After
a lost connection or an overloaded AI service it waits about 30 seconds first,
and the chat says **Vibe64 resumes this turn shortly**: choose **Continue** to
resume it now or **Cancel** to leave it. In Main chat, the next step above the
message box says what stopped and when Vibe64 continues it, such as **Vibe64
continues it at 13:35.**, with **Continue** to resume it now and **Stop** to
leave it. A message that may have reached the AI
is never sent twice: when Vibe64 cannot confirm it arrived, the entry says so and
**Retry** checks its receipt.

Planned restarts never stop a turn, however close together. Unexpected ends
do: when the same turn ends unexpectedly a third time in a row (each within 10
minutes of being resumed), Vibe64 stops instead of resuming it in a loop: the
entry reads **Not resumed: stopped: Vibe64 stopped unexpectedly three times in a
row while it ran.** (or names the engine, the connection or the overloaded
service) and **Continue** tries again. Only a turn that Vibe64 is stopped and
started again 10 times in a row, each within 10 minutes, stops too. A turn you
stopped, or one that had finished, is never resumed, except a turn a host's
planned restart notice told that ended before the restart: it goes on after the
restart, once (see [Planned restarts](planned-restarts.md)). When the AI
account stops a turn while it runs (it was signed out, or switched to an account
you can't use yet), the entry reads **Not resumed yet:** and says what to do in
**AI Accounts**: once an account you can use is set there, Vibe64 continues the
turn by itself, once, whatever it was doing (a plan's step, a request or a
temporary chat), and the entry after it reads **Resumed after …, with the AI
account connected now.** It does not matter which comes first: when you set the
account again while the turn is still running, the turn continues by itself as
soon as it stops, and no **Not resumed yet** entry appears. When the AI says it
isn't signed in although **AI Accounts** shows the account connected, Vibe64
continues the turn once by itself; if the AI refuses again straight away, the
entry reads **Not resumed yet: the AI still says it isn't signed in, although AI
Accounts shows the account connected.** Sign in to that account again in **AI
Accounts** (Vibe64 then continues the turn), or choose **Continue** to try now.
It is never resumed over and over. A plan's next step that the account refuses
before it starts (its Review and Deslop, say) waits the same way and starts by itself
once an account you can use is set (see [Auto workflow](auto-workflow.md)). In
Main chat, the next step above the message
box says meanwhile what waits, such as **Waits for an AI account: Review and Deslop**
and **It continues by itself once an AI account you can use is set in AI
Accounts.**, with **Stop** to keep it from continuing (the chat's own **Go to AI
Accounts** takes you there). If the account can be used again but the turn
hasn't continued, the card says **Stopped at 13:32: Review and Deslop** and **The AI

account can be used again.**, with **Continue**. A Main chat goal the account
stopped continues the same way (see [Coding agent goals](coding-agent-goals.md)). A chat that was idle when
the account changed is not continued, even with a plan waiting, and neither is a
turn you stopped or a goal you paused, stopped or cancelled.
When Vibe64 cannot resume a chat's turn at all after a restart
(for example because the person who sent it can no longer use the project), it
tries again a few times over about 12 minutes and then stops: the entry reads
**Not resumed:** with the reason, then **Choose Continue to try again.**, and
later restarts leave it alone until someone chooses **Continue** (in Main chat,
above the message box) or sends a new message.

When the AI account reaches its usage limit (Claude's session, weekly or
model limit, Codex's usage limit, or a provider's quota) and the AI says when
it resets, the entry says so on your clock, for example **The AI account
reached its usage limit at 22:39: You've hit your session limit.** then **The
limit resets at 23:30; Vibe64 resumes it then.** (with the day, such as **Dec
4, 16:00**, for a limit that resets days later). Vibe64 continues the turn by
itself about a minute after the reset, also after a server restart, and the
next step above the message box reads **Waits for the usage limit: …** and
**Vibe64 continues it at 23:31, once the limit resets.**, with **Continue** to
try sooner and **Stop** to leave it. A Continue while the limit holds only
meets the limit again: Claude can't compact a long conversation while its
account refuses requests, so it may answer **Prompt is too long**, and the
entry then names the limit and its reset, not a context error, and the turn
still continues after the reset. When the AI names no reset (out of credit, a
spend cap), the entry says **Not resumed: choose Continue, or send a message,
once the limit resets.** A goal resumes the same way, under the same rule (see
[Coding agent goals](coding-agent-goals.md)). In Main chat a Codex turn may also
read **Codex was interrupted by a Vibe64 restart before it could finish**; the
entry after it says what Vibe64 did. While a resumed turn runs, Save and
Update wait for the AI as for any other turn; once a turn has stopped, nothing
shows it as still working. Colleague can explain an entry and use **Continue**
for you when you ask.

For an operator investigation, each start of Vibe64 logs its recovery as
warnings, which production keeps: `vibe64.turn_resume.recovery_started` and
`vibe64.agent_goal.recovery_started` with the projects checked, one
`recovery_outcome` line per turn or goal (resumed, stopped by the loop rule,
stopped because no attempt could continue it, or skipped and why), `vibe64.turn_resume.resumed`,
`vibe64.turn_resume.stopped_by_loop_rule` or `vibe64.turn_resume.skipped` for
each Main and temporary chat turn (`vibe64.turn_resume.waiting_for_account` for
one its AI account stopped, `vibe64.agent_goal.waiting_for_account` for such a
goal, and `vibe64.turn_resume.account_set` when an account set continues either),
and `recovery_finished` with the totals and
each session it skipped with why (`skipped`: its project, session, chat when it
names one, and `reason`, such as `nothing-working`, `session-not-open`,
`stopped-by-person` or, for goals, `no-active-goal` or `waiting-for-account`). A
crash's record counts the turns it interrupted that Vibe64 resumed. A chat turn
or a goal that no attempt after a restart could continue logs
`vibe64.turn_resume.recovery_stopped` or `vibe64.agent_goal.recovery_stopped`
once.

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
