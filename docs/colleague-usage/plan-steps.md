# Follow a plan's steps

Once you approve a plan in a session's Main chat, it runs through its steps on
its own, and the next step above the message box says where it is. To read the plan
itself, its progress and its history, see [View a plan and its
history](plans.md).

## A plan's steps

A plan goes through four steps: **Implementation**, **Senior review**,
**Passes** and **Completed**. Once you approve it (**Implement plan**, or by
asking in chat), it runs to the end on its own; only a question for you or
**Stop** pauses it.

- **Implementation**: the plan stays here until every item outside Passes is
  built (`- [~]`). Junior works the items in the plan's order; it does one
  earlier only when the plan says another depends on it, and records why in
  Progress. It runs each item's own focused checks, never the full test suite:
  no step of a plan runs it.
  Vibe64 refuses Junior's report that it has finished while an item is still
  not done, naming the item. When the plan changes during Implementation,
  because Junior hands an item to Senior to correct, you ask for a change, or
  Senior corrects one, the chat says **Senior is changing the plan.
  Implementation continues once the change is saved.**, shows **Senior changes
  the plan.**, and once Senior has saved the change Vibe64 continues the
  implementation in a new turn without you asking. After **Stop**, a change you
  ask for waits for **Continue** like any other paused work.
- **Senior review**: one review of the plan's changes. After Junior's
  implementation in **Auto**, and in a **Senior** chat, it starts by itself once
  every item outside Passes is built, whatever the turn that built the last one
  reported: finished, waiting, a question for you about the passes or Save, or
  nothing. Senior reads them
  against Plan and Progress, checks that they make sense and do what each item
  says, verifies every item outside Passes against the code as it is now, runs
  the focused tests for what changed, fixes what it finds within the plan, each
  fix proven by a test that failed first, and full-ticks each item its review
  proves. When the plan's next pass is **Review** (it is first unless you moved
  it), the same turn runs it: the chat shows **Senior reviews the plan and runs
  its Review pass.**, Senior judges the changes as Genesis's Review asks (the
  tests prove each change, the gaps, the costs) and full-ticks the Review item
  too, and Vibe64 runs no separate Review turn after it. The step is **Done**
  only when every item outside Passes and that Review item are ticked; Vibe64
  refuses Done before, naming what is open. A plan with no Review next keeps
  the review alone (**Senior reviews the plan.**). It never runs the full test
  suite. It ends **Done** or **Needs you** (numbered questions with a
  recommended answer each), or hands substantial rework back to Junior, after
  which the same review step runs again.
