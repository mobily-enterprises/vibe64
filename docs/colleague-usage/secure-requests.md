# Secrets and confirmations an assistant asks you for

When Colleague, or another agent connected to Vibe64 (an MCP client such as
Claude Code), needs a secret value (an API key, a token or a password) or needs
you to approve Save of a session, it never asks in a chat. It makes a **secure
request**: you answer it in Vibe64 itself, the value goes straight to where it
is kept, and the assistant is told only the outcome. No AI model ever sees the
value, and nothing is saved until you confirm.

## Where you answer

- **Colleague's chat**: each request Colleague makes is a card above
  Colleague's message box, on desktop and mobile alike. It stays until you
  answer it or it expires.
- **The request's page**: an agent outside Vibe64 (see
  [Drive Vibe64 from another agent (MCP)](drive-vibe64-from-another-agent.md))
  shows you a link, such as
  `https://<your editor>/app/requests/<id>`. Open it, sign in as you do to the
  editor, and answer the card there. The page is yours alone: anyone else who
  opens it is refused.

Each card says who asks (**Colleague**, or the agent's own name), what it is
for and when it expires (15 minutes after it was asked, unless the asker chose
up to an hour).

## Give a secret

The card shows **<asker> asks for <NAME>**, what it is for, where the value goes
for which project, and a masked field.

1. Type or paste the value into the masked field.
2. Select **Set**, or press Enter in the field.

The value goes from the field to its place, and the field forgets it. The
asker is told only that it is set. Select **Decline** instead to refuse: the
asker is told you declined.

Where a value goes is the asker's choice, shown on the card:

- **Development Env**: the project's Development Env, as a secret value (masked
  on the Development Env page, as every secret is).
- **Staging Env**: the project's Staging Env, as a secret value. A host may let
  only its workspace owner change Staging Env.
- **Production secrets**: Production's secrets at the host's provider, the same
  place the Production Env form on the Production page keeps them. Only a person who
  may change Production can set one.
- **this session's AI (a private file)**: the session AI's private file, as a
  [private value a session asks for](secret-questions.md). That session's own
  card shows too; answering either one answers both.

A value holds up to 16 KiB. An empty value is refused: decline instead. If
setting fails (for example the store is busy), the card says why and keeps what
you typed, to try again. If the place refuses you (for example only the
workspace owner changes Staging Env), the request ends as refused and the asker
is told why; nothing is kept.

## Confirm a Save

The card shows **<asker> asks you to confirm Save**, why, and what Save will do:
which changes of which project go where (for example `2 changed files` to
`example/shop, branch main`).

- **Confirm**: Vibe64 runs the session's ordinary Save, as you, to that
  destination. The asker is told it saved, or why Save did not finish (for
  example the session is behind main and needs **Update this session**).
- **Decline**: nothing is saved.

A request that expires does nothing. Save still checks everything it always
does: if the destination changed since the card was shown, Save refuses.

## What the assistant sees

Only the request's outcome: set, declined, confirmed (with Save's result),
failed, refused or expired. Never the value. A request is answered once: a used
or expired one is refused, and the assistant asks again if it still needs it.

## A secret pasted into a chat

Never paste a secret into Colleague's chat; use the card. Colleague never asks
for a secret there and does not use one you paste: it asks for it on a card
instead. Colleague's chat removes some pasted secrets before Colleague or its
history sees them, the same ones Vibe64's logs remove: a value after a
secret-looking name (`STRIPE_SECRET_KEY=...`, `password: ...`), a `Bearer` or
`Basic` credential, and a password inside an address
(`https://user:password@...`). A bare value on its own, such as `sk_live_...`,
is not recognised and stays in the chat: if you pasted one, change it where it
was issued.

## What Colleague can do

Colleague asks for a secret with its secret card (naming the value, what it is
for and where it goes) and for a Save with its confirmation card, then hears the
outcome. It can explain a card and where its value goes. It never sees, gives or
declines a value, and never saves a session itself: you answer every card
yourself. An agent connected through MCP shows you the request's link and
likewise hears only the outcome.
