# Secure requests: the API

A secure request asks the signed-in person, in Vibe64's own UI, for a secret
value, so that no AI model ever sees it. Colleague and the MCP server both use
it. The person answers on a card in Colleague's chat or on the one-time page
`/app/requests/<id>`; the asker is told only the outcome. A secret is the only
kind: Save is the person's own act (the owner, 22 Dec 2026), their typed yes to
the session's Save question in its chat or the Save button
(`packages/vibe64-terminals/src/server/personActs.js`), and no asker requests
it.

## The service

The feature `vibe64.secure-requests` (`packages/vibe64-terminals/src/server/secureRequests/`)
provides the capability `vibe64.secure-requests`. Its service:

```js
// Ask. `actor` is the person the asker acts for (the action context's vibe64User).
const { request, path } = await secureRequests.create({
  kind: "secret",                       // the only kind: any other is refused
  projectSlug: "shop",
  purpose: "Stripe test key for checkout", // shown to the person, at most 200 characters
  asker: { kind: "mcp", name: "Claude Code" }, // kind "colleague" | "mcp"; name at most 80 characters
  secret: { name: "STRIPE_SECRET_KEY", destination: "staging", sessionId: "" },
  ttlMs: 15 * 60 * 1000                 // optional: default 15 minutes, at most 60
}, { actor });
// path: "/app/requests/<id>", the page the person opens (prefix the editor's own origin).

await secureRequests.read(id, { actor });          // { ok, request } for that person only
await secureRequests.waitForOutcome(id, { actor, signal }); // resolves once it is no longer pending (no polling)
```

`secret.destination` is one of:

- `session`: the session AI's private file, as `vibe64-helper secret ask` does
  (needs `sessionId`; the session's own card shows too);
- `development`: the project's Development Env, as a secret value;
- `staging`: the project's Staging Env, as a secret value, through the host's
  Staging Env write (and its permission);
- `production`: Production secrets at the host's provider, through the host's
  own Production card's write (the Production provider's `savePersonSecret`)
  and its permission.

## What the asker reads

`request` never holds a value:

```js
{
  id, kind, projectSlug, purpose, asker: { kind, name }, createdAt, expiresAt,
  secret: { name, destination, sessionId },
  state: "pending" | "set" | "declined" | "refused" | "expired",
  outcome: "STRIPE_SECRET_KEY is set in Staging Env.", // one line, never a value
  answeredAt
}
```

- `set` (secret given and written), `declined`, `expired` (nobody answered in
  time; nothing happened), `refused` (the destination refused the person, for
  example only the workspace owner changes Staging Env).
- Each request is answered once. Another person, a used request and an expired
  one are refused.

## Watch and realtime

- Colleague's watch source `secure-request` (input `projectSlug`, `requestId`;
  condition `answered`) reports the outcome, as any Colleague watch does.
- Every change publishes `vibe64.secure-request.changed` with
  `{ actorId, requestId, projectSlug, state }` to the person's own clients.

## HTTP (the person's, never a tool)

- `GET /api/vibe64/secure-requests/:id`: the request, for its person.
- `GET /api/vibe64/secure-requests?asker=colleague`: the person's pending
  requests from Colleague (its chat's cards).
- `POST /api/app/:slug/vibe64/secure-requests/:id/answer` with
  `{ decision: "give", value }` or `{ decision: "decline" }`. The value travels
  in the body only.

## Refusing a secret as a tool argument

`secretArgumentRefusal(names)` (`@local/vibe64-terminals/shared/secureRequests`)
is the refusal an MCP tool gives when a secret value arrives as an argument:
`{ ok: false, code: "vibe64_secret_argument_refused", error }`, naming the
value's name, never the value, and the request flow. Colleague's Env tool
(`vibe64.project.env.user-values.save`) refuses a secret value the same way
(`vibe64_env_secret_by_request`), and Save is no assistant tool: an assistant
tells the person to answer the session's Save question in its chat, or press
Save, and the MCP server's `save_session` name answers so.

## For the MCP server

- Depend on the capability `vibe64.secure-requests`; call `create` with
  `asker: { kind: "mcp", name: <the client's name> }` and the person the call
  acts for as `actor`.
- Answer the tool call with a URL elicitation carrying the editor's origin plus
  `path`; then `waitForOutcome(id, { actor, signal })` (no polling) and give the
  client only `request.state` and `request.outcome`.
- Expiry is the request's own (`expiresAt`); an aborted `signal` returns the
  request as it is.
