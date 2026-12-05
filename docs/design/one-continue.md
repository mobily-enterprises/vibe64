# One Continue: what waits, and the one control that continues it

Design for review, step 1 (29 Nov 2026). No product code yet: the mockups
below wait for the person's decision before anything is built.

Since 5 Dec 2026 (`20261205-plan-review-only`) plans have no passes: no pass
runs by itself, a plan has no `## Passes` section, and the `pass` stage, the
plan check, Run X again and Restart from the first pass are gone. A finished
plan's one automatic step is its Review and Deslop, one Senior turn, which the
plan's Continue at a built plan starts too; owed steps exist only for a planned
restart, a restart that cut off a step's scheduling and an AI account's wait.
The plan's Continue now sends "Continue the plan." (`passAction: "continue"`),
and the component and function names in the inventory below are those of the
screen this design fixed. The next-step card is one row (icon, headline
cut with an ellipsis and its tooltip, More, actions); More opens the rest, Stop
and No stay on the row, on a phone the other secondary actions move behind
More, and it closes again when the step changes. The plan-pass examples below
("Review (deep)", "9 passes left") record the screen this design fixed, not
today's; the states and rows that named a plan's passes now name the plan's
Review and Deslop. Today's headlines lead with their status ("Paused: item 3
of 6, …", "Stopped at 13:32: …", "After the restart: Review and Deslop"), so
the cut one-row card keeps it; the table's work-first headlines are the design's.

## The screen this fixes

A session ran a Deep plan of 9 passes. Its first pass, Review (deep), stopped
when the AI account was signed out. Above the message box the screen showed,
top to bottom:

1. a red history entry: "The AI account needs signing in again at 01:32 PM:
   Claude isn't connected. Sign in to Claude, then send your message again. Not
   resumed yet: sign in to the AI account again in AI Accounts, and Vibe64
   continues it." with **Report a problem**;
2. the prompt hints ("Thinking of a few ideas");
3. a strip: "▸ Review waiting · Claude Code (opus high) · Details ·
   **Continue the passes** · **Stop** · **Report a problem**";
4. a line: "Waiting: Review (deep). Continue the passes to resume";
5. a bar: "This plan's passes: 0 of 9 done" with a filled
   **Continue (9 passes left)**;
6. the message box.

That screen gives four different instructions: send your message again, sign
in and wait, **Continue the passes**, and **Continue (9 passes left)**. The two
buttons do different things (below).

## 1. Inventory

### Places that say work is waiting

