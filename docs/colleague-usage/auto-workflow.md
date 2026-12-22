# Choose Auto roles and follow the workflow

For the Plan and Progress tabs and archived artifacts, see [View a plan and
its history](plans.md).

In **Auto**, name **Senior** or **Junior** in your message to choose either role
for that request. For example, “Junior developer: say hello” needs no plan, and
“Senior, implement the current plan” uses Senior for implementation.

Without an explicit role, Senior handles discussing, writing and improving plans,
review, Deslop and the [UI pass](ui-pass.md). Any request to make, write, save,
update or extend a plan goes to Senior as planning, including "Yes, make a plan
from it" as the answer to a numbered question, "OK make the plan!", a plan built
from the conversation so far, and "in the same plan" to add work to the current
or a completed plan. Agreeing to make a plan never starts implementing it.
Accepting the assistant's own offer or recommendation to act authorises exactly
that action, also one outside the project's files such as opening an issue in a
dependency's tracker, pushing or sending something: "Yes", "go ahead", "do it"
or the number of a question that recommends it goes to the role that acts (Junior
unless you name Senior), and so does "I authorise you to do it". A reply that does
not clearly accept, such as "maybe later" or "what would that change?", only gets
an answer.
Junior implements an existing plan: say “Execute the plan” or ask it to continue
implementation. Answering the plan's open questions so coding
can proceed also defaults to Junior; recording accepted choices or implementation
progress does not change that default. An explicit Senior or Junior request
always takes precedence. Junior also handles other questions and work, including
implementation without a plan. The router uses your new request, the last three
visible messages and a short current-plan summary to understand follow-ups.

A request is **Working** or has ended (**Complete**); it never waits. Only a
plan has a state of its own: on until you pause it, it is working, checking
its work or waiting for you (your next message carries it on), or paused until
**Resume**. The current stage is
separate: **Planning**, **Implementation** or **Review**.
Router chooses a role and one of conversation, planning, implementation or review
only for a new Auto request. It does not decide what happens after each turn.
A conversation request only gets an answer: its agent reports no outcome, Vibe64
records the reply as finished when the turn ends, and no Status message appears.
Its turn still works on the plan with the role Router gave it: Senior's or
Junior's ticks and Progress are saved.

A request that needs a plan always gets one, and you never have to ask for
Senior. Router decides from your latest message: an earlier "don't change
anything yet", or a question answered before, never makes a later "make the
plan" a conversation, and planning always goes to Senior, whatever role Router
names. If a plan request still reaches Junior (or a turn Router took for a
conversation), it writes nothing, not even a draft: it hands the request over
and ends its turn with one short line. A **Senior is making the plan.** notice
appears, the chat shows the automatic **Senior makes the plan.** message, and as
soon as the first turn ends Senior writes the plan from your request and the
conversation in a Planning turn of its own, asking first when a current plan exists and you
haven't said whether to update it or archive and replace it. Planning then waits
for your go-ahead as usual. While the current plan is building, checking or
waiting, Senior asks nothing: a request for another plan goes in the queue after
it, and only a change to the current plan changes it. A plan Junior writes anyway is refused and handed
over the same way, without its text. **Stop** during the first turn hands
nothing on. This happens only in Auto: in a Junior chat, which you chose, Junior
writes nothing and tells you that plans need **Senior** or **Auto**, which you
choose in **Chat mode**.

