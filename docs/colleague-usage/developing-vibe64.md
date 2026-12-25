# Develop Vibe64 with library source

This is a coding-agent and developer workflow for working on Vibe64 itself.
Colleague can explain it; it cannot edit source or run shell commands.

## Prepare the connected checkouts

The Vibe64 repository declares its libraries in `vibe64.connections.json`.
**Prepare workspace** makes this session's own copies of them, beside its source
in `connected/`, and writes its ignored `.development/connected.json` map. The
checked-in Preview command supplies that map to `dev:example`. It consumes the
selected npm sources without modifying release manifests or installing over the
editable checkouts. Vibe64's own composition treats only npm dependencies and
custom connections; a connection with another package type, such as pip, stops
Preview with "has no treatment for pip connections". Choose npm or custom for
Vibe64's connections. See [Connected repositories](connected-projects.md) for Settings and
preparation, and [Work in connected repositories](connected-repositories.md) for
Update and Save.

For a local prepared map, run
`npm run dev:example -- --connected-sources .development/connected.json`.
An explicitly supplied missing or invalid map fails; it never falls back to
another checkout. The map takes precedence over manual source variables below.

## Select checkouts manually

In the Vibe64 project's **Env → Development**, set either or both entries:

| Entry | Value |
| --- | --- |
| `VIBE64_JSKIT_SOURCE_ROOT` | Absolute path to the JSKIT checkout |
| `VIBE64_GENESIS_SOURCE_ROOT` | Absolute path to the Genesis checkout |

A session with connected copies (above) uses them instead of these entries;
remove any old `sessions/pinned/source` values from **Env → Development**.
A copy's own tests and setup run with that repository's own commands.
For laptop development, export these variables with ordinary local checkout
paths before running the development command. Do not set them in Staging Env.
Keep each selected checkout prepared with its own normal dependency setup.
Public's **Workspace setup** installs dependencies and rebuilds its native terminal
dependency with the declared Node, C++ and Python runtimes (node-gyp runs Python
to configure that build). If Preview reports a missing
`node-pty` binary, let the assistant finish and use **Prepare workspace** or
**Retry** to run that setup. An ordinary managed command may lack the C++ and
Python tools that the setup operation declares.

Vibe64 owns its own source, so it does not need `VIBE64_PUBLIC_SOURCE_ROOT`.
The selected Genesis repository supplies both compiler and Stack packages.
An unset entry uses the normal installed packages. A configured missing source,
missing required package, invalid export or incompatible external dependency is
an error; Vibe64 does not silently substitute a published package.

## Start or check development

Use **Start preview**, or run `npm run dev:example` locally. The launch resolves
the prepared map or explicitly selected manual sources and composes a disposable application under
`.vibe64-local/source-development`. The normal `node_modules`, package manifest
and release lockfile remain unchanged. The example project's source and state
remain in the original development location, outside that disposable app.

`npm run dev` serves the editor from Vite and sends its API to a server started
on port 3000 (`APP_ENV=development PORT=3000 npm start`). `npm start`, like
`npx vibe64`, runs Vibe64 as production (`APP_ENV=production` and
`NODE_ENV=production`) unless `APP_ENV` is already set, and production sends
Vibe64's own email for real; a Vibe64 session already gives its commands
`APP_ENV=development`. Vibe64 tells its own features that it runs as one server
(`JSKIT_ASSISTANT_CONVERSATIONS_STAGING_OR_PRODUCTION_ACK=true`), so neither
you nor a host sets that for it. `npm run dev` and `npm run dev:example` run as
development unless `APP_ENV` is already set. That server lets in only requests
that
carry the access key it prints after **Vibe64 is running at** (see
[Running Vibe64 on your computer](running-vibe64-on-your-computer.md)). Either
open the Vite address once with that `?vibe64-access=…` added, for example
`http://localhost:5173/app?vibe64-access=…`, or start both with the same
`VIBE64_LOCAL_ACCESS_TOKEN` (at least 32 letters, digits, `-` or `_`), which
Vite's proxy then sends for you. Without either, the page shows **Open Vibe64
from the address it printed when it started.** `npm run dev:example` starts its
own server and needs neither: that server, on the port printed after **Vibe64
development backend**, takes only requests carrying its own access key, which
only the example's Vite proxy sends. The proxy passes on the browser's own Host
and Origin, so a page on another site is refused (403), and Vite answers only
`localhost`, IP addresses and the workspace's own Studio host, so a name pointed
at your computer is refused too. Open the example at the Vite address it prints,
or through **Start preview**.

`npm run dev` with `--bypass-localhost-check` (or
`VIBE64_BYPASS_LOCALHOST_CHECK=1`) lets this computer's own browser reach the
editor however the request is addressed. It stops at start with "The localhost
check bypass is only for local development on this computer" when Vite or the
server would listen beyond loopback (for example `--host 0.0.0.0`), when the
server is not a local editor, on a host that shares or provisions its
machine, or when `APP_ENV` is `staging` or `production`, since the bypass is
for development only. Remove the flag and variable, or listen on `127.0.0.1`,
to start.

To run two local examples at once, give each a different `--state-dir` and
`--port`. Each state directory supplies its own runtime namespace, so starting
Codex in one example does not replace the other's shared Codex server.
Conversations within the same example continue sharing their account's server.

