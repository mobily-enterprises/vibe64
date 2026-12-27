# View a plan and its history

Plans belong to a session's Main chat. Open the project and session whose plan
you want to inspect. Temporary chats and AI tasks do not have Auto plans.

## Create or update a plan

Ask **Senior**, directly or through **Auto**, to make a plan. This means a saved
Vibe64 plan available through the plan icon: a short user-friendly summary and
scope checklist, followed by detailed technical implementation instructions.
Plan and Progress are two tabs for one artifact: Plan defines the agreed
deliverables, acceptance criteria and implementation approach; Progress holds
actual work, evidence and blockers. You can explicitly request a
chat-only draft or another format instead.

Senior checks whether there is a current plan first. If there is, say whether to
update it or archive it and start another. If your request does not make that
choice clear, Senior asks before replacing it. An explicit instruction to archive
and replace the plan already authorizes that choice; the archive stays in History.
While a plan is building, checking or waiting, a new plan is queued after it
(see **Queue plans**).
Senior confirms creation or updates after the plan helper has saved the result.

Both direct Senior and Junior receive the plan format and command instructions.
Both roles must read the full Plan, including its technical details, and Progress
before implementing or reviewing. Collapsing details in the viewer does not hide
them from the agent. The agent reads the whole plan in one call
(`vibe64-helper plan read --all`), which writes Plan and Progress to two
Markdown files of their own in the session's temporary folder and answers
their paths with the revisions, so the agent reads each file in lines; or in
pages of 20 KB (a page may be asked for up to the plan's size limit), each
answer giving its revisions and where the next page starts before its text.
What the agent's command prints stays short enough for the engine to show
whole, and counts what it leaves out: the first 10 items of each list in the
plan's step (ready, waiting and so on), of the item checks and of the plan
queue, the first 3 entries of its history in a page of the plan (the agent's
plan history command prints every archived plan). The first page of the
current plan also carries the open pass's ledger counts (`pass`: its id and how
many files are read, unread and left out; none when no pass is open), taken
from the ledger alone (see [A pass reads every file in
full](passes.md#a-pass-reads-every-file-in-full)). A page that would print more than
28,000 characters is cut there, and says where the next page starts. Asking
for the whole plan as a field (`{"all":true}` in `--input`) writes the two
files as `--all` does. A write prints no plan text, only the revisions the next
write needs. The plan view and the checklist always have everything.
The person's plan view reads the whole plan in one request. A write needs only
the plan's current revisions, never a read of every page first, and a write
over a plan that changed since its read is refused. `readThrough`, which the
last page of a read and each write's answer return, is optional; one that is
given must be the current one. A Progress write replaces the whole Progress,
so the agent writes it from all of it: one without `readThrough` that drops a
section heading (a `## ` line) the current Progress has is refused, naming the
heading, so a Progress built from one page never loses the rest. A read refuses a field it doesn't read
(`page`, say), naming the ones it does, an argument other than `--input` or
`--all` (`--offset 16000`, say), saying the fields go in the `--input` JSON,
and `--all` with `--input`, saying `--all` takes no `--input`: it never
answers page 1 instead. The agent writes
each document under the name it reads it by (the Plan as `text`, Progress as
`progressText`); a write under any other name is refused, saying the names the
command takes, so a misnamed Progress is never saved empty or reported as saved. The implementing turn updates Progress and the marks of checklist
items as the work goes: a half tick once an item is built, a full tick once
it is proven (see [Checklist marks](#checklist-marks-and-item-statuses)).
Senior and Junior create, change, reopen and archive a plan alike, in a Senior,
Junior, Auto or **Custom** chat: a level is only a choice of model, never of
what the AI may do. A Custom chat makes and changes plans as Senior does, but
Vibe64 starts no building turn there: **Implement plan**, and a **Resume** or
a message that would carry a plan's building on, are refused; choose Senior,
Junior or Auto to have it built. A Genesis pass run in a Custom chat still makes and
builds its own plan there, on the Custom model, as a turn you ask in chat to
build one does; once such a plan waits for you, carry it on in a Senior, Junior
or Auto chat. **Resume** of a plan whose next step is its Review and
Deslop, or its final check, goes on in a Custom chat, the Review and Deslop on
its Custom model; a failed final check is only run again there, never fixed
(see the full test suite under
[Checklist marks](#checklist-marks-and-item-statuses)). Only the plan's Review and Deslop completes a plan. An unsuccessful save
must be reported, and a chat outline alone is not a saved plan.

Every turn works on the plan with its role, also one that only answers a
question such as **Are you going to do it?**: Senior's and Junior's changes
are saved alike. A Genesis pass you start from [Passes](passes.md), or a
Master pass you type, makes and builds its own plan, as its deep run says; a
message that only asks for passes in other words is an ordinary request, whose
AI may make a plan for them; **Deslop** and the **UI pass** run from Passes
make theirs too. **Deslop** or the **UI pass** typed on its own in main chat, a
**Fix it with AI** chat, and a turn the
chat has no running request for save ticks and Progress but cannot make,
reopen or archive a plan or change its scope. When such a turn tries one, the
AI hears which turn it is and tells you how to get the change: ask for it in a
new message once the pass ends, or in Main chat once the repair is done.

A lesson's plan is built at every level, as Main chat's is: not only in
**Auto**.

A plan has no **Passes** section: no pass runs after it. Its one step after
the implementation is its **Review and Deslop** (see [Follow a plan's
steps](plan-steps.md#a-plans-steps)); run any other pass from
[Passes](passes.md) as a request of its own.

Senior gives each item one behaviour a test can check whole, splitting an item
whose parts need different tests, and a test of code that reads stored records
includes records shaped as earlier releases stored them.

## Queue plans

Ask for a plan while another is being built, checked or waiting for you, and
Senior doesn't replace the building plan: it puts the new one in the session's
**plan queue**. Vibe64 itself answers in the chat with where it stands, for
example **Queued 2nd, after Registers made simple**. When nothing is current and
no other plan is queued, the line says **Queued: <title> starts now.** and it
starts at once;
when the current plan still waits for **Implement plan**, the line says the
queue waits for it. The AI repeats only that line: it never promises that
something "starts next".

Vibe64 refuses to queue a plan with ticked items or **Checked** lines, since a
queued plan is built and proven only once it starts. A pass's plan queues like
any other: its files are its ledger's, which the pass makes as it starts. Only the person who may start work in Main
chat (the workspace owner, or a learner in their own practice project) can
queue, and only from their own request: never from another session's message
or Colleague's. Anyone else gets **Only <owner> can queue plans in <session>**,
also in their own session, and nothing is queued.

To give a plan to another session of the same project, ask for it by that
session's name (“queue this plan in new owners jobs”). The plan goes in that
session's queue, not in a message or a Project Dropzone file: its AI gets no
message. That session's chat shows Vibe64's line, such as **Queued 2nd, after
…**, and yours shows the same line beginning **In new owners jobs:**. The same
rule applies there: only the person who may start work in that session's main
chat can queue in it.

A queued plan starts by itself once the plan before it is completed by its
Review and Deslop and saved (or archived, with **Automatically save changes**
off), when you select **Resume queue**, or at once when nothing is current and
it is the only queued plan. It
starts only when no plan is current, or the current plan is completed and
nothing about it still waits. It runs as the person who queued it, after Vibe64
checks they still have access: the person, and the session it came from, that
Vibe64 recorded when it queued the plan, never the names a queued plan's file
shows, which any session's AI could write. Its first turn is Senior's (also in a Junior
chat): it compares each item with the code as it is now and notes in Progress
what is already built, without changing the agreed items or the application's
files, and it
can't complete the plan; then the plan is built as **Implement plan** builds
it. Queued plans start only in Main chat, in **Auto**, **Senior** or
**Junior**; a temporary chat says **Queued plans start in the main chat only.**

While plans wait in it, the queue **pauses**, and nothing queued starts, when:

- you **Stop** or **Pause** the plan, or the application, its shutdown or the
  time limit stops it;
- the automatic save fails, or waits for another plan;
- a turn was running when the plan was saved, archived or queued;
- a goal is running;
- the chat's mode is **Custom**;
- the next plan can't start: the person who queued it no longer has access, or
  it was refused for another reason (**<title> couldn't start: …**), its first
  turn included;
- the next plan has no record of being queued through Vibe64 in this session (a
  plan queued before the update that added that record, or a queue file
  written outside Vibe64): **<title> has no record of being queued through
  Vibe64 here … remove it and queue it again**. Remove it in **Queued** and
  queue it again from your own request; nothing about it ran;
- the queue's state can't be read.

Its reason shows in the **Queued** tab. **Pause** pauses the queue, and the
plan's own **Resume** leaves the queue paused, so only **Resume queue** resumes
it. Archiving a plan by hand neither starts nor pauses the queue: its notice
names the next queued plan, which you start with **Resume queue** (queueing
another plan doesn't start it). If you **Pause** a plan that started at once,
it waits for its own **Resume**.

The session a plan was queued from gets a line of Vibe64's, naming the session
it is in, when that plan starts, is completed (and saved, archived, or not
saved and why), pauses (and why, including that it couldn't start or that its
queuer no longer has access), is removed or is archived by hand (and by whom).

### See, reorder, remove and resume the queue

1. Open the plan with the document icon beside the usage percentage. When the
   queue has plans, the plan line above the message box ends with **Next:
   <title>**, or **Next: <title> (paused)** while the queue is paused; with no
   current plan it shows that alone, as **Next: <title> · Resume queue starts
   it** when the queue isn't paused.
2. Select **Queued**. Each queued plan shows its title, **queued by <name>**
   with how long ago, and **from <session>** when another session queued it, in
   the order they start. An empty queue says **No queued plans**. If the queue
   can't be read, the tab says why (select **Retry**); the rest of the plan
   view, and **Stop**, work as usual.
3. Select the eye button to **Read** a queued plan (read-only, like an archived
   one); **Queued plans** returns to the list. On a phone, **Read** is the first
   item of the plan's ⋮ menu; someone who can't change the queue taps the plan
   itself.
4. Select the up or down arrow to move a plan one place; the first can't move
   up and the last can't move down. On a phone, **Move up** and **Move down**
   are in the plan's ⋮ menu.
5. Select the bin button (on a phone, **Remove** in the plan's ⋮ menu) to
   remove a plan, then confirm **Remove** in **Remove queued plan?**. It will
   not start; when another session queued it, that session is told who removed
   it. **Cancel** keeps it. Removing the last queued plan also ends a pause.
6. When the queue is paused, a warning says **The queue is paused** with the
   reason. When plans wait and no plan is current (after you archive a plan by
   hand, say), the tab says **Nothing is building**. Either way select **Resume
   queue** (it says **Resuming…** meanwhile): with nothing current, the first
   queued plan starts now; beside a current plan, the queue only runs again and
   starts once that plan is finished. Resume queue never resumes a paused
   plan: that is the plan's own **Resume**. While a request of the chat is under
   way, Resume queue is refused, saying to try once it ends. A paused queue with
   no plans shows nothing.

Only the person who may start work in Main chat (the workspace owner, or a
learner in their own practice project) moves, removes or resumes queued plans:
only they see those controls. Others see the list and can read each plan;
Colleague and coding assistants can read the queue but not change it. Colleague
can open the **Plan and history** dialog for you to do it, also when the session
has only queued plans.

## Read the current plan

1. Select the document icon beside the usage percentage inside the chat composer.
   It is highlighted in muted yellow while the current plan still needs work or
   you: being built, built with its final check running, waiting for you or
   paused. Its label
   is **View active plan** or **View plan and history**; pointing at it, or
   reaching it with Tab, shows its tooltip, **View active plan: it still needs
   work or you** while it is yellow.
2. Select **Current plan**. The selected tab has a coloured underline.
3. Read the **Active** or **Completed** status and the plan's progress, such as
   **6 built · 2 proven of 9 requirements**: built counts every item that is
   built or proven, proven only the proven ones. An active plan also says when
   the AI last brought it up to date and how many of the session's files
   changed since, such as **Updated 47 min ago · 12 files changed since** (see
   [How current the plan is](#how-current-the-plan-is)). Select
   **Plan** for the stable summary, checklist and implementation instructions or **Progress** for work, evidence and
   blockers. Both tabs belong to the same current or archived artifact.
4. Select **Technical details** below the summary and checklist to expand the
   implementation instructions. Select it again to collapse them. These details
   start collapsed when opening a different document or plan; a Progress update
   does not collapse the same Plan you are reading. An archived plan's old
   **Passes** section after them stays shown.

New plans use a **Technical details** heading to identify that section. Older
plans without that heading remain fully visible; opening a plan never rewrites
or guesses how to divide its content.

The same controls appear on desktop and mobile. The dialog fits the viewport and
keeps its dimensions when you change views. Select **Close plan** to return to chat.
The icon remains available after completion and when only archived plans remain.
When there is no current plan, the icon opens **History** directly, or
**Queued** when there is no history and plans are queued. There is no icon when
the session has no current plan, no history and no queued plans.

### Checklist marks and item statuses

Each checklist item shows its status in words beside an icon, so you can watch
the plan fill in as items get built instead of waiting for the end. A short
legend above the items says what each status shown means.

| Status | In the plan text | Meaning |
|---|---|---|
| **Not started** | `- [ ]` | Not built yet, and every item it depends on is built: it starts with the next implementing turn |
| **Waiting** | `- [ ]` | Not built yet; it waits for an item it depends on |
| **Working on** | `- [ ]` with `  State: working` under it | Being worked on now; several items can be, when they are independent |
| **Needs you** · and the reason | `- [ ]` with `  State: blocked: <why>` under it | Waits for your answer or action (binding a storage bucket, say). It holds back only the items that depend on it |
| **Built** | `- [~]` | Built: implemented, and its own focused checks pass. The AI sets it as soon as the item is implemented |
| **Built, tests pass** · and the command | `- [~]` | Built, and Vibe64 itself ran the item's tests: they failed on the code before the plan's changes and pass now. Nothing the AI writes shows it |
| **Proven** · and the command | `- [x]` | Proven by its tests, in a run Vibe64 recorded (green, like **Built, tests pass**) |
| **Proven by hand** · and how | `- [x]` with `  Checked: by hand — <the fixer's red-then-green check ids and counts, or why no automated check can cover it and how it was proven>` under it | The line names the AI's own recorded test runs that failed before the change and pass after it, or, where no automated check can cover the item (a real phone, a refactor, a suite only CI runs), how the AI proved it instead. It is never green, so you tell it from a test-proven item at a glance |

The AI full-ticks an item only once it is proven: Vibe64 refuses a `- [x]`
unless it recorded the item's check passing, or the item's Checked line starts
`Checked: by hand —` and names the fixer's red-then-green run (its check ids and
counts) or, where no automated check can cover the item, how it was proven. The
refusal names the item and both fixes, and changes nothing.

Each item also names the items it depends on, on a line Senior writes under
it when making the plan: `  Depends on: none` or `  Depends on: 1, 3` (by
their numbers in the checklist). An item without one depends on every earlier
item, so a plan made before this keeps its order. The State and Checked lines
show as the item's status, not as text.

Each item also names the tests that prove it, on a line Senior writes when
making the plan, so you see them before you approve it: ``  Tests:
`tests/server/threads.test.js` `` (one or more files), or `  Tests: refactor`
for an item that changes no behaviour. Once an item is built, the AI asks
Vibe64 to check it (`vibe64-helper plan check --item N`). Vibe64 runs exactly
those files with the project's own test runner (in a project of several test
parts, each file with the part whose runner lists it, each part once), first
on the session's code, where they must pass, then on the code as it was
before the plan's changes, where they must fail. That code includes each
connected repository as it was when the plan began, the commit Vibe64 noted
for it then (for a plan begun before it noted them, the commit the project's
`vibe64.connections.lock.json` pinned then), so tests that live in a connected
repository prove their change too. Only that run shows the item
as **Built, tests pass**, with the command that ran (and, when the run before
the change used the session's installed dependencies though the base's
lockfile differs, a note saying so). When it can't prove the
item, the item stays **Built** and says why and how to fix it, for example:

- the tests pass before the change too, so they prove nothing: make them fail
  without the change;
- a run proves nothing: its runner ran none of the item's tests ("runner
  <runner> ran none of <files>"), or Vibe64 can't read its results. Vibe64
  reads each run's result from the tests it ran, never from its exit alone:
  make the Stack's runner for those files run them (`## Test files`), or name
  only files a part runs;
- the project's test command is no runner Vibe64 can ask which files it would
  run: declare the runner's own command for named files under the Stack's
  `## Test files`;
- this host runs no checks for Vibe64 (a host provides them as described in
  [the host check runner contract](../host-check-runner-contract.md));
- a test is a browser spec of one of the Stack's `## Browser suites`, and
  either no part of the Verification runs that suite or the host can't run
  browser checks (on a host with test machines, it can): run the spec with
  `vibe64-helper playwright`, see it fail without the change, and full-tick the
  item with a Checked line saying how it was proven. Where both hold, the spec
  runs like any other test, through the part that runs its suite, and an item
  of specs and other tests runs each through its own part.

A check that already passed on the same code (with the same installed
dependencies and Development Env) is not run again. A recorded pass stays the
item's proof after later changes (the review's fixes, Deslop), and a Checked
line by hand is its proof whatever its records say: no item is checked again
before the plan is taken as finished or completed. Vibe64 refuses to take the
plan as finished, or to complete it, only while a ticked item has neither,
naming it and why (**Item 5 failed its last check: run vibe64-helper plan
check --item N for each, or write its Checked line by hand naming the fixer's
red-then-green run (its check ids and counts), then report again.**); it also
names an item whose title or Tests line changed since its check. Their ticks
stay as they are. Checking an item
again on changed code runs only the run on the current code while the plan's starting commit,
the item's test files, the Stack, the dependencies (each `package.json` and
lockfile) and the connected copies' starting commits are as they were: the
earlier run before the change still counts. An item's check that failed
runs only the files that failed when it runs again, saying so; once those pass,
the next check of the item runs all its files once, and the plan's final check
runs everything. A refactor item needs no tests of its own; the plan's full run
at its end covers it.

An item's check runs its tests twice (on the session's code, then on the code
before the plan). Checks of different items run at once, each on a free place
the host gives it (a test-machine slot), so the AI checks every built item
together rather than one after another. The check goes on by itself whatever
happens to the AI's command. When it takes longer than 25 minutes (it may wait
for a free place to run), the AI's command answers that it goes on, naming the
checks it runs, and the AI asks again: that waits for the same check and gives
its result, never starting a second one.

What an item's check guarantees:

- **"Before" is where the plan began.** The run before the plan's changes
  uses the commit the session was at when the plan was made (after an
  Update, the updated code, never where an earlier plan began), even after a
  Save has moved the plan's work onto main. Its copy of that code is made in
  the session's own folder, beside the project, and removed after, so your
  project's lint and tests never see it.
- **Both runs go by today's Stack.** The run on the code before the plan uses
  the session's `## Test files` and Verification commands, even when the plan
  added them, so a plan that sets up its own test parts can still prove its
  items.
- **A test file the plan adds counts as failing before it.** It isn't run
  there: the behaviour it tests didn't exist either. A test file that already
  existed runs there and must fail.
- **A test file of a part the plan adds counts as failing before it.** When
  the part that ran the file isn't in the Stack the code before the plan had
  (by its label or its command), the file isn't run there either: its runner
  didn't exist. Vibe64's own records prove it: the run on the plan's code
  shows the part, and the earlier Stack shows it missing.
- **Every file runs with the part that takes it.** In a project of several
  test parts, each file goes to the part whose runner lists it (or, for go and
  cargo, the part whose runner takes that kind of file), and each part runs
  once.
- **Nothing leaves an item silently untested.** A check that can't prove the
  item says why on it: a refused run (with the host's reason), a Stack that
  can't be read, a run that failed to start, a test file that's gone.
- **The counts match the records.** "N of M built, T tested" counts as tested
  each built item (proven or not) whose recorded check passed. An item with no
  tests of its own (a refactor) is built but never tested.

What it can't prove: a part the earlier Stack already had but that can't run
on the code before the plan (a runner script the plan changed, say) can't run
a test file that already existed there, and its item says so. The run before the plan reuses the session's installed
dependencies without changing them, in each of its npm roots (each folder with
a `package.json` and an installed `node_modules`); when a root's lockfile on
the base differs from the session's, the item says "base dependencies differ
from the session's" and names that lockfile. The
AI never runs the whole test suite while the plan is being implemented: a turn
that does has its report refused, naming the command.

No item is the full test suite: Vibe64 runs it once, as the plan's final check,
after the plan's Review and Deslop (see [The plan's final check](full-test-suite.md)).
It runs every part, even after one fails, until 20 tests have failed. A failure
gets one fix by itself: Vibe64 has the AI fix it (the chat shows that turn as
Vibe64's, not yours), and the Review and
Deslop and the final check run again. That fix never waits: when the failure
wasn't the change's (the test machine's load, a flaky test), the AI changes
nothing, says why in the chat, and the check still runs again by itself. If
the check fails again, or couldn't
run, the plan waits for you, still on: the card reads **Waiting for you: the
final check still fails after one fix** (or **the final check couldn't run**),
and the AI explains in the chat what failed, why, what was tried and what to
do; the plan keeps the first error lines and where each full log is for it.
Nothing runs again by itself: **Retry** on the card, or your next message,
carries the plan on, a message answered first. While the AI is still
explaining, the card shows that turn with **Stop**, and **Retry** waits for it
to end. After a failure it is one more fix (the AI is told what failed, fixes
it, and the Review and Deslop and the final check run again); after a check
that couldn't run, the final check runs again.
In a **Custom** chat a failed final check gets no fix, neither by itself nor
from your message: the plan waits, and **Retry**, **Resume** or your next
message (answered first) runs the same check again, unchanged. To have the AI
fix it, choose Senior, Junior or Auto in the chat, then **Retry**.
A chat can turn the full test suite off with **Run full test suite after plan**
in [Chat settings](chat-settings.md#run-full-test-suite-after-plan): then
Vibe64 runs only the project's quick check (`jskit check` for a JSKIT project,
a few seconds) in the workspace before saving, where the host has one, and the
plan is Done once it passes (at once where the host has none).
While the plan is being built, the whole Verification is refused to the AI: Vibe64
runs it itself. The one exception is the code before the plan's changes: the AI
may run the whole Verification from a worktree of the commit the plan starts
from, with nothing changed, to measure the suite before its work.

Checklist wording stays stable while the marks update during development. The AI
never leaves a built item empty, and a partly done item stays empty. Review moves
an item back to built or to not done yet when its evidence is missing or it
regressed. The implementing turn records supporting evidence and blockers in
Progress. The plan's Review and Deslop checks the marks against that evidence and
explicitly completes the artifact only after verifying every agreed acceptance
requirement. Vibe64 refuses to complete a plan while any item is not done yet or
only built, and the refusal names each such item and its mark, so the review
proves it or leaves the plan active with the gap in Progress. A finished turn or a fully ticked checklist alone does not complete a
plan. Updates appear while the viewer is open.

The AI ticks each item the moment it is built and its own checks pass, not at
the end of its turn, and the last item too. It never asks you whether to start
the plan's Review and Deslop, save or run the full test suite: the review is
the plan's next step once every item is proven, the final check follows it, and
Vibe64 saves the work when that check passes. When work on one item also builds others (a foundation
item, say, that the later items use), it walks the whole checklist and
half-ticks each item that is built, notes in Progress what is only partly built,
and never holds every tick until the first item is finished. Senior splits a
foundation that other items build on into its own item, and keeps items small,
so as many as possible can run together. If a turn changed the session's files and moved no item (no
tick, State or Checked line), Vibe64 refuses its report and tells the AI to
update the plan first; writing Progress alone doesn't count.

### When every item is proven

Only proven items go to Review and Deslop. The implementing turn reports the
plan finished once every item is proven (`- [x]`); Vibe64 refuses that report
while an item is still not built or only built, or its recorded check doesn't
prove it on the code as it is now, naming each, and the turn goes on proving them. The bar then reads, for example, **Plan: working · 5 of 5
built, 3 proven**. A plan that was already in its Review and Deslop with items
only built when this rule came goes back to them the same way: your next
message (or **Resume**) starts the implementing turn, which hears that the
review waits for those items' proof. Then the plan's Review and Deslop starts on Senior: it verifies every
item against the work and completes the plan; then the final check runs. If the
review can't start then (a goal, a lesson), the plan waits for you (**Waiting
for you: its Review and Deslop needs your message to start**), and your next
message starts it (see
[The next step above the message box](plan-steps.md#the-next-step-above-the-message-box)).
An item whose last proof can't run in the session (a real phone, a suite only
CI runs) is proven by hand, its Checked line saying so, and the review asks you
about what stays unproven: **Needs you**, a numbered question with a
recommended answer, also written in Progress. While
an item is still open, a question from the AI leaves the plan waiting for you:
your reply carries it on.

### Talking to the AI while a plan is built

While the plan is on, your messages never stop or pause it: only **Pause**
holds it, and **Stop** ends the AI's turn, leaving the plan waiting for you.
Add something, correct the AI or steer it away from a mistake at any
time:

- While the AI's turn runs, your message joins that turn and the plan goes on.
  Sent just as that turn ends, it may get an answer of its own instead (the AI
  replies to it in a turn of its own). That answer carries the plan: nothing
  starts beside it, and once it ends the plan's next step starts by itself
  (the implementation after Senior's change, the next turn, the Review and
  Deslop, Senior's change, or the final check where an AI turn runs it), your
  message among what it reads. Neither your answer, nor a turn your message
  reached after it had said how far it got, counts as a turn without progress.
- Between two of the plan's turns, it joins the plan's next turn, which reads it
  before its own work. Where that turn's delivery is unconfirmed, your message
  checks it, so the turn goes on once. If the plan ends, waits for you, is
  paused or starts its
  final check before a turn
  received your message, the AI answers it as a request of your own (the chat
  shows **Answer my message above.**).
- Anything the AI needs from you (an answer, an OK, a choice) must be a
  numbered question, and the plan waits for you (**Waiting for you: …** with
  **It asked 2 questions. Answer below; your reply carries the plan on.**), with
  **Needs you** on the session. Your reply is the plan's next turn: the AI
  answers it first, then goes on with the plan.
- A wait is only for something outside the chat: another session's commit, a
  deploy finishing, a test machine, a release. The plan waits, saying what for
  in the AI's own words (**Waiting for: the shop session to commit its
  recordings**), and your next message carries it on as its next turn.
  Colleague's and another session's messages never carry a plan on: they are
  answered as requests of their own. A failed final check's automatic fix
  never waits: its check runs again by itself.
- **Pause** holds the plan once the AI's running turn (or the final check)
  finishes; while it is paused your messages are ordinary chat, and **Resume**
  carries the plan on.
- To change the plan mid-build, just ask (**also add X**): the running turn hands
  over to Senior, Senior changes the plan, and the build carries on by itself.

Two messages can't join a plan between its turns and are refused unsent, so you
can send them again: one with attachments (send it while the AI's turn runs, or
once the plan waits for you, is paused or ends) and a named pass (send it
once the plan is paused or ends). While the final check runs, a message goes to the AI as a request of its
own and the check runs on (see [The plan's final check](full-test-suite.md)).
Vibe64 doesn't check the plan at the end of a turn: when the work moved on and
the marks didn't, the plan shows it is behind (below).

### How current the plan is

An active plan says when the AI last brought it up to date (it ticked items,
wrote Progress or the plan) and how many of the session's files, including its connected repositories,
changed since: **Updated 47 min ago · 12 files changed since**. These are facts, not a judgement of what
is done: the count covers files Git sees (edited, added, deleted or committed,
whoever changed them), not files Git ignores such as build output. A plan from
before this record shows only when it was last saved. A
count shown with **+**, such as **1000+ files changed since**, is at least that
many.

## A plan's steps

Once approved, a plan is on until you pause it: **Working** (its items, then
its Review and Deslop), then **Checking** (its final check, unless the chat
turned it off), then **Done**; where it can't go on by itself, **Waiting for
you** with why, and once you press **Pause**, **Paused** until **Resume**. The
card above the message box says which: **Plan: working · 2 of 6 built**,
**Plan: waiting on background commands · the full test suite, part 2 of 4
(unit tests)**, **Waiting for you: the final check still fails after one fix**,
**Paused · 2 of 6 built** or **Plan done**. A waiting plan's card says
**Your next message carries the plan on.** with **Retry**: Retry goes on with
the plan's next step at once, and your next message is the plan's next turn,
answered first. A final check's wait is explained by the AI in the
chat, and its commands and error lines are the AI's to read (see [When the
plan waits for you](plan-steps.md#when-the-plan-waits-for-you)).
While the final check runs, the session is waiting on
background commands: its tab shows a busy sign with the tooltip **Waiting on
background commands**, and the session list, Colleague and agents driving
Vibe64 say so too. See [Follow a plan's steps](plan-steps.md#the-next-step-above-the-message-box).

## Automatic completion and archival

A plan is completed only when every item is proven and no question is open,
and only by its Review and Deslop, the one Senior turn Vibe64 starts once the
implementing turn reports every item proven. The review writes in Progress,
under **Item coverage**, one line for every item (lines inside a code block
don't count), naming the test and assertion
(or the proof by hand) that checks each part of the item's wording, and fixes
any part nothing checks. Vibe64 refuses to complete the plan while an item has
no such line, naming the items; a pass's plan needs it too, and also can't
complete while its ledger has an unread file. No other turn completes a plan, at any
level. Vibe64 then moves that exact Plan and Progress pair into
History. Chat shows **Completed plan archived** with **View plan history**,
which opens this session's existing viewer. The plan icon remains available and
opens History when there is no current plan. Once the plan is saved (or
archived, with automatic save off), the next queued plan starts (see [Queue
plans](#queue-plans)). With **Automatically save
changes** on (the default; see [Choose what happens once work is
finished](chat-settings.md)), Vibe64 then runs the ordinary **Save** once and
notes the result in chat. When you stop the review or it needs you, the plan
stays current, waiting for you, and nothing is saved automatically.

Nothing else runs by itself after a plan: no pass, and no review of work done
without a plan. Ask for those from [Passes](passes.md) or by typing the request
in chat; each runs as a request of its own.

The plan's Review and Deslop can update checklist ticks and Progress while reviewing the plan without preventing
completion. The agreed plan wording must still match the checked scope, and
completion uses the latest saved Plan and Progress together.

A finished implementation or an agent's handoff explanation is not completion.
Interrupted checks, unfinished plans and unrelated requests do not archive a
plan. A different plan created while its Review and Deslop runs is not archived by that review.
If automatic archival cannot be confirmed, the notice explains the problem;
inspect Current plan and History before retrying Archive. Older completed plans
are not moved retroactively just by opening or restoring a session.

Discussing a new plan leaves the current one untouched. After successful automatic
archival, there is no current plan to replace. Otherwise, explicitly choose an update or archive-and-replace; Senior asks if
that choice is unclear.

## Archive the current plan manually

1. Open **Current plan** and select **Archive** in the dialog header.
2. While the request runs, the control says **Archiving…**. On success, the viewer
   switches to **History**, where the saved plan is listed.

Archiving preserves the exact Plan and Progress pair and removes it from the current slot;
it does not mark unfinished work completed. Archive is disabled while the
assistant or its review is running. Wait for that work to finish.
A waiting or paused plan's step (its implementation or its Review and Deslop)
ends with the archived plan: nothing carries it on any more, and your next
message starts a new request.
If archiving fails, the plan stays visible and shared error feedback explains
the problem. If the plan changed, refresh the viewer before trying again.

## Read an archived plan and progress

1. Select **History**. Each entry shows its title, archive date, **Completed** or
   **Unfinished** status, and its progress, such as **4 built · 4 proven of 4
   requirements**. An empty list says
   **No archived plans**.
2. Select an entry. **History** stays selected, and **Archived · read-only** plus
   the archive date remain above the document while you scroll.
3. Select **Plan history** to return to the list, or **Current plan** to
   inspect the current document. **No current plan** means that slot is empty;
   it does not remove your history.

If there is no current plan, open an archive and select **Make current** in the
header. It says **Restoring…** while moving the plan back to the current slot,
then switches to **Current plan**. The plan reopens as **Active**, keeping its
Plan and Progress together, and disappears from History. This starts no AI work.
Archiving it later moves it back to History. Make current is disabled while the
assistant or its review is running; a competing current plan prevents the move.
If the move fails, shared error feedback explains the problem.

If a current plan already exists, either archive it first or explicitly ask Senior
in Main chat to reopen the desired archive, identifying its title and date.
Creating a new plan starts fresh Progress; it does not inherit the previous artifact's evidence. Reopening an archive retains that archive's exact Progress, including when it replaces another current plan.
If this replaces a current plan, Senior identifies which paired artifact will be archived
and confirms your choice unless you already authorized replacement. To implement
an active plan, explicitly request it in chat or select **Implement plan** on the
card above the message box, which offers it whenever a saved plan waits for
approval, in an Auto, Senior or Junior chat (that chat's role implements it),
a lesson's included. The
viewer itself has no Implement button. Asking only to change a plan (add an item,
say) never starts building it: while the plan isn't being built, every step
Vibe64 sends by itself goes on with your request as you asked it
(**Continue the request**), never with the plan's items. Only **Implement plan**,
**Resume** or the AI's own start, when you asked it in chat to build the plan,
builds it: Vibe64 refuses the AI's tick that marks an item built on a plan
nothing started, and tells it to start the plan first, so the plan stays
**Plan ready** until someone starts it.

## Loading, errors and Colleague assistance

A loading placeholder means the selected document has not arrived yet. A load
error includes **Retry**. Do not treat a partially loaded plan as the whole record.

A plan file Vibe64 cannot use (one that belongs to another account, lost its
permissions or no longer matches its saved content) never holds the plan up.
**History** then shows a warning above the list naming each such file and what
is wrong with it; the archived plan it holds is not listed, and the current plan
and every other archived plan work as usual. Cleanup keeps everything that
plan may still need. To bring it back, someone who administers the computer
gives the file back to the account Vibe64 runs as, or restores it from a backup;
it then reappears in History. When the current plan's own file is unreadable,
the plan command and the viewer refuse with that file's name and the same fix,
and so does every main chat request, in a Senior, Junior or Custom chat as in
Auto, a lesson's and a pass's included; a **Fix it with AI** chat and a
temporary chat go on.

Colleague can explain these steps and, when its plan-reading action is available
for the session, offer to read the plan or summarize the recorded work and blockers from both documents, including
how many requirements are built and how many proven, and how current the plan
is: when the AI last brought it up to date and how many files changed since,
reported as those facts, never as a guess at what is done. It can
read an archive by its history identity without starting a coding turn. It must
finish all pages of both documents before claiming to have reviewed the complete artifact.
You can also ask **“Show me this session's plan”**, or name another accessible
project and session. Colleague opens that session's Main chat and the same
**Plan and history** dialog. It selects **Current plan** when one exists,
otherwise **History**, just like the document icon. Ask to show **History** or
**Current plan** explicitly to choose that tab. On mobile it reveals chat before
opening the dialog. Select **Close plan** to return to that session's chat.

Colleague confirms opening only after your connected browser displays the dialog.
If there is no plan or history, the session is unavailable, access is denied or
loading fails, it reports that problem. Reconnect or use the normal **Retry**
control before asking again. An unsuccessful Colleague request does not prove
the session has no plan; the native plan icon remains an independent way to
check. Opening the viewer reads the plan; it never creates,
edits, approves, archives, reopens or executes one and starts no coding turn.
Explaining the workflow or offering help is not authorization to change a plan.
Colleague's plan-reading action cannot edit or execute a plan. When you ask,
Colleague can **Archive** the current plan or **Make current** an archived one
through the same operations as the viewer's buttons, with the same limits: it
reads the whole current plan first, Archive is refused if the plan changed since
that read, Make current is refused while a current plan exists, and both wait
while the assistant or its review is running. Neither starts AI work; ask in
chat to continue a plan made current. Replacing a current plan with an archive
(reopen over it), editing and executing remain explicit Main-chat requests.

## Auto roles and workflow

For Senior/Junior routing, implementation, review, Deslop, the UI pass, scope deferral and
Stop, Pause and Resume, read [Choose Auto roles and follow the
workflow](auto-workflow.md). Plan and Progress remain one paired artifact.


Older history may have no separate Progress document. Its original inline evidence remains exact in Plan; the Progress tab explains that absence. Opening it never rewrites or splits old history. If a mutation reports that an offline upgrade is required, ask the installation operator to stop writers, back up and apply the candidate state upgrade. Do not edit private plan files or replace a history entry to bypass the error. A changed Plan or Progress revision requires a fresh paired read before retry.
