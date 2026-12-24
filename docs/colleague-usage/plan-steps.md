# Follow a plan's steps

Once you approve a plan in a session's Main chat, it runs through its steps on
its own, and the next step above the message box says how far it is. To read the plan
itself, its progress and its history, see [View a plan and its
history](plans.md).

## A plan's steps

Once you approve it (**Implement plan**, or by asking in chat, when the AI
starts it before its first piece of work), a plan is on until you pause it. It
is **Working** (Building), then **Checking**, then **Done**; where it can't go
on by itself it shows **Waiting for you** with why, and where you paused it,
**Paused**. Only you turn it on (**Implement plan**, **Resume**) or off
(**Pause**): nothing Vibe64 does changes that, and the chat's **Stop** ends the
AI's turn without pausing the plan. A failed final check gets one fix by itself
(shown in the chat as Vibe64's) before the plan waits for you. A plan has no
list of passes, and no pass runs after it: run passes from
[Passes](passes.md) when you want them.

- **Working** (Building): the plan's items, then its Review and Deslop.
  - The items: a plan is split finely, its items small and naming their real
    dependencies, so as many as possible are ready together. The implementer
    works every ready item at the same time, each with its own helper or
    subagent; pieces that share files, a database or a Preview, or need
    another's result, run one after another. Each turn starts every ready item
    together and marks it **Working on**; an item that needs you shows
    **Needs you** with the reason. Once an item is built, Vibe64 runs the tests
    the item names (red on the code before the plan's changes, then green), and
    only that run shows **Built, tests pass** (see [Checklist marks and item
    statuses](plans.md#checklist-marks-and-item-statuses)); its failure holds
    nothing up. No turn runs the full test suite, and a turn that runs it in the
    shell has its report refused, naming the command. Each turn the AI ends
    with **continue** starts its next turn, for as long as the turns make
    progress. When the implementer finds an item to correct, it changes the
    plan itself, at either level, and goes on building.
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
  Checking runs only the project's quick check (such as `jskit check`) before
  saving, where the host has one, and the plan is Done once it passes; where
  the host has none, there is no Checking: the plan is Done as soon as its
  Review and Deslop completes it.
- **Done**: the final check passed (or was off for this chat). Vibe64 archives the plan and saves the work
  when **Automatically save changes** is on; nothing asks you anything more.
  A plan that was a pass's run finishes the pass as it is archived: Genesis
  records the pass in a **Pass finished** commit of its own, and Save keeps
  the pass's work, ending with that record, as a commit of its own on main.
  Archiving a completed plan yourself (after its final check failed, say)
  finishes its pass the same way. Saving partway through a pass, while its
  plan is still Working, Checking, Waiting for you or Paused, records nothing
  (see [When a pass is finished](passes.md#when-a-pass-is-finished)).
  The plan's Review and Deslop never counts as Genesis's **Review** or
  **Deslop** pass: their marks in Passes move only when you run those passes
  (see [A plan's Review and Deslop is not a
  pass](passes.md#a-plans-review-and-deslop-is-not-a-pass)).
- **Waiting for you**: the plan is still on, but can't go on by itself: the AI
  asked you something (until it says more: once the AI goes on past its
  question by itself, the question no longer counts), two turns
  made no progress, you pressed **Stop**, its AI's turn was stopped and not
  resumed (a usage limit, a sign-out, the AI account changing, the AI engine
  or Vibe64 stopping unexpectedly), its next turn couldn't start, or
  the final check failed again after its one automatic fix, couldn't run, was
  stopped or ran while the code changed. Your next message carries the plan
  on: its next turn answers you first, then goes on with the plan. Anything
  the AI needs from you (an answer, an OK, a choice) must be a numbered
  question, and your reply carries the plan on. A wait for something outside
  the chat (another session's commit, a deploy finishing, a test machine, a
  release) shows **Waiting for: …** in the AI's words, and your next message
  carries it on too. Only your own messages carry a plan on: Colleague's and
  another session's are answered as requests of their own. When the AI reports
  again on such a request, the line follows its latest word: a new wait shows
  what it waits for now, and any other report reads **Waiting for you: the AI
  went on from what it waited for**, its report in **Details**.
- **Paused**: you pressed **Pause**. The AI's running turn, or a running final
  check, finishes and records its result, and nothing of the plan starts after
  it. While it is paused your messages are ordinary chat: the AI answers them
  without working the plan. **Resume** turns it back on and goes on with its
  next step (its next turn, its Review and Deslop, or its final check); a plan
  that was waiting for you when you paused it shows **Waiting for you** again,
  and your next message carries it on.

While the plan is Checking, Waiting for you or Paused, nothing saves its work
by itself (see [What the chat shows](chat-settings.md#what-the-chat-shows)).
The first failure of a final check gets one fix by itself, and the check then
runs again by itself: that fix never waits (not in a **Custom** chat, which
gets no fix at all: there your message runs the same check again). When the failure wasn't the
change's (the test machine's load, a flaky test), the AI changes nothing and
says why in the chat. When the check fails again or couldn't run on the host,
the AI explains it in a turn of its own (**What failed in the final check?**
or **Why couldn't the final check run?**), described in [The plan's final
check](full-test-suite.md#when-it-fails), and your next message is one more
fix and check.

### The next step above the message box

While a plan is open, one card above the message box says where it is, read
from the plan's own state each time it changes: **Working**, **Checking** (the
final check), **Waiting for you**, **Paused** or **Done**.

The card is one row while the plan runs or waits for you: its icon, its
headline, **More** and its actions. The headline never wraps, so a long item
never takes over the chat's height: where it runs out of room it ends in "…".
To read the whole line (an item's full title and any **· 17 files changed
since the plan's last update**), point at it; with the keyboard, Tab reaches a
cut line and shows it too. On a phone or tablet, press and hold the line: the
whole of it shows until a moment after you lift your finger. A tap does
nothing. Screen readers read the whole line.

When the request has an error, **Report a problem** is a button on the row.
**More** opens the rest of what the card says: its supporting line, why an
action waits and its **Details** (the request's status and error). On a phone,
or when the card is too narrow for its row (a narrowed chat column on a
computer, say), **More** also holds **View plan** and **Report a problem**;
**Stop** and **Pause** always stay on the row. The card closes again
whenever the step changes. An action's error stays in view on the row, cut to
one line, and **More** shows the whole of it.

| The card says | Its actions | When |
|---|---|---|
| **Plan ready: 6 items** and **Implement plan starts Replies join their thread and Credit grants.** | **Implement plan**, **View plan** | Senior made the plan; it waits for your go-ahead, also after other messages you send meanwhile: nothing builds it before you approve it |
| **Plan: working · 2 of 6 built** | **Pause**, **Stop**, while the AI's turn runs | The AI builds the plan's items. It goes on from turn to turn by itself |
| **Plan: working · 6 of 6 built, 4 proven** | **Pause**, **Stop**, while the AI's turn runs | Every item is built; the AI proves the rest (their checks, or a proof by hand) before the review |
| **Plan: working · Review and Deslop** | **Pause**, **Stop**, while the AI's turn runs | Every item is proven: the plan's Review and Deslop runs |
| **Plan: waiting on background commands · the full test suite, part 2 of 4 (unit tests)** (or **Plan: waiting on background commands · the full test suite**, when the host doesn't say which part runs) ▶ | **Pause**, **Stop**, with or without an AI turn | Vibe64 runs the project's whole Verification, one part after another, every part, and reports every part that fails; **Stop** stops it and reports no failure. See [The plan's final check](full-test-suite.md) |
| **Waiting for you: the final check still fails after one fix** (or **Waiting for you: the final check couldn't run**), the AI's explanation in the chat, and **Your next message carries the plan on.** | **Pause** | The plan can't go on by itself; see [When the plan waits for you](#when-the-plan-waits-for-you) |
| **Waiting for you: 1 of 6 built, 0 tested · Replies join their thread** and **It asked 2 questions. Answer below; your reply carries the plan on.** | **Pause** | The AI asked you a numbered question, as it must for anything it needs from you (an answer, an OK, a choice): your reply carries the plan on, answered first. The session shows **Needs you** |
| **Waiting for: the shop session to commit its recordings** (the AI's own words) and **Your next message carries the plan on.** | **Pause** | The AI said its plan waits for something outside the chat: another session's commit, a deploy finishing, a test machine, a release. Your next message carries the plan on |
| **Paused · 2 of 6 built** (or **Paused · every item built**) and **Resume carries the plan on.** | **Resume** (and **Stop** while the turn you paused after still runs) | You pressed **Pause**. Nothing of the plan starts until **Resume**; your messages meanwhile are ordinary chat. The session doesn't show **Needs you** |
| **Needs you: …** and **It asked 2 questions. Answer below; your reply goes back to it.** | none | Outside a running plan, the AI asked you something; your reply goes back to it |
| **Did the AI get …?** | **Check delivery** | Vibe64 couldn't confirm the AI got the step; **Check delivery** asks again without sending it twice |
| **Plan done** | none | The plan passed its final check and is completed |

#### When the plan waits for you

A waiting plan's card is one row: its headline, **Your next message carries the
plan on.** and **Pause**. There is no button that carries it on: the message
box does.

- The headline says why, in a few plain words after **Waiting for you:**, such
  as **the AI asked you something**, **2 turns without progress**, **you
  stopped the AI's turn**, **the AI engine stopped**, **the AI account
  reached its usage limit**, **the final check still fails after one fix**,
  **the final check couldn't run**, **the final check was stopped** or **the
  code changed while the final check ran**: never a part's internal name. A
  wait for something outside the chat reads **Waiting for: …** in the AI's
  words.
- Where no AI explains it (2 turns without progress), **More** shows Vibe64's
  own words in **Details**.
- A plan turn that ends without saying where it got is not a wait: the AI may
  still be at it, and once nothing runs the card reads **The AI stopped
  without saying where it got**, with **Continue** (its step again) and
  **Pause**. Nothing retries it by itself. A **Continue** whose turn can't
  start shows why, and the plan waits for you (**Waiting for you: the plan's
  next turn couldn't start**); your next message carries it on. A final
  check's wait has none: the AI's own message in the chat says what failed,
  why, what was tried and what to do (see [When it
  fails](full-test-suite.md#when-it-fails)).

A final check's commands, check ids, file lists and error lines are never on
the card. The plan keeps them for the AI, which its next turn is told, which
explains them in the chat, and which you can ask about. The card keeps its
usual colour and shows a clock. The plan view (**View active plan**) shows the
same line, whole, in a blue banner under its **Waiting for you** chip, with
**Your next message carries the plan on.**

Your next message (any words: **go on**, an answer, a question) is the plan's
next turn. That turn answers you first, or does what you ask, then goes on with
the plan's next step:

- at a failed final check, one more fix and check: the plan goes back to
  building, and the AI is told what failed (the message, the first error lines
  and where the full log is) and to look at the environment the checks ran in
  before the code, so failures the machine caused don't send it chasing bugs
  in the app. With nothing to change, it says why and reports the plan
  finished, so the Review and Deslop and the final check run again. Your
  message also gives the plan back its one automatic fix: if the check fails
  again, the AI fixes it once by itself before the plan waits for you;
- at a final check that couldn't run, was stopped or ran on changed code, or
  a plan its Review and Deslop already completed: your message is answered,
  and the whole Verification runs again once that answer ends;
- with every item proven: its Review and Deslop, your message first;
- otherwise the AI goes on building, your message first.

The chat shows your message as you wrote it. Where the step can't go on (a
plan's building in a **Custom** chat, where Vibe64 starts no building turn,
say) your message is refused, unsent, saying why.

**Pause** and **Resume** keep their place and say **Pausing…** or
**Resuming…** until Vibe64 takes them; refused (there's no plan to pause any
more, say), the reason shows beside the button and at the bottom of the
screen. **Pause** interrupts nothing: the turn or check that runs finishes, and
nothing of the plan starts after it. **Resume** with nothing running goes on
with the plan's next step at once, shown in the chat as **Resume**; while a
turn of the plan or its check still runs, it only turns the plan back on, and
that turn's end goes on; and a plan that was waiting for you shows its wait
again, for your next message to carry on. **Stop** ends the AI's turn now, and stops a running
final check; the plan stays on and waits for you (**Waiting for you: you
stopped the AI's turn**, or **the final check was stopped**).

A waiting or paused plan never stops you talking: the message box stays in
view. While the plan is paused, whatever you send is answered as a
conversation of its own, without moving the plan.

A message you send while the plan is on and the AI works on it never stops or
pauses it: it joins the AI's running turn, or, between turns, the plan's next
turn (where that turn's delivery is unconfirmed, it checks it, so the turn goes
on once). If the plan ends, waits for you, is paused or starts its final check
before a turn received it, the AI answers it as a request of your own, shown
as **Answer my message above.** Sent just as the AI's turn ends, your message
may get an answer of its own (the AI's reply to it is a turn of its own). That
answer carries the plan: the card stays
**Plan: working · …**, nothing starts beside it, and once it ends the plan's
next step starts by itself, your message among what it reads: the next turn,
the Review and Deslop, or the final check where an AI turn runs it. Neither your
answer, nor a turn your message reached after it had said how far it got,
counts as one of the 2 turns without progress. Asking to change the plan
mid-build reaches the building turn, which changes the plan itself, Senior's or
Junior's alike, and the build carries on. Between the plan's turns a message with attachments, or a
named pass, is refused unsent and says when to send it. A message during the
final check on the host goes to the AI as a request of its own, and the check
runs on to its end; while an AI turn runs the check, a message sent between its
turns is refused, unsent, until the check ends. A message from another session
(such as "please update") never starts, carries on, pauses or resumes your
plan: it is answered as a request of its own, and between two of the plan's
turns it isn't sent, and says so, until the plan's next turn runs or the plan
waits for you. An orderly restart or update of the editor keeps the plan where
it was: a build goes on with its turn (or with your message's, when you send
one as the editor comes back), and a final check runs again, also when a
message you sent while it ran was answered or still being answered (parts that
already passed on the same code aren't run again). After a crash, a plan whose
check nothing runs any more waits for you (**Waiting for you: Vibe64 stopped
during the final check**), also when the restarted editor answered a message
first, and your next message runs it again.

The newest **Workflow details** in the chat (the closed note under an AI turn)
also say where the plan is now, in the same words as the card, such as **Plan:
waiting on background commands · the full test suite, part 2 of 4 (unit
tests)**.

The card updates as items are built. While files changed since the AI last
brought the plan up to date, it adds that count, such as **Plan: working · 0
of 10 built · 12 files changed since the plan's last update**: a plan behind
its work never looks current. Only the session's own changes count: files an
Update brings in from main never do. A plan with no checklist items shows no card for
the plan.
