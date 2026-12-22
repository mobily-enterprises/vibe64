# A planned restart of the workspace (heads-up, pause, resume)

A host that runs Vibe64 for you can restart its machine for an update. It
gives notice first, which names the restart's time. Until then Vibe64 pauses the
work that must not be cut in half, tells every AI that is working, and after
the restart picks up where it left off. On your own computer nothing gives
such notice, so none of this appears.

## Before the restart: the amber banner

Every open page of the editor shows an amber banner across the top:

> This workspace restarts at 07:40 (in 4 minutes): Platform update. Save,
> Update, Preview starts and deploys are paused until then; everything running
> then stops, and the AI picks up where it left off afterwards.

The time is in your own time zone, and the countdown moves every second. The
reason is whatever the host gave. Once the restart's time has come, the banner
changes by itself, with no reload:

> This workspace is restarting now: Platform update. It will be back in a
> moment. Save, Update, Preview starts and deploys stay paused until then, and
> the AI picks up where it left off.

When the editor stops answering, the page says **Updating…** instead, alone,
until the workspace is back.

## What is paused, and what still works

Until the restart these are paused, because a restart in their middle could
leave something half done:

- **Save** and **Update this session**: the session header's Save button is
  disabled, and its tooltip and the Save window say "Paused until 07:40: this
  workspace restarts then";
- starting **Preview** or **Run** when its output has Prepare steps: the
  Preview status says "Paused until 07:40: this workspace restarts then". One
  without Prepare steps, or one already running, starts as usual;
- **Workspace preparation**;
- adding, archiving or removing a project;
- creating or archiving a session;
- saving **Development Env** values;
- the AI's own Git commit, push and rebase;
- a host's own lasting operations, such as **Publish to staging** and
  **Deploy to production**.

From the restart's time the paused controls say "Paused: this workspace is
restarting now" instead.

Anything paused that you try anyway is refused with the time, for example:
"Save is paused: this workspace restarts at 07:40 UTC. Try again after the
restart." (Messages from the server name the time in UTC.) From the restart's
time it says "Save is paused: this workspace is restarting now. Try again in a
moment."

Reading, browsing files, the chats, an already running Preview, and running
commands all keep working, and so does the AI: the notice is information only,
so a plan's next turn starts as usual. Nothing already running is stopped
early: a Save that started before the notice finishes if it can.

## What the AI is told

Every chat whose AI turn is running (Main chat and every temporary chat, in
every open session) gets a note from Vibe64, shown as Vibe64's, never as yours:
the restart time, and to keep working. It must not end its turn, or stop or
skip commands, checks or subagents that are running: whatever still runs at
the restart is stopped then, and Vibe64 resumes the turn afterwards, naming
what was stopped, so nothing is thrown away early. It must not start installs
or migrations, which a restart in their middle could leave half done, and
Saves, Updates, Preview starts and deploys are paused. Before the minute
before the restart it writes one line of where it is and what's next in the
plan's Progress, then goes on working. A chat with no running turn is left alone; a
turn that starts before the restart gets the same note first. In the last
minute the note asks the AI to write it at once, and from the restart's time
it says the workspace is restarting now: it never names a time that has
passed. Short helper runs (prompt ideas, session names, Save subjects) are not
told and are simply ended by the restart.

## After the restart: the green message

Once the workspace is back, every page shows a green message, once:

> Restarted for an update at 07:40. Nothing was lost. The AI in 2 sessions
> picked up where it left off. Stopped then: 2 commands in “Checkout form”; a
> command in “Logs”.

It names each session once and counts its stopped commands; the AI's note in
that session's chat names the commands themselves. "The AI in 2 sessions picked
up" counts only the sessions whose AI Vibe64 actually resumed, so the sentence
appears (or grows) within about 20 seconds as the resumes go out, and is left
out when none was resumed.

The restart keeps where the work was. The AI in each session whose turn was
running resumes by itself, once, as the person who sent the request, told what
was stopped ("Restarted at 07:40. This was stopped: your turn; the command
`npm test`. Continue from your notes."). That includes an AI that had ended its
turn and then started it again by itself (to read a background task's result,
say): that turn belongs to its request again, so it is resumed too. A plan whose final check was
running runs its whole check again, also when you had sent a message while it
ran. Nothing else starts: an AI that ended its
turn before the restart, or a turn you stopped, stays as it was; send a message
when you want it to go on (a plan waiting for you goes on with it). If a turn
can't be resumed, it stops and says why, and your next message goes on (a
plan's turn leaves its plan waiting for you, and your message carries it on). A message you
send as the workspace comes back, before the turn is resumed, takes its place:
the AI answers it, and a plan goes on from it. The sessions resume two at a time, the one you have
on screen first, so with many sessions working the last ones go on a little
later; none is skipped, and a session you switch to while it waits goes next.
Commands that were stopped are not rerun for you;
the AI reruns what it needs. **Dismiss** hides the message.
When the editor itself changed in the update, the message ends with **Reload
to get the latest version.** and has **Reload**: reload then to use the new
version (the When Vibe64 is updated guide says what reloading keeps). That is
the update's only notice: no second banner offers the same reload, and
**Dismiss** closes both the message and the offer. **Reload** is filled in the
banner's light colour and **Dismiss** outlined in it, on desktop and phone.
The red crash banner is for real crashes only: a planned restart stops the
editor cleanly and doesn't show it (see the Crashes guide).

## When the restart doesn't happen

If the host cancels the restart, or the workspace is still running when the
notice runs out (at most 3 minutes after the restart's time, while the banner
says it is restarting now), the banner goes, everything paused opens again, and
each AI that was told hears "the planned restart didn't happen; carry on." An
AI still working hears it at once; in a chat whose turn has ended the note
waits for your next message. Nothing was stopped, so nothing starts by itself.

## Planned sleep

A host can also stop its machine while nobody uses it, and start it again the
moment someone needs it: a planned sleep. It gives the same kind of notice,
naming the sleep's time, but nobody sees it: it comes only while the
workspace has been unused for a while, so the editor shows no banner, pauses
nothing at first, and tells no AI about it. Once the host says the machine is
still unused and ready to sleep, which it does seconds after the notice, the
crucial work above is refused for the rest of the sleep's short lead, in a
sleep's words: "Save is paused: this workspace is going to sleep. Try again in
a moment, and it stays awake." The moment anything uses the workspace again
(someone opens the editor, an AI turn or a check starts), the host calls the
sleep off and nothing is refused.

The editor stops as it does for a restart, recording what it stops. Once the
machine is back, every page shows the green message once, for example:

> This workspace slept at 02:10 after 30 minutes unused and woke at 08:41.
> Nothing was lost.

No AI was working when it slept, so nothing resumes; anything else the sleep
stopped is named after "Stopped then:", as after a restart. On your own computer
nothing sleeps, so none of this appears.

## What Colleague can do

Colleague can explain the banner, what is paused and until when, and what was
stopped and resumed afterwards. It cannot move, cancel or skip a planned
restart or sleep, and it cannot run a paused operation before the restart: the
same refusal applies to it.
