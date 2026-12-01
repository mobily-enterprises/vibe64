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

Auto uses three workflow states: **Working**, **Waiting** and **Complete**.
The current stage is separate: **Planning**, **Implementation** or **Review**.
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
for your go-ahead as usual. A plan Junior writes anyway is refused and handed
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
- **Handoff** reports finished implementation. Vibe64 refuses Junior's handoff
  while an item of the plan is still not done (`- [ ]`), naming it: the plan
  stays in Implementation until every item is built. When Junior implemented the
  current plan, Senior then reviews the plan in a turn of its own (**Senior
  reviews the plan.**): it reads every page of Plan and Progress, verifies every
  item outside the plan's Passes section against the code as it is now, fixes
  in-scope gaps, each with a test that failed first, and ticks each item the
  proof covers, or asks you numbered questions and waits. If
  Senior discovers substantial necessary rework, Senior updates the technical
  plan and Progress within the agreed outcome and hands that work back to Junior.
  Junior finishes it, then Senior reviews the plan again. Without a plan, or when
  Senior implemented it in Auto, the work ends with that turn: no review, Deslop
  or UI pass runs, and [Automatically save changes](chat-settings.md) saves it.
  In a **Senior** chat, Senior's handoff of its own built plan goes on to
  Senior's review of it by itself instead (see [Follow a plan's
  steps](plan-steps.md#a-plans-steps)).
- **Wait** retains the stage for a real blocker, your required decision or an
  explicit pause. A status question or clarification is incorporated into the
  ongoing work; it does not abandon review.
- **Complete** is available only to Senior. Senior's review is done once every
  item outside the plan's Passes section is proven and, when the review ran the
  plan's Review pass (it does while Review is the plan's next pass), the Review
  item is ticked too: a plan with passes then moves on to the others, each in
  its own Senior turn (see [A plan's passes](passes.md#a-plans-passes)), and
  after the last one Vibe64 completes and archives the plan and saves the work;
  Senior completes a plan without passes itself.

Once you approve a plan, it runs to the end. Junior works its items in the
plan's order, doing one earlier only when the plan says another depends on it,
and recording why in Progress. It runs each item's own focused checks, never
the full test suite: no step of a plan runs it, Senior's review and the passes
included. Once the plan is finished and saved, Vibe64 asks you once whether to
run it (see [Run the full test suite after a plan](full-test-suite.md)).
When the plan changes during Implementation, because Junior hands an item to
Senior to correct or you ask for a change while the implementation waits for
you, the chat says **Senior is changing the plan. Implementation continues once
the change is saved.** and shows **Senior changes the plan.**; Senior changes
the plan in a turn of its own, and once the change is saved Vibe64 continues the
implementation in a new turn without you asking (**Plan changed. Implementation
continues.**). If your request replaces the plan with a new one instead, the
new plan waits for your go-ahead. Only a question for you or **Stop** pauses
the plan; **Continue**, above the message box, resumes it from the plan as it
now is, including items ticked or changed meanwhile. A turn that builds another
item starts a fresh allowance of automatic steps. The next step above the
message box says where the plan is; see [The next step above the message
box](plan-steps.md#the-next-step-above-the-message-box).

After implementation, Auto adds Senior's review only in one case: Junior
implemented an involved plan and that plan is still active. That review runs
the plan's Review pass in the same turn while Review is the plan's next pass,
and no other pass; the plan's own Passes section holds its passes. Work done
without a plan is not reviewed, deslopped or UI-passed automatically: it ends
with its implementation, saved when Automatically save changes is on. Ask for
those checks when you want them, from [Passes](passes.md) or by typing them in
chat, such as **Deslop**, **UI pass** or **Run the Review pass**: they run in a
small plan of their own.

A turn that asks you a question (numbered questions or **Possible answers**
choices, the replies for which the composer shows answer controls) always waits
for your answer, whatever outcome the agent reported, including when the agent
adds a short message after the questions, such as "I'll continue once you've
answered." The composer and this wait read the same questions: the newest among
the agent's last ten messages since your latest message. Auto never
moves to Senior's review of the plan, continues or completes past an open question. The next
step above the message box says what needs you, such as **Item 2 of 6, Replies
join their thread needs you** and **It asked you something. Reply below; your
reply goes back to it.**, and offers no **Continue**; reopening the session or
recovery after a restart sends nothing. Your reply is a new request that Router routes as usual, so answering
"Yes, fix them" starts implementation, which, for a plan, Senior then reviews.
A reply to a plan's pass that asked you questions goes straight back to that
pass instead, on Senior, without Router. So does a reply to Senior's review of a
plan that asked you questions or waited for you: the review goes on with your
answer (and with the Review pass it runs), and once it finds every item done,
the plan's other passes run. At Planning with an active saved plan,
**Implement plan** remains available.

The agent's concrete explanation appears as an ordinary **Status** message in
chat. It is evidence of the reported work, not independent verification.
Auto waits after two consecutive turns without reported progress or eight
automatic steps. Inspect the reason and choose **Continue** above the message box to carry on the
waiting stage with a fresh allowance. This does not grant permission to change the product scope.

The steps Vibe64 sends by itself (the next **Continue implementation**, a review,
a plan's pass, or a turn resumed after a server restart) run as you, the person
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
supported by evidence, Senior's review is done and the revised plan moves on to
its passes. Missing resources for the explicitly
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
A late successful result cannot undo Stop. Choose **Continue** above the message box when ready;
this starts a fresh turn at that stage. A failed or interrupted turn, or
one ending without a confirmed outcome, leaves **Waiting** with a concrete reason.

When a server restart cuts off the scheduling of the next step (the turn ended
while the server was down), the restarted server decides that step as it starts
up again, the same way as a step another turn came before (below): nothing of it
was sent yet. Only a message that may already have reached the assistant waits:
**Retry** checks its original receipt without sending a second copy. Within one
server run, opening a session never sends another turn.

Another turn can come before an automatic step, such as Senior's review of a
built plan: a message from another session gets its answer, or a turn is still
running, or a question or approval is pending when the step is ready. The step
is then not dropped. The next step above the message box says, for example,
**Next: Senior review, when this answer ends** and **It starts by itself.**
(**Next: Senior review and Review pass, …** when the review runs the plan's
Review), and its **Details** say **Senior's review starts by itself once the
current turn ends**. When that turn ends, Vibe64 decides the
step again from the conversation and plan as they are then and starts it, with
no page open. If the server restarted first, it does so as it starts up again.
The step waits for you instead when:

- a message of your own came after Vibe64 decided the step (**A message came
  after Vibe64 decided this step, so it waits for you: Continue takes it**):
  your message is newer than the decision, so only your **Continue** starts it;
- the answer that came first asks something (**The last answer asks something,
  so this step waits for you: Continue takes it**);
- the plan changed so that the step no longer fits it: send a new request.

A step its AI account refuses before anything is sent (the account is signed
out in **AI Accounts**, say, or the AI says it isn't signed in) waits for an
account instead: the step's line gives the account's own words and then
**Vibe64 starts this step once an AI account you can use is set in AI
Accounts.** Once you set one there, Vibe64 decides the step again as above and
starts it by itself, once; **Continue** still starts it at any time.

Another session's messages and Vibe64's own notes are never your word on it.
A message from another session that arrives just as the turn before the step
ends gets its own answer first, and the step starts once that answer ends; it
never replaces the step.
When the step waits for you, **Continue** above the message box takes it from
the conversation as it now is.
An unsent handoff shows **Stop** beside **Continue**. A step that starts by
itself once the running answer ends shows **Don't start it** instead, which
keeps it from starting and leaves the answer running; the message box's
**Stop** stops the running answer and that step with it. Either preserves
history and file changes, and lets you send a new request; nothing starts by
itself after it. A delivery check remains
necessary for an uncertain attempt; stopping does not prove it was never delivered.

Recovery errors and controls stay above the composer; workflow explanations stay
in the scrollable chat. Desktop and mobile use the same controls. Colleague can
explain the retained stage and blocker and offer to stop work or send your requested
continuation through its existing actions. An explanation or offer alone does not
authorise another turn. Colleague's watches treat Waiting as needing attention.

In Auto, only Senior reviews a plan, even when both roles use the same model.
When Junior implemented it, Senior reviews it in a turn of its own, which also
runs the plan's Review pass while Review is its next pass (**Senior reviews the
plan and runs its Review pass.**), so the plan's changes are reviewed once, and
runs no other pass. Junior's implementation turns before it end by saying what changed and
what was checked, without asking you to try or publish the work; see [How each
turn ends](chat-settings.md#how-each-turn-ends). Once Senior has reviewed the
plan, each other item in its Passes section runs in its own Senior turn, over the
plan's changes, with a notice such as **Security pass started: the plan's next
pass (Security pass: the plan's changes)**; after the last one the plan is
completed and archived and **Automatically save changes** runs **Save**. A new
plan's Passes start with the ticks under **After a plan** in
[Passes](passes.md#choose-the-passes-each-new-plan-starts-with): **Review** and
**Security pass** always; **Data pass**, **Quality pass**, [UI
pass](ui-pass.md) and **Deslop** for new chats. **Stop** during a pass pauses
the plan at that pass; **Continue** above the message box runs it again. The
step above the message box has its own **Stop** while a pass runs or waits for
your answer: it quits the passes, none starts by itself, and the step says
**Passes stopped at …** with how many are left; **Continue** restarts them from
that pass. Work without a plan
ends after its implementation, with no Senior turn, and goes straight to
**Save**. Nothing runs when a turn ends. Senior, Junior and Custom work the
same way, except that only a Senior chat reviews a plan and runs its passes by
itself (in a Junior chat **Continue** above the message box starts them; a
Custom chat's **Continue** runs a reviewed plan's passes);
see [Choose what happens once work is finished](chat-settings.md). Colleague
can explain automatic save and a plan's passes and, for the owner, change the
**After a plan** ticks through the chat mode action.

Unfinished checks continue in Senior's review of the plan; substantial necessary
rework returns to Junior and comes back to Senior. A changed product requirement
needs your decision. Planning-only work waits for your request to implement it.

The next step above the composer shows only the actions available now.
In chat history, select **Workflow details** to expand a saved outcome and its
reason; select it again to collapse it. Restored outcomes are also collapsed.
A separate delivery or cleanup error retains its own **Details** and recovery
actions until resolved. Clicking a workflow action immediately shows **Starting…**,
**Continuing…**, or **Checking…** on that button while it is submitted. Other
workflow submissions are disabled until it settles. While the assistant answers
a message, **Implement plan** and **Continue** stay greyed out with the reason
under them, **Continue is available when this answer ends.** (or **… once your
message is sent** while your message is sent); **Check delivery** stays
available. **Continue** acts on the saved workflow without resending its
original chat message. **Check delivery** inspects the saved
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
it starts Junior implementation, followed by Senior's review of the plan. Your
composer draft and attachments remain untouched. The button cannot reinterpret
the original planning request or become another automatic planning continuation.

The next step is a compact card: an icon, its headline and lines, then its
actions, which share a row when space permits and take their own row on narrow
screens. The headline stays on one line, ending in "…" where it runs out of
room; pointing at it, or pressing and holding it on a touch screen, shows the
whole of it (see [The next step above the message box](plan-steps.md#the-next-step-above-the-message-box)). **Details** expands the full explanation; touch controls remain easy to tap.

Without an active saved plan, paused Planning, Implementation or Review offers
**Continue**, which carries on that stage and no other. An
uncertain delivery offers **Check delivery** instead; it does not offer implementation.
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
Senior's review proves it (see [Checklist marks](plans.md#checklist-marks)). Only Senior can manage the plan’s
lifecycle and explicitly mark a plan without passes Completed after verifying the evidence, and only once every item is proven; Vibe64 completes a plan with passes after its last pass.

If an automatic handoff failed before its message was sent, you can type a new
request and use the ordinary **Send** button (or speak a new request). Sending
replaces that failed, unsent handoff; it does not complete that work. So does a
request you send while a step waits for another turn to end: your request
replaces the step, and nothing starts the step afterwards.
The previous coding history, plan and file changes remain. **Continue** above the message box still
continues the retained stage, and **Stop** cancels it without sending new work.
A handoff with unconfirmed delivery still requires **Retry** first.
Colleague can explain these choices and offer to help you continue; sending new
work requires your direct request or accepted offer.
