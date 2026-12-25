# Colleague's MCP server

An outside agent (an orchestrator such as Claude Code, or another application's agent) drives this workspace's
coding sessions for one person through an MCP server at the editor's `/mcp`: a second door onto Colleague's own
mechanisms, never a second implementation of them.

## Sources

- Main: `packages/vibe64-colleague/src/server/mcp/Vibe64ColleagueMcpFeature.js`
- `packages/vibe64-colleague/src/server/mcp/colleagueMcp.js`
- `packages/vibe64-colleague/src/server/mcp/mcpTools.js`
- `packages/vibe64-colleague/src/server/mcp/mcpWatches.js`
- `packages/vibe64-colleague/src/server/mcp/mcpOAuth.js`
- `packages/vibe64-colleague/src/server/mcp/mcpAccessStore.js`
- `packages/vibe64-colleague/src/server/mcp/mcpAccessActions.js`
- `packages/vibe64-colleague/src/server/mcp/connectedAgents.js`
- `packages/vibe64-colleague/src/server/mcp/mcpHost.js`
- `packages/vibe64-runtime/src/shared/sessionTitle.js`
- `packages/vibe64-colleague/src/server/watchReading.js`
- `packages/vibe64-colleague/src/server/sessionSaveWatch.js`
- `packages/vibe64-colleague/src/shared/connectedAgents.js`
- `src/pages/app/connected-agents.vue`
- `src/components/studio/Vibe64ConnectedAgents.vue`
- `src/composables/useVibe64ConnectedAgents.js`

## Public contract

### Tools are the application's actions

The official MCP SDK serves Streamable HTTP with its SSE stream; each connection (MCP session) is bound to the grant
or personal access token that opened it. Every tool runs the same application actions Colleague's tools and the
editor's pages run: projects (the host's list, the standalone editor's own in its selected project), sessions,
inspection, work inspection, the conversation log, the Main chat send and the turn interrupt. Each call first checks
that its grant or token still exists, then takes the person's action context from the assistant host
(`terminals.personActionContext`: the host resolves the person now, refusing one who lost workspace access, and its
context resolves them again on every action), so each action checks exactly the person's current project access.

A session's state is the one Colleague's watches read (`chatState`), in one precedence: archived, then `working` (an AI
turn runs), then `background` (no AI turn, but the session's plan is Checking: its full test suite runs, read from the
inspection's `planChecking`), then the chat's own (`waiting-for-person`: a question, or a plan waiting for the person,
with `waitsFor` its line, "Waiting for you: <why>" or "Waiting for: <what>"; failed; `paused`, a plan the person paused,
which only their Resume turns back on; finished; idle). Only the person's own message carries a waiting plan on, never a
Colleague send, and Colleague neither pauses nor resumes a plan: it has no plan tool. `list_sessions`
gives each session its `name`, the title the editor shows for it (`sessionTitle.js`'s `vibe64SessionDisplayTitle`, which
the editor's session view model re-exports: its `sessionName`, else "Session" and its short id), that `state`, with `needsUser: true` when a question or a waiting plan waits on the person whatever
the state, `paused: true` for a paused plan, its first 30 sessions with `moreSessions` naming how many it left out, and
`read_chat` adds `background` beside `working`; the tools' descriptions say `background` means waiting on background
commands, such as the plan's full test suite.

A send carries `orchestrator` in its context, which only server code can set; the Main chat send stores it as the turn's
`source: "orchestrator"` metadata (kept through routing admission), and the chat shows **Orchestrator, for <person>**.
A send names no submission kind, so routing admission starts a turn with it while the chat is idle and joins it to the
running turn while the AI works, as Steer does, never refusing it as a new turn. The send's own steps act through the
context it carries (`mainConversationRequestContext`), which keeps the host's resolver for a send without a request of
the person's, so each step resolves the MCP person afresh.
An answer is built exactly as the question panel builds it (assistant-core's numbered question parser and submission
text). Every send, answer and stop is logged as done via MCP by the person.

Saving a session, granting access, secrets and Env values, publishing, Staging and Production, releases, account,
billing and permissions have no tool; their names answer that they stay in the editor. Save is the person's own act
(the owner, 22 Dec 2026: their typed yes to the session's Save question, `personActs.js`, or the Save button): the
name `save_session` answers that the agent tells the person to answer that question in the session's chat, or press
Save, and an MCP send or answer never does it (`personTyped` refuses the `orchestrator` context). A tool argument named
like a secret is refused with the secure requests' own `secretArgumentRefusal`, and opens no request. `request_secret`
asks through the `vibe64.secure-requests` capability: `create` as the person (the assistant host's
`resolvePerson`), then MCP's URL elicitation of the request's page (`elicitation/create` with
`mode: "url"`, or the URL elicitation required error for a client without it), then `waitForOutcome`, which resolves
when the request ends, and only its state and one-line outcome are returned. A client with URL elicitation is sent
MCP's `notifications/elicitation/complete` (protocol 2025-11-25, `{ elicitationId }` the request's id) once the request
ends, set, refused, declined or expired, whether the tool call still waits or has answered: a client that shows the
link until the page is done then stops waiting by itself (6 Dec 2026: completion went only after the client's accept,
and a client waiting for completion waited until the person skipped it). A client that declares URL elicitation
but doesn't answer it within `elicitTimeoutMs` (the SDK's own 60 s) is answered `pending` with the request's `url`, which
the agent gives the person: the request waits on its page as any other (6 Dec 2026, an orchestrator's client timed out,
`request_secret` failed, and the owner's later answer reached no agent). The `secure-request` watch source, which reads
through the request's own read operation as the watching person, gives the outcome to a client that got the error or the
link, and `read_request` reads a request's state and outcome by its id, for its own person alone. A tool that fails otherwise
answers "Vibe64 could not complete this: <the error's one-line reason>", so the failure says why.

### Watches are Colleague's watches

Colleague's watch reading (`watchReading.js`: reading a watch, deciding whether a reading is news, checking a watch
request, and which change events concern which watch) is one owner that Colleague's worker and the MCP door both
use. A chat's conditions map onto Colleague's (reply, finished, attention); `question` and `failure` filter a reading,
and `save` is the built-in `session-save` state source, which Colleague can watch too. The application's change
events (a session's, a source's entity's) schedule a debounced reading under the person's access; a state source with
no entity publishes none, so its watch reads again every `pollMs` (30 s, Colleague's own `watchPollMs`). Every reading,
the first included, runs after the one before it on the watch's own chain, so readings never overlap. A studio
source's watch names no project and its input is the source's own; every other watch names its project. A
reading that is news becomes `notifications/message` (logger `vibe64.watch`) on the connection's stream and joins
the connection's queue for `wait_for_events`. A refused reading ends the watch with its reason.

### Sign-in is the editor's

The editor is the OAuth 2.1 authorization server for its own MCP endpoint: protected resource metadata, server
metadata, dynamic registration of public clients (https or loopback redirects), the authorization code grant with PKCE
S256 only, refresh tokens that work once, and revocation. The authorize endpoint keeps the request in memory and sends
the browser to `/app/connected-agents`, where the person, signed in as the editor signs them in (a host's own sign-in,
or the standalone editor's loopback browser), approves or declines through browser-only actions that no tool and no
Colleague turn can run. Codes live a minute, access tokens an hour, refresh tokens thirty days. Clients, grants and
personal access tokens are kept in `editor-private/connected-agents/access.json` (0600 in a 0700 folder), every token
only as its SHA-256; each person lists and revokes only their own, and a revocation closes the grant's connections
at once. A personal access token expires once it goes 90 days unused (`TOKEN_IDLE_MS`): each use moves its end in
memory at once and is written at most once a day per grant or token, and one made before the rule counts from when the
rule first ran on this editor, a time written once beside the store (`connected-agents/token-expiry-started.json`,
`@local/vibe64-core/server/ruleStart`, created only when absent so two first runs agree), so no stored token is
rewritten and none expires on the day the rule ships; one created with `neverExpires` never expires. An
expired token is refused like a revoked one and stays listed (`expired`, `expiresAt`) until revoked. A host with
members gives `watchPeopleRemoved` on `vibe64.colleague.mcp.host` (`mcpHost.js`): for each person no longer a member,
at start and as the membership changes, `forgetPerson` drops their grants and tokens and closes their connections, so
adding the same login again restores none. A refresh token presented again after it was spent ends its grant (each grant keeps its last eight spent
refresh hashes, `spentRefreshHashes`): the answer is `invalid_grant`, the grant's newest tokens stop too, and its
connections close, so neither a thief nor the client keeps access. The unauthenticated paths count each client
address (Fastify's `request.ip`, behind the host's trusted proxies) apart: 20 registrations and 60 authorizations in
ten minutes, 60 token and 60 revoke requests a minute (`OAUTH_RATE_LIMITS` in `mcpOAuth.js`), then 429 with
`Retry-After` (a plain-text line on authorize, `too_many_requests` JSON elsewhere). Nothing a flood sends pushes out a
person's sign-in: a full client table (200) drops only a client nobody approved, no request waits for and older than
ten minutes, and otherwise refuses the registration (`invalid_client_metadata`); one client keeps at most five waiting
requests, its own oldest going first, and a full request table (200) sends the new authorization back with
`temporarily_unavailable` instead of ending another. Each change is written as it is made; a use is written at once, or within the minute for later uses, and the
editor's stop writes the file only when such a use still waits (`close` in `mcpAccessStore.js`), never rewriting it
unchanged inside the stop's deadline. A host lets `MCP_PUBLIC_PATHS` through its sign-in gate: those paths carry their own authority.
The standalone editor's local access gate (`server/lib/localAccess.js`) lets the same paths through without its
start's key, compared exactly as sent, and its development server (`vite.config.mjs`) sends them to the editor, so
an agent on this computer reaches `/mcp` at either address; the Connected agents page still needs the key.
Without a valid token the endpoint answers 401 with `WWW-Authenticate` naming the protected resource metadata, and a
JSON error; a browser's visit (a GET accepting `text/html`, with no token) gets the same 401 and header with a short
page instead, saying the address is for AI agents, giving the `claude mcp add` command for this address and linking
public's MCP guide (`agentAddressPage` in `colleagueMcp.js`).
