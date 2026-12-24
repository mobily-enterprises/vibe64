# Secure requests

An asker (Colleague, or an MCP client by its name) asks the signed-in person for
a secret value in Vibe64's own UI, so that no AI model ever sees the value. The
person answers on a card in Colleague's chat or on the request's one-time page;
the value goes straight to its destination's own store, and the asker is told
only the outcome. It generalizes the session's secret questions, which stay as
they are and are one of its destinations. Nothing else is asked this way: Save
is the person's own act (the owner, 22 Dec 2026), their typed yes to the
session's Save question or the Save button (`personActs.js`), and a request of
any other kind than `secret` is refused.

## Sources

- Main: `packages/vibe64-terminals/src/server/secureRequests/secureRequestsService.js`
- `packages/vibe64-terminals/src/shared/secureRequests.js`
- `packages/vibe64-terminals/src/server/secureRequests/secureRequestsActions.js`
- `packages/vibe64-terminals/src/server/secureRequests/secureRequestTools.js`
- `packages/vibe64-terminals/src/server/secureRequests/registerSecureRequestsRoutes.js`
- `packages/vibe64-terminals/src/server/secureRequests/SecureRequestsFeature.js`
- `packages/vibe64-terminals/src/server/envScopes.js`
- `packages/vibe64-colleague/src/server/secureRequestWatch.js`
- `packages/vibe64-colleague/src/server/colleagueTurns.js`
- `packages/vibe64-project/src/server/projectActions.js`
- `packages/vibe64-project/src/server/assistantEnvSecrets.js`
- `src/components/studio/Vibe64SecureRequestCard.vue`
- `src/components/studio/Vibe64SecureRequests.vue`
- `src/components/studio/Vibe64SecureRequestScreen.vue`
- `src/pages/app/requests/[id].vue`
- `tests/server/secureRequests.unit.test.js`
- `tests/client/secureRequests.vitest.js`
- `docs/colleague-usage/secure-requests.md`
- `docs/stages/secure-requests.md`

## Public contract

A request is a secret (a name, as Env names a value, and a destination:
`session`, the session AI's private file through secret questions, which shows
that session's own card too; `development`, Development Env; `staging`, Staging
Env; `production`, Production secrets at a host's provider). It names its
project, what it is for, its asker and an expiry (15 minutes by default, at
most 60), and is answered once,
only by the person it was made for (the asker's person: the key of the
signed-in person who answers must match). The service
(`createSecureRequestsService`, capability `vibe64.secure-requests`) keeps
requests in the editor's memory, at most 20 pending per person; an editor
restart ends each one, as expiry does. An ended request stays readable for an
hour, then is gone. No record, event, log line or answer ever holds a value.

A secret is written through `envScopes.js`, the same writes `vibe64-helper env
set` uses (Development Env through the project's save, Staging Env through the
host's provider, with the person as the actor), Production's secrets through the
host's Production provider's `savePersonSecret` (`{ actor, key, projectSlug,
value }`: the host's own Production card's write and permission, never a
session agent's), or through secret questions' `give`; a destination's refusal of the person (a
host's owner-only Env) ends the request as `refused`, any other failure leaves
it pending and tells the person. An answer being written holds its request's
expiry back; one that fails after the request's time ran out ends it `expired`
at once. A decline of a session's secret ends the request `declined` even when
that session no longer takes answers (closed, archived or gone), since a
decline writes nothing. States: `pending`, `set`, `declined`,
`refused`, `expired`; `outcome` is one line for the asker.

Colleague asks with `vibe64.secure-requests.secret.request`, reads one with
`vibe64.secure-requests.read`, and hears the outcome from the watch source
`secure-request` (condition `answered`). Save is no assistant tool
(`vibe64.sessions.work.save` is not a tool, and Colleague asks for no Save: its
protocol tells it to tell the person to answer the session's Save question in
its chat, or press Save), and Colleague's
`vibe64.project.env.user-values.save` refuses a secret value (marked secret, or
named like one and not marked `secret: false`), naming the secret request.
Colleague's protocol tells it never to ask for a secret in the chat nor use one
pasted there, and each message the person sends Colleague passes through the
logs' redaction (`sanitizeLogText`: `NAME=value` for secret-looking names,
bearer and basic credentials, passwords in URLs) before its model or its
history sees it; a bare pasted token matches none of these and is not redacted.

The person reads with `GET /api/vibe64/secure-requests` (their pending ones,
`?asker=colleague` for Colleague's cards) and `GET
/api/vibe64/secure-requests/:requestId`, and answers with `POST
/api/app/:slug/vibe64/secure-requests/:requestId/answer` (`{ decision: give,
value }` or `{ decision: decline }`, the value in the body only), inside the request's project so a host's project gate applies.
Neither is a tool. Each change publishes `vibe64.secure-request.changed`
(`{ actorId, requestId, projectSlug, state }`) to the person's own clients.
Colleague's chat shows its requests above the message box; `/app/requests/<id>`
is the page an outside asker links to.
