# Chat availability and assistant activity

This continues [Create and switch sessions](sessions.md): which chat modes you can use, what a session tab's
activity dot and the chat's status lines mean while the assistant works, and how to reconnect a chat.

## Chat availability

The chat checks which modes you can use and shows the effective assistant or an
actionable connection message. Modes that run on the owner's AI are not listed
for team members. These lightweight
checks do not start a model or download its repeated execution plan. Opening
**Chat mode** still shows the available choices; access is checked again when
work is sent. Colleague can explain an unavailable mode, but cannot grant access.
The owner's Colleague can change Main chat's mode on request; a team member's
cannot, outside their own lesson (see [Main chat approvals](main-chat-approvals.md)).

## Understand assistant activity

The dot beside a session tab pulses while that session reports active assistant
work, including when you are viewing another session. It stops when that work
finishes; you do not need to select the session to see the change. This also
works immediately after opening the project, before you have visited that
session. If its activity cannot be read, the dot does not claim it is working.
While the dot pulses, that tab's green **All work is saved** tick turns grey,
because the assistant can still change files; see
[Review, Save and work with GitHub](github-work.md).

The dot is busy too while the session waits on background commands with no AI
turn running, such as a plan's full test suite (see [The plan's final
check](full-test-suite.md)): the tab's tooltip then reads **Waiting on
background commands** instead of **Working**, and screen readers hear it in the
tab's name. With animations off (your system's reduced motion setting), a busy
dot doesn't pulse: it shows as a still ring, so it never looks like an idle
one. The chat's working line reads **Still working · waiting on background
commands…**, with what it waits on when Vibe64 knows (**the full test suite,
part 2 of 9**), the same words it uses when an AI turn waits on commands it
started. An idle project isn't closed while a session's full test suite runs.

A session that waits for you, with nothing of it running, shows an amber
exclamation mark in place of its dot: its plan waits for you, still on, until
your next message carries it on (its final check failed or couldn't run, 2
turns went by without progress, you pressed **Stop**, the AI asked you
something or waits for something outside the chat), or its AI waits for your
reply. A plan you paused doesn't need you, and shows no mark. The tab's
tooltip then reads **Needs you** as its status and, for a waiting plan,
**Waits for** with the plan's line, such as **Waiting for you: the final check
couldn't run** or **Waiting for you: 2 turns without progress** (a final
check's wait is explained by the AI in the chat). Screen readers hear the tab's
short name (its title, its work and **needs you**) and what it waits for as its
description. The mark changes as soon as the plan waits, also
for a session you are not viewing. A session whose AI asked a question may
show it only once the project's session list is read again, such as when its
turn ends.

**Loading assistant…** means the initial assistant connection is being prepared,
including after you select a different assistant. It ends once the assistant is
ready, also when preparing it took a few seconds or a Save is running in the
session: a Save never holds it back. Checking an already healthy
connection keeps its current activity visible. A failed check or disconnected
browser shows recovery information and, when available, **Retry**.
Switching back to a loaded session reveals its existing chat without reloading
history or checking the assistant again. Hidden chats continue receiving live
updates, including changes to AI access and configuration. An empty set of tabs
does not prove that background work stopped. Colleague should inspect the exact
session before reporting its state. Returning after a real
connection loss can still require recovery. Known repository state is also reused;
explicit Refresh and checks for changes made outside Vibe64 remain available.
Opening a session also checks your AI access. Sending waits for that result;
the pending check does not itself mean the connection is unavailable. A confirmed
unavailable connection or access error is shown after the check returns.
When the session's AI account is not connected, the chat names it as AI
Accounts does, for example **Claude isn't connected. Reconnect it in AI
Accounts or choose another model. Your draft is kept.** Other accounts read
**Codex (OpenAI)**, **DeepSeek**, **GLM · Coding Plan**, or an OpenCode
connection's own name such as **OpenAI**. When Vibe64 cannot tell which account
is missing, for example a removed OpenCode connection to a provider it does not
know by name, or an OpenCode key whose chosen model is not enabled, the chat
shows **The selected AI connection is unavailable. Your draft is kept.**
**Go to AI Accounts**
opens AI Accounts in Account settings to reconnect it; to switch instead, choose
another model in **Models**. Nothing is sent until the chat can reach a connected AI. Desktop
and phone show the same notice; Colleague can explain it, but signing in
remains your step.
If chat stays on gray loading rows while the application Preview still works,
use **Reconnect** or **Retry connection** when shown, then reload the browser tab
if it remains stuck. Report the selected session and any failed chat/access
request status when asking for help; do not share cookies or tokens. Colleague can identify the
selected session and explain recovery, but cannot read the browser console.

