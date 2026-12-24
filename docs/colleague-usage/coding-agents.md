# Direct coding agents and follow assignments

Use Main chat for ongoing work in a session. [Temporary chats](temporary-chats.md)
and [AI tasks](ai-tasks.md) give another conversation access to that same session's
source; a different session has its
own worktree and does not see unsaved edits automatically.
Main chat remains available for Codex, Claude and OpenCode when Colleague is not
enabled. Open the intended project and session directly; Colleague is not a
prerequisite for **Send**, **Steer** or **Stop**.

Main chat, temporary chats and AI tasks use your current Studio login. If that
login expires, sign in again and reopen the intended chat or task before retrying.
Check any uncertain delivery first; signing in does not submit the message again.
After a reload, history and live updates reconnect to the project and session
shown in that chat, without sending anything again.
When the session reports that a turn finished, Main chat checks the same
conversation again if its completion update was missed. This refreshes the
saved reply and temporary live output without sending your request again.
If old live fragments remain visible, reload the page to reconnect the same
chat; inspect the existing reply before deciding whether to send more work.
These steps are the same on desktop and mobile.

A lost connection, a reconnect or a reload never stops the assistant in Main
chat, a temporary chat or an AI task: while the connection is down, Main chat
says **Connection lost. Reconnecting — this does not stop the assistant.**, and
once it reconnects the running turn's progress and its answer appear as before.
Only **Stop**, **Cancel**, closing that chat or a Vibe64 restart end a turn.
If chat updates fail, a compact warning keeps the loaded messages and your draft
visible. Select **Reload chat** inside that warning to reconnect to the same
conversation. This restores observation; it does not resend your request or stop
the agent. A connection warning alone cannot tell you whether the agent is still
working. If access is denied, cached messages are cleared and **Reload chat** is
hidden: sign in with the authorized account and reopen the intended conversation.
The warning and recovery control work the same on desktop and phone. Colleague
can explain these steps; reconnecting this browser view requires your interaction.
Connection and chat-update warnings use a compact full-width row above the
avatar: the recovery button is on the left and the explanation is on the right.
Text wraps on phones without moving the row below the avatar. The avatar stays
over the conversation below the warning; its size does not push history down.
Your avatar preference, loaded messages and draft stay intact. **Reloading…**
is disabled while reconnection is pending. Scroll chat if a short phone view
cannot fit the warning and composer together.

Status and recovery panels use a pale blue background with dark text in the
light theme, and a blue tinted background with light text in the dark theme.
This applies to connection and test-approval notices, session renewal messages,
and session information. Disabled notice controls remain readable.
A **Retry connection** or **Reconnect** notice uses these same colours. **Retry connection** remains visible but
unavailable while Vibe64 is checking the connection; your draft is kept.
**Reconnect** starts a new connection attempt at once, even while Vibe64 is
waiting before its next automatic attempt. The button shows its progress and
the notice says **Reconnecting…** until the attempt ends. When it connects, the
chat checks the assistant (one that is still starting is waited for, even past a
minute) and the notice closes; when it fails, the notice says
**Reconnect failed** with the reason, and Vibe64 keeps trying automatically.
That message goes as soon as one of those automatic attempts connects, while the
chat checks the assistant again. In the
dark theme the notice uses the theme's contrasting text. Desktop and phone show
the same status and recovery controls; Colleague can explain them, but reconnecting
the browser requires your interaction.
The selected chat checks its assistant connection while session details refresh.
A slow or failed details refresh keeps its own loading/error notice and does not
turn a verified assistant connection into a connection failure. Hidden idle chats
refresh their details without starting a provider until you select them.

An assistant that takes long to start (after a machine restart, say) is checked
less often as the wait goes on. A check that ends while it is still starting
says **The assistant is still starting.** and Vibe64 checks again by itself for
about ten minutes; then the notice adds **Choose Retry connection to check
again.** and Vibe64 waits for you. **Retry connection**, reconnecting, or
showing the tab again checks again; your draft is kept.

If an OpenCode readiness check times out, wait for **Retry connection** to become
available and try it again. That timeout leaves the shared server and other chats
running; it does not mean your submitted work stopped. Inspect the retained reply
before resending. The same recovery applies on desktop and phone; Colleague can
explain it, while the browser reconnection requires your interaction.

