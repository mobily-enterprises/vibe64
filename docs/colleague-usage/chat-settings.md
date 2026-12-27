# Choose what happens once work is finished

The **Chat mode** only chooses who works. **Chat settings** decide what
happens once a piece of work is finished, the same in **Auto**, **Senior**,
**Junior** and **Custom**: **Automatically save changes** runs the session's
ordinary **Save** once the work is finished, and **Run full test suite after
plan** (see [below](#run-full-test-suite-after-plan)) runs the project's full
test suite once at a plan's end. While it is on, the
agent also saves each finished and checked stage of longer work itself (see
[The agent saves finished stages](#the-agent-saves-finished-stages)). It is on
for new chats.

Nothing runs by itself at the end of a turn, and no pass ever does: not after a
plan, not after a request without a plan and not when you **Save**. The one
exception is a finished plan's **Review and Deslop** (see [When work is
finished](#when-work-is-finished)), which isn't a setting: you can't turn it off
or move it to another role. A pass runs when you ask for one, from
[Passes](passes.md) or by typing it, such as **Deslop**, **UI pass** or **Run
the Security and Data passes**, as a request of its own.

Work done without a plan is not reviewed, deslopped or UI-passed automatically:
once its implementation ends it is finished, and **Save** runs when it is on.

Each chat keeps its own choices, so changing one chat's never changes
another's.

## Find the switch

Open **Chat mode**, the icon inside the message box. Under the chat modes,
**Chat settings** shows **Automatically save changes** with the line **Saves
once a request's work is finished. A plan's work is finished once its Review
and Deslop completes it.**

Turning it on saves at once. Turning it off asks first: **Turn off automatic
save?** explains that automatic save runs Save once a request's work is
finished, and for a plan once its Review and Deslop completes it; that without
it, finished work stays only in this session until you choose **Save**; and
that archiving a session never saves its work. **Cancel** keeps it on; **Turn
off automatic save** saves it off for this chat. Either way **Chat mode** stays
open, so you can see the result. While it is on, the chat-mode button's label
ends with **Automatic save on**.

A change applies to the next piece of work. The switch is the owner's main chat
choice: a team member sees it disabled, and it is disabled while a goal is
active. Temporary chats, AI tasks and Fix it with AI have no Chat settings, run
no plan's Review and Deslop and never save by themselves: their agent's save command
refuses. Neither do lessons: Deslop never rewrites a learner's code, and saving
is part of what a lesson teaches, so you choose **Save** yourself. **Chat mode** and the switch are the same on
desktop and mobile.

## When work is finished

- **Without a plan**: the work is finished when the agent reports it finished,
  and nothing runs after it: no review, Deslop or UI pass. **Save** runs (when
  it is on) and the chat notes **Work finished.** The agent reports an outcome
  as Auto's does: **Continue**, **Wait**, **Handoff** (the work is finished and
  changed files) or **Complete** (it changed only a plan, not files). When your
  message only gets an answer, or work that changes no files or plan, and no
  decision waits on you, the agent reports nothing and simply replies: Vibe64
  records that reply as finished, saves nothing, and no Status message appears
  under **Workflow details**. Only a message's first turn ends this way; the
  turns after **Continue** always report.
- **With a plan**: the work is finished when the plan is completed. A plan's
  steps are **Implementation**, **Review and Deslop** and **Completed**. The
  implementer works every item (every ready item at the same time, each split
  again into subagents; one after another only when one needs another's result
  or they share files, a database or a Preview) and reports the plan
  finished once every item is proven; Vibe64 refuses that report while an item
  is still open or only built. Then Vibe64 starts the plan's **Review and Deslop**, one turn
  on Senior (a **Custom** chat's on its own Custom model): it reads the plan's
  changes against the plan, verifies every item, runs the focused tests for
  what changed, fixes what it finds within the plan, deslops the same changes,
  and either ticks every item and completes the plan (**Done**), asks you
  numbered questions (**Needs you**), or hands substantial rework back to the
  implementation. Once it completes the plan, Vibe64 runs the plan's final
  check (the full test suite) once, unless **Run full test suite after plan**
  is off; no other step runs it. If the review
  can't start then (a goal, a lesson), the plan waits for you and your next
  message starts it. A plan is on until you pause it, and your messages never
  stop it: they join the AI's turn, or the plan's next one; when the AI needs
  your answer, or waits for something outside the chat (**Waiting for: …**),
  the plan waits for you and your next message carries it on; **Stop** ends the
  AI's turn and leaves the plan waiting, and **Pause** holds it until
  **Resume** (see [Talking to the AI while a plan is
  built](plans.md#talking-to-the-ai-while-a-plan-is-built)). Junior and
  Custom never complete a plan themselves. Once the final check passes (with the full
  test suite off, the project's quick check instead, such as `jskit check`;
  none for a project without one), Vibe64 archives the plan and **Save** runs
  last; when it fails, the AI fixes it once by itself and the
  check runs again, and a second failure leaves the plan waiting for you, the
  AI explaining why in the chat, until your next message carries it on. See [A plan's steps](plan-steps.md#a-plans-steps).
- **Once the plan is finished**: nothing more runs and nothing asks you; the
  full test suite already ran once, as the plan's final check, unless the chat
  turned it off. See [The plan's final check](full-test-suite.md).

Nothing is saved automatically when:

- the agent asks you a question or reports a blocker (**Wait**): the work goes
  on once you answer. A waiting chat holds nothing up: you can still start a
  goal, renew the session or change the plan, and your next message replaces
  the waiting request;
- you press **Stop**, or the plan's Review and Deslop is stopped, needs you or
  is paused;
- the message only asked a question or changed no files;
- the turn ends without the agent reporting an outcome: in Senior, Junior and
  Custom it is an ordinary reply.

A message you steer into a working turn, such as a status question, changes
none of this: the agent answers it and carries on, and when that turn finishes
the work, what comes next runs as it would have without your message. The same
holds when the agent messages another session during the turn and the chat
shows that sent message before the agent's final reply.

## How each turn ends

When a turn implements a plan, at any level, the work is not finished when that
turn stops: the plan's Review and Deslop comes next. So the turn ends by saying what it
changed and what it checked. It does not ask you to try or publish the work,
and it offers no next steps. It may still say **Ready to try** while its checks
run, so you can try the change early. Every other turn ends normally. Work
finished in the turn (a small request such as adding an item to the plan, or a
plan its Review and Deslop just completed) is reported to Vibe64 as done at
once, never as "go on" first, so the request ends in that turn instead of
taking a second one to say it is finished. A
question the agent only answers ends without a note about saving, since nothing
changed. You see only the agent's final message, never its reasoning or the
outcome it reports to Vibe64, so its whole reply, including any question for
you, is in that message. Every turn of a piece of work also knows how that work
is saved: with **Automatically save changes** on, the agent saves each finished
and checked stage itself, and says, after its reply and never in its place, what
it saved or that the work will be saved automatically, and never asks you to
choose **Save**; with it off, it leaves **Save** to you. While the plan is
Checking, Waiting for you or Paused it promises no automatic save, since none runs then (see
[What the chat shows](#what-the-chat-shows)).

## The agent saves finished stages

Automatic save runs only once a request's work is finished, so a long plan with
many stages would stay unsaved until its end, and the project's other sessions
could not build on its finished stages meanwhile. So while **Automatically save
changes** is on, Main chat's agent saves as it goes: at each finished and
checked stage of a plan, or once a piece of work is finished, never in the
middle of an edit. When the project's main has newer saved versions than the
session, it runs Update first. It runs the session's own **Save**, the one the Save button runs, with the
same checks, backups and [connected repositories](connected-repositories.md),
saving the files as they are when it runs; it runs no pass. Then it tells the
other sessions it is working with
to update. [The session's AI saves its finished stages](ai-save-and-update.md#the-sessions-ai-saves-its-finished-stages)
describes what it does when Save cannot save.

Only Main chat saves this way, during its own turn and only while the switch is
on. With the switch off, in a temporary chat, an AI task, Fix it with AI or a
lesson, the agent's save command refuses and says why, and saving stays your
choice. While a temporary chat or AI task is working beside Main chat, the
command also refuses, because Vibe64 can't tell which chat ran it; Main chat's
agent saves once the other chat has finished. While a plan in the session
(Main chat's, or an open temporary chat's) is Checking, Waiting for you or
Paused it refuses as well, because that plan's final check hasn't passed: the agent tells you the
work waits for that check to pass, or for you to choose **Save**.

## What the chat shows

Save adds a notice as it starts, **Save started automatically (Chat settings:
Automatically save changes)**, then its result: **Saved automatically.**,
**Automatic save: nothing new to save.**, or **Automatic save didn't run:**
followed by Save's own reason (for example a conflict, a required pull request
or an unavailable repository). When Save needs newer saved work first, in the
session or a connected repository, automatic save runs the ordinary **Update
this session (rebase)** itself and then saves, ending with **Updated this
session onto the newer saved work, then saved automatically.** When that Update
stops, for example on a conflict, automatic save runs **Fix it with AI** on it
itself, as the Update notice's button does: the AI repairs it, Vibe64 runs
Update, and automatic save waits for that fix to end (a question it asks waits
for your answer in its chat). Once the fix is Done, Save runs, if
**Automatically save changes** is still on, ending with **Updated this session
onto the newer saved work, after Fix it with AI repaired that Update, then
saved automatically.** It stops only when the fix can't start (another AI task
is open, say) or ends Not done: the notice names the repository and files, says
how the fix ended, saves nothing, and says to choose **Fix it with AI** on the
Update notice to try again, then **Save**. A server restart while the fix runs
stops the wait: the fix carries on after the restart, and Save is yours to
choose. Automatic save never runs while the agent is working.

A plan's work is never saved automatically before a check has passed it. While
the session's plan is **Checking** (its final check is running), **Waiting for
you** (that check failed or couldn't run, or the plan waits for you before it)
or **Paused**, automatic save saves nothing, whatever finished, a request of
yours without a plan included, and starts no Save. The chat notes instead
**Automatic save waits: the plan's final check is running. Its work is saved
once the check passes.**, **Automatic save waits: the plan is waiting for you:
the final check failed. Your next message carries it on; its work is saved once
its final check passes.**, or **Automatic save waits: the plan is paused
before its final check passed. Resume carries it on.** Once the plan goes on
and its final check passes, the plan is **Done** and automatic save saves the
session, everything since included. An open temporary chat's plan holds
automatic save the same way, since its work is in the same session: the notice
names the chat, such as **Automatic save waits: the plan in the chat "Try the
menu" is waiting for you. Automatic save runs again once that plan is Done.**
(or **is paused**, or **is running its final check**). Your own **Save** button still saves at any time, unchecked work
included: that is your choice.

A stage the agent saves itself adds no automatic-save notice: the session shows **Saving work**
while it runs, as for any Save, and the agent's reply says what it saved. In a session with
connected repositories it saves their copies too, as **Save** does.

## Work in parallel

Under **Automatically save changes**, **Chat settings** shows **Work in
parallel**, on for new chats, with the line **Each request asks the AI to split
all its work into the smallest independent pieces, one helper or subagent each,
without compromising quality. For your next request: a running turn keeps what
it started with.**

While it is on, every request Vibe64 sends to the agent in this chat ends with
one line asking it to work in parallel without compromising quality: your
messages and questions, fixes, reviews, every workflow and plan step, passes
(one, several or the Master pass) and the plan's Review and Deslop. Before it
starts, the agent splits everything there is to do into its smallest
independent pieces (reading and research by area, each part of the change, each
test file or suite, each review lens, each proof) and gives each piece its own
helper or subagent, all at once; it only splits, joins and checks. Where the
host knows how many helpers its machine can run at once, the line says **up to
N at once (this machine's limit), the rest as earlier ones finish** instead,
asked afresh as each request goes out; where it doesn't, the line stays as
above. The line also tells the agent never to wait on a notification from
something it hasn't started, and, when it waits, to say for what and until
when. Pieces that
share files, a database or test database, or a Preview or browser target, or
that need another piece's result, still run one after another, or in their own
worktree where the source allows. Every required check still runs, each test
keeps its own data, and the agent reads and checks each helper's work before it
counts. While a test machine takes the workspace's checks, each helper's brief
also carries the AI's **Checks on test machines** paragraph, so the helper runs
its checks on a test machine too ([The AI's own checks on a test
machine](full-test-suite.md#the-ais-own-checks-on-a-test-machine)). A plan's
steps add that its items are small, with their real dependencies, so as many as
possible are ready together, and that inside each item the implementer splits
again into subagents. Off, the requests carry
nothing about it.

A change applies from the next request: a turn already running keeps what it
started with, and a message you send into a running turn adds nothing. Like
automatic save, it is the owner's main chat choice, disabled for a team member
and during an active goal. Temporary chats, AI tasks, Fix it with AI and
lessons have no switch: their requests always carry the line.

## Run full test suite after plan

Under **Work in parallel**, **Chat settings** shows **Run full test suite after
plan**, on for new chats and for chats from before it existed, with the line
**After a plan's Review and Deslop, Vibe64 runs the project's full test suite
once, before the plan is Done. Off, Vibe64 runs only the project's quick check,
in the workspace before saving: jskit check in a JSKIT project, a few seconds.
Without a quick check, the plan is Done straight away.**

Turning it on saves at once. Turning it off asks first, in the same dialog
automatic save uses: **Turn off the full test suite after plans?** explains
that Vibe64 runs the project's full test suite once before a plan is Done;
that without it, **a plan is Done and saved without the full suite proving
it**; and that, off, Vibe64 runs only the project's quick check in the
workspace before saving. **Cancel keeps it on**; **Turn off the full test
suite** saves it off for this chat. While the dialog is open the switch shows
off.

With it off, a plan its Review and Deslop completes never runs the full test
suite. Where the host has a quick check (`jskit check` for a JSKIT project, a
few seconds), Vibe64 runs it in the workspace first, and the chat notes **The
plan is built and reviewed: the full test suite is off for this chat, so
Vibe64 runs the project's quick check before saving.** Passed, the plan is
**Done**: archived and, with **Automatically save changes** on, saved. Failed,
it gets one automatic fix and runs again; failed again or unable to run, the
plan waits for you unsaved, as a failed final check does, with the AI's
explanation in the chat (see [The plan's final
check](full-test-suite.md)). Where the host has none, the plan is
**Done** at once and the chat notes **The full test suite is off for this
chat: the plan is Done without it.** Each item's own tests still run while it
is built, either way. The AI's plan instructions say the plan is Done once its
Review and Deslop completes it, or, where the host has a quick check, once that
passes, rather than promise a final check. Nothing
records a passing suite, so the [Full test suite
reminder](passes.md#the-full-test-suite-reminder) still comes due. A plan
waiting at its final check when you turned it off finishes the same way once
your next message carries it on. The plan reads the switch once, as its Review and Deslop completes it.

Like the other switches, it is the owner's main chat choice, disabled for a
team member and during an active goal. Temporary chats, AI tasks, Fix it with
AI and lessons have no switch.

## Ask Colleague

Colleague can explain automatic save, Work in parallel, Run full test suite after plan and a plan's Review and Deslop. For the
owner it can turn **Automatically save changes**, **Work in parallel** or **Run full test suite after plan** on or off through the chat mode action; it
turns something off only when you ask, after saying what is lost. A question or
an offer changes nothing; Colleague acts only on your direct request or an offer
you accept.
