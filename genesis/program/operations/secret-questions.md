# Secret questions

When a session's AI needs a private value for its own work (a password, a token
or a key), it asks the person for it by name on the session's card instead of
in the chat, because a value pasted into a chat stays in its history, its logs
and the AI's transcript. The person gives it in a masked field, or declines;
the value goes to a private file, and the AI is told only the file's path. It
rebuilds the private workflow input the editor once had, for every AI engine.

## Sources

- Main: `packages/vibe64-terminals/src/server/secretQuestions/secretQuestionsService.js`
- `packages/vibe64-terminals/src/shared/secretQuestions.js`
- `packages/vibe64-terminals/src/shared/metadataValues.js`
- `packages/vibe64-terminals/src/server/secretQuestions/secretFiles.js`
- `packages/vibe64-terminals/src/server/secretQuestions/secretQuestionsActions.js`
- `packages/vibe64-terminals/src/server/secretQuestions/registerSecretQuestionsRoutes.js`
- `packages/vibe64-terminals/src/server/secretQuestions/SecretQuestionsFeature.js`
- `packages/vibe64-terminals/src/server/secretQuestions/agentSecretCommand.js`
- `packages/vibe64-terminals/src/server/agentSessionCommand.js`
- `packages/vibe64-project/src/server/projectArchive.js`
- `src/lib/vibe64SecretQuestions.js`
- `src/components/studio/vibe64-session/Vibe64SecretQuestions.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotChat.vue`
- `tests/server/secretQuestions.unit.test.js`
- `tests/client/secretQuestions.vitest.js`
- `docs/colleague-usage/secret-questions.md`

## Public contract

A session's questions are its metadata `secret_questions`, one JSON document
`vibe64.secret-questions.v1` of names, labels and states, never a value:
`{ name, label, state: asked | given | declined, askedAt, askedBy: agent |
colleague, answeredAt, answeredBy }`, oldest first, at most 20. A name follows
Env's name rule (letters, digits and `_`, not starting with a digit, at most
128 characters) and never starts with `VIBE64_`; a label is at most 200
characters. Every change is written one per session at a time, published as
`secret-questions-changed` with a list refresh, and recorded in the session's
timeline (`conversation` events `secret-asked`, `secret-given`,
`secret-declined` and `secret-forgotten`, with the name and the person). A new
key, written in its current format, needs no state upgrade.

The session's AI runs `vibe64-helper secret ask <NAME> --label "<text>"`,
`forget <NAME>` and `list [--json]` over the session control socket
(`/agent-session-command/secret`, `{ args, stdin }`, where `stdin` says only
whether anything came on stdin). Each operation refuses an option, an argument
past its own and anything on stdin, and a missing argument, naming what it
takes (an option without what follows its `=`, an extra argument by its
count), and `ask production <NAME>` names the Production Env form instead.
Asking again for a name still waiting changes its label; a declined name may be
asked again; a given one is forgotten first. An ask acts for the person whose
request the AI works on. Colleague asks through the action
`vibe64.sessions.secret.ask` (`{ sessionId, name, label }`), or through a secure
request with the destination `session` ([Secure requests](secure-requests.md)),
whose answer gives or declines the same question.

The person's card uses `POST /api/app/:slug/vibe64/sessions/:sessionId/secrets/:name
{ value }` and `POST …/secrets/:name/decline`, neither an assistant tool, as
the signed-in person, refused for a session that isn't open and for a name it
isn't waiting for. A value is a string that is not blank, at most 16 KiB in
UTF-8, sent only in the body and never repeated by a refusal. A given value is
written atomically, as 0600, to `v64-session-secrets/<the session's temporary
folder's name>/<NAME>` beside the sessions' temporary folders, in the editor's
own temporary folder (`sessionSecretsPath`; Execution's `sessionSecrets.js`),
each folder 0700, exactly, so a setgid temporary folder's bit and its default
ACL's group reach nothing; a link or anything but a file in its place, or a
folder of values that is a link, another account's or one others may enter, is
refused and never followed. The main chat's AI is then told only the name and
the file, with "use it by path (for example `$(cat <file>)` inside a command,
or a tool's file option); never print, echo, log or commit it" (`noteMainChat`,
steering a running turn, else leading the next message); a decline tells it
that. The answer's `text` says the AI is told only when the note steered its
turn or waits for its next message; a note that failed, or a steer that may not
have arrived, makes it say to tell the AI in its chat. The value reaches no metadata, chat, timeline, log, problem report, HTTP
answer or Git.

The files go with the session's temporary folder: `forget`, archive (**Archive
session**, which closes it), renewal and project deletion, which removes each
active session's temporary folder, and its folder of values with it, before its
namespace. On a managed host every session of a workspace runs as one account,
and one person's sessions are one another's (the owner's principle, 1 Dec 2026,
kept for the same person on 24 Dec 2026), so the values are kept from other
people's sessions, not from the same person's: a session's executions (its
commands, Preview and agents) see the folders of values of the sessions the
same person started, their own included, and never another person's (the
sessions' secrets folder an empty, read-only folder with those bound back), and
the session's own commands read its values by the path the AI is told. A
managed service, which needs none, sees the sessions' secrets folder as an
empty, read-only folder (`sessionSecretsLines`;
[Workflow accounting](../execution/workflow-accounting.md)). The same folder
shows a unit of a session the workspace owner started the owner's credentials
(`owner-credentials`, kept in the editor's private state, `ownerCredentialLines`),
which no other unit sees.
An AI that prints the file puts the value in its own transcript.

Each value waiting is a card in the session's chat above the message box, beside
a host's questions: its name and label, a masked field
(`autocomplete="new-password"`), **Decline** and **Give**, and the line that
Production values go only into the Production Env form. The card stays until the
value is given or declined; the session header shows nothing of it.
