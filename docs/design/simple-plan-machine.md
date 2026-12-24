# Decision: the simple plan machine (7 Dec 2026, on until paused since 15 Dec 2026)

## The owner's words

> We need to keep the state machine SIMPLE. Really, really SIMPLE. A failure in
> the tests should stop things, with the correct message, and then the retry is
> up to the user. The number of states, what happens when, etc. is becoming too
> complicated.

and, on the model below: "This makes so much more sense..."

On 14 Dec 2026 the bar said a plan had stopped while its work was done (the
reported case), and the owner found Retry, Fix it and "reply, then press Retry" one
way on too many ("It's insane that it asks me to retry"). Since 15 Dec 2026 a
plan is on until the person pauses it.

## What was there

A plan had four steps, seven item states and a hidden `verificationFailed` flag,
six Verification statuses, a request with over thirty fields acting as state,
fifty-odd automatic transitions and a dozen loop and time limits. A failed
Verification was attributed to items (their tests run again), handed back to the
AI by itself, rerun item by item after the fix, and only then reviewed, so the
Review and Deslop changed code no check proved. While the whole Verification ran
the chat refused the person's messages: a paying customer was locked out of
their own chat for about two hours.

From 7 to 15 Dec 2026 the plan had a Stopped state with eight reasons, and the
person carried it on with **Retry** or **Fix it**; a message could stop it, and
a reply to the AI's question had to be followed by Retry. All of that is gone.

## The decision

One record beside the plan (`plans/state.json`, schemaVersion 2) keeps it:

```
{ schemaVersion: 2, on, phase: "building" | "checking", at, part?, waiting?, automaticFix? }
```

- **`on`** is the person's flag. Only Implement plan (or the AI's `plan start`
  on a plan with no record) and **Resume** turn it on; only **Pause** turns it
  off. Nothing Vibe64 does by itself changes it, and the chat's Stop leaves it
  alone.
- **`phase`** is where the plan is: **Building** (its items, then its Review
  and Deslop, last) or **Checking** (the project's whole Verification, once,
  every part, reporting every failing part; no further part starts once 20
  tests have failed, E80). `part` is the running part while Checking.
- **`waiting`** is there only when the plan can't go on by itself, saying why
  (`kind` and `why`): the AI asked something (`question`), a turn ended without
  finishing or the person stopped it (`ended`), two turns without progress
  (`stalled`), an interruption or a crash (`interrupted`), the AI waits for
  something outside the chat (`outside`, its `waitsFor` in its own words), or
  the final check failed, couldn't run, was stopped or ran on code that changed
  under it (`check-failed`, `check-not-run`, `check-stopped`, `check-stale`).
  A final check's wait keeps its failing part, first error lines and where the
  full log is (`vibe64-helper check follow <id>`), for the AI.
- **`automaticFix: "used"`** records the one automatic fix after a failed
  final check.
- No record is a plan not running: **Plan ready**, or **Done** once it is
  archived.

What the person sees is derived from the record, top wins: **Done**, then
**Paused** (`on` false, which hides why it waited; it shows again on Resume),
then **Waiting for you: <why>** (or **Waiting for: <what>** for the AI's wait
outside the chat), then **Checking**, then **Working**. There is no Stopped
state and no Fix it. Since 21 Dec 2026 a waiting plan's card shows its reason
and **Retry**, which is the server's Resume of the waiting plan: it goes on
with the plan's next step at once, and is held while a turn still runs beside
the wait. Nothing the AI or Colleague reads about a plan names Retry; for them
the person's next message carries a waiting plan on.

### The two decision points

The flag decides at two points (the automatic fix, its report turn and what a
check still owes the person follow the same gate):

1. **A person's message arrives.** While the plan is on, the person's own
   message is the plan's next turn: a running plan turn takes it as steering,
   and between two of its turns it joins the next one; when nothing of the plan
   runs, or the plan waits, it carries the plan on, and that turn answers the
   message first ("The person's message comes first: answer it or
   do what it asks, then carry on with the plan."), then goes on with the
   plan's next step (its implementation, its Review and Deslop, or its final
   check, which runs once the answering turn ends). Why the plan waited goes.
   While the plan is off, the message is an ordinary request, told the plan is
   paused, which may neither tick the plan nor report it finished.
   Colleague's messages and another session's never carry a waiting plan on,
   and never pause or resume it: there they are requests of their own.
2. **A turn ends** reporting `continue`, `handoff` or a review's completion.
   While the plan is on, Vibe64 goes on (the next turn, the Review and Deslop,
   the final check); while it is off, the request ends and nothing starts.