You never have to ask twice for an action either. If a request to act still
reaches a turn that may only answer (a turn Router took for conversation) or only
plan (Senior's Planning turn), that turn does nothing itself and never tells you to
do it yourself: it hands the request on and ends its turn with one short line. A
notice such as **Junior is doing what you asked.** appears, the chat shows the
automatic **Junior does what you asked.** message, and as soon as the first turn
ends the same request continues as an Implementation turn that may act: Junior's
after Senior's Planning turn, the same role's after an answer. It does exactly the
action you accepted or asked for, then reports its outcome like any
implementation. A Planning turn asked to make the plan and implement it saves the
plan first. **Stop** during the first turn hands nothing on.

At planning, implementation and review, the working agent reports one of four
outcomes:

- **Continue** keeps its stage and role while authorised work or checks remain.
- **Handoff** reports finished implementation. From an implementation turn on
  the active plan (or Senior's **Complete** there), it reports the plan
  finished, and Vibe64 refuses it while an item of the plan is still not built
  (`- [ ]`), naming it: the plan stays in Implementation until every item is
  built. Accepted, it starts the plan's **Review and Deslop**, one turn on
  Senior: it reads every page of Plan and Progress, verifies every item against
  the code as it is now, fixes in-scope gaps, each with a test that failed
  first, deslops the plan's changes without changing what they do, and ticks
  each item the proof covers, or asks you numbered questions and waits. If it
  discovers substantial necessary rework, it updates the technical plan and
  Progress within the agreed outcome and hands that work back to the
  implementation, whose next finished report starts a fresh Review and Deslop.
  Without a plan, the work ends with that turn: no review, Deslop or UI pass
  runs, and [Automatically save changes](chat-settings.md) saves it (see
  [Follow a plan's steps](plan-steps.md#a-plans-steps)).
- **Wait** is only for something outside the chat (another session's commit, a
  deploy finishing, a test machine, a release), and
  for a finished plan that waits for **Implement plan**. It ends the request,
  naming what it waits for in the AI's own words (**Waiting for: …**), and your
  next message goes on. A plan's turn that waits leaves the plan waiting,
  saying what for, and your next message carries the plan on (Colleague's and
  another session's are answered as requests of their own). Anything the AI
  needs from you (an answer, an OK, a choice) must be a numbered question, which
  leaves the plan waiting for you: your reply carries it on. A
  status question or clarification is incorporated into the ongoing work; it
  does not abandon review.
- **Complete** is available only to Senior. The plan's Review and Deslop is
  done once every item is proven and it has completed the plan; Vibe64 then
  archives the plan and saves the work. No pass runs after it.

Once you approve a plan, it runs to the end. Junior works every ready item at
the same time, each split again into subagents, and works items one after
another only when one needs another's result or they share files, a database
or a Preview. It runs each item's own focused checks, never
the full test suite: once every item is proven, Vibe64 runs it once itself,
before the plan's Review and Deslop (see [The plan's
Verification](full-test-suite.md)).
When the plan changes during Implementation, because Junior hands an item to
Senior to correct or you ask for a change while the plan is built, the chat
says **Senior is changing the plan. Implementation continues once
the change is saved.** and shows **Senior changes the plan.**; Senior changes
the plan in a turn of its own, and once the change is saved Vibe64 continues the
implementation in a new turn without you asking (**Plan changed. Implementation
continues.**). If your request replaces the plan with a new one instead, the
new plan waits for your go-ahead. Your messages never stop or pause the plan:
they join the running turn, or the plan's next one. A question for you, or the
AI saying it waits for something, leaves the plan waiting for you, Senior's
while it changes the plan included: your reply carries it on. **Stop** ends the
AI's turn and the plan waits for you; **Pause**, above the message box, holds
the plan once the running turn ends, and **Resume** carries it on from the plan
as it now is, including items ticked or changed meanwhile (a plan that was
waiting for you shows its wait again, for your next message). The next step above the
message box says where the plan is; see [The next step above the message
box](plan-steps.md#the-next-step-above-the-message-box).

Nothing runs by itself at the end of a turn, and no pass ever does. The one
exception is a finished plan: once its implementing turn reports every item
built, Vibe64 starts its Review and Deslop. Work done without a plan is not
reviewed, deslopped or UI-passed automatically: it ends with its
implementation, saved when Automatically save changes is on. Ask for those
checks when you want them, from [Passes](passes.md) or by typing them in chat,
such as **Deslop**, **UI pass** or **Run the Review pass**: each runs as a
request of its own.

A turn that asks you a question (numbered questions or **Possible answers**
choices, the replies for which the composer shows answer controls) always waits
for your answer, whatever outcome the agent reported, while the questions are the
last thing the agent wrote: anything it writes after them, a short closing line
included, ends them, and the turn goes on as reported. The composer, Colleague
and this wait read the same questions. Auto never
moves to the plan's Review and Deslop, continues or completes past an open question. The next
step above the message box says what needs you, such as **Needs you: 1 of 6 built,
0 tested · Replies join their thread** and **It asked you something. Reply below; your
reply goes back to it.**, with no button: the request has ended, and reopening
the session or recovery after a restart sends nothing. Your reply is a new request that Router routes as usual, so answering
"Yes, fix them" starts implementation, which, for a plan, ends in its Review
and Deslop. Where the plan's Review and Deslop asked you questions or waited
for you, the plan waits for you: your reply is the review's next turn, which
answers it first and carries the review on. At Planning with an active saved plan,
**Implement plan** remains available.

The agent's concrete explanation appears as an ordinary **Status** message in
chat. It is evidence of the reported work, not independent verification.
Auto stops after two consecutive turns without reported progress, saying why:
a plan waits for you (your next message carries it on, and the count starts
again), and other work ends (your next message goes on); no limit counts
automatic steps. This does not
grant permission to change the product scope.

The steps Vibe64 sends by itself (the next **Continue implementation**, a
plan's Review and Deslop, or a turn resumed after a server restart) run as you, the person
who sent the request, with your current access. Claude in Main chat can use the
application's actions in them as in your own messages, for example to pause or
resume its goal or to look up what it can do. If your access to the workspace or
project was removed meanwhile, such a step still runs, but every application
action it tries is refused.

If implementation is blocked on a requirement you want to defer, say so explicitly
in **Auto**: for example, “Exclude actual email delivery from this implementation.
Keep email setup and real delivery testing as future work before release, and
finish the remaining plan.” Without an explicitly requested role, Router sends
this scope change to **Senior**, who can edit the saved Plan. Junior can update
Progress but cannot remove agreed requirements.

Senior records the deferred requirement and its agreed timing under **Deferred
work** in Progress before removing it from the current acceptance scope, keeping
the completed implementation evidence. When every remaining item is checked and
supported by evidence, the plan's Review and Deslop completes the revised plan.
Missing resources for the explicitly
deferred work do not block that completion. Remaining implementation continues;
a pause or missing evidence can still stop it. Ordinary draft-plan edits do not
complete a plan just because all their items are checked.

Deferral does not complete the excluded work or schedule it automatically. Its
record stays with Progress, including after the completed plan moves to History.
Use the document icon beside the usage percentage to open **Progress** in
Current plan or History. Explicitly request the deferred work when ready. The same conversational steps apply on desktop and mobile. Colleague can
explain this process and offer to send your explicit scope-change request through
the existing chat action; an explanation or offer alone does not authorise it.

The composer's **Stop** pauses the current workflow and interrupts active work
or request preparation. Auto retains the stage, plan and completed changes.
Stop ends the turn: the next message you send is a new request, which Router
routes afresh as usual (naming **Senior** or **Junior** in it still chooses the
role). It never joins the stopped turn; sent while that turn is still ending, it
waits a few seconds for it to end, and if it is still ending after that, the
message is left unsent for you to send again.
A late successful result cannot undo Stop. Stop leaves a plan on, waiting for
you (**Waiting for you: you stopped the AI's turn**): your next message starts
a fresh turn at its stage; other work goes on with your next message too.
A turn that ends without saying where it got (no report, a failed or
interrupted turn, a report that named another turn or a plan that changed
since) moves nothing: the AI may still be at it (Claude Code starts the same
turn again to read a background task's result), and then the chat reads as
working again. Once nothing runs, the card reads **The AI stopped without
saying where it got**, with one **Continue**, which sends its step again; your
next message goes on too. Nothing retries it by itself, and the chat never
says **Waiting for you** for it. A failed or interrupted turn's red entry in
the chat says what ended it.

The bar above the message box says what is true now: whether the AI is
working (its engine says so) and where the plan is (its step, such as **Plan:
working · 3 of 9 built**, or why it waits). While the AI works, the bar never
shows a question the AI may still say more after, an interrupted turn, an
unconfirmed delivery or a request's error: it reads as the plan at work. A wait
that still holds while the AI works (the final check failed, or Vibe64 couldn't
start the plan's next turn) stays in the line, as **Plan: working · the final
check couldn't run**.

A message you send is always a request of its own, at the chat's mode. If the
AI is still working in a turn that belongs to no request any more (an earlier
request ended, and the AI went on to read a background job's result), your
message stops that turn, and any background task it left running (a Monitor
watching a log, say), and starts its own, answered on its own: it never joins
the earlier, finished request.

Nothing that stops a step starts it again by itself. A step its AI account
refuses before anything is sent (the account is signed out in **AI Accounts**,
say), a step another turn or message came before, or a turn an interruption
ended (a lost connection, a usage limit, a crash) ends with the reason (a plan
waits for you); your next message goes on, and setting an account or the
limit resetting starts nothing. A planned restart's notice pauses no step: the next
step starts in its window as usual, and the AI is told about the restart. After
an orderly restart the turn that was running carries on by itself, once (see
[Coding agent recovery](coding-agent-recovery.md#when-a-turn-is-interrupted)).
Only a message that may already have reached the assistant is different:
**Check delivery** checks its original receipt without sending a second copy,
and until then that message holds the chat. Stopping keeps history and file
changes and lets you send a new request; nothing starts by itself after it. A
delivery check remains necessary for an uncertain attempt; stopping does not
prove it was never delivered.

Recovery errors and controls stay above the composer; workflow explanations stay
in the scrollable chat. Desktop and mobile use the same controls. Colleague can
explain the retained stage and blocker and offer to stop work or send your requested
continuation through its existing actions. An explanation or offer alone does not
authorise another turn. Colleague's watches treat a request that ended asking
you something, an unconfirmed delivery and a plan waiting for you as needing
attention; a paused plan doesn't need you.

A plan's Review and Deslop always runs on Senior, even when both roles use the
same model; you can't choose another role for it. Junior's implementation turns
before it end by saying what changed and what was checked, without asking you
to try or publish the work; see [How each turn ends](chat-settings.md#how-each-turn-ends).
Once it completes the plan, the plan is archived, **Automatically save changes**
runs **Save**, and nothing asks you anything more. **Stop**
during it leaves the plan waiting there; your next message starts it again. Work without a plan ends after its implementation, with no Senior turn,
and goes straight to **Save**. Senior, Junior and Custom chats in Main chat
work the same way: their implementing turn's report that the plan is finished
starts the plan's Review and Deslop (a Custom chat runs it on its own Custom
model); see [Choose what happens once work is finished](chat-settings.md).
Colleague can explain automatic save and a plan's Review and Deslop.

Unfinished checks continue in the plan's Review and Deslop; substantial necessary
rework returns to the implementation and comes back to the review. A changed product requirement
needs your decision. Planning-only work waits for your request to implement it.

The next step above the composer shows only the actions available now.
In chat history, select **Workflow details** to expand a saved outcome and its
reason; select it again to collapse it. Restored outcomes are also collapsed.
A separate delivery or cleanup error retains its own **Details** and recovery
actions until resolved. Clicking a workflow action immediately shows **Starting…**,
**Pausing…**, **Resuming…** or **Checking…** on that button while it is
submitted. Other
workflow submissions are disabled until it settles. While the assistant answers
a message, **Implement plan** stays greyed out, its reason in its tooltip
(**available when this answer ends**, or **… once your message is sent** while
your message is sent); the plan's **Pause** and **Resume** never wait for an
answer ([Plan steps](plan-steps.md#when-the-plan-waits-for-you)); **Check
delivery** stays available.
**Check delivery** inspects the saved
attempt without starting another copy. If a control cannot start or the saved
plan has changed, Vibe64 says why in a message at the bottom of the screen and
beside the controls. The reason beside the controls stays until you press a
workflow control again or the workflow itself moves on (another request, or a
new stage, state or delivery); inspect the current state before trying again.
**Implement plan** still sends a new request, and shows a refusal the same way
if that request cannot start.

When Auto is waiting at Planning with an active saved plan, the next step says
**Plan ready** and offers **Implement plan** and **View plan**, and goes on
offering them once the answer to any other message you send meanwhile ends, or
you stop it, until you approve the plan. These are
specific alternatives, not a generic “resume” command. **View plan** opens the
existing Current plan dialog without sending anything. To revise the saved plan,
send the requested changes through the composer. **Implement plan** sends
a new human request authorizing implementation within the saved plan's scope;
it starts Junior implementation, followed by the plan's Review and Deslop. Your
composer draft and attachments remain untouched. The button cannot reinterpret
the original planning request or become another automatic planning continuation.

The next step is a card of one row: an icon, its headline, **More** and its
actions. The headline ends in "…" where it runs out of room; pointing at it, or
pressing and holding it on a touch screen, shows the whole of it. **More** opens
the rest, and on a phone the secondary actions the row has no room for (**View
plan**); **Stop** and **No** stay on the row (see [The next
step above the message box](plan-steps.md#the-next-step-above-the-message-box)).

Without an active saved plan, a request that ended offers nothing to press: it
says why it ended, and your next message goes on. An uncertain delivery offers
**Check delivery**; it does not offer implementation.
If the selected plan changed or is no longer active, implementation is refused:
open **View plan**, inspect the current document, and send your intended request
in chat. No plan is silently reopened. These controls behave the same on desktop
and mobile. Colleague can explain them or offer to send your explicit request
through its existing chat action; an explanation alone starts no work.
Senior, Junior and Custom report the same outcomes, except that a message their
agent only answers, changing nothing, reports none (see [Choose what happens
once work is finished](chat-settings.md#when-work-is-finished)); their work ends
with their own agent's last turn, with no Router. Junior and Custom cannot mark
a plan completed.

Executing the current plan requires it to be Active. A missing or Completed plan
is explained without reviving an old task. Independent work does not need a plan.
Junior updates Progress and existing checklist marks as work goes: a half tick once an item is built, a full tick once
it is proven (see [Checklist marks](plans.md#checklist-marks-and-item-statuses)). Only Senior can manage the plan’s
lifecycle, and only the plan's Review and Deslop marks it Completed, after verifying the evidence, once every item is proven.


If an automatic handoff failed before its message was sent, you can type a new
request and use the ordinary **Send** button (or speak a new request). Sending
replaces that failed, unsent handoff; it does not complete that work. So does a
request you send after a step ended: your request replaces the step, and
nothing starts the step afterwards. The previous coding history, plan and file
changes remain; while the plan is on, your request is the plan's next turn,
answered first, and carries the plan on. A handoff with unconfirmed delivery still requires **Check
delivery** first.
Colleague can explain these choices and offer to help you continue; sending new
work requires your direct request or accepted offer.
