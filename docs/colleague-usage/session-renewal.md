# Renew a session

**Renew session** in the session header (or in **Session actions** when the
header is narrow) continues the work in a fresh conversation: review the
handover, confirm, and Vibe64 creates and briefs a fresh session before it
archives the old one. Renewal keeps the old session until the fresh one has
taken over.

## Zap context

The same dialog's first screen also offers **Zap context**, for when you only
want the AI to forget: the session, its source, chat, settings and attachments
stay as they are, and the AI's next message starts a brand-new conversation. It
sees only "Context was reset at <time>; the chat above is history you can't
see." and none of the earlier chat. There is no handover, no new session and no
AI call, so it takes seconds. It works the same with Claude, Codex and
OpenCode.

Zapping again before sending a message changes nothing and shows the same
confirmation. Zap waits until the session is idle: stop a running reply, close the native
terminal, finish a goal or temporary AI work first, or it says which. A goal that has
already ended, or that another goal replaced, never holds it up; if the goal
can't be read, it says why. It resets
the AI the session uses now; switching to an AI the session used before resumes
that AI's own earlier conversation. Typing `/new` or `/clear` in the native
terminal does not do this: the chat keeps resuming the conversation Vibe64
recorded. Colleague can explain zap but does not start it.

### When the AI conversation gets too large

A session's AI conversation (the AI tool's own history of it) has fixed size
limits, the same for everyone. Where the host measures it, the chat warns once
it passes 1 GB: "This session's AI conversation is <size>. At 2 GB you'll need
to press **Zap context** to go on. Zap context starts a fresh AI conversation
(your chat and files stay) and saves the old one, compressed, in Project files →
Project Backups for 14 days. Vibe64 renews a pass's conversation by itself
between its steps from 1.5 GB, before the 2 GB limit stops a turn." Resources
names the same size and limits beside a session's AI history past 1 GB.

At 2 GB your next message waits instead of reaching the AI. It stays in the chat
as sending, and the chat says: "This session's AI conversation has reached 2 GB,
so your message waits. Press **Zap context** to start a fresh AI conversation;
your message is sent right after. The old conversation is saved, compressed, in
Project files → Project Backups, where you can download it for 14 days." Open
**Renew session** in the session header (or **Session actions** when the header
is narrow) and choose **Zap context**: the waiting message is then sent, within
a few seconds, to the fresh conversation. **Prepare handover** also starts
fresh, in a new session: send your message again there. A message that waits when the editor
restarts is not sent; **Retry** sends it. Between messages the size is measured
every few minutes, so the warning or the wait can come one message after the
conversation passed the limit.

A turn that is still working is measured too: every minute, and whenever one of
its helper agents starts or ends. When its conversation reaches 2 GB, the turn
stops, with every helper agent and background command it runs, and any goal
pauses. The chat says: "Stopped by Vibe64: this AI conversation reached 2 GB.
Your files and chat are kept; press **Zap context** to continue in a fresh
conversation." Your next message then waits as above. The same works with
Claude, Codex and OpenCode. Colleague can explain
this but does not zap for you.

While a pass's run is open, Vibe64 zaps by itself instead, between turns from
1.5 GB (75% of the limit, so a long step still has room to end before
the 2 GB stop) and as a turn stopped at 2 GB ends, and carries
the pass on in the fresh conversation with one message: see
[Run a pass on your app](passes.md#when-the-ai-conversation-gets-too-large-during-a-pass).
You press **Zap context** only when that zap fails; the chat then says why.

Where the host saves it, the conversation Zap context or Renew left behind is
compressed into one file in **Dashboard → Project files → Project Backups**,
`ai-history-<session id>-<date>-<time>.tar.zst`, with its readable chat
(`.chat.jsonl`), the AI tool's complete export and its own files. It is saved
once the fresh conversation is ready, without waiting for your next message,
when no AI tool can still write to it, and only then is the original removed; the chat says "Saved the previous
AI conversation to Project files → Project Backups (`ai-history-…`). It's kept
14 days." Download it there before it expires.

When you confirm, a chat or AI task whose **Close** did not finish (it shows as
closing) finishes closing first, with its AI conversations, so none is left in
the old session's archive. If that still fails, confirmation stops with **A chat
in this session could not finish closing: <reason>. Resolve that, then try
again.**, the handover stays for review and the old session stays in use. Resolve
the reason, often an AI account to reconnect, then confirm again. **Retry** of a
failed renewal does the same.

A renewal that resumes after a restart, or that someone else retries, continues
as the person who confirmed it, and only while that person may still open the
project. On a host with team members, one who has left the workspace or lost
access to the project's repository is not taken as its actor: the renewal pauses
with "The Vibe64 user … is no longer available to continue this session renewal.
An authorized collaborator can retry it."

The fresh session starts with the handover only: the old session's temporary
chats and AI tasks stay in its archive with their saved history, and their AI
conversations are cleaned up with its main chat's, as for any archived session
([archived AI history](coding-agent-history.md#attachments-and-saved-history)).

## Keep the fresh session's link after renewal

When a completed renewal selects its confirmed fresh session, the address bar
follows that session, including when a background refresh selects it before the
renewal dialog opens it. Reloading or bookmarking the updated link opens the fresh
conversation, including after another renewal. Your chat and project-view choices
in the link stay unchanged. This works on desktop and mobile.

The renewal dialog offers the same main AI as **Start an AI session**: the
owner's Senior, or its recommendation when Senior has no saved choice. A Custom
chat's dialog offers that chat's own model instead. Like **Start an AI session**,
it shows a saved choice without waiting for each AI tool's model list, and
opening a session reads none either; only opening **Models** does. Keeping the
offered AI keeps the chat mode (a Custom chat stays Custom on its model);
picking a different model makes the fresh chat Custom. Either way the fresh
chat keeps the four [Chat settings](chat-settings.md) switches as they were.

If you choose another session or navigate away while the link is opening,
Vibe64 keeps your newer choice. Ordinary session-tab selection keeps its existing
behavior. Colleague can explain renewal and inspect the saved result; opening a
fresh session does not authorize further coding work.

## Cancel a failed renewal

When a renewal fails, the session header's renewal action reads **Renewal needs
attention** and the old session stays in use. Open it to read the error, then
choose one of two ways out:

- **Retry** continues the same saved renewal. Fix the reported condition first,
  for example save and update a [connected repository](connected-repositories.md#archive-and-renewal)
  copy that has unsaved work.
- **Cancel renewal** stops it. Vibe64 discards the fresh session that renewal
  created and keeps the old session, which you can go on using, renew again
  later or archive.

The button reads **Cancelling…** until Vibe64 confirms, and the dialog closes
when the renewal is cancelled. If discarding the fresh session cannot finish at
once, the dialog shows **Cancelling the renewal…** while Vibe64 retries on its
own; the cancellation is already accepted, and once it finishes the dialog
offers **Prepare handover** for a new renewal. A handover under review is cancelled
the same way. A renewal that is still running, or that has already opened its
fresh session, offers no Cancel renewal. If **Cancel renewal** is chosen while
a **Retry** from another tab, or from Colleague, is still starting, the
cancellation wins: the renewal ends cancelled and that Retry says the renewal
is no longer waiting to be retried. Colleague can explain both choices,
inspect the saved renewal and, when you ask, cancel a failed renewal through the
same action. These steps are the same on desktop and mobile.
