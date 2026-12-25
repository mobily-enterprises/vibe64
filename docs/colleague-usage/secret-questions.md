# Private values a session asks for

Sometimes a session's AI needs a private value for its own work: a password, a
token or a key, such as a test account's password or an API token for a tool it
runs. It never asks you to paste one as a message. It asks on a card in the
chat instead, and what you give goes to a private file of the workspace that
the session's AI reads, never into the chat, the session's history, its logs or
Git.

## Where it shows

While the shown session waits for a value, its chat shows a card for it above
the message box, one card for each value: **The AI asks for** and the value's
name. Nothing about it appears in the session's header.

## Give or decline a value

Each card shows the value's name (such as `STRIPE_TEST_KEY`), what it is and
what the AI needs it for, and a masked field to type it into.

- **Give**: type or paste the value into its masked field and select **Give**,
  or press Enter in the field. The AI is told at once while it works, or with
  your next message otherwise. It is told the value's name and the file that
  holds it, never the value. The field forgets the value once it is given.
- **Decline**: the AI is told you declined, and carries on without it or tells
  you what it blocks.

A card stays in the chat until you give or decline its value.

A value holds up to 16 KiB, on one line. An empty value is refused: decline
instead. If a send fails, the field keeps what you typed, to try again.

**Never give a Production value here.** Production values go only into the
Production Env form on the Production page. A value the application itself reads
(in development or Staging) belongs in its Env: see
[Development Env](development-env.md).

## What the AI does

The AI runs `vibe64-helper secret ask NAME --label "what it is for"`, and
keeps working on what it can. Once you give the value it uses it by path, for
example `$(cat <file>)` inside a command or a tool's file option, and never
prints, logs or commits it. It may ask again for a value you declined only if
you say so. `vibe64-helper secret list` shows the names it asked and whether
each was given or declined, never a value, and `vibe64-helper secret forget
NAME` deletes a value it no longer needs; it asks again for a new one.

## How long a value is kept

A given value stays in the session's file until the AI forgets it,
the session is archived (**Archive session** closes its tab) or renewed, or its
project is deleted: then the file goes with the session's temporary folder. A
renewed session asks again if it still needs one.

## What to know

- The file is private to you, not to this session: your own sessions are one
  another's, so the commands, Previews and agents of the other sessions you
  started in this workspace can read it too. Sessions other people started
  never see it, nor do the services a session runs (such as its database). The
  value stays out of the chat, history, logs and Git. Give a value here only if
  every session of yours may use it.
- If the AI ever prints the file, the value is in that AI's own transcript.
  Ask it not to, and change the value if it happened.

## What Colleague can do

Colleague can ask for a value on a session's card for that session's AI,
explain the card and point at it in the session's chat. When it asks with its
own secure card (destination: this session's AI), that card shows in
Colleague's chat as well, and answering either one answers both: see
[Secrets an assistant asks you for](secure-requests.md). It
never sees a value, and never gives or declines one: you do that yourself, on
desktop and mobile alike.