Source changes restart the composed development app after its previous process
exits. The initial scan, including existing skill symlinks, does not restart it.
Each restart logs its triggering path. Dependency directories and generated state
are excluded from watching.
After changing a project's pin, use **Restart preview** so the next launch
resolves the new selection. The log reports the resolved source roots and selected
local packages. No npm publication is needed for these edits.

For a personally installed Claude CLI, sign in using `claude auth login`, then
launch the example with `VIBE64_CLAUDE_COMMAND=/absolute/path/to/claude` set in
your shell. The launcher preserves this explicit tool selection for account
discovery and chat. Open **AI Accounts** and use **Refresh** to confirm the
connection. A Claude website login alone does not sign in the CLI. Without an
explicit command, the installed managed-runtime command remains the default.

To hear read-aloud and use **Talk** in a local example, run a speech service (for
example `jskit-assistant-voice serve`, which listens on `127.0.0.1:3092`) and
launch with `VIBE64_VOICE_ENDPOINT=ws://127.0.0.1:3092/v1/voice` and
`VIBE64_VOICE_ACCESS_TOKEN_FILE=/absolute/path/to/token` set in your shell. The
launcher preserves these two settings like the Claude command; set both or
neither. Without them, voice controls report that speaking voices could not load
and text chat keeps working.

Each example keeps its frontend dependency cache under its own state directory.
Keep that directory between runs so normal restarts can reuse the prepared cache.
When a host supplies Preview routing, the example uses the host’s Preview socket
directory, including its default when no explicit directory is configured, so its
own project outputs remain reachable through that host. Same-user child processes
retain the host runtime directory through the execution gateway; you do not need
to create socket directories or change permissions manually.
Each example has a distinct Preview namespace while keeping its session data
isolated. Standalone runs keep sockets under their writable state directory.
Its API and conversation connection use a consistent origin through the internal
proxy, including when opened through HTTPS Preview. If an already-running example predates a launcher fix, use
**Restart preview** to apply it while retaining its example project and sessions.

For a slow agent startup, a developer can launch with `LOG_LEVEL=debug npm run
dev:example` and retain the server log. Claude startup records identify temporary
`catalogue` and `usage` queries. Managed Git records include `phaseElapsedMs`:
cumulative milliseconds through session lookup, authorization, account and
credential lookup, then command start and finish. Subtract command start from
finish to measure execution separately from admission. These extra diagnostic
fields are absent at the normal log level; they do not change execution or
automatically retry a command.

Focused checks also use the selected sources:

- Server: `npm test -- tests/server/<name>.test.js`.
- Client: `npm run test:client:file -- tests/client/<name>.vitest.js`.

Run tests in the project that owns them. For a JSKIT test, the editing agent sends
JSKIT's agent the changed files, exact focused command and selected checkout. Its
owner checks for another active test, runs or queues the check, and returns the
result and log location. Relevant checks are already covered by the standing
development permission; do not create another human-approval exchange.

## One server per state folder

Vibe64 runs as one server per state folder (`--state-dir`): its AI engines,
terminals and Preview commands are that server's processes on its machine.
JSKIT's lint rule `jskit/no-process-state` makes every collection the server
keeps in module memory say why. What is the server's own (its processes,
timers and watchers, what it reads again from disk, reads in flight) says
`per-process:`. What a later request must find, and finds only because one
server serves the folder, says `multi-instance gap:` and is listed here, with
what a second server on the same state folder would break:

- **Preview state** (`sessionUiSyncState.js`): the Preview page and title the
  session's editors last reported. The AI's Preview command on the other server
  reads none.
- **Open in Preview** (`sessionUiSyncState.js`): a request for the editors to
  open a page waits in memory for their answers. An answer that reaches the
  other server is ignored, and the request reports that no Preview moved.
- **Renewal's terminal freeze** (`terminalNamespaceAdmission.js`): **Renew
  session** freezes new terminal work in the session and waits for what is
  running. The other server would start a Codex conversation or the Preview's
  Run command in the session while it is renewed.
- **Used Preview identity grants** (`launchPreviewIdentity.js`): a grant is
  remembered as used until it expires. The other server would accept it again.
- **Reconnects in the session timeline** (`sessionConnectionTimeline.js`): a
  tab's lost connection is remembered for a day. A reconnect through the other
  server is recorded as a new connection, without the time away.

The server also orders its own writes in memory, marked `per-process:`.
Session record writes also take the session's lock on disk; project archive and
removal, plan item checks, the source explanation cleanup ledger and turn
checkpoints take none, so a second server would interleave those.

## Recover and release

New Hello Node examples include Node's default connected package type, `npm`.
An existing example is preserved on restart. If current Genesis reports
`STACK_PROJECT_CONTRACTS_INCOMPLETE` or `STACK_SECTION_AMBIGUOUS`, explicitly
reconcile or decide that example's Stack section before retrying; restarting does not rewrite its
source or discard its state.

If a source is unavailable, correct its path or pin and restart Preview. If a
package reports missing dependencies or outputs, have its owner prepare and check
that checkout. If the previous development app has not stopped, use **Stop
preview** and inspect the cleanup log before retrying; a second app must not be
started over it.

Use the normal publication process when releasing library changes, then update
Vibe64's published dependency versions and lockfile. Production builds use the
normal installation, not the disposable development composition. Development
permission does not itself authorize publication or deployment.
