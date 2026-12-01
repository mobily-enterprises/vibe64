# Pause and resume a goal

This continues [Goals and model changes](coding-agent-goals.md) for Claude and Codex goals.

For a Claude goal, **Pause goal** stops the current work and keeps the goal.
It takes effect at once and sends nothing to the AI, so it works even when the
AI account is out of credit or at its usage limit, and no AI turn is spent
acknowledging it. Vibe64 also stands Claude's own goal checker down with
Claude's local `/goal clear` command, which makes no AI request: right away when
Claude is idle or paused the goal itself, otherwise the next time Claude starts,
for your next message. The chat then shows **Goal cleared:**, but Vibe64 keeps
the goal, paused, and tells Claude so with each message; choose **Continue**
above the message box to carry on. **Cancel goal** clears the goal with the
same local command. **Pause goal**, **Stop**, or Claude's own structured Pause
action makes a Claude goal paused. A goal you paused or stopped yourself is
yours: only its **Continue** above the message box resumes it. A message you
send meanwhile, whatever it says, is answered as its own turn; Claude reads that
only your **Continue** resumes the goal, and if you ask it to, it tells you to
choose **Continue**. A server restart, a deploy, reconnecting or reloading the
page leaves it paused too. When a turn ends any other way, for example at a
server restart, the goal stays active and its chip says **Goal not
running**, with no red light and no clock: **Pause goal** is offered, and your
next message continues it. A server restart or deploy continues it too. At the account's usage limit the chip
shows **Goal waits: usage limit** instead: Vibe64 continues the goal by itself
about a minute after the limit resets, also after a server restart or deploy;
open **Goal** to see when. Out of credit, or when no reset time is known, it
shows **Goal paused: no credit** or **Goal paused: usage limit** and waits for
you: a server restart does not continue it. **Pause goal** and **Cancel goal**
in **Goal**, and **Continue** above the message box, are offered while it
waits; **Pause goal** also keeps it from continuing at the reset. A reply saying the work is paused does not
change that; choose **Pause goal**.
If Claude's native checker reports that the goal is impossible, or ends a turn
after repeatedly preventing it from stopping, the goal shows **blocked**, with
the native explanation. The
unfinished objective remains available. A server restart does not automatically
resume that blocked goal. Resolve the reported prerequisite, then choose
**Continue** above the message box; use **Cancel goal** in **Goal** to clear it
instead. These controls
work on desktop and mobile. Colleague can explain the reason and recovery steps.
Claude in Main can also report a concrete external blocker through the structured
Block action. It retains a short reason and the objective, stops continuation,
and shows **Goal · blocked** without repeatedly asking Claude to continue.
Ordinary messages and reconnecting do not resume that goal. Supply the missing
input or resolve the prerequisite, then choose **Continue** above the message box, or ask
Claude in chat to resume the goal.
Running background agents or checks are work in progress, not an external blocker.
This works directly after **Start goal** or the goal's **Continue**, without a separate
chat message, and in the steps Vibe64 sends by itself for you, such as an Auto
workflow's next **Continue implementation** or a turn resumed after a server
restart. Goal commands retain the same current-access checks as ordinary
chat: the selected local editor project in the standalone editor, or the
signed-in session where the server requires sign-in. The model's structured action changes status; merely saying
“blocked” does not.

You can also ask Claude in Main chat to pause, including after a safe checkpoint.
You can send that request as a new message or steer it into the running turn.
After draining its work, Claude must invoke the application's structured Pause
action. That uses the same goal control and records stopped continuation intent;
a server restart must not resume it. An assistant reply saying “paused” alone is
not confirmation: check that the goal chip shows **Goal paused**. If it does not,
use **Pause goal**.

