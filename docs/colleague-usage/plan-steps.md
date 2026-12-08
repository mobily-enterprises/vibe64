# Follow a plan's steps

Once you approve a plan in a session's Main chat, it runs through its steps on
its own, and the next step above the message box says how far it is. To read the plan
itself, its progress and its history, see [View a plan and its
history](plans.md).

## A plan's steps

Once you approve it (**Implement plan**, or by asking in chat), a plan is
**Building**, then **Checking**, then **Done**; or **Stopped**, with one reason,
until you choose **Fix it** or **Retry**. Nothing else moves it, and nothing
moves a stopped plan on by itself. A plan has no list of passes, and no pass
runs after it: run passes from [Passes](passes.md) when you want them.

- **Building**: the plan's items, then its Review and Deslop.
  - The items: a plan is split finely, its items small and naming their real
    dependencies, so as many as possible are ready together. The implementer
    works every ready item at the same time, each with its own helper or
    subagent; pieces that share files, a database or a Preview, or need
    another's result, run one after another. Each turn starts every ready item
    together and marks it **Working on**; an item that needs you shows
    **Needs you** with the reason. Once an item is built, Vibe64 runs the tests
    the item names (red on the code before the plan's changes, then green), and
    only that run shows **Built, tests pass** (see [Checklist marks and item
    statuses](plans.md#checklist-marks-and-item-statuses)); its failure stops
    nothing. No turn runs the full test suite, and a turn that runs it in the
    shell has its report refused, naming the command. Each turn the AI ends
    with **continue** starts its next turn, for as long as the turns make
    progress. When the implementer hands an item to Senior to correct, the chat
    says **Senior is changing the plan. Implementation continues once the
    change is saved.**, and the implementation goes on once Senior saves it.
  - The Review and Deslop, Building's last step: once the implementing turn
    reports every item built (Vibe64 refuses that report while an item is not
    built, naming each one), one turn on Senior (a **Custom** chat runs it on
    its own Custom model) reads every page of Plan and Progress, checks the
    plan's changes against them, verifies every item against the code as it is
    now, fixes what it finds within the plan, each fix proven by a test that
    failed first, then deslops the same changes without changing what they do,
    runs the focused tests for what changed, full-ticks each item its review
    proves and completes the plan. Genesis's own Review and Deslop requests over
    the plan's changes end its message. Substantial rework goes back to the
    implementation, whose next finished report starts a fresh Review and
    Deslop. Fix it with AI and lessons never start it by themselves.
- **Checking**: the plan's final check, the project's whole Verification, runs
  once, every part of it, and reports every part that fails (see [The plan's
  final check](full-test-suite.md)).
- **Done**: the final check passed. Vibe64 archives the plan and saves the work
  when **Automatically save changes** is on; nothing asks you anything more.
  Where the host runs checks, Vibe64 records Review and Deslop as completed in
  Genesis, but only when it can prove the plan's review covered exactly what
  Genesis's own **Since last** runs would have; see [Mark Review and Deslop done
  after a plan](passes.md#mark-review-and-deslop-done-after-a-plan).
- **Stopped**: a part of the final check failed, the check couldn't run, you
  sent a message, you pressed **Stop**, the AI asked you something, the AI ended
  its turn without finishing, two turns made no progress, or the AI's turn was
  interrupted (a lost connection, a usage limit, a sign-in, the editor stopping
  unexpectedly). **Retry** goes back to where it stopped: the final check runs
  again, or Building's next turn. Where something failed, **Fix it** goes back
  to Building with the AI told what failed.

### The next step above the message box

While a plan is open, one card above the message box says where it is, read
from the plan's own state each time it changes: **Building**, **Checking**
(the final check), **Done**, or **Stopped** with its reason. Nothing moves a
stopped plan on by itself: you choose what happens next.

The card is one row while the plan runs or waits for you: its icon, its
headline, **More** and its actions. The headline never wraps, so a long item
never takes over the chat's height: where it runs out of room it ends in "…".
To read the whole line (an item's full title and any **· 17 files changed
since the plan's last update**), point at it; with the keyboard, Tab reaches a
cut line and shows it too. On a phone or tablet, press and hold the line: the
whole of it shows until a moment after you lift your finger. A tap does
nothing. Screen readers read the whole line.

**More** opens the rest of what the card says: its supporting line, why an
action waits and its **Details** (the request's status and error, with
**Report a problem** when the request has an error). On a phone it also holds
**View plan**; **Stop** always stays on the row. The card closes again
whenever the step changes. An action's error stays in view on the row, cut to
one line, and **More** shows the whole of it.

| The card says | Its actions | When |
|---|---|---|
| **Plan ready: 6 items** and **Implement plan starts Replies join their thread and Credit grants.** | **Implement plan**, **View plan** | Senior made the plan; it waits for your go-ahead, also after other messages you send meanwhile: nothing builds it before you approve it |
| **Plan: building · 2 of 6 built** | **Stop**, while the AI's turn runs | The AI builds the plan's items, then runs its Review and Deslop. It goes on from turn to turn by itself |
| **Plan: final check · part 2 of 4 (unit tests)** (or **Plan: final check**, when the host doesn't say which part runs) | none | Vibe64 runs the project's whole Verification, one part after another, every part, and reports every part that fails; see [The plan's Verification](full-test-suite.md) |
| **Plan stopped: unit tests failed** | **Fix it**, **Retry** | Something stopped the plan; the card is the one message below |
| **Plan is paused. A message was received. Press 'Resume'.** | **Resume** | A message arrived (yours, or one another session or the orchestrator sent) while the plan was building or checking: it went to the AI at once, and the plan paused. **Resume** carries the plan on from where it paused, as **Retry** does for other stops; while the AI's answer runs it is greyed out, with no line under it |
| **Needs you: 1 of 6 built, 0 tested · Replies join their thread** and **It asked 2 questions. Answer below; your reply goes back to it.** | **Stop**, while the work waits for your reply | The AI asked you something; your reply goes back to it |
| **Did the AI get …?** | **Check delivery** | Vibe64 couldn't confirm the AI got the step; **Check delivery** asks again without sending it twice |
| **Plan done** | none | The plan passed its final check and is completed |

#### When the plan stops

A stopped plan's card is not a row: it is one message, all of it in view, on
a phone too:

- what stopped it, such as **Plan stopped: unit tests failed**, and in plain
  words, such as **The plan's final check failed in one part: unit tests
  (npm test) exited 1; its log: vibe64-helper check follow c-8.**
  (with several failing parts, each is named, with its files and log);
- the failing part's first error lines, in a monospace block (a few lines,
  never the whole log);
- where the full log is: **Full log:** and the command that follows it, such
  as `vibe64-helper check follow c-1234`, with a copy button (run it in the
  session's terminal);
- **Retry** and **Fix it**, the one filled button. Nothing else is offered.

What stops a plan, each with its own words after **Plan stopped:**: a part of
the final check failed; the check couldn't run; you
pressed **Stop**; the AI asked you something; the AI ended its turn without
finishing; 2 turns went by without progress; or the AI's turn was interrupted
(a lost connection, a usage limit, a sign-out). A message that arrives pauses
it instead, and its card is the one line **Plan is paused. A message was received. Press 'Resume'.** with
**Resume** alone.

- **Fix it** sends the plan back to building, and the AI is told what stopped
  it: the message, the first error lines and where the full log is. The chat
  shows **Fix what stopped the plan.** as your message.
- **Retry** (and **Resume**, after a message) continues the step the plan
  was in: a stopped final check, or a plan its Review and Deslop already
  completed, runs the whole Verification again; a plan with every item built
  goes on with its Review and Deslop; otherwise the AI goes on building, told
  that nothing failed. It never reopens a completed plan. The chat shows **Resume the plan where it stopped.** as your message.

Typing a button's words as your whole message (**Fix it**, **Retry**,
**Resume**, in any case, with or without a full stop) does what the button
does: nothing goes to the AI. Any other message goes to the AI as usual.

Pressed, the button keeps its place and says **Starting…** until Vibe64
takes it; refused (the plan isn't stopped any more, say), the
reason shows beside the buttons and at the bottom of the screen. While an
answer is running or your message is sent, the buttons stay greyed out with
the reason under them, such as **Fix it is available when this answer ends.**

The chat never refuses a message because of the plan: a message you send
while it builds goes to the AI at once, and the plan pauses with
**Plan is paused. A message was received. Press 'Resume'.**; nothing goes on with it until you press
**Resume**. A message during the final check goes to the AI too, but the check
runs on to its end: only **Stop** stops a check. A server restart keeps the plan where it
was: a build goes on with its turn, and a final check runs again from its
first part.

The newest **Workflow details** in the chat (the closed note under an AI turn)
also say where the plan is now, in the same words as the card, such as **Plan:
final check · part 2 of 4 (unit tests)**.

The card updates as items are built. While files changed since the AI last
brought the plan up to date, it adds that count, such as **Plan: building · 0
of 10 built · 12 files changed since the plan's last update**: a plan behind
its work never looks current. A plan with no checklist items shows no card for
the plan.
