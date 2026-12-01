# OpenCode's first turn after a start

`run.mjs` measures how long a host's first OpenCode turn waits after each start of
the shared OpenCode server. It starts the server through the editor's own path
for it (`createOpenCodeHostPreparation`'s `prepareSharedProcess`, then the
prepared `create`, as the shared runtime does), with a saved connection to a
model server of the owner's own: a local server, inside the script, that speaks
OpenAI's Chat Completions and answers every call with one line of text. No real
provider or credential is used.

For each start it asks two session sources for a turn, as a session does: it
prepares the folder (`prepareDirectory`, with the editor's 30 s limit, which a
turn that passes it fails), creates the conversation, sends a prompt and waits
for the model call. One source is a Git repository without OpenCode settings of
its own; the other has a `.opencode` folder with a plugin file, as every Genesis
project has. Then it stops the server and starts it again on the same host
folders (the shared npm cache among them), with a new private folder, as a
restart does.

It needs the tree's dependencies (`npm ci`), the OpenCode CLI (1.18.31, the
version JSKIT's OpenCode bridge expects) and the npm registry:

```sh
npm install --global --prefix /tmp/opencode-cli --no-audit --no-fund opencode-ai@1.18.31
node tooling/proof/opencode-first-turn/run.mjs /tmp/opencode-cli/bin/opencode
```

`PROOF_ROUNDS` sets the number of starts (2) and `PROOF_TURN_LIMIT_MS` how long
one turn may wait (420000). For each turn it prints when the folder was ready,
how often the editor's 30 s preparation failed before that, and when the first
model call came; for each start, when OpenCode's package installs finished and
what its configuration folders hold. It exits 0 only when every turn's folder
was ready within the editor's 30 s and its model call came.

## What it showed

OpenCode 1.18.31 installs its plugin package (`@opencode-ai/plugin`) from npm
into every configuration folder it can write: the server's own
(`$XDG_CONFIG_HOME/opencode`) and each project's `.opencode` folder. It installs
again whenever the folder has no `node_modules`, and every request for a
project, from the editor's folder preparation on, waits for the installs of
that project's folders (`Config.waitForDependencies`, before any plugin
loads). The server's own folder is new with each start, so each start installed
again.
Each install also waited for npm's audit, a registry request whose report
OpenCode never reads.

On one test host (1 Dec 2026, OpenCode 1.18.31), each run with a new npm cache,
the first model call came after (seconds from the turn's start; in brackets, how
often the editor's 30 s folder preparation failed first):

| Turn | Before | Read-only folder alone | Audit off alone | Both (now) |
|---|---|---|---|---|
| Start 1, no project settings | 370.0 (12) | 1.7 | 11.3 | 1.6 |
| Start 1, project with `.opencode` | 12.2 | 247.9 (8) | 5.8 | 11.1 |
| Start 1, a second new project session | 13.4 | 11.4 | 6.8 | 6.8 |
| Start 2, no project settings | 9.7 | 1.8 | 5.3 | 1.6 |
| Start 2, the project again | 2.4 | 2.4 | 2.3 | 2.4 |
| Start 2, a new project session | 10.8 | 11.2 | 5.5 | 7.2 |

Before, the first start's first turn waited six minutes, and the editor's
preparation of its folder failed every 30 s meanwhile, so the turn failed; each
later start's first turn waited about 10 s for the install into the new private
folder. Now the server's own configuration folder is read-only (the startup
script makes it before OpenCode starts), so OpenCode installs nothing there,
and npm's audit is off, so the installs OpenCode still makes take seconds.

## What it does not prove

- What remains: the first turn of a new session of a project with a `.opencode`
  folder still waits for OpenCode's install into that source's `.opencode` (5 to
  11 s here). A project's plugins there may import `@opencode-ai/plugin`, so
  that install stays.
- A managed host's own units: the server here runs without the exec helper, on
  the private root it is given. On a managed host the same startup script makes
  the folder in the execution's private folder
  (`tests/server/opencodeServerProcess.unit.test.js` runs the script both ways).
- Another host's network: the minutes were npm's audit on this host's network;
  elsewhere they may be fewer, or more.