To carry on after Claude paused the goal itself, or a goal that is blocked or
waits, ask Claude in Main chat to resume or continue the goal (for
example “Deployment is done, continue!”), or choose **Continue** above the
message box.
Claude invokes the application's structured Resume action, which works on a
paused, blocked or waiting goal and is refused when there is nothing to resume,
and for a goal you paused or stopped yourself, which only your **Continue**
resumes.
The goal continues as soon as that reply ends, through the same Resume as the
goal's **Continue**, once, as you; until then the chip still shows the
goal's previous state. A server restart or deploy before then continues it too.
**Pause goal**, **Stop** or **Cancel goal** before the reply ends keep it from
continuing. An assistant reply saying the goal continues is not confirmation:
check that the chip shows the goal running, or choose **Continue** above the
message box.
Temporary chats, AI tasks, child agents and Colleague cannot invoke Main's
self-pause, Resume or Block actions; Colleague can explain these steps.
Closing, archiving or renewing a session never depends on these actions: an
older session with no saved AI choice still closes and renews normally.
When Claude invokes Pause or Block itself, its successful action response is
delivered before its process is stopped. No further application actions are
accepted during that handoff. If Claude does not acknowledge the response within
30 seconds, its process is stopped and the acknowledgement timeout is reported;
the paused or blocked goal remains saved. **Pause goal** and **Stop** remain
available during that wait. A server restart or deploy does not resume a paused
goal: choose **Continue** above the message box, or ask Claude in chat to continue it, when you
want work to continue.
You can choose **Set goal** and **Start goal** while Claude is working. The goal
uses the same conversation's steering path, and **Goal** shows it after Claude
acknowledges the command; until then the control shows **Starting…**. You do not need to stop the current work first.
Setting or resuming a goal while Claude works never interrupts that work: a
running command (for example a long deploy), background agents and background
tasks all continue. Claude moves a running command to the background, where it
keeps running, and reads the goal within moments.
**Stop** and **Pause goal** still stop work; use those controls when cancellation
is intended.
When a background task finishes, Claude stays working while it reads and handles
the result. Its goal controls remain available during that follow-up, including
a requested Pause after the worker's safe checkpoint. The worker finishing alone
does not mean the main assistant has finished. You can set the next goal after
the turn finishes as well as while it is working.
If the previous reply is still saving, the goal waits for that save before it is sent;
a failed save keeps the goal unsent and reports the storage error.
The goal dialog closes after the command succeeds. While acknowledgement is
pending, or if delivery fails or remains uncertain, it stays open with your
objective intact. Switching chats prevents a late reply from closing the new
chat's goal dialog.
If Claude rejects the goal condition before sending it, the attempt is failed,
not delivery-uncertain. Close the goal popover, choose **Cancel** beside that
failed attempt, then reopen **Goal** and enter the corrected objective. A word
such as `clear` is a command, not a goal condition. Cancelling this failed attempt
does not clear the previous goal or stop newer work. A genuinely uncertain send
still needs **Retry** to check its original delivery receipt first.
An existing unfinished goal must be cancelled before setting a different one.
The goal's **Continue** continues it in the same conversation. **Cancel goal** stops the
work and clears the goal, including a blocked goal that Claude has already
removed from its running process. After successful cancellation, **Set goal**
becomes available and reopening the chat does not restore the cancelled goal.
The native confirmation stays out of ordinary chat. Colleague can explain these
steps; use the same goal control on desktop and mobile.
If the goal changed while you were looking at it,
refresh its status before trying the action again. If a model change or context
renewal asks you to deliver the conversation briefing first, send an ordinary
chat message before starting or resuming the goal.
**Stop** remains available while Claude is waiting to acknowledge a goal command.
If Claude cannot confirm interruption, the error explains that the new instruction
was not sent. Reconnect and retry it after the previous process has stopped. An
unconfirmed process stop still requires recovery before a new attempt.
Use the goal control to inspect the objective and its current state. Delivered
Claude goal commands and native management confirmations stay out of ordinary
chat, including earlier generated **Goal set:** and **Goal cleared:** records
when you reopen it. New confirmations such as **No goal set** are also omitted;
command errors remain visible. Older confirmations whose command origin was not
saved may still appear until the operator applies the historical repair during
a stopped-service update. If the original native evidence is unavailable, those
older records stay visible; reporting the affected conversation is useful. Actual assistant work
and explanations remain visible.
Failed, pending or uncertain goal instructions keep their recovery controls and
show your objective without internal role instructions. Nothing is deleted from
native history, and quoted command examples remain readable.

For a Codex goal, **Pause goal** stops automatic scheduling and the current
conversation turn while preserving the goal; **Stop** pauses it the same way,
and only **Continue** above the message box resumes it. To use a different model sooner,
choose **Pause goal**, wait for the turn to stop, change the model in **Chat mode**,
then choose **Continue** above the message box. The same sequence works for Claude.
For a blocked Claude goal, **Pause goal** is also available: it preserves the
objective and stops automatic goal scheduling until you explicitly resume. An
assistant message saying it is paused does not itself change the goal state;
check the **Goal** control for the paused state.
If interruption cannot be confirmed, resolve the reported stop failure before
resuming; a paused goal alone does not confirm that the current turn stopped.
**Cancel goal** clears an unfinished goal without interrupting the
current turn; use **Stop** to stop that work. If cancellation fails, the goal stays
available for retry. Refresh a goal that changed before using its controls again.
If its status is unavailable, wait for the assistant connection and refresh.
An unavailable status does not mean the goal was cleared.
Open **Goal** to find these controls. For a long objective, use **View full goal**
to read it, then **Close** to return to the controls. This works on desktop and mobile.