## Exact Vibe64 contracts for coding agents

When a coding agent writes or repairs a Vibe64-owned project declaration, such as
the `## Workspace setup` or `## Outputs` section of `genesis/stack.md`, a Preview
identity adapter or an integration setup command, it reads the exact contract
with `vibe64-helper spec <name>`. `vibe64-helper spec` lists every contract.
These specs are part of the installed Vibe64 release, so the agent does not need
Vibe64's source. A Stack error ends with the spec to read, for example
`Exact grammar: vibe64-helper spec outputs.`

After changing `genesis/stack.md`, the agent runs `vibe64-helper spec --check`.
It reads every Vibe64-owned section of the Stack (Architecture inspection,
Architecture layout, Browser suites, Connected development, Deployment,
Integration setup, Outputs, Packaging, Project services, Resource estimates,
Staging data, Test files and Workspace setup) with its grammar, as nothing else does until a step uses that
section: Genesis's own check treats these sections as text it does not read. A
bad entry would otherwise wait unnoticed, for example a Deployment line that
only refuses when the project publishes to Staging, deploys to Production or
builds a test machine's container. It also reads each section against the
sections it names: a Resource estimate or Browser suite Target against Outputs,
a Resource estimate of Workspace setup against Workspace setup, and each Test
files label against the Stack's Verification entries. A section that two Stack
pieces propose is one problem, saying which to choose; the sections that name
it are then read for their own grammar alone. The check exits 0 and lists the sections
when all of them read; otherwise it exits 1 and prints each problem as
`genesis/stack.md:<line>, ## <section>: <entry>`, then the grammar's own
message, which lists the entries allowed there and the spec to read. A problem
of the whole section, such as a missing Serve step, has no line. The agent
fixes each one and runs the check again. Outside a session,
`vibe64 spec --check [<project folder>]` does the same.

Colleague does not run this command. To get a contract applied, ask the coding
agent in Main chat; Colleague can explain which contract applies and offer to
send that request. Desktop and mobile behave the same.

## A conversation that began before an update

A coding agent learns what Vibe64's plan commands take, such as the name each
of Plan and Progress is written under, from the guidance its engine gets each
time it starts or resumes your conversation. After Vibe64 is updated, every
later turn works from the updated commands, a plan's Review and Deslop included, even in a
conversation that began on an older release and still shows older guidance
earlier on. If the agent sends any `vibe64-helper` command a field it does not
read, or leaves out one it needs (a plan write, a plan outcome, an ERD table
move, a saved list of app identities), the command refuses it, changes nothing
and names the fields it takes, so the agent corrects the input; a misnamed
Progress is never saved empty, and nothing reports a change it did not make.
Each value goes back under the name a read gives it, such as Progress as
`progressText`. Colleague can explain this; it does not run these commands.
Desktop and mobile behave the same.

## Send, steer and stop

A message that a lesson's **Do it for me** sent for you (in a practice
project's Main chat) is your message like any other and shows a small **Sent
by the lesson** chip under it.

While **Send** is pending, Vibe64 prepares the selected assistant and waits for
delivery acknowledgement. Codex reuses an already-ready project environment;
missing resources or changed Env files still require preparation. Wait for
delivery or a reported failure before retrying the request. The same behaviour
applies on desktop and mobile; Colleague can explain a delay but cannot skip
the connection or preparation checks.
While the first request is starting, you can submit a follow-up in a connected
Codex or Claude chat. It appears as **Pending** while the delivery queue waits
for the current submission. The queued bubble stays after that submission even
if preparation delays the earlier message's recorded time. Pending is not a
delivery acknowledgement. A lost
connection or an unconfirmed stop can still prevent Send; resolve that notice
before submitting more work. Desktop and mobile use the same queue.
The current submission's routing status does not disable additional **Pending**
messages in that queue. A genuinely uncertain delivery still needs its receipt
checked before more work is submitted.
**Stop** also cancels follow-ups still waiting locally to be sent. **Send** stays
unavailable while Stop is being confirmed. Already dispatched requests retain
their delivery status; inspect them before deciding whether to send again.