- **Passes**: each other item in the plan's Passes section runs in its own
  Senior turn, in order; see [A plan's passes](passes.md#a-plans-passes). A
  plan whose Senior review ended before this rule (its Review not yet run)
  runs its Review here once, as its own pass. A pass never
  runs the full test suite either, and a pass Genesis records waits for your
  answer about it before it is recorded as completed.
- **Completed**: once every item and every pass is ticked and no question is
  open, Vibe64 completes the plan and archives it, and saves it when
  **Automatically save changes** is on. Then it asks you once: **Run the full
  test suite?**; see [The full test suite](full-test-suite.md).

**Continue**, above the message box, resumes a paused or waiting plan from the
plan as it now is, including after items changed while it waited, and starts
Senior's review of a built plan that nothing is reviewing.

### The next step above the message box

While a plan is open, one card above the message box says where it is, read
from the plan itself each time it changes. When something waits, the card says
what waits and why, and offers the one action that carries it on. It has at
most one filled button, and that button is **Continue** wherever work waits to
go on. It is the only **Continue** in the chat: the Passes list and the
**Goal** menu send you to it.

The card's first line, its headline, always stays on one line, so a long item
never takes over the chat's height: where it runs out of room it ends in "…",
as in **Plan: implementing item 3 of 6, On a computer: a panel beside the …**.
The rest of the card keeps its place, **Stop** beside the headline. To read the
whole line (the item's full title and any **· 17 files changed since the
plan's last update**), point at it; with the keyboard, Tab reaches a cut line
and shows it too. On a phone or tablet, press and hold the line: the whole of it
shows until a moment after you lift your finger. A tap does nothing. Screen
readers read the whole line.

| The card says | Its actions | When |
|---|---|---|
| **Plan: implementing item 2 of 6, Replies join their thread** | none | Item 2 is the first one not built yet |
| **Plan: Senior review** | none | Every item is built, not every one proven yet, and Senior is reviewing it |
| **Plan: Senior review and Review pass** | none | The same, and the review runs the plan's Review pass in that turn: one step, until the items and the Review item are ticked |
| **Plan: ready for Senior review** and **Continue starts it.** | **Continue** | Every item is built and nothing runs or waits for the plan's review: after a Junior chat, or when the request that built the plan ended or a new message replaced it. **Continue** starts Senior's review on your **Senior** model, in a Junior chat too, and the plan's passes follow it (**Plan: ready for Senior review and Review pass** when the review runs the Review pass too). During a goal, and in a **Custom** chat, which only reads a plan, the card says **Plan: ready for Senior review, ask Senior to start it** and offers nothing |
| **Next: Senior review, when this answer ends** and **It starts by itself.** | **Don't start it** | Another answer came before the plan's next step (here Senior's review; also an item or a pass): it starts by itself once that answer ends (see [Auto workflow](auto-workflow.md)). **Don't start it** keeps it from starting; the message box's **Stop** stops the running answer and this step with it |
| **Running Review (deep)** and **Pass 1 of 9, then 8 more passes.** | **Stop** | A pass of the plan runs. **Stop** is the message box's own: it stops the pass and quits the passes, so none starts by itself. Any other running step (an item, Senior review) has **Stop** the same way |
| **Passes stopped at Review (deep)** and **7 passes left. Continue restarts the passes from Review (deep).** | **Continue** | You stopped the plan's passes at that pass; only **Continue** restarts them from it. A message you send meanwhile is answered as its own turn and the card stays, while its answer runs too (then with **Stop** for that answer, and **Continue** greyed out until it ends): no message, and nothing Vibe64 does by itself, starts the passes again |
| **Plan: 0 of 9 passes done** and **Next: Review (deep), then 8 more passes.** | **Continue** | The plan is at its passes and nothing runs or waits: **Continue** runs the next pass |
| **Item 2 of 6, Replies join their thread needs you** and **It asked 2 questions. Answer below; your reply goes back to it.** | **Stop**, while the work waits for your reply | The chat waits for your answers; your reply moves the plan on. **Stop** ends the waiting work instead of answering it, and **Continue** then carries it on |
| **Item 2 of 6, Replies join their thread paused** and **Stopped by Ana at 14:03. Continue carries it on, or send a message to do something else.** | **Continue** | Someone pressed **Stop**. The card names who stopped it, by their display name (never an email; **Stopped by someone** when they have none), and when, on your own clock; **Stopped by the application** when no person did. The card names what is paused: the item, **Senior review** or **Senior review and Review pass**, **changing the plan**, or a pass with its scope, such as **Review (deep)** |
| **Senior review paused** (or **Item 2 of 6, Replies join their thread paused**) and **Stopped by Ana at 14:03. Continue carries it on.** | **Continue** | Someone stopped Senior's review of the plan, or one of its items, and then sent a message: the message is answered as its own turn, and the plan stays paused until you press **Continue** |
| **Item 2 of 6, Replies join their thread stopped at 13:32** and the reason, such as **The connection to the AI was lost.** | **Continue**, **Stop** | Nobody stopped it, but its next step didn't start. It doesn't go on by itself: press **Continue**. **Stop** keeps it from starting |
| **… stopped** and **Vibe64 continues it at 13:35.** | **Continue**, **Stop** | Vibe64 continues it by itself at that time; **Continue** does it now |
| **… waits for an AI account** and **It continues by itself once an AI account you can use is set in AI Accounts.** | **Stop** | The AI account stopped it; see [Coding agent recovery](coding-agent-recovery.md#when-a-turn-is-interrupted) |
| **Did the AI get item 2 of 6, Replies join their thread?** | **Check delivery** | Vibe64 couldn't confirm the AI got the step; **Check delivery** asks again without sending it twice |
| **Paused: Senior review. Send a message to go on** (or **Waiting: …**) | none | Paused or waiting with nothing to press, outside the plan's items, passes and its Senior review (a review of other work, say); your next message moves it on |
| **Plan ready: approve it to start item 1 of 6, Replies join their thread** | none here | The line in a problem report, or where the card is not shown, for a plan Senior made in Auto that you haven't approved yet |
| **Paused: Security pass (whole app). Choose Continue to go on** | none here | The line in a problem report, or where the card is not shown, for an item, a pass or Senior's review of the plan that you stopped, such as **Paused: item 2 of 6, Replies join their thread. Choose Continue to go on**: only the plan's **Continue** goes on |
| **Plan ready** and **Implement plan starts item 1 of 6, Replies join their thread.** | **Implement plan**, **View plan** | Senior made the plan; it waits for your go-ahead, also after other messages you send meanwhile, or an answer you stop: nothing implements it before you approve it |
| **Plan finished** and **9 of 9 passes done.** | none | The plan is completed and not yet archived |

At a plan's passes the card adds where the plan is, such as **Next: Review
(deep), then 8 more passes · 0 of 9 done**. **Details**, closed until you open
it, holds the request's status and error, and **Report a problem** shows when
the request has an error.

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

After **Stop** at one of the plan's items, at one of its passes or at Senior's
review of the plan, the plan stays paused until you press its own **Continue**
above the message box (or **Run again**, **Restart from the first pass** or
**Run** in **Passes**, or ask Colleague to continue that session's plan, which it
does only when you ask). A message you send meanwhile, whatever it asks, is
answered as its own turn, and its AI is told the plan stays paused: when its
turn ends Vibe64 builds no item and starts no pass, review or plan check by
itself, and the card still says **Passes stopped at …** (or **Senior review
paused**, or the item, such as **Item 2 of 6, Replies join their thread
paused**) with **Continue**. **Continue** at a paused item goes on with the
plan's implementation from its first item not yet built; the chat shows
**Continue implementing the plan.** A server restart, a reload or reconnecting
does not continue it either.

A plan you haven't approved yet has not started, so **Stop** pauses nothing of
it: in Auto, while Senior's plan waits for **Implement plan**, stopping an
answer to another message leaves the card at **Plan ready** with **Implement
plan**, and the plan's **Continue** refuses to start it. Only your approval
starts it: **Implement plan**, or asking for it in chat, once that message's
turn works the plan. Waits you did not cause (a pass that can't run, an AI account's usage
limit or sign-out, an interrupted turn) keep going on as described above.

The card updates as items are ticked. While files changed since the AI last
brought the plan up to date, it adds that count, such as **Plan: implementing
item 1 of 10, Store threads · 12 files changed since the plan's last update**:
a plan behind its work never looks current. A plan with no checklist items
shows no card for the plan.
