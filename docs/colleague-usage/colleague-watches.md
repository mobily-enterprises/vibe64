# Colleague watches and operations

Ask Colleague to watch work or inspect a recorded operation. Watching does not
authorize more coding work. For chat controls and assignments, see
[Talk with Colleague](colleague.md). Another agent can use the same watches
through Vibe64's MCP server: see
[Drive Vibe64 from another agent (MCP)](drive-vibe64-from-another-agent.md).

Ask “Tell me when that agent replies, even while it keeps working” to request a
response watch. Colleague can watch the exact Main chat, temporary chat or AI task conversation and
report its next completed message, including a progress reply during an active
goal. Partial words, thinking and tool output do not trigger it. A reply does not
mean the task is done: Colleague reports what the agent actually said and whether
work continues. Ask for an ongoing watch to receive later responses too; a
one-shot watch ends after its first delivered report. Ask “Tell me when the work
finishes” for a completion watch instead. A session waiting on background
commands (such as its plan's full test suite) is still working: a completion
watch, and a reply to a task Colleague handed to that session, wait until it
ends. Watching starts only on your request,
checks your current project access and does not stop or resend the coding work.

Colleague can also watch more than conversations, wherever your Vibe64 offers
it, for example a project's releases from its **Packages** page: ask “Tell me
when my release is published”, “Tell me if the release fails” or “Tell me if anything
changes in that release”. Ask Colleague what it can watch here; it lists what
this installation offers. A watch whose condition already holds reports at
once. Every reading checks your current access to
that project; a watch only reports and never publishes, restarts or changes
anything.

Use the eye-and-count **Watches and assignments** button beside Previous
conversations to inspect ongoing work. It opens a separate view; nothing is
listed below chat. **Resume** restarts a paused watch, and **Cancel** removes its
watch without stopping the agent. Close this view to return to the same chat and
draft. On phone, use **Close watches and assignments** in its header. Ask
Colleague to list, cancel or resume watches if you prefer.
You can keep up to 16 watches at a time in each Colleague conversation,
conversation and state watches together: your Develop conversation has its own
16, and so does each lesson's teacher. Paused watches, and watches that have fired but not yet reported,
count toward the limit; finished and cancelled ones do not. A 17th is refused
with “Cancel an existing watch before adding another; up to 16 can be
retained.” Press **Cancel** on a watch you no longer need (or ask Colleague to
cancel it), then ask again.

Colleague never watches lessons or decides steps. In the Learning environment
your own step actions (an answer, **Done**, or an automatic check from your App
press or a code step's **Check now**) record step results directly; see
[The Learning environment (L)](learning-environment.md). In Learn mode your
teacher can watch your lesson's practice project for you (its agent, or its
releases where offered) and nothing else; that watch ends with the lesson
attempt. Watches in Develop stay in Develop's conversation.

You can ask “Which projects do I have?” from any page, including AI Accounts;
no open project is required. Colleague checks the projects available to you.
A completed or attempted application action also appears under **Operations**
beside Previous conversations. Open it to see Vibe64's recorded state—executing,
completed, failed or unknown—and the saved project/session/conversation target.
**Open target** uses the normal project and chat navigation without rerunning the
action. **Prepare retry** writes a cautious follow-up into your draft after a
verified failure; review it and press **Send** yourself. It does not replay the
action when clicked. For an unknown outcome, use **Prepare inspection** instead:
the draft asks Colleague to inspect the saved target and forbids repetition until
the real outcome is known and you explicitly continue. Internal catalogue lookups
are not shown as product operations. These controls work the same way in the
desktop drawer and full-screen phone chat.
Opening or restoring Colleague moves keyboard focus into the message box. From
there, **Tab** reaches the model, history, Operations, watch, Send and Stop
controls that are currently available. **Escape**, **Minimize conversation** and
**Close Colleague** return focus to the Colleague launcher; the full-screen phone
chat keeps keyboard focus within its dialog while it is open.
The avatar and its voice controls keep their own space above the conversation;
they do not cover the first message on narrow screens.
An unfinished operation retained from before these product receipts existed is
shown as **Unknown** after restart, without an invented target or retry. Inspect
the affected area before deciding whether to make a new explicit request.
A malformed lookup returns a validation error. An unavailable tool runs no action;
Colleague receives its verified refusal and can give a final reply. A provider failure
or uncertain operation stops the turn. Your request is retained. Read the reported error and
inspect the action's target before trying again; you can select another model
once the turn has stopped. If a model change was interrupted, select that same
model again to finish the change before sending another message.
An operation-limit error keeps completed results; send a follow-up. Repeated
invalid responses keep your message; retry or choose another model after the
turn stops. This does not mean your projects are missing or your account disconnected.

Colleague can look up an operation and then carry it out within the same request.
Changing its focused project or switching between your request and background
observation requires a new lookup. Current permissions still apply: an earlier
lookup cannot make an operation available after access is removed.