A stopped turn says who or what stopped it, and when, for everyone who reads the
chat: **Stopped by Ana at 14:03.** names the person who pressed **Stop** by their
display name (never an email; **Stopped by someone** when they have none), with
the time on your own clock. A stop no person made says so instead: **Stopped by
the application**, **Stopped when the application shut down**, or **The
conversation request exceeded its time limit**. A Codex turn adds **Saved file
changes remain; send a message to continue.**

A message you send while the agent works (**Steer**) joins its running turn,
such as a question about where the work has got to. Claude Code, Codex and
OpenCode read it at their next step, once the command they are running returns.
Vibe64 asks the agent to answer it first, with its reply command, then carry on:
the answer appears as an ordinary message, outside the folded progress updates,
with **Reply to your message** and the start of what you sent, and stays there
after a reload or an editor restart. Until it is answered, your message shows
**Waiting for a reply** under it; the agent's final message also counts as the
answer, so a message the agent never answered is easy to spot. What the agent
does next stays in the turn's progress updates until its final reply. Your
message shows only what you typed: the line Vibe64 adds is for the agent. This
works the same in Main, temporary chats and an AI task's **Chat**, and on
desktop and mobile; a message from an orchestrator for you is answered the same
way. Colleague can explain this.

Codex, Claude and OpenCode share the project-format check before refreshing
skills and agent guidance. This check reads the format marker without scanning
application files; it does not replace the separate guidance checks.

Wrong contents in a project file never stop a message. When Genesis cannot read
a file it gives the assistant, such as a `genesis/stack.md` line with prose after
a Verification command or an invalid `.claude/settings.json`, the message is
still sent, in Main, a temporary chat or an AI task alike. The chat shows a
notice once per problem, naming the file, the line where Genesis knows it, the
text found there and Genesis's explanation, and the assistant receives the same
explanation so it can repair the file. Skill and agent-guidance refresh waits
until the file reads again. Desktop and mobile behave the same; Colleague can
explain the notice and offer to ask the coding assistant to fix the file.

When the session's installed packages lack an Agent Skill its Stack selects
(a technology's skill that one of the project's own packages supplies; Genesis's
own skills always come with Vibe64), usually because the session still has
older packages than its project, the
message is still sent with the skills the project already has. The chat says so
once, naming the missing skill, and marks **Workspace preparation required**
once: **Prepare workspace** reinstalls the packages, and a session behind its
project takes the newer ones with **Update this session** first. Nothing in the
project needs fixing, and later messages do not repeat the notice or ask for
preparation again.

Nothing else Genesis does stops a message either. If Genesis fails, returns
something unusable, or does not answer within 15 seconds while Vibe64 refreshes
the project's skills, composes the opening prompt or gathers the assistant's
project guidance, the message is sent with your request as written. The
assistant is told that Genesis guidance did not load, so it can say so when it
matters, and Vibe64 records the problem in its server log. A later message gets
Genesis's guidance again once Genesis answers; a running Claude conversation
keeps the guidance it started with until it restarts.

When an assistant cannot start, stops by itself or reports a failure, see [When a coding agent fails or stops](coding-agent-failures.md).

1. Select the intended project and session, then Main, the intended temporary
   conversation or the open AI task's **Chat**. Type the request and select **Send**.
2. While it works, add instructions through **Steer**. This targets the active
   conversation; selecting another project does not move an earlier request.
   Steering never stops running work: Claude moves a running command (such as
   a deploy) to the background, where it keeps running and reports when it
   finishes, and reads the instruction within moments; Codex adds it to the
   active turn. If the send arrow can't take a message yet, a line above the
   box says why. Use **Stop** when you want to cancel. When the assistant reads your
   message it first answers it in a short reply (a direct question gets a direct
   answer), shown as **Reply to your message**, then continues; your message shows
   **Waiting for a reply** until then. Its progress lines show its thinking; they
   are not that reply. Each progress update is one short summary. Claude sends several
   summaries together, one paragraph each, and the chat shows each paragraph as
   its own update, as it does for Codex's. While the assistant works, Main
   previews the latest updates; **Show all … progress updates** lists them all.
3. Use its **Stop** control when you want to stop coding work. Stopping speech or
   Colleague's own turn has a different effect. For Codex, **Stop** targets this
   conversation; other conversations remain available even when they share your
   Codex account. The same control applies on desktop and compact screens.