| What the person reads | Component (file) | Server state it reads |
|---|---|---|
| Red or green history entry: what ended the turn, then "Resumed…", "Vibe64 resumes it at…", "Not resumed yet…", or a control to choose ("choose Continue", "Choose Retry", "choose Resume goal") | `Vibe64TurnInterruption.vue` with `turnInterruptionLines` (`packages/vibe64-terminals/src/shared/turnInterruptionText.js`); also in temporary and task chats (`Vibe64AiTaskChat.vue`, `Vibe64EphemeralConversationMessages.vue`) | The history entry the server wrote once (`interruptionNotice` in `turnInterruptions.js`, written by `assistantRoutingInterruptions.js`). It is never rewritten, so its promise ("Vibe64 continues it") and the control it names can go out of date. |
| The strip's label ("Review waiting · Claude Code (opus high)", "Paused at your request.", "Delivery unconfirmed · …", "Implementing ready to continue · …") and its **Details** (the request's `error`, such as "Sign in to the AI account again in AI Accounts, and Vibe64 continues this turn.") | `Vibe64RoutingNotice.vue` with `assistantRoutingNotice` (`packages/vibe64-runtime/src/shared/assistantRoutingNotice.js`) and `assistantRoutingStatusLabel` (`assistantRouting.js`) | The saved routing request (session metadata, `assistantRoutingRequestForDisplay`): `status`, `delivery`, `stage`, `pass`, `followup`, `stopped`, `error`, `awaitingAnswer`. |
| The plan line ("Waiting: Review (deep). Continue the passes to resume", "Paused: …", "Plan: pass Security (2 of 9)", "Plan: Senior review starts when this answer ends", "Plan: needs you (2 questions)", "Plan: ready, Implement plan to start", "… · 3 files changed since the plan's last update") | `planStatusLine` in `Vibe64AutopilotChat.vue`, from `workPlanStatusLine` (`packages/vibe64-terminals/src/shared/assistantWorkPlan.js`) | The plan (`Vibe64WorkPlan`'s read: its step and freshness), the request, and the strip's own action, which the line copies by label. |
| "This plan's passes: 0 of 9 done" | `Vibe64PlanPassesBar.vue` with `useVibe64Passes.js` | `GET …/sessions/:sessionId/passes`: the plan's Passes items. The read also carries each pass's state (running, waiting, paused, needs you), which the bar ignores. |
| The Passes list ("Review: waiting · Security pass · …") and its notes ("A pass starts when the AI is idle…", "A pass can't start during a goal. Open Goal to resume or cancel it first.") | `Vibe64PassesMenu.vue` | The same passes read, with each pass's state (`planPassesView` in `planPasses.js`, which reads the request). |
| Goal chip and menu: "Paused", "Blocked", "Usage limited", "Not running", with reason, reset time and "continues at" | JSKIT's `AssistantGoalControl`, mounted by `Vibe64AgentPlanUsage.vue` | The goal (`conversation.goalState` and `goalView`, the goal read action). |
| Composer hint: "The assistant stopped because its progress could not be tracked. Send a message to continue." | `composerHint` in `useVibe64AutopilotView.js`, shown in `Vibe64AutopilotChat.vue` | The turn's `observation_lost` state. |
| Composer held reason: "Send is available when this answer ends." and the like | `composerHeldReason` in `useVibe64AutopilotView.js` | The turn, Stop being confirmed, Save or Update running. |
| Snackbar "Paused at your request." when a request becomes stopped | watch in `Vibe64RoutingNotice.vue` | The request. |
| Planned restart banner: countdown, then once "what it stopped", Reload offer; paused controls read "Paused until HH:MM" | `Vibe64PlannedRestartBanner.vue`, `usePlannedRestart.js` | The host's planned restart status. A chat stopped by it resumes by itself; its history entry is green ("…; this turn carried on."). |
| "Tests need memory approval" | `Vibe64AutopilotActivity.vue` | A browser test's held memory admission. A different kind of wait: kept as it is. |

### Controls that resume or continue

| Control (label) | Component | Pressing it does | Same action as |
|---|---|---|---|
| **Continue planning / Continue implementation / Continue review / Continue the passes / Continue the checks / Continue request** | `Vibe64RoutingNotice.vue` | `continueWorkflow(request)`: `POST …/sessions/:sessionId/agent-message` with the saved request's own `messageId` and message and `reviewAction: "retry"`. Server: `assistantRoutingAdmission.route`, retry branch. It prepares the stage's follow-up again (a new follow-up id) and delivers it as the person's Continue. At stage `pass` it re-reads the plan and runs its next pass. | The red entry's "choose Continue" (different words). |
| **Check delivery** | `Vibe64RoutingNotice.vue` | Same POST with `reviewAction: "retry"`. For an `uncertain` delivery the server checks the saved attempt and never sends a duplicate. | The red entry's "Choose Retry" (different words). |
| **Implement plan**, **View plan** | `Vibe64RoutingNotice.vue` | A new message ("Implement the saved plan…") with `planRevision`. View plan opens the plan. | Different action: authorises implementation. |
| **Yes** / **No** (run the whole-project checks once?) | `Vibe64RoutingNotice.vue` | Yes: a new message with `wholeChecks: "run"`. No: the same POST with `reviewAction: "skip-checks"`, which runs nothing. | Different actions: a decision. |
| **Stop** (on the strip) | `Vibe64RoutingNotice.vue` | `interruptAgentTurn({ reason: "skip-review" })`. The client drops the reason and calls `conversation.cancel()`, which for Main chat runs the interrupt action. Server (`interruptAgentTurn` in `serviceAssistant.js`): stops the goal intent, then marks the saved request stopped. It interrupts the running turn only when that request had already been sent. | The composer's **Stop**: the same client call (`requestAgentInterrupt`). Both are on screen during an owed step while a turn runs. The owed request is unsent then, so by this reading either Stop cancels the owed step and leaves the running answer going (Red test 6 confirms it first). |
| **Continue (9 passes left)** (bar) | `Vibe64PlanPassesBar.vue` | `passes.planAction("continue")`: a new message "Continue the plan's passes." with `passAction: "continue"`, through the conversation binding. Server: `assistantRoutingAdmission.route`, new-message branch. It replaces the waiting request (below). | The Passes list's **Continue (N passes left)**: the same call (`tests/client/vibe64Passes.vitest.js`). It is not the strip's Continue: same word, different action. |
| **Continue (N passes left)**, **Restart from the first pass**, **Run X again** | `Vibe64PassesMenu.vue` | `planAction("continue" / "restart" / "again")`. Restart unticks every Passes item, Run again one, and then the plan's next pass runs. | Continue = the bar's. Restart and Run again are different actions. |
| **Run**, **Several passes** (Whole app, Since last completed, Deep), **After a plan** ticks, suggestion **Run / Later / Dismiss** | `Vibe64PassesMenu.vue`, `Vibe64PassSuggestion.vue` | Add passes to the plan (a new message), or change settings or the suggestion. | Different actions. They start or set up work; they don't continue it. |
| **Resume**, **Pause**, **Cancel goal**, **Start** | JSKIT `AssistantGoalControl` (menu of the goal chip), state from `Vibe64AgentPlanUsage.vue` | `changeGoal("resume" / "pause" / "cancel" / "set")` through the conversation binding to the goal update action (`vibe64.terminals.agent-goal.update`). | Resume = the red entry's "choose Resume goal". Pause works like a Stop for the goal. |
| **Continue** (beside the observation-lost hint) | `Vibe64AutopilotChat.vue` (`continueConversation`) | Types "Continue." into the draft and sends it as a new message. That replaces a waiting request. | Different action from the strip's Continue, under the same word. |
| **Retry**, **Cancel**, **Edit** on the person's own message | JSKIT `AssistantTranscript` (`Vibe64ConversationLog.vue` adapter) | Resend or check one message's delivery, cancel it, or edit a failed one. | Different: one message's delivery, not the work. Kept on the bubble. |
| **Stop** (composer) | `Vibe64ComposerDelivery.vue` | `requestAgentInterrupt` → `conversation.cancel()`. | The strip's **Stop**. |
| **Report a problem** | red entry, strip | Opens the problem report with this chat. | The same action in two places. |

### What the two Continues do in the owner's state

The request: `stage: "pass"`, `pass.title: "Review"`, `status: "waiting"`,
`delivery: "pending"`, a prepared follow-up, and its latest interruption marked
`awaitsAccount` with that follow-up's id (`waitForAccount` in
`assistantRoutingInterruptions.js`). The plan: 9 Passes items, none ticked,
every other item done.

