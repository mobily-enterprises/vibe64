# Planned restarts

A host that restarts the editor's machine for an update gives notice through a
file, which names the restart's time. The editor pauses the work a restart must
not cut, tells every running AI turn, records what the restart stops, and afterwards
resumes the turns that were running and says what happened, so a planned restart
costs nothing but the minutes it takes. For the chats the notice is information
only (7 Dec 2026, the owner's simple model): it holds back no step and starts none.

## Sources

- Main: `packages/vibe64-core/src/server/plannedRestart.js`
- `packages/vibe64-core/src/server/plannedRestartNotice.js`
- `packages/vibe64-core/src/server/Vibe64PlannedRestartProvider.js`
- `packages/vibe64-terminals/src/server/servicePlannedRestart.js`
- `packages/vibe64-terminals/src/server/plannedRestartSteering.js`
- `packages/vibe64-terminals/src/server/serviceShutdown.js`
- `packages/vibe64-terminals/src/server/serviceTurnRecovery.js`
- `packages/vibe64-terminals/src/server/assistantRoutingDelivery.js`
- `packages/vibe64-terminals/src/server/assistantRoutingInterruptions.js`
- `packages/vibe64-terminals/src/server/codexGitCommand.js`
- `packages/vibe64-terminals/src/server/agentSessionCommandRun.js`
- `packages/studio-health/src/server/studioHealthActions.js`
- `src/composables/usePlannedRestart.js`
- `src/lib/vibe64PlannedRestartPresentation.js`
- `src/components/studio/Vibe64PlannedRestartBanner.vue`
- `src/lib/vibe64ClientUpdateOffer.js`
- `tests/server/plannedRestart.unit.test.js`
- `tests/server/plannedRestartResume.unit.test.js`
- `tests/server/assistantRoutingTurnResume.unit.test.js`
- `tests/client/vibe64PlannedRestartPresentation.vitest.js`
- `tests/client/usePlannedRestart.vitest.js`
- `tests/client/vibe64ClientUpdateOffer.vitest.js`
- `docs/colleague-usage/planned-restarts.md`

## Public contract

The host names the notice file in the editor's environment,
`VIBE64_PLANNED_RESTART_NOTICE_FILE`; without it no notice is read. The file is
`{ schema: "vibe64.planned-restart.v1", id, restartAt, expiresAt, reason,
bootId }`, exactly these fields and optionally `kind` (`"restart"`, the
default, so a notice written before kinds still reads, or `"sleep"`), `expiresAt` at most 3 minutes after
`restartAt`, `bootId` this machine's `/proc/sys/kernel/random/boot_id`. It is
obeyed only while valid, unexpired and written in this boot; otherwise it is
ignored with one warning. Removing it before `restartAt` cancels the restart.
The reader reads it every 5 seconds and at its expiry.

While a notice is in force every crucial operation is refused with
`vibe64_planned_restart` (HTTP 409), a sentence naming the restart time in UTC
(from that time, "… is paused: this workspace is restarting now. Try again in a
moment.") and `details.restartAt`; nothing already running is stopped. The one list is
`CRUCIAL_OPERATIONS` in `plannedRestartNotice.js`: Save, Update, Publish to
staging, Deploy to production, workspace preparation, an output's Prepare
steps, adding, archiving and restoring a project, creating and archiving a
session, Env saves, and the AI's `git` commit, push and rebase through the Git
gateway. A chat's own steps are not among them: a plan's next turn starts in the
window as usual, led by the note. A host gates its own operations through the container token
`vibe64.planned-restart` (`refusal({ operation, label?, typicalMs? })` returns
null or `{ code, message, restartAt }`; `status()`), and its pages read
`usePlannedRestart()`. `crucialRunning()` lists the crucial operations running
now, notice or not (`[{ id, startedAt }]`, `id` the operation's), for a host that
stops its machine while it is unused.

A sleep's notice (`kind: "sleep"`, the host stopping its machine while it is
unused, `restartAt` the moment it stops) is followed and recorded the same way,
the record's `kind` saying so, but it refuses nothing by itself and the AI is
told nothing (`warning()` is empty, so no chat is steered or told). Only while
the host's readiness says the machine still takes that sleep is a crucial
operation refused, with "… is paused: this workspace is going to sleep. Try
again in a moment, and it stays awake.". The host gives that readiness as the
optional container token `vibe64.planned-sleep-readiness`
(`PLANNED_SLEEP_READINESS_TOKEN` in `plannedRestart.js`, `{ isSleepReady(notice)
}`), which the terminals feature takes and the reader asks at each refusal;
without one (`NO_PLANNED_SLEEP_READINESS`) a sleep's notice never refuses. The
page shows no banner for a sleep's notice. After the sleep the status reports
`restarted.kind: "sleep"`, `restartedAt` (when it stopped) and `backAt` (when
this editor started again; every restart reports it too), and the green message
says "This workspace slept at HH:MM after 30 minutes unused and woke at HH:MM.
Nothing was lost.". The gate's `ready()` resolves once this start is decided, so
a host can tell a start after a sleep.

When a notice comes, every chat whose turn runs (Main chat and temporary
chats in every open session) is steered with Vibe64's note through its own
steer; a turn starting in the window gets the note first. The note keeps the AI
working: not to end its turn, nor stop or skip the commands, checks or
subagents that run (the restart stops what still runs, and the resumed turn's
note names it), to start no install or migration (a restart in their middle can
leave them half done), that Saves, Updates, Preview starts and deploys are
paused, and to write one line of where it is and what's next in the plan's
Progress before the minute before the restart, at once in that last minute. It
once asked to stop long commands and tell subagents to wrap up, and an AI
stopped a plan check that had run 19 minutes and ended its turn (7 Dec 2026).
From the restart's time it says the workspace is restarting now: none of its
words names a time that has passed. Helper turns are not chats and are never steered. Each notice has a durable record,
`<systemRoot>/editor-private/planned-restarts/<id>.json` (the newest 20 kept),
in the editor's private state, which every session, agent and Preview has
hidden: until 24 Dec 2026 they were in `<systemRoot>/planned-restarts/`, where
a session could plant a record that put its own words in another session's
resumed turn (`20261224-planned-restarts-private` moved them, and one planted
there is never read). A record names the chats told,
the crucial operations and session commands (each command whole, on one line)
running at the notice and at the editor's stop (written synchronously as
shutdown begins), and how it ended.

An editor that starts at or after a minute before `restartAt`, finding a
record still in force (one naming its notice's boot) and no notice file, restarted. A restart keeps the state,
as any orderly restart does (Direct chat's interruptions): the one recovery pass
as the server starts (`serviceTurnRecovery.js`) reconciles each chat whose turn
was at work, and routing resumes that turn once, its follow-up led by "Vibe64:
Restarted at HH:MM UTC. This was stopped: …. Continue from your notes."
(`resumeNote`), with the helpers the turn had running named to resume by id
(`helpersRunningLine`, Direct chat's interruptions), its entry the planned "carried on" line; a plan whose final
check was running runs its whole check again. Nothing else starts: a told chat
whose turn ended before the restart was not stopped by it, and a chat the person
stopped stays stopped. `recovery_finished` names each skipped session and why.
`GET /api/studio/health/planned-restart` reports the restart for 30 minutes
(`restarted: { id, kind, restartedAt, backAt, reason, sessions, stopped }`, with `active`, which names its `kind`; a
stopped command is `{ label: "the command", command, sessionName }`). `sessions` counts the sessions whose AI this
editor did resume after the restart (`noteResumed`, from the Main chat's and the goal's resume), never the chats only
told: a turn read as a crash's, or one that could not be resumed, is told and not counted, so the green message never
says an AI picked up that did not.
Otherwise the restart did not happen (cancelled, or the notice ran out first):
every told chat hears "Vibe64: the planned restart didn't happen; carry on.", a
running turn through its steer and Main chat otherwise with its next message
(`not_happened_told` logs how many were told). Nothing was stopped, so nothing
carries on by itself.

The shell layout shows the amber banner (time, countdown, reason) while a
notice is in force. From the restart's time until the notice expires, the
page's same one-second clock turns it to "This workspace is restarting now",
that it will be back in a moment, and the paused controls to "Paused: this
workspace is restarting now", with no new read. Once afterwards it shows a
green "Restarted for an update at HH:MM. Nothing was lost." with what stopped,
each session named once with what stopped there, its commands counted and never
quoted ("Save and 2 commands in “Checkout form”"; the AI's resume note names
the commands), **Dismiss**, and, when JSKIT
realtime's served client build differs from the page's, "Reload to get the
latest version." with **Reload**. That offer is JSKIT's client update, which
`src/error.js` routes into this banner (`src/lib/vibe64ClientUpdateOffer.js`), so
an update is one notice; an update without a planned restart shows the offer's
own sentence in the same banner, blue. While the page says **Updating…** the
banner steps aside. Its buttons draw in the banner's on-colour (Reload filled,
Dismiss outlined), as the crash banner's do: the app's primary default sat faded
on its colour (28 Nov 2026).