**Pause** interrupts nothing: a running turn, or a running final check,
finishes and records its result (a check that passes while paused is still
Done; one that fails waits, with no automatic fix or report turn), and nothing
starts after it. **Resume** turns the plan on; with nothing
of the plan running it starts the plan's next step at once, otherwise that
running turn's end goes on. A plan that was waiting when it was paused shows
its wait again on Resume, and the person's next message carries it on. **Stop** ends the AI's turn now and aborts a
running final check; the plan stays on and waits for the person ("you stopped
the AI's turn", "the final check was stopped").

### The one automatic fix

A failed final check gets one automatic fix: Vibe64 records
`automaticFix: "used"`, sends the plan back to Building (reopening a completed
plan) and delivers the fix turn itself, told what failed and to look at the
environment first. That turn never waits: with nothing to change it says why
and reports the plan finished, and the Review and Deslop and the check run
again. A second failure leaves the plan waiting for the person ("the final
check still fails after one fix"), still on, and their next message is one more
fix and check, their words first; that message gives the plan its one automatic
fix back, so a failure after it gets the automatic fix again before the plan
waits once more. A paused plan gets no automatic fix, and neither does a
Custom chat's, where Vibe64 starts no building turn (a failed final check
there is only run again). A fix, or a report turn (below),
its delivery refuses because another turn runs in the chat is owed
(`waiting.owed`), as one a person's turn ran beside is, and that turn's end
sends it; never a pending step, which is prepared afresh and would lose what
failed. Any other refused fix leaves the plan waiting with the failure, and the
chat says the fix couldn't start.

When a host's check runner leaves the plan waiting, Vibe64 gives the AI one
report turn ("What failed in the final check?", or "Why couldn't the final
check run?"), which checks the environment first and writes in its reply what
failed, why, what was tried and that the person's next message carries the plan
on and runs the check again (9 Dec 2026: every wait "explained clearly ...
written in the ai message, not in a ... banner"). It fixes nothing and changes
nothing the record says. While the person's own turn runs, the fix or report is
owed and that turn's end starts it.

### Saves

A plan's work is never saved that no check looked at. Every save the person
didn't choose (the automatic save after a request, the AI's
`vibe64-helper session save`) waits while a plan in the session is Checking,
Waiting for you or Paused, and says what carries it on: the person's next
message, or Resume. A plan's own pass archives it and saves its work.

### Restarts and crashes

Only an orderly restart (a planned stop or an update) resumes what ran: a
Building turn resumes once, a Checking run runs the check again (parts that
passed on the same code keep their pass). A crash during the check, or a
Checking record that nothing runs after a crash (or on a host with no check
runner), leaves the plan waiting ("Vibe64 stopped during the final check"),
never rerun by itself, so a check that crashed the editor never reruns in a
loop.

### What stays as it was

- To change the plan mid-build, the running turn runs `vibe64-helper plan
  handoff`, Senior changes the plan and implementation resumes by itself.
- Between turns, a message with attachments or a named pass is refused unsent.
  One sent while the host checks goes to the AI as its own request, and the
  check runs on (E81).
- No state is added for the session's display: while the plan is Checking the
  session reads as waiting on background commands, derived from the same
  record.
- An item's own check (`plan check --item N`) stays the AI's tool while
  Building; its failure changes nothing on the record.
- The state upgrade `20261215-plan-on-flag` moved every schemaVersion 1 record:
  a Stopped plan became Waiting for you, one the person stopped (or a message
  stopped) became Paused, and an earlier editor's `verification.json` went.
  This release reads no other record.

## What it removed

On 7 Dec 2026: failure attribution and per-item reruns after a failed
Verification, the automatic hand-back to the AI, the separate AI-turn
Verification path (now the same Checking phase on a host without a check
runner), the held and automatic Review branches, the Verification statuses
pending, ai and reported, the item flag `verificationFailed`, the eight-step
limit, the carry-overs between requests (`planPaused`, `planAwaitsApproval`),
the reply that went straight back to a waiting review, and every refusal of a
message because of the plan's state.

On 15 Dec 2026: the Stopped state and its eight reasons as states, Retry, Fix
it, "reply, then press Retry", the stop a message caused, buttons pressed by
typing their words, Retry joining a running turn, Colleague's Retry tool and
every "Retry the plan" text. On 21 Dec 2026 the owner gave a waiting plan's
card Retry again, as the Resume of that waiting plan (above); the AI's and
Colleague's texts still never name it.

The Program (`genesis/program/conversation/direct-chat.md`) describes the
machine; in `packages/vibe64-terminals/src/`, `shared/planState.js` (the record
and its view), `server/assistantRoutingRecords.js` (its writes),
`server/assistantRoutingAdmission.js` (decision point 1, Pause and Resume),
`server/assistantRoutingOutcomes.js` (decision point 2) and
`server/assistantRoutingPlanChecks.js` (the final check and its one automatic
fix) hold it, and `server/planOnFlagUpgrade.js` is the upgrade.
