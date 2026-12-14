# Decision: the simple plan machine (7 Dec 2026)

## The owner's words

> We need to keep the state machine SIMPLE. Really, really SIMPLE. A failure in
> the tests should stop things, with the correct message, and then the retry is
> up to the user. The number of states, what happens when, etc. is becoming too
> complicated.

and, on the model below: "This makes so much more sense..."

## What was there

A plan had four steps, seven item states and a hidden `verificationFailed` flag,
six Verification statuses, a request with over thirty fields acting as state,
fifty-odd automatic transitions and a dozen loop and time limits. A failed
Verification was attributed to items (their tests run again), handed back to the
AI by itself, rerun item by item after the fix, and only then reviewed, so the
Review and Deslop changed code no check proved. While the whole Verification ran
the chat refused the person's messages: a paying customer was locked out of
their own chat for about two hours.

## The decision

A plan is **Plan ready** until it runs, then:

| State | Moves on when | What runs by itself |
|---|---|---|
| **Building** | the AI reports the plan built: its Review and Deslop runs, last; when that completes the plan → Checking (→ Done, with the chat's "Run full test suite after plan" off) | the AI's own `continue` starts its next turn; two turns without progress stop it |
| **Checking** | the whole Verification passes → Done; any failing part, or a check that couldn't run → Stopped | every part runs one after another; no further part starts once 20 tests have failed (E80, 8 Dec 2026) |
| **Done** | — | the plan is archived and the work saved, as before |
| **Stopped** (one reason) | the person's **Fix it** (Building, the AI told what failed) or **Retry** (the state it stopped in) | after a failed full test suite, one report turn that fixes nothing |

Stopped's reasons, one state: a Verification part failed, a check couldn't run,
the person sent a message, the person pressed Stop, the AI asked something, the
AI ended its turn without finishing, two turns without progress, an interruption
(connection, usage limit, sign-in, a crash). Its one message names what failed,
the failing part's first error lines and where the full log is
(`vibe64-helper check follow <id>`); the plan keeps it for the AI, and the card
shows only its headline and actions, one compact row (8 Dec 2026). Fix it is offered where something failed
for the AI to fix (a part failed, a check couldn't run, two turns without
progress); Retry for every reason.

- The person's message never stops or pauses a plan that builds; only Stop
  stops a plan (8 Dec 2026, the owner: "A plan continues when a person
  speaks"). A steer joins the running turn, whose report goes stale and whose
  next report moves the plan on. Between turns it joins the plan's next turn as
  accepted steering (where the plan waits for Continue, it is that Continue);
  one no turn received is answered as the person's own request ("Answer my
  message above.") once the plan ends, stops or starts its host check. Where
  the AI needs the person (its question) the plan stops
  (`question`: "Plan stopped: the AI needs your answer: reply, then press
  Retry", with Retry); the reply is a request of its own, told to say Retry,
  and Retry carries the plan on (11 Dec 2026, retiring item 33's answer that
  carried it on by itself: one way on for every stop); anything the AI needs
  from the person (an answer, an OK, a choice) must be such a numbered question.
  A `wait` is only for something outside the person: where its report names it
  (its required `waitsFor`, one line in the AI's words), the plan stops as `wait` ("Waiting for: <waitsFor>", no button,
  not needing the person), and the next message the session receives, the
  person's, Colleague's or another session's, carries it on as Retry would,
  with that message's words (14 Dec 2026, the owner: "It's insane that it asks
  me to retry"). A failed check's automatic fix never waits (refused): with
  nothing to change it says why and reports the plan finished, so its check
  runs again. To
  change the plan mid-build, the running turn runs `vibe64-helper plan
  handoff`, Senior changes the plan and implementation resumes by itself.
  Between turns, a message with attachments or a named pass is refused unsent.
  One sent while the host checks goes to the AI as its own request, and the
  check runs on (E81). Only a plan Checking in an AI check turn, between its
  turns, still stops for a message (`message`, Resume). A message from another
  session never starts, continues or stops the plan.
- Only an orderly restart (a planned stop or an update) keeps the state:
  Building resumes its turn once, Checking runs the whole check again. A crash
  stops the plan, so a check that crashed the editor never reruns in a loop;
  a Checking record no check runs or resumes after a restart is stopped too.
- No state is added for the session's display: while the plan is Checking the
  session reads as waiting on background commands, derived from the same
  record.
- An item's own check (`plan check --item N`) stays the AI's tool while
  Building; its failure stops nothing.
- One record beside the plan keeps the state (`plans/state.json`); an earlier
  editor's requests and `verification.json` are read once as these states.

## What it removed

Failure attribution and per-item reruns after a failed Verification, the
automatic hand-back to the AI, the separate AI-turn Verification path (now the
same Checking state on a host without a check runner), the held and automatic
Review branches, the Verification statuses pending, ai and reported, the item
flag `verificationFailed`, the eight-step limit, the paused-plan and
unapproved-plan carry-overs between requests (`planPaused`,
`planAwaitsApproval`), the reply that went straight back to a waiting review,
and every refusal of a message because of the plan's state.

One turn came back on 8 Dec 2026: when a host's final check stops the plan,
Vibe64 gives the AI one report turn ("What failed in the final check?", or "Why
couldn't the final check run?"). It checks the environment first and writes in
its reply what failed, why, what was tried and what the person should do (9 Dec
2026: the owner wants every stop "explained clearly ... written in the ai
message, not in a ... banner", so it runs also after a message replaced the
check's request, and the card keeps a short plain headline). It fixes nothing
and changes nothing the plan's record says: the plan stays Stopped, and Fix it
or Retry is still the person's.

And one automatic fix came back on 9 Dec 2026, narrowly (the owner: "AI fixes
it, re-checks once, AND if it STILL fails, Stop"): a failed final check gets
Fix it once, sent through the person's own admission exactly as their press
sends it, then the check again. It adds no state, transition or request kind:
the plan stops as for the person's Fix it, the fix's request carries one field
(`automaticFix`), and the next failure stops the plan for the person.

The Program (`genesis/program/conversation/direct-chat.md`) describes the
machine; `packages/vibe64-terminals/src/shared/planState.js` and
`src/server/assistantRoutingPlanChecks.js` hold it.