4. Wait for the actual answer and inspect its reported checks. Delivery or a
   working status is not a completed implementation.

A steered message joins the running turn on that turn's own AI connection, so
the composer can refuse it while the turn runs:

- **Only the owner can steer this turn. You can send a message when it
  finishes.** The turn runs on the workspace owner's personal plan and you are
  not the owner (see [Personal-use AI subscriptions](ai-personal-use.md)).
- **This turn's AI connection is unavailable right now, so you can't steer it.
  Check AI Accounts, or send your message when the turn finishes.** Vibe64 could
  not confirm that connection: it may be signed out, or its check failed. This
  applies to the owner too, and the turn keeps running. When the turn ends,
  Vibe64 checks the connection again; returning to the browser window also
  rechecks it. If the hint stays, open AI Accounts and reconnect the account.

Both hints keep your draft and are the same on desktop and phone. Colleague can
explain them; reconnecting an account remains your step.

On compact screens, reveal chat before using its composer. Failed submissions
remain visibly failed or pending; inspect the target before retrying an uncertain
write. Retry reuses the original request identity rather than starting duplicate work.
A visible authored message can confirm delivery before the original request returns;
wait for its answer instead of sending it again. This applies to Codex steering too.
Your draft, uploaded file references and failed requests stay with the same
signed-in person, project and session across a page reload. Restoring them does
not send anything. **Retry** retains the original ID and payload. In Main, when
no matching routing request is recorded, it submits that same request through the
existing server coordinator, which checks for duplicates and earlier dispatch.
If native delivery was already attempted, recovery checks its receipt instead
of repeating the work. A conflicting saved failure is checked before retrying.
While the status says **awaiting receipt**, wait for confirmation rather than
submitting another copy. That wait can include preparation, native acknowledgement
and saving the receipt. If it repeatedly takes a long time, give the operator the
project/session URL and approximate send time. The operator can compare message
delivery timings for Codex, Claude and OpenCode, including the routing and
message-preparation phases before native delivery, without reading the prompt or
credentials. Colleague can explain this status; inspecting server logs requires
the operator or a coding agent with authorized access.
Clicking twice during a pending retry does not submit again; your separate
composer draft stays intact.
**Edit** and **Cancel** remain unavailable while delivery is uncertain.
If a turn finishes successfully just before **Steer** arrives, Vibe64 sends that
same message as a new request after confirming it was not delivered. You do not
need to send it again. This applies to Codex and Claude on desktop and mobile.
Stopped, cancelled, failed or unverified turns do not authorize this recovery.
Other rejected **Steer** messages return to the composer with their attachments; **Retry** keeps the
original request ID and leaves any newer text you appended in the composer. Use **Cancel** or **Edit** before changing
the request. **Edit** puts the words before your draft, once: in Main chat, in
temporary chats and in an AI task's Chat, a draft that already starts with them is left as it is. Colleague can explain the status; browser recovery controls require
your interaction.
After changing the signed-in person or AI connection, resolve that change before
checking the original request; a different account cannot confirm it was not sent.
If OpenCode cannot confirm delivery, checking its status does not send the request
again. An unavailable receipt remains uncertain; inspect the conversation before
deciding what to send next. This also applies to steering instructions.
For provider startup, interruption and delivery recovery, read
[Coding-agent recovery](coding-agent-recovery.md).

While setup, **Save** or **Update** holds the session, or the connection drops,
an attachment stays queued and keeps uploading on its own for a few minutes; if
it still cannot, the composer says why (for example, that the session is being
saved), and you can add the file again once that finishes.

An attachment upload refused because its session is closing identifies whether
the session is being archived or deleted when that reason is known. No file is
added. Use an open session before uploading again. Colleague can explain the
notice; it cannot override the closing check. The same rule applies on desktop
and mobile.

