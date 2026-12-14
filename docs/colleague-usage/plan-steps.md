# Follow a plan's steps

Once you approve a plan in a session's Main chat, it runs through its steps on
its own, and the next step above the message box says how far it is. To read the plan
itself, its progress and its history, see [View a plan and its
history](plans.md).

## A plan's steps

Once you approve it (**Implement plan**, or by asking in chat, when the AI
starts it before its first piece of work), a plan is
**Building**, then **Checking**, then **Done**; or **Stopped**, with one reason,
until you choose **Fix it** or **Retry**. Nothing else moves it, and nothing
moves a stopped plan on by itself; only a failed final check gets one fix by
itself (Vibe64 sends **Fix it** for you, shown in the chat as Vibe64's) before it stops. A plan has no list of passes, and no pass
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
    reports every item proven (Vibe64 refuses that report while an item is not
    built or only built, naming each one), one turn on Senior (a **Custom** chat runs it on
    its own Custom model) reads every page of Plan and Progress, checks the
    plan's changes against them, verifies every item against the code as it is
    now, fixes what it finds within the plan, each fix proven by a test that
    failed first, then deslops the same changes without changing what they do,
    runs the focused tests for what changed and completes the plan. Genesis's own Review and Deslop requests over
    the plan's changes, since the commit the plan started from, end its
    message; never a run of either pass over the whole app. A plan with no
    recorded starting commit gets no Genesis request, and the AI's reply says
    so. Substantial rework goes back to the
    implementation, whose next finished report starts a fresh Review and
    Deslop. Fix it with AI and lessons never start it by themselves.
- **Checking**: the plan's final check, the project's whole Verification, runs
  once, every part of it, and reports every part that fails; once 20 tests
  have failed, no further part starts (see [The plan's final
  check](full-test-suite.md)). While it runs, the session is waiting on
  background commands, and says so wherever its state shows. With **Run full
  test suite after plan** off in [Chat settings](chat-settings.md#run-full-test-suite-after-plan),
  there is no Checking: the plan is Done as soon as its Review and Deslop
  completes it.
- **Done**: the final check passed (or was off for this chat). Vibe64 archives the plan and saves the work
  when **Automatically save changes** is on; nothing asks you anything more.
  A plan that was a pass's run finishes the pass as it is archived: Genesis
  records the pass in a **Pass finished** commit of its own, and Save keeps
  the pass's work, ending with that record, as a commit of its own on main.
  Archiving a completed plan yourself (after its final check stopped, say)
  finishes its pass the same way. Saving partway through a pass, while its
  plan is still Building, Checking or Stopped, records nothing (see [When a
  pass is finished](passes.md#when-a-pass-is-finished)).
  The plan's Review and Deslop never counts as Genesis's **Review** or
  **Deslop** pass: their marks in Passes move only when you run those passes
  (see [A plan's Review and Deslop is not a
  pass](passes.md#a-plans-review-and-deslop-is-not-a-pass)).
- **Stopped**: a part of the final check failed again after its one automatic
  fix, the check couldn't run, you
  pressed **Stop**, the AI asked you something, the AI said it waits for
  something outside you, the AI ended its turn without
  finishing, two turns made no progress, or the AI's turn was interrupted (a
  lost connection, a usage limit, a sign-in, the editor stopping unexpectedly).
  Your messages never stop a plan that is being built; only **Stop** does (see
  [Talking to the AI while a plan is built](plans.md#talking-to-the-ai-while-a-plan-is-built)).
  While the plan is Checking or Stopped, nothing saves its work by itself (see
  [What the chat shows](chat-settings.md#what-the-chat-shows)).
  Anything the AI needs from you (an answer, an OK, a choice) must be a
  numbered question: reply in chat, then press **Retry**. A wait is only for
  something outside you (another session's commit, a deploy finishing, a test
  machine, a release, or a pause you asked for): it shows **Waiting for: …**,
  and the next message the session receives carries the plan on, yours,
  Colleague's or another session's.
  **Retry** goes back to where it stopped: the final check runs
  again, or Building's next turn. Where something failed, **Fix it** goes back
  to Building with the AI told what failed. The first failure of a final check
  gets that **Fix it** by itself, once, and the check then runs again by
  itself: that fix never waits. When the failure wasn't the change's (the test
  machine's load, a flaky test), the AI changes nothing and says why in the
  chat. When the check fails again or couldn't
  run on the host, the AI explains it in a turn of its own (**What failed in
  the final check?** or **Why couldn't the final check run?**), described in
  [The plan's final check](full-test-suite.md#when-it-fails).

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
| **Plan: building · 2 of 6 built** | **Stop**, while the AI's turn runs | The AI builds the plan's items. It goes on from turn to turn by itself |
| **Plan: building · 6 of 6 built, 4 proven** | **Stop**, while the AI's turn runs | Every item is built; the AI proves the rest (their checks, or a proof by hand) before the review |
| **Plan: building · Review and Deslop** | **Stop**, while the AI's turn runs | Every item is proven: the plan's Review and Deslop runs |
| **Plan: waiting on background commands · the full test suite, part 2 of 4 (unit tests)** (or **Plan: waiting on background commands · the full test suite**, when the host doesn't say which part runs) ▶ and **Stop**, with or without an AI turn | Vibe64 runs the project's whole Verification, one part after another, every part, and reports every part that fails; **Stop** stops it and reports no failure. See [The plan's final check](full-test-suite.md) |
| **Plan stopped: tests still failing after one fix** (or **Plan stopped: the final check couldn't run**), the AI's explanation in the chat | **Fix it**, **Retry** | Something stopped the plan; see [When the plan stops](#when-the-plan-stops) |
| **Plan stopped: the AI needs your answer: reply, then press Retry** | **Retry** | The AI asked you a numbered question, as it must for anything it needs from you (an answer, an OK, a choice): reply in chat, then press **Retry**; your reply alone doesn't carry the plan on. The session shows **Needs you** |
| **Waiting for: the shop session to commit its recordings** (the AI's own words) and **The next message carries the plan on, yours or another session's.** | none | The AI said its plan waits for something outside you: another session's commit, a deploy finishing, a test machine, a release, or a pause you asked for. The next message the session receives, yours, Colleague's or another session's, carries the plan on as its next turn. The session doesn't show **Needs you** |
| **Plan is paused. A message was received. Press 'Resume'.** | **Resume** | Your message arrived while the final check ran in an AI turn rather than on the host's check runner, between that check's turns: it went to the AI at once, and the plan paused. **Resume** carries the plan on from where it paused, as **Retry** does for other stops; while the AI's answer runs it is greyed out, with no line under it, since the final check it runs again never runs beside an answer. A plan being built never pauses for a message |
| **Needs you: 1 of 6 built, 0 tested · Replies join their thread** and **It asked 2 questions. Answer below; your reply goes back to it.** | **Stop**, while the work waits for your reply | The AI asked you something; your reply goes back to it |
| **Did the AI get …?** | **Check delivery** | Vibe64 couldn't confirm the AI got the step; **Check delivery** asks again without sending it twice |
| **Plan done** | none | The plan passed its final check and is completed |

#### When the plan stops

A stopped plan's card is its headline, why it stopped where no AI says it, and
its actions, all in view, on a phone too:

- what stopped it, in a few plain words, such as **Plan stopped: tests still
  failing after one fix** or **Plan stopped: the final check couldn't run**:
  never a part's internal name;
- under it, why, in Vibe64's words, only where no AI explains it: for 2 turns
  without progress, what the AI reported; for your **Stop**, a turn that ended
  or was interrupted, or a restart, what happened and what **Retry** does. A
  final check's stop, failed or not run, has no line under its headline: it is
  said once, and the AI's own message in the chat says what failed, why, what
  was tried and what to do (see [When it fails](full-test-suite.md#when-it-fails));
- **Retry** and **Fix it**, the one filled button. Nothing else is offered.

A final check's commands, check ids, file lists and error lines are never on
the card. The plan keeps them for the AI, which **Fix it** tells, which
explains them in the chat, and which you can ask about. Whatever stopped the
plan, the card is one row: the headline (two lines at most; its tooltip shows
all of it) and the buttons, with the reason under it where there is one (three
lines at most; its tooltip and the plan view show all of it). A button that
waits for the AI's answer says why in its tooltip. A real failure (a final
check that failed or couldn't run, or 2 turns without progress) turns the whole
card the error container colour, with a red stop icon. A stop that only waits
for you (your **Stop**, a turn that ended or was interrupted, your message, the
AI's question) keeps the card's usual colour and shows a clock, since nothing
failed. The plan view (**View active plan**) shows the same headline and
reason, whole, in a banner under its **Stopped** chip: red with the stop icon
for a real failure, blue with the clock for a stop that waits for you.

What stops a plan, each with its own words after **Plan stopped:**: the final
check failed again after its one automatic fix; the check couldn't run; you
pressed **Stop**; the AI ended its turn without
finishing; 2 turns went by without progress; or the AI's turn was interrupted
(a lost connection, a usage limit, a sign-out). Anything the AI needs from
you (an answer, an OK, a choice) must be a numbered question; then the card is
**Plan stopped: the AI needs your answer: reply, then press Retry**: reply in
chat, then press **Retry**. A wait is only for something outside you (another
session's commit, a deploy finishing, a test machine, a release, or a pause you
asked for): the card says what, in the AI's words (**Waiting for: …**), with no
button and the clock; the next message the session receives carries the plan
on, and nothing else is needed from you. A message of yours never
stops or pauses a plan that is being built. Only while the final check runs in
an AI turn (not on the host's check runner) does a message sent between that
check's turns pause it, and its card is the one line **Plan is paused. A
message was received. Press 'Resume'.** with **Resume** alone.

- **Fix it** sends the plan back to building, and the AI is told what stopped
  it: the message, the first error lines and where the full log is, and to look
  at the environment the checks ran in before the code, so failures the
  machine caused don't send it chasing bugs in the app. With nothing to change,
  it says why and reports the plan finished, so the Review and Deslop and the
  final check run again. The chat shows **Fix
  what stopped the plan.** as your message.
- **Retry** (and **Resume**, after a message) continues the step the plan
  was in: a stopped final check, or a plan its Review and Deslop already
  completed, runs the whole Verification again; a plan with every item proven
  goes on with its Review and Deslop; otherwise the AI goes on building, told
  that nothing failed. It never reopens a completed plan. The chat shows **Resume the plan where it stopped.** as your message.

Typing a button's words as your whole message (**Fix it**, **Retry**,
**Resume**, in any case, with or without a full stop) does what the button
does: nothing goes to the AI. Any other message goes to the AI as usual.

Pressed, the button keeps its place and says **Starting…** until Vibe64
takes it; refused (the plan isn't stopped any more, say), the
reason shows beside the buttons and at the bottom of the screen.

**Retry** and **Fix it** work while the AI's answer runs, when that answer
builds work: the answer to the message you sent after the plan stopped (such as
**Continue!**), say. Pressed, the button joins that answer, as a message you
send while the AI works does, and nothing starts beside it. The plan is
building again at once: its card shows **Plan: building · …** with **Stop**,
and the AI hears that its answer now carries the plan on (after **Fix it**,
with what stopped it). That answer's next report moves the plan on, to its
next turn or its Review and Deslop, as any of the plan's own turns does; if it
ends without saying how far it got, the plan stops again and says so, and
**Retry** goes on as usual. **Stop** stops the plan as it stops any plan being
built.

The buttons stay greyed out while an answer that can't carry the plan runs (the
AI's explanation of a failed final check, a pass, a reply that only answers),
**Retry** stays greyed out while any answer runs when its next step is the
final check (the check never runs beside an answer), and both stay greyed out
while your message is sent. Pointing at a greyed-out button (or reaching it
with Tab) shows why, such as **Retry is available when this answer ends.**;
screen readers read it too. A stopped plan
never stops you talking: the message box stays in view, and whatever you send
is answered as a conversation of its own, without moving the plan; where the
plan stopped for your answer, the AI takes it and reminds you to press
**Retry**.

A message you send while the plan is built never stops or pauses it: it joins
the AI's running turn, or, between turns, the plan's next turn (where that
turn's delivery is unconfirmed, it checks it, so the turn goes on once). If the
plan ends, stops or starts
its final check before a turn received it, the AI answers it as a request of
your own, shown as **Answer my message above.** Sent just as the AI's turn
ends, your message may get an answer of its own (the AI's reply to it is a turn
of its own, after Senior's change to the plan, say). That answer carries the
plan: the card stays **Plan: building · …**, nothing starts beside it, and once
it ends the plan's next step starts by itself, your message among what it reads:
the implementation after Senior's change, the next turn, the Review and Deslop,
Senior's change, or the final check where an AI turn runs it. Neither your
answer, nor a turn your message reached after it had said how far it got,
counts as one of the 2 turns without progress. Asking to change the plan
mid-build hands the turn over to Senior, who changes the plan, and the build
carries on by itself. Between the plan's turns a message with attachments, or a
named pass, is refused unsent and says when to send it. A message during the
final check goes to the AI as a request of its own, and the check runs on to
its end: only **Stop** stops a plan. A message from another
session (such as "please update") never starts, continues, pauses or stops
your plan: it is answered as a request of its own, and between two of the
plan's turns it isn't sent, and says so, until the plan's next turn runs or the
plan stops. An orderly restart or update of the editor keeps the plan where it
was: a build goes on with its turn (or with your message's, when you send one
as the editor comes back), and a final check runs again, also when a message
you sent while it ran was answered or still being answered (parts that
already passed on the same code aren't run again). After a crash, a plan whose
check nothing runs any more stops (**Plan stopped: Vibe64 restarted during the
final check**), also when the restarted editor answered a message first, and
**Retry** runs it again.

The newest **Workflow details** in the chat (the closed note under an AI turn)
also say where the plan is now, in the same words as the card, such as **Plan:
waiting on background commands · the full test suite, part 2 of 4 (unit
tests)**.

The card updates as items are built. While files changed since the AI last
brought the plan up to date, it adds that count, such as **Plan: building · 0
of 10 built · 12 files changed since the plan's last update**: a plan behind
its work never looks current. Only the session's own changes count: files an
Update brings in from main never do. A plan with no checklist items shows no card for
the plan.