**Sending to assistant…** covers delivery of your message. With Claude,
**Assistant is working…** replaces it as soon as Claude starts the turn, before
its first reply arrives; the composer is not left without a status in between.
**Assistant is working…** means the turn is active. Its animated dots require
the provider to report a live reasoning phase. Tool use and waiting between
provider events can keep the turn active without animating those dots. Reasoning
summaries may arrive late in a response; absent dots alone do not prove a stall.
Reduced-motion preferences also disable the animation.

With Claude, **Still working · waiting on 2 background tasks…** (Main, with
the number running) means Claude has posted its answer, but commands it started
in the background are still running. The answer above is complete and readable.
The turn stays active until that command finishes or times out, and Claude may
then add a short follow-up reply after the answer; earlier replies stay visible.
Temporary chats and an AI task's Chat say **Still working · waiting on background
commands…**, without the number.

If Main chat's Claude turn waits only on background tasks, and for 10 minutes
nothing happened in the chat and no task started, ended, changed its status or
reported progress, Vibe64 wakes the AI once with a note of its own (never your
words): each task by id and description, how long it has been quiet, and its
last output line. A background command's line comes from its own output; a
helper agent's is the summary of its last progress. A task seen working whose
progress carried no line says **none shown in its progress**, and one with
nothing seen at all says **no output yet**. It asks whether each still works or
waits on something that never started, to stop what can no longer finish, and,
if it keeps waiting, to say for what and until when. A helper agent that is
working reports progress, so it is normally not woken; a helper busy in one
long step sends no progress meanwhile, so it can be. A background command
reports no progress, so a long one can get this note, at most once a quiet
stretch. The working line then reads **Still working · waiting on 1 background
task, quiet for 12 min…**, and keeps saying so until the stretch ends. Anything
the chat shows, from you or the AI, or a change in the tasks, starts a new
quiet stretch; Vibe64's own note does not, and neither does the AI's reply to
it, so a stretch gets one note at most. A message, or a task's progress, that
arrives while the AI answers the note ends the wait instead: the turn is
working, so nothing counts down meanwhile, and the next wait starts afresh when
the turn goes back to waiting. This watches Claude's turns only; Codex and
OpenCode turns get no such note.

In Main, while the AI runs anything in the background, whether its answer is
written or it still works, a running-person icon shows right of the tests icon
(beside the plan line's buttons, or among the message box's icons), with the
number running on it. Pressing it opens **Background tasks** over the chat, just
above the message box, without moving the chat; pressing it again, its **Close**
button, Escape or a press in the chat above it closes it. The list shows up to ten
tasks (fewer when the window is short), then scrolls in place. Each
has a terminal icon for a command or a robot icon for a helper agent, the AI's
one-line reason for it (hover, long-press or focus a cut one to read all of it),
how long it has run, and its own **Stop**. The working line keeps its one line,
and the list closes by itself when the last task ends. **Stop** on an item ends
only that item: it reads **Stopping…** until the item goes, and the turn and the
other items run on, still listed. If the AI refuses, the reason shows under the item,
marked as an error, and you can press **Stop** again; the reason stays until a stop works. If an item is still listed
15 seconds after the AI accepted its stop, Stop comes back with **The AI didn't
stop it. Try again or stop the whole turn.** Screen readers hear **Stopping**
with the item's name when the stop is accepted, **Stopped** when the item goes,
or the reason it did not stop; they also hear each task that ends on its own, and
**All background tasks finished.** as the list closes. Claude lists its commands and helpers, and Codex
its commands (by the command itself) while its turn works. An AI that reports a
count but no list shows the icon with that count, or without a number when it
gives none, and opening it says **This AI doesn't list its background tasks.**, with no Stop
for an item. OpenCode runs nothing in the
background, so it never shows the list. Colleague can explain the list; stopping
an item is the person's own action.

In Main, the turn's **Stop** ends Claude's turn as Esc does in Claude Code and keeps Claude
running, so its background commands and agents run on: the chat stops showing
them as work, and when one reports back Claude answers it in a reply of its own.
Your next message goes to the same Claude. Pausing a goal or a Vibe64 restart
ends that background work. In a temporary chat or an AI task's Chat, **Stop**
also ends the background command, so press it there if you do not need it.

Colleague can explain these states. It should verify current session activity
through its available read operations before claiming that work has stopped.

## Reconnect a chat

If the conversation shows **Conversation subscription failed.**, choose
**Reload chat** to reconnect to the same session. This reads its saved history
and restores updates without sending your draft or repeating an earlier request.
Standalone Vibe64 supports this through the local editor for its selected project;
it does not require a separate login. Keep using the editor's localhost
address. If the error persists, report the project, session and exact error.
On phones, open the chat pane to find the same control. Colleague can explain
recovery and open the session; the person selects **Reload chat**.
