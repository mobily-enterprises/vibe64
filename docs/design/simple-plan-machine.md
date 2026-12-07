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
| **Building** | the AI reports the plan built: its Review and Deslop runs, last; when that completes the plan → Checking | the AI's own `continue` starts its next turn; two turns without progress stop it |
| **Checking** | the whole Verification passes → Done; its first failing part, or a check that couldn't run → Stopped | the parts run one after another and stop at the first failure |
| **Done** | — | the plan is archived and the work saved, as before |
| **Stopped** (one reason) | the person's **Fix it** (Building, the AI told what failed) or **Retry** (the state it stopped in) | nothing |

Stopped's reasons, one state: a Verification part failed, a check couldn't run,
the person sent a message, the person pressed Stop, the AI asked something, the
AI ended its turn without finishing, two turns without progress, an interruption
(connection, usage limit, sign-in, a crash). Its one message names what failed,
the failing part's first error lines and where the full log is
(`vibe64-helper check follow <id>`). Fix it is offered where something failed
for the AI to fix (a part failed, a check couldn't run, two turns without
progress); Retry for every reason.

- The chat never refuses a message because of the plan: one sent while it builds
  or checks stops it ("you sent a message") and goes to the AI at once.
- Only an orderly restart (a planned stop or an update) keeps the state:
  Building resumes its turn once, Checking runs the whole check again. A crash
  stops the plan, so a check that crashed the editor never reruns in a loop.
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

The Program (`genesis/program/conversation/direct-chat.md`) describes the
machine; `packages/vibe64-terminals/src/shared/planState.js` and
`src/server/assistantRoutingPlanChecks.js` hold it.