**Continue the passes** (strip) resumes the same request. Server: the retry
branch, then `nextPlanPass` (Review, item 1), then `prepareFollowup(…, "pass")`
(a new follow-up id, without the interruption's resume note), then deliver.
- Account usable: Review (deep) runs in the same request. Nothing is left
  behind. But no history entry records that it continued, so the red entry
  still reads "Not resumed yet … Vibe64 continues it", and the AI is not told
  that the earlier turn was interrupted.
- Account still unusable: the send is refused and the request waits again,
  holding the new follow-up id. The interruption's `awaitsAccount` still names
  the old id, so `waitsForAccount` is false and signing in later continues
  nothing. **It leaves the deferred review behind**, while the red entry still
  promises it.

**Continue (9 passes left)** (bar) sends a new message that replaces the
request. Server: the new-message branch. `assistantRoutingRequestCanBeReplaced`
is true (pending, waiting, nothing attempted), so the old request is saved
`stopped: true`, a Stop the person never made. A new request then runs the
plan's next pass, Review, as a plain pass.
- Account usable: Review (deep) runs. The chat shows a new message from the
  person, "Continue the plan's passes.". The old request is left behind as
  stopped, and its accepted steering and resume note are dropped.
- Account unusable, and the send gets past the browser's own access check:
  the old request is already saved stopped when `decisions.resolve` refuses the
  new one. The new message shows as not sent, and the strip now reads "Paused
  at your request.". Stopped requests never wait for an account, so signing in
  continues nothing. **It leaves the stranded turn and the deferred review
  behind.**
- When the stranded request is Senior's review of the plan with its Review
  pass (stage `review`), this Continue swaps it for the Review pass alone.
  Senior's plan-review message (`assistantPlanReviewMessage`) never runs.

## 2. The cause

One fact, *what is waiting, why, and what continues it*, has several owners.
Each draws its own control:

- **The strip** reads only the saved request. It cannot see the plan's
  progress.
- **The plan bar and the Passes list's Continue** read only the plan's ticks.
  The bar ignores each pass's state, which the passes read already carries, so
  it cannot see that a request waits. It shows a filled Continue whenever no
  turn or goal runs.
- **The plan line** reads the plan and the request, and copies the strip's
  label. It is a second rendering of the same action.
- **The red entry** is written once, with a promise and a control name that
  were true at that moment. Its words ("Continue", "Retry", "Cancel") don't
  match the buttons ("Continue the passes", "Check delivery", "Stop").
- **The goal menu** and **the observation-lost hint** each own their own
  resume.

On the server, "Continue" is two different actions: `reviewAction: "retry"`
resumes the saved request, and `passAction: "continue"` replaces it with a new
one. Each client component is wired to one of them. The plan line already
borrows the strip's action. That was the first step towards one owner, not
yet taken through.

## 3. The proposal

### One owner of the fact

`assistantNextStep()`, a pure function in
`packages/vibe64-terminals/src/shared/assistantNextStep.js`. It is built from
`assistantRoutingNotice` and `workPlanStatusLine`, which move into it with
their tests; nothing is rewritten from scratch. It reads the saved request (its
interruptions and account wait included), the plan's step and its passes with
their states, the goal, the turn (running, owed, observation lost), whether the
request's AI account can be used now, and what holds the chat. It returns at
most one step:

```
{ state, icon, headline, supporting, next, progress,
  primary: { kind, label, enabled, waits, pending } | null,
  secondary: { kind, label } | null,
  details, report }
```

It is the only code that decides whether something waits and what continues
it. The server's problem report reads it too, which today reads
`workPlanStatusLine`.

### One place, one primary action

A **next-step card** (`Vibe64NextStep.vue`) takes the strip's place, the first
thing above the message box, in Main chat (and later in temporary chats, whose
red entries name a Continue they don't have today). It shows one state at a
time, with at most one filled button. **Continue** always does the same thing
for the person: it carries on the work that waits.

- A request waits: Continue resumes that request (`reviewAction: "retry"`).
- Nothing waits and the plan is built (every item built): Continue starts the
  plan's Review and Deslop (`passAction: "continue"`).
- A goal waits: Continue resumes the goal (`changeGoal("resume")`).
- The turn's progress was lost: Continue sends "Continue.", as today.

The server enforces the same rule. A `passAction: "continue"` that arrives
while a resumable request of this plan waits resumes that request; it never
replaces it. So a Colleague request, a typed message, or a stale tab can't
strand it either.

### Everything else states facts or points at the card

- **Red history entries** say what happened and when ("Not resumed: waiting
  for the AI account."), not a control to press or a promise. When the work
  continues, by itself or by Continue, a short entry records it ("Continued at
  13:40, after Claude was signed in.").
- **The plan line and the plan bar go.** The card carries the step, the "Next:
  …" line and the progress ("0 of 9 done").
- **The Passes list** keeps the pass states, **Restart from the first pass**,
  **Run X again**, **Run** and **Several passes**. Its Continue becomes a line:
  "Continue is above the message box."
- **The goal menu** keeps its status, objective, **Pause**, **Cancel goal**
  and **Start**. Vibe64 passes `resume: null` while the card offers Continue,
  and adds "Continue it above the message box" in the menu's slot. That needs
  no JSKIT change.
- **The composer** keeps Send and the Stop for a running answer. (Since 29 Nov 2026 the card's Stop for running
  work is that same Stop, at the owner's request: "we STILL need one here".)
- **Bubble Retry, Cancel and Edit** stay. They belong to one message.

### Mockups

`[ Continue ]` is the filled button. Plain words are text buttons. `(i)` is the
state's icon, and `(!)` the error icon.

**Desktop: the owner's screen, Claude signed in again but the review not
continued**

```
┌──────────────────────────────────────────────────────────────────────────────┐
│  … conversation …                                                            │
│                                                                              │
│  (!) The AI account needs signing in again at 13:32: Claude isn't            │
│      connected.                                                              │
│      Not resumed: waiting for the AI account.                                │
│      Report a problem                                                        │
│                                                                              │
│  Thinking of a few ideas                                                     │
├──────────────────────────────────────────────────────────────────────────────┤
│ ╭──────────────────────────────────────────────────────────────────────────╮ │
│ │ (i) Review (deep) stopped at 13:32                                       │ │
│ │     Claude is signed in again.                                           │ │
│ │     Next: Review (deep), then 8 more passes · 0 of 9 done                │ │
│ │                                         Details   Stop   [ Continue ]    │ │
│ ╰──────────────────────────────────────────────────────────────────────────╯ │
│ ╭──────────────────────────────────────────────────────────────────────────╮ │
│ │ Message AI assistant                                                     │ │
│ │ Auto v   +   Starred   Passes   Goal   Plan                     (Send)   │ │
│ ╰──────────────────────────────────────────────────────────────────────────╯ │
└──────────────────────────────────────────────────────────────────────────────┘
```

**Desktop: the same moment, before Claude is signed in (card only)**

```
│ ╭──────────────────────────────────────────────────────────────────────────╮ │
│ │ (i) Review (deep) waits for Claude                                       │ │
│ │     It continues by itself once Claude is signed in.                     │ │
│ │     Next: Review (deep), then 8 more passes · 0 of 9 done                │ │
│ │                                 Details   Stop   [ Open AI Accounts ]    │ │
│ ╰──────────────────────────────────────────────────────────────────────────╯ │
```

**Phone: the owner's screen, Claude signed in again**

```
┌──────────────────────────────────────┐
│ (!) The AI account needs signing in  │
│     again at 13:32: Claude isn't     │
│     connected.                       │
│     Not resumed: waiting for the AI  │
│     account.                         │
│     Report a problem                 │
│                                      │
│ Thinking of a few ideas              │
├──────────────────────────────────────┤
│╭────────────────────────────────────╮│
││ (i) Review (deep) stopped at 13:32 ││
││     Claude is signed in again.     ││
││     Next: Review (deep), then 8    ││
││     more passes · 0 of 9 done      ││
││                                    ││
││      Details   Stop  [ Continue ]  ││
│╰────────────────────────────────────╯│
│╭────────────────────────────────────╮│
││ Message AI assistant               ││
││ Auto v  +  *  Passes  Goal   (Send)││
│╰────────────────────────────────────╯│
└──────────────────────────────────────┘
```

**Phone: before Claude is signed in (card only)**

```
│╭────────────────────────────────────╮│
││ (i) Review (deep) waits for Claude ││
││     It continues by itself once    ││
││     Claude is signed in.           ││
││     Next: Review (deep), then 8    ││
││     more passes · 0 of 9 done      ││
││                                    ││
││ Stop   [ Open AI Accounts ]        ││
││ Details                            ││
│╰────────────────────────────────────╯│
```

Material 3 (JSKIT guide, Material 3 page): the card is a tonal surface
(`surface-container-high`), separated by tone and not a border. The headline is
`text-title-small` and the supporting lines `text-body-small`, with an icon so
the state never rests on colour alone. Actions are trailing: text buttons, then
the one filled button ("give one primary action emphasis"; "the next workflow
step is the one filled button"). Labels stay one line and short. While an
action is sent, its button is pending (`v-pending`, "Continuing…"), not
disabled, so focus stays. An action held by other work is disabled, with the
reason in the supporting line (`aria-describedby`). A refused action shows
beside the button and in the snackbar, as today. On phone the actions take
their own row. The card never scrolls sideways, and each target is 48dp. The
card is one `role="status"` region.

### Words per state

The work's name is the step: a pass with its scope ("Review (deep)"),
"Senior's review and Review pass", "Item 3 of 6, <title>", "Changing the
plan", "The whole-project checks", "Your request" in a plain chat, or "The
goal". "Next:" names what runs, then what follows in the plan ("then 8 more
passes", "then 1 more pass", "the plan's last pass").

| State | Headline | Supporting line | Actions |
|---|---|---|---|
| Running | Running Review (deep) | Pass 1 of 9. Then 8 more passes. | Stop (the composer's own; it quits the passes) |
| Waiting for the person: questions | Review (deep) needs you | It asked 2 questions. Answer below; your reply goes back to it. | Stop (Send answers) |
| Passes stopped by the person | Passes stopped at Review (deep) | 7 passes left. Continue restarts the passes from Review (deep). | **Continue** |
| Waiting for the person: step held | Review (deep) waits for you | A message came after Vibe64 chose this step. Next: Review (deep), then 8 more passes. | Stop, **Continue** |
| Waiting for the person: plan ready | Plan ready | Implement plan starts item 1 of 6, <title>. | View plan, **Implement plan** |
| Waiting for the person: checks | Plan finished: run the whole-project checks? | (the checks question as today) | No, **Yes, run them** |
| Interrupted, resumable | Review (deep) stopped at 13:32 | The connection to the AI was lost. Next: Review (deep), then 8 more passes. | Stop, **Continue** |
| Interrupted, resuming after a wait | Review (deep) stopped at 13:32 | Vibe64 continues it at 13:35. Next: … | Stop, **Continue now** |
| Interrupted, stopped by the loop rule | Review (deep) stopped 3 times in a row | Vibe64 stopped resuming it. Next: … | Stop, **Continue** |
| Delivery unconfirmed | Did Claude get Review (deep)? | Vibe64 couldn't confirm it. Check delivery asks again without sending it twice. | Stop, **Check delivery** |
| Waiting for an AI account | Review (deep) waits for Claude | It continues by itself once Claude is signed in. Next: … | Stop, **Open AI Accounts** |
| Account refused (not one the person can use) | Review (deep) waits for an AI account you can use | <the refusal>. It continues by itself once one is set in AI Accounts. | Stop, **Open AI Accounts** |
| Account usable again, still waiting | Review (deep) stopped at 13:32 | Claude is signed in again. Next: … | Stop, **Continue** |
| Stopped by the person | Review (deep) paused | Stopped by Ana at 14:03. Next: Review (deep), then 8 more passes, or send a message to do something else. | **Continue** |
| Owed after a planned restart | Next: Review and Deslop, after the restart | It starts by itself. | Don't start it |
| Plan built, nothing waits | Plan built: ready for Review and Deslop | Continue starts it. | **Continue** |
| A plan finished | Plan finished | | none |
| Goal paused | Goal paused | Next: the goal's next turn. <objective, one line> | **Continue** |
| Goal waits for an account or a limit | Goal waits for Claude / for the usage limit | It continues by itself once Claude is signed in / at 15:00. | Stop, **Open AI Accounts** / **Continue now** |
| Plain chat, interrupted | Your request stopped at 13:32 | The AI engine stopped. Next: your request, from where it stopped. | Stop, **Continue** |
| Progress lost | Vibe64 lost track of the AI | Continue sends "Continue." as your message. | **Continue** |

The secondary action is always the one that stops the waiting work starting by
itself. For a request it is **Stop**, which marks it stopped as today. For a
goal, Stop pauses the goal; **Cancel goal** stays in the goal menu. An owed
step says **Don't start it**, because the composer's **Stop** stops the running
answer and the two must not share a word. **Details** shows what the strip's
Details shows today. **Report a problem** sits under Details when the request
has an error.

Precedence, top wins: a decision (questions, Implement plan, the checks); a
running turn (an owed step shows in place of plain Running); delivery
unconfirmed; waiting for an account; the saved request interrupted, held or
stopped; a waiting goal; a built plan's Review and Deslop; progress lost; the
plan finished.

### Behaviours kept, and where they live

| Behaviour today | After |
|---|---|
| Continue for planning, implementation, review, passes, the checks, a plain request | Card **Continue** (`reviewAction: "retry"`) |
| Plan's Continue with no waiting request | Card **Continue** (`passAction: "continue"`), at a built plan its Review and Deslop |
| Check delivery | Card **Check delivery** |
| Implement plan, View plan | Card |
| Whole-project checks Yes and No | Card |
| Stop a waiting request; the snackbar "Paused at your request." | Card **Stop**; snackbar unchanged |
| Stop a running answer | Composer **Stop**, and the card's **Stop**, which is the same one |
| "available when this answer ends", "once your message is sent", the spoken-message hold; Starting…, Continuing…, Checking… | Card: held reason in the supporting line, pending label on the button |
| A refused action stays beside its control until the person acts again or the request moves on | Card, same rule (`routingFeedback`) |
| Details (the request's error, the previous-attempt note), Report a problem | Card |
| Plan step, progress, "N files changed since the plan's last update" | Card headline, "Next:" line, progress |
| Run, Several passes, Deep runs, suggestion Run, Later and Dismiss | Passes list and suggestion, unchanged (Restart from the first pass, Run X again and After a plan went with the plan's passes) |
| Goal Start, Pause, Cancel goal, View full goal, status chip, running time | Goal chip and menu, unchanged |
| Goal Resume | Card **Continue** |
| Observation-lost Continue (sends "Continue.") | Card **Continue** in that state |
| Bubble Retry, Cancel and Edit | Bubble, unchanged |
| Automatic resume: backoff, owed steps (a planned restart, an account's wait), account set, planned restart | Server, unchanged; the card says when ("Vibe64 continues it at 13:35", "It continues by itself once…") |

| Planned restart banner, Reload and Dismiss; tests needing memory approval | Unchanged |

Nothing is dropped. The words that change are listed under Dependencies.

## 4. What code goes away

- `Vibe64PlanPassesBar.vue`, its mount and `planPassesBarAvailable` in
  `Vibe64AutopilotChat.vue`, and `planContinueLabel` in `useVibe64Passes.js`.
- The `planStatusLine` row in `Vibe64AutopilotChat.vue`. `workPlanStatusLine`'s
  waiting and action words move into `assistantNextStep`.
- `Vibe64RoutingNotice.vue` becomes `Vibe64NextStep.vue`, and
  `assistantRoutingNotice.js` moves into `assistantNextStep.js`. Its tests move
  with it.
- The Passes list's plan **Continue (N passes left)** button.
- The observation-lost **Continue** in the chat-mode slot of
  `Vibe64AutopilotChat.vue`.
- The goal menu's Resume (Vibe64 passes `resume: null`; the JSKIT component is
  unchanged).
- On the server, the replace path for a `passAction: "continue"` that finds a
  resumable request of the same plan (`assistantRoutingAdmission.js`).

## 5. Test plan (Red first)

Each Red test fails on today's `origin/main`, then passes with the change.

1. **One resume control for one waiting thing** (client, chat level, after
   `tests/client/vibe64RoutingActionRefusal.vitest.js`): Vibe64AutopilotChat
   with the owner's state (a pass request waiting for an account, plan 0 of 9
   at its Passes, no turn). Exactly one control above the message box
   continues the work. Today: **Continue the passes** and **Continue (9 passes
   left)**.
2. **Continue never replaces a waiting request** (client): the same state.
   Pressing the one Continue calls `continueWorkflow` with the waiting request,
   and no control sends a new message with `passAction: "continue"`. Today the
   bar's does.
3. **The plan's Continue resumes a waiting request** (server,
   `tests/server/assistantPlanPasses.test.js`): a `passAction: "continue"`
   message while a pass request, or Senior's review with its Review pass,
   waits resumably. The request keeps its `messageId` and is not stopped.
   Senior's review keeps its plan-review message. With the account refusing,
   it still waits for an account. Today it is saved stopped, and a new request
   runs the Review pass alone.
4. **Continue while still signed out keeps the account wait** (server,
   `tests/server/assistantTurnAccountSet.test.js`): `reviewAction: "retry"` is
   refused by the account. The request still `waitsForAccount`, and setting an
   account continues it once. Today the new follow-up id orphans the mark, and
   nothing continues. (Depends on fix/resume-after-account-race.)
5. **History names no control the screen lacks**
   (`tests/server/turnInterruptions.unit.test.js`): no outcome line says
   "choose Continue", "Choose Retry", "Cancel to leave it" or "choose Resume
   goal". The live instruction is the card's. Today all four appear, and none
   matches a button's label.
6. **One Stop during an owed step** (client, then server): a turn runs and a
   step is owed. Exactly one control is labelled Stop (the composer's), and the
   card offers **Don't start it**. Today the strip's Stop and the composer's
   Stop both show, and both call `conversation.cancel()`. On the server, the
   composer's Stop must interrupt the running answer even while an unsent owed
   request is saved; by the reading above it only stops the owed step.
7. **A waiting goal shows in the card, once** (client): a paused goal. The card
   offers Continue (`changeGoal("resume")`) and the goal menu offers no Resume.
   Today there is no card.
8. **The owner function** (`tests/server/assistantNextStep.unit.test.js`): it
   starts from the moved `assistantRoutingNotice.unit.test.js` and
   `planStatusLine.unit.test.js` cases. Add one case per row of the words table
   and the precedence order.

Then one browser check through the managed runner on a test target: the
owner's state at phone (360) and desktop (1280) widths, light and dark. One
card, one filled button, no sideways scroll, 48dp targets, and focus kept on
Continue while it is pending.

## Dependencies on fix/resume-after-account-race

That branch changes `assistantRoutingInterruptions.js`, the plan's review
continuing when an account is set, and the red entry's promise. This design
needs from it, or with it:

- the account-set path continuing a stranded pass or review. Until then, the
  card's "Account usable again, still waiting" state is the person's way on;
- the red entry's words (Red test 5), and a history entry once the waiting
  work continues;
- Continue refused by the account keeping the account wait (Red test 4), in
  whichever branch owns that code;
- the account-wait rule (`waitsForAccount`) readable on the client, so the
  card tells "waits for Claude" from "Claude is signed in again" without
  parsing the request's `error` text.

This change touches none of that branch's files.

## Documentation that changes with the build

`docs/colleague-usage/passes.md`, `plan-steps.md`, `auto-workflow.md`,
`coding-agent-goals.md`, `coding-agent-goal-pause.md`,
`coding-agent-recovery.md`, `message-delivery-recovery.md`, `ai-accounts.md`
and `ui-pass.md` describe today's labels ("Continue the passes", "Continue (8
passes left)", "Resume goal", "Check delivery", the plan line). They change in
the same commit as the card.

## Open questions

1. **Continue now** for a resume Vibe64 will make by itself shortly, or plain
   **Continue** everywhere?
2. **Don't start it** for an owed step, or a different word?
3. Should the prompt hints hide while the card asks for an action? On the
   owner's screen they sit between the red entry and the card.
