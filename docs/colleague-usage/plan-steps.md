# Follow a plan's steps

Once you approve a plan in a session's Main chat, it runs through its steps on
its own, and the next step above the message box says how far it is. To read the plan
itself, its progress and its history, see [View a plan and its
history](plans.md).

## A plan's steps

A plan goes through three steps: **Implementation**, **Review and Deslop** and
**Completed**. Once you approve it (**Implement plan**, or by asking in chat),
it runs to the end on its own; only a question for you or **Stop** pauses it.
A plan has no list of passes, and no pass runs after it: run passes from
[Passes](passes.md) when you want them.

- **Implementation**: the plan stays here until every item is built (`- [~]`).
  A plan is split finely: its items are small and name their real
  dependencies, so as many as possible are ready together. The implementer
  works every ready item at the same time, each with its own helper or
  subagent, and splits each item again into subagents; pieces that share
  files, a database or a Preview, or need another's result, run one after
  another. Each turn
  starts every ready item together (every item it depends on is built) and
  marks it **Working on**; an item that needs you shows **Needs you** with the
  reason and holds back only the items that depend on it. Once an item is
  built, Vibe64 runs the tests the item names (red on the code before the
  plan's changes, then green), and only that run shows **Built, tests pass**
  (see [Checklist marks and item statuses](plans.md#checklist-marks-and-item-statuses)).
  It runs each item's own focused checks, never the full test suite: no step
  of a plan runs it, and a turn that runs it in the shell has its report
  refused, naming the command. Its turn reports the plan finished once every item is built
  (a handoff, or Senior's own complete), and Vibe64 refuses that report while
  an item is still not built, naming each one. It also refuses a turn's
  report when the turn changed files and moved no item. When the plan changes during
  Implementation, because the implementer hands an item to Senior to correct,
  you ask for a change, or Senior corrects one, the chat says **Senior is
  changing the plan. Implementation continues once the change is saved.**,
  shows **Senior changes the plan.**, and once Senior has saved the change
  Vibe64 continues the implementation in a new turn without you asking. After
  **Stop**, a change you ask for waits for **Continue** like any other paused
  work.
- **Review and Deslop**: the one step Vibe64 starts by itself. Once the
  implementing turn's report is accepted, Vibe64 starts one turn on Senior
  (not configurable; a **Custom** chat runs it on its own Custom model). It
  reads every page of Plan and Progress, checks the plan's changes against
  them, verifies every item against the code as it is now, fixes what it finds
  within the plan, each fix proven by a test that failed first, then deslops
  the same changes without changing what they do, runs the focused tests for
  what changed and full-ticks each item its review proves. Genesis's own
  Review and Deslop requests over the plan's changes end its message. It never
  runs the full test suite: the plan's Verification ran it once just before
  (see [The plan's Verification](full-test-suite.md)), and its message says how
  that went. It ends **Done**, completing the plan, **Needs
  you** (numbered questions with a recommended answer each), or hands
  substantial rework back to the implementation, whose next finished report
  starts a fresh Review and Deslop. If it can't start when the plan is
  finished (a goal, a message of yours since the turn began, a question the
  turn asked, a refused delivery), it waits for your **Continue**; nothing
  decides it again at a later turn's end. Fix it with AI and lessons never run
  it.
- **Completed**: once the review has proven every item and completed the plan,
  Vibe64 archives it and saves it when **Automatically save changes** is on;
  nothing asks you anything more. When the plan's Verification passed where the
  host runs checks, Vibe64 records Review and Deslop as completed in Genesis,
  but only when it can prove the plan's review
  covered exactly what Genesis's own **Since last** runs would have; see [Mark
  Review and Deslop done after a plan](passes.md#mark-review-and-deslop-done-after-a-plan).

**Continue**, above the message box, resumes a paused or waiting plan from the
plan as it now is, including after items changed while it waited, and starts
the Review and Deslop of a built plan (every item built, nothing waiting).

### The next step above the message box

While a plan is open, one card above the message box says how far it is, read
from the plan itself each time it changes. When something waits, the card says
what waits and why, and offers the one action that carries it on. It has at
most one filled button, and that button is **Continue** wherever work waits to
go on. It is the only **Continue** in the chat: the Passes list and the
**Goal** menu send you to it.

The card is one row: its icon, its headline, **More** and its actions. The
headline never wraps, so a long item never takes over the chat's height: where
it runs out of room it ends in "…", as in **Plan: 2 of 6 built, 0 tested ·
working on: On a computer: a panel beside the …**. It starts with what waits or runs
(**Paused:**, **Stopped at 13:32:**, **Needs you:**), so the cut never takes
that. To read the whole line (the item's full
title and any **· 17 files changed since the plan's last update**), point at
it; with the keyboard, Tab reaches a cut line and shows it too. On a phone or
tablet, press and hold the line: the whole of it shows until a moment after you
lift your finger. A tap does nothing. Screen readers read the whole line.

**More** opens the rest of what the card says: its supporting line, what comes
next, why an action waits and its **Details**. On a phone it also holds the
secondary actions the row has no room for (**View plan**, **Don't start it**);
**Stop** and **No** always stay on the row. The card closes again whenever the
step changes. An action's error stays in view on the row, cut to one line, and
**More** shows the whole of it.

| The card says | Its actions | When |
|---|---|---|
| **Plan: 1 of 6 built, 0 tested · working on: Replies join their thread and Credit grants · blocked: Storage bucket** | none | How far the plan is: how many items are built, how many a test run Vibe64 recorded passed, every item being worked on (or ready to start) and every item that needs you. Titles show as plain words, without Markdown |
| **Plan: Review and Deslop** | **Stop** | Every item is built and the plan's Review and Deslop runs |
| **Plan built: ready for Review and Deslop** and **Continue starts it.** | **Continue** | Every item is built and nothing runs or waits for the plan: the request that built the plan ended without reporting it finished, or a new message replaced it. **Continue** starts the Review and Deslop on Senior (a **Custom** chat's on its Custom model). During a goal, in a lesson or in Fix it with AI it isn't offered |
| **After the restart: Review and Deslop** and **It starts by itself.** | **Don't start it** | A planned restart paused the plan's next step (here its Review and Deslop; also an item): it starts by itself once the restart is over (see [Auto workflow](auto-workflow.md)). **Don't start it** keeps it from starting |
| **Needs you: 1 of 6 built, 0 tested · Replies join their thread** and **It asked 2 questions. Answer below; your reply goes back to it.** | **Stop**, while the work waits for your reply | The chat waits for your answers; your reply moves the plan on. **Stop** ends the waiting work instead of answering it, and **Continue** then carries it on |
| **Paused: 1 of 6 built, 0 tested · Replies join their thread** and **Stopped by Ana at 14:03. Continue carries it on, or send a message to do something else.** | **Continue** | Someone pressed **Stop**. The card names who stopped it, by their display name (never an email; **Stopped by someone** when they have none), and when, on your own clock; **Stopped by the application** when no person did. The card names what is paused: the item, **Review and Deslop** or **changing the plan** |
| **Paused: Review and Deslop** (or **Paused: 1 of 6 built, 0 tested · Replies join their thread**) and **Stopped by Ana at 14:03. Continue carries it on.** | **Continue** | Someone stopped the plan's Review and Deslop, or one of its items, and then sent a message: the message is answered as its own turn, and the plan stays paused until you press **Continue** |
| **Stopped at 13:32: 1 of 6 built, 0 tested · Replies join their thread** and the reason, such as **The connection to the AI was lost.** | **Continue**, **Stop** | Nobody stopped it, but its next step didn't start. It doesn't go on by itself: press **Continue**. **Stop** keeps it from starting |
| **Stopped: …** and **Vibe64 continues it at 13:35.** | **Continue**, **Stop** | Vibe64 continues it by itself at that time; **Continue** does it now |
| **Waits for an AI account: …** and **It continues by itself once an AI account you can use is set in AI Accounts.** | **Stop** | The AI account stopped it; see [Coding agent recovery](coding-agent-recovery.md#when-a-turn-is-interrupted) |
| **Did the AI get 1 of 6 built, 0 tested · Replies join their thread?** | **Check delivery** | Vibe64 couldn't confirm the AI got the step; **Check delivery** asks again without sending it twice |
| **Plan ready: 6 items** and **Implement plan starts Replies join their thread and Credit grants.** (every item ready to start) | **Implement plan**, **View plan** | Senior made the plan; it waits for your go-ahead, also after other messages you send meanwhile, or an answer you stop: nothing implements it before you approve it |
| **Plan: running its Verification** | none | Every item is built and the plan's Verification runs, once, before its Review and Deslop; see [The plan's Verification](full-test-suite.md) |
| **Plan finished** | none | The plan is completed and not yet archived |

**Details**, inside **More**, holds the request's status and error, and
**Report a problem** shows when the request has an error.

While an answer is running, while your message is sent, or while your spoken
message is taken, the card's button stays greyed out with the reason under it:
**Continue is available when this answer ends.** (or **… once your message is
sent**, **… once your spoken message is sent**); the plan still doesn't go on
by itself after it. **Check delivery** stays available. A pressed button shows
**Continuing…**, **Starting…** or **Checking…** until it is sent. If Vibe64
refuses it, the reason shows beside the button and at the bottom of the
screen.

A message you send while the plan's turn runs joins that turn. If the AI
service ends the turn just as your message reaches it (for example because the
signed-in AI account changed) and your message starts a turn of its own, that
turn carries on the plan's step: the plan stays where it was, and moves on by
itself when that turn ends. Only **Stop** pauses it.

After **Stop** at one of the plan's items or at its Review and Deslop, the plan
stays paused until you press its own **Continue** above the message box (or ask
Colleague to continue that session's plan, which it does only when you ask). A
message you send meanwhile, whatever it asks, is answered as its own turn, and
its AI is told the plan stays paused: when its turn ends Vibe64 builds no item
and starts no review by itself, and the card still says **Paused: Review and
Deslop** (or the items, such as **Paused: 1 of 6 built, 0 tested · Replies
join their thread**) with **Continue**. **Continue** at a paused item goes on
with the plan's implementation, every ready item together; the chat shows
**Continue implementing the plan.** A server restart, a reload or reconnecting
does not continue it either.

A plan you haven't approved yet has not started, so **Stop** pauses nothing of
it: in Auto, while Senior's plan waits for **Implement plan**, stopping an
answer to another message leaves the card at **Plan ready** with **Implement
plan**, and the plan's **Continue** refuses to start it. Only your approval
starts it: **Implement plan**, or asking for it in chat, once that message's
turn works the plan. Waits you did not cause (an AI account's usage limit or
sign-out, an interrupted turn) keep going on as described above.

The card updates as items are ticked. While files changed since the AI last
brought the plan up to date, it adds that count, such as **Plan: 0 of 10
built, 0 tested · working on: Store threads · 12 files changed since the
plan's last update**:
a plan behind its work never looks current. A plan with no checklist items
shows no card for the plan.
