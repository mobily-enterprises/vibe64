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
