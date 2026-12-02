# Private values a session asks for

Sometimes a session's AI needs a private value for its own work: a password, a
token or a key, such as a test account's password or an API token for a tool it
runs. It never asks you to paste one into the chat. It asks on a card instead,
and what you give goes to a private file for that session's AI, never into the
chat, the session's history, its logs or Git.

## Where it shows

While the shown session waits for a value, its header shows a **Private value
asked** chip beside Save (**2 private values asked** for two, and so on), or
lists it in **Session actions** when the header is too narrow.
Select the chip to open **Private values asked**.

## Give or decline a value

**Private values asked** lists each value the AI asks for: its name (such as
`STRIPE_TEST_KEY`) and what it is and what the AI needs it for.

- **Give**: type or paste the value into its masked field and select **Give**,
  or press Enter in the field. The AI is told at once while it works, or with
  your next message otherwise. It is told the value's name and the file that
  holds it, never the value. The field forgets the value once it is given.
- **Decline**: the AI is told you declined, and carries on without it or tells
  you what it blocks.
- **Close**: leaves the values waiting; the chip stays.

A value holds up to 16 KiB, on one line. An empty value is refused: decline
instead. If a send fails, the field keeps what you typed, to try again.

**Never give a Production value here.** Production values go only into the
Production Env form on the Deploy page. A value the application itself reads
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

A given value stays in the session's own private file until the AI forgets it,
the session is archived (**Archive session** closes its tab) or renewed, or its
project is deleted: then the file goes with the session's temporary folder. A
renewed session asks again if it still needs one.

## What to know

- The file is the workspace's, like everything else of its sessions: on a
  hosted workspace every session runs as the workspace's own account, so the
  other sessions of the workspace, their Previews and their AI can read it too
  (see [What sessions see of each other](sessions.md#what-sessions-see-of-each-other)).
  A managed service, such as the project's database, sees none. The value stays
  out of the chat, history, logs and Git.
- If the AI ever prints the file, the value is in that AI's own transcript.
  Ask it not to, and change the value if it happened.

## What Colleague can do

Colleague can ask for a value on a session's card for that session's AI,
explain the card and point at the header's chip. It never sees a value, and
never gives or declines one: you do that yourself, on desktop and mobile alike.