Open **Chat mode** at any point to choose **Auto**, **Senior**, **Junior**, or
**Custom** → **Apply**. Senior and Junior come from the AI setup and always run
in the main AI's tool. Saving settings does not stop the
current turn. The next turn uses the new settings; see [Goals and model
changes](coding-agent-goals.md) for automatic continuations and goals. If saving
fails, the control reports the error; retry after resolving it. Colleague can
explain or perform a supported selection change when you explicitly ask.
The chat mode only chooses who works. Below the modes, **Chat settings** chooses
whether finished work is saved automatically, in every mode; passes run only
when you start them from [Passes](passes.md); see [Choose what happens once
work is finished](chat-settings.md).


A message sent while a turn is still running joins that turn, with that turn's
mode and model. This includes a Claude turn whose reply is ready while a
background task (for example a long test run) still runs: the status reads
**Still working · waiting on 1 background task…**. If you changed **Chat mode**
(or chose another Custom model) since that turn started, the message still joins
the running turn on its original mode and model; your new choice applies from
the next new request. During a goal, the goal's own mode
governs its turns (see [Goals and model changes](coding-agent-goals.md)). With
Claude, the assistant is told the message is yours, not a tool result or a
background notice, and to answer it in its next reply before carrying on. The
chat shows your message exactly as you typed it. This applies on desktop and
mobile.

To change the model for an active Update merge repair, open **Chat mode** in
the **Chat** view of its [AI task window](ai-tasks.md), then **Choose model**. In
**Custom AI**, choose a **Model** and select **Apply**. The repair keeps **Fix it with
AI**, its history and its current turn. The next turn uses the selected model; Main
chat's model is unchanged. The controls are the same at every screen size.

Returning to Main chat or reloading the page keeps a saved temporary conversation.
To remove it, use the **Close** control on that chat's tab. If stopping or cleanup
fails, the chat stays available; resolve the reported error and try **Close** again,
or let Vibe64 retry it after that AI's next turn in the session.
Closing removes that conversation's history and attachments after cleanup succeeds;
source edits remain. The same controls apply on desktop and compact screens.

Hiding the window or reloading the page keeps an AI task. Once it is **Done** or
**Not done**, **Close** removes it. If cleanup fails, the task stays available;
resolve the reported error and try **Close** again, or let Vibe64 retry it after
that AI's next turn in the session. Closing removes that task's
conversation and attachments after cleanup succeeds; source edits remain. The same
controls apply on desktop and compact screens.

## Answer assistant questions

For numbered question fields, suggested answers and normal chat replies, read
[Answer assistant questions](coding-agent-questions.md).

For attachments, retained history and required upgrades, see
[Coding-agent history](coding-agent-history.md). For assignment requests and
watches, see [Ask Colleague to coordinate](colleague.md#ask-colleague-to-coordinate).

OpenCode Learning tools stay attached to the same saved lesson after **Send** is
accepted. Each later tool checks current lesson and account access; it cannot
retain permission to change the exercise from the earlier Send callback. If
access ends, inspect the lesson and account before sending a new request.

OpenCode keeps lesson progress and the final answer attached to the same accepted
request after **Send** returns. A prepared lesson question is shown as delivered
only when that request’s exact final answer is saved; a progress message alone
does not confirm delivery.

Typing and returning to the window do not refresh Colleague or goal status.
Their existing live connection still delivers changes and reconciles after a
reconnection. Typing indicators send one small update at most every five seconds
while you type, containing no draft text. They expire within ten seconds of the
last update; leaving the input sends no extra request.

Prompt suggestions wait for five seconds without draft changes, and start no
more than once every thirty seconds in the current view. Refocusing does not
regenerate dismissed suggestions. Changing the draft can request new suggestions
after those limits; unchanged input does not poll. You can keep writing and send
without waiting for suggestions. In Main chat, while the next step above the
message box offers an action (such as **Implement plan**, **Resume** or
**Stop**), suggestions are neither requested nor shown; they come back once
nothing waits for you there. Suggestions read the project's Blueprint and its
subsystems map, so after a starter is applied they propose changes to the app it
built instead of building it again.

A message that shows **Retry** and **Cancel** in its bubble, or stays **Pending**, has not been
confirmed: read [A message that was not confirmed](coding-agent-recovery.md#a-message-that-was-not-confirmed)
before sending it again.

### Tables in chat

Assistant replies display Markdown tables as tables, including tables with blank
column headings. On narrow screens, scroll a wide table horizontally to read
its remaining columns. Reloading preserves the same table from saved history.
