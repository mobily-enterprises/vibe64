# Archive a session

This continues [Create and switch sessions](sessions.md).

Select the session, choose **Archive session**, and confirm **Archive session**
in the dialog. This stops its assistant and terminals, preserves the session and
removes its active workspace. Desktop and mobile use the same confirmation.
Archiving goes on in the background, for minutes in a large session; a dropped
connection never archives twice, and Vibe64 says once whether it worked.
Archiving does not Save, and it empties the session's
[temporary folder](sessions.md#the-sessions-temporary-folder). Work the project does not have yet, such as an added
starter, stays only in the session archive, and archived sessions cannot restore
source to the project. When the session has unsaved changes, the dialog says how
many (a pin Save would move in `vibe64.connections.lock.json` counts, and is
named) and its button reads **Archive without saving**; choose **Cancel**, then
**Save**, to keep them. When Vibe64 has not yet confirmed whether the work is
saved, the dialog says so. A new session starts from the project's saved source,
so it does not contain an archived session's unsaved work.
Archiving also backs up the session's turn checkpoints (the snapshot Vibe64
keeps after each AI turn) to **Project Backups** on the Dashboard's **Project
files** page, as one file named
`session-checkpoints-<session name>-<session id>.bundle` (a connected
repository's has its name at the end). It takes seconds whatever the project's
history, and Project Backups deletes it 2 weeks later like any backup. Download it
to keep it longer. If that backup cannot be made, the session is still archived:
the message reads **Vibe64 session archived without its turn checkpoints:** and
the reason, and nothing is left in Project Backups. An archived session never
comes back with its old turn checkpoints by itself; restoring them from the file
is a Git task for a coding agent: in a clone of the project, run
`git fetch <file> 'refs/vibe64/checkpoints/*:refs/vibe64/checkpoints/*'`.
Archiving does not wait for, or stop, a Save in another session; a **Save
work** card you see after confirming belongs to the session the page switched
to, not the one being archived.
An OpenCode session can be archived before its main chat has started; an idle
assistant with no native conversation does not need a main-turn Stop request.
Its helper conversations and terminals still go through normal cleanup.
Archiving also cancels pending Main, temporary-chat and AI task routing, waits for its
owned helpers to stop, then closes native work through the normal cleanup path.
You do not need to send the pending request or change AI accounts to close it.
If routing cleanup takes longer than 30 seconds, the session stays available
with a retryable cleanup error; choose **Retry archive**
([When archiving stops](#when-archiving-stops)). A new request
arriving during cancellation can also require another Close attempt. Pinning,
renewal and active workspace preparation still prevent archival. While a
renewal is unfinished, Archive says so and names both ways out: open the renewal
and choose **Retry** to finish it, or **Cancel renewal** to discard its fresh
session (see [Cancel a failed renewal](session-renewal.md#cancel-a-failed-renewal)). Once the
renewal is cancelled, **Archive session** works as usual.
Archiving uses the session's saved assistant even after a server restart; it
does not require connecting a different assistant just to stop that session.
If a local editor ends uncleanly (a crash, a closed terminal or a forced
shutdown) while Claude is working, its Claude process ends with it, and after
the restart that chat can be read, messaged, archived and removed as usual.
After a Vibe64 restart, a Codex or OpenCode turn it stopped ends without an
error and gets its recovery snapshot.
A session whose workspace could not be created never started its assistant, so
archiving it skips that assistant's cleanup; it also does not hold the project
open or make project Close fail.
A session whose workspace could not be created, or whose source an earlier
archive attempt already removed, can still be archived the same way.
When Vibe64 starts, it finishes archives a restart interrupted. A session it
cannot finish is named in the server log with the reason, and the other sessions
are still finished. If the server is too busy to open an archived session, for
example under memory pressure, the error says so and you can try again later;
the archive itself is not damaged.
If history preservation fails, the operation reports the error and keeps the
workspace for retry. Resolve the reported problem, then choose **Retry archive**.
When a helper such as a Database copilot, a source explanation or a naming helper
cannot be closed, archiving still stops every other part of the session first.
The error then names each part that could not stop, such as
`Database copilot: The database copilot helper could not be closed: <reason>.
Retry before asking again.`, and a source explanation or copilot that could not
close is kept so the retry closes it. Resolve the named reason, often an AI
account to reconnect, then retry **Archive session**. Archiving also closes the
session's open temporary chats in the browser; their saved history stays with
the archived session, as does that of its AI tasks. None of them continues
anywhere, so their AI conversations are cleaned up with the main chat's
([archived AI history](coding-agent-history.md#attachments-and-saved-history)).
A chat or AI task whose **Close** did not finish (it shows
as closing) finishes closing first, with its AI conversations. If that still
fails, archiving stops before anything else with **A chat in this session could
not finish closing: <reason>. Resolve that, then try again.** and the session
stays open; resolve the reason, often an AI account to reconnect, then retry
**Archive session**. If a [Fix it with AI task](ai-tasks.md) is running, the dialog
says **An AI task is still running. Archiving cancels it.** and archiving ends that
fix as **Not done**. If Vibe64 cannot check, the dialog says **Vibe64 couldn't
check for a running AI task. Archiving cancels any that is running.**
If the last open session cannot be archived, its chat is selected again so you
can inspect the failure and retry. If another session is already selected, that
selection stays in place and the failed session becomes available in its tab.
Colleague can explain these steps and the reported error. When you explicitly
ask it to archive a named session, it first checks that session's saved-work
status. If the session has unsaved changes, or their status is unconfirmed, it
tells you how many, offers **Save**, and archives only after you confirm
archiving without saving. It archives through the same action; the same pin,
renewal and preparation guards apply, and it reports a failed cleanup for retry.
Stopping an agent or ending Colleague is never an archive request.

## When archiving stops

Every archive that fails, and every archive Vibe64 refuses before it begins
(workspace preparation running, an unfinished renewal, a chat still closing,
chat routing that changed, a planned restart, a pin, the session's assistant
writing), is saved with the session until the next attempt. Its tab reads
**<name> · Archive stopped**, and the session shows **Archiving this session
stopped** above its chat, with the reason in plain words and three actions,
on desktop and mobile alike:

- **Retry archive** archives the session again at once, without the
  confirmation dialog.
- **Fix it with AI** opens an [AI task](ai-tasks.md) that is given the saved
  reason, the step the archive stopped at and the session's state: whether its
  files are there, its temporary folder, workspace preparation, an unfinished
  renewal and chats still closing. The AI resolves what it can without touching
  the session's work, such as a folder in the temporary folder that cannot be
  removed, and says exactly what is left to you, such as finishing or
  cancelling a renewal. Vibe64 then checks what would still refuse the archive,
  finishing a chat whose Close was interrupted, and ends with **Nothing stops
  the archive now. Choose Retry archive to finish it.** Choose **Retry
  archive**.
- **Report a problem** opens [Report a problem](report-a-problem.md) with
  **What went wrong** already holding the session, the saved reason, its code,
  the step and the throwaway files left, for a cause neither can reach.

Before it removes the session's files, the archive empties the session's
temporary folder. A folder a tool left read-only there (Go's module cache, a
test run's fixtures) gets its owner's write permission back first, as
`go clean -modcache` does, everywhere Vibe64 removes a folder of its own.
Throwaway files never stop an archive or a renewal: what Vibe64 cannot remove
there, such as a folder another account made, is left for the computer's
temporary-folder cleanup (on a hosted workspace, within seven days of its last
change), named in the server log and recorded with the session. Everything else
that can stop an archive, the connected copies included, runs while the
session's files are still there. Once an archive has saved the session's
recovery, a session whose archive stopped stays closed: Preview shows the same
notice in place of project setup, and **Retry archive** goes on from the saved
recovery, also when the archive had already removed the session's files (the
notice then says so). Only the archive's record-keeping is left then: writing
the session's record and moving its folder from active to archived. A closed
session has no AI of its own, so its **Fix it with AI** runs as an AI task of
another open session of the project, which Vibe64 selects with the task's window
open; with no other session open, it says to start one with **New session**
first. That AI is given the saved reason, code and step and the archive's state
on disk (what of the session is in active, closing and archived, its recovery
record, the throwaway files left and the free space). It may repair Vibe64's own
state for that session, such as permissions on its folders, a half-written
record, or space freed from Vibe64's own throwaway folders, and nothing else.
Vibe64 then checks that each folder the record-keeping writes in takes a file and
that the disk has room, and says **Nothing stops the archive now. Choose Retry
archive to finish it.** When the cause is out of the AI's reach, it ends **Not
done** saying exactly what it is; use **Report a problem** on the notice.

## Find an archived session

Open the project's **Session history** page. It lists archived chats with the
most recently archived first, thirty at a time. When there are more, the bottom
of the list shows **Showing N of M** and **Show more**; each **Show more** adds
the next thirty. **Refresh** reads the list again. Select **View** on a chat to
read its saved history; its **Session history** button opens the list again.
A chat that cannot be loaded says **Archived session unavailable** and offers
**Session history** and **Retry**. Desktop and mobile show the same list. Colleague can
list archived sessions for you, sixty at a time, newest archival first.

An archived session the page cannot open is not in the list: a **session needs
attention** notice above it names each one and why. Either its archive could not
be packed (its files are kept where they were, and History tries again shortly:
15 minutes after the failure, and sooner when Vibe64 starts or its maintenance
runs), or its History record cannot be read (its archive is kept unchanged).
Use **Check again** to read the list again; if the notice stays, use
**Copy recovery details** and give them to your administrator. Colleague can
explain the notice, but cannot repair the archive.
